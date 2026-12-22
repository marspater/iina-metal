# Building and verifying a Release build

A Release build of this fork is ad-hoc signed and meant for the machine that built it or for
someone who trusts the copy they were handed. This page is the procedure and the evidence that
goes with it: the exact command, what the signature is, how to check the bundle, and what
notarisation would add that this fork deliberately does not do.

`docs/BUILD.md` is the path from a clean checkout to a running app; this page starts from a
checkout that already builds.

## 1. Before the build

- Xcode 27 on Apple silicon, arm64 only (`Configs/Fork.xcconfig` sets `ARCHS = arm64`), macOS 26.0
  deployment target. The expected `codesign` and `vtool -show-build` output below was measured on a
  27.0 target: `minos` now reads 26.0, and `Runtime Version` follows the SDK.
- The dependency drop linked into the worktree: `deps/lib`, `deps/plugins`, `deps/executable`,
  `deps/vulkan`. Without them the link fails on `avutil` or the app has no Vulkan driver.
- No lock is needed for `xcodebuild -showBuildSettings`; the build itself goes through
  `scripts/lock.sh`, which serialises it against other builds and measurements on this Mac. The
  script's header comment is the reference for its modes and priorities.

## 2. The build

```
scripts/lock.sh --prio 2 build \
  xcodebuild -project iina.xcodeproj -scheme iina -configuration Release \
    -derivedDataPath build/DD build
```

One line of that output matters: `** BUILD SUCCEEDED **`. The product is

```
build/DD/Build/Products/Release/IINA Metal.app
```

with `IINA Metal.app.dSYM`, `OpenInIINA.appex.dSYM`, `iina-cli.dSYM` and `iina-plugin.dSYM`
beside it. A cold build takes about three minutes on this Mac; `-derivedDataPath` keeps the
result inside the worktree so two lanes cannot collide in `~/Library/Developer/Xcode/DerivedData`.

## 3. The signing identity

`Configs/Fork.xcconfig` sets the signature; nothing has to be passed on the command line:

```
CODE_SIGN_IDENTITY = -
CODE_SIGN_STYLE = Manual
OTHER_CODE_SIGN_FLAGS = --options runtime
ENABLE_HARDENED_RUNTIME = YES
CODE_SIGN_ENTITLEMENTS = iina/IINA.entitlements
```

`-` is an **ad-hoc** signature: a hash of the code with no certificate and no team behind it. It
is enough for the machine that built the app to run it, and it is not enough for anyone else's
Gatekeeper, which is the subject of the last section. The hardened runtime is on.
`Configs/Release.xcconfig` turns off the base entitlements Xcode otherwise injects, so the signed
app carries exactly the three the app needs:

```
com.apple.security.cs.allow-jit                          (JavaScript plugins JIT)
com.apple.security.cs.allow-unsigned-executable-memory   (LuaJIT, for mpv scripts)
com.apple.security.cs.disable-library-validation         (the bundled dylibs in Frameworks)
```

`com.apple.security.get-task-allow` is deliberately absent: with it, any process running as the
same user could attach a debugger to a release build. §6 records how that was proven.

## 4. Verifying the bundle

All four commands below are windowless and touch nothing but the bundle.

```
# 1. what the signature is
codesign -dvvv "build/DD/Build/Products/Release/IINA Metal.app"
#    expect: Signature=adhoc, flags=0x10002(adhoc,runtime), TeamIdentifier=not set,
#            Runtime Version=27.0.0 (the SDK's, not the deployment target), Sealed Resources version=2 rules=13 files=410

# 2. the seal holds over every nested binary
codesign --verify --deep --strict --verbose=2 "build/DD/Build/Products/Release/IINA Metal.app"
#    expect: "valid on disk" and "satisfies its Designated Requirement"

# 3. what Gatekeeper says — a rejection from an ad-hoc build is the expected answer
spctl -a -vv "build/DD/Build/Products/Release/IINA Metal.app"
#    expect: "<path>: rejected", exit 3

# 4. the bundle's identity keys
/usr/libexec/PlistBuddy -c "Print :CFBundleIconName"             "…/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString"   "…/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Print :CFBundleVersion"              "…/Contents/Info.plist"
#    expect: iina_metal / 1.5.4 / 186
```

`CFBundleIconName` must name an asset that exists in the compiled catalog: `Assets.car` and
`iina_metal.icns` are both in `Contents/Resources`, and `CFBundleIconFile` carries the same name
for the pre-catalog path.

No dependency may point at a path that exists only on the build machine:

```
while IFS= read -r f; do
  otool -L "$f" | grep -E '^[[:space:]]+(/|@)' | sed -E 's/^[[:space:]]+//' | awk '{print $1}' \
    | grep -vE '^(/usr/lib/|/System/Library/|@rpath/|@executable_path/|@loader_path/)' \
    | sed "s|^|$(basename "$f") -> |"
done < <(find "…/IINA Metal.app/Contents" -type f \( -name '*.dylib' -o -path '*/MacOS/*' -o -path '*/PlugIns/*' \) -print)
```

An empty result is the pass. The app's own dylibs are all `@rpath/…` and the single
`LC_RPATH` is `@executable_path/../Frameworks`, so the bundle is self-contained; everything else
is `/usr/lib` or `/System/Library`. Anything printed here would break on another Mac.

## 5. Where the app expects its data

The build is not installed by this procedure: the `.app` is run from where it was built, or
copied whole. Copies keep their code signature only if copied with `ditto` or `cp -R` and without
editing anything inside the bundle; any later change inside `Contents` invalidates the seal and
`codesign --verify` will say so.

## 6. Fixed, and what is left

**Fixed: `get-task-allow` in a release signature.** Xcode injects that entitlement
(`CODE_SIGN_INJECT_BASE_ENTITLEMENTS`, on by default) even when signing ad-hoc, which left a
release build attachable by any process running as the same user. `Configs/Release.xcconfig` now
sets `CODE_SIGN_INJECT_BASE_ENTITLEMENTS = NO`. Proven from the signature rather than from the
setting, on the same bundle rebuilt with the setting in place:

```
$ codesign -d --entitlements :- "…/IINA Metal.app"      # before
<dict><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
<key>com.apple.security.cs.disable-library-validation</key><true/>
<key>com.apple.security.get-task-allow</key><true/></dict>

$ codesign -d --entitlements :- "…/IINA Metal.app"      # after
<dict><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
<key>com.apple.security.cs.disable-library-validation</key><true/></dict>

$ codesign --verify --deep --strict --verbose=2 "…/IINA Metal.app"
…: valid on disk
…: satisfies its Designated Requirement                  (exit 0)
```

The seal still holds, and `Signature=adhoc`, `flags=0x10002(adhoc,runtime)` and
`Runtime Version=27.0.0` are unchanged, so the hardened runtime is still on.

Two things that are not defects, recorded so nobody hunts for them as app bugs:

- **`Contents/MacOS/youtube-dl` is an x86_64+arm64 universal binary**, about 37 MB, in an app that
  is otherwise arm64 only. It arrives with the dependency drop (`deps/executable/`) and is copied
  into the bundle by the build; this repository does not build it, and its fat architecture is not
  a regression to fix here. It is the only non-arm64 Mach-O in the bundle.
- **`/System/Library/PrivateFrameworks/PIP.framework`** is linked for Picture-in-Picture, exactly
  as upstream IINA links it. That is upstream's design and a distribution constraint rather than
  a build defect: App Review would reject a private framework, and a future macOS may move it.
  Nothing in this fork should "fix" it locally.

**Left: no notarisation**, below.

## 7. What notarisation would add, and why this fork does not do it

Notarisation is Apple's automated scan of a Developer ID–signed app: you sign with a real
Developer ID certificate instead of `-`, upload the archive to Apple, and staple the resulting
ticket to the bundle. It buys exactly one thing over an ad-hoc signature — a copy that lands on
someone else's Mac with a quarantine attribute opens on a double click, because Gatekeeper finds
a notarised Developer ID signature it can verify, where this build gets `rejected` and the user
would be told the developer cannot be verified. This fork is not notarised because it is a
personal build of a fork: it has no Developer ID certificate behind it (ad-hoc signing is set in
`Configs/Fork.xcconfig` on purpose), it is not distributed, and paying for and maintaining a
Developer ID plus an App Store Connect app id to move a build between my own Macs
buys nothing. If the fork ever needs to be handed to someone who is not the builder, the order is:
Developer ID certificate → `codesign` with that identity instead of `-` → `xcrun notarytool
submit` → `xcrun stapler staple`, and this page gains a step rather than changing shape.

## 8. Installing

```console
scripts/install-release.sh
```

It takes the Release product from `.build/Build/Products/Release/IINA Metal.app`, or from
`build/DD/Build/Products/Release/IINA Metal.app` when that is where §2 put it, or `--app <path>`.
Either way it checks four things before it touches anything, stopping on any of them:

- the bundle is `io.github.marspater.iina-metal`, not some other app;
- it is a `Release` build, unless `--force` says otherwise;
- `codesign --verify --deep --strict` holds — §4's second command. A bundle whose seal is broken is
  one Gatekeeper argues with at launch, and installing it only moves the argument later;
- no copy is running from the destination. Replacing a bundle under a live process is how an install
  looks fine until the next launch.

An existing installation is **set aside only while the new copy goes in** (a hidden name beside the
target) and no backup is kept. The new copy is written under a temporary name and re-verified there;
once it is in place and `codesign --verify --deep --strict` passes, the old copy is unregistered and put
in the Trash (never deleted). If the Trash move fails, the script says where the old copy is and exits 0.
If the copy, the seal check or the final move fails, the old copy is put back and the script exits 1. A
second run with the same bundle changes nothing. The `codesign -dvvv` identity of what landed is
printed at the end.

`--destination <dir>` points the whole procedure at a throwaway directory, which is how it is
rehearsed without touching `/Applications`.

A bundle this Mac did not build carries `com.apple.quarantine`, and Gatekeeper will refuse it. Clear
it once with `xattr -dr com.apple.quarantine "/Applications/IINA Metal.app"`; a locally built bundle
carries no quarantine flag and needs nothing.

## 9. The first launch after an install, and the plugin state

The app installs the plugins bundled in `Contents/Resources/plugins` at every launch, and it remembers
what it has done **per plugin** (`DefaultPluginInstalled.<identifier>`, `PluginEnabled.<identifier>`)
and **per set of packages** (`DefaultPluginsSignature`). That memory belongs to the app, not to the
bundle, so copying a new bundle over the old one does not reset it. Two consequences:

- A build that bundles a plugin you have never had **installs it on the next launch**, because the
  signature changed. Nothing to do.
- A build whose bundled set matches what is already recorded **installs nothing**, even if you deleted
  the plugin from `~/Library/Application Support/io.github.marspater.iina-metal/plugins/` yourself —
  the record still says it is installed.

To make the app treat plugins as a first launch, reset the plugin state only:

```console
defaults read io.github.marspater.iina-metal \
  | grep -oE '"(DefaultPluginInstalled|PluginEnabled|DefaultPluginsSignature)[^"]*"' \
  | tr -d '"' | while read -r key; do defaults delete io.github.marspater.iina-metal "$key"; done
```

The next launch unpacks all five bundled packages again and enables them. **What it costs:** every
plugin you disabled by hand is enabled again, and the per-plugin "the user removed this" record is
gone, so a plugin you had deleted comes back. Window, video, audio and subtitle settings are untouched.

`defaults delete io.github.marspater.iina-metal` does the same and additionally throws away **every**
setting the app has. Reach for the key list above first.

If plugins look wrong after an install — a plugin present but not loading, or one that reappears —
read `~/Library/Logs/io.github.marspater.iina-metal/<session>/iina.log` with logging on and look for
the install lines before changing any state: the signature decides what the install path does, and the
log names what it did.

## 10. After the reboot

The released build is started once from `/Applications` after a restart, which is the only way to see
that it depends on nothing left in the build directory. Check, in order: the window opens with video,
`Driver name: KosmicKrisp` and `Driver info: Mesa 26.3.3` are in `mpv.log`, and mpv's
`current-gpu-context` reads `maclayer`. If the driver line names MoltenVK, the app found no ICD
manifest inside its own bundle — see the troubleshooting entry in [`README.md`](../README.md).
