import type { DateTime } from 'luxon';
import type { Config, Feed } from '../config.js';
import { fetchFullText, type FullText } from '../collect/fulltext.js';
import type { ArticleRow } from '../collect/store.js';
import type { DB } from '../db/db.js';
import type { LlmClient } from '../llm/index.js';
import { log } from '../logger.js';
import { toDbDate, type Clock } from '../util/clock.js';
import type { FetchLike, Resolver } from '../util/http.js';
import { enrichSharedTitles, recentSharedTitles, sharedUrlSet } from '../group/shared-links.js';
import { loadCandidates, recentPublishedTitles } from './candidates.js';
import { criticPass, type CriticNote } from './critic.js';
import { loadManualExamples, recentStylePairs, renderExamples } from './examples.js';
import { GUIDANCE_WEEKS, getGuidance, refreshGuidance, renderGuidance } from './guidance.js';
import { generateHook } from './hook.js';
import { compileBlacklist, formatIssue } from './lint.js';
import { lintAndFix } from './rewrite.js';
import { selectEdition, type SelectedItem } from './select.js';
import { shortlistFeed } from './shortlist.js';
import { buildTasteContext } from './taste.js';
import type { DraftItem, Section, SkippedSection } from './types.js';
import { writeItems, type ItemSources } from './write.js';

/** Fenêtre des liens partagés à la main dont le titre est montré à la sélection. */
export const SHARED_TITLES_DAYS = 60;

export interface Draft {
  isoWeek: string;
  weekStart: DateTime;
  items: DraftItem[];
  skipped: SkippedSection[];
  hook: string;
  reserve: Record<Section, number[]>;
  /** Avertissements pour le bureau (lint restant, sélection corrigée…). */
  warnings: string[];
  criticNotes: CriticNote[];
  stats: {
    candidates: Record<Feed, number>;
    shortlisted: Record<Feed, number>;
    fulltext: { ok: number; failed: number };
  };
}

export interface DraftDeps {
  db: DB;
  config: Config;
  llm: LlmClient;
  clock: Clock;
  fetch?: FetchLike;
  /** Résolution DNS injectable (tests). */
  resolve?: Resolver;
}

/** Bloc {{EXAMPLES}} de la rédaction : exemples du bureau, corrections récentes et consignes tirées des avis. */
export function writingExamples(db: DB, config: Config): string {
  const examples = renderExamples(loadManualExamples(`${config.paths.config}/examples.md`), recentStylePairs(db));
  const guidance = renderGuidance(getGuidance(db), 'write');
  return guidance ? `${examples}\n\n${guidance}` : examples;
}

export function isoWeekOf(dt: DateTime): string {
  return `${dt.weekYear}-W${String(dt.weekNumber).padStart(2, '0')}`;
}

export function articlesById(db: DB, ids: number[]): Map<number, ArticleRow> {
  if (!ids.length) return new Map();
  const rows = db.prepare(`SELECT * FROM articles WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as ArticleRow[];
  return new Map(rows.map((r) => [r.id, r]));
}

/** Récupère le texte complet des articles retenus (en parallèle, 4 à la fois). */
export async function gatherSources(deps: DraftDeps, items: SelectedItem[]): Promise<{ sources: ItemSources[]; ok: number; failed: number }> {
  const byId = articlesById(deps.db, items.flatMap((i) => i.articleIds));
  const queue = items.flatMap((i) => i.articleIds.slice(0, 3));
  const fulltexts = new Map<number, FullText>();
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < queue.length) {
        const id = queue[next++]!;
        const a = byId.get(id);
        if (!a || fulltexts.has(id)) continue;
        fulltexts.set(id, await fetchFullText(a.url, { fetch: deps.fetch, resolve: deps.resolve, githubToken: deps.config.env.GITHUB_TOKEN }));
      }
    }),
  );
  const values = [...fulltexts.values()];
  const sources = items.map((item) => ({
    item,
    articles: item.articleIds.map((id) => byId.get(id)).filter((a): a is ArticleRow => !!a),
    fulltexts,
  }));
  return { sources, ok: values.filter((f) => f.text).length, failed: values.filter((f) => !f.text).length };
}

/**
 * Pipeline éditorial complet (étapes 1 à 6). N'écrit rien en base : la persistance de l'édition
 * et du swap_pool est faite par l'appelant.
 */
export async function composeDraft(deps: DraftDeps): Promise<Draft> {
  const { db, config, llm, clock } = deps;
  const now = clock.now();
  const zone = config.env.TIMEZONE;
  const sourcePriority = new Map(config.sources.map((s) => [s.id, s.priority]));
  const blacklist = compileBlacklist(config.blacklist);
  const warnings: string[] = [];

  // Liens déjà partagés dans le groupe : titres à jour, puis exclusion des candidats.
  const sharedSince = toDbDate(now.minus({ days: SHARED_TITLES_DAYS }));
  await enrichSharedTitles(db, { sinceIso: sharedSince, fetch: deps.fetch, resolve: deps.resolve });
  const sharedUrls = sharedUrlSet(db);
  const loaded = loadCandidates(db, { now, zone, sourcePriority, sharedUrls });
  const candidates = loaded.byFeed;
  if (loaded.excludedShared) warnings.push(`${loaded.excludedShared} article(s) écarté(s) : déjà partagés dans le groupe`);
  log.info({ news: candidates.news.length, paper: candidates.paper.length, repo: candidates.repo.length, excludedShared: loaded.excludedShared }, 'brouillon : candidats');

  // Étape 1 : tri par flux.
  const shortlists = {
    news: await shortlistFeed(llm, 'news', candidates.news),
    paper: await shortlistFeed(llm, 'paper', candidates.paper),
    repo: await shortlistFeed(llm, 'repo', candidates.repo),
  };

  // Étape 2 : composition.
  // Avis du bureau : consignes mises à jour si de nouveaux avis sont arrivés.
  let guidance = getGuidance(db);
  try {
    guidance = (await refreshGuidance(db, llm, { sinceIso: toDbDate(now.minus({ weeks: GUIDANCE_WEEKS })), nowIso: toDbDate(now) })).guidance;
  } catch (err) {
    warnings.push(`consignes du bureau non mises à jour : ${(err as Error).message}`);
  }

  const selection = await selectEdition(llm, {
    shortlists,
    taste: buildTasteContext(db, config.weights, now),
    recentTitles: recentPublishedTitles(db, toDbDate(now.minus({ weeks: 4 }))),
    sharedTitles: recentSharedTitles(db, sharedSince),
    guidance: renderGuidance(guidance, 'select'),
    sharedUrls,
    minNews: config.env.MIN_NEWS,
    maxNews: config.env.MAX_NEWS,
    maxObvious: config.env.MAX_OBVIOUS_NEWS,
    tags: config.tags,
  });
  warnings.push(...selection.warnings);

  // Étape 3 : texte complet puis rédaction.
  const gathered = await gatherSources(deps, selection.items);
  const examples = writingExamples(db, config);
  const written = await writeItems(llm, gathered.sources, examples);

  // Étape 4 : relecture anti-tics.
  const critic = await criticPass(llm, written);
  if (!critic.ok) warnings.push('relecture anti-tics indisponible : textes non relus');

  // Étape 5 : lint et réécriture ciblée.
  const fixed = await lintAndFix(llm, critic.items, blacklist);
  warnings.push(...fixed.remaining.map(formatIssue));

  // Étape 6 : accroche.
  const hook = await generateHook(llm, fixed.items, blacklist, renderGuidance(guidance, 'hook'));
  warnings.push(...hook.issues.map(formatIssue));

  return {
    isoWeek: isoWeekOf(now),
    weekStart: now.startOf('week'),
    items: fixed.items,
    skipped: selection.skipped,
    hook: hook.hook,
    reserve: selection.reserve,
    warnings,
    criticNotes: critic.notes,
    stats: {
      candidates: { news: candidates.news.length, paper: candidates.paper.length, repo: candidates.repo.length },
      shortlisted: { news: shortlists.news.length, paper: shortlists.paper.length, repo: shortlists.repo.length },
      fulltext: { ok: gathered.ok, failed: gathered.failed },
    },
  };
}
