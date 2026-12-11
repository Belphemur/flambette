#!/usr/bin/env python3
"""Author the household's ONE Liège Waffles recipe (ADR-0054/ADR-0056).

A one-shot authoring helper, kept in the repo so the numbers in
`public/data/user_recipes.json` are REPRODUCIBLE and reviewable rather than
typed by hand. Re-run it after editing the prose here; it rewrites the entry
in place (idempotent).

    python3 scripts/add_user_recipe_liege_waffles.py

900002 "Liège Waffles" is the only recipe. Its line items deliberately use
the exact names the substitution dictionary covers (`butter, unsalted` and
`whole milk`), so a household with the Dairy-Free restriction active sees
`virgin coconut oil` and `almond milk, unsweetened` through the SAME display
path as a catalog doc. A restricted variant is never a SECOND recipe
(ADR-0056 decision 6, reversed by the owner 2026-12-10).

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
# pancake; the waffles take the next id.
WAFFLE_ID = 900_002
# The superceded duplicate is dropped when regenerating an older checkout.
# It is a retired id, never authored here (owner ruling 2026-12-10).
RETIRED_IDS = {900_003}
# `recipe_id` is only used for display/lookup inside the app; the band keeps it
# out of the frozen catalog's own range (max 40 919) for the same reason.
ADDED_AT_MS = 1_796_774_400_000  # 2026-12-09T00:00:00Z (the day the recipe was added)
STEM = "user_recipe_liege-waffles_7d944a99"  # one photo, one dish
IMAGE_BASE = "https://cdn-uploads.mealime.com/uploads/recipe/thumbnail/900/"

CATEGORY = "Breakfast"
COOKING_MINUTES = 60
SERVING_COUNT = 25  # the batch is ~2.9 kg of dough: 25 pieces of ~115 g (the source says 15-25)

# (quantity display string, ingredient_name). The names deliberately reuse the
# frozen catalog's EXACT spelling so the grocery list MERGES with the staples
# the household already buys, the CIQUAL table keys (which are nameKeys)
# resolve without a per-recipe map, and the restriction dictionary swaps them
# at display time. `butter, unsalted` and `whole milk` are the dictionary's
# exact `from` names; a qualified spelling like `butter, unsalted, melted`
# here would NOT swap (the runtime compares normalized nameKeys for equality).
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
# lines so each carries a parseable, CIQUAL-convertible quantity.
LINE_ITEMS = [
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

# One dough, one instruction set. Step detail lines are not line items: the
# restriction display swaps the INGREDIENT LIST, never the authentic prose
# (ADR-0056 decision 5). The per-step amounts here are the household contract
# (ADR-0022): a line item split across steps carries its own measured amount,
# so the checklist shows 800 g + 200 g + 200 g flour, not one 1000 g total.
INSTRUCTIONS = [
    (
        "Warm the milk with the water until lukewarm — about 35°C (95°F), "
        "body temperature: hotter kills the yeast.",
        "250 ml whole milk\n250 ml tap water",
    ),
    (
        "Make the yeast dough: knead the first flour amount with the fresh baker's "
        "yeast, the lukewarm liquid, the sugar and the eggs into a smooth dough "
        "(amounts in the checklist below).",
        "800 g all-purpose flour\n75 g fresh baker's yeast\n50 g granulated sugar\n"
        "2 large eggs",
    ),
    (
        "Let the dough rise for 15 minutes. Meanwhile, weigh out the rest of "
        "the dough ingredients and melt the butter gently so it is liquid "
        "and cooled by the time the rise is done.",
        "Rise: 15 minutes\n500 g butter, unsalted\n50 g honey\n200 g "
        "all-purpose flour\n2 tsp salt\n10 ml vanilla extract\n½ tsp baking "
        "soda",
    ),
    (
        "Enrich the dough: work in the melted butter, the honey, the "
        "remaining flour, the salt, the vanilla and the baking soda "
        "(amounts in the checklist below).",
        "500 g butter, unsalted, melted\n50 g honey\n200 g all-purpose "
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

COOKWARES = [
    {"id": 23, "name": "mixing bowls", "slug": "mixing-bowls"},
    {"id": 42, "name": "whisk or fork", "slug": "whisk-or-fork"},
    # Not in the frozen catalog's cookware list — the id is doc-local (the
    # detail sheet renders name + slug only), so a household tool can ship.
    {"id": 200, "name": "waffle iron", "slug": "waffle-iron"},
]


def make_entry(table):
    doc = build_doc(
        WAFFLE_ID, WAFFLE_ID, "Liège Waffles", "liege-waffles", SERVING_COUNT,
        COOKING_MINUTES, IMAGE_BASE, STEM, COOKWARES, LINE_ITEMS, INSTRUCTIONS, {},
    )
    # Derive FIRST, from the line items above, so the block can never be a
    # transcription of a number someone computed by hand.
    doc["nutrition"] = nutrition = recipe_nutrition(doc, table)
    entry = build_entry(
        WAFFLE_ID, WAFFLE_ID, "Liège Waffles", CATEGORY, SERVING_COUNT,
        COOKING_MINUTES, IMAGE_BASE, STEM, ADDED_AT_MS, "breakfast", LINE_ITEMS,
        nutrition, doc,
    )
    return entry, nutrition


def main() -> int:
    table = load_table()
    entry, nutrition = make_entry(table)
    print(
        "  Liège Waffles (id %d, %d servings): %.1f kcal/serving, "
        "%.1f g protein, %.1f g carbs, %.1f g fat, %.1f mg sodium"
        % (
            WAFFLE_ID, SERVING_COUNT, nutrition["energy"], nutrition["protein"],
            nutrition["carbs"], nutrition["fat"], nutrition["sodium"],
        )
    )

    path = os.path.join(ROOT, "public", "data", "user_recipes.json")
    payload = {"version": 1, "recipes": []}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            payload = json.load(fh)
    retired = RETIRED_IDS | {WAFFLE_ID}
    recipes = [
        r for r in payload.get("recipes", [])
        if r.get("meta", {}).get("id") not in retired
    ]
    recipes.append(entry)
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
