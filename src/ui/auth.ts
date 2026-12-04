import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { DB } from '../db/db.js';

/** Comptes de l'interface : un par membre du bureau, créés en ligne de commande. */

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const KEY_LEN = 32;
export const SESSION_DAYS = 30;
export const SESSION_COOKIE = 'stn_session';

function scrypt(password: string, salt: Buffer, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCb(password, salt, KEY_LEN, opts, (err, key) => (err ? reject(err) : resolve(key))));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, n, r, p, salt, key] = stored.split('$');
  if (algo !== 'scrypt' || !n || !r || !p || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64url');
  const got = await scrypt(password, Buffer.from(salt, 'base64url'), { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Mot de passe aléatoire lisible (sans caractères ambigus), environ 95 bits d'entropie. */
export function generatePassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(16);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return [chars.slice(0, 4), chars.slice(4, 8), chars.slice(8, 12), chars.slice(12, 16)].map((g) => g.join('')).join('-');
}

export const USER_NAME_RE = /^[a-z][a-z0-9_-]{1,31}$/;

export class AuthError extends Error {}

export async function setUser(db: DB, name: string, password: string, now: string): Promise<'created' | 'updated'> {
  if (!USER_NAME_RE.test(name)) throw new AuthError('nom invalide : minuscules, chiffres, _ ou -, 2 à 32 caractères');
  if (password.length < 12) throw new AuthError('mot de passe trop court (12 caractères au moins)');
  const hash = await hashPassword(password);
  const exists = db.prepare('SELECT 1 FROM ui_users WHERE name = ?').get(name);
  db.transaction(() => {
    db.prepare('INSERT INTO ui_users (name, pass_hash, created_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET pass_hash = excluded.pass_hash').run(name, hash, now);
    // Un nouveau mot de passe déconnecte les sessions existantes.
    db.prepare('DELETE FROM ui_sessions WHERE user_name = ?').run(name);
  })();
  return exists ? 'updated' : 'created';
}

export function removeUser(db: DB, name: string): boolean {
  return db.prepare('DELETE FROM ui_users WHERE name = ?').run(name).changes > 0;
}

export function listUsers(db: DB): { name: string; created_at: string; sessions: number }[] {
  return db
    .prepare(
      `SELECT u.name, u.created_at, (SELECT COUNT(*) FROM ui_sessions s WHERE s.user_name = u.name) AS sessions
       FROM ui_users u ORDER BY u.name`,
    )
    .all() as { name: string; created_at: string; sessions: number }[];
}

/** Hachage factice pour garder un temps de réponse constant quand le compte n'existe pas. */
let dummyHash: Promise<string> | undefined;

export async function checkCredentials(db: DB, name: string, password: string): Promise<boolean> {
  const row = db.prepare('SELECT pass_hash FROM ui_users WHERE name = ?').get(name.trim().toLowerCase()) as { pass_hash: string } | undefined;
  if (!row) {
    await verifyPassword(password, await (dummyHash ??= hashPassword('compte-inexistant')));
    return false;
  }
  return verifyPassword(password, row.pass_hash);
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export interface Session {
  user: string;
  csrf: string;
}

export function createSession(db: DB, user: string, nowIso: string, expiresIso: string): { token: string; session: Session } {
  const token = randomBytes(32).toString('base64url');
  const csrf = randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO ui_sessions (token_hash, user_name, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(sha256(token), user, csrf, nowIso, expiresIso);
  return { token, session: { user, csrf } };
}

export function getSession(db: DB, token: string | undefined, nowIso: string): Session | undefined {
  if (!token || token.length > 100) return undefined;
  const row = db.prepare('SELECT user_name, csrf, expires_at FROM ui_sessions WHERE token_hash = ?').get(sha256(token)) as
    | { user_name: string; csrf: string; expires_at: string }
    | undefined;
  if (!row) return undefined;
  if (row.expires_at <= nowIso) {
    db.prepare('DELETE FROM ui_sessions WHERE token_hash = ?').run(sha256(token));
    return undefined;
  }
  return { user: row.user_name, csrf: row.csrf };
}

export function deleteSession(db: DB, token: string | undefined): void {
  if (token) db.prepare('DELETE FROM ui_sessions WHERE token_hash = ?').run(sha256(token));
}

export function purgeSessions(db: DB, nowIso: string): void {
  db.prepare('DELETE FROM ui_sessions WHERE expires_at <= ?').run(nowIso);
}

/**
 * Limite les tentatives de connexion : 5 échecs par adresse et 10 par compte sur 15 minutes.
 * Une connexion réussie remet le compteur de l'adresse à zéro.
 */
export class LoginLimiter {
  private failures = new Map<string, number[]>();

  constructor(
    private readonly windowMs = 15 * 60_000,
    private readonly perIp = 5,
    private readonly perUser = 10,
  ) {}

  private recent(key: string, now: number): number[] {
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  /** Secondes à attendre avant une nouvelle tentative, 0 si elle est permise. */
  retryAfter(ip: string, user: string, now: number): number {
    const checks: [string, number][] = [
      [`ip:${ip}`, this.perIp],
      [`user:${user}`, this.perUser],
    ];
    let wait = 0;
    for (const [key, max] of checks) {
      const list = this.recent(key, now);
      if (list.length >= max) wait = Math.max(wait, Math.ceil((list[0]! + this.windowMs - now) / 1000));
    }
    return wait;
  }

  fail(ip: string, user: string, now: number): void {
    for (const key of [`ip:${ip}`, `user:${user}`]) this.failures.set(key, [...this.recent(key, now), now]);
  }

  succeed(ip: string): void {
    this.failures.delete(`ip:${ip}`);
  }
}
