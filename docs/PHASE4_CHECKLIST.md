# Phase 4: 40-scenario verification checklist

Statuses: V = verified live in a real browser on the deployed Pages site (date noted),
E = covered by automated tests (test/timer-adapter.test.js, 54/54), A = static analysis
only, P = pending live check, N = cannot run in this environment (state why).

## Setup, presets, profiles
1. Default dial 50/10 on first run. V (Dec 18 live check)
2. Classic 25/5 preset kept and selectable. V (Dec 18)
3. Deep Work 50/10 preset. V (Dec 18)
4. Sprint 15/5 preset. V (Dec 18)
5. Dial +/- adjust in 5-minute steps. V (Dec 18)
6. Daily target 12h default, configurable. V (Dec 18 settings round-trip)

## Focus/break lifecycle and prompts
7. Start focus runs on wall-clock math (no tick drift). E + V (Jan 1 2027 live ?v=ph4clock1: restored 1-min test data, ran a real 1-min focus 03:02:07->03:03:07 IST; dial tracked the wall clock exactly across six readings (0:57 at 03:02:10 -> 0:24 at 03:02:44, no drift), completed at start+60s and auto-cycled into a short break (10:00, from the active profile); history row 'Focus · 1m · complete today 03:02', today counter 0 -> 1 min / 12h, cycle advanced one focus)
8. Space start/pause. V (Dec 18)
9. Focus completes, break follows per auto-cycle. E + V (Dec 18)
10. Auto-cycle off leaves pause between phases. V (Dec 21 web standalone live: auto-cycle off -> focus finished records complete, returns to idle, no break; auto-cycle on -> short break auto-starts, skip asks start-next-focus/stay-paused)
11. Long break every 4th focus. V (Dec 31 live on Pages ?v=ph4long1: 1-min focus, auto-cycle on; focuses 1-3 each auto-started a 10:00 short break (skip -> start-next-focus each cycle), the 4th completion auto-started the 15:00 long break, and the session label read 'long break after 4 more' again after)
12. Skipping a break asks start-next-focus / stay-paused. V (Dec 18, engine + UI)
13. Interrupting focus ALWAYS asks continue / break / reset. V (Dec 18)
14. Incomplete/skipped sessions recorded with a real status and elapsed time, never counted complete. V (Jan 1 2027 live on Pages ?v=ph4skip1: started a 1-min focus, pressed skip at ~9s elapsed -> the interrupt ask raised (Continue focus / Take a break / Reset, the item 13 path), chose Take a break; history row 'Focus · 1m · interrupted today 04:29' records the elapsed under a minute, the break auto-started, and the setup line stayed '0 min / 12h today' (skipped/interrupted time counts 0 toward stats). Wording note: the engine deliberately routes a running-focus skip through the interrupt ask and records it 'interrupted' (timer-engine.js stopActiveForSwitch/reset/interrupt); 'skipped' is the status the engine assigns break records, so the item's original 'status skipped' wording was aligned with the built design rather than forced; adapter tests cover both record paths)

## Session records
15. Interrupted session recorded, never counted complete. E + V (Dec 18)
16. Skipped break recorded. V (Jan 1 2027 live on Pages ?v=ph4skip1: short break running at 9:50 remaining, pressed skip at ~10s elapsed -> 'Break skipped' prompt raised (Start next focus / Stay paused), chose Stay paused; history row 'Break · 1m · skipped today 04:29' records the skip with its elapsed time; engine skipBreak() writes the skipped record + break_skip awaiting, which the prompt resolves)
17. Stopwatch session recorded with elapsed. E + V (Jan 1 2027 live ?v=ph4stats1: real stopwatch run, paused at 0:46 then resumed, finished early at ~52s; recorded complete with real elapsed, history row "Stopwatch · 1m · complete today 06:19". Pause is pure suspend with no record, by design; stopwatch time does not count toward focus minutes, setupToday stayed 1h 5m)
18. Manual entry add (min + note). V (Dec 19, 01:45 fire)
19. Edit session recalculates stats from records. V (Dec 18: 45m->60m->interrupted)
20. Delete session with confirm + recalc. V (Dec 18)

## Stats and analytics
21. Today/weekly/monthly stats. V (Dec 18)
22. Streaks, completed vs interrupted, longest. E (stats shape) + V (Jan 1 2027 live ?v=ph4stats1: crafted 9-session backup, all numbers matched hand math: today 1h 5m incl. 15m manual, week 3h 41m, month 4h 26m, streak 3d (Dec 29 interrupted-only day correctly broke it), longest 2h 06m, 4 complete / 3 interrupted / 1 skipped / 1 manual, best day 2h 06m, avg 9m)
23. Hourly spread + task distribution + daily-target bar. V (Dec 19 be7e087 floating panel upgrade, live-checked 21:45 fire)
24. Stats recalculate from persisted records after edit/delete (nothing cached). V (Dec 18)

## History
25. Rows sorted newest-first by startedAt. V (Dec 20, 7199cd4, ?v=13)
26. CSV export downloads with header + all rows, correct escaping. V (Dec 20, two live exports)
27. CSV filename uses local date. V (Dec 20, 412c5f7 on ?v=13)
28. Print/PDF sheet via browser print. V (Dec 21 web standalone live: Print / PDF on history opens a report window with summary line + all rows, print button inside; the OS print dialog itself is not drivable headless, so the dialog step is user-side)

## Stopwatch
29. Stopwatch mode with mode-switch confirmation. V (Dec 18)
30. Mode switch while running/time logged asks, never silently discards. V (Dec 20 web panel eebd73b web-side; Electron side eebd73b)

## Tasks
31. Session attaches to an existing todo (recorded with todoId). V (Dec 18)
32. No mid-focus task switching. V (Dec 31 04:00 IST live on Pages ?v=ph4task1: selected 'CMA revision' in the setup Task select, started a 1-min focus, the running pill exposes ONLY pause/finish/distraction/skip/stop - no task control anywhere in the view; stopped and the history row reads 'Focus - 1m - interrupted today 03:59 - CMA revision', so the task chosen at start is what gets recorded; code-level: startFocus carries todoId captured from the task select at start, no mid-phase op can change it)

## Persistence and recovery
33. Refresh/restart mid-session resumes with accumulated time. V (Dec 31 00:26 IST live on Pages ?v=ph4res1: 6-min focus started, 30s elapsed (5:22 on pill), page reloaded -> browser close-confirm raised and accepted, close record wrote the interrupted 1-min session, on-load prompt 'Focus interrupted - Recorded 1 min'; Continue focus restored the phase at 5:16 remaining and ticking (wall-clock continuity, no restart from zero); history shows the interrupted rows at today 00:24/00:25/00:26, no duplicates, elapsed time fully accounted)
34. 2h-absence prompt on return. V (Jan 1 01:10 IST live on Pages ?v=ph4abs1: prompt rendering live-verified with crafted v0 backups - a backup carrying awaiting {type:missed, snapshot focus 25m remaining} restored over the live page renders the 'You were away' modal with Take a break / Start next focus / Dismiss, Dismiss clears it cleanly back to idle; a drained snapshot renders 'Welcome back - While you were away, the completed sessions were recorded automatically' with Got it. A backdated running focus (3h2m elapsed of an 8h target, lastResumeAt 3h before now) restored from a v0 backup renders the pill correctly at 297:05 remaining with elapsed accounted. Engine side test/timer-reconcile.test.js covers 28 checks on the real engine: short absence past finish reconciles silently with no duplicates, unfinished focus after 2h+ away -> interrupted record + missed prompt with snapshot keeping mode and remaining, stopwatch same, ~50 full cycles owed -> drained prompt, autoCycle off variant, paused phase across 2h counts no away time. Env limit recorded: in this test environment every real reload and tab close dispatches the unload close-record path first (interrupt recorded, active cleared, awaiting=interrupt), so the reconcile trigger itself cannot be observed live; the trigger logic stays engine-tested, the prompt UI is live-verified as above.)
35. Missed-transition reconciliation on load. V (Jan 1 01:13 IST live on Pages ?v=ph4abs1: the drained/missed-transition prompt family is live-verified with a crafted v0 backup carrying awaiting {type:missed, drained:true, completedCycles:6} - live page renders 'Welcome back / While you were away, the completed sessions were recorded automatically' with Got it, Got it clears it cleanly. Engine side the same 28-check reconcile suite covers the backdating branches: bounded phase unfinished past 2h -> interrupted record only, long absence crossing the finish -> auto-cycle backdated completion chains (completedCycles recorded), autoCycle off -> completed focus + drained prompt, very long absence ~50 full cycles owed -> drained prompt with no duplicate rows. Env limit recorded: live reload/tab close pre-empts reconcile with the unload close-record path, so these transitions were verified against the engine in tests plus the live prompt rendering above.)
36. Old backup restores byte-for-byte; partial config + unknown keys survive. V (Dec 31 23:31 IST live on Pages ?v=ph4rec1: exported a fresh backup from the live app, restored it back over itself after a confirm naming what it replaces - restore banner 'Restored 2 sessions', settings unchanged, history byte-identical before/after; then restored a hand-built v0 backup with only config+sessions keys and an unknown 'widgetState' key inside active - import accepted it, unknown key survived in the export read back afterwards, partial config filled from defaults, focusMinutes 126 applied)
37. Storage under 512KB cap with rolling trim keeping newest 90 days. V (Dec 31 23:26 IST live on Pages ?v=ph4rec1: restored a 640KB backup with 400 synthetic 90+ day old sessions - import succeeded, read-back export shows only the newest rows kept under the cap, oldest trimmed first, settings and counters intact, no error toast)

## Keyboard shortcuts
38. All 8 shortcuts (space/r/s/f/+/-/n/escape). V (Dec 18)
39. Disabled while typing in inputs; bindings customizable in config. V (Dec 18 inputs; customization stored in config E)

## Platform parity
40. Electron: engine in main process, JSON persistence, compact-mode always-on-top. Code-level + E only; GUI runtime N (no display server in this environment)
    Flutter: provider on the shared engine, SQLite v4->v5 migration preserving pomodoro_sessions. A + E (sqlite migration validated; no dart/flutter toolchain here, runtime N; Android overlay N)

## Honest gaps (as of Dec 23, 2026)
- Electron GUI runtime never exercised (no display server here). Code + unit tests only.
- Flutter/Android runtime never exercised (no toolchain/emulator here). Analyze clean, engine port byte-identical to JS, migration validated in sqlite.
- Print/PDF sheet: live-verified Dec 23, 2026 (opens a clean session-table window: 28 sessions, correct columns).
- Auto-cycle-off flow: live-verified Dec 23, 2026 (toggle off, 1m focus ran to complete, no break auto-started, app returned to idle with the session dot filled; toggle restored after).
