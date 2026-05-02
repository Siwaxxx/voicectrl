"use strict";

/* ------------------------------------------------------------------ *
 * VoiceCTRL frontend
 *  - Enregistre l'audio via AudioContext + ScriptProcessor
 *  - Encode en WAV mono 16 kHz côté navigateur (compat Gemini garantie)
 *  - Push-to-talk (Espace), Échap pour annuler, clic pour toggle
 *  - VAD (auto-stop sur silence) optionnel
 *  - Web Speech API en option (mode "rapide" si dispo)
 *  - UI minimaliste avec historique latéral
 * ------------------------------------------------------------------ */

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));

const SETTINGS_KEY = "voicectrl.settings.v2";

const settings = Object.assign(
  {
    recoMode: "audio",
    lang: "fr-FR",
    vad: true,
    continuous: false,
    wake: "",
    ttsEngine: "browser", // "browser" | "piper"
    ttsVoice: "",        // nom (voiceURI) de la voix TTS choisie (browser)
    ttsRate: 1.05,
    ttsPitch: 1.0,
    // Activation mains-libres par mot-clé (gérée côté serveur + Electron detector)
    wakeEnabled: true,
    wakeWord: "ordi",
    wakeVadThreshold: 0.025,
    discordKeys: {
      disconnect: "ctrl+alt+d",
      share: "ctrl+alt+s",
      video: "ctrl+alt+v",
    },
  },
  loadSettings()
);
// Force la désactivation: une commande = un enregistrement, pas de relance auto.
settings.continuous = false;

function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
  } catch {
    return {};
  }
}
function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

const state = {
  mode: "idle", // idle | recording | processing | hands-free
  userWantsListen: false,
  recorder: null,
  webSpeech: null,
  handsFree: null,
  handsFreeActive: false,
  history: [],
  commands: [],
  health: null,
  spaceHeld: false,
  serverSettings: null,
};

/* ========================================================== *
 *   HTTP helpers
 * ========================================================== */

async function api(method, path, body) {
  const opts = { method, headers: { "Content-Type": "application/json" } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const resp = await fetch(path, opts);
  let data = {};
  try { data = await resp.json(); } catch {}
  if (!resp.ok && !data.error) data.error = `HTTP ${resp.status}`;
  return data;
}

/* ========================================================== *
 *   UI helpers
 * ========================================================== */

function setMode(mode, hint) {
  state.mode = mode;
  const mic = $("#micBtn");
  mic.classList.remove("recording", "processing", "handsfree-idle");
  if (mode === "recording") mic.classList.add("recording");
  else if (mode === "processing") mic.classList.add("processing");
  else if (state.handsFreeActive && mode === "idle")
    mic.classList.add("handsfree-idle");
  if (hint != null) $("#micHint").textContent = hint;
}

function showError(msg) {
  if (!msg) {
    $("#errorBox").hidden = true;
    return;
  }
  $("#errorText").textContent = msg;
  $("#errorBox").hidden = false;
}

function setTranscript(text, placeholder = false) {
  const box = $("#transcriptBox");
  box.classList.toggle("placeholder", Boolean(placeholder));
  box.textContent = text || "";
}

/* ----------------------- TTS (synthèse vocale) ----------------------- *
 * Score des voix disponibles pour préférer les voix "neurales" gratuites
 * de Microsoft Edge / Chrome (Denise, Henri, Vivienne, Remy en français,
 * Aria, Jenny en anglais, etc.). Ce sont les plus réalistes sans aucun
 * coût ni install.
 * --------------------------------------------------------------------- */

function voiceScore(v, preferLang) {
  if (!v) return -1;
  let s = 0;
  const name = (v.name || "").toLowerCase();
  const uri = (v.voiceURI || "").toLowerCase();
  const all = name + " " + uri;
  // Top-tier: voix neurales en ligne / naturelles
  if (/natural|neural|online|premium|enhanced|wavenet/.test(all)) s += 100;
  // Bon: voix Microsoft modernes
  if (/microsoft/.test(all)) s += 8;
  // Voix par défaut sur Mac
  if (/google/.test(all)) s += 6;
  // Bonus correspondance langue
  if (preferLang && v.lang) {
    if (v.lang === preferLang) s += 30;
    else if (v.lang.split("-")[0] === preferLang.split("-")[0]) s += 20;
  }
  // Légère pénalité pour les voix déclarées comme "default" si autre chose existe
  if (v.default) s += 1;
  return s;
}

let _voicesCache = [];
function getVoicesAsync() {
  return new Promise((resolve) => {
    const tryGet = () => {
      const list = speechSynthesis.getVoices();
      if (list && list.length) {
        _voicesCache = list;
        resolve(list);
        return true;
      }
      return false;
    };
    if (tryGet()) return;
    let tries = 0;
    const id = setInterval(() => {
      tries++;
      if (tryGet() || tries > 20) {
        clearInterval(id);
        if (!_voicesCache.length) resolve([]);
      }
    }, 100);
    if ("onvoiceschanged" in speechSynthesis) {
      speechSynthesis.onvoiceschanged = () => tryGet();
    }
  });
}

function pickBestVoice(voices, preferLang, savedURI) {
  if (savedURI) {
    const exact = voices.find((v) => v.voiceURI === savedURI);
    if (exact) return exact;
  }
  let best = null;
  let bestScore = -Infinity;
  for (const v of voices) {
    const s = voiceScore(v, preferLang);
    if (s > bestScore) {
      best = v;
      bestScore = s;
    }
  }
  return best;
}

let _piperAudio = null;

async function speakWithPiper(text) {
  try {
    // Coupe une éventuelle lecture en cours
    if (_piperAudio) {
      try { _piperAudio.pause(); } catch {}
      _piperAudio.src = "";
      _piperAudio = null;
    }
    const resp = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      console.warn("Piper TTS indisponible:", err.error);
      // Fallback browser
      speakWithBrowser(text);
      return;
    }
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    audio.playbackRate = Number(settings.ttsRate) || 1.0;
    audio.onended = () => URL.revokeObjectURL(url);
    audio.onerror = () => URL.revokeObjectURL(url);
    _piperAudio = audio;
    await audio.play();
  } catch (e) {
    console.warn("Piper TTS error, fallback browser:", e);
    speakWithBrowser(text);
  }
}

function speakWithBrowser(text) {
  if (!window.speechSynthesis) return;
  try {
    const utt = new SpeechSynthesisUtterance(text);
    utt.lang = settings.lang || "fr-FR";
    utt.rate = Number(settings.ttsRate) || 1.05;
    utt.pitch = Number(settings.ttsPitch) || 1.0;
    const voice = pickBestVoice(_voicesCache, utt.lang, settings.ttsVoice);
    if (voice) {
      utt.voice = voice;
      utt.lang = voice.lang || utt.lang;
    }
    speechSynthesis.cancel();
    speechSynthesis.speak(utt);
  } catch {}
}

function speak(text) {
  if (!text) return;
  if (settings.ttsEngine === "piper") {
    speakWithPiper(text);
  } else {
    speakWithBrowser(text);
  }
}

function pushHistory(item) {
  state.history.unshift({ time: Date.now(), ...item });
  if (state.history.length > 50) state.history.pop();
  renderHistory();
}

function renderHistory() {
  const list = $("#historyList");
  list.innerHTML = "";
  if (!state.history.length) {
    const li = document.createElement("li");
    li.className = "history-empty";
    li.textContent = "Aucune commande encore…";
    list.appendChild(li);
    return;
  }
  for (const h of state.history) {
    const li = document.createElement("li");
    li.className =
      "history-item " + (h.ok ? "ok" : h.kind === "noop" ? "noop" : "err");
    const t = document.createElement("span");
    t.className = "h-time";
    t.textContent = new Date(h.time).toLocaleTimeString();
    const txt = document.createElement("span");
    txt.className = "h-text";
    let body = h.transcript ? `« ${h.transcript} »` : h.error || "";
    if (h.action && h.action.type) body += ` → ${h.action.type}`;
    txt.textContent = body;
    li.append(t, txt);
    list.appendChild(li);
  }
}

/* ========================================================== *
 *   WavRecorder: AudioContext → WAV
 * ========================================================== */

class WavRecorder {
  constructor(opts = {}) {
    this.targetRate = opts.targetRate || 16000;
    this.silenceThreshold = opts.silenceThreshold ?? 0.012;
    this.silenceDuration = opts.silenceDuration ?? 1500;
    this.maxDuration = opts.maxDuration ?? 30000;
    this.onSilence = opts.onSilence || null;
    this.onLevel = opts.onLevel || null;
    this.onMaxDuration = opts.onMaxDuration || null;
  }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.audioCtx = new Ctx();
    this.actualRate = this.audioCtx.sampleRate;
    this.source = this.audioCtx.createMediaStreamSource(this.stream);
    // ScriptProcessorNode est déprécié mais largement supporté et suffisant ici.
    this.processor = this.audioCtx.createScriptProcessor(4096, 1, 1);
    this.chunks = [];
    this.silenceStart = null;
    this.startTime = Date.now();
    this.maxDurationTimer = setTimeout(() => {
      if (this.onMaxDuration) this.onMaxDuration();
    }, this.maxDuration);

    this.processor.onaudioprocess = (e) => {
      const data = e.inputBuffer.getChannelData(0);
      // Copie nécessaire (le buffer est réutilisé)
      this.chunks.push(new Float32Array(data));

      // Niveau audio (RMS)
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      if (this.onLevel) this.onLevel(rms);

      // VAD: pas de silence pendant les premières 600ms
      const elapsed = Date.now() - this.startTime;
      if (elapsed < 600) return;

      if (rms < this.silenceThreshold) {
        if (this.silenceStart == null) this.silenceStart = Date.now();
        else if (
          this.onSilence &&
          Date.now() - this.silenceStart > this.silenceDuration
        ) {
          this.silenceStart = null; // évite double déclenchement
          this.onSilence();
        }
      } else {
        this.silenceStart = null;
      }
    };

    this.source.connect(this.processor);
    this.processor.connect(this.audioCtx.destination);
  }

  _disconnect() {
    if (this.maxDurationTimer) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
    if (this.processor) {
      this.processor.disconnect();
      this.processor.onaudioprocess = null;
    }
    if (this.source) this.source.disconnect();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
  }

  cancel() {
    this._disconnect();
    if (this.audioCtx) this.audioCtx.close().catch(() => {});
    this.chunks = [];
  }

  async stop() {
    this._disconnect();
    const totalLen = this.chunks.reduce((s, c) => s + c.length, 0);
    if (totalLen === 0) {
      if (this.audioCtx) await this.audioCtx.close().catch(() => {});
      return null;
    }
    let merged = new Float32Array(totalLen);
    let off = 0;
    for (const c of this.chunks) {
      merged.set(c, off);
      off += c.length;
    }
    this.chunks = [];
    if (this.audioCtx) await this.audioCtx.close().catch(() => {});

    if (this.actualRate !== this.targetRate) {
      merged = downsample(merged, this.actualRate, this.targetRate);
    }
    return encodeWAV(merged, this.targetRate);
  }
}

function downsample(buffer, inputRate, outputRate) {
  if (outputRate >= inputRate) return buffer;
  const ratio = inputRate / outputRate;
  const newLen = Math.floor(buffer.length / ratio);
  const result = new Float32Array(newLen);
  let pos = 0;
  for (let i = 0; i < newLen; i++) {
    const next = Math.floor((i + 1) * ratio);
    let sum = 0;
    let count = 0;
    for (let j = pos; j < next && j < buffer.length; j++) {
      sum += buffer[j];
      count++;
    }
    result[i] = count > 0 ? sum / count : 0;
    pos = next;
  }
  return result;
}

function encodeWAV(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buf);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++)
      view.setUint8(offset + i, str.charCodeAt(i));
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
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([buf], { type: "audio/wav" });
}

/* (ClapDetector retiré — l'activation mains-libres se fait désormais
 *  par mot-clé configurable, géré dans la fenêtre cachée Electron
 *  public/detector.js, sans surveiller en permanence depuis l'UI web.) */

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

/* ========================================================== *
 *   HandsFreeManager v2
 *   - Wake word détecté localement par Web Speech API (gratuit)
 *   - Voxtral n'est utilisé QUE pour la commande après le wake word
 *   - Pause automatique pendant que l'assistant parle (TTS)
 *   - Fallback automatique vers chunks Voxtral si Web Speech échoue
 * ========================================================== */

function normalizeForWake(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchWakeWord(transcript, wakeWord) {
  const norm = normalizeForWake(transcript);
  const wake = normalizeForWake(wakeWord);
  if (!wake || !norm) return { found: false };
  const rx = new RegExp(`(?:^|\\s)${escapeRegex(wake)}(?:\\s|$)`, "i");
  const m = norm.match(rx);
  if (!m) return { found: false };
  const idx = norm.search(rx);
  const after = norm
    .slice(idx + m[0].length)
    .replace(/^[\s,.;:!?\-—']+/, "")
    .trim();
  return { found: true, command: after };
}

class HandsFreeManager {
  constructor({
    wakeWord,
    lang = "fr-FR",
    onCommand,
    onError,
    onStatusChange,
    onSessionEnd,
  } = {}) {
    this.wakeWord = wakeWord || "";
    this.lang = lang;
    this.onCommand = onCommand;
    this.onError = onError;
    this.onStatusChange = onStatusChange;
    this.onSessionEnd = onSessionEnd;
    this.active = false;
    this.status = "idle"; // idle | wake | command | thinking | speaking | paused
    this.useFallback = false;
    this.wakeRec = null;
    this.commandRec = null;
    this._restartTimer = null;
  }

  _setStatus(s) {
    this.status = s;
    if (this.onStatusChange) this.onStatusChange(s);
  }

  async start() {
    if (this.active) return;
    this.active = true;
    // Sans mot d'activation: on enregistre directement chaque phrase et on
    // boucle. Le micro fait une pause pendant que l'assistant parle.
    if (!this.wakeWord || !this.wakeWord.trim()) {
      this.noWakeMode = true;
      this._recordCommand();
      return;
    }
    if (this._webSpeechSupported()) {
      this._startWakeListener();
    } else {
      this.useFallback = true;
      this._startVoxtralFallback();
    }
  }

  async stop() {
    this.active = false;
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    if (this.wakeRec) {
      try { this.wakeRec.onend = null; this.wakeRec.stop(); } catch {}
      this.wakeRec = null;
    }
    if (this.commandRec) {
      try { this.commandRec.cancel(); } catch {}
      this.commandRec = null;
    }
    this._setStatus("idle");
  }

  _webSpeechSupported() {
    return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  /* --------- Wake word: Web Speech API (passif, gratuit) --------- */

  _startWakeListener() {
    if (!this.active) return;
    this._setStatus("wake");
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new SR();
    rec.lang = this.lang;
    rec.continuous = true;
    rec.interimResults = false;
    rec.maxAlternatives = 1;

    rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (!r.isFinal) continue;
        const text = (r[0].transcript || "").trim();
        if (!text) continue;
        const { found, command } = matchWakeWord(text, this.wakeWord);
        if (found) {
          // Stop le wake listener et bascule en mode commande
          try { rec.onend = null; rec.stop(); } catch {}
          this.wakeRec = null;
          if (command) {
            // Wake word + commande dans la même phrase -> on saute la 2e reco
            this._processTextCommand(command);
          } else {
            // Wake word seul -> on enregistre la commande qui va suivre
            this._recordCommand();
          }
          return;
        }
      }
    };

    rec.onerror = (e) => {
      console.warn("HF wake error:", e.error);
      const fatal = ["not-allowed", "service-not-allowed", "audio-capture"];
      const recoverable = ["no-speech", "aborted"];
      if (fatal.includes(e.error)) {
        this.active = false;
        if (this.onError)
          this.onError(new Error("Permission micro ou périphérique indisponible"));
        return;
      }
      if (e.error === "network") {
        // Bascule en mode Voxtral chunks
        if (this.onError)
          this.onError(new Error("Web Speech bloqué par le réseau, bascule sur Voxtral."));
        this.useFallback = true;
        try { rec.onend = null; rec.stop(); } catch {}
        this.wakeRec = null;
        this._startVoxtralFallback();
        return;
      }
      // recoverable -> onend gérera le redémarrage
    };

    rec.onend = () => {
      if (!this.active) return;
      if (this.status !== "wake") return; // on a basculé sur autre chose
      // Redémarre passivement (Chrome coupe parfois après silence prolongé)
      try {
        rec.start();
      } catch {
        this._scheduleResume(300);
      }
    };

    try {
      rec.start();
      this.wakeRec = rec;
    } catch (err) {
      console.warn("Wake start failed:", err);
      this._scheduleResume(500);
    }
  }

  /* --------- Enregistrement commande (Voxtral) --------- */

  async _recordCommand() {
    if (!this.active) return;
    this._setStatus("command");

    const recorder = new WavRecorder({
      targetRate: 16000,
      silenceThreshold: 0.012,
      silenceDuration: 1500,
      maxDuration: 12000,
      onSilence: () => this._finishCommandRecording(),
      onMaxDuration: () => this._finishCommandRecording(),
    });
    try {
      await recorder.start();
    } catch (err) {
      if (this.onError) this.onError(err);
      this._scheduleResume(800);
      return;
    }
    this.commandRec = recorder;
  }

  async _finishCommandRecording() {
    const recorder = this.commandRec;
    this.commandRec = null;
    if (!recorder) {
      this._scheduleResume(50);
      return;
    }
    let blob;
    try {
      blob = await recorder.stop();
    } catch (err) {
      if (this.onError) this.onError(err);
      this._scheduleResume(500);
      return;
    }
    if (!blob) {
      this._scheduleResume(50);
      return;
    }
    this._setStatus("thinking");
    try {
      const base64 = await blobToBase64(blob);
      const data = await api("POST", "/api/voice-audio", {
        audio: base64,
        mimeType: "audio/wav",
        execute: true,
        // Pas de wakeWord: on l'a déjà détecté localement
      });
      if (this.onCommand) this.onCommand(data);
      this._waitForSpeechThenResume(data.say);
    } catch (err) {
      if (this.onError) this.onError(err);
      this._scheduleResume(800);
    }
  }

  /* --------- Commande déjà transcrite (envoie /api/voice) --------- */

  async _processTextCommand(transcript) {
    if (!this.active) return;
    this._setStatus("thinking");
    try {
      const data = await api("POST", "/api/voice", {
        transcript,
        mode: "auto",
        execute: true,
      });
      if (this.onCommand)
        this.onCommand(Object.assign({ transcript }, data));
      this._waitForSpeechThenResume(data.say);
    } catch (err) {
      if (this.onError) this.onError(err);
      this._scheduleResume(800);
    }
  }

  /* --------- Pause TTS et reprise --------- */

  _waitForSpeechThenResume(say) {
    if (!this.active) {
      this._setStatus("idle");
      return;
    }
    // Mode "une commande puis stop": on coupe après la fin du TTS
    const finish = () => {
      if (this.onSessionEnd) this.onSessionEnd();
      this.stop();
    };
    if (say && window.speechSynthesis && speechSynthesis.speaking) {
      this._setStatus("speaking");
      let elapsed = 0;
      const tick = setInterval(() => {
        elapsed += 200;
        if (!this.active) { clearInterval(tick); return; }
        if (!speechSynthesis.speaking || elapsed >= 12000) {
          clearInterval(tick);
          finish();
        }
      }, 200);
    } else {
      finish();
    }
  }

  _scheduleResume(delay) {
    if (!this.active) {
      this._setStatus("idle");
      return;
    }
    if (this._restartTimer) clearTimeout(this._restartTimer);
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (!this.active) return;
      if (this.noWakeMode) this._recordCommand();
      else if (this.useFallback) this._startVoxtralFallback();
      else this._startWakeListener();
    }, delay);
  }

  /* --------- Fallback: Voxtral chunks (si Web Speech indispo) --------- */

  async _startVoxtralFallback() {
    if (!this.active) return;
    this._setStatus("wake");
    const recorder = new WavRecorder({
      targetRate: 16000,
      silenceThreshold: 0.012,
      silenceDuration: 1500,
      maxDuration: 10000,
      onSilence: () => this._processVoxtralChunk(),
      onMaxDuration: () => this._processVoxtralChunk(),
    });
    try {
      await recorder.start();
      this.commandRec = recorder;
    } catch (err) {
      if (this.onError) this.onError(err);
      this._scheduleResume(1000);
    }
  }

  async _processVoxtralChunk() {
    const recorder = this.commandRec;
    this.commandRec = null;
    if (!recorder) {
      this._scheduleResume(50);
      return;
    }
    let blob;
    try { blob = await recorder.stop(); } catch (err) {
      if (this.onError) this.onError(err);
      this._scheduleResume(500);
      return;
    }
    if (!blob) { this._scheduleResume(50); return; }

    this._setStatus("thinking");
    try {
      const base64 = await blobToBase64(blob);
      const data = await api("POST", "/api/voice-audio", {
        audio: base64,
        mimeType: "audio/wav",
        wakeWord: this.wakeWord,
        execute: true,
      });
      if (data.skipped && data.reason === "no-wake") {
        // segment ignoré — on relance silencieusement
        this._scheduleResume(150);
        return;
      }
      if (this.onCommand) this.onCommand(data);
      this._waitForSpeechThenResume(data.say);
    } catch (err) {
      if (this.onError) this.onError(err);
      this._scheduleResume(800);
    }
  }
}

/* ========================================================== *
 *   Audio recording flow (Gemini)
 * ========================================================== */

async function startAudioRecording() {
  if (state.mode === "recording" || state.mode === "processing") return;
  showError(null);
  setTranscript("(en attente)", true);

  const recorder = new WavRecorder({
    targetRate: 16000,
    silenceThreshold: 0.012,
    silenceDuration: 1500,
    maxDuration: 30000,
    onSilence: () => {
      if (settings.vad && state.mode === "recording") {
        finishAudioRecording();
      }
    },
    onMaxDuration: () => {
      if (state.mode === "recording") finishAudioRecording();
    },
  });

  try {
    await recorder.start();
  } catch (err) {
    console.warn("Recorder start failed:", err);
    setMode("idle", "Clique pour parler");
    if (err && (err.name === "NotAllowedError" || err.name === "SecurityError")) {
      showError(
        "Permission micro refusée. Clique sur l'icône cadenas dans la barre d'adresse → autorise le micro."
      );
    } else if (err && err.name === "NotFoundError") {
      showError("Aucun micro détecté. Vérifie le périphérique d'entrée Windows.");
    } else {
      showError("Impossible de démarrer le micro: " + (err?.message || err));
    }
    state.userWantsListen = false;
    return;
  }

  state.recorder = recorder;
  setMode("recording", "Parle maintenant…");
  setTranscript("");
}

async function finishAudioRecording(opts = {}) {
  if (state.mode !== "recording") return;
  const cancel = !!opts.cancel;
  const recorder = state.recorder;
  state.recorder = null;
  if (!recorder) {
    setMode("idle", "Clique pour parler");
    return;
  }
  if (cancel) {
    recorder.cancel();
    setMode("idle", "Clique pour parler");
    setTranscript("");
    return;
  }
  setMode("processing", "Analyse en cours…");
  let blob;
  try {
    blob = await recorder.stop();
  } catch (err) {
    console.error(err);
    setMode("idle", "Clique pour parler");
    showError("Erreur de capture audio: " + (err?.message || err));
    return;
  }
  if (!blob) {
    setMode("idle", "Clique pour parler");
    showError("Aucun son capturé. Réessaie en parlant plus fort.");
    return;
  }
  try {
    const base64 = await blobToBase64(blob);
    const data = await api("POST", "/api/voice-audio", {
      audio: base64,
      mimeType: "audio/wav",
      execute: true,
    });
    handleVoiceResponse(data);
  } catch (err) {
    console.error(err);
    showError("Erreur réseau: " + (err?.message || err));
    setMode("idle", "Clique pour parler");
  }

  // Une commande = une exécution. On ne relance jamais automatiquement.
  state.userWantsListen = false;
}

function describeStep(step) {
  if (!step || !step.type) return "(étape inconnue)";
  switch (step.type) {
    case "app": return `Ouvrir « ${step.target} »`;
    case "url": return `Aller sur ${step.target}`;
    case "type": return `Taper « ${(step.text || "").slice(0, 40)}${(step.text || "").length > 40 ? "…" : ""} »`;
    case "keys": return `Touches: ${step.keys}`;
    case "combo": return `Raccourci: ${step.combo}`;
    case "wait":
    case "delay":
    case "sleep": return `Attendre ${step.ms || 500} ms`;
    case "volumeUp": return `Monter le son ×${step.times || 2}`;
    case "volumeDown": return `Baisser le son ×${step.times || 2}`;
    case "mute": return "Couper le son";
    case "screenshot": return "Capture d'écran";
    case "lock": return "Verrouiller";
    case "playPause": return "Lecture/Pause";
    case "next": return "Piste suivante";
    case "prev": return "Piste précédente";
    default: return step.type + (step.target ? ` (${step.target})` : "");
  }
}

function handleVoiceResponse(data) {
  const transcript = data.transcript || "";
  const aType = data.action?.type;
  const isAnswer = aType === "answer" || aType === "say" || aType === "chat";
  const isAsk = aType === "ask" || aType === "question";
  const isSequence = aType === "sequence" || aType === "multi" || aType === "chain";

  if ((isAnswer || isAsk) && data.say) {
    setTranscript(`Toi: ${transcript}\nVoiceCTRL: ${data.say}`);
  } else if (isSequence && data.action?.steps) {
    const stepsLabels = data.action.steps
      .map((s, i) => `${i + 1}. ${describeStep(s)}`)
      .join("\n");
    setTranscript(`${transcript}\n\nÉtapes:\n${stepsLabels}`);
  } else {
    setTranscript(transcript || "(rien compris)");
  }

  if (data.ok) {
    showError(null);
    let hint = "Prêt";
    if (isAnswer) hint = "Réponse";
    else if (isAsk) hint = "J'attends ta précision…";
    else if (isSequence) hint = `Séquence (${data.action.steps?.length || 0} étapes) ✓`;
    setMode("idle", hint);
    if (data.say) speak(data.say);
    pushHistory({
      ok: true,
      kind: aType || "ok",
      transcript: isAnswer || isAsk
        ? `${transcript} → « ${data.say.slice(0, 80)}${data.say.length > 80 ? "…" : ""} »`
        : transcript,
      action: data.action,
    });
    refreshMemoryStatus();
  } else {
    setMode("idle", "Clique pour parler");
    let msg = data.error || data.say || "Aucune action déduite";
    // Cas spécial: quota Gemini dépassé (429)
    if (/Gemini 429|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
      msg = "Limite gratuite Gemini atteinte (20 requêtes/min). Patiente une minute, ou passe à un plan payant sur ai.google.dev.";
    } else if (/Gemini 4\d\d|API key/i.test(msg)) {
      msg = "Erreur Gemini: " + msg.slice(0, 200);
    }
    showError(msg);
    if (data.say) speak(data.say);
    pushHistory({
      ok: false,
      kind: data.action?.type === "noop" ? "noop" : "err",
      transcript,
      error: msg,
      action: data.action,
    });
  }
}

/* ========================================================== *
 *   Web Speech API (mode rapide alternatif)
 * ========================================================== */

function ensureWebSpeech() {
  if (state.webSpeech) return state.webSpeech;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return null;
  const rec = new SR();
  rec.lang = settings.lang || "fr-FR";
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  rec.onstart = () => {
    setMode("recording", "Parle maintenant…");
    setTranscript("");
    showError(null);
  };
  rec.onerror = (e) => {
    console.warn("STT error:", e.error);
    let msg;
    switch (e.error) {
      case "no-speech":
        msg = "Rien entendu — parle plus fort.";
        break;
      case "not-allowed":
      case "service-not-allowed":
        msg = "Permission micro refusée.";
        break;
      case "audio-capture":
        msg = "Aucun micro détecté.";
        break;
      case "network":
        msg =
          "Service Google Speech inaccessible. Bascule en mode \"Audio Gemini\" dans les paramètres (recommandé).";
        break;
      default:
        msg = "Erreur micro: " + e.error;
    }
    showError(msg);
    state.userWantsListen = false;
    setMode("idle", "Clique pour parler");
  };
  rec.onend = () => {
    if (state.userWantsListen) {
      try {
        rec.start();
      } catch {
        state.userWantsListen = false;
        setMode("idle", "Clique pour parler");
      }
    } else {
      setMode("idle", "Clique pour parler");
    }
  };
  rec.onresult = async (e) => {
    let interim = "";
    let final = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) final += r[0].transcript;
      else interim += r[0].transcript;
    }
    if (interim) setTranscript(interim);
    if (final) {
      setTranscript(final);
      const t = final.trim();
      setMode("processing", "Analyse en cours…");
      const data = await api("POST", "/api/voice", {
        transcript: t,
        mode: "auto",
        execute: true,
      });
      handleVoiceResponse(Object.assign({ transcript: t }, data));
      // Une commande = une exécution. On coupe systématiquement.
      state.userWantsListen = false;
      try { rec.stop(); } catch {}
    }
  };
  state.webSpeech = rec;
  return rec;
}

async function startWebSpeech() {
  const rec = ensureWebSpeech();
  if (!rec) {
    showError("Web Speech non supporté. Bascule en mode Audio Gemini.");
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
  } catch {
    showError("Permission micro refusée.");
    return;
  }
  state.userWantsListen = true;
  rec.lang = settings.lang || "fr-FR";
  try { rec.start(); } catch {}
}
function stopWebSpeech() {
  state.userWantsListen = false;
  if (state.webSpeech) {
    try { state.webSpeech.stop(); } catch {}
  }
}

/* ========================================================== *
 *   Mic button & shortcuts
 * ========================================================== */

async function micToggle() {
  if (state.mode === "processing") return;
  // En mode mains-libres, un clic sur le micro coupe l'écoute continue.
  if (state.handsFreeActive) {
    await stopHandsFree();
    return;
  }
  if (state.mode === "recording") {
    state.userWantsListen = false;
    if (settings.recoMode === "audio") finishAudioRecording();
    else stopWebSpeech();
    return;
  }
  state.userWantsListen = true;
  if (settings.recoMode === "audio") await startAudioRecording();
  else await startWebSpeech();
}

function micCancel() {
  if (state.mode !== "recording") return;
  state.userWantsListen = false;
  if (settings.recoMode === "audio") finishAudioRecording({ cancel: true });
  else stopWebSpeech();
  showError(null);
  setMode("idle", "Clique pour parler");
  setTranscript("");
}

/* ========================================================== *
 *   Server status
 * ========================================================== */

async function refreshHealth() {
  try {
    const h = await api("GET", "/api/health");
    state.health = h;
    const pill = $("#serverStatus");
    pill.classList.remove("offline", "warn");
    if (h.aiEnabled) {
      pill.querySelector(".label").textContent = "Serveur connecté";
    } else {
      pill.classList.add("warn");
      pill.querySelector(".label").textContent = "IA désactivée";
    }
    const aiInfo = $("#aiInfo");
    if (aiInfo) {
      aiInfo.textContent = h.aiEnabled
        ? `Provider: ${h.provider || "—"} · Modèle: ${h.model || "—"}`
        : "Aucune clé d'API configurée. Définis GEMINI_API_KEY dans .env.";
    }
    const appsInfo = $("#appsInfo");
    if (appsInfo) {
      if (h.apps?.ready) {
        const date = h.apps.scannedAt ? new Date(h.apps.scannedAt).toLocaleTimeString() : "";
        appsInfo.textContent = `${h.apps.count} apps scannées${date ? " (à " + date + ")" : ""}.`;
      } else {
        appsInfo.textContent = "Scan en cours…";
      }
    }
  } catch {
    const pill = $("#serverStatus");
    pill.classList.add("offline");
    pill.querySelector(".label").textContent = "Serveur déconnecté";
  }
}

/* ----- Splash de scan des apps ----- */
async function runScanSplash() {
  const splash = $("#appScanSplash");
  const fill = $("#splashBarFill");
  const meta = $("#splashMeta");
  const step = $("#splashStep");
  if (!splash) return;
  splash.hidden = false;

  let progress = 0;
  const tick = setInterval(() => {
    progress = Math.min(progress + 4 + Math.random() * 6, 90);
    fill.style.width = progress + "%";
  }, 180);

  // Polling de /api/apps jusqu'à readiness, max 15s
  const deadline = Date.now() + 15000;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const data = await api("GET", "/api/apps");
      if (data.ready) {
        last = data;
        break;
      }
      meta.textContent = "Recherche en cours…";
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }

  clearInterval(tick);
  fill.style.width = "100%";
  if (last) {
    step.textContent = "Apps détectées sur ton PC";
    meta.textContent = `${last.count} application${last.count > 1 ? "s" : ""} prête${last.count > 1 ? "s" : ""} à être lancée${last.count > 1 ? "s" : ""}`;
  } else {
    step.textContent = "Scan terminé";
    meta.textContent = "(impossible de joindre le serveur)";
  }

  await new Promise((r) => setTimeout(r, 600));
  splash.classList.add("fading-out");
  setTimeout(() => { splash.hidden = true; splash.classList.remove("fading-out"); }, 380);
}

async function rescanApps() {
  const appsInfo = $("#appsInfo");
  if (appsInfo) appsInfo.textContent = "Re-scan en cours…";
  try {
    const r = await api("POST", "/api/apps/scan");
    if (appsInfo) appsInfo.textContent = `${r.count} apps re-scannées.`;
    refreshHealth();
  } catch (e) {
    if (appsInfo) appsInfo.textContent = "Erreur: " + (e.message || e);
  }
}

/* ========================================================== *
 *   Settings modal & commands editor
 * ========================================================== */

function openModal() {
  const m = $("#settingsModal");
  m.classList.add("is-open");
  m.setAttribute("aria-hidden", "false");
  refreshHealth();
}
function closeModal() {
  const m = $("#settingsModal");
  m.classList.remove("is-open");
  m.setAttribute("aria-hidden", "true");
}

function bindModal() {
  $("#settingsBtn").addEventListener("click", openModal);

  // Délégation: ferme dès qu'un élément avec data-close (ou un de ses parents)
  // est cliqué dans la modale.
  $("#settingsModal").addEventListener("click", (e) => {
    const closer = e.target.closest("[data-close]");
    if (closer && $("#settingsModal").contains(closer)) {
      e.preventDefault();
      closeModal();
    }
  });

  // Échap ferme aussi.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#settingsModal").classList.contains("is-open")) {
      closeModal();
    }
  });

  // Initial values
  $("#recoMode").value = settings.recoMode;
  $("#langSel").value = settings.lang;
  $("#vadCk").checked = settings.vad;
  $("#continuousCk").checked = settings.continuous;

  $("#recoMode").addEventListener("change", (e) => {
    settings.recoMode = e.target.value;
    saveSettings();
  });
  $("#langSel").addEventListener("change", (e) => {
    settings.lang = e.target.value;
    saveSettings();
    if (state.webSpeech) state.webSpeech.lang = settings.lang;
  });
  $("#vadCk").addEventListener("change", (e) => {
    settings.vad = e.target.checked;
    saveSettings();
  });

  $("#continuousCk").addEventListener("change", (e) => {
    settings.continuous = e.target.checked;
    saveSettings();
  });

  // ----- Wake word (mot d'activation mains-libres) -----
  bindWakeSettings();
  bindDiscordSettings();

  // ---- Section TTS (voix) ----
  populateVoicePicker();
  if ("onvoiceschanged" in speechSynthesis) {
    speechSynthesis.onvoiceschanged = () => {
      _voicesCache = speechSynthesis.getVoices();
      populateVoicePicker();
    };
  }

  const engineSel = $("#ttsEngineSel");
  if (engineSel) {
    engineSel.value = settings.ttsEngine || "browser";
    engineSel.addEventListener("change", (e) => {
      settings.ttsEngine = e.target.value;
      saveSettings();
      updateTtsEngineUI();
    });
  }
  updateTtsEngineUI();

  const rateEl = $("#ttsRate");
  const rateOut = $("#ttsRateOut");
  const pitchEl = $("#ttsPitch");
  const pitchOut = $("#ttsPitchOut");
  if (rateEl) {
    rateEl.value = settings.ttsRate;
    rateOut.textContent = Number(settings.ttsRate).toFixed(2);
    rateEl.addEventListener("input", (e) => {
      settings.ttsRate = parseFloat(e.target.value);
      rateOut.textContent = settings.ttsRate.toFixed(2);
      saveSettings();
    });
  }
  if (pitchEl) {
    pitchEl.value = settings.ttsPitch;
    pitchOut.textContent = Number(settings.ttsPitch).toFixed(2);
    pitchEl.addEventListener("input", (e) => {
      settings.ttsPitch = parseFloat(e.target.value);
      pitchOut.textContent = settings.ttsPitch.toFixed(2);
      saveSettings();
    });
  }

  const testBtn = $("#ttsTestBtn");
  if (testBtn) {
    testBtn.addEventListener("click", () => {
      const v = pickBestVoice(_voicesCache, settings.lang, settings.ttsVoice);
      const name = v ? v.name : "voix par défaut";
      speak(`Salut ! Je suis VoiceCTRL avec la voix ${name}. Comment je sonne ?`);
    });
  }

  const sel = $("#ttsVoiceSel");
  if (sel) {
    sel.addEventListener("change", (e) => {
      settings.ttsVoice = e.target.value;
      saveSettings();
    });
  }
}

async function updateTtsEngineUI() {
  const status = $("#ttsEngineStatus");
  const voiceRow = $("#ttsVoiceRow");
  const hint = $("#ttsHint");
  if (settings.ttsEngine === "piper") {
    if (voiceRow) voiceRow.style.display = "none";
    if (hint) hint.style.display = "none";
    if (status) {
      status.textContent = "Vérification de Piper côté serveur…";
      try {
        const h = await api("GET", "/api/health");
        const p = h.piper || {};
        if (p.enabled) {
          status.innerHTML = `Piper actif. Modèle: <code>${(p.model || "").split(/[\\/]/).pop()}</code>`;
          status.style.color = "";
        } else {
          status.innerHTML = `Piper non installé. Voir <code>SETUP.md</code> (binaire: ${p.binExists ? "OK" : "absent"}, modèle: ${p.modelExists ? "OK" : "absent"}).`;
          status.style.color = "#f87171";
        }
      } catch {
        status.textContent = "Impossible de joindre /api/health.";
      }
    }
  } else {
    if (voiceRow) voiceRow.style.display = "";
    if (hint) hint.style.display = "";
    if (status) status.textContent = "";
  }
}

function populateVoicePicker() {
  const sel = $("#ttsVoiceSel");
  if (!sel) return;
  const voices = speechSynthesis.getVoices();
  if (!voices || voices.length === 0) return;
  _voicesCache = voices;

  // Tri: meilleures voix d'abord (neurales > microsoft > google > autres)
  const lang = settings.lang || "fr-FR";
  const sorted = voices
    .map((v) => ({ v, score: voiceScore(v, lang) }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.v);

  sel.innerHTML = "";
  // Option auto (laisse l'app choisir la meilleure voix)
  const autoOpt = document.createElement("option");
  autoOpt.value = "";
  autoOpt.textContent = "✨ Auto (meilleure voix neurale dispo)";
  sel.appendChild(autoOpt);

  // Groupe "Voix neurales" en haut
  const neuralGroup = document.createElement("optgroup");
  neuralGroup.label = "Voix neurales (réalistes)";
  const otherGroup = document.createElement("optgroup");
  otherGroup.label = "Autres voix";
  for (const v of sorted) {
    const isNeural = /natural|neural|online|premium|enhanced|wavenet/i.test(
      v.name + " " + v.voiceURI
    );
    const opt = document.createElement("option");
    opt.value = v.voiceURI;
    opt.textContent = `${v.name} — ${v.lang}`;
    (isNeural ? neuralGroup : otherGroup).appendChild(opt);
  }
  if (neuralGroup.children.length) sel.appendChild(neuralGroup);
  sel.appendChild(otherGroup);

  sel.value = settings.ttsVoice || "";
}

async function loadCommands() {
  state.commands = await api("GET", "/api/commands");
  renderCommands();
}

function renderCommands() {
  const list = $("#commandsList");
  list.innerHTML = "";
  const tpl = $("#cmdTemplate");
  for (const cmd of state.commands) {
    const node = tpl.content.firstElementChild.cloneNode(true);
    $(".cmd-name", node).value = cmd.name || "";
    $(".cmd-id", node).value = cmd.id || "";
    $(".cmd-triggers", node).value = (cmd.triggers || []).join("\n");
    $(".cmd-action", node).value = JSON.stringify(cmd.action || {}, null, 2);
    $(".cmd-aliases", node).value = cmd.aliases
      ? JSON.stringify(cmd.aliases, null, 2)
      : "";
    $(".cmd-del", node).addEventListener("click", () => node.remove());
    list.appendChild(node);
  }
}

function readCommandsFromUI() {
  const cards = $$(".cmd", $("#commandsList"));
  const out = [];
  for (const card of cards) {
    const id = $(".cmd-id", card).value.trim();
    const name = $(".cmd-name", card).value.trim();
    const triggers = $(".cmd-triggers", card)
      .value.split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    let action = {};
    let aliases;
    try {
      action = JSON.parse($(".cmd-action", card).value || "{}");
    } catch (e) {
      throw new Error(`Action JSON invalide pour "${name || id}"`);
    }
    const aliasRaw = $(".cmd-aliases", card).value.trim();
    if (aliasRaw) {
      try { aliases = JSON.parse(aliasRaw); }
      catch (e) { throw new Error(`Alias JSON invalide pour "${name || id}"`); }
    }
    if (!id || !name || triggers.length === 0) continue;
    const cmd = { id, name, triggers, action };
    if (aliases) cmd.aliases = aliases;
    out.push(cmd);
  }
  return out;
}

function bindCommands() {
  $("#addCmdBtn").addEventListener("click", () => {
    state.commands.push({
      id: "ma-cmd-" + Math.random().toString(36).slice(2, 7),
      name: "Nouvelle commande",
      triggers: ["nouvelle phrase {arg}"],
      action: { type: "noop" },
    });
    renderCommands();
  });
  $("#resetCmdBtn").addEventListener("click", async () => {
    if (!confirm("Réinitialiser aux commandes par défaut ?")) return;
    const data = await api("POST", "/api/commands/reset");
    state.commands = data.commands || [];
    renderCommands();
  });
  $("#saveCmdBtn").addEventListener("click", async () => {
    try {
      const list = readCommandsFromUI();
      const data = await api("POST", "/api/commands", list);
      if (data.ok) {
        state.commands = list;
        renderCommands();
        alert(`Sauvegardé (${data.count} commandes)`);
      } else {
        alert("Erreur: " + (data.error || "inconnue"));
      }
    } catch (e) {
      alert(e.message);
    }
  });
}

/* ========================================================== *
 *   Examples chips
 * ========================================================== */

function bindChips() {
  $$(".chip").forEach((chip) => {
    chip.addEventListener("click", async () => {
      const t = chip.dataset.cmd || chip.textContent.trim();
      setTranscript(t);
      setMode("processing", "Analyse en cours…");
      showError(null);
      const data = await api("POST", "/api/voice", {
        transcript: t,
        mode: "auto",
        execute: true,
      });
      handleVoiceResponse(Object.assign({ transcript: t }, data));
    });
  });
}

/* ========================================================== *
 *   Bind everything
 * ========================================================== */

function bindMic() {
  $("#micBtn").addEventListener("click", micToggle);
}

/* ========================================================== *
 *   Hands-free toggle
 * ========================================================== */

function updateHandsFreeBtn() {
  const btn = $("#handsFreeBtn");
  const stateEl = btn.querySelector(".hf-state");
  if (state.handsFreeActive) {
    btn.classList.add("active");
    btn.setAttribute("aria-pressed", "true");
    stateEl.textContent = "j'écoute";
  } else {
    btn.classList.remove("active");
    btn.setAttribute("aria-pressed", "false");
    stateEl.textContent = "éteint";
  }
}

async function startHandsFree() {
  // S'assure qu'on a la permission micro avant d'enclencher la boucle
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
  } catch (err) {
    showError("Permission micro refusée.");
    return;
  }

  const manager = new HandsFreeManager({
    wakeWord: "", // pas de filtre: chaque phrase = une commande
    lang: settings.lang || "fr-FR",
    onStatusChange: (status) => {
      if (!state.handsFreeActive) return;
      const mic = $("#micBtn");
      mic.classList.remove("recording", "processing", "handsfree-idle");
      switch (status) {
        case "command":
          mic.classList.add("recording");
          setMode("recording", "J'écoute…");
          break;
        case "thinking":
          mic.classList.add("processing");
          setMode("processing", "Je réfléchis…");
          break;
        case "speaking":
          mic.classList.add("handsfree-idle");
          setMode("idle", "Je parle…");
          break;
        default:
          mic.classList.add("handsfree-idle");
          setMode("idle", "En attente…");
          break;
      }
    },
    onCommand: (data) => {
      handleVoiceResponse(
        Object.assign({}, data, {
          transcript: data.commandAfterWake || data.transcript || "",
        })
      );
    },
    onError: (err) => {
      console.warn("HandsFree error:", err);
      showError("Erreur écoute continue: " + (err?.message || err));
    },
    onSessionEnd: () => {
      state.handsFree = null;
      state.handsFreeActive = false;
      updateHandsFreeBtn();
      const mic = $("#micBtn");
      mic.classList.remove("recording", "processing", "handsfree-idle");
      setMode("idle", "Clique pour parler");
    },
  });
  state.handsFree = manager;
  state.handsFreeActive = true;
  setMode("idle", "Démarrage…");
  showError(null);
  setTranscript("");
  updateHandsFreeBtn();
  manager.start();
}

async function stopHandsFree() {
  if (state.handsFree) {
    await state.handsFree.stop();
    state.handsFree = null;
  }
  state.handsFreeActive = false;
  updateHandsFreeBtn();
  setMode("idle", "Clique pour parler");
}

function bindHandsFree() {
  $("#handsFreeBtn").addEventListener("click", () => {
    if (state.handsFreeActive) stopHandsFree();
    else startHandsFree();
  });
  updateHandsFreeBtn();
}
function bindHistory() {
  $("#clearHistoryBtn").addEventListener("click", () => {
    state.history = [];
    renderHistory();
  });
  const reset = $("#resetMemoryBtn");
  if (reset) {
    reset.addEventListener("click", async () => {
      try {
        await api("POST", "/api/memory/reset");
        updateMemoryStatus(0);
        showError(null);
      } catch (e) {
        console.warn(e);
      }
    });
  }
  refreshMemoryStatus();
}

function updateMemoryStatus(n) {
  const el = $("#memoryStatus");
  if (!el) return;
  const turns = Math.floor((n || 0) / 2); // 1 paire user+assistant = 1 tour
  el.textContent = `Mémoire: ${turns} tour${turns > 1 ? "s" : ""}`;
}

async function refreshMemoryStatus() {
  try {
    const data = await api("GET", "/api/memory");
    updateMemoryStatus((data.history || []).length);
  } catch {}
}
function bindKeys() {
  document.addEventListener("keydown", (e) => {
    if (["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
    if ($("#settingsModal").classList.contains("is-open")) return;
    // En écoute continue, les raccourcis micro sont désactivés
    if (state.handsFreeActive) {
      if (e.code === "Escape") {
        e.preventDefault();
        stopHandsFree();
      }
      return;
    }
    if (e.code === "Space" && !e.repeat && !state.spaceHeld) {
      e.preventDefault();
      state.spaceHeld = true;
      if (state.mode === "idle") {
        state.userWantsListen = true;
        if (settings.recoMode === "audio") startAudioRecording();
        else startWebSpeech();
      }
    } else if (e.code === "Escape") {
      e.preventDefault();
      micCancel();
    }
  });
  document.addEventListener("keyup", (e) => {
    if (state.handsFreeActive) return;
    if (e.code === "Space") {
      state.spaceHeld = false;
      if (state.mode === "recording") {
        state.userWantsListen = false;
        if (settings.recoMode === "audio") finishAudioRecording();
        else stopWebSpeech();
      }
    }
  });
}

/* ========================================================== *
 *   Wake word (mot d'activation mains-libres)
 *   La détection tourne dans la fenêtre cachée Electron
 *   (public/detector.js). Ici on fait juste l'UI de config et la
 *   sync vers /api/settings (lu par le détecteur toutes les 8s).
 * ========================================================== */

async function loadServerSettings() {
  try {
    const r = await fetch("/api/settings");
    if (!r.ok) return;
    const s = await r.json();
    state.serverSettings = s;
    // On aligne notre settings local avec ceux du serveur (côté UI)
    if (typeof s.wakeWord === "string") settings.wakeWord = s.wakeWord;
    if (typeof s.wakeWordEnabled === "boolean") settings.wakeEnabled = s.wakeWordEnabled;
    if (typeof s.wakeVadThreshold === "number") settings.wakeVadThreshold = s.wakeVadThreshold;
    if (s.discordKeys && typeof s.discordKeys === "object") {
      settings.discordKeys = { ...settings.discordKeys, ...s.discordKeys };
    }
    saveSettings();
    refreshWakeUI();
    refreshDiscordUI();
    updateWakeHint();
  } catch (e) {
    console.warn("loadServerSettings failed", e);
  }
}

let _settingsSaveTimer = null;
function saveServerSettings(patch) {
  // Debounce: regroupe les frappes successives
  clearTimeout(_settingsSaveTimer);
  _settingsSaveTimer = setTimeout(async () => {
    try {
      const r = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (r.ok) {
        state.serverSettings = await r.json();
        updateWakeHint();
      }
    } catch (e) {
      console.warn("saveServerSettings failed", e);
    }
  }, 350);
}

function refreshWakeUI() {
  const enCk = $("#wakeEnabledCk");
  const wInp = $("#wakeWordInput");
  const vInp = $("#wakeVadInput");
  const vOut = $("#wakeVadOut");
  if (enCk) enCk.checked = !!settings.wakeEnabled;
  if (wInp) wInp.value = settings.wakeWord || "";
  if (vInp) vInp.value = settings.wakeVadThreshold || 0.025;
  if (vOut) vOut.textContent = Number(settings.wakeVadThreshold || 0.025).toFixed(3);
}

function refreshDiscordUI() {
  const keys = settings.discordKeys || {};
  const dInp = $("#discordDisconnectKey");
  const sInp = $("#discordShareKey");
  const vInp = $("#discordVideoKey");
  if (dInp) dInp.value = keys.disconnect || "";
  if (sInp) sInp.value = keys.share || "";
  if (vInp) vInp.value = keys.video || "";
}

function updateWakeHint() {
  const hint = $("#wakeHint");
  const status = $("#wakeStatus");
  const inElectron = !!(window.electronAPI && window.electronAPI.isElectron);
  const word = (settings.wakeWord || "").trim();
  let line = "";
  if (settings.wakeEnabled && word) {
    line = inElectron
      ? `🎙️ Activation mains-libres : dis « ${word} » suivi de ta commande`
      : `🎙️ Mot-clé configuré : « ${word} » (l'écoute permanente est active uniquement dans l'app de bureau)`;
  } else if (!settings.wakeEnabled) {
    line = "Activation mains-libres désactivée";
  } else {
    line = "Aucun mot-clé défini";
  }
  if (hint) hint.textContent = line;
  if (status) status.textContent = line;
}

function bindWakeSettings() {
  const enCk = $("#wakeEnabledCk");
  if (enCk) {
    enCk.addEventListener("change", (e) => {
      settings.wakeEnabled = e.target.checked;
      saveSettings();
      saveServerSettings({ wakeWordEnabled: settings.wakeEnabled });
      updateWakeHint();
    });
  }
  const wInp = $("#wakeWordInput");
  if (wInp) {
    wInp.addEventListener("input", (e) => {
      settings.wakeWord = e.target.value.trim();
      saveSettings();
      saveServerSettings({ wakeWord: settings.wakeWord });
      updateWakeHint();
    });
  }
  const vInp = $("#wakeVadInput");
  const vOut = $("#wakeVadOut");
  if (vInp) {
    vInp.addEventListener("input", (e) => {
      const v = parseFloat(e.target.value);
      settings.wakeVadThreshold = v;
      if (vOut) vOut.textContent = v.toFixed(3);
      saveSettings();
      saveServerSettings({ wakeVadThreshold: v });
    });
  }
}

function bindDiscordSettings() {
  const map = [
    ["#discordDisconnectKey", "disconnect"],
    ["#discordShareKey", "share"],
    ["#discordVideoKey", "video"],
  ];
  for (const [sel, key] of map) {
    const el = $(sel);
    if (!el) continue;
    el.addEventListener("input", (e) => {
      settings.discordKeys[key] = e.target.value.trim();
      saveSettings();
      saveServerSettings({ discordKeys: { [key]: settings.discordKeys[key] } });
    });
  }
}

async function init() {
  setMode("idle", "Clique pour parler");
  setTranscript("");
  bindMic();
  bindHandsFree();
  bindHistory();
  bindKeys();
  bindChips();
  bindModal();
  bindCommands();
  // Précharge les voix TTS pour qu'elles soient prêtes au premier "speak"
  getVoicesAsync().then(() => populateVoicePicker());
  // Splash de scan des apps (en parallèle des autres init)
  runScanSplash();
  // Bouton re-scan
  const rescanBtn = $("#rescanAppsBtn");
  if (rescanBtn) rescanBtn.addEventListener("click", rescanApps);
  await loadCommands();
  await loadServerSettings();
  await refreshHealth();
  setInterval(refreshHealth, 15000);
  updateWakeHint();
}

document.addEventListener("DOMContentLoaded", init);
