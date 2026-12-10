# ADR-0108: Substitution choices — let a household pick among several substitutes

Status: proposed (2026-12-10)

## Context

When a dietary restriction is active, `src/lib/restrictions.ts` replaces the
display name of a covered ingredient. Two paths exist (ADR-0056, ADR-0106):
the per-recipe events path for catalog recipes, and the dictionary path
(`public/data/restrictions/swaps.json`) for everything else, which since
ADR-0056 decision 6 (reversed 2026-12-10) includes household recipes.

The dictionary is a flat list of `{from, to, quantityRule, count}` rows, and
`count` is how many upstream recipes used that pairing. Measured on the
current artifact:

- 62 rows over 41 `from` names.
- 13 `from` names have MORE THAN ONE `to`: `soy sauce` (tamari 283, coconut
  aminos 34), `butter, unsalted` (virgin coconut oil 23, extra virgin olive
  oil 9, …), `all-purpose flour`, `panko bread crumbs`, `mayonnaise`,
  `honey`, `fish sauce`, …
- Some low-count pairings are noise scraped from upstream, not real
  substitutes: `butter, unsalted → salt`, `all-purpose flour → black pepper`,
  `fish sauce → pure maple syrup`.

Today both dictionary views (`restrictedDocView`, `groceryDisplayLines`) call
`index.swaps.find(...)` and take the FIRST row for a `from` name. So:

1. The household never sees that a choice exists; it gets whatever row sorts
   first (for butter: always `virgin coconut oil`).
2. A real second option is unreachable. The Liège waffles recipe (PR #133)
   works with either coconut oil or a dairy-free margarine; only the first is
   offered.
3. The noise pairings are one row-order change away from being shown.
4. `margarine` is not in the dictionary at all, so no recipe can currently be
   swapped to it.

## TL;DR

Some ingredients have several good substitutes, not one. Today the app picks
one behind the scenes and the household cannot change it. This change makes
the app show the alternatives for an ingredient and lets the household pick
the one it wants. The pick is remembered per household and shared to its
devices like the other settings.

## Decision

### 1. Data: group substitutes per ingredient

`swaps.json` changes from a flat row list to one entry per `from` name that
carries an ordered list of substitutes:

```json
{
  "from": "butter, unsalted",
  "swaps": [
    { "to": "virgin coconut oil", "quantityRule": "verbatim", "count": 23 },
    { "to": "extra virgin olive oil", "quantityRule": "verbatim", "count": 9 }
  ]
}
```

- Built by `scripts/build_restriction_dict.py`; never hand-edited.
- A pairing is emitted only if it satisfies a real-substitute rule decided in
  Q2 (count threshold and/or an explicit allowlist). The upstream noise
  pairings are dropped at build time.
- Curated additions (Q3) are entries the build script merges in from a
  reviewed source file, with a count of 0 and flagged `curated: true`.
- The first entry in the list is the DEFAULT. It is the pairing upstream used
  most, which is what the app shows today, so no household sees a change until
  it picks.

### 2. Runtime: a substitution-choice override

`src/lib/restrictions.ts` gains a pure resolver:

```ts
resolveSwap(index, fromName, choiceFor: (fromKey) => string | undefined): Substitute | undefined
```

- No choice recorded, or a choice that no longer exists in the data: return
  the default (first) substitute. A retired curated entry therefore falls back
  silently instead of leaving a dangling name.
- Choice recorded and present: return that substitute.
- `restrictedDocView` and `groceryDisplayLines` take the choice map as a
  parameter instead of ignoring their third argument. `keyName` and
  `keyIngredient` stay on the BASE name (ADR-0103: a saved tick survives
  both a restriction toggle and a change of substitute).
- Both views go through the same resolver; there is one place that decides
  which substitute is shown.

### 3. Storage: a household preference

`src/stores/ui.ts` gains `substitutionChoices: Record<string, string>`
(base-name key → chosen substitute name). It persists with the other ui
settings and is registered in `STORE_SLICES` (`src/lib/backup.ts`,
ADR-0013/0026) so it backs up and syncs across the household's devices.

### 4. UI: choose where the restriction is set

In `SettingsTab.vue`, under the dietary-restriction chips, a "Substitutes"
list shows one row per ingredient that has more than one substitute for the
ACTIVE restrictions. Each row is the ingredient name plus the alternatives as
segmented options; the default is selected first. Nothing is shown when no
restriction is active or when every covered ingredient has a single option.

```mermaid
flowchart LR
  A["Ingredient in recipe"] --> B{"Restriction active?"}
  B -- no --> C["Shown as written"]
  B -- yes --> D{"Covered by dictionary?"}
  D -- no --> C
  D -- yes --> E{"Household picked a substitute?"}
  E -- no --> F["Default substitute (most used)"]
  E -- yes --> G["Picked substitute"]
  F --> H["Shown on recipe, cooking, grocery"]
  G --> H
```

## Consequences

- A household can make the waffles with margarine or with coconut oil under
  the same restriction.
- The grocery list and the cooking checklist follow the pick, because they
  read the same resolver.
- The data format change touches every reader of `swaps.json`: the build
  script, `LadderIndex`, both dictionary views, and their unit tests.
- The artifact shrinks: the noise pairings are removed at build time.

## Non-goals

- No per-recipe choice. One ingredient has one substitute per household.
- No free-text "use your own" substitute.
- No quantity change between substitutes (`quantityRule` stays `verbatim` for
  every curated entry).
- The events path (catalog recipes that have an archived upstream rework) is
  unchanged.

## Open questions

**Q1. Where does the household pick the substitute?**
- (A) Settings only, next to the restriction chips — one place, one pick that
  applies everywhere. Cost: you cannot change it while cooking.
- (B) Also inline, on the recipe and in the cooking view, as a tap on the
  substituted name that opens the same options. Cost: a second entry point to
  build and test on three surfaces.
- Recommendation: (A) now, with the resolver already centralised so (B) can be
  added later without touching the data or the views.

**Q2. What counts as a real substitute in the built list?**
- (A) Keep every pairing with `count >= N` (proposed N = 3), ordered by count.
  Cost: a few odd pairings with a count of 3 or more may remain.
- (B) An explicit reviewed allowlist per `from` name in a source file; the
  build keeps only listed pairings. Cost: every new pairing needs a review
  line.
- (C) Both: threshold by default, plus the allowlist for exceptions and
  removals.
- Recommendation: (C). It drops the measured noise (`salt`, `black pepper`,
  `pure maple syrup` for fish sauce are all count 1) and keeps the common
  alternates without a maintenance list.

**Q3. Which curated entries are added for this release?**
- Proposed: `butter, unsalted → margarine, unsalted` (dairy-free; the original
  Liège waffle recipe is made with margarine) and `whole milk → lactose-free
  milk`. Nothing else.
- Cost: each curated name must exist in the ingredient dictionary so the
  grocery aisle and the detail sheet resolve; unknown names land in "Other".
  Measured now: `lactose-free butter` and `lactose-free milk` ARE in the
  dictionary; `margarine, unsalted` is NOT, so it has to be added to the
  dictionary (as the waffle recipe's own margarine row already was) or it
  lands in the "Other" aisle.
- Alternative: none for now; ship the mechanism with the upstream data only
  and add curated entries one at a time later.

**Q4. Are the choices shared with the household or kept on the device?**
- (A) Shared: registered in `STORE_SLICES`, backed up and synced. One
  household sees the same substitute on every device. Cost: a sync payload
  entry.
- (B) Device-local, like timer alerts. Cost: each device shows a different
  substitute for the same recipe.
- Recommendation: (A); the grocery list is shared, so the substitute it names
  should be too.

## Alternatives considered

- **Keep one substitute per ingredient and pick it at build time.** Rejected:
  the request is precisely that more than one works (coconut oil or
  margarine for the waffles).
- **Keep the flat row list and let the runtime group it.** Rejected: the
  grouping and the noise removal belong in the build script, where they are
  reviewed once; doing it at runtime would ship the noise pairings to every
  client and sort them on each load.
- **Store the choice per recipe.** Rejected: the same ingredient appears in
  many recipes, and a per-recipe choice would have to be repeated for each.
