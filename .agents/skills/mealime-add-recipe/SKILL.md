---
name: mealime-add-recipe
description: Add a household recipe, ADR-0054 — strict temperature format.
version: 1.0.0
author: Antoine Aflalo (Belphemur), Hermes Agent
license: MIT
platforms: [linux, macos]
metadata:
  hermes:
    tags: [Mealime, Recipes, CIQUAL, Data, flambette]
    related_skills: [mealime-planner-dev, mealime-catalog-data, flambette-adr-records]
---

# Add a User Recipe to flambette

Procedure for adding a household-authored recipe (from the owner's markdown
plus a photo) as a first-class catalog entry — the pancake is the reference
implementation. Authoring is a SCRIPT, never a hand-edited artifact: the
nutrition block is derived from the committed CIQUAL table, and hand-typing
it is exactly the fabrication ADR-0054 forbids.

## When to Use

- The owner hands you a recipe (markdown, text or recipe-app export) + a photo.
- Editing or re-deriving an existing user recipe (same script, idempotent).
- Don't use for: touching the FROZEN Mealime catalog (`scripts/sync_catalog.py`
  governs that; user recipes never enter its source data), or for
  ADR-numbered design questions (see `flambette-adr-records`).

## Prerequisites

- Worktree of `Belphemur/flambette` with `bun`, `python3` + Pillow.
- CIQUAL XMLs once: `python3 scripts/build_ciqual_nutrition.py --download`
  (cache `scripts/.ciqual/`, gitignored; `CIQUAL_XML_DIR` overrides).
- Read `docs/design/ADR-0054-user-recipes-and-source-filter.md` first — the
  locked decisions are load-bearing, not commentary.

## Procedure

1. **Read the ADR.** Completion criterion: you can state the id band
   (900 000+, catalog max 40 919) and the merge model (metas appended into
   `variantMeta` at load — no parallel engine; authorship permanent, badge
   30 days).
2. **Inspect the recipe**: ingredients with quantities + units, serving
   count, per-step prose, oven/temperature notes, times. Metric preferred;
   convert cups→g/ml yourself, never fabricate a conversion you cannot
   source. Completion criterion: every ingredient has (quantity, name).
3. **Check the CIQUAL table** covers EVERY ingredient `nameKey`
   (`public/data/ciqual_foods.json`). Missing rows are added to
   `INGREDIENT_MAP` in `scripts/build_ciqual_nutrition.py` with an
   `alim_code` found in the XMLs and a `choice:` reason naming WHY that
   code (the plain flour, not the self-raising; the UNSALTED butter).
   Missing count units ("large egg") go into `UNIT_GRAMS`; missing volume
   densities into `LIQUID_DENSITY`. Then
   `CIQUAL_XML_DIR=<dir> python3 scripts/build_ciqual_nutrition.py`.
   Completion criterion: every ingredient resolves with no SystemExit.
4. **Write an authoring script** mirroring the shared
   `scripts/user_recipe_common.py` helpers (`build_doc`, `build_entry`,
   macro fractions) and the single-recipe 900002 waffle example. `LINE_ITEMS` as
   (quantity, ingredient_name) reusing the CATALOG's exact spelling so
   grocery lines merge; `INSTRUCTIONS` as (primary, secondary|None) —
   secondary lines carry the per-step measured amounts (ADR-0022). Derive
   `nutrition`, `meta.calories`, `meta.sodium_mg` and `meta.macros` ONLY
   through `recipe_nutrition()` (never transcribe). `meta.macros` are
   CALORIE FRACTIONS summing to 1.0, not grams.
   Completion criterion: script exits 0; fractions sum to 1.0.
4a. **Dietary-restriction substitution check (MANDATORY, every recipe).
   PROCEDURE only — the policy lives in "Dietary Restrictions" below.**
   - Run the dictionary grep against the FINAL line-item names and compare
     each EXACTLY (the runtime compares normalized nameKeys for equality;
     a substring hit is not a match):
     `jq -r '.swaps[].from' public/data/restrictions/swaps.json | sort -u`.
   - PREFER a covered name when one names the same product (ADR-0056 §6):
     ONE recipe per dish, and its restriction view comes from the runtime
     swaps. NEVER author a separate restricted duplicate. Verify the swap
     with a probe against the FINAL line-item names (see "Dietary
     Restrictions" below) — an uncovered spelling renders raw under the
     restriction.
   - A swap rewrites the displayed ingredient LINE only; the step prose
     stays authentic BY DESIGN (ADR-0056 decision 5, resolved qodo thread
     2). A covered line with food-naming prose is expected, not a defect;
     generalizing the prose is an optional readability choice the author
     may make, never a coverage gate. The cooking checklist matches the
     base prose name and displays the substituted line name with a
     base-derived key (ADR-0103), so a tick survives the toggle.
   - Fix the store aisle when introducing a name the dictionary does not
     cover: extend BOTH the `HEURISTIC` list in `scripts/extract_ingredients.py`
     and `bucketFor` keywords in `src/lib/sections.ts`, or the item lands in
     "Other". Those tables are ORDERED and return the FIRST keyword hit
     (`src/lib/grocery.ts` files each group through `bucketFor`), so adding a
     keyword is not enough: VERIFY the resulting bucket and move/guard the
     earlier generic match when it wins. Adding `pea milk` to Dairy does not
     re-file it while Produce's earlier `pea` keyword still matches first.
   Completion criterion: you can state, for every line item, whether the
   dictionary covers it — and either it does, or you recorded why not.
4b. **Parallel steps (write dead time as prep time).** Recipes wait —
   dough rises, ovens preheat, things chill. A step that is 90% waiting
   must SAY what to do meanwhile instead of leaving dead air the cook
   fills by guessing:
   - Fold the overlap into the prose: "Let the dough rise for 15 minutes.
     Meanwhile, weigh out the rest of the ingredients and melt the
     butter."
   - A waiting step's secondary line still carries the wait itself, but
     PREFIX it so the step-line scaling parser does not mistake it for a
     scalable ingredient: `"Rise: 15 minutes"`, not `"15 minutes rise"`
     (a leading number scales with servings — "15 minutes" would render
     as "7 ½ minutes" at ½ factor). Same for per-piece weights:
     `"Piece weight: 90-140 g"`.
   - One action per step still holds: the "meanwhile" clause moves the
     NEXT step's prep INTO the wait, it does not merge two cooking
     actions into one step.
   - TIMER HONESTY (household recipes): the cooking view's suggested
     timers read `public/data/recipes/<id>.timer.json`, which
     `scripts/extract_timer_hints.py` writes ONLY for frozen-catalog
     docs — a household recipe gets NO sidecar, so its timed steps show
     no suggested timer (the honest 404 affordance). Do not claim in the
     prose that a timer will appear; if a timed household recipe needs
     one, extending the extractor to `user_recipes.json` is its own
     pipeline change.
   - AMOUNT PLACEMENT: amounts that change with servings live ONLY in
     the secondary (detail) lines; step prose must never restate one
     ("knead the first flour amount…", not "knead 800 g of flour") — at
     any serving count other than the authored one a hardcoded prose
     number contradicts the scaled checklist.
   - YIELD ARITHMETIC: batch mass ÷ piece weight rounds to `serving_count`
     (2 898 g ÷ 115 g ≈ 25); the prose's piece count and weight must be
     that same pair — re-derive nutrition after the count is fixed. A
     serving-dependent piece count must never be hardcoded in step prose.
   Completion criterion: no step is pure waiting with nothing to do
   alongside it when a real parallel task exists.
5. **Images**: center-crop square → `300×300` thumbnail and `600×600`
   presentation, RGB, lossy webp q80-82, filenames
   `{thumbnail,presentation}_user_recipe_<slug>_<hash>.webp` under
   `public/img/recipes/`; keep the stem stable so `imageSrc` resolves.
   Completion criterion: both files exist at the exact dimensions.
6. **TEMPERATURE FORMAT (MANDATORY).** Step prose writes temperatures in
   the signed grammar the client localizes — the dual pair is the
   preferred authoring form (it is what the UI's dual mode shows).
   - PREFERRED: the catalog-style dual pair — `Preheat oven to
     220°C (425°F)` / `in a 90°C (194°F) oven`. Both sides signed; the °F
     value should be `round(°C × 9/5 + 32)` when known. `PAIR_TOLERANCE_C`
     (= 7) in `src/lib/units.ts` is generous: any pair restating the SAME
     temperature (within ~7°C of each other) collapses to one token per
     single-system display; only a parenthetical stating a genuinely
     DIFFERENT temperature (>7°C apart) converts independently.
   - MINIMUM: signed Celsius alone (`in a 90°C oven`) — the display adds
     the °F half at render time in single-system modes.
   - FORBIDDEN: unsigned tokens (`220C`, `220 C`, `220c`); `TEMP_RE` in
     `src/lib/units.ts` requires the degree sign, so an unsigned mention
     is prose and an imperial reader sees no conversion.
   Completion criterion: `localizeText(doc, 'dual')` keeps both tokens
   verbatim; `metric`/`imperial` each show exactly ONE temperature per
   same-temperature mention.
7. **Gates, in order, and never report one you did not run:**
   `bun run test:unit` → `bun run data:search` → `bun run data:verify` → `bun run test:data` → `bun run build`. A failing generator
   golden is DRIFT, not flake: update the pin only when the new number is
   correct, with the reason in the commit body.
   Completion criterion: all five green (four gates + the data:search generator).
8. **Commit by explicit path** (never `git add -A` at repo root: scrape
   scripts/raw archives sit gitignored in the workdir). One commit per
   recipe incl. artifacts + images. Push, let the PR's preview deploy for
   the owner to eyeball the card.

## Quick Reference

- Id band: `USER_RECIPE_ID_BASE = 900_000`; allocate via `nextUserRecipeId`
  semantics (python loaders enforce the band + duplicate gates loudly).
- Servings: ALL recipes seed via `planServingsFor` (the plan entry, else
  `ui.defaultServings`; fresh-install default 6). The authored `serving_count`
  is artifact DATA — the scale factor's denominator only, never a first-open
  serving count.
- Display rounding: `humanizeAmount`/`humanizeScaledQuantity`
  (counts round DOWN: 2.25 eggs → 2; mass/volume → integer ≥5 units).
- ONE scaler everywhere: `scaleQuantity` in `src/lib/recipe.ts`
  (seasoning-aware); the linear form is deleted.
- Grocery merge: containers ceil-merge (ADR-0017), linear adds, seasonings
  sub-linear capped (ADR-0009).
- CIQUAL `-` = not measured: a nutrition key ships only when EVERY
  contributing food publishes it — partial sums never ship.
- No "Mealime" wording in user-facing copy for household recipes.

## Dietary Restrictions (ADR-0056 decision 6, superseded in part by ADR-0109 — the substitution dictionary)

**ONE recipe per dish. Household recipes are IN the display mechanism.**
The restriction artifacts under `public/data/restrictions/` are a split tree
(`index.json`, `swaps.json`, `removed/<slug>.json`, `pairs/<a>-<b>.json`,
`events/<slug>.json`). Removal and the exact per-recipe events rework are
keyed by upstream `recipe_id`; display SWAPS are keyed by normalized ingredient
`nameKey` and apply to every doc. A household recipe has no archived upstream
rework, so it takes the DICTIONARY path (`restrictedDocView` /
`groceryDisplayLines`) — never the `eventsDocView` / `eventsDisplayLines`
path. It is never removed: a user id is not in any `removed/<slug>.json` or
pair extras. Do NOT author a SEPARATE "dairy-free", GF, etc. duplicate: that
was ADR-0056's original decision 6, superseded in part by ADR-0109 (PR #133).

**Name line items for the dictionary.** Compare each FINAL `LINE_ITEMS`
name EXACTLY (normalized `nameKey` equality) against
`public/data/restrictions/swaps.json` `swaps[].from`; a substring or a
qualifier such as `butter, unsalted, melted` is NOT a match for
`butter, unsalted`. When the wanted substitute is already covered, use the
covered name so the household gets the same view as a catalog doc. A swap
rewrites the displayed ingredient LINE only; step prose stays authentic
(ADR-0056 decision 5), and the cooking checklist matches the base prose name
while displaying the swapped name with a base-derived key (ADR-0103).

MANDATORY PROBE (not just a grep): after regenerating, load the real doc and
the real `swaps.json` in a scratch bun script, call
`restrictedDocView(doc, index, {}, [restrictionId])` and
`groceryDisplayLines(doc, index, {}, [restrictionId])` (ADR-0108: the grouped
dictionary plus the household choice map), and assert the expected
`to` names are displayed and the `from` names are gone while the quantity,
line id and `keyName`/`keyIngredient` stay base-derived. Delete the scratch
script afterwards. The grep is the coverage census:

```bash
jq -r '.swaps[].from' public/data/restrictions/swaps.json | sort -u
```

The runtime considers ALL active restrictions' swaps together. For example
`soy sauce` is covered under GF (→ `tamari soy sauce`), dairy-free,
fish-free and shellfish-free; `butter, unsalted` is covered under dairy-free
and egg-free (→ `virgin coconut oil`); `whole milk` is covered under
dairy-free (→ `almond milk, unsweetened`). The single 900002 Liège Waffles
recipe is the model: its line items use `butter, unsalted` and `whole milk`
verbatim, and the Dairy-Free view swaps them without a second recipe.

If a NEW substitution is needed (an ingredient the dictionary doesn't yet
cover), the author MUST add it to the dictionary, not hardcode it in the
recipe: extend `scripts/build_restriction_dict.py`'s swap-extraction logic
(which reads upstream's restricted renderings from the gitignored archive
under ../mealime-media/raw_profiles/restrictions/), rebuild with
`python3 scripts/build_restriction_dict.py`, and run bun run test:data
(which gates on test_build_restriction_sets.py's SplitTreeWellFormed and
ArchiveFaithfulness golden classes — well-formedness and symmetry). Never
hand-edit `swaps.json`: the updated `public/data/restrictions/` tree must be
committed alongside the recipe so the runtime applies the substitution
uniformly across every catalog doc and the household recipe. A substitute
that does NOT exist upstream is added through the `curated` list of
`scripts/substitution_review.json` (never by editing `swaps.json`), and it
names the restriction slugs it is for.

## Pitfalls

- **Never hand-edit `user_recipes.json`.** The next authoring run
  overwrites it, and hand edits break the `--check` drift gate loudly.
- **`formatAmount(2.25)` = `"2.3"`** — 1-decimal rounding is why "2.3
  large eggs" appeared once; rounding happens at the humanize layer.
- **`meta.macros` are fractions** — a grams reading once rendered as
  "1686% fat" on the card.
- **`data:verify` runs `--check`** on the ciqual table: hand-editing a
  derived block fails CI, by design.
- **Supplemental ingredient rows in `extract_ingredients.py` must be
  REMOVED** once a user recipe line-items the name (it stops being a
  filler; the golden enforces it).
- **Timer sidecars**: omit `<id>.timer.json` entirely for zero-hint
  recipes (the on-demand 404 is the affordance).

## Verification

- Preview: card + NEW badge, detail sheet seeded at the plan/default
  servings with correctly scaled amounts (no "2.3 large eggs"), cooking
  view chips + timers, nutrition percentages sane.
- `bun run data:verify` + `bun run test:data` clean on a FRESH checkout —
  they prove the committed table, not your local cache.
