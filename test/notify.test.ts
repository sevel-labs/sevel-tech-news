import { describe, expect, it } from 'vitest';
import { setState } from '../src/db/db.js';
import { createNotifier } from '../src/notify/index.js';
import { testConfig, testDb } from './helpers.js';

function recorder(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('', { status });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

describe('notifications', () => {
  it('aucun canal par défaut', async () => {
    const n = createNotifier(testDb(), testConfig());
    expect(n.channels).toEqual([]);
    expect(await n.send({ title: 't', body: 'b' })).toEqual([]);
  });

  it('ntfy : titre encodé, lien cliquable vers l’adresse publique, jeton facultatif', async () => {
    const db = testDb();
    const { calls, fetch } = recorder();
    const config = testConfig({ NOTIFY_NTFY_URL: 'https://ntfy.sh/sujet-test', NOTIFY_NTFY_TOKEN: 'tk_test', UI_PUBLIC_URL: 'https://technews.example.test/' });
    const n = createNotifier(db, config, { fetch });
    const res = await n.send({ title: 'Brouillon prêt é', body: '7 items', path: '/edition?id=3', priority: 'high', tags: ['newspaper'] });
    expect(res).toEqual([{ channel: 'ntfy', ok: true }]);
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(calls[0]!.url).toBe('https://ntfy.sh/sujet-test');
    expect(Buffer.from(h.Title!.slice(10, -2), 'base64').toString()).toBe('Brouillon prêt é');
    expect(h).toMatchObject({ Priority: '4', Tags: 'newspaper', Click: 'https://technews.example.test/edition?id=3', Authorization: 'Bearer tk_test' });
  });

  it('webhook Discord ou Slack, adresse du tunnel temporaire, échec sans exception', async () => {
    const db = testDb();
    setState(db, 'ui_public_url', 'https://abc.trycloudflare.com');
    const { calls, fetch } = recorder(500);
    const config = testConfig({ NOTIFY_WEBHOOK_URL: 'https://discord.test/api/webhooks/1/x' });
    const n = createNotifier(db, config, { fetch });
    const res = await n.send({ title: 'T', body: 'B', path: '/' });
    expect(res).toEqual([{ channel: 'discord', ok: false, error: 'HTTP 500' }]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ content: '**T**\nB\nhttps://abc.trycloudflare.com/', allowed_mentions: { parse: [] } });

    const slack = createNotifier(db, testConfig({ NOTIFY_WEBHOOK_URL: 'https://hooks.slack.test/x', NOTIFY_WEBHOOK_FORMAT: 'slack' }), { fetch: recorder().fetch });
    expect(slack.channels).toEqual(['slack']);
  });

  it('bureau de la machine (notify-send)', async () => {
    const shown: string[] = [];
    const n = createNotifier(testDb(), testConfig({ NOTIFY_DESKTOP: '1' }), { spawnDesktop: (t, b) => void shown.push(`${t}|${b}`) });
    await n.send({ title: 'T', body: 'B' });
    expect(shown).toEqual(['T|B']);
  });
});
