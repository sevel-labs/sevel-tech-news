import { request } from 'node:http';
import { DateTime } from 'luxon';
import { afterEach, describe, expect, it } from 'vitest';
import { approvalStatus } from '../src/edition/approval.js';
import { getItems, listFeedback, saveDraft } from '../src/edition/service.js';
import { getGuidance } from '../src/editorial/guidance.js';
import type { Notice, Notifier } from '../src/notify/index.js';
import type { Draft } from '../src/editorial/draft.js';
import { esc, html, waFormat } from '../src/ui/html.js';
import { setUser } from '../src/ui/auth.js';
import { safeNext, startUi, type UiServer } from '../src/ui/server.js';
import { clockAt, testConfig, testDb } from './helpers.js';
import { MockLlm } from './mock-llm.js';

interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(port: number, method: string, path: string, opts: { host?: string; origin?: string; cookie?: string; form?: Record<string, string> } = {}): Promise<Res> {
  const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Host: opts.host ?? `127.0.0.1:${port}`,
          ...(opts.origin ? { Origin: opts.origin } : {}),
          ...(opts.cookie ? { Cookie: opts.cookie } : {}),
          ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const DRAFT: Draft = {
  isoWeek: '2026-W50',
  weekStart: DateTime.fromISO('2026-12-07'),
  items: [1, 2, 3].map((n) => ({
    section: 'news' as const,
    slot: 'exploit' as const,
    theme: 'llm',
    kind: 'launch',
    articleIds: [n],
    links: [{ label: 'Article' as const, url: `https://news.test/${n}` }],
    angle: 'a',
    title: `Titre <b>${n}</b>`,
    body: `Corps ${n}.`,
  })),
  skipped: [],
  hook: 'Accroche.',
  reserve: { news: [], repo: [], paper: [] },
  warnings: [],
  criticNotes: [],
  stats: { candidates: { news: 0, paper: 0, repo: 0 }, shortlisted: { news: 0, paper: 0, repo: 0 }, fulltext: { ok: 0, failed: 0 } },
};

let ui: UiServer | undefined;
afterEach(() => {
  ui?.server.close();
  ui = undefined;
});

const PASSWORD = 'mot-de-passe-de-test';

async function setup(env: Record<string, string> = {}, llm = new MockLlm({})) {
  const db = testDb();
  const config = testConfig(env);
  await setUser(db, 'alice', PASSWORD, '2026-12-07T08:00:00.000Z');
  const sent: Notice[] = [];
  const notifier: Notifier = { channels: ['test'], send: async (n) => (sent.push(n), [{ channel: 'test', ok: true }]) };
  ui = await startUi({ db, config, clock: clockAt('2026-12-07T10:00:00'), llm: () => llm, notifier }, 0);
  const port = (ui.server.address() as { port: number }).port;
  const res = await call(port, 'POST', '/login', { form: { user: 'alice', password: PASSWORD, next: '/' } });
  const cookie = String(res.headers['set-cookie']).split(';')[0]!;
  const page = await call(port, 'GET', '/', { cookie });
  const csrf = page.body.match(/name="csrf" value="([^"]+)"/)![1]!;
  return { db, port, csrf, cookie, sent };
}

const loc = (res: Res) => decodeURIComponent(String(res.headers.location)).replace(/\+/g, ' ');

describe('interface du bureau', () => {
  it('refuse un hôte inconnu (DNS rebinding)', async () => {
    const { port, cookie } = await setup();
    expect((await call(port, 'GET', '/', { host: 'evil.test', cookie })).status).toBe(421);
    expect((await call(port, 'GET', '/', { host: `localhost:${port}`, cookie })).status).toBe(200);
  });

  it('demande une connexion pour toutes les pages sauf les fichiers statiques', async () => {
    const { port } = await setup();
    const res = await call(port, 'GET', '/edition?id=1');
    expect(res.status).toBe(303);
    expect(loc(res)).toBe('/login?next=/edition?id=1');
    expect((await call(port, 'GET', '/status.json')).status).toBe(401);
    expect((await call(port, 'POST', '/pause', { form: { csrf: 'x' } })).status).toBe(401);
    expect((await call(port, 'GET', '/login')).body).toContain('Se connecter');
    const css = await call(port, 'GET', '/assets/app.css');
    expect(css.status).toBe(200);
    expect(css.headers['content-type']).toMatch(/text\/css/);
    expect((await call(port, 'GET', '/assets/fonts/inter.woff2')).status).toBe(200);
    expect((await call(port, 'GET', '/assets/../.env')).status).toBe(303); // normalisé en /.env, derrière la connexion
    expect((await call(port, 'GET', '/assets/constructor')).status).toBe(404);
  });

  it('connexion : mauvais mot de passe, limite de tentatives, redirection locale seulement', async () => {
    const { port } = await setup();
    const bad = await call(port, 'POST', '/login', { form: { user: 'alice', password: 'faux', next: '/' } });
    expect(bad.status).toBe(401);
    expect(bad.headers['set-cookie']).toBeUndefined();
    expect(bad.body).toContain('Nom ou mot de passe incorrect');
    const evil = await call(port, 'POST', '/login', { form: { user: 'ALICE', password: PASSWORD, next: '//evil.test/x' } });
    expect(evil.status).toBe(303);
    expect(evil.headers.location).toBe('/');
    for (let i = 0; i < 5; i++) await call(port, 'POST', '/login', { form: { user: 'bob', password: 'faux' } });
    const blocked = await call(port, 'POST', '/login', { form: { user: 'alice', password: PASSWORD } });
    expect(blocked.status).toBe(429);
  });

  it('cookie de session HttpOnly, Secure sur le lien public, et déconnexion', async () => {
    const { port, cookie, csrf } = await setup();
    const publicHost = 'abc-def.trycloudflare.com';
    ui!.allowPublicHost(publicHost);
    const res = await call(port, 'POST', '/login', { host: publicHost, origin: `https://${publicHost}`, form: { user: 'alice', password: PASSWORD } });
    expect(String(res.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);
    expect((await call(port, 'POST', '/login', { host: publicHost, origin: `http://${publicHost}`, form: { user: 'alice', password: PASSWORD } })).status).toBe(403);
    const pub = await call(port, 'GET', '/', { host: publicHost, cookie });
    expect(pub.status).toBe(200);
    expect(pub.headers['strict-transport-security']).toBeDefined();

    const out = await call(port, 'POST', '/logout', { cookie, form: { csrf } });
    expect(out.status).toBe(303);
    expect((await call(port, 'GET', '/', { cookie })).status).toBe(303);
  });

  it('affiche les pages avec une CSP stricte et les valeurs échappées', async () => {
    const { db, port, cookie } = await setup();
    saveDraft(db, DRAFT, '2026-12-07T08:00:00.000Z');
    for (const path of ['/', '/edition', '/editions', '/articles?q=%25test', '/shared', '/ton', '/bilan', '/bilan?month=2026-12', '/bilan?month=<x>']) {
      const res = await call(port, 'GET', path, { cookie });
      expect(res.status, path).toBe(200);
      expect(String(res.headers['content-security-policy'])).toMatch(/default-src 'none'; style-src 'self'; script-src 'self'/);
    }
    const page = await call(port, 'GET', '/edition', { cookie });
    expect(page.body).toContain('Titre &lt;b&gt;1&lt;/b&gt;');
    expect(page.body).not.toContain('Titre <b>1</b>');
    expect(page.body).toContain('Dry run');
    expect(page.body).toContain('alice');
    expect((await call(port, 'GET', '/nope', { cookie })).status).toBe(404);
  });

  it('exige le jeton CSRF de la session et une origine locale pour toute action', async () => {
    const { db, port, csrf, cookie } = await setup();
    const id = saveDraft(db, DRAFT, '2026-12-07T08:00:00.000Z');
    const form = { pos: '1', title: 'Nouveau titre', body: 'Corps 1.' };
    expect((await call(port, 'POST', `/edition/${id}/item`, { cookie, form })).status).toBe(403);
    expect((await call(port, 'POST', `/edition/${id}/item`, { cookie, form: { ...form, csrf: 'faux' } })).status).toBe(403);
    expect((await call(port, 'POST', `/edition/${id}/item`, { cookie, form: { ...form, csrf }, origin: 'https://evil.test' })).status).toBe(403);
    expect(getItems(db, id)[0]!.title).toBe('Titre <b>1</b>');

    const ok = await call(port, 'POST', `/edition/${id}/item`, { cookie, form: { ...form, csrf }, origin: `http://127.0.0.1:${port}` });
    expect(ok.status).toBe(303);
    expect(getItems(db, id)[0]!.title).toBe('Nouveau titre');
  });

  it('avis du bureau : signés, visibles, retirables seulement par leur auteur', async () => {
    const { db, port, csrf, cookie } = await setup();
    const id = saveDraft(db, DRAFT, '2026-12-07T08:00:00.000Z');
    await call(port, 'POST', `/edition/${id}/feedback`, { cookie, form: { csrf, pos: '2', text: 'Trop de chiffres <ici>' } });
    await call(port, 'POST', `/edition/${id}/feedback`, { cookie, form: { csrf, text: 'Accroche trop longue' } });
    const rows = listFeedback(db, id);
    expect(rows.map((r) => [r.item_position, r.author, r.text])).toEqual([
      [2, 'alice', 'Trop de chiffres <ici>'],
      [null, 'alice', 'Accroche trop longue'],
    ]);
    const page = await call(port, 'GET', `/edition?id=${id}`, { cookie });
    expect(page.body).toContain('Trop de chiffres &lt;ici&gt;');
    db.prepare("INSERT INTO edition_feedback (edition_id, item_position, author, text, created_at) VALUES (?, NULL, 'bob', 'avis de bob', '2026-12-07T09:00:00Z')").run(id);
    const bobId = listFeedback(db, id).find((r) => r.author === 'bob')!.id;
    const res = await call(port, 'POST', `/edition/${id}/feedback/delete`, { cookie, form: { csrf, fid: String(bobId) } });
    expect(loc(res)).toMatch(/écrit par un autre membre/);
    expect(listFeedback(db, id)).toHaveLength(3);
  });

  it('validation : une version précise, caduque après correction, notifiée une fois prête', async () => {
    const { db, port, csrf, cookie, sent } = await setup({ VALIDATIONS_REQUIRED: '2' });
    const id = saveDraft(db, DRAFT, '2026-12-07T08:00:00.000Z');
    const hash = approvalStatus(db, id, 2).hash;
    expect((await call(port, 'GET', `/edition?id=${id}`, { cookie })).body).toContain('Il manque 2 validations');

    // Une page ouverte avant une correction ne peut pas valider la nouvelle version.
    await call(port, 'POST', `/edition/${id}/item`, { cookie, form: { csrf, pos: '1', title: 'Corrigé', body: 'Corps 1.' } });
    const stale = await call(port, 'POST', `/edition/${id}/approve`, { cookie, form: { csrf, hash } });
    expect(loc(stale)).toMatch(/a changé depuis l'ouverture/);
    expect(approvalStatus(db, id, 2).valid).toBe(0);

    const fresh = approvalStatus(db, id, 2).hash;
    expect(loc(await call(port, 'POST', `/edition/${id}/approve`, { cookie, form: { csrf, hash: fresh } }))).toMatch(/Validé \(1 \/ 2\)/);
    db.prepare("INSERT INTO edition_approvals VALUES (?, 'bob', ?, '2026-12-07T09:30:00Z')").run(id, fresh);
    expect(approvalStatus(db, id, 2).ready).toBe(true);
    expect((await call(port, 'GET', `/edition?id=${id}`, { cookie })).body).toContain('Prête à publier');

    // Une correction remet les validations à zéro.
    await call(port, 'POST', `/edition/${id}/hook`, { cookie, form: { csrf, text: 'Autre accroche.' } });
    const after = approvalStatus(db, id, 2);
    expect(after.valid).toBe(0);
    expect(after.approvals.map((a) => a.current)).toEqual([false, false]);

    // Notification quand le seuil est franchi.
    const h = after.hash;
    db.prepare("UPDATE edition_approvals SET content_hash = ? WHERE user_name = 'bob'").run(h);
    await call(port, 'POST', `/edition/${id}/approve`, { cookie, form: { csrf, hash: h } });
    expect(sent.map((n) => n.title)).toContain('Tech News 2026-W50 : prête à publier');
    await call(port, 'POST', `/edition/${id}/unapprove`, { cookie, form: { csrf } });
    expect(approvalStatus(db, id, 2).valid).toBe(1);
  });

  it('ton : consignes écrites à la main, effacées, puis résumées depuis les avis', async () => {
    const llm = new MockLlm({ guidance: () => ({ rules: ['Moins de jargon.', '- Accroches plus courtes'] }) });
    const { db, port, csrf, cookie, sent } = await setup({}, llm);
    const id = saveDraft(db, DRAFT, '2026-12-07T08:00:00.000Z');
    await call(port, 'POST', '/ton/save', { cookie, form: { csrf, rules: '1. Pas de superlatifs\n\n<b>Tutoie</b> le lecteur\n' } });
    expect(getGuidance(db)).toMatchObject({ rules: ['Pas de superlatifs', 'bTutoie/b le lecteur'], source: 'manual', updatedBy: 'alice' });
    expect((await call(port, 'GET', '/ton', { cookie })).body).toContain('écrites à la main');
    await call(port, 'POST', '/ton/save', { cookie, form: { csrf, rules: '  ' } });
    expect(getGuidance(db)).toBeUndefined();

    await call(port, 'POST', `/edition/${id}/feedback`, { cookie, form: { csrf, text: 'Trop de jargon' } });
    expect(sent.at(-1)).toMatchObject({ title: 'Tech News : avis de alice', priority: 'low' });
    await call(port, 'POST', '/ton/refresh', { cookie, form: { csrf } });
    await ui!.jobs.idle();
    expect(getGuidance(db)).toMatchObject({ rules: ['Moins de jargon.', 'Accroches plus courtes'], source: 'auto', updatedBy: 'alice' });
    expect(llm.calls[0]!.prompt).toContain('"Trop de jargon"');
  });

  it('bilan : chiffres du mois et texte rédigé à la demande', async () => {
    const llm = new MockLlm({ report: () => ({ text: 'Ce mois-ci, nous avons préparé une édition.' }) });
    const { db, port, csrf, cookie } = await setup({}, llm);
    saveDraft(db, DRAFT, '2026-12-07T08:00:00.000Z');
    const page = await call(port, 'GET', '/bilan?month=2026-12', { cookie });
    expect(page.body).toContain('Décembre 2026');
    expect(page.body).toContain('3 news');
    await call(port, 'POST', '/bilan/write', { cookie, form: { csrf, month: '2026-12' } });
    await ui!.jobs.idle();
    expect((await call(port, 'GET', '/bilan?month=2026-12', { cookie })).body).toContain('nous avons préparé une édition');
    expect(llm.calls[0]!.prompt).toContain('"items_par_rubrique"');
    expect(loc(await call(port, 'POST', '/bilan/write', { cookie, form: { csrf, month: '2026-13' } }))).toMatch(/Mois invalide/);
  });

  it('notification de test depuis le tableau de bord', async () => {
    const { port, csrf, cookie, sent } = await setup();
    const res = await call(port, 'POST', '/notify/test', { cookie, form: { csrf } });
    expect(loc(res)).toMatch(/Envoyée : test/);
    expect(sent).toHaveLength(1);
  });

  it('renvoie les erreurs métier au bureau sans planter', async () => {
    const { db, port, csrf, cookie } = await setup();
    const id = saveDraft(db, DRAFT, '2026-12-07T08:00:00.000Z');
    const res = await call(port, 'POST', `/edition/${id}/drop`, { cookie, form: { pos: '1', csrf } });
    expect(res.status).toBe(303);
    expect(loc(res)).toMatch(/au moins 3 news/);
    expect(getItems(db, id)).toHaveLength(3);
  });

  it('importe un export de discussion et met en pause', async () => {
    const { db, port, csrf, cookie } = await setup();
    const text = '04/12/2026 15:20 - Alice : https://news.test/a\n04/12/2026 15:21 - Bob : https://news.test/a';
    const res = await call(port, 'POST', '/shared/import', { cookie, form: { text, csrf } });
    expect(loc(res)).toMatch(/2 liens trouvés dans l'export, 1 nouveaux/);
    expect((db.prepare('SELECT COUNT(*) AS n FROM group_links').get() as { n: number }).n).toBe(1);
    await call(port, 'POST', '/pause', { cookie, form: { csrf } });
    expect((db.prepare("SELECT value FROM state WHERE key = 'paused'").get() as { value: string }).value).toBe('1');
    const shared = await call(port, 'GET', '/shared', { cookie });
    expect(shared.body).toContain('https://news.test/a');
  });
});

describe('redirection après connexion', () => {
  it('reste sur le site, même avec des chemins tordus', () => {
    expect(safeNext('/edition?id=1#item-2')).toBe('/edition?id=1#item-2');
    for (const evil of ['//evil.test', '/\\evil.test', '/.//evil.test', '/x/..//evil.test', 'https://evil.test', '/%2F%2Fevil.test/../', ' /a', '/login?next=/']) {
      const out = safeNext(evil);
      expect(out.startsWith('//'), evil).toBe(false);
      expect(out.startsWith('/'), evil).toBe(true);
      expect(out, evil).not.toMatch(/^\/[\\/]/);
    }
    expect(safeNext('/.//evil.test')).toBe('/');
    expect(safeNext(null)).toBe('/');
  });
});

describe('rendu HTML', () => {
  it('échappe les interpolations et formate le texte WhatsApp', () => {
    expect(esc(`<a href="x">'`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;');
    expect(html`<p>${'<script>'}</p>`.html).toBe('<p>&lt;script&gt;</p>');
    expect(waFormat('*Titre*\nvoir https://x.test/a?b=1&c=2').html).toBe(
      '<strong>Titre</strong><br>voir <a href="https://x.test/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">https://x.test/a?b=1&amp;c=2</a>',
    );
  });
});
