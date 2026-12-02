import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { extractText, getDocumentProxy } from 'unpdf';
import type { Env } from './env';
import { readConfig } from './env';
import { fetchWithTimeout } from './http';
import { htmlToMarkdown } from './markdown';
import { fetchViaJinaReader } from './engines/jina';
import { resolvePageContent, resolverNameFor } from './resolvers';
import { loadDocumentMeta, readDocumentText, saveDocument } from './docStore';
import { documentId } from './docChunk';

const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;
const MAX_DEFAULT_CHARS = 30000;
const MIN_MAX_CHARS = 1000;
const MAX_MAX_CHARS = 200000;
const REQUEST_TIMEOUT_MS = 20000;
const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';
// Some sites reject browser UAs and accept an identifying bot UA (or vice
// versa). Retry once with this when the browser UA is refused.
const BOT_USER_AGENT = 'open-websearch-cloudflare/0.1 (+https://github.com/Aas-ee/open-webSearch)';

export interface FetchPageOptions {
    maxChars?: number;
    startIndex?: number;
    /** Cursor from a previous `nextCursor`: continue reading the cached document. */
    cursor?: string;
    format?: 'text' | 'markdown';
    readability?: boolean;
    jinaFallback?: boolean;
    /** Try the site's /llms.txt index first (default: true for root paths). */
    preferLlmsTxt?: boolean;
    /** Skip the resolvers and the document cache and re-fetch from the network. */
    fresh?: boolean;
}

export interface FetchPageResult {
    url: string;
    finalUrl: string;
    contentType: string;
    title: string;
    retrievalMethod: 'request' | 'jina-reader' | 'llms-txt' | 'stackexchange-api' | 'arxiv-abs' | 'wikipedia-api' | 'cache';
    truncated: boolean;
    content: string;
    /** Pass back as `cursor` to read the next chunk (re-fetches if the cache is cold). */
    nextCursor?: string;
    nextStartIndex?: number;
    totalChars?: number;
    /** True when this chunk came from the document cache, not a fresh fetch. */
    cached?: boolean;
    readabilityApplied?: boolean;
    byline?: string;
    excerpt?: string;
    siteName?: string;
    llmsTxt?: boolean;
    pdf?: boolean;
    lang?: string;
    canonicalUrl?: string;
}

function isBlockedHost(hostname: string): boolean {
    const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) {
        return true;
    }
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
        return true;
    }

    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
        const parts = v4.slice(1).map(Number);
        if (parts.some((part) => part > 255)) {
            return true;
        }
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        return false;
    }

    if (host.includes(':')) {
        if (host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
            return true;
        }
    }

    return false;
}

function assertHttpUrl(url: string): URL {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('URL must use HTTP or HTTPS');
    }
    if (isBlockedHost(parsed.hostname)) {
        throw new Error('URL points to a private or local network target, which is not allowed');
    }
    return parsed;
}

/**
 * Defence-in-depth DNS check through Cloudflare's DNS-over-HTTPS resolver. The
 * Workers runtime exposes no DNS API, so a literal-IP check alone would miss a
 * hostname resolving to a private address. Best-effort: if DoH is unreachable
 * we continue (and the request still goes through the runtime's own resolver).
 */
async function assertResolvesPublic(hostname: string): Promise<void> {
    if (!hostname || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) {
        return;
    }
    try {
        const response = await fetchWithTimeout(
            `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
            { headers: { accept: 'application/dns-json' } },
            4000
        );
        if (!response.ok) {
            return;
        }
        const data = (await response.json()) as { Answer?: Array<{ data?: string }> };
        for (const answer of data.Answer ?? []) {
            if (answer.data && isBlockedHost(answer.data)) {
                throw new Error('URL resolves to a private or local network target, which is not allowed');
            }
        }
    } catch (error) {
        if (error instanceof Error && error.message.includes('private or local')) {
            throw error;
        }
        // DNS check unavailable: proceed with the runtime resolver.
    }
}

async function fetchWithSafeRedirects(
    url: string,
    init: RequestInit,
    timeoutMs: number
): Promise<{ response: Response; finalUrl: string }> {
    let current = url;
    for (let hop = 0; hop <= 5; hop++) {
        const parsed = assertHttpUrl(current);
        await assertResolvesPublic(parsed.hostname);
        const response = await fetchWithTimeout(current, { ...init, redirect: 'manual' }, timeoutMs);

        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            if (!location) {
                return { response, finalUrl: current };
            }
            current = new URL(location, current).toString();
            continue;
        }
        return { response, finalUrl: current };
    }
    throw new Error('Too many redirects (max 5)');
}

function pickMainHtml(document: ReturnType<typeof parseHTML>['document']): string {
    const selectors = [
        'article',
        'main',
        '[role="main"]',
        '.markdown-body',
        '.article-content',
        '.post-content',
        '.entry-content',
        '.content'
    ];
    for (const selector of selectors) {
        const element = document.querySelector(selector);
        if (element && (element.textContent || '').trim().length >= 120) {
            return element.innerHTML;
        }
    }
    return document.body?.innerHTML || '';
}

function clampMaxChars(value: number | undefined): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return MAX_DEFAULT_CHARS;
    }
    return Math.max(MIN_MAX_CHARS, Math.min(MAX_MAX_CHARS, Math.trunc(value)));
}

async function extractPdfText(bytes: Uint8Array): Promise<string> {
    const pdf = await getDocumentProxy(bytes);
    const { text } = await extractText(pdf, { mergePages: true });
    return Array.isArray(text) ? text.join('\n\n') : text;
}

/**
 * Fetch a site's /llms.txt index. It is an emerging, agent-oriented Markdown
 * map of a site (https://llmstxt.org), and is much cheaper than crawling.
 */
async function tryLlmsTxt(origin: string): Promise<{ content: string; title?: string } | undefined> {
    try {
        const response = await fetchWithTimeout(
            `${origin}/llms.txt`,
            { headers: { 'User-Agent': USER_AGENT, Accept: 'text/markdown,text/plain' } },
            8000
        );
        if (!response.ok) {
            return undefined;
        }
        const body = await response.text();
        if (!body.trim()) {
            return undefined;
        }
        const title = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
        return { content: body.trim(), ...(title ? { title } : {}) };
    } catch {
        return undefined;
    }
}

/**
 * Fetch a public URL and return LLM-friendly content. HTML is reduced with
 * Mozilla Readability (when it yields an article) and converted to Markdown;
 * PDFs are extracted with unpdf; `startIndex` + `maxChars` page through long
 * content.
 */
/**
 * Cursors are `<docId>:<offset>` so a chunk request is stateless on the client:
 * the doc id names the cached extraction and the offset names the window. A
 * cursor whose document has aged out of the cache falls back to a fresh fetch that
 * re-extracts and seeks to the same offset, so a cursor never dead-ends.
 */
function parseCursor(cursor: string): { id: string; offset: number } | undefined {
    const match = /^([0-9a-f]{64}):(\d+)$/.exec(cursor);
    if (!match) {
        return undefined;
    }
    return { id: match[1], offset: Number(match[2]) };
}

function buildChunk(text: string, startIndex: number, maxChars: number): {
    content: string;
    truncated: boolean;
    endIndex: number;
    totalChars: number;
} {
    const totalChars = text.length;
    const start = Math.max(0, Math.min(startIndex, totalChars));
    const endIndex = Math.min(start + maxChars, totalChars);
    const truncated = endIndex < totalChars;
    const chunk = text.slice(start, endIndex);
    const content = truncated
        ? `${chunk}\n\n[...truncated ${totalChars - endIndex} characters; continue with cursor "${truncated ? '' : ''}" via nextCursor]`
        : chunk;
    return { content, truncated, endIndex, totalChars };
}

/** Extract the text of a page, trying a per-domain resolver first. */
async function extractDocument(url: string, env: Env, options: FetchPageOptions): Promise<{
    finalUrl: string;
    contentType: string;
    title: string;
    retrievalMethod: FetchPageResult['retrievalMethod'];
    extracted: string;
    readabilityApplied?: boolean;
    byline?: string;
    excerpt?: string;
    siteName?: string;
    llmsTxt?: boolean;
    pdf?: boolean;
    lang?: string;
    canonicalUrl?: string;
    variant: string;
}> {
    const config = readConfig(env);
    const parsed = assertHttpUrl(url);
    const format = options.format ?? 'markdown';

    // 1) Per-domain resolver (threads, papers, wiki bodies) — one clean request.
    if (!options.fresh) {
        const resolved = await resolvePageContent(parsed, { stackexchangeApiBase: config.stackexchangeApiBase });
        if (resolved && resolved.content.trim()) {
            return {
                finalUrl: resolved.finalUrl,
                contentType: resolved.contentType,
                title: resolved.title,
                retrievalMethod: resolved.retrievalMethod,
                extracted: resolved.content,
                byline: resolved.byline,
                siteName: resolved.siteName,
                lang: resolved.lang,
                canonicalUrl: resolved.canonicalUrl,
                variant: `${resolverNameFor(parsed) ?? 'resolver'}|${format}`
            };
        }
    }

    const requestInit = (userAgent: string): RequestInit => ({
        method: 'GET',
        headers: {
            'User-Agent': userAgent,
            Accept: 'text/markdown,text/plain,text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9'
        }
    });

    let { response, finalUrl } = await fetchWithSafeRedirects(
        parsed.toString(),
        requestInit(USER_AGENT),
        REQUEST_TIMEOUT_MS
    );

    if (response.status === 403 || response.status === 406) {
        const retry = await fetchWithSafeRedirects(parsed.toString(), requestInit(BOT_USER_AGENT), REQUEST_TIMEOUT_MS);
        if (retry.response.ok) {
            response = retry.response;
            finalUrl = retry.finalUrl;
        }
    }

    if (!response.ok) {
        throw new Error(`Request failed with status ${response.status}`);
    }

    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
        throw new Error(`Response body too large (${contentLength} bytes); max is ${MAX_DOWNLOAD_BYTES}`);
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const isPdf = contentType.includes('application/pdf') || /\.pdf$/i.test(parsed.pathname);

    let title = '';
    let byline: string | undefined;
    let excerpt: string | undefined;
    let siteName: string | undefined;
    let lang: string | undefined;
    let canonicalUrl: string | undefined;
    let readabilityApplied = false;
    let extracted = '';
    let llmsTxt = false;
    let pdf = false;

    if (isPdf) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
            throw new Error(`Response body too large (${bytes.byteLength} bytes); max is ${MAX_DOWNLOAD_BYTES}`);
        }
        extracted = (await extractPdfText(bytes)).trim();
        pdf = true;
    } else {
        const raw = await response.text();
        if (raw.length > MAX_DOWNLOAD_BYTES) {
            throw new Error(`Response body too large (${raw.length} chars); max is ${MAX_DOWNLOAD_BYTES}`);
        }

        const isHtml = contentType.includes('text/html') || /<!doctype html|<html[\s>]|<body[\s>]/i.test(raw.slice(0, 512));

        const preferLlms = options.preferLlmsTxt ?? (parsed.pathname === '/' || parsed.pathname === '');
        if (isHtml && preferLlms) {
            const llms = await tryLlmsTxt(parsed.origin);
            if (llms) {
                extracted = llms.content;
                title = llms.title || '';
                llmsTxt = true;
            }
        }

        if (!extracted) {
            if (isHtml) {
                const { document } = parseHTML(raw);
                title = (document.querySelector('title')?.textContent || '').trim();
                lang = document.querySelector('html')?.getAttribute('lang') || undefined;
                canonicalUrl = document.querySelector('link[rel="canonical"]')?.getAttribute('href') || undefined;

                const fallbackHtml = pickMainHtml(document);

                let sourceHtml = '';
                if (options.readability !== false) {
                    try {
                        const article = new Readability(document as unknown as Document).parse();
                        if (article?.content) {
                            readabilityApplied = true;
                            sourceHtml = article.content;
                            title = (article.title || title).trim();
                            byline = article.byline?.trim() || undefined;
                            excerpt = article.excerpt?.trim() || undefined;
                            siteName = article.siteName?.trim() || undefined;
                        }
                    } catch {
                        // Fall through to the container/body extractor.
                    }
                }

                if (!sourceHtml) {
                    sourceHtml = fallbackHtml;
                }

                extracted = format === 'markdown'
                    ? htmlToMarkdown(sourceHtml, finalUrl)
                    : htmlToMarkdown(sourceHtml, finalUrl).replace(/[#*_>`]/g, '');
            } else {
                extracted = raw.trim();
            }
        }
    }

    const useJina = options.jinaFallback ?? config.jinaEnabled;
    if (useJina && !extracted.trim()) {
        const jina = await fetchViaJinaReader(parsed.toString(), {
            apiKey: config.jinaApiKey,
            baseUrl: config.jinaBaseUrl,
            timeoutMs: REQUEST_TIMEOUT_MS
        });
        return {
            finalUrl,
            contentType,
            title: title || jina.title || '',
            retrievalMethod: 'jina-reader',
            extracted: jina.content,
            variant: `jina|${format}`
        };
    }

    if (!extracted.trim()) {
        throw new Error('No readable content was extracted from this URL');
    }

    return {
        finalUrl,
        contentType: contentType || 'unknown',
        title,
        retrievalMethod: llmsTxt ? 'llms-txt' : 'request',
        extracted,
        readabilityApplied,
        byline,
        excerpt,
        siteName,
        llmsTxt,
        pdf,
        lang,
        canonicalUrl,
        variant: `${llmsTxt ? 'llms' : isPdf ? 'pdf' : 'readability'}|${format}|${options.readability === false ? 'nor' : 'r'}`
    };
}

function toResult(
    doc: Awaited<ReturnType<typeof extractDocument>>,
    startIndex: number,
    maxChars: number,
    id: string,
    cached: boolean
): FetchPageResult {
    const chunk = buildChunk(doc.extracted, startIndex, maxChars);
    const nextCursor = chunk.truncated ? `${id}:${chunk.endIndex}` : undefined;
    const content = chunk.truncated
        ? `${doc.extracted.slice(startIndex, chunk.endIndex)}\n\n[...truncated ${chunk.totalChars - chunk.endIndex} characters; continue with nextCursor]`
        : doc.extracted.slice(startIndex, chunk.endIndex);

    return {
        url: doc.finalUrl,
        finalUrl: doc.finalUrl,
        contentType: doc.contentType,
        title: doc.title,
        retrievalMethod: cached ? 'cache' : doc.retrievalMethod,
        truncated: chunk.truncated,
        content,
        ...(nextCursor ? { nextCursor } : {}),
        ...(chunk.truncated ? { nextStartIndex: chunk.endIndex } : {}),
        ...(chunk.truncated ? { totalChars: chunk.totalChars } : {}),
        ...(doc.readabilityApplied !== undefined ? { readabilityApplied: doc.readabilityApplied } : {}),
        ...(doc.byline ? { byline: doc.byline } : {}),
        ...(doc.excerpt ? { excerpt: doc.excerpt } : {}),
        ...(doc.siteName ? { siteName: doc.siteName } : {}),
        ...(doc.llmsTxt ? { llmsTxt: true } : {}),
        ...(doc.pdf ? { pdf: true } : {}),
        ...(doc.lang ? { lang: doc.lang } : {}),
        ...(doc.canonicalUrl ? { canonicalUrl: doc.canonicalUrl } : {}),
        ...(cached ? { cached: true } : {})
    };
}

/**
 * Fetch a public URL and return LLM-friendly content.
 *
 * Order: per-domain resolver → HTTP fetch → Readability/Turndown or PDF → Jina.
 * The extracted text is kept in the cache so `nextCursor` continues from it instead
 * of re-fetching and re-extracting the page.
 */
export async function fetchPage(
    url: string,
    env: Env,
    options: FetchPageOptions = {}
): Promise<FetchPageResult> {
    const config = readConfig(env);
    const parsed = assertHttpUrl(url);
    const maxChars = clampMaxChars(options.maxChars);

    // 1) Continue a previous chunk from the cache when possible.
    let cursor: { id: string; offset: number } | undefined = options.cursor ? parseCursor(options.cursor) : undefined;
    // Where to resume if the cache cannot serve this window (captured before the
    // block may clear `cursor`).
    const cursorStart = cursor?.offset;
    if (cursor) {
        const meta = await loadDocumentMeta(cursor.id);
        if (meta && cursor.offset < meta.totalChars) {
            const text = await readDocumentText(cursor.id, meta, cursor.offset, maxChars + 1);
            // The metadata is visible but its chunks are not: the Cache API is
            // per-colo, so an entry written in one colo is invisible in another.
            // Treat an empty window as a miss and fall through to a real fetch
            // rather than returning nothing.
            if (text.length === 0) {
                cursor = undefined;
            } else {
                const totalChars = meta.totalChars;
                const endIndex = Math.min(cursor.offset + maxChars, totalChars);
                const truncated = endIndex < totalChars;
                const body = text.slice(0, endIndex - cursor.offset);
                return {
                    url: meta.url,
                    finalUrl: meta.finalUrl,
                    contentType: meta.contentType,
                    title: meta.title,
                    retrievalMethod: 'cache',
                    truncated,
                    content: truncated
                        ? `${body}\n\n[...truncated ${totalChars - endIndex} characters; continue with nextCursor]`
                        : body,
                    ...(truncated ? { nextCursor: `${cursor.id}:${endIndex}` } : {}),
                    ...(truncated ? { nextStartIndex: endIndex, totalChars } : {}),
                    ...(meta.readabilityApplied !== undefined ? { readabilityApplied: meta.readabilityApplied } : {}),
                    ...(meta.byline ? { byline: meta.byline } : {}),
                    ...(meta.excerpt ? { excerpt: meta.excerpt } : {}),
                    ...(meta.siteName ? { siteName: meta.siteName } : {}),
                    ...(meta.llmsTxt ? { llmsTxt: true } : {}),
                    ...(meta.pdf ? { pdf: true } : {}),
                    ...(meta.lang ? { lang: meta.lang } : {}),
                    ...(meta.canonicalUrl ? { canonicalUrl: meta.canonicalUrl } : {}),
                    cached: true
                };
            }
        } else {
            // Metadata is gone too (TTL or another colo): re-extract and seek, so a
            // cursor never dead-ends even when the cache is cold.
            cursor = undefined;
        }
    }

    // 2) Extract (resolver first, then generic fetch).
    const doc = await extractDocument(parsed.toString(), env, options);
    const requestedStart = typeof options.startIndex === 'number' && options.startIndex > 0 ? options.startIndex : 0;
    const startIndex = cursorStart ?? requestedStart;

    // 3) Persist the full extraction so the next chunk is a cache hit.
    const id = await documentId(parsed.toString(), doc.variant);
    if (!options.fresh) {
        try {
            await saveDocument(id, doc.extracted, {
                url: parsed.toString(),
                finalUrl: doc.finalUrl,
                contentType: doc.contentType,
                title: doc.title,
                retrievalMethod: doc.retrievalMethod,
                readabilityApplied: doc.readabilityApplied,
                byline: doc.byline,
                excerpt: doc.excerpt,
                siteName: doc.siteName,
                llmsTxt: doc.llmsTxt,
                pdf: doc.pdf,
                lang: doc.lang,
                canonicalUrl: doc.canonicalUrl
            }, config.documentCacheTtlSeconds);
        } catch {
            // Caching is best-effort; the response is still correct without it.
        }
    }

    return toResult(doc, startIndex, maxChars, id, false);
}
