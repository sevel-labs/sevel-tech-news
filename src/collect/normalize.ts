import type { Feed } from '../config.js';

const DROP_PARAMS = new Set(['ref', 'fbclid', 'gclid']);

/**
 * Normalise une URL pour le dédoublonnage :
 * https, host en minuscules sans `www.`, sans fragment, sans paramètres `utm_*`, `ref`, `fbclid`, `gclid`,
 * paramètres restants triés, sans slash final. Les URL arXiv sont ramenées à `arxiv.org/abs/<id>` sans version.
 * Renvoie null si l'URL n'est pas http(s).
 */
export function normalizeUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  let path = u.pathname;

  if (host === 'arxiv.org' || host === 'export.arxiv.org') {
    const id = arxivIdFromPath(path);
    if (id) return `https://arxiv.org/abs/${id}`;
  }
  // La page Hugging Face d'un papier et sa page arXiv désignent le même papier.
  if (host === 'huggingface.co') {
    const id = path.match(/^\/papers\/(\d{4}\.\d{4,5})\/?$/)?.[1];
    if (id) return `https://arxiv.org/abs/${id}`;
  }

  const params = [...u.searchParams.entries()]
    .filter(([k]) => !k.toLowerCase().startsWith('utm_') && !DROP_PARAMS.has(k.toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b));
  const search = params.length ? '?' + new URLSearchParams(params).toString() : '';

  path = path.replace(/\/+$/, '');
  const port = u.port ? `:${u.port}` : '';
  return `https://${host}${port}${path}${search}`;
}

function arxivIdFromPath(path: string): string | null {
  const m = path.match(/^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?(?:\.pdf)?\/?$/i);
  return m?.[1] ?? null;
}

export function arxivId(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');
    if (host === 'arxiv.org' || host === 'export.arxiv.org') return arxivIdFromPath(u.pathname);
    if (host === 'huggingface.co') return u.pathname.match(/^\/papers\/(\d{4}\.\d{4,5})/)?.[1] ?? null;
  } catch {
    /* URL invalide */
  }
  return null;
}

/** Chemins github.com qui ne sont pas des comptes utilisateurs. */
const GITHUB_RESERVED = new Set([
  'about', 'blog', 'collections', 'contact', 'customer-stories', 'enterprise', 'events', 'explore', 'features',
  'issues', 'login', 'marketplace', 'new', 'notifications', 'orgs', 'pricing', 'pulls', 'search', 'security',
  'settings', 'site', 'sponsors', 'topics', 'trending', 'readme', 'apps', 'codespaces', 'resources', 'solutions',
]);

/** Repo GitHub désigné par une URL github.com/<owner>/<repo>[/…], ou null. */
export function githubRepoFromUrl(url: string): { owner: string; repo: string } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.hostname.toLowerCase().replace(/^www\./, '') !== 'github.com') return null;
  const [owner, repo] = u.pathname.split('/').filter(Boolean);
  if (!owner || !repo || GITHUB_RESERVED.has(owner.toLowerCase())) return null;
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null;
  // ".git" final, ou ponctuation de fin de phrase collée au lien dans un texte.
  const name = repo.replace(/\.git$/, '').replace(/\.+$/, '');
  if (!name) return null;
  return { owner, repo: name };
}

/**
 * Flux déduit de l'URL : un papier (arXiv, HF papers) ou la racine d'un repo GitHub.
 * Une URL qui pointe dans un repo (fichier, issue) reste une news.
 */
export function classifyUrl(url: string): Feed | null {
  if (arxivId(url)) return 'paper';
  const gh = githubRepoFromUrl(url);
  if (gh) {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    if (parts.length === 2) return 'repo';
  }
  return null;
}
