"use strict";

/**
 * VoiceCTRL — génération des assets de l'installateur.
 *
 * À partir de 3 sources PNG dans `assets/` :
 *   - voicectrl-icon-1024.png   → build/icon.png + build/icon.ico (+ installer/uninstaller)
 *   - installer-sidebar.png     → build/installerSidebar.bmp + uninstallerSidebar.bmp (164×314)
 *   - installer-header.png      → build/installerHeader.bmp (150×57)
 *
 * Tous les BMP sont générés en 24 bits (format requis par NSIS modern UI 2).
 */

const path = require("path");
const fs = require("fs");
const Jimp = require("jimp");
const pngToIco = require("png-to-ico");

const ROOT = path.join(__dirname, "..", "..");
const ASSETS = path.join(ROOT, "assets");
const OUT = path.join(ROOT, "build");

const SRC_ICON = path.join(ASSETS, "voicectrl-icon-1024.png");
const SRC_SIDEBAR = path.join(ASSETS, "installer-sidebar.png");
const SRC_HEADER = path.join(ASSETS, "installer-header.png");

const ICON_SIZES = [16, 24, 32, 48, 64, 96, 128, 256];
const HEADER_BG = 0xf4f2ffff; // léger violet pour le bandeau
const SIDEBAR_BG = 0x0b0b10ff; // fond profond pour la barre latérale

function ensureOut() {
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
}

async function loadCheck(p) {
  if (!fs.existsSync(p)) {
    throw new Error(`Source manquante : ${p}`);
  }
  return Jimp.read(p);
}

/**
 * Crée un ICO multi-résolution à partir d'une image source carrée.
 * On rend chaque taille en mémoire (PNG buffer) puis on les empile dans un .ico.
 */
async function buildIco(srcImage, dest, sizes = ICON_SIZES) {
  const buffers = [];
  for (const size of sizes) {
    const img = srcImage.clone().resize(size, size, Jimp.RESIZE_BICUBIC);
    const buf = await img.getBufferAsync(Jimp.MIME_PNG);
    buffers.push(buf);
  }
  const ico = await pngToIco(buffers);
  fs.writeFileSync(dest, ico);
  console.log(`✓ ${path.relative(ROOT, dest)} (${sizes.join(", ")} px)`);
}

/**
 * Cover-fit (équivalent CSS `object-fit: cover`).
 * Recadre l'image source pour remplir intégralement le format cible.
 */
function coverFit(image, w, h) {
  const srcW = image.bitmap.width;
  const srcH = image.bitmap.height;
  const srcRatio = srcW / srcH;
  const dstRatio = w / h;
  let cropW;
  let cropH;
  if (srcRatio > dstRatio) {
    cropH = srcH;
    cropW = Math.round(srcH * dstRatio);
  } else {
    cropW = srcW;
    cropH = Math.round(srcW / dstRatio);
  }
  const x = Math.round((srcW - cropW) / 2);
  const y = Math.round((srcH - cropH) / 2);
  return image.clone().crop(x, y, cropW, cropH).resize(w, h, Jimp.RESIZE_BICUBIC);
}

async function buildBmp(srcPath, dest, w, h, bg) {
  const src = await loadCheck(srcPath);
  const fitted = coverFit(src, w, h);
  // Aplatir la transparence sur un fond opaque (BMP 24 bits ne gère pas l'alpha).
  const canvas = await new Jimp(w, h, bg);
  canvas.composite(fitted, 0, 0);
  // Jimp écrit en 24 bits par défaut pour les .bmp opaques.
  await canvas.writeAsync(dest);
  console.log(`✓ ${path.relative(ROOT, dest)} (${w}×${h})`);
}

(async function main() {
  ensureOut();

  const srcIcon = await loadCheck(SRC_ICON);

  // 1) Icône PNG haute résolution (utilisée par electron-builder + Linux/macOS si besoin)
  const icon512 = srcIcon.clone().resize(512, 512, Jimp.RESIZE_BICUBIC);
  await icon512.writeAsync(path.join(OUT, "icon.png"));
  console.log(`✓ ${path.relative(ROOT, path.join(OUT, "icon.png"))} (512×512)`);

  // 2) ICO Windows : icône principale + installateur + désinstallateur
  await buildIco(srcIcon, path.join(OUT, "icon.ico"));
  await buildIco(srcIcon, path.join(OUT, "installerIcon.ico"));
  await buildIco(srcIcon, path.join(OUT, "uninstallerIcon.ico"));

  // 3) BMP du wizard NSIS (Modern UI 2)
  await buildBmp(SRC_HEADER, path.join(OUT, "installerHeader.bmp"), 150, 57, HEADER_BG);
  await buildBmp(SRC_SIDEBAR, path.join(OUT, "installerSidebar.bmp"), 164, 314, SIDEBAR_BG);
  await buildBmp(SRC_SIDEBAR, path.join(OUT, "uninstallerSidebar.bmp"), 164, 314, SIDEBAR_BG);

  console.log("\nAssets installateur générés dans build/.");
})().catch((err) => {
  console.error("Erreur lors de la génération des assets :", err);
  process.exit(1);
});
