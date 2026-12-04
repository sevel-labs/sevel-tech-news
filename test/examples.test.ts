import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isMeaningfulCorrection,
  loadManualExamples,
  parseExamples,
  recentStylePairs,
  recordStylePair,
  renderExamples,
} from '../src/editorial/examples.js';
import { ROOT } from '../src/config.js';
import { testDb } from './helpers.js';

describe('examples.md', () => {
  it('parse les 7 exemples fournis par le bureau', () => {
    const ex = loadManualExamples(join(ROOT, 'config/examples.md'));
    expect(ex).toHaveLength(7);
    expect(ex.map((e) => e.section)).toEqual(['news', 'news', 'news', 'news', 'news', 'repo', 'paper']);
    expect(ex[0]!.title).toBe('DeepSeek publie R1, un modèle de raisonnement sous licence MIT');
    expect(ex[0]!.links).toEqual([
      { label: 'Paper', url: 'https://arxiv.org/abs/2501.12948' },
      { label: 'Repo', url: 'https://github.com/deepseek-ai/DeepSeek-R1' },
    ]);
    expect(ex[0]!.body).toMatch(/^Regardez surtout R1-Zero/);
    expect(ex[0]!.body).not.toMatch(/liens:/);
  });

  it('refuse une section inconnue', () => {
    expect(() => parseExamples('---\nsection: blog\ntitre: x\n\ncorps\n')).toThrow(/section inconnue/);
  });
});

describe('paires de style', () => {
  const pair = (before: string, after: string) => ({ beforeTitle: 'Titre', beforeBody: before, afterTitle: 'Titre', afterBody: after });

  it('écarte les corrections trop proches (Levenshtein < 10)', () => {
    expect(isMeaningfulCorrection(pair('Le modèle est sorti hier.', 'Le modèle est sorti hier'))).toBe(false);
    expect(isMeaningfulCorrection(pair('Une avancée majeure pour l’IA.', 'Le code est publié sous MIT.'))).toBe(true);
  });

  it('enregistre les paires utiles et renvoie les 4 plus récentes', () => {
    const db = testDb();
    expect(recordStylePair(db, null, pair('Texte du bot.', 'Texte du bot'), '2026-12-01T10:00:00Z')).toBe(false);
    for (let i = 0; i < 6; i++) {
      expect(recordStylePair(db, null, pair(`Version ${i} du bot, avec un cliché.`, `Version ${i} corrigée, sobre et précise.`), `2026-12-0${i + 1}T10:00:00Z`)).toBe(true);
    }
    const pairs = recentStylePairs(db);
    expect(pairs).toHaveLength(4);
    expect(pairs[0]!.beforeBody).toContain('Version 5');
    expect(pairs[3]!.beforeBody).toContain('Version 2');
  });

  it('présente les exemples comme du ton, pas comme des news', () => {
    const text = renderExamples(parseExamples('---\nsection: news\ntitre: T\n\nCorps.\n\nliens: Article | https://x.y'), [pair('Avant, avec un cliché.', 'Après, sans aucun cliché.')]);
    expect(text).toMatch(/sujets anciens/);
    expect(text).toMatch(/Version du bot/);
    expect(text).toMatch(/Version corrigée par le bureau/);
  });
});
