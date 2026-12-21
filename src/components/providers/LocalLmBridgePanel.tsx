import React, { useCallback, useEffect, useState } from 'react';
import { Copy, Laptop, Link2, RefreshCw, ShieldCheck, Unlink } from 'lucide-react';
import { apiFetch, readJsonResponse } from '../../utils/http';

interface LocalBridgeStatusResponse {
  ok?: boolean;
  runtime?: {
    mode: 'local_machine' | 'cloud_run' | 'remote_container';
    isRemoteCloud: boolean;
    reason: string;
  };
  connected?: boolean;
  activeSessions?: number;
  lastSeenAt?: string | null;
  lmStudioBaseUrl?: string | null;
  detectedModels?: string[];
  targetPort?: number;
}

interface LocalLmBridgePanelProps {
  endpointUrl: string;
  onSelectModel?: (modelId: string) => void;
}

export const LocalLmBridgePanel: React.FC<LocalLmBridgePanelProps> = ({
  endpointUrl,
  onSelectModel,
}) => {
  const [status, setStatus] = useState<LocalBridgeStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [generatedToken, setGeneratedToken] = useState<string | null>(null);
  const [generatedExpiresAt, setGeneratedExpiresAt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const detectedPort = (() => {
    try {
      const p = new URL(endpointUrl);
      const n = Number(p.port || 1234);
      return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : 1234;
    } catch {
      return 1234;
    }
  })();

  const refreshStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch('/api/providers/local-bridge/status');
      const data = await readJsonResponse<LocalBridgeStatusResponse>(res);
      setStatus(data);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const handleCreateToken = async () => {
    setCreating(true);
    setError(null);
    try {
      const res = await apiFetch('/api/providers/local-bridge/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'LM Studio PC',
          targetPort: detectedPort,
        }),
      });
      const data = await readJsonResponse<{
        bridgeToken?: string;
        expiresAt?: string;
        error?: string;
      }>(res);
      if (!res.ok || !data.bridgeToken) {
        throw new Error(data.error || 'No se pudo generar el token del puente local.');
      }
      setGeneratedToken(data.bridgeToken);
      setGeneratedExpiresAt(data.expiresAt || null);
      await refreshStatus();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async () => {
    setCreating(true);
    setError(null);
    try {
      const res = await apiFetch('/api/providers/local-bridge/session', {
        method: 'DELETE',
      });
      await readJsonResponse(res);
      setGeneratedToken(null);
      setGeneratedExpiresAt(null);
      await refreshStatus();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const serverOrigin = typeof window !== 'undefined' ? window.location.origin : 'https://<tu-minato>';
  const command = generatedToken
    ? `MINATO_SERVER_URL="${serverOrigin}" MINATO_BRIDGE_TOKEN="${generatedToken}" LM_STUDIO_PORT="${detectedPort}" node scripts/minato-lm-bridge.mjs`
    : '';

  const handleCopyCommand = async () => {
    if (!command || !navigator.clipboard) return;
    await navigator.clipboard.writeText(command).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const isRemoteCloud = Boolean(status?.runtime?.isRemoteCloud);
  const connected = Boolean(status?.connected);

  return (
    <div className="space-y-2.5 rounded-lg border border-cyan-500/30 bg-cyan-950/20 p-3.5 text-[12px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium text-cyan-200">
          <Laptop size={15} className="text-cyan-400" />
          <span>Proveedor LOCAL — LM Studio</span>
          <span
            className={`rounded px-1.5 py-0.5 font-mono text-[10.5px] font-semibold ${
              !isRemoteCloud
                ? 'bg-emerald-500/20 text-emerald-300'
                : connected
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'bg-amber-500/20 text-amber-300'
            }`}
          >
            {!isRemoteCloud
              ? 'Loopback directo'
              : connected
                ? 'Puente autenticado conectado'
                : 'Cloud Run · Puente requerido'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void refreshStatus()}
          disabled={loading}
          className="btn-base px-2 py-1 text-[11px]"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          Actualizar
        </button>
      </div>

      {status?.runtime && (
        <p className="text-[11.5px] leading-relaxed text-slate-300">
          {status.runtime.reason}
        </p>
      )}

      {isRemoteCloud && (
        <div className="space-y-2 border-t border-cyan-500/20 pt-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCreateToken()}
              disabled={creating}
              className="btn-base border-cyan-500/40 bg-cyan-500/15 px-2.5 py-1.5 text-[11.5px] text-cyan-100 hover:bg-cyan-500/25"
            >
              <Link2 size={13} />
              Generar token de puente local
            </button>
            {(status?.activeSessions || 0) > 0 && (
              <button
                type="button"
                onClick={() => void handleRevoke()}
                disabled={creating}
                className="btn-base border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11.5px] text-rose-200 hover:bg-rose-500/20"
              >
                <Unlink size={13} />
                Revocar puente ({status?.activeSessions})
              </button>
            )}
          </div>

          {generatedToken && (
            <div className="space-y-1.5 rounded-md border border-slate-700 bg-slate-950/70 p-2.5">
              <div className="flex items-center justify-between gap-2 text-[11px] text-emerald-300">
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck size={12} />
                  Ejecuta este comando en tu PC (no abre puertos entrantes ni expone LM Studio a Internet):
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyCommand()}
                  className="btn-base px-2 py-0.5 text-[11px]"
                >
                  <Copy size={11} />
                  {copied ? 'Copiado' : 'Copiar'}
                </button>
              </div>
              <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[10.5px] text-cyan-100">
                {command}
              </pre>
              {generatedExpiresAt && (
                <p className="text-[10.5px] text-slate-400">
                  Expira: {new Date(generatedExpiresAt).toLocaleString()} · Solo se muestra una vez.
                </p>
              )}
            </div>
          )}

          {connected && status?.detectedModels && status.detectedModels.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-[11px] text-slate-400">Modelos detectados vía puente:</span>
              {status.detectedModels.slice(0, 8).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => onSelectModel?.(m)}
                  className="rounded border border-cyan-500/30 bg-slate-900 px-1.5 py-0.5 font-mono text-[10.5px] text-cyan-200 hover:bg-cyan-500/20"
                >
                  {m}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <p className="rounded border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11.5px] text-rose-200">
          {error}
        </p>
      )}
    </div>
  );
};
