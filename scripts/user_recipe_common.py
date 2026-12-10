"""Shared authoring helpers for household recipes (ADR-0054).

Kitchen-sink builders for `add_user_recipe_pancake.py` and
`add_user_recipe_liege_waffles.py`. The doc/entry shape and the meta macro
arithmetic have ONE owner here so a second household recipe cannot fork them.
`nutrition` is always DERIVED by `build_ciqual_nutrition.recipe_nutrition` —
never transcribed (the fabrication ADR-0054 forbids).
"""


def calorie_fractions(nutrition):
    """`meta.macros` are CALORIE FRACTIONS summing to 1.0, not grams.

    In builder_data a fat fraction of 0.54 means 54% of a serving's kcal came
    from fat (verified against the frozen catalog: Grape Tomato Flatbread
    fats 0.540, calories 759). Rendering grams directly made the pancake's
    card claim 1686% fat, so this is the ONE arithmetic for both recipes.
    """
    macro_grams = {
        "fats": nutrition["fat"],
        "carbs": nutrition["carbs"],
        "protein": nutrition["protein"],
    }
    kcal_per_macro = {"fats": 9.0, "carbs": 4.0, "protein": 4.0}
    kcal_from_macros = sum(grams * kcal_per_macro[key] for key, grams in macro_grams.items())
    return {
        k: (grams * kcal_per_macro[k] / kcal_from_macros) for k, grams in macro_grams.items()
    }


def build_doc(
    variant_id,
    recipe_id,
    name,
    slug,
    serving_count,
    cooking_minutes,
    image_base,
    stem,
    cookwares,
    line_items,
    instructions,
    nutrition,
):
    """One doc shape for every household recipe; ids follow the band's
    `variant_id * 100 / * 1000` convention (the ids are doc-local)."""
    return {
        "id": variant_id,
        "recipe_id": recipe_id,
        "serving_count": serving_count,
        "cooking_minutes": cooking_minutes,
        "name": name,
        "slug": slug,
        "units": "Metric",
        "thumbnail_image_url": image_base + "thumbnail_" + stem + ".jpeg",
        "presentation_image_url": image_base + "presentation_" + stem + ".jpeg",
        "cookwares": cookwares,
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


def build_entry(
    variant_id,
    recipe_id,
    name,
    category,
    serving_count,
    cooking_minutes,
    image_base,
    stem,
    added_at_ms,
    ruleset,
    line_items,
    nutrition,
    doc,
):
    """One meta/data/entry shape, with no invented rating, variety tag or
    published_recipe_uuid (a user recipe's doc is embedded, never fetched)."""
    meta = {
        "id": variant_id,
        "name": name,
        "is_pro": False,
        "is_secret": False,
        "macros": calorie_fractions(nutrition),
        "rating": 0,
        "rating_count": 0,
        "popularity": {},
        "calories": nutrition["energy"],
        "sodium_mg": nutrition["sodium"],
        "cooking_minutes": cooking_minutes,
        "serving_count": serving_count,
        "ingredient_names": [n for _q, n in line_items],
        "variety_tag_ids": [],
        "price_per_serving": None,
        "thumbnail_image_url": image_base + "thumbnail_" + stem + ".jpeg",
        "presentation_image_url": image_base + "presentation_" + stem + ".jpeg",
        "published_recipe_uuid": "",
        "recipe_id": recipe_id,
        "first_published_at": added_at_ms,
        "ruleset": ruleset,
    }
    data = {
        "category_name": category,
        "boost": 0,
        "variety_tags": [],
        "perishable_amounts": {},
        "month_seasonalities": [],
        "recipe_id": recipe_id,
    }
    return {
        "addedAt": added_at_ms,
        "source": "user",
        "meta": meta,
        "data": data,
        "doc": doc,
    }
