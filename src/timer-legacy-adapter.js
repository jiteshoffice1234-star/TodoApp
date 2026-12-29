/* Smart Productivity Timer — legacy adapter (Electron Phase 2).
   The unified engine (docs/app/timer-engine.js) runs in the main process as
   the single source of truth. This module maps its state onto the shape the
   current floating pill (src/pomodoro.html) and main window already consume,
   and maps the legacy pill commands onto engine operations, so the shipped
   UI keeps working while the Phase 2 UI upgrade is built on top.
   No Electron imports here: the mapping is plain and unit-testable. */
"use strict";

function sec(ms) { return Math.max(0, Math.ceil(ms / 1000)); }

// Engine state -> legacy pomoState shape.
function legacyState(s, extra) {
  extra = extra || {};
  var idle = !s.mode;
  var isStopwatch = s.mode === "stopwatch";
  var focusMinutes = s.config && s.config.focusMinutes ? s.config.focusMinutes : 50;
  return {
    remainingSeconds: idle ? focusMinutes * 60 : (isStopwatch ? sec(s.elapsedMs) : sec(s.remainingMs)),
    totalSeconds: idle ? focusMinutes * 60 : (isStopwatch ? 0 : Math.round(s.targetMs / 1000)),
    focusSeconds: focusMinutes * 60,
    isRunning: !!s.running,
    isBreak: s.mode === "break",
    isStopped: idle,
    sessionCount: s.completedFocusCount || 0,
    distractions: s.distractions || 0,
    isStopwatch: isStopwatch,
    skipBreaks: !!extra.skipBreaks,
    currentTodoId: s.mode ? (s.todoId != null ? s.todoId : (extra.todoId != null ? extra.todoId : null)) : (extra.todoId != null ? extra.todoId : null),
    todoTitle: extra.todoTitle || null,
    // Phase 2 additions for the upgraded renderer:
    awaiting: s.awaiting || null,
    timerState: s.state,
    engineSchemaVersion: s.schemaVersion
  };
}

// Legacy pill command -> engine ops. The legacy UI has no prompt surfaces
// yet, so awaiting states are resolved with the choice that matches the
// button pressed (toggle=continue, reset/stop=abandon). The engine still
// records every incomplete session with its status: the data rule holds.
function translateCommand(command, engine) {
  var st = function () { return engine.getState(); };
  var aw;
  switch (command) {
    case "toggle":
      aw = st().awaiting;
      if (aw && aw.type === "break_skip") engine.resolveAwaiting("next_focus");
      else if (aw && aw.type === "interrupt") engine.resolveAwaiting("continue");
      else if (aw && aw.type === "missed") engine.resolveAwaiting("focus");
      else engine.startPauseToggle();
      break;
    case "reset":
      engine.reset();
      if (st().awaiting) engine.resolveAwaiting("reset");
      break;
    case "stop":
      engine.reset();
      if (st().awaiting) engine.resolveAwaiting("reset");
      break;
    case "skip":
      if (st().mode === "break") {
        engine.skipBreak();
        if (st().awaiting) engine.resolveAwaiting("next_focus");
      } else {
        engine.finish();
      }
      break;
    default:
      break;
  }
}

// Old "skip breaks" checkbox: a break that starts under this flag is
// recorded as skipped and the next focus begins right away.
function skipBreaksStep(engine) {
  var s = engine.getState();
  if (s.mode === "break" && s.running) {
    engine.skipBreak();
    if (engine.getState().awaiting) engine.resolveAwaiting("next_focus");
    return true;
  }
  return false;
}

module.exports = { legacyState: legacyState, translateCommand: translateCommand, skipBreaksStep: skipBreaksStep };

// ---------- CSV export (shared by the floating panel's Export button) ----------
// Pure helper so the unit tests can check escaping without Electron.
function csvCell(v) {
  if (v == null) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function buildSessionsCsv(sessions) {
  const head = ['id', 'started_at', 'ended_at', 'mode', 'kind', 'status', 'elapsed_minutes', 'target_minutes', 'todo_id', 'note', 'distractions'];
  const lines = [head.join(',')];
  (sessions || []).forEach(function (s) {
    lines.push([
      s.id,
      new Date(s.startedAt).toISOString(),
      s.endedAt ? new Date(s.endedAt).toISOString() : '',
      s.mode, s.kind || '', s.status,
      Math.round(s.elapsedMs / 60000),
      s.targetMs ? Math.round(s.targetMs / 60000) : '',
      s.todoId || '', s.note || '', s.distractions || 0
    ].map(csvCell).join(','));
  });
  return lines.join('\r\n') + '\r\n';
}

module.exports = { legacyState, translateCommand, skipBreaksStep, buildSessionsCsv, csvCell };
