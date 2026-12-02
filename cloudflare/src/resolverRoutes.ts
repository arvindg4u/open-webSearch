/**
 * Which per-domain resolver owns a URL. Kept in its own dependency-free module
 * (like dates.ts) so the routing table is unit-testable without loading the
 * network/HTML modules the resolvers themselves need.
 */
export type ResolverSite = 'stackexchange' | 'arxiv' | 'wikipedia';

const STACKEXCHANGE_HOSTS = [
    /(^|\.)stackoverflow\.com$/,
    /(^|\.)stackexchange\.com$/,
    /(^|\.)superuser\.com$/,
    /(^|\.)serverfault\.com$/,
    /(^|\.)askubuntu\.com$/
];

/** Map a URL to the resolver that owns it, or undefined to fall through. */
export function siteFor(parsed: URL): ResolverSite | undefined {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return undefined;
    }
    const host = parsed.hostname.toLowerCase();

    if (STACKEXCHANGE_HOSTS.some((pattern) => pattern.test(host))) {
        // Only a question URL is a thread; a user/tag page is an ordinary page.
        return /\/questions\/\d+/.test(parsed.pathname) ? 'stackexchange' : undefined;
    }
    if (host === 'arxiv.org' && /^\/abs\//.test(parsed.pathname)) {
        return 'arxiv';
    }
    if (/(^|\.)wikipedia\.org$/.test(host) && parsed.pathname.startsWith('/wiki/')) {
        return 'wikipedia';
    }
    return undefined;
}

/** Stack Exchange API `site` parameter for a host (api.stackexchange.com). */
export function stackexchangeSite(host: string): string {
    if (host.endsWith('stackoverflow.com')) return 'stackoverflow';
    if (host.endsWith('superuser.com')) return 'superuser';
    if (host.endsWith('serverfault.com')) return 'serverfault';
    if (host.endsWith('askubuntu.com')) return 'askubuntu';
    const match = /^([a-z0-9-]+)\.stackexchange\.com$/.exec(host);
    return match ? match[1] : 'stackoverflow';
}
