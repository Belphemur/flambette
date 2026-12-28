import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Apple } from '@lucide/vue'
import { aisleIcon } from './aisleRole'
import { STORE_SECTIONS, bucketFor } from './sections'

const REPO_ROOT = resolve(import.meta.dir, '..', '..')

describe('bucketFor — Fruit section (ADR-0110)', () => {
  test('fresh fruit, berries and fruit plurals land in Fruit', () => {
    for (const name of [
      'strawberries',
      'blueberries',
      'cherries',
      'Gala apples',
      'banana',
      'avocado',
      'medjool dates, pitted',
      'kiwifruit',
      'mangoes',
    ]) {
      expect(bucketFor(name), name).toBe('Fruit')
    }
  })

  test('savoury Produce look-alikes stay Produce', () => {
    for (const name of ['orange bell peppers', 'cherry tomatoes', 'grape tomatoes']) {
      expect(bucketFor(name), name).toBe('Produce')
    }
  })

  test('coconut, yuzu and the new berries land in Fruit', () => {
    expect(bucketFor('yuzu')).toBe('Fruit')
    expect(bucketFor('lingonberries')).toBe('Fruit')
    expect(bucketFor('elderberries')).toBe('Fruit')
    expect(bucketFor('coconut')).toBe('Fruit')
  })

  test('coconut products keep their own aisles', () => {
    expect(bucketFor('coconut milk')).toBe('Canned & Jarred Goods')
    expect(bucketFor('coconut oil')).toBe('Oils, Sauces & Condiments')
    expect(bucketFor('coconut water')).toBe('Beverages')
    expect(bucketFor('coconut sugar')).toBe('Baking & Spices')
    expect(bucketFor('coconut aminos')).toBe('Oils, Sauces & Condiments')
    expect(bucketFor('coconut flakes')).toBe('Nuts, Seeds & Dried Fruit')
  })

  test('derived products keep their own aisles', () => {
    expect(bucketFor('dried cranberries')).toBe('Nuts, Seeds & Dried Fruit')
    expect(bucketFor('dried apricots')).toBe('Nuts, Seeds & Dried Fruit')
    expect(bucketFor('frozen blueberries')).toBe('Frozen')
    expect(bucketFor('apple juice')).toBe('Beverages')
    expect(bucketFor('lemon juice')).toBe('Beverages')
    expect(bucketFor('apple cider vinegar')).toBe('Oils, Sauces & Condiments')
    expect(bucketFor('candied cherries')).toBe('Candy')
  })

  test('STORE_SECTIONS is 32 long with Fruit right after Produce', () => {
    expect(STORE_SECTIONS).toHaveLength(32)
    expect(STORE_SECTIONS.indexOf('Produce')).toBe(0)
    expect(STORE_SECTIONS.indexOf('Fruit')).toBe(1)
  })

  test('Fruit has its own Apple glyph and aisle hue', () => {
    expect(aisleIcon('Fruit')).toEqual({ glyph: Apple, className: 'text-aisle-fruit' })
  })
})

describe('bucketFor — review regressions (ADR-0110)', () => {
  test('truncated -ie nameKeys (the grocery nameKey rule) still land in Fruit', () => {
    // The planner classifies nameKeys, not display names: strawberries -> strawberrie.
    for (const key of [
      'strawberrie',
      'blueberrie',
      'raspberrie',
      'blackberrie',
      'cherrie',
      'cranberrie',
      'gooseberrie',
      'mulberrie',
      'elderberrie',
      'lingonberrie',
      'berrie',
    ]) {
      expect(bucketFor(key), key).toBe('Fruit')
    }
  })

  test('currants are the dried Zante kind and stay with dried fruit', () => {
    expect(bucketFor('currant')).toBe('Nuts, Seeds & Dried Fruit')
    expect(bucketFor('currants')).toBe('Nuts, Seeds & Dried Fruit')
    expect(bucketFor('dried currants')).toBe('Nuts, Seeds & Dried Fruit')
  })

  test('date syrup keeps its sweetener aisle instead of falling to Other', () => {
    expect(bucketFor('date syrup')).toBe('Nut Butters, Honey & Jams')
  })

  test('the derived-product guard matches plural product forms', () => {
    expect(bucketFor('blackcurrant juice')).toBe('Beverages')
    expect(bucketFor('blackcurrant juices')).toBe('Beverages')
  })

  test('dairy products stay Dairy even when a fruit word is present', () => {
    expect(bucketFor('goat cheese with cranberries')).toBe('Dairy, Cheese & Eggs')
    expect(bucketFor('yoghurt with blueberries')).toBe('Dairy, Cheese & Eggs')
    expect(bucketFor('yogurt with blueberries')).toBe('Dairy, Cheese & Eggs')
  })

  test('bucketFor parity with the Python mirror', () => {
    // The data goldens only compare a fresh PYTHON build against the committed
    // JSON — a TypeScript-only classifier edit is invisible to them. This runs
    // BOTH bucket functions over every catalog + index name and requires zero
    // disagreements.
    const names = new Set<string>()
    const index = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'public/data/ingredients.json'), 'utf8'),
    ) as { ingredients: Array<{ name: string; nameKey: string }> }
    for (const row of index.ingredients) {
      names.add(row.name)
      names.add(row.nameKey)
    }
    const builder = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'public/data/builder_data.json'), 'utf8'),
    ) as { variant_meta?: Array<{ ingredient_names?: string[] }> }
    for (const meta of builder.variant_meta ?? []) {
      for (const n of meta.ingredient_names ?? []) names.add(n)
    }
    for (const sample of [
      'currants',
      'dried currants',
      'blackcurrant juices',
      'goat cheese with cranberries',
      'yoghurt with blueberries',
      'date syrup',
      'strawberrie',
    ]) names.add(sample)
    const sorted = [...names].sort()
    const py = JSON.parse(
      execFileSync(
        'python3',
        [
          '-c',
          'import json,sys; sys.path.insert(0,"scripts"); import extract_ingredients as m; ' +
            'print(json.dumps([m.bucket_for(n) for n in json.load(sys.stdin)]))',
        ],
        {
          cwd: REPO_ROOT,
          input: JSON.stringify(sorted),
          encoding: 'utf8',
        },
      ),
    ) as string[]
    const mismatches: string[] = []
    sorted.forEach((n, i) => {
      const ts = bucketFor(n)
      if (ts !== py[i]) mismatches.push(`${n}: ts=${ts} py=${py[i]}`)
    })
    expect(mismatches).toEqual([])
    expect(sorted.length).toBeGreaterThan(1000)
  })
})
