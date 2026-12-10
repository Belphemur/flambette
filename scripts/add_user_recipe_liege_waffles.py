#!/usr/bin/env python3
"""Author the household's Liège waffle recipes (ADR-0054) — butter + dairy-free.

A one-shot authoring helper, kept in the repo so the numbers in
`public/data/user_recipes.json` are REPRODUCIBLE and reviewable rather than
typed by hand. Re-run it after editing the prose here; it rewrites the entries
in place (idempotent).

    python3 scripts/add_user_recipe_liege_waffles.py

Two entries from one script (they are the same dough, and must never drift):

  * 900002 "Liège Waffles" — the butter version, the default.
  * 900003 "Liège Waffles (Dairy-Free)" — the lactose-intolerant variant:
    unsalted margarine instead of butter and water instead of the milk half
    of the liquid. ADR-0056 option C: a restricted variant is a SEPARATE
    authored recipe, not a runtime transform.

The `nutrition` block is DERIVED from the committed CIQUAL table
(`build_ciqual_nutrition.recipe_nutrition`), including `meta.calories` and
`meta.sodium_mg` which are PER SERVING (ADR-0004). A hand-typed block is
exactly the fabrication ADR-0054 forbids, and it would drift from the table
the moment an ingredient changed.

`ADDED_AT_MS` is the single source for `addedAt`; re-running does not
silently move the NEW badge's 30-day window forward.
"""

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

from build_ciqual_nutrition import recipe_nutrition, load_table  # noqa: E402
from user_recipe_common import build_doc, build_entry  # noqa: E402

# ADR-0054 reserves the 900 000+ band for household recipes. 900 001 is the
# pancake; the waffles take the next two ids, butter first.
BUTTER_ID = 900_002
DAIRY_FREE_ID = 900_003
# `recipe_id` is only used for display/lookup inside the app; the band keeps it
# out of the frozen catalog's own range (max 40 919) for the same reason.
ADDED_AT_MS = 1_796_774_400_000  # 2026-12-09T00:00:00Z (the day the recipe was added)
STEM = "user_recipe_liege-waffles_7d944a99"  # shared: one photo, the same dish
IMAGE_BASE = "https://cdn-uploads.mealime.com/uploads/recipe/thumbnail/900/"

CATEGORY = "Breakfast"
COOKING_MINUTES = 60
SERVING_COUNT = 25  # the batch is ~2.9 kg of dough: 25 pieces of ~115 g (the source says 15-25)

# (quantity display string, ingredient_name). The names deliberately reuse the
# frozen catalog's spelling so the grocery list MERGES with the staples the
# household already buys instead of showing a second "flour" line, and so the
# CIQUAL table keys (which are nameKeys) resolve without a per-recipe map.
#
# SALT AND BAKING SODA ARE SPOON-BASED, NOT GRAMS. The catalog is authored in
# ounce-derived grams, so the shared scaler quantizes a gram line to the ½-oz
# grid and floors it at ½ oz, while the seasoning model caps `salt` at 4 of
# its OWN unit. A `10 g salt` line therefore renders `4 g` on the grocery list
# at EVERY factor, and a `3 g baking soda` line renders `14.2 g` at every
# non-divisor factor — five times the leavening. Spoons use the ⅛-grid
# grammar the runtime renders correctly: 2 tsp fine salt ≈ 12 g (the source's
# 10 g ≈ 1.7 tsp, rounded to the honest spoon value) and ½ tsp baking soda
# ≈ 2.4 g (≈ ¾ of the source's 3 g). The tsp→g weights live in
# `build_ciqual_nutrition.UNIT_GRAMS`.
#
# The source's "5 dl of milk and water" is split 50/50 into its two real
# lines so each carries a parseable, CIQUAL-convertible quantity. The dairy
# -free variant replaces the milk half with water (CIQUAL 2020 has no plant
# milk row, and a fabricated one is exactly what the coverage rule forbids).
BUTTER_LINE_ITEMS = [
    ("1000 g", "all-purpose flour"),
    ("75 g", "fresh baker's yeast"),
    ("250 ml", "whole milk"),
    ("250 ml", "tap water"),
    ("50 g", "granulated sugar"),
    ("2 large eggs", "egg"),
    ("500 g", "butter, unsalted"),
    ("50 g", "honey"),
    ("2 tsp", "salt"),
    ("10 ml", "vanilla extract"),
    ("½ tsp", "baking soda"),
    ("600 g", "pearl sugar"),
]

DAIRY_FREE_LINE_ITEMS = [
    ("1000 g", "all-purpose flour"),
    ("75 g", "fresh baker's yeast"),
    ("500 ml", "tap water"),
    ("50 g", "granulated sugar"),
    ("2 large eggs", "egg"),
    ("500 g", "margarine, unsalted"),
    ("50 g", "honey"),
    ("2 tsp", "salt"),
    ("10 ml", "vanilla extract"),
    ("½ tsp", "baking soda"),
    ("600 g", "pearl sugar"),
]

# ONE instruction template for both variants: steps 3-7 exist exactly once
# here, so they cannot drift between the butter and dairy-free docs. Only the
# genuinely different liquid lines (step 1-2) are authored per variant, and
# the fat name is a parameter (`fat_display` = the full line-item spelling,
# `fat_prose` = the short name the English prose uses).
def build_instructions(warm_liquid, liquid_word, liquid_detail, fat_prose, fat_display):
    """(primary_message, secondary_message) for one dough, fat parameterised."""
    return [
        (
            f"Warm {warm_liquid} until lukewarm — about 35°C (95°F), "
            "body temperature: hotter kills the yeast.",
            liquid_detail,
        ),
        (
            "Make the yeast dough: knead the first flour amount with the fresh baker's "
            f"yeast, the lukewarm {liquid_word}, the sugar and the eggs into a smooth dough "
            "(amounts in the checklist below).",
            "800 g all-purpose flour\n75 g fresh baker's yeast\n50 g granulated sugar\n"
            "2 large eggs",
        ),
        (
            "Let the dough rise for 15 minutes. Meanwhile, weigh out the rest of "
            f"the dough ingredients and melt the {fat_prose} gently so it is liquid "
            "and cooled by the time the rise is done.",
            f"Rise: 15 minutes\n500 g {fat_display}\n50 g honey\n200 g "
            "all-purpose flour\n2 tsp salt\n10 ml vanilla extract\n½ tsp baking "
            "soda",
        ),
        (
            f"Enrich the dough: work in the melted {fat_prose}, the honey, the "
            "remaining flour, the salt, the vanilla and the baking soda "
            "(amounts in the checklist below).",
            f"500 g {fat_display}, melted\n50 g honey\n200 g all-purpose "
            "flour\n2 tsp salt\n10 ml vanilla extract\n½ tsp baking soda",
        ),
        (
            "Knead everything to a smooth dough — briefly: a short knead keeps "
            "the dough from turning elastic — and let it rise for 10 minutes in "
            "a lukewarm place. Meanwhile, preheat the waffle iron.",
            "Rise: 10 minutes",
        ),
        (
            "Fold in the pearl sugar, then divide the dough into pieces of 90 to "
            "140 g, depending on your waffle iron.",
            "600 g pearl sugar\nPiece weight: 90-140 g",
        ),
        (
            "Place a dough piece in the iron, let it rise in place for a "
            "moment, then bake until deep golden and caramelized — low heat for "
            "the large irons, high heat for irons with shallow grids. Serve "
            "warm straight from the iron.",
            "Piece weight: 90-140 g",
        ),
    ]


BUTTER_INSTRUCTIONS = build_instructions(
    "the milk with the water", "liquid",
    "250 ml whole milk\n250 ml tap water",
    "butter", "butter, unsalted",
)
DAIRY_FREE_INSTRUCTIONS = build_instructions(
    "the water", "water", "500 ml tap water",
    "margarine", "margarine, unsalted",
)

COOKWARES = [
    {"id": 23, "name": "mixing bowls", "slug": "mixing-bowls"},
    {"id": 42, "name": "whisk or fork", "slug": "whisk-or-fork"},
    # Not in the frozen catalog's cookware list — the id is doc-local (the
    # detail sheet renders name + slug only), so a household tool can ship.
    {"id": 200, "name": "waffle iron", "slug": "waffle-iron"},
]


def make_entry(variant_id, name, slug, line_items, instructions, table):
    doc = build_doc(
        variant_id, variant_id, name, slug, SERVING_COUNT, COOKING_MINUTES,
        IMAGE_BASE, STEM, COOKWARES, line_items, instructions, {},
    )
    # Derive FIRST, from the line items above, so the block can never be a
    # transcription of a number someone computed by hand.
    doc["nutrition"] = nutrition = recipe_nutrition(doc, table)
    entry = build_entry(
        variant_id, variant_id, name, CATEGORY, SERVING_COUNT, COOKING_MINUTES,
        IMAGE_BASE, STEM, ADDED_AT_MS, "breakfast", line_items, nutrition, doc,
    )
    return entry, nutrition


VARIANTS = [
    (BUTTER_ID, "Liège Waffles", "liege-waffles", BUTTER_LINE_ITEMS, BUTTER_INSTRUCTIONS),
    (
        DAIRY_FREE_ID,
        "Liège Waffles (Dairy-Free)",
        "liege-waffles-dairy-free",
        DAIRY_FREE_LINE_ITEMS,
        DAIRY_FREE_INSTRUCTIONS,
    ),
]


def main() -> int:
    table = load_table()
    entries = []
    for variant_id, name, slug, line_items, instructions in VARIANTS:
        entry, nutrition = make_entry(variant_id, name, slug, line_items, instructions, table)
        entries.append(entry)
        print(
            "  %s (id %d, %d servings): %.1f kcal/serving, %.1f g protein, "
            "%.1f g carbs, %.1f g fat, %.1f mg sodium"
            % (
                name, variant_id, SERVING_COUNT, nutrition["energy"],
                nutrition["protein"], nutrition["carbs"], nutrition["fat"],
                nutrition["sodium"],
            )
        )

    path = os.path.join(ROOT, "public", "data", "user_recipes.json")
    payload = {"version": 1, "recipes": []}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            payload = json.load(fh)
    ids = {v[0] for v in VARIANTS}
    recipes = [r for r in payload.get("recipes", []) if r.get("meta", {}).get("id") not in ids]
    recipes.extend(entries)
    recipes.sort(key=lambda r: r["meta"]["id"])
    payload["version"] = 1
    payload["recipes"] = recipes

    with open(path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=1, ensure_ascii=False)
        fh.write("\n")

    print("wrote %s (%d recipes)" % (os.path.relpath(path, ROOT), len(recipes)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
