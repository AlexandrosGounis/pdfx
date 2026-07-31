# PDF translation regression policy

This file records failure classes that PDFx must not reintroduce. It is a living checklist: every
new translation or rendering defect must add a focused automated regression test and, when it
represents a new class of failure, a new invariant here.

## Corpus calibration gate

Architecture and QA thresholds must be calibrated against the failing and corrected outputs of
the headless translation regression corpus before they become blocking.

## Permanent invariants

- Reflow every segment on a translated multi-segment line. Do not leave unchanged neighbours at
  their original x-position when translated text changes width.
- Re-embed usable source fonts when possible. Validate real glyph coverage, including non-empty
  outlines, before selecting a font.
- Pick one compatible font per style group so adjacent translated runs do not switch typeface
  because only one run contains an accented glyph.
- Preserve French accents and other required glyphs. Missing source glyphs must use a compatible
  fallback consistently.
- Size paragraphs against all available lines and slots, not only the shortest original segment.
- Reflow prose around fixed inline anchors, metrics, columns, and tab stops without moving the
  anchors or merging independent layout lanes.
- Keep small adjacent citations and footnote markers attached to the translated run. Preserve
  their superscript baseline and move them after the translated text.
- Keep structured citation runs unchanged, including their text and style, and re-anchor them
  after the translated run instead of translating or flattening them into surrounding prose.
- Recognize adjacent citation markers in plain digits, Unicode superscripts, bracketed or
  parenthesized numbers, and common footnote symbols. Re-anchor each marker exactly once.
- Resolve the resources actually referenced by Form XObjects. Do not assume that every
  overlapping form contains removable text.
- Resolve font resources recursively through nested Form XObjects. A font inherited or referenced
  below the page resource dictionary must remain discoverable for extraction and rewriting.
- Traverse every actually referenced Form XObject without a fixed depth cutoff. Guard cycles by
  object identity so a deep or mutually recursive resource graph terminates without hiding fonts.
- Redact surgically: remove the target text while preserving form artwork, decorations,
  backgrounds, photographs, and original colours.
- Keep a rewritten PDF editable and translatable again. Font aliases and text state created by a
  previous PDFx pass must remain readable by the next pass.
- Preserve page boxes, orientation, ordering, links, numbers, citations, bullets, heading
  hierarchy, and non-text artwork during translation and export.
- Resume interrupted translation only from hash-attested artifacts on durable storage. A fresh
  store, runner, plan, runtime page mapping, and candidate builder must not call the provider
  again for pages whose response and candidate were persisted before the interruption.
- Persist each complete provider response in a job-scoped cache addressed by its request hash
  before returning it to the runner. A restart after that durable write but before the manifest
  records `requestHash` and `responseHash` must recover the hash-validated response without a
  second provider call.
- Actively enforce the 24-hour staging deadline while the main process remains open and idle.
  Schedule the next exact `expiresAt`; a purge failure must be logged and retried without
  overlapping sweeps.
- Bind structural QA to an immutable export snapshot. Any later page edit, addition, removal,
  duplication, mapping loss, or reordering must remove an aggregate `pdfStructure: passed`
  claim.
- Invalidate a ready manifest synchronously when a post-check page, mark, form, or element
  mutation arrives. Disable Apply before durable settlement, and never let Apply clear the
  `modified-after-check` marker; only a new preparation may rebuild that provenance.
- Treat marks, elements, and active form values already present when export starts as
  `modified-after-check`, even when they produced no post-check mutation event.
- Hash the exact `Uint8Array` written as the exported PDF. Write its content-addressed,
  privacy-minimal provenance sidecar only after the PDF succeeds, and finalize staging only
  after the sidecar succeeds.
- Treat PDF-only success honestly. A sidecar or finalization failure after PDF write must retain
  the lightweight manifest for retry or expiry and must not claim provenance was finalized.
- Compare annotations and links during QA, including their counts, targets, page associations, and
  rectangles. A visually similar page is not equivalent if its interactive navigation changed.
- Compare the complete semantic annotation graph, including additional and chained actions,
  scripts, files, flags, fields, contents, and page references. Unreadable, cyclic, or oversized
  payloads must fail closed instead of being treated as equal.
- Preserve legacy and NameTree destinations as well as direct and named GoTo links. Carry
  hash-attested page provenance through one-page candidates, remap cross-page targets only after
  the final document is assembled, remove private provenance keys, and block missing or ambiguous
  targets.
- Never trust private navigation keys merely because they occur in imported PDF bytes. Recompute
  ordinary navigation from the real page tree; only sources loaded from a hash-validated internal
  candidate may carry the runtime navigation capability, and every final document must strip it.
- Freeze that navigation capability with the exact preflight source hash, page index, and revision
  so durable source reloads cannot silently downgrade a second translation pass.
- Attest the raw destination graph as well as its semantic target, including the object behind an
  unchanged indirect reference. A provenance-marked cross-page link may defer remapping, but a
  changed or detached raw target must still block QA.
- Preserve every legacy and NameTree destination whose target page is exported, including names
  not referenced by a page annotation. Merge destination trees with other catalog name branches
  and block contradictory definitions instead of choosing one silently.
- Preserve only explicitly allowlisted non-destination catalog name branches. Existing embedded
  files may survive export, but active branches such as document-level JavaScript must not.
- Normalize an annotation `/P` association to the copied page-tree node. A detached dictionary
  that only resembles a page must never compare equal to the actual containing page.
- Never rasterize away annotations, page actions, or named destinations as an export fallback.
  If surgical redaction cannot preserve an interactive page, fail closed before writing output.
- Compare, attest, and remap page-level additional actions as well as annotation actions. A
  cross-page `/GoTo` under page `/AA` must never pass QA with a detached target.
- Reserve `pdfx-manifest.json` for the generated PDFX manifest. If a source already contains an
  attachment with that name, fail closed instead of replacing or hiding user-owned content. A
  strictly validated manifest from an earlier PDFX generation may be replaced during PDFX
  round-trip. Enforce the reservation on both the NameTree key and the FileSpec `/F` and `/UF`
  names so aliases cannot bypass it.
- Preserve active form values when Apply replaces a shared multi-page source with one candidate
  source per page. Keep both original and candidate source keys so Apply, Undo, and Redo all fill
  and invalidate export provenance consistently.
- Distinguish ordinary, translated, and blocked export capture. Once translated candidates become
  visible, retain their lineage through pending or rejected manifest persistence; never write an
  ordinary export, cancel the job, or delete its record until applied provenance is durable and
  its PDF plus sidecar are finalized.
- Apply the same translation capture gate and provenance finalization to every writable export
  surface, including PDF, PDFX, and ZIP. A blocked capture must cause zero file writes.
- Serialize prepare, Apply, Cancel, and Discard behind one synchronous mutex. Cancel may preempt
  preparation, but it must not race Apply; while Cancel or Discard is active, Apply and Discard
  attempts must have no side effects.
- Classify response-cache read and write failures as retryable local staging failures. They must
  remain blocking without being reported as provider failures or entering the provider retry
  policy.

## Required workflow for every reported defect

1. Start from the original source PDF and identify the exact printed page and PDF page.
2. Confirm the root cause with evidence such as extracted segments, font metadata, content-stream
   inspection, bounding boxes, or rendered pixels.
3. Add a regression test that fails before the production change. Prefer a minimal fixture, but
   retain the real page geometry when layout relationships caused the defect.
4. Implement the general rule in the translation, fitting, font, redaction, or export pipeline.
   Do not treat a hand-patched output PDF as the reusable fix.
5. Run:

   ```sh
   yarn test
   yarn typecheck
   yarn build
   ```

6. Regenerate the deliverable from the original PDF after ensuring the running application has
   loaded the latest code.
7. Render every output page to PNG and inspect the complete document. Compare the reported areas
   against the source and use bounding-box extraction for overlaps or alignment defects.
8. For reliable translation changes, force one restart after a persisted intermediate page,
   resume with a fresh store and runner, then verify the exported PDF hash against its sidecar.
9. Deliver the verified PDF and commit the implementation together with its regression test.

If the external translation service is unavailable, stop after two or three varied attempts.
Repairing an already translated artifact may unblock delivery, but it does not replace the
general code fix and regression test.
