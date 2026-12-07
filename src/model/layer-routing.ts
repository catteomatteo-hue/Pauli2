/**
 * Pure smart Apple Pencil routing & per-layer visibility/lock helpers (`Fase 2`).
 *
 * Rules:
 * - A document has an immutable Base Level (`"base"`) below zero or more `InkLayer`s.
 * - Apple Pencil (`pointerType === "pen"`) NEVER writes on Base Level:
 *   - 0 Ink Layers -> auto-create first InkLayer, activate it, draw immediately.
 *   - >=1 Ink Layers while Base Level is active -> auto-switch to first unlocked
 *     InkLayer above Base Level (without creating a new layer) and draw immediately.
 *   - Selected InkLayer locked -> refuse destructive stroke/edit cleanly.
 *
 * Pure: no DOM, no Obsidian.
 */

import type { InkDocument, InkLayer, Page, PrimaryDocumentKind } from "./document";
import { type LayerAssignable, isLayerLocked, isLayerVisible } from "./layers";
import { effectiveDocumentKind, isReflowableKind } from "./primary-content";

/** Active target in the Layers panel: `"base"` for Livello Base, or an `InkLayer.id`. */
export type ActiveLayerTarget = "base" | (string & Record<never, never>);

export type PenTargetResolution =
  | { action: "create-first" }
  | { action: "switch"; layerId: string }
  | { action: "keep"; layerId: string }
  | { action: "locked"; layerId?: string }
  | { action: "legacy" };

/** Whether the Base Level is a document format that starts at 0 Ink Layers and auto-seeds on pen. */
export function autoSeedsInkLayer(
  doc: Pick<InkDocument, "contentKind" | "primarySource" | "pages">,
  activeTarget: ActiveLayerTarget,
): boolean {
  if (activeTarget === "base") return true;
  if (doc.contentKind !== undefined) return true;
  const kind: PrimaryDocumentKind = effectiveDocumentKind(doc);
  return isReflowableKind(kind) || kind === "imported-pdf";
}

/**
 * Determine which layer an incoming Apple Pencil (`pointerType === "pen"`)
 * gesture should write to on `page`.
 */
export function resolvePenTargetLayer(
  page: Pick<Page, "layers">,
  activeTarget: ActiveLayerTarget,
  options: { autoSeedOnZero?: boolean; doc?: Pick<InkDocument, "layers"> } = {},
): PenTargetResolution {
  const layers =
    options.doc?.layers && options.doc.layers.length > 0 ? options.doc.layers : page.layers;
  if (!layers || layers.length === 0) {
    return options.autoSeedOnZero !== false ? { action: "create-first" } : { action: "legacy" };
  }

  if (activeTarget !== "base") {
    const selected = layers.find((layer) => layer.id === activeTarget);
    if (selected) {
      return selected.locked
        ? { action: "locked", layerId: selected.id }
        : { action: "keep", layerId: selected.id };
    }
  }

  // Base Level active (or target id missing): pick the first unlocked InkLayer above Base Level.
  const firstUnlocked = layers.find((layer) => !layer.locked);
  if (firstUnlocked) {
    return { action: "switch", layerId: firstUnlocked.id };
  }
  return { action: "locked" };
}

/** First unlocked `InkLayer` on `doc` or `page`, or `null` when none exist / all are locked. */
export function firstUnlockedLayer(
  page: Pick<Page, "layers">,
  doc?: Pick<InkDocument, "layers">,
): InkLayer | null {
  const layers = doc?.layers && doc.layers.length > 0 ? doc.layers : page.layers;
  return layers?.find((layer) => !layer.locked) ?? null;
}

/** Whether `element` is on a visible `InkLayer` (or legacy implicit layer). */
export function isElementVisibleOnLayer(
  page: Pick<Page, "layers">,
  element: Pick<LayerAssignable, "layerId">,
  doc?: Pick<InkDocument, "layers">,
): boolean {
  const layers = doc?.layers && doc.layers.length > 0 ? doc.layers : page.layers;
  if (!layers || layers.length === 0) return true;
  return isLayerVisible(page, element, doc);
}

/** Whether `element` belongs to a locked `InkLayer`. */
export function isElementLockedOnLayer(
  page: Pick<Page, "layers">,
  element: Pick<LayerAssignable, "layerId">,
  doc?: Pick<InkDocument, "layers">,
): boolean {
  const layers = doc?.layers && doc.layers.length > 0 ? doc.layers : page.layers;
  if (!layers || layers.length === 0) return false;
  return isLayerLocked(page, element, doc);
}

/** Whether the active target points to a locked InkLayer (or Base Level when non-ink drawing is targeted). */
export function activeInkLayerOf(
  page: Pick<Page, "layers">,
  activeTarget: ActiveLayerTarget,
  doc?: Pick<InkDocument, "layers">,
): InkLayer | null {
  const layers = doc?.layers && doc.layers.length > 0 ? doc.layers : page.layers;
  if (!layers || layers.length === 0) return null;
  if (activeTarget === "base") return null;
  return layers.find((layer) => layer.id === activeTarget) ?? layers[0] ?? null;
}

/** Pick the initial active layer target when opening `doc` at `pageIndex`. */
export function defaultActiveTarget(doc: InkDocument, pageIndex = 0): ActiveLayerTarget {
  const page = doc.pages[pageIndex] ?? doc.pages[0];
  if (!page) return "base";
  const layers = doc.layers && doc.layers.length > 0 ? doc.layers : page.layers;
  if (layers && layers.length > 0) {
    return firstUnlockedLayer(page, doc)?.id ?? layers[0].id;
  }
  const kind = effectiveDocumentKind(doc);
  if (isReflowableKind(kind) || kind === "imported-pdf") {
    return "base";
  }
  return "base";
}

/**
 * Keep `current` valid when switching to `page` or after an undo/redo/command
 * changed `doc.layers` / `page.layers`. Preserves `"base"` and existing layer ids.
 */
export function normalizeActiveTarget(
  page: Pick<Page, "layers"> | null | undefined,
  current: ActiveLayerTarget,
  doc?: Pick<InkDocument, "layers">,
): ActiveLayerTarget {
  if (current === "base") return "base";
  const layers = doc?.layers && doc.layers.length > 0 ? doc.layers : page?.layers;
  if (!layers || layers.length === 0) return "base";
  if (layers.some((layer) => layer.id === current)) return current;
  return firstUnlockedLayer(page ?? {}, doc)?.id ?? layers[0].id;
}

/** Resolve the `InkLayer.id` to stamp onto new annotations on `page`, if any. */
export function resolvedLayerId(
  page: Pick<Page, "layers">,
  activeTarget: ActiveLayerTarget,
  doc?: Pick<InkDocument, "layers">,
): string | undefined {
  const layers = doc?.layers && doc.layers.length > 0 ? doc.layers : page.layers;
  if (!layers || layers.length === 0) return undefined;
  return (
    activeInkLayerOf(page, activeTarget, doc)?.id ??
    firstUnlockedLayer(page, doc)?.id ??
    layers[0].id
  );
}

/** Stamp `layerId` onto a newly created annotation element when `doc` or `page` uses explicit layers. */
export function stampActiveLayer<T extends LayerAssignable>(
  page: Pick<Page, "layers">,
  element: T,
  activeLayerId: string | undefined,
  doc?: Pick<InkDocument, "layers">,
): T {
  const layers = doc?.layers && doc.layers.length > 0 ? doc.layers : page.layers;
  if (!layers || layers.length === 0) return element;
  const resolved =
    activeLayerId && layers.some((layer) => layer.id === activeLayerId)
      ? activeLayerId
      : layers[0].id;
  element.layerId = resolved;
  return element;
}
