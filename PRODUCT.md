# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

PDFx ships as an Electron desktop application for macOS, Windows, and Linux, with a web
development target that shares the React renderer.

## Users

People who assemble, inspect, edit, translate, and export collections of PDF documents while
needing the result to remain a valid, portable PDF. Translation users work with text-native PDFs
whose layout, typography, artwork, references, and document boundaries matter as much as the
translated text.

## Product Purpose

PDFx keeps many source documents in one backwards-compatible PDF and restores their boundaries
inside the app. Its Reliable Translation workflow prepares recoverable page candidates, checks
deterministic structural invariants, and changes the visible collection only after the user
explicitly applies the accepted batch.

Success means that users can see what happened, recover interrupted work, review honest
guarantees, and export the exact document they approved without silent page-by-page mutation.

## Positioning

PDFx combines an open, ordinary-PDF container with a local-first editing workflow. Reliable
Translation separates provider generation, immutable candidate staging, structural QA, explicit
acceptance, and atomic apply instead of treating a conversational success message as proof that a
translation is safe.

## Operating Context

- Users import PDFs, images, or folders into a horizontal-page, vertically stacked document
  canvas, then reorder, edit, translate, and export the collection.
- Translation content is sent to the provider and model configured for the existing AI
  assistant. Job manifests and staged artifacts remain local to the application data directory.
- Incomplete translation jobs are recoverable for 24 hours when their source identities still
  match the open document.
- Translation candidates stay outside the visible collection until an explicit batch apply.

## Capabilities and Constraints

- The PDFx container remains a valid PDF outside the application.
- Reliable Translation supports text-native pages in its current envelope. OCR and scanned-page
  translation require a separate future workflow.
- Structural PDF checks are automated. Raster artwork comparison is advisory. Linguistic
  correctness is not automatically reviewed.
- Guarantee language must remain separate and exact: `PDF structure passed`,
  `Layout review advised`, and `Linguistic review not performed`.
- The product must never label structural QA as `translation verified`.
- Network retries may repeat provider work only when necessary and must never repeat a local
  document mutation.
- Applying an accepted job is one compare-and-swap batch and one undo entry. Cancel or apply
  removes staged source, candidate, and provider-response artifacts.

## Brand Commitments

The product name is PDFx and its public promise is “One file. Many documents. Still a PDF.”
Product language is concise, technically honest, and explicit about state, scope, and guarantees.
It does not inflate automated checks into claims of linguistic correctness.

## Evidence on Hand

- Product overview and run instructions: `README.md`
- Backwards-compatible container format: `SPEC.md`
- Translation defect policy and permanent invariants:
  `docs/translation-regression-policy.md`
- Approved Reliable Translation architecture and guarantee boundary:
  `docs/superpowers/plans/2026-07-30-reliable-translation-jobs.md`
- Existing renderer, toolbar, canvas, themes, and interaction patterns:
  `src/renderer/src/`

No customer testimonials, benchmark claims, or human linguistic-review evidence are present and
future interface work must not fabricate them.

## Product Principles

1. Keep source identity and document boundaries provable.
2. Stage before mutation and make acceptance explicit.
3. Show durable progress, recoverability, and failure states instead of hiding them.
4. Name each guarantee honestly and keep structural, visual, and linguistic confidence separate.
5. Turn every translation defect into a reusable regression rule and test.

## Accessibility & Inclusion

New workflows must be keyboard operable, expose clear focus and status semantics to assistive
technology, preserve readable contrast in both themes, and never rely on color alone. Progress
and error updates need concise text equivalents, and non-essential motion must respect reduced
motion preferences.
