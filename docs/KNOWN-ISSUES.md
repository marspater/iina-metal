# Known issues

Open problems found by audits of this fork, confirmed still present by reading the code on
20 December 2026. None has been reproduced in the running app. The player checks that still
need a person are in [`gate-results.md`](gate-results.md); HDR gaps are in [`HDR.md`](HDR.md).

## Swift 6

The app builds in Swift 5 language mode (`Configs/Shared.xcconfig`). The crash and race fixes from
the Swift 6 audit were applied without switching modes; the full migration has not been planned.

## Upstream mpv, not patched here

ThreadSanitizer reports a data race on `it->referenced` in `video/mp_image_pool.c` when a decoder
is torn down on a file switch. It reproduces on mpv's own `macvk` context. No crash or bad frame
has been seen. It has not been reported upstream.

## Left open by the audit of 24 December 2026

Not decided by reading the code, and not tried in the running app:

- Closing the window during the native full screen animation, with "black out other monitors" on.
- Closing the window while in Picture in Picture.
- A possible hang when a large HDR file ends.

Known and left for later:

- Plugin permissions are not enforced. The install sheet says what a plugin can reach, including
  viewing history; see [`PLUGINS.md`](PLUGINS.md).
- The dependency drop is not published, so CI does not build the app or start it on macOS 26
  ([`CI.md`](CI.md)).
- A plugin's playlist add made right after opening a folder or a file on a remote volume is not
  held back until the open finishes.
- `mpv_` options in an `iina://` link may not carry to the entries of a playlist file the link names.
  Not tried.
- After a command-line start, one Finder open of that same file is ignored if macOS never delivered
  the command-line file as an open event.

Changed after that audit and not checked against the real service or player:

- Shooter subtitle search now sends the file name instead of the full path. Whether the service
  accepts a bare name is unconfirmed.
- The OpenSubtitles download link is fetched without the login token.
- The fixes were checked by tests and a Debug build. Nobody has played files through them.
