# ADR-0107: Container quantities scale fractionally below the authored servings

Status: accepted (2026-12-02) — implemented in PR #128

## Context

Issue #127: every recipe scaled BELOW its authored servings renders
container quantities as one whole container. Recipe 11841 authors
`¾ (227 g) block` cheddar cheese at 6 servings; at 1–5 servings the
detail sheet and the grocery list both show `1 (227 g) block` although
the honest need is 0.125–0.625 of a block (28–142 g). At 9 servings the
render jumps to `2 (227 g) blocks` (need 1.125).

The cause is one line in `containerContribution`
(`src/lib/containers.ts`):

```ts
return Math.max(1, Math.ceil(count * factor - 1e-9))
```

The `min 1` floor of ADR-0017 ("you cannot buy 1.7 packages") is applied
UNCONDITIONALLY — including when `factor < 1`. But ADR-0017's written
rule scopes the ceiling to scaling ABOVE the authored servings:
"contribution is `count` at the authored servings and
`ceil(count × factor)` above them (min 1)". Below the authored
servings the correct reading is the reverse: the recipe never needed a
whole container to begin with (the catalog authors the fraction), so a
fractional contribution is honest — exactly the `¼ (142 g) pkg` shape
ADR-0017's own rendering grammar already permits at the grocery
line (`3/2 small bunch`, fractional merged sums).

Blast radius (scan of `public/data/recipes/*.json`, 2026-12-02): 194
line items phrase a container unit below 1 (181 `block`, 13 `pkg`) —
all forced to "1 container" on any 1–5-serving render.

## Decision

1. **The min-1 floor applies only above the authored servings.**
   `containerContribution(count, factor)` becomes:

   ```ts
   if (factor === 1) return count
   if (factor < 1) return count * factor
   return Math.max(1, Math.ceil(count * factor - 1e-9))
   ```

   A fractional container BELOW the authored servings renders with
   ADR-0017's fraction grammar (`¼ (142 g) pkg`, `3/8 (227 g) block`).
   Above it, the purchasable ceil is unchanged — the waste-aware
   purchase answer ("you buy the whole package") only ever applies when
   the scaled need GROWS past what a fraction describes.

2. **The grocery merge keeps list-level ceil semantics for whole-quantity
   sums.** `grocery.ts` sums per-entry contributions and renders the sum.
   With fractional entries entering the sum, the merged amount can now be
   fractional below base servings — that is the intended display
   (ADR-0017's grammar already renders fractional merged counts). NO new
   list-level ceil is added: the merged sum is the honest need; only the
   Auto-Plan waste ledger keeps its own purchase-level ceil.

3. **The Auto-Plan waste ledger keeps its purchase ceil.** `packPlanner`
   sums `containerContribution` outputs into `totals` and applies
   `packagesBought = ceil(sum)` (`src/lib/packPlanner.ts`). Fractional
   per-entry contributions below base servings flow through unchanged:
   the final ceil over the summed need is the purchase answer, and it can
   now only DECREASE (e.g. a 3-serving base meal's `¾` block contributes
   0.375 instead of 1). Auto-Plan package counts are computed per
   comparison, not persisted, so no migration applies.

4. **Legacy cleared-claims widen from equality to coverage for container
   units.** A captured legacy (approx) container claim hides the grocery
   line when `claimed amount ≥ current rendered key amount` (same 0.02
   tolerance), not only when equal. Claims captured under the old floor
   (e.g. `1 (227 g) block` cleared at 3 servings) stay hidden under the
   new fractional render (`3/8 (227 g) block`): the household cleared
   MORE than the current need, which covers it. Exact shadow claims
   (ADR-0094) need no change — both sides re-derive through
   `containerContribution` at the current factor and remain
   self-consistent by construction.

5. **Display surfaces change behavior, not vocabulary.** `measuredQuantity`
   (detail sheet "Scaled for N", cooking checklist chips) and the grocery
   list render through `formatContainerQuantity`, which already handles
   fractional counts with the fraction grammar. No new display rule is
   introduced; the same helper now receives fractional counts it was
   already written to format.

## Consequences

- Scaling DOWN a recipe shows honest fractional container amounts
  (`¾ (227 g) block` stays `¾`-proportional below 6 servings) instead of
  inflating every block/pkg/bunch to a whole one.
- Shopping semantics: below base servings the grocery line is a NEED, not
  a purchase instruction — consistent with how spoon/measure units
  already behave there (ADR-0009 linear scaling). The purchase ceil
  remains the Auto-Plan ledger's concern.
- 194 catalog line items change their rendered amount on 1–5-serving
  plans; every one of them was previously overstated.
- Positive amounts that the 1-decimal fallback would print as `0` keep an
  exact small fraction (`1/24` for a `¼ (142 g) pkg` at 1 of 6 servings)
  or enough decimals to stay nonzero and parseable — the grocery key's
  container basis must re-parse (`grocery.ts:1236`).
- Existing unit specs that encode the old floor below base servings are
  rewritten to the new contract: the below-base pins become fractional
  (`(0.75, 1/3) === 0.25`, `(0.75, 5/6) === 0.625`) while the scale-UP
  pin `containerContribution(0.25, 2) === 1` is KEPT — it was always a
  scale-up case (`ceil(0.5) = 1`) and Decision §1 preserves it verbatim
  (as-built reconciliation, PR #128).

## Alternatives considered

- **Keep the floor, add a mass annotation** (`1 block · need 85 g`):
  rejected — it keeps the dishonest count as the headline and adds a new
  display surface to maintain; the fraction IS the need.
- **Floor only for container nouns that are truly indivisible purchases
  (cans, jars) and fractions for blocks**: rejected — the catalog's
  annotation `(227 g)` already tells the shopper what a fraction weighs,
  and a noun table split would add a third scaling vocabulary for no
  evidence blocks are more divisible than cans (both are cut/scooped in
  practice). One rule, one vocabulary (DRY).
- **List-level ceil after merging fractional contributions**: rejected —
  the grocery list is a needs list; ceil belongs to the purchase ledger
  (packPlanner), which already has it.

## Decision log (coding-philosophy: DRY > SOLID > KISS)

- DRY: one contribution rule with a factor sign-aware floor, instead of
  per-surface or per-noun overrides. SOLID: the contribution function
  stays the single seam every caller already imports. KISS: two lines
  changed, no new types, no migration.
- Coverage-over-equality for legacy claims trades exactness for
  monotonicity: a claim can hide a line it over-covers but never hide one
  it under-covers — the conservative direction for "already have it".

## Change note (2026-12-03, PR #128 review)

Qodo found that `formatFraction` sent sub-0.05 amounts through
`formatAmount`'s one-decimal rounding, so a user-authored `¼ (142 g) pkg`
scaled from six servings to one rendered `0 (142 g) pkgs` and its grocery
key stopped parsing as a container quantity. The fraction grammar now
keeps an exact small fraction (`1/24`) for such amounts, falling back to a
nonzero decimal only when no denominator in `SMALL_FRACTION_DENOMINATORS`
exactly represents the value. `UNICODE_FRACTIONS` also gained `⅙`/`⅚`
(and all three Python `parseQuantity` mirrors) so the sixth-grid glyphs the
formatter already emitted parse back into exact container claims. No change
to the scaling rule, the merge, the Auto-Plan ledger or the clear-claim
coverage rule — this repairs the display/key seam that Decision 5 assumed
already existed.
