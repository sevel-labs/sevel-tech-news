import { z } from 'zod';
import { llmJson, LlmError, type LlmClient } from '../llm/index.js';
import { log } from '../logger.js';
import { loadPrompt } from './prompts.js';
import type { DraftItem } from './types.js';
import { SECTION_LABEL } from './write.js';

// Champs toujours présents (chaînes vides plutôt que null) : plus robuste avec les deux fournisseurs.
export const CriticSchema = z.object({
  items: z.array(
    z.object({
      index: z.number().int(),
      problems: z.array(z.object({ quote: z.string(), rule: z.number().int(), issue: z.string() })),
      corrected_title: z.string(),
      corrected_body: z.string(),
    }),
  ),
});

export interface CriticNote {
  /** Index de l'item (0-based). */
  item: number;
  quote: string;
  rule: number;
  issue: string;
  /** La citation se retrouve-t-elle mot pour mot dans le texte relu ? */
  verbatim: boolean;
}

export interface CriticResult {
  items: DraftItem[];
  notes: CriticNote[];
  /** false si la relecture a échoué : les items de l'étape 3 sont gardés tels quels. */
  ok: boolean;
}

export function buildCriticPrompt(items: DraftItem[]): string {
  return items
    .map((it, i) => `<item index="${i}" type="${SECTION_LABEL[it.section]}">\nTitre : ${it.title}\nCorps : ${it.body}\n</item>`)
    .join('\n\n');
}

/** Applique la sortie de la relecture : seuls les items avec des problèmes relevés sont remplacés. */
export function applyCritic(items: DraftItem[], out: z.infer<typeof CriticSchema>): CriticResult {
  const notes: CriticNote[] = [];
  const next = items.map((it, i) => {
    const r = out.items.find((x) => x.index === i);
    if (!r || !r.problems.length) return it;
    for (const p of r.problems) {
      notes.push({ item: i, quote: p.quote, rule: p.rule, issue: p.issue, verbatim: `${it.title}\n${it.body}`.includes(p.quote) });
    }
    const title = r.corrected_title.trim();
    const body = r.corrected_body.trim().replace(/\s*\n+\s*/g, ' ');
    if (!title || !body) return it;
    return { ...it, title, body };
  });
  return { items: next, notes, ok: true };
}

/** Étape 4 : relecture anti-tics par le petit modèle. En cas d'échec, on garde la version de l'étape 3. */
export async function criticPass(llm: LlmClient, items: DraftItem[]): Promise<CriticResult> {
  try {
    const out = await llmJson(
      llm,
      { role: 'critic', label: 'critic', system: loadPrompt('critic'), prompt: buildCriticPrompt(items), maxTokens: 12_000 },
      CriticSchema,
    );
    return applyCritic(items, out);
  } catch (err) {
    if (!(err instanceof LlmError)) throw err;
    log.warn({ err: err.message }, 'relecture en échec : version de la rédaction conservée');
    return { items, notes: [], ok: false };
  }
}
