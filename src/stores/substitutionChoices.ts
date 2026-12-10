import { defineStore } from 'pinia'
import { ref } from 'vue'
import { nameKey } from '../lib/grocery'
import type { SwapGroup } from '../lib/restrictions'

/**
 * Household substitution choices (ADR-0108): base-name `nameKey` → the
 * substitute display name the household picked. The DEFAULT is never stored —
 * selecting it clears the key. Whole-state last-writer-wins under the room
 * `rev` (the `customs`/`pantry` shape): an empty map is a real answer, but an
 * ABSENT key on the wire means "don't touch" (older peer).
 */

export type SubstitutionChoiceMap = Record<string, string>

/** Bound from the finite offered-swaps table; a hand-edited blob cannot grow it. */
const CHOICE_CAP = 100

/**
 * THE normalization funnel for hydration, backup import and room adoption:
 * re-derive the base key via the ONE grocery `nameKey`, keep only string
 * substitute names, and drop keys that are no longer offered when the
 * artifact is supplied. `offered === undefined` means "shape only" — cold
 * hydration has not loaded swaps.json yet; the resolver still ignores a
 * stale choice whose name is absent from the current data.
 */
export function normalizeSubstitutionChoices(
  raw: unknown,
  offered?: readonly SwapGroup[] | null,
): SubstitutionChoiceMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: SubstitutionChoiceMap = {}
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = nameKey(rawKey)
    const value = typeof rawValue === 'string' ? rawValue.trim().slice(0, 120) : ''
    if (!key || !value) continue
    if (offered !== undefined && offered !== null) {
      const group = offered.find((g) => nameKey(g.from) === key)
      if (!group || !group.swaps.some((s) => nameKey(s.to) === nameKey(value))) continue
    }
    out[key] = value
    if (Object.keys(out).length >= CHOICE_CAP) break
  }
  return out
}

export const useSubstitutionChoicesStore = defineStore(
  'substitutionChoices',
  () => {
    const map = ref<SubstitutionChoiceMap>({})

    function choiceFor(fromName: string): string | undefined {
      return map.value[nameKey(fromName)]
    }

    function setChoice(fromName: string, to: string): void {
      const key = nameKey(fromName)
      const value = to.trim().slice(0, 120)
      if (!key || !value) return
      map.value = { ...map.value, [key]: value }
    }

    function clearChoice(fromName: string): void {
      const key = nameKey(fromName)
      if (!key || !(key in map.value)) return
      const next = { ...map.value }
      delete next[key]
      map.value = next
    }

    function replaceAll(raw: unknown, offered?: readonly SwapGroup[] | null): void {
      map.value = normalizeSubstitutionChoices(raw, offered)
    }

    function repairHydrated(): void {
      map.value = normalizeSubstitutionChoices(map.value)
    }

    return { map, choiceFor, setChoice, clearChoice, replaceAll, repairHydrated }
  },
  {
    persist: {
      key: 'mealime-planner:v1:substitutionChoices',
      pick: ['map'],
      afterHydrate: (context) => {
        ;(context.store as unknown as { repairHydrated: () => void }).repairHydrated()
      },
    },
  },
)
