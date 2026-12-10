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

`addedAt` is passed in (the caller supplies the epoch ms) so re-running does
not silently move the NEW badge's 30-day window forward.
"""

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

from build_ciqual_nutrition import recipe_nutrition, load_table  # noqa: E402

# ADR-0054 reserves the 900 000+ band for household recipes. 900 001 is the
# pancake; the waffles take the next two ids, butter first.
BUTTER_ID = 900_002
DAIRY_FREE_ID = 900_003
# `recipe_id` is only used for display/lookup inside the app; the band keeps it
# out of the frozen catalog's own range (max 4433) for the same reason.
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
    ("10 g", "salt"),
    ("10 ml", "vanilla extract"),
    ("3 g", "baking soda"),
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
    ("10 g", "salt"),
    ("10 ml", "vanilla extract"),
    ("3 g", "baking soda"),
    ("600 g", "pearl sugar"),
]

# (primary_message, secondary_message | None). The secondary lines are the
# per-step measured amounts ADR-0022's cooking view reads. Steps that can
# overlap are written to say so ("meanwhile") — a waiting rise is prep time
# for the next stage, never dead time.
BUTTER_INSTRUCTIONS = [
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
        "all-purpose flour\n10 g salt\n10 ml vanilla extract\n3 g baking "
        "soda\n600 g pearl sugar",
    ),
    (
        "Enrich the dough: work in the melted butter, the honey, the "
        "remaining flour, the salt, the vanilla and the baking soda "
        "(amounts in the checklist below).",
        "500 g melted butter\n50 g honey\n200 g all-purpose flour\n10 g "
        "salt\n10 ml vanilla extract\n3 g baking soda",
    ),
    (
        "Knead everything to a smooth dough — briefly: a short knead keeps "
        "the dough from turning elastic — and let it rise for 10 minutes in "
        "a lukewarm place. Meanwhile, preheat the waffle iron.",
        "Rise: 10 minutes",
    ),
    (
        "Fold in the pearl sugar, then divide the dough into pieces of 90 to "
        "140 g, depending on your waffle iron (25 pieces of about 115 g for "
        "this batch).",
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

# Same dough, same words, swapped fats: the dairy-free variant keeps the
# structure identical so the two recipes can be compared step for step.
DAIRY_FREE_INSTRUCTIONS = [
    (
        "Warm the water until lukewarm — about 35°C (95°F), body "
        "temperature: hotter kills the yeast.",
        "500 ml tap water",
    ),
    (
        "Make the yeast dough: knead the first flour amount with the fresh baker's "
        "yeast, the lukewarm water, the sugar and the eggs into a smooth dough "
        "(amounts in the checklist below).",
        "800 g all-purpose flour\n75 g fresh baker's yeast\n50 g granulated sugar\n"
        "2 large eggs",
    ),
    (
        "Let the dough rise for 15 minutes. Meanwhile, weigh out the rest of "
        "the dough ingredients and melt the margarine gently so it is liquid "
        "and cooled by the time the rise is done.",
        "Rise: 15 minutes\n500 g margarine, unsalted\n50 g honey\n200 g "
        "all-purpose flour\n10 g salt\n10 ml vanilla extract\n3 g baking "
        "soda\n600 g pearl sugar",
    ),
    (
        "Enrich the dough: work in the melted margarine, the honey, the "
        "remaining flour, the salt, the vanilla and the baking soda "
        "(amounts in the checklist below).",
        "500 g melted margarine\n50 g honey\n200 g all-purpose flour\n10 g "
        "salt\n10 ml vanilla extract\n3 g baking soda",
    ),
    (
        "Knead everything to a smooth dough — briefly: a short knead keeps "
        "the dough from turning elastic — and let it rise for 10 minutes in "
        "a lukewarm place. Meanwhile, preheat the waffle iron.",
        "Rise: 10 minutes",
    ),
    (
        "Fold in the pearl sugar, then divide the dough into pieces of 90 to "
        "140 g, depending on your waffle iron (25 pieces of about 115 g for "
        "this batch).",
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


def build_doc(variant_id, name, slug, line_items, instructions, nutrition):
    return {
        "id": variant_id,
        "recipe_id": variant_id,
        "serving_count": SERVING_COUNT,
        "cooking_minutes": COOKING_MINUTES,
        "name": name,
        "slug": slug,
        "units": "Metric",
        "thumbnail_image_url": IMAGE_BASE + "thumbnail_" + STEM + ".jpeg",
        "presentation_image_url": IMAGE_BASE + "presentation_" + STEM + ".jpeg",
        "cookwares": COOKWARES,
        "instructions": [
            {"id": variant_id * 100 + i, "primary_message": p, "secondary_message": s}
            for i, (p, s) in enumerate(instructions, start=1)
        ],
        "line_items": [
            {"id": variant_id * 1000 + i, "quantity": q, "ingredient_name": n}
            for i, (q, n) in enumerate(line_items, start=1)
        ],
        "nutrition": nutrition,
    }


def build_entry(variant_id, name, slug, line_items, instructions, nutrition):
    energy = nutrition["energy"]
    sodium = nutrition["sodium"]
    # `macros` on the meta is the card's protein/carbs/fats line. In
    # builder_data it is a set of CALORIE FRACTIONS (fats 0.54 = 54% of the
    # serving's kcal from fat), NOT grams — verified against the frozen
    # catalog (Grape Tomato Flatbread: fats 0.540, calories 759). The card
    # renders the fraction directly: writing grams made the pancake's card
    # claim 1686% fat.
    macro_grams = {
        "fats": nutrition["fat"],
        "carbs": nutrition["carbs"],
        "protein": nutrition["protein"],
    }
    kcal_per_macro = {"fats": 9.0, "carbs": 4.0, "protein": 4.0}
    kcal_from_macros = sum(grams * kcal_per_macro[key] for key, grams in macro_grams.items())
    macros = {k: (grams * kcal_per_macro[k] / kcal_from_macros) for k, grams in macro_grams.items()}
    meta = {
        "id": variant_id,
        "name": name,
        "is_pro": False,
        "is_secret": False,
        "macros": macros,
        # No invented stars: an unreviewed household recipe has no rating, and
        # `rating: 0` is what the catalog uses for an unrated variant.
        "rating": 0,
        "rating_count": 0,
        "popularity": {},
        "calories": energy,
        "sodium_mg": sodium,
        "cooking_minutes": COOKING_MINUTES,
        "serving_count": SERVING_COUNT,
        "ingredient_names": [n for _q, n in line_items],
        # No variety tags: the tag ids are a Mealime taxonomy, and inventing one
        # would put the recipe in an overlap bucket it does not belong to.
        "variety_tag_ids": [],
        "price_per_serving": None,
        "thumbnail_image_url": IMAGE_BASE + "thumbnail_" + STEM + ".jpeg",
        "presentation_image_url": IMAGE_BASE + "presentation_" + STEM + ".jpeg",
        # The user recipe has no CDN document; the doc is embedded in
        # user_recipes.json and served from memory by getRecipe(). The empty
        # uuid is honest about that and is never fetched.
        "published_recipe_uuid": "",
        "recipe_id": variant_id,
        "first_published_at": ADDED_AT_MS,
        "ruleset": "breakfast",
    }

    data = {
        "category_name": CATEGORY,
        "boost": 0,
        "variety_tags": [],
        "perishable_amounts": {},
        "month_seasonalities": [],
        "recipe_id": variant_id,
    }

    return {
        "addedAt": ADDED_AT_MS,
        "source": "user",
        "meta": meta,
        "data": data,
        "doc": build_doc(variant_id, name, slug, line_items, instructions, nutrition),
    }


VARIANTS = [
    (
        BUTTER_ID,
        "Liège Waffles",
        "liege-waffles",
        BUTTER_LINE_ITEMS,
        BUTTER_INSTRUCTIONS,
    ),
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
        doc = build_doc(variant_id, name, slug, line_items, instructions, {})
        # Derive FIRST, from the line items above, so the block can never be a
        # transcription of a number someone computed by hand.
        nutrition = recipe_nutrition(doc, table)
        entries.append(build_entry(variant_id, name, slug, line_items, instructions, nutrition))

        energy = nutrition["energy"]
        print(
            "  %s (id %d, %d servings): %.1f kcal/serving, %.1f g protein, "
            "%.1f g carbs, %.1f g fat, %.1f mg sodium"
            % (
                name,
                variant_id,
                SERVING_COUNT,
                energy,
                nutrition["protein"],
                nutrition["carbs"],
                nutrition["fat"],
                sodium_of(nutrition),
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


def sodium_of(nutrition):
    return nutrition["sodium"]


if __name__ == "__main__":
    sys.exit(main())
