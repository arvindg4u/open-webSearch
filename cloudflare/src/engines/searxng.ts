import type { SearchResult } from '../env';
import { fetchJson, stripHtml } from '../http';
import { publishedAtOf } from '../dates';

const USER_AGENT = 'open-websearch-cloudflare/0.1 (+https://github.com/Aas-ee/open-webSearch)';

interface SearxngResult {
    url?: string;
    title?: string;
    content?: string;
    engine?: string;
    engines?: string[];
    /** Absolute publication time (ISO-8601) when the engine supplies one. */
    publishedDate?: string | null;
    /** Human/relative date, e.g. "18 hours ago"; the only date most engines give. */
    pubdate?: string | null;
}

interface SearxngResponse {
    results?: SearxngResult[];
    answers?: Array<string | { answer?: string }>;
    suggestions?: string[];
    infoboxes?: Array<{ infobox?: string; content?: string }>;
    unresponsive_engines?: Array<[string, string]>;
}

function readExtras(response: SearxngResponse): SearxngExtras {
    const answers = (response.answers ?? [])
        .map((entry) => (typeof entry === 'string' ? entry : entry?.answer ?? ''))
        .filter((value): value is string => Boolean(value && value.trim()));
    const suggestions = (response.suggestions ?? []).filter((value): value is string => Boolean(value && value.trim()));
    const infoboxes = (response.infoboxes ?? []).filter((value) => Boolean(value && (value.infobox || value.content)));
    const unresponsiveEngines = (response.unresponsive_engines ?? [])
        .filter((entry) => Array.isArray(entry) && entry.length >= 2)
        .map(([engine, reason]) => ({ engine: String(engine), reason: String(reason) }));
    return { answers, suggestions, infoboxes, unresponsiveEngines };
}

export interface SearxngSearchOptions {
    baseUrl: string;
    categories?: string;
    language?: string;
    timeRange?: 'day' | 'week' | 'month' | 'year';
    /** 0 = none, 1 = moderate, 2 = strict. Omitted leaves the instance default. */
    safesearch?: 0 | 1 | 2;
    timeoutMs?: number;
    /** Bearer token sent to the instance (e.g. when it is behind an auth proxy). */
    apiKey?: string;
}

/** The non-result parts of a SearXNG envelope that a plain result list discards. */
export interface SearxngExtras {
    /** Instant answers (currency, averages, hashes, time): ready-to-use facts. */
    answers: string[];
    /** Query refinement suggestions. */
    suggestions: string[];
    /** Knowledge-panel style infoboxes. */
    infoboxes: Array<{ infobox?: string; content?: string }>;
    /** Engines that failed for this query, e.g. { engine: 'google cse', reason: 'Suspended' }. */
    unresponsiveEngines: Array<{ engine: string; reason: string }>;
}

export interface SearxngDetailed {
    results: SearchResult[];
    extras: SearxngExtras;
}

const EMPTY_EXTRAS: SearxngExtras = { answers: [], suggestions: [], infoboxes: [], unresponsiveEngines: [] };

function buildSearchUrl(baseUrl: string, query: string, page: number, options: SearxngSearchOptions): string {
    const url = new URL(`${baseUrl.replace(/\/+$/, '')}/search`);
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    url.searchParams.set('pageno', String(page));
    if (options.categories) {
        url.searchParams.set('categories', options.categories);
    }
    if (options.language) {
        url.searchParams.set('language', options.language);
    }
    if (options.timeRange) {
        url.searchParams.set('time_range', options.timeRange);
    }
    if (typeof options.safesearch === 'number') {
        url.searchParams.set('safesearch', String(options.safesearch));
    }
    return url.toString();
}

/** Query a SearXNG instance's JSON API. See https://docs.searxng.org/dev/search_api.html */
async function searchSearxngOnce(
    query: string,
    limit: number,
    options: SearxngSearchOptions
): Promise<SearxngDetailed> {
    if (!options.baseUrl) {
        throw new Error('SearXNG is not configured (set SEARXNG_URL)');
    }

    const results: SearchResult[] = [];
    const seen = new Set<string>();
    // Extras (answers/suggestions/infoboxes/health) usually come on page 1, but
    // answers can be present with zero results, so capture them before any
    // early exit on an empty page.
    const extras: SearxngExtras = { answers: [], suggestions: [], infoboxes: [], unresponsiveEngines: [] };

    for (let page = 1; results.length < limit && page <= 10; page++) {
        const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': USER_AGENT };
        if (options.apiKey) {
            headers.Authorization = `Bearer ${options.apiKey}`;
        }

        const response = await fetchJson<SearxngResponse>(
            buildSearchUrl(options.baseUrl, query, page, options),
            { headers },
            options.timeoutMs
        );

        if (page === 1) {
            const pageExtras = readExtras(response);
            extras.answers = pageExtras.answers;
            extras.suggestions = pageExtras.suggestions;
            extras.infoboxes = pageExtras.infoboxes;
            extras.unresponsiveEngines = pageExtras.unresponsiveEngines;
        }

        const pageResults = response.results ?? [];
        if (pageResults.length === 0) {
            break;
        }

        for (const item of pageResults) {
            if (results.length >= limit) {
                break;
            }
            const url = item.url?.trim();
            const title = item.title?.trim();
            if (!url || !title || seen.has(url)) {
                continue;
            }
            seen.add(url);
            const contributing = item.engines?.length ? item.engines : item.engine ? [item.engine] : [];
            const publishedAt = publishedAtOf(item.publishedDate, item.pubdate);
            results.push({
                title,
                url,
                description: stripHtml(item.content || ''),
                source: contributing.join(', '),
                engine: 'searxng',
                ...(publishedAt ? { publishedAt } : {}),
                ...(contributing.length > 1 ? { engines: [...contributing] } : {})
            });
        }
    }

    return { results: results.slice(0, limit), extras };
}

/**
 * Query SearXNG, retrying with a shortened query when a very long query returns
 * nothing (Google yields no results for over-specific strings). A zero-result
 * page is not an engine failure, so it does not trip the circuit breaker.
 * Returns the results plus the answers/suggestions/infoboxes/health that a
 * plain result list would discard.
 */
export async function searchSearxngDetailed(
    query: string,
    limit: number,
    options: SearxngSearchOptions
): Promise<SearxngDetailed> {
    const words = query.trim().split(/\s+/);
    const attempts = [query];
    if (words.length > 8) attempts.push(words.slice(0, 8).join(' '));
    if (words.length > 5) attempts.push(words.slice(0, 5).join(' '));

    let last: SearxngDetailed = { results: [], extras: { ...EMPTY_EXTRAS } };
    for (const attempt of attempts) {
        const attemptResult = await searchSearxngOnce(attempt, limit, options);
        last = attemptResult;
        // Keep extras from any attempt (an answer can exist even with no links).
        if (attemptResult.results.length > 0 || attemptResult.extras.answers.length > 0) {
            return attemptResult;
        }
    }
    return last;
}

/** Result-only wrapper kept for callers that do not need the envelope extras. */
export async function searchSearxng(
    query: string,
    limit: number,
    options: SearxngSearchOptions
): Promise<SearchResult[]> {
    return (await searchSearxngDetailed(query, limit, options)).results;
}