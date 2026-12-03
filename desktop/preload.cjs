'use strict';

const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('desktopPet', {
  setIgnoreMouseEvents(ignore) {
    ipcRenderer.send('pet:ignore-mouse', Boolean(ignore));
  },
  moveWindow(dx, dy) {
    ipcRenderer.send('pet:move', {
      dx: Number(dx) || 0,
      dy: Number(dy) || 0,
    });
  },
  openPanel(conversationId) {
    ipcRenderer.send('pet:open-panel', conversationId);
  },
  quitApp() {
    ipcRenderer.send('pet:quit');
  },
});
