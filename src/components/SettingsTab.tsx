import React, { useEffect, useState } from 'react';
import { Brain, Cpu, RefreshCw, Save, ShieldCheck } from 'lucide-react';
import type { ServerVaultStatus } from '../services/firestoreStore';
import type {
  NativeEngineStatusSnapshot,
  ResearchUserMode,
  StudioSettings,
  SyncStatusSnapshot,
  SystemStatus,
} from '../types';
import { MINATO_RELEASE_LABEL, MINATO_VERSION_TAG } from '../../shared/version';
import { apiFetch, readJsonResponse } from '../utils/http';
import { ZkVaultSection } from './ZkVaultSection';

interface SettingsTabProps {
  status: SystemStatus | null;
  cloudUserUid?: string | null;
  cloudUserEmail: string | null;
  localOnlyCloudKeys: boolean;
  studioSettings: StudioSettings;
  syncSnapshot?: SyncStatusSnapshot;
  onUpdateStudioSettings: (
    patch: Partial<StudioSettings>
  ) => Promise<void>;
  onVaultStatusChange?: (vaultStatus: ServerVaultStatus) => void;
  onOpenMemoryManager: () => void;
  onRefreshWorkspace: () => Promise<void>;
  onRefreshProviders: () => Promise<void>;
  onRefreshBackups: () => Promise<void>;
}

export function SettingsTab({
  status,
  cloudUserUid = null,
  cloudUserEmail,
  localOnlyCloudKeys,
  studioSettings,
  syncSnapshot,
  onUpdateStudioSettings,
  onVaultStatusChange,
  onOpenMemoryManager,
  onRefreshWorkspace,
  onRefreshProviders,
  onRefreshBackups,
}: SettingsTabProps) {
  const [freeModeOnly, setFreeModeOnly] = useState(studioSettings.freeModeOnly);
  const [defaultMaxRounds, setDefaultMaxRounds] = useState(
    studioSettings.defaultMaxRounds
  );
  const [defaultMaxConcurrentAgents, setDefaultMaxConcurrentAgents] = useState(
    studioSettings.defaultMaxConcurrentAgents
  );
  const [defaultAgentTimeoutSec, setDefaultAgentTimeoutSec] = useState(
    studioSettings.defaultAgentTimeoutSec
  );
  const [maxCallsPerRun, setMaxCallsPerRun] = useState(
    studioSettings.maxCallsPerRun
  );
  const [researchModeDefault, setResearchModeDefault] = useState<ResearchUserMode>(
    studioSettings.researchModeDefault || 'auto'
  );
  const [autoSaveEnabled, setAutoSaveEnabled] = useState(
    studioSettings.autoSaveEnabled ?? true
  );
  const [autoSaveDelayMs, setAutoSaveDelayMs] = useState(
    studioSettings.autoSaveDelayMs ?? 1200
  );
  const [nativeStatus, setNativeStatus] = useState<NativeEngineStatusSnapshot | null>(
    status?.nativeEngine || null
  );
  const [probingNative, setProbingNative] = useState(false);

  useEffect(() => {
    if (status?.nativeEngine) {
      setNativeStatus(status.nativeEngine);
    }
  }, [status?.nativeEngine]);

  const handleProbeNativeEngine = async () => {
    setProbingNative(true);
    try {
      const res = await apiFetch('/api/intelligence/native-engine/probe', {
        method: 'POST',
      });
      const data = await readJsonResponse<{ nativeEngine?: NativeEngineStatusSnapshot }>(res);
      if (res.ok && data?.nativeEngine) {
        setNativeStatus(data.nativeEngine);
      }
    } catch {
      // keep previous snapshot without crashing UI
    } finally {
      setProbingNative(false);
    }
  };
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setFreeModeOnly(studioSettings.freeModeOnly);
    setDefaultMaxRounds(studioSettings.defaultMaxRounds);
    setDefaultMaxConcurrentAgents(studioSettings.defaultMaxConcurrentAgents);
    setDefaultAgentTimeoutSec(studioSettings.defaultAgentTimeoutSec);
    setMaxCallsPerRun(studioSettings.maxCallsPerRun);
    setResearchModeDefault(studioSettings.researchModeDefault || 'auto');
    setAutoSaveEnabled(studioSettings.autoSaveEnabled ?? true);
    setAutoSaveDelayMs(studioSettings.autoSaveDelayMs ?? 1200);
  }, [studioSettings]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onUpdateStudioSettings({
        freeModeOnly,
        defaultMaxRounds,
        defaultMaxConcurrentAgents,
        defaultAgentTimeoutSec,
        maxCallsPerRun,
        researchModeDefault,
        autoSaveEnabled,
        autoSaveDelayMs,
      });
    } finally {
      setSaving(false);
    }
  };

  const rows = [
    {
      label: 'Plataforma y versión',
      value: MINATO_RELEASE_LABEL,
      mono: false,
    },
    {
      label: 'Estado de sincronización',
      value: (() => {
        if (!syncSnapshot) return 'Listo';
        const statusLabel = syncSnapshot.conflictDetected
          ? 'Conflicto detectado'
          : syncSnapshot.status === 'saved'
            ? cloudUserEmail
              ? 'Guardado en Firebase'
              : 'Guardado localmente'
            : syncSnapshot.status === 'saving'
              ? 'Guardando...'
              : syncSnapshot.status === 'offline'
                ? 'Sin conexión'
                : syncSnapshot.status === 'pending'
                  ? 'Pendiente de sincronizar'
                  : 'Error al guardar';
        const timePart = syncSnapshot.lastSyncedAt
          ? ` · ${new Date(syncSnapshot.lastSyncedAt).toLocaleTimeString('es-ES')}`
          : '';
        const pendingPart =
          syncSnapshot.pendingCount > 0
            ? ` (${syncSnapshot.pendingCount} pendiente${syncSnapshot.pendingCount === 1 ? '' : 's'})`
            : '';
        return `${statusLabel}${timePart}${pendingPart}`;
      })(),
      mono: false,
    },
    {
      label: 'Persistencia en la nube',
      value: cloudUserEmail
        ? `Firebase Firestore privado activo (${cloudUserEmail})`
        : 'Inactivo — inicia sesión con Google para sincronizar en Firestore',
      mono: false,
    },
    {
      label: 'Modo de almacenamiento local',
      value:
        status?.paths.storageMode ||
        'Navegador (localStorage) + Sandbox (~/.minato o /tmp)',
      mono: false,
    },
    {
      label: 'Chats y proveedores',
      value: cloudUserEmail
        ? localOnlyCloudKeys
          ? 'Chats y metadatos en Firestore · API Keys solo en este navegador (modo privado)'
          : 'Chats, proyectos e infraestructura sincronizados en colección privada de Firebase Firestore'
        : 'Preferencias en navegador (localStorage); inicia con Google para sincronización multiusuario',
      mono: false,
    },
    {
      label: 'Sandbox de proyectos',
      value: status?.paths.sandboxRoot || '/tmp/minato-workspaces',
      mono: true,
    },
    {
      label: 'Directorio de respaldos',
      value: status?.paths.backupsRoot || '/tmp/minato-backups',
      mono: true,
    },
    {
      label: 'Proyecto activo',
      value: status?.activeProject?.path || 'Ninguno',
      mono: true,
    },
    {
      label: 'Proveedores activos',
      value: status?.availableProviders.length
        ? status.availableProviders.join(' · ')
        : 'Inicializando infraestructura central...',
      mono: false,
    },
  ];

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border-hairline)] px-6 py-3">
        <div>
          <h2 className="text-[14px] font-semibold text-slate-100">
            Configuración de MINATO Beta
          </h2>
          <p className="text-[12px] text-slate-400">
            Persistencia automática, Información Universal, orquestación multiagente y rutas de ejecución ({MINATO_VERSION_TAG})
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onOpenMemoryManager}
            className="btn-base py-1.5 text-[12px] text-sky-300"
          >
            <Brain size={13} />
            Memoria compartida
          </button>
          <button
            type="button"
            onClick={onRefreshWorkspace}
            className="btn-base py-1.5 text-[12px]"
          >
            <RefreshCw size={13} />
            Explorador
          </button>
          <button
            type="button"
            onClick={onRefreshProviders}
            className="btn-base py-1.5 text-[12px]"
          >
            <RefreshCw size={13} />
            Proveedores
          </button>
          <button
            type="button"
            onClick={onRefreshBackups}
            className="btn-base py-1.5 text-[12px]"
          >
            <RefreshCw size={13} />
            Respaldos
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-3xl space-y-8">
          <ZkVaultSection
            cloudUserUid={cloudUserUid}
            cloudUserEmail={cloudUserEmail}
            onVaultStatusChange={onVaultStatusChange}
            onProvidersMigrated={onRefreshProviders}
          />

          {/* Interactive Orchestration, Universal Info & Auto-Save Form */}
          <form
            onSubmit={handleSaveSettings}
            className="surface-panel space-y-4 rounded-xl border p-5"
          >
            <div className="flex items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-3">
              <div className="flex items-center gap-2">
                <ShieldCheck size={16} className="text-emerald-400" />
                <div>
                  <h3 className="text-[13.5px] font-semibold text-slate-100">
                    Orquestación, Persistencia e Información Universal
                  </h3>
                  <p className="text-[12px] text-slate-400">
                    Controla el modo gratuito, guardado automático, modo de investigación y presupuesto de llamadas.
                  </p>
                </div>
              </div>
              <button
                type="submit"
                disabled={saving}
                className="btn-base btn-primary py-1.5 text-[12px]"
              >
                <Save size={13} />
                {saving ? 'Guardando...' : 'Guardar ajustes'}
              </button>
            </div>

            <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3.5 py-2.5 text-[13px] text-slate-200">
              <input
                type="checkbox"
                checked={freeModeOnly}
                onChange={(e) => setFreeModeOnly(e.target.checked)}
                className="h-4 w-4 accent-emerald-400"
              />
              <div>
                <div className="font-medium">
                  Modo 100% Gratuito / Comunidad por defecto
                </div>
                <div className="text-[11.5px] text-slate-400">
                  Bloquea accidentalmente modelos de pago salvo autorización explícita.
                </div>
              </div>
            </label>

            <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3.5 py-2.5 text-[13px] text-slate-200">
              <input
                type="checkbox"
                checked={autoSaveEnabled}
                onChange={(e) => setAutoSaveEnabled(e.target.checked)}
                className="h-4 w-4 accent-sky-400"
              />
              <div>
                <div className="font-medium">
                  Guardado automático global con cola offline
                </div>
                <div className="text-[11.5px] text-slate-400">
                  Sincroniza ajustes, conversaciones y proyectos automáticamente tras cada cambio.
                </div>
              </div>
            </label>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Modo predeterminado en Chat IA
                </label>
                <select
                  value={researchModeDefault}
                  onChange={(e) =>
                    setResearchModeDefault(e.target.value as ResearchUserMode)
                  }
                  className="field-input w-full text-[13px]"
                >
                  <option value="auto">Información Universal (Auto)</option>
                  <option value="web">Información Universal (Web rápida)</option>
                  <option value="deep">Información Universal (Profunda)</option>
                  <option value="repos">Información Universal (Repos)</option>
                  <option value="off">Modo IA tradicional (sin web)</option>
                </select>
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Espera de guardado automático (ms, 1000–30000)
                </label>
                <input
                  type="number"
                  min={1000}
                  max={30000}
                  step={200}
                  value={autoSaveDelayMs}
                  onChange={(e) =>
                    setAutoSaveDelayMs(
                      Math.max(1000, Math.min(30000, Number(e.target.value) || 1200))
                    )
                  }
                  className="field-input tabular-nums w-full text-[13px]"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Rondas máximas por defecto (1–5)
                </label>
                <input
                  type="number"
                  min={1}
                  max={5}
                  value={defaultMaxRounds}
                  onChange={(e) =>
                    setDefaultMaxRounds(
                      Math.max(1, Math.min(5, Number(e.target.value) || 2))
                    )
                  }
                  className="field-input tabular-nums w-full text-[13px]"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Concurrencia paralela máxima (1–32)
                </label>
                <input
                  type="number"
                  min={1}
                  max={32}
                  value={defaultMaxConcurrentAgents}
                  onChange={(e) =>
                    setDefaultMaxConcurrentAgents(
                      Math.max(1, Math.min(32, Number(e.target.value) || 12))
                    )
                  }
                  className="field-input tabular-nums w-full text-[13px]"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Timeout por agente (segundos, 15–180)
                </label>
                <input
                  type="number"
                  min={15}
                  max={180}
                  value={defaultAgentTimeoutSec}
                  onChange={(e) =>
                    setDefaultAgentTimeoutSec(
                      Math.max(15, Math.min(180, Number(e.target.value) || 110))
                    )
                  }
                  className="field-input tabular-nums w-full text-[13px]"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Límite de llamadas por ejecución (2–250)
                </label>
                <input
                  type="number"
                  min={2}
                  max={250}
                  value={maxCallsPerRun}
                  onChange={(e) =>
                    setMaxCallsPerRun(
                      Math.max(2, Math.min(250, Number(e.target.value) || 120))
                    )
                  }
                  className="field-input tabular-nums w-full text-[13px]"
                />
              </div>
            </div>
          </form>

          {/* Environment Rows */}
          <dl className="divide-y divide-[var(--border-hairline)] border-y border-[var(--border-hairline)]">
            {rows.map((row) => (
              <div
                key={row.label}
                className="grid grid-cols-1 gap-1 py-4 sm:grid-cols-[220px_1fr] sm:items-center sm:gap-4"
              >
                <dt className="text-[13px] font-medium text-slate-400">
                  {row.label}
                </dt>
                <dd
                  className={`truncate text-[13px] ${
                    row.mono ? 'font-mono text-sky-300' : 'text-slate-100'
                  }`}
                >
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>

          {/* Hybrid Native Engine (Rust + TypeScript) */}
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]/60 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Cpu className="h-4 w-4 text-sky-300" />
                <div>
                  <h3 className="text-[14px] font-semibold text-slate-100">
                    Motor nativo (Rust + TypeScript)
                  </h3>
                  <p className="text-[12px] text-slate-400">
                    Ejecución híbrida con fallback automático a TypeScript y sin acceso al Zero-Knowledge Vault.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleProbeNativeEngine}
                disabled={probingNative}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-3 py-1.5 text-[12px] font-medium text-slate-200 transition hover:border-sky-400/50 hover:text-sky-200 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${probingNative ? 'animate-spin' : ''}`} />
                {probingNative ? 'Comprobando…' : 'Comprobar estado'}
              </button>
            </div>

            {nativeStatus ? (
              <div className="space-y-3 text-[12px]">
                <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
                    <dt className="text-slate-400">Estado</dt>
                    <dd className="mt-0.5 font-mono text-slate-100">
                      {nativeStatus.state === 'ready'
                        ? 'ready (Rust activo)'
                        : nativeStatus.state === 'not_built'
                          ? 'not_built (Fallback TS)'
                          : `${nativeStatus.state} (Fallback TS)`}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
                    <dt className="text-slate-400">Versión / Contrato</dt>
                    <dd className="mt-0.5 font-mono text-slate-100">
                      {nativeStatus.version || 'N/D'} · v{nativeStatus.contractVersion}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
                    <dt className="text-slate-400">Operaciones (Rust / TS)</dt>
                    <dd className="mt-0.5 font-mono tabular-nums text-slate-100">
                      {nativeStatus.telemetry.rustCalls} / {nativeStatus.telemetry.tsFallbackCalls}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
                    <dt className="text-slate-400">Latencia media / Hilos</dt>
                    <dd className="mt-0.5 font-mono tabular-nums text-slate-100">
                      {nativeStatus.telemetry.avgDurationMs.toFixed(2)} ms · {nativeStatus.maxWorkers} hilo(s)
                    </dd>
                  </div>
                </dl>

                <div className="space-y-1 text-slate-300">
                  <div className="text-slate-400">Componentes activos:</div>
                  <div className="flex flex-wrap gap-2">
                    {nativeStatus.activeComponents.map((comp) => (
                      <span
                        key={comp}
                        className="rounded border border-[var(--border-hairline)] px-2 py-0.5 font-mono text-[11px] text-slate-200"
                      >
                        {comp}
                      </span>
                    ))}
                  </div>
                </div>

                {nativeStatus.telemetry.lastError && (
                  <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 font-mono text-[11px] text-amber-200">
                    Último aviso: {nativeStatus.telemetry.lastError}
                  </p>
                )}

                <p className="text-slate-400">{nativeStatus.notes}</p>
              </div>
            ) : (
              <p className="text-[12px] text-slate-400">
                Sin instantánea todavía. Pulsa «Comprobar estado» para consultar el puente nativo.
              </p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
