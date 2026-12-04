import { z } from 'zod';
import type { Config } from '../config.js';
import type { ArticleRow } from '../collect/store.js';
import { deleteState, getState, setState, type DB } from '../db/db.js';
import { criticPass } from '../editorial/critic.js';
import { articlesById, gatherSources, type Draft, type DraftDeps } from '../editorial/draft.js';
import { isMeaningfulCorrection, recordStylePair } from '../editorial/examples.js';
import { generateHook } from '../editorial/hook.js';
import { compileBlacklist, formatIssue } from '../editorial/lint.js';
import { lintAndFix } from '../editorial/rewrite.js';
import { HN_DISCUSSION_MIN_COMMENTS, type SelectedItem } from '../editorial/select.js';
import type { DraftItem, Link, Section, SkippedSection } from '../editorial/types.js';
import { llmJson } from '../llm/index.js';
import { toDbDate } from '../util/clock.js';

export type EditionStatus = 'awaiting_validation' | 'published' | 'cancelled' | 'expired';

export interface EditionRow {
  id: number;
  iso_week: string;
  status: EditionStatus;
  hook: string | null;
  created_at: string;
  reminded_at: string | null;
  validated_by: string | null;
  published_at: string | null;
  header_msg_id: string | null;
  skipped: string | null;
  warnings: string | null;
}

export interface ItemRow {
  id: number;
  edition_id: number;
  position: number;
  section: Section;
  slot: 'exploit' | 'explore';
  angle: string;
  title: string;
  body: string;
  links: string;
  theme: string;
  kind: string;
  article_ids: string;
  wa_msg_id: string | null;
  published_at: string | null;
  score_final: number | null;
}

/** Erreur destinée au bureau (message affiché tel quel dans le DM ou l'interface). */
export class EditionError extends Error {}

export function toDraftItem(r: ItemRow): DraftItem {
  return {
    section: r.section,
    slot: r.slot,
    theme: r.theme,
    kind: r.kind,
    articleIds: JSON.parse(r.article_ids) as number[],
    links: JSON.parse(r.links) as Link[],
    angle: r.angle,
    title: r.title,
    body: r.body,
  };
}

export function getEditionByWeek(db: DB, isoWeek: string): EditionRow | undefined {
  return db.prepare('SELECT * FROM editions WHERE iso_week = ?').get(isoWeek) as EditionRow | undefined;
}

export function getEdition(db: DB, id: number): EditionRow | undefined {
  return db.prepare('SELECT * FROM editions WHERE id = ?').get(id) as EditionRow | undefined;
}

/** Édition en attente de validation la plus récente. */
export function pendingEdition(db: DB): EditionRow | undefined {
  return db
    .prepare("SELECT * FROM editions WHERE status = 'awaiting_validation' ORDER BY created_at DESC LIMIT 1")
    .get() as EditionRow | undefined;
}

export function listEditions(db: DB, limit = 30): EditionRow[] {
  return db.prepare('SELECT * FROM editions ORDER BY created_at DESC LIMIT ?').all(limit) as EditionRow[];
}

export function getItems(db: DB, editionId: number): ItemRow[] {
  return db.prepare('SELECT * FROM edition_items WHERE edition_id = ? ORDER BY position').all(editionId) as ItemRow[];
}

export function editionSkipped(e: EditionRow): SkippedSection[] {
  return e.skipped ? (JSON.parse(e.skipped) as SkippedSection[]) : [];
}

export function editionWarnings(e: EditionRow): string[] {
  return e.warnings ? (JSON.parse(e.warnings) as string[]) : [];
}

/** Enregistre un brouillon : édition en attente de validation, items numérotés de 1 à n, réserve. */
export function saveDraft(db: DB, draft: Draft, createdAt: string): number {
  if (getEditionByWeek(db, draft.isoWeek)) throw new EditionError(`une édition existe déjà pour ${draft.isoWeek}`);
  return db.transaction(() => {
    const editionId = Number(
      db
        .prepare(
          `INSERT INTO editions (iso_week, status, hook, created_at, skipped, warnings)
           VALUES (?, 'awaiting_validation', ?, ?, ?, ?)`,
        )
        .run(draft.isoWeek, draft.hook, createdAt, JSON.stringify(draft.skipped), JSON.stringify(draft.warnings)).lastInsertRowid,
    );
    insertItems(db, editionId, draft.items);
    const pool = db.prepare('INSERT INTO swap_pool (edition_id, section, article_id, rank) VALUES (?, ?, ?, ?)');
    for (const [section, ids] of Object.entries(draft.reserve)) ids.forEach((id, rank) => pool.run(editionId, section, id, rank));
    return editionId;
  })();
}

function insertItems(db: DB, editionId: number, items: DraftItem[]): void {
  const ins = db.prepare(
    `INSERT INTO edition_items (edition_id, position, section, slot, angle, title, body, links, theme, kind, article_ids)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  items.forEach((it, i) =>
    ins.run(editionId, i + 1, it.section, it.slot, it.angle, it.title, it.body, JSON.stringify(it.links), it.theme, it.kind, JSON.stringify(it.articleIds)),
  );
}

/** Supprime une édition non publiée (pour la régénérer). */
export function deleteEdition(db: DB, editionId: number): void {
  const e = requireEdition(db, editionId);
  if (e.status === 'published') throw new EditionError('une édition publiée ne peut pas être supprimée');
  db.transaction(() => {
    // Les paires de style restent : elles servent d'exemples aux prochaines rédactions.
    db.prepare('UPDATE style_examples SET item_id = NULL WHERE item_id IN (SELECT id FROM edition_items WHERE edition_id = ?)').run(editionId);
    db.prepare('DELETE FROM edition_items WHERE edition_id = ?').run(editionId);
    db.prepare('DELETE FROM swap_pool WHERE edition_id = ?').run(editionId);
    db.prepare('DELETE FROM editions WHERE id = ?').run(editionId);
  })();
}

function requireEdition(db: DB, editionId: number): EditionRow {
  const e = getEdition(db, editionId);
  if (!e) throw new EditionError('édition introuvable');
  return e;
}

function requireEditable(db: DB, editionId: number): EditionRow {
  const e = requireEdition(db, editionId);
  if (e.status !== 'awaiting_validation') throw new EditionError(`l'édition ${e.iso_week} n'est plus modifiable (statut : ${e.status})`);
  return e;
}

function requireItem(db: DB, editionId: number, position: number): ItemRow {
  const items = getItems(db, editionId);
  const it = items.find((i) => i.position === position);
  if (!it) throw new EditionError(`pas d'item ${position} (items 1 à ${items.length})`);
  return it;
}

/**
 * Modifie le titre et/ou le corps d'un item (`edit N`, `title N`, ou l'interface) et enregistre
 * une paire de style avant/après. Renvoie false si rien n'a changé.
 */
export function editItem(db: DB, editionId: number, position: number, change: { title?: string; body?: string }, now: string): boolean {
  requireEditable(db, editionId);
  const it = requireItem(db, editionId, position);
  const title = change.title === undefined ? it.title : change.title.trim();
  const body = change.body === undefined ? it.body : change.body.trim();
  if (!title) throw new EditionError('titre vide');
  if (!body) throw new EditionError('texte vide');
  if (title === it.title && body === it.body) return false;
  db.prepare('UPDATE edition_items SET title = ?, body = ? WHERE id = ?').run(title, body, it.id);
  // Plusieurs corrections successives d'un même item : une seule paire, du texte du modèle à la dernière version.
  const prev = db.prepare('SELECT id, before_title, before_body FROM style_examples WHERE item_id = ? ORDER BY id LIMIT 1').get(it.id) as
    | { id: number; before_title: string; before_body: string }
    | undefined;
  if (prev) {
    const pair = { beforeTitle: prev.before_title, beforeBody: prev.before_body, afterTitle: title, afterBody: body };
    if (isMeaningfulCorrection(pair)) db.prepare('UPDATE style_examples SET after_title = ?, after_body = ?, created_at = ? WHERE id = ?').run(title, body, now, prev.id);
    else db.prepare('DELETE FROM style_examples WHERE id = ?').run(prev.id);
  } else {
    recordStylePair(db, it.id, { beforeTitle: it.title, beforeBody: it.body, afterTitle: title, afterBody: body }, now);
  }
  return true;
}

/** `edit N <texte>` : remplace le corps tel quel. */
export function editBody(db: DB, editionId: number, position: number, text: string, now: string): boolean {
  return editItem(db, editionId, position, { body: text }, now);
}

/** `title N <texte>` : remplace le titre. */
export function editTitle(db: DB, editionId: number, position: number, text: string, now: string): boolean {
  return editItem(db, editionId, position, { title: text }, now);
}

/** `hook <texte>` : remplace l'accroche. */
export function setHook(db: DB, editionId: number, text: string): void {
  requireEditable(db, editionId);
  const hook = text.trim();
  if (!hook) throw new EditionError('accroche vide');
  db.prepare('UPDATE editions SET hook = ? WHERE id = ?').run(hook, editionId);
}

/** `drop N` : retire l'item N. Il doit rester au moins `minNews` news ; une rubrique peut toujours être retirée. */
export function dropItem(db: DB, editionId: number, position: number, minNews: number): void {
  requireEditable(db, editionId);
  const it = requireItem(db, editionId, position);
  const items = getItems(db, editionId);
  if (it.section === 'news' && items.filter((i) => i.section === 'news').length <= minNews) {
    throw new EditionError(`impossible : il doit rester au moins ${minNews} news (utilisez swap ${position} pour la remplacer)`);
  }
  db.transaction(() => {
    db.prepare('UPDATE style_examples SET item_id = NULL WHERE item_id = ?').run(it.id);
    db.prepare('DELETE FROM edition_items WHERE id = ?').run(it.id);
    // Les avis suivent leur item : ceux de l'item retiré deviennent des avis généraux.
    db.prepare('UPDATE edition_feedback SET item_position = NULL WHERE edition_id = ? AND item_position = ?').run(editionId, position);
    db.prepare('UPDATE edition_feedback SET item_position = item_position - 1 WHERE edition_id = ? AND item_position > ?').run(editionId, position);
    renumber(db, editionId);
    if (it.section !== 'news') {
      const e = requireEdition(db, editionId);
      const skipped = [...editionSkipped(e), { section: it.section, reason: 'retiré par le bureau' }];
      db.prepare('UPDATE editions SET skipped = ? WHERE id = ?').run(JSON.stringify(skipped), editionId);
    }
  })();
}

function renumber(db: DB, editionId: number): void {
  const upd = db.prepare('UPDATE edition_items SET position = ? WHERE id = ?');
  getItems(db, editionId).forEach((r, i) => upd.run(i + 1, r.id));
}

/** `cancel` : annule l'édition de la semaine. */
export function cancelEdition(db: DB, editionId: number): void {
  requireEditable(db, editionId);
  db.prepare("UPDATE editions SET status = 'cancelled' WHERE id = ?").run(editionId);
}

export function isPaused(db: DB): boolean {
  return getState(db, 'paused') === '1';
}

/** `pause` / `resume` : suspend ou reprend la génération automatique des brouillons. */
export function setPaused(db: DB, paused: boolean): void {
  if (paused) setState(db, 'paused', '1');
  else deleteState(db, 'paused');
}

// --- Actions qui rappellent le LLM ------------------------------------------------

/** Régénère l'accroche à partir des items courants (après un swap ou un drop). */
export async function regenerateHook(deps: DraftDeps, editionId: number): Promise<string> {
  requireEditable(deps.db, editionId);
  const items = getItems(deps.db, editionId).map(toDraftItem);
  const res = await generateHook(deps.llm, items, compileBlacklist(deps.config.blacklist));
  deps.db.prepare('UPDATE editions SET hook = ? WHERE id = ?').run(res.hook, editionId);
  appendWarnings(deps.db, editionId, res.issues.map(formatIssue));
  return res.hook;
}

function appendWarnings(db: DB, editionId: number, extra: string[]): void {
  if (!extra.length) return;
  const e = requireEdition(db, editionId);
  db.prepare('UPDATE editions SET warnings = ? WHERE id = ?').run(JSON.stringify([...editionWarnings(e), ...extra]), editionId);
}

const TagSchema = (config: Config) =>
  z.object({ theme: z.enum(config.tags.theme as [string, ...string[]]), kind: z.enum(config.tags.kind as [string, ...string[]]) });

function defaultLinks(a: ArticleRow): Link[] {
  const label: Link['label'] = a.feed === 'paper' ? 'Paper' : a.feed === 'repo' ? 'Repo' : 'Article';
  const links: Link[] = [{ label, url: a.url }];
  if (a.hn_url && a.hn_url !== a.url && (a.hn_comments ?? 0) > HN_DISCUSSION_MIN_COMMENTS) links.push({ label: 'Discussion HN', url: a.hn_url });
  return links;
}

/**
 * `swap N` : remplace l'item N par le prochain candidat inutilisé de la même section dans la réserve,
 * le fait passer par la rédaction, la relecture et le lint, puis régénère l'accroche.
 */
export async function swapItem(deps: DraftDeps, editionId: number, position: number): Promise<void> {
  const { db, config, llm } = deps;
  requireEditable(db, editionId);
  const it = requireItem(db, editionId, position);
  const next = db
    .prepare('SELECT rowid, article_id FROM swap_pool WHERE edition_id = ? AND section = ? AND used = 0 ORDER BY rank LIMIT 1')
    .get(editionId, it.section) as { rowid: number; article_id: number } | undefined;
  if (!next) throw new EditionError(`plus de candidat en réserve pour la section ${it.section}`);
  db.prepare('UPDATE swap_pool SET used = 1 WHERE rowid = ?').run(next.rowid);

  const article = articlesById(db, [next.article_id]).get(next.article_id);
  if (!article) throw new EditionError("l'article de réserve n'existe plus en base, relancez swap");

  const tags =
    it.section === 'news'
      ? await llmJson(
          llm,
          {
            role: 'critic',
            label: 'swap:tags',
            system: `Classe cette news tech. theme parmi : ${config.tags.theme.join(', ')}. kind parmi : ${config.tags.kind.join(', ')}. Réponds uniquement avec le JSON demandé.`,
            prompt: `${article.title}\n${article.snippet ?? ''}`,
            maxTokens: 2_000,
          },
          TagSchema(config),
        )
      : { theme: it.theme, kind: it.section };
  const selected: SelectedItem = {
    section: it.section,
    slot: it.slot,
    theme: tags.theme,
    kind: tags.kind,
    articleIds: [article.id],
    links: defaultLinks(article),
    why: 'remplacement demandé par le bureau',
  };

  const { sources } = await gatherSources(deps, [selected]);
  const { writeItems } = await import('../editorial/write.js');
  const { loadManualExamples, recentStylePairs, renderExamples } = await import('../editorial/examples.js');
  const examples = renderExamples(loadManualExamples(`${config.paths.config}/examples.md`), recentStylePairs(db));
  const [written] = await writeItems(llm, sources, examples);
  const critic = await criticPass(llm, [written!]);

  const items = getItems(db, editionId).map(toDraftItem);
  items[position - 1] = critic.items[0]!;
  const fixed = await lintAndFix(llm, items, compileBlacklist(config.blacklist));
  const replaced = fixed.items[position - 1]!;
  db.prepare(
    `UPDATE edition_items SET slot = ?, angle = ?, title = ?, body = ?, links = ?, theme = ?, kind = ?, article_ids = ? WHERE id = ?`,
  ).run(replaced.slot, replaced.angle, replaced.title, replaced.body, JSON.stringify(replaced.links), replaced.theme, replaced.kind, JSON.stringify(replaced.articleIds), it.id);
  appendWarnings(db, editionId, fixed.remaining.filter((i) => i.target === position - 1).map(formatIssue));
  await regenerateHook(deps, editionId);
}

/** Supprime les avertissements d'une édition (après relecture par le bureau). */
export function clearWarnings(db: DB, editionId: number): void {
  db.prepare('UPDATE editions SET warnings = ? WHERE id = ?').run('[]', editionId);
}

export function nowDb(deps: { clock: { now(): import('luxon').DateTime } }): string {
  return toDbDate(deps.clock.now());
}

// --- Avis du bureau --------------------------------------------------------------

export interface FeedbackRow {
  id: number;
  edition_id: number;
  item_position: number | null;
  author: string;
  text: string;
  created_at: string;
}

export const MAX_FEEDBACK = 2000;

/** Avis d'un membre du bureau sur un item (position) ou sur l'édition entière (null). */
export function addFeedback(db: DB, editionId: number, position: number | null, author: string, text: string, now: string): number {
  requireEdition(db, editionId);
  if (position !== null) requireItem(db, editionId, position);
  const body = text.trim();
  if (!body) throw new EditionError('avis vide');
  if (body.length > MAX_FEEDBACK) throw new EditionError(`avis trop long (${MAX_FEEDBACK} caractères au plus)`);
  return Number(
    db.prepare('INSERT INTO edition_feedback (edition_id, item_position, author, text, created_at) VALUES (?, ?, ?, ?, ?)').run(editionId, position, author, body, now)
      .lastInsertRowid,
  );
}

export function listFeedback(db: DB, editionId: number): FeedbackRow[] {
  return db.prepare('SELECT * FROM edition_feedback WHERE edition_id = ? ORDER BY created_at, id').all(editionId) as FeedbackRow[];
}

/** Un membre ne peut retirer que ses propres avis. */
export function deleteFeedback(db: DB, feedbackId: number, author: string): void {
  const changes = db.prepare('DELETE FROM edition_feedback WHERE id = ? AND author = ?').run(feedbackId, author).changes;
  if (!changes) throw new EditionError('avis introuvable, ou écrit par un autre membre');
}
