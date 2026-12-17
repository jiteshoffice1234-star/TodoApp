/* Bridge for the pip / pomodoro pages when they run inside the web port's
   in-page iframes: forwards their API calls to the parent page and delivers
   content, state and theme pushed by the parent. Same objects the Electron
   preload exposes (window.pipApi / window.pomodoroApi). */
(function(){
"use strict";
var cbs={};
var KIND=(/pomodoro\.html$/.test(location.pathname)) ? "pomo" : "pip";

function lsGet(k){ try{ return JSON.parse(localStorage.getItem(k)||"{}"); }catch(e){ return {}; } }
function lsSet(k,v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){} }
function send(msg){ try{ parent.postMessage(Object.assign({chan:KIND}, msg), "*"); }catch(e){} }

window.addEventListener("message", function(e){
  var d=e.data||{};
  if(d.chan!==KIND) return;
  if(KIND==="pip"){
    if(d.type==="content" && cbs.content) cbs.content(d.html);
    if(d.type==="theme" && cbs.theme) cbs.theme(d.theme);
  } else {
    if(d.type==="state" && cbs.state) cbs.state(d.state);
    if(d.type==="theme" && cbs.theme) cbs.theme(d.theme);
  }
});

if(KIND==="pip"){
  window.pipApi={
    onContent:function(cb){ cbs.content=cb; },
    onTheme:function(cb){ cbs.theme=cb; },
    closePip:function(){ send({type:"close"}); }
  };
} else {
  window.pomodoroApi={
    onState:function(cb){ cbs.state=cb; },
    onTheme:function(cb){ cbs.theme=cb; },
    closePomodoro:function(){ send({type:"close"}); },
    sendCommand:function(cmd){ send({type:"command", cmd:cmd}); },
    resizeWindow:function(w,h){ send({type:"resize", w:w, h:h}); },
    getSettings:function(){ return Promise.resolve(lsGet("todoapp-web-settings")); },
    saveSettings:function(s){ lsSet("todoapp-web-settings", s||{}); return Promise.resolve(); }
  };
}
})();
