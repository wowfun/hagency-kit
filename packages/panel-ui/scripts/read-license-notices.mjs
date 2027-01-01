import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

function resolveCorePackageRoot(absPanelRoot) {
  const req = createRequire(join(absPanelRoot, 'package.json'));
  const searchPaths = req.resolve.paths('@pretty-aui/core') ?? [];
  for (const nmDir of searchPaths) {
    const candidateRoot = join(nmDir, '@pretty-aui', 'core');
    const candidatePkg = join(candidateRoot, 'package.json');
    if (existsSync(candidatePkg)) {
      const parsed = JSON.parse(readFileSync(candidatePkg, 'utf8'));
      if (parsed.name === '@pretty-aui/core') return candidateRoot;
    }
  }
  throw new Error(`Unable to locate @pretty-aui/core package root from ${absPanelRoot}`);
}

/**
 * Composes the embedded UI license banner from `@pretty-aui/core/LICENSE`
 * (resolved through `panel-ui/package.json`) and the managed recipe donor
 * attributions in `panel-ui/src/ui/THIRD_PARTY_NOTICES.md`. Fails fatally if
 * either file is missing or empty so donor attributions can never be dropped.
 */
export function readUiLicenseNotices(panelUiRoot) {
  const absPanelRoot = resolve(panelUiRoot);
  const coreRoot = resolveCorePackageRoot(absPanelRoot);
  const coreLicensePath = join(coreRoot, 'LICENSE');
  if (!existsSync(coreLicensePath)) {
    throw new Error(`Missing required @pretty-aui/core LICENSE file: ${coreLicensePath}`);
  }
  const noticesPath = join(absPanelRoot, 'src', 'ui', 'THIRD_PARTY_NOTICES.md');
  if (!existsSync(noticesPath)) {
    throw new Error(`Missing required managed donor notice file: ${noticesPath}`);
  }
  const coreLicense = readFileSync(coreLicensePath, 'utf8').trim();
  const donorNotices = readFileSync(noticesPath, 'utf8').trim();
  if (!coreLicense) {
    throw new Error(`Empty @pretty-aui/core/LICENSE at ${coreLicensePath}`);
  }
  if (!donorNotices) {
    throw new Error(`Empty donor notice file at ${noticesPath}`);
  }
  return {
    coreLicense,
    donorNotices,
    combined: `${coreLicense}\n\n${donorNotices}`,
  };
}
