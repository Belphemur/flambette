/**
 * The decision table (ADR-0040 §4).
 *
 * Every rule the two relays share is asserted HERE, once, against the core
 * through an in-memory `RoomStore` — a third implementation of the storage
 * intents alongside the Bun relay's Maps and the worker's SQL rows. If
 * this spec is green, both relays agree on the rules; what it cannot see
 * (hibernation, `SELF.fetch`, alarm survival across eviction) stays in
 * `worker/room.test.ts`.
 *
 * `bun run test:unit` covers this file — it is the reason that script now
 * names `server/relay-core` as well as `src`.
 */

import { describe, expect, test } from 'bun:test'
import {
  buildRoster,
  createRoomRegistry,
  normalizeProfile,
  normalizeProfileName,
  peersFrame,
  renamedProfile,
  type ExpiryReason,
  type FloorRecord,
  type PeerProfile,
  type RoomRecord,
  type RoomRegistry,
  type RoomStore,
} from './lifecycle'
import { CODE_ALPHABET, ROOM_TTL_MS } from './policy'
import { parseClientFrame, RELAY_ERRORS } from './protocol'
import { canonicalizeCode, WORD_CODE_RE, mintLegacyCode, normalizeRoomCode, resolveCreateIntent } from './codes'

const HOUR = 60 * 60 * 1000

/** A `RoomStore` over two Maps — what a relay with no database does. */
function memoryStore(code: string): RoomStore & { rooms: Map<string, RoomRecord>; floors: Map<string, FloorRecord> } {
  const rooms = new Map<string, RoomRecord>()
  const floors = new Map<string, FloorRecord>()
  return {
    rooms,
    floors,
    read: () => rooms.get(code) ?? null,
    write: (row) => void rooms.set(code, row),
    drop: () => void rooms.delete(code),
    readFloor: () => floors.get(code) ?? null,
    writeFloor: (record) => void floors.set(code, record),
    dropFloor: () => void floors.delete(code),
  }
}

interface Harness {
  registry: RoomRegistry
  store: ReturnType<typeof memoryStore>
  expired: { code: string; reason: ExpiryReason }[]
  /** Absolute deadline of the single armed wake-up, or null. */
  armedAt: () => number | null
  now: (ms: number) => void
}

function harness(code = 'mauve-peacock-candle'): Harness {
  let t = 1_000_000
  let armed: number | null = null
  const expired: { code: string; reason: ExpiryReason }[] = []
  const store = memoryStore(code)
  const registry = createRoomRegistry({
    code,
    store,
    now: () => t,
    arm: (deadline) => void (armed = deadline),
    onExpire: (c, reason) => expired.push({ code: c, reason }),
  })
  return {
    registry,
    store,
    expired,
    armedAt: () => armed,
    now: (ms) => void (t += ms),
  }
}

/* ------------------------------------------------------------------ codes */

describe('room codes are canonicalised by the shared client helper', () => {
  test('both ADR-0021 shapes canonicalise identically', () => {
    expect(normalizeRoomCode('Mauve-Peacock-Candle')).toBe('mauve-peacock-candle')
    expect(normalizeRoomCode('mauve peacock candle')).toBe('mauve-peacock-candle')
    expect(normalizeRoomCode('mauve_peacock_candle')).toBe('mauve-peacock-candle')
    expect(normalizeRoomCode('mauvepeacockcandle')).toBe('mauve-peacock-candle')
    expect(normalizeRoomCode('abc123')).toBe('ABC123')
  })

  test('a PARTIAL word code is refused, never coerced', () => {
    expect(normalizeRoomCode('mauve-peacock')).toBe('')
    expect(normalizeRoomCode('mauve-peacock-candle-extra')).toBe('')
    expect(normalizeRoomCode('a-b-c')).toBe('')
    expect(normalizeRoomCode('!!!')).toBe('')
    expect(normalizeRoomCode('')).toBe('')
  })

  test('the relay entry point is TOTAL over untrusted input', () => {
    // `code` arrives as parsed JSON, so it can be any type at all. The
    // client-typed helper throws on a non-string; the relay must refuse
    // rather than raise inside a socket handler.
    expect(canonicalizeCode(undefined)).toBe('')
    expect(canonicalizeCode(42)).toBe('')
    expect(canonicalizeCode({ code: 'abc123' })).toBe('')
    expect(canonicalizeCode(['amber-falcon-lantern'])).toBe('')
    expect(canonicalizeCode(' Amber-Falcon-Lantern ')).toBe('amber-falcon-lantern')
  })

  test('the relay mints only vowel-free legacy codes', () => {
    for (let i = 0; i < 100; i++) {
      const code = mintLegacyCode()
      expect(code).toMatch(/^[0-9BCDFGHJKLMNPQRSTVWXZ]{6}$/)
      for (const v of 'AEIOU') expect(code).not.toContain(v)
      // A minted code must round-trip through canonicalisation unchanged.
      expect(normalizeRoomCode(code)).toBe(code)
    }
    expect(CODE_ALPHABET).toHaveLength(30)
    expect(CODE_ALPHABET).not.toMatch(/[AEIOU]/)
    expect(WORD_CODE_RE.test('mauve-peacock-candle')).toBe(true)
  })
})

describe('the frame gate is ONE decision for both relays (ADR-0040)', () => {
  test('a message object passes, carrying the record', () => {
    const frame = parseClientFrame('{"type":"keepalive"}')
    expect(frame.ok).toBe(true)
    if (frame.ok) expect(frame.msg).toEqual({ type: 'keepalive' })
  })

  test('unparseable bytes are refused bad_json', () => {
    expect(parseClientFrame('not json')).toEqual({ ok: false, error: RELAY_ERRORS.badJson })
    expect(parseClientFrame(new TextEncoder().encode('['))).toEqual({ ok: false, error: RELAY_ERRORS.badJson })
  })

  test('a parsed NON-OBJECT frame is refused bad_json on BOTH relays', () => {
    // The Bun adapter used to answer unknown_type for these (its switch
    // default) while the DO answered bad_json — the same bytes, a
    // different error per deployment, under a client that keys retry
    // behaviour off these codes (src/lib/relayErrors.ts).
    expect(parseClientFrame('42')).toEqual({ ok: false, error: RELAY_ERRORS.badJson })
    expect(parseClientFrame('"hi"')).toEqual({ ok: false, error: RELAY_ERRORS.badJson })
    expect(parseClientFrame('null')).toEqual({ ok: false, error: RELAY_ERRORS.badJson })
    expect(parseClientFrame('[1,2,3]')).toEqual({ ok: false, error: RELAY_ERRORS.badJson })
  })
})

describe('create intents (ADR-0021/0038: never mint over a named code)', () => {
  test('a word code qualifies in BOTH forms, case-insensitively', () => {
    // The URL intent's vocabulary is the full ADR-0021 union.
    expect(resolveCreateIntent('mauve-peacock-candle')).toEqual({ kind: 'create', code: 'mauve-peacock-candle' })
    // The message form canonicalises through the SAME helper: a
    // mixed-case word code must be answered for the room it named,
    // not silently rerolled into a freshly minted one.
    expect(resolveCreateIntent('Mauve-Peacock-Candle', { messageForm: true })).toEqual({
      kind: 'create',
      code: 'mauve-peacock-candle',
    })
    expect(resolveCreateIntent('mauvepeacockcandle')).toEqual({ kind: 'create', code: 'mauve-peacock-candle' })
  })

  test('a legacy code qualifies in the URL form and is REFUSED in the message form', () => {
    expect(resolveCreateIntent('zz9zzz')).toEqual({ kind: 'create', code: 'ZZ9ZZZ' })
    // The message form's vocabulary is word codes only: a caller that
    // named a legacy code is refused like `join`, never minted over.
    expect(resolveCreateIntent('zz9zzz', { messageForm: true })).toEqual({ kind: 'notFound' })
    expect(resolveCreateIntent('ZZ9ZZZ', { messageForm: true })).toEqual({ kind: 'notFound' })
  })

  test('only an empty/absent code mints', () => {
    expect(resolveCreateIntent(undefined)).toEqual({ kind: 'mint' })
    expect(resolveCreateIntent('', { messageForm: true })).toEqual({ kind: 'mint' })
    expect(resolveCreateIntent(undefined, { messageForm: true })).toEqual({ kind: 'mint' })
  })
})

/* -------------------------------------------------------------- admission */

describe('admission (ADR-0026 join-or-create)', () => {
  test('a join onto a code the relay never knew ESTABLISHES the room', () => {
    const h = harness()
    expect(h.registry.admit('join', 0)).toEqual({ kind: 'establish', code: 'mauve-peacock-candle', rev: 0, count: 1 })
    expect(h.store.rooms.get('mauve-peacock-candle')?.state).toBeNull()
  })

  test('a second join adopts the room at its stored rev and state', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(4, { plan: ['a'] }, 'p1')
    expect(h.registry.admit('join', 1)).toEqual({
      kind: 'join',
      code: 'mauve-peacock-candle',
      rev: 4,
      state: { plan: ['a'] },
      count: 2,
    })
  })

  test('create into a free code establishes; into a LIVE room it is code_taken', () => {
    const h = harness()
    expect(h.registry.admit('create', 0).kind).toBe('establish')
    expect(h.registry.admit('create', 1)).toEqual({ kind: 'refuse', error: RELAY_ERRORS.codeTaken })
  })

  test('a stored room with NO peers is not held: create re-establishes it', () => {
    // Since ADR-0088 §5 the row survives its last peer, but an unoccupied
    // room is not held against a `create`: a host re-claiming the code
    // starts the room fresh (the rev FLOOR carries over). Treating it as
    // taken would strand the code with no way to open it.
    const h = harness()
    h.registry.admit('create', 0)
    expect(h.registry.admit('create', 0)).toEqual({ kind: 'establish', code: 'mauve-peacock-candle', rev: 0, count: 1 })
  })

  test('an admission reports the headcount INCLUDING the arriving peer (ADR-0049)', () => {
    // The core is the DRY home for `count`: both adapters read it off the
    // verdict rather than recomputing it, so the two runtimes cannot
    // disagree about whether the joiner counts itself.
    const h = harness()
    expect(h.registry.admit('create', 0)).toMatchObject({ count: 1 })
    expect(h.registry.admit('join', 1)).toMatchObject({ kind: 'join', count: 2 })
    expect(h.registry.admit('join', 2)).toMatchObject({ kind: 'join', count: 3 })
    // A create is REFUSED rather than admitted, so it carries no count and
    // must not be mistaken for a headcount change.
    expect(h.registry.admit('create', 3)).toEqual({ kind: 'refuse', error: RELAY_ERRORS.codeTaken })
  })

  test('admission refreshes the expiry clock of the room it admits into', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.now(HOUR)
    const before = h.store.rooms.get('mauve-peacock-candle')!.deadline
    h.registry.admit('join', 1)
    expect(h.store.rooms.get('mauve-peacock-candle')!.deadline).toBeGreaterThan(before)
  })
})

/* ---------------------------------------------------------------- pushes */

describe('state commits', () => {
  test('a push stores the snapshot, moves the floor and returns the fan-out', () => {
    const h = harness()
    h.registry.admit('join', 0)
    const verdict = h.registry.push(7, { plan: ['x'], checked: [] }, 'p1')
    expect(verdict).toMatchObject({ ok: true, rev: 7 })
    if (!verdict.ok) throw new Error('unreachable')
    expect(verdict.fanOut).toEqual({ type: 'state', rev: 7, state: { plan: ['x'], checked: [] }, from: 'p1' })
    expect(h.store.rooms.get('mauve-peacock-candle')!.rev).toBe(7)
    expect(h.registry.floor()).toBe(7)
  })

  test.each([
    ['a string rev', '9', {}],
    ['a non-finite rev', Number.NaN, {}],
    ['a non-object state', 9, 'nope'],
    ['a null state', 9, null],
  ])('a push with %s is refused as bad_state', (_label, rev, state) => {
    const h = harness()
    h.registry.admit('join', 0)
    expect(h.registry.push(rev, state, 'p1')).toEqual({ ok: false, error: RELAY_ERRORS.badState })
  })

  test('a push into a room that no longer exists still refuses (no resurrection)', () => {
    const h = harness()
    expect(h.registry.push(1, { a: 1 }, 'p1')).toEqual({ ok: false, error: RELAY_ERRORS.badState })
    expect(h.store.rooms.size).toBe(0)
  })

  test('cookedHistory is preserved when ABSENT — an opted-out sender never wipes it', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(1, { plan: ['a'], cookedHistory: ['2026-01-01'] }, 'p1')
    const verdict = h.registry.push(2, { plan: ['b'] }, 'p2')
    if (!verdict.ok) throw new Error('unreachable')
    expect(verdict.state.cookedHistory).toEqual(['2026-01-01'])
    expect(h.store.rooms.get('mauve-peacock-candle')!.state).toMatchObject({ cookedHistory: ['2026-01-01'] })
  })

  test('planIdentity: an explicit null REPLACES; absence carries the stored value forward', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(1, { plan: ['a'], planIdentity: 'party' }, 'p1')
    const explicit = h.registry.push(2, { plan: ['a'], planIdentity: null }, 'p2')
    if (!explicit.ok) throw new Error('unreachable')
    expect(explicit.state.planIdentity).toBeNull()
    const absent = h.registry.push(3, { plan: ['a'] }, 'p3')
    if (!absent.ok) throw new Error('unreachable')
    expect(absent.state.planIdentity).toBeNull()
  })

  test('a push does not mutate the caller’s snapshot', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(1, { cookedHistory: ['x'] }, 'p1')
    const incoming: Record<string, unknown> = { plan: [] }
    h.registry.push(2, incoming, 'p2')
    expect(incoming).toEqual({ plan: [] })
  })
})

/* --------------------------------------------------------- rev floor */

describe('the per-code rev floor', () => {
  test('the floor never moves backwards', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(5, { a: 1 }, 'p1')
    h.registry.push(3, { a: 1 }, 'p1')
    expect(h.registry.floor()).toBe(5)
  })

  test('the floor survives the room’s expiry and is carried by the next room', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(11, { a: 1 }, 'p1')
    // The only path that deletes a room now (ADR-0088 §5) is the expiry
    // clock firing.
    h.now(ROOM_TTL_MS)
    expect(h.registry.tick()).toBe('inactive')
    expect(h.store.rooms.size).toBe(0)
    // Re-created under the same code: created/join reports the FLOOR, so a
    // stale snapshot can never be passed off as newer (review F4).
    expect(h.registry.admit('join', 0)).toEqual({ kind: 'establish', code: 'mauve-peacock-candle', rev: 11, count: 1 })
    expect(h.store.rooms.get('mauve-peacock-candle')!.state).toBeNull()
  })

  test('the floor is pruned once it is room-TTL old', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(11, { a: 1 }, 'p1')
    h.now(ROOM_TTL_MS + 1)
    expect(h.registry.floor()).toBe(0)
    expect(h.store.floors.size).toBe(0)
  })

  test('a stale entry keeps the HIGHER floor: a lower rev never moves it backwards', () => {
    // The floor is monotone PER CODE (review F4). A keepalive-only gap
    // longer than the room TTL refreshes the entry's AGE, and the push
    // that follows must replace that AGE, not the rev.
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(11, { a: 1 }, 'p1')
    expect(h.registry.floor()).toBe(11)
    // Keepalives alone past the room TTL make the entry stale.
    h.now(ROOM_TTL_MS + 1)
    h.registry.keepalive()
    expect(h.store.floors.get('mauve-peacock-candle')!.rev).toBe(11)
    // A push with a LOWER rev arrives: the floor stays at 11.
    h.registry.push(7, { a: 2 }, 'p1')
    expect(h.registry.floor()).toBe(11)
  })

  test('a floor re-anchored at expiry outlives its room by one more full window', () => {
    // ADR-0088 §5 via review F4: a re-created room continues the
    // household's history. With the room and floor sharing ONE TTL, the
    // re-anchor at the expiry instant is what keeps that promise true for
    // a re-create arriving well past the last push — the push-age alone
    // would have pruned the floor at or before the room died.
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(11, { a: 1 }, 'p1')
    h.registry.nextSerial()
    h.now(ROOM_TTL_MS + HOUR)
    expect(h.registry.tick()).toBe('inactive')
    expect(h.store.rooms.size).toBe(0)
    // A day later — far past the push, well inside the re-anchored window.
    h.now(24 * HOUR)
    expect(h.registry.admit('join', 0)).toEqual({
      kind: 'establish',
      code: 'mauve-peacock-candle',
      rev: 11,
      count: 1,
    })
    // And the serial continues: the re-created room's first minted peer id
    // is not the one the dead room already handed out.
    expect(h.registry.nextSerial()).toBe(2)
  })

  test('a room’s peer serial never repeats across re-creations of the same code', () => {
    const h = harness()
    h.registry.admit('join', 0)
    expect(h.registry.nextSerial()).toBe(1)
    expect(h.registry.nextSerial()).toBe(2)
    expect(h.store.rooms.get('mauve-peacock-candle')!.serial).toBe(2)
    // The room dies at expiry, not at leave (ADR-0088 §5); the count must
    // not restart across that deletion either.
    h.now(ROOM_TTL_MS)
    expect(h.registry.tick()).toBe('inactive')
    h.registry.admit('join', 0)
    expect(h.registry.nextSerial()).toBe(3)
    expect(h.store.rooms.get('mauve-peacock-candle')!.serial).toBe(3)
    // And the floor record carries it even with no room at all.
    h.store.drop()
    h.registry.admit('join', 0)
    expect(h.registry.nextSerial()).toBe(4)
  })
})

/* ------------------------------------------------------------- liveness */

describe('keepalive', () => {
  test('is accepted for a live room and refreshes the expiry clock', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.now(2 * HOUR)
    const before = h.store.rooms.get('mauve-peacock-candle')!
    h.registry.keepalive()
    const after = h.store.rooms.get('mauve-peacock-candle')!
    expect(after.deadline).toBeGreaterThan(before.deadline)
    expect(after.lastActivityAt).toBe(2 * HOUR + 1_000_000)
  })

  test('is refused as not_in_room when the room is gone', () => {
    const h = harness()
    expect(h.registry.keepalive()).toEqual({ kind: 'refuse', error: RELAY_ERRORS.notInRoom })
  })

  test('a household that keeps itself alive for a month is never closed by the idle backstop', () => {
    const h = harness()
    h.registry.admit('join', 0)
    // A MONTH of hourly keepalives: the clock under test
    // is the 30-day expiry deadline, and a shorter loop would still pass
    // if `keepalive` stopped moving the deadline entirely — which is
    // exactly the review F1 regression this case exists to guard.
    const hours = ROOM_TTL_MS / HOUR + 8
    for (let i = 0; i < hours; i++) {
      h.now(HOUR)
      expect(h.registry.keepalive()).toEqual({ kind: 'ok' })
      // A wake-up that fires while the room is still live must decide
      // "not yet" every single time, for the whole window.
      expect(h.registry.tick()).toBeNull()
      expect(h.expired).toEqual([])
    }
    // And the deadline really did move: past the original 30-day mark.
    expect(h.store.read()!.deadline).toBeGreaterThan(1_000_000 + ROOM_TTL_MS)
    expect(h.registry.tick()).toBeNull()
  })
})

/* --------------------------------------------------------------- expiry */

describe('the expiry clock (ADR-0038 addendum: the two clocks unified)', () => {
  test('the default is a 30-day room TTL', () => {
    expect(ROOM_TTL_MS).toBe(30 * 24 * HOUR)
  })

  test('one wake-up is armed, at the room deadline', () => {
    const h = harness()
    h.registry.admit('join', 0)
    const row = h.store.rooms.get('mauve-peacock-candle')!
    expect(h.armedAt()).toBe(row.deadline)
  })

  test('a full inactivity window of silence closes the room as `inactive`, drops the row and keeps the floor', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(3, { a: 1 }, 'p1')
    h.now(ROOM_TTL_MS)
    expect(h.registry.tick()).toBe('inactive')
    expect(h.expired).toEqual([{ code: 'mauve-peacock-candle', reason: 'inactive' }])
    expect(h.store.rooms.size).toBe(0)
    expect(h.store.floors.size).toBe(1)
  })

  test('a tick BEFORE the deadline is a no-op that re-arms itself', () => {
    const h = harness()
    h.registry.admit('join', 0)
    const row = h.store.rooms.get('mauve-peacock-candle')!
    h.now(HOUR)
    expect(h.registry.tick()).toBeNull()
    expect(h.store.rooms.size).toBe(1)
    expect(h.armedAt()).toBe(row.deadline)
  })

  test('a tick for a room that is already gone prunes only a stale floor', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(3, { a: 1 }, 'p1')
    h.now(ROOM_TTL_MS + 1)
    h.store.drop()
    expect(h.registry.tick()).toBeNull()
    expect(h.expired).toEqual([])
    expect(h.store.floors.size).toBe(0)
  })

  test('a FRESH floor with no room keeps a wake-up armed until it ages out', () => {
    // Nothing reads an orphaned floor until its code comes back, so
    // without this wake-up a relay accumulates one floor entry per code
    // it has ever served, forever. The wake-up re-arms while the floor is
    // fresh and stops dead once the idle TTL has reclaimed it.
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(3, { a: 1 }, 'p1')
    // The real drop path, not a raw `store.drop()`: the adapter never
    // touches the store directly, and expiry is what re-aims the
    // wake-up at the floor it leaves behind (ADR-0088 §5).
    h.now(ROOM_TTL_MS)
    expect(h.registry.tick()).toBe('inactive')
    const floor = h.store.floors.get('mauve-peacock-candle')!
    expect(h.armedAt()).toBe(floor.at + ROOM_TTL_MS)

    // The floor's age re-anchored at the expiry instant, so it is still
    // fresh an hour later — the wake-up re-arms for the same deadline and
    // the floor outlives its room by a FULL room-TTL window (the re-anchor
    // is what keeps ADR-0088 §5's F4 promises alive under one TTL).
    h.now(HOUR)
    expect(h.registry.tick()).toBeNull()
    expect(h.store.floors.size).toBe(1)

    // Once the re-anchored window has run out, the wake-up reclaims the
    // floor and stops.
    h.now(ROOM_TTL_MS)
    expect(h.registry.tick()).toBeNull()
    expect(h.store.floors.size).toBe(0)
  })

  test('an expiring room with no floor arms nothing new', () => {
    // No floor means nothing to reclaim, and an armed deadline with nothing
    // behind it would be a timer that fires to no purpose.
    const h = harness()
    h.registry.admit('join', 0)
    const armedWhileLive = h.armedAt()
    expect(h.store.floors.size).toBe(0)
    h.now(ROOM_TTL_MS)
    expect(h.registry.tick()).toBe('inactive')
    expect(h.armedAt()).toBe(armedWhileLive)
  })

  test('an expiring room re-aims the wake-up at the surviving floor', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(3, { a: 1 }, 'p1')
    const floor = h.store.floors.get('mauve-peacock-candle')!
    h.now(ROOM_TTL_MS)
    expect(h.registry.tick()).toBe('inactive')
    expect(h.store.rooms.size).toBe(0)
    expect(h.store.floors.size).toBe(1)
    // The floor's age re-anchored at the expiry instant: the wake-up aims
    // one full room-TTL window past the room's death, not past the push.
    const reanchored = h.store.floors.get('mauve-peacock-candle')!
    expect(h.armedAt()).toBe(reanchored.at + ROOM_TTL_MS)
  })

  test('a throwing expire hook cannot keep a room alive', () => {
    const store = memoryStore('mauve-peacock-candle')
    let t = 1_000_000
    const registry = createRoomRegistry({
      code: 'mauve-peacock-candle',
      store,
      now: () => t,
      arm: () => {},
      onExpire: () => {
        throw new Error('peer sink is down')
      },
    })
    registry.admit('join', 0)
    t += ROOM_TTL_MS
    expect(registry.tick()).toBe('inactive')
    expect(store.rooms.size).toBe(0)
  })
})

/* --------------------------------------------------------------- leaving */

describe('a room survives its last peer (ADR-0088 §5, amending ADR-0026)', () => {
  test('the last peer leaving keeps the room, its state and its clocks; the floor stays', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(2, { plan: ['a'] }, 'p1')
    expect(h.store.rooms.size).toBe(1)
    expect(h.store.read()!.state).toEqual({ plan: ['a'] })
    expect(h.registry.floor()).toBe(2)
    // The wake-up that will eventually close the now-empty room is still
    // armed at the expiry deadline the last touch set.
    const row = h.store.read()!
    expect(h.armedAt()).toBe(row.deadline)
  })

  test('a returning peer re-joins and finds the STORED snapshot, not a re-seed', () => {
    // The §5 point of keep-until-expiry: a phone that reconnects after a
    // tunnel, a reload or a relay restart gets its plan back instead of
    // re-seeding an empty room.
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(2, { plan: ['a'] }, 'p1')
    const back = h.registry.admit('join', 0)
    expect(back).toEqual({
      kind: 'join',
      code: 'mauve-peacock-candle',
      rev: 2,
      state: { plan: ['a'] },
      count: 1,
    })
  })

  test('when the clocks fire with nobody connected, expiry closes it silently', () => {
    const h = harness()
    h.registry.admit('join', 0)
    h.registry.push(2, { plan: ['a'] }, 'p1')
    h.now(ROOM_TTL_MS)
    expect(h.registry.tick()).toBe('inactive')
    expect(h.expired).toEqual([{ code: 'mauve-peacock-candle', reason: 'inactive' }])
    expect(h.store.rooms.size).toBe(0)
    // The floor survives the room it belonged to.
    expect(h.registry.floor()).toBe(2)
  })
})
/* ---------------------------------------------------------------- presence */

describe('normalizeProfile (ADR-0063)', () => {
  test('accepts a UUID id and clamps the name with the ONE shared sanitizer', () => {
    const profile = normalizeProfile({ id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: '  Brave   Otter ' })
    expect(profile).toEqual({ id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: 'Brave Otter' })
  })

  test('a name of only invisible/control characters falls back to Guest', () => {
    expect(normalizeProfile({ id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: '\u0007\u200d' })?.name).toBe(
      'Guest',
    )
    expect(normalizeProfile({ id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: '' })?.name).toBe('Guest')
    expect(normalizeProfile({ id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b' })?.name).toBe('Guest')
  })

  test('a name longer than 40 visible chars is clamped, not refused', () => {
    const profile = normalizeProfile({ id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: 'a'.repeat(80) })
    expect(profile?.name).toHaveLength(40)
  })

  test.each([
    ['no profile at all', undefined],
    ['a non-object', 'brave'],
    ['a missing id', { name: 'Brave Otter' }],
    ['a non-UUID id', { id: 'guest', name: 'Brave Otter' }],
    ['a non-string id', { id: 42, name: 'Brave Otter' }],
  ])('degrades to null (a Guest row) for %s', (_label, raw) => {
    expect(normalizeProfile(raw)).toBeNull()
  })

  test('normalizeProfileName clamps identically (the rename path)', () => {
    expect(normalizeProfileName('  a   b ')).toBe('a b')
    expect(normalizeProfileName('')).toBe('Guest')
    expect(normalizeProfileName(undefined)).toBe('Guest')
    expect(normalizeProfileName('x'.repeat(80))).toHaveLength(40)
  })
})

describe('roster construction (ADR-0063)', () => {
  test('dedupes multi-tab devices by profile id — one device, ONE row', () => {
    const device = { id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: 'Brave Otter' }
    expect(buildRoster([device, device, device])).toEqual([{ id: device.id, name: 'Brave Otter' }])
  })

  test('profile-less peers each get their own Guest row', () => {
    expect(buildRoster([null, null])).toEqual([
      { id: null, name: 'Guest' },
      { id: null, name: 'Guest' },
    ])
  })

  test('a mixed room keeps first-seen order and dedupes only same-id peers', () => {
    const a = { id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: 'Brave Otter' }
    const b = { id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6c', name: 'Calm Ferret' }
    expect(buildRoster([a, null, b, a])).toEqual([a, { id: null, name: 'Guest' }, b])
  })

  test('an empty room builds an empty roster', () => {
    expect(buildRoster([])).toEqual([])
  })

  test('peersFrame carries the count AND the full roster (one frame, one truth)', () => {
    const device = { id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: 'Brave Otter' }
    // Two sockets, one person: the badge says 1 — the count IS the
    // roster's headcount since the ADR-0063 2026-12-03 addendum.
    const frame = peersFrame([device, device])
    expect(frame).toEqual({
      type: 'peers',
      count: 1,
      members: [{ id: device.id, name: 'Brave Otter' }],
    })
  })

  test('a profile-less socket is its own Guest person in the count', () => {
    const device = { id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: 'Brave Otter' }
    const frame = peersFrame([device, null])
    expect(frame).toEqual({
      type: 'peers',
      count: 2,
      members: [{ id: device.id, name: 'Brave Otter' }, { id: null, name: 'Guest' }],
    })
  })
})

describe('rename propagation (ADR-0063)', () => {
  const device = { id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b', name: 'Brave Otter' }
  const other = { id: '018f1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6c', name: 'Calm Ferret' }

  test('a rename is authoritative for EVERY socket sharing the profile id', () => {
    // Two tabs of one device: both move, so the dedupe keeps no stale name.
    expect(renamedProfile(device, device.id, 'Swift Marmot')).toEqual({
      id: device.id,
      name: 'Swift Marmot',
    })
    expect(renamedProfile({ ...device }, device.id, 'Swift Marmot')).toEqual({
      id: device.id,
      name: 'Swift Marmot',
    })
  })

  test('a rename never touches a DIFFERENT identity or a profile-less peer', () => {
    expect(renamedProfile(other, device.id, 'Swift Marmot')).toBe(other)
    expect(renamedProfile(null, device.id, 'Swift Marmot')).toBeNull()
  })

  test('after propagating a rename, the roster still dedupes to the NEW name', () => {
    // The decision the adapters pin: the sending socket renames itself, the
    // siblings follow, and buildRoster can no longer surface the old name.
    const profiles = [device, other, { ...device }].map((p) =>
      renamedProfile(p, device.id, 'Swift Marmot'),
    )
    expect(buildRoster(profiles)).toEqual([
      { id: device.id, name: 'Swift Marmot' },
      other,
    ])
  })
})
