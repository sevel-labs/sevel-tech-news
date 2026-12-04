import type { ReactionWeights } from '../config.js';
import type { DB } from '../db/db.js';
import { normalizeEmoji } from '../util/emoji.js';

/** Constante de lissage du score par tag : moyenne = somme / (n + k). */
export const SHRINK_K = 3;
export const FREEZE_AFTER_DAYS = 14;

export function weightOf(emoji: string, w: ReactionWeights): number {
  return w.weights.get(normalizeEmoji(emoji)) ?? w.defaultWeight;
}

export interface ScoredItem {
  id: number;
  editionId: number;
  section: 'news' | 'repo' | 'paper';
  title: string;
  body: string;
  theme: string;
  kind: string;
  publishedAt: string;
  score: number;
  /** Score moins la moyenne des items publiés de la même édition. */
  relative: number;
  frozen: boolean;
}

interface ItemRow {
  id: number;
  edition_id: number;
  section: ScoredItem['section'];
  title: string;
  body: string;
  theme: string;
  kind: string;
  wa_msg_id: string;
  published_at: string;
  score_final: number | null;
}

/** Score courant d'un message : somme des poids des réactions (une par personne). */
export function liveScore(db: DB, waMsgId: string, w: ReactionWeights): number {
  const rows = db.prepare('SELECT emoji FROM reactions WHERE wa_msg_id = ?').all(waMsgId) as { emoji: string }[];
  return rows.reduce((s, r) => s + weightOf(r.emoji, w), 0);
}

/**
 * Items publiés depuis `sinceIso`, avec score (figé s'il l'est, sinon calculé avec les poids courants)
 * et score relatif à leur édition.
 */
export function scoredItems(db: DB, w: ReactionWeights, sinceIso: string): ScoredItem[] {
  const rows = db
    .prepare(
      `SELECT id, edition_id, section, title, body, theme, kind, wa_msg_id, published_at, score_final
       FROM edition_items WHERE wa_msg_id IS NOT NULL AND published_at IS NOT NULL AND published_at >= ?
       ORDER BY published_at`,
    )
    .all(sinceIso) as ItemRow[];

  const withScore = rows.map((r) => ({
    r,
    score: r.score_final ?? liveScore(db, r.wa_msg_id, w),
  }));
  const byEdition = new Map<number, number[]>();
  for (const { r, score } of withScore) {
    byEdition.set(r.edition_id, [...(byEdition.get(r.edition_id) ?? []), score]);
  }
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

  return withScore.map(({ r, score }) => ({
    id: r.id,
    editionId: r.edition_id,
    section: r.section,
    title: r.title,
    body: r.body,
    theme: r.theme,
    kind: r.kind,
    publishedAt: r.published_at,
    score,
    relative: score - mean(byEdition.get(r.edition_id)!),
    frozen: r.score_final !== null,
  }));
}

export interface TagScore {
  dimension: 'theme' | 'kind';
  value: string;
  /** Nombre d'items publiés avec ce tag (exposition). */
  n: number;
  /** Somme des scores relatifs / (n + k), rétrécie vers 0 quand n est petit. */
  smoothed: number;
}

export function tagScores(items: ScoredItem[], k = SHRINK_K): TagScore[] {
  const acc = new Map<string, { dimension: 'theme' | 'kind'; value: string; n: number; sum: number }>();
  for (const it of items) {
    for (const dimension of ['theme', 'kind'] as const) {
      const value = it[dimension];
      const key = `${dimension}:${value}`;
      const a = acc.get(key) ?? { dimension, value, n: 0, sum: 0 };
      a.n++;
      a.sum += it.relative;
      acc.set(key, a);
    }
  }
  return [...acc.values()]
    .map((a) => ({ dimension: a.dimension, value: a.value, n: a.n, smoothed: a.sum / (a.n + k) }))
    .sort((a, b) => a.dimension.localeCompare(b.dimension) || b.smoothed - a.smoothed);
}

/** Fige le score des items publiés il y a plus de 14 jours. Renvoie le nombre d'items figés. */
export function freezeScores(db: DB, w: ReactionWeights, cutoffIso: string): number {
  const rows = db
    .prepare(
      `SELECT id, wa_msg_id FROM edition_items
       WHERE score_final IS NULL AND wa_msg_id IS NOT NULL AND published_at IS NOT NULL AND published_at <= ?`,
    )
    .all(cutoffIso) as { id: number; wa_msg_id: string }[];
  const update = db.prepare('UPDATE edition_items SET score_final = ? WHERE id = ?');
  db.transaction(() => {
    for (const r of rows) update.run(liveScore(db, r.wa_msg_id, w), r.id);
  })();
  return rows.length;
}

/** Emojis reçus sur des items mais absents de reaction_weights.yaml (signalés dans `status`). */
export function undefinedEmojis(db: DB, w: ReactionWeights): string[] {
  const rows = db.prepare('SELECT DISTINCT emoji FROM reactions').all() as { emoji: string }[];
  return [...new Set(rows.map((r) => normalizeEmoji(r.emoji)))].filter((e) => !w.weights.has(e));
}
