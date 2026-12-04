import { z } from 'zod';
import type { ArticleRow } from '../collect/store.js';
import type { FullText } from '../collect/fulltext.js';
import { llmJson, LlmOutputError, type LlmClient } from '../llm/index.js';
import { truncate } from '../util/http.js';
import { loadPrompt } from './prompts.js';
import type { SelectedItem } from './select.js';
import type { DraftItem, Section } from './types.js';

export const SECTION_LABEL: Record<Section, string> = {
  news: 'News',
  repo: 'Repo de la semaine',
  paper: 'Paper de la semaine',
};

/** Budget de texte source par item : l'article principal d'abord, les autres en complément. */
const MAIN_SOURCE_CHARS = 7_000;
const EXTRA_SOURCE_CHARS = 1_500;

export const WriteSchema = z.object({
  items: z.array(z.object({ index: z.number().int(), angle: z.string(), title: z.string(), body: z.string() })),
});

export interface ItemSources {
  item: SelectedItem;
  articles: ArticleRow[];
  /** Texte complet par id d'article (absent si l'extraction a échoué). */
  fulltexts: Map<number, FullText>;
}

export function renderSources(src: ItemSources): string {
  return src.articles
    .map((a, i) => {
      const ft = src.fulltexts.get(a.id);
      const body = ft?.text ?? a.snippet ?? '(pas de texte disponible, seulement le titre)';
      const signals = [
        a.hn_points != null ? `${a.hn_points} points et ${a.hn_comments ?? 0} commentaires sur Hacker News` : '',
        a.upvotes != null ? `${a.upvotes} upvotes sur Hugging Face` : '',
        a.stars != null ? `${a.stars} étoiles GitHub` : '',
      ].filter(Boolean);
      return [
        `<source n="${i + 1}" origine="${a.source_id}" date="${a.published_at.slice(0, 10)}">`,
        `Titre : ${a.title}`,
        `URL : ${a.url}`,
        signals.length ? `Signaux : ${signals.join(', ')}` : '',
        `Texte${ft?.text ? '' : ' (extrait court)'} :`,
        truncate(body, i === 0 ? MAIN_SOURCE_CHARS : EXTRA_SOURCE_CHARS),
        '</source>',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n');
}

export function buildWritePrompt(sources: ItemSources[]): string {
  const blocks = sources.map((s, i) => {
    const it = s.item;
    return [
      `### Item ${i} : ${SECTION_LABEL[it.section]}${it.slot === 'explore' ? ' (slot explore : sujet inhabituel pour le groupe)' : ''}`,
      `Tags : ${it.theme} / ${it.kind}. Raison de la sélection : ${it.why}`,
      renderSources(s),
    ].join('\n');
  });
  return [
    `Rédige les ${sources.length} items suivants. Dans ta réponse, "index" reprend le numéro de l'item.`,
    ...blocks,
  ].join('\n\n');
}

/** Étape 3 : rédaction de tous les items en un seul appel. */
export async function writeItems(llm: LlmClient, sources: ItemSources[], examples: string): Promise<DraftItem[]> {
  const out = await llmJson(
    llm,
    {
      role: 'writer',
      label: 'write',
      system: loadPrompt('write', { EXAMPLES: examples }),
      prompt: buildWritePrompt(sources),
      maxTokens: 16_000,
    },
    WriteSchema,
  );
  return sources.map((s, i) => {
    const w = out.items.find((x) => x.index === i);
    if (!w) throw new LlmOutputError(`rédaction : item ${i} manquant`, JSON.stringify(out));
    return {
      section: s.item.section,
      slot: s.item.slot,
      theme: s.item.theme,
      kind: s.item.kind,
      articleIds: s.item.articleIds,
      links: s.item.links,
      angle: w.angle.trim(),
      title: w.title.trim(),
      body: w.body.trim().replace(/\s*\n+\s*/g, ' '),
    };
  });
}
