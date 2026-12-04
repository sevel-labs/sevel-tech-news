import { loadConfig } from './config.js';
import { openDb } from './db/db.js';
import { createLlm, type LlmClient } from './llm/index.js';
import { initLogger, log } from './logger.js';
import { listUsers } from './ui/auth.js';
import { DEFAULT_UI_PORT, startUi } from './ui/server.js';
import { systemClock } from './util/clock.js';

/** Interface web du bureau, sur http://127.0.0.1:8787 (UI_PORT pour changer de port). */
async function main(): Promise<void> {
  const config = loadConfig();
  initLogger({ level: config.env.LOG_LEVEL, logDir: config.paths.logs });
  const db = openDb(config.paths.db);
  let llm: LlmClient | undefined;
  const port = Number(process.env.UI_PORT ?? DEFAULT_UI_PORT);
  const ui = await startUi({ db, config, clock: systemClock(config.env.TIMEZONE), llm: () => (llm ??= createLlm(config)) }, port);
  const addr = ui.server.address() as { port: number };
  log.info(`Interface du bureau : http://127.0.0.1:${addr.port} (accessible depuis cette machine uniquement)`);
  if (!listUsers(db).length) log.warn('Aucun compte pour se connecter : npm run cli -- ui-user add <nom>');
  const stop = () => {
    ui.server.close();
    db.close();
    setTimeout(() => process.exit(0), 200);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
    console.error(`Le port ${process.env.UI_PORT ?? DEFAULT_UI_PORT} est déjà pris (l'interface tourne peut-être déjà). Autre port : UI_PORT=8788 npm run ui`);
    process.exit(1);
  }
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
