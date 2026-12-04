import { DateTime } from 'luxon';
import { githubRepoFromUrl, normalizeUrl } from '../collect/normalize.js';
import type { DB } from '../db/db.js';
import { log } from '../logger.js';
import { httpTextPublic, stripHtml, truncate, type FetchLike, type Resolver } from '../util/http.js';

export type SharedOrigin = 'whatsapp' | 'import' | 'bot';

export interface SharedLink {
  url: string;
  /** ISO 8601. */
  sharedAt: string;
}

const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

/** URL présentes dans un texte de message (ponctuation finale et formatage WhatsApp retirés). */
export function extractUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0].replace(/[.,;:!?»)\]*_~]+$/u, '');
    // Une parenthèse fermante fait partie de l'URL seulement si elle en équilibre une ouvrante.
    if ((url.match(/\(/g)?.length ?? 0) > (url.match(/\)/g)?.length ?? 0)) url += ')';
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

/**
 * Clés de dédoublonnage d'un lien partagé : son URL normalisée, plus la racine du repo pour un lien
 * qui pointe dans un repo GitHub (partager github.com/o/r/blob/… revient à avoir partagé le repo).
 */
export function sharedKeys(url: string): string[] {
  const norm = normalizeUrl(url);
  if (!norm) return [];
  const keys = [norm];
  const gh = githubRepoFromUrl(url);
  if (gh) {
    const root = normalizeUrl(`https://github.com/${gh.owner}/${gh.repo}`)!;
    if (!keys.includes(root)) keys.push(root);
  }
  return keys;
}

/** Enregistre des liens partagés dans le groupe. Renvoie le nombre de clés nouvelles. */
export function recordSharedLinks(db: DB, links: SharedLink[], origin: SharedOrigin): number {
  const insert = db.prepare(
    `INSERT INTO group_links (url_norm, url, first_shared_at, origin) VALUES (?, ?, ?, ?)
     ON CONFLICT(url_norm) DO UPDATE SET first_shared_at = MIN(first_shared_at, excluded.first_shared_at)`,
  );
  const exists = db.prepare('SELECT 1 FROM group_links WHERE url_norm = ?');
  let added = 0;
  db.transaction(() => {
    for (const l of links) {
      const at = DateTime.fromISO(l.sharedAt, { setZone: true });
      if (!at.isValid) continue;
      for (const key of sharedKeys(l.url)) {
        if (!exists.get(key)) added++;
        insert.run(key, l.url, at.toUTC().toISO(), origin);
      }
    }
  })();
  return added;
}

/** Toutes les URL normalisées déjà partagées dans le groupe (à la main ou par le bot). */
export function sharedUrlSet(db: DB): Set<string> {
  return new Set((db.prepare('SELECT url_norm FROM group_links').all() as { url_norm: string }[]).map((r) => r.url_norm));
}

/** Titres des pages partagées à la main depuis `sinceIso`, pour que la sélection évite ces histoires. */
export function recentSharedTitles(db: DB, sinceIso: string): string[] {
  const rows = db
    .prepare(
      `SELECT url, page_title FROM group_links
       WHERE origin != 'bot' AND first_shared_at >= ? AND page_title IS NOT NULL AND page_title != ''
       ORDER BY first_shared_at DESC LIMIT 80`,
    )
    .all(sinceIso) as { url: string; page_title: string }[];
  return rows.map((r) => `${r.page_title} (${new URL(r.url).hostname.replace(/^www\./, '')})`);
}

export function extractTitle(html: string): string | null {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  const raw = og?.[1] ?? html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const title = raw ? stripHtml(raw) : '';
  return title ? truncate(title, 200) : null;
}

/**
 * Récupère le titre public des pages partagées récemment (une fois par lien ; '' marque un échec).
 * Ces titres servent à repérer une même histoire publiée sous une autre URL.
 */
export async function enrichSharedTitles(
  db: DB,
  opts: { sinceIso: string; fetch?: FetchLike; resolve?: Resolver; limit?: number },
): Promise<number> {
  const rows = db
    .prepare(
      `SELECT url_norm, url FROM group_links WHERE page_title IS NULL AND origin != 'bot' AND first_shared_at >= ?
       ORDER BY first_shared_at DESC LIMIT ?`,
    )
    .all(opts.sinceIso, opts.limit ?? 40) as { url_norm: string; url: string }[];
  const update = db.prepare('UPDATE group_links SET page_title = ? WHERE url_norm = ?');
  let done = 0;
  for (const r of rows) {
    let title = '';
    try {
      title = extractTitle(await httpTextPublic(r.url, { fetch: opts.fetch, resolve: opts.resolve, maxBytes: 512 * 1024 })) ?? '';
    } catch (err) {
      log.debug({ url: r.url, err: (err as Error).message }, 'titre de lien partagé indisponible');
    }
    update.run(title, r.url_norm);
    if (title) done++;
  }
  return done;
}

// --- Import d'un export de discussion WhatsApp ---------------------------------

/**
 * Début de ligne d'un message dans un export WhatsApp ("Exporter la discussion", sans médias) :
 * Android "04/12/2026 15:14 - Nom : …" ou iOS "[04/12/2026 15:14:01] Nom : …", jour en premier.
 */
const LINE_START = /^‎?\[?(\d{1,2})[/.](\d{1,2})[/.](\d{2,4}),?\s*(?:à\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?\]?\s*(?:-\s*)?/;

/** Extrait les liens d'un export de discussion, avec la date du message qui les contient. */
export function parseChatExport(text: string, zone: string): SharedLink[] {
  const out: SharedLink[] = [];
  let current: DateTime | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/[‎‏‪-‮]/g, '');
    const m = line.match(LINE_START);
    if (m) {
      const [, d, mo, y, h, mi, s] = m;
      const year = y!.length === 2 ? 2000 + Number(y) : Number(y);
      const dt = DateTime.fromObject(
        { year, month: Number(mo), day: Number(d), hour: Number(h), minute: Number(mi), second: Number(s ?? 0) },
        { zone },
      );
      current = dt.isValid ? dt : current;
    }
    if (!current) continue;
    for (const url of extractUrls(line)) out.push({ url, sharedAt: current.toUTC().toISO()! });
  }
  return out;
}
