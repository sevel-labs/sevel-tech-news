import type { DateTime } from 'luxon';
import type { ReactionWeights } from '../config.js';
import type { DB } from '../db/db.js';
import { scoredItems, tagScores, type ScoredItem } from '../feedback/scoring.js';
import { toDbDate } from '../util/clock.js';

export const TASTE_WEEKS = 12;

function fmt(it: ScoredItem): string {
  return `- [${it.theme}/${it.kind}, score relatif ${it.relative.toFixed(1)}] ${it.title}\n  ${it.body}`;
}

/** Contexte "goût du groupe" envoyé à l'étape de sélection, calculé sur les 12 dernières semaines. */
export function buildTasteContext(db: DB, w: ReactionWeights, now: DateTime): string {
  const items = scoredItems(db, w, toDbDate(now.minus({ weeks: TASTE_WEEKS })));
  if (!items.length) {
    return [
      "Pas encore d'historique de réactions : c'est l'une des premières éditions.",
      'Applique simplement les règles de composition (dosage IA/ML, un item explore, pas de remplissage).',
    ].join('\n');
  }

  const byRelative = (a: ScoredItem, b: ScoredItem) => b.relative - a.relative;
  const news = items.filter((i) => i.section === 'news').sort(byRelative);
  const repos = items.filter((i) => i.section === 'repo').sort(byRelative);
  const papers = items.filter((i) => i.section === 'paper').sort(byRelative);
  const parts: string[] = [
    `Réactions du groupe sur les ${TASTE_WEEKS} dernières semaines (${items.length} items publiés). Le score relatif compare un item à la moyenne de son édition.`,
  ];
  if (news.length) {
    parts.push('News les mieux reçues :\n' + news.slice(0, 6).map(fmt).join('\n'));
    const worst = news.slice(-3).filter((i) => !news.slice(0, 6).includes(i));
    if (worst.length) parts.push('News les moins bien reçues :\n' + worst.reverse().map(fmt).join('\n'));
  }
  if (repos.length) parts.push('Repos les mieux reçus :\n' + repos.slice(0, 3).map(fmt).join('\n'));
  if (papers.length) parts.push('Papers les mieux reçus :\n' + papers.slice(0, 3).map(fmt).join('\n'));

  const tags = tagScores(items);
  parts.push(
    'Score lissé par tag (n = nombre d\'items publiés ; un n faible veut dire peu d\'exposition, donc peu de certitude) :\n' +
      tags.map((t) => `- ${t.dimension}=${t.value} : n=${t.n}, score ${t.smoothed.toFixed(2)}`).join('\n'),
  );
  return parts.join('\n\n');
}
