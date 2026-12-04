import { describe, expect, it } from 'vitest';
import { upsertArticle } from '../src/collect/store.js';
import { composeDraft } from '../src/editorial/draft.js';
import { renderConsole, renderItemMessage, renderPublication } from '../src/editorial/render.js';
import type { LlmRequest } from '../src/llm/types.js';
import { clockAt, fakeFetch, testConfig, testDb } from './helpers.js';
import { MockLlm } from './mock-llm.js';

const LONG = 'Le modèle a été entraîné sur des traces réelles. '.repeat(20);
const page = (title: string) =>
  `<html><head><title>${title}</title><meta property="og:image" content="https://img/x.png"></head><body><article><h1>${title}</h1><p>${LONG}</p></article></body></html>`;

function seed() {
  const db = testDb();
  const opts = { fetchedAt: '2026-12-06T10:00:00.000Z', isAggregator: (id: string) => id === 'hn' };
  for (let i = 1; i <= 5; i++) {
    upsertArticle(db, { url: `https://news.test/${i}`, title: `News ${i}`, sourceId: 'the_verge', publishedAt: '2026-12-05T10:00:00Z', snippet: `Résumé ${i}` }, opts);
  }
  upsertArticle(db, { url: 'https://github.com/acme/tool', title: 'acme/tool', sourceId: 'github_search', publishedAt: '2026-11-20T10:00:00Z', stars: 900 }, opts);
  upsertArticle(db, { url: 'https://arxiv.org/abs/2612.00001', title: 'Un papier', sourceId: 'hf_papers', feed: 'paper', publishedAt: '2026-12-04T00:00:00Z', upvotes: 120 }, opts);
  upsertArticle(db, { url: 'https://news.test/old', title: 'Vieux', sourceId: 'the_verge', publishedAt: '2026-11-01T10:00:00Z' }, opts);
  return db;
}

const idOf = (req: LlmRequest, title: string) => Number(req.prompt.match(new RegExp(`\\[(\\d+)\\] ${title}`))![1]);

describe('composeDraft (LLM mocké, sans réseau)', () => {
  it('enchaîne les 6 étapes et applique lint et réécriture', async () => {
    const db = seed();
    const config = testConfig();
    const llm = new MockLlm({
      shortlist: () => ({ keep: [] }),
      select: (req) => ({
        items: [
          { section: 'news', article_ids: [idOf(req, 'News 1')], slot: 'exploit', theme: 'llm', kind: 'launch', links: [{ label: 'Annonce', url: 'https://news.test/1' }], obvious: false, why: 'gros sujet' },
          { section: 'news', article_ids: [idOf(req, 'News 2')], slot: 'exploit', theme: 'security', kind: 'incident', links: [{ label: 'Article', url: 'https://news.test/2' }], obvious: false, why: '' },
          { section: 'news', article_ids: [idOf(req, 'News 3')], slot: 'exploit', theme: 'hardware', kind: 'launch', links: [{ label: 'Article', url: 'https://news.test/3' }], obvious: false, why: '' },
          { section: 'repo', article_ids: [idOf(req, 'acme/tool')], slot: 'exploit', theme: 'dev_tools', kind: 'repo', links: [{ label: 'Repo', url: 'https://github.com/acme/tool' }], obvious: false, why: '' },
        ],
        skipped: [{ section: 'paper', reason: 'rien d’expliquable en 4 phrases' }],
        reserve: { news: [idOf(req, 'News 4')], repo: [], paper: [] },
      }),
      write: (req) => {
        expect(req.system).toMatch(/Regardez surtout R1-Zero/); // exemples du bureau injectés
        expect(req.prompt).toMatch(/entraîné sur des traces réelles/); // texte complet extrait
        return {
          items: [
            { index: 0, angle: 'méthode', title: 'Le modèle sort', body: 'Le modèle — enfin — est publié. Le détail tient aux données.' },
            { index: 1, angle: 'a', title: 'Une faille', body: 'Une faille touche 3 versions. Le correctif est sorti hier.' },
            { index: 2, angle: 'a', title: 'Une puce', body: 'La puce grave en 2 nm. Je reste prudent sur les chiffres maison.' },
            { index: 3, angle: 'a', title: 'acme/tool, un outil en Rust', body: 'Il remplace trois outils. Un outil révolutionnaire pour vos projets.' },
          ],
        };
      },
      critic: () => ({ items: [{ index: 0, problems: [], corrected_title: '', corrected_body: '' }] }),
      rewrite: (req) => {
        expect(req.prompt).toMatch(/item 4 : corps : expression interdite \("révolutionnaire"\)/);
        return { items: [{ index: 3, title: 'acme/tool, un outil en Rust', body: 'Il remplace trois outils, avec un cache global.' }] };
      },
      hook: (_req, n) => ({ hook: n === 0 ? 'Cette semaine, une puce.' : 'Une puce gravée en 2 nm, et des chiffres à vérifier.' }),
    });
    const fetch = fakeFetch({
      'https://news.test/': (url: string) => page(`Page ${url}`),
      'https://api.github.com/repos/acme/tool/readme': '# acme/tool\n\n![badge](x)\nUn outil en Rust qui remplace trois outils.',
    });

    const resolve = (async () => [{ address: '93.184.216.34', family: 4 }]) as never;
    const draft = await composeDraft({ db, config, llm, clock: clockAt('2026-12-07T09:00:00'), fetch, resolve });

    expect(draft.isoWeek).toBe('2026-W50');
    expect(draft.items.map((i) => i.section)).toEqual(['news', 'news', 'news', 'repo']);
    expect(draft.items[0]!.body).toBe('Le modèle, enfin, est publié. Le détail tient aux données.');
    expect(draft.items[3]!.body).toBe('Il remplace trois outils, avec un cache global.');
    expect(draft.hook).toBe('Une puce gravée en 2 nm, et des chiffres à vérifier.');
    expect(llm.count('hook')).toBe(2);
    expect(draft.skipped).toEqual([{ section: 'paper', reason: 'rien d’expliquable en 4 phrases' }]);
    expect(draft.stats.candidates).toEqual({ news: 5, paper: 1, repo: 1 });
    expect(draft.stats.fulltext.ok).toBe(4);
    expect(draft.warnings).toEqual([]);
    // Le shortlist n'est pas appelé quand il y a moins de candidats que de places.
    expect(llm.count('shortlist:news')).toBe(0);

    const messages = renderPublication(draft);
    expect(messages[0]).toBe('🗞️ Tech News · semaine du 7 décembre\nUne puce gravée en 2 nm, et des chiffres à vérifier.');
    expect(messages[4]).toBe('*Repo de la semaine : acme/tool, un outil en Rust*\nIl remplace trois outils, avec un cache global.\n🔗 https://github.com/acme/tool');
    expect(renderConsole(draft)).toMatch(/Rubrique sautée : Paper de la semaine : rien d’expliquable/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM editions').get()).toEqual({ n: 0 }); // rien n'est écrit
  });
});

describe('rendu des messages', () => {
  it('donne un libellé à chaque lien quand il y en a plusieurs', () => {
    const msg = renderItemMessage({
      section: 'news', slot: 'exploit', theme: 'llm', kind: 'launch', articleIds: [1], angle: '', title: 'T', body: 'B',
      links: [{ label: 'Annonce', url: 'https://a' }, { label: 'Discussion HN', url: 'https://hn' }],
    });
    expect(msg).toBe('*T*\nB\n🔗 Annonce : https://a\n🔗 Discussion HN : https://hn');
  });
});
