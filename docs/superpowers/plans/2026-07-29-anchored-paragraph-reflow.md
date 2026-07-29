# Anchored paragraph reflow implementation plan

**Goal:** Preserve 9pt translated prose whenever an ordered wrap exists around fixed inline
metrics; otherwise choose the maximum feasible size.

**Architecture:** `translate.ts` records provenance, visual coordinates, and original
position-chain lanes. `translate-fit.ts` reserves fixed anchors and rewraps anchor-delimited
prose runs. `translate-wrap.ts` performs full-size-first distribution and exact factor search.

## Completed work

- [x] Add `node:test` regression harness and `yarn test`.
- [x] Mark unchanged requested and line-fill segments as fixed anchors.
- [x] Keep anchors on their original line at extracted size and scale `1`.
- [x] Share the `2.5em` chain-break predicate between fitting and positioning.
- [x] Use visual flow coordinates for rotated pages.
- [x] Rewrap same-style prose runs without crossing anchors.
- [x] Replace the `0.94` shrink steps with a 32-iteration maximum-feasible binary search.
- [x] Use extracted nominal size for fallback fonts when a full-size wrap exists.
- [x] Add 1% Standard 14 metric safety to wrapping and positioning.
- [x] Replace block-global right edges with repeated position-chain lane bounds.
- [x] Solve complete connected components of anchor-delimited runs jointly, including exact
      maximum-size search.
- [x] Include single-slot and initially fitting neighbours in joint component sizing.
- [x] Preserve repeated parallel lanes and complete font-face/font-size style boundaries.
- [x] Add local feasibility counting and most-constrained-first search to avoid exponential
      prefix exploration.
- [x] Memoize failed suffix-capacity states for globally contradictory anchor chains.
- [x] Reflow multiple prose slots on one visual line without double-counting its capacity.
- [x] Add regression coverage for the real six-slot shape, fallback size, exact constrained
      size, anchors on one or both sides of prose, shared-line slots, tab stops, rotations,
      complete style boundaries, joint single-slot sizing, adversarial search order, oversized
      first words, body-size-first fitting, and multi-column isolation from occupancy expansion.
- [x] Run the private CV workload and record width, size, scale, and right-edge evidence.

## Verification gates

- [ ] Independent code review against this design and the diff.
- [ ] `corepack yarn test`
- [ ] `corepack yarn typecheck`
- [ ] `corepack yarn build:web`
- [ ] `git diff --check`
- [ ] Remove the personal fixture and temporary handover; keep the fixture path ignored.
- [ ] Commit without pushing.
