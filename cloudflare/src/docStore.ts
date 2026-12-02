import { cacheGetJson, cacheGetText, cachePutJson, cachePutText } from './cacheApi';
import { CHUNK_CHAR_SIZE, splitUtf16 } from './docChunk';

/**
 * Document store for chunked reads, backed by the Cache API (see cacheApi.ts).
 *
 * `fetchWebContent` extraction is expensive (network, Readability, Turndown,
 * PDF parsing), so the extracted text is cached and reading the next chunk is a
 * hit instead of a full re-fetch and re-extraction. A long page is split across
 * several cache entries because a Cache API entry has a size limit no single
 * value may exceed.
 *
 * The id is a SHA-256 of the final URL plus the extraction options that affect
 * the text (format, readability, the resolver used); a chunk request carries the
 * id back, so a changed extraction always misses rather than mixing old chunks.
 */
const META_NAMESPACE = 'docmeta';
const CHUNK_NAMESPACE = 'docchunk';

function chunkId(id: string, index: number): string {
    return `${id}:${index}`;
}

export interface StoredDocumentMeta {
    /** Plain-text length, used to validate cursors and report totalChars. */
    totalChars: number;
    /** Number of cache entries the text is split across. */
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

export async function saveDocument(
    id: string,
    text: string,
    meta: Omit<StoredDocumentMeta, 'totalChars' | 'chunks'>,
    ttlSeconds: number
): Promise<StoredDocumentMeta> {
    const parts = splitUtf16(text, CHUNK_CHAR_SIZE);
    const stored: StoredDocumentMeta = { ...meta, totalChars: text.length, chunks: parts.length };
    await Promise.all([
        ...parts.map((part, index) => cachePutText(CHUNK_NAMESPACE, chunkId(id, index), part, ttlSeconds)),
        cachePutJson(META_NAMESPACE, id, stored, ttlSeconds)
    ]);
    return stored;
}

export async function loadDocumentMeta(id: string): Promise<StoredDocumentMeta | undefined> {
    const meta = await cacheGetJson<StoredDocumentMeta>(META_NAMESPACE, id);
    if (!meta || typeof meta.totalChars !== 'number' || typeof meta.chunks !== 'number') {
        return undefined;
    }
    return meta;
}

/**
 * Read a window of the stored text. Reads only the chunks the window touches,
 * so paging through a large document does not load the whole thing at once.
 */
export async function readDocumentText(
    id: string,
    meta: StoredDocumentMeta,
    startIndex: number,
    length: number
): Promise<string> {
    const size = CHUNK_CHAR_SIZE;
    const endIndex = Math.min(startIndex + length, meta.totalChars);
    const firstChunk = Math.floor(startIndex / size);
    const lastChunk = Math.floor(Math.max(startIndex, endIndex - 1) / size);

    const parts = await Promise.all(
        Array.from({ length: lastChunk - firstChunk + 1 }, (_, offset) =>
            cacheGetText(CHUNK_NAMESPACE, chunkId(id, firstChunk + offset)).then((value) => value ?? '')
        )
    );
    const joined = parts.join('');
    const windowStart = startIndex - firstChunk * size;
    return joined.slice(windowStart, windowStart + (endIndex - startIndex));
}
