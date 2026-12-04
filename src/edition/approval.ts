import { createHash } from 'node:crypto';
import type { DB } from '../db/db.js';
import { EditionError, getEdition, getItems } from './service.js';

/**
 * Validation d'une édition par le bureau. Chaque membre valide la version qu'il a lue : l'empreinte
 * couvre l'accroche et le texte publié de chaque item, donc une correction ou un remplacement après
 * coup rend les validations précédentes caduques.
 */

export interface Approval {
  user: string;
  createdAt: string;
  /** Faux si l'édition a changé depuis cette validation. */
  current: boolean;
}

export interface ApprovalStatus {
  hash: string;
  approvals: Approval[];
  valid: number;
  required: number;
  ready: boolean;
}

export function contentHash(db: DB, editionId: number): string {
  const e = getEdition(db, editionId);
  if (!e) throw new EditionError('édition introuvable');
  const items = getItems(db, editionId).map((r) => [r.position, r.section, r.title, r.body, r.links]);
  return createHash('sha256')
    .update(JSON.stringify({ hook: e.hook ?? '', items }))
    .digest('hex')
    .slice(0, 24);
}

export function approvalStatus(db: DB, editionId: number, required: number): ApprovalStatus {
  const hash = contentHash(db, editionId);
  const rows = db
    .prepare('SELECT user_name, content_hash, created_at FROM edition_approvals WHERE edition_id = ? ORDER BY created_at')
    .all(editionId) as { user_name: string; content_hash: string; created_at: string }[];
  const approvals = rows.map((r) => ({ user: r.user_name, createdAt: r.created_at, current: r.content_hash === hash }));
  const valid = approvals.filter((a) => a.current).length;
  return { hash, approvals, valid, required, ready: valid >= required };
}

/** Valide la version affichée. `seenHash` évite de valider une version modifiée entre-temps par un autre. */
export function approve(db: DB, editionId: number, user: string, seenHash: string, now: string): void {
  const e = getEdition(db, editionId);
  if (!e) throw new EditionError('édition introuvable');
  if (e.status !== 'awaiting_validation') throw new EditionError("cette édition n'attend plus de validation");
  if (seenHash !== contentHash(db, editionId)) throw new EditionError("l'édition a changé depuis l'ouverture de la page : relis-la puis valide à nouveau");
  db.prepare(
    `INSERT INTO edition_approvals (edition_id, user_name, content_hash, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (edition_id, user_name) DO UPDATE SET content_hash = excluded.content_hash, created_at = excluded.created_at`,
  ).run(editionId, user, seenHash, now);
}

export function unapprove(db: DB, editionId: number, user: string): void {
  db.prepare('DELETE FROM edition_approvals WHERE edition_id = ? AND user_name = ?').run(editionId, user);
}
