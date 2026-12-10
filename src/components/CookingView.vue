<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  Check,
  ChevronDown,
  Clock,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  List,
  PartyPopper,
  Pause,
  Play,
  Plus,
  X,
} from '@lucide/vue'
import { catalog, getRecipe } from '../lib/catalog'
import { eventsDocView, restrictedDocView } from '../lib/restrictions'
import { useRestrictions } from '../composables/useRestrictions'
import { checklistChipsForLines } from '../lib/measuredAmounts'
import { takeUsedIngredientHandoff, usedIngredientKey } from '../lib/usedIngredients'
import { scaleSteps, type ScaledStep } from '../lib/recipe'
import { localizeSteps } from '../lib/units'
import {
  MAX_TIMER_SECONDS,
  MAX_TIMER_LABEL,
  TIMER_PRESETS_MIN,
  announceCountdown,
  formatCountdown,
  isCounting,
  remainingSeconds,
  type CookTimer,
} from '../lib/stepTimer'
import CookTimerChip from './CookTimerChip.vue'
import TimerChipAlarmOverlay from './TimerChipAlarmOverlay.vue'
import PostCookPrompt from './PostCookPrompt.vue'
import { hintForStep, suggestionFromHint, type TimerSuggestion } from '../lib/timerSuggest'
import { timerPanelSummary, timerPanelVisibility } from '../lib/timerPanel'
import { confirmModal } from '../composables/useConfirm'
import { useTimerHints } from '../composables/useTimerHints'
import {
  alarmingTimers,
  ensureTimerAlertPolling,
  unlockTimerAlertAudio,
} from '../lib/timerAlertHost'
import type { RecipeDoc } from '../lib/types'
import { usePlanStore, type CookedEntry, type PlanEntry, type PlanIdentity } from '../stores/plan'
import type { ClearedIngredient } from '../stores/grocery'
import { planServingsFor } from '../composables/usePlanServings'
import { useUiStore } from '../stores/ui'
import { useSubstitutionChoicesStore } from '../stores/substitutionChoices'

const plan = usePlanStore()
const ui = useUiStore()
const router = useRouter()

/** Recipe variant id, passed as a route prop from /cooking/:id. */
const props = defineProps<{ id: number }>()

const loadedDoc = ref<RecipeDoc | null>(null)
// The restricted doc view (the restriction ADR): upstream's own substituted
// line items and step prose display when a dietary restriction is active.
// Display only — keys never come from this view.
const restrictionPrefs = useRestrictions()
const substitutionChoices = useSubstitutionChoicesStore()
const doc = computed<RecipeDoc | null>(() => {
  const base = loadedDoc.value
  if (!base) return null
  // Same precedence as the detail sheet (the two surfaces must read ONE
  // view): the per-recipe events map wins when upstream has an exact
  // rework, the dictionary view is the fallback.
  return (
    eventsDocView(base, restrictionPrefs.index.value, restrictionPrefs.activeIds.value) ??
    restrictedDocView(
      base,
      restrictionPrefs.index.value,
      substitutionChoices.map,
      restrictionPrefs.activeIds.value,
    )
  )
})

const meta = computed(() => catalog.value?.byId.get(props.id) ?? null)

/**
 * Servings source: the plan entry's servings when the recipe is planned,
 * otherwise the remembered default (ADR-0037). No stepper here — change
 * servings from the detail sheet.
 *
 * There is deliberately NO `meta.serving_count` fallback in this computed.
 * The default starts at 6, the authored count of every catalog recipe, so
 * the two coincide on a fresh install — but naming the recipe value here
 * would be a second, silently-divergent source for the same arithmetic, and
 * the detail sheet that owns the stepper already resolves plan-entry →
 * default. `RecipeDetail` uses the same two-source order, which is what
 * keeps the number on screen and the number being cooked identical.
 *
 * Frozen at the first successful resolution (ADR-0034). It USED to be a
 * live computed over the plan, which quietly corrupted the cook: marking
 * "as cooked" mid-recipe drops the meal from the plan, the computed fell
 * back to the base `serving_count`, and every remaining step silently
 * RESCALED under the user mid-cook (a 4-serving cook became 6). The
 * session's servings are decided when it opens, like everything else about
 * it, and a mark cannot change the arithmetic of a recipe in progress.
 */
let frozenServings: number | null = null
const servings = computed(() => {
  const id = meta.value?.id
  if (id === undefined) return 1
  if (frozenServings === null) {
    // ADR-0037's chain (plan entry ?? remembered default), ONE helper.
    frozenServings = planServingsFor(id)
  }
  return frozenServings
})

const factor = computed(() => (doc.value ? servings.value / doc.value.serving_count : 1))
/**
 * Steps for display: scaled, then localized for the device's unit system
 * (ADR-0047). The SAME `localizeSteps` helper the recipe sheet uses, so a
 * step cannot read `220°C` in the sheet and `425°F` in the cook. The
 * session's servings stay frozen; only the display transform follows the
 * setting.
 */
const steps = computed<ScaledStep[]>(() =>
  doc.value ? localizeSteps(scaleSteps(doc.value, factor.value), ui.unitSystem) : [],
)

/* ---------- Step views: single steps + "Meanwhile" pairs (ADR-0010) ----------
 *
 * A step whose text opens with "Meanwhile" runs concurrently with the
 * PREVIOUS step, so it is rendered together with it as one view. Views
 * are keyed by their leader (the non-concurrent step); navigation moves
 * whole views, so a pair advances the cursor by two raw steps.
 */
interface StepView {
  leader: number
  partner: number | null
}

const views = computed<StepView[]>(() => {
  const list: StepView[] = []
  for (let i = 0; i < steps.value.length; i++) {
  const prev = list[list.length - 1]
  if (steps.value[i].concurrent && prev && prev.partner === null) prev.partner = i
  else list.push({ leader: i, partner: null })
  }
  return list
})

const stepIndex = computed(() => (meta.value ? ui.cookingStep(meta.value.id) : 0))
const total = computed(() => steps.value.length)

/** The view showing the stored step; a stored partner index coerces to its pair. */
const currentView = computed<StepView | null>(() => {
  const list = views.value
  if (!list.length) return null
  const raw = Math.min(Math.max(stepIndex.value, 0), total.value - 1)
  return list.find((v) => raw >= v.leader && raw <= (v.partner ?? v.leader)) ?? list[0]
})
const viewIndex = computed(() => (currentView.value ? views.value.indexOf(currentView.value) : -1))
const isFirst = computed(() => viewIndex.value <= 0)
const isLast = computed(() => viewIndex.value >= views.value.length - 1)

/** One or two steps currently on screen (leader first, then the partner). */
const visibleSteps = computed(() => {
  const v = currentView.value
  if (!v) return []
  const out = [{ step: steps.value[v.leader], stepIndex: v.leader, partner: false }]
  if (v.partner !== null) {
    out.push({ step: steps.value[v.partner], stepIndex: v.partner, partner: true })
  }
  return out
})

/** "Step 3 / 12", or "Steps 3–4 / 12" for a Meanwhile pair. */
const counterLabel = computed(() => {
  const v = currentView.value
  if (!v) return ''
  return v.partner !== null
  ? `Steps ${v.leader + 1}–${v.partner + 1} / ${total.value}`
  : `Step ${v.leader + 1} / ${total.value}`
})

function next() {
  if (meta.value && viewIndex.value < views.value.length - 1) {
  ui.setCookingStep(meta.value.id, views.value[viewIndex.value + 1].leader)
  }
}
function prev() {
  if (meta.value && viewIndex.value > 0) {
  ui.setCookingStep(meta.value.id, views.value[viewIndex.value - 1].leader)
  }
}
function close() {
  if (window.history.state?.back) router.back()
  else void router.replace('/plan')
}

/* ---------- Checkable detail lines under the step text (ADR-0081/0103) ----------
 *
 * ADR-0103 owner ruling 2026-11-26: the checkbox target is the STEP DETAIL
 * LINE — the prose rows under the step text, not a separate card. Every
 * detail line that matches >=1 `line_item` becomes a real full-row
 * checkbox (precise prose included); the amount always comes from the
 * line item, never invented. Unmatched lines stay plain prose. One view
 * can be a Meanwhile pair (ADR-0010), so rows are grouped per step.
 */
const visibleDetails = computed(() =>
  visibleSteps.value.map((vs) => {
  const chips = doc.value
    ? checklistChipsForLines(
        doc.value,
        vs.step.details,
        factor.value,
        ui.unitSystem,
        loadedDoc.value ?? undefined,
      )
    : []
  const details = vs.step.details.map((text, lineIndex) => ({
    text,
    // ADR-0103: the ABSOLUTE step index, so a Meanwhile pair's partner
    // carries the same key here as its own step on detail.
    rows: chips
      .filter((chip) => chip.lineIndex === lineIndex)
      .map((chip) => ({ key: usedIngredientKey(vs.stepIndex, chip), chip })),
  }))
  return { details, matchedCount: details.reduce((n, d) => n + d.rows.length, 0) }
  }),
)

/** Rows of one detail line in the current view (same group as the prose). */
function rowsFor(view: number, line: number) {
  return visibleDetails.value[view]?.details[line]?.rows ?? []
}
function matchedCount(view: number): number {
  return visibleDetails.value[view]?.matchedCount ?? 0
}

/**
 * ADR-0103 owner ruling 2026-11-26 (final): the cooking used-set is a
 * DEVICE-LOCAL session in the ui store's persisted slice, keyed by recipe
 * id and stamped at session start. It survives step navigation AND a
 * reload mid-cook, expires at read time after 24h, and is cleared by the
 * ONE recordCook() path. Only the handoff from the detail sheet stays
 * module memory and is consumed once when the session opens.
 */
function openSession(id: number): void {
  ui.startCookingUsedSession(id, takeUsedIngredientHandoff(id))
}
// The shell keys CookingView by the cooking route id, so a new id normally
// remounts. The watch is the local guard for an in-place id change.
watch(() => props.id, openSession, { immediate: true })

function isChecked(key: string): boolean {
  return ui.cookingUsedKeys(props.id).includes(key)
}

function toggleChecked(key: string): void {
  ui.toggleCookingUsedKey(props.id, key)
}

/* ---------- Global timer strip (ADR-0041) ----------
 *
 * ONE strip docked above the footer and visible from EVERY step view, with
 * one chip per armed timer: a cook juggling an oven and a pot of rice
 * needs both countdowns live at once, and needs them reachable without
 * walking back to the step that started them. This reverses ADR-0038's
 * per-step placement — the countdown ENGINE never changed, only where its
 * controls live and how many can run at once.
 *
 * State lives in the ui store keyed by TIMER ID, so it survives a reload
 * honestly: a running timer keeps counting from `startedAt`, it is never
 * re-armed. No toast is fired by the countdown — the wake lock already
 * keeps the screen on and the polite live region announces minute ticks
 * only.
 */

const viewKey = computed(() => currentView.value?.leader ?? 0)

/** Ticking clock (500 ms keeps the countdown honest without work). */
const now = ref(Date.now())
let tickHandle: ReturnType<typeof setInterval> | undefined

/** Every armed timer of THIS recipe, oldest first. */
const timers = computed<CookTimer[]>(() => (meta.value ? ui.timers(meta.value.id) : []))

/** Per-chip derived seconds — never the persisted `running` flag alone. */
function remainingOf(t: CookTimer): number {
  return remainingSeconds(t, now.value)
}

/** Slim progress-bar width for a card timer row: the FRACTION still
 * remaining over the duration the timer was ARMED with (`total`, not the
 * mutable segment base `remaining` — pause/start overwrite that). Derived
 * through the same honest countdown arithmetic as the number beside it. */
function timerProgress(t: CookTimer): string {
  const total = t.total || t.remaining
  if (!Number.isFinite(total) || total <= 0) return '0%'
  const pct = Math.min(100, Math.max(0, (remainingOf(t) / total) * 100))
  return `${pct.toFixed(1)}%`
}

/**
 * Derived, not trusted from the persisted `running` flag (qodo
 * 4128519641): a timer whose countdown has reached zero is finished, no
 * matter what the flag claims — its button offers Restart, not Pause.
 */
function isRunning(t: CookTimer): boolean {
  return isCounting(t, now.value)
}

/**
 * The draft fields are step-scoped, not timer state (ADR-0042): the add
 * row is always on screen, so there is no disclosure to close — arriving
 * at a new step just clears the half-typed fields, and a draft (or a
 * suggestion) belonging to the previous step never follows the cook.
 * Watching `viewKey` also covers the Meanwhile pair swap, where the leader
 * index changes under the same step.
 *
 * Registered BEFORE the §4 watcher below on purpose: the clear runs first,
 * so a suggestion for the step we just arrived at is pre-filled into the
 * now-empty fields instead of being refused as "the user is typing".
 */
watch(viewKey, () => {
  pendingArm.value = null
  nameInput.value = ''
  minutesInput.value = ''
  // ADR-0081 addendum 2026-11-26: the WHOLE in-step panel starts COLLAPSED
  // on a fresh view — the bottom strip is the only timer surface a cook
  // sees unprompted, and no draft/open form follows the step change.
  timerPanelOpen.value = false
  timerFormOpen.value = false
  // ADR-0103 owner ruling: the used-ingredient Set is session-wide — a
  // step change NEVER clears it (that was the old defect). It dies only
  // when the cooking session unmounts.
})

/** The recipe's own total cooking time, offered on the FIRST view only. */
const recipeTotalSuggestion = computed(() => {
  if (viewKey.value !== 0) return null
  const minutes = meta.value?.cooking_minutes ?? doc.value?.cooking_minutes ?? 0
  return minutes > 0 ? minutes : null
})

/* ---------- Recipe-detected suggestions (ADR-0041 §3) ---------- */

/**
 * The build-time hints of THIS recipe, loaded on demand from the sidecar
 * next to the recipe doc (`<variantId>.timer.json`) and cached per
 * session. `null` until loaded — a recipe with no sidecar resolves to an
 * empty list (a fact about the catalog, no authored durations), while a
 * FAILED fetch/parse also resolves to `null` (the truth is "unknown"):
 * `hintsLoaded` then stays false and the honest banner is WITHHELD — the
 * card never claims "no cook time mentioned" on a guess (ADR-0081 §4).
 */
const { hints } = useTimerHints(() => meta.value?.id)

/**
 * The duration THIS step view's authored text carries, from the artifact
 * — never re-parsed at runtime, and a miss invents nothing (ADR-0022).
 * The leader index is tried first, then the paired step, because a
 * Meanwhile pair is ONE view (ADR-0010).
 */
const suggestion = computed<TimerSuggestion | null>(() => {
  if (!hints.value) return null
  const indices = [viewKey.value]
  if (visibleSteps.value[1]?.partner) indices.push(viewKey.value + 1)
  const hint = hintForStep(hints.value, indices)
  return hint ? suggestionFromHint(hint) : null
})

/**
 * The sidecar has RESOLVED — the gate for the honest no-hint banner
 * (ADR-0081). While a fetch is in flight the card shows neither the
 * suggestion nor the banner: flashing "no cook time mentioned" before
 * the artifact lands would be exactly the dishonesty the banner exists
 * to prevent.
 */
const hintsLoaded = computed(() => hints.value !== null)

/**
 * THE one derivation of the panel's state (ADR-0081 states correction —
 * DRY, coding-philosophy priority 1): a RUNNING timer or a DETECTED hint,
 * never two code paths answering the same question. The 2026-11-26
 * addendum keeps that single derivation but changes its OUTPUT: every
 * presence starts COLLAPSED, because the bottom strip is the one
 * always-visible timer surface. `timerPanelSummary` is that derivation's
 * voice (live timer / detected hint / nothing); `timerPanelVisibility`
 * is its shape (Restart/Cancel rows, creation form).
 */
const timerPanelOpen = ref(false)
const timerFormOpen = ref(false)

/** The collapsed row's summary — a pure derivation, pinned in unit tests. */
const timerSummary = computed(() =>
  timerPanelSummary(timers.value, suggestion.value, now.value),
)

const panelShape = computed(() =>
  timerPanelVisibility({
    timerCount: timers.value.length,
    panelOpen: timerPanelOpen.value,
    formOpen: timerFormOpen.value,
  }),
)

/**
 * One-tap add of the step's detected duration (ADR-0081): the TAP is
 * the confirm — nothing a parser found ever starts counting on its own
 * (ADR-0041 §4). At the concurrent cap the ask is held in `pendingArm`
 * for the replace prompt, the same as every other arm.
 */
function armSuggestion() {
  const s = suggestion.value
  if (!s || !meta.value) return
  unlockTimerAlertAudio()
  if (ui.addTimer(meta.value.id, s.label, s.minutes * 60) === null) {
    pendingArm.value = { label: s.label, seconds: s.minutes * 60 }
    return
  }
  // AFTER the store mutation: the host's scan must SEE the armed timer to
  // keep the 1 s completion loop alive (an arm-time call before addTimer
  // scans an empty map and never starts the interval).
  ensureTimerAlertPolling()
  pendingArm.value = null
  nameInput.value = ''
  minutesInput.value = ''
  // A timer now exists: the in-step panel collapses again — the new
  // bottom-strip chip is the only visible countdown (ADR-0081 addendum).
  timerPanelOpen.value = false
  timerFormOpen.value = false
}

const nameInput = ref('')
const minutesInput = ref('')
/**
 * A 5th timer asks which chip to give up rather than widening the strip.
 * The refused value is HELD here (seconds + the label the user typed), so
 * the replacement arms exactly what the tap asked for instead of making
 * the user re-enter it.
 */
const pendingArm = ref<{ label: string; seconds: number } | null>(null)

/**
 * Step-scoped draft disclosure state (ADR-0081 addendum 2026-11-26):
 * `timerPanelOpen` is the collapsed header tap; `timerFormOpen` is the
 * nested "Set another timer" tap. Both reset on a step change, so no
 * open panel (and no half-typed draft) follows the cook.
 */

/** Minutes the confirm button would arm right now (0 = nothing to arm). */
const pendingMinutes = computed(() => {
  const raw = Number(minutesInput.value)
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return Math.min(raw, MAX_TIMER_SECONDS / 60)
})


/**
 * Manage sheet (ADR-0042 §5): the armed timers, listed. The chips keep
 * their own inline buttons — this is DISCOVERABILITY (a cook who armed
 * four timers can see the whole set at a glance) and an escape hatch for
 * a crowded strip, never a second, competing control surface.
 */
const manageOpen = ref(false)

/**
 * The presets are a SCROLL row, always — never a wrapping block. The wrap
 * branch looked tidy on a wide desktop, but on a phone the row is narrow:
 * the wrapped presets stacked into a ~380px column (measured on 4868 at
 * 412px), the strip outgrew the window, and the flex container shoved the
 * footer — Mark as cooked with it — off the bottom. A scroll row is the
 * same pattern the chips row above already uses (ADR-0041's shrink rule),
 * and when the row fits there is no scrollbar: the wide-screen look is
 * unchanged.
 */
function arm(seconds: number, replacingId?: number, labelOverride?: string): boolean {
  if (!meta.value) return false
  // The arm is the user gesture: create/resume the AudioContext here so
  // the completion chime is allowed to play later (ADR-0081 amendment).
  unlockTimerAlertAudio()
  // Precedence is explicit: an override (replace flows) wins; otherwise the
  // typed name, then the suggestion's label (an accepted suggestion arms
  // with its own name), never an invented one.
  const label =
    labelOverride ?? (nameInput.value.trim() || suggestion.value?.label || '')
  if (replacingId !== undefined) ui.replaceTimer(meta.value.id, replacingId, label, seconds)
  else if (ui.addTimer(meta.value.id, label, seconds) === null) {
    pendingArm.value = { label, seconds }
    return false
  }
  // AFTER the store mutation (see armSuggestion): the host's scan must SEE
  // the armed timer to keep the 1 s completion loop alive.
  ensureTimerAlertPolling()
  pendingArm.value = null
  nameInput.value = ''
  minutesInput.value = ''
  // Same single-surface rule as armSuggestion: the armed timer's chip in
  // the bottom strip is the view; this panel returns to its header.
  timerPanelOpen.value = false
  timerFormOpen.value = false
  return true
}

/** The ladder's one-tap presets: a full timer without the confirm. */
function armPreset(minutes: number) {
  arm(minutes * 60)
}

/** The explicit confirm — custom minutes, or an accepted suggestion. */
function confirmArm() {
  const minutes = pendingMinutes.value
  if (minutes > 0) arm(minutes * 60)
}

/**
 * Completion detection moved to the DEVICE-LEVEL host
 * (`src/lib/timerAlertHost.ts`): a timer that reaches zero alerts per the
 * settings even when the cook has left this route, keyed per recipe+timer
 * so ids cannot collide across recipes, and a timer already expired when
 * the app opened never re-alerts. The gesture unlocks (arm / suggestion /
 * restart, above) are what allow the chime channel.
 */

/** One tap pause / resume (or restart once the countdown hit zero). */
function toggle(t: CookTimer) {
  if (!meta.value) return
  if (isRunning(t)) ui.pauseTimer(meta.value.id, t.id, remainingOf(t))
  else {
    // Restarting is ALSO a user gesture: unlock the audio here so a
    // restarted timer's completion can chime (qodo round 1). The store
    // resumes from the timer's own frozen value (no seconds override),
    // which preserves the ARM's total for the progress bar. The host is
    // re-engaged AFTER startTimer for the same ordering reason as arm().
    unlockTimerAlertAudio()
    ui.startTimer(meta.value.id, t.id)
    ensureTimerAlertPolling()
  }
}

/** Spoken form for one chip's polite live region (minute ticks only). */
function announce(t: CookTimer): string {
  return announceCountdown(remainingOf(t))
}

function clear(t: CookTimer) {
  if (!meta.value) return
  ui.clearTimer(meta.value.id, t.id)
}

/** Which chip the user gave up from the at-cap prompt. The HELD label
 * replaces the chip — never the (possibly retyped) field draft. */
function replaceWith(id: number) {
  const held = pendingArm.value
  if (!held) return
  arm(held.seconds, id, held.label)
}

/**
 * Leaving the cook session must not silently kill a running timer: the
 * user is asked once (Cancel/Escape stays in the cook). EVERY timer of
 * this recipe is checked, not just the ones whose step is on screen, and
 * a timer is "running" only while its derived countdown is above zero
 * (qodo 4128519620 / 4128519641) — expired chips leave silently. The
 * question names the labels: with several countdowns running, "a timer"
 * is ambiguous, and the user has to know WHICH work they are abandoning.
 *
 * ADR-0084: the question is the ONE confirm modal (the native
 * `window.confirm` is deleted). Intercept-and-resume, not an awaited
 * guard: the intent to leave is captured as the `complete` continuation —
 * with no live timer it runs immediately, otherwise the modal opens and
 * Confirm completes it (Cancel/Escape/simply staying keeps the timers
 * running and the session open). The countdown in the message is the
 * remaining time at ask time, exactly as the native dialog's message was.
 *
 * Whether THIS session has a confirm-modal question outstanding (`confirmLease`).
 * The confirm slot is APP-level (App.vue's single host), so the question would
 * otherwise outlive the session: a browser/system Back while the modal is
 * up unmounts CookingView but strands the prompt over the next page with
 * this session's `complete` closure still attached — a later Confirm would
 * router.back() from the wrong page or mark an abandoned recipe cooked.
 * The lease is dropped on EVERY end path (Confirm and the ui store's
 * settle-once onDismiss), and onUnmounted settles a still-leased prompt.
 */
let confirmLease = false

function leaveOrConfirm(complete: () => void): void {
  const live = timers.value.filter((t) => isRunning(t))
  if (live.length === 0) {
    complete()
    return
  }
  const message =
    live.length === 1
      ? `The ${live[0].label} timer is still running (${formatCountdown(remainingOf(live[0]))} left). Leave anyway?`
      : `${live.length} timers are still running (${live.map((t) => t.label).join(', ')}). Leave anyway?`
  confirmLease = true
  confirmModal(message, {
    confirmLabel: 'Leave',
    onConfirm: () => {
      confirmLease = false
      complete()
    },
    onDismiss: () => {
      confirmLease = false
    },
  })
}

/**
 * Plan provenance of THIS cook session (ADR-0034), captured WHEN THE
 * SESSION OPENS — not on the first press. A peer can change the plan while
 * the dialog is open (someone cooks the meal on the other phone, or adds
 * it), and the answer to "which plan was this cook made under" is the plan
 * the cook STARTED under. Lazy capture would answer with whatever the plan
 * happened to be at press time, which flips a household cook into an ad-hoc
 * one for no reason. The identity is the real plan's when the recipe is
 * planned, else a freshly minted ad-hoc one-recipe plan (owner rule); it is
 * never stored as the store's own plan id.
 */
const sessionPlan: PlanIdentity = plan.cookPlanIdentity(props.id)

/** The cook event THIS session has already recorded, if any. */
const sessionCooked = ref<CookedEntry | null>(null)
const sessionRecorded = computed(() => sessionCooked.value !== null)

/**
 * The exact plan/checked-ingredient state to restore on an undo, captured
 * at mark time. Session state (not a module global): the post-cook
 * prompt's Undo (ADR-0083) needs it long after the toast's Undo would
 * have used it, and two cook sessions must never share one snapshot.
 */
type SessionPrior = { entry: PlanEntry | null; cleared: ClearedIngredient[] | string[] | null }
const sessionPrior = ref<SessionPrior | null>(null)

/**
 * The post-cook prompt (ADR-0083): raised by the Finish completion, over
 * the still-mounted session — not a route, one extra step before close.
 */
const postCookOpen = ref(false)

/**
 * Record this cook, with an undo that restores the exact prior state
 * (ADR-0034). The snapshot is taken at press time, before markCooked
 * drops the meal from the plan and forgets its cleared ingredients —
 * afterwards neither is knowable.
 *
 * A session records at most ONE cook: marking mid-way and then pressing
 * Finish is one cook, not two, and the button is disabled after the mark so
 * the user is never asked to choose.
 *
 * ADR-0083 addendum — "marked as cooked" IS "I have finished": Finish and
 * the mid-cook mark converge on ONE code path. The record raises the
 * post-cook prompt — the modal IS the acknowledgment, wherever the mark
 * happens — so the dedicated "Marked as cooked" toast (and its toast Undo)
 * is retired; the prompt carries the Undo instead. Done ends the session
 * for /history; Undo restores the prior and the cook resumes exactly as
 * before.
 */
function recordCook(): void {
  if (sessionCooked.value) {
  openPostCook()
  return
  }
  // The timer gate is the leave-or-confirm interception: with running
  // timers the mark completes only when the modal's Leave is pressed.
  leaveOrConfirm(doRecordCook)
}

function doRecordCook(): void {
  const id = props.id
  const entry = plan.plan.find((e) => e.variantId === id)
  const cleared = plan.clearedIngredients[id]
  const prior: SessionPrior = {
  entry: entry ? { ...entry } : null,
  cleared: cleared ? [...cleared] : null,
  }
  const event: CookedEntry = plan.markCooked(id, sessionPlan)
  // ADR-0103 decision 4: recording finishes the occasion, so its used-set
  // must never leak into a later re-cook of the same recipe. ONE path for
  // Finish and the mid-cook mark alike (ADR-0083 convergence).
  ui.clearCookingUsedSet(id)
  sessionCooked.value = event
  sessionPrior.value = prior
  // ADR-0083 addendum: the record raises the prompt on BOTH paths — the
  // modal IS the acknowledgment. Done (or scrim/Escape) ends the session
  // for /history; Undo restores the prior and keeps the session open.
  openPostCook()
}

/**
 * Raise the post-cook prompt (ADR-0083) over the still-mounted session.
 * The session does NOT close here: every non-Undo exit of the prompt
 * navigates to /history, and Undo keeps the session open.
 */
function openPostCook() {
  postCookOpen.value = true
}

/**
 * Every non-Undo close of the prompt (Done, scrim, Escape) does ONE
 * thing: go to History, where the cooked entry just landed (ADR-0032,
 * ADR-0083 — there is no "dismiss and stay").
 */
function onPostCookDone() {
  postCookOpen.value = false
  void router.push('/history')
}

/**
 * The prompt's Undo calls the SAME plan.undoMarkCooked(event, prior) the
 * old toast Undo called, clears the session's recorded cook, and the
 * cook STAYS open — the record is gone and the session resumes (ADR-0083;
 * ADR-0020's Finish-is-the-mark contract, carried not dropped).
 */
function onPostCookUndo() {
  postCookOpen.value = false
  const event = sessionCooked.value
  const prior = sessionPrior.value
  if (!event || !prior) return
  plan.undoMarkCooked(event, prior)
  sessionCooked.value = null
  sessionPrior.value = null
}

/**
 * Mid-cook mark (ADR-0034): the SAME record+prompt path as Finish — the
 * ADR-0083 addendum makes any mark the mark. The prompt's Undo is what
 * keeps you cooking now (record removed, session resumed); the toast
 * path is retired.
 */
function markCookedEarly() {
  recordCook()
}

/**
 * Finish on the last step is ONE action: record the cook event AND take
 * the meal off the plan (markCooked already does both — the change is in
 * the buttons, not the store), then close (ADR-0034).
 */
function finishCooked() {
  recordCook()
}
function onKey(e: KeyboardEvent) {
  // The post-cook prompt (ADR-0083) owns the keys while it is open —
  // ALL of them, not just Escape (review): navigation must not advance
  // the covered session behind the modal, or a later Undo would resume
  // on an unseen, shifted step. Escape routes through AppModal's own
  // handler (it emits the close), so CookingView yields everything,
  // exactly as the manage sheet below owns Escape in its own layer.
  if (postCookOpen.value) return
  // The confirm modal (ADR-0084) owns the keys while its question is up —
  // The confirm modal (ADR-0084) owns the keys while its question is up —
  // same layering as the post-cook prompt. Registration order is NOT
  // assumed in either direction: AppModal's Escape handler stops sibling
  // listeners outright (it consumes the key), and when THIS handler runs
  // first the prompt is still open and it yields here.
  if (ui.confirm) return
  if (e.key === 'ArrowRight') {
  e.preventDefault()
  next()
  } else if (e.key === 'ArrowLeft') {
  e.preventDefault()
  prev()
  } else if (e.key === 'Escape') {
  // The manage sheet owns Escape while it is open, exactly as the facts
  // modal does in RecipeDetail (ADR-0039): one Escape closes the NEAREST
  // thing, and closing the cook session under an open sheet would throw
  // away a running timer behind a stray keypress.
  if (manageOpen.value) {
  e.preventDefault()
  manageOpen.value = false
  return
  }
  e.preventDefault()
  // A stray Escape while nothing else is up closes the session — but
  // only after the timer gate above had its say.
  leaveOrConfirm(close)
  }
}

/* ---------- Screen wake lock (best effort) ---------- */

type WakeLockSentinel = { release(): Promise<void> }
type WakeLockNavigator = Navigator & {
  wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinel> }
}
let wakeLock: WakeLockSentinel | null = null

async function acquireWakeLock() {
  try {
  wakeLock = (await (navigator as WakeLockNavigator).wakeLock?.request('screen')) ?? null
  } catch {
  // Denied or unsupported — cooking still works, screen may dim.
  wakeLock = null
  }
}
async function releaseWakeLock() {
  try {
  await wakeLock?.release()
  } catch {
  // Already released.
  }
  wakeLock = null
}
function onVisibility() {
  if (document.visibilityState === 'visible' && meta.value) void acquireWakeLock()
}

async function loadDoc() {
  if (!meta.value) return
  loadedDoc.value = null
  try {
  loadedDoc.value = await getRecipe(meta.value)
  } catch {
  loadedDoc.value = null
  }
}

/**
 * A cooking link to an id the catalog does not have is a dead end: the
 * route is ungated for real recipes (ADR-0034), not for ids that do not
 * exist, and cooking mode hides the app's navigation — so hand it to the
 * detail view, which owns the not-found state. Waits for the catalog to be
 * loaded first, so a slow boot is never mistaken for a missing recipe.
 */
watch(
  () => Boolean(catalog.value) && !meta.value,
  (missing) => {
  if (missing) void router.replace({ name: 'recipe', params: { id: String(props.id) } })
  },
  { immediate: true },
)

onMounted(() => {
  void loadDoc()
  void acquireWakeLock()
  // Warm the restriction artifacts so substituted steps are ready (no-op
  // when no restriction is active).
  void restrictionPrefs.ensureLoaded()
  tickHandle = setInterval(() => {
  now.value = Date.now()
  }, 500)
  window.addEventListener('keydown', onKey)
  document.addEventListener('visibilitychange', onVisibility)
})
onUnmounted(() => {
  // ADR-0103: the used-set is NOT cleared on unmount — an honest mid-cook
  // reload resumes it. Only recordCook() clears, or the 24h read-time TTL.
  if (tickHandle) clearInterval(tickHandle)
  window.removeEventListener('keydown', onKey)
  document.removeEventListener('visibilitychange', onVisibility)
  void releaseWakeLock()
  // End the session's own confirm question with the session (see
  // confirmLease): settleConfirm is a no-op when nothing is open, so a
  // prompt that already ended can never be dismissed twice.
  if (confirmLease) {
    confirmLease = false
    ui.settleConfirm(false)
  }
})

/* ---------- Swipe left/right on the step body (bonus) ---------- */
let touchStartX: number | null = null
function onTouchStart(e: TouchEvent) {
  touchStartX = e.changedTouches[0].clientX
}
function onTouchEnd(e: TouchEvent) {
  if (touchStartX === null) return
  const dx = e.changedTouches[0].clientX - touchStartX
  touchStartX = null
  if (Math.abs(dx) < 48) return
  if (dx < 0) next()
  else prev()
}

/**
 * ADR-0104 visual channel: the strip's alarming chip SHAKES off the
 * SAME reactive mirror the shell banner uses (`alarmingTimers`) — no
 * second alarm state, no polling. Keyed by recipe+timer because timer
 * ids are per recipe.
 */
const alarmingKeys = computed(
  () => new Set(alarmingTimers.value.map((t) => `${t.variantId}:${t.timerId}`)),
)
function isAlarming(t: CookTimer): boolean {
  return !!meta.value && alarmingKeys.value.has(`${meta.value.id}:${t.id}`)
}
</script>

<template>
  <div
  v-if="meta"
  class="fixed inset-0 z-40 flex flex-col"
  role="dialog"
  aria-modal="true"
  :aria-label="`Cooking ${meta.name}`"
  >
  <!-- Slim header (ADR-0081): title truncate + mono progress line on the
  left, close on the right, thin tomato progress bar under both. -->
  <header class="border-b border-border">
  <div class="mx-auto flex max-w-reading items-center justify-between gap-3 px-4 pt-3 pb-2">
  <div class="min-w-0 flex-1">
  <p class="truncate text-sm font-bold tracking-tight">{{ meta.name }}</p>
  <p
  class="mt-0.5 font-mono-data text-xs tabular-nums text-text-muted"
  aria-live="polite"
  data-test="cook-serves"
  >
  serves {{ servings }} ·
  <span class="font-semibold text-text" data-test="step-counter">{{ counterLabel }}</span>
  </p>
  </div>
  <button
  class="flex size-11 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-surface-raised hover:text-text"
  data-test="cook-close"
  aria-label="Close cooking mode"
  @click="leaveOrConfirm(close)"
  >
  <X :size="20" aria-hidden="true" />
  </button>
  </div>
  <!-- The thin tomato bar: progress is a LINE, not a meter. -->
  <div class="mx-auto h-[3px] max-w-reading bg-border/60" data-test="cook-progress">
  <div
  class="h-full bg-brand transition-all"
  :style="{
  width: currentView
  ? `${(((currentView.partner ?? currentView.leader) + 1) / total) * 100}%`
  : '0%',
  }"
  />
  </div>
  </header>

  <!-- Step body -->
  <!-- Step body. `min-h-0` is not decoration: without it the flex
  minimum-size rule (min-height: auto) lets a tall step GROW this body
  instead of scrolling it, shoving the pinned timer strip and footer off
  the bottom of a short window (the owner cooked on a ~500px-tall window
  and the Start confirm + Mark as cooked vanished). The body is the thing
  that scrolls; the chrome below it never moves. -->
  <div
  class="min-h-0 flex-1 overflow-y-auto px-4 py-6"
  @touchstart.passive="onTouchStart"
  @touchend.passive="onTouchEnd"
  >
  <div v-if="!doc" class="mx-auto max-w-reading space-y-3" aria-busy="true">
  <div class="h-10 w-3/4 animate-pulse rounded bg-surface-sunken" />
  <div class="h-6 w-1/2 animate-pulse rounded bg-surface-sunken" />
  </div>

  <div
  v-else-if="visibleSteps.length"
  class="mx-auto max-w-reading space-y-6"
  :data-test="visibleSteps.length > 1 ? 'step-pair' : 'step-single'"
  >
  <template v-for="(vs, i) in visibleSteps" :key="i">
  <div
  v-if="vs.partner"
  class="flex items-center gap-3 text-sm font-semibold text-brand-text"
  role="separator"
  aria-label="Meanwhile — do this at the same time"
  data-test="meanwhile-divider"
  >
  <span class="h-px flex-1" aria-hidden="true"></span>
  <span>Meanwhile</span>
  <span class="h-px flex-1" aria-hidden="true"></span>
  </div>
  <p
  class="text-cooking-step lg:text-cooking-step-lg"
  :data-test="vs.partner ? 'step-partner-text' : 'step-text'"
  >
  {{ vs.step.primary }}
  </p>
  <!-- ADR-0103 owner ruling 2026-11-26: THESE prose rows ARE the
  checklist. Every detail line that matches >=1 line_item becomes a real
  full-row checkbox (precise prose included); the amount comes from the
  line item, never invented. Unmatched lines stay plain text — no fake
  checkbox. One list, not a separate card plus a prose list. -->
  <div
  v-if="vs.step.details.length"
  :data-test="matchedCount(i) ? 'measured-amounts' : undefined"
  >
  <div v-if="matchedCount(i)" class="flex items-center justify-between pb-1">
  <h2 class="text-[13px] font-bold tracking-wider text-text uppercase">This step uses</h2>
  <span class="font-mono-data text-[11px] text-text-muted" data-test="measured-count">
  {{ matchedCount(i) }} {{ matchedCount(i) === 1 ? 'ingredient' : 'ingredients' }}
  </span>
  </div>
  <ul class="space-y-2">
  <template v-for="(d, j) in vs.step.details" :key="j">
  <li
  v-for="row in rowsFor(i, j)"
  :key="row.key"
  class="flex items-start rounded-xl p-3 text-sm ring-1 ring-border"
  data-test="measured-chip"
  >
  <label
  class="used-ingredient-row flex min-h-14 w-full cursor-pointer items-center gap-3 select-none"
  >
  <input
  type="checkbox"
  class="sr-only"
  :checked="isChecked(row.key)"
  :aria-label="`Mark ${row.chip.ingredient} as used`"
  data-test="measured-check"
  @change="toggleChecked(row.key)"
  />
  <!-- 20px rounded checkbox; checked = the SUCCESS family
  (ADR-0072: completion is never a food hue on a checkbox). -->
  <span
  class="flex size-5 shrink-0 items-center justify-center rounded-[5px] border transition-colors"
  :class="
  isChecked(row.key)
  ? 'border-success bg-success'
  : 'border-border-strong bg-surface-raised'
  "
  aria-hidden="true"
  >
  <Check v-if="isChecked(row.key)" :size="14" aria-hidden="true" class="text-on-success" />
  </span>
  <!-- ADR-0103 decision 3: the row REPLACES the prose for this detail
  line — checkbox + line-item amount + ingredient name ONLY. Checked
  strikes both spans. Rendering `d` here too is the doubled row. -->
  <span
  class="shrink-0 font-mono-data text-[15px] font-bold tabular-nums"
  :class="isChecked(row.key) ? 'text-text-muted line-through' : 'text-text'"
  >{{ row.chip.quantity }}</span
  >
  <span
  class="min-w-0 flex-1 text-[15px] font-semibold leading-snug"
  :class="isChecked(row.key) ? 'text-text-muted line-through' : 'text-text'"
  >{{ row.chip.ingredient }}</span
  >
  </label>
  </li>
  <li
  v-if="!rowsFor(i, j).length"
  class="flex items-start rounded-xl p-3 text-sm ring-1 ring-border"
  >
  <span class="leading-relaxed">{{ d }}</span>
  </li>
  </template>
  </ul>
  </div>
  </template>

  <!-- "Timers for this step" (ADR-0081 addendum 2026-11-26): the bottom
  strip is the ONE always-visible timer surface. This card is a single
  compact disclosure — collapsed even with a running timer or a detected
  hint. The header summarises the state; an explicit tap reveals the
  Restart/Cancel rows (behind "Set another timer" for the creation form).
  ADR-0020's engine semantics are untouched, and the honest suggestion
  rule (ADR-0081 decision 4) survives in the expanded form. -->
  <section
  class="rounded-xl border border-border bg-surface-raised p-4"
  data-test="timer-card"
  aria-label="Timers for this step"
  >
  <!-- The ONE collapsed row. Its summary is derived by the same pure
  helper the unit suite pins: a live timer is named with its countdown,
  a hint says "Detected", and neither invents a running timer. -->
  <button
  type="button"
  class="flex min-h-[56px] w-full items-center justify-between gap-3 text-left"
  data-test="timer-disclose"
  :aria-expanded="timerPanelOpen"
  aria-controls="timer-card-body"
  @click="timerPanelOpen = !timerPanelOpen"
  >
  <span class="flex min-w-0 flex-col">
  <span class="text-[16px] font-semibold text-text">{{
  timers.length ? 'Timers for this step' : 'Set a Timer'
  }}</span>
  <span
  class="mt-0.5 truncate text-[12px] text-text-muted"
  data-test="timer-disclose-summary"
  >{{ timerSummary }}</span
  >
  </span>
  <span class="flex shrink-0 items-center gap-1 text-text-muted">
  <Plus :size="20" aria-hidden="true" />
  <ChevronDown
  :size="20"
  aria-hidden="true"
  class="transition-transform"
  :class="timerPanelOpen ? 'rotate-180' : ''"
  />
  </span>
  </button>

  <!-- Expanded panel. The running rows are the SAME armed set the strip
  carries (ADR-0041), with the richer Restart/Cancel verbs; they exist
  ONLY after the disclosure tap, never beside the chip. -->
  <div
  v-if="timerPanelOpen"
  id="timer-card-body"
  data-test="timer-card-body"
  class="border-t border-border pt-3"
  >
  <template v-if="panelShape.showTimerRows">
  <ul class="flex flex-col gap-2" data-test="card-timers">
  <li
  v-for="t in timers"
  :key="t.id"
  class="rounded-xl border border-border bg-surface p-3"
  :data-test="`card-timer-${t.id}`"
  >
  <div class="flex items-center justify-between gap-3">
  <span class="min-w-0 truncate text-sm font-semibold" data-test="card-timer-name">{{ t.label }}</span>
  <span
  class="shrink-0 font-mono-data text-2xl font-bold tabular-nums text-brand"
  data-test="card-timer-count"
  :aria-label="`${t.label} timer, ${formatCountdown(remainingOf(t))} left`"
  >{{ formatCountdown(remainingOf(t)) }}</span
  >
  </div>
  <div class="mt-2 h-1 overflow-hidden rounded-full bg-border/60">
  <div
  class="h-full rounded-full bg-brand transition-[width] duration-500"
  :style="{ width: timerProgress(t) }"
  ></div>
  </div>
  <div class="mt-2.5 flex items-center gap-2">
  <button
  class="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-lg bg-surface-sunken text-sm font-semibold text-text transition-colors hover:bg-border/40"
  :data-test="`card-timer-toggle-${t.id}`"
  :aria-label="
  isRunning(t)
  ? `Pause the ${t.label} timer, ${formatCountdown(remainingOf(t))} left`
  : `Start the ${t.label} timer, ${formatCountdown(remainingOf(t))} left`
  "
  @click="toggle(t)"
  >
  <Pause v-if="isRunning(t)" :size="15" aria-hidden="true" />
  <Play v-else :size="15" aria-hidden="true" />
  {{ isRunning(t) ? 'Pause' : remainingOf(t) > 0 ? 'Resume' : 'Restart' }}
  </button>
  <button
  class="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-lg border border-border-strong bg-surface-raised text-sm font-semibold text-text transition-colors hover:bg-surface-sunken"
  :data-test="`card-timer-cancel-${t.id}`"
  :aria-label="`Cancel the ${t.label} timer`"
  @click="clear(t)"
  >
  <X :size="15" aria-hidden="true" />
  Cancel
  </button>
  </div>
  </li>
  </ul>
  <!-- ADR-0081's "Set another timer" verb stays reachable: the second
  explicit tap, never an ambient form. -->
  <button
  type="button"
  class="mt-3 flex min-h-11 w-full items-center justify-between gap-3 border-t border-border pt-3 text-left"
  data-test="timer-set-another"
  :aria-expanded="timerFormOpen"
  aria-controls="timer-create-form"
  @click="timerFormOpen = !timerFormOpen"
  >
  <span class="text-[15px] font-semibold text-text">Set another timer</span>
  <ChevronDown
  :size="18"
  aria-hidden="true"
  class="shrink-0 text-text-muted transition-transform"
  :class="timerFormOpen ? 'rotate-180' : ''"
  />
  </button>
  </template>
  </div>

  <!-- The creation form: only inside the expanded panel, opened directly
  for a step with no timer or via the second "Set another timer" tap when
  one runs (ADR-0081 addendum). The suggestion banner's honesty rule
  (decision 4) applies while the form is visible — a hint is never shown
  beside a live countdown unless the cook asked for it. -->
  <div
  v-if="panelShape.showForm"
  id="timer-create-form"
  class="flex flex-col gap-3 border-t border-border pt-3"
  data-test="timer-create-form"
  >
  <!-- The honest suggestion row: saffron tint (the timers/heat/tips
  family, ADR-0067), copy in ink — saffron is a graphic colour, never
  13px prose. -->
  <div
  v-if="suggestion"
  class="flex items-center justify-between gap-3 rounded-lg border border-saffron/30 bg-saffron/8 p-3"
  data-test="timer-suggest-row"
  >
  <div class="flex min-w-0 items-start gap-2.5">
  <Clock :size="16" aria-hidden="true" class="mt-0.5 shrink-0 text-saffron" />
  <p class="text-[13px] leading-snug text-text" data-test="timer-suggest-copy">
  Detected: {{ suggestion.minutes }} min — {{ suggestion.label }}
  </p>
  </div>
  <button
  class="shrink-0 rounded-md border border-saffron/40 bg-popover/70 px-2.5 py-1.5 text-[12px] font-semibold text-brand-text transition-colors hover:bg-popover"
  data-test="timer-suggest"
  :aria-label="`Start the ${suggestion.minutes} minute ${suggestion.label} timer this step suggests`"
  @click="armSuggestion"
  >
  Add timer
  </button>
  </div>
  <!-- No hint for this step: SAY so. Shown only once the sidecar has
  resolved, so a slow fetch never flashes a false "none detected". -->
  <div
  v-else-if="hintsLoaded"
  class="flex items-start gap-2.5 rounded-lg border border-saffron/30 bg-saffron/8 p-3"
  data-test="timer-no-hint"
  >
  <Clock :size="16" aria-hidden="true" class="mt-0.5 shrink-0 text-saffron" />
  <p class="text-[13px] leading-snug text-text">
  No cook time mentioned in this step — set one if needed.
  </p>
  </div>

  <!-- Quick-start presets (44px+ pills, mono digits). Labelled a
  quick-start affordance, never a detection — a preset is the cook's
  own choice (ADR-0081 decision 4). -->
  <div class="flex flex-col gap-2">
  <span class="text-[12px] font-medium text-text-muted" id="timer-quick-start-label">Quick start</span>
  <div
  class="grid grid-cols-3 gap-2"
  data-test="timer-presets"
  role="group"
  aria-labelledby="timer-quick-start-label"
  >
  <button
  v-for="m in TIMER_PRESETS_MIN"
  :key="m"
  class="flex h-11 items-center justify-center rounded-full border border-border bg-surface font-mono-data text-[13px] font-semibold tabular-nums transition-colors hover:border-border-strong"
  :data-test="`timer-preset-${m}`"
  :aria-label="`Quick-start a ${m} minute timer`"
  @click="armPreset(m)"
  >
  + {{ m }} min
  </button>
  <!-- The recipe's own total cooking time, offered on the FIRST view
  only, labelled as the RECIPE TOTAL — never as this step's time. -->
  <button
  v-if="recipeTotalSuggestion"
  class="flex h-11 items-center justify-center gap-1 rounded-full border border-dashed border-border-strong bg-surface font-mono-data text-[13px] font-semibold tabular-nums transition-colors"
  data-test="timer-preset-recipe"
  :aria-label="`Start a timer for the recipe total cooking time of ${recipeTotalSuggestion} minutes`"
  @click="armPreset(recipeTotalSuggestion)"
  >
  <Ellipsis :size="14" aria-hidden="true" />
  {{ recipeTotalSuggestion }} min total
  </button>
  </div>
  </div>

  <!-- Full-width name field on its own row — never truncated again
  (ADR-0081 decision 3c). -->
  <div class="flex flex-col gap-1">
  <label class="text-[12px] font-medium text-text-muted" for="timer-name-input">
  Timer label (optional)
  </label>
  <input
  id="timer-name-input"
  v-model="nameInput"
  type="text"
  :maxlength="MAX_TIMER_LABEL"
  placeholder="Name (e.g. Rice)"
  class="field h-11 w-full px-3.5"
  data-test="timer-name"
  />
  </div>

  <!-- Minutes input + the filled-tomato Start timer on one row. -->
  <div class="flex items-center gap-2">
  <label class="sr-only" for="timer-minutes-input">Timer minutes</label>
  <div class="relative w-28 shrink-0">
  <input
  id="timer-minutes-input"
  v-model="minutesInput"
  type="number"
  inputmode="numeric"
  min="1"
  :max="MAX_TIMER_SECONDS / 60"
  placeholder="00"
  class="field h-11 w-full px-3.5 pr-10 text-center font-mono-data tabular-nums"
  data-test="timer-minutes"
  />
  <span
  class="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 font-mono-data text-[12px] text-text-muted"
  >min</span
  >
  </div>
  <button
  class="flex h-11 flex-1 items-center justify-center gap-2 rounded-lg bg-brand px-4 text-sm font-semibold text-on-brand transition-[background-color,transform] hover:bg-brand-strong active:scale-[0.98] active:bg-brand-strong disabled:opacity-50"
  :disabled="pendingMinutes <= 0"
  data-test="timer-confirm"
  :aria-label="`Start the ${nameInput || 'step'} timer for ${pendingMinutes} minutes`"
  @click="confirmArm"
  >
  <Play :size="16" aria-hidden="true" />
  Start timer
  </button>
  </div>

  <!-- At the concurrent cap (ADR-0041 §2): the card asks which chip to
  give up rather than widening the strip. INLINE "Replace N?" chips —
  no panel, one tap still swaps, and the refused label/seconds are held
  in `pendingArm` so the replacement arms exactly what was asked for.
  No timer is ever dropped without an explicit choice. -->
  <div
  v-if="pendingArm"
  class="flex flex-wrap items-center gap-2 rounded-xl border border-border-strong px-2 py-1 text-xs"
  data-test="timer-replace-prompt"
  >
  <span>Four timers is the limit. Replace which one?</span>
  <button
  v-for="t in timers"
  :key="t.id"
  class="h-11 rounded-lg border border-border-strong px-2 font-mono-data text-xs font-medium"
  :data-test="`timer-replace-${t.id}`"
  :aria-label="`Replace the ${t.label} timer`"
  @click="replaceWith(t.id)"
  >
  {{ t.label }}
  </button>
  </div>
  </div>
  </section>
  </div>
  </div>

  <!-- Global timer strip (ADR-0041), reduced by ADR-0081 to its
  RUNNING-timers role: one chip per armed timer, visible from EVERY
  step view. The per-step ADD affordance moved into the step's timer
  card — the countdown ENGINE never changed (ADR-0020), and a cook
  juggling an oven and a pot of rice still sees both countdowns at
  once. The strip exists only while something is armed. -->
  <div
  v-if="doc && timers.length"
  class="border-t border-border bg-surface px-4 py-2"
  data-test="timer-strip"
  >
  <div class="mx-auto flex max-w-reading items-center gap-2">
  <!-- Armed timers: one chip each, countdowns independent. The row
  scrolls when four chips cannot fit (ADR-0041's shrink rule) rather
  than truncating a countdown. The manage button sits OUTSIDE the
  scroller so it never scrolls away with the chips. -->
  <div class="flex min-w-0 flex-1 gap-2 overflow-x-auto" data-test="timer-chips">
  <div
  v-for="t in timers"
  :key="t.id"
  class="relative flex shrink-0 items-center gap-1 rounded-xl border border-border-strong px-2 py-1"
  :data-test="`timer-chip-${t.id}`"
  >
  <!-- ADR-0104: the SHAKE rides a non-interactive outline overlay, not
       the chip container — the countdown/Delete buttons must stay put
       so a cook (and Playwright's stability check) can still tap them.
       The shared component keeps the data-test marker identical while
       defining the non-interactive markup ONCE. -->
  <TimerChipAlarmOverlay v-if="isAlarming(t)" />
  <CookTimerChip
  :timer="t"
  :remaining="remainingOf(t)"
  :running="isRunning(t)"
  :alarming="isAlarming(t)"
  countdown-test="step-timer"
  clear-test="timer-clear"
  countdown-class="text-saffron"
  name-class="max-w-28 truncate text-xs font-semibold"
  name-test="chip-name"
  live
  :sr-announce="announce(t)"
  @toggle="toggle(t)"
  @clear="clear(t)"
  />
  </div>
  </div>

  <!-- Manage button (ADR-0042 §5): the ONE affordance the baseline row
  did not have. The chips stay usable inline; this is how a cook SEES
  the whole set at a glance once four of them are running. -->
  <button
  class="flex size-11 shrink-0 items-center justify-center rounded-full border border-border-strong"
  data-test="timer-fab"
  aria-label="Manage timers"
  @click="manageOpen = true"
  >
  <List :size="18" aria-hidden="true" />
  </button>
  </div>
  </div>

  <!-- Manage sheet (ADR-0042 §5): the armed timers listed, each with
  the same Pause/Restart/Clear verbs its chip carries. Teleported to the
  body so it is not clipped by the dialog's own overflow; scrim and
  Escape both close it, and a running timer is never touched by simply
  opening or dismissing it. -->
  <Teleport to="body">
  <div
  v-if="manageOpen"
  class="fixed inset-0 z-40 flex items-end justify-center modal-scrim"
  data-test="timer-manage-scrim"
  @click.self="manageOpen = false"
  >
  <div
  class="w-full max-w-app space-y-3 rounded-t-2xl bg-surface-raised p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
  role="dialog"
  aria-label="Manage timers"
  data-test="timer-manage-sheet"
  >
  <div class="flex items-center justify-between">
  <h3 class="text-sm font-bold tracking-tight">Timers</h3>
  <button
  class="flex size-11 items-center justify-center rounded-full hover:bg-surface-sunken"
  data-test="timer-manage-close"
  aria-label="Close the timer list"
  @click="manageOpen = false"
  >
  <X :size="18" aria-hidden="true" />
  </button>
  </div>
  <ul class="space-y-2">
  <li
  v-for="t in timers"
  :key="t.id"
  class="flex items-center gap-2 rounded-xl border border-border-strong px-2 py-1"
  data-test="timer-manage-row"
  >
  <CookTimerChip
  :timer="t"
  :remaining="remainingOf(t)"
  :running="isRunning(t)"
  :countdown-test="`timer-manage-toggle-${t.id}`"
  :clear-test="`timer-manage-clear-${t.id}`"
  countdown-class="text-text"
  name-class="min-w-0 flex-1 truncate text-sm font-semibold"
  @toggle="toggle(t)"
  @clear="clear(t)"
  />
  </li>
  </ul>
  </div>
  </div>
  </Teleport>

  <!-- Action deck (ADR-0081): outlined Previous + filled-tomato Next on
  one row, the tonal success "Mark as cooked" below. TOMATO = begin,
  SUCCESS = complete (ADR-0072) — the split the owner explicitly praised
  in the render. -->
  <footer class="border-t border-border px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
  <div class="mx-auto flex max-w-reading flex-col gap-2.5">
  <div class="flex items-center gap-2.5">
  <button
  class="flex h-12 shrink-0 items-center justify-center gap-1.5 rounded-xl border border-border-strong bg-surface-raised px-4 text-sm font-semibold transition-colors hover:bg-surface-sunken disabled:opacity-40"
  data-test="cook-previous"
  :disabled="isFirst"
  @click="prev"
  >
  <ChevronLeft :size="18" aria-hidden="true" />
  Previous
  </button>
  <button
  v-if="!isLast"
  class="flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-brand px-5 text-[15px] font-bold text-on-brand transition-[background-color,transform] hover:bg-brand-strong active:scale-[0.98] active:bg-brand-strong"
  data-test="cook-next"
  @click="next"
  >
  Next step
  <ChevronRight :size="18" aria-hidden="true" />
  </button>
  <!-- Finish cooking is a COMPLETION, not a start intent: it fills the
  `success` family while every start intent on this surface (Start
  cooking, Next) stays tomato — ADR-0072's colour split, one filled
  intent per surface with the colours doing the distinguishing. -->
  <button
  v-else
  class="flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-success px-5 text-[15px] font-semibold text-on-success transition-[background-color,transform,filter] hover:brightness-95 active:scale-[0.98]"
  data-test="finish"
  aria-label="Finish cooking and mark as cooked"
  @click="finishCooked"
  >
  Finish
  <PartyPopper :size="18" aria-hidden="true" />
  </button>
  </div>
  <!-- Mark as cooked is reachable from ANY step; on the last step
  Finish above IS the mark, so there is never a second button
  offering the same action (ADR-0034). A session records ONE
  cook: after the mid-cook mark the button reports that and
  stops inviting a second one. -->
  <button
  v-if="!isLast"
  class="flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-success/25 bg-success/8 text-sm font-semibold text-success transition-colors hover:bg-success/12 disabled:opacity-60"
  data-test="mark-cooked"
  aria-label="Mark as cooked"
  :disabled="sessionRecorded"
  @click="markCookedEarly"
  >
  <Check :size="16" aria-hidden="true" />
  {{ sessionRecorded ? 'Marked as cooked' : 'Mark as cooked' }}
  </button>
  </div>
  </footer>
  </div>

  <!-- Post-cook prompt (ADR-0083): the Finish completion raises it over
  the still-mounted session. Done/scrim/Escape -> /history via
  onPostCookDone; Undo restores the prior and keeps the session open. -->
  <PostCookPrompt
  v-if="postCookOpen && sessionCooked"
  :variant-id="props.id"
  @done="onPostCookDone"
  @undo="onPostCookUndo"
  />
</template>
