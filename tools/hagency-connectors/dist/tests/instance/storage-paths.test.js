import { DateTime } from 'luxon';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setup } from '../../src/app/index.js';
import { instancePaths, loadInstance, userPaths } from '../../src/instance/index.js';
import { openTestInstance as openInstance } from '../support/database.js';
test('XDG defaults, absolute overrides and relative variables follow the specification', () => {
    assert.deepEqual(userPaths({ platform: 'linux', env: {}, home: '/home/用户' }), {
        configDir: '/home/用户/.config/hagency/connectors',
        configFile: '/home/用户/.config/hagency/connectors/connectors.jsonc',
        dataDir: '/home/用户/.local/share/hagency/connectors',
        stateDir: '/home/用户/.local/state/hagency/connectors',
        cacheDir: '/home/用户/.cache/hagency/connectors',
    });
    const paths = userPaths({
        platform: 'darwin',
        env: {
            XDG_CONFIG_HOME: 'relative',
            XDG_DATA_HOME: '/data',
            XDG_STATE_HOME: '',
            XDG_CACHE_HOME: '/cache',
        },
        home: '/Users/a',
    });
    assert.equal(paths.configDir, '/Users/a/.config/hagency/connectors');
    assert.equal(paths.dataDir, '/data/hagency/connectors');
    assert.equal(paths.cacheDir, '/cache/hagency/connectors');
});
test('Windows follows XDG with fully qualified drive and UNC paths only', () => {
    for (const value of ['', 'relative', '/tmp/x', String.raw `\rooted`, 'C:relative']) {
        const paths = userPaths({ platform: 'win32', home: String.raw `C:\Users\a`, env: { XDG_CONFIG_HOME: value, APPDATA: String.raw `D:\Ignored` } });
        assert.equal(paths.configDir, String.raw `C:\Users\a\.config\hagency\connectors`);
    }
    const paths = userPaths({ platform: 'win32', home: String.raw `\\server\share\user`, env: { XDG_DATA_HOME: 'D:/data', XDG_CACHE_HOME: String.raw `\\server\cache\user` } });
    assert.equal(paths.configDir, String.raw `\\server\share\user\.config\hagency\connectors`);
    assert.equal(paths.dataDir, String.raw `D:\data\hagency\connectors`);
    assert.equal(paths.cacheDir, String.raw `\\server\cache\user\hagency\connectors`);
});
test('workspace resolution does not create files and overrides are config-relative', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgcn-paths-'));
    try {
        const paths = instancePaths({ workspace: root, dataDir: '数据' });
        assert.equal(paths.dataDir, join(root, '数据'));
        assert.deepEqual(await readdir(root), []);
        assert.throws(() => instancePaths({ workspace: root, config: join(root, 'a.json') }), /mutually exclusive/);
        await setup({ workspace: root }, { timezone: 'Asia/Shanghai' });
        const loaded = loadInstance({ workspace: root }), store = openInstance(loaded.config, true);
        try {
            assert.equal(store.meta('cutoff'), DateTime.now().setZone('Asia/Shanghai').startOf('day').minus({ days: 7 }).toUTC().toISO());
            assert.equal(store.meta('instanceId'), loaded.config.instanceId);
            assert.equal(loaded.config.sources.find(s => s.id === 'hackernews').selection.dailyLimit, 10);
            assert.deepEqual(loaded.config.retention, { days: 15 });
            assert.equal(loaded.config.feed.directory, undefined);
            assert.deepEqual(loaded.config.relations, { enabled: false });
        }
        finally {
            store.close();
        }
        assert.equal(await readFile(join(loaded.paths.dataDir, '.gitignore'), 'utf8'), '*\n');
        const before = await readFile(loaded.paths.configFile);
        assert.deepEqual(await readFile(loaded.paths.configFile), before);
        await assert.rejects(setup({ workspace: root }), /new instances only/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
//# sourceMappingURL=storage-paths.test.js.map