# Project poster

The [poster](poster.pdf) illustrates the browser workflow, editable workspace, and local deployment. The [preview](poster.png) and [HTML source](poster.html) are included.

To regenerate it with Google Chrome and Poppler installed:

```sh
node scripts/render-poster.mjs
pdftoppm -scale-to 1800 -singlefile -png docs/poster/poster.pdf docs/poster/poster
```
