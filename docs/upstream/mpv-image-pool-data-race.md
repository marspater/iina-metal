# ThreadSanitizer: data race on `it->referenced` between `mp_image_pool_get_no_alloc` and `unref_image`

## Versions and environment

- mpv `412645e6e2cec228d6f3360e0e88f1f6bcdeddb1` (master as of 2026-12-15). `video/mp_image_pool.c` is
  byte-identical at this commit and at `35efcf5` (master, 2026-11-23), so the analysis applies to both.
- libplacebo `4509580f` (7.418.0), FFmpeg 9.0.2 (`libavcodec` 63.24.100, `libavutil` 61.19.100), Vulkan 1.4.363.
- macOS 27.3, arm64, Xcode 27.0 (27A266a), clang as shipped.
- libmpv built with `-Db_sanitize=thread` and `-Dgl=disabled -Dvulkan=enabled`, run under a small host
  application that owns a `CAMetalLayer` and drives libmpv over its JSON IPC socket. `libclang_rt.tsan_osx_dynamic.dylib`
  is linked into the host, so TSan is active for libmpv itself.

## Reproduction

1. Build libplacebo and mpv with `-Db_sanitize=thread`, `-Dlibmpv=true`, `-Dcplayer=false`, direct rendering at its
   default (`--vd-lavc-dr=auto`).
2. Play a 1080p H.264 file, then issue two `loadfile <file> replace` commands with a seek between them, and let the
   second load complete. Continuous resizing for 60 s without file changes does **not** reproduce it, and steady
   playback does not reproduce it either: the race needs a decoder teardown.
3. Repeat the same operations with `--gpu-context=macvk`, which is upstream's own macOS Vulkan context and has no
   host-supplied layer. It reproduces there too.

Expected: no ThreadSanitizer report, or a report pointing at fork-specific code.
Observed: one or two TSan reports per file switch, with the stack below, in both contexts.

```
WARNING: ThreadSanitizer: data race (pid=37243)
  Read of size 1 at 0x000111b75e90 by thread T6 (mutexes: write M0):
    #0 unref_image (libmpv.2.dylib:arm64+0x18c45c)
    #1 (libavutil.61.19.100.dylib:arm64+0x165d4)
    #2 vd_lavc_destroy (libmpv.2.dylib:arm64+0x1797b8)
    #3 filter_destructor
    #4 ta_free
    #5 decf_destroy
    #8 mp_filter_free_children
    #12 uninit_video_chain
    #13 play_current_file
    #15 core_thread

  Previous write of size 1 at 0x000111b75e90 by thread T28 (mutexes: write M1, write M2, write M3):
    #0 mp_image_pool_get_no_alloc (libmpv.2.dylib:arm64+0x18c33c)
    #1 get_buffer2_direct (libmpv.2.dylib:arm64+0x17c6a8)
    #2 (libavcodec.63.24.100.dylib:arm64+0x19bb20)

  Location is heap block of size 88 at 0x000111b75e40 allocated by thread T20:
    #0 malloc
    #1 ta_alloc_size
    #2 mp_image_pool_add (libmpv.2.dylib:arm64+0x18c4f4)
    #3 get_buffer2_direct
    #4 (libavcodec.63.24.100.dylib:arm64+0x19bb20)

SUMMARY: ThreadSanitizer: data race in unref_image+0x34
```

## Analysis

`struct image_flags` carries a `referenced` flag per pooled image. Two accesses matter:

`video/mp_image_pool.c:108` — the free callback, documented as the only function allowed to run on a different
thread:

```c
static void unref_image(void *opaque, uint8_t *data)
{
    struct mp_image *img = opaque;
    struct image_flags *it = img->priv;
    bool alive;
    pool_lock();                          // :113
    mp_assert(it->referenced);            // :114
    it->referenced = false;               // :115
    alive = it->pool_alive;
    pool_unlock();
    if (!alive)
        talloc_free(img);
}
```

`video/mp_image_pool.c:171` — the allocation side, which writes the same flag **outside** that mutex:

```c
    // Reference the new image. Since mp_image_pool is not declared thread-safe,
    // and unreffing images from other threads does not allocate new images,
    // no synchronization is required here.
    ...
    struct image_flags *it = new->priv;
    mp_assert(!it->referenced && it->pool_alive);   // :170
    it->referenced = true;                          // :171
    it->order = ++pool->lru_counter;
```

The comment's premise holds for the allocator path but not for the free path: `unref_image` is reached from
`vd_lavc_destroy` on the core thread while the decoder thread may still be inside
`mp_image_pool_get_no_alloc`, so the plain `bool` is written and read concurrently with no ordering between them.
The `mp_assert(it->referenced)` at `:114` is the read TSan reports; the plain store at `:115` races the store at
`:171` the same way.

The path that reaches it, all in `video/decode/vd_lavc.c`:

- `:123` declares the option; `:137` its default is `-1`, i.e. auto.
- `:822-825` installs the decoder callback when direct rendering applies:

```c
    if (!ctx->use_hwdec && ctx->vo && lavc_param->dr) {
        avctx->opaque = vd;
        avctx->get_buffer2 = get_buffer2_direct;
    }
```

- `:1093` `get_buffer2_direct()` allocates through `mp_image_pool_add()` / `mp_image_pool_get_no_alloc()` on the
  decoder thread (`vd_lavc.c:1521-1522` create `dr_pool` and `hwdec_swpool`).
- On a file switch the chain `uninit_video_chain` → `play_current_file` destroys the filter chain
  (`filter_destructor` → `ta_free` → `decf_destroy` → `vd_lavc_destroy`) and releases the last reference to an
  image while the previous decoder thread is still returning it from `get_buffer2_direct()`.

## Suggested fix

Take the pool mutex around the reference update, or make `referenced` an atomic:

```c
    struct image_flags *it = new->priv;
    pool_lock();
    mp_assert(!it->referenced && it->pool_alive);
    it->referenced = true;
    pool_unlock();
    it->order = ++pool->lru_counter;
```

`pool->lru_counter` is only touched from the allocating thread, so it can stay outside. Taking the mutex also
makes the comment at `:150-152` true as written, and it keeps `it->referenced` a plain bool, which is the smallest
change to a structure whose lifetime rules are easy to get wrong.

## Fork-side disposition

Your call whether this is worth a patch; from this side it is deliberately not patched:

- The race is in the image pool, not in anything the fork adds. It reproduces on upstream's own `macvk` context
  with no fork code in the process, which is why it was reported rather than worked around.
- It is a race on one `bool` in a teardown path, so the observed failures are none: no crash, no corrupted frame,
  no drop in any run. The fork's checks (steady-state resizing, playback, HDR, file switching) do not fail on it,
  and the fork's TSan runs report zero races in steady state.
- A local patch would rewrite the allocation path of `mp_image_pool.c`, which direct rendering and hardware
  decoding both depend on, and would have to be re-verified at every upstream sync. The fork carries exactly one
  mpv patch, for an embedding context that upstream has no reason to own; adding a second patch to a subsystem
  upstream is actively changing is not worth the maintenance.
- Recorded in the fork's `docs/UPSTREAM-SYNC.md` notes as a known upstream issue rather than carried as a patch.

---

### Draft notes (not for sending)

- Verified by me at `412645e6` by reading the tree: file:line numbers above, the comment text, the option default,
  the callback-install condition, the pool creation, and that `video/mp_image_pool.c` is byte-identical to the
  previous pin (`cmp`).
- **Not** produced by me: the TSan transcript. It is quoted from the fork's own TSan run
  (`handoffs/META-3/logs/tsan-race-report.txt`, and a second independent run in the META-24 report), both against
  libmpv built from the same `mp_image_pool.c`. Re-running TSan here would need a player window; the transcript's
  frame list matches the source path exactly, so it stands as observed evidence but should be re-captured before
  sending if a maintainer asks for a self-contained log.
- The suggested fix is untested — it is the smallest correct change by reading, not a build I ran. If this is to be
  sent, build it first.
- Template fragments to replace before sending: the pid, the addresses and the two `0x…` dylib offsets in the
  transcript, and the host-application sentence, which should name the embedder in whatever way you are happy to
  make public.
