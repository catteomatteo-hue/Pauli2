import { describe, expect, it } from "vitest";
import { pdfFrameOf } from "../../src/model/document";
import { UpdatePrimarySourceAndReflow } from "../../src/model/flow-pagination";
import { History } from "../../src/model/history";
import { SetPageMargin } from "../../src/model/page-margin";
import { buildPrimaryFlowDocument, primaryPaperGeometry } from "../../src/model/primary-content";

describe("Fase 4A: Extended margin containment and flow preservation", () => {
  it("preserves extended page margins and main A4 frame during Markdown reflow and undo", () => {
    const doc = buildPrimaryFlowDocument("markdown", "# Titolo\n\nTesto iniziale.", {
      pageSize: "a4",
    });
    const baseGeom = primaryPaperGeometry({ pageSize: "a4" });
    const page = doc.pages[0];
    const history = new History();

    history.push(
      doc,
      new SetPageMargin([
        {
          page,
          margin: { left: 0, right: 320 },
          paper: "plain",
        },
      ]),
    );

    expect(page.geometry.width).toBe(baseGeom.width + 320);
    expect(pdfFrameOf(page.backdrop, page.geometry)).toEqual({
      x: 0,
      y: 0,
      width: baseGeom.width,
      height: baseGeom.height,
    });

    history.push(
      doc,
      new UpdatePrimarySourceAndReflow("# Titolo\n\nTesto aggiornato con altro contenuto.", "markdown"),
    );

    expect(page.geometry.width).toBe(baseGeom.width + 320);
    expect(pdfFrameOf(page.backdrop, page.geometry)).toEqual({
      x: 0,
      y: 0,
      width: baseGeom.width,
      height: baseGeom.height,
    });
    expect(doc.view.width).toBe(baseGeom.width + 320);

    history.undo(doc);
    expect(doc.primarySource?.source).toBe("# Titolo\n\nTesto iniziale.");
    expect(page.geometry.width).toBe(baseGeom.width + 320);
  });
});

import { parseMarkdown } from "../../src/model/markdown-text";
import { hasTextBoxMarkdownSyntax } from "../../src/model/markdown-detect";
import { paintTextBox } from "../../src/canvas/renderer";
import { DrawLog, LoggedPath2D } from "../canvas/draw-log";
import {
  TEXTBOX_FINGER_DRAG_SLOP_PX,
  findTopmostTouchTextBox,
  isFingerDragOverThreshold,
  isTextBoxInteractiveTarget,
} from "../../src/view/textbox-touch-drag";

describe("Fase 4B: TextBox Markdown + inline math and touch drag", () => {
  it("parses inline $...$ math without breaking emphasis or currency prose", () => {
    const blocks = parseMarkdown("Energia $E = mc^2$ e *corsivo con $a * b$ dentro*");
    expect(blocks[0].spans).toEqual([
      { text: "Energia " },
      { text: "E = mc^2", math: true },
      { text: " e " },
      { text: "corsivo con ", italic: true },
      { text: "a * b", italic: true, math: true },
      { text: " dentro", italic: true },
    ]);

    const currency = parseMarkdown("Costa $5 and $10 oggi");
    expect(currency[0].spans).toEqual([{ text: "Costa $5 and $10 oggi" }]);

    const adjacent = parseMarkdown("$a$$b$");
    expect(adjacent[0].spans).toEqual([
      { text: "a", math: true },
      { text: "b", math: true },
    ]);
  });

  it("detects typed Markdown and inline math syntax for automatic edit-exit rendering", () => {
    expect(hasTextBoxMarkdownSyntax("# Titolo")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("## Sezione")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("### Sottosezione")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("Testo **grassetto**")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("Testo *corsivo*")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("- voce")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("1. prima")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("`codice`")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("> citazione")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("- [ ] compito")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("- [x] fatto")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("Formula $x^2 + 1$")).toBe(true);
    expect(hasTextBoxMarkdownSyntax("Testo normale senza formattazione")).toBe(false);
    expect(hasTextBoxMarkdownSyntax("Costa $5 and $10")).toBe(false);
  });

  it("paints formatted Markdown and inline math onto canvas for thumbnail/export parity", () => {
    const log = new DrawLog();
    const globals = globalThis as unknown as Record<string, unknown>;
    const prevPath2D = globals.Path2D;
    globals.Path2D = LoggedPath2D;
    try {
      const ctx = log.canvas("box").getContext("2d")!;
      paintTextBox(ctx, {
        id: "tb1",
        x: 10,
        y: 20,
        w: 300,
        text: "# Titolo\nValore $\\frac{a}{b}$",
        color: "#111111",
        fontSize: 18,
        markdown: true,
      });
      const fillTexts = log.lines.filter((l) => l.startsWith("box fillText"));
      expect(fillTexts.some((l) => l.includes('"Titolo"'))).toBe(true);
      expect(fillTexts.some((l) => l.includes('"a"'))).toBe(true);
      expect(fillTexts.some((l) => l.includes('"b"'))).toBe(true);
    } finally {
      if (prevPath2D === undefined) delete globals.Path2D;
      else globals.Path2D = prevPath2D;
    }
  });

  it("validates 5px touch-drag threshold, interactive exclusions, and topmost unfocused TextBox selection", () => {
    expect(TEXTBOX_FINGER_DRAG_SLOP_PX).toBe(5);
    expect(isFingerDragOverThreshold(3, 3)).toBe(false);
    expect(isFingerDragOverThreshold(5, 0)).toBe(true);
    expect(isFingerDragOverThreshold(4, 4)).toBe(true);

    expect(
      isTextBoxInteractiveTarget({
        closest: (sel: string) => sel.includes(".goodobsidian-page-textbox-handle"),
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isTextBoxInteractiveTarget({
        closest: () => null,
      } as unknown as EventTarget),
    ).toBe(false);

    const view1 = {
      input: {} as HTMLTextAreaElement,
      root: {} as HTMLElement,
    };
    const view2 = {
      input: {} as HTMLTextAreaElement,
      root: {} as HTMLElement,
    };
    const inputs = new Map([
      ["p1:b1", view1],
      ["p1:b2", view2],
    ]);
    const picked = findTopmostTouchTextBox(
      "p1",
      [{ id: "b1" }, { id: "b2" }],
      inputs,
      null,
      () => true,
    );
    expect(picked?.key).toBe("p1:b2");

    // Focused box is left alone so native caret placement/editing works.
    expect(
      findTopmostTouchTextBox("p1", [{ id: "b1" }, { id: "b2" }], inputs, view2.input, () => true),
    ).toBeNull();
  });
});

import { AddPage } from "../../src/model/commands";
import { blankPage, emptyDocument } from "../../src/model/document";
import {
  AddLayer,
  RemoveLayer,
  RenameLayer,
  ReorderLayer,
  SetLayerLocked,
  SetLayerVisibility,
} from "../../src/model/layer-commands";
import {
  isElementLockedOnLayer,
  isElementVisibleOnLayer,
  normalizeActiveTarget,
  resolvedLayerId,
} from "../../src/model/layer-routing";
import { defaultLayerName, makeLayer } from "../../src/model/layers";
import { duplicatePageAfter } from "../../src/model/page-commands";
import { deserializePauliBundle, serializePauliBundle } from "../../src/model/pauli-folder";
import {
  decodeDocument,
  encodeDocument,
  payloadFeatures,
  readStoredDocument,
} from "../../src/model/serialize";

describe("Fase 4C: Global document-wide InkLayer persistence", () => {
  it("propagates AddLayer, RenameLayer, visibility, lock, ReorderLayer, and RemoveLayer across all pages and new pages with exact undo", () => {
    const doc = emptyDocument();
    const p1 = doc.pages[0];
    const p2 = blankPage("p2");
    doc.pages.push(p2);

    const history = new History();
    const addCmd = new AddLayer(p1.id, { name: "Note" });
    history.push(doc, addCmd);

    expect(doc.layers?.map((l) => l.name)).toEqual([defaultLayerName(), "Note"]);
    expect(p1.layers?.map((l) => l.id)).toEqual(doc.layers?.map((l) => l.id));
    expect(p2.layers?.map((l) => l.id)).toEqual(doc.layers?.map((l) => l.id));

    const noteLayer = addCmd.added!;
    expect(normalizeActiveTarget(p2, noteLayer.id, doc)).toBe(noteLayer.id);
    expect(resolvedLayerId(p2, noteLayer.id, doc)).toBe(noteLayer.id);

    // Adding a new page inherits doc.layers globally
    const p3 = blankPage("p3");
    history.push(doc, new AddPage(2, p3));
    expect(p3.layers?.map((l) => l.id)).toEqual(doc.layers?.map((l) => l.id));

    // Duplicating a page shares global layers instead of minting orphan per-page ids
    const dup = duplicatePageAfter(doc, 0);
    expect(dup).not.toBeNull();
    history.push(doc, new AddPage(dup!.index, dup!.page));
    expect(dup!.page.layers?.map((l) => l.id)).toEqual(doc.layers?.map((l) => l.id));

    // Rename, hide, lock, reorder propagate across all pages
    history.push(doc, new RenameLayer(p1.id, noteLayer, "Annotazioni"));
    history.push(doc, new SetLayerVisibility(p1.id, noteLayer, false));
    history.push(doc, new SetLayerLocked(p1.id, noteLayer, true));
    history.push(doc, new ReorderLayer(p1.id, 1, 0));

    expect(doc.layers?.[0].name).toBe("Annotazioni");
    expect(doc.layers?.[0].visible).toBe(false);
    expect(doc.layers?.[0].locked).toBe(true);
    expect(p3.layers?.[0].name).toBe("Annotazioni");
    expect(isElementVisibleOnLayer(p3, { layerId: noteLayer.id }, doc)).toBe(false);
    expect(isElementLockedOnLayer(p3, { layerId: noteLayer.id }, doc)).toBe(true);

    // Deleting a global layer deletes elements on that layer across all pages and undoes cleanly
    p3.strokes.push({
      id: "s-p3",
      layerId: noteLayer.id,
      color: "#111111",
      size: 2,
      tool: "pen",
      pts: [10, 10, 0.5, 40, 40, 0.5],
    });
    history.push(doc, new RemoveLayer(p1.id, noteLayer, { deleteElements: true }));
    expect(doc.layers?.map((l) => l.name)).toEqual([defaultLayerName()]);
    expect(p3.strokes).toHaveLength(0);

    history.undo(doc);
    expect(doc.layers).toHaveLength(2);
    expect(p3.strokes).toHaveLength(1);
    expect(p3.strokes[0].layerId).toBe(noteLayer.id);

    // Undo remaining commands back to initial legacy state
    while (history.canUndo()) history.undo(doc);
    expect(doc.pages).toHaveLength(2);
    expect(doc.layers).toBeUndefined();
    expect(p1.layers).toBeUndefined();
    expect(p2.layers).toBeUndefined();
  });

  it("keeps global InkLayers intact across Markdown/LaTeX automatic reflow pagination", () => {
    const doc = buildPrimaryFlowDocument("markdown", "# Titolo\n\nBreve paragrafo.", {
      pageSize: "a4",
    });
    const history = new History();
    const addCmd = new AddLayer(doc.pages[0].id, { name: "Disegni", seedDefault: false });
    history.push(doc, addCmd);
    const layerId = addCmd.added!.id;

    const longMarkdown = Array.from(
      { length: 28 },
      (_, i) => `Paragrafo ${i + 1}: ` + "Pauli spinore ".repeat(22),
    ).join("\n\n");
    history.push(doc, new UpdatePrimarySourceAndReflow(longMarkdown, "markdown"));

    expect(doc.pages.length).toBeGreaterThanOrEqual(2);
    for (const p of doc.pages) {
      expect(p.layers?.map((l) => l.id)).toEqual([layerId]);
    }
    expect(normalizeActiveTarget(doc.pages[1], layerId, doc)).toBe(layerId);

    history.undo(doc);
    expect(doc.pages).toHaveLength(1);
    expect(doc.layers?.map((l) => l.id)).toEqual([layerId]);
  });

  it("round-trips multi-page doc.layers and element layerIds through serialize and .pauli bundles", () => {
    const doc = buildPrimaryFlowDocument("markdown", "# Pagina 1\n\nContenuto", {
      withCover: true,
      title: "Quaderno Pauli",
    });
    const history = new History();
    const l1 = new AddLayer(doc.pages[1].id, { name: "Evidenziazioni", seedDefault: false });
    history.push(doc, l1);
    const l2 = new AddLayer(doc.pages[1].id, { name: "Note Penna", seedDefault: false });
    history.push(doc, l2);

    const p2 = blankPage("p3");
    doc.pages.push(p2);
    doc.pages[1].strokes.push({
      id: "st-p1",
      layerId: l1.added!.id,
      color: "#ef4444",
      size: 4,
      tool: "pen",
      pts: [20, 20, 0.5, 80, 80, 0.5],
    });
    p2.strokes.push({
      id: "st-p2",
      layerId: l2.added!.id,
      color: "#2563eb",
      size: 4,
      tool: "pen",
      pts: [30, 30, 0.5, 90, 90, 0.5],
    });

    const encoded = encodeDocument(doc);
    const decoded = decodeDocument(encoded);
    expect(decoded.layers?.map((l) => l.id)).toEqual([l1.added!.id, l2.added!.id]);
    expect(decoded.pages[1].strokes[0].layerId).toBe(l1.added!.id);
    expect(decoded.pages[2].strokes[0].layerId).toBe(l2.added!.id);
    expect(decoded.pages[2].layers?.map((l) => l.id)).toEqual([l1.added!.id, l2.added!.id]);

    const bundle = serializePauliBundle(decoded, "# Body", "Quaderno Pauli");
    const restored = deserializePauliBundle(
      bundle.manifestJson,
      bundle.baselineContent,
      new Map(bundle.layerFiles.map((f) => [f.relPath, f.content])),
      "Quaderno Pauli.pauli",
    );
    expect(restored?.doc.layers?.map((l) => l.id)).toEqual([l1.added!.id, l2.added!.id]);
    expect(restored?.doc.pages[2].strokes[0].layerId).toBe(l2.added!.id);
  });

  it("promotes legacy multi-page per-page layers safely while leaving 0-layer legacy docs untouched", () => {
    const legacyPlain = emptyDocument();
    legacyPlain.pages.push(blankPage("p2"));
    const encodedPlain = encodeDocument(legacyPlain);
    expect(payloadFeatures(encodedPlain)).not.toContain("layers");

    const legacyMultiLayer = readStoredDocument({
      v: 1,
      view: { page: 0, zoom: 1, x: 0, y: 0, width: 1200 },
      pages: [
        {
          id: "p1",
          layers: [makeLayer({ id: "ly1", name: "Appunti" })],
          strokes: [
            { id: "s1", layerId: "ly1", color: "#111111", size: 2, tool: "pen", pts: [0, 0, 0.5, 10, 10, 0.5] },
          ],
          images: [],
          textBoxes: [],
        },
        {
          id: "p2",
          layers: [makeLayer({ id: "ly1", name: "Formule" })],
          strokes: [
            { id: "s2", layerId: "ly1", color: "#111111", size: 2, tool: "pen", pts: [0, 0, 0.5, 10, 10, 0.5] },
          ],
          images: [],
          textBoxes: [],
        },
      ],
    });
    expect(legacyMultiLayer.layers?.map((l) => l.name)).toEqual(["Appunti", "Formule"]);
    expect(legacyMultiLayer.pages[0].strokes[0].layerId).toBe("ly1");
    // Conflicting id on page 2 with different name was cleanly remapped without collision
    expect(legacyMultiLayer.pages[1].strokes[0].layerId).toBe(legacyMultiLayer.layers?.[1].id);
  });
});

