/**
 * Shared types and message protocol between:
 *   - the webview (paged preview)
 *   - the extension host (state writer)
 *   - the MCP server (state reader)
 *
 * This file must stay free of Node/DOM imports so it can be bundled for the browser.
 */

export type BlockKind =
  | 'heading'
  | 'paragraph'
  | 'math'
  | 'table'
  | 'blockquote'
  | 'list'
  | 'code'
  | 'hr'
  | 'html'
  | 'other';

export interface BlockInfo {
  id: string;
  kind: BlockKind;
  /** Original Markdown source of the whole block (not trimmed at page boundaries). */
  markdown: string;
  /** This fragment continues from the previous page. */
  continuesFromPrev?: boolean;
  /** This fragment continues onto the next page. */
  continuesToNext?: boolean;
}

export interface PageInfo {
  /** 1-based page number in the paged preview. */
  page: number;
  blocks: BlockInfo[];
  /** Markdown of all blocks visible on this page, joined by blank lines. */
  markdown: string;
  /** Short plain-text snippet for navigation (reader_list_pages). */
  preview: string;
  startsMidBlock: boolean;
  endsMidBlock: boolean;
}

export interface PageModel {
  filePath: string;
  fileName: string;
  totalPages: number;
  pages: PageInfo[];
}

export interface StoredFileState extends PageModel {
  currentPage: number;
  updatedAt: string;
}

export interface StoredState {
  version: 1;
  updatedAt: string;
  activeFilePath: string | null;
  files: Record<string, StoredFileState>;
}

// ---------------------------------------------------------------------------
// webview -> extension host
// ---------------------------------------------------------------------------
export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'layout'; model: PageModel; currentPage: number; anchorBlockId: string | null }
  | { type: 'pageChanged'; page: number; totalPages: number; anchorBlockId: string | null }
  | { type: 'focus' }
  | { type: 'copy'; text: string }
  | { type: 'openLink'; href: string };

// ---------------------------------------------------------------------------
// extension host -> webview
// ---------------------------------------------------------------------------
export type HostToWebview =
  | {
      type: 'load';
      text: string;
      filePath: string;
      fileName: string;
      anchorBlockId?: string | null;
      anchorPage?: number | null;
    }
  | { type: 'jump'; page: number };

export const STATE_DIR_NAME = '.pagebeacon';
export const STATE_FILE_NAME = 'state.json';
