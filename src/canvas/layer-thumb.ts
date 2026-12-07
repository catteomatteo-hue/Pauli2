/**
 * Individual layer visual thumbnail renderer (`Fase 3`).
 *
 * Renders miniature previews inside the `Livelli` panel:
 * - `"base"`: shows Cover/PDF/Paper backdrop or scaled A4 Markdown/LaTeX
 *   typography lines matching the current page slice.
 * - `InkLayer.id`: shows ONLY that specific ink layer's strokes, images,
 *   sticky notes, shapes, tables, graphs, equations, and text boxes on a
 *   transparent background.
 */

import { DEFAULT_HIGHLIGHTER_ALPHA } from "../constants";
import type { InkDocument, Page } from "../model/document";
import { paginateFlow, resolveFlowTypography } from "../model/flow-pagination";
import type { PageTexts } from "../model/furniture";
import { type ActiveLayerTarget } from "../model/layer-routing";
import { effectiveLayerId } from "../model/layers";
import {
  effectiveDocumentKind,
  effectivePagePrimaryKind,
  flowStartIndexOf,
  isReflowableKind,
} from "../model/primary-content";
import { isCoverRuling } from "../model/document";
import {
  LIGHT_PAPER,
  type PaperTheme,
  pageLook,
} from "./backdrop";
import {
  type BackdropPainter,
  type ImagePainter,
  paperColorOf,
  renderPageThumbnail,
} from "./renderer";

export interface LayerThumbContext {
  painter: BackdropPainter;
  images: ImagePainter | null;
  paper: PaperTheme;
  usePressure: boolean;
  highlighterAlpha: number;
  furniture?: PageTexts;
}

export const LAYER_THUMB_CSS_WIDTH = 28;

/**
 * Filter `page` down to elements belonging exclusively to `layerId` (including
 * sticky-note ink attached to sticky notes on `layerId`), and force the target
 * layer visible so hidden layers still show their miniature preview.
 */
export function filterPageForLayer(
  page: Page,
  layerId: string,
  doc?: Pick<InkDocument, "layers">,
): Page {
  const layerList = doc?.layers && doc.layers.length > 0 ? doc.layers : (page.layers ?? []);
  const layer = layerList.find((item) => item.id === layerId);
  const owned = <T extends { layerId?: string }>(el: T): boolean =>
    effectiveLayerId(page, el, doc) === layerId;
  const images = page.images.filter(owned);
  const stickyIds = new Set(images.filter((img) => img.sticky).map((img) => img.id));
  const strokes = page.strokes.filter(
    (s) => owned(s) || (s.onSticky !== undefined && stickyIds.has(s.onSticky)),
  );
  const ownedStrokeIds = new Set(strokes.map((s) => s.id));
  return {
    ...page,
    layers: layer ? [{ ...layer, visible: true }] : (page.layers ?? doc?.layers),
    strokes,
    images,
    textBoxes: page.textBoxes.filter(owned),
    tables: (page.tables ?? []).filter(owned),
    graphs: (page.graphs ?? []).filter(owned),
    equations: (page.equations ?? []).filter(owned),
    connectors: (page.connectors ?? []).filter(owned),
    tasks: (page.tasks ?? []).filter((tk) => tk.strokes.some((sid) => ownedStrokeIds.has(sid))),
    comments: (page.comments ?? []).filter(owned),
  };
}

function paintReflowableBaseThumb(
  canvas: HTMLCanvasElement,
  doc: InkDocument,
  page: Page,
  pageIndex: number,
  cssWidth: number,
  dpr: number,
  paper: PaperTheme,
): void {
  const { width, height } = page.geometry;
  if (!(width > 0) || !(height > 0)) return;
  const cssHeight = Math.max(18, (cssWidth * height) / width);
  canvas.width = Math.max(1, Math.round(cssWidth * dpr));
  canvas.height = Math.max(1, Math.round(cssHeight * dpr));
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const look = pageLook(page.backdrop, paper);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = paperColorOf(page, paper);
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const sx = canvas.width / width;
  const sy = canvas.height / height;
  ctx.scale(sx, sy);

  const primary = doc.primarySource;
  const kind = effectiveDocumentKind(doc);
  if (primary && isReflowableKind(kind)) {
    const typo = resolveFlowTypography(primary.typography);
    const paginated = paginateFlow(kind, primary.source, typo, primary.rev);
    const sliceIndex = Math.max(0, pageIndex - flowStartIndexOf(doc));
    const slice = paginated.pages[sliceIndex];
    const x0 = typo.margins.left;
    const contentW = Math.max(80, width - typo.margins.left - typo.margins.right);
    let y = typo.margins.top;
    const maxY = height - typo.margins.bottom;
    const inkColor = typo.textColor ?? (look.night ? "#e5e7eb" : "#1f2937");
    const mutedColor = look.night ? "#94a3b8" : "#64748b";

    for (const block of slice?.blocks ?? []) {
      if (y >= maxY) break;
      if (block.kind === "heading" || block.kind === "title") {
        ctx.fillStyle = inkColor;
        const h = block.kind === "title" || block.level <= 1 ? 34 : 26;
        ctx.fillRect(x0, y, contentW * 0.72, h);
        y += h + 22;
      } else if (block.kind === "math" || block.kind === "code") {
        ctx.fillStyle = look.night ? "rgba(148,163,184,0.22)" : "rgba(15,23,42,0.10)";
        ctx.fillRect(x0, y, contentW * 0.88, 44);
        y += 60;
      } else {
        ctx.fillStyle = mutedColor;
        const lines = Math.min(3, Math.max(1, Math.ceil((block.raw?.length ?? 40) / 55)));
        for (let l = 0; l < lines && y < maxY; l++) {
          const lineW = l === lines - 1 ? contentW * 0.65 : contentW * 0.94;
          ctx.fillRect(x0, y, lineW, 14);
          y += 24;
        }
        y += 14;
      }
    }
  }

  ctx.strokeStyle = paper.edge;
  ctx.lineWidth = Math.max(1 / sx, 2);
  ctx.strokeRect(0, 0, width, height);
}

/** Paint a live miniature preview for either `"base"` or an individual `InkLayer`. */
export function renderLayerThumbnail(
  canvas: HTMLCanvasElement,
  doc: InkDocument,
  pageIndex: number,
  target: ActiveLayerTarget,
  dpr: number,
  ctxInfo: LayerThumbContext | null,
  cssWidth = LAYER_THUMB_CSS_WIDTH,
): void {
  const page = doc.pages[pageIndex];
  if (!page) return;
  const paper = ctxInfo?.paper ?? LIGHT_PAPER;
  const painter = ctxInfo?.painter ?? { paint: () => {} };
  const alpha = ctxInfo?.highlighterAlpha ?? DEFAULT_HIGHLIGHTER_ALPHA;
  const usePressure = ctxInfo?.usePressure ?? true;

  if (target === "base") {
    const kind = effectivePagePrimaryKind(page, doc);
    if (
      !isCoverRuling(page.backdrop.kind) &&
      page.backdrop.kind !== "pdf" &&
      isReflowableKind(kind) &&
      doc.primarySource
    ) {
      paintReflowableBaseThumb(canvas, doc, page, pageIndex, cssWidth, dpr, paper);
      return;
    }
    const baseOnly: Page = {
      ...page,
      strokes: [],
      images: [],
      textBoxes: [],
      tables: [],
      graphs: [],
      equations: [],
      connectors: [],
      tasks: [],
      comments: [],
    };
    renderPageThumbnail(canvas, baseOnly, painter, cssWidth, dpr, {
      usePressure,
      highlighterAlpha: alpha,
      paper,
      images: ctxInfo?.images ?? undefined,
      furniture: ctxInfo?.furniture,
    });
    return;
  }

  const filtered = filterPageForLayer(page, target, doc);
  renderPageThumbnail(canvas, filtered, painter, cssWidth, dpr, {
    usePressure,
    highlighterAlpha: alpha,
    paper,
    images: ctxInfo?.images ?? undefined,
    transparent: true,
  });
}
