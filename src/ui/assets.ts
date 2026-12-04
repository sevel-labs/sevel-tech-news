import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../config.js';

/**
 * Fichiers statiques de l'interface : liste fermée (aucun chemin venant de la requête n'est
 * résolu sur le disque). Polices auto-hébergées depuis les paquets @fontsource (licence OFL).
 */
const FILES: Record<string, [string, string]> = {
  '/assets/app.css': ['assets/app.css', 'text/css; charset=utf-8'],
  '/assets/app.js': ['assets/app.js', 'text/javascript; charset=utf-8'],
  '/assets/emblem.svg': ['assets/brand/emblem.svg', 'image/svg+xml'],
  '/assets/paper.webp': ['assets/paper.webp', 'image/webp'],
  '/assets/fonts/bricolage.woff2': ['node_modules/@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2', 'font/woff2'],
  '/assets/fonts/inter.woff2': ['node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2', 'font/woff2'],
  '/assets/fonts/plex-mono-400.woff2': ['node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2', 'font/woff2'],
  '/assets/fonts/plex-mono-500.woff2': ['node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2', 'font/woff2'],
};

/** Relu à chaque requête : quelques Ko, et les modifications de style se voient sans redémarrer. */
export function getAsset(path: string): { body: Buffer; type: string } | undefined {
  const entry = Object.hasOwn(FILES, path) ? FILES[path] : undefined;
  if (!entry) return undefined;
  return { body: readFileSync(join(ROOT, entry[0])), type: entry[1] };
}
