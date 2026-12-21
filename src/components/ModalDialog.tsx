import React, { useEffect, useState } from 'react';
import { AlertTriangle, Info, X } from 'lucide-react';

export interface ModalRequest {
  mode: 'alert' | 'confirm' | 'prompt' | 'select';
  title: string;
  message: string;
  variant?: 'info' | 'warning' | 'danger';
  defaultValue?: string;
  options?: string[];
  confirmLabel?: string;
  cancelLabel?: string;
  resolve: (value: string | boolean | null) => void;
}

export function ModalDialog({
  modal,
  onClose,
}: {
  modal: ModalRequest | null;
  onClose: () => void;
}) {
  const [inputValue, setInputValue] = useState('');

  useEffect(() => {
    if (!modal) return;
    if (modal.mode === 'prompt') {
      setInputValue(modal.defaultValue || '');
    } else if (modal.mode === 'select') {
      setInputValue(modal.options?.[0] || '');
    }
  }, [modal]);

  useEffect(() => {
    if (!modal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        modal.resolve(modal.mode === 'confirm' ? false : null);
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modal, onClose]);

  if (!modal) return null;

  const handleCancel = () => {
    modal.resolve(modal.mode === 'confirm' ? false : null);
    onClose();
  };

  const handleConfirm = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (modal.mode === 'confirm') {
      modal.resolve(true);
    } else if (modal.mode === 'prompt' || modal.mode === 'select') {
      modal.resolve(inputValue);
    } else {
      modal.resolve(true);
    }
    onClose();
  };

  const iconWrap =
    modal.variant === 'danger'
      ? 'bg-[#EF4444]/15 ring-[#EF4444]/35 text-[#FCA5A5]'
      : modal.variant === 'warning'
        ? 'bg-[#F59E0B]/15 ring-[#F59E0B]/35 text-[#FCD34D]'
        : 'bg-[#00BFFF]/15 ring-[#00BFFF]/35 text-[#7DD3FC]';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#050814]/78 p-4 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
    >
      <form
        onSubmit={handleConfirm}
        className="glass-card max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border-[var(--border-strong)] p-6 shadow-2xl"
      >
        <div className="mb-3.5 flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ring-1 ${iconWrap}`}
            >
              {modal.variant === 'danger' || modal.variant === 'warning' ? (
                <AlertTriangle size={18} />
              ) : (
                <Info size={18} />
              )}
            </div>
            <h3 className="font-display min-w-0 break-words text-[16px] font-semibold text-[#F1F5FF]">
              {modal.title}
            </h3>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            className="btn-base btn-ghost shrink-0 p-1.5"
            aria-label="Cerrar"
          >
            <X size={16} />
          </button>
        </div>

        <p className="mb-5 max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[#CBD5E1]">
          {modal.message}
        </p>

        {modal.mode === 'prompt' && (
          <input
            autoFocus
            type="text"
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            className="field-input mb-5 w-full"
          />
        )}

        {modal.mode === 'select' && (
          <select
            autoFocus
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            className="field-input mb-5 w-full"
          >
            {(modal.options || []).map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        )}

        <div className="flex flex-wrap justify-end gap-2.5 border-t border-[var(--border-hairline)] pt-4">
          {modal.mode !== 'alert' && (
            <button type="button" onClick={handleCancel} className="btn-base">
              {modal.cancelLabel || 'Cancelar'}
            </button>
          )}
          <button
            type="submit"
            className={
              modal.variant === 'danger'
                ? 'btn-base btn-danger'
                : 'btn-base btn-primary'
            }
          >
            {modal.confirmLabel ||
              (modal.mode === 'alert' ? 'Aceptar' : 'Confirmar')}
          </button>
        </div>
      </form>
    </div>
  );
}
