import { describe, expect, test } from 'bun:test'
import { checklistChipsForLines } from './measuredAmounts'
import { scaleSteps } from './recipe'
import { USER_RECIPE_ID_BASE } from './userRecipes'
import type { LineItem, RecipeDoc } from './types'

/**
 * ADR-0022/0103: in a household recipe the per-step detail line carries its
 * OWN measured amount (the line item is a total split across steps). The
 * shared `scaleSteps` vocabulary is the ONE scaler for those amounts: both
 * callers pass ALREADY-scaled details, so the checklist extracts that text
 * verbatim and never scales a second time.
 */
function userDoc(lineItems: LineItem[], servingCount = 25): RecipeDoc {
  return {
    id: USER_RECIPE_ID_BASE + 2,
    serving_count: servingCount,
    line_items: lineItems,
    instructions: [
      {
        id: 1,
        primary_message: 'First flour amount',
        secondary_message: '800 g all-purpose flour\n75 g fresh baker\'s yeast\n50 g granulated sugar\n2 large eggs\n2 tsp salt\n½ tsp baking soda',
      },
    ],
  } as unknown as RecipeDoc
}

describe('household per-step amounts share the step scaler', () => {
  test('the household id band is the gate', () => {
    expect(USER_RECIPE_ID_BASE).toBe(900_000)
    expect(userDoc([]).id).toBeGreaterThanOrEqual(USER_RECIPE_ID_BASE)
  })

  test('already-scaled detail amounts are copied, not scaled twice', () => {
    const doc = userDoc([
      { id: 900002001, quantity: '1000 g', ingredient_name: 'all-purpose flour' },
      { id: 900002009, quantity: '2 tsp', ingredient_name: 'salt' },
      { id: 900002011, quantity: '½ tsp', ingredient_name: 'baking soda' },
    ])
    for (const [factor, flour, salt] of [
      [0.8, '640 g', '1 ¾ tsp'],
      [1, '800 g', '2 tsp'],
      [1.2, '960 g', '2 ¼ tsp'],
    ] as const) {
      const details = scaleSteps(doc, factor)[0]!.details
      expect(details[0]).toBe(`${flour} all-purpose flour`)
      expect(details[4]).toBe(`${salt} salt`)
      const chips = checklistChipsForLines(doc, details, factor)
      // The unit stays with the amount; only the ingredient name is stripped.
      expect(chips.map((c) => c.quantity)).toEqual([flour, salt, '½ tsp'])
    }
  })

  test('at the authored servings the amounts are verbatim', () => {
    const doc = userDoc([{ id: 900002001, quantity: '1000 g', ingredient_name: 'all-purpose flour' }])
    const details = scaleSteps(doc, 1)[0]!.details
    expect(details[0]).toBe('800 g all-purpose flour')
    expect(checklistChipsForLines(doc, details, 1)[0]?.quantity).toBe('800 g')
  })
})
