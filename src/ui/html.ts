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
  nonce: string;
  active: string;
  banner?: Raw;
  flash?: { ok?: string; err?: string };
}

const NAV: [string, string][] = [
  ['/', 'Tableau de bord'],
  ['/edition', 'Édition en cours'],
  ['/editions', 'Historique'],
  ['/articles', 'Articles'],
  ['/shared', 'Liens du groupe'],
];

const CSS = `
:root{--bg:#f6f5f2;--card:#fff;--ink:#1d1d1b;--muted:#6b6a66;--line:#e4e2dc;--accent:#1f6f5c;--accent-ink:#fff;--warn:#9a5b00;--warn-bg:#fff4e0;--err:#a1261b;--err-bg:#fdecea;--ok-bg:#e8f4ef;--wa:#e7fbdc}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#1f1f1d;--ink:#ecebe7;--muted:#a3a29d;--line:#33322f;--accent:#5cc2a6;--accent-ink:#0e1f1a;--warn:#f0b357;--warn-bg:#2d2414;--err:#f08c80;--err-bg:#2f1a17;--ok-bg:#16291f;--wa:#1d3326}}
*{box-sizing:border-box}
body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--ink)}
header{display:flex;align-items:center;gap:24px;padding:12px 24px;border-bottom:1px solid var(--line);background:var(--card);position:sticky;top:0;z-index:2}
header strong{font-size:16px;white-space:nowrap}
nav{display:flex;gap:4px;flex-wrap:wrap}
nav a{padding:6px 10px;border-radius:6px;color:var(--muted);text-decoration:none}
nav a.on{background:var(--bg);color:var(--ink);font-weight:600}
.pill{margin-left:auto;font-size:12px;padding:3px 8px;border-radius:99px;background:var(--ok-bg);white-space:nowrap}
.pill.live{background:var(--err-bg);color:var(--err)}
main{max-width:1100px;margin:0 auto;padding:24px}
h1{font-size:22px;margin:0 0 16px}
h2{font-size:17px;margin:28px 0 10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin-bottom:14px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
.stat b{display:block;font-size:22px;font-variant-numeric:tabular-nums}
.stat span{color:var(--muted);font-size:13px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500;font-size:13px}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.muted{color:var(--muted)}
.small{font-size:13px}
button,.btn{font:inherit;font-size:14px;padding:6px 12px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer;text-decoration:none;display:inline-block}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
button.danger{color:var(--err);border-color:var(--err)}
button:disabled{opacity:.5;cursor:not-allowed}
form.inline{display:inline}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
input[type=text],input[type=search],select,textarea{font:inherit;font-size:14px;padding:6px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink);width:100%}
textarea{min-height:120px;resize:vertical}
.flash{padding:10px 14px;border-radius:8px;margin-bottom:14px}
.flash.ok{background:var(--ok-bg)}
.flash.err{background:var(--err-bg);color:var(--err)}
.warn{background:var(--warn-bg);color:var(--warn);padding:8px 12px;border-radius:8px;font-size:14px}
.warn ul{margin:4px 0 0;padding-left:18px}
.item{display:grid;grid-template-columns:1fr 1fr;gap:18px}
@media (max-width:860px){.item{grid-template-columns:1fr}}
.wa{background:var(--wa);border-radius:8px;padding:10px 12px;font-size:14px;overflow-wrap:anywhere}
.tag{display:inline-block;font-size:12px;padding:1px 7px;border-radius:99px;border:1px solid var(--line);color:var(--muted);margin-right:4px}
.tag.explore{border-color:var(--accent);color:var(--accent)}
.count{font-size:12px;color:var(--muted)}
.count.over{color:var(--err);font-weight:600}
#job{display:none}
.between{justify-content:space-between}
.mt{margin-top:8px}
.mb{margin-bottom:12px}
.grow{flex:1;min-width:200px;width:auto}
select.auto{width:auto}
label{display:block;margin-top:6px}
details summary{cursor:pointer;color:var(--muted);font-size:13px}
a{color:var(--accent)}
`;

export function layout(opts: LayoutOpts, body: Raw): string {
  const flash = opts.flash;
  return html`<!DOCTYPE html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${opts.title} · Sevel Tech News</title>
<style nonce="${opts.nonce}">${new Raw(CSS)}</style></head>
<body>
<header><strong>🗞️ Sevel Tech News</strong>
<nav>${NAV.map(([href, label]) => html`<a href="${href}" class="${opts.active === href ? 'on' : ''}">${label}</a>`)}</nav>
${opts.banner ?? ''}</header>
<main>
<div id="job" class="flash ok"></div>
${flash?.ok ? html`<div class="flash ok">${flash.ok}</div>` : ''}
${flash?.err ? html`<div class="flash err">${flash.err}</div>` : ''}
${body}
</main>
<script nonce="${opts.nonce}">${new Raw(CLIENT_JS)}</script>
</body></html>`.html;
}

/**
 * Côté navigateur : compteurs de caractères, et suivi de la tâche en cours (collecte, brouillon, swap).
 * La page se recharge à la fin d'une tâche, sauf si un champ a été modifié.
 */
const CLIENT_JS = `
let dirty=false;
document.querySelectorAll('textarea,input[type=text]').forEach(el=>{
  const c=document.querySelector('[data-count-for="'+el.id+'"]');
  const upd=()=>{if(!c)return;const max=+c.dataset.max;c.textContent=el.value.length+'/'+max;c.classList.toggle('over',el.value.length>max)};
  el.addEventListener('input',()=>{dirty=true;upd()});upd();
});
document.querySelectorAll('form[data-confirm]').forEach(f=>f.addEventListener('submit',e=>{if(!confirm(f.dataset.confirm))e.preventDefault()}));
document.querySelectorAll('input[type=file][data-into]').forEach(inp=>inp.addEventListener('change',async()=>{
  const f=inp.files&&inp.files[0];if(!f)return;document.getElementById(inp.dataset.into).value=await f.text();dirty=true;
}));
let wasRunning=null;
async function poll(){
  try{
    const r=await fetch('/status.json',{cache:'no-store'});const s=await r.json();const box=document.getElementById('job');
    if(s.running){box.style.display='block';box.textContent='⏳ '+s.running.label+' en cours depuis '+s.running.seconds+' s…';}
    else{box.style.display='none';}
    if(wasRunning&&!s.running&&!dirty){
      const u=new URL(location.href);u.searchParams.delete('ok');u.searchParams.delete('err');
      if(s.last)u.searchParams.set(s.last.ok?'ok':'err',s.last.label+' : '+s.last.message);
      location.replace(u);
    }
    wasRunning=!!s.running;
    document.querySelectorAll('button[data-job]').forEach(b=>b.disabled=!!s.running);
  }catch(e){}
  setTimeout(poll,s_delay());
}
function s_delay(){return wasRunning?2000:8000}
poll();
`;
