import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { readUiLicenseNotices } from '../../panel-ui/scripts/read-license-notices.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(__dirname, '..');
const workspaceRoot = resolve(packageRoot, '..', '..');
const clientSource = join(packageRoot, 'client-src', 'index.ts');
const clientCss = join(packageRoot, 'client-src', 'client.css');
const outputDir = join(packageRoot, 'dist-client');
const { combined: license } = readUiLicenseNotices(join(workspaceRoot, 'packages', 'panel-ui'));

async function buildCss() {
  const result = await build({
    entryPoints: [clientCss],
    bundle: true,
    minify: true,
    write: false,
    platform: 'browser',
    target: 'es2022',
    legalComments: 'none',
  });
  const css = result.outputFiles[0]?.text;
  if (!css) throw new Error('esbuild produced no CSS for the Extra Harness DSH client.');
  return `/*\n${license}\n*/\n${css}`;
}

const css = await buildCss();

const plugin = {
  name: 'extra-harness-css-text',
  setup(buildApi) {
    buildApi.onResolve({ filter: /^virtual:extra-harness-css$/ }, () => ({
      path: 'extra-harness-css',
      namespace: 'extra-harness-css-text',
    }));
    buildApi.onLoad({ filter: /.*/, namespace: 'extra-harness-css-text' }, () => ({
      contents: `export default ${JSON.stringify(css)};`,
      loader: 'js',
    }));
  },
};

const result = await build({
  entryPoints: [clientSource],
  bundle: true,
  minify: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  external: ['react'],
  metafile: true,
  legalComments: 'none',
  plugins: [plugin],
});
for (const output of Object.values(result.metafile.outputs)) {
  for (const dependency of output.imports) {
    if (dependency.external && dependency.path !== 'react') {
      throw new Error('Unsupported DSH client dependency ' + dependency.path);
    }
  }
}
const bundle = result.outputFiles[0]?.text;
if (!bundle) throw new Error('esbuild produced no JavaScript for the Extra Harness DSH client.');

const moduleSource = [
  '/*',
  license,
  '*/',
  `window.__ModuleLoader__.load({`,
  `  id: 'dsh-extra-harness',`,
  `  factory(require) {`,
  `    const module = { exports: {} };`,
  `    const exports = module.exports;`,
  `    (function (module, exports, require) {`,
  bundle,
  `    })(module, exports, require);`,
  `    return module.exports;`,
  `  },`,
  `});`,
  '',
].join('\n');

mkdirSync(outputDir, { recursive: true });
writeFileSync(join(outputDir, 'client.js'), moduleSource, 'utf8');
console.log(`[host-dsh] Built DSH client module (${Buffer.byteLength(moduleSource, 'utf8')} B).`);
