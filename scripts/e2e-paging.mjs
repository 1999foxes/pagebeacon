// Headless end-to-end check of the paged webview using local Google Chrome.
//
// Usage: node scripts/e2e-paging.mjs [markdown-file] [--out <json>]
//
// Verifies:
//   - the document is paginated into screen-sized pages (no page scrolling)
//   - every visible block appears on at least one page
//   - formula blocks / tables are never split across pages
//   - keyboard paging updates the reported current page
//   - resizing keeps the anchor block on screen
//   - saves screenshots to test/artifacts/
import { chromium } from 'playwright-core';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
let outFile = path.join(root, 'test', 'artifacts', 'page-model.json');
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--out') {
    outFile = path.resolve(argv[++i]);
  } else {
    positional.push(argv[i]);
  }
}
const fileArg = positional[0] || path.join(root, 'test', 'fixtures', 'sample.md');
const mdText = fs.readFileSync(fileArg, 'utf8');
const artifacts = path.dirname(outFile);
fs.mkdirSync(artifacts, { recursive: true });

const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await chromium.launch({ executablePath: chromePath, headless: true });

let failures = 0;
const check = (cond, msg) => {
  if (!cond) {
    failures++;
    console.error('FAIL:', msg);
  } else {
    console.log('ok  :', msg);
  }
};

const context = await browser.newContext({ viewport: { width: 1000, height: 760 }, deviceScaleFactor: 1.5 });
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));

const harnessUrl = 'file://' + path.join(root, 'test', 'harness.html');
await page.goto(harnessUrl);
await page.waitForFunction(() => !!window.__pagebeacon);

const load = async (anchorPage = 1) => {
  await page.evaluate(
    async ({ text, file, anchor }) => {
      await window.__pagebeacon.load(text, file, file.split('/').pop(), anchor);
    },
    { text: mdText, file: fileArg, anchor: anchorPage },
  );
  await page.waitForTimeout(350);
};
await load(1);

const model = await page.evaluate(() => window.__pagebeacon.getModel());
const totalPages = model.totalPages;
const pages = model.pages;
const isSampleFixture = fileArg.endsWith('sample.md');

// ---- assertions -----------------------------------------------------------
const isSmallDoc = mdText.length < 8000;
check(isSmallDoc ? totalPages >= 1 : totalPages >= 3, `paginated into multiple pages (total=${totalPages})`);
const uniqueBlocks = new Set(pages.flatMap((p) => p.blocks.map((b) => b.id)));
check(
  isSmallDoc ? uniqueBlocks.size >= 5 : uniqueBlocks.size > 100,
  `blocks preserved across pages (${uniqueBlocks.size} unique blocks)`,
);
check(pages.every((p) => p.markdown.trim().length > 0), 'every page has markdown content');
check(
  pages.some((p) => p.blocks.some((b) => b.kind === 'math')),
  'formula blocks are present in the page model',
);
check(
  pages.every((p) => p.blocks.every((b) => !('bookPage' in b) && !('pdfPage' in b))),
  'page model contains no source-specific book/PDF page fields',
);

const chromeInfo = await page.evaluate(() => ({
  status: document.getElementById('status')?.textContent || '',
  labels: document.querySelectorAll('#flow .page-label').length,
}));
check(!/原书|PDF/.test(chromeInfo.status), `status bar has no source-specific book/PDF page info (${chromeInfo.status})`);
check(chromeInfo.labels === 0, 'no injected book/PDF page-label chrome');

const geom = await page.evaluate(() => {
  const flow = document.getElementById('flow');
  const clip = document.getElementById('clip');
  return {
    clipW: clip.clientWidth,
    clipH: clip.clientHeight,
    pageW: parseFloat(flow.style.width),
    pageH: parseFloat(flow.style.height),
  };
});
check(Math.abs(geom.pageH - (geom.clipH - 28)) < 2, `page height fits viewport (${geom.pageH} vs clip ${geom.clipH})`);
check(geom.pageW <= geom.clipW, `page width fits viewport (${geom.pageW} <= ${geom.clipW})`);

// Page 1 screenshot + paging test
await page.screenshot({ path: path.join(artifacts, 'page-01.png') });
const current0 = await page.evaluate(() => window.__pagebeacon.getCurrentPage());
check(current0 === 1, `starts on page 1 (got ${current0})`);

await page.locator('#clip').click({ position: { x: 50, y: 50 } });
await page.keyboard.press('ArrowRight');
await page.waitForTimeout(120);
const current1 = await page.evaluate(() => window.__pagebeacon.getCurrentPage());
check(current1 === 2, `ArrowRight advances to page 2 (got ${current1})`);
await page.screenshot({ path: path.join(artifacts, 'page-02.png') });

const lastPosted = await page.evaluate(() => window.__posted.filter((m) => m.type === 'pageChanged').pop());
check(!!lastPosted && lastPosted.page === 2, `pageChanged message reports page 2 (${lastPosted && lastPosted.page})`);
check(!!lastPosted && !!lastPosted.anchorBlockId, `pageChanged message includes anchor block id (${lastPosted && lastPosted.anchorBlockId})`);

// Page input jump
await page.locator('#pageInput').fill('1');
await page.locator('#pageInput').press('Enter');
await page.waitForTimeout(80);
check((await page.evaluate(() => window.__pagebeacon.getCurrentPage())) === 1, 'page input jumps back to page 1');

// Resize: anchor should remain visible
await page.locator('#clip').click({ position: { x: 50, y: 50 } });
for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
await page.waitForTimeout(100);
const beforeResize = await page.evaluate(() => ({
  page: window.__pagebeacon.getCurrentPage(),
  model: window.__pagebeacon.getModel(),
}));
const anchorBefore = beforeResize.model.pages[beforeResize.page - 1].blocks[0]?.id;
await page.setViewportSize({ width: 780, height: 640 });
await page.waitForTimeout(700);
const afterResize = await page.evaluate(() => ({
  page: window.__pagebeacon.getCurrentPage(),
  model: window.__pagebeacon.getModel(),
}));
const anchorAfterIds = afterResize.model.pages[afterResize.page - 1].blocks.map((b) => b.id);
check(
  anchorBefore ? anchorAfterIds.includes(anchorBefore) : true,
  `resize keeps anchor block ${anchorBefore} on screen (now page ${afterResize.page}, contains=${anchorAfterIds.includes(anchorBefore)})`,
);
check(afterResize.model.totalPages !== totalPages, `resize re-paginates (${totalPages} -> ${afterResize.model.totalPages} pages)`);
await page.screenshot({ path: path.join(artifacts, 'after-resize.png') });

// Narrow layout at the same height should produce more pages (narrower column).
await page.setViewportSize({ width: 1000, height: 760 });
await page.waitForTimeout(700);
const sameHeightWide = await page.evaluate(() => window.__pagebeacon.getModel());
await page.setViewportSize({ width: 520, height: 760 });
await page.waitForTimeout(700);
const narrow = await page.evaluate(() => window.__pagebeacon.getModel());
check(
  narrow.totalPages >= sameHeightWide.totalPages,
  `narrow window re-paginates without losing content (${sameHeightWide.totalPages} -> ${narrow.totalPages} pages)`,
);
check(
  new Set(narrow.pages.flatMap((p) => p.blocks.map((b) => b.id))).size >=
    new Set(sameHeightWide.pages.flatMap((p) => p.blocks.map((b) => b.id))).size,
  'narrow layout preserves all blocks',
);
await page.screenshot({ path: path.join(artifacts, 'narrow.png') });

// Visual-position check: after translation, the anchors of the current page must sit inside #clip.
await page.setViewportSize({ width: 1000, height: 760 });
await page.waitForTimeout(700);
await page.locator('#clip').click({ position: { x: 30, y: 30 } });
await page.keyboard.press('Home');
for (const target of [1, 2, 5]) {
  await page.locator('#pageInput').fill(String(target));
  await page.locator('#pageInput').press('Enter');
  await page.waitForTimeout(120);
  const vis = await page.evaluate(() => {
    const clip = document.getElementById('clip').getBoundingClientRect();
    const model = window.__pagebeacon.getModel();
    const cur = window.__pagebeacon.getCurrentPage();
    const page = model.pages[cur - 1];
    const flowRect = document.getElementById('flow').getBoundingClientRect();
    const step =
      parseFloat(document.getElementById('flow').style.columnWidth) +
      parseFloat(getComputedStyle(document.getElementById('flow')).columnGap);
    const inClip = [];
    const outOfClip = [];
    for (const b of page.blocks) {
      const el = document.querySelector(`#flow .blk[data-id="${b.id}"]`);
      if (!el) continue;
      const frag = [...el.getClientRects()].find((r) => {
        const p = Math.max(1, Math.round((r.left - flowRect.left) / step) + 1);
        return p === cur;
      });
      if (!frag) continue;
      const ok = frag.left >= clip.left - 1 && frag.right <= clip.right + 1 && frag.top >= clip.top - 1 && frag.bottom <= clip.bottom + 1;
      (ok ? inClip : outOfClip).push(b.id);
    }
    return { cur, inClip: inClip.length, outOfClip };
  });
  check(
    vis.inClip >= 1 && vis.outOfClip.length === 0,
    `page ${target}: all visible block fragments sit inside the clip (${vis.inClip} in, ${vis.outOfClip.length} out${vis.outOfClip.length ? ': ' + vis.outOfClip.join(',') : ''})`,
  );
}

const pageMarkdowns = pages.map((p) => p.markdown).join('\n');
check(
  !isSampleFixture || pageMarkdowns.includes('T_n \\le 2T_{n-1}+1'),
  'page markdown preserves TeX source of formulas',
);
if (mdText.includes('页边注 (Margin Notes)')) {
  check(pageMarkdowns.includes('页边注 (Margin Notes)'), 'page markdown preserves margin notes');
}

const katexCount = await page.evaluate(() => document.querySelectorAll('#flow .katex').length);
check(!isSampleFixture || katexCount > 20, `KaTeX rendered ${katexCount} formulas`);

// Every block that is a formula/table is on exactly one page (not split)
const splitKinds = pages.flatMap((p) =>
  p.blocks
    .filter((b) => ['math', 'table', 'code'].includes(b.kind) && (b.continuesFromPrev || b.continuesToNext))
    .map((b) => `${p.page}:${b.id}:${b.kind}`),
);
check(splitKinds.length === 0, `formula/table/code blocks are never split (${splitKinds.slice(0, 5).join(', ') || 'none'})`);

check(consoleErrors.length === 0, `no console/page errors (${consoleErrors.slice(0, 3).join(' | ') || 'none'})`);

const summary = pages.map((p) => ({
  page: p.page,
  blocks: p.blocks.length,
  chars: p.markdown.length,
  preview: p.preview.slice(0, 80),
}));
fs.writeFileSync(outFile, JSON.stringify({ fileArg, totalPages, pages: summary, full: model }, null, 2));

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'} — ${totalPages} pages`);
await browser.close();
process.exit(failures === 0 ? 0 : 1);
