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
has been seen. Upstream already has it:
[mpv-player/mpv#18807](https://github.com/mpv-player/mpv/issues/18807), open on 24 December 2026.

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
- `mpv_` options in an `iina://` link that names a folder reach the first file only.
- If the history file cannot be read at launch, it is left alone and nothing is saved to it until a later
  launch reads it.
- With "keep open" off, a file still waiting for a slow volume or a folder listing is dropped if the
  file playing ends first.
- A link or plugin add made while the previous file is still loading may not be queued behind it.

Changed after that audit and not checked against the real service or player:

- Shooter subtitle search now sends the file name instead of the full path. Whether the service
  accepts a bare name is unconfirmed.
- The OpenSubtitles download link is fetched without the login token. An anonymous download worked
  against the real service on 24 December 2026; a logged-in one is untried.
- The fixes were checked by tests and a Debug build. Nobody has played files through them.
