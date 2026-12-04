import { z } from 'zod';
import { llmJson, LlmError, type LlmClient } from '../llm/index.js';
import { log } from '../logger.js';
import { formatIssue, lintItems, replaceEmDashes, type BlacklistRule, type LintIssue } from './lint.js';
import { loadPrompt } from './prompts.js';
import type { DraftItem } from './types.js';
import { SECTION_LABEL } from './write.js';

export const RewriteSchema = z.object({
  items: z.array(z.object({ index: z.number().int(), title: z.string(), body: z.string() })),
});

export interface LintFixResult {
  items: DraftItem[];
  /** Problèmes restants, signalés au bureau. */
  remaining: LintIssue[];
  /** Problèmes relevés avant la réécriture. */
  initial: LintIssue[];
}

/**
 * Étape 5 : lint, puis en cas d'échec un seul appel de réécriture ciblé. Les tirets cadratins restants
 * sont remplacés par une virgule ; les autres problèmes restants sont renvoyés pour le DM au bureau.
 */
export async function lintAndFix(llm: LlmClient, items: DraftItem[], blacklist: BlacklistRule[]): Promise<LintFixResult> {
  const initial = lintItems(items, blacklist);
  let current = items;
  if (initial.length) {
    const flagged = new Set(initial.map((i) => i.target as number));
    const prompt = [
      'Items :',
      ...items.map((it, i) => `<item index="${i}" type="${SECTION_LABEL[it.section]}">\nTitre : ${it.title}\nCorps : ${it.body}\n</item>`),
      'Problèmes relevés :',
      ...initial.map((iss) => `- ${formatIssue(iss)}`),
    ].join('\n\n');
    try {
      const out = await llmJson(llm, { role: 'writer', label: 'rewrite', system: loadPrompt('rewrite'), prompt, maxTokens: 12_000 }, RewriteSchema);
      current = items.map((it, i) => {
        const r = out.items.find((x) => x.index === i);
        if (!flagged.has(i) || !r || !r.title.trim() || !r.body.trim()) return it;
        return { ...it, title: r.title.trim(), body: r.body.trim().replace(/\s*\n+\s*/g, ' ') };
      });
    } catch (err) {
      if (!(err instanceof LlmError)) throw err;
      log.warn({ err: err.message }, 'réécriture ciblée en échec');
    }
  }
  current = current.map((it) => ({ ...it, title: replaceEmDashes(it.title), body: replaceEmDashes(it.body) }));
  return { items: current, remaining: lintItems(current, blacklist), initial };
}
