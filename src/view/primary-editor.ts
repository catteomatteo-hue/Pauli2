/**
 * Base Level (`markdown` / `latex`) visual A4 page layer + isolated source editor.
 *
 * Visual stacking:
 * - `.goodobsidian-primary-layer` sits inside `surfaceEl` directly above
 *   `backdropCanvas` (z-index: 1) and BELOW `dryCanvas` (z-index: 2) and
 *   `wetCanvas` (z-index: 3), so ALL Ink Layers always render visually OVER
 *   the Base Level Markdown/LaTeX content.
 *
 * Input isolation:
 * - Base Level source editing is ONLY permitted via finger touch, mouse, or
 *   keyboard when Base Level (`"base"`) is active.
 * - Apple Pencil (`pointerType === "pen"`) NEVER edits or types in Base Level:
 *   any pen pointerdown blurs the editor and passes straight to `PointerController`
 *   to draw on an Ink Layer.
 */

import { LIGHT_PAPER, type PaperTheme } from "../canvas/backdrop";
import type { DocumentLayout, PageBox } from "../canvas/page-layout";
import { type InkDocument, type PrimarySourceKind, isCoverRuling, pdfFrameOf } from "../model/document";
import { applyColorToFlowSource, sanitizeFlowColor } from "../model/flow-color";
import { type PaginatedFlowResult, paginateFlow, resolveFlowTypography } from "../model/flow-pagination";
import {
  effectiveDocumentKind,
  flowStartIndexOf,
  isPrimaryContentReadOnly,
  isReflowableKind,
} from "../model/primary-content";
import { renderFlowBlocks } from "./primary-render";

export interface PrimaryEditorCallbacks {
  isBaseActive: () => boolean;
  onCommitSource: (source: string, kind: PrimarySourceKind) => void;
  onPenRejectedFromEditor?: () => void;
  onEditingChange?: (editing: boolean) => void;
}

const COMMIT_DEBOUNCE_MS = 220;

export function fontCssOf(fontFamily: string): string {
  const lower = fontFamily.trim().toLowerCase();
  if (lower === "serif") return "var(--font-serif, Georgia, 'Times New Roman', serif)";
  if (lower === "mono") return "var(--font-monospace, ui-monospace, Menlo, monospace)";
  if (lower === "sans" || !lower) {
    return "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'Helvetica Neue', var(--font-text, sans-serif)";
  }
  return `${fontFamily}, -apple-system, BlinkMacSystemFont, sans-serif`;
}

export class PrimaryEditor {
  /** Visual A4 Base Level layer (z-index: 1, below Ink dry/wet canvases). */
  readonly viewLayerEl: HTMLElement;
  /** Interactive source overlay container placed in `paperEl`. */
  readonly editHostEl: HTMLElement;
  private readonly editorFrameEl: HTMLElement;
  private readonly textarea: HTMLTextAreaElement;

  private pageViews: HTMLElement[] = [];
  private doc: InkDocument | null = null;
  private layout: DocumentLayout | null = null;
  private cachedKey = "";
  private cachedPagination: PaginatedFlowResult | null = null;
  private editingPageIndex = -1;
  private commitTimer = 0;
  private lastScale = 1;
  private nightPages = new Set<number>();
  private paper: PaperTheme = LIGHT_PAPER;

  constructor(
    surfaceEl: HTMLElement,
    paperEl: HTMLElement,
    private readonly callbacks: PrimaryEditorCallbacks,
  ) {
    this.viewLayerEl = surfaceEl.createDiv({ cls: "goodobsidian-primary-layer is-hidden" });
    this.viewLayerEl.setAttribute("aria-hidden", "true");

    this.editHostEl = paperEl.createDiv({ cls: "goodobsidian-primary-editor is-hidden" });
    this.editorFrameEl = this.editHostEl.createDiv({ cls: "goodobsidian-primary-editor-frame" });
    this.textarea = this.editorFrameEl.createEl("textarea", {
      cls: "goodobsidian-primary-input",
      attr: { spellcheck: "true" },
    });

    // Strict Apple Pencil vs mouse/finger isolation:
    // - If pointerType === "pen", immediately blur & let event reach PointerController!
    // - Otherwise, if Base Level is active, stop propagation so typing & cursor placement work.
    this.textarea.addEventListener("pointerdown", (event: PointerEvent) => {
      if (event.pointerType === "pen") {
        event.preventDefault();
        this.editHostEl.addClass("is-pen-handoff");
        this.textarea.blur();
        this.callbacks.onPenRejectedFromEditor?.();
        return;
      }
      event.stopPropagation();
    });
    for (const type of ["pointermove", "pointerup", "pointercancel"] as const) {
      this.textarea.addEventListener(type, (event: PointerEvent) => {
        if (event.pointerType !== "pen") event.stopPropagation();
      });
    }
    this.textarea.addEventListener("touchstart", (event: TouchEvent) => {
      for (let i = 0; i < event.changedTouches.length; i++) {
        const touch = event.changedTouches.item(i);
        if (touch?.touchType === "stylus") {
          event.preventDefault();
          this.editHostEl.addClass("is-pen-handoff");
          this.textarea.blur();
          this.callbacks.onPenRejectedFromEditor?.();
          return;
        }
      }
      event.stopPropagation();
    });
    this.textarea.addEventListener("touchmove", (event: TouchEvent) => {
      for (let i = 0; i < event.changedTouches.length; i++) {
        const touch = event.changedTouches.item(i);
        if (touch?.touchType === "stylus") return;
      }
      event.stopPropagation();
    });

    this.textarea.addEventListener("input", () => this.scheduleCommit());
    this.textarea.addEventListener("blur", () => {
      this.flushCommit();
      this.hideEditorBox();
    });
    this.textarea.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        this.stopEditing(true);
      }
    });
  }

  get isEditing(): boolean {
    return this.editingPageIndex >= 0;
  }

  containsTarget(target: EventTarget | null): boolean {
    return target instanceof Node && this.editHostEl.contains(target);
  }

  /** Sync viewport translation identically to `paperEl`. */
  syncViewport(offsetX: number, scrollY: number): void {
    this.viewLayerEl.setCssStyles({
      transform: `translate(${offsetX}px, ${-scrollY}px)`,
    });
  }

  /** Re-render paginated Base Level views and reposition editor if open. */
  render(
    doc: InkDocument,
    layout: DocumentLayout,
    scale: number,
    options?: { nightPages?: ReadonlySet<number>; darkInk?: boolean; paper?: PaperTheme },
  ): void {
    this.doc = doc;
    this.layout = layout;
    this.lastScale = scale;
    this.nightPages = new Set(options?.nightPages ?? []);
    if (options?.paper) this.paper = options.paper;

    const kind = effectiveDocumentKind(doc);
    if (!isReflowableKind(kind) || !doc.primarySource) {
      this.viewLayerEl.addClass("is-hidden");
      this.hideEditorBox();
      return;
    }

    this.viewLayerEl.removeClass("is-hidden");
    const primary = doc.primarySource;
    const typo = resolveFlowTypography(primary.typography);
    const cacheKey = `${kind}:${primary.rev}:${primary.source.length}:${JSON.stringify(typo)}:${primary.source.slice(0, 64)}`;
    let layoutChanged = false;
    if (!this.cachedPagination || this.cachedKey !== cacheKey) {
      this.cachedPagination = paginateFlow(kind, primary.source, typo, primary.rev);
      this.cachedKey = cacheKey;
      layoutChanged = true;
    }
    const paginated = this.cachedPagination;
    const baseActive = this.callbacks.isBaseActive();
    this.viewLayerEl.toggleClass("is-base-active", baseActive);

    const boxes = layout.boxes;
    const flowStart = flowStartIndexOf(doc);
    while (this.pageViews.length < boxes.length) {
      const pageEl = this.viewLayerEl.createDiv({ cls: "goodobsidian-primary-page" });
      pageEl.createDiv({ cls: "goodobsidian-primary-page-body" });
      this.pageViews.push(pageEl);
    }
    for (let i = boxes.length; i < this.pageViews.length; i++) {
      this.pageViews[i].addClass("is-hidden");
    }

    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      const page = doc.pages[i];
      const pageEl = this.pageViews[i];
      if (!page || i < flowStart || isCoverRuling(page.backdrop.kind)) {
        pageEl.addClass("is-hidden");
        continue;
      }
      const bodyEl = pageEl.firstElementChild as HTMLElement | null;
      pageEl.removeClass("is-hidden");
      const night = this.nightPages.has(box.index);
      pageEl.toggleClass("is-night", night);
      pageEl.toggleClass("is-kind-latex", kind === "latex");
      pageEl.toggleClass("is-kind-markdown", kind === "markdown");
      pageEl.toggleClass("is-being-edited", this.editingPageIndex === i);

      const frame = pdfFrameOf(page.backdrop, { width: box.width, height: box.height });
      const sliceIndex = i - flowStart;
      const baseColor = !night && typo.textColor ? typo.textColor : undefined;
      pageEl.setCssStyles({
        left: `${((box.x + frame.x) * scale).toFixed(2)}px`,
        top: `${((box.y + frame.y) * scale).toFixed(2)}px`,
        width: `${(frame.width * scale).toFixed(2)}px`,
        height: `${(frame.height * scale).toFixed(2)}px`,
        paddingTop: `${(typo.margins.top * scale).toFixed(2)}px`,
        paddingRight: `${(typo.margins.right * scale).toFixed(2)}px`,
        paddingBottom: `${(typo.margins.bottom * scale).toFixed(2)}px`,
        paddingLeft: `${(typo.margins.left * scale).toFixed(2)}px`,
        fontFamily: fontCssOf(typo.fontFamily),
        fontSize: `${(typo.fontSize * scale).toFixed(2)}px`,
        lineHeight: String(typo.lineHeight),
      });

      const slice = paginated.pages[sliceIndex];
      const renderSig = `${cacheKey}:${sliceIndex}:${slice?.blocks.length ?? 0}:${baseColor ?? ""}`;
      if (bodyEl && (layoutChanged || bodyEl.dataset.renderSig !== renderSig)) {
        bodyEl.dataset.renderSig = renderSig;
        renderFlowBlocks(bodyEl, slice?.blocks ?? [], {
          kind,
          isFirstPage: sliceIndex === 0,
          baseColor,
          onMathReady: () => {
            if (this.doc && this.layout) this.forceRerender();
          },
        });
      }
    }

    if (this.editingPageIndex >= 0) {
      if (this.editingPageIndex < flowStart) {
        this.editingPageIndex = Math.min(flowStart, Math.max(0, boxes.length - 1));
      } else if (this.editingPageIndex >= boxes.length) {
        this.editingPageIndex = Math.max(flowStart, boxes.length - 1);
      }
      this.positionEditor(boxes[this.editingPageIndex], scale);
    }
  }

  private forceRerender(): void {
    this.cachedKey = "";
    if (this.doc && this.layout) {
      this.render(this.doc, this.layout, this.lastScale, {
        nightPages: this.nightPages,
        paper: this.paper,
      });
    }
  }

  /** Open & focus the source editor on `pageIndex` (skips cover pages). */
  openForPage(pageIndex: number): boolean {
    if (!this.doc || !this.layout) return false;
    const kind = effectiveDocumentKind(this.doc);
    if (!isReflowableKind(kind) || !this.doc.primarySource) return false;
    if (isPrimaryContentReadOnly(this.doc)) return false;

    const flowStart = flowStartIndexOf(this.doc);
    if (flowStart >= this.layout.boxes.length) return false;
    const clamped = Math.max(flowStart, Math.min(this.layout.boxes.length - 1, pageIndex));
    const box = this.layout.boxes[clamped];
    if (!box) return false;

    this.editingPageIndex = clamped;
    this.textarea.value = this.doc.primarySource.source;
    this.textarea.placeholder =
      kind === "latex"
        ? "% LaTeX: \\section{Titolo}, $x^2$, $$\\int_a^b f(x)dx$$..."
        : "# Markdown: # Titolo, **grassetto**, $E=mc^2$...";
    this.editHostEl.removeClass("is-pen-handoff");
    this.editHostEl.removeClass("is-hidden");
    this.positionEditor(box, this.lastScale);
    this.updateEditedPageClass();
    this.textarea.focus({ preventScroll: true });
    this.callbacks.onEditingChange?.(true);
    return true;
  }

  /** Wrap current selection (or insert color span/command at caret) in Base Level source. */
  applyTextColor(rawColor: string): boolean {
    const color = sanitizeFlowColor(rawColor);
    if (!color || !this.doc?.primarySource) return false;
    const kind = effectiveDocumentKind(this.doc);
    if (!isReflowableKind(kind) || isPrimaryContentReadOnly(this.doc)) return false;

    if (this.editingPageIndex < 0) {
      const opened = this.openForPage(flowStartIndexOf(this.doc));
      if (!opened) return false;
      const endPos = this.textarea.value.length;
      this.textarea.setSelectionRange(endPos, endPos);
    }

    const start = this.textarea.selectionStart ?? this.textarea.value.length;
    const end = this.textarea.selectionEnd ?? start;
    const applied = applyColorToFlowSource(kind, this.textarea.value, start, end, color);
    if (!applied) return false;

    this.textarea.value = applied.nextSource;
    this.textarea.focus({ preventScroll: true });
    this.textarea.setSelectionRange(applied.nextStart, applied.nextEnd);
    this.flushCommit();
    return true;
  }

  stopEditing(commit = true): void {
    if (commit) this.flushCommit();
    else this.cancelPendingCommit();
    if (this.editingPageIndex < 0) return;
    this.textarea.blur();
    this.hideEditorBox();
  }

  private hideEditorBox(): void {
    if (this.editingPageIndex < 0) return;
    this.editingPageIndex = -1;
    this.editHostEl.removeClass("is-pen-handoff");
    this.editHostEl.addClass("is-hidden");
    this.updateEditedPageClass();
    this.callbacks.onEditingChange?.(false);
  }

  private updateEditedPageClass(): void {
    for (let i = 0; i < this.pageViews.length; i++) {
      this.pageViews[i].toggleClass("is-being-edited", i === this.editingPageIndex);
    }
  }

  private positionEditor(box: PageBox | undefined, scale: number): void {
    if (!box || !this.doc?.primarySource) return;
    const page = this.doc.pages[box.index];
    const frame = page
      ? pdfFrameOf(page.backdrop, { width: box.width, height: box.height })
      : { x: 0, y: 0, width: box.width, height: box.height };
    const typo = resolveFlowTypography(this.doc.primarySource.typography);
    this.editHostEl.toggleClass("is-night", this.nightPages.has(box.index));
    const left = (box.x + frame.x + typo.margins.left) * scale;
    const top = (box.y + frame.y + typo.margins.top) * scale;
    const width = Math.max(120, (frame.width - typo.margins.left - typo.margins.right) * scale);
    const height = Math.max(120, (frame.height - typo.margins.top - typo.margins.bottom) * scale);
    this.editorFrameEl.setCssStyles({
      left: `${left.toFixed(2)}px`,
      top: `${top.toFixed(2)}px`,
      width: `${width.toFixed(2)}px`,
      height: `${height.toFixed(2)}px`,
    });
    this.textarea.setCssStyles({
      fontFamily:
        this.doc.primarySource.kind === "latex"
          ? "var(--font-monospace, Menlo, monospace)"
          : fontCssOf(typo.fontFamily),
      fontSize: `${Math.max(13, Math.min(26, typo.fontSize * scale)).toFixed(2)}px`,
      lineHeight: String(typo.lineHeight),
    });
  }

  private cancelPendingCommit(): void {
    if (this.commitTimer) {
      window.clearTimeout(this.commitTimer);
      this.commitTimer = 0;
    }
  }

  private scheduleCommit(): void {
    this.cancelPendingCommit();
    this.commitTimer = window.setTimeout(() => {
      this.commitTimer = 0;
      this.flushCommit();
    }, COMMIT_DEBOUNCE_MS);
  }

  private flushCommit(): void {
    this.cancelPendingCommit();
    if (!this.doc?.primarySource) return;
    const kind = effectiveDocumentKind(this.doc);
    if (!isReflowableKind(kind)) return;
    const next = this.textarea.value;
    if (next !== this.doc.primarySource.source) {
      this.callbacks.onCommitSource(next, kind);
    }
  }

  destroy(): void {
    this.cancelPendingCommit();
    this.viewLayerEl.remove();
    this.editHostEl.remove();
  }
}
