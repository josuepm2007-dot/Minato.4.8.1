import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  FlaskConical,
  Gauge,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  Sliders,
} from 'lucide-react';
import type {
  KeyStatus,
  ResilienceBudgetConfig,
  ResilienceEventRecord,
  ResilienceOverviewSnapshot,
} from '../../types';

interface ProviderIntelligenceDashboardProps {
  resilience: ResilienceOverviewSnapshot | null;
  loading: boolean;
  onRefreshResilience: () => Promise<void>;
  onUpdateBudget: (patch: Partial<ResilienceBudgetConfig>) => Promise<void>;
  onInspectProvider: (providerName: string) => void;
  onTestKey: (providerName: string, keyId: string) => Promise<void>;
  onReactivateKey: (providerName: string, keyId: string) => Promise<void>;
}

const KEY_STATUS_META: Record<
  KeyStatus,
  { label: string; badgeClass: string }
> = {
  available: {
    label: 'Disponible',
    badgeClass: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  },
  in_use: {
    label: 'En uso',
    badgeClass: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
  },
  rate_limited: {
    label: 'Rate Limit',
    badgeClass: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  },
  quota_exhausted: {
    label: 'Cuota agotada',
    badgeClass: 'border-orange-500/30 bg-orange-500/10 text-orange-300',
  },
  invalid_key: {
    label: 'Key inválida',
    badgeClass: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
  },
  insufficient_permissions: {
    label: 'Permisos (403)',
    badgeClass: 'border-rose-500/30 bg-rose-500/10 text-rose-200',
  },
  service_unavailable: {
    label: 'No disponible',
    badgeClass: 'border-amber-500/30 bg-amber-500/10 text-amber-200',
  },
  disabled: {
    label: 'Deshabilitada',
    badgeClass: 'border-slate-600/40 bg-slate-800/60 text-slate-400',
  },
  pending_verification: {
    label: 'Pendiente',
    badgeClass: 'border-indigo-500/30 bg-indigo-500/10 text-indigo-300',
  },
};

export function formatRemainingCooldown(
  recoverAt: number | null | undefined,
  nowMs: number
): string {
  if (!recoverAt || recoverAt <= nowMs) return '—';
  const totalSec = Math.max(1, Math.ceil((recoverAt - nowMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function ProviderIntelligenceDashboard({
  resilience,
  loading,
  onRefreshResilience,
  onUpdateBudget,
  onInspectProvider,
  onTestKey,
  onReactivateKey,
}: ProviderIntelligenceDashboardProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [eventFilterProvider, setEventFilterProvider] = useState('all');
  const [eventFilterType, setEventFilterType] = useState('all');
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null);
  const [savingBudget, setSavingBudget] = useState(false);

  const [budgetDraft, setBudgetDraft] = useState<ResilienceBudgetConfig>({
    maxDailyRequests: 5000,
    maxDailyEstimatedUsd: 25,
    perKeyMaxRequestsPerMinute: 60,
    perProviderTimeoutMs: 90000,
    circuitBreakerThreshold: 4,
    circuitBreakerCooldownMs: 60000,
  });

  useEffect(() => {
    if (resilience?.budget) {
      setBudgetDraft(resilience.budget);
    }
  }, [resilience?.budget]);

  const hasActiveCooldowns = useMemo(() => {
    if (!resilience) return false;
    if (resilience.fleetSummary.nextRecoveryAt && resilience.fleetSummary.nextRecoveryAt > nowMs) {
      return true;
    }
    return resilience.providers.some((p) =>
      p.keys.some((k) => Boolean(k.recoverAt && k.recoverAt > nowMs))
    );
  }, [resilience, nowMs]);

  useEffect(() => {
    if (!hasActiveCooldowns) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveCooldowns]);

  const filteredEvents = useMemo(() => {
    const events = resilience?.events || [];
    return events.filter((ev) => {
      if (eventFilterProvider !== 'all' && ev.providerName !== eventFilterProvider) {
        return false;
      }
      if (eventFilterType === 'rotations') {
        return ev.type === 'key_rotated' || ev.type === 'provider_fallback';
      }
      if (eventFilterType === 'errors') {
        return (
          ev.type === 'key_rate_limited' ||
          ev.type === 'key_quota_exhausted' ||
          ev.type === 'key_invalid' ||
          ev.type === 'key_permission_denied' ||
          ev.type === 'key_service_unavailable' ||
          ev.type === 'circuit_opened'
        );
      }
      if (eventFilterType === 'recovery') {
        return (
          ev.type === 'key_recovered' ||
          ev.type === 'circuit_closed' ||
          ev.type === 'key_tested'
        );
      }
      if (eventFilterType === 'crud') {
        return (
          ev.type === 'key_added' ||
          ev.type === 'key_updated' ||
          ev.type === 'key_deleted'
        );
      }
      return true;
    });
  }, [resilience?.events, eventFilterProvider, eventFilterType]);

  const handleSaveBudget = async () => {
    setSavingBudget(true);
    try {
      await onUpdateBudget(budgetDraft);
    } finally {
      setSavingBudget(false);
    }
  };

  if (!resilience) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-[13px] text-slate-400">
        {loading
          ? 'Cargando telemetría de resiliencia y pools de claves...'
          : 'No hay telemetría de resiliencia disponible todavía.'}
      </div>
    );
  }

  const fleet = resilience.fleetSummary;
  const providerNames = resilience.providers.map((p) => p.providerName);

  const formatEventType = (ev: ResilienceEventRecord): string => {
    switch (ev.type) {
      case 'key_rotated':
        return 'Rotación clave';
      case 'provider_fallback':
        return 'Fallback proveedor';
      case 'key_rate_limited':
        return 'Rate Limit (429)';
      case 'key_quota_exhausted':
        return 'Cuota agotada';
      case 'key_invalid':
        return 'Key inválida (401)';
      case 'key_permission_denied':
        return 'Permisos (403)';
      case 'key_service_unavailable':
        return 'Servicio caído';
      case 'key_recovered':
        return 'Recuperación auto';
      case 'circuit_opened':
        return 'Circuit OPEN';
      case 'circuit_closed':
        return 'Circuit CLOSED';
      case 'key_tested':
        return 'Prueba manual';
      case 'key_added':
        return 'Clave agregada';
      case 'key_updated':
        return 'Clave actualizada';
      case 'key_deleted':
        return 'Clave eliminada';
      case 'budget_warning':
        return 'Presupuesto';
      default:
        return ev.type;
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
      <div className="mx-auto max-w-6xl space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 text-[15px] font-semibold text-slate-100">
              <Gauge size={16} className="text-sky-400" />
              Resumen general · Inteligencia Multi-Clave y Resiliencia
            </h3>
            <p className="mt-0.5 text-[12px] text-slate-400">
              Estado en vivo del pool de API Keys, rotaciones no destructivas, circuit breakers y recuperaciones automáticas (las claves siempre permanecen enmascaradas).
            </p>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => onRefreshResilience()}
            className="btn-base py-1.5 text-[12px]"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            Actualizar telemetría
          </button>
        </div>

        {/* Fleet KPIs */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <div className="surface-panel rounded-lg border p-3.5">
            <div className="text-[11px] font-medium text-slate-400 uppercase">
              Proveedores
            </div>
            <div className="tabular-nums mt-1 text-[20px] font-semibold text-slate-100">
              {fleet.providersWithHealthyKeys}
              <span className="text-[12px] font-normal text-slate-500">
                /{fleet.activeProviders} activos
              </span>
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              {fleet.totalProviders} configurados
            </div>
          </div>

          <div className="surface-panel rounded-lg border p-3.5">
            <div className="text-[11px] font-medium text-slate-400 uppercase">
              Pool de Keys
            </div>
            <div className="tabular-nums mt-1 text-[20px] font-semibold text-emerald-300">
              {fleet.availableKeys + fleet.inUseKeys}
              <span className="text-[12px] font-normal text-slate-500">
                /{fleet.totalKeys} totales
              </span>
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              {fleet.inUseKeys} en uso ahora
            </div>
          </div>

          <div className="surface-panel rounded-lg border p-3.5">
            <div className="text-[11px] font-medium text-slate-400 uppercase">
              Rate Limit / Cuota
            </div>
            <div className="tabular-nums mt-1 text-[20px] font-semibold text-amber-300">
              {fleet.rateLimitedKeys + fleet.quotaExhaustedKeys}
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              {fleet.rateLimitedKeys} 429 · {fleet.quotaExhaustedKeys} agotadas
            </div>
          </div>

          <div className="surface-panel rounded-lg border p-3.5">
            <div className="text-[11px] font-medium text-slate-400 uppercase">
              Inválidas / Pausa
            </div>
            <div className="tabular-nums mt-1 text-[20px] font-semibold text-rose-300">
              {fleet.invalidKeys + fleet.disabledKeys}
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              {fleet.invalidKeys} inválidas · {fleet.disabledKeys} off
            </div>
          </div>

          <div className="surface-panel rounded-lg border p-3.5">
            <div className="text-[11px] font-medium text-slate-400 uppercase">
              Latencia media
            </div>
            <div className="tabular-nums mt-1 text-[20px] font-semibold text-sky-300">
              {fleet.avgLatencyMs}ms
            </div>
            <div className="mt-1 tabular-nums text-[11px] text-slate-400">
              {fleet.totalRequests} req · {fleet.totalErrors} err
            </div>
          </div>

          <div className="surface-panel rounded-lg border p-3.5">
            <div className="text-[11px] font-medium text-slate-400 uppercase">
              Próx. recuperación
            </div>
            <div className="tabular-nums mt-1 flex items-center gap-1.5 text-[20px] font-semibold text-indigo-300">
              <Clock size={15} className="shrink-0" />
              {formatRemainingCooldown(fleet.nextRecoveryAt, nowMs)}
            </div>
            <div className="mt-1 tabular-nums text-[11px] text-slate-400">
              Hoy: {resilience.budgetUsage.dailyRequests}/
              {resilience.budget.maxDailyRequests} req
            </div>
          </div>
        </div>

        {/* Provider Health Table */}
        <section className="surface-panel rounded-lg border p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h4 className="flex items-center gap-2 text-[13px] font-semibold text-slate-100">
              <Shield size={14} className="text-emerald-400" />
              Estado por proveedor y claves registradas
            </h4>
            <span className="text-[11.5px] text-slate-400">
              Rotación ponderada por prioridad, peso, RPM y menor carga activa
            </span>
          </div>

          {resilience.providers.length === 0 ? (
            <p className="py-4 text-[12.5px] text-slate-500">
              No hay proveedores configurados todavía.
            </p>
          ) : (
            <div className="space-y-3">
              {resilience.providers.map((prov) => (
                <div
                  key={prov.providerName}
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="text-[13.5px] font-semibold text-slate-100">
                        {prov.providerName}
                      </span>
                      <span className="tabular-nums font-mono text-[11px] text-slate-400">
                        P{prov.priority}
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                          prov.availableKeys + prov.inUseKeys > 0
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
                        }`}
                      >
                        {prov.availableKeys + prov.inUseKeys}/{prov.totalKeys}{' '}
                        saludables
                      </span>
                      {prov.rateLimitedKeys > 0 && (
                        <span className="tabular-nums text-[11.5px] text-amber-300">
                          {prov.rateLimitedKeys} en cooldown
                        </span>
                      )}
                      {prov.quotaExhaustedKeys > 0 && (
                        <span className="tabular-nums text-[11.5px] text-orange-300">
                          {prov.quotaExhaustedKeys} agotada(s)
                        </span>
                      )}
                      {(prov.invalidKeys > 0 || prov.permissionDeniedKeys > 0) && (
                        <span className="tabular-nums text-[11.5px] text-rose-300">
                          {prov.invalidKeys + prov.permissionDeniedKeys} con error auth/perm
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                      <span className="tabular-nums text-slate-400">
                        {prov.avgLatencyMs}ms · {prov.totalRequests} req ·{' '}
                        {prov.totalErrors} err
                      </span>
                      {prov.nextRecoveryAt && prov.nextRecoveryAt > nowMs && (
                        <span className="tabular-nums font-mono text-amber-300">
                          Recupera en {formatRemainingCooldown(prov.nextRecoveryAt, nowMs)}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => onInspectProvider(prov.providerName)}
                        className="btn-base py-1 text-[11.5px] text-sky-300"
                      >
                        Administrar pool
                      </button>
                    </div>
                  </div>

                  {prov.keys.length > 0 && (
                    <div className="mt-2.5 grid grid-cols-1 gap-2 md:grid-cols-2">
                      {prov.keys.map((k) => {
                        const meta =
                          KEY_STATUS_META[k.status] || KEY_STATUS_META.available;
                        const isBusy = busyKeyId === `${prov.providerName}:${k.keyId}`;
                        const canReactivate =
                          k.status !== 'available' &&
                          k.status !== 'in_use' &&
                          k.status !== 'disabled';
                        return (
                          <div
                            key={k.keyId}
                            className="flex items-center justify-between gap-2 rounded-md border border-slate-800/80 bg-slate-950/40 px-2.5 py-2 text-[11.5px]"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate font-medium text-slate-200">
                                  {k.label}
                                </span>
                                <span
                                  className={`rounded border px-1.5 py-0.5 text-[10.5px] ${meta.badgeClass}`}
                                >
                                  {meta.label}
                                </span>
                                {k.circuitState !== 'closed' && (
                                  <span className="font-mono text-[10.5px] text-amber-300 uppercase">
                                    [{k.circuitState}]
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-slate-400">
                                <span>{k.keyPreview}</span>
                                <span>· P{k.priority}</span>
                                <span>· W{k.weight}</span>
                                <span>· {k.requests} req</span>
                                {k.avgLatencyMs > 0 && (
                                  <span>· {k.avgLatencyMs}ms</span>
                                )}
                                {k.recoverAt && k.recoverAt > nowMs && (
                                  <span className="text-amber-300">
                                    · ⏱ {formatRemainingCooldown(k.recoverAt, nowMs)}
                                  </span>
                                )}
                              </div>
                              {k.lastErrorMessage && k.status !== 'available' && (
                                <div className="truncate text-[10.5px] text-rose-300/90">
                                  {k.lastErrorMessage}
                                </div>
                              )}
                            </div>

                            <div className="flex shrink-0 items-center gap-1">
                              {canReactivate && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={async () => {
                                    setBusyKeyId(`${prov.providerName}:${k.keyId}`);
                                    try {
                                      await onReactivateKey(prov.providerName, k.keyId);
                                    } finally {
                                      setBusyKeyId(null);
                                    }
                                  }}
                                  className="btn-base px-2 py-1 text-[11px] text-emerald-300"
                                  title="Reactivar clave manualmente"
                                >
                                  <RotateCcw size={11} />
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={isBusy || !k.enabled}
                                onClick={async () => {
                                  setBusyKeyId(`${prov.providerName}:${k.keyId}`);
                                  try {
                                    await onTestKey(prov.providerName, k.keyId);
                                  } finally {
                                    setBusyKeyId(null);
                                  }
                                }}
                                className="btn-base px-2 py-1 text-[11px] text-sky-300"
                                title="Probar esta clave individualmente"
                              >
                                <FlaskConical size={11} />
                                Probar
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Budget, Timeouts & Circuit Breaker Policy */}
        <section className="surface-panel rounded-lg border p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h4 className="flex items-center gap-2 text-[13px] font-semibold text-slate-100">
              <Sliders size={14} className="text-indigo-400" />
              Límites de presupuesto, timeouts y Circuit Breaker
            </h4>
            <button
              type="button"
              disabled={savingBudget}
              onClick={handleSaveBudget}
              className="btn-base btn-primary py-1 text-[12px]"
            >
              <Save size={12} />
              {savingBudget ? 'Guardando...' : 'Guardar políticas'}
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 text-[12px] sm:grid-cols-2 lg:grid-cols-3">
            <label className="space-y-1">
              <span className="text-slate-400">Máx. solicitudes diarias</span>
              <input
                type="number"
                min={10}
                max={1000000}
                value={budgetDraft.maxDailyRequests}
                onChange={(e) =>
                  setBudgetDraft((prev) => ({
                    ...prev,
                    maxDailyRequests: Math.max(10, Number(e.target.value) || 5000),
                  }))
                }
                className="field-input tabular-nums w-full"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-400">RPM máximo por clave</span>
              <input
                type="number"
                min={1}
                max={5000}
                value={budgetDraft.perKeyMaxRequestsPerMinute}
                onChange={(e) =>
                  setBudgetDraft((prev) => ({
                    ...prev,
                    perKeyMaxRequestsPerMinute: Math.max(
                      1,
                      Number(e.target.value) || 60
                    ),
                  }))
                }
                className="field-input tabular-nums w-full"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-400">Timeout por proveedor (ms)</span>
              <input
                type="number"
                min={5000}
                max={300000}
                step={1000}
                value={budgetDraft.perProviderTimeoutMs}
                onChange={(e) =>
                  setBudgetDraft((prev) => ({
                    ...prev,
                    perProviderTimeoutMs: Math.max(
                      5000,
                      Number(e.target.value) || 90000
                    ),
                  }))
                }
                className="field-input tabular-nums w-full"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-400">Fallos para abrir Circuit Breaker</span>
              <input
                type="number"
                min={1}
                max={20}
                value={budgetDraft.circuitBreakerThreshold}
                onChange={(e) =>
                  setBudgetDraft((prev) => ({
                    ...prev,
                    circuitBreakerThreshold: Math.max(
                      1,
                      Number(e.target.value) || 4
                    ),
                  }))
                }
                className="field-input tabular-nums w-full"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-400">Cooldown Circuit Breaker (ms)</span>
              <input
                type="number"
                min={5000}
                max={3600000}
                step={5000}
                value={budgetDraft.circuitBreakerCooldownMs}
                onChange={(e) =>
                  setBudgetDraft((prev) => ({
                    ...prev,
                    circuitBreakerCooldownMs: Math.max(
                      5000,
                      Number(e.target.value) || 60000
                    ),
                  }))
                }
                className="field-input tabular-nums w-full"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-400">Tope diario estimado (USD)</span>
              <input
                type="number"
                min={0}
                max={10000}
                step={1}
                value={budgetDraft.maxDailyEstimatedUsd}
                onChange={(e) =>
                  setBudgetDraft((prev) => ({
                    ...prev,
                    maxDailyEstimatedUsd: Math.max(0, Number(e.target.value) || 0),
                  }))
                }
                className="field-input tabular-nums w-full"
              />
            </label>
          </div>
        </section>

        {/* Resilience Event History */}
        <section className="surface-panel rounded-lg border p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h4 className="flex items-center gap-2 text-[13px] font-semibold text-slate-100">
              <Activity size={14} className="text-sky-400" />
              Historial de eventos de resiliencia ({filteredEvents.length})
            </h4>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={eventFilterProvider}
                onChange={(e) => setEventFilterProvider(e.target.value)}
                className="field-input py-1 text-[11.5px]"
              >
                <option value="all">Todos los proveedores</option>
                {providerNames.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
              <select
                value={eventFilterType}
                onChange={(e) => setEventFilterType(e.target.value)}
                className="field-input py-1 text-[11.5px]"
              >
                <option value="all">Todos los eventos</option>
                <option value="rotations">Rotaciones y fallbacks</option>
                <option value="errors">Rate limit, cuota y errores</option>
                <option value="recovery">Recuperaciones y pruebas</option>
                <option value="crud">Altas / edición / baja</option>
              </select>
            </div>
          </div>

          {filteredEvents.length === 0 ? (
            <p className="py-4 text-[12px] text-slate-500">
              No hay eventos registrados para este filtro todavía.
            </p>
          ) : (
            <div className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
              {filteredEvents.slice(0, 60).map((ev) => {
                const isError =
                  ev.type === 'key_rate_limited' ||
                  ev.type === 'key_quota_exhausted' ||
                  ev.type === 'key_invalid' ||
                  ev.type === 'key_permission_denied' ||
                  ev.type === 'key_service_unavailable' ||
                  ev.type === 'circuit_opened';
                const isRecovery =
                  ev.type === 'key_recovered' ||
                  ev.type === 'circuit_closed' ||
                  ev.type === 'key_tested';
                return (
                  <div
                    key={ev.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-800/80 bg-[var(--bg-input)] px-3 py-2 text-[11.5px]"
                  >
                    <div className="flex min-w-0 items-start gap-2">
                      {isError ? (
                        <AlertTriangle
                          size={13}
                          className="mt-0.5 shrink-0 text-amber-400"
                        />
                      ) : isRecovery ? (
                        <CheckCircle2
                          size={13}
                          className="mt-0.5 shrink-0 text-emerald-400"
                        />
                      ) : (
                        <Activity
                          size={13}
                          className="mt-0.5 shrink-0 text-sky-400"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-slate-200">
                            {ev.providerName}
                          </span>
                          <span className="rounded border border-slate-700/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                            {formatEventType(ev)}
                          </span>
                          {ev.keyPreview && (
                            <span className="font-mono text-[10.5px] text-slate-400">
                              {ev.keyPreview}
                            </span>
                          )}
                          {ev.httpStatus && (
                            <span className="font-mono text-[10.5px] text-amber-300">
                              HTTP {ev.httpStatus}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-slate-300">{ev.message}</p>
                      </div>
                    </div>
                    <span className="tabular-nums shrink-0 font-mono text-[10.5px] text-slate-500">
                      {new Date(ev.timestamp).toLocaleTimeString()}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
