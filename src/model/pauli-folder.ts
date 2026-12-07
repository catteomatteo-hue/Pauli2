/**
 * Structured `.pauli/` notebook folder bundle specification & lossless serializer.
 *
 * Folder layout for `<Name>.pauli/`:
 *   manifest.pauli.json   — bundle metadata, page descriptors, layer registry
 *   baseline.md|tex|json  — immutable Base Level source (Markdown, LaTeX, or PDF/Paper spec)
 *   layers/layer-<n>.json — per-layer annotation elements (strokes, images, textBoxes, …)
 *   images/<asset>        — attached image files referenced by annotations
 *
 * Pure: no DOM, no Obsidian vault calls.
 */

import { DEFAULT_PAPER_WIDTH } from "../constants";
import type {
  Backdrop,
  EquationElement,
  FlowPageSlice,
  GraphElement,
  ImageElement,
  InkDocument,
  InkLayer,
  InkTask,
  Page,
  PageComment,
  PageGeometry,
  PageRegion,
  PageSection,
  PrimaryDocumentKind,
  PrimaryFlowSource,
  PrimarySourceKind,
  ShapeConnector,
  Stroke,
  TableElement,
  TextBoxElement,
} from "./document";
import { effectiveLayerId, hasExplicitLayers, layersOf } from "./layers";
import { effectiveDocumentKind, isReflowableKind } from "./primary-content";
import { readStoredDocument, storedHead } from "./serialize";

export const PAULI_FOLDER_SUFFIX = ".pauli";
export const PAULI_MANIFEST_NAME = "manifest.pauli.json";
export const PAULI_LAYERS_DIR = "layers";
export const PAULI_IMAGES_DIR = "images";
export const PAULI_SCHEMA = "pauli-bundle-v1" as const;

/** Whether `path` points to a `.pauli` notebook folder root (e.g. `"Notes/Fisica.pauli"`). */
export function isPauliFolderPath(path: string): boolean {
  const clean = path.replace(/\/+$/, "");
  if (!clean) return false;
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  return base.toLowerCase().endsWith(PAULI_FOLDER_SUFFIX) && base.length > PAULI_FOLDER_SUFFIX.length;
}

/**
 * If `path` is inside a `.pauli/` bundle (e.g. `"Fisica.pauli/layers/layer-1.json"`),
 * return that `.pauli` folder path (`"Fisica.pauli"`); returns `null` for top-level
 * non-`.pauli` paths AND returns `null` for the `.pauli` root folder itself unless
 * `includeRoot` is true.
 */
export function pauliFolderRootOf(path: string, includeRoot = false): string | null {
  const parts = path.split("/").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (
      seg.toLowerCase().endsWith(PAULI_FOLDER_SUFFIX) &&
      seg.length > PAULI_FOLDER_SUFFIX.length
    ) {
      if (!includeRoot && i === parts.length - 1) return null;
      return parts.slice(0, i + 1).join("/");
    }
  }
  return null;
}

/** True for ANY file/subfolder located INSIDE a `<Name>.pauli/` folder. */
export function isInsidePauliFolder(path: string): boolean {
  return pauliFolderRootOf(path, false) !== null;
}

/** Strip trailing `.pauli` extension from a folder name. */
export function stripPauliSuffix(name: string): string {
  return name.toLowerCase().endsWith(PAULI_FOLDER_SUFFIX)
    ? name.slice(0, -PAULI_FOLDER_SUFFIX.length)
    : name;
}

export interface PauliManifestPage {
  id: string;
  geometry: PageGeometry;
  backdrop: Backdrop;
  primaryKind?: PrimaryDocumentKind;
  flowSlice?: FlowPageSlice;
  title?: string;
  bookmarked?: boolean;
  tab?: string;
  layers?: InkLayer[];
  layerFiles: Array<{ layerId: string | null; file: string }>;
}

export interface PauliManifest {
  schema: typeof PAULI_SCHEMA;
  title: string;
  contentKind: PrimaryDocumentKind;
  baselineFile: "baseline.md" | "baseline.tex" | "baseline.json";
  noteBody: string;
  head: Record<string, unknown>;
  pages: PauliManifestPage[];
  layers?: InkLayer[];
  imageAssets?: Record<string, string>;
}

export interface PauliLayerPayload {
  schema: typeof PAULI_SCHEMA;
  pageId: string;
  layerId: string | null;
  strokes: Stroke[];
  images: ImageElement[];
  textBoxes: TextBoxElement[];
  tables?: TableElement[];
  graphs?: GraphElement[];
  equations?: EquationElement[];
  connectors?: ShapeConnector[];
  tasks?: InkTask[];
  comments?: PageComment[];
  sections?: PageSection[];
  regions?: PageRegion[];
}

export interface SerializedPauliBundle {
  manifestJson: string;
  baselineFile: "baseline.md" | "baseline.tex" | "baseline.json";
  baselineContent: string;
  layerFiles: Array<{ relPath: string; content: string }>;
}

function collectLayerElements(
  page: Page,
  targetLayerId: string | null,
  doc?: Pick<InkDocument, "layers">,
): Omit<PauliLayerPayload, "schema" | "pageId" | "layerId"> {
  const hasExplicit = hasExplicitLayers(page, doc);
  const match = <T extends { layerId?: string }>(el: T): boolean => {
    if (targetLayerId === null) return !hasExplicit;
    return effectiveLayerId(page, el, doc) === targetLayerId;
  };
  const images = page.images.filter(match);
  const stickyIds = new Set(images.filter((img) => img.sticky).map((img) => img.id));
  const strokes = page.strokes.filter(
    (s) => match(s) || (s.onSticky !== undefined && stickyIds.has(s.onSticky)),
  );
  const textBoxes = page.textBoxes.filter(match);
  const tables = (page.tables ?? []).filter(match);
  const graphs = (page.graphs ?? []).filter(match);
  const equations = (page.equations ?? []).filter(match);
  const connectors = (page.connectors ?? []).filter(match);
  const firstLayerId = layersOf(page, doc)[0]?.id;
  const tasks = (page.tasks ?? []).filter(
    (t) =>
      targetLayerId === null ||
      t.strokes.some((sid) => strokes.some((s) => s.id === sid)) ||
      firstLayerId === targetLayerId,
  );
  const comments = (page.comments ?? []).filter(match);
  const isFirstBucket = targetLayerId === null || firstLayerId === targetLayerId;

  return {
    strokes,
    images,
    textBoxes,
    ...(tables.length > 0 ? { tables } : {}),
    ...(graphs.length > 0 ? { graphs } : {}),
    ...(equations.length > 0 ? { equations } : {}),
    ...(connectors.length > 0 ? { connectors } : {}),
    ...(tasks.length > 0 ? { tasks } : {}),
    ...(comments.length > 0 ? { comments } : {}),
    ...(isFirstBucket && page.sections?.length ? { sections: page.sections } : {}),
    ...(isFirstBucket && page.regions?.length ? { regions: page.regions } : {}),
  };
}

function remapImagesInList(
  images: readonly ImageElement[],
  imageMap?: ReadonlyMap<string, string>,
): ImageElement[] {
  if (!imageMap || imageMap.size === 0) return [...images];
  return images.map((img) => {
    const mapped = imageMap.get(img.path);
    return mapped ? { ...img, path: mapped } : img;
  });
}

/** Serialize an `InkDocument` + `noteBody` into a `.pauli/` bundle file set. */
export function serializePauliBundle(
  doc: InkDocument,
  noteBody: string,
  title: string,
  imageMap?: ReadonlyMap<string, string>,
): SerializedPauliBundle {
  const kind = effectiveDocumentKind(doc);
  const head = storedHead(doc);
  if (doc.primarySource) {
    // Store primary typography/rev/kind in head without duplicating full body text inside manifest.
    head.primarySource = {
      kind: doc.primarySource.kind,
      source: "",
      rev: doc.primarySource.rev,
      ...(doc.primarySource.updatedAt ? { updatedAt: doc.primarySource.updatedAt } : {}),
      ...(doc.primarySource.typography ? { typography: doc.primarySource.typography } : {}),
      ...(doc.primarySource.readOnly ? { readOnly: true } : {}),
    } satisfies PrimaryFlowSource;
  }

  const baselineFile: "baseline.md" | "baseline.tex" | "baseline.json" =
    kind === "latex" ? "baseline.tex" : kind === "markdown" ? "baseline.md" : "baseline.json";

  const baselineContent = isReflowableKind(kind)
    ? (doc.primarySource?.source ?? "")
    : JSON.stringify(
        {
          schema: PAULI_SCHEMA,
          contentKind: kind,
          pdfMeta: doc.pdfMeta,
          pages: doc.pages.map((p) => ({
            id: p.id,
            geometry: p.geometry,
            backdrop: p.backdrop,
          })),
        },
        null,
        2,
      );

  const layerFiles: Array<{ relPath: string; content: string }> = [];
  let layerSeq = 0;

  const pages: PauliManifestPage[] = doc.pages.map((page) => {
    const explicitLayers = hasExplicitLayers(page, doc) ? layersOf(page, doc) : [];
    const layerTargets: Array<string | null> =
      explicitLayers.length > 0 ? explicitLayers.map((l) => l.id) : [null];
    const refs: Array<{ layerId: string | null; file: string }> = [];

    for (const lid of layerTargets) {
      const elements = collectLayerElements(page, lid, doc);
      const hasAny =
        elements.strokes.length > 0 ||
        elements.images.length > 0 ||
        elements.textBoxes.length > 0 ||
        (elements.tables?.length ?? 0) > 0 ||
        (elements.graphs?.length ?? 0) > 0 ||
        (elements.equations?.length ?? 0) > 0 ||
        (elements.connectors?.length ?? 0) > 0 ||
        (elements.tasks?.length ?? 0) > 0 ||
        (elements.comments?.length ?? 0) > 0 ||
        (elements.sections?.length ?? 0) > 0 ||
        (elements.regions?.length ?? 0) > 0;
      if (!hasAny) continue;

      layerSeq += 1;
      const relPath = `${PAULI_LAYERS_DIR}/layer-${layerSeq}.json`;
      const payload: PauliLayerPayload = {
        schema: PAULI_SCHEMA,
        pageId: page.id,
        layerId: lid,
        ...elements,
        images: remapImagesInList(elements.images, imageMap),
      };
      layerFiles.push({ relPath, content: JSON.stringify(payload) });
      refs.push({ layerId: lid, file: relPath });
    }

    return {
      id: page.id,
      geometry: page.geometry,
      backdrop: page.backdrop,
      ...(page.primaryKind ? { primaryKind: page.primaryKind } : {}),
      ...(page.flowSlice ? { flowSlice: page.flowSlice } : {}),
      ...(page.title !== undefined ? { title: page.title } : {}),
      ...(page.bookmarked ? { bookmarked: true } : {}),
      ...(page.tab !== undefined ? { tab: page.tab } : {}),
      ...(page.layers ? { layers: page.layers } : {}),
      layerFiles: refs,
    };
  });

  const assetsObj: Record<string, string> = {};
  if (imageMap) {
    for (const [orig, rel] of imageMap) assetsObj[rel] = orig;
  }

  const manifest: PauliManifest = {
    schema: PAULI_SCHEMA,
    title,
    contentKind: kind,
    baselineFile,
    noteBody,
    head,
    pages,
    ...(doc.layers && doc.layers.length > 0 ? { layers: doc.layers } : {}),
    ...(Object.keys(assetsObj).length > 0 ? { imageAssets: assetsObj } : {}),
  };

  return {
    manifestJson: JSON.stringify(manifest, null, 2),
    baselineFile,
    baselineContent,
    layerFiles,
  };
}

/** Deserialize a `.pauli/` bundle back into a lossless validated `InkDocument`. */
export function deserializePauliBundle(
  manifestText: string,
  baselineText: string | null,
  layerJsonTexts: ReadonlyMap<string, string>,
  folderPath: string,
  fallbackWidth = DEFAULT_PAPER_WIDTH,
): { doc: InkDocument; noteBody: string; title: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestText);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const manifest = parsed as Partial<PauliManifest>;
  if (manifest.schema !== PAULI_SCHEMA || !Array.isArray(manifest.pages)) return null;

  const reverseImagePath = (src: string): string => {
    if (!src.startsWith(`${PAULI_IMAGES_DIR}/`)) return src;
    return `${folderPath}/${src}`;
  };

  const head = typeof manifest.head === "object" && manifest.head !== null ? { ...manifest.head } : {};
  const psRaw = (head as { primarySource?: Record<string, unknown> }).primarySource;
  if (psRaw && baselineText !== null) {
    head.primarySource = {
      ...psRaw,
      kind:
        manifest.baselineFile === "baseline.tex"
          ? ("latex" satisfies PrimarySourceKind)
          : psRaw.kind === "latex"
            ? "latex"
            : "markdown",
      source: baselineText,
    };
  } else if (
    (manifest.baselineFile === "baseline.md" || manifest.baselineFile === "baseline.tex") &&
    baselineText !== null
  ) {
    head.primarySource = {
      kind: manifest.baselineFile === "baseline.tex" ? "latex" : "markdown",
      source: baselineText,
      rev: 1,
    };
  }

  const rawPages = manifest.pages.map((mp) => {
    const strokes: Stroke[] = [];
    const images: ImageElement[] = [];
    const textBoxes: TextBoxElement[] = [];
    const tables: TableElement[] = [];
    const graphs: GraphElement[] = [];
    const equations: EquationElement[] = [];
    const connectors: ShapeConnector[] = [];
    const tasks: InkTask[] = [];
    const comments: PageComment[] = [];
    const sections: PageSection[] = [];
    const regions: PageRegion[] = [];

    for (const ref of mp.layerFiles ?? []) {
      const jsonStr = layerJsonTexts.get(ref.file);
      if (!jsonStr) continue;
      try {
        const layerData = JSON.parse(jsonStr) as Partial<PauliLayerPayload>;
        if (Array.isArray(layerData.strokes)) strokes.push(...layerData.strokes);
        if (Array.isArray(layerData.images)) {
          images.push(
            ...layerData.images.map((img) => ({
              ...img,
              path: img.path ? reverseImagePath(img.path) : img.path,
            })),
          );
        }
        if (Array.isArray(layerData.textBoxes)) textBoxes.push(...layerData.textBoxes);
        if (Array.isArray(layerData.tables)) tables.push(...layerData.tables);
        if (Array.isArray(layerData.graphs)) graphs.push(...layerData.graphs);
        if (Array.isArray(layerData.equations)) equations.push(...layerData.equations);
        if (Array.isArray(layerData.connectors)) connectors.push(...layerData.connectors);
        if (Array.isArray(layerData.tasks)) tasks.push(...layerData.tasks);
        if (Array.isArray(layerData.comments)) comments.push(...layerData.comments);
        if (Array.isArray(layerData.sections)) sections.push(...layerData.sections);
        if (Array.isArray(layerData.regions)) regions.push(...layerData.regions);
      } catch {
        // Ignore malformed optional layer file without crashing document open.
      }
    }

    return {
      id: mp.id,
      geometry: mp.geometry,
      backdrop: mp.backdrop,
      ...(mp.primaryKind ? { primaryKind: mp.primaryKind } : {}),
      ...(mp.flowSlice ? { flowSlice: mp.flowSlice } : {}),
      ...(mp.title !== undefined ? { title: mp.title } : {}),
      ...(mp.bookmarked ? { bookmarked: true } : {}),
      ...(mp.tab !== undefined ? { tab: mp.tab } : {}),
      ...(mp.layers ? { layers: mp.layers } : {}),
      strokes,
      images,
      textBoxes,
      ...(tables.length > 0 ? { tables } : {}),
      ...(graphs.length > 0 ? { graphs } : {}),
      ...(equations.length > 0 ? { equations } : {}),
      ...(connectors.length > 0 ? { connectors } : {}),
      ...(tasks.length > 0 ? { tasks } : {}),
      ...(comments.length > 0 ? { comments } : {}),
      ...(sections.length > 0 ? { sections } : {}),
      ...(regions.length > 0 ? { regions } : {}),
    };
  });

  const headWithLayers: Record<string, unknown> = { ...head };
  if (Array.isArray(manifest.layers) && manifest.layers.length > 0) {
    const prevMeta =
      typeof headWithLayers.meta === "object" && headWithLayers.meta !== null
        ? (headWithLayers.meta as Record<string, unknown>)
        : {};
    if (!Array.isArray(prevMeta.layers) || prevMeta.layers.length === 0) {
      headWithLayers.meta = { ...prevMeta, layers: manifest.layers };
    }
  }
  const doc = readStoredDocument({ ...headWithLayers, pages: rawPages }, fallbackWidth);
  const title =
    typeof manifest.title === "string" && manifest.title.trim()
      ? manifest.title.trim()
      : stripPauliSuffix(folderPath.slice(folderPath.lastIndexOf("/") + 1));
  return {
    doc,
    noteBody: typeof manifest.noteBody === "string" ? manifest.noteBody : "",
    title,
  };
}
