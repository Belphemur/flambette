#!/usr/bin/env python3
"""
Golden tests for the committed ingredient detail artifact
(public/data/ingredient_detail.json — issue #101 data slice).

Reads the COMMITTED artifact only — never regenerates it (the regeneration
inputs live partly OUTSIDE the repo: raw PNGs under mealime-media/, and the
fetch must never need the network in a goldens run). Derivation freshness is
the separate local gate `fetch_ingredient_images.py --check` (dev-time, needs
the raw archive).

Asserts, offline:
- the fused shape parses and its counts are self-consistent
- every `image` path exists under public/ and is a real, non-trivial webp
- ZERO remote URLs anywhere in the entries — images are served by the app
  as optimized webp, never from the outside (owner directive, 2026-10-28)
- every `substitutes` row byte-matches the curated table
  (scripts/ingredient_substitutions.json) — the artifact is a FUSION, so a
  table edit must flow through the generator, never hand-edited in the
  artifact
- every entry key is a real grocery-index nameKey (the 871-row index is the
  closed universe; the artifact can never invent one)
- no orphan webp in public/img/ingredients (the artifact is the ONLY
  legitimate referent)

Wire into CI via `bun run test:data` (package.json).
"""

import importlib.util
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ARTIFACT = os.path.join(BASE, "public", "data", "ingredient_detail.json")
SUBS_TABLE = os.path.join(BASE, "scripts", "ingredient_substitutions.json")
INDEX = os.path.join(BASE, "public", "data", "ingredients.json")
IMG_DIR = os.path.join(BASE, "public", "img", "ingredients")


class IngredientDetailGoldens(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(ARTIFACT) as f:
            cls.artifact = json.load(f)
        with open(SUBS_TABLE) as f:
            cls.subs = json.load(f)["substitutions"]
        with open(INDEX) as f:
            cls.index_keys = {
                row["nameKey"] for row in json.load(f)["ingredients"]
            }
        cls.entries = cls.artifact["entries"]

    def test_shape_counts_self_consistent(self):
        self.assertGreater(self.artifact["count"], 0)
        self.assertEqual(self.artifact["count"], len(self.entries))
        self.assertEqual(
            self.artifact["withImages"],
            sum(1 for e in self.entries.values() if "image" in e),
        )
        self.assertEqual(
            self.artifact["withSubstitutes"],
            sum(1 for e in self.entries.values() if "substitutes" in e),
        )
        # Every entry carries at least one of the two fields.
        for nk, e in self.entries.items():
            self.assertTrue(
                "image" in e or "substitutes" in e,
                f"empty entry for {nk}",
            )

    def test_every_index_nameKey_is_accounted_for(self):
        # CodeRabbit PRRT_kwDOUce2Ss7CnUvq: an index name may sit in `entries`
        # (image and/or curated substitutes) or in `unmatched` (glyph
        # fallback), but NEVER in neither — the generator's freshness check
        # requires every indexed name to be accounted for. A name in both
        # buckets is legacy baggage, not a failure of this coverage rule.
        missing = self.index_keys - set(self.entries) - set(self.artifact["unmatched"])
        self.assertEqual(missing, set(), f"index names missing from both buckets: {sorted(missing)[:10]}")

    def test_every_entry_key_is_a_real_index_nameKey(self):
        stray = set(self.entries) - self.index_keys
        self.assertEqual(stray, set(), f"entries with unknown nameKeys: {sorted(stray)[:10]}")

    def test_zero_remote_urls_images_served_by_the_app(self):
        # Owner directive: images are served by the app as optimized webp,
        # NEVER from the outside. The artifact stores local paths only —
        # asserted over the WHOLE artifact (entries, source, license).
        self.assertNotIn("http", json.dumps(self.artifact), "remote URL somewhere in the artifact")

    def test_image_files_exist_and_are_real_webp(self):
        for nk, e in self.entries.items():
            if "image" not in e:
                continue
            path = os.path.join(BASE, "public", e["image"])
            self.assertTrue(os.path.exists(path), f"missing webp for {nk}: {e['image']}")
            size = os.path.getsize(path)
            self.assertGreater(size, 500, f"truncated webp for {nk}: {e['image']}")
            self.assertTrue(e["image"].endswith(".webp"), f"non-webp image for {nk}")

    def test_no_orphan_webp(self):
        referenced = {
            e["image"].split("/")[-1] for e in self.entries.values() if "image" in e
        }
        on_disk = set(os.listdir(IMG_DIR))
        self.assertEqual(on_disk - referenced, set(), "orphan webp files not referenced by the artifact")

    def test_substitutes_rows_byte_match_the_curated_table(self):
        for nk, e in self.entries.items():
            if "substitutes" not in e:
                continue
            self.assertIn(nk, self.subs, f"substitutes row not in curated table: {nk}")
            self.assertEqual(
                e["substitutes"],
                self.subs[nk]["subs"],
                f"substitutes drift for {nk} — edit scripts/ingredient_substitutions.json "
                "and re-run the generator, never the artifact",
            )
        # And the table is fully represented: every table row with a nameKey
        # in the index appears in the artifact.
        for nk in self.subs:
            if nk in self.index_keys:
                self.assertIn(nk, self.entries, f"curated row missing from artifact: {nk}")

    def test_attribution_recorded(self):
        # TheMealDB attribution rides the artifact (the detail sheet renders
        # it — owner directive) and the source is named.
        self.assertIn("TheMealDB", self.artifact["source"])
        self.assertTrue(self.artifact["license"].strip())



class IngredientDetailTopUp(unittest.TestCase):
    """CodeRabbit PRRT_kwDOUce2Ss7CpIbE: a top-up must extend `review`.

    Exercises the real `--top-up --offline` main() against a tiny temp
    artifact: one new name matched by the loose first-token fallback and one
    matched exactly. Only the first belongs in the owner-curation list, and
    an existing curated name must survive both the merge and a second run.
    """

    @classmethod
    def setUpClass(cls):
        path = os.path.join(BASE, "scripts", "fetch_ingredient_images.py")
        spec = importlib.util.spec_from_file_location("fetch_ingredient_images", path)
        cls.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.module)

    def _simple_fixture(self, td, index_names, artifact_doc, mealdb_extra):
        """A minimal top-up fixture: temp raw/out dirs, index and artifact."""
        raw = os.path.join(td, "raw")
        out = os.path.join(td, "out")
        os.makedirs(raw)
        os.makedirs(out)
        artifact = os.path.join(td, "ingredient_detail.json")
        index = os.path.join(td, "index.json")
        mealdb = sorted(set(self.module.ALIASES.values()) | set(mealdb_extra))
        with open(os.path.join(raw, "mealdb_ingredients.json"), "w") as f:
            json.dump({"meals": [{"strIngredient": n} for n in mealdb]}, f)
        with open(index, "w") as f:
            json.dump({"ingredients": [{"nameKey": n} for n in index_names]}, f)
        with open(artifact, "w") as f:
            json.dump(artifact_doc, f)
        patches = (
            mock.patch.object(self.module, "ARTIFACT", artifact),
            mock.patch.object(self.module, "INDEX", index),
            mock.patch.object(self.module, "RAW_DIR", raw),
            mock.patch.object(self.module, "OUT_DIR", out),
            mock.patch.object(sys, "argv", [
                "fetch_ingredient_images.py", "--top-up", "--offline",
            ]),
        )
        return artifact, mealdb, patches

    def test_top_up_retries_a_matched_key_whose_derivation_failed(self):
        # CodeRabbit PRRT_kwDOUce2Ss7C6rby: a matched key whose image could
        # not be derived yet must be retried on the next top-up, not treated
        # as done because it already sits in `unmatched`.
        with tempfile.TemporaryDirectory() as td:
            artifact, mealdb, patches = self._simple_fixture(
                td,
                ["existing thing", "apple juice"],
                {
                    "entries": {
                        "existing thing": {
                            "image": "img/ingredients/apple.webp",
                            "substitutes": ["sugar"],
                        },
                    },
                    "unmatched": [],
                    "review": ["a curated first match"],
                },
                {"apple", "sugar"},
            )
            self.assertEqual(self.module.match("apple juice", set(mealdb))[1], "first")

            # First top-up: the derivation fails, so the matched key lands in
            # `unmatched` — but it must stay retryable.
            with mock.patch.object(self.module, "derive_webp", return_value=False), \
                 patches[0], patches[1], patches[2], patches[3], patches[4]:
                self.assertEqual(self.module.main(), 0)
            with open(artifact) as f:
                first = json.load(f)
            self.assertEqual(first["unmatched"], ["apple juice"])
            self.assertNotIn("apple juice", first["entries"])
            self.assertEqual(
                first["entries"]["existing thing"],
                {"image": "img/ingredients/apple.webp", "substitutes": ["sugar"]},
            )

            # Second top-up: the image is derivable now -> the same key gets
            # its image even though it already sits in `unmatched`.
            with mock.patch.object(self.module, "derive_webp", return_value=True), \
                 patches[0], patches[1], patches[2], patches[3], patches[4]:
                self.assertEqual(self.module.main(), 0)
            with open(artifact) as f:
                second = json.load(f)
            self.assertEqual(
                second["entries"]["apple juice"]["image"],
                "img/ingredients/apple.webp",
            )
            self.assertNotIn("apple juice", second["unmatched"])
            self.assertEqual(
                second["entries"]["existing thing"],
                {"image": "img/ingredients/apple.webp", "substitutes": ["sugar"]},
            )
            # apple juice is a first-token match, so once it has an image
            # it correctly joins the owner-curation review list.
            self.assertEqual(
                second["review"], ["a curated first match", "apple juice"]
            )

    def test_top_up_never_retries_a_genuine_no_match(self):
        # A key the matcher cannot match is a glyph fallback: it stays in
        # `unmatched` and no later top-up re-derives it.
        with tempfile.TemporaryDirectory() as td:
            artifact, mealdb, patches = self._simple_fixture(
                td,
                ["zzz mystery"],
                {"entries": {}, "unmatched": [], "review": []},
                {"apple"},
            )
            self.assertIsNone(self.module.match("zzz mystery", set(mealdb)))

            with mock.patch.object(self.module, "derive_webp", return_value=True), \
                 patches[0], patches[1], patches[2], patches[3], patches[4]:
                self.assertEqual(self.module.main(), 0)
            with open(artifact) as f:
                first = json.load(f)
            self.assertEqual(first["unmatched"], ["zzz mystery"])
            self.assertNotIn("zzz mystery", first["entries"])

            # A second top-up must not retry it: the fast path returns before
            # any derivation, so the mocked derive must never fire.
            with mock.patch.object(
                self.module, "derive_webp",
                side_effect=AssertionError("retried a genuine no-match key"),
            ), patches[0], patches[1], patches[2], patches[3], patches[4]:
                self.assertEqual(self.module.main(), 0)
            with open(artifact) as f:
                second = json.load(f)
            self.assertEqual(second, first)

    def test_top_up_adds_only_first_matches_to_review(self):
        with tempfile.TemporaryDirectory() as td:
            raw = os.path.join(td, "raw")
            out = os.path.join(td, "out")
            os.makedirs(raw)
            os.makedirs(out)
            artifact = os.path.join(td, "ingredient_detail.json")
            index = os.path.join(td, "index.json")
            # Alias targets are asserted to exist by main(); add them so the
            # fixture stays valid if the curated alias table grows.
            mealdb = sorted(set(self.module.ALIASES.values()) | {"apple", "sugar"})
            with open(os.path.join(raw, "mealdb_ingredients.json"), "w") as f:
                json.dump({"meals": [{"strIngredient": n} for n in mealdb]}, f)
            with open(index, "w") as f:
                json.dump({"ingredients": [
                    {"nameKey": "already here"},
                    {"nameKey": "apple juice"},
                    {"nameKey": "sugar"},
                ]}, f)
            with open(artifact, "w") as f:
                json.dump({
                    "entries": {"already here": {"image": "img/ingredients/apple.webp"}},
                    "unmatched": [],
                    "review": ["a curated first match"],
                }, f)
            for source in ("apple", "sugar"):
                with open(os.path.join(out, f"{source}.webp"), "wb") as f:
                    f.write(b"x" * 600)

            # Verify the fixture exercises the levels the rule is about.
            self.assertEqual(self.module.match("apple juice", set(mealdb))[1], "first")
            self.assertEqual(self.module.match("sugar", set(mealdb))[1], "exact")

            patches = (
                mock.patch.object(self.module, "ARTIFACT", artifact),
                mock.patch.object(self.module, "INDEX", index),
                mock.patch.object(self.module, "RAW_DIR", raw),
                mock.patch.object(self.module, "OUT_DIR", out),
                mock.patch.object(sys, "argv", [
                    "fetch_ingredient_images.py", "--top-up", "--offline",
                ]),
            )
            with patches[0], patches[1], patches[2], patches[3], patches[4]:
                self.assertEqual(self.module.main(), 0)
            with open(artifact) as f:
                first = json.load(f)
            self.assertEqual(
                first["review"],
                ["a curated first match", "apple juice"],
            )
            self.assertNotIn("sugar", first["review"])

            # A second top-up has nothing to add and drops no curated row.
            with patches[0], patches[1], patches[2], patches[3], patches[4]:
                self.assertEqual(self.module.main(), 0)
            with open(artifact) as f:
                second = json.load(f)
            self.assertEqual(second["review"], first["review"])


if __name__ == "__main__":
    unittest.main()
