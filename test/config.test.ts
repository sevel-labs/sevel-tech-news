import { describe, expect, it } from 'vitest';
import { ConfigError, parseEnv, parseWeights } from '../src/config.js';
import { migrate } from '../src/db/db.js';
import { normalizeEmoji } from '../src/util/emoji.js';
import { testConfig, testDb } from './helpers.js';

describe('config', () => {
  it('charge les fichiers du repo', () => {
    const c = testConfig();
    expect(c.sources.length).toBeGreaterThan(5);
    expect(c.tags.theme).toContain('llm');
    expect(c.blacklist).toContain('révolutionnaire');
    expect(c.env.BUREAU_NUMBERS).toEqual(['33600000001', '33600000002']);
  });

  it('garde le dry-run actif sauf DRY_RUN=0 explicite', () => {
    expect(parseEnv({}).DRY_RUN).toBe(true);
    expect(parseEnv({ DRY_RUN: '1' }).DRY_RUN).toBe(true);
    expect(parseEnv({ DRY_RUN: 'false' }).DRY_RUN).toBe(true);
    expect(parseEnv({ DRY_RUN: '0' }).DRY_RUN).toBe(false);
  });

  it('traite une variable vide comme absente', () => {
    expect(parseEnv({ TECH_NEWS_GROUP_JID: '', DRAFT_DAY: '' }).DRAFT_DAY).toBe(1);
  });

  it('refuse un numéro avec + et un JID qui n’est pas un groupe', () => {
    expect(() => parseEnv({ BUREAU_NUMBERS: '+33600000000' })).toThrow(ConfigError);
    expect(() => parseEnv({ TECH_NEWS_GROUP_JID: '33600000000@s.whatsapp.net' })).toThrow(ConfigError);
    expect(() => parseEnv({ MIN_NEWS: '5', MAX_NEWS: '3' })).toThrow(ConfigError);
  });
});

describe('emojis et poids', () => {
  it('retire teintes de peau et U+FE0F', () => {
    expect(normalizeEmoji('👍🏽')).toBe('👍');
    expect(normalizeEmoji('❤️')).toBe('❤');
    expect(normalizeEmoji('❤')).toBe('❤');
  });

  it('normalise les clés du fichier de poids', () => {
    const w = parseWeights({ default_weight: 1, weights: { '❤️': 1, '👎🏿': -1 } });
    expect(w.weights.get('❤')).toBe(1);
    expect(w.weights.get('👎')).toBe(-1);
  });

  it('lit le fichier fourni par le bureau', () => {
    const { weights } = testConfig();
    expect(weights.defaultWeight).toBe(1);
    expect(weights.weights.get('🔥')).toBe(2);
    expect(weights.weights.get('❤')).toBe(1);
    expect(weights.weights.get('😴')).toBe(-1);
  });
});

describe('migrations', () => {
  it('sont idempotentes', () => {
    const db = testDb();
    expect(migrate(db)).toEqual([]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    expect(tables.map((t: any) => t.name)).toEqual(
      expect.arrayContaining(['articles', 'editions', 'edition_items', 'reactions', 'schema_migrations', 'state', 'style_examples', 'swap_pool']),
    );
  });
});
