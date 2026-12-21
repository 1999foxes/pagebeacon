# PageBeacon

> A beacon for the page you are reading: turn long Markdown into screen-sized pages in Cursor / VS Code, and expose the current page to AI agents over MCP.

Long Markdown chapters are awkward to share with an AI: dumping a whole file burns context, while passing line numbers is brittle. **PageBeacon** gives both sides a shared unit of context — the **page** that is actually visible on screen.

## Features

- **Screen-sized pagination** — Markdown is laid out into pages that fit the current viewport. Navigate left/right instead of scrolling through thousands of lines.
- **Semantic block protection** — Formulas, tables, code blocks, lists, and headings are paginated as whole Markdown blocks whenever they fit on a page. Display math and tables are never split in half. Long paragraphs may continue across pages, while both pages keep the complete block.
- **Anchor on resize** — Resizing the window or changing font size re-paginates automatically and keeps the block you were reading on screen.
- **Per-file position memory** — Each file remembers where you left off.
- **Current-page MCP server** — The extension writes a page model to `~/.pagebeacon/state.json` and registers a stdio MCP server. Agent Chat can fetch the exact page you are reading without scanning the raw file.
- **Works in place** — The paged preview opens in the active editor column, not a new split.

## Install (from VSIX)

```bash
cd pagebeacon
npm install
npm run package          # builds dist/ + media/ and creates pagebeacon-0.1.0.vsix
```

Install the generated VSIX:

- **Cursor / VS Code UI:** Extensions panel → `...` → **Install from VSIX...** → select `pagebeacon-0.1.0.vsix`.
- **Cursor CLI:**

  ```bash
  "/Applications/Cursor.app/Contents/Resources/app/bin/cursor" \
    --install-extension pagebeacon-0.1.0.vsix
  ```

Reload the window after installing.

## Usage

1. Open any `.md` file and click the **PageBeacon** icon in the editor title bar, right-click the file and choose **PageBeacon: Open Paged Preview (Editor Tab)**, or run **PageBeacon: Open Paged Preview** from the command palette. The preview opens in the current column.
   - You can also use **Reopen Editor With... → PageBeacon** to open `.md` files directly in the custom editor.
2. Navigate:
   - `←` / `→`, `PgUp` / `PgDn`, `Space` / `Shift+Space`, `Home` / `End`, mouse wheel / trackpad;
   - type a page number in the bottom input and press Enter;
   - `Cmd+Alt+G` (`Ctrl+Alt+G` on Windows/Linux) opens a jump-to-page prompt;
   - click `⧉` to copy the current page's Markdown.
3. Page position is remembered per file. Reopening a file returns to the page you were reading.

### Cursor Agent Chat / MCP

The extension activates after startup (`onStartupFinished`) and registers:

- an MCP server via `vscode.cursor.mcp.registerServer({ name: 'pagebeacon', ... })`;
- a Cursor plugin directory (rule + command) via `vscode.cursor.plugins.registerPath(...)`.

The MCP process is launched with an absolute Node path: Cursor's bundled helper Node when available, otherwise a Node binary found on `PATH`.

Once registered, `pagebeacon` appears in the MCP list with these tools:

| Tool | Purpose |
| :--- | :--- |
| `reader_get_current_page` | Return the file path, page/total page numbers, and full Markdown of the active page |
| `reader_get_page(page)` | Return the full Markdown of a specific page |
| `reader_list_pages` | Compact page overview: one preview line per page, with the current page marked |

Tool descriptions intentionally describe capabilities only. Reading workflow rules belong in project instructions such as `AGENTS.md` or the bundled `resources/cursor-plugins/pagebeacon/rules/use-pagebeacon.mdc`.

**Fallback:** if automatic registration is unavailable (older Cursor, or plain VS Code), the extension shows a one-time hint and can copy a config snippet to the clipboard. Add it to your MCP configuration manually:

```json
{
  "mcpServers": {
    "pagebeacon": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/pagebeacon/dist/mcp-server.js"],
      "env": {}
    }
  }
}
```

> Automatic MCP and plugin registration rely on Cursor's extension APIs (`vscode.cursor.mcp.registerServer` / `vscode.cursor.plugins.registerPath`). In plain VS Code the paged preview still works; only MCP wiring needs manual configuration.

## Project layout

```text
pagebeacon/
├── package.json                 # extension manifest (commands, custom editor, menus, keybindings)
├── src/
│   ├── protocol.ts              # shared types between webview, extension host, and MCP server
│   ├── statePath.ts             # ~/.pagebeacon state path (PAGEBEACON_HOME override)
│   ├── extension.ts             # extension host: panels, messages, persistence, MCP + plugin registration
│   └── mcp-server.ts            # standalone stdio MCP server (bundled to dist/mcp-server.js)
├── webview/pagebeacon.ts        # paginated rendering (markdown-it + KaTeX + CSS multi-column)
├── media/webview.css            # page, block, and control styles
├── resources/cursor-plugins/    # plugin source registered via cursor.plugins.registerPath
├── scripts/
│   ├── build.mjs                # esbuild bundle + KaTeX asset copy
│   ├── e2e-paging.mjs           # headless Chrome pagination acceptance checks
│   ├── e2e-extension-stub.mjs   # extension host smoke test with a vscode stub
│   ├── e2e-webview-smoke.mjs    # real webview HTML/CSP smoke test
│   └── e2e-full-chain.mjs       # webview → extension → state.json → MCP end-to-end
└── test/
    ├── mcp.test.mjs             # MCP integration tests over stdio
    ├── harness.html             # standalone webview test harness
    └── fixtures/sample.md       # self-contained Markdown fixture
```

## How it works

### Pagination

1. Strip YAML frontmatter and parse Markdown into top-level blocks with `markdown-it` (`html: true`) + `markdown-it-texmath` + KaTeX.
2. Wrap each block as `<div class="blk" data-id="L<line>">`; the id comes from the starting source line and stays stable across layouts.
3. Use CSS multi-column layout: `column-width = page width`, `height = page height`, `column-fill: auto`. Content flows horizontally page by page; the container uses `overflow: hidden` and translates the flow with `translateX`. There is no vertical scrollbar.
4. Before final layout, measure block heights in an invisible container:
   - formulas / tables / code blocks / paragraphs / quotes / lists get `break-inside: avoid` when they fit on a page;
   - headings get `break-after: avoid` so they are not stranded at a page bottom;
   - blocks taller than a page are allowed to break naturally.
5. After layout, `getClientRects()` maps each block (and fragments of blocks) to pages to build the page model.

### Page model

Written atomically (temp file + `rename`) to `~/.pagebeacon/state.json` (override with `PAGEBEACON_HOME`):

```jsonc
{
  "version": 1,
  "activeFilePath": "/abs/path/chapter.md",
  "files": {
    "/abs/path/chapter.md": {
      "fileName": "chapter.md",
      "totalPages": 13,
      "currentPage": 2,
      "pages": [
        {
          "page": 2,
          "markdown": "<!-- complete Markdown of all blocks on this page -->",
          "preview": "Short plain-text preview …",
          "startsMidBlock": true,
          "endsMidBlock": false,
          "blocks": [{ "id": "L38", "kind": "paragraph", "markdown": "…" }]
        }
      ]
    }
  }
}
```

The MCP server reads this file on demand, so no long-lived shared memory is required.

## Development and tests

```bash
npm run typecheck
npm run build            # dist/ + media/ (KaTeX assets)
npm run test             # MCP integration tests (node:test)
npm run e2e:paging       # pagination acceptance checks on test/fixtures/sample.md
npm run e2e:stub         # extension host smoke test (messages → state.json)
npm run e2e:webview      # loads the extension's real webview HTML with CSP
npm run e2e:chain        # webview → extension → state.json → MCP full chain
```

- Headless Chrome is required for the browser checks. Default path: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` on macOS; override with `CHROME_PATH`.
- Acceptance artifacts (screenshots and `page-model.json`) are written to `test/artifacts/` (gitignored).
- `scripts/e2e-paging.mjs` accepts any Markdown file:

  ```bash
  node scripts/e2e-paging.mjs path/to/your.md --out /tmp/your-model.json
  ```

## Known limitations

- Page boundaries depend on viewport size and font timing, so page numbers are not stable across window sizes. Use `page + block id (source line)` when referring to a location.
- Paragraphs, quotes, and lists can span pages; a cross-page block appears in full on both adjacent pages' `markdown`, with `startsMidBlock` / `endsMidBlock` flags and notes.
- Oversized display math is auto-shrunk with CSS `zoom` (min 0.5); oversized tables/code blocks keep horizontal scrolling within the block.
- No highlighting, search, annotations, or side chat. The extension does not call Cursor's chat model directly; chat goes through MCP.
- Cursor-specific MCP/plugin registration is verified with stubs; real Cursor behavior depends on the Cursor version.
- If Cursor shows the extension MCP as connected with 0 tools, toggle the Extension source off and on in MCP settings. That refreshes the tool snapshot.

## License

[MIT](LICENSE) © 2026 crocofox
