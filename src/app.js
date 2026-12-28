const COLORS = [
  '#E53935', '#FB8C00', '#FDD835', '#43A047', '#1E88E5',
  '#8E24AA', '#FF4081', '#00ACC1', '#6D4C41', '#546E7A', '#6200EE'
];

let data = { todos: [], tags: [], nextTodoId: 1, nextTagId: 1, deletedTodos: [], settings: {}, smartLists: [] };
let currentFilter = 'all';
let editingTodoId = null;
let selectedPriority = 'medium';
let selectedTagColor = COLORS[0];
let currentTheme = 'liquid-glass';
let activeSmartListId = null;

const THEMES = [
  { id: 'light', icon: '☀️', label: 'Light' },
  { id: 'dark', icon: '🌙', label: 'Dark' },
  { id: 'neobrutalism', icon: '💥', label: 'Neo' },
  { id: 'glass', icon: '🪟', label: 'Glass' },
  { id: 'minimal', icon: '⚪', label: 'Minimal' },
  { id: 'clay', icon: '🏺', label: 'Clay' },
  { id: 'liquid-glass', icon: '🫧', label: 'Liquid Glass' },
];
let notifiedTodos = new Set();

// --- Init ---
async function init() {
  const raw = await window.api.getData();
  data = {
    todos: raw.todos || [],
    tags: raw.tags || [],
    nextTodoId: raw.nextTodoId || 1,
    nextTagId: raw.nextTagId || 1,
    deletedTodos: raw.deletedTodos || [],
    settings: raw.settings || {},
    smartLists: raw.smartLists || [],
  };
  for (const t of data.todos) {
    if (t.tagIds === undefined) t.tagIds = [];
    if (t.pinned === undefined) t.pinned = false;
    if (t.reminderAt === undefined) t.reminderAt = null;
    if (t.reminderFired === undefined) t.reminderFired = false;
    if (t.sortOrder === undefined) t.sortOrder = 0;
  }
  loadTheme();
  renderAll(true);
  bindEvents();
  checkDueNotifications();
  setInterval(checkDueNotifications, 60000);
  // Re-sync PiP when main window is shown again — let interval handle the push
  window.api.onPipSync(() => {
    if (pipActive) {
      _lastPipHtml = null; // sentinel forces next interval push even if content is empty
      if (!pipInterval) startPipInterval();
    }
  });
  // Clean up PiP state when closed via drag-to-cancel in pip window
  window.api.onPipClosedByPip(() => {
    pipActive = false;
    if (pipInterval) { clearInterval(pipInterval); pipInterval = null; }
    document.getElementById('pipBtn').textContent = '📺';
    document.getElementById('pipBtn').title = 'Pop Out Ticker';
  });
  // Auto-restore PiP if it was active before
  restorePipState();

  // Floating Pomodoro
  window.api.onPomodoroClosedByWindow(() => {
    pomodoroActive = false;
    const btn = document.getElementById('pomoFloatBtn');
    if (btn) { btn.textContent = '⏱️'; btn.title = 'Floating Pomodoro'; }
  });
  window.api.onPomodoroSync((state) => {
    // Sync pomodoro state from main process
    if (typeof window._syncPomodoroState === 'function') {
      window._syncPomodoroState(state);
    }
  });
  restorePomodoroState();

  // Ticker hover pause — pause JS-driven scroll on hover, resume on leave
  const tickerWindow = document.querySelector('.ticker-window');
  if (tickerWindow) {
    tickerWindow.addEventListener('mouseenter', () => { _tickerPaused = true; });
    tickerWindow.addEventListener('mouseleave', () => { _tickerPaused = false; startTickerLoop(); });
  }

  // The ticker sizes its copies and speed from the viewport at render time,
  // so re-fit it when the window is resized. Debounced so dragging the
  // window edge doesn't re-render on every pixel; the render keeps scroll
  // position via its existing ratio restore.
  let _tickerResizeTimer = null;
  window.addEventListener('resize', () => {
    if (_tickerResizeTimer) clearTimeout(_tickerResizeTimer);
    _tickerResizeTimer = setTimeout(renderTicker, 200);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) startTickerLoop(); });

}

function loadTheme() { currentTheme = localStorage.getItem('theme') || 'liquid-glass'; applyTheme(); }
function applyTheme() {
  document.body.className = document.body.className.replace(/theme-[a-z0-9-]+/gi, '').trim();
  if (currentTheme !== 'light') document.body.classList.add('theme-' + currentTheme);
  const t = THEMES.find(x => x.id === currentTheme);
  document.getElementById('themeToggle').textContent = t ? t.icon : '☀️';
  document.getElementById('themeToggle').title = t ? t.label : 'Light';
  applyAppearanceSettings();
  if (pipActive) window.api.updatePipTheme(currentTheme);
}
function toggleTheme() {
  const idx = THEMES.findIndex(t => t.id === currentTheme);
  const next = (idx + 1) % THEMES.length;
  currentTheme = THEMES[next].id;
  localStorage.setItem('theme', currentTheme);
  applyTheme();
  const themeSel = document.getElementById('setThemeSelect');
  if (themeSel) themeSel.value = currentTheme;
  showToast(`Theme: ${THEMES[next].label}`, THEMES[next].icon);
}
async function persist() { await window.api.saveData(data); }

// --- Appearance / Settings panel ---
// Glass + reduce-motion + in-app ticker visibility live in data.settings
// (the same getSetting/saveSetting store main.js uses); the theme keeps its
// existing localStorage key so nothing about the old toggles changes.
function applyAppearanceSettings() {
  applyLiquidGlassSettings();
  document.body.classList.toggle('glass-on', data.settings.glassEffect !== false || currentTheme === 'liquid-glass');
  document.body.classList.toggle('reduce-motion', !!data.settings.reduceMotion);
  _tickerPaused = !!data.settings.reduceMotion || !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  applyInAppTickerVisibility();
}
function applyInAppTickerVisibility() {
  const tw = document.querySelector('.ticker-window');
  const show = data.settings.showInAppTicker !== false;
  if (tw) tw.style.display = show ? '' : 'none';
  if (!show && _tickerRafId) { cancelAnimationFrame(_tickerRafId); _tickerRafId = null; _tickerLastTs = 0; _tickerCarry = 0; }
  if (show) startTickerLoop();
}
function openSettings() {
  document.getElementById('settingsModal').classList.remove('hidden');
  syncSettingsPanel();
}
function closeSettings() {
  document.getElementById('settingsModal').classList.add('hidden');
}
async function syncSettingsPanel() {
  const el = (id) => document.getElementById(id);
  if (el('setShowTicker')) el('setShowTicker').checked = data.settings.showInAppTicker !== false;
  if (el('setPipEnabled')) el('setPipEnabled').checked = !!pipActive;
  if (el('setPomoEnabled')) el('setPomoEnabled').checked = !!pomodoroActive;
  if (el('setGlassEffect')) el('setGlassEffect').checked = data.settings.glassEffect !== false;
  if (el('setReduceMotion')) el('setReduceMotion').checked = !!data.settings.reduceMotion;
  const sel = el('setThemeSelect');
  if (sel) {
    if (!sel.options.length) {
      THEMES.forEach(t => { const o = document.createElement('option'); o.value = t.id; o.textContent = `${t.icon} ${t.label}`; sel.appendChild(o); });
    }
    sel.value = currentTheme;
  }
  let pomoSettings = {};
  try { if (window.api.getPomodoroSettings) pomoSettings = await window.api.getPomodoroSettings(); } catch (e) {}
  const mode = (pomoSettings && pomoSettings.pomodoroDefaultMode === 'expanded') ? 'expanded' : 'mini';
  document.querySelectorAll('#setPomoDefaultMode .settings-seg-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  syncLiquidGlassPanel();
}

// --- Liquid Glass customization ---
// Stored in the existing data.settings store (same persistence as every
// other setting; the theme itself keeps the existing localStorage key).
// Values are clamped here so a hand-edited store can never make the UI
// unreadable or blur-heavy: blur is capped at 18px and only static panels
// use it (see styles.css), opacity stays within a readable band.
const LIQUID_GLASS_DEFAULTS = { transparency: 90, blur: 12, reflection: 78, border: 52, ambient: 85, background: 'glacier', tint: 'blue', appearance: 'dark' };
function _lgClamp(v, lo, hi, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
}
function getLiquidGlassSettings() {
  const raw = (data.settings && data.settings.liquidGlass) || {};
  const backgrounds = ['glacier', 'aurora', 'deep', 'sunset', 'mist'];
  const tints = ['blue', 'cyan', 'violet', 'silver'];
  const appearances = ['dark', 'light'];
  return {
    transparency: _lgClamp(raw.transparency, 55, 94, LIQUID_GLASS_DEFAULTS.transparency),
    blur: _lgClamp(raw.blur, 0, 18, LIQUID_GLASS_DEFAULTS.blur),
    reflection: _lgClamp(raw.reflection, 0, 100, LIQUID_GLASS_DEFAULTS.reflection),
    border: _lgClamp(raw.border, 8, 80, LIQUID_GLASS_DEFAULTS.border),
    ambient: _lgClamp(raw.ambient, 0, 100, LIQUID_GLASS_DEFAULTS.ambient),
    background: backgrounds.includes(raw.background) ? raw.background : LIQUID_GLASS_DEFAULTS.background,
    tint: tints.includes(raw.tint) ? raw.tint : LIQUID_GLASS_DEFAULTS.tint,
    appearance: appearances.includes(raw.appearance) ? raw.appearance : LIQUID_GLASS_DEFAULTS.appearance,
  };
}
function applyLiquidGlassSettings() {
  const s = getLiquidGlassSettings();
  const b = document.body;
  b.style.setProperty('--lg-opacity', ((100 - s.transparency) / 100).toFixed(3));
  b.style.setProperty('--lg-blur-px', s.blur + 'px');
  b.style.setProperty('--lg-reflect', (s.reflection / 100).toFixed(3));
  b.style.setProperty('--lg-border-a', (s.border / 100).toFixed(3));
  b.style.setProperty('--lg-ambient', (s.ambient / 100).toFixed(3));
  b.dataset.lgBackground = s.background;
  b.dataset.lgTint = s.tint;
  b.dataset.lgAppearance = s.appearance;
  b.classList.toggle('lg-ambient-off', s.ambient === 0);
  initLiquidGlassPointer();
}

// Pointer specular: soft highlight following the cursor across the glass
// (proportional position, so every pane catches the same light). rAF
// throttled, hover/fine-pointer only, off under reduced motion; it only
// moves CSS variables -- no layout work and no new animation loops.
let _lgPointerQueued = false;
function initLiquidGlassPointer() {
  if (window._lgPointerBound) return;
  window._lgPointerBound = true;
  if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  window.addEventListener('pointermove', function (e) {
    if (currentTheme !== 'liquid-glass' || _lgPointerQueued) return;
    _lgPointerQueued = true;
    const x = e.clientX, y = e.clientY;
    requestAnimationFrame(function () {
      _lgPointerQueued = false;
      if (currentTheme !== 'liquid-glass') return;
      const st = document.body.style;
      st.setProperty('--lg-mx', Math.round(x / Math.max(1, window.innerWidth) * 100) + '%');
      st.setProperty('--lg-my', Math.round(y / Math.max(1, window.innerHeight) * 100) + '%');
    });
  }, { passive: true });
}

function syncLiquidGlassPanel() {
  const s = getLiquidGlassSettings();
  const set = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
  const setVal = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
  set('lgTransparency', s.transparency); setVal('lgTransparencyVal', s.transparency + '%');
  set('lgBlur', s.blur); setVal('lgBlurVal', s.blur + 'px');
  set('lgReflection', s.reflection); setVal('lgReflectionVal', s.reflection + '%');
  set('lgBorder', s.border); setVal('lgBorderVal', s.border + '%');
  set('lgAmbient', s.ambient); setVal('lgAmbientVal', s.ambient + '%');
  set('lgBackground', s.background);
  set('lgTint', s.tint);
  set('lgAppearance', s.appearance);
}
function bindLiquidGlassControls() {
  const ranges = [
    ['lgTransparency', 'transparency', (v) => v + '%'],
    ['lgBlur', 'blur', (v) => v + 'px'],
    ['lgReflection', 'reflection', (v) => v + '%'],
    ['lgBorder', 'border', (v) => v + '%'],
    ['lgAmbient', 'ambient', (v) => v + '%'],
  ];
  ranges.forEach(([id, key, fmt]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', function () {
      if (!data.settings.liquidGlass) data.settings.liquidGlass = {};
      data.settings.liquidGlass[key] = Number(this.value);
      const valEl = document.getElementById(id + 'Val');
      if (valEl) valEl.textContent = fmt(this.value);
      applyLiquidGlassSettings();
    });
    el.addEventListener('change', async function () {
      await persist();
      showToast('Liquid Glass settings saved', '🫧');
    });
  });
  const bg = document.getElementById('lgBackground');
  if (bg) bg.addEventListener('change', async function () {
    if (!data.settings.liquidGlass) data.settings.liquidGlass = {};
    data.settings.liquidGlass.background = this.value;
    applyLiquidGlassSettings();
    await persist();
    showToast('Liquid Glass background saved', '🫧');
  });
  const tintSel = document.getElementById('lgTint');
  if (tintSel) tintSel.addEventListener('change', async function () {
    if (!data.settings.liquidGlass) data.settings.liquidGlass = {};
    data.settings.liquidGlass.tint = this.value;
    applyLiquidGlassSettings();
    await persist();
    showToast('Glass tint saved', '🫧');
  });
  const appSel = document.getElementById('lgAppearance');
  if (appSel) appSel.addEventListener('change', async function () {
    if (!data.settings.liquidGlass) data.settings.liquidGlass = {};
    data.settings.liquidGlass.appearance = this.value;
    applyLiquidGlassSettings();
    await persist();
    showToast('Glass appearance saved', '🫧');
  });
}
async function savePomodoroWindowSettings(patch) {
  // Partial patch only: main merges it into pomodoroSettings, so the setup
  // view's minutes/skip-breaks keys and these keys never wipe each other.
  try { if (window.api.savePomodoroSettings) await window.api.savePomodoroSettings(patch); } catch (e) {}
}

// --- Notifications ---
function checkDueNotifications() {
  const today = new Date().toISOString().split('T')[0];
  for (const todo of data.todos) {
    if (todo.completed || !todo.dueDate) continue;
    const notifKey = `${todo.id}_${todo.dueDate}`;
    if (notifiedTodos.has(notifKey)) continue;
    if (todo.dueDate === today) {
      window.api.sendNotification('Todo App', `"${todo.title}" is due today!`);
    } else if (todo.dueDate < today) {
      // Day count from midnight to midnight in local time. Parsing
      // 'YYYY-MM-DD' with new Date() reads it as UTC midnight, so in
      // +05:30 the count drifted and a task one day late could report
      // zero overdue in the early morning hours and never notify.
      const dueMs = new Date(todo.dueDate + 'T00:00:00').getTime();
      const todayMs = new Date(today + 'T00:00:00').getTime();
      const overdue = Math.round((todayMs - dueMs) / 86400000);
      if (overdue === 1) {
        window.api.sendNotification('Todo App', `"${todo.title}" is 1 day overdue!`);
      } else if (overdue > 1) {
        window.api.sendNotification('Todo App', `"${todo.title}" is ${overdue} days overdue!`);
      }
    } else {
      continue;
    }
    notifiedTodos.add(notifKey);
    if (todo.reminderAt && todo.reminderAt <= Date.now() && !todo.reminderFired) {
      window.api.sendNotification('Reminder', todo.title);
      todo.reminderFired = true;
      persist();
    }
  }
}

// --- Toast ---
function showToast(message, icon = '✓', duration = 3000, undoCallback = null) {
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  toast.className = 'toast';
  const textSpan = document.createElement('span');
  textSpan.textContent = `${icon} ${message}`;
  toast.appendChild(textSpan);
  if (undoCallback) {
    const undoBtn = document.createElement('button');
    undoBtn.className = 'toast-undo-btn';
    undoBtn.textContent = '↩ Undo';
    undoBtn.onclick = () => { undoCallback(); if (toast.parentNode) toast.remove(); };
    toast.appendChild(undoBtn);
    // Use the stylesheet's real keyframe names (toastIn/toastOut don't
    // exist there), so undo toasts slide in and out like every other toast.
    toast.style.animation = `toastSlideIn 0.3s var(--ease-spring), toastSlideOut 0.3s var(--ease-smooth) ${duration}ms forwards`;
  }
  container.appendChild(toast);
  setTimeout(() => { if (toast.parentNode) toast.remove(); }, duration + 300);
}

// --- Smart Lists ---
function getDefaultSmartLists() {
  return [
    { id: 'due-today', name: 'Due Today', icon: '📅', filter: 'due-today', search: '', tagIds: [], builtin: true },
    { id: 'high-priority', name: 'High Priority', icon: '🔴', filter: 'high-priority', search: '', tagIds: [], builtin: true },
    { id: 'pending', name: 'Pending', icon: '📋', filter: 'pending', search: '', tagIds: [], builtin: true },
  ];
}
function applySmartListById(id) {
  const defaults = getDefaultSmartLists();
  const user = (data.smartLists || []).filter(s => !s.builtin);
  const all = defaults.concat(user);
  const sl = all.find(s => s.id === id);
  if (sl) applySmartList(sl);
}
function applySmartList(sl) {
  activeSmartListId = sl.id;
  currentFilter = sl.filter || 'all';
  document.querySelectorAll('.filter-chip').forEach(c => c.classList.toggle('active', c.dataset.filter === currentFilter));
  renderSmartLists();
  renderTodos(true);
}
function deleteSmartList(id) {
  const sl = (data.smartLists || []).find(s => s.id === id);
  if (!sl || sl.builtin) return;
  data.smartLists = data.smartLists.filter(s => s.id !== id);
  if (activeSmartListId === id) { activeSmartListId = null; currentFilter = 'all'; }
  renderSmartLists();
  persist();
  showToast(`"${sl.name}" deleted`, '🗑️');
}
function renderSmartLists() {
  const defaults = getDefaultSmartLists();
  const user = (data.smartLists || []).filter(s => !s.builtin);
  const all = defaults.concat(user);
  const container = document.getElementById('smartLists');
  if (!container) return;
  container.innerHTML = all.map(sl => {
    const active = activeSmartListId === sl.id ? 'active' : '';
    const delBtn = sl.builtin ? '' : `<button class="sl-del" onclick="event.stopPropagation();deleteSmartList('${sl.id}')" title="Delete">✕</button>`;
    return `<div class="sl-chip ${active}" data-sl-id="${sl.id}" onclick="applySmartListById('${sl.id}')">
      <span>${sl.icon} ${escapeHtml(sl.name)}</span>${delBtn}
    </div>`;
  }).join('');
}

// --- Render ---
function renderAll(animate) {
  renderTodos(animate);
  renderTagSelector(); renderTagList(); updateMeta(); renderTicker(); renderSmartLists();
}

function getFilteredTodos() {
  let list = [...data.todos];
  if (currentFilter === 'pending') list = list.filter(t => !t.completed);
  if (currentFilter === 'done') list = list.filter(t => t.completed);
  if (currentFilter === 'due-today') {
    const today = new Date().toISOString().split('T')[0];
    list = list.filter(t => !t.completed && t.dueDate === today);
  }
  if (currentFilter === 'high-priority') {
    list = list.filter(t => !t.completed && t.priority === 'high');
  }
  list.sort((a, b) => {
    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
    if (a.completed !== b.completed) return a.completed ? 1 : -1;
    const pOrder = { high: 0, medium: 1, low: 2 };
    if (pOrder[a.priority] !== pOrder[b.priority]) return pOrder[a.priority] - pOrder[b.priority];
    if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
    if (a.dueDate) return -1;
    if (b.dueDate) return 1;
    return b.createdAt - a.createdAt;
  });
  return list;
}

// --- PiP Pop Out Ticker ---
let pipActive = false;
let pipInterval = null;
let _lastPipHtml = null; // Cache: null = never pushed, '' = empty content pushed, string = content pushed
let _pipStartupDeferred = false;

// --- Floating Pomodoro ---
let pomodoroActive = false;
let _pomodoroStartupDeferred = false;

// Ticker state (JS-driven scroll, same approach as PiP)
let _tickerRafId = null;
let _tickerPos = 0;
let _tickerContentWidth = 0;
let _tickerSpeed = 0; // px per frame, recalculated on every content update
let _tickerPaused = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

const PIP_PRIORITY_ICONS = { high: '🔴', medium: '🟠', low: '🟢' };

function getTickerHTML() {
  const pending = data.todos.filter(t => !t.completed);
  if (!pending.length) {
    return ''; // empty string = main window shows nothing; PiP shows fallback
  }
  const items = pending.map(t => {
    const icon = PIP_PRIORITY_ICONS[t.priority] || '🎯';
    const title = escapeHtml(t.title);
    const overdue = t.dueDate && t.dueDate < new Date().toISOString().split('T')[0];
    const badge = overdue ? ' ⚠️' : '';
    return `<span class="ticker-item">${icon} ${title}${badge}</span>`;
  });
  // Single copy — consumers (main ticker + PiP) duplicate in the DOM to fill the viewport
  return items.join('');
}

// Only push to PiP when content actually changes (avoids resetting the scroll animation)
function pushPipContentIfChanged() {
  const html = getTickerHTML();
  if (html === _lastPipHtml) return; // No change — animation keeps scrolling smoothly
  _lastPipHtml = html;
  window.api.updatePip(html);
}

async function pipOpen() {
  const ok = await window.api.openPip();
  if (!ok) return false;
  pipActive = true;
  document.getElementById('pipBtn').textContent = '🔴';
  document.getElementById('pipBtn').title = 'Close Pop Out';
  await window.api.updatePipTheme(currentTheme);
  _lastPipHtml = null; // Reset cache with sentinel so first push always goes through
  pushPipContentIfChanged();
  startPipInterval();
  return true;
}

function startPipInterval() {
  if (pipInterval) clearInterval(pipInterval);
  // Check every 5 seconds, but only push when content actually changed
  pipInterval = setInterval(() => {
    if (!pipActive) return;
    pushPipContentIfChanged();
  }, 5000);
}

async function pipToggle() {
  if (pipActive) { await pipClose(); return; }
  const ok = await pipOpen();
  if (!ok) showToast('Failed to open PiP window', '⚠️');
}

async function pipClose() {
  pipActive = false;
  _lastPipHtml = '';
  _pipStartupDeferred = false; // Reset flag so PiP can be restored again later
  if (pipInterval) { clearInterval(pipInterval); pipInterval = null; }
  await window.api.closePip();
  document.getElementById('pipBtn').textContent = '📺';
  document.getElementById('pipBtn').title = 'Pop Out Ticker';
}

// Defer PiP restoration so the main UI can render first — no morning lag
async function restorePipState() {
  if (_pipStartupDeferred) return;
  _pipStartupDeferred = true;
  // Wait for UI to fully paint before opening PiP window
  await new Promise(r => setTimeout(r, 300));
  const wasActive = await window.api.getPipState();
  if (wasActive) {
    const ok = await pipOpen();
    if (ok) showToast('PiP reconnected', '📺');
  }
}

// --- Floating Pomodoro ---
async function pomodoroToggle() {
  if (pomodoroActive) {
    await window.api.closePomodoro();
    pomodoroActive = false;
    const btn = document.getElementById('pomoFloatBtn');
    if (btn) { btn.textContent = '⏱️'; btn.title = 'Floating Pomodoro'; }
    return;
  }
  const ok = await window.api.openPomodoro();
  if (ok) {
    pomodoroActive = true;
    const btn = document.getElementById('pomoFloatBtn');
    if (btn) { btn.textContent = '🔴'; btn.title = 'Close Floating Pomodoro'; }
  } else {
    showToast('Failed to open Pomodoro window', '⚠️');
  }
}

async function restorePomodoroState() {
  if (_pomodoroStartupDeferred) return;
  _pomodoroStartupDeferred = true;
  await new Promise(r => setTimeout(r, 400));
  const state = await window.api.getPomodoroState();
  if (state && state.active) {
    // Actually (re)open the floating window — only flipping the local flag
    // left the button showing "open" while no window existed (and vice
    // versa). openPomodoro is idempotent in main if it is already open.
    const ok = await window.api.openPomodoro().catch(() => false);
    if (ok) {
      pomodoroActive = true;
      const btn = document.getElementById('pomoFloatBtn');
      if (btn) { btn.textContent = '🔴'; btn.title = 'Close Floating Pomodoro'; }
    }
  }
}

// Sync pomodoro state from main process
window._syncPomodoroState = function(state) {
  // Update local pomodoro state if needed
  if (state && state.active !== undefined) {
    pomodoroActive = state.active;
    const btn = document.getElementById('pomoFloatBtn');
    if (btn) {
      btn.textContent = pomodoroActive ? '🔴' : '⏱️';
      btn.title = pomodoroActive ? 'Close Floating Pomodoro' : 'Floating Pomodoro';
    }
  }
};

// Delta-time ticker loop. It STOPS (does not reschedule) while paused, the
// window is hidden, or content is empty. The old loop rescheduled every
// frame forever, keeping the compositor busy at 60fps even when the ticker
// was paused or covered — a standing background lag. startTickerLoop()
// restarts it on mouseleave / visibilitychange / new content. DOM is
// written only once at least 1px has accumulated, not every frame.
let _tickerLastTs = 0;
let _tickerCarry = 0;
let _lastTickerHtml = null;

function startTickerLoop() {
  if (_tickerRafId) return;
  _tickerLastTs = 0;
  _tickerCarry = 0;
  _tickerRafId = requestAnimationFrame(tickerFrame);
}

function tickerFrame(ts) {
  if (_tickerPaused || document.hidden || _tickerContentWidth <= 0 || data.settings.showInAppTicker === false) {
    _tickerRafId = null;
    _tickerLastTs = 0;
    _tickerCarry = 0;
    return;
  }
  if (_tickerLastTs) {
    const dt = Math.min(100, ts - _tickerLastTs) / 16.6667;
    _tickerCarry += _tickerSpeed * dt;
    if (_tickerCarry >= 1) {
      _tickerPos -= _tickerCarry;
      _tickerCarry = 0;
      if (Math.abs(_tickerPos) >= _tickerContentWidth) _tickerPos += _tickerContentWidth;
      const ticker = document.getElementById('todoTicker');
      if (ticker) ticker.style.transform = 'translate3d(' + _tickerPos + 'px, 0, 0)';
    }
  }
  _tickerLastTs = ts;
  _tickerRafId = requestAnimationFrame(tickerFrame);
}

function renderTicker() {
  const html = getTickerHTML();
  const ticker = document.getElementById('todoTicker');
  if (!ticker) return;

  // Save scroll ratio so we can restore position after content swap
  // (same approach as the PiP ticker - prevents visual jump on every todo change)
  const ratio = _tickerContentWidth > 0
    ? Math.min(0.99, Math.abs(_tickerPos) / _tickerContentWidth)
    : 0;

  if (html && html.trim()) {
    // Unchanged content: keep the existing DOM/train (no innerHTML rebuild,
    // no scrollWidth layout pass) — renderAll() calls this on every change.
    if (html !== _lastTickerHtml || _tickerContentWidth <= 0) {
      // Duplicate the single copy enough times to fill at least 2x the viewport
      // for a seamless loop regardless of item count. Capped: a short title on
      // a wide window otherwise repeats dozens of times for no benefit.
      ticker.innerHTML = html;
      const singleW = ticker.scrollWidth || 1;
      const viewW = (ticker.parentElement && ticker.parentElement.clientWidth) || 400;
      const copies = Math.min(6, Math.max(2, Math.ceil((viewW * 2) / singleW)));
      if (copies > 1) ticker.innerHTML = html.repeat(copies);

      _tickerContentWidth = singleW;
      _tickerPos = -(ratio * _tickerContentWidth);
      if (Math.abs(_tickerPos) >= _tickerContentWidth) _tickerPos = 0;
      ticker.style.transform = 'translate3d(' + _tickerPos + 'px, 0, 0)';

      // Speed for ~25s full cycle at 60fps
      _tickerSpeed = Math.max(0.3, Math.min(3.0, _tickerContentWidth / (25 * 60)));
      _lastTickerHtml = html;
    }
    startTickerLoop();
  } else {
    // Empty state — show static fallback, stop RAF loop
    ticker.innerHTML = '<span class="ticker-item">✅ All caught up — no pending tasks!</span>';
    ticker.style.transform = 'translateX(0)';
    _tickerPos = 0;
    _tickerContentWidth = 0;
    _lastTickerHtml = null;
    if (_tickerRafId) {
      cancelAnimationFrame(_tickerRafId);
      _tickerRafId = null;
    }
  }

  // Push to PiP immediately when content changes (not just on the 5s poll)
  if (pipActive) pushPipContentIfChanged();

  // Keep PiP interval running if PiP is active
  if (pipActive && !pipInterval) {
    startPipInterval();
  }
}

function updateMeta() {
  const total = data.todos.length;
  const pending = data.todos.filter(t => !t.completed).length;
  const done = data.todos.filter(t => t.completed).length;
  document.getElementById('todoCount').textContent = `${pending} pending`;
  document.getElementById('countAll').textContent = total;
  document.getElementById('countPending').textContent = pending;
  document.getElementById('countDone').textContent = done;
  document.getElementById('clearCompleted').classList.toggle('hidden', done === 0);
}

// --- Speed Dial ---
function toggleSpeedDial() {
  const dial = document.getElementById('speedDial');
  const actions = document.getElementById('speedDialActions');
  const backdrop = document.getElementById('speedDialBackdrop');
  const isOpen = !actions.classList.contains('hidden');
  if (!isOpen) {
    actions.classList.remove('hidden');
    backdrop.classList.remove('hidden');
    dial.classList.add('open');
    // Re-trigger animations by resetting display
    document.querySelectorAll('.sd-action').forEach((el, i) => {
      el.style.animation = 'none';
      el.offsetHeight; // force reflow
      el.style.animation = '';
    });
  } else {
    closeSpeedDial();
  }
}
function closeSpeedDial() {
  const dial = document.getElementById('speedDial');
  const actions = document.getElementById('speedDialActions');
  const backdrop = document.getElementById('speedDialBackdrop');
  actions.classList.add('hidden');
  backdrop.classList.add('hidden');
  dial.classList.remove('open');
}

let _lastTodosHtml = null;

function renderTodos(animate) {
  const list = getFilteredTodos();
  const container = document.getElementById('todoList');
  const empty = document.getElementById('emptyState');
  container.classList.remove('hidden');
  container.classList.toggle('no-anim', !animate);

  if (list.length === 0) {
    container.innerHTML = '';
    empty.classList.remove('hidden');
    document.getElementById('emptyTitle').textContent = 'No todos yet';
    document.getElementById('emptySubtitle').textContent = 'Click + to add your first todo';
    _lastTodosHtml = '';
    return;
  }
  empty.classList.add('hidden');

  // Tag lookups used to be O(todos * tags); one Map pass instead.
  const tagById = new Map(data.tags.map(t => [t.id, t]));
  const html = list.map((todo, idx) => {
    const pinIcon = todo.pinned ? '📌' : '📍';
    const todoTags = (todo.tagIds || []).map(id => tagById.get(id)).filter(Boolean);
    const tagDots = todoTags.slice(0, 4).map(t => `<span class="tag-dot" style="background:${t.color}"></span>`).join('');
    const moreTag = todoTags.length > 4 ? `<span class="tag-dot more">+${todoTags.length - 4}</span>` : '';
    const tagDotsHtml = (tagDots || moreTag) ? `<div class="tag-dots">${tagDots}${moreTag}</div>` : '';
    const tagBadges = todoTags.map(t => `<span class="todo-tag-badge" style="background:${t.color}">${escapeHtml(t.name)}</span>`).join('');
    const tagRow = tagBadges ? `<div class="todo-tags-row">${tagBadges}</div>` : '';
    const desc = todo.description ? `<div class="todo-desc">${mdToHtml(todo.description)}</div>` : '';

    let dueHtml = '';
    if (todo.dueDate) {
      const due = new Date(todo.dueDate + 'T23:59:59');
      const isOverdue = due < new Date() && !todo.completed;
      dueHtml = `<div class="todo-due ${isOverdue ? 'overdue' : 'normal'}">📅 ${formatDate(todo.dueDate)}</div>`;
    }

    // Recurring badge
    let recurHtml = '';
    if (todo.recurring && todo.recurring.type !== 'none') {
      recurHtml = `<span class="todo-recur-badge">🔄 ${todo.recurring.type}</span>`;
    }

    // Reminder badge
    let remindHtml = '';
    if (todo.reminderAt) {
      remindHtml = `<span class="todo-remind-badge">⏰</span>`;
    }

    // Subtasks
    let subtaskHtml = '';
    if (todo.subtasks && todo.subtasks.length > 0) {
      const doneCount = todo.subtasks.filter(s => s.done).length;
      const pct = Math.round((doneCount / todo.subtasks.length) * 100);
      subtaskHtml = `
        <div class="todo-subtask-progress">
          <span class="subtask-count">📋 ${doneCount}/${todo.subtasks.length}</span>
          <div class="subtask-bar"><div class="subtask-fill" style="width:${pct}%"></div></div>
        </div>`;
    }

    // Drag handle
    return `
      <div class="todo-card ${todo.completed ? 'completed' : ''} ${todo.pinned ? 'pinned' : ''}" data-id="${todo.id}" style="animation-delay:${Math.min(idx, 12) * 40}ms" onclick="editTodo(${todo.id})">
        <div class="todo-row1">
          <span class="pin-icon ${todo.pinned ? 'pinned' : ''}" onclick="event.stopPropagation();togglePin(${todo.id})" title="${todo.pinned ? 'Unpin' : 'Pin to top'}">${pinIcon}</span>
          <div class="todo-checkbox ${todo.completed ? 'checked' : ''}" onclick="event.stopPropagation();toggleTodo(${todo.id})"></div>
          ${tagDotsHtml}
          <span class="todo-title">${escapeHtml(todo.title)}</span>
          ${recurHtml}${remindHtml}
          <span class="priority-badge priority-${todo.priority}">${capitalize(todo.priority)}</span>
          <div class="todo-actions">
            <button class="todo-action-btn" onclick="event.stopPropagation();editTodo(${todo.id})" title="Edit">✏️</button>
            <button class="todo-action-btn delete" onclick="event.stopPropagation();deleteTodo(${todo.id})" title="Delete">🗑️</button>
          </div>
        </div>
        ${tagRow}${desc}${dueHtml}${subtaskHtml}
      </div>`;
  }).join('');

  // Skip the DOM rebuild when nothing visible changed: a full-list innerHTML
  // swap replays every card animation and is a major source of PC lag.
  if (!animate && html === _lastTodosHtml) return;
  _lastTodosHtml = html;
  container.innerHTML = html;
}

// --- Markdown helpers ---
function mdToHtml(text) {
  if (!text) return '';
  let html = escapeHtml(text);
  // Inline code
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  // Bold
  html = html.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  // Italic
  html = html.replace(/_([^_]+)_/g, '<i>$1</i>');
  // Underline
  html = html.replace(/__(.+?)__/g, '<u>$1</u>');
  // Checklist items (must be before list items)
  html = html.replace(/^- \[x\] (.*)$/gim, '<label class="md-checklist"><input type="checkbox" checked disabled><span>$1</span></label>');
  html = html.replace(/^- \[ \] (.*)$/gim, '<label class="md-checklist"><input type="checkbox" disabled><span>$1</span></label>');
  // Bullet list items
  html = html.replace(/^• (.*)$/gim, '<li>$1</li>');
  html = html.replace(/^- (.*)$/gim, '<li>$1</li>');
  // Paragraphs (double newlines)
  html = html.split(/\n\n+/).map(p => {
    p = p.trim();
    if (!p) return '';
    if (p.startsWith('<') && (p.endsWith('>') || p.endsWith('</label>'))) return p;
    if (p.startsWith('<li>')) return '<ul>' + p.replace(/<\/li>(<li>)/g, '$1') + '</ul>';
    return '<p>' + p + '</p>';
  }).join('\n');
  // Single newlines within paragraphs
  html = html.replace(/<\/p>\n<p>/g, '</p>\n<p>');
  html = html.replace(/(?<!<\/[^>]*)\n(?!<)/g, '<br>');
  return html;
}

// --- Rich text helpers ---
function richBold() { wrapSelection('**', '**'); }
function richItalic() { wrapSelection('_', '_'); }
function richUnderline() { wrapSelection('__', '__'); }
function richList() {
  const ta = document.getElementById('todoDesc');
  const start = ta.selectionStart;
  ta.value = ta.value.substring(0, start) + '\n• ' + ta.value.substring(ta.selectionEnd);
  ta.selectionStart = ta.selectionEnd = start + 3;
  ta.focus();
}
function richCode() {
  wrapSelection('`', '`');
}
function richCheckbox() {
  const ta = document.getElementById('todoDesc');
  const start = ta.selectionStart;
  ta.value = ta.value.substring(0, start) + '- [ ] ' + ta.value.substring(ta.selectionEnd);
  ta.selectionStart = ta.selectionEnd = start + 6;
  ta.focus();
}
function wrapSelection(before, after) {
  const ta = document.getElementById('todoDesc');
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const selected = ta.value.substring(start, end);
  ta.value = ta.value.substring(0, start) + before + selected + after + ta.value.substring(end);
  ta.selectionStart = start + before.length;
  ta.selectionEnd = end + before.length;
  ta.focus();
}
let mdPreviewActive = false;
function toggleMdPreview() {
  mdPreviewActive = !mdPreviewActive;
  const ta = document.getElementById('todoDesc');
  const preview = document.getElementById('mdPreview');
  const btn = document.getElementById('mdPreviewBtn');
  ta.classList.toggle('hidden', mdPreviewActive);
  preview.classList.toggle('hidden', !mdPreviewActive);
  if (mdPreviewActive) {
    preview.innerHTML = mdToHtml(ta.value);
  }
  btn.textContent = mdPreviewActive ? '✏️' : '👁️';
  btn.title = mdPreviewActive ? 'Edit' : 'Preview';
}
// Live preview update on input
function onDescInput() {
  if (mdPreviewActive) {
    document.getElementById('mdPreview').innerHTML = mdToHtml(document.getElementById('todoDesc').value);
  }
}

// ===== SMART QUICK ADD =====
function parseNaturalLanguage(text) {
  const result = { title: text, dueDate: null, priority: 'medium', tags: [] };
  let remaining = text;
  // Date patterns
  const datePatterns = [
    { regex: /\b(today)\b/i, offset: 0 },
    { regex: /\b(tomorrow)\b/i, offset: 1 },
    { regex: /\b(next week)\b/i, offset: 7 },
    { regex: /\b(monday|mon)\b/i, offset: (getNextWeekday(1) - new Date().getDate() + 28) % 28 || 7 },
    { regex: /\b(tuesday|tue)\b/i, offset: (getNextWeekday(2) - new Date().getDate() + 28) % 28 || 7 },
    { regex: /\b(wednesday|wed)\b/i, offset: (getNextWeekday(3) - new Date().getDate() + 28) % 28 || 7 },
    { regex: /\b(thursday|thu)\b/i, offset: (getNextWeekday(4) - new Date().getDate() + 28) % 28 || 7 },
    { regex: /\b(friday|fri)\b/i, offset: (getNextWeekday(5) - new Date().getDate() + 28) % 28 || 7 },
    { regex: /\b(saturday|sat)\b/i, offset: (getNextWeekday(6) - new Date().getDate() + 28) % 28 || 7 },
    { regex: /\b(sunday|sun)\b/i, offset: (getNextWeekday(0) - new Date().getDate() + 28) % 28 || 7 },
  ];
  for (const p of datePatterns) {
    const m = remaining.match(p.regex);
    if (m) {
      const d = new Date(); d.setDate(d.getDate() + (p.offset || 0));
      result.dueDate = d.toISOString().split('T')[0];
      remaining = remaining.replace(m[0], '').trim();
      break;
    }
  }
  const dateRegex = /\b(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2,4}))?\b/;
  const dm = remaining.match(dateRegex);
  if (dm && !result.dueDate) {
    const month = parseInt(dm[1]) - 1; const day = parseInt(dm[2]);
    let year = dm[3] ? parseInt(dm[3]) : new Date().getFullYear();
    if (year < 100) year += 2000;
    const d = new Date(year, month, day);
    if (d > new Date()) { result.dueDate = d.toISOString().split('T')[0]; remaining = remaining.replace(dm[0], '').trim(); }
  }
  // Priority
  const priorityMatch = remaining.match(/\b(high|medium|low)\b/i);
  if (priorityMatch) {
    result.priority = priorityMatch[1].toLowerCase();
    remaining = remaining.replace(priorityMatch[0], '').trim();
  }
  // Tags (#hashtag)
  const tagRegex = /#(\w+)/g;
  let tagMatch;
  while ((tagMatch = tagRegex.exec(remaining)) !== null) {
    result.tags.push(tagMatch[1].toLowerCase());
  }
  remaining = remaining.replace(/#\w+/g, '').trim();
  result.title = remaining || result.title;
  return result;
}
function getNextWeekday(day) {
  const d = new Date();
  const current = d.getDay();
  const diff = (day - current + 7) % 7;
  return d.getDate() + (diff === 0 ? 7 : diff);
}
function updateQuickAddPreview() {
  const input = document.getElementById('quickAddInput');
  const preview = document.getElementById('quickAddPreview');
  const chips = document.getElementById('quickAddChips');
  const text = input.value.trim();
  if (!text) { preview.classList.add('hidden'); return; }
  const parsed = parseNaturalLanguage(text);
  let chipHtml = `<span class="qa-chip qa-chip-title">📝 ${escapeHtml(parsed.title)}</span>`;
  if (parsed.dueDate) chipHtml += `<span class="qa-chip qa-chip-date">📅 ${formatDate(parsed.dueDate)}</span>`;
  chipHtml += `<span class="qa-chip qa-chip-priority ${parsed.priority}">${parsed.priority === 'high' ? '🔴' : parsed.priority === 'medium' ? '🟠' : '🟢'} ${capitalize(parsed.priority)}</span>`;
  for (const tag of parsed.tags) {
    const existingTag = data.tags.find(t => t.name.toLowerCase() === tag);
    const color = existingTag ? existingTag.color : 'var(--primary)';
    chipHtml += `<span class="qa-chip qa-chip-tag" style="--tag-color:${color}">#${escapeHtml(tag)}</span>`;
  }
  chips.innerHTML = chipHtml;
  preview.classList.remove('hidden');
}
function quickAddTodo() {
  const input = document.getElementById('quickAddInput');
  const text = input.value.trim();
  if (!text) return;
  const parsed = parseNaturalLanguage(text);
  // Resolve tags - create new ones if they don't exist
  const tagIds = [];
  for (const tagName of parsed.tags) {
    let existing = data.tags.find(t => t.name.toLowerCase() === tagName);
    if (!existing) {
      existing = { id: data.nextTagId++, name: tagName, color: COLORS[data.tags.length % COLORS.length] };
      data.tags.push(existing);
    }
    tagIds.push(existing.id);
  }
  data.todos.push({
    id: data.nextTodoId++, title: parsed.title, description: '', completed: false,
    priority: parsed.priority, dueDate: parsed.dueDate, tagIds, pinned: false,
    subtasks: [], recurring: { type: 'none', interval: 1 }, reminderAt: null,
    reminderFired: false, createdAt: Date.now(), updatedAt: Date.now(), status: 'todo',
  });
  input.value = '';
  document.getElementById('quickAddPreview').classList.add('hidden');
  persist(); renderAll();
  showToast(`"${parsed.title}" added ✨`, '⚡');
}

// --- Actions ---
function toggleTodo(id) {
  const todo = data.todos.find(t => t.id === id);
  if (!todo) return;
  todo.completed = !todo.completed;
  todo.updatedAt = Date.now();
  persist(); renderAll();
  showToast(todo.completed ? `"${todo.title}" done!` : `"${todo.title}" reopened`, todo.completed ? '✅' : '🔄');
}

function togglePin(id) {
  const todo = data.todos.find(t => t.id === id);
  if (!todo) return;
  todo.pinned = !todo.pinned;
  persist(); renderTodos();
  showToast(todo.pinned ? `Pinned 📌` : `Unpinned`, '📌');
}

async function deleteTodo(id) {
  const todo = data.todos.find(t => t.id === id);
  if (!todo) return;
  const result = await window.api.confirmDelete(`Delete "${todo.title}"?`);
  if (result === 1) {
    const deleted = { ...todo };
    data.todos = data.todos.filter(t => t.id !== id);
    data.deletedTodos.unshift(deleted);
    if (data.deletedTodos.length > 5) data.deletedTodos.pop();
    persist(); renderAll();
    showToast(`"${todo.title}" deleted`, '🗑️', 4000, () => {
      data.todos.unshift(data.deletedTodos.shift());
      persist(); renderAll();
    });
  }
}

async function clearCompleted() {
  const count = data.todos.filter(t => t.completed).length;
  if (count === 0) return;
  const result = await window.api.confirmDelete(`Delete ${count} completed todos?`);
  if (result === 1) {
    const cleared = data.todos.filter(t => t.completed);
    data.todos = data.todos.filter(t => !t.completed);
    data.deletedTodos.unshift(...cleared);
    if (data.deletedTodos.length > 10) data.deletedTodos = data.deletedTodos.slice(0, 10);
    persist(); renderAll();
    showToast(`${count} todos cleared`, '🧹');
  }
}

function editTodo(id) {
  const todo = data.todos.find(t => t.id === id);
  if (!todo) return;
  editingTodoId = id;
  document.getElementById('modalTitle').textContent = '📝 Edit Todo';
  document.getElementById('saveBtn').textContent = '💾 Update';
  document.getElementById('todoTitle').value = todo.title;
  document.getElementById('todoDesc').value = todo.description || '';
  document.getElementById('todoDueDate').value = todo.dueDate || '';
  document.getElementById('todoPinned').checked = todo.pinned || false;

  selectedPriority = todo.priority;
  updatePriorityButtons();

  // Reminder
  const hasReminder = !!todo.reminderAt;
  document.getElementById('todoReminder').checked = hasReminder;
  document.getElementById('todoReminderTime').classList.toggle('hidden', !hasReminder);
  if (todo.reminderAt) {
    const d = new Date(todo.reminderAt);
    document.getElementById('todoReminderTime').value = d.toISOString().slice(0, 16);
    document.getElementById('reminderLabel').textContent = `Reminder: ${d.toLocaleString()}`;
  } else {
    document.getElementById('reminderLabel').textContent = 'No reminder set';
  }

  // Tags
  document.querySelectorAll('.tag-option').forEach(el => {
    const tid = parseInt(el.dataset.tagId);
    el.classList.toggle('selected', (todo.tagIds || []).includes(tid));
  });

  openModal('modal');
}

function openAddModal() {
  editingTodoId = null;
  document.getElementById('modalTitle').textContent = '✨ New Todo';
  document.getElementById('saveBtn').textContent = '➕ Add Todo';
  document.getElementById('todoTitle').value = '';
  document.getElementById('todoDesc').value = '';
  document.getElementById('todoDueDate').value = '';
  document.getElementById('todoPinned').checked = false;
  document.getElementById('todoReminder').checked = false;
  document.getElementById('todoReminderTime').classList.add('hidden');
  document.getElementById('reminderLabel').textContent = 'No reminder set';
  selectedPriority = 'medium';
  updatePriorityButtons();
  document.querySelectorAll('.tag-option').forEach(el => el.classList.remove('selected'));
  openModal('modal');
}

function openModal(id) { document.getElementById(id).classList.remove('hidden'); setTimeout(() => document.getElementById('todoTitle').focus(), 150); }
function closeModal() { document.getElementById('modal').classList.add('hidden'); editingTodoId = null; }
function closeTagModal() { document.getElementById('tagModal').classList.add('hidden'); }

function saveTodo() {
  const title = document.getElementById('todoTitle').value.trim();
  if (!title) {
    document.getElementById('todoTitle').style.borderColor = 'var(--error)';
    setTimeout(() => document.getElementById('todoTitle').style.borderColor = '', 1000);
    return;
  }
  const description = document.getElementById('todoDesc').value.trim();
  const dueDate = document.getElementById('todoDueDate').value || null;
  const pinned = document.getElementById('todoPinned').checked;
  const tagIds = Array.from(document.querySelectorAll('.tag-option.selected')).map(el => parseInt(el.dataset.tagId));

  const recurring = { type: 'none', interval: 1, endDate: null };

  // Reminder
  let reminderAt = null;
  if (document.getElementById('todoReminder').checked) {
    const rt = document.getElementById('todoReminderTime').value;
    if (rt) reminderAt = new Date(rt).getTime();
  }

  if (editingTodoId) {
    const todo = data.todos.find(t => t.id === editingTodoId);
    if (todo) {
      // Keep the fields the edit form does not cover: wiping them here
      // silently destroyed a todo's subtasks and its recurring rule every
      // time the user edited the title or date.
      Object.assign(todo, {
        title, description, priority: selectedPriority, dueDate, tagIds, pinned,
        subtasks: todo.subtasks || [],
        recurring: todo.recurring || recurring,
        reminderAt,
        reminderFired: false, updatedAt: Date.now()
      });
      showToast(`"${title}" updated`, '💾');
    }
  } else {
    data.todos.push({
      id: data.nextTodoId++, title, description, completed: false,
      priority: selectedPriority, dueDate, tagIds, pinned,        subtasks: [], recurring, reminderAt,
      reminderFired: false, createdAt: Date.now(), updatedAt: Date.now(),
    });
    showToast(`"${title}" added`, '✨');
  }
  persist(); renderAll(); closeModal();
}



// --- Tags ---
function renderTagSelector() {
  const container = document.getElementById('tagSelector');
  if (!data.tags.length) { container.innerHTML = '<p style="color:var(--text-muted);font-size:13px;">No tags yet. Create in 🏷️</p>'; return; }
  const selectedTagEls = document.querySelectorAll('.tag-option.selected');
  const curTagIds = new Set();
  selectedTagEls.forEach(el => curTagIds.add(parseInt(el.dataset.tagId)));
  container.innerHTML = data.tags.map(t => {
    const isSelected = curTagIds.has(t.id);
    return `<div class="tag-option ${isSelected ? 'selected' : ''}" data-tag-id="${t.id}" onclick="toggleTagOption(this)">
      <span class="tag-option-dot" style="background:${t.color}"></span>${escapeHtml(t.name)}</div>`;
  }).join('');
}
function renderTagList() {
  const container = document.getElementById('tagList');
  container.innerHTML = data.tags.length === 0 ? '<p style="color:var(--text-muted);text-align:center;padding:20px;">No tags yet</p>'
    : data.tags.map(t => `<div class="cat-item">
        <span class="tag-dot" style="background:${t.color};width:14px;height:14px;border-radius:50%;display:inline-block;"></span>
        <span class="cat-name">${escapeHtml(t.name)}</span>
        <button class="todo-action-btn delete" onclick="deleteTag(${t.id})" title="Delete">🗑️</button>
      </div>`).join('');
}
function renderColorPicker() {
  const container = document.getElementById('tagColorPicker');
  if (!container) return;
  container.innerHTML = COLORS.map(c => `<div class="color-dot ${c === selectedTagColor ? 'selected' : ''}" style="background:${c}" onclick="selectTagColor('${c}')"></div>`).join('');
}
function toggleTagOption(el) { el.classList.toggle('selected'); }
function selectTagColor(color) { selectedTagColor = color; renderColorPicker(); }
function addTag() {
  const name = document.getElementById('tagName').value.trim();
  if (!name) return;
  data.tags.push({ id: data.nextTagId++, name, color: selectedTagColor });
  document.getElementById('tagName').value = '';
  selectedTagColor = COLORS[0];
  renderColorPicker(); renderTagList(); renderTagSelector(); persist();
  showToast(`Tag "${name}" created`, '🏷️');
}
async function deleteTag(id) {
  const tag = data.tags.find(t => t.id === id);
  if (!tag) return;
  const result = await window.api.confirmDelete(`Delete tag "${tag.name}"?`);
  if (result === 1) {
    data.tags = data.tags.filter(t => t.id !== id);
    data.todos.forEach(t => { if (t.tagIds) t.tagIds = t.tagIds.filter(tid => tid !== id); });
    renderTagList(); renderTagSelector(); renderTodos(); persist();
  }
}
function openTagModal() { document.getElementById('tagModal').classList.remove('hidden'); renderColorPicker(); renderTagList(); }
function updatePriorityButtons() {
  document.querySelectorAll('.priority-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.priority === selectedPriority));
}

// --- Utils ---
function escapeHtml(text) { const div = document.createElement('div'); div.textContent = String(text); return div.innerHTML; }
function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
function formatDate(dateStr) { const d = new Date(dateStr + 'T00:00:00'); return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); }
function setQuickDate(offset) { const d = new Date(); d.setDate(d.getDate() + offset); document.getElementById('todoDueDate').value = d.toISOString().split('T')[0]; }

// --- Events ---
function bindEvents() {
  document.getElementById('addBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleSpeedDial(); });
  document.getElementById('saveBtn').addEventListener('click', saveTodo);
  document.getElementById('themeToggle').addEventListener('click', toggleTheme);
  document.getElementById('pipBtn').addEventListener('click', pipToggle);
  document.getElementById('pomoFloatBtn').addEventListener('click', pomodoroToggle);
  document.getElementById('settingsBtn').addEventListener('click', openSettings);
  bindLiquidGlassControls();
  document.getElementById('setShowTicker').addEventListener('change', async function () {
    data.settings.showInAppTicker = this.checked;
    applyInAppTickerVisibility();
    await persist();
    showToast(this.checked ? 'Ticker bar shown' : 'Ticker bar hidden', '📺');
  });
  document.getElementById('setPipEnabled').addEventListener('change', async function () {
    if (this.checked !== pipActive) await pipToggle();
    this.checked = !!pipActive;
  });
  document.getElementById('setPomoEnabled').addEventListener('change', async function () {
    if (this.checked !== pomodoroActive) await pomodoroToggle();
    this.checked = !!pomodoroActive;
  });
  document.querySelectorAll('#setPomoDefaultMode .settings-seg-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      document.querySelectorAll('#setPomoDefaultMode .settings-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
      await savePomodoroWindowSettings({ pomodoroDefaultMode: btn.dataset.mode });
      showToast(btn.dataset.mode === 'expanded' ? 'Pomodoro opens as the expanded panel' : 'Pomodoro opens as mini (setup / pill)', '⏱️');
    });
  });
  document.getElementById('setThemeSelect').addEventListener('change', function () {
    currentTheme = this.value;
    localStorage.setItem('theme', currentTheme);
    applyTheme();
    const t = THEMES.find(x => x.id === currentTheme);
    showToast(`Theme: ${t ? t.label : currentTheme}`, t ? t.icon : '🎨');
  });
  document.getElementById('setGlassEffect').addEventListener('change', async function () {
    data.settings.glassEffect = this.checked;
    applyAppearanceSettings();
    await persist();
    showToast(this.checked ? 'Frosted glass on' : 'Frosted glass off', '🪟');
  });
  document.getElementById('setReduceMotion').addEventListener('change', async function () {
    data.settings.reduceMotion = this.checked;
    _tickerPaused = this.checked || !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    applyAppearanceSettings();
    await persist();
    if (!this.checked) startTickerLoop();
    showToast(this.checked ? 'Reduced motion on' : 'Reduced motion off', '🍃');
  });
  document.getElementById('clearCompleted').addEventListener('click', clearCompleted);
  document.getElementById('manageTags').addEventListener('click', openTagModal);
  document.getElementById('addTagBtn').addEventListener('click', addTag);
  document.getElementById('quickAddBtn').addEventListener('click', quickAddTodo);
  document.getElementById('quickAddInput').addEventListener('input', updateQuickAddPreview);
  document.getElementById('quickAddInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); quickAddTodo(); } });

  document.getElementById('clearDate').addEventListener('click', () => { document.getElementById('todoDueDate').value = ''; });  document.getElementById('todoReminder').addEventListener('change', function () {
    document.getElementById('todoReminderTime').classList.toggle('hidden', !this.checked);
    document.getElementById('reminderLabel').textContent = this.checked ? 'Set reminder time' : 'No reminder set';
  });
  document.getElementById('todoReminderTime').addEventListener('change', function () {
    if (this.value) {
      document.getElementById('reminderLabel').textContent = `Reminder: ${new Date(this.value).toLocaleString()}`;
    }
  });

  document.querySelectorAll('.filter-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      currentFilter = chip.dataset.filter;
      renderTodos(true);
    });
  });

  document.querySelectorAll('.priority-btn').forEach(btn => {
    btn.addEventListener('click', () => { selectedPriority = btn.dataset.priority; updatePriorityButtons(); });
  });

  document.querySelectorAll('.quick-date-btn').forEach(btn => {
    btn.addEventListener('click', () => setQuickDate(parseInt(btn.dataset.offset)));
  });

  document.getElementById('tagName').addEventListener('keydown', (e) => { if (e.key === 'Enter') addTag(); });
  document.getElementById('todoTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveTodo(); });

  document.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', () => overlay.parentElement.classList.add('hidden'));
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeSpeedDial();
      document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden'));
    }
    if ((e.key === 'n' || e.key === 'N') && !e.target.matches('input, textarea, select')) { e.preventDefault(); toggleSpeedDial(); }

  });
}

// Global
window.toggleSpeedDial = toggleSpeedDial; window.closeSpeedDial = closeSpeedDial;
window.toggleTodo = toggleTodo; window.togglePin = togglePin; window.deleteTodo = deleteTodo;
window.editTodo = editTodo; window.closeModal = closeModal; window.closeTagModal = closeTagModal;
window.openSettings = openSettings; window.closeSettings = closeSettings;
window.selectTagColor = selectTagColor; window.deleteTag = deleteTag;
window.toggleTagOption = toggleTagOption;

window.richBold = richBold; window.richItalic = richItalic; window.richUnderline = richUnderline; window.richList = richList;
window.richCode = richCode; window.richCheckbox = richCheckbox; window.toggleMdPreview = toggleMdPreview; window.onDescInput = onDescInput;
window.applySmartList = applySmartList; window.applySmartListById = applySmartListById; window.deleteSmartList = deleteSmartList;

// ============================================================
// CREATIVE UPGRADES: Confetti, Command Palette, Header Clock
// ============================================================

// ---------- Header Clock ----------
let _clockInterval = null;
function startHeaderClock() {
  const el = document.getElementById('headerClock');
  if (!el) return;
  const tick = () => {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    el.textContent = `${hh}:${mm}`;
    el.title = d.toLocaleDateString('en-US', { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }) + ' · ' + d.toLocaleTimeString();
  };
  tick();
  if (_clockInterval) clearInterval(_clockInterval);
  // Align the first refresh to the next minute boundary, then every 60s
  const msToNextMinute = (60 - new Date().getSeconds()) * 1000;
  _clockInterval = setInterval(tick, 60000);
  setTimeout(() => { tick(); if (_clockInterval) clearInterval(_clockInterval); _clockInterval = setInterval(tick, 60000); }, msToNextMinute);
}

// ---------- Confetti ----------
let _confettiRaf = null;
function launchConfetti() {
  const canvas = document.getElementById('confettiCanvas');
  if (!canvas) return;
  // Cancel any previous burst so bursts never overlap on the shared canvas
  if (_confettiRaf) cancelAnimationFrame(_confettiRaf);
  const ctx = canvas.getContext('2d');
  const DPR = window.devicePixelRatio || 1;
  canvas.width = window.innerWidth * DPR;
  canvas.height = window.innerHeight * DPR;
  ctx.scale(DPR, DPR);

  const palette = [
    '#E53935', '#FB8C00', '#FDD835', '#43A047', '#1E88E5',
    '#8E24AA', '#FF4081', '#00ACC1', '#FFD700', '#FF6B6B',
  ];
  const parts = [];
  const count = 90;
  const W = window.innerWidth, H = window.innerHeight;
  const startX = W / 2;
  const startY = H * 0.42;

  for (let i = 0; i < count; i++) {
    const angle = Math.random() * Math.PI * 2;
    const speed = 5 + Math.random() * 9;
    parts.push({
      x: startX, y: startY,
      vx: Math.cos(angle) * speed * (0.5 + Math.random()),
      vy: Math.sin(angle) * speed - 3,
      size: 4 + Math.random() * 6,
      color: palette[Math.floor(Math.random() * palette.length)],
      rot: Math.random() * Math.PI,
      vrot: (Math.random() - 0.5) * 0.3,
      shape: Math.random() < 0.5 ? 'rect' : 'circle',
      life: 1,
    });
  }

  const gravity = 0.22;
  let raf = null;
  let start = null;
  const duration = 1800;

  function frame(ts) {
    if (!start) start = ts;
    const elapsed = ts - start;
    ctx.clearRect(0, 0, W, H);
    for (const p of parts) {
      p.vy += gravity;
      p.vx *= 0.99;
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vrot;
      p.life = Math.max(0, 1 - elapsed / duration);
      ctx.save();
      ctx.globalAlpha = p.life;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      if (p.shape === 'rect') {
        ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
      } else {
        ctx.beginPath();
        ctx.arc(0, 0, p.size / 2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
    if (elapsed < duration) {
      raf = requestAnimationFrame(frame);
    } else {
      ctx.clearRect(0, 0, W, H);
      _confettiRaf = null;
    }
  }
  raf = requestAnimationFrame(frame);
  _confettiRaf = raf;
}

// ---------- Command Palette ----------
let paletteOpen = false;
let paletteItems = [];
let paletteIndex = 0;

function getPaletteCommands(query) {
  const q = (query || '').toLowerCase().trim();
  const defaults = getDefaultSmartLists();
  const user = (data.smartLists || []).filter(s => !s.builtin);
  const allLists = defaults.concat(user);

  const cmds = [
    { icon: '✏️', label: 'New Todo', hint: 'N', run: () => openAddModal() },
    { icon: '⚡', label: 'Quick Add', hint: 'focus bar', run: () => setTimeout(() => document.getElementById('quickAddInput').focus(), 30) },
    { icon: '🏷️', label: 'Manage Tags', hint: 'tags', run: openTagModal },
    { icon: '⚙️', label: 'Settings', hint: 'ticker · pomodoro · glass', run: openSettings },
    { icon: '📺', label: 'Pop Out Ticker', hint: 'pip', run: pipToggle },
    { icon: '⏱️', label: 'Floating Pomodoro', hint: 'focus', run: pomodoroToggle },
    { icon: '☀️', label: 'Next Theme', hint: 'light/dark/neo', run: toggleTheme },
    { icon: '🧹', label: 'Clear Completed', hint: 'delete done', run: clearCompleted },
    { icon: '👁️', label: 'All Todos', hint: 'filter', run: () => setFilterFromPalette('all') },
    { icon: '⏳', label: 'Pending', hint: 'filter', run: () => setFilterFromPalette('pending') },
    { icon: '✅', label: 'Done', hint: 'filter', run: () => setFilterFromPalette('done') },
  ];

  for (const sl of allLists) {
    cmds.push({ icon: sl.icon, label: `Smart List: ${sl.name}`, hint: 'smart', run: () => applySmartListById(sl.id) });
  }

  if (!q) return cmds;
  return cmds.filter(c =>
    (c.label + ' ' + c.hint + ' ' + c.icon).toLowerCase().includes(q)
  );
}

function setFilterFromPalette(f) {
  currentFilter = f;
  document.querySelectorAll('.filter-chip').forEach(c => c.classList.toggle('active', c.dataset.filter === f));
  activeSmartListId = null;
  renderSmartLists();
  renderTodos(true);
}

function renderPalette() {
  const box = document.getElementById('paletteResults');
  const empty = document.getElementById('paletteEmpty');
  if (!box) return;
  const query = document.getElementById('paletteInput').value;
  paletteItems = getPaletteCommands(query);
  if (!paletteItems.length) {
    box.innerHTML = '<div class="palette-item" style="opacity:0.6;cursor:default;"><span class="pi-icon">🔍</span><span class="pi-label">No matching commands</span></div>';
    if (empty) empty.textContent = '0 results';
    return;
  }
  paletteIndex = Math.min(paletteIndex, paletteItems.length - 1);
  box.innerHTML = paletteItems.map((c, i) => `
    <div class="palette-item ${i === paletteIndex ? 'active' : ''}" data-idx="${i}" onmousemove="paletteHover(${i})" onclick="paletteRun(${i})">
      <span class="pi-icon">${c.icon}</span>
      <span class="pi-label">${escapeHtml(c.label)}</span>
      <span class="pi-hint">${escapeHtml(c.hint)}</span>
    </div>`).join('');
  if (empty) empty.textContent = paletteItems.length + ' command' + (paletteItems.length > 1 ? 's' : '');
}

function openPalette() {
  paletteOpen = true;
  document.getElementById('paletteOverlay').classList.remove('hidden');
  document.getElementById('paletteInput').value = '';
  paletteIndex = 0;
  renderPalette();
  setTimeout(() => document.getElementById('paletteInput').focus(), 30);
}

function closePalette() {
  paletteOpen = false;
  document.getElementById('paletteOverlay').classList.add('hidden');
}

window.paletteHover = function(i) { paletteIndex = i; renderPalette(); };
window.paletteRun = function(i) {
  const cmd = paletteItems[i];
  if (!cmd) return;
  closePalette();
  cmd.run();
};

function paletteKey(e) {
  if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
    e.preventDefault();
    if (paletteOpen) closePalette(); else openPalette();
    return;
  }
  if (!paletteOpen) return;
  if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); paletteIndex = Math.min(paletteIndex + 1, paletteItems.length - 1); renderPalette(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); paletteIndex = Math.max(paletteIndex - 1, 0); renderPalette(); }
  else if (e.key === 'Enter') { e.preventDefault(); window.paletteRun(paletteIndex); }
}

// ---------- Wire upgrades into init ----------
function initCreativeUpgrades() {
  startHeaderClock();
  const overlay = document.getElementById('paletteOverlay');
  if (overlay) {
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closePalette(); });
  }
  const input = document.getElementById('paletteInput');
  if (input) {
    input.addEventListener('input', () => { paletteIndex = 0; renderPalette(); });
  }
  document.addEventListener('keydown', paletteKey);
}

// Celebrate when a task is completed
const _origToggleTodo = window.toggleTodo;
window.toggleTodo = function(id) {
  const todo = data.todos.find(t => t.id === id);
  const completing = todo && !todo.completed;
  _origToggleTodo(id);
  if (completing) launchConfetti();
};

initCreativeUpgrades();

init();
