// Build script: bundles the extension host, the webview, and the MCP server,
// and copies KaTeX assets into media/.
//
// Usage:
//   node scripts/build.mjs              # development build
//   node scripts/build.mjs --watch      # watch mode
//   node scripts/build.mjs --production # minified build
import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outdir = path.join(root, 'dist');
const mediaDir = path.join(root, 'media');
const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

fs.mkdirSync(outdir, { recursive: true });
fs.mkdirSync(mediaDir, { recursive: true });

/** Copy KaTeX CSS + fonts into media/ so the webview can load them via webview.asWebviewUri. */
function copyKatexAssets() {
  const katexDist = path.join(root, 'node_modules', 'katex', 'dist');
  fs.copyFileSync(path.join(katexDist, 'katex.min.css'), path.join(mediaDir, 'katex.min.css'));
  const fontsSrc = path.join(katexDist, 'fonts');
  const fontsDst = path.join(mediaDir, 'fonts');
  fs.mkdirSync(fontsDst, { recursive: true });
  let copied = 0;
  for (const name of fs.readdirSync(fontsSrc)) {
    if (!/\.(woff2?|ttf)$/.test(name)) continue;
    fs.copyFileSync(path.join(fontsSrc, name), path.join(fontsDst, name));
    copied++;
  }
  return copied;
}

const sharedNode = {
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  sourcemap: production ? false : 'inline',
  minify: production,
  logLevel: 'info',
  external: ['vscode'],
};

const extensionOptions = {
  ...sharedNode,
  entryPoints: [path.join(root, 'src', 'extension.ts')],
  outfile: path.join(outdir, 'extension.js'),
};

const mcpOptions = {
  ...sharedNode,
  entryPoints: [path.join(root, 'src', 'mcp-server.ts')],
  outfile: path.join(outdir, 'mcp-server.js'),
  banner: { js: '#!/usr/bin/env node' },
  external: [],
};

const webviewOptions = {
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  sourcemap: production ? false : 'inline',
  minify: production,
  logLevel: 'info',
  entryPoints: [path.join(root, 'webview', 'pagebeacon.ts')],
  outfile: path.join(mediaDir, 'webview.js'),
  define: { 'process.env.NODE_ENV': JSON.stringify(production ? 'production' : 'development') },
};

const fontsCopied = copyKatexAssets();
console.log(`[build] copied KaTeX CSS and ${fontsCopied} font files into media/`);

if (watch) {
  const contexts = await Promise.all([
    esbuild.context(extensionOptions),
    esbuild.context(mcpOptions),
    esbuild.context(webviewOptions),
  ]);
  await Promise.all(contexts.map((c) => c.watch()));
  console.log('[build] watching…');
} else {
  await Promise.all([esbuild.build(extensionOptions), esbuild.build(mcpOptions), esbuild.build(webviewOptions)]);
  // Make the MCP server entry point executable.
  try {
    fs.chmodSync(path.join(outdir, 'mcp-server.js'), 0o755);
  } catch {
    /* ignore */
  }
  console.log('[build] done');
}
