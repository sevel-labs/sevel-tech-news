import { readFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { isCollectDue, runCollect } from './collect/index.js';
import { openDb } from './db/db.js';
import { composeDraft } from './editorial/draft.js';
import { renderConsole } from './editorial/render.js';
import { parseChatExport, recordSharedLinks } from './group/shared-links.js';
import { createLlm } from './llm/index.js';
import { AuthError, generatePassword, listUsers, removeUser, setUser } from './ui/auth.js';
import { initLogger, log } from './logger.js';
import { systemClock, toDbDate } from './util/clock.js';

const HELP = `Usage : npm run cli -- <commande>

  collect [--only id1,id2]   lance une collecte et affiche les statistiques par source
  draft --console            génère un brouillon et l'affiche (jalon 2)
  draft                      génère le brouillon et l'envoie au bureau (jalon 3)
  import-chat <fichier.txt>  importe les liens d'un export de la discussion du groupe
  ui-user add <nom>          crée un compte pour l'interface et affiche son mot de passe
  ui-user reset <nom>        nouveau mot de passe (déconnecte ses sessions)
  ui-user remove <nom>       supprime le compte
  ui-user list               liste les comptes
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

async function cmdDraftConsole(): Promise<void> {
  const config = loadConfig();
  initLogger({ level: config.env.LOG_LEVEL, logDir: config.paths.logs });
  const llm = createLlm(config);
  const db = openDb(config.paths.db);
  const clock = systemClock(config.env.TIMEZONE);
  // Comme pour le vrai brouillon : collecte d'abord si la dernière date de plus d'une heure.
  if (isCollectDue(db, clock.now(), config.env.TIMEZONE, 1)) {
    console.log('Dernière collecte trop ancienne : collecte préalable…');
    await runCollect({ db, config, clock });
  }
  console.log(`Génération du brouillon avec ${llm.provider} (${llm.modelFor('shortlist')} / ${llm.modelFor('writer')} / ${llm.modelFor('critic')})…`);
  const started = Date.now();
  const draft = await composeDraft({ db, config, llm, clock });
  console.log(`\n${renderConsole(draft)}\n\n(généré en ${Math.round((Date.now() - started) / 1000)} s, rien n'a été envoyé ni enregistré)`);
  db.close();
}

/** Liens déjà partagés à la main : le bot ne les reproposera pas. Seuls l'URL et la date sont gardées. */
function cmdImportChat(args: string[]): void {
  const file = args[0];
  if (!file) throw new Error('usage : npm run cli -- import-chat <export.txt>');
  const config = loadConfig();
  initLogger({ level: config.env.LOG_LEVEL, logDir: config.paths.logs });
  const db = openDb(config.paths.db);
  const links = parseChatExport(readFileSync(file, 'utf8'), config.env.TIMEZONE);
  const added = recordSharedLinks(db, links, 'import');
  console.log(`${links.length} liens trouvés, ${added} nouveaux enregistrés.`);
  db.close();
}

/** Comptes de l'interface du bureau. Le mot de passe est généré et affiché une seule fois. */
async function cmdUiUser(args: string[]): Promise<void> {
  const [action, name] = args;
  const config = loadConfig();
  const db = openDb(config.paths.db);
  try {
    if (action === 'list') {
      const users = listUsers(db);
      if (!users.length) console.log('Aucun compte. Crée-en un : npm run cli -- ui-user add <nom>');
      for (const u of users) console.log(`${u.name.padEnd(20)} créé le ${u.created_at.slice(0, 10)} · ${u.sessions} session(s) ouverte(s)`);
      return;
    }
    if (!name || !['add', 'reset', 'remove'].includes(action ?? '')) throw new Error('usage : npm run cli -- ui-user add|reset|remove <nom> | list');
    const user = name.toLowerCase();
    if (action === 'remove') {
      console.log(removeUser(db, user) ? `Compte ${user} supprimé.` : `Pas de compte ${user}.`);
      return;
    }
    const exists = listUsers(db).some((u) => u.name === user);
    if (action === 'add' && exists) throw new Error(`le compte ${user} existe déjà (reset pour changer son mot de passe)`);
    if (action === 'reset' && !exists) throw new Error(`pas de compte ${user}`);
    const password = generatePassword();
    await setUser(db, user, password, toDbDate(systemClock(config.env.TIMEZONE).now()));
    console.log(`Compte ${user} ${action === 'add' ? 'créé' : 'mis à jour'}.\nMot de passe : ${password}\n(affiché une seule fois : transmets-le par un canal privé)`);
  } catch (err) {
    if (err instanceof AuthError) throw new Error(err.message);
    throw err;
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'collect':
      return cmdCollect(args);
    case 'draft':
      if (args.includes('--console')) return cmdDraftConsole();
      console.error('"draft" sans --console (envoi au bureau) arrive au jalon 3.');
      process.exitCode = 1;
      return;
    case 'ui-user':
      return cmdUiUser(args);
    case 'import-chat':
      return cmdImportChat(args);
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
