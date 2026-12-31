import { redact } from '../contracts/errors.js';
import { packageVersion } from '../platform/resources.js';
export function serializeResult({ command, config, runId, state, result, issues, nextActions }, text = false) {
    const envelope = { schemaVersion: 1, packageVersion, command, instance: config ? { instanceId: config.instanceId, ...config.paths } : null, runId, state, result, issues, nextActions };
    return redact(JSON.stringify(envelope, text ? null : undefined, text ? 2 : undefined)) + '\n';
}
//# sourceMappingURL=output.js.map