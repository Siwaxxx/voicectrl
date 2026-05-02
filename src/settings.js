"use strict";

/**
 * Petits réglages persistants côté serveur (data/settings.json).
 *  - Mot d'activation mains-libres (wake word configurable)
 *  - Raccourcis Discord pour les actions sans hotkey par défaut
 *    (déconnexion vocale, partage d'écran). L'utilisateur configure le
 *    même raccourci dans les paramètres Discord et VoiceCTRL l'envoie.
 *
 * Utilisé côté backend (actions.js, endpoints /api/settings) et côté
 * Electron (detector lit le wake word via l'API HTTP du serveur).
 */

const fs = require("fs");
const path = require("path");

const DATA_DIR = (() => {
  const fromEnv = process.env.VOICECTRL_DATA_DIR && String(process.env.VOICECTRL_DATA_DIR).trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(__dirname, "..", "data");
})();
const FILE = path.join(DATA_DIR, "settings.json");

const DEFAULTS = {
  wakeWord: "ordi",
  wakeWordEnabled: true,
  // Sensibilité du VAD côté detector (RMS)
  wakeVadThreshold: 0.025,
  // Raccourcis Discord (notation "ctrl+alt+d", "shift+f9", etc.)
  // L'utilisateur DOIT enregistrer ces mêmes raccourcis dans Discord →
  // Paramètres → Raccourcis clavier.
  discordKeys: {
    disconnect: "ctrl+alt+d",       // déconnexion d'un salon vocal
    share: "ctrl+alt+s",            // toggle partage d'écran (Push to Stream)
    video: "ctrl+alt+v",            // toggle caméra
    pushToTalk: "",                 // optionnel
  },
};

let cache = null;

function deepMerge(base, patch) {
  const out = { ...base };
  for (const k of Object.keys(patch || {})) {
    const v = patch[k];
    if (v && typeof v === "object" && !Array.isArray(v) && base && typeof base[k] === "object") {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function read() {
  if (cache) return cache;
  try {
    if (fs.existsSync(FILE)) {
      const raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
      cache = deepMerge(DEFAULTS, raw);
    } else {
      cache = JSON.parse(JSON.stringify(DEFAULTS));
    }
  } catch (e) {
    console.warn("[settings] read error:", e.message);
    cache = JSON.parse(JSON.stringify(DEFAULTS));
  }
  return cache;
}

function write(patch) {
  const cur = read();
  cache = deepMerge(cur, patch || {});
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(cache, null, 2), "utf8");
  } catch (e) {
    console.warn("[settings] write error:", e.message);
  }
  return cache;
}

function reset() {
  cache = JSON.parse(JSON.stringify(DEFAULTS));
  try { fs.writeFileSync(FILE, JSON.stringify(cache, null, 2), "utf8"); } catch {}
  return cache;
}

module.exports = { read, write, reset, DEFAULTS, FILE };
