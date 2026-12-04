import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { DateTime } from 'luxon';
import type { Config } from '../config.js';
import { isCollectDue, runCollect, type CollectStats } from '../collect/index.js';
import type { ArticleRow } from '../collect/store.js';
import { deleteState, getState, type DB } from '../db/db.js';
import { approvalStatus, approve, unapprove, type ApprovalStatus } from '../edition/approval.js';
import { buildMonthReport, getReportText, MONTH_RE, saveReportText, writeReportText } from '../edition/report.js';
import {
  addFeedback,
  cancelEdition,
  clearWarnings,
  deleteEdition,
  deleteFeedback,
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
  listFeedback,
  pendingEdition,
  regenerateHook,
  saveDraft,
  setHook,
  setPaused,
  swapItem,
  toDraftItem,
  type EditionRow,
  type FeedbackRow,
  type ItemRow,
} from '../edition/service.js';
import { isAlreadyShared } from '../editorial/candidates.js';
import { articlesById, composeDraft, isoWeekOf, type DraftDeps } from '../editorial/draft.js';
import { getGuidance, GUIDANCE_WEEKS, MAX_RULES, parseRules, recentFeedback, refreshGuidance, saveGuidance } from '../editorial/guidance.js';
import { compileBlacklist, lintHook, lintItems, type LintIssue } from '../editorial/lint.js';
import { renderHeader, renderItemMessage } from '../editorial/render.js';
import { MAX_BODY_NEWS, MAX_BODY_RUBRIQUE, MAX_HOOK, MAX_TITLE, type Link, type Section } from '../editorial/types.js';
import { SECTION_LABEL } from '../editorial/write.js';
import { scoredItems, tagScores } from '../feedback/scoring.js';
import { parseChatExport, recordSharedLinks, sharedUrlSet } from '../group/shared-links.js';
import type { LlmClient } from '../llm/index.js';
import { log } from '../logger.js';
import { createNotifier, publicBaseUrl, type Notice, type Notifier } from '../notify/index.js';
import { fromDbDate, toDbDate, type Clock } from '../util/clock.js';
import { truncate, type FetchLike, type Resolver } from '../util/http.js';
import { getAsset } from './assets.js';
import {
  checkCredentials,
  createSession,
  deleteSession,
  getSession,
  LoginLimiter,
  purgeSessions,
  SESSION_COOKIE,
  SESSION_DAYS,
  type Session,
} from './auth.js';
import { extLink, html, layout, loginPage, pageHead, Raw, waFormat } from './html.js';

export const DEFAULT_UI_PORT = 8787;
/** Un export de discussion de plusieurs années tient largement dans 20 Mo. */
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_LOGIN_BODY = 4 * 1024;

export interface UiDeps {
  db: DB;
  config: Config;
  clock: Clock;
  /** Client LLM créé à la demande : l'interface reste utilisable sans clé API. */
  llm: () => LlmClient;
  fetch?: FetchLike;
  resolve?: Resolver;
  /** Par défaut : canaux configurés dans .env (ntfy, webhook, bureau). */
  notifier?: Notifier;
}

interface Job {
  label: string;
  by: string;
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

  start(label: string, by: string, fn: () => Promise<string>): boolean {
    if (this.running) return false;
    const job: Job = { label, by, startedAt: this.clock.now() };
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
  /** Requête arrivée par le lien public (tunnel HTTPS). */
  isPublic: boolean;
  form: URLSearchParams;
  session?: Session;
  token?: string;
}

export interface UiServer {
  server: Server;
  jobs: JobRunner;
  /** Hôte local accepté (127.0.0.1:port, localhost:port), en HTTP. */
  allowHost: (host: string) => void;
  /** Hôte du lien public (tunnel), en HTTPS. */
  allowPublicHost: (host: string) => void;
}

const SECTION_COLOR: Record<Section, 'red' | 'blue' | 'yellow'> = { news: 'red', repo: 'blue', paper: 'yellow' };

function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return out;
}

/** Chemin local normalisé, ou null : jamais "//hôte" ni "/\\hôte", même après résolution des "." et "..". */
function localPath(raw: string): string | null {
  if (!raw.startsWith('/') || /[\s\\]/.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw, 'http://local.invalid');
  } catch {
    return null;
  }
  if (u.origin !== 'http://local.invalid' || u.pathname.startsWith('//')) return null;
  return u.pathname + u.search + u.hash;
}

/** Destination après connexion : un chemin local uniquement (pas de redirection ouverte). */
export function safeNext(raw: string | null): string {
  const path = raw ? localPath(raw) : null;
  return path && !path.startsWith('/login') ? path : '/';
}

export function createUiServer(deps: UiDeps): UiServer {
  const { db, config, clock } = deps;
  const zone = config.env.TIMEZONE;
  const jobs = new JobRunner(clock);
  const localHosts = new Set<string>();
  const publicHosts = new Set<string>();
  const limiter = new LoginLimiter();
  const blacklist = compileBlacklist(config.blacklist);
  const dryRun = config.env.DRY_RUN;
  const notifier = deps.notifier ?? createNotifier(db, config, { fetch: deps.fetch });
  const required = config.env.VALIDATIONS_REQUIRED;
  /** Les notifications partent en arrière-plan : un canal lent ne bloque jamais une page. */
  const notify = (n: Notice) => void notifier.send(n).catch((err: unknown) => log.warn({ err }, 'notification'));

  const draftDeps = (): DraftDeps => ({ db, config, llm: deps.llm(), clock, fetch: deps.fetch, resolve: deps.resolve });
  const now = () => clock.now();
  const fmt = (iso: string | null | undefined, f = 'dd/LL HH:mm') => (iso ? fromDbDate(iso, zone).setLocale('fr').toFormat(f) : '');

  function csrfField(ctx: Ctx): Raw {
    return html`<input type="hidden" name="csrf" value="${ctx.session?.csrf ?? ''}">`;
  }

  function post(
    ctx: Ctx,
    action: string,
    label: string,
    opts: { cls?: string; confirm?: string; job?: boolean; fields?: Record<string, string | number>; disabled?: boolean; title?: string } = {},
  ): Raw {
    const fields = Object.entries(opts.fields ?? {}).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`);
    // Un bouton désactivé pour une autre raison ne doit pas être réactivé par le suivi des tâches.
    const job = opts.job && !opts.disabled ? new Raw('data-job') : '';
    return html`<form class="inline" method="post" action="${action}" ${opts.confirm ? html`data-confirm="${opts.confirm}"` : ''}>${csrfField(ctx)}${fields}<button class="btn btn--sm ${opts.cls ?? ''}" ${job} ${opts.disabled ? new Raw('disabled') : ''} ${opts.title ? html`title="${opts.title}"` : ''}>${label}</button></form>`;
  }

  function page(ctx: Ctx, title: string, active: string, body: Raw): void {
    const flash = { ok: ctx.url.searchParams.get('ok') ?? undefined, err: ctx.url.searchParams.get('err') ?? undefined };
    const logout = html`<form class="inline" method="post" action="/logout">${csrfField(ctx)}<button class="btn btn--ghost btn--sm">Déconnexion</button></form>`;
    send(ctx, 200, layout({ title, active, user: ctx.session?.user, logout, dryRun, flash }, body));
  }

  function redirect(ctx: Ctx, to: string, msg?: { ok?: string; err?: string }, cookies: string[] = []): void {
    const u = new URL(localPath(to) ?? '/', 'http://local.invalid');
    if (msg?.ok) u.searchParams.set('ok', msg.ok);
    if (msg?.err) u.searchParams.set('err', msg.err);
    ctx.res.writeHead(303, { Location: u.pathname + u.search + u.hash, ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
    ctx.res.end();
  }

  function sessionCookie(ctx: Ctx, value: string, maxAge: number): string {
    return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${ctx.isPublic ? '; Secure' : ''}`;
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
      llmInfo = html`indisponible : ${(err as Error).message}`;
    }
    const tags = tagScores(scoredItems(db, config.weights, toDbDate(now().minus({ weeks: 12 }))))
      .sort((a, b) => b.smoothed - a.smoothed)
      .slice(0, 12);
    const paused = isPaused(db);
    const feedbackCount = current ? listFeedback(db, current.id).length : 0;
    const approval = current?.status === 'awaiting_validation' ? approvalStatus(db, current.id, required) : undefined;
    const base = publicBaseUrl(db, config);
    const statusLabel = (s: string) => ({ awaiting_validation: 'à valider', published: 'publiée', cancelled: 'annulée', expired: 'expirée' })[s] ?? s;

    page(
      ctx,
      'Tableau de bord',
      '/',
      html`${pageHead(`Semaine ${week.slice(-2)} · ${now().setLocale('fr').toFormat('d LLLL yyyy')}`, 'Tableau de bord', {
        color: 'blue',
        lede: current
          ? html`L'édition de la semaine est <b>${statusLabel(current.status)}</b>${feedbackCount ? html`, avec ${feedbackCount} avis du bureau` : ''}. <a href="/edition?id=${current.id}">L'ouvrir</a>`
          : 'Pas encore d’édition cette semaine. Le bot la prépare le lundi matin, ou tout de suite avec le bouton ci-dessous.',
      })}
<div class="stats">
  <div class="stat"><span class="kicker">Articles en base</span><b>${total}</b><span class="small soft">${counts.map((c) => `${c.feed} ${c.n}`).join(' · ') || 'vide'}</span></div>
  <div class="stat"><span class="kicker">Dernière collecte</span><b>${lastCollect ? fmt(lastCollect, 'dd/LL HH:mm') : 'jamais'}</b><span class="small soft">${lastCollect && isCollectDue(db, now(), zone) ? 'à refaire' : 'à jour'}</span></div>
  <div class="stat"><span class="kicker">Édition ${week}</span><b>${current ? statusLabel(current.status) : 'aucune'}</b><span class="small soft">${current ? html`<a href="/edition?id=${current.id}">ouvrir le brouillon →</a>` : 'pas de brouillon'}</span></div>
  <div class="stat"><span class="kicker">Liens du groupe</span><b>${sharedCount}</b><span class="small soft"><a href="/shared">déjà partagés à la main →</a></span></div>
  <div class="stat"><span class="kicker">Validation</span><b>${approval ? `${approval.valid} / ${approval.required}` : '—'}</b><span class="small soft">${approval ? (approval.ready ? 'prête à publier' : 'en attente du bureau') : 'rien à valider'}</span></div>
  <div class="stat"><span class="kicker">Notifications</span><b>${notifier.channels.length ? notifier.channels.join(' · ') : 'aucune'}</b><span class="small soft">${notifier.channels.length ? html`<a href="#notif">tester →</a>` : 'voir le guide d’installation'}</span></div>
  <div class="stat"><span class="kicker">Bot</span><b>${paused ? 'en pause' : 'actif'}</b><span class="small soft">brouillon automatique du lundi</span></div>
  <div class="stat"><span class="kicker">WhatsApp</span><b>non branché</b><span class="small soft">arrive au jalon 3</span></div>
</div>
<div class="row mt">
  ${current && current.status !== 'published'
    ? post(ctx, '/draft', 'Supprimer et régénérer le brouillon', { cls: 'btn--ghost', job: true, fields: { replace: 1 }, confirm: `Supprimer l'édition ${week} et en générer une nouvelle ? Les avis du bureau sur cette édition seront perdus.` })
    : current
      ? ''
      : post(ctx, '/draft', 'Générer le brouillon de la semaine', { job: true })}
  ${post(ctx, '/collect', 'Collecter maintenant', { cls: 'btn--ghost', job: true })}
  ${paused ? post(ctx, '/resume', 'Reprendre', { cls: 'btn--ghost' }) : post(ctx, '/pause', 'Mettre en pause', { cls: 'btn--ghost' })}
</div>
<p class="small muted mt">Modèles : ${llmInfo}. Un brouillon prend plusieurs minutes avec l'offre gratuite de Gemini.</p>

<h2 class="section-title" id="notif"><span class="swatch bg-ink"></span>Notifications</h2>
<div class="sheet"><p class="small soft">Le bureau est prévenu quand un brouillon est prêt ou en échec, quand un avis arrive et quand l'édition est validée. Les notifications ne contiennent qu'un titre court et le lien vers l'interface${base ? html` (<span class="mono">${base}</span>)` : ' (lien absent : pas d’adresse publique connue)'}.</p>
<div class="row mt">${post(ctx, '/notify/test', 'Envoyer une notification de test', { cls: 'btn--ghost', disabled: !notifier.channels.length, title: notifier.channels.length ? undefined : 'aucun canal configuré dans .env' })}</div></div>

<h2 class="section-title"><span class="swatch bg-ink"></span>Tâches récentes</h2>
<div class="sheet">${
        jobs.history.length
          ? html`<div class="table-wrap"><table><tr><th>Tâche</th><th>Par</th><th>Début</th><th class="num">Durée</th><th>Résultat</th></tr>${jobs.history.map(
              (j) =>
                html`<tr><td>${j.label}</td><td class="mono">${j.by}</td><td class="mono">${j.startedAt.toFormat('HH:mm:ss')}</td><td class="num mono">${Math.round(j.finishedAt!.diff(j.startedAt, 'seconds').seconds)} s</td><td>${j.ok ? '' : html`<span class="tag tag--solid">échec</span> `}${j.message}</td></tr>`,
            )}</table></div>`
          : html`<p class="small muted">Aucune tâche lancée depuis le démarrage de l'interface.</p>`
      }</div>

<h2 class="section-title"><span class="swatch bg-ink"></span>Sources <span class="count">${config.sources.length}</span></h2>
<div class="sheet"><div class="table-wrap"><table><tr><th>Source</th><th>Type</th><th class="num">Priorité</th><th>Dernière collecte</th><th class="num">Articles 7 j</th></tr>
${config.sources.map(
  (s) =>
    html`<tr><td>${s.id}${s.enabled ? '' : html` <span class="tag">désactivée</span>`}</td><td class="mono">${s.type}</td><td class="num mono">${s.priority}</td><td class="mono">${fmt(getState(db, `last_collect_at:${s.id}`)) || html`<span class="muted">jamais</span>`}</td><td class="num mono">${perSource.get(s.id) ?? 0}</td></tr>`,
)}</table></div></div>

<h2 class="section-title"><span class="swatch bg-ink"></span>Goût du groupe <span class="count">12 semaines</span></h2>
<div class="sheet">${
        tags.length
          ? html`<div class="table-wrap"><table><tr><th>Tag</th><th class="num">Items</th><th class="num">Score lissé</th></tr>${tags.map((t) => html`<tr><td>${t.dimension} · ${t.value}</td><td class="num mono">${t.n}</td><td class="num mono">${t.smoothed.toFixed(2)}</td></tr>`)}</table></div>`
          : html`<p class="small muted">Pas encore de réactions : les scores apparaîtront après les premières publications.</p>`
      }</div>`,
    );
  }

  function issuesFor(issues: LintIssue[], target: number | 'hook'): Raw {
    const mine = issues.filter((i) => i.target === target);
    return mine.length ? html`<div class="note note--warn mt">${mine.map((i) => html`<div>${i.message}</div>`)}</div>` : html``;
  }

  function feedbackBlock(ctx: Ctx, e: EditionRow, list: FeedbackRow[], position: number | null): Raw {
    const mine = list.filter((f) => f.item_position === position);
    const base = `/edition/${e.id}`;
    return html`<div class="feedback"><p class="kicker">Avis du bureau${mine.length ? html` · ${mine.length}` : ''}</p>
${mine.map(
  (f) => html`<div class="fb"><span class="fb__who">${f.author}</span><span class="fb__text">${f.text}</span>
${f.author === ctx.session?.user ? html`<form class="inline" method="post" action="${base}/feedback/delete" data-confirm="Retirer cet avis ?">${csrfField(ctx)}<input type="hidden" name="fid" value="${f.id}"><button class="fb__del" title="Retirer mon avis">retirer</button></form>` : html`<span class="mono muted small">${fmt(f.created_at, 'dd/LL')}</span>`}</div>`,
)}
<form class="fb-form" method="post" action="${base}/feedback">${csrfField(ctx)}${position === null ? '' : html`<input type="hidden" name="pos" value="${position}">`}
<textarea class="grow" name="text" maxlength="2000" required placeholder="${position === null ? 'Ton avis sur l’édition : le ton, le choix des sujets, l’accroche…' : 'Ton avis sur cet item'}"></textarea>
<button class="btn btn--ghost btn--sm">Envoyer</button></form></div>`;
  }

  function editionPage(ctx: Ctx): void {
    const idParam = ctx.url.searchParams.get('id');
    const e = idParam ? getEdition(db, Number(idParam)) : (pendingEdition(db) ?? getEditionByWeek(db, isoWeekOf(now())));
    if (!e) {
      page(
        ctx,
        'Édition',
        '/edition',
        html`${pageHead(`Semaine ${isoWeekOf(now()).slice(-2)}`, 'Pas encore d’édition', {
          color: 'red',
          lede: 'Le bot prépare le brouillon le lundi matin. Tu peux aussi le lancer maintenant : compte plusieurs minutes.',
        })}${post(ctx, '/draft', 'Générer le brouillon de la semaine', { job: true })}`,
      );
      return;
    }
    const rows = getItems(db, e.id);
    const items = rows.map(toDraftItem);
    const editable = e.status === 'awaiting_validation';
    const issues = [...lintItems(items, blacklist), ...lintHook(e.hook ?? '', blacklist)];
    const warnings = editionWarnings(e);
    const skipped = editionSkipped(e);
    const feedback = listFeedback(db, e.id);
    const weekStart = DateTime.fromISO(`${e.iso_week}-1`, { zone });
    const sources = articlesById(db, [...new Set(rows.flatMap((r) => JSON.parse(r.article_ids) as number[]))]);
    const pool = db.prepare('SELECT section, COUNT(*) AS n FROM swap_pool WHERE edition_id = ? AND used = 0 GROUP BY section').all(e.id) as { section: string; n: number }[];
    const poolLeft = new Map(pool.map((p) => [p.section, p.n]));
    const newsCount = rows.filter((r) => r.section === 'news').length;
    const base = `/edition/${e.id}`;
    const approval = editable ? approvalStatus(db, e.id, required) : undefined;
    const statusLabel = approval?.ready ? 'Prête à publier' : { awaiting_validation: 'À valider', published: 'Publiée', cancelled: 'Annulée', expired: 'Expirée' }[e.status];

    const itemCard = (r: ItemRow, i: number) => {
      const it = items[i]!;
      const max = r.section === 'news' ? MAX_BODY_NEWS : MAX_BODY_RUBRIQUE;
      const links = JSON.parse(r.links) as Link[];
      const ids = JSON.parse(r.article_ids) as number[];
      const canDrop = r.section !== 'news' || newsCount > config.env.MIN_NEWS;
      const left = poolLeft.get(r.section) ?? 0;
      return html`<article class="sheet" id="item-${r.position}">
<div class="item__head"><div class="row"><span class="item__num">${String(r.position).padStart(2, '0')}</span>
<span class="kicker"><span class="swatch bg-${SECTION_COLOR[r.section]}"></span>${SECTION_LABEL[r.section]}</span>
${r.slot === 'explore' ? html`<span class="tag tag--explore">explore</span>` : ''}<span class="tag">${r.theme}</span><span class="tag">${r.kind}</span></div>
${editable
  ? html`<div class="row">${post(ctx, `${base}/swap`, left ? `Remplacer · ${left} en réserve` : 'Réserve vide', { cls: 'btn--ghost', job: true, fields: { pos: r.position }, disabled: !left, confirm: `Remplacer l'item ${r.position} par le prochain candidat de la réserve (${left} restant) ? Le texte sera réécrit par le modèle.` })}
${post(ctx, `${base}/drop`, 'Retirer', { cls: 'btn--danger', fields: { pos: r.position }, disabled: !canDrop, title: canDrop ? undefined : `il faut garder au moins ${config.env.MIN_NEWS} news`, confirm: `Retirer l'item ${r.position} ?` })}</div>`
  : ''}</div>
<div class="item"><div>
${editable
  ? html`<form method="post" action="${base}/item">${csrfField(ctx)}<input type="hidden" name="pos" value="${r.position}">
<label class="field"><span>Titre <i class="count" data-count-for="t${r.position}" data-max="${MAX_TITLE}"></i></span><input type="text" id="t${r.position}" name="title" value="${r.title}"></label>
<label class="field"><span>Texte <i class="count" data-count-for="b${r.position}" data-max="${max}"></i></span><textarea id="b${r.position}" name="body" rows="9">${r.body}</textarea></label>
<div class="row mt"><button class="btn btn--sm">Enregistrer</button><span class="small muted">Tes corrections servent d'exemples de style aux prochaines éditions.</span></div></form>`
  : html`<p class="item__title">${r.title}</p><p class="mt">${r.body}</p>`}
${issuesFor(issues, i)}
<details><summary>Angle, liens et sources</summary><div>
<p><span class="kicker">Angle</span><br>${r.angle}</p>
<p><span class="kicker">Liens publiés</span><br>${links.map((l) => html`${l.label} · ${extLink(l.url)}<br>`)}</p>
<p><span class="kicker">Sources</span><br>${ids.map((id) => {
        const a = sources.get(id);
        return a ? html`${extLink(a.url, a.title)} <span class="muted mono">${a.source_id}</span><br>` : html`#${id} (purgé)<br>`;
      })}</p></div></details>
</div><div><p class="kicker mb">Aperçu WhatsApp</p><div class="phone"><div class="wa">${waFormat(renderItemMessage(it))}</div></div></div></div>
${feedbackBlock(ctx, e, feedback, r.position)}
</article>`;
    };

    page(
      ctx,
      `Édition ${e.iso_week}`,
      '/edition',
      html`${pageHead(`${statusLabel} · ${e.iso_week}`, `Tech News · ${weekStart.setLocale('fr').toFormat("'semaine du' d LLLL")}`, {
        color: e.status === 'awaiting_validation' ? 'yellow' : e.status === 'published' ? 'blue' : 'ink',
        lede: html`${rows.length} items, préparés le ${fmt(e.created_at, "d LLLL 'à' HH'h'mm")}${e.published_at ? `, publiés le ${fmt(e.published_at, "d LLLL 'à' HH'h'mm")}` : ''}. Réserve pour les remplacements : ${(['news', 'repo', 'paper'] as const).map((s) => `${poolLeft.get(s) ?? 0} ${s}`).join(', ')}.`,
      })}
${warnings.length
  ? html`<div class="note note--warn mb"><b>Points à vérifier signalés pendant la génération</b><ul>${warnings.map((w) => html`<li>${w}</li>`)}</ul>${editable ? html`<div class="mt">${post(ctx, `${base}/warnings/clear`, 'Marquer comme vus', { cls: 'btn--ghost' })}</div>` : ''}</div>`
  : ''}
${skipped.length ? html`<p class="small soft mb">${skipped.map((s) => html`<span class="tag">${SECTION_LABEL[s.section]} sautée</span> ${s.reason}<br>`)}</p>` : ''}

<section class="sheet">
<p class="kicker"><span class="swatch bg-ink"></span>Accroche</p>
${editable
  ? html`<form id="hook-form" method="post" action="${base}/hook">${csrfField(ctx)}<label class="field"><span>Première ligne du message d'en-tête <i class="count" data-count-for="hook" data-max="${MAX_HOOK}"></i></span><input type="text" id="hook" name="text" value="${e.hook ?? ''}"></label></form>
<div class="row mt"><button class="btn btn--sm" form="hook-form">Enregistrer</button>${post(ctx, `${base}/hook/regenerate`, 'Régénérer avec le modèle', { cls: 'btn--ghost', job: true })}</div>`
  : html`<p class="item__title mt">${e.hook}</p>`}
${issuesFor(issues, 'hook')}
${feedbackBlock(ctx, e, feedback, null)}
</section>

<h2 class="section-title"><span class="swatch bg-ink"></span>Items <span class="count">${rows.length}</span></h2>
<div class="stack">${rows.map(itemCard)}</div>

<h2 class="section-title"><span class="swatch bg-ink"></span>Aperçu de la publication</h2>
<div class="phone"><div class="wa">${waFormat(renderHeader(weekStart, e.hook ?? ''))}</div>
${items.map((it) => html`<div class="wa">${waFormat(renderItemMessage(it))}</div>`)}</div>

${approval ? validationBlock(ctx, e, approval) : ''}
${editable
  ? html`<div class="row mt">
${post(ctx, `${base}/cancel`, "Annuler l'édition de la semaine", { cls: 'btn--danger', confirm: `Annuler l'édition ${e.iso_week} ? Rien ne sera publié cette semaine.` })}
${post(ctx, `${base}/delete`, 'Supprimer pour régénérer', { cls: 'btn--danger', confirm: `Supprimer définitivement l'édition ${e.iso_week} et ses avis ? Les corrections de style déjà faites sont gardées.` })}
</div>`
  : e.status !== 'published'
    ? html`<div class="row mt">${post(ctx, `${base}/delete`, 'Supprimer pour régénérer', { cls: 'btn--danger', confirm: `Supprimer l'édition ${e.iso_week} ?` })}</div>`
    : ''}`,
    );
  }

  function validationBlock(ctx: Ctx, e: EditionRow, a: ApprovalStatus): Raw {
    const base = `/edition/${e.id}`;
    const me = a.approvals.find((x) => x.user === ctx.session?.user);
    const color = a.ready ? 'blue' : 'yellow';
    return html`<h2 class="section-title" id="validation"><span class="swatch bg-${color}"></span>Validation <span class="count">${a.valid} / ${a.required}</span></h2>
<section class="sheet validation ${a.ready ? 'validation--ready' : ''}">
<p class="item__title">${a.ready ? 'Prête à publier.' : `Il manque ${a.required - a.valid} validation${a.required - a.valid > 1 ? 's' : ''} du bureau.`}</p>
<p class="small soft mt">Valider, c'est dire : j'ai relu cette version, elle peut partir telle quelle. Toute correction après coup (texte, accroche, remplacement) remet la validation à zéro. La publication dans le groupe arrivera avec WhatsApp (jalon 3).</p>
${a.approvals.length
  ? html`<ul class="approvals">${a.approvals.map((x) => html`<li><span class="mono">${x.user}</span> ${x.current ? html`<span class="tag tag--blue">valide</span>` : html`<span class="tag">version précédente</span>`} <span class="small muted mono">${fmt(x.createdAt, "dd/LL 'à' HH'h'mm")}</span></li>`)}</ul>`
  : ''}
<div class="row mt">${me?.current
      ? post(ctx, `${base}/unapprove`, 'Retirer ma validation', { cls: 'btn--ghost' })
      : post(ctx, `${base}/approve`, me ? 'Valider la nouvelle version' : 'Je valide cette version', { fields: { hash: a.hash } })}</div>
</section>`;
  }

  function tonPage(ctx: Ctx): void {
    const g = getGuidance(db);
    const since = toDbDate(now().minus({ weeks: GUIDANCE_WEEKS }));
    const feedback = recentFeedback(db, since).reverse();
    page(
      ctx,
      'Ton',
      '/ton',
      html`${pageHead('Avis du bureau', 'Le ton de Tech News', {
        color: 'red',
        lede: `Vos avis sur les éditions sont résumés en ${MAX_RULES} consignes au plus, que le bot suit pour choisir les sujets, rédiger et écrire l’accroche. Le résumé se refait tout seul avant chaque brouillon quand de nouveaux avis sont arrivés, sauf si vous avez écrit les consignes à la main.`,
      })}
<div class="item">
<section class="sheet"><p class="kicker"><span class="swatch bg-ink"></span>Consignes actuelles ${g ? html`<span class="tag">${g.source === 'manual' ? 'écrites à la main' : 'résumé automatique'}</span>` : ''}</p>
${g?.rules.length
  ? html`<ol class="rules">${g.rules.map((r) => html`<li>${r}</li>`)}</ol><p class="small muted mono">mises à jour le ${fmt(g.updatedAt, "d LLLL 'à' HH'h'mm")}${g.updatedBy ? ` par ${g.updatedBy}` : ''}</p>`
  : html`<p class="small muted mt">Aucune consigne pour l'instant : donnez votre avis sur une édition, ou écrivez-les à droite.</p>`}
<div class="row mt">${post(ctx, '/ton/refresh', 'Refaire le résumé depuis les avis', { cls: 'btn--ghost', job: true, disabled: !feedback.length, title: feedback.length ? undefined : 'aucun avis ces dernières semaines', confirm: g?.source === 'manual' ? 'Remplacer les consignes écrites à la main par un résumé automatique des avis ?' : undefined })}</div>
</section>
<section class="sheet"><p class="kicker"><span class="swatch bg-ink"></span>Écrire les consignes</p>
<form method="post" action="/ton/save">${csrfField(ctx)}
<label class="field"><span>Une consigne par ligne, ${MAX_RULES} au plus</span><textarea class="boxed" name="rules" rows="9" maxlength="3000" placeholder="Évite le jargon marketing.&#10;Une news sur deux maximum sur les LLM.">${(g?.rules ?? []).join('\n')}</textarea></label>
<div class="row mt"><button class="btn btn--sm">Enregistrer</button><span class="small muted">Une version écrite à la main n'est plus résumée automatiquement. Vide le champ pour revenir au résumé automatique.</span></div></form></section>
</div>
<h2 class="section-title"><span class="swatch bg-ink"></span>Avis des ${GUIDANCE_WEEKS} dernières semaines <span class="count">${feedback.length}</span></h2>
<div class="sheet">${
        feedback.length
          ? html`<div class="table-wrap"><table><tr><th>Semaine</th><th>Qui</th><th>Sur</th><th>Avis</th></tr>${feedback.map(
              (f) => html`<tr><td class="mono">${f.week}</td><td class="mono">${f.author}</td><td class="small">${f.itemTitle ?? 'l’édition'}</td><td>${f.text}</td></tr>`,
            )}</table></div>`
          : html`<p class="small muted">Pas encore d'avis : ouvre une édition et laisse un avis sous un item ou sous l'accroche.</p>`
      }</div>`,
    );
  }

  function bilanPage(ctx: Ctx): void {
    const raw = ctx.url.searchParams.get('month') ?? '';
    const month = MONTH_RE.test(raw) ? raw : now().toFormat('yyyy-LL');
    const r = buildMonthReport(db, month, zone, config.weights);
    const text = getReportText(db, month);
    const prev = DateTime.fromISO(`${month}-01`, { zone }).minus({ months: 1 }).toFormat('yyyy-LL');
    const next = DateTime.fromISO(`${month}-01`, { zone }).plus({ months: 1 }).toFormat('yyyy-LL');
    const isFuture = next > now().toFormat('yyyy-LL');
    const articles = r.articles.reduce((s, a) => s + a.n, 0);
    page(
      ctx,
      `Bilan ${r.label}`,
      '/bilan',
      html`${pageHead('Bilan mensuel', r.label.replace(/^./, (c) => c.toUpperCase()), {
        color: 'blue',
        lede: html`<a href="/bilan?month=${prev}">← mois précédent</a>${isFuture ? '' : html` · <a href="/bilan?month=${next}">mois suivant →</a>`}`,
      })}
<div class="stats">
  <div class="stat"><span class="kicker">Éditions</span><b>${r.editions.total}</b><span class="small soft">${r.editions.published} publiées · ${r.editions.cancelled} annulées${r.editions.pending ? ` · ${r.editions.pending} en attente` : ''}</span></div>
  <div class="stat"><span class="kicker">Items préparés</span><b>${r.itemsBySection.news + r.itemsBySection.repo + r.itemsBySection.paper}</b><span class="small soft">${r.itemsBySection.news} news · ${r.itemsBySection.repo} repos · ${r.itemsBySection.paper} papers</span></div>
  <div class="stat"><span class="kicker">Réactions</span><b>${r.reactions}</b><span class="small soft">sur ${r.published} items publiés</span></div>
  <div class="stat"><span class="kicker">Travail du bureau</span><b>${r.feedback + r.corrections}</b><span class="small soft">${r.feedback} avis · ${r.corrections} corrections · ${r.approvals} validations</span></div>
  <div class="stat"><span class="kicker">Articles collectés</span><b>${articles}</b><span class="small soft">${r.articles.map((a) => `${a.feed} ${a.n}`).join(' · ') || 'aucun'}</span></div>
  <div class="stat"><span class="kicker">Liens partagés à la main</span><b>${r.sharedLinks}</b><span class="small soft">écartés des brouillons</span></div>
</div>
<div class="item mt">
<section class="sheet"><p class="kicker"><span class="swatch bg-ink"></span>Les plus appréciés</p>${
        r.top.length
          ? html`<ol class="rules">${r.top.map((t) => html`<li>${t.title} <span class="small muted mono">· ${SECTION_LABEL[t.section]} · score ${t.score}</span></li>`)}</ol>`
          : html`<p class="small muted mt">Pas de réactions ce mois-ci : le classement arrive avec les publications WhatsApp.</p>`
      }
<p class="kicker mt"><span class="swatch bg-ink"></span>Thèmes les plus présents</p>
<p class="mt">${r.themes.length ? r.themes.map((t) => html`<span class="tag">${t.theme} · ${t.n}</span> `) : html`<span class="small muted">aucun item ce mois-ci</span>`}</p></section>
<section class="sheet"><p class="kicker"><span class="swatch bg-ink"></span>Texte du bilan</p>
${text ? html`<p class="report-text mt">${text.text}</p><p class="small muted mono">rédigé le ${fmt(text.createdAt, "d LLLL 'à' HH'h'mm")} pour ${text.by}</p>` : html`<p class="small muted mt">Le modèle rédige un court texte à partir de ces chiffres seulement, à relire avant de le partager (message aux membres, post LinkedIn).</p>`}
<div class="row mt">${post(ctx, '/bilan/write', text ? 'Réécrire le texte' : 'Rédiger le texte du bilan', { cls: text ? 'btn--ghost' : '', job: true, fields: { month }, disabled: !r.editions.total, title: r.editions.total ? undefined : 'aucune édition ce mois-ci' })}</div></section>
</div>`,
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
      html`${pageHead('Archives', 'Historique des éditions', { color: 'ink' })}<div class="sheet">${
        list.length
          ? html`<div class="table-wrap"><table><tr><th>Semaine</th><th>Statut</th><th>Créée</th><th>Publiée</th><th class="num">Items</th><th>Accroche</th></tr>${list.map(
              (e) =>
                html`<tr><td><a href="/edition?id=${e.id}">${e.iso_week}</a></td><td><span class="tag">${e.status}</span></td><td class="mono">${fmt(e.created_at)}</td><td class="mono">${fmt(e.published_at)}</td><td class="num mono">${counts.get(e.id) ?? 0}</td><td class="small">${e.hook}</td></tr>`,
            )}</table></div>`
          : html`<p class="muted">Aucune édition pour l'instant.</p>`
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
    const opt = (value: string | number, label: string | number, selected: boolean) => html`<option value="${value}" ${selected ? new Raw('selected') : ''}>${label}</option>`;

    page(
      ctx,
      'Articles',
      '/articles',
      html`${pageHead('Collecte', 'Articles collectés', { color: 'red', lede: 'Tout ce que le bot a ramassé, avant le tri. Les articles déjà partagés dans le groupe ne seront pas proposés.' })}
<form class="sheet filters mb" method="get" action="/articles">
<label class="field grow"><span>Recherche</span><input type="search" name="q" value="${q}" placeholder="titre, extrait, URL"></label>
<label class="field"><span>Flux</span><select name="feed">${opt('', 'Tous', !feed)}${['news', 'paper', 'repo'].map((f) => opt(f, f, f === feed))}</select></label>
<label class="field"><span>Source</span><select name="source">${opt('', 'Toutes', !source)}${config.sources.map((s) => opt(s.id, s.id, s.id === source))}</select></label>
<label class="field"><span>Période</span><select name="days">${[3, 7, 14, 30, 60].map((d) => opt(d, `${d} jours`, d === days))}</select></label>
<button class="btn btn--sm">Filtrer</button></form>
<div class="sheet"><p class="kicker mb">${rows.length}${rows.length === 300 ? ' premiers' : ''} articles</p>
<div class="table-wrap"><table><tr><th>Date</th><th>Titre</th><th>Source</th><th>Signaux</th><th></th></tr>
${rows.map(
  (a) =>
    html`<tr><td class="mono">${fmt(a.published_at, 'dd/LL')}</td><td>${extLink(a.url, a.title)}${a.hn_url && a.hn_url !== a.url ? html` · ${extLink(a.hn_url, 'HN')}` : ''}</td><td class="small">${a.source_id}<br><span class="muted mono">${a.feed}</span></td><td class="small mono">${signals(a)}</td><td>${
      isAlreadyShared(a, shared) ? html`<span class="tag tag--yellow">déjà partagé</span> ` : ''
    }${usedIn.has(a.id) ? html`<span class="tag">${usedIn.get(a.id)}</span>` : ''}</td></tr>`,
)}</table></div></div>`,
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
    const originLabel = (o: string) => ({ import: 'importés depuis un export', whatsapp: 'vus par le bot', bot: 'publiés par le bot' })[o] ?? o;
    page(
      ctx,
      'Liens du groupe',
      '/shared',
      html`${pageHead('Anti-doublon', 'Liens déjà partagés', {
        color: 'yellow',
        lede: 'Le bot ne repropose jamais un lien déjà posté dans le groupe, ni la même histoire sous une autre URL. On ne garde que l’URL, la date et le titre public de la page : ni l’auteur, ni le texte du message.',
      })}
${byOrigin.length ? html`<div class="stats mb">${byOrigin.map((o) => html`<div class="stat"><span class="kicker">${originLabel(o.origin)}</span><b>${o.n}</b></div>`)}</div>` : ''}
<div class="item">
<section class="sheet"><p class="kicker"><span class="swatch bg-ink"></span>Importer l'historique du groupe</p>
<p class="small soft mt">Dans WhatsApp : groupe Tech News › Plus › Exporter la discussion › <b>Sans médias</b>. Choisis le fichier .txt (ou colle son contenu). Seuls les liens et leurs dates sont extraits ; le fichier n'est pas gardé.</p>
<form method="post" action="/shared/import">${csrfField(ctx)}
<input class="mt" type="file" accept=".txt,text/plain" data-into="chat">
<label class="field"><span>Contenu de l'export</span><textarea class="boxed" id="chat" name="text" placeholder="04/12/2026 15:14 - Nom : https://…" rows="5"></textarea></label>
<div class="row mt"><button class="btn btn--sm">Importer les liens</button></div></form></section>
<section class="sheet"><p class="kicker"><span class="swatch bg-ink"></span>Ajouter un lien à la main</p>
<form method="post" action="/shared/add">${csrfField(ctx)}<label class="field"><span>URL</span><input type="text" name="url" placeholder="https://…"></label>
<div class="row mt"><button class="btn btn--ghost btn--sm">Ajouter</button></div></form></section>
</div>
<h2 class="section-title"><span class="swatch bg-ink"></span>Derniers liens <span class="count">${rows.length}</span></h2>
<div class="sheet">${
        rows.length
          ? html`<div class="table-wrap"><table><tr><th>Date</th><th>Lien</th><th>Origine</th></tr>${rows.map(
              (r) => html`<tr><td class="mono">${fmt(r.first_shared_at, 'dd/LL/yy')}</td><td>${extLink(r.url, r.page_title || r.url)}</td><td class="small mono">${r.origin}</td></tr>`,
            )}</table></div>`
          : html`<p class="muted">Aucun lien pour l'instant : importe un export de la discussion.</p>`
      }</div>`,
    );
  }

  // --- Connexion ---------------------------------------------------------------

  function clientIp(ctx: Ctx): string {
    // Derrière le tunnel Cloudflare, l'adresse réelle est dans CF-Connecting-IP ; le serveur
    // n'écoute que sur 127.0.0.1, donc seul le tunnel (ou la machine elle-même) peut l'envoyer.
    const cf = ctx.req.headers['cf-connecting-ip'];
    return (ctx.isPublic && typeof cf === 'string' ? cf : ctx.req.socket.remoteAddress) ?? 'inconnue';
  }

  async function login(ctx: Ctx): Promise<void> {
    ctx.form = new URLSearchParams(await readBody(ctx.req, MAX_LOGIN_BODY));
    const user = (ctx.form.get('user') ?? '').trim().toLowerCase().slice(0, 64);
    const password = ctx.form.get('password') ?? '';
    const next = safeNext(ctx.form.get('next'));
    const ip = clientIp(ctx);
    const t = Date.now();
    const wait = limiter.retryAfter(ip, user, t);
    if (wait) {
      log.warn({ ip, user }, 'interface : connexion bloquée (trop de tentatives)');
      return send(ctx, 429, loginPage({ next, user, dryRun, error: `Trop de tentatives. Réessaie dans ${Math.ceil(wait / 60)} min.` }));
    }
    if (!(await checkCredentials(db, user, password))) {
      limiter.fail(ip, user, t);
      log.warn({ ip, user }, 'interface : échec de connexion');
      return send(ctx, 401, loginPage({ next, user, dryRun, error: 'Nom ou mot de passe incorrect.' }));
    }
    limiter.succeed(ip);
    const n = now();
    purgeSessions(db, toDbDate(n));
    const { token } = createSession(db, user, toDbDate(n), toDbDate(n.plus({ days: SESSION_DAYS })));
    log.info({ ip, user, public: ctx.isPublic }, 'interface : connexion');
    redirect(ctx, next, undefined, [sessionCookie(ctx, token, SESSION_DAYS * 86400)]);
  }

  // --- Actions -----------------------------------------------------------------

  function startJob(ctx: Ctx, label: string, back: string, fn: () => Promise<string>): void {
    if (jobs.start(label, ctx.session!.user, fn)) redirect(ctx, back, { ok: `${label} : lancé. La page se met à jour à la fin.` });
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
    const e = getEditionByWeek(db, week)!;
    notify({
      title: `Tech News ${week} : brouillon prêt`,
      body: `${draft.items.length} items à relire et valider${draft.warnings.length ? `, ${draft.warnings.length} point(s) à vérifier` : ''}.`,
      path: `/edition?id=${e.id}`,
      tags: ['newspaper'],
    });
    return `brouillon ${week} prêt : ${draft.items.length} items, ${draft.warnings.length} point(s) à vérifier`;
  }

  function editionAction(ctx: Ctx, id: number, action: string): void {
    const f = ctx.form;
    const pos = Number(f.get('pos'));
    const back = `/edition?id=${id}`;
    const nowIso = toDbDate(now());
    const user = ctx.session!.user;
    switch (action) {
      case 'item': {
        const changed = editItem(db, id, pos, { title: f.get('title') ?? undefined, body: f.get('body') ?? undefined }, nowIso);
        if (changed) log.info({ user, edition: id, item: pos }, 'interface : item modifié');
        return redirect(ctx, `${back}#item-${pos}`, { ok: changed ? `Item ${pos} enregistré.` : 'Aucune modification.' });
      }
      case 'hook':
        setHook(db, id, f.get('text') ?? '');
        return redirect(ctx, back, { ok: 'Accroche enregistrée.' });
      case 'feedback': {
        const position = f.has('pos') ? pos : null;
        addFeedback(db, id, position, user, f.get('text') ?? '', nowIso);
        notify({ title: `Tech News : avis de ${user}`, body: position === null ? "Nouvel avis sur l'édition." : `Nouvel avis sur l'item ${position}.`, path: `/edition?id=${id}`, priority: 'low', tags: ['speech_balloon'] });
        return redirect(ctx, position === null ? back : `${back}#item-${position}`, { ok: 'Avis envoyé.' });
      }
      case 'feedback/delete':
        deleteFeedback(db, Number(f.get('fid')), user);
        return redirect(ctx, back, { ok: 'Avis retiré.' });
      case 'drop':
        dropItem(db, id, pos, config.env.MIN_NEWS);
        log.info({ user, edition: id, item: pos }, 'interface : item retiré');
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
        return startJob(ctx, 'Nouvelle accroche', back, async () => `accroche : ${await regenerateHook(draftDeps(), id)}`);
      case 'approve': {
        const wasReady = approvalStatus(db, id, required).ready;
        approve(db, id, user, f.get('hash') ?? '', nowIso);
        const a = approvalStatus(db, id, required);
        log.info({ user, edition: id }, 'interface : édition validée');
        if (a.ready && !wasReady) {
          notify({ title: `Tech News ${getEdition(db, id)!.iso_week} : prête à publier`, body: `Validée par ${a.approvals.filter((x) => x.current).map((x) => x.user).join(', ')}.`, path: `/edition?id=${id}`, tags: ['white_check_mark'] });
        }
        return redirect(ctx, `${back}#validation`, { ok: a.ready ? 'Validé : l’édition est prête à publier.' : `Validé (${a.valid} / ${a.required}).` });
      }
      case 'unapprove':
        unapprove(db, id, user);
        return redirect(ctx, `${back}#validation`, { ok: 'Validation retirée.' });
      case 'warnings/clear':
        clearWarnings(db, id);
        return redirect(ctx, back);
      case 'cancel':
        cancelEdition(db, id);
        log.info({ user, edition: id }, 'interface : édition annulée');
        notify({ title: `Tech News ${getEdition(db, id)!.iso_week} : annulée`, body: `${user} a annulé l'édition de la semaine : rien ne sera publié.`, path: `/edition?id=${id}`, tags: ['no_entry'] });
        return redirect(ctx, back, { ok: 'Édition annulée : rien ne sera publié cette semaine.' });
      case 'delete':
        deleteEdition(db, id);
        log.info({ user, edition: id }, 'interface : édition supprimée');
        return redirect(ctx, '/', { ok: 'Édition supprimée.' });
      default:
        throw new HttpFail(404, 'action inconnue');
    }
  }

  async function handle(ctx: Ctx): Promise<void> {
    const { req, url } = ctx;
    const path = url.pathname;

    if (req.method === 'GET' && path.startsWith('/assets/')) {
      const asset = getAsset(path);
      if (!asset) throw new HttpFail(404, 'fichier introuvable');
      ctx.res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      ctx.res.end(asset.body);
      return;
    }

    // Toute requête qui modifie quelque chose doit venir de l'interface elle-même.
    if (req.method === 'POST') {
      const origin = req.headers.origin;
      const expected = `${ctx.isPublic ? 'https' : 'http'}://${req.headers.host}`;
      if (origin && origin !== expected) throw new HttpFail(403, 'origine refusée');
    }

    if (path === '/login') {
      if (req.method === 'GET') return send(ctx, 200, loginPage({ next: safeNext(url.searchParams.get('next')), dryRun }));
      if (req.method === 'POST') return login(ctx);
      throw new HttpFail(405, 'méthode non autorisée');
    }

    const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    ctx.token = token;
    ctx.session = getSession(db, token, toDbDate(now()));
    if (!ctx.session) {
      if (path === '/status.json') throw new HttpFail(401, 'non connecté');
      if (req.method === 'GET') return redirect(ctx, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
      throw new HttpFail(401, 'session expirée : reconnecte-toi');
    }

    if (req.method === 'GET') {
      if (path === '/') return dashboard(ctx);
      if (path === '/edition') return editionPage(ctx);
      if (path === '/editions') return editionsPage(ctx);
      if (path === '/articles') return articlesPage(ctx);
      if (path === '/shared') return sharedPage(ctx);
      if (path === '/ton') return tonPage(ctx);
      if (path === '/bilan') return bilanPage(ctx);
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

    ctx.form = new URLSearchParams(await readBody(req, MAX_BODY_BYTES));
    const got = Buffer.from(ctx.form.get('csrf') ?? '');
    const expected = Buffer.from(ctx.session.csrf);
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) throw new HttpFail(403, 'jeton de formulaire invalide : recharge la page');

    try {
      if (path === '/logout') {
        deleteSession(db, ctx.token);
        return redirect(ctx, '/login', undefined, [sessionCookie(ctx, '', 0)]);
      }
      if (path === '/collect') return startJob(ctx, 'Collecte', '/', collectJob);
      if (path === '/draft') {
        const replace = ctx.form.get('replace') === '1';
        return startJob(ctx, 'Génération du brouillon', '/edition', () =>
          draftJob(replace).catch((err: unknown) => {
            if (!(err instanceof EditionError)) notify({ title: 'Tech News : échec du brouillon', body: `La génération a échoué : ${truncate((err as Error).message, 200)}`, path: '/', priority: 'high', tags: ['warning'] });
            throw err;
          }),
        );
      }
      if (path === '/pause' || path === '/resume') {
        setPaused(db, path === '/pause');
        log.info({ user: ctx.session.user }, `interface : ${path === '/pause' ? 'pause' : 'reprise'}`);
        return redirect(ctx, '/', { ok: path === '/pause' ? 'Bot en pause : pas de brouillon automatique.' : 'Bot actif.' });
      }
      if (path === '/ton/save') {
        const rules = parseRules(ctx.form.get('rules') ?? '');
        if (rules.length) saveGuidance(db, { rules, source: 'manual', updatedAt: toDbDate(now()), updatedBy: ctx.session.user });
        else deleteState(db, 'style_guidance');
        log.info({ user: ctx.session.user, rules: rules.length }, 'interface : consignes de ton modifiées');
        return redirect(ctx, '/ton', { ok: rules.length ? `${rules.length} consigne(s) enregistrée(s).` : 'Consignes effacées : retour au résumé automatique.' });
      }
      if (path === '/ton/refresh') {
        const user = ctx.session.user;
        return startJob(ctx, 'Résumé des avis', '/ton', async () => {
          const n = now();
          const { guidance } = await refreshGuidance(db, deps.llm(), { sinceIso: toDbDate(n.minus({ weeks: GUIDANCE_WEEKS })), nowIso: toDbDate(n), force: true, by: user });
          return `${guidance?.rules.length ?? 0} consigne(s)`;
        });
      }
      if (path === '/bilan/write') {
        const month = ctx.form.get('month') ?? '';
        if (!MONTH_RE.test(month)) return redirect(ctx, '/bilan', { err: 'Mois invalide.' });
        const user = ctx.session.user;
        return startJob(ctx, `Texte du bilan ${month}`, `/bilan?month=${month}`, async () => {
          const text = await writeReportText(deps.llm(), buildMonthReport(db, month, zone, config.weights));
          saveReportText(db, month, { text, createdAt: toDbDate(now()), by: user });
          return 'texte rédigé';
        });
      }
      if (path === '/notify/test') {
        const results = await notifier.send({ title: 'Tech News : test', body: `Notification de test envoyée par ${ctx.session.user}.`, path: '/', tags: ['bell'] });
        const failed = results.filter((r) => !r.ok);
        return redirect(ctx, '/#notif', failed.length ? { err: `Échec : ${failed.map((r) => `${r.channel} (${r.error})`).join(', ')}` } : { ok: `Envoyée : ${results.map((r) => r.channel).join(', ') || 'aucun canal'}.` });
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
    const host = req.headers.host ?? '';
    const isPublic = publicHosts.has(host);
    if (!isPublic && !localHosts.has(host)) {
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Hôte non autorisé.');
      return;
    }
    const ctx: Ctx = { req, res, url: new URL(req.url ?? '/', `http://${host}`), isPublic, form: new URLSearchParams() };
    handle(ctx).catch((err: unknown) => {
      const status = err instanceof HttpFail ? err.status : 500;
      if (status === 500) log.error({ err }, 'interface : erreur');
      if (res.headersSent) return res.end();
      if (status === 401 && ctx.url.pathname === '/status.json') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end('{"error":"non connecté"}');
      }
      const msg = err instanceof HttpFail ? err.message : 'erreur interne (voir les logs)';
      send(ctx, status, layout({ title: 'Erreur', active: '', dryRun, user: ctx.session?.user }, html`${pageHead(`Erreur ${status}`, msg, { color: 'red' })}<a class="btn btn--sm" href="/">Retour au tableau de bord</a>`));
    });
  });

  return { server, jobs, allowHost: (h) => localHosts.add(h), allowPublicHost: (h) => publicHosts.add(h) };
}

function send(ctx: Ctx, status: number, body: string): void {
  ctx.res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow',
    // same-origin : avec no-referrer, le navigateur envoie "Origin: null" sur les formulaires.
    'Referrer-Policy': 'same-origin',
    ...(ctx.isPublic ? { 'Strict-Transport-Security': 'max-age=86400' } : {}),
  });
  ctx.res.end(body);
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpFail(413, 'formulaire trop volumineux');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Démarre l'interface sur 127.0.0.1 uniquement. Le lien public passe par un tunnel (voir ui-public.ts). */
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
