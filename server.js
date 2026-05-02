"use strict";

if (process.env.DOTENV_CONFIG_PATH) {
  require("dotenv").config({ path: process.env.DOTENV_CONFIG_PATH });
} else {
  require("dotenv").config();
}

const express = require("express");
const fs = require("fs");
const path = require("path");

const actions = require("./src/actions");
const { match } = require("./src/matcher");
const {
  interpretWithAI,
  transcribeAndInterpret,
  transcribeOnly,
  isAIConfigured,
  activeProvider,
  activeModel,
} = require("./src/ai");
const localTTS = require("./src/local-tts");
const localSTT = require("./src/local-stt");
const appScanner = require("./src/app-scanner");
const settingsStore = require("./src/settings");

/**
 * Normalise un texte: minuscules, sans accents, ponctuation simplifiée.
 */
function normalizeText(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Repère le mot d'activation dans un texte et retourne ce qui suit.
 * Renvoie { found: bool, command: string } - command est la portion après le wake.
 */
function extractAfterWakeWord(transcript, wakeWord) {
  if (!wakeWord) return { found: true, command: transcript || "" };
  const normT = normalizeText(transcript);
  const normW = normalizeText(wakeWord);
  if (!normW) return { found: true, command: transcript || "" };
  // Match avec frontière de mot pour éviter "ordinateur" qui contient "ordi"
  const rx = new RegExp(`(?:^|\\b)${normW.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  const m = normT.match(rx);
  if (!m) return { found: false, command: "" };
  // On prend la portion après dans le transcript original (en se basant sur la
  // position dans le texte normalisé qui a la même longueur de mots).
  const idx = normT.search(rx);
  const after = transcript.slice(idx + m[0].length).replace(/^[\s,.;:!?\-—]+/, "").trim();
  return { found: true, command: after };
}

const app = express();
const PORT = parseInt(process.env.PORT || "5174", 10);
const HOST = process.env.HOST || "127.0.0.1";

app.use(express.json({ limit: "20mb" }));

/**
 * Fichiers modifiables : en dev = ./data ; en build Electron = dossier hors asar
 * (VOICECTRL_DATA_DIR), sinon les écritures dans app.asar échouent → page blanche.
 */
const DATA_DIR = (() => {
  const fromEnv = process.env.VOICECTRL_DATA_DIR && String(process.env.VOICECTRL_DATA_DIR).trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(__dirname, "data");
})();
const COMMANDS_FILE = path.join(DATA_DIR, "commands.json");
const DEFAULT_COMMANDS_FILE = path.join(__dirname, "data", "commands.default.json");

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(COMMANDS_FILE)) {
  if (fs.existsSync(DEFAULT_COMMANDS_FILE)) {
    fs.copyFileSync(DEFAULT_COMMANDS_FILE, COMMANDS_FILE);
  } else {
    console.error("commands.default.json introuvable sous", DEFAULT_COMMANDS_FILE);
    fs.writeFileSync(COMMANDS_FILE, "[]", "utf8");
  }
}

function loadCommands() {
  try {
    const raw = fs.readFileSync(COMMANDS_FILE, "utf8");
    return JSON.parse(raw);
  } catch (e) {
    console.error("Erreur lecture commands.json:", e.message);
    return [];
  }
}

function saveCommands(list) {
  fs.writeFileSync(COMMANDS_FILE, JSON.stringify(list, null, 2), "utf8");
}

const logs = [];
function pushLog(entry) {
  const e = { time: new Date().toISOString(), ...entry };
  logs.push(e);
  if (logs.length > 200) logs.shift();
  return e;
}

/* -------------------------------------------------------------- *
 *   Mémoire conversationnelle (mono-utilisateur, en RAM)
 *   Garde les N derniers tours (user + assistant) pour donner du
 *   contexte à l'IA: ex. "ajoute-le au panier" se réfère au produit
 *   recherché juste avant.
 * -------------------------------------------------------------- */
const MAX_HISTORY_TURNS = 12; // 6 paires user/assistant
const conversation = [];

function pushTurn(role, content) {
  if (!content) return;
  conversation.push({ role, content: String(content).slice(0, 1500) });
  while (conversation.length > MAX_HISTORY_TURNS) conversation.shift();
}

function summarizeAssistantTurn(transcript, action, say) {
  // Résumé compact pour aider l'IA à se rappeler la dernière intention
  const a = action || {};
  const parts = [];
  if (say) parts.push(say);
  if (a.type === "url" && a.target) parts.push(`(URL ouverte: ${a.target})`);
  else if (a.type === "app" && a.target) parts.push(`(App ouverte: ${a.target})`);
  else if (a.type === "sequence" && Array.isArray(a.steps)) {
    const summary = a.steps
      .map((s) => {
        if (s.type === "url") return `URL:${s.target}`;
        if (s.type === "app") return `App:${s.target}`;
        if (s.type === "type") return `Tape:"${(s.text || "").slice(0, 30)}"`;
        return s.type;
      })
      .join(" -> ");
    parts.push(`(Séquence: ${summary})`);
  } else if (a.type) {
    parts.push(`(action ${a.type})`);
  }
  return parts.join(" ");
}

function getHistory() {
  return conversation.slice();
}

function resetHistory() {
  conversation.length = 0;
}

app.get("/api/health", (_req, res) => {
  const cached = appScanner.getCached();
  res.json({
    ok: true,
    aiEnabled: isAIConfigured(),
    provider: activeProvider(),
    model: activeModel(),
    platform: process.platform,
    sttProvider: process.env.STT_PROVIDER || (localSTT.isWhisperConfigured() ? "whisper" : "mistral"),
    ttsProvider: process.env.TTS_PROVIDER || (localTTS.isPiperConfigured() ? "piper" : "browser"),
    piper: localTTS.piperStatus(),
    whisper: localSTT.whisperStatus(),
    apps: cached ? { count: cached.count, scannedAt: cached.scannedAt, ready: true } : { ready: false },
  });
});

/* -------------------------------------------------------------- *
 *   Settings persistants (mot d'activation, hotkeys Discord, ...)
 * -------------------------------------------------------------- */
app.get("/api/settings", (_req, res) => {
  res.json(settingsStore.read());
});

app.post("/api/settings", (req, res) => {
  const patch = req.body || {};
  // Sécurité: on whiteliste les champs modifiables
  const allowed = {};
  if (typeof patch.wakeWord === "string") allowed.wakeWord = patch.wakeWord.trim().slice(0, 60);
  if (typeof patch.wakeWordEnabled === "boolean") allowed.wakeWordEnabled = patch.wakeWordEnabled;
  if (typeof patch.wakeVadThreshold === "number") allowed.wakeVadThreshold = patch.wakeVadThreshold;
  if (patch.discordKeys && typeof patch.discordKeys === "object") {
    const dk = {};
    for (const k of ["disconnect", "share", "video", "pushToTalk"]) {
      if (typeof patch.discordKeys[k] === "string") {
        dk[k] = patch.discordKeys[k].trim().slice(0, 40);
      }
    }
    if (Object.keys(dk).length) allowed.discordKeys = dk;
  }
  const next = settingsStore.write(allowed);
  res.json(next);
});

app.post("/api/settings/reset", (_req, res) => {
  res.json(settingsStore.reset());
});

/* -------------------------------------------------------------- *
 *   Détection de mot d'activation (wake word)
 *   Le détecteur Electron envoie ici des chunks audio. On
 *   transcrit puis on filtre sur le mot configuré.
 * -------------------------------------------------------------- */
app.post("/api/wake-detect", async (req, res) => {
  const { audio, mimeType } = req.body || {};
  if (!audio || typeof audio !== "string") {
    return res.status(400).json({ error: "audio (base64) manquant" });
  }
  const cfg = settingsStore.read();
  if (!cfg.wakeWordEnabled || !cfg.wakeWord) {
    return res.json({ ok: true, matched: false, transcript: "", reason: "disabled" });
  }
  try {
    const transcript = (await transcribeAudioServerSide(audio, mimeType)) || "";
    if (!transcript.trim()) {
      return res.json({ ok: true, matched: false, transcript: "" });
    }
    const { found, command } = extractAfterWakeWord(transcript, cfg.wakeWord);
    if (found) {
      pushLog({ kind: "wake-match", transcript, command, wakeWord: cfg.wakeWord });
    }
    res.json({
      ok: true,
      matched: !!found,
      transcript,
      command: command || "",
      wakeWord: cfg.wakeWord,
    });
  } catch (e) {
    pushLog({ kind: "wake-error", error: e.message });
    res.status(500).json({ ok: false, error: e.message });
  }
});

/* -------------------------------------------------------------- *
 *   Scan des applications installées
 * -------------------------------------------------------------- */
app.get("/api/apps", (_req, res) => {
  const cached = appScanner.getCached();
  if (!cached) return res.json({ ready: false, apps: [] });
  res.json({
    ready: true,
    count: cached.count,
    scannedAt: cached.scannedAt,
    apps: cached.apps.map((a) => ({ name: a.name, normalized: a.normalized, source: a.source })),
  });
});

app.post("/api/apps/scan", async (_req, res) => {
  try {
    const result = await appScanner.scan({ force: true });
    res.json({ ok: true, count: result.count, scannedAt: result.scannedAt });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* -------------------------------------------------------------- *
 *   Piper TTS (synthèse vocale locale, gratuite, offline)
 * -------------------------------------------------------------- */
app.post("/api/tts", async (req, res) => {
  const { text } = req.body || {};
  if (!text || typeof text !== "string") {
    return res.status(400).json({ error: "text manquant" });
  }
  if (!localTTS.isPiperConfigured()) {
    return res.status(503).json({
      error: "Piper non configuré. Voir SETUP.md pour installer le binaire et un modèle.",
      status: localTTS.piperStatus(),
    });
  }
  try {
    const wav = await localTTS.synthesize(text);
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Content-Length", wav.length);
    res.setHeader("Cache-Control", "no-store");
    res.end(wav);
  } catch (e) {
    console.error("Piper TTS error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/commands", (_req, res) => {
  res.json(loadCommands());
});

app.post("/api/commands", (req, res) => {
  const list = req.body;
  if (!Array.isArray(list)) {
    return res.status(400).json({ error: "Une liste de commandes est attendue" });
  }
  saveCommands(list);
  res.json({ ok: true, count: list.length });
});

app.post("/api/commands/reset", (_req, res) => {
  fs.copyFileSync(DEFAULT_COMMANDS_FILE, COMMANDS_FILE);
  res.json({ ok: true, commands: loadCommands() });
});

app.get("/api/logs", (_req, res) => res.json(logs.slice().reverse()));

/**
 * Exécution directe d'une action (utilisée par les tests UI).
 */
app.post("/api/execute", async (req, res) => {
  const action = req.body && req.body.action;
  if (!action) return res.status(400).json({ error: "Action manquante" });
  try {
    const result = await actions.execute(action);
    pushLog({ kind: "execute", action, result });
    res.json({ ok: true, result });
  } catch (e) {
    pushLog({ kind: "execute-error", action, error: e.message });
    res.status(500).json({ ok: false, error: e.message });
  }
});

/**
 * Pipeline principal: prend un transcript, choisit une action via matcher
 * local, ou bascule sur l'IA si demandé / si le matcher échoue.
 *
 * Body: { transcript: string, mode?: "local"|"ai"|"auto", execute?: boolean }
 */
app.post("/api/voice", async (req, res) => {
  const { transcript = "", mode = "auto", execute = true } = req.body || {};
  if (!transcript || typeof transcript !== "string") {
    return res.status(400).json({ error: "transcript manquant" });
  }

  const trimmed = transcript.trim();
  let resolution = null;
  let source = null;
  let aiSay = "";

  const tryLocal = () => {
    const m = match(trimmed, loadCommands());
    if (m) {
      resolution = {
        action: m.action,
        commandId: m.command.id,
        commandName: m.command.name,
        trigger: m.trigger,
        args: m.args,
      };
      source = "local";
      return true;
    }
    return false;
  };

  const tryAI = async () => {
    if (!isAIConfigured()) return false;
    try {
      const ai = await interpretWithAI(trimmed, { history: getHistory() });
      if (ai && ai.action && ai.action.type && ai.action.type !== "noop") {
        resolution = { action: ai.action };
        aiSay = ai.say || "";
        source = "ai";
        return true;
      }
      if (ai && ai.action && ai.action.type === "noop") {
        aiSay = ai.say || "Je n'ai pas compris la commande.";
      }
      return false;
    } catch (e) {
      pushLog({ kind: "ai-error", error: e.message });
      return false;
    }
  };

  if (mode === "local") {
    tryLocal();
  } else if (mode === "ai") {
    await tryAI();
  } else {
    if (!tryLocal()) {
      await tryAI();
    }
  }

  if (!resolution) {
    pushLog({ kind: "no-match", transcript: trimmed });
    return res.json({
      ok: false,
      transcript: trimmed,
      error: "Aucune commande reconnue",
      say: aiSay,
    });
  }

  if (!execute) {
    pushLog({ kind: "resolved", transcript: trimmed, source, resolution });
    return res.json({
      ok: true,
      transcript: trimmed,
      source,
      ...resolution,
      say: aiSay,
      executed: false,
    });
  }

  try {
    const result = await actions.execute(resolution.action);
    pushTurn("user", trimmed);
    pushTurn("assistant", summarizeAssistantTurn(trimmed, resolution.action, aiSay));
    pushLog({
      kind: "voice",
      transcript: trimmed,
      source,
      ...resolution,
      result,
    });
    res.json({
      ok: true,
      transcript: trimmed,
      source,
      ...resolution,
      say: aiSay,
      executed: true,
      result,
    });
  } catch (e) {
    pushLog({
      kind: "voice-error",
      transcript: trimmed,
      source,
      ...resolution,
      error: e.message,
    });
    res
      .status(500)
      .json({ ok: false, transcript: trimmed, source, ...resolution, error: e.message });
  }
});

app.post("/api/memory/reset", (_req, res) => {
  resetHistory();
  res.json({ ok: true });
});

app.get("/api/memory", (_req, res) => {
  res.json({ ok: true, history: getHistory() });
});

/**
 * Audio direct (Gemini): le frontend enregistre via MediaRecorder, envoie le
 * blob en base64. Gemini transcrit et renvoie l'action en un seul appel.
 *
 * Body: { audio: base64, mimeType: "audio/webm", execute?: true }
 */
/**
 * Stratégie STT: par défaut Mistral Voxtral. Si STT_PROVIDER=whisper et
 * que les binaires sont en place, on utilise Whisper local (offline, gratuit).
 */
async function transcribeAudioServerSide(base64, mimeType) {
  const sttPref = process.env.STT_PROVIDER || (localSTT.isWhisperConfigured() ? "" : "");
  const wantWhisper = String(sttPref).toLowerCase() === "whisper";
  if (wantWhisper && localSTT.isWhisperConfigured()) {
    const buf = Buffer.from(base64, "base64");
    return localSTT.transcribe(buf);
  }
  return transcribeOnly(base64, mimeType);
}

app.post("/api/voice-audio", async (req, res) => {
  if (!isAIConfigured()) {
    return res.status(400).json({
      error:
        "Mode audio nécessite une clé d'API IA. Définis MISTRAL_API_KEY (ou GEMINI_API_KEY) dans .env.",
    });
  }
  const { audio, mimeType, execute = true, wakeWord } = req.body || {};
  if (!audio || typeof audio !== "string") {
    return res.status(400).json({ error: "audio (base64) manquant" });
  }
  const provider = activeProvider();
  const useLocalSTT =
    String(process.env.STT_PROVIDER || "").toLowerCase() === "whisper" &&
    localSTT.isWhisperConfigured();
  try {
    // Mode mains-libres: on transcrit d'abord puis on filtre sur le mot
    // d'activation. L'agent n'est appelé que si le mot d'activation est trouvé.
    if (wakeWord && wakeWord.trim()) {
      const transcript = await transcribeAudioServerSide(audio, mimeType);
      const { found, command } = extractAfterWakeWord(transcript, wakeWord);
      if (!found) {
        pushLog({ kind: "wake-skip", transcript, wakeWord });
        return res.json({
          ok: false,
          skipped: true,
          reason: "no-wake",
          transcript,
          source: `${provider}-audio`,
        });
      }
      if (!command) {
        // Mot d'activation seul (ex: "ordi") sans suite -> bipe juste
        pushLog({ kind: "wake-only", transcript, wakeWord });
        return res.json({
          ok: false,
          transcript,
          source: `${provider}-audio`,
          action: { type: "noop" },
          say: "Oui ?",
          error: "Aucune commande après le mot d'activation",
        });
      }
      const ai = await interpretWithAI(command, { history: getHistory() });
      const action = ai.action || { type: "noop" };
      const say = ai.say || "";
      const fullResp = {
        transcript,
        commandAfterWake: command,
        source: `${provider}-audio`,
        action,
        say,
      };
      if (!action || action.type === "noop") {
        pushLog({ kind: "wake-noop", ...fullResp });
        return res.json({ ok: false, error: say || "Aucune action déduite", ...fullResp });
      }
      if (!execute) {
        return res.json({ ok: true, executed: false, ...fullResp });
      }
      const result = await actions.execute(action);
      pushTurn("user", command);
      pushTurn("assistant", summarizeAssistantTurn(command, action, say));
      pushLog({ kind: "wake-voice", transcript, command, action, result });
      return res.json({ ok: true, executed: true, result, ...fullResp });
    }

    // Mode standard (sans wake word)
    let transcript;
    let ai;
    if (useLocalSTT) {
      // STT local (Whisper) -> puis interprétation IA distante (Mistral)
      transcript = await transcribeAudioServerSide(audio, mimeType);
      if (!transcript || !transcript.trim()) {
        return res.json({
          ok: false,
          transcript: "",
          source: `whisper+${provider}`,
          action: { type: "noop" },
          say: "Je n'ai rien entendu.",
          error: "Audio vide",
        });
      }
      ai = await interpretWithAI(transcript, { history: getHistory() });
      ai.transcript = transcript;
    } else {
      ai = await transcribeAndInterpret(audio, mimeType, { history: getHistory() });
      transcript = ai.transcript || "";
    }
    const say = ai.say || "";
    const action = ai.action || { type: "noop" };

    const source = useLocalSTT ? `whisper+${provider}` : `${provider}-audio`;

    if (!action || action.type === "noop") {
      pushLog({ kind: "audio-noop", transcript, say, source });
      return res.json({
        ok: false,
        transcript,
        source,
        action,
        say,
        error: say || "Aucune action déduite",
      });
    }

    if (!execute) {
      pushLog({ kind: "audio-resolved", transcript, action, source });
      return res.json({
        ok: true,
        transcript,
        source,
        action,
        say,
        executed: false,
      });
    }

    const result = await actions.execute(action);
    pushTurn("user", transcript);
    pushTurn("assistant", summarizeAssistantTurn(transcript, action, say));
    pushLog({ kind: "voice-audio", transcript, action, result, source });
    res.json({
      ok: true,
      transcript,
      source,
      action,
      say,
      executed: true,
      result,
    });
  } catch (e) {
    pushLog({ kind: "audio-error", error: e.message });
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.use(express.static(path.join(__dirname, "public")));

// Branche le scanner d'apps au prompt Whisper (biais vers les noms réels)
localSTT.setAppNamesProvider(() => {
  const c = appScanner.getCached();
  if (!c) return "";
  // Top 80 noms (cap budget tokens)
  return c.apps.slice(0, 80).map((a) => a.name).join(", ");
});

// Scan des apps en arrière-plan au démarrage (~1s)
appScanner
  .scan()
  .then((r) => console.log(`  Apps scannées: ${r.count}`))
  .catch((e) => console.warn("  Scan apps: erreur", e.message));

const httpServer = app.listen(PORT, HOST, () => {
  console.log(`\n  VoiceCTRL prêt sur http://${HOST}:${PORT}`);
  if (process.env.VOICECTRL_DATA_DIR) {
    console.log(`  Données utilisateur: ${process.env.VOICECTRL_DATA_DIR}`);
  }
  if (isAIConfigured()) {
    console.log(`  IA: activée (${activeProvider()} / ${activeModel()})`);
  } else {
    console.log(`  IA: désactivée (set MISTRAL_API_KEY pour l'activer)`);
  }
  const piper = localTTS.piperStatus();
  const whisper = localSTT.whisperStatus();
  console.log(`  TTS Piper:    ${piper.enabled ? "OK" : "non configuré"} (${piper.bin})`);
  console.log(`  STT Whisper:  ${whisper.enabled ? "OK" : "non configuré"} (${whisper.bin})`);
  console.log(
    `  STT actif:    ${
      String(process.env.STT_PROVIDER || "").toLowerCase() === "whisper" && whisper.enabled
        ? "whisper (local)"
        : `${activeProvider() || "—"} (distant)`
    }`
  );
});
httpServer.on("error", (err) => {
  console.error("  ERREUR écoute HTTP:", err.code || "", err.message);
  if (err.code === "EADDRINUSE") {
    console.error(`  Le port ${PORT} est déjà utilisé. Ferme l'autre instance ou définis PORT dans .env.`);
  }
  process.exit(1);
});
