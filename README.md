# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/lively-lynx-26/png-squeeze-01-run-20261127-v2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/lively-lynx-26/png-squeeze-01-run-20261127-v2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Bounty: [make.fun/bounty/png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)

Squeeze 1280x720 screenshots into the smallest lossless PNG. One program,
`main.ts`, answers all 8 instances of a set in one run (60 s wall, Node 22,
stdlib only, deterministic).

## How it works

1. **Decode** each stored PNG to RGBA with a from-scratch PNG reader.
2. **Screen** every lossless form — palette by count / by luminance, grey,
   grey+alpha, RGB, RGBA, plus a tRNS-key form when the image has a single
   transparent value — under every filter choice (fixed None/Sub/Up/Paeth,
   minimum-sum, fewest-pairs, brute force for grey data), weighed by zlib
   level 6. This is the screen the kit's scale compressor uses, plus
   brute force on grey data.
3. **Re-encode** the winner with a single-pass optimal-parse DEFLATE
   (hash-chain longest-match search, shortest-path parse under fixed-Huffman
   costs, trees rebuilt from the parse's own frequencies), and also with
   zlib level 9 under two strategies; the smallest stream wins. The optimal
   parse is what beats the house baseline; the zlib-9 fallback guarantees we
   never do worse than plain zlib on any image.

## Why R2 exists

R1 ("Optimal-parse DEFLATE PNG squeezer", 720,358 practice points) ran its
optimal parse in two passes and timed out on the server's 60 s wall
(46-48 s locally, "the wall budget ran out" at 60,001 ms on the grade), so
it scored nothing. R2 keeps one pass only (chain 192): the second pass
bought ~10 practice points for ~15 s of wall, a trade the wall does not
afford. Brute-force filtering stays only for grey channel data, where it
won by ~4,400 bytes on the practice set; on RGB/RGBA data it cost ~0.5 s
per image for ~800 bytes.

## Practice-set result (kit practice set, 8 instances)

| instance | theme | scale bytes | our bytes | points |
|----------|-------|-------------|-----------|--------|
| i001 | flat | 13,547 | 12,496 | 718.4 |
| i002 | rich | 55,063 | 51,596 | 708.6 |
| i003 | alpha | 107,892 | 104,911 | 685.1 |
| i004 | grey | 110,521 | 101,393 | 721.7 |
| i005 | flat | 18,669 | 16,552 | 742.3 |
| i006 | rich | 185,295 | 176,560 | 698.1 |
| i007 | alpha | 64,285 | 60,890 | 701.9 |
| i008 | grey | 26,807 | 24,897 | 714.2 |

Total: **549,295 bytes, 711,274 points** (house baseline 420,399).
Runtime on the kit practice set, local VM: **30.1 s and 30.3 s** over two
runs, outputs byte-identical. The server ran R1 ~30% slower than local, so
R2's ~30 s local leaves roughly half the wall as headroom.
