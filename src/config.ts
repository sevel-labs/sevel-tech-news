import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { normalizeEmoji } from './util/emoji.js';

export const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export const FEEDS = ['news', 'paper', 'repo'] as const;
export type Feed = (typeof FEEDS)[number];

// --- .env ---------------------------------------------------------------

const csv = (defaultValue = '') =>
  z
    .string()
    .default(defaultValue)
    .transform((s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    );

/** Variable vide dans .env = absente. */
const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalUrl = z.preprocess(blankToUndefined, z.url({ protocol: /^https?$/ }).optional());
const optionalString = z.preprocess(blankToUndefined, z.string().optional());

const EnvSchema = z
  .object({
    LLM_PROVIDER: z.enum(['anthropic', 'gemini']).default('gemini'),
    ANTHROPIC_API_KEY: z.string().optional(),
    MODEL_SHORTLIST: z.string().default('claude-haiku-5-5'),
    MODEL_WRITER: z.string().default('claude-sonnet-5-5'),
    MODEL_CRITIC: z.string().default('claude-haiku-5-5'),
    GEMINI_API_KEY: z.string().optional(),
    GEMINI_MODEL_SHORTLIST: z.string().default('gemini-3.5-flash-lite'),
    GEMINI_MODEL_WRITER: z.string().default('gemini-4-hydrogen'),
    GEMINI_MODEL_CRITIC: z.string().default('gemini-3.5-flash-lite'),
    // Modèles gratuits essayés dans l'ordre quand le modèle principal est saturé.
    GEMINI_FALLBACK_MODELS: csv('gemini-3.8-flash,gemini-3.6-flash'),
    GITHUB_TOKEN: z.string().optional(),
    BUREAU_NUMBERS: csv().pipe(z.array(z.string().regex(/^\d{8,15}$/, 'numéro international sans +'))),
    TECH_NEWS_GROUP_JID: z
      .string()
      .regex(/@g\.us$/, 'JID de groupe attendu (…@g.us)')
      .optional(),
    BOT_DISPLAY_NAME: z.string().default('Sevel Tech News'),
    // Seul "0" désactive le dry-run : toute autre valeur, ou l'absence, le garde actif.
    DRY_RUN: z
      .string()
      .default('1')
      .transform((v) => v.trim() !== '0'),
    TIMEZONE: z.string().default('Europe/Paris'),
    DRAFT_DAY: z.coerce.number().int().min(1).max(7).default(1),
    DRAFT_TIME: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .default('08:30'),
    MIN_NEWS: z.coerce.number().int().min(1).default(3),
    MAX_NEWS: z.coerce.number().int().min(1).default(6),
    // News « évidentes » (que tout le groupe aura déjà vues ailleurs) gardées au plus par édition.
    MAX_OBVIOUS_NEWS: z.coerce.number().int().min(0).max(3).default(0),
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
    // --- Interface et notifications ---
    // Adresse publique fixe de l'interface (tunnel Cloudflare nommé), utilisée dans les notifications.
    UI_PUBLIC_URL: optionalUrl,
    // Jeton du tunnel Cloudflare nommé (tableau de bord Zero Trust). Absent : lien temporaire trycloudflare.
    CLOUDFLARE_TUNNEL_TOKEN: optionalString,
    // Nombre de membres du bureau qui doivent valider une édition avant qu'elle soit prête à publier.
    VALIDATIONS_REQUIRED: z.coerce.number().int().min(1).max(5).default(1),
    // Notification push via ntfy (https://ntfy.sh/<sujet-difficile-a-deviner> ou serveur perso).
    NOTIFY_NTFY_URL: optionalUrl,
    NOTIFY_NTFY_TOKEN: optionalString,
    // Webhook entrant Discord ou Slack.
    NOTIFY_WEBHOOK_URL: optionalUrl,
    NOTIFY_WEBHOOK_FORMAT: z.enum(['discord', 'slack']).default('discord'),
    // 1 = notification sur le bureau de la machine du bot (notify-send).
    NOTIFY_DESKTOP: z
      .string()
      .default('0')
      .transform((v) => v.trim() === '1'),
  })
  .refine((e) => e.MIN_NEWS <= e.MAX_NEWS, { message: 'MIN_NEWS doit être ≤ MAX_NEWS' });

export type Env = z.infer<typeof EnvSchema>;

// --- config/*.yaml ------------------------------------------------------

const SourceSchema = z.object({
  id: z.string().regex(/^[a-z0-9_]+$/),
  type: z.enum(['rss', 'hn', 'hf_papers', 'github']),
  url: z.url().optional(),
  /** 1 = source la plus importante, 3 = la moins importante. */
  priority: z.number().int().min(1).max(3),
  lang: z.enum(['fr', 'en']),
  feeds: z.array(z.enum(FEEDS)).min(1),
  enabled: z.boolean().default(true),
  /** hn : seuil de points. */
  min_points: z.number().int().min(0).optional(),
  /** hn : tag Algolia (story, show_hn…). */
  hn_tag: z.string().optional(),
  /** github : seuil d'étoiles. */
  min_stars: z.number().int().min(0).optional(),
  /** github : âge maximal des repos, en jours. */
  max_age_days: z.number().int().min(1).optional(),
});
export type SourceConfig = z.infer<typeof SourceSchema>;

const SourcesFileSchema = z
  .object({ sources: z.array(SourceSchema).min(1) })
  .refine((f) => new Set(f.sources.map((s) => s.id)).size === f.sources.length, {
    message: 'ids de sources en double',
  })
  .refine((f) => f.sources.every((s) => s.type !== 'rss' || s.url), {
    message: 'une source rss doit avoir une url',
  });

const TagsSchema = z.object({
  theme: z.array(z.string().regex(/^[a-z_]+$/)).min(1),
  kind: z.array(z.string().regex(/^[a-z_]+$/)).min(1),
});
export type Tags = z.infer<typeof TagsSchema>;

const WeightsFileSchema = z.object({
  default_weight: z.number(),
  weights: z.record(z.string(), z.number()).default({}),
});

export interface ReactionWeights {
  defaultWeight: number;
  /** Clés déjà normalisées (sans teinte de peau ni U+FE0F). */
  weights: Map<string, number>;
}

export interface Config {
  env: Env;
  sources: SourceConfig[];
  tags: Tags;
  weights: ReactionWeights;
  /** Lignes de config/blacklist.txt (sans commentaires ni lignes vides). */
  blacklist: string[];
  paths: {
    root: string;
    config: string;
    data: string;
    db: string;
    auth: string;
    logs: string;
    lock: string;
  };
}

export class ConfigError extends Error {}

function readYaml(path: string): unknown {
  if (!existsSync(path)) throw new ConfigError(`Fichier de config manquant : ${path}`);
  return parseYaml(readFileSync(path, 'utf8'));
}

function check<T>(schema: z.ZodType<T>, data: unknown, label: string): T {
  const res = schema.safeParse(data);
  if (!res.success) {
    throw new ConfigError(`${label} invalide :\n${z.prettifyError(res.error)}`);
  }
  return res.data;
}

export function parseWeights(raw: unknown): ReactionWeights {
  const file = check(WeightsFileSchema, raw, 'reaction_weights.yaml');
  const weights = new Map<string, number>();
  for (const [emoji, w] of Object.entries(file.weights)) {
    weights.set(normalizeEmoji(emoji), w);
  }
  return { defaultWeight: file.default_weight, weights };
}

export function parseEnv(raw: Record<string, string | undefined>): Env {
  // Une variable vide dans .env (`FOO=`) vaut "non définie".
  const cleaned = Object.fromEntries(
    Object.entries(raw).filter(([, v]) => v !== undefined && v.trim() !== ''),
  );
  return check(EnvSchema, cleaned, '.env');
}

export interface LoadConfigOptions {
  root?: string;
  /** Variables d'environnement à utiliser (par défaut process.env, après lecture de .env). */
  env?: Record<string, string | undefined>;
}

export function loadConfig(opts: LoadConfigOptions = {}): Config {
  const root = opts.root ?? ROOT;
  let rawEnv = opts.env;
  if (!rawEnv) {
    dotenv.config({ path: join(root, '.env'), quiet: true });
    rawEnv = process.env;
  }
  const env = parseEnv(rawEnv);
  const configDir = join(root, 'config');
  const dataDir = join(root, 'data');

  const sources = check(SourcesFileSchema, readYaml(join(configDir, 'sources.yaml')), 'sources.yaml').sources;
  const tags = check(TagsSchema, readYaml(join(configDir, 'tags.yaml')), 'tags.yaml');
  const weights = parseWeights(readYaml(join(configDir, 'reaction_weights.yaml')));
  const blacklistPath = join(configDir, 'blacklist.txt');
  const blacklist = existsSync(blacklistPath)
    ? readFileSync(blacklistPath, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
    : [];

  return {
    env,
    sources,
    tags,
    weights,
    blacklist,
    paths: {
      root,
      config: configDir,
      data: dataDir,
      db: join(dataDir, 'bot.db'),
      auth: join(dataDir, 'auth'),
      logs: join(dataDir, 'logs'),
      lock: join(dataDir, 'bot.lock'),
    },
  };
}
