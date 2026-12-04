import { z } from 'zod';
import { llmJson, type LlmClient } from '../llm/index.js';
import { formatIssue, lintHook, replaceEmDashes, type BlacklistRule, type LintIssue } from './lint.js';
import { loadPrompt } from './prompts.js';
import type { DraftItem } from './types.js';
import { SECTION_LABEL } from './write.js';

export const HookSchema = z.object({ hook: z.string() });

export interface HookResult {
  hook: string;
  issues: LintIssue[];
}

/**
 * Étape 6 : phrase d'accroche, générée à partir des items finaux, puis passée au lint.
 * Une seconde tentative est faite si le lint relève des problèmes.
 */
export async function generateHook(llm: LlmClient, items: DraftItem[], blacklist: BlacklistRule[], guidance = ''): Promise<HookResult> {
  const base = items.map((it, i) => `${i + 1}. [${SECTION_LABEL[it.section]}] ${it.title}\n${it.body}`).join('\n\n') + (guidance ? `\n\n${guidance}` : '');
  let prompt = `Items de l'édition :\n\n${base}`;
  let hook = '';
  let issues: LintIssue[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await llmJson(llm, { role: 'writer', label: 'hook', system: loadPrompt('hook'), prompt, maxTokens: 4_000 }, HookSchema);
    hook = replaceEmDashes(out.hook.trim().replace(/\s+/g, ' '));
    issues = lintHook(hook, blacklist);
    if (!issues.length) break;
    prompt = `Items de l'édition :\n\n${base}\n\nTa proposition "${hook}" ne respecte pas : ${issues.map(formatIssue).join(' ; ')}. Propose une autre accroche.`;
  }
  return { hook, issues };
}
