import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertOctagon,
  Clock,
  Cpu,
  Gauge,
  GitCompare,
  Hourglass,
  Layers,
  ListChecks,
  RefreshCw,
  Zap,
} from 'lucide-react';
import type {
  ErrorRecoveryOutcome,
  RunComparisonDelta,
  RunTelemetrySnapshot,
} from '../../types';
import { apiFetch, readJsonResponse } from '../../utils/http';

interface PerformancePanelProps {
  telemetry: RunTelemetrySnapshot | null;
  running: boolean;
  liveElapsedMs: number;
  displayedRunId: string;
}

type PerfSubTab =
  | 'overview'
  | 'stages'
  | 'agents'
  | 'tasks'
  | 'waits'
  | 'errors'
  | 'compare';

export function formatMsReadable(ms?: number | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return '—';
  const clean = Math.max(0, Math.round(ms));
  if (clean < 1000) return `${clean} ms`;
  const totalSec = clean / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(3)} s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = totalSec - mins * 60;
  return `${mins} min ${remSec.toFixed(3)} s`;
}

export function formatExactClock(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function outcomeBadgeClass(outcome: ErrorRecoveryOutcome): string {
  if (outcome === 'RESUELTO') {
    return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
  }
  if (outcome === 'PENDIENTE') {
    return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
  }
  return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
}

export function PerformancePanel({
  telemetry,
  running,
  liveElapsedMs,
  displayedRunId,
}: PerformancePanelProps) {
  const [subTab, setSubTab] = useState<PerfSubTab>('overview');
  const [agentFilter, setAgentFilter] = useState<string>('all');
  const [historyRuns, setHistoryRuns] = useState<RunTelemetrySnapshot[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [baselineRunId, setBaselineRunId] = useState<string>('');
  const [comparison, setComparison] = useState<RunComparisonDelta | null>(null);
  const [compareError, setCompareError] = useState<string>('');

  const loadHistory = async () => {
    setLoadingHistory(true);
    setCompareError('');
    try {
      const res = await apiFetch('/api/global-chat/telemetry/history?limit=30');
      if (!res.ok) return;
      const data = await readJsonResponse<{ runs?: RunTelemetrySnapshot[] }>(
        res,
        'No se pudo cargar el historial de rendimiento.'
      );
      const list = data.runs || [];
      setHistoryRuns(list);
      if (!baselineRunId && list.length > 1) {
        const currentId = telemetry?.runId || displayedRunId;
        const candidate = list.find((r) => r.runId !== currentId);
        if (candidate) setBaselineRunId(candidate.runId);
      }
    } catch (err: unknown) {
      setCompareError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingHistory(false);
    }
  };

  useEffect(() => {
    if (subTab === 'compare') {
      loadHistory();
    }
  }, [subTab, displayedRunId]);

  useEffect(() => {
    const currentId = telemetry?.runId || displayedRunId;
    if (subTab !== 'compare' || !currentId || !baselineRunId) {
      setComparison(null);
      return;
    }
    if (currentId === baselineRunId) {
      setComparison(null);
      return;
    }
    let cancelled = false;
    apiFetch(
      `/api/global-chat/telemetry/compare?currentRunId=${encodeURIComponent(currentId)}&baselineRunId=${encodeURIComponent(baselineRunId)}`
    )
      .then(async (res) => {
        if (!res.ok) {
          const txt = await res.text();
          throw new Error(txt || 'Error comparando ejecuciones.');
        }
        const data = await readJsonResponse<{ delta?: RunComparisonDelta }>(res, '');
        if (!cancelled) {
          setComparison(data.delta || null);
          setCompareError('');
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setCompareError(err instanceof Error ? err.message : String(err));
          setComparison(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [subTab, telemetry?.runId, displayedRunId, baselineRunId]);

  const displayedDurationMs = useMemo(() => {
    if (!telemetry) return liveElapsedMs;
    if (running && telemetry.project.status === 'running') {
      return Math.max(liveElapsedMs, telemetry.project.durationMs);
    }
    return telemetry.project.durationMs;
  }, [telemetry, running, liveElapsedMs]);

  const uniqueTaskAgents = useMemo(() => {
    if (!telemetry) return [];
    const map = new Map<string, string>();
    for (const t of telemetry.tasks) {
      map.set(t.agentId, t.agentName);
    }
    return Array.from(map.entries());
  }, [telemetry]);

  const filteredTasks = useMemo(() => {
    if (!telemetry) return [];
    if (agentFilter === 'all') return telemetry.tasks;
    return telemetry.tasks.filter((t) => t.agentId === agentFilter);
  }, [telemetry, agentFilter]);

  if (!telemetry) {
    return (
      <section className="surface-panel rounded-xl border p-4 text-[12px] text-slate-400">
        No hay telemetría cronométrica cargada para esta ejecución todavía. Ejecuta o selecciona una ejecución para ver tiempos reales de proyecto, etapas, agentes, tareas, esperas y errores.
      </section>
    );
  }

  const p = telemetry.project;
  const perf = telemetry.performance;

  return (
    <section className="surface-panel space-y-4 rounded-xl border p-4 text-[12px]">
      {/* Project Stopwatch Header */}
      <div className="rounded-lg border border-sky-500/30 bg-[#070b14] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Clock size={15} className="text-sky-400" />
              <span className="font-mono text-[11px] uppercase tracking-wider text-sky-300">
                PROYECTO: {p.projectName}
              </span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                  p.status === 'running'
                    ? 'border-sky-400/40 bg-sky-500/15 text-sky-200'
                    : p.status === 'completed'
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : p.status === 'cancelled'
                        ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                        : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                }`}
              >
                {p.status}
              </span>
            </div>
            <p className="mt-1 text-[11.5px] text-slate-400">
              {telemetry.instructionSummary}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-4 font-mono tabular-nums">
            <div>
              <div className="text-[10px] text-slate-500">Inicio</div>
              <div className="text-[12.5px] text-slate-200">
                {formatExactClock(p.startedAt)}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">Finalización</div>
              <div className="text-[12.5px] text-slate-200">
                {p.finishedAt ? formatExactClock(p.finishedAt) : 'En ejecución...'}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">Duración total real</div>
              <div className="text-[14px] font-bold text-sky-300">
                {formatMsReadable(displayedDurationMs)}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">Paralelismo</div>
              <div className="text-[13px] font-semibold text-emerald-300">
                {p.parallelismFactor}x
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Sub-navigation */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] pb-2.5">
        {(
          [
            { id: 'overview', label: 'Rendimiento & Cuellos', icon: Gauge },
            { id: 'stages', label: `Etapas (${telemetry.stages.length})`, icon: Layers },
            { id: 'agents', label: `Agentes (${telemetry.agents.length})`, icon: Cpu },
            { id: 'tasks', label: `Tareas (${telemetry.tasks.length})`, icon: ListChecks },
            { id: 'waits', label: `Esperas (${telemetry.waits.length})`, icon: Hourglass },
            {
              id: 'errors',
              label: `Errores (${telemetry.errors.length})`,
              icon: AlertOctagon,
            },
            { id: 'compare', label: 'Comparar Historial', icon: GitCompare },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                subTab === tab.id
                  ? 'border-sky-500/45 bg-sky-500/15 text-sky-200'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-input)] text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon size={12} />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* 1. Overview & Bottlenecks */}
      {subTab === 'overview' && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-4">
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
              <div className="text-[10.5px] text-slate-400">Agente más rápido</div>
              <div className="mt-1 font-semibold text-emerald-300">
                {perf.fastestAgent
                  ? `${perf.fastestAgent.agentName} · ${formatMsReadable(perf.fastestAgent.durationMs)}`
                  : 'N/D'}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
              <div className="text-[10.5px] text-slate-400">Agente más lento</div>
              <div className="mt-1 font-semibold text-amber-300">
                {perf.slowestAgent
                  ? `${perf.slowestAgent.agentName} · ${formatMsReadable(perf.slowestAgent.durationMs)}`
                  : 'N/D'}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
              <div className="text-[10.5px] text-slate-400">Etapa más lenta</div>
              <div className="mt-1 font-semibold text-sky-300">
                {perf.slowestStage
                  ? `${perf.slowestStage.label} · ${formatMsReadable(perf.slowestStage.durationMs)}`
                  : 'N/D'}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
              <div className="text-[10.5px] text-slate-400">Aciertos caché compartida</div>
              <div className="mt-1 flex items-center gap-1.5 font-mono font-semibold text-indigo-300">
                <Zap size={13} />
                {perf.sharedCacheHits} hit(s)
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
            <div className="rounded border border-[var(--border-hairline)] bg-[#070b14] p-2.5 font-mono">
              <div className="text-[10px] text-slate-500">Trabajo total agentes</div>
              <div className="mt-0.5 text-slate-200">{formatMsReadable(p.summedAgentWorkMs)}</div>
            </div>
            <div className="rounded border border-[var(--border-hairline)] bg-[#070b14] p-2.5 font-mono">
              <div className="text-[10px] text-slate-500">Llamadas a modelos</div>
              <div className="mt-0.5 text-sky-300">{formatMsReadable(perf.totalModelCallMs)}</div>
            </div>
            <div className="rounded border border-[var(--border-hairline)] bg-[#070b14] p-2.5 font-mono">
              <div className="text-[10px] text-slate-500">Toolchain / Diagnóstico</div>
              <div className="mt-0.5 text-indigo-300">{formatMsReadable(perf.totalToolchainMs)}</div>
            </div>
            <div className="rounded border border-[var(--border-hairline)] bg-[#070b14] p-2.5 font-mono">
              <div className="text-[10px] text-slate-500">Esperas (evitable)</div>
              <div className="mt-0.5 text-amber-300">
                {formatMsReadable(perf.totalWaitMs)} ({formatMsReadable(perf.avoidableWaitMs)})
              </div>
            </div>
            <div className="rounded border border-[var(--border-hairline)] bg-[#070b14] p-2.5 font-mono">
              <div className="text-[10px] text-slate-500">Reintentos / Recup.</div>
              <div className="mt-0.5 text-rose-300">{formatMsReadable(perf.totalRetryMs)}</div>
            </div>
          </div>

          <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
            <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-slate-200">
              <Activity size={13} className="text-sky-400" />
              Análisis de cuellos de botella detectados
            </div>
            {perf.bottlenecks.length === 0 ? (
              <div className="text-slate-400">
                Flujo sin cuellos de botella críticos registrados.
              </div>
            ) : (
              <ul className="list-inside list-disc space-y-1 text-slate-300">
                {perf.bottlenecks.map((b, i) => (
                  <li key={i}>{b}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* 2. 8 Orchestration Stages */}
      {subTab === 'stages' && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left font-mono text-[11.5px]">
            <thead>
              <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                <th className="px-2.5 py-2">Etapa</th>
                <th className="px-2.5 py-2">Estado</th>
                <th className="px-2.5 py-2">Inicio</th>
                <th className="px-2.5 py-2">Finalización</th>
                <th className="px-2.5 py-2 text-right">Duración</th>
                <th className="px-2.5 py-2">Detalle</th>
              </tr>
            </thead>
            <tbody>
              {telemetry.stages.map((st) => (
                <tr
                  key={st.id}
                  className="border-b border-[var(--border-hairline)]/60 hover:bg-slate-900/40"
                >
                  <td className="px-2.5 py-2 font-sans font-medium text-slate-100">
                    {st.label}
                  </td>
                  <td className="px-2.5 py-2">
                    <span
                      className={
                        st.status === 'completed'
                          ? 'text-emerald-300'
                          : st.status === 'running'
                            ? 'text-sky-300'
                            : st.status === 'failed'
                              ? 'text-rose-300'
                              : 'text-slate-500'
                      }
                    >
                      {st.status}
                    </span>
                  </td>
                  <td className="px-2.5 py-2 text-slate-300">
                    {formatExactClock(st.startedAt)}
                  </td>
                  <td className="px-2.5 py-2 text-slate-300">
                    {formatExactClock(st.finishedAt)}
                  </td>
                  <td className="px-2.5 py-2 text-right tabular-nums text-sky-300">
                    {formatMsReadable(st.durationMs)}
                  </td>
                  <td className="px-2.5 py-2 font-sans text-slate-400">
                    {st.note || '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* 3. Per-Agent Chronometry */}
      {subTab === 'agents' && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left font-mono text-[11px]">
            <thead>
              <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                <th className="px-2 py-2">Agente</th>
                <th className="px-2 py-2">ID Ejecución</th>
                <th className="px-2 py-2">Inicio</th>
                <th className="px-2 py-2">Fin</th>
                <th className="px-2 py-2 text-right">Duración</th>
                <th className="px-2 py-2 text-right">Proceso</th>
                <th className="px-2 py-2 text-right">Espera</th>
                <th className="px-2 py-2 text-right">Modelo</th>
                <th className="px-2 py-2 text-right">Reint.</th>
                <th className="px-2 py-2 text-right">Caché</th>
                <th className="px-2 py-2">Estado</th>
              </tr>
            </thead>
            <tbody>
              {telemetry.agents.map((ag) => (
                <tr
                  key={ag.executionId}
                  className="border-b border-[var(--border-hairline)]/60 hover:bg-slate-900/40"
                >
                  <td className="px-2 py-2 font-sans font-medium text-slate-100">
                    {ag.agentName}
                  </td>
                  <td className="px-2 py-2 text-slate-400">{ag.executionId}</td>
                  <td className="px-2 py-2 text-slate-300">
                    {formatExactClock(ag.startedAt)}
                  </td>
                  <td className="px-2 py-2 text-slate-300">
                    {formatExactClock(ag.finishedAt)}
                  </td>
                  <td className="px-2 py-2 text-right font-semibold text-sky-300">
                    {formatMsReadable(ag.durationMs)}
                  </td>
                  <td className="px-2 py-2 text-right text-slate-200">
                    {formatMsReadable(ag.processingMs)}
                  </td>
                  <td className="px-2 py-2 text-right text-amber-300">
                    {formatMsReadable(ag.waitMs)}
                  </td>
                  <td className="px-2 py-2 text-right text-indigo-300">
                    {formatMsReadable(ag.modelCallMs)}
                  </td>
                  <td className="px-2 py-2 text-right text-rose-300">
                    {formatMsReadable(ag.retryMs)}
                  </td>
                  <td className="px-2 py-2 text-right text-emerald-300">
                    {ag.cacheHits}
                  </td>
                  <td className="px-2 py-2 text-slate-300">{ag.finalStatus}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* 4. Per-Task Chronometry */}
      {subTab === 'tasks' && (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11.5px] text-slate-400">
              Actividades medidas por agente ({filteredTasks.length})
            </span>
            <select
              value={agentFilter}
              onChange={(e) => setAgentFilter(e.target.value)}
              aria-label="Filtrar tareas por agente"
              className="field-input py-1 text-[11.5px]"
            >
              <option value="all">Todos los agentes</option>
              {uniqueTaskAgents.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          <div className="max-h-96 overflow-auto">
            <table className="w-full border-collapse text-left font-mono text-[11px]">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                  <th className="px-2 py-2">Agente</th>
                  <th className="px-2 py-2">Actividad / Tarea</th>
                  <th className="px-2 py-2">Cat.</th>
                  <th className="px-2 py-2">Etapa</th>
                  <th className="px-2 py-2">Inicio</th>
                  <th className="px-2 py-2">Fin</th>
                  <th className="px-2 py-2 text-right">Duración</th>
                  <th className="px-2 py-2">Estado</th>
                </tr>
              </thead>
              <tbody>
                {filteredTasks.map((t) => (
                  <tr
                    key={t.id}
                    className="border-b border-[var(--border-hairline)]/60 hover:bg-slate-900/40"
                  >
                    <td className="px-2 py-1.5 font-sans text-slate-200">
                      {t.agentName}
                    </td>
                    <td className="px-2 py-1.5 font-sans text-slate-100">
                      {t.name}
                      {t.cacheHit && (
                        <span className="ml-1.5 rounded border border-emerald-500/35 bg-emerald-500/10 px-1 font-mono text-[9.5px] text-emerald-300">
                          CACHÉ
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-1.5 text-sky-300">{t.category}</td>
                    <td className="px-2 py-1.5 text-slate-400">{t.stageId}</td>
                    <td className="px-2 py-1.5 text-slate-300">
                      {formatExactClock(t.startedAt)}
                    </td>
                    <td className="px-2 py-1.5 text-slate-300">
                      {formatExactClock(t.finishedAt)}
                    </td>
                    <td className="px-2 py-1.5 text-right text-sky-300">
                      {formatMsReadable(t.durationMs)}
                    </td>
                    <td className="px-2 py-1.5 text-slate-300">{t.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 5. Waits & Blockages */}
      {subTab === 'waits' && (
        <div className="overflow-x-auto">
          {telemetry.waits.length === 0 ? (
            <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-slate-400">
              No se registraron bloqueos ni esperas significativas en esta ejecución.
            </div>
          ) : (
            <table className="w-full border-collapse text-left font-mono text-[11px]">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                  <th className="px-2 py-2">Agente en espera</th>
                  <th className="px-2 py-2">Bloqueado por</th>
                  <th className="px-2 py-2">Tipo</th>
                  <th className="px-2 py-2">Inicio</th>
                  <th className="px-2 py-2">Liberado</th>
                  <th className="px-2 py-2 text-right">Duración</th>
                  <th className="px-2 py-2">Motivo</th>
                </tr>
              </thead>
              <tbody>
                {telemetry.waits.map((w) => (
                  <tr
                    key={w.id}
                    className="border-b border-[var(--border-hairline)]/60"
                  >
                    <td className="px-2 py-2 font-sans text-slate-100">
                      {w.agentName}
                    </td>
                    <td className="px-2 py-2 text-amber-300">
                      {w.blockingAgentId || w.waitingOnAgentIds.join(', ') || '—'}
                    </td>
                    <td className="px-2 py-2">
                      <span
                        className={
                          w.necessary ? 'text-sky-300' : 'text-rose-300'
                        }
                      >
                        {w.necessary ? 'Necesaria' : 'Evitable'}
                      </span>
                    </td>
                    <td className="px-2 py-2 text-slate-300">
                      {formatExactClock(w.startedAt)}
                    </td>
                    <td className="px-2 py-2 text-slate-300">
                      {formatExactClock(w.releasedAt)}
                    </td>
                    <td className="px-2 py-2 text-right text-amber-300">
                      {formatMsReadable(w.durationMs)}
                    </td>
                    <td className="px-2 py-2 font-sans text-slate-400">
                      {w.reason}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* 6. Error & Recovery Chronometry */}
      {subTab === 'errors' && (
        <div className="space-y-2.5">
          {telemetry.errors.length === 0 ? (
            <div className="rounded border border-emerald-500/25 bg-emerald-500/5 p-3 text-emerald-200">
              0 errores registrados en esta ejecución.
            </div>
          ) : (
            telemetry.errors.map((er) => (
              <div
                key={er.errorId}
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 font-mono">
                    <span className="font-bold text-rose-300">{er.errorId}</span>
                    <span className="text-slate-200">{er.agentName}</span>
                    <span className="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] text-slate-300">
                      {er.errorType}
                    </span>
                    <span className="text-[11px] text-sky-300">{er.stageLabel}</span>
                  </div>
                  <span
                    className={`rounded border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${outcomeBadgeClass(er.outcome)}`}
                  >
                    {er.outcome}
                  </span>
                </div>
                <div className="mt-1.5 text-[11.5px] text-slate-300">
                  <span className="text-slate-400">Tarea:</span> {er.relatedTask} ·{' '}
                  <span className="text-slate-400">Mensaje:</span> {er.originalMessage}
                </div>
                <div className="mt-2 flex flex-wrap gap-4 font-mono text-[11px] text-slate-400">
                  <span>Ocurrido: {formatExactClock(er.occurredAt)}</span>
                  <span>Resolución: {formatExactClock(er.resolvedAt)}</span>
                  <span>Intentos: {er.attempts}</span>
                  <span className="text-amber-300">
                    Recuperación: {formatMsReadable(er.recoveryDurationMs)}
                  </span>
                  <span className="text-sky-300">
                    Total hasta resolver: {formatMsReadable(er.totalToResolveMs)}
                  </span>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* 7. Historical Run Comparison */}
      {subTab === 'compare' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-slate-400">Comparar ejecución actual vs base:</span>
              <select
                value={baselineRunId}
                onChange={(e) => setBaselineRunId(e.target.value)}
                aria-label="Seleccionar ejecución base para comparar"
                className="field-input max-w-[360px] py-1 text-[11.5px]"
              >
                <option value="">Selecciona ejecución base...</option>
                {historyRuns
                  .filter((r) => r.runId !== (telemetry.runId || displayedRunId))
                  .map((r) => (
                    <option key={r.runId} value={r.runId}>
                      {formatExactClock(r.project.startedAt)} · {r.project.durationMs}ms ·{' '}
                      {r.instructionSummary.slice(0, 38)}
                    </option>
                  ))}
              </select>
            </div>
            <button
              type="button"
              onClick={loadHistory}
              disabled={loadingHistory}
              className="btn-base py-1 text-[11.5px]"
            >
              <RefreshCw size={12} className={loadingHistory ? 'animate-spin' : ''} />
              Actualizar historial
            </button>
          </div>

          {compareError && (
            <div className="rounded border border-rose-500/35 bg-rose-500/10 p-2.5 text-rose-200">
              {compareError}
            </div>
          )}

          {comparison ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 font-mono">
                <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5">
                  <div className="text-[10px] text-slate-400">Aceleración (Speedup)</div>
                  <div
                    className={`mt-0.5 text-[14px] font-bold ${
                      comparison.speedupPct >= 0 ? 'text-emerald-300' : 'text-rose-300'
                    }`}
                  >
                    {comparison.speedupPct >= 0 ? '+' : ''}
                    {comparison.speedupPct}%
                  </div>
                </div>
                <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5">
                  <div className="text-[10px] text-slate-400">Tiempo ahorrado</div>
                  <div className="mt-0.5 text-[13px] text-sky-300">
                    {formatMsReadable(comparison.wallClockSavedMs)}
                  </div>
                </div>
                <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5">
                  <div className="text-[10px] text-slate-400">Delta Esperas</div>
                  <div className="mt-0.5 text-[13px] text-amber-300">
                    {comparison.waitDeltaMs > 0 ? '+' : ''}
                    {Math.round(comparison.waitDeltaMs)} ms
                  </div>
                </div>
                <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5">
                  <div className="text-[10px] text-slate-400">Caché (Actual vs Base)</div>
                  <div className="mt-0.5 text-[13px] text-indigo-300">
                    {comparison.cacheHitsCurrent} vs {comparison.cacheHitsBaseline}
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left font-mono text-[11px]">
                  <thead>
                    <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                      <th className="px-2 py-1.5">Etapa</th>
                      <th className="px-2 py-1.5 text-right">Actual</th>
                      <th className="px-2 py-1.5 text-right">Base</th>
                      <th className="px-2 py-1.5 text-right">Diferencia</th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparison.stageDeltas.map((sd) => (
                      <tr
                        key={sd.stageId}
                        className="border-b border-[var(--border-hairline)]/60"
                      >
                        <td className="px-2 py-1.5 font-sans text-slate-200">
                          {sd.label}
                        </td>
                        <td className="px-2 py-1.5 text-right text-sky-300">
                          {formatMsReadable(sd.currentMs)}
                        </td>
                        <td className="px-2 py-1.5 text-right text-slate-400">
                          {formatMsReadable(sd.baselineMs)}
                        </td>
                        <td
                          className={`px-2 py-1.5 text-right ${
                            sd.deltaMs <= 0 ? 'text-emerald-300' : 'text-amber-300'
                          }`}
                        >
                          {sd.deltaMs > 0 ? '+' : ''}
                          {sd.deltaMs} ms
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-slate-400">
              {historyRuns.length < 2
                ? 'Ejecuta al menos dos sesiones para comparar métricas históricas.'
                : 'Selecciona una ejecución base distinta de la actual para ver el delta de rendimiento.'}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
