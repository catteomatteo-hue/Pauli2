/**
 * Safe DOM renderer for Pauli's A4 Base Level (`markdown` and `latex`
 * `FlowBlock[]`) using Obsidian's DOM builders and MathJax (`renderMath` /
 * `finishRenderMath`). Never uses `innerHTML`.
 */

import { finishRenderMath, loadMathJax, renderMath } from "obsidian";
import type { FlowBlock, FlowInlineToken } from "../model/latex-parse";
import type { PrimarySourceKind } from "../model/document";
import { t } from "../i18n/translate";

let mathJaxReady = false;
let mathJaxLoading: Promise<void> | null = null;

function ensureMathJax(onReady?: () => void): void {
  if (mathJaxReady) return;
  if (!mathJaxLoading) {
    mathJaxLoading = loadMathJax()
      .then(() => {
        mathJaxReady = true;
      })
      .catch(() => {
        // Headless/test environments without MathJax fall back to plain TeX spans.
      });
  }
  if (onReady) {
    void mathJaxLoading.then(() => onReady());
  }
}

function appendMathNode(parent: HTMLElement, latex: string, display: boolean): boolean {
  try {
    const rendered = renderMath(latex, display);
    if (rendered) {
      const wrap = parent.createSpan({
        cls: display ? "goodobsidian-primary-math-display" : "goodobsidian-primary-math-inline",
      });
      wrap.appendChild(rendered);
      return true;
    }
  } catch {
    // Fallback if MathJax isn't initialized yet.
  }
  parent.createSpan({
    cls: display
      ? "goodobsidian-primary-math-display is-fallback"
      : "goodobsidian-primary-math-inline is-fallback",
    text: display ? `$$${latex}$$` : `$${latex}$`,
  });
  return false;
}

/** Render inline tokens (`text`, `bold`, `italic`, `underline`, `code`, `math`, `link`, `break`). */
export function renderInlineTokens(
  parent: HTMLElement,
  tokens: readonly FlowInlineToken[] = [],
): boolean {
  let usedMath = false;
  for (const tok of tokens) {
    switch (tok.kind) {
      case "bold": {
        const strong = parent.createEl("strong");
        if (renderInlineTokens(strong, tok.children)) usedMath = true;
        break;
      }
      case "italic": {
        const em = parent.createEl("em");
        if (renderInlineTokens(em, tok.children)) usedMath = true;
        break;
      }
      case "underline": {
        const u = parent.createEl("u");
        if (renderInlineTokens(u, tok.children)) usedMath = true;
        break;
      }
      case "color": {
        const span = parent.createSpan({ cls: "goodobsidian-primary-color" });
        span.setCssStyles({ color: tok.color });
        if (renderInlineTokens(span, tok.children)) usedMath = true;
        break;
      }
      case "code":
        parent.createEl("code", { cls: "goodobsidian-primary-inline-code", text: tok.text });
        break;
      case "math":
        if (appendMathNode(parent, tok.latex, false)) usedMath = true;
        break;
      case "link":
        parent.createSpan({ cls: "goodobsidian-primary-link", text: tok.text });
        break;
      case "break":
        parent.createEl("br");
        break;
      case "text":
      default:
        parent.appendText(tok.text);
        break;
    }
  }
  return usedMath;
}

/** Render one paginated slice of `FlowBlock[]` inside `host`. */
export function renderFlowBlocks(
  host: HTMLElement,
  blocks: readonly FlowBlock[],
  options: {
    kind: PrimarySourceKind;
    isFirstPage: boolean;
    baseColor?: string;
    onMathReady?: () => void;
  },
): void {
  host.empty();
  host.setCssStyles({ color: options.baseColor ?? "" });
  if (blocks.length === 0) {
    if (options.isFirstPage) {
      host.createDiv({
        cls: "goodobsidian-primary-placeholder",
        text:
          options.kind === "latex"
            ? t("view.primary.placeholderLatex")
            : t("view.primary.placeholderMarkdown"),
      });
    }
    return;
  }

  let hasMath = false;
  let mathFailed = false;

  for (const block of blocks) {
    switch (block.kind) {
      case "rule":
        host.createEl("hr", { cls: "goodobsidian-primary-rule" });
        break;
      case "title": {
        const header = host.createDiv({ cls: "goodobsidian-primary-titleblock" });
        const h1 = header.createEl("h1", { cls: "goodobsidian-primary-title" });
        if (renderInlineTokens(h1, block.tokens ?? [])) hasMath = true;
        if (block.meta && block.meta.length > 0) {
          for (const line of block.meta) {
            header.createDiv({ cls: "goodobsidian-primary-meta", text: line });
          }
        }
        break;
      }
      case "heading": {
        const tag =
          block.level <= 1 ? "h1" : block.level === 2 ? "h2" : block.level === 3 ? "h3" : "h4";
        const heading = host.createEl(tag, { cls: `goodobsidian-primary-h${Math.min(4, block.level)}` });
        if (renderInlineTokens(heading, block.tokens ?? [])) hasMath = true;
        break;
      }
      case "math": {
        const box = host.createDiv({ cls: "goodobsidian-primary-mathblock" });
        if (appendMathNode(box, block.latex ?? block.raw, true)) hasMath = true;
        else mathFailed = true;
        break;
      }
      case "code": {
        const pre = host.createEl("pre", { cls: "goodobsidian-primary-code" });
        pre.createEl("code", { text: block.codeText ?? block.raw });
        break;
      }
      case "quote": {
        const quote = host.createEl("blockquote", { cls: "goodobsidian-primary-quote" });
        if (renderInlineTokens(quote, block.tokens ?? [])) hasMath = true;
        break;
      }
      case "list": {
        const list = host.createEl(block.ordered ? "ol" : "ul", {
          cls: `goodobsidian-primary-list ${block.ordered ? "is-ordered" : "is-unordered"}`,
        });
        const startNum = block.startNumber ?? 1;
        const items = block.items ?? [];
        for (let idx = 0; idx < items.length; idx++) {
          const li = list.createEl("li", { cls: "goodobsidian-primary-li" });
          li.createSpan({
            cls: "goodobsidian-primary-li-marker",
            attr: { "aria-hidden": "true" },
            text: block.ordered ? `${startNum + idx}.` : "•",
          });
          const itemBody = li.createSpan({ cls: "goodobsidian-primary-li-content" });
          if (renderInlineTokens(itemBody, items[idx])) hasMath = true;
        }
        break;
      }
      case "paragraph":
      default: {
        const p = host.createEl("p", { cls: "goodobsidian-primary-p" });
        if (renderInlineTokens(p, block.tokens ?? [])) hasMath = true;
        break;
      }
    }
  }

  if (hasMath) {
    try {
      void finishRenderMath();
    } catch {
      // Ignore if MathJax finalizer isn't available yet.
    }
  }
  if ((hasMath || mathFailed) && !mathJaxReady) {
    ensureMathJax(options.onMathReady);
  }
}
