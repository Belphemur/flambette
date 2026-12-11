# ADR-0108: Substitution choices — let a household pick among several substitutes

Status: accepted (2026-12-10; ownership ruling 2026-12-11)

## Context

When a dietary restriction is active, `src/lib/restrictions.ts` replaces the
display name of a covered ingredient. Two paths exist (ADR-0056, ADR-0106):
the per-recipe events path for catalog recipes, and the dictionary path
(`public/data/restrictions/swaps.json`) for everything else, which since
ADR-0056 decision 6 (superseded in part by ADR-0109, PR #133) includes
household recipes.

The dictionary is a flat list of `{from, to, quantityRule, count, restrictions}`
rows: `count` is how many upstream recipes used that pairing, and
`restrictions` names every restriction whose archived docs produced it.
Measured on the pre-ownership artifact:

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
4. `margarine` is a keyword/ingredient in the dictionary today, but the exact
   substitute name `margarine, unsalted` is not, so no recipe can currently be
   swapped to it.

## TL;DR

Some ingredients have several good substitutes, not one. Today the app picks
one behind the scenes and the household cannot change it. This change makes
the app show the alternatives for an ingredient and lets the household pick
the one it wants — but only the alternatives allowed by the ACTIVE dietary
restrictions. The pick is remembered per household and shared to its devices
like the other settings.

## Decision

### 1. Data: group substitutes per ingredient

`swaps.json` changes from a flat row list to one entry per `from` name that
carries an ordered list of substitutes:

```json
{
  "from": "butter, unsalted",
  "swaps": [
    { "to": "virgin coconut oil", "quantityRule": "verbatim", "count": 23,
      "restrictions": ["dairy-free", "egg-free"] },
    { "to": "extra virgin olive oil", "quantityRule": "verbatim", "count": 9,
      "restrictions": ["dairy-free", "shellfish-free"] },
    { "to": "margarine, unsalted", "quantityRule": "verbatim", "count": 0,
      "curated": true, "restrictions": ["dairy-free"] }
  ]
}
```

**Accepted ruling (owner, 2026-12-11 — resolves the 2026-12-10 open question):**
every substitute is tied to the restriction(s) that produced it. `restrictions`
is provenance, not a name guess: the build script reads the archive one
restriction at a time, records the slug whose docs produced a pairing, and a
pairing seen under several restrictions is owned by ALL of them (slug order
follows numeric archive id). Curated rows keep the slugs from the reviewed
source file. For provenance-noise cases the reviewed source also carries an
`ownership` override keyed `"<from> -> <to>"` that replaces the archive union:
the mayonnaise rows are owned by `egg-free` (vegan mayo removes egg) and
`soy-free` (avocado-oil mayo removes soybean/canola oil) only. The Settings list AND both dictionary views offer/apply a row
only when one of its owners is active. A row with NO recorded list is the
defensive legacy case (usable under everything), as is a curated row whose
`ownership` value is an EMPTY list: the generator omits its `restrictions`
key entirely. Owner ruling 2026-12-11 makes `honey -> pure maple syrup` such
a restriction-neutral row (honey is excluded by a bee-product rule, and no
runtime restriction slug covers it). Consequently a Gluten-Free-only household sees milk stay milk
and butter stay butter in the Liège Waffles; a Dairy-Free-only household sees
only dairy-owned rows in Settings.

- Built by `scripts/build_restriction_dict.py`; never hand-edited.
- An upstream pairing is emitted when it was used in at least 3 recipes, or
  when the reviewed source file lists it as a keep-exception. The reviewed
  file also names pairings to remove whatever their count and curated
  additions. The upstream noise pairings are dropped at build time.
- A curated addition (Q3) is an entry the build script merges in from the
  reviewed source file, with a count of 0 and flagged `curated: true`.
- The first entry in the list is the DEFAULT: the most-used substitute that
  survives the rule above. For every ingredient where that is also the first
  upstream row today, a household that has not picked sees no change. Where
  the first upstream row was noise (today `vanilla extract`), the default
  becomes the first real substitute.

### 2. Runtime: a substitution-choice override

`src/lib/restrictions.ts` gains a pure resolver:

```ts
resolveSwap(index, fromName, choiceFor: (fromKey) => string | undefined, activeIds: readonly number[]): Substitute | undefined
```

- No choice recorded, or a choice that no longer exists among the USABLE
  entries: return the first USABLE substitute (not blindly `group.swaps[0]`).
  A retired curated entry therefore falls back silently instead of leaving a
  dangling name.
- Choice recorded and present: return that substitute.
- `restrictedDocView` and `groceryDisplayLines` take the choice map as a
  parameter instead of ignoring their third argument. `keyName` and
  `keyIngredient` stay on the BASE name (ADR-0103: a saved tick survives
  both a restriction toggle and a change of substitute).
- Both views go through the same resolver; there is one place that decides
  which substitute is shown.

### 3. Storage: a household preference

A new synced store, `src/stores/substitutionChoices.ts`, owns
`substitutionChoices: Record<string, string>` (base-name key → chosen
substitute name). It persists under `mealime-planner:v1:substitutionChoices`,
is registered in `STORE_SLICES` (`src/lib/backup.ts`, ADR-0013/0026), and
rides the room payload as an optional, whole-state-last-writer-wins key so
the choice backs up AND syncs across the household's devices. The `ui`
store is deliberately NOT the owner: it is not a synced store.

### 4. UI: choose where the restriction is set

In `SettingsTab.vue`, under the dietary-restriction chips, a full-width
"Substitutes" card lays its rows out in two columns at the Settings grid's
`lg` breakpoint (one column on narrow phones). It shows one row per ingredient
with more than one substitute OWNED by the ACTIVE restrictions. Each row is
the ingredient name plus the alternatives as segmented options; the first
usable option is the default and is selected first. Nothing is shown when no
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

### 2026-12-10 implementation note

- Section 3 originally placed the choices in `src/stores/ui.ts`. That would
  have made a household preference device-local: the ui store does not ride
  the room payload. The implemented store is
  `src/stores/substitutionChoices.ts` (persisted, backed up, synced via
  `SharedState.substitutionChoices` and migration 006); the decision-log
  line about reusing the ui settings store is superseded by that.
- The resolver is called with the active ids by both dictionary views;
  usability is checked against EVERY substitute's owner slugs, curated or not.
- The 2026-12-11 ownership ruling changes the grouped artifact (a `restrictions`
  list on every row), the Settings row filter, and the resolver's default; the
  per-recipe events path is already per-restriction and unchanged.

## Consequences

- A household with the Dairy-Free restriction can choose margarine instead of
  coconut oil for butter, in every recipe that uses unsalted butter.
- Turning on Gluten-Free alone no longer applies dairy-owned pairings: the
  Liège Waffles keeps `whole milk` and `butter, unsalted`, while its
  gluten-owned flour still swaps to `gluten-free flour`.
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

## Resolved questions

Decided by the owner on 2026-12-10.

**Q1. Where does the household pick the substitute?** A preference setting in
Settings, under the dietary-restriction chips. It is the only place the choice
is made; the recipe, the cooking view and the grocery list show the result.
The resolver is centralised, so an inline control can be added later without
changing the data or the views.

**Q2. What counts as a real substitute in the built list?** Both rules apply:

- a pairing is kept when upstream used it in at least 3 recipes;
- a reviewed source file lists exceptions: pairings to remove whatever their
  count, pairings to keep below the threshold, and curated additions.

The reviewed list is needed, not optional: measured on the current data,
`butter, unsalted → salt` and `all-purpose flour → black pepper` are upstream
pairings, and `vanilla extract → natural almond butter` (count 1) is what the
Liège waffles currently show under a restriction.

**Q3. Which curated substitutes are added for this release?** Exactly one:
`butter, unsalted → margarine, unsalted`. Margarine substitutes for butter
only; it is never offered for milk. Nothing else is added.

`margarine, unsalted` is not in the ingredient dictionary today, so the same
change adds it there (the dictionary the grocery aisles and the detail sheet
read), as a Dairy-aisle ingredient. An unknown substitute name would land in
the "Other" aisle.

**Q4. Are the choices shared with the household or kept on the device?**
Shared. The choices are a household preference like the restriction chips
themselves: persisted on the device, included in the backup, and synced to the
household's other devices.

## Decision log (coding-philosophy: DRY > SOLID > KISS)

- One resolver decides the substitute for every surface (DRY). Three surfaces
  each applying their own pick would drift, as the checklist and the grocery
  list already did once on this PR.
- The grouping and the noise removal live in the build script, not the runtime
  (KISS): the client reads a ready list instead of filtering and sorting on
  every load.
- The choices reuse the existing settings persistence, backup slice and sync
  path instead of a new store (DRY).
- Substitutes are tied to their source restriction(s) in the data (see
  Decision 1 and the 2026-12-11 ruling): without it a dairy-free margarine —
  or any upstream dairy pairing — would be offered under an unrelated
  restriction.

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