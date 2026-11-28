import { useEffect, useRef, useState } from 'react';
import type React from 'react';

/** Pointer gestures shared by detail sheets; form controls keep their native input. */
export function useSheetGestures({ onSwipe, onClose, initialExpanded = false, collapsedRatio = .7, isOpen = true }: {
  onSwipe: (direction: -1 | 1) => void;
  onClose: () => void;
  initialExpanded?: boolean;
  collapsedRatio?: number;
  isOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(initialExpanded);
  const [delta, setDelta] = useState({ x: 0, y: 0 });
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const drag = useRef<null | { id: number; x: number; y: number; dx: number; dy: number; mode: 'x' | 'y' | 'scroll' | null; scroll: HTMLElement | null; top: number }>(null);
  const suppressClick = useRef(false);
  useEffect(() => {
    const resize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useEffect(() => {
    if (isOpen) { setExpanded(initialExpanded); setDelta({ x: 0, y: 0 }); }
  }, [isOpen, initialExpanded]);

  const mobile = viewport.width < 768;
  const baseHeight = viewport.height * (expanded ? 1 : collapsedRatio);
  const style: React.CSSProperties = {
    ...(mobile ? { height: Math.min(viewport.height, Math.max(viewport.height * .35, baseHeight - delta.y)), maxHeight: '100dvh' } : {}),
    translate: `${delta.x * .12}px 0`,
    transition: drag.current?.mode ? 'none' : 'height .32s cubic-bezier(.32,.72,0,1), translate .32s ease, opacity .25s ease, transform .25s ease',
  };
  const bindings: React.HTMLAttributes<HTMLDivElement> = {
    onDragStart(event) { event.preventDefault(); },
    onPointerDown(event) {
      if (!event.isPrimary || event.button !== 0 || (event.target as HTMLElement).closest('button, input, textarea, select, a, [role="slider"], [contenteditable="true"]')) return;
      const scroll = (event.target as HTMLElement).closest<HTMLElement>('[data-sheet-scroll]');
      suppressClick.current = false;
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dx: 0, dy: 0, mode: null, scroll, top: scroll?.scrollTop ?? 0 };
    },
    onPointerMove(event) {
      const current = drag.current;
      if (!current || event.pointerId !== current.id) return;
      current.dx = event.clientX - current.x;
      current.dy = event.clientY - current.y;
      if (!current.mode && Math.max(Math.abs(current.dx), Math.abs(current.dy)) > 8) {
        current.mode = Math.abs(current.dx) > Math.abs(current.dy) ? 'x'
          : current.scroll && (!mobile || (expanded && current.dy < 0) || current.top > 0) ? 'scroll' : 'y';
        event.currentTarget.setPointerCapture(event.pointerId);
        suppressClick.current = true;
      }
      if (!current.mode) return;
      event.preventDefault();
      if (current.mode === 'scroll' && current.scroll) current.scroll.scrollTop = current.top - current.dy;
      else setDelta({ x: current.mode === 'x' ? current.dx : 0, y: current.mode === 'y' && mobile ? current.dy : 0 });
    },
    onPointerUp(event) {
      const current = drag.current;
      if (!current || current.id !== event.pointerId) return;
      if (current.mode === 'x' && Math.abs(current.dx) > 60) onSwipe(current.dx < 0 ? 1 : -1);
      if (current.mode === 'y' && mobile) {
        if (current.dy < -60) setExpanded(true);
        else if (current.dy > 60) {
          if (expanded) setExpanded(false);
          else if (current.dy > 180) onClose();
        }
      }
      drag.current = null;
      setDelta({ x: 0, y: 0 });
    },
    onPointerCancel() { drag.current = null; setDelta({ x: 0, y: 0 }); },
    onClickCapture(event) {
      if (suppressClick.current) { event.preventDefault(); event.stopPropagation(); suppressClick.current = false; }
    },
  };
  return { bindings, style, expanded };
}
