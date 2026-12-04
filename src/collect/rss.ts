import { DateTime } from 'luxon';
import Parser from 'rss-parser';
import { httpText, stripHtml, truncate } from '../util/http.js';
import { githubRepoFromUrl } from './normalize.js';
import type { Collector, RawItem } from './types.js';

type Item = Parser.Item & { 'content:encoded'?: string; summary?: string; published?: string; updated?: string };

const parser = new Parser<Record<string, never>, Item>({
  customFields: { item: ['content:encoded', 'summary', 'published', 'updated'] },
});

const SNIPPET_MAX = 600;

function itemDate(it: Item): DateTime | null {
  for (const raw of [it.isoDate, it.pubDate, it.published, it.updated]) {
    if (!raw) continue;
    let dt = DateTime.fromISO(raw, { zone: 'utc' });
    if (!dt.isValid) dt = DateTime.fromRFC2822(raw, { zone: 'utc' });
    if (!dt.isValid) dt = DateTime.fromJSDate(new Date(raw), { zone: 'utc' });
    if (dt.isValid) return dt;
  }
  return null;
}

/** Liens github.com/<owner>/<repo> présents dans le HTML d'une entrée. */
export function extractGithubRepoUrls(html: string): string[] {
  const found = new Map<string, string>();
  for (const m of html.matchAll(/https?:\/\/(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+/gi)) {
    const gh = githubRepoFromUrl(m[0]);
    if (!gh) continue;
    const key = `${gh.owner}/${gh.repo}`.toLowerCase();
    if (!found.has(key)) found.set(key, `https://github.com/${gh.owner}/${gh.repo}`);
  }
  return [...found.values()];
}

export const collectRss: Collector = async (source, ctx) => {
  if (!source.url) throw new Error(`source ${source.id} sans url`);
  const xml = await httpText(source.url, { fetch: ctx.fetch });
  const feed = await parser.parseString(xml);
  const items: RawItem[] = [];
  const warnings: string[] = [];
  let oldest: DateTime | null = null;

  for (const it of feed.items) {
    const date = itemDate(it);
    if (!date || !it.link || !it.title) continue;
    if (!oldest || date < oldest) oldest = date;
    if (date < ctx.windowStart || date > ctx.now.plus({ hours: 1 })) continue;

    const html = it['content:encoded'] ?? it.content ?? it.summary ?? '';
    const text = it.contentSnippet || stripHtml(html);
    items.push({
      url: it.link,
      title: stripHtml(it.title),
      sourceId: source.id,
      snippet: text ? truncate(text, SNIPPET_MAX) : null,
      publishedAt: date.toISO()!,
    });

    // Liens github.com repérés dans l'entrée : candidats pour le "Repo de la semaine".
    for (const repoUrl of extractGithubRepoUrls(html)) {
      const gh = githubRepoFromUrl(repoUrl)!;
      items.push({
        url: repoUrl,
        title: `${gh.owner}/${gh.repo}`,
        sourceId: source.id,
        feed: 'repo',
        snippet: truncate(`Repéré dans « ${stripHtml(it.title)} »`, SNIPPET_MAX),
        publishedAt: date.toISO()!,
        meta: { needs_github_enrichment: true, found_in: it.link },
      });
    }
  }

  // Le flux ne remonte pas assez loin pour couvrir la fenêtre : des articles ont pu être manqués.
  if (!ctx.firstRun && oldest && oldest > ctx.windowStart && feed.items.length > 0) {
    warnings.push(`gap_detected: plus ancienne entrée ${oldest.toISO()} > début de fenêtre ${ctx.windowStart.toISO()}`);
  }
  return { items, warnings };
};
