/**
 * Undoable commands for Pauli's multi-level primary document content (`markdown`,
 * `latex`, `empty-pdf`, `imported-pdf`), reflow page slices, and non-destructive
 * annotation anchors (`model/primary-content.ts`).
 *
 * Every command isolates primary-level changes from overlaid Ink Layers and
 * restores exact field presence and key order on `invert()` so undo leaves the
 * document `JSON.stringify`-identical.
 *
 * Pure: no DOM, no Obsidian.
 */

import type { Command } from "./commands";
import {
  type AnnotationAnchor,
  type FlowPageSlice,
  type FlowTypography,
  type InkDocument,
  type Page,
  type PdfPrimaryMeta,
  type PrimaryDocumentKind,
  type PrimaryFlowSource,
  type PrimarySourceKind,
  pageById,
} from "./document";
import {
  type AnchorableElement,
  PRIMARY_SOURCE_MAX_CHARS,
  createPrimarySource,
  forEachAnchorableElement,
  normalizeAnchor,
  normalizeFlowSlice,
  normalizeFlowTypography,
  normalizePdfMeta,
  normalizePrimarySource,
  retargetAnchorToPage,
} from "./primary-content";
import { t } from "../i18n/translate";

function restoreFieldKeyOrder(target: object, order: readonly string[]): void {
  const record = target as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === order.length && keys.every((key, i) => key === order[i])) return;
  const rank = (key: string): number => {
    const i = order.indexOf(key);
    return i < 0 ? order.length : i;
  };
  const entries = Object.entries(record).sort((a, b) => rank(a[0]) - rank(b[0]));
  for (const key of keys) delete record[key];
  for (const [key, value] of entries) record[key] = value;
}

function pageHasElement(page: Page, target: AnchorableElement): boolean {
  let found = false;
  forEachAnchorableElement(page, (element) => {
    if (element === target) found = true;
  });
  return found;
}

/** Options for {@link SetPrimaryDocumentKind}. */
export interface SetPrimaryKindOptions {
  /** Replace (`PrimaryFlowSource`), clear (`null`), or leave untouched (`undefined`). */
  primarySource?: PrimaryFlowSource | null;
  /** Replace (`PdfPrimaryMeta`), clear (`null`), or leave untouched (`undefined`). */
  pdfMeta?: PdfPrimaryMeta | null;
}

interface DocumentPrimaryShot {
  hadContentKind: boolean;
  prevContentKind: PrimaryDocumentKind | undefined;
  hadPrimarySource: boolean;
  prevPrimarySource: PrimaryFlowSource | undefined;
  hadPdfMeta: boolean;
  prevPdfMeta: PdfPrimaryMeta | undefined;
  keyOrder: string[];
}

function captureDocumentPrimary(doc: InkDocument): DocumentPrimaryShot {
  return {
    hadContentKind: "contentKind" in doc,
    prevContentKind: doc.contentKind,
    hadPrimarySource: "primarySource" in doc,
    prevPrimarySource: doc.primarySource ? structuredClone(doc.primarySource) : undefined,
    hadPdfMeta: "pdfMeta" in doc,
    prevPdfMeta: doc.pdfMeta ? structuredClone(doc.pdfMeta) : undefined,
    keyOrder: Object.keys(doc),
  };
}

function restoreDocumentPrimary(doc: InkDocument, shot: DocumentPrimaryShot): void {
  if (shot.hadContentKind && shot.prevContentKind !== undefined) {
    doc.contentKind = shot.prevContentKind;
  } else {
    delete doc.contentKind;
  }
  if (shot.hadPrimarySource && shot.prevPrimarySource !== undefined) {
    doc.primarySource = shot.prevPrimarySource;
  } else {
    delete doc.primarySource;
  }
  if (shot.hadPdfMeta && shot.prevPdfMeta !== undefined) {
    doc.pdfMeta = shot.prevPdfMeta;
  } else {
    delete doc.pdfMeta;
  }
  restoreFieldKeyOrder(doc, shot.keyOrder);
}

/**
 * Set or switch a document's primary content kind (`markdown`, `latex`,
 * `empty-pdf`, `imported-pdf`) without touching overlaid Ink Layers on pages.
 */
export class SetPrimaryDocumentKind implements Command {
  readonly label = t("surface.command.setPrimaryKind");
  private shot: DocumentPrimaryShot | null = null;

  constructor(
    private readonly contentKind: PrimaryDocumentKind,
    private readonly options: SetPrimaryKindOptions = {},
  ) {}

  apply(doc: InkDocument): void {
    this.shot = captureDocumentPrimary(doc);
    doc.contentKind = this.contentKind;
    if (this.options.primarySource === null) {
      delete doc.primarySource;
    } else if (this.options.primarySource !== undefined) {
      const clean = normalizePrimarySource(this.options.primarySource);
      if (clean) doc.primarySource = clean;
      else delete doc.primarySource;
    }
    if (this.options.pdfMeta === null) {
      delete doc.pdfMeta;
    } else if (this.options.pdfMeta !== undefined) {
      const cleanMeta = normalizePdfMeta(this.options.pdfMeta);
      if (cleanMeta) doc.pdfMeta = cleanMeta;
      else delete doc.pdfMeta;
    }
  }

  invert(doc: InkDocument): void {
    if (!this.shot) return;
    restoreDocumentPrimary(doc, this.shot);
    this.shot = null;
  }
}

/** Options for {@link UpdatePrimarySource}. */
export interface UpdatePrimarySourceOptions {
  kind?: PrimarySourceKind;
  typography?: FlowTypography;
  updatedAt?: number;
  readOnly?: boolean;
}

/**
 * Edit the primary Markdown or LaTeX source on `doc`. Increments `rev` and
 * never touches `doc.pages` or any Ink Layer annotations.
 */
export class UpdatePrimarySource implements Command {
  readonly label = t("surface.command.editPrimarySource");
  private shot: DocumentPrimaryShot | null = null;

  constructor(
    private readonly nextSource: string,
    private readonly options: UpdatePrimarySourceOptions = {},
  ) {}

  apply(doc: InkDocument): void {
    this.shot = null;
    const clampedSource = this.nextSource.slice(0, PRIMARY_SOURCE_MAX_CHARS);
    const prev = doc.primarySource;
    const kind: PrimarySourceKind =
      this.options.kind ?? prev?.kind ?? (doc.contentKind === "latex" ? "latex" : "markdown");

    const nextTypography =
      this.options.typography !== undefined
        ? normalizeFlowTypography(this.options.typography)
        : prev?.typography;
    const nextReadOnly =
      this.options.readOnly !== undefined ? this.options.readOnly : prev?.readOnly;
    const nextUpdatedAt =
      this.options.updatedAt !== undefined &&
      Number.isFinite(this.options.updatedAt) &&
      this.options.updatedAt > 0
        ? Math.trunc(this.options.updatedAt)
        : prev?.updatedAt;

    if (
      prev &&
      prev.kind === kind &&
      prev.source === clampedSource &&
      JSON.stringify(prev.typography) === JSON.stringify(nextTypography) &&
      (prev.readOnly === true) === (nextReadOnly === true) &&
      prev.updatedAt === nextUpdatedAt
    ) {
      return;
    }

    this.shot = captureDocumentPrimary(doc);
    if (!prev) {
      const created = createPrimarySource(kind, clampedSource, nextTypography);
      if (nextUpdatedAt !== undefined) created.updatedAt = nextUpdatedAt;
      if (nextReadOnly === true) created.readOnly = true;
      doc.primarySource = created;
      return;
    }

    const updated: PrimaryFlowSource = {
      kind,
      source: clampedSource,
      rev: prev.rev + 1,
      ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
      ...(nextTypography ? { typography: nextTypography } : {}),
      ...(nextReadOnly === true ? { readOnly: true as const } : {}),
    };
    doc.primarySource = updated;
  }

  invert(doc: InkDocument): void {
    if (!this.shot) return;
    restoreDocumentPrimary(doc, this.shot);
    this.shot = null;
  }
}

/** Update typography/layout config for reflowable Markdown or LaTeX primary source. */
export class SetPrimaryTypography implements Command {
  readonly label = t("surface.command.setPrimaryTypography");
  private shot: DocumentPrimaryShot | null = null;

  constructor(
    private readonly typography: FlowTypography | undefined,
    private readonly defaultKind?: PrimarySourceKind,
  ) {}

  apply(doc: InkDocument): void {
    this.shot = null;
    const normalized = this.typography ? normalizeFlowTypography(this.typography) : undefined;
    const prev = doc.primarySource;
    if (prev && JSON.stringify(prev.typography) === JSON.stringify(normalized)) return;
    if (!prev && !normalized) return;

    this.shot = captureDocumentPrimary(doc);
    if (!prev) {
      const kind: PrimarySourceKind =
        this.defaultKind ?? (doc.contentKind === "latex" ? "latex" : "markdown");
      doc.primarySource = createPrimarySource(kind, "", normalized);
      return;
    }

    const next: PrimaryFlowSource = {
      kind: prev.kind,
      source: prev.source,
      rev: prev.rev + 1,
      ...(prev.updatedAt !== undefined ? { updatedAt: prev.updatedAt } : {}),
      ...(normalized ? { typography: normalized } : {}),
      ...(prev.readOnly === true ? { readOnly: true as const } : {}),
    };
    doc.primarySource = next;
  }

  invert(doc: InkDocument): void {
    if (!this.shot) return;
    restoreDocumentPrimary(doc, this.shot);
    this.shot = null;
  }
}

interface PageSliceShot {
  page: Page;
  hadPrimaryKind: boolean;
  prevPrimaryKind: PrimaryDocumentKind | undefined;
  hadFlowSlice: boolean;
  prevFlowSlice: FlowPageSlice | undefined;
  keyOrder: string[];
}

/** Set or clear a page's `flowSlice` (and optional `primaryKind` override). */
export class SetPageFlowSlice implements Command {
  readonly label = t("surface.command.setPageFlowSlice");
  private shot: PageSliceShot | null = null;

  constructor(
    readonly pageId: string,
    private readonly flowSlice: FlowPageSlice | undefined,
    private readonly primaryKind?: PrimaryDocumentKind,
  ) {}

  apply(doc: InkDocument): void {
    this.shot = null;
    const page = pageById(doc, this.pageId);
    if (!page) return;
    const cleanSlice = this.flowSlice ? normalizeFlowSlice(this.flowSlice) : undefined;
    this.shot = {
      page,
      hadPrimaryKind: "primaryKind" in page,
      prevPrimaryKind: page.primaryKind,
      hadFlowSlice: "flowSlice" in page,
      prevFlowSlice: page.flowSlice ? structuredClone(page.flowSlice) : undefined,
      keyOrder: Object.keys(page),
    };
    if (this.primaryKind !== undefined) page.primaryKind = this.primaryKind;
    if (cleanSlice) page.flowSlice = cleanSlice;
    else delete page.flowSlice;
  }

  invert(doc: InkDocument): void {
    if (!this.shot) return;
    const { page, hadPrimaryKind, prevPrimaryKind, hadFlowSlice, prevFlowSlice, keyOrder } =
      this.shot;
    const at = doc.pages.indexOf(page);
    const resolved = at >= 0 ? page : pageById(doc, this.pageId);
    if (!resolved) return;
    if (hadPrimaryKind && prevPrimaryKind !== undefined) resolved.primaryKind = prevPrimaryKind;
    else delete resolved.primaryKind;
    if (hadFlowSlice && prevFlowSlice !== undefined) resolved.flowSlice = prevFlowSlice;
    else delete resolved.flowSlice;
    restoreFieldKeyOrder(resolved, keyOrder);
    this.shot = null;
  }
}

interface ElementAnchorShot {
  element: AnchorableElement;
  hadKey: boolean;
  prevAnchor: AnnotationAnchor | undefined;
  keyOrder: string[];
}

/**
 * Set, update, or clear an {@link AnnotationAnchor} on a single annotation element
 * resolved by object identity on `pageId`.
 */
export class SetElementAnchor implements Command {
  readonly label = t("surface.command.setElementAnchor");
  private shot: ElementAnchorShot | null = null;

  constructor(
    readonly pageId: string,
    private readonly element: AnchorableElement,
    private readonly anchor: AnnotationAnchor | undefined,
  ) {}

  apply(doc: InkDocument): void {
    this.shot = null;
    const page = pageById(doc, this.pageId);
    if (!page || !pageHasElement(page, this.element)) return;
    const normalized = this.anchor ? normalizeAnchor(this.anchor) : undefined;
    if (JSON.stringify(this.element.anchor) === JSON.stringify(normalized)) return;

    this.shot = {
      element: this.element,
      hadKey: "anchor" in this.element,
      prevAnchor: this.element.anchor ? structuredClone(this.element.anchor) : undefined,
      keyOrder: Object.keys(this.element),
    };
    if (normalized) this.element.anchor = normalized;
    else delete this.element.anchor;
  }

  invert(doc: InkDocument): void {
    if (!this.shot || !pageById(doc, this.pageId)) return;
    const { element, hadKey, prevAnchor, keyOrder } = this.shot;
    if (hadKey && prevAnchor !== undefined) element.anchor = prevAnchor;
    else delete element.anchor;
    restoreFieldKeyOrder(element, keyOrder);
    this.shot = null;
  }
}

/**
 * Convert `"block"` anchors on `pageId` whose target block was deleted or
 * detached into fixed `"page"` anchors (`retargetAnchorToPage`). Never deletes or
 * moves the annotation elements themselves.
 */
export class DetachPageBlockAnchors implements Command {
  readonly label = t("surface.command.detachBlockAnchors");
  private shots: ElementAnchorShot[] = [];
  private readonly removedSet: ReadonlySet<string> | null;

  constructor(
    readonly pageId: string,
    removedBlockIds?: ReadonlySet<string> | readonly string[],
    private readonly fallbackByElement?: Pick<
      WeakMap<AnchorableElement, { x: number; y: number }>,
      "get"
    >,
  ) {
    this.removedSet = removedBlockIds
      ? removedBlockIds instanceof Set
        ? removedBlockIds
        : new Set(removedBlockIds)
      : null;
  }

  apply(doc: InkDocument): void {
    this.shots = [];
    const page = pageById(doc, this.pageId);
    if (!page) return;
    forEachAnchorableElement(page, (element) => {
      const current = element.anchor;
      if (!current || current.mode !== "block") return;
      if (
        this.removedSet &&
        current.blockId !== undefined &&
        !this.removedSet.has(current.blockId)
      ) {
        return;
      }
      const fb = this.fallbackByElement?.get(element);
      const next = retargetAnchorToPage(current, fb?.x, fb?.y);
      this.shots.push({
        element,
        hadKey: "anchor" in element,
        prevAnchor: structuredClone(current),
        keyOrder: Object.keys(element),
      });
      element.anchor = next;
    });
  }

  invert(doc: InkDocument): void {
    if (this.shots.length === 0 || !pageById(doc, this.pageId)) return;
    for (const shot of this.shots) {
      if (shot.hadKey && shot.prevAnchor !== undefined) shot.element.anchor = shot.prevAnchor;
      else delete shot.element.anchor;
      restoreFieldKeyOrder(shot.element, shot.keyOrder);
    }
    this.shots = [];
  }
}
