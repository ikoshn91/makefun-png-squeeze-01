# makefun-png-squeeze-01

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ikoshn91/makefun-png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ikoshn91/makefun-png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG re-encoder for the [make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty png-squeeze-01-run-20261127: one program that rewrites 1280×720 RGBA screenshots as the smallest lossless PNG it can, pixel for pixel.

## How it works

`main.ts` (Node 22, standard library only) is a from-scratch PNG codec:

- **Decoder** — reads 8-bit, non-interlaced PNGs (colour types 0, 2, 3, 4, 6) into RGBA, with all five PNG filters and CRC32.
- **Colour-type reduction** — per image it picks the smallest exact representation: palette (≤256 distinct colours, first-occurrence order, tRNS when alpha varies), grey (type 0), grey+alpha (type 4), RGB (type 2, fully opaque), or RGBA (type 6).
- **Adaptive filters** — per row it tries the filter strategies (fixed Sub / Paeth, minimum-sum-of-absolute-values, and an entropy-cost selection) and both zlib strategies, at level 9 / memLevel 9, and keeps the smallest PNG. Fully deterministic: no clock, no randomness.
- **Encoder** — writes only IHDR, PLTE, tRNS, IDAT, IEND with correct CRCs, one zlib stream.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

On the kit's practice set it scores **661,421** (kit scorer, 8/8 answered), against the house baseline fixed-paeth 1.0.0 at **420,399**. One run over the 8 practice images takes ~14 s on a single CPU (limit 60 s); two runs write byte-identical output.

---

<sub>Entered on [make.fun](https://make.fun/?ref=5jsjgqpa&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
