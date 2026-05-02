# VoiceCTRL — Contrôle ton PC à la voix

Une app web (Node.js + interface dans le navigateur) qui transforme ta voix en actions Windows :
ouvrir des applis, taper du texte, appuyer sur des combinaisons clavier, contrôler le volume,
verrouiller le PC, faire une recherche Google, etc.

Tu peux utiliser :
- **Mode local** (par défaut, sans clé API) : matching de phrases avec plein de synonymes/variations.
- **Mode IA** (optionnel) : envoie le transcript à **Google Gemini** (ou OpenAI en repli), qui renvoie une action structurée. Permet de comprendre n'importe quelle façon de dire la chose.

## Fonctionnalités

- Reconnaissance vocale dans le navigateur (Web Speech API, Chrome/Edge).
- Synthèse vocale pour la confirmation ("J'ouvre Chrome").
- Mot d'activation optionnel (ex: "ordi", "jarvis").
- Écoute continue (mains libres).
- Éditeur de commandes : tu ajoutes tes propres phrases et actions.
- Journal d'activité en temps réel.
- Mode "dry-run" pour tester une commande sans l'exécuter.

## Actions supportées

| Type           | Description                                    | Exemple JSON |
|----------------|------------------------------------------------|--------------|
| `app`          | Ouvre une application ou un raccourci         | `{ "type": "app", "target": "chrome" }` |
| `url`          | Ouvre une URL dans le navigateur par défaut   | `{ "type": "url", "target": "https://youtube.com" }` |
| `type`         | Tape du texte dans la fenêtre active          | `{ "type": "type", "text": "Bonjour" }` |
| `keys`         | Touches au format SendKeys (`^c`, `{ENTER}`)  | `{ "type": "keys", "keys": "^s" }` |
| `combo`        | Combinaison naturelle (`ctrl+c`, `win+d`)     | `{ "type": "combo", "combo": "alt+F4" }` |
| `shell`        | Commande shell `cmd /c …`                     | `{ "type": "shell", "command": "echo hi" }` |
| `volumeUp/Down`| Volume + / -                                  | `{ "type": "volumeUp", "times": 4 }` |
| `mute`         | Couper / remettre le son                      | `{ "type": "mute" }` |
| `playPause` `next` `prev` | Médias                             | `{ "type": "playPause" }` |
| `lock`         | Verrouille la session                         | `{ "type": "lock" }` |
| `screenshot`   | Touche Print Screen                           | `{ "type": "screenshot" }` |
| `shutdown` `reboot` `cancelShutdown` | Avec délai en secondes  | `{ "type": "shutdown", "seconds": 60 }` |

## Installation

### A) En tant qu'utilisateur — installeur Windows

Télécharge la dernière version : **[VoiceCTRL-Setup-x.y.z.exe](https://github.com/siwaxxx/voicectrl/releases/latest)**
puis double-clique. L'installeur (style wizard moderne) propose la langue, le
dossier d'installation, crée les raccourcis Bureau / menu Démarrer, ajoute la
règle pare-feu locale et le démarrage avec Windows. Mises à jour automatiques.

### B) En tant que développeur — depuis les sources

Pré-requis : **Node.js 18+** et **Windows 10/11**.

```bash
npm install
```

Pour rebuilder l'installeur localement :

```bash
npm run build              # génère dist/VoiceCTRL-Setup-x.y.z.exe
```

Pour publier en ligne (GitHub Releases + auto-update), voir [`SHARE.md`](./SHARE.md).

(optionnel) Pour activer le mode IA :

```bash
cp .env.example .env
# puis édite .env et mets ta clé:
#   GEMINI_API_KEY=...   (récupère-la sur https://aistudio.google.com/apikey)
#   GEMINI_MODEL=gemini-2.5-flash
# OU bien (alternative)
#   OPENAI_API_KEY=sk-...
```

## Démarrage

```bash
npm start
```

Puis ouvre [http://127.0.0.1:5174](http://127.0.0.1:5174) dans **Chrome** ou **Edge** (l'API de reconnaissance vocale n'est pas dispo dans Firefox).

À la première ouverture, le navigateur va demander l'autorisation du micro.

## Utilisation

1. Clique sur le bouton micro (ou appuie sur **Espace**).
2. Parle : *"Ouvre Chrome"*, *"Recherche Cursor sur Google"*, *"Monte le son"*, *"Tape bonjour les amis"*…
3. Le résultat s'affiche, l'action s'exécute, et l'assistant te confirme à voix haute.

### Exemples de phrases reconnues en mode local

- **Ouvrir** : *ouvre chrome*, *lance vs code*, *démarre spotify*, *ouvre youtube*
- **Recherche** : *recherche chats sur google*, *youtube musique relaxante*
- **Texte** : *tape bonjour comment ça va*
- **Clavier** : *appuie sur ctrl+c*, *raccourci alt+F4*
- **Médias** : *pause*, *chanson suivante*, *monte le son*, *coupe le son*
- **Système** : *verrouille mon pc*, *capture d'écran*, *affiche le bureau*

### Mot d'activation

Active une écoute continue puis configure un mot (ex: `ordi`). Seules les phrases contenant ce mot
seront prises en compte : *"ordi, ouvre chrome"*, *"ordi tape bonjour"*.

## Personnalisation des commandes

Dans la section **Mes commandes** :

- `triggers` : une phrase par ligne. Utilise `{nom}` pour capturer un argument variable.
- `action` : JSON décrivant l'action à exécuter. Tu peux utiliser `{nom}` dedans.
- `aliases` (optionnel) : mappe les valeurs reçues vers une autre. Ex: `{"target": {"navigateur": "chrome"}}`.

Exemple — ouvrir directement un projet :

```json
{
  "id": "open-projet",
  "name": "Ouvrir mon projet",
  "triggers": ["ouvre mon projet", "ouvre voicectrl"],
  "action": { "type": "shell", "command": "code F:\\VoiceCTRL" }
}
```

Les commandes sont sauvegardées dans `data/commands.json`. Tu peux cliquer sur **Réinitialiser**
pour revenir au jeu par défaut.

## API HTTP (en local)

| Route                    | Description |
|--------------------------|-------------|
| `GET /api/health`        | État + IA activée ou non |
| `GET /api/commands`      | Liste des commandes |
| `POST /api/commands`     | Sauvegarde la liste (JSON) |
| `POST /api/commands/reset` | Restaure les valeurs par défaut |
| `POST /api/voice`        | Body: `{ transcript, mode, execute }` |
| `POST /api/execute`      | Body: `{ action }` (exécution directe) |
| `GET /api/logs`          | 200 derniers événements |

Exemple :

```bash
curl -X POST http://127.0.0.1:5174/api/voice \
  -H "Content-Type: application/json" \
  -d "{\"transcript\":\"ouvre la calculatrice\",\"mode\":\"local\"}"
```

## Sécurité

- Le serveur écoute par défaut sur `127.0.0.1` (uniquement ta machine).
- Les actions sont exécutées avec **les droits de l'utilisateur courant**.
- Évite d'exposer le port à l'extérieur sans authentification — quelqu'un pourrait alors contrôler ton PC.
- L'action `shell` permet d'exécuter n'importe quelle commande : sois prudent dans tes propres règles.

## Limitations

- La reconnaissance vocale du navigateur dépend de Google : il faut être en ligne.
- Sous Firefox/Safari, l'API STT n'est pas dispo, utilise Chrome ou Edge.
- Sur macOS/Linux, les actions Windows-spécifiques (SendKeys, volume virtuel) ne fonctionneront pas
  telles quelles : adapte `src/actions.js`.

## Licence

MIT.
