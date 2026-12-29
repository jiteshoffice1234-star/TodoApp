/* Unit tests for the wall-clock reconciliation paths (absence on load /
   wake): the silent reconcile when a short absence still crossed the
   finish, the backdated auto-cycle chain and its MAX_CHAIN cap, the
   2h-away missed prompt for phases that were still unfinished (stopwatch
   and long bounded phases), the drained prompt, no duplicate sessions, a
   paused phase ignoring away-time, and a persisted awaiting prompt
   surviving a reload untouched. Runs the REAL engine
   (docs/app/timer-engine.js) with an injected clock and in-memory storage.
   Run: node test/timer-reconcile.test.js */
"use strict";
const { createTimerEngine } = require("../docs/app/timer-engine.js");

let NOW = 1735400000000;
const MIN = 60000, HOUR = 60 * MIN;
function memStorage() { const m = {}; return { get: (k) => (k in m ? m[k] : null), set: (k, v) => { m[k] = v; } }; }
function reload(store) { NOW += 1; const e = createTimerEngine({ storage: store, now: () => NOW }); e.load(); return e; }
let passed = 0, failed = 0;
function ok(cond, name) { if (cond) passed++; else { failed++; console.log("FAIL:", name); } }
function uniq(sessions) { return new Set(sessions.map(s => s.id)).size === sessions.length; }

// 1. Idle reload touches nothing
{
  const store = memStorage();
  const e1 = createTimerEngine({ storage: store, now: () => NOW }); e1.load();
  const e2 = reload(store);
  ok(e2.getState().mode === null && !e2.getState().running && e2.getState().awaiting === null, "idle reload: stays idle, no prompt");
}

// 2. Short absence that crossed the finish (< 2h away): silent reconcile, no prompt
{
  const store = memStorage();
  const e1 = createTimerEngine({ storage: store, now: () => NOW }); e1.load();
  e1.startFocus({ minutes: 50 });
  NOW += 55 * MIN;                     // focus done at 50m, 5m past it
  const e2 = reload(store);
  const s = e2.getState();
  ok(s.awaiting === null, "short absence past finish: reconciled silently, no prompt");
  ok(s.mode === "break" && s.running, "auto-cycled into the break it was owed");
  const sess = e2.getSessions(10);
  ok(sess.filter(x => x.mode === "focus" && x.status === "complete").length === 1, "focus recorded complete exactly once");
  ok(uniq(sess), "no duplicate sessions after silent reconcile");
}

// 3. Bounded phase still unfinished after 2h+ away: missed prompt, interrupted record
{
  const store = memStorage();
  const e1 = createTimerEngine({ storage: store, now: () => NOW }); e1.load();
  e1.setConfig({ focusMinutes: 480 }); // an 8-hour focus
  e1.startFocus({ minutes: 480 });
  NOW += 10 * MIN; e1.tick();
  NOW += 2 * HOUR + 5 * MIN;           // away past the 2h line, only 2h15m elapsed
  const e2 = reload(store);
  const s = e2.getState();
  ok(s.awaiting && s.awaiting.type === "missed", "unfinished phase after 2h away: missed prompt");
  ok(s.awaiting.snapshot && s.awaiting.snapshot.mode === "focus" && s.awaiting.snapshot.remainingMs > 0, "missed snapshot keeps mode and remaining");
  ok(!s.running, "active cleared after the missed record");
  const sess = e2.getSessions(10);
  ok(sess.some(x => x.status === "interrupted"), "interrupted session recorded for the abandoned focus");
  ok(sess.length === 1 && uniq(sess), "exactly one session, no duplicates");
  e2.resolveAwaiting("focus");
  const s2 = e2.getState();
  ok(s2.mode === "focus" && s2.running && s2.awaiting === null, "missed resolved to focus starts a clean focus");
}

// 4. Stopwatch left running 2h+ away: same missed prompt
{
  const store = memStorage();
  const e1 = createTimerEngine({ storage: store, now: () => NOW }); e1.load();
  e1.startStopwatch();
  NOW += 2 * HOUR + 5 * MIN;
  const e2 = reload(store);
  const s = e2.getState();
  ok(s.awaiting && s.awaiting.type === "missed" && s.awaiting.snapshot && s.awaiting.snapshot.mode === "stopwatch", "stopwatch after 2h away: missed prompt names the stopwatch");
  ok(e2.getSessions(10).some(x => x.status === "interrupted"), "interrupted session recorded for the stopwatch");
  ok(!s.running, "stopwatch cleared after the missed record");
}

// 5. Long absence from a finished chain: backdated chain caps at MAX_CHAIN, drained prompt
{
  const store = memStorage();
  const e1 = createTimerEngine({ storage: store, now: () => NOW }); e1.load();
  e1.startFocus({ minutes: 50 });
  NOW += 50 * MIN + 60 * HOUR;         // 2.5 days away, ~50 full cycles owed
  const e2 = reload(store);
  const s = e2.getState();
  const sess = e2.getSessions(200);
  ok(s.awaiting && s.awaiting.type === "missed" && s.awaiting.snapshot && s.awaiting.snapshot.drained === true, "very long absence: drained prompt");
  ok(!s.running, "chain drained: nothing left running");
  ok(uniq(sess), "backdated chain records no duplicate session ids");
  const completes = sess.filter(x => x.status === "complete").length;
  ok(completes <= 49, "chain respects the sanity cap (got " + completes + ")");
  const ends = sess.map(x => x.endedAt).sort((a, b) => a - b);
  ok(ends[ends.length - 1] <= NOW, "no session ends after the return time");
}

// 6. Profile auto-cycle off (the settings checkbox path), focus finished during a 3h absence: complete recorded, chain stops, user asked
{
  const store = memStorage();
  const e1 = createTimerEngine({ storage: store, now: () => NOW }); e1.load();
  e1.updateProfile(e1.getState().activeProfileId, { autoCycle: false });
  e1.startFocus({ minutes: 50 });
  NOW += 10 * MIN; e1.tick();
  NOW += 3 * HOUR;                     // finished long ago, auto-cycle off
  const e2 = reload(store);
  const s = e2.getState();
  ok(s.awaiting && s.awaiting.type === "missed" && s.awaiting.snapshot && s.awaiting.snapshot.drained === true, "autoCycle off: drained missed prompt after the completed focus");
  ok(e2.getSessions(10).filter(x => x.mode === "focus" && x.status === "complete").length === 1, "the finished focus is still recorded");
  ok(!s.running, "nothing auto-starts with autoCycle off");
}

// 7. Paused phase across 2h: time away does not count, no prompt, phase resumes paused
{
  const store = memStorage();
  const e1 = createTimerEngine({ storage: store, now: () => NOW }); e1.load();
  e1.startFocus({ minutes: 50 });
  NOW += 5 * MIN; e1.pause();
  NOW += 3 * HOUR;                     // paused for 3h
  const e2 = reload(store);
  const s = e2.getState();
  ok(s.awaiting === null, "paused phase over a long gap: no missed prompt");
  ok(!s.running && s.mode === "focus", "phase stays paused on reload");
  ok(Math.round(s.remainingMs / MIN) === 45, "paused time away does not count (45m left)");
}

// 8. A persisted awaiting prompt survives reload untouched
{
  const store = memStorage();
  const e1 = createTimerEngine({ storage: store, now: () => NOW }); e1.load();
  e1.startFocus({ minutes: 50 });
  NOW += 10 * MIN;
  e1.reset();                          // records interrupted + awaiting
  const before = e1.getState().awaiting.type;
  const e2 = reload(store);
  const s = e2.getState();
  ok(s.awaiting && s.awaiting.type === before, "awaiting prompt survives reload untouched");
  ok(e2.getSessions(10).length === 1, "reload over a persisted awaiting adds no session");
}

console.log(passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
