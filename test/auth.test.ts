import { describe, expect, it } from 'vitest';
import {
  checkCredentials,
  createSession,
  deleteSession,
  generatePassword,
  getSession,
  hashPassword,
  listUsers,
  LoginLimiter,
  removeUser,
  setUser,
  verifyPassword,
} from '../src/ui/auth.js';
import { testDb } from './helpers.js';

const NOW = '2026-12-07T10:00:00.000Z';

describe('comptes de l’interface', () => {
  it('hache les mots de passe avec scrypt et un sel', async () => {
    const a = await hashPassword('un mot de passe');
    const b = await hashPassword('un mot de passe');
    expect(a).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword('un mot de passe', a)).toBe(true);
    expect(await verifyPassword('un autre', a)).toBe(false);
    expect(await verifyPassword('x', 'n’importe quoi')).toBe(false);
  });

  it('génère des mots de passe longs et variés', () => {
    const p = generatePassword();
    expect(p).toMatch(/^[A-Za-z2-9]{4}(-[A-Za-z2-9]{4}){3}$/);
    expect(generatePassword()).not.toBe(p);
  });

  it('crée, vérifie, change et supprime un compte ; un nouveau mot de passe ferme les sessions', async () => {
    const db = testDb();
    expect(await setUser(db, 'alice', 'premier-mot-de-passe', NOW)).toBe('created');
    await expect(setUser(db, 'Alice Martin', 'premier-mot-de-passe', NOW)).rejects.toThrow(/nom invalide/);
    await expect(setUser(db, 'bob', 'court', NOW)).rejects.toThrow(/trop court/);
    expect(await checkCredentials(db, ' Alice ', 'premier-mot-de-passe')).toBe(true);
    expect(await checkCredentials(db, 'alice', 'faux')).toBe(false);
    expect(await checkCredentials(db, 'inconnu', 'premier-mot-de-passe')).toBe(false);

    const { token } = createSession(db, 'alice', NOW, '2026-12-08T10:00:00.000Z');
    expect(getSession(db, token, NOW)?.user).toBe('alice');
    expect(await setUser(db, 'alice', 'second-mot-de-passe', NOW)).toBe('updated');
    expect(getSession(db, token, NOW)).toBeUndefined();
    expect(listUsers(db)).toMatchObject([{ name: 'alice', sessions: 0 }]);
    expect(removeUser(db, 'alice')).toBe(true);
    expect(listUsers(db)).toEqual([]);
  });

  it('sessions : jeton stocké haché, expiration, déconnexion', async () => {
    const db = testDb();
    await setUser(db, 'alice', 'premier-mot-de-passe', NOW);
    const { token, session } = createSession(db, 'alice', NOW, '2026-12-08T10:00:00.000Z');
    expect(session.csrf).toHaveLength(32);
    expect(db.prepare('SELECT token_hash FROM ui_sessions').get()).not.toEqual({ token_hash: token });
    expect(getSession(db, token, '2026-12-08T09:59:59.000Z')?.csrf).toBe(session.csrf);
    expect(getSession(db, token, '2026-12-08T10:00:00.000Z')).toBeUndefined();
    const second = createSession(db, 'alice', NOW, '2026-12-08T10:00:00.000Z');
    deleteSession(db, second.token);
    expect(getSession(db, second.token, NOW)).toBeUndefined();
    expect(getSession(db, undefined, NOW)).toBeUndefined();
  });

  it('limite les tentatives par adresse et par compte', () => {
    const l = new LoginLimiter(60_000, 3, 5);
    for (let i = 0; i < 3; i++) l.fail('1.1.1.1', 'alice', 1000 + i);
    expect(l.retryAfter('1.1.1.1', 'bob', 2000)).toBeGreaterThan(0);
    expect(l.retryAfter('2.2.2.2', 'alice', 2000)).toBe(0);
    l.fail('2.2.2.2', 'alice', 2000);
    l.fail('3.3.3.3', 'alice', 2000);
    expect(l.retryAfter('4.4.4.4', 'alice', 3000)).toBeGreaterThan(0);
    expect(l.retryAfter('1.1.1.1', 'bob', 62_000)).toBe(0);
    l.succeed('2.2.2.2');
    expect(l.retryAfter('2.2.2.2', 'carol', 3000)).toBe(0);
  });
});
