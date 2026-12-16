const { app, BrowserWindow, ipcMain, dialog, Notification, screen, Tray, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

const DATA_DIR = app.getPath('userData');
const DATA_FILE = path.join(DATA_DIR, 'todos.json');

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('Error loading data:', e);
  }
  return { todos: [], tags: [], nextTodoId: 1, nextTagId: 1, deletedTodos: [], settings: {} };
}

function saveData(data) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf-8');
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
let pomoEndsAt = 0; // wall-clock ms timestamp when the running phase ends (0 = paused or stopped)
let forceQuit = false;
let tray = null;

// Pomodoro state (managed in main process so it survives window focus changes)
let pomoState = {
  remainingSeconds: 25 * 60,
  totalSeconds: 25 * 60,
  focusSeconds: 25 * 60, // last focus session length (used when a break ends)
  isRunning: false,
  isBreak: false,
  isStopped: true,
  sessionCount: 0,
  skipBreaks: false,
  currentTodoId: null,
  todoTitle: null,
};
let pomoInterval = null;

function startPomoTimer() {
  if (pomoInterval) clearInterval(pomoInterval);
  pomoState.isRunning = true;
  // Anchor the countdown to the wall clock instead of counting ticks, so the
  // timer stays accurate when the PC sleeps or the app is throttled, and the
  // floating pill can never drift out of step with the app.
  if (!pomoEndsAt) pomoEndsAt = Date.now() + pomoState.remainingSeconds * 1000;
  pomoInterval = setInterval(() => {
    const remain = Math.max(0, Math.ceil((pomoEndsAt - Date.now()) / 1000));
    if (remain !== pomoState.remainingSeconds) {
      pomoState.remainingSeconds = remain;
      sendPomodoroState();
    }
    if (remain <= 0) {
      if (pomoInterval) { clearInterval(pomoInterval); pomoInterval = null; }
      pomoComplete();
    }
  }, 250);
}

// Freeze the countdown where it is (used by pause/reset/stop).
function pausePomoTimer() {
  if (pomoInterval) { clearInterval(pomoInterval); pomoInterval = null; }
  if (pomoEndsAt) pomoState.remainingSeconds = Math.max(0, Math.ceil((pomoEndsAt - Date.now()) / 1000));
  pomoEndsAt = 0;
  pomoState.isRunning = false;
}

function pomoComplete() {
  if (pomoInterval) { clearInterval(pomoInterval); pomoInterval = null; }
  pomoEndsAt = 0;
  pomoState.isRunning = false;

  if (!pomoState.isBreak) {
    // Focus session completed → advance cycle
    pomoState.sessionCount++;
    if (pomoState.skipBreaks) {
      // Skip breaks: go straight into the next focus session
      pomoState.isBreak = false;
      pomoState.remainingSeconds = pomoState.focusSeconds;
      pomoState.totalSeconds = pomoState.focusSeconds;
    } else {
      // Switch to a break (short after each session, long every 4th)
      pomoState.isBreak = true;
      const breakMins = (pomoState.sessionCount % 4 === 0) ? 15 : 5;
      pomoState.remainingSeconds = breakMins * 60;
      pomoState.totalSeconds = breakMins * 60;
    }
  } else {
    // Break completed → back to focus with the original session length
    pomoState.isBreak = false;
    pomoState.remainingSeconds = pomoState.focusSeconds;
    pomoState.totalSeconds = pomoState.focusSeconds;
  }

  // Auto-continue into the next phase so the pill keeps counting down.
  pomoState.isStopped = false;
  startPomoTimer();

  sendPomodoroState();
  sendPomodoroNotification();
}

function sendPomodoroNotification() {
  const title = 'Pomodoro';
  const body = pomoState.isBreak ? 'Break time! 🍅' : 'Focus time! 🎯';
  try { new Notification({ title, body }).show(); } catch(e) {}
}

let _lastPomoPayload = null;
function sendPomodoroState() {
  // Push state only when something actually changed, so a running timer
  // costs one small IPC per second and a paused one costs nothing.
  const payload = JSON.stringify(pomoState);
  if (payload === _lastPomoPayload) return;
  _lastPomoPayload = payload;
  if (pomodoroWindow && !pomodoroWindow.isDestroyed()) {
    try { pomodoroWindow.webContents.send('pomodoro:set-state', pomoState); } catch(e) {}
  }
  // Also sync to main window
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('pomodoro:sync', pomoState); } catch(e) {}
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
  win.on('moved', () => {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      const pos = clampToWorkArea(win);
      if (pos) { try { saveSetting(settingsKey, pos); } catch (e) {} }
    }, 350);
  });
  win.on('restore', () => clampToWorkArea(win));
}

function openPipWindow() {
  if (pipWindow && !pipWindow.isDestroyed()) { pipWindow.focus(); return true; }
  pipWindow = new BrowserWindow({
    width: 500, height: 44, minWidth: 150, minHeight: 30, resizable: true, frame: false, alwaysOnTop: true,
    skipTaskbar: true, backgroundColor: '#1a1a1a',
    webPreferences: {
      preload: path.join(__dirname, 'pip_preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  pipWindow.loadFile(path.join(__dirname, 'src', 'pip.html'));
  pipWindow.setAlwaysOnTop(true, 'screen-saver');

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
      mainWindow.webContents.send('pomodoro:sync', pomoState);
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
    resizable: false, frame: false, alwaysOnTop: true,
    skipTaskbar: true, backgroundColor: '#00000000', transparent: true,
    webPreferences: {
      preload: path.join(__dirname, 'pomodoro_preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  pomodoroWindow.loadFile(path.join(__dirname, 'src', 'pomodoro.html'));
  pomodoroWindow.setAlwaysOnTop(true, 'screen-saver');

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
        pomodoroWindow.webContents.send('pomodoro:set-state', pomoState);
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
  // Handle 'start:X' or 'start:X:Y' commands for custom durations with skip breaks flag
  if (command.startsWith('start:')) {
    const parts = command.split(':');
    const mins = parseInt(parts[1]) || 25;
    const skipBreaks = parts[2] === '1';
    if (pomoInterval) { clearInterval(pomoInterval); pomoInterval = null; }
    pomoEndsAt = 0;
    pomoState.isBreak = false;
    pomoState.isStopped = false;
    pomoState.focusSeconds = mins * 60;
    pomoState.remainingSeconds = mins * 60;
    pomoState.totalSeconds = mins * 60;
    pomoState.skipBreaks = skipBreaks;
    saveSetting('pomodoroSavedDuration', mins);
    startPomoTimer();
    sendPomodoroState();
    return true;
  }

  switch (command) {
    case 'toggle':
      if (pomoState.isRunning) {
        pausePomoTimer();
      } else {
        pomoState.isStopped = false;
        startPomoTimer();
      }
      break;
    case 'reset':
      pausePomoTimer();
      pomoState.isBreak = false;
      pomoState.remainingSeconds = pomoState.totalSeconds;
      break;
    case 'stop':
      pausePomoTimer();
      pomoState.isStopped = true;
      pomoState.isBreak = false;
      pomoState.remainingSeconds = 25 * 60;
      pomoState.totalSeconds = 25 * 60;
      saveSetting('pomodoroSavedDuration', null);
      break;
    case 'skip':
      pausePomoTimer();
      pomoComplete();
      break;
  }
  sendPomodoroState();
  return true;
});

ipcMain.handle('pomodoro:state', () => {
  return { active: getSetting('pomodoroActive'), ...pomoState };
});

ipcMain.handle('pomodoro:get-settings', () => {
  const settings = getSetting('pomodoroSettings') || {};
  settings.savedDuration = getSetting('pomodoroSavedDuration');
  settings.isStopped = pomoState.isStopped;
  return settings;
});

ipcMain.handle('pomodoro:save-settings', (_, settings) => {
  saveSetting('pomodoroSettings', settings);
  return true;
});

ipcMain.handle('pomodoro:resize', (_, width, height) => {
  if (pomodoroWindow && !pomodoroWindow.isDestroyed()) {
    // Relax the minimum size so the small pill can actually shrink below the
    // window's initial 280x280 minimum, then size it exactly.
    const w = Math.max(60, Math.round(width));
    const h = Math.max(30, Math.round(height));
    pomodoroWindow.setMinimumSize(w, h);
    pomodoroWindow.setSize(w, h);
    pomodoroWindow.setResizable(false);
  }
  return true;
});

ipcMain.handle('pomodoro:set-todo', (_, todoId, title) => {
  pomoState.currentTodoId = todoId;
  pomoState.todoTitle = title;
  sendPomodoroState();
  return true;
});

ipcMain.handle('pomodoro:sync-state', () => pomoState);



