import { useSheetGestures } from '../../hooks/useSheetGestures';
import './DashboardDialogs.css';
import * as React from 'react';
import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Share2, Building2, ExternalLink } from 'lucide-react';
import { Button } from '../ui/Common';
import { Advertisement, AdvertisementService } from '../../services/advertisementService';

interface PartnershipDetailModalProps {
  ad: Advertisement;
  ads?: Advertisement[];
  onClose: () => void;
  onNavigate?: (ad: Advertisement) => void;
  /** When set, the viewer is not eligible: hide the CTA and show this reason instead. */
  ineligibleReason?: string;
}

export const PartnershipDetailModal: React.FC<PartnershipDetailModalProps> = ({ ad, ads = [], onClose, onNavigate, ineligibleReason }) => {
  const [visible, setVisible] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const currentIndex = ads.findIndex(a => a.id === ad.id);

  useEffect(() => {
    setVisible(true);
    const t = requestAnimationFrame(() => setIsOpen(true));
    return () => cancelAnimationFrame(t);
  }, []);

  const handleClose = () => {
    setIsOpen(false);
    setTimeout(() => { setVisible(false); onClose(); }, 320);
  };

  const gestures = useSheetGestures({
    onClose: handleClose,
    collapsedRatio: .5,
    onSwipe: direction => {
      const next = currentIndex + direction;
      if (onNavigate && currentIndex >= 0 && next >= 0 && next < ads.length) onNavigate(ads[next]);
    },
  });

  if (!visible) return null;

  const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 768;

  const sheetStyle: React.CSSProperties = {
    ...gestures.style,
    ...(isDesktop ? {
      opacity: isOpen ? 1 : 0,
      transform: `translate(-50%, -50%) scale(${isOpen ? 1 : 0.96})`,
      maxHeight: '85vh',
    } : { transform: `translateY(${isOpen ? 0 : window.innerHeight}px)` }),
  };

  return createPortal(
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-[54] bg-black/50 backdrop-blur-[2px]"
        style={{ opacity: isOpen ? 1 : 0, transition: 'opacity .3s ease', pointerEvents: isOpen ? 'auto' : 'none' }}
        onClick={handleClose}
      />

      {/* Sheet — mobile: bottom drawer | desktop: centered dialog */}
      <div
        role="dialog" aria-modal="true" aria-labelledby="partnership-detail-title"
        className="gesture-sheet chapter-dialog partnership-dialog fixed z-[55] flex flex-col bg-white shadow-2xl
          bottom-0 left-0 right-0 rounded-t-[28px]
          md:bottom-auto md:top-1/2 md:left-1/2 md:right-auto md:w-[560px] md:rounded-2xl"
        style={sheetStyle}
        {...gestures.bindings}
      >
        {/* Hero image */}
        <div className="chapter-dialog-hero relative h-56 w-full overflow-hidden shrink-0 rounded-t-[28px] md:rounded-t-2xl">
          {/* Drag handle */}
          <div className="absolute top-0 left-0 right-0 z-10 pt-3 pb-1 flex justify-center">
            <div className="w-9 h-1 rounded-full bg-white/60" />
          </div>
          <img src={ad.imageUrl} alt={ad.title} className="w-full h-full object-cover" />
          <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-black/20 to-transparent" />
          <div className="absolute top-3 left-3 right-3 flex justify-between items-center">
            <button
              onClick={handleClose}
              aria-label="Close partnership details"
              className="w-9 h-9 rounded-full bg-black/25 backdrop-blur-md flex items-center justify-center text-white hover:bg-black/40 transition-all"
            >
              <ArrowLeft size={18} />
            </button>
            <button
              aria-label="Share partnership"
              onClick={() => {
                if (navigator.share) {
                  navigator.share({ title: ad.title, text: ad.description, url: ad.linkUrl }).catch(() => {});
                } else if (ad.linkUrl) {
                  navigator.clipboard.writeText(ad.linkUrl);
                }
              }}
              className="w-9 h-9 rounded-full bg-black/25 backdrop-blur-md flex items-center justify-center text-white hover:bg-black/40 transition-all"
            >
              <Share2 size={18} />
            </button>
          </div>
          {/* Pagination dots */}
          {ads.length > 1 && (
            <div className="absolute bottom-8 left-0 right-0 z-20 flex justify-center gap-1.5">
              {ads.map((_, i) => (
                <div key={i} className={`rounded-full transition-all duration-200 ${i === currentIndex ? 'w-4 h-1.5 bg-white' : 'w-1.5 h-1.5 bg-white/50'}`} />
              ))}
            </div>
          )}
        </div>

        {/* Scrollable content */}
        <div data-sheet-scroll ref={scrollRef} className="flex-1 overflow-y-auto overscroll-contain rounded-t-2xl -mt-5 bg-white relative z-10">
          <div className="px-5 pt-5 pb-4">
            <h2 id="partnership-detail-title" className="text-xl font-black text-slate-900 leading-tight mb-1">{ad.title}</h2>
            {ad.provider && (
              <div className="flex items-center gap-1.5 text-slate-500 text-sm font-medium mb-4">
                <Building2 size={14} className="text-slate-400" />
                <span>{ad.provider}</span>
              </div>
            )}
            {ad.description && (
              <div className="mb-5">
                <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-2">About this Partnership</p>
                <p className="text-slate-600 text-sm leading-relaxed whitespace-pre-wrap">{ad.description}</p>
              </div>
            )}
            {ad.termsAndConditions && (
              <div className="border-t border-slate-100 pt-4">
                <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-2">Terms & Conditions</p>
                <p className="text-slate-500 text-xs leading-relaxed whitespace-pre-wrap">{ad.termsAndConditions}</p>
              </div>
            )}
          </div>
        </div>

        {/* Not eligible: reason instead of CTA */}
        {ineligibleReason && (
          <div className="shrink-0 px-5 py-4 border-t border-slate-100 bg-white pb-safe">
            <p className="text-sm font-bold text-slate-500 text-center">{ineligibleReason}</p>
          </div>
        )}

        {/* Footer CTA */}
        {!ineligibleReason && ad.linkUrl && (
          <div className="shrink-0 px-5 py-4 border-t border-slate-100 bg-white pb-safe flex items-center justify-between gap-4">
            <div>
              <p className="text-sm font-black text-slate-900 leading-none">{ad.provider || 'JCI KL Partner'}</p>
              <p className="text-[10px] text-slate-400 font-bold uppercase tracking-widest mt-0.5">Exclusive Promotion</p>
            </div>
            <Button
              className="flex-1 max-w-[200px] h-12 rounded-2xl font-black uppercase tracking-widest text-sm shadow-lg bg-blue-600 text-white hover:bg-blue-700 flex items-center justify-center gap-2 active:scale-[0.98] transition-all"
              onClick={() => {
                if (ad.id) AdvertisementService.recordClick(ad.id).catch(console.error);
                window.open(ad.linkUrl, '_blank', 'noopener,noreferrer');
              }}
            >
              <span>Learn More</span>
              <ExternalLink size={16} />
            </Button>
          </div>
        )}
      </div>
    </>,
    document.body
  );
};
