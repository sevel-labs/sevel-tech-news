import { DateTime } from 'luxon';
import { z } from 'zod';
import { httpJson, truncate } from '../util/http.js';
import type { Collector, RawItem } from './types.js';

const API = 'https://huggingface.co/api/daily_papers';

/** Les upvotes montent pendant quelques jours : on revisite toujours au moins les 3 derniers jours. */
export const HF_MIN_LOOKBACK_DAYS = 3;

const EntrySchema = z.object({
  paper: z.object({
    id: z.string(),
    title: z.string(),
    summary: z.string().nullish(),
    upvotes: z.number().nullish(),
    publishedAt: z.string().nullish(),
    submittedOnDailyAt: z.string().nullish(),
    githubRepo: z.string().nullish(),
    githubStars: z.number().nullish(),
    projectPage: z.string().nullish(),
  }),
  publishedAt: z.string().nullish(),
  numComments: z.number().nullish(),
});
const ResponseSchema = z.array(EntrySchema);

/** Jours (UTC, AAAA-MM-JJ) de `start` à `end` inclus. */
export function daysBetween(start: DateTime, end: DateTime): string[] {
  const days: string[] = [];
  let d = start.toUTC().startOf('day');
  const last = end.toUTC().startOf('day');
  while (d <= last) {
    days.push(d.toISODate()!);
    d = d.plus({ days: 1 });
  }
  return days;
}

export const collectHfPapers: Collector = async (source, ctx) => {
  const start = DateTime.min(ctx.windowStart, ctx.now.minus({ days: HF_MIN_LOOKBACK_DAYS }));
  const items: RawItem[] = [];
  const warnings: string[] = [];

  for (const day of daysBetween(start, ctx.now)) {
    let entries: z.infer<typeof ResponseSchema>;
    try {
      entries = ResponseSchema.parse(await httpJson(`${API}?date=${day}&limit=100`, { fetch: ctx.fetch }));
    } catch (err) {
      warnings.push(`jour ${day} ignoré : ${(err as Error).message}`);
      continue;
    }
    for (const e of entries) {
      const p = e.paper;
      const published = p.submittedOnDailyAt ?? e.publishedAt ?? p.publishedAt ?? `${day}T00:00:00Z`;
      items.push({
        url: `https://arxiv.org/abs/${p.id}`,
        title: p.title.replace(/\s+/g, ' ').trim(),
        sourceId: source.id,
        feed: 'paper',
        snippet: p.summary ? truncate(p.summary.replace(/\s+/g, ' ').trim(), 1200) : null,
        publishedAt: published,
        upvotes: p.upvotes ?? null,
        meta: {
          hf_url: `https://huggingface.co/papers/${p.id}`,
          ...(p.githubRepo ? { github_repo: p.githubRepo, github_stars: p.githubStars ?? null } : {}),
          ...(p.projectPage ? { project_page: p.projectPage } : {}),
        },
      });
    }
  }
  return { items, warnings };
};
