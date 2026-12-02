import { createMcpHandler, McpServer as SdkMcpServer } from '@modelcontextprotocol/server';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Env } from './env';
import { fetchPage } from './fetchPage';
import { runSearch } from './search';
import { searchAndFetch } from './evidence';
import { getSearchCapabilities } from './capabilities';
import { purgeCache } from './cacheApi';

const VERSION = '0.1.0';
const TOPICS = ['auto', 'general', 'code', 'news', 'academic'] as const;

const INSTRUCTIONS = [
    'Open WebSearch is a keyless web search and page-fetch server.',
    'Use `search` to find pages. It auto-detects the topic (general/code/news/academic), fans out to the matching free engines (Bing, Wikipedia, GitHub, Stack Exchange, Hacker News, arXiv, and SearXNG when configured), fuses them with reciprocal rank fusion, then reranks by lexical relevance, source authority and freshness.',
    'Use `searchAndFetch` when you need evidence, not just links: it searches, fetches the top pages as Markdown, and returns them under a character budget in one call.',
    'Use `fetchWebContent` to read a specific page. It handles HTML, PDFs, and a site\'s /llms.txt index, and is chunked: pass `startIndex` from `nextStartIndex` to continue.',
    'Set `engines` or `topic` only when you need to override the automatic routing; call `list_engines` first to see valid engine and category names. `search` also accepts `timeRange` (day/week/month/year), `language`, and `safesearch`. It returns instant `answers` when SearXNG computes one (e.g. currency) and `notices` when an upstream engine was unavailable.'
].join(' ');

function errorText(tool: string, error: unknown): string {
    return `${tool} failed: ${error instanceof Error ? error.message : String(error)}`;
}

function textResult(data: unknown): CallToolResult {
    return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: data as Record<string, unknown>
    };
}

function createServer(env: Env): McpServer {
    const server = new SdkMcpServer(
        { name: 'open-websearch', title: 'Open WebSearch', version: VERSION },
        { capabilities: { tools: {} }, instructions: INSTRUCTIONS }
    );

    server.registerTool(
        'search',
        {
            title: 'Search',
            description:
                'Search the web without an API key. The topic is auto-detected and routed to the matching free engines (Bing, Wikipedia, GitHub, Stack Exchange, Hacker News, arXiv, SearXNG when configured), fused with reciprocal rank fusion, then reranked by relevance, authority and freshness with per-domain diversity. Returns results plus per-engine health.',
            inputSchema: z.object({
                query: z.string().min(1, 'Search query must not be empty'),
                limit: z.number().int().min(1).max(50).default(10),
                engines: z.array(z.string()).optional(),
                topic: z.enum(TOPICS).default('auto'),
                maxPerDomain: z.number().int().min(1).max(10).optional(),
                timeRange: z.enum(['day', 'week', 'month', 'year']).optional(),
                language: z.string().optional(),
                safesearch: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional()
            }),
            annotations: { readOnlyHint: true, openWorldHint: true }
        },
        async (args): Promise<CallToolResult> => {
            try {
                return textResult(await runSearch(env, {
                    query: args.query,
                    limit: args.limit,
                    engines: args.engines,
                    topic: args.topic,
                    maxPerDomain: args.maxPerDomain,
                    timeRange: args.timeRange,
                    language: args.language,
                    safesearch: args.safesearch
                }));
            } catch (error) {
                return { content: [{ type: 'text', text: errorText('search', error) }], isError: true };
            }
        }
    );

    server.registerTool(
        'list_engines',
        {
            title: 'List search capabilities',
            description:
                'Discover the real search categories, upstream engines, and language codes this server can use, plus the valid values for the `engines` argument of `search`. Call this before a filtered search (categories/engines/language/timeRange) so you use names that actually exist — SearXNG silently ignores unknown names, which turns a filtered search into an unfiltered one.',
            inputSchema: z.object({}),
            annotations: { readOnlyHint: true, openWorldHint: false }
        },
        async (): Promise<CallToolResult> => {
            try {
                return textResult(await getSearchCapabilities(env));
            } catch (error) {
                return { content: [{ type: 'text', text: errorText('list_engines', error) }], isError: true };
            }
        }
    );

    server.registerTool(
        'unload_cache',
        {
            title: 'Unload cache',
            description:
                'Drop every cached search result, fetched document, and capability listing at once by rotating the cache generation. Use after changing upstream data or to free cache space; the next calls simply re-fetch. This never touches durable data. The cache is best-effort and lives in whichever Cloudflare location served the request, so the drop may not be visible everywhere instantly.',
            inputSchema: z.object({}),
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
        },
        async (): Promise<CallToolResult> => {
            try {
                const generation = await purgeCache();
                return textResult({ unloaded: true, generation, note: 'Cached search/document/capability entries are unreachable now; they expire on their own TTL.' });
            } catch (error) {
                return { content: [{ type: 'text', text: errorText('unload_cache', error) }], isError: true };
            }
        }
    );

    server.registerTool(
        'searchAndFetch',
        {
            title: 'Search and fetch',
            description:
                'Search, then fetch the top results as Markdown under a total character budget. One call returns ranked, cited evidence ready for reasoning instead of a list of links. Failed pages keep their snippet with an error field.',
            inputSchema: z.object({
                query: z.string().min(1, 'Search query must not be empty'),
                topic: z.enum(TOPICS).default('auto'),
                engines: z.array(z.string()).optional(),
                limit: z.number().int().min(1).max(20).default(8),
                fetchTop: z.number().int().min(1).max(8).default(3),
                maxCharsPerPage: z.number().int().min(1000).max(20000).default(6000),
                totalMaxChars: z.number().int().min(1000).max(80000).default(24000),
                format: z.enum(['text', 'markdown']).default('markdown'),
                maxPerDomain: z.number().int().min(1).max(10).optional()
            }),
            annotations: { readOnlyHint: true, openWorldHint: true }
        },
        async (args): Promise<CallToolResult> => {
            try {
                return textResult(await searchAndFetch(env, {
                    query: args.query,
                    topic: args.topic,
                    engines: args.engines,
                    limit: args.limit,
                    fetchTop: args.fetchTop,
                    maxCharsPerPage: args.maxCharsPerPage,
                    totalMaxChars: args.totalMaxChars,
                    format: args.format,
                    maxPerDomain: args.maxPerDomain
                }));
            } catch (error) {
                return { content: [{ type: 'text', text: errorText('searchAndFetch', error) }], isError: true };
            }
        }
    );

    server.registerTool(
        'fetchWebContent',
        {
            title: 'Fetch web content',
            description:
                'Fetch a public HTTP(S) URL as LLM-friendly Markdown. Threads and papers resolve through a per-domain source first (Stack Exchange questions, arXiv abstracts, Wikipedia articles) for complete, well-ordered content; other pages use HTML extraction. Handles PDFs and a site\'s /llms.txt index. Long content is chunked: pass `nextCursor` back as `cursor` to read the next chunk (served from cache, no re-fetch); `fresh: true` bypasses the cache and resolvers.',
            inputSchema: z.object({
                url: z.string().url(),
                maxChars: z.number().int().min(1000).max(200000).default(30000),
                startIndex: z.number().int().min(0).optional(),
                cursor: z.string().optional(),
                format: z.enum(['text', 'markdown']).default('markdown'),
                readability: z.boolean().optional(),
                jinaFallback: z.boolean().optional(),
                preferLlmsTxt: z.boolean().optional(),
                fresh: z.boolean().optional()
            }),
            annotations: { readOnlyHint: true, openWorldHint: true }
        },
        async (args): Promise<CallToolResult> => {
            try {
                return textResult(await fetchPage(args.url, env, {
                    maxChars: args.maxChars,
                    startIndex: args.startIndex,
                    cursor: args.cursor,
                    format: args.format,
                    readability: args.readability,
                    jinaFallback: args.jinaFallback,
                    preferLlmsTxt: args.preferLlmsTxt,
                    fresh: args.fresh
                }));
            } catch (error) {
                console.error('[fetchWebContent]', error);
                return { content: [{ type: 'text', text: errorText('fetchWebContent', error) }], isError: true };
            }
        }
    );

    return server;
}

/**
 * Serve a POSTed MCP message through the SDK's stateless web handler. A fresh
 * server is built per request (closing over this request's `env` bindings), so
 * there is no session state to leak between invocations on the edge.
 */
export async function handleMcpRequest(request: Request, env: Env): Promise<Response> {
    const handler = createMcpHandler(() => createServer(env), {
        legacy: 'stateless',
        onerror: (error) => console.error('[mcp]', error)
    });

    try {
        const response = await handler.fetch(request);
        response.headers.set('Cache-Control', 'no-store');
        return response;
    } finally {
        try {
            await handler.close();
        } catch {
            // Per-request handler teardown never fails the response.
        }
    }
}