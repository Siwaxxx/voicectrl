"use strict";

/**
 * VoiceCTRL — overlay flottant transparent.
 * UI minimaliste: un micro, un transcript, et c'est tout.
 * Réutilise la même API que l'app principale (/api/voice-audio, /api/tts).
 */

const $ = (s) => document.querySelector(s);

const state = {
  mode: "idle",
  recorder: null,
};

function setMode(mode, hint) {
  state.mode = mode;
  const mic = $("#micBtn");
  mic.classList.remove("recording", "processing");
  if (mode === "recording") mic.classList.add("recording");
  else if (mode === "processing") mic.classList.add("processing");
  if (hint != null) $("#micHint").textContent = hint;
}

function showError(msg) {
  if (!msg) { $("#errorBox").hidden = true; return; }
  $("#errorText").textContent = msg;
  $("#errorBox").hidden = false;
}

function setTranscript(text) {
  $("#transcriptBox").textContent = text || "";
}

/* ----- Lecture audio (Piper si dispo, sinon Web Speech) ----- */
let _piperAudio = null;
async function speak(text) {
  if (!text) return;
  try {
    const resp = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (resp.ok) {
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      if (_piperAudio) { try { _piperAudio.pause(); } catch {} }
      _piperAudio = new Audio(url);
      _piperAudio.onended = () => URL.revokeObjectURL(url);
      await _piperAudio.play();
      return;
    }
  } catch {}
  // Fallback navigateur
  if (window.speechSynthesis) {
    const utt = new SpeechSynthesisUtterance(text);
    utt.lang = "fr-FR";
    speechSynthesis.cancel();
    speechSynthesis.speak(utt);
  }
}

/* ----- WAV recorder (copie compacte de la version principale) ----- */
class WavRecorder {
  constructor(opts = {}) {
    this.targetRate = opts.targetRate || 16000;
    this.silenceThreshold = opts.silenceThreshold ?? 0.012;
    this.silenceDuration = opts.silenceDuration ?? 1500;
    this.maxDuration = opts.maxDuration ?? 20000;
    this.onSilence = opts.onSilence || null;
    this.onMaxDuration = opts.onMaxDuration || null;
  }
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.audioCtx = new Ctx();
    this.actualRate = this.audioCtx.sampleRate;
    this.source = this.audioCtx.createMediaStreamSource(this.stream);
    this.processor = this.audioCtx.createScriptProcessor(4096, 1, 1);
    this.chunks = [];
    this.silenceStart = null;
    this.startTime = Date.now();
    this.maxTimer = setTimeout(() => this.onMaxDuration && this.onMaxDuration(), this.maxDuration);
    this.processor.onaudioprocess = (e) => {
      const data = e.inputBuffer.getChannelData(0);
      this.chunks.push(new Float32Array(data));
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      const elapsed = Date.now() - this.startTime;
      if (elapsed < 600) return;
      if (rms < this.silenceThreshold) {
        if (this.silenceStart == null) this.silenceStart = Date.now();
        else if (this.onSilence && Date.now() - this.silenceStart > this.silenceDuration) {
          this.silenceStart = null;
          this.onSilence();
        }
      } else this.silenceStart = null;
    };
    this.source.connect(this.processor);
    this.processor.connect(this.audioCtx.destination);
  }
  _disconnect() {
    if (this.maxTimer) { clearTimeout(this.maxTimer); this.maxTimer = null; }
    if (this.processor) { this.processor.disconnect(); this.processor.onaudioprocess = null; }
    if (this.source) this.source.disconnect();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
  }
  cancel() { this._disconnect(); if (this.audioCtx) this.audioCtx.close().catch(() => {}); this.chunks = []; }
  async stop() {
    this._disconnect();
    const total = this.chunks.reduce((s, c) => s + c.length, 0);
    if (total === 0) { if (this.audioCtx) await this.audioCtx.close().catch(() => {}); return null; }
    let merged = new Float32Array(total); let off = 0;
    for (const c of this.chunks) { merged.set(c, off); off += c.length; }
    this.chunks = [];
    if (this.audioCtx) await this.audioCtx.close().catch(() => {});
    if (this.actualRate !== this.targetRate) merged = downsample(merged, this.actualRate, this.targetRate);
    return encodeWAV(merged, this.targetRate);
  }
}

function downsample(buf, ir, or_) {
  if (or_ >= ir) return buf;
  const ratio = ir / or_;
  const newLen = Math.floor(buf.length / ratio);
  const r = new Float32Array(newLen);
  let pos = 0;
  for (let i = 0; i < newLen; i++) {
    const next = Math.floor((i + 1) * ratio);
    let s = 0, c = 0;
    for (let j = pos; j < next && j < buf.length; j++) { s += buf[j]; c++; }
    r[i] = c > 0 ? s / c : 0;
    pos = next;
  }
  return r;
}
function encodeWAV(samples, sr) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); ws(8, "WAVE"); ws(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  ws(36, "data"); v.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(off, x < 0 ? x * 0x8000 : x * 0x7fff, true);
    off += 2;
  }
  return new Blob([buf], { type: "audio/wav" });
}
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = String(r.result || ""); const i = s.indexOf(","); resolve(i >= 0 ? s.slice(i + 1) : s); };
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

/* ----- Cycle micro ----- */
async function startRecording() {
  if (state.mode !== "idle") return;
  showError(null);
  setTranscript("");
  setMode("recording", "Parle maintenant…");
  const recorder = new WavRecorder({
    onSilence: () => finishRecording(),
    onMaxDuration: () => finishRecording(),
  });
  try {
    await recorder.start();
    state.recorder = recorder;
  } catch (err) {
    setMode("idle", "Clique pour parler");
    showError("Permission micro refusée");
  }
}

async function finishRecording() {
  if (state.mode !== "recording") return;
  const recorder = state.recorder;
  state.recorder = null;
  if (!recorder) { setMode("idle", "Clique pour parler"); return; }
  setMode("processing", "Analyse…");
  let blob;
  try { blob = await recorder.stop(); }
  catch (err) { setMode("idle", "Clique pour parler"); showError(err.message); return; }
  if (!blob) { setMode("idle", "Clique pour parler"); showError("Aucun son capturé"); return; }
  try {
    const base64 = await blobToBase64(blob);
    const data = await fetch("/api/voice-audio", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audio: base64, mimeType: "audio/wav", execute: true }),
    }).then((r) => r.json());
    handleResponse(data);
  } catch (err) {
    setMode("idle", "Clique pour parler");
    showError("Erreur: " + err.message);
  }
}

function handleResponse(data) {
  const transcript = data.transcript || "";
  const aType = data.action?.type;
  const isAnswer = ["answer", "say", "chat", "ask"].includes(aType);
  if (isAnswer && data.say) setTranscript(`« ${transcript} »\n→ ${data.say}`);
  else setTranscript(transcript || "(rien compris)");

  if (data.ok) {
    showError(null);
    setMode("idle", "✓ " + (aType || "OK"));
    if (data.say) speak(data.say);
    // Auto-fade après quelques secondes
    setTimeout(() => {
      setMode("idle", "Clique pour parler");
    }, 4000);
  } else {
    setMode("idle", "Clique pour parler");
    showError(data.error || data.say || "Aucune action");
    if (data.say) speak(data.say);
  }
}

/* ----- Bind ----- */
$("#micBtn").addEventListener("click", () => {
  if (state.mode === "recording") finishRecording();
  else if (state.mode === "idle") startRecording();
});

$("#overlayClose").addEventListener("click", () => {
  if (window.electronAPI) window.electronAPI.closeOverlay();
});
$("#overlayOpen").addEventListener("click", () => {
  if (window.electronAPI) window.electronAPI.openMain();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (state.mode === "recording") finishRecording();
    else if (window.electronAPI) window.electronAPI.closeOverlay();
  } else if (e.code === "Space" && state.mode === "idle") {
    e.preventDefault();
    startRecording();
  }
});

/* ----- Exécution directe d'une commande (sans ré-enregistrer) ----- */
async function executeTextCommand(command) {
  setMode("processing", "Analyse…");
  setTranscript(command);
  try {
    const data = await fetch("/api/voice", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transcript: command, mode: "auto", execute: true }),
    }).then((r) => r.json());
    handleResponse({ ...data, transcript: command });
  } catch (err) {
    setMode("idle", "Clique pour parler");
    showError("Erreur: " + err.message);
  }
}

/* ----- IPC: déclenchement automatique sur mot d'activation ----- */
if (window.electronAPI && window.electronAPI.onTriggerMic) {
  window.electronAPI.onTriggerMic((payload) => {
    if (state.mode !== "idle") return;
    const cmd = payload && typeof payload === "object" ? String(payload.command || "").trim() : "";
    if (cmd) {
      // L'utilisateur a déjà donné la commande après le mot-clé
      // (ex: "ordi ouvre chrome") → on l'exécute directement.
      setTimeout(() => executeTextCommand(cmd), 200);
    } else {
      // Mot-clé seul → on attend que l'utilisateur dicte la suite.
      setTimeout(() => startRecording(), 220);
    }
  });
}

setMode("idle", "Clique pour parler");
