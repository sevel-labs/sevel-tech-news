import { loadConfig } from './config.js';
import { runCollect } from './collect/index.js';
import { openDb } from './db/db.js';
import { initLogger, log } from './logger.js';
import { systemClock } from './util/clock.js';

const HELP = `Usage : npm run cli -- <commande>

  collect [--only id1,id2]   lance une collecte et affiche les statistiques par source
  draft --console            génère un brouillon et l'affiche (jalon 2)
  draft                      génère le brouillon et l'envoie au bureau (jalon 3)
  login                      affiche le QR code WhatsApp et règle le profil (jalon 3)
  list-groups                liste les groupes WhatsApp et leur JID (jalon 3)
  scores                     tableau des tags et top des items (jalon 4)
`;

function pad(s: string | number, n: number): string {
  return String(s).padEnd(n);
}

async function cmdCollect(args: string[]): Promise<void> {
  const config = loadConfig();
  initLogger({ level: config.env.LOG_LEVEL, logDir: config.paths.logs });
  const db = openDb(config.paths.db);
  const onlyIdx = args.indexOf('--only');
  const only = onlyIdx >= 0 ? args[onlyIdx + 1]?.split(',') : undefined;
  const stats = await runCollect({ db, config, clock: systemClock(config.env.TIMEZONE), only });

  console.log('\nSource                 État   Reçus  Nouveaux  MàJ  Ignorés  Remarques');
  console.log('-'.repeat(90));
  for (const s of stats.sources) {
    const notes = [s.error, ...s.warnings].filter(Boolean).join(' | ');
    console.log(
      `${pad(s.sourceId, 22)} ${pad(s.ok ? 'ok' : 'ÉCHEC', 6)} ${pad(s.fetched, 6)} ${pad(s.inserted, 9)} ${pad(s.updated, 4)} ${pad(s.skipped, 8)} ${notes}`,
    );
  }
  const byFeed = db.prepare('SELECT feed, COUNT(*) AS n FROM articles GROUP BY feed').all() as { feed: string; n: number }[];
  console.log(`\nArticles en base : ${stats.totalArticles} (${byFeed.map((f) => `${f.feed} ${f.n}`).join(', ')}), purgés : ${stats.purged}`);
  db.close();
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'collect':
      return cmdCollect(args);
    case 'draft':
    case 'login':
    case 'list-groups':
    case 'scores':
      console.error(`La commande "${cmd}" n'est pas encore implémentée.`);
      process.exitCode = 1;
      return;
    default:
      console.log(HELP);
      if (cmd && cmd !== 'help') process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    log.error(err);
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => {
    // Laisse le temps aux transports pino (worker threads) de vider leurs tampons.
    setTimeout(() => process.exit(), 200);
  });
