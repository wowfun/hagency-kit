import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setup } from '../../src/app/index.js';
import { generateDirectory, loadAllocation, mergeAllocationMonotonic, } from '../../src/content/index.js';
import { loadInstance } from '../../src/instance/index.js';
import { openTestInstance } from '../support/database.js';
test('mergeAllocationMonotonic preserves watermarks and permanent tombstones monotonically', () => {
    const prev = {
        version: 1,
        policy: 'append-only-monotonic',
        maxItemNumbers: { 'reddit/2026-10/09': 329 },
        liveIdentities: {
            '["reddit","t3_live1"]': ['reddit/2026-10/09/item-312.md'],
            '["reddit","t3_removed_later"]': ['reddit/2026-10/09/item-311.md'],
        },
        tombstoneIdentities: {
            '["reddit","t3_deleted329"]': ['reddit/2026-10/09/item-329.md'],
        },
        livePaths: ['reddit/2026-10/09/item-311.md', 'reddit/2026-10/09/item-312.md'],
        deletedPaths: ['reddit/2026-10/09/item-329.md'],
    };
    // Even if observed disk max is only 312, watermark 329 must not decrease,
    // and missing live item moves into permanent tombstoneIdentities.
    const next = mergeAllocationMonotonic(prev, new Map([['reddit/2026-10/09', 312]]), new Set(['reddit/2026-10/09/item-312.md']), new Map([['reddit/2026-10/09/item-312.md', '["reddit","t3_live1"]']]));
    assert.equal(next.maxItemNumbers['reddit/2026-10/09'], 329);
    assert.deepEqual(next.liveIdentities, {
        '["reddit","t3_live1"]': ['reddit/2026-10/09/item-312.md'],
    });
    assert.deepEqual(next.tombstoneIdentities, {
        '["reddit","t3_deleted329"]': ['reddit/2026-10/09/item-329.md'],
        '["reddit","t3_removed_later"]': ['reddit/2026-10/09/item-311.md'],
    });
});
test('empty-DB export preserves _recommendations.json and leaves seeded allocation.json byte-identical', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgcn-alloc-test-'));
    try {
        const ws = join(root, 'ws');
        const site = join(root, 'site');
        await mkdir(ws, { recursive: true });
        await mkdir(join(site, 'content/reddit/2026-10/09'), { recursive: true });
        await mkdir(join(site, 'content/_translations/zh-CN/reddit/2026-10/09'), { recursive: true });
        await mkdir(join(site, 'config'), { recursive: true });
        await setup({ workspace: ws }, { timezone: 'Asia/Shanghai' });
        const loaded = loadInstance({ workspace: ws });
        const store = openTestInstance(loaded.config, false);
        try {
            const md = [
                '---',
                'publish: true',
                'content_type: "post"',
                'title: "Existing post"',
                'date: "2026-10-09T08:00:00.000Z"',
                'feed_source: "reddit"',
                'feed_source_id: "t3_live312"',
                'source_url: "https://www.reddit.com/r/LocalLLaMA/comments/live312/test/"',
                'tags: ["source/reddit","topics/coding"]',
                '---',
                '',
                'Body text.',
                '',
            ].join('\n');
            await writeFile(join(site, 'content/reddit/2026-10/09/item-312.md'), md);
            await writeFile(join(site, 'content/_translations/zh-CN/reddit/2026-10/09/item-312.md'), md);
            const recJson = JSON.stringify({
                version: 1,
                items: {
                    'reddit/2026-10/09/item-312.md': [
                        { path: 'reddit/2026-10/09/item-310.md', expires_at: '2099-01-01T00:00:00.000Z' },
                    ],
                },
            }, null, 2) + '\n';
            await writeFile(join(site, 'content/_recommendations.json'), recJson);
            await writeFile(join(site, 'config/topics.json'), await readFile(loaded.config.feed.topics, 'utf8'));
            const allocPath = join(site, 'config/allocation.json');
            const allocSeed = JSON.stringify({
                version: 1,
                policy: 'append-only-monotonic',
                maxItemNumbers: { 'reddit/2026-10/09': 329 },
                liveIdentities: {
                    '["reddit","t3_live312"]': ['reddit/2026-10/09/item-312.md'],
                },
                tombstoneIdentities: {
                    '["reddit","t3_deleted329"]': ['reddit/2026-10/09/item-329.md'],
                },
                livePaths: ['reddit/2026-10/09/item-312.md'],
                deletedPaths: ['reddit/2026-10/09/item-329.md'],
            }, null, 2) + '\n';
            await writeFile(allocPath, allocSeed);
            await generateDirectory(loaded.config, store, join(site, 'content'), 'jekyll', join(site, 'config/topics.json'), { allocationFile: allocPath });
            // Existing _recommendations.json must NOT be wiped by empty DB!
            assert.equal(await readFile(join(site, 'content/_recommendations.json'), 'utf8'), recJson);
            // Seeded allocation.json must remain byte-for-byte unchanged when 0 new items are added!
            assert.equal(await readFile(allocPath, 'utf8'), allocSeed);
            const parsed = await loadAllocation(allocPath);
            assert.equal(parsed.maxItemNumbers['reddit/2026-10/09'], 329);
        }
        finally {
            store.close();
        }
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
//# sourceMappingURL=allocation-contract.test.js.map