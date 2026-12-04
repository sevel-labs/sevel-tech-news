import { describe, expect, it } from 'vitest';
import type { SourceConfig } from '../src/config.js';
import { isCollectDue, runCollect, windowStartFor } from '../src/collect/index.js';
import { purgeOldArticles, upsertArticle, type ArticleRow } from '../src/collect/store.js';
import { getState } from '../src/db/db.js';
import { clockAt, fakeFetch, testConfig, testDb, ZONE } from './helpers.js';

const isAggregator = (id: string) => id === 'hn';
const opts = { fetchedAt: '2026-12-04T10:00:00.000Z', isAggregator };

function all(db: ReturnType<typeof testDb>): ArticleRow[] {
  return db.prepare('SELECT * FROM articles ORDER BY id').all() as ArticleRow[];
}

describe('upsertArticle et fusion des signaux HN', () => {
  it('greffe points et discussion HN sur un article déjà connu', () => {
    const db = testDb();
    upsertArticle(db, { url: 'https://openai.com/index/x/?utm_source=rss', title: 'Annonce X', sourceId: 'openai_news', publishedAt: '2026-12-01T10:00:00Z', snippet: 'Le texte' }, opts);
    const r = upsertArticle(db, { url: 'https://openai.com/index/x', title: 'X (HN)', sourceId: 'hn', publishedAt: '2026-12-01T12:00:00Z', hnPoints: 300, hnComments: 120, hnUrl: 'https://news.ycombinator.com/item?id=1' }, opts);
    expect(r).toBe('updated');
    const [a] = all(db);
    expect(all(db)).toHaveLength(1);
    expect(a).toMatchObject({ title: 'Annonce X', source_id: 'openai_news', hn_points: 300, hn_comments: 120, hn_url: 'https://news.ycombinator.com/item?id=1', snippet: 'Le texte' });
  });

  it('reprend titre et source primaire quand HN est arrivé en premier', () => {
    const db = testDb();
    upsertArticle(db, { url: 'https://mistral.ai/news/y', title: 'Y on HN', sourceId: 'hn', publishedAt: '2026-12-02T12:00:00Z', hnPoints: 200 }, opts);
    upsertArticle(db, { url: 'https://mistral.ai/news/y/', title: 'Introducing Y', sourceId: 'mistral_news', publishedAt: '2026-12-02T09:00:00Z', snippet: 'Y est…' }, opts);
    expect(all(db)[0]).toMatchObject({ title: 'Introducing Y', source_id: 'mistral_news', hn_points: 200, published_at: '2026-12-02T09:00:00.000Z' });
  });

  it('garde le maximum des points quand une story est revue', () => {
    const db = testDb();
    upsertArticle(db, { url: 'https://a.com/1', title: 'A', sourceId: 'hn', publishedAt: '2026-12-02T12:00:00Z', hnPoints: 400 }, opts);
    upsertArticle(db, { url: 'https://a.com/1', title: 'A', sourceId: 'hn', publishedAt: '2026-12-02T12:00:00Z', hnPoints: 160 }, opts);
    expect(all(db)[0]!.hn_points).toBe(400);
  });

  it('classe le flux d’après l’URL', () => {
    const db = testDb();
    upsertArticle(db, { url: 'https://arxiv.org/pdf/2402.17764v1', title: 'BitNet', sourceId: 'hn', publishedAt: '2026-12-02T12:00:00Z' }, opts);
    upsertArticle(db, { url: 'https://github.com/astral-sh/uv', title: 'uv', sourceId: 'hn', publishedAt: '2026-12-02T12:00:00Z' }, opts);
    upsertArticle(db, { url: 'https://ex.com/news', title: 'News', sourceId: 'hn', publishedAt: '2026-12-02T12:00:00Z' }, opts);
    expect(all(db).map((a) => a.feed)).toEqual(['paper', 'repo', 'news']);
  });

  it('ignore une entrée sans URL valide ou sans date', () => {
    const db = testDb();
    expect(upsertArticle(db, { url: 'ftp://x', title: 'x', sourceId: 'hn', publishedAt: '2026-12-02T12:00:00Z' }, opts)).toBe('skipped');
    expect(upsertArticle(db, { url: 'https://x.com', title: 'x', sourceId: 'hn', publishedAt: 'hier' }, opts)).toBe('skipped');
  });

  it('purge les articles de plus de 60 jours et leur swap_pool', () => {
    const db = testDb();
    upsertArticle(db, { url: 'https://old.com', title: 'old', sourceId: 'hn', publishedAt: '2026-09-01T00:00:00Z' }, opts);
    upsertArticle(db, { url: 'https://new.com', title: 'new', sourceId: 'hn', publishedAt: '2026-12-01T00:00:00Z' }, opts);
    db.prepare('INSERT INTO swap_pool (edition_id, section, article_id, rank) VALUES (1, ?, 1, 0)').run('news');
    expect(purgeOldArticles(db, '2026-10-05T00:00:00.000Z')).toBe(1);
    expect(all(db).map((a) => a.title)).toEqual(['new']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM swap_pool').get()).toEqual({ n: 0 });
  });
});

// --- Orchestration ---------------------------------------------------------

const rssSource: SourceConfig = { id: 'blog', type: 'rss', url: 'https://blog.test/feed', priority: 1, lang: 'en', feeds: ['news'], enabled: true };
const hnSource: SourceConfig = { id: 'hn', type: 'hn', hn_tag: 'story', min_points: 150, priority: 1, lang: 'en', feeds: ['news'], enabled: true };

function rss(items: { title: string; link: string; date: string }[]): string {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title>${items
    .map((i) => `<item><title>${i.title}</title><link>${i.link}</link><pubDate>${new Date(i.date).toUTCString()}</pubDate><description>Résumé de ${i.title}</description></item>`)
    .join('')}</channel></rss>`;
}

describe('runCollect', () => {
  it('couvre 7 jours au premier lancement, puis repart de la dernière collecte moins 2 h', async () => {
    const db = testDb();
    const config = { ...testConfig(), sources: [rssSource] };
    const clock = clockAt('2026-12-07T10:00:00');
    const fetch = fakeFetch({
      'https://blog.test/feed': rss([
        { title: 'Récent', link: 'https://blog.test/a', date: '2026-12-06T10:00:00Z' },
        { title: 'Trop vieux', link: 'https://blog.test/b', date: '2026-11-20T10:00:00Z' },
      ]),
    });
    const stats = await runCollect({ db, config, clock, fetch });
    expect(stats.sources[0]).toMatchObject({ ok: true, inserted: 1, warnings: [] });
    expect(all(db).map((a) => a.title)).toEqual(['Récent']);

    expect(isCollectDue(db, clock.now(), ZONE)).toBe(false);
    clock.advance({ hours: 7 });
    expect(isCollectDue(db, clock.now(), ZONE)).toBe(true);
    expect(windowStartFor(db, 'blog', clock.now(), ZONE).toISO()).toBe('2026-12-07T08:00:00.000+01:00');
  });

  it('signale gap_detected quand le flux ne remonte pas jusqu’au début de la fenêtre', async () => {
    const db = testDb();
    const config = { ...testConfig(), sources: [rssSource] };
    const clock = clockAt('2026-12-01T10:00:00');
    const fetch = fakeFetch({ 'https://blog.test/feed': rss([{ title: 'A', link: 'https://blog.test/a', date: '2026-12-01T08:00:00Z' }]) });
    await runCollect({ db, config, clock, fetch });

    // PC éteint 5 jours : le flux ne contient que les entrées des dernières heures.
    clock.advance({ days: 5 });
    const fetch2 = fakeFetch({ 'https://blog.test/feed': rss([{ title: 'B', link: 'https://blog.test/b', date: '2026-12-06T07:00:00Z' }]) });
    const stats = await runCollect({ db, config, clock, fetch: fetch2 });
    expect(stats.sources[0]!.warnings[0]).toMatch(/^gap_detected/);
  });

  it('n’avance pas la fenêtre d’une source en échec', async () => {
    const db = testDb();
    const config = { ...testConfig(), sources: [rssSource] };
    const clock = clockAt('2026-12-07T10:00:00');
    const stats = await runCollect({ db, config, clock, fetch: fakeFetch({}) });
    expect(stats.sources[0]).toMatchObject({ ok: false });
    expect(getState(db, 'last_collect_at:blog')).toBeUndefined();
    expect(getState(db, 'last_collect_at')).toBeUndefined();
  });

  it('interroge HN sur toute la fenêtre de rattrapage, et au moins 48 h', async () => {
    const db = testDb();
    const config = { ...testConfig(), sources: [hnSource] };
    const clock = clockAt('2026-12-07T10:00:00');
    const seen: string[] = [];
    const fetch = fakeFetch({
      'https://hn.algolia.com/': (url: string) => {
        seen.push(decodeURIComponent(url));
        return { hits: [{ objectID: '42', title: 'Story', url: 'https://ex.com/s', points: 300, num_comments: 80, created_at_i: 1796500000 }], nbPages: 1, page: 0 };
      },
    });
    await runCollect({ db, config, clock, fetch });
    const firstSince = Number(seen[0]!.match(/created_at_i>(\d+)/)![1]);
    expect(firstSince).toBe(Math.floor(clock.now().minus({ days: 7 }).toSeconds()));
    expect(seen[0]).toContain('points>150');

    clock.advance({ hours: 7 });
    await runCollect({ db, config, clock, fetch });
    const secondSince = Number(seen[1]!.match(/created_at_i>(\d+)/)![1]);
    expect(secondSince).toBe(Math.floor(clock.now().minus({ hours: 48 }).toSeconds()));
    expect(all(db)[0]).toMatchObject({ hn_points: 300, hn_comments: 80, hn_url: 'https://news.ycombinator.com/item?id=42' });
  });
});
