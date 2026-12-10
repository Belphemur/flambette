import { describe, expect, test } from 'bun:test'
import {
  checklistChipsForLines,
  matchLineItems,
  measuredChipsForLines,
  measuredQuantity,
  mentionsIngredient,
} from './measuredAmounts'
import type { LineItem, RecipeDoc } from './types'

const item = (quantity: string, ingredient_name: string): LineItem => ({
  id: 0,
  quantity,
  ingredient_name,
})

const doc = (line_items: LineItem[], serving_count = 6): RecipeDoc =>
  ({ id: 1, line_items, serving_count } as unknown as RecipeDoc)

describe('mentionsIngredient', () => {
  test('word-boundary matching through the grocery nameKey', () => {
    expect(mentionsIngredient('juice of ¾ lemon', 'lemons')).toBe(true)
    expect(mentionsIngredient('extra virgin olive oil', 'olive oil')).toBe(true)
    // The FULL name must appear — a bare head noun is the head-noun path.
    expect(mentionsIngredient('zest of a potato', 'russet potatoes')).toBe(false)
    expect(mentionsIngredient('zest of a potato', 'potatoes')).toBe(true)
    // Not a word-boundary hit — never attribute a number to these.
    expect(mentionsIngredient('juice of ¾ lime', 'lemons')).toBe(false)
    expect(mentionsIngredient('1 lb chicken', 'chick')).toBe(false)
  })

  test('plurals match in BOTH directions (qodo 4128519653)', () => {
    // Ingredient singular, step line plural — the reported case.
    expect(mentionsIngredient('juice of 2 lemons', 'lemon')).toBe(true)
    // And the reverse: ingredient plural, line singular.
    expect(mentionsIngredient('juice of ¾ lemon', 'lemon')).toBe(true)
    // o-es / s-es plurals keep their boundaries.
    expect(mentionsIngredient('2 tomatoes', 'tomato')).toBe(true)
    expect(mentionsIngredient('2 potatoes', 'potato')).toBe(true)
    // No widening past the boundary: "chick" never matches "chicken".
    expect(mentionsIngredient('1 lb chickens', 'chick')).toBe(false)
  })
})

describe('matchLineItems', () => {
  const items = [
    item('1 large (210 g)', 'russet potato'),
    item('3', 'lemons'),
    item('½ (142 g) pkg', 'baby spinach'),
  ]

  test('full-name match wins', () => {
    expect(matchLineItems('juice of ¾ lemon', items).map((i) => i.ingredient_name)).toEqual(['lemons'])
  })

  test('a head noun is only used when unambiguous', () => {
    // "a potato" is only in the list as "russet potato".
    expect(matchLineItems('add a potato', items).map((i) => i.ingredient_name)).toEqual([
      'russet potato',
    ])
    // Two spinach-ish items exist → say nothing rather than guess.
    expect(
      matchLineItems('a handful of spinach', [
        item('½ (142 g) pkg', 'baby spinach'),
        item('2', 'frozen spinach'),
      ]),
    ).toEqual([])
  })

  test('items without a measured quantity are never matched', () => {
    expect(matchLineItems('a splash of olive oil', [item('  ', 'olive oil')])).toEqual([])
  })

  test('allowUnmeasured matches a snapshot item by EXACT name only', () => {
    // The ADR-0103 checklist path opts in so an imprecise line can still
    // render a row from its own words (PR #133 4968 oil case).
    expect(
      matchLineItems('about 3 tbsp virgin coconut oil', [item('', 'virgin coconut oil')], true).map(
        (i) => i.ingredient_name,
      ),
    ).toEqual(['virgin coconut oil'])
    // ...but never through a loose spelling: with no amount to check, a
    // head-noun guess is exactly the wrong-ingredient class.
    expect(matchLineItems('add a splash of oil', [item('', 'virgin coconut oil')], true)).toEqual([])
  })

  test('an exact unmeasured name outranks a loose measured modifier', () => {
    // Recipe 10018 step 5: `coconut milk` used to win via its `coconut`
    // prefix and replace the oil instruction with a can of milk.
    const items = [
      item('1 ½ (398 ml) cans', 'coconut milk'),
      item('', 'virgin coconut oil'),
    ]
    expect(
      matchLineItems('3 tbsp virgin coconut oil', items, true).map((i) => i.ingredient_name),
    ).toEqual(['virgin coconut oil'])
  })
})

describe('measuredQuantity', () => {
  test('authored text is kept verbatim at the authored servings', () => {
    expect(measuredQuantity(item('1 large (210 g)', 'russet potato'), 1, 6)).toBe('1 large (210 g)')
    expect(measuredQuantity(item('½ (142 g) pkg', 'baby spinach'), 1, 6)).toBe('½ (142 g) pkg')
  })

  test('container units ceil-merge like the grocery list (ADR-0017)', () => {
    // ½ pkg at 2× is one whole package, not one.
    expect(measuredQuantity(item('½ (142 g) pkg', 'baby spinach'), 2, 6)).toBe('1 (142 g) pkg')
    expect(measuredQuantity(item('1 small bunch', 'cilantro'), 3, 6)).toBe('3 small bunches')
  })

  test('recipe 11841 scales its cheese block fractionally below 6 servings (ADR-0107)', () => {
    // The helper is imported unchanged: a fractional contribution flows
    // straight through formatContainerQuantity's fraction grammar (glyphs).
    const cheese = item('¾ (227 g) block', 'cheddar cheese')
    expect(measuredQuantity(cheese, 1 / 6, 6)).toBe('⅛ (227 g) blocks')
    expect(measuredQuantity(cheese, 5 / 6, 6)).toBe('⅝ (227 g) blocks')
    // Above the authored servings the purchasable ceil is still in force.
    expect(measuredQuantity(cheese, 9 / 6, 6)).toBe('2 (227 g) blocks')
  })

  test('a quarter package at 1 of 6 servings stays a parseable 1/24 (ADR-0107)', () => {
    const pkg = item('¼ (142 g) pkg', 'baby spinach')
    expect(measuredQuantity(pkg, 1 / 6, 6)).toBe('1/24 (142 g) pkgs')
  })

  test('ordinary units scale linearly, seasonings sub-linearly (ADR-0009)', () => {
    expect(measuredQuantity(item('3', 'lemons'), 2, 6)).toBe('6')
    expect(measuredQuantity(item('1 ½', 'lemons'), 2, 6)).toBe('3')
    // Seasonings are capped at 2× (ADR-0009), so 1 tsp at 4× is 2 tsp.
    expect(measuredQuantity(item('1 tsp', 'salt'), 4, 6)).toBe('2 tsp')
  })
})

describe('measuredChipsForLines', () => {
  const d = doc([
    item('3', 'lemons'),
    item('1 ½ (227 g) block', 'cheddar cheese'),
    item('2', 'cloves garlic'),
    item('710 ml', 'milk'),
  ])

  test('imprecise lines get a chip in step order', () => {
    const chips = measuredChipsForLines(d, ['6 cloves garlic', 'juice of ¾ lemon'], 1)
    expect(chips.map((c) => c.label)).toEqual(['measured: 3 lemons'])
    // The checklist card (ADR-0081) reads the SAME derivation split into
    // amount + name — never a second parse.
    expect(chips[0]).toMatchObject({ lineIndex: 1, quantity: '3', ingredient: 'lemons' })
  })

  test('a plural step line still yields a chip (qodo 4128519653)', () => {
    // "juice of 2 lemons" is imprecise (the 2 is not the line item count)
    // and must pick up the "3 lemons" line item.
    expect(measuredChipsForLines(d, ['juice of 2 lemons'], 1).map((c) => c.label)).toEqual([
      'measured: 3 lemons',
    ])
  })

  test('lines that already carry a parseable amount get no chip', () => {
    expect(measuredChipsForLines(d, ['2 cloves garlic', '710 ml milk', '¾ (227 g) block cheddar cheese'], 1)).toEqual([])
  })

  test('two imprecise ingredients on one line yield two chips', () => {
    const chips = measuredChipsForLines(d, ['juice of ¾ lemon and a splash of milk'], 1)
    expect(chips.map((c) => c.label)).toEqual(['measured: 3 lemons', 'measured: 710 ml milk'])
  })

  test('scaling applies to the chip, not the authored line', () => {
    expect(measuredChipsForLines(d, ['juice of ¾ lemon'], 2).map((c) => c.label)).toEqual([
      'measured: 6 lemons',
    ])
  })

  test('no line items → no chips, and nothing is invented', () => {
    expect(measuredChipsForLines(doc([]), ['a potato'], 1)).toEqual([])
    expect(measuredChipsForLines(d, ['a potato'], 1)).toEqual([])
  })

  /* ---------- ADR-0047: the chip localizes, the doc does not ---------- */

  test('imperial localizes the chip quantity; metric leaves it canonical', () => {
    // 710 ml → 24.0 fl oz, a bare unit (no container annotation).
    expect(measuredChipsForLines(d, ['a splash of milk'], 1, 'imperial').map((c) => c.label)).toEqual([
      'measured: 24 fl oz milk',
    ])
    // The default argument is metric = today's text, unchanged.
    expect(measuredChipsForLines(d, ['a splash of milk'], 1).map((c) => c.label)).toEqual([
      'measured: 710 ml milk',
    ])
  })

  test('a count chip (lemons) is untouched by the unit system', () => {
    expect(measuredChipsForLines(d, ['juice of ¾ lemon'], 1, 'imperial').map((c) => c.label)).toEqual([
      'measured: 3 lemons',
    ])
  })

  test('a container chip localizes its ANNOTATION and keeps the count', () => {
    const cheese = doc([item('1 ½ (227 g) block', 'cheddar cheese')])
    // The head keeps the AUTHORED fraction (`1 ½`), not a flattened `1.5`:
    // only the annotation converted, so the count it sits next to is
    // untouched (ADR-0047, "parse what parses, keep the rest verbatim").
    expect(measuredChipsForLines(cheese, ['a slab of cheddar cheese'], 1, 'imperial').map((c) => c.label)).toEqual([
      'measured: 1 ½ (8 oz) block cheddar cheese',
    ])
  })
})

describe('checklistChipsForLines (ADR-0103: the detail lines ARE the checklist)', () => {
  const precise = doc([
    { ...item('6', 'carrots'), id: 71 },
    { ...item('3 bunches', 'kale'), id: 72 },
  ])

  test('all-precise step lines produce checkable rows (recipe 5995 shape)', () => {
    const lines = ['6 medium carrots', '3 bunches kale']
    // The narrow ADR-0022 derivation still renders nothing for these.
    expect(measuredChipsForLines(precise, lines, 1)).toEqual([])
    const chips = checklistChipsForLines(precise, lines, 1)
    expect(chips.map((c) => c.label)).toEqual(['measured: 6 carrots', 'measured: 3 bunches kale'])
    expect(chips.map((c) => c.lineIndex)).toEqual([0, 1])
    // itemId bridges a step row to the prep-card row (decision 3b).
    expect(chips.map((c) => c.itemId)).toEqual([71, 72])
  })

  test('an unmatched line stays prose — no invented amount, no row', () => {
    expect(checklistChipsForLines(precise, ['a pinch of hope'], 1)).toEqual([])
  })

  test('the amount still scales and the base-name key stays stable', () => {
    const base = doc([{ ...item('6', 'carrots'), id: 71 }])
    const restricted = doc([{ ...item('6', 'purple carrots'), id: 71 }])
    const chip = checklistChipsForLines(restricted, ['6 medium carrots'], 2, 'dual', base)[0]
    expect(chip.quantity).toBe('12')
    expect(chip.ingredient).toBe('purple carrots')
    expect(chip.keyIngredient).toBe('carrots')
  })

  test("household docs use the detail line's own amount, catalog docs do not", () => {
    const split = {
      ...doc([{ ...item('1000 g', 'all-purpose flour'), id: 900002001 }], 25),
      id: 900002,
    } as RecipeDoc
    const lines = ['800 g all-purpose flour', '200 g all-purpose flour']
    expect(checklistChipsForLines(split, lines, 1).map((c) => c.quantity)).toEqual([
      '800 g',
      '200 g',
    ])
    // The identity stays on the line item, so ticks do not move.
    expect(checklistChipsForLines(split, lines, 1).map((c) => c.itemId)).toEqual([
      900002001,
      900002001,
    ])
    // Catalog docs (id < 900000) keep ADR-0103's line-item-total behavior.
    const catalog = {
      ...split,
      id: 5995,
    } as RecipeDoc
    expect(checklistChipsForLines(catalog, lines, 1).map((c) => c.quantity)).toEqual([
      '1000 g',
      '1000 g',
    ])
  })
})

describe('checklistChipsForLines match fallbacks (PR #133 generalized guarantee)', () => {
  test('a trailing-qualifier item name matches its base name (recipe 4968 ginger)', () => {
    const d = doc([{ ...item('3 (2 ½ cm) pieces', 'ginger root'), id: 63911 }])
    const chips = checklistChipsForLines(d, ['3 (2 ½ cm) pieces ginger'], 1)
    expect(chips.map((c) => c.ingredient)).toEqual(['ginger root'])
    // The amount is the line item's measured quantity, unchanged and honest.
    expect(chips[0].quantity).toBe('3 (2 ½ cm) pieces')
    expect(chips[0].itemId).toBe(63911)
  })

  test('an unmeasured "to taste" item renders from the line own words (recipe 4968 oil)', () => {
    const d = doc([{ ...item('', 'virgin coconut oil'), id: 63907 }])
    const chips = checklistChipsForLines(d, ['about 3 tbsp virgin coconut oil'], 1)
    expect(chips).toHaveLength(1)
    // Verbatim line words — never an invented amount — and the identity that
    // keeps the ADR-0103 tick stable.
    expect(chips[0]).toMatchObject({
      quantity: 'about 3 tbsp',
      ingredient: 'virgin coconut oil',
      itemId: 63907,
      keyIngredient: 'virgin coconut oil',
    })
  })

  /**
   * CodeRabbit PRRT_kwDOUce2Ss7CnUwC: `heavy` is the candidate item's OWN
   * modifier, not a different ingredient. Rejecting the `cream`/`heavy`
   * shortened spellings erased recipe 13323's checklist row entirely.
   */
  test('a modifier from the candidate item does not block its own mention (recipe 13323)', () => {
    const d = doc([{ ...item('355 ml', 'heavy whipping cream'), id: 13323 }])
    expect(
      matchLineItems('118 ml (½ cup) heavy cream', d.line_items).map((i) => i.ingredient_name),
    ).toEqual(['heavy whipping cream'])
    const chips = checklistChipsForLines(d, ['118 ml (½ cup) heavy cream'], 1)
    expect(chips.map((c) => c.itemId)).toEqual([13323])
    expect(chips[0]?.ingredient).toBe('heavy whipping cream')
  })

  test('NEGATIVE: a shortened fragment matching two items yields no row', () => {
    const d = doc([
      { ...item('3 (2 ½ cm) pieces', 'ginger root'), id: 1 },
      { ...item('1 tsp', 'ginger powder'), id: 2 },
    ])
    expect(checklistChipsForLines(d, ['add ginger'], 1)).toEqual([])
  })

  test('a shared modifier never claims a different ingredient (recipe 10018)', () => {
    const d = doc([item('1 ½ (398 ml) cans', 'coconut milk')])
    expect(checklistChipsForLines(d, ['3 tbsp coconut oil'], 1)).toEqual([])
    // A standalone shortened name still matches: `ginger root` -> `ginger`.
    const ginger = doc([{ ...item('3 (2 ½ cm) pieces', 'ginger root'), id: 63911 }])
    expect(checklistChipsForLines(ginger, ['3 (2 ½ cm) pieces ginger'], 1)[0]?.itemId).toBe(63911)
  })

  test('black pepper does not become bell pepper or red onion', () => {
    const d = doc([
      item('3', 'yellow bell peppers'),
      item('1 ½ medium', 'red onions'),
      item('', 'black pepper'),
    ])
    expect(checklistChipsForLines(d, ['½ tsp black pepper'], 1)).toEqual([])
  })

  test('a precise line with an unmeasured item keeps its prose (no row)', () => {
    // The catalog's normal "to taste" salt/spice rows: the prose already IS
    // the amount, so the row must not duplicate it (probe regression guard).
    const d = doc([{ ...item('', 'salt'), id: 18 }])
    expect(checklistChipsForLines(d, ['¾ tsp salt'], 1)).toEqual([])
  })
})
