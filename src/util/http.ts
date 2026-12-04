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

function isPrivateV4(bytes: number[]): boolean {
  const [a, b] = bytes as [number, number];
  return (
    a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224
  );
}

/** Développe une adresse IPv6 (forme courte, hexadécimale ou à queue IPv4) en 16 octets. */
export function ipv6Bytes(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/%.*$/, '');
  const v4tail = s.match(/:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4tail) {
    const p = v4tail[1]!.split('.').map(Number);
    s = s.slice(0, -v4tail[1]!.length) + `${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.flatMap((g) => {
    const n = parseInt(g, 16);
    return [n >> 8, n & 0xff];
  });
}

/**
 * Adresse interne : boucle locale, réseau privé, lien local, CGNAT, multicast, réservé.
 * En IPv6, les adresses qui embarquent une IPv4 (mappée ::ffff:0:0/96, compatible ::/96,
 * NAT64 64:ff9b::/96, 6to4 2002::/16) sont jugées sur leur IPv4 ; Teredo (2001::/32) est refusé.
 */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return isPrivateV4(ip.split('.').map(Number));
  const b = ipv6Bytes(ip);
  if (!b) return true; // illisible : on refuse
  const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return isPrivateV4(b.slice(12));
  if (zeros(0, 12)) return true; // ::, ::1 et IPv4 compatibles (obsolètes)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return isPrivateV4(b.slice(12));
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateV4(b.slice(2, 6));
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true; // Teredo
  if ((b[0]! & 0xfe) === 0xfc) return true; // fc00::/7, adresses uniques locales
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return true; // fe80::/10, lien local
  if (b[0] === 0xff) return true; // multicast
  return false;
}

/** Refuse les schémas autres que http(s) et les hôtes qui résolvent vers une adresse interne. */
export async function assertPublicUrl(raw: string, resolve: Resolver = lookup): Promise<URL> {
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UnsafeUrlError(`schéma refusé : ${u.protocol}`);
  // Aucun site de news n'utilise une adresse IPv6 brute comme hôte : on refuse, sans chercher à l'interpréter.
  if (u.hostname.startsWith('[')) throw new UnsafeUrlError(`hôte IPv6 littéral refusé : ${u.hostname}`);
  const host = u.hostname;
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
