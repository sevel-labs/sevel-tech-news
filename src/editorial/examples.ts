import { readFileSync } from 'node:fs';
import { distance } from 'fastest-levenshtein';
import type { DB } from '../db/db.js';
import type { Link, Section } from './types.js';

export interface ManualExample {
  section: Section;
  title: string;
  body: string;
  links: Link[];
}

export interface StylePair {
  beforeTitle: string;
  beforeBody: string;
  afterTitle: string;
  afterBody: string;
}

/** En dessous de cette distance de Levenshtein, une correction n'apprend rien : on ne la garde pas. */
export const MIN_CORRECTION_DISTANCE = 10;
export const MAX_PAIRS = 4;

/**
 * Parse config/examples.md : exemples séparés par une ligne `---`. Chacun commence par `section:`,
 * puis `titre:`, une ligne vide, le corps, une ligne vide et une ligne `liens:`
 * (libellé et URL séparés par ` | `, liens séparés par ` ; `). Le bloc d'en-tête est ignoré.
 */
export function parseExamples(md: string): ManualExample[] {
  const blocks = md.split(/^---\s*$/m);
  const out: ManualExample[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const sectionLine = lines.findIndex((l) => /^section:/i.test(l.trim()));
    if (sectionLine < 0) continue;
    const section = lines[sectionLine]!.split(':').slice(1).join(':').trim() as Section;
    if (!['news', 'repo', 'paper'].includes(section)) throw new Error(`examples.md : section inconnue "${section}"`);
    const titleLine = lines.findIndex((l) => /^titre:/i.test(l.trim()));
    const linksLine = lines.findIndex((l) => /^liens:/i.test(l.trim()));
    if (titleLine < 0) throw new Error('examples.md : exemple sans "titre:"');
    const title = lines[titleLine]!.replace(/^\s*titre:\s*/i, '').trim();
    const bodyEnd = linksLine >= 0 ? linksLine : lines.length;
    const body = lines
      .slice(titleLine + 1, bodyEnd)
      .join('\n')
      .trim()
      .replace(/\s*\n\s*/g, ' ');
    const links: Link[] =
      linksLine >= 0
        ? lines[linksLine]!
            .replace(/^\s*liens:\s*/i, '')
            .split(/\s;\s/)
            .map((l) => l.split(/\s\|\s/).map((x) => x.trim()))
            .filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1])
            .map(([label, url]) => ({ label: label as Link['label'], url }))
        : [];
    if (!body) throw new Error(`examples.md : exemple "${title}" sans corps`);
    out.push({ section, title, body, links });
  }
  return out;
}

export function loadManualExamples(path: string): ManualExample[] {
  return parseExamples(readFileSync(path, 'utf8'));
}

export function isMeaningfulCorrection(p: StylePair): boolean {
  return distance(`${p.beforeTitle}\n${p.beforeBody}`, `${p.afterTitle}\n${p.afterBody}`) >= MIN_CORRECTION_DISTANCE;
}

/** Enregistre une paire avant/après issue d'un `edit` ou d'un `title` du bureau. Renvoie false si elle est trop proche. */
export function recordStylePair(db: DB, itemId: number | null, pair: StylePair, createdAt: string): boolean {
  if (!isMeaningfulCorrection(pair)) return false;
  db.prepare(
    `INSERT INTO style_examples (item_id, before_title, before_body, after_title, after_body, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(itemId, pair.beforeTitle, pair.beforeBody, pair.afterTitle, pair.afterBody, createdAt);
  return true;
}

export function recentStylePairs(db: DB, limit = MAX_PAIRS): StylePair[] {
  const rows = db
    .prepare('SELECT before_title, before_body, after_title, after_body FROM style_examples ORDER BY created_at DESC, id DESC')
    .all() as { before_title: string; before_body: string; after_title: string; after_body: string }[];
  return rows
    .map((r) => ({ beforeTitle: r.before_title, beforeBody: r.before_body, afterTitle: r.after_title, afterBody: r.after_body }))
    .filter(isMeaningfulCorrection)
    .slice(0, limit);
}

const SECTION_LABEL: Record<Section, string> = { news: 'News', repo: 'Repo de la semaine', paper: 'Paper de la semaine' };

/** Bloc {{EXAMPLES}} du prompt de rédaction. */
export function renderExamples(manual: ManualExample[], pairs: StylePair[]): string {
  const parts: string[] = [
    'Exemples de ton écrits par le bureau. Ce sont des sujets anciens : ils montrent la voix attendue, ce ne sont pas des news de cette semaine, n\'en reprends ni les faits ni les formulations.',
  ];
  manual.forEach((ex, i) => {
    parts.push(`<exemple n="${i + 1}" type="${SECTION_LABEL[ex.section]}">\nTitre : ${ex.title}\n${ex.body}\n</exemple>`);
  });
  if (pairs.length) {
    parts.push('Corrections récentes du bureau sur des textes du bot. Applique la même logique de correction.');
    pairs.forEach((p, i) => {
      parts.push(
        `<correction n="${i + 1}">\nVersion du bot :\nTitre : ${p.beforeTitle}\n${p.beforeBody}\n\nVersion corrigée par le bureau :\nTitre : ${p.afterTitle}\n${p.afterBody}\n</correction>`,
      );
    });
  }
  return parts.join('\n\n');
}
