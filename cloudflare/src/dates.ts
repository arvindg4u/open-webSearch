/**
 * Publication-time parsing for search results. SearXNG engines report dates
 * inconsistently: some give an absolute `publishedDate`, most give only a
 * relative `pubdate` such as "18 hours ago". Both are normalised to ISO-8601 so
 * the reranker's freshness term can use them.
 */

export function relativeToIso(raw: string, now = Date.now()): string | undefined {
    const value = raw.trim().toLowerCase();
    if (!value) {
        return undefined;
    }
    const relative = /^(\d+)\s*(minute|hour|day|week|month|year)s?\s+ago$/.exec(value);
    if (relative) {
        const amount = Number(relative[1]);
        const unitMs: Record<string, number> = {
            minute: 60_000,
            hour: 3_600_000,
            day: 86_400_000,
            week: 604_800_000,
            month: 2_592_000_000,
            year: 31_536_000_000
        };
        return new Date(now - amount * unitMs[relative[2]]).toISOString();
    }
    if (value === 'just now' || value === 'now') {
        return new Date(now).toISOString();
    }
    // A bare "YYYY-MM-DDTHH:mm:ss" has no zone, so Date.parse reads it as local
    // time and silently shifts it. SearXNG means UTC, so pin that.
    const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(raw.trim())
        ? `${raw.trim()}Z`
        : raw;
    const parsed = Date.parse(normalized);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

/** Prefer an absolute ISO date, else expand a relative one; else nothing. */
export function publishedAtOf(publishedDate?: string | null, pubdate?: string | null, now = Date.now()): string | undefined {
    const absolute = publishedDate?.trim();
    if (absolute) {
        const iso = relativeToIso(absolute, now);
        if (iso) {
            return iso;
        }
    }
    const relative = pubdate?.trim();
    return relative ? relativeToIso(relative, now) : undefined;
}
