import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  AlertTriangle,
  AlignCenter,
  AlignLeft,
  AlignRight,
  Check,
  ChevronRight,
  Diamond,
  Plus,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import clsx from 'clsx';
import {
  DEFAULT_PROPS,
  DEFAULT_TEXT_STYLE,
  TRANSITION_LABELS,
  type AnimatableProp,
  type Clip,
  type Easing,
  type FontFamilyKey,
  type Keyframe,
  type Project,
  type TextStyle,
  type Transition,
  type TransitionType,
} from '../core/types';
import { MIN_CLIP_US, US, clamp, formatShortTime } from '../core/time';
import { sampleProp } from '../core/animation';
import {
  MAX_SPEED,
  MAX_TRANSITION_US,
  MIN_SPEED,
  MIN_TRANSITION_US,
  clipHasAudio,
  findClip,
  findTrack,
  getProjectDuration,
  isVisualKind,
} from '../core/project';
import { previewEngine } from '../engine/preview';
import { imagePlacement, type ImageAnchor } from '../core/render';
import { useClock } from '../engine/clock';
import { useEditorStore } from '../store/editor';
import { usePausedPlayhead } from './hooks';

const EASING_OPTIONS: { value: Easing; label: string }[] = [
  { value: 'linear', label: '线性' },
  { value: 'easeIn', label: '缓入' },
  { value: 'easeOut', label: '缓出' },
  { value: 'easeInOut', label: '缓入缓出' },
  { value: 'hold', label: '保持' },
];

const PROP_LABELS: Record<AnimatableProp, string> = {
  x: '水平位置 X',
  y: '垂直位置 Y',
  scale: '缩放',
  rotation: '旋转',
  opacity: '不透明度',
  volume: '音量',
  brightness: '亮度',
  contrast: '对比度',
  saturation: '饱和度',
};

const TRANSITION_TYPES: TransitionType[] = [
  'dissolve',
  'dipBlack',
  'dipWhite',
  'wipeLeft',
  'wipeRight',
  'slideLeft',
  'slideRight',
];

const TRANSITION_DESC: Record<TransitionType, string> = {
  dissolve: '前后画面柔和叠化',
  dipBlack: '先淡入黑场，再淡出',
  dipWhite: '先淡入白场，再淡出',
  wipeLeft: '新画面从左侧划入',
  wipeRight: '新画面从右侧划入',
  slideLeft: '整体画面向左推',
  slideRight: '整体画面向右推',
};

interface RangeMeta {
  min: number;
  max: number;
  step: number;
  suffix: string;
  toDisplay: (value: number) => string;
  fromDisplay: (raw: string) => number | null;
}

function percentMeta(min: number, max: number): RangeMeta {
  return {
    min,
    max,
    step: 0.01,
    suffix: '%',
    toDisplay: (v) => String(Math.round(v * 100)),
    fromDisplay: (raw) => {
      const n = Number(raw.replace(/[%\s]/g, ''));
      return Number.isFinite(n) ? n / 100 : null;
    },
  };
}

function getRangeMeta(prop: AnimatableProp, project: Project): RangeMeta {
  switch (prop) {
    case 'x':
      return {
        min: -project.width,
        max: project.width,
        step: 1,
        suffix: 'px',
        toDisplay: (v) => String(Math.round(v)),
        fromDisplay: (raw) => {
          const n = Number(raw.replace(/[px\s]/gi, ''));
          return Number.isFinite(n) ? n : null;
        },
      };
    case 'y':
      return {
        min: -project.height,
        max: project.height,
        step: 1,
        suffix: 'px',
        toDisplay: (v) => String(Math.round(v)),
        fromDisplay: (raw) => {
          const n = Number(raw.replace(/[px\s]/gi, ''));
          return Number.isFinite(n) ? n : null;
        },
      };
    case 'scale':
      return {
        min: 0.1,
        max: 4,
        step: 0.01,
        suffix: '×',
        toDisplay: (v) => v.toFixed(2),
        fromDisplay: (raw) => {
          const n = Number(raw.replace(/[×x\s]/gi, ''));
          return Number.isFinite(n) ? n : null;
        },
      };
    case 'rotation':
      return {
        min: -180,
        max: 180,
        step: 1,
        suffix: '°',
        toDisplay: (v) => String(Math.round(v)),
        fromDisplay: (raw) => {
          const n = Number(raw.replace(/[°\s]/g, ''));
          return Number.isFinite(n) ? n : null;
        },
      };
    case 'opacity':
      return percentMeta(0, 1);
    case 'volume':
      return percentMeta(0, 2);
    case 'brightness':
    case 'contrast':
    case 'saturation':
      return percentMeta(0, 2);
  }
}

/* -------------------------------------------------------------------------- */
/*  Inspector tabs                                                             */
/* -------------------------------------------------------------------------- */

interface InspectorTab {
  id: string;
  label: string;
  content: ReactNode;
}

function InspectorTabs({
  tabs,
  ariaLabel,
  header,
}: {
  tabs: InspectorTab[];
  ariaLabel: string;
  header?: ReactNode;
}) {
  const [requested, setRequested] = useState(tabs[0]?.id ?? '');
  const activeId = tabs.some((t) => t.id === requested) ? requested : (tabs[0]?.id ?? '');
  const active = tabs.find((t) => t.id === activeId);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    panelRef.current?.closest('.insp-scroll')?.scrollTo({ top: 0 });
  }, [activeId]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (tabs.length === 0) return;
    const current = Math.max(0, tabs.findIndex((t) => t.id === activeId));
    let next = current;
    if (e.key === 'ArrowRight') next = (current + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else return;
    e.preventDefault();
    setRequested(tabs[next].id);
    tabRefs.current[next]?.focus();
  };

  const tabList = (
    <div className="insp-tabs" role="tablist" aria-label={ariaLabel} onKeyDown={onKeyDown}>
      {tabs.map((tab, index) => {
        const selected = tab.id === activeId;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              tabRefs.current[index] = el;
            }}
            id={`insp-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={`insp-panel-${tab.id}`}
            tabIndex={selected ? 0 : -1}
            className={clsx('insp-tab', selected && 'active')}
            onClick={() => setRequested(tab.id)}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );

  return (
    <>
      {header ? (
        <div className="insp-sticky">
          {header}
          {tabList}
        </div>
      ) : (
        tabList
      )}
      {active && (
        <div
          ref={panelRef}
          className="insp-tab-panel"
          id={`insp-panel-${active.id}`}
          role="tabpanel"
          aria-labelledby={`insp-tab-${active.id}`}
        >
          {active.content}
        </div>
      )}
    </>
  );
}

/* -------------------------------------------------------------------------- */
/*  Numeric input                                                              */
/* -------------------------------------------------------------------------- */

function NumField({
  value,
  meta,
  label,
  onCommit,
  clampToRange = true,
}: {
  value: number;
  meta: RangeMeta;
  label: string;
  onCommit: (value: number) => void;
  clampToRange?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const parsed = meta.fromDisplay(draft);
    setDraft(null);
    if (parsed === null || !Number.isFinite(parsed)) return;
    onCommit(clampToRange ? clamp(parsed, meta.min, meta.max) : parsed);
  };
  return (
    <div className="num-wrap">
      <input
        className="num-input"
        aria-label={label}
        spellCheck={false}
        inputMode="decimal"
        value={draft ?? meta.toDisplay(value)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            commit();
            e.currentTarget.blur();
          } else if (e.key === 'Escape') {
            setDraft(null);
            e.currentTarget.blur();
          }
        }}
      />
      <span className="num-suffix">{meta.suffix}</span>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Animatable property row (slider + numeric + keyframes)                     */
/* -------------------------------------------------------------------------- */

function PropRow({
  clip,
  prop,
  project,
  localTimeUs,
  playheadUs,
}: {
  clip: Clip;
  prop: AnimatableProp;
  project: Project;
  localTimeUs: number;
  playheadUs: number | null;
}) {
  const meta = getRangeMeta(prop, project);
  const keys = clip.keyframes[prop] ?? [];
  const sortedKeys = [...keys].sort((a, b) => a.timeUs - b.timeUs);
  const hasKeys = sortedKeys.length > 0;
  const value = sampleProp(clip, prop, localTimeUs);
  const baseValue = clip.props[prop];
  const defaultValue = DEFAULT_PROPS[prop];
  const atKey: Keyframe | undefined =
    playheadUs !== null ? sortedKeys.find((k) => Math.abs(k.timeUs - localTimeUs) <= 600) : undefined;
  const pct = clamp((value - meta.min) / (meta.max - meta.min), 0, 1) * 100;
  const isDefault = !hasKeys && Math.abs(baseValue - defaultValue) < 1e-6;

  return (
    <div className="prop">
      <div className="prop-head">
        <span className="prop-label">
          {PROP_LABELS[prop]}
          {hasKeys && <span className="kf-count">{sortedKeys.length}</span>}
        </span>
        <div className="prop-tools">
          <button
            className="reset-btn"
            disabled={isDefault}
            title="重置为默认值（并清除该属性的关键帧）"
            onClick={() => useEditorStore.getState().resetPropValue(clip.id, prop)}
          >
            <RotateCcw size={12} />
          </button>
          <button
            className={clsx('kf-btn', hasKeys && 'has-keys', atKey && 'at-key')}
            title={
              atKey
                ? '移除播放头处的关键帧'
                : hasKeys
                  ? '在播放头处添加关键帧'
                  : '在播放头处添加关键帧（开启后调整数值会自动更新/新增关键帧）'
            }
            onClick={() => useEditorStore.getState().toggleKeyframeAtPlayhead(clip.id, prop)}
          >
            <Diamond size={13} />
          </button>
        </div>
      </div>
      <div className="prop-body">
        <input
          className="range"
          type="range"
          aria-label={PROP_LABELS[prop]}
          min={meta.min}
          max={meta.max}
          step={meta.step}
          value={clamp(value, meta.min, meta.max)}
          style={{ ['--p' as string]: `${pct}%` }}
          onPointerDown={() => useEditorStore.getState().beginGesture()}
          onPointerUp={() => useEditorStore.getState().endGesture()}
          onPointerCancel={() => useEditorStore.getState().endGesture()}
          onKeyDown={() => useEditorStore.getState().beginGesture()}
          onKeyUp={() => useEditorStore.getState().endGesture()}
          onBlur={() => useEditorStore.getState().endGesture()}
          onChange={(e) => useEditorStore.getState().applyProp(clip.id, prop, Number(e.target.value))}
        />
        <NumField
          value={value}
          meta={meta}
          label={PROP_LABELS[prop]}
          onCommit={(v) => {
            const store = useEditorStore.getState();
            store.beginGesture();
            store.applyProp(clip.id, prop, v);
            store.endGesture();
          }}
        />
      </div>

      {hasKeys && (
        <div className="kf-area">
          <div className="kf-chips">
            {sortedKeys.map((k) => (
              <button
                key={k.id}
                className={clsx('kf-chip', atKey?.id === k.id && 'active')}
                title={`跳转到 ${(k.timeUs / US).toFixed(2)}s 的关键帧`}
                onClick={() => previewEngine.seekTo(clip.startUs + k.timeUs)}
              >
                {(k.timeUs / US).toFixed(2)}s
              </button>
            ))}
          </div>
          {atKey ? (
            <div className="kf-edit">
              <span className="kf-edit-label">缓动</span>
              <select
                className="field-select sm"
                value={atKey.easing}
                title="此关键帧到下一个关键帧之间的缓动方式"
                onChange={(e) =>
                  useEditorStore
                    .getState()
                    .setKeyframeEasingById(clip.id, prop, atKey.id, e.target.value as Easing)
                }
              >
                {EASING_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <button
                className="icon-btn xs danger"
                title="删除此关键帧"
                onClick={() => useEditorStore.getState().removeKeyframeById(clip.id, prop, atKey.id)}
              >
                <X size={13} />
              </button>
            </div>
          ) : (
            <div className="kf-tip">点击上方菱形打点；点击时间标签跳转并设置缓动。</div>
          )}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Color field                                                                */
/* -------------------------------------------------------------------------- */

function normalizeHex(value: string): string {
  if (/^#[0-9a-fA-F]{6}/.test(value)) return value.slice(0, 7);
  if (/^#[0-9a-fA-F]{3}$/.test(value)) {
    return `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}`;
  }
  return '#ffffff';
}

function ColorField({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const isTransparent = value === 'transparent' || value === 'none';
  return (
    <label className={clsx('color-field', disabled && 'disabled')} title={label}>
      <span
        className={clsx('color-swatch', isTransparent && 'transparent')}
        style={isTransparent ? undefined : { background: value }}
      />
      <span className="color-label">{label}</span>
      <input
        type="color"
        aria-label={label}
        value={normalizeHex(value)}
        disabled={disabled}
        onFocus={() => useEditorStore.getState().beginGesture()}
        onBlur={() => useEditorStore.getState().endGesture()}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

/* -------------------------------------------------------------------------- */
/*  Text section                                                               */
/* -------------------------------------------------------------------------- */

function TextSection({ clip }: { clip: Clip }) {
  const style: TextStyle = { ...DEFAULT_TEXT_STYLE, ...clip.textStyle };
  const update = (patch: Partial<TextStyle>) => useEditorStore.getState().setTextStyle(clip.id, patch);
  const hasBg = Boolean(style.background && style.background !== 'transparent' && style.background !== 'none');
  const fontMeta: RangeMeta = {
    min: 24,
    max: 240,
    step: 1,
    suffix: 'px',
    toDisplay: (v) => String(Math.round(v)),
    fromDisplay: (raw) => {
      const n = Number(raw.replace(/[px\s]/gi, ''));
      return Number.isFinite(n) ? n : null;
    },
  };
  const strokeMeta: RangeMeta = {
    min: 0,
    max: 16,
    step: 0.5,
    suffix: 'px',
    toDisplay: (v) => String(Math.round(v * 10) / 10),
    fromDisplay: (raw) => {
      const n = Number(raw.replace(/[px\s]/gi, ''));
      return Number.isFinite(n) ? n : null;
    },
  };
  const fontPct = clamp((style.fontSize - fontMeta.min) / (fontMeta.max - fontMeta.min), 0, 1) * 100;
  const strokePct = clamp((style.strokeWidth - strokeMeta.min) / (strokeMeta.max - strokeMeta.min), 0, 1) * 100;

  return (
    <section className="insp-section">
      <h3 className="section-title">文字</h3>
      <textarea
        className="text-input"
        rows={2}
        value={clip.text ?? ''}
        placeholder="输入文字内容，支持换行"
        spellCheck={false}
        aria-label="文字内容"
        onFocus={() => useEditorStore.getState().beginGesture()}
        onBlur={() => useEditorStore.getState().endGesture()}
        onChange={(e) => useEditorStore.getState().setTextContent(clip.id, e.target.value)}
      />
      <div className="field-grid two">
        <label className="field">
          <span>字体</span>
          <select
            className="field-select"
            value={style.fontFamily}
            onChange={(e) => update({ fontFamily: e.target.value as FontFamilyKey })}
          >
            <option value="sans">黑体 · 无衬线</option>
            <option value="serif">宋体 · 衬线</option>
            <option value="round">圆体</option>
            <option value="mono">等宽字体</option>
          </select>
        </label>
        <label className="field">
          <span>字重</span>
          <select
            className="field-select"
            value={style.fontWeight}
            onChange={(e) => update({ fontWeight: Number(e.target.value) })}
          >
            <option value={400}>常规</option>
            <option value={600}>半粗</option>
            <option value={700}>粗体</option>
            <option value={800}>特粗</option>
            <option value={900}>黑体</option>
          </select>
        </label>
      </div>

      <div className="prop">
        <div className="prop-head">
          <span className="prop-label">字号</span>
        </div>
        <div className="prop-body">
          <input
            className="range"
            type="range"
            aria-label="字号"
            min={fontMeta.min}
            max={fontMeta.max}
            step={fontMeta.step}
            value={style.fontSize}
            style={{ ['--p' as string]: `${fontPct}%` }}
            onPointerDown={() => useEditorStore.getState().beginGesture()}
            onPointerUp={() => useEditorStore.getState().endGesture()}
            onPointerCancel={() => useEditorStore.getState().endGesture()}
            onKeyDown={() => useEditorStore.getState().beginGesture()}
            onKeyUp={() => useEditorStore.getState().endGesture()}
            onBlur={() => useEditorStore.getState().endGesture()}
            onChange={(e) => update({ fontSize: Number(e.target.value) })}
          />
          <NumField
            value={style.fontSize}
            meta={fontMeta}
            label="字号"
            onCommit={(v) => {
              const store = useEditorStore.getState();
              store.beginGesture();
              store.setTextStyle(clip.id, { fontSize: v });
              store.endGesture();
            }}
          />
        </div>
      </div>

      <div className="prop">
        <div className="prop-head">
          <span className="prop-label">描边粗细</span>
        </div>
        <div className="prop-body">
          <input
            className="range"
            type="range"
            aria-label="描边粗细"
            min={strokeMeta.min}
            max={strokeMeta.max}
            step={strokeMeta.step}
            value={style.strokeWidth}
            style={{ ['--p' as string]: `${strokePct}%` }}
            onPointerDown={() => useEditorStore.getState().beginGesture()}
            onPointerUp={() => useEditorStore.getState().endGesture()}
            onPointerCancel={() => useEditorStore.getState().endGesture()}
            onKeyDown={() => useEditorStore.getState().beginGesture()}
            onKeyUp={() => useEditorStore.getState().endGesture()}
            onBlur={() => useEditorStore.getState().endGesture()}
            onChange={(e) => update({ strokeWidth: Number(e.target.value) })}
          />
          <NumField
            value={style.strokeWidth}
            meta={strokeMeta}
            label="描边粗细"
            onCommit={(v) => {
              const store = useEditorStore.getState();
              store.beginGesture();
              store.setTextStyle(clip.id, { strokeWidth: v });
              store.endGesture();
            }}
          />
        </div>
      </div>

      <div className="color-grid">
        <ColorField label="文字颜色" value={style.color} onChange={(v) => update({ color: v })} />
        <ColorField label="描边颜色" value={style.strokeColor} onChange={(v) => update({ strokeColor: v })} />
      </div>

      <div className="switch-row">
        <div>
          <div className="switch-label">文字底衬</div>
          <div className="switch-sub">在文字后方添加圆角底色，提升可读性</div>
        </div>
        <button
          className={clsx('switch', hasBg && 'on')}
          role="switch"
          aria-checked={hasBg}
          aria-label="文字底衬"
          onClick={() => update({ background: hasBg ? 'transparent' : '#101218b3' })}
        >
          <span />
        </button>
      </div>
      {hasBg && (
        <div className="color-grid">
          <ColorField
            label="底衬颜色"
            value={style.background}
            onChange={(v) => update({ background: `${normalizeHex(v)}b3` })}
          />
        </div>
      )}

      <div className="align-row">
        <span className="prop-label">对齐</span>
        <div className="segmented">
          {(
            [
              ['left', AlignLeft, '左对齐'],
              ['center', AlignCenter, '居中'],
              ['right', AlignRight, '右对齐'],
            ] as const
          ).map(([value, Icon, label]) => (
            <button
              key={value}
              className={clsx('seg-btn', style.align === value && 'active')}
              title={label}
              aria-label={label}
              onClick={() => update({ align: value })}
            >
              <Icon size={14} />
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/*  Fades                                                                      */
/* -------------------------------------------------------------------------- */

function FadeRow({ clip, edge }: { clip: Clip; edge: 'in' | 'out' }) {
  const maxSec = Math.max(0.1, clip.durationUs / US);
  const valueUs = edge === 'in' ? clip.fadeInUs : clip.fadeOutUs;
  const valueSec = valueUs / US;
  const pct = clamp(valueSec / maxSec, 0, 1) * 100;
  const meta: RangeMeta = {
    min: 0,
    max: maxSec,
    step: 0.05,
    suffix: 's',
    toDisplay: (v) => v.toFixed(2),
    fromDisplay: (raw) => {
      const n = Number(raw.replace(/[s\s]/gi, ''));
      return Number.isFinite(n) ? n : null;
    },
  };
  return (
    <div className="prop">
      <div className="prop-head">
        <span className="prop-label">{edge === 'in' ? '淡入' : '淡出'}</span>
      </div>
      <div className="prop-body">
        <input
          className="range"
          type="range"
          aria-label={edge === 'in' ? '淡入时长' : '淡出时长'}
          min={0}
          max={maxSec}
          step={0.05}
          value={Math.min(valueSec, maxSec)}
          style={{ ['--p' as string]: `${pct}%` }}
          onPointerDown={() => useEditorStore.getState().beginGesture()}
          onPointerUp={() => useEditorStore.getState().endGesture()}
          onPointerCancel={() => useEditorStore.getState().endGesture()}
          onKeyDown={() => useEditorStore.getState().beginGesture()}
          onKeyUp={() => useEditorStore.getState().endGesture()}
          onBlur={() => useEditorStore.getState().endGesture()}
          onChange={(e) =>
            useEditorStore.getState().setFadeTime(clip.id, edge, Math.round(Number(e.target.value) * US))
          }
        />
        <NumField
          value={valueSec}
          meta={meta}
          label={edge === 'in' ? '淡入时长（秒）' : '淡出时长（秒）'}
          onCommit={(v) => useEditorStore.getState().setFadeTime(clip.id, edge, Math.round(v * US))}
        />
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Speed                                                                      */
/* -------------------------------------------------------------------------- */

const SPEED_PRESETS = [0.25, 0.5, 1, 1.5, 2, 4];

function SpeedSection({ clip, hasAudio }: { clip: Clip; hasAudio: boolean }) {
  const speed = clip.speed;
  const extreme = speed < 0.5 || speed > 2;
  const meta: RangeMeta = {
    min: MIN_SPEED,
    max: MAX_SPEED,
    step: 0.05,
    suffix: '×',
    toDisplay: (v) => v.toFixed(2),
    fromDisplay: (raw) => {
      const n = Number(raw.replace(/[×x\s]/gi, ''));
      return Number.isFinite(n) ? n : null;
    },
  };
  return (
    <section className="insp-section">
      <h3 className="section-title">速度</h3>
      <div className="speed-row">
        <div className="speed-presets">
          {SPEED_PRESETS.map((preset) => (
            <button
              key={preset}
              className={clsx('preset-btn', Math.abs(speed - preset) < 0.005 && 'active')}
              title={preset === 1 ? '原速' : `${preset} 倍速`}
              onClick={() => useEditorStore.getState().setSpeed(clip.id, preset)}
            >
              {preset}×
            </button>
          ))}
        </div>
        <NumField
          value={speed}
          meta={meta}
          label="自定义速度"
          onCommit={(v) => useEditorStore.getState().setSpeed(clip.id, Math.round(v * 100) / 100)}
        />
      </div>

      {hasAudio && Math.abs(speed - 1) > 0.002 && (
        <div className="switch-row">
          <div>
            <div className="switch-label">保持音调</div>
            <div className="switch-sub">
              {clip.preservePitch ? 'WSOLA 时间伸缩 · 变速不变调' : '传统变速 · 音调随速度升高或降低'}
            </div>
          </div>
          <button
            className={clsx('switch', clip.preservePitch && 'on')}
            role="switch"
            aria-checked={clip.preservePitch}
            aria-label="保持音调"
            onClick={() => useEditorStore.getState().setPreservePitch(clip.id, !clip.preservePitch)}
          >
            <span />
          </button>
        </div>
      )}

      {hasAudio && clip.preservePitch && extreme && (
        <p className="hint warn">
          <AlertTriangle size={13} />
          极端倍速（低于 0.5× 或高于 2×）下保持音调可能出现金属感或轻微失真，如听感不佳可关闭「保持音调」。
        </p>
      )}

      <p className="hint">变速会按比例改变片段时长，后续片段自动平移，关键帧按时间比例缩放。</p>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/*  Transitions (clip section)                                                 */
/* -------------------------------------------------------------------------- */

function TransitionSection({ project, clip }: { project: Project; clip: Clip }) {
  const track = findTrack(project, clip.trackId);
  if (!track) return null;
  const start = clip.startUs;
  const end = clip.startUs + clip.durationUs;
  const prev = track.clips.find((c) => c.id !== clip.id && c.startUs + c.durationUs === start);
  const next = track.clips.find((c) => c.id !== clip.id && c.startUs === end);
  const inTr = prev ? project.transitions.find((t) => t.fromClipId === prev.id && t.toClipId === clip.id) : undefined;
  const outTr = next ? project.transitions.find((t) => t.fromClipId === clip.id && t.toClipId === next.id) : undefined;
  const store = useEditorStore.getState();

  return (
    <section className="insp-section">
      <h3 className="section-title">转场</h3>

      <div className="tr-line">
        <div className="tr-line-info">
          <span className="tr-dir">入点</span>
          <span className="tr-desc">
            {prev ? `接「${prev.name}」` : '与上一片段未紧贴'}
          </span>
        </div>
        {prev && inTr && (
          <button className="tr-link" onClick={() => store.selectTransition(inTr.id)}>
            {TRANSITION_LABELS[inTr.type]} · {(inTr.durationUs / US).toFixed(2)}s
            <ChevronRight size={13} />
          </button>
        )}
        {prev && !inTr && (
          <button className="ghost-btn" onClick={() => store.addTransitionAtCut(prev.id, clip.id, 'dissolve')}>
            <Plus size={13} />
            添加转场
          </button>
        )}
      </div>

      <div className="tr-line">
        <div className="tr-line-info">
          <span className="tr-dir">出点</span>
          <span className="tr-desc">
            {next ? `接「${next.name}」` : '与下一片段未紧贴'}
          </span>
        </div>
        {next && outTr && (
          <button className="tr-link" onClick={() => store.selectTransition(outTr.id)}>
            {TRANSITION_LABELS[outTr.type]} · {(outTr.durationUs / US).toFixed(2)}s
            <ChevronRight size={13} />
          </button>
        )}
        {next && !outTr && (
          <button className="ghost-btn" onClick={() => store.addTransitionAtCut(clip.id, next.id, 'dissolve')}>
            <Plus size={13} />
            添加转场
          </button>
        )}
      </div>

      <p className="hint">转场以剪切点为中心，两侧各占一半时长。素材不足时定格边界帧、音频静音；也可在剪切点旁点击 ＋ 添加。</p>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/*  Image quick layout (size + anchor presets)                                 */
/* -------------------------------------------------------------------------- */

const IMAGE_SIZE_PRESETS: { label: string; scale: number }[] = [
  { label: '小', scale: 0.25 },
  { label: '中', scale: 0.35 },
  { label: '大', scale: 0.5 },
  { label: '满屏', scale: 1 },
];

const IMAGE_ANCHORS: { value: ImageAnchor; label: string }[] = [
  { value: 'topLeft', label: '左上' },
  { value: 'topRight', label: '右上' },
  { value: 'center', label: '居中' },
  { value: 'bottomLeft', label: '左下' },
  { value: 'bottomRight', label: '右下' },
];

function ImageLayoutSection({
  clip,
  project,
  natural,
}: {
  clip: Clip;
  project: Project;
  natural?: { width: number; height: number };
}) {
  const currentScale = clip.props.scale;
  const activeAnchor = IMAGE_ANCHORS.find(({ value }) => {
    const pos = imagePlacement(clip, project, natural, value);
    return Math.abs(pos.x - clip.props.x) <= 2 && Math.abs(pos.y - clip.props.y) <= 2;
  })?.value;

  return (
    <div className="img-quick">
      <div className="img-quick-row">
        <span className="img-quick-label">尺寸</span>
        <div className="speed-presets">
          {IMAGE_SIZE_PRESETS.map((preset) => (
            <button
              key={preset.label}
              className={clsx('preset-btn', Math.abs(currentScale - preset.scale) < 0.005 && 'active')}
              title={`缩放到 ${Math.round(preset.scale * 100)}%`}
              onClick={() => useEditorStore.getState().applyProps(clip.id, { scale: preset.scale })}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>
      <div className="img-quick-row">
        <span className="img-quick-label">位置</span>
        <div className="speed-presets">
          {IMAGE_ANCHORS.map((anchor) => (
            <button
              key={anchor.value}
              className={clsx('preset-btn', activeAnchor === anchor.value && 'active')}
              title={`将图片放到画面${anchor.label}`}
              onClick={() => {
                const pos = imagePlacement(clip, project, natural, anchor.value);
                useEditorStore.getState().applyProps(clip.id, { x: pos.x, y: pos.y });
              }}
            >
              {anchor.label}
            </button>
          ))}
        </div>
      </div>
      <p className="hint">图片叠加在当前画面之上，可在预览中直接拖动、缩放或旋转；没有主视频时图片会作为主画面满屏显示。</p>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Clip inspector                                                             */
/* -------------------------------------------------------------------------- */

const KIND_LABELS: Record<Clip['kind'], string> = {
  video: '视频',
  image: '图片',
  audio: '音频',
  text: '文字',
};

function ClipInspector({ project, clip, playheadUs }: { project: Project; clip: Clip; playheadUs: number | null }) {
  const assets = useEditorStore((s) => s.assets);
  const asset = clip.assetId ? assets.find((a) => a.id === clip.assetId) : undefined;
  const timeNow = playheadUs ?? useClock.getState().timeUs;
  const localTimeUs = clamp(timeNow - clip.startUs, 0, clip.durationUs);
  const visual = isVisualKind(clip.kind);
  const hasAudio = clipHasAudio(clip, asset);
  const label = clip.kind === 'text' ? (clip.text ?? '').split('\n')[0] || '文字' : clip.name || asset?.name || '片段';
  const animProps: AnimatableProp[] = ['x', 'y', 'scale', 'rotation'];
  const colorProps: AnimatableProp[] = ['opacity', 'brightness', 'contrast', 'saturation'];

  const tabs: InspectorTab[] = [];

  if (clip.kind === 'text') {
    tabs.push({ id: 'text', label: '文字', content: <TextSection clip={clip} /> });
  }

  if (visual) {
    tabs.push({
      id: 'visual',
      label: '画面',
      content: (
        <section className="insp-section">
          <h3 className="section-title">画面</h3>
          {clip.kind === 'image' && (
            <ImageLayoutSection
              clip={clip}
              project={project}
              natural={asset && asset.width > 0 && asset.height > 0 ? { width: asset.width, height: asset.height } : undefined}
            />
          )}
          <div className="group-label">变换</div>
          {animProps.map((prop) => (
            <PropRow
              key={prop}
              clip={clip}
              prop={prop}
              project={project}
              localTimeUs={localTimeUs}
              playheadUs={playheadUs}
            />
          ))}
          <div className="group-label">混合与调色</div>
          {colorProps.map((prop) => (
            <PropRow
              key={prop}
              clip={clip}
              prop={prop}
              project={project}
              localTimeUs={localTimeUs}
              playheadUs={playheadUs}
            />
          ))}
        </section>
      ),
    });
  }

  if (hasAudio) {
    tabs.push({
      id: 'audio',
      label: '声音',
      content: (
        <section className="insp-section">
          <h3 className="section-title">声音</h3>
          <PropRow
            clip={clip}
            prop="volume"
            project={project}
            localTimeUs={localTimeUs}
            playheadUs={playheadUs}
          />
          <p className="hint">100% 为原始响度；音量与淡入淡出、转场包络相乘。</p>
        </section>
      ),
    });
  }

  if (clip.kind === 'video' || clip.kind === 'audio') {
    tabs.push({
      id: 'speed',
      label: '速度',
      content: <SpeedSection clip={clip} hasAudio={hasAudio} />,
    });
  }

  tabs.push({
    id: 'transition',
    label: '转场',
    content: (
      <>
        <section className="insp-section">
          <h3 className="section-title">淡入淡出</h3>
          <FadeRow clip={clip} edge="in" />
          <FadeRow clip={clip} edge="out" />
          <p className="hint">作用于画面透明度与音量，在转场扩展区间内保持边界值。</p>
        </section>
        <TransitionSection project={project} clip={clip} />
      </>
    ),
  });

  return (
    <div className="insp-body">
      <InspectorTabs
        ariaLabel="片段属性"
        header={
          <div className="insp-head">
            <span className={clsx('kind-chip', `k-${clip.kind}`)}>{KIND_LABELS[clip.kind]}</span>
            <div className="insp-title" title={label}>
              {label}
            </div>
            <span className="insp-dur">{(clip.durationUs / US).toFixed(2)}s</span>
          </div>
        }
        tabs={tabs}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Transition inspector                                                       */
/* -------------------------------------------------------------------------- */

function TransitionInspector({ project, transition }: { project: Project; transition: Transition }) {
  const fromFound = findClip(project, transition.fromClipId);
  const toFound = findClip(project, transition.toClipId);
  if (!fromFound || !toFound) return null;
  const minSec = MIN_TRANSITION_US / US;
  const maxSec = Math.max(
    minSec,
    Math.min(MAX_TRANSITION_US, fromFound.clip.durationUs, toFound.clip.durationUs) / US,
  );
  const durSec = transition.durationUs / US;
  const pct = clamp((durSec - minSec) / Math.max(0.01, maxSec - minSec), 0, 1) * 100;
  const store = useEditorStore.getState();
  const meta: RangeMeta = {
    min: minSec,
    max: maxSec,
    step: 0.05,
    suffix: 's',
    toDisplay: (v) => v.toFixed(2),
    fromDisplay: (raw) => {
      const n = Number(raw.replace(/[s\s]/gi, ''));
      return Number.isFinite(n) ? n : null;
    },
  };

  const tabs: InspectorTab[] = [
    {
      id: 'type',
      label: '类型',
      content: (
        <section className="insp-section">
          <h3 className="section-title">转场类型</h3>
          <div className="tr-type-grid">
            {TRANSITION_TYPES.map((type) => (
              <button
                key={type}
                className={clsx('tr-type-btn', transition.type === type && 'active')}
                title={TRANSITION_DESC[type]}
                onClick={() => useEditorStore.getState().setTransitionType(transition.id, type)}
              >
                <span className={clsx('tr-mini', `t-${type}`)} aria-hidden="true" />
                <span>{TRANSITION_LABELS[type]}</span>
                {transition.type === type && <Check size={14} className="tr-check" />}
              </button>
            ))}
          </div>
          <p className="hint">{TRANSITION_DESC[transition.type]}。</p>
        </section>
      ),
    },
    {
      id: 'duration',
      label: '时长',
      content: (
        <section className="insp-section">
          <h3 className="section-title">转场时长</h3>
          <div className="prop">
            <div className="prop-body">
              <input
                className="range"
                type="range"
                aria-label="转场时长"
                min={minSec}
                max={maxSec}
                step={0.05}
                value={Math.min(maxSec, Math.max(minSec, durSec))}
                style={{ ['--p' as string]: `${pct}%` }}
                onPointerDown={() => useEditorStore.getState().beginGesture()}
                onPointerUp={() => useEditorStore.getState().endGesture()}
                onPointerCancel={() => useEditorStore.getState().endGesture()}
                onKeyDown={() => useEditorStore.getState().beginGesture()}
                onKeyUp={() => useEditorStore.getState().endGesture()}
                onBlur={() => useEditorStore.getState().endGesture()}
                onChange={(e) =>
                  useEditorStore
                    .getState()
                    .updateTransitionLive(transition.id, { durationUs: Math.round(Number(e.target.value) * US) })
                }
              />
              <NumField
                value={durSec}
                meta={meta}
                label="转场时长（秒）"
                onCommit={(v) =>
                  useEditorStore
                    .getState()
                    .updateTransitionLive(transition.id, { durationUs: Math.round(v * US) })
                }
              />
            </div>
          </div>
          <p className="hint">
            以剪切点为中心，两侧各 {(Math.min(durSec, maxSec) / 2).toFixed(2)}s；最长 {(maxSec).toFixed(2)}s（受两侧片段时长限制，最短 {minSec.toFixed(1)}s）。
          </p>
        </section>
      ),
    },
    {
      id: 'clips',
      label: '片段',
      content: (
        <>
          <section className="insp-section">
            <h3 className="section-title">连接片段</h3>
            <div className="tr-clips">
              <button className="tr-clip-btn" onClick={() => store.selectClip(fromFound.clip.id)} title="选中前一个片段">
                <span className="tr-clip-role">前</span>
                <span className="tr-clip-name">{fromFound.clip.name || '片段'}</span>
              </button>
              <ChevronRight size={14} className="tr-arrow" />
              <button className="tr-clip-btn" onClick={() => store.selectClip(toFound.clip.id)} title="选中后一个片段">
                <span className="tr-clip-role">后</span>
                <span className="tr-clip-name">{toFound.clip.name || '片段'}</span>
              </button>
            </div>
            <p className="hint">优先使用前后片段的素材余量；素材不足时画面定格边界帧，音频静音。</p>
          </section>

          <section className="insp-section">
            <button
              className="btn btn-danger-ghost full"
              onClick={() => useEditorStore.getState().removeTransitionById(transition.id)}
            >
              <Trash2 size={14} />
              删除转场
            </button>
          </section>
        </>
      ),
    },
  ];

  return (
    <div className="insp-body">
      <InspectorTabs
        ariaLabel="转场属性"
        header={
          <div className="insp-head">
            <span className="kind-chip k-transition">转场</span>
            <div className="insp-title">{TRANSITION_LABELS[transition.type]}</div>
            <span className="insp-dur">{durSec.toFixed(2)}s</span>
          </div>
        }
        tabs={tabs}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Project overview (no selection)                                            */
/* -------------------------------------------------------------------------- */

const SHORTCUTS: [string, string][] = [
  ['空格', '播放 / 暂停'],
  ['S 或 Ctrl+B', '在播放头处分割所选片段'],
  ['Delete', '删除所选内容'],
  ['Shift + Delete', '波纹删除（后续片段左移）'],
  ['Ctrl + D', '复制所选片段'],
  ['← / →', '逐帧移动（按住 Shift 每次 1 秒）'],
  ['Home / End', '跳到开头 / 结尾'],
  ['Ctrl + Z / Ctrl + Shift + Z', '撤销 / 重做'],
  ['Esc', '取消选择'],
];

function ProjectOverview({ project }: { project: Project }) {
  const assets = useEditorStore((s) => s.assets);
  const durationUs = getProjectDuration(project);
  const clipCount = project.tracks.reduce((n, t) => n + t.clips.length, 0);

  const tabs: InspectorTab[] = [
    {
      id: 'overview',
      label: '概览',
      content: (
        <>
          <div className="overview-hero">
            <div className="oh-icon">
              <SlidersHorizontal size={18} />
            </div>
            <div>
              <div className="oh-title">项目概览</div>
              <div className="oh-sub">选中片段或转场以编辑属性</div>
            </div>
          </div>

          <div className="stats-grid">
            <div className="stat">
              <div className="stat-v">{formatShortTime(durationUs)}</div>
              <div className="stat-k">时间线时长</div>
            </div>
            <div className="stat">
              <div className="stat-v">{clipCount}</div>
              <div className="stat-k">片段</div>
            </div>
            <div className="stat">
              <div className="stat-v">{project.tracks.length}</div>
              <div className="stat-k">轨道</div>
            </div>
            <div className="stat">
              <div className="stat-v">{assets.length}</div>
              <div className="stat-k">素材</div>
            </div>
          </div>

          <section className="insp-section">
            <h3 className="section-title">关键帧 · 变速 · 转场</h3>
            <p className="hint">
              选中片段后，点击属性右侧的 ◆ 在播放头处打关键帧，调整数值会更新当前关键帧；点击时间标签可设置缓动。
            </p>
            <p className="hint">支持 0.25×–4× 变速（可保持音调）、淡入淡出与 7 种转场，所有编辑均可用 Ctrl+Z 撤销。</p>
          </section>

          <div className="autosave-note">
            <ShieldCheck size={14} />
            项目自动保存在本机浏览器，刷新后恢复；素材不会离开这台设备。
          </div>
        </>
      ),
    },
    {
      id: 'shortcuts',
      label: '快捷键',
      content: (
        <section className="insp-section">
          <h3 className="section-title">快捷键</h3>
          <div className="shortcut-list">
            {SHORTCUTS.map(([keys, desc]) => (
              <div className="shortcut-row" key={keys}>
                <kbd>{keys}</kbd>
                <span>{desc}</span>
              </div>
            ))}
          </div>
        </section>
      ),
    },
  ];

  return (
    <div className="insp-body">
      <InspectorTabs ariaLabel="项目信息" tabs={tabs} />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Inspector root                                                             */
/* -------------------------------------------------------------------------- */

export function Inspector() {
  const project = useEditorStore((s) => s.project);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const selectedTransitionId = useEditorStore((s) => s.selectedTransitionId);
  const playheadUs = usePausedPlayhead();
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [selectedClipId, selectedTransitionId]);

  const found = selectedClipId ? findClip(project, selectedClipId) : null;
  const transition = selectedTransitionId
    ? project.transitions.find((t) => t.id === selectedTransitionId)
    : undefined;

  return (
    <aside className="inspector">
      <div className="panel-head">
        <div className="panel-title">属性</div>
        {found && <span className="panel-sub">已选片段</span>}
        {!found && transition && <span className="panel-sub">已选转场</span>}
      </div>
      <div className="insp-scroll" ref={scrollRef}>
        {found ? (
          <ClipInspector key={found.clip.id} project={project} clip={found.clip} playheadUs={playheadUs} />
        ) : transition ? (
          <TransitionInspector key={transition.id} project={project} transition={transition} />
        ) : (
          <ProjectOverview project={project} />
        )}
      </div>
    </aside>
  );
}
