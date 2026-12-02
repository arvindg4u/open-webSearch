/**
 * Pure helpers for the chunked document store: the deterministic document id and
 * the UTF-16 splitter. Kept dependency-free (like dates.ts and resolverRoutes.ts)
 * so they are unit-testable without loading the Cache API module.
 */

/** Bytes kept per cache entry, under the Cache API's per-entry limit. */
const CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Characters per chunk. Worst case for UTF-8 is 3 bytes per UTF-16 code unit for
 * BMP text and 4 bytes per surrogate pair (2 units), so 3/unit overestimates.
 */
export const CHUNK_CHAR_SIZE = Math.floor(CHUNK_BYTES / 3);

/** Deterministic cache id for a (url, extraction) pair. */
export async function documentId(url: string, variant: string): Promise<string> {
    const data = new TextEncoder().encode(`${url}\u0000${variant}`);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Split text on UTF-16 code-unit boundaries without cutting a surrogate pair
 * (which would corrupt the last character of a chunk).
 */
export function splitUtf16(text: string, maxUnits: number = CHUNK_CHAR_SIZE): string[] {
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
