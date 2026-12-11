import { beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { normalizeSubstitutionChoices, useSubstitutionChoicesStore } from './substitutionChoices'
import type { SwapGroup } from '../lib/restrictions'

const offered: SwapGroup[] = [
  {
    from: 'butter, unsalted',
    swaps: [
      { to: 'virgin coconut oil', quantityRule: 'verbatim', count: 23 },
      { to: 'extra virgin olive oil', quantityRule: 'verbatim', count: 9 },
      {
        to: 'margarine, unsalted',
        quantityRule: 'verbatim',
        count: 0,
        curated: true,
        restrictions: ['dairy-free'],
      },
    ],
  },
]

beforeEach(() => {
  setActivePinia(createPinia())
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  }
})

describe('normalizeSubstitutionChoices (ADR-0108 funnel)', () => {
  test('re-derives the base key and keeps the display spelling', () => {
    expect(normalizeSubstitutionChoices({ 'Butter, Unsalted': '  margarine, unsalted  ' })).toEqual({
      'butter, unsalted': 'margarine, unsalted',
    })
  })

  test('drops invalid shapes, empty keys and empty choices', () => {
    expect(normalizeSubstitutionChoices(null)).toEqual({})
    expect(normalizeSubstitutionChoices('garbage')).toEqual({})
    expect(normalizeSubstitutionChoices({ ' ': 'x', butter: 42 })).toEqual({})
  })

  test('drops a base name or substitute no longer offered when the artifact is supplied', () => {
    const normalized = normalizeSubstitutionChoices(
      {
        'butter, unsalted': 'margarine, unsalted',
        'retired ingredient': 'old substitute',
        'whole milk': 'almond milk, unsweetened',
      },
      offered,
    )
    expect(normalized).toEqual({ 'butter, unsalted': 'margarine, unsalted' })
  })
})

describe('useSubstitutionChoicesStore', () => {
  test('set and clear keep the default out of the map', () => {
    const store = useSubstitutionChoicesStore()
    store.setChoice('Butter, Unsalted', 'margarine, unsalted')
    expect(store.choiceFor('butter, unsalted')).toBe('margarine, unsalted')
    store.clearChoice('butter, unsalted')
    expect(store.map).toEqual({})
  })

  test('replaceAll runs the funnel on adoption/backup import', () => {
    const store = useSubstitutionChoicesStore()
    store.replaceAll({ 'BUTTER, UNSALTED': 'margarine, unsalted', stale: 'x' }, offered)
    expect(store.map).toEqual({ 'butter, unsalted': 'margarine, unsalted' })
  })
})
