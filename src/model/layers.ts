/**
 * Independent persistent annotation layers (`InkLayer`) per page.
 *
 * A legacy FineNotes page has `layers === undefined` and elements with
 * `layerId === undefined`. Reading such a page through {@link layersOf} and
 * {@link effectiveLayerId} projects a non-mutating default layer without
 * touching the document, so legacy files open and re-save byte-identically.
 *
 * Pure: no DOM, no Obsidian.
 */

import { mintedId } from "./dot-ids";
import type {
  EquationElement,
  GraphElement,
  ImageElement,
  InkDocument,
  InkLayer,
  Page,
  PageComment,
  ShapeConnector,
  Stroke,
  TableElement,
  TextBoxElement,
} from "./document";
import { t } from "../i18n/translate";

/** Virtual default layer id when a legacy page defines no explicit `layers`. */
export const DEFAULT_LAYER_ID = "ly1";

/** Maximum length kept for a layer name; longer names are trimmed to fit. */
export const MAX_LAYER_NAME_LENGTH = 80;

/** An element on a page that may be assigned to an {@link InkLayer}. */
export type LayerAssignable =
  | Stroke
  | ImageElement
  | TextBoxElement
  | TableElement
  | GraphElement
  | EquationElement
  | ShapeConnector
  | PageComment;

/** Lists on a {@link Page} whose items support `layerId`. */
export const LAYER_ELEMENT_LISTS = [
  "strokes",
  "images",
  "textBoxes",
  "tables",
  "graphs",
  "equations",
  "connectors",
  "comments",
] as const;

export type LayerElementKind = (typeof LAYER_ELEMENT_LISTS)[number];

/** Every element group on a page filtered to a single layer. */
export interface LayerElements {
  strokes: Stroke[];
  images: ImageElement[];
  textBoxes: TextBoxElement[];
  tables: TableElement[];
  graphs: GraphElement[];
  equations: EquationElement[];
  connectors: ShapeConnector[];
  comments: PageComment[];
}

/** Localized default name for a page's first annotation layer. */
export function defaultLayerName(): string {
  return t("surface.layer.default");
}

/** Next numbered layer name (`Layer 2`, `Layer 3`, …) unused on `layers`. */
export function nextLayerName(layers: readonly InkLayer[]): string {
  const taken = new Set(layers.map((layer) => layer.name.trim().toLowerCase()));
  for (let n = 1; n <= layers.length + 2; n++) {
    const candidate = n === 1 ? defaultLayerName() : t("surface.layer.numbered", { n: String(n) });
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return t("surface.layer.numbered", { n: String(layers.length + 1) });
}

/** Next free layer id in `doc`: a dot when `doc` has a {@link DotClock}, else `ly<N>`. */
export function nextLayerId(doc: InkDocument): string {
  const minted = mintedId(doc);
  if (minted) return minted;
  let max = 0;
  const scanList = (layers?: readonly InkLayer[]): void => {
    for (const layer of layers ?? []) {
      const match = /^ly(\d+)$/.exec(layer.id);
      if (match) max = Math.max(max, Number(match[1]));
    }
  };
  scanList(doc.layers);
  const scan = (pages: readonly Page[]): void => {
    for (const page of pages) scanList(page.layers);
  };
  scan(doc.pages);
  for (const beside of doc.beside ?? []) scan(beside.marks);
  return `ly${max + 1}`;
}

/** Create a new normalized {@link InkLayer}. */
export function makeLayer(spec: {
  id: string;
  name?: string;
  visible?: boolean;
  locked?: boolean;
  orderKey?: string;
}): InkLayer {
  const layer: InkLayer = {
    id: spec.id,
    name: normalizeLayerName(spec.name),
    visible: spec.visible !== false,
    locked: spec.locked === true,
  };
  if (isValidOrderKey(spec.orderKey)) layer.orderKey = spec.orderKey;
  return layer;
}

/** Clean a layer name: single line, trimmed, bounded; falls back when blank. */
export function normalizeLayerName(raw: unknown, fallback = defaultLayerName()): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, MAX_LAYER_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Base-36 order key check (matches `model/order-keys.ts`: never empty, never ends in "0"). */
export function isValidOrderKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    /^[0-9a-z]+$/.test(value) &&
    !value.endsWith("0")
  );
}

/** Safe optional `layerId` read from disk: non-empty string or `undefined`. */
export function readLayerId(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

/** Normalize one stored layer object, or `null` if it is not an object. */
export function normalizeLayer(
  raw: unknown,
  mintId: () => string,
  fallbackName?: string,
): InkLayer | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" && r.id.length > 0 ? r.id : mintId();
  const layer: InkLayer = {
    id,
    name: normalizeLayerName(r.name, fallbackName),
    visible: r.visible !== false,
    locked: r.locked === true,
  };
  if (isValidOrderKey(r.orderKey)) layer.orderKey = r.orderKey;
  return layer;
}

/** Normalize a stored `layers` array, dropping invalid entries and duplicate ids. */
export function normalizeLayers(
  raw: unknown,
  mintId: () => string,
  seen: Set<string> = new Set(),
): InkLayer[] {
  if (!Array.isArray(raw)) return [];
  const out: InkLayer[] = [];
  for (const item of raw) {
    const tentativeName = t("surface.layer.numbered", { n: String(out.length + 1) });
    const fallbackName = out.length === 0 ? defaultLayerName() : tentativeName;
    const layer = normalizeLayer(item, mintId, fallbackName);
    if (!layer || seen.has(layer.id)) continue;
    seen.add(layer.id);
    out.push(layer);
  }
  return out;
}

/** Whether `page` (or its parent `doc`) carries explicit persisted layers. */
export function hasExplicitLayers(
  page: Pick<Page, "layers">,
  doc?: Pick<InkDocument, "layers">,
): boolean {
  return (
    (Array.isArray(doc?.layers) && doc.layers.length > 0) ||
    (Array.isArray(page.layers) && page.layers.length > 0)
  );
}

/**
 * Annotation layers in bottom-to-top order, preferring document-wide `doc.layers`
 * when present, else `page.layers`, else a fresh virtual default layer without
 * mutating `page` or `doc`.
 */
export function layersOf(
  page: Pick<Page, "layers">,
  doc?: Pick<InkDocument, "layers">,
): InkLayer[] {
  if (doc?.layers && doc.layers.length > 0) return doc.layers;
  if (page.layers && page.layers.length > 0) return page.layers;
  return [{ id: DEFAULT_LAYER_ID, name: defaultLayerName(), visible: true, locked: false }];
}

/** Find a layer on `page` (or `doc`) by id (works on legacy pages for {@link DEFAULT_LAYER_ID}). */
export function layerById(
  page: Pick<Page, "layers">,
  layerId: string,
  doc?: Pick<InkDocument, "layers">,
): InkLayer | null {
  return layersOf(page, doc).find((layer) => layer.id === layerId) ?? null;
}

/** Id of the base/default layer (first explicit layer, or {@link DEFAULT_LAYER_ID}). */
export function defaultLayerIdOf(
  page: Pick<Page, "layers">,
  doc?: Pick<InkDocument, "layers">,
): string {
  const list = doc?.layers && doc.layers.length > 0 ? doc.layers : page.layers;
  return list && list.length > 0 ? list[0].id : DEFAULT_LAYER_ID;
}

/**
 * Effective layer id of `element` on `page`: its own `layerId` when that
 * layer exists on `doc` or `page`, otherwise the default layer id.
 */
export function effectiveLayerId(
  page: Pick<Page, "layers">,
  element: Pick<LayerAssignable, "layerId">,
  doc?: Pick<InkDocument, "layers">,
): string {
  const list = doc?.layers && doc.layers.length > 0 ? doc.layers : page.layers;
  if (element.layerId !== undefined && list?.some((l) => l.id === element.layerId)) {
    return element.layerId;
  }
  return defaultLayerIdOf(page, doc);
}

/** Effective {@link InkLayer} controlling `element`'s visibility and lock state. */
export function effectiveLayerOf(
  page: Pick<Page, "layers">,
  element: Pick<LayerAssignable, "layerId">,
  doc?: Pick<InkDocument, "layers">,
): InkLayer {
  const id = effectiveLayerId(page, element, doc);
  return layerById(page, id, doc) ?? layersOf(page, doc)[0];
}

/** Whether `element` is visible according to its effective layer. */
export function isLayerVisible(
  page: Pick<Page, "layers">,
  element: Pick<LayerAssignable, "layerId">,
  doc?: Pick<InkDocument, "layers">,
): boolean {
  return effectiveLayerOf(page, element, doc).visible;
}

/** Whether `element` is locked by its effective layer. */
export function isLayerLocked(
  page: Pick<Page, "layers">,
  element: Pick<LayerAssignable, "layerId">,
  doc?: Pick<InkDocument, "layers">,
): boolean {
  return effectiveLayerOf(page, element, doc).locked;
}

/** Visit every layer-assignable element on `page`. */
export function forEachLayerElement(
  page: Page,
  visit: (element: LayerAssignable, kind: LayerElementKind) => void,
): void {
  for (const stroke of page.strokes) visit(stroke, "strokes");
  for (const image of page.images) visit(image, "images");
  for (const box of page.textBoxes) visit(box, "textBoxes");
  for (const table of page.tables ?? []) visit(table, "tables");
  for (const graph of page.graphs ?? []) visit(graph, "graphs");
  for (const equation of page.equations ?? []) visit(equation, "equations");
  for (const connector of page.connectors ?? []) visit(connector, "connectors");
  for (const comment of page.comments ?? []) visit(comment, "comments");
}

/** Collect all elements on `page` belonging to `layerId`. */
export function elementsInLayer(page: Page, layerId: string): LayerElements {
  const match = (element: LayerAssignable): boolean => effectiveLayerId(page, element) === layerId;
  return {
    strokes: page.strokes.filter(match),
    images: page.images.filter(match),
    textBoxes: page.textBoxes.filter(match),
    tables: (page.tables ?? []).filter(match),
    graphs: (page.graphs ?? []).filter(match),
    equations: (page.equations ?? []).filter(match),
    connectors: (page.connectors ?? []).filter(match),
    comments: (page.comments ?? []).filter(match),
  };
}

/** Whether any element on `page` carries an explicit `layerId`. */
export function hasElementLayerIds(page: Page): boolean {
  let found = false;
  forEachLayerElement(page, (element) => {
    if (element.layerId !== undefined) found = true;
  });
  return found;
}

/**
 * Drop dangling `layerId` values on `page`'s elements that do not refer to any
 * layer in `page.layers` (or `extraValid`). Leaves valid assignments intact.
 */
export function pruneDanglingLayerIds(page: Page, extraValid?: readonly InkLayer[]): void {
  const valid = new Set<string>();
  for (const layer of page.layers ?? []) valid.add(layer.id);
  for (const layer of extraValid ?? []) valid.add(layer.id);
  const hasAny = valid.size > 0;
  forEachLayerElement(page, (element) => {
    if (element.layerId === undefined) return;
    if (!hasAny || !valid.has(element.layerId)) delete element.layerId;
  });
}

/** Merge `baseLayers` with any unseen layers found across `pages`, respecting `orderKey` when present. */
export function mergeDocAndPageLayers(
  baseLayers: readonly InkLayer[],
  pages: readonly Page[],
): InkLayer[] {
  const out: InkLayer[] = [...baseLayers];
  const seen = new Set(out.map((l) => l.id));
  for (const page of pages) {
    for (const layer of page.layers ?? []) {
      if (seen.has(layer.id)) continue;
      seen.add(layer.id);
      out.push(layer);
    }
  }
  if (out.length > 1 && out.every((l) => isValidOrderKey(l.orderKey))) {
    out.sort((a, b) => (a.orderKey! < b.orderKey! ? -1 : a.orderKey! > b.orderKey! ? 1 : 0));
  }
  return out;
}

/** Mirror canonical `doc.layers` onto every page in `doc.pages`. */
export function syncDocumentLayersToPages(doc: InkDocument): void {
  if (!doc.layers) return;
  for (const page of doc.pages) {
    page.layers = [...doc.layers];
  }
}

/**
 * Promote legacy per-page `page.layers` across `doc.pages` into canonical
 * document-wide `doc.layers` (deduping identical ids, remapping conflicting ids
 * with distinct names), and sync across all pages. No-op on legacy docs with 0 layers.
 */
export function promoteLegacyPageLayers(doc: InkDocument): boolean {
  const out: InkLayer[] = [...(doc.layers ?? [])];
  const byId = new Map<string, InkLayer>();
  for (const l of out) byId.set(l.id, l);
  let seq = 0;
  for (const l of out) {
    const m = /^ly(\d+)$/.exec(l.id);
    if (m) seq = Math.max(seq, Number(m[1]));
  }
  for (const p of doc.pages) {
    for (const l of p.layers ?? []) {
      const m = /^ly(\d+)$/.exec(l.id);
      if (m) seq = Math.max(seq, Number(m[1]));
    }
  }

  let changed = false;
  for (const page of doc.pages) {
    const remap = new Map<string, string>();
    for (const layer of page.layers ?? []) {
      const existing = byId.get(layer.id);
      if (!existing) {
        byId.set(layer.id, layer);
        out.push(layer);
        changed = true;
      } else if (
        existing !== layer &&
        existing.name.trim().toLowerCase() !== layer.name.trim().toLowerCase()
      ) {
        let freshId = mintedId(doc) ?? `ly${++seq}`;
        while (byId.has(freshId)) freshId = mintedId(doc) ?? `ly${++seq}`;
        const cloned: InkLayer = { ...layer, id: freshId };
        remap.set(layer.id, freshId);
        byId.set(freshId, cloned);
        out.push(cloned);
        changed = true;
      }
    }
    if (remap.size > 0) {
      forEachLayerElement(page, (element) => {
        if (element.layerId === undefined) return;
        const nextId = remap.get(element.layerId);
        if (nextId !== undefined) element.layerId = nextId;
      });
    }
  }

  if (out.length === 0) return false;
  if (out.length > 1 && out.every((l) => isValidOrderKey(l.orderKey))) {
    out.sort((a, b) => (a.orderKey! < b.orderKey! ? -1 : a.orderKey! > b.orderKey! ? 1 : 0));
  }
  doc.layers = out;
  syncDocumentLayersToPages(doc);
  return changed || true;
}

/**
 * Re-mint every layer id on a copied `page` using `nextId` and remap all
 * elements' `layerId` references to follow their layers. Any dangling `layerId`
 * on the copy is cleared.
 */
export function remapPageLayers(page: Page, nextId: () => string): void {
  if (!page.layers || page.layers.length === 0) {
    delete page.layers;
    pruneDanglingLayerIds(page);
    return;
  }
  const layerIds = new Map<string, string>();
  for (const layer of page.layers) {
    const id = nextId();
    layerIds.set(layer.id, id);
    layer.id = id;
  }
  forEachLayerElement(page, (element) => {
    if (element.layerId === undefined) return;
    const mapped = layerIds.get(element.layerId);
    if (mapped !== undefined) element.layerId = mapped;
    else delete element.layerId;
  });
}
