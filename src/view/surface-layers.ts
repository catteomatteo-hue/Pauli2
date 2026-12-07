/**
 * Surface-level InkLayer routing, stamping, visibility, and lock helpers (`Fase 2`).
 *
 * Keeps `src/view/ink-surface.ts` lean and within its file-size budget while
 * enforcing:
 * - Smart Apple Pencil auto-create / auto-switch above Livello Base
 * - Automatic `layerId` stamping on every newly created annotation element
 * - Strict protection of locked `InkLayer`s against edits, erases, or moves
 */

import { Notice } from "obsidian";
import type { InkDocument, Page } from "../model/document";
import { isPageAnnotationEmpty } from "../model/flow-pagination";
import { AddLayer } from "../model/layer-commands";
import {
  type ActiveLayerTarget,
  activeInkLayerOf,
  autoSeedsInkLayer,
  defaultActiveTarget,
  firstUnlockedLayer,
  isElementLockedOnLayer,
  isElementVisibleOnLayer,
  normalizeActiveTarget,
  resolvePenTargetLayer,
  resolvedLayerId,
  stampActiveLayer,
} from "../model/layer-routing";
import type { LayerAssignable } from "../model/layers";
import type { ElementLists } from "../model/selection-commands";
import { t } from "../i18n/translate";

export {
  type ActiveLayerTarget,
  activeInkLayerOf,
  autoSeedsInkLayer,
  defaultActiveTarget,
  firstUnlockedLayer,
  isElementLockedOnLayer,
  isElementVisibleOnLayer,
  normalizeActiveTarget,
  resolvedLayerId,
};

/** Stamp `layerId` onto `element` when `doc` or `page` has explicit `InkLayer`s. */
export function stampElementLayer<T extends LayerAssignable>(
  page: Pick<Page, "layers">,
  element: T,
  activeTarget: ActiveLayerTarget,
  doc?: Pick<InkDocument, "layers">,
): T {
  return stampActiveLayer(page, element, resolvedLayerId(page, activeTarget, doc), doc);
}

/** Filter out any element residing on a locked `InkLayer` on `page`. */
export function filterUnlockedSelection(
  page: Page,
  lists: ElementLists,
  doc?: Pick<InkDocument, "layers">,
): ElementLists {
  return {
    strokes: lists.strokes.filter((s) => !isElementLockedOnLayer(page, s, doc)),
    images: lists.images.filter((img) => !isElementLockedOnLayer(page, img, doc)),
    textBoxes: lists.textBoxes.filter((tb) => !isElementLockedOnLayer(page, tb, doc)),
    tables: (lists.tables ?? []).filter((tbl) => !isElementLockedOnLayer(page, tbl, doc)),
    graphs: (lists.graphs ?? []).filter((g) => !isElementLockedOnLayer(page, g, doc)),
    equations: (lists.equations ?? []).filter((eq) => !isElementLockedOnLayer(page, eq, doc)),
  };
}

/**
 * Ensure `page` has an unlocked active `InkLayer` ready before a drawing or
 * annotation-creation gesture runs.
 *
 * Returns `{ allowed, nextTarget, created }` where `created` is an `AddLayer`
 * command already pushed to `pushLayer` when the first Ink Layer was auto-seeded.
 */
export function ensureWritableInkLayer(options: {
  doc: InkDocument;
  page: Page;
  activeTarget: ActiveLayerTarget;
  isPen?: boolean;
  pushLayer: (cmd: AddLayer) => void;
}): { allowed: boolean; nextTarget: ActiveLayerTarget; changed: boolean } {
  const { doc, page, activeTarget, pushLayer } = options;

  // Strict separation: NO drawing or annotation element may ever land on Base Level.
  // When `"base"` is active on multi-level/PDF documents, automatically route to
  // an unlocked InkLayer (seeding `Livello 1` if none exist).
  const autoSeed = autoSeedsInkLayer(doc, activeTarget);

  const resolution = resolvePenTargetLayer(page, activeTarget, { autoSeedOnZero: autoSeed, doc });

  if (resolution.action === "create-first") {
    const hasAnyLayers =
      (doc.layers && doc.layers.length > 0) ||
      doc.pages.some((p) => p.layers && p.layers.length > 0);
    const hasAnyAnnotations =
      !isPageAnnotationEmpty(page) || doc.pages.some((p) => !isPageAnnotationEmpty(p));
    const seedDefault = hasAnyAnnotations && !hasAnyLayers;
    const cmd = new AddLayer(page.id, { seedDefault });
    pushLayer(cmd);
    const nextId = cmd.added?.id;
    return {
      allowed: true,
      nextTarget: nextId ?? activeTarget,
      changed: nextId !== undefined && nextId !== activeTarget,
    };
  }

  if (resolution.action === "switch") {
    return {
      allowed: true,
      nextTarget: resolution.layerId,
      changed: resolution.layerId !== activeTarget,
    };
  }

  if (resolution.action === "keep" || resolution.action === "legacy") {
    return { allowed: true, nextTarget: activeTarget, changed: false };
  }

  new Notice(t("view.layers.lockedNotice"));
  return { allowed: false, nextTarget: activeTarget, changed: false };
}
