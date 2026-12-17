# Timer Domain Spec (Smart Productivity Timer)

Single source of truth for the timer state machine shared by all three platforms
(web `docs/app/timer-engine.js`, Electron main process, Flutter provider). Phase 1
implements this for the web app; Phases 2-3 port the same machine.

## State machine

States:

| state                 | meaning |
|-----------------------|---------|
| `idle`                | nothing set up, nothing running |
| `focus_running`       | focus counting down (wall clock) |
| `focus_paused`        | focus stopped mid-way, resumable |
| `break_running`       | short or long break counting down |
| `break_paused`        | break stopped mid-way, resumable |
| `stopwatch_running`   | free count-up timer running |
| `stopwatch_paused`    | stopwatch stopped mid-way, resumable |
| `awaiting_interrupt`  | a focus was interrupted; UI must ask continue / break / reset |
| `awaiting_break_skip` | a break was skipped; UI must ask start next focus / stay paused |
| `awaiting_missed`     | user was away >= 2h during a phase; UI must ask what to do with the missed time |

Only one active timer exists, ever. Switching profiles while a timer runs is a
mode-switch action and always asks for confirmation first.

## Wall clock is the engine

No tick-driven countdown is the source of truth. Active state persists:

```
{ mode: focus|break|stopwatch, kind: short|long|null, running: bool,
  startedAt: epoch ms of session start,
  lastResumeAt: epoch ms the current running span began,
  accumulatedMs: ms accumulated in paused spans before lastResumeAt,
  targetMs: phase target (0 for stopwatch),
  profileId, todoId }
```

elapsed = accumulatedMs + (running ? now - lastResumeAt : 0). Progress, display
and completion are all derived from this; a refresh, sleep or restart resumes the
exact elapsed time. UI renders from `getState()` on a 250 ms interval and never
owns timing truth.

## Transitions and prompts

- `start focus` from idle/paused/awaiting_* -> focus_running (new session record).
- `start break` (short/long) -> break_running.
- Focus ends (elapsed >= targetMs):
  - record session `complete` (status complete ONLY here or via explicit finish),
  - if auto-cycle on -> break starts automatically (long break every Nth focus);
    else -> pause at the transition with a suggestion.
- Interrupting focus ALWAYS asks. Interruption sources: reset button, window close,
  tab unload, 2h absence. The session is recorded with status `interrupted` and its
  real elapsed time, then the machine sits in `awaiting_interrupt` until the user
  picks continue (resume from the interrupted point), break (start a break), or
  reset (back to idle). Interrupted sessions never count as complete.
- Skipping a break ALWAYS asks: start next focus, or stay paused. The skipped break
  is recorded `skipped` with elapsed so far; never counted complete.
- 2h absence: on load or visibility return, if a phase has been unattended for
  >= 2h, reconcile (below) and enter `awaiting_missed`.
- Mode switch (focus<->stopwatch, profile switch) while anything runs or is paused
  asks for confirmation; the running session is recorded with its real status first.

## Missed-transition reconciliation

On wake-up with a stale running phase: if elapsed >= target, the phase completed
while away. Record it `complete` at its true end time, then advance exactly as an
attended completion would have (auto-cycle records the next phase too if IT also
completed while away, backdated, chaining until a phase is still running; otherwise
enter the transition state with the suggestion). If the phase had NOT finished, the
time away is recorded `interrupted` with its real elapsed and `awaiting_missed`
asks what to do. Never record duplicate sessions for one span.

## Session records

```
{ id, mode: focus|break|stopwatch|manual, todoId|null, profileId, note|null,
  startedAt, endedAt, elapsedMs, targetMs,
  status: complete|interrupted|skipped|manual }
```

Only `status === 'complete'` (and manual entries by explicit user entry) count as
completed time in stats. Editing or deleting a session recalculates all statistics
from the records; nothing is cached. Sessions live in storage under the 512 KB cap
with a rolling trim that never drops the newest 90 days.

## Persistence

Web: localStorage key `todoapp-timer-v1`, `schemaVersion: 1`, migrate-safe
(unknown fields preserved). Electron: JSON data file `timer` section. Flutter:
SQLite `timer_sessions` superset table, `pomodoro_sessions` rows migrated on
first run, never dropped. Config, profiles and presets carry only migration-safe
defaults: focus 50, short break 10, long break 15 every 4th focus, daily target
12h, auto-cycle on, and the Classic 25/5 preset kept as an option. Every value is
user-configurable; nothing is forced later.

## Keyboard shortcuts (web + Electron)

`space` start/pause, `r` reset, `s` skip, `f` finish/complete current phase,
`+`/`-` one-minute adjustments to the remaining time, `n` new manual entry,
`escape` close dialogs. Disabled while typing in any input. Customizable bindings
stored in config; defaults above.
