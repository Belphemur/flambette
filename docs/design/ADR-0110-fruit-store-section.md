# ADR-0110: A dedicated Fruit store section

Status: accepted (2026-12-28) — implemented in PR #140

Supersedes ADR-0076 in part (the 31-section / 29-department counts and every
aisle number after Produce; the department-hue rules themselves stand).

## Context

The grocery list buckets every ingredient into one of 31 store sections
(`STORE_SECTIONS` in `src/lib/sections.ts`, echoed by the Python mirror in
`scripts/extract_ingredients.py`). Fruit was never a section: fresh fruit
sat inside `Produce` (apples, bananas, lemons, ...), while several berries
were not matched by any keyword and fell into `Other` (`blackberrie`,
`blueberrie`, `raspberrie`, `strawberrie`, `kiwifruit`, `dried cranberrie`),
and dates/figs/currants were filed under `Nuts, Seeds & Dried Fruit`.
A shopper walks fruit as its own department, and the app's ingredient
autocomplete offered a wrong aisle for every berry.

The owner asked for a dedicated **Fruit** category: add as many fruits as
make sense (berries, apples, citrus, stone fruit, melons, tropical),
move existing fruit into it, give every new fruit a transparent image like
the other ingredients and kitchen substitutes like the rest of the detail
corpus.

## Decision

1. **`Fruit` joins `STORE_SECTIONS` immediately after `Produce`** (index 1,
   so `Produce` stays Aisle 1 and every later aisle number shifts by one —
   `aisleNumber` derives the number, nothing is hand-numbered).
2. **One classification rule, mirrored in TypeScript and Python**
   (`bucketFor` in `src/lib/sections.ts`; `bucket_for` in
   `scripts/extract_ingredients.py`, which must stay identical in behaviour.
   The data goldens only compare a FRESH PYTHON BUILD against the committed
   JSON — they cannot see a TypeScript-only edit — so parity is pinned by a
   dedicated TS-vs-Python test (`src/lib/sections.test.ts`
   `bucketFor parity with the Python mirror`), which runs both bucket
   functions over every catalog + index name and asserts zero mismatches):
   - the existing top guard (`, ground|dried` or `powder` -> Baking & Spices)
     is unchanged;
   - `Frozen` stays the first keyword rule (`frozen blueberries` stays
     Frozen; the store sells them from the freezer);
   - the fruit words move OUT of the `Produce` keyword list into a new
     `Fruit` entry placed directly AFTER `Produce`, so every savoury
     Produce keyword still wins first (`orange bell pepper` -> Produce on
     `bell pepper`, `cherry tomato` / `grape tomato` -> Produce on
     `tomato`);
   - the `Fruit` rule matches fresh-fruit words as whole words, singular
     and plural alike (`strawberry`/`strawberries`,
     `cherry`/`cherries`, `blueberry`/`blueberries`,
     `mango`/`mangoes`/`mangos`, `peach`/`peaches` — the existing
     `kw(?:s|es)?` regex does not inflect `-y` to `-ies`, which is why
     berries fell into `Other`; the Fruit rule must handle that
     inflection in BOTH mirrors), with a
     DERIVED-PRODUCT guard: a name that also carries `juice`, `dried`,
     `frozen`, `candied`, `crystallized`, `syrup`, `sauce`, `oil`,
     `vinegar`, `wine`, `liqueur`, `leather`, `jam`, `jelly`, `marmalade`,
     `preserves`, `sorbet`, `yogurt`, `ice cream`, `powder`, `extract`,
     `seed(s)`, `milk`, `water`, `cream`, `butter`, `sugar`, `flour`,
     `chocolate`, `tea`, `soda`, `lemonade`, `cider`, `tomato`, `pepper`,
     `potato`, `squash`, `eggplant`, `pickle`, `paste`, `puree`/`purée`,
     `pie`, `bread`, `cake`, `noodle`, `pasta`, `rice`, `soup`, `salad`,
     `salt` never becomes Fruit — it keeps its own aisle (juices stay
     `Beverages`, oils/vinegars/wines stay where they are, candied fruit
     stays `Candy`);
   - `Nuts, Seeds & Dried Fruit` is the landing aisle for dried fruit: its
     keyword list gains `dried cherry`, `dried cranberry`, `dried fig`,
     `dried mango`, `dried blueberry`, `dried apple`, `dried strawberry`
     (it already held `dried apricot`, `raisin`, `sultana`, `prune`).
   - `Fruit` therefore holds **fresh fruit only**: whole fresh fruit, fresh
     berries, fresh dates/figs (nameKeys `date`, `fig`, `medjool dates,
     pitted`). Dried-fruit products (`raisin`, `sultana`, `prune`, `currant`,
     `dried *`), frozen fruit (`frozen *`), juices, candied fruit and fruit
     derivatives stay in their existing aisles. `currant` stays in
     `Nuts, Seeds & Dried Fruit`: the catalog has no fresh-currant line, and
     the school/baking Zante currant is a dried grape (its substitutes are
     `raisins` / `dried cranberries`).
   - The derived-product guard matches PLURAL product forms too (`juices?`,
     `flakes?`, `cheeses?`, `yoghurts?`, ...) so `blackcurrant juices`,
     `goat cheese with cranberries` or `yoghurt with blueberries` keep their
     downstream aisle instead of being swallowed by the Fruit rule.
   - The `Produce` keyword list loses exactly the fruit words it previously
     owned; no vegetable keyword moves.
3. **Aisle identity**: `Fruit` gets its own measured hue pair
   `aisle-fruit` (`#A61E4D` light / `#EB3B64` soft) in DESIGN.md, the
   `@theme` block and the `.dark` block of `src/style.css`, the generated
   `DESIGN.tokens.json`, and the token-parity test's `COLOR_TOKENS`, plus a
   distinct glyph (`Apple`, bundled in `@lucide/vue`) in `aisleRole.ts`.
   Both tables stay total over `STORE_SECTIONS`. Measured (ADR-0076 bar:
   >=3:1 on page, raised and sunken surfaces both themes; >=10 DE from every
   existing token, with the documented 8.0-9.9 band allowed next to a
   semantic token that never shares the surface):
   - light contrast 6.80 / 6.29 / 5.76; soft contrast 4.70 / 4.26 / 3.73;
   - light min DE 8.1 vs `meal-dessert` (the documented band — a meal
     occasion hue never renders on an aisle band); next nearest light token
     is >10 DE; soft min DE 10.6 vs `favourite-soft`.
   - `Fruit` sits between `Produce` and `Deli & Specialty Cheese`, so its
     hue is adjacent to neither `hue-vegetarian` nor `aisle-gold`.
4. **Planner class**: `Fruit` counts as the produce class in
   `src/lib/packPlanner.ts`'s `ingredientClasses` (`Meat & Seafood` -> 0,
   `Produce | Fruit` -> 1, everything else -> 2), preserving ADR-0101's
   "meat then produce" intent for fruit. Verified: the pinned generation-0
   Auto-Plan pack `[13443, 6227, 11982, 38226]` is unchanged.
5. **Existing index rows move to Fruit**: the catalog-vote keys
   `apricot`, `avocado`, `banana`, `blackberrie`, `blueberrie`, `gala apple`,
   `granny smith apple`, `grapefruit`, `kiwifruit`, `lemon`, `lime`, `mango`,
   `medjool dates, pitted`, `orange`, `peach`, `pear`, `pineapple`, `plum`,
   `raspberrie`, `red grape`, `strawberrie` (21 keys), plus the supplemental
   rows `berries`, `cherries`, `cantaloupe`, `dates`, `figs`,
   `grapes`, `kiwi`, `longan`, `nectarines`, `papaya`, `persimmon`,
   `plantain`, `pomegranate`, `rambutan`, `rhubarb`, `watermelon`.
   `currants` stays `Nuts, Seeds & Dried Fruit` (see Decision 2), and a
   `date syrup` replacement row is explicitly listed in `Nut Butters, Honey &
   Jams` so the guard cannot drop it to `Other` (`date` is a Fruit keyword
   and `syrup` trips the guard).
   Two normalizations fall out of the same rule and are intended:
   `lemon juice` moves Produce -> Beverages (matching `lime juice`,
   `orange juice`, `grapefruit juice`, `pineapple juice`), and
   `dried apricot` / `dried cranberrie` move Produce/Other ->
   `Nuts, Seeds & Dried Fruit` (matching `dried fig`, `raisin`, `sultana`).
6. **New fruit rows** (supplemental, explicit `Fruit` category) widen the
   dictionary to what a household actually shops for, sourced from common
   supermarket fruit not yet in the index: `apples` (apple), `honeycrisp
   apples`, `fuji apples`, `pink lady apples`, `clementines`, `tangerines`,
   `mandarins`, `blood oranges`, `kumquats`, `pomelo`, `cranberries`,
   `gooseberries`, `blackcurrants`, `redcurrants`, `mulberries`, `green
   grapes`, `black grapes`, `honeydew melon`, `lychee`, `guava`,
   `dragon fruit`, `passion fruit`, `starfruit`, `quince`, `jackfruit`,
   `tamarind`, `mangosteen`, and two dried-fruit companions in
   `Nuts, Seeds & Dried Fruit`: `dried cherries`, `dried mango`. Every new
   nameKey must not shadow a catalog nameKey (the ADR-0052 filler invariant).
7. **Images**: every new fruit gets a 1024x1024 RGBA transparent webp in
   `public/img/ingredients/<stem>.webp` (same format, framing and style as
   the 860 committed ingredient webps; real alpha channel, transparent
   corners, subject fully inside the frame), wired into
   `public/data/ingredient_detail.json`. The owner-curated committed corpus
   stays authoritative: no full re-derive (it would replace curated images
   with 664 generic MealDB rows).
8. **Substitutes**: every fruit key — the moved existing ones lacking a row
   (`berrie`, `cherrie`, `cantaloupe`, `currant`, `date`, `fig`, `grape`,
   `kiwi`, `longan`, `nectarines`, `papaya`, `persimmon`, `plantain`,
   `pomegranate`, `rambutan`, `rhubarb`, `watermelon`, `dried fig`,
   `apple juice`, `grape juice`, `grapefruit juice`, `lime juice`,
   `orange juice`, `pineapple juice`, `lemon juice`, `prune`, `sultana`)
   and every new row — gets 2-3 kitchen-common substitutes in
   `scripts/ingredient_substitutions.json` (the golden byte-matches the
   artifact against this table, so the artifact is updated from the table,
   never hand-authored).

## Consequences

- `Produce` loses its fruit rows; `Fruit` is its own aisle band with its own
  glyph, hue, number and extras sub-section. A shopper sees Fruit right
  after Produce.
- All fruits — existing and new — carry a local transparent webp and a
  substitute list; no fruit lands in `Other` any more.
- Aisle numbers after Produce shift by one (derived, no pinned e2e).
- e2e pins that hard-coded a fruit's category must be re-pointed:
  `bulk-add.spec.ts` (banana -> Fruit), `grocery-autocomplete.spec.ts`
  (bananas chip -> Fruit), `grocery-extras-and-shop.spec.ts` (banana extras
  sub-section and the SECTIONS-order case -> Fruit).
- `docs/PRD.md`'s aisle list gains Fruit; `DESIGN.md`'s department table and
  icon list gain `aisle-fruit`; `docs/agents/grocery-and-extras.md` /
  `data-pipeline.md` note the tab and the Fruit section where they describe
  section bucketing.
- ADR-0076's count prose (31 sections / 29 non-registry departments) is
  superseded in part by this record (32 sections / 30 non-registry
  departments; aisle numbers shift after Produce).

## Alternatives considered

- **Keep fruit inside Produce and only fix the berries' fallback** — a
  one-line classifier tweak, but it contradicts the requested dedicated
  category and leaves fruit mixed with vegetables in the aisle list.
- **Put frozen/dried/candied fruit into Fruit too** — breaks the store-layout
  reading of `Frozen` and the `Nuts, Seeds & Dried Fruit` name, and moves
  items the shopper finds in other aisles; rejected by the fresh-fruit-only
  rule above.
- **Alias Fruit to an existing aisle hue instead of a new token** — allowed by
  ADR-0076 (non-adjacent alias), but Fruit is a headline department next to
  Produce and Deli; a dedicated measured pair reads better and passes the
  same bar.

## Decision log (coding-philosophy: DRY > SOLID > KISS)

- **DRY wins**: one keyword rule in `src/lib/sections.ts` (mirrored in
  Python because the index generator is Python) feeds the grocery bands,
  extras grouping, autocomplete chips, the ingredient-detail fallback AND
  the planner class; no component keeps a fruit list.
- **SOLID**: `bucketFor` stays a pure total function over the string; the
  new `Fruit` section is data in the existing ordered keyword table, not a
  second code path.
- **KISS**: derived-product words are a single negative guard rather than
  per-word precedence rules; aisle number and hue come from the existing
  registries.
