// Integration test for the PageBeacon MCP server over stdio.
//
// Prerequisite: test/artifacts/page-model.json from `node scripts/e2e-paging.mjs`
// (regenerated automatically if missing).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const artifacts = path.join(__dirname, 'artifacts');
const e2eScript = path.join(root, 'scripts', 'e2e-paging.mjs');
const serverScript = path.join(root, 'dist', 'mcp-server.js');

function ensureModel(name, fileArg) {
  const out = path.join(artifacts, name);
  if (!fs.existsSync(out)) {
    const r = spawnSync(process.execPath, [e2eScript, fileArg, '--out', out], { stdio: 'inherit' });
    assert.equal(r.status, 0, 'e2e script must succeed to generate artifacts');
  }
  return JSON.parse(fs.readFileSync(out, 'utf8')).full;
}

const samplePath = path.join(root, 'test', 'fixtures', 'sample.md');
const model = ensureModel('page-model.json', samplePath);
const otherModel = { ...model, filePath: '/tmp/other-book/notes.md', fileName: 'notes.md', currentPage: 6 };

function makeStateDir(currentPage, extraFiles = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pagebeacon-test-'));
  const fileState = {
    ...model,
    currentPage,
    updatedAt: new Date().toISOString(),
  };
  const state = {
    version: 1,
    updatedAt: new Date().toISOString(),
    activeFilePath: model.filePath,
    files: { [model.filePath]: fileState, ...extraFiles },
  };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state), 'utf8');
  return dir;
}

async function connect(stateDir) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverScript],
    env: { ...process.env, PAGEBEACON_HOME: stateDir },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'pagebeacon-test', version: '0.0.0' });
  await client.connect(transport);
  return client;
}

function textOf(result) {
  return result.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
}

test('MCP server lists its tools and returns the current page', async () => {
  const dir = makeStateDir(2);
  const client = await connect(dir);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['reader_get_current_page', 'reader_get_page', 'reader_list_pages']);

    const res = await client.callTool({ name: 'reader_get_current_page', arguments: {} });
    assert.ok(!res.isError, 'tool should succeed');
    const text = textOf(res);
    assert.match(text, new RegExp(`第 2 / ${model.totalPages} 页`));
    const header = text.split('\n\n---\n\n')[0];
    assert.doesNotMatch(header, /原书页码|PDF p\.|视觉页/);
    // Page 2 of the model corresponds to the margin-note block.
    const expected = model.pages[1].markdown;
    assert.ok(text.includes(expected.slice(0, 60)), 'tool output contains the page markdown');
    assert.deepEqual(
      res.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'),
      text,
    );
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reader_get_page returns an arbitrary page and rejects out-of-range pages', async () => {
  const dir = makeStateDir(5);
  const client = await connect(dir);
  try {
    const res = await client.callTool({ name: 'reader_get_page', arguments: { page: 7 } });
    assert.ok(!res.isError);
    const text = textOf(res);
    assert.match(text, new RegExp(`第 7 / ${model.totalPages} 页`));
    assert.ok(text.includes(model.pages[6].markdown.slice(0, 50)));

    const bad = await client.callTool({ name: 'reader_get_page', arguments: { page: 999 } });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /超出范围/);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reader_list_pages gives a low-token overview and marks the current page', async () => {
  const dir = makeStateDir(4);
  const client = await connect(dir);
  try {
    const res = await client.callTool({ name: 'reader_list_pages', arguments: {} });
    assert.ok(!res.isError);
    const text = textOf(res);
    const lines = text.split('\n');
    assert.match(lines[0], new RegExp(`共 ${model.totalPages} 页，当前在第 4 页`));
    assert.equal(lines.length, model.totalPages + 1, 'header + one line per page');
    assert.match(lines[4], /← 当前/);
    assert.ok(text.length < 6000, `overview stays small (${text.length} chars)`);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing state yields an actionable error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pagebeacon-empty-'));
  const client = await connect(dir);
  try {
    const res = await client.callTool({ name: 'reader_get_current_page', arguments: {} });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /还没有状态/);
    assert.match(textOf(res), /Open Paged Preview/);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('file lookup works by exact path, file name, suffix, and falls back to active file', async () => {
  const otherPath = '/tmp/other-book/02_Sums.md';
  const other = {
    ...model,
    filePath: otherPath,
    fileName: '02_Sums.md',
    currentPage: 3,
    updatedAt: new Date().toISOString(),
  };
  const dir = makeStateDir(2, { [otherPath]: other });
  const client = await connect(dir);
  try {
    // Default: active file (the sample fixture model) at page 2.
    let res = await client.callTool({ name: 'reader_get_current_page', arguments: {} });
    assert.match(textOf(res), /sample\.md/);
    assert.match(textOf(res), new RegExp(`第 2 / ${model.totalPages} 页`));

    // By file name.
    res = await client.callTool({ name: 'reader_get_current_page', arguments: { file: '02_Sums.md' } });
    assert.match(textOf(res), /02_Sums\.md/);
    assert.match(textOf(res), /第 3 \/ \d+ 页/);

    // By suffix.
    res = await client.callTool({ name: 'reader_get_page', arguments: { file: 'other-book/02_Sums.md', page: 1 } });
    assert.match(textOf(res), /02_Sums\.md/);
    assert.match(textOf(res), new RegExp(`第 1 / ${model.totalPages} 页`));

    // Unknown file → helpful error listing known files.
    res = await client.callTool({ name: 'reader_get_current_page', arguments: { file: 'nope.md' } });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /未找到文件 nope\.md/);
    assert.match(textOf(res), /02_Sums\.md/);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('multiple files keep independent page models and positions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pagebeacon-multi-'));
  const state = {
    version: 1,
    updatedAt: new Date().toISOString(),
    activeFilePath: model.filePath,
    files: {
      [model.filePath]: { ...model, currentPage: 2, updatedAt: new Date().toISOString() },
      [otherModel.filePath]: { ...otherModel, updatedAt: new Date().toISOString() },
    },
  };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state), 'utf8');
  const client = await connect(dir);
  try {
    // Default = active file (sample fixture) at page 2.
    let res = await client.callTool({ name: 'reader_get_current_page', arguments: {} });
    assert.match(textOf(res), /sample\.md/);
    assert.match(textOf(res), new RegExp(`第 2 / ${model.totalPages} 页`));

    // The second file has its own total page count and position.
    res = await client.callTool({ name: 'reader_get_current_page', arguments: { file: 'notes.md' } });
    const enText = textOf(res);
    assert.match(enText, /^# PageBeacon/m);
    assert.match(enText, /文件: .*notes\.md/);
    assert.match(enText, new RegExp(`第 6 / ${otherModel.totalPages} 页`));
    assert.ok(enText.includes(otherModel.pages[5].markdown.slice(0, 60)));
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
