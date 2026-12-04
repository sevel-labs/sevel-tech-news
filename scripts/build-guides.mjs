#!/usr/bin/env node
// Construit les guides PDF (docs/guides/*.pdf) depuis docs/guides/src/*.html avec Chrome sans interface.
// Polices, emblème et texture papier sont intégrés en data: URI : le PDF ne dépend d'aucun fichier.
// Usage : npm run guides   (CHROME=/chemin/vers/chrome pour un autre navigateur)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const src = join(root, 'docs/guides/src');
const out = join(root, 'docs/guides');

const ASSETS = {
  '/assets/fonts/bricolage.woff2': ['node_modules/@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2', 'font/woff2'],
  '/assets/fonts/inter.woff2': ['node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2', 'font/woff2'],
  '/assets/fonts/plex-mono-400.woff2': ['node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2', 'font/woff2'],
  '/assets/fonts/plex-mono-500.woff2': ['node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2', 'font/woff2'],
  '/assets/emblem.svg': ['assets/brand/emblem.svg', 'image/svg+xml'],
  '/assets/paper.webp': ['assets/paper.webp', 'image/webp'],
};

const dataUri = (path) => {
  const [file, type] = ASSETS[path];
  return `data:${type};base64,${readFileSync(join(root, file)).toString('base64')}`;
};
const inline = (text) => text.replace(/\/assets\/[\w./-]+/g, (p) => (ASSETS[p] ? dataUri(p) : p));

const css = inline(readFileSync(join(src, 'guide.css'), 'utf8'));
const chrome = process.env.CHROME ?? 'google-chrome';
const tmp = mkdtempSync(join(tmpdir(), 'guides-'));
try {
  for (const name of readdirSync(src).filter((f) => f.endsWith('.html'))) {
    const html = inline(readFileSync(join(src, name), 'utf8')).replace('<link rel="stylesheet" href="guide.css">', `<style>${css}</style>`);
    const page = join(tmp, name);
    writeFileSync(page, html);
    const pdf = join(out, name.replace(/\.html$/, '.pdf'));
    execFileSync(chrome, ['--headless', '--disable-gpu', '--no-sandbox', '--no-pdf-header-footer', `--user-data-dir=${join(tmp, 'profile')}`, `--print-to-pdf=${pdf}`, `file://${page}`], {
      stdio: 'ignore',
    });
    console.log(`docs/guides/${name.replace(/\.html$/, '.pdf')}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
