import { DateTime } from 'luxon';
import type { Feed } from '../config.js';
import type { DB } from '../db/db.js';
import { classifyUrl, normalizeUrl } from './normalize.js';
import type { RawItem } from './types.js';

export interface ArticleRow {
  id: number;
  url_norm: string;
  url: string;
  title: string;
  source_id: string;
  feed: Feed;
  snippet: string | null;
  published_at: string;
  fetched_at: string;
  hn_points: number | null;
  hn_comments: number | null;
  hn_url: string | null;
  upvotes: number | null;
  stars: number | null;
  meta: string | null;
}

export type UpsertResult = 'inserted' | 'updated' | 'skipped';

function maxNullable(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return Math.max(a, b);
}

function toUtcIso(s: string): string | null {
  const dt = DateTime.fromISO(s, { setZone: true });
  return dt.isValid ? dt.toUTC().toISO() : null;
}

/**
 * Insère un article ou fusionne avec celui qui a la même URL normalisée.
 * Fusion : les signaux (points et commentaires HN, upvotes, étoiles) gardent le maximum, la discussion HN
 * est conservée. Si l'article connu ne venait que d'un agrégateur (HN) et que la nouvelle entrée vient
 * d'une source primaire, on reprend le titre, l'URL, la source et la date de la source primaire.
 */
export function upsertArticle(
  db: DB,
  item: RawItem,
  opts: { fetchedAt: string; isAggregator: (sourceId: string) => boolean },
): UpsertResult {
  const urlNorm = normalizeUrl(item.url);
  const publishedAt = toUtcIso(item.publishedAt);
  if (!urlNorm || !publishedAt || !item.title.trim()) return 'skipped';
  const feed: Feed = item.feed ?? classifyUrl(urlNorm) ?? 'news';

  const existing = db.prepare('SELECT * FROM articles WHERE url_norm = ?').get(urlNorm) as ArticleRow | undefined;
  if (!existing) {
    db.prepare(
      `INSERT INTO articles (url_norm, url, title, source_id, feed, snippet, published_at, fetched_at,
         hn_points, hn_comments, hn_url, upvotes, stars, meta)
       VALUES (@url_norm, @url, @title, @source_id, @feed, @snippet, @published_at, @fetched_at,
         @hn_points, @hn_comments, @hn_url, @upvotes, @stars, @meta)`,
    ).run({
      url_norm: urlNorm,
      url: item.url,
      title: item.title.trim(),
      source_id: item.sourceId,
      feed,
      snippet: item.snippet ?? null,
      published_at: publishedAt,
      fetched_at: opts.fetchedAt,
      hn_points: item.hnPoints ?? null,
      hn_comments: item.hnComments ?? null,
      hn_url: item.hnUrl ?? null,
      upvotes: item.upvotes ?? null,
      stars: item.stars ?? null,
      meta: item.meta && Object.keys(item.meta).length ? JSON.stringify(item.meta) : null,
    });
    return 'inserted';
  }

  const takePrimary = opts.isAggregator(existing.source_id) && !opts.isAggregator(item.sourceId);
  const meta = { ...(existing.meta ? JSON.parse(existing.meta) : {}), ...(item.meta ?? {}) };
  db.prepare(
    `UPDATE articles SET url = @url, title = @title, source_id = @source_id, published_at = @published_at,
       snippet = @snippet, hn_points = @hn_points, hn_comments = @hn_comments, hn_url = @hn_url,
       upvotes = @upvotes, stars = @stars, meta = @meta
     WHERE id = @id`,
  ).run({
    id: existing.id,
    url: takePrimary ? item.url : existing.url,
    title: takePrimary ? item.title.trim() : existing.title,
    source_id: takePrimary ? item.sourceId : existing.source_id,
    published_at: takePrimary ? publishedAt : existing.published_at,
    snippet: takePrimary ? (item.snippet ?? existing.snippet) : (existing.snippet ?? item.snippet ?? null),
    hn_points: maxNullable(existing.hn_points, item.hnPoints),
    hn_comments: maxNullable(existing.hn_comments, item.hnComments),
    hn_url: item.hnUrl ?? existing.hn_url,
    upvotes: maxNullable(existing.upvotes, item.upvotes),
    stars: maxNullable(existing.stars, item.stars),
    meta: Object.keys(meta).length ? JSON.stringify(meta) : null,
  });
  return 'updated';
}

/** Supprime les articles publiés avant `before` (ISO UTC) et leurs entrées de swap_pool. */
export function purgeOldArticles(db: DB, before: string): number {
  return db.transaction(() => {
    db.prepare('DELETE FROM swap_pool WHERE article_id IN (SELECT id FROM articles WHERE published_at < ?)').run(before);
    return db.prepare('DELETE FROM articles WHERE published_at < ?').run(before).changes;
  })();
}
