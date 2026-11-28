import { useEffect, useState } from 'react';
import { ExternalLink, X, ZoomIn, ZoomOut } from 'lucide-react';

interface ImageLightboxModalProps {
  src: string;
  title: string;
  subtitle?: string;
  onClose: () => void;
}

export function ImageLightboxModal({ src, title, subtitle, onClose }: ImageLightboxModalProps) {
  const [zoom, setZoom] = useState<1 | 1.5 | 2>(1);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const cycleZoom = () => {
    setZoom(prev => (prev === 1 ? 1.5 : prev === 1.5 ? 2 : 1));
  };

  return (
    <div
      className="fixed inset-0 z-[100] bg-slate-950/85 backdrop-blur-xs flex flex-col p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div
        className="flex items-center justify-between gap-3 text-white bg-slate-900/80 border border-white/15 rounded-xl px-4 py-2.5 max-w-5xl w-full mx-auto shrink-0"
        onClick={e => e.stopPropagation()}
      >
        <div className="min-w-0">
          <div className="font-bold text-sm sm:text-base truncate">{title}</div>
          {subtitle && <div className="text-xs text-slate-300 font-mono truncate">{subtitle}</div>}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={cycleZoom}
            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-semibold inline-flex items-center gap-1"
            title="ขยาย / ย่อภาพ"
          >
            {zoom > 1 ? <ZoomOut size={15} /> : <ZoomIn size={15} />}
            <span>{Math.round(zoom * 100)}%</span>
          </button>
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-semibold inline-flex items-center gap-1"
            title="เปิดภาพในแท็บใหม่"
          >
            <ExternalLink size={15} />
            <span className="hidden sm:inline">เปิดเต็มจอ</span>
          </a>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-white/10 hover:bg-red-500/80 text-white transition-colors"
            aria-label="ปิดหน้าต่างขยายภาพ"
          >
            <X size={18} />
          </button>
        </div>
      </div>

      <div
        className="flex-1 min-h-0 flex items-center justify-center overflow-auto mt-3"
        onClick={onClose}
      >
        <img
          src={src}
          alt={title}
          onClick={e => {
            e.stopPropagation();
            cycleZoom();
          }}
          style={{ transform: `scale(${zoom})` }}
          className="max-h-[82vh] max-w-[90vw] object-contain rounded-xl shadow-2xl bg-white/5 transition-transform duration-200 cursor-zoom-in select-none"
        />
      </div>
    </div>
  );
}
