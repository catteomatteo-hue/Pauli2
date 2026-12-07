/**
 * Formatting & A4 pagination bar shown when the Base Level (`Markdown` or
 * `LaTeX`) is selected as the active target.
 *
 * Exposes font family, font size, line height, A4 margins (top/bottom/left/right),
 * and an Edit / Preview toggle. Every typography change flows through
 * `SetPrimaryTypographyAndReflow` via `History` for exact undo/redo.
 */

import { setIcon } from "obsidian";
import type { FlowMargins, FlowTypography, PrimarySourceKind } from "../model/document";
import { DEFAULT_FLOW_TEXT_COLORS, sanitizeFlowColor } from "../model/flow-color";
import { resolveFlowTypography } from "../model/flow-pagination";
import { t } from "../i18n/translate";

export interface PrimaryFormatBarCallbacks {
  onTypographyChange: (typography: FlowTypography, kind: PrimarySourceKind) => void;
  onApplyTextColor?: (color: string) => void;
  onToggleEdit: () => void;
}

const FONT_CHOICES: ReadonlyArray<{ value: string; label: string }> = [
  { value: "sans", label: "Sans" },
  { value: "serif", label: "Serif" },
  { value: "mono", label: "Mono" },
  { value: "Georgia", label: "Georgia" },
  { value: "Palatino", label: "Palatino" },
];

const PAGE_SIZE_CHOICES: ReadonlyArray<{ value: string; label: string }> = [
  { value: "a4", label: "A4" },
  { value: "a5", label: "A5" },
  { value: "a3", label: "A3" },
  { value: "letter", label: "Letter" },
  { value: "legal-size", label: "Legal" },
];

const LINE_HEIGHT_CHOICES: readonly number[] = [1.2, 1.4, 1.6, 1.8, 2.0];

export class PrimaryFormatBar {
  readonly el: HTMLElement;
  private readonly kindBadge: HTMLElement;
  private readonly sizeSelect: HTMLSelectElement;
  private readonly orientBtn: HTMLButtonElement;
  private readonly fontSelect: HTMLSelectElement;
  private readonly sizeInput: HTMLInputElement;
  private readonly lineSelect: HTMLSelectElement;
  private readonly colorButtons = new Map<string, HTMLButtonElement>();
  private readonly customColorInput: HTMLInputElement;
  private readonly marginInputs: Record<keyof FlowMargins, HTMLInputElement>;
  private readonly editBtn: HTMLButtonElement;
  private readonly editLabel: HTMLElement;

  private kind: PrimarySourceKind = "markdown";
  private current = resolveFlowTypography();
  private activeColor = DEFAULT_FLOW_TEXT_COLORS[0];
  private editing = false;

  constructor(
    host: HTMLElement,
    private readonly callbacks: PrimaryFormatBarCallbacks,
  ) {
    this.el = host.createDiv({ cls: "goodobsidian-primary-formatbar is-hidden" });
    this.el.dataset.ignoreSwipe = "true";
    this.el.setAttribute("role", "toolbar");
    this.el.setAttribute("aria-label", t("view.primary.margins"));

    // Keep pointer touches inside the bar from triggering canvas gestures or Obsidian swipes.
    this.el.addEventListener("pointerdown", (e) => e.stopPropagation());

    this.kindBadge = this.el.createSpan({ cls: "goodobsidian-primary-format-kind" });

    // Page size + orientation
    const paperGroup = this.el.createDiv({ cls: "goodobsidian-primary-format-group" });
    paperGroup.createSpan({
      cls: "goodobsidian-primary-format-lbl",
      text: t("view.primary.pageSize"),
    });
    this.sizeSelect = paperGroup.createEl("select", { cls: "goodobsidian-primary-format-select" });
    for (const opt of PAGE_SIZE_CHOICES) {
      this.sizeSelect.createEl("option", { value: opt.value, text: opt.label });
    }
    this.sizeSelect.addEventListener("change", () => {
      this.emit({ pageSize: this.sizeSelect.value });
    });
    this.orientBtn = paperGroup.createEl("button", {
      cls: "clickable-icon goodobsidian-primary-format-step",
      attr: { "aria-label": t("view.primary.orientation"), title: t("view.primary.orientation") },
    });
    setIcon(this.orientBtn, "rectangle-vertical");
    this.orientBtn.addEventListener("click", () => {
      this.emit({ landscape: !(this.current.landscape === true) });
    });

    // Font family
    const fontGroup = this.el.createDiv({ cls: "goodobsidian-primary-format-group" });
    fontGroup.createSpan({ cls: "goodobsidian-primary-format-lbl", text: t("view.primary.font") });
    this.fontSelect = fontGroup.createEl("select", { cls: "goodobsidian-primary-format-select" });
    for (const opt of FONT_CHOICES) {
      this.fontSelect.createEl("option", { value: opt.value, text: opt.label });
    }
    this.fontSelect.addEventListener("change", () => {
      this.emit({ fontFamily: this.fontSelect.value });
    });

    // Font size (- / input / +)
    const sizeGroup = this.el.createDiv({ cls: "goodobsidian-primary-format-group" });
    sizeGroup.createSpan({
      cls: "goodobsidian-primary-format-lbl",
      text: t("view.primary.fontSize"),
    });
    const sizeDown = sizeGroup.createEl("button", {
      cls: "clickable-icon goodobsidian-primary-format-step",
      text: "−",
      attr: { "aria-label": `${t("view.primary.fontSize")} −` },
    });
    this.sizeInput = sizeGroup.createEl("input", {
      cls: "goodobsidian-primary-format-num",
      attr: { type: "number", min: "10", max: "44", step: "1" },
    });
    const sizeUp = sizeGroup.createEl("button", {
      cls: "clickable-icon goodobsidian-primary-format-step",
      text: "+",
      attr: { "aria-label": `${t("view.primary.fontSize")} +` },
    });
    sizeDown.addEventListener("click", () => {
      this.emit({ fontSize: Math.max(10, Math.round(this.current.fontSize) - 2) });
    });
    sizeUp.addEventListener("click", () => {
      this.emit({ fontSize: Math.min(44, Math.round(this.current.fontSize) + 2) });
    });
    this.sizeInput.addEventListener("change", () => {
      const v = Number(this.sizeInput.value);
      if (Number.isFinite(v) && v >= 8 && v <= 48) this.emit({ fontSize: v });
      else this.sizeInput.value = String(this.current.fontSize);
    });

    // Word-style text color swatches + custom color input
    const colorGroup = this.el.createDiv({ cls: "goodobsidian-primary-format-group" });
    colorGroup.createSpan({
      cls: "goodobsidian-primary-format-lbl",
      text: t("view.primary.textColor"),
    });
    for (const hex of DEFAULT_FLOW_TEXT_COLORS) {
      const btn = colorGroup.createEl("button", {
        cls: "clickable-icon goodobsidian-primary-color-swatch",
        attr: { "aria-label": `${t("view.primary.textColor")} ${hex}`, title: hex },
      });
      btn.setCssStyles({ backgroundColor: hex });
      // Keep textarea focus & selection alive while picking a swatch.
      btn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => {
        this.applyColorSelection(hex);
      });
      this.colorButtons.set(hex, btn);
    }
    this.customColorInput = colorGroup.createEl("input", {
      cls: "goodobsidian-primary-color-picker",
      attr: {
        type: "color",
        value: this.activeColor,
        "aria-label": t("view.primary.textColor"),
        title: t("view.primary.textColor"),
      },
    });
    this.customColorInput.addEventListener("change", () => {
      const sanitized = sanitizeFlowColor(this.customColorInput.value);
      if (sanitized) this.applyColorSelection(sanitized);
    });

    // Line height
    const lineGroup = this.el.createDiv({ cls: "goodobsidian-primary-format-group" });
    lineGroup.createSpan({
      cls: "goodobsidian-primary-format-lbl",
      text: t("view.primary.lineHeight"),
    });
    this.lineSelect = lineGroup.createEl("select", { cls: "goodobsidian-primary-format-select" });
    for (const lh of LINE_HEIGHT_CHOICES) {
      this.lineSelect.createEl("option", { value: String(lh), text: lh.toFixed(1) });
    }
    this.lineSelect.addEventListener("change", () => {
      const v = Number(this.lineSelect.value);
      if (Number.isFinite(v)) this.emit({ lineHeight: v });
    });

    // Margins (top, bottom, left, right)
    const marginsGroup = this.el.createDiv({ cls: "goodobsidian-primary-format-group is-margins" });
    marginsGroup.createSpan({
      cls: "goodobsidian-primary-format-lbl",
      text: t("view.primary.margins"),
    });
    const makeMargin = (key: keyof FlowMargins, label: string): HTMLInputElement => {
      const wrap = marginsGroup.createSpan({ cls: "goodobsidian-primary-margin-field" });
      wrap.createSpan({ cls: "goodobsidian-primary-margin-tag", text: label.slice(0, 1).toUpperCase() });
      const input = wrap.createEl("input", {
        cls: "goodobsidian-primary-format-num is-margin",
        attr: { type: "number", min: "16", max: "280", step: "8", "aria-label": label, title: label },
      });
      input.addEventListener("change", () => {
        const val = Number(input.value);
        if (Number.isFinite(val)) {
          this.emit({ margins: { ...this.current.margins, [key]: Math.max(0, Math.min(320, val)) } });
        } else {
          input.value = String(this.current.margins[key]);
        }
      });
      return input;
    };
    this.marginInputs = {
      top: makeMargin("top", t("view.primary.marginTop")),
      bottom: makeMargin("bottom", t("view.primary.marginBottom")),
      left: makeMargin("left", t("view.primary.marginLeft")),
      right: makeMargin("right", t("view.primary.marginRight")),
    };

    // Edit / Preview button
    this.editBtn = this.el.createEl("button", {
      cls: "clickable-icon goodobsidian-primary-format-edit",
    });
    setIcon(this.editBtn.createSpan({ cls: "goodobsidian-primary-format-edit-icon" }), "pencil");
    this.editLabel = this.editBtn.createSpan({ text: t("view.primary.editMode") });
    this.editBtn.addEventListener("click", () => this.callbacks.onToggleEdit());
  }

  private applyColorSelection(color: string): void {
    this.activeColor = color;
    this.syncColorButtons();
    this.customColorInput.value = color;
    this.callbacks.onApplyTextColor?.(color);
  }

  private syncColorButtons(): void {
    this.colorButtons.forEach((btn, hex) => {
      btn.toggleClass("is-active", hex === this.activeColor);
    });
  }

  sync(options: {
    visible: boolean;
    kind: PrimarySourceKind | null;
    typography?: FlowTypography;
    editing: boolean;
  }): void {
    this.el.toggleClass("is-hidden", !options.visible || !options.kind);
    if (!options.kind) return;
    this.kind = options.kind;
    this.editing = options.editing;
    this.current = resolveFlowTypography(options.typography);

    this.kindBadge.setText(
      options.kind === "latex"
        ? t("view.layers.baseKind.latex")
        : t("view.layers.baseKind.markdown"),
    );
    const rawSize = (this.current.pageSize ?? "a4").toLowerCase();
    const mappedSize = rawSize === "standard" ? "a4" : rawSize;
    this.sizeSelect.value = PAGE_SIZE_CHOICES.some((c) => c.value === mappedSize)
      ? mappedSize
      : "a4";
    const isLandscape = this.current.landscape === true;
    setIcon(this.orientBtn, isLandscape ? "rectangle-horizontal" : "rectangle-vertical");
    this.orientBtn.toggleClass("is-active", isLandscape);
    this.orientBtn.setAttribute(
      "title",
      isLandscape ? t("view.primary.landscape") : t("view.primary.portrait"),
    );

    this.fontSelect.value = FONT_CHOICES.some((c) => c.value === this.current.fontFamily)
      ? this.current.fontFamily
      : "sans";
    this.sizeInput.value = String(Math.round(this.current.fontSize));
    const lhStr = String(this.current.lineHeight);
    if (Array.from(this.lineSelect.options).some((o) => o.value === lhStr)) {
      this.lineSelect.value = lhStr;
    }
    if (this.current.textColor) {
      this.activeColor = this.current.textColor;
      this.customColorInput.value = this.activeColor;
    }
    this.syncColorButtons();
    this.marginInputs.top.value = String(Math.round(this.current.margins.top));
    this.marginInputs.bottom.value = String(Math.round(this.current.margins.bottom));
    this.marginInputs.left.value = String(Math.round(this.current.margins.left));
    this.marginInputs.right.value = String(Math.round(this.current.margins.right));

    this.editBtn.toggleClass("is-active", this.editing);
    this.editLabel.setText(
      this.editing ? t("view.primary.previewMode") : t("view.primary.editMode"),
    );
  }

  private emit(patch: Partial<FlowTypography>): void {
    const next: FlowTypography = {
      fontFamily: patch.fontFamily ?? this.current.fontFamily,
      fontSize: patch.fontSize ?? this.current.fontSize,
      lineHeight: patch.lineHeight ?? this.current.lineHeight,
      margins: patch.margins ? { ...patch.margins } : { ...this.current.margins },
      pageSize: patch.pageSize ?? this.current.pageSize ?? "a4",
      ...(patch.landscape ?? this.current.landscape ? { landscape: true as const } : {}),
      ...(patch.textColor ?? this.current.textColor
        ? { textColor: patch.textColor ?? this.current.textColor }
        : {}),
    };
    this.current = resolveFlowTypography(next);
    this.callbacks.onTypographyChange(next, this.kind);
  }

  destroy(): void {
    this.el.remove();
  }
}
