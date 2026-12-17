# Smart Productivity Timer — Implementation Map (Dec 17, 2026)

Build order for the master prompt "Upgrade the existing Todo App Pomodoro into a
comprehensive Smart Productivity Timer". This doc is the authoritative plan for all
implementations. Nothing here removes existing features; everything extends.

## Audit findings (read from code, Dec 17)

### Flutter (`lib/providers/pomodoro_provider.dart`, 172 lines; `lib/ui/screens/pomodoro_screen.dart`, 297 lines)
- Fixed constants only: work 25, short break 5, long break 15. No user-configurable durations.
- Tick-based countdown (`Timer.periodic`), no wall-clock math. Pauses are not persisted; app
  restart loses the running session entirely.
- `_onTimerComplete` saves a session ONLY when a focus completes AND a todo is attached
  (`pomodoro_sessions` insert). Interrupted/skipped time is never recorded. `sessionCount`
  is in-memory only.
- Screen has a task dropdown (pending todos), daily goal bar from `focusGoalMinutes`
  pref, circular progress. No floating overlay, no presets, no history UI, no stopwatch.
- Schema: `pomodoro_sessions(id, todoId, startedAt, durationMinutes, completed)`.

### Electron (`main.js` ~475-580, `pomodoro_preload.js`, `src/pomodoro.html`, 561 lines)
- Timer state lives in main process (`pomoState`), window is a floating frame, IPC
  commands start/pause/reset/resize/set-todo/sync-state, settings via get/save-settings.
- Same conceptual gaps: no stopwatch, no presets/profiles, no history/manual entries,
  no interruption prompts, no missed-session recovery, no stats.
- Data: JSON data file via loadData/saveData (todos + settings). Backup service exists for
  Flutter (JSON todos/categories); timer data is not in any backup.

### Web port (`docs/app/*`, this repo's GitHub Pages build)
- `docs/app/pomodoro.html` is the Electron floating window shell driven by a frame bridge;
  in the browser the bridge is a shim, so the floating timer has NO engine of its own.
- The web app's main window does not yet host a real timer either.

## Architecture decisions

1. ONE timer domain model, stated as a spec in `docs/timer-domain.md` (written during
   Phase 1): explicit state machine (idle, running/paused focus, running/paused break,
   running/paused stopwatch, awaiting-interruption, awaiting-missed-session), timestamp
   (wall clock) based progress, so elapsed time survives app close, sleep, restart.
2. Only one active timer across profiles; profile switch never starts a second timer.
3. Task integration uses existing todo IDs everywhere. No duplicate task stores.
4. Pomodoro defaults from the spec: focus 50, short break 10, daily target 12h
   (initial), long-break interval/duration configurable with NO forced defaults beyond
   migration-safe values; auto-cycling on by default (continuous 12h+ capable), pause
   at transitions when auto is off.
5. Persistence: web uses localStorage under a versioned key (schemaVersion, migrate-safe,
   512KB cap respected); Electron extends its JSON data file; Flutter migrates SQLite
   (add columns/tables only: pomodoro_config, timer_profiles, timer_presets,
   timer_sessions replacing/supersetting pomodoro_sessions — keep pomodoro_sessions rows,
   migrate them into timer_sessions on first run; never drop user data).
6. Backup: extend each platform's existing backup format with a `timer` section that is
   OPTIONAL on restore (old backups restore fine).
7. No DND anywhere. Notifications and sounds follow existing settings; browser
   permission-denied gets a plain how-to-enable message.

## Phases (mapped to nightly runs)

- Phase 0 (done): audit + this map.
- Phase 1 (web, first because it is live and Jitesh uses it): unified engine in
  `docs/app/` shared module (`timer-engine.js`, loaded by both the main window and the
  floating frame; floating frame remains the primary UI with compact/expanded modes and
  expandable sections: tasks, history, stats, settings, profiles, goals, distractions).
  Includes stopwatch mode, presets, profiles, manual entries, session editing/deletion
  with confirm, analytics (today/weekly/monthly, hourly timeline, task distribution,
  streaks, completed vs interrupted, longest session), CSV export (PDF via print sheet),
  keyboard shortcuts (space/r/s/f/+-/n/escape, disabled in inputs, customizable), mode
  switch confirmation, interruption prompts, 2h-absence prompt, missed-transition
  reconciliation, close confirmation, window position/size persistence, dark/light.
- Phase 2: Electron parity. Engine in main process (source of truth, timestamp-based),
  floating window upgraded with the same sections, always-on-top ONLY in compact mode,
  resizability + clamped bounds, sessions persisted into the JSON data file, backup
  extended.
- Phase 3: Flutter parity. Provider rewritten onto the same state machine and wall-clock
  engine, SQLite migration (pomodoro_sessions -> timer_sessions), full screen upgrade,
  Android floating overlay (system alert window where permitted) as the platform-
  appropriate equivalent of the desktop float, documented limits otherwise.
- Phase 4: verification. Run the 40-scenario checklist (spec section 23) on web in a real
  browser, on Electron if a build can run here, and on Flutter via `flutter analyze` and
  widget tests only if the toolchain is available here; report honestly what was actually
  tested vs what could not be run in this environment. Then the delivery report.

## Rules that apply to every nightly run working on this

- Small verified commits; every push followed by a live browser check of the web app.
- Never claim a platform was tested when it was not (this mirrors the demo-ticker
  incident: verify what you ship, in the shipped environment).
- Existing todos, task IDs, backups, themes, and settings must survive every migration.
- Interruption of focus ALWAYS asks (continue / break / reset). Skipping a break ALWAYS
  asks (start next focus / stay paused). Incomplete and skipped sessions are recorded
  with their status and actual elapsed time, and never counted as completed.
- Statistics recalculate from persisted records after every edit/delete.
