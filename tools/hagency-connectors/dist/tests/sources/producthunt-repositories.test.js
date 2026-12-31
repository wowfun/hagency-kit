import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { acceptedItems, summarize, writeSite } from '../../src/content/index.js';
import { Http } from '../../src/platform/http/client.js';
import { enrichItem, parseProductHuntRepository, productHuntPage, repositoryUrl } from '../../src/sources/index.js';
import { testContext } from '../support/context.js';
import { TestDatabase as Store } from '../support/database.js';
const pageUrl = 'https://www.producthunt.com/products/test';
const repo = 'https://github.com/maker/test';
const item = { source: 'producthunt', stream: 'daily', channel: 'leaderboard', id: '123', title: 'Test', text: 'Provided facts.', url: pageUrl, observedAt: '2026-10-09T12:00:00Z', publishedAt: '2026-10-09T07:00:00Z', basis: 'leaderboard', metrics: {} };
const transport = (nodes) => '<script>(window[Symbol.for("ApolloSSRDataTransport")] ??= []).push(' + JSON.stringify({ rehydrate: nodes }) + ')</script>';
const product = (githubUrl = repo) => ({ __typename: 'Product', id: '456', slug: 'test', githubUrl });
test('repository URLs retain actual repository roots and reject profiles, unrelated routes and unsafe URLs', () => {
    assert.equal(repositoryUrl(repo + '.git/?ref=producthunt#readme'), repo);
    assert.equal(repositoryUrl('https://gitlab.com/group/subgroup/repo'), 'https://gitlab.com/group/subgroup/repo');
    assert.equal(repositoryUrl('https://codeberg.org/maker/repo'), 'https://codeberg.org/maker/repo');
    assert.equal(repositoryUrl('https://bitbucket.org/maker/repo/'), 'https://bitbucket.org/maker/repo');
    for (const value of [undefined, 'javascript:alert(1)', 'https://user:secret@github.com/maker/repo', 'https://github.com/maker', 'https://github.com/topics/ai', 'https://github.com/sponsors/maker', repo + '/issues/1', 'https://github.com/maker/.git', 'https://github.com.evil.test/maker/repo', 'https://gitlab.com/group/repo/-/issues'])
        assert.equal(repositoryUrl(value), undefined, String(value));
    assert.ok(productHuntPage(pageUrl + '?ref=feed'));
    assert.ok(!productHuntPage('https://www.producthunt.com.evil.test/products/test'));
});
test('only the requested Product Hunt product or its linked Post supplies the repository', () => {
    const other = { __typename: 'Product', id: '999', slug: 'other', githubUrl: 'https://github.com/other/project' };
    const body = transport([product(), other, { __typename: 'Comment', body: repo }]) + '<a href="https://github.com/another/repo">Comment link</a>';
    assert.equal(parseProductHuntRepository(body, pageUrl).repoUrl, repo);
    assert.deepEqual(parseProductHuntRepository(transport([product(null), other]), pageUrl), { matched: true });
    assert.deepEqual(parseProductHuntRepository(transport([other]), pageUrl), { matched: false });
    assert.equal(parseProductHuntRepository(transport([{ __typename: 'Post', slug: 'launch', product: { id: '456' } }, product()]), 'https://www.producthunt.com/posts/launch').repoUrl, repo);
    assert.equal(parseProductHuntRepository(transport([{ ...product(null), primaryLink: { url: repo + '?ref=producthunt' } }]), pageUrl).repoUrl, repo);
    assert.equal(parseProductHuntRepository(transport([product(), { ...product(), githubUrl: 'https://github.com/maker/another' }]), pageUrl).repoUrl, undefined, 'conflicting explicit repositories are not guessed');
    assert.equal(parseProductHuntRepository(transport([{ ...product(), githubUrl: 'https://github.com/maker' }]), pageUrl).repoUrl, undefined);
    const serialized = transport([product()]).replace('"rehydrate":', '"absent":undefined,"text":"undefined","rehydrate":');
    assert.equal(parseProductHuntRepository(serialized, pageUrl).repoUrl, repo);
    assert.deepEqual(parseProductHuntRepository('<script>(window[Symbol.for("ApolloSSRDataTransport")] ??= []).push({bad:process.exit(1)})</script>', pageUrl), { matched: false });
});
test('Product Hunt enrichment reuses positive and absent repository metadata TTLs and preserves verified evidence on failed refresh', async () => {
    const store = new Store(':memory:');
    let requests = 0;
    let mode = 'repo';
    const http = new Http(store, async (url) => {
        requests++;
        if (String(url).endsWith('/robots.txt'))
            return new Response('User-agent: *\nAllow: /', { status: 200 });
        if (mode === 'fail')
            return new Response('Forbidden', { status: 403 });
        return new Response(transport([product(mode === 'repo' ? repo : null)]), { status: 200 });
    });
    try {
        const t0 = new Date().toISOString();
        const enriched = await enrichItem(item, store, http, false, t0);
        assert.equal(enriched.repoUrl, repo);
        assert.equal(requests, 2);
        store.db.prepare('INSERT INTO feed_summaries VALUES (?,?,?,?,?)').run(item.source, item.id, 'key', JSON.stringify({ item: enriched }), item.observedAt);
        const cached = await enrichItem(item, store, http, false, new Date().toISOString());
        assert.equal(cached.repoUrl, repo);
        assert.equal(requests, 2);
        assert.equal(cached.metadata?.repositoryLastAttemptAt, undefined, 'a TTL hit does not invent a network attempt');
        mode = 'fail';
        const t1 = new Date(Date.now() + 1000).toISOString();
        const retained = await enrichItem(item, store, http, true, t1);
        assert.equal(retained.repoUrl, repo);
        assert.match(String(retained.metadata?.repositoryError), /403/);
        assert.equal(retained.metadata?.repositoryCheckedAt, enriched.metadata?.repositoryCheckedAt);
        assert.ok(Date.parse(String(retained.metadata?.repositoryLastAttemptAt)) >= Date.parse(String(enriched.metadata?.repositoryCheckedAt)));
        mode = 'absent';
        const t2 = new Date(Date.now() + 2000).toISOString();
        const removed = await enrichItem(enriched, store, http, true, t2);
        assert.equal(removed.repoUrl, undefined, 'an explicit removal is reflected');
        store.db.prepare('UPDATE feed_summaries SET accepted=? WHERE source=? AND id=?').run(JSON.stringify({ item: removed }), item.source, item.id);
        const before = requests;
        await enrichItem(item, store, http, false, new Date(Date.now() + 3000).toISOString());
        assert.equal(requests, before, 'an absent repository is cached too');
        assert.deepEqual(await enrichItem({ ...item, url: 'https://untrusted.test/products/test' }, store, http), { ...item, url: 'https://untrusted.test/products/test' });
        assert.equal(requests, before);
        const signal = AbortSignal.abort(new Error('Cancelled'));
        await assert.rejects(enrichItem(item, store, new Http(store, undefined, signal), true), /Cancelled/);
    }
    finally {
        store.close();
    }
});
test('a repository update reaches both frontmatters without another summary call or changing item paths', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-09T13:00:00Z') });
    const directory = await mkdtemp(join(tmpdir(), 'feedgarden-ph-repo-'));
    const store = new Store(':memory:');
    let calls = 0;
    let currentRepo = null;
    t.mock.method(Http.prototype, 'page', async (url) => ({
        url, status: 200, fetchedAt: new Date().toISOString(), headers: {}, body: transport([product(currentRepo)]),
    }));
    try {
        const topics = { version: 1, topics: [{ id: 'coding', name: { en: 'Coding', 'zh-CN': '编程' }, description: 'Tools', aliases: [], deprecated: false }] };
        await writeFile(join(directory, 'topics.json'), JSON.stringify(topics));
        const contentDir = join(directory, 'content');
        const config = testContext({ version: 3, instanceId: '00000000-0000-4000-8000-000000000001', storage: { dataDir: directory }, feed: { directory: contentDir, topics: join(directory, 'topics.json') }, agent: { model: 'deepseek/deepseek-flash' }, sources: [{ id: item.source, name: 'Product Hunt', timezone: 'America/Los_Angeles', intervalHours: 6, streams: [{ id: item.stream, routes: [{ id: item.channel, kind: 'ph-html' }] }] }] });
        store.setMeta('cutoff', '2026-10-09T00:00:00Z');
        store.saveCollection(item.source, item.stream, item.channel, { items: [item], coverage: { status: 'complete', to: item.observedAt, notes: [] } }, '');
        const generator = async (_agent, input, _repair, workspace) => {
            calls++;
            return { output: { contractVersion: 2, newTopics: [], items: input.items.map(i => ({ source: i.source, id: i.id, topics: ['coding'], en: { title: i.title, summary: i.text }, 'zh-CN': { title: '测试', summary: '提供的事实。' } })) }, directory: workspace, events: [], usage: [] };
        };
        await summarize(config, store, {}, generator);
        await writeSite(config, store);
        const relative = 'producthunt/2026-10/09/item-1.md';
        const before = await readFile(join(contentDir, relative), 'utf8');
        assert.ok(!before.includes('repo_url:'));
        const copy = acceptedItems(store)[0].copy;
        currentRepo = repo;
        assert.equal((await summarize(config, store, {}, generator, new Date(Date.now() + 6 * 3600_000 + 1).toISOString())).generated, 0);
        await writeSite(config, store);
        assert.equal(calls, 1);
        assert.deepEqual(acceptedItems(store)[0].copy, copy);
        for (const prefix of ['', '_translations/zh-CN/']) {
            const markdown = await readFile(join(contentDir, prefix, relative), 'utf8');
            const frontmatter = parse(markdown.split('---')[1]);
            assert.equal(frontmatter.repo_url, repo);
            assert.equal(frontmatter.source_url, pageUrl);
            assert.deepEqual(frontmatter.tags, ['source/producthunt', 'topics/coding']);
        }
        const after = await readFile(join(contentDir, relative), 'utf8');
        assert.equal(after.replace('repo_url: "' + repo + '"\n', ''), before);
    }
    finally {
        t.mock.restoreAll();
        store.close();
        await rm(directory, { recursive: true, force: true });
    }
});
//# sourceMappingURL=producthunt-repositories.test.js.map