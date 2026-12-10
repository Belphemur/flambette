# ADR-0109: Household recipes use the swap dictionary, never a restricted duplicate

Status: accepted (2026-12-10)

Supersedes in part ADR-0056 (decision 6). Implemented in PR #133 alongside
ADR-0108 (household substitution choices).

## Context

ADR-0056 decision 6 originally put household recipes OUTSIDE the restriction
mechanism and told authors who wanted a restricted variant to add a SEPARATE
household recipe. PR #133 reversed that ruling after the Liège Waffles work
showed why it was wrong: a restricted variant is not a second dish. The app's
restriction module is a DISPLAY transform — it rewrites line-item ingredient
names and leaves quantities, ids, persisted keys and step prose alone. That
transform applies to every recipe doc, including ids at or above
`USER_RECIPE_ID_BASE`.

The runtime has two display paths: the per-recipe `eventsDocView` /
`eventsDisplayLines` path, keyed by upstream `recipe_id` and fed by archived
upstream restricted renders (catalog recipes only), and the dictionary path
(`restrictedDocView` / `groceryDisplayLines`), keyed by normalized ingredient
`nameKey` from `public/data/restrictions/swaps.json`. Household recipes have
no upstream `recipe_id` and no archived rework, so only the dictionary path
can apply. ADR-0108 makes that dictionary a grouped list of substitutes with
a household-wide pick; the same resolver therefore governs catalog and
household recipes.

History of the Liège Waffles pair (the concrete case behind the ruling): the
original household recipe set had 900002 (Liège Waffles) and a 900003
"restricted duplicate". 900003 is RETIRED — it must not be re-authored, and
no future dish should get a second restricted id. 900002 now line-items the
dictionary's exact `butter, unsalted` and `whole milk` sources, so Dairy-Free
renders `virgin coconut oil` and `almond milk, unsweetened` through the same
dictionary path as a catalog recipe. Step prose stays authentic (ADR-0056
decision 5), so the cooking checklist matches the BASE ingredient name and
displays the swapped name with a BASE-derived key (ADR-0103). No new
dictionary pairing was invented for this change; the swapped names already
existed, and the one curated margarine option is recorded through ADR-0108's
reviewed source table.

## Decision

1. **Household recipes are IN the display mechanism.** A household recipe
   has no archived upstream rework, so it takes the DICTIONARY path
   (`restrictedDocView` / `groceryDisplayLines`) like any other doc — NEVER
   the per-recipe `eventsDocView` / `eventsDisplayLines` path, which exists
   only for catalog recipes with an upstream restricted render. Active swaps
   rewrite its displayed line-item names; quantities, line ids and every
   persisted/derived key stay base-derived, so a toggle cannot orphan a tick
   (ADR-0056 decision 4).

2. **A household recipe is NEVER removed.** A user id is not in any
   `removed/<slug>.json` or pair's extras, so the recipe stays visible under
   every restriction, exactly as under ADR-0056's original decision 6.
   Removal behaviour does NOT change with this record.

3. **One dish is one recipe.** Authors MUST NOT author a SEPARATE
   dairy-free/gluten-free/etc. duplicate; the restriction views ARE the
   variant. The retired duplicate id 900003 is not a template — see Context.

4. **Name line items for the dictionary.** Use the EXACT names the dictionary
   covers when a restriction should apply (comparison is on normalized
   `nameKey`, so a qualified spelling such as `butter, unsalted, melted` does
   not match `butter, unsalted`). A swap rewrites the displayed line only;
   step prose stays authentic.

5. **New substitutions still go through the reviewed build input, never a
   hand-edit of the artifact.** Add the pairing to
   `scripts/build_restriction_dict.py`'s input (the reviewed source file for
   curated additions, per ADR-0108), rebuild, and run `bun run test:data`
   (which gates on dictionary well-formedness and symmetry).
   `.agents/skills/mealime-add-recipe/SKILL.md` documents the workflow.

## Consequences

- Household recipes render the same substitute names, household picks and
  grocery keys as catalog recipes under the same active restrictions.
- Cooking checklists keep keying on base names while showing the resolved
  display name; toggling a restriction or a substitute never orphans a tick.
- A household author cannot create a second id for a restricted variant;
  existing retired duplicates stay retired.
- The events path remains untouched: its inputs are upstream renders keyed by
  upstream recipe ids.

## Alternatives considered

- **Keep ADR-0056 decision 6 (a separate restricted household recipe).**
  Rejected: it duplicates one dish into two ids, splits plan/history
  identity, and forces authors to maintain two copies of the same recipe.
- **Give household recipes an `events` entry.** Rejected: there is no
  upstream restricted render to source it from; `events` is keyed by upstream
  `recipe_id` and would require inventing an authoring format.
- **Remove household recipes under restrictions.** Rejected: ADR-0056's
  removal rule is unchanged — a user id is never in a removal list.
