import { describe, expect, it } from 'vitest';
import { compileBlacklist, lintHook, lintItems, replaceEmDashes, type LintRule } from '../src/editorial/lint.js';
import type { DraftItem } from '../src/editorial/types.js';
import { testConfig } from './helpers.js';

const blacklist = compileBlacklist(testConfig().blacklist);

function item(body: string, extra: Partial<DraftItem> = {}): DraftItem {
  return { section: 'news', slot: 'exploit', theme: 'llm', kind: 'launch', articleIds: [1], links: [], angle: '', title: 'Un titre factuel', body, ...extra };
}

function rules(items: DraftItem[]): LintRule[] {
  return lintItems(items, blacklist).map((i) => i.rule);
}

describe('lint', () => {
  it('laisse passer un texte propre', () => {
    expect(rules([item("Le modèle tient sur un laptop. Je doute du benchmark maison, publié sans code.")])).toEqual([]);
  });

  it('limite le titre à 80 caractères et le corps à 650 (news) ou 550 (rubrique)', () => {
    expect(rules([item('Court.', { title: 'x'.repeat(81) })])).toContain('title_length');
    expect(rules([item('a'.repeat(651))])).toContain('body_length');
    expect(rules([item('a'.repeat(600))])).not.toContain('body_length');
    expect(rules([item('a'.repeat(600), { section: 'repo' })])).toContain('body_length');
  });

  it('refuse tirets cadratins et demi-cadratins, points d’exclamation et emojis', () => {
    expect(rules([item('Le modèle — enfin — est sorti.')])).toContain('dash');
    expect(rules([item('Entre 10 – 20 Go.')])).toContain('dash');
    expect(rules([item('Il est sorti !')])).toContain('exclamation');
    expect(rules([item('Il est sorti 🚀.')])).toContain('emoji');
    expect(rules([item('Sorti.', { title: 'Enfin !' })])).toContain('exclamation');
  });

  it('repère le tutoiement, pas "le ton" ni les mots qui contiennent ces lettres', () => {
    expect(rules([item('Si tu fais du RL, lis la section 4.')])).toContain('tutoiement');
    expect(rules([item('Teste-le sur ton laptop.')])).toContain('tutoiement');
    expect(rules([item('Garde-le pour toi.')])).toContain('tutoiement');
    expect(rules([item('Regarde tes notebooks.')])).toContain('tutoiement');
    expect(rules([item('Le ton du rapport est prudent. Une tâche totale, des tests tutorés.')])).toEqual([]);
  });

  it('applique la liste noire, mots entiers et expressions', () => {
    expect(rules([item('Un outil révolutionnaire.')])).toContain('blacklist');
    expect(rules([item("Il est important de noter que le code est publié.")])).toContain('blacklist');
    expect(rules([item("C'est un écosystème riche.")])).toContain('blacklist');
    expect(rules([item("A l’heure où tout change.")])).not.toContain('blacklist');
    expect(rules([item("À l’heure où tout change.")])).toContain('blacklist');
  });

  it('repère "de quoi + infinitif" en fin de phrase seulement', () => {
    expect(rules([item('Le code est publié, de quoi faire réfléchir.')])).toContain('blacklist');
    expect(rules([item('Il a de quoi convaincre les sceptiques. Le code suit.')])).toContain('blacklist');
    expect(rules([item('On ne sait pas de quoi le modèle est capable en production.')])).toEqual([]);
  });

  it('impose de la variété dans les débuts', () => {
    const r = rules([item('Le modèle sort.'), item('Le modèle de code aussi.')]);
    expect(r).toContain('same_start');
    const announce = rules([item('Mistral publie un modèle.'), item('Google DeepMind annonce un agent.'), item('Une faille dans xz.')]);
    expect(announce.filter((x) => x === 'announce_start')).toHaveLength(1);
  });

  it('contrôle l’accroche', () => {
    expect(lintHook('Cette semaine, des modèles.', blacklist).map((i) => i.rule)).toContain('hook_start');
    expect(lintHook('x'.repeat(141), blacklist).map((i) => i.rule)).toContain('hook_length');
    expect(lintHook('Un modèle de 1,5B tourne sur un laptop, et la distillation y est pour beaucoup.', blacklist)).toEqual([]);
  });

  it('remplace les tirets cadratins restants par une virgule', () => {
    expect(replaceEmDashes('Le modèle — publié hier — tient en 2 Go.')).toBe('Le modèle, publié hier, tient en 2 Go.');
    expect(replaceEmDashes('Il est sorti — enfin.')).toBe('Il est sorti, enfin.');
  });
});
