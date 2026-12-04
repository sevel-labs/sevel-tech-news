import type { DateTime } from 'luxon';
import type { Config, SourceConfig } from '../config.js';
import { getState, setState, type DB } from '../db/db.js';
import { log } from '../logger.js';
import { fromDbDate, toDbDate, type Clock } from '../util/clock.js';
import type { FetchLike } from '../util/http.js';
import { collectGithub, enrichGithubRepos } from './github.js';
import { collectHfPapers } from './hf-papers.js';
import { collectHn } from './hn.js';
import { collectRss } from './rss.js';
import { purgeOldArticles, upsertArticle } from './store.js';
import type { Collector, RawItem } from './types.js';

export const COLLECT_INTERVAL_HOURS = 6;
export const WINDOW_OVERLAP_HOURS = 2;
export const FIRST_RUN_DAYS = 7;
export const RETENTION_DAYS = 60;

const COLLECTORS: Record<SourceConfig['type'], Collector> = {
  rss: collectRss,
  hn: collectHn,
  hf_papers: collectHfPapers,
  github: collectGithub,
};

export interface SourceStats {
  sourceId: string;
  ok: boolean;
  fetched: number;
  inserted: number;
  updated: number;
  skipped: number;
  windowStart: string;
  warnings: string[];
  error?: string;
}

export interface CollectStats {
  startedAt: string;
  sources: SourceStats[];
  purged: number;
  totalArticles: number;
}

export interface CollectDeps {
  db: DB;
  config: Config;
  clock: Clock;
  fetch?: FetchLike;
  /** Ne collecter que ces sources (par id). */
  only?: string[];
}

/**
 * Début de la fenêtre d'une source : sa dernière collecte réussie moins 2 h de recouvrement,
 * ou 7 jours au premier lancement.
 */
export function windowStartFor(db: DB, sourceId: string, now: DateTime, zone: string): DateTime {
  const last = getState(db, `last_collect_at:${sourceId}`);
  return last
    ? fromDbDate(last, zone).minus({ hours: WINDOW_OVERLAP_HOURS })
    : now.minus({ days: FIRST_RUN_DAYS });
}

export function isCollectDue(db: DB, now: DateTime, zone: string, maxAgeHours = COLLECT_INTERVAL_HOURS): boolean {
  const last = getState(db, 'last_collect_at');
  if (!last) return true;
  return now.diff(fromDbDate(last, zone), 'hours').hours > maxAgeHours;
}

async function mapWithConcurrency<T, R>(list: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, list.length) }, async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await fn(list[i]!);
      }
    }),
  );
  return out;
}

export async function runCollect(deps: CollectDeps): Promise<CollectStats> {
  const { db, config, clock } = deps;
  const zone = config.env.TIMEZONE;
  const now = clock.now();
  const nowDb = toDbDate(now);
  const sources = config.sources.filter((s) => s.enabled && (!deps.only || deps.only.includes(s.id)));
  const aggregatorIds = new Set(config.sources.filter((s) => s.type === 'hn').map((s) => s.id));
  const isAggregator = (id: string) => aggregatorIds.has(id);

  log.info({ sources: sources.length }, 'collecte : début');

  const results = await mapWithConcurrency(sources, 4, async (source) => {
    const windowStart = windowStartFor(db, source.id, now, zone);
    try {
      const res = await COLLECTORS[source.type](source, {
        windowStart,
        now,
        firstRun: !getState(db, `last_collect_at:${source.id}`),
        fetch: deps.fetch,
        githubToken: config.env.GITHUB_TOKEN,
      });
      for (const w of res.warnings) log.warn({ source: source.id }, w);
      return { source, windowStart, items: res.items, warnings: res.warnings, error: undefined };
    } catch (err) {
      const msg = (err as Error).message;
      log.error({ source: source.id, err: msg }, 'collecte : source en échec');
      return { source, windowStart, items: [] as RawItem[], warnings: [], error: msg };
    }
  });

  await enrichGithubRepos(
    results.flatMap((r) => r.items),
    { fetch: deps.fetch, token: config.env.GITHUB_TOKEN },
  );

  // HN en dernier : ses signaux se greffent sur les articles des sources primaires déjà connus.
  const ordered = [...results].sort((a, b) => Number(isAggregator(a.source.id)) - Number(isAggregator(b.source.id)));
  const stats: SourceStats[] = [];
  db.transaction(() => {
    for (const r of ordered) {
      const s: SourceStats = {
        sourceId: r.source.id,
        ok: !r.error,
        fetched: r.items.length,
        inserted: 0,
        updated: 0,
        skipped: 0,
        windowStart: r.windowStart.toISO()!,
        warnings: r.warnings,
        ...(r.error ? { error: r.error } : {}),
      };
      for (const item of r.items) {
        s[upsertArticle(db, item, { fetchedAt: nowDb, isAggregator })]++;
      }
      if (!r.error) setState(db, `last_collect_at:${r.source.id}`, nowDb);
      stats.push(s);
    }
  })();

  const purged = purgeOldArticles(db, toDbDate(now.minus({ days: RETENTION_DAYS })));
  // Si toutes les sources ont échoué (pas de réseau), on ne marque pas la collecte comme faite.
  if (stats.some((s) => s.ok)) setState(db, 'last_collect_at', nowDb);
  const totalArticles = (db.prepare('SELECT COUNT(*) AS n FROM articles').get() as { n: number }).n;

  const order = new Map(sources.map((s, i) => [s.id, i]));
  stats.sort((a, b) => order.get(a.sourceId)! - order.get(b.sourceId)!);
  log.info(
    { inserted: stats.reduce((n, s) => n + s.inserted, 0), failed: stats.filter((s) => !s.ok).length, purged, totalArticles },
    'collecte : fin',
  );
  return { startedAt: nowDb, sources: stats, purged, totalArticles };
}
