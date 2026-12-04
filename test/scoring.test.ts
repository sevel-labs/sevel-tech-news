import { describe, expect, it } from 'vitest';
import { parseWeights } from '../src/config.js';
import { buildTasteContext } from '../src/editorial/taste.js';
import { freezeScores, liveScore, scoredItems, tagScores, undefinedEmojis, weightOf } from '../src/feedback/scoring.js';
import { clockAt, testDb } from './helpers.js';

const w = parseWeights({ default_weight: 1, weights: { '🔥': 2, '❤️': 1, '👎': -1, '🙄': 0 } });

type Db = ReturnType<typeof testDb>;

function edition(db: Db, week: string, publishedAt: string): number {
  return Number(
    db.prepare("INSERT INTO editions (iso_week, status, created_at, published_at) VALUES (?, 'published', ?, ?)").run(week, publishedAt, publishedAt)
      .lastInsertRowid,
  );
}

function item(db: Db, editionId: number, msg: string, publishedAt: string, extra: { theme?: string; kind?: string; section?: string; title?: string } = {}): number {
  return Number(
    db
      .prepare(
        `INSERT INTO edition_items (edition_id, position, section, slot, angle, title, body, links, theme, kind, article_ids, wa_msg_id, published_at)
         VALUES (?, 0, ?, 'exploit', '', ?, 'corps', '[]', ?, ?, '[]', ?, ?)`,
      )
      .run(editionId, extra.section ?? 'news', extra.title ?? msg, extra.theme ?? 'llm', extra.kind ?? 'launch', msg, publishedAt).lastInsertRowid,
  );
}

function react(db: Db, msg: string, who: string, emoji: string) {
  db.prepare('INSERT OR REPLACE INTO reactions (wa_msg_id, reactor_jid, emoji, reacted_at) VALUES (?, ?, ?, ?)').run(msg, who, emoji, '2026-12-01T10:00:00Z');
}

describe('scoring', () => {
  it('applique poids, poids négatifs, poids nul et poids par défaut', () => {
    expect(weightOf('🔥', w)).toBe(2);
    expect(weightOf('❤️', w)).toBe(1);
    expect(weightOf('❤', w)).toBe(1);
    expect(weightOf('👎🏽', w)).toBe(-1);
    expect(weightOf('🙄', w)).toBe(0);
    expect(weightOf('🦄', w)).toBe(1);

    const db = testDb();
    react(db, 'm1', 'a', '🔥');
    react(db, 'm1', 'b', '👎');
    react(db, 'm1', 'c', '🦄');
    expect(liveScore(db, 'm1', w)).toBe(2);
    expect(undefinedEmojis(db, w)).toEqual(['🦄']);
  });

  it('calcule le score relatif à l’édition', () => {
    const db = testDb();
    const e = edition(db, '2026-W48', '2026-11-23T08:00:00.000Z');
    item(db, e, 'a', '2026-11-23T08:00:00.000Z');
    item(db, e, 'b', '2026-11-23T08:00:00.000Z');
    react(db, 'a', 'x', '🔥');
    react(db, 'a', 'y', '🔥');
    const items = scoredItems(db, w, '2026-01-01T00:00:00.000Z');
    expect(items.map((i) => [i.score, i.relative])).toEqual([
      [4, 2],
      [0, -2],
    ]);
  });

  it('rétrécit le score par tag vers 0 avec k = 3', () => {
    const tags = tagScores([
      { relative: 2, theme: 'llm', kind: 'launch' },
      { relative: 2, theme: 'llm', kind: 'research' },
      { relative: -1, theme: 'security', kind: 'launch' },
    ] as never);
    const llm = tags.find((t) => t.dimension === 'theme' && t.value === 'llm')!;
    expect(llm).toMatchObject({ n: 2 });
    expect(llm.smoothed).toBeCloseTo(4 / 5);
    expect(tags.find((t) => t.value === 'security')!.smoothed).toBeCloseTo(-1 / 4);
  });

  it('fige le score à J+14, et les poids changés ensuite ne le modifient plus', () => {
    const db = testDb();
    const e = edition(db, '2026-W46', '2026-11-09T08:00:00.000Z');
    const old = item(db, e, 'old', '2026-11-09T08:00:00.000Z');
    const e2 = edition(db, '2026-W48', '2026-11-23T08:00:00.000Z');
    item(db, e2, 'recent', '2026-11-23T08:00:00.000Z');
    react(db, 'old', 'x', '🔥');
    react(db, 'recent', 'x', '🔥');

    expect(freezeScores(db, w, '2026-11-16T08:00:00.000Z')).toBe(1);
    expect(freezeScores(db, w, '2026-11-16T08:00:00.000Z')).toBe(0);
    expect(db.prepare('SELECT score_final FROM edition_items WHERE id = ?').get(old)).toEqual({ score_final: 2 });

    const newWeights = parseWeights({ default_weight: 1, weights: { '🔥': 5 } });
    const scores = Object.fromEntries(scoredItems(db, newWeights, '2026-01-01T00:00:00.000Z').map((i) => [i.title, i.score]));
    expect(scores).toEqual({ old: 2, recent: 5 });
  });

  it('produit un contexte de goût, ou un texte par défaut sans historique', () => {
    const db = testDb();
    const now = clockAt('2026-12-07T09:00:00').now();
    expect(buildTasteContext(db, w, now)).toMatch(/Pas encore d'historique/);
    const e = edition(db, '2026-W48', '2026-11-23T08:00:00.000Z');
    item(db, e, 'Un repo', '2026-11-23T08:00:00.000Z', { section: 'repo', kind: 'repo', theme: 'dev_tools' });
    item(db, e, 'Une news', '2026-11-23T08:00:00.000Z');
    react(db, 'Un repo', 'x', '🔥');
    const ctx = buildTasteContext(db, w, now);
    expect(ctx).toMatch(/Repos les mieux reçus :\n- \[dev_tools\/repo, score relatif 1\.0\] Un repo/);
    expect(ctx).toMatch(/theme=dev_tools : n=1/);
  });
});
