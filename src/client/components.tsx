import type { PropsWithChildren, ReactNode } from "react";
import { useEffect, useId, useRef } from "react";
import { X, Sparkles } from "lucide-react";

export function BrandMark() {
  return <svg viewBox="0 0 40 40" fill="none" aria-hidden="true">
    <path d="M10 20v-3a10 10 0 0 1 20 0v3M10 20v6a4 4 0 0 1-8 0M15 22v8a4 4 0 0 1-8 0M25 22v8a4 4 0 0 0 8 0M30 20v6a4 4 0 0 0 8 0M20 24v11" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
    <circle cx="16" cy="16" r="1.5" fill="currentColor" /><circle cx="24" cy="16" r="1.5" fill="currentColor" />
  </svg>;
}

export function Modal({ title, children, onClose }: PropsWithChildren<{ title: string; onClose: () => void }>) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  return <dialog ref={dialog} className="modal" aria-labelledby={titleId} onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="modal-heading"><h2 id={titleId}>{title}</h2><button className="icon-button" aria-label="Close dialog" onClick={onClose}><X size={20} /></button></div>
    {children}
  </dialog>;
}

export function EmptyState({ title, description, children }: PropsWithChildren<{ title: string; description: string }>) {
  return <div className="empty-state"><span className="empty-icon"><Sparkles size={26} /></span>
    <h2>{title}</h2><p>{description}</p>{children}</div>;
}

export function Field({ label, hint, children }: PropsWithChildren<{ label: string; hint?: ReactNode }>) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}
