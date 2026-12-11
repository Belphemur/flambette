<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  Bean,
  Bell,
  CircleDot,
  ClipboardPaste,
  CheckCircle2,
  Check,
  Database,
  Download,
  Dices,
  Egg,
  ExternalLink,
  Fish,
  Flame,
  FlaskConical,
  Info,
  Link,
  Milk,
  Minus,
  Nut,
  Plus,
  Salad,
  Scale,
  Shrimp,
  SlidersHorizontal,
  Sprout,
  TestTubeDiagonal,
  Upload,
  User,
  Users,
  Utensils,
  Vibrate,
  Volume2,
  Wheat,
  Cherry,
  type LucideIcon,
} from '@lucide/vue'
import {
  applyBackup,
  backupFileName,
  buildBackupZip,
  STORE_SLICES,
} from '../lib/backup'
import { appVersion } from '../lib/appVersion'
import { generateRoomCode, normalizeRoomCode } from '../lib/roomWords'
import { MAX_SERVINGS, MIN_SERVINGS } from '../lib/servings'
import { UNIT_SYSTEMS, UNIT_SYSTEM_LABEL, type UnitSystem } from '../lib/units'
import {
  RESTRICTIONS,
  choiceForActiveRestrictions,
  usableSubstitutes,
} from '../lib/restrictions'
import { nameKey } from '../lib/grocery'
import { useRestrictions } from '../composables/useRestrictions'
import { useSubstitutionChoicesStore } from '../stores/substitutionChoices'
import { useShareRoomLink } from '../composables/useShareRoomLink'
import { confirmModal } from '../composables/useConfirm'
import { offerPushPermissionFromGesture } from '../composables/usePushSubscription'
import { getCatalog } from '../lib/catalog'
import { USER_RECIPE_ID_BASE } from '../lib/userRecipes'
import {
  matchMealimeFavourites,
  mealimeReportLines,
  parseMealimePayload,
  type MealimeMatchResult,
} from '../lib/mealimeImport'
import { mealimeBookmarkletHref } from '../lib/mealimeBookmarklet'
import { useFavouritesStore } from '../stores/favourites'
import { useRoomStore } from '../stores/room'
import { useUiStore } from '../stores/ui'
import { useIdentityStore } from '../stores/identity'
import { useRouter } from 'vue-router'
import { useOnboardingStore, ONBOARDING_STEPS, STAMP_LABELS } from '../stores/onboarding'
import PersonAvatar from './PersonAvatar.vue'
import MealimeImportModal from './MealimeImportModal.vue'

/**
 * Settings (ADR-0016): the app's data surface. Backup & restore MOVED here
 * from the bottom of the Plan tab (ADR-0013 built it as a Plan section;
 * it is a data-management concern, not a plan concern, and on the Plan tab
 * it sat below a list the user reads, not edits).
 *
 * The logic is unchanged — same registry-driven zip export
 * (`buildBackupZip`) and validation-first atomic import (`applyBackup`) —
 * only the host surface moved.
 */
const ui = useUiStore()
const room = useRoomStore()
// ADR-0063: this device's room identity — the Settings card's name field
// and avatar preview, and the rename push while connected.
const identity = useIdentityStore()
// ADR-0097: onboarding tour — restart + stamp state from Settings.
const onboarding = useOnboardingStore()
const { shareRoomLink, shareableCode } = useShareRoomLink()

/* ---------- Timer alerts (ADR-0081 amendment, ADR-0093) ----------
 *
 * Honest vibration capability: Firefox disabled the Vibration API in 79
 * (Bugzilla 1653318 — exposed but inert) and REMOVED Navigator.vibrate()
 * entirely in 129 (Bugzilla 1900037); no iOS browser ever exposed it. Where
 * the API is absent the Vibration row says so and the toggle is disabled in
 * place — the stored preference is KEPT (a device that later runs a capable
 * browser keeps its choice), we never fake vibration. Feature-detected at
 * render time; `typeof navigator` guarded so tests/SSR never crash.
 */
const canVibrate =
  typeof navigator !== 'undefined' &&
  typeof (navigator as Navigator & { vibrate?: unknown }).vibrate === 'function'

/* ---------- Household notifications (ADR-0102) ----------
 *
 * Honest push capability, same shape as the vibration check above: a
 * service worker + PushManager on a SECURE origin. Plain-HTTP LAN origins
 * have neither API — the feature degrades to an "unavailable" note under
 * the row (never an error); the stored preference is KEPT, so a device
 * that later runs a capable browser subscribes without being re-toggled.
 * Feature-detected at render time; `typeof window` guarded so tests/SSR
 * never crash.
 */
const canNotify =
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  window.isSecureContext === true

/**
 * The row's ONE writer: the store action. Flipping ON is subscription
 * intent — the composable that owns the browser subscription reacts to
 * the change (Task-2 wiring); flipping OFF unsubscribes server-side.
 *
 * Safari requires the permission request to BEGIN inside the user
 * gesture, so a turning-ON change first hands the gesture to the push
 * composable (synchronously, before any await) — the sync the store
 * watcher triggers then adopts the already-started offer instead of
 * issuing a detached second prompt.
 */
function setNotificationEnabled(enabled: boolean) {
  if (enabled && canNotify) offerPushPermissionFromGesture()
  ui.setNotificationEnabled(enabled)
}

/* ---------- Card grammar (ADR-0077) ----------
 *
 * The Settings tab is the render's 12-column CARD GRID: every existing
 * section becomes a card in it (none dropped, none invented), and each card
 * shares one shell (the ADR-0068 index card) and one head (title + one-line
 * subtitle, with a keylined icon tile at the right). One spelling each, so
 * the cards cannot drift apart the way the old per-view field classes did.
 */
const CARD = 'rounded-xl bg-surface-raised p-4 ring-1 ring-border md:p-5'
const TILE =
  'flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-sunken text-text-muted'

/* ---------- Your name (ADR-0063) ---------- */

/**
 * The ONE clamp point: the store's `rename` runs the shared sanitizer
 * (identical to the relay's normalizeProfile), and this draft follows the
 * store the same way the room-code field follows `ui.householdRoom` —
 * what the field holds is what the store holds is what the wire carries.
 */
const nameInput = ref(identity.name)
let nameTyping = false

watch(
  () => identity.name,
  (name) => {
    if (nameTyping) return
    nameInput.value = name
  },
)

/** @input on the name field: mark the draft as user-owned until blur. */
function onNameInput() {
  nameTyping = true
}

/**
 * @blur on the name field: commit through the store (the clamp runs ONCE
 * here, on the store action) and — while connected — push the rename so
 * the roster updates immediately.
 */
function onNameBlur() {
  nameTyping = false
  const before = identity.name
  identity.rename(nameInput.value)
  nameInput.value = identity.name // the clamp's answer, echoed back
  if (identity.name !== before) room.announceProfile()
}

/* ---------- Default servings (ADR-0037) ---------- */

/**
 * Nudge the remembered default serving size.
 *
 * Every OTHER surface that changes servings (the recipe-detail stepper,
 * the plan-row stepper) writes this same store value, so this control is
 * a direct view of it rather than a second, independent setting. The
 * store clamps; these bounds just stop the buttons walking into it.
 */
function bumpDefaultServings(delta: number) {
  const next = ui.defaultServings + delta
  if (next < MIN_SERVINGS || next > MAX_SERVINGS) return
  ui.setDefaultServings(next)
}

/* ---------- Dietary restrictions (the restriction ADR) ---------- */

/** One decorative glyph per restriction (ADR-0029: @lucide/vue, bundled).
 *  The label carries the meaning, so the icons are neutral — no new hue
 *  tokens (ADR-0036: a food-type role that does not exist in the registry
 *  is not invented for a control); selected chips tint through the chip's
 *  own class. Glyphs are distinct so the row reads apart in monochrome. */
const RESTRICTION_ICONS: Record<string, LucideIcon> = {
  'shellfish-free': Shrimp,
  'fish-free': Fish,
  'gluten-free': Wheat,
  'dairy-free': Milk,
  'peanut-free': Bean,
  'tree-nut-free': Nut,
  'soy-free': Sprout,
  'egg-free': Egg,
  'sesame-free': CircleDot,
  'mustard-free': FlaskConical,
  'sulfite-free': TestTubeDiagonal,
  'nightshade-free': Cherry,
}

const restrictionPrefs = useRestrictions()

const activeRestrictionIds = computed(() => restrictionPrefs.activeIds.value)

function isActiveRestriction(id: number): boolean {
  return activeRestrictionIds.value.includes(id)
}

/**
 * Toggle one restriction and warm the artifacts (control plane + overlay)
 * for whatever is now active — fire-and-forget; a failed load degrades to
 * the base catalog and retries on the next toggle.
 */
function toggleRestriction(id: number): void {
  const active = new Set(activeRestrictionIds.value)
  if (active.has(id)) active.delete(id)
  else active.add(id)
  ui.setDietaryRestrictionIds([...active])
  void restrictionPrefs.ensureLoaded()
}

const restrictionNote = computed(() =>
  activeRestrictionIds.value.length === 0
    ? 'No restrictions are active — the full catalog shows.'
    : `${activeRestrictionIds.value.length} restriction${activeRestrictionIds.value.length === 1 ? '' : 's'} active.`,
)

/* ---------- ADR-0108: the household's substitute picks ---------- */

const substitutionChoices = useSubstitutionChoicesStore()

interface SubstituteOption {
  to: string
  isDefault: boolean
}
interface SubstituteRow {
  key: string
  name: string
  options: SubstituteOption[]
}

/** Stable data-test suffix: the base/option nameKey is folded to ASCII. */
function optionSlug(name: string): string {
  return nameKey(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

/** One row per ingredient with a SECOND usable option under the active ids.
 *  Nothing renders before the dictionary loads or with no active chip. */
const substitutionRows = computed<SubstituteRow[]>(() => {
  const index = restrictionPrefs.index.value
  if (activeRestrictionIds.value.length === 0 || !index.swaps) return []
  return index.swaps.flatMap((group) => {
    const options = usableSubstitutes(index, group.from, activeRestrictionIds.value)
    if (options.length < 2) return []
    return [{
      key: nameKey(group.from),
      name: group.from,
      options: options.map((s, i) => ({ to: s.to, isDefault: i === 0 })),
    }]
  })
})

/**
 * CodeRabbit PRRT_kwDOUce2Ss7CnUvz: highlight what the VIEWS actually use.
 * A stored choice (e.g. margarine chosen under Dairy-Free) is kept, but
 * when only Gluten-Free is active it is not usable, so the resolver falls
 * back to the default. Reading `choiceFor` directly highlighted neither
 * chip; the same `choiceForActiveRestrictions` helper restrictedDocView
 * uses gives the effective answer without clearing the stored pick.
 */
function isChosenSubstitute(row: SubstituteRow, option: SubstituteOption): boolean {
  const index = restrictionPrefs.index.value
  if (!index?.swaps) return option.isDefault
  const choiceFor = choiceForActiveRestrictions(
    index,
    substitutionChoices.map,
    activeRestrictionIds.value,
  )
  return (choiceFor(row.key) ?? row.options[0]!.to) === option.to
}

function chooseSubstitute(row: SubstituteRow, option: SubstituteOption): void {
  // The default is never stored — selecting it clears the household's pick.
  if (option.isDefault) substitutionChoices.clearChoice(row.name)
  else substitutionChoices.setChoice(row.name, option.to)
}

const canFewerDefault = computed(() => ui.defaultServings > MIN_SERVINGS)
const canMoreDefault = computed(() => ui.defaultServings < MAX_SERVINGS)

/* ---------- Unit system (ADR-0047) ---------- */

/**
 * The labels are the shared `UNIT_SYSTEM_LABEL` registry (the recipe-detail
 * toggle reads the same map); what each mode actually puts on screen is
 * spelled out in the card's note below.
 */

/** One line per mode: what the screen will actually read. */
const UNIT_SYSTEM_NOTE: Record<UnitSystem, string> = {
  dual: 'Showing the recipe exactly as authored: dual temperatures, cups as written.',
  metric: 'Showing g, kg, ml and °C; cups gain their volume (1 cup → 1 cup (240 ml)).',
  imperial: 'Showing oz, lb, fl oz and °F; cups gain their volume (1 cup → 1 cup (8 fl oz)).',
}

/** The one writer — the recipe-detail toggle writes the same store value. */
function setUnitSystem(system: UnitSystem) {
  ui.setUnitSystem(system)
}

/* ---------- Household sync (ADR-0019) ---------- */

/** Draft code, seeded from the persisted setting. */
const roomInput = ref(ui.householdRoom)
/**
 * True while the user is editing the field: Settings lives under
 * KeepAlive, so a backup import can change ui.householdRoom without a
 * remount. The store→draft echo is suppressed while typing so an import
 * never stomps an in-progress edit (qodo 4128519632); the flag resets on
 * blur and on every save path.
 */
let roomTyping = false

watch(
  () => ui.householdRoom,
  (code) => {
  if (roomTyping) return
  roomInput.value = code
  },
)

/** @input on the room field: mark the draft as user-owned until blur. */
function onRoomInput() {
  roomTyping = true
}

/** @blur on the room field: resume following the store on future changes. */
function onRoomBlur() {
  roomTyping = false
}

const householdCode = computed(() => ui.householdRoom)
/** Both shapes normalize (ADR-0021): three words, or a legacy code. */
const canJoinRoom = computed(() => {
  // An EMPTY field is joinable: it will roll a fresh code (ADR-0049). Only
  // a field the user has half-typed into nonsense is refused, so the
  // guard the room-words spec pins survives while the empty field became
  // a useful action instead of a dead end.
  const draft = roomInput.value.trim()
  return draft === '' || normalizeRoomCode(draft) !== ''
})
/** True while this device is actually connected to the saved room. */
const householdConnected = computed(
  () => room.status === 'live' && room.inRoom && room.code === ui.householdRoom,
)

/** Roll a fresh three-word code into the field (ADR-0021). */
function newRoomCode() {
  roomTyping = false
  roomInput.value = generateRoomCode()
  // The rolled code exists NOWHERE yet: joining must CREATE it on the
  // relay instead of joining (qodo 4128519644).
  rolledNewCode.value = true
}

/** The live room, else the saved setting — whichever we can share. */
const shareableCodeText = computed(() => shareableCode())

/**
 * The card's single mutation entry point (ADR-0049).
 *
 * One button, not three. `Save` and `Join now` used to differ only in
 * *when* the sync started, which is a choice nobody wants to make twice
 * for a kitchen surface; and `Adopt` existed only to point the setting at
 * a room this device was already in. All three collapse here:
 *
 *  - empty field          → roll a code into it and CREATE it
 *  - rolled here          → CREATE it (a collision re-rolls rather than
 *                           silently adopting a stranger's room)
 *  - a parseable code     → JOIN it (join-or-create, ADR-0026)
 *  - nonsense             → the button is disabled, so it cannot be pressed
 *  - already live here    → save + confirm, WITHOUT dropping the socket
 */
function joinHouseholdRoom() {
  roomTyping = false
  const draft = roomInput.value.trim()
  // Empty is not an error here: it means "I have no code yet", and the
  // answer is to mint one rather than to scold the user.
  const rolledHere = rolledNewCode.value
  const code = draft === '' ? generateRoomCode() : normalizeRoomCode(draft)
  if (!code) {
    ui.showToast('Room codes look like amber-falcon-lantern', { kind: 'error' })
    return
  }
  const isNewCode = rolledHere || draft === ''
  rolledNewCode.value = false
  roomInput.value = code
  ui.setHouseholdRoom(code)
  // ADR-0097 amendment: this device is now a household member — migrate.
  // Idempotent: a re-join into an already-joined room is a no-op here.
  onboarding.migrateRoomDone()

  // Already LIVE in THIS room: reconnecting would drop a healthy socket
  // just to re-establish it, so the setting is saved without touching
  // the connection. `live` and not merely `inRoom`: the store keeps the
  // code through `error`, the reconnect backoff and a latched `roomGone`.
  // ADR-0084 decision 5: NO success toast on this path either — a join
  // that succeeded is visible in the room chip (and the status line
  // below), and the app does not announce a state the header shows.
  if (room.status === 'live' && room.inRoom && room.code === code) {
    return
  }

  // From here the card OWNS the outcome: a `code_taken` re-roll moves
  // this device into a different room than the one just saved, and the
  // watcher below adopts whatever code we actually ended up in.
  // ADR-0084 decision 5: the join itself is SILENT — no "Joining…"
  // toast (the chip's Connecting state is that feedback) and no share
  // action on a toast (share is the roster sheet's `roster-share`,
  // ADR-0079, and the card's own Share button below, ADR-0023). The
  // card still announces the OUTCOMES the chip cannot show: the
  // code_taken re-roll notice in the watcher, and App.vue's
  // "Household sync unavailable" failure toast.
  pendingHouseholdJoin = true
  if (isNewCode) room.create(code)
  else room.join(code)
}

/**
 * True while roomInput holds a freshly ROLLED (not typed) code — see
 * newRoomCode / joinHouseholdRoom (qodo 4128519644).
 */
const rolledNewCode = ref(false)

/**
 * True between pressing `Join now` and the store settling. It is what
 * lets the card adopt a code it did not choose: a rolled code the relay
 * already holds comes back `code_taken` and the store re-rolls
 * (ADR-0021), so the room this device ends up in is NOT the one saved a
 * moment ago — and a saved code we are not in means the next launch
 * joins a stranger's empty room.
 */
let pendingHouseholdJoin = false

watch(
  () => [room.status, room.code] as const,
  ([status, code]) => {
    if (!pendingHouseholdJoin) return
    // Any terminal answer ends the wait; only a LIVE frame has a code
    // worth adopting.
    if (status !== 'live') {
      if (status === 'error' || status === 'idle') pendingHouseholdJoin = false
      return
    }
    pendingHouseholdJoin = false
    if (!code || code === roomInput.value) return
    roomTyping = false
    roomInput.value = code
    ui.setHouseholdRoom(code)
    // ADR-0097 amendment: the adopted (re-rolled) code is still a household
    // room — migrate is a no-op if it already fired at the save above.
    onboarding.migrateRoomDone()
    ui.showToast(`That code was taken — using ${code} instead`, {
      kind: 'household',
      duration: 6000,
    })
  },
)

/**
 * `New code` rolls AND joins (ADR-0049): the owner's point was that a
 * rolled code which does nothing until a second press is a dead end.
 */
function newRoomCodeAndJoin() {
  newRoomCode()
  joinHouseholdRoom()
}

/**
 * `Leave` is a FULL opt-out (ADR-0049): leaving the socket while KEEPING
 * the saved code means the household silently rejoins on the next launch,
 * which is the opposite of what pressing Leave asked for.
 */
/**
 * The danger CONFIRM (DESIGN.md: destructive is danger-outlined AND
 * confirmed). The app's confirm pattern is the ONE confirm modal
 * (ADR-0084) — a native `confirm()` would freeze the tab and never match
 * the app's surface.
 *
 * The prompt NAMES the room it will leave and the action leaves THAT one:
 * the code is captured when the prompt opens, so re-rolling or joining a
 * different code while the modal is up cannot make the confirm act
 * against a room the question never mentioned.
 */
function confirmLeaveHousehold() {
  const code = ui.householdRoom
  const target = code ?? null
  const question = target
    ? `Leave room ${target}? This device will not rejoin on future launches.`
    : 'Leave the household room? This device will not rejoin on future launches.'
  confirmModal(question, {
    confirmLabel: 'Leave',
    onConfirm: () => leaveHouseholdCode(target),
  })
}

/** Run the full opt-out against ONE code — the code the prompt named. */
function leaveHouseholdCode(code: string | null) {
  const current = ui.householdRoom
  // Point the card at the room the prompt named and run the existing
  // opt-out, which stops the socket AND clears the saved join target — the
  // point of Leave (ADR-0049): a rejoin-on-launch would silently undo it.
  ui.householdRoom = code ?? ''
  clearHouseholdRoom()
  // Restore the field only for a code the reader typed or rolled WHILE the
  // toast was open (a different code than the one just left). Restoring the
  // code we just left is exactly the auto-join bug this whole flow exists to
  // avoid, so in that case the field stays empty — which is what the prompt
  // said would happen.
  if (current !== (code ?? '')) ui.householdRoom = current
}

function clearHouseholdRoom() {
  roomTyping = false
  rolledNewCode.value = false
  pendingHouseholdJoin = false
  const saved = ui.householdRoom
  // Only the room this card is ABOUT. A device that is live in a
  // Plan-tab or share-link room is holding a different socket, and
  // pressing the household card's Leave asked about the household room,
  // not about whatever else happens to be connected. With no saved code
  // there is nothing else to stop joining, so the live room IS the one
  // being left.
  const leavingHousehold = room.inRoom && (saved === '' || room.code === saved)
  if (leavingHousehold) room.leave()
  ui.setHouseholdRoom('')
  roomInput.value = ''
  ui.showToast(
    leavingHousehold
      ? 'Left the household room — it will not rejoin next launch'
      : `Stopped joining ${saved} — this device stays in the room it is in`,
  )
}

/* ---------- Backup & restore (ADR-0013) ---------- */

const backupInput = ref<HTMLInputElement | null>(null)

/** File staged for import: shown in the confirm dialog before it is applied. */
const pendingBackup = ref<File | null>(null)
const backupConfirmOpen = computed(() => pendingBackup.value !== null)

function downloadBackup(): void {
  let blob: Blob
  try {
  blob = new Blob([buildBackupZip() as BlobPart], { type: 'application/zip' })
  } catch (e) {
  // Registry-coverage violation (AGENTS.md standing rule) — fail loudly.
  ui.showToast(`Backup failed — ${e instanceof Error ? e.message : 'unknown error'}`, {
  duration: 6000,
  })
  return
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = backupFileName()
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
  ui.showToast('Backup downloaded')
}

/** Validate + apply happens ONLY after the user confirms; a rejected file
 *  (bad json / wrong app tag) mutates nothing (atomic apply). */
function confirmBackupImport(): void {
  const file = pendingBackup.value
  if (!file) return
  pendingBackup.value = null
  void file
  .arrayBuffer()
  .then((buf) => applyBackup(new Uint8Array(buf)))
  .then((result) => {
  if (!result.ok) {
  ui.showToast(`Couldn't import backup — ${result.error}`)
  return
  }
  const c = result.counts ?? { plans: 0, items: 0, history: 0, ingredients: 0, checks: 0, favourites: 0, ratings: 0 }
  ui.showToast(`Backup restored — ${c.plans} plans, ${c.items} items`)
  })
}

function onBackupInputChange(e: Event): void {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = '' // re-selecting the same file must fire change again
  if (file) pendingBackup.value = file
}

function cancelBackupImport(): void {
  pendingBackup.value = null
}

/* ---------- Import from Mealime (ADR-0058) ---------- */

/** One-shot migration: Mealime shuts down 2026-10-21. The bookmarklet on
 *  the user's bookmarks bar reads their Mealime favourites and copies a
 *  small JSON payload; the paste box below is the only ingress — the app
 *  itself NEVER contacts mealime.com (e2e-enforced). Matching is
 *  validate-first and applied atomically through the favourites store's
 *  record path (adds only, ADR-0031 semantics intact). */
const bookmarkletHref = mealimeBookmarkletHref()
const mealimeInput = ref('')
/** Non-null while the result report is on screen (success or empty run). */
const mealimeReport = ref<MealimeMatchResult & { added: number; removed: number } | null>(null)
/** Non-null while the SUCCESS modal is open: the report plus the catalog
 *  tiles (name + image) for the matched variant ids. The failure paths —
 *  malformed paste, all-miss, catalog-load failure — never open it. */
const mealimeModal = ref<
  (MealimeMatchResult & { added: number; removed: number }) & {
    catalogById: Map<number, { name: string; image: string }>
  }
| null>(null)

/** Resolve the matched variant ids against the SAME catalog slice the
 *  matcher ran on — the parent already awaits getCatalog(), so this is
 *  synchronous and cannot race; a failed load returns before any of it. */
function resolveImportCatalog(
  result: MealimeMatchResult,
  meta: ReadonlyArray<{ id: number; name: string; thumbnail_image_url: string }>,
): Map<number, { name: string; image: string }> {
  const byId = new Map(meta.map((m) => [m.id, m]))
  const tiles = new Map<number, { name: string; image: string }>()
  for (const match of result.matched) {
    const entry = byId.get(match.variantId)
    if (entry) {
      tiles.set(match.variantId, { name: entry.name, image: entry.thumbnail_image_url })
    }
  }
  return tiles
}

function clearMealimeReport() {
  mealimeReport.value = null
}

/** Dragging is the affordance; clicking on THIS page would run the
 *  bookmarklet against the wrong origin and dead-end, so say so instead. */
function onBookmarkletClick() {
  ui.showToast('Drag this button to your bookmarks bar, then click it on my.mealime.com', {
    duration: 6000,
  })
}

async function importMealimeFavourites(): Promise<void> {
  const text = mealimeInput.value
  const parsed = parseMealimePayload(text)
  if (!parsed.ok) {
    // Nothing applied; the paste stays in the box so it can be fixed.
    ui.showToast(`Couldn't import — ${parsed.error}`, { kind: 'error', duration: 6000 })
    return
  }
  let catalog
  try {
    catalog = await getCatalog()
  } catch {
    // The catalog failed to load — say so. getCatalog() memoizes the
    // rejection for this page load, so a reload (which has it back by
    // first paint anyway) is the recovery, not a retry here.
    ui.showToast("Couldn't import — the recipe catalog failed to load. Reload the page and try again.", {
      kind: 'error',
      duration: 6000,
    })
    return
  }
  // Mealime-catalog entries ONLY: a Mealime favourite must never star the
  // household's own recipes (ADR-0054, ids at or above USER_RECIPE_ID_BASE),
  // and a household recipe sharing a name must not make a Mealime name
  // match ambiguous.
  const result = matchMealimeFavourites(
    parsed.favourites,
    catalog.variantMeta.filter((m) => m.id < USER_RECIPE_ID_BASE),
  )
  const favourites = useFavouritesStore()
  // Override discipline (ADR-0058 amended): the override replaces the set
  // with the RESOLVED payload. A payload where NOTHING matched is a
  // match-layer failure, not a user opinion — the matching never guesses
  // (ADR-0058 §3), so it must never be allowed to tombstone the whole
  // set either. Favourites stay intact and the misses are reported.
  if (result.matched.length > 0) {
    const { added, removed } = favourites.importFavourites(result.matched.map((m) => m.variantId))
    mealimeInput.value = ''
    mealimeReport.value = { ...result, added, removed }
    // Success modal (ADR-0058 amendment): the applied import gets the
    // preview — including the honest zero, where the headline says the
    // favourites already match. All-miss never reaches this branch.
    mealimeModal.value = {
      ...result,
      added,
      removed,
      catalogById: resolveImportCatalog(result, catalog.variantMeta),
    }
  } else {
    mealimeReport.value = { ...result, added: 0, removed: 0 }
  }
}

/* ---------- Onboarding tour (ADR-0097) ---------- */

const router = useRouter()

/** Restart the tour: clears stamps + rewinds to welcome, and lands the tour
 *  on its home surface (/recipes — the search step lives there). Without the
 *  push the welcome card would open as a modal over Settings and its scrim
 *  would strand the user mid-tour on the wrong surface. */
function restartOnboarding(): void {
  onboarding.restart()
  if (router.currentRoute.value.path !== '/recipes') void router.push('/recipes')
  ui.showToast('Onboarding tour restarted — welcome back!')
}
</script>

<template>
  <section class="space-y-6 pb-4">
  <!-- Editorial head (ADR-0075 rule 1 / ADR-0077): eyebrow → H1 at the
       display step → the same one-line subtitle. The mobile render carries
       only the eyebrow + subtitle (its app header owns the title); this
       app's header is a wordmark, so the H1 stays. -->
  <header class="space-y-1 border-b border-border pb-4">
  <p class="flex items-center gap-1.5 text-label-md font-semibold text-brand-text">
  <SlidersHorizontal :size="15" aria-hidden="true" />
  <span class="text-[11px] font-semibold uppercase tracking-wider">Settings</span>
  </p>
  <h1 class="text-headline-lg-mobile sm:text-headline-lg">Settings</h1>
  <p class="max-w-md text-body-sm text-text-muted">
  How this device behaves — its identity, its household, its display and its data.
  </p>
  </header>

  <!-- ADR-0077: the render's 12-column CARD GRID, with EVERY existing
       section as a card in it — none dropped, none invented. Widths follow
       the render's arrangement: identity 5 / household 7, preferences 6 /
       restrictions 6, backup 6 / mealime 6, about 12. Owner refinement
       (2026-10-13): Timer alerts takes the FULL row (12) — kitchen
       identity and household room now sit ADJACENT (5+7), and the timer
       card fills the desktop space its old 6-wide slot left empty. -->
  <div class="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:gap-6">

  <!-- Units & servings (ADR-0047 + ADR-0037) — the render's Preferences
  card: how quantities, grocery lines and oven temperatures READ on this
  device, and the remembered count they start from, as two keylined rows.
  The catalog stays canonical; only the display converts, so nothing stored
  ever changes. `dual` — the default — is the catalog exactly as authored.
  The card-level hooks survive so any spec keeps resolving. -->
  <div :class="CARD" class="space-y-2.5 lg:col-span-6" data-test="unit-system-card">
  <div class="flex items-start justify-between gap-3">
  <div class="min-w-0">
  <h2 class="text-headline-sm">Units &amp; servings</h2>
  <p class="mt-0.5 text-body-sm text-text-muted">
  How amounts read on this device — and where they start.
  </p>
  </div>
  <span :class="TILE"><SlidersHorizontal :size="16" aria-hidden="true" /></span>
  </div>
  <div
  class="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-sunken px-3 py-2"
  data-test="unit-system-row"
  role="group"
  aria-label="Unit system"
  >
  <span class="flex min-w-0 items-center gap-2 text-sm font-medium">
  <Scale :size="16" aria-hidden="true" class="shrink-0 text-text-muted" />
  Measure in
  </span>
  <div class="flex shrink-0 items-center rounded-lg border border-border-strong">
  <button
  v-for="system in UNIT_SYSTEMS"
  :key="system"
  class="px-3 py-2 text-sm font-semibold"
  :class="
  ui.unitSystem === system
    ? 'rounded-lg bg-brand-tint text-brand-text'
    : 'text-text-muted'
  "
  :aria-pressed="ui.unitSystem === system"
  :aria-label="`${UNIT_SYSTEM_LABEL[system]} units`"
  :data-test="`unit-system-${system}`"
  @click="setUnitSystem(system)"
  >
  {{ UNIT_SYSTEM_LABEL[system] }}
  </button>
  </div>
  </div>
  <p class="text-body-sm text-text-muted" data-test="unit-system-note">
  {{ UNIT_SYSTEM_NOTE[ui.unitSystem] }}
  </p>
  <!-- Default servings (ADR-0037): the remembered starting count. Set it
  once here, or just change servings on any recipe and this follows. The
  render puts the stepper in the same Preferences card, so it lives here
  as the card's second row rather than a second card. -->
  <div class="space-y-2.5 border-t border-border pt-3" data-test="default-servings-card">
  <h3 class="text-body-sm font-semibold">Default servings</h3>
  <p class="text-body-sm text-text-muted">
  New recipes, generated plans and re-planned meals start at this number. Changing servings on a recipe or on a planned meal
  remembers it here for next time.
  </p>
  <div
  class="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-sunken px-3 py-2"
  data-test="default-servings-row"
  >
  <span class="flex min-w-0 items-center gap-2 text-sm font-medium">
  <Utensils :size="16" aria-hidden="true" class="shrink-0 text-text-muted" />
  Servings per recipe
  </span>
  <div class="flex shrink-0 items-center rounded-lg border border-border-strong">
  <button
  class="flex size-11 items-center justify-center"
  :disabled="!canFewerDefault"
  aria-label="Fewer default servings"
  data-test="default-servings-fewer"
  @click="bumpDefaultServings(-1)"
  >
  <Minus :size="16" aria-hidden="true" />
  </button>
  <span
  class="w-8 text-center font-mono-data text-sm font-semibold tabular-nums"
  aria-label="Default servings"
  data-test="default-servings-value"
  >{{ ui.defaultServings }}</span
  >
  <button
  class="flex size-11 items-center justify-center"
  :disabled="!canMoreDefault"
  aria-label="More default servings"
  data-test="default-servings-more"
  @click="bumpDefaultServings(1)"
  >
  <Plus :size="16" aria-hidden="true" />
  </button>
  </div>
  </div>
  <p class="text-body-sm text-text-muted" data-test="default-servings-note">
  Recipes already in your plan keep the servings they were added with.
  </p>
  </div>
  </div>

  <!-- Dietary restrictions (the restriction ADR): upstream's own verdicts.
  A restricted recipe is REMOVED from discovery (recipes, search,
  Auto-Plan) and every surviving recipe displays upstream's own substituted
  ingredients. Recipes already in the plan stay. Not synced to the
  household room (deliberately deferred). -->
  <div :class="CARD" class="space-y-2.5 lg:col-span-6" data-test="dietary-restrictions">
  <div class="flex items-start justify-between gap-3">
  <div class="min-w-0">
  <h2 class="text-headline-sm">Dietary restrictions</h2>
  <p class="mt-0.5 text-body-sm text-text-muted">What never shows up on the table.</p>
  </div>
  <span :class="TILE"><Salad :size="16" aria-hidden="true" /></span>
  </div>
  <p class="text-body-sm text-text-muted">
  Recipes containing these are hidden from Recipes, search and Auto-Plan, and ingredients are swapped to restriction-safe substitutes the way Mealime itself does it. Recipes already in your plan stay.
  </p>
  <div
  class="flex flex-wrap gap-2"
  role="group"
  aria-label="Dietary restrictions"
  data-test="restriction-chips"
  >
  <button
  v-for="restriction in RESTRICTIONS"
  :key="restriction.id"
  class="flex items-center gap-1.5 rounded-full border px-3 py-2 text-sm font-semibold"
  :class="
  isActiveRestriction(restriction.id)
    ? 'border-brand bg-brand-tint text-brand-text'
    : 'border-border bg-surface text-text-muted'
  "
  :aria-pressed="isActiveRestriction(restriction.id)"
  :aria-label="`${restriction.label} restriction`"
  :data-test="`restriction-chip-${restriction.slug}`"
  @click="toggleRestriction(restriction.id)"
  >
  <component
  :is="RESTRICTION_ICONS[restriction.slug]"
  :size="16"
  aria-hidden="true"
  />
  {{ restriction.label }}
  </button>
  </div>
  <p class="text-body-sm text-text-muted" data-test="dietary-restrictions-note">
  {{ restrictionNote }}
  </p>
  </div>

  <!-- ADR-0108: ONE household place to pick among several substitutes. The
  options follow the ACTIVE restrictions (OWNED rows only — the build script
  stamps each pairing with the slugs whose data produced it); the first
  option is the default and is never stored. Full-width card, rows in two
  columns from the Settings card grid's lg breakpoint. Uses the same chips'
  DESIGN tokens, including the dark-mode flip. -->
  <div
  v-if="substitutionRows.length > 0"
  :class="CARD"
  class="space-y-2.5 lg:col-span-12"
  data-test="substitutes-section"
  >
  <div class="flex items-start justify-between gap-3">
  <div class="min-w-0">
  <h2 class="text-headline-sm">Substitutes</h2>
  <p class="mt-0.5 text-body-sm text-text-muted">
  Choose what your household buys instead. Applies to recipes, cooking and the grocery list.
  </p>
  </div>
  <span :class="TILE"><Utensils :size="16" aria-hidden="true" /></span>
  </div>
  <div class="grid grid-cols-1 gap-x-6 gap-y-4 lg:grid-cols-2">
  <div
  v-for="row in substitutionRows"
  :key="row.key"
  class="space-y-1.5"
  :data-test="`substitute-row-${optionSlug(row.name)}`"
  >
  <p class="text-body-sm font-semibold text-text">{{ row.name }}</p>
  <div
  class="flex flex-wrap gap-2"
  role="group"
  :aria-label="`Substitutes for ${row.name}`"
  >
  <button
  v-for="option in row.options"
  :key="option.to"
  class="flex items-center gap-1.5 rounded-full border px-3 py-2 text-sm font-semibold"
  :class="
    isChosenSubstitute(row, option)
      ? 'border-brand bg-brand-tint text-brand-text'
      : 'border-border bg-surface text-text-muted'
  "
  :aria-pressed="isChosenSubstitute(row, option)"
  :aria-label="`Use ${option.to} instead of ${row.name}`"
  :data-test="`substitute-option-${optionSlug(row.name)}-${optionSlug(option.to)}`"
  @click="chooseSubstitute(row, option)"
  >
  {{ option.to }}
  </button>
  </div>
  </div>
  </div>
  <p class="text-body-sm text-text-muted">
  The first option is the default; selecting it clears your pick for everyone.
  </p>
  </div>

  <!-- Timer alerts (ADR-0081 timer-alert amendment): how a finished step
  timer gets the cook's attention. The polite live-region announcement is
  NOT governed here — it always runs (ADR-0020); these toggles add the
  audible + haptic channels on top. DELIBERATELY device-local, never
  room-synced (ADR-0037's defaultServings reasoning, recorded in the ADR
  so nobody "fixes" it into the room payload): sound and vibration are
  per-device capabilities, and one household member must not configure
  another phone's alerts. Both default ON — the owner's ruling. -->
  <div :class="CARD" class="space-y-2.5 lg:col-span-12" data-test="timer-alerts-card">
  <div class="flex items-start justify-between gap-3">
  <div class="min-w-0">
  <h2 class="text-headline-sm">Timer alerts</h2>
  <p class="mt-0.5 text-body-sm text-text-muted">
  How a finished step timer gets your attention on THIS device.
  </p>
  <p class="text-body-sm text-text-muted" data-test="timer-alert-visual-note">
  The alarm banner and timer chip also shake — the visual alert is always on and cannot be turned off.
  </p>
  </div>
  <span :class="TILE"><Vibrate :size="16" aria-hidden="true" /></span>
  </div>
  <div class="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2.5">
  <label class="flex min-w-0 flex-1 items-start gap-2.5 text-body-sm">
  <input
  v-model="ui.timerAlertSound"
  type="checkbox"
  class="check-box mt-0.5"
  aria-label="Play a chime when a step timer finishes"
  data-test="timer-alert-sound"
  />
  <span>
  <strong>Sound</strong> — a short two-tone chime when a timer reaches zero.
  <span class="block">
  The chime is generated by the browser when you press Start timer; if the browser cannot play audio it stays silent (the countdown still announces).
  </span>
  </span>
  </label>
  <Volume2 :size="16" aria-hidden="true" class="mt-1 shrink-0 text-text-muted" />
  </div>
  <div class="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2.5">
  <label class="flex min-w-0 flex-1 items-start gap-2.5 text-body-sm">
  <input
  v-model="ui.timerAlertVibrate"
  type="checkbox"
  class="check-box mt-0.5"
  aria-label="Vibrate when a step timer finishes"
  data-test="timer-alert-vibrate"
  :disabled="!canVibrate"
  />
  <span>
  <strong>Vibration</strong> — a buzz pattern when a timer reaches zero, where the device supports it.
  <span class="block">
  Desktops without a vibration motor simply skip it. These settings stay on this device — they are never synced to the household room.
  </span>
  <span
  v-if="!canVibrate"
  class="block text-body-sm text-text-muted"
  data-test="timer-alert-vibrate-unsupported"
  >This browser cannot vibrate — the buzz pattern is skipped (the chime still sounds).</span>
  </span>
  </label>
  </div>
  </div>

  <!-- Kitchen identity (ADR-0063, on its own card per ADR-0077 — the
  render's col-span-5 card): THIS device's face in the room. The avatar
  preview hashes the same display name the room sees, and the rename
  clamps exactly like the relay (one shared sanitizer on the store
  action) then pushes a `profile` frame while connected. Editing never
  touches the id. The input is the ONE field class (ADR-0065). The
  render's device-id footer is OMITTED: the UUIDv7 is an internal id,
  not a user-facing string (ADR-0077). -->
  <div :class="CARD" class="space-y-2.5 lg:col-span-5" data-test="identity-card">
  <div class="flex items-start justify-between gap-3">
  <div class="min-w-0">
  <h2 class="text-headline-sm">Kitchen identity</h2>
  <p class="mt-0.5 text-body-sm text-text-muted">How the others see this device.</p>
  </div>
  <span :class="TILE"><User :size="16" aria-hidden="true" /></span>
  </div>
  <div class="flex items-center gap-3 rounded-lg border border-border bg-surface-sunken p-3">
  <PersonAvatar :name="identity.displayName" data-test="identity-avatar" />
  <label class="min-w-0 flex-1 text-body-sm">
  <span class="mb-1 block font-medium">Your name</span>
  <input
  v-model="nameInput"
  type="text"
  inputmode="text"
  :maxlength="40"
  :placeholder="identity.displayName"
  aria-label="Your display name in the household room"
  data-test="identity-name-input"
  class="field w-full bg-surface px-3"
  @input="onNameInput"
  @blur="onNameBlur"
  @keydown.enter="($event.target as HTMLInputElement).blur()"
  />
  </label>
  </div>
  <p class="text-body-sm text-text-muted">Shown to the others in your room. Changes update everyone live.</p>
  </div>

  <!-- Household room: set a room code once and this device re-joins it
  on every launch, so the other phone needs no share link. The room
  itself is unchanged (ephemeral relay, LWW state, ADR-0006/0011) —
  this is only a persisted default join target (ADR-0019). The render's
  col-span-7 card: status, join, sharing, leave. -->
  <div :class="CARD" class="space-y-2.5 lg:col-span-7" data-test="household-card">
  <div class="flex items-start justify-between gap-3">
  <div class="min-w-0">
  <h2 class="text-headline-sm">Household room</h2>
  <p class="mt-0.5 text-body-sm text-text-muted">
  Sync your plan, grocery checks, extras and recipe filters with the other phone. Join once — this device re-joins the room automatically every time the app opens.
  </p>
  </div>
  <span :class="TILE"><Users :size="16" aria-hidden="true" /></span>
  </div>
  <!-- Status is shown only while CONNECTED (ADR-0049): "active" while the
       socket is down would be a claim the relay has not made. The headcount
       is the relay's number, and `null` (not told yet) is worded as
       absence rather than as one person. -->
  <p
  v-if="householdConnected"
  class="text-body-sm font-semibold text-text"
  data-test="household-room-status"
  >
  Household sync active — <span class="font-mono-data">{{ householdCode }}</span><template v-if="room.peers"> · <span class="font-mono-data tabular-nums">{{ room.peers }}</span> in room</template>
  </p>
  <!-- Always rendered, never behind a saved-room condition: the note
  on the History tab points here, and a member in a Plan-tab
  room (or with no household code yet) must still be able to
  opt out. The control only means anything once a room exists,
  which the surrounding card says out loud. -->
  <!-- ADR-0032's toggle in its keylined row (ADR-0068 level 1): the
       checklist box takes the shared 20px `.check-box` language — the
       tick is the theme-flipped tomato. -->
  <div
  class="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2.5"
  data-test="history-sharing-row"
  >
  <label class="flex min-w-0 flex-1 items-start gap-2.5 text-body-sm">
  <input
  v-model="ui.shareCookedHistory"
  type="checkbox"
  class="check-box mt-0.5"
  aria-label="Share cooked history with the household room"
  data-test="share-cooked-history"
  />
  <span>
  Sync <strong>cooked history</strong> with the household.
  <span class="block">
  On by default — everyone in the room shares one cooking log, and histories merge rather than replace.
  Turn this off to stop sharing new cooks: this device will no longer send its history to the room, and future snapshots won't include it. Cooks shared earlier stay in the room — sharing only controls what goes out from here.
  </span>
  </span>
  </label>
  </div>
  <div class="flex gap-2">
  <input
  v-model="roomInput"
  type="text"
  inputmode="text"
  maxlength="40"
  placeholder="amber-falcon-lantern"
  aria-label="Household room code"
  data-test="household-room-input"
  @input="onRoomInput"
  @blur="onRoomBlur"
  class="field min-w-0 flex-1 px-3"
  />
  <button
  class="h-11 rounded-xl bg-brand px-4 text-sm font-semibold text-on-brand transition-[background-color,transform] hover:bg-brand-strong active:scale-[0.98] active:bg-brand-strong disabled:opacity-50"
  data-test="household-room-join"
  aria-label="Save this household room code and join it now"
  :disabled="!canJoinRoom"
  @click="joinHouseholdRoom"
  >
  Join now
  </button>
  </div>
  <div class="flex flex-wrap gap-2">
  <!-- Outlined secondaries on raised paper (ADR-0068): the card's ONE
       filled tomato is `Join now` — `New code` rolls AND joins, so it is
       a secondary path to the same action, never a second tomato. -->
  <button
  class="h-11 rounded-lg border border-border-strong bg-surface-raised px-3 text-xs font-semibold text-text active:bg-surface-sunken disabled:opacity-50"
  data-test="share-room"
  :disabled="!shareableCodeText"
  :aria-label="`Share the join link for household room ${shareableCodeText}`"
  @click="shareRoomLink()"
  >
  <Link :size="14" aria-hidden="true" class="mr-1 inline" />
  Share room link
  </button>
  <button
  class="h-11 rounded-lg border border-border-strong bg-surface-raised px-3 text-xs font-semibold text-text active:bg-surface-sunken"
  data-test="household-room-new"
  aria-label="Generate a new three-word room code and join it"
  @click="newRoomCodeAndJoin"
  >
  <Dices :size="14" aria-hidden="true" class="mr-1 inline" />
  New code
  </button>
  <!-- Destructive: the DANGER OUTLINE (DESIGN.md Selection and actions);
       the confirm arrives as the shared non-blocking toast actions, not
       a native confirm() — same workflow the grocery clear uses. -->
  <button
  v-if="householdCode || room.inRoom"
  class="h-11 rounded-lg border border-danger bg-surface-raised px-3 text-xs font-semibold text-danger active:bg-surface-sunken"
  data-test="household-room-clear"
  aria-label="Leave the household room and stop joining it on future launches"
  @click="confirmLeaveHousehold()"
  >
  Leave
  </button>
  </div>
  </div>

  <!-- Household notifications (ADR-0102): the adopted render's dedicated
  card, directly after the Household Room card (Stitch Variant 1 — the
  integrated Variant 2 row was explored, not adopted). ONE row: the
  device-local push toggle. DELIBERATELY device-local, never room-synced
  (browser permission is per-device; one shared switch would lie about
  half the household). ON by default — the owner's ruling, matching the
  timer-alert toggles. The toggle is subscription INTENT: the actual
  subscription is the composable's, driven by real browser permission.
  A plain-HTTP origin has no push APIs at all — the note says so and the
  stored preference is kept, never an error. -->
  <div :class="CARD" class="space-y-2.5 lg:col-span-12" data-test="notif-card">
  <div class="flex items-start justify-between gap-3">
  <div class="min-w-0">
  <h2 class="text-headline-sm">Household notifications</h2>
  <p class="mt-0.5 text-body-sm text-text-muted">
  Stay updated on shared meal planning and grocery activity.
  </p>
  </div>
  <span :class="TILE"><Bell :size="16" aria-hidden="true" /></span>
  </div>
  <div class="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2.5" data-test="notif-row">
  <label class="flex min-w-0 flex-1 items-start gap-2.5 text-body-sm">
  <input
  type="checkbox"
  class="check-box mt-0.5"
  :checked="ui.notificationSettings.enabled"
  aria-label="Notify the household when a plan starts or the grocery finishes"
  data-test="notif-toggle"
  @change="setNotificationEnabled(($event.target as HTMLInputElement).checked)"
  />
  <span>
  <strong>Notify the household</strong> — get a push notification when someone starts a plan or finishes shopping.
  <span class="block">
  Sent through your household room to every member's device, including people not on the page. The browser asks for permission the first time; declining keeps this switch on without subscribing. These settings stay on this device — they are never synced to the room.
  </span>
  <span
  v-if="!canNotify"
  class="block text-body-sm text-text-muted"
  data-test="notif-unsupported"
  >This browser cannot receive push notifications — they need a secure origin (HTTPS or localhost). Your choice is kept for a browser that can.</span>
  </span>
  </label>
  <Bell :size="16" aria-hidden="true" class="mt-1 shrink-0 text-text-muted" />
  </div>
  </div>

  <!-- Getting started (ADR-0097): the onboarding tour. Device-local — the
  tour is personal state (stamps, dismissal), never household-synced. Shows the
  current stamp state and a restart affordance; dismissal is permanent until
  restarted. Placed full-width so the passport strip has room. -->
  <div :class="CARD" class="space-y-2.5 lg:col-span-12" data-test="onboarding-card">
  <div class="flex items-start justify-between gap-3">
  <div class="min-w-0">
  <h2 class="text-headline-sm">Getting started</h2>
  <p class="mt-0.5 text-body-sm text-text-muted">
    The guided tour of search, planning, and groceries. It's dismissible and
    restartable — your stamps are saved.
  </p>
  </div>
  <span :class="TILE"><Flame :size="16" aria-hidden="true" /></span>
  </div>

  <!-- Stamp passport strip — wraps on narrow phones (qodo #8): five
  labeled badges exceed a 360px viewport's card width in one row. -->
  <div class="flex flex-wrap items-center justify-start gap-x-4 gap-y-2 pt-1">
  <div
  v-for="(_, i) in ONBOARDING_STEPS"
  :key="i"
  class="flex flex-col items-center gap-0.5"
  >
  <span
  class="flex size-8 items-center justify-center rounded-full border text-[10px] font-mono font-bold"
  :class="
  onboarding.completedSteps.includes(i)
    ? 'border-saffron bg-brand text-on-brand'
    : 'border-border bg-surface text-text-muted'
  "
  :aria-label="onboarding.completedSteps.includes(i) ? `Step ${i + 1} complete` : `Step ${i + 1} not started`"
  >
  <Check v-if="onboarding.completedSteps.includes(i)" :size="12" aria-hidden="true" />
  <span v-else>{{ i + 1 }}</span>
  </span>
  <span class="text-[10px] font-mono text-text-muted">
  {{ STAMP_LABELS[ONBOARDING_STEPS[i].stamp!] }}
  </span>
  </div>
  </div>

  <!-- Status + action -->
  <div class="flex items-center justify-between pt-2">
  <p class="text-body-sm" :class="onboarding.dismissedForever ? 'text-danger' : 'text-success'">
  <template v-if="onboarding.dismissedForever">
  Tour dismissed — stamps are kept, restart to resume.
  </template>
  <template v-else-if="onboarding.isComplete">
  All stamps earned!
  </template>
  <template v-else>
  {{ 5 - onboarding.rewards.length }} stamp{{ 5 - onboarding.rewards.length === 1 ? '' : 's' }} left to earn.
  </template>
  </p>
  <button
  class="h-9 rounded-lg border border-border-strong bg-surface-raised px-3 text-xs font-semibold text-text active:bg-surface-sunken"
  data-test="onboarding-restart"
  @click="restartOnboarding"
  >
  {{ onboarding.dismissedForever ? 'Restart tour' : onboarding.isComplete ? 'Replay tour' : 'Restart tour' }}
  </button>
  </div>
  </div>

  <!-- Backup & restore: ALWAYS rendered (restoring a backup is precisely
  what a fresh device needs, and this view is reachable on one). The
  render's "What's included" list is the REAL registry — the same
  STORE_SLICES labels the export zips and the import confirm lists, so it
  can never drift from what a backup actually carries (ADR-0077). -->
  <div :class="CARD" class="space-y-2.5 lg:col-span-6">
  <div class="flex items-start justify-between gap-3">
  <div class="min-w-0">
  <h2 class="text-headline-sm">Backup &amp; restore</h2>
  <p class="mt-0.5 text-body-sm text-text-muted">
  Save everything to a file — or restore one. Works fully offline.
  </p>
  </div>
  <span :class="TILE"><Database :size="16" aria-hidden="true" /></span>
  </div>
  <div class="flex gap-2">
  <button
  class="flex h-11 flex-1 items-center justify-center rounded-xl bg-brand px-4 text-sm font-semibold text-on-brand transition-[background-color,transform] hover:bg-brand-strong active:scale-[0.98] active:bg-brand-strong"
  data-test="export-settings"
  aria-label="Download backup file"
  @click="downloadBackup"
  >
  <Download :size="16" aria-hidden="true" class="mr-1 inline" />
  Export backup
  </button>
  <button
  class="flex h-11 flex-1 items-center justify-center rounded-xl border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-text active:bg-surface-sunken"
  data-test="import-settings"
  aria-label="Choose a backup file to restore"
  @click="backupInput?.click()"
  >
  <Upload :size="16" aria-hidden="true" class="mr-1 inline" />
  Import backup
  </button>
  </div>
  <input
  ref="backupInput"
  type="file"
  accept="application/zip,.zip"
  class="hidden"
  aria-label="Backup file picker"
  data-test="import-settings-input"
  @change="onBackupInputChange"
  />
  <!-- What's included (ADR-0077): the REAL registry, not a hand-typed
  list — the same STORE_SLICES the export zips and the import confirm
  reads, so this can never promise a file the backup does not carry. -->
  <div class="rounded-lg border border-border bg-surface p-3">
  <p class="mb-2 font-mono-data text-[11px] font-semibold uppercase tracking-wider text-text-muted">
  What's included
  </p>
  <ul class="space-y-1.5 text-body-sm text-text">
  <li v-for="slice in STORE_SLICES" :key="slice.file" class="flex items-start gap-1.5">
  <CheckCircle2 :size="14" aria-hidden="true" class="mt-0.5 shrink-0 text-success" />
  <span class="min-w-0">{{ slice.label }}</span>
  </li>
  </ul>
  </div>
  </div>

  <!-- Import from Mealime (ADR-0058): a one-shot migration before
  Mealime shuts down (2026-10-21). The bookmarklet link is dragged to the
  user's bookmarks bar and clicked on my.mealime.com, where it copies the
  favourites payload to the clipboard; the paste box here is the only
  ingress — this app never contacts mealime.com. -->
  <div :class="CARD" class="space-y-2.5 lg:col-span-6" data-test="mealime-import-section">
  <div class="flex items-start justify-between gap-3">
  <div class="min-w-0">
  <h2 class="text-headline-sm">Import from Mealime</h2>
  <p class="mt-0.5 text-body-sm font-semibold" data-test="mealime-import-notice">
  Mealime closes on 21 October 2026 — import your favourites before then. They sync to your
  household like any favourites you star here.
  </p>
  </div>
  <span :class="TILE"><ClipboardPaste :size="16" aria-hidden="true" /></span>
  </div>
  <ol class="list-decimal space-y-1 pl-4 text-body-sm text-text-muted" aria-label="How to import your Mealime favourites">
  <li>
  Show your browser's bookmarks bar
  <span class="opacity-80">(Ctrl + Shift + B, or Command + Shift + B on Mac)</span>.
  </li>
  <li>
  Drag this button to the bookmarks bar:
  <a
  :href="bookmarkletHref"
  class="mt-1 inline-flex items-center gap-1 rounded-lg border border-border bg-surface-raised px-3 py-2 text-xs font-semibold text-brand-text"
  data-test="mealime-bookmarklet-link"
  aria-label="Flambette: copy my favourites — drag this to your bookmarks bar, then click it on my.mealime.com"
  @click.prevent="onBookmarkletClick"
  >Flambette: copy my favourites</a>
  </li>
  <li>
  Log in at
  <a
  href="https://my.mealime.com"
  target="_blank"
  rel="noopener noreferrer"
  class="font-medium underline underline-offset-2"
  aria-label="Open my.mealime.com in a new tab to log in"
  data-test="mealime-login-link"
  >my.mealime.com</a>.
  </li>
  <li>
  On the Mealime site, click the bookmark — it copies your favourites. Come back here and paste:
  </li>
  </ol>
  <textarea
  v-model="mealimeInput"
  class="field w-full px-3 py-2 text-xs"
  placeholder='Paste here — the text the bookmark copied (starts with {"source":…}).'
  aria-label="Paste your copied Mealime favourites here"
  data-test="mealime-import-input"
  @input="clearMealimeReport"
  ></textarea>
  <button
  class="h-11 w-full rounded-xl bg-brand px-4 text-sm font-semibold text-on-brand transition-[background-color,transform] hover:bg-brand-strong active:scale-[0.98] active:bg-brand-strong"
  data-test="mealime-import-button"
  aria-label="Import the pasted Mealime favourites"
  @click="importMealimeFavourites"
  >
  Import favourites
  </button>
  <!-- The wording lives in `mealimeReportLines` — the success modal
  (ADR-0058 amendment) repeats it, so both surfaces render ONE source. -->
  <p
  v-if="mealimeReport"
  class="text-xs"
  data-test="mealime-import-report"
  aria-live="polite"
  >
  <template v-for="(line, i) in mealimeReportLines(mealimeReport)" :key="i">
  {{ line }}<br v-if="i < mealimeReportLines(mealimeReport).length - 1" />
  </template>
  </p>
  </div>

  <p class="px-1 text-body-sm text-text-muted lg:col-span-12">
  Everything lives on this device — the app never talks to a server about your data, so a backup file is the
  only way to move it.
  </p>

  <!-- About (ADR-0078 + ADR-0096): the build's version (ADR-0039), the
       offline-first guarantee, the changelog trigger and the repo link.
       The version chip is a LABEL; the changelog is opened from the
       header's version button AND this card's info tile (both set the
       same ui-store slot), and the hero is always reachable from here via
       the quiet "What is Flambette?" link. -->
  <div :class="CARD" class="space-y-2.5 lg:col-span-12" data-test="about-card">
  <div class="flex items-start justify-between gap-3">
  <div class="flex flex-wrap items-center gap-2">
  <h2 class="text-headline-sm">About Flambette</h2>
  <span
  class="rounded-full border border-border bg-surface px-2 py-0.5 font-mono-data text-xs font-semibold text-text"
  data-test="about-version"
  >{{ appVersion }}</span>
  </div>
  <!-- The info tile and the GitHub tile keep the card's quiet outlined
       styling (DESIGN.md): no filled button here, the welcome link below
       is the only brand-filled affordance in this card. -->
  <div class="flex items-center gap-1.5">
  <button
  type="button"
  data-test="about-changelog"
  :class="TILE"
  aria-label="Open the changelog"
  @click="ui.changelogOpen = true"
  ><Info :size="16" aria-hidden="true" /></button>
  <a
  href="https://github.com/Belphemur/flambette"
  target="_blank"
  rel="noreferrer"
  data-test="about-github"
  :class="TILE"
  aria-label="Flambette on GitHub"
  ><ExternalLink :size="16" aria-hidden="true" /></a>
  </div>
  </div>
  <p class="text-body-sm text-text-muted">
  100% offline-first — the whole catalog, its photos and this device's settings stay on this
  device and never reach a server. Household sync is the one exception you choose: joining a room
  shares your plan, grocery list and preferences through the room relay so the other devices see
  them. Tap the version button in the header or the info tile here to open the changelog; the repo link opens
  the project on GitHub in a new tab.
  </p>
  <!-- ADR-0096: the hero has an always-accessible URL (`/welcome`) even
       though it is retired from `/`; this quiet brand link is the one
       brand-filled affordance in the card (ADR-0072 one-filled-intent). -->
  <RouterLink
  to="/welcome"
  data-test="about-welcome"
  class="inline-flex self-start text-sm font-medium text-brand hover:text-brand-strong"
  >What is Flambette?</RouterLink>
  <button
  type="button"
  data-test="settings-about-restart-tour"
  class="text-sm text-brand hover:underline"
  @click="restartOnboarding"
  >Restart tour</button>
  </div>
  </div>

  <!-- Import-backup confirm dialog -->
  <div
  v-if="backupConfirmOpen"
  class="fixed inset-0 z-50 flex items-center justify-center modal-scrim p-4"
  @click.self="cancelBackupImport"
  >
  <!-- ADR-0068: a settings section is a level-1 card — paper fill,
       1px keyline, 12px radius, NO shadow. -->
  <div
  class="w-full max-w-md space-y-3 rounded-xl bg-surface-raised p-4 ring-1 ring-border"
  role="dialog"
  aria-label="Confirm backup restore"
  >
  <h3 class="text-headline-sm">Restore this backup?</h3>
  <p class="text-body-sm text-text-muted">
  This overwrites your current plan, checked items, cooked history, favourites, custom ingredients and settings with the backup’s contents. Recipe ratings are merged instead — a rating you set after the backup was taken is kept.
  </p>
  <p class="truncate text-body-sm">
  {{ pendingBackup?.name }}
  </p>
  <div class="flex gap-2">
  <button
  class="h-11 flex-1 rounded-xl border border-border-strong bg-surface-raised text-sm font-semibold text-text active:bg-surface-sunken"
  data-test="import-settings-cancel"
  aria-label="Cancel restore"
  @click="cancelBackupImport"
  >
  Cancel
  </button>
  <button
  class="h-11 flex-1 rounded-xl bg-brand text-sm font-semibold text-on-brand transition-[background-color,transform] hover:bg-brand-strong active:scale-[0.98] active:bg-brand-strong"
  data-test="import-settings-confirm"
  aria-label="Restore backup"
  @click="confirmBackupImport"
  >
  Restore
  </button>
  </div>
  </div>
  </div>

  <!-- Import-from-Mealime SUCCESS modal (ADR-0058 amendment): the
  applied import gets the preview. v-if-gated MOUNT, so one mount == one
  open and the focus restore runs on unmount (NutritionModal's pattern). -->
  <MealimeImportModal
  v-if="mealimeModal"
  :result="mealimeModal"
  :catalog-by-id="mealimeModal.catalogById"
  @close="mealimeModal = null"
  />
  </section>
</template>
