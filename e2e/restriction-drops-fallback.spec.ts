/**
 * ADR-0106: dictionary drops are archival data, not a display rule.
 *
 * The nightshade-free dictionary's global drop list carries the chicken line
 * from ONE upstream rework (recipe 4313). Applying it to recipe 13803 (which
 * upstream never reworked for nightshade-free) hid its chicken. The per-recipe
 * events entry is the only path allowed to hide a line: 4313 still renders
 * upstream's tofu rework, 13803 keeps every base line.
 *
 * Both recipes ship in the offline catalog. All restriction files are local
 * static assets — `blockExternalRequests` / `expectZeroMealimeRequests` still
 * enforce that no mealime.com host is ever touched.
 */
import { expect, test, type Page } from '@playwright/test'
import { blockExternalRequests, expectZeroMealimeRequests } from './helpers'

const CHICKEN = /chicken breasts, boneless skinless/i
const TOFU = /extra firm tofu/i

async function activateNightshadeFree(page: Page) {
  await page.goto('/settings')
  const chip = page.getByTestId('restriction-chip-nightshade-free')
  // Wait for the exact artifacts that supply the global drop and the exact
  // per-recipe rework: asserting before they arrive would test the pre-load
  // identity render, not the contract under test.
  const swapsLoaded = page.waitForResponse(
    (r) => r.url().includes('/data/restrictions/swaps.json') && r.ok(),
  )
  const eventsLoaded = page.waitForResponse(
    (r) => r.url().includes('/data/restrictions/events/nightshade-free.json') && r.ok(),
  )
  await chip.click()
  await expect(chip).toHaveAttribute('aria-pressed', 'true')
  await Promise.all([swapsLoaded, eventsLoaded])
}

async function openDetail(page: Page, variantId: number) {
  // Navigation reloads the app: the restriction index is rebuilt and both
  // ladder files are fetched again. Wait for them BEFORE asserting rows,
  // or the base render passes even under the old dictionary-drop rule.
  const swapsReloaded = page.waitForResponse(
    (r) => r.url().includes('/data/restrictions/swaps.json') && r.ok(),
  )
  const eventsReloaded = page.waitForResponse(
    (r) => r.url().includes('/data/restrictions/events/nightshade-free.json') && r.ok(),
  )
  await page.goto(`/recipe/${variantId}`)
  await Promise.all([swapsReloaded, eventsReloaded])
  await expect(page.getByTestId('detail-title')).toBeVisible()
  // Meta renders before the async recipe doc (cooked-pill.spec pitfall).
  await expect(page.getByTestId('detail-ingredient-row').first()).toBeVisible()
}

test.beforeEach(async ({ page }) => {
  await blockExternalRequests(page)
})

test.afterEach(async ({ page }) => {
  await expectZeroMealimeRequests(page)
})

test('recipe 13803 keeps its chicken under nightshade-free (ADR-0106)', async ({ page }) => {
  await activateNightshadeFree(page)
  await openDetail(page, 13803)

  // Variant 13803 = upstream recipe_id 1607: NO events entry, but the global
  // drop list contains this exact ingredient. It must still render.
  const rows = page.getByTestId('detail-ingredient-row').filter({ hasText: CHICKEN })
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toBeVisible()
})

test('recipe 4313 still renders upstream\'s tofu rework under nightshade-free', async ({ page }) => {
  await activateNightshadeFree(page)
  await openDetail(page, 40172)

  // Variant 40172 = upstream recipe_id 4313, whose OWN events entry drops the
  // chicken and adds tofu. The events path is untouched by ADR-0106.
  // Locator assertions retry until the events rework lands: the response
  // can arrive a tick before Vue repaints the row list.
  const rows = page.getByTestId('detail-ingredient-row')
  await expect(rows.filter({ hasText: TOFU })).toHaveCount(1)
  await expect(rows.filter({ hasText: CHICKEN })).toHaveCount(0)
  await expect(rows.filter({ hasText: /Worcestershire sauce/i })).toHaveCount(0)
})
