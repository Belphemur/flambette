/**
 * Measured amounts under the cooking step text (ADR-0022).
 *
 * The step text is authored prose: "juice of ¾ lemon", "zest and juice
 * from 1 ½ lemon", "about 3 tbsp extra virgin olive oil". When the
 * step's own quantity cannot be parsed as a leading amount, the MEASURED
 * quantity lives in `doc.line_items` (e.g. `3 lemons`) — that is the
 * "it just says *a potato*" fix, surfaced as a subdued chip instead of
 * invented prose.
 *
 * Hard rules:
 * - NEVER invent a quantity. A row exists ONLY when a line item matched
 *   the detail line. The amount is the line item's measured quantity when it
 *   has one; when it does not (a snapshot-style "to taste" row) an IMPRECISE
 *   line falls back to its OWN amount words verbatim (ADR-0103 addendum
 *   2026-12-09), and a precise line keeps its prose. A line with no match
 *   simply shows nothing.
 * - ADR-0022's original narrow rule (imprecise prose only) stays in
 *   `measuredChipsForLines`; ADR-0103's interactive checklist widens it to
 *   every matched line via `checklistChipsForLines`.
 * - For HOUSEHOLD recipes only, a matched detail line that carries its own
 *   leading amount wins over the line-item total (ADR-0022's per-step
 *   measured contract): a user recipe splits one line item across steps
 *   (800 g + 200 g + 200 g flour out of a 1000 g line item), and the line
 *   item's total is NOT the amount used by that step. Both callers hand us
 *   lines that ALREADY passed through `scaleSteps`; the amount is extracted
 *   verbatim, never scaled a second time. Catalog docs keep ADR-0103's
 *   line-item-total behavior byte-for-byte.
 * - Container units take ADR-0017's path (ceil-merged, not divided);
 *   spoon/count units keep ADR-0009's linear (seasoning-aware) scaling.
 *   Both are imported, never re-implemented here.
 */

import { containerContribution, formatContainerQuantity, parseContainerQuantity } from './containers'
import { nameKey } from './grocery'
import { formatMetricAmount, parseQuantity } from './quantity'
import { scaleSeasoningAware } from './recipe'
import { localizeQuantity, type UnitSystem } from './units'
import type { LineItem, RecipeDoc } from './types'
import { USER_RECIPE_ID_BASE } from './userRecipes'

export interface MeasuredChip {
  /** Index of the step's detail line this chip belongs to. */
  lineIndex: number
  /** `measured: 3 lemons` */
  label: string
  /** The measured, scaled quantity on its own — the checklist card's
   * bold mono amount (ADR-0081). Same derivation as `label`, only split. */
  quantity: string
  /** The matched ingredient name, verbatim from the line item (DISPLAY). */
  ingredient: string
  /** The matched line item's id — links a step row to the prep-card row. */
  itemId: number
  /**
   * BASE ingredient name for the persisted used-check key (ADR-0103).
   * Restriction views rewrite `ingredient` for display; the identity stays
   * on the base line item so a toggled restriction cannot orphan a tick.
   * Equals `ingredient` when no base doc is supplied.
   */
  keyIngredient: string
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * True when `name` is mentioned in `line` at a word boundary, compared
 * through `nameKey` so "lemon"/"lemons" and "tomato"/"tomatoes" match.
 *
 * The pattern is plural-tolerant on BOTH sides (qodo phase 18):
 * nameKey singularizes the ingredient name, but the authored step line
 * may still carry the plural — "juice of 2 lemons" must match a line
 * item named "lemon" (key `lemon`, pattern `\blemon(?:e?s)?\b`). The
 * optional `(?:e?s)?` never widens the match past a word boundary, so
 * "chick" still does not match "chicken".
 */
export function mentionsIngredient(line: string, name: string): boolean {
  const key = nameKey(name)
  if (key.length < 2) return false
  return new RegExp(`\\b${escapeRegExp(key)}(?:e?s)?\\b`, 'i').test(line)
}

/**
 * A detail line is "imprecise" when it does NOT start with a parseable
 * amount — "juice of ¾ lemon" (a real measurement, just not a leading
 * one, is still precise enough to read on its own) versus
 * "zest and juice from 1 ½ lemon" (the number is not the quantity).
 */
function isImpreciseLine(line: string): boolean {
  return parseQuantity(line) === null
}

/**
 * Distinct food nouns that turn an adjacent shortened candidate into a
 * different ingredient phrase (`coconut` + `oil` is not `coconut milk`).
 * The recipe's own line items are the primary lexicon; this small tail set
 * covers an adjacent food with no line item of its own (a step that says
 * `coconut oil` in a recipe that only lists `coconut milk`).
 */
const DISTINCT_FOOD_NOUNS: ReadonlySet<string> = new Set([
  'oil', 'milk', 'butter', 'cheese', 'cream', 'sugar', 'flour', 'sauce',
  'vinegar', 'water', 'juice', 'broth', 'powder', 'extract', 'syrup',
  'dressing', 'yogurt', 'bread', 'rice', 'honey',
])

/**
 * A shortened spelling is only a REAL mention when it stands on its own in
 * the detail line. A word from ANOTHER ingredient in this recipe
 * immediately before/after the candidate turns the span into a different
 * ingredient phrase: `coconut` next to `milk` is not `virgin coconut oil`,
 * and `pepper` next to `black` is not `yellow bell peppers`. The candidate
 * item's OWN modifiers are exempt (CodeRabbit PRRT_kwDOUce2Ss7CnUwC): in
 * `118 ml (½ cup) heavy cream`, `heavy` belongs to `heavy whipping cream`
 * and must not disqualify its `cream` head noun. This keeps valid
 * standalone matches (`ginger root` → `ginger`, `zucchini squash` →
 * `zucchini`).
 */
function embeddedInOtherIngredient(
  line: string,
  candidate: string,
  item: LineItem,
  items: readonly LineItem[],
): boolean {
  const key = nameKey(candidate)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (key.length < 2) return true
  const at = new RegExp(`\\b${escapeRegExp(key)}(?:e?s)?\\b`, 'i').exec(line)
  if (!at) return true
  const words = new Set<string>()
  for (const word of DISTINCT_FOOD_NOUNS) words.add(word)
  for (const item of items) {
    for (const word of nameKey(item.ingredient_name).split(/\s+/)) {
      if (word.length >= 3) words.add(word)
    }
  }
  const ownWords = new Set(
    nameKey(item.ingredient_name).split(/\s+/).filter((word) => word.length >= 3),
  )
  const isOtherIngredientWord = (word: string): boolean =>
    word.length >= 3 && words.has(word) && !ownWords.has(word)
  const adjacent = (fragment: string): string =>
    nameKey(fragment.trim().split(/[\s,;:()–—-]+/u).filter(Boolean).at(-1) ?? '')
  const before = adjacent(line.slice(0, at.index))
  const after = nameKey(
    line.slice(at.index + at[0].length).trim().split(/[\s,;:()–—-]+/u).filter(Boolean)[0] ?? '',
  )
  return isOtherIngredientWord(before) || isOtherIngredientWord(after)
}

/**
 * Name spellings one line item may legitimately be referred to by, most
 * specific first: the full name, then a trailing-qualifier-stripped base
 * name (`ginger root` → `ginger`, `brown lentils, dried` → `brown
 * lentils`), then the head noun (`russet potato` → `potato`). Punctuation
 * folds to spaces so `cumin, ground` also offers `cumin`. Used both to
 * match a step line and to strip the matched name back out of it.
 */
function nameCandidates(name: string): string[] {
  const key = nameKey(name)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!key) return []
  const words = key.split(' ')
  const out: string[] = []
  const add = (token: string) => {
    if (token.length >= 3 && !out.includes(token)) out.push(token)
  }
  add(key)
  for (let n = words.length - 1; n >= 1; n--) add(words.slice(0, n).join(' '))
  if (words.length > 1) add(words[words.length - 1])
  return out
}

/**
 * The line items a detail line refers to, deduplicated by ingredient.
 * Full name matches win; a shortened spelling (the head noun or a
 * trailing-qualifier-stripped base name) is only accepted when
 * UNAMBIGUOUS — otherwise we would attribute a mention to the wrong
 * ingredient.
 *
 * `allowUnmeasured` (the ADR-0103 checklist) additionally matches snapshot-
 * style "to taste" items by EXACT full name, so an imprecise line can still
 * render a row from its own words (`chipsForLines`). An exact unmeasured
 * name outranks every loose measured spelling — otherwise `coconut milk`
 * would steal `3 tbsp virgin coconut oil` (recipe 10018). The default keeps
 * ADR-0022's narrow rule: only items with a measured quantity match.
 */
export function matchLineItems(
  line: string,
  items: LineItem[],
  allowUnmeasured = false,
): LineItem[] {
  const measured = (i: LineItem) => Boolean(i.quantity.trim() && parseQuantity(i.quantity))
  const measurable = items.filter(measured)
  const dedupe = (list: LineItem[]) => {
    const seen = new Map<string, LineItem>()
    for (const item of list) seen.set(nameKey(item.ingredient_name), item)
    return [...seen.values()]
  }
  const exact = measurable.filter((i) => mentionsIngredient(line, i.ingredient_name))
  if (exact.length > 0) return dedupe(exact)
  // ADR-0103 checklist: a snapshot-style "to taste" item (no measurable
  // quantity) still earns a row when the line names it EXACTLY. This is
  // checked BEFORE the loose fallback below: an exact item name is a
  // stronger claim than a shared modifier, and the fallback must never
  // replace it with a different ingredient.
  const exactUnmeasured = allowUnmeasured
    ? items.filter(
        (i) => i.ingredient_name.trim() && !measured(i) && mentionsIngredient(line, i.ingredient_name),
      )
    : []
  if (exactUnmeasured.length > 0) return dedupe(exactUnmeasured)
  // Shortened-spelling fallback, still only when EXACTLY ONE line item
  // claims the matched spelling.
  const byToken = new Map<string, LineItem | null>()
  for (const item of measurable) {
    for (const token of nameCandidates(item.ingredient_name)) {
      if (!mentionsIngredient(line, token)) continue
      // A shortened spelling embedded in a DIFFERENT ingredient phrase is
      // not a mention of this item (recipe 10018's `coconut milk` vs
      // `virgin coconut oil`). Full names are exempt: `mentionsIngredient`
      // already checked the whole name on the measured-exact path.
      if (
        token !== nameKey(item.ingredient_name) &&
        embeddedInOtherIngredient(line, token, item, items)
      ) {
        continue
      }
      byToken.set(token, byToken.has(token) ? null : item)
    }
  }
  const found = dedupe([...byToken.values()].filter((i): i is LineItem => i !== null))
  if (found.length > 0 || !allowUnmeasured) return found
  // Loose spellings are NEVER used for an unmeasured item: with no amount
  // to check against, a head-noun guess is exactly the wrong-ingredient
  // class this function refuses.
  return dedupe(
    items.filter(
      (i) => i.ingredient_name.trim() && !measured(i) && mentionsIngredient(line, i.ingredient_name),
    ),
  )
}

/**
 * The detail line with the matched item's name stripped out — the line's
 * own amount words, verbatim. Used when the matched item carries no
 * measurable quantity, so an IMPRECISE detail line still gets a checkbox
 * row without inventing an amount (ADR-0103 owner addendum 2026-12-09).
 * A precise line keeps its prose (the prose already IS the amount).
 */
function ownLineAmount(text: string, itemName: string): string {
  const haystack = text.toLowerCase()
  let start = -1
  let end = -1
  for (const token of nameCandidates(itemName)) {
    const at = haystack.indexOf(token)
    if (at < 0) continue
    if (start < 0 || at < start || (at === start && token.length > end - start)) {
      start = at
      end = at + token.length
    }
  }
  if (start < 0) return ''
  return `${text.slice(0, start)} ${text.slice(end)}`
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:.–—-]+|[\s,;:.–—-]+$/g, '')
    .trim()
}

/** The lead amount of a detail line that has ALREADY been scaled by
 * `scaleSteps` (both surfaces pass `scaleSteps(doc, factor).details`), or
 * null when it opens with no parseable quantity (`juice of ¾ lemon`,
 * `Rise: 15 minutes`). Only the amount token — never the ingredient name —
 * is copied; re-scaling here would apply `factor` twice.
 */
function ownStepQuantity(text: string): string | null {
  const trimmed = text.trim()
  const parsed = parseQuantity(trimmed)
  if (!parsed) return null
  // `parsed.unit` is the REST after the lead amount (`tsp salt`): its
  // FIRST word is the unit, the rest is the ingredient name. Strip only
  // the name, keeping the unit and the scaled fraction glyph verbatim.
  const rest = parsed.unit.split(/\s+/).slice(1).join(' ')
  if (!rest) return trimmed
  const suffix = ` ${rest}`
  return trimmed.endsWith(suffix) ? trimmed.slice(0, -suffix.length) : trimmed
}

function stepLineIsMeasured(text: string): boolean {
  return parseQuantity(text) !== null
}

/**
 * A line item's measured quantity at the current servings factor. At the
 * authored servings the AUTHORED text is kept verbatim (ADR-0017); above
 * it, container units are ceil-merged and other units scale linearly
 * (seasoning-aware, ADR-0009).
 */
export function measuredQuantity(item: LineItem, factor: number, base: number): string | null {
  const container = parseContainerQuantity(item.quantity)
  if (container) {
    if (factor === 1) return item.quantity.trim()
    return formatContainerQuantity(
      containerContribution(container.count, factor),
      container.container,
      container.annotation,
    )
  }
  const parsed = parseQuantity(item.quantity)
  if (!parsed) return null
  if (factor === 1) return item.quantity.trim()
  // ADR-0055/0057: ONE seasoning-aware scale (recipe.ts's
  // scaleSeasoningAware) — the SAME vocabulary as the grocery sum and the
  // detail sheet, so the chip can never disagree with either surface.
  const scaled = scaleSeasoningAware(parsed.amount, base, factor, parsed.unit, item.ingredient_name)
  // ADR-0057: unit-aware rendering — integer ml/g, fraction glyphs.
  const rendered = formatMetricAmount(scaled, parsed.unit)
  return parsed.unit ? `${rendered} ${parsed.unit}` : rendered
}

/**
 * Chips for one step view: every imprecise detail line that names an
 * ingredient with a measured line item. Detail lines keep their order,
 * and a line naming TWO imprecise ingredients yields two chips.
 *
 * `system` (ADR-0047) localizes the chip's quantity for DISPLAY only —
 * the quantity itself is derived from `doc.line_items`, which stays canonical
 * metric. `dual` (the default) keeps the transform the identity.
 *
 * The `household` flag (ADR-0022): for a user-recipe doc, a matched detail
 * line that parses a leading amount supplies the chip's quantity verbatim.
 * Callers pass lines already scaled by `scaleSteps`, so the same grammar is
 * shared by construction — no second scaling here. The matched line item
 * still supplies the name, id and base identity, so a tick keeps its
 * `stepIndex:lineIndex:base-nameKey` key.
 */
function chipsForLines(
  doc: RecipeDoc,
  detailLines: readonly string[],
  factor: number,
  system: UnitSystem,
  baseDoc: RecipeDoc | undefined,
  impreciseOnly: boolean,
  household = false,
): MeasuredChip[] {
  const items = doc.line_items ?? []
  if (items.length === 0) return []
  // Restriction views preserve the base line item IDs (drops remove rows,
  // swaps only rename them). Recover the ORIGINAL name by id so the ADR-0103
  // key is stable under a dietary-restriction toggle. Added lines have no
  // base id and key on their own name. Step prose is AUTHENTIC (ADR-0056
  // decision 5): it still names the base ingredient, so matching uses that
  // spelling while the chip DISPLAYS the swapped line name. Without this, a
  // butter step under Dairy-Free either loses its row or matches the loose
  // `butter` token of an unrelated `natural almond butter` line — a
  // household waffle showed `500 g natural almond butter`.
  const baseNames = new Map<number, string>()
  for (const li of baseDoc?.line_items ?? []) {
    baseNames.set(li.id, li.ingredient_name.trim())
  }
  // Object identity, not line id: id 0 is common in fixtures and the matched
  // clone must map back to its OWN display item.
  const displayByMatch = new Map<LineItem, LineItem>()
  const matchItems: LineItem[] = items.map((li) => {
    const base = baseNames.get(li.id)
    const match = base && base !== li.ingredient_name ? { ...li, ingredient_name: base } : li
    displayByMatch.set(match, li)
    return match
  })
  const chips: MeasuredChip[] = []
  detailLines.forEach((line, lineIndex) => {
    const text = line.trim()
    if (!text || (impreciseOnly && !isImpreciseLine(text))) return
    const precise = stepLineIsMeasured(text)
    // ADR-0022: a household recipe's per-step detail line is its measured
    // contract. It is already scaled by the caller's `scaleSteps`, so render
    // THAT amount rather than the line-item total — the split flour lines
    // are the motivating case. Catalog docs (id < base) never enter this
    // branch.
    const ownQuantity = household && precise ? ownStepQuantity(text) : null
    // ADR-0103 checklist: a line item with no measurable quantity (a
    // snapshot-style "to taste" row) does not withdraw the row. `allowUnmeasured`
    // matches it by name; the amount then comes from the detail line below.
    for (const matched of matchLineItems(text, matchItems, !impreciseOnly)) {
      // `matched` carries the BASE name (the prose spelling); the display
      // item carries the restriction's swapped name and the base quantity.
      const item = displayByMatch.get(matched) ?? matched
      const measured = ownQuantity ?? measuredQuantity(item, factor, doc.serving_count)
      // A precise line keeps its prose: the prose already IS the amount, and
      // an empty line-item quantity has nothing better to show.
      if (measured === null && precise) continue
      // Unmeasured item on an IMPRECISE line: strip the BASE name the prose
      // actually uses, never the substitute name the user is shown.
      const quantity = measured ?? ownLineAmount(text, matched.ingredient_name)
      const rendered = quantity ? localizeQuantity(quantity, system) : ''
      const name = item.ingredient_name.trim()
      chips.push({
        lineIndex,
        label: `measured: ${rendered} ${name}`.trim(),
        quantity: rendered,
        ingredient: name,
        itemId: item.id,
        keyIngredient: baseNames.get(item.id) || name,
      })
    }
  })
  return chips
}

/** ADR-0022's original chip rule: only lines whose OWN quantity cannot
 * be parsed surface a measured chip. Kept intact for any consumer that
 * still needs the narrow derivation; the interactive checklist uses
 * `checklistChipsForLines` below.
 */
export function measuredChipsForLines(
  doc: RecipeDoc,
  detailLines: readonly string[],
  factor: number,
  system: UnitSystem = 'dual',
  baseDoc?: RecipeDoc,
): MeasuredChip[] {
  return chipsForLines(doc, detailLines, factor, system, baseDoc, true)
}

/**
 * ADR-0103 owner ruling 2026-11-26: the checkbox target is the STEP DETAIL
 * LINE itself. Every line that names at least one matched `line_item` is
 * checkable — precise prose (`6 medium carrots`) included. The amount is
 * ALWAYS the line item's measured quantity (never invented), and the key
 * is the same `stepIndex:lineIndex:base-nameKey` as the narrow helper.
 * The two cooking surfaces call this ONE derivation so a tick agrees.
 */
export function checklistChipsForLines(
  doc: RecipeDoc,
  detailLines: readonly string[],
  factor: number,
  system: UnitSystem = 'dual',
  baseDoc?: RecipeDoc,
): MeasuredChip[] {
  return chipsForLines(doc, detailLines, factor, system, baseDoc, false, doc.id >= USER_RECIPE_ID_BASE)
}
