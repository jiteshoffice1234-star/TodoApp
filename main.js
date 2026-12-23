const { app, BrowserWindow, ipcMain, dialog, Notification, screen, Tray, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

const DATA_DIR = app.getPath('userData');
const DATA_FILE = path.join(DATA_DIR, 'todos.json');

// In-memory cache validated by the data file's mtime. loadData() used to
// read + JSON.parse the whole todos.json on EVERY access (every getSetting,
// saveSetting and timer-storage read — several times a second while the
// timer ticks), which is a standing hiccup on weaker PCs. Now unchanged
// files are served from memory; an external edit changes the mtime and
// forces a reload. Callers that mutate the returned object always follow
// with saveData(), which refreshes the cache.
let _dataCache = null;
let _dataCacheMtimeMs = -1;
function loadData() {
  try {
    const st = fs.statSync(DATA_FILE);
    if (_dataCache && st.mtimeMs === _dataCacheMtimeMs) return _dataCache;
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    _dataCache = parsed;
    _dataCacheMtimeMs = st.mtimeMs;
    return parsed;
  } catch (e) {
    if (e && e.code !== 'ENOENT') console.error('Error loading data:', e);
    _dataCache = null;
    _dataCacheMtimeMs = -1;
  }
  return { todos: [], tags: [], nextTodoId: 1, nextTagId: 1, deletedTodos: [], settings: {} };
}

let _lastBackupDay = '';
function saveData(data) {
  try {
    // One rolling daily backup of the whole data file (todos, settings and
    // the timer's sessions) before the first write of the day.
    const today = new Date().toISOString().slice(0, 10);
    if (_lastBackupDay !== today) {
      _lastBackupDay = today;
      try { if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, path.join(DATA_DIR, 'todos.backup.json')); } catch (e2) {}
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf-8');
    _dataCache = data;
    try { _dataCacheMtimeMs = fs.statSync(DATA_FILE).mtimeMs; } catch (e3) { _dataCacheMtimeMs = -1; }
  } catch (e) {
    console.error('Error saving data:', e);
  }
}
function saveSetting(key, value) {
  const d = loadData();
  if (!d.settings) d.settings = {};
  d.settings[key] = value;
  saveData(d);
}
function getSetting(key) {
  const d = loadData();
  return d.settings ? d.settings[key] : undefined;
}

// Process recurring todos
let mainWindow;
let pipWindow = null;
let cachedPipHtml = '';
let pomodoroWindow = null;
let forceQuit = false;
let tray = null;

// ---- Smart Productivity Timer (Phase 2): the unified engine runs here in
// the main process as the single source of truth, so the floating pill, the
// main window and future surfaces all render one wall-clock state machine.
// All progress derives from timestamps; the tick below only pushes state and
// lets the engine complete phases whose target elapsed while we ticked.
const { createTimerEngine } = require('./docs/app/timer-engine.js');
const timerAdapter = require('./src/timer-legacy-adapter.js');

// The engine's whole dataset (config, profiles, presets, sessions, active
// phase) lives in the existing JSON data file under the 'timer' key, so
// sessions survive restarts and ride along in every backup of that file.
const timerStorage = {
  get() {
    const d = loadData();
    return d && d.timer ? d.timer : null;
  },
  set(_key, value) {
    const d = loadData();
    d.timer = value;
    saveData(d);
  }
};
const timerEngine = createTimerEngine({
  storage: timerStorage,
  now: () => Date.now(),
  onChange: () => { try { sendPomodoroState(); } catch (e) {} }
});
timerEngine.load();

// Legacy floating-pill flags kept for the current renderer until the Phase 2
// UI upgrade lands. skipBreaks is the old "no breaks" checkbox behaviour.
let pomoSkipBreaks = false;
let pomoTodoId = null;
let pomoTodoTitle = null;
let pomoLastNotifiedMode = undefined;

function legacyPomoState() {
  return timerAdapter.legacyState(timerEngine.getState(), {
    skipBreaks: pomoSkipBreaks,
    todoId: pomoTodoId,
    todoTitle: pomoTodoTitle
  });
}

// 1s heartbeat: finish phases whose target elapsed (wall-clock, so sleep and
// throttle stay accurate), honour the legacy skip-breaks flag, notify on real
// mode transitions, and push state to the windows.
let pomoTickInterval = setInterval(() => {
  try {
    if (pomoSkipBreaks) timerAdapter.skipBreaksStep(timerEngine);
    timerEngine.tick();
    const mode = timerEngine.getState().mode;
    if (pomoLastNotifiedMode !== undefined && (mode === 'break' || mode === 'focus') && mode !== pomoLastNotifiedMode) {
      sendPomodoroNotification(mode);
    }
    pomoLastNotifiedMode = mode;
    sendPomodoroState();
  } catch (e) {}
}, 1000);

function sendPomodoroNotification(mode) {
  const body = mode === 'break' ? 'Break time! 🍅' : 'Focus time! 🎯';
  try { new Notification({ title: 'Pomodoro', body }).show(); } catch(e) {}
}

let _lastPomoPayload = null;
function sendPomodoroState() {
  // Push state only when something actually changed, so a running timer
  // costs one small IPC per second and an idle one costs nothing.
  const state = legacyPomoState();
  const payload = JSON.stringify(state);
  if (payload === _lastPomoPayload) return;
  _lastPomoPayload = payload;
  if (pomodoroWindow && !pomodoroWindow.isDestroyed()) {
    try { pomodoroWindow.webContents.send('pomodoro:set-state', state); } catch(e) {}
  }
  // Also sync to main window, including whether the floating window really
  // exists — the renderer used this `active` flag to keep its button honest.
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('pomodoro:sync', Object.assign({}, state, { active: !!(pomodoroWindow && !pomodoroWindow.isDestroyed()) })); } catch(e) {}
  }
}

// --- Keep floating windows on screen ---
// Frameless always-on-top windows have no taskbar entry, so one dragged
// partly off the screen edge can become impossible to grab back. Clamp the
// window inside the nearest display's work area after every move, remember
// the position, and re-clamp when displays change.
function clampToWorkArea(win) {
  if (!win || win.isDestroyed()) return null;
  try {
    const [x, y] = win.getPosition();
    const [w, h] = win.getSize();
    let wa;
    try {
      wa = screen.getDisplayNearestPoint({ x: x + Math.round(w / 2), y: y + Math.round(h / 2) }).workArea;
    } catch (e2) {
      wa = screen.getPrimaryDisplay().workArea;
    }
    const maxX = wa.x + Math.max(0, wa.width - w);
    const maxY = wa.y + Math.max(0, wa.height - h);
    const nx = Math.min(Math.max(wa.x, x), maxX);
    const ny = Math.min(Math.max(wa.y, y), maxY);
    if (nx !== x || ny !== y) win.setPosition(Math.round(nx), Math.round(ny));
    return [Math.round(nx), Math.round(ny)];
  } catch (e) {
    return null;
  }
}

function trackFloatingWindow(win, settingsKey) {
  let persistTimer = null;
  let lastSavedPos = null;
  win.on('moved', () => {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      const pos = clampToWorkArea(win);
      if (pos && (pos[0] !== (lastSavedPos && lastSavedPos[0]) || pos[1] !== (lastSavedPos && lastSavedPos[1]))) {
        lastSavedPos = pos;
        try { saveSetting(settingsKey, pos); } catch (e) {}
      }
    }, 350);
  });
  win.on('restore', () => clampToWorkArea(win));
}

function openPipWindow() {
  if (pipWindow && !pipWindow.isDestroyed()) { pipWindow.focus(); return true; }
  pipWindow = new BrowserWindow({
    width: 500, height: 44, minWidth: 150, minHeight: 30, resizable: true, frame: false, alwaysOnTop: true,
    show: false,
    skipTaskbar: true, backgroundColor: '#1a1a1a',
    webPreferences: {
      preload: path.join(__dirname, 'pip_preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  pipWindow.loadFile(path.join(__dirname, 'src', 'pip.html'));
  pipWindow.setAlwaysOnTop(true, 'screen-saver');
  // Show only once painted (no blank flash), and re-assert always-on-top on
  // every show so the ticker can't end up buried behind other windows.
  pipWindow.once('ready-to-show', () => { if (pipWindow && !pipWindow.isDestroyed()) pipWindow.show(); });
  pipWindow.on('show', () => { try { pipWindow.setAlwaysOnTop(true, 'screen-saver'); } catch (e) {} });

  // Restore the last position, then make sure the ticker is fully on screen.
  const savedPipPos = getSetting('pipPos');
  if (Array.isArray(savedPipPos) && savedPipPos.length === 2) {
    try { pipWindow.setPosition(Math.round(savedPipPos[0]), Math.round(savedPipPos[1])); } catch (e) {}
  }
  clampToWorkArea(pipWindow);
  trackFloatingWindow(pipWindow, 'pipPos');

  // Always re-send the latest cached content once the page finishes loading,
  // so a freshly created PiP window never starts blank.
  pipWindow.webContents.once('did-finish-load', () => {
    if (pipWindow && !pipWindow.isDestroyed() && cachedPipHtml !== '') {
      try { pipWindow.webContents.send('pip:set-content', cachedPipHtml); } catch(e) {}
    }
  });

  // Clean up pip state once page is ready; send any cached content
  pipWindow.on('closed', () => {
    pipWindow = null;
    // Reset the loading-queue state, or the next PiP window inherits a stale
    // "handler attached" flag and queued content is never flushed.
    pipPendingMessages = [];
    pipLoadHandlerAttached = false;
    saveSetting('pipActive', false);
    // Notify main window so it knows PiP closed
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.webContents.send('pip:closed-by-pip'); } catch(e) {}
    }
  });
  return true;
}

// Queue messages sent while PiP is still loading, then flush on load
let pipPendingMessages = [];
let pipLoadHandlerAttached = false;

function sendToPip(channel, ...args) {
  if (!pipWindow || pipWindow.isDestroyed()) return;
  try {
    if (pipWindow.webContents.isLoading() || pipWindow.webContents.isWaitingForResponse()) {
      pipPendingMessages.push({ channel, args });
      if (!pipLoadHandlerAttached) {
        pipLoadHandlerAttached = true;
        pipWindow.webContents.once('did-finish-load', () => {
          pipLoadHandlerAttached = false;
          const msgs = pipPendingMessages.slice();
          pipPendingMessages = [];
          for (const m of msgs) {
            if (pipWindow && !pipWindow.isDestroyed()) {
              try { pipWindow.webContents.send(m.channel, ...m.args); } catch(e) {}
            }
          }
        });
      }
    } else {
      pipWindow.webContents.send(channel, ...args);
    }
  } catch(e) {
    // If webContents is not available, queue for retry
    pipPendingMessages.push({ channel, args });
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) { createWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Tray icon: the app can hide itself (closing the main window while a
// floating timer or ticker is open hides the window instead of quitting), so
// there must always be a way back to it from the system tray.
function createTray() {
  try {
    tray = new Tray(path.join(__dirname, 'resources', 'icons', 'icon.png'));
    tray.setToolTip('Todo App');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Show Todo App', click: () => showMainWindow() },
      { type: 'separator' },
      { label: 'Show Floating Timer', click: () => { openPomodoroWindow(); saveSetting('pomodoroActive', true); } },
      { label: 'Show Task Ticker', click: () => { openPipWindow(); saveSetting('pipActive', true); } },
      { type: 'separator' },
      { label: 'Quit Todo App', click: () => { forceQuit = true; app.quit(); } },
    ]));
    tray.on('double-click', () => showMainWindow());
  } catch (e) {
    tray = null;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 750,
    minWidth: 500,
    minHeight: 400,
    frame: true,
    title: 'Todo App',
    icon: path.join(__dirname, 'resources', 'icons', 'icon.png'),
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.setMenuBarVisibility(false);

  mainWindow.once('ready-to-show', () => {
    // Defer PiP and Pomodoro auto-restore so the main window paints first
    setTimeout(() => {
      if (mainWindow.isDestroyed()) return;
      if (getSetting('pipActive') && (!pipWindow || pipWindow.isDestroyed())) {
        openPipWindow();
      }
      if (getSetting('pomodoroActive') && (!pomodoroWindow || pomodoroWindow.isDestroyed())) {
        openPomodoroWindow();
      }
    }, 500);
  });

  mainWindow.on('close', (e) => {
    const auxOpen = (pipWindow && !pipWindow.isDestroyed()) || (pomodoroWindow && !pomodoroWindow.isDestroyed());
    if (auxOpen && !forceQuit) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('show', () => {
    if (pipWindow && !pipWindow.isDestroyed()) {
      mainWindow.webContents.send('pip:sync');
    }
    if (pomodoroWindow && !pomodoroWindow.isDestroyed()) {
      mainWindow.webContents.send('pomodoro:sync', legacyPomoState());
    }
  });
}

app.whenReady().then(() => {
  createWindow();
  createTray();

  // A monitor unplugged or a resolution change can leave the floating
  // windows stranded off-screen; pull them back onto a live display.
  try {
    screen.on('display-removed', () => { clampToWorkArea(pipWindow); clampToWorkArea(pomodoroWindow); });
    screen.on('display-metrics-changed', () => { clampToWorkArea(pipWindow); clampToWorkArea(pomodoroWindow); });
  } catch (e) {}

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  forceQuit = true;
});

app.on('window-all-closed', () => {
  // If PiP or Pomodoro is still open, don't quit
  if (pipWindow && !pipWindow.isDestroyed()) return;
  if (pomodoroWindow && !pomodoroWindow.isDestroyed()) return;
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// IPC Handlers
ipcMain.handle('get-data', () => loadData());
ipcMain.handle('save-data', (_, data) => {
  if (!data || typeof data !== 'object') return false;
  if (!Array.isArray(data.todos) || !Array.isArray(data.tags)) return false;
  if (typeof data.nextTodoId !== 'number' || typeof data.nextTagId !== 'number') return false;
  saveData(data); return true;
});

ipcMain.handle('confirm-delete', (_, message) => {
  return dialog.showMessageBoxSync(mainWindow, {
    type: 'question',
    buttons: ['Cancel', 'Delete'],
    defaultId: 1,
    title: 'Confirm',
    message: message,
  });
});

ipcMain.handle('send-notification', (_, title, body) => {
  new Notification({ title, body }).show();
});

ipcMain.handle('get-data-path', () => DATA_DIR);

// PiP window
ipcMain.handle('pip:open', () => {
  const ok = openPipWindow();
  if (ok) saveSetting('pipActive', true);
  return ok;
});

ipcMain.handle('pip:close', () => {
  if (pipWindow && !pipWindow.isDestroyed()) { pipWindow.close(); pipWindow = null; }
  saveSetting('pipActive', false);
  // Notify main window so it can update its PiP state
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('pip:closed-by-pip'); } catch(e) {}
  }
  return true;
});

ipcMain.handle('pip:update', (_, html) => {
  cachedPipHtml = html;
  sendToPip('pip:set-content', html);
  return true;
});

ipcMain.handle('pip:theme', (_, theme) => {
  sendToPip('pip:set-theme', theme);
  return true;
});

ipcMain.handle('pip:state', () => getSetting('pipActive'));

ipcMain.handle('pip:drag-move', (_, x, y) => {
  if (pipWindow && !pipWindow.isDestroyed()) {
    pipWindow.setPosition(Math.round(x), Math.round(y));
    clampToWorkArea(pipWindow);
  }
  return true;
});

// --- Pomodoro floating window ---
function openPomodoroWindow() {
  if (pomodoroWindow && !pomodoroWindow.isDestroyed()) { pomodoroWindow.focus(); return true; }
  pomodoroWindow = new BrowserWindow({
    width: 320, height: 320, minWidth: 280, minHeight: 280,
    resizable: false, frame: false, alwaysOnTop: true, show: false,
    skipTaskbar: true, backgroundColor: '#00000000', transparent: true,
    webPreferences: {
      preload: path.join(__dirname, 'pomodoro_preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  pomodoroWindow.loadFile(path.join(__dirname, 'src', 'pomodoro.html'));
  pomodoroWindow.setAlwaysOnTop(true, 'screen-saver');
  pomodoroWindow.once('ready-to-show', () => { if (pomodoroWindow && !pomodoroWindow.isDestroyed()) pomodoroWindow.show(); });
  pomodoroWindow.on('show', () => { try { pomodoroWindow.setAlwaysOnTop(true, 'screen-saver'); } catch (e) {} });

  // Restore the last position, then make sure the pill is fully on screen.
  const savedPomoPos = getSetting('pomodoroPos');
  if (Array.isArray(savedPomoPos) && savedPomoPos.length === 2) {
    try { pomodoroWindow.setPosition(Math.round(savedPomoPos[0]), Math.round(savedPomoPos[1])); } catch (e) {}
  }
  clampToWorkArea(pomodoroWindow);
  trackFloatingWindow(pomodoroWindow, 'pomodoroPos');

  pomodoroWindow.webContents.once('did-finish-load', () => {
    if (pomodoroWindow && !pomodoroWindow.isDestroyed()) {
      try {
        pomodoroWindow.webContents.send('pomodoro:set-state', legacyPomoState());
        pomodoroWindow.webContents.send('pomodoro:set-theme', currentTheme);
      } catch(e) {}
    }
  });

  pomodoroWindow.on('closed', () => {
    pomodoroWindow = null;
    saveSetting('pomodoroActive', false);
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.webContents.send('pomodoro:closed-by-window'); } catch(e) {}
    }
  });
  return true;
}

let currentTheme = 'light';

ipcMain.handle('pomodoro:open', () => {
  const ok = openPomodoroWindow();
  if (ok) saveSetting('pomodoroActive', true);
  return ok;
});

ipcMain.handle('pomodoro:close', () => {
  if (pomodoroWindow && !pomodoroWindow.isDestroyed()) { pomodoroWindow.close(); pomodoroWindow = null; }
  saveSetting('pomodoroActive', false);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('pomodoro:closed-by-window'); } catch(e) {}
  }
  return true;
});

ipcMain.handle('pomodoro:command', (_, command) => {
  if (typeof command === 'string' && command.startsWith('start:')) {
    // 'start:X' or 'start:X:1' (skip-breaks flag) from the legacy pill.
    const parts = command.split(':');
    const mins = parseInt(parts[1]) || 50;
    pomoSkipBreaks = parts[2] === '1';
    timerEngine.startFocus({ minutes: mins, todoId: pomoTodoId != null ? pomoTodoId : undefined });
    saveSetting('pomodoroSavedDuration', mins);
    sendPomodoroState();
    return true;
  }
  timerAdapter.translateCommand(command, timerEngine);
  if (command === 'stop') saveSetting('pomodoroSavedDuration', null);
  sendPomodoroState();
  return true;
});

ipcMain.handle('pomodoro:state', () => {
  return Object.assign({ active: getSetting('pomodoroActive') }, legacyPomoState());
});

ipcMain.handle('pomodoro:get-settings', () => {
  const settings = getSetting('pomodoroSettings') || {};
  settings.savedDuration = getSetting('pomodoroSavedDuration');
  settings.isStopped = !timerEngine.getState().mode;
  settings.expandedSize = getSetting('pomodoroExpandedSize');
  return settings;
});

// CSV export of the timer history (floating panel Export button). Pure CSV
// building lives in src/timer-legacy-adapter.js so the unit tests can verify
// escaping without Electron.
ipcMain.handle('pomodoro:export-csv', async () => {
  try {
    const sessions = timerEngine.getSessions();
    const csv = timerAdapter.buildSessionsCsv(sessions);
    const win = pomodoroWindow && !pomodoroWindow.isDestroyed() ? pomodoroWindow : null;
    const res = await dialog.showSaveDialog(win, {
      title: 'Export timer sessions to CSV',
      defaultPath: 'todoapp-timer-sessions.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, reason: 'canceled' };
    fs.writeFileSync(res.filePath, csv, 'utf8');
    return { ok: true, path: res.filePath, count: sessions.length };
  } catch (e) {
    return { ok: false, reason: String(e && e.message || e) };
  }
});

ipcMain.handle('pomodoro:save-settings', (_, settings) => {
  saveSetting('pomodoroSettings', settings);
  return true;
});

ipcMain.handle('pomodoro:resize', (_, width, height, resizable) => {
  if (pomodoroWindow && !pomodoroWindow.isDestroyed()) {
    // Relax the minimum size so the small pill can actually shrink below the
    // window's initial 280x280 minimum, then size it exactly. The expanded
    // panel instead stays user-resizable with a sane minimum, and its last
    // size is remembered for the next open.
    const w = Math.max(60, Math.round(width));
    const h = Math.max(30, Math.round(height));
    pomodoroWindow.setMinimumSize(resizable ? 300 : w, resizable ? 320 : h);
    pomodoroWindow.setSize(w, h);
    pomodoroWindow.setResizable(!!resizable);
    if (resizable) {
      try { saveSetting('pomodoroExpandedSize', [w, h]); } catch (e) {}
    }
    // A resize can push the window past the screen edge; keep it grabbable.
    try { clampToWorkArea(pomodoroWindow); } catch (e) {}
  }
  return true;
});

ipcMain.handle('pomodoro:set-todo', (_, todoId, title) => {
  pomoTodoId = todoId;
  pomoTodoTitle = title;
  sendPomodoroState();
  return true;
});

ipcMain.handle('pomodoro:sync-state', () => legacyPomoState());

// ---- Phase 2 additions: the upgraded renderer and other surfaces talk to
// the engine directly through a whitelisted op bridge.
const TIMER_OPS = {
  startFocus: 1, startBreak: 1, startStopwatch: 1, pause: 1, resume: 1,
  startPauseToggle: 1, finish: 1, skipBreak: 1, reset: 1, interrupt: 1,
  resolveAwaiting: 1, adjustRemaining: 1, addManualEntry: 1, updateSession: 1,
  deleteSession: 1, setConfig: 1, setShortcuts: 1, logDistraction: 1, addProfile: 1,
  setActiveProfile: 1, confirmProfileSwitch: 1, updateProfile: 1,
  savePreset: 1, deletePreset: 1, tick: 1
};
// Tasks integration: the floating panel lists the SAME todos the main
// window manages (no duplicate task store) and can start a focus on one;
// the engine records that todoId on the session for history and stats.
ipcMain.handle('pomodoro:todos', () => {
  const d = loadData();
  return (d.todos || []).map(t => ({ id: t.id, title: t.title, completed: !!t.completed }));
});
ipcMain.handle('pomodoro:full-state', () => timerEngine.getState());
ipcMain.handle('pomodoro:sessions', (_, limit) => timerEngine.getSessions(limit));
ipcMain.handle('pomodoro:stats', () => timerEngine.getStats());
ipcMain.handle('pomodoro:op', (_, op, args) => {
  if (!TIMER_OPS[op]) throw new Error('Unknown timer op: ' + op);
  const res = timerEngine[op].apply(timerEngine, Array.isArray(args) ? args : []);
  sendPomodoroState();
  return res === undefined ? true : res;
});
// Keep always-on-top in BOTH modes. Releasing it in expanded mode made the
// panel sink behind every other window the user clicked — it read as
// "the Pomodoro disappeared by itself".
ipcMain.handle('pomodoro:set-mode', (_, mode) => {
  if (pomodoroWindow && !pomodoroWindow.isDestroyed()) {
    try { pomodoroWindow.setAlwaysOnTop(true, 'screen-saver'); } catch (e) {}
  }
  return true;
});



