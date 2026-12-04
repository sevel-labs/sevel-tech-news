import { describe, expect, it } from 'vitest';
import { approvalStatus, approve, contentHash } from '../src/edition/approval.js';
import { buildMonthReport, buildReportPrompt } from '../src/edition/report.js';
import { setHook } from '../src/edition/service.js';
import { testConfig, testDb } from './helpers.js';

function seed() {
  const db = testDb();
  const ins = db.prepare("INSERT INTO editions (iso_week, status, hook, created_at, published_at) VALUES (?, ?, 'h', ?, ?)");
  const e1 = Number(ins.run('2026-W45', 'published', '2026-11-02T07:00:00.000Z', '2026-11-02T17:00:00.000Z').lastInsertRowid);
  ins.run('2026-W46', 'cancelled', '2026-11-09T07:00:00.000Z', null);
  ins.run('2026-W49', 'awaiting_validation', '2026-12-01T07:00:00.000Z', null);
  const item = db.prepare(
    `INSERT INTO edition_items (edition_id, position, section, slot, angle, title, body, links, theme, kind, article_ids, wa_msg_id, published_at)
     VALUES (?, ?, ?, 'exploit', 'a', ?, 'b', '[]', ?, 'launch', '[]', ?, '2026-11-02T17:00:00.000Z')`,
  );
  item.run(e1, 1, 'news', 'Un modèle ouvert', 'llm', 'm1');
  item.run(e1, 2, 'repo', 'Un outil', 'tooling', 'm2');
  const react = db.prepare("INSERT INTO reactions VALUES (?, ?, ?, '2026-11-02T18:00:00.000Z')");
  react.run('m1', 'a', '🔥');
  react.run('m1', 'b', '👍');
  react.run('m2', 'a', '👍');
  return { db, e1 };
}

describe('bilan mensuel', () => {
  it('compte les éditions, items, réactions et le travail du bureau du mois', () => {
    const { db } = seed();
    const config = testConfig();
    const r = buildMonthReport(db, '2026-11', 'Europe/Paris', config.weights);
    expect(r.label).toBe('novembre 2026');
    expect(r.editions).toEqual({ total: 2, published: 1, cancelled: 1, expired: 0, pending: 0 });
    expect(r.itemsBySection).toEqual({ news: 1, repo: 1, paper: 0 });
    expect(r.reactions).toBe(3);
    expect(r.top[0]!.title).toBe('Un modèle ouvert');
    expect(buildMonthReport(db, '2026-12', 'Europe/Paris', config.weights).editions.pending).toBe(1);
    expect(buildReportPrompt(r)).toContain('"Un modèle ouvert"');
  });
});

describe('validation', () => {
  it('l’empreinte change avec le contenu, et une édition publiée ne se valide plus', () => {
    const { db, e1 } = seed();
    const pending = 3;
    const h = contentHash(db, pending);
    approve(db, pending, 'alice', h, '2026-12-01T08:00:00.000Z');
    expect(approvalStatus(db, pending, 1)).toMatchObject({ valid: 1, ready: true });
    setHook(db, pending, 'Nouvelle accroche');
    expect(contentHash(db, pending)).not.toBe(h);
    expect(approvalStatus(db, pending, 1)).toMatchObject({ valid: 0, ready: false });
    expect(() => approve(db, e1, 'alice', contentHash(db, e1), '2026-12-01T08:00:00.000Z')).toThrow(/n'attend plus/);
  });
});
