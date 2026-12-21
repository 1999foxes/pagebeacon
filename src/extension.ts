import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type {
  HostToWebview,
  PageModel,
  StoredFileState,
  StoredState,
  WebviewToHost,
} from './protocol';
import { stateDir, stateFilePath } from './statePath';

const VIEW_TYPE = 'pagebeacon.paged';
const TAB_VIEW_TYPE = 'pagebeacon.tab';
const SERVER_NAME = 'pagebeacon';
const MCP_REGISTERED_KEY = 'pagebeacon.mcpRegistered';
const MCP_HINT_KEY = 'pagebeacon.mcpHintShown';

interface ReaderSession {
  filePath: string;
  webview: vscode.Webview;
  panel: vscode.WebviewPanel;
  model: PageModel | null;
  currentPage: number;
  anchorBlockId: string | null;
  lastText: string;
  active: boolean;
}

// ---------------------------------------------------------------------------
// Shared state persistence (~/.pagebeacon/state.json)
// ---------------------------------------------------------------------------
function readState(): StoredState {
  const empty: StoredState = { version: 1, updatedAt: new Date().toISOString(), activeFilePath: null, files: {} };
  try {
    const raw = fs.readFileSync(stateFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as StoredState;
    if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === 'object') return parsed;
  } catch {
    /* first run or corrupt file */
  }
  return empty;
}

function writeState(state: StoredState): void {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    state.updatedAt = new Date().toISOString();
    const tmp = `${stateFilePath()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
    fs.renameSync(tmp, stateFilePath());
  } catch (err) {
    console.error('[pagebeacon] failed to write state', err);
  }
}

function persistFileState(session: ReaderSession, makeActive = false): void {
  if (!session.model) return;
  const state = readState();
  const stored: StoredFileState = {
    ...session.model,
    currentPage: session.currentPage,
    updatedAt: new Date().toISOString(),
  };
  state.files[session.filePath] = stored;
  if (makeActive || session.active) state.activeFilePath = session.filePath;
  writeState(state);
}

// ---------------------------------------------------------------------------
// Webview HTML
// ---------------------------------------------------------------------------
function webviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const mediaRoot = vscode.Uri.joinPath(extensionUri, 'media');
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'webview.js'));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'webview.css'));
  const katexStyleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'katex.min.css'));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource} data: https:`,
    `script-src ${webview.cspSource}`,
  ].join('; ');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="stylesheet" href="${katexStyleUri}" />
<link rel="stylesheet" href="${styleUri}" />
<title>PageBeacon</title>
</head>
<body>
<div id="app">
  <main id="stage">
    <div id="clip"><div id="flow"></div></div>
    <div id="status"></div>
  </main>
  <nav id="controls" aria-label="Page navigation">
    <button id="prev" title="Previous page (← / PgUp)" aria-label="Previous page">‹</button>
    <input id="pageInput" type="text" inputmode="numeric" aria-label="Page number" title="Type a page number and press Enter" />
    <span id="pageTotal">/ 0</span>
    <button id="next" title="Next page (→ / Space / PgDn)" aria-label="Next page">›</button>
    <button id="copyPage" title="Copy this page's Markdown (continuous blocks)" aria-label="Copy page markdown">⧉</button>
  </nav>
</div>
<script src="${scriptUri}"></script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Reader manager
// ---------------------------------------------------------------------------
class ReaderManager {
  private sessions = new Map<string, ReaderSession>();
  private lastActiveKey: string | null = null;

  savePositionFor(filePath: string): number {
    return readState().files[filePath]?.currentPage ?? 1;
  }

  register(key: string, session: ReaderSession): void {
    this.sessions.set(key, session);
    this.lastActiveKey = key;
    for (const [k, s] of this.sessions) s.active = k === key;
  }

  unregister(key: string): void {
    this.sessions.delete(key);
    if (this.lastActiveKey === key) {
      this.lastActiveKey = null;
      const remaining = [...this.sessions.keys()];
      if (remaining.length) this.setActive(remaining[remaining.length - 1]);
    }
  }

  setActive(key: string): void {
    if (!this.sessions.has(key)) return;
    this.lastActiveKey = key;
    for (const [k, s] of this.sessions) s.active = k === key;
    persistFileState(this.sessions.get(key)!, true);
  }

  activeSession(): ReaderSession | null {
    if (!this.lastActiveKey) return null;
    return this.sessions.get(this.lastActiveKey) ?? null;
  }

  handleMessage(key: string, session: ReaderSession, msg: WebviewToHost): void {
    switch (msg.type) {
      case 'focus':
        this.setActive(key);
        break;
      case 'layout': {
        session.model = msg.model;
        session.currentPage = msg.currentPage;
        session.anchorBlockId = msg.anchorBlockId;
        persistFileState(session);
        break;
      }
      case 'pageChanged': {
        session.currentPage = msg.page;
        session.anchorBlockId = msg.anchorBlockId;
        if (session.model) session.model.totalPages = msg.totalPages;
        persistFileState(session, true);
        break;
      }
      case 'copy': {
        void vscode.env.clipboard.writeText(msg.text);
        break;
      }
      case 'openLink': {
        if (/^https?:/i.test(msg.href) || /^mailto:/i.test(msg.href)) {
          void vscode.env.openExternal(vscode.Uri.parse(msg.href));
        }
        break;
      }
      case 'ready': {
        // Webview (re)started: resend the current document and position.
        const stored = readState().files[session.filePath];
        const page = session.model ? session.currentPage : stored?.currentPage ?? 1;
        this.sendLoad(session, session.lastText, page);
        break;
      }
    }
  }

  private sendLoad(session: ReaderSession, text: string, anchorPage: number): void {
    session.lastText = text;
    session.webview.postMessage({
      type: 'load',
      text,
      filePath: session.filePath,
      fileName: path.basename(session.filePath),
      anchorPage,
    } satisfies HostToWebview);
  }

  openPagedTab(document: vscode.TextDocument): void {
    const key = `tab:${document.uri.fsPath}`;
    const existing = this.sessions.get(key);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Active, false);
      this.setActive(key);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      TAB_VIEW_TYPE,
      `PageBeacon: ${path.basename(document.uri.fsPath)}`,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
        retainContextWhenHidden: true,
      },
    );
    const stored = readState().files[document.uri.fsPath];
    const session: ReaderSession = {
      filePath: document.uri.fsPath,
      webview: panel.webview,
      panel,
      model: null,
      currentPage: stored?.currentPage ?? 1,
      anchorBlockId: null,
      lastText: document.getText(),
      active: true,
    };
    this.register(key, session);

    panel.onDidDispose(() => this.unregister(key));
    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) this.setActive(key);
    });
    panel.webview.onDidReceiveMessage((msg: WebviewToHost) => this.handleMessage(key, session, msg));
    panel.webview.html = webviewHtml(panel.webview, this.context.extensionUri);
    this.sendLoad(session, session.lastText, session.currentPage);

    const changeSub = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.fsPath !== document.uri.fsPath) return;
      this.sendLoad(session, e.document.getText(), session.currentPage);
    });
    panel.onDidDispose(() => changeSub.dispose());
  }

  jumpActive(page: number): boolean {
    const session = this.activeSession();
    if (!session) return false;
    session.webview.postMessage({ type: 'jump', page } satisfies HostToWebview);
    return true;
  }

  constructor(private readonly context: vscode.ExtensionContext) {}
}

// ---------------------------------------------------------------------------
// MCP registration (best effort; falls back to a copyable config)
// ---------------------------------------------------------------------------
interface CursorApi {
  cursor?: {
    mcp?: {
      registerServer?: (config: unknown) => void;
      unregisterServer?: (name: string) => void;
    };
    plugins?: {
      registerPath?: (dir: string) => void;
      unregisterPath?: (dir: string) => void;
    };
  };
}

function serverScriptPath(extensionUri: vscode.Uri): string {
  return vscode.Uri.joinPath(extensionUri, 'dist', 'mcp-server.js').fsPath;
}

function pluginSourcePath(extensionUri: vscode.Uri): string {
  return vscode.Uri.joinPath(extensionUri, 'resources', 'cursor-plugins').fsPath;
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Prefer Cursor's bundled Node, then an absolute Node on PATH. GUI launches often lack nvm. */
function resolveNodeCommand(): string {
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const candidates: string[] = [];
  const appRoot = vscode.env.appRoot;
  if (appRoot) {
    candidates.push(path.join(appRoot, 'resources', 'helpers', exeName));
    candidates.push(path.join(appRoot, 'resources', 'helpers', 'node'));
  }
  if (process.env.NVM_BIN) candidates.push(path.join(process.env.NVM_BIN, exeName));
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, exeName));
  }
  candidates.push(
    path.join(os.homedir(), '.nvm', 'current', 'bin', exeName),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  );
  for (const candidate of candidates) {
    if (candidate && isFile(candidate)) return candidate;
  }
  return exeName;
}

function mcpServerConfig(extensionUri: vscode.Uri): { command: string; args: string[]; env: Record<string, string> } {
  return {
    command: resolveNodeCommand(),
    args: [serverScriptPath(extensionUri)],
    env: {},
  };
}

function mcpConfig(extensionUri: vscode.Uri): Record<string, unknown> {
  return {
    mcpServers: {
      [SERVER_NAME]: mcpServerConfig(extensionUri),
    },
  };
}

function cursorApi(): CursorApi['cursor'] {
  return (vscode as unknown as CursorApi).cursor;
}

function registerMcp(context: vscode.ExtensionContext): void {
  const register = cursorApi()?.mcp?.registerServer;
  if (typeof register === 'function') {
    try {
      register({
        name: SERVER_NAME,
        server: mcpServerConfig(context.extensionUri),
      });
      void context.globalState.update(MCP_REGISTERED_KEY, true);
      context.subscriptions.push(
        new vscode.Disposable(() => {
          try {
            cursorApi()?.mcp?.unregisterServer?.(SERVER_NAME);
          } catch {
            /* non-fatal */
          }
        }),
      );
      return;
    } catch (err) {
      console.error('[pagebeacon] cursor.mcp.registerServer failed', err);
    }
  }
  // Fallback: the API is missing (older Cursor / plain VS Code) — show instructions once.
  const alreadyHinted = context.globalState.get<boolean>(MCP_HINT_KEY);
  if (alreadyHinted) return;
  void context.globalState.update(MCP_HINT_KEY, true);
  void vscode.window
    .showInformationMessage(
      'PageBeacon: 当前环境没有 cursor.mcp.registerServer，聊天接入需手动添加 MCP server。',
      '复制 MCP 配置',
      '忽略',
    )
    .then((choice) => {
      if (choice === '复制 MCP 配置') {
        void vscode.env.clipboard.writeText(JSON.stringify(mcpConfig(context.extensionUri), null, 2));
      }
    });
}

function registerPluginPath(context: vscode.ExtensionContext): void {
  const register = cursorApi()?.plugins?.registerPath;
  if (typeof register !== 'function') return;
  const pluginDir = pluginSourcePath(context.extensionUri);
  try {
    register(pluginDir);
    context.subscriptions.push(
      new vscode.Disposable(() => {
        try {
          cursorApi()?.plugins?.unregisterPath?.(pluginDir);
        } catch {
          /* non-fatal */
        }
      }),
    );
  } catch (err) {
    console.error('[pagebeacon] cursor.plugins.registerPath failed', err);
  }
}

// ---------------------------------------------------------------------------
// Custom editor provider ("Reopen Editor With... PageBeacon")
// ---------------------------------------------------------------------------
class PagedCustomEditorProvider implements vscode.CustomTextEditorProvider {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly manager: ReaderManager,
  ) {}

  resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
  ): void {
    const key = `custom:${document.uri.toString()}`;
    // Cursor: custom editor webviews start with scripts disabled unless set explicitly.
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };
    const session: ReaderSession = {
      filePath: document.uri.fsPath,
      webview: webviewPanel.webview,
      panel: webviewPanel,
      model: null,
      currentPage: this.manager.savePositionFor(document.uri.fsPath),
      anchorBlockId: null,
      lastText: document.getText(),
      active: true,
    };
    this.manager.register(key, session);

    webviewPanel.onDidDispose(() => this.manager.unregister(key));
    webviewPanel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) this.manager.setActive(key);
    });
    webviewPanel.webview.onDidReceiveMessage((msg: WebviewToHost) => this.manager.handleMessage(key, session, msg));
    webviewPanel.webview.html = webviewHtml(webviewPanel.webview, this.context.extensionUri);
    webviewPanel.webview.postMessage({
      type: 'load',
      text: session.lastText,
      filePath: session.filePath,
      fileName: path.basename(session.filePath),
      anchorPage: session.currentPage,
    } satisfies HostToWebview);

    const changeSub = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.fsPath !== document.uri.fsPath) return;
      session.lastText = e.document.getText();
      webviewPanel.webview.postMessage({
        type: 'load',
        text: session.lastText,
        filePath: session.filePath,
        fileName: path.basename(session.filePath),
        anchorPage: session.currentPage,
      } satisfies HostToWebview);
    });
    webviewPanel.onDidDispose(() => changeSub.dispose());
  }
}

// ---------------------------------------------------------------------------
// activate
// ---------------------------------------------------------------------------
export function activate(context: vscode.ExtensionContext): void {
  const manager = new ReaderManager(context);
  registerMcp(context);
  registerPluginPath(context);

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, new PagedCustomEditorProvider(context, manager), {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('pagebeacon.open', async (uri?: vscode.Uri) => {
      const doc = await resolveDocument(uri);
      if (doc) manager.openPagedTab(doc);
    }),
    vscode.commands.registerCommand('pagebeacon.openPreview', async (uri?: vscode.Uri) => {
      const doc = await resolveDocument(uri);
      if (doc) manager.openPagedTab(doc);
    }),
    vscode.commands.registerCommand('pagebeacon.jumpToPage', async () => {
      const input = await vscode.window.showInputBox({
        title: 'PageBeacon: Jump to Page',
        prompt: '输入页码（从 1 开始），回车跳转',
        validateInput: (v) => (/^\d+$/.test(v.trim()) && Number(v) >= 1 ? null : '请输入正整数页码'),
      });
      if (!input) return;
      if (!manager.jumpActive(Number(input))) {
        void vscode.window.showWarningMessage('PageBeacon: 当前没有打开的分页预览。');
      }
    }),
  );
}

async function resolveDocument(uri?: vscode.Uri): Promise<vscode.TextDocument | null> {
  if (uri && uri.scheme === 'file') {
    try {
      return await vscode.workspace.openTextDocument(uri);
    } catch {
      return null;
    }
  }
  const active = vscode.window.activeTextEditor?.document;
  if (active && active.uri.fsPath.endsWith('.md')) return active;
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: false,
    filters: { Markdown: ['md'] },
    openLabel: 'Open Paged Preview',
  });
  if (!picked || !picked.length) return null;
  return vscode.workspace.openTextDocument(picked[0]);
}

export function deactivate(): void {
  try {
    cursorApi()?.mcp?.unregisterServer?.(SERVER_NAME);
  } catch {
    /* non-fatal */
  }
}
