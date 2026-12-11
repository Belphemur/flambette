import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { generateRoomCode, normalizeRoomCode } from '../lib/roomWords'
import { clearedMapToLegacy, clearedSpellingsDiverge, onlyTrueKeys } from '../lib/grocery'
import type { ClearedIngredient } from './grocery'
import { describeRelayError } from '../lib/relayErrors'
import {
  mergeSharedFilters,
  normalizeQuickFilters,
  sameQuickFilters,
  toSharedFilters,
  type SharedQuickFilters,
} from '../lib/quickFilters'
import { useCustomIngredientsStore, type CustomIngredient } from './customIngredients'
import { usePantryStore, type PantryIngredient } from './pantry'
import { useQtyOverridesStore } from './groceryQtyOverrides'
import { useSubstitutionChoicesStore } from './substitutionChoices'
import { useRestrictions } from '../composables/useRestrictions'
import { useFavouritesStore, DEFAULT_STAMP } from './favourites'
import { usePlanStore, cookedEventKey, type CookedEntry } from './plan'
import { useGroceryStore } from './grocery'
import { useRatingStore } from './rating'
import { useUiStore } from './ui'
import { useIdentityStore } from './identity'
import { SHARED_STATE_KEYS } from '../lib/roomSyncStores'
import type { PushTriggerKey } from '../lib/pushKeys'
import { onPlanStarted } from './plan'

export type RoomStatus = 'idle' | 'connecting' | 'live' | 'error'

/**
 * One roster row from the relay's `peers` frame (ADR-0063). Mirrors the
 * wire shape — `id: null` is a profile-less (old-version) peer — without
 * importing from `server/` (the client's convention: types are mirrored,
 * never shared live).
 */
export interface RosterMember {
  id: string | null
  name: string
}

/** Shape both peers share via the relay. Client-owned, whole-state LWW.
 *  Unknown optional fields (customs, cookedHistory) are ignored by older
 *  peers — the payload evolves additively (ADR-0012 / ADR-0011 addendum). */
interface SharedState {
  plan: { variantId: number; servings: number }[]
  customItems: string[]
  checked: Record<string, boolean>
  /** variantId -> nameKey-normalized ingredient keys cleared per meal.
   *  The LEGACY wire spelling (ADR-0094): `nameKey||basis` strings, always
   *  emitted so an older peer's snapshot stays one it can parse and apply. */
  cleared?: Record<number, string[]>
  /** ADR-0094: the SAME cleared state in the object grammar — per-variant
   *  ClearedIngredient arrays. A peer applies whichever key the snapshot
   *  carries (a peer that predates the key ignores it entirely; its
   *  SharedState has no such field), so the additive field can never wipe
   *  an older peer's state. */
  clearedV2?: Record<number, ClearedIngredient[]>
  /** Remembered custom-ingredient names — HOUSEHOLD state (ADR-0012:
   *  device-local → household, 2026 policy change). */
  customs?: CustomIngredient[]
  /** "In my kitchen" pantry rows — HOUSEHOLD state (ADR-0087 Decision 7
   *  superseded: device-local → household, 2026 policy change, the same
   *  ruling ADR-0012 applied to `customs`). Payload rows are
   *  `{name, nameKey}` normalized; the receiver re-runs the
   *  `normalizePantryRows` funnel (`replaceAll`), so a stale key from a
   *  buggy peer can never make a chip display one ingredient while
   *  matching another, and the 500-row cap (`PANTRY_CAP`) bounds the
   *  payload. OPTIONAL: a peer running older code sends no `pantry` key
   *  and keeps its own — absence means "don't touch", NEVER a wipe. */
  pantry?: PantryIngredient[]
  /** Cooked history — HOUSEHOLD state by default (ADR-0032 supersedes
   *  ADR-0011's opt-in) and included only when the SENDER has sharing on;
   *  a device that opted out never puts it on the wire. */
  cookedHistory?: CookedEntry[]
  /**
   * Household half of the quick filters (ADR-0028). `favOnly` is
   * deliberately NOT carried: it is a VIEW preference, and sharing the
   * switch would blank a peer's Recipes tab (see quickFilters.ts). The
   * favourites SET itself IS household state as of ADR-0031 (see
   * `favorites` in SharedState) — the starred recipes are shared, the
   * switch that filters by them stays personal.
   * OPTIONAL: a peer running older code sends no `filters` key, and
   * receiving a payload WITHOUT it must leave the local selection
   * untouched (never a wipe).
   */
  filters?: SharedQuickFilters
  /**
   * ADR-0031 — the household favourites, as RECORDS with delete markers
   * (`{favorited, updatedAt}` per recipe), not a bare id array: a bare set
   * can only ever union, so a peer that un-starred a recipe would see it
   * spring back on the next push. OPTIONAL and reconciled per key by
   * `updatedAt`; a v0.12 peer sends no `favorites` key and keeps its own.
   */
  favorites?: Record<string, { favorited: boolean; updatedAt: number }>
  /**
   * ADR-0031 — household per-recipe stars. OPTIONAL and RECONCILED PER
   * RECORD (each record carries its own `updatedAt`; newer wins), never
   * applied wholesale: two peers rating DIFFERENT recipes is the normal
   * case, and a whole-state replace would let whoever pushed last erase
   * every other rating in the house. A v0.12 peer sends no `ratings` key
   * and keeps its own. Emitted only when non-empty (an empty object means
   * "nothing to say", not "clear the household").
   */
  ratings?: Record<string, { rating: number; count: number; updatedAt: number }>
  /**
   * ADR-0082 — stamps of CLEARED ratings (variantId → clear stamp). The
   * other half of the rating deletion story: `ratings` is only published
   * when non-empty and its per-record merge never removes keys, so a
   * clear rides the wire as a tombstone and the receiver deletes any
   * record whose `updatedAt <= tombstone` (deletion wins ties). OPTIONAL
   * and additive: a v-ADR-0082 peer sends no key and ignores this one.
   * Emitted only when non-empty (a peer with no tombstones says nothing),
   * but a sender that HAS them keeps publishing on EVERY snapshot — never
   * debounced away — so a peer that joins late still loses the cleared
   * record.
   */
  ratingTombstones?: Record<string, number>
  /**
   * ADR-0100 — per-line grocery quantity overrides (`lineKeyIdentity` →
   * the clamped amount in the line's own unit grammar). Plain whole-state
   * LWW like `customs`/`pantry`: the map is small, the ONE writer per
   * store owns its shape, and a deletion (the Reset action) rides the
   * WHOLE state — no tombstones needed.
   * Emitted ALWAYS (an empty map IS the household's answer, so "no more
   * overrides anywhere" can converge). OPTIONAL on the wire: a peer
   * running older code sends no `qtyOverrides` key and keeps its own —
   * absence means "don't touch", NEVER a wipe.
   */
  qtyOverrides?: Record<string, string>
  /**
   * ADR-0108 — base-name key → the household's chosen substitute. Plain
   * whole-state LWW under the room `rev` (the `customs`/`pantry` shape):
   * a deletion is a cleared key in the WHOLE map, so no tombstones.
   * Emitted ALWAYS (an empty map is a real answer) and OPTIONAL on the
   * wire: an older peer sends no key and keeps its own choices — absence
   * means "don't touch", NEVER a wipe. The receiver re-runs the store's
   * normalization funnel, so a peer payload cannot bypass its invariants.
   */
  substitutionChoices?: Record<string, string>
  /**
   * ADR-0034 — the identity of the household's CURRENT plan (the id it was
   * minted with and when it was started). Plain whole-state state, not a
   * reconciled record: both phones that plan the same week mean the same
   * plan, and a cook's provenance is only comparable across peers if they
   * agree on which plan that is.
   *
   * EXPLICITLY NULLABLE, and always sent: `null` means "there is no current
   * plan" (the plan is empty or ended) and the key being ABSENT means "a
   * peer running older code has nothing to say about it" (ADR-0028).
   * Collapsing the two into omission would make an older peer's push either
   * wipe the household's identity or (if omission were preserved) keep an
   * identity for a plan that has ended. The relay preserves the previously
   * stored value ONLY when the key is absent, so the two stay distinct.
   */
  planIdentity?: { planId: string; planCreatedAt: number } | null
}

/**
 * ADR-0088 §6, build-time half: the runtime key list must name EXACTLY the
 * `SharedState` keys, in BOTH directions — a key added to one side without
 * the other fails the build here, and the relay-core cross-check (`bun run
 * test:unit`) fails when that list and `SYNCED_STORES` disagree. The chain
 * SharedState ↔ SHARED_STATE_KEYS ↔ SYNCED_STORES has no unguarded link.
 */
type SharedStateKeyDrift =
  | Exclude<keyof SharedState, (typeof SHARED_STATE_KEYS)[number]>
  | Exclude<(typeof SHARED_STATE_KEYS)[number], keyof SharedState>
const _sharedStateKeysAgree: SharedStateKeyDrift extends never ? true : never = true
void _sharedStateKeysAgree

const PUSH_DEBOUNCE_MS = 300
const RECONNECT_MIN_MS = 1000
const RECONNECT_MAX_MS = 30_000
/**
 * Application-level keepalive (ADR-0026; the windows are ADR-0038's). The
 * relay closes a room after 30 days with no keepalive and no state activity,
 * and tells its peers `room_expired`. 60s is a wide margin on a 30-day window
 * while costing one tiny frame a minute; it is NOT throttled server-side,
 * so a long-lived room can never spend its create/join budget on liveness.
 */
const KEEPALIVE_MS = 60_000
/** Re-rolls of a taken three-word code before falling back to a relay-minted one. */
const CODE_REROLL_LIMIT = 3

/** Session-scoped storage of the room code: survives reloads, not tab closes. */
const ROOM_CODE_KEY = 'mealime-planner:v1:room-code'
/**
 * Session-scoped high-water mark of the household's `rev` for the code we
 * were last in (review F4). `localRev` is in-memory and restarts at 0 on
 * every page load, while the relay keeps a per-code floor that survives an
 * empty-room delete — without this, a reloaded client would seed the
 * re-created room at rev 1 and its edits would be ignored by peers already
 * past that point. Keyed by code so two rooms never cross-contaminate.
 */
const ROOM_REV_KEY = 'mealime-planner:v1:room-rev'

interface StoredRev {
  code: string
  rev: number
}

function readRevFloor(code: string | null): number {
  if (!code) return 0
  try {
    const raw = sessionStorage.getItem(ROOM_REV_KEY)
    if (!raw) return 0
    const parsed = JSON.parse(raw) as StoredRev
    return parsed.code === code && Number.isFinite(parsed.rev) ? parsed.rev : 0
  } catch {
    return 0
  }
}

function writeRevFloor(code: string | null, rev: number) {
  if (!code) return
  try {
    sessionStorage.setItem(ROOM_REV_KEY, JSON.stringify({ code, rev }))
  } catch {
    /* session storage full/unavailable: the floor is an optimization */
  }
}

/**
 * The relay's URL, with the room intent carried in the query (ADR-0038):
 * the socket knows what it wants before it is open, so there is no first
 * message to race the handshake — and a room code never has to travel
 * inside a frame the relay could answer before reading it.
 *
 * Without VITE_RELAY_WS_URL the URL is byte-for-byte what it has always
 * been (plus the query): same origin, the proxy's /ws path — dev, e2e,
 * LAN and the Docker compose stack never notice.
 */
function wsUrl(
  role: 'create' | 'join',
  roomCode: string | null | undefined,
  profile: { id: string; name: string } | null,
): string {
  const override = import.meta.env.VITE_RELAY_WS_URL
  const base =
    override ??
    `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${import.meta.env.BASE_URL}ws`
  const params = new URLSearchParams({ op: role })
  if (roomCode) params.set('room', roomCode)
  // ADR-0063: the join/create profile rides the SAME upgrade URL as the
  // intent (ADR-0038's carrier), so the relay's very first roster fan-out
  // is already complete — the joining peer never flashes as a Guest.
  if (profile) {
    params.set('pid', profile.id)
    params.set('pname', profile.name)
  }
  return `${base}?${params}`
}

export const useRoomStore = defineStore('room', () => {
  const plan = usePlanStore()
  const grocery = useGroceryStore()
  const customIngredients = useCustomIngredientsStore()
  const pantry = usePantryStore()
  const favourites = useFavouritesStore()
  const ratings = useRatingStore()
  const qtyOverrides = useQtyOverridesStore()
  const substitutionChoices = useSubstitutionChoicesStore()
  // The offered-swap groups the adoption funnel validates against (ADR-0108).
  // Pre-load swaps is null, so the funnel then applies shape only; the
  // resolver still ignores a stale choice once the real data arrives.
  const restrictionIndex = useRestrictions()
  const ui = useUiStore()
  // ADR-0063: this device's room identity (UUIDv7 + safe-word name). The
  // FIRST join/create generates it (see `connect`); every later dial reuses
  // it, and a rename pushes a `profile` frame (see `announceProfile`).
  const identity = useIdentityStore()

  const status = ref<RoomStatus>('idle')
  const code = ref<string | null>(null)
  const error = ref<string | null>(null)
  /**
   * How many peers are live in the room, INCLUDING this device (ADR-0049).
   *
   * `null` until the relay says otherwise, which is a real third state the
   * views must render differently from a number: "connecting" is not "one
   * person". The relay owns the count, so the client never counts
   * anything -- it only displays what it was last told.
   */
  const peers = ref<number | null>(null)

  /**
   * The live roster — the PEOPLE behind the count (ADR-0063), a full
   * replacement on every `peers` frame that carries it. `null` until a
   * relay tells us (an old relay sends no `members`, and absence must
   * degrade to the plain count, never a fake list). Deduped RELAY-SIDE by
   * profile id, so a device's two tabs are one row here already.
   */
  const members = ref<RosterMember[] | null>(null)

  /**
   * The profile id THIS SOCKET dialed with (ADR-0063). The relay's roster
   * row for this device carries that id for the socket's whole life — a
   * `profile` frame cannot change it — so it, not the identity store's
   * current id, is what the roster's "you" marker must match. A backup
   * restore that adopts a DIFFERENT id therefore does not break the
   * marker: the socket keeps its dialed identity until the next natural
   * dial (a live re-dial is refused on purpose — as the only peer it
   * would delete the room and its state, ADR-0026). Cleared with the
   * room; the sheet falls back to the identity id when null.
   */
  const joinedProfileId = ref<string | null>(null)

  /**
   * True from the moment a DELIBERATE join/create was asked for until a
   * `live` frame answers it (ADR-0049 addendum).
   *
   * The status ref cannot express "this device just joined on purpose":
   * a deliberate join, a page-reload resume and an automatic reconnect all
   * walk the SAME idle → connecting → live edge, and only the first one
   * may move the user somewhere. `connect()` therefore takes the signal as
   * an argument: `join()` and `create()` (the only two entry points a
   * person can trigger — `resume()` and `scheduleReconnect` call
   * `connect()` without it) arm the flag, and every other caller DISARMS
   * it, because `connect()` assigns rather than ors.
   *
   * Consumed by whoever reads it (the app shell's post-join landing), and
   * disarmed on any non-live answer so a failed join cannot navigate
   * minutes later off a stale flag.
   */
  const freshJoin = ref(false)

  let ws: WebSocket | null = null
  let localRev = 0
  let maxSeenRev = 0
  let reconnectAttempts = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let pushTimer: ReturnType<typeof setTimeout> | null = null
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null
  /** True while we're writing a remote snapshot into the local stores. */
  let applyingRemote = false
  /**
   * True for the WHOLE duration of a backup import (CodeRabbit
   * PRRT_kwDOUce2Ss7CnUv8). A restore writes many household slices in
   * registry order, and some watchers flush synchronously; without this
   * sibling of `applyingRemote` an early slice (substitution choices)
   * publishes rows from an earlier slice (cooked history) BEFORE the
   * later `settings.json` slice has restored the sharing opt-out. The
   * guard suppresses every intermediate push; the import publishes once,
   * after the last slice, from `finishBackupImport()`.
   */
  let applyingBackup = false

  /**
   * ADR-0102: the trigger paths ask this instead of each holding a
   * half-copy of the flag — an observation that arrived from the ROOM is
   * absorbed by its trigger (the peer that made the change already
   * notified), never re-announced by the adopter.
   */
  function isApplyingRemote(): boolean {
    return applyingRemote
  }

  /**
   * Suspend all pushes while a backup is applied. The returned function
   * MUST be called in a `finally`: it re-arms pushes and sends exactly
   * one snapshot of the fully restored state (no-op off-room —
   * `schedulePush` only carries an unsent edit when a room code exists).
   */
  function startBackupImport(): () => void {
    applyingBackup = true
    // A debounce already queued before the import must not fire inside
    // the suspension window: the final push carries the whole state.
    if (pushTimer) {
      clearTimeout(pushTimer)
      pushTimer = null
    }
    return () => {
      applyingBackup = false
      schedulePush(true)
    }
  }
  /**
   * True from the moment a local edit is queued for push until that push
   * has actually gone out.
   *
   * Without it, a 300ms debounce window loses local intent: A taps a
   * filter, B's older snapshot arrives in that window, A adopts it, and
   * the push A then sends (built from the now-remote state) re-broadcasts
   * B's value — the household permanently converges on the WRONG answer
   * even though A's tap was the newer fact. A queued local edit therefore
   * outranks a snapshot that arrives before its push: our push is sent at
   * a strictly higher rev, so the deferred snapshot is older by the time
   * it would be applied and is dropped by the usual `rev >` test.
   */
  let localEditPending = false
  /**
   * True when a local edit could NOT be pushed because the socket was not
   * live. Without it, tapping a filter during the ~1s a room takes to come
   * up loses the edit SILENTLY: the join response then adopts the room's
   * older snapshot over it, and nothing ever republishes. Holding the flag
   * makes the edit outrank that snapshot — we are the only party that can
   * prove our state is newer — and `sendState` clears it.
   */
  let unsentLocalEdit = false
  /**
   * One place that CARRIES the unsent-edit flag (the doc comment above it
   * explains the load-bearing gate): only while actually on our way into
   * a room — with no room at all (status idle, code null) there is
   * nothing to publish into, and carrying the flag would make a join much
   * later skip adoption and push a stale local plan over the household's
   * — the exact overwrite this flag exists to prevent.
   */
  function carryUnsentEdit() {
    if (code.value !== null) unsentLocalEdit = true
  }

  /**
   * True when the socket is open AND the room is live — the ONE liveness
   * predicate every send/keepalive path asks, instead of five hand-copies
   * of it.
   */
  function socketLive(): boolean {
    return status.value === 'live' && ws !== null && ws.readyState === WebSocket.OPEN
  }

  /** The three-word code we asked the relay to create with (ADR-0021). */
  let wantedCode: string | null = null
  let codeRerolls = 0
  /**
   * Set when the relay told us the room is gone for good (`room_expired`,
   * `not_found`, or an unknown error). The code is KEPT — the header chip
   * and the household toast both read it (App.vue) — but every reconnect
   * path is disabled: re-joining would join-or-create a brand-new EMPTY
   * room and look like silent household data loss. A deliberate
   * create/join/resume clears it.
   */
  let roomGone = false

  const inRoom = computed(() => code.value !== null)

  /**
   * A room code saved to session storage by a previous page load, available
   * WITHOUT resuming (which opens the relay socket). The root guard
   * (router.ts) reads this so a direct visit to `/` while a session-only
   * room code exists is still treated as a returning device, even though
   * `resume()` -- which dials the relay -- has not run yet (it fires in
   * App.vue's onMounted, after route resolution, never a duplicate
   * connection). ADR-0096.
   */
  const resumableRoomCode = computed<string>(() => sessionStorage.getItem(ROOM_CODE_KEY) ?? '')

  /** Live room link for this client's room (null when not in a room). */
  function roomLink(): string | null {
    return code.value ? roomLinkFor(code.value) : null
  }

  /**
   * The join URL for a specific code — usable before this device has
   * actually joined (the household setting may name a room the relay has
   * not re-created yet), which is what "Share room" copies.
   */
  function roomLinkFor(target: string): string {
    return `${location.origin}${import.meta.env.BASE_URL}plan?room=${target}`
  }

  /* ---------- state conversion ---------- */

  function snapshot(): SharedState {
    const checked = onlyTrueKeys(grocery.map)
    const state: SharedState = {
      plan: plan.plan.map((e) => ({ variantId: e.variantId, servings: e.servings })),
      customItems: [...plan.customItems],
      checked,
      // ADR-0094 wire versioning: the cleared state rides BOTH spellings —
      // the legacy `nameKey||basis` strings (an older peer keeps a payload
      // it can parse and apply) and the object arrays (`clearedV2`) a new
      // peer prefers. Same logical store, two spellings; the DO persists
      // both per-store rows and a joining peer reconciles whichever its
      // binary knows.
      cleared: clearedMapToLegacy(plan.clearedIngredients),
      clearedV2: { ...plan.clearedIngredients },
      // Household state (ADR-0012): remembered custom-ingredient names.
      customs: customIngredients.list.map((c) => ({ ...c })),
      // Household state (ADR-0087 Decision 7 superseded): the kitchen
      // pantry. Emitted even when empty, like `customs` — it is plain
      // whole-state state under the room rev, not a reconciled record
      // store, so an empty list IS the household's answer.
      pantry: pantry.list.map((r) => ({ ...r })),
      // Household state (ADR-0028): the shared half of the quick filters.
      filters: toSharedFilters(ui.quickFilters),
    }
    // ADR-0034: the current plan's identity, so a cook event written on one
    // phone groups under the same plan on the other. ALWAYS sent: null is a
    // real answer ("no current plan"), and only an absent key means "older
    // peer, nothing to say".
    state.planIdentity = plan.planId
      ? { planId: plan.planId, planCreatedAt: plan.planCreatedAt }
      : null
    // ADR-0100: quantity overrides are plain whole-state state — emitted
    // ALWAYS (an empty map is the household's answer, like `customs`),
    // and the receiver re-runs the normalization funnel (`replaceAll`).
    state.qtyOverrides = { ...qtyOverrides.map }
    // ADR-0108: whole-state LWW, emitted ALWAYS — an empty map says the
    // household has no recorded picks (every ingredient shows its default).
    state.substitutionChoices = { ...substitutionChoices.map }
    // ADR-0031: the favourites RECORDS (with delete markers) and the star
    // ratings are emitted ONLY when non-empty — an absent key means
    // "nothing to merge", never "clear the household", so a peer that
    // holds nothing can never wipe a peer's preferences.
    if (Object.keys(favourites.records).length > 0) {
      state.favorites = { ...favourites.records }
    }
    if (Object.keys(ratings.map).length > 0) {
      state.ratings = { ...ratings.map }
    }
    // ADR-0082: tombstones ride EVERY snapshot the device sends while it
    // holds any — they are the deletion's only carrier, so they are never
    // dropped for being "stale news" (a late joiner must still lose the
    // cleared record).
    if (Object.keys(ratings.tombstones).length > 0) {
      state.ratingTombstones = { ...ratings.tombstones }
    }
    // History crosses the wire unless the SENDER has opted out
    // (ADR-0032: on by default, opt-out is permanent).
    if (ui.shareCookedHistory) {
      state.cookedHistory = plan.cookedHistory.map((h) => ({ ...h }))
    }
    return state
  }

  function applyRemote(state: SharedState) {
    applyingRemote = true
    // Finding #2 (qodo): did an inbound merge add cooked-history rows we
    // now need to reconcile to the room? Declared in scope so the finally
    // block can read it.
    let inboundAdded = false
    // CodeRabbit: the mirror case — rows WE hold that the room's snapshot
    // lacks (a joiner with local cooks adopting an empty/subset history).
    // inboundAdded only sees the other direction and would return false,
    // silently stranding our cooks from the household forever.
    let localRowsMissingFromRoom = false
    try {
      // ADR-0102: an inbound snapshot is the household's OWN plan arriving
      // — the peer that started it already fired the plan-started trigger
      // — so this replacement is notify-exempt (marked here, never
      // inferred). The applyingRemote guard below is the belt; this is
      // the braces.
      plan.replacePlan(state.plan ?? [], state.customItems ?? [], undefined, {
        notifyExempt: true,
      })
      // ADR-0034: adopt the household's plan identity. `null` is an answer
      // ("the plan is empty"), an ABSENT key is silence (an older peer) and
      // leaves ours alone — the two are deliberately distinct.
      if (state.planIdentity !== undefined) plan.setPlanIdentity(state.planIdentity)
      grocery.map = onlyTrueKeys(state.checked ?? {})
      // A snapshot carries `customItems` and `checked` as SEPARATE fields
      // with no invariant tying them together, so any peer (at any app
      // version) can send a `custom||<name>` key for an extra that is not
      // in its `customItems`. The residue is invisible but harmful: the
      // key reads as "already done", so re-adding that name lands in a
      // sub-section the done-map immediately calls COMPLETE and ADR-0050's
      // auto-collapse hides the row the user just added. Drop it HERE —
      // this wholesale replace is the one point where an inbound snapshot
      // can introduce the disagreement. The dropped key needs no
      // republish: it described an item the household no longer has, so no
      // peer is missing state because of it (ADR-0028's reconciliation is
      // about rows the room LACKS, and this key is not one).
      grocery.reconcileExtras(state.customItems ?? [])
      // ADR-0094: apply whichever cleared spelling the snapshot carries —
      // a new peer's `clearedV2` object arrays, else a legacy peer's
      // `nameKey||basis` strings (migrated at apply). Key PRESENCE
      // decides, never shape guessing: a peer that predates `clearedV2`
      // never sends it (and one that predates `cleared` sends neither),
      // so the additive key can never wipe a legacy peer's state.
      //
      // MIXED-HOUSEHOLD FRESHNESS (review addendum): when BOTH keys are
      // present they can disagree — a legacy peer writes only `cleared`,
      // and the relay's per-store persistence keeps the older `clearedV2`
      // row beside it (an absent key is silence, ADR-0088). A V2 sender
      // derives both spellings from ONE state, so disagreement PROVES the
      // legacy spelling is the newer write: apply it (migrated), never
      // the stale object arrays. Agreeing spellings (or a genuinely
      // absent key) keep the presence-decides contract above.
      if (state.clearedV2 !== undefined) {
        if (
          state.cleared !== undefined &&
          clearedSpellingsDiverge(state.cleared, state.clearedV2)
        ) {
          plan.setClearedIngredients(state.cleared)
        } else {
          plan.setClearedIngredients(state.clearedV2)
        }
      } else {
        plan.setClearedIngredients(state.cleared ?? {})
      }
      // Household custom-ingredient memory (ADR-0012); absent on old
      // payloads → treated as "nothing shared yet", NOT as "wipe local".
      if (state.customs) customIngredients.replaceAll(state.customs)
      // Household pantry (ADR-0087 Decision 7 superseded); absent on old
      // payloads → "don't touch", NOT a wipe. `replaceAll` runs the same
      // normalization funnel as backup import, so an inbound payload can
      // never break the store's invariants (canonical keys, dedupe, cap).
      if (state.pantry) pantry.replaceAll(state.pantry)
      // Cooked history arrives from senders that have sharing on
      // (ADR-0032). It is a UNION, not a replace: history is append-only
      // with no delete feature, and now that every device pushes it at
      // once, a replace would let whoever pushed last erase the other
      // phones' cooks. An empty inbound list is a peer that cooked
      // nothing, not a request to wipe ours. RECONCILE BOTH DIRECTIONS:
      // rows the snapshot had that we lacked (→ republish so peers learn
      // them) AND rows we hold that the snapshot lacked (→ republish so
      // the room learns ours). An ABSENT cookedHistory key is "don't
      // touch" — an opted-out sender's snapshot never reconciles, or a
      // history-less state receipt would republish forever.
      if (state.cookedHistory) {
        const incomingKeys = new Set(state.cookedHistory.map(cookedEventKey))
        inboundAdded = plan.mergeCookedHistory(state.cookedHistory)
        localRowsMissingFromRoom = plan.cookedHistory.some(
          (row) => !incomingKeys.has(cookedEventKey(row)),
        )
      }
      // Quick filters (ADR-0028). ABSENCE means "don't touch": an older
      // peer sends no `filters` key, and treating that as an empty
      // selection would wipe the household's filters on every push. The
      // personal `favOnly` half is re-applied from local, never from the
      // wire.
      const filters = normalizeQuickFilters(state.filters)
      if (filters) {
        const merged = mergeSharedFilters(filters, ui.quickFilters)
        if (!sameQuickFilters(merged, ui.quickFilters)) ui.quickFilters = merged
      }
      // Favourites (ADR-0031): PER-KEY reconciliation, newest `updatedAt`
      // wins — so a later un-star really un-stars and an older un-star
      // does not resurrect a star. The live Set is materialized inside
      // the store from the surviving records. ABSENCE means "don't touch"
      // (a v0.12 peer, or a peer that has starred nothing).
      if (state.favorites != null) favourites.mergeRemote(state.favorites)
      // Household stars (ADR-0031): PER-RECORD reconciliation — the
      // incoming record wins for exactly the recipes it carries AND only
      // when its `updatedAt` is newer than ours. A wholesale replace (or a
      // blind key-merge without the timestamp test) would let a peer that
      // rated ONE recipe wipe or roll back every other rating in the
      // house. ABSENCE means "don't touch" (an older peer, or a peer that
      // holds no ratings).
      if (state.ratings != null) ratings.mergeRemote(state.ratings)
      // Rating tombstones (ADR-0082): adopt the stamps, then drop any
      // local record they cover. Applied AFTER the ratings merge so a
      // snapshot that carries BOTH an old record and its tombstone still
      // ends deleted — deletion wins ties, never the stale record.
      if (state.ratingTombstones != null) ratings.mergeTombstones(state.ratingTombstones)
      // Quantity overrides (ADR-0100): whole-state LWW; an ABSENT key is
      // "don't touch" (an older peer), never a wipe. `replaceAll` runs the
      // same normalization funnel as backup import, so an inbound payload
      // can never break the store's invariants (trims, cap, non-empty).
      if (state.qtyOverrides) qtyOverrides.replaceAll(state.qtyOverrides)
      // Substitution choices (ADR-0108): whole-state LWW; an ABSENT key is
      // "don't touch" (an older peer), never a wipe. The funnel re-derives
      // keys and drops values the current dictionary no longer offers.
      if (state.substitutionChoices) {
        substitutionChoices.replaceAll(
          state.substitutionChoices,
          restrictionIndex.index.value.swaps,
        )
      }
    } finally {
      applyingRemote = false
      // Finding #2 (qodo) + CodeRabbit mirror case: an inbound merge can
      // pull cook events the relay does not yet hold, AND a joiner that
      // adopts a snapshot can hold events the snapshot lacks. The watch on
      // cookedHistory is muted by `applyingRemote`, so those rows would
      // never reach later peers. Reconcile here: republish the household
      // snapshot — BUT only when no local plan edit is pending, so we
      // never clobber another peer's uncommitted edit. Republishing is
      // convergent: the next snapshot the room echoes carries the union,
      // so both flags go false and the pushes stop.
      if (
        (inboundAdded || localRowsMissingFromRoom) &&
        !localEditPending &&
        ui.shareCookedHistory
      ) {
        localRev = Math.max(localRev, maxSeenRev) + 1
        sendState()
      }
    }
  }

  /* ---------- push (debounced) ---------- */

  /**
   * The ONE push writer (ADR-0031): plan/grocery edits are debounced so a
   * burst of taps coalesces, while household PREFERENCE edits (a star, a
   * rating) pass `immediate` and go out at once — there is no burst to
   * coalesce, and the relay answers a rapid burst with `rate_limited`.
   * Both modes share this function, so there is a single writer of
   * `localRev` and a single echo guard (`applyingRemote`): an inbound
   * snapshot never bounces back, in either mode.
   */
  function schedulePush(immediate = false) {
    if (applyingRemote || applyingBackup) return
    if (status.value !== 'live') {
      // The edit is real and must survive the join that is still in
      // flight: remember it, and let the join handler publish it.
      //
      // Only while we are actually ON OUR WAY INTO a room. With no room
      // at all (status idle, code null) there is nothing to publish
      // into — carryUnsentEdit encodes exactly that gate.
      carryUnsentEdit()
      return
    }
    localEditPending = true
    if (pushTimer) clearTimeout(pushTimer)
    // A queued debounced push is superseded: the snapshot we are about to
    // send is the same whole state, at a strictly higher rev.
    if (immediate) {
      pushTimer = null
      if (!socketLive()) {
        carryUnsentEdit()
        return
      }
      localRev = Math.max(localRev, maxSeenRev) + 1
      sendState()
      return
    }
    pushTimer = setTimeout(() => {
      pushTimer = null
      if (applyingBackup) return // finishBackupImport publishes the final state
      if (!socketLive()) {
        // The socket went away inside the debounce window: the edit never
        // reached the room and must be published on the next join.
        carryUnsentEdit()
        return
      }
      localRev = Math.max(localRev, maxSeenRev) + 1
      sendState()
    }, PUSH_DEBOUNCE_MS)
  }

  /** One place that writes a snapshot, so the rev floor (F4) is never missed. */
  function sendState() {
    if (!socketLive()) return
    // The queued edit is now on the wire; later snapshots may apply again.
    localEditPending = false
    unsentLocalEdit = false
    writeRevFloor(code.value, localRev)
    // socketLive() proved the socket open; TS cannot see through the helper.
    ws!.send(JSON.stringify({ type: 'state', rev: localRev, state: snapshot() }))
  }

  /**
   * Take delivery of an inbound snapshot. The REVISION is always absorbed
   * — it is proof of ordering, and dropping it would let our next push
   * reuse a rev the room has already passed, so peers would ignore it.
   * Only the last-write-wins CONTENT is withheld while a local edit is
   * still queued: our push is sent at a strictly higher rev and carries
   * our whole state, so the withheld snapshot is older by the time it
   * would have been applied. Append-only members (cooked history) are the
   * exception — see below.
   */
  function acceptRemote(rev: number, state: unknown) {
    maxSeenRev = localRev = rev
    const incoming = state as SharedState
    if (localEditPending) {
      // APPEND-ONLY members are still applied. A union cannot clobber the
      // queued edit, and withholding it would lose the peer's cook events
      // PERMANENTLY: our push is built from the local list, and nothing
      // would ever resend what we just refused (ADR-0032).
      if (Array.isArray(incoming.cookedHistory)) plan.mergeCookedHistory(incoming.cookedHistory)
      // ADR-0082 (review): inbound rating TOMBSTONES are also applied —
      // they are monotonic deletions (newest stamp per key wins, covered
      // records drop), so they cannot clobber the queued edit the way an
      // LWW merge could: our pending rating write is stamped later and
      // survives (and setRating advances past any marker). Withholding
      // them would let the queued push replace the relay's stored state
      // with a snapshot that still holds the cleared rating and lacks its
      // tombstone — resurrecting it for a late joiner.
      if (incoming.ratingTombstones != null) ratings.mergeTombstones(incoming.ratingTombstones)
      return
    }
    applyRemote(incoming)
  }

  /**
   * Raise `maxSeenRev` to the highest revision anyone can prove for this
   * code: the relay's reply (the per-code floor, which outlives an
   * empty-room delete) and our own session high-water mark. Everything we
   * PUSH from here on is strictly newer than both, so a room that was
   * deleted and re-created cannot present a stale snapshot as a newer one
   * (review F4).
   *
   * `localRev` is deliberately NOT raised here: it is "the revision of
   * the state I am holding", and on a fresh page load that is 0 — which
   * is exactly what lets an incoming room snapshot still be recognised as
   * newer than local. What a snapshot must clear instead is the session
   * floor (see the `joined` branch).
   */
  function absorbRevFloor(relayRev: unknown) {
    const fromRelay = typeof relayRev === 'number' && Number.isFinite(relayRev) ? relayRev : 0
    maxSeenRev = Math.max(maxSeenRev, fromRelay, readRevFloor(code.value))
  }

  // Any local change to plan or checked groceries is pushed to the room.
  // flush: 'sync' so remote snapshots applied inside applyRemote() (guarded
  // by `applyingRemote`) never echo back as new pushes.
  watch(
    () =>
      [
        plan.plan,
        plan.customItems,
        grocery.map,
        plan.clearedIngredients,
        customIngredients.list,
        pantry.list, // household state (ADR-0087 Decision 7 superseded)
        ui.quickFilters, // quick filters are household state (ADR-0028)
        plan.cookedHistory, // only pushed when ui.shareCookedHistory — snapshot() gates it
        ui.shareCookedHistory, // flipping sharing must trigger a retroactive push
        // ADR-0100: the quantity-override map is household state; store
        // actions (set/clear/sweep) replace the ref, so the identity watch
        // below sees every edit the same way.
        qtyOverrides.map,
        // ADR-0108: the household's substitutes are preference state, so a
        // pick publishes immediately like the other preference stores.
        substitutionChoices.map, // see the immediate-push watcher below
        // ADR-0034: the plan identity is household state, and it can be
        // minted LAZILY (a legacy install, an inbound snapshot) long after
        // the plan itself stopped changing — without these the new id would
        // sit on one device and one batch would split into two History
        // groups across the household.
        plan.planId,
        plan.planCreatedAt,
      ] as const,
    () => schedulePush(),
    { deep: true, flush: 'sync' },
  )

  // ADR-0031: household stars publish IMMEDIATELY — same push path, same
  // echo guard, no debounce (see schedulePush). ADR-0082: tombstones
  // publish immediately too — a clear that deletes a record changes both
  // refs in one tick (one push), and a tombstone adopted from a PEER
  // (which may delete our record without touching tombstones-first)
  // must also reach the room rather than wait for the next edit.
  watch(
    () => [ratings.map, ratings.tombstones],
    () => schedulePush(true),
    { deep: true, flush: 'sync' },
  )

  // ADR-0108: a Settings pick is a household preference — no debounce, the
  // same immediate path the stars use. The debounced watcher above also
  // lists the map (for snapshot/join convergence); both go through the ONE
  // schedulePush writer, with applyingRemote guarding the echo.
  watch(
    () => substitutionChoices.map,
    () => schedulePush(true),
    { deep: true, flush: 'sync' },
  )

  // ADR-0102 plan-started: the plan store's 0 → ≥1 transition asks the
  // relay to fan a `plan-started` notification out. The registration
  // lives HERE because this store owns the socket — the plan store must
  // not know it exists. A remote ADOPTION (the snapshot path above) is
  // marked exempt at its own site, so anything that reaches this listener
  // is a genuine local start. Best-effort: `notify` is a silent no-op
  // when the socket is not live. The subscription lives as long as the
  // store (one per session) — no unsubscribe path is needed.
  onPlanStarted(() => {
    if (!applyingRemote && !applyingBackup) notify('plan-started')
  })

  // ADR-0031: favourites publish immediately too, but the watcher
  // distinguishes a genuine household opinion from this device FINISHING
  // ITS STARTUP. First-run catalog seeding and persistence hydration both
  // write `DEFAULT_STAMP` records (0); a joiner that pushed those would
  // set `unsentLocalEdit`, and the join handler would then publish the
  // joiner's own (possibly empty) state over the room's plan — a startup
  // artifact dressed up as an edit. So a change in which EVERY touched
  // record is a default is not a local edit, while a real toggle made
  // while joining is still published.
  let lastFavouriteRecords = favourites.records
  watch(
    () => favourites.records,
    (next) => {
      const previous = lastFavouriteRecords
      lastFavouriteRecords = next
      const touched = Object.keys(next).filter((key) => next[key] !== previous[key])
      if (touched.length === 0) return
      if (touched.every((key) => next[key].updatedAt === DEFAULT_STAMP)) return
      schedulePush(true)
    },
    { deep: true, flush: 'sync' },
  )

  /* ---------- keepalive (ADR-0026) ---------- */

  /** One interval per live socket; stopped on every end path in cleanupSocket. */
  function startKeepalive() {
    if (keepaliveTimer) clearInterval(keepaliveTimer)
    keepaliveTimer = setInterval(() => {
      if (!socketLive()) return
      try {
        ws!.send(JSON.stringify({ type: 'keepalive' })) // socketLive proved open
      } catch {
        // Socket is on its way out; onclose drives the reconnect.
        stopKeepalive()
      }
    }, KEEPALIVE_MS)
  }

  function stopKeepalive() {
    if (!keepaliveTimer) return
    clearInterval(keepaliveTimer)
    keepaliveTimer = null
  }

  /* ---------- connection ---------- */

  function handleMessage(msg: Record<string, unknown>) {
    switch (msg.type) {
      case 'created': {
        code.value = typeof msg.code === 'string' ? msg.code : null
        if (code.value) sessionStorage.setItem(ROOM_CODE_KEY, code.value)
        // The authoritative headcount is the `peers` fan-out that follows
        // (ADR-0063 2026-12-03 addendum): the admission frame's `count`
        // predates the roster arithmetic and no longer means PEOPLE.
        status.value = 'live'
        reconnectAttempts = 0
        startKeepalive()
        // Seed the room with our current state. Also reached from the
        // JOIN path: a join for a code the relay does not know yet
        // answers `created` (join-or-create, ADR-0026), so the first
        // client to arrive establishes the room and seeds it itself.
        // Seed ABOVE the per-code rev floor (review F4), never at rev 1.
        absorbRevFloor(msg.rev)
        localRev = maxSeenRev + 1
        sendState()
        break
      }
      case 'joined': {
        // Authoritative headcount = the `peers` fan-out that follows; the
        // admission frame's `count` no longer means PEOPLE (ADR-0063).
        status.value = 'live'
        reconnectAttempts = 0
        startKeepalive()
        absorbRevFloor(msg.rev)
        let adopted = false
        if (msg.state != null && !unsentLocalEdit) {
          const rev = typeof msg.rev === 'number' ? msg.rev : localRev + 1
          // Newer than what we hold AND at least as new as anything this
          // session already proved for this code (review F4): a room
          // re-created after a restart must not talk a member that has
          // been at revision 9 back down to an empty plan at 2.
          if (rev > localRev && rev >= readRevFloor(code.value)) {
            maxSeenRev = localRev = rev
            applyRemote(msg.state as SharedState)
            adopted = true
          }
        }
        // Converge by pushing unless we just adopted the room's state, and
        // ALWAYS when we hold edits that were never delivered.
        //
        // A joiner that echoes the snapshot it just applied re-publishes
        // it at a HIGHER rev, and a snapshot can be stale by exactly the
        // in-flight window: a peer whose edit has not reached the relay
        // yet. The echo then wins the rev race and freezes the household
        // on the OLD state, with nothing left to correct it (the peer's
        // pending push is older). Adopting a snapshot leaves our state
        // byte-identical to the room's, so that echo is never needed to
        // converge — it only creates a way to lose a peer's newer edit.
        // ADR-0090: a snapshot from a peer that predates the pantry store
        // carries NO pantry key, and adopting it leaves the room without
        // our list until the next genuine push. Reconciling that gap with
        // a post-adoption push was considered and REJECTED (kody, PR #92
        // review): every push re-sends the WHOLE LWW state — the relay
        // preserves only `cookedHistory`/`planIdentity` when absent, and
        // a pantry-only partial frame would fan out to older peers as
        // `plan: undefined`, which their `state.plan ?? []` applies as a
        // wipe — and an unchanged-content push at `maxSeenRev + 1` races
        // a peer's in-flight edit at the same rev, the exact household
        // freeze the no-echo rule above exists to prevent. The pantry is
        // convenience state (the local list drives this device's UI
        // regardless); the room learns it on the next genuine edit.
        if (!adopted || unsentLocalEdit) {
          localRev = Math.max(localRev, maxSeenRev) + 1
          sendState()
        }
        break
      }
      case 'state': {
        const rev = typeof msg.rev === 'number' ? msg.rev : 0
        if (rev > localRev && msg.state && typeof msg.state === 'object') {
          acceptRemote(rev, msg.state)
        }
        break
      }
      case 'peers': {
        // The only authority on the headcount (ADR-0049). Carried on both
        // membership changes, so a peer that joins while this device is
        // mid-cook sees the number move without doing anything.
        adoptPeerCount(msg.count)
        // ADR-0063: the same frame may carry the FULL roster (people, not
        // sockets). An old relay sends no `members` — silence, never a wipe.
        adoptMembers(msg.members)
        break
      }
      case 'error': {
        if (msg.code === 'code_taken' && ws && wantedCode !== null) {
          // The rolled code is live on the relay already: re-roll (a
          // handful of times), then let the relay mint one. Collisions are
          // tolerated by design — ADR-0021.
          //
          // The intent is carried in the upgrade URL now, and a re-rolled
          // code is a DIFFERENT room, so this is a re-dial rather than a
          // message on a socket whose room was already decided: the
          // Cloudflare relay is one Durable Object per code, and a socket
          // cannot move between rooms. `connect` recycles this socket
          // without a `leave` (review F6), exactly as the message form did.
          codeRerolls++
          wantedCode = codeRerolls <= CODE_REROLL_LIMIT ? generateRoomCode() : null
          // A re-roll continues the DELIBERATE create the user asked for,
          // so the fresh-join signal rides along (ADR-0049 addendum): a
          // collision must not cost the joiner their landing page.
          connect('create', undefined, freshJoin.value)
        } else {
          // Every other relay error, including `room_expired` (ADR-0026)
          // and `not_in_room`. The decision is pure + unit-tested in
          // src/lib/relayErrors.ts; the store only applies it.
          const outcome = describeRelayError(msg.code)
          if (outcome.retry === 'ignore') {
            // Review F6: OUR frame was refused (bad_state / bad_json /
            // unknown_type). The room and this socket are perfectly fine —
            // recycling the socket here would send `leave` and, if we are
            // the only peer, delete the very room we are standing in. Stay
            // live and let the next successful push carry the edit.
          } else if (outcome.retry === false) {
            // The room is gone for good: drop the stored code and stop.
            // Retrying would join-or-create a brand-new EMPTY room and
            // look like silent data loss to the household.
            if (outcome.message) error.value = outcome.message
            status.value = 'error'
            roomGone = true
            freshJoin.value = false
            sessionStorage.removeItem(ROOM_CODE_KEY)
            cleanupSocket()
          } else if (code.value) {
            // Transient (rate_limited, or a keepalive that raced a room
            // teardown): stay in the backoff loop and re-join by code.
            scheduleReconnect(code.value)
          } else {
            error.value = outcome.message ?? 'Room error'
            status.value = 'error'
            freshJoin.value = false
            cleanupSocket()
          }
        }
        break
      }
    }
  }

  function connect(role: 'create' | 'join', joinCode?: string, fresh = false) {
    // A DELIBERATE connect clears the "room is gone" latch — including
    // the join-or-create path, where re-joining re-establishes the room.
    // `fresh` is the caller's deliberate-join signal (ADR-0049 addendum):
    // a resume and a reconnect pass nothing, so both DISARM the flag and
    // can never move somebody's view even when they come back to `live`
    // with an empty plan.
    roomGone = false
    freshJoin.value = fresh
    // ADR-0063: the device's FIRST dial generates its identity (the owner's
    // "generated on first join" rule — dial-time, so the profile can ride
    // the upgrade URL and the first roster fan-out is already complete;
    // noted in the ADR). Idempotent: an existing identity is never re-minted.
    identity.generate()
    // The relay fixes this socket's roster-row id at dial (a `profile`
    // frame cannot change it) — remember it so the sheet's "you" marker
    // stays honest even if a later backup restore adopts a different id.
    joinedProfileId.value = identity.id
    // Review F6: this socket is being RECYCLED, not left. Sending `leave`
    // would tell the relay we are done with a room we intend to re-join,
    // and as the last peer that deletes the room and its state for
    // everyone. The socket close detaches us anyway (and the re-join
    // re-seeds from our own persisted stores).
    cleanupSocket({ sendLeave: false })
    status.value = 'connecting'
    error.value = null

    const socket = new WebSocket(
      // create carries the rolled code (or nothing, for the relay to mint
      // one); join carries the code it is aiming at. Both carry this
      // device's profile (ADR-0063).
      wsUrl(role, role === 'create' ? wantedCode : joinCode, {
        id: identity.id,
        name: identity.displayName,
      }),
    )
    ws = socket

    socket.onmessage = (event) => {
      // A superseded socket's frame is STALE by definition: `connect` has
      // already replaced `ws` (room switch, reconnect, or a `code_taken`
      // re-roll), so anything this queue still delivers describes the room
      // we left. Same guard as `onclose` below, and it matters most for
      // `peers` (ADR-0049): an old room's headcount landing after the new
      // room came up would put the wrong number on the chip until the next
      // membership change.
      if (ws !== socket) return
      try {
        handleMessage(JSON.parse(event.data as string))
      } catch {
        /* ignore malformed frames */
      }
    }
    socket.onclose = () => {
      if (ws !== socket) return // superseded by a newer connection
      ws = null
      stopKeepalive()
      // The roster describes who is CONNECTED (ADR-0063); this socket
      // just died, so its people list is stale. Degrades to the plain
      // count until the reconnect's roster fan-out re-fills it.
      members.value = null
      if (roomGone) return // the room is gone: no reconnect loop
      if (!code.value) {
        // Room never established (initial connect dropped / join rejected).
        status.value = 'error'
        freshJoin.value = false
        if (!error.value) error.value = 'Connection lost'
        return
      }
      // Once we have a code we always reconnect by re-joining it — even the
      // host, since the relay keeps the room (and its state) alive.
      scheduleReconnect(code.value)
    }
  }

  function scheduleReconnect(joinCode: string) {
    if (!code.value || roomGone) return
    status.value = 'connecting'
    // Review F5: never stack reconnects. An orphaned timer would fire
    // after a terminal error had latched `roomGone`, and its `connect()`
    // would clear that latch — i.e. resurrect a room the relay closed.
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** reconnectAttempts)
    reconnectAttempts++
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      // Re-check at FIRE time, not just at schedule time.
      if (roomGone || !code.value) return
      connect('join', joinCode)
    }, delay)
  }

  function cleanupSocket({ sendLeave = true }: { sendLeave?: boolean } = {}) {
    // The roster describes who is CONNECTED (ADR-0063); this socket is
    // ending, so its people list is stale the moment it dies. The sheet
    // degrades to the plain count until the next roster fan-out — a
    // reload mid-reconnect must not show former members as present.
    members.value = null
    // Keepalive first: a leaked interval would keep sending into a dead
    // socket forever, and would keep a room alive that nobody is in.
    stopKeepalive()
    // A queued edit cancelled here never reached the room: carry it as an
    // UNSENT edit so the next join publishes it instead of adopting an
    // older snapshot over it. Without this, a socket drop inside the
    // 300ms debounce silently loses the tap.
    if (localEditPending || pushTimer) carryUnsentEdit()
    // A queued edit can never reach the wire now; keeping the flag would
    // make the re-join ignore the room's snapshot FOREVER (a stuck
    // localEditPending is a permanent "don't apply remote state").
    localEditPending = false
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (pushTimer) {
      clearTimeout(pushTimer)
      pushTimer = null
    }
    if (ws) {
      const socket = ws
      ws = null
      // A recycled socket does not announce a leave (review F6): the
      // close below already detaches us, and `leave` would have the relay
      // delete a room we are about to re-join.
      if (sendLeave) {
        try {
          socket.send(JSON.stringify({ type: 'leave' }))
        } catch {
          /* already closing */
        }
      }
      socket.onclose = null
      socket.close()
    }
  }

  /**
   * Create a new room (host role). ADR-0021: the CODE is rolled here, on
   * the client, so the user can read it out before anyone joins; the relay
   * honours a free three-word code and refuses a taken one (we re-roll).
   */
  function create(preferredCode?: string) {
    reconnectAttempts = 0
    // A DELIBERATE new room: whatever the last one left unsent is not
    // this room's business, and publishing it would overwrite the new
    // room's state before it exists.
    unsentLocalEdit = false
    // A new room is a different room: the old one keeps no registration
    // for this device (ADR-0102) — dropped while its socket is open.
    unregisterPushEndpoint()
    wantedCode = preferredCode ? normalizeRoomCode(preferredCode) : generateRoomCode()
    codeRerolls = 0
    connect('create', undefined, true)
  }

  /**
   * Join an existing room by code (legacy or three-word, any spelling).
   *
   * `deliberate` says a PERSON asked for this join, which is what arms
   * `freshJoin` (ADR-0049 addendum). Every interactive caller leaves it
   * true: a `?room=` link, `Join now`, a rolled code. The one caller that
   * passes `false` is the ADR-0019 household AUTO-join, which runs on
   * every launch of a device that already has a saved room — arming it
   * there would move somebody off the tab they opened, once per session,
   * for a join they never asked for this time round.
   */
  function join(codeToJoin: string, deliberate = true) {
    const normalized = normalizeRoomCode(codeToJoin)
    if (!normalized) {
      error.value = 'That is not a room code'
      status.value = 'error'
      freshJoin.value = false
      return
    }
    // A join into a DIFFERENT code starts clean: an undelivered edit
    // belongs to the room we were in, not to this one. A re-join of the
    // SAME code (resume, reconnect) keeps it — that is the case it is for.
    if (code.value !== normalized) {
      unsentLocalEdit = false
      // A different room must not inherit this device's registration:
      // the old room's row is dropped while its socket is still open
      // (ADR-0102). A same-code re-join keeps the registration (the
      // relay row is keyed by room, and this socket is going back).
      unregisterPushEndpoint()
    }
    code.value = normalized
    sessionStorage.setItem(ROOM_CODE_KEY, code.value)
    reconnectAttempts = 0
    connect('join', code.value, deliberate)
  }

  /**
   * Re-join the room stored by a previous session (page reload). Returns
   * true when a resume was started. Cheap no-op when not in a room.
   */
  function resume(): boolean {
    if (status.value !== 'idle') return false
    const stored = sessionStorage.getItem(ROOM_CODE_KEY)
    if (!stored) return false
    code.value = stored
    connect('join', stored)
    return true
  }

  /**
   * Take a relay-supplied headcount, ignoring anything that is not one.
   *
   * A count of `0` for a room we are IN would be a lie (the relay counts
   * the socket asking), so a non-positive or missing number is treated as
   * "not known" rather than as a headcount -- the views already render
   * `null` distinctly. Kept in one place because the `peers` fan-out is
   * the only frame that still feeds it (ADR-0063 addendum: the admission
   * frames' `count` predates the roster arithmetic and no longer means
   * PEOPLE, so it is ignored).
   */
  function adoptPeerCount(value: unknown): void {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return
    peers.value = value
  }

  /**
   * Take a relay-supplied roster, accepting only well-formed rows
   * (ADR-0063): `id` null or a string, `name` a string. A frame without a
   * usable `members` array (an old relay) is silence — the roster stays
   * whatever it was, and the sheet degrades to the plain count.
   *
   * The roster IS the headcount (ADR-0063 2026-12-03 addendum): a
   * well-formed roster overwrites the count the same frame carried, so
   * the badge counts PEOPLE — deduped by profile id — even against a
   * relay that still counts sockets in `count`.
   */
  function adoptMembers(value: unknown): void {
    if (!Array.isArray(value)) return
    const roster: RosterMember[] = []
    for (const row of value) {
      if (typeof row !== 'object' || row === null) continue
      const { id, name } = row as Record<string, unknown>
      if (id !== null && typeof id !== 'string') continue
      if (typeof name !== 'string' || !name) continue
      roster.push({ id, name })
    }
    members.value = roster
    // The SAME sanity rule `adoptPeerCount` applies: a count of 0 for a
    // room this socket is in is a lie, so an (ill-formed) empty roster
    // leaves the last known count alone instead of publishing 0.
    if (roster.length > 0) peers.value = roster.length
  }

  /**
   * This device's push-subscription endpoint (ADR-0102), set by the
   * subscription composable after a successful sync. `notify` frames
   * carry it as `self` so the relay can exclude the ACTOR's own
   * subscription from the fan-out — the actor does not get pinged for
   * their own action. Null while no subscription is known (the frame
   * then simply omits `self`, and an older relay ignores the field).
   */
  const pushSelfEndpoint = ref<string | null>(null)

  function setPushSelfEndpoint(endpoint: string | null): void {
    pushSelfEndpoint.value = endpoint
  }

  /**
   * Register this device's push subscription for the CURRENT room
   * (ADR-0102): endpoint + keys as a `push_register` frame over the
   * existing socket. The relay stores the row keyed (room, endpoint);
   * subscriptions NEVER ride the room-sync payload. Silent no-op when
   * the socket is not live — the next join re-registers (subscription
   * lifecycle: every join is an upsert).
   */
  function sendPushRegister(
    endpoint: string,
    keys: { p256dh: string; auth: string },
  ): void {
    if (!socketLive()) return
    try {
      ws!.send(JSON.stringify({ type: 'push_register', endpoint, keys })) // socketLive proved open
    } catch {
      /* socket closing; the next join re-registers */
    }
  }

  /**
   * Drop this device's subscription row for the current room (the
   * toggle-off path, ADR-0102). Best-effort like every socket send.
   */
  function sendPushUnregister(endpoint: string): void {
    if (!socketLive()) return
    try {
      ws!.send(JSON.stringify({ type: 'push_unregister', endpoint })) // socketLive proved open
    } catch {
      /* socket closing; nothing to retry — the row is pruned on expiry */
    }
  }

  /**
   * Release this device's push registration for the room the socket is
   * about to leave (ADR-0102): an explicit `leave()`, or a deliberate
   * dial into a DIFFERENT room. Without it the former room keeps a live
   * endpoint row and keeps pushing to a device that is no longer there.
   * MUST run while the old socket is still open; best-effort otherwise —
   * a dead socket means the row prunes on expiry instead.
   */
  function unregisterPushEndpoint(): void {
    const endpoint = pushSelfEndpoint.value
    if (!endpoint) return
    sendPushUnregister(endpoint)
    setPushSelfEndpoint(null)
  }

  /**
   * Ask the relay to fan ONE household trigger out (ADR-0102): a `notify`
   * frame with the trigger key. The relay owns the copy, the dedupe
   * window and the delivery; the client never renders a page-local
   * notification. NOT throttled client-side — the trigger sites are
   * transition edges (0→1, all-checked), not bursts, and the relay's
   * dedupe window is the real guard.
   */
  function notify(key: PushTriggerKey): void {
    if (!socketLive()) return
    try {
      const self = pushSelfEndpoint.value
      ws!.send(JSON.stringify(self ? { type: 'notify', key, self } : { type: 'notify', key })) // socketLive proved open
    } catch {
      /* socket closing; the trigger is gone (best-effort by nature) */
    }
  }

  /**
   * Push a rename to the relay (ADR-0063): a `profile` frame carrying the
   * NEW name — the id is fixed at join and never re-sent. No-op when not
   * live: the next join carries the profile at upgrade, so the roster
   * converges anyway. NOT throttled client-side — a rename is a deliberate
   * single edit, and the relay's throttle only prices create/join.
   */
  function announceProfile(): void {
    if (!socketLive()) return
    try {
      ws!.send(JSON.stringify({ type: 'profile', name: identity.displayName })) // socketLive proved open
    } catch {
      /* socket closing; the next join re-announces */
    }
  }

  /** Leave the current room and go back to idle. */
  function leave() {
    // The old room must stop pushing to this device the moment we leave
    // it (ADR-0102) — sent while this room's socket is still open.
    unregisterPushEndpoint()
    code.value = null
    status.value = 'idle'
    error.value = null
    // The count described THAT room; keeping it would leave a chip
    // reading "3 in room" for a room this device is no longer in. The
    // roster describes those same people (ADR-0063) — same story.
    peers.value = null
    members.value = null
    joinedProfileId.value = null
    freshJoin.value = false
    reconnectAttempts = 0
    wantedCode = null
    roomGone = false
    sessionStorage.removeItem(ROOM_CODE_KEY)
    cleanupSocket()
    // Leaving ends the room's business: the local state is simply this
    // device's again, and a later join must adopt, not republish. After
    // cleanupSocket, so a push cancelled by the teardown cannot set it.
    unsentLocalEdit = false
    localEditPending = false
  }

  return {
    // state
    status,
    code,
    error,
    peers,
    members,
    joinedProfileId,
    pushSelfEndpoint,
    /**
     * Armed by a deliberate `join()`/`create()` and still unanswered by a
     * `live` frame. The app shell reads it to land a first-time joiner on
     * the recipes list (ADR-0049 addendum); a resume or a reconnect never
     * arms it, so neither can move the view. `leave()` and every terminal
     * failure disarm it, so a stale flag cannot navigate later.
     */
    freshJoin,
    // computed
    inRoom,
    resumableRoomCode,
    // actions
    roomLink,
    roomLinkFor,
    create,
    join,
    resume,
    leave,
    announceProfile,
    setPushSelfEndpoint,
    sendPushRegister,
    sendPushUnregister,
    notify,
    isApplyingRemote,
    startBackupImport,
  }
})
