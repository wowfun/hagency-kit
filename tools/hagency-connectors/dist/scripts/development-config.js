import { resolve } from 'node:path';
import { loadConfig } from '../src/instance/index.js';
import { packageRoot } from '../src/platform/resources.js';
export function developmentConfig(file) { return loadConfig(file ?? resolve(packageRoot, 'connectors.development.jsonc')); }
//# sourceMappingURL=development-config.js.map