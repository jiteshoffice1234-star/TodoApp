/* Unit tests for the Phase 2 Electron wiring: the unified engine
   (docs/app/timer-engine.js) runs in the main process and
   src/timer-legacy-adapter.js maps it onto the legacy floating-pill shape
   and commands. Run: node test/timer-adapter.test.js */
"use strict";
const { createTimerEngine } = require("../docs/app/timer-engine.js");
const adapter = require("../src/timer-legacy-adapter.js");

let NOW = 1700000000000;
function memStorage() { const m = {}; m._m = m; return { get: (k) => (k in m ? m[k] : null), set: (k, v) => { m[k] = v; } }; }
function newEngine(store) { return createTimerEngine({ storage: store || memStorage(), now: () => NOW }); }
let passed = 0, failed = 0;
function ok(cond, name) { if (cond) passed++; else { failed++; console.log("FAIL:", name); } }
const L = (e, extra) => adapter.legacyState(e.getState(), extra);

// 1. idle mapping
let e = newEngine(); e.load();
let st = L(e);
ok(st.isStopped === true && st.isBreak === false && st.isRunning === false, "idle flags");
ok(st.remainingSeconds === 3000 && st.totalSeconds === 3000 && st.focusSeconds === 3000, "idle shows profile focus length (50m)");

// 2. start (main's start:X path) + adapter fields
e.startFocus({ minutes: 25 });
st = L(e);
ok(st.isRunning && !st.isBreak && !st.isStopped, "focus running flags");
ok(st.remainingSeconds === 1500 && st.totalSeconds === 1500, "focus 25m mapped");
ok(st.awaiting === null, "no awaiting on start");

// 3. wall-clock progress + pause/resume via legacy toggle
NOW += 60000; e.tick();
st = L(e);
ok(st.remainingSeconds === 1440, "1m elapsed -> 24:00");
adapter.translateCommand("toggle", e);
st = L(e);
ok(!st.isRunning, "toggle pauses");
NOW += 120000; // paused time must not count
adapter.translateCommand("toggle", e);
NOW += 24 * 60000; e.tick(); // 1 + 24 running minutes >= 25 target
st = L(e);
ok(st.sessionCount === 1, "focus completed and counted");
ok(st.isBreak === true && st.isRunning === true, "auto-cycle into break");

// 4. legacy skip during break records skipped and starts the next focus
NOW += 60000; // the break has real elapsed time before it is skipped
adapter.translateCommand("skip", e);
const afterSkip = e.getState();
ok(afterSkip.awaiting === null, "break_skip awaiting resolved");
ok(afterSkip.mode === "focus" && afterSkip.running === true, "skip on break -> next focus started");

// 5. stop records interrupted and goes idle
NOW += 60000; // give the focus real elapsed time so the stop is recordable
adapter.translateCommand("stop", e);
st = L(e);
ok(st.isStopped === true, "stop -> idle");
const sessions = e.getSessions(50);
ok(sessions.length >= 3 && sessions.some(s => s.status === "interrupted"), "stop records an interrupted session");
ok(!e.getState().awaiting, "no awaiting left after stop");

// 6. skip during focus completes early with real elapsed
e.startFocus({ minutes: 10 });
NOW += 60000;
adapter.translateCommand("skip", e);
st = L(e);
ok(st.sessionCount === 2, "early finish counted");
ok(st.isBreak === true, "advance to break after finished focus");

// 7. skipBreaksStep: break under the legacy flag is skipped, next focus starts
ok(adapter.skipBreaksStep(e) === true, "skipBreaksStep fired on running break");
st = L(e);
ok(st.isBreak === false && st.isRunning === true, "next focus auto-started");
const skippedBreak = e.getSessions(50)[0];
ok(skippedBreak && skippedBreak.status === "skipped" && skippedBreak.mode === "break", "break recorded as skipped");

// 8. manual entry + edit + delete through engine ops
const before = e.getSessions(50).length;
const manual = e.addManualEntry({ minutes: 30, mode: "focus" });
ok(manual && manual.status === "manual", "manual entry created");
ok(e.getSessions(50).length === before + 1, "manual entry stored");
e.updateSession(manual.id, { elapsedMinutes: 45, note: "edited" });
const edited = e.getSessions(50).filter(x => x.id === manual.id)[0];
ok(edited && edited.elapsedMs === 45 * 60000 && edited.note === "edited", "session edit applied");
e.deleteSession(manual.id);
ok(e.getSessions(50).length === before, "session delete applied");

// 9. persistence: a fresh engine resumes the running phase from the same storage
const store = memStorage();
const e9 = createTimerEngine({ storage: store, now: () => NOW });
e9.load();
e9.startFocus({ minutes: 50, todoId: "t7" });
NOW += 5 * 60000;
const e2 = createTimerEngine({ storage: store, now: () => NOW });
e2.load();
ok(e2.getState().mode === "focus" && e2.getState().running === true, "fresh engine resumes running focus");
ok(Math.abs(e2.getState().elapsedMs - 5 * 60000) < 1500, "elapsed survives restart via timestamps");
ok(e2.getState().todoId === "t7", "todo attachment survives");

// 10. awaiting interrupt from reset resolves via toggle-continue
const e3 = newEngine(); e3.load();
e3.startFocus({ minutes: 20 });
NOW += 30000;
e3.reset(); // records interrupted + awaiting
ok(e3.getState().awaiting && e3.getState().awaiting.type === "interrupt", "reset creates interrupt awaiting");
adapter.translateCommand("toggle", e3);
ok(e3.getState().mode === "focus" && e3.getState().running && e3.getState().awaiting === null, "legacy toggle continues the interrupted focus");

// 11. CSV export helper: columns, rounding and escaping
const { buildSessionsCsv, csvCell } = adapter;
const sample = [
  { id: "s1", startedAt: 1700000000000, endedAt: 1700001800000, mode: "focus", kind: null, status: "complete", elapsedMs: 25 * 60000, targetMs: 25 * 60000, todoId: "t7", note: "plain" },
  { id: "s2", startedAt: 1700000900000, endedAt: 1700001200000, mode: "manual", kind: null, status: "manual", elapsedMs: 45 * 60000, targetMs: 0, todoId: null, note: 'has "quotes", commas' }
];
const csv = buildSessionsCsv(sample);
ok(csv.split("\r\n")[0] === "id,started_at,ended_at,mode,kind,status,elapsed_minutes,target_minutes,todo_id,note", "csv header");
ok(csv.includes("s1,2023-11-14T22:13:20.000Z,2023-11-14T22:43:20.000Z,focus,,complete,25,25,t7,plain"), "csv row fields");
ok(csv.includes('"has ""quotes"", commas"'), "csv escaping of quotes and commas");
ok(csv.endsWith("\r\n"), "csv newline terminated");
ok(csvCell(null) === "" && csvCell(5) === "5", "csvCell edge cases");
ok(buildSessionsCsv([]).startsWith("id,"), "empty export keeps header");

// 12. profile switching through the engine ops the floating panel uses
const e4 = newEngine(); e4.load();
const p2 = e4.addProfile({ name: "Deep", focusMinutes: 90 });
ok(p2 && p2.name === "Deep" && p2.focusMinutes === 90, "addProfile creates and returns the profile");
e4.startFocus({ minutes: 20 });
NOW += 60000; // real elapsed so the switch records the interrupted focus
ok(e4.setActiveProfile(p2.id) === "confirm", "switch while running asks for confirmation");
ok(e4.getState().activeProfileId !== p2.id, "not switched while awaiting confirmation");
e4.confirmProfileSwitch(true);
ok(e4.getState().activeProfileId === p2.id, "confirmed switch applied");
ok(e4.getSessions(5).some(s => s.status === "interrupted"), "interrupted focus recorded on confirmed switch");
const e5 = newEngine(); e5.load();
const p3 = e5.addProfile({ name: "Sprint", focusMinutes: 15 });
e5.startFocus({ minutes: 10 });
NOW += 30000;
ok(e5.setActiveProfile(p3.id) === "confirm" && e5.confirmProfileSwitch(false) === undefined, "declined switch keeps the original");
ok(e5.getState().activeProfileId !== p3.id, "declined switch not applied");
ok(e5.getState().running === true, "declined switch leaves the timer running");


// 41. settings edits go through updateProfile on the ACTIVE profile
// (the engine reads phase lengths from profiles; the config map only seeds new profiles)
const e6 = newEngine(); e6.load();
e6.setConfig({ focusMinutes: 70 });
e6.startFocus({});
ok(e6.getState().targetMs === 50 * 60000, "setConfig alone does not change the phase length");
e6.reset();
if (e6.getState().awaiting) e6.resolveAwaiting("reset");
e6.updateProfile(e6.getState().activeProfileId, { focusMinutes: 70 });
ok(e6.getState().profiles[0].focusMinutes === 70, "updateProfile wrote the profile");
e6.startFocus({});
ok(e6.getState().targetMs === 70 * 60000, "updateProfile on the active profile changes the phase length (settings path)");

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
