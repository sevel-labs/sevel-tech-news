import { describe, expect, it } from 'vitest';
import { GeminiClient } from '../src/llm/gemini.js';
import type { LlmRequest } from '../src/llm/types.js';
import { assertPublicUrl, httpTextPublic, isPrivateAddress, UnsafeUrlError } from '../src/util/http.js';

const publicDns = (async () => [{ address: '93.184.216.34', family: 4 }]) as never;
const privateDns = (async () => [{ address: '192.168.1.1', family: 4 }]) as never;

describe('pages tierces : SSRF', () => {
  it('reconnaît les adresses internes', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['93.184.216.34', '1.1.1.1', '172.32.0.1', '2606:4700::1111', '::ffff:5db8:d822', '2002:5db8:d822::1']) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it('juge les IPv6 qui embarquent une IPv4 sur cette IPv4, quelle que soit leur écriture', () => {
    for (const ip of [
      '::ffff:7f00:1', // ::ffff:127.0.0.1 tel que le réécrit l'analyseur d'URL
      '0:0:0:0:0:ffff:c0a8:0101', // 192.168.1.1
      '::ffff:169.254.169.254',
      '::7f00:1', // IPv4 compatible
      '64:ff9b::a00:1', // NAT64 vers 10.0.0.1
      '2002:c0a8:0101::1', // 6to4 vers 192.168.1.1
      '2001:0:4136:e378::1', // Teredo
      'fe80::1%eth0',
      'pas-une-ip::zz',
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it('refuse les hôtes IPv6 littéraux, même déguisés', async () => {
    await expect(assertPublicUrl('http://[::ffff:127.0.0.1]/', publicDns)).rejects.toThrow(/IPv6 littéral/);
    await expect(assertPublicUrl('http://[2606:4700::1111]/', publicDns)).rejects.toThrow(/IPv6 littéral/);
  });

  it('refuse un nom qui résout vers une IPv6 interne', async () => {
    const v6Dns = (async () => [{ address: '::ffff:7f00:1', family: 6 }]) as never;
    await expect(assertPublicUrl('https://evil.example/', v6Dns)).rejects.toThrow(/adresse interne/);
  });

  it('refuse les schémas non http, localhost et les hôtes qui résolvent en interne', async () => {
    await expect(assertPublicUrl('file:///etc/passwd', publicDns)).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl('http://localhost:8080/', publicDns)).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl('http://127.0.0.1/', publicDns)).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl('http://[::1]/', publicDns)).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl('https://box.example/', privateDns)).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl('https://example.com/a', publicDns)).resolves.toBeInstanceOf(URL);
  });

  it('revérifie chaque redirection', async () => {
    const fetch = (async (url: string) =>
      url.startsWith('https://example.com')
        ? new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } })
        : new Response('secret')) as typeof globalThis.fetch;
    await expect(httpTextPublic('https://example.com/r', { fetch, resolve: publicDns })).rejects.toThrow(/interne/);
  });

  it('plafonne la taille lue', async () => {
    const big = 'x'.repeat(5_000);
    const fetch = (async () => new Response(big)) as typeof globalThis.fetch;
    const text = await httpTextPublic('https://example.com/', { fetch, resolve: publicDns, maxBytes: 1_000 });
    expect(text.length).toBe(1_000);
  });
});

describe('Gemini : modèles de secours', () => {
  const req: LlmRequest = { role: 'writer', system: '', prompt: 'p', jsonSchema: {}, label: 'select' };

  it('passe au modèle suivant quand le principal reste saturé', async () => {
    const tried: string[] = [];
    const client = new GeminiClient({
      apiKey: 'test',
      models: { shortlist: 'lite', writer: 'hydrogen', critic: 'lite' },
      fallbacks: ['flash-38', 'flash-36'],
      retryDelaysMs: [0],
      generate: async (model) => {
        tried.push(model);
        if (model === 'hydrogen') throw Object.assign(new Error('high demand'), { status: 503 });
        return { text: '{}', model };
      },
    });
    await expect(client.complete(req)).resolves.toEqual({ text: '{}', model: 'flash-38' });
    expect(tried).toEqual(['hydrogen', 'hydrogen', 'flash-38']);
  });

  it('ne réessaie pas une erreur définitive', async () => {
    const tried: string[] = [];
    const client = new GeminiClient({
      apiKey: 'test',
      models: { shortlist: 'lite', writer: 'hydrogen', critic: 'lite' },
      fallbacks: ['flash-38'],
      retryDelaysMs: [0],
      generate: async (model) => {
        tried.push(model);
        throw Object.assign(new Error('invalid argument'), { status: 400 });
      },
    });
    await expect(client.complete(req)).rejects.toThrow(/invalid argument/);
    expect(tried).toEqual(['hydrogen']);
  });

  it('échoue proprement quand tous les modèles sont saturés', async () => {
    const client = new GeminiClient({
      apiKey: 'test',
      models: { shortlist: 'lite', writer: 'hydrogen', critic: 'lite' },
      fallbacks: ['flash-38'],
      retryDelaysMs: [],
      generate: async () => {
        throw Object.assign(new Error('{"error":{"code":503}}'), {});
      },
    });
    await expect(client.complete(req)).rejects.toThrow(/tous les modèles sont indisponibles \(hydrogen, flash-38\)/);
  });
});
