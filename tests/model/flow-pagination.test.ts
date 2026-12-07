import { describe, expect, it } from "vitest";
import {
  type Stroke,
  type TextBoxElement,
  emptyDocument,
} from "../../src/model/document";
import { History } from "../../src/model/history";
import { parseLatexBlocks, parseMarkdownBlocks } from "../../src/model/latex-parse";
import {
  SetPrimaryTypographyAndReflow,
  SyncPrimaryFlowPages,
  UpdatePrimarySourceAndReflow,
  isPageAnnotationEmpty,
  paginateFlow,
  resolveFlowTypography,
} from "../../src/model/flow-pagination";
import { makeLayer } from "../../src/model/layers";
import { attachBlockAnchor, createPrimarySource } from "../../src/model/primary-content";

function sampleStroke(id: string, extra: Partial<Stroke> = {}): Stroke {
  return {
    id,
    color: "#1a1a1a",
    size: 3,
    tool: "pen",
    pts: [30, 50, 0.5, 110, 50, 0.5],
    ...extra,
  };
}

function sampleTextBox(id: string, extra: Partial<TextBoxElement> = {}): TextBoxElement {
  return {
    id,
    x: 40,
    y: 80,
    w: 220,
    text: "Margin note",
    color: "#1a1a1a",
    fontSize: 18,
    ...extra,
  };
}

describe("Markdown & LaTeX AST parsing + A4 pagination", () => {
  it("parses Markdown headings, lists, quotes, code fences, math blocks, and inline formatting", () => {
    const md = [
      "# Pauli Title",
      "",
      "Intro with **bold**, *italic*, `code`, $E=mc^2$, and [link](https://example.com).",
      "",
      "> Quoted theorem",
      "",
      "- First item",
      "- Second item",
      "",
      "```ts",
      "const spin = 0.5;",
      "```",
      "",
      "$$\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}$$",
      "",
      "---",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual([
      "heading",
      "paragraph",
      "quote",
      "list",
      "code",
      "math",
      "rule",
    ]);
    expect(blocks[0].level).toBe(1);
    expect(blocks[1].tokens?.some((tok) => tok.kind === "bold")).toBe(true);
    expect(blocks[1].tokens?.some((tok) => tok.kind === "math" && tok.latex === "E=mc^2")).toBe(true);
    expect(blocks[3].ordered).toBe(false);
    expect(blocks[3].items).toHaveLength(2);
    expect(blocks[4].codeText).toBe("const spin = 0.5;");
    expect(blocks[5].latex).toContain("\\sqrt{\\pi}");
  });

  it("parses LaTeX document metadata, sections, math environments, and lists", () => {
    const tex = [
      "\\documentclass{article}",
      "\\title{Quantum Spinors}",
      "\\author{W. Pauli}",
      "\\date{1927}",
      "\\begin{document}",
      "\\maketitle",
      "\\section{Introduction}",
      "Consider \\textbf{Pauli} matrices $\\sigma_x$ and \\emph{spin} states.",
      "\\begin{equation}",
      "\\sigma_x \\sigma_y = i \\sigma_z",
      "\\end{equation}",
      "\\begin{enumerate}",
      "\\item Hermitian",
      "\\item Unitary",
      "\\end{enumerate}",
      "\\end{document}",
    ].join("\n");

    const blocks = parseLatexBlocks(tex);
    expect(blocks.map((b) => b.kind)).toEqual([
      "title",
      "heading",
      "paragraph",
      "math",
      "list",
    ]);
    expect(blocks[0].meta).toEqual(["W. Pauli", "1927"]);
    expect(blocks[1].level).toBe(2);
    expect(blocks[2].tokens?.some((tok) => tok.kind === "bold")).toBe(true);
    expect(blocks[2].tokens?.some((tok) => tok.kind === "math" && tok.latex === "\\sigma_x")).toBe(
      true,
    );
    expect(blocks[3].latex).toBe("\\sigma_x \\sigma_y = i \\sigma_z");
    expect(blocks[4].ordered).toBe(true);
    expect(blocks[4].items).toHaveLength(2);
  });

  it("paginates overflowing content onto multiple A4 pages and respects typography/margins", () => {
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) => `Paragraph ${idx + 1}: ` + "Pauli matrix spinor wave equation ".repeat(8),
    ).join("\n\n");

    const compact = paginateFlow("markdown", longParagraphs, {
      fontSize: 16,
      lineHeight: 1.4,
      margins: { top: 48, bottom: 48, left: 48, right: 48 },
    });
    const large = paginateFlow("markdown", longParagraphs, {
      fontSize: 30,
      lineHeight: 1.9,
      margins: { top: 180, bottom: 180, left: 160, right: 160 },
    });

    expect(compact.pages.length).toBeGreaterThan(1);
    expect(large.pages.length).toBeGreaterThan(compact.pages.length);
    for (let i = 0; i < large.pages.length; i++) {
      expect(large.pages[i].pageIndex).toBe(i);
      expect(large.pages[i].slice.startBlock).toBeDefined();
      expect(large.pages[i].slice.endBlock).toBeDefined();
    }
  });
});

describe("Non-destructive A4 reflow & History undo/redo", () => {
  it("grows, shrinks safely preserving Ink Layers on annotated pages, and undoes identically", () => {
    const doc = emptyDocument();
    doc.contentKind = "markdown";
    doc.primarySource = createPrimarySource("markdown", "# Page 1\n\nShort note.");
    doc.pages[0].layers = [makeLayer({ id: "ly1", name: "Livello 1" })];
    doc.pages[0].strokes.push(sampleStroke("s1", { layerId: "ly1" }));
    new SyncPrimaryFlowPages().apply(doc);

    const p1Id = doc.pages[0].id;
    const baseline = JSON.stringify(doc);
    const history = new History();

    // Expand source to span multiple A4 pages
    const multiPageSource = Array.from(
      { length: 34 },
      (_, i) => `## Section ${i + 1}\n\n` + "Analytical mechanics and spinors. ".repeat(12),
    ).join("\n\n");

    history.push(doc, new UpdatePrimarySourceAndReflow(multiPageSource, "markdown"));
    expect(doc.pages.length).toBeGreaterThan(2);
    expect(doc.pages[0].id).toBe(p1Id);
    expect(doc.pages[0].strokes).toHaveLength(1);
    expect(doc.pages[0].layers?.[0].id).toBe("ly1");

    // Add an annotation + block anchor on page 2
    const p2 = doc.pages[1];
    p2.layers = [makeLayer({ id: "ly2", name: "Notes" })];
    p2.textBoxes.push(
      sampleTextBox("tb2", {
        layerId: "ly2",
        anchor: attachBlockAnchor("b999_orphan", 5, 10, { x: 120, y: 240 }),
      }),
    );
    expect(isPageAnnotationEmpty(p2)).toBe(false);

    // Adjust typography & margins (creates undoable reflow step)
    history.push(
      doc,
      new SetPrimaryTypographyAndReflow(
        {
          ...resolveFlowTypography(doc.primarySource?.typography),
          fontSize: 28,
          margins: { top: 140, bottom: 140, left: 120, right: 120 },
        },
        "markdown",
      ),
    );
    const countAfterZoomFont = doc.pages.length;

    // Shrink source back to 1 page: empty trailing pages trim, annotated p2 MUST survive
    history.push(doc, new UpdatePrimarySourceAndReflow("# Back to one block", "markdown"));
    expect(doc.pages.length).toBeLessThan(countAfterZoomFont);
    expect(doc.pages.some((p) => p.id === p2.id)).toBe(true);
    const survivingTb = doc.pages.find((p) => p.id === p2.id)?.textBoxes[0];
    expect(survivingTb?.anchor).toEqual({
      mode: "page",
      pageFallback: { x: 120, y: 240 },
    });

    // Undo all reflow commands back to exact baseline
    p2.textBoxes.length = 0;
    p2.layers = undefined;
    // Restore original multi-page baseline check using clean history sequence:
    while (history.canUndo()) history.undo(doc);
    expect(JSON.stringify(doc)).toBe(baseline);

    while (history.canRedo()) history.redo(doc);
    expect(doc.primarySource?.source).toBe("# Back to one block");
  });
});
