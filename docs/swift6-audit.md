# Swift 6 compliance audit

Commit `a47cf3a7`, Xcode 27.0 (27A266a), Swift 6.4, deployment target macOS 26.0, arm64. No source file was changed.

**How to read this**
- **Compile-time Error** means the compiler reported it in one of the builds below. **Runtime** means it did not, or reported something else on that line.
- *Proven* means a probe program or a complete read of the code path. *Unproven* names what is missing. No finding was reproduced in the running app.
- Swift and Objective-C line numbers are from the working tree. `Just` line numbers are from its checkout at `1824bf84`.
- Swift snippets were compiled in Swift 6 against stand-in types, not applied to the app. The P2-1 edits are the exception: they were built in the real targets. `/* … */` marks a shape, not complete code. The Objective-C snippets were not compiled. The P1-6 change was run against a copy of the plugin and its test suite.
- Several snippets assume their class is already `@MainActor` (PR 6). Where the fix must land earlier, the Swift 5 form is given.

**Status:** Path A of section 4 is done. The findings below describe the code at `a47cf3a7`, before the fixes. Where the code differs from a snippet, the code is right:
- **P0-2** is `MPVHandleGate` in `MPVController.swift`. The main thread still owns the pointer.
- **P0-11** was reproduced in the running app. Changing the video layer's scale crashed the old build and not the fixed one.
- **P1-6** plans differently from the snippet, which could use the previous file's size.
- **Not in the findings:** when mpv quit by itself, a queued on-screen message read a property through a null handle and crashed the app. Every accessor in `MPVController` now checks for that.
- **Thread Sanitizer:** no reports from the app over four runs with fast file switching, plugin hooks, `exec`, a web socket server and quitting through mpv. The About window, media keys, display sleep and plugin updates were not covered.

Still open: P0-8, P1-2 to P1-4 except the online subtitle delay, P1-11, P1-14, and the P2 items that Path A leaves out.

## 1. Executive Health Check

**Verdict:** the three leaf targets are three small edits away from Swift 6. The app is not close, and its compiler errors are the smaller problem: 11 crash, race or deadlock findings are live or armed, and the compiler explains almost none of them. Setting `SWIFT_VERSION = 6` before fixing them turns silent races into crashes.

### Settings today

| Setting | Value | Where |
|---|---|---|
| `SWIFT_VERSION` | `5.0` | `Configs/Shared.xcconfig` |
| `SWIFT_VERSION` for `iina-plugin` | `5.0`, set again in all four configurations | `project.pbxproj` (about lines 3145, 3201, 3257, 3313). **It overrides the xcconfig, so changing the xcconfig will not migrate this target** |
| `SWIFT_STRICT_CONCURRENCY` | not set (minimal) | – |
| `SWIFT_UPCOMING_FEATURE_*`, `SWIFT_APPROACHABLE_CONCURRENCY` | not set | – |
| `SWIFT_DEFAULT_ACTOR_ISOLATION` | not set (nonisolated) | – |
| Packages (PromiseKit 6.22.1, Just 0.8.0, Mustache 4.2.0) | Swift 5 mode, no `@Sendable` annotations in `Just` | see P0-4 |

### Measured builds

| Configuration | Unique diagnostics |
|---|---|
| Swift 5 + complete checking | 2,363 (3 errors, 2,360 warnings) |
| Swift 6 | 221 errors, 1,868 warnings. Compilation stops early, so this is not the full error list |
| Swift 5 + complete + default `MainActor` for `iina` | 371 (4 errors, 367 warnings) |
| Leaf targets in Swift 6 after the P2-1 edits | **0, all three succeed** |

In Swift 6 mode most isolation violations here are still *warnings*. **A green Swift 6 build would not prove this app safe.**

### Readiness by target

| Target | Swift 6 today | Work | Ready |
|---|---|---|---|
| `iina-cli` | fails on shared `Regex.swift` | 1 line. Signal handler is a separate issue (P2-14) | Yes, after P2-1 |
| `iina-plugin` | 3 errors, already with complete checking in Swift 5 | 1 keyword, plus the `project.pbxproj` override | Yes, after P2-1 |
| `OpenInIINA` | 1 method | 1 keyword | Yes, after P2-1 |
| `iina` | fails | PRs 2–7 | **No** |
| `test` | no Swift: a Node.js harness that checks source text | Update the pinned patterns with the code (P2-13) | N/A |

**Order:** leaf targets → web view signatures → runtime fixes → model and C bridge layers → default isolation for the app → language mode. The reasons are in section 4.

### Top five systemic risks

1. **Plugin JavaScript runs on five background queues** while almost every API it calls assumes main. Deadlocks and data races (P0-1, P0-3, P0-6).
2. **Object lifetimes hold by accident.** The mpv handle can be freed while in use (P0-2), copying the video layer crashes (P0-11), and a memory leak is what keeps a second use-after-free from happening (P1-2).
3. **The migration itself arms crashes and removes a security check, without an error.** Off-main callbacks abort in Swift 6 mode (P0-4). Five web view delegate methods stop being called as soon as *complete checking* is on, even in Swift 5 (P1-10).
4. **Nothing identifies "the current file".** Late thumbnails, subtitles, playlist entries and shader plans land on the next file (P0-3, P1-3, P1-4, P1-6).
5. **Main waits for other things:** mpv, the network, disk, the web process (P1-7, P1-11, P1-14, P1-18).

### Default isolation and `NonisolatedNonsendingByDefault`

- **Default `MainActor` isolation: yes, for `iina` only.** It removes 84% of the diagnostics. Turn it on in Swift 5 mode first, where violations are warnings and nothing traps.
- **Keep explicitly `nonisolated`:** the mpv event pump (P0-2), `ViewLayer` (P2-4), `AutoFileMatcher`, `ThumbnailCache`, `CacheManager`, `Logger`, the `Preference` enums and keys, and the FFmpeg delegate methods (P0-3).
- **`NonisolatedNonsendingByDefault` and approachable concurrency: not yet.** They move a nonisolated `async` function onto its caller's actor with no diagnostic.

| Heavy path | Under default `MainActor` | Under `NonisolatedNonsendingByDefault` |
|---|---|---|
| Live Text frame grab, `ViewLayer.captureSnapshot` | stays off main if `ViewLayer` is `nonisolated` | **moves to main silently** (P1-8): needs `@concurrent` |
| Plugin download and unpack | **already on main today** (P1-14): needs `@concurrent` | same |
| FFmpeg probing and thumbnails, subtitle and playlist matching, thumbnail cache | synchronous code on queues, so it becomes a compile error rather than a silent move | unaffected, not `async` |
| mpv property reads | on main today (P1-7) | unaffected |
| Upscaler planning | JavaScript, on main today (P1-6) | unaffected |

### Imports and bridging headers

- `@preconcurrency import WebKit` (four files) is not masking unannotated headers. WebKit is annotated, and the attribute sits next to P1-10. Remove it.
- The mpv and FFmpeg C headers carry no concurrency information, and cannot. The fix is a Swift owner type for the pointer (P0-2), not an attribute.
- Our own Objective-C headers are where annotations are missing: `FFmpegControllerDelegate` (P0-3) is called off main and says nothing, and `PIPViewControllerDelegate` (`iina-Bridging-Header.h:54`) needs `NS_SWIFT_UI_ACTOR`.

### What was not verified

- Nothing was reproduced in the running app, and the app was not run under the Thread Sanitizer. P0-11 is the quickest to confirm: it needs two displays with different scales.
- The sheet continuations in `iina/PluginStandaloneWindow.swift:95-147` were not followed to the end. One may never resume if the window closes with the sheet open.
- `Preference` writers that could trigger KVO off main were not all checked (P2-6).

## 2. Findings by severity

### P0

#### P0-1. Plugin JavaScript is entered off the main thread
- **Where:**

| Entry | Thread | Call site |
|---|---|---|
| mpv hook (`mpv.addHook`) | mpv event queue | `iina/MPVController.swift:1147` → `:68` `MPVHookValue.call` |
| `utils.exec` output hooks | `FileHandle` background queue | `iina/JavascriptAPIUtils.swift:174, 178` |
| `iina.ws` handlers and send result | web socket queue | `iina/WebSocketServer.swift:79, 84, 114, 126` → `iina/JavascriptAPIWebSocket.swift:115-121, 131-187` |
| `http.xmlrpc().call` result | `Just` delegate queue | `iina/JavascriptAPIHttp.swift:156-169` |
| `thumbnailsReady` event | FFmpeg operation queue | `iina/PlayerCore.swift:3247` (fixed in P0-3) |

- **Category:** Runtime Trap (deadlock) and Logic Race. Swift 6 reports captures at `JavascriptAPIUtils.swift:174` and `WebSocketServer.swift:58, 59, 82`, and nothing at the other entries.
- **Failure mode & root cause:** JavaScriptCore holds a context's VM lock while JS is inside a native call (proven by probe). That gives four failures:
  1. **Deadlock with main.** Off-main JS calls `iina.core.open`, `sidebar.*`, `overlay.*` or `standaloneWindow.*`, all of which use `Utility.executeOnMainThread` (`iina/Utility.swift:565-572`, `DispatchQueue.main.sync`). Main is delivering an event or timer to the same context and waits for the VM lock. `playlist.add/remove/move` gets there without a visible `sync`: posting from a background thread blocks until every `queue: .main` observer has run (proven by probe).
  2. **Deadlock without `main.sync`.** `removeHooks` (`MPVController.swift:1091-1095`) releases a `JSManagedValue` while holding the `$hooks` lock, and that release waits for the VM lock (probe: 2.0 s while another thread held it). A hook that calls `mpv.addHook` holds the VM lock and waits for `$hooks`. It takes a plugin with at least two hooks, unloaded while one is running.
  3. **Deadlock between two plugin contexts** that call `global.postMessage` to each other from two threads (proven by probe).
  4. **Data races** on state main owns: `EventController.listeners`, `JavascriptPolyfill.timers`, plugin `preferences`, `JavascriptAPIGlobalController.playerCores`. Also AppKit calls off main (`JavascriptAPICore.swift:241-309`, and `NSAlert.runModal` in `JavascriptAPIUtils.swift:211-233`).
- **Trigger:** a third-party plugin. No bundled plugin uses `addHook`.
- **Minimal fix:** enter JS on main only, at the entries and not in the 60-odd APIs. Only `Sendable` data crosses. This is the Swift 5 form, which fixes the bug today:

```swift
// JavascriptAPIUtils.watch (same for the EOF branch, before eof.signal())
if let text = output.append(data, forHook: hook != nil) {
  DispatchQueue.main.async { hook?.call(withArguments: [text]) }
}
// MPVController.handleEvent
case MPV_EVENT_HOOK:
  let userData = event.pointee.reply_userdata
  let hookID = event.pointee.data.load(as: mpv_event_hook.self).id   // copied: the event dies on the next read
  DispatchQueue.main.async { self.runHook(userData, hookID: hookID) }        // P1-1
// MPVController.removeHooks: release outside the lock
let removed = $hooks.withLock { hooks in
  hooks.filter { $0.value.isJavascript && $0.value.id == id }.keys.compactMap { hooks.removeValue(forKey: $0) }
}
_ = removed
// then resume that plugin's hooks in progress (P1-1)
```

  In Swift 6 a `JSValue` must not be captured by a `@Sendable` closure. Wrap it in a main-actor object, which is `Sendable` without an escape hatch:

```swift
@MainActor final class JSCallback {
  private var value: JSValue?
  init(_ value: JSValue?) { self.value = value }
  func call(_ args: [Any]) { _ = value?.call(withArguments: args) }
  func invalidate() { value = nil }            // called on unload, P0-5
}
```
- **Confidence:** each lock mechanism is proven by probe, the routes by reading.

#### P0-2. The mpv handle is freed while other threads may still be using it
- **Where:** `iina/MPVController.swift:93` (`var mpv`), `:1100-1116` (`readEvents`), `:633` (wakeup callback), `:752-756` (`mpvUninitRendering`). Other off-main users: `rawScreenshot` (`:725`), and the auto-load task on `backgroundQueue` (`PlayerCore.swift:2097-2121`, `AutoFileMatcher.swift:135-139`)
- **Category:** Data race → use-after-free. The compiler flags `:1102` only as a generic non-Sendable capture.
- **Failure mode & root cause:** `mpv` is an unsynchronized `var`. Main calls `mpv_destroy(mpv)` and writes `nil` at `:754-755`, and `client.h` says that call deallocates the handle. Three off-main users can meet it:
  1. **The event queue** reads `mpv` at `:1102-1103`. The `break` after `MPV_EVENT_SHUTDOWN` ends only the current block: each wakeup enqueues another, so a late wakeup (for example a log message during teardown) runs `mpv_wait_event` on freed memory. The callback is never unregistered, and it carries an unretained `self` through `unsafeBitCast`.
  2. **The auto-load task.** A normal quit waits for it. When mpv quits by itself (through its IPC interface), `mpvHasShutdown()` only advances the ticket (`PlayerCore.swift:723-725`) and destroys the handle at `:731`, without waiting. The task may be between its ticket check and its mpv command.
  3. **The Live Text screenshot** is safe today, and only because `ViewLayer.swift:96` holds the `isUninited` read lock while `VideoView.uninit()` needs the write lock. **Do not remove that lock before this fix covers the screenshot.**
- **Minimal fix:** give the handle one owner. Every off-main use goes through `withHandle`, and teardown stops new uses, waits for current ones, then destroys.

```swift
final class MPVEventPump: Sendable {
  private let queue = DispatchQueue(label: "com.colliderli.iina.controller", qos: .userInitiated)
  private let handle: Mutex<UInt?>                        // address of the mpv_handle; nil once teardown starts
  private let users = DispatchGroup()                     // everyone inside withHandle
  private let onEvent: @Sendable (OpaquePointer, UnsafePointer<mpv_event>) -> Void

  init(handle: OpaquePointer, onEvent: @escaping @Sendable (OpaquePointer, UnsafePointer<mpv_event>) -> Void) {
    self.handle = Mutex(UInt(bitPattern: handle))
    self.onEvent = onEvent
  }

  /// The only way to reach the handle off main. Returns nil once teardown has started.
  func withHandle<R>(_ body: (OpaquePointer) throws -> R) rethrows -> R? {
    let address = handle.withLock { h in
      if h != nil { users.enter() }                       // under the lock, so teardown cannot miss it
      return h
    }
    guard let address, let mpv = OpaquePointer(bitPattern: address) else { return nil }
    defer { users.leave() }
    return try body(mpv)
  }

  func start() {
    _ = withHandle { mpv in
      mpv_set_wakeup_callback(mpv, { ctx in
        guard let ctx else { return }
        Unmanaged<MPVEventPump>.fromOpaque(ctx).takeUnretainedValue().drain()
      }, Unmanaged.passRetained(self).toOpaque())          // balanced in stopAndDestroy()
    }
  }

  private func drain() {
    queue.async { [self] in
      var more = true
      while more {
        more = withHandle { mpv in
          guard let event = mpv_wait_event(mpv, 0), event.pointee.event_id != MPV_EVENT_NONE else { return false }
          onEvent(mpv, event)                              // handlers use this pointer, never the controller's
          return event.pointee.event_id != MPV_EVENT_SHUTDOWN
        } ?? false
      }
    }
  }

  func stopAndDestroy() {
    dispatchPrecondition(condition: .notOnQueue(queue))
    guard let mpv = handle.withLock({ h in defer { h = nil }; return h })
      .flatMap({ OpaquePointer(bitPattern: $0) }) else { return }
    mpv_set_wakeup_callback(mpv, nil, nil)
    users.wait()                                           // event in progress, screenshot in progress
    mpv_destroy(mpv)
    Unmanaged.passUnretained(self).release()               // after destroy: no callback can run any more
  }
}
```

  Three rules come with it:
  - **`handleEvent` takes the pointer it is given.** `stopAndDestroy()` clears the handle first, so an event in progress that looked it up again would get `nil`. Today `getString(MPVProperty.path)` at `:1164` reads `self.mpv`. P1-3 removes that read; until then, pass the pointer down.
  - **`rawScreenshot` and the auto-load commands run inside `withHandle`.** Then the `isUninited` lock in `ViewLayer` can go (P1-8, P2-8). Main may keep a plain pointer, because main also does the teardown. Clear it after `stopAndDestroy()`.
  - **Nothing inside `withHandle` may wait for main**, or teardown deadlocks. This is why P0-1 lands first.
- **Confidence:** the races are proven by reading; the crash windows are narrow. The owner was stress-tested against a stand-in mpv (300 teardowns, with events and screenshots running): no use after destroy, and clean under Thread Sanitizer. The same test with an uncounted screenshot had more than 1,000.

#### P0-3. Thumbnail completion runs plugin JavaScript and reads player state off main
- **Where:** `iina/PlayerCore.swift:3231-3249` `didGenerate`, `:3221-3229` `didUpdate`, called from the `NSOperationQueue` in `iina/FFmpegController.m:85-100`
- **Category:** Data race today; **runtime trap after the migration**. Silent in both configurations I built, because the Objective-C delegate protocol carries no isolation.
- **Failure mode & root cause:**
  1. `events.emit(.thumbnailsReady)` (`:3247`) reads the unsynchronized `EventController.listeners` dictionary, which main mutates, then runs plugin JS on the operation thread. That is the same lock inversion as P0-1.
  2. `info.mpvMd5` (`:3241`) is a plain `String?` that main rewrites on every file switch. Reading a `String` during a write can crash.
  3. The path guard runs first, then `mpvMd5` and `currentURL` are read again. A file switch in between writes **file A's thumbnails into file B's cache on disk**, where they persist.
  4. Once `PlayerCore` is `@MainActor` and built in Swift 6 mode, the Objective-C entry point checks its executor and the app dies with `SIGTRAP` when thumbnails arrive (probe: exit 133 in Swift 6, silent in Swift 5).
- **Minimal fix:** make the delegate methods `nonisolated`, hop once, and read identity and state in the same main-thread step. `FFThumbnail` has to become an immutable `Sendable` value (`CGImage` + `Double`).

```swift
nonisolated func didGenerate(_ thumbnails: [Thumbnail], forFile filename: String, succeeded: Bool) {
  guard succeeded else { return }
  DispatchQueue.main.async {
    guard let url = self.info.currentURL, url.path == filename, let cacheName = self.info.mpvMd5 else { return }
    self.info.thumbnails = thumbnails
    self.info.thumbnailsReady = true
    self.info.thumbnailsProgress = 1
    self.refreshTouchBarSlider()
    NowPlayingInfoManager.shared.updateInfo()
    self.events.emit(.thumbnailsReady)
    self.backgroundQueue.async { ThumbnailCache.write(thumbnails, forName: cacheName, forVideo: url) }
  }
}
```
- **Confidence:** proven.

#### P0-4. Swift 6 mode turns silent off-main callbacks into crashes, with no diagnostic
- **Where:**
  - Handlers given to `Just`: `iina/AboutWindowController.swift:360`, `iina/AboutWindowContributorAvatarItem.swift:35`. As soon as their classes are isolated, also `OpenSubClient.swift:188, 213, 252, 292, 328, 374`, `JavascriptPlugin.swift:550`, `AssrtSubtitle.swift:57, 74, 187, 257`, `ShooterSubtitle.swift:33, 121`, `JavascriptAPIHttp.swift:74, 115, 156`, `JustXMLRPC.swift:64`.
  - The artwork handler `iina/NowPlayingInfoManager.swift:387-401`.
  - Every `JSExport` class once it is `@MainActor`.
- **Category:** Runtime Trap, armed by the migration. Harmless today.
- **Failure mode & root cause:** a closure written in a `@MainActor` method is main-actor isolated. `Just` and MediaPlayer call it on their own queue. In Swift 6 mode the entry check aborts the process. Probes: the same closure survives in Swift 5 and dies with `SIGTRAP` in Swift 6. Marked `@Sendable`, it survives in both. Opening the About window with a network connection is enough.
- **Minimal fix:** replace `Just` with `URLSession` (P0-8). Where a callback stays, mark it `@Sendable`, which makes it nonisolated and lets the compiler check what it touches:

```swift
return MPMediaItemArtwork(boundsSize: boundsSize) { @Sendable size in
  NowPlayingInfoManager.artworkImage(from: image, size: size)   // nonisolated static; captures only the CGImage
}
```
- **Confidence:** proven by probe with a control. Not run in the app, which does not build in Swift 6 yet.

#### P0-5. Plugin API objects outlive their plugin and unwrap `nil`
- **Where:** `iina/JavascriptAPI.swift:16, 42-44` `permitted(to:)`; `iina/JavascriptPluginInstance.swift:20` `plugin`; `iina/PlayerCore.swift:360-361` `reloadPluginForAll`
- **Category:** Runtime Trap. The compiler reports nothing.
- **Failure mode & root cause:** two routes to `pluginInstance.plugin` being `nil`:
  1. A plugin awaits `http.get` or `utils.exec` and is disabled or reloaded. The pending closure keeps `resolve`, and so the context and the API objects, alive. The response arrives, the script continues, calls `iina.core.osd(…)`, and `permitted` unwraps a released instance.
  2. A player created with `enablePlugins: true` is not in `PlayerCore.playerCores`, so `reloadPluginForAll` skips it. After another plugin is updated, its old instance in that player has no `plugin`. Its next permission check crashes.
- **Minimal fix:** fail closed. `whenPermitted` then throws a JS error instead. Also walk `JavascriptAPIGlobalController.playerCores` on reload, and invalidate callbacks on unload (P1-9).

```swift
func permitted(to permission: JavascriptPlugin.Permission) -> Bool {
  pluginInstance?.plugin?.permissions.contains(permission) ?? false
}
```
- **Confidence:** proven by reading. The other `pluginInstance.` and `player!` uses need the same look.

#### P0-6. `WebSocketServer` shares its connection table between two threads
- **Where:** `iina/WebSocketServer.swift:26` `connections` (written `:78, :90`, read `:66`); `iina/JavascriptAPIWebSocket.swift:108`, and the handler fields `:24-28`
- **Category:** Logic Race. Swift 6 reports only the `self` captures at `:58, :59, :82`, not the table.
- **Failure mode & root cause:** `serverQueue` writes the dictionary while main or a JS thread reads it. A client that connects while the plugin sends a message is enough to corrupt it.
- **Minimal fix:** isolate both classes to main. The queue only forwards.

```swift
@MainActor final class WebSocketServer {
  private var connections: [String: NWConnection] = [:]
  private func accept(_ connection: NWConnection) {
    let id = UUID().uuidString
    connections[id] = connection
    connection.stateUpdateHandler = { @Sendable [weak self] state in
      DispatchQueue.main.async { self?.stateChanged(id, state) }
    }
    connection.start(queue: serverQueue)
  }
}
```
- **Confidence:** proven by reading.

#### P0-7. About window: list changed on the network queue, and a `main.sync` that can deadlock
- **Where:** `iina/AboutWindowController.swift:359-379` `loadContributors`; reads at `:341, :347`; `iina/JavascriptPlugin.swift:297, 308`
- **Category:** Logic Race, Runtime Trap (deadlock). No diagnostic on these lines.
- **Failure mode & root cause:**
  - Line 366 appends to `contributors` on the delegate queue while the collection view reads it on main. Between 366 and 373 the count is ahead of the view, so a layout pass there makes `insertItems` raise.
  - Line 372 is a `main.sync` on `Just`'s one serial delegate queue. Installing a plugin blocks main on that same queue, with no timeout. If the contributor response is delivered first, both wait forever. This needs an About request in flight when the install starts.
- **Minimal fix:** (`#/…/#` also works while the app is still in Swift 5 mode)

```swift
private func loadContributors(from url: URL) async {
  var next: URL? = url
  while let page = next {
    guard let (data, response) = try? await URLSession.shared.data(from: page),
          let new = try? JSONDecoder().decode([Contributor].self, from: data), !new.isEmpty else { return }
    let first = contributors.count
    contributors += new
    contributorsCollectionView.insertItems(
      at: Set((first..<contributors.count).map { IndexPath(item: $0, section: 0) }))
    let link = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Link")
    next = link?.firstMatch(of: #/<([^>]+)>;\s*rel="next"/#).flatMap { URL(string: String($0.1)) }
  }
}
```
- **Confidence:** the race is proven, the deadlock is a static trace.

#### P0-8. The `Just` package changes its task table from two threads
- **Where:** `Just.swift:749` `taskConfigs`; written by the caller at `:812`, read and removed on the delegate queue at `:1080, 1095, 1105-1106, 1113, 1126`
- **Category:** Logic Race in a dependency, so no diagnostic.
- **Failure mode & root cause:** the app uses one shared `Just` object from main and from plugin code. Starting a request while another completes mutates a Swift dictionary from two threads.
- **Minimal fix:** replace the 20 call sites with `URLSession`, then drop the package. This also clears P0-4 and half of P0-7.

```swift
let (data, response) = try await URLSession.shared.data(for: request)
```
- **Confidence:** proven by reading the dependency. No crash captured.

#### P0-9. OpenSubtitles: the session is stored after the caller has already continued
- **Where:** `iina/OpenSubClient.swift:287-318` `login`, `:328-331` `logout`, `:393-397` `abandonUserSession`, `:409-445` `decodeResponse`; read on main at `:80-88, 402, 508-514`
- **Category:** Logic Race. Only the `shared` static is reported.
- **Failure mode & root cause:** the handler runs on the network queue and calls `resolver.fulfill` at `:296` *before* it writes `token`, `tokenExpiration` and `apiBaseURL`. The next step on main can send a request with no token, or read a `String?` while it is being written.
- **Minimal fix:** isolate the client and store the state before returning. Until then, run the handler body on main and use `defer { resolver.fulfill(response) }`. Moving the call to the end instead would hang the login, because `:303` and `:309` return early.

```swift
@MainActor final class OpenSubClient {       // shape only; keep the rate limiter and baseUrl handling
  func login(username: String, password: String) async throws -> LoginResponse {
    let (data, _) = try await URLSession.shared.data(for: loginRequest(username, password))
    let response = try decoder.decode(LoginResponse.self, from: data)
    token = response.token
    tokenExpiration = Date() + tokenLifetime
    return response
  }
}
```
- **Confidence:** proven by reading.

#### P0-10. `CacheManager.shared` has no synchronization and several threads
- **Where:** `iina/CacheManager.swift:13-18`; used on each player's background queue (`PlayerCore.swift:3243` → `ThumbnailCache.swift:78-79`) and on main (`SettingsPageUtilities.swift:86`)
- **Category:** Compile-time Error for the `static var`, Logic Race for the rest. **Changing it to `let` silences the compiler and fixes nothing.**
- **Failure mode & root cause:** two players finishing thumbnails together assign and read the same array. `isJobRunning` is a check followed by a set, so two clean-ups can overlap. `needsRefresh` never becomes `false`, so the cache also never helps.
- **Minimal fix:** and compute the size for the settings page in a background task, or main will wait for a clean-up.

```swift
final class CacheManager: Sendable {
  static let shared = CacheManager()
  private struct State { var contents: [URL]?; var needsRefresh = true }
  private let state = Mutex(State())
  func invalidate() { state.withLock { $0.needsRefresh = true } }
  // read and clean inside state.withLock; set needsRefresh = false after a read
}
```
- **Confidence:** proven by reading.

#### P0-11. Moving the window to a display with another scale can crash the app
- **Where:** `iina/ViewLayer.swift:59-77` `init(layer:)`, reached from `iina/MainWindowController.swift:1799`
- **Category:** Runtime Trap (`SIGSEGV`), live today and independent of the language mode. The compiler reports nothing.
- **Failure mode & root cause:** changing `contentsScale` makes Core Animation animate it, and for that it copies the layer through `init(layer:)`. The app then assigns `device`, `pixelFormat` and `colorspace` on the copy. On macOS 27.3, reading or writing most Metal properties of a copied `CAMetalLayer` crashes, even with no subclass involved. `super.init(layer:)` has already copied what Core Animation needs.
- **Minimal fix:** copy only the Swift fields.

```swift
override init(layer: Any) {
  let previousLayer = layer as! ViewLayer
  videoView = previousLayer.videoView
  subsystem = previousLayer.subsystem
  super.init(layer: layer)
  // Set no CAMetalLayer property here: a copy has no Metal state, and touching it crashes.
}
```
- **Confidence:** proven by probe. A window with a copy of this class dies when `contentsScale` changes, and survives with the short initialiser. **Unproven in the app:** if AppKit turns implicit animations off while it reports the scale change, no copy is made. Test by dragging a playing window between a Retina and a non-Retina display.

### P1

#### P1-1. `mpv_hook_continue` can run twice, never, or on a destroyed handle
- **Where:** `iina/MPVController.swift:75-78`, `:1091-1095`, `:1147-1149`
- **Category:** Logic race / undefined behaviour. The compiler reports nothing.
- **Failure mode & root cause:**
  - **Twice:** for a callback that is not an `AsyncFunction`, `call` passes `next` to the script **and** then calls `next()` itself. A plugin that writes `(next) => { …; next() }` therefore continues the hook twice, which `client.h` calls "explicitly undefined behavior".
  - **Too late:** a script can keep `next` and call it after teardown, when `self.mpv` is `nil`.
  - **Never:** an async hook waits on a timer, the plugin is unloaded, the timer is cancelled, and `next` never runs. mpv then stays blocked on the hook. Removing the plugin's entry from `$hooks` does not help, because that hook has already started.
- **Minimal fix:** a one-shot continuation, a nil check on main, and a list of hooks in progress that `removeHooks` resumes. Keep the automatic `next()` for existing plugins: the second call becomes a no-op.

```swift
final class HookContinuation: Sendable {
  private let pending: Mutex<(@Sendable () -> Void)?>
  init(_ resume: @escaping @Sendable () -> Void) { pending = Mutex(resume) }
  func callAsFunction() { pending.withLock { p in defer { p = nil }; return p }?() }
}
// MPVController. All of this runs on main.
private var hooksInProgress: [UInt64: (pluginID: String, next: HookContinuation)] = [:]

func runHook(_ userData: UInt64, hookID: UInt64) {
  guard let hook = $hooks.withLock({ $0[userData] }) else { continueHook(hookID); return }
  // A script may call `next` from any thread, so it hops.
  let next = HookContinuation { [weak self] in DispatchQueue.main.async { self?.continueHook(hookID) } }
  if hook.isJavascript, let id = hook.id { hooksInProgress[hookID] = (id, next) }
  hook.call { next() }
}
private func continueHook(_ hookID: UInt64) {
  hooksInProgress[hookID] = nil              // before mpv can start this hook again
  guard let mpv else { return }
  mpv_hook_continue(mpv, hookID)
}
// removeHooks(withIdentifier: id), after the entries are gone
hooksInProgress.values.filter { $0.pluginID == id }.forEach { $0.next() }
```

  On a plugin update this also needs P1-9. Today the old version is unloaded after the new one starts, so the call would resume the new version's hooks as well.
- **Confidence:** proven by reading. The fix was run in a stand-in: a double `next`, an unload during a hook and a late `next` each continued the hook once.

#### P1-2. Every plugin-managed `PlayerCore` leaks, and the leak hides a crash
- **Where:** `iina/TouchBarSupport.swift:55` (`private var player: PlayerCore`), `iina/PlayerCore.swift:341-344`, `iina/JavascriptAPIGlobal.swift:36-45` (`cleanUp`)
- **Category:** Memory leak + latent use-after-free.
- **Failure mode & root cause:** `PlayerCore` → `_touchBarSupport` → `player` is a strong cycle, so a player created by a plugin is never freed: the window, the mpv controller and the sidebar views all stay. Regular players live for the whole session, so the cycle costs them nothing.
  **Do not fix this alone.** `cleanUp` calls `shutdown()`, which is asynchronous, then drops its reference at once. Without the cycle, `PlayerCore` would be freed while mpv is still quitting. The next event would hit `unowned let player` (`MPVController.swift:108`) and the unretained wakeup pointer. The leak also keeps child plugin instances and their `setInterval` timers running after the plugin is disabled.
  The three `TouchBarSettings` observers at `:342-344` are never removed in `deinit` either, nor is the `UserDefaults` observer at `iina/LiveTextSupport.swift:48`. Once players can be freed, a change notification would reach a released object. `iina/LayoutValue.swift:25` `listeners` also keeps every bound view's block for ever.
- **Minimal fix, in this order:** land P0-2, keep the player until mpv reports shutdown, remove the observers, then break the cycle.

```swift
// JavascriptAPIGlobalController.cleanUp: release only once mpv is gone.
// `onShutdown` is a new `(() -> Void)?` on PlayerCore.
instances.values.forEach { player in
  player.onShutdown = { Self.playerCores.remove(player) }   // called and cleared at the end of mpvHasShutdown()
  player.clearPlugins()                                     // stops child timers; can land today
  player.mainWindow.close()
  player.shutdown()
}
// TouchBarSupport
private unowned let player: PlayerCore
```
- **Confidence:** cycle proven; the crash it hides follows from reading the code and was not reproduced.

#### P1-3. File switches carry no identity, so late work lands on the wrong file
- **Where:** `iina/MPVController.swift:1163-1174` (`START_FILE`, `FILE_LOADED`); `iina/AutoFileMatcher.swift:132-138`; `iina/PlayerCore.swift:2112-2117`
- **Category:** Logic race. The compiler reports nothing.
- **Failure mode & root cause:** `START_FILE` carries `playlist_entry_id`, which is ignored. The handler reads the live `path` property instead, which may already be the next file's after two quick opens, and `fileLoaded()` re-reads size and duration later still, on main. On the background side, `checkTicket()` and the mpv command after it are two separate steps. A switch between them appends a file from the old folder to the new playlist, or selects subtitle track 1 on the new file.
- **Minimal fix:** capture the entry ID on the event queue, store it on main, and do check and act in one main-thread step.

```swift
struct FileID: Hashable, Sendable { let playlistEntryID: Int64 }

case MPV_EVENT_START_FILE:
  let id = FileID(playlistEntryID: event.pointee.data.load(as: mpv_event_start_file.self).playlist_entry_id)
  DispatchQueue.main.async { self.player.currentFile = id; /* … */ }

// background work: compute off main, then
DispatchQueue.main.async { guard self.currentFile == id else { return }; self.appendToPlaylist(path, silent: true) }
```
- **Confidence:** proven by reading; the window is short.

#### P1-4. Online subtitle search runs for the wrong file and delays stop
- **Where:** `iina/PlayerCore.swift:2612-2624` `autoSearchOnlineSub`, called at `:2119`
- **Category:** Logic race + data race.
- **Failure mode & root cause:** `Thread.sleep(0.5)` runs on `backgroundQueue` with **no ticket check afterwards**. Switch files inside that half second and the search runs against the new file, which also starts its own. `stop()` waits for this task, so closing a window right after opening a file waits out the sleep. It also reads `isNetworkResource` and `videoDuration.second` while main writes them.
  The result has the same problem: `iina/MainMenuActions.swift:403-421` captures the URL, then loads the subtitles into whatever is playing when they arrive.
- **Minimal fix:** compare `player.info.currentURL` with the captured URL in that completion, and replace the sleep with a cancellable main-actor task, outside the task `stop()` waits for.

```swift
func scheduleOnlineSubSearch(for file: FileID) {
  subSearchTask?.cancel()                       // also cancel in stop()
  subSearchTask = Task {
    try? await Task.sleep(for: .milliseconds(500))
    guard !Task.isCancelled, currentFile == file, !info.isNetworkResource, info.subTracks.isEmpty else { return }
    mainWindow.menuActionHandler.menuFindOnlineSub(.dummy)   // keep the existing preference and duration checks
  }
}
```
- **Confidence:** proven.

#### P1-5. Cancelled thumbnail jobs run to the end, and failed ones leak
- **Where:** `iina/FFmpegController.m:85-91` (`cancelAllOperations`), `:210` (decode loop), `:30-43` (`CHECK_*` macros)
- **Category:** Logic (stale work) + memory leak.
- **Failure mode & root cause:** `isCancelled` is read once, before the work starts. After a file switch the old file still does up to 101 seek-and-decode rounds on a queue of width 1, so the new file's thumbnails wait; on a network drive that is slow. Each `CHECK_*` after `avformat_open_input` returns without freeing the format context, codec context, frames or scaler.
- **Minimal fix:** check for cancellation each round, and free everything at one exit, as `createNSImageWithContentsOfURL` in the same file already does with `@finally`.

```objc
for (i = 0; i <= self.thumbnailCount; i++) {
  if (isCancelled()) { return -1; }   // inside @try; @finally frees the contexts
```
- **Confidence:** proven.

#### P1-6. The upscaler plans from the previous file, then swaps shaders after playback starts
- **Where:** `bundled-plugins/upscaler/main.js:502-514`, `:360-376` (100 ms debounce), `:164` (`video-out-params/w`)
- **Category:** Logic race.
- **Failure mode & root cause:** `iina.file-started` and `iina.file-loaded` each schedule a plan 100 ms later, normally before the first frame is configured, so it plans without the new file's parameters. `mpv.video-reconfig` corrects it (since `1076da56`; the event it replaced never fired), but passes through the event queue, main, and another 100 ms debounce. Until then the new file renders with the previous file's shader chain, and the swap then happens on screen. Each plan also makes about ten synchronous mpv reads on main, plus two per shader.
- **Second problem:** there is no unload event. Disabling or reloading the plugin during playback runs `JavascriptPluginInstance.deinit` (`:72-78`), which never reaches the plugin's `teardown()`. Its shaders stay in mpv, and a reloaded copy starts with an empty `ownedShaderPaths` and treats them as foreign.
- **Minimal fix:** plan once, on the first frame, without the debounce. This replaces both file listeners. Window and shader events that arrive earlier are ignored, because that plan covers them. Also add an unload event that fires **before** the instance is released, and call `teardown()` from it.

```js
let firstFramePlanned = true;   // false only between file-started and the first video-reconfig

iinaEvent.on("iina.file-started", () => {
  reopenWindow();
  state.bypassCompare = false;
  firstFramePlanned = false;
  failedPlanSig = "";
  failedPlanCount = 0;
});
iinaEvent.on("mpv.video-reconfig", () => {
  if (firstFramePlanned) return scheduleUpdate(false);
  firstFramePlanned = true;
  if (updateTimer !== null) clearTimeout(updateTimer);
  updateTimer = null;
  lastPlanSig = "";
  if (!windowClosed) applyPlan(false);
});
// first line of scheduleUpdate()
if (windowClosed || !firstFramePlanned) return;
```
- **Confidence:** event order and missing unload proven by reading. The snippet passes the plugin's own suite in a copy, after two tests that expect a plan at `file-started` also send `mpv.video-reconfig`. **Unproven:** how many frames show the old chain (that needs a capture), and that the first `video-reconfig` after `file-started` always belongs to the new file.

#### P1-7. Main blocks on mpv: one playlist refresh costs `4N + 1` round trips under a lock
- **Where:** `iina/PlayerCore.swift:3010-3022` `getPlaylist`; also `VideoView.swift:313-347` (`applyEdrDecision`) and `PlayerCore.swift:2779` (`syncPosition`, on a timer)
- **Category:** Main-thread stall.
- **Failure mode & root cause:** each `mpv_get_property` waits for the mpv core. `getPlaylist` makes four per entry while holding the playlist lock, and it runs on every playlist change (`SidebarPlaylistPane.swift:177`). A 1,000-file folder means **4,001 waits on main**, during the same load phase as first-frame setup. The force-unwrap at `:3015` also crashes if an entry disappears during the loop.
- **Minimal fix:** one read, no lock held while waiting.

```swift
let nodes = mpv.getNode(MPVProperty.playlist) as? [[String: Any?]] ?? []
info.playlist = nodes.compactMap { node in
  guard let filename = node["filename"] as? String else { return nil }
  return MPVPlaylistItem(filename: filename,
                         isCurrent: node["current"] as? Bool ?? false,
                         isPlaying: node["playing"] as? Bool ?? false,
                         title: node["title"] as? String)
}
```
- **Confidence:** count proven by reading; stall length not measured.

#### P1-8. Live Text's frame grab moves to main if `NonisolatedNonsendingByDefault` is enabled
- **Where:** `iina/ViewLayer.swift:90` `captureSnapshot() async` → `MPVController.swift:725` `rawScreenshot` → `MPVNode.swift:55-62`; called from `@MainActor` at `LiveTextSupport.swift:127`
- **Category:** Performance trap, dormant today.
- **Failure mode & root cause:** the function is `async` but never awaits, and stays off main only because of today's default. With the flag (or "approachable concurrency") it runs on main (probe: `false` → `true`). It renders a full screenshot, then copies it **one byte per loop iteration**: 33 million iterations for a 4K frame. It holds the `isUninited` read lock throughout, so a window teardown on main waits for the screenshot. That wait is needed, because it keeps the handle alive (P0-2). The bulk copy makes it short.
- **Minimal fix:** state the isolation, return a `Sendable` value, copy in bulk, and take the handle through `withHandle` (P0-2). `@concurrent` compiles without a warning in Swift 5 mode and runs off main there (probe). Plain `nonisolated` also stays off main until the flag is enabled, so `@concurrent` is only protection for later.

```swift
@concurrent func captureSnapshot() async -> RawScreenshot?   // build the NSImage on main
// MPVController.rawScreenshot(): the whole body, so mpv_destroy cannot overtake it
pump.withHandle { mpv in /* mpv_command_node(mpv, &args, &result), MPVNode.parse */ } ?? nil
// MPVNode, MPV_FORMAT_BYTE_ARRAY
return [UInt8](UnsafeRawBufferPointer(start: array.data, count: array.size))
```
- **Confidence:** proven.

#### P1-9. Updating a plugin deletes the hooks its new version just registered
- **Where:** `iina/PlayerCore.swift:380-397` `reloadPlugin`; `iina/MPVController.swift:1091-1095` `removeHooks`; `iina/JavascriptPluginInstance.swift:72-78` `deinit`
- **Category:** Logic Race (ordering). Teardown in `deinit` also becomes a Compile-time Error once the class is isolated.
- **Failure mode & root cause:** line 386 creates the new instance, which registers its hooks. Line 395 releases the old one, whose `deinit` removes hooks by plugin identifier, which both versions share. Hooks stay dead until all plugins are reloaded. `isolated deinit` is wrong here: it can run even later.
- **Minimal fix:** an explicit, idempotent `@MainActor func unload()` that does what `deinit` does now. Call it before creating the replacement, and from `clearPlugins`, `reloadGlobalInstance` and `JavascriptAPIGlobalController.cleanUp`.

```swift
pluginMap.removeValue(forKey: id)?.unload()
plugins.removeAll { $0.plugin == nil || $0.plugin?.identifier == id }
pluginMap[id] = JavascriptPluginInstance(player: self, plugin: plugin)
```
- **Confidence:** proven by reading. That a last release ever happens off main is unproven.

#### P1-10. Five web views lose their navigation policy when complete checking is turned on
- **Where:** `webView(_:decidePolicyFor:decisionHandler:)` in `iina/SettingsPagePlugin.swift:760`, `GuideWindowController.swift:123`, `PluginOverlayView.swift:79`, `PluginSidebarView.swift:37`, `PluginStandaloneWindow.swift:75`
- **Category:** Logic Race (silent behaviour change). The compiler says only "nearly matches optional requirement", as a warning, in every configuration I built.
- **Failure mode & root cause:** the SDK's handler type is `@MainActor @Sendable`. With complete checking the old signature no longer matches, is not exposed to Objective-C, and WebKit allows everything. Probe, `instancesRespond(to:)`: `true` in Swift 5 minimal, **`false` in Swift 5 complete and in Swift 6**.
  The settings sheet is the serious one: a remote link would load inside it, and the script bridge checks only the current tab (`:816`), so that page could read and write the plugin's preferences.
- **Minimal fix:** works in all three modes. **Land it before anyone enables complete checking.** Also call `decisionHandler(.cancel)` before the bare `return` at `SettingsPagePlugin.swift:764`.

```swift
func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
             decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void)
```
- **Fix while there (not concurrency):** the overlay, sidebar and standalone window (`PluginOverlayView.swift:80-84` and the same lines in the other two) *cancel* URLs the plugin may access and *allow* every other site. **Do not just swap `.cancel` and `.allow`:** `canAccess(url:)` returns `false` for any URL without a host, which includes `file:` pages and the `about:blank` of simple mode. The swap would leave the upscaler sidebar and the VR360 overlay blank. Decide by scheme:

```swift
// JavascriptPluginInstance; the three views allow when this is true and cancel otherwise
func canNavigate(to url: URL?) -> Bool {
  guard let url else { return false }
  switch url.scheme?.lowercased() {
  case "about": return true
  case "file":
    let root = plugin.root.resolvingSymlinksInPath().pathComponents
    return url.resolvingSymlinksInPath().pathComponents.starts(with: root)
  case "http", "https": return canAccess(url: url)
  default: return false
  }
}
```

  In a real `WKWebView`, the swap cancelled local pages and simple mode. This version loaded both, and blocked a file outside the plugin folder. It will also block third-party plugins that load sites missing from their domain list, frames included, so mention it in the release notes.
- **Confidence:** proven by probe.

#### P1-11. Each mouse hit test on a clickable overlay runs a nested run loop
- **Where:** `iina/PluginOverlayView.swift:21-45` `hitTest(_:)`
- **Category:** Logic Race (re-entrancy) and main-thread stall.
- **Failure mode & root cause:** the method spins `RunLoop.current` until the web process answers. Timers and other events run inside `hitTest`, and main does not return if the page's script is stuck.
- **Minimal fix:** have the page report hover changes through the existing message handler, and answer from that.

```swift
var lastHitIsClickable = false               // set by the "_hitTest" script message
override func hitTest(_ point: NSPoint) -> NSView? {
  isClickable && lastHitIsClickable ? super.hitTest(point) : nil
}
```
- **Confidence:** blocking proven by reading; cost per event not measured.

#### P1-12. The plugin developer tool keeps every context and updates SwiftUI off main
- **Where:** `iina/JavascriptDevTool.swift:509, 526` `windows`; `:530-546` exception and log handlers
- **Category:** Memory leak, Logic Race. Compile-time Error at `:509`.
- **Failure mode & root cause:** entries are never removed, so every reload leaks a `JSContext` and a window. The exception handler changes `@Published` arrays on the thread that threw. The log handler is one more `main.sync` under the VM lock (P0-1).
- **Minimal fix:** and remove the entry in `windowWillClose`.

```swift
ctx.exceptionHandler = { context, exception in
  previousHandler?(context, exception)
  let message = exception?.toString() ?? "Unknown exception"
  let stack = exception?.objectForKeyedSubscript("stack")?.toString() ?? "???"
  DispatchQueue.main.async { window.rootView.events.addException(message: message, stack: stack) }
}
```
- **Confidence:** proven by reading. Developers only.

#### P1-13. Every plugin details sheet leaks
- **Where:** `iina/SettingsPagePlugin.swift:668` `userContentController.add(self, …)`; `dismissSheet()` `:753`
- **Category:** Memory leak.
- **Failure mode & root cause:** window → web view → configuration → content controller → window. Nothing removes the handler. `plugin` is `unowned` (`:528`), so a page that keeps posting after the plugin is replaced could crash (unproven).
- **Minimal fix:** in `dismissSheet()`:

```swift
webView.configuration.userContentController.removeScriptMessageHandler(forName: "iina")
```
- **Confidence:** leak proven by probe with the same shape.

#### P1-14. Installing or updating a plugin blocks main for the whole download
- **Where:** `iina/PluginManager.swift:64, 160-163` → `iina/JavascriptPlugin.swift:297, 308` (`Just.get` without a handler), `:329` (`curl`, `unzip`)
- **Category:** Main-thread stall. `async` on the outer function hides it.
- **Failure mode & root cause:** no `await` separates the caller from the network, so the window freezes until GitHub answers. It is the other half of the P0-7 deadlock.
- **Minimal fix:** download and unpack off main, and build the non-`Sendable` `JavascriptPlugin` on main.

```swift
@concurrent nonisolated static func download(fromGitURL url: String) async throws -> String   // folder name
// PluginManager, on main
let folder = try await JavascriptPlugin.download(fromGitURL: string)
let plugin = try JavascriptPlugin(filename: folder)      // adapt to the existing initialiser
```
- **Confidence:** proven by reading.

#### P1-15. Plugin store: a cancelled request overwrites the next one's state
- **Where:** `iina/PluginStorePanel.swift:508-521` `load()`, started by `.task(id:)` at `:437`
- **Category:** Logic Race (stale state after `await`).
- **Failure mode & root cause:** select repo A, then B. A's cancelled request can resume after B has started and set `errorMessage`. B never clears it, so a repo that loaded shows "Failed to load".
- **Minimal fix:** the same guard first in each `catch`.

```swift
let data = try await service.fetchRepo(owner: owner, repo: repo)
guard !Task.isCancelled else { return }
repoData = data
```
- **Confidence:** proven if A resumes second; that order was not captured.

#### P1-16. The artwork retry counter is written on two threads
- **Where:** `iina/NowPlayingInfoManager.swift:344` (main), `:595-599` (artwork queue)
- **Category:** Logic Race. The compiler flags the captures at `:566`, not the counter.
- **Failure mode & root cause:** an unsynchronized `Int`. At worst one Quick Look attempt too many or too few, so it is not a P0.
- **Minimal fix:** decide on main, next to `let ticket = artworkTicket` (`:562`), and pass a value.

```swift
let mayTryQuickLook = artworkKind.need(.qlThumbnail) && artworkQLGenerationRetries < artworkQLGenerationMaxRetries
if mayTryQuickLook { artworkQLGenerationRetries += 1 }
```
- **Confidence:** proven by reading.

#### P1-17. Reused playlist rows show another file's title and duration
- **Where:** `iina/SidebarPlaylistPane.swift:842-911` `update`, `:223-230` `refreshTotalLength`; `iina/AboutWindowContributorAvatarItem.swift:29-45`
- **Category:** Logic Race. The compiler flags the closures, not the stale write.
- **Failure mode & root cause:** the lookup runs on `playlistQueue` and later writes into a cell that may have been reused. `refreshTotalLength` marks an old sum as valid if the playlist changed meanwhile.
- **Minimal fix:** remember the row's file and compare on main. Move `refreshTotalLength`'s two assignments into its `main.async`. The avatar cell needs the same check on its URL.

```swift
representedFile = item.filename            // at the top of update()
DispatchQueue.main.async { [weak self] in
  guard let self, representedFile == item.filename else { return }
  setTitle(title); setAdditionalInfo(artist)
}
```
- **Confidence:** proven by reading.

#### P1-18. Saving playback history holds a lock during disk I/O
- **Where:** `iina/HistoryController.swift:74-86` `save()`, `:125-139` `remove`, `removeAll`
- **Category:** Main-thread stall.
- **Failure mode & root cause:** the whole list is encoded and written inside `$history.withLock`, on a background-priority queue. Main waits whenever a history view reads the list. `remove` and `removeAll` do the same work on main directly.
- **Minimal fix:** copy, then write. All saves must go through `queue`, or an older copy can land last. Make the fields of `PlaybackHistory` `let`, or the copy still shares mutable objects.

```swift
let snapshot = $history.withLock { $0 }
let data = try NSKeyedArchiver.archivedData(withRootObject: snapshot, requiringSecureCoding: true)
try data.write(to: plistURL, options: [.atomic])
```
- **Confidence:** proven that main waits; duration not measured.

#### P1-19. The mini player's volume control can vanish while in use
- **Where:** `iina/MiniPlayerWindowController.swift:610-624` `hideVolumeControl`
- **Category:** Logic Race.
- **Failure mode & root cause:** scroll again during the hide animation and the old completion still sets `isHidden = true`.
- **Minimal fix:** first line of the completion:

```swift
guard !self.isShowingVolumeControl else { return }
```
- **Confidence:** proven by reading.

#### P1-20. `Logger`: unbounded buffer, and a level read from every thread
- **Where:** `iina/Logger.swift:45, 284` `buffer`; `:94` `Level.preferred`; `:165` `logFileHandle`; `:287`; `:343-346` `showAlertAndExit`
- **Category:** Memory leak, Logic Race, Compile-time Error (`:88, :94, :165`).
- **Failure mode & root cause:** only a visible Log window drains `buffer`, so it grows for the life of the process while logging is on. Each line also creates a main-actor `Task`. `preferred` is written on main and read on mpv, FFmpeg and player queues. `NSAlert` runs on the calling thread, so in Swift 6 a fatal error off main would trap and hide its own message.
- **Minimal fix:** cap the buffer, and move the file handle and its lock into one `Mutex<FileHandle?>`. Write `Synchronization.Atomic` in full, because the repo has its own `@Atomic`.

```swift
private static let preferredRaw = Synchronization.Atomic<Int>(Level.debug.rawValue)
static var preferred: Level {
  get { Level(rawValue: preferredRaw.load(ordering: .relaxed))! }
  set { preferredRaw.store(newValue.rawValue, ordering: .relaxed) }
}
```
- **Confidence:** proven by reading.

### P2

#### P2-1. Leaf targets: eleven errors, three small edits
- **Where:** `iina-plugin/main.swift:305, 312, 330` (`appSupportDir`, `:351`); `iina/Regex.swift:13-20` (shared with `iina-cli`); `OpenInIINA/SafariExtensionHandler.swift:18, 42`
- **Category:** Compile-time error (`iina-plugin` already fails in Swift 5 with `complete`).
- **Failure mode & root cause:** a `Sendable` check on a class with one immutable field, main-actor top-level code read from nonisolated functions, and a closure that captures the whole extension handler to call a method that needs no state.
- **Minimal fix, built and green in Swift 6 for all three targets:**

```swift
final class Regex: Sendable { let regex: NSRegularExpression? /* … */ }        // Regex.swift
fileprivate nonisolated var appSupportDir: URL { /* … */ }                      // iina-plugin
private static func launchIINA(withURL url: String) { /* … */ }                 // OpenInIINA; call as Self.launchIINA
```

#### P2-2. Protocol conformances that cross into main-actor code
- **Where:** 21 sites, for example `OSCViewContainer` (`OSCFloatingView.swift:192`, `Titlebar.swift:403`), `SidebarPane` (`SidebarPane.swift:83`), `InspectorTabUpdating` (`InspectorWindowController.swift:260`), `KeyRecordViewDelegate` (`FilterWindowController.swift:338`), `PrefOSCToolbarCurrentItemsViewDelegate`, `PIPViewControllerDelegate` (`MainWindowController.swift:2878`), `NSPasteboardWriting` (`PrefOSCToolbarDraggingItemViewController.swift:11`, `PrefOSCToolbarSettingsSheetController.swift:67`), `NSTableViewDataSource` (`SidebarPlaylistPane.swift:352`), three `JSExport` classes
- **Category:** Compile-time Error.
- **Failure mode & root cause:** our own protocols do not say they are main-only. Six annotations clear 15 errors. SDK protocols need an isolated conformance. The `JSExport` protocols wait for P0-1.
- **Minimal fix:**

```swift
@MainActor protocol SidebarPane: AnyObject { /* … */ }
final class Item: NSViewController, @MainActor NSPasteboardWriting { /* … */ }
```

#### P2-3. `deinit` that touches main-actor state
- **Where:** `iina/VideoView.swift:111-113`, `MPVController.swift:188-190`, `PlayerCore.swift:352-356`, `Preference.swift:1707`; and eight sites that only remove observers (`HistoryWindowController.swift:59`, `InitialWindowController.swift:38`, `KeyRecordViewController.swift:25`, `OSCFloatingView.swift:23`, `OSCMinimalView.swift:25`, `PlayerWindowController.swift:291`, `SettingsWindow.swift:401`, `SideBar.swift:73`)
- **Category:** Compile-time Error.
- **Failure mode & root cause:** a nonisolated `deinit` calls main-actor code. `isolated deinit` compiles everywhere, but runs *later* when the last release is off main.

| Site | Right tool |
|---|---|
| The eight observer sites and the three web views | `isolated deinit`: removal may be late, blocks capture `[weak self]` |
| `VideoView` | Explicit. `PlayerCore.uninitVideo()` already does it: make that the only path. mpv must not outlive its layer |
| `PlayerCore`, `Preference.Observer` | Explicit `invalidate()` at shutdown. Their users capture `[unowned self]` |
| `JavascriptPluginInstance` | Explicit `unload()` (P1-9) |
- **Minimal fix:**

```swift
isolated deinit { assert(isUninited, "uninitVideo() must run before the view is released") }   // VideoView
```

#### P2-4. `ViewLayer` overrides run on mpv's video thread
- **Where:** `iina/ViewLayer.swift:133-176`
- **Category:** Compile-time error under default `@MainActor`; no race found today.
- **Failure mode & root cause:** the Vulkan driver sets `colorspace` and `wantsExtendedDynamicRangeContent` while building the swapchain on the video thread, so both `didSet` observers, the EDR derivation and a log write run there. Main writes the same two properties in one place, `init(layer:)`, and the observers do run there (probe). That write goes to a new layer object with its own state, so each layer still has one writer thread. P0-11 removes it. The `@Atomic` re-entrancy flag is a separate read and write, so it would not protect a second writer.
- **Minimal fix:** land P0-11, keep `ViewLayer` `nonisolated`, and hold the flag and the last logged state in one `Mutex`. **Never hold that lock while setting a layer property:** the write calls the observer again on the same thread, and `Mutex` is not recursive (the probe hung). Never mark these overrides `@MainActor`, and never put `MainActor.assumeIsolated` in them: that converts a working swapchain path into a trap.

```swift
private struct ColourState { var isDeriving = false; var lastLogged: String? }
private let colourState = Mutex(ColourState())

private func deriveExtendedDynamicRangeContent() {
  let entered = colourState.withLock { s in
    guard !s.isDeriving else { return false }
    s.isDeriving = true
    return true
  }
  guard entered else { return }
  defer { colourState.withLock { $0.isDeriving = false } }
  /* derive and set the flag with no lock held, then log */
}
// logLayerState()
let changed = colourState.withLock { s in defer { s.lastLogged = state }; return s.lastLogged != state }
guard changed else { return }
```

#### P2-5. Animation completions are not main-actor isolated
- **Where:** `iina/MainWindowController.swift:1910-1945, 2076-2096`, `MiniPlayerWindowController.swift:489-490, 617-618`, `SettingsWindow.swift:290-298, 367-370`, `SidebarController.swift:353-398`
- **Category:** Compile-time Error.
- **Failure mode & root cause:** the SDK's completion handler is `@Sendable`. The `async` form keeps the isolation, but continues one main-actor hop later, so check sites that chain a second animation one by one.
- **Minimal fix:**

```swift
Task {
  await NSAnimationContext.runAnimationGroup { _ in view.animator().alphaValue = 0 }
  guard !isShown else { return }
  view.isHidden = true
}
```

#### P2-6. Callbacks whose thread is not documented
- **Where:** `iina/AppDelegate.swift:1505-1583` (`MPRemoteCommand`); `PlayerCore.swift:3054-3075` (KVO on a defaults domain another process writes); `LiveTextSupport.swift:51`, `LayoutValue.swift:37`, `Preference.swift:1714` (KVO on `UserDefaults`); `PlayerWindowController.swift:273` (sleep notification, `queue: nil`)
- **Category:** Runtime Trap after the migration, *if* one ever arrives off main. Unproven: no such callback was captured.
- **Failure mode & root cause:** isolation would be assumed, not known. `MainActor.assumeIsolated` is not justified at any of these.
- **Minimal fix:**

```swift
command.addTarget { @Sendable _ in DispatchQueue.main.async { self.toggle() }; return .success }
```

#### P2-7. Property payloads are read with the wrong type
- **Where:** `iina/MPVController.swift:1284-1552`, `:1575`, `:1360`
- **Category:** Unsound pointer use.
- **Failure mode & root cause:** `MPV_FORMAT_FLAG` is a C `int`, read here as a Swift `Bool` through `UnsafePointer(OpaquePointer(…))`. It works on little-endian hardware because mpv writes only 0 or 1, but it rebinds memory to the wrong type. `:1360` (`hwdec`) dereferences the payload with no nil check.
- **Minimal fix:** decode into a `Sendable` enum on the event queue, so nothing else touches the pointer. `Span` adds little here: the payloads are single scalars.

```swift
func flag(_ data: UnsafeMutableRawPointer?) -> Bool? {
  guard let data else { return nil }
  return data.load(as: CInt.self) != 0
}
```

#### P2-8. `Lock`, `Atomic` and `ReadWriteLock` cannot be checked by the compiler
- **Where:** `iina/Lock.swift`, `iina/Atomic.swift`, `iina/ReadWriteLock.swift:12` (`pthread_rwlock_t` stored in a class `var` and passed with `&`)
- **Category:** Unsound synchronization primitive.
- **Failure mode & root cause:** locking per access invites check-then-act bugs, class values escape the lock (`VideoTime`, `FFThumbnail`, `FileInfo`), and a `didSet` on an `@Atomic` property runs after the lock is released. All 27 `@Atomic` properties were checked: read-modify-write goes through `withLock` everywhere.
- **Minimal fix:** `isUninited` is the exception: its read lock is what keeps the mpv handle alive during a screenshot. Remove it only once `rawScreenshot` uses `withHandle` (P0-2). Otherwise, `Synchronization.Mutex` for state that is really shared. With `PlayerCore` on main, most of the `@Atomic` in `PlaybackInfo` can be deleted rather than converted.

```swift
private let thumbnails = Mutex<[Thumbnail]>([])
thumbnails.withLock { $0.append(contentsOf: new) }
```

#### P2-9. The message hub unwraps a managed value that may be gone
- **Where:** `iina/JavascriptMessageHub.swift:68, 90, 98, 100`; `clearListeners` `:52-54`
- **Category:** Runtime Trap (conditional). Unproven: it needs a run where the collector takes a registered function.
- **Failure mode & root cause:** `JSManagedValue.value` is `nil` once the function has been collected.
- **Minimal fix:**

```swift
guard let callback = listeners[name]?.value, let context = callback.context else { return }
```

#### P2-10. `PluginListView.currentPlugin` keeps a removed plugin running
- **Where:** `iina/SettingsPagePlugin.swift:223`, set at `:407, 419`, never cleared
- **Category:** Memory leak, global state.
- **Failure mode & root cause:** after an update or uninstall the static still holds the old plugin, its global instance and its players.
- **Minimal fix:** pass the plugin with the menu item and delete the static.

```swift
item.representedObject = plugin
// action
guard let plugin = sender.representedObject as? JavascriptPlugin else { return }
```

#### P2-11. Quit can wait 10 s for a save that already finished
- **Where:** `iina/AppDelegate.swift:635` (check), `:787` (observer)
- **Category:** Logic Race (lost wake-up). Rare; no data is lost.
- **Failure mode & root cause:** a save that ends between the two lines posts to nobody. The fix also needs a flag so AppKit gets one reply.
- **Minimal fix:**

```swift
// before `return .terminateLater`
DispatchQueue.main.async { if !self.timedOut { proceedWithTermination() } }
```

#### P2-12. Media keys can come back after they were switched off
- **Where:** `iina/AppDelegate.swift:1610-1627` `RemoteCommandController`
- **Category:** Logic Race.
- **Failure mode & root cause:** a key-binding change schedules `enable()` one second later. If the last player closes in between, `disable()` returns early and `enable()` still runs.
- **Minimal fix:**

```swift
restart = Task { try? await Task.sleep(for: .seconds(1)); if !Task.isCancelled { enable() } }
// first line of disable(), before its guard
restart?.cancel()
```

#### P2-13. The Node checks pin Swift text that this migration changes
- **Where:** `test/` (14 suites; today 241 passed, 6 skipped, 0 failed). No shared state or ordering problem found: each suite is its own process.
- **Category:** Test isolation debt. There is no Swift test target.
- **Failure mode & root cause:** the checks match source text, so a correct fix fails them, and a pattern that no longer applies can also pass without checking anything.

| Check | Pins | Broken by |
|---|---|---|
| `plugin-host.test.js:39` | `Thread.isMainThread` in the polyfill | P0-1 |
| `plugin-host.test.js:41` | `override func cleanUp … server?.stop()` | P1-9 |
| `plugin-host.test.js:42` | handler replacement in `JavascriptAPIWebSocket` | P0-6 |
| `plugin-host.test.js:46` | the `exec` semaphore | only a rewrite of `exec`; the P0-1 fix keeps it |
| `plugin-host.test.js:47, 48` | `global(qos`, two `main.async` in `JavascriptAPIHttp` | P0-8 |
| `observers.test.js` | observer count, two exact lines, `deinit {` in `PlayerCore` | P2-3 |
| `window-lifecycle.test.js:45` | four `@Atomic var` in `PlaybackInfo` | P2-8 |
| `bundled-plugins/upscaler/test/plugin.test.js:434, 523` | a plan at `iina.file-started` | P1-6 |
| `plugin-install.test.js:63, 90, 140-145` | `create(from…)` signatures and shell arguments | P1-14 |
| `hdr-targets.test.js:277` | `isUninited.withReadLock` | P0-2, when the screenshot moves to `withHandle` |
| `hdr-targets.test.js:41-260`, `driver-selection.test.js:22` | `private func name(` | writing `private nonisolated func`; put `nonisolated` first |

- **Minimal fix:** change the check in the same commit as the code, and make it assert the new rule:

```js
assert(!/executeOnMainThread|DispatchQueue\.main\.sync/.test(source), "plugin APIs must not block on main");
```

#### P2-14. `iina-cli` does unsafe work in a signal handler
- **Where:** `iina-cli/main.swift:157-162`
- **Category:** Runtime hazard.
- **Failure mode & root cause:** `Process.terminate()` and `exit()` are not async-signal-safe and can deadlock if the signal lands inside `malloc`.
- **Minimal fix:**

```swift
// after task.launch(): a child inherits ignored signals
let signalSources = [SIGTERM, SIGINT].map { sig in
  signal(sig, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: sig, queue: .global())
  source.setEventHandler { @Sendable [task] in
    if task.isRunning { task.terminate() }
    _exit(1)
  }
  source.resume()
  return source
}
```

  Not the main queue, because `waitUntilExit()` blocks it. Without `@Sendable` the closure is main-actor isolated and the tool dies with `SIGTRAP` on the first signal, with no compiler warning: P0-4 in practice.

#### P2-15. Smaller items
- **Where:** `MPVNode.create`, `HardwareDecodeCapabilities`, `FileInfo`
- **Category:** C buffer leak, blocking wait, shared mutable object.
- **Failure mode & root cause:**
  - `iina/MPVNode.swift:83-175`: `create` leaks what it already allocated when a nested element throws.
  - `iina/HardwareDecodeCapabilities.swift:50-70`: sound, because `DispatchWorkItem.wait()` orders the accesses, but it blocks main and the compiler cannot verify it.
  - `iina/FileGroup.swift:13`: `FileInfo` objects reach main while the matcher still changes them. Main reads only fields that no longer change, so there is no race today.
- **Minimal fix:**

```swift
// MPVNode.create, array case; the dictionary case needs the same, plus its keys
var done = 0
do {
  for element in objArray { (nodePtr + done).initialize(to: try create(element)); done += 1 }
} catch {
  for i in 0..<done { free(nodePtr[i]) }
  nodePtr.deallocate()
  throw error
}
let supported = Task { @concurrent in Self.probe() }                                 // HardwareDecodeCapabilities
struct FileInfo: Sendable { let path: String; let prefix: String /* … */ }           // FileGroup
```

### Lock ordering across all four passes

| Cycle | Status |
|---|---|
| Plugin VM lock → main (`main.sync`, 20 call sites reachable from JS) ↔ main → VM lock (every event, timer, menu action) | **Deadlock**, P0-1 |
| Plugin VM lock → main through a notification post (`playlist.*`) | **Deadlock**, P0-1 |
| `$hooks` → VM lock (`removeHooks`) ↔ VM lock → `$hooks` (`addHook` in a hook) | **Deadlock**, P0-1 |
| VM lock A → VM lock B ↔ B → A (`global.postMessage`) | **Deadlock**, P0-1 |
| `Just` delegate queue → main ↔ main → delegate queue | **Deadlock**, P0-7 |
| Main → users of the mpv handle (`users.wait()` in the P0-2 fix) ↔ event queue, screenshot or auto-load → main | Safe **only after** P0-1. This fixes the order of PR 3 |
| `colourState` → layer property write → `didSet` → `colourState` | Deadlock if the P2-4 lock is held across the write. The snippet releases it first |
| `isUninited` read lock held for a whole screenshot ↔ main taking the write lock | Stall, not a deadlock (P1-8). Needed until P0-2 covers the screenshot |
| `$playlist` and `$subTracks` held on main during mpv reads | Stall (P1-7). No path back found |
| `matchedSubs` → ticket lock | One direction only. Clean |
| History lock, logger lock | No posts or `main.sync` while held. Clean, apart from P1-18 |
| Main → mpv core → video thread → `nextDrawable` | Unproven: a synchronous mpv call on main may inherit a swapchain wait. Needs a trace |

`PluginManager.swift:122` and `PlayerCore.swift:1724` also call `main.sync`, but no off-main caller exists. Delete both branches. Once P0-1 has landed, `Utility.executeOnMainThread` can go too.

### Checked and clean

- **C callbacks:** the mpv wakeup callback is the only one. No `CVDisplayLink`, `CADisplayLink`, CoreAudio listener, IOKit callback or `mpv_render_*` is registered.
- **Render path:** no `Task`, `await`, stream or `main.sync` runs on mpv's video thread. The app's mpv patch reaches main only through `dispatch_async`.
- **Unstructured tasks:** 17 `Task {}` sites. Only the Live Text analysis is long-running, and it is stored, cancelled and re-checked. The others finish after one sheet, install or UI update and hold their owner only until then. The exceptions are the one-per-line task in P1-20 and the stale result in P1-15.
- **Streams and actors:** no `AsyncStream`, `AsyncThrowingStream`, `actor` or `Task.detached` in the repo.
- **Plugin-managed player use-after-free:** does not happen today, because of the leak in P1-2. Check again when that is fixed.
- **Now Playing artwork, Live Text, settings highlight, OSD and sidebar animations:** re-check their ticket or state after each hop.

## 3. Escape Hatch & Global State Ledger

There are no `nonisolated(unsafe)`, `MainActor.assumeIsolated` or `Task.detached` uses. "Main only" means every access I traced is on main; nothing enforces it yet.

| Location | Symbol | Kind | Protected by | Verdict | Fix |
|---|---|---|---|---|---|
| `iina/Display.swift:174` | `RateFormatter` | `@unchecked Sendable` | never changed after `init`; its superclass requires the restatement | Remove | `refreshRate.formatted(.number.precision(.fractionLength(0...3)).rounded(rule: .down)) + " Hz"` |
| `iina/GuideWindowController.swift:10`, `PluginOverlayView.swift:10`, `PluginSidebarView.swift:10`, `PluginStandaloneWindow.swift:10` | `import WebKit` | `@preconcurrency` | nothing | Remove | P1-10, then a plain import |
| `iina/LiveTextSupport.swift:18` | `LiveTextController` | `@preconcurrency` | nothing; softens errors at its callers | Remove | delete once `MainWindowController` is isolated |
| `iina/AppDelegate.swift:1427` | `useSystemMediaControl` | static var | never written | Refactor | `static let` |
| `iina/CacheManager.swift:13` | `shared` | static var | **nothing, used off main** | Refactor | P0-10 |
| `iina/DurationDisplayTextField.swift:18` | `precision` | static var | main only | Refactor | `@MainActor` |
| `iina/Equalizations.swift:20` | `userEQs` | static var | main only | Refactor | `@MainActor` |
| `iina/JavascriptAPIGlobal.swift:30` | `playerCores` | static var | **nothing, reachable off main** | Refactor | P0-1, then `@MainActor` |
| `iina/JavascriptDevTool.swift:509` | `windows` | global var | main only | Refactor | `@MainActor`, P1-12 |
| `iina/JavascriptPlugin.swift:46` | `plugins` | static var | main only | Refactor | `@MainActor` |
| `iina/KeyCodeHelper.swift:242, 252` | `lowerToUpperKeyMap`, `uppercaseMpvKeySet` | static var | never written | Refactor | `static let` |
| `iina/LegacyMigration.swift:23` | `shared` | static var | never written | Remove | make its two methods static |
| `iina/Logger.swift:45, 64` | `buffer`, `subsystems` | static var, `@Atomic` | `os_unfair_lock`, used correctly | Refactor | `static let` with `Mutex`; P1-20 |
| `iina/Logger.swift:88` | `Level.defaultValue` | static var | never written | Refactor | `static let` |
| `iina/Logger.swift:94` | `Level.preferred` | static var | **nothing, read from many threads** | Refactor | P1-20 |
| `iina/Logger.swift:165` | `logFileHandle` | static var | `Logger.lock` | Refactor | `Mutex<FileHandle?>` |
| `iina/OnlineSubtitle.swift:93` | `Providers.fromPlugin` | static var | main only | Refactor | `@MainActor` |
| `iina/OpenSubSubtitle.swift:138` | `supportedLanguages` | static var | main only | Refactor | `@MainActor` |
| `iina/PlayerCore.swift:25` | `_lastActive` | static weak var | written on main | Refactor | `@MainActor` |
| `iina/PlayerCore.swift:67, 68` | `playerCores`, `playerCoreCounter` | static var | main, except a player created by off-main JS | Refactor | P0-1, then `@MainActor` |
| `iina/PlayerCore.swift:329` | `keyBindings` | static var | written on main, **readable from a JS thread** (`JavascriptAPIInput.swift:30`) | Refactor | P0-1, then `@MainActor` |
| `iina/Preference.swift:373, 393, 415, 440, 461, 485, 511, 532, 552, 581, 609, 631, 651, 671, 692, 716, 739, 768, 793, 815, 839, 938, 958, 981`; `SettingsPageAudio.swift:157` | `defaultValue` (25) | static var | never written | Refactor | `static let` |
| `iina/Preference.swift:1021` | `isLiveTextAvailable` | static var | never written | Refactor | `static let` |
| `iina/SettingsPage.swift:40` | `SettingsContainerUUID.counter` | static var | main only | Refactor | `@MainActor` |
| `iina/SettingsPage.swift:153` | `corderRadius` | static var | never written | Refactor | `static let … = 12`; its `#available(macOS 26)` branch is always true |
| `iina/SettingsPageKeyBindings.swift:39, 125` | `defaultConfigs` (two copies) | static var | never written | Refactor | one `static let` |
| `iina/SettingsPagePlugin.swift:223` | `currentPlugin` | static var | main only | Remove | P2-10 |
| `iina/SettingsPagePlugin.swift:224, 225` | `pluginHasUpdate`, `isCheckingForUpdates` | static var | main only | Refactor | `@MainActor` |
| `iina/SettingsSearch.swift:149, 151, 152` | `entries`, `tries`, `lastString` | static var | main only | Refactor | `@MainActor` |
| `iina/SleepPreventer.swift:25, 28` | `activityToken`, `allowScreenSaver` | static var | main, by convention only (its doc comment asks for it); called from a `didSet` | Refactor | `@MainActor` |
| `iina-cli/main.swift:35, 39, 82, 83` | `keepRunning`, `userArgs`, `isStdin`, `userSpecifiedStdin` | global var | top-level code is main-actor isolated | Keep (Proven Safe) | signal handler: P2-14 |
| `iina-plugin/main.swift:42` | `userArgs` | global var | same | Keep (Proven Safe) | – |

**Non-`Sendable` `static let` and global `let`:** complete checking reports 98. None needs an escape hatch.

| Count | Type | Fix |
|---|---|---|
| 19 + 12 | `UIHelper`, `SettingsUIHelper` and their aliases | `@MainActor` |
| 17 | `Logger.Subsystem` | `final … Sendable`; store the symbol name, not the image; move `added` to the Log window |
| 11 | `Regex` | `Sendable` (P2-1) |
| 17 | App singletons and their providers | `@MainActor`, except `HistoryController` (`Mutex`) and the immutable ones (`InfoDictionary`, `MPVOptionDefaults`, `HardwareDecodeCapabilities`), which become `Sendable` |
| 4 + 3 + 5 | `MPVTrack`, `VideoTime`, filter presets | immutable `Sendable` values |
| 3 + 7 | symbol configurations, single constants | `@MainActor` for AppKit values, `Sendable` values or computed properties for the rest |

## 4. Phased PR Execution Plan

### Choose the path first

`docs/UPSTREAM-SYNC.md` says to rebase onto `upstream/develop` and leave upstream's code alone. PRs 5 to 7 break that rule: replacing `Just`, isolating the app and removing `@Atomic` spread edits over dozens of upstream files.

| | Path A: fix the bugs, keep rebasing | Path B: Swift 6 everywhere |
|---|---|---|
| App language mode | stays 5, minimal checking | 6 |
| Cost at each sync | conflicts around the fixes | conflicts across dozens of app files |
| Needs first | nothing | change `docs/UPSTREAM-SYNC.md` from rebasing to cherry-picking, or get PRs 3 to 5 accepted upstream |
| Still open afterwards | P0-8, every P1 and P2 not listed below, and no compiler checking. P0-4 stays harmless | nothing planned |

**Recommendation: Path A** while the sync policy stands. Path B can start from it later, because every fix in A is also in B.

**Path A, in order:**

| PR | Contents |
|---|---|
| **A1. Leaf targets** | Same as PR 1 below |
| **A2. Small, independent fixes** | **P0-11**, P1-10 with its policy fix, P1-13, P0-5, P0-10, the P1-20 buffer cap |
| **A3. mpv and FFmpeg** | P0-1 (mpv hook) with P1-1 and P1-9 → P0-2 → P0-3 → P1-5. Then P1-7, P1-8, P2-4 |
| **A4. Plugins and network** | Rest of P0-1, P0-6, P0-7, P0-9 in its Swift 5 form, P1-6 |

- **P0-5, P0-6, P0-7 and P0-9 belong in A.** They are live bugs with small fixes, and Swift 5 mode does not make them safe.
- **P0-8 is the accepted risk.** Its fix touches about 20 call sites in upstream files, so offer it upstream.
- Do not enable complete checking or default isolation for the app on this path.
- Keep each fix to one contiguous change per file, and add the new names (`withHandle`, `hooksInProgress`, `canNavigate`) to the marker greps in `docs/UPSTREAM-SYNC.md`.

### Path B: the full migration

Each slice builds on its own and can ship on its own. The order is a dependency order, not a preference.

| PR | Contents | Language mode after it | Why here |
|---|---|---|---|
| **1. Leaf targets** | P2-1, P2-14. Set Swift 6 on `iina-cli`, `iina-plugin`, `OpenInIINA`; **remove the `SWIFT_VERSION` override for `iina-plugin`** | leaves: 6, app: 5 | Already built green |
| **2. Safe switches** | P0-11 and P1-10 first. Then complete checking for the app, as warnings. Ledger `static let` changes, P0-10, P1-20, `Mutex` for shared state | app: 5 + complete | Complete checking without P1-10 removes the web views' navigation policy |
| **3. mpv, FFmpeg, player** | In this order: **P0-1 (mpv hook), P1-1 and P1-9 → P0-2** → P0-3 → P1-2. Then P1-3 to P1-5, P1-7, P1-8, P2-4, P2-7, P2-15 | 5 + complete | P0-2 waits for every user of the mpv handle, so none of them may wait for main. P1-2 is safe only after P0-2 |
| **4. Plugin runtime** | Rest of P0-1, P0-5, P0-6, P1-6, P1-11 to P1-15, P2-9, P2-10 | 5 + complete | Every JS entry must be on main before the API classes are isolated |
| **5. Network and UI races** | P0-7, P0-8 (drop `Just`), P0-9, P0-4; P1-16 to P1-19, P2-11, P2-12 | 5 + complete | P0-4 would crash after PR 7, with no warning |
| **6. Default isolation** | `SWIFT_DEFAULT_ACTOR_ISOLATION = MainActor` for `iina` only, with the `nonisolated` list from section 1. P2-2, P2-3, P2-5, P2-6, P2-8 | 5 + complete + `MainActor` | Violations are still warnings here, and nothing traps |
| **7. Language mode** | `SWIFT_VERSION = 6` in `Configs/Shared.xcconfig`. Remove the six `@preconcurrency` and `@unchecked` uses and `executeOnMainThread` | **6 everywhere** | Last, because this is what arms the runtime traps |

**Before merging PR 7**, run the app with the Thread Sanitizer and cover: open, switch and close files quickly; a plugin with `addHook`, `exec` output hooks and `iina.ws`; a plugin update during playback; the About window; thumbnails; media keys; display sleep. The compiler cannot see these paths.

Update the matching Node checks (P2-13) in the same PR as the code they pin.
