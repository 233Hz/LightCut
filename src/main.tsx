import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import { useEditorStore } from './store/editor';
import { useClock } from './engine/clock';
import { previewEngine } from './engine/preview';
import { useExportStore } from './engine/exporter';
import { initTheme } from './ui/theme';

initTheme();

const container = document.getElementById('root');
if (!container) throw new Error('Root container #root not found');

if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__lightcut = {
    useEditorStore,
    useClock,
    previewEngine,
    useExportStore,
  };
}

createRoot(container).render(<App />);
