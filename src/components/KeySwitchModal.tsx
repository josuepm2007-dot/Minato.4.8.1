import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  RefreshCw,
  X,
} from 'lucide-react';
import type { ProviderPreset, PublicProvider } from '../types';
import {
  detectKeyMismatch,
  sanitizeClientApiKey,
} from '../utils/providerStorage';

export interface KeySwitchRequest {
  providerName: string;
  reason?: string;
  exhaustedMode: boolean;
  hasRetry?: boolean;
}

interface KeySwitchModalProps {
  request: KeySwitchRequest | null;
  providers: PublicProvider[];
  availableProviders: string[];
  presets: Record<string, ProviderPreset>;
  onClose: () => void;
  onApplyNewKey: (input: {
    providerName: string;
    newKey: string;
    archiveOldKey: boolean;
    markOldExhausted: boolean;
    retry: boolean;
  }) => Promise<void>;
  onSelectBackupKey: (input: {
    providerName: string;
    backupIndex: number;
    markOldExhausted: boolean;
    retry: boolean;
  }) => Promise<void>;
  onSwitchProvider: (providerName: string, retry: boolean) => Promise<void>;
  onOpenProvidersTab: () => void;
}

export function KeySwitchModal({
  request,
  providers,
  availableProviders,
  presets,
  onClose,
  onApplyNewKey,
  onSelectBackupKey,
  onSwitchProvider,
  onOpenProvidersTab,
}: KeySwitchModalProps) {
  const [newKey, setNewKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [archiveOldKey, setArchiveOldKey] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (request) {
      setNewKey('');
      setShowKey(false);
      setArchiveOldKey(true);
      setSubmitting(false);
      setErrorMsg('');
    }
  }, [request]);

  if (!request) return null;

  const targetProvider = providers.find((p) => p.name === request.providerName);
  const preset = presets[request.providerName];
  const backupKeys = targetProvider?.backupKeys || [];
  const alternativeProviders = availableProviders.filter(
    (p) => p !== request.providerName
  );
  const mismatchWarning = detectKeyMismatch(
    request.providerName,
    targetProvider?.url || preset?.url || '',
    newKey
  );

  const handleSubmitNewKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = sanitizeClientApiKey(newKey);
    if (!clean) {
      setErrorMsg('Pega una nueva API Key válida antes de continuar.');
      return;
    }
    setSubmitting(true);
    setErrorMsg('');
    try {
      await onApplyNewKey({
        providerName: request.providerName,
        newKey: clean,
        archiveOldKey,
        markOldExhausted: request.exhaustedMode,
        retry: Boolean(request.hasRetry),
      });
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const handleUseBackup = async (backupIndex: number) => {
    setSubmitting(true);
    setErrorMsg('');
    try {
      await onSelectBackupKey({
        providerName: request.providerName,
        backupIndex,
        markOldExhausted: request.exhaustedMode,
        retry: Boolean(request.hasRetry),
      });
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
      <div className="glass w-full max-w-lg rounded-xl shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            {request.exhaustedMode ? (
              <AlertTriangle size={18} className="shrink-0 text-amber-400" />
            ) : (
              <KeyRound size={18} className="shrink-0 text-sky-400" />
            )}
            <div>
              <h3 className="text-[15px] font-semibold text-slate-100">
                {request.exhaustedMode
                  ? `Clave agotada en ${request.providerName}`
                  : `Cambiar API Key — ${request.providerName}`}
              </h3>
              <p className="text-[12px] text-slate-400">
                {targetProvider?.keyPreview
                  ? `Clave actual: ${targetProvider.keyPreview}`
                  : 'Sin clave activa guardada'}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Cerrar"
            className="rounded-md p-1 text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmitNewKey} className="space-y-4 px-5 py-4">
          {request.reason && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-amber-100">
              {request.reason}
            </div>
          )}

          {preset?.keyUrl && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3.5 py-2.5 text-[12px]">
              <span className="text-slate-300">
                ¿Necesitas otra clave de {request.providerName}?
              </span>
              <a
                href={preset.keyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 font-medium text-sky-400 hover:text-sky-300"
              >
                <ExternalLink size={12} />
                {preset.keyLabel}
              </a>
            </div>
          )}

          {backupKeys.length > 0 && (
            <div className="space-y-2">
              <div className="text-[12px] font-medium text-slate-300">
                Claves guardadas en respaldo ({backupKeys.length})
              </div>
              <div className="max-h-36 space-y-1.5 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2">
                {backupKeys.map((b, idx) => (
                  <div
                    key={`${b.keyPreview}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px]"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-slate-200">
                          {b.label}
                        </span>
                        <span
                          className={`text-[11px] ${
                            b.exhausted ? 'text-amber-400' : 'text-emerald-400'
                          }`}
                        >
                          {b.exhausted ? 'Agotada antes' : 'Disponible'}
                        </span>
                      </div>
                      <div className="font-mono text-[11px] text-slate-500">
                        {b.keyPreview}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => handleUseBackup(idx)}
                      className="btn-base shrink-0 py-1 text-[11.5px] text-sky-300"
                    >
                      <Check size={12} />
                      {b.exhausted ? 'Reactivar' : 'Usar clave'}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <label className="block text-[12.5px] font-medium text-slate-200">
              Pega una nueva API Key para {request.providerName}
            </label>
            <div className="flex items-center gap-2">
              <input
                type={showKey ? 'text' : 'password'}
                autoFocus
                disabled={submitting}
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                placeholder="Pega aquí tu nueva API Key..."
                className="field-input min-w-0 flex-1 font-mono text-[12.5px]"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                className="btn-base px-2.5 py-2 text-[12px]"
                aria-label={showKey ? 'Ocultar clave' : 'Mostrar clave'}
              >
                {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            {mismatchWarning && (
              <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[12px] text-amber-200">
                {mismatchWarning}
              </p>
            )}
            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-slate-300">
              <input
                type="checkbox"
                checked={archiveOldKey}
                onChange={(e) => setArchiveOldKey(e.target.checked)}
                className="h-3.5 w-3.5 accent-indigo-500"
              />
              {request.exhaustedMode
                ? 'Conservar la clave anterior como respaldo (marcada agotada hasta que se renueve)'
                : 'Conservar la clave anterior en la lista de respaldo'}
            </label>
          </div>

          {errorMsg && (
            <div className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">
              {errorMsg}
            </div>
          )}

          {alternativeProviders.length > 0 && (
            <div className="space-y-1.5 border-t border-slate-800/80 pt-3">
              <div className="text-[11.5px] text-slate-400">
                O cambia temporalmente a otro proveedor activo:
              </div>
              <div className="flex flex-wrap gap-1.5">
                {alternativeProviders.slice(0, 5).map((alt) => (
                  <button
                    key={alt}
                    type="button"
                    disabled={submitting}
                    onClick={() => onSwitchProvider(alt, Boolean(request.hasRetry))}
                    className="btn-base py-1 text-[11.5px]"
                  >
                    Usar {alt}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-4">
            <button
              type="button"
              disabled={submitting}
              onClick={() => {
                onClose();
                onOpenProvidersTab();
              }}
              className="btn-base btn-ghost text-[12px] text-slate-400"
            >
              Ir a Proveedores
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="btn-base text-[12px]"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={submitting || !sanitizeClientApiKey(newKey)}
                className="btn-base btn-primary text-[12px]"
              >
                <RefreshCw
                  size={13}
                  className={submitting ? 'animate-spin' : ''}
                />
                {submitting
                  ? 'Guardando...'
                  : request.hasRetry
                    ? 'Guardar clave y reintentar'
                    : 'Guardar nueva clave'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
