import { describe, expect, it } from 'vitest';
import { arxivId, classifyUrl, githubRepoFromUrl, normalizeUrl } from '../src/collect/normalize.js';
import { extractGithubRepoUrls } from '../src/collect/rss.js';

describe('normalizeUrl', () => {
  it('met le host en minuscules, retire www et force https', () => {
    expect(normalizeUrl('http://WWW.Example.COM/Path')).toBe('https://example.com/Path');
  });

  it('retire utm_*, ref, fbclid et le fragment, garde les autres paramètres triés', () => {
    expect(normalizeUrl('https://ex.com/a?utm_source=x&b=2&ref=hn&fbclid=abc&a=1#section')).toBe(
      'https://ex.com/a?a=1&b=2',
    );
  });

  it('retire le slash final', () => {
    expect(normalizeUrl('https://ex.com/blog/post/')).toBe('https://ex.com/blog/post');
    expect(normalizeUrl('https://ex.com/')).toBe('https://ex.com');
  });

  it('ramène les URL arXiv à /abs/<id> sans version', () => {
    expect(normalizeUrl('https://arxiv.org/pdf/2501.12948v2')).toBe('https://arxiv.org/abs/2501.12948');
    expect(normalizeUrl('https://arxiv.org/pdf/2501.12948.pdf')).toBe('https://arxiv.org/abs/2501.12948');
    expect(normalizeUrl('http://www.arxiv.org/abs/2501.12948v1')).toBe('https://arxiv.org/abs/2501.12948');
  });

  it('refuse les URL non http', () => {
    expect(normalizeUrl('mailto:a@b.c')).toBeNull();
    expect(normalizeUrl('pas une url')).toBeNull();
  });

  it('donne la même clé à deux variantes du même lien', () => {
    expect(normalizeUrl('https://www.theverge.com/x/?utm_medium=rss')).toBe(normalizeUrl('http://theverge.com/x#top'));
  });
});

describe('classifyUrl', () => {
  it('reconnaît les papiers', () => {
    expect(classifyUrl('https://arxiv.org/abs/2402.17764')).toBe('paper');
    expect(classifyUrl('https://huggingface.co/papers/2402.17764')).toBe('paper');
    expect(arxivId('https://huggingface.co/papers/2402.17764')).toBe('2402.17764');
  });

  it('reconnaît la racine d’un repo GitHub, pas une page interne', () => {
    expect(classifyUrl('https://github.com/astral-sh/uv')).toBe('repo');
    expect(classifyUrl('https://github.com/astral-sh/uv/issues/12')).toBeNull();
    expect(classifyUrl('https://github.com/features/copilot')).toBeNull();
    expect(classifyUrl('https://techcrunch.com/2026/12/01/x')).toBeNull();
  });

  it('extrait owner et repo', () => {
    expect(githubRepoFromUrl('https://github.com/astral-sh/uv.git')).toEqual({ owner: 'astral-sh', repo: 'uv' });
    expect(githubRepoFromUrl('https://gitlab.com/a/b')).toBeNull();
  });
});

describe('extractGithubRepoUrls', () => {
  it('trouve les repos cités, sans doublons ni pages réservées', () => {
    const html = `<p>Voir <a href="https://github.com/simonw/llm">llm</a>, aussi https://github.com/simonw/llm/releases
      et <a href="https://github.com/topics/ai">topics</a>, ou https://www.github.com/astral-sh/uv.</p>`;
    expect(extractGithubRepoUrls(html)).toEqual(['https://github.com/simonw/llm', 'https://github.com/astral-sh/uv']);
  });
});
