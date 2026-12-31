import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ConnectorError } from '../contracts/errors.js';
import type { InstanceContext } from '../instance/index.js';
import { packageRoot } from '../platform/resources.js';

export interface PackageRuntime {
  executable: string;
  entry: string;
  workerEntry: string;
}

export function packageRuntime(): PackageRuntime {
  const entry = join(packageRoot, 'dist/src/cli.js');
  const workerEntry = join(packageRoot, 'dist/src/worker.js');
  if (!existsSync(entry) || !existsSync(workerEntry)) {
    throw new ConnectorError(
      'BUILD_REQUIRED',
      'Build the package before creating workers, schedules or installing a Skill',
    );
  }
  return { executable: process.execPath, entry, workerEntry };
}

export function invocation(config: InstanceContext, entry: string, args: string[]): string[] {
  const paths = config.paths;
  return [entry, '--config', paths.configFile, '--data-dir', paths.dataDir, ...args];
}
