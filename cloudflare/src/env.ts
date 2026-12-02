/**
 * Minimal Workers KV surface this server uses. Declared locally so the package
 * does not depend on `@cloudflare/workers-types` for a type-only concern; the
 * binding is supplied by `wrangler.jsonc`.
 */
export interface KvNamespace {
    get(key: string, type: 'json' | 'text'): Promise<unknown>;
    put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

/** Bindings and variables available to the Worker (see wrangler.jsonc + .env.example). */
export interface Env {
    CACHE?: KvNamespace;
    SEARXNG_URL?: string;
    SEARXNG_API_KEY?: string;
    WIKIPEDIA_LANG?: string;
    SEARCH_CACHE_TTL_SECONDS?: string;
    /** TTL for the extracted-document KV cache that backs chunked reads (default 3600). */
    DOCUMENT_CACHE_TTL_SECONDS?: string;
    /**
     * Base URL for the Stack Exchange API. Defaults to api.stackexchange.com.
     * Set it to a proxy that can reach the API when the Worker's egress IP is
     * blocked (Stack Exchange answers 403/429 to some datacenter ranges).
     */
    RESOLVER_STACKEXCHANGE_API?: string;
    ALLOWED_SEARCH_ENGINES?: string;
    DEFAULT_SEARCH_ENGINE?: string;
    JINA_READER_ENABLED?: string;
    JINA_API_KEY?: string;
    JINA_READER_BASE_URL?: string;
    MCP_AUTH_TOKEN?: string;
}

/** A single search hit. Mirrors the Node core's SearchResult. */
export interface SearchResult {
    title: string;
    url: string;
    description: string;
    source: string;
    engine: string;
    engines?: string[];
    /** ISO-8601 publication time, when the source provides one (news/papers). */
    publishedAt?: string;
}

export const SUPPORTED_ENGINES = [
    'duckduckgo',
    'bing',
    'wikipedia',
    'searxng',
    'github',
    'stackexchange',
    'hackernews',
    'arxiv'
] as const;
export type SupportedEngine = typeof SUPPORTED_ENGINES[number];

/** Query intent, used to pick which engine cluster to fan out to. */
export type Topic = 'auto' | 'general' | 'code' | 'news' | 'academic';

export interface RuntimeConfig {
    searxngUrl?: string;
    searxngApiKey?: string;
    wikipediaLang: string;
    searchCacheTtlSeconds: number;
    documentCacheTtlSeconds: number;
    stackexchangeApiBase: string;
    allowedEngines: SupportedEngine[];
    defaultEngine: SupportedEngine;
    jinaEnabled: boolean;
    jinaApiKey?: string;
    jinaBaseUrl?: string;
}

export function readConfig(env: Env): RuntimeConfig {
    const allowed = (env.ALLOWED_SEARCH_ENGINES || '')
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter((value): value is SupportedEngine => (SUPPORTED_ENGINES as readonly string[]).includes(value));

    // `bing`, not `duckduckgo`: this fallback is only used when a request names
    // no usable engine, so it should be one that actually answers from a
    // datacenter IP. DuckDuckGo stays available for explicit requests.
    const requestedDefault = (env.DEFAULT_SEARCH_ENGINE || 'bing').trim().toLowerCase() as SupportedEngine;
    const defaultEngine = (SUPPORTED_ENGINES as readonly string[]).includes(requestedDefault)
        ? requestedDefault
        : 'bing';

    // Default to every engine that can actually answer: SearXNG is only
    // available when a URL is configured, so an unconfigured instance does not
    // show up as a guaranteed per-request failure.
    const available = SUPPORTED_ENGINES.filter((engine) => engine !== 'searxng' || Boolean(env.SEARXNG_URL?.trim()));

    return {
        searxngUrl: env.SEARXNG_URL?.trim() || undefined,
        searxngApiKey: env.SEARXNG_API_KEY?.trim() || undefined,
        wikipediaLang: env.WIKIPEDIA_LANG?.trim() || 'en',
        searchCacheTtlSeconds: Number(env.SEARCH_CACHE_TTL_SECONDS || 0) || 0,
        documentCacheTtlSeconds: Number(env.DOCUMENT_CACHE_TTL_SECONDS || 3600) || 3600,
        stackexchangeApiBase: (env.RESOLVER_STACKEXCHANGE_API?.trim() || 'https://api.stackexchange.com').replace(/\/+$/, ''),
        allowedEngines: allowed.length > 0 ? allowed : [...available],
        defaultEngine,
        jinaEnabled: env.JINA_READER_ENABLED === 'true',
        jinaApiKey: env.JINA_API_KEY?.trim() || undefined,
        jinaBaseUrl: env.JINA_READER_BASE_URL?.trim() || undefined
    };
}
