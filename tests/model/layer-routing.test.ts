import { describe, expect, it } from "vitest";
import { blankPage, emptyDocument } from "../../src/model/document";
import { isHiddenDevicePagesPath } from "../../src/model/device-pages";
import { makeLayer } from "../../src/model/layers";
import {
  activeInkLayerOf,
  autoSeedsInkLayer,
  firstUnlockedLayer,
  isElementLockedOnLayer,
  isElementVisibleOnLayer,
  resolvePenTargetLayer,
  stampActiveLayer,
} from "../../src/model/layer-routing";
import { createPrimarySource } from "../../src/model/primary-content";
import { isPenOptionsPersistent, tucksOnWrite } from "../../src/view/tool-return";

describe("Smart Apple Pencil routing & Ink Layer guards", () => {
  it("auto-creates first Ink Layer when a page has 0 layers and auto-seeds", () => {
    const mdDoc = emptyDocument();
    mdDoc.contentKind = "markdown";
    mdDoc.primarySource = createPrimarySource("markdown", "# Title");
    const page = mdDoc.pages[0];

    expect(autoSeedsInkLayer(mdDoc, "base")).toBe(true);
    expect(resolvePenTargetLayer(page, "base")).toEqual({ action: "create-first" });
    expect(resolvePenTargetLayer(page, "base", { autoSeedOnZero: false })).toEqual({
      action: "legacy",
    });
  });

  it("auto-switches from Base Level to an existing unlocked Ink Layer without duplicating layers", () => {
    const page = blankPage("p1");
    page.layers = [
      makeLayer({ id: "ly1", name: "Locked Layer", locked: true }),
      makeLayer({ id: "ly2", name: "Ink 2", locked: false }),
    ];

    expect(resolvePenTargetLayer(page, "base")).toEqual({
      action: "switch",
      layerId: "ly2",
    });
    expect(resolvePenTargetLayer(page, "ly2")).toEqual({
      action: "keep",
      layerId: "ly2",
    });
    expect(resolvePenTargetLayer(page, "ly1")).toEqual({
      action: "locked",
      layerId: "ly1",
    });

    page.layers[1].locked = true;
    expect(resolvePenTargetLayer(page, "base")).toEqual({ action: "locked" });
    expect(firstUnlockedLayer(page)).toBeNull();
  });

  it("stamps layerId cleanly and resolves visibility and lock flags for all elements", () => {
    const page = blankPage("p1");
    page.layers = [
      makeLayer({ id: "ly1", name: "Visible", visible: true, locked: false }),
      makeLayer({ id: "ly2", name: "Hidden Locked", visible: false, locked: true }),
    ];

    expect(activeInkLayerOf(page, "base")).toBeNull();
    expect(activeInkLayerOf(page, "ly1")?.id).toBe("ly1");

    const elem: { id: string; layerId?: string } = { id: "tb1" };
    stampActiveLayer(page, elem, "ly2");
    expect(elem.layerId).toBe("ly2");
    expect(isElementVisibleOnLayer(page, elem)).toBe(false);
    expect(isElementLockedOnLayer(page, elem)).toBe(true);

    const visibleElem: { id: string; layerId?: string } = { id: "st1" };
    stampActiveLayer(page, visibleElem, "ly1");
    expect(visibleElem.layerId).toBe("ly1");
    expect(isElementVisibleOnLayer(page, visibleElem)).toBe(true);
    expect(isElementLockedOnLayer(page, visibleElem)).toBe(false);

    // Unknown layerId falls back to first explicit layer
    const fallbackElem: { id: string; layerId?: string } = { id: "st2" };
    stampActiveLayer(page, fallbackElem, "missing");
    expect(fallbackElem.layerId).toBe("ly1");
  });
});

describe("Hidden device-pages storage & persistent pen sub-toolbar", () => {
  it("hides Pages/<notebookId> device-pages directories and fragment files from library listings", () => {
    expect(isHiddenDevicePagesPath("Notes/Pages/n7k2q9ab/_meta.ab12cd34.md")).toBe(true);
    expect(isHiddenDevicePagesPath("Notes/Pages/n7k2q9ab/p1.ab12cd34.md")).toBe(true);
    expect(isHiddenDevicePagesPath("Notes/Pages/n7k2q9ab")).toBe(true);
    expect(isHiddenDevicePagesPath("Notes/Pages")).toBe(true);
    expect(isHiddenDevicePagesPath("Notes/Pages/CourseNotes.md")).toBe(false);
    expect(isHiddenDevicePagesPath("Notes/Algebra.notebook")).toBe(false);
    expect(isHiddenDevicePagesPath("Notes/Geometry.md")).toBe(false);
  });

  it("keeps Pen and Highlighter sub-toolbars persistently open during writing", () => {
    expect(isPenOptionsPersistent("pen")).toBe(true);
    expect(isPenOptionsPersistent("highlighter")).toBe(true);
    expect(isPenOptionsPersistent("eraser")).toBe(false);

    expect(tucksOnWrite("until-tap", "pen", false)).toBe(false);
    expect(tucksOnWrite("until-lift", "highlighter", false)).toBe(false);
    expect(tucksOnWrite("until-tap", "eraser", false)).toBe(true);
  });
});
