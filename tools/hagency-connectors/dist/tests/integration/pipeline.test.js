import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply as dshPlugin } from '../../src/agent/index.js';
import { acceptedItems, collect } from '../../src/content/index.js';
import { configuration, loadConfig } from '../../src/instance/index.js';
import { Http, HttpError } from '../../src/platform/http/client.js';
import { adapters, parseFeed, parseFollowBuilders, parseProductHunt } from '../../src/sources/index.js';
import { testContext } from '../support/context.js';
import { TestDatabase as Store } from '../support/database.js';
const config = () => testContext({ version: 3, instanceId: '00000000-0000-4000-8000-000000000001', agent: { model: 'deepseek/deepseek-flash' }, sources: [{ id: 'hackernews', name: 'Hacker News', intervalHours: 1, streams: [{ id: 'main', routes: [{ id: 'primary', kind: 'hn-api' }, { id: 'backup', kind: 'feed', url: 'https://example.test/rss' }] }] }] });
const item = (id, overrides = {}) => ({ id, source: 'hackernews', stream: 'main', channel: 'primary', title: 'Title ' + id, text: 'Supplied facts.', url: 'https://example.test/' + id, publishedAt: '2026-09-28T03:00:00.000Z', observedAt: '2026-09-28T12:00:00.000Z', basis: 'published', metrics: { score: 10 }, ...overrides });
const collection = (items, cursor = 'checkpoint') => ({ items, cursor, coverage: { status: 'complete', to: '2026-09-28T12:00:00.000Z', notes: [] } });
test('channel failure retains its cursor and uses the backup; valid empty stops fallback', async () => {
    const store = new Store(':memory:');
    store.setMeta('cutoff', '1970-01-01T00:00:00.000Z');
    try {
        store.saveCollection('hackernews', 'main', 'primary', collection([item('old')], 'old'), '');
        let backupCalls = 0;
        await collect(config(), store, undefined, false, { ...adapters, 'hn-api': async () => { throw new Error('unavailable'); }, feed: async () => { backupCalls++; return collection([item('new', { channel: 'backup' })], 'new'); } });
        assert.equal(backupCalls, 1);
        assert.equal(store.channel('hackernews', 'main', 'primary')?.cursor, 'old');
        assert.equal(store.channel('hackernews', 'main', 'backup')?.cursor, 'new');
        await collect(config(), store, undefined, false, { ...adapters, 'hn-api': async () => collection([]), feed: async () => { throw new Error('must not call'); } });
        assert.equal(store.channel('hackernews', 'main', 'primary')?.status, 'complete');
    }
    finally {
        store.close();
    }
});
test('collection persistence is atomic and deduplicates metric-only updates', () => {
    const store = new Store(':memory:');
    store.setMeta('cutoff', '1970-01-01T00:00:00.000Z');
    try {
        assert.equal(store.saveCollection('hackernews', 'main', 'primary', collection([item('a'), item('a')]), '').newItems, 1);
        assert.equal(store.saveCollection('hackernews', 'other', 'backup', collection([item('a', { metrics: { score: 99 } })]), '').newItems, 0);
        assert.equal(store.items('hackernews').length, 1);
        assert.throws(() => store.saveCollection('hackernews', 'main', 'primary', collection([item('b'), item('bad', { id: undefined })], 'bad'), ''));
        assert.equal(store.items('hackernews').length, 1);
        assert.equal(store.channel('hackernews', 'main', 'primary')?.cursor, 'checkpoint');
    }
    finally {
        store.close();
    }
});
test('excluded accepted identities stay in storage while published records omit them', () => {
    const store = new Store(':memory:');
    try {
        for (const id of ['legacy', 'canonical'])
            store.db.prepare('INSERT INTO feed_summaries VALUES (?,?,?,?,?)').run('producthunt', id, id, JSON.stringify({ item: item(id, { source: 'producthunt' }) }), '2026-10-09T00:00:00Z');
        store.db.prepare('INSERT INTO feed_excluded VALUES (?,?)').run('producthunt', 'legacy');
        assert.deepEqual(acceptedItems(store).map(record => record.item.id), ['canonical']);
        assert.equal(store.db.prepare('SELECT count(*) n FROM feed_summaries').get().n, 2);
    }
    finally {
        store.close();
    }
});
test('resumed collection records its actual attempt time separately from the fixed coverage endpoint', async () => {
    const c = config(), store = new Store(':memory:');
    const rangeEnd = '2026-01-01T00:00:00.000Z';
    const before = Date.now();
    try {
        await collect(c, store, undefined, false, { ...adapters, 'hn-api': async () => ({ items: [], cursor: '', coverage: { status: 'complete', to: rangeEnd, notes: [] } }) });
        const state = store.channel('hackernews', 'main', 'primary');
        assert.ok(Date.parse(state.last_attempt) >= before);
        assert.equal(state.last_success, rangeEnd, 'incremental collection must still start from the covered range');
    }
    finally {
        store.close();
    }
});
test('HTTP recognizes challenge pages, in-memory shared deduplication and rate-limit responses', async () => {
    const store = new Store(':memory:');
    let count = 0;
    try {
        const http = new Http(store, async () => {
            count++;
            return new Response('<rss><channel/></rss>', { headers: { etag: 'v1' } });
        });
        assert.equal((await http.shared('https://example.test/rss')).body, (await http.shared('https://example.test/rss')).body);
        assert.equal(count, 1);
        await assert.rejects(new Http(store, async () => new Response('Verify you are human')).get('https://example.test/block'), HttpError);
        await assert.rejects(new Http(store, async () => new Response('wait', { status: 429, headers: { 'Retry-After': '30' } })).get('https://example.test/rate'), error => error instanceof HttpError && !!error.retryAt && Date.parse(error.retryAt) > Date.now());
    }
    finally {
        store.close();
    }
});
test('a host rate limit defers other streams without issuing another request', async () => {
    const store = new Store(':memory:');
    let requests = 0;
    const http = new Http(store, async (url) => {
        requests++;
        return String(url).includes('limited.test') ? new Response('wait', { status: 429, headers: { 'Retry-After': '120' } }) : new Response('ok');
    });
    try {
        let retryAt;
        await assert.rejects(http.get('https://limited.test/first'), error => {
            if (!(error instanceof HttpError))
                return false;
            retryAt = error.retryAt;
            return !!retryAt;
        });
        await assert.rejects(http.get('https://limited.test/second'), error => error instanceof HttpError && error.retryAt === retryAt);
        assert.equal(requests, 1, 'streams sharing a host must share its cooldown');
        assert.equal((await http.get('https://available.test/feed')).body, 'ok');
        assert.equal(requests, 2);
    }
    finally {
        store.close();
    }
});
test('arXiv first publication, new-only RSS and version-free identity survive normalization', () => {
    const context = { source: 'arxiv', stream: 'cs.AI', channel: 'rss', observedAt: '2026-09-29T00:00:00.000Z' };
    const rss = '<rss xmlns:arxiv="https://arxiv.org"><channel><item><title>A paper</title><link>https://arxiv.org/abs/2609.12345v2</link><pubDate>Mon, 28 Sep 2026 00:00:00 GMT</pubDate><arxiv:announce_type>new</arxiv:announce_type></item><item><title>Replacement</title><link>https://arxiv.org/abs/2609.00001</link><arxiv:announce_type>replace</arxiv:announce_type></item></channel></rss>';
    const result = parseFeed(rss, context);
    assert.equal(result.length, 1);
    assert.equal(result[0]?.id, '2609.12345');
    assert.equal(result[0]?.publishedAt, '2026-09-28T00:00:00.000Z');
    assert.equal(result[0]?.metadata?.announcementDate, true);
    assert.equal(result[0]?.basis, 'published');
    assert.throws(() => parseFeed('<html>Not a feed</html>', context));
});
test('follow-builders reads nested account timelines and rejects unknown feed layouts', () => {
    const context = { source: 'x', stream: 'swyx', channel: 'sample', observedAt: '2026-09-29T12:00:00.000Z' };
    const result = parseFollowBuilders(JSON.stringify({ generatedAt: context.observedAt, x: [{ handle: 'swyx', tweets: [{ id: '1234', text: 'A post', createdAt: context.observedAt, likes: 8 }] }] }), context);
    assert.equal(result.items[0]?.id, '1234');
    assert.equal(result.items[0]?.metrics.score, 8);
    assert.throws(() => parseFollowBuilders(JSON.stringify({ generatedAt: context.observedAt, items: [] }), context));
});
test('online SQLite backup includes WAL state and an active lease excludes another runner', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-backup-')), store = new Store(join(root, 'source.sqlite'));
    store.setMeta('cutoff', '1970-01-01T00:00:00.000Z');
    try {
        store.acquireLease('one');
        assert.throws(() => store.acquireLease('two'));
        store.releaseLease('one');
        store.acquireLease('two');
        store.saveCollection('hackernews', 'main', 'primary', collection([item('a')]), '');
        await store.backup(join(root, 'backup.sqlite'));
        const restored = new Store(join(root, 'backup.sqlite'));
        try {
            assert.equal(restored.items('hackernews')[0]?.id, 'a');
        }
        finally {
            restored.close();
        }
    }
    finally {
        store.close();
        await rm(root, { recursive: true });
    }
});
test('DSH plugin accepts structured artifacts and refuses model-controlled paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-plugin-'));
    let guard = () => '';
    const tools = new Map();
    let ready = false;
    try {
        await writeFile(join(root, 'input.json'), '{"contractVersion":2,"topics":{"version":1,"topics":[]},"items":[]}');
        await writeFile(join(root, 'SKILL.md'), 'trusted skill');
        await dshPlugin({ tools: { guard: fn => { guard = exec => fn({ name: exec.name }); return () => { }; }, register: tool => { tools.set(tool.name, tool); return () => { tools.delete(tool.name); }; } }, provide: () => { ready = true; } }, { directory: root });
        assert.equal(ready, true);
        assert.ok(guard({ name: 'bash' }));
        assert.ok(guard({ name: 'read' }));
        assert.equal(guard({ name: 'hgcn_result' }), undefined);
        assert.match(await tools.get('hgcn_input').execute(), /trusted skill/);
        const result = tools.get('hgcn_result');
        assert.equal(result.parameters.type, 'object');
        assert.equal(result.parameters.additionalProperties, false);
        assert.ok(result.parameters.properties.items);
        assert.equal(result.parameters.properties.json, undefined);
        await assert.rejects(result.execute({ contractVersion: 2, items: [], newTopics: [], path: '/tmp/should-not-write' }), /Unrecognized key/);
        await result.execute({ contractVersion: 2, items: [], newTopics: [] });
        assert.equal(await readFile(join(root, 'result.json'), 'utf8'), '{"contractVersion":2,"items":[],"newTopics":[]}');
        assert.deepEqual((await readdir(root)).sort(), ['SKILL.md', 'input.json', 'result.json']);
    }
    finally {
        await rm(root, { recursive: true });
    }
});
test('JSONC supports comments and trailing commas; JSON stays strict', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-config-'));
    try {
        const body = JSON.stringify(configuration(config())).replace(/}$/, ',}');
        await writeFile(join(root, 'config.jsonc'), '// comment\n' + body);
        assert.equal(loadConfig(join(root, 'config.jsonc')).version, 3);
        await writeFile(join(root, 'config.json'), '// comment\n' + body);
        assert.throws(() => loadConfig(join(root, 'config.json')));
    }
    finally {
        await rm(root, { recursive: true });
    }
});
test('arXiv resumes an interrupted fixed range from its committed page without losing earlier items', async () => {
    const c = testContext({ version: 3, instanceId: '00000000-0000-4000-8000-000000000001', agent: { model: 'deepseek/deepseek-flash' }, sources: [{ id: 'arxiv', name: 'arXiv', intervalHours: 6, streams: [{ id: 'cs.AI', routes: [{ id: 'atom', kind: 'arxiv-api' }] }] }] }), source = c.sources[0], stream = source.streams[0], channel = stream.routes[0], store = new Store(':memory:');
    store.setMeta('cutoff', '1970-01-01T00:00:00.000Z');
    const now = '2026-09-29T12:00:00.000Z', since = '2026-09-22T12:00:00.000Z';
    const page = (id) => `<feed><totalResults>2</totalResults><entry><id>${id}</id><title>LLM paper</title><link href="https://arxiv.org/abs/2609.${id}"/><published>2026-09-28T00:00:00Z</published></entry></feed>`;
    let calls = 0;
    const http = new Http(store);
    http.get = async (url) => { if (calls++)
        throw new Error('connection lost'); return { url, body: page(1), status: 200, headers: {}, fetchedAt: now }; };
    try {
        const first = await adapters['arxiv-api']({ source, stream, channel, store, http, now, since });
        assert.equal(first.coverage.status, 'partial');
        assert.equal(first.items.length, 1);
        store.saveCollection(source.id, stream.id, channel.id, first, now);
        http.get = async (url) => { assert.match(url, /start=1&/); assert.match(decodeURIComponent(url), /202609221200 TO 202609291200/); return { url, body: page(2), status: 200, headers: {}, fetchedAt: now }; };
        const second = await adapters['arxiv-api']({ source, stream, channel, store, http, now: '2026-09-30T12:00:00.000Z', since: now });
        store.saveCollection(source.id, stream.id, channel.id, second, now);
        assert.equal(second.coverage.status, 'complete');
        assert.equal(second.cursor, '');
        assert.equal(store.items('arxiv').length, 2);
    }
    finally {
        store.close();
    }
});
test('arXiv offsets count scanned entries including entirely filtered pages', async () => {
    const c = testContext({ version: 3, instanceId: '00000000-0000-4000-8000-000000000001', agent: { model: 'test/model' }, sources: [{ id: 'arxiv', name: 'arXiv', intervalHours: 6, streams: [{ id: 'cs.AI', routes: [{ id: 'atom', kind: 'arxiv-api' }] }] }] });
    const source = c.sources[0], stream = source.streams[0], channel = stream.routes[0], store = new Store(':memory:'), http = new Http(store), offsets = [];
    const now = '2026-10-29T12:00:00Z';
    http.get = async (url) => {
        const start = Number(new URL(url).searchParams.get('start'));
        offsets.push(start);
        assert.ok(offsets.length <= 3, 'pagination must make forward progress');
        const kinds = start === 0 ? ['replace', 'cross'] : start === 2 ? ['new', 'replace'] : ['new'];
        return { url, body: `<feed><totalResults>5</totalResults>${kinds.map((kind, i) => `<entry><announce_type>${kind}</announce_type><id>${start + i}</id><title>Paper</title><link href="https://arxiv.org/abs/${start + i}"/><published>2026-10-28T00:00:00Z</published></entry>`).join('')}</feed>`, status: 200, headers: {}, fetchedAt: now };
    };
    try {
        const result = await adapters['arxiv-api']({ source, stream, channel, store, http, now, since: '2026-10-20T00:00:00Z' });
        assert.deepEqual(offsets, [0, 2, 4]);
        assert.equal(result.items.length, 2);
        assert.equal(result.coverage.status, 'complete');
        assert.equal(result.cursor, '');
    }
    finally {
        store.close();
    }
});
test('Claude article discovery recognizes current resources paths while keeping a same-origin boundary', async () => {
    const config = testContext({ version: 3, instanceId: '00000000-0000-4000-8000-000000000001', agent: { model: 'deepseek/deepseek-flash' }, sources: [{ id: 'anthropic', name: 'Anthropic', intervalHours: 6, streams: [{ id: 'blog', routes: [{ id: 'list', kind: 'anthropic-html', url: 'https://claude.com/blog' }] }] }] });
    const source = config.sources[0], stream = source.streams[0], channel = stream.routes[0], store = new Store(':memory:'), http = new Http(store), requests = [];
    const now = '2026-10-09T14:00:00Z';
    http.page = async (url) => {
        requests.push(url);
        return { url, status: 200, headers: {}, fetchedAt: now, body: url.endsWith('/blog') ? '<main><a href="/resources/articles/current">Current</a><a href="https://evil.test/resources/articles/foreign">Other</a><a href="/resources/guides/guide">Guide</a></main>' : '<meta property="og:type" content="article"><main><h1>Current article</h1><time datetime="2026-10-09T00:00:00Z">October 9</time><article><p>Supplied evidence</p></article></main>' };
    };
    try {
        const result = await adapters['anthropic-html']({ source, stream, channel, store, http, now, since: '2026-10-08T16:00:00Z' });
        assert.equal(result.items.length, 1);
        assert.equal(result.items[0]?.url, 'https://claude.com/resources/articles/current');
        assert.equal(result.items[0]?.basis, 'published');
        assert.deepEqual(requests, ['https://claude.com/blog', 'https://claude.com/resources/articles/current']);
    }
    finally {
        store.close();
    }
});
test('Product Hunt collection includes the current source-local day and marks its ranking provisional', async () => {
    const config = testContext({ version: 3, instanceId: '00000000-0000-4000-8000-000000000001', agent: { model: 'deepseek/deepseek-flash' }, sources: [{ id: 'producthunt', name: 'Product Hunt', intervalHours: 6, timezone: 'America/Los_Angeles', streams: [{ id: 'daily', routes: [{ id: 'leaderboard', kind: 'ph-html' }] }] }] });
    const source = config.sources[0], stream = source.streams[0], channel = stream.routes[0], store = new Store(':memory:');
    const now = '2026-10-09T14:00:00Z', requested = [];
    const http = new Http(store);
    http.page = async (url) => { requested.push(url); return { url, body: '<section><div><a href="/products/today">Today</a></div><button data-test="vote-button">20</button></section>', status: 200, fetchedAt: now, headers: {} }; };
    try {
        const result = await adapters['ph-html']({ source, stream, channel, store, http, now, since: '2026-10-09T00:00:00-07:00' });
        assert.equal(requested.length, 1, 'a same-day range must issue a request rather than report a completed empty collection');
        assert.ok(requested[0]?.endsWith('/2026/10/9'));
        assert.equal(result.items[0]?.publishedAt, '2026-10-09T07:00:00.000Z');
        assert.equal(result.coverage.status, 'partial');
        assert.match(result.coverage.notes.join(' '), /still in progress/);
        const currentPage = http.page;
        http.page = async (url) => { if (url.endsWith('/2026/10/8'))
            throw new Error('Historical leaderboard unavailable'); return currentPage(url); };
        const overlapping = await adapters['ph-html']({ source, stream, channel, store, http, now, since: '2026-10-09T00:00:00+08:00' });
        assert.equal(overlapping.items.length, 1, 'a prior-day failure must not prevent fetching the current day');
        assert.equal(overlapping.items[0]?.publishedAt, '2026-10-09T07:00:00.000Z');
        assert.equal(overlapping.coverage.status, 'partial');
        assert.match(overlapping.coverage.notes.join(' '), /2026-10-08.*Historical leaderboard unavailable/);
    }
    finally {
        store.close();
    }
});
test('dated Product Hunt cards retain their own votes and tagline; Reddit boilerplate is not article text', () => {
    const context = { source: 'producthunt', stream: 'daily', channel: 'leaderboard', observedAt: '2026-09-29T12:00:00Z' };
    const result = parseProductHunt('<section><div><span><a href="/products/test">1. Test</a></span><span>A provided tagline</span></div><button data-test="vote-button"><p>572</p></button></section>', context, '2026-09-28');
    assert.equal(result[0]?.text, 'A provided tagline');
    assert.equal(result[0]?.metrics.votes, 572);
    assert.equal(result[0]?.metadata?.leaderboardDate, '2026-09-28');
    const feed = '<feed><entry><id>id</id><title>Only title</title><link href="https://reddit.com/r/test/comments/123"/><content>&lt;span&gt;submitted by user&lt;/span&gt; [link] [comments]</content></entry></feed>';
    assert.equal(parseFeed(feed, { ...context, source: 'reddit' })[0]?.text, '');
});
test('Product Hunt native Post IDs align leaderboard and Atom identity without executing serialized code', () => {
    const context = { source: 'producthunt', stream: 'daily', channel: 'leaderboard', timezone: 'America/Los_Angeles', observedAt: '2026-10-09T14:00:00Z' };
    const card = '<section><a href="/products/test">Test</a><button data-test="vote-button">20</button></section>';
    const state = { rehydrate: { feed: { data: { __typename: 'Post', id: '123', featuredAt: '2026-10-09T00:01:00-07:00', product: { slug: 'test' } } } } };
    const serialized = '<script>(window[Symbol.for("ApolloSSRDataTransport")] ??= []).push(' + JSON.stringify(state).replace('"feed":', '"missing":undefined,"feed":') + ')</script>';
    const result = parseProductHunt(card + serialized, context, '2026-10-09');
    assert.equal(result[0]?.id, 'tag:www.producthunt.com,2005:Post/123');
    assert.equal(result[0]?.metadata?.legacyId, '/products/test');
    assert.equal(result[0]?.metadata?.nativePostId, '123');
    assert.equal(parseProductHunt(card + serialized, context, '2026-10-08')[0]?.id, '/products/test', 'another launch day must not alias the current Post ID');
    assert.equal(parseProductHunt(card + '<script>(window[Symbol.for("ApolloSSRDataTransport")] ??= []).push({bad:process.exit(1)})</script>', context, '2026-10-09')[0]?.id, '/products/test');
});
test('official discovery budgets count unseen identities and explicitly identify undated first observations', async () => {
    const c = testContext({ version: 3, instanceId: '00000000-0000-4000-8000-000000000001', agent: { model: 'deepseek/deepseek-flash' }, sources: [{ id: 'anthropic', name: 'Anthropic', intervalHours: 6, streams: [{ id: 'news', routes: [{ id: 'list', kind: 'anthropic-html', url: 'https://www.anthropic.com/news' }] }] }] });
    const source = c.sources[0], stream = source.streams[0], channel = stream.routes[0], store = new Store(':memory:'), http = new Http(store), now = '2026-10-10T00:00:00.000Z';
    const urls = Array.from({ length: 61 }, (_, i) => 'https://www.anthropic.com/news/item-' + i), requests = [];
    store.setMeta('cutoff', '2026-10-05T00:00:00.000Z');
    try {
        for (const url of urls.slice(0, 59))
            store.saveCollection(source.id, stream.id, channel.id, { coverage: { status: 'complete', to: now, notes: [] }, items: [item(url, { source: source.id, url, publishedAt: now })] }, '');
        http.page = async (url) => { requests.push(url); if (url === channel.url)
            return { url, status: 200, headers: {}, fetchedAt: now, body: urls.map(url => '<a href="' + url + '">Article</a>').join('') }; if (url === urls[59])
            return { url, status: 200, headers: {}, fetchedAt: now, body: '<meta property="og:type" content="article"><article><h1>Historical article</h1><time datetime="2025-01-01T00:00:00Z">2025</time><p>Old facts.</p></article>' }; return { url, status: 200, headers: {}, fetchedAt: now, body: '<meta property="og:type" content="article"><article><h1>Undated article</h1><p>Source facts.</p></article>' }; };
        const result = await adapters['anthropic-html']({ source, stream, channel, store, http, now, since: now });
        assert.deepEqual(requests, [channel.url, urls[59], urls[60]]);
        assert.equal(result.items.length, 1);
        assert.equal(result.items[0]?.url, urls[60]);
        assert.equal(result.items[0]?.basis, 'observed');
        assert.equal(result.items[0]?.publishedAt, now);
        assert.deepEqual(store.sources.discoveryCheck(source.id, stream.id, urls[59]), { reason: 'before-cutoff', checked_at: now });
        store.saveCollection(source.id, stream.id, channel.id, result, '');
        requests.length = 0;
        await adapters['anthropic-html']({ source, stream, channel, store, http, now: '2026-10-25T00:00:00.000Z', since: now });
        assert.deepEqual(requests, [channel.url], 'before-cutoff skips are permanent and not re-fetched after 7 days');
        assert.match(result.coverage.notes.join(' '), /first observation/);
        assert.ok(!result.coverage.notes.join(' ').includes('Discovery budget'));
    }
    finally {
        store.close();
    }
});
test('Product Hunt long ranges are bounded and resume their fixed dates without omitting pages', async () => {
    const c = testContext({ version: 3, instanceId: '00000000-0000-4000-8000-000000000001', agent: { model: 'deepseek/deepseek-flash' }, sources: [{ id: 'producthunt', name: 'Product Hunt', timezone: 'America/Los_Angeles', intervalHours: 6, streams: [{ id: 'daily', routes: [{ id: 'leaderboard', kind: 'ph-html' }] }] }] }), source = c.sources[0], stream = source.streams[0], channel = stream.routes[0], store = new Store(':memory:'), http = new Http(store), urls = [];
    http.page = async (url) => { urls.push(url); return { url, status: 200, headers: {}, fetchedAt: '2026-10-10T14:00:00Z', body: '<section><a href="/products/test">Test</a><button data-test="vote-button">1</button></section>' }; };
    try {
        const context = { source, stream, channel, store, http, now: '2026-10-10T14:00:00Z', since: '2026-09-01T07:00:00Z' };
        let result = await adapters['ph-html'](context);
        assert.equal(urls.length, 7);
        assert.match(result.coverage.notes.join(' '), /continues/);
        while (result.cursor) {
            store.saveCollection(source.id, stream.id, channel.id, result, '');
            const count = urls.length;
            result = await adapters['ph-html']({ ...context, now: '2026-10-11T14:00:00Z' });
            assert.ok(urls.length - count <= 7);
            assert.equal(result.coverage.to, context.now);
        }
        assert.equal(urls.length, 40);
        assert.equal(new Set(urls).size, 40);
        assert.ok(urls.at(-1)?.endsWith('/2026/10/10'));
        assert.ok(!result.coverage.notes.join(' ').includes('current source-local day'), 'the original range ended before the resumed current day');
    }
    finally {
        store.close();
    }
});
test('HTML respects robots rules and large real-style escaped RSS is bounded without accepting DTDs', async () => {
    const store = new Store(':memory:');
    let requests = 0;
    try {
        const http = new Http(store, async () => { requests++; return new Response('User-agent: *\nDisallow: /private\nAllow: /news'); });
        await assert.rejects(http.page('https://example.test/private'), /robots.txt disallows/);
        assert.equal(requests, 1);
        const content = '&lt;p&gt;Supplied fact&lt;/p&gt;'.repeat(1200);
        const xml = '<feed><entry><id>large</id><title>A title</title><link href="https://example.test"/><content>' + content + '</content></entry></feed>';
        assert.ok(parseFeed(xml, { source: 'openai', stream: 'news', channel: 'rss', observedAt: '2026-09-29T00:00:00Z' })[0]?.text.includes('Supplied fact'));
        assert.throws(() => parseFeed('<!DOCTYPE feed [<!ENTITY x "large">]><feed/>', { source: 'openai', stream: 'news', channel: 'rss', observedAt: '' }), /DTD/);
    }
    finally {
        store.close();
    }
});
//# sourceMappingURL=pipeline.test.js.map