import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type FetchLike = typeof fetch;
export type Resolver = typeof lookup;

export const USER_AGENT = 'SevelTechNewsBot/0.1 (+https://github.com/sevel-labs/sevel-tech-news)';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
  ) {
    super(`HTTP ${status} sur ${url}`);
  }
}

export interface HttpOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  headers?: Record<string, string>;
  retries?: number;
}

/** GET avec timeout, User-Agent et quelques relances sur erreur réseau ou 5xx/429. */
export async function httpGet(url: string, opts: HttpOptions = {}): Promise<Response> {
  const f = opts.fetch ?? fetch;
  const retries = opts.retries ?? 2;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await f(url, {
        headers: { 'User-Agent': USER_AGENT, ...opts.headers },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
        redirect: 'follow',
      });
      if (res.ok) return res;
      if (res.status >= 500 || res.status === 429) {
        lastErr = new HttpError(res.status, url);
      } else {
        throw new HttpError(res.status, url);
      }
    } catch (err) {
      if (err instanceof HttpError && err.status < 500 && err.status !== 429) throw err;
      lastErr = err;
    }
    if (attempt < retries) await sleep(1000 * 2 ** attempt);
  }
  throw lastErr;
}

export async function httpText(url: string, opts?: HttpOptions): Promise<string> {
  return (await httpGet(url, opts)).text();
}

export async function httpJson<T = unknown>(url: string, opts?: HttpOptions): Promise<T> {
  return (await httpGet(url, opts)).json() as Promise<T>;
}

// --- Pages de sites tiers ---------------------------------------------------

/** Taille maximale lue pour une page tierce : au-delà, le corps est coupé (protection mémoire de jsdom). */
export const MAX_PAGE_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export class UnsafeUrlError extends Error {}

/** Adresse interne : boucle locale, réseau privé, lien local, CGNAT, multicast, réservé. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return (
      a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateAddress(mapped[1]!);
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith('ff');
}

/** Refuse les schémas autres que http(s) et les hôtes qui résolvent vers une adresse interne. */
export async function assertPublicUrl(raw: string, resolve: Resolver = lookup): Promise<URL> {
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UnsafeUrlError(`schéma refusé : ${u.protocol}`);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new UnsafeUrlError(`hôte interne refusé : ${host}`);
  }
  const addrs = isIP(host) ? [{ address: host }] : await resolve(host, { all: true });
  for (const { address } of addrs) {
    if (isPrivateAddress(address)) throw new UnsafeUrlError(`${host} résout vers une adresse interne (${address})`);
  }
  return u;
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > maxBytes * 4) throw new Error(`page trop lourde (${declared} octets)`);
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    chunks.push(value);
    if (total >= maxBytes) {
      await reader.cancel();
      break;
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks).subarray(0, maxBytes));
}

/**
 * GET d'une page d'un site tiers (URL issue d'un flux ou de HN, donc non fiable) :
 * http(s) seulement, hôtes internes refusés à chaque redirection, corps plafonné à MAX_PAGE_BYTES.
 * Limite connue : la résolution DNS est refaite par fetch (fenêtre de DNS rebinding), acceptable
 * pour un bot qui ne fait que des GET sans identifiants.
 */
export async function httpTextPublic(
  url: string,
  opts: HttpOptions & { maxBytes?: number; resolve?: Resolver } = {},
): Promise<string> {
  const f = opts.fetch ?? fetch;
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicUrl(current, opts.resolve);
    const res = await f(current, {
      headers: { 'User-Agent': USER_AGENT, ...opts.headers },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new HttpError(res.status, current);
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok) throw new HttpError(res.status, current);
    return readCapped(res, opts.maxBytes ?? MAX_PAGE_BYTES);
  }
  throw new Error(`trop de redirections depuis ${url}`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Retire les balises HTML et compacte les espaces. */
export function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#039;|&rsquo;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1).trimEnd() + '…';
}
