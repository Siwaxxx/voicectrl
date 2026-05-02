"use strict";

/**
 * VoiceCTRL — Détecteur de mot d'activation (Electron, fenêtre cachée).
 *
 * Principe:
 *  1. Écoute le micro en continu via Web Audio API.
 *  2. VAD (Voice Activity Detection): détecte les segments de parole
 *     en se basant sur le RMS et un seuil adaptatif (bruit ambiant).
 *  3. À la fin d'un segment de parole (silence prolongé), on encode le
 *     buffer en WAV mono 16 kHz et on l'envoie à /api/wake-detect.
 *  4. Le serveur transcrit et répond { matched, transcript, command }.
 *  5. Si le mot d'activation est trouvé → notifie le main process avec
 *     la commande qui suit (s'il y en a une).
 *
 * Ce schéma "VAD + STT chunké" est robuste, frugal en réseau (on
 * n'envoie que les segments de parole) et fonctionne offline si
 * STT_PROVIDER=whisper côté serveur.
 */

const TARGET_RATE = 16000;
const MIN_SEGMENT_MS = 350;        // ignore les bruits trop courts
const MAX_SEGMENT_MS = 6000;       // évite les fichiers énormes
const SILENCE_TAIL_MS = 700;       // silence requis pour clôturer un segment
const PRE_ROLL_MS = 200;            // garde un peu d'audio avant le déclenchement

const state = {
  enabled: true,
  wakeWord: "",                     // récupéré depuis le serveur
  threshold: 0.025,                 // niveau RMS minimum pour parole
  ambient: 0.005,
  speaking: false,
  segStartMs: 0,
  silenceMs: 0,
  buffers: [],                      // buffers Float32 du segment en cours
  preRoll: [],                      // buffers Float32 récents (avant le déclenchement)
  preRollSamples: 0,
  sampleRate: 48000,
  cooldownUntil: 0,
  busy: false,
  // diagnostics
  stats: { segments: 0, sent: 0, matched: 0, errors: 0 },
};

let stream = null;
let ctx = null;
let source = null;
let processor = null;

async function start() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
    const Ctx = window.AudioContext || window.webkitAudioContext;
    ctx = new Ctx();
    state.sampleRate = ctx.sampleRate;
    source = ctx.createMediaStreamSource(stream);
    processor = ctx.createScriptProcessor(2048, 1, 1);
    processor.onaudioprocess = onAudio;
    source.connect(processor);
    processor.connect(ctx.destination);
    console.log("[wake] détecteur de mot d'activation actif (rate=" + state.sampleRate + ")");
    await loadSettings();
    setInterval(loadSettings, 8000);
  } catch (err) {
    console.error("[wake] mic error:", err);
  }
}

async function loadSettings() {
  try {
    const r = await fetch("/api/settings");
    if (!r.ok) return;
    const s = await r.json();
    state.wakeWord = String(s.wakeWord || "").trim();
    state.enabled = !!s.wakeWordEnabled;
    if (typeof s.wakeVadThreshold === "number") {
      state.threshold = Math.max(0.005, Math.min(0.2, s.wakeVadThreshold));
    }
  } catch (e) {
    // serveur pas prêt, on retentera
  }
}

function rmsOf(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / buf.length);
}

function onAudio(e) {
  if (!state.enabled || !state.wakeWord) return;
  if (state.busy) return;
  const now = performance.now();
  if (now < state.cooldownUntil) return;

  const input = e.inputBuffer.getChannelData(0);
  const buf = new Float32Array(input.length);
  buf.set(input);
  const rms = rmsOf(buf);
  const dt = (buf.length / state.sampleRate) * 1000;

  // EMA du bruit ambiant uniquement quand on n'est pas en train de parler
  if (!state.speaking) {
    state.ambient = state.ambient * 0.97 + rms * 0.03;
  }

  // Pré-roll glissant (~PRE_ROLL_MS d'audio gardé en réserve)
  state.preRoll.push(buf);
  state.preRollSamples += buf.length;
  const maxPreRollSamples = Math.ceil((PRE_ROLL_MS / 1000) * state.sampleRate);
  while (state.preRollSamples > maxPreRollSamples && state.preRoll.length > 1) {
    state.preRollSamples -= state.preRoll.shift().length;
  }

  const dynThreshold = Math.max(state.threshold, state.ambient * 3.5);
  const isSpeech = rms > dynThreshold;

  if (!state.speaking) {
    if (isSpeech) {
      state.speaking = true;
      state.segStartMs = now;
      state.silenceMs = 0;
      state.buffers = state.preRoll.slice();
      state.buffers.push(buf);
    }
    return;
  }

  // En cours de parole
  state.buffers.push(buf);
  if (isSpeech) state.silenceMs = 0;
  else state.silenceMs += dt;

  const segDuration = now - state.segStartMs;
  const tooLong = segDuration > MAX_SEGMENT_MS;
  const finished = state.silenceMs > SILENCE_TAIL_MS;

  if (tooLong || finished) {
    const segMs = segDuration;
    const buffers = state.buffers;
    state.speaking = false;
    state.buffers = [];
    state.silenceMs = 0;

    if (segMs < MIN_SEGMENT_MS) return;
    state.stats.segments++;

    // Cooldown court pour éviter d'enchaîner trop vite
    state.cooldownUntil = now + 250;
    sendSegment(buffers).catch((err) => {
      state.stats.errors++;
      console.warn("[wake] send error:", err.message);
    });
  }
}

async function sendSegment(buffers) {
  state.busy = true;
  try {
    const float32 = mergeFloat32(buffers);
    const down = downsample(float32, state.sampleRate, TARGET_RATE);
    const wavBlob = encodeWav(down, TARGET_RATE);
    const base64 = await blobToBase64(wavBlob);
    state.stats.sent++;

    const resp = await fetch("/api/wake-detect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audio: base64, mimeType: "audio/wav" }),
    });
    if (!resp.ok) {
      const tx = await resp.text().catch(() => "");
      console.warn("[wake] /api/wake-detect", resp.status, tx.slice(0, 200));
      return;
    }
    const data = await resp.json();
    if (data && data.matched) {
      state.stats.matched++;
      state.cooldownUntil = performance.now() + 2000;
      console.log("[wake] MATCH transcript=\"" + (data.transcript || "") + "\" command=\"" + (data.command || "") + "\"");
      try {
        if (window.electronAPI) {
          if (typeof window.electronAPI.notifyWakeWord === "function") {
            window.electronAPI.notifyWakeWord({ transcript: data.transcript, command: data.command });
          } else if (typeof window.electronAPI.notifyClap === "function") {
            window.electronAPI.notifyClap();
          }
        }
      } catch (err) {
        console.warn("[wake] notify error:", err);
      }
    }
  } finally {
    state.busy = false;
  }
}

function mergeFloat32(buffers) {
  let total = 0;
  for (const b of buffers) total += b.length;
  const out = new Float32Array(total);
  let off = 0;
  for (const b of buffers) {
    out.set(b, off);
    off += b.length;
  }
  return out;
}

function downsample(buffer, fromRate, toRate) {
  if (fromRate === toRate) return buffer;
  const ratio = fromRate / toRate;
  const newLen = Math.round(buffer.length / ratio);
  const out = new Float32Array(newLen);
  let off = 0;
  let pos = 0;
  while (off < newLen) {
    const next = Math.round((off + 1) * ratio);
    let acc = 0;
    let count = 0;
    for (let i = pos; i < next && i < buffer.length; i++) {
      acc += buffer[i];
      count++;
    }
    out[off] = count ? acc / count : 0;
    off++;
    pos = next;
  }
  return out;
}

function encodeWav(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    let s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([buf], { type: "audio/wav" });
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result || "");
      const i = s.indexOf(",");
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

if (window.electronAPI && typeof window.electronAPI.onSetEnabled === "function") {
  window.electronAPI.onSetEnabled((v) => {
    state.enabled = !!v;
    console.log("[wake] enabled =", state.enabled);
  });
}
if (window.electronAPI && typeof window.electronAPI.onSetWakeWord === "function") {
  window.electronAPI.onSetWakeWord((w) => {
    state.wakeWord = String(w || "").trim();
    console.log("[wake] wakeWord =", state.wakeWord);
  });
}

start();

setInterval(() => {
  if (state.stats.segments + state.stats.sent > 0) {
    console.log("[wake] stats: segments=%d sent=%d matched=%d errors=%d ambient=%s threshold=%s",
      state.stats.segments, state.stats.sent, state.stats.matched, state.stats.errors,
      state.ambient.toFixed(4), state.threshold.toFixed(3));
    state.stats = { segments: 0, sent: 0, matched: 0, errors: 0 };
  }
}, 15000);
