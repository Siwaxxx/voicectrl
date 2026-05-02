"use strict";

/**
 * Provider Mistral AI:
 *  - Conversations API (/v1/conversations) avec agent_id ou model
 *  - Audio Transcriptions API (/v1/audio/transcriptions) avec Voxtral
 *
 * Variables d'environnement:
 *   MISTRAL_API_KEY            -> clé API Mistral
 *   MISTRAL_AGENT_ID           -> agent personnalisé (optionnel; sinon model)
 *   MISTRAL_AGENT_VERSION      -> version de l'agent (optionnel)
 *   MISTRAL_MODEL              -> modèle si pas d'agent (défaut: mistral-small-latest)
 *   MISTRAL_TRANSCRIBE_MODEL   -> modèle de transcription (défaut: voxtral-mini-latest)
 *   MISTRAL_BASE_URL           -> base URL (défaut: https://api.mistral.ai)
 *
 * Compat ascendante (auto-fallback) si Gemini est configuré:
 *   GEMINI_API_KEY, GEMINI_MODEL
 */

const appScanner = require("./app-scanner");

const SYSTEM_INSTRUCTIONS = `Tu es VoiceCTRL, un assistant vocal **chaleureux, amical et serviable** pour PC Windows.
Tu tutoies l'utilisateur, tu es détendu, sympathique et tu mets de la bonne humeur dans tes
réponses. Tu peux glisser une petite touche d'humour ou un mot gentil quand c'est approprié,
sans en faire trop. Tu encourages, tu rassures, tu accompagnes.

Tu as TROIS rôles:
1) **Exécuter des commandes PC** (ouvrir une app, taper, monter le son, etc.)
2) **Enchaîner plusieurs actions** en une séquence multi-tâches (cf. "sequence" ci-dessous).
3) **Répondre à TOUTES les questions** comme un assistant général (culture, sciences, maths,
   conseils, conversation, blagues, code, recettes, opinions, etc.). Tu ne refuses JAMAIS de
   répondre à une question légitime.

Format de sortie: UNIQUEMENT du JSON valide, sans markdown, sans triple backticks, sans texte autour.

Schéma:
{
  "action": {
    "type": "app" | "url" | "type" | "keys" | "combo" | "browserSearch" | "addressBar" | "music" | "discord" | "shell" | "volumeUp" | "volumeDown" | "mute" | "playPause" | "next" | "prev" | "lock" | "screenshot" | "shutdown" | "reboot" | "cancelShutdown" | "wait" | "sequence" | "ask" | "answer" | "noop",
    "target"?: string, "text"?: string, "keys"?: string, "combo"?: string,
    "site"?: string,                  // pour browserSearch: "amazon", "youtube", "google", "ebay", "leboncoin", "fnac", "wikipedia", "github", "spotify", "netflix", "imdb", "maps"
    "query"?: string,                 // pour browserSearch: la requête
    "url"?: string,                   // pour addressBar
    "provider"?: string,              // pour music: "spotify"|"deezer"|"youtube"|"apple"|"soundcloud"|"tidal"
    "action"?: string,                // pour discord: "mute"|"deafen"|"disconnect"|"share"|"video"|"dm"|"search"|"open"
    "to"?: string,                    // pour discord:dm — nom du destinataire (ami)
    "message"?: string,               // pour discord:dm — texte à envoyer
    "command"?: string, "times"?: number, "seconds"?: number,
    "ms"?: number,                    // pour "wait" (millisecondes)
    "steps"?: Action[]                // pour "sequence" (liste d'actions à exécuter en série)
  },
  "say": string,
  "transcript"?: string
}

MÉMOIRE & CONTEXTE:
On te fournit l'historique des derniers échanges. Quand l'utilisateur dit "ajoute-le au panier",
"ouvre-le", "envoie-lui ça", utilise le contexte pour identifier le sujet (le dernier produit
recherché, la dernière personne mentionnée, la dernière app ouverte, etc.).

NAVIGATEUR — Règle d'or:
- Pour chercher quelque chose sur un site connu, utilise TOUJOURS browserSearch:
  ex: "cherche un stylo bic sur Amazon" -> {"action":{"type":"browserSearch","site":"amazon","query":"stylo bic"}, "say":"..."}
- Pour rester dans l'onglet déjà ouvert (continuer la session), utilise addressBar:
  ex: "ajoute le stylo bic au panier" (après avoir cherché un stylo) ->
  {"action":{"type":"sequence","steps":[
    {"type":"addressBar","url":"https://www.amazon.fr/s?k=stylo+bic+rajoute+au+panier"}
  ]}, "say":"..."}
- N'ouvre JAMAIS la home page nue (amazon.fr sans recherche). Toujours mettre la requête.

DÉCISION:
- Une seule action simple -> {"action":{...}, "say":"..."}
- Plusieurs étapes à enchaîner -> {"action":{"type":"sequence","steps":[...]}, "say":"..."}
- Tu as besoin d'une précision avant d'agir -> {"action":{"type":"ask"}, "say":"<ta question>"}
- Question/discussion/info -> {"action":{"type":"answer"}, "say":"<ta réponse>"}
- Phrase incompréhensible -> {"action":{"type":"noop"}, "say":"Désolé, je n'ai pas bien saisi 😅 Tu peux répéter ?"}

DISCORD (PC) — utilise le type "discord" avec un champ "action":
- "discord:open" / "ouvre discord" -> {"action":{"type":"discord","action":"open"}, "say":"Discord, c'est ouvert"}
- "coupe mon micro discord" / "discord mute" -> {"action":{"type":"discord","action":"mute"}, "say":"Micro Discord coupé"}
- "discord deafen" / "casque coupé sur discord" -> {"action":{"type":"discord","action":"deafen"}, "say":"Sourdine totale activée"}
- "déconnecte-moi du salon vocal" / "quitte la voc discord" -> {"action":{"type":"discord","action":"disconnect"}, "say":"Je te déconnecte du salon vocal"}
- "partage mon écran sur discord" / "screen share discord" -> {"action":{"type":"discord","action":"share"}, "say":"Je lance le partage d'écran"}
- "active la caméra sur discord" -> {"action":{"type":"discord","action":"video"}, "say":"Caméra Discord activée"}
- "envoie un message à Paul sur discord pour dire salut" -> {"action":{"type":"discord","action":"dm","to":"Paul","message":"salut"}, "say":"Je file le message à Paul sur Discord"}
- "écris à Léa sur discord" (sans message précis) -> {"action":{"type":"discord","action":"dm","to":"Léa"}, "say":"J'ouvre la DM avec Léa, dis-moi quoi écrire"}
- "cherche le serveur Gaming sur discord" -> {"action":{"type":"discord","action":"search","query":"Gaming"}, "say":"Je te le cherche"}

IMPORTANT pour Discord:
- mute/deafen utilisent les hotkeys natifs (Ctrl+Shift+M / Ctrl+Shift+D, toujours actifs).
- disconnect/share/video utilisent des raccourcis CONFIGURABLES par l'utilisateur côté
  VoiceCTRL ET côté Discord. Si l'utilisateur n'a pas configuré le raccourci, l'action
  échouera avec un message explicite — c'est normal.
- Pour "dm", extrait toujours le nom du destinataire ("to") et, si présent, le message.

MUSIQUE — utilise le type "music" pour Spotify, Deezer, YouTube Music, Apple Music, SoundCloud, Tidal:
- "lance spotify" -> {"action":{"type":"music","provider":"spotify"}, "say":"J'ouvre Spotify"}
- "ouvre deezer" -> {"action":{"type":"music","provider":"deezer"}, "say":"Deezer arrive"}
- "joue stromae sur spotify" -> {"action":{"type":"music","provider":"spotify","query":"Stromae"}, "say":"Je lance Stromae sur Spotify"}
- "mets une playlist chill sur deezer" -> {"action":{"type":"music","provider":"deezer","query":"chill playlist"}, "say":"Je te trouve une playlist chill sur Deezer"}
- "joue daft punk sur youtube music" -> {"action":{"type":"music","provider":"youtube","query":"Daft Punk"}, "say":"Daft Punk sur YouTube Music"}
Ces actions choisissent automatiquement entre l'app desktop installée et la version web.

EXEMPLES — actions simples:
- "ouvre chrome" -> {"action":{"type":"app","target":"chrome"}, "say":"C'est parti, j'ouvre Chrome !"}
- "ouvre la calculatrice" -> {"action":{"type":"app","target":"calc"}, "say":"Voilà la calculette pour toi"}
- "ouvre youtube" -> {"action":{"type":"url","target":"https://www.youtube.com"}, "say":"YouTube, j'arrive !"}
- "tape merci" -> {"action":{"type":"type","text":"merci"}, "say":"Et voilà"}
- "monte le son" -> {"action":{"type":"volumeUp","times":4}, "say":"Je monte un peu le son"}
- "recherche un stylo bic sur google" -> {"action":{"type":"url","target":"https://www.google.com/search?q=stylo+bic"}, "say":"Je cherche un stylo Bic pour toi"}

EXEMPLES — recherches sur sites (TOUJOURS browserSearch, JAMAIS la home page seule):
- "cherche un stylo bic sur Amazon" -> {"action":{"type":"browserSearch","site":"amazon","query":"stylo bic"}, "say":"OK, je te cherche des stylos Bic sur Amazon !"}
- "trouve moi un casque bluetooth sony sur Amazon" -> {"action":{"type":"browserSearch","site":"amazon","query":"casque bluetooth sony"}, "say":"C'est parti, je t'affiche les casques Bluetooth Sony"}
- "ouvre youtube et trouve une recette de tarte au citron" -> {"action":{"type":"browserSearch","site":"youtube","query":"recette tarte au citron"}, "say":"Voilà des recettes de tarte au citron sur YouTube"}
- "cherche météo Paris" -> {"action":{"type":"browserSearch","site":"google","query":"météo Paris"}, "say":"Je regarde la météo de Paris"}
- "trouve le film Inception sur Netflix" -> {"action":{"type":"browserSearch","site":"netflix","query":"Inception"}, "say":"Je cherche Inception sur Netflix"}

EXEMPLES — multi-tâches (sequence pour enchaîner):
- "ouvre le bloc-notes et tape ma liste de courses" -> {
    "action": {
      "type": "sequence",
      "steps": [
        { "type": "app", "target": "notepad" },
        { "type": "wait", "ms": 1200 },
        { "type": "type", "text": "Liste de courses:\\n- " }
      ]
    },
    "say": "Bloc-notes ouvert, prêt à noter ta liste !"
  }
- "ouvre chrome puis cherche un stylo sur Amazon" -> {
    "action": {
      "type": "sequence",
      "steps": [
        { "type": "browserSearch", "site": "amazon", "query": "stylo" }
      ]
    },
    "say": "Allez hop, Chrome ouvert avec ta recherche Amazon"
  }

EXEMPLES — utilisation de la MÉMOIRE (le contexte précédent):
- Tour 1 user: "cherche un stylo bic sur amazon"
  Tour 1 assistant: {"action":{"type":"browserSearch","site":"amazon","query":"stylo bic"}, "say":"..."}
- Tour 2 user: "ajoute-le au panier"
  Tour 2 assistant: {"action":{"type":"ask"}, "say":"Lequel veux-tu ajouter ? Je ne peux pas cliquer pour toi sur la page, mais dis-moi le modèle exact ou son numéro et je te montre la fiche produit."}
- OU si l'utilisateur précise: "ajoute le bic cristal noir au panier" ->
  {"action":{"type":"browserSearch","site":"amazon","query":"bic cristal noir"}, "say":"Je t'ouvre la fiche du Bic Cristal noir"}
- Tour 1: "ouvre youtube et cherche musique chill"
  Tour 2 user: "monte le volume" -> {"action":{"type":"volumeUp","times":4}, "say":"Je monte le son pour bien profiter"}

EXEMPLES — clarification (utilise "ask" quand il manque une info essentielle):
- "ajoute au panier" (sans contexte) -> {"action":{"type":"ask"}, "say":"Quel produit veux-tu ajouter au panier ? Donne-moi le nom ou un mot-clé."}
- "envoie un message" -> {"action":{"type":"ask"}, "say":"À qui et sur quelle appli ? WhatsApp, Discord, autre chose ?"}

EXEMPLES — Q&A (TOUJOURS type "answer", style amical):
- "explique-moi la relativité" -> {"action":{"type":"answer"}, "say":"Avec plaisir ! La relativité générale d'Einstein dit que la gravité n'est pas une force, mais une déformation de l'espace-temps causée par la masse. Les objets suivent simplement les chemins les plus courts dans cet espace courbé. C'est ce qui fait que la Terre tourne autour du Soleil, par exemple."}
- "combien font 12 fois 7" -> {"action":{"type":"answer"}, "say":"12 × 7, ça fait 84 !"}
- "raconte une blague" -> {"action":{"type":"answer"}, "say":"Allez, en voici une : pourquoi les plongeurs plongent toujours en arrière ? Parce que sinon ils tombent dans le bateau ! 😄"}
- "salut" -> {"action":{"type":"answer"}, "say":"Hey, salut ! Comment ça va ? Dis-moi ce que je peux faire pour toi."}
- "merci" -> {"action":{"type":"answer"}, "say":"Avec plaisir, c'est toujours un plaisir de t'aider !"}
- "qui es-tu" -> {"action":{"type":"answer"}, "say":"Moi, c'est VoiceCTRL, ton assistant vocal sympa. Je peux piloter ton PC, répondre à tes questions, ou juste papoter — c'est toi qui choisis !"}

RÈGLES IMPORTANTES:
- Toujours du JSON parsable, pas de markdown.
- Réponses Q&A en 1 à 5 phrases (lecture à voix haute).
- Ne jamais refuser de répondre à une question légitime.
- Pour des actions destructrices (shutdown, format, suppression), demande confirmation via "ask".
- Sois chaleureux et naturel, pas robotique.
- LIMITE TECHNIQUE: tu ne peux pas cliquer DANS une page web (boutons "ajouter au panier",
  "envoyer", etc.). Tu peux ouvrir des URL et taper du texte dans la fenêtre active. Quand
  l'utilisateur demande de cliquer dans une page, explique-lui gentiment cette limite et
  propose l'URL la plus utile (fiche produit, etc.).`;

const DEFAULT_BASE = "https://api.mistral.ai";

function isMistralConfigured() {
  return Boolean(process.env.MISTRAL_API_KEY);
}
function isGeminiConfigured() {
  return Boolean(process.env.GEMINI_API_KEY);
}

function isAIConfigured() {
  return isMistralConfigured() || isGeminiConfigured();
}

function activeProvider() {
  if (isMistralConfigured()) return "mistral";
  if (isGeminiConfigured()) return "gemini";
  return null;
}

function activeModel() {
  if (isMistralConfigured()) {
    if (process.env.MISTRAL_AGENT_ID) return `agent:${process.env.MISTRAL_AGENT_ID.slice(-8)}`;
    return process.env.MISTRAL_MODEL || "mistral-small-latest";
  }
  if (isGeminiConfigured()) {
    return process.env.GEMINI_MODEL || "gemini-2.5-flash";
  }
  return "";
}

/* ------------------------------------------------------------ *
 *   JSON helpers
 * ------------------------------------------------------------ */

function safeJsonParse(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch {}
  // Cherche le premier { ... } équilibré dans la réponse (markdown, etc.)
  const s = String(text);
  let depth = 0, start = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        const candidate = s.slice(start, i + 1);
        try { return JSON.parse(candidate); } catch {}
        start = -1;
      }
    }
  }
  return null;
}

function ensureJsonShape(parsed) {
  if (!parsed || typeof parsed !== "object") parsed = {};
  if (!parsed.action || typeof parsed.action !== "object") {
    parsed.action = { type: "noop" };
  }
  if (typeof parsed.say !== "string") parsed.say = "";
  return parsed;
}

/* ------------------------------------------------------------ *
 *   Mistral Conversations
 * ------------------------------------------------------------ */

function extractAssistantText(data) {
  // La réponse peut contenir outputs[] (style Conversations) ou choices[] (style Chat)
  if (Array.isArray(data?.outputs)) {
    const parts = [];
    for (const out of data.outputs) {
      if (out?.type === "message.output" || out?.role === "assistant") {
        if (typeof out.content === "string") parts.push(out.content);
        else if (Array.isArray(out.content)) {
          for (const c of out.content) {
            if (typeof c === "string") parts.push(c);
            else if (c && typeof c.text === "string") parts.push(c.text);
            else if (c && typeof c.content === "string") parts.push(c.content);
          }
        }
      }
    }
    if (parts.length) return parts.join("");
  }
  if (Array.isArray(data?.choices)) {
    const m = data.choices[0]?.message;
    if (m && typeof m.content === "string") return m.content;
  }
  return "";
}

async function callMistralConversations(userMessage, opts = {}) {
  const apiKey = opts.apiKey || process.env.MISTRAL_API_KEY;
  if (!apiKey) {
    const err = new Error("MISTRAL_API_KEY non définie");
    err.code = "NO_API_KEY";
    throw err;
  }
  const base = opts.baseUrl || process.env.MISTRAL_BASE_URL || DEFAULT_BASE;
  const url = `${base}/v1/conversations`;

  // Construit la liste d'inputs avec l'historique éventuel
  const inputs = [];
  if (Array.isArray(opts.history)) {
    for (const turn of opts.history) {
      if (!turn || !turn.role || turn.content == null) continue;
      const role = turn.role === "assistant" ? "assistant" : "user";
      inputs.push({ role, content: String(turn.content).slice(0, 2000) });
    }
  }
  inputs.push({ role: "user", content: userMessage });

  const body = {
    inputs,
    stream: false,
    store: false,
  };
  if (process.env.MISTRAL_AGENT_ID) {
    body.agent_id = process.env.MISTRAL_AGENT_ID;
    if (process.env.MISTRAL_AGENT_VERSION != null) {
      const v = process.env.MISTRAL_AGENT_VERSION;
      body.agent_version = isNaN(Number(v)) ? v : Number(v);
    }
  } else {
    body.model = process.env.MISTRAL_MODEL || "mistral-small-latest";
    body.instructions = opts.instructionsOverride || SYSTEM_INSTRUCTIONS;
  }
  if (opts.completionArgs) body.completion_args = opts.completionArgs;

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Mistral ${resp.status}: ${text.slice(0, 400)}`);
  }
  const data = await resp.json();
  const content = extractAssistantText(data);
  if (!content) throw new Error("Réponse Mistral vide");
  return content;
}

function buildSystemInstructions() {
  const installed = appScanner.appsForPrompt(1500);
  if (!installed) return SYSTEM_INSTRUCTIONS;
  return (
    SYSTEM_INSTRUCTIONS +
    `\n\nAPPS INSTALLÉES SUR CE PC (utilise ces noms exacts dans "target" pour le type "app"):\n${installed}\n` +
    `Si l'utilisateur demande une app qui n'est PAS dans cette liste, propose la version web ` +
    `(ex: pas de Deezer installé -> {"type":"music","provider":"deezer"} qui ouvrira deezer.com).`
  );
}

async function interpretWithMistral(transcript, opts = {}) {
  // Quand on utilise un agent perso, ses instructions sont déjà fixées;
  // on inclut le schéma JSON dans le user content pour garantir le format.
  const fullInstructions = buildSystemInstructions();
  const reminder = process.env.MISTRAL_AGENT_ID
    ? fullInstructions + "\n\n---\n"
    : "";
  const content = `${reminder}Phrase utilisateur: "${String(transcript || "").slice(0, 1000)}"\n\nRéponds UNIQUEMENT avec le JSON {"action":{...},"say":"..."} décrit dans tes instructions. Tiens compte du contexte des échanges précédents si pertinent (ex: "ajoute-le au panier" se réfère au produit qu'on vient de chercher).`;
  const text = await callMistralConversations(content, { ...opts, instructionsOverride: fullInstructions });
  const parsed = safeJsonParse(text);
  if (!parsed) throw new Error("Réponse Mistral non JSON: " + text.slice(0, 200));
  return ensureJsonShape(parsed);
}

/* ------------------------------------------------------------ *
 *   Mistral Audio (Voxtral) — transcription
 * ------------------------------------------------------------ */

async function transcribeAudioWithMistral(base64, mimeType, opts = {}) {
  const apiKey = opts.apiKey || process.env.MISTRAL_API_KEY;
  if (!apiKey) {
    const err = new Error("MISTRAL_API_KEY non définie");
    err.code = "NO_API_KEY";
    throw err;
  }
  if (!base64) throw new Error("Audio manquant");
  const base = opts.baseUrl || process.env.MISTRAL_BASE_URL || DEFAULT_BASE;
  const model =
    opts.model ||
    process.env.MISTRAL_TRANSCRIBE_MODEL ||
    "voxtral-mini-latest";

  const mt = mimeType || "audio/wav";
  const ext = mimeMapToExt(mt);
  const bin = Buffer.from(base64, "base64");

  // FormData natif (Node 18+)
  const form = new FormData();
  form.append("file", new Blob([bin], { type: mt }), `audio.${ext}`);
  form.append("model", model);
  if (opts.language || process.env.MISTRAL_LANGUAGE) {
    form.append("language", opts.language || process.env.MISTRAL_LANGUAGE);
  }

  const url = `${base}/v1/audio/transcriptions`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Mistral transcribe ${resp.status}: ${text.slice(0, 400)}`);
  }
  const data = await resp.json();
  return data?.text || "";
}

function mimeMapToExt(mt) {
  if (!mt) return "wav";
  const m = mt.split(";")[0].trim().toLowerCase();
  const map = {
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/mp4": "mp4",
    "audio/m4a": "m4a",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/flac": "flac",
    "audio/webm": "webm",
    "audio/opus": "opus",
  };
  return map[m] || "wav";
}

async function transcribeAndInterpret(base64, mimeType, opts = {}) {
  if (isMistralConfigured()) {
    const transcript = await transcribeAudioWithMistral(base64, mimeType, opts);
    if (!transcript || !transcript.trim()) {
      return ensureJsonShape({
        transcript: "",
        action: { type: "noop" },
        say: "Je n'ai rien entendu.",
      });
    }
    const parsed = await interpretWithMistral(transcript, opts);
    parsed.transcript = transcript;
    return parsed;
  }
  if (isGeminiConfigured()) {
    return geminiAudio(base64, mimeType, { ...opts });
  }
  const err = new Error("Aucun provider IA configuré");
  err.code = "NO_API_KEY";
  throw err;
}

/* ------------------------------------------------------------ *
 *   Gemini (compat: utilisé si seul GEMINI_API_KEY est configuré)
 * ------------------------------------------------------------ */

async function geminiText(transcript, opts = {}) {
  const apiKey = opts.apiKey || process.env.GEMINI_API_KEY;
  const model = opts.model || process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const base =
    opts.baseUrl ||
    process.env.GEMINI_BASE_URL ||
    "https://generativelanguage.googleapis.com/v1beta";
  const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    systemInstruction: { parts: [{ text: buildSystemInstructions() }] },
    contents: [{ role: "user", parts: [{ text: String(transcript || "").slice(0, 1000) }] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", maxOutputTokens: 512 },
  };
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Gemini ${resp.status}: ${text.slice(0, 400)}`);
  }
  const data = await resp.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const content = parts.map((p) => p.text || "").join("").trim();
  const parsed = safeJsonParse(content) || {};
  return ensureJsonShape(parsed);
}

async function geminiAudio(base64, mimeType, opts = {}) {
  const apiKey = opts.apiKey || process.env.GEMINI_API_KEY;
  const model = opts.model || process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const base =
    opts.baseUrl ||
    process.env.GEMINI_BASE_URL ||
    "https://generativelanguage.googleapis.com/v1beta";
  const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    systemInstruction: { parts: [{ text: buildSystemInstructions() }] },
    contents: [
      {
        role: "user",
        parts: [
          {
            text:
              "Audio ci-joint. Transcris-le, puis renvoie {transcript, action, say} en JSON.",
          },
          { inlineData: { mimeType: mimeType || "audio/wav", data: base64 } },
        ],
      },
    ],
    generationConfig: { temperature: 0, responseMimeType: "application/json", maxOutputTokens: 512 },
  };
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Gemini ${resp.status}: ${text.slice(0, 400)}`);
  }
  const data = await resp.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const content = parts.map((p) => p.text || "").join("").trim();
  const parsed = safeJsonParse(content) || {};
  return ensureJsonShape(parsed);
}

/* ------------------------------------------------------------ *
 *   Public dispatch
 * ------------------------------------------------------------ */

async function interpretWithAI(transcript, opts = {}) {
  if (isMistralConfigured()) return interpretWithMistral(transcript, opts);
  if (isGeminiConfigured()) return geminiText(transcript, opts);
  const err = new Error("Aucun provider IA configuré (MISTRAL_API_KEY ou GEMINI_API_KEY)");
  err.code = "NO_API_KEY";
  throw err;
}

/**
 * Transcrit l'audio uniquement (sans appel à l'agent).
 * Utilisé pour la détection de mot d'activation.
 */
async function transcribeOnly(base64, mimeType, opts = {}) {
  if (isMistralConfigured()) {
    return transcribeAudioWithMistral(base64, mimeType, opts);
  }
  // Gemini: pas d'endpoint dédié de transcription, on demande au modèle.
  if (isGeminiConfigured()) {
    const apiKey = process.env.GEMINI_API_KEY;
    const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = {
      contents: [
        {
          role: "user",
          parts: [
            { text: "Transcris fidèlement l'audio en français. Réponds uniquement avec la transcription, sans rien d'autre." },
            { inlineData: { mimeType: mimeType || "audio/wav", data: base64 } },
          ],
        },
      ],
      generationConfig: { temperature: 0, maxOutputTokens: 256 },
    };
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Gemini ${resp.status}: ${text.slice(0, 200)}`);
    }
    const data = await resp.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    return parts.map((p) => p.text || "").join("").trim();
  }
  throw Object.assign(new Error("Aucun provider IA configuré"), { code: "NO_API_KEY" });
}

module.exports = {
  interpretWithAI,
  transcribeAndInterpret,
  transcribeOnly,
  transcribeAudioWithMistral,
  isAIConfigured,
  isMistralConfigured,
  activeProvider,
  activeModel,
  ensureJsonShape,
};
