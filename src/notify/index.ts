import { spawn } from 'node:child_process';
import type { Config } from '../config.js';
import { getState, type DB } from '../db/db.js';
import { log } from '../logger.js';
import type { FetchLike } from '../util/http.js';

/**
 * Notifications du bureau hors WhatsApp : ntfy (push sur téléphone), webhook Discord/Slack, bureau
 * de la machine du bot. Une notification ne contient jamais le texte de l'édition : seulement un
 * titre court et le lien vers l'interface (un sujet ntfy public peut être lu par qui le devine).
 * Un canal en échec est journalisé et n'interrompt rien.
 */

export interface Notice {
  title: string;
  body: string;
  /** Chemin dans l'interface (/edition?id=3), complété par l'adresse publique si elle est connue. */
  path?: string;
  priority?: 'low' | 'default' | 'high';
  tags?: string[];
}

export interface Notifier {
  readonly channels: string[];
  send(n: Notice): Promise<{ channel: string; ok: boolean; error?: string }[]>;
}

/** Adresse publique de l'interface : fixe (UI_PUBLIC_URL) ou celle du tunnel temporaire en cours. */
export function publicBaseUrl(db: DB, config: Config): string | undefined {
  return config.env.UI_PUBLIC_URL?.replace(/\/+$/, '') ?? getState(db, 'ui_public_url');
}

export function createNotifier(db: DB, config: Config, opts: { fetch?: FetchLike; spawnDesktop?: (title: string, body: string) => void } = {}): Notifier {
  const env = config.env;
  const doFetch = opts.fetch ?? fetch;
  const channels: string[] = [];
  if (env.NOTIFY_NTFY_URL) channels.push('ntfy');
  if (env.NOTIFY_WEBHOOK_URL) channels.push(env.NOTIFY_WEBHOOK_FORMAT);
  if (env.NOTIFY_DESKTOP) channels.push('desktop');
  const desktop =
    opts.spawnDesktop ??
    ((title: string, body: string) => {
      const p = spawn('notify-send', ['--app-name=Sevel Tech News', title, body], { stdio: 'ignore' });
      p.on('error', (err) => log.warn({ err: err.message }, 'notify-send indisponible'));
    });

  async function post(url: string, init: RequestInit): Promise<void> {
    const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }

  return {
    channels,
    async send(n) {
      const base = publicBaseUrl(db, config);
      const link = n.path && base ? `${base}${n.path}` : undefined;
      const text = link ? `${n.body}\n${link}` : n.body;
      const results: { channel: string; ok: boolean; error?: string }[] = [];
      const attempt = async (channel: string, fn: () => Promise<void> | void) => {
        try {
          await fn();
          results.push({ channel, ok: true });
        } catch (err) {
          const error = (err as Error).message;
          log.warn({ channel, error }, 'notification non envoyée');
          results.push({ channel, ok: false, error });
        }
      };
      if (env.NOTIFY_NTFY_URL) {
        await attempt('ntfy', () =>
          post(env.NOTIFY_NTFY_URL!, {
            method: 'POST',
            body: n.body,
            headers: {
              // En-têtes HTTP : ASCII seulement, ntfy décode le RFC 2047.
              Title: `=?UTF-8?B?${Buffer.from(n.title).toString('base64')}?=`,
              Priority: n.priority === 'high' ? '4' : n.priority === 'low' ? '2' : '3',
              ...(n.tags?.length ? { Tags: n.tags.join(',') } : {}),
              ...(link ? { Click: link } : {}),
              ...(env.NOTIFY_NTFY_TOKEN ? { Authorization: `Bearer ${env.NOTIFY_NTFY_TOKEN}` } : {}),
            },
          }),
        );
      }
      if (env.NOTIFY_WEBHOOK_URL) {
        const payload =
          env.NOTIFY_WEBHOOK_FORMAT === 'slack'
            ? { text: `*${n.title}*\n${text}` }
            : { content: `**${n.title}**\n${text}`, allowed_mentions: { parse: [] } };
        await attempt(env.NOTIFY_WEBHOOK_FORMAT, () =>
          post(env.NOTIFY_WEBHOOK_URL!, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
        );
      }
      if (env.NOTIFY_DESKTOP) await attempt('desktop', () => desktop(n.title, text));
      return results;
    },
  };
}

/** Notificateur muet (tests, ou aucun canal configuré). */
export const silentNotifier: Notifier = { channels: [], send: async () => [] };
