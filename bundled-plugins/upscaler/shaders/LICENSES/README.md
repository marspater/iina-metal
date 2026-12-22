# Vendored shader provenance

Every shader this plugin can name is shipped in `shaders/`, with the licence text it is
distributed under in this folder. Nothing is downloaded at runtime.

| File | Source | Licence | Licence file |
|---|---|---|---|
| `ravu-zoom-ar-r3.hook` | `bjin/mpv-prescalers`, `gather/` | LGPL 3.0 | `LGPL-3.0.txt` |
| `ravu-lite-ar-r4.hook` | `bjin/mpv-prescalers`, `gather/` | LGPL 3.0 | `LGPL-3.0.txt` |
| `nnedi3-nns64-win8x4.hook` | `bjin/mpv-prescalers`, `gather/` | LGPL 3.0 | `LGPL-3.0.txt` |
| `FSRCNNX_x2_16-0-4-1.glsl` | `igv/FSRCNNX` (2017-2021 igv) | LGPL 3.0 | `LGPL-3.0.txt` |
| `SSimDownscaler.glsl` | `igv/SSimDownscaler` | LGPL 3.0 | `LGPL-3.0.txt` |
| `SSimSuperRes.glsl` | SSimSuperRes by Shiandow | LGPL 3.0 | `LGPL-3.0.txt` |
| `KrigBilateral.glsl` | KrigBilateral by Shiandow | LGPL 3.0 | `LGPL-3.0.txt` |
| `CfL_Prediction.glsl` | `Artoriuz/ArtCNN` (2023 João Chrisóstomo) | MIT | `CfL_Prediction-MIT.txt` |
| `ArtCNN_C4F16.glsl` | `Artoriuz/ArtCNN` (2024 João Chrisóstomo, Kacper Michajłow) | MIT | `ArtCNN-MIT.txt` |
| `AdaptiveSharpen.glsl` | 2015-2021 bacondither | BSD 2-Clause | `AdaptiveSharpen-BSD2.txt` |
| `CAS-scaled.glsl` | 2017-2019 Advanced Micro Devices, Inc.; v1.2, ported to mpv by agyild (`//!` removed from two changelog words, which the renderer read as a pass) | MIT | `CAS-FSR-MIT.txt` |
| `FSR.glsl` | AMD FidelityFX Super Resolution, ported for mpv | MIT | `CAS-FSR-MIT.txt` |
| `Anime4K_Upscale_VL.glsl` | `bloc97/Anime4K` | MIT | `Anime4K-MIT.txt` |
| `Anime4K_Restore_VL.glsl` | `bloc97/Anime4K` | MIT | `Anime4K-MIT.txt` |

`mpv360.glsl` is not part of this plugin and lives with the VR plugin.

The plugin's own code is MIT; see `../../LICENSE`.
