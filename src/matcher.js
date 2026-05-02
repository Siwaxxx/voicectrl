"use strict";

/**
 * Normalise un texte: minuscules, suppression accents, ponctuation, espaces multiples.
 */
function normalize(text) {
  if (!text) return "";
  return String(text)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s+\-_.{}/:]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Convertit un trigger ("ouvre {target}") en RegExp avec capture nommée.
 * Les placeholders {nom} capturent une suite non-vide de caractères.
 * - Le DERNIER placeholder est greedy (capture jusqu'à la fin).
 * - Les placeholders intermédiaires sont lazy (capture jusqu'au prochain littéral).
 */
function triggerToRegex(trigger) {
  const norm = normalize(trigger);
  const params = [];
  const tokens = []; // [{type:'lit', s} | {type:'param', name}]
  let i = 0;
  let buf = "";
  while (i < norm.length) {
    if (norm[i] === "{") {
      const close = norm.indexOf("}", i);
      if (close === -1) {
        buf += "{";
        i++;
        continue;
      }
      if (buf) tokens.push({ type: "lit", s: buf });
      buf = "";
      const name = norm.slice(i + 1, close).trim();
      params.push(name);
      tokens.push({ type: "param", name });
      i = close + 1;
    } else {
      buf += norm[i];
      i++;
    }
  }
  if (buf) tokens.push({ type: "lit", s: buf });

  let pattern = "";
  let lastParamIdx = -1;
  tokens.forEach((t, idx) => {
    if (t.type === "param") lastParamIdx = idx;
  });
  tokens.forEach((t, idx) => {
    if (t.type === "lit") {
      pattern += t.s.replace(/[.*+?^${}()|[\]\\]/g, (c) => "\\" + c);
    } else {
      pattern += idx === lastParamIdx ? "(.+)" : "(.+?)";
    }
  });

  const re = new RegExp(`(?:^|\\s)${pattern}(?:\\s|$)`, "i");
  return { re, params };
}

/**
 * Substitue les placeholders {nom} dans une valeur (string ou objet).
 */
function substitute(value, args) {
  if (typeof value === "string") {
    return value.replace(/\{(\w+)\}/g, (_, k) =>
      args[k] != null ? String(args[k]) : ""
    );
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, args));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substitute(v, args);
    return out;
  }
  return value;
}

/**
 * Applique des alias d'arguments (ex: "google" -> "https://google.com").
 * aliases: { target: { "google chrome": "chrome", "le navigateur": "chrome" } }
 */
function applyAliases(args, aliases) {
  if (!aliases) return args;
  const out = { ...args };
  for (const [key, map] of Object.entries(aliases)) {
    if (out[key] != null && map && typeof map === "object") {
      const v = String(out[key]).trim().toLowerCase();
      if (map[v] != null) out[key] = map[v];
    }
  }
  return out;
}

/**
 * Cherche la meilleure commande qui matche le transcript.
 * Renvoie { command, args, action, trigger } ou null.
 */
function match(transcript, commands) {
  const norm = normalize(transcript);
  if (!norm) return null;

  let best = null;
  for (const cmd of commands || []) {
    const triggers = Array.isArray(cmd.triggers) ? cmd.triggers : [];
    for (const trig of triggers) {
      const { re, params } = triggerToRegex(trig);
      const m = norm.match(re);
      if (m) {
        const args = {};
        params.forEach((p, idx) => (args[p] = (m[idx + 1] || "").trim()));
        const aliased = applyAliases(args, cmd.aliases);
        const action = substitute(cmd.action, aliased);
        const score = trig.length + (params.length === 0 ? 50 : 0); // privilégie spécifique
        if (!best || score > best.score) {
          best = {
            score,
            command: cmd,
            trigger: trig,
            args: aliased,
            action,
          };
        }
      }
    }
  }
  return best;
}

module.exports = { match, normalize, triggerToRegex, substitute, applyAliases };
