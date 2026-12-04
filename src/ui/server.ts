import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { DateTime } from 'luxon';
import type { Config } from '../config.js';
import { isCollectDue, runCollect, type CollectStats } from '../collect/index.js';
import type { ArticleRow } from '../collect/store.js';
import { getState, type DB } from '../db/db.js';
import {
  cancelEdition,
  clearWarnings,
  deleteEdition,
  dropItem,
  editItem,
  EditionError,
  editionSkipped,
  editionWarnings,
  getEdition,
  getEditionByWeek,
  getItems,
  isPaused,
  listEditions,
  pendingEdition,
  regenerateHook,
  saveDraft,
  setHook,
  setPaused,
  swapItem,
  toDraftItem,
  type EditionRow,
  type ItemRow,
} from '../edition/service.js';
import { isAlreadyShared } from '../editorial/candidates.js';
import { articlesById, composeDraft, isoWeekOf, type DraftDeps } from '../editorial/draft.js';
import { compileBlacklist, lintHook, lintItems, type LintIssue } from '../editorial/lint.js';
import { renderHeader, renderItemMessage } from '../editorial/render.js';
import { MAX_BODY_NEWS, MAX_BODY_RUBRIQUE, MAX_HOOK, MAX_TITLE, type Link } from '../editorial/types.js';
import { SECTION_LABEL } from '../editorial/write.js';
import { scoredItems, tagScores } from '../feedback/scoring.js';
import { parseChatExport, recordSharedLinks, sharedUrlSet } from '../group/shared-links.js';
import type { LlmClient } from '../llm/index.js';
import { log } from '../logger.js';
import { fromDbDate, toDbDate, type Clock } from '../util/clock.js';
import type { FetchLike, Resolver } from '../util/http.js';
import { extLink, html, layout, Raw, waFormat } from './html.js';

export const DEFAULT_UI_PORT = 8787;
/** Un export de discussion de plusieurs années tient largement dans 20 Mo. */
const MAX_BODY_BYTES = 20 * 1024 * 1024;

export interface UiDeps {
  db: DB;
  config: Config;
  clock: Clock;
  /** Client LLM créé à la demande : l'interface reste utilisable sans clé API. */
  llm: () => LlmClient;
  fetch?: FetchLike;
  resolve?: Resolver;
}

interface Job {
  label: string;
  startedAt: DateTime;
  finishedAt?: DateTime;
  ok?: boolean;
  message?: string;
}

/** Une seule tâche longue à la fois (collecte, brouillon, swap, accroche) : elles écrivent toutes en base. */
export class JobRunner {
  running: Job | null = null;
  history: Job[] = [];

  constructor(private readonly clock: Clock) {}

  start(label: string, fn: () => Promise<string>): boolean {
    if (this.running) return false;
    const job: Job = { label, startedAt: this.clock.now() };
    this.running = job;
    void (async () => {
      try {
        job.message = await fn();
        job.ok = true;
      } catch (err) {
        job.ok = false;
        job.message = err instanceof Error ? err.message : String(err);
        if (!(err instanceof EditionError)) log.error({ err }, `interface : échec de « ${label} »`);
      } finally {
        job.finishedAt = this.clock.now();
        this.running = null;
        this.history.unshift(job);
        this.history.length = Math.min(this.history.length, 15);
      }
    })();
    return true;
  }

  /** Attend la fin de la tâche en cours (tests). */
  async idle(): Promise<void> {
    while (this.running) await new Promise((r) => setTimeout(r, 5));
  }
}

class HttpFail extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  nonce: string;
  form: URLSearchParams;
}

export interface UiServer {
  server: Server;
  jobs: JobRunner;
  csrf: string;
  /** Hôtes acceptés dans l'en-tête Host (protection contre le DNS rebinding). */
  allowHost: (host: string) => void;
}

export function createUiServer(deps: UiDeps): UiServer {
  const { db, config, clock } = deps;
  const zone = config.env.TIMEZONE;
  const jobs = new JobRunner(clock);
  const csrf = randomBytes(24).toString('base64url');
  const allowedHosts = new Set<string>();
  const blacklist = compileBlacklist(config.blacklist);

  const draftDeps = (): DraftDeps => ({ db, config, llm: deps.llm(), clock, fetch: deps.fetch, resolve: deps.resolve });
  const now = () => clock.now();
  const fmt = (iso: string | null | undefined, f = 'dd/LL HH:mm') => (iso ? fromDbDate(iso, zone).setLocale('fr').toFormat(f) : '');
  const csrfField = html`<input type="hidden" name="csrf" value="${csrf}">`;

  function post(action: string, label: string, opts: { cls?: string; confirm?: string; job?: boolean; fields?: Record<string, string | number>; disabled?: boolean } = {}): Raw {
    const fields = Object.entries(opts.fields ?? {}).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`);
    return html`<form class="inline" method="post" action="${action}" ${opts.confirm ? html`data-confirm="${opts.confirm}"` : ''}>${csrfField}${fields}<button class="${opts.cls ?? ''}" ${opts.job ? new Raw('data-job') : ''} ${opts.disabled ? new Raw('disabled') : ''}>${label}</button></form>`;
  }

  function banner(): Raw {
    const dry = config.env.DRY_RUN;
    return html`<span class="pill ${dry ? '' : 'live'}" title="${dry ? "Mode test : le bot n'envoie rien dans le groupe" : 'Mode réel'}">${dry ? 'DRY_RUN · rien n’est envoyé' : 'MODE RÉEL'}</span>`;
  }

  function page(ctx: Ctx, title: string, active: string, body: Raw): void {
    const flash = { ok: ctx.url.searchParams.get('ok') ?? undefined, err: ctx.url.searchParams.get('err') ?? undefined };
    send(ctx.res, 200, layout({ title, nonce: ctx.nonce, active, banner: banner(), flash }, body), ctx.nonce);
  }

  function redirect(ctx: Ctx, to: string, msg?: { ok?: string; err?: string }): void {
    const u = new URL(to, 'http://x');
    if (msg?.ok) u.searchParams.set('ok', msg.ok);
    if (msg?.err) u.searchParams.set('err', msg.err);
    ctx.res.writeHead(303, { Location: u.pathname + u.search });
    ctx.res.end();
  }

  // --- Pages -------------------------------------------------------------------

  function dashboard(ctx: Ctx): void {
    const counts = db.prepare('SELECT feed, COUNT(*) AS n FROM articles GROUP BY feed').all() as { feed: string; n: number }[];
    const total = counts.reduce((s, c) => s + c.n, 0);
    const week = isoWeekOf(now());
    const current = getEditionByWeek(db, week);
    const lastCollect = getState(db, 'last_collect_at');
    const sharedCount = (db.prepare('SELECT COUNT(*) AS n FROM group_links').get() as { n: number }).n;
    const since7 = toDbDate(now().minus({ days: 7 }));
    const perSource = new Map(
      (db.prepare('SELECT source_id, COUNT(*) AS n FROM articles WHERE fetched_at >= ? GROUP BY source_id').all(since7) as { source_id: string; n: number }[]).map((r) => [r.source_id, r.n]),
    );
    let llmInfo: Raw;
    try {
      const llm = deps.llm();
      llmInfo = html`${llm.provider} · tri ${llm.modelFor('shortlist')} · rédaction ${llm.modelFor('writer')} · relecture ${llm.modelFor('critic')}`;
    } catch (err) {
      llmInfo = html`<span class="flash err">${(err as Error).message}</span>`;
    }
    const tags = tagScores(scoredItems(db, config.weights, toDbDate(now().minus({ weeks: 12 }))))
      .sort((a, b) => b.smoothed - a.smoothed)
      .slice(0, 12);
    const paused = isPaused(db);

    const editionCard = current
      ? html`<b>${current.status === 'awaiting_validation' ? 'à valider' : current.status}</b><span><a href="/edition?id=${current.id}">Édition ${week}</a></span>`
      : html`<b>aucune</b><span>Édition ${week}</span>`;

    page(
      ctx,
      'Tableau de bord',
      '/',
      html`<h1>Tableau de bord</h1>
<div class="grid">
  <div class="card stat"><b>${total}</b><span>articles en base (${counts.map((c) => `${c.feed} ${c.n}`).join(', ') || 'vide'})</span></div>
  <div class="card stat"><b>${lastCollect ? fmt(lastCollect) : 'jamais'}</b><span>dernière collecte${lastCollect && isCollectDue(db, now(), zone) ? ' · à refaire' : ''}</span></div>
  <div class="card stat">${editionCard}</div>
  <div class="card stat"><b>${sharedCount}</b><span><a href="/shared">liens déjà partagés dans le groupe</a></span></div>
  <div class="card stat"><b>${paused ? 'en pause' : 'actif'}</b><span>génération automatique du lundi</span></div>
  <div class="card stat"><b>non branché</b><span>WhatsApp (jalon 3)</span></div>
</div>
<div class="card"><div class="row">
  ${post('/collect', 'Collecter maintenant', { cls: 'primary', job: true })}
  ${current && current.status !== 'published'
    ? post('/draft', 'Supprimer et régénérer le brouillon', { job: true, fields: { replace: 1 }, confirm: `Supprimer l'édition ${week} (${current.status}) et en générer une nouvelle ?` })
    : current
      ? ''
      : post('/draft', 'Générer le brouillon de la semaine', { cls: 'primary', job: true })}
  ${paused ? post('/resume', 'Reprendre') : post('/pause', 'Mettre en pause')}
</div>
<p class="small muted">Modèles : ${llmInfo}. La génération d'un brouillon prend plusieurs minutes avec le palier gratuit de Gemini.</p></div>

<h2>Tâches récentes</h2>
<div class="card">${
        jobs.history.length
          ? html`<table><tr><th>Tâche</th><th>Début</th><th>Durée</th><th>Résultat</th></tr>${jobs.history.map(
              (j) =>
                html`<tr><td>${j.label}</td><td>${j.startedAt.toFormat('HH:mm:ss')}</td><td class="num">${Math.round(j.finishedAt!.diff(j.startedAt, 'seconds').seconds)} s</td><td>${j.ok ? '✅' : '❌'} ${j.message}</td></tr>`,
            )}</table>`
          : html`<span class="muted small">Aucune tâche lancée depuis le démarrage de l'interface.</span>`
      }</div>

<h2>Sources</h2>
<div class="card"><table><tr><th>Source</th><th>Type</th><th class="num">Priorité</th><th>Dernière collecte</th><th class="num">Articles 7 j</th></tr>
${config.sources.map(
  (s) =>
    html`<tr><td>${s.id}${s.enabled ? '' : html` <span class="tag">désactivée</span>`}</td><td>${s.type}</td><td class="num">${s.priority}</td><td>${fmt(getState(db, `last_collect_at:${s.id}`)) || html`<span class="muted">jamais</span>`}</td><td class="num">${perSource.get(s.id) ?? 0}</td></tr>`,
)}</table></div>

<h2>Goût du groupe (12 semaines)</h2>
<div class="card">${
        tags.length
          ? html`<table><tr><th>Tag</th><th class="num">Items</th><th class="num">Score lissé</th></tr>${tags.map((t) => html`<tr><td>${t.dimension} : ${t.value}</td><td class="num">${t.n}</td><td class="num">${t.smoothed.toFixed(2)}</td></tr>`)}</table>`
          : html`<span class="muted small">Pas encore de réactions : les scores apparaîtront après les premières publications.</span>`
      }</div>`,
    );
  }

  function issuesFor(issues: LintIssue[], target: number | 'hook'): Raw {
    const mine = issues.filter((i) => i.target === target);
    return mine.length ? html`<div class="warn">${mine.map((i) => html`<div>⚠ ${i.message}</div>`)}</div>` : html``;
  }

  function editionPage(ctx: Ctx): void {
    const idParam = ctx.url.searchParams.get('id');
    const e = idParam ? getEdition(db, Number(idParam)) : (pendingEdition(db) ?? getEditionByWeek(db, isoWeekOf(now())));
    if (!e) {
      page(
        ctx,
        'Édition en cours',
        '/edition',
        html`<h1>Édition en cours</h1><div class="card"><p>Aucune édition en attente pour ${isoWeekOf(now())}.</p>${post('/draft', 'Générer le brouillon de la semaine', { cls: 'primary', job: true })}</div>`,
      );
      return;
    }
    const rows = getItems(db, e.id);
    const items = rows.map(toDraftItem);
    const editable = e.status === 'awaiting_validation';
    const issues = [...lintItems(items, blacklist), ...lintHook(e.hook ?? '', blacklist)];
    const warnings = editionWarnings(e);
    const skipped = editionSkipped(e);
    const weekStart = DateTime.fromISO(`${e.iso_week}-1`, { zone });
    const sources = articlesById(db, [...new Set(rows.flatMap((r) => JSON.parse(r.article_ids) as number[]))]);
    const pool = db.prepare('SELECT section, COUNT(*) AS n FROM swap_pool WHERE edition_id = ? AND used = 0 GROUP BY section').all(e.id) as { section: string; n: number }[];
    const poolLeft = new Map(pool.map((p) => [p.section, p.n]));
    const newsCount = rows.filter((r) => r.section === 'news').length;
    const base = `/edition/${e.id}`;

    const itemCard = (r: ItemRow, i: number) => {
      const it = items[i]!;
      const max = r.section === 'news' ? MAX_BODY_NEWS : MAX_BODY_RUBRIQUE;
      const links = JSON.parse(r.links) as Link[];
      const ids = JSON.parse(r.article_ids) as number[];
      const canDrop = r.section !== 'news' || newsCount > config.env.MIN_NEWS;
      return html`<div class="card" id="item-${r.position}">
<div class="row between"><div><b>${r.position}. ${SECTION_LABEL[r.section]}</b>
<span class="tag ${r.slot}">${r.slot}</span><span class="tag">${r.theme}</span><span class="tag">${r.kind}</span></div>
${editable
  ? html`<div class="row">${post(`${base}/swap`, 'Remplacer', { job: true, fields: { pos: r.position }, disabled: !poolLeft.get(r.section), confirm: `Remplacer l'item ${r.position} par le prochain candidat de la réserve (${poolLeft.get(r.section) ?? 0} restant) ? Le texte sera réécrit par le modèle.` })}
${post(`${base}/drop`, 'Retirer', { cls: 'danger', fields: { pos: r.position }, disabled: !canDrop, confirm: `Retirer l'item ${r.position} ?` })}</div>`
  : ''}</div>
<div class="item"><div>
${editable
  ? html`<form method="post" action="${base}/item">${csrfField}<input type="hidden" name="pos" value="${r.position}">
<label class="small muted">Titre <span class="count" data-count-for="t${r.position}" data-max="${MAX_TITLE}"></span></label>
<input type="text" id="t${r.position}" name="title" value="${r.title}">
<label class="small muted">Texte <span class="count" data-count-for="b${r.position}" data-max="${max}"></span></label>
<textarea id="b${r.position}" name="body" rows="8">${r.body}</textarea>
<div class="row mt"><button class="primary">Enregistrer</button><span class="small muted">Vos corrections servent d'exemples de style aux prochaines éditions.</span></div></form>`
  : html`<p><b>${r.title}</b></p><p>${r.body}</p>`}
${issuesFor(issues, i)}
</div><div>
<div class="small muted">Aperçu WhatsApp</div><div class="wa">${waFormat(renderItemMessage(it))}</div>
<details class="mt"><summary>Angle, liens et sources</summary>
<p class="small"><b>Angle :</b> ${r.angle}</p>
<p class="small">${links.map((l) => html`${l.label} : ${extLink(l.url)}<br>`)}</p>
<p class="small">Sources : ${ids.map((id) => {
        const a = sources.get(id);
        return a ? html`${extLink(a.url, a.title)} <span class="muted">(${a.source_id})</span><br>` : html`#${id} (purgé)<br>`;
      })}</p></details>
</div></div></div>`;
    };

    page(
      ctx,
      `Édition ${e.iso_week}`,
      '/edition',
      html`<h1>Édition ${e.iso_week} <span class="tag">${e.status}</span></h1>
<p class="muted small">Créée le ${fmt(e.created_at, "dd/LL 'à' HH:mm")}${e.published_at ? ` · publiée le ${fmt(e.published_at, "dd/LL 'à' HH:mm")}` : ''} · ${rows.length} items · réserve : ${['news', 'repo', 'paper'].map((s) => `${s} ${poolLeft.get(s) ?? 0}`).join(', ')}</p>
${warnings.length
  ? html`<div class="warn mb"><b>Avertissements de génération</b><ul>${warnings.map((w) => html`<li>${w}</li>`)}</ul>${editable ? post(`${base}/warnings/clear`, 'Marquer comme relus') : ''}</div>`
  : ''}
${skipped.length ? html`<div class="card small">${skipped.map((s) => html`<div>Rubrique sautée : <b>${SECTION_LABEL[s.section]}</b> : ${s.reason}</div>`)}</div>` : ''}

<div class="card"><b>Accroche</b>
${editable
  ? html`<form method="post" action="${base}/hook" class="row mt">${csrfField}<input type="text" id="hook" name="text" value="${e.hook ?? ''}" class="grow"><span class="count" data-count-for="hook" data-max="${MAX_HOOK}"></span><button class="primary">Enregistrer</button></form>
<div class="row mt">${post(`${base}/hook/regenerate`, "Régénérer l'accroche", { job: true })}</div>`
  : html`<p>${e.hook}</p>`}
${issuesFor(issues, 'hook')}</div>

${rows.map(itemCard)}

<h2>Aperçu de la publication</h2>
<div class="card"><div class="wa">${waFormat(renderHeader(weekStart, e.hook ?? ''))}</div>
${items.map((it) => html`<div class="wa mt">${waFormat(renderItemMessage(it))}</div>`)}</div>

${editable
  ? html`<div class="card row">
<button class="primary" disabled title="La publication passe par WhatsApp (jalon 3) : le bureau valide par ok en DM.">Publier dans le groupe</button>
${post(`${base}/cancel`, "Annuler l'édition de la semaine", { cls: 'danger', confirm: `Annuler l'édition ${e.iso_week} ? Rien ne sera publié cette semaine.` })}
${post(`${base}/delete`, 'Supprimer (pour régénérer)', { cls: 'danger', confirm: `Supprimer définitivement l'édition ${e.iso_week} ? Les corrections de style déjà faites sont gardées.` })}
</div><p class="small muted">La publication n'est pas encore branchée : elle arrive avec WhatsApp (jalon 3), après validation du bureau.</p>`
  : e.status !== 'published'
    ? html`<div class="card row">${post(`${base}/delete`, 'Supprimer (pour régénérer)', { cls: 'danger', confirm: `Supprimer l'édition ${e.iso_week} ?` })}</div>`
    : ''}`,
    );
  }

  function editionsPage(ctx: Ctx): void {
    const list = listEditions(db, 60);
    const counts = new Map(
      (db.prepare('SELECT edition_id, COUNT(*) AS n FROM edition_items GROUP BY edition_id').all() as { edition_id: number; n: number }[]).map((r) => [r.edition_id, r.n]),
    );
    page(
      ctx,
      'Historique',
      '/editions',
      html`<h1>Historique des éditions</h1><div class="card">${
        list.length
          ? html`<table><tr><th>Semaine</th><th>Statut</th><th>Créée</th><th>Publiée</th><th class="num">Items</th><th>Accroche</th></tr>${list.map(
              (e: EditionRow) =>
                html`<tr><td><a href="/edition?id=${e.id}">${e.iso_week}</a></td><td>${e.status}</td><td>${fmt(e.created_at)}</td><td>${fmt(e.published_at)}</td><td class="num">${counts.get(e.id) ?? 0}</td><td class="small">${e.hook}</td></tr>`,
            )}</table>`
          : html`<span class="muted">Aucune édition pour l'instant.</span>`
      }</div>`,
    );
  }

  function articlesPage(ctx: Ctx): void {
    const sp = ctx.url.searchParams;
    const feed = ['news', 'paper', 'repo'].includes(sp.get('feed') ?? '') ? sp.get('feed')! : '';
    const source = sp.get('source') ?? '';
    const q = (sp.get('q') ?? '').trim().slice(0, 200);
    const days = Math.min(Math.max(Number(sp.get('days') ?? 14) || 14, 1), 60);
    const where = ['published_at >= ?'];
    const params: (string | number)[] = [toDbDate(now().minus({ days }))];
    if (feed) {
      where.push('feed = ?');
      params.push(feed);
    }
    if (source) {
      where.push('source_id = ?');
      params.push(source);
    }
    if (q) {
      where.push("(title LIKE ? ESCAPE '\\' OR snippet LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\')");
      const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      params.push(like, like, like);
    }
    const rows = db.prepare(`SELECT * FROM articles WHERE ${where.join(' AND ')} ORDER BY published_at DESC LIMIT 300`).all(...params) as ArticleRow[];
    const shared = sharedUrlSet(db);
    const usedIn = new Map<number, string>();
    for (const r of db.prepare('SELECT i.article_ids, e.iso_week FROM edition_items i JOIN editions e ON e.id = i.edition_id').all() as { article_ids: string; iso_week: string }[]) {
      for (const id of JSON.parse(r.article_ids) as number[]) usedIn.set(id, r.iso_week);
    }
    const signals = (a: ArticleRow) =>
      [a.hn_points != null ? `HN ${a.hn_points} · ${a.hn_comments ?? 0} com.` : '', a.upvotes != null ? `HF ${a.upvotes}` : '', a.stars != null ? `★ ${a.stars}` : ''].filter(Boolean).join(' · ');

    page(
      ctx,
      'Articles',
      '/articles',
      html`<h1>Articles collectés</h1>
<form class="card row" method="get" action="/articles">
<input type="search" name="q" value="${q}" placeholder="Rechercher dans les titres, extraits, URL" class="grow">
<select name="feed" class="auto"><option value="">Tous les flux</option>${['news', 'paper', 'repo'].map((f) => html`<option value="${f}" ${f === feed ? new Raw('selected') : ''}>${f}</option>`)}</select>
<select name="source" class="auto"><option value="">Toutes les sources</option>${config.sources.map((s) => html`<option value="${s.id}" ${s.id === source ? new Raw('selected') : ''}>${s.id}</option>`)}</select>
<select name="days" class="auto">${[3, 7, 14, 30, 60].map((d) => html`<option value="${d}" ${d === days ? new Raw('selected') : ''}>${d} jours</option>`)}</select>
<button>Filtrer</button></form>
<div class="card"><p class="small muted">${rows.length}${rows.length === 300 ? ' premiers' : ''} articles.</p>
<table><tr><th>Date</th><th>Titre</th><th>Source</th><th>Signaux</th><th>État</th></tr>
${rows.map(
  (a) =>
    html`<tr><td class="small">${fmt(a.published_at, 'dd/LL')}</td><td>${extLink(a.url, a.title)}${a.hn_url && a.hn_url !== a.url ? html` · ${extLink(a.hn_url, 'HN')}` : ''}</td><td class="small">${a.source_id}<br><span class="muted">${a.feed}</span></td><td class="small">${signals(a)}</td><td class="small">${
      isAlreadyShared(a, shared) ? html`<span class="tag">déjà partagé</span>` : ''
    }${usedIn.has(a.id) ? html`<span class="tag">${usedIn.get(a.id)}</span>` : ''}</td></tr>`,
)}</table></div>`,
    );
  }

  function sharedPage(ctx: Ctx): void {
    const byOrigin = db.prepare('SELECT origin, COUNT(*) AS n FROM group_links GROUP BY origin').all() as { origin: string; n: number }[];
    const rows = db.prepare('SELECT * FROM group_links ORDER BY first_shared_at DESC LIMIT 300').all() as {
      url: string;
      first_shared_at: string;
      origin: string;
      page_title: string | null;
    }[];
    page(
      ctx,
      'Liens du groupe',
      '/shared',
      html`<h1>Liens déjà partagés dans le groupe</h1>
<p class="muted">Le bot écarte de ses brouillons tout article dont le lien (ou la discussion HN, ou le repo associé) a déjà été posté dans le groupe, et signale au modèle les sujets partagés ces 60 derniers jours pour qu'il évite la même histoire publiée ailleurs.
Seuls l'URL, la date et le titre public de la page sont conservés : ni l'auteur ni le texte des messages.</p>
<div class="grid">${byOrigin.map((o) => html`<div class="card stat"><b>${o.n}</b><span>${o.origin === 'import' ? 'importés depuis un export' : o.origin === 'whatsapp' ? 'vus par le bot sur WhatsApp' : o.origin === 'bot' ? 'publiés par le bot' : o.origin}</span></div>`)}</div>

<h2>Importer l'historique du groupe</h2>
<div class="card"><p class="small">Dans WhatsApp : ouvrir le groupe Tech News › ⋮ › Plus › Exporter la discussion › <b>Sans médias</b>. Puis choisir le fichier .txt ici (ou coller son contenu). Seuls les liens et leurs dates sont extraits ; le fichier n'est pas conservé.</p>
<form method="post" action="/shared/import">${csrfField}
<input type="file" accept=".txt,text/plain" data-into="chat" class="mb">
<textarea id="chat" name="text" placeholder="04/12/2026 15:14 - Nom : https://…" rows="6"></textarea>
<div class="row mt"><button class="primary">Importer les liens</button></div></form></div>

<h2>Ajouter un lien à la main</h2>
<form class="card row" method="post" action="/shared/add">${csrfField}<input type="text" name="url" placeholder="https://…" class="grow"><button>Ajouter</button></form>

<h2>Derniers liens</h2>
<div class="card">${
        rows.length
          ? html`<table><tr><th>Date</th><th>Lien</th><th>Origine</th></tr>${rows.map(
              (r) => html`<tr><td class="small">${fmt(r.first_shared_at, 'dd/LL/yy')}</td><td>${extLink(r.url, r.page_title || r.url)}</td><td class="small">${r.origin}</td></tr>`,
            )}</table>`
          : html`<span class="muted">Aucun lien pour l'instant : importez un export de la discussion.</span>`
      }</div>`,
    );
  }

  // --- Actions -----------------------------------------------------------------

  function startJob(ctx: Ctx, label: string, back: string, fn: () => Promise<string>): void {
    if (jobs.start(label, fn)) redirect(ctx, back, { ok: `${label} : lancé. La page se met à jour à la fin.` });
    else redirect(ctx, back, { err: `Une tâche est déjà en cours (${jobs.running?.label}).` });
  }

  function collectJob(): Promise<string> {
    return runCollect({ db, config, clock, fetch: deps.fetch }).then((s: CollectStats) => {
      const failed = s.sources.filter((x) => !x.ok).map((x) => x.sourceId);
      const inserted = s.sources.reduce((n, x) => n + x.inserted, 0);
      return `${inserted} nouveaux articles${failed.length ? ` · en échec : ${failed.join(', ')}` : ''}`;
    });
  }

  async function draftJob(replace: boolean): Promise<string> {
    const week = isoWeekOf(now());
    const existing = getEditionByWeek(db, week);
    if (existing && !replace) throw new EditionError(`une édition existe déjà pour ${week}`);
    if (existing?.status === 'published') throw new EditionError(`l'édition ${week} est déjà publiée`);
    if (isCollectDue(db, now(), zone, 1)) await runCollect({ db, config, clock, fetch: deps.fetch });
    const draft = await composeDraft(draftDeps());
    // L'ancienne édition n'est supprimée qu'une fois la nouvelle prête.
    db.transaction(() => {
      const old = getEditionByWeek(db, week);
      if (old) deleteEdition(db, old.id);
      saveDraft(db, draft, toDbDate(now()));
    })();
    return `brouillon ${week} prêt : ${draft.items.length} items, ${draft.warnings.length} avertissement(s)`;
  }

  function editionAction(ctx: Ctx, id: number, action: string): void {
    const f = ctx.form;
    const pos = Number(f.get('pos'));
    const back = `/edition?id=${id}`;
    const nowIso = toDbDate(now());
    switch (action) {
      case 'item': {
        const changed = editItem(db, id, pos, { title: f.get('title') ?? undefined, body: f.get('body') ?? undefined }, nowIso);
        return redirect(ctx, `${back}#item-${pos}`, { ok: changed ? `Item ${pos} enregistré.` : 'Aucune modification.' });
      }
      case 'hook':
        setHook(db, id, f.get('text') ?? '');
        return redirect(ctx, back, { ok: 'Accroche enregistrée.' });
      case 'drop':
        dropItem(db, id, pos, config.env.MIN_NEWS);
        return startJob(ctx, `Item ${pos} retiré, nouvelle accroche`, back, async () => {
          await regenerateHook(draftDeps(), id);
          return 'accroche régénérée';
        });
      case 'swap':
        return startJob(ctx, `Remplacement de l'item ${pos}`, back, async () => {
          await swapItem(draftDeps(), id, pos);
          return `item ${pos} remplacé, accroche régénérée`;
        });
      case 'hook/regenerate':
        return startJob(ctx, "Nouvelle accroche", back, async () => `accroche : ${await regenerateHook(draftDeps(), id)}`);
      case 'warnings/clear':
        clearWarnings(db, id);
        return redirect(ctx, back);
      case 'cancel':
        cancelEdition(db, id);
        return redirect(ctx, back, { ok: 'Édition annulée : rien ne sera publié cette semaine.' });
      case 'delete':
        deleteEdition(db, id);
        return redirect(ctx, '/', { ok: 'Édition supprimée.' });
      default:
        throw new HttpFail(404, 'action inconnue');
    }
  }

  async function handle(ctx: Ctx): Promise<void> {
    const { req, url } = ctx;
    const path = url.pathname;
    if (req.method === 'GET') {
      if (path === '/') return dashboard(ctx);
      if (path === '/edition') return editionPage(ctx);
      if (path === '/editions') return editionsPage(ctx);
      if (path === '/articles') return articlesPage(ctx);
      if (path === '/shared') return sharedPage(ctx);
      if (path === '/status.json') {
        const r = jobs.running;
        const last = jobs.history[0];
        const body = JSON.stringify({
          running: r ? { label: r.label, seconds: Math.round(now().diff(r.startedAt, 'seconds').seconds) } : null,
          last: last ? { label: last.label, ok: last.ok, message: last.message } : null,
        });
        ctx.res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        ctx.res.end(body);
        return;
      }
      throw new HttpFail(404, 'page introuvable');
    }
    if (req.method !== 'POST') throw new HttpFail(405, 'méthode non autorisée');

    // Formulaire : jeton CSRF et origine vérifiés avant toute action.
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}`) throw new HttpFail(403, 'origine refusée');
    ctx.form = new URLSearchParams(await readBody(req));
    const token = Buffer.from(ctx.form.get('csrf') ?? '');
    const expected = Buffer.from(csrf);
    if (token.length !== expected.length || !timingSafeEqual(token, expected)) throw new HttpFail(403, 'jeton de formulaire invalide : rechargez la page');

    try {
      if (path === '/collect') return startJob(ctx, 'Collecte', '/', collectJob);
      if (path === '/draft') {
        const replace = ctx.form.get('replace') === '1';
        return startJob(ctx, 'Génération du brouillon', '/edition', () => draftJob(replace));
      }
      if (path === '/pause' || path === '/resume') {
        setPaused(db, path === '/pause');
        return redirect(ctx, '/', { ok: path === '/pause' ? 'Bot en pause : pas de brouillon automatique.' : 'Bot actif.' });
      }
      if (path === '/shared/import') {
        const links = parseChatExport(ctx.form.get('text') ?? '', zone);
        const added = recordSharedLinks(db, links, 'import');
        return redirect(ctx, '/shared', { ok: `${links.length} liens trouvés dans l'export, ${added} nouveaux.` });
      }
      if (path === '/shared/add') {
        const raw = (ctx.form.get('url') ?? '').trim();
        if (!/^https?:\/\/\S+$/i.test(raw)) return redirect(ctx, '/shared', { err: 'URL invalide (http ou https attendu).' });
        const added = recordSharedLinks(db, [{ url: raw, sharedAt: toDbDate(now()) }], 'import');
        return redirect(ctx, '/shared', { ok: added ? 'Lien ajouté.' : 'Lien déjà connu.' });
      }
      const m = path.match(/^\/edition\/(\d+)\/([a-z/]+)$/);
      if (m) return editionAction(ctx, Number(m[1]), m[2]!);
    } catch (err) {
      if (err instanceof EditionError) {
        const back = path.startsWith('/edition/') ? `/edition?id=${path.split('/')[2]}` : '/';
        return redirect(ctx, back, { err: err.message });
      }
      throw err;
    }
    throw new HttpFail(404, 'action inconnue');
  }

  const server = createServer((req, res) => {
    const nonce = randomBytes(16).toString('base64');
    const host = req.headers.host ?? '';
    if (!allowedHosts.has(host)) {
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Hôte non autorisé.');
      return;
    }
    const ctx: Ctx = { req, res, url: new URL(req.url ?? '/', `http://${host}`), nonce, form: new URLSearchParams() };
    handle(ctx).catch((err: unknown) => {
      const status = err instanceof HttpFail ? err.status : 500;
      if (status === 500) log.error({ err }, 'interface : erreur');
      if (res.headersSent) return res.end();
      const msg = err instanceof HttpFail ? err.message : 'erreur interne (voir les logs)';
      send(res, status, layout({ title: 'Erreur', nonce, active: '', banner: banner() }, html`<h1>Erreur ${status}</h1><p>${msg}</p><p><a href="/">Retour</a></p>`), nonce);
    });
  });

  return { server, jobs, csrf, allowHost: (h) => allowedHosts.add(h) };
}

function send(res: ServerResponse, status: number, body: string, nonce: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    'X-Content-Type-Options': 'nosniff',
    // same-origin : avec no-referrer, le navigateur envoie "Origin: null" sur les formulaires.
    'Referrer-Policy': 'same-origin',
  });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpFail(413, 'formulaire trop volumineux (20 Mo au plus)');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Démarre l'interface sur 127.0.0.1 uniquement : elle n'est pas joignable depuis le réseau. */
export async function startUi(deps: UiDeps, port = DEFAULT_UI_PORT): Promise<UiServer> {
  const ui = createUiServer(deps);
  await new Promise<void>((resolve, reject) => {
    ui.server.once('error', reject);
    ui.server.listen(port, '127.0.0.1', () => resolve());
  });
  const actual = (ui.server.address() as { port: number }).port;
  for (const h of ['127.0.0.1', 'localhost']) ui.allowHost(`${h}:${actual}`);
  return ui;
}

