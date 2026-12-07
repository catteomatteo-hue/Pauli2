/**
 * Touch-friendly "Livelli" panel rendered inside `PageSidebar`.
 *
 * Displays:
 * - Upper stack of `InkLayer`s (topmost at top, down to index 0) with:
 *   - Single-tap row selection
 *   - Eye toggle (visible/hidden)
 *   - Lock toggle (locked/unlocked)
 *   - Move Up / Move Down buttons (always constrained above Base Level)
 *   - Rename (inline prompt or Menu) and Delete
 * - Bottom immutable **Livello Base** row (`Markdown` / `LaTeX` / `PDF` / `Carta`),
 *   showing a Pencil lock badge (never drawable with Apple Pencil) and single-tap
 *   selection when Base Level is Markdown/LaTeX/PDF.
 */

import { type App, Menu, Modal, setIcon } from "obsidian";
import { type LayerThumbContext, renderLayerThumbnail } from "../canvas/layer-thumb";
import type { InkDocument, InkLayer, Page, PrimaryDocumentKind } from "../model/document";
import type { ActiveLayerTarget } from "../model/layer-routing";
import { effectiveDocumentKind, effectivePagePrimaryKind } from "../model/primary-content";
import { t } from "../i18n/translate";

export interface LayerPanelCallbacks {
  app?: App;
  getActiveTarget: () => ActiveLayerTarget;
  getThumbContext?: () => LayerThumbContext | null;
  onSelectTarget: (pageId: string, target: ActiveLayerTarget) => void;
  onAddLayer: (pageId: string) => void;
  onToggleVisible: (pageId: string, layer: InkLayer) => void;
  onToggleLocked: (pageId: string, layer: InkLayer) => void;
  onMoveLayer: (pageId: string, from: number, to: number) => void;
  onRenameLayer: (pageId: string, layer: InkLayer, nextName: string) => void;
  onDeleteLayer: (pageId: string, layer: InkLayer) => void;
}

function baseKindLabel(kind: PrimaryDocumentKind): string {
  switch (kind) {
    case "markdown":
      return t("view.layers.baseKind.markdown");
    case "latex":
      return t("view.layers.baseKind.latex");
    case "imported-pdf":
      return t("view.layers.baseKind.pdf");
    case "empty-pdf":
    default:
      return t("view.layers.baseKind.paper");
  }
}

class LayerRenameModal extends Modal {
  private value: string;
  constructor(
    app: App,
    currentName: string,
    private readonly onConfirm: (name: string) => void,
  ) {
    super(app);
    this.value = currentName;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: t("view.layers.renamePrompt") });
    const input = contentEl.createEl("input", {
      cls: "goodobsidian-layer-rename-input",
      attr: { type: "text", value: this.value },
    });
    input.value = this.value;
    const actions = contentEl.createDiv({ cls: "goodobsidian-layer-rename-actions" });
    const cancelBtn = actions.createEl("button", { text: t("common.cancel") });
    const okBtn = actions.createEl("button", { cls: "mod-cta", text: t("common.save") });
    const submit = (): void => {
      const cleaned = input.value.trim();
      if (cleaned) this.onConfirm(cleaned);
      this.close();
    };
    cancelBtn.addEventListener("click", () => this.close());
    okBtn.addEventListener("click", submit);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 20);
  }
}

export class LayerPanel {
  readonly el: HTMLElement;
  private readonly headEl: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly emptyEl: HTMLElement;
  private readonly baseEl: HTMLElement;
  private readonly addBtn: HTMLButtonElement;
  private readonly collapseBtn: HTMLButtonElement;
  private collapsed = false;

  private doc: InkDocument | null = null;
  private pageIndex = 0;

  constructor(
    host: HTMLElement,
    private readonly callbacks: LayerPanelCallbacks,
  ) {
    this.el = host.createDiv({ cls: "goodobsidian-layers-panel" });
    this.el.dataset.ignoreSwipe = "true";

    this.headEl = this.el.createDiv({ cls: "goodobsidian-layers-head" });
    const toggleWrap = this.headEl.createEl("button", {
      cls: "clickable-icon goodobsidian-layers-toggle",
      attr: { "aria-expanded": "true" },
    });
    this.collapseBtn = toggleWrap;
    setIcon(toggleWrap.createSpan({ cls: "goodobsidian-layers-chevron" }), "chevron-down");
    toggleWrap.createSpan({
      cls: "goodobsidian-layers-title",
      text: t("view.sidebar.layers"),
    });
    toggleWrap.addEventListener("click", () => this.setCollapsed(!this.collapsed));

    this.addBtn = this.headEl.createEl("button", {
      cls: "clickable-icon goodobsidian-layers-add",
      attr: { "aria-label": t("view.layers.newLayer"), title: t("view.layers.newLayer") },
    });
    setIcon(this.addBtn.createSpan({ cls: "goodobsidian-layers-add-icon" }), "plus");
    this.addBtn.createSpan({
      cls: "goodobsidian-layers-add-label",
      text: t("view.layers.newLayer"),
    });
    this.addBtn.addEventListener("click", () => {
      const page = this.currentPage();
      if (page) this.callbacks.onAddLayer(page.id);
    });

    const body = this.el.createDiv({ cls: "goodobsidian-layers-body" });
    this.listEl = body.createDiv({
      cls: "goodobsidian-layers-list",
      attr: { role: "list" },
    });
    this.emptyEl = body.createDiv({
      cls: "goodobsidian-layers-empty is-hidden",
      text: t("view.layers.noInkLayers"),
    });
    this.baseEl = body.createDiv({ cls: "goodobsidian-layers-base" });
  }

  get isCollapsed(): boolean {
    return this.collapsed;
  }

  setCollapsed(collapsed: boolean): void {
    this.collapsed = collapsed;
    this.el.toggleClass("is-collapsed", collapsed);
    this.collapseBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }

  setContext(doc: InkDocument | null, pageIndex: number): void {
    this.doc = doc;
    this.pageIndex = Math.max(0, pageIndex);
    this.render();
  }

  render(): void {
    const doc = this.doc;
    const page = this.currentPage();
    this.listEl.empty();
    this.baseEl.empty();

    if (!doc || !page) {
      this.emptyEl.removeClass("is-hidden");
      this.addBtn.disabled = true;
      return;
    }
    this.addBtn.disabled = doc.readOnly === true;

    const activeTarget = this.callbacks.getActiveTarget();
    const layers = doc.layers && doc.layers.length > 0 ? doc.layers : (page.layers ?? []);
    this.emptyEl.toggleClass("is-hidden", layers.length > 0);
    const thumbCtx = this.callbacks.getThumbContext?.() ?? null;
    const dpr = Math.max(1, (this.el.ownerDocument.defaultView ?? window).devicePixelRatio || 1);

    // Render top-to-bottom so the highest InkLayer visually sits at the top,
    // and index 0 sits right above Livello Base.
    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i];
      const active = activeTarget === layer.id;
      const row = this.listEl.createDiv({
        cls: "goodobsidian-layer-row",
        attr: { role: "listitem" },
      });
      row.toggleClass("is-active", active);
      row.toggleClass("is-hidden-layer", !layer.visible);
      row.toggleClass("is-locked-layer", layer.locked);

      const selectBtn = row.createEl("button", {
        cls: "clickable-icon goodobsidian-layer-select",
        attr: {
          "aria-pressed": active ? "true" : "false",
          title: layer.name,
        },
      });
      setIcon(selectBtn.createSpan({ cls: "goodobsidian-layer-icon" }), "layers");
      const thumbCanvas = selectBtn.createEl("canvas", {
        cls: "goodobsidian-layer-thumb is-ink",
        attr: { "aria-hidden": "true" },
      });
      renderLayerThumbnail(thumbCanvas, doc, this.pageIndex, layer.id, dpr, thumbCtx);
      selectBtn.createSpan({ cls: "goodobsidian-layer-name", text: layer.name });
      selectBtn.addEventListener("click", () => {
        this.callbacks.onSelectTarget(page.id, layer.id);
      });

      const actions = row.createDiv({ cls: "goodobsidian-layer-actions" });

      const visBtn = actions.createEl("button", {
        cls: "clickable-icon goodobsidian-layer-btn",
        attr: {
          "aria-label": layer.visible ? t("view.layers.hide") : t("view.layers.show"),
          title: layer.visible ? t("view.layers.hide") : t("view.layers.show"),
        },
      });
      setIcon(visBtn, layer.visible ? "eye" : "eye-off");
      visBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.callbacks.onToggleVisible(page.id, layer);
      });

      const lockBtn = actions.createEl("button", {
        cls: "clickable-icon goodobsidian-layer-btn",
        attr: {
          "aria-label": layer.locked ? t("view.layers.unlock") : t("view.layers.lock"),
          title: layer.locked ? t("view.layers.unlock") : t("view.layers.lock"),
        },
      });
      setIcon(lockBtn, layer.locked ? "lock" : "unlock");
      lockBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.callbacks.onToggleLocked(page.id, layer);
      });

      const moreBtn = actions.createEl("button", {
        cls: "clickable-icon goodobsidian-layer-btn",
        attr: { "aria-label": t("common.more"), title: t("common.more") },
      });
      setIcon(moreBtn, "more-horizontal");
      moreBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openLayerMenu(page, i, layer, moreBtn);
      });
    }

    // Bottom immutable Base Level row
    const kind = effectivePagePrimaryKind(page, doc) ?? effectiveDocumentKind(doc);
    const baseActive = activeTarget === "base";
    const baseRow = this.baseEl.createDiv({ cls: "goodobsidian-layer-row is-base" });
    baseRow.toggleClass("is-active", baseActive);

    const baseBtn = baseRow.createEl("button", {
      cls: "clickable-icon goodobsidian-layer-select",
      attr: { "aria-pressed": baseActive ? "true" : "false" },
    });
    setIcon(
      baseBtn.createSpan({ cls: "goodobsidian-layer-icon" }),
      kind === "latex"
        ? "sigma"
        : kind === "markdown"
          ? "file-text"
          : kind === "imported-pdf"
            ? "file-type"
            : "sticky-note",
    );
    const baseThumb = baseBtn.createEl("canvas", {
      cls: "goodobsidian-layer-thumb",
      attr: { "aria-hidden": "true" },
    });
    renderLayerThumbnail(baseThumb, doc, this.pageIndex, "base", dpr, thumbCtx);
    const baseText = baseBtn.createSpan({ cls: "goodobsidian-layer-name-group" });
    baseText.createSpan({ cls: "goodobsidian-layer-name", text: t("view.layers.baseLevel") });
    baseText.createSpan({ cls: "goodobsidian-layer-badge", text: baseKindLabel(kind) });
    baseBtn.addEventListener("click", () => {
      this.callbacks.onSelectTarget(page.id, "base");
    });

    const baseLock = baseRow.createSpan({
      cls: "goodobsidian-layer-base-lock",
      attr: { title: baseKindLabel(kind) },
    });
    setIcon(baseLock, "shield");
  }

  private openLayerMenu(page: Page, index: number, layer: InkLayer, anchor: HTMLElement): void {
    const layers =
      this.doc?.layers && this.doc.layers.length > 0 ? this.doc.layers : (page.layers ?? []);
    const menu = new Menu();
    if (index < layers.length - 1) {
      menu.addItem((item) =>
        item
          .setTitle(t("view.layers.moveUp"))
          .setIcon("arrow-up")
          .onClick(() => this.callbacks.onMoveLayer(page.id, index, index + 1)),
      );
    }
    if (index > 0) {
      menu.addItem((item) =>
        item
          .setTitle(t("view.layers.moveDown"))
          .setIcon("arrow-down")
          .onClick(() => this.callbacks.onMoveLayer(page.id, index, index - 1)),
      );
    }
    menu.addItem((item) =>
      item
        .setTitle(t("common.rename"))
        .setIcon("pencil")
        .onClick(() => {
          if (this.callbacks.app) {
            new LayerRenameModal(this.callbacks.app, layer.name, (nextName) =>
              this.callbacks.onRenameLayer(page.id, layer, nextName),
            ).open();
          }
        }),
    );
    const canDelete = layers.length > 1 || this.allowsEmptyInkLayers();
    if (canDelete) {
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle(t("view.layers.delete"))
          .setIcon("trash-2")
          .onClick(() => this.callbacks.onDeleteLayer(page.id, layer)),
      );
    }
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
  }

  private allowsEmptyInkLayers(): boolean {
    if (!this.doc) return false;
    const kind = effectiveDocumentKind(this.doc);
    return kind === "markdown" || kind === "latex" || kind === "imported-pdf" || this.doc.contentKind !== undefined;
  }

  private currentPage(): Page | null {
    return this.doc?.pages[this.pageIndex] ?? null;
  }

  destroy(): void {
    this.el.remove();
  }
}
