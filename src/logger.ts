import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pino, type Logger } from 'pino';

/**
 * Logger global. `log` est une liaison ESM vivante : après `initLogger`, tous les modules
 * qui l'importent voient la nouvelle instance. Par défaut (et sous vitest) il est silencieux.
 */
export let log: Logger = pino({ level: process.env.VITEST ? 'silent' : (process.env.LOG_LEVEL ?? 'info') });

export interface LoggerOptions {
  level: string;
  /** Dossier des logs fichiers (rotation quotidienne, 14 fichiers gardés). Absent : console seule. */
  logDir?: string;
}

export function initLogger(opts: LoggerOptions): Logger {
  const targets: { target: string; level: string; options: Record<string, unknown> }[] = [
    {
      target: 'pino-pretty',
      level: opts.level,
      options: { colorize: true, translateTime: 'SYS:yyyy-mm-dd HH:MM:ss', ignore: 'pid,hostname' },
    },
  ];
  if (opts.logDir) {
    mkdirSync(opts.logDir, { recursive: true });
    targets.push({
      target: 'pino-roll',
      level: opts.level,
      options: {
        file: join(opts.logDir, 'bot'),
        extension: '.log',
        frequency: 'daily',
        size: '10m',
        mkdir: true,
        limit: { count: 14 },
      },
    });
  }
  log = pino({ level: opts.level }, pino.transport({ targets }));
  return log;
}
