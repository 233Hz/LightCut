import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import clsx from 'clsx';
import { useEditorStore } from '../store/editor';

export function Toasts() {
  const toast = useEditorStore((s) => s.toast);
  const dismiss = useEditorStore((s) => s.dismissToast);
  if (!toast) return null;
  const Icon = toast.tone === 'error' ? AlertTriangle : toast.tone === 'success' ? CheckCircle2 : Info;
  return (
    <div className="toast-layer" aria-live="polite">
      <div className={clsx('toast', `tone-${toast.tone}`)} role="status" onClick={dismiss}>
        <Icon size={16} />
        <span className="toast-text">{toast.message}</span>
        <button
          className="toast-close"
          title="关闭"
          onClick={(e) => {
            e.stopPropagation();
            dismiss();
          }}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
