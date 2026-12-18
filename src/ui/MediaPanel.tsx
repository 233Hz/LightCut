import { useMemo, useRef, useState } from 'react';
import { Film, Folder, Image as ImageIcon, LayoutGrid, Loader2, Music, Upload } from 'lucide-react';
import clsx from 'clsx';
import type { Asset } from '../core/types';
import { formatBytes, formatShortTime } from '../core/time';
import type { MediaKindFilter } from '../core/library';
import { useEditorStore } from '../store/editor';
import { useClock } from '../engine/clock';
import { ASSET_GRAB_MIME, ASSET_IMAGE_MIME, ASSET_MIME } from './dnd';
import { AssetContextMenu } from './AssetContextMenu';

const ACCEPT =
  'video/*,audio/*,image/*,.mp4,.mov,.m4v,.webm,.mkv,.avi,.mp3,.wav,.m4a,.aac,.flac,.ogg,.opus,.png,.jpg,.jpeg,.webp,.gif,.bmp,.avif';

const KIND_LABEL: Record<Asset['kind'], string> = {
  video: '视频',
  audio: '音频',
  image: '图片',
};

const KIND_FILTERS: { value: MediaKindFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'video', label: '视频' },
  { value: 'audio', label: '音频' },
  { value: 'image', label: '图片' },
];

function KindIcon({ kind, size = 16 }: { kind: Asset['kind']; size?: number }) {
  if (kind === 'audio') return <Music size={size} />;
  if (kind === 'image') return <ImageIcon size={size} />;
  return <Film size={size} />;
}

function assetMeta(asset: Asset): string {
  const parts: string[] = [];
  if (asset.kind === 'image') parts.push(`${asset.width}×${asset.height}`);
  else parts.push(formatShortTime(asset.durationUs));
  parts.push(formatBytes(asset.size));
  return parts.join(' · ');
}

function assetDurationLabel(asset: Asset): string | null {
  if (asset.kind === 'image' || asset.durationUs <= 0) return null;
  const total = Math.max(0, Math.round(asset.durationUs / 1_000_000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function CategoryIcon({ kind, size = 16 }: { kind: MediaKindFilter; size?: number }) {
  if (kind === 'video') return <Film size={size} />;
  if (kind === 'audio') return <Music size={size} />;
  if (kind === 'image') return <ImageIcon size={size} />;
  return <LayoutGrid size={size} />;
}

export function MediaPanel() {
  const assets = useEditorStore((s) => s.assets);
  const project = useEditorStore((s) => s.project);
  const mediaKind = useEditorStore((s) => s.mediaKind);
  const importingCount = useEditorStore((s) => s.importingCount);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [menu, setMenu] = useState<{ assetId: string; x: number; y: number } | null>(null);

  const openPicker = () => inputRef.current?.click();
  const act = () => useEditorStore.getState();

  const handleFiles = (fileList: FileList | File[] | null) => {
    if (!fileList) return;
    const files = Array.from(fileList);
    if (files.length > 0) void act().importFiles(files);
  };

  const addToTimeline = (asset: Asset) => {
    act().addAssetToTimeline(asset.id, { atUs: useClock.getState().timeUs });
  };

  // ---- Filters -----------------------------------------------------------
  const shownAssets = useMemo(
    () => (mediaKind === 'all' ? assets : assets.filter((asset) => asset.kind === mediaKind)),
    [assets, mediaKind],
  );
  const usedAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const track of project.tracks) {
      for (const clip of track.clips) {
        if (clip.assetId) ids.add(clip.assetId);
      }
    }
    return ids;
  }, [project]);

  return (
    <aside className="media-panel">
      <div className="panel-head">
        <div className="panel-title">素材库</div>
        <button className="btn btn-soft sm" onClick={openPicker} title="导入本地视频、音频或图片">
          <Upload size={14} />
          导入
        </button>
      </div>

      <input
        ref={inputRef}
        className="visually-hidden"
        type="file"
        multiple
        accept={ACCEPT}
        onChange={(e) => {
          handleFiles(e.target.files);
          e.target.value = '';
        }}
      />

      <div className="media-categories" role="tablist" aria-label="素材分类">
        {KIND_FILTERS.map((option) => (
          <button
            key={option.value}
            role="tab"
            aria-selected={mediaKind === option.value}
            className={clsx('media-category', mediaKind === option.value && 'active')}
            title={`只看${option.label === '全部' ? '全部' : KIND_LABEL[option.value as Asset['kind']]}素材`}
            onClick={() => act().setMediaKind(option.value)}
          >
            <span className="media-category-icon">
              <CategoryIcon kind={option.value} />
            </span>
            <span className="media-category-label">{option.label}</span>
          </button>
        ))}
      </div>

      <div className="asset-list">
        {importingCount > 0 &&
          Array.from({ length: importingCount }).map((_, i) => (
            <div className="asset-card importing" key={`importing-${i}`}>
              <div className="asset-thumb">
                <Loader2 size={18} className="spin" />
              </div>
              <div className="asset-info">
                <div className="asset-name">正在解析媒体…</div>
                <div className="asset-meta">读取时长、编码与缩略图</div>
              </div>
            </div>
          ))}

        {shownAssets.map((asset) => {
          const used = usedAssetIds.has(asset.id);
          const durationLabel = assetDurationLabel(asset);
          return (
            <div
              key={asset.id}
              className="asset-card"
              draggable
              onDragStart={(e) => {
                setMenu(null);
                const rect = e.currentTarget.getBoundingClientRect();
                const thumb = e.currentTarget.querySelector<HTMLElement>('.asset-thumb');
                if (thumb) {
                  // Drag only the thumbnail: the browser's default drag image for the card
                  // would also include the filename / metadata underneath it.
                  const thumbRect = thumb.getBoundingClientRect();
                  const offsetX = Math.max(0, Math.min(e.clientX - thumbRect.left, thumbRect.width));
                  const offsetY = Math.max(0, Math.min(e.clientY - thumbRect.top, thumbRect.height));
                  e.dataTransfer.setDragImage(thumb, offsetX, offsetY);
                }
                e.dataTransfer.setData(ASSET_GRAB_MIME, String(Math.max(0, e.clientX - rect.left)));
                e.dataTransfer.setData(ASSET_MIME, asset.id);
                e.dataTransfer.setData('text/plain', asset.name);
                if (asset.kind === 'image') e.dataTransfer.setData(ASSET_IMAGE_MIME, asset.id);
                e.dataTransfer.effectAllowed = 'copyMove';
              }}
              onDoubleClick={() => addToTimeline(asset)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setMenu({ assetId: asset.id, x: e.clientX, y: e.clientY });
              }}
              title={
                `${asset.name}\n双击添加到时间线，或拖到指定轨道；右键查看更多操作` +
                (asset.kind === 'image' ? '\n拖到预览画面可叠加到当前画面' : '')
              }
            >
              <div className={clsx('asset-thumb', `kind-${asset.kind}`)}>
                {asset.thumbnail ? (
                  <img src={asset.thumbnail} alt="" draggable={false} />
                ) : (
                  <KindIcon kind={asset.kind} size={20} />
                )}
                {used && <span className="asset-used-badge">已添加</span>}
                {durationLabel && <span className="asset-duration-badge">{durationLabel}</span>}
                {asset.kind === 'audio' && asset.thumbnail && (
                  <span className="asset-kind-dot">
                    <Music size={11} />
                  </span>
                )}
                {asset.warning && <span className="asset-warn-dot" title={asset.warning} />}
              </div>
              <div className="asset-info">
                <div className="asset-name" title={asset.name}>
                  {asset.name}
                </div>
                <div className="asset-meta">
                  <KindIcon kind={asset.kind} size={12} />
                  {assetMeta(asset)}
                </div>
              </div>
            </div>
          );
        })}

        {shownAssets.length === 0 && importingCount === 0 && (
          <div className="empty-state">
            <div className="empty-icon">{assets.length === 0 ? <Film size={20} /> : <Folder size={20} />}</div>
            <div className="empty-title">{assets.length === 0 ? '素材库为空' : '当前分类没有素材'}</div>
            <div className="empty-sub">
              {assets.length === 0
                ? '点击右上角「导入」或直接把文件拖到窗口，文件仅保存在本机，首段素材会自动加入时间线。'
                : '切换上方分类查看其他素材，也可以继续导入新素材。'}
            </div>
          </div>
        )}
      </div>

      <div className="panel-foot">
        <span className="dot" />
        可拖入文件导入 · 拖动素材到时间线 · 右键查看操作
      </div>

      {menu && (
        <AssetContextMenu
          key={menu.assetId}
          assetId={menu.assetId}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
        />
      )}
    </aside>
  );
}
