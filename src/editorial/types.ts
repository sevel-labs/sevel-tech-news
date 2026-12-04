import { z } from 'zod';

export const SECTIONS = ['news', 'repo', 'paper'] as const;
export type Section = (typeof SECTIONS)[number];

export const LINK_LABELS = ['Annonce', 'Article', 'Discussion HN', 'Repo', 'Paper'] as const;
export type LinkLabel = (typeof LINK_LABELS)[number];

export const LinkSchema = z.object({ label: z.enum(LINK_LABELS), url: z.string() });
export type Link = z.infer<typeof LinkSchema>;

/** Un item de brouillon, à toutes les étapes après la rédaction. */
export interface DraftItem {
  section: Section;
  slot: 'exploit' | 'explore';
  theme: string;
  kind: string;
  articleIds: number[];
  links: Link[];
  /** Note interne, jamais publiée. */
  angle: string;
  title: string;
  body: string;
}

/** Rubrique sautée par l'étape de sélection, avec sa raison (visible par le bureau). */
export interface SkippedSection {
  section: 'repo' | 'paper';
  reason: string;
}

export const MAX_TITLE = 80;
export const MAX_BODY_NEWS = 650;
export const MAX_BODY_RUBRIQUE = 550;
export const MAX_HOOK = 140;
