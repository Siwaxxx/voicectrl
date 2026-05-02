# Publier VoiceCTRL en ligne

Ce guide explique comment **builder l'installateur** et le **partager** avec d'autres
personnes (lien direct, page de téléchargement, mises à jour automatiques).

---

## 1. Build local (sans publication)

C'est le mode le plus simple : on construit juste le `.exe` puis on l'envoie
manuellement (Discord, Drive, Dropbox, etc.).

```bash
npm install
npm run build
```

Le fichier sort dans `dist/VoiceCTRL-Setup-1.1.0.exe` (~100 Mo).

> Tu peux aussi tester sans build en faisant `npm run electron`.

---

## 2. Publier sur GitHub Releases (recommandé)

GitHub Releases = hébergement gratuit, illimité, avec un lien pérenne et
**les mises à jour automatiques** activées dans l'app (electron-updater).

### Pré-requis (une seule fois)

1. Crée un dépôt GitHub vide pour VoiceCTRL.
2. Édite `package.json` et remplace `your-github-user` par ton pseudo dans :
   - `homepage`
   - `repository.url`
   - `bugs.url`
   - `build.publish[0].owner`
3. Édite `docs/index.html` ligne `const REPO = "your-github-user/voicectrl"`.
4. Pousse le code :
   ```bash
   git init
   git add .
   git commit -m "VoiceCTRL 1.1.0"
   git branch -M main
   git remote add origin https://github.com/<toi>/voicectrl.git
   git push -u origin main
   ```
5. Installe [GitHub CLI](https://cli.github.com/) puis : `gh auth login`.

### Publier une nouvelle version (en 1 commande)

```powershell
.\release.ps1 -BumpPatch        # 1.1.0 → 1.1.1 + build + upload
.\release.ps1 -BumpMinor        # 1.1.0 → 1.2.0
.\release.ps1                   # version actuelle, juste re-publier
.\release.ps1 -DryRun           # build local uniquement, sans publication
```

Le script :
1. Bumpe la version dans `package.json`
2. Régénère les icônes & bannières (`npm run assets`)
3. Construit l'installeur NSIS
4. Crée le tag GitHub `vX.Y.Z`
5. Uploade `VoiceCTRL-Setup-X.Y.Z.exe`, `.exe.blockmap` et `latest.yml`

À la fin tu obtiens un lien direct comme :

```
https://github.com/<toi>/voicectrl/releases/download/v1.1.1/VoiceCTRL-Setup-1.1.1.exe
```

### Mises à jour automatiques

L'app embarque `electron-updater`. Au démarrage (et toutes les 4h) elle va
vérifier `latest.yml` sur GitHub. Quand une nouvelle version est dispo, elle
la télécharge en silence puis demande à l'utilisateur **« Redémarrer
maintenant ? »**. Aucun setup à refaire pour les utilisateurs : ça « juste
marche » tant que tu publies bien `latest.yml` à côté du `.exe` (ce que fait
le script).

---

## 3. Publication via GitHub Actions (zéro touche)

Le workflow `.github/workflows/release.yml` est déjà prêt. Pour déclencher
une release depuis n'importe quelle machine (sans builder localement) :

```bash
git tag v1.1.1
git push origin v1.1.1
```

GitHub va builder l'installateur sur un runner Windows et publier
automatiquement la release. Aucun secret à configurer (le `GITHUB_TOKEN` est
fourni par défaut).

---

## 4. Page de téléchargement publique (GitHub Pages)

Le dossier `docs/` contient une **landing page** déjà prête à héberger
gratuitement sur **GitHub Pages**.

### Activation (une seule fois)

1. Repo GitHub → **Settings** → **Pages**
2. Source : `Deploy from a branch`
3. Branch : `main`, dossier `/docs`
4. Sauvegarde

Au bout de quelques secondes ta page est accessible à :

```
https://<toi>.github.io/voicectrl/
```

Elle affiche automatiquement le bouton de téléchargement de la **dernière
release** (récupérée via l'API GitHub côté client). Tu n'as rien à mettre à
jour quand tu publies une nouvelle version : la page se met à jour toute
seule.

---

## 5. Distribution manuelle (sans GitHub)

Si tu préfères ne pas utiliser GitHub :

```bash
npm run build
```

Récupère `dist/VoiceCTRL-Setup-1.1.0.exe` et héberge-le où tu veux :
- Google Drive (clic droit → partager → toute personne ayant le lien)
- Dropbox / OneDrive (lien public)
- Ton propre serveur (`scp`, FTP, etc.)
- WeTransfer, Smash, etc.

Note : sans GitHub Releases, l'auto-update sera désactivé.

---

## 6. Signature de l'installateur (optionnel mais recommandé)

Sans signature, Windows SmartScreen affichera un avertissement « Éditeur
inconnu » la première fois. Pour le faire disparaître :

1. Achète un certificat Code Signing (env. 50–200 €/an : SSL.com, Certum,
   Sectigo, etc.) — Certum propose un certificat « open source developer »
   peu cher.
2. Ajoute-le à ta config :
   ```jsonc
   // package.json → build.win
   "certificateFile": "cert.pfx",
   "certificatePassword": "..."   // ou via env var CSC_KEY_PASSWORD
   ```
3. Rebuild → l'installateur est signé.

Réputation : Microsoft demande quelques centaines de téléchargements pour
faire confiance à un certificat « standard » (un EV cert est instantané).

---

## Résumé express

| Tu veux                              | Tu fais                                                       |
|--------------------------------------|----------------------------------------------------------------|
| Tester en local                      | `npm run electron`                                            |
| Build sans publier                   | `npm run build` puis envoyer `dist/VoiceCTRL-Setup-X.Y.Z.exe` |
| Publier sur GitHub Releases          | `.\release.ps1 -BumpPatch`                                    |
| Publier via tag (CI)                 | `git tag v1.1.1 && git push origin v1.1.1`                    |
| Page de téléchargement publique      | Activer GitHub Pages sur `/docs`                              |
| Auto-update silencieux pour les users | Activé par défaut (electron-updater + GitHub provider)        |
