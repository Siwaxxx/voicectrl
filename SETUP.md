# Setup Piper (TTS local) & Whisper (STT local)

Voix neurale offline + transcription offline, **gratuit, sans clé API**.

```
f:\VoiceCTRL\
├─ bin\
│  ├─ piper\
│  │   ├─ piper.exe                     ← binaire Piper
│  │   ├─ espeak-ng-data\               ← dossier livré avec Piper
│  │   ├─ <DLLs livrées avec Piper>
│  │   ├─ fr_FR-siwis-medium.onnx       ← modèle de voix
│  │   └─ fr_FR-siwis-medium.onnx.json  ← config voix (livré avec le modèle)
│  └─ whisper\
│      ├─ whisper-cli.exe               ← binaire whisper.cpp
│      ├─ <DLLs livrées avec whisper.cpp>
│      └─ ggml-base.bin                 ← modèle Whisper
```

---

## 1. Piper (TTS — synthèse vocale)

### Téléchargement du binaire

1. Va sur https://github.com/rhasspy/piper/releases/latest
2. Télécharge **`piper_windows_amd64.zip`**
3. Décompresse-le **dans `f:\VoiceCTRL\bin\piper\`**
   (tu dois avoir `bin\piper\piper.exe` et le dossier `espeak-ng-data\` au même niveau)

### Téléchargement d'une voix française

1. Va sur https://huggingface.co/rhasspy/piper-voices/tree/main/fr/fr_FR
2. Choisis une voix (recommandé : **`siwis/medium`** — voix féminine claire)
3. Télécharge les **deux** fichiers :
   - `fr_FR-siwis-medium.onnx`
   - `fr_FR-siwis-medium.onnx.json`
4. Pose-les dans `f:\VoiceCTRL\bin\piper\`

### Voix françaises disponibles

| Voix              | Genre   | Qualité     | Taille  |
|-------------------|---------|-------------|---------|
| `siwis-medium`    | F       | Très bonne  | ~63 MB  |
| `siwis-low`       | F       | Correcte    | ~25 MB  |
| `tom-medium`      | M       | Bonne       | ~63 MB  |
| `upmc-medium`     | M       | Bonne       | ~63 MB  |
| `mls_1840-low`    | F       | Correcte    | ~25 MB  |

### Activer Piper dans `.env`

```env
TTS_PROVIDER=piper
PIPER_BIN_PATH=./bin/piper/piper.exe
PIPER_VOICE_MODEL=./bin/piper/fr_FR-siwis-medium.onnx
# Optionnel:
# PIPER_LENGTH_SCALE=1.0    # < 1 = parle plus vite
# PIPER_NOISE_SCALE=0.667
# PIPER_NOISE_W=0.8
```

Puis dans l'UI : Paramètres → **Voix de l'assistant** → Moteur = "Piper local".

### Test manuel (optionnel)

```powershell
echo "Bonjour, je suis Piper" | bin\piper\piper.exe --model bin\piper\fr_FR-siwis-medium.onnx --output_file test.wav
```

Si `test.wav` est créé et lisible → Piper fonctionne.

---

## 2. Whisper (STT — transcription vocale)

### Téléchargement du binaire whisper.cpp

1. Va sur https://github.com/ggerganov/whisper.cpp/releases/latest
2. Télécharge **`whisper-bin-x64.zip`** (ou la build CUDA si tu as une carte NVIDIA récente)
3. Décompresse **dans `f:\VoiceCTRL\bin\whisper\`**
   - L'exécutable s'appelle généralement `whisper-cli.exe` (ou `main.exe` selon la build)

### Téléchargement d'un modèle

1. Va sur https://huggingface.co/ggerganov/whisper.cpp/tree/main
2. Télécharge **`ggml-base.bin`** (~140 MB, bon compromis)
3. Pose-le dans `f:\VoiceCTRL\bin\whisper\`

### Modèles Whisper disponibles

| Modèle                 | Taille   | Qualité FR    | Vitesse        |
|------------------------|----------|---------------|----------------|
| `ggml-tiny.bin`        | ~75 MB   | Moyenne       | Très rapide    |
| `ggml-base.bin`        | ~140 MB  | Bonne         | Rapide ⭐      |
| `ggml-small.bin`       | ~470 MB  | Très bonne    | Modérée        |
| `ggml-medium.bin`      | ~1.5 GB  | Excellente    | Lente sur CPU  |
| `ggml-large-v3.bin`    | ~3 GB    | Top           | GPU recommandé |

Pour le français, je recommande **`ggml-base.bin`** ou **`ggml-small.bin`**.

### Activer Whisper dans `.env`

```env
STT_PROVIDER=whisper
WHISPER_BIN_PATH=./bin/whisper/whisper-cli.exe
WHISPER_MODEL_PATH=./bin/whisper/ggml-base.bin
WHISPER_LANGUAGE=fr
WHISPER_THREADS=4
```

Si l'exécutable s'appelle `main.exe` au lieu de `whisper-cli.exe` :

```env
WHISPER_BIN_PATH=./bin/whisper/main.exe
```

### Test manuel (optionnel)

```powershell
bin\whisper\whisper-cli.exe -m bin\whisper\ggml-base.bin -f mon_audio.wav -l fr --no-timestamps
```

---

## 3. Vérification

Redémarre le serveur :

```powershell
npm start
```

Tu devrais voir dans la console :

```
  TTS Piper:    OK (.../piper.exe)
  STT Whisper:  OK (.../whisper-cli.exe)
  STT actif:    whisper (local)
```

Côté navigateur, ouvre les paramètres → la section **Voix de l'assistant** doit indiquer
"Piper actif. Modèle: fr_FR-siwis-medium.onnx".

L'endpoint de santé renvoie aussi le détail :

```
GET http://127.0.0.1:5174/api/health
```

---

## 4. Mode mixte recommandé

Tu peux activer **Whisper seul** (transcription locale gratuite, IA Mistral pour
l'interprétation) et garder le TTS navigateur, ou inversement. Les deux sont indépendants.

| Setup                          | STT      | Interprétation | TTS      | Coût API     |
|--------------------------------|----------|----------------|----------|--------------|
| **Tout cloud (par défaut)**    | Mistral  | Mistral        | Browser  | Mistral      |
| **STT local + IA cloud**       | Whisper  | Mistral        | Browser  | Mistral (texte seulement) |
| **STT local + TTS local**      | Whisper  | Mistral        | Piper    | Mistral (texte seulement) |
| **Tout local**                 | Whisper  | (besoin LLM local — non implémenté) | Piper    | 0          |

Le mode "tout local" complet nécessiterait un LLM local (llama.cpp, Ollama…) — pas implémenté
ici. La meilleure recette est **STT local + Mistral + TTS local** : tu réduis fortement la
consommation API (la transcription Voxtral coûte plus cher que les complétions texte) et
tu gagnes en latence.

---

## 5. Dépannage

**`Piper introuvable`** → vérifie que `bin/piper/piper.exe` existe (chemin sensible à la casse
et aux antislashes).

**`Modèle Piper introuvable`** → le `.onnx` ET le `.onnx.json` doivent être présents tous les deux.

**Whisper renvoie un texte vide** → augmente la durée d'enregistrement (au moins 1 seconde).
Le VAD coupe parfois trop tôt.

**Whisper est lent** → essaie `ggml-tiny.bin`, ou augmente `WHISPER_THREADS` (jusqu'au nombre de
cœurs physiques de ton CPU).

**Erreur DLL au lancement de `piper.exe` / `whisper-cli.exe`** → tu as oublié de copier les DLLs
livrées dans le zip. Tout le contenu du zip doit être à côté de l'exe.
