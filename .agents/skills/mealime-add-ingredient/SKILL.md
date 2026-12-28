---
name: mealime-add-ingredient
description: Add ingredient rows to the index with aisle, image, substitutes.
version: 1.0.0
author: Antoine Aflalo (Belphemur), Hermes Agent
license: MIT
platforms: [linux, macos]
metadata:
  hermes:
    tags: [Mealime, Ingredients, Data, flambette, Grocery]
    related_skills: [mealime-add-recipe, mealime-add-sync-store, flambette-adr-records]
---

# Add an Ingredient to flambette

Procedure for adding one or more new ingredient rows to the grocery
dictionary (the autocomplete index + the fused ingredient-detail corpus),
with the right store aisle, a transparent image and kitchen substitutes —
without touching the frozen catalog. This is the executable checklist
distilled from the ADR-0110 Fruit-section campaign; ADR-0052
(SUPPLEMENTAL rows), ADR-0099/0100 (detail corpus) and ADR-0076 (aisle
hues) are the design records.

## When to Use

- The owner names new ingredients to add (e.g. "add coconut, yuzu, lingonberries, elderberries").
- Adding a new grocery store section (extra steps in §1 and §2).
- Don't use for: adding a household RECIPE (see `.agents/skills/mealime-add-recipe/SKILL.md`),
  or for touching the frozen Mealime catalog (`scripts/sync_catalog.py` only).

## Prerequisites

- A worktree of `Belphemur/flambette` with `bun`, `python3` + Pillow, `jq`.
- An image-generation route. There is NO FAL/Gemini/OpenAI image key on this
  host and the Hermes `image_gen` plugins are disabled; the working route is
  the OpenCode Console Google proxy (`gemini-nano-banana-3`, native
  transparency). Ship the helper next to this skill:
  `.agents/skills/mealime-add-ingredient/scripts/gen_transparent_ingredient_image.py <stem> "<prompt>" public/img/ingredients`
  (requires a `User-Agent` header — urllib default gets 403; zeroes RGB under
  alpha<8; asserts alpha extrema (0,255) and >25% transparent before saving;
  costs ~$0.04 per image on the owner's OpenCode Console balance, so re-prompt
  once at most, then accept the best). On hosts where `opencode-console` is
  not on PATH (this host), pass `OPENCODE_CONSOLE_BIN=<path-to-CLI>`; the
  helper reads the token at run time and never stores it.
- Read the governing ADR before editing: ADR-0052 (SUPPLEMENTAL filler rule),
  ADR-0099/0100 (detail corpus), ADR-0110 (the Fruit section and classifier).
- For ANY ADR record work (new section, supersession, Status flip) load the
  `flambette-adr-records` skill first: take the number with
  `python3 scripts/build_adr_index.py --next` (never count files), write the
  record on the template, and when it supersedes an existing record say so in
  BOTH records' Status lines — `Supersedes ADR-NNNN in part (...)` in the new
  record's head (within the first ~3KB: the indexer's `SUPERSEDES_RE` scans
  only the head, and the index row's `(supersedes ADR-NNNN)` tag comes from
  that line) and `(superseded in part by ADR-NNNN)` on the old record. Then
  regenerate the index and run `python3 scripts/build_adr_index.py --check`
  plus `python3 scripts/test_build_adr_index.py`.

## How to Run

Everything from the repo root via the `terminal` tool; file edits via `patch`
(small deltas) or `write_file` (new files); discovery via `search_files`.
## Quick Reference

| Thing | Where |
| --- | --- |
| Index generator + curated filler rows | `scripts/extract_ingredients.py` → `SUPPLEMENTAL` |
| Classifier (ONE source) | `src/lib/sections.ts` → `bucketFor`, `HEURISTIC`, `STORE_SECTIONS` |
| Python mirror of the classifier | `scripts/extract_ingredients.py` → `HEURISTIC`, `bucket_for`, `_keyword_pattern`, `FRUIT_DERIVED_RE` |
| Index artifact | `public/data/ingredients.json` |
| Substitutes table (curated input) | `scripts/ingredient_substitutions.json` |
| Fused detail artifact | `public/data/ingredient_detail.json` |
| Detail images | `public/img/ingredients/<stem>.webp` (1024×1024 RGBA) |
| Detail goldens | `scripts/test_ingredient_detail.py` |
| Index goldens | `scripts/test_extract_ingredients.py` |
| Classifier unit tests | `src/lib/sections.test.ts` |
| Transparent-image helper | `.agents/skills/mealime-add-ingredient/scripts/gen_transparent_ingredient_image.py` |

## Procedure

1. **Decide the aisle the row must land in, and check the classifier.**
   The category stored in `ingredients.json` is the MAJORITY VOTE of
   `bucketFor` over the catalog line items for that nameKey (a SUPPLEMENTAL
   row is only a filler for keys the catalog does not produce; for a brand-new
   name the row's own category IS the category — no classifier change needed).
   If a new WORD should classify a family of spellings (a new fruit word, a
   new form), edit BOTH mirrors:
   - `src/lib/sections.ts`: add the keyword(s) to the `Fruit` / `Produce` /
     etc. keyword list; extend `FRUIT_DERIVED_GUARD` if the word collides
     with product names (e.g. adding `coconut` needs `flakes?`, `chips?`,
     `aminos?`, `shredded`, `desiccated` in the guard so `coconut milk`,
     `coconut oil`, `coconut water`, `coconut sugar`, `coconut aminos`,
     `coconut flakes`, `coconut chips` keep their own aisle).
   - `scripts/extract_ingredients.py`: mirror the SAME keyword list, the
     `_keyword_pattern` plural logic (`-y/-ies/-ys/-ie`) and `FRUIT_DERIVED_RE`
     regex. `test_the_committed_index_is_not_stale` compares a fresh PYTHON
     build against the committed JSON — it cannot see a TypeScript-only edit;
     TS↔Python parity is pinned by the `bucketFor parity with the Python
     mirror` test in `src/lib/sections.test.ts` (runs both over every catalog
     + index name).
   - Completion criterion: you printed `bucket_for(<every name you add>)`
     AND the category of every existing key that contains the new word; only
     the intended names moved.

2. **Add the row(s) to `SUPPLEMENTAL`** in `scripts/extract_ingredients.py`
   as `("<display name>", "<StoreSection>")`. Rules that the goldens enforce:
   - NEVER shadow a catalog nameKey (a row whose nameKey already exists is
     skipped; the golden `test_no_row_shadows_a_catalog_ingredient` fails).
     Check with a probe over `iter_recipe_docs()` before choosing the display
     form (`name_key` is computed, never hand-written — note the plural
     truncation quirk: `berries`→`berrie`, `cherries`→`cherrie`,
     `lingonberries`→`lingonberrie`, `elderberries`→`elderberrie`).
   - Every row carries `unit: null` (the build writes None).
   - Category must be in `STORE_SECTIONS`.
   - Keep a short comment block with the section header (e.g. `# ---- Fruit (ADR-0110) ----`).
   - Run `python3 scripts/extract_ingredients.py` then
     `python3 scripts/extract_ingredients.py --check` and
     `python3 scripts/test_extract_ingredients.py`.

3. **Add kitchen substitutes** to `scripts/ingredient_substitutions.json`:
   keyed by `nameKey`, each row `{subs: ["...", "..."], provenance: "draft",
   displayNames: ["<display name>"]}`, 2–3 common substitutes in the table's
   wording style. Bump the table's `count` field to the new row count.
   Completion criterion: `len(d['substitutions']) == d['count']`; existing
   rows are byte-identical (`git show <sha> -- scripts/ingredient_substitutions.json | grep '^-' | grep -v '^---'` shows only the `count` line).
   The detail golden byte-matches the artifact substitutes against this table,
   so the artifact updates from the table, never hand-authored.

4. **Generate the transparent image** for each new key with
   `.agents/skills/mealime-add-ingredient/scripts/gen_transparent_ingredient_image.py <stem> "<prompt>" public/img/ingredients`.
   Stem = flattened nameKey (lowercase, accents stripped, non-alnum runs → `_`;
   e.g. `dragon fruit`→`dragon_fruit`, `dried cherrie`→`dried_cherrie`,
   `lingonberrie`→`lingonberrie`). Prompt shape:
   "A single fresh <fruit>, studio product photograph, isolated on a fully
   transparent background, soft diffused lighting, centered, photorealistic,
   entire fruit inside frame, no shadow, no text, no watermark" (one fruit —
   or a small natural cluster for berries/grapes/currants). Prompt for a WHOLE
   coconut (not a half with a straw) if the key is `coconut`; for yuzu prompt
   a yellow bumpy citrus; lingonberries a cluster of small red berries; elderberries
   small dark purple berries on a green stem.
   Completion criterion: each new file is 1024×1024 RGBA, alpha extrema
   (0,255), >25% fully transparent (the script asserts this).

5. **Update `public/data/ingredient_detail.json` from the table + index** with
   a Python one-off (`json.dump(data, f, indent=1, sort_keys=True)` + `\n`):
   for each new key set `{"image": "img/ingredients/<stem>.webp",
   "substitutes": [...]}` (subs from the table), add any substitute-only key
   that exists in the index but lacks an image, recompute `count`,
   `withImages`, `withSubstitutes`, remove keys that gained an image from
   `unmatched`. NEVER hand-edit the artifact's substitutes (the golden
   byte-matches them to the table) and NEVER run a full re-derive
   (`scripts/fetch_ingredient_images.py` would overwrite the curated corpus
   with 664 generic MealDB rows; its `--check` is already red on a clean base —
   ignore it; the authoritative gates are `scripts/test_ingredient_detail.py`,
   `scripts/test_extract_ingredients.py`, `extract_ingredients.py --check`).

6. **Tests and docs** in the same change:
   - Extend `src/lib/sections.test.ts` with the new-word cases (fresh fruit
     → Fruit, product forms → their own aisles); add a classifier test for any
     new keyword (e.g. `bucketFor('yuzu') === 'Fruit'`, `bucketFor('coconut milk') === 'Canned & Jarred Goods'`).
   - If a new section was added: also update `aisleRole.ts` (`AISLE_HUES` +
     `AISLE_GLYPHS` are total over `STORE_SECTIONS`), DESIGN.md colours +
     `icon-aisle-*` entries, `src/style.css` `@theme` + `.dark`, `palette.test.ts`
     `COLOR_TOKENS`, regenerate `DESIGN.tokens.json`
     (`npx -y @google/design.md@0.4.0 export --format dtcg DESIGN.md`; lint with
     `npx -y @google/design.md lint DESIGN.md` — see
     `docs/agents/conventions.md`), and update the DESIGN.md department table
     + the supersession note. Do NOT edit `AGENTS.md` without owner approval.
   - Record the change as an ADR following the `flambette-adr-records` skill
     whenever it re-scopes an accepted decision (a new section supersedes
     ADR-0076's counts; a classifier/aisle rule change supersedes in part) and
     make the supersession visible in BOTH records' Status lines (see
     Prerequisites) before regenerating `docs/design/index.md`.
   - Docs: `docs/agents/data-pipeline.md` counts, `docs/agents/grocery-and-extras.md`,
     `docs/PRD.md` aisle list when a section is added.
   - Refresh stale count comments in tests if the index size is quoted
     (e.g. `src/lib/ingredientSuggestions.test.ts` says "904-entry index").

7. **Gate order** (all from the worktree root):
   `python3 scripts/extract_ingredients.py --check` →
   `python3 scripts/test_extract_ingredients.py` →
   `python3 scripts/test_ingredient_detail.py` →
   `bun run test:data` → `bun run test:unit` →
   `bun run scripts/probe_autoplan_pin.ts` (must print `PIN HOLDS`) →
   `bun run build` → full Playwright ONCE, detached, reconciled against
   `bunx playwright test --list`. Commit, push the branch, open/append the PR
   (explicit paths only, no `git add -A`, no `Co-Authored-By`).

## Pitfalls

- **Two mirrors, one rule.** Editing only TS leaves `--check` red on the
  committed JSON; editing only Python breaks the unit classifier tests. Edit
  both in the same commit and prove with `extract_ingredients.py --check`.
- **`nameKey` is not `singular(display)` by hand.** `berries`→`berrie`,
  `cranberries`→`cranberrie`, `lingonberries`→`lingonberrie`,
  `elderberries`→`elderberrie` — always call the script's `name_key()`.
- **`coconut` is a trap word.** Adding it to `Fruit` without the extra guard
  words turns `coconut milk` / `coconut oil` / `coconut water` / `coconut
  sugar` / `coconut aminos` / `coconut flakes` / `coconut chips` into Fruit
  or Other. Add the guard terms (`flakes?`, `chips?`, `aminos?`, `shredded`,
  `desiccated`) in BOTH mirrors and re-check every existing `coconut*` key.
- **Image route:** no API key is configured on this host; do NOT try FAL,
  OpenAI, or `image_gen` plugins. Use the OpenCode Console Google proxy
  `:generateContent` shape; the `/images/generations` endpoint answers
  `ModelProtocolUnsupported`. A missing `User-Agent` header gets a 403.
- **The artifact's `substitutes` are a byte-matched mirror** of the curated
  table — update the table and regenerate, never the JSON row by hand.
- **Do not commit** `tsconfig.app.tsbuildinfo`, `ingredient_image_list*.txt`
  or any scratch file; stage by explicit path.
- **Cost:** each generated image is a paid OpenCode Console call (~$0.04);
  one prompt per fruit, no repeated re-rolls.

## Verification

- `python3 scripts/extract_ingredients.py --check` → "check ok"
- `python3 scripts/test_extract_ingredients.py` → 18+ tests OK
- `python3 scripts/test_ingredient_detail.py` → 11 tests OK
- `bun run test:unit` → green; `bun run scripts/probe_autoplan_pin.ts` → PIN HOLDS
- `bun run build` → green; full Playwright once (reconcile counts)
- New rows present in `public/data/ingredients.json` with the right category;
  new webps present and referenced once; `test_no_orphan_webp` green.
