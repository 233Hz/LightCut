import { useRef } from 'react';
import { Film, Image as ImageIcon, Loader2, Music, Plus, Trash2, Upload } from 'lucide-react';
import clsx from 'clsx';
import type { Asset } from '../core/types';
import { formatBytes, formatShortTime } from '../core/time';
import { useEditorStore } from '../store/editor';
import { useClock } from '../engine/clock';
import { ASSET_MIME } from './dnd';

const ACCEPT =
  'video/*,audio/*,image/*,.mp4,.mov,.m4v,.webm,.mkv,.avi,.mp3,.wav,.m4a,.aac,.flac,.ogg,.opus,.png,.jpg,.jpeg,.webp,.gif,.bmp,.avif';

const KIND_LABEL: Record<Asset['kind'], string> = {
  video: '视频',
  audio: '音频',
  image: '图片',
};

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

export function MediaPanel() {
  const assets = useEditorStore((s) => s.assets);
  const importingCount = useEditorStore((s) => s.importingCount);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const openPicker = () => inputRef.current?.click();

  const handleFiles = (fileList: FileList | File[] | null) => {
    if (!fileList) return;
    const files = Array.from(fileList);
    if (files.length > 0) void useEditorStore.getState().importFiles(files);
  };

  const addToTimeline = (asset: Asset) => {
    useEditorStore.getState().addAssetToTimeline(asset.id, { atUs: useClock.getState().timeUs });
  };

  return (
    <aside className="media-panel">
      <div className="panel-head">
        <div className="panel-title">
          素材库
          {assets.length > 0 && <span className="count-badge">{assets.length}</span>}
        </div>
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

      <button className="import-zone" onClick={openPicker} title="选择本地文件，或直接把文件拖到这里">
        <span className="import-zone-icon">
          <Upload size={16} />
        </span>
        <span className="import-zone-text">
          <strong>导入素材</strong>
          <small>
            点击选择或拖入文件
            <br />
            视频 · 音频 · 图片
          </small>
        </span>
      </button>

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

        {assets.map((asset) => (
          <div
            key={asset.id}
            className="asset-card"
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(ASSET_MIME, asset.id);
              e.dataTransfer.setData('text/plain', asset.name);
              e.dataTransfer.effectAllowed = 'copy';
            }}
            onDoubleClick={() => addToTimeline(asset)}
            title={`${asset.name}\n双击添加到时间线，或拖到指定轨道`}
          >
            <div className={clsx('asset-thumb', `kind-${asset.kind}`)}>
              {asset.thumbnail ? (
                <img src={asset.thumbnail} alt="" draggable={false} />
              ) : (
                <KindIcon kind={asset.kind} size={20} />
              )}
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
            <div className="asset-actions">
              <button
                className="icon-btn sm accent"
                title="添加到时间线（播放头位置）"
                onClick={(e) => {
                  e.stopPropagation();
                  addToTimeline(asset);
                }}
              >
                <Plus size={16} />
              </button>
              <button
                className="icon-btn sm danger"
                title="从素材库删除"
                onClick={(e) => {
                  e.stopPropagation();
                  void useEditorStore.getState().removeAsset(asset.id);
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        ))}

        {assets.length === 0 && importingCount === 0 && (
          <div className="empty-state">
            <div className="empty-icon">
              <Film size={20} />
            </div>
            <div className="empty-title">素材库为空</div>
            <div className="empty-sub">导入视频、音频或图片。文件仅保存在本机，首段素材会自动加入时间线。</div>
          </div>
        )}
      </div>

      <div className="panel-foot">
        <span className="dot" />
        可直接将本地文件拖入窗口导入
      </div>
    </aside>
  );
}
