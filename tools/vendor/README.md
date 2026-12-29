# Audio analysis dependencies

The macOS helper links the following MIT licensed code into the executable. The build copies both notices into the app under `Contents/Resources/licenses/`.

- [libebur128 at 1f3fc73](https://github.com/jiixyj/libebur128/tree/1f3fc73c9526c462405613e4fedca5d0f9fad9fc) provides integrated loudness, loudness range and true peak. The C files, headers and [license](libebur128/COPYING) are unmodified. The build uses pthreads and the system queue header.
- [FLAC Detective at 8235151](https://github.com/Guillain-RDCDE/FLAC_Detective/tree/8235151cc419052c647dc88d0461eb5a6047d6d2/src/flac_detective/analysis/new_scoring) provides the MP3 analysis window from `mp3_grid.py`. [grids.c](../mac/grids.c) adapts the hybrid filter bank and alignment methods from that file and `mdct.py`. See the [license](flac-detective/LICENSE). Sampling, hole counting, evidence checks and thresholds differ. Upstream accuracy figures do not apply here.
