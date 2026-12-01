# ADR-0106: the restriction dictionary's drops no longer hide recipe lines

Status: accepted (2026-11-30)

Numbering reservation: 0106 taken from `build_adr_index.py --next` on a
fresh `2a7b4ee2` worktree, after an all-branch scan (max ADR-0105, no open
PRs).

## Context

Owner-reported (2026-11-30): recipe 13803 ("Artichoke Dip" Smothered
Chicken & Asparagus over Spinach Couscous — upstream `recipe_id` 1607)
loses its `chicken breasts, boneless skinless` line when Nightshade-Free
is active. Chicken is not a nightshade.

Measured against the tree at `2a7b4ee2`:

- Recipe 13803 is NOT in `public/data/restrictions/removed/nightshade-free.json`
  and has NO per-recipe entry in `events/nightshade-free.json` — it renders
  through the DICTIONARY FALLBACK (`restrictedDocView` /
  `groceryDisplayLines` in `src/lib/restrictions.ts`).
- The global drops list for restriction 10 in `public/data/restrictions/swaps.json`
  contains `{ "from": "chicken breasts, boneless skinless", "count": 1 }`.
  `drops_for_restriction` in `scripts/build_restriction_dict.py` unions
  every "removed" event across ALL kept recipes into one flat per-restriction
  list — the dictionary is a global INGREDIENT rule by construction.
- The single source of that chicken drop is recipe 4313 ("Pan-Fried Chicken
  Breast with Mushroom, Asparagus & Thyme Orzo"): upstream's OWN
  nightshade-free rework replaced the chicken with extra-firm tofu
  (archived reworked doc `docs-metric/nightshade-free/b542e86b-…json`).
  4313 HAS an events entry — it renders the exact rework via
  `eventsDocView` and never reaches the dictionary fallback. Every OTHER
  kept recipe without its own events entry inherits the union drop and
  loses a line upstream never reworked for it.

This is the documented failure class of the dictionary fallback
(`restrictions.ts` module header: the union "wrongly hides e.g. garlic in
a GF recipe whose own rework keeps it") — the chicken case adds that the
union can hide an ingredient with NO nightshade semantics at all, because
upstream's per-recipe reworks remove more than the restriction's own
food group (the same list drops Worcestershire sauce, butter, whole milk
and Granny Smith apples under nightshade-free).

The design ruling follows from the existing architecture (ADR-0059's
split tree): the per-recipe events map is upstream's EXACT truth and
always wins; the dictionary's swaps are a legitimate global pattern
(the same from→to substitution repeats across dozens of recipes); the
dictionary's DROPS are not a pattern at all — each drop is one recipe's
per-recipe decision exported as a global rule.

## Decision (owner-binding)

1. **The dictionary fallback is SWAPS-ONLY.** `restrictedDocView` and
   `groceryDisplayLines` keep applying the global swaps exactly as today;
   they no longer consult `activeDrops`. A recipe without an events entry
   under any active restriction renders ALL its base lines — we never
   invent a rework upstream did not make.
2. **The per-recipe events path is unchanged.** `eventsDocView` /
   `eventsDisplayLines` keep applying their entry's `d` (drops) verbatim —
   upstream's own per-recipe truth. A recipe whose own rework drops an
   ingredient still drops it (4313 keeps its tofu rework; a GF recipe
   whose own entry drops garlic still drops garlic).
3. **`activeDrops` is removed** if nothing else consumes it after the
   change (verified by repo-wide grep) — a dead exported helper misleads
   the next reader. The `drops` emission in `swaps.json` STAYS (it
   documents upstream's behavior and feeds the `test:data` goldens);
   `build_restriction_dict.py` marks the emission with a comment saying
   the runtime ignores dictionary drops since ADR-0106.
4. **Agent docs move in the SAME change**: the module-header comments in
   `src/lib/restrictions.ts` and the restriction paragraph in
   `docs/agents/conventions.md` teach the new contract (stale docs are
   bugs). `AGENTS.md` is not edited.

## Consequences

- Recipe 13803 keeps its chicken under nightshade-free; recipe 4313 keeps
  its tofu rework; a recipe with no events entry keeps every line.
- Unit specs that pinned the OLD dictionary-drop contract are rewritten
  to the new one (not deleted); the e2e suite gains the 13803 render
  case. Gate order is unchanged (`bun run build` → `test:unit` →
  `test:data` → full playwright).
- A pre-load window where swaps have loaded but events have not renders
  the base doc lines for events-carrying recipes momentarily — the same
  pre-load identity behavior the ladder already defines (never cache a
  failure; the view converges when the events file arrives).
- No data regeneration is required: `swaps.json` is byte-identical, so
  `test:data` goldens survive unless they pin the runtime consumption
  contract (they are updated to pin the NEW contract instead).

## Alternatives considered

- **Keep dictionary drops, whitelist the chicken entry out of
  restriction 10's list**: fixes this one symptom, leaves the whole
  defect class open (every other wrongly-unioned drop keeps firing), and
  needs a data regen per ingredient. Rejected.
- **Emit per-(recipe, ingredient) drop exceptions** in the dictionary:
  re-derives, at build time, data the per-recipe events map already
  carries exactly — a second derivation answering the same question
  differently is the ADR-0081 defect class. Rejected.
- **Treat any recipe with ANY active events entry as drops-free**: wrong
  direction — it would apply OTHER restrictions' reworks' absences where
  the active one has none. The swaps-only fallback is the rule that
  never fires where upstream did not act.

## Decision log (coding-philosophy: DRY > SOLID > KISS)

- **DRY** — one source of drop truth (the per-recipe events map); the
  dictionary's derived union was a second derivation answering the same
  question worse, the exact ADR-0081 two-predicate defect shape.
- **KISS** — deleting the drops branch from two views is smaller than
  any exception scheme; no data change, no new artifact, no migration.
- **SOLID** — the swap path (a genuine cross-recipe pattern) and the
  drop path (per-recipe decisions) finally live at different layers
  matching their different information content, instead of one function
  pretending both are global rules.
