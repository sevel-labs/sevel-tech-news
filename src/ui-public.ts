import { spawn } from 'node:child_process';
import { loadConfig } from './config.js';
import { openDb } from './db/db.js';
import { createLlm, type LlmClient } from './llm/index.js';
import { initLogger, log } from './logger.js';
import { listUsers } from './ui/auth.js';
import { DEFAULT_UI_PORT, startUi } from './ui/server.js';
import { systemClock } from './util/clock.js';

/**
 * Interface du bureau avec un lien public : tunnel Cloudflare rapide (https://….trycloudflare.com,
 * nouvelle adresse à chaque lancement, sans compte). Le serveur reste sur 127.0.0.1 ; seul le tunnel
 * l'expose, et toutes les pages demandent une connexion.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  initLogger({ level: config.env.LOG_LEVEL, logDir: config.paths.logs });
  const db = openDb(config.paths.db);
  if (!listUsers(db).length) {
    console.error("Aucun compte : crée d'abord un compte par membre du bureau.\n  npm run cli -- ui-user add <nom>");
    process.exit(1);
  }
  let llm: LlmClient | undefined;
  const port = Number(process.env.UI_PORT ?? DEFAULT_UI_PORT);
  const ui = await startUi({ db, config, clock: systemClock(config.env.TIMEZONE), llm: () => (llm ??= createLlm(config)) }, port);

  const bin = process.env.CLOUDFLARED ?? 'cloudflared';
  const tunnel = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let announced = false;
  const onOutput = (chunk: Buffer) => {
    const url = chunk.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0];
    if (!url || announced) return;
    announced = true;
    ui.allowPublicHost(new URL(url).host);
    log.info(`Lien public de l'interface : ${url}`);
    console.log(`\n  Lien à envoyer au bureau : ${url}\n  (valable tant que cette commande tourne ; Ctrl+C pour tout arrêter)\n`);
  };
  tunnel.stdout.on('data', onOutput);
  tunnel.stderr.on('data', onOutput);
  tunnel.on('error', (err) => {
    console.error(`Impossible de lancer cloudflared (${err.message}). Installe-le : https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/`);
    process.exit(1);
  });
  tunnel.on('exit', (code) => {
    log.warn({ code }, 'tunnel arrêté');
    stop();
  });

  let stopping = false;
  function stop(): void {
    if (stopping) return;
    stopping = true;
    tunnel.kill('SIGTERM');
    ui.server.close();
    db.close();
    setTimeout(() => process.exit(0), 300);
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`Interface locale : http://127.0.0.1:${port} · ouverture du tunnel…`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
