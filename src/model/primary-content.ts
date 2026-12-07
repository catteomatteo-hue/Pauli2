/**
 * Multi-level primary document architecture (`Fase 2A`): cleanly separates the
 * single primary document/page content (`markdown`, `latex`, `empty-pdf`,
 * `imported-pdf`) from the independent Ink Layers overlaid on top.
 *
 * Pure: no DOM, no Obsidian.
 */

import { DEFAULT_PAPER_WIDTH, SCHEMA_VERSION } from "../constants";
import { coverMonogramBox, coverTitleBox } from "./cover";
import {
  type AnnotationAnchor,
  type AnnotationAnchorFallback,
  type AnnotationAnchorMode,
  type CoverRuling,
  type FlowMargins,
  type FlowPageSlice,
  type FlowTypography,
  type InkDocument,
  type Page,
  type PageGeometry,
  type PdfPrimaryMeta,
  type PrimaryDocumentKind,
  type PrimaryFlowSource,
  type PrimarySourceKind,
  blankPage,
  isCoverRuling,
} from "./document";
import { sanitizeFlowColor } from "./flow-color";
import { COVER_COLORS, coverBackdrop, sizeGeometry } from "./templates";

export const PRIMARY_DOCUMENT_KINDS: readonly PrimaryDocumentKind[] = [
  "markdown",
  "latex",
  "empty-pdf",
  "imported-pdf",
] as const;

export const PRIMARY_SOURCE_KINDS: readonly PrimarySourceKind[] = ["markdown", "latex"] as const;

/** Generous upper bound for embedded primary Markdown/LaTeX source (chars). */
export const PRIMARY_SOURCE_MAX_CHARS = 2_000_000;

/** Upper bound for optional block id / hash metadata inside anchors. */
const MAX_BLOCK_ID_LEN = 128;
const MAX_BLOCK_HASH_LEN = 64;
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 48;
const MIN_LINE_HEIGHT = 1;
const MAX_LINE_HEIGHT = 3;
const MAX_MARGIN_PX = 400;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && n >= 0 ? Math.trunc(n) : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Type guard for the four mutually exclusive primary document kinds. */
export function isPrimaryDocumentKind(value: unknown): value is PrimaryDocumentKind {
  return typeof value === "string" && (PRIMARY_DOCUMENT_KINDS as readonly string[]).includes(value);
}

/** Type guard for reflowable primary source kinds (`markdown` or `latex`). */
export function isPrimarySourceKind(value: unknown): value is PrimarySourceKind {
  return value === "markdown" || value === "latex";
}

export function isReflowableKind(kind: PrimaryDocumentKind): kind is PrimarySourceKind {
  return kind === "markdown" || kind === "latex";
}

export function isPdfKind(kind: PrimaryDocumentKind): kind is "empty-pdf" | "imported-pdf" {
  return kind === "empty-pdf" || kind === "imported-pdf";
}

/**
 * Effective primary document kind, preserving full backward compatibility:
 * legacy FineNotes notebooks without `contentKind` resolve as `"imported-pdf"`
 * when backed by non-template PDF pages, and otherwise `"empty-pdf"`.
 */
export function effectiveDocumentKind(
  doc: Pick<InkDocument, "contentKind" | "primarySource" | "pages">,
): PrimaryDocumentKind {
  if (isPrimaryDocumentKind(doc.contentKind)) return doc.contentKind;
  if (doc.primarySource && isPrimarySourceKind(doc.primarySource.kind)) {
    return doc.primarySource.kind;
  }
  if (doc.pages.some((page) => page.backdrop.kind === "pdf" && page.backdrop.template !== true)) {
    return "imported-pdf";
  }
  return "empty-pdf";
}

/** Effective primary content kind for a specific page. */
export function effectivePagePrimaryKind(
  page: Pick<Page, "primaryKind" | "backdrop">,
  doc?: Pick<InkDocument, "contentKind" | "primarySource" | "pages">,
): PrimaryDocumentKind {
  if (isPrimaryDocumentKind(page.primaryKind)) return page.primaryKind;
  if (page.backdrop.kind === "pdf" && page.backdrop.template !== true) {
    return "imported-pdf";
  }
  return doc ? effectiveDocumentKind(doc) : "empty-pdf";
}

/**
 * Whether the primary layer itself is read-only (for example an imported PDF
 * whose original vector/text content must never be accidentally altered).
 * Note that Ink Layers remain editable unless `doc.readOnly === true` or a
 * specific Ink Layer is locked.
 */
export function isPrimaryContentReadOnly(
  doc: Pick<InkDocument, "contentKind" | "primarySource" | "pdfMeta" | "pages" | "readOnly">,
  page?: Pick<Page, "primaryKind" | "backdrop">,
): boolean {
  if (doc.readOnly === true) return true;
  const kind = page ? effectivePagePrimaryKind(page, doc) : effectiveDocumentKind(doc);
  if (kind === "imported-pdf") return true;
  if (doc.pdfMeta?.lockedSource === true) return true;
  if (doc.primarySource?.readOnly === true) return true;
  return false;
}

/** Whether Ink Layers overlaid on the document can accept edits (unless individually locked). */
export function canEditInkLayers(doc: Pick<InkDocument, "readOnly">): boolean {
  return doc.readOnly !== true;
}

/** Create a clean initial primary flow source for Markdown or LaTeX documents. */
export function createPrimarySource(
  kind: PrimarySourceKind,
  source = "",
  typography?: FlowTypography,
): PrimaryFlowSource {
  const cleanTypography = normalizeFlowTypography(typography);
  return {
    kind,
    source: source.slice(0, PRIMARY_SOURCE_MAX_CHARS),
    rev: 1,
    ...(cleanTypography ? { typography: cleanTypography } : {}),
  };
}

/** Create clean primary PDF metadata for `empty-pdf` or `imported-pdf`. */
export function createPdfMeta(
  kind: "empty-pdf" | "imported-pdf",
  options: Omit<PdfPrimaryMeta, "lockedSource"> & { lockedSource?: boolean } = {},
): PdfPrimaryMeta | undefined {
  const meta: PdfPrimaryMeta = {
    ...(typeof options.pageSize === "string" && options.pageSize.trim()
      ? { pageSize: options.pageSize.trim() }
      : {}),
    ...(options.landscape === true ? { landscape: true as const } : {}),
    ...(typeof options.sourcePath === "string" && options.sourcePath.trim()
      ? { sourcePath: options.sourcePath.trim() }
      : {}),
    ...(nonNegativeInt(options.pageCount) !== undefined
      ? { pageCount: nonNegativeInt(options.pageCount) }
      : {}),
    ...(kind === "imported-pdf" || options.lockedSource === true
      ? { lockedSource: true as const }
      : {}),
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function normalizeFlowMargins(raw: unknown): FlowMargins | undefined {
  if (!isRecord(raw)) return undefined;
  const top = finiteNumber(raw.top);
  const right = finiteNumber(raw.right);
  const bottom = finiteNumber(raw.bottom);
  const left = finiteNumber(raw.left);
  if (top === undefined || right === undefined || bottom === undefined || left === undefined) {
    return undefined;
  }
  return {
    top: round2(clamp(top, 0, MAX_MARGIN_PX)),
    right: round2(clamp(right, 0, MAX_MARGIN_PX)),
    bottom: round2(clamp(bottom, 0, MAX_MARGIN_PX)),
    left: round2(clamp(left, 0, MAX_MARGIN_PX)),
  };
}

/** Standard A4 margins in page px (210x297mm scaled to 1024x1448 -> ~20mm = 96px). */
export const DEFAULT_A4_MARGINS: Readonly<FlowMargins> = {
  top: 96,
  right: 88,
  bottom: 96,
  left: 88,
};

/** Default A4 flow typography for Markdown and LaTeX base levels. */
export const DEFAULT_FLOW_TYPOGRAPHY: Readonly<FlowTypography> = {
  fontFamily: "sans",
  fontSize: 22,
  lineHeight: 1.6,
  margins: { ...DEFAULT_A4_MARGINS },
  pageSize: "a4",
};

/** Normalize page size id (`"a4"` and `"standard"` both refer to A4). */
export function normalizePrimaryPageSizeId(raw?: string): string {
  const lower = (raw ?? "a4").trim().toLowerCase();
  if (!lower || lower === "a4") return "a4";
  if (lower === "standard") return "standard";
  return lower;
}

/** Intrinsic page geometry for Markdown/LaTeX Base Level pages. */
export function primaryPaperGeometry(
  typography?: Pick<FlowTypography, "pageSize" | "landscape">,
): PageGeometry {
  const id = normalizePrimaryPageSizeId(typography?.pageSize);
  const templateId = id === "a4" ? "standard" : id;
  return sizeGeometry(templateId, typography?.landscape === true);
}

/** Index of the first non-cover page where reflowable Base Level content begins. */
export function flowStartIndexOf(doc: Pick<InkDocument, "pages">): number {
  let idx = 0;
  while (idx < doc.pages.length && isCoverRuling(doc.pages[idx].backdrop.kind)) {
    idx++;
  }
  return idx;
}

export function normalizeFlowTypography(raw: unknown): FlowTypography | undefined {
  if (!isRecord(raw)) return undefined;
  const fontFamily =
    typeof raw.fontFamily === "string" && raw.fontFamily.trim()
      ? raw.fontFamily.trim().slice(0, 64)
      : undefined;
  const fontSize = finiteNumber(raw.fontSize);
  const lineHeight = finiteNumber(raw.lineHeight);
  const margins = normalizeFlowMargins(raw.margins);
  const pageSize =
    typeof raw.pageSize === "string" && raw.pageSize.trim() ? raw.pageSize.trim() : undefined;
  const textColor = sanitizeFlowColor(raw.textColor) ?? undefined;
  const out: FlowTypography = {
    ...(fontFamily ? { fontFamily } : {}),
    ...(fontSize !== undefined
      ? { fontSize: round2(clamp(fontSize, MIN_FONT_SIZE, MAX_FONT_SIZE)) }
      : {}),
    ...(lineHeight !== undefined
      ? { lineHeight: round2(clamp(lineHeight, MIN_LINE_HEIGHT, MAX_LINE_HEIGHT)) }
      : {}),
    ...(margins ? { margins } : {}),
    ...(pageSize ? { pageSize } : {}),
    ...(raw.landscape === true ? { landscape: true as const } : {}),
    ...(textColor ? { textColor } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface BuildPrimaryFlowOptions {
  withCover?: boolean;
  title?: string;
  cover?: CoverRuling;
  coverColor?: string;
  pageSize?: string;
  landscape?: boolean;
}

/** Build a clean A4 multi-level Markdown or LaTeX document with 0 initial Ink Layers. */
export function buildPrimaryFlowDocument(
  kind: PrimarySourceKind,
  initialSource = "",
  options: BuildPrimaryFlowOptions = {},
): InkDocument {
  const typo: FlowTypography = {
    ...DEFAULT_FLOW_TYPOGRAPHY,
    margins: { ...DEFAULT_A4_MARGINS },
    ...(options.pageSize ? { pageSize: options.pageSize } : {}),
    ...(options.landscape ? { landscape: true as const } : {}),
  };
  const geometry = primaryPaperGeometry(typo);
  const pages: Page[] = [];
  if (options.withCover) {
    const coverKind: CoverRuling = options.cover ?? "cover-gradient";
    const coverColorId = options.coverColor ?? COVER_COLORS[0].id;
    const backdrop = coverBackdrop(coverKind, coverColorId);
    const cover = blankPage("p1", geometry);
    cover.backdrop = backdrop;
    const coverTitle = (options.title ?? "").trim() || (kind === "latex" ? "LaTeX" : "Markdown");
    const cloth = backdrop.paperColor ?? "";
    const monogram = coverMonogramBox(coverKind, geometry, cloth, coverTitle, "t0");
    if (monogram) cover.textBoxes.push(monogram);
    cover.textBoxes.push(coverTitleBox(coverKind, geometry, cloth, coverTitle, "t1"));
    pages.push(cover);
  }
  const contentId = options.withCover ? "p2" : "p1";
  const page = blankPage(contentId, geometry);
  page.primaryKind = kind;
  pages.push(page);
  return {
    version: SCHEMA_VERSION,
    view: { scrollY: 0, width: geometry.width || DEFAULT_PAPER_WIDTH, scale: 1 },
    pages,
    contentKind: kind,
    primarySource: createPrimarySource(kind, initialSource, typo),
  };
}

export function normalizePrimarySource(raw: unknown): PrimaryFlowSource | undefined {
  if (!isRecord(raw) || !isPrimarySourceKind(raw.kind)) return undefined;
  if (typeof raw.source !== "string") return undefined;
  const rev = nonNegativeInt(raw.rev) ?? 1;
  const updatedAt = nonNegativeInt(raw.updatedAt);
  const typography = normalizeFlowTypography(raw.typography);
  return {
    kind: raw.kind,
    source: raw.source.slice(0, PRIMARY_SOURCE_MAX_CHARS),
    rev,
    ...(updatedAt !== undefined && updatedAt > 0 ? { updatedAt } : {}),
    ...(typography ? { typography } : {}),
    ...(raw.readOnly === true ? { readOnly: true as const } : {}),
  };
}

export function storePrimarySource(
  source: PrimaryFlowSource | undefined,
): PrimaryFlowSource | undefined {
  return source ? normalizePrimarySource(source) : undefined;
}

export function normalizePdfMeta(raw: unknown): PdfPrimaryMeta | undefined {
  if (!isRecord(raw)) return undefined;
  const pageSize =
    typeof raw.pageSize === "string" && raw.pageSize.trim() ? raw.pageSize.trim() : undefined;
  const sourcePath =
    typeof raw.sourcePath === "string" && raw.sourcePath.trim() ? raw.sourcePath.trim() : undefined;
  const pageCount = nonNegativeInt(raw.pageCount);
  const out: PdfPrimaryMeta = {
    ...(pageSize ? { pageSize } : {}),
    ...(raw.landscape === true ? { landscape: true as const } : {}),
    ...(sourcePath ? { sourcePath } : {}),
    ...(pageCount !== undefined ? { pageCount } : {}),
    ...(raw.lockedSource === true ? { lockedSource: true as const } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function storePdfMeta(meta: PdfPrimaryMeta | undefined): PdfPrimaryMeta | undefined {
  return meta ? normalizePdfMeta(meta) : undefined;
}

function cleanBlockToken(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, maxLen);
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeFlowSlice(raw: unknown): FlowPageSlice | undefined {
  if (!isRecord(raw)) return undefined;
  const startBlock = cleanBlockToken(raw.startBlock, MAX_BLOCK_ID_LEN);
  const endBlock = cleanBlockToken(raw.endBlock, MAX_BLOCK_ID_LEN);
  const fromOffset = nonNegativeInt(raw.fromOffset);
  const toOffset = nonNegativeInt(raw.toOffset);
  const sourceRev = nonNegativeInt(raw.sourceRev);
  const out: FlowPageSlice = {
    ...(startBlock ? { startBlock } : {}),
    ...(endBlock ? { endBlock } : {}),
    ...(fromOffset !== undefined ? { fromOffset } : {}),
    ...(toOffset !== undefined && (fromOffset === undefined || toOffset >= fromOffset)
      ? { toOffset }
      : {}),
    ...(sourceRev !== undefined ? { sourceRev } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function storeFlowSlice(slice: FlowPageSlice | undefined): FlowPageSlice | undefined {
  return slice ? normalizeFlowSlice(slice) : undefined;
}

function normalizeAnchorFallback(raw: unknown): AnnotationAnchorFallback | undefined {
  if (!isRecord(raw)) return undefined;
  const x = finiteNumber(raw.x);
  const y = finiteNumber(raw.y);
  if (x === undefined || y === undefined) return undefined;
  return { x: round2(x), y: round2(y) };
}

/**
 * Validate and normalize an annotation anchor.
 * A `"block"` anchor without a valid `blockId` automatically falls back to
 * `"page"` mode so no annotation is ever discarded or left dangling.
 */
export function normalizeAnchor(raw: unknown): AnnotationAnchor | undefined {
  if (!isRecord(raw)) return undefined;
  const rawMode = raw.mode;
  if (rawMode !== "block" && rawMode !== "page") return undefined;
  const blockId = cleanBlockToken(raw.blockId, MAX_BLOCK_ID_LEN);
  const blockHash = cleanBlockToken(raw.blockHash, MAX_BLOCK_HASH_LEN);
  const dx = finiteNumber(raw.dx);
  const dy = finiteNumber(raw.dy);
  const pageFallback = normalizeAnchorFallback(raw.pageFallback);
  const mode: AnnotationAnchorMode =
    rawMode === "block" && blockId !== undefined ? "block" : "page";
  return {
    mode,
    ...(mode === "block" && blockId ? { blockId } : {}),
    ...(mode === "block" && blockHash ? { blockHash } : {}),
    ...(mode === "block" && dx !== undefined ? { dx: round2(dx) } : {}),
    ...(mode === "block" && dy !== undefined ? { dy: round2(dy) } : {}),
    ...(pageFallback ? { pageFallback } : {}),
  };
}

export function storeAnchor(anchor: AnnotationAnchor | undefined): AnnotationAnchor | undefined {
  return anchor ? normalizeAnchor(anchor) : undefined;
}

/** Build a block-following anchor with explicit page fallback coordinates. */
export function attachBlockAnchor(
  blockId: string,
  dx: number,
  dy: number,
  pageFallback: AnnotationAnchorFallback,
  blockHash?: string,
): AnnotationAnchor {
  return {
    mode: "block",
    blockId: blockId.trim().slice(0, MAX_BLOCK_ID_LEN),
    ...(blockHash ? { blockHash: blockHash.trim().slice(0, MAX_BLOCK_HASH_LEN) } : {}),
    dx: round2(dx),
    dy: round2(dy),
    pageFallback: { x: round2(pageFallback.x), y: round2(pageFallback.y) },
  };
}

/** Build a fixed-page-coordinate anchor. */
export function attachPageAnchor(x: number, y: number): AnnotationAnchor {
  return {
    mode: "page",
    pageFallback: { x: round2(x), y: round2(y) },
  };
}

/**
 * Safely convert a block anchor to fixed page coordinates when its logical
 * block is deleted or radically altered, ensuring annotations are never lost.
 */
export function retargetAnchorToPage(
  anchor: AnnotationAnchor | undefined,
  fallbackX?: number,
  fallbackY?: number,
): AnnotationAnchor {
  const x =
    fallbackX !== undefined && Number.isFinite(fallbackX)
      ? round2(fallbackX)
      : anchor?.pageFallback?.x;
  const y =
    fallbackY !== undefined && Number.isFinite(fallbackY)
      ? round2(fallbackY)
      : anchor?.pageFallback?.y;
  return {
    mode: "page",
    ...(x !== undefined && y !== undefined ? { pageFallback: { x, y } } : {}),
  };
}

export function resolveAnchorMode(element: { anchor?: AnnotationAnchor }): AnnotationAnchorMode {
  return element.anchor?.mode ?? "page";
}

/** Any page annotation element that supports an {@link AnnotationAnchor}. */
export type AnchorableElement = { anchor?: AnnotationAnchor };

/** Visit every anchorable element on `page`. */
export function forEachAnchorableElement(
  page: Page,
  visit: (element: AnchorableElement) => void,
): void {
  for (const stroke of page.strokes) visit(stroke);
  for (const image of page.images) visit(image);
  for (const box of page.textBoxes) visit(box);
  for (const table of page.tables ?? []) visit(table);
  for (const graph of page.graphs ?? []) visit(graph);
  for (const equation of page.equations ?? []) visit(equation);
  for (const connector of page.connectors ?? []) visit(connector);
  for (const comment of page.comments ?? []) visit(comment);
}

/** Whether any element on `page` carries an {@link AnnotationAnchor}. */
export function hasElementAnchors(page: Page): boolean {
  let found = false;
  forEachAnchorableElement(page, (element) => {
    if (element.anchor !== undefined) found = true;
  });
  return found;
}

/** Whether `doc` uses multi-level primary document metadata beyond legacy FineNotes. */
export function usesPrimaryDocFeature(doc: InkDocument): boolean {
  if (doc.contentKind !== undefined) return true;
  if (doc.primarySource !== undefined) return true;
  if (doc.pdfMeta !== undefined) return true;
  return doc.pages.some((page) => page.primaryKind !== undefined || page.flowSlice !== undefined);
}
