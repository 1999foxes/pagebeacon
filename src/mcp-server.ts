/**
 * Standalone MCP server (stdio) that exposes the active PageBeacon page model
 * to Cursor's Agent Chat.
 *
 * The extension host writes ~/.pagebeacon/state.json whenever the paged
 * preview lays out, changes page, or gains focus. This server reads it on demand.
 *
 * Run: node dist/mcp-server.js
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as fs from 'node:fs';
import type { PageInfo, StoredFileState, StoredState } from './protocol';
import { stateFilePath } from './statePath';

const SERVER_NAME = 'pagebeacon';
const SERVER_VERSION = '0.1.1';

function readState(): StoredState | null {
  try {
    const raw = fs.readFileSync(stateFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as StoredState;
    if (parsed && parsed.version === 1 && parsed.files) return parsed;
  } catch {
    /* missing or corrupt */
  }
  return null;
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function errorResult(text: string, isError = true) {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
}

interface ResolvedFile {
  state: StoredState;
  filePath: string;
  file: StoredFileState;
}

/** Find the file the user is reading: explicit path > activeFilePath > most recently updated. */
function resolveFile(requested?: string): ResolvedFile | { error: string } {
  const state = readState();
  if (!state) {
    return {
      error: 'PageBeacon 还没有状态。请先在 Cursor 中打开 Markdown 分页预览（PageBeacon: Open Paged Preview）。',
    };
  }
  const files = Object.values(state.files);
  if (!files.length) {
    return { error: '还没有 PageBeacon 阅读记录。请先打开一个 Markdown 分页预览。' };
  }
  if (requested) {
    const exact = state.files[requested];
    if (exact) return { state, filePath: requested, file: exact };
    const lower = requested.toLowerCase();
    const partial = files.find(
      (f) => f.filePath.toLowerCase().endsWith(lower) || f.fileName.toLowerCase() === lower,
    );
    if (partial) return { state, filePath: partial.filePath, file: partial };
    return {
      error: `未找到文件 ${requested}。最近读过的文件: ${files.map((f) => f.fileName).join(', ')}`,
    };
  }
  if (state.activeFilePath && state.files[state.activeFilePath]) {
    return { state, filePath: state.activeFilePath, file: state.files[state.activeFilePath] };
  }
  const latest = files.slice().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
  return { state, filePath: latest.filePath, file: latest };
}

function renderPageHeader(file: StoredFileState, page: PageInfo, filePath: string): string {
  const lines: string[] = [];
  lines.push('# PageBeacon — 当前阅读位置');
  lines.push(`文件: ${filePath}`);
  lines.push(`页码: 第 ${page.page} / ${file.totalPages} 页`);
  return lines.join('\n');
}

function renderPageBody(page: PageInfo): string {
  const body = page.markdown && page.markdown.trim().length ? page.markdown.trim() : '（这一页没有可提取的 Markdown 内容）';
  const notes: string[] = [];
  if (page.startsMidBlock) notes.push('本页开头的块延续自上一页，已保留完整块。');
  if (page.endsMidBlock) notes.push('本页末尾的块延续到下一页，已保留完整块。');
  return body + (notes.length ? `\n\n<!-- ${notes.join(' ')} -->` : '');
}

function makeServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    'reader_get_current_page',
    {
      title: 'Get current page',
      description: '返回当前页的文件路径、页码/总页数和完整 Markdown。',
      inputSchema: {
        file: z.string().optional().describe('可选：文件名或绝对路径；省略时使用最近激活的阅读窗口。'),
      },
    },
    async ({ file }) => {
      const resolved = resolveFile(file);
      if ('error' in resolved) return errorResult(resolved.error);
      const { file: stored, filePath } = resolved;
      const page = stored.pages.find((p) => p.page === stored.currentPage) ?? stored.pages[0];
      if (!page) return errorResult(`状态里没有找到第 ${stored.currentPage} 页内容。`);
      const text = `${renderPageHeader(stored, page, filePath)}\n\n---\n\n${renderPageBody(page)}`;
      return textResult(text);
    },
  );

  server.registerTool(
    'reader_get_page',
    {
      title: 'Get specific page',
      description: '按页码返回该页的完整 Markdown。',
      inputSchema: {
        page: z.number().int().min(1).describe('页码（从 1 开始）'),
        file: z.string().optional().describe('可选：文件名或绝对路径；省略时使用最近激活的阅读窗口。'),
      },
    },
    async ({ page, file }) => {
      const resolved = resolveFile(file);
      if ('error' in resolved) return errorResult(resolved.error);
      const { file: stored, filePath } = resolved;
      if (page > stored.totalPages) {
        return errorResult(`页码 ${page} 超出范围：当前文件共 ${stored.totalPages} 页。`);
      }
      const target = stored.pages.find((p) => p.page === page);
      if (!target) return errorResult(`状态里没有找到第 ${page} 页内容。`);
      const text = `${renderPageHeader(stored, target, filePath)}\n\n---\n\n${renderPageBody(target)}`;
      return textResult(text);
    },
  );

  server.registerTool(
    'reader_list_pages',
    {
      title: 'List pages',
      description: '返回各页的页码与首行摘要，并标出当前页。',
      inputSchema: {
        file: z.string().optional().describe('可选：文件名或绝对路径；省略时使用最近激活的阅读窗口。'),
      },
    },
    async ({ file }) => {
      const resolved = resolveFile(file);
      if ('error' in resolved) return errorResult(resolved.error);
      const { file: stored, filePath } = resolved;
      const lines = [`${filePath} — 共 ${stored.totalPages} 页，当前在第 ${stored.currentPage} 页`];
      for (const p of stored.pages) {
        const mark = p.page === stored.currentPage ? ' ← 当前' : '';
        lines.push(`${p.page}. ${p.preview.slice(0, 80)}${mark}`);
      }
      return textResult(lines.join('\n'));
    },
  );

  return server;
}

async function main(): Promise<void> {
  const server = makeServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Never write to stdout: it is the JSON-RPC channel.
  process.stderr.write(`[pagebeacon] MCP server ready (state: ${stateFilePath()})\n`);
}

main().catch((err) => {
  process.stderr.write(`[pagebeacon] MCP server failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
