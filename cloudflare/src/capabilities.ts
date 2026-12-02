import type { Env } from './env';
import { readConfig, SUPPORTED_ENGINES } from './env';
import { fetchJson } from './http';

const USER_AGENT = 'open-websearch-cloudflare/0.1 (+https://github.com/Aas-ee/open-webSearch)';

interface SearxngEngine {
    name: string;
    enabled?: boolean;
    categories?: string[];
    paging?: boolean;
    time_range_support?: boolean;
    safesearch?: boolean;
}

interface SearxngConfig {
    categories?: string[];
    engines?: SearxngEngine[];
    locales?: Record<string, string>;
}

export interface SearchCapabilities {
    /** Search categories the instance serves (e.g. general, news, it, science). */
    categories: string[];
    /** Enabled upstream engines, with the flags an agent needs to pick one. */
    engines: Array<{ name: string; categories: string[]; timeRange: boolean; paging: boolean }>;
    /** Supported language codes and their names. */
    languages: Array<{ code: string; name: string }>;
    /** The wrapper's own engines, valid values for the `engines` tool argument. */
    wrapperEngines: readonly string[];
    /** True when the values came from a live SearXNG /config; false is the fallback. */
    fromSearxng: boolean;
    note?: string;
}

const CONFIG_CACHE_PREFIX = 'searxng:config:';

/**
 * Discover what a filtered search can actually use. Agents routinely invent
 * engine or category names (SearXNG silently ignores unknown ones), so exposing
 * the real values turns a silent no-op into a correct call. Values come from the
 * instance's live /config and are cached briefly in KV.
 */
export async function getSearchCapabilities(env: Env): Promise<SearchCapabilities> {
    const config = readConfig(env);
    const base = config.searxngUrl;
    const fallback: SearchCapabilities = {
        categories: [],
        engines: [],
        languages: [],
        wrapperEngines: SUPPORTED_ENGINES,
        fromSearxng: false,
        note: 'SearXNG is not configured, so categories/engines/languages are unavailable. The wrapperEngines list is still valid for the `engines` argument.'
    };
    if (!base) {
        return fallback;
    }

    const cacheKey = `${CONFIG_CACHE_PREFIX}${base}`;
    if (env.CACHE) {
        try {
            const cached = await env.CACHE.get(cacheKey, 'json');
            if (cached) {
                return cached as SearchCapabilities;
            }
        } catch {
            // A cache miss or failure just falls through to a live fetch.
        }
    }

    const url = `${base.replace(/\/+$/, '')}/config`;
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': USER_AGENT };
    if (config.searxngApiKey) {
        headers.Authorization = `Bearer ${config.searxngApiKey}`;
    }

    try {
        const raw = await fetchJson<SearxngConfig>(url, { headers }, 8000);
        const categories = (raw.categories ?? []).slice().sort();
        const engines = (raw.engines ?? [])
            .filter((engine) => engine.enabled)
            .map((engine) => ({
                name: engine.name,
                categories: [...(engine.categories ?? [])].sort(),
                timeRange: Boolean(engine.time_range_support),
                paging: Boolean(engine.paging)
            }))
            .sort((left, right) => left.name.localeCompare(right.name));
        const languages = Object.entries(raw.locales ?? {})
            .map(([code, name]) => ({ code, name }))
            .sort((left, right) => left.code.localeCompare(right.code));

        const result: SearchCapabilities = {
            categories,
            engines,
            languages,
            wrapperEngines: SUPPORTED_ENGINES,
            fromSearxng: true
        };

        if (env.CACHE) {
            try {
                await env.CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: 300 });
            } catch {
                // Best effort; discovery still succeeds without caching.
            }
        }
        return result;
    } catch (error) {
        return {
            ...fallback,
            note: `SearXNG /config could not be read (${error instanceof Error ? error.message : String(error)}). The wrapperEngines list is still valid.`
        };
    }
}
