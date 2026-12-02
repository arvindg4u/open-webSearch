import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeResultUrl, fuseRanked } from '../src/rank.ts';
import { authorityFor, lexicalCoverage, lexicalRelevance, rankAndDiversify, registrableDomain } from '../src/rerank.ts';
import { detectTopic, enginesForTopic, searxngCategoryForTopic, wikipediaLangFor } from '../src/intent.ts';
import { decodeHtmlEntities, stripHtml } from '../src/http.ts';
import { relativeToIso, publishedAtOf } from '../src/dates.ts';
import type { SearchResult } from '../src/env.ts';

function hit(engine: string, url: string, title = url, description = ''): SearchResult {
    return { title, url, description, source: engine, engine };
}

test('normalizeResultUrl strips tracking, fragment and trailing slash', () => {
    assert.equal(
        normalizeResultUrl('HTTPS://Example.com/Path/?utm_source=x&b=2&a=1#frag'),
        'https://example.com/Path?a=1&b=2'
    );
});

test('fuseRanked merges the same URL across engines and records both', () => {
    const fused = fuseRanked([
        { engine: 'bing', results: [hit('bing', 'https://shared.example/p', 'Shared')] },
        { engine: 'stackexchange', results: [hit('stackexchange', 'https://shared.example/p/?utm_source=x', 'Shared')] }
    ]);
    assert.equal(fused.length, 1);
    assert.deepEqual(fused[0].engines.sort(), ['bing', 'stackexchange']);
    assert.ok(fused[0].rrfScore > 0);
});

test('authority prefers Q&A/docs over content farms', () => {
    assert.ok(authorityFor('https://stackoverflow.com/questions/1') > authorityFor('https://medium.com/post'));
    assert.ok(authorityFor('https://docs.python.org/3/') > authorityFor('https://example.com/'));
});

test('lexicalCoverage distinguishes a real hit from an incidental term', () => {
    const query = 'set cors cloudflare workers';
    const good = hit('stackexchange', 'https://stackoverflow.com/q/1', 'How to set CORS headers in Cloudflare Workers');
    const junk = hit('bing', 'https://set-test.org/', 'SET exam results 2026');
    assert.ok(lexicalCoverage(query, good) >= 0.75);
    assert.ok(lexicalCoverage(query, junk) <= 0.3);
});

test('detectTopic routes code, academic and news queries', () => {
    assert.equal(detectTopic('how to set CORS headers in cloudflare workers'), 'code');
    assert.equal(detectTopic('arxiv preprint on transformer scaling'), 'academic');
    assert.equal(detectTopic('cloudflare outage announcement today'), 'news');
    assert.equal(detectTopic('history of the roman empire'), 'general');
});

test('enginesForTopic keeps only enabled engines', () => {
    assert.deepEqual(
        enginesForTopic('code', ['github', 'stackexchange', 'bing', 'wikipedia']),
        ['github', 'stackexchange', 'bing']
    );
});

test('rankAndDiversify promotes relevant results and caps per domain', () => {
    const query = 'set cors cloudflare workers';
    const fused = fuseRanked([
        {
            engine: 'bing',
            results: [
                hit('bing', 'https://junk.example/a', 'SET exam results'),
                hit('bing', 'https://junk.example/b', 'SET exam results 2'),
                hit('bing', 'https://junk.example/c', 'SET exam results 3')
            ]
        },
        {
            engine: 'stackexchange',
            results: [
                hit('stackexchange', 'https://stackoverflow.com/q/1', 'How to set CORS headers in Cloudflare Workers')
            ]
        }
    ]);
    const ranked = rankAndDiversify(query, fused, 3, 2);
    assert.equal(ranked[0].url, 'https://stackoverflow.com/q/1');
    const junkCount = ranked.filter((result) => result.url.startsWith('https://junk.example')).length;
    assert.ok(junkCount <= 2, 'at most two results from one domain');
});

test('registrableDomain folds subdomains to the registrable domain', () => {
    assert.equal(registrableDomain('docs.python.org'), 'python.org');
    assert.equal(registrableDomain('en.wikipedia.org'), 'wikipedia.org');
    assert.equal(registrableDomain('example.co.uk'), 'example.co.uk');
});

test('stripHtml and decodeHtmlEntities clean search snippets', () => {
    assert.equal(stripHtml('<b>Hello</b>&nbsp;&amp; <i>bye</i>'), 'Hello & bye');
    assert.equal(decodeHtmlEntities('a &#39;b&#39; &quot;c&quot;'), 'a \'b\' "c"');
});

test('tokenizer is Unicode-aware (Devanagari relevance)', () => {
    const query = 'राजस्थान प्रजामंडल स्थापना';
    const relevant = hit('searxng', 'https://example.org/a', 'राजस्थान प्रजामंडल की स्थापना', '');
    const unrelated = hit('bing', 'https://www.microsoft.com/', 'Microsoft Official Home Page', '');
    assert.ok(lexicalCoverage(query, relevant) >= 0.9, 'Devanagari terms should match Hindi titles');
    assert.equal(lexicalCoverage(query, unrelated), 0, 'unrelated hit should score zero');
});

test('rankAndDiversify drops zero-coverage junk when a relevant hit exists', () => {
    const query = 'राजस्थान वन नीति';
    const fused = fuseRanked([
        { engine: 'bing', results: [hit('bing', 'https://www.microsoft.com/', 'Microsoft Official Home Page', '')] },
        { engine: 'searxng', results: [hit('searxng', 'https://example.org/forest', 'राजस्थान वन नीति 2023', '')] }
    ]);
    const ranked = rankAndDiversify(query, fused, 5);
    assert.ok(ranked.every((result) => result.url !== 'https://www.microsoft.com/'), 'keyword-less junk is dropped');
    assert.equal(ranked[0].url, 'https://example.org/forest');
});

test('detectTopic routes Hindi current-affairs queries to news', () => {
    assert.equal(detectTopic('आज के करेंट अफेयर्स'), 'news');
    assert.equal(detectTopic('भारत की ताज़ा खबरें'), 'news');
    assert.equal(detectTopic('आज का मौसम दिल्ली'), 'news');
    // Not every Devanagari query is news; without a news word it stays general.
    assert.equal(detectTopic('आरबीआई मौद्रिक नीति 2026'), 'general');
    // A Hindi/English technical query still routes by its code terms.
    assert.equal(detectTopic('python asyncio tutorial'), 'code');
});

test('searxngCategoryForTopic selects news only for the news topic', () => {
    assert.equal(searxngCategoryForTopic('news'), 'news');
    assert.equal(searxngCategoryForTopic('general'), undefined);
    assert.equal(searxngCategoryForTopic('code'), undefined);
    assert.equal(searxngCategoryForTopic('academic'), undefined);
});


test('relativeToIso expands SearXNG pubdate values', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    assert.equal(relativeToIso('18 hours ago', now), '2026-11-30T18:00:00.000Z');
    assert.equal(relativeToIso('3 days ago', now), '2026-11-28T12:00:00.000Z');
    assert.equal(relativeToIso('just now', now), '2026-12-01T12:00:00.000Z');
    assert.equal(relativeToIso('2024-12-19T04:52:43', now), '2024-12-19T04:52:43.000Z');
    assert.equal(relativeToIso('not a date', now), undefined);
    // Absolute date wins; relative is the fallback.
    assert.equal(publishedAtOf('2024-12-19T04:52:43', '3 days ago', now), '2024-12-19T04:52:43.000Z');
    assert.equal(publishedAtOf(null, '18 hours ago', now), '2026-11-30T18:00:00.000Z');
});


test('DuckDuckGo is not in the automatic clusters', () => {
    const all = ['duckduckgo', 'bing', 'wikipedia', 'searxng', 'github', 'stackexchange', 'hackernews', 'arxiv'] as const;
    for (const topic of ['general', 'code', 'news', 'academic'] as const) {
        assert.ok(!enginesForTopic(topic, [...all]).includes('duckduckgo'), `${topic} must not auto-route to duckduckgo`);
    }
});


test('wikipediaLangFor routes Devanagari to hi, keeps the default otherwise', () => {
    assert.equal(wikipediaLangFor('आज के करेंट अफेयर्स', 'en'), 'hi');
    assert.equal(wikipediaLangFor('cloudflare workers kv', 'en'), 'en');
    // A configured non-English default is preserved for Latin queries.
    assert.equal(wikipediaLangFor('asyncio tutorial', 'de'), 'de');
});


test('lexical scoring ignores search operators so operator queries are not degraded', () => {
    const query = 'site:docs.python.org asyncio';
    const good = hit('searxng', 'https://docs.python.org/3/library/asyncio.html', 'asyncio — Asynchronous I/O', 'asyncio library reference');
    // Without stripping, site:/docs.python.org: leak into the term set and tank the score.
    assert.ok(lexicalCoverage(query, good) >= 0.99, 'the only real term is asyncio');
    assert.ok(lexicalRelevance(query, good) >= 0.9);
});

test('a quoted phrase is scored as its words, not as one un-matchable token', () => {
    const query = '"model context protocol"';
    const good = hit('searxng', 'https://modelcontextprotocol.io/', 'Model Context Protocol', 'the model context protocol spec');
    assert.ok(lexicalCoverage(query, good) >= 0.99);
});


// --- per-domain resolvers: URL routing is pure and must be exact ---------------
import { siteFor, stackexchangeSite } from '../src/resolverRoutes.ts';

test('siteFor routes only the supported thread/paper/wiki URLs', () => {
    assert.equal(siteFor(new URL('https://stackoverflow.com/questions/11227809')), 'stackexchange');
    assert.equal(siteFor(new URL('https://superuser.com/questions/123/x')), 'stackexchange');
    assert.equal(siteFor(new URL('https://askubuntu.com/questions/9/y')), 'stackexchange');
    assert.equal(siteFor(new URL('https://tex.stackexchange.com/questions/42/z')), 'stackexchange');
    assert.equal(siteFor(new URL('https://arxiv.org/abs/2308.13142')), 'arxiv');
    assert.equal(siteFor(new URL('https://en.wikipedia.org/wiki/GPT-5')), 'wikipedia');
    assert.equal(siteFor(new URL('https://hi.wikipedia.org/wiki/%E0%A4%AD%E0%A4%BE%E0%A4%B0%E0%A4%A4')), 'wikipedia');
    // Not a thread / not an abs page / not an article: no resolver.
    assert.equal(siteFor(new URL('https://stackoverflow.com/users/1/me')), undefined);
    assert.equal(siteFor(new URL('https://arxiv.org/pdf/2308.13142')), undefined);
    assert.equal(siteFor(new URL('https://en.wikipedia.org/w/index.php?title=GPT-5')), undefined);
    assert.equal(siteFor(new URL('https://example.com/questions/1')), undefined);
    assert.equal(siteFor(new URL('ftp://stackoverflow.com/questions/1')), undefined);
});

test('stackexchangeSite maps a host to the API site parameter', () => {
    assert.equal(stackexchangeSite('stackoverflow.com'), 'stackoverflow');
    assert.equal(stackexchangeSite('superuser.com'), 'superuser');
    assert.equal(stackexchangeSite('tex.stackexchange.com'), 'tex');
    assert.equal(stackexchangeSite('askubuntu.com'), 'askubuntu');
});

// --- chunked reads: cursor encode/parse must be exact and reject junk ---------
import { documentId, splitUtf16 } from '../src/docChunk.ts';

test('documentId is stable and changes with the extraction variant', async () => {
    const a = await documentId('https://example.com/x', 'readability|markdown|r');
    const b = await documentId('https://example.com/x', 'readability|markdown|r');
    const c = await documentId('https://example.com/x', 'jina|markdown');
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.match(a, /^[0-9a-f]{64}$/);
});

test('splitUtf16 never cuts a surrogate pair', () => {
    const text = 'a\u{1F600}b\u{1F600}c'; // emoji are surrogate pairs
    const parts = splitUtf16(text, 2);
    for (const part of parts) {
        // A lone surrogate would make encodeURIComponent throw.
        assert.doesNotThrow(() => encodeURIComponent(part));
    }
    assert.equal(parts.join(''), text);
});


// --- circuit breaker is in-memory now (KV writes were exhausting the free tier)
import { CircuitBreaker } from '../src/circuit.ts';

test('circuit breaker opens after the threshold and resets on success', () => {
    CircuitBreaker.reset();
    const breaker = new CircuitBreaker(3, 60);
    assert.equal(breaker.isOpen('bing'), false);
    breaker.recordFailure('bing');
    breaker.recordFailure('bing');
    assert.equal(breaker.isOpen('bing'), false, 'still closed below the threshold');
    breaker.recordFailure('bing');
    assert.equal(breaker.isOpen('bing'), true, 'open at the threshold');
    breaker.recordSuccess('bing');
    assert.equal(breaker.isOpen('bing'), false, 'a success closes it again');
});
