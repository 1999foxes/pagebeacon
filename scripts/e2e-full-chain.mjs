// Full-chain smoke test: real webview bundle -> extension message handler -> state.json -> MCP server.
//
// 1. Launches the paged webview in headless Chrome with the bundled sample fixture.
// 2. Captures the webview's `layout` / `pageChanged` messages after navigating to page 4.
// 3. Drives the bundled extension host (with a `vscode` stub) using those exact messages.
// 4. Starts the MCP server over stdio and checks reader_get_current_page returns page 4.
import { chromium } from 'playwright-core';
import Module, { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const filePath = path.join(root, 'test', 'fixtures', 'sample.md');
const mdText = fs.readFileSync(filePath, 'utf8');

let failures = 0;
const check = (cond, msg) => {
  if (!cond) {
    failures++;
    console.error('FAIL:', msg);
  } else {
    console.log('ok  :', msg);
  }
};

// ---- 1. Real webview in Chrome ---------------------------------------------
const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await chromium.launch({ executablePath: chromePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
await page.goto('file://' + path.join(root, 'test', 'harness.html'));
await page.waitForFunction(() => !!window.__pagebeacon);
await page.evaluate(
  async ({ text, file }) => window.__pagebeacon.load(text, file, file.split('/').pop(), 1),
  { text: mdText, file: filePath },
);
await page.waitForTimeout(400);
await page.locator('#clip').click({ position: { x: 40, y: 40 } });
for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
await page.waitForTimeout(150);
const webviewMessages = await page.evaluate(() => window.__posted.filter((m) => m.type === 'layout' || m.type === 'pageChanged'));
const webviewPage = await page.evaluate(() => window.__pagebeacon.getCurrentPage());
const webviewModel = await page.evaluate(() => window.__pagebeacon.getModel());
await browser.close();
check(webviewPage === 4, `webview navigated to page 4 (got ${webviewPage})`);
check(webviewMessages.some((m) => m.type === 'layout' && m.model.totalPages === webviewModel.totalPages), 'webview posted layout message');
const lastPageChanged = webviewMessages.filter((m) => m.type === 'pageChanged').pop();
check(lastPageChanged?.page === 4, 'webview posted pageChanged(4)');

// ---- 2. Extension host with vscode stub ------------------------------------
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pagebeacon-chain-'));
process.env.PAGEBEACON_HOME = tmpHome;
const listeners = new Map();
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
    createWebviewPanel: () => {
      throw new Error('not used in this test');
    },
    registerCustomEditorProvider: () => ({ dispose() {} }),
    showInformationMessage: () => Promise.resolve(undefined),
    showWarningMessage: () => Promise.resolve(undefined),
    showInputBox: () => Promise.resolve(undefined),
    showOpenDialog: () => Promise.resolve(undefined),
  },
  workspace: {
    openTextDocument: async () => ({ uri: { scheme: 'file', fsPath: filePath }, getText: () => mdText }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
  },
  commands: {
    registerCommand: () => ({ dispose() {} }),
    executeCommand: () => Promise.resolve(),
  },
  env: {
    clipboard: { writeText: () => Promise.resolve() },
    openExternal: () => Promise.resolve(true),
  },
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
// Resolve a custom editor to hook the message listener.
let panel;
const provider = (() => {
  const fakePanel = {
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri) => ({ ...uri, toString: () => `https://webview-resource/${uri.fsPath}` }),
      postMessage: () => Promise.resolve(true),
      onDidReceiveMessage: (cb) => {
        listeners.set('webviewMessage', cb);
        return { dispose() {} };
      },
    },
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeViewState: () => ({ dispose() {} }),
  };
  panel = fakePanel;
  // activate() registered the provider on the stub; call its resolve method via internals is not exposed,
  // so re-require is unnecessary: we simulate by requiring the provider through a tiny wrapper below.
  return null;
})();
// The provider instance is captured by the stub's registerCustomEditorProvider; re-run activation to capture it.
let capturedProvider;
vscodeStub.window.registerCustomEditorProvider = (viewType, p) => {
  capturedProvider = p;
  return { dispose() {} };
};
ext.activate({
  extensionUri: vscodeStub.Uri.file(root),
  globalState: { get: () => undefined, update: () => Promise.resolve() },
  subscriptions: [],
});
capturedProvider.resolveCustomTextEditor(
  { uri: { scheme: 'file', fsPath: filePath }, getText: () => mdText },
  panel,
  {},
);
const deliver = (msg) => listeners.get('webviewMessage')?.(msg);
for (const msg of webviewMessages) {
  if (msg.type === 'layout' || msg.type === 'pageChanged' || msg.type === 'focus') deliver(msg);
}

const state = JSON.parse(fs.readFileSync(path.join(tmpHome, 'state.json'), 'utf8'));
check(state.activeFilePath === filePath, 'extension persisted activeFilePath');
check(state.files[filePath].currentPage === 4, 'extension persisted current page 4 from real webview messages');
check(state.files[filePath].totalPages === webviewModel.totalPages, 'extension persisted the webview page model');

// ---- 3. MCP server reads it back -------------------------------------------
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, 'dist', 'mcp-server.js')],
  env: { ...process.env, PAGEBEACON_HOME: tmpHome },
  stderr: 'pipe',
});
const client = new Client({ name: 'full-chain-test', version: '0.0.0' });
await client.connect(transport);
try {
  const res = await client.callTool({ name: 'reader_get_current_page', arguments: {} });
  const text = res.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  check(!res.isError, 'reader_get_current_page succeeds');
  check(new RegExp(`第 4 / ${webviewModel.totalPages} 页`).test(text), 'MCP reports page 4 of total from the real webview');
  const expectedMd = webviewModel.pages[3].markdown;
  check(text.includes(expectedMd.slice(0, 80)), 'MCP returns the exact page markdown of page 4');
  const header = text.split('\n').slice(0, 6).join('\n');
  console.log('\n--- reader_get_current_page (head) ---\n' + header + '\n---');
} finally {
  await client.close();
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'FULL CHAIN PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
