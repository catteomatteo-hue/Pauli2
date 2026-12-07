/**
 * Vault I/O adapter for structured `<Nome>.pauli/` notebook folders (`Fase 3`).
 *
 * Reads/writes `manifest.pauli.json`, `baseline.md|tex|json`, `layers/layer-<n>.json`,
 * and copied image assets under `images/` cleanly using Obsidian's Vault API.
 */

import { type App, TFile, TFolder, normalizePath } from "obsidian";
import { FALLBACK_COLOR, type LibraryEntry, folderOf } from "../model/library";
import { isCoverRuling, type InkDocument } from "../model/document";
import { cleanTitle } from "../model/new-notebook";
import {
  PAULI_IMAGES_DIR,
  PAULI_LAYERS_DIR,
  PAULI_MANIFEST_NAME,
  PAULI_SCHEMA,
  type PauliManifest,
  deserializePauliBundle,
  isPauliFolderPath,
  serializePauliBundle,
  stripPauliSuffix,
} from "../model/pauli-folder";

async function ensureFolder(app: App, folderPath: string): Promise<void> {
  const clean = normalizePath(folderPath);
  if (!clean || clean === "/") return;
  const parts = clean.split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!app.vault.getFolderByPath(cur)) {
      await app.vault.createFolder(cur).catch(() => undefined);
    }
  }
}

async function upsertTextFile(app: App, path: string, content: string): Promise<void> {
  const norm = normalizePath(path);
  const existing = app.vault.getFileByPath(norm);
  if (existing) await app.vault.modify(existing, content);
  else await app.vault.create(norm, content);
}

/** Find all `.pauli/` notebook bundle folders in the vault that contain a manifest. */
export function listPauliBundleFolders(app: App): TFolder[] {
  const seen = new Set<string>();
  const folders: TFolder[] = [];
  for (const file of app.vault.getFiles()) {
    if (file.name !== PAULI_MANIFEST_NAME) continue;
    const parent = file.parent;
    if (!parent || !isPauliFolderPath(parent.path) || seen.has(parent.path)) continue;
    seen.add(parent.path);
    folders.push(parent);
  }
  return folders;
}

/** Latest mtime across all files inside a `.pauli/` bundle folder. */
export function pauliBundleMtime(folder: TFolder): { edited: number; created: number } {
  let edited = 0;
  let created = Number.MAX_SAFE_INTEGER;
  const walk = (dir: TFolder): void => {
    for (const child of dir.children) {
      if (child instanceof TFile) {
        if (child.stat.mtime > edited) edited = child.stat.mtime;
        if (child.stat.ctime < created) created = child.stat.ctime;
      } else if (child instanceof TFolder) {
        walk(child);
      }
    }
  };
  walk(folder);
  const now = Date.now();
  return {
    edited: edited > 0 ? edited : now,
    created: created < Number.MAX_SAFE_INTEGER ? created : now,
  };
}

/** Build a Home `LibraryEntry` for a `.pauli/` notebook bundle folder. */
export async function readPauliLibraryEntry(app: App, folder: TFolder): Promise<LibraryEntry> {
  const { edited, created } = pauliBundleMtime(folder);
  const baseTitle = stripPauliSuffix(folder.name);
  const manifestPath = normalizePath(`${folder.path}/${PAULI_MANIFEST_NAME}`);
  const manifestFile = app.vault.getFileByPath(manifestPath);
  const fallback: LibraryEntry = {
    kind: "notebook",
    path: folder.path,
    title: baseTitle,
    folder: folderOf(folder.path),
    pages: 0,
    color: FALLBACK_COLOR,
    hasPdf: false,
    pdf: null,
    covered: false,
    edited,
    created,
  };
  if (!manifestFile) return fallback;
  try {
    const raw = JSON.parse(await app.vault.cachedRead(manifestFile)) as Partial<PauliManifest>;
    if (raw.schema !== PAULI_SCHEMA || !Array.isArray(raw.pages)) return fallback;
    const first = raw.pages[0];
    const covered = first !== undefined && isCoverRuling(first.backdrop.kind);
    const tint =
      first && "paperColor" in first.backdrop && typeof first.backdrop.paperColor === "string"
        ? first.backdrop.paperColor
        : undefined;
    const pdfPage = raw.pages[covered ? 1 : 0];
    const hasPdf = raw.pages.some((p) => p.backdrop.kind === "pdf");
    return {
      ...fallback,
      title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : baseTitle,
      pages: Math.max(0, raw.pages.length - (covered ? 1 : 0)),
      color: tint && /^#[0-9a-f]{6}$/i.test(tint) ? tint.toLowerCase() : FALLBACK_COLOR,
      hasPdf,
      pdf:
        pdfPage?.backdrop.kind === "pdf"
          ? {
              path: pdfPage.backdrop.path,
              page: pdfPage.backdrop.page,
              width: pdfPage.geometry.width,
              height: pdfPage.geometry.height,
            }
          : null,
      covered,
    };
  } catch {
    return fallback;
  }
}

/** Load a complete `InkDocument` + `noteBody` from a `<Name>.pauli/` folder. */
export async function readPauliBundle(
  app: App,
  folderPath: string,
  fallbackWidth?: number,
): Promise<{ doc: InkDocument; noteBody: string; title: string } | null> {
  const cleanRoot = normalizePath(folderPath);
  const manifestFile = app.vault.getFileByPath(normalizePath(`${cleanRoot}/${PAULI_MANIFEST_NAME}`));
  if (!manifestFile) return null;
  const manifestText = await app.vault.read(manifestFile);
  let manifest: Partial<PauliManifest>;
  try {
    manifest = JSON.parse(manifestText) as Partial<PauliManifest>;
  } catch {
    return null;
  }
  const baselineName =
    manifest.baselineFile === "baseline.tex" || manifest.baselineFile === "baseline.json"
      ? manifest.baselineFile
      : "baseline.md";
  const baselineFile = app.vault.getFileByPath(normalizePath(`${cleanRoot}/${baselineName}`));
  const baselineText = baselineFile ? await app.vault.read(baselineFile) : null;

  const layerTexts = new Map<string, string>();
  for (const page of manifest.pages ?? []) {
    for (const ref of page.layerFiles ?? []) {
      if (layerTexts.has(ref.file)) continue;
      const lf = app.vault.getFileByPath(normalizePath(`${cleanRoot}/${ref.file}`));
      if (lf) layerTexts.set(ref.file, await app.vault.read(lf));
    }
  }
  return deserializePauliBundle(manifestText, baselineText, layerTexts, cleanRoot, fallbackWidth);
}

/** Persist a document + noteBody + referenced images losslessly into `<Name>.pauli/`. */
export async function writePauliBundle(
  app: App,
  folderPath: string,
  doc: InkDocument,
  noteBody: string,
  title: string,
): Promise<void> {
  const cleanRoot = normalizePath(folderPath);
  await ensureFolder(app, cleanRoot);
  await ensureFolder(app, `${cleanRoot}/${PAULI_LAYERS_DIR}`);

  const imageMap = new Map<string, string>();
  const neededSources = new Set<string>();
  for (const page of doc.pages) {
    for (const img of page.images) {
      if (!img.sticky && img.path) neededSources.add(img.path);
    }
  }

  if (neededSources.size > 0) {
    await ensureFolder(app, `${cleanRoot}/${PAULI_IMAGES_DIR}`);
    const usedNames = new Set<string>();
    for (const src of neededSources) {
      const localPrefix = `${cleanRoot}/${PAULI_IMAGES_DIR}/`;
      if (src.startsWith(localPrefix)) {
        const rel = src.slice(cleanRoot.length + 1);
        usedNames.add(rel);
        imageMap.set(src, rel);
        continue;
      }
      const vaultFile = app.vault.getFileByPath(src);
      if (!vaultFile) continue;
      let candidate = vaultFile.name;
      let idx = 1;
      while (usedNames.has(`${PAULI_IMAGES_DIR}/${candidate}`)) {
        candidate = `${vaultFile.basename}-${idx++}.${vaultFile.extension}`;
      }
      const rel = `${PAULI_IMAGES_DIR}/${candidate}`;
      const destPath = normalizePath(`${cleanRoot}/${rel}`);
      usedNames.add(rel);
      imageMap.set(src, rel);
      const bytes = await app.vault.readBinary(vaultFile);
      const existingDest = app.vault.getFileByPath(destPath);
      if (existingDest) await app.vault.modifyBinary(existingDest, bytes);
      else await app.vault.createBinary(destPath, bytes);
    }
  }

  const bundle = serializePauliBundle(doc, noteBody, title, imageMap);
  await upsertTextFile(app, `${cleanRoot}/${PAULI_MANIFEST_NAME}`, bundle.manifestJson);
  await upsertTextFile(app, `${cleanRoot}/${bundle.baselineFile}`, bundle.baselineContent);

  const writtenLayers = new Set<string>();
  for (const lf of bundle.layerFiles) {
    const dest = normalizePath(`${cleanRoot}/${lf.relPath}`);
    writtenLayers.add(dest);
    await upsertTextFile(app, dest, lf.content);
  }

  const layersDir = app.vault.getFolderByPath(normalizePath(`${cleanRoot}/${PAULI_LAYERS_DIR}`));
  if (layersDir) {
    for (const child of [...layersDir.children]) {
      if (child instanceof TFile && !writtenLayers.has(child.path)) {
        await app.fileManager.trashFile(child).catch(() => undefined);
      }
    }
  }
}

/** Pick an available `<dir>/<Title>.pauli` folder path in the vault. */
export function freePauliFolderPath(app: App, dir: string, title: string): string {
  const base = cleanTitle(title) || "Pauli Notebook";
  const prefix = dir ? `${dir}/` : "";
  let candidate = normalizePath(`${prefix}${base}.pauli`);
  let n = 2;
  while (app.vault.getAbstractFileByPath(candidate)) {
    candidate = normalizePath(`${prefix}${base} ${n++}.pauli`);
  }
  return candidate;
}
