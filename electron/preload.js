"use strict";

/**
 * Preload script — bridge sécurisé entre Electron main et le rendu web.
 * Expose un objet global `window.electronAPI` aux pages overlay/detector/main.
 */

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  // Detector → main
  notifyWakeWord: (payload) => ipcRenderer.send("wake:detected", payload || {}),
  // Compat ascendante (anciens builds)
  notifyClap: () => ipcRenderer.send("wake:detected", {}),
  // Overlay → main
  closeOverlay: () => ipcRenderer.send("overlay:close"),
  openMain: () => ipcRenderer.send("overlay:open-main"),
  quitApp: () => ipcRenderer.send("app:quit"),
  // main → renderer
  onTriggerMic: (cb) => ipcRenderer.on("overlay:trigger-mic", (_e, payload) => cb(payload)),
  onSetEnabled: (cb) => ipcRenderer.on("detector:set-enabled", (_e, v) => cb(v)),
  onSetWakeWord: (cb) => ipcRenderer.on("detector:set-wake-word", (_e, w) => cb(w)),
  // Marqueur: la page sait qu'elle est dans Electron
  isElectron: true,
});
