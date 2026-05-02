"use strict";

const { exec, spawn } = require("child_process");
const path = require("path");
const appScanner = require("./app-scanner");
const settingsStore = require("./settings");

/**
 * Exécute une commande shell et retourne stdout/stderr.
 */
function run(cmd, opts = {}) {
  return new Promise((resolve, reject) => {
    exec(cmd, { windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stdout, stderr }));
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Exécute un script PowerShell sans fenêtre.
 */
function runPowerShell(script) {
  return new Promise((resolve, reject) => {
    const ps = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
      ],
      { windowsHide: true }
    );

    let stdout = "";
    let stderr = "";
    ps.stdout.on("data", (d) => (stdout += d.toString()));
    ps.stderr.on("data", (d) => (stderr += d.toString()));
    ps.on("error", reject);
    ps.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr || `PowerShell a quitté avec le code ${code}`));
    });
  });
}

/**
 * Échappe une chaîne pour SendKeys: les caractères {}()+^%~[] doivent être entre {}
 */
function escapeForSendKeys(text) {
  return text.replace(/[{}()+^%~\[\]]/g, (c) => `{${c}}`);
}

/**
 * Lance une application ou URL. Tente plusieurs stratégies.
 *  - URL (http/https) -> start
 *  - chemin avec .exe ou existant -> spawn direct
 *  - sinon: start "" "name" (résout par le menu démarrer / PATH)
 */
async function openApp(target) {
  if (!target) throw new Error("Aucune application spécifiée");
  const t = String(target).trim();

  // URL
  if (/^https?:\/\//i.test(t)) {
    let url = t;
    try {
      const u = new URL(t);
      u.pathname = u.pathname
        .split("/")
        .map((seg) => encodeURIComponent(decodeURIComponent(seg)))
        .join("/");
      url = u.toString();
    } catch {
      url = t.replace(/ /g, "%20");
    }
    await run(`cmd /c start "" "${url.replace(/"/g, '""')}"`);
    return { ok: true, kind: "url", target: url };
  }

  // URI scheme custom (spotify:, deezer:, mailto:, etc.)
  if (/^[a-z]{2,20}:/i.test(t) && !t.includes("\\") && !t.includes("/")) {
    await run(`cmd /c start "" "${t.replace(/"/g, '""')}"`);
    return { ok: true, kind: "uri", target: t };
  }

  // 1) Résolution via le scanner d'apps installées (fuzzy match)
  const found = appScanner.findApp(t);
  if (found) {
    if (found.appId) {
      // App UWP/Store: shell:AppsFolder\<AppId>
      const cmd = `cmd /c start "" "shell:AppsFolder\\${found.appId.replace(/"/g, '""')}"`;
      await run(cmd);
      return { ok: true, kind: "app", target: found.name, resolved: found.name, via: "appId" };
    }
    if (found.target && found.target.toLowerCase().endsWith(".lnk")) {
      // Raccourci Win32: ouvrir le .lnk directement
      await run(`cmd /c start "" "${found.target.replace(/"/g, '""')}"`);
      return { ok: true, kind: "app", target: found.name, resolved: found.name, via: "lnk" };
    }
  }

  // 2) Fallback générique: laisse "start" résoudre via PATH / menu démarrer
  const safe = t.replace(/"/g, '""');
  await run(`cmd /c start "" "${safe}"`);
  return { ok: true, kind: "app", target: t };
}

/**
 * Tape du texte (SendKeys) dans la fenêtre active.
 */
async function typeText(text) {
  if (text == null) throw new Error("Texte manquant");
  const escaped = escapeForSendKeys(String(text));
  const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(${JSON.stringify(escaped)})`;
  await runPowerShell(ps);
  return { ok: true, kind: "type", text };
}

/**
 * Envoie une combinaison de touches (notation SendKeys).
 * Ex: "^c" Ctrl+C, "%{F4}" Alt+F4, "^+t" Ctrl+Shift+T, "{ENTER}", "{TAB}"
 */
async function sendKeys(keys) {
  if (!keys) throw new Error("Touches manquantes");
  const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(${JSON.stringify(String(keys))})`;
  await runPowerShell(ps);
  return { ok: true, kind: "keys", keys };
}

/**
 * Convertit des combinaisons "naturelles" (ctrl+alt+t, win+d) en notation SendKeys.
 */
function combosToSendKeys(combo) {
  // Normalise " plus " / " et " (oral) en "+"
  const cleaned = String(combo)
    .toLowerCase()
    .replace(/\s+plus\s+/g, "+")
    .replace(/\s+et\s+/g, "+")
    .replace(/\s*\+\s*/g, "+")
    .replace(/\s+/g, "+");
  const parts = cleaned
    .split("+")
    .map((s) => s.trim())
    .filter(Boolean);

  let modifiers = "";
  let winKey = false;
  const namedKeys = {
    enter: "{ENTER}",
    return: "{ENTER}",
    tab: "{TAB}",
    esc: "{ESC}",
    escape: "{ESC}",
    space: " ",
    backspace: "{BACKSPACE}",
    delete: "{DELETE}",
    del: "{DELETE}",
    home: "{HOME}",
    end: "{END}",
    pageup: "{PGUP}",
    pagedown: "{PGDN}",
    up: "{UP}",
    down: "{DOWN}",
    left: "{LEFT}",
    right: "{RIGHT}",
    f1: "{F1}", f2: "{F2}", f3: "{F3}", f4: "{F4}",
    f5: "{F5}", f6: "{F6}", f7: "{F7}", f8: "{F8}",
    f9: "{F9}", f10: "{F10}", f11: "{F11}", f12: "{F12}",
  };

  let key = "";
  for (const p of parts) {
    if (p === "ctrl" || p === "control") modifiers += "^";
    else if (p === "alt") modifiers += "%";
    else if (p === "shift" || p === "maj") modifiers += "+";
    else if (p === "win" || p === "windows" || p === "meta") {
      // SendKeys ne supporte pas Win nativement: on gère séparément
      winKey = true;
    } else {
      if (namedKeys[p]) key = namedKeys[p];
      else if (p.length === 1) key = escapeForSendKeys(p);
      else key = `{${p.toUpperCase()}}`;
    }
  }

  if (winKey) {
    return { winKey: true, modifiers, key };
  }
  return { sendKeys: modifiers + key };
}

/**
 * Touches multimédia / volume via codes virtuels (SendKeys [char]NN ne marche pas
 * directement, on utilise WScript.Shell SendKeys avec des codes spéciaux).
 * On utilise donc un appel User32 SendInput via PowerShell.
 */
async function pressVirtualKey(vk) {
  const psBody = `
$signature = @'
[DllImport("user32.dll")]
public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, uint dwExtraInfo);
'@
$type = Add-Type -MemberDefinition $signature -Name 'KbdEv' -Namespace 'Win32' -PassThru
$type::keybd_event(${vk}, 0, 0, 0)
Start-Sleep -Milliseconds 30
$type::keybd_event(${vk}, 0, 2, 0)
`;
  await runPowerShell(psBody);
  return { ok: true, kind: "vk", vk };
}

/**
 * Touches "Windows + key" (ex: Win+D, Win+E) via keybd_event (VK_LWIN = 0x5B).
 */
async function pressWinCombo(letter) {
  const upper = String(letter).toUpperCase();
  const code = upper.charCodeAt(0);
  const psBody = `
$signature = @'
[DllImport("user32.dll")]
public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, uint dwExtraInfo);
'@
$t = Add-Type -MemberDefinition $signature -Name 'KbdEv2' -Namespace 'Win32' -PassThru
$t::keybd_event(0x5B, 0, 0, 0)
$t::keybd_event(${code}, 0, 0, 0)
Start-Sleep -Milliseconds 40
$t::keybd_event(${code}, 0, 2, 0)
$t::keybd_event(0x5B, 0, 2, 0)
`;
  await runPowerShell(psBody);
  return { ok: true, kind: "win+key", letter: upper };
}

const VK = {
  VOLUME_MUTE: 0xAD,
  VOLUME_DOWN: 0xAE,
  VOLUME_UP: 0xAF,
  MEDIA_NEXT: 0xB0,
  MEDIA_PREV: 0xB1,
  MEDIA_STOP: 0xB2,
  MEDIA_PLAY_PAUSE: 0xB3,
  BROWSER_BACK: 0xA6,
  BROWSER_FORWARD: 0xA7,
};

async function volumeUp(times = 2) {
  for (let i = 0; i < Math.max(1, times); i++) await pressVirtualKey(VK.VOLUME_UP);
  return { ok: true, kind: "volumeUp", times };
}
async function volumeDown(times = 2) {
  for (let i = 0; i < Math.max(1, times); i++) await pressVirtualKey(VK.VOLUME_DOWN);
  return { ok: true, kind: "volumeDown", times };
}
async function volumeMute() {
  await pressVirtualKey(VK.VOLUME_MUTE);
  return { ok: true, kind: "mute" };
}
async function mediaPlayPause() {
  await pressVirtualKey(VK.MEDIA_PLAY_PAUSE);
  return { ok: true, kind: "playPause" };
}
async function mediaNext() {
  await pressVirtualKey(VK.MEDIA_NEXT);
  return { ok: true, kind: "next" };
}
async function mediaPrev() {
  await pressVirtualKey(VK.MEDIA_PREV);
  return { ok: true, kind: "prev" };
}

/**
 * Verrouille la session.
 */
async function lockWorkstation() {
  await run("rundll32.exe user32.dll,LockWorkStation");
  return { ok: true, kind: "lock" };
}

/**
 * Arrêt / redémarrage. Délai de sécurité par défaut.
 */
async function shutdown(seconds = 30) {
  await run(`shutdown /s /t ${parseInt(seconds, 10) || 30}`);
  return { ok: true, kind: "shutdown", seconds };
}
async function reboot(seconds = 30) {
  await run(`shutdown /r /t ${parseInt(seconds, 10) || 30}`);
  return { ok: true, kind: "reboot", seconds };
}
async function cancelShutdown() {
  await run("shutdown /a").catch(() => null);
  return { ok: true, kind: "cancelShutdown" };
}

/**
 * Exécute une commande shell brute (whitelist côté serveur recommandée).
 */
async function runShell(command) {
  const { stdout, stderr } = await run(`cmd /c ${command}`);
  return { ok: true, kind: "shell", stdout, stderr };
}

/**
 * Capture d'écran (PrintScreen).
 */
async function screenshot() {
  await pressVirtualKey(0x2C); // VK_SNAPSHOT
  return { ok: true, kind: "screenshot" };
}

/**
 * Lance Spotify/Deezer/Apple Music/YouTube Music intelligemment:
 *  - Desktop si installé (via scanner)
 *  - Sinon web
 *  - Avec une recherche si "query" est fourni
 */
async function playMusic({ provider = "spotify", query = "", action = "search" } = {}) {
  const p = String(provider).toLowerCase().trim();
  const q = String(query || "").trim();

  // Spotify ----------------------------------------------------------
  if (p === "spotify") {
    const installed = appScanner.findApp("spotify");
    if (q && action === "search") {
      // URI scheme: spotify:search:<query>
      if (installed) {
        await run(`cmd /c start "" "spotify:search:${q.replace(/"/g, '""')}"`);
        return { ok: true, kind: "music", provider: p, mode: "desktop", query: q };
      }
      // Web fallback
      await openApp(`https://open.spotify.com/search/${encodeURIComponent(q)}`);
      return { ok: true, kind: "music", provider: p, mode: "web", query: q };
    }
    if (installed) {
      await openApp("Spotify");
      return { ok: true, kind: "music", provider: p, mode: "desktop" };
    }
    await openApp("https://open.spotify.com/");
    return { ok: true, kind: "music", provider: p, mode: "web" };
  }

  // Deezer -----------------------------------------------------------
  if (p === "deezer") {
    const installed = appScanner.findApp("deezer");
    if (q && action === "search") {
      const url = `https://www.deezer.com/search/${encodeURIComponent(q)}`;
      if (installed) {
        // Lance Deezer desktop puis ouvre la recherche dans le navigateur
        // (Deezer desktop ne supporte pas d'URI scheme de recherche).
        await openApp("Deezer").catch(() => {});
        await openApp(url);
      } else {
        await openApp(url);
      }
      return { ok: true, kind: "music", provider: p, mode: installed ? "desktop+web" : "web", query: q };
    }
    if (installed) {
      await openApp("Deezer");
      return { ok: true, kind: "music", provider: p, mode: "desktop" };
    }
    await openApp("https://www.deezer.com/");
    return { ok: true, kind: "music", provider: p, mode: "web" };
  }

  // YouTube Music ----------------------------------------------------
  if (p === "youtube" || p === "youtubemusic" || p === "youtube music" || p === "ytm") {
    const url = q
      ? `https://music.youtube.com/search?q=${encodeURIComponent(q)}`
      : "https://music.youtube.com/";
    await openApp(url);
    return { ok: true, kind: "music", provider: "youtube-music", mode: "web", query: q };
  }

  // Apple Music ------------------------------------------------------
  if (p === "apple" || p === "apple music" || p === "applemusic") {
    const url = q
      ? `https://music.apple.com/fr/search?term=${encodeURIComponent(q)}`
      : "https://music.apple.com/";
    await openApp(url);
    return { ok: true, kind: "music", provider: "apple-music", mode: "web", query: q };
  }

  // SoundCloud -------------------------------------------------------
  if (p === "soundcloud") {
    const url = q
      ? `https://soundcloud.com/search?q=${encodeURIComponent(q)}`
      : "https://soundcloud.com/";
    await openApp(url);
    return { ok: true, kind: "music", provider: "soundcloud", mode: "web", query: q };
  }

  // Tidal ------------------------------------------------------------
  if (p === "tidal") {
    const url = q
      ? `https://listen.tidal.com/search?q=${encodeURIComponent(q)}`
      : "https://listen.tidal.com/";
    await openApp(url);
    return { ok: true, kind: "music", provider: "tidal", mode: "web", query: q };
  }

  // Provider inconnu → fallback Google
  await openApp(`https://www.google.com/search?q=${encodeURIComponent(provider + " " + q)}`);
  return { ok: true, kind: "music", provider: p, mode: "web", query: q };
}

/**
 * Recherche directe sur un site connu via URL.
 * Couvre les sites les plus utilisés.
 */
const SITE_SEARCH_PATTERNS = {
  "amazon.fr": "https://www.amazon.fr/s?k={Q}",
  amazon: "https://www.amazon.fr/s?k={Q}",
  "amazon.com": "https://www.amazon.com/s?k={Q}",
  youtube: "https://www.youtube.com/results?search_query={Q}",
  "youtube.com": "https://www.youtube.com/results?search_query={Q}",
  google: "https://www.google.com/search?q={Q}",
  "google.com": "https://www.google.com/search?q={Q}",
  bing: "https://www.bing.com/search?q={Q}",
  duckduckgo: "https://duckduckgo.com/?q={Q}",
  ddg: "https://duckduckgo.com/?q={Q}",
  ebay: "https://www.ebay.fr/sch/i.html?_nkw={Q}",
  leboncoin: "https://www.leboncoin.fr/recherche?text={Q}",
  cdiscount: "https://www.cdiscount.com/search/10/{Q}.html",
  fnac: "https://www.fnac.com/SearchResult/ResultList.aspx?Search={Q}",
  wikipedia: "https://fr.wikipedia.org/wiki/Special:Search?search={Q}",
  wiki: "https://fr.wikipedia.org/wiki/Special:Search?search={Q}",
  twitter: "https://twitter.com/search?q={Q}",
  x: "https://twitter.com/search?q={Q}",
  reddit: "https://www.reddit.com/search/?q={Q}",
  github: "https://github.com/search?q={Q}",
  stackoverflow: "https://stackoverflow.com/search?q={Q}",
  spotify: "https://open.spotify.com/search/{Q}",
  netflix: "https://www.netflix.com/search?q={Q}",
  twitch: "https://www.twitch.tv/search?term={Q}",
  maps: "https://www.google.com/maps/search/{Q}",
  "google maps": "https://www.google.com/maps/search/{Q}",
  imdb: "https://www.imdb.com/find?q={Q}",
};

/**
 * Discord (PC desktop) — automatisation par focus + raccourcis clavier.
 *
 * Hotkeys natifs Discord (toujours actifs):
 *   Ctrl+Shift+M : mute/unmute micro
 *   Ctrl+Shift+D : sourdine totale (deafen)
 *   Ctrl+K       : Quick Switcher (recherche serveurs/DM/canaux)
 *   Esc          : ferme la fenêtre/popup en cours
 *
 * Hotkeys configurables dans Discord (pas de défaut):
 *   - Déconnexion vocale → settings.discordKeys.disconnect
 *   - Toggle partage d'écran (Push to Stream) → settings.discordKeys.share
 *   - Toggle vidéo → settings.discordKeys.video
 *
 * Pour que ces dernières marchent, l'utilisateur DOIT enregistrer le
 * même raccourci dans:  Discord → Paramètres utilisateur → Raccourcis clavier.
 *
 * action: "open" | "focus" | "mute" | "deafen" | "disconnect" |
 *         "share" | "video" | "search" | "dm"
 *
 * Pour "dm":   to (string), message (string optionnel)
 * Pour "search": query (string)
 */
async function discordCommand({
  action = "open",
  to = "",
  message = "",
  query = "",
} = {}) {
  const cfg = settingsStore.read().discordKeys || {};
  const a = String(action || "").toLowerCase().trim();

  // Toujours s'assurer que Discord est lancé / au premier plan.
  if (a !== "noop") {
    try {
      await openApp("Discord");
    } catch {
      try {
        await openApp("discord:");
      } catch {}
    }
    // Délai pour laisser la fenêtre prendre le focus
    await new Promise((r) => setTimeout(r, a === "open" ? 250 : 800));
  }

  const sendCustomCombo = async (combo, label) => {
    const c = String(combo || "").trim();
    if (!c) {
      throw new Error(
        `Raccourci Discord "${label}" non configuré. ` +
        `Va dans VoiceCTRL → Paramètres → Discord, choisis une combinaison ` +
        `(ex: ctrl+alt+d), puis enregistre la même combinaison dans Discord ` +
        `→ Paramètres utilisateur → Raccourcis clavier → "${label}".`
      );
    }
    const parsed = combosToSendKeys(c);
    if (parsed.winKey) {
      // Win+lettre: combosToSendKeys signale un cas spécial
      return pressWinCombo(parsed.key.replace(/[{}]/g, "") || "d");
    }
    return sendKeys(parsed.sendKeys);
  };

  switch (a) {
    case "open":
    case "focus":
      return { ok: true, kind: "discord", action: "open" };

    case "mute":
    case "togglemute":
    case "mic":
      await sendKeys("^+m");
      return { ok: true, kind: "discord", action: "mute" };

    case "deafen":
    case "toggledeafen":
    case "sourdine":
      await sendKeys("^+d");
      return { ok: true, kind: "discord", action: "deafen" };

    case "disconnect":
    case "leave":
    case "leavevoice":
    case "deconnecter":
    case "deconnexion":
      await sendCustomCombo(cfg.disconnect, "Déconnexion d'un salon vocal");
      return { ok: true, kind: "discord", action: "disconnect", combo: cfg.disconnect };

    case "share":
    case "screen":
    case "screenshare":
    case "stream":
    case "partage":
      await sendCustomCombo(cfg.share, "Toggle Push to Stream");
      return { ok: true, kind: "discord", action: "share", combo: cfg.share };

    case "video":
    case "camera":
    case "cam":
      await sendCustomCombo(cfg.video, "Toggle Video");
      return { ok: true, kind: "discord", action: "video", combo: cfg.video };

    case "search":
    case "quickswitch":
    case "switch": {
      await sendKeys("^k");
      await new Promise((r) => setTimeout(r, 250));
      if (query) await typeText(String(query));
      return { ok: true, kind: "discord", action: "search", query };
    }

    case "dm":
    case "message":
    case "msg":
    case "ecrire":
    case "ecrirea":
    case "send": {
      if (!to) throw new Error("Discord DM: paramètre 'to' (destinataire) manquant");
      // Quick Switcher → tape le nom → Enter pour ouvrir la conversation
      await sendKeys("^k");
      await new Promise((r) => setTimeout(r, 350));
      await typeText(String(to));
      await new Promise((r) => setTimeout(r, 600));
      await sendKeys("{ENTER}");
      // Si un message est fourni, on l'écrit et on l'envoie
      if (message) {
        await new Promise((r) => setTimeout(r, 700));
        // Sécurité: certains noms ouvrent un canal serveur. On essaie de
        // cibler le champ de saisie via Tab si nécessaire — Discord met le
        // focus dessus automatiquement après ouverture d'une DM, donc on
        // tape directement.
        await typeText(String(message));
        await new Promise((r) => setTimeout(r, 150));
        await sendKeys("{ENTER}");
      }
      return { ok: true, kind: "discord", action: "dm", to, hasMessage: !!message };
    }

    case "send-message":
    case "envoyer": {
      // Variante: on suppose que la DM est déjà ouverte.
      if (!message) throw new Error("Discord: 'message' manquant");
      await typeText(String(message));
      await new Promise((r) => setTimeout(r, 100));
      await sendKeys("{ENTER}");
      return { ok: true, kind: "discord", action: "send-message" };
    }

    case "noop":
      return { ok: true, kind: "discord", action: "noop" };

    default:
      throw new Error(`Action Discord inconnue: ${action}`);
  }
}

async function browserSearch(site, query) {
  const s = String(site || "").toLowerCase().trim();
  const q = String(query || "").trim();
  if (!q) throw new Error("Recherche vide");
  const tpl = SITE_SEARCH_PATTERNS[s] || SITE_SEARCH_PATTERNS.google;
  const url = tpl.replace("{Q}", encodeURIComponent(q));
  await openApp(url);
  return { ok: true, kind: "browserSearch", site: s, query: q, url };
}

/**
 * Tape dans la barre d'adresse du navigateur actif (Ctrl+L).
 * Utile pour réutiliser un onglet existant plutôt que d'ouvrir un nouveau.
 */
async function addressBarGo(textOrUrl) {
  if (!textOrUrl) throw new Error("Texte/URL manquant");
  // Ctrl+L focus la barre d'adresse dans tous les navigateurs majeurs
  await sendKeys("^l");
  await new Promise((r) => setTimeout(r, 150));
  // Tape ensuite l'URL ou la requête
  await typeText(String(textOrUrl));
  await new Promise((r) => setTimeout(r, 80));
  await sendKeys("{ENTER}");
  return { ok: true, kind: "addressBarGo", value: textOrUrl };
}

/**
 * Pause d'attente entre deux étapes d'une séquence.
 */
function wait(ms) {
  const d = Math.max(0, Math.min(15000, parseInt(ms, 10) || 500));
  return new Promise((resolve) => setTimeout(() => resolve({ ok: true, kind: "wait", ms: d }), d));
}

/**
 * Exécute plusieurs actions en série. Retourne le tableau des résultats.
 * Si une étape échoue, on continue (mais on log l'erreur dans le résultat).
 */
async function executeSequence(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("Séquence vide");
  }
  const results = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    try {
      const r = await execute(step);
      results.push({ step: i, ok: true, action: step, result: r });
    } catch (e) {
      results.push({ step: i, ok: false, action: step, error: e.message });
    }
  }
  return { ok: true, kind: "sequence", steps: results };
}

/**
 * Dispatcher principal: exécute une "action" structurée.
 * action = { type: "app"|"url"|"type"|"keys"|"combo"|"shell"|"volumeUp"|... , ...args }
 */
async function execute(action) {
  if (!action || typeof action !== "object") {
    throw new Error("Action invalide");
  }
  const t = action.type;
  switch (t) {
    case "app":
      return openApp(action.target || action.app || action.value);
    case "url":
      return openApp(action.target || action.url || action.value);
    case "type":
    case "text":
      return typeText(action.text || action.value || "");
    case "keys":
      return sendKeys(action.keys || action.value || "");
    case "combo": {
      const v = action.combo || action.value || "";
      const parsed = combosToSendKeys(v);
      if (parsed.winKey) {
        // Récupère la lettre/touche finale (ex: "d" dans "win+d")
        let letter = "";
        const cleaned = String(v)
          .toLowerCase()
          .replace(/\s+plus\s+/g, "+")
          .replace(/\s+et\s+/g, "+")
          .replace(/\s*\+\s*/g, "+")
          .replace(/\s+/g, "+");
        const tail = cleaned
          .split("+")
          .map((s) => s.trim())
          .filter((s) => s && !["win", "windows", "meta"].includes(s));
        letter = tail[tail.length - 1] || "";
        if (!letter) throw new Error("Touche manquante après Win");
        return pressWinCombo(letter);
      }
      return sendKeys(parsed.sendKeys);
    }
    case "shell":
    case "cmd":
      return runShell(action.command || action.value);
    case "volumeUp":
      return volumeUp(action.times || action.value);
    case "volumeDown":
      return volumeDown(action.times || action.value);
    case "mute":
    case "volumeMute":
      return volumeMute();
    case "playPause":
      return mediaPlayPause();
    case "next":
      return mediaNext();
    case "prev":
    case "previous":
      return mediaPrev();
    case "lock":
      return lockWorkstation();
    case "shutdown":
      return shutdown(action.seconds || action.value);
    case "reboot":
    case "restart":
      return reboot(action.seconds || action.value);
    case "cancelShutdown":
      return cancelShutdown();
    case "screenshot":
      return screenshot();
    case "browserSearch":
    case "search":
      return browserSearch(action.site || action.target || "google", action.query || action.q || action.text || "");
    case "music":
    case "playMusic":
    case "play":
      return playMusic({
        provider: action.provider || action.site || action.target || "spotify",
        query: action.query || action.q || action.text || "",
        action: action.subAction || "search",
      });
    case "discord":
      return discordCommand({
        action: action.action || action.subAction || action.do || "open",
        to: action.to || action.friend || action.target || action.contact || "",
        message: action.message || action.text || action.content || "",
        query: action.query || action.q || action.search || "",
      });
    case "addressBar":
    case "addressBarGo":
    case "navigate":
      return addressBarGo(action.url || action.target || action.text || "");
    case "wait":
    case "delay":
    case "sleep":
      return wait(action.ms || action.seconds * 1000 || action.value || 500);
    case "sequence":
    case "multi":
    case "chain":
      return executeSequence(action.steps || action.actions || []);
    case "ask":
    case "question":
      // Pas d'effet système: c'est une demande de clarification que le front
      // affiche/dit à l'utilisateur, qui répondra par sa prochaine commande.
      return { ok: true, kind: "ask" };
    case "answer":
    case "say":
    case "chat":
      return { ok: true, kind: "answer" };
    case "noop":
      return { ok: true, kind: "noop" };
    default:
      throw new Error(`Type d'action inconnu: ${t}`);
  }
}

module.exports = {
  execute,
  openApp,
  typeText,
  sendKeys,
  combosToSendKeys,
  runShell,
  volumeUp,
  volumeDown,
  volumeMute,
  mediaPlayPause,
  mediaNext,
  mediaPrev,
  lockWorkstation,
  shutdown,
  reboot,
  cancelShutdown,
  screenshot,
  pressWinCombo,
  discordCommand,
};
