import type { KvNamespace } from './env';

/**
 * KV-backed document store for chunked reads.
 *
 * `fetchWebContent` extraction is expensive (network, Readability, Turndown,
 * PDF parsing) and KV values are capped at 25 MiB, so a long page can be split
 * across several KV entries. Keeping the extracted text in KV means reading the
 * next chunk is a cache hit instead of a full re-fetch and re-extraction, and it
 * lets the caller page through content larger than a single KV value.
 *
 * The id is a SHA-256 of the final URL plus the extraction options that affect
 * the text (format, readability, the resolver used); a chunk request carries the
 * id back, so a changed extraction always misses rather than mixing old chunks.
 */
const KEY_PREFIX = 'doc:';
const CHUNK_PREFIX = 'docchunk:';
/** Stay well below KV's 25 MiB limit to leave room for JSON framing. */
const MAX_CHUNK_BYTES = 20 * 1024 * 1024;

export interface StoredDocumentMeta {
    /** Plain-text length, used to validate cursors and report totalChars. */
    totalChars: number;
    /** Number of KV entries; each is at most MAX_CHUNK_BYTES. */
    chunks: number;
    url: string;
    finalUrl: string;
    contentType: string;
    title: string;
    retrievalMethod: string;
    readabilityApplied?: boolean;
    byline?: string;
    excerpt?: string;
    siteName?: string;
    llmsTxt?: boolean;
    pdf?: boolean;
    lang?: string;
    canonicalUrl?: string;
}

/** Deterministic cache id for a (url, extraction) pair. */
export async function documentId(url: string, variant: string): Promise<string> {
    const data = new TextEncoder().encode(`${url}\u0000${variant}`);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function metaKey(id: string): string {
    return `${KEY_PREFIX}${id}:meta`;
}

function chunkKey(id: string, index: number): string {
    return `${CHUNK_PREFIX}${id}:${index}`;
}

/**
 * Split text on UTF-16 code-unit boundaries without cutting a surrogate pair
 * (which would corrupt the last character of a chunk).
 */
function splitUtf16(text: string, maxUnits: number): string[] {
    const parts: string[] = [];
    let start = 0;
    while (start < text.length) {
        let end = Math.min(start + maxUnits, text.length);
        if (end < text.length) {
            const last = text.charCodeAt(end - 1);
            // A high surrogate at the cut means the pair straddles it; back off
            // one unit so the low surrogate moves into the next chunk.
            if (last >= 0xd800 && last <= 0xdbff) {
                end -= 1;
            }
        }
        parts.push(text.slice(start, end));
        start = end;
    }
    return parts.length > 0 ? parts : [''];
}

/** Number of characters this store can hold per chunk, sized by bytes. */
function chunkCharSize(): number {
    // Worst case for UTF-8 is 3 bytes per UTF-16 code unit for BMP text and
    // 4 bytes per surrogate pair (2 units); 3/unit overestimates safely.
    return Math.floor(MAX_CHUNK_BYTES / 3);
}

export async function saveDocument(
    kv: KvNamespace,
    id: string,
    text: string,
    meta: Omit<StoredDocumentMeta, 'totalChars' | 'chunks'>,
    ttlSeconds: number
): Promise<StoredDocumentMeta> {
    const parts = splitUtf16(text, chunkCharSize());
    const stored: StoredDocumentMeta = { ...meta, totalChars: text.length, chunks: parts.length };
    const options = { expirationTtl: Math.max(60, Math.ceil(ttlSeconds)) };
    await Promise.all([
        ...parts.map((part, index) => kv.put(chunkKey(id, index), part, options)),
        kv.put(metaKey(id), JSON.stringify(stored), options)
    ]);
    return stored;
}

export async function loadDocumentMeta(kv: KvNamespace, id: string): Promise<StoredDocumentMeta | undefined> {
    try {
        const value = await kv.get(metaKey(id), 'json');
        if (!value || typeof value !== 'object') {
            return undefined;
        }
        const meta = value as StoredDocumentMeta;
        return typeof meta.totalChars === 'number' && typeof meta.chunks === 'number' ? meta : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Read a window of the stored text. Reads only the chunks the window touches,
 * so paging through a large document does not load the whole thing at once.
 */
export async function readDocumentText(
    kv: KvNamespace,
    id: string,
    meta: StoredDocumentMeta,
    startIndex: number,
    length: number
): Promise<string> {
    const size = chunkCharSize();
    const endIndex = Math.min(startIndex + length, meta.totalChars);
    const firstChunk = Math.floor(startIndex / size);
    const lastChunk = Math.floor(Math.max(startIndex, endIndex - 1) / size);

    const parts = await Promise.all(
        Array.from({ length: lastChunk - firstChunk + 1 }, (_, offset) =>
            kv.get(chunkKey(id, firstChunk + offset), 'text').then((value) => (typeof value === 'string' ? value : ''))
        )
    );
    const joined = parts.join('');
    const windowStart = startIndex - firstChunk * size;
    return joined.slice(windowStart, windowStart + (endIndex - startIndex));
}
