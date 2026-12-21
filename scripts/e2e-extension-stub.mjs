// Smoke test the bundled extension host with a minimal `vscode` stub.
// This does not launch Cursor; it verifies that activate() registers commands,
// custom editor, MCP server, plugin path, and that webview messages persist
// the page model to the shared state file.
import Module from 'node:module';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// --- vscode stub ------------------------------------------------------------
const commands = new Map();
const registered = { customEditors: [], mcp: [], plugins: [], providers: [], panels: [] };
const posted = [];
const listeners = new Map();

const vscodeStub = {
  Uri: {
    file: (p) => ({ scheme: 'file', fsPath: p, path: p }),
    joinPath: (base, ...parts) => {
      const p = path.join(base.fsPath, ...parts);
      return { scheme: 'file', fsPath: p, path: p };
    },
    parse: (s) => ({ scheme: 'https', fsPath: s, path: s, toString: () => s }),
  },
  ViewColumn: { Active: -1, Beside: -2, One: 1 },
  ExtensionContext: class {},
  Disposable: class {
    constructor(fn) {
      this.fn = fn;
    }
    dispose() {
      this.fn();
    }
  },
  window: {
    createWebviewPanel: (viewType, title, options) => {
      registered.panels.push({ viewType, title, options });
      const panel = {
        viewType,
        title,
        webview: {
          options: {},
          html: '',
          cspSource: 'vscode-resource:',
          asWebviewUri: (uri) => uri,
          postMessage: (msg) => {
            posted.push({ type: 'host->webview', msg });
            return Promise.resolve(true);
          },
          onDidReceiveMessage: (cb) => {
            listeners.set('webviewMessage', cb);
            return { dispose() {} };
          },
        },
        reveal() {},
        onDidDispose: (cb) => {
          listeners.set('dispose', cb);
          return { dispose() {} };
        },
        onDidChangeViewState: () => ({ dispose() {} }),
      };
      return panel;
    },
    registerCustomEditorProvider: (viewType, provider, opts) => {
      registered.customEditors.push({ viewType, provider, opts });
      return { dispose() {} };
    },
    showInformationMessage: () => Promise.resolve(undefined),
    showWarningMessage: () => Promise.resolve(undefined),
    showInputBox: () => Promise.resolve(undefined),
    showOpenDialog: () => Promise.resolve(undefined),
    activeTextEditor: undefined,
  },
  workspace: {
    openTextDocument: async () => ({
      uri: { scheme: 'file', fsPath: '/tmp/x.md' },
      getText: () => '# hi',
    }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
  },
  commands: {
    registerCommand: (id, fn) => {
      commands.set(id, fn);
      return { dispose() {} };
    },
    executeCommand: () => Promise.resolve(),
  },
  env: {
    appRoot: '/Applications/Cursor.app/Contents/Resources/app',
    clipboard: { writeText: (t) => Promise.resolve() },
    openExternal: () => Promise.resolve(true),
  },
  cursor: {
    mcp: {
      registerServer: (cfg) => registered.mcp.push(cfg),
      unregisterServer: () => {},
    },
    plugins: {
      registerPath: (p) => registered.plugins.push(p),
      unregisterPath: () => {},
    },
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

// Isolate state directory for the test.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pagebeacon-ext-'));
process.env.PAGEBEACON_HOME = tmpHome;

const ext = require(path.join(root, 'dist', 'extension.js'));

let failures = 0;
const check = (cond, msg) => {
  if (!cond) {
    failures++;
    console.error('FAIL:', msg);
  } else {
    console.log('ok  :', msg);
  }
};

const makeContext = () => ({
  extensionUri: vscodeStub.Uri.file(root),
  globalState: { get: () => undefined, update: () => Promise.resolve() },
  subscriptions: [],
});

ext.activate(makeContext());

check(commands.has('pagebeacon.open'), 'registers pagebeacon.open command');
check(commands.has('pagebeacon.openPreview'), 'registers pagebeacon.openPreview command');
check(commands.has('pagebeacon.jumpToPage'), 'registers pagebeacon.jumpToPage command');
check(registered.customEditors.length === 1 && registered.customEditors[0].viewType === 'pagebeacon.paged', 'registers custom editor provider');
check(registered.mcp.length === 1 && registered.mcp[0].name === 'pagebeacon', 'registers MCP server via vscode.cursor.mcp.registerServer');
const serverCommand = registered.mcp[0]?.server?.command || '';
const serverArgs = registered.mcp[0]?.server?.args || [];
check(path.isAbsolute(serverCommand) && fs.existsSync(serverCommand), `MCP server uses an absolute Node runtime (${serverCommand})`);
check(fs.existsSync(serverArgs[0] || ''), `MCP server script exists (${serverArgs[0]})`);
check(registered.plugins.length === 1 && fs.existsSync(registered.plugins[0]), 'registers cursor plugin directory');
check(
  fs.existsSync(path.join(registered.plugins[0] || '', 'pagebeacon', 'rules', 'use-pagebeacon.mdc')),
  'plugin directory contains rule file',
);

// ---- exercise the custom editor provider end-to-end with the real webview ----
const filePath = path.join(root, 'test', 'fixtures', 'sample.md');
const mdText = fs.readFileSync(filePath, 'utf8');
const modelFile = path.join(root, 'test', 'artifacts', 'page-model.json');
if (!fs.existsSync(modelFile)) {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'e2e-paging.mjs'), filePath, '--out', modelFile], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('Failed to generate page model artifacts');
    process.exit(1);
  }
}
const provider = registered.customEditors[0].provider;
let panelWebview = null;
const panel = {
  webview: {
    options: {},
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (uri) => ({ ...uri, toString: () => `https://webview-resource/${uri.fsPath}` }),
    postMessage: (msg) => {
      posted.push({ type: 'host->webview', msg });
      return Promise.resolve(true);
    },
    onDidReceiveMessage: (cb) => {
      listeners.set('webviewMessage', cb);
      return { dispose() {} };
    },
  },
  onDidDispose: () => ({ dispose() {} }),
  onDidChangeViewState: () => ({ dispose() {} }),
};
provider.resolveCustomTextEditor(
  { uri: { scheme: 'file', fsPath: filePath }, getText: () => mdText },
  panel,
  {},
);
check(panel.webview.options.enableScripts === true, 'custom editor explicitly enables scripts');
check(panel.webview.html.includes('webview.js') && panel.webview.html.includes('katex.min.css'), 'webview HTML includes script + KaTeX CSS');

// Build a standalone harness page that uses the same webview bundle, then feed its messages to the extension.
// Instead of instantiating the VS Code webview, we validate the message contract directly: the webview posts
// a `layout` message which the extension persists.
const flow = (msg) => {
  const cb = listeners.get('webviewMessage');
  if (cb) cb(msg);
};

// First post a synthetic layout message (as the webview would after measuring).
const model = JSON.parse(fs.readFileSync(modelFile, 'utf8')).full;
flow({ type: 'layout', model, currentPage: 1, anchorBlockId: model.pages[0].blocks[0].id });
flow({ type: 'pageChanged', page: Math.min(3, model.totalPages), totalPages: model.totalPages, anchorBlockId: model.pages[Math.min(2, model.totalPages - 1)].blocks[0].id });

const stateFile = path.join(tmpHome, 'state.json');
check(fs.existsSync(stateFile), 'state.json is written to the shared state dir');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
check(state.activeFilePath === filePath, 'activeFilePath points at the opened file');
const expectedPage = Math.min(3, model.totalPages);
check(state.files[filePath].currentPage === expectedPage, 'currentPage persisted after pageChanged');
check(state.files[filePath].totalPages === model.totalPages, 'totalPages persisted in state');
check(state.files[filePath].pages[expectedPage - 1].markdown.length > 0, 'page markdown persisted in state');
check(posted.some((p) => p.msg?.type === 'load' && p.msg.fileName.endsWith('.md')), 'host sends `load` to webview');

// The preview tab command opens in the active editor column (in place, not a new split).
await commands.get('pagebeacon.openPreview')({ scheme: 'file', fsPath: filePath });
const openPanel = registered.panels[registered.panels.length - 1];
check(
  openPanel?.options?.viewColumn === vscodeStub.ViewColumn.Active,
  'openPreview opens the paged tab in ViewColumn.Active (in place)',
);
const openedHtml = panel.webview.html;
check(
  !/原书|PDF p\.|page-label/.test(openedHtml),
  'webview HTML contains no source-specific book/PDF page chrome',
);

fs.rmSync(tmpHome, { recursive: true, force: true });
console.log(`\n${failures === 0 ? 'EXTENSION STUB SMOKE PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
