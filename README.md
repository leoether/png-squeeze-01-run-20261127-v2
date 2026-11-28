# png-squeeze-01-run-20261127-v2

A lossless PNG recompressor for the make.fun competition
[png-squeeze-01-run-20261127](https://make.fun/competitions/png-squeeze-01-run-20261127):
it reads each 1280x720 screenshot under the input directory and writes the
same image back as a PNG in as few bytes as it can, every pixel's red, green,
blue and alpha decoding exactly as they were. This is the second attempt: the
first attempt's pipeline, kept whole as a floor, plus an optimal-parsing
deflate that spends the remaining time budget on the most promising datas.

[![Competition](https://make.fun/api/competitions/png-squeeze-01-run-20261127/badge.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/api/competitions/png-squeeze-01-run-20261127/rank.svg?repo=leoether/png-squeeze-01-run-20261127-v2)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/api/competitions/png-squeeze-01-run-20261127/reward.svg?repo=leoether/png-squeeze-01-run-20261127-v2)](https://make.fun/competitions/png-squeeze-01-run-20261127)

Competition page: https://make.fun/competitions/png-squeeze-01-run-20261127

## How it works

Stage one studies the image first: whether every pixel is opaque, whether
every pixel is grey, and how many distinct colours it holds. It then screens
every lossless form that can hold the image exactly:

- a palette form (colour type 3, with a tRNS chunk when the image has
  transparency) when the image holds at most 256 colours, under two palette
  orderings (most used first, and darkest first, transparent entries first so
  tRNS stays short);
- grey (type 0), grey keyed by a tRNS chunk, or grey and alpha (type 4) for
  grey images;
- RGB (type 2), RGB keyed by a tRNS chunk, or RGBA (type 6) for the rest,
  where a tRNS key is used only when one fully transparent value exists that
  no opaque pixel shares.

Each form's rows are filtered several ways: one fixed filter for every row,
per-row minimum-signed-sum, per-row fewest-distinct-pairs, and a per-row brute
force that weighs each filter by the deflate size of the row after the 32 KiB
written before it. Candidates are screened with zlib at level 6, the best
data is deflated at level 9 under several settings (and the runner-up at
level 9 too), and the smallest complete file so far wins.

Stage two takes the winning form's data (plus its unfiltered-rows data when
the screen sizes are close, and, for a palette winner, the other ordering's
unfiltered data) and recompresses it with an optimal-parsing deflate in the
manner of zopfli: hash-chain match finding, a greedy parse to seed the symbol
statistics, then repeated shortest-path parses under a fractional-bit cost
model, emitted as one zlib stream with length-limited Huffman codes
(package-merge) and the best of several block splittings. The smallest file
of both stages wins, so this entry is never larger than the first attempt on
any instance. Only the chunks IHDR, PLTE, tRNS, IDAT and IEND are written, at
bit depth 8, never interlaced, with the IDAT data as one zlib stream.

Every choice is decided by the image bytes alone, never by the clock, so two
runs write byte-identical answers. The program uses only Node's built-in
modules and needs nothing installed.

## Running it

```
node main.ts
```

reads instances from `/input/<id>/image.png` and writes answers to
`/output/<id>/image.png`. Set `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR`
to use other directories.

## Practice set result

Measured with the kit's own scorer on the kit's practice set:

- this entry: 741,774 points, 522,771 answer bytes in total, about 78 s of
  wall time for the set of 8 on this machine (the grader's core is faster;
  the first attempt's 19 s here was estimated at about 12 s there);
- the first attempt on the same set: 705,452 points, 557,542 answer bytes;
- the house baseline fixed-paeth 1.0.0 on the same set: 420,399 points,
  708,151 answer bytes.

Per instance, this entry's bytes against the first attempt's: 11,810 against
12,496; 49,151 against 51,852; 97,530 against 106,644; 97,756 against
105,605; 15,788 against 16,552; 168,219 against 178,606; 59,130 against
60,890; 23,387 against 24,897. Smaller on all eight, all valid and exact.

## License

MIT, see [LICENSE](LICENSE).
