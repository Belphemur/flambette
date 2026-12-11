import { describe, expect, test } from 'bun:test'
import {
  RESTRICTIONS,
  buildLadderIndex,
  choiceForActiveRestrictions,
  ensurePair,
  ensureRemoved,
  ensureSwaps,
  eventsDisplayLines,
  eventsDocView,
  groceryDisplayLines,
  isRemovedByRestriction,
  normalizeRestrictionIds,
  resolveSwap,
  restrictedDocView,
  usableSubstitutes,
  type LadderIndex,
  type Substitute,
  type SwapGroup,
} from './restrictions'
import { nameKey } from './grocery'
import { USER_RECIPE_ID_BASE } from './userRecipes'

/* ---------- Constants & test data ---------- */

const GF_ID = 1
const DF_ID = 2
const PAIR_KEY = 'dairy-free-gluten-free'

/** A minimal LadderIndex with swaps and drops loaded (from swaps.json shape). */
function indexWithSwaps(swaps: SwapGroup[], drops: typeof import('./restrictions').DropEntry[]) {
  const idx = buildLadderIndex()
  idx.swaps = swaps
  idx.drops = drops
  return idx
}

/** A LadderIndex with removed data loaded for specific slugs. */
function indexWithRemoved(removedData: Record<string, number[]>) {
  const idx = buildLadderIndex()
  for (const [slug, ids] of Object.entries(removedData)) {
    idx.removed.set(slug, ids)
  }
  return idx
}

/** A LadderIndex with pair extras loaded for specific pair keys. */
function indexWithPairs(pairData: Record<string, number[]>) {
  const idx = buildLadderIndex()
  for (const [key, ids] of Object.entries(pairData)) {
    idx.pairs.set(key, ids)
  }
  return idx
}

const swap = (to: string, count: number, extra: Partial<Substitute> = {}): Substitute => ({
  to, quantityRule: 'verbatim', count, ...extra,
})

/** Grouped ADR-0108 shape; each group's first entry is the default. */
const sampleSwaps: SwapGroup[] = [
  { from: 'soy sauce', swaps: [swap('tamari soy sauce', 283)] },
  { from: 'rotini pasta', swaps: [swap('gluten free rotini pasta', 43)] },
  { from: 'fettuccine pasta', swaps: [swap('gluten free fettuccine pasta', 16)] },
  { from: 'butter, unsalted', swaps: [
    swap('virgin coconut oil', 23),
    swap('extra virgin olive oil', 9),
    swap('margarine, unsalted', 0, { curated: true, restrictions: ['dairy-free'] }),
  ] },
  { from: 'mayonnaise', swaps: [swap('avocado oil mayonnaise', 3)] },
]

// Drops are PER RESTRICTION (ADR-0059): keyed by restriction id. The sample
// puts feta under Dairy-Free only — garlic under GF must NOT be hidden (the
// flat-array regression the CI e2e caught).
const sampleDrops = {
  [String(DF_ID)]: [
    { from: 'crumbled feta cheese', count: 41 },
    { from: 'butter, unsalted', count: 63 },
  ],
}

const sampleRemovedGF = [50, 60, 195, 224, 863] // GF removes these recipe ids
const sampleRemovedDF = []
const sampleExtras110 = [70] // Pair GF+DF removes rid 70 (extra beyond singles)

/* ---------- RESTRICTIONS ---------- */

describe('RESTRICTIONS', () => {
  test('twelve entries in display order, unique ids and slugs', () => {
    expect(RESTRICTIONS).toHaveLength(12)
    expect(RESTRICTIONS.map((r) => r.slug)).toEqual([
      'shellfish-free', 'fish-free', 'gluten-free', 'dairy-free', 'peanut-free',
      'tree-nut-free', 'soy-free', 'egg-free', 'sesame-free', 'mustard-free',
      'sulfite-free', 'nightshade-free',
    ])
    expect(new Set(RESTRICTIONS.map((r) => r.id)).size).toBe(12)
  })
})

/* ---------- normalizeRestrictionIds ---------- */

describe('normalizeRestrictionIds', () => {
  test('drops unknown ids, dedupes, sorts ascending', () => {
    expect(normalizeRestrictionIds([10, 1, 99, 1, '3'])).toEqual([1, 3, 10])
  })
  test('non-arrays and junk return []', () => {
    expect(normalizeRestrictionIds(undefined)).toEqual([])
    expect(normalizeRestrictionIds('gluten-free')).toEqual([])
    expect(normalizeRestrictionIds([1.5, -3, null, {}])).toEqual([])
  })
  test('numeric strings of known ids are accepted', () => {
    expect(normalizeRestrictionIds(['1', '14'])).toEqual([1, 14])
    expect(normalizeRestrictionIds(['0', '15'])).toEqual([])
  })
})

/* ---------- buildLadderIndex ---------- */

describe('buildLadderIndex', () => {
  test('returns empty index with null swaps and drops', () => {
    const idx = buildLadderIndex()
    expect(idx.swaps).toBeNull()
    expect(idx.drops).toBeNull()
    expect(idx.removed.size).toBe(0)
    expect(idx.pairs.size).toBe(0)
    expect(idx.restrictions).toHaveLength(12)
  })
})

/* ---------- ensureSwaps (ladder) ---------- */

describe('ensureSwaps (ladder)', () => {
  test('loads swaps and drops from injected fetch', async () => {
    const idx = buildLadderIndex()
    const fetchImpl = async (_url: string) =>
      new Response(JSON.stringify({ swaps: sampleSwaps, drops: sampleDrops }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    await ensureSwaps(idx, fetchImpl, '/base/')
    expect(idx.swaps).toHaveLength(5)
    expect(Object.keys(idx.drops ?? {})).toHaveLength(1)
    expect(idx.swaps![0].from).toBe('soy sauce')
  })
  test('is cached (no second fetch on re-call)', async () => {
    const idx = buildLadderIndex()
    let calls = 0
    const fetchImpl = async () => {
      calls++
      return new Response(JSON.stringify({ swaps: sampleSwaps, drops: sampleDrops }), { status: 200 })
    }
    await ensureSwaps(idx, fetchImpl, '/base/')
    await ensureSwaps(idx, fetchImpl, '/base/')
    expect(calls).toBe(1)
  })
  test('failed fetch leaves swaps null (identity display)', async () => {
    const idx = buildLadderIndex()
    const fetchImpl = async () => new Response('nope', { status: 404 })
    await ensureSwaps(idx, fetchImpl, '/')
    expect(idx.swaps).toBeNull()
    expect(idx.drops).toBeNull()
  })

  /**
   * CodeRabbit PRRT_kwDOUce2Ss7CnUwM: a browser can hold the OLD flat
   * swaps.json for 300s after a deploy. Reject it — leaving index.swaps
   * null keeps every view on the base doc and lets the next call refetch.
   */
  test('a stale flat-format document leaves swaps null and is refetched on the next call', async () => {
    const idx = buildLadderIndex()
    let flatCalls = 0
    let warnings = 0
    const originalWarn = console.warn
    console.warn = () => { warnings++ }
    try {
      const flatFetch = async () => {
        flatCalls++
        return new Response(
          JSON.stringify({ swaps: [{ from: 'butter', to: 'margarine' }], drops: {} }),
          { status: 200 },
        )
      }
      await ensureSwaps(idx, flatFetch, '/')
      expect(idx.swaps).toBeNull()
      expect(idx.drops).toBeNull()
      expect(warnings).toBe(1)
      const doc = {
        ...baseDocFixture(),
        line_items: [{ id: 21, quantity: '500 g', ingredient_name: 'butter, unsalted' }],
      }
      expect(restrictedDocView(doc, idx, {}, [DF_ID]).line_items).toEqual(doc.line_items)

      await ensureSwaps(
        idx,
        async () =>
          new Response(JSON.stringify({ swaps: sampleSwaps, drops: sampleDrops }), { status: 200 }),
        '/',
      )
      expect(flatCalls).toBe(1) // the stale document was NOT cached
      expect(idx.swaps).toHaveLength(5)
    } finally {
      console.warn = originalWarn
    }
  })

  test('a grouped document with an empty or malformed swaps array is rejected', async () => {
    for (const swaps of [
      [{ from: 'butter', swaps: [] }],
      [{ from: 'butter', swaps: [{ to: 42 }] }],
      [{ from: 7, swaps: [{ to: 'margarine' }] }],
    ]) {
      const idx = buildLadderIndex()
      const originalWarn = console.warn
      console.warn = () => {}
      try {
        await ensureSwaps(
          idx,
          async () => new Response(JSON.stringify({ swaps, drops: {} }), { status: 200 }),
          '/',
        )
      } finally {
        console.warn = originalWarn
      }
      expect(idx.swaps).toBeNull()
      expect(idx.drops).toBeNull()
    }
  })

  test('a failed fetch is retried IN the call and populates on success', async () => {
    const idx = buildLadderIndex()
    let calls = 0
    const fetchImpl = async () => {
      calls++
      if (calls < 2) return new Response('nope', { status: 404 })
      return new Response(JSON.stringify({ swaps: sampleSwaps, drops: sampleDrops }), { status: 200 })
    }
    await ensureSwaps(idx, fetchImpl, '/')
    expect(calls).toBe(2)
    expect(idx.swaps).not.toBeNull()
    expect(idx.swaps!.length).toBe(5)
  })
})

/* ---------- ensureRemoved (ladder) ---------- */

describe('ensureRemoved (ladder)', () => {
  test('loads removed ids for a slug from injected fetch', async () => {
    const idx = buildLadderIndex()
    const fetchImpl = async (_url: string) =>
      new Response(JSON.stringify({ removed: sampleRemovedGF }), { status: 200 })
    await ensureRemoved('gluten-free', idx, fetchImpl, '/base/')
    expect(idx.removed.get('gluten-free')).toEqual(sampleRemovedGF)
  })
  test('is cached (no second fetch on re-call)', async () => {
    const idx = buildLadderIndex()
    let calls = 0
    const fetchImpl = async () => {
      calls++
      return new Response(JSON.stringify({ removed: [1, 2, 3] }), { status: 200 })
    }
    await ensureRemoved('gluten-free', idx, fetchImpl, '/base/')
    await ensureRemoved('gluten-free', idx, fetchImpl, '/base/')
    expect(calls).toBe(1)
  })
  test('a failed fetch is retried IN the call and populates on success', async () => {
    const idx = buildLadderIndex()
    let calls = 0
    const fetchImpl = async () => {
      calls++
      if (calls < 2) return new Response('nope', { status: 404 })
      return new Response(JSON.stringify({ removed: sampleRemovedGF }), { status: 200 })
    }
    await ensureRemoved('gluten-free', idx, fetchImpl, '/')
    expect(calls).toBe(2)
    expect(idx.removed.get('gluten-free')).toEqual(sampleRemovedGF)
  })
  test('a permanently failed fetch stays UNSET (a later call retries)', async () => {
    const idx = buildLadderIndex()
    let calls = 0
    const fetchImpl = async () => {
      calls++
      return new Response('nope', { status: 404 })
    }
    await ensureRemoved('gluten-free', idx, fetchImpl, '/')
    // NOT cached as empty: a cached empty set would keep the chip's removed
    // recipes discoverable for the whole session with no retry path.
    expect(idx.removed.has('gluten-free')).toBe(false)
    await ensureRemoved('gluten-free', idx, fetchImpl, '/')
    expect(calls).toBe(4) // 2 attempts per call
  })
})

/* ---------- ensurePair (ladder) ---------- */

describe('ensurePair (ladder)', () => {
  test('loads pair extras from injected fetch', async () => {
    const idx = buildLadderIndex()
    const fetchImpl = async (_url: string) =>
      new Response(JSON.stringify({ extras: sampleExtras110 }), { status: 200 })
    await ensurePair('gluten-free', 'dairy-free', idx, fetchImpl, '/base/')
    expect(idx.pairs.get(PAIR_KEY)).toEqual(sampleExtras110)
  })
  test('pair key is canonical (a < b ordering)', async () => {
    const idx = buildLadderIndex()
    const fetchImpl = async () => new Response(JSON.stringify({ extras: [1, 2] }), { status: 200 })
    // REVERSE order — should still store under canonical key (dairy-free-gluten-free)
    await ensurePair('gluten-free', 'dairy-free', idx, fetchImpl, '/base/')
    expect(idx.pairs.get(PAIR_KEY)).toEqual([1, 2])
    expect(idx.pairs.has('dairy-free-gluten-free')).toBe(true)
    expect(idx.pairs.has('gluten-free-dairy-free')).toBe(false)
  })
  test('is cached (no second fetch on re-call)', async () => {
    const idx = buildLadderIndex()
    let calls = 0
    const fetchImpl = async () => {
      calls++
      return new Response(JSON.stringify({ extras: [1] }), { status: 200 })
    }
    await ensurePair('gluten-free', 'dairy-free', idx, fetchImpl, '/base/')
    await ensurePair('gluten-free', 'dairy-free', idx, fetchImpl, '/base/')
    expect(calls).toBe(1)
  })
  test('a permanently failed fetch stays UNSET (a later call retries)', async () => {
    const idx = buildLadderIndex()
    let calls = 0
    const fetchImpl = async () => {
      calls++
      return new Response('nope', { status: 404 })
    }
    await ensurePair('dairy-free', 'gluten-free', idx, fetchImpl, '/')
    expect(idx.pairs.has(PAIR_KEY)).toBe(false)
    await ensurePair('dairy-free', 'gluten-free', idx, fetchImpl, '/')
    expect(calls).toBe(4) // 2 attempts per call
  })
})

/* ---------- isRemovedByRestriction (ladder) ---------- */

describe('isRemovedByRestriction (ladder)', () => {
  test('a removed id under an active restriction is gone', () => {
    const idx = indexWithRemoved({ 'gluten-free': sampleRemovedGF })
    expect(isRemovedByRestriction(50, [GF_ID], idx)).toBe(true)
    expect(isRemovedByRestriction(50, [], idx)).toBe(false)
    expect(isRemovedByRestriction(50, [DF_ID], idx)).toBe(false)
  })
  test('pair extras remove when the pair is active', () => {
    const idx = indexWithRemoved({ 'gluten-free': [], 'dairy-free': [] })
    idx.pairs.set(PAIR_KEY, sampleExtras110)
    expect(isRemovedByRestriction(70, [GF_ID, DF_ID], idx)).toBe(true)
    // Only one of the pair is NOT enough
    expect(isRemovedByRestriction(70, [GF_ID], idx)).toBe(false)
    expect(isRemovedByRestriction(70, [DF_ID], idx)).toBe(false)
  })
  test('the union over several active ids removes if ANY does', () => {
    const idx = indexWithRemoved({ 'gluten-free': [60] })
    expect(isRemovedByRestriction(60, [GF_ID, DF_ID], idx)).toBe(true)
    expect(isRemovedByRestriction(80, [GF_ID, DF_ID], idx)).toBe(false)
  })
  test('unknown ids and absent sets never remove', () => {
    const idx = buildLadderIndex()
    expect(isRemovedByRestriction(50, [7], idx)).toBe(false)
  })
  test('empty index never removes', () => {
    expect(isRemovedByRestriction(50, [1], buildLadderIndex())).toBe(false)
  })
})

/* ---------- restrictedDocView (ladder) ---------- */

describe('restrictedDocView (ladder)', () => {
  const baseDoc = {
    id: 40001,
    recipe_id: 400,
    serving_count: 6,
    cooking_minutes: 20,
    name: 'Test Bowl',
    slug: 'test-bowl',
    units: 'Metric',
    thumbnail_image_url: '',
    presentation_image_url: '',
    cookwares: [],
    instructions: [{ id: 1, primary_message: 'Boil the rotini pasta.', secondary_message: null }],
    line_items: [
      { id: 11, quantity: '15 oz', ingredient_name: 'rotini pasta' },
      { id: 12, quantity: '2 tbsp', ingredient_name: 'soy sauce' },
      { id: 13, quantity: '300 g', ingredient_name: 'broccoli' },
    ],
    nutrition: { energy: 0, carbs: 0, fiber: 0, sugars: 0, fat: 0, protein: 0, sodium: 0 },
  }

  test('applies swaps to ingredient names, keeps base quantities and ids', () => {
    const view = restrictedDocView(baseDoc, indexWithSwaps(sampleSwaps, sampleDrops), {}, [GF_ID])
    expect(view.line_items.map((l) => l.ingredient_name)).toEqual([
      'gluten free rotini pasta', 'tamari soy sauce', 'broccoli',
    ])
    expect(view.line_items.map((l) => l.quantity)).toEqual(['15 oz', '2 tbsp', '300 g'])
    expect(view.line_items.map((l) => l.id)).toEqual([11, 12, 13])
  })
  test('recipe prose stays AUTHENTIC — no substitution in instructions', () => {
    const view = restrictedDocView(baseDoc, indexWithSwaps(sampleSwaps, sampleDrops), {}, [GF_ID])
    expect(view.instructions[0].primary_message).toBe('Boil the rotini pasta.')
  })
  test('null index returns the base doc unchanged (same reference)', () => {
    expect(restrictedDocView(baseDoc, null, {}, [])).toBe(baseDoc)
    expect(restrictedDocView(baseDoc, buildLadderIndex(), {}, [])).toBe(baseDoc)
  })
  test('no swaps loaded yet = identity (pre-load)', () => {
    const view = restrictedDocView(baseDoc, buildLadderIndex(), {}, [GF_ID])
    expect(view.line_items.map((l) => l.ingredient_name)).toEqual([
      'rotini pasta', 'soy sauce', 'broccoli',
    ])
  })
  test('ADR-0106: a dictionary drop never hides a line on an events-less recipe', () => {
    const dfDoc = {
      ...baseDoc,
      line_items: [
        { id: 11, quantity: '1 ½ (113 g) pkgs', ingredient_name: 'crumbled feta cheese' },
        { id: 12, quantity: '2 tbsp', ingredient_name: 'broccoli' },
      ],
    }
    const view = restrictedDocView(dfDoc, indexWithSwaps(sampleSwaps, sampleDrops), {}, [DF_ID])
    // The OLD contract hid feta here; upstream reworked no such recipe, so
    // ADR-0106 keeps EVERY base line and only swaps are display truth.
    expect(view.line_items.map((l) => l.ingredient_name)).toEqual([
      'crumbled feta cheese', 'broccoli',
    ])
  })
  test('ADR-0106: a swap applies while a dictionary-drop line stays visible', () => {
    const dfDoc = {
      ...baseDoc,
      line_items: [
        { id: 11, quantity: '2 tbsp', ingredient_name: 'butter, unsalted' },
        { id: 12, quantity: '1 ½ (113 g) pkgs', ingredient_name: 'crumbled feta cheese' },
      ],
    }
    const view = restrictedDocView(dfDoc, indexWithSwaps(sampleSwaps, sampleDrops), {}, [DF_ID])
    expect(view.line_items.map((l) => l.ingredient_name)).toContain('virgin coconut oil')
    expect(view.line_items.map((l) => l.ingredient_name)).toContain('crumbled feta cheese')
  })
})

/* ---------- groceryDisplayLines (ladder) ---------- */

describe('groceryDisplayLines (ladder)', () => {
  const baseDoc = {
    id: 40001,
    recipe_id: 400,
    serving_count: 6,
    cooking_minutes: 20,
    name: 'Test Bowl',
    slug: 'test-bowl',
    units: 'Metric',
    thumbnail_image_url: '',
    presentation_image_url: '',
    cookwares: [],
    instructions: [],
    line_items: [
      { id: 11, quantity: '15 oz', ingredient_name: 'rotini pasta' },
      { id: 12, quantity: '2 tbsp', ingredient_name: 'soy sauce' },
      { id: 13, quantity: '300 g', ingredient_name: 'broccoli' },
    ],
    nutrition: { energy: 0, carbs: 0, fiber: 0, sugars: 0, fat: 0, protein: 0, sodium: 0 },
  }

  test('the swap case: the substitute name on the base line, base quantity, base key', () => {
    const rows = groceryDisplayLines(baseDoc, indexWithSwaps(sampleSwaps, sampleDrops), {}, [GF_ID])
    expect(rows).toEqual([
      expect.objectContaining({ keyName: 'rotini pasta', name: 'gluten free rotini pasta', quantity: '15 oz' }),
      expect.objectContaining({ keyName: 'soy sauce', name: 'tamari soy sauce', quantity: '2 tbsp' }),
      expect.objectContaining({ keyName: 'broccoli', name: 'broccoli', quantity: '300 g' }),
    ])
  })
  test('ADR-0106: dictionary drops never remove a grocery row on an events-less recipe', () => {
    const dfDoc = {
      ...baseDoc,
      line_items: [
        { id: 11, quantity: '1 ½ (113 g) pkgs', ingredient_name: 'crumbled feta cheese' },
        { id: 12, quantity: '2 tbsp', ingredient_name: 'broccoli' },
        { id: 13, quantity: '2 tbsp', ingredient_name: 'butter, unsalted' },
      ],
    }
    const rows = groceryDisplayLines(dfDoc, indexWithSwaps(sampleSwaps, sampleDrops), {}, [DF_ID])
    expect(rows).not.toBeNull()
    expect(rows!.map((r) => r.name)).toEqual([
      'crumbled feta cheese', 'broccoli', 'virgin coconut oil',
    ])
    // Keys stay BASE-derived, including the line the old drop branch hid.
    expect(rows![0].keyName).toBe(nameKey('crumbled feta cheese'))
  })
  test('null index returns null (pre-load: base doc renders as-is)', () => {
    expect(groceryDisplayLines(baseDoc, null, {}, [])).toBeNull()
    expect(groceryDisplayLines(baseDoc, buildLadderIndex(), {}, [])).toBeNull()
  })
  test('no swaps loaded yet = null (pre-load)', () => {
    expect(groceryDisplayLines(baseDoc, buildLadderIndex(), {}, [GF_ID])).toBeNull()
  })
})

/** Minimal doc used by the grouped-resolver pins below. */
function baseDocFixture() {
  return {
    id: 40001,
    recipe_id: 400,
    serving_count: 6,
    cooking_minutes: 20,
    name: 'Test Bowl',
    slug: 'test-bowl',
    units: 'Metric',
    thumbnail_image_url: '',
    presentation_image_url: '',
    cookwares: [],
    instructions: [],
    line_items: [],
    nutrition: { energy: 0, carbs: 0, fiber: 0, sugars: 0, fat: 0, protein: 0, sodium: 0 },
  }
}

/* ---------- ADR-0106: real-artifact drop behaviour ---------- */

/** Read a committed artifact verbatim (the same bytes e2e serves from /data). */
function realFixture(relativePath: string): any {
  const fs = require('fs')
  const path = require('path')
  return JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'public/data', relativePath), 'utf-8'))
}

function realDictionaryIndex(): LadderIndex {
  const idx = buildLadderIndex()
  const dict = realFixture('restrictions/swaps.json')
  idx.swaps = dict.swaps
  idx.drops = dict.drops // archival since ADR-0106 — MUST NOT affect the views
  return idx
}

describe('ADR-0106: real-artifact dictionary fallback vs per-recipe events', () => {
  test('recipe 13803 keeps its chicken under nightshade-free (the global drop is a NO-OP)', () => {
    const doc = realFixture('recipes/13803.json') // variant 13803, upstream recipe_id 1607
    const idx = realDictionaryIndex()
    const names = () => restrictedDocView(doc, idx, {}, [10]).line_items.map((l) => l.ingredient_name)

    // The offending inputs are REAL committed data: the global drop exists,
    // and this recipe has no events entry for the active restriction.
    expect(realFixture('restrictions/swaps.json').drops['10']).toEqual(
      expect.arrayContaining([{ from: 'chicken breasts, boneless skinless', count: 1 }]),
    )
    expect(realFixture('restrictions/events/nightshade-free.json')['1607']).toBeUndefined()
    expect(names()).toContain('chicken breasts, boneless skinless')
    expect(names()).toHaveLength(doc.line_items.length)
    // No swap matches this recipe, so the grocery base doc renders as-is.
    expect(groceryDisplayLines(doc, idx, {}, [10])).toBeNull()
  })

  test('recipe 4313 still renders upstream\u0027s tofu rework via its events entry', () => {
    const doc = realFixture('recipes/40172.json') // variant 40172, upstream recipe_id 4313
    const idx = buildLadderIndex()
    idx.events.set('nightshade-free', realFixture('restrictions/events/nightshade-free.json'))
    idx.swaps = realFixture('restrictions/swaps.json').swaps

    const view = eventsDocView(doc, idx, [10])
    expect(view).not.toBeNull()
    const names = view!.line_items.map((l) => l.ingredient_name)
    expect(names).toContain('extra firm tofu')
    expect(names).not.toContain('chicken breasts, boneless skinless')
    expect(names).not.toContain('Worcestershire sauce')
    const rows = eventsDisplayLines(doc, idx, [10])
    expect(rows!.map((r) => r.name)).toContain('extra firm tofu')
    // Without the events entry the fallback would keep the chicken — the
    // hide comes ONLY from upstream's per-recipe truth.
    expect(restrictedDocView(doc, idx, {}, [10]).line_items.map((l) => l.ingredient_name))
      .toContain('chicken breasts, boneless skinless')
  })

  test('a GF recipe with no events entry keeps garlic, even though GF drops it globally', () => {
    // Variant 9922 = upstream recipe_id 1161: no GF events entry, and its
    // `pork sausages` dictionary pairing is dairy/fish/egg-owned (ADR-0108),
    // so under GF alone NO dictionary swap applies and the base doc renders.
    const doc = realFixture('recipes/9922.json')
    const idx = realDictionaryIndex()
    idx.events.set('gluten-free', realFixture('restrictions/events/gluten-free.json'))
    expect(realFixture('restrictions/swaps.json').drops['1']).toEqual(
      expect.arrayContaining([{ from: 'garlic', count: 3 }]),
    )
    expect(eventsDocView(doc, idx, [1])).toBeNull()
    const names = restrictedDocView(doc, idx, {}, [1]).line_items.map((l) => l.ingredient_name)
    expect(names).toContain('garlic')
    expect(names).toContain('pork sausages')
    // No GF-owned dictionary swap here: the grocery base doc renders as-is.
    expect(groceryDisplayLines(doc, idx, {}, [1])).toBeNull()
  })

  test('a GF recipe whose OWN events entry drops garlic still drops it', () => {
    const doc = realFixture('recipes/7844.json') // upstream recipe_id 877
    const idx = realDictionaryIndex()
    idx.events.set('gluten-free', realFixture('restrictions/events/gluten-free.json'))
    const view = eventsDocView(doc, idx, [1])
    expect(view).not.toBeNull()
    const names = view!.line_items.map((l) => l.ingredient_name)
    expect(names).not.toContain('garlic')
    expect(names).not.toContain('whole grain bread')
    expect(eventsDisplayLines(doc, idx, [1])!.map((r) => r.name)).not.toContain('garlic')
  })
})

/* ---------- household recipe 900002 (ADR-0056 decision 6, reversed 2026-12-10) ---------- */

describe('household Liège Waffles takes the dictionary display path', () => {
  const doc = () => {
    const payload = realFixture('user_recipes.json')
    return payload.recipes.find((r: any) => r.meta.id === 900002).doc
  }

  test('the real 900002 doc swaps butter and milk under Dairy-Free', () => {
    const base = doc()
    const idx = realDictionaryIndex()
    expect(base.id).toBe(900002)
    expect(base.id).toBeGreaterThanOrEqual(USER_RECIPE_ID_BASE)
    // A household recipe has no archived upstream rework: dictionary path,
    // NEVER the per-recipe events path.
    expect(eventsDocView(base, idx, [DF_ID])).toBeNull()
    // Removal behaviour is unchanged: a user id is never in an upstream
    // removed list, even when the real list is loaded.
    idx.removed.set('dairy-free', realFixture('restrictions/removed/dairy-free.json').removed)
    expect(isRemovedByRestriction(base.id, [DF_ID], idx)).toBe(false)

    const view = restrictedDocView(base, idx, {}, [DF_ID])
    const names = view.line_items.map((l: any) => l.ingredient_name)
    expect(names).toContain('virgin coconut oil')
    expect(names).toContain('almond milk, unsweetened')
    expect(names).not.toContain('butter, unsalted')
    expect(names).not.toContain('whole milk')
    // Quantities and line ids stay on the base line.
    const fat = view.line_items.find((l: any) => l.ingredient_name === 'virgin coconut oil')
    expect(fat.quantity).toBe('500 g')
    expect(fat.id).toBe(base.line_items.find((l: any) => l.ingredient_name === 'butter, unsalted').id)

    const rows = groceryDisplayLines(base, idx, {}, [DF_ID])!
    expect(rows.find((r) => r.name === 'virgin coconut oil')).toEqual(
      expect.objectContaining({ keyName: nameKey('butter, unsalted'), keyIngredient: 'butter, unsalted' }),
    )
    expect(rows.find((r) => r.name === 'almond milk, unsweetened')).toEqual(
      expect.objectContaining({ keyName: nameKey('whole milk'), keyIngredient: 'whole milk' }),
    )
  })

  test('with no index, the base doc comes back untouched (same reference)', () => {
    const base = doc()
    expect(restrictedDocView(base, null, {}, [DF_ID])).toBe(base)
    expect(restrictedDocView(base, undefined, {}, [DF_ID])).toBe(base)
    expect(restrictedDocView(base, buildLadderIndex(), {}, [DF_ID])).toBe(base)
    expect(groceryDisplayLines(base, null, {}, [DF_ID])).toBeNull()
  })
})

/* ---------- ADR-0108: one resolver, recorded choices, curated gating ---------- */

describe('resolveSwap (ADR-0108)', () => {
  const idx = indexWithSwaps(sampleSwaps, sampleDrops)
  const butterKey = nameKey('butter, unsalted')

  test('no choice returns the default (first) substitute', () => {
    expect(resolveSwap(idx, 'butter, unsalted', () => undefined, [DF_ID])?.to).toBe('virgin coconut oil')
    expect(resolveSwap(idx, 'broccoli', () => undefined, [DF_ID])).toBeUndefined()
  })

  test('a recorded choice wins when it exists in the data', () => {
    const choiceFor = choiceForActiveRestrictions(idx, { [butterKey]: 'extra virgin olive oil' }, [DF_ID])
    expect(resolveSwap(idx, 'butter, unsalted', choiceFor, [DF_ID])?.to).toBe('extra virgin olive oil')
  })

  test('a stored choice with a different spelling highlights the canonical option (PRRT_kwDOUce2Ss7CpIbH)', () => {
    // A backup or a room sync can carry 'Margarine, Unsalted' while the
    // swap group spells it 'margarine, unsalted' — Settings presses options
    // by the exact name, so the helper must hand back the group's spelling.
    const choices = { [butterKey]: 'Margarine, Unsalted' }
    const choiceFor = choiceForActiveRestrictions(idx, choices, [DF_ID])
    expect(choiceFor(butterKey)).toBe('margarine, unsalted')
    expect(resolveSwap(idx, 'butter, unsalted', choiceFor, [DF_ID])?.to).toBe('margarine, unsalted')
    // The stored choice is read-only here: an unrelated restriction still
    // falls back to the default rather than applying a curated margarine.
    expect(choiceForActiveRestrictions(idx, choices, [GF_ID])(butterKey)).toBeUndefined()
    expect(choices[butterKey]).toBe('Margarine, Unsalted')
  })

  test('a retired/no-longer-offered choice falls back to the default', () => {
    const choiceFor = choiceForActiveRestrictions(idx, { [butterKey]: 'margarine, retired' }, [DF_ID])
    expect(resolveSwap(idx, 'butter, unsalted', choiceFor, [DF_ID])?.to).toBe('virgin coconut oil')
  })

  test('curated margarine is usable under dairy-free and NOT under an unrelated restriction', () => {
    const choices = { [butterKey]: 'margarine, unsalted' }
    expect(usableSubstitutes(idx, 'butter, unsalted', [DF_ID]).map((s) => s.to)).toEqual([
      'virgin coconut oil', 'extra virgin olive oil', 'margarine, unsalted',
    ])
    expect(usableSubstitutes(idx, 'butter, unsalted', [GF_ID]).map((s) => s.to)).toEqual([
      'virgin coconut oil', 'extra virgin olive oil',
    ])
    const df = choiceForActiveRestrictions(idx, choices, [DF_ID])
    const gf = choiceForActiveRestrictions(idx, choices, [GF_ID])
    expect(resolveSwap(idx, 'butter, unsalted', df, [DF_ID])?.to).toBe('margarine, unsalted')
    expect(resolveSwap(idx, 'butter, unsalted', gf, [GF_ID])?.to).toBe('virgin coconut oil')
  })

  test('the default is the FIRST USABLE row, not blindly group.swaps[0]', () => {
    // The first row is dairy-owned; under GF alone it must not win.
    const owned = indexWithSwaps([{ from: 'whole milk', swaps: [
      swap('almond milk, unsweetened', 14, { restrictions: ['dairy-free', 'egg-free'] }),
      swap('oat milk', 5, { restrictions: ['gluten-free'] }),
    ] }], [])
    const gfChoice = choiceForActiveRestrictions(owned, {}, [GF_ID])
    const dfChoice = choiceForActiveRestrictions(owned, {}, [DF_ID])
    expect(resolveSwap(owned, 'whole milk', gfChoice, [GF_ID])?.to).toBe('oat milk')
    expect(resolveSwap(owned, 'whole milk', dfChoice, [DF_ID])?.to).toBe('almond milk, unsweetened')
    // An ungated choiceFor cannot smuggle an unusable row through the resolver.
    expect(resolveSwap(owned, 'whole milk', () => 'almond milk, unsweetened', [GF_ID])?.to)
      .toBe('oat milk')
    expect(usableSubstitutes(owned, 'whole milk', [10]).map((s) => s.to)).toEqual([])
    expect(resolveSwap(owned, 'whole milk', () => undefined, [10])).toBeUndefined()
  })

  test('base keys stay identical across a change of substitute', () => {
    const doc = {
      ...baseDocFixture(),
      line_items: [
        { id: 21, quantity: '500 g', ingredient_name: 'butter, unsalted' },
        { id: 22, quantity: '250 ml', ingredient_name: 'whole milk' },
      ],
    }
    const defaultRows = groceryDisplayLines(doc, idx, {}, [DF_ID])!
    const chosenRows = groceryDisplayLines(
      doc, idx, { [butterKey]: 'extra virgin olive oil' }, [DF_ID],
    )!
    expect(chosenRows.map((r) => [r.keyName, r.keyIngredient])).toEqual(
      defaultRows.map((r) => [r.keyName, r.keyIngredient]),
    )
    expect(chosenRows.find((r) => r.keyName === butterKey)!.name).toBe('extra virgin olive oil')
  })
})

describe('real 900002 with the curated margarine choice', () => {
  const choices = { [nameKey('butter, unsalted')]: 'margarine, unsalted' }

  test('recipe view and grocery rows show margarine; milk keeps its default', () => {
    const base = realFixture('user_recipes.json').recipes.find((r: any) => r.meta.id === 900002).doc
    const idx = realDictionaryIndex()
    const view = restrictedDocView(base, idx, choices, [DF_ID])
    const names = view.line_items.map((l: any) => l.ingredient_name)
    expect(names).toContain('margarine, unsalted')
    expect(names).toContain('almond milk, unsweetened')
    expect(names).not.toContain('butter, unsalted')
    const rows = groceryDisplayLines(base, idx, choices, [DF_ID])!
    expect(rows.find((r) => r.name === 'margarine, unsalted')).toEqual(
      expect.objectContaining({
        keyName: nameKey('butter, unsalted'),
        keyIngredient: 'butter, unsalted',
        quantity: '500 g',
      }),
    )
    expect(rows.find((r) => r.name === 'almond milk, unsweetened')).toEqual(
      expect.objectContaining({ keyName: nameKey('whole milk'), keyIngredient: 'whole milk' }),
    )
  })

  test('under Gluten-Free only, butter and milk stay BASE — the stored dairy picks are inactive', () => {
    const base = realFixture('user_recipes.json').recipes.find((r: any) => r.meta.id === 900002).doc
    const idx = realDictionaryIndex()
    const names = restrictedDocView(base, idx, choices, [GF_ID]).line_items.map(
      (l: any) => l.ingredient_name,
    )
    expect(names).toContain('butter, unsalted')
    expect(names).toContain('whole milk')
    expect(names).not.toContain('margarine, unsalted')
    expect(names).not.toContain('virgin coconut oil')
    expect(names).not.toContain('almond milk, unsweetened')
    // Flour is GF-owned, so it still swaps while the dairy lines stay base.
    expect(names).toContain('gluten-free flour')
    const rows = groceryDisplayLines(base, idx, choices, [GF_ID])!
    expect(rows.map((r) => r.name)).toContain('butter, unsalted')
    expect(rows.map((r) => r.name)).toContain('whole milk')
    expect(rows.map((r) => r.name)).toContain('gluten-free flour')
    expect(rows.map((r) => r.name)).not.toContain('margarine, unsalted')
  })
})

/* ---------- ADR-0108 owner ruling on the REAL artifact ---------- */

describe('real swaps.json ownership ties the Substitute list and the views', () => {
  test('Dairy-Free alone offers only dairy-owned substitutes', () => {
    const idx = realDictionaryIndex()
    expect(usableSubstitutes(idx, 'butter, unsalted', [DF_ID]).map((s) => s.to)).toEqual([
      'virgin coconut oil', 'extra virgin olive oil', 'margarine, unsalted',
    ])
    expect(usableSubstitutes(idx, 'whole milk', [DF_ID]).map((s) => s.to)).toEqual([
      'almond milk, unsweetened',
    ])
    // soy sauce's pairings are GF/fish/shellfish/soy-owned, not dairy.
    expect(usableSubstitutes(idx, 'soy sauce', [DF_ID])).toEqual([])
  })

  test('Gluten-Free alone keeps milk as milk and butter as butter', () => {
    const idx = realDictionaryIndex()
    const choices = {
      [nameKey('whole milk')]: 'almond milk, unsweetened',
      [nameKey('butter, unsalted')]: 'margarine, unsalted',
    }
    const choiceFor = choiceForActiveRestrictions(idx, choices, [GF_ID])
    expect(choiceFor(nameKey('whole milk'))).toBeUndefined()
    expect(resolveSwap(idx, 'whole milk', choiceFor, [GF_ID])).toBeUndefined()
    expect(resolveSwap(idx, 'butter, unsalted', choiceFor, [GF_ID])).toBeUndefined()
    // Flour IS GF-owned, so the same recipe still swaps that line.
    expect(resolveSwap(idx, 'all-purpose flour', choiceFor, [GF_ID])?.to)
      .toBe('gluten-free flour')
  })
})

/* ---------- loadRestrictionDict compatibility ---------- */

describe('loadIndex (ladder)', () => {
  test('loads index.json via injected fetch (cold start: nothing beyond index)', async () => {
    const { loadIndex } = await import('./restrictions')
    const baseUrl = '/base/'
    const fetchImpl = async (url: string) => {
      const fs = require('fs')
      const path = require('path')
      const relativePath = url.replace(baseUrl, '')
      const fullPath = path.resolve(process.cwd(), 'public', relativePath)
      if (!fs.existsSync(fullPath)) {
        return new Response('not found', { status: 404 })
      }
      const data = fs.readFileSync(fullPath, 'utf-8')
      return new Response(data, { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const idx = await loadIndex(fetchImpl, baseUrl)
    expect(idx).not.toBeNull()
    const loaded = idx as import('./restrictions').LadderIndex
    expect(loaded.restrictions).toHaveLength(12)
    // Cold start: swaps, drops, removed, pairs are NOT loaded — only index.json
    expect(loaded.swaps).toBeNull()
    expect(loaded.drops).toBeNull()
    expect(loaded.removed.size).toBe(0)
    expect(loaded.pairs.size).toBe(0)
  })
  test('failed index fetch resolves null', async () => {
    const { loadIndex } = await import('./restrictions')
    const idx = await loadIndex(async () => new Response('nope', { status: 404 }), '/')
    expect(idx).toBeNull()
  })
})
