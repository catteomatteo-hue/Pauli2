import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  type EquationElement,
  type GraphElement,
  type ImageElement,
  type PageComment,
  type ShapeConnector,
  type Stroke,
  type TableElement,
  type TextBoxElement,
  blankPage,
  emptyDocument,
} from "../../src/model/document";
import { DotClock, attachDotClock } from "../../src/model/dot-ids";
import { readDevicePagesNotebook } from "../../src/model/device-pages";
import { DevicePagesWriter, legacyPayload } from "../../src/model/device-pages-writer";
import { makeEquation } from "../../src/model/equation";
import { FragmentStore } from "../../src/model/fragment-store";
import { graphFromSpec } from "../../src/model/graph-element";
import { History } from "../../src/model/history";
import { makeLayer } from "../../src/model/layers";
import { pageSignature } from "../../src/model/page-signature";
import {
  attachBlockAnchor,
  attachPageAnchor,
  canEditInkLayers,
  createPdfMeta,
  createPrimarySource,
  effectiveDocumentKind,
  effectivePagePrimaryKind,
  isPrimaryContentReadOnly,
  normalizeAnchor,
  retargetAnchorToPage,
} from "../../src/model/primary-content";
import {
  DetachPageBlockAnchors,
  SetElementAnchor,
  SetPageFlowSlice,
  SetPrimaryDocumentKind,
  SetPrimaryTypography,
  UpdatePrimarySource,
} from "../../src/model/primary-commands";
import { mergeReload } from "../../src/model/reload-merge";
import {
  DocumentEncoder,
  decodeDocument,
  encodeDocument,
  payloadFeatures,
  readStoredDocument,
} from "../../src/model/serialize";
import { makeTable } from "../../src/model/table";

function sampleStroke(id: string, extra: Partial<Stroke> = {}): Stroke {
  return {
    id,
    color: "#1a1a1a",
    size: 3,
    tool: "pen",
    pts: [20, 40, 0.5, 80, 40, 0.5, 140, 40, 0.5],
    ...extra,
  };
}

function sampleImage(id: string, extra: Partial<ImageElement> = {}): ImageElement {
  return {
    id,
    path: "assets/diagram.png",
    x: 30,
    y: 50,
    w: 160,
    h: 90,
    ...extra,
  };
}

function sampleSticky(id: string, extra: Partial<ImageElement> = {}): ImageElement {
  return {
    id,
    path: "",
    x: 200,
    y: 220,
    w: 180,
    h: 180,
    sticky: { color: "#fde68a" },
    ...extra,
  };
}

function sampleTextBox(id: string, extra: Partial<TextBoxElement> = {}): TextBoxElement {
  return {
    id,
    x: 45,
    y: 70,
    w: 240,
    text: "Margin note",
    color: "#1a1a1a",
    fontSize: 18,
    ...extra,
  };
}

describe("Multi-level primary document model & legacy compatibility", () => {
  it("resolves effective kind and read-only semantics without disturbing Ink Layers", () => {
    const emptyDoc = emptyDocument();
    expect(effectiveDocumentKind(emptyDoc)).toBe("empty-pdf");
    expect(effectivePagePrimaryKind(emptyDoc.pages[0], emptyDoc)).toBe("empty-pdf");
    expect(isPrimaryContentReadOnly(emptyDoc)).toBe(false);
    expect(canEditInkLayers(emptyDoc)).toBe(true);

    const legacyPdfDoc = emptyDocument();
    legacyPdfDoc.pages[0].backdrop = { kind: "pdf", path: "papers/quantum.pdf", page: 0 };
    expect(effectiveDocumentKind(legacyPdfDoc)).toBe("imported-pdf");
    expect(effectivePagePrimaryKind(legacyPdfDoc.pages[0], legacyPdfDoc)).toBe("imported-pdf");
    expect(isPrimaryContentReadOnly(legacyPdfDoc, legacyPdfDoc.pages[0])).toBe(true);
    expect(canEditInkLayers(legacyPdfDoc)).toBe(true);

    const templatePdfDoc = emptyDocument();
    templatePdfDoc.pages[0].backdrop = {
      kind: "pdf",
      path: "templates/cornell.pdf",
      page: 0,
      template: true,
    };
    expect(effectiveDocumentKind(templatePdfDoc)).toBe("empty-pdf");
    expect(isPrimaryContentReadOnly(templatePdfDoc)).toBe(false);

    const mdDoc = emptyDocument();
    mdDoc.contentKind = "markdown";
    mdDoc.primarySource = createPrimarySource("markdown", "# Pauli\n\nPrimary prose");
    expect(effectiveDocumentKind(mdDoc)).toBe("markdown");
    expect(isPrimaryContentReadOnly(mdDoc)).toBe(false);

    const lockedMd = structuredClone(mdDoc);
    lockedMd.primarySource!.readOnly = true;
    expect(isPrimaryContentReadOnly(lockedMd)).toBe(true);
    expect(canEditInkLayers(lockedMd)).toBe(true);

    const docReadOnly = structuredClone(mdDoc);
    docReadOnly.readOnly = true;
    expect(canEditInkLayers(docReadOnly)).toBe(false);
  });

  it("keeps all legacy fixtures byte/feature-compatible without primary-doc or anchors flags", () => {
    const fixturesDir = path.resolve(process.cwd(), "contracts/fixtures");
    const files = readdirSync(fixturesDir).filter((name) => name.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const raw = JSON.parse(readFileSync(path.join(fixturesDir, file), "utf8")) as unknown;
      const doc = readStoredDocument(raw);
      expect(doc.contentKind).toBeUndefined();
      expect(doc.primarySource).toBeUndefined();
      expect(doc.pdfMeta).toBeUndefined();
      for (const page of doc.pages) {
        expect(page.primaryKind).toBeUndefined();
        expect(page.flowSlice).toBeUndefined();
      }
      const payload = encodeDocument(doc);
      const features = payloadFeatures(payload) ?? [];
      expect(features).not.toContain("primary-doc");
      expect(features).not.toContain("anchors");
    }
  });
});

describe("Primary document & anchor serialization round-trip", () => {
  it("round-trips Markdown, LaTeX, empty-pdf, imported-pdf, and anchors across all 8 element types", () => {
    const doc = emptyDocument();
    doc.contentKind = "latex";
    doc.primarySource = createPrimarySource(
      "latex",
      "\\section{Wave}\\begin{equation}E=mc^2\\end{equation}",
      {
        fontSize: 16,
        lineHeight: 1.45,
        margins: { top: 48, right: 40, bottom: 48, left: 40 },
        pageSize: "a4",
      },
    );
    doc.primarySource.updatedAt = 1710000000000;
    doc.pdfMeta = createPdfMeta("imported-pdf", {
      pageSize: "a4",
      sourcePath: "sources/pauli.pdf",
      pageCount: 12,
    });

    const p1 = doc.pages[0];
    p1.primaryKind = "latex";
    p1.flowSlice = {
      startBlock: "blk-1",
      endBlock: "blk-4",
      fromOffset: 0,
      toOffset: 120,
      sourceRev: 1,
    };
    p1.layers = [
      makeLayer({ id: "ly1", name: "Base", orderKey: "a" }),
      makeLayer({ id: "ly2", name: "Proof Ink", orderKey: "n" }),
    ];

    const aBlock = attachBlockAnchor("blk-1", 12.5, -4.25, { x: 100, y: 200 }, "h1a2");
    const aPage = attachPageAnchor(300.5, 420.75);

    const s1 = sampleStroke("s1", { shape: "rect", layerId: "ly2", anchor: aBlock });
    const s2 = sampleStroke("s2", { shape: "circle", layerId: "ly1", anchor: aPage });
    const sticky = sampleSticky("i2", { layerId: "ly2", anchor: aBlock });
    const stickyStroke = sampleStroke("s3", {
      layerId: "ly2",
      onSticky: "i2",
      pts: [215, 235, 0.5, 280, 260, 0.5],
      anchor: aBlock,
    });
    const img = sampleImage("i1", { layerId: "ly1", anchor: aPage });
    const box = sampleTextBox("t1", { layerId: "ly2", anchor: aBlock });
    const table: TableElement = {
      ...makeTable({
        id: "g1",
        x: 60,
        y: 260,
        w: 200,
        h: 80,
        rows: 2,
        cols: 2,
        color: "#1a1a1a",
        textColor: "#1a1a1a",
      }),
      layerId: "ly2",
      anchor: aBlock,
    };
    const graph: GraphElement = {
      ...graphFromSpec("f1", 320, 280, {
        expressions: ["y = sin(x)"],
        xMin: -3,
        xMax: 3,
        yMin: -2,
        yMax: 2,
      }),
      layerId: "ly1",
      anchor: aPage,
    };
    const equation: EquationElement = {
      ...makeEquation({
        id: "q1",
        x: 400,
        y: 120,
        w: 140,
        h: 40,
        tex: "\\psi(x)",
        color: "#1a1a1a",
        size: 22,
      }),
      layerId: "ly2",
      anchor: aBlock,
    };
    const connector: ShapeConnector = {
      id: "cn1",
      from: { stroke: "s1", side: "right" },
      to: { stroke: "s2", side: "left" },
      color: "#1a1a1a",
      size: 2,
      layerId: "ly2",
      anchor: aPage,
    };
    const comment: PageComment = {
      id: "cm1",
      x: 150,
      y: 450,
      text: "Verify boundary condition",
      author: "you",
      created: 1710000000000,
      layerId: "ly2",
      anchor: aBlock,
    };

    p1.strokes.push(s1, s2, stickyStroke);
    p1.images.push(img, sticky);
    p1.textBoxes.push(box);
    p1.tables = [table];
    p1.graphs = [graph];
    p1.equations = [equation];
    p1.connectors = [connector];
    p1.comments = [comment];

    const payload = encodeDocument(doc);
    const features = payloadFeatures(payload) ?? [];
    expect(features).toContain("layers");
    expect(features).toContain("primary-doc");
    expect(features).toContain("anchors");

    const decoded = decodeDocument(payload);
    expect(decoded.contentKind).toBe("latex");
    expect(decoded.primarySource).toEqual(doc.primarySource);
    expect(decoded.pdfMeta).toEqual(doc.pdfMeta);
    expect(decoded.pages[0].primaryKind).toBe("latex");
    expect(decoded.pages[0].flowSlice).toEqual(p1.flowSlice);

    const dp = decoded.pages[0];
    expect(dp.strokes.find((s) => s.id === "s1")?.anchor).toEqual(aBlock);
    expect(dp.strokes.find((s) => s.id === "s2")?.anchor).toEqual(aPage);
    expect(dp.strokes.find((s) => s.id === "s3")?.anchor).toEqual(aBlock);
    expect(dp.images.find((i) => i.id === "i1")?.anchor).toEqual(aPage);
    expect(dp.images.find((i) => i.id === "i2")?.anchor).toEqual(aBlock);
    expect(dp.textBoxes[0].anchor).toEqual(aBlock);
    expect(dp.tables?.[0].anchor).toEqual(aBlock);
    expect(dp.graphs?.[0].anchor).toEqual(aPage);
    expect(dp.equations?.[0].anchor).toEqual(aBlock);
    expect(dp.connectors?.[0].anchor).toEqual(aPage);
    expect(dp.comments?.[0].anchor).toEqual(aBlock);
  });

  it("separates primarySource updates from PageFragment caches in DocumentEncoder & FragmentStore", () => {
    const doc = emptyDocument();
    doc.contentKind = "markdown";
    doc.primarySource = createPrimarySource("markdown", "# Intro\n\nFirst draft");
    const p1 = doc.pages[0];
    p1.layers = [makeLayer({ id: "ly1", name: "Ink" })];
    p1.strokes.push(sampleStroke("s1", { layerId: "ly1" }));
    const p2 = blankPage("p2");
    p2.layers = [makeLayer({ id: "ly2", name: "Ink 2" })];
    p2.strokes.push(sampleStroke("s2", { layerId: "ly2" }));
    doc.pages.push(p2);

    const encoder = new DocumentEncoder();
    const store = new FragmentStore();
    const snap1 = encoder.snapshot(doc);
    store.put(
      snap1.pages.map((p) => p.slot),
      snap1.pages.map((p) => p.json),
    );
    const p1Before = new DocumentEncoder().encode(doc);
    expect(
      store.compress(
        snap1.head,
        snap1.pages.map((p) => p.slot),
      ),
    ).toBe(p1Before);

    const p2StrokeSnapshot = JSON.stringify(p2);

    // Edit only primary source and signal touchPrimary(): cached page slots MUST be reused!
    new UpdatePrimarySource("# Intro\n\nRevised paragraph with reflow").apply(doc);
    encoder.touchPrimary();
    const snap2 = encoder.snapshot(doc);
    expect(snap2.pages[0]).toBe(snap1.pages[0]);
    expect(snap2.pages[1]).toBe(snap1.pages[1]);
    expect(snap2.head).not.toBe(snap1.head);
    const compressedAfterPrimary = store.compress(
      snap2.head,
      snap2.pages.map((p) => p.slot),
    );
    expect(compressedAfterPrimary).toBe(new DocumentEncoder().encode(doc));
    expect(decodeDocument(compressedAfterPrimary).primarySource?.source).toBe(
      "# Intro\n\nRevised paragraph with reflow",
    );

    // Edit Ink Layer on page 1 only: p2 slot MUST stay cached, primarySource MUST stay untouched.
    p1.strokes.push(sampleStroke("s3", { layerId: "ly1" }));
    encoder.touch([p1]);
    const snap3 = encoder.snapshot(doc);
    expect(snap3.pages[0].slot).not.toBe(snap1.pages[0].slot);
    expect(snap3.pages[1]).toBe(snap1.pages[1]);
    expect(JSON.stringify(p2)).toBe(p2StrokeSnapshot);
    expect(doc.primarySource.source).toBe("# Intro\n\nRevised paragraph with reflow");
    store.put([snap3.pages[0].slot], [snap3.pages[0].json]);
    expect(
      decodeDocument(
        store.compress(
          snap3.head,
          snap3.pages.map((p) => p.slot),
        ),
      ).pages[0].strokes,
    ).toHaveLength(2);
  });
});

describe("Non-destructive anchors & undoable Fase 2A commands", () => {
  it("falls back malformed block anchors safely to page anchors without dropping annotations", () => {
    const downgraded = normalizeAnchor({
      mode: "block",
      blockId: "   ",
      dx: 10,
      dy: 20,
      pageFallback: { x: 140.123, y: 260.789 },
    });
    expect(downgraded).toEqual({
      mode: "page",
      pageFallback: { x: 140.12, y: 260.79 },
    });

    const retargeted = retargetAnchorToPage(
      attachBlockAnchor("blk-gone", 8, 12, { x: 180, y: 310 }, "dead"),
    );
    expect(retargeted).toEqual({
      mode: "page",
      pageFallback: { x: 180, y: 310 },
    });
  });

  it("applies and byte-identically inverts all Fase 2A commands via History", () => {
    const doc = emptyDocument();
    const page = doc.pages[0];
    const stroke = sampleStroke("s1");
    const box = sampleTextBox("t1");
    const comment: PageComment = {
      id: "cm1",
      x: 120,
      y: 220,
      text: "Check",
      author: "you",
      created: 1000,
    };
    page.strokes.push(stroke);
    page.textBoxes.push(box);
    page.comments = [comment];

    const baseline = JSON.stringify(doc);
    const history = new History();

    // 1. Set primary kind -> markdown
    history.push(
      doc,
      new SetPrimaryDocumentKind("markdown", {
        primarySource: createPrimarySource("markdown", "# Heading\n\nBody"),
      }),
    );
    expect(doc.contentKind).toBe("markdown");
    expect(doc.primarySource?.source).toBe("# Heading\n\nBody");

    // 2. Edit primary source
    history.push(doc, new UpdatePrimarySource("# Heading\n\nUpdated body", { updatedAt: 5000 }));
    expect(doc.primarySource?.rev).toBe(2);
    expect(doc.primarySource?.source).toBe("# Heading\n\nUpdated body");

    // 3. Typography update
    history.push(
      doc,
      new SetPrimaryTypography({
        fontSize: 18,
        lineHeight: 1.6,
        margins: { top: 32, right: 32, bottom: 32, left: 32 },
      }),
    );
    expect(doc.primarySource?.typography?.fontSize).toBe(18);

    // 4. Page flow slice
    history.push(
      doc,
      new SetPageFlowSlice(
        page.id,
        { startBlock: "blk-1", endBlock: "blk-2", fromOffset: 0, toOffset: 42, sourceRev: 2 },
        "markdown",
      ),
    );
    expect(page.primaryKind).toBe("markdown");
    expect(page.flowSlice?.startBlock).toBe("blk-1");

    // 5. Attach block & page anchors
    const blockAnchor = attachBlockAnchor("blk-1", 10, 5, { x: 100, y: 150 }, "h1");
    const keepAnchor = attachBlockAnchor("blk-2", 4, 8, { x: 200, y: 300 }, "h2");
    history.push(doc, new SetElementAnchor(page.id, stroke, blockAnchor));
    history.push(doc, new SetElementAnchor(page.id, box, keepAnchor));
    history.push(doc, new SetElementAnchor(page.id, comment, attachPageAnchor(120, 220)));
    expect(stroke.anchor).toEqual(blockAnchor);

    // 6. Detach deleted block "blk-1" -> retargets stroke to page mode, keeps blk-2 and elements intact
    const fallbackMap = new WeakMap<typeof stroke, { x: number; y: number }>();
    fallbackMap.set(stroke, { x: 111, y: 222 });
    history.push(doc, new DetachPageBlockAnchors(page.id, ["blk-1"], fallbackMap));
    expect(stroke.anchor).toEqual({ mode: "page", pageFallback: { x: 111, y: 222 } });
    expect(box.anchor).toEqual(keepAnchor);
    expect(page.strokes).toHaveLength(1);

    // Full undo restores exact JSON baseline (key orders and absent optional fields included)
    while (history.canUndo()) history.undo(doc);
    expect(JSON.stringify(doc)).toBe(baseline);

    // Full redo replays cleanly
    while (history.canRedo()) history.redo(doc);
    expect(stroke.anchor).toEqual({ mode: "page", pageFallback: { x: 111, y: 222 } });
    expect(doc.primarySource?.rev).toBe(3);
  });

  it("reflects primaryKind and flowSlice in pageSignature without altering legacy signatures", () => {
    const legacy = blankPage("p1");
    const legacySig = pageSignature(legacy);

    const clone = structuredClone(legacy);
    expect(pageSignature(clone)).toBe(legacySig);

    clone.primaryKind = "markdown";
    expect(pageSignature(clone)).not.toBe(legacySig);

    clone.flowSlice = { startBlock: "b1", endBlock: "b2", sourceRev: 1 };
    const withSlice = pageSignature(clone);
    expect(withSlice).not.toBe(legacySig);
  });
});

describe("Multi-device sync for primary document metadata & anchored annotations", () => {
  it("mergeReload merges primarySource updates alongside concurrent Ink Layer & anchor edits", () => {
    const base = emptyDocument();
    base.contentKind = "markdown";
    base.primarySource = createPrimarySource("markdown", "# Title\n\nOriginal");

    const local = structuredClone(base);
    new UpdatePrimarySource("# Title\n\nUpdated prose from device A", { updatedAt: 9000 }).apply(
      local,
    );

    const remote = structuredClone(base);
    remote.pages[0].strokes.push(
      sampleStroke("s2", { anchor: attachBlockAnchor("b1", 4, 6, { x: 50, y: 80 }) }),
    );

    const merged = mergeReload(base, local, remote);
    expect(merged.doc.primarySource?.source).toBe("# Title\n\nUpdated prose from device A");
    expect(merged.doc.pages[0].strokes.find((s) => s.id === "s2")?.anchor?.mode).toBe("block");
  });

  it("DevicePagesWriter and readDevicePagesNotebook preserve contentKind, primarySource, flowSlice, and element anchors", () => {
    const initial = emptyDocument();
    initial.contentKind = "markdown";
    initial.primarySource = createPrimarySource("markdown", "# Notes\n\nParagraph 1");
    initial.pages[0].primaryKind = "markdown";
    initial.pages[0].flowSlice = { startBlock: "b1", endBlock: "b1", sourceRev: 1 };
    const payload = legacyPayload(initial, "nb_pauli");

    const devA = "aaaa1111";
    const devB = "bbbb2222";

    const loadA = readDevicePagesNotebook(payload, new Map());
    const clockA = new DotClock(devA);
    attachDotClock(loadA.doc, clockA);
    const writerA = DevicePagesWriter.fromRead(devA, clockA, loadA.doc, loadA.sources, loadA.union);
    new UpdatePrimarySource("# Notes\n\nParagraph 1\n\nParagraph 2").apply(loadA.doc);
    new SetPageFlowSlice(loadA.doc.pages[0].id, {
      startBlock: "b1",
      endBlock: "b2",
      sourceRev: 2,
    }).apply(loadA.doc);
    const writesA = writerA.save(loadA.doc);

    const loadB = readDevicePagesNotebook(payload, new Map());
    const clockB = new DotClock(devB);
    attachDotClock(loadB.doc, clockB);
    const writerB = DevicePagesWriter.fromRead(devB, clockB, loadB.doc, loadB.sources, loadB.union);
    loadB.doc.pages[0].strokes.push(
      sampleStroke("bbbb2222.1", {
        anchor: attachBlockAnchor("b1", 10, 12, { x: 100, y: 120 }),
      }),
    );
    const writesB = writerB.save(loadB.doc);

    const folder = new Map<string, string>();
    for (const w of [...writesA, ...writesB]) folder.set(w.name, w.text);

    const joined = readDevicePagesNotebook(payload, folder);
    expect(joined.syncing).toBe(false);
    expect(joined.doc.contentKind).toBe("markdown");
    expect(joined.doc.primarySource?.source).toBe("# Notes\n\nParagraph 1\n\nParagraph 2");
    const anchored = joined.doc.pages[0].strokes.find((s) => s.id === "bbbb2222.1");
    expect(anchored?.anchor).toEqual({
      mode: "block",
      blockId: "b1",
      dx: 10,
      dy: 12,
      pageFallback: { x: 100, y: 120 },
    });
  });
});
