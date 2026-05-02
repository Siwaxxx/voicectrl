"use strict";

/**
 * Whisper.cpp local (offline, gratuit).
 *
 * On spawn le binaire whisper-cli (ou main.exe) avec un fichier WAV en entrée
 * et on récupère le texte transcrit sur stdout.
 *
 * Variables d'environnement:
 *   WHISPER_BIN_PATH    (défaut: ./bin/whisper/whisper-cli.exe)
 *   WHISPER_MODEL_PATH  (défaut: ./bin/whisper/ggml-base.bin)
 *   WHISPER_LANGUAGE    (défaut: fr)
 *   WHISPER_THREADS     (défaut: 4)
 *   WHISPER_PROMPT      (optionnel: prompt initial supplémentaire)
 *
 * Modèles ggml: https://huggingface.co/ggerganov/whisper.cpp/tree/main
 *  - ggml-tiny.bin    (~75 MB)  — rapide mais moins précis
 *  - ggml-base.bin    (~140 MB) — bon compromis (recommandé)
 *  - ggml-small.bin   (~470 MB) — meilleur, plus lent
 *  - ggml-medium.bin  (~1.5 GB) — très bon, GPU/CPU costaud
 */

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

// Glossaire de marques/services pour biaiser Whisper. Les inclure dans le
// prompt augmente fortement leur reconnaissance (sinon "Deezer" devient
// "10 heures", "Spotify" → "spot if y", "Notion" → "lotion", etc.).
const BRAND_GLOSSARY = [
  "Deezer", "Spotify", "YouTube", "YouTube Music", "Apple Music", "SoundCloud", "Tidal",
  "Netflix", "Prime Video", "Disney+", "Twitch", "OBS Studio",
  "Discord", "WhatsApp", "Telegram", "Signal", "Messenger", "Skype", "Teams", "Zoom",
  "Chrome", "Edge", "Firefox", "Brave", "Opera",
  "Gmail", "Outlook", "Notion", "Obsidian", "Slack", "Trello", "Asana",
  "Steam", "Epic Games", "Battle.net", "GeForce", "Riot",
  "Photoshop", "Illustrator", "Premiere", "Lightroom", "After Effects", "DaVinci Resolve",
  "VS Code", "Visual Studio", "GitHub", "GitLab", "Stack Overflow",
  "Amazon", "eBay", "Leboncoin", "Cdiscount", "Fnac", "Vinted",
  "Wikipedia", "Reddit", "Twitter", "Facebook", "Instagram", "TikTok", "LinkedIn", "Snapchat",
  "ChatGPT", "Claude", "Mistral", "Gemini",
];

const MISHEAR_FIXES = [
  // Brand mishearings → correct
  { rx: /\b(?:dix|10) ?heures?\b/gi, to: "Deezer" },
  { rx: /\bdis ?heure\b/gi,           to: "Deezer" },
  { rx: /\bdeez(ée|er|aire)\b/gi,    to: "Deezer" },
  { rx: /\bdiser\b/gi,                to: "Deezer" },
  { rx: /\bspot ?ify\b/gi,            to: "Spotify" },
  { rx: /\bspotifaille?\b/gi,         to: "Spotify" },
  { rx: /\bdiscorde?\b/gi,            to: "Discord" },
  { rx: /\bdiscourt\b/gi,             to: "Discord" },
  { rx: /\bouatsap\b/gi,              to: "WhatsApp" },
  { rx: /\bwasap\b/gi,                to: "WhatsApp" },
  { rx: /\bté lé gramme?\b/gi,       to: "Telegram" },
  { rx: /\bgénégé(s| )fortes?\b/gi,  to: "GeForce" },
  { rx: /\bnotice ?on\b/gi,           to: "Notion" },
  { rx: /\bgooglé\b/gi,               to: "Google" },
  { rx: /\bgmaille?\b/gi,             to: "Gmail" },
  { rx: /\bvinté\b/gi,                to: "Vinted" },
  { rx: /\bvintéd\b/gi,               to: "Vinted" },
  { rx: /\btik ?tok\b/gi,             to: "TikTok" },
  { rx: /\binstaa?\b/gi,              to: "Instagram" },
  { rx: /\bvésé code\b/gi,            to: "VS Code" },
  { rx: /\bgitte ?ub\b/gi,            to: "GitHub" },
  { rx: /\bsoul oude\b/gi,            to: "SoundCloud" },
  { rx: /\bsteum\b/gi,                to: "Steam" },
];

function applyMishearFixes(text) {
  let out = String(text || "");
  for (const f of MISHEAR_FIXES) out = out.replace(f.rx, f.to);
  return out;
}

let _appNamesProvider = () => "";
function setAppNamesProvider(fn) {
  if (typeof fn === "function") _appNamesProvider = fn;
}

function buildInitialPrompt() {
  const parts = [];
  // Apps installées sur ce PC (priorité haute)
  try {
    const installed = (_appNamesProvider() || "").trim();
    if (installed) parts.push(installed);
  } catch {}
  // Marques courantes
  parts.push(BRAND_GLOSSARY.join(", "));
  // Prompt utilisateur custom
  if (process.env.WHISPER_PROMPT) parts.push(process.env.WHISPER_PROMPT);
  // Whisper a un budget tokens limité (~244 tokens de prompt). On tronque.
  let s = parts.join(". ");
  if (s.length > 900) s = s.slice(0, 900);
  return s;
}

function defaultBin() {
  const candidates = [
    process.env.WHISPER_BIN_PATH,
    path.join(process.cwd(), "bin", "whisper", process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli"),
    path.join(process.cwd(), "bin", "whisper", process.platform === "win32" ? "main.exe" : "main"),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}
function defaultModel() {
  return process.env.WHISPER_MODEL_PATH ||
    path.join(process.cwd(), "bin", "whisper", "ggml-base.bin");
}

function isWhisperConfigured() {
  return fs.existsSync(defaultBin()) && fs.existsSync(defaultModel());
}

function whisperStatus() {
  const bin = defaultBin();
  const model = defaultModel();
  return {
    enabled: isWhisperConfigured(),
    bin,
    binExists: fs.existsSync(bin),
    model,
    modelExists: fs.existsSync(model),
  };
}

/**
 * Transcrit un buffer WAV en texte.
 */
function transcribe(wavBuffer, opts = {}) {
  return new Promise((resolve, reject) => {
    if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) {
      return reject(new Error("WAV invalide"));
    }
    const bin = opts.bin || defaultBin();
    const model = opts.model || defaultModel();
    if (!fs.existsSync(bin)) return reject(new Error(`Whisper introuvable: ${bin}`));
    if (!fs.existsSync(model)) return reject(new Error(`Modèle Whisper introuvable: ${model}`));

    // Whisper-cli ne lit pas stdin: on écrit dans un fichier temporaire
    const tmpDir = os.tmpdir();
    const tmpFile = path.join(tmpDir, `voicectrl-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
    fs.writeFileSync(tmpFile, wavBuffer);

    const lang = opts.language || process.env.WHISPER_LANGUAGE || "fr";
    const threads = String(opts.threads || process.env.WHISPER_THREADS || 4);
    const initialPrompt = opts.prompt || buildInitialPrompt();
    const args = [
      "-m", model,
      "-f", tmpFile,
      "-l", lang,
      "-t", threads,
      "--no-timestamps",
      "--no-prints",
    ];
    if (initialPrompt) {
      args.push("--prompt", initialPrompt);
    }

    const proc = spawn(bin, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    proc.on("error", (err) => {
      try { fs.unlinkSync(tmpFile); } catch {}
      reject(err);
    });
    proc.on("close", (code) => {
      try { fs.unlinkSync(tmpFile); } catch {}
      if (code !== 0) {
        return reject(new Error(`Whisper a quitté avec code ${code}: ${stderr.slice(0, 400)}`));
      }
      // Whisper-cli écrit le texte transcrit ligne par ligne sur stdout
      // (sans timestamps grâce à --no-timestamps). On nettoie les lignes vides.
      let text = stdout
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s && !/^\[.*\]$/.test(s)) // enlève les éventuels [BLANK_AUDIO] etc.
        .join(" ")
        .trim();
      // Post-correction: répare les mishearing connus de noms de marques
      text = applyMishearFixes(text);
      resolve(text);
    });
  });
}

module.exports = {
  transcribe,
  isWhisperConfigured,
  whisperStatus,
  setAppNamesProvider,
  applyMishearFixes,
};
