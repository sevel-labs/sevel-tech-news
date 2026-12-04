import type { DateTime } from 'luxon';
import type { Feed, SourceConfig } from '../config.js';
import type { FetchLike } from '../util/http.js';

/** Un article tel que renvoyé par un collecteur, avant normalisation et stockage. */
export interface RawItem {
  url: string;
  title: string;
  sourceId: string;
  /** Flux imposé par la source (HF papers → paper). Sinon déduit de l'URL, puis news par défaut. */
  feed?: Feed;
  snippet?: string | null;
  /** ISO 8601. */
  publishedAt: string;
  hnPoints?: number | null;
  hnComments?: number | null;
  hnUrl?: string | null;
  upvotes?: number | null;
  stars?: number | null;
  meta?: Record<string, unknown>;
}

export interface CollectContext {
  /** Début de la fenêtre à couvrir pour cette source. */
  windowStart: DateTime;
  now: DateTime;
  /** Aucune collecte réussie auparavant pour cette source : pas de trou à signaler. */
  firstRun: boolean;
  fetch?: FetchLike;
  githubToken?: string;
}

export interface CollectorResult {
  items: RawItem[];
  warnings: string[];
}

export type Collector = (source: SourceConfig, ctx: CollectContext) => Promise<CollectorResult>;
