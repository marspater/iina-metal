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
