#!/usr/bin/env python3
"""Build the split restriction artifacts the runtime consumes ON DEMAND.

ADR-0059 split the old single `restriction_dict.json` (1,386,316 B, 96% redundant)
into a tree keyed by query-time need. The 131,920 `pairRemoved` entries carry
only 918 informative extras beyond the singles' union; the split tree ships those
918 exactly, partitioned by pair, plus swaps (~8 KB) + removed lists (~44 KB).

This script reads the SAME archive data as the old emission (the single-restriction
caches under docs-metric/<slug>/ and the archive payloads) and emits the SPLIT TREE:

    public/data/restrictions/index.json     ~2 KB   12 entries + pair file list
    public/data/restrictions/swaps.json     ~8 KB   grouped from->[swaps] + drops (ADR-0108)
    public/data/restrictions/removed/<slug>.json  ~4 KB x12   removed ids
    public/data/restrictions/pairs/<a>-<b>.json   ~1 KB x66   composition extras

Cold start fires ZERO network requests: index.json ships in the bundle (or is
read from the lib's RESTRICTIONS constant). Swaps/removed/pairs load only when
a chip activates.

    python3 scripts/build_restriction_dict.py            # build
    python3 scripts/build_restriction_dict.py --check    # verify committed tree

Shared join helpers live in build_restriction_sets.py (stdlib; runs inside
the test:data gate where uv deps are not assumed).
"""

import argparse
import json
import logging
import os
import sys
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DATA = os.path.join(ROOT, "public", "data")
RESTRICTIONS_DIR = os.path.join(DATA, "restrictions")
INDEX_OUT = os.path.join(RESTRICTIONS_DIR, "index.json")
SWAPS_OUT = os.path.join(RESTRICTIONS_DIR, "swaps.json")
# ADR-0108: the reviewed input for the swap threshold, removals, keep-exceptions
# and curated additions. Never hand-edit swaps.json.
REVIEW_IN = os.path.join(HERE, "substitution_review.json")

# The ADR-0057 archive built by `archive_catalog_profiles.py --restrictions`.
MEDIA = os.path.join(os.path.dirname(ROOT), "mealime-media")
ARCHIVE = os.path.join(MEDIA, "raw_profiles", "restrictions")
PAYLOAD_SUFFIX = "m6"
DOC_CACHE = os.path.join(ARCHIVE, "docs-metric")

# Shared helpers (stdlib).
sys.path.insert(0, HERE)
import build_restriction_sets as B  # noqa: E402  (doc cache, RESTRICTIONS, event extraction)
import archive_catalog_profiles as A  # noqa: E402  (RESTRICTIONS)

logging.basicConfig(level=logging.INFO, format="%(message)s")
log = logging.info

_payload_rids_cache: dict = {}


def payload_rids(label):
    """The recipe_id set of an archived restriction payload (cached)."""
    if label in _payload_rids_cache:
        return _payload_rids_cache[label]
    path = os.path.join(ARCHIVE, label + ".json")
    with open(path) as f:
        builder = json.load(f)
    rids = frozenset(m["recipe_id"] for m in builder["variant_meta"])
    _payload_rids_cache[label] = rids
    return rids


def uuid_map(payload):
    return {m["recipe_id"]: m["published_recipe_uuid"] for m in payload["variant_meta"]}


def ownership_overrides(review):
    """ADR-0108 curated owner lists, keyed by (from, to).

    Provenance is the default, but upstream sometimes replaced an ingredient
    alongside something else in a variant, so a low-count sighting can be
    noise. `ownership` lets the reviewed input state the exact owner slugs for
    such a pair; unlike the archive union it is authoritative, not inferred.
    An EMPTY list is restriction-neutral: it drops the `restrictions` key
    from the emitted row so the runtime's absent-list branch keeps the row
    usable under every active chip (honey -> maple syrup excludes bee product,
    which no runtime restriction covers).
    """
    raw = review.get("ownership", {})
    if not isinstance(raw, dict):
        raise ValueError("substitution_review.json: ownership must be an object")
    overrides = {}
    for key, owners in raw.items():
        if (not isinstance(key, str) or key.count(" -> ") != 1
                or not all(part.strip() for part in key.split(" -> "))):
            raise ValueError("substitution_review.json: ownership keys must be '<from> -> <to>'")
        if (not isinstance(owners, list)
                or any(not isinstance(slug, str) or not slug for slug in owners)
                or len(set(owners)) != len(owners)):
            raise ValueError(
                "substitution_review.json: ownership values must be slug lists "
                "(empty = restriction-neutral)")
        frm, to = key.split(" -> ")
        overrides[(frm, to)] = list(owners)
    return overrides


def load_review():
    """ADR-0108 reviewed substitutions input (threshold, drops, keeps, curated)."""
    with open(REVIEW_IN) as f:
        review = json.load(f)
    ownership_overrides(review)
    if not isinstance(review.get("minCount"), int) or review["minCount"] < 1:
        raise ValueError("substitution_review.json: minCount must be a positive int")
    for field in ("remove", "keep"):
        pairs = review.get(field)
        if not isinstance(pairs, list) or any(
            not isinstance(p, list) or len(p) != 2 or not all(isinstance(x, str) for x in p)
            for p in pairs
        ):
            raise ValueError("substitution_review.json: %s must be a list of [from, to]" % field)
    curated = review.get("curated")
    if not isinstance(curated, list) or any(
        not isinstance(c, dict)
        or not all(isinstance(c.get(k), str) and c.get(k) for k in ("from", "to", "quantityRule"))
        or not isinstance(c.get("restrictions"), list)
        or not c["restrictions"]
        or not all(isinstance(s, str) and s for s in c["restrictions"])
        for c in curated
    ):
        raise ValueError("substitution_review.json: curated must name from/to/quantityRule/restrictions")
    return review


def collect_upstream_swaps(per_restriction):
    """Dedupe pairings across restrictions, recording EVERY owner (ADR-0108).

    `swaps_for_restriction` reads ONE restriction's own archived docs, so the
    slug it was called with is the pairing's provenance — never a guess from
    the substitute's name. A pairing seen under several restrictions is owned
    by ALL of them. `count` keeps its old meaning: the highest count seen for
    the pairing (the first encoding wins a tie, as before). Slug order follows
    the numeric archive id loop, so the emitted list is deterministic.
    """
    unique = {}
    for rid_str in sorted(per_restriction, key=int):
        slug = A.RESTRICTIONS[int(rid_str)][0]
        for s in per_restriction[rid_str]["swaps"]:
            key = (s["from"], s["to"])
            previous = unique.get(key)
            if previous is None:
                unique[key] = {**s, "restrictions": [slug]}
                continue
            if s["count"] > previous["count"]:
                previous["count"] = s["count"]
                previous["quantityRule"] = s["quantityRule"]
            if slug not in previous["restrictions"]:
                previous["restrictions"].append(slug)
    return unique


def apply_review(swaps, review):
    """Filter/repair upstream pairings with the reviewed source (ADR-0108).

    A pairing is emitted at count >= minCount or when reviewed as a keep. A
    removal wins over a keep whatever the count. Curated entries are appended
    with count 0, so they sort after every upstream pairing. The owner list
    collected above is preserved verbatim unless the reviewed input has an
    explicit `ownership` override for that pair (provenance noise).
    """
    removed = {tuple(p) for p in review["remove"]}
    kept = {tuple(p) for p in review["keep"]}
    kept_swaps = [
        s for s in swaps
        if (s["from"], s["to"]) not in removed
        and (s["count"] >= review["minCount"] or (s["from"], s["to"]) in kept)
    ]
    curated = [
        {"from": c["from"], "to": c["to"], "quantityRule": c["quantityRule"],
         "count": 0, "curated": True, "restrictions": list(c["restrictions"])}
        for c in review["curated"]
    ]
    kept_swaps.extend(curated)
    overrides = ownership_overrides(review)
    for s in kept_swaps:
        override = overrides.get((s["from"], s["to"]))
        if override is not None:
            if override:
                s["restrictions"] = list(override)
            else:
                # Absent list is the runtime's restriction-neutral case
                # (`substituteUsable` returns true for any active chip).
                s.pop("restrictions", None)
    return kept_swaps


def group_swaps(swaps):
    """One entry per `from`, substitutes by count desc with curated entries last.

    Every row carries `restrictions`: the slugs whose archived data produced
    the pairing (curated rows carry the slugs from substitution_review.json).
    The runtime offers a row only under one of those slugs (ADR-0108).
    """
    groups = {}
    for s in sorted(swaps, key=lambda s: (bool(s.get("curated")), -s["count"], s["from"], s["to"])):
        row = {k: v for k, v in s.items() if k != "from"}
        groups.setdefault(s["from"], []).append(row)
    return [
        {"from": name, "swaps": rows}
        for name, rows in sorted(groups.items(), key=lambda kv: (-kv[1][0]["count"], kv[0]))
    ]


def load_base_docs():
    docs = {}
    for path in B.doc_paths():
        with open(path) as f:
            doc = json.load(f)
        docs[doc["recipe_id"]] = doc
    return docs


def drops_for_restriction(rid, base_docs):
    """Ingredients dropped (no swap) in KEPT recipes under this restriction.

    Returns a list of {from, count} entries. `from` is the BASE CATALOG doc's
    exact spelling (catalog nameKey preserves punctuation; the folded
    name_key must NOT be used — see Bug A). A from-ingredient that swaps in
    SOME recipes and drops in others gets BOTH representations (count each
    kind); this list only carries the drops.

    ADR-0106: these drops are emitted for ARCHIVAL and test:data golden
    purposes ONLY — the runtime ignores dictionary drops (the per-recipe
    events map is the sole drop truth). Do not read emission as consumption.
    """
    slug = A.RESTRICTIONS[rid][0]
    none_r = payload_rids("none-%s" % PAYLOAD_SUFFIX)
    single_r = payload_rids("%s-%s" % (slug, PAYLOAD_SUFFIX))
    removed_ids = none_r - single_r

    with open(os.path.join(ARCHIVE, "%s-%s.json" % (slug, PAYLOAD_SUFFIX))) as f:
        payload = json.load(f)
    uuids = uuid_map(payload)

    drop_counter = Counter()
    for rid_in_payload in sorted(uuids):
        if rid_in_payload in removed_ids:
            continue
        if rid_in_payload not in base_docs:
            continue
        uuid = uuids[rid_in_payload]
        if not os.path.exists(os.path.join(DOC_CACHE, slug, uuid + ".json")):
            continue
        with open(os.path.join(DOC_CACHE, slug, uuid + ".json")) as f:
            rdoc = json.load(f)
        base_doc = base_docs[rid_in_payload]
        events = B.events_for_doc(base_doc, rdoc)
        for e in events:
            if e["kind"] != "removed":
                continue
            drop_counter[e["from"]] += 1

    drops = [
        {"from": f, "count": c}
        for f, c in sorted(drop_counter.items(), key=lambda kv: (-kv[1], kv[0]))
    ]
    return drops


def swaps_for_restriction(rid, base_docs):
    """Extract all swap events from one restriction's restricted docs.

    Returns a list of {from, to, quantityRule, count} sorted by count desc.
    `from` and `to` use the BASE CATALOG doc's exact spelling (catalog
    nameKey preserves punctuation; the Python name_key FOLDS it, which would
    never match the runtime's nameKey — Bug A).
    """
    slug = A.RESTRICTIONS[rid][0]
    none_r = payload_rids("none-%s" % PAYLOAD_SUFFIX)
    single_r = payload_rids("%s-%s" % (slug, PAYLOAD_SUFFIX))
    removed_ids = none_r - single_r

    with open(os.path.join(ARCHIVE, "%s-%s.json" % (slug, PAYLOAD_SUFFIX))) as f:
        payload = json.load(f)
    uuids = uuid_map(payload)

    from collections import defaultdict as _dd
    rule_counter = _dd(Counter)  # (from, to) -> Counter(quantityRule -> n)

    for rid_in_payload in sorted(uuids):
        if rid_in_payload in removed_ids:
            continue
        if rid_in_payload not in base_docs:
            continue
        uuid = uuids[rid_in_payload]
        if not os.path.exists(os.path.join(DOC_CACHE, slug, uuid + ".json")):
            continue
        with open(os.path.join(DOC_CACHE, slug, uuid + ".json")) as f:
            rdoc = json.load(f)
        base_doc = base_docs[rid_in_payload]
        events = B.events_for_doc(base_doc, rdoc)
        for e in events:
            if e["kind"] != "swap":
                continue
            F, T = e["from"], e["to"]
            qb = e.get("qty_base") or ""
            qn = e.get("qty_new") or ""
            rule = B.QUANTITY_RULES.get(B.qty_relation(qb, qn), "unparseable")
            rule_counter[(F, T)][rule] += 1

    swaps = []
    for (F, T), rc in rule_counter.items():
        rule_counts = rc
        dominant = rule_counts.most_common(1)[0][0]
        swaps.append({
            "from": F,
            "to": T,
            "quantityRule": dominant,
            "count": sum(rule_counts.values()),
        })
    swaps.sort(key=lambda s: (-s["count"], s["from"], s["to"]))
    return swaps


def pair_extra_removals(a, b):
    """Extra removals for a two-restriction pair (removed by pair, by neither single)."""
    none_r = payload_rids("none-%s" % PAYLOAD_SUFFIX)
    a_r = payload_rids("%s-%s" % (A.RESTRICTIONS[a][0], PAYLOAD_SUFFIX))
    b_r = payload_rids("%s-%s" % (A.RESTRICTIONS[b][0], PAYLOAD_SUFFIX))
    lo, hi = min(a, b), max(a, b)
    pair_label = "combos/%d-%d-%s" % (lo, hi, PAYLOAD_SUFFIX)
    pair_r = payload_rids(pair_label)
    union = a_r | b_r
    # Extra = recipes in pair's removal set that are NOT in either single's removal set
    pair_removed = none_r - pair_r
    union_removed = none_r - union
    extras = pair_removed - union_removed
    return sorted(extras)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="verify the committed split tree is well-formed")
    args = ap.parse_args()

    base_docs = load_base_docs()

    if args.check:
        problems = []
        try:
            review = load_review()
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            log("STALE: substitution_review.json: %s" % exc)
            return 1
        removed = {tuple(p) for p in review["remove"]}
        kept = {tuple(p) for p in review["keep"]}
        curated = {
            (c["from"], c["to"]): c for c in review["curated"]
        }
        ownership = ownership_overrides(review)
        known_slugs = {A.RESTRICTIONS[int(rid)][0] for rid in A.RESTRICTIONS}

        # index.json
        if not os.path.exists(INDEX_OUT):
            problems.append("index.json is missing")
        else:
            with open(INDEX_OUT) as f:
                idx = json.load(f)
            if not isinstance(idx.get("restrictions"), list) or len(idx["restrictions"]) != 12:
                problems.append("index.json: expected 12 restrictions")
            if not isinstance(idx.get("pairs"), list):
                problems.append("index.json: missing pairs list")
            for entry in idx.get("restrictions", []):
                for k in ("id", "slug", "label"):
                    if k not in entry:
                        problems.append("index.json: entry missing %s" % k)

        # swaps.json
        if not os.path.exists(SWAPS_OUT):
            problems.append("swaps.json is missing")
        else:
            with open(SWAPS_OUT) as f:
                swaps = json.load(f)
            if not isinstance(swaps.get("swaps"), list):
                problems.append("swaps.json: missing swaps list")
            if not isinstance(swaps.get("drops"), dict) or not all(
                isinstance(rows, list) for rows in swaps.get("drops", {}).values()
            ):
                problems.append("swaps.json: drops must map restriction id to a list")
            seen = set()
            for group in swaps.get("swaps", []):
                for k in ("from", "swaps"):
                    if k not in group:
                        problems.append("swaps.json: group missing %s" % k)
                if not isinstance(group.get("swaps"), list) or not group["swaps"]:
                    problems.append("swaps.json: %s has no substitutes" % group.get("from"))
                    continue
                previous = None
                saw_curated = False
                for s in group["swaps"]:
                    key = (group["from"], s.get("to"))
                    override = ownership.get(key)
                    owners = s.get("restrictions")
                    # A neutral override is emitted WITHOUT the key; compare
                    # that shape against [] instead of against None.
                    actual_owners = [] if (override == [] and owners is None) else owners
                    if override is not None:
                        # A curated owner list replaces the archive union; the
                        # reviewed input, not provenance, is authoritative here.
                        if actual_owners != override:
                            problems.append(
                                "swaps.json: ownership override drift: %s -> %s" % key)
                    for k in ("to", "quantityRule", "count"):
                        if k not in s:
                            problems.append("swaps.json: swap missing %s" % k)
                    if override == []:
                        if owners is not None:
                            problems.append(
                                "swaps.json: restriction-neutral swap carries owners: %s -> %s" % key)
                    elif not isinstance(owners, list) or not owners:
                        problems.append("swaps.json: swap without restrictions: %s -> %s" % key)
                    elif (any(slug not in known_slugs for slug in owners)
                          or len(set(owners)) != len(owners)):
                        problems.append("swaps.json: bad restrictions: %s -> %s" % key)
                    if "from" in s:
                        problems.append("swaps.json: grouped swap repeats from")
                    if key in seen:
                        problems.append("swaps.json: duplicate swap %s -> %s" % key)
                    seen.add(key)
                    if key in removed:
                        problems.append("swaps.json: reviewed removal survived: %s -> %s" % key)
                    if s.get("curated"):
                        saw_curated = True
                        c = curated.get(key)
                        if not c:
                            problems.append("swaps.json: unapproved curated swap %s -> %s" % key)
                        elif (s.get("quantityRule") != c["quantityRule"]
                              or actual_owners != (override if override is not None
                                                   else c["restrictions"])
                              or s.get("count") != 0):
                            problems.append("swaps.json: curated fields drift: %s -> %s" % key)
                    else:
                        if saw_curated:
                            problems.append("swaps.json: upstream swap after curated for %s" % group["from"])
                        if s.get("count", 0) < review["minCount"] and key not in kept:
                            problems.append("swaps.json: below-threshold swap without keep: %s -> %s" % key)
                        if previous is not None and s.get("count", 0) > previous:
                            problems.append("swaps.json: swaps not count-desc for %s" % group["from"])
                        previous = s.get("count", 0)
            for key in curated:
                if key not in seen:
                    problems.append("swaps.json: reviewed curated swap missing: %s -> %s" % key)
            for key in ownership:
                if key not in seen:
                    problems.append("swaps.json: reviewed ownership override missing: %s -> %s" % key)

        # removed/<slug>.json x12
        for rid_str in sorted(A.RESTRICTIONS, key=int):
            slug = A.RESTRICTIONS[int(rid_str)][0]
            path = os.path.join(RESTRICTIONS_DIR, "removed", slug + ".json")
            if not os.path.exists(path):
                problems.append("missing %s" % path)
                continue
            with open(path) as f:
                doc = json.load(f)
            if not isinstance(doc.get("removed"), list):
                problems.append("%s: missing removed list" % path)

        # pairs/<a>-<b>.json x66
        for a in sorted(A.RESTRICTIONS):
            for b in sorted(A.RESTRICTIONS):
                if a >= b:
                    continue
                slug_a = A.RESTRICTIONS[a][0]
                slug_b = A.RESTRICTIONS[b][0]
                first, second = sorted((slug_a, slug_b))
                path = os.path.join(RESTRICTIONS_DIR, "pairs", "%s-%s.json" % (first, second))
                if not os.path.exists(path):
                    problems.append("missing %s" % path)
                    continue
                with open(path) as f:
                    doc = json.load(f)
                if not isinstance(doc.get("extras"), list):
                    problems.append("%s: missing extras list" % path)

        if problems:
            for p in problems:
                log("STALE: %s" % p)
            return 1
        log("split tree well-formed")
        return 0

    # --- Build the split tree ---
    os.makedirs(RESTRICTIONS_DIR, exist_ok=True)
    os.makedirs(os.path.join(RESTRICTIONS_DIR, "removed"), exist_ok=True)
    os.makedirs(os.path.join(RESTRICTIONS_DIR, "pairs"), exist_ok=True)

    # Per-restriction data first (used by all split files).
    per_restriction = {}
    total_swaps = 0
    total_drops = 0
    for rid_str in sorted(A.RESTRICTIONS, key=int):
        rid = int(rid_str)
        slug = A.RESTRICTIONS[rid][0]
        swaps = swaps_for_restriction(rid, base_docs)
        none_r = payload_rids("none-%s" % PAYLOAD_SUFFIX)
        single_r = payload_rids("%s-%s" % (slug, PAYLOAD_SUFFIX))
        removed = sorted(none_r - single_r)
        drops = drops_for_restriction(rid, base_docs)
        per_restriction[rid_str] = {
            "removed": removed,
            "swaps": swaps,
            "drops": drops,
        }
        total_swaps += len(swaps)
        total_drops += len(drops)
        log("%s: removed=%d swaps=%d drops=%d" % (slug, len(removed), len(swaps), len(drops)))

    # 1. index.json: 12 entries + pair file list
    restrictions_meta = []
    for rid_str in sorted(A.RESTRICTIONS, key=int):
        rid = int(rid_str)
        slug, label = A.RESTRICTIONS[rid]
        restrictions_meta.append({"id": rid, "slug": slug, "label": label})
    pair_file_list = []  # slugs like "gluten-free-dairy-free"
    for a in sorted(A.RESTRICTIONS):
        for b in sorted(A.RESTRICTIONS):
            if a >= b:
                continue
            slug_a = A.RESTRICTIONS[a][0]
            slug_b = A.RESTRICTIONS[b][0]
            pair_file_list.append("%s-%s" % (slug_a, slug_b))
    index_doc = {"restrictions": restrictions_meta, "pairs": pair_file_list}
    with open(INDEX_OUT, "w") as f:
        json.dump(index_doc, f, indent=1)
        f.write("\n")
    log("wrote %s (%d restrictions, %d pairs)" % (INDEX_OUT, len(restrictions_meta), len(pair_file_list)))

    # 2. swaps.json: per-restriction swaps (dedup across restrictions) + drops
    # PER RESTRICTION (attribution documents upstream per restriction). Since
    # ADR-0106 the runtime applies the SWAPS but IGNORES these drops entirely:
    # the emitted union is archival/golden data, not a display rule (only the
    # per-recipe events/<slug>.json entry may hide a line). Keeping the
    # per-restriction split preserves the historical measurement.
    unique_swaps = collect_upstream_swaps(per_restriction)
    reviewed_swaps = apply_review(list(unique_swaps.values()), load_review())
    all_swaps = group_swaps(reviewed_swaps)
    drops_by_restriction = {}
    for rid_str in sorted(A.RESTRICTIONS, key=int):
        drops_by_restriction[rid_str] = sorted(
            per_restriction[rid_str]["drops"], key=lambda d: (-d["count"], d["from"]))
    swaps_doc = {"swaps": all_swaps, "drops": drops_by_restriction}
    with open(SWAPS_OUT, "w") as f:
        json.dump(swaps_doc, f, indent=1)
        f.write("\n")
    log("wrote %s (%d ingredients, %d substitutes, drops across %d restrictions)"
        % (SWAPS_OUT, len(all_swaps),
           sum(len(g["swaps"]) for g in all_swaps), len(drops_by_restriction)))

    # 2b. events/<slug>.json — the PER-RECIPE upstream truth (owner-approved
    # option C+ design, 2026-10-08): the analysis proved upstream's swaps/drops
    # are per-recipe decisions, not global ingredient rules (drop-vs-swap
    # conflicts: 912 events across 12 restrictions; a global dictionary
    # mis-fires 525+ times under GF alone). The whole map is 116 KB raw /
    # 11 KB gzipped — smaller than the dictionary + exceptions it replaces and
    # EXACT. Structure: {<slug>: {"<recipe_id>": {"s": [[from, to]…], "d": [from…]}}}.
    events_dir = os.path.join(RESTRICTIONS_DIR, "events")
    os.makedirs(events_dir, exist_ok=True)
    total_ev = 0
    for rid_str in sorted(A.RESTRICTIONS, key=int):
        slug = A.RESTRICTIONS[int(rid_str)][0]
        payload = json.load(open(os.path.join(ARCHIVE, "%s-%s.json" % (slug, PAYLOAD_SUFFIX))))
        uuids = {m["recipe_id"]: m["published_recipe_uuid"] for m in payload["variant_meta"]}
        none_p = json.load(open(os.path.join(ARCHIVE, "none-%s.json" % PAYLOAD_SUFFIX)))
        none_ids = {m["recipe_id"] for m in none_p["variant_meta"]}
        removed = none_ids - set(uuids)
        per_doc = {}
        for r in sorted(uuids):
            if r in removed or r not in base_docs:
                continue
            rp = os.path.join(DOC_CACHE, slug, uuids[r] + ".json")
            if not os.path.exists(rp):
                continue
            evs = B.events_for_doc(base_docs[r], json.load(open(rp)))
            doc_events = {"s": [[e["from"], e["to"], e["qty_new"]] for e in evs if e["kind"] == "swap"],
                          "d": [e["from"] for e in evs if e["kind"] == "removed"],
                          "q": [[e["from"], e["qty_new"]] for e in evs if e["kind"] == "requant"],
                          "a": [[e["to"], e["qty_new"]] for e in evs if e["kind"] == "added"]}
            if doc_events["s"] or doc_events["d"] or doc_events["q"] or doc_events["a"]:
                per_doc[str(r)] = doc_events
                total_ev += len(doc_events["s"]) + len(doc_events["d"])
        with open(os.path.join(events_dir, slug + ".json"), "w") as f:
            json.dump(per_doc, f, separators=(",", ":"))
            f.write("\n")
        log("wrote events/%s.json (%d docs, %d events)" % (slug, len(per_doc), total_ev))
    log("TOTAL upstream per-recipe events: %d" % total_ev)

    # 3. removed/<slug>.json: per-restriction removed ids
    for rid_str in sorted(A.RESTRICTIONS, key=int):
        slug = A.RESTRICTIONS[int(rid_str)][0]
        removed_doc = {"removed": per_restriction[rid_str]["removed"]}
        with open(os.path.join(RESTRICTIONS_DIR, "removed", slug + ".json"), "w") as f:
            json.dump(removed_doc, f, indent=1)
            f.write("\n")
        log("wrote removed/%s.json (%d removed)" % (slug, len(per_restriction[rid_str]["removed"])))

    # 4. pairs/<a>-<b>.json: ONLY composition extras (extras beyond singles' union)
    # The filename uses the RUNTIME's canonical order (slug string comparison —
    # `restrictions.ts`'s pairKey). The numeric-id order used to mismatch 25 of
    # 66 files, so ensurePair 404'd silently into the empty-extras degrade.
    total_extras = 0
    for a in sorted(A.RESTRICTIONS):
        for b in sorted(A.RESTRICTIONS):
            if a >= b:
                continue
            slug_a = A.RESTRICTIONS[a][0]
            slug_b = A.RESTRICTIONS[b][0]
            first, second = sorted((slug_a, slug_b))
            extras = pair_extra_removals(a, b)
            pair_file = os.path.join(RESTRICTIONS_DIR, "pairs", "%s-%s.json" % (first, second))
            with open(pair_file, "w") as f:
                json.dump({"extras": extras}, f, indent=1)
                f.write("\n")
            total_extras += len(extras)
            log("wrote pairs/%s-%s.json (%d extras)" % (first, second, len(extras)))
    log("TOTAL pair extras across 66 pairs: %d" % total_extras)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
