import type { DateTime } from 'luxon';
import type { Feed } from '../config.js';
import { normalizeUrl } from '../collect/normalize.js';
import type { ArticleRow } from '../collect/store.js';
import type { DB } from '../db/db.js';
import { fromDbDate, toDbDate } from '../util/clock.js';

/** Fenêtre des candidats : depuis l'édition précédente, 10 jours au plus. */
export const CANDIDATE_MAX_DAYS = 10;
/** Les repos sont datés de leur création (recherche GitHub sur 30 jours) : fenêtre plus large. */
export const REPO_CANDIDATE_DAYS = 30;
/** Au-delà, préfiltre par priorité de source et par signaux avant le tri par le LLM. */
export const PREFILTER_MAX = 300;

export interface Candidate extends ArticleRow {
  priority: number;
}

/** Ids des articles déjà publiés dans une édition. */
export function publishedArticleIds(db: DB): Set<number> {
  const rows = db
    .prepare(
      `SELECT i.article_ids FROM edition_items i JOIN editions e ON e.id = i.edition_id
       WHERE e.status = 'published'`,
    )
    .all() as { article_ids: string }[];
  return new Set(rows.flatMap((r) => JSON.parse(r.article_ids) as number[]));
}

/** Titres publiés depuis `sinceIso`, pour éviter de reparler d'une même histoire. */
export function recentPublishedTitles(db: DB, sinceIso: string): string[] {
  const rows = db
    .prepare(
      `SELECT i.title FROM edition_items i JOIN editions e ON e.id = i.edition_id
       WHERE e.status = 'published' AND e.published_at >= ? ORDER BY e.published_at`,
    )
    .all(sinceIso) as { title: string }[];
  return rows.map((r) => r.title);
}

/** L'article, sa discussion HN ou le repo/papier associé ont-ils déjà été partagés dans le groupe ? */
export function isAlreadyShared(a: ArticleRow, shared: Set<string>): boolean {
  if (!shared.size) return false;
  if (shared.has(a.url_norm)) return true;
  if (a.hn_url && shared.has(normalizeUrl(a.hn_url) ?? '')) return true;
  const repo = a.meta ? (JSON.parse(a.meta) as { github_repo?: unknown }).github_repo : undefined;
  if (typeof repo === 'string' && shared.has(normalizeUrl(repo) ?? '')) return true;
  return false;
}

export function signalOf(a: ArticleRow): number {
  if (a.feed === 'paper') return a.upvotes ?? a.hn_points ?? 0;
  if (a.feed === 'repo') return a.stars ?? a.hn_points ?? 0;
  return a.hn_points ?? 0;
}

/** Tri du préfiltre : priorité de source (1 d'abord), puis signal décroissant, puis date. */
export function prefilter(cands: Candidate[], max = PREFILTER_MAX): Candidate[] {
  if (cands.length <= max) return cands;
  return [...cands]
    .sort((a, b) => a.priority - b.priority || signalOf(b) - signalOf(a) || b.published_at.localeCompare(a.published_at))
    .slice(0, max);
}

export function candidateWindowStart(db: DB, now: DateTime, zone: string, editionIdToIgnore?: number): DateTime {
  const prev = db
    .prepare(`SELECT created_at FROM editions WHERE id != ? ORDER BY created_at DESC LIMIT 1`)
    .get(editionIdToIgnore ?? -1) as { created_at: string } | undefined;
  const floor = now.minus({ days: CANDIDATE_MAX_DAYS });
  if (!prev) return floor;
  const prevAt = fromDbDate(prev.created_at, zone);
  return prevAt > floor ? prevAt : floor;
}

export interface CandidateSet {
  byFeed: Record<Feed, Candidate[]>;
  /** Articles écartés parce que leur lien (ou leur discussion HN) a déjà été partagé dans le groupe. */
  excludedShared: number;
}

export function loadCandidates(
  db: DB,
  opts: { now: DateTime; zone: string; sourcePriority: Map<string, number>; sharedUrls?: Set<string> },
): CandidateSet {
  const since = candidateWindowStart(db, opts.now, opts.zone);
  const repoSince = opts.now.minus({ days: REPO_CANDIDATE_DAYS });
  const published = publishedArticleIds(db);
  const rows = db
    .prepare('SELECT * FROM articles WHERE published_at >= ? ORDER BY published_at DESC')
    .all(toDbDate(since < repoSince ? since : repoSince)) as ArticleRow[];

  const out: Record<Feed, Candidate[]> = { news: [], paper: [], repo: [] };
  const sinceIso = toDbDate(since);
  const shared = opts.sharedUrls ?? new Set<string>();
  let excludedShared = 0;
  for (const a of rows) {
    if (published.has(a.id)) continue;
    if (a.feed !== 'repo' && a.published_at < sinceIso) continue;
    if (isAlreadyShared(a, shared)) {
      excludedShared++;
      continue;
    }
    out[a.feed].push({ ...a, priority: opts.sourcePriority.get(a.source_id) ?? 3 });
  }
  return { byFeed: { news: prefilter(out.news), paper: prefilter(out.paper), repo: prefilter(out.repo) }, excludedShared };
}
