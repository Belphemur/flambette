import { describe, expect, test } from 'bun:test'
import { checklistChipsForLines, measuredChipsForLines } from './measuredAmounts'
import { eventsDocView, restrictedDocView, type LadderIndex } from './restrictions'
import type { LineItem, RecipeDoc } from './types'
import { usedIngredientKey } from './usedIngredients'
import { USER_RECIPE_ID_BASE } from './userRecipes'

const item = (quantity: string, ingredient_name: string): LineItem => ({
  id: 0,
  quantity,
  ingredient_name,
})

const doc = (line_items: LineItem[], serving_count = 6): RecipeDoc =>
  ({ id: 1, line_items, serving_count } as unknown as RecipeDoc)

describe('usedIngredientKey (ADR-0103)', () => {
  const recipe = doc([item('3', 'lemons'), item('1 ½ (227 g) block', 'cheddar cheese')])

  test('the ONE shape is stepIndex:lineIndex:ingredient-nameKey', () => {
    const chip = measuredChipsForLines(recipe, ['juice of ¾ lemon'], 1)[0]
    expect(chip).toBeDefined()
    expect(usedIngredientKey(2, chip)).toBe('2:0:lemon')
  })

  test('the rendered quantity never enters the key (live servings scaling)', () => {
    const atSix = measuredChipsForLines(recipe, ['juice of ¾ lemon'], 1, 'metric')[0]
    const atTwelve = measuredChipsForLines(recipe, ['juice of ¾ lemon'], 2, 'imperial')[0]
    expect(atSix.quantity).not.toBe(atTwelve.quantity)
    expect(usedIngredientKey(3, atSix)).toBe(usedIngredientKey(3, atTwelve))
  })

  test('step and detail-line indices keep distinct claims apart', () => {
    const chip = measuredChipsForLines(recipe, ['juice of ¾ lemon'], 1)[0]
    expect(usedIngredientKey(3, chip)).not.toBe(usedIngredientKey(4, chip))

    const lines = measuredChipsForLines(recipe, ['juice of ¾ lemon', 'zest of a lemon'], 1)
    expect(lines).toHaveLength(2)
    expect(usedIngredientKey(1, lines[0])).not.toBe(usedIngredientKey(1, lines[1]))
  })

  test('plural spellings of the same ingredient share one key', () => {
    const singular = measuredChipsForLines(doc([item('3', 'lemon')]), ['juice of ¾ lemon'], 1)[0]
    const plural = measuredChipsForLines(doc([item('3', 'lemons')]), ['juice of ¾ lemon'], 1)[0]
    expect(usedIngredientKey(0, singular)).toBe(usedIngredientKey(0, plural))
  })

  test('a restriction swap changes the DISPLAY name but never the key', () => {
    const base = doc([item('3', 'lemon juice')])
    const index: LadderIndex = {
      restrictions: [],
      swaps: [{ from: 'lemon juice', swaps: [{ to: 'lemon', quantityRule: 'global', count: 1 }] }],
      drops: {},
      removed: new Map(),
      pairs: new Map(),
      events: new Map(),
    }
    const restricted = restrictedDocView(base, index, {}, [1])
    const lines = ['add lemon juice to taste']
    const baseChip = measuredChipsForLines(base, lines, 1)[0]
    const viewChip = measuredChipsForLines(restricted, lines, 1, 'dual', base)[0]

    expect(baseChip).toBeDefined()
    expect(viewChip).toBeDefined()
    // The card shows the substituted name, but the tick follows the BASE
    // line item identity: toggling a restriction cannot orphan a tick.
    expect(viewChip.ingredient).toBe('lemon')
    expect(viewChip.keyIngredient).toBe('lemon juice')
    expect(usedIngredientKey(5, viewChip)).toBe(usedIngredientKey(5, baseChip))
  })

  test('an added substitute keys on itself, never on a dropped base id', () => {
    const base = {
      ...doc([
        { id: 0, quantity: '3', ingredient_name: 'lemons' },
        { id: 1, quantity: '1', ingredient_name: 'butter' },
      ]),
      recipe_id: 100,
    } as RecipeDoc
    const index: LadderIndex = {
      restrictions: [],
      swaps: null,
      drops: {},
      removed: new Map(),
      pairs: new Map(),
      events: new Map([
        ['gluten-free', { '100': { d: ['butter'], a: [['coconut oil', '2 tbsp']] } }],
      ]),
    }
    const view = eventsDocView(base, index, [1])
    expect(view).not.toBeNull()
    const chip = measuredChipsForLines(view!, ['a splash of coconut oil'], 1, 'dual', base)[0]
    expect(chip).toBeDefined()
    // The dropped highest-id base line is butter; the added line must not
    // inherit its id (and therefore its key identity).
    expect(chip.ingredient).toBe('coconut oil')
    expect(chip.keyIngredient).toBe('coconut oil')
    expect(usedIngredientKey(0, chip)).toBe('0:0:coconut oil')
  })
})

/* ---------- ADR-0103 keys under a household recipe's Dairy-Free view ---------- */

describe('household 900002 checklist under a restriction', () => {
  const fs = require('fs')
  const path = require('path')
  const payload = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'public/data/user_recipes.json'), 'utf-8'),
  )
  const base: RecipeDoc = payload.recipes.find((r: any) => r.meta.id === 900002).doc
  const index: LadderIndex = {
    restrictions: [],
    swaps: JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'public/data/restrictions/swaps.json'), 'utf-8'),
    ).swaps,
    drops: {},
    removed: new Map(),
    pairs: new Map(),
    events: new Map(),
  }

  test('the real base doc is in the household id band', () => {
    expect(base.id).toBe(900002)
    expect(base.id).toBeGreaterThanOrEqual(USER_RECIPE_ID_BASE)
  })

  test('step rows show the swapped names but keep the base-name check key', () => {
    const view = restrictedDocView(base, index, {}, [2])
    const details = ['500 g butter, unsalted', '250 ml whole milk']
    const baseChips = checklistChipsForLines(base, details, 1, 'dual', base)
    const viewChips = checklistChipsForLines(view, details, 1, 'dual', base)
    expect(viewChips.map((c) => c.ingredient)).toEqual([
      'virgin coconut oil', 'almond milk, unsweetened',
    ])
    expect(viewChips.map((c) => c.keyIngredient)).toEqual(['butter, unsalted', 'whole milk'])
    expect(viewChips.map((c) => usedIngredientKey(3, c))).toEqual(
      baseChips.map((c) => usedIngredientKey(3, c)),
    )
  })

  test('the curated choice is shown in the checklist and keeps the BASE identity', () => {
    const view = restrictedDocView(base, index, { 'butter, unsalted': 'margarine, unsalted' }, [2])
    const details = ['500 g butter, unsalted', '250 ml whole milk']
    const baseChips = checklistChipsForLines(base, details, 1, 'dual', base)
    const viewChips = checklistChipsForLines(view, details, 1, 'dual', base)
    expect(viewChips.map((c) => c.ingredient)).toEqual([
      'margarine, unsalted', 'almond milk, unsweetened',
    ])
    // The row matches on the BASE name by line id (measuredAmounts.ts's
    // household match fix), while the label displays the resolved name.
    expect(viewChips.map((c) => c.keyIngredient)).toEqual(['butter, unsalted', 'whole milk'])
    expect(viewChips.map((c) => usedIngredientKey(3, c))).toEqual(
      baseChips.map((c) => usedIngredientKey(3, c)),
    )
  })
})
