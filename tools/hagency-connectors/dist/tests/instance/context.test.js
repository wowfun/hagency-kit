import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { configSchema } from '../../src/contracts/configuration.js';
import { agentRuntime, configuration, createInstanceContext, instancePaths, withExecutionPolicy } from '../../src/instance/index.js';
import { hash } from '../../src/platform/hash.js';
import { configHash } from '../../src/runs/lifecycle.js';
const settings = () => configSchema.parse({
    version: 3, instanceId: '00000000-0000-4000-8000-000000000001',
    agent: { model: 'fixture/model' }, sources: [],
});
test('instance paths and execution policy survive value copies without identity binding', () => {
    const base = createInstanceContext(settings(), instancePaths({ workspace: join(tmpdir(), 'fdg-context-contract') }));
    const fallback = withExecutionPolicy(base, { fallbackEnabled: true });
    const copied = { ...fallback, storage: { ...fallback.storage }, agent: { ...fallback.agent } };
    assert.equal(agentRuntime(copied).runtimeDirectory, base.paths.agents);
    assert.equal(agentRuntime(copied).fallbackEnabled, true);
    assert.equal(agentRuntime(base).fallbackEnabled, false);
    assert.ok(Object.isFrozen(base) && Object.isFrozen(base.paths) && Object.isFrozen(base.executionPolicy));
});
test('runtime paths and fallback never enter persisted configuration or its original hash', () => {
    const config = settings();
    const first = createInstanceContext(config, instancePaths({ workspace: join(tmpdir(), 'fdg-first') }));
    const second = createInstanceContext(config, instancePaths({ workspace: join(tmpdir(), 'fdg-second') }), { fallbackEnabled: true });
    assert.deepEqual(configuration(first), config);
    assert.equal(configHash(first), hash(config));
    assert.equal(configHash(second), hash(config));
    assert.equal(JSON.stringify(configuration(second)), JSON.stringify(config));
});
// Compile-time boundary checks: fixture SQL is available only through tests/support.
function storageCapabilities(reader, writer) {
    // @ts-expect-error Read sessions cannot mutate metadata.
    reader.setMeta('key', 'value');
    // @ts-expect-error Read repositories cannot cancel a run.
    reader.runs.cancel('run');
    // @ts-expect-error Read repositories cannot remove batch rows.
    reader.batches.remove('batch');
    // @ts-expect-error Retention previews cannot invoke the mutating sweep.
    reader.retention.sweep('cutoff', 'now');
    // @ts-expect-error Application writers cannot prepare raw SQL.
    writer.statement('DELETE FROM items');
    // @ts-expect-error The SQLite connection is private to storage implementations.
    writer.db;
}
void storageCapabilities;
test('retired workspace retention configuration is rejected for both backends', () => {
    for (const backend of ['opencode', 'dsh']) {
        const result = configSchema.safeParse({ ...settings(), agent: { backend, model: 'fixture/model', workspaceRetentionDays: 7 } });
        assert.equal(result.success, false);
        if (!result.success)
            assert.match(result.error.message, /agent\.workspaceRetentionDays was removed/);
    }
});
test('retention covers active selection and observation windows or is disabled', () => {
    const source = {
        id: 'hackernews', name: 'Hacker News', intervalHours: 1,
        streams: [{ id: 'main', routes: [{ id: 'rss', kind: 'feed' }] }],
        selection: { method: 'hn-engagement', updateDays: 30 },
    };
    const config = { ...settings(), observedDays: 12, sources: [source] };
    const invalid = configSchema.safeParse(config);
    assert.equal(invalid.success, false);
    assert.match(invalid.error?.message ?? '', /at least 30 days/);
    for (const days of [0, 30])
        assert.equal(configSchema.safeParse({ ...config, retention: { days } }).success, true);
    const disabledSource = { ...config, sources: [{ ...source, enabled: false }] };
    assert.equal(configSchema.safeParse({ ...disabledSource, retention: { days: 12 } }).success, true);
    assert.equal(configSchema.safeParse({ ...disabledSource, retention: { days: 11 } }).success, false);
});
//# sourceMappingURL=context.test.js.map