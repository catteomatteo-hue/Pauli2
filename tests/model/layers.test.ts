import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { eraseCircleFromStroke } from "../../src/ink/stroke-eraser";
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
import { History } from "../../src/model/history";
import {
  DEFAULT_LAYER_ID,
  defaultLayerIdOf,
  effectiveLayerId,
  elementsInLayer,
  hasExplicitLayers,
  isLayerLocked,
  isLayerVisible,
  layerById,
  layersOf,
  makeLayer,
  nextLayerId,
} from "../../src/model/layers";
import {
  AddLayer,
  AssignElementsToLayer,
  RemoveLayer,
  RenameLayer,
  ReorderLayer,
  SetLayerLocked,
  SetLayerVisibility,
} from "../../src/model/layer-commands";
import { diffPages, revertChange, snapshotPages } from "../../src/model/change-set";
import { duplicatePageAfter } from "../../src/model/page-commands";
import { prepareTransfer } from "../../src/model/page-transfer";
import { mergeReload } from "../../src/model/reload-merge";
import { MoveElementsToPage, copyElements } from "../../src/model/selection-commands";
import {
  DocumentEncoder,
  assembleJson,
  decodeDocument,
  encodeDocument,
  payloadFeatures,
  readStoredDocument,
  runSteps,
} from "../../src/model/serialize";
import { makeTable } from "../../src/model/table";
import { graphFromSpec } from "../../src/model/graph-element";
import { makeEquation } from "../../src/model/equation";

function sampleStroke(id: string, layerId?: string, extra: Partial<Stroke> = {}): Stroke {
  return {
    id,
    color: "#1a1a1a",
    size: 3,
    tool: "pen",
    pts: [10, 20, 0.5, 60, 20, 0.5, 110, 20, 0.5],
    ...(layerId !== undefined ? { layerId } : {}),
    ...extra,
  };
}

function sampleImage(id: string, layerId?: string): ImageElement {
  return {
    id,
    path: "assets/photo.png",
    x: 20,
    y: 30,
    w: 120,
    h: 80,
    ...(layerId !== undefined ? { layerId } : {}),
  };
}

function sampleSticky(id: string, layerId?: string): ImageElement {
  return {
    id,
    path: "",
    x: 200,
    y: 200,
    w: 180,
    h: 180,
    sticky: { color: "#fff3a8" },
    ...(layerId !== undefined ? { layerId } : {}),
  };
}

function sampleTextBox(id: string, layerId?: string): TextBoxElement {
  return {
    id,
    x: 40,
    y: 60,
    w: 220,
    text: "Annotation note",
    color: "#1a1a1a",
    fontSize: 20,
    ...(layerId !== undefined ? { layerId } : {}),
  };
}

describe("Ink Layers model & legacy compatibility", () => {
  it("reads a legacy page as having one visible unlocked default layer without mutating it", () => {
    const doc = emptyDocument();
    const page = doc.pages[0];
    const stroke = sampleStroke("s1");
    page.strokes.push(stroke);

    expect(hasExplicitLayers(page)).toBe(false);
    const layers = layersOf(page);
    expect(layers).toHaveLength(1);
    expect(layers[0].id).toBe(DEFAULT_LAYER_ID);
    expect(layers[0].visible).toBe(true);
    expect(layers[0].locked).toBe(false);
    expect(page.layers).toBeUndefined();
    expect(defaultLayerIdOf(page)).toBe(DEFAULT_LAYER_ID);
    expect(layerById(page, DEFAULT_LAYER_ID)?.id).toBe(DEFAULT_LAYER_ID);
    expect(effectiveLayerId(page, stroke)).toBe(DEFAULT_LAYER_ID);
    expect(isLayerVisible(page, stroke)).toBe(true);
    expect(isLayerLocked(page, stroke)).toBe(false);
  });

  it("keeps all legacy fixtures untouched and omits the layers feature flag", () => {
    const fixturesDir = path.resolve(process.cwd(), "contracts/fixtures");
    const files = readdirSync(fixturesDir).filter((name) => name.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const raw = JSON.parse(readFileSync(path.join(fixturesDir, file), "utf8")) as unknown;
      const doc = readStoredDocument(raw);
      for (const page of doc.pages) {
        expect(page.layers).toBeUndefined();
      }
      const payload = encodeDocument(doc);
      expect(payloadFeatures(payload)).not.toContain("layers");
      expect(payload.startsWith("v2:")).toBe(true);
    }
  });
});

describe("Ink Layers serialization & normalization", () => {
  it("round-trips all layer properties and element layerId assignments", () => {
    const doc = emptyDocument();
    const page = doc.pages[0];
    page.layers = [
      makeLayer({ id: "ly1", name: "Base ink", visible: true, locked: false, orderKey: "a" }),
      makeLayer({ id: "ly2", name: "Solutions", visible: false, locked: true, orderKey: "n" }),
    ];

    const s1 = sampleStroke("s1", "ly1", { shape: "rect" });
    const s2 = sampleStroke("s2", "ly2", { shape: "circle" });
    const note = sampleSticky("i2", "ly2");
    const noteStroke = sampleStroke("s3", "ly2", { onSticky: "i2" });
    noteStroke.pts = [220, 220, 0.5, 280, 260, 0.5];
    const img = sampleImage("i1", "ly1");
    const box = sampleTextBox("t1", "ly2");
    const table: TableElement = {
      ...makeTable({
        id: "g1",
        x: 50,
        y: 300,
        w: 200,
        h: 80,
        rows: 2,
        cols: 2,
        color: "#1a1a1a",
        textColor: "#1a1a1a",
      }),
      layerId: "ly2",
    };
    const graph: GraphElement = {
      ...graphFromSpec("f1", 300, 300, {
        expressions: ["y = x^2"],
        xMin: -5,
        xMax: 5,
        yMin: -5,
        yMax: 5,
      }),
      layerId: "ly1",
    };
    const equation: EquationElement = {
      ...makeEquation({
        id: "q1",
        x: 400,
        y: 120,
        w: 140,
        h: 40,
        tex: "E = mc^2",
        color: "#1a1a1a",
        size: 24,
      }),
      layerId: "ly2",
    };
    const connector: ShapeConnector = {
      id: "cn1",
      from: { stroke: "s1", side: "right" },
      to: { stroke: "s2", side: "left" },
      color: "#1a1a1a",
      size: 2,
      layerId: "ly2",
    };
    const comment: PageComment = {
      id: "cm1",
      x: 150,
      y: 450,
      text: "Check proof",
      author: "you",
      created: 1700000000000,
      layerId: "ly2",
    };

    page.strokes.push(s1, s2, noteStroke);
    page.images.push(img, note);
    page.textBoxes.push(box);
    page.tables = [table];
    page.graphs = [graph];
    page.equations = [equation];
    page.connectors = [connector];
    page.comments = [comment];

    const payload = encodeDocument(doc);
    expect(payloadFeatures(payload)).toContain("layers");
    expect(payloadFeatures(payload)).toContain("sticky");
    expect(payloadFeatures(payload)).toContain("connectors");

    const decoded = decodeDocument(payload);
    const p = decoded.pages[0];
    expect(p.layers).toEqual(page.layers);
    expect(p.strokes.find((s) => s.id === "s1")?.layerId).toBe("ly1");
    expect(p.strokes.find((s) => s.id === "s2")?.layerId).toBe("ly2");
    expect(p.strokes.find((s) => s.id === "s3")?.layerId).toBe("ly2");
    expect(p.strokes.find((s) => s.id === "s3")?.onSticky).toBe("i2");
    expect(p.images.find((i) => i.id === "i1")?.layerId).toBe("ly1");
    expect(p.images.find((i) => i.id === "i2")?.layerId).toBe("ly2");
    expect(p.textBoxes[0].layerId).toBe("ly2");
    expect(p.tables?.[0].layerId).toBe("ly2");
    expect(p.graphs?.[0].layerId).toBe("ly1");
    expect(p.equations?.[0].layerId).toBe("ly2");
    expect(p.connectors?.[0].layerId).toBe("ly2");
    expect(p.comments?.[0].layerId).toBe("ly2");

    // Fragment cache + DocumentEncoder produces identical JSON.
    const encoder = new DocumentEncoder();
    const snap = runSteps(encoder.snapshotSteps(decoded));
    expect(assembleJson(snap)).toBe(
      JSON.stringify(JSON.parse(assembleJson(encoder.snapshot(doc)))),
    );
    const reencoded = encoder.encode(decoded);
    encoder.remember(reencoded);
    expect(encoder.encode(decoded)).toBe(reencoded);
    expect(encoder.reused).toBe(true);

    const ly2Items = elementsInLayer(p, "ly2");
    expect(ly2Items.strokes.map((s) => s.id)).toEqual(["s2", "s3"]);
    expect(ly2Items.images.map((i) => i.id)).toEqual(["i2"]);
    expect(ly2Items.textBoxes.map((t) => t.id)).toEqual(["t1"]);
    expect(ly2Items.tables.map((t) => t.id)).toEqual(["g1"]);
    expect(ly2Items.equations.map((q) => q.id)).toEqual(["q1"]);
    expect(ly2Items.connectors.map((c) => c.id)).toEqual(["cn1"]);
    expect(ly2Items.comments.map((c) => c.id)).toEqual(["cm1"]);
  });

  it("drops dangling layerIds and deduplicates repeated layer ids on load", () => {
    const raw = {
      version: 2,
      view: { scrollY: 0, width: 1024, scale: 1 },
      pages: [
        {
          id: "p1",
          kind: "ink",
          geometry: { width: 1024, height: 1448 },
          backdrop: { kind: "blank" },
          layers: [
            { id: "ly1", name: "  Notes \n one ", visible: true, locked: false },
            { id: "ly1", name: "Duplicate", visible: false, locked: true },
            { id: "", name: "", visible: "invalid", locked: "yes" },
          ],
          images: [],
          textBoxes: [
            {
              id: "t1",
              x: 0,
              y: 0,
              w: 100,
              text: "hi",
              color: "#000000",
              fontSize: 18,
              layerId: "missing",
            },
          ],
          strokes: [
            {
              id: "s1",
              color: "#000000",
              size: 2,
              tool: "pen",
              pts: [0, 0, 128, 100, 0, 128],
              layerId: "ly1",
            },
          ],
        },
      ],
    };
    const doc = readStoredDocument(raw);
    const page = doc.pages[0];
    expect(page.layers).toHaveLength(2);
    expect(page.layers?.[0]).toEqual({
      id: "ly1",
      name: "Notes one",
      visible: true,
      locked: false,
    });
    expect(page.layers?.[1].id).toBe("ly2");
    expect(page.layers?.[1].visible).toBe(true);
    expect(page.layers?.[1].locked).toBe(false);
    expect(page.strokes[0].layerId).toBe("ly1");
    expect(page.textBoxes[0].layerId).toBeUndefined();
  });
});

describe("Ink Layer undo/redo commands", () => {
  it("AddLayer seeds base layer on a legacy page and restores undefined page.layers on undo", () => {
    const doc = emptyDocument();
    const page = doc.pages[0];
    page.strokes.push(sampleStroke("s1"));
    const before = encodeDocument(doc);
    const history = new History();

    const add = new AddLayer(page.id, { name: "Markup" });
    history.push(doc, add);

    expect(page.layers).toHaveLength(2);
    expect(page.layers?.[0].name).toBe("Layer 1");
    expect(page.layers?.[1]).toBe(add.added);
    expect(page.layers?.[1].name).toBe("Markup");
    expect(effectiveLayerId(page, page.strokes[0])).toBe(page.layers?.[0].id);

    history.undo(doc);
    expect(page.layers).toBeUndefined();
    expect(encodeDocument(doc)).toBe(before);

    history.redo(doc);
    expect(page.layers).toHaveLength(2);
    expect(page.layers?.[1]).toBe(add.added);
  });

  it("RenameLayer, SetLayerVisibility, SetLayerLocked, and ReorderLayer undo byte-identically", () => {
    const doc = emptyDocument();
    const page = doc.pages[0];
    const history = new History();

    const add = new AddLayer(page.id, { name: "Annotations" });
    history.push(doc, add);
    const layer = add.added!;
    const baseline = JSON.stringify(doc);

    history.push(doc, new RenameLayer(page.id, layer, "Highlights"));
    expect(layer.name).toBe("Highlights");
    history.push(doc, new SetLayerVisibility(page.id, layer, false));
    expect(layer.visible).toBe(false);
    history.push(doc, new SetLayerLocked(page.id, layer, true));
    expect(layer.locked).toBe(true);
    history.push(doc, new ReorderLayer(page.id, 1, 0));
    expect(page.layers?.[0]).toBe(layer);

    while (history.canUndo()) history.undo(doc);
    expect(page.layers).toBeUndefined();

    history.redo(doc); // re-apply AddLayer
    expect(JSON.stringify(doc)).toBe(baseline);

    history.redo(doc);
    history.redo(doc);
    history.redo(doc);
    history.redo(doc);
    expect(page.layers?.[0]).toBe(layer);
    expect(layer.name).toBe("Highlights");
    expect(layer.visible).toBe(false);
    expect(layer.locked).toBe(true);
  });

  it("AssignElementsToLayer updates all element types by identity and restores key order on undo", () => {
    const doc = emptyDocument();
    const page = doc.pages[0];
    const history = new History();
    const add = new AddLayer(page.id, { name: "Overlay" });
    history.push(doc, add);
    const overlay = add.added!;

    const stroke = sampleStroke("s1");
    const image = sampleImage("i1");
    const textBox = sampleTextBox("t1");
    const table = makeTable({
      id: "g1",
      x: 10,
      y: 10,
      w: 100,
      h: 60,
      rows: 1,
      cols: 1,
      color: "#1a1a1a",
      textColor: "#1a1a1a",
    });
    const comment: PageComment = {
      id: "cm1",
      x: 50,
      y: 50,
      text: "Note",
      author: "you",
      created: 100,
    };
    page.strokes.push(stroke);
    page.images.push(image);
    page.textBoxes.push(textBox);
    page.tables = [table];
    page.comments = [comment];

    const before = JSON.stringify(doc);
    history.push(
      doc,
      new AssignElementsToLayer(
        page.id,
        {
          strokes: [stroke],
          images: [image],
          textBoxes: [textBox],
          tables: [table],
          comments: [comment],
        },
        overlay.id,
      ),
    );

    expect(stroke.layerId).toBe(overlay.id);
    expect(image.layerId).toBe(overlay.id);
    expect(textBox.layerId).toBe(overlay.id);
    expect(table.layerId).toBe(overlay.id);
    expect(comment.layerId).toBe(overlay.id);
    expect(isLayerVisible(page, stroke)).toBe(true);

    history.push(doc, new SetLayerVisibility(page.id, overlay, false));
    expect(isLayerVisible(page, stroke)).toBe(false);

    history.undo(doc);
    history.undo(doc);
    expect(JSON.stringify(doc)).toBe(before);
  });

  it("RemoveLayer either reassigns or deletes elements cleanly, and never removes the last layer", () => {
    const doc = emptyDocument();
    const page = doc.pages[0];
    const history = new History();
    const add = new AddLayer(page.id, { name: "Layer 2" });
    history.push(doc, add);
    const layer2 = add.added!;
    const layer1 = page.layers![0];

    const s1 = sampleStroke("s1");
    const s2 = sampleStroke("s2", layer2.id);
    page.strokes.push(s1, s2);
    const table = {
      ...makeTable({
        id: "g1",
        x: 0,
        y: 0,
        w: 80,
        h: 40,
        rows: 1,
        cols: 1,
        color: "#000000",
        textColor: "#000000",
      }),
      layerId: layer2.id,
    };
    page.tables = [table];

    // Reassign mode
    const snapshotBeforeReassign = JSON.stringify(doc);
    history.push(doc, new RemoveLayer(page.id, layer2, { deleteElements: false }));
    expect(page.layers).toEqual([layer1]);
    expect(s2.layerId).toBe(layer1.id);
    expect(table.layerId).toBe(layer1.id);

    // Refuses removing the single remaining layer
    history.push(doc, new RemoveLayer(page.id, layer1));
    expect(page.layers).toEqual([layer1]);

    history.undo(doc); // RemoveLayer(layer1) no-op
    history.undo(doc); // RemoveLayer(layer2)
    expect(JSON.stringify(doc)).toBe(snapshotBeforeReassign);

    // Delete-elements mode
    history.push(doc, new RemoveLayer(page.id, layer2, { deleteElements: true }));
    expect(page.layers).toEqual([layer1]);
    expect(page.strokes).toEqual([s1]);
    expect(page.tables).toBeUndefined();

    history.undo(doc);
    expect(JSON.stringify(doc)).toBe(snapshotBeforeReassign);
  });
});

describe("Ink Layers interactions: partial erase, duplicate, transfer, and move", () => {
  it("partial stroke erase preserves layerId on surviving pieces", () => {
    const stroke = sampleStroke("s1", "ly2");
    let seq = 1;
    const pieces = eraseCircleFromStroke(stroke, 60, 20, 10, () => `s${++seq}`);
    expect(pieces).not.toBeNull();
    expect(pieces!.length).toBe(2);
    expect(pieces![0].layerId).toBe("ly2");
    expect(pieces![1].layerId).toBe("ly2");
  });

  it("duplicatePageAfter and prepareTransfer re-mint layer ids and remap element layerId references", () => {
    const doc = emptyDocument();
    const p1 = doc.pages[0];
    p1.layers = [
      makeLayer({ id: "ly1", name: "Base" }),
      makeLayer({ id: "ly2", name: "Notes", visible: false, locked: true }),
    ];
    p1.strokes.push(sampleStroke("s1", "ly2"));
    p1.textBoxes.push(sampleTextBox("t1", "ly2"));

    const dup = duplicatePageAfter(doc, 0)!;
    expect(dup.page.layers?.map((l) => l.id)).toEqual(["ly3", "ly4"]);
    expect(dup.page.strokes[0].layerId).toBe("ly4");
    expect(dup.page.textBoxes[0].layerId).toBe("ly4");
    expect(p1.layers.map((l) => l.id)).toEqual(["ly1", "ly2"]);

    const dest = emptyDocument();
    dest.pages[0].layers = [makeLayer({ id: "ly1", name: "Existing" })];
    const transferred = prepareTransfer([p1], dest);
    expect(transferred[0].layers?.map((l) => l.id)).toEqual(["ly2", "ly3"]);
    expect(transferred[0].strokes[0].layerId).toBe("ly3");
    expect(transferred[0].textBoxes[0].layerId).toBe("ly3");
  });

  it("copyElements keeps layerId while MoveElementsToPage drops source-only layerId and restores on undo", () => {
    const doc = emptyDocument();
    const p1 = doc.pages[0];
    const p2 = blankPage("p2");
    doc.pages.push(p2);
    p1.layers = [makeLayer({ id: "ly1", name: "Base" }), makeLayer({ id: "ly2", name: "Overlay" })];
    const stroke = sampleStroke("s1", "ly2");
    p1.strokes.push(stroke);

    let seq = 10;
    const copied = copyElements(
      { strokes: [stroke], images: [], textBoxes: [] },
      {
        stroke: () => `s${++seq}`,
        image: () => `i${++seq}`,
        textBox: () => `t${++seq}`,
        table: () => `g${++seq}`,
        graph: () => `f${++seq}`,
        equation: () => `q${++seq}`,
      },
      10,
      10,
    );
    expect(copied.strokes[0].layerId).toBe("ly2");

    const before = JSON.stringify(doc);
    const move = new MoveElementsToPage(
      p1.id,
      p2.id,
      { strokes: [stroke], images: [], textBoxes: [] },
      0,
      0,
    );
    move.apply(doc);
    expect(p2.strokes[0].layerId).toBeUndefined();
    move.invert(doc);
    expect(JSON.stringify(doc)).toBe(before);
  });
});

describe("Ink Layers multi-device sync and ChangeSet", () => {
  it("mergeReload merges layers added concurrently on two devices", () => {
    const base = emptyDocument();
    base.pages[0].strokes.push(sampleStroke("s1"));

    const local = structuredClone(base);
    local.pages[0].layers = [
      makeLayer({ id: "ly1", name: "Base" }),
      makeLayer({ id: "ly2", name: "Local Layer" }),
    ];

    const remote = structuredClone(base);
    remote.pages[0].layers = [
      makeLayer({ id: "ly1", name: "Base" }),
      makeLayer({ id: "ly2", name: "Remote Layer", visible: false }),
    ];

    const merged = mergeReload(base, local, remote);
    expect(merged.doc.pages[0].layers?.length).toBe(3);
    expect(merged.doc.pages[0].layers?.map((l) => l.name)).toContain("Local Layer");
    expect(merged.doc.pages[0].layers?.map((l) => l.name)).toContain("Remote Layer");
  });

  it("DevicePagesWriter and readDevicePagesNotebook sync concurrent layer additions, orderKeys, and tombstones", () => {
    const initial = emptyDocument();
    const pageId = initial.pages[0].id;
    initial.pages[0].layers = [makeLayer({ id: "ly1", name: "Layer 1", orderKey: "a" })];
    initial.pages[0].strokes.push(sampleStroke("s1", "ly1"));
    const payload = legacyPayload(initial, "nb123456");

    const devA = "aaaa1111";
    const devB = "bbbb2222";

    // Device A opens from legacy, adds a top layer and stroke on it.
    const loadA = readDevicePagesNotebook(payload, new Map());
    const clockA = new DotClock(devA);
    attachDotClock(loadA.doc, clockA);
    const writerA = DevicePagesWriter.fromRead(devA, clockA, loadA.doc, loadA.sources, loadA.union);
    const addA = new AddLayer(pageId, { name: "From A" });
    addA.apply(loadA.doc);
    const layerA = addA.added!;
    expect(layerA.id).toMatch(/^aaaa1111\.\d+$/);
    expect(nextLayerId(loadA.doc)).toMatch(/^aaaa1111\.\d+$/);
    loadA.doc.pages[0].strokes.push(sampleStroke("aaaa1111.99", layerA.id));
    const writesA = writerA.save(loadA.doc);

    // Device B concurrently opens from legacy and adds a layer at index 0 (under ly1).
    const loadB = readDevicePagesNotebook(payload, new Map());
    const clockB = new DotClock(devB);
    attachDotClock(loadB.doc, clockB);
    const writerB = DevicePagesWriter.fromRead(devB, clockB, loadB.doc, loadB.sources, loadB.union);
    const addB = new AddLayer(pageId, { name: "Under B", at: 0 });
    addB.apply(loadB.doc);
    const layerB = addB.added!;
    const writesB = writerB.save(loadB.doc);

    // Both devices' files merge cleanly on read.
    const folder = new Map<string, string>();
    for (const w of [...writesA, ...writesB]) folder.set(w.name, w.text);
    const joined = readDevicePagesNotebook(payload, folder);
    expect(joined.syncing).toBe(false);
    const joinedLayers = joined.doc.pages[0].layers ?? [];
    expect(joinedLayers.map((l) => l.name)).toEqual(["Under B", "Layer 1", "From A"]);
    expect(joined.doc.pages[0].strokes.find((s) => s.id === "aaaa1111.99")?.layerId).toBe(
      layerA.id,
    );

    // Device B deletes layerA (tombstone) while Device A isn't writing.
    const clockB2 = new DotClock(devB);
    attachDotClock(joined.doc, clockB2);
    const writerB2 = DevicePagesWriter.fromRead(
      devB,
      clockB2,
      joined.doc,
      joined.sources,
      joined.union,
    );
    new RemoveLayer(pageId, layerA.id, { deleteElements: true }).apply(joined.doc);
    for (const w of writerB2.save(joined.doc)) folder.set(w.name, w.text);

    const afterDelete = readDevicePagesNotebook(payload, folder);
    expect((afterDelete.doc.pages[0].layers ?? []).map((l) => l.id)).toEqual([layerB.id, "ly1"]);
  });

  it("ChangeSet tracks and reverts InkLayer edits", () => {
    const doc = emptyDocument();
    doc.pages[0].layers = [makeLayer({ id: "ly1", name: "Base" })];
    const snap = snapshotPages(doc);
    new AddLayer(doc.pages[0].id, { name: "AI Notes" }).apply(doc);
    const set = diffPages(snap, doc);
    expect(set.parts.some((part) => part.kind === "element" && part.key === "layers")).toBe(true);
    const revert = revertChange(doc, [set], "undo", "Revert layer");
    expect("apply" in revert).toBe(true);
    if ("apply" in revert) revert.apply(doc);
    expect(doc.pages[0].layers?.length).toBe(1);
  });
});
