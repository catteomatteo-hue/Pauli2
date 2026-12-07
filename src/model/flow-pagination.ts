/**
 * Deterministic A4 flow pagination & non-destructive document reflow for
 * Markdown and LaTeX Base Levels (`PrimaryFlowSource`).
 *
 * Pure: no DOM, no Obsidian.
 */

import type { Command } from "./commands";
import {
  type AnnotationAnchor,
  type Backdrop,
  type FlowMargins,
  type FlowPageSlice,
  type FlowTypography,
  type InkDocument,
  type InkLayer,
  type Page,
  type PageGeometry,
  type PrimarySourceKind,
  blankPage,
} from "./document";
import { type FlowBlock, parseLatexBlocks, parseMarkdownBlocks } from "./latex-parse";
import { nextPageId } from "./page-commands";
import { marginOf } from "./page-margin";
import {
  DEFAULT_A4_MARGINS,
  DEFAULT_FLOW_TYPOGRAPHY,
  type AnchorableElement,
  flowStartIndexOf,
  forEachAnchorableElement,
  normalizeFlowTypography,
  primaryPaperGeometry,
  retargetAnchorToPage,
} from "./primary-content";
import { UpdatePrimarySource, SetPrimaryTypography } from "./primary-commands";
import { t } from "../i18n/translate";

export interface ResolvedFlowTypography {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  margins: FlowMargins;
  pageSize: string;
  landscape: boolean;
  textColor?: string;
}

export interface PaginatedFlowPage {
  pageIndex: number;
  slice: FlowPageSlice;
  blocks: FlowBlock[];
  contentHeight: number;
}

export interface PaginatedFlowResult {
  typography: ResolvedFlowTypography;
  geometry: PageGeometry;
  contentWidth: number;
  contentHeight: number;
  pages: PaginatedFlowPage[];
  allBlockIds: Set<string>;
}

/** Merge partial typography with Pauli's standard A4 defaults. */
export function resolveFlowTypography(raw?: FlowTypography): ResolvedFlowTypography {
  const norm = raw ? normalizeFlowTypography(raw) : undefined;
  const margins = norm?.margins ?? DEFAULT_FLOW_TYPOGRAPHY.margins ?? DEFAULT_A4_MARGINS;
  return {
    fontFamily: norm?.fontFamily ?? DEFAULT_FLOW_TYPOGRAPHY.fontFamily ?? "sans",
    fontSize: norm?.fontSize ?? DEFAULT_FLOW_TYPOGRAPHY.fontSize ?? 22,
    lineHeight: norm?.lineHeight ?? DEFAULT_FLOW_TYPOGRAPHY.lineHeight ?? 1.6,
    margins: { ...margins },
    pageSize: norm?.pageSize ?? DEFAULT_FLOW_TYPOGRAPHY.pageSize ?? "a4",
    landscape: norm?.landscape === true,
    ...(norm?.textColor ? { textColor: norm.textColor } : {}),
  };
}

/** Parse either `"markdown"` or `"latex"` primary source into ordered structural blocks. */
export function parseFlowBlocks(kind: PrimarySourceKind, source: string): FlowBlock[] {
  return kind === "latex" ? parseLatexBlocks(source) : parseMarkdownBlocks(source);
}

function charWidthRatio(fontFamily: string): number {
  const lower = fontFamily.toLowerCase();
  if (lower.includes("mono") || lower.includes("courier") || lower.includes("consolas")) return 0.6;
  if (lower.includes("serif") || lower.includes("georgia") || lower.includes("palatino")) return 0.52;
  return 0.5;
}

/** Deterministic height estimate (page px) for a block inside `contentWidth`. */
export function estimateFlowBlockHeight(
  block: FlowBlock,
  typo: ResolvedFlowTypography,
  contentWidth: number,
): number {
  const linePx = typo.fontSize * typo.lineHeight;
  const avgCharPx = Math.max(4, typo.fontSize * charWidthRatio(typo.fontFamily));
  const charsPerLine = Math.max(12, Math.floor(contentWidth / avgCharPx));

  switch (block.kind) {
    case "rule":
      return Math.max(20, linePx * 0.9);
    case "title": {
      const titleLines = Math.max(1, Math.ceil((block.raw.length || 10) / (charsPerLine * 0.68)));
      const metaCount = block.meta?.length ?? 0;
      return titleLines * linePx * 1.45 + metaCount * linePx + typo.fontSize * 1.2;
    }
    case "heading": {
      const scale = block.level <= 1 ? 1.5 : block.level === 2 ? 1.3 : block.level === 3 ? 1.15 : 1.05;
      const lines = Math.max(1, Math.ceil((block.raw.length || 1) / (charsPerLine / scale)));
      return lines * linePx * scale + typo.fontSize * 0.75;
    }
    case "math": {
      const exprLines = Math.max(1, (block.latex ?? "").split("\n").length);
      return exprLines * linePx * 1.35 + typo.fontSize * 1.1;
    }
    case "code": {
      const codeLines = Math.max(1, (block.codeText ?? "").split("\n").length);
      return codeLines * linePx * 0.95 + typo.fontSize * 1.1;
    }
    case "list": {
      let totalLines = 0;
      const itemChars = Math.max(10, charsPerLine - 4);
      for (const item of block.items ?? []) {
        const textLen = item.reduce(
          (acc, tok) => acc + ("text" in tok ? tok.text.length : "latex" in tok ? tok.latex.length : 8),
          0,
        );
        totalLines += Math.max(1, Math.ceil(Math.max(1, textLen) / itemChars));
      }
      return Math.max(linePx, totalLines * linePx + typo.fontSize * 0.5);
    }
    case "quote":
    case "paragraph":
    default: {
      const textLen = Math.max(1, block.raw.replace(/\s+/g, " ").trim().length);
      const lines = Math.max(1, Math.ceil(textLen / charsPerLine));
      return lines * linePx + typo.fontSize * 0.55;
    }
  }
}

/** Break primary source into paginated slices matching `typography` paper size and margins. */
export function paginateFlow(
  kind: PrimarySourceKind,
  source: string,
  typography?: FlowTypography,
  sourceRev?: number,
): PaginatedFlowResult {
  const typo = resolveFlowTypography(typography);
  const geometry = primaryPaperGeometry(typo);
  const contentWidth = Math.max(180, geometry.width - typo.margins.left - typo.margins.right);
  const contentHeight = Math.max(180, geometry.height - typo.margins.top - typo.margins.bottom);
  const blocks = parseFlowBlocks(kind, source);
  const allBlockIds = new Set(blocks.map((b) => b.id));

  if (blocks.length === 0) {
    return {
      typography: typo,
      geometry,
      contentWidth,
      contentHeight,
      allBlockIds,
      pages: [
        {
          pageIndex: 0,
          blocks: [],
          contentHeight: 0,
          slice: {
            fromOffset: 0,
            toOffset: source.length,
            ...(sourceRev !== undefined ? { sourceRev } : {}),
          },
        },
      ],
    };
  }

  const pages: PaginatedFlowPage[] = [];
  let currentBlocks: FlowBlock[] = [];
  let currentHeight = 0;

  const flush = (): void => {
    if (currentBlocks.length === 0) return;
    const first = currentBlocks[0];
    const last = currentBlocks[currentBlocks.length - 1];
    pages.push({
      pageIndex: pages.length,
      blocks: currentBlocks,
      contentHeight: currentHeight,
      slice: {
        startBlock: first.id,
        endBlock: last.id,
        fromOffset: first.startOffset,
        toOffset: last.endOffset,
        ...(sourceRev !== undefined ? { sourceRev } : {}),
      },
    });
    currentBlocks = [];
    currentHeight = 0;
  };

  for (const block of blocks) {
    const h = estimateFlowBlockHeight(block, typo, contentWidth);
    if (currentBlocks.length > 0 && currentHeight + h > contentHeight) {
      flush();
    }
    currentBlocks.push(block);
    currentHeight += h;
  }
  flush();

  return {
    typography: typo,
    geometry,
    contentWidth,
    contentHeight,
    pages,
    allBlockIds,
  };
}

/** Whether a page holds zero Ink Layer annotations and can be safely trimmed on shrink. */
export function isPageAnnotationEmpty(page: Page): boolean {
  return (
    page.strokes.length === 0 &&
    page.images.length === 0 &&
    page.textBoxes.length === 0 &&
    (page.tables?.length ?? 0) === 0 &&
    (page.graphs?.length ?? 0) === 0 &&
    (page.equations?.length ?? 0) === 0 &&
    (page.connectors?.length ?? 0) === 0 &&
    (page.comments?.length ?? 0) === 0 &&
    (page.tasks?.length ?? 0) === 0
  );
}

interface PageMetaShot {
  page: Page;
  hadPrimaryKind: boolean;
  prevPrimaryKind: Page["primaryKind"];
  hadFlowSlice: boolean;
  prevFlowSlice: FlowPageSlice | undefined;
  hadLayers: boolean;
  prevLayers: InkLayer[] | undefined;
  prevGeometry: PageGeometry;
  prevBackdrop: Backdrop;
}

interface DetachedAnchorShot {
  element: AnchorableElement;
  hadAnchor: boolean;
  prevAnchor: AnnotationAnchor | undefined;
}

/**
 * Undoable command that synchronizes `doc.pages` (after any Page 1 cover) with
 * paginated flow slices:
 * - Preserves Cover page(s) completely untouched.
 * - Reuses existing `Page` instances & preserves all `InkLayer`s + annotations.
 * - Updates non-cover page geometry to match `typography.pageSize` / `landscape`.
 * - Appends new pages when content overflows.
 * - Trims trailing empty unannotated pages when content shrinks; keeps trailing
 *   pages that contain Ink Layers/annotations.
 * - Safely detaches orphaned `"block"` anchors to `"page"` mode without dropping
 *   or altering any Ink Layer element.
 */
export class SyncPrimaryFlowPages implements Command {
  readonly label = t("surface.command.setPageFlowSlice");
  private addedPages: Page[] = [];
  private removedPages: Page[] = [];
  private pageShots: PageMetaShot[] = [];
  private anchorShots: DetachedAnchorShot[] = [];
  private prevViewWidth: number | null = null;

  apply(doc: InkDocument): void {
    this.addedPages = [];
    this.removedPages = [];
    this.pageShots = [];
    this.anchorShots = [];
    this.prevViewWidth = doc.view.width;

    const primary = doc.primarySource;
    if (!primary) return;

    const flowStart = flowStartIndexOf(doc);
    const layout = paginateFlow(primary.kind, primary.source, primary.typography, primary.rev);
    const needed = layout.pages.length;
    const geom = layout.geometry;

    // 1. Update existing non-cover flow pages up to needed count, preserving Ink Layers & ids.
    const existingFlowCount = Math.max(0, doc.pages.length - flowStart);
    const shared = Math.min(existingFlowCount, needed);
    for (let s = 0; s < shared; s++) {
      const page = doc.pages[flowStart + s];
      this.pageShots.push({
        page,
        hadPrimaryKind: "primaryKind" in page,
        prevPrimaryKind: page.primaryKind,
        hadFlowSlice: "flowSlice" in page,
        prevFlowSlice: page.flowSlice ? structuredClone(page.flowSlice) : undefined,
        hadLayers: "layers" in page,
        prevLayers: page.layers ? [...page.layers] : undefined,
        prevGeometry: { ...page.geometry },
        prevBackdrop: structuredClone(page.backdrop),
      });
      page.primaryKind = primary.kind;
      page.flowSlice = layout.pages[s].slice;
      if (doc.layers && doc.layers.length > 0) {
        page.layers = [...doc.layers];
      }
      const margin = marginOf(page);
      if (margin.left > 0 || margin.right > 0) {
        page.geometry = { width: margin.left + geom.width + margin.right, height: geom.height };
        page.backdrop = {
          ...page.backdrop,
          frame: { x: margin.left, y: 0, width: geom.width, height: geom.height },
        };
      } else {
        page.geometry = { ...geom };
      }
    }

    // 2. Append new pages when paginated flow grows.
    for (let s = shared; s < needed; s++) {
      const page = blankPage(nextPageId(doc), geom);
      page.primaryKind = primary.kind;
      page.flowSlice = layout.pages[s].slice;
      if (doc.layers && doc.layers.length > 0) {
        page.layers = [...doc.layers];
      }
      doc.pages.push(page);
      this.addedPages.push(page);
    }

    // 3. Handle trailing non-cover pages when content shrinks: remove empty trailing pages,
    //    keep annotated ones with empty flowSlice so Ink Layers are never lost.
    const minKeep = Math.max(1, flowStart + needed);
    if (doc.pages.length > minKeep) {
      let cut = doc.pages.length;
      while (cut > minKeep && isPageAnnotationEmpty(doc.pages[cut - 1])) {
        cut--;
      }
      if (cut < doc.pages.length) {
        this.removedPages = doc.pages.splice(cut, doc.pages.length - cut);
      }
      for (let i = minKeep; i < doc.pages.length; i++) {
        const page = doc.pages[i];
        this.pageShots.push({
          page,
          hadPrimaryKind: "primaryKind" in page,
          prevPrimaryKind: page.primaryKind,
          hadFlowSlice: "flowSlice" in page,
          prevFlowSlice: page.flowSlice ? structuredClone(page.flowSlice) : undefined,
          hadLayers: "layers" in page,
          prevLayers: page.layers ? [...page.layers] : undefined,
          prevGeometry: { ...page.geometry },
          prevBackdrop: structuredClone(page.backdrop),
        });
        page.primaryKind = primary.kind;
        if (doc.layers && doc.layers.length > 0) {
          page.layers = [...doc.layers];
        }
        const margin = marginOf(page);
        if (margin.left > 0 || margin.right > 0) {
          page.geometry = { width: margin.left + geom.width + margin.right, height: geom.height };
          page.backdrop = {
            ...page.backdrop,
            frame: { x: margin.left, y: 0, width: geom.width, height: geom.height },
          };
        } else {
          page.geometry = { ...geom };
        }
        delete page.flowSlice;
      }
    }

    doc.view.width = doc.pages.reduce((maxW, p) => Math.max(maxW, p.geometry.width), geom.width);

    // 4. Detach orphaned block anchors across remaining pages without losing elements.
    for (const page of doc.pages) {
      forEachAnchorableElement(page, (element) => {
        const cur = element.anchor;
        if (!cur || cur.mode !== "block") return;
        if (cur.blockId && layout.allBlockIds.has(cur.blockId)) return;
        this.anchorShots.push({
          element,
          hadAnchor: "anchor" in element,
          prevAnchor: structuredClone(cur),
        });
        element.anchor = retargetAnchorToPage(cur);
      });
    }
  }

  invert(doc: InkDocument): void {
    for (const shot of this.anchorShots) {
      if (shot.hadAnchor && shot.prevAnchor !== undefined) shot.element.anchor = shot.prevAnchor;
      else delete shot.element.anchor;
    }
    for (const added of this.addedPages) {
      const idx = doc.pages.indexOf(added);
      if (idx >= 0) doc.pages.splice(idx, 1);
    }
    for (const removed of this.removedPages) {
      doc.pages.push(removed);
    }
    for (const shot of this.pageShots) {
      shot.page.geometry = { ...shot.prevGeometry };
      shot.page.backdrop = shot.prevBackdrop;
      if (shot.hadPrimaryKind && shot.prevPrimaryKind !== undefined) {
        shot.page.primaryKind = shot.prevPrimaryKind;
      } else {
        delete shot.page.primaryKind;
      }
      if (shot.hadFlowSlice && shot.prevFlowSlice !== undefined) {
        shot.page.flowSlice = shot.prevFlowSlice;
      } else {
        delete shot.page.flowSlice;
      }
      if (shot.hadLayers && shot.prevLayers !== undefined) {
        shot.page.layers = shot.prevLayers;
      } else {
        delete shot.page.layers;
      }
    }
    if (this.prevViewWidth !== null) {
      doc.view.width = this.prevViewWidth;
    }
    this.addedPages = [];
    this.removedPages = [];
    this.pageShots = [];
    this.anchorShots = [];
    this.prevViewWidth = null;
  }
}

/** Single undoable step: update primary Markdown/LaTeX source AND reflow A4 pages. */
export class UpdatePrimarySourceAndReflow implements Command {
  readonly label: string;
  private readonly edit: UpdatePrimarySource;
  private readonly sync = new SyncPrimaryFlowPages();

  constructor(nextSource: string, kind: PrimarySourceKind) {
    this.edit = new UpdatePrimarySource(nextSource, { kind });
    this.label = this.edit.label;
  }

  apply(doc: InkDocument): void {
    this.edit.apply(doc);
    this.sync.apply(doc);
  }

  invert(doc: InkDocument): void {
    this.sync.invert(doc);
    this.edit.invert(doc);
  }
}

/** Single undoable step: update A4 typography/margins AND reflow A4 pages. */
export class SetPrimaryTypographyAndReflow implements Command {
  readonly label: string;
  private readonly typo: SetPrimaryTypography;
  private readonly sync = new SyncPrimaryFlowPages();

  constructor(typography: FlowTypography, kind: PrimarySourceKind) {
    this.typo = new SetPrimaryTypography(typography, kind);
    this.label = this.typo.label;
  }

  apply(doc: InkDocument): void {
    this.typo.apply(doc);
    this.sync.apply(doc);
  }

  invert(doc: InkDocument): void {
    this.sync.invert(doc);
    this.typo.invert(doc);
  }
}
