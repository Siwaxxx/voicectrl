"use strict";

/**
 * Piper TTS local (offline, gratuit).
 *
 * Architecture: on spawn le binaire Piper avec le texte sur stdin, on lit le
 * WAV brut sur stdout. Tout est en mémoire, pas de fichiers temporaires.
 *
 * Variables d'environnement:
 *   PIPER_BIN_PATH      (défaut: ./bin/piper/piper.exe)
 *   PIPER_VOICE_MODEL   (défaut: ./bin/piper/fr_FR-siwis-medium.onnx)
 *   PIPER_VOICE_CONFIG  (défaut: <model>.json à côté)
 *   PIPER_LENGTH_SCALE  (défaut: 1.0  — < 1.0 = plus rapide)
 *   PIPER_NOISE_SCALE   (défaut: 0.667)
 *   PIPER_NOISE_W       (défaut: 0.8)
 *
 * Modèles: https://huggingface.co/rhasspy/piper-voices/tree/main/fr/fr_FR
 *  - fr_FR-siwis-medium  : voix féminine, qualité studio (recommandé)
 *  - fr_FR-tom-medium    : voix masculine
 *  - fr_FR-upmc-medium   : voix masculine alternative
 */

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

function defaultBin() {
  return process.env.PIPER_BIN_PATH ||
    path.join(process.cwd(), "bin", "piper", process.platform === "win32" ? "piper.exe" : "piper");
}
function defaultModel() {
  return process.env.PIPER_VOICE_MODEL ||
    path.join(process.cwd(), "bin", "piper", "fr_FR-siwis-medium.onnx");
}

function isPiperConfigured() {
  const bin = defaultBin();
  const model = defaultModel();
  return fs.existsSync(bin) && fs.existsSync(model);
}

function piperStatus() {
  const bin = defaultBin();
  const model = defaultModel();
  const config = process.env.PIPER_VOICE_CONFIG || `${model}.json`;
  return {
    enabled: isPiperConfigured(),
    bin,
    binExists: fs.existsSync(bin),
    model,
    modelExists: fs.existsSync(model),
    config,
    configExists: fs.existsSync(config),
    sampleRate: readSampleRate(config) || null,
  };
}

function readSampleRate(configPath) {
  try {
    if (!fs.existsSync(configPath)) return null;
    const raw = fs.readFileSync(configPath, "utf8");
    const data = JSON.parse(raw);
    const sr = data?.audio?.sample_rate;
    if (Number.isFinite(sr) && sr > 0) return sr;
  } catch {}
  return null;
}

/**
 * Synthétise un texte en WAV (Buffer).
 */
function synthesize(text, opts = {}) {
  return new Promise((resolve, reject) => {
    if (!text || !String(text).trim()) {
      return reject(new Error("Texte vide"));
    }
    const bin = opts.bin || defaultBin();
    const model = opts.model || defaultModel();
    const config = opts.config || process.env.PIPER_VOICE_CONFIG || `${model}.json`;

    if (!fs.existsSync(bin)) {
      return reject(new Error(`Piper introuvable: ${bin}`));
    }
    if (!fs.existsSync(model)) {
      return reject(new Error(`Modèle Piper introuvable: ${model}`));
    }

    const args = [
      "--model", model,
      "--output_raw",            // sortie WAV sur stdout
    ];
    if (fs.existsSync(config)) args.push("--config", config);

    const lengthScale = opts.lengthScale ?? Number(process.env.PIPER_LENGTH_SCALE);
    const noiseScale = opts.noiseScale ?? Number(process.env.PIPER_NOISE_SCALE);
    const noiseW = opts.noiseW ?? Number(process.env.PIPER_NOISE_W);
    if (Number.isFinite(lengthScale)) args.push("--length_scale", String(lengthScale));
    if (Number.isFinite(noiseScale)) args.push("--noise_scale", String(noiseScale));
    if (Number.isFinite(noiseW)) args.push("--noise_w", String(noiseW));

    const proc = spawn(bin, args, { windowsHide: true });
    const chunks = [];
    let stderr = "";

    proc.stdout.on("data", (d) => chunks.push(d));
    proc.stderr.on("data", (d) => (stderr += d.toString()));

    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`Piper a quitté avec code ${code}: ${stderr.slice(0, 400)}`));
      }
      const raw = Buffer.concat(chunks);
      // Piper sort du PCM raw mono 16-bit. La fréquence dépend du modèle:
      // on la lit dans le .json (sample_rate). Fallback 22050.
      const sampleRate = readSampleRate(config) || 22050;
      const wav = wrapPcmAsWav(raw, sampleRate, 1, 16);
      resolve(wav);
    });

    proc.stdin.write(String(text));
    proc.stdin.end();
  });
}

function wrapPcmAsWav(pcm, sampleRate, channels, bitsPerSample) {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const dataSize = pcm.length;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);            // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcm]);
}

module.exports = {
  synthesize,
  isPiperConfigured,
  piperStatus,
};
