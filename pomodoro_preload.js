const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pomodoroApi', {
  onState: (callback) => {
    ipcRenderer.on('pomodoro:set-state', (_, state) => callback(state));
  },
  onTheme: (callback) => {
    ipcRenderer.on('pomodoro:set-theme', (_, theme) => callback(theme));
  },
  closePomodoro: () => {
    ipcRenderer.invoke('pomodoro:close');
  },
  sendCommand: (command) => {
    ipcRenderer.invoke('pomodoro:command', command);
  },
  getSettings: () => {
    return ipcRenderer.invoke('pomodoro:get-settings');
  },
  saveSettings: (settings) => {
    ipcRenderer.invoke('pomodoro:save-settings', settings);
  },
  resizeWindow: (width, height, resizable) => {
    return ipcRenderer.invoke('pomodoro:resize', width, height, !!resizable);
  },
  // Phase 2 additions: direct access to the engine that now lives in the
  // main process (source of truth for every surface).
  fullState: () => {
    return ipcRenderer.invoke('pomodoro:full-state');
  },
  op: (name, args) => {
    return ipcRenderer.invoke('pomodoro:op', name, args);
  },
  sessions: (limit) => {
    return ipcRenderer.invoke('pomodoro:sessions', limit);
  },
  stats: () => {
    return ipcRenderer.invoke('pomodoro:stats');
  },
  todos: () => {
    return ipcRenderer.invoke('pomodoro:todos');
  },
  exportCsv: () => {
    return ipcRenderer.invoke('pomodoro:export-csv');
  },
  setMode: (mode) => {
    // Both modes keep the pill/panel always-on-top (expanded used to release
    // it and sink behind other windows; that behaviour was removed in PR #2).
    return ipcRenderer.invoke('pomodoro:set-mode', mode);
  },
});
