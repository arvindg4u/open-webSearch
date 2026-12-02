import { parseHTML } from 'linkedom';
import { htmlToMarkdown } from './markdown';
import { fetchJson, fetchWithTimeout, stripHtml } from './http';
import { siteFor, stackexchangeSite } from './resolverRoutes';
import type { ResolverSite } from './resolverRoutes';

/**
 * Per-domain resolvers run before generic HTML extraction.
 *
 * For a handful of hosts the page is a *thread* or a *paper* whose useful
 * content is in another structure than the rendered HTML, and the site offers a
 * clean machine interface for it. Hitting that interface returns the whole
 * thing — every answer sorted accepted-first, the full abstract, the article
 * body — in one request and one parse, instead of a Readability guess. Anything
 * not matched falls through to the normal fetch, so this only ever adds
 * fidelity; a resolver that throws is treated as a miss.
 *
 * Deliberately conservative: only hosts whose public API/format is stable and
 * well documented are handled here. arXiv's Atom API answers 403 from some
 * datacenter IPs, so its metadata is read from the abs page's citation_* meta
 * tags, which are always present; the PDF still needs extraction.
 */
const UA = 'open-websearch-cloudflare/0.1 (+https://github.com/Aas-ee/open-webSearch)';
const MAX_BODY_CHARS = 20000;

export interface ResolvedPage {
    /** Network-final URL after redirects. */
    finalUrl: string;
    /** Markdown body of the resolved content. */
    content: string;
    title: string;
    contentType: string;
    retrievalMethod: 'stackexchange-api' | 'arxiv-abs' | 'wikipedia-api';
    byline?: string;
    siteName?: string;
    lang?: string;
    canonicalUrl?: string;
}

function clampText(value: string, max = MAX_BODY_CHARS): string {
    const trimmed = value.trim();
    if (trimmed.length <= max) {
        return trimmed;
    }
    return `${trimmed.slice(0, max)}\n\n[...truncated ${trimmed.length - max} characters]`;
}

function hostOf(url: URL): string {
    return url.hostname.toLowerCase();
}

function htmlToText(html: string, baseUrl: string): string {
    return htmlToMarkdown(html, baseUrl).trim();
}

// ---------------------------------------------------------------------------
// Stack Exchange: one API call for the question, one for the answers.
// ---------------------------------------------------------------------------
interface SeQuestion {
    title?: string;
    body?: string;
    score?: number;
    answer_count?: number;
    link?: string;
    owner?: { display_name?: string };
    tags?: string[];
}
interface SeAnswer {
    body?: string;
    score?: number;
    is_accepted?: boolean;
    owner?: { display_name?: string };
}

async function resolveStackExchange(parsed: URL, apiBase: string): Promise<ResolvedPage | undefined> {
    const match = /\/questions\/(\d+)/.exec(parsed.pathname);
    if (!match) {
        return undefined;
    }
    const site = stackexchangeSite(hostOf(parsed));
    const questionId = match[1];
    const headers = { Accept: 'application/json', 'User-Agent': UA };
    const base = `${apiBase}/2.3/questions/${questionId}`;

    const question = await fetchJson<{ items?: SeQuestion[] }>(
        `${base}?site=${site}&filter=withbody`,
        { headers },
        12000
    );
    const q = question.items?.[0];
    if (!q) {
        return undefined;
    }

    const answersResponse = await fetchJson<{ items?: SeAnswer[] }>(
        `${base}/answers?site=${site}&filter=withbody&sort=votes&order=desc&pagesize=10`,
        { headers },
        12000
    );
    // Accepted first, then by score: the answer a reader wants leads.
    const answers = [...(answersResponse.items ?? [])].sort((left, right) => {
        if (Boolean(right.is_accepted) !== Boolean(left.is_accepted)) {
            return right.is_accepted ? 1 : -1;
        }
        return (right.score ?? 0) - (left.score ?? 0);
    });

    const parts: string[] = [`# ${stripHtml(q.title ?? '')}`];
    if (q.tags?.length) {
        parts.push(`*Tags: ${q.tags.join(', ')}*`);
    }
    parts.push(htmlToText(q.body ?? '', parsed.toString()));

    let shown = 0;
    for (const answer of answers) {
        if (shown >= 5) {
            break;
        }
        const label = answer.is_accepted ? 'Accepted answer' : 'Answer';
        parts.push(`\n---\n\n### ${label} (score ${answer.score ?? 0}${answer.owner?.display_name ? `, ${answer.owner.display_name}` : ''})\n\n${htmlToText(answer.body ?? '', parsed.toString())}`);
        shown += 1;
    }
    const total = q.answer_count ?? answers.length;
    if (total > shown) {
        parts.push(`\n*Showing ${shown} of ${total} answers (accepted and highest-scored first).*`);
    }

    return {
        finalUrl: q.link || parsed.toString(),
        content: clampText(parts.join('\n\n')),
        title: stripHtml(q.title ?? ''),
        contentType: 'text/markdown',
        retrievalMethod: 'stackexchange-api',
        ...(q.owner?.display_name ? { byline: q.owner.display_name } : {}),
        siteName: 'Stack Exchange'
    };
}

// ---------------------------------------------------------------------------
// arXiv: metadata from the abs page's citation_* meta tags.
// ---------------------------------------------------------------------------
function metaContent(html: string, name: string): string | undefined {
    const pattern = new RegExp(`<meta\\s+name="${name}"\\s+content="([^"]*)"`, 'i');
    const match = pattern.exec(html);
    return match ? stripHtml(match[1]) : undefined;
}

async function resolveArxiv(parsed: URL): Promise<ResolvedPage | undefined> {
    const response = await fetchWithTimeout(parsed.toString(), { headers: { 'User-Agent': UA, Accept: 'text/html' } }, 15000);
    if (!response.ok) {
        return undefined;
    }
    const html = await response.text();
    const title = metaContent(html, 'citation_title');
    const abstract = metaContent(html, 'citation_abstract');
    if (!title || !abstract) {
        return undefined;
    }
    const authors: string[] = [];
    for (const match of html.matchAll(/<meta\s+name="citation_author"\s+content="([^"]*)"/gi)) {
        authors.push(stripHtml(match[1]));
    }
    const published = metaContent(html, 'citation_date');
    const arxivId = metaContent(html, 'citation_arxiv_id') || parsed.pathname.replace('/abs/', '');

    const parts = [`# ${title}`];
    const meta: string[] = [];
    if (authors.length) meta.push(`**Authors:** ${authors.join(', ')}`);
    if (published) meta.push(`**Submitted:** ${published}`);
    if (arxivId) meta.push(`**arXiv:** ${arxivId}`);
    if (meta.length) parts.push(meta.join('  \n'));
    parts.push(abstract);

    return {
        finalUrl: parsed.toString(),
        content: clampText(parts.join('\n\n')),
        title,
        contentType: 'text/markdown',
        retrievalMethod: 'arxiv-abs',
        ...(authors.length ? { byline: authors.join(', ') } : {}),
        siteName: 'arXiv'
    };
}

// ---------------------------------------------------------------------------
// Wikipedia: the MediaWiki Action API returns the article as clean plain text,
// so Readability has nothing to guess at and page chrome never leaks in.
// (The REST mobile-sections endpoint is decommissioned; `prop=extracts` is the
// supported way to get article text.)
// ---------------------------------------------------------------------------
interface WikiExtractResponse {
    query?: {
        pages?: Record<string, { extract?: string; title?: string; missing?: string }>;
    };
}

async function resolveWikipedia(parsed: URL): Promise<ResolvedPage | undefined> {
    const lang = hostOf(parsed).split('.')[0] || 'en';
    const title = decodeURIComponent(parsed.pathname.replace('/wiki/', '')).replace(/_/g, ' ');
    const url = new URL(`https://${lang}.wikipedia.org/w/api.php`);
    url.searchParams.set('action', 'query');
    url.searchParams.set('prop', 'extracts');
    url.searchParams.set('explaintext', '1');
    url.searchParams.set('redirects', '1');
    url.searchParams.set('format', 'json');
    url.searchParams.set('titles', title);

    const data = await fetchJson<WikiExtractResponse>(url.toString(), { headers: { Accept: 'application/json', 'User-Agent': UA } }, 12000);
    const pages = data.query?.pages ?? {};
    const page = Object.values(pages)[0];
    const extract = page?.extract?.trim();
    if (!extract || extract.length < 200) {
        return undefined;
    }

    const resolvedTitle = page?.title || title;
    return {
        finalUrl: parsed.toString(),
        content: clampText(`# ${resolvedTitle}\n\n${extract}`),
        title: resolvedTitle,
        contentType: 'text/markdown',
        retrievalMethod: 'wikipedia-api',
        siteName: 'Wikipedia',
        lang
    };
}

/**
 * Try the resolver for this URL. Returns undefined when the URL is not handled
 * or the resolver produces nothing usable, in which case the caller falls back
 * to the generic fetch.
 */
export async function resolvePageContent(parsed: URL, options: { stackexchangeApiBase?: string } = {}): Promise<ResolvedPage | undefined> {
    const site = siteFor(parsed);
    if (!site) {
        return undefined;
    }
    try {
        // A resolver that cannot reach its API (Stack Exchange answers 403/429
        // to some datacenter ranges) must not fail the fetch: returning
        // undefined lets the caller fall back to the generic HTML path.
        if (site === 'stackexchange') {
            return await resolveStackExchange(parsed, options.stackexchangeApiBase || 'https://api.stackexchange.com');
        }
        if (site === 'arxiv') {
            return await resolveArxiv(parsed);
        }
        return await resolveWikipedia(parsed);
    } catch {
        // Any resolver failure is a miss; the generic fetch still runs.
        return undefined;
    }
}

export function resolverNameFor(parsed: URL): string | undefined {
    return siteFor(parsed);
}

export { siteFor };
