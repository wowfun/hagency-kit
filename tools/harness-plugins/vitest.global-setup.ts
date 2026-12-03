import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup(): () => void {
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const previousDisableImplicit = process.env.HAGENCY_DISABLE_IMPLICIT_SEARCH_DIRS;
  const isolatedXdgConfigHome = mkdtempSync(join(tmpdir(), 'hagency-vitest-xdg-'));
  process.env.XDG_CONFIG_HOME = isolatedXdgConfigHome;
  process.env.HAGENCY_DISABLE_IMPLICIT_SEARCH_DIRS = '1';

  return () => {
    if (previousXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previousXdg;
    }
    if (previousDisableImplicit === undefined) {
      delete process.env.HAGENCY_DISABLE_IMPLICIT_SEARCH_DIRS;
    } else {
      process.env.HAGENCY_DISABLE_IMPLICIT_SEARCH_DIRS = previousDisableImplicit;
    }
    rmSync(isolatedXdgConfigHome, { recursive: true, force: true });
  };
}
