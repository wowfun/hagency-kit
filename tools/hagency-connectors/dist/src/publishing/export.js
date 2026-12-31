import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generateDirectory } from '../content/index.js';
import { ConnectorError } from '../contracts/errors.js';
import { assertExportDirectory } from '../instance/index.js';
import { ensureSafe } from '../platform/tree.js';
import { checkout } from './checkout.js';
export async function exportTarget(config, store, target, options = {}) {
    if (target && (options.output || options.format))
        throw new ConnectorError('BAD_INPUT', '--target cannot be combined with --output or --format');
    // generateDirectory performs the regular-file walk before writing anything.
    const current = target ? await checkout(config, target, options.signal, { scanPrefix: false }) : undefined;
    const format = target?.format ?? options.format ?? 'markdown';
    const output = current?.prefix ?? resolve(options.output ?? join(config.paths.dataDir, 'exports', 'manual'));
    assertExportDirectory(config.paths, output);
    const topics = current && target?.auxiliaryFiles.includes('config/topics.json')
        ? await ensureSafe(current.root, 'config/topics.json') : join(output, 'topics.json');
    const allocationFile = current && target?.auxiliaryFiles.includes('config/allocation.json')
        ? await ensureSafe(current.root, 'config/allocation.json')
        : current && existsSync(join(current.root, 'config', 'allocation.json'))
            ? await ensureSafe(current.root, 'config/allocation.json')
            : undefined;
    return generateDirectory(config, store, output, format, topics, { ...options, ...(allocationFile ? { allocationFile } : {}) });
}
//# sourceMappingURL=export.js.map