import { describe, expect, test } from 'bun:test'
import { Apple } from '@lucide/vue'
import { aisleIcon } from './aisleRole'
import { STORE_SECTIONS, bucketFor } from './sections'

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
