// Smoke test: load the webview HTML produced by the extension in headless Chrome.
// Converts vscode-resource:// URIs into local file:// URIs so the real HTML, CSS,
// CSP, script tag and KaTeX font loading path are exercised together.
import { chromium } from 'playwright-core';
import Module, { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

let failures = 0;
const check = (cond, msg) => {
  if (!cond) {
    failures++;
    console.error('FAIL:', msg);
  } else {
    console.log('ok  :', msg);
  }
};

// ---- capture the webview HTML from the bundled extension --------------------
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pagebeacon-webview-'));
process.env.PAGEBEACON_HOME = tmpHome;
let capturedProvider;
const postedToWebview = [];
const vscodeStub = {
  Uri: {
    file: (p) => ({ scheme: 'file', fsPath: p, path: p }),
    joinPath: (base, ...parts) => {
      const p = path.join(base.fsPath, ...parts);
      return { scheme: 'file', fsPath: p, path: p };
    },
    parse: (s) => ({ scheme: 'https', fsPath: s, path: s }),
  },
  ViewColumn: { Active: -1, Beside: -2, One: 1 },
  Disposable: class {
    constructor(fn) { this.fn = fn; }
    dispose() { this.fn(); }
  },
  window: {
    createWebviewPanel: () => { throw new Error('not used'); },
    registerCustomEditorProvider: (vt, p) => {
      capturedProvider = p;
      return { dispose() {} };
    },
    showInformationMessage: () => Promise.resolve(undefined),
    showWarningMessage: () => Promise.resolve(undefined),
    showInputBox: () => Promise.resolve(undefined),
    showOpenDialog: () => Promise.resolve(undefined),
  },
  workspace: {
    openTextDocument: async () => ({ uri: { scheme: 'file', fsPath: '/tmp/x.md' }, getText: () => '# x' }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
  },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: () => Promise.resolve() },
  env: { clipboard: { writeText: () => Promise.resolve() }, openExternal: () => Promise.resolve(true) },
  cursor: { mcp: { registerServer: () => {} }, plugins: { registerPath: () => {} } },
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};
const ext = require(path.join(root, 'dist', 'extension.js'));
ext.activate({
  extensionUri: vscodeStub.Uri.file(root),
  globalState: { get: () => undefined, update: () => Promise.resolve() },
  subscriptions: [],
});

const filePath = path.join(root, 'test', 'fixtures', 'sample.md');
const mdText = fs.readFileSync(filePath, 'utf8');
const panel = {
  webview: {
    options: {},
    html: '',
    cspSource: 'vscode-webview://test-csp',
    asWebviewUri: (uri) => ({ toString: () => `file://${uri.fsPath}` }),
    postMessage: (msg) => {
      postedToWebview.push(msg);
      return Promise.resolve(true);
    },
    onDidReceiveMessage: () => ({ dispose() {} }),
  },
  onDidDispose: () => ({ dispose() {} }),
  onDidChangeViewState: () => ({ dispose() {} }),
};
capturedProvider.resolveCustomTextEditor(
  { uri: { scheme: 'file', fsPath: filePath }, getText: () => mdText },
  panel,
  {},
);
check(panel.webview.html.includes('file://' + path.join(root, 'media', 'webview.js')), 'HTML references bundled webview.js');
let html = panel.webview.html;
// In a real webview, acquireVsCodeApi exists and messages flow back to the extension host.
// Here we reload the doc via the test API instead of relying on postedToWebview.
html = html.replace('<script src="', '<script>window.__posted=[];window.acquireVsCodeApi=function(){return {postMessage:function(m){window.__posted.push(m)},getState:function(){},setState:function(){}}};</script><script src="');

// file:// pages cannot load file:// fonts/CSS under strict origin rules in some Chrome builds,
// so serve via a tiny static server on loopback for this test.
const http = await import('node:http');
const server = http.createServer((req, res) => {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/index.html') {
      // Simulate the webview origin: CSP must allow scripts/styles/fonts from our loopback server.
      const origin = `http://127.0.0.1:${port}`;
      const served = html
        .replaceAll('file://' + root, '/media-root')
        .replaceAll('vscode-webview://test-csp', origin)
        .replace("script-src " + origin, `script-src ${origin} 'unsafe-inline'`);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(served);
      return;
    }
    if (u.pathname.startsWith('/media-root/')) {
      const fp = path.join(root, u.pathname.slice('/media-root/'.length));
      if (!fp.startsWith(root) || !fs.existsSync(fp)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const ext = path.extname(fp);
      const ct = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': ct });
      fs.createReadStream(fp).pipe(res);
      return;
    }
    if (u.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  } catch (e) {
    res.writeHead(500);
    res.end(String(e));
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await chromium.launch({ executablePath: chromePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`${m.text()} @ ${m.location().url}`);
});
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForFunction(() => !!window.__pagebeacon, { timeout: 8000 });
check(errors.length === 0, `page loads without CSP/script errors (${errors.slice(0, 2).join(' | ') || 'none'})`);
await page.evaluate(
  async ({ text, file }) => window.__pagebeacon.load(text, file, file.split('/').pop(), 1),
  { text: mdText, file: filePath },
);
await page.waitForTimeout(500);
const model = await page.evaluate(() => window.__pagebeacon.getModel());
check(!!model && model.totalPages >= 3, `real extension HTML paginates the fixture (${model && model.totalPages} pages)`);
const fonts = await page.evaluate(() => document.fonts.size);
check(fonts > 0, `fonts registered (${fonts})`);
const katex = await page.evaluate(() => document.querySelectorAll('.katex').length);
check(katex > 20, `KaTeX formulas rendered in real HTML (${katex})`);
check(errors.length === 0, `no errors with real HTML (${errors.slice(0, 2).join(' | ') || 'none'})`);
const styled = await page.evaluate(() => {
  const clip = getComputedStyle(document.getElementById('clip'));
  const controls = getComputedStyle(document.getElementById('controls'));
  const flow = document.getElementById('flow');
  return {
    clipOverflow: clip.overflow,
    controlsDisplay: controls.display,
    flowTransform: flow.style.transform,
    multiCol: getComputedStyle(flow).columnWidth,
  };
});
check(styled.clipOverflow === 'hidden', 'clip hides overflow (no page scrolling)');
check(styled.controlsDisplay === 'flex', 'controls bar styled');
check(styled.flowTransform.includes('translate'), 'flow is translated to the current page');
check(parseFloat(styled.multiCol) > 0, 'CSS multi-column width applied');

await browser.close();
server.close();
fs.rmSync(tmpHome, { recursive: true, force: true });
console.log(`\n${failures === 0 ? 'WEBVIEW SMOKE PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
