import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { usePlanStore } from './plan'
import { useUiStore } from './ui'
import { useRoomStore, type RoomStatus } from './room'
import { useRatingStore } from './rating'
import { usePantryStore } from './pantry'
import { useIdentityStore } from './identity'
import { useQtyOverridesStore } from './groceryQtyOverrides'
import { STORE_SLICES, applyBackup } from '../lib/backup'
import { zipStore } from '../lib/zip'
import { useSubstitutionChoicesStore } from './substitutionChoices'

/**
 * Room store behaviour that the wire-level e2e cannot reach: what the
 * client does with a relay `error` frame, and how it numbers its
 * revisions. Driven through a fake WebSocket — no network, no browser.
 *
 * Review findings covered here: F4 (rev floor), F5 (orphaned reconnect
 * timer), F6 (a refused frame must not recycle the socket / send leave).
 */

const ROOM_CODE_KEY = 'mealime-planner:v1:room-code'
const ROOM_REV_KEY = 'mealime-planner:v1:room-rev'

/** Every socket the store ever constructed, in order. */
let sockets: FakeSocket[] = []

class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 3
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  readonly sent: Record<string, unknown>[] = []
  closed = false

  constructor(readonly url: string) {
    sockets.push(this)
    // The relay accepts the upgrade asynchronously; mirror that.
    setTimeout(() => this.onopen?.(), 0)
  }

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }

  close() {
    this.closed = true
    this.readyState = 3
    this.onclose?.()
  }

  /** Deliver a frame as if the relay had sent it. */
  receive(msg: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }

  frames(type: string): Record<string, unknown>[] {
    return this.sent.filter((f) => f.type === type)
  }

  get last() {
    return this.sent[this.sent.length - 1]
  }
}

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** The store's reconnect backoff starts at 1s. */
const BACKOFF_MS = 1000

let store: ReturnType<typeof useRoomStore>

/** Start a session: fresh pinia, fake globals, a created room. */
async function startRoom(joinCode = 'mauve-peacock-candle') {
  const room = useRoomStore()
  room.join(joinCode)
  await sleep(5) // let the fake socket open and send `join`
  const socket = sockets[sockets.length - 1]
  socket.receive({ type: 'created', code: joinCode, rev: 0 })
  return { room, socket }
}

beforeEach(() => {
  sockets = []
  ;(globalThis as Record<string, unknown>).WebSocket = FakeSocket
  ;(globalThis as Record<string, unknown>).sessionStorage = memoryStorage()
  ;(globalThis as Record<string, unknown>).localStorage = memoryStorage()
  ;(globalThis as Record<string, unknown>).location = { protocol: 'http:', host: 'localhost:4173' }
  setActivePinia(createPinia())
  store = useRoomStore()
})

afterEach(() => {
  store.leave()
})

describe('room store — a refused frame does not recycle the socket (F6)', () => {
  test('bad_state leaves a live socket live, with no leave and no reconnect', async () => {
    const { room, socket } = await startRoom()
    expect(room.status).toBe<RoomStatus>('live')

    // Our own snapshot was refused by the relay; the room is fine.
    socket.receive({ type: 'error', code: 'bad_state' })

    expect(room.status).toBe<RoomStatus>('live')
    expect(socket.closed).toBe(false)
    expect(socket.frames('leave')).toHaveLength(0)
    await sleep(BACKOFF_MS + 200)
    // No second socket was ever constructed.
    expect(sockets).toHaveLength(1)
  })

  test('bad_json / unknown_type are equally inert', async () => {
    for (const code of ['bad_json', 'unknown_type']) {
      sockets = []
      const { room, socket } = await startRoom()
      socket.receive({ type: 'error', code })
      expect(room.status).toBe<RoomStatus>('live')
      expect(socket.closed).toBe(false)
      store.leave()
    }
    expect(sockets.every((s) => s.frames('leave').length === 1)).toBe(true) // only the explicit leave()
  })

  test('a recycled socket never announces a leave (F6)', async () => {
    const { room, socket } = await startRoom()
    // rate_limited IS retryable, so a new socket is opened…
    socket.receive({ type: 'error', code: 'rate_limited' })
    expect(room.status).toBe<RoomStatus>('connecting')
    await sleep(BACKOFF_MS + 300)
    expect(sockets.length).toBeGreaterThan(1)
    // …but the socket it recycled did not tell the relay we left the room.
    expect(socket.frames('leave')).toHaveLength(0)
  })
})

describe('room store — reconnect timers cannot outlive a terminal error (F5)', () => {
  test('a scheduled reconnect is cancelled by the terminal error that follows', async () => {
    const { room, socket } = await startRoom()
    // Schedule a reconnect, then immediately hit the terminal case.
    socket.receive({ type: 'error', code: 'rate_limited' })
    expect(room.status).toBe<RoomStatus>('connecting')
    socket.receive({ type: 'error', code: 'room_expired' })
    expect(room.status).toBe<RoomStatus>('error')

    // Without the fix the orphaned timer fires here and connects() clears
    // `roomGone` — a new socket would appear and the room would be
    // join-or-created back into existence.
    await sleep(BACKOFF_MS + 300)
    expect(sockets).toHaveLength(1)
    expect(room.status).toBe<RoomStatus>('error')
  })

  test('repeated retryable errors keep exactly one pending reconnect', async () => {
    const { room, socket } = await startRoom()
    // Backoff grows with each attempt (1s, then 2s): without the
    // clear-before-schedule fix BOTH timers survive and the second fires
    // long after the first already opened a replacement socket.
    socket.receive({ type: 'error', code: 'rate_limited' })
    socket.receive({ type: 'error', code: 'rate_limited' })
    await sleep(BACKOFF_MS * 2 + 500)
    // One timer, not two: exactly one replacement socket.
    expect(sockets).toHaveLength(2)
    expect(room.status).toBe<RoomStatus>('connecting')
  })
})

describe('room store — revisions never restart (F4)', () => {
  test('created carries the per-code floor, so the seed lands above it', async () => {
    const room = useRoomStore()
    room.join('mauve-peacock-candle')
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    // The relay hands back the highest rev this code ever reached (the
    // room was deleted and re-created after everyone left).
    socket.receive({ type: 'created', code: 'mauve-peacock-candle', rev: 41 })

    const seeded = socket.frames('state')[0]
    expect(seeded).toBeDefined()
    expect(seeded.rev).toBe(42)
  })

  test('a stale snapshot from a re-created room never overwrites local state', async () => {
    const plan = usePlanStore()
    const { room, socket } = await startRoom()
    plan.replacePlan([{ variantId: 7, servings: 6 }], [])
    // A returning member reloads: the room was deleted meanwhile and a
    // fresh one reports a LOW rev, but our session remembers rev 9.
    sessionStorage.setItem(ROOM_REV_KEY, JSON.stringify({ code: 'mauve-peacock-candle', rev: 9 }))
    socket.receive({
      type: 'joined',
      code: 'mauve-peacock-candle',
      rev: 2,
      state: { plan: [], customItems: [], checked: {} },
    })

    // The low-rev snapshot is rejected — the local plan survives…
    expect(plan.plan).toHaveLength(1)
    expect(plan.plan[0].variantId).toBe(7)
    // …and what we push is newer than anything this tab ever saw.
    const pushed = socket.frames('state').at(-1)!
    expect(pushed.rev as number).toBeGreaterThan(9)
    expect(room.status).toBe<RoomStatus>('live')
  })

  test('the floor is remembered per code, never across codes', async () => {
    await startRoom('mauve-peacock-candle')
    sessionStorage.setItem(ROOM_REV_KEY, JSON.stringify({ code: 'mauve-peacock-candle', rev: 9 }))
    const other = useRoomStore()
    other.join('rose-thistle-moss')
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    socket.receive({ type: 'created', code: 'rose-thistle-moss', rev: 0 })
    expect(socket.frames('state')[0].rev).toBe(1)
  })

  test('a FRESH tab applies the state of the room it joins and does NOT echo it (F4 regression)', async () => {
    // The floor must never become a reason to IGNORE the room's current
    // state: a second device that has never been in this room has no
    // local state to protect, and its own localRev starts at 0.
    const plan = usePlanStore()
    const room = useRoomStore()
    room.join('amber-falcon-lantern')
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    socket.receive({
      type: 'joined',
      code: 'amber-falcon-lantern',
      rev: 3,
      state: { plan: [{ variantId: 42, servings: 6 }], customItems: [], checked: {} },
    })
    expect(plan.plan).toHaveLength(1)
    expect(plan.plan[0].variantId).toBe(42)
    // Adopting the snapshot leaves our state byte-identical to the room's,
    // so the joiner must NOT re-publish it at a higher rev: an echo can
    // only ever out-rank a peer's newer, still-in-flight push (ADR-0028).
    expect(socket.frames('state')).toHaveLength(0)
  })

  test('a joiner whose snapshot was REJECTED by the rev floor pushes its own state (F4)', async () => {
    const plan = usePlanStore()
    const room = useRoomStore()
    room.join('amber-falcon-lantern')
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    // This session already proved rev 9 for this code; the room (deleted
    // and re-created meanwhile) reports a lower rev, so the snapshot is
    // rejected — and then our state is the newest thing we can prove.
    sessionStorage.setItem(ROOM_REV_KEY, JSON.stringify({ code: 'amber-falcon-lantern', rev: 9 }))
    plan.replacePlan([{ variantId: 7, servings: 6 }], [])
    socket.receive({
      type: 'joined',
      code: 'amber-falcon-lantern',
      rev: 2,
      state: { plan: [], customItems: [], checked: {} },
    })
    expect(plan.plan).toHaveLength(1)
    const pushed = socket.frames('state').at(-1)!
    expect(pushed.rev as number).toBeGreaterThan(9)
    expect((pushed.state as { plan: unknown[] }).plan).toHaveLength(1)
  })

  test('joining an EMPTY room still seeds it with our state', async () => {
    const plan = usePlanStore()
    const room = useRoomStore()
    room.join('rose-thistle-moss')
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    socket.receive({ type: 'joined', code: 'rose-thistle-moss', rev: 0, state: null })
    expect(plan.plan).toHaveLength(0)
    expect(socket.frames('state')).toHaveLength(1)
  })
})

describe('cooked history is household state by default (ADR-0032)', () => {
  test('DEFAULT: the payload carries cookedHistory', async () => {
    const plan = usePlanStore()
    const ui = useUiStore()
    expect(ui.shareCookedHistory).toBe(true) // the flipped default
    const { socket } = await startRoom()
    plan.replaceCookedHistory([{ variantId: 7, cookedAt: 1000 }])
    await sleep(500) // debounce
    const pushed = socket.frames('state').at(-1)!
    expect((pushed.state as { cookedHistory?: unknown[] }).cookedHistory).toEqual([
      { variantId: 7, cookedAt: 1000 },
    ])
  })

  test('an explicit OPT-OUT keeps it off the wire, and a peer payload still merges in', async () => {
    const plan = usePlanStore()
    const ui = useUiStore()
    const { socket } = await startRoom()
    ui.shareCookedHistory = false
    plan.replaceCookedHistory([{ variantId: 7, cookedAt: 1000 }])
    await sleep(500)
    const pushed = socket.frames('state').at(-1)!
    // The key must be ABSENT, not empty: absence is what an older peer
    // reads as "this device shares nothing".
    expect('cookedHistory' in (pushed.state as object)).toBe(false)

    // …and history still ARRIVES from a peer that shares (an opt-out is
    // about sending, not about being cut off).
    socket.receive({
      type: 'state',
      rev: 40,
      state: {
        plan: [],
        customItems: [],
        checked: {},
        cookedHistory: [{ variantId: 9, cookedAt: 2000 }],
      },
    })
    expect(plan.cookedHistory).toEqual([
      { variantId: 9, cookedAt: 2000 },
      { variantId: 7, cookedAt: 1000 },
    ])
  })

  test('applying a peer history UNIONS it (a shorter peer never erases ours)', async () => {
    const plan = usePlanStore()
    const { socket } = await startRoom()
    plan.replaceCookedHistory([
      { variantId: 1, cookedAt: 10 },
      { variantId: 2, cookedAt: 20 },
      { variantId: 3, cookedAt: 30 },
    ])
    socket.receive({
      type: 'state',
      rev: 50,
      state: {
        plan: [],
        customItems: [],
        checked: {},
        // A phone that has cooked less, plus one row we already have.
        cookedHistory: [
          { variantId: 3, cookedAt: 30 },
          { variantId: 9, cookedAt: 90 },
        ],
      },
    })
    // Whole-state replace would have dropped 1 and 2; the union keeps them.
    expect(plan.cookedHistory.map((h) => h.variantId).sort()).toEqual([1, 2, 3, 9])
  })

  test('flipping the opt-out OFF afterwards sends a retroactive push without history', async () => {
    const plan = usePlanStore()
    const ui = useUiStore()
    const { socket } = await startRoom()
    plan.replaceCookedHistory([{ variantId: 7, cookedAt: 1000 }])
    await sleep(500)
    const withHistory = socket.frames('state').at(-1)!
    expect('cookedHistory' in (withHistory.state as object)).toBe(true)

    ui.shareCookedHistory = false
    await sleep(500)
    const optedOut = socket.frames('state').at(-1)!
    expect('cookedHistory' in (optedOut.state as object)).toBe(false)
  })

  test('two cooks of the same recipe in the same millisecond stay distinct (id disambiguates the pair)', () => {
    // qodo #4: (variantId, cookedAt) collides when two phones cook the same
    // recipe in the same ms; the merge must dedupe on the per-device id, not
    // the pair, or one cook silently vanishes.
    const plan = usePlanStore()
    plan.replaceCookedHistory([
      { variantId: 1, cookedAt: 1000, id: 'a' },
      { variantId: 1, cookedAt: 1000, id: 'b' },
    ])
    const added = plan.mergeCookedHistory([
      { variantId: 1, cookedAt: 1000, id: 'c' },
      // same pair but a different id — must NOT count as a duplicate.
    ])
    expect(added).toBe(true)
    expect(plan.cookedHistory).toHaveLength(3)
  })

  test('a joiner that already has local cooks republishes them to the room', async () => {
    // qodo #2: a joining phone with its own cook events must push them so
    // later peers receive them — adopting the snapshot silently would leave
    // the household's raw snapshot incomplete.
    const plan = usePlanStore()
    const ui = useUiStore()
    ui.shareCookedHistory = true
    // Local cooks the relay does NOT yet hold.
    plan.replaceCookedHistory([{ variantId: 5, cookedAt: 50, id: 'local' }])
    const { socket } = await startRoom('rose-thistle-moss')
    await sleep(5)
    // Peer's snapshot arrives, UNIONing its history onto ours.
    socket.receive({
      type: 'state',
      rev: 60,
      state: {
        plan: [],
        customItems: [],
        checked: {},
        cookedHistory: [{ variantId: 8, cookedAt: 80, id: 'peer' }],
      },
    })
    // The inbound union pulled in a new row (applyRemote's finally
    // reconciliation) → the device republishes at a higher rev.
    await sleep(5)
    const outbound = socket.frames('state').at(-1)!
    expect(outbound.rev).toBeGreaterThan(60)
    const shared = (outbound.state as { cookedHistory?: unknown[] }).cookedHistory
    expect(shared).toBeDefined()
    expect(
      (shared as { variantId: number }[]).map((h) => h.variantId).sort(),
    ).toEqual([5, 8])
  })

  test('a joiner adopting a snapshot SMALLER than its own history republishes the missing rows (CodeRabbit mirror case)', async () => {
    // inboundAdded only sees rows the snapshot had that we lacked. A
    // joiner with local cooks adopting an EMPTY room's history returns
    // added=false and (ADR-0028) does not push — its cooks would never
    // reach the household. The union-vs-incoming check catches this.
    const plan = usePlanStore()
    const ui = useUiStore()
    ui.shareCookedHistory = true
    plan.replaceCookedHistory([{ variantId: 5, cookedAt: 50, id: 'local' }])
    const { socket } = await startRoom('rose-thistle-moss')
    await sleep(5)
    // Empty-room snapshot: the key is PRESENT but holds nothing (a join
    // answers `created` for an unknown code, so a seeded empty room is a
    // `joined`-shaped state with an empty history list).
    socket.receive({
      type: 'state',
      rev: 60,
      state: { plan: [], customItems: [], checked: {}, cookedHistory: [] },
    })
    await sleep(5)
    const outbound = socket.frames('state').at(-1)!
    expect(outbound.rev).toBeGreaterThan(60)
    const shared = (outbound.state as { cookedHistory?: unknown[] }).cookedHistory
    expect(shared).toBeDefined()
    expect((shared as { variantId: number }[]).map((h) => h.variantId)).toEqual([5])
  })

  test('a snapshot WITHOUT the history key (opted-out sender) never reconciles', async () => {
    // Absence means "don't touch" (ADR-0028 member rule): if absence
    // reconciled, every receipt of a history-less state would republish
    // our rows at a higher rev forever — a two-peer rev ping-pong.
    const plan = usePlanStore()
    plan.replaceCookedHistory([{ variantId: 5, cookedAt: 50, id: 'local' }])
    const { socket } = await startRoom('rose-thistle-moss')
    await sleep(500) // our own push flushes; note the LAST frame's rev
    const baseline = socket.frames('state').at(-1)!.rev
    socket.receive({
      type: 'state',
      rev: baseline + 1,
      state: { plan: [], customItems: [], checked: {} },
    })
    await sleep(500)
    // The only state frame after the inbound one is the pre-existing
    // baseline push; a reconcile would have minted a strictly higher rev.
    expect(socket.frames('state').at(-1)!.rev).toBe(baseline)
    expect(plan.cookedHistory.map((h) => h.variantId)).toEqual([5])
  })

  test('the capped-history merge is deterministic and counts only RETAINED rows (no rev ping-pong)', () => {
    // CodeRabbit: two devices holding 199 shared newer events plus
    // DIFFERENT events at the boundary timestamp must sort identically
    // (stable event-key tie-break), and an inbound event the cap discards
    // must not report an addition — otherwise each device republishes its
    // unchanged history forever.
    const plan = usePlanStore()
    const existing = Array.from({ length: 199 }, (_, i) => ({
      variantId: i + 1,
      cookedAt: 100_000 + (199 - i), // newest first, all newer than the edge
    }))
    plan.replaceCookedHistory(existing)
    // OUR edge event vs the peer's, same timestamp, different identity:
    // both sides sort deterministically, so exactly ONE survives on every
    // device and the discarded one is never counted as added.
    plan.replaceCookedHistory([...existing, { variantId: 500, cookedAt: 50_000, id: 'ours' }])
    const added = plan.mergeCookedHistory([
      ...existing,
      { variantId: 500, cookedAt: 50_000, id: 'theirs' },
    ])
    expect(added).toBe(false)
    expect(plan.cookedHistory).toHaveLength(200)
    expect(plan.cookedHistory.at(-1)).toEqual({ variantId: 500, cookedAt: 50_000, id: 'ours' })
  })

  test('restore keeps event ids, so the next merge dedupes instead of double-counting', () => {
    // CodeRabbit: export/import used to strip the id, so a restored copy
    // keyed by the pair while peers keyed the same event by id — the next
    // merge counted it twice.
    const plan = usePlanStore()
    plan.replaceCookedHistory([{ variantId: 5, cookedAt: 100, id: 'peer-9' }])
    plan.mergeCookedHistory([{ variantId: 5, cookedAt: 100, id: 'peer-9' }])
    expect(plan.cookedHistory).toHaveLength(1)
  })

  test('minted ids survive a counter reset: a fresh session never collides with persisted ids', () => {
    // CodeRabbit: cookIdSeq was a bare module counter — a reload restarted
    // it at 0 while persisted history kept ids 0..N, so a NEW cook could
    // collide with an OLD row and the merge would drop the inbound event.
    const plan = usePlanStore()
    plan.replaceCookedHistory([
      { variantId: 1, cookedAt: 10, id: '0' },
      { variantId: 1, cookedAt: 11, id: '1' },
    ])
    plan.markCooked(2)
    const minted = plan.cookedHistory[0]!
    // The minted id cannot be a plain sequential number.
    expect(minted.id).not.toBe('2')
    expect(Number.isNaN(Number(minted.id))).toBe(true)
  })
})

describe('room store — quick filters are household state (ADR-0028)', () => {
  test('a payload WITH filters is applied, unknown members are repaired', async () => {
    const { socket } = await startRoom()
    socket.receive({
      type: 'state',
      rev: 99,
      state: {
        plan: [],
        customItems: [],
        checked: {},
        filters: {
          diets: ['vegan', 'keto'],
          protein: 'fish',
          sortBy: 'time',
          favOnly: true,
          source: 'new',
          // A peer still on the pre-ADR-0105 code sends the retired
          // boolean; normalizeSource drops it (ADR-0105), so only the
          // explicit `source` above survives.
          proOnly: true,
        },
      },
    })
    const ui = useUiStore()
    // The unknown diet id is dropped, the missing members take defaults.
    expect(ui.quickFilters.diets).toEqual(['vegan'])
    expect(ui.quickFilters.protein).toBe('fish')
    expect(ui.quickFilters.sortBy).toBe('time')
    // `source` is HOUSEHOLD state (ADR-0054 §3), so the explicit value wins.
    expect(ui.quickFilters.source).toBe('new')
    // …but `favOnly` is PERSONAL: a peer's switch must not be adopted
    // (it would blank a device whose favourites differ).
    expect(ui.quickFilters.favOnly).toBe(false)
  })

  test('a peer still sending proOnly lands on All (ADR-0105)', async () => {
    // An older phone in the household runs the pre-ADR-0105 build and
    // sends `{ proOnly: true }` with no `source` key. The PRO facet no
    // longer exists, so the legacy key is dropped and the tab reads All —
    // never a facet the UI cannot render.
    const { socket } = await startRoom()
    socket.receive({
      type: 'state',
      rev: 98,
      state: { plan: [], customItems: [], checked: {}, filters: { diets: [], proOnly: true } },
    })
    const ui = useUiStore()
    // One spelling survives: the legacy key is not carried into the state.
    expect('proOnly' in ui.quickFilters).toBe(false)
    expect(ui.quickFilters.source).toBe('all')
  })

  test('favOnly stays local even when it is already on here', async () => {
    const ui = useUiStore()
    ui.quickFilters = { ...ui.quickFilters, favOnly: true }
    const { socket } = await startRoom()
    // The wire never carries it…
    const seeded = socket.frames('state')[0]
    expect('favOnly' in ((seeded.state as { filters?: object }).filters ?? {})).toBe(false)
    // …and an inbound payload cannot switch it off.
    socket.receive({
      type: 'state',
      rev: 99,
      state: { plan: [], customItems: [], checked: {}, filters: { favOnly: false } },
    })
    expect(ui.quickFilters.favOnly).toBe(true)
  })

  test('a payload WITHOUT filters (older peer) leaves the local selection alone', async () => {
    const ui = useUiStore()
    ui.quickFilters = { ...ui.quickFilters, diets: ['vegetarian'], maxTime: 45 }
    const { socket } = await startRoom()
    socket.receive({
      type: 'state',
      rev: 99,
      state: { plan: [], customItems: [], checked: {} },
    })
    expect(ui.quickFilters.diets).toEqual(['vegetarian'])
    expect(ui.quickFilters.maxTime).toBe(45)
  })

  test('a queued local edit is not clobbered by a snapshot older than its push', async () => {
    const ui = useUiStore()
    const plan = usePlanStore()
    const { socket } = await startRoom()
    // Local edit: the debounce (300ms) is still open when the peer's
    // older snapshot lands. Without the guard, the push built at fire time
    // re-broadcasts the peer's value and the household converges on the
    // WRONG answer even though this edit is the newer fact.
    ui.quickFilters = { ...ui.quickFilters, diets: ['vegan'] }
    socket.receive({
      type: 'state',
      rev: 50,
      state: { plan: [], customItems: [], checked: {}, filters: { diets: ['no-pork'] } },
    })
    expect(ui.quickFilters.diets).toEqual(['vegan'])

    await sleep(500)
    // The push carries OUR state at a higher rev…
    const pushed = socket.frames('state').at(-1)!
    expect((pushed.state as { filters: { diets: string[] } }).filters.diets).toEqual(['vegan'])
    expect(pushed.rev as number).toBeGreaterThan(50)
    // …and a later peer push still applies normally.
    socket.receive({
      type: 'state',
      rev: (pushed.rev as number) + 1,
      state: { plan: [], customItems: [], checked: {}, filters: { diets: ['no-meat'] } },
    })
    expect(ui.quickFilters.diets).toEqual(['no-meat'])
    void plan
  })

  test('an edit made while the socket is not live is published, not silently dropped', async () => {
    const ui = useUiStore()
    const room = useRoomStore()
    // The join is in flight (connecting, code set — the ~1s a room takes
    // to come up): a filter tap in that window has nowhere to go…
    room.join('amber-falcon-lantern')
    ui.quickFilters = { ...ui.quickFilters, diets: ['vegan'] }
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    // …and the join response carries the room's OLDER state. Silently
    // adopting it would swallow the edit with nothing to republish it.
    socket.receive({
      type: 'joined',
      code: 'amber-falcon-lantern',
      rev: 4,
      state: { plan: [], customItems: [], checked: {}, filters: { diets: [] } },
    })
    expect(ui.quickFilters.diets).toEqual(['vegan'])
    const pushed = socket.frames('state').at(-1)!
    expect((pushed.state as { filters: { diets: string[] } }).filters.diets).toEqual(['vegan'])
    expect(pushed.rev as number).toBeGreaterThan(4)
  })

  test('an edit made with NO room at all never claims a pending publish', async () => {
    // The flag exists to protect a join in flight. With no room, there is
    // no join to protect: carrying the flag would make a join much later
    // skip the household's snapshot and push a stale local plan over it
    // (qodo 2).
    const ui = useUiStore()
    const plan = usePlanStore()
    plan.replacePlan([{ variantId: 7, servings: 6 }], [])
    ui.quickFilters = { ...ui.quickFilters, diets: ['vegan'] }
    const room = useRoomStore()
    room.join('amber-falcon-lantern')
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    // The household has its own plan: it must win.
    socket.receive({
      type: 'joined',
      code: 'amber-falcon-lantern',
      rev: 4,
      state: { plan: [{ variantId: 42, servings: 6 }], customItems: [], checked: {} },
    })
    expect(plan.plan[0].variantId).toBe(42)
    // The household payload carried no `filters` at all, so the local
    // selection is left alone (absence = "don't touch", ADR-0028).
    expect(ui.quickFilters.diets).toEqual(['vegan'])
    // A payload that DOES carry filters still wins.
    socket.receive({
      type: 'state',
      rev: 6,
      state: { plan: [], customItems: [], checked: {}, filters: { diets: [] } },
    })
    expect(ui.quickFilters.diets).toEqual([])
  })

  test('a socket dropped inside the debounce keeps the edit for the next join', async () => {
    const ui = useUiStore()
    const { room, socket } = await startRoom()
    ui.quickFilters = { ...ui.quickFilters, diets: ['vegan'] }
    // The socket dies before the 300ms push fires.
    socket.receive({ type: 'error', code: 'rate_limited' })
    expect(socket.frames('state').at(-1)!.state).toBeDefined()
    await sleep(BACKOFF_MS + 400) // reconnected
    expect(sockets.length).toBeGreaterThan(1)
    const rejoined = sockets[sockets.length - 1]
    // The relay answers the re-join with an EMPTY room (no state).
    rejoined.receive({ type: 'joined', code: 'mauve-peacock-candle', rev: 1 })
    expect(ui.quickFilters.diets).toEqual(['vegan'])
    // The re-join republished our edit rather than dropping it.
    const pushed = rejoined.frames('state').at(-1)!
    expect((pushed.state as { filters?: { diets?: string[] } }).filters?.diets).toEqual(['vegan'])
  })

  test('leaving a room clears the undelivered-edit state', async () => {
    const ui = useUiStore()
    const room = useRoomStore()
    ui.quickFilters = { ...ui.quickFilters, diets: ['vegan'] }
    room.join('amber-falcon-lantern')
    await sleep(5)
    sockets[sockets.length - 1].receive({ type: 'created', code: 'amber-falcon-lantern', rev: 0 })
    ui.quickFilters = { ...ui.quickFilters, diets: ['no-meat'] }
    room.leave()
    // A later join into a DIFFERENT room must adopt, not republish.
    room.join('rose-thistle-moss')
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    socket.receive({
      type: 'joined',
      code: 'rose-thistle-moss',
      rev: 9,
      state: { plan: [{ variantId: 42, servings: 6 }], customItems: [], checked: {}, filters: { diets: ['vegan'] } },
    })
    expect(ui.quickFilters.diets).toEqual(['vegan'])
    expect(usePlanStore().plan[0].variantId).toBe(42)
  })

  test('the filters travel in the snapshot, and a change is pushed', async () => {
    const ui = useUiStore()
    const { socket } = await startRoom()
    const seeded = socket.frames('state')[0]
    // Everything except the personal `favOnly` half (ADR-0028).
    expect((seeded.state as { filters?: unknown }).filters).toEqual({
      diets: ui.quickFilters.diets,
      protein: ui.quickFilters.protein,
      mealType: ui.quickFilters.mealType,
      maxTime: ui.quickFilters.maxTime,
      sortBy: ui.quickFilters.sortBy,
      source: ui.quickFilters.source,
    })

    ui.quickFilters = { ...ui.quickFilters, sortBy: 'latest' }
    await sleep(500) // PUSH_DEBOUNCE_MS
    const pushed = socket.frames('state').at(-1)!
    expect((pushed.state as { filters: { sortBy: string } }).filters.sortBy).toBe('latest')
  })

  test('a peer clear lands even while a local plan edit is queued (ADR-0082)', async () => {
    // Tombstones are monotonic deletions — they cannot clobber the queued
    // edit the way an LWW merge could, so they are applied even in the
    // acceptRemote withholding window. Withholding them would let the
    // queued push replace the relay's stored state with a snapshot that
    // still holds the cleared rating and lacks its tombstone (review).
    const { socket } = await startRoom()
    const ratings = useRatingStore()
    ratings.setRating(7, 4, 1_000)
    await sleep(500) // the immediate rating push drains (localEditPending=false)
    const plan = usePlanStore()
    plan.replacePlan([{ variantId: 7, servings: 6 }], [])
    // Still inside the debounce window: a peer snapshot carries a clear.
    socket.receive({
      type: 'state',
      rev: 3,
      state: { plan: [], customItems: [], checked: {}, ratingTombstones: { '7': 5_000 } },
    })
    expect(ratings.ratingFor(7)).toBe(0)
    expect(ratings.tombstones['7']).toBe(5_000)
  })
})

describe('room store — quantity overrides are household state (ADR-0100)', () => {
  test('the seeded snapshot carries qtyOverrides ALWAYS — even empty', async () => {
    const { socket } = await startRoom()
    const seeded = socket.frames('state')[0]
    expect((seeded.state as Record<string, unknown>).qtyOverrides).toEqual({})
  })

  test('a payload WITH qtyOverrides is applied and normalized (a buggy peer cannot break the store)', async () => {
    const { socket } = await startRoom()
    const before = socket.frames('state').length
    socket.receive({
      type: 'state',
      rev: 99,
      state: {
        plan: [],
        customItems: [],
        checked: {},
        qtyOverrides: { 'egg||ml': '  500 ml ', junk: '', zero: 0 },
      },
    })
    const store = useQtyOverridesStore()
    expect(store.map).toEqual({ 'egg||ml': '500 ml' })
    // Adoption is not echoed back — the mutation ran inside
    // `applyingRemote`, so the sync watcher never queued a push.
    expect(socket.frames('state')).toHaveLength(before)
  })

  test('a payload WITHOUT qtyOverrides (older peer) leaves the local map alone', async () => {
    const store = useQtyOverridesStore()
    store.set('peach||row', '3 peaches')
    const { socket } = await startRoom()
    socket.receive({
      type: 'state',
      rev: 99,
      state: { plan: [], customItems: [], checked: {} },
    })
    // Absence means "don't touch", NEVER a wipe (ADR-0028).
    expect(store.map).toEqual({ 'peach||row': '3 peaches' })
  })

  test('a local override edit rides the snapshot when pushed', async () => {
    const { socket } = await startRoom()
    const store = useQtyOverridesStore()
    store.set('soy sauce||tbsp', '4 tbsp')
    await sleep(500) // PUSH_DEBOUNCE_MS — the debounced override push drains
    const pushed = socket.frames('state').at(-1)
    expect(((pushed?.state ?? {}) as Record<string, unknown>).qtyOverrides).toEqual({
      'soy sauce||tbsp': '4 tbsp',
    })
  })
})

describe('room store — terminal errors stop the loop', () => {
  test('room_expired clears the stored code but keeps it for the UI', async () => {
    const { room, socket } = await startRoom()
    expect(sessionStorage.getItem(ROOM_CODE_KEY)).toBe('mauve-peacock-candle')
    socket.receive({ type: 'error', code: 'room_expired', reason: 'inactive' })

    expect(room.status).toBe<RoomStatus>('error')
    expect(room.error).toContain('expired')
    // The code stays readable (header chip, household toast)…
    expect(room.code).toBe('mauve-peacock-candle')
    // …but the session no longer resumes a dead room.
    expect(sessionStorage.getItem(ROOM_CODE_KEY)).toBeNull()
    await sleep(BACKOFF_MS + 200)
    expect(sockets).toHaveLength(1)
  })
})

describe('room store — peer count is the relay\'s to report (ADR-0049)', () => {
  test('starts unknown, then reads the count off the `peers` fan-out', async () => {
    const room = useRoomStore()
    // "Unknown" is a real third state, distinct from any number: the views
    // render it differently from a room with one member. The admission
    // frame's `count` is a legacy field that no longer means PEOPLE
    // (ADR-0063 addendum) — it must NOT feed the badge.
    expect(room.peers).toBeNull()
    room.join('mauve-peacock-candle')
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    socket.receive({ type: 'created', code: 'mauve-peacock-candle', rev: 0, count: 3 })
    expect(room.peers).toBeNull()
    socket.receive({ type: 'peers', count: 1, members: [{ id: 'p1', name: 'Brave Otter' }] })
    expect(room.peers).toBe(1)
  })

  test('a `peers` fan-out moves the count without touching anything else', async () => {
    const { room, socket } = await startRoom()
    socket.receive({ type: 'created', code: 'mauve-peacock-candle', rev: 0, count: 1 })
    socket.receive({ type: 'peers', count: 2 })
    expect(room.peers).toBe(2)
    // A departure is the same frame with a smaller number — nothing
    // distinguishes leaving from joining, and nothing should.
    socket.receive({ type: 'peers', count: 1 })
    expect(room.peers).toBe(1)
    expect(room.status).toBe<RoomStatus>('live')
    expect(room.code).toBe('mauve-peacock-candle')
  })

  test('the roster IS the headcount: two tabs of one device are ONE person', async () => {
    // The exact defect the ADR-0063 2026-12-03 addendum fixes: a relay
    // (or an older one) that still counts SOCKETS in `count` cannot leak
    // that number into the badge, because a well-formed roster overwrites
    // it with the PEOPLE count.
    const { room, socket } = await startRoom()
    const id = '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b'
    socket.receive({ type: 'created', code: 'mauve-peacock-candle', rev: 0, count: 3 })
    socket.receive({ type: 'peers', count: 3, members: [{ id, name: 'Brave Otter' }] })
    expect(room.members).toEqual([{ id, name: 'Brave Otter' }])
    expect(room.peers).toBe(1) // PEOPLE, not the 3 sockets the count claimed
  })

  test('a nonsense count is ignored rather than displayed', async () => {
    const { room, socket } = await startRoom()
    socket.receive({ type: 'peers', count: 2 })
    // A relay we do not recognise could send anything; a count of zero in
    // a room this socket is in is a lie, and a fractional one is not a
    // headcount. Both leave the last known value alone.
    for (const bogus of [0, -1, 1.5, 'two', null, undefined]) {
      socket.receive({ type: 'peers', count: bogus })
      expect(room.peers).toBe(2)
    }
  })

  test('leaving forgets the count — it described that room', async () => {
    const { room, socket } = await startRoom()
    socket.receive({ type: 'peers', count: 4 })
    expect(room.peers).toBe(4)
    room.leave()
    // Otherwise a chip keeps reading "4 in room" for a room this device
    // is no longer in.
    expect(room.peers).toBeNull()
  })
})

describe('room store — the plan identity is household state (ADR-0034)', () => {
  test('a peer adopts the room\'s plan identity, so cooks group the same way on both phones', async () => {
    const plan = usePlanStore()
    const { socket } = await startRoom()
    socket.receive({
      type: 'state',
      rev: 99,
      state: {
        plan: [{ variantId: 7, servings: 6 }],
        customItems: [],
        checked: {},
        planIdentity: { planId: 'plan-household', planCreatedAt: 1000 },
      },
    })
    expect(plan.planId).toBe('plan-household')
    expect(plan.planCreatedAt).toBe(1000)
    // The adopted plan is the one a cook here is attributed to.
    expect(plan.cookPlanIdentity(7).planId).toBe('plan-household')
  })

  test('an ABSENT planIdentity is "don\'t touch" — and never a stale id either', async () => {
    const plan = usePlanStore()
    plan.addToPlan({ id: 1, serving_count: 6 } as never, 6)
    const mine = plan.ensurePlanIdentity()
    const { socket } = await startRoom()
    // A peer running older code sends no planIdentity key at all. It DID
    // replace the plan, so the plan's own rules re-derive the identity: a
    // fresh id for the plan it just sent us. What must never happen is
    // adopting a STALE id (this device's, before the replace) or one the
    // peer never said.
    socket.receive({
      type: 'state',
      rev: 99,
      state: { plan: [{ variantId: 2, servings: 3 }], customItems: [], checked: {} },
    })
    expect(plan.plan.map((e) => e.variantId)).toEqual([2])
    expect(plan.planId).not.toBe('')
    expect(plan.planId).not.toBe(mine.planId)
  })

  test('a plan identity is ALWAYS published: the object, or null for no plan', async () => {
    const plan = usePlanStore()
    const { socket } = await startRoom()
    await sleep(500) // let the join push flush
    // An empty plan publishes null — "there is no current plan" is an
    // answer, distinct from the absent key an older peer sends.
    expect((socket.frames('state').at(-1)!.state as { planIdentity?: unknown }).planIdentity).toBeNull()

    plan.addToPlan({ id: 3, serving_count: 4 } as never, 4)
    const identity = plan.ensurePlanIdentity()
    plan.removeFromPlan(3)
    plan.addToPlan({ id: 3, serving_count: 4 } as never, 4)
    await sleep(500) // PUSH_DEBOUNCE_MS
    // Cooking the meal out emptied the plan and ended that identity, so
    // the plan is published with the NEW one it was restarted under.
    expect(plan.planId).not.toBe(identity.planId)
    const pushed = socket.frames('state').at(-1)!.state as {
      planIdentity?: { planId: string; planCreatedAt: number }
    }
    expect(pushed.planIdentity).toEqual({
      planId: plan.planId,
      planCreatedAt: plan.planCreatedAt,
    })
  })

  test('a planIdentity of null CLEARS the identity (the plan is empty)', async () => {
    const plan = usePlanStore()
    plan.addToPlan({ id: 1, serving_count: 6 } as never, 6)
    plan.ensurePlanIdentity()
    const { socket } = await startRoom()
    socket.receive({
      type: 'state',
      rev: 99,
      state: { plan: [], customItems: [], checked: {}, planIdentity: null },
    })
    expect(plan.planId).toBe('')
    expect(plan.planCreatedAt).toBe(0)
  })

  test('cook events keep their plan provenance across the wire', async () => {
    const plan = usePlanStore()
    const { socket } = await startRoom()
    plan.addToPlan({ id: 4, serving_count: 4 } as never, 4)
    const identity = plan.ensurePlanIdentity()
    plan.markCooked(4)
    await sleep(500) // PUSH_DEBOUNCE_MS
    const sent = socket.frames('state').at(-1)!.state as {
      cookedHistory: { planId?: string; planCreatedAt?: number }[]
    }
    // Cooking the last meal out ENDS that plan, so the event must name
    // the identity captured before the mark, not the (now empty) one.
    expect(sent.cookedHistory[0].planId).toBe(identity.planId)
    expect(sent.cookedHistory[0].planCreatedAt).toBe(identity.planCreatedAt)
  })
})

describe('room store — the pantry is household state (ADR-0090)', () => {
  test('a local pantry edit rides the snapshot', async () => {
    const { socket } = await startRoom()
    const pantry = usePantryStore()
    pantry.add('Butter')
    await sleep(500) // PUSH_DEBOUNCE_MS
    const pushed = socket.frames('state').at(-1)!
    expect((pushed.state as { pantry?: unknown[] }).pantry).toEqual([
      { name: 'Butter', nameKey: 'butter' },
    ])
  })

  test('a peer payload adopts the pantry through the normalization funnel', async () => {
    const pantry = usePantryStore()
    const { socket } = await startRoom()
    const before = socket.frames('state').length
    socket.receive({
      type: 'joined',
      code: 'mauve-peacock-candle',
      rev: 3,
      state: {
        plan: [],
        customItems: [],
        checked: {},
        // A buggy peer's stale key: the receiver re-derives the identity
        // from the name, so the row lands canonical ('butter').
        pantry: [{ name: 'Butter', nameKey: 'stale-key' }],
      },
    })
    expect(pantry.list).toEqual([{ name: 'Butter', nameKey: 'butter' }])
    // Adoption is not echoed back: no push beyond what the join already sent.
    expect(socket.frames('state')).toHaveLength(before)
  })

  test('a payload WITHOUT pantry (older peer) leaves the local list alone', async () => {
    const pantry = usePantryStore()
    // Added while no room exists: nothing is queued as an unsent edit, so
    // this is the pure adoption path.
    pantry.add('Butter')
    const room = useRoomStore()
    room.join('mauve-peacock-candle')
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    socket.receive({
      type: 'joined',
      code: 'mauve-peacock-candle',
      rev: 3,
      state: { plan: [], customItems: [], checked: {} },
    })
    expect(pantry.list).toEqual([{ name: 'Butter', nameKey: 'butter' }])
    // Absence = don't-touch: the adoption must not echo a wipe — and it
    // must not push, either: a post-adoption push re-sends the whole LWW
    // state at maxSeenRev+1 and races a peer's in-flight edit (the exact
    // freeze the no-echo rule exists to prevent, kody PR #92). The room
    // learns the pantry on the next genuine edit (ADR-0090).
    expect(socket.frames('state')).toHaveLength(0)
  })
})

/**
 * `freshJoin` (ADR-0049 addendum): the ONE signal that separates "somebody
 * asked to be in a room" from "the store re-established the room on its
 * own". The app shell lands a fresh joiner with an empty plan on the
 * recipes list, and this flag is the whole guard — so the two false
 * positives (a page reload, a dropped socket) matter more than the happy
 * path, and each gets its own test.
 */
describe('the fresh-join signal', () => {
  test('a deliberate join arms it and a live answer does NOT disarm it', async () => {
    expect(store.freshJoin).toBe(false)
    store.join('amber-falcon-lantern')
    expect(store.freshJoin).toBe(true)
    await sleep(5)
    const socket = sockets[sockets.length - 1]
    socket.receive({ type: 'joined', code: 'amber-falcon-lantern', rev: 3, count: 1 })
    // Still armed: the consumer is the app shell's watcher on this very
    // transition, so clearing it on `live` would swallow the landing.
    expect(store.freshJoin).toBe(true)
    expect(store.status).toBe('live')
  })

  test('a deliberate create arms it too (Settings → New code)', async () => {
    store.create()
    expect(store.freshJoin).toBe(true)
  })

  test('a page-reload RESUME never arms it', async () => {
    // Exactly what onMounted does on a reload: a code in sessionStorage
    // and no deliberate call. Landing somebody on the recipes list
    // because they reloaded /plan would be a bug, not a feature.
    sessionStorage.setItem(ROOM_CODE_KEY, 'rose-thistle-moss')
    expect(store.resume()).toBe(true)
    expect(store.freshJoin).toBe(false)
    await sleep(5)
    sockets[sockets.length - 1].receive({ type: 'joined', code: 'rose-thistle-moss', rev: 1 })
    expect(store.status).toBe('live')
    expect(store.freshJoin).toBe(false)
  })

  test('an automatic RECONNECT disarms it, even with an empty plan', async () => {
    const { socket } = await startRoom()
    store.freshJoin = false // the app shell consumed it on the first live
    socket.close() // the relay went away
    expect(store.status).toBe('connecting')
    await sleep(BACKOFF_MS + 200) // the reconnect timer fires
    const rejoined = sockets[sockets.length - 1]
    expect(rejoined.url).toContain('mauve-peacock-candle')
    rejoined.receive({ type: 'joined', code: 'mauve-peacock-candle', rev: 1 })
    expect(store.status).toBe('live')
    // This is the regression the flag exists for: a live room, an empty
    // plan, and still no navigation.
    expect(store.freshJoin).toBe(false)
  })

  test('the ADR-0019 household AUTO-join is deliberately unarmed (review kody)', async () => {
    // It runs on EVERY launch of a device with a saved household room, so
    // arming it would move somebody off the tab they opened, once per
    // session, for a join they did not ask for this time round.
    store.join('amber-falcon-lantern', false)
    expect(store.freshJoin).toBe(false)
    await sleep(5)
    sockets[sockets.length - 1].receive({ type: 'joined', code: 'amber-falcon-lantern', rev: 1 })
    expect(store.status).toBe('live')
    expect(store.freshJoin).toBe(false)
  })

  test('leave() disarms it — a stale flag cannot navigate later', async () => {
    await startRoom()
    store.leave()
    expect(store.freshJoin).toBe(false)
  })

  test('a refused code disarms it instead of failing to arm', async () => {
    store.join('not-a-code')
    expect(store.status).toBe('error')
    expect(store.freshJoin).toBe(false)
  })

  test('a room_expired answer disarms it', async () => {
    const { socket } = await startRoom()
    socket.receive({ type: 'error', code: 'room_expired' })
    expect(store.status).toBe('error')
    expect(store.freshJoin).toBe(false)
  })
})

/* ---------------------------------------------------------------- presence */

describe('room identity rides the join/create dial (ADR-0063)', () => {
  test('the FIRST join generates the identity and puts pid/pname on the URL', async () => {
    const identity = useIdentityStore()
    const { room, socket } = await startRoom()
    expect(identity.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(identity.name).not.toBe('')
    // The identity rides the SAME upgrade URL as the intent (ADR-0038's
    // carrier), so the relay's first roster fan-out is already complete.
    const sent = new URLSearchParams(socket.url.slice(socket.url.indexOf('?') + 1))
    expect(sent.get('pid')).toBe(identity.id)
    expect(sent.get('pname')).toBe(identity.name)
    void room
  })

  test('an identity is NEVER re-minted on a later dial', async () => {
    const identity = useIdentityStore()
    await startRoom()
    const id = identity.id
    const name = identity.name
    await startRoom('amber-falcon-lantern')
    expect(identity.id).toBe(id)
    expect(identity.name).toBe(name)
  })

  test('announceProfile sends { type: "profile", name } and NEVER an id', async () => {
    const identity = useIdentityStore()
    const { room, socket } = await startRoom()
    socket.sent.length = 0
    identity.rename('Swift Marmot')
    room.announceProfile()
    expect(socket.last).toMatchObject({ type: 'profile', name: 'Swift Marmot' })
    expect('id' in socket.last).toBe(false)
  })

  test('announceProfile is a no-op when not live (the next join re-announces)', async () => {
    const identity = useIdentityStore()
    identity.generate()
    store.join('amber-falcon-lantern')
    expect(store.status).toBe<RoomStatus>('connecting')
    store.announceProfile() // no open socket: must not throw
    expect(store.status).toBe<RoomStatus>('connecting')
  })

  test('a peers frame carrying members adopts the roster; absence is silence', async () => {
    const { room, socket } = await startRoom()
    socket.receive({
      type: 'peers',
      count: 2,
      members: [
        { id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: 'Brave Otter' },
        { id: null, name: 'Guest' },
      ],
    })
    expect(room.members).toEqual([
      { id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: 'Brave Otter' },
      { id: null, name: 'Guest' },
    ])
    // An OLD relay sends no `members`: the roster stays whatever it was —
    // never a wipe, never a fake list.
    socket.receive({ type: 'peers', count: 2 })
    expect(room.members).toHaveLength(2)
    // Malformed rows are dropped per-row, valid ones kept — never a crash.
    socket.receive({
      type: 'peers',
      count: 2,
      members: [{ name: 'x' }, 42, { id: 5, name: 6 }, { id: null, name: 'Latecomer' }],
    })
    expect(room.members).toEqual([{ id: null, name: 'Latecomer' }])
  })

  test('leave() clears the roster with the count', async () => {
    const { room, socket } = await startRoom()
    socket.receive({ type: 'peers', count: 2, members: [{ id: null, name: 'Guest' }] })
    expect(room.members).toHaveLength(1)
    room.leave()
    expect(room.members).toBeNull()
    expect(room.peers).toBeNull()
  })

  test('a socket close clears the roster (live-only), joinedProfileId survives it', async () => {
    const identity = useIdentityStore()
    const { room, socket } = await startRoom()
    expect(room.joinedProfileId).toBe(identity.id)
    socket.receive({ type: 'peers', count: 2, members: [{ id: null, name: 'Guest' }] })
    expect(room.members).toHaveLength(1)
    socket.close() // onclose, not cleanupSocket: its own path
    expect(room.members).toBeNull()
    // The dialed id is what the relay still lists this socket as — the
    // "you" marker keys on it, not on a store id a backup could replace.
    expect(room.joinedProfileId).toBe(identity.id)
    room.leave() // also disarms the reconnect this close scheduled
    expect(room.joinedProfileId).toBeNull()
  })

  test('a backup restore while live announces the restored name; the socket keeps its dialed id', async () => {
    const identity = useIdentityStore()
    const { room, socket } = await startRoom()
    const dialedId = identity.id
    const RESTORED_ID = '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b'
    const slice = STORE_SLICES.find((s) => s.file === 'identity.json')!
    expect(slice).toBeDefined()
    slice.write({ id: RESTORED_ID, name: 'Restored Marmot' })
    expect(identity.id).toBe(RESTORED_ID)
    // The relay cannot be told a new id mid-socket; the restored NAME
    // converges onto the row the socket already owns.
    expect(socket.sent.at(-1)).toMatchObject({ type: 'profile', name: 'Restored Marmot' })
    expect('id' in (socket.sent.at(-1) as Record<string, unknown>)).toBe(false)
    // The marker stays honest: the row this socket owns is the dialed id.
    expect(room.joinedProfileId).toBe(dialedId)
    room.leave()
  })
})

/**
 * ADR-0094 — the cleared state rides the room wire in BOTH spellings: the
 * legacy `nameKey||basis` strings (so an older peer always receives a
 * payload it can parse and apply) and the object arrays (`clearedV2`) a
 * new peer prefers. Key presence decides for genuinely-absent keys; when
 * BOTH are present they agree unless the last writer predates `clearedV2`
 * (a legacy peer writes only `cleared`), in which case the legacy
 * spelling is the newer write and wins (ADR-0094 review addendum).
 */
describe('cleared-state wire versioning (ADR-0094)', () => {
  const meta = (id: number, servingCount = 4) => ({ id, serving_count: servingCount }) as never

  const byUnitEntry = {
    keyName: 'flour',
    unit: { kind: 'byUnit', unit: 'ml', amount: 67.5 },
    factor: 1,
    servingsAtClear: 0,
    scope: 'line',
    approx: true,
  }

  test('the payload emits clearedV2 (objects) ALONGSIDE the legacy cleared strings', async () => {
    const plan = usePlanStore()
    const { socket } = await startRoom()
    plan.addToPlan(meta(7), 4)
    plan.mergeIngredientsForCurrentMeals({ 7: ['flour||67.5 ml'] })
    await sleep(500) // debounce
    const pushed = socket.frames('state').at(-1)!.state as Record<string, unknown>
    expect(pushed.clearedV2).toEqual({ 7: [byUnitEntry] })
    // The legacy spelling derives from the same objects: an older peer
    // keeps a payload whose shape it knows.
    expect(pushed.cleared).toEqual({ 7: ['flour||67.5 ml'] })
  })

  test('a LEGACY peer snapshot (string cleared) still reconciles — migrated to objects', async () => {
    const plan = usePlanStore()
    const { socket } = await startRoom()
    plan.addToPlan(meta(7), 4)
    await sleep(500) // let the debounced push flush — a queued edit withholds inbound content
    socket.receive({
      type: 'state',
      rev: 3,
      state: {
        plan: [{ variantId: 7, servings: 4 }],
        customItems: [],
        checked: {},
        cleared: { 7: ['flour||67.5 ml'] },
      },
    })
    expect(plan.clearedIngredients[7]).toEqual([byUnitEntry])
  })

  test('a snapshot carrying AGREEING spellings applies clearedV2 (the precise shape)', async () => {
    const plan = usePlanStore()
    const { socket } = await startRoom()
    plan.addToPlan(meta(7), 4)
    await sleep(500) // let the debounced push flush — a queued edit withholds inbound content
    socket.receive({
      type: 'state',
      rev: 4,
      state: {
        plan: [{ variantId: 7, servings: 4 }],
        customItems: [],
        checked: {},
        cleared: { 7: ['flour||67.5 ml'] },
        clearedV2: { 7: [byUnitEntry] },
      },
    })
    expect(plan.clearedIngredients[7]).toEqual([byUnitEntry])
  })

  test('a snapshot carrying DISAGREEING spellings applies the legacy one (the newer write)', async () => {
    const plan = usePlanStore()
    const { socket } = await startRoom()
    plan.addToPlan(meta(7), 4)
    await sleep(500) // let the debounced push flush — a queued edit withholds inbound content
    socket.receive({
      type: 'state',
      rev: 4,
      state: {
        plan: [{ variantId: 7, servings: 4 }],
        customItems: [],
        checked: {},
        // A legacy peer's newer push: only `cleared` moved, so the
        // persisted `clearedV2` row beside it is STALE. Disagreement
        // proves the legacy spelling is the newer write.
        cleared: { 7: ['fresh-key||1 cup'] },
        clearedV2: { 7: [byUnitEntry] },
      },
    })
    expect(plan.clearedIngredients[7]).toEqual([
      {
        keyName: 'fresh-key',
        unit: { kind: 'byUnit', unit: 'cup', amount: 1 },
        factor: 1,
        servingsAtClear: 0,
        scope: 'line',
        approx: true,
      },
    ])
  })

  test('a snapshot carrying NEITHER key behaves as before (empty replace)', async () => {
    const plan = usePlanStore()
    const { socket } = await startRoom()
    plan.addToPlan(meta(7), 4)
    plan.mergeIngredientsForCurrentMeals({ 7: ['flour||67.5 ml'] })
    await sleep(500) // let the debounced push flush — a queued edit withholds inbound content
    socket.receive({
      type: 'state',
      rev: 5,
      state: { plan: [{ variantId: 7, servings: 4 }], customItems: [], checked: {} },
    })
    // The pre-ADR-0094 whole-state semantics: an absent cleared key is the
    // household saying "nothing is cleared" (a really old peer has no
    // cleared key at all), so the local map empties.
    expect(plan.clearedIngredients[7]).toBeUndefined()
  })
})

/**
 * A backup restore is a burst of writes to household stores. The
 * substitution-choices slice used to flush synchronously in the MIDDLE of
 * that burst, publishing the imported history while `shareCookedHistory`
 * was still true — the opt-out in settings.json had not landed yet. CodeRabbit
 * review thread PRRT_kwDOUce2Ss7CnUv8.
 */
describe('room store — backup import publishes only after every slice lands', () => {
  test('an opt-out backup never pushes imported history while sharing is still on', async () => {
    const { socket } = await startRoom()
    const plan = usePlanStore()
    const ui = useUiStore()
    const choices = useSubstitutionChoicesStore()
    const encoder = new TextEncoder()
    const file = (name: string, value: unknown) => ({
      name,
      data: encoder.encode(JSON.stringify(value)),
    })
    const zip = zipStore([
      file('meta.json', { app: 'mealime-planner', schema: 1, exportedAt: '2026-12-10T00:00:00Z' }),
      file('cooked-history.json', [{ variantId: 2195, cookedAt: 1700000000000, id: 'restored-cook' }]),
      file('substitution-choices.json', { butter: 'margarine' }),
      file('settings.json', { shareCookedHistory: false }),
    ])

    // The importing device currently SHARES and holds no such cook.
    ui.shareCookedHistory = true
    choices.setChoice('butter', 'coconut oil')
    plan.replaceCookedHistory([])
    await sleep(400) // let pre-import debounced pushes flush
    socket.sent.length = 0

    const result = applyBackup(zip)
    expect(result.ok).toBe(true)
    expect(ui.shareCookedHistory).toBe(false)
    expect(plan.cookedHistory.map((h) => h.id)).toEqual(['restored-cook'])

    await sleep(400) // any deferred push must also honour the final state
    const states = socket.frames('state')
    // Not ONE snapshot may carry the imported rows while sharing is on.
    expect(states.filter((f) => (f.state as Record<string, unknown>).cookedHistory)).toHaveLength(0)
    // And the whole import is published exactly once, after settings landed.
    expect(states).toHaveLength(1)
    expect((states[0].state as Record<string, unknown>).cookedHistory).toBeUndefined()
  })
})
