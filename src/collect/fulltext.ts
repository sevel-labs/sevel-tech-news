import { Readability } from '@mozilla/readability';
import { JSDOM, VirtualConsole } from 'jsdom';
import { log } from '../logger.js';
import { httpText, httpTextPublic, truncate, type FetchLike, type Resolver } from '../util/http.js';
import { arxivId, githubRepoFromUrl } from './normalize.js';

export const FULLTEXT_MAX = 8_000;

export interface PageMeta {
  title?: string;
  description?: string;
  image?: string;
}

export interface FullText {
  url: string;
  /** Texte extrait, ou null si l'extraction a échoué (on utilisera le snippet). */
  text: string | null;
  method: 'readability' | 'github_readme' | 'arxiv_html' | 'arxiv_abstract' | 'none';
  meta: PageMeta;
}

export interface FullTextOptions {
  fetch?: FetchLike;
  githubToken?: string;
  maxChars?: number;
  /** Résolution DNS injectable (tests). */
  resolve?: Resolver;
}

function compact(text: string): string {
  return text
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/** Ouvre le HTML sans exécuter de script ni charger de ressource (comportement par défaut de jsdom). */
function parseHtml(html: string, url: string): JSDOM {
  const virtualConsole = new VirtualConsole(); // ignore les erreurs CSS et compagnie
  return new JSDOM(html, { url, virtualConsole });
}

export function extractPageMeta(dom: JSDOM): PageMeta {
  const doc = dom.window.document;
  const pick = (...sels: string[]) => {
    for (const s of sels) {
      const v = doc.querySelector(s)?.getAttribute('content')?.trim();
      if (v) return v;
    }
    return undefined;
  };
  return {
    title: pick('meta[property="og:title"]', 'meta[name="twitter:title"]') ?? (doc.title?.trim() || undefined),
    description: pick('meta[property="og:description"]', 'meta[name="description"]', 'meta[name="twitter:description"]'),
    image: pick('meta[property="og:image"]', 'meta[name="twitter:image"]'),
  };
}

/** Texte principal d'une page HTML via Readability. */
export function readabilityText(html: string, url: string, maxChars = FULLTEXT_MAX): { text: string | null; meta: PageMeta } {
  const dom = parseHtml(html, url);
  const meta = extractPageMeta(dom);
  const article = new Readability(dom.window.document).parse();
  const text = article?.textContent ? compact(article.textContent) : '';
  return { text: text.length >= 200 ? truncate(text, maxChars) : null, meta };
}

/** README d'un repo, nettoyé des badges et des images. */
export function cleanReadme(md: string): string {
  return compact(
    md
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/^\s*\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)\s*$/gm, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/<img[^>]*>/gi, '')
      .replace(/<\/?(p|div|picture|source|a|br|h\d|details|summary)[^>]*>/gi, ''),
  );
}

async function githubReadme(owner: string, repo: string, opts: FullTextOptions): Promise<string | null> {
  const md = await httpText(`https://api.github.com/repos/${owner}/${repo}/readme`, {
    fetch: opts.fetch,
    retries: 0,
    headers: {
      Accept: 'application/vnd.github.raw+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.githubToken ? { Authorization: `Bearer ${opts.githubToken}` } : {}),
    },
  });
  const text = cleanReadme(md);
  return text ? truncate(text, opts.maxChars ?? FULLTEXT_MAX) : null;
}

async function arxivAbstract(id: string, opts: FullTextOptions): Promise<string | null> {
  const xml = await httpText(`https://export.arxiv.org/api/query?id_list=${id}`, { fetch: opts.fetch, retries: 1 });
  const m = xml.match(/<entry>[\s\S]*?<summary>([\s\S]*?)<\/summary>/);
  return m?.[1] ? compact(m[1]) : null;
}

/**
 * Récupère le texte complet d'une source : README pour un repo GitHub, abstract et introduction
 * pour un papier arXiv, Readability pour un article. Ne lève jamais : en cas d'échec, text = null.
 */
export async function fetchFullText(url: string, opts: FullTextOptions = {}): Promise<FullText> {
  const max = opts.maxChars ?? FULLTEXT_MAX;
  try {
    const gh = githubRepoFromUrl(url);
    if (gh && new URL(url).pathname.split('/').filter(Boolean).length === 2) {
      return { url, text: await githubReadme(gh.owner, gh.repo, opts), method: 'github_readme', meta: {} };
    }
    const paper = arxivId(url);
    if (paper) {
      try {
        const html = await httpTextPublic(`https://arxiv.org/html/${paper}`, { fetch: opts.fetch, resolve: opts.resolve });
        const r = readabilityText(html, `https://arxiv.org/html/${paper}`, max);
        if (r.text) return { url, text: r.text, method: 'arxiv_html', meta: r.meta };
      } catch {
        /* pas de version HTML : on se rabat sur l'abstract */
      }
      return { url, text: await arxivAbstract(paper, opts), method: 'arxiv_abstract', meta: {} };
    }
    // URL venue d'une source tierce : hôtes internes refusés et taille plafonnée avant jsdom.
    const html = await httpTextPublic(url, { fetch: opts.fetch, resolve: opts.resolve, headers: { Accept: 'text/html,application/xhtml+xml' } });
    const r = readabilityText(html, url, max);
    return { url, text: r.text, method: 'readability', meta: r.meta };
  } catch (err) {
    log.debug({ url, err: (err as Error).message }, 'texte complet indisponible');
    return { url, text: null, method: 'none', meta: {} };
  }
}
