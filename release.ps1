# ----------------------------------------------------------------------------
#  VoiceCTRL — script de release one-click
#
#  Usage :
#    .\release.ps1                # build + publication GitHub
#    .\release.ps1 -BumpPatch     # x.y.Z → x.y.(Z+1) puis publication
#    .\release.ps1 -BumpMinor     # x.Y.z → x.(Y+1).0
#    .\release.ps1 -BumpMajor     # X.y.z → (X+1).0.0
#    .\release.ps1 -DryRun        # build local sans publication
#
#  Pré-requis :
#    - npm
#    - GitHub CLI (https://cli.github.com/) authentifié : gh auth login
#    - package.json avec `repository.url` et `build.publish[0].owner/repo` corrects
# ----------------------------------------------------------------------------

[CmdletBinding()]
param(
    [switch]$BumpPatch,
    [switch]$BumpMinor,
    [switch]$BumpMajor,
    [switch]$DryRun,
    [string]$Notes = ""
)

$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Write-OK($msg)   { Write-Host "    $msg" -ForegroundColor Green }
function Write-Warn2($msg) { Write-Host "    $msg" -ForegroundColor Yellow }

# 1) Vérifs
Write-Step "Vérification des outils"
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw "npm est requis." }
if (-not $DryRun) {
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
        throw "GitHub CLI (gh) non trouvé. Installe-le depuis https://cli.github.com/ puis lance 'gh auth login'."
    }
}
Write-OK "OK"

# 2) Bump version éventuel
$pkg = Get-Content package.json -Raw | ConvertFrom-Json
$version = $pkg.version
if ($BumpPatch -or $BumpMinor -or $BumpMajor) {
    $bump = "patch"
    if ($BumpMinor) { $bump = "minor" }
    if ($BumpMajor) { $bump = "major" }
    Write-Step "Bump version ($bump) depuis $version"
    npm version $bump --no-git-tag-version | Out-Null
    $pkg = Get-Content package.json -Raw | ConvertFrom-Json
    $version = $pkg.version
    Write-OK "Nouvelle version : $version"
} else {
    Write-Step "Version actuelle : $version"
}

$tag = "v$version"

# 3) Build complet (assets + nsis)
Write-Step "Build de l'installateur"
npm run build
if ($LASTEXITCODE -ne 0) { throw "Build échoué." }
Write-OK "Installateur prêt"

$exe = Join-Path "dist" "VoiceCTRL-Setup-$version.exe"
if (-not (Test-Path $exe)) { throw "Installateur introuvable : $exe" }
$blockmap = "$exe.blockmap"
$latestYml = Join-Path "dist" "latest.yml"

# 4) Sortie
if ($DryRun) {
    Write-Step "Dry-run terminé. Fichiers générés :"
    Get-ChildItem dist | Where-Object { $_.Name -match "VoiceCTRL-Setup|latest\.yml" } | ForEach-Object {
        Write-Host ("    " + $_.FullName)
    }
    Write-Host "`nLance sans -DryRun pour publier sur GitHub.`n" -ForegroundColor Yellow
    exit 0
}

# 5) Publication GitHub Releases via gh CLI
Write-Step "Publication GitHub Releases ($tag)"

$repo = $null
if ($pkg.build.publish -and $pkg.build.publish[0].owner -and $pkg.build.publish[0].repo) {
    $repo = "$($pkg.build.publish[0].owner)/$($pkg.build.publish[0].repo)"
}
if (-not $repo -or $repo -like "*your-github-user*") {
    Write-Warn2 "Le dépôt GitHub n'est pas configuré dans package.json (build.publish)."
    $repo = Read-Host "Entre-le maintenant (format owner/repo, ex: paull/voicectrl)"
    if (-not $repo) { throw "Pas de dépôt → publication annulée." }
}

# Crée le tag et la release
$existing = gh release view $tag --repo $repo 2>$null
if ($LASTEXITCODE -eq 0) {
    Write-Warn2 "La release $tag existe déjà → upload des fichiers (overwrite)."
    $files = @($exe, $blockmap, $latestYml) | Where-Object { Test-Path $_ }
    gh release upload $tag $files --repo $repo --clobber
} else {
    if (-not $Notes) {
        $Notes = "VoiceCTRL $version`n`nNouvelle version. Voir CHANGELOG / commits pour les détails."
    }
    $files = @($exe, $blockmap, $latestYml) | Where-Object { Test-Path $_ }
    gh release create $tag $files --repo $repo --title "VoiceCTRL $version" --notes $Notes --latest
}

if ($LASTEXITCODE -ne 0) { throw "Publication GitHub échouée." }

Write-Step "Terminé"
Write-OK "Release publiée : https://github.com/$repo/releases/tag/$tag"
Write-OK "Lien direct du setup : https://github.com/$repo/releases/download/$tag/VoiceCTRL-Setup-$version.exe"
