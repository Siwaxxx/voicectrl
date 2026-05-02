"use strict";

/**
 * Scanner des applications installées sur Windows.
 *
 * Stratégie:
 *  1. PowerShell `Get-StartApps` → toutes les apps du menu Démarrer (incl. UWP/Store)
 *  2. Énumération des dossiers Start Menu (.lnk) pour les apps Win32 classiques
 *  3. Fusion + dédoublonnage par nom normalisé
 *
 * Résultat: [{ name, normalized, appId?, target?, source }]
 *  - "appId" pour les apps UWP/Store (ex: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App")
 *  - "target" pour les apps Win32 (chemin .exe ou nom de raccourci)
 */

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

function normalizeName(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[®™©]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Liste les apps via PowerShell Get-StartApps (rapide, complet pour Win10+).
 */
function scanWithGetStartApps() {
  return new Promise((resolve) => {
    const ps = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy", "Bypass",
        "-Command",
        "Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress",
      ],
      { windowsHide: true }
    );
    let out = "";
    let err = "";
    ps.stdout.on("data", (d) => (out += d.toString("utf8")));
    ps.stderr.on("data", (d) => (err += d.toString("utf8")));
    ps.on("error", () => resolve([]));
    ps.on("close", () => {
      try {
        let data = JSON.parse(out || "[]");
        if (!Array.isArray(data)) data = [data];
        const apps = data
          .filter((x) => x && x.Name)
          .map((x) => ({
            name: String(x.Name).trim(),
            normalized: normalizeName(x.Name),
            appId: x.AppID || null,
            target: null,
            source: "start-apps",
          }));
        resolve(apps);
      } catch (e) {
        resolve([]);
      }
    });
  });
}

/**
 * Énumère récursivement les .lnk des dossiers Start Menu pour récupérer les
 * apps Win32 qui ne sont pas exposées par Get-StartApps.
 */
function scanStartMenuShortcuts() {
  const folders = [
    process.env.ProgramData
      ? path.join(process.env.ProgramData, "Microsoft", "Windows", "Start Menu", "Programs")
      : null,
    process.env.APPDATA
      ? path.join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs")
      : null,
  ].filter((p) => p && fs.existsSync(p));

  const apps = [];
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.toLowerCase().endsWith(".lnk")) {
        const name = e.name.replace(/\.lnk$/i, "");
        apps.push({
          name,
          normalized: normalizeName(name),
          appId: null,
          target: full, // le chemin du raccourci, "start" sait l'ouvrir
          source: "start-menu",
        });
      }
    }
  }
  for (const f of folders) walk(f);
  return apps;
}

/**
 * Fusionne deux listes en évitant les doublons par nom normalisé.
 * Priorité aux entrées avec appId (apps UWP), sinon à la 1re vue.
 */
function mergeApps(a, b) {
  const map = new Map();
  for (const list of [a, b]) {
    for (const app of list) {
      if (!app.normalized) continue;
      const existing = map.get(app.normalized);
      if (!existing) {
        map.set(app.normalized, app);
      } else if (!existing.appId && app.appId) {
        // Préfère la version avec appId
        map.set(app.normalized, app);
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

let _cached = null;
let _scanning = null;

async function scan(opts = {}) {
  if (_scanning && !opts.force) return _scanning;
  _scanning = (async () => {
    const [a, b] = await Promise.all([
      scanWithGetStartApps(),
      Promise.resolve(scanStartMenuShortcuts()),
    ]);
    const merged = mergeApps(a, b);
    _cached = {
      scannedAt: new Date().toISOString(),
      count: merged.length,
      apps: merged,
    };
    _scanning = null;
    return _cached;
  })();
  return _scanning;
}

function getCached() {
  return _cached;
}

/**
 * Recherche fuzzy: renvoie le meilleur match parmi les apps installées,
 * ou null si rien de pertinent.
 */
function findApp(query) {
  if (!_cached || !query) return null;
  const q = normalizeName(query);
  if (!q) return null;
  let best = null;
  let bestScore = 0;
  for (const app of _cached.apps) {
    const n = app.normalized;
    let score = 0;
    if (n === q) score = 100;
    else if (n.startsWith(q + " ") || n === q) score = 80;
    else if (n.startsWith(q)) score = 70;
    else if (n.includes(" " + q + " ")) score = 60;
    else if (n.includes(q)) score = 40;
    else {
      // Score sur tokens partagés
      const qt = q.split(" ").filter(Boolean);
      const nt = n.split(" ").filter(Boolean);
      const shared = qt.filter((t) => nt.includes(t)).length;
      if (shared >= Math.min(2, qt.length)) score = 20 + shared * 5;
    }
    if (score > bestScore) {
      bestScore = score;
      best = app;
    }
  }
  return bestScore > 0 ? best : null;
}

/**
 * Renvoie une chaîne courte listant les noms d'apps connues (pour le prompt IA).
 * Ne dépasse pas maxChars caractères.
 */
function appsForPrompt(maxChars = 1500) {
  if (!_cached) return "";
  const names = _cached.apps.map((a) => a.name);
  let s = "";
  for (const n of names) {
    if (s.length + n.length + 2 > maxChars) break;
    s += (s ? ", " : "") + n;
  }
  return s;
}

module.exports = {
  scan,
  getCached,
  findApp,
  appsForPrompt,
  normalizeName,
};
