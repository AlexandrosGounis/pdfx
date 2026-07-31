<div align="center">

# PDFx

**One file. Many documents. Still a PDF.**

<br>

<a href="https://pub-2f99e567a5f04aefb5e8cb75acb90ef7.r2.dev/PDFx.zip">
  <img src="https://img.shields.io/badge/Download-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download" height="44">
</a>&nbsp;
<a href="https://pdfx.zip">
  <img src="https://img.shields.io/badge/Live Demo-4285F4?style=for-the-badge&logo=google chrome&logoColor=white" alt="Download" height="44">
</a>
<br>
<br>

[![License: MIT](https://img.shields.io/badge/License-MIT-2e7d32?style=flat-square)](LICENSE)
&nbsp;
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-555?style=flat-square)](#)
&nbsp;
[![Format spec](https://img.shields.io/badge/format-spec-e08a00?style=flat-square)](SPEC.md)

<br>

<img src="assets/pdfx.png" alt="PDFx viewer" width="820">

</div>

<br>

## What it is

PDFx is an open, backwards compatible extension of PDF that bundles many documents into a single file, plus a minimal desktop viewer for macOS, Windows, and Linux.

The files produced are fully valid PDFs: open them anywhere and every page shows in sequence. Open them in PDFx and it splits back into the original documents. Plain single PDFs work as they are.

Drag and drop `.pdf` files, images or folders anywhere in the window. Each document renders as a horizontal strip of pages, and documents stack vertically. Reorder or remove them, then **Export PDF** to save the whole collection as one file.

See [SPEC.md](SPEC.md) for the format. It is short: the entire trick is one embedded JSON manifest.

## How to run

Built with Electron, Vite, TypeScript, and React. PDF rendering by [pdf.js](https://mozilla.github.io/pdf.js/), assembly by [pdf-lib](https://pdf-lib.js.org/).

```bash
yarn              # install
yarn dev          # run in development
yarn dev:web      # run on the web
yarn build:mac    # build:win for windows, build:linux for linux
```

_The AI assistant needs a provider API key: copy `.dev.vars.example` to `.dev.vars`, and set your key (Google, Anthropic, or OpenAI)._

## Reliable PDF translation boundary

Reliable translation jobs are available in the native desktop build. The supported MVP envelope
is text-native PDFs with an extractable text layer. OCR and scanned-page translation are outside
that guarantee.

- PDF structure invariants are checked automatically before a translated candidate can be
  applied.
- Raster artwork comparison is advisory. A warning calls for visual review; it is not a proof
  that artwork is unchanged.
- Linguistic correctness is not automatically verified. The export report says
  `not-reviewed` unless a separate human review is recorded.
- Incomplete local staging expires after 24 hours. Provider responses and candidate PDFs remain
  private staging artifacts until apply, cancel, discard, expiry, or successful export cleanup.

After a native translated export, PDFx writes a minimal provenance report beside the PDF. Its
name is `<export path>.translation-<full PDF SHA-256>.json`. The report contains hashes and QA
states, not source text, prompts, provider responses, file paths, or page runtime identifiers.
It identifies the exact bytes written to the PDF and keeps each candidate hash as historical
provenance. It does not prove authorship or authenticity.

The PDF is written first, then the report, then the lightweight job manifest is finalized and
removed. If the PDF succeeds but report writing or finalization fails, PDFx reports partial
success and retains the manifest for retry or 24-hour expiry. That provenance retry remains
available only while the translated document stays open. After an app restart, the applied
record is not listed as recoverable and only remains until expiry. An ordinary web export is
unchanged because durable translation-job provenance is unavailable in the web build.

## License

MIT
