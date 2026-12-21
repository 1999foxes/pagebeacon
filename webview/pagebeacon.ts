/**
 * PageBeacon webview.
 *
 * Responsibilities:
 *   1. Parse Markdown into semantic top-level blocks (markdown-it + KaTeX).
 *   2. Flow those blocks into screen-sized columns via CSS multi-column layout.
 *   3. Read back which blocks (and which fragments) landed on each visual page.
 *   4. Report the page model + current page to the extension host.
 *   5. Handle paging navigation (keyboard / buttons / wheel / host jump).
 */
import MarkdownIt from 'markdown-it';
import texmath from 'markdown-it-texmath';
import * as katex from 'katex';
import type {
  BlockInfo,
  BlockKind,
  HostToWebview,
  PageInfo,
  PageModel,
  WebviewToHost,
} from '../src/protocol';

const vscode: VsCodeApi | undefined =
  typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : undefined;

function post(msg: WebviewToHost): void {
  vscode?.postMessage(msg);
}

// ---------------------------------------------------------------------------
// Markdown parsing
// ---------------------------------------------------------------------------
interface ParsedBlock {
  id: string;
  kind: BlockKind;
  markdown: string;
  html: string;
}

interface ParsedDoc {
  blocks: ParsedBlock[];
}

const md = new MarkdownIt({ html: true, linkify: false, breaks: false, typographer: false }).use(texmath, {
  engine: katex,
  delimiters: 'dollars',
  katexOptions: { throwOnError: false, strict: 'ignore', trust: true },
});

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function stripFrontmatter(text: string): { body: string; lineOffset: number } {
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) {
    return { body: text, lineOffset: 0 };
  }
  const lines = text.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) return { body: text, lineOffset: 0 };
  const body = lines.slice(end + 1).join('\n');
  return { body, lineOffset: end + 1 };
}

interface RawBlock {
  kind: string;
  markdown: string;
  html: string;
  map: [number, number] | null;
}

function extractRawBlocks(body: string): RawBlock[] {
  const tokens = md.parse(body, {});
  const out: RawBlock[] = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    let j = i + 1;
    if (t.nesting === 1) {
      let depth = 1;
      while (j < tokens.length && depth > 0) {
        depth += tokens[j].nesting;
        j++;
      }
    }
    const group = tokens.slice(i, j);
    let map: [number, number] | null = t.map ?? null;
    if (!map) {
      const withMap = group.find((g) => g.map);
      if (withMap?.map) map = withMap.map as [number, number];
    }
    let html = '';
    try {
      html = md.renderer.render(group, md.options, {});
    } catch (err) {
      html = `<pre class="render-error">${escapeHtml(String(err))}</pre>`;
    }
    out.push({ kind: t.type, markdown: '', html, map });
    i = j;
  }
  return out;
}

function parseDocument(text: string): ParsedDoc {
  const { body, lineOffset } = stripFrontmatter(text.replace(/\r\n/g, '\n'));
  const lines = body.split('\n');
  const raws = extractRawBlocks(body);
  const blocks: ParsedBlock[] = [];
  let seq = 0;

  for (const raw of raws) {
    const map = raw.map ?? [seq, seq + 1];
    const markdown = lines.slice(map[0], map[1]).join('\n');
    seq = map[1] + 1;

    let kind: BlockKind = 'other';
    switch (raw.kind) {
      case 'heading_open':
        kind = 'heading';
        break;
      case 'paragraph_open':
        kind = 'paragraph';
        break;
      case 'math_block':
        kind = 'math';
        break;
      case 'table_open':
        kind = 'table';
        break;
      case 'blockquote_open':
        kind = 'blockquote';
        break;
      case 'bullet_list_open':
      case 'ordered_list_open':
        kind = 'list';
        break;
      case 'fence':
      case 'code_block':
        kind = 'code';
        break;
      case 'hr':
        kind = 'hr';
        break;
      case 'html_block':
        kind = 'html';
        break;
    }

    let html = raw.html;
    if (kind === 'math') {
      html = `<div class="math-inner">${html}</div>`;
    }

    blocks.push({
      id: `L${lineOffset + map[0] + 1}`,
      kind,
      markdown,
      html,
    });
  }

  return { blocks };
}

function stripMarkdown(mdText: string): string {
  return mdText
    .replace(/\$\$[\s\S]*?\$\$/g, ' ⟨公式⟩ ')
    .replace(/\$[^$\n]+\$/g, ' ⟨公式⟩ ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/`{1,3}[^`]*`{1,3}/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// DOM + layout state
// ---------------------------------------------------------------------------
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const clip = $<HTMLDivElement>('clip');
const flow = $<HTMLDivElement>('flow');
const paper = document.createElement('div');
paper.id = 'paper';
// The paper must paint *behind* the flowed content, so insert it before #flow.
clip.insertBefore(paper, flow);
const statusEl = $<HTMLDivElement>('status');
const prevBtn = $<HTMLButtonElement>('prev');
const nextBtn = $<HTMLButtonElement>('next');
const pageInput = $<HTMLInputElement>('pageInput');
const pageTotal = $<HTMLSpanElement>('pageTotal');
const copyBtn = $<HTMLButtonElement>('copyPage');

interface BlockFrag {
  page: number;
  top: number;
  bottom: number;
}

interface LayoutResult {
  pageW: number;
  pageH: number;
  gap: number;
  pageLeft: number;
  pageTop: number;
  step: number;
  totalPages: number;
  frags: Map<string, BlockFrag[]>;
}

const app = {
  filePath: '',
  fileName: '',
  blocks: [] as ParsedBlock[],
  layout: null as LayoutResult | null,
  pages: [] as PageInfo[],
  currentPage: 1,
  anchorBlockId: null as string | null,
  anchorPage: null as number | null,
  docSeq: 0,
};

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------
function computeGeometry(): { pageW: number; pageH: number; gap: number; pageLeft: number; pageTop: number } {
  const cw = clip.clientWidth;
  const ch = clip.clientHeight;
  const sideMargin = cw < 560 ? 10 : 26;
  const topMargin = 14;
  const bottomMargin = 14;
  const gap = cw < 560 ? 24 : 40;
  const pageW = Math.max(260, Math.min(cw - sideMargin * 2, 1120));
  const pageH = Math.max(180, ch - topMargin - bottomMargin);
  const pageLeft = Math.round((cw - pageW) / 2);
  return { pageW, pageH, gap, pageLeft, pageTop: topMargin };
}

/** Decide which blocks can be kept whole inside a page. */
function applyKeepClasses(pageW: number, pageH: number): void {
  const measure = document.createElement('div');
  measure.id = 'measure';
  measure.style.width = `${pageW}px`;
  measure.style.fontSize = getComputedStyle(document.body).fontSize;
  document.body.appendChild(measure);

  const children = [...flow.children] as HTMLElement[];
  const clones = children.map((el) => {
    const clone = el.cloneNode(true) as HTMLElement;
    clone.removeAttribute('data-id');
    measure.appendChild(clone);
    return clone;
  });

  // Single layout pass for all measurements.
  const heights = clones.map((c) => c.getBoundingClientRect().height);
  measure.remove();

  children.forEach((el, idx) => {
    const kind = el.dataset.kind as BlockKind | undefined;
    const h = heights[idx];
    el.classList.remove('keep');
    if (kind === 'heading' || kind === 'hr') {
      el.classList.add('keep');
    } else if (kind === 'math' || kind === 'table' || kind === 'code') {
      if (h <= pageH) el.classList.add('keep');
    } else {
      // Paragraphs, quotes, lists: keep whole unless taller than ~85% of a page.
      if (h <= pageH * 0.85) el.classList.add('keep');
    }
  });
}

/** Auto-shrink display math that is wider than a page, using CSS zoom. */
function applyMathZoom(pageW: number): void {
  for (const el of flow.querySelectorAll<HTMLElement>('.blk-math')) {
    const inner = el.querySelector<HTMLElement>('.math-inner');
    if (!inner) continue;
    el.style.zoom = '';
    inner.style.zoom = '';
    const katexDisplay = inner.querySelector<HTMLElement>('.katex-display');
    const width = katexDisplay ? katexDisplay.scrollWidth : inner.scrollWidth;
    if (width > pageW * 1.01) {
      const scale = Math.max(0.5, (pageW * 0.995) / width);
      el.style.zoom = scale.toFixed(3);
    }
  }
}

function scanFragments(layout: Omit<LayoutResult, 'totalPages' | 'frags'>): LayoutResult {
  const flowRect = flow.getBoundingClientRect();
  const step = layout.pageW + layout.gap;
  const frags = new Map<string, BlockFrag[]>();
  let maxPage = 1;

  let idx = 0;
  for (const el of flow.children as HTMLCollectionOf<HTMLElement>) {
    const id = el.dataset.id ?? `idx${idx}`;
    idx++;
    const rects = [...el.getClientRects()]
      .filter((r) => r.width > 0.5 && r.height > 0.5)
      .sort((a, b) => a.left - b.left || a.top - b.top);
    const list: BlockFrag[] = [];
    for (const r of rects) {
      const page = Math.max(1, Math.round((r.left - flowRect.left) / step) + 1);
      maxPage = Math.max(maxPage, page);
      const last = list[list.length - 1];
      if (last && last.page === page) {
        last.top = Math.min(last.top, r.top - flowRect.top);
        last.bottom = Math.max(last.bottom, r.bottom - flowRect.top);
      } else {
        list.push({ page, top: r.top - flowRect.top, bottom: r.bottom - flowRect.top });
      }
    }
    if (list.length) frags.set(id, list);
  }
  return { ...layout, totalPages: Math.max(1, maxPage), frags };
}

function buildPages(layout: LayoutResult, blocks: ParsedBlock[]): PageInfo[] {
  const pages: PageInfo[] = [];
  for (let p = 1; p <= layout.totalPages; p++) {
    const included: { block: ParsedBlock; frags: BlockFrag[]; frag: BlockFrag }[] = [];
    for (const block of blocks) {
      const frags = layout.frags.get(block.id);
      const frag = frags?.find((f) => f.page === p);
      if (frag) included.push({ block, frags: frags!, frag });
    }
    const mdParts = included.map((i) => i.block.markdown).filter((s) => s.trim().length);
    const previewSource = included
      .map((i) => stripMarkdown(i.block.markdown))
      .filter((s) => s.length)
      .join(' ');
    const first = included[0];
    const last = included[included.length - 1];
    pages.push({
      page: p,
      blocks: included.map(({ block, frags, frag }) => {
        const firstFragPage = frags[0].page;
        const lastFragPage = frags[frags.length - 1].page;
        const info: BlockInfo = {
          id: block.id,
          kind: block.kind,
          markdown: block.markdown,
          ...(frag.page > firstFragPage ? { continuesFromPrev: true } : {}),
          ...(frag.page < lastFragPage ? { continuesToNext: true } : {}),
        };
        return info;
      }),
      markdown: mdParts.join('\n\n'),
      preview: normalizePreview(previewSource),
      startsMidBlock: !!first && first.frag.page > first.frags[0].page,
      endsMidBlock: !!last && last.frag.page < last.frags[last.frags.length - 1].page,
    });
  }
  return pages;
}

function normalizePreview(s: string): string {
  const text = s.replace(/\s+/g, ' ').trim();
  return text.length > 120 ? text.slice(0, 117) + '…' : text;
}

function ensurePaperBlocks(): void {
  flow.innerHTML = '';
  for (const block of app.blocks) {
    const el = document.createElement('div');
    el.className = `blk blk-${block.kind}`;
    el.dataset.id = block.id;
    el.dataset.kind = block.kind;
    el.innerHTML = block.html;
    flow.appendChild(el);
  }
}

function measureAndLayout(preserve: { anchorBlockId?: string | null; anchorPage?: number | null }): void {
  if (!app.blocks.length) {
    app.layout = null;
    app.pages = [];
    app.currentPage = 1;
    pageTotal.textContent = '/ 0';
    pageInput.value = '1';
    statusEl.textContent = '空文档';
    paper.style.display = 'none';
    return;
  }
  const geo = computeGeometry();
  const { pageW, pageH, gap, pageLeft, pageTop } = geo;
  flow.style.width = `${pageW}px`;
  flow.style.height = `${pageH}px`;
  flow.style.columnWidth = `${pageW}px`;
  flow.style.columnGap = `${gap}px`;
  flow.style.left = '0px';
  flow.style.top = '0px';
  paper.style.display = '';
  paper.style.left = `${pageLeft}px`;
  paper.style.top = `${pageTop}px`;
  paper.style.width = `${pageW}px`;
  paper.style.height = `${pageH}px`;

  applyKeepClasses(pageW, pageH);
  applyMathZoom(pageW);
  // Force layout flush.
  void flow.offsetHeight;

  const layout = scanFragments({ ...geo, step: pageW + gap, totalPages: 0, frags: new Map() });
  app.layout = layout;
  app.pages = buildPages(layout, app.blocks);

  // Pick target page.
  let target = app.currentPage;
  const prevAnchor = preserve.anchorBlockId ?? null;
  if (prevAnchor) {
    const frags = layout.frags.get(prevAnchor);
    if (frags && frags.length) {
      const oldPage = preserve.anchorPage ?? app.currentPage;
      let best = frags[0];
      for (const f of frags) {
        if (Math.abs(f.page - oldPage) < Math.abs(best.page - oldPage)) best = f;
      }
      target = best.page;
    }
  } else if (preserve.anchorPage != null) {
    target = preserve.anchorPage;
  }
  target = clamp(target, 1, layout.totalPages);
  goToPage(target, { emit: false });
  // Emit the fresh model so the host can persist it.
  post({
    type: 'layout',
    model: currentModel(),
    currentPage: app.currentPage,
    anchorBlockId: app.anchorBlockId,
  });
}

function currentModel(): PageModel {
  return {
    filePath: app.filePath,
    fileName: app.fileName,
    totalPages: app.pages.length || 1,
    pages: app.pages,
  };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function findAnchorForPage(page: number): string | null {
  const layout = app.layout;
  if (!layout) return null;
  let firstVisible: string | null = null;
  for (const block of app.blocks) {
    const frags = layout.frags.get(block.id);
    if (!frags) continue;
    const onPage = frags.find((f) => f.page === page);
    if (!onPage) continue;
    if (firstVisible === null) firstVisible = block.id;
    // Prefer the first block that starts on this page.
    if (frags[0].page === page) return block.id;
  }
  return firstVisible;
}

function goToPage(page: number, opts: { emit: boolean }): void {
  const total = app.pages.length || 1;
  const target = clamp(Math.round(page), 1, total);
  app.currentPage = target;
  app.anchorBlockId = findAnchorForPage(target);
  const layout = app.layout;
  if (layout) {
    const tx = layout.pageLeft - (target - 1) * layout.step;
    flow.style.transform = `translate(${tx}px, ${layout.pageTop}px)`;
  }
  updateChrome();
  if (opts.emit) {
    post({
      type: 'pageChanged',
      page: app.currentPage,
      totalPages: total,
      anchorBlockId: app.anchorBlockId,
    });
  }
}

function updateChrome(): void {
  const total = app.pages.length || 1;
  pageInput.value = String(app.currentPage);
  pageTotal.textContent = `/ ${total}`;
  prevBtn.disabled = app.currentPage <= 1;
  nextBtn.disabled = app.currentPage >= total;
  statusEl.textContent = `${app.fileName} · 第 ${app.currentPage}/${total} 页`;
  statusEl.title = app.filePath;
}

// ---------------------------------------------------------------------------
// Loading documents
// ---------------------------------------------------------------------------
async function loadDocument(msg: Extract<HostToWebview, { type: 'load' }>): Promise<void> {
  const seq = ++app.docSeq;
  statusEl.textContent = '正在排版…';
  app.filePath = msg.filePath;
  app.fileName = msg.fileName;
  app.currentPage = 1;
  app.anchorBlockId = msg.anchorBlockId ?? null;
  app.anchorPage = msg.anchorPage ?? null;
  app.layout = null;
  app.pages = [];

  const parsed = parseDocument(msg.text);
  app.blocks = parsed.blocks;

  ensurePaperBlocks();

  // Wait for KaTeX web fonts so measurements are final.
  try {
    await document.fonts.ready;
  } catch {
    /* ignore */
  }
  // Two rAFs ensure styles + fonts have been applied before measuring.
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  if (seq !== app.docSeq) return;

  measureAndLayout({
    anchorBlockId: msg.anchorBlockId ?? null,
    anchorPage: msg.anchorPage ?? null,
  });
  // Re-run once after fonts settle (in case KaTeX fonts finished late).
  try {
    await document.fonts.ready;
  } catch {
    /* ignore */
  }
  requestAnimationFrame(() => {
    if (seq !== app.docSeq) return;
    const anchor = app.anchorBlockId;
    const page = app.currentPage;
    measureAndLayout({ anchorBlockId: anchor, anchorPage: page });
  });
}

// ---------------------------------------------------------------------------
// Navigation & events
// ---------------------------------------------------------------------------
function nextPage(): void {
  if (app.currentPage < app.pages.length) goToPage(app.currentPage + 1, { emit: true });
}

function prevPage(): void {
  if (app.currentPage > 1) goToPage(app.currentPage - 1, { emit: true });
}

prevBtn.addEventListener('click', () => {
  prevPage();
  prevBtn.blur();
});
nextBtn.addEventListener('click', () => {
  nextPage();
  nextBtn.blur();
});

pageInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const n = Number(pageInput.value.trim());
    if (Number.isFinite(n) && n >= 1) {
      goToPage(n, { emit: true });
    } else {
      pageInput.value = String(app.currentPage);
    }
    pageInput.blur();
  } else if (e.key === 'Escape') {
    pageInput.value = String(app.currentPage);
    pageInput.blur();
  }
  e.stopPropagation();
});
pageInput.addEventListener('blur', () => {
  pageInput.value = String(app.currentPage);
});

copyBtn.addEventListener('click', () => {
  const p = app.pages[app.currentPage - 1];
  if (!p) return;
  post({ type: 'copy', text: p.markdown });
  copyBtn.blur();
  flashStatus('已复制本页 Markdown');
});

let flashTimer: number | undefined;
function flashStatus(text: string): void {
  statusEl.textContent = text;
  window.clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => {
    updateChrome();
  }, 1400);
}

window.addEventListener('keydown', (e) => {
  if (e.target === pageInput) return;
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  let handled = true;
  switch (e.key) {
    case 'ArrowRight':
    case 'PageDown':
      nextPage();
      break;
    case ' ':
      if (e.shiftKey) prevPage();
      else nextPage();
      break;
    case 'ArrowLeft':
    case 'PageUp':
      prevPage();
      break;
    case 'Home':
      goToPage(1, { emit: true });
      break;
    case 'End':
      goToPage(app.pages.length || 1, { emit: true });
      break;
    default:
      handled = false;
  }
  if (handled) {
    e.preventDefault();
    e.stopPropagation();
  }
});

// Wheel / trackpad paging.
let wheelAccum = 0;
let wheelLockUntil = 0;
clip.addEventListener(
  'wheel',
  (e) => {
    // Let horizontally scrollable blocks (wide tables / formulas) scroll natively.
    const target = e.target as Element | null;
    const scroller = target?.closest?.('.blk-table, .blk-math') as HTMLElement | null;
    if (scroller && scroller.scrollWidth > scroller.clientWidth + 2 && !e.ctrlKey) {
      const atLeft = scroller.scrollLeft <= 0;
      const atRight = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 1;
      if ((e.deltaX < 0 || e.deltaY < 0) && !atLeft) return;
      if ((e.deltaX > 0 || e.deltaY > 0) && !atRight) return;
    }
    if (e.ctrlKey) return; // pinch zoom
    e.preventDefault();
    const now = performance.now();
    if (now < wheelLockUntil) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(delta) < 2) return;
    if (wheelAccum !== 0 && Math.sign(delta) !== Math.sign(wheelAccum)) wheelAccum = 0;
    wheelAccum += delta;
    if (Math.abs(wheelAccum) >= 90) {
      if (wheelAccum > 0) nextPage();
      else prevPage();
      wheelAccum = 0;
      wheelLockUntil = now + 320;
    }
  },
  { passive: false },
);

// Clicking anywhere marks this reader active; links open externally / are ignored safely.
let lastFocusPost = 0;
window.addEventListener('pointerdown', () => {
  const now = Date.now();
  if (now - lastFocusPost > 400) {
    lastFocusPost = now;
    post({ type: 'focus' });
  }
});
clip.addEventListener('click', (e) => {
  const a = (e.target as Element | null)?.closest?.('a');
  const href = a?.getAttribute('href');
  if (href) {
    e.preventDefault();
    if (/^https?:/i.test(href) || /^mailto:/i.test(href)) {
      vscode?.postMessage({ type: 'openLink', href } satisfies WebviewToHost);
    }
  }
});

window.addEventListener('message', (ev: MessageEvent) => {
  const msg = ev.data as HostToWebview;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'load') {
    void loadDocument(msg);
  } else if (msg.type === 'jump') {
    goToPage(msg.page, { emit: true });
  }
});

// Resize: keep the anchor block on screen, re-flow everything else.
let resizeTimer: number | undefined;
let lastSize = '';
const ro = new ResizeObserver(() => {
  const key = `${clip.clientWidth}x${clip.clientHeight}`;
  if (key === lastSize) return;
  lastSize = key;
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    if (!app.blocks.length) return;
    measureAndLayout({
      anchorBlockId: app.anchorBlockId,
      anchorPage: app.currentPage,
    });
    // Fonts may reflow on width change.
    try {
      void document.fonts.ready.then(() => {
        const anchor = app.anchorBlockId;
        const page = app.currentPage;
        measureAndLayout({ anchorBlockId: anchor, anchorPage: page });
      });
    } catch {
      /* ignore */
    }
  }, 160);
});
ro.observe(clip);

// ---------------------------------------------------------------------------
// Boot + test/debug API
// ---------------------------------------------------------------------------
interface DebugApi {
  load(text: string, filePath?: string, fileName?: string, anchorPage?: number | null): Promise<void>;
  getModel(): PageModel | null;
  getCurrentPage(): number;
  pages: () => PageInfo[];
}

declare global {
  interface Window {
    __pagebeacon?: DebugApi;
  }
}

window.__pagebeacon = {
  async load(text: string, filePath = '/tmp/test.md', fileName = 'test.md', anchorPage: number | null = 1) {
    await loadDocument({ type: 'load', text, filePath, fileName, anchorPage });
  },
  getModel() {
    return app.blocks.length ? currentModel() : null;
  },
  getCurrentPage() {
    return app.currentPage;
  },
  pages() {
    return app.pages;
  },
};

post({ type: 'ready' });
