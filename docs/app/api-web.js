/* TodoApp web shim: runs the real Electron renderer UI in any browser.
   Replaces the preload bridge (window.api) with browser equivalents:
   storage via localStorage, notifications via the Notification API, and the
   floating PiP / pomodoro windows as draggable in-page iframes. The pomodoro
   state machine mirrors main.js exactly (wall-clock anchored, 250ms tick,
   skip-breaks, long break every 4th session). */
(function(){
"use strict";

var DATA_KEY="todoapp-web-data";
var SETTINGS_KEY="todoapp-web-settings";
var pomodoroActiveFlag=false, pipOpenFlag=false;
var pipFrame=null, pipWin=null, pomoFrame=null, pomoWin=null;
var lastPipHtml="", lastTheme="light";
var listeners={ pipSync:[], pipClosed:[], pomClosed:[], pomSync:[] };

function fire(name){ (listeners[name]||[]).forEach(function(cb){ try{ cb(); }catch(e){} }); }

// ---- storage (localStorage instead of Electron's data file) ----
function getData(){ try{ return Promise.resolve(JSON.parse(localStorage.getItem(DATA_KEY)||"{}")); }catch(e){ return Promise.resolve({}); } }
function saveData(d){ try{ localStorage.setItem(DATA_KEY, JSON.stringify(d)); }catch(e){} return Promise.resolve(); }
function getSettings(){ try{ return Promise.resolve(JSON.parse(localStorage.getItem(SETTINGS_KEY)||"{}")); }catch(e){ return Promise.resolve({}); } }
function saveSettings(s){ try{ localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); }catch(e){} return Promise.resolve(); }

// ---- notifications & dialogs ----
document.addEventListener("pointerdown", function once(){
  try{ if(window.Notification && Notification.permission==="default") Notification.requestPermission(); }catch(e){}
  document.removeEventListener("pointerdown", once);
});
function sendNotification(title, body){
  try{
    if(window.Notification && Notification.permission==="granted"){
      new Notification(title, { body: body });
      return;
    }
  }catch(e){}
  var old=document.title;
  document.title="🔔 "+body;
  setTimeout(function(){ document.title=old; }, 6000);
}
function confirmDelete(msg){ return Promise.resolve(window.confirm(msg)); }

// ---- floating window helper (in-page, draggable) ----
var css=document.createElement("style");
css.textContent=
  ".fx-win{position:fixed;z-index:2147483000;box-shadow:0 10px 34px rgba(0,0,0,.5);border-radius:12px;overflow:hidden;background:#10131a}" +
  ".fx-bar{height:16px;background:#1c2230;color:#9aa4b8;font:10px/16px system-ui,sans-serif;padding:0 8px;cursor:move;user-select:none;white-space:nowrap;overflow:hidden}" +
  ".fx-win iframe{border:0;display:block;background:transparent}";
document.head.appendChild(css);

function makeWin(id, label, src, w, iframeH, posKey, defTopOffset){
  var win=document.createElement("div");
  win.className="fx-win"; win.id=id;
  var bar=document.createElement("div"); bar.className="fx-bar"; bar.textContent=label;
  var fr=document.createElement("iframe"); fr.src=src;
  fr.style.width="100%"; fr.style.height=iframeH+"px";
  win.appendChild(bar); win.appendChild(fr);
  document.body.appendChild(win);
  win.style.width=w+"px";
  var saved=null; try{ saved=JSON.parse(localStorage.getItem(posKey)||"null"); }catch(e){}
  if(saved && saved.length===2){ win.style.left=saved[0]+"px"; win.style.top=saved[1]+"px"; }
  else { win.style.left="16px"; win.style.top=Math.max(16, window.innerHeight-defTopOffset)+"px"; }
  bar.addEventListener("pointerdown", function(e){
    var sx=e.clientX-win.offsetLeft, sy=e.clientY-win.offsetTop;
    function mv(ev){ win.style.left=Math.max(0,ev.clientX-sx)+"px"; win.style.top=Math.max(0,ev.clientY-sy)+"px"; }
    function up(){
      document.removeEventListener("pointermove",mv);
      document.removeEventListener("pointerup",up);
      try{ localStorage.setItem(posKey, JSON.stringify([win.offsetLeft, win.offsetTop])); }catch(e){}
    }
    document.addEventListener("pointermove",mv);
    document.addEventListener("pointerup",up);
    e.preventDefault();
  });
  return {win:win, frame:fr};
}

function post(win, msg){ try{ if(win && win.contentWindow) win.contentWindow.postMessage(msg, location.origin); }catch(e){} }

// ---- PiP ticker pop-out ----
function openPip(){
  if(!pipWin){
    var made=makeWin("fx-pip","Pop Out Ticker · drag to move","pip.html",Math.min(680,Math.floor(window.innerWidth*0.92)),44,"pipPos",110);
    pipWin=made.win; pipFrame=made.frame;
    pipFrame.addEventListener("load",function(){
      post(pipFrame,{chan:"pip",type:"theme",theme:lastTheme});
      post(pipFrame,{chan:"pip",type:"content",html:lastPipHtml});
    });
  }
  pipWin.style.display="block";
  pipOpenFlag=true;
  fire("pipSync");
  return Promise.resolve(true);
}
function updatePip(html){ lastPipHtml=html||""; post(pipFrame,{chan:"pip",type:"content",html:lastPipHtml}); }
function closePip(){
  pipOpenFlag=false;
  if(pipWin){ pipWin.style.display="none"; }
  fire("pipClosed");
  return Promise.resolve();
}
function getPipState(){ return Promise.resolve(pipOpenFlag); }

// ---- Pomodoro: the ONE timer engine (docs/app/timer-engine.js) is the single
// source of truth for the whole web port. The floating frame renders state
// pushed from here; there is no second state machine anywhere. Wall-clock
// timestamps mean refresh, sleep and restart resume the exact elapsed time. ----
var engine = null, pomoInterval = null, lastPomoSig = "";
var engineStorage = {
  get: function (k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
};
function ensureEngine() {
  if (engine) return engine;
  if (typeof createTimerEngine !== "function") return null;
  engine = createTimerEngine({
    storage: engineStorage,
    onChange: function () { pushPomodoroState(); }
  });
  engine.load();
  // One-time migration: the old web shim's "skip breaks" preference becomes
  // auto-cycle off on the active profile (the engine default is auto-cycle on).
  try {
    var st0 = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    if (st0 && st0.skipBreaks === true) {
      engine.updateProfile(engine.getState().activeProfileId, { autoCycle: false });
      delete st0.skipBreaks;
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(st0));
    }
  } catch (e) {}
  startPomoTicker();
  pushPomodoroState();
  // Restore the floating pill when a session or prompt survives a reload;
  // stay closed on a plain idle so a deliberately closed window stays closed.
  try {
    var st = engine.getState();
    if (st && st.state && st.state !== "idle" && !document.getElementById("fx-pomo")) openPomodoro();
  } catch (e) {}
  return engine;
}
function startPomoTicker() {
  if (pomoInterval) return;
  pomoInterval = setInterval(function () {
    if (!engine) return;
    var st = engine.getState();
    if (st.running || st.awaiting) { engine.tick(); pushPomodoroState(); }
  }, 250);
}
function pomoSig(st) {
  return st.state + "|" + st.mode + "|" + st.kind + "|" + (st.awaiting && st.awaiting.type);
}
function pushPomodoroState() {
  if (!engine) return;
  var st = engine.getState();
  st.active = pomodoroActiveFlag;
  var sig = pomoSig(st);
  if (sig !== lastPomoSig) {
    var was = lastPomoSig.split("|");
    if (lastPomoSig && !st.awaiting) {
      if (was[1] === "focus" && st.mode === "break") sendNotification("Focus Timer", "Break time! ☕ Step away for a bit.");
      else if (was[1] === "break" && st.mode === "focus") sendNotification("Focus Timer", "Break over. Back to focus 🍅");
    }
    lastPomoSig = sig;
  }
  if (pomoFrame) post(pomoFrame, { chan: "pomo", type: "state", state: st });
  listeners.pomSync.forEach(function (cb) { try { cb(st); } catch (e) {} });
}
function runPomoOp(cmd) {
  var st = engine.getState();
  if (typeof cmd === "string" && cmd.indexOf("start:") === 0) {
    var parts = cmd.split(":");
    var mins = Math.max(1, parseInt(parts[1], 10) || 25);
    engine.startFocus({ minutes: mins });
    if (parts[2] === "1") engine.updateProfile(engine.getState().activeProfileId, { autoCycle: false });
    return;
  }
  if (typeof cmd === "string") {
    if (cmd === "toggle") { st.running ? engine.pause() : (st.mode ? engine.resume() : engine.startFocus()); }
    else if (cmd === "skip") { if (st.mode === "break") engine.skipBreak(); else if (st.mode) engine.reset(); }
    else if (cmd === "stop") { if (st.mode) engine.reset(); }
    else if (cmd === "finish") { if (st.mode) engine.finish(); }
    return;
  }
  if (!cmd || !cmd.op) return;
  switch (cmd.op) {
    case "focus": engine.startFocus({ minutes: cmd.minutes, todoId: cmd.todoId }); break;
    case "break": engine.startBreak(cmd.kind === "long" ? "long" : "short"); break;
    case "stopwatch": engine.startStopwatch({ todoId: cmd.todoId }); break;
    case "toggle": engine.startPauseToggle(); break;
    case "skip": if (st.mode === "break") engine.skipBreak(); else if (st.mode) engine.reset(); break;
    case "finish": if (st.mode) engine.finish(); break;
    case "reset": engine.reset(); break;
    case "stop": if (st.mode) engine.reset(); break;
    case "adjust": engine.adjustRemaining(cmd.delta || 0); break;
    case "resolve": engine.resolveAwaiting(cmd.choice); break;
    case "config": engine.setConfig(cmd.patch || {}); break;
    case "setShortcuts": engine.setShortcuts(cmd.patch || {}); break;
    case "updateProfile": engine.updateProfile(cmd.id || engine.getState().activeProfileId, cmd.patch || {}); break;
    case "confirmProfile": engine.confirmProfileSwitch(cmd.ok); break;
    case "profile:add": engine.addProfile(cmd.profile || {}); break;
    case "profile:activate": engine.setActiveProfile(cmd.id); break;
    case "session:update": engine.updateSession(cmd.id, cmd.patch || {}); break;
    case "session:delete": engine.deleteSession(cmd.id); break;
    case "manual:add": engine.addManualEntry({ minutes: cmd.minutes, note: cmd.note, todoId: cmd.todoId }); break;
  }
}
function pomoCommand(cmd) {
  if (!ensureEngine()) return;
  runPomoOp(cmd);
  pushPomodoroState();
}
function openPomodoro() {
  if (!pomoWin) {
    var made = makeWin("fx-pomo", "Floating Pomodoro · drag to move", "pomodoro.html", 320, 565, "pomodoroPos", 545);
    pomoWin = made.win; pomoFrame = made.frame;
    pomoFrame.addEventListener("load", function () {
      post(pomoFrame, { chan: "pomo", type: "theme", theme: lastTheme });
      var st = engine ? engine.getState() : null;
      if (st) { st.active = pomodoroActiveFlag; post(pomoFrame, { chan: "pomo", type: "state", state: st }); }
    });
  }
  pomoWin.style.display = "block";
  pomodoroActiveFlag = true;
  ensureEngine();
  return Promise.resolve(true);
}
function closePomodoro() {
  pomodoroActiveFlag = false;
  if (pomoWin) { pomoWin.style.display = "none"; }
  fire("pomClosed");
  return Promise.resolve();
}
function getPomodoroState() {
  if (!ensureEngine()) return Promise.resolve({ active: pomodoroActiveFlag });
  var st = engine.getState();
  st.active = pomodoroActiveFlag;
  return Promise.resolve(st);
}
function resizePomodoro(w, h) {
  if (!pomoWin) return;
  pomoWin.style.width = w + "px";
  pomoFrame.style.height = h + "px";
}
// Page unload never records an interruption: the wall-clock engine and the load
// reconciliation own persistence. A refresh resumes seamlessly; a long absence is
// reconciled by timestamp math on next load (crossed finish -> silent complete,
// 2h+ -> missed prompt).
// The floating frame asks the parent's engine (the single source of truth)
// for data that is not part of the live state, e.g. the session list.
function pomoQuery(d) {
  if (!ensureEngine()) return;
  var reqId = d.reqId;
  function answer(data) {
    post(pomoFrame, { chan: "pomo", type: "result", reqId: reqId, data: data });
  }
  if (d.q === "sessions") {
    getData().then(function (ud) {
      var titles = {};
      var todos = (ud && ud.todos) || [];
      for (var i = 0; i < todos.length; i++) if (todos[i] && todos[i].id != null) titles[todos[i].id] = todos[i].title || todos[i].text || "";
      answer({ sessions: engine.getSessions(50), total: engine.getSessions().length, todoTitles: titles });
    });
  } else if (d.q === "allSessions") {
    // Full history, newest first: backs CSV export, the print sheet and the
    // history tab's "show older" paging. The capped 50-row "sessions" query
    // stays for the default view.
    getData().then(function (ud) {
      var titles = {};
      var todos = (ud && ud.todos) || [];
      for (var i = 0; i < todos.length; i++) if (todos[i] && todos[i].id != null) titles[todos[i].id] = todos[i].title || todos[i].text || "";
      answer({ sessions: engine.getSessions(), todoTitles: titles });
    });
  } else if (d.q === "todos") {
    getData().then(function (ud) {
      var out = [];
      var todos = (ud && ud.todos) || [];
      for (var i = 0; i < todos.length; i++) if (todos[i] && todos[i].id != null) out.push({ id: todos[i].id, title: todos[i].title || todos[i].text || "" });
      answer({ todos: out });
    });
  } else if (d.q === "stats") {
    answer({ stats: engine.getStats() });
  } else {
    answer(null);
  }
}
function applyThemeEverywhere(theme){
  lastTheme=theme||"light";
  post(pipFrame,{chan:"pip",type:"theme",theme:lastTheme});
  post(pomoFrame,{chan:"pomo",type:"theme",theme:lastTheme});
}

// ---- parent-side message bus (frames talk back here) ----
window.addEventListener("message", function(e){
  if(e.origin!==location.origin) return;
  var d=e.data||{};
  if(d.chan==="pip"){
    if(d.type==="close") closePip();
  } else if(d.chan==="pomo"){
    if(d.type==="command") pomoCommand(d.cmd);
    else if(d.type==="query") pomoQuery(d);
    else if(d.type==="close") closePomodoro();
    else if(d.type==="resize") resizePomodoro(d.w, d.h);
  }
});

window.api={
  getData:getData, saveData:saveData, getSettings:getSettings, saveSettings:saveSettings,
  sendNotification:sendNotification, confirmDelete:confirmDelete,
  openPip:openPip, closePip:closePip, updatePip:updatePip, updatePipTheme:applyThemeEverywhere, getPipState:getPipState,
  onPipSync:function(cb){ listeners.pipSync.push(cb); },
  onPipClosedByPip:function(cb){ listeners.pipClosed.push(cb); },
  openPomodoro:openPomodoro, closePomodoro:closePomodoro, getPomodoroState:getPomodoroState,
  onPomodoroSync:function(cb){ listeners.pomSync.push(cb); },
  onPomodoroClosedByWindow:function(cb){ listeners.pomClosed.push(cb); },
  onTheme:function(cb){ (listeners.theme=listeners.theme||[]).push(cb); },
  sendCommand:function(){}, resizeWindow:function(){}, onContent:function(){}
};
})();
