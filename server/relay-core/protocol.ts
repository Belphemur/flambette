/**
 * The relay wire protocol, declared once (ADR-0040).
 *
 * These are the message shapes the client sends and both relays answer,
 * plus the `RELAY_ERRORS` taxonomy and the ONE gate every inbound frame
 * passes (`parseClientFrame`).
 *
 * The taxonomy being one export is the point: the relays can no longer
 * disagree on a spelling, and `src/lib/relayErrors.ts` keys its
 * user-facing outcomes off the same names.
 */

/** A shared-state snapshot, opaque to the relay: it stores and fans it out. */
export type SharedSnapshot = Record<string, unknown>

/* ------------------------------------------------------------------ *
 * Room identity + live presence (ADR-0063). ADDITIVE only: every field
 * below is optional on its frame, so any relay/client combination of
 * old and new versions degrades gracefully — unknown fields are
 * ignored, missing profiles render as Guest rows.
 * ------------------------------------------------------------------ */

/** A socket's identity, as the client declared it at join/create. */
export interface PeerProfile {
  /** The client's device UUID (v7). Fixed at join; never re-minted. */
  id: string
  /** The display name, clamped by the core's normalizeProfile. */
  name: string
}

/** One roster row. `id: null` = a profile-less (old-version) peer. */
export interface RosterMember {
  id: string | null
  name: string
}

/** What a client sends. `state` is the only message carrying household data. */
export type ClientMessage =
  /** Join-or-create a room under `code` (ADR-0026). `profile` is ADR-0063. */
  | { type: 'join'; code?: unknown; profile?: unknown }
  /** Claim `code`, minting one when absent. Refused as `code_taken` when live. */
  | { type: 'create'; code?: unknown; profile?: unknown }
  /**
   * A mid-session rename (ADR-0063). An `id` here is IGNORED: the id is
   * fixed at join and no later frame can change it.
   */
  | { type: 'profile'; name?: unknown; id?: unknown }
  /** Application-level liveness. Refreshes the expiry clock; never throttled. */
  | { type: 'keepalive' }
  /** A whole-state push at revision `rev`. */
  | { type: 'state'; rev?: unknown; state?: unknown }
  /**
   * Register this device's Web Push subscription for the current room
   * (ADR-0102). Server-side state ONLY — subscriptions never ride the
   * room-sync payload. Malformed payloads are silence, never an error:
   * a notification is best-effort by nature and must not disturb the
   * room's sync surface.
   */
  | { type: 'push_register'; endpoint?: unknown; keys?: unknown }
  /** Drop this device's subscription for the current room (toggle-off). */
  | { type: 'push_unregister'; endpoint?: unknown }
  /**
   * Ask the relay to fan ONE household trigger out (ADR-0102). `self` is
   * the SENDER's own subscription endpoint — the actor does not get
   * pinged for their own action. The relay owns the copy, the dedupe
   * window and the delivery; no page-local notification exists.
   */
  | { type: 'notify'; key?: unknown; self?: unknown }
  /** Detach this socket; the room dies with its last peer (ADR-0026). */
  | { type: 'leave' }

/** What a relay sends. */
export type RelayMessage =
  /**
   * The room now exists (create, or a join that established it). `rev` is the per-code floor.
   * `count` is kept for wire compatibility (a legacy client still sends it);
   * since the ADR-0063 2026-12-03 addendum it is NOT a headcount — the
   * authoritative number arrives on the `peers` fan-out that immediately
   * follows, and the client ignores `count` on admission frames.
   */
  | { type: 'created'; code: string; rev: number; count: number }
  /**
   * An existing room admitted this peer; `state` is null until the first push.
   * `count` is legacy wire compatibility, not a headcount (see `created`).
   */
  | { type: 'joined'; code: string; rev: number; state: SharedSnapshot | null; count: number }
  /**
   * Live membership count, broadcast to EVERY peer on every membership
   * change (ADR-0049). Since the ADR-0063 2026-12-03 addendum the count is
   * the ROSTER's headcount — PEOPLE, deduped by profile id (a device's two
   * tabs are one person), each profile-less socket a Guest — not the
   * socket count it was before.
   *
   * ADR-0063 adds `members` — the FULL roster, replacing whatever the
   * receiver held, riding the exact same fan-out occasions as the count.
   * Count and members are built by the ONE `peersFrame` arithmetic, so
   * they cannot disagree. Older clients ignore the unknown field.
   */
  | { type: 'peers'; count: number; members?: RosterMember[] }
  /** Fan-out of a peer's push, to every peer EXCEPT the sender. */
  | { type: 'state'; rev: number; state: SharedSnapshot; from: string }
  /** Answer to `keepalive`. Deliberately not `pong` — that is the socket-level beat. */
  | { type: 'keepalive_ack' }
  /** Answer to `leave`. */
  | { type: 'left' }
  /** Every refusal, terminal or not. `reason` accompanies `room_expired`. */
  | { type: 'error'; code: RelayErrorCode; reason?: ExpiryReason }

/**
 * Why a room closed. The pre-2026-10-14 design judged a room by TWO clocks
 * (`inactive` = the inactivity window elapsed, `idle` = the idle backstop);
 * the clocks were then unified into one (ADR-0038's addendum), so only
 * `inactive` can ever fire. The field stays on the `room_expired` frame —
 * older peers read it — and keeps its historical single value.
 */
export type ExpiryReason = 'inactive'

/**
 * The `error` payloads the relay can emit. One taxonomy for both runtimes
 * (ADR-0040) — the Bun relay used to spell these inline in its switch and
 * the worker kept its own copy in `worker/codes.ts`.
 */
export const RELAY_ERRORS = {
  codeTaken: 'code_taken',
  notFound: 'not_found',
  roomExpired: 'room_expired',
  rateLimited: 'rate_limited',
  badState: 'bad_state',
  badJson: 'bad_json',
  notInRoom: 'not_in_room',
  unknownType: 'unknown_type',
} as const

export type RelayErrorCode = (typeof RELAY_ERRORS)[keyof typeof RELAY_ERRORS]

/**
 * The result of the frame gate: a parsed message OBJECT, or the error
 * code both relays refuse the frame with.
 */
export type ClientFrame =
  | { ok: true; msg: Record<string, unknown> }
  | { ok: false; error: RelayErrorCode }

/**
 * The gate every inbound WebSocket frame passes, once, in the core
 * (ADR-0040): bytes → JSON → message object, or a refusal. The adapters
 * used to spell this inline and DISAGREE on the refusal code — the Bun
 * adapter answered `unknown_type` for a parsed non-object frame (its
 * switch default), the Durable Object `bad_json` — the same bytes, a
 * different error per deployment, while `src/lib/relayErrors.ts` keys its
 * retry behaviour off these codes. A non-object frame (`42`, `"hi"`,
 * `[1,2,3]`) is malformed JSON-ish input and is refused `bad_json` on
 * BOTH relays. An OBJECT whose `type` the relay does not speak is a
 * different verdict — `unknown_type` — and stays the adapter's.
 */
export function parseClientFrame(raw: string | ArrayBuffer | Uint8Array): ClientFrame {
  let parsed: unknown
  try {
    parsed = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw))
  } catch {
    return { ok: false, error: RELAY_ERRORS.badJson }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: RELAY_ERRORS.badJson }
  }
  return { ok: true, msg: parsed as Record<string, unknown> }
}