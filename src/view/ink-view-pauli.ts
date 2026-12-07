/**
 * Host helpers for `.pauli/` bundle folder lifecycle and strict InkLayer routing (`Fase 3`).
 *
 * Kept out of `src/view/ink-view.ts` so `ink-view.ts` remains cleanly under its
 * file-size budget while supporting `.pauli/` folder open/save/export and ensuring
 * every host-inserted annotation lands on a writable `InkLayer`.
 */

import { type App, Notice, type WorkspaceLeaf } from "obsidian";
import { VIEW_TYPE_INK } from "../constants";
import { t } from "../i18n/translate";
import {
  freePauliFolderPath,
  readPauliBundle,
  writePauliBundle,
} from "../io/pauli-folder-io";
import type { InkDocument, Page } from "../model/document";
import { parentPath } from "../model/folder-notebook";
import type { LayerAssignable } from "../model/layers";
import { stripInkSuffix } from "../model/new-notebook";
import { isPauliFolderPath, stripPauliSuffix } from "../model/pauli-folder";
import type { InkSurface } from "./ink-surface";

/**
 * Guarantee an unlocked `InkLayer` is active on `page` before inserting any
 * host-driven element (sticky notes, images, graphs, equations, tables, comments,
 * snippets, AI insertions) and stamp `element.layerId`.
 */
export function stampHostElementOnLayer<T extends LayerAssignable>(
  surface: InkSurface,
  page: Page,
  element: T,
): T | null {
  if (!surface.ensureInkLayerForInsert(page.id)) return null;
  const layerId = surface.activeLayerIdForPage(page.id);
  if (layerId) element.layerId = layerId;
  return element;
}

/** Read a `.pauli/` folder bundle from view state when present. */
export async function readPauliFolderState(
  app: App,
  state: unknown,
  fallbackWidth?: number,
): Promise<{ folder: string; doc: InkDocument; noteBody: string; title: string } | null> {
  const folder = (state as { pauliFolder?: unknown } | null)?.pauliFolder;
  if (typeof folder !== "string" || !isPauliFolderPath(folder)) return null;
  const loaded = await readPauliBundle(app, folder, fallbackWidth);
  return loaded ? { folder, ...loaded } : null;
}

/** Open or reveal a `<Name>.pauli/` notebook bundle folder in an `InkView` leaf. */
export async function openPauliBundleInWorkspace(
  app: App,
  folderPath: string,
  options?: { newTab?: boolean; pageIndex?: number; search?: string },
): Promise<WorkspaceLeaf | null> {
  let existing: WorkspaceLeaf | null = null;
  app.workspace.iterateAllLeaves((leaf) => {
    if (leaf.view.getViewType() !== VIEW_TYPE_INK) return;
    const state = leaf.getViewState().state as { pauliFolder?: unknown } | undefined;
    const viewPath = (leaf.view as { currentNotebookPath?: () => string | null })
      .currentNotebookPath?.();
    if (state?.pauliFolder === folderPath || viewPath === folderPath) {
      existing = leaf;
    }
  });
  const leaf = existing ?? app.workspace.getLeaf(options?.newTab ? "tab" : false);
  if (!existing) {
    await leaf.setViewState({
      type: VIEW_TYPE_INK,
      active: true,
      state: {
        pauliFolder: folderPath,
        ...(options?.pageIndex !== undefined ? { pageIndex: options.pageIndex } : {}),
        ...(options?.search ? { search: options.search } : {}),
      },
    });
  } else if (options?.pageIndex !== undefined) {
    leaf.setEphemeralState({
      pageIndex: options.pageIndex,
      ...(options?.search ? { search: options.search } : {}),
    });
  }
  await app.workspace.revealLeaf(leaf);
  return leaf;
}

/** Export an active document + body into a sibling `<Name>.pauli/` folder bundle. */
export async function exportNotebookAsPauliFolder(
  app: App,
  sourcePath: string | null,
  doc: InkDocument,
  body: string,
  title: string,
): Promise<string> {
  const dir = sourcePath ? parentPath(sourcePath) : "";
  const rawName = title.trim() || "Notebook";
  const baseName = stripPauliSuffix(stripInkSuffix(rawName));
  const folderPath = freePauliFolderPath(app, dir, baseName);
  await writePauliBundle(app, folderPath, doc, body, baseName);
  new Notice(t("view.notice.exportedPauli", { name: folderPath }));
  return folderPath;
}

export { stripPauliSuffix, writePauliBundle };
