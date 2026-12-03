/**
 * The room state machine — the ONE semantics owner for both relays
 * (ADR-0040, ADR-0026, ADR-0038).
 *
 * ## The persistence boundary
 *
 * This module owns DECISIONS — when a room expires, what a join adopts,
 * how the rev floor moves, which refusal a message earns — and never
 * touches storage. It speaks in INTENTS (`RoomStore` below); each adapter
 * implements them over its own medium: the Bun relay's in-process Maps,
 * the Durable Object's SQL rows plus an alarm. That is what lets the
 * decision table in `./lifecycle.test.ts` run against a pure in-memory
 * store while workerd proves the SQL side.
 *
 * ## Everything is injected
 *
 * The clock (`now`), the timer sink (`arm`), the TTLs, the code and the
 * store are all parameters, and NOTHING here reads `process.env` or
 * imports a runtime API: workerd has no `process` without
 * `nodejs_compat`, and a module-scope read would throw before the worker
 * ran its first line. That rule is structural now, not a convention.
 *
 * ## One registry per code
 *
 * A registry is scoped to ONE room code, which is exactly the Durable
 * Object's shape (one DO per code, `idFromName`). The Bun relay keeps a
 * Map of registries, one per live code — so the two adapters differ in
 * their store implementation and nowhere else.
 */

import { PRESERVED_WHEN_ABSENT, ROOM_TTL_MS } from './policy'
import {
  RELAY_ERRORS,
  type ExpiryReason,
  type PeerProfile,
  type RelayErrorCode,
  type RelayMessage,
  type RosterMember,
  type SharedSnapshot,
} from './protocol'
import { GUEST_NAME, isUuidShape, sanitizeDisplayName } from '../../src/lib/profileName'

/** Re-exported so an adapter needs only this module for the whole vocabulary. */
export type { ExpiryReason, PeerProfile, RosterMember }

/* ------------------------------------------------------------------ presence */

/*
 * Live presence (ADR-0063). The roster is SOCKET-lifetime truth kept by
 * the relay — never SharedState, never persisted — and every DECISION
 * about it lives here: what a profile may claim, what a roster row is,
 * and how a set of sockets becomes a people list.
 */

/**
 * Validate a join/create `profile` claim. Requires a UUID-parseable id;
 * the name is clamped by the ONE shared sanitizer (identically on the
 * client), falling back to `Guest` when nothing visible remains. Null
 * for an unusable profile — the peer degrades to a Guest row, never to a
 * refusal (an old relay must keep admitting an old client).
 */
export function normalizeProfile(raw: unknown): PeerProfile | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { id, name } = raw as Record<string, unknown>
  if (!isUuidShape(id)) return null
  return { id, name: sanitizeDisplayName(name) || GUEST_NAME }
}

/**
 * The name half of a `profile` MESSAGE (a mid-session rename): clamped
 * identically, Guest fallback. Any `id` on the frame is IGNORED by the
 * callers — the id is fixed at join.
 */
export function normalizeProfileName(raw: unknown): string {
  return sanitizeDisplayName(raw) || GUEST_NAME
}

/**
 * A rename is authoritative for EVERY socket sharing the identity
 * (review: the dedupe keeps the FIRST socket's profile, so without this a
 * device's second tab renaming would leave the first tab's stale name as
 * the roster's only row for that person). Returns the profile unchanged
 * for every socket whose id does not match — the adapters apply this per
 * socket, each in its own store, and the semantics stay here (ADR-0040).
 */
export function renamedProfile(
  profile: PeerProfile | null,
  id: string,
  name: string,
): PeerProfile | null {
  if (!profile || profile.id !== id) return profile
  return { ...profile, name }
}

/**
 * The roster: a PEOPLE list (ADR-0063). Keyed by profile id, so the same
 * device with two tabs (two sockets, one identity) appears ONCE; every
 * profile-less socket is its own Guest row. First-seen order, which is
 * the order the adapters walk their peer sets in — stable per room.
 */
export function buildRoster(profiles: readonly (PeerProfile | null)[]): RosterMember[] {
  const out: RosterMember[] = []
  const seen = new Set<string>()
  for (const profile of profiles) {
    if (!profile) {
      out.push({ id: null, name: GUEST_NAME })
      continue
    }
    if (seen.has(profile.id)) continue
    seen.add(profile.id)
    out.push({ id: profile.id, name: profile.name })
  }
  return out
}

/**
 * The `peers` fan-out frame, built HERE so both adapters emit the same
 * shape on the same occasions (ADR-0063). Since the 2026-12-03 addendum
 * the count IS the roster's headcount: one arithmetic (`buildRoster`)
 * produces both, so a badge and a sheet can never disagree — a device's
 * two tabs are ONE person in the number, exactly as they are one row in
 * the list. A profile-less socket is still one Guest person.
 */
export function peersFrame(profiles: readonly (PeerProfile | null)[]): RelayMessage {
  const members = buildRoster(profiles)
  return { type: 'peers', count: members.length, members }
}

/* ------------------------------------------------------------------ records */

/**
 * The room row. Deliberately runtime-neutral: the DO stores it as SQL
 * columns and the Bun relay keeps it as a Map value, so the field names
 * must mean the same thing to both.
 */
export interface RoomRecord {
  code: string
  /** The revision of the last stored snapshot. */
  rev: number
  /** The last shared-state snapshot, or null until the first push. */
  state: SharedSnapshot | null
  createdAt: number
  /** When the room was last touched by any liveness signal. */
  lastActivityAt: number
  /**
   * Absolute expiry deadline — the ONE room clock (ADR-0038 addendum),
   * stamped `lastActivityAt + roomTtlMs` by every touch. The two
   * pre-collapse stamps (`inactivityAt`/`idleAt`) collapsed into it: with
   * equal windows they were always the same number, and the
   * min-of-clocks arithmetic between them was dead weight.
   */
  deadline: number
  /**
   * Monotonic peer counter. The DO derives `state.from` from it so peer
   * ids are stable and unique within a code's history, even across a
   * room's re-creation (review F4).
   */
  serial: number
}

/**
 * The per-code floor record, which OUTLIVES the room row (review F4).
 *
 * It carries the rev AND the peer serial, because both must survive the
 * room's deletion: `rev` so a re-created room never passes a stale
 * snapshot off as newer, `serial` so a peer id is never handed out twice
 * under the same code (the relay echoes `state.from`, so a repeat would
 * read as another device's push).
 */
export interface FloorRecord {
  code: string
  rev: number
  at: number
  serial: number
}

/**
 * The storage intents. Every method is a question the core asks, never an
 * assumption about where bytes live.
 */
export interface RoomStore {
  /** The room row, or null when the room does not exist. */
  read: () => RoomRecord | null
  write: (row: RoomRecord) => void
  /** Forget the room (and its state). The floor deliberately survives. */
  drop: () => void
  readFloor: () => FloorRecord | null
  writeFloor: (record: FloorRecord) => void
  dropFloor: () => void
}

/* ------------------------------------------------------------------ verdicts */

/**
 * What the core decided an upgrade should be answered with.
 *
 * `count` is a LEGACY wire field, not a headcount (ADR-0063's 2026-12-03
 * addendum): it was the socket headcount (`livePeers + 1`), which a
 * device's multiple tabs over-counted. The authoritative PEOPLE number
 * arrives on the `peers` fan-out that immediately follows every admission
 * — built by the ONE `peersFrame` arithmetic — and the client ignores
 * `count` on admission frames. The field stays only so an old client
 * that still reads it sees *something* shaped like before.
 */
export type Admission =
  /** Refuse: the code is unusable, or a live room already holds it. */
  | { kind: 'refuse'; error: RelayErrorCode }
  /** The room is being established (create into an unheld code, or a join the relay never knew). */
  | { kind: 'establish'; code: string; rev: number; count: number }
  /** An existing room admitted this peer; the snapshot may be adopted. */
  | { kind: 'join'; code: string; rev: number; state: SharedSnapshot | null; count: number }

export type RoomReply = Admission | { kind: 'message'; reply: RelayMessage }

/** What a commit of a pushed snapshot did. */
export type PushVerdict =
  | { ok: false; error: RelayErrorCode }
  | {
      ok: true
      rev: number
      /** The stored snapshot, including the members carried forward. */
      state: SharedSnapshot
      /** The fan-out payload for every peer except the sender. */
      fanOut: RelayMessage
    }

export interface RegistryOptions {
  /** The room code this registry owns. */
  code: string
  store: RoomStore
  /** The ONE room-retention window (ADR-0038's unification addendum). */
  roomTtlMs?: number
  /** The clock. Injected so the decision table can pin time. */
  now?: () => number
  /**
   * The timer sink: schedule a wake-up for an ABSOLUTE deadline. The Bun
   * relay clears and re-arms a `setTimeout`; the DO calls
   * `ctx.storage.setAlarm` (workerd gives a hibernated object no timers,
   * so an alarm is the only clock that survives eviction).
   */
  arm: (deadline: number) => void
  /** Called with `reason` just BEFORE the room is dropped, so peers can stop. */
  onExpire?: (code: string, reason: ExpiryReason) => void
}

export interface RoomRegistry {
  readonly code: string
  /** The canonical rev this code has reached (0 when unknown or stale). */
  floor: () => number
  /** Decide, and persist, what an upgrade should be answered with. */
  admit: (mode: 'create' | 'join', livePeers: number) => Admission
  /** A `keepalive` from a member. Refreshes the expiry clock (review F1). */
  keepalive: () => { kind: 'ok' } | { kind: 'refuse'; error: RelayErrorCode }
  /** Commit a snapshot and refresh the clock. */
  push: (rev: unknown, state: unknown, from: string) => PushVerdict
  /**
   * Mint the next peer serial for this room and persist it. Needed by
   * adapters that derive a peer's identity from it (the Durable Object
   * uses it as both the hibernation tag and the `state.from`
   * attribution); the in-process relay has its own global counter.
   *
   * The serial is stored in the FLOOR record, not only the room row, so it
   * never repeats under a code whose room was deleted and re-created —
   * a repeated `from` would read as another device's push.
   */
  nextSerial: () => number
  /**
   * Expiry check, called from the timer sink or the alarm. Returns the
   * reason when the room closed, null when it is still live (an early or
   * spurious wake-up is a no-op that re-arms itself).
   */
  tick: () => ExpiryReason | null
}

/** Guard shared by `push` in both relays: membership + shape, one error. */
function isCommitShape(rev: unknown, state: unknown): boolean {
  return typeof rev === 'number' && Number.isFinite(rev) && typeof state === 'object' && state !== null
}

/**
 * Build the registry for one room code. Everything it needs is injected,
 * so the same object graph runs under Bun, under workerd and under the
 * decision table's in-memory store.
 */
export function createRoomRegistry({
  code,
  store,
  roomTtlMs = ROOM_TTL_MS,
  now = () => Date.now(),
  arm,
  onExpire = () => {},
}: RegistryOptions): RoomRegistry {
  /**
   * Restart THE expiry clock. Every liveness signal funnels through
   * here — create, join, state AND keepalive (review F1) — because a
   * connected peer that keepalives is by definition not a silent room:
   * a 30-day-connected household is never closed.
   *
   * ONE deadline is armed, at the room's own. The Bun relay used to arm
   * two `setTimeout`s and the DO one alarm; with the clocks collapsed
   * (ADR-0038's addendum) there is one deadline everywhere and nothing
   * left to take a `min()` of.
   */
  function touch(row: RoomRecord): RoomRecord {
    const t = now()
    const next: RoomRecord = {
      ...row,
      lastActivityAt: t,
      deadline: t + roomTtlMs,
    }
    store.write(next)
    arm(next.deadline)
    return next
  }

  function touchIfLive(): RoomRecord | null {
    const row = store.read()
    return row ? touch(row) : null
  }

  /**
   * The canonical `rev` this code has reached (0 when unknown, or older
   * than the room TTL — the entry is pruned on the way through, which is
   * what keeps the floor bounded without a clock of its own).
   */
  function floorRev(): number {
    const entry = store.readFloor()
    if (!entry) return 0
    if (now() - entry.at > roomTtlMs) {
      store.dropFloor()
      return 0
    }
    return entry.rev
  }

  /**
   * Record a rev, moving the floor forward when it is higher and
   * refreshing the floor's own age either way, so a busy household never
   * has its floor pruned underneath it. `rev` is monotone PER CODE and
   * never moves backwards (review F4).
   */
  function noteFloor(rev: number, serial = store.readFloor()?.serial ?? 0): void {
    const t = now()
    const entry = store.readFloor()
    // Either the rev moves forward, or the entry was stale (and its AGE is
    // being replaced anyway); otherwise only the AGE is refreshed, so a
    // busy household never has its floor pruned underneath it. A stale
    // entry's AGE is replaced, never its REV: the floor is monotone PER
    // CODE, so a push whose rev is lower than a keepalive-refreshed entry
    // (a keepalive-only gap longer than the room TTL) must not move it
    // backwards.
    const stale = entry !== null && t - entry.at > roomTtlMs
    if (!entry || stale || rev > entry.rev) {
      store.writeFloor({ code, rev: stale ? Math.max(rev, entry!.rev) : rev, at: t, serial })
      return
    }
    store.writeFloor({ ...entry, at: t, serial })
  }

  /**
   * Establish a fresh room and answer `created`, carrying the code's rev
   * FLOOR so a re-created room continues the household's revision history
   * (review F4). Both `create` into an unheld code and `join` onto a code
   * with no stored room land here — the same event with the same reply,
   * which is what join-or-create means.
   */
  function establish(count: number): Admission {
    const t = now()
    const floor = floorRev()
    // The serial is NOT bumped here: the adapter that admits the peer mints
    // it with `nextSerial()`, which also persists it to the floor record.
    const serial = Math.max(store.readFloor()?.serial ?? 0, store.read()?.serial ?? 0)
    const row: RoomRecord = {
      code,
      rev: floor,
      state: null,
      createdAt: t,
      lastActivityAt: t,
      deadline: t + roomTtlMs,
      serial,
    }
    store.write(row)
    arm(row.deadline)
    return { kind: 'establish', code, rev: floor, count }
  }

  function admit(mode: 'create' | 'join', livePeers: number): Admission {
    const existing = store.read()
    // Legacy wire field, NOT a headcount (ADR-0063's 2026-12-03
    // addendum): the authoritative PEOPLE number is the `peers` fan-out
    // built right after admission. Kept `livePeers + 1` only so an old
    // client that still reads it sees a sane value.
    const count = livePeers + 1
    if (mode === 'create') {
      // A stored room that nobody is in is, logically, gone — since ADR-0088
      // §5 the row survives its last peer on BOTH runtimes, but an unoccupied
      // room is not held against a `create` either way. The fresh room starts
      // from the rev FLOOR (the `created` reply carries it), and its
      // per-store rows are cleared with it.
      if (existing && livePeers > 0) return { kind: 'refuse', error: RELAY_ERRORS.codeTaken }
      return establish(count)
    }
    // join-or-create (ADR-0026): the first peer to arrive under a code the
    // relay has never seen ESTABLISHES the room and is answered `created`.
    // `not_found` for an unusable code shape is the adapter's call — it is
    // the one that parsed the URL/message.
    if (!existing) return establish(count)
    const row = touch(existing)
    return { kind: 'join', code, rev: row.rev, state: row.state, count }
  }

  function keepalive(): { kind: 'ok' } | { kind: 'refuse'; error: RelayErrorCode } {
    // Never throttled: it carries no guessable input and must not be able
    // to burn a create/join budget. It DOES refresh both clocks.
    if (!touchIfLive()) return { kind: 'refuse', error: RELAY_ERRORS.notInRoom }
    return { kind: 'ok' }
  }

  /**
   * Commit a snapshot and move the floor. `cookedHistory` and
   * `planIdentity` are PRESERVED when the inbound snapshot omits them
   * (ADR-0032 / ADR-0034): an opted-out sender is silent about history,
   * never a wipe, and an explicit `planIdentity: null` really does mean
   * "no current plan", so only an ABSENT key carries the stored value
   * forward. This store is what a later joiner adopts, which is exactly
   * why a wholesale replace would be destructive.
   */
  function push(rev: unknown, state: unknown, from: string): PushVerdict {
    if (!isCommitShape(rev, state)) return { ok: false, error: RELAY_ERRORS.badState }
    const incoming = state as SharedSnapshot
    const previous = store.read()?.state
    let next = incoming
    for (const key of PRESERVED_WHEN_ABSENT) {
      if (incoming[key] === undefined && previous?.[key] !== undefined) {
        if (next === incoming) next = { ...incoming }
        next[key] = previous[key]
      }
    }
    // A push into a room that is gone is refused rather than resurrected:
    // the sender believed it was in a household, and it is not (the room
    // expired, or its last peer left and took the room with it).
    const row = touchIfLive()
    if (!row) return { ok: false, error: RELAY_ERRORS.badState }
    store.write({ ...row, rev: rev as number, state: next })
    noteFloor(rev as number, row.serial)
    return {
      ok: true,
      rev: rev as number,
      state: next,
      fanOut: { type: 'state', rev: rev as number, state: next, from },
    }
  }

  /**
   * Mint and persist the next peer serial. Both the floor record and the
   * room row are stamped, so the value survives whichever of the two
   * outlives the other.
   */
  function nextSerial(): number {
    const row = store.read()
    const serial = Math.max(store.readFloor()?.serial ?? 0, row?.serial ?? 0) + 1
    noteFloor(row?.rev ?? floorRev(), serial)
    if (row) store.write({ ...row, serial })
    return serial
  }

  /**
   * Arm the wake-up that prunes an ORPHANED floor.
   *
   * A floor outlives its room by design, so an expired room leaves a
   * record that nothing else will ever look at: with no timer armed, a
   * relay that keeps serving codes would accumulate one floor entry per
   * code it has EVER seen (the Bun adapter's SQLite rows, the DO's
   * `rev_floor`/`peer_serial` rows). The floor is small, but it is
   * unbounded, and it is read only if the code comes back — so the only
   * honest way to reclaim it is to wake up when its age reaches the room
   * TTL.
   */
  function armFloorPrune(): void {
    const entry = store.readFloor()
    if (entry) arm(entry.at + roomTtlMs)
  }

  /**
   * Expiry — the ONLY path that deletes a room now (ADR-0088 §5): since
   * the row survives its last peer on BOTH runtimes, the expiry clock
   * closes the room, tells its peers `room_expired` (the client
   * treats that as TERMINAL — a re-join would join-or-create an empty room
   * and read as silent household data loss) and deletes the room row and
   * its per-store rows. The floor row deliberately stays, so the
   * household's revision history outlives the room until the room TTL
   * prunes it.
   */
  function tick(): ExpiryReason | null {
    const t = now()
    const row = store.read()
    if (!row) {
      // The room is already gone; this wake-up only prunes a stale floor,
      // and re-arms itself for as long as the floor is still fresh.
      const entry = store.readFloor()
      if (!entry) return null
      if (t - entry.at > roomTtlMs) {
        store.dropFloor()
        return null
      }
      arm(entry.at + roomTtlMs)
      return null
    }
    const deadline = row.deadline
    if (t < deadline) {
      // Touched (a keepalive re-armed it) since the wake-up was set.
      arm(deadline)
      return null
    }
    // One clock, one reason (ADR-0038's addendum): the `idle` branch the
    // min-of-clocks design kept for the backstop cannot fire any more.
    const reason: ExpiryReason = 'inactive'
    try {
      onExpire(code, reason)
    } catch (err) {
      // A misbehaving peer sink must never keep the room alive; expiry has
      // already happened by contract.
      console.error(`[relay] expire hook failed for ${code}: ${(err as Error)?.message ?? err}`)
    }
    // The room is gone but its floor survives — and its AGE re-anchors at
    // the expiry instant, not at its last push: the floor now outlives its
    // room by one more full room-TTL window. Without the re-anchor, a floor
    // sharing the room's TTL would die at or before the room did (its age
    // runs from the last push, which is never later than the last touch)
    // and ADR-0088 §5's promises — a re-created room continues the
    // household's revision history, and a peer id is never handed out twice
    // within a code (review F4) — would hold only during a zero-width race
    // after expiry. Re-anchoring keeps the ONE-TTL story while keeping both
    // promises true for any re-create within a full window of the room's
    // death.
    //
    // The re-anchor is written BEFORE the drop on purpose: the adapters
    // commit these as separate transactions, and anchor-then-drop makes
    // every interruption safe — a crash after the write leaves the room
    // alive with a re-anchored floor (the next tick re-derives the
    // unchanged deadline and drops again), while drop-then-anchor could
    // persist the deletion alone: the restart sweep would then arm the
    // orphaned floor at its stale, already-past deadline and the next
    // tick would prune it — the F4 rev-0 regression (kody review).
    const entry = store.readFloor()
    if (entry) store.writeFloor({ ...entry, at: t })
    store.drop()
    armFloorPrune()
    return reason
  }

  return {
    code,
    floor: floorRev,
    admit,
    keepalive,
    push,
    nextSerial,
    tick,
  }
}