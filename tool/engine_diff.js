// Differential driver: runs a fixed scenario against the JS engine with an
// injected deterministic clock + in-memory storage, printing one JSON line per
// step. Paired with tool/engine_diff.dart; outputs must be identical.
const fs = require("fs");
const { createTimerEngine } = require("../docs/app/timer-engine.js");

const T0 = 1700000000000;
let clock = T0;
const now = () => clock;
const store = { m: {}, get(k) { return this.m[k]; }, set(k, v) { this.m[k] = v; } };
const labels = {};
let n = 0;
function norm(v, key) {
  if (Array.isArray(v)) return v.map((x) => norm(x));
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v)) {
      if ((k === "id" || k === "profileId") && typeof v[k] === "string" && v[k]) {
        if (!labels[v[k]]) labels[v[k]] = "ID" + (++n);
        o[k] = labels[v[k]];
      } else o[k] = norm(v[k], k);
    }
    return o;
  }
  return v;
}
const eng = createTimerEngine({ storage: store, now });
const lines = [];
function snap(name) {
  const s = eng.getState();
  const st = eng.getStats();
  lines.push(JSON.stringify({ name, state: { state: s.state, awaitingType: s.awaiting ? s.awaiting.type : null, mode: s.mode, kind: s.kind, running: s.running, targetMs: s.targetMs, elapsedMs: s.elapsedMs, remainingMs: s.remainingMs, todoId: s.todoId, activeProfileId: s.activeProfileId, completedFocusCount: s.completedFocusCount, nextBreakKind: s.nextBreakKind, focusMinutes: s.config.focusMinutes }, sessions: eng.getSessions().map((x) => ({ mode: x.mode, kind: x.kind, status: x.status, startedAt: x.startedAt, endedAt: x.endedAt, elapsedMs: x.elapsedMs, targetMs: x.targetMs, todoId: x.todoId, note: x.note })), stats: { today: st.todayMinutes, week: st.weekMinutes, month: st.monthMinutes, streak: st.streakDays, longest: st.longestSessionMs, counts: st.counts, target: st.dailyTargetMinutes } }));
}
eng.load(); snap("load");
clock = T0; eng.startFocus({ minutes: 50, todoId: 7 }); snap("start50");
clock = T0 + 600000; eng.tick(); snap("tick10m");
eng.pause(); snap("pause");
clock = T0 + 900000; eng.resume(); snap("resume");
clock = T0 + 3600000; eng.tick(); snap("complete->break");
clock = T0 + 3660000; eng.skipBreak(); snap("skipBreak");
eng.resolveAwaiting("next_focus"); snap("next_focus");
clock = T0 + 3662000; eng.reset(); snap("reset->awaiting");
eng.resolveAwaiting("continue"); snap("continue");
clock = T0 + 3800000; eng.adjustRemaining(5); snap("adjust+5");
eng.adjustRemaining(-100); snap("adjust-100");
eng.startStopwatch({ todoId: 9 }); snap("stopwatch");
clock = T0 + 3900000; eng.finish(); snap("stopwatch-finish");
eng.addManualEntry({ minutes: 30, todoId: 7, note: "x" }); snap("manual");
const first = eng.getSessions()[0].id;
eng.updateSession(first, { elapsedMinutes: 45, note: "y" }); snap("update-session");
eng.deleteSession(first); snap("delete-session");
const np = eng.addProfile({ name: "Night", focusMinutes: 90 }); snap("add-profile");
eng.setActiveProfile(np.id); snap("switch-idle");
clock = T0 + 4000000; eng.startFocus({}); snap("focus-90");
const res = eng.setActiveProfile("profile_default"); snap("switch-confirm:" + res);
eng.confirmProfileSwitch(true); snap("confirmed");
eng.setConfig({ focusMinutes: 9999 }); snap("config-clamp");
eng.setShortcuts({ startPause: "KeyP" }); snap("shortcuts");
eng.savePreset({ name: "Custom", focusMinutes: 30, breakMinutes: 3 }); snap("preset-save");
eng.deletePreset("preset_sprint"); snap("preset-del");
// absence path: fresh engine, same storage, 3h later while focus is running
clock = T0 + 3000000 + 3 * 3600000;
const eng2 = createTimerEngine({ storage: store, now });
eng2.load(); snap("load-after-3h-absence");
clock = T0 + 3000000 + 3 * 3600000 + 2 * 60000;
eng2.tick(); snap("tick-after");
const st2 = eng2.getStats();
lines.push(JSON.stringify({ name: "final", stats2: { today: st2.todayMinutes, counts: st2.counts, byHour: st2.byHour, streak: st2.streakDays } }));
fs.writeFileSync("/tmp/js_diff.jsonl", lines.join("\n") + "\n");
console.log("js steps:", lines.length);
