/**
 * Hot caches live in the Cache API, not KV.
 *
 * KV is priced for durable data: the free tier allows ~1,000 writes/day, and a
 * cache that writes on every request exhausts that within a day (puts start
 * returning 429 and, worse, calling `put` in a request context fails). The
 * Cache API has no per-operation limit, is per-colo, and expires entries by TTL,
 * which is exactly the access pattern for search results, fetched documents, and
 * engine capabilities. KV stays reserved for data that must be durable.
 *
 * Keys share a synthetic origin (`open-websearch.cache`, never fetched) so all
 * entries are addressable by URL. Every key embeds a generation string; rotating
 * the generation makes every existing entry unreachable at once, which is how
 * `purgeCache` unloads the cache without needing to enumerate keys (the Cache
 * API cannot list).
 */
// The Workers runtime exposes `caches.default`; the bundled DOM lib type omits
// it, so declare it here rather than pulling in the whole workers-types package
// for one member.
declare global {
    interface CacheStorage {
        readonly default: Cache;
    }
}

const ORIGIN = 'https://open-websearch.cache';
const GENERATION_KEY = `${ORIGIN}/_generation`;
const GENERATION_TTL_SECONDS = 60 * 60 * 24 * 30;
const DEFAULT_TTL_SECONDS = 300;

// The Cache API's per-entry size limit is not documented for Workers; keep
// entries well under it. Documents are split across entries by docStore.ts.
export const MAX_CACHE_ENTRY_BYTES = 5 * 1024 * 1024;

function randomGeneration(): string {
    return crypto.randomUUID().replace(/-/g, '');
}

async function currentGeneration(): Promise<string> {
    try {
        const hit = await caches.default.match(GENERATION_KEY);
        if (hit) {
            const body = (await hit.json()) as { generation?: string };
            if (body?.generation) {
                return body.generation;
            }
        }
    } catch {
        // Fall through to the default generation.
    }
    return '0';
}

function cacheUrl(generation: string, namespace: string, key: string): string {
    return `${ORIGIN}/${generation}/${namespace}/${encodeURIComponent(key)}`;
}

/** Drop every entry by moving to a new generation; old entries age out by TTL. */
export async function purgeCache(): Promise<string> {
    const generation = randomGeneration();
    try {
        await caches.default.put(
            new Request(GENERATION_KEY),
            new Response(JSON.stringify({ generation }), {
                headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${GENERATION_TTL_SECONDS}` }
            })
        );
    } catch {
        // A failed rotation is reported by the caller via the unchanged generation.
        return currentGeneration();
    }
    return generation;
}

export async function cacheGetText(namespace: string, key: string): Promise<string | undefined> {
    try {
        const generation = await currentGeneration();
        const hit = await caches.default.match(new Request(cacheUrl(generation, namespace, key)));
        return hit ? await hit.text() : undefined;
    } catch {
        return undefined;
    }
}

export async function cachePutText(namespace: string, key: string, value: string, ttlSeconds = DEFAULT_TTL_SECONDS): Promise<void> {
    try {
        const generation = await currentGeneration();
        await caches.default.put(
            new Request(cacheUrl(generation, namespace, key)),
            new Response(value, { headers: { 'Cache-Control': `max-age=${Math.max(1, Math.ceil(ttlSeconds))}` } })
        );
    } catch {
        // Caching is best-effort.
    }
}

export async function cacheGetJson<T>(namespace: string, key: string): Promise<T | undefined> {
    const text = await cacheGetText(namespace, key);
    if (text === undefined) {
        return undefined;
    }
    try {
        return JSON.parse(text) as T;
    } catch {
        return undefined;
    }
}

export async function cachePutJson(namespace: string, key: string, value: unknown, ttlSeconds = DEFAULT_TTL_SECONDS): Promise<void> {
    await cachePutText(namespace, key, JSON.stringify(value), ttlSeconds);
}

/** Stable key from a set of named parts (sorted, so order never matters). */
export function buildCacheKey(parts: Record<string, unknown>): string {
    return Object.keys(parts)
        .sort()
        .map((key) => `${key}=${JSON.stringify(parts[key])}`)
        .join('&');
}
