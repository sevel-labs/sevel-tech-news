import { z } from 'zod';
import type { Feed } from '../config.js';
import { llmJson, type LlmClient } from '../llm/index.js';
import { log } from '../logger.js';
import { truncate } from '../util/http.js';
import type { Candidate } from './candidates.js';
import { loadPrompt } from './prompts.js';

export const SHORTLIST_SIZE: Record<Feed, number> = { news: 30, paper: 8, repo: 8 };

const FEED_LABEL: Record<Feed, string> = {
  news: 'news',
  paper: 'papiers de recherche',
  repo: 'repos open source',
};

const FEED_RULES: Record<Feed, string> = {
  news: '5. Varie les sujets : IA/ML en majorité, mais garde aussi du dev, du hardware, de la sécurité, du business tech et de la science.',
  paper: "5. Un bon papier pour ces lecteurs a une idée centrale qu'on peut expliquer simplement, et un résultat qui compte.",
  repo: '5. Un bon repo est utilisable ou instructif pour un étudiant : un outil à essayer, une implémentation à lire. Évite les listes de liens ("awesome-…"), les dépôts vides et les outils réservés aux entreprises.',
};

export const ShortlistSchema = z.object({ keep: z.array(z.number().int()) });

export function describeCandidate(c: Candidate, snippetMax = 220): string {
  const signals = [
    c.hn_points != null ? `HN ${c.hn_points} pts` : '',
    c.upvotes != null ? `HF ${c.upvotes} upvotes` : '',
    c.stars != null ? `${c.stars} étoiles` : '',
  ].filter(Boolean);
  return [
    `[${c.id}] ${c.title}`,
    `  source: ${c.source_id} | ${c.published_at.slice(0, 10)}${signals.length ? ' | ' + signals.join(', ') : ''}`,
    c.snippet ? `  ${truncate(c.snippet, snippetMax)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Étape 1 : tri d'un flux par le petit modèle. Renvoie les candidats gardés, dans l'ordre du modèle. */
export async function shortlistFeed(llm: LlmClient, feed: Feed, cands: Candidate[]): Promise<Candidate[]> {
  const keep = SHORTLIST_SIZE[feed];
  if (cands.length <= keep) return cands;
  const byId = new Map(cands.map((c) => [c.id, c]));
  const res = await llmJson(
    llm,
    {
      role: 'shortlist',
      label: `shortlist:${feed}`,
      system: loadPrompt('shortlist', { FEED_LABEL: FEED_LABEL[feed], KEEP: keep, FEED_RULES: FEED_RULES[feed] }),
      prompt: `Candidats (${cands.length}) :\n\n${cands.map((c) => describeCandidate(c)).join('\n')}`,
      // Large : sur certains modèles, la réflexion interne consomme aussi ce budget.
      maxTokens: 8_000,
    },
    ShortlistSchema,
  );
  const kept: Candidate[] = [];
  for (const id of res.keep) {
    const c = byId.get(id);
    if (c && !kept.includes(c)) kept.push(c);
  }
  const unknown = res.keep.filter((id) => !byId.has(id));
  if (unknown.length) log.warn({ feed, unknown }, 'shortlist : ids inconnus ignorés');
  return kept.slice(0, keep);
}
