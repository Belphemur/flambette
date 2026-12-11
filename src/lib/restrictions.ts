/**
 * Dietary restrictions: the runtime half of the restriction pipeline — ADR-0059.
 *
 * The runtime consumes a SPLIT TREE under `public/data/restrictions/`:
 *
 *   * index.json       ~2 KB   the 12 entries {id, slug, label} + the pair file list — loaded ALWAYS
 *   * swaps.json       ~8 KB   the from→to entries with quantityRule + the drops lists — loaded when ANY restriction is active
 *   * removed/<slug>.json ~4 KB ×12  one restriction's removed recipe ids — loaded when THAT chip activates
 *   * pairs/<a>-<b>.json  ~1 KB ×66  ONLY the composition extras (the 918 ids partitioned by pair) — loaded when THAT PAIR is active
 *
 * The ladder: `loadIndex`, `ensureSwaps`, `ensureRemoved(slug)`, `ensurePair(a, b)` —
 * each cached, retryable, injectable fetch (the tests inject fakes).
 * `isRemovedByRestriction` consults the loaded union (from removed/*) + pair extras
 * (from pairs/*); the swaps dictionary is consulted only when loaded (pre-load
 * behaviour: identity — no restriction is "active-looking" until its data
 * arrives).
 *
 * ADR-0106: the dictionary fallback is SWAPS-ONLY. The `drops` lists still
 * ship in swaps.json (archival + test:data goldens — they document upstream's
 * union), but the runtime NEVER consults them: a recipe without a per-recipe
 * events entry keeps ALL its base lines. Only the per-recipe `events/<slug>.json`
 * entry hides a line — upstream's own exact rework, which always wins.
 *
 * Pure lib: no Vue, no Pinia, no fetch at module scope. The async pieces
 * (loadIndex, ensureSwaps, ensureRemoved, ensurePair) take the fetch + base URL
 * as parameters so bun-test can exercise them without an environment.
 *
 * THE KEY/DISPLAY SPLIT (the load-bearing rule of this module):
 * the swap is DISPLAY truth only (ADR-0106: the ONLY dictionary display rule —
 * dictionary drops never hide a line). Every persisted or derived key —
 * grocery line keys, checked-state keys, cleared-ingredient keys — stays
 * keyed by the BASE doc's nameKey, so toggling a restriction can never orphan
 * or uncheck a saved item. Concretely: `restrictedDocView` applies swaps to `line_items` in
 * place (display names change, quantities stay verbatim, ids stay base), while
 * `groceryDisplayLines` builds the grocery's display rows so a row's (name,
 * quantity) pair ALWAYS co-occurs in one authoritative doc (the base doc,
 * possibly with a swap on the name) — never a cross-pair of base quantity under
 * a substitute name.
 *
 * WHY SWAPS ARE NAME-BASED: upstream's rework can REORDER lines within a doc,
 * so pairing by position alone once displayed `6 cloves gluten-free fettuccine
 * pasta` — a pair in NEITHER doc. A swap table keys on the ingredient NAME:
 * the substitute is the display, the base nameKey is the key, and the pairing
 * is trivial (it CAN'T go wrong because the substitute name is NEVER checked
 * state).
 *
 * DROPS ARE NOT SUCH A PATTERN (ADR-0106): each dictionary drop is ONE
 * recipe's per-recipe decision exported as a global rule — upstream's
 * nightshade rework of recipe 4313 replaced its chicken with tofu, and the
 * union hid that same line in recipe 13803, which upstream never reworked.
 * Only a recipe's OWN events entry may hide a line; the fallback keeps all
 * base lines and applies swaps.
 */

import { nameKey, type RestrictedDisplayLine } from './grocery'
import type { LineItem, RecipeDoc } from './types'

/* ---------- The split-tree artifact contracts ---------- */

/** One substitute inside a from-group (ADR-0108). */
export interface Substitute {
  to: string
  quantityRule: string
  count: number
  /** Build-time curated entry (count 0, sorted last). */
  curated?: boolean
  /**
   * The slugs whose archived data produced this pairing (curated rows carry
   * the reviewed slugs). A row is offered/applied ONLY under one of them;
   * a missing list is the defensive legacy case (usable under every chip).
   */
  restrictions?: string[]
}

/** One ingredient's ordered substitutes. The first entry is the default. */
export interface SwapGroup {
  from: string
  swaps: Substitute[]
}

/**
 * Household substitution choices: base-name `nameKey` → chosen display name.
 * Read-only at the lib boundary; the persisted store owns normalization.
 */
export type SubstitutionChoices = Readonly<Record<string, string>>

export interface DropEntry {
  from: string
  count: number
}

/**
 * One recipe's EXACT per-restriction rework from events/<slug>.json —
 * upstream's own (s)waps with their re-authored quantities, per-recipe
 * (d)rops, same-name (r)equants and (a)dded lines. The events map is the
 * per-recipe truth (1649/1649 byte-exact against upstream's docs); the
 * swaps.json dictionary is the GLOBAL fallback for recipes without an
 * events entry — and since ADR-0106 it is a SWAPS-ONLY fallback: the
 * dictionary's drops are a per-restriction UNION over all recipes, which
 * wrongly hides e.g. garlic in a GF recipe whose own rework keeps it (and
 * chicken in a nightshade recipe upstream never reworked). Only this
 * per-recipe entry may hide a line.
 */
export interface RecipeEvents {
  /** [from, to, qty_new?] — the substitute display name + optional re-authored quantity. */
  s?: [string, string, string?][]
  /** Dropped ingredient display names (this recipe, this restriction). */
  d?: string[]
  /** [from, qty_new] — same-ingredient quantity re-authors. */
  q?: [string, string][]
  /** [name, qty] — lines upstream ADDS to the reworked doc. */
  a?: [string, string][]
}

/** One restriction entry from index.json: {id, slug, label}. */
export interface RestrictionEntry {
  id: number
  slug: string
  label: string
}

/** The committed split tree, loaded by the ladder. */
export interface LadderIndex {
  /** The 12 entries from index.json (or the lib's RESTRICTIONS constant). */
  restrictions: RestrictionEntry[]
  /** Grouped from→[substitutes] entries from swaps.json (null until ensureSwaps loads it). */
  swaps: SwapGroup[] | null
  /** Drops from swaps.json — keyed BY RESTRICTION id (null until ensureSwaps). Archival since ADR-0106: the runtime views NEVER consult this field. */
  drops: Record<string, DropEntry[]> | null
  /** slug → removed recipe ids (from removed/<slug>.json). Filled per chip activation. */
  removed: Map<string, number[]>
  /** pairKey (a-b) → composition extras (from pairs/<a>-<b>.json). Filled per pair activation. */
  pairs: Map<string, number[]>
  /** slug → recipeId → the per-recipe exact rework (from events/<slug>.json). */
  events: Map<string, Record<string, RecipeEvents>>
}

// Constants must be defined before buildLadderIndex (TDZ-safe ordering).


/** Build an empty LadderIndex from the lib's RESTRICTIONS constant (cold start). */
export function buildLadderIndex(): LadderIndex {
  return {
    restrictions: RESTRICTIONS.map((r) => ({ id: r.id, slug: r.slug, label: r.label })),
    swaps: null,
    drops: null,
    removed: new Map(),
    pairs: new Map(),
    events: new Map(),
  }
}

/**
 * Load index.json via `fetchImpl`. Cached, retryable, injectable.
 * A failed fetch resolves null — index.json ships in the bundle, so a failure
 * is a build problem; the caller should never see null in practice.
 */
export async function loadIndex(
  fetchImpl: typeof fetch,
  baseUrl: string,
): Promise<LadderIndex | null> {
  const res = await fetchImpl(`${baseUrl}data/restrictions/index.json`).catch(() => null)
  if (!res || !res.ok) return null
  const doc = (await res.json()) as { restrictions: RestrictionEntry[]; pairs: string[] }
  return {
    restrictions: doc.restrictions,
    swaps: null,
    drops: null,
    removed: new Map(),
    pairs: new Map(),
    events: new Map(),
  }
}

/**
 * One ladder fetch with a bounded retry: these are local static files, so a
 * second attempt after a short backoff recovers a transient failure under
 * load (the parallel-worker e2e runs caught real ones). Returns null when
 * EVERY attempt fails — callers must leave their slot UNSET. Never cache a
 * failure: a cached empty map/list pins the degraded fallback (identity
 * display, dictionary swaps) for the whole session with no retry path.
 */
async function fetchLadderJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  attempts = 2,
): Promise<T | null> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 150))
    try {
      const res = await fetchImpl(url)
      if (res.ok) return (await res.json()) as T
    } catch {
      // fall through to the next attempt
    }
  }
  return null
}

/**
 * A cached copy of swaps.json can outlive a deploy (public/_headers gives
 * it a 300-second TTL). The OLD artifact was a FLAT `{from, to}` list; the
 * current one is GROUPED `{from, swaps:[{to, ...}]}`. Accepting the old rows
 * would make `resolveSwap` dereference `group.swaps[0]` and throw on a
 * restricted recipe (CodeRabbit PRRT_kwDOUce2Ss7CnUwM).
 */
function isGroupedSwaps(value: unknown): value is SwapGroup[] {
  if (!Array.isArray(value)) return false
  return value.every((row) => {
    if (!row || typeof row !== 'object') return false
    const group = row as Record<string, unknown>
    return (
      typeof group.from === 'string' &&
      Array.isArray(group.swaps) &&
      group.swaps.length > 0 &&
      group.swaps.every((swap) => {
        if (!swap || typeof swap !== 'object') return false
        return typeof (swap as Record<string, unknown>).to === 'string'
      })
    )
  })
}

/**
 * Ensure swaps.json is loaded into the index. Cached (no-op if already loaded).
 * A failed fetch — or a STALE flat artifact served from cache — leaves swaps
 * as null (identity display) and is retried on the next call. The file's
 * `drops` field is loaded for archival completeness only (ADR-0106); the
 * fallback views apply swaps and ignore drops.
 */
export async function ensureSwaps(
  index: LadderIndex,
  fetchImpl: typeof fetch,
  baseUrl: string,
): Promise<void> {
  if (index.swaps !== null || index.drops !== null) return
  const doc = await fetchLadderJson<{ swaps: unknown; drops: Record<string, DropEntry[]> }>(
    fetchImpl,
    `${baseUrl}data/restrictions/swaps.json`,
  )
  if (!doc) return
  if (!isGroupedSwaps(doc.swaps)) {
    // One warning per rejected document (not per row): the index stays
    // unloaded so the next ladder call refetches once the cache expires.
    console.warn(
      '[restrictions] ignored stale swaps.json: expected grouped {from, swaps:[{to}]} entries; retrying on next activation',
    )
    return
  }
  index.swaps = doc.swaps
  index.drops = doc.drops
}

/**
 * Ensure removed/<slug>.json is loaded into the index. Cached (no-op if already loaded).
 * A failed fetch leaves this slug's removed set as an empty list (identity display
 * for that chip) + is retried on the next call.
 */
export async function ensureRemoved(
  slug: string,
  index: LadderIndex,
  fetchImpl: typeof fetch,
  baseUrl: string,
): Promise<void> {
  if (index.removed.has(slug)) return
  const doc = await fetchLadderJson<{ removed: number[] }>(
    fetchImpl,
    `${baseUrl}data/restrictions/removed/${slug}.json`,
  )
  // A failed fetch stays UNSET so a later ladder call retries — caching an
  // empty set here would silently keep that chip's recipes discoverable for
  // the whole session.
  if (!doc) return
  index.removed.set(slug, doc.removed ?? [])
}

/**
 * Ensure pairs/<a>-<b>.json is loaded into the index. Cached (no-op if already loaded).
 * The pairKey uses canonical ordering (a < b by slug string comparison).
 * A failed fetch leaves this pair's extras as an empty list + is retried on the next call.
 */
export async function ensurePair(
  a: string,
  b: string,
  index: LadderIndex,
  fetchImpl: typeof fetch,
  baseUrl: string,
): Promise<void> {
  const pairKey = restrictionPairKey(a, b)
  if (index.pairs.has(pairKey)) return
  const doc = await fetchLadderJson<{ extras: number[] }>(
    fetchImpl,
    `${baseUrl}data/restrictions/pairs/${pairKey}.json`,
  )
  // A failed fetch stays UNSET so a later ladder call retries (never cache a
  // failure — an empty extras list would pin a wrong composition forever).
  if (!doc) return
  index.pairs.set(pairKey, doc.extras ?? [])
}

/**
 * Ensure events/<slug>.json is loaded into the index. Cached (no-op if already
 * loaded). A failed fetch leaves the slug UNSET (retried on the next ladder
 * call — all twelve event files ship in the bundle, so a failure here is
 * transient, never a legitimate 404).
 */
export async function ensureEvents(
  slug: string,
  index: LadderIndex,
  fetchImpl: typeof fetch,
  baseUrl: string,
): Promise<void> {
  if (index.events.has(slug)) return
  const doc = await fetchLadderJson<Record<string, RecipeEvents>>(
    fetchImpl,
    `${baseUrl}data/restrictions/events/${slug}.json`,
  )
  // A failed fetch stays UNSET so a later ladder call retries. Caching an
  // empty map here would pin the dictionary's swaps-only fallback for the
  // session — a recipe whose own exact rework hides/requants an ingredient
  // would render the base doc instead (measured: garlic under GF and the
  // nightshade chicken case, ADR-0106).
  if (!doc) return
  index.events.set(slug, doc)
}

/* ---------- Query-time consultation ---------- */

/**
 * Is this recipe removed by an active restriction?
 *
 * A recipe is removed if ANY active restriction's removed/<slug>.json lists it,
 * or if ANY active pair's pairs/<a>-<b>.json lists it (the composition extras —
 * removed by the PAIR but by NEITHER single).
 *
 * The union of all active restrictions' removed sets + the union of all active
 * pairs' extras. If swaps/drops have not arrived yet (pre-load), removal is
 * still computed from loaded removed/* and pairs/* data (those load first in
 * the ladder). If neither has arrived, returns false.
 */
export function isRemovedByRestriction(
  recipeId: number,
  activeIds: number[],
  index: LadderIndex,
): boolean {
  if (activeIds.length === 0) return false
  // The id → slug lookup is hoisted out of the per-recipe hot path (the
  // Recipes tab calls this once per rendered card per keystroke). removed/
  // pairs arrays stay arrays (they arrive as JSON arrays), but membership
  // scans run against Sets built ONCE per (index, slug) and memoized on the
  // index object — a ~2,000-id list scanned linearly per card was the
  // review's measured hot spot.
  for (const id of activeIds) {
    const removed = removedSet(id, index)
    if (removed?.has(recipeId)) return true
  }
  // Check pair extras from loaded pairs/<a>-<b>.json files
  // (only pairs where BOTH members are active)
  for (let i = 0; i < activeIds.length; i++) {
    for (let j = i + 1; j < activeIds.length; j++) {
      const extras = pairExtrasSet(activeIds[i]!, activeIds[j]!, index)
      if (extras?.has(recipeId)) return true
    }
  }
  return false
}

/**
 * Canonical pair key: the two slugs ascending (a < b by string
 * comparison) — ONE spelling, shared by ensurePair's fetch path and
 * pairExtrasSet's lookup (they must agree on the filename the pairs
 * tree uses).
 */
export function restrictionPairKey(a: string, b: string): string {
  return a < b ? `${a}-${b}` : `${b}-${a}`
}

// Memoized Set views over the index's removed/pairs arrays. The index object
// is the memo key's owner: the Maps live alongside the arrays they shadow and
// rebuild only when the underlying array is (re)loaded (identity change).
const removedSetMemos = new WeakMap<LadderIndex, Map<string, Set<number>>>()
const pairExtrasMemos = new WeakMap<LadderIndex, Map<string, Set<number>>>()

function removedSet(id: number, index: LadderIndex): Set<number> | undefined {
  const entry = index.restrictions.find((r) => r.id === id)
  if (!entry) return undefined
  const removed = index.removed.get(entry.slug)
  if (!removed) return undefined
  let bySlug = removedSetMemos.get(index)
  if (!bySlug) { bySlug = new Map(); removedSetMemos.set(index, bySlug) }
  let set = bySlug.get(entry.slug)
  if (!set || set.size !== removed.length) {
    set = new Set(removed)
    bySlug.set(entry.slug, set)
  }
  return set
}

function pairExtrasSet(idA: number, idB: number, index: LadderIndex): Set<number> | undefined {
  const aEntry = index.restrictions.find((r) => r.id === idA)
  const bEntry = index.restrictions.find((r) => r.id === idB)
  if (!aEntry || !bEntry) return undefined
  const pairKey = restrictionPairKey(aEntry.slug, bEntry.slug)
  const extras = index.pairs.get(pairKey)
  if (!extras) return undefined
  let byKey = pairExtrasMemos.get(index)
  if (!byKey) { byKey = new Map(); pairExtrasMemos.set(index, byKey) }
  let set = byKey.get(pairKey)
  if (!set || set.size !== extras.length) {
    set = new Set(extras)
    byKey.set(pairKey, set)
  }
  return set
}

/* ---------- Dictionary application (display truth) ---------- */

/**
 * The recipe doc under an ACTIVE restriction, EXACT when upstream has a
 * per-recipe events entry for it: apply the entry's swaps (+ their
 * re-authored quantities), requants, drops and added lines verbatim — the
 * same render that matched upstream's own docs 1649/1649. Returns null when
 * NO active restriction carries an events entry for this recipe (the caller
 * falls back to the dictionary's restrictedDocView).
 *
 * Precedence for MULTIPLE active restrictions: apply each active slug's
 * entry in ascending id order (the smallest id's rework is the base; a
 * later entry's `from` names are matched against the CURRENT display name,
 * so a composed rework chains the way upstream's own combined profiles do).
 */
/**
 * The per-doc events entries the active ids carry for THIS recipe, in id
 * order — the ONE lookup walk shared by eventsDocView (which applies
 * them) and eventsDisplayLines (which recovers the swap keys from them).
 */
function docEvents(
  doc: RecipeDoc,
  index: LadderIndex,
  activeIds: number[],
): { id: number; slug: string; ev: RecipeEvents }[] {
  const entries: { id: number; slug: string; ev: RecipeEvents }[] = []
  for (const id of [...activeIds].sort((a, b) => a - b)) {
    const slug = SLUG_BY_ID.get(id)
    if (!slug) continue
    const ev = index.events.get(slug)?.[String(doc.recipe_id)]
    if (ev) entries.push({ id, slug, ev })
  }
  return entries
}

export function eventsDocView(
  doc: RecipeDoc,
  index: LadderIndex | null | undefined,
  activeIds: number[],
): RecipeDoc | null {
  if (!index || activeIds.length === 0) return null
  const entries = docEvents(doc, index, activeIds)
  if (entries.length === 0) return null
  // Apply the entries in id order; each pass matches `from` against the
  // CURRENT line names so chained reworks compose.
  let items: LineItem[] = doc.line_items.map((li) => ({ ...li }))
  // Added lines must never reuse a BASE id: a restriction may DROP the
  // highest-id base line, and a surviving id would otherwise give the
  // added substitute a dropped ingredient's identity (ADR-0103 key).
  let nextAddedId = Math.max(-1, ...doc.line_items.map((li) => li.id)) + 1
  for (const { ev } of entries) {
    // Drops first (display-only hiding), then swaps/requants on survivors,
    // then additions — the same order events_for_doc emitted them from.
    if (ev.d?.length) {
      const dropNames = new Set(ev.d)
      items = items.filter((li) => !dropNames.has(li.ingredient_name))
    }
    if (ev.s?.length) {
      for (const [from, to, qty] of ev.s) {
        const li = items.find((l) => l.ingredient_name === from)
        if (!li) continue
        li.ingredient_name = to
        if (qty && qty !== li.quantity) li.quantity = qty
      }
    }
    if (ev.q?.length) {
      for (const [from, qty] of ev.q) {
        const li = items.find((l) => l.ingredient_name === from)
        if (li) li.quantity = qty
      }
    }
    if (ev.a?.length) {
      for (const [name, qty] of ev.a) {
        items.push({
          id: nextAddedId++,
          quantity: qty,
          ingredient_name: name,
        })
      }
    }
  }
  return { ...doc, line_items: items }
}

/**
 * The grocery's display rows for a recipe under an ACTIVE restriction with a
 * per-recipe events entry — EXACT (each row's (name, quantity) pair comes
 * from upstream's own reworked doc, never a cross-pair). `keyName` stays the
 * BASE doc's nameKey for swapped/requant lines (the key/display split), and
 * an added line keys on its own nameKey (it has no base counterpart).
 * Returns null when NO active restriction carries an events entry — the
 * caller falls back to groceryDisplayLines (dictionary) then the base doc.
 */
export function eventsDisplayLines(
  doc: RecipeDoc,
  index: LadderIndex | null | undefined,
  activeIds: number[],
): RestrictedDisplayLine[] | null {
  const view = eventsDocView(doc, index, activeIds)
  if (!view || !index) return null
  // Recover the base keys: a line whose CURRENT name equals a swap's `to`
  // keys on the swap's `from`; everything else keys on its own name.
  const toByFrom = new Map<string, { from: string; qty?: string }>()
  for (const { ev } of docEvents(doc, index, activeIds)) {
    for (const [from, to] of ev?.s ?? []) toByFrom.set(to, { from })
  }
  const rows: RestrictedDisplayLine[] = []
  for (const li of view.line_items) {
    const pair = toByFrom.get(li.ingredient_name)
    const baseName = pair ? pair.from : li.ingredient_name
    rows.push({
      keyName: nameKey(baseName),
      name: li.ingredient_name,
      quantity: li.quantity,
      keyIngredient: baseName,
    })
  }
  return rows
}

/* ---------- ADR-0108: ONE resolver for every display surface ---------- */

/** Group lookup built once per index (never re-grouped per line item). */
const swapGroupMemos = new WeakMap<LadderIndex, { source: SwapGroup[]; byKey: Map<string, SwapGroup> }>()

function swapGroupsByKey(index: LadderIndex): Map<string, SwapGroup> {
  const source = index.swaps!
  let memo = swapGroupMemos.get(index)
  if (!memo || memo.source !== source) {
    memo = { source, byKey: new Map(source.map((g) => [nameKey(g.from), g])) }
    swapGroupMemos.set(index, memo)
  }
  return memo.byKey
}

function activeSlugs(activeIds: readonly number[]): Set<string> {
  return new Set(activeIds.map((id) => SLUG_BY_ID.get(id)).filter((s): s is string => Boolean(s)))
}

/**
 * ADR-0108 owner ruling (2026-12-11): EVERY substitute with a recorded owner
 * list applies only under one of its slugs — not just curated entries. A row
 * with no list stays usable under everything (defensive for hand-added
 * entries; the generator now stamps every row).
 */
function substituteUsable(sub: Substitute, slugs: ReadonlySet<string>): boolean {
  if (!Array.isArray(sub.restrictions)) return true
  return sub.restrictions.some((r) => slugs.has(r))
}

/**
 * The household's recorded choice, scoped to the ACTIVE restrictions: a
 * choice whose substitute is not owned by any active slug reads as no choice,
 * so `resolveSwap` falls back to the first usable entry.
 */
export function choiceForActiveRestrictions(
  index: LadderIndex,
  choices: SubstitutionChoices | undefined,
  activeIds: readonly number[],
): (fromKey: string) => string | undefined {
  const slugs = activeSlugs(activeIds)
  return (fromKey) => {
    const choice = choices?.[fromKey]
    if (!choice) return undefined
    const group = index.swaps ? swapGroupsByKey(index).get(fromKey) : undefined
    const match = group?.swaps.find((s) => nameKey(s.to) === nameKey(choice))
    // Return the GROUP's spelling, not the stored one: a choice that arrived
    // through a backup/room sync can differ in case, and Settings presses its
    // option by exact name (CodeRabbit PRRT_kwDOUce2Ss7CpIbH).
    return match && substituteUsable(match, slugs) ? match.to : undefined
  }
}

/** Substitutes a Settings row may offer under the active restrictions (owners only). */
export function usableSubstitutes(
  index: LadderIndex | null | undefined,
  fromName: string,
  activeIds: readonly number[],
): readonly Substitute[] {
  if (!index?.swaps?.length) return []
  const group = swapGroupsByKey(index).get(nameKey(fromName))
  if (!group) return []
  const slugs = activeSlugs(activeIds)
  return group.swaps.filter((s) => substituteUsable(s, slugs))
}

/**
 * ADR-0108 signature: resolve ONE ingredient's displayed substitute. A
 * recorded choice that exists among the USABLE entries wins; otherwise the
 * first usable entry is the default. With Dairy-Free alone, butter's dairy
 * substitutes apply but unrelated pairings do not; a group with no usable
 * row under the active chips returns undefined (the base name stays).
 * `choiceForActiveRestrictions` already scopes recorded picks; checking the
 * usable list again keeps a hand-written `choiceFor` from bypassing owners.
 */
export function resolveSwap(
  index: LadderIndex,
  fromName: string,
  choiceFor: (fromKey: string) => string | undefined,
  activeIds: readonly number[],
): Substitute | undefined {
  if (!index.swaps || index.swaps.length === 0) return undefined
  const fromKey = nameKey(fromName)
  const group = swapGroupsByKey(index).get(fromKey)
  if (!group) return undefined
  const slugs = activeSlugs(activeIds)
  const usable = group.swaps.filter((s) => substituteUsable(s, slugs))
  const choice = choiceFor(fromKey)
  if (choice) {
    const match = usable.find((s) => nameKey(s.to) === nameKey(choice))
    if (match) return match
  }
  return usable[0]
}

/**
 * The recipe doc as it displays under the active restrictions: swaps are
 * applied to each line item's ingredient_name (nameKey match); the base
 * quantity string stays verbatim; ids stay the base ids. Recipe prose (step
 * instructions) stays AUTHENTIC — substitution only applies to ingredient
 * names in line items (ADR-0022). ADR-0106: this is the DICTIONARY FALLBACK —
 * SWAPS ONLY. Dictionary drops are a no-op: a recipe with no events entry
 * keeps every base line. Only `eventsDocView` hides lines, from upstream's
 * own per-recipe entry. `null` index, no active id or no swaps loaded =
 * identity (pre-load behaviour).
 */
export function restrictedDocView(
  doc: RecipeDoc,
  index: LadderIndex | null | undefined,
  choices: SubstitutionChoices | undefined,
  activeIds: readonly number[],
): RecipeDoc {
  if (!index || activeIds.length === 0) return doc
  if (!index.swaps || index.swaps.length === 0) return doc
  const choiceFor = choiceForActiveRestrictions(index, choices, activeIds)
  const line_items: LineItem[] = []
  for (const li of doc.line_items) {
    const swap = resolveSwap(index, li.ingredient_name, choiceFor, activeIds)
    line_items.push(swap ? { ...li, ingredient_name: swap.to } : { ...li })
  }
  return { ...doc, line_items }
}

/**
 * The grocery's display rows for this recipe (ADR-0106: SWAPS ONLY), or
 * null when the base doc should render as-is. Every row's (name, quantity)
 * pair ALWAYS co-occurs in one authoritative doc — never a cross-pair of base
 * quantity under a substitute name. `keyName`/`keyIngredient` stay BASE-derived
 * so a saved tick survives both a restriction toggle and a choice change.
 * Dictionary drops never remove a row; `eventsDisplayLines` is the only path
 * that hides one.
 */
export function groceryDisplayLines(
  doc: RecipeDoc,
  index: LadderIndex | null | undefined,
  choices: SubstitutionChoices | undefined,
  activeIds: readonly number[],
): RestrictedDisplayLine[] | null {
  if (!index || activeIds.length === 0) return null
  if (!index.swaps || index.swaps.length === 0) return null
  const choiceFor = choiceForActiveRestrictions(index, choices, activeIds)
  let changed = false
  const rows: RestrictedDisplayLine[] = []
  for (const li of doc.line_items) {
    const swap = resolveSwap(index, li.ingredient_name, choiceFor, activeIds)
    if (swap) changed = true
    rows.push({
      keyName: nameKey(li.ingredient_name),
      name: swap ? swap.to : li.ingredient_name,
      quantity: li.quantity,
      keyIngredient: li.ingredient_name,
    })
  }
  return changed ? rows : null
}

/* ---------- Constants ---------- */

/** Same shape as the index.json entry — ONE type. */
export type RestrictionEntryFull = RestrictionEntry

/**
 * Display order (the Settings selector reads this array in order):
 * allergens first, lifestyle-relevant nightshades last. Ids are upstream's
 * (live-verified 2026-10-06; 7 and 8 exist upstream but are unused).
 */
export const RESTRICTIONS: RestrictionEntryFull[] = [
  { id: 4, slug: 'shellfish-free', label: 'Shellfish-Free' },
  { id: 3, slug: 'fish-free', label: 'Fish-Free' },
  { id: 1, slug: 'gluten-free', label: 'Gluten-Free' },
  { id: 2, slug: 'dairy-free', label: 'Dairy-Free' },
  { id: 5, slug: 'peanut-free', label: 'Peanut-Free' },
  { id: 6, slug: 'tree-nut-free', label: 'Tree Nut-Free' },
  { id: 9, slug: 'soy-free', label: 'Soy-Free' },
  { id: 11, slug: 'egg-free', label: 'Egg-Free' },
  { id: 12, slug: 'sesame-free', label: 'Sesame-Free' },
  { id: 13, slug: 'mustard-free', label: 'Mustard-Free' },
  { id: 14, slug: 'sulfite-free', label: 'Sulfite-Free' },
  { id: 10, slug: 'nightshade-free', label: 'Nightshade-Free' },
]

const KNOWN_IDS = new Set(RESTRICTIONS.map((r) => r.id))
export const SLUG_BY_ID = new Map(RESTRICTIONS.map((r) => [r.id, r.slug]))

/**
 * Every inbound restriction-id list (backup import, a future room payload,
 * hand-edited localStorage) passes through here: unknown ids dropped, dupes
 * collapsed, ascending sort. Same discipline as `normalizeQuickFilters`.
 */
export function normalizeRestrictionIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) return []
  const out = new Set<number>()
  for (const v of raw) {
    if (typeof v === 'number' && Number.isInteger(v) && KNOWN_IDS.has(v)) out.add(v)
    // String digits come from forms and URLs; a numeric string of a KNOWN id
    // is accepted, everything else is dropped.
    else if (typeof v === 'string' && /^\d+$/.test(v) && KNOWN_IDS.has(Number(v))) out.add(Number(v))
  }
  return [...out].sort((a, b) => a - b)
}
