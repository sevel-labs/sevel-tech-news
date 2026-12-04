import { MAX_BODY_NEWS, MAX_BODY_RUBRIQUE, MAX_HOOK, MAX_TITLE, type DraftItem } from './types.js';

export type LintRule =
  | 'title_length'
  | 'body_length'
  | 'hook_length'
  | 'hook_start'
  | 'dash'
  | 'exclamation'
  | 'emoji'
  | 'tutoiement'
  | 'blacklist'
  | 'same_start'
  | 'announce_start';

export interface LintIssue {
  /** Index de l'item (0-based), ou "hook" pour l'accroche. */
  target: number | 'hook';
  rule: LintRule;
  message: string;
}

const EMOJI = /\p{Extended_Pictographic}/u;
const PRONOUNS = /(?<![\p{L}'’-])(tu|toi|ton|ta|tes)(?![\p{L}'’-])/giu;
/** "le ton", "un ton", "ce ton"… : le nom commun, pas le possessif. */
const TON_NOUN = /(?:\b(?:le|un|du|au|ce|son|mon|leur|même|de|quel|bon)\s+)$/i;
const ANNOUNCE = /^(?:\p{Lu}[\p{L}\d.&'’-]*\s+){1,3}(?:annonce|dévoile|lance|publie)\b/u;

/** Règles de la liste noire, compilées : expressions littérales (mots entiers) ou "re:<regex>". */
export interface BlacklistRule {
  label: string;
  test: (sentence: string) => boolean;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function compileBlacklist(lines: string[]): BlacklistRule[] {
  return lines.map((line) => {
    if (line.startsWith('re:')) {
      const re = new RegExp(line.slice(3), 'iu');
      return { label: line.slice(3), test: (s) => re.test(s) };
    }
    const re = new RegExp(`(?<![\\p{L}])${escapeRegex(line).replace(/'/g, "['’]")}(?![\\p{L}])`, 'iu');
    return { label: line, test: (s) => re.test(s) };
  });
}

export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function checkText(text: string, target: number | 'hook', field: string, blacklist: BlacklistRule[], opts: { emoji: boolean }): LintIssue[] {
  const issues: LintIssue[] = [];
  if (/[—–]/.test(text)) issues.push({ target, rule: 'dash', message: `${field} : tiret cadratin ou demi-cadratin` });
  if (text.includes('!')) issues.push({ target, rule: 'exclamation', message: `${field} : point d'exclamation` });
  if (opts.emoji && EMOJI.test(text)) issues.push({ target, rule: 'emoji', message: `${field} : emoji` });

  for (const m of text.matchAll(PRONOUNS)) {
    const word = m[1]!.toLowerCase();
    if (word === 'ton' && TON_NOUN.test(text.slice(0, m.index))) continue;
    issues.push({ target, rule: 'tutoiement', message: `${field} : tutoiement ("${m[0]}"), le bot vouvoie` });
  }

  const flagged = new Set<string>();
  for (const sentence of splitSentences(text)) {
    for (const rule of blacklist) {
      if (!flagged.has(rule.label) && rule.test(sentence)) {
        flagged.add(rule.label);
        issues.push({ target, rule: 'blacklist', message: `${field} : expression interdite ("${rule.label}")` });
      }
    }
  }
  return issues;
}

function firstWords(text: string, n: number): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\d\s'’-]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, n)
    .join(' ');
}

/** Contrôles mécaniques de l'étape 5, sans LLM. */
export function lintItems(items: DraftItem[], blacklist: BlacklistRule[]): LintIssue[] {
  const issues: LintIssue[] = [];
  items.forEach((it, i) => {
    if (it.title.length > MAX_TITLE) {
      issues.push({ target: i, rule: 'title_length', message: `titre trop long (${it.title.length} > ${MAX_TITLE})` });
    }
    const maxBody = it.section === 'news' ? MAX_BODY_NEWS : MAX_BODY_RUBRIQUE;
    if (it.body.length > maxBody) {
      issues.push({ target: i, rule: 'body_length', message: `corps trop long (${it.body.length} > ${maxBody})` });
    }
    issues.push(...checkText(it.title, i, 'titre', blacklist, { emoji: false }));
    issues.push(...checkText(it.body, i, 'corps', blacklist, { emoji: true }));
  });

  // Variété : pas deux items qui commencent par les deux mêmes mots.
  const starts = new Map<string, number>();
  items.forEach((it, i) => {
    const key = firstWords(it.body, 2);
    if (key.split(' ').length < 2) return;
    const prev = starts.get(key);
    if (prev !== undefined) {
      issues.push({ target: i, rule: 'same_start', message: `commence comme l'item ${prev + 1} ("${key}…")` });
    } else {
      starts.set(key, i);
    }
  });

  // Au plus un item qui commence par "<Nom propre> annonce|dévoile|lance|publie".
  const announcers = items.map((it, i) => (ANNOUNCE.test(it.body) ? i : -1)).filter((i) => i >= 0);
  for (const i of announcers.slice(1)) {
    issues.push({ target: i, rule: 'announce_start', message: `commence aussi par "<Nom> annonce/dévoile/lance/publie" (déjà l'item ${announcers[0]! + 1})` });
  }
  return issues;
}

export function lintHook(hook: string, blacklist: BlacklistRule[]): LintIssue[] {
  const issues: LintIssue[] = [];
  if (hook.length > MAX_HOOK) issues.push({ target: 'hook', rule: 'hook_length', message: `accroche trop longue (${hook.length} > ${MAX_HOOK})` });
  if (/^\s*cette semaine/i.test(hook)) issues.push({ target: 'hook', rule: 'hook_start', message: 'accroche qui commence par "Cette semaine"' });
  issues.push(...checkText(hook, 'hook', 'accroche', blacklist, { emoji: true }));
  return issues;
}

/** Dernier recours après la réécriture : remplace les tirets cadratins restants par une virgule. */
export function replaceEmDashes(text: string): string {
  return text
    .replace(/\s*—\s*/g, ', ')
    .replace(/,\s*,/g, ',')
    .replace(/,\s*([.?…])/g, '$1');
}

export function formatIssue(issue: LintIssue): string {
  return issue.target === 'hook' ? `accroche : ${issue.message}` : `item ${issue.target + 1} : ${issue.message}`;
}
