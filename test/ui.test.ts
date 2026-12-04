import { request } from 'node:http';
import { DateTime } from 'luxon';
import { afterEach, describe, expect, it } from 'vitest';
import { saveDraft, getItems } from '../src/edition/service.js';
import type { Draft } from '../src/editorial/draft.js';
import { esc, html, waFormat } from '../src/ui/html.js';
import { startUi, type UiServer } from '../src/ui/server.js';
import { clockAt, testConfig, testDb } from './helpers.js';
import { MockLlm } from './mock-llm.js';

interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(port: number, method: string, path: string, opts: { host?: string; origin?: string; form?: Record<string, string> } = {}): Promise<Res> {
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

async function setup() {
  const db = testDb();
  const config = testConfig();
  ui = await startUi({ db, config, clock: clockAt('2026-12-07T10:00:00'), llm: () => new MockLlm({}) }, 0);
  const port = (ui.server.address() as { port: number }).port;
  return { db, port, csrf: ui.csrf };
}

describe('interface du bureau', () => {
  it('refuse un hôte inconnu (DNS rebinding)', async () => {
    const { port } = await setup();
    expect((await call(port, 'GET', '/', { host: 'evil.test' })).status).toBe(421);
    expect((await call(port, 'GET', '/', { host: `localhost:${port}` })).status).toBe(200);
  });

  it('affiche les pages avec une CSP stricte et les valeurs échappées', async () => {
    const { db, port } = await setup();
    saveDraft(db, DRAFT, '2026-12-07T08:00:00.000Z');
    for (const path of ['/', '/edition', '/editions', '/articles?q=%25test', '/shared']) {
      const res = await call(port, 'GET', path);
      expect(res.status, path).toBe(200);
      expect(String(res.headers['content-security-policy'])).toMatch(/default-src 'none'; style-src 'nonce-/);
    }
    const page = await call(port, 'GET', '/edition');
    expect(page.body).toContain('Titre &lt;b&gt;1&lt;/b&gt;');
    expect(page.body).not.toContain('Titre <b>1</b>');
    expect(page.body).toContain('DRY_RUN');
    expect((await call(port, 'GET', '/nope')).status).toBe(404);
  });

  it('exige le jeton CSRF et une origine locale pour toute action', async () => {
    const { db, port, csrf } = await setup();
    const id = saveDraft(db, DRAFT, '2026-12-07T08:00:00.000Z');
    const form = { pos: '1', title: 'Nouveau titre', body: 'Corps 1.' };
    expect((await call(port, 'POST', `/edition/${id}/item`, { form })).status).toBe(403);
    expect((await call(port, 'POST', `/edition/${id}/item`, { form: { ...form, csrf: 'faux' } })).status).toBe(403);
    expect((await call(port, 'POST', `/edition/${id}/item`, { form: { ...form, csrf }, origin: 'https://evil.test' })).status).toBe(403);
    expect(getItems(db, id)[0]!.title).toBe('Titre <b>1</b>');

    const ok = await call(port, 'POST', `/edition/${id}/item`, { form: { ...form, csrf }, origin: `http://127.0.0.1:${port}` });
    expect(ok.status).toBe(303);
    expect(getItems(db, id)[0]!.title).toBe('Nouveau titre');
  });

  it('renvoie les erreurs métier au bureau sans planter', async () => {
    const { db, port, csrf } = await setup();
    const id = saveDraft(db, DRAFT, '2026-12-07T08:00:00.000Z');
    const res = await call(port, 'POST', `/edition/${id}/drop`, { form: { pos: '1', csrf } });
    expect(res.status).toBe(303);
    expect(decodeURIComponent(String(res.headers.location)).replace(/\+/g, ' ')).toMatch(/au moins 3 news/);
    expect(getItems(db, id)).toHaveLength(3);
  });

  it('importe un export de discussion et met en pause', async () => {
    const { db, port, csrf } = await setup();
    const text = '04/12/2026 15:20 - Alice : https://news.test/a\n04/12/2026 15:21 - Bob : https://news.test/a';
    const res = await call(port, 'POST', '/shared/import', { form: { text, csrf } });
    expect(decodeURIComponent(String(res.headers.location)).replace(/\+/g, ' ')).toMatch(/2 liens trouvés dans l'export, 1 nouveaux/);
    expect((db.prepare('SELECT COUNT(*) AS n FROM group_links').get() as { n: number }).n).toBe(1);
    await call(port, 'POST', '/pause', { form: { csrf } });
    expect((db.prepare("SELECT value FROM state WHERE key = 'paused'").get() as { value: string }).value).toBe('1');
    const shared = await call(port, 'GET', '/shared');
    expect(shared.body).toContain('https://news.test/a');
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
