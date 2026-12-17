import type { Asset, AssetKind, MediaFolder } from './types';
import { uid } from './animation';

/** Special folder filter ids used by the media library view. */
export const FOLDER_ALL = '__all__';
export const FOLDER_UNFILED = '__unfiled__';
export const FOLDER_NAME_MAX = 24;

export type MediaKindFilter = AssetKind | 'all';

/** Returns `preferred` if unused, otherwise appends an incrementing numeric suffix. */
export function uniqueFolderName(folders: MediaFolder[], preferred = '新建文件夹'): string {
  const names = new Set(folders.map((f) => f.name));
  if (!names.has(preferred)) return preferred;
  let n = 2;
  while (names.has(`${preferred} ${n}`)) n++;
  return `${preferred} ${n}`;
}

/** Builds a folder record with a trimmed, length-capped and de-duplicated name. */
export function createFolderRecord(folders: MediaFolder[], name?: string): MediaFolder {
  const base = (name ?? '').trim().slice(0, FOLDER_NAME_MAX) || '新建文件夹';
  return {
    id: uid('fld'),
    name: uniqueFolderName(folders, base),
    createdAt: Date.now(),
  };
}

/** Filters assets by kind chip and folder (all / unfiled / a specific folder id). */
export function filterLibraryAssets(
  assets: Asset[],
  folders: MediaFolder[],
  kind: MediaKindFilter,
  folderId: string,
): Asset[] {
  const folderIds = new Set(folders.map((f) => f.id));
  return assets.filter((asset) => {
    if (kind !== 'all' && asset.kind !== kind) return false;
    if (folderId === FOLDER_ALL) return true;
    if (folderId === FOLDER_UNFILED) return !asset.folderId || !folderIds.has(asset.folderId);
    return asset.folderId === folderId;
  });
}

/** Sanitizes persisted folder records (unknown / legacy snapshots may omit them). */
export function normalizeFolders(raw: unknown): MediaFolder[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: MediaFolder[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<MediaFolder>;
    if (typeof rec.id !== 'string' || !rec.id || seen.has(rec.id)) continue;
    if (typeof rec.name !== 'string') continue;
    seen.add(rec.id);
    result.push({
      id: rec.id,
      name: rec.name.trim().slice(0, FOLDER_NAME_MAX) || '新建文件夹',
      createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : Date.now(),
    });
  }
  return result;
}

/** Clears folder references that point at missing folders (e.g. older or hand-edited snapshots). */
export function normalizeAssetFolders(assets: Asset[], folders: MediaFolder[]): Asset[] {
  const ids = new Set(folders.map((f) => f.id));
  let changed = false;
  const next = assets.map((asset) => {
    if (asset.folderId !== undefined && !ids.has(asset.folderId)) {
      changed = true;
      const { folderId: _drop, ...rest } = asset;
      return rest;
    }
    return asset;
  });
  return changed ? next : assets;
}
