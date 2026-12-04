/** Petits utilitaires HTML de l'interface du bureau (rendu serveur, sans framework). */

export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Gabarit HTML déjà échappé : les valeurs interpolées sont échappées, sauf les `Raw`. */
export class Raw {
  constructor(readonly html: string) {}
  toString(): string {
    return this.html;
  }
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0]!;
  values.forEach((v, i) => {
    out += render(v) + strings[i + 1]!;
  });
  return new Raw(out);
}

function render(v: unknown): string {
  if (v instanceof Raw) return v.html;
  if (Array.isArray(v)) return v.map(render).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}

/** Lien externe : seulement http(s), ouvert dans un nouvel onglet sans referrer. */
export function extLink(url: string, label?: string): Raw {
  if (!/^https?:\/\//i.test(url)) return html`${label ?? url}`;
  return html`<a href="${url}" target="_blank" rel="noopener noreferrer">${label ?? url}</a>`;
}

/** Aperçu du formatage WhatsApp : *gras* et _italique_, sur du texte déjà échappé. */
export function waFormat(text: string): Raw {
  const escaped = esc(text)
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$|[.,;:!?])/g, '$1<strong>$2</strong>')
    .replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,;:!?])/g, '$1<em>$2</em>')
    .replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`)
    .replace(/\n/g, '<br>');
  return new Raw(escaped);
}

export interface LayoutOpts {
  title: string;
  active: string;
  /** Membre connecté ; absent sur la page de connexion. */
  user?: string;
  /** Formulaire de déconnexion (porte le jeton CSRF de la session). */
  logout?: Raw;
  dryRun: boolean;
  flash?: { ok?: string; err?: string };
}

const NAV: [string, string][] = [
  ['/', 'Tableau de bord'],
  ['/edition', 'Édition'],
  ['/ton', 'Ton'],
  ['/bilan', 'Bilan'],
  ['/editions', 'Historique'],
  ['/articles', 'Articles'],
  ['/shared', 'Liens du groupe'],
];

function head(title: string): Raw {
  return html`<!DOCTYPE html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${title} · Sevel Tech News</title>
<link rel="icon" href="/assets/emblem.svg" type="image/svg+xml">
<link rel="preload" href="/assets/fonts/bricolage.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/assets/fonts/inter.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/app.css">
<script src="/assets/app.js" defer></script></head>`;
}

export function dots(): Raw {
  return html`<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>`;
}

/** En-tête de page : kicker mono avec carré de couleur, titre display, chapô. */
export function pageHead(kicker: string, title: string, opts: { color?: 'red' | 'blue' | 'yellow' | 'ink'; lede?: Raw | string; extra?: Raw } = {}): Raw {
  return html`<section class="head"><p class="kicker"><span class="swatch bg-${opts.color ?? 'blue'}"></span>${kicker}</p>
<h1 class="display">${title}${dots()}</h1>${opts.lede ? html`<p class="lede">${opts.lede}</p>` : ''}${opts.extra ?? ''}</section>`;
}

export function layout(opts: LayoutOpts, body: Raw): string {
  const flash = opts.flash?.err ? { text: opts.flash.err, err: true } : opts.flash?.ok ? { text: opts.flash.ok, err: false } : null;
  return html`${head(opts.title)}
<body>
<div class="grain" aria-hidden="true"></div>
<header class="hdr"><div class="wrap hdr__in">
<a class="brand" href="/"><img src="/assets/emblem.svg" alt=""><span class="brand__name">Sevel Labs</span><span class="brand__sub">Tech News</span></a>
<nav class="nav" aria-label="Sections">${NAV.map(([href, label]) => html`<a href="${href}" ${opts.active === href ? new Raw('aria-current="page"') : ''}>${label}</a>`)}</nav>
<div class="hdr__right">
<span class="mode ${opts.dryRun ? '' : 'mode--live'}" title="${opts.dryRun ? "Mode test : le bot n'envoie rien dans le groupe" : 'Mode réel : le bot publie dans le groupe'}"><i></i>${opts.dryRun ? 'Dry run' : 'Mode réel'}</span>
${opts.user ? html`<span class="who">${opts.user}</span>${opts.logout ?? ''}` : ''}
</div></div></header>
<main class="wrap">${body}</main>
<footer class="foot"><div class="wrap"><span class="kicker">${dots()} Sevel Labs · Tech News</span><span class="kicker">Build your edge.</span></div></footer>
<div id="job" class="toast toast--busy" role="status"><i></i><span></span></div>
${flash ? html`<div class="toast is-on ${flash.err ? 'toast--err' : ''}" data-flash role="status"><i></i><span>${flash.text}</span></div>` : ''}
</body></html>`.html;
}

/** Page de connexion, sans navigation. */
export function loginPage(opts: { next: string; error?: string; user?: string; dryRun: boolean }): string {
  return html`${head('Connexion')}
<body>
<div class="grain" aria-hidden="true"></div>
<main class="login">
<form class="sheet" method="post" action="/login">
<img class="login__emblem" src="/assets/emblem.svg" alt="Sevel Labs">
<p class="kicker"><span class="swatch bg-blue"></span>Sevel Labs · bureau</p>
<h1 class="display">Tech News${dots()}</h1>
<p class="soft small">Le brouillon de la semaine, avant qu'il parte dans le groupe.</p>
${opts.error ? html`<p class="note note--err mt">${opts.error}</p>` : ''}
<input type="hidden" name="next" value="${opts.next}">
<label class="field"><span>Nom</span><input type="text" name="user" value="${opts.user ?? ''}" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus></label>
<label class="field"><span>Mot de passe</span><input type="password" name="password" autocomplete="current-password" required></label>
<button class="btn">Se connecter</button>
<p class="kicker mt">${opts.dryRun ? 'Dry run · rien n’est envoyé' : 'Mode réel'}</p>
</form>
</main>
</body></html>`.html;
}
