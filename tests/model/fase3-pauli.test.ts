import { describe, expect, it } from "vitest";
import { isCoverRuling } from "../../src/model/document";
import { applyColorToFlowSource, sanitizeFlowColor } from "../../src/model/flow-color";
import { SetPrimaryTypographyAndReflow, resolveFlowTypography } from "../../src/model/flow-pagination";
import { History } from "../../src/model/history";
import { makeLayer } from "../../src/model/layers";
import { parseLatexBlocks, parseMarkdownBlocks } from "../../src/model/latex-parse";
import { notebookTree } from "../../src/model/notebook-tree";
import {
  PAULI_MANIFEST_NAME,
  deserializePauliBundle,
  isInsidePauliFolder,
  isPauliFolderPath,
  serializePauliBundle,
} from "../../src/model/pauli-folder";
import {
  buildPrimaryFlowDocument,
  flowStartIndexOf,
  primaryPaperGeometry,
} from "../../src/model/primary-content";

describe("Word-style inline color syntax & AST parsing", () => {
  it("sanitizes hex and named colors and wraps selection or caret cleanly", () => {
    expect(sanitizeFlowColor("#abc")).toBe("#aabbcc");
    expect(sanitizeFlowColor("#1D4ED8")).toBe("#1d4ed8");
    expect(sanitizeFlowColor("crimson")).toBe("#b91c1c");
    expect(sanitizeFlowColor("javascript:alert(1)")).toBeNull();

    const md = applyColorToFlowSource("markdown", "Hello Pauli world", 6, 11, "#dc2626");
    expect(md?.nextSource).toBe('Hello <span style="color:#dc2626">Pauli</span> world');
    expect(md?.nextSource.slice(md.nextStart, md.nextEnd)).toBe("Pauli");

    const texCaret = applyColorToFlowSource("latex", "Energy $E$", 7, 7, "#047857");
    expect(texCaret?.nextSource).toBe("Energy \\textcolor{#047857}{}$E$");
    expect(texCaret?.nextStart).toBe(texCaret?.nextEnd);

    const mdBlocks = parseMarkdownBlocks(md!.nextSource);
    expect(mdBlocks[0].tokens?.some((tok) => tok.kind === "color" && tok.color === "#dc2626")).toBe(
      true,
    );

    const texBlocks = parseLatexBlocks("Consider \\textcolor{#1d4ed8}{Pauli} spinors.");
    expect(
      texBlocks[0].tokens?.some(
        (tok) =>
          tok.kind === "color" &&
          tok.color === "#1d4ed8" &&
          tok.children.some((child) => child.kind === "text" && child.text === "Pauli"),
      ),
    ).toBe(true);
  });

  it("parses Markdown headings, unordered/ordered lists with startNumber, and inline bold math", () => {
    const md = [
      "# 1. Obiettivo e Geometria del Sistema di $N$ Particelle",
      "",
      "## Slide 1–2: Dal punto materiale singolo",
      "Questo modello descrive:",
      "- costellazioni satellitari;",
      "- corpi rigidi.",
      "",
      "3. **Punto $c$ (Centro di Massa):** media pesata.",
      "4. **Punto $q$:** polo arbitrario.",
    ].join("\n");
    const blocks = parseMarkdownBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "heading", "paragraph", "list", "list"]);
    expect(blocks[3].ordered).toBe(false);
    expect(blocks[3].items).toHaveLength(2);
    expect(blocks[4].ordered).toBe(true);
    expect(blocks[4].startNumber).toBe(3);
    expect(blocks[4].items?.[0][0].kind).toBe("bold");
  });
});

describe("Cover Page on Markdown/LaTeX notebooks & selectable paper sizes", () => {
  it("creates Markdown and LaTeX notebooks with Cover Page at index 0 and A4 Base Level at index 1+", () => {
    const longMd = Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1}: ` + "Spin ".repeat(20)).join("\n\n");
    const doc = buildPrimaryFlowDocument("markdown", longMd, {
      withCover: true,
      title: "Meccanica Quantistica",
      cover: "cover-gradient",
      coverColor: "navy",
      pageSize: "a4",
      landscape: false,
    });

    expect(isCoverRuling(doc.pages[0].backdrop.kind)).toBe(true);
    expect(flowStartIndexOf(doc)).toBe(1);
    expect(doc.pages.length).toBeGreaterThanOrEqual(2);
    expect(doc.pages[1].backdrop.kind).toBe("blank");
    expect(doc.pages[1].geometry).toEqual(primaryPaperGeometry({ pageSize: "a4", landscape: false }));

    const history = new History();
    const a5Landscape = {
      ...resolveFlowTypography(doc.primarySource?.typography),
      pageSize: "a5",
      landscape: true,
    };
    history.push(doc, new SetPrimaryTypographyAndReflow(a5Landscape, "markdown"));
    expect(isCoverRuling(doc.pages[0].backdrop.kind)).toBe(true);
    expect(doc.pages[1].geometry).toEqual(primaryPaperGeometry({ pageSize: "a5", landscape: true }));

    history.undo(doc);
    expect(doc.pages[1].geometry).toEqual(primaryPaperGeometry({ pageSize: "a4", landscape: false }));
  });
});

describe("Structured .pauli/ folder bundles & library tree hiding", () => {
  it("round-trips Base Level Markdown/LaTeX and separate InkLayer JSON files losslessly", () => {
    const doc = buildPrimaryFlowDocument("latex", "\\section{Pauli}\n\\textcolor{#dc2626}{Spin}", {
      withCover: true,
      title: "Spinori",
      cover: "cover-gradient",
    });
    const basePage = doc.pages[1];
    basePage.layers = [
      makeLayer({ id: "ly1", name: "Appunti" }),
      makeLayer({ id: "ly2", name: "Calcoli", visible: false, locked: true }),
    ];
    basePage.strokes.push({
      id: "s1",
      layerId: "ly1",
      color: "#1a1a1a",
      size: 3,
      tool: "pen",
      pts: [20, 30, 0.5, 140, 90, 0.5],
    });
    basePage.textBoxes.push({
      id: "t1",
      layerId: "ly2",
      x: 50,
      y: 120,
      w: 180,
      text: "Verifica segno",
      color: "#dc2626",
      fontSize: 18,
    });

    const bundle = serializePauliBundle(doc, "# Note body", "Spinori");
    expect(bundle.baselineFile).toBe("baseline.tex");
    expect(bundle.baselineContent).toContain("\\section{Pauli}");
    expect(bundle.layerFiles.length).toBeGreaterThanOrEqual(2);

    const layerMap = new Map(bundle.layerFiles.map((f) => [f.relPath, f.content]));
    const restored = deserializePauliBundle(
      bundle.manifestJson,
      bundle.baselineContent,
      layerMap,
      "Spinori.pauli",
    );
    expect(restored).not.toBeNull();
    expect(restored!.doc.pages).toHaveLength(doc.pages.length);
    expect(restored!.doc.primarySource?.kind).toBe("latex");
    expect(restored!.doc.primarySource?.source).toContain("\\textcolor{#dc2626}{Spin}");
    expect(restored!.doc.pages[1].strokes).toHaveLength(1);
    expect(restored!.doc.pages[1].strokes[0].layerId).toBe("ly1");
    expect(restored!.doc.pages[1].textBoxes).toHaveLength(1);
    expect(restored!.doc.pages[1].textBoxes[0].layerId).toBe("ly2");
    expect(restored!.noteBody).toBe("# Note body");
  });

  it("identifies .pauli folder roots vs internal subfiles and exposes single cards in notebookTree", () => {
    expect(isPauliFolderPath("Fisica/Spinori.pauli")).toBe(true);
    expect(isInsidePauliFolder("Fisica/Spinori.pauli")).toBe(false);
    expect(isInsidePauliFolder(`Fisica/Spinori.pauli/${PAULI_MANIFEST_NAME}`)).toBe(true);
    expect(isInsidePauliFolder("Fisica/Spinori.pauli/layers/layer-1.json")).toBe(true);
    expect(isInsidePauliFolder("Fisica/Appunti.notebook.md")).toBe(false);

    const tree = notebookTree(["Fisica/Spinori.pauli", "Fisica/Esercizi.notebook.md"]);
    expect(tree.count).toBe(2);
    expect(tree.folders[0].notebooks.map((n) => n.title)).toEqual(["Esercizi", "Spinori"]);
  });
});
