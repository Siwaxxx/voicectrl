"use strict";

/**
 * VoiceCTRL — process principal Electron
 *
 *  - Lance le serveur Express (server.js) comme child_process
 *  - Crée 3 fenêtres:
 *      • mainWindow     — interface complète (cachée par défaut, ouverte depuis le tray)
 *      • overlayWindow  — micro flottant transparent toujours au-dessus
 *      • detectorWindow — invisible, écoute le mic et déclenche sur le mot d'activation
 *  - Tray system avec menu contextuel
 *  - Fermer la fenêtre principale = retour au tray (pas quit)
 */

const { app, BrowserWindow, Tray, Menu, ipcMain, screen, globalShortcut, nativeImage, dialog, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

// L'auto-updater n'est utile que dans une build packagée (et seulement si le
// publish provider GitHub est correctement configuré dans package.json).
let autoUpdater = null;
try {
  autoUpdater = require("electron-updater").autoUpdater;
} catch (_) {
  // electron-updater absent en dev → on ignore.
}

const SERVER_URL = `http://127.0.0.1:${process.env.PORT || 5174}`;

let serverProcess = null;
let tray = null;
let mainWindow = null;
let overlayWindow = null;
let detectorWindow = null;
let isQuitting = false;

/* ---------- Single instance lock ---------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

/* ---------- Boot le serveur Express ---------- */
function startServer() {
  return new Promise((resolve, reject) => {
    const serverPath = path.join(__dirname, "..", "server.js");
    // Données inscriptibles (JSON, etc.) hors app.asar — obligatoire pour le build installé
    const runtimeDataDir = path.join(app.getPath("userData"), "runtime");
    try {
      fs.mkdirSync(runtimeDataDir, { recursive: true });
    } catch (e) {
      console.error("[main] mkdir runtime data:", e.message);
    }
    const userEnvPath = path.join(app.getPath("userData"), ".env");
    const extraEnv = {
      ELECTRON_RUN_AS_NODE: "1",
      VOICECTRL_DATA_DIR: runtimeDataDir,
    };
    if (fs.existsSync(userEnvPath)) {
      extraEnv.DOTENV_CONFIG_PATH = userEnvPath;
    }
    serverProcess = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        ...extraEnv,
      },
      cwd: path.join(__dirname, ".."),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let booted = false;
    const onData = (buf) => {
      const txt = buf.toString();
      process.stdout.write("[server] " + txt);
      if (!booted && /VoiceCTRL prêt/i.test(txt)) {
        booted = true;
        resolve();
      }
    };
    serverProcess.stdout.on("data", onData);
    serverProcess.stderr.on("data", (b) => process.stderr.write("[server] " + b.toString()));
    serverProcess.on("error", reject);
    serverProcess.on("exit", (code) => {
      console.log("[server] exited with code", code);
      if (!isQuitting) app.quit();
    });
    setTimeout(() => {
      if (!booted) resolve(); // timeout doux: on continue de toute façon
    }, 5000);
  });
}

function stopServer() {
  if (serverProcess && !serverProcess.killed) {
    try { serverProcess.kill(); } catch {}
    serverProcess = null;
  }
}

/* ---------- Fenêtres ---------- */

function createMainWindow() {
  if (mainWindow) return mainWindow;
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 920,
    minHeight: 640,
    backgroundColor: "#0b0b10",
    autoHideMenuBar: true,
    show: false,
    icon: getIconPath(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadURL(SERVER_URL);
  let fallbackShowTimer = setTimeout(() => {
    fallbackShowTimer = null;
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      console.warn("[main] fenêtre toujours cachée après 6s — affichage forcé");
      mainWindow.show();
    }
  }, 6000);
  const clearFallback = () => {
    if (fallbackShowTimer) {
      clearTimeout(fallbackShowTimer);
      fallbackShowTimer = null;
    }
  };
  mainWindow.once("ready-to-show", () => {
    clearFallback();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });
  // Si le serveur local ne répond pas, ready-to-show peut ne jamais arriver → fenêtre invisible
  mainWindow.webContents.on("did-fail-load", (_e, code, desc, validatedURL, isMainFrame) => {
    if (!isMainFrame || !mainWindow || mainWindow.isDestroyed()) return;
    console.error("[main] did-fail-load", code, desc, validatedURL);
    clearFallback();
    const safeDesc = String(desc || "").replace(/</g, "&lt;");
    const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"/><title>VoiceCTRL</title>
<style>body{font-family:system-ui;background:#0b0b10;color:#e8e6f2;padding:24px;max-width:560px;margin:auto}
h1{font-size:18px}code{background:#1a1a24;padding:2px 6px;border-radius:4px}</style></head><body>
<h1>Impossible d'afficher VoiceCTRL</h1>
<p>Le serveur intégré n'a pas répondu (<strong>${code}</strong>).</p>
<p><strong>Causes fréquentes :</strong></p>
<ul>
<li>Un autre programme utilise déjà le port <code>5174</code> (ferme l'autre VoiceCTRL ou change <code>PORT</code> dans un fichier <code>.env</code> à côté de l'exe).</li>
<li>Antivirus / pare-feu bloque l'accès a <code>127.0.0.1</code>.</li>
</ul>
<p>Detail : ${safeDesc}</p>
</body></html>`;
    mainWindow.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    mainWindow.show();
  });
  mainWindow.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  return mainWindow;
}

function createOverlayWindow() {
  if (overlayWindow) return overlayWindow;
  const display = screen.getPrimaryDisplay();
  const w = 320;
  const h = 360;
  const x = display.workArea.x + display.workArea.width - w - 24;
  const y = display.workArea.y + 24;
  overlayWindow = new BrowserWindow({
    width: w,
    height: h,
    x, y,
    transparent: true,
    frame: false,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    focusable: true,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // Above même les apps en plein écran
  overlayWindow.setAlwaysOnTop(true, "screen-saver");
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWindow.loadURL(`${SERVER_URL}/overlay.html`);
  overlayWindow.on("closed", () => { overlayWindow = null; });
  return overlayWindow;
}

function createDetectorWindow() {
  if (detectorWindow) return detectorWindow;
  detectorWindow = new BrowserWindow({
    width: 1,
    height: 1,
    show: false,
    skipTaskbar: true,
    transparent: true,
    frame: false,
    focusable: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  detectorWindow.loadURL(`${SERVER_URL}/detector.html`);
  detectorWindow.on("closed", () => { detectorWindow = null; });
  return detectorWindow;
}

function showOverlay(payload) {
  if (!overlayWindow) createOverlayWindow();
  if (!overlayWindow) return;
  overlayWindow.showInactive();
  overlayWindow.focus();
  overlayWindow.webContents.send("overlay:trigger-mic", payload || {});
}

function hideOverlay() {
  if (overlayWindow && overlayWindow.isVisible()) overlayWindow.hide();
}

function toggleMainWindow() {
  if (!mainWindow) createMainWindow();
  if (!mainWindow) return;
  if (mainWindow.isVisible()) mainWindow.hide();
  else { mainWindow.show(); mainWindow.focus(); }
}

/* ---------- Tray ---------- */

function getIconPath() {
  const p1 = path.join(__dirname, "..", "public", "tray.png");
  const p2 = path.join(__dirname, "..", "public", "favicon.png");
  if (fs.existsSync(p1)) return p1;
  if (fs.existsSync(p2)) return p2;
  return undefined;
}

function buildTray() {
  let img;
  const iconPath = getIconPath();
  if (iconPath) img = nativeImage.createFromPath(iconPath);
  else img = nativeImage.createEmpty();
  if (img.isEmpty()) {
    // 16×16 mauve PNG en data URL si pas d'icône fournie
    img = nativeImage.createFromDataURL(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAOUlEQVQ4y2NgGAWjYBSMglEwCkbBKBgFo2AUjIJRMApGwSgYBaNgFIyCUTAKRsEoGAWjYBSMglEwCgAACfAAAQa+kKAAAAAASUVORK5CYII="
    );
  }
  tray = new Tray(img);
  tray.setToolTip("VoiceCTRL — assistant vocal");
  rebuildTrayMenu();
  tray.on("click", () => toggleMainWindow());
  tray.on("double-click", () => toggleMainWindow());
}

let wakeEnabled = true;
function rebuildTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: "Ouvrir VoiceCTRL", click: () => toggleMainWindow() },
    { label: "Afficher l'overlay micro", click: () => showOverlay() },
    { label: "Masquer l'overlay", click: () => hideOverlay() },
    { type: "separator" },
    {
      label: "Activation par mot-clé",
      type: "checkbox",
      checked: wakeEnabled,
      click: (item) => {
        wakeEnabled = !!item.checked;
        if (detectorWindow) {
          detectorWindow.webContents.send("detector:set-enabled", wakeEnabled);
        }
        // Persiste côté serveur
        try {
          fetch(`${SERVER_URL}/api/settings`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ wakeWordEnabled: wakeEnabled }),
          }).catch(() => {});
        } catch {}
      },
    },
    { type: "separator" },
    { label: "Quitter VoiceCTRL", click: () => quitApp() },
  ]);
  tray.setContextMenu(menu);
}

/* ---------- IPC ---------- */

ipcMain.on("wake:detected", (_e, payload) => {
  const cmd = payload && payload.command ? String(payload.command) : "";
  console.log("[main] mot d'activation détecté" + (cmd ? ` → "${cmd}"` : "") + " → overlay");
  showOverlay({ command: cmd, transcript: payload?.transcript || "" });
});

// Compat ascendante (anciens builds qui envoient encore "clap:detected")
ipcMain.on("clap:detected", () => {
  console.log("[main] (compat) clap → overlay");
  showOverlay();
});

ipcMain.on("overlay:close", () => hideOverlay());
ipcMain.on("overlay:open-main", () => toggleMainWindow());
ipcMain.on("app:quit", () => quitApp());

/* ---------- Lifecycle ---------- */

function quitApp() {
  isQuitting = true;
  try { globalShortcut.unregisterAll(); } catch {}
  stopServer();
  app.quit();
}

app.on("window-all-closed", (e) => {
  // Sous macOS on garderait l'app en vie. Sous Windows on garde le tray.
  e.preventDefault();
});

app.on("before-quit", () => { isQuitting = true; });

app.whenReady().then(async () => {
  // Auto-autorise micro/audio (l'app est locale)
  const { session } = require("electron");
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    if (["media", "audioCapture", "microphone"].includes(permission)) return cb(true);
    cb(false);
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return ["media", "audioCapture", "microphone"].includes(permission);
  });

  await startServer();

  // Charge l'état "wakeWordEnabled" pour pré-cocher la case du tray
  try {
    const r = await fetch(`${SERVER_URL}/api/settings`);
    if (r.ok) {
      const s = await r.json();
      if (typeof s.wakeWordEnabled === "boolean") wakeEnabled = s.wakeWordEnabled;
    }
  } catch {}

  buildTray();
  createDetectorWindow();
  createMainWindow();

  // Raccourci global: Ctrl+Alt+V pour ouvrir l'overlay manuellement
  try {
    globalShortcut.register("Control+Alt+V", () => showOverlay());
  } catch {}

  // Auto-update silencieux : on vérifie une fois au démarrage, puis toutes les 4h.
  setupAutoUpdater();
});

/* ---------- Auto-update ---------- */

function setupAutoUpdater() {
  if (!autoUpdater || !app.isPackaged) return;
  try {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on("error", (err) => {
      console.warn("[updater] erreur:", err && err.message);
    });
    autoUpdater.on("update-available", (info) => {
      console.log("[updater] mise à jour dispo:", info.version);
    });
    autoUpdater.on("update-downloaded", async (info) => {
      console.log("[updater] mise à jour téléchargée:", info.version);
      const { response } = await dialog.showMessageBox({
        type: "info",
        title: "Mise à jour de VoiceCTRL",
        message: `VoiceCTRL ${info.version} est prêt à être installé.`,
        detail: "Veux-tu redémarrer maintenant pour terminer la mise à jour ?",
        buttons: ["Plus tard", "Redémarrer maintenant"],
        defaultId: 1,
        cancelId: 0,
      });
      if (response === 1) {
        isQuitting = true;
        autoUpdater.quitAndInstall();
      }
    });

    autoUpdater.checkForUpdatesAndNotify().catch(() => {});
    setInterval(() => {
      autoUpdater.checkForUpdatesAndNotify().catch(() => {});
    }, 4 * 60 * 60 * 1000);
  } catch (e) {
    console.warn("[updater] désactivé:", e && e.message);
  }
}
