import type { DateTime } from 'luxon';
import type { Draft } from './draft.js';
import type { DraftItem } from './types.js';
import { SECTION_LABEL } from './write.js';

/** "semaine du 7 décembre" : lundi de la semaine ISO, en français. */
export function weekLabel(weekStart: DateTime): string {
  return `semaine du ${weekStart.setLocale('fr').toFormat('d LLLL')}`;
}

export function renderHeader(weekStart: DateTime, hook: string): string {
  return `🗞️ Tech News · ${weekLabel(weekStart)}\n${hook}`;
}

/**
 * Titre d'une rubrique après le préfixe "Repo de la semaine : " : un titre de la forme "llm.asm : …"
 * donnerait deux deux-points de suite, le second devient une virgule.
 */
export function rubriqueTitle(title: string): string {
  return title.replace(/^(?:(?:Repo|Paper) de la semaine\s*:\s*)/i, '').replace(/\s+:\s+/, ', ');
}

/** Message WhatsApp d'un item, exactement tel qu'il sera publié. */
export function renderItemMessage(it: DraftItem): string {
  const title = it.section === 'news' ? it.title : `${SECTION_LABEL[it.section]} : ${rubriqueTitle(it.title)}`;
  const links =
    it.links.length === 1 ? [`🔗 ${it.links[0]!.url}`] : it.links.map((l) => `🔗 ${l.label} : ${l.url}`);
  return [`*${title}*`, it.body, ...links].join('\n');
}

/** Messages de la publication, dans l'ordre : en-tête, news, repo, paper. */
export function renderPublication(draft: Pick<Draft, 'weekStart' | 'hook' | 'items'>): string[] {
  return [renderHeader(draft.weekStart, draft.hook), ...draft.items.map(renderItemMessage)];
}

/** Affichage terminal de `cli draft --console` : aperçu, angles, relecture, warnings. */
export function renderConsole(draft: Draft): string {
  const sep = '─'.repeat(70);
  const out: string[] = [];
  const s = draft.stats;
  out.push(
    `Brouillon ${draft.isoWeek}`,
    `Candidats : ${s.candidates.news} news, ${s.candidates.paper} papers, ${s.candidates.repo} repos` +
      ` → shortlist ${s.shortlisted.news}/${s.shortlisted.paper}/${s.shortlisted.repo}` +
      ` · textes complets ${s.fulltext.ok} ok, ${s.fulltext.failed} en échec`,
    sep,
    renderHeader(draft.weekStart, draft.hook),
  );
  draft.items.forEach((it, i) => {
    out.push(sep, `[${i + 1}] ${SECTION_LABEL[it.section]} · ${it.slot} · ${it.theme}/${it.kind} · ${it.title.length}/${it.body.length} car.`);
    out.push(renderItemMessage(it));
    out.push(`  ↳ angle : ${it.angle}`);
    const notes = draft.criticNotes.filter((n) => n.item === i);
    for (const n of notes) out.push(`  ↳ relecture (règle ${n.rule}${n.verbatim ? '' : ', citation inexacte'}) : « ${n.quote} » : ${n.issue}`);
  });
  out.push(sep);
  for (const sk of draft.skipped) out.push(`Rubrique sautée : ${SECTION_LABEL[sk.section]} : ${sk.reason}`);
  if (draft.warnings.length) {
    out.push('Avertissements :');
    for (const w of draft.warnings) out.push(`  - ${w}`);
  } else {
    out.push('Aucun avertissement du lint.');
  }
  return out.join('\n');
}
