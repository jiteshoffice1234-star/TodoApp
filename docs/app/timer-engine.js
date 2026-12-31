/* Smart Productivity Timer — unified engine (web Phase 1).
   Spec: docs/timer-domain.md. ONE wall-clock state machine, shared by the
   main window and the floating frame. Storage and clock are injected, so the
   same module runs in the browser (localStorage, Date.now) and in tests.
   No timers of its own: the UI calls tick(now) on its render interval and the
   engine derives all progress from timestamps, so refresh, sleep and restart
   resume the exact elapsed time. */
(function (global) {
"use strict";

var STORAGE_KEY = "todoapp-timer-v1";
var SCHEMA_VERSION = 1;
var ABSENCE_MS = 2 * 60 * 60 * 1000;          // 2h unattended -> reconcile + prompt
var SESSION_BUDGET_BYTES = 512 * 1024;        // schema cap the plan sets for web
var TRIM_KEEP_MS = 90 * 24 * 60 * 60 * 1000;  // newest 90 days are never trimmed
var MAX_CHAIN = 48;                           // sanity cap on missed-transition chains

var DEFAULT_CONFIG = {
  focusMinutes: 50,
  shortBreakMinutes: 10,
  longBreakMinutes: 15,
  longBreakEvery: 4,
  dailyTargetMinutes: 720,   // 12h initial default, user-configurable
  autoCycle: true
};

var DEFAULT_SHORTCUTS = {
  startPause: "Space", reset: "r", skip: "s", finish: "f",
  plus: "+", minus: "-", newEntry: "n", distraction: "d", escape: "Escape"
};

var DEFAULT_PRESETS = [
  { id: "preset_classic", name: "Classic 25/5", focusMinutes: 25, breakMinutes: 5 },
  { id: "preset_deep", name: "Deep Work 50/10", focusMinutes: 50, breakMinutes: 10 },
  { id: "preset_sprint", name: "Sprint 15/5", focusMinutes: 15, breakMinutes: 5 }
];

function uid(prefix) {
  return prefix + "_" + Date.now().toString(36) + "_" + Math.floor(Math.random() * 1e9).toString(36);
}
function intOr(v, lo, hi, fallback) {
  var n = parseInt(v, 10);
  if (isNaN(n)) n = fallback;
  if (n < lo) n = lo;
  if (n > hi) n = hi;
  return n;
}
function dayStart(t) { var d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }

function defaultProfile() {
  return {
    id: "profile_default", name: "Default",
    focusMinutes: DEFAULT_CONFIG.focusMinutes,
    shortBreakMinutes: DEFAULT_CONFIG.shortBreakMinutes,
    longBreakMinutes: DEFAULT_CONFIG.longBreakMinutes,
    longBreakEvery: DEFAULT_CONFIG.longBreakEvery,
    dailyTargetMinutes: DEFAULT_CONFIG.dailyTargetMinutes,
    autoCycle: DEFAULT_CONFIG.autoCycle
  };
}

function createTimerEngine(opts) {
  opts = opts || {};
  var storage = opts.storage;
  var nowFn = opts.now || function () { return Date.now(); };
  var onChange = opts.onChange || function () {};
  var data = null;
  var sessionSeq = 0;

  // ---------- change notification ----------
  var notifying = false;
  function notify() {
    if (notifying) return; // never re-enter from an onChange that mutates
    notifying = true;
    try { onChange(getState()); } catch (e) {}
    notifying = false;
  }

  // ---------- persistence ----------
  function save() {
    trimSessions();
    try { storage.set(STORAGE_KEY, data); } catch (e) { /* quota: keep running in memory */ }
  }
  function trimSessions() {
    var cutoff = nowFn() - TRIM_KEEP_MS;
    var kept = [], dropped = 0, i;
    for (i = 0; i < data.sessions.length; i++) {
      var s = data.sessions[i];
      if (s.startedAt >= cutoff || kept.length < 200) kept.push(s); else dropped++;
    }
    data.sessions = kept;
    if (dropped) return;
    // Still over budget? Drop oldest beyond the 90-day window until it fits.
    try {
      while (JSON.stringify(data).length > SESSION_BUDGET_BYTES && data.sessions.length > 200) {
        data.sessions.shift();
      }
    } catch (e) {}
  }
  function migrate(raw) {
    if (!raw || typeof raw !== "object") raw = {};
    var d = {
      schemaVersion: SCHEMA_VERSION,
      config: {}, profiles: [], presets: [],
      activeProfileId: null, completedFocusCount: 0,
      active: null, awaiting: null, sessions: [], extra: {}
    };
    // Unknown top-level keys survive migration untouched.
    for (var k in raw) if (!(k in d)) d.extra[k] = raw[k];
    var c = raw.config || {};
    for (var ck in DEFAULT_CONFIG) d.config[ck] = c[ck] !== undefined ? c[ck] : DEFAULT_CONFIG[ck];
    d.config.focusMinutes = intOr(d.config.focusMinutes, 1, 8 * 60, 50);
    d.config.shortBreakMinutes = intOr(d.config.shortBreakMinutes, 1, 4 * 60, 10);
    d.config.longBreakMinutes = intOr(d.config.longBreakMinutes, 1, 8 * 60, 15);
    d.config.longBreakEvery = intOr(d.config.longBreakEvery, 1, 24, 4);
    d.config.dailyTargetMinutes = intOr(d.config.dailyTargetMinutes, 0, 24 * 60, 720);
    d.config.autoCycle = d.config.autoCycle !== false;
    d.shortcuts = {};
    var sc = raw.shortcuts || (raw.config && raw.config.shortcuts) || {};
    for (var sk in DEFAULT_SHORTCUTS) d.shortcuts[sk] = typeof sc[sk] === "string" ? sc[sk] : DEFAULT_SHORTCUTS[sk];
    d.profiles = Array.isArray(raw.profiles) && raw.profiles.length ? raw.profiles : [defaultProfile()];
    d.profiles.forEach(function (p) {
      p.id = p.id || uid("profile");
      p.focusMinutes = intOr(p.focusMinutes, 1, 8 * 60, d.config.focusMinutes);
      p.shortBreakMinutes = intOr(p.shortBreakMinutes, 1, 4 * 60, d.config.shortBreakMinutes);
      p.longBreakMinutes = intOr(p.longBreakMinutes, 1, 8 * 60, d.config.longBreakMinutes);
      p.longBreakEvery = intOr(p.longBreakEvery, 1, 24, d.config.longBreakEvery);
      p.dailyTargetMinutes = intOr(p.dailyTargetMinutes, 0, 24 * 60, d.config.dailyTargetMinutes);
      p.autoCycle = p.autoCycle !== false;
    });
    d.activeProfileId = d.profiles.some(function (p) { return p.id === raw.activeProfileId; })
      ? raw.activeProfileId : d.profiles[0].id;
    d.presets = Array.isArray(raw.presets) && raw.presets.length ? raw.presets : DEFAULT_PRESETS.slice();
    d.completedFocusCount = intOr(raw.completedFocusCount, 0, 1e9, 0);
    if (raw.active && raw.active.mode && raw.active.startedAt) {
      var a = raw.active;
      d.active = {
        mode: (a.mode === "break" || a.mode === "stopwatch") ? a.mode : "focus",
        kind: a.kind === "long" ? "long" : (a.mode === "break" ? "short" : null),
        running: !!a.running,
        startedAt: a.startedAt,
        lastResumeAt: a.lastResumeAt || 0,
        accumulatedMs: a.accumulatedMs || 0,
        targetMs: a.targetMs > 0 ? a.targetMs : (a.mode === "stopwatch" ? 0 : d.config.focusMinutes * 60000),
        profileId: a.profileId || d.activeProfileId,
        todoId: a.todoId != null ? a.todoId : null
      };
    }
    if (raw.awaiting && (raw.awaiting.type === "interrupt" || raw.awaiting.type === "missed" || raw.awaiting.type === "break_skip")) {
      d.awaiting = raw.awaiting;
    }
    d.sessions = Array.isArray(raw.sessions) ? raw.sessions.filter(function (s) {
      return s && s.startedAt && s.mode;
    }) : [];
    return d;
  }
  function load() {
    var raw = null;
    try { raw = storage.get(STORAGE_KEY); } catch (e) {}
    data = migrate(raw);
    reconcileOnLoad();
    return getState();
  }

  // ---------- derived ----------
  function profile() {
    var i;
    for (i = 0; i < data.profiles.length; i++) if (data.profiles[i].id === data.activeProfileId) return data.profiles[i];
    return data.profiles[0];
  }
  function elapsedOf(a, t) {
    return (a.accumulatedMs || 0) + (a.running ? Math.max(0, t - a.lastResumeAt) : 0);
  }
  function stateName() {
    var a = data.active;
    if (data.awaiting) return "awaiting";
    if (!a) return "idle";
    if (a.mode === "focus") return a.running ? "focus_running" : "focus_paused";
    if (a.mode === "break") return a.running ? "break_running" : "break_paused";
    return a.running ? "stopwatch_running" : "stopwatch_paused";
  }

  // ---------- session records ----------
  function recordSession(a, t, status, opts) {
    opts = opts || {};
    var el = opts.elapsedMs != null ? opts.elapsedMs : Math.round(elapsedOf(a, t));
    // Skipped sessions are recorded even at zero elapsed: the skip itself is
    // the record the history and prompts are built from.
    if (el < 1000 && status !== "manual" && status !== "skipped") return null;
    var s = {
      id: uid("s"),
      mode: a.mode, kind: a.kind || null, todoId: a.todoId != null ? a.todoId : null,
      profileId: a.profileId, note: opts.note || null,
      startedAt: opts.startedAt != null ? opts.startedAt : a.startedAt,
      endedAt: opts.endedAt != null ? opts.endedAt : t,
      elapsedMs: el, targetMs: a.targetMs || 0,
      distractions: (a.distractions || []).length,
      status: status
    };
    data.sessions.push(s);
    return s;
  }

  // ---------- phase transitions ----------
  function clearActive() { data.active = null; }
  function beginPhase(mode, kind, targetMs, todoId, backdateMs) {
    var t = nowFn();
    var start = backdateMs ? t - backdateMs : t;
    data.active = {
      mode: mode, kind: kind || null, running: true,
      startedAt: start, lastResumeAt: start,
      accumulatedMs: 0, targetMs: targetMs,
      profileId: data.activeProfileId,
      todoId: todoId != null ? todoId : null,
      distractions: []
    };
    data.awaiting = null;
    save(); notify();
  }
  function stopActiveForSwitch(t) {
    // A mode switch or new start while a session exists records it first with
    // its real status; never silently discards time.
    var a = data.active;
    if (!a) return;
    var el = elapsedOf(a, t);
    if (el >= 1000) {
      recordSession(a, t, a.mode === "break" ? "skipped" : "interrupted");
      if (a.mode === "focus") { /* interrupted focus does not advance the cycle */ }
    }
    clearActive();
    data.awaiting = null;
  }
  function startFocus(opts) {
    opts = opts || {};
    if (data.active) stopActiveForSwitch(nowFn());
    var p = opts.profileId ? (data.profiles.filter(function (x) { return x.id === opts.profileId; })[0] || profile()) : profile();
    if (opts.profileId && p.id !== data.activeProfileId) data.activeProfileId = p.id;
    var mins = opts.minutes != null ? intOr(opts.minutes, 1, 8 * 60, p.focusMinutes) : p.focusMinutes;
    beginPhase("focus", null, mins * 60000, opts.todoId != null ? opts.todoId : null, opts.backdateMs);
  }
  function startBreak(kind) {
    if (data.active) stopActiveForSwitch(nowFn());
    var p = profile();
    var mins = kind === "long" ? p.longBreakMinutes : p.shortBreakMinutes;
    beginPhase("break", kind === "long" ? "long" : "short", mins * 60000, null);
  }
  function startStopwatch(opts) {
    opts = opts || {};
    if (data.active) stopActiveForSwitch(nowFn());
    beginPhase("stopwatch", null, 0, opts.todoId != null ? opts.todoId : null);
  }
  function pause() {
    var a = data.active;
    if (!a || !a.running) return;
    var t = nowFn();
    a.accumulatedMs += Math.max(0, t - a.lastResumeAt);
    a.running = false; a.lastResumeAt = 0;
    save(); notify();
  }
  function resume() {
    var a = data.active;
    if (!a || a.running) return;
    a.running = true; a.lastResumeAt = nowFn();
    save(); notify();
  }
  function startPauseToggle() {
    var a = data.active;
    if (!a) { startFocus(); return; }
    if (a.running) pause(); else resume();
  }
  function adjustRemaining(deltaMinutes) {
    var a = data.active;
    if (!a || a.mode === "stopwatch") return;
    var t = nowFn();
    var el = elapsedOf(a, t);
    var target = Math.max(60000, a.targetMs + deltaMinutes * 60000);
    // Keep elapsed frozen at what it is; move the target line only.
    a.targetMs = target;
    if (a.running) { a.accumulatedMs = el; a.lastResumeAt = t; }
    if (el >= target) { completePhase(); return; }
    save(); notify();
  }

  function completeCurrent(status, opts) {
    var a = data.active;
    if (!a) return null;
    var t = nowFn();
    var s = recordSession(a, t, status, opts);
    var wasFocus = a.mode === "focus";
    clearActive();
    data.awaiting = null;
    if (wasFocus && (status === "complete" || status === "manual")) data.completedFocusCount++;
    save();
    return { session: s, wasFocus: wasFocus };
  }
  function advanceAfterFocus() {
    var p = profile();
    if (p.autoCycle) {
      var long = data.completedFocusCount % p.longBreakEvery === 0;
      beginPhase("break", long ? "long" : "short", (long ? p.longBreakMinutes : p.shortBreakMinutes) * 60000, null);
    } else {
      data.lastTransition = { from: "focus", to: p.autoCycle ? null : "break" };
      save(); notify();
    }
  }
  function advanceAfterBreak() {
    var p = profile();
    if (p.autoCycle) beginPhase("focus", null, p.focusMinutes * 60000, data.lastTodoId || null);
    else { data.lastTransition = { from: "break", to: "focus" }; save(); notify(); }
  }
  function completePhase() {
    var a = data.active;
    if (!a) return;
    var mode = a.mode;
    var res = completeCurrent("complete");
    if (!res) return;
    if (mode === "focus") advanceAfterFocus();
    else if (mode === "break") advanceAfterBreak();
    // Stopwatch: the time is recorded and the timer rests. No auto-cycle.
    else save(); notify();
  }
  function finish() { completePhase(); } // explicit "f": complete early, real elapsed recorded

  function skipBreak() {
    var a = data.active;
    if (!a || a.mode !== "break") return;
    var t = nowFn();
    recordSession(a, t, "skipped");
    clearActive();
    data.awaiting = { type: "break_skip" };
    save(); notify();
  }
  function reset() {
    var t = nowFn();
    var a = data.active;
    if (a) {
      if (a.mode === "focus" || a.mode === "stopwatch") {
        var snapshot = { mode: a.mode, remainingMs: a.targetMs > 0 ? Math.max(0, a.targetMs - elapsedOf(a, t)) : 0, elapsedMs: Math.round(elapsedOf(a, t)), todoId: a.todoId };
        recordSession(a, t, "interrupted");
        clearActive();
        data.awaiting = { type: "interrupt", snapshot: snapshot };
      } else {
        recordSession(a, t, "skipped");
        clearActive();
      }
    }
    save(); notify();
  }
  function interrupt(reason) {
    // Window close / unload / forced interruption mid-phase.
    var a = data.active;
    if (!a) { save(); return; }
    var t = nowFn();
    if (a.mode === "focus" || a.mode === "stopwatch") {
      var snapshot = { mode: a.mode, kind: a.kind, remainingMs: a.targetMs > 0 ? Math.max(0, a.targetMs - elapsedOf(a, t)) : 0, todoId: a.todoId, elapsedMs: Math.round(elapsedOf(a, t)), reason: reason || "close" };
      recordSession(a, t, "interrupted", { endedAt: t });
      clearActive();
      data.awaiting = { type: "interrupt", snapshot: snapshot };
    } else {
      recordSession(a, t, "skipped");
      clearActive();
    }
    save(); notify();
  }
  function resolveAwaiting(choice) {
    var aw = data.awaiting;
    if (!aw) return;
    if (aw.type === "interrupt") {
      if (choice === "continue") {
        if (aw.snapshot && aw.snapshot.mode === "stopwatch") {
          beginPhase("stopwatch", null, 0, aw.snapshot ? aw.snapshot.todoId : null, aw.snapshot.elapsedMs || 0);
        } else {
          var target = aw.snapshot && aw.snapshot.remainingMs > 0 ? aw.snapshot.remainingMs : profile().focusMinutes * 60000;
          beginPhase("focus", null, target, aw.snapshot ? aw.snapshot.todoId : null);
        }
      } else if (choice === "break") {
        data.awaiting = null;
        startBreak("short");
      } else { // reset
        data.awaiting = null;
        save(); notify();
      }
    } else if (aw.type === "break_skip") {
      if (choice === "next_focus") { data.awaiting = null; startFocus(); }
      else { data.awaiting = null; save(); notify(); } // stay paused (idle)
    } else if (aw.type === "missed") {
      if (choice === "break") { data.awaiting = null; startBreak("short"); }
      else if (choice === "focus") { data.awaiting = null; startFocus(); }
      else { data.awaiting = null; save(); notify(); }
    }
  }

  // ---------- reconciliation on load / wake ----------
  function reconcileOnLoad() {
    var a = data.active;
    if (!a) return; // a persisted awaiting prompt survives reload untouched
    var t = nowFn();
    var away = a.running ? Math.max(0, t - a.lastResumeAt) : 0;
    var el = elapsedOf(a, t);
    if (a.running && away >= ABSENCE_MS) { reconcileMissed(a, t, el); return; }
    if (a.running && a.targetMs > 0 && el >= a.targetMs) {
      // short absence that still crossed the finish: reconcile silently
      completePhase();
    }
  }
  function reconcileMissed(a, t, el) {
    if (a.targetMs > 0 && el >= a.targetMs) {
      // Phase finished while away: record complete at the true end time, then
      // advance exactly as an attended completion would, backdated, chaining
      // while phases completed during the gap.
      var chains = 0;
      var cursorEnd = a.lastResumeAt + Math.max(0, a.targetMs - a.accumulatedMs);
      recordSession(a, cursorEnd, "complete", { endedAt: cursorEnd, elapsedMs: a.targetMs - a.accumulatedMs });
      if (a.mode === "focus") data.completedFocusCount++;
      var nextMode = a.mode === "focus" ? "break" : "focus";
      while (chains++ < MAX_CHAIN) {
        var p = profile();
        if (nextMode === "break") {
          if (!p.autoCycle) break;
          var long = data.completedFocusCount % p.longBreakEvery === 0;
          var mins = long ? p.longBreakMinutes : p.shortBreakMinutes;
          var target = mins * 60000;
          var gap = t - cursorEnd;
          if (gap >= target) {
            var fakeA = { mode: "break", kind: long ? "long" : "short", targetMs: target, accumulatedMs: 0, running: false, startedAt: cursorEnd, todoId: null, profileId: data.activeProfileId };
            recordSession(fakeA, cursorEnd + target, "complete", { endedAt: cursorEnd + target, elapsedMs: target });
            cursorEnd += target;
            nextMode = "focus";
          } else {
            beginPhase("break", long ? "long" : "short", target, null, t - cursorEnd);
            data.awaiting = { type: "missed", snapshot: { resumed: true } };
            return;
          }
        } else {
          if (!p.autoCycle) break;
          var ftarget = p.focusMinutes * 60000;
          var fgap = t - cursorEnd;
          if (fgap >= ftarget) {
            var fakeF = { mode: "focus", kind: null, targetMs: ftarget, accumulatedMs: 0, running: false, startedAt: cursorEnd, todoId: null, profileId: data.activeProfileId };
            recordSession(fakeF, cursorEnd + ftarget, "complete", { endedAt: cursorEnd + ftarget, elapsedMs: ftarget });
            data.completedFocusCount++;
            cursorEnd += ftarget;
            nextMode = "break";
          } else {
            beginPhase("focus", null, ftarget, null, t - cursorEnd);
            data.awaiting = { type: "missed", snapshot: { resumed: true } };
            return;
          }
        }
      }
      clearActive();
      data.awaiting = { type: "missed", snapshot: { drained: true } };
      save(); notify();
      return;
    }
    // Incomplete phase after 2h away: record what happened and ask.
    var snapshot = {
      mode: a.mode, todoId: a.todoId,
      elapsedMs: Math.round(el),
      remainingMs: a.targetMs > 0 ? Math.max(0, a.targetMs - el) : 0
    };
    recordSession(a, t, "interrupted");
    clearActive();
    data.awaiting = { type: "missed", snapshot: snapshot };
    save(); notify();
  }

  // ---------- manual entries / session editing ----------
  function addManualEntry(opts) {
    opts = opts || {};
    var minutes = intOr(opts.minutes, 1, 24 * 60, 0);
    if (!minutes) return null;
    var t = nowFn();
    var at = opts.at != null ? opts.at : t;
    var s = {
      id: uid("s"), mode: "manual", kind: null,
      todoId: opts.todoId != null ? opts.todoId : null,
      profileId: data.activeProfileId, note: opts.note || null,
      startedAt: at - minutes * 60000, endedAt: at,
      elapsedMs: minutes * 60000, targetMs: 0, status: "manual"
    };
    data.sessions.push(s);
    save(); notify();
    return s;
  }
  function getSessions(limit) {
    var out = data.sessions.slice().sort(function (x, y) { return y.startedAt - x.startedAt; });
    return limit ? out.slice(0, limit) : out;
  }
  function updateSession(id, patch) {
    var i, s;
    for (i = 0; i < data.sessions.length; i++) if (data.sessions[i].id === id) { s = data.sessions[i]; break; }
    if (!s) return false;
    if (patch) {
      if (patch.elapsedMinutes != null) s.elapsedMs = Math.max(60000, Math.round(patch.elapsedMinutes * 60000));
      if (patch.todoId !== undefined) s.todoId = patch.todoId;
      if (patch.note !== undefined) s.note = patch.note;
      if (patch.startedAt != null) s.startedAt = patch.startedAt;
      if (patch.status !== undefined && ["complete", "interrupted", "skipped", "manual"].indexOf(patch.status) >= 0) s.status = patch.status;
    }
    save(); notify();
    return true;
  }
  function deleteSession(id) {
    var before = data.sessions.length;
    data.sessions = data.sessions.filter(function (s) { return s.id !== id; });
    var changed = data.sessions.length !== before;
    if (changed) { save(); notify(); }
    return changed;
  }

  // ---------- config, profiles, presets ----------
  function setConfig(patch) {
    if (!patch) return;
    for (var k in patch) if (k in data.config) data.config[k] = patch[k];
    data.config.focusMinutes = intOr(data.config.focusMinutes, 1, 8 * 60, 50);
    data.config.shortBreakMinutes = intOr(data.config.shortBreakMinutes, 1, 4 * 60, 10);
    data.config.longBreakMinutes = intOr(data.config.longBreakMinutes, 1, 8 * 60, 15);
    data.config.longBreakEvery = intOr(data.config.longBreakEvery, 1, 24, 4);
    data.config.dailyTargetMinutes = intOr(data.config.dailyTargetMinutes, 0, 24 * 60, 720);
    save(); notify();
  }
  function setShortcuts(patch) {
    if (!patch) return;
    for (var k in patch) if (k in data.shortcuts && typeof patch[k] === "string") data.shortcuts[k] = patch[k];
    save(); notify();
  }
  function addProfile(p) {
    p = p || {};
    var np = {
      id: uid("profile"), name: p.name || "Profile " + (data.profiles.length + 1),
      focusMinutes: intOr(p.focusMinutes, 1, 8 * 60, data.config.focusMinutes),
      shortBreakMinutes: intOr(p.shortBreakMinutes, 1, 4 * 60, data.config.shortBreakMinutes),
      longBreakMinutes: intOr(p.longBreakMinutes, 1, 8 * 60, data.config.longBreakMinutes),
      longBreakEvery: intOr(p.longBreakEvery, 1, 24, data.config.longBreakEvery),
      dailyTargetMinutes: intOr(p.dailyTargetMinutes, 0, 24 * 60, data.config.dailyTargetMinutes),
      autoCycle: p.autoCycle !== false
    };
    data.profiles.push(np);
    save(); notify();
    return np;
  }
  function setActiveProfile(id) {
    if (!data.profiles.some(function (p) { return p.id === id; })) return false;
    if (data.active && data.active.profileId !== id && (data.active.running || data.active.accumulatedMs > 0)) {
      // The confirmation is the UI's job; remember the request.
      data.pendingProfileSwitch = id;
      save(); notify();
      return "confirm";
    }
    data.activeProfileId = id;
    data.pendingProfileSwitch = null;
    save(); notify();
    return true;
  }
  function confirmProfileSwitch(ok) {
    if (!data.pendingProfileSwitch) return;
    if (ok) {
      if (data.active) stopActiveForSwitch(nowFn());
      data.activeProfileId = data.pendingProfileSwitch;
    }
    data.pendingProfileSwitch = null;
    save(); notify();
  }
  function updateProfile(id, patch) {
    var i, p;
    for (i = 0; i < data.profiles.length; i++) {
      if (data.profiles[i].id !== id) continue;
      p = data.profiles[i];
      if (patch) {
        if (patch.name) p.name = String(patch.name).slice(0, 40);
        if (patch.focusMinutes != null) p.focusMinutes = intOr(patch.focusMinutes, 1, 8 * 60, p.focusMinutes);
        if (patch.shortBreakMinutes != null) p.shortBreakMinutes = intOr(patch.shortBreakMinutes, 1, 4 * 60, p.shortBreakMinutes);
        if (patch.longBreakMinutes != null) p.longBreakMinutes = intOr(patch.longBreakMinutes, 1, 8 * 60, p.longBreakMinutes);
        if (patch.longBreakEvery != null) p.longBreakEvery = intOr(patch.longBreakEvery, 1, 24, p.longBreakEvery);
        if (patch.dailyTargetMinutes != null) p.dailyTargetMinutes = intOr(patch.dailyTargetMinutes, 0, 24 * 60, p.dailyTargetMinutes);
        if (patch.autoCycle != null) p.autoCycle = patch.autoCycle !== false;
      }
      save(); notify();
      return true;
    }
    return false;
  }

  function savePreset(p) {
    p = p || {};
    var pr = { id: p.id || uid("preset"), name: p.name || "Preset", focusMinutes: intOr(p.focusMinutes, 1, 8 * 60, 50), breakMinutes: intOr(p.breakMinutes, 1, 4 * 60, 10) };
    var i, found = false;
    for (i = 0; i < data.presets.length; i++) if (data.presets[i].id === pr.id) { data.presets[i] = pr; found = true; }
    if (!found) data.presets.push(pr);
    save(); notify();
    return pr;
  }
  function deletePreset(id) {
    var before = data.presets.length;
    data.presets = data.presets.filter(function (p) { return p.id !== id; });
    if (data.presets.length !== before) { save(); notify(); return true; }
    return false;
  }

  // ---------- stats (always derived from the session records) ----------
  function focusMinutesOf(s) {
    // Only genuinely completed focus time and explicitly entered manual time
    // count toward productivity stats; interrupted and skipped never do.
    if (s.mode === "focus" && s.status === "complete") return s.elapsedMs / 60000;
    if (s.mode === "manual") return s.elapsedMs / 60000;
    return 0;
  }
  function dayKeyOf(t) { var d = new Date(t); return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate(); }
  function getStats(now) {
    now = now != null ? now : nowFn();
    var d0 = dayStart(now);
    var w0 = d0 - 6 * 86400000;        // last 7 days incl. today
    var m0 = dayStart(now) - 29 * 86400000; // last 30 days
    var perDay = {}, byHour = new Array(24), byTodo = {}, counts = { complete: 0, interrupted: 0, skipped: 0, manual: 0 };
    var i, longest = 0, todayMinutes = 0, weekMinutes = 0, monthMinutes = 0;
    for (i = 0; i < 24; i++) byHour[i] = 0;
    for (i = 0; i < data.sessions.length; i++) {
      var s = data.sessions[i];
      if (counts[s.status] !== undefined) counts[s.status]++;
      var mins = focusMinutesOf(s);
      if (s.elapsedMs > longest && (s.mode === "focus" || s.mode === "stopwatch") && s.status === "complete") longest = s.elapsedMs;
      if (mins <= 0) continue;
      var day = dayKeyOf(s.startedAt);
      perDay[day] = (perDay[day] || 0) + mins;
      if (s.startedAt >= d0) { todayMinutes += mins; byHour[new Date(s.startedAt).getHours()] += mins; }
      if (s.startedAt >= w0) weekMinutes += mins;
      if (s.startedAt >= m0) monthMinutes += mins;
      if (s.todoId != null) {
        byTodo[s.todoId] = byTodo[s.todoId] || { todoId: s.todoId, minutes: 0, sessions: 0 };
        byTodo[s.todoId].minutes += mins; byTodo[s.todoId].sessions++;
      }
    }
    // Streak: consecutive days with focus time, ending today (or yesterday if today is still empty).
    var streak = 0, cursor = d0;
    if (!(perDay[dayKeyOf(d0)] > 0)) cursor = d0 - 86400000;
    while (perDay[dayKeyOf(cursor)] > 0 && streak < 3650) { streak++; cursor -= 86400000; }
    var byHourOut = [];
    for (i = 0; i < 24; i++) if (byHour[i] > 0) byHourOut.push({ hour: i, minutes: Math.round(byHour[i]) });
    var byTodoOut = [];
    for (var tid in byTodo) byTodoOut.push({ todoId: byTodo[tid].todoId, minutes: Math.round(byTodo[tid].minutes), sessions: byTodo[tid].sessions });
    byTodoOut.sort(function (a, b) { return b.minutes - a.minutes; });
    return {
      todayMinutes: Math.round(todayMinutes),
      weekMinutes: Math.round(weekMinutes),
      monthMinutes: Math.round(monthMinutes),
      dailyTargetMinutes: profile().dailyTargetMinutes,
      counts: counts,
      longestSessionMs: longest,
      streakDays: streak,
      byHour: byHourOut,
      byTodo: byTodoOut,
      perDay: perDay
    };
  }

  function logDistraction() {
    var a = data.active;
    if (!a || a.mode !== "focus") return null;
    if (!a.distractions) a.distractions = [];
    if (a.distractions.length >= 99) return a.distractions.length;
    a.distractions.push({ at: nowFn() });
    save(); notify();
    return a.distractions.length;
  }

  // ---------- external surface ----------
  function getState() {
    var a = data.active;
    var t = nowFn();
    var el = a ? elapsedOf(a, t) : 0;
    var p = profile();
    var long = data.completedFocusCount % p.longBreakEvery === 0;
    return {
      state: stateName(),
      awaiting: data.awaiting,
      mode: a ? a.mode : null,
      kind: a ? a.kind : null,
      running: a ? !!a.running : false,
      startedAt: a ? a.startedAt : null,
      elapsedMs: Math.round(el),
      targetMs: a ? a.targetMs : 0,
      remainingMs: a && a.targetMs > 0 ? Math.max(0, a.targetMs - el) : 0,
      progress: a && a.targetMs > 0 ? Math.min(1, el / a.targetMs) : 0,
      todoId: a ? a.todoId : null,
      distractions: a ? (a.distractions || []).length : 0,
      activeProfileId: data.activeProfileId,
      profiles: data.profiles,
      presets: data.presets,
      config: data.config,
      shortcuts: data.shortcuts,
      completedFocusCount: data.completedFocusCount,
      nextBreakKind: long ? "long" : "short",
      pendingProfileSwitch: data.pendingProfileSwitch || null,
      lastTransition: data.lastTransition || null,
      storageKey: STORAGE_KEY,
      schemaVersion: SCHEMA_VERSION
    };
  }
  function tick(now) {
    var a = data.active;
    if (!a || !a.running) return false;
    var el = elapsedOf(a, now != null ? now : nowFn());
    if (a.targetMs > 0 && el >= a.targetMs) { completePhase(); return true; }
    return false;
  }

  // ---------- backup export / import ----------
  function exportData() {
    // A full deep copy of the persisted state: schema, config, profiles,
    // presets, shortcuts and every session record. Safe to JSON.stringify.
    return JSON.parse(JSON.stringify(data));
  }
  function importData(raw) {
    // Restore a backup over the current state. Refuses while a phase is
    // running or a prompt is waiting, so a restore can never throw away a
    // live timer or an unanswered question. The raw object goes through the
    // same migrate() a fresh load uses, so old and partial backups restore
    // and unknown keys survive, exactly like the reload path.
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "not a timer backup file" };
    if (data.active) return { ok: false, error: "stop the running timer before restoring" };
    if (data.awaiting) return { ok: false, error: "answer the open prompt before restoring" };
    var migrated;
    try { migrated = migrate(raw); } catch (e) { return { ok: false, error: "backup could not be read" }; }
    if (!migrated || !Array.isArray(migrated.sessions)) return { ok: false, error: "backup could not be read" };
    data = migrated;
    save(); notify();
    return { ok: true, sessions: data.sessions.length };
  }

  var api = {
    load: load, tick: tick, getState: getState, getStats: getStats, getSessions: getSessions,
    startFocus: startFocus, startBreak: startBreak, startStopwatch: startStopwatch,
    pause: pause, resume: resume, startPauseToggle: startPauseToggle,
    finish: finish, skipBreak: skipBreak, reset: reset, interrupt: interrupt,
    resolveAwaiting: resolveAwaiting, adjustRemaining: adjustRemaining,
    logDistraction: logDistraction,
    addManualEntry: addManualEntry, updateSession: updateSession, deleteSession: deleteSession,
    setConfig: setConfig, setShortcuts: setShortcuts,
    addProfile: addProfile, setActiveProfile: setActiveProfile, confirmProfileSwitch: confirmProfileSwitch,
    updateProfile: updateProfile,
    savePreset: savePreset, deletePreset: deletePreset,
    exportData: exportData, importData: importData
  };
  return api;
}

global.createTimerEngine = createTimerEngine;
if (typeof module !== "undefined" && module.exports) module.exports = { createTimerEngine: createTimerEngine };
})(typeof window !== "undefined" ? window : globalThis);
