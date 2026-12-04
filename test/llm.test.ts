import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { criticPass } from '../src/editorial/critic.js';
import { HookSchema } from '../src/editorial/hook.js';
import { sanitizeSelection, selectionSchema, type SelectInput } from '../src/editorial/select.js';
import { ShortlistSchema } from '../src/editorial/shortlist.js';
import type { DraftItem, Link } from '../src/editorial/types.js';
import { WriteSchema } from '../src/editorial/write.js';
import { extractJson, llmJson, LlmOutputError, toLlmSchema } from '../src/llm/index.js';
import type { Candidate } from '../src/editorial/candidates.js';
import { testConfig } from './helpers.js';
import { MockLlm } from './mock-llm.js';

const tags = testConfig().tags;

describe('extraction et validation du JSON', () => {
  it('tolère un bloc de code ou du texte autour', () => {
    expect(extractJson('```json\n{"keep":[1,2]}\n```')).toEqual({ keep: [1, 2] });
    expect(extractJson('Voici : {"keep":[3]} merci')).toEqual({ keep: [3] });
    expect(() => extractJson('pas de json')).toThrow();
  });

  it('relance une fois après une sortie invalide, puis réussit', async () => {
    const llm = new MockLlm({ t: (_r, n) => (n === 0 ? '{"keep": ["a"]}' : '{"keep": [1]}') });
    await expect(llmJson(llm, { role: 'shortlist', label: 't', system: '', prompt: 'p' }, ShortlistSchema)).resolves.toEqual({ keep: [1] });
    expect(llm.calls[1]!.prompt).toMatch(/réponse précédente était invalide/);
  });

  it('lève LlmOutputError après deux sorties invalides', async () => {
    const llm = new MockLlm({ t: () => '{"hook": 42}' });
    await expect(llmJson(llm, { role: 'writer', label: 't', system: '', prompt: 'p' }, HookSchema)).rejects.toBeInstanceOf(LlmOutputError);
  });

  it.each([
    ['tronqué', '{"items": [{"index": 0, "angle": "a", "title": "t"'],
    ['champ manquant', '{"items": [{"index": 0, "angle": "a", "title": "t"}]}'],
    ['mauvais type', '{"items": [{"index": "0", "angle": "a", "title": "t", "body": "b"}]}'],
    ['racine fausse', '[{"index": 0}]'],
  ])('rejette une rédaction malformée (%s)', async (_name, raw) => {
    const llm = new MockLlm({ t: () => raw });
    await expect(llmJson(llm, { role: 'writer', label: 't', system: '', prompt: 'p' }, WriteSchema)).rejects.toBeInstanceOf(LlmOutputError);
  });

  it('rejette un tag hors du vocabulaire contrôlé', () => {
    const out = {
      items: [{ section: 'news', article_ids: [1], slot: 'exploit', theme: 'crypto', kind: 'launch', links: [{ label: 'Article', url: 'u' }], obvious: false, why: '' }],
      skipped: [],
      reserve: { news: [], repo: [], paper: [] },
    };
    expect(selectionSchema(tags).safeParse(out).success).toBe(false);
    out.items[0]!.theme = 'llm';
    expect(selectionSchema(tags).safeParse(out).success).toBe(true);
  });

  it('produit un JSON Schema sans $schema, avec les enums', () => {
    const js = toLlmSchema(z.object({ x: z.enum(['a', 'b']) }));
    expect(js.$schema).toBeUndefined();
    expect(JSON.stringify(js)).toContain('"enum":["a","b"]');
  });
});

describe('relecture', () => {
  const items: DraftItem[] = [
    { section: 'news', slot: 'exploit', theme: 'llm', kind: 'launch', articleIds: [1], links: [], angle: '', title: 'T1', body: 'Mistral frappe fort avec un modèle. Une avancée majeure.' },
    { section: 'news', slot: 'exploit', theme: 'llm', kind: 'launch', articleIds: [2], links: [], angle: '', title: 'T2', body: 'Texte sobre.' },
  ];

  it('remplace seulement les items avec des problèmes relevés', async () => {
    const llm = new MockLlm({
      critic: () => ({
        items: [
          { index: 0, problems: [{ quote: 'Une avancée majeure.', rule: 2, issue: 'conclusion nominale' }], corrected_title: 'T1', corrected_body: 'Mistral publie un modèle.' },
          { index: 1, problems: [], corrected_title: '', corrected_body: '' },
        ],
      }),
    });
    const r = await criticPass(llm, items);
    expect(r.ok).toBe(true);
    expect(r.items.map((i) => i.body)).toEqual(['Mistral publie un modèle.', 'Texte sobre.']);
    expect(r.notes).toEqual([{ item: 0, quote: 'Une avancée majeure.', rule: 2, issue: 'conclusion nominale', verbatim: true }]);
  });

  it('garde la version de la rédaction si la sortie est invalide', async () => {
    const llm = new MockLlm({ critic: () => '{"items": "oups"}' });
    const r = await criticPass(llm, items);
    expect(r).toEqual({ items, notes: [], ok: false });
  });
});

describe('contrôles après la sélection', () => {
  const cand = (id: number, feed: Candidate['feed'], extra: Partial<Candidate> = {}): Candidate => ({
    id, feed, url: `https://ex.com/${id}`, url_norm: `https://ex.com/${id}`, title: `A${id}`, source_id: 's', snippet: null,
    published_at: '2026-12-01T00:00:00Z', fetched_at: '', hn_points: null, hn_comments: null, hn_url: null, upvotes: null, stars: null, meta: null, priority: 1, ...extra,
  });
  const input: SelectInput = {
    shortlists: {
      news: [1, 2, 3, 4, 5].map((i) => cand(i, 'news', i === 1 ? { hn_url: 'https://news.ycombinator.com/item?id=9', hn_comments: 30 } : {})),
      paper: [cand(10, 'paper')],
      repo: [cand(20, 'repo'), cand(21, 'repo')],
    },
    taste: '', recentTitles: [], minNews: 3, maxNews: 4, maxObvious: 0, tags,
  };
  const news = (ids: number[], slot = 'exploit', links: Link[] = [{ label: 'Article', url: `https://ex.com/${ids[0]}` }]) => ({
    section: 'news' as const, article_ids: ids, slot: slot as 'exploit' | 'explore', theme: 'llm', kind: 'launch', links, obvious: false, why: '',
  });

  it('corrige les écarts et prévient le bureau', () => {
    const sel = sanitizeSelection(
      {
        items: [
          news([1], 'explore', [
            { label: 'Article', url: 'https://ex.com/1?utm_source=x' },
            { label: 'Discussion HN', url: 'https://news.ycombinator.com/item?id=9' },
            { label: 'Annonce', url: 'https://inventee.com/x' },
          ]),
          news([2], 'explore'),
          news([3, 99]),
          news([4]),
          news([5]),
          { section: 'repo', article_ids: [20], slot: 'explore', theme: 'dev_tools', kind: 'launch', links: [{ label: 'Repo', url: 'https://ex.com/20' }], obvious: false, why: '' },
          { section: 'repo', article_ids: [21], slot: 'exploit', theme: 'dev_tools', kind: 'repo', links: [{ label: 'Repo', url: 'https://ex.com/21' }], obvious: false, why: '' },
        ],
        skipped: [],
        reserve: { news: [5, 1, 10], repo: [], paper: [] },
      },
      input,
    );
    const ns = sel.items.filter((i) => i.section === 'news');
    expect(ns).toHaveLength(4);
    expect(ns[0]!.links).toEqual([{ label: 'Article', url: 'https://ex.com/1' }]); // HN < 50 commentaires et URL inventée retirés
    expect(ns.filter((i) => i.slot === 'explore')).toHaveLength(1);
    expect(ns[2]!.articleIds).toEqual([3]);
    const repo = sel.items.filter((i) => i.section === 'repo');
    expect(repo).toHaveLength(1);
    expect(repo[0]).toMatchObject({ kind: 'repo', slot: 'exploit' });
    expect(sel.skipped).toEqual([{ section: 'paper', reason: 'aucun candidat retenu (raison non fournie)' }]);
    expect(sel.reserve.news).toEqual([5]);
    expect(sel.reserve.paper).toEqual([10]);
    expect(sel.warnings.join('\n')).toMatch(/lien hors des sources retiré : https:\/\/inventee.com\/x/);
    expect(sel.warnings.join('\n')).toMatch(/5 news proposées, ramenées à 4/);
  });

  it('écarte les news évidentes au-delà du plafond, sans les mettre en réserve', () => {
    const out = (maxObvious: number) =>
      sanitizeSelection(
        {
          items: [{ ...news([1]), obvious: true }, news([2]), { ...news([3]), obvious: true }, news([4])],
          skipped: [],
          reserve: { news: [1, 3, 5], repo: [], paper: [] },
        },
        { ...input, maxObvious },
      );
    const none = out(0);
    expect(none.items.filter((i) => i.section === 'news').map((i) => i.articleIds[0])).toEqual([2, 4]);
    expect(none.reserve.news).toEqual([5]);
    expect(none.warnings).toContain('news évidente écartée (déjà vue partout) : A1');
    expect(none.warnings).toContain('seulement 2 news (minimum 3)');
    const one = out(1);
    expect(one.items.filter((i) => i.section === 'news').map((i) => i.articleIds[0])).toEqual([1, 2, 4]);
    expect(one.reserve.news).toEqual([5]);
  });
});
