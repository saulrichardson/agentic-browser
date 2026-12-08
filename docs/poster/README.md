# Project poster

[A Browser Agent Built for a Laptop (PDF)](poster.pdf) is a single 36-by-24-inch landscape poster. [poster.html](poster.html) is the editable source and [poster.png](poster.png) is the repository preview.

The diagram shows the current workspace order and the model's clone/live review before replay. The serving panel summarizes the broader project's model compression and prefix-reuse work.

To regenerate with Google Chrome installed:

```sh
node scripts/render-poster.mjs
pdftoppm -scale-to 1800 -singlefile -png docs/poster/poster.pdf docs/poster/poster
```

Run from the repository root. `pdftoppm` is part of Poppler (`brew install poppler`). The PDF keeps vector diagrams and text for printing.
