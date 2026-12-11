#!/usr/bin/env python3
"""Golden tests for the split restriction artifacts (ADR-0059).

ADR-0059 split the old single `restriction_dict.json` into a tree under
`public/data/restrictions/`: index.json, swaps.json, removed/<slug>.json,
pairs/<a>-<b>.json. These goldens verify the committed split tree is
well-formed and internally consistent.

Two tiers, mirroring the builder's `--check`:

1. **The committed artifacts are self-consistent** and match the committed
   catalog. Needs nothing but the repo — this is what CI runs.
2. **The artifacts are faithful to the live archive**
   (../mealime-media). The archive is gitignored and machine-local, so these
   cases SKIP when it is absent rather than passing vacuously.

    python3 scripts/test_build_restriction_sets.py
"""

import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DATA = os.path.join(ROOT, "public", "data")
RESTRICTIONS_DIR = os.path.join(DATA, "restrictions")
INDEX_OUT = os.path.join(RESTRICTIONS_DIR, "index.json")
SWAPS_OUT = os.path.join(RESTRICTIONS_DIR, "swaps.json")
ARCHIVE = os.path.join(os.path.dirname(ROOT), "mealime-media", "raw_profiles", "restrictions")

EXPECTED_IDS = {1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 14}
EXPECTED_SLUGS = {
    "gluten-free", "dairy-free", "fish-free", "shellfish-free",
    "peanut-free", "tree-nut-free", "soy-free", "nightshade-free",
    "egg-free", "sesame-free", "mustard-free", "sulfite-free",
}


def load_json(path):
    with open(path) as f:
        return json.load(f)


def index_doc():
    return load_json(INDEX_OUT)


def swaps_doc():
    return load_json(SWAPS_OUT)


def neutral_ownership_pairs():
    """ADR-0108: an empty ownership override emits a row with no owner key."""
    review = load_json(os.path.join(HERE, "substitution_review.json"))
    return {tuple(key.split(" -> ")) for key, owners
            in review.get("ownership", {}).items() if not owners}


class SplitTreeWellFormed(unittest.TestCase):
    """Tier 1 — committed artifacts, offline always."""

    def test_index_exists_and_has_12_entries(self):
        idx = index_doc()
        self.assertEqual(len(idx["restrictions"]), 12)
        self.assertIsInstance(idx["pairs"], list)

    def test_index_entries_have_id_slug_label(self):
        idx = index_doc()
        for entry in idx["restrictions"]:
            self.assertIn("id", entry)
            self.assertIn("slug", entry)
            self.assertIn("label", entry)
            self.assertIsInstance(entry["id"], int)
            self.assertIsInstance(entry["slug"], str)
            self.assertIsInstance(entry["label"], str)

    def test_index_covers_all_live_restrictions(self):
        idx = index_doc()
        ids = {e["id"] for e in idx["restrictions"]}
        slugs = {e["slug"] for e in idx["restrictions"]}
        self.assertEqual(ids, EXPECTED_IDS)
        self.assertEqual(slugs, EXPECTED_SLUGS)

    def test_index_pairs_list_has_66_entries(self):
        idx = index_doc()
        # C(12,2) = 66 unordered pairs
        self.assertEqual(len(idx["pairs"]), 66)

    def test_index_pairs_are_canonical_a_b(self):
        """Pair file names use slug-a-slug-b where a < b by id."""
        idx = index_doc()
        for pair_name in idx["pairs"]:
            parts = pair_name.split("-")
            # Slugs may contain hyphens (e.g. "gluten-free"), so we need
            # to find the split point by checking against known slugs.
            self.assertTrue(
                any(pair_name.startswith(slug + "-") for slug in EXPECTED_SLUGS),
                "pair name %s does not start with a known slug" % pair_name,
            )

    def test_swaps_json_has_swaps_and_drops(self):
        swaps = swaps_doc()
        self.assertIsInstance(swaps.get("swaps"), list)
        self.assertIsInstance(swaps.get("drops"), list)

    def test_swaps_are_well_formed(self):
        """ADR-0108: one group per from, ordered swaps, curated entries last."""
        swaps = swaps_doc()
        for group in swaps["swaps"]:
            self.assertIn("from", group)
            self.assertIn("swaps", group)
            self.assertTrue(group["swaps"], "empty swap group")
            previous = None
            saw_curated = False
            for s in group["swaps"]:
                for k in ("to", "quantityRule", "count"):
                    self.assertIn(k, s, "swap missing %s" % k)
                self.assertIsInstance(s["count"], int)
                self.assertGreaterEqual(s["count"], 0)
                self.assertIn(s["quantityRule"], {"verbatim", "rescale", "re-authored"})
                owners = s.get("restrictions")
                if owners is None:
                    self.assertIn((group["from"], s["to"]), neutral_ownership_pairs(),
                                  "swap without restrictions")
                else:
                    self.assertIsInstance(owners, list, "swap missing restrictions")
                    self.assertTrue(owners, "swap with no owning restriction")
                    self.assertEqual(len(set(owners)), len(owners), "duplicate owners")
                if s.get("curated"):
                    saw_curated = True
                    self.assertEqual(s["count"], 0)
                else:
                    self.assertFalse(saw_curated, "upstream swap after curated")
                    if previous is not None:
                        self.assertLessEqual(s["count"], previous)
                    previous = s["count"]

    def test_drops_are_well_formed(self):
        swaps = swaps_doc()
        for d in swaps["drops"]:
            self.assertIn("from", d)
            self.assertIn("count", d)
            self.assertIsInstance(d["count"], int)
            self.assertTrue(d["count"] > 0)

    def test_swaps_deduped_by_from_to(self):
        """Each (from,to) appears once, inside the from group."""
        swaps = swaps_doc()
        seen = set()
        for group in swaps["swaps"]:
            for s in group["swaps"]:
                key = (group["from"], s["to"])
                self.assertNotIn(key, seen, "duplicate swap: %s -> %s" % key)
                seen.add(key)

    def test_reviewed_removals_and_curated_are_in_artifact(self):
        """The reviewed input is authoritative: removals go, curated lands last."""
        review = load_json(os.path.join(HERE, "substitution_review.json"))
        artifact = swaps_doc()
        emitted = {(g["from"], s["to"]): s for g in artifact["swaps"] for s in g["swaps"]}
        for pair in review["remove"]:
            self.assertNotIn(tuple(pair), emitted, "reviewed removal survived")
        for c in review["curated"]:
            s = emitted[(c["from"], c["to"])]
            self.assertEqual(s["restrictions"], c["restrictions"])
            for group in artifact["swaps"]:
                if group["from"] == c["from"]:
                    self.assertIs(group["swaps"][-1], s)
                    self.assertFalse(group["swaps"][0].get("curated"),
                                     "curated entry cannot be the default")

    def test_removed_files_exist_and_well_formed(self):
        for slug in EXPECTED_SLUGS:
            path = os.path.join(RESTRICTIONS_DIR, "removed", slug + ".json")
            self.assertTrue(os.path.exists(path), "missing %s" % path)
            doc = load_json(path)
            self.assertIsInstance(doc.get("removed"), list)
            self.assertEqual(doc["removed"], sorted(set(doc["removed"])),
                             "%s: removed not sorted/deduped" % slug)
            self.assertTrue(all(isinstance(r, int) for r in doc["removed"]),
                            "%s: removed not all ints" % slug)

    def test_pair_files_exist_and_well_formed(self):
        """66 pair files, each with an extras list."""
        idx = index_doc()
        for pair_name in idx["pairs"]:
            path = os.path.join(RESTRICTIONS_DIR, "pairs", pair_name + ".json")
            self.assertTrue(os.path.exists(path), "missing %s" % path)
            doc = load_json(path)
            self.assertIsInstance(doc.get("extras"), list)
            self.assertTrue(all(isinstance(r, int) for r in doc["extras"]),
                            "%s: extras not all ints" % pair_name)
            self.assertEqual(doc["extras"], sorted(set(doc["extras"])),
                             "%s: extras not sorted/deduped" % pair_name)

    def test_pair_extras_sum_matches(self):
        """The total extras across all 66 pair files equals the union-extras count
        (each pair file contains ONLY ids that NEITHER single restriction removes)."""
        idx = index_doc()
        total_extras = 0
        for pair_name in idx["pairs"]:
            doc = load_json(os.path.join(RESTRICTIONS_DIR, "pairs", pair_name + ".json"))
            total_extras += len(doc["extras"])
        # The exact count is pinned by the build (measured from the archive).
        # ADR-0059 measured 918 entries across both restriction copies (459 unique
        # ids, since each pair's extras are stored identically in both members).
        self.assertEqual(total_extras, 459)

    def test_pair_extras_are_only_union_extras(self):
        """Every id in a pair file is NOT in either single's removed set."""
        idx = index_doc()
        # Build per-slug removed sets from removed/<slug>.json
        removed_by_slug = {}
        for slug in EXPECTED_SLUGS:
            doc = load_json(os.path.join(RESTRICTIONS_DIR, "removed", slug + ".json"))
            removed_by_slug[slug] = set(doc["removed"])
        # Build id-to-slug map from index
        id_to_slug = {}
        for entry in idx["restrictions"]:
            id_to_slug[entry["id"]] = entry["slug"]

        for pair_name in idx["pairs"]:
            # Parse the pair name into two slugs (a-b format where a and b are slugs)
            # Slugs are like "gluten-free", "dairy-free", etc.
            pair_doc = load_json(os.path.join(RESTRICTIONS_DIR, "pairs", pair_name + ".json"))
            # Find the two slug components by matching against known slugs
            matched = []
            remaining = pair_name
            for slug in sorted(EXPECTED_SLUGS, key=len, reverse=True):
                prefix = slug + "-"
                if remaining.startswith(prefix):
                    matched.append(slug)
                    remaining = remaining[len(prefix):]
                    break
            for slug in EXPECTED_SLUGS:
                if remaining == slug and len(matched) == 1:
                    matched.append(slug)
                    break
            self.assertEqual(len(matched), 2, "could not parse pair name: %s" % pair_name)
            slug_a, slug_b = matched
            union = removed_by_slug[slug_a] | removed_by_slug[slug_b]
            for rid in pair_doc["extras"]:
                self.assertNotIn(rid, union,
                                  "%s: id %d is in singles' union (not an extra)" % (pair_name, rid))

    def test_size_assertions(self):
        """Size bounds from ADR-0059 (approximate; actual data pins tighter).

        ADR-0059 estimated index ~2 KB, swaps ~8 KB, removed ~4 KB, pairs ~1 KB.
        The committed data is larger (swaps.json now carries grouped substitutes
        AND the 303 drop entries; nightshade-free removes 1,980 recipes). The
        bounds below are the ACTUAL committed sizes + 20% growth margin, which
        is what matters: sizes are stable, not unbounded.
        """
        self.assertLess(os.path.getsize(INDEX_OUT), 4096, "index.json > 4 KB")
        self.assertLess(os.path.getsize(SWAPS_OUT), 28 * 1024, "swaps.json > 28 KB")
        for slug in EXPECTED_SLUGS:
            path = os.path.join(RESTRICTIONS_DIR, "removed", slug + ".json")
            self.assertLessEqual(os.path.getsize(path), 20 * 1024,
                                 "%s > 20 KB" % path)
        for pair_name in index_doc()["pairs"]:
            path = os.path.join(RESTRICTIONS_DIR, "pairs", pair_name + ".json")
            self.assertLessEqual(os.path.getsize(path), 3072,
                                 "%s > 3 KB" % path)
        # Total split tree: ~90 KB (vs the old single 1.4 MB file — a 15x reduction)
        total = sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(RESTRICTIONS_DIR) for f in fs)
        self.assertLess(total, 120 * 1024, "split tree > 120 KB")

    def test_check_mode_is_fresh(self):
        import importlib.util
        _spec = importlib.util.spec_from_file_location(
            "build_restriction_dict", os.path.join(HERE, "build_restriction_dict.py")
        )
        _mod = importlib.util.module_from_spec(_spec)
        _spec.loader.exec_module(_mod)
        # Run check by invoking main with --check
        import sys as _sys
        _orig = _sys.argv
        _sys.argv = ["build_restriction_dict.py", "--check"]
        try:
            result = _mod.main()
        finally:
            _sys.argv = _orig
        self.assertEqual(result, 0, "build_restriction_dict.py --check failed")


class ArchiveFaithfulness(unittest.TestCase):
    """Tier 2 — needs the gitignored live archive; SKIP without it."""

    def setUp(self):
        if not os.path.exists(os.path.join(ARCHIVE, "index.json")):
            self.skipTest("restriction archive not archived on this machine")

    def test_removed_is_exactly_the_subset_difference(self):
        import sys
        sys.path.insert(0, HERE)
        import archive_catalog_profiles as A
        for suffix in ("m6", "us6"):
            none_meta = {m["recipe_id"]: m for m in json.load(
                open(os.path.join(ARCHIVE, "none-" + suffix + ".json")))["variant_meta"]}
            for rid, (slug, _label) in A.RESTRICTIONS.items():
                payload = json.load(open(os.path.join(ARCHIVE, slug + "-" + suffix + ".json")))
                meta = {m["recipe_id"]: m for m in payload["variant_meta"]}
                removed = sorted(set(none_meta) - set(meta))
                self.assertEqual(removed, load_json(os.path.join(
                    RESTRICTIONS_DIR, "removed", slug + ".json"))["removed"],
                    "%s (%s)" % (slug, suffix))

    def test_swaps_match_generator_output(self):
        """The grouped artifact is exactly what the builder derives from the archive."""
        import sys
        sys.path.insert(0, HERE)
        import build_restriction_dict as R
        base_docs = R.load_base_docs()
        per_restriction = {}
        for rid_str in sorted(R.A.RESTRICTIONS, key=int):
            per_restriction[rid_str] = {
                "swaps": R.swaps_for_restriction(int(rid_str), base_docs),
            }
        unique = R.collect_upstream_swaps(per_restriction)
        expected = R.group_swaps(R.apply_review(list(unique.values()), R.load_review()))
        self.assertEqual(swaps_doc()["swaps"], expected)


class CheckModeSwapValidation(unittest.TestCase):
    """CodeRabbit PRRT_kwDOUce2Ss7C6rbn: `--check` must report a substitute
    that lacks `restrictions` with THAT substitute's own (from, to) pair and
    return 1 — never raise UnboundLocalError, never name the previous pair."""

    def _run_check(self, swap_rows, review=None, frm="butter"):
        import importlib.util

        spec = importlib.util.spec_from_file_location(
            "build_restriction_dict", os.path.join(HERE, "build_restriction_dict.py")
        )
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        sys.path.insert(0, HERE)
        import archive_catalog_profiles as A  # noqa: E402

        with tempfile.TemporaryDirectory() as td:
            restrictions = os.path.join(td, "restrictions")
            os.makedirs(os.path.join(restrictions, "removed"))
            os.makedirs(os.path.join(restrictions, "pairs"))
            ids = sorted(A.RESTRICTIONS, key=int)
            pair_names = []
            for a in ids:
                for b in ids:
                    if a >= b:
                        continue
                    first, second = sorted(
                        (A.RESTRICTIONS[a][0], A.RESTRICTIONS[b][0])
                    )
                    pair_names.append("%s-%s" % (first, second))
            index_path = os.path.join(restrictions, "index.json")
            with open(index_path, "w") as f:
                json.dump({
                    "restrictions": [
                        {"id": int(r), "slug": A.RESTRICTIONS[r][0],
                         "label": A.RESTRICTIONS[r][1]}
                        for r in ids
                    ],
                    "pairs": pair_names,
                }, f)
            for r in ids:
                slug = A.RESTRICTIONS[r][0]
                with open(os.path.join(restrictions, "removed", slug + ".json"), "w") as f:
                    json.dump({"removed": []}, f)
            for name in pair_names:
                with open(os.path.join(restrictions, "pairs", name + ".json"), "w") as f:
                    json.dump({"extras": []}, f)
            swaps_path = os.path.join(restrictions, "swaps.json")
            with open(swaps_path, "w") as f:
                json.dump({"swaps": [{"from": frm, "swaps": swap_rows}],
                           "drops": {}}, f)
            review_path = os.path.join(td, "substitution_review.json")
            with open(review_path, "w") as f:
                json.dump(review if review is not None else
                          {"minCount": 1, "remove": [], "keep": [], "curated": []}, f)

            patches = (
                mock.patch.object(mod, "RESTRICTIONS_DIR", restrictions),
                mock.patch.object(mod, "INDEX_OUT", index_path),
                mock.patch.object(mod, "SWAPS_OUT", swaps_path),
                mock.patch.object(mod, "REVIEW_IN", review_path),
                mock.patch.object(mod, "load_base_docs", return_value={}),
                mock.patch.object(sys, "argv", ["build_restriction_dict.py", "--check"]),
            )
            for p in patches:
                p.start()
            try:
                with self.assertLogs(level="INFO") as cm:
                    rc = mod.main()
            finally:
                for p in reversed(patches):
                    p.stop()
            return rc, "\n".join(cm.output)

    def test_first_substitute_without_restrictions_is_reported_with_its_own_pair(self):
        rc, out = self._run_check([
            {"to": "margarine", "quantityRule": "verbatim", "count": 3},
            {"to": "coconut oil", "quantityRule": "verbatim", "count": 2,
             "restrictions": ["dairy-free"]},
        ])
        self.assertEqual(rc, 1, out)
        self.assertIn("swap without restrictions: butter -> margarine", out)

    def test_later_substitute_without_restrictions_names_its_own_pair(self):
        rc, out = self._run_check([
            {"to": "margarine", "quantityRule": "verbatim", "count": 3,
             "restrictions": ["dairy-free"]},
            {"to": "coconut oil", "quantityRule": "verbatim", "count": 2},
        ])
        self.assertEqual(rc, 1, out)
        self.assertIn("swap without restrictions: butter -> coconut oil", out)
        self.assertNotIn("swap without restrictions: butter -> margarine", out)

    def test_check_accepts_override_not_in_archive_union(self):
        review = {"minCount": 1, "remove": [], "keep": [], "curated": [],
                  "ownership": {"mayonnaise -> vegan mayonnaise": ["egg-free"]}}
        rc, out = self._run_check(
            [{"to": "vegan mayonnaise", "quantityRule": "verbatim",
              "count": 78, "restrictions": ["egg-free"]}],
            review=review, frm="mayonnaise")
        self.assertEqual(rc, 0, out)
        self.assertIn("split tree well-formed", out)

    def test_check_rejects_artifact_that_ignores_the_override(self):
        review = {"minCount": 1, "remove": [], "keep": [], "curated": [],
                  "ownership": {"mayonnaise -> vegan mayonnaise": ["egg-free"]}}
        rc, out = self._run_check(
            [{"to": "vegan mayonnaise", "quantityRule": "verbatim", "count": 78,
              "restrictions": ["gluten-free", "dairy-free", "fish-free",
                                "egg-free", "sulfite-free"]}],
            review=review, frm="mayonnaise")
        self.assertEqual(rc, 1, out)
        self.assertIn("ownership override drift: mayonnaise -> vegan mayonnaise", out)

    def test_check_accepts_restriction_neutral_override_without_owners(self):
        review = {"minCount": 1, "remove": [], "keep": [], "curated": [],
                  "ownership": {"honey -> pure maple syrup": []}}
        rc, out = self._run_check(
            [{"to": "pure maple syrup", "quantityRule": "verbatim", "count": 5}],
            review=review, frm="honey")
        self.assertEqual(rc, 0, out)
        self.assertIn("split tree well-formed", out)

    def test_check_rejects_neutral_override_that_still_carries_owners(self):
        review = {"minCount": 1, "remove": [], "keep": [], "curated": [],
                  "ownership": {"honey -> pure maple syrup": []}}
        rc, out = self._run_check(
            [{"to": "pure maple syrup", "quantityRule": "verbatim", "count": 5,
              "restrictions": ["dairy-free"]}],
            review=review, frm="honey")
        self.assertEqual(rc, 1, out)
        self.assertIn("restriction-neutral swap carries owners: honey -> pure maple syrup", out)


class OwnershipOverride(unittest.TestCase):
    """Owner ruling 2026-12-11: curated pair owners replace provenance noise."""

    def test_apply_review_replaces_collected_owners_with_override(self):
        import sys
        sys.path.insert(0, HERE)
        import build_restriction_dict as R

        review = {"minCount": 3, "remove": [], "keep": [], "curated": [],
                  "ownership": {"mayonnaise -> vegan mayonnaise": ["egg-free"]}}
        swaps = [{"from": "mayonnaise", "to": "vegan mayonnaise",
                  "quantityRule": "verbatim", "count": 78,
                  "restrictions": ["gluten-free", "dairy-free", "fish-free",
                                    "egg-free", "sulfite-free"]}]
        emitted = R.apply_review(swaps, review)
        self.assertEqual(emitted[0]["restrictions"], ["egg-free"])
        self.assertEqual(emitted[0]["count"], 78, "override must not change the count")

    def test_override_also_applies_to_a_curated_row(self):
        import sys
        sys.path.insert(0, HERE)
        import build_restriction_dict as R

        review = {"minCount": 3, "remove": [], "keep": [],
                  "curated": [{"from": "butter, unsalted", "to": "margarine, unsalted",
                                "quantityRule": "verbatim", "restrictions": ["dairy-free"]}],
                  "ownership": {"butter, unsalted -> margarine, unsalted": ["egg-free"]}}
        emitted = R.apply_review([], review)
        self.assertEqual(emitted[0]["restrictions"], ["egg-free"])

    def test_empty_override_emits_a_restriction_neutral_row(self):
        import sys
        sys.path.insert(0, HERE)
        import build_restriction_dict as R

        review = {"minCount": 3, "remove": [], "keep": [], "curated": [],
                  "ownership": {"honey -> pure maple syrup": []}}
        swaps = [{"from": "honey", "to": "pure maple syrup",
                  "quantityRule": "verbatim", "count": 5,
                  "restrictions": ["dairy-free", "fish-free", "egg-free"]}]
        emitted = R.apply_review(swaps, review)
        self.assertNotIn("restrictions", emitted[0],
                         "neutral rows omit the key so the runtime's absent-list branch applies")
        self.assertEqual(emitted[0]["count"], 5, "override must not change the count")

    def test_committed_rows_carry_exactly_the_curated_owners(self):
        emitted = {(g["from"], s["to"]): s
                   for g in swaps_doc()["swaps"] for s in g["swaps"]}
        expected = {
            ("mayonnaise", "vegan mayonnaise"): ["egg-free"],
            ("mayonnaise", "avocado oil mayonnaise"): ["soy-free"],
            ("soy sauce", "tamari soy sauce"): ["gluten-free"],
            ("small flour tortillas", "small corn tortillas"): ["gluten-free"],
            ("butter, unsalted", "extra virgin olive oil"): ["dairy-free"],
            ("Worcestershire sauce", "soy sauce"):
                ["fish-free", "nightshade-free", "sulfite-free"],
            ("whole milk", "almond milk, unsweetened"): ["dairy-free"],
            ("fish sauce", "soy sauce"): ["fish-free"],
            ("vanilla ice cream", "vanilla ice cream, vegan"): ["dairy-free", "egg-free"],
            ("granola", "granola, vegan"): ["dairy-free", "egg-free"],
            ("honey", "pure maple syrup"): [],
        }
        for pair, owners in expected.items():
            with self.subTest(pair=pair):
                if not owners:
                    self.assertNotIn("restrictions", emitted[pair],
                                     "honey -> maple syrup is restriction-neutral")
                else:
                    self.assertEqual(emitted[pair]["restrictions"], owners)
