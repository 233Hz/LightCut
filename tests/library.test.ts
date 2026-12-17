import { describe, expect, it } from 'vitest';
import {
  FOLDER_ALL,
  FOLDER_UNFILED,
  createFolderRecord,
  filterLibraryAssets,
  normalizeAssetFolders,
  normalizeFolders,
  uniqueFolderName,
} from '../src/core/library';
import type { MediaFolder } from '../src/core/types';
import { makeAudioAsset, makeImageAsset, makeVideoAsset } from './helpers';

const folders: MediaFolder[] = [
  { id: 'f1', name: '画面', createdAt: 1 },
  { id: 'f2', name: '音乐', createdAt: 2 },
];

const assets = [
  makeVideoAsset({ id: 'v1', folderId: 'f1' }),
  makeImageAsset({ id: 'i1' }),
  makeAudioAsset({ id: 'a1', folderId: 'f2' }),
  makeImageAsset({ id: 'i2', folderId: 'f1' }),
  makeVideoAsset({ id: 'v2', folderId: 'gone' }),
];

describe('filterLibraryAssets', () => {
  it('filters by category chip across every folder', () => {
    expect(filterLibraryAssets(assets, folders, 'all', FOLDER_ALL).map((a) => a.id)).toEqual([
      'v1',
      'i1',
      'a1',
      'i2',
      'v2',
    ]);
    expect(filterLibraryAssets(assets, folders, 'video', FOLDER_ALL).map((a) => a.id)).toEqual(['v1', 'v2']);
    expect(filterLibraryAssets(assets, folders, 'image', FOLDER_ALL).map((a) => a.id)).toEqual(['i1', 'i2']);
    expect(filterLibraryAssets(assets, folders, 'audio', FOLDER_ALL).map((a) => a.id)).toEqual(['a1']);
  });

  it('filters by folder, treating missing folder ids as unfiled', () => {
    expect(filterLibraryAssets(assets, folders, 'all', 'f1').map((a) => a.id)).toEqual(['v1', 'i2']);
    expect(filterLibraryAssets(assets, folders, 'image', 'f1').map((a) => a.id)).toEqual(['i2']);
    expect(filterLibraryAssets(assets, folders, 'audio', 'f1')).toEqual([]);
    // A dangling folderId behaves like an unfiled asset.
    expect(filterLibraryAssets(assets, folders, 'all', FOLDER_UNFILED).map((a) => a.id)).toEqual(['i1', 'v2']);
    expect(filterLibraryAssets(assets, folders, 'video', FOLDER_UNFILED).map((a) => a.id)).toEqual(['v2']);
  });
});

describe('folder helpers', () => {
  it('uniqueFolderName appends an incrementing suffix only when needed', () => {
    expect(uniqueFolderName([], '旅行')).toBe('旅行');
    const existing = folders;
    expect(uniqueFolderName(existing, '画面')).toBe('画面 2');
    expect(uniqueFolderName([...existing, { id: 'f3', name: '画面 2', createdAt: 3 }], '画面')).toBe('画面 3');
    expect(uniqueFolderName(existing)).toBe('新建文件夹');
  });

  it('createFolderRecord trims, caps length, dedupes and falls back to a default name', () => {
    const a = createFolderRecord([]);
    expect(a.name).toBe('新建文件夹');
    expect(a.id).toBeTruthy();
    const b = createFolderRecord([a]);
    expect(b.name).toBe('新建文件夹 2');
    expect(b.id).not.toBe(a.id);
    const long = createFolderRecord([], `  ${'长'.repeat(40)}  `);
    expect(long.name).toHaveLength(24);
    const dup = createFolderRecord([long], long.name);
    expect(dup.name).toMatch(/ 2$/);
  });

  it('normalizeFolders sanitizes persisted data and drops invalid entries', () => {
    expect(normalizeFolders(undefined)).toEqual([]);
    expect(normalizeFolders('nope')).toEqual([]);
    const raw = [
      { id: 'f1', name: '  素材  ', createdAt: 10 },
      { id: 'f1', name: 'duplicate id', createdAt: 11 },
      { id: '', name: 'empty id' },
      { id: 'f2', name: 'x'.repeat(40) },
      { id: 'f3', name: 123 },
      null,
      'junk',
    ];
    const normalized = normalizeFolders(raw);
    expect(normalized.map((f) => f.id)).toEqual(['f1', 'f2']);
    expect(normalized[0]).toEqual({ id: 'f1', name: '素材', createdAt: 10 });
    expect(normalized[1].name).toHaveLength(24);
    expect(typeof normalized[1].createdAt).toBe('number');
  });

  it('normalizeAssetFolders clears references to missing folders and preserves identity otherwise', () => {
    const cleaned = normalizeAssetFolders(assets, folders);
    expect(cleaned.find((a) => a.id === 'v2')!.folderId).toBeUndefined();
    expect(cleaned.find((a) => a.id === 'v1')!.folderId).toBe('f1');
    expect(cleaned.find((a) => a.id === 'i1')!.folderId).toBeUndefined();
    // Nothing to fix -> same array reference is returned.
    const allValid = [makeVideoAsset({ id: 'v1', folderId: 'f1' })];
    expect(normalizeAssetFolders(allValid, folders)).toBe(allValid);
    // Original objects are not mutated.
    expect(assets.find((a) => a.id === 'v2')!.folderId).toBe('gone');
  });
});
