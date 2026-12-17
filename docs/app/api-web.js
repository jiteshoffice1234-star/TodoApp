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

// ---- Pomodoro (state machine mirrors main.js) ----
var pomoState={ remainingSeconds:25*60, totalSeconds:25*60, focusSeconds:25*60, isRunning:false, isBreak:false, isStopped:true, sessionCount:0, skipBreaks:false, currentTodoId:null, todoTitle:null };
var pomoEndsAt=0, pomoInterval=null;

function sendPomodoroState(){
  if(pomoFrame) post(pomoFrame,{chan:"pomo",type:"state",state:pomoState});
  listeners.pomSync.forEach(function(cb){ try{ cb(pomoState); }catch(e){} });
}
function startPomoTimer(){
  if(pomoInterval) clearInterval(pomoInterval);
  pomoState.isRunning=true;
  if(!pomoEndsAt) pomoEndsAt=Date.now()+pomoState.remainingSeconds*1000;
  pomoInterval=setInterval(function(){
    var remain=Math.max(0, Math.ceil((pomoEndsAt-Date.now())/1000));
    if(remain!==pomoState.remainingSeconds){ pomoState.remainingSeconds=remain; sendPomodoroState(); }
    if(remain<=0){ clearInterval(pomoInterval); pomoInterval=null; pomoComplete(); }
  },250);
}
function pausePomoTimer(){
  if(pomoInterval){ clearInterval(pomoInterval); pomoInterval=null; }
  if(pomoEndsAt) pomoState.remainingSeconds=Math.max(0, Math.ceil((pomoEndsAt-Date.now())/1000));
  pomoEndsAt=0; pomoState.isRunning=false;
}
function pomoComplete(){
  if(pomoInterval){ clearInterval(pomoInterval); pomoInterval=null; }
  pomoEndsAt=0; pomoState.isRunning=false;
  if(!pomoState.isBreak){
    pomoState.sessionCount++;
    if(pomoState.skipBreaks){ pomoState.isBreak=false; pomoState.remainingSeconds=pomoState.focusSeconds; pomoState.totalSeconds=pomoState.focusSeconds; }
    else{ pomoState.isBreak=true; var bm=(pomoState.sessionCount%4===0)?15:5; pomoState.remainingSeconds=bm*60; pomoState.totalSeconds=bm*60; }
  } else { pomoState.isBreak=false; pomoState.remainingSeconds=pomoState.focusSeconds; pomoState.totalSeconds=pomoState.focusSeconds; }
  pomoState.isStopped=false;
  startPomoTimer();
  sendPomodoroState();
  sendNotification("Pomodoro", pomoState.isBreak?"Break time! 🍅":"Focus time! 🎯");
}
function pomoCommand(cmd){
  if(cmd && cmd.indexOf("start:")===0){
    var parts=cmd.split(":");
    var mins=Math.max(1,parseInt(parts[1],10)||25);
    pomoState.focusSeconds=mins*60;
    pomoState.skipBreaks=parts[2]==="1";
    pomoState.isBreak=false; pomoState.isStopped=false;
    pomoState.remainingSeconds=pomoState.focusSeconds; pomoState.totalSeconds=pomoState.focusSeconds;
    pomoEndsAt=0;
    startPomoTimer();
  } else if(cmd==="toggle"){
    if(pomoState.isRunning) pausePomoTimer(); else startPomoTimer();
  } else if(cmd==="skip"){
    pomoComplete();
  } else if(cmd==="stop"){
    pausePomoTimer();
    pomoState.isStopped=true; pomoState.isBreak=false;
  }
  sendPomodoroState();
}
function openPomodoro(){
  if(!pomoWin){
    var made=makeWin("fx-pomo","Floating Pomodoro · drag to move","pomodoro.html",320,478,"pomodoroPos",500);
    pomoWin=made.win; pomoFrame=made.frame;
    pomoFrame.addEventListener("load",function(){
      post(pomoFrame,{chan:"pomo",type:"theme",theme:lastTheme});
      post(pomoFrame,{chan:"pomo",type:"state",state:pomoState});
    });
  }
  pomoWin.style.display="block";
  pomodoroActiveFlag=true;
  sendPomodoroState();
  return Promise.resolve(true);
}
function closePomodoro(){
  pomodoroActiveFlag=false;
  if(pomoWin){ pomoWin.style.display="none"; }
  fire("pomClosed");
  return Promise.resolve();
}
function getPomodoroState(){
  var s={}; for(var k in pomoState) s[k]=pomoState[k];
  s.active=pomodoroActiveFlag;
  return Promise.resolve(s);
}
function resizePomodoro(w,h){
  if(!pomoWin) return;
  pomoWin.style.width=w+"px";
  pomoFrame.style.height=h+"px";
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
