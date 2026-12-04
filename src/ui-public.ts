import { spawn } from 'node:child_process';
import { loadConfig } from './config.js';
import { deleteState, openDb, setState } from './db/db.js';
import { createLlm, type LlmClient } from './llm/index.js';
import { initLogger, log } from './logger.js';
import { listUsers } from './ui/auth.js';
import { DEFAULT_UI_PORT, startUi } from './ui/server.js';
import { systemClock } from './util/clock.js';

/**
 * Interface du bureau avec un lien public. Deux modes :
 * - adresse fixe : CLOUDFLARE_TUNNEL_TOKEN et UI_PUBLIC_URL dans .env (tunnel nommé créé dans le
 *   tableau de bord Cloudflare, sur un sous-domaine de sevel-labs.com) ;
 * - sinon tunnel rapide : https://….trycloudflare.com, nouvelle adresse à chaque lancement, sans compte.
 * Le serveur reste sur 127.0.0.1 ; seul le tunnel l'expose, et toutes les pages demandent une connexion.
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
  const token = config.env.CLOUDFLARE_TUNNEL_TOKEN;
  const fixedUrl = config.env.UI_PUBLIC_URL?.replace(/\/+$/, '');
  if (token && !fixedUrl) {
    console.error("CLOUDFLARE_TUNNEL_TOKEN est défini mais pas UI_PUBLIC_URL : indique l'adresse publique du tunnel (ex. https://technews.sevel-labs.com).");
    process.exit(1);
  }
  if (token && fixedUrl) {
    // L'adresse est connue d'avance : le tunnel nommé envoie l'hôte public dans l'en-tête Host.
    if (!fixedUrl.startsWith('https://')) {
      console.error('UI_PUBLIC_URL doit commencer par https:// (le tunnel Cloudflare sert en HTTPS).');
      process.exit(1);
    }
    ui.allowPublicHost(new URL(fixedUrl).host);
  }
  // Le jeton passe par l'environnement, jamais sur la ligne de commande (visible dans ps).
  const args = token ? ['tunnel', '--no-autoupdate', 'run'] : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];
  const tunnel = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: token ? { ...process.env, TUNNEL_TOKEN: token } : process.env });
  let announced = false;
  const announce = (url: string) => {
    announced = true;
    log.info(`Lien public de l'interface : ${url}`);
    console.log(`\n  Lien du bureau : ${url}\n  (${token ? 'adresse fixe' : 'valable tant que cette commande tourne'} ; Ctrl+C pour tout arrêter)\n`);
  };
  const onOutput = (chunk: Buffer) => {
    if (announced) return;
    const text = chunk.toString();
    if (token) {
      if (/Registered tunnel connection/i.test(text)) announce(fixedUrl!);
      return;
    }
    const url = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0];
    if (!url) return;
    ui.allowPublicHost(new URL(url).host);
    // Pour les liens des notifications.
    setState(db, 'ui_public_url', url);
    announce(url);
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
    if (!token) deleteState(db, 'ui_public_url');
    ui.server.close();
    db.close();
    setTimeout(() => process.exit(0), 300);
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`Interface locale : http://127.0.0.1:${port} · ouverture du tunnel ${token ? `nommé (${fixedUrl})` : 'rapide'}…`);
  if (token) console.log(`  Dans Cloudflare, le service du nom d'hôte public doit être http://localhost:${port}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
