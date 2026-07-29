# Anchored paragraph reflow design

## Goal

Rewrap translated paragraph prose across its existing line slots while fixed inline metrics
stay on their original line. A fixed metric may move horizontally with the preceding prose,
but it never moves vertically, shrinks, or condenses.

## Segment roles and semantic order

`rewritePageSegments` assigns every redrawn segment one explicit role:

- prose: a requested replacement whose text differs from the extracted source;
- fixed anchor: an unchanged requested replacement or an unchanged neighbour added by
  `lineFillReplacements`.

Anchors divide a paragraph block into ordered prose runs. Words may move only between the
original slots of the same run and style. They never cross an anchor or a style boundary, so
the words before and after a metric retain their semantic relationship to that metric.
Runs which meet on an anchor line are solved jointly. The fitter enumerates every ordered word
partition for the coupled runs and rejects combinations whose accumulated text, fixed widths,
and original gaps exceed a line's capacity. It tries nominal size first, then uses the same
32-step maximum-feasible binary search if no full-size combination exists. A component starts
at an overflowing run but includes every connected prose run, including a single-slot or
initially fitting neighbour whose width participates in the joint size solution. Before the
DFS, a local dynamic program counts feasible partitions for each run, rejects a component
with an impossible run immediately, and visits the most constrained run first. Failed suffix
states are memoized by their exact remaining line capacities, so globally contradictory
anchor chains do not re-explore equivalent prefixes. This preserves exhaustive correctness
while eliminating the observed exponential prefix replay. When one visual line contains
several slots from the same run, each keeps its own original envelope so the reflow cannot
count the line's capacity more than once.

A style boundary includes family, weight, italic/condensed state, normalized font face, and
font size within the extractor's `0.25pt` tolerance. Words and size reductions never propagate
across that complete boundary.

## Size policy

The extracted nominal font size is the preferred size for source and fallback fonts alike.
Cap-height compensation must not reduce a translated fallback font when a nominal-size wrap
fits.

`rewrapMembers` first attempts an ordered wrap at factor `1`. If that is impossible, it tests
the legibility floor and binary-searches the monotonic feasible interval for 32 iterations.
The returned factor is therefore the maximum feasible size, not the old coarse `0.94^n`
step. Outside reflowable runs, fitting likewise reduces body size to the exact available
factor before considering horizontal scaling. Condensation is a last resort only when even
the legibility floor cannot contain an unbreakable token in the available slots.

Fixed anchors always use their extracted size and scale `1`.

Standard 14 fonts are viewer-substituted rather than embedded. PDF.js can render their
substitute metrics just under 1% wider than pdf-lib's AFM measurement, so these fonts carry a
`1.01` width-safety factor during wrapping and horizontal positioning. Embedded source and
Unicode fonts use `1`.

## Line slots, chains, and columns

Fitting uses crop-relative visual `flowX`; PDF-space `inkRect` remains limited to glyph,
colour, and occupancy work. This keeps 90-degree and 270-degree pages correct.

Each visual line is split at the same `2.5em` tab-stop threshold used for final positioning.
Chains fit independently, with fixed widths and original internal gaps reserved before prose.

Paragraph room comes from repeated position-chain lanes in the original segments, not one
global right edge per extraction block. Chains on different lines share a lane only when
their starts are within `2.5em`. This lets an indented anchor-line continuation reuse its
established right edge while preventing a left column from borrowing a right column's width. Repeated parallel
starts remain separate lanes. An isolated indented chain can join a paragraph lane only when
they do not coexist on a line and either their starts are within `2.5em` or the original lane
analysis gave them the same right edge; the latter preserves an indented anchor-line
continuation without merging a distant column. Distinct isolated chains on the same line
remain separate tab stops. Occupancy-derived free space can extend an unbounded chain, but it
cannot widen a chain beyond an established lane.

## Regression coverage

`tests/translate-fit.test.mjs` exercises:

1. anchor-delimited prose rewrap without crossing the metric;
2. fixed-anchor size and scale;
3. independent tab-stop chains;
4. rotated visual coordinates;
5. redistribution into spare line slots at full size;
6. the six-slot private-fixture failure shape with fallback metrics at 9pt and scale `1`;
7. the exact maximum factor when 9pt is mathematically impossible;
8. nominal size for embedded and fallback fonts despite cap-height differences;
9. a repeated-lane multi-column bound even when occupancy reports more free space;
10. an oversized first word taking the maximum feasible body size instead of `Tz`;
11. body-size reduction taking precedence over horizontal condensation;
12. prose runs on both sides of an anchor using one another's final widths;
13. an exact joint wrap escaping a stable but undersized sequential solution;
14. connected initially fitting runs participating in a joint solution;
15. connected single-slot prose participating in the joint size solution;
16. maximum-size search for jointly constrained runs;
17. multiple prose slots on one visual line redistributing without a false size reduction;
18. repeated parallel lanes preserving their own words and size;
19. a distant isolated chain remaining outside an established lane;
20. normalized font-face and font-size boundaries preserving their own words and size;
21. locally impossible late runs being rejected before exponential prefix exploration;
22. globally contradictory anchor chains reusing memoized suffix-capacity states.

## Real-fixture acceptance evidence

The diagnostic rewrites one coherent German prose run after a fixed numeric anchor. Its
natural width is `2442.987pt`, up `14.179%` from `2139.606pt`, against `2572.723pt` of
ordered slot capacity.

The end-to-end rewritten PDF re-extracts all six translated lines at `8.999999625pt` and the
anchor at `8.999999625pt`. It contains no `Tz` operators. Every translated right edge stays
within the original lane edge `547.049pt`; the tightest remaining margin is `2.919pt`.

## Non-goals

- creating new baselines or vertical lines;
- moving an anchor to another line;
- moving words across an anchor;
- hyphenation or globally optimal paragraph layout;
- changing the cover fallback or permanent-redaction policy.
