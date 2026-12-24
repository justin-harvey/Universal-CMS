// Content checks, shared by materialize.mjs (before the build) and
// content-report.mjs (after it). An editor's slip must never stop the site from
// publishing: whatever would break the build is taken out of the page, and every
// slip becomes a plain-language note for Studio.

import { marked } from 'marked';
import { isSafeUrl } from '../../src/lib/remark-safe.mjs';

const isWebUrl = (href) => {
  try { return ['http:', 'https:'].includes(new URL(href).protocol); } catch { return false; }
};

function tokensOf(body, type) {
  const found = [];
  marked.walkTokens(marked.lexer(body || ''), (t) => { if (t.type === type) found.push(t); });
  return found;
}

/**
 * Make one row safe to build.
 * @param {{title: string, body: string, needsBody?: boolean}} item
 * @param {(path: string) => boolean} fileExists  is this site path in public/?
 * @returns {{body: string, skip: boolean, problems: string[]}}
 */
export function prepareItem({ title, body, needsBody = false }, fileExists) {
  const problems = [];
  if (!String(title || '').trim()) {
    return { body: '', skip: true, problems: ['It has no title, so it was left off the website.'] };
  }
  let out = body || '';
  for (const img of tokensOf(out, 'image')) {
    const ok = isWebUrl(img.href) || (img.href.startsWith('/') && fileExists(img.href.split(/[?#]/)[0]));
    if (ok) continue;
    // Astro resolves these as source files and fails the whole build if they are missing.
    out = out.split(img.raw).join(img.text || '');
    problems.push(`The image “${img.href}” could not be found, so it was left out.`);
  }
  // Removed in the page itself by src/lib/remark-safe.mjs; here it is only reported.
  if (tokensOf(out, 'html').some((t) => /<[a-z!/]/i.test(t.raw))) problems.push('It contains HTML code, which was left out.');
  if (needsBody && !out.trim()) problems.push('It has a question but no answer.');
  return { body: out, skip: false, problems };
}

/**
 * Check one item's links against the finished site.
 * @param {string} body
 * @param {{page: (path: string) => string | null, documents: Set<string>}} site
 *        page() returns the HTML at a path, "" for a non-HTML file, null if absent.
 */
export function linkProblems(body, site) {
  const problems = [];
  for (const { href } of tokensOf(body, 'link')) {
    if (!isSafeUrl(href)) { problems.push(`The link “${href}” is not allowed, so it was switched off.`); continue; }
    if (/^(mailto|tel):/i.test(href) || isWebUrl(href)) continue;
    if (href.startsWith('#') && href.length > 1) continue;
    if (!href.startsWith('/') || href.startsWith('//')) {
      problems.push(/^www\./i.test(href)
        ? `The link “${href}” needs https:// in front of it.`
        : `The link “${href}” is not a complete address.`);
      continue;
    }
    const [path, hash] = href.split('#');
    const clean = path.split('?')[0].replace(/\/+$/, '') || '/';
    const doc = clean.match(/^\/documents\/file\/(.+)$/);
    const html = doc ? (site.documents.has(doc[1]) ? '' : null) : site.page(clean);
    if (html === null) problems.push(`The link “${href}” leads to a page that does not exist.`);
    else if (hash && html && !html.includes(`id="${hash}"`)) {
      problems.push(`The link “${href}” points to a section that does not exist.`);
    }
  }
  return problems;
}
