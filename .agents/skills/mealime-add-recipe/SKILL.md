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
4. **Write an authoring script** mirroring
   `scripts/add_user_recipe_pancake.py` (copy, rename). `LINE_ITEMS` as
   (quantity, ingredient_name) reusing the CATALOG's exact spelling so
   grocery lines merge; `INSTRUCTIONS` as (primary, secondary|None) —
   secondary lines carry the per-step measured amounts (ADR-0022). Derive
   `nutrition`, `meta.calories`, `meta.sodium_mg` and `meta.macros` ONLY
   through `recipe_nutrition()` (never transcribe). `meta.macros` are
   CALORIE FRACTIONS summing to 1.0, not grams.
   Completion criterion: script exits 0; fractions sum to 1.0.
4a. **Dietary-restriction substitution check (MANDATORY, every recipe).**
   The recipe's ingredient lines decide what the restriction runtime can
   do with it, so this is a recipe-authoring step, not an afterthought:
   - Run the dictionary grep against the FINAL line-item names:
     `jq -r '.swaps[].from' public/data/restrictions/swaps.json | sort -u`
     and compare each of your names EXACTLY (the runtime matches on the
     normalized nameKey for equality — a grep that only shows a substring
     hit, `butter` → `butter, unsalted`, is NOT a match).
   - PREFER a covered name over a synonymous one ("butter, unsalted" not
     "unsalted butter"; "all-purpose flour" not "flour") when both name the
     same thing — the swap then applies for free.
   - COHERENCE RULE: a swap only rewrites the ingredient LINE, never the
     step prose. Only put a recipe's line item under a covered name when
     the steps do not depend on the replaced substance being that
     ingredient (a batter's flour is structural — a "gluten-free flour"
     line while the steps still work the dough the same way is fine; but
     if a step text says "butter", do not cover the line). If the prose
     names the substance, either leave the line uncovered or generalize
     the prose to point at the checklist.
   - If the recipe is MEANT to work under a restriction (dairy-free,
     gluten-free, …), author the restricted variant as a SEPARATE recipe
     (own id, own doc, same steps) whose line items use the dictionary's
     `to` ingredients — a runtime transform can never produce a user-recipe
     variant (ADR-0056 option C). Do NOT invent a substitution hardcoded
     in one recipe: a new substitution belongs in the dictionary (see the
     Dietary Restrictions section below). The restricted variant's line
     item SHOULD name the real product the variant means (e.g.
     "margarine, unsalted" for a dairy-free waffle) even when the
     dictionary's `to` would say something else — the variant is an
     authored recipe, and the substitution dict is a runtime mechanism
     for the OTHER recipes, not its author — but record the why in the
     CIQUAL `choice:` (or a code comment) so the divergence from the
     `to` name is reviewable.
   - A restriction-ingredient the dictionary does not cover
     ("margarine, unsalted") should still get its store aisle right:
     extend the Dairy keyword list in BOTH `scripts/extract_ingredients.py`
     (the index category) and `src/lib/sections.ts` `bucketFor` (the
     grocery render) when you add such a name, or the item lands in
     "Other".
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
   - YIELD ARITHMETIC: `serving_count` must equal the total batch mass
     divided by the stated piece weight — verify the division
     (2 898 g ÷ 145 g = 20, not 25) before pinning either number.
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
- Servings: the authored batch size is DATA (pancake = 8); RecipeDetail
  seeds user recipes at their authored count, Mealime ones at
  `ui.defaultServings`.
- Display rounding: `humanizeAmount`/`humanizeScaledQuantity`
  (counts round DOWN: 2.25 eggs → 2; mass/volume → integer ≥5 units).
- ONE scaler everywhere: `scaleQuantity` in `src/lib/recipe.ts`
  (seasoning-aware); the linear form is deleted.
- Grocery merge: containers ceil-merge (ADR-0017), linear adds, seasonings
  sub-linear capped (ADR-0009).
- CIQUAL `-` = not measured: a nutrition key ships only when EVERY
  contributing food publishes it — partial sums never ship.
- No "Mealime" wording in user-facing copy for household recipes.

## Dietary Restrictions (ADR-0056, option C — the substitution dictionary runtime)

User recipes are NOT removed by the dietary-restriction mechanism, and that
is the documented behaviour, not a gap: the restriction data (`public/data/
restrictions/` — a split tree: index.json, swaps.json, removed/<slug>.json,
pairs/<a>-<b>.json) is keyed by upstream `recipe_id` and sourced from
upstream's own restricted renderings, so the mechanism can never produce a
variant for a household recipe. A user recipe therefore stays visible under
EVERY active restriction, and its ingredient text stays authentic.

If the author WANTS a restricted variant (say, a gluten-free version of the
pancake), add it as a SEPARATE household recipe — upstream's own model:
restricted variants are per-recipe authored docs, not a runtime transform.

**Prefer dictionary-covered ingredient names.** When a household recipe is
MEANT to work under a restriction (e.g. a gluten-free recipe), write its
ingredient names so the runtime can substitute them automatically. The
runtime matches each base line's nameKey against the dictionary's swaps
(from → to) and renders the substitute name with the base quantity
(verbatim). An ingredient the dictionary doesn't cover stays DISPLAYED as
written — the restriction still filters the recipe FROM discovery (by
removed), but lines whose names aren't in any swap pass through unchanged.

The covered from ingredients are listed across `public/data/restrictions/
swaps.json` (every restriction's swaps[].from). To check whether an ingredient is
covered, grep the dictionary:
```bash
jq -r '.swaps[].from' public/data/restrictions/swaps.json | sort -u
```
Prefer a name that already appears there (any restriction's swap — the runtime
considers ALL active restrictions' swaps together). For example, `soy sauce`
is covered under GF (→ `tamari soy sauce`), dairy-free, fish-free, and
shellfish-free; `rotini pasta` is covered under GF (→ `gluten-free rotini pasta`);
`butter, unsalted` is covered under dairy-free (→ `virgin coconut oil`) and
egg-free (→ `virgin coconut oil`).

If a NEW substitution is needed (an ingredient the dictionary doesn't yet
cover), the author MUST add it to the dictionary, not hardcode it in the
recipe: extend `scripts/build_restriction_dict.py`'s swap-extraction logic
(which reads upstream's restricted renderings from the gitignored archive
under ../mealime-media/raw_profiles/restrictions/), rebuild with
`python3 scripts/build_restriction_dict.py`, and run bun run test:data
(which gates on test_build_restriction_sets.py's SplitTreeWellFormed and
ArchiveFaithfulness golden classes — well-formedness and symmetry). The updated `public/data/restrictions/` tree must be committed alongside the recipe. A household
recipe that references an uncovered ingredient does not break anything — it
just renders the raw name under the restriction — but a NEW substitution
must flow through the dictionary so the runtime applies it uniformly across
every catalog doc under that restriction, never just one recipe.

Keep the surgical-edit rule: update only this section of the skill, don't
rewrite the whole SKILL.md.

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

- Preview: card + NEW badge, detail sheet seeded at authored servings with
  authored amounts (no "2.3 large eggs"), cooking view chips + timers,
  nutrition percentages sane.
- `bun run data:verify` + `bun run test:data` clean on a FRESH checkout —
  they prove the committed table, not your local cache.
