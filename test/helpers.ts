import { DateTime } from 'luxon';
import { ROOT, loadConfig, type Config } from '../src/config.js';
import { openDb, type DB } from '../src/db/db.js';
import { FakeClock } from '../src/util/clock.js';

export const ZONE = 'Europe/Paris';

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ root: ROOT, env: { BUREAU_NUMBERS: '33600000001,33600000002', ...env } });
}

export function testDb(): DB {
  return openDb(':memory:');
}

export function clockAt(iso: string): FakeClock {
  return new FakeClock(DateTime.fromISO(iso, { zone: ZONE }));
}

/** fetch factice : associe un préfixe d'URL à une réponse. */
export function fakeFetch(routes: Record<string, unknown | ((url: string) => unknown)>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const key = Object.keys(routes)
      .filter((k) => url.startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    if (!key) return new Response('not found', { status: 404 });
    const route = routes[key];
    const body = typeof route === 'function' ? (route as (u: string) => unknown)(url) : route;
    if (body instanceof Response) return body;
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return new Response(text, { status: 200 });
  }) as typeof fetch;
}
