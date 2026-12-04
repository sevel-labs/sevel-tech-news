import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { upsertArticle } from '../src/collect/store.js';
import {
  cancelEdition,
  deleteEdition,
  dropItem,
  editItem,
  EditionError,
  editionSkipped,
  getEdition,
  getItems,
  isPaused,
  pendingEdition,
  regenerateHook,
  saveDraft,
  setHook,
  setPaused,
  swapItem,
} from '../src/edition/service.js';
import type { Draft } from '../src/editorial/draft.js';
import { recentStylePairs } from '../src/editorial/examples.js';
import { rubriqueTitle } from '../src/editorial/render.js';
import type { DraftItem } from '../src/editorial/types.js';
import { clockAt, fakeFetch, testConfig, testDb } from './helpers.js';
import { MockLlm } from './mock-llm.js';

const NOW = '2026-12-07T09:00:00.000Z';
const item = (n: number, section: DraftItem['section'] = 'news'): DraftItem => ({
  section,
  slot: 'exploit',
  theme: 'llm',
  kind: section === 'news' ? 'launch' : section,
  articleIds: [n],
  links: [{ label: 'Article', url: `https://news.test/${n}` }],
  angle: `angle ${n}`,
  title: `Titre ${n}`,
  body: `Le corps de la news ${n}, avec un fait précis.`,
});

function draft(items: DraftItem[], reserve: Draft['reserve'] = { news: [], repo: [], paper: [] }): Draft {
  return {
    isoWeek: '2026-W50',
    weekStart: DateTime.fromISO('2026-12-07'),
    items,
    skipped: [{ section: 'paper', reason: 'rien cette semaine' }],
    hook: 'Une accroche précise.',
    reserve,
    warnings: ['avertissement'],
    criticNotes: [],
    stats: { candidates: { news: 0, paper: 0, repo: 0 }, shortlisted: { news: 0, paper: 0, repo: 0 }, fulltext: { ok: 0, failed: 0 } },
  };
}

describe('service d’édition', () => {
  it('enregistre un brouillon et refuse un doublon pour la même semaine', () => {
    const db = testDb();
    const id = saveDraft(db, draft([item(1), item(2), item(3), item(4, 'repo')], { news: [9, 8], repo: [], paper: [] }), NOW);
    expect(pendingEdition(db)?.id).toBe(id);
    expect(getItems(db, id).map((r) => [r.position, r.section])).toEqual([
      [1, 'news'],
      [2, 'news'],
      [3, 'news'],
      [4, 'repo'],
    ]);
    expect(db.prepare('SELECT article_id, rank FROM swap_pool ORDER BY rank').all()).toEqual([
      { article_id: 9, rank: 0 },
      { article_id: 8, rank: 1 },
    ]);
    expect(() => saveDraft(db, draft([item(1)]), NOW)).toThrow(EditionError);
  });

  it('édite titre et corps avec une seule paire de style par item', () => {
    const db = testDb();
    const id = saveDraft(db, draft([item(1), item(2), item(3)]), NOW);
    expect(editItem(db, id, 1, { title: 'Titre 1' }, NOW)).toBe(false);
    editItem(db, id, 1, { body: 'Un tout autre texte, réécrit par le bureau.' }, NOW);
    editItem(db, id, 1, { title: 'Un titre réécrit par le bureau' }, NOW);
    const pairs = recentStylePairs(db);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ beforeTitle: 'Titre 1', afterTitle: 'Un titre réécrit par le bureau', afterBody: 'Un tout autre texte, réécrit par le bureau.' });
    expect(() => editItem(db, id, 9, { body: 'x' }, NOW)).toThrow(/pas d'item 9/);
    expect(() => editItem(db, id, 1, { body: '  ' }, NOW)).toThrow(/texte vide/);
  });

  it('drop : garde MIN_NEWS news, renumérote, note la rubrique retirée', () => {
    const db = testDb();
    const id = saveDraft(db, draft([item(1), item(2), item(3), item(4), item(5, 'repo')]), NOW);
    dropItem(db, id, 2, 3);
    expect(getItems(db, id).map((r) => r.title)).toEqual(['Titre 1', 'Titre 3', 'Titre 4', 'Titre 5']);
    expect(() => dropItem(db, id, 1, 3)).toThrow(/au moins 3 news/);
    dropItem(db, id, 4, 3);
    expect(editionSkipped(getEdition(db, id)!).map((s) => s.section)).toEqual(['paper', 'repo']);
  });

  it('cancel, delete, pause et accroche', () => {
    const db = testDb();
    const id = saveDraft(db, draft([item(1), item(2), item(3)]), NOW);
    setHook(db, id, '  Nouvelle accroche  ');
    expect(getEdition(db, id)!.hook).toBe('Nouvelle accroche');
    editItem(db, id, 1, { body: 'Un texte entièrement différent du premier.' }, NOW);
    cancelEdition(db, id);
    expect(() => setHook(db, id, 'x')).toThrow(/plus modifiable/);
    deleteEdition(db, id);
    expect(getEdition(db, id)).toBeUndefined();
    expect(recentStylePairs(db)).toHaveLength(1); // la correction reste un exemple de style
    expect(isPaused(db)).toBe(false);
    setPaused(db, true);
    expect(isPaused(db)).toBe(true);
    setPaused(db, false);
    expect(isPaused(db)).toBe(false);
  });

  it('swap : prend le prochain candidat de la réserve, le rédige et régénère l’accroche', async () => {
    const db = testDb();
    const config = testConfig();
    const opts = { fetchedAt: NOW, isAggregator: () => false };
    upsertArticle(db, { url: 'https://news.test/remplacant', title: 'Le remplaçant', sourceId: 'the_verge', publishedAt: '2026-12-05T10:00:00Z', snippet: 'Résumé' }, opts);
    const reserveId = (db.prepare('SELECT id FROM articles').get() as { id: number }).id;
    const id = saveDraft(db, draft([item(1), item(2), item(3)], { news: [reserveId], repo: [], paper: [] }), NOW);
    const llm = new MockLlm({
      swap: () => ({ theme: 'security', kind: 'incident' }),
      write: (req) => {
        expect(req.prompt).toMatch(/Le remplaçant/);
        return { items: [{ index: 0, angle: 'nouvel angle', title: 'Le remplaçant arrive', body: 'Un texte de remplacement avec un chiffre : 42.' }] };
      },
      critic: () => ({ items: [] }),
      rewrite: () => ({ items: [] }),
      hook: () => ({ hook: 'Une nouvelle accroche avec 42.' }),
    });
    const deps = { db, config, llm, clock: clockAt('2026-12-07T10:00:00'), fetch: fakeFetch({}), resolve: (async () => [{ address: '93.184.216.34', family: 4 }]) as never };
    await swapItem(deps, id, 2);
    const r = getItems(db, id)[1]!;
    expect(r).toMatchObject({ title: 'Le remplaçant arrive', theme: 'security', kind: 'incident', article_ids: JSON.stringify([reserveId]) });
    expect(JSON.parse(r.links)).toEqual([{ label: 'Article', url: 'https://news.test/remplacant' }]);
    expect(getEdition(db, id)!.hook).toBe('Une nouvelle accroche avec 42.');
    await expect(swapItem(deps, id, 2)).rejects.toThrow(/plus de candidat/);
    expect(await regenerateHook(deps, id)).toBe('Une nouvelle accroche avec 42.');
  });
});

describe('titre des rubriques', () => {
  it('évite les deux deux-points de suite', () => {
    expect(rubriqueTitle('llm.asm : de l’inférence en assembleur')).toBe('llm.asm, de l’inférence en assembleur');
    expect(rubriqueTitle('Repo de la semaine : llm.asm')).toBe('llm.asm');
    expect(rubriqueTitle('Eureka, un agent qui cherche')).toBe('Eureka, un agent qui cherche');
  });
});

describe('avis du bureau', () => {
  it('suivent leur item quand un item est retiré', async () => {
    const { addFeedback, listFeedback, deleteFeedback } = await import('../src/edition/service.js');
    const db = testDb();
    const id = saveDraft(db, draft([item(1), item(2), item(3), item(4)]), NOW);
    addFeedback(db, id, 2, 'alice', 'sur le 2', NOW);
    addFeedback(db, id, 3, 'alice', 'sur le 3', NOW);
    addFeedback(db, id, null, 'bob', 'général', NOW);
    expect(() => addFeedback(db, id, 9, 'alice', 'x', NOW)).toThrow(/pas d'item 9/);
    expect(() => addFeedback(db, id, null, 'alice', '   ', NOW)).toThrow(/avis vide/);
    dropItem(db, id, 2, 3);
    expect(listFeedback(db, id).map((f) => [f.item_position, f.text])).toEqual([
      [null, 'sur le 2'],
      [2, 'sur le 3'],
      [null, 'général'],
    ]);
    const bob = listFeedback(db, id).find((f) => f.author === 'bob')!;
    expect(() => deleteFeedback(db, bob.id, 'alice')).toThrow(EditionError);
    deleteFeedback(db, bob.id, 'bob');
    expect(listFeedback(db, id)).toHaveLength(2);
  });
});
