#!/usr/bin/env node
// Deterministically generates all Farmslot Monolith F brand assets across
// Desktop, Mobile Companion, Command Center UI, Docs, and GitHub README.
// Requires `rsvg-convert` (librsvg) and `magick` (ImageMagick) on PATH.

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  adaptiveForegroundSvg,
  appIconSvg,
  faviconSvg,
  monoMarkSvg,
  playFeatureGraphicSvg,
  readmeBannerSvg,
  socialCardSvg,
  trayIconSvg,
  wordmarkSvg,
} from './brand/templates.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function writeText(relativePath, content) {
  const fullPath = join(REPO, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
  return fullPath;
}

function renderPng(svgPath, relativeOutPath, width, height = width) {
  const outPath = join(REPO, relativeOutPath);
  mkdirSync(dirname(outPath), { recursive: true });
  execFileSync('rsvg-convert', ['-w', String(width), '-h', String(height), svgPath, '-o', outPath]);
  return outPath;
}

function renderIco(svgPath, relativeOutPath, scratchDir) {
  const png16 = join(scratchDir, 'fav-16.png');
  const png32 = join(scratchDir, 'fav-32.png');
  const png48 = join(scratchDir, 'fav-48.png');
  execFileSync('rsvg-convert', ['-w', '16', '-h', '16', svgPath, '-o', png16]);
  execFileSync('rsvg-convert', ['-w', '32', '-h', '32', svgPath, '-o', png32]);
  execFileSync('rsvg-convert', ['-w', '48', '-h', '48', svgPath, '-o', png48]);
  const outPath = join(REPO, relativeOutPath);
  mkdirSync(dirname(outPath), { recursive: true });
  execFileSync('magick', [png16, png32, png48, outPath]);
}

function generateCanonicalBrandAssets() {
  writeText('assets/brand/farmslot-mark.svg', appIconSvg('production', { rounded: true }));
  writeText('assets/brand/farmslot-mark-mono.svg', monoMarkSvg());
  writeText('assets/brand/farmslot-wordmark-dark.svg', wordmarkSvg('dark'));
  writeText('assets/brand/farmslot-wordmark-light.svg', wordmarkSvg('light'));
  writeText('assets/brand/farmslot-readme-banner-dark.svg', readmeBannerSvg('dark'));
  writeText('assets/brand/farmslot-readme-banner-light.svg', readmeBannerSvg('light'));
}

function generateDesktopAssets(scratchDir) {
  const prodSvg = writeText('apps/command-center-desktop/build/icon.svg', appIconSvg('production'));
  const devSvg = writeText(
    'apps/command-center-desktop/build/icon-dev.svg',
    appIconSvg('development'),
  );
  renderPng(prodSvg, 'apps/command-center-desktop/build/icon.png', 1024);
  renderPng(devSvg, 'apps/command-center-desktop/build/icon-dev.png', 1024);

  const trayProdSvg = join(scratchDir, 'tray-prod.svg');
  const trayDevSvg = join(scratchDir, 'tray-dev.svg');
  writeFileSync(trayProdSvg, trayIconSvg('production'), 'utf8');
  writeFileSync(trayDevSvg, trayIconSvg('development'), 'utf8');
  // 36x36 (@2x retina for 18pt macOS menu bar)
  renderPng(trayProdSvg, 'apps/command-center-desktop/build/tray-icon.png', 36);
  renderPng(trayDevSvg, 'apps/command-center-desktop/build/tray-icon-dev.png', 36);
}

function generateCompanionAssets(scratchDir) {
  for (const variant of ['production', 'preview', 'development']) {
    const iconSvg = join(scratchDir, `companion-${variant}.svg`);
    writeFileSync(iconSvg, appIconSvg(variant), 'utf8');
    renderPng(iconSvg, `apps/companion/assets/icon-${variant}.png`, 1024);

    const fgSvg = join(scratchDir, `companion-adaptive-${variant}.svg`);
    writeFileSync(fgSvg, adaptiveForegroundSvg(variant), 'utf8');
    renderPng(fgSvg, `apps/companion/assets/adaptive-icon-${variant}.png`, 1024);
  }

  copyFileSync(
    join(REPO, 'apps/companion/assets/icon-production.png'),
    join(REPO, 'apps/companion/assets/icon.png'),
  );

  const prodSvg = join(scratchDir, 'companion-production.svg');
  renderPng(prodSvg, 'apps/companion/fastlane/play-metadata/en-US/images/icon.png', 512);

  const featureSvg = join(scratchDir, 'play-feature-graphic.svg');
  writeFileSync(featureSvg, playFeatureGraphicSvg(), 'utf8');
  renderPng(
    featureSvg,
    'apps/companion/fastlane/play-metadata/en-US/images/featureGraphic.png',
    1024,
    500,
  );
}

function generateCommandCenterAssets(scratchDir) {
  const favSvg = writeText('apps/command-center/ui/public/favicon.svg', faviconSvg());
  writeText(
    'apps/command-center/ui/public/brand-mark.svg',
    appIconSvg('production', { rounded: true }),
  );
  renderIco(favSvg, 'apps/command-center/ui/public/favicon.ico', scratchDir);

  const prodSvg = join(scratchDir, 'cc-apple-touch.svg');
  writeFileSync(prodSvg, appIconSvg('production'), 'utf8');
  renderPng(prodSvg, 'apps/command-center/ui/public/apple-touch-icon.png', 180);
}

function generateDocsAssets() {
  writeText('apps/docs/static/img/farmslot-logo.svg', appIconSvg('production', { rounded: true }));
  writeText('apps/docs/static/img/favicon.svg', faviconSvg());
  const ogSvg = writeText('apps/docs/static/img/farmslot-social-card.svg', socialCardSvg());
  renderPng(ogSvg, 'apps/docs/static/img/farmslot-social-card.png', 1200, 630);
}

function main() {
  const scratchDir = mkdtempSync(join(tmpdir(), 'farmslot-brand-'));
  try {
    generateCanonicalBrandAssets();
    generateDesktopAssets(scratchDir);
    generateCompanionAssets(scratchDir);
    generateCommandCenterAssets(scratchDir);
    generateDocsAssets();
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
  console.log('Generated Farmslot Monolith F brand assets across all workspaces.');
}

main();
