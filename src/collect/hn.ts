import { DateTime } from 'luxon';
import { z } from 'zod';
import { httpJson, stripHtml, truncate } from '../util/http.js';
import type { Collector, RawItem } from './types.js';

const ALGOLIA = 'https://hn.algolia.com/api/v1/search_by_date';
const HITS_PER_PAGE = 500;
const MAX_PAGES = 20;

/**
 * Les points d'une story montent pendant un ou deux jours : on réinterroge toujours au moins
 * les 48 dernières heures, pour attraper les stories qui ont passé le seuil après la dernière collecte.
 */
export const HN_MIN_LOOKBACK_HOURS = 48;

const HitSchema = z.object({
  objectID: z.string(),
  title: z.string().nullish(),
  url: z.string().nullish(),
  points: z.number().nullish(),
  num_comments: z.number().nullish(),
  created_at_i: z.number(),
  story_text: z.string().nullish(),
});
const ResponseSchema = z.object({ hits: z.array(HitSchema), nbPages: z.number(), page: z.number() });

export function hnItemUrl(id: string): string {
  return `https://news.ycombinator.com/item?id=${id}`;
}

export const collectHn: Collector = async (source, ctx) => {
  const minPoints = source.min_points ?? 150;
  const tag = source.hn_tag ?? 'story';
  const start = DateTime.min(ctx.windowStart, ctx.now.minus({ hours: HN_MIN_LOOKBACK_HOURS }));
  const since = Math.floor(start.toSeconds());
  const items: RawItem[] = [];

  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({
      tags: tag,
      numericFilters: `created_at_i>${since},points>${minPoints}`,
      hitsPerPage: String(HITS_PER_PAGE),
      page: String(page),
    });
    const data = ResponseSchema.parse(await httpJson(`${ALGOLIA}?${params}`, { fetch: ctx.fetch }));
    for (const h of data.hits) {
      if (!h.title) continue;
      const discussion = hnItemUrl(h.objectID);
      items.push({
        // Story sans lien (Ask HN…) : l'article est la discussion elle-même.
        url: h.url || discussion,
        title: h.title,
        sourceId: source.id,
        snippet: h.story_text ? truncate(stripHtml(h.story_text), 600) : null,
        publishedAt: DateTime.fromSeconds(h.created_at_i, { zone: 'utc' }).toISO()!,
        hnPoints: h.points ?? null,
        hnComments: h.num_comments ?? null,
        hnUrl: discussion,
      });
    }
    if (page + 1 >= data.nbPages) break;
  }
  return { items, warnings: [] };
};
