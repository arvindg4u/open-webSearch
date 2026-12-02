import type { Env, SearchResult, SupportedEngine, Topic } from './env';
import { readConfig, SUPPORTED_ENGINES } from './env';
import { KvTtlCache, buildCacheKey } from './cache';
import { fuseRanked } from './rank';
import type { RankedResult } from './rerank';
import { rankAndDiversify, registrableDomain } from './rerank';
import type { ResolvedTopic } from './intent';
import { detectTopic, enginesForTopic, searxngCategoryForTopic, wikipediaLangFor } from './intent';
import { CircuitBreaker } from './circuit';
import { searchDuckDuckGo } from './engines/duckduckgo';
import { searchBing } from './engines/bing';
import { searchSearxngDetailed } from './engines/searxng';
import type { SearxngExtras } from './engines/searxng';
import { searchWikipedia } from './engines/wikipedia';
import { searchGitHub } from './engines/github';
import { searchStackExchange } from './engines/stackexchange';
import { searchHackerNews } from './engines/hackernews';
import { searchArxiv } from './engines/arxiv';

export interface SearchInput {
    query: string;
    engines?: string[];
    topic?: Topic;
    limit?: number;
    /** Cap results per registrable domain (default 2). */
    maxPerDomain?: number;
    /** 'day' | 'week' | 'month' | 'year'; omitted leaves SearXNG's default (any time). */
    timeRange?: 'day' | 'week' | 'month' | 'year';
    /** Language code ('en', 'hi', ...) or 'all'; omitted uses the instance default. */
    language?: string;
    /** 0 none, 1 moderate, 2 strict; omitted uses the instance default. */
    safesearch?: 0 | 1 | 2;
}

export interface RankedSearchResult {
    /** 1-indexed position in this result list, stable for citation. */
    position: number;
    title: string;
    url: string;
    description: string;
    source: string;
    engine: string;
    engines: string[];
    score: number;
    relevance: number;
    coverage: number;
    authority: number;
    publishedAt?: string;
}

export interface EngineStat {
    engine: string;
    ok: boolean;
    resultCount: number;
    durationMs: number;
    error?: string;
    skipped?: boolean;
}

export interface SearchQuality {
    topRelevance: number;
    topCoverage: number;
    distinctDomains: number;
    enginesWithResults: number;
    degraded: boolean;
    hint?: string;
}

export interface SearchOutput {
    query: string;
    topic: ResolvedTopic;
    engines: string[];
    totalResults: number;
    results: RankedSearchResult[];
    engineStats: EngineStat[];
    quality: SearchQuality;
    /** Instant answers SearXNG computed (currency, averages, hashes, time). */
    answers?: string[];
    /** Query-refinement suggestions from the upstream engines. */
    suggestions?: string[];
    /** Model-facing notes about degradation (e.g. an engine was rate-limited). */
    notices?: string[];
    cached?: boolean;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function distributeLimit(total: number, count: number): number[] {
    const base = Math.floor(total / count);
    const remainder = total % count;
    return Array.from({ length: count }, (_, index) => base + (index < remainder ? 1 : 0));
}

function isSupportedEngine(value: string): value is SupportedEngine {
    return (SUPPORTED_ENGINES as readonly string[]).includes(value);
}

function resolveTargets(env: Env, input: SearchInput): { engines: SupportedEngine[]; topic: ResolvedTopic } {
    const config = readConfig(env);

    if (input.engines && input.engines.length > 0) {
        const requested = input.engines
            .map((engine) => engine.trim().toLowerCase())
            .filter(isSupportedEngine)
            .filter((engine) => config.allowedEngines.includes(engine));
        if (requested.length > 0) {
            return { engines: requested, topic: 'general' };
        }
        return { engines: [config.defaultEngine], topic: 'general' };
    }

    const topic: ResolvedTopic = input.topic && input.topic !== 'auto'
        ? input.topic
        : detectTopic(input.query);
    return { engines: enginesForTopic(topic, config.allowedEngines), topic };
}

async function withRetry<T>(operation: () => Promise<T>, attempts = 2): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            return await operation();
        } catch (error) {
            lastError = error;
            if (attempt < attempts - 1) {
                await sleep(150 + Math.random() * 250);
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

interface EngineRun {
    results: SearchResult[];
    extras?: SearxngExtras;
}

async function runEngine(engine: SupportedEngine, query: string, limit: number, env: Env, options: {
    searxngCategories?: string;
    timeRange?: 'day' | 'week' | 'month' | 'year';
    language?: string;
    safesearch?: 0 | 1 | 2;
}): Promise<EngineRun> {
    switch (engine) {
        case 'duckduckgo':
            return { results: await searchDuckDuckGo(query, limit) };
        case 'bing':
            return { results: await searchBing(query, limit) };
        case 'wikipedia':
            return { results: await searchWikipedia(query, limit, { lang: wikipediaLangFor(query, readConfig(env).wikipediaLang) }) };
        case 'searxng': {
            const detailed = await searchSearxngDetailed(query, limit, {
                baseUrl: readConfig(env).searxngUrl || '',
                apiKey: readConfig(env).searxngApiKey,
                categories: options.searxngCategories,
                timeRange: options.timeRange,
                language: options.language,
                safesearch: options.safesearch
            });
            return { results: detailed.results, extras: detailed.extras };
        }
        case 'github':
            return { results: await searchGitHub(query, limit) };
        case 'stackexchange':
            return { results: await searchStackExchange(query, limit) };
        case 'hackernews':
            return { results: await searchHackerNews(query, limit) };
        case 'arxiv':
            return { results: await searchArxiv(query, limit) };
        default:
            return { results: [] };
    }
}

function toRankedOutput(results: RankedResult[]): RankedSearchResult[] {
    // A stable 1-indexed position lets an agent cite "result 3" unambiguously
    // (Firecrawl stamps this for the same reason). Nothing reorders after this.
    return results.map((result, index) => ({
        position: index + 1,
        title: result.title,
        url: result.url,
        description: result.description,
        source: result.source,
        engine: result.engine,
        engines: result.engines,
        score: Number(result.score.toFixed(4)),
        relevance: Number(result.relevance.toFixed(3)),
        coverage: Number(result.coverage.toFixed(2)),
        authority: Number(result.authority.toFixed(2)),
        ...(result.publishedAt ? { publishedAt: result.publishedAt } : {})
    }));
}

/**
 * Fan out to the topic-appropriate engines in parallel, fuse with RRF, then
 * rerank by lexical relevance + authority + freshness and diversify by domain.
 * Engines with an open circuit are skipped, and results are KV-cached.
 */
export async function runSearch(env: Env, input: SearchInput): Promise<SearchOutput> {
    const config = readConfig(env);
    const query = input.query.trim();
    if (!query) {
        throw new Error('Query string cannot be empty');
    }

    const limit = Math.max(1, Math.min(50, input.limit ?? 10));
    const maxPerDomain = Math.max(1, Math.min(10, input.maxPerDomain ?? 2));
    const { engines, topic } = resolveTargets(env, input);

    const cache = new KvTtlCache<SearchOutput>(env.CACHE);
    const cacheKey = buildCacheKey({ q: query, engines: engines.join(','), limit, maxPerDomain, tr: input.timeRange ?? '', lang: input.language ?? '', safe: input.safesearch ?? '' });
    if (config.searchCacheTtlSeconds > 0) {
        const cached = await cache.get(cacheKey);
        if (cached) {
            return { ...cached, cached: true };
        }
    }

    // Over-fetch so reranking and diversity have room to choose. The scrapers
    // (Bing RSS) return a short first page, so a modest slice covers them.
    // SearXNG is a meta-aggregator that returns 20+ results per page; an equal
    // slice starves it (a limit=8 search fetched only 4, then coverage filtering
    // left ~1 result while SearXNG alone held 20), so give it the full candidate
    // depth and split the rest among the other engines.
    const candidateLimit = Math.min(50, Math.max(limit * 2, limit + 5));
    const searxngLimit = Math.min(50, Math.max(limit * 3, 20));
    const nonSearxng = engines.filter((engine) => engine !== 'searxng');
    const otherLimits = distributeLimit(candidateLimit, Math.max(1, nonSearxng.length));
    let otherIndex = 0;
    const limits = engines.map((engine) => (engine === 'searxng' ? searxngLimit : otherLimits[otherIndex++]));
    const searxngCategories = searxngCategoryForTopic(topic);
    const breaker = new CircuitBreaker(env.CACHE, 3, 60);

    const outcomes = await Promise.all(
        engines.map(async (engine, index): Promise<EngineStat & { results: SearchResult[]; extras?: SearxngExtras }> => {
            const startedAt = Date.now();

            if (await breaker.isOpen(engine)) {
                return {
                    engine,
                    ok: false,
                    skipped: true,
                    resultCount: 0,
                    durationMs: Date.now() - startedAt,
                    error: 'circuit open: engine temporarily skipped after repeated failures',
                    results: []
                };
            }

            try {
                const run = await withRetry(() => runEngine(engine, query, limits[index], env, {
                    searxngCategories,
                    timeRange: input.timeRange,
                    language: input.language,
                    safesearch: input.safesearch
                }));
                await breaker.recordSuccess(engine);
                return { engine, ok: true, resultCount: run.results.length, durationMs: Date.now() - startedAt, results: run.results, extras: run.extras };
            } catch (error) {
                await breaker.recordFailure(engine);
                return {
                    engine,
                    ok: false,
                    resultCount: 0,
                    durationMs: Date.now() - startedAt,
                    error: error instanceof Error ? error.message : String(error),
                    results: []
                };
            }
        })
    );

    const lists = outcomes
        .filter((outcome) => outcome.ok)
        .map((outcome) => ({ engine: outcome.engine, results: outcome.results }));
    // Weight SearXNG above the raw scrapers so its aggregated results dominate.
    const fused = fuseRanked(lists, { limit: candidateLimit, weights: { searxng: 3 } });
    const ranked = rankAndDiversify(query, fused, limit, maxPerDomain);

    const enginesWithResults = outcomes.filter((outcome) => outcome.ok && outcome.resultCount > 0).length;
    const distinctDomains = new Set(
        ranked.map((result) => {
            try {
                return registrableDomain(new URL(result.url).hostname);
            } catch {
                return result.url;
            }
        })
    ).size;
    const topRelevance = ranked[0]?.relevance ?? 0;
    const topCoverage = ranked[0]?.coverage ?? 0;
    // Require at least half the query terms to appear near the top; one
    // incidental term match (e.g. "set" in "set CORS") is not a real hit.
    const degraded = ranked.length === 0 || topCoverage < 0.5 || topRelevance < 0.2;

    // Collect SearXNG's non-result envelope parts (answers/suggestions) and any
    // engine that reported unhealthy, so the caller sees capability we would
    // otherwise discard.
    const answers = new Set<string>();
    const suggestions = new Set<string>();
    const unresponsive = new Map<string, string>();
    for (const outcome of outcomes) {
        const extras = outcome.extras;
        if (!extras) {
            continue;
        }
        for (const answer of extras.answers) answers.add(answer);
        for (const suggestion of extras.suggestions) suggestions.add(suggestion);
        for (const entry of extras.unresponsiveEngines) {
            if (!unresponsive.has(entry.engine)) {
                unresponsive.set(entry.engine, entry.reason);
            }
        }
    }
    const notices: string[] = [];
    for (const [engine, reason] of unresponsive) {
        notices.push(`${engine} was unavailable for this query (${reason}); results may be thinner than usual.`);
    }
    const skippedEngines = outcomes.filter((outcome) => outcome.skipped).map((outcome) => outcome.engine);
    if (skippedEngines.length > 0) {
        notices.push(`${skippedEngines.join(', ')} skipped by the circuit breaker after repeated failures; retried automatically in about a minute.`);
    }

    const output: SearchOutput = {
        query,
        topic,
        engines,
        totalResults: ranked.length,
        results: toRankedOutput(ranked),
        engineStats: outcomes.map(({ results: _results, extras: _extras, ...stat }) => stat),
        ...(answers.size > 0 ? { answers: [...answers] } : {}),
        ...(suggestions.size > 0 ? { suggestions: [...suggestions] } : {}),
        ...(notices.length > 0 ? { notices } : {}),
        quality: {
            topRelevance: Number(topRelevance.toFixed(3)),
            topCoverage: Number(topCoverage.toFixed(2)),
            distinctDomains,
            enginesWithResults,
            degraded,
            ...(degraded
                ? {
                    hint: topic === 'general'
                        ? 'General-web coverage looks weak for this query (free keyless indexes are rate-limited from datacenter IPs). Try topic "code" or "academic" for specialist sources, or set SEARXNG_URL to a public SearXNG instance.'
                        : 'The specialist sources for this topic returned little or were rate-limited. Retry shortly, or set SEARXNG_URL / a free-tier keyed provider for broader coverage.'
                }
                : {})
        }
    };

    if (config.searchCacheTtlSeconds > 0) {
        await cache.set(cacheKey, output, config.searchCacheTtlSeconds);
    }

    return output;
}