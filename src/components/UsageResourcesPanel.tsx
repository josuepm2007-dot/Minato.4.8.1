import React, { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  ChevronDown,
  ChevronUp,
  Cpu,
  KeyRound,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type { UsageSummarySnapshot } from '../types';

interface UsageResourcesPanelProps {
  usage: UsageSummarySnapshot | null;
  loading?: boolean;
  onRefresh: () => void;
}

type UsageSubTab = 'providers' | 'models' | 'agents' | 'roles' | 'history';

function formatNumber(n: number): string {
  return new Intl.NumberFormat('es-ES').format(Math.round(n || 0));
}

function formatUsd(usd?: number): string {
  const val = Number(usd || 0);
  if (val <= 0) return '$0.00';
  if (val < 0.01) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(3)}`;
}

function keyStatusBadge(
  status: UsageSummarySnapshot['byProvider'][number]['keyStatus']
): { label: string; cls: string } {
  switch (status) {
    case 'ok':
      return { label: 'Activa', cls: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300' };
    case 'invalid':
      return { label: 'Key inválida', cls: 'border-rose-500/40 bg-rose-500/15 text-rose-300' };
    case 'exhausted':
      return { label: 'Cuota agotada', cls: 'border-amber-500/40 bg-amber-500/15 text-amber-300' };
    case 'keyless':
      return { label: 'Sin key / Local', cls: 'border-sky-500/35 bg-sky-500/15 text-sky-300' };
    default:
      return { label: 'Sin configurar', cls: 'border-slate-700 bg-slate-800/70 text-slate-400' };
  }
}

export function UsageResourcesPanel({
  usage,
  loading = false,
  onRefresh,
}: UsageResourcesPanelProps) {
  const [expanded, setExpanded] = useState(true);
  const [subTab, setSubTab] = useState<UsageSubTab>('providers');

  const totals = usage?.totals;

  return (
    <section className="surface-panel rounded-xl border border-indigo-500/25 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <BarChart3 size={16} className="text-sky-400" />
          <div>
            <h3 className="text-[13px] font-bold tracking-wide text-slate-100 uppercase">
              CONSUMO Y RECURSOS DE IA
            </h3>
            <p className="text-[11.5px] text-slate-400">
              Tokens reales reportados por proveedor vs estimaciones locales, cuotas confirmadas y estado de API keys
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
          {totals && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3 py-1 font-mono tabular-nums">
              <span className="text-slate-300">
                Total: <strong className="text-sky-300">{formatNumber(totals.totalTokens)}</strong>
              </span>
              <span className="text-slate-600">|</span>
              <span className="text-slate-400">In: {formatNumber(totals.inputTokens)}</span>
              <span className="text-slate-400">Out: {formatNumber(totals.outputTokens)}</span>
              <span className="text-slate-600">|</span>
              <span className="text-emerald-300" title="Tokens reportados directamente por la API del proveedor">
                Reales: {formatNumber(totals.providerReportedTokens)}
              </span>
              <span className="text-amber-300" title="Tokens estimados localmente por MINATO cuando el proveedor no devolvió usage">
                Est.: {formatNumber(totals.estimatedTokens)}
              </span>
              <span className="text-slate-600">|</span>
              <span className="text-cyan-300" title="Coste estimado acumulado (modelos gratis = $0.00)">
                Coste est.: {formatUsd(totals.estimatedCostUsd)}
              </span>
              <span className="text-slate-600">|</span>
              <span className="text-slate-300">
                Lat.: {totals.avgLatencyMs ? `${totals.avgLatencyMs}ms` : '—'}
              </span>
              <span className="text-slate-600">|</span>
              <span className="text-slate-300">
                Req: {totals.requests} ({totals.failedRequests} err)
              </span>
            </div>
          )}

          <button
            type="button"
            disabled={loading}
            onClick={onRefresh}
            className="btn-base py-1 text-[11.5px]"
            title="Actualizar métricas y cuotas"
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
            Actualizar
          </button>

          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="btn-base py-1 text-[11.5px]"
          >
            {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            {expanded ? 'Ocultar detalle' : 'Ver detalle'}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="mt-4 space-y-3 border-t border-[var(--border-hairline)] pt-3">
          {/* Sub-navigation */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-1 text-[11.5px]">
              <button
                type="button"
                onClick={() => setSubTab('providers')}
                className={`rounded-md px-2.5 py-1 font-semibold ${
                  subTab === 'providers'
                    ? 'bg-indigo-500/25 text-sky-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Por Proveedor y Cuotas ({usage?.byProvider.length || 0})
              </button>
              <button
                type="button"
                onClick={() => setSubTab('models')}
                className={`rounded-md px-2.5 py-1 font-semibold ${
                  subTab === 'models'
                    ? 'bg-indigo-500/25 text-sky-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Por Modelo ({usage?.byModel.length || 0})
              </button>
              <button
                type="button"
                onClick={() => setSubTab('agents')}
                className={`rounded-md px-2.5 py-1 font-semibold ${
                  subTab === 'agents'
                    ? 'bg-indigo-500/25 text-sky-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Por Agente ({usage?.byAgent.length || 0})
              </button>
              <button
                type="button"
                onClick={() => setSubTab('roles')}
                className={`rounded-md px-2.5 py-1 font-semibold ${
                  subTab === 'roles'
                    ? 'bg-indigo-500/25 text-sky-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Benchmarks por Rol ({usage?.byRole?.length || 0})
              </button>
              <button
                type="button"
                onClick={() => setSubTab('history')}
                className={`rounded-md px-2.5 py-1 font-semibold ${
                  subTab === 'history'
                    ? 'bg-indigo-500/25 text-sky-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Historial y Errores ({usage?.recentHistory.length || 0})
              </button>
            </div>

            <div className="flex items-center gap-3 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-emerald-400" />
                Reportado por proveedor
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-amber-400" />
                Estimado por MINATO
              </span>
            </div>
          </div>

          {usage && usage.byProvider.some((p) => p.requests > 0) && (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {/* SVG Chart 1: Provider Reliability & Latency */}
              <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-slate-300">
                  <span>Disponibilidad y latencia por proveedor</span>
                  <span className="font-mono text-[10.5px] text-slate-500">SVG Telemetría</span>
                </div>
                {(() => {
                  const active = usage.byProvider.filter((p) => p.requests > 0).slice(0, 6);
                  const rowH = 22;
                  const h = Math.max(44, active.length * rowH + 8);
                  return (
                    <svg
                      viewBox={`0 0 420 ${h}`}
                      className="h-auto w-full"
                      role="img"
                      aria-label="Disponibilidad por proveedor"
                    >
                      {active.map((p, idx) => {
                        const y = idx * rowH + 4;
                        const pct = Math.max(0, Math.min(100, p.availabilityPct ?? 100));
                        const barW = Math.round((pct / 100) * 190);
                        const barFill =
                          pct >= 90 ? '#34d399' : pct >= 60 ? '#fbbf24' : '#fb7185';
                        return (
                          <g key={p.providerName} transform={`translate(0, ${y})`}>
                            <text x="0" y="12" fill="#cbd5e1" fontSize="10" fontFamily="monospace">
                              {p.providerName.slice(0, 14)}
                            </text>
                            <rect x="108" y="4" width="190" height="9" rx="3" fill="#1e293b" />
                            <rect x="108" y="4" width={barW} height="9" rx="3" fill={barFill} />
                            <text
                              x="306"
                              y="12"
                              fill="#94a3b8"
                              fontSize="9.5"
                              fontFamily="monospace"
                            >
                              {pct}% · {p.avgLatencyMs || 0}ms
                            </text>
                          </g>
                        );
                      })}
                    </svg>
                  );
                })()}
              </div>

              {/* SVG Chart 2: Real vs Estimated Token Volume */}
              <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-slate-300">
                  <span>Volumen de tokens (Reales vs Estimados)</span>
                  <span className="font-mono text-[10.5px] text-slate-500">Top modelos</span>
                </div>
                {(() => {
                  const topModels = usage.byModel.slice(0, 6);
                  const maxTok = Math.max(1, ...topModels.map((m) => m.totalTokens));
                  const rowH = 22;
                  const h = Math.max(44, topModels.length * rowH + 8);
                  return (
                    <svg
                      viewBox={`0 0 420 ${h}`}
                      className="h-auto w-full"
                      role="img"
                      aria-label="Tokens por modelo"
                    >
                      {topModels.map((m, idx) => {
                        const y = idx * rowH + 4;
                        const realW = Math.round((m.providerReportedTokens / maxTok) * 190);
                        const estW = Math.round((m.estimatedTokens / maxTok) * 190);
                        return (
                          <g key={`${m.providerName}::${m.modelId}`} transform={`translate(0, ${y})`}>
                            <text x="0" y="12" fill="#cbd5e1" fontSize="10" fontFamily="monospace">
                              {m.modelId.slice(0, 15)}
                            </text>
                            <rect x="114" y="4" width="190" height="9" rx="3" fill="#1e293b" />
                            <rect x="114" y="4" width={realW} height="9" rx="2" fill="#10b981" />
                            <rect
                              x={114 + realW}
                              y="4"
                              width={Math.min(190 - realW, estW)}
                              height="9"
                              rx="2"
                              fill="#f59e0b"
                            />
                            <text
                              x="312"
                              y="12"
                              fill="#94a3b8"
                              fontSize="9.5"
                              fontFamily="monospace"
                            >
                              {formatNumber(m.totalTokens)} ({formatUsd(m.estimatedCostUsd)})
                            </text>
                          </g>
                        );
                      })}
                    </svg>
                  );
                })()}
              </div>
            </div>
          )}

          {!usage ? (
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-4 text-[12px] text-slate-400">
              Cargando telemetría de consumo...
            </div>
          ) : subTab === 'providers' ? (
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
              {usage.byProvider.length === 0 ? (
                <div className="col-span-full text-[12px] text-slate-500">
                  No hay proveedores registrados todavía.
                </div>
              ) : (
                usage.byProvider.map((p) => {
                  const keyBadge = keyStatusBadge(p.keyStatus);
                  const quota = p.quota;
                  const tokenPct =
                    quota && quota.limitTokens && quota.remainingTokens !== null
                      ? Math.max(
                          0,
                          Math.min(
                            100,
                            Math.round(
                              ((quota.limitTokens - quota.remainingTokens) /
                                quota.limitTokens) *
                                100
                            )
                          )
                        )
                      : null;
                  const reqPct =
                    quota && quota.limitRequests && quota.remainingRequests !== null
                      ? Math.max(
                          0,
                          Math.min(
                            100,
                            Math.round(
                              ((quota.limitRequests - quota.remainingRequests) /
                                quota.limitRequests) *
                                100
                            )
                          )
                        )
                      : null;

                  return (
                    <div
                      key={p.providerName}
                      className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 font-semibold text-slate-100">
                          <KeyRound size={13} className="text-sky-400" />
                          <span>{p.providerName}</span>
                        </div>
                        <span
                          className={`rounded border px-2 py-0.5 text-[10.5px] font-semibold ${keyBadge.cls}`}
                        >
                          {keyBadge.label}
                        </span>
                      </div>

                      <div className="mt-2 grid grid-cols-3 gap-2 font-mono text-[11px] tabular-nums">
                        <div>
                          <div className="text-slate-500">Tokens</div>
                          <div className="font-semibold text-slate-200">
                            {formatNumber(p.totalTokens)}
                          </div>
                        </div>
                        <div>
                          <div className="text-slate-500">Solicitudes</div>
                          <div className="font-semibold text-slate-200">
                            {p.requests}
                          </div>
                        </div>
                        <div>
                          <div className="text-slate-500">Errores</div>
                          <div
                            className={`font-semibold ${
                              p.errors > 0 ? 'text-rose-300' : 'text-emerald-300'
                            }`}
                          >
                            {p.errors}
                          </div>
                        </div>
                      </div>

                      <div className="mt-2 flex items-center justify-between text-[10.5px] text-slate-400">
                        <span className="text-emerald-300">
                          Reales: {formatNumber(p.providerReportedTokens)}
                        </span>
                        <span className="text-amber-300">
                          Est.: {formatNumber(p.estimatedTokens)}
                        </span>
                        <span className="font-mono text-cyan-300">
                          {p.availabilityPct ?? 100}% · {formatUsd(p.estimatedCostUsd)}
                        </span>
                      </div>

                      {/* Confirmed Provider Quota vs Unavailable */}
                      <div className="mt-2.5 border-t border-[var(--border-hairline)] pt-2 text-[11px]">
                        {quota && quota.quotaStatus !== 'unavailable' ? (
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-emerald-300">
                              <span className="inline-flex items-center gap-1 font-medium">
                                <ShieldCheck size={11} />
                                Cuota confirmada por cabeceras
                              </span>
                              {tokenPct !== null && (
                                <span className="font-mono">{tokenPct}% usado</span>
                              )}
                            </div>
                            {quota.limitTokens !== null && quota.remainingTokens !== null && (
                              <div>
                                <div className="flex justify-between font-mono text-[10.5px] text-slate-300">
                                  <span>Tokens rest.: {formatNumber(quota.remainingTokens)}</span>
                                  <span>Límite: {formatNumber(quota.limitTokens)}</span>
                                </div>
                                {tokenPct !== null && (
                                  <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-slate-800">
                                    <div
                                      className="h-full bg-sky-400"
                                      style={{ width: `${tokenPct}%` }}
                                    />
                                  </div>
                                )}
                              </div>
                            )}
                            {quota.limitRequests !== null && quota.remainingRequests !== null && (
                              <div className="flex justify-between font-mono text-[10.5px] text-slate-400">
                                <span>
                                  Req. rest.: {formatNumber(quota.remainingRequests)} /{' '}
                                  {formatNumber(quota.limitRequests)}
                                </span>
                                {reqPct !== null && <span>{reqPct}%</span>}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="text-slate-500">
                            Cuota restante:{' '}
                            <span className="text-slate-400">
                              No disponible vía API del proveedor (solo métricas locales).
                            </span>
                          </div>
                        )}
                      </div>

                      {p.recentErrors.length > 0 && (
                        <div className="mt-2 rounded border border-rose-500/30 bg-rose-500/10 p-1.5 text-[10.5px] text-rose-200">
                          <div className="flex items-center gap-1 font-semibold">
                            <AlertTriangle size={11} />
                            Último error ({p.recentErrors[0].category}):
                          </div>
                          <div className="truncate">{p.recentErrors[0].message}</div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          ) : subTab === 'models' ? (
            <div className="overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)]">
              <table className="w-full text-left text-[11.5px]">
                <thead className="border-b border-[var(--border-hairline)] text-slate-400">
                  <tr>
                    <th className="px-3 py-2">Proveedor / Modelo</th>
                    <th className="px-3 py-2 text-right">Entrada</th>
                    <th className="px-3 py-2 text-right">Salida</th>
                    <th className="px-3 py-2 text-right">Total</th>
                    <th className="px-3 py-2 text-right">Reales / Est.</th>
                    <th className="px-3 py-2 text-right">Req (Err)</th>
                    <th className="px-3 py-2 text-right">Latencia prom.</th>
                    <th className="px-3 py-2 text-right">Coste est.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)] font-mono tabular-nums">
                  {usage.byModel.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-3 py-4 text-center text-slate-500">
                        Aún no hay consumo registrado por modelo.
                      </td>
                    </tr>
                  ) : (
                    usage.byModel.map((m) => (
                      <tr key={`${m.providerName}::${m.modelId}`} className="hover:bg-slate-900/60">
                        <td className="px-3 py-2">
                          <div className="flex items-center gap-1.5 font-sans font-semibold text-slate-200">
                            <Cpu size={12} className="text-sky-400" />
                            <span>{m.providerName}</span>
                          </div>
                          <div className="text-[11px] text-slate-400">{m.modelId}</div>
                        </td>
                        <td className="px-3 py-2 text-right text-slate-300">
                          {formatNumber(m.inputTokens)}
                        </td>
                        <td className="px-3 py-2 text-right text-slate-300">
                          {formatNumber(m.outputTokens)}
                        </td>
                        <td className="px-3 py-2 text-right font-semibold text-sky-300">
                          {formatNumber(m.totalTokens)}
                        </td>
                        <td className="px-3 py-2 text-right text-[10.5px]">
                          <span className="text-emerald-300">
                            {formatNumber(m.providerReportedTokens)}
                          </span>{' '}
                          /{' '}
                          <span className="text-amber-300">
                            {formatNumber(m.estimatedTokens)}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right">
                          {m.requests}{' '}
                          <span className={m.errors > 0 ? 'text-rose-300' : 'text-slate-500'}>
                            ({m.errors})
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right text-slate-400">
                          {(m.avgLatencyMs / 1000).toFixed(2)}s
                        </td>
                        <td className="px-3 py-2 text-right text-cyan-300">
                          {m.costBasis === 'free_tier' ? 'Gratis' : formatUsd(m.estimatedCostUsd)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : subTab === 'agents' ? (
            <div className="overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)]">
              <table className="w-full text-left text-[11.5px]">
                <thead className="border-b border-[var(--border-hairline)] text-slate-400">
                  <tr>
                    <th className="px-3 py-2">Agente</th>
                    <th className="px-3 py-2 text-right">Entrada</th>
                    <th className="px-3 py-2 text-right">Salida</th>
                    <th className="px-3 py-2 text-right">Total</th>
                    <th className="px-3 py-2 text-right">Reales / Est.</th>
                    <th className="px-3 py-2 text-right">Solicitudes (Err)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)] font-mono tabular-nums">
                  {usage.byAgent.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-4 text-center text-slate-500">
                        Ejecuta una consulta multiagente para ver el consumo por agente.
                      </td>
                    </tr>
                  ) : (
                    usage.byAgent.map((a) => (
                      <tr key={a.agentId} className="hover:bg-slate-900/60">
                        <td className="px-3 py-2 font-sans font-semibold text-slate-200">
                          {a.agentName}
                        </td>
                        <td className="px-3 py-2 text-right text-slate-300">
                          {formatNumber(a.inputTokens)}
                        </td>
                        <td className="px-3 py-2 text-right text-slate-300">
                          {formatNumber(a.outputTokens)}
                        </td>
                        <td className="px-3 py-2 text-right font-semibold text-sky-300">
                          {formatNumber(a.totalTokens)}
                        </td>
                        <td className="px-3 py-2 text-right text-[10.5px]">
                          <span className="text-emerald-300">
                            {formatNumber(a.providerReportedTokens)}
                          </span>{' '}
                          /{' '}
                          <span className="text-amber-300">
                            {formatNumber(a.estimatedTokens)}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right">
                          {a.requests}{' '}
                          <span className={a.errors > 0 ? 'text-rose-300' : 'text-slate-500'}>
                            ({a.errors})
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : subTab === 'roles' ? (
            <div className="overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)]">
              <table className="w-full text-left text-[11.5px]">
                <thead className="border-b border-[var(--border-hairline)] text-slate-400">
                  <tr>
                    <th className="px-3 py-2">Rol de Agente</th>
                    <th className="px-3 py-2 text-right">Éxitos</th>
                    <th className="px-3 py-2 text-right">Fallos</th>
                    <th className="px-3 py-2 text-right">Disponibilidad</th>
                    <th className="px-3 py-2 text-right">Latencia prom.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)] font-mono tabular-nums">
                  {(usage.byRole || []).length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-4 text-center text-slate-500">
                        Sin benchmarks por rol todavía. Ejecuta una sesión en Chat Global.
                      </td>
                    </tr>
                  ) : (
                    (usage.byRole || []).map((r) => (
                      <tr key={r.role} className="hover:bg-slate-900/60">
                        <td className="px-3 py-2 font-sans font-semibold text-slate-200 uppercase">
                          {r.role}
                        </td>
                        <td className="px-3 py-2 text-right text-emerald-300">{r.successes}</td>
                        <td className="px-3 py-2 text-right text-rose-300">{r.failures}</td>
                        <td className="px-3 py-2 text-right text-sky-300">
                          {r.availabilityPct}%
                        </td>
                        <td className="px-3 py-2 text-right text-slate-400">
                          {r.avgLatencyMs}ms
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="max-h-64 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2 font-mono text-[11px]">
              {usage.recentHistory.length === 0 ? (
                <div className="p-2 text-slate-500">
                  Sin historial de solicitudes todavía.
                </div>
              ) : (
                usage.recentHistory.map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded px-2 py-1 hover:bg-slate-900/70"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Activity
                        size={11}
                        className={item.ok ? 'text-emerald-400' : 'text-rose-400'}
                      />
                      <span className="text-slate-400">
                        {new Date(item.timestamp).toLocaleTimeString()}
                      </span>
                      <span className="font-semibold text-sky-300">
                        {item.agentName || item.taskType}
                      </span>
                      <span className="text-slate-300">
                        {item.providerName} · {item.modelId}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 tabular-nums">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[9.5px] font-semibold ${
                          item.source === 'provider_reported'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-amber-500/15 text-amber-300'
                        }`}
                      >
                        {item.source === 'provider_reported' ? 'Real' : 'Estimado'}
                      </span>
                      <span className="text-slate-200">
                        {item.inputTokens} in / {item.outputTokens} out
                      </span>
                      <span className="text-slate-500">{item.latencyMs}ms</span>
                      {!item.ok && item.errorCategory && (
                        <span className="text-rose-300">[{item.errorCategory}]</span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
