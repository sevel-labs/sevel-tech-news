import { z } from 'zod';
import { log } from '../logger.js';
import { httpJson, truncate, type FetchLike } from '../util/http.js';
import { classifyUrl, githubRepoFromUrl } from './normalize.js';
import type { Collector, RawItem } from './types.js';

const API = 'https://api.github.com';

const RepoSchema = z.object({
  full_name: z.string(),
  html_url: z.string(),
  description: z.string().nullish(),
  stargazers_count: z.number(),
  created_at: z.string(),
  language: z.string().nullish(),
  topics: z.array(z.string()).nullish(),
  fork: z.boolean().nullish(),
  archived: z.boolean().nullish(),
});
type Repo = z.infer<typeof RepoSchema>;

function headers(token?: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export function repoSnippet(r: Repo): string {
  const parts = [r.description ?? ''];
  if (r.language) parts.push(`Langage : ${r.language}.`);
  if (r.topics?.length) parts.push(`Topics : ${r.topics.slice(0, 8).join(', ')}.`);
  return truncate(parts.filter(Boolean).join(' '), 600);
}

/**
 * Repos créés dans les `max_age_days` derniers jours, triés par étoiles.
 * La requête porte toujours sur toute la période : rien à rattraper après une extinction.
 */
export const collectGithub: Collector = async (source, ctx) => {
  const maxAge = source.max_age_days ?? 30;
  const minStars = source.min_stars ?? 200;
  const since = ctx.now.minus({ days: maxAge }).toUTC().toISODate();
  const q = `created:>${since} stars:>${minStars} fork:false archived:false`;
  const params = new URLSearchParams({ q, sort: 'stars', order: 'desc', per_page: '50' });
  const data = z
    .object({ items: z.array(RepoSchema) })
    .parse(await httpJson(`${API}/search/repositories?${params}`, { fetch: ctx.fetch, headers: headers(ctx.githubToken) }));

  const items: RawItem[] = data.items.map((r) => ({
    url: r.html_url,
    title: r.full_name,
    sourceId: source.id,
    feed: 'repo',
    snippet: repoSnippet(r),
    publishedAt: r.created_at,
    stars: r.stargazers_count,
    meta: { language: r.language ?? null, created_at: r.created_at },
  }));
  return { items, warnings: [] };
};

/**
 * Complète description et étoiles des repos repérés dans d'autres sources (liens github.com).
 * Sans jeton, l'API GitHub autorise 60 requêtes par heure : on plafonne.
 */
export async function enrichGithubRepos(
  items: RawItem[],
  opts: { fetch?: FetchLike; token?: string; max?: number },
): Promise<void> {
  // Repos repérés dans un flux RSS, ou stories HN qui pointent vers la racine d'un repo.
  const todo = items.filter(
    (i) => i.meta?.needs_github_enrichment || (i.stars == null && classifyUrl(i.url) === 'repo'),
  );
  const max = opts.max ?? (opts.token ? 100 : 25);
  for (const item of todo.slice(0, max)) {
    const gh = githubRepoFromUrl(item.url);
    if (!gh) continue;
    try {
      const r = RepoSchema.parse(
        await httpJson(`${API}/repos/${gh.owner}/${gh.repo}`, { fetch: opts.fetch, headers: headers(opts.token), retries: 0 }),
      );
      // Pour une story HN, on garde son titre (plus parlant que owner/repo).
      if (item.meta?.needs_github_enrichment) item.title = r.full_name;
      item.url = r.html_url;
      item.stars = r.stargazers_count;
      item.snippet = truncate(`${repoSnippet(r)} ${item.snippet ?? ''}`.trim(), 600);
      item.meta = { ...item.meta, language: r.language ?? null, created_at: r.created_at };
    } catch (err) {
      log.debug({ url: item.url, err: (err as Error).message }, 'enrichissement GitHub impossible');
    }
  }
  for (const item of todo) {
    if (item.meta) delete item.meta.needs_github_enrichment;
  }
}
