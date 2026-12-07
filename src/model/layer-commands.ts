/**
 * Undoable commands for managing {@link InkLayer}s and assigning annotative
 * elements to layers.
 *
 * Every target layer and element is held by object identity (never by id
 * alone), and every `invert()` restores exact prior values, deletions, and key
 * ordering so undo leaves the document `JSON.stringify`-identical.
 *
 * Pure: no DOM, no Obsidian.
 */

import type { Command } from "./commands";
import {
  type InkDocument,
  type InkLayer,
  type Page,
  type PageComment,
  type ShapeConnector,
  pageById,
} from "./document";
import {
  type LayerAssignable,
  defaultLayerName,
  effectiveLayerId,
  forEachLayerElement,
  layersOf,
  makeLayer,
  mergeDocAndPageLayers,
  nextLayerId,
  nextLayerName,
  normalizeLayerName,
  syncDocumentLayersToPages,
} from "./layers";
import { orderKeys } from "./order-keys";
import { type PageElements, type Removed, removeFrom, restoreTo } from "./selection-commands";
import { t } from "../i18n/translate";

/** Options for {@link AddLayer}. */
export interface AddLayerOptions {
  /** Explicit layer id; defaults to {@link nextLayerId}. */
  id?: string;
  /** Layer name; defaults to the next unused numbered name. */
  name?: string;
  /** Insertion index into `doc.layers`; defaults to the top (end). */
  at?: number;
  visible?: boolean;
  locked?: boolean;
  /**
   * When layers are absent or empty (a legacy single-layer document), seed
   * the existing content's base layer at index 0 before inserting the new layer.
   * Defaults to `true`. Pass `false` to insert only the new layer.
   */
  seedDefault?: boolean;
  /** Optional explicit id/name for the seeded base layer when `seedDefault` runs. */
  defaultLayer?: { id?: string; name?: string };
}

interface OrderKeyShot {
  layer: InkLayer;
  hadKey: boolean;
  prevKey: string | undefined;
}

interface LayerStacksShot {
  hadDocLayers: boolean;
  prevDocLayers: InkLayer[] | undefined;
  pageShots: Array<{
    page: Page;
    hadLayers: boolean;
    prevLayers: InkLayer[] | undefined;
  }>;
}

function captureStacks(doc: InkDocument): LayerStacksShot {
  return {
    hadDocLayers: "layers" in doc,
    prevDocLayers: doc.layers ? [...doc.layers] : undefined,
    pageShots: doc.pages.map((page) => ({
      page,
      hadLayers: "layers" in page,
      prevLayers: page.layers ? [...page.layers] : undefined,
    })),
  };
}

function restoreStacks(doc: InkDocument, shot: LayerStacksShot): void {
  if (shot.hadDocLayers && shot.prevDocLayers !== undefined) {
    doc.layers = shot.prevDocLayers;
  } else {
    delete doc.layers;
  }
  for (const ps of shot.pageShots) {
    if (ps.hadLayers && ps.prevLayers !== undefined) ps.page.layers = ps.prevLayers;
    else delete ps.page.layers;
  }
}

/** Seed/merge `doc.layers` from `doc.pages` if not already populated. */
function ensureDocLayersList(doc: InkDocument): InkLayer[] {
  const merged = mergeDocAndPageLayers(doc.layers ?? [], doc.pages);
  doc.layers = merged;
  return doc.layers;
}

/** Capture each layer's `orderKey` before recomputing keys via `orderKeys`. */
function snapshotOrderKeys(layers: readonly InkLayer[]): OrderKeyShot[] {
  return layers.map((layer) => ({
    layer,
    hadKey: "orderKey" in layer,
    prevKey: layer.orderKey,
  }));
}

/** Assign base-36 fractional `orderKey`s along `layers`, preserving longest increasing runs. */
function syncOrderKeys(layers: InkLayer[]): void {
  const next = orderKeys(layers.map((layer) => layer.orderKey ?? null));
  for (let i = 0; i < layers.length; i++) {
    if (layers[i].orderKey !== next[i]) layers[i].orderKey = next[i];
  }
}

/** Restore `orderKey` fields (and presence) from a snapshot taken before mutation. */
function restoreOrderKeys(shots: readonly OrderKeyShot[]): void {
  for (const { layer, hadKey, prevKey } of shots) {
    if (hadKey && prevKey !== undefined) layer.orderKey = prevKey;
    else delete layer.orderKey;
  }
}

function restoreFieldKeyOrder(target: object, order: readonly string[]): void {
  const record = target as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === order.length && keys.every((key, i) => key === order[i])) return;
  const rank = (key: string): number => {
    const i = order.indexOf(key);
    return i < 0 ? order.length : i;
  };
  const entries = Object.entries(record).sort((a, b) => rank(a[0]) - rank(b[0]));
  for (const key of keys) delete record[key];
  for (const [key, value] of entries) record[key] = value;
}

/** Collect all matching `InkLayer` references across `doc.layers` and every `page.layers`. */
function matchingLayerInstances(
  doc: InkDocument,
  pageId: string,
  target: InkLayer,
): InkLayer[] {
  const found: InkLayer[] = [];
  const seen = new Set<InkLayer>();
  const addMatch = (candidate: InkLayer): void => {
    if (seen.has(candidate)) return;
    if (candidate === target || candidate.id === target.id) {
      seen.add(candidate);
      found.push(candidate);
    }
  };
  for (const l of doc.layers ?? []) addMatch(l);
  const targetPage = pageById(doc, pageId);
  if (targetPage) {
    for (const l of targetPage.layers ?? []) addMatch(l);
  }
  for (const p of doc.pages) {
    for (const l of p.layers ?? []) addMatch(l);
  }
  return found;
}

/**
 * Add an annotation layer globally across the document (`doc.layers` synced to
 * every page in `doc.pages`). On a legacy document without explicit layers,
 * seeds the base layer unless `seedDefault: false`, and removes added lists on undo.
 */
export class AddLayer implements Command {
  readonly label = t("surface.command.addLayer");
  private stacksShot: LayerStacksShot | null = null;
  private seededLayer: InkLayer | null = null;
  private layer: InkLayer | null = null;
  private orderShots: OrderKeyShot[] = [];

  constructor(
    readonly pageId: string,
    private readonly options: AddLayerOptions = {},
  ) {}

  /** The layer inserted by this command, or `null` before first apply. */
  get added(): InkLayer | null {
    return this.layer;
  }

  /** The seeded base layer if this command initialized a legacy document, else `null`. */
  get seeded(): InkLayer | null {
    return this.seededLayer;
  }

  apply(doc: InkDocument): void {
    const page = pageById(doc, this.pageId);
    if (!page) return;
    this.stacksShot = captureStacks(doc);
    const layers = ensureDocLayersList(doc);
    this.orderShots = snapshotOrderKeys(layers);

    if (layers.length === 0 && this.options.seedDefault !== false) {
      if (!this.seededLayer) {
        const baseId = this.options.defaultLayer?.id ?? nextLayerId(doc);
        const baseName = normalizeLayerName(this.options.defaultLayer?.name, defaultLayerName());
        this.seededLayer = makeLayer({ id: baseId, name: baseName });
      }
      layers.push(this.seededLayer);
    } else {
      this.seededLayer = null;
    }

    if (!this.layer) {
      const id = this.options.id ?? nextLayerId(doc);
      const name = this.options.name
        ? normalizeLayerName(this.options.name, nextLayerName(layers))
        : nextLayerName(layers);
      this.layer = makeLayer({
        id,
        name,
        visible: this.options.visible,
        locked: this.options.locked,
      });
    }

    const at =
      this.options.at === undefined
        ? layers.length
        : Math.max(0, Math.min(layers.length, Math.trunc(this.options.at)));
    layers.splice(at, 0, this.layer);
    syncOrderKeys(layers);
    syncDocumentLayersToPages(doc);
  }

  invert(doc: InkDocument): void {
    if (!this.stacksShot || !this.layer) return;
    restoreStacks(doc, this.stacksShot);
    restoreOrderKeys(this.orderShots);
    this.orderShots = [];
    this.stacksShot = null;
  }
}

/** Options for {@link RemoveLayer}. */
export interface RemoveLayerOptions {
  /**
   * When `true`, remove all annotations on the deleted layer across all pages.
   * When `false` (default), keep annotations and reassign them to `reassignTo`
   * (or the first remaining layer).
   */
  deleteElements?: boolean;
  /** Target layer id for reassigned annotations when `deleteElements` is false. */
  reassignTo?: string;
  /** Allow deleting the last remaining InkLayer (used on docs with a Base Level). */
  allowEmpty?: boolean;
}

interface ElementLayerShot {
  element: LayerAssignable;
  hadKey: boolean;
  prevLayerId: string | undefined;
  keyOrder: string[];
}

interface RemovedPageElements {
  page: Page;
  strokes: Array<Removed<Page["strokes"][number]>>;
  images: Array<Removed<Page["images"][number]>>;
  textBoxes: Array<Removed<Page["textBoxes"][number]>>;
  tables: Array<Removed<NonNullable<Page["tables"]>[number]>>;
  graphs: Array<Removed<NonNullable<Page["graphs"]>[number]>>;
  equations: Array<Removed<NonNullable<Page["equations"]>[number]>>;
  connectors: Array<Removed<ShapeConnector>>;
  comments: Array<Removed<PageComment>>;
  pageFields: Partial<Pick<Page, "tables" | "graphs" | "equations" | "connectors" | "comments">>;
  hadOptionalKeys: {
    tables: boolean;
    graphs: boolean;
    equations: boolean;
    connectors: boolean;
    comments: boolean;
  };
}

/**
 * Remove an annotation layer globally across the document (requires at least
 * 2 layers unless `allowEmpty` is set for Base-Level documents).
 *
 * Elements on the removed layer across all pages are either deleted
 * (`deleteElements: true`) or reassigned to another surviving layer, with exact undo.
 */
export class RemoveLayer implements Command {
  readonly label = t("surface.command.removeLayer");
  private stacksShot: LayerStacksShot | null = null;
  private removedLayer: InkLayer | null = null;
  private reassigned: ElementLayerShot[] = [];
  private removedByPage: RemovedPageElements[] = [];

  constructor(
    readonly pageId: string,
    private readonly target: InkLayer | string,
    private readonly options: RemoveLayerOptions = {},
  ) {}

  apply(doc: InkDocument): void {
    this.stacksShot = null;
    this.removedLayer = null;
    this.reassigned = [];
    this.removedByPage = [];

    const page = pageById(doc, this.pageId);
    if (!page) return;
    const preShot = captureStacks(doc);
    const layers = ensureDocLayersList(doc);
    const minLayers = this.options.allowEmpty ? 0 : 1;
    if (layers.length <= minLayers) {
      restoreStacks(doc, preShot);
      return;
    }

    const targetIdLookup = typeof this.target === "string" ? this.target : this.target.id;
    let index = typeof this.target === "string" ? -1 : layers.indexOf(this.target);
    if (index < 0) index = layers.findIndex((l) => l.id === targetIdLookup);
    if (index < 0) {
      restoreStacks(doc, preShot);
      return;
    }

    this.stacksShot = preShot;
    const layer = layers[index];
    const remaining = layers.filter((_, i) => i !== index);
    const fallbackId = remaining[0]?.id;
    const requestedTarget = this.options.reassignTo;
    const targetId =
      requestedTarget !== undefined && remaining.some((l) => l.id === requestedTarget)
        ? requestedTarget
        : fallbackId;

    for (const p of doc.pages) {
      if (this.options.deleteElements || !targetId) {
        const isOnLayer = (el: LayerAssignable): boolean => effectiveLayerId(p, el, doc) === layer.id;
        const hadOptionalKeys = {
          tables: "tables" in p,
          graphs: "graphs" in p,
          equations: "equations" in p,
          connectors: "connectors" in p,
          comments: "comments" in p,
        };
        const pageFields: RemovedPageElements["pageFields"] = {
          tables: p.tables,
          graphs: p.graphs,
          equations: p.equations,
          connectors: p.connectors,
          comments: p.comments,
        };
        const strokes = removeFrom(p.strokes, p.strokes.filter(isOnLayer));
        const images = removeFrom(p.images, p.images.filter(isOnLayer));
        const textBoxes = removeFrom(p.textBoxes, p.textBoxes.filter(isOnLayer));
        const tables = p.tables ? removeFrom(p.tables, p.tables.filter(isOnLayer)) : [];
        const graphs = p.graphs ? removeFrom(p.graphs, p.graphs.filter(isOnLayer)) : [];
        const equations = p.equations ? removeFrom(p.equations, p.equations.filter(isOnLayer)) : [];
        const connectors = p.connectors
          ? removeFrom(p.connectors, p.connectors.filter(isOnLayer))
          : [];
        const comments = p.comments ? removeFrom(p.comments, p.comments.filter(isOnLayer)) : [];

        if (p.tables && p.tables.length === 0) delete p.tables;
        if (p.graphs && p.graphs.length === 0) delete p.graphs;
        if (p.equations && p.equations.length === 0) delete p.equations;
        if (p.connectors && p.connectors.length === 0) delete p.connectors;
        if (p.comments && p.comments.length === 0) delete p.comments;

        if (
          strokes.length ||
          images.length ||
          textBoxes.length ||
          tables.length ||
          graphs.length ||
          equations.length ||
          connectors.length ||
          comments.length
        ) {
          this.removedByPage.push({
            page: p,
            strokes,
            images,
            textBoxes,
            tables,
            graphs,
            equations,
            connectors,
            comments,
            pageFields,
            hadOptionalKeys,
          });
        }
      } else {
        forEachLayerElement(p, (element) => {
          const currentEffective = effectiveLayerId(p, element, doc);
          if (currentEffective !== layer.id) return;
          const shot: ElementLayerShot = {
            element,
            hadKey: "layerId" in element,
            prevLayerId: element.layerId,
            keyOrder: Object.keys(element),
          };
          if (targetId === fallbackId && element.layerId === undefined) return;
          this.reassigned.push(shot);
          element.layerId = targetId;
        });
      }
    }

    layers.splice(index, 1);
    syncDocumentLayersToPages(doc);
    this.removedLayer = layer;
  }

  invert(doc: InkDocument): void {
    if (!this.stacksShot || !this.removedLayer) return;
    restoreStacks(doc, this.stacksShot);

    for (const removed of this.removedByPage) {
      const {
        page: p,
        strokes,
        images,
        textBoxes,
        tables,
        graphs,
        equations,
        connectors,
        comments,
        pageFields,
        hadOptionalKeys,
      } = removed;
      restoreTo(p.strokes, strokes);
      restoreTo(p.images, images);
      restoreTo(p.textBoxes, textBoxes);
      const restoreOptional = <T>(
        key: "tables" | "graphs" | "equations" | "connectors" | "comments",
        wasPresent: boolean,
        prevArray: T[] | undefined,
        items: ReadonlyArray<Removed<T>>,
      ): void => {
        if (!wasPresent) {
          delete p[key];
          return;
        }
        const list = (p[key] as T[] | undefined) ?? prevArray ?? [];
        if (!p[key]) (p as unknown as Record<string, unknown>)[key] = list;
        restoreTo(list, items);
      };
      restoreOptional("tables", hadOptionalKeys.tables, pageFields.tables, tables);
      restoreOptional("graphs", hadOptionalKeys.graphs, pageFields.graphs, graphs);
      restoreOptional("equations", hadOptionalKeys.equations, pageFields.equations, equations);
      restoreOptional("connectors", hadOptionalKeys.connectors, pageFields.connectors, connectors);
      restoreOptional("comments", hadOptionalKeys.comments, pageFields.comments, comments);
    }

    for (const shot of this.reassigned) {
      if (shot.hadKey && shot.prevLayerId !== undefined) {
        shot.element.layerId = shot.prevLayerId;
      } else {
        delete shot.element.layerId;
      }
      restoreFieldKeyOrder(shot.element, shot.keyOrder);
    }

    this.stacksShot = null;
    this.removedLayer = null;
    this.reassigned = [];
    this.removedByPage = [];
  }
}

/** Rename an {@link InkLayer} globally across the document. */
export class RenameLayer implements Command {
  readonly label = t("surface.command.renameLayer");
  private shots: Array<{ layer: InkLayer; prevName: string }> = [];
  private readonly nextName: string;

  constructor(
    readonly pageId: string,
    private readonly layer: InkLayer,
    name: string,
  ) {
    this.nextName = normalizeLayerName(name, "");
  }

  apply(doc: InkDocument): void {
    this.shots = [];
    if (!this.nextName) return;
    const targets = matchingLayerInstances(doc, this.pageId, this.layer);
    for (const item of targets) {
      if (item.name === this.nextName) continue;
      this.shots.push({ layer: item, prevName: item.name });
      item.name = this.nextName;
    }
  }

  invert(): void {
    for (const shot of this.shots) shot.layer.name = shot.prevName;
    this.shots = [];
  }
}

/** Toggle or set an {@link InkLayer}'s visibility globally across the document. */
export class SetLayerVisibility implements Command {
  readonly label: string;
  private shots: Array<{ layer: InkLayer; prevVisible: boolean }> = [];

  constructor(
    readonly pageId: string,
    private readonly layer: InkLayer,
    private readonly visible: boolean,
  ) {
    this.label = visible ? t("surface.command.showLayer") : t("surface.command.hideLayer");
  }

  apply(doc: InkDocument): void {
    this.shots = [];
    const targets = matchingLayerInstances(doc, this.pageId, this.layer);
    for (const item of targets) {
      if (item.visible === this.visible) continue;
      this.shots.push({ layer: item, prevVisible: item.visible });
      item.visible = this.visible;
    }
  }

  invert(): void {
    for (const shot of this.shots) shot.layer.visible = shot.prevVisible;
    this.shots = [];
  }
}

/** Lock or unlock an {@link InkLayer} globally across the document. */
export class SetLayerLocked implements Command {
  readonly label: string;
  private shots: Array<{ layer: InkLayer; prevLocked: boolean }> = [];

  constructor(
    readonly pageId: string,
    private readonly layer: InkLayer,
    private readonly locked: boolean,
  ) {
    this.label = locked ? t("surface.command.lockLayer") : t("surface.command.unlockLayer");
  }

  apply(doc: InkDocument): void {
    this.shots = [];
    const targets = matchingLayerInstances(doc, this.pageId, this.layer);
    for (const item of targets) {
      if (item.locked === this.locked) continue;
      this.shots.push({ layer: item, prevLocked: item.locked });
      item.locked = this.locked;
    }
  }

  invert(): void {
    for (const shot of this.shots) shot.layer.locked = shot.prevLocked;
    this.shots = [];
  }
}

/**
 * Move an {@link InkLayer} from index `from` to index `to` within `doc.layers`
 * (synced across all pages). Updates base-36 fractional `orderKey`s for
 * deterministic multi-device sync, and restores exact order & keys on undo.
 */
export class ReorderLayer implements Command {
  readonly label = t("surface.command.reorderLayer");
  private moved: { stacksShot: LayerStacksShot; orderShots: OrderKeyShot[] } | null = null;

  constructor(
    readonly pageId: string,
    private readonly from: number,
    private readonly to: number,
  ) {}

  apply(doc: InkDocument): void {
    this.moved = null;
    if (!pageById(doc, this.pageId)) return;
    const stacksShot = captureStacks(doc);
    const layers = ensureDocLayersList(doc);
    if (layers.length <= 1) {
      restoreStacks(doc, stacksShot);
      return;
    }
    const last = layers.length - 1;
    if (this.from === this.to || this.from < 0 || this.to < 0 || this.from > last || this.to > last) {
      restoreStacks(doc, stacksShot);
      return;
    }

    const orderShots = snapshotOrderKeys(layers);
    const [layer] = layers.splice(this.from, 1);
    layers.splice(this.to, 0, layer);
    syncOrderKeys(layers);
    syncDocumentLayersToPages(doc);
    this.moved = { stacksShot, orderShots };
  }

  invert(doc: InkDocument): void {
    if (!this.moved) return;
    restoreStacks(doc, this.moved.stacksShot);
    restoreOrderKeys(this.moved.orderShots);
    this.moved = null;
  }
}

/** Elements assignable to an annotation layer in one step. */
export type AssignableElements = Partial<PageElements> & {
  connectors?: readonly ShapeConnector[];
  comments?: readonly PageComment[];
};

/**
 * Assign a set of annotative elements on `pageId` to `layerId` (or `undefined`
 * to clear explicit assignment and fall back to the base layer).
 *
 * Elements are resolved by object identity, and undo restores each element's
 * exact prior `layerId` presence and key order.
 */
export class AssignElementsToLayer implements Command {
  readonly label = t("surface.command.assignLayer");
  private shots: ElementLayerShot[] = [];

  constructor(
    readonly pageId: string,
    private readonly elements: AssignableElements,
    private readonly layerId: string | undefined,
  ) {}

  apply(doc: InkDocument): void {
    this.shots = [];
    const page = pageById(doc, this.pageId);
    if (!page) return;
    if (
      this.layerId !== undefined &&
      !layersOf(page, doc).some((layer) => layer.id === this.layerId)
    ) {
      return;
    }

    const targets = new Set<LayerAssignable>();
    const collect = <T extends LayerAssignable>(
      pageList: readonly T[] | undefined,
      wanted: readonly T[] | undefined,
    ): void => {
      if (!pageList || !wanted?.length) return;
      const onPage = new Set(pageList);
      for (const item of wanted) {
        if (onPage.has(item)) targets.add(item);
      }
    };

    collect(page.strokes, this.elements.strokes);
    collect(page.images, this.elements.images);
    collect(page.textBoxes, this.elements.textBoxes);
    collect(page.tables, this.elements.tables);
    collect(page.graphs, this.elements.graphs);
    collect(page.equations, this.elements.equations);
    collect(page.connectors, this.elements.connectors);
    collect(page.comments, this.elements.comments);

    for (const element of targets) {
      if (element.layerId === this.layerId) continue;
      this.shots.push({
        element,
        hadKey: "layerId" in element,
        prevLayerId: element.layerId,
        keyOrder: Object.keys(element),
      });
      if (this.layerId === undefined) delete element.layerId;
      else element.layerId = this.layerId;
    }
  }

  invert(doc: InkDocument): void {
    if (this.shots.length === 0 || !pageById(doc, this.pageId)) return;
    for (const shot of this.shots) {
      if (shot.hadKey && shot.prevLayerId !== undefined) {
        shot.element.layerId = shot.prevLayerId;
      } else {
        delete shot.element.layerId;
      }
      restoreFieldKeyOrder(shot.element, shot.keyOrder);
    }
    this.shots = [];
  }
}
