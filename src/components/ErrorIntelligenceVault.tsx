import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  Download,
  FileJson,
  FileText,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  ErrorVaultExportFormat,
  ErrorVaultRecord,
  ErrorVaultSeverity,
  ErrorVaultStatus,
  ErrorVaultSummary,
} from '../types';
import { apiFetch, readJsonResponse } from '../utils/http';

const EMPTY_SUMMARY: ErrorVaultSummary = {
  total: 0,
  resolved: 0,
  pendingTotal: 0,
  nonReproducible: 0,
  bySeverity: { warning: 0, error: 0, critical: 0 },
  byStatus: {
    pending: 0,
    diagnosing: 0,
    repairing: 0,
    verifying: 0,
    resolved: 0,
    escalated: 0,
  },
  distinct: { agents: [], providers: [], models: [], projects: [], runIds: [] },
};

const STATUS_LABEL: Record<ErrorVaultStatus, { label: string; cls: string }> = {
  pending: {
    label: 'Pendiente',
    cls: 'border-amber-500/35 bg-amber-500/10 text-amber-200',
  },
  diagnosing: {
    label: 'En diagnóstico',
    cls: 'border-cyan-400/35 bg-cyan-500/10 text-cyan-200',
  },
  repairing: {
    label: 'En reparación',
    cls: 'border-violet-400/40 bg-violet-500/15 text-violet-200',
  },
  verifying: {
    label: 'En verificación',
    cls: 'border-sky-400/35 bg-sky-500/10 text-sky-200',
  },
  resolved: {
    label: 'Resuelto',
    cls: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200',
  },
  escalated: {
    label: 'Escalado',
    cls: 'border-rose-500/40 bg-rose-500/15 text-rose-200',
  },
};

const SEVERITY_LABEL: Record<ErrorVaultSeverity, { label: string; cls: string }> = {
  warning: {
    label: 'Warning',
    cls: 'border-amber-500/35 bg-amber-500/10 text-amber-200',
  },
  error: {
    label: 'Error',
    cls: 'border-rose-500/35 bg-rose-500/10 text-rose-200',
  },
  critical: {
    label: 'Crítico',
    cls: 'border-rose-500/60 bg-rose-600/20 text-rose-100',
  },
};

interface ErrorIntelligenceVaultProps {
  onAlert?: (title: string, message: string) => Promise<void>;
}

export function ErrorIntelligenceVault({ onAlert }: ErrorIntelligenceVaultProps) {
  const [view, setView] = useState<'archive' | 'pending'>('archive');
  const [entries, setEntries] = useState<ErrorVaultRecord[]>([]);
  const [summary, setSummary] = useState<ErrorVaultSummary>(EMPTY_SUMMARY);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 20;

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [selected, setSelected] = useState<ErrorVaultRecord | null>(null);
  const [copiedFeedback, setCopiedFeedback] = useState('');
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  // Filters
  const [search, setSearch] = useState('');
  const [severity, setSeverity] = useState('');
  const [status, setStatus] = useState('');
  const [agent, setAgent] = useState('');
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [project, setProject] = useState('');
  const [runIdFilter, setRunIdFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  const buildParams = useCallback(
    (overrides: Record<string, string | number | undefined> = {}) => {
      const sp = new URLSearchParams();
      sp.set('view', String(overrides.view ?? view));
      sp.set('page', String(overrides.page ?? page));
      sp.set('pageSize', String(pageSize));
      const f = {
        search,
        severity,
        status,
        agent,
        provider,
        model,
        project,
        runId: runIdFilter,
        dateFrom,
        dateTo,
        ...overrides,
      };
      for (const [k, v] of Object.entries(f)) {
        if (k === 'view' || k === 'page') continue;
        if (v !== undefined && String(v).trim() !== '') {
          sp.set(k, String(v).trim());
        }
      }
      return sp;
    },
    [view, page, search, severity, status, agent, provider, model, project, runIdFilter, dateFrom, dateTo]
  );

  const loadVault = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await apiFetch(`/api/intelligence/error-vault?${buildParams().toString()}`);
      if (!res.ok) {
        const body = await readJsonResponse<{ error?: string }>(res, '');
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
      const data = await readJsonResponse<{
        entries: ErrorVaultRecord[];
        totalCount: number;
        page: number;
        summary: ErrorVaultSummary;
      }>(res, '');
      setEntries(data.entries || []);
      setTotalCount(data.totalCount || 0);
      setPage(data.page || 1);
      setSummary(data.summary || EMPTY_SUMMARY);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [buildParams]);

  useEffect(() => {
    void loadVault();
  }, [loadVault]);

  const flashCopied = (label: string) => {
    setCopiedFeedback(label);
    window.setTimeout(() => setCopiedFeedback(''), 2400);
  };

  const fetchExportContent = async (
    format: ErrorVaultExportFormat,
    overrides: Record<string, string | undefined> = {}
  ): Promise<{ filename: string; content: string; mimeType: string; count: number }> => {
    const sp = buildParams({ page: 1, ...overrides });
    sp.set('format', format);
    const res = await apiFetch(`/api/intelligence/error-vault/export?${sp.toString()}`);
    if (!res.ok) {
      throw new Error(`No se pudo exportar (${res.status}).`);
    }
    return readJsonResponse<{
      filename: string;
      content: string;
      mimeType: string;
      count: number;
    }>(res, '');
  };

  const handleCopyReport = async (
    label: string,
    format: ErrorVaultExportFormat,
    overrides: Record<string, string | undefined> = {}
  ) => {
    try {
      const exp = await fetchExportContent(format, overrides);
      await navigator.clipboard.writeText(exp.content);
      flashCopied(`${label} (${exp.count})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (onAlert) await onAlert('Error al copiar informe', msg);
      else setErrorMsg(msg);
    }
  };

  const handleDownloadReport = async (
    format: ErrorVaultExportFormat,
    overrides: Record<string, string | undefined> = {}
  ) => {
    try {
      const exp = await fetchExportContent(format, overrides);
      const blob = new Blob([exp.content], { type: exp.mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = exp.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      flashCopied(`Descargado ${exp.filename}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (onAlert) await onAlert('Error al descargar informe', msg);
      else setErrorMsg(msg);
    }
  };

  const handleUpdateRecord = async (
    id: string,
    patch: { status?: ErrorVaultStatus; nonReproducible?: boolean }
  ) => {
    setUpdatingId(id);
    try {
      const res = await apiFetch(`/api/intelligence/error-vault/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readJsonResponse<{ entry: ErrorVaultRecord }>(res, '');
      setEntries((prev) => prev.map((e) => (e.id === id ? data.entry : e)));
      if (selected?.id === id) setSelected(data.entry);
      await loadVault();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdatingId(null);
    }
  };

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  return (
    <div className="space-y-4">
      {/* Header Banner */}
      <div className="glass-card flex flex-col gap-3 rounded-xl p-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <ShieldAlert size={17} className="text-[#A78BFA]" />
            <h3 className="font-display text-[15px] font-semibold tracking-wide text-[#EEF2FF]">
              MINATO ERROR INTELLIGENCE VAULT
            </h3>
            <span className="rounded border border-[#8B5CF6]/35 bg-[#8B5CF6]/15 px-1.5 py-0.5 font-mono text-[10px] text-[#C4B5FD]">
              SANITIZADO
            </span>
          </div>
          <p className="mt-1 text-[12px] text-[#8EA0C2]">
            Archivo persistente exclusivamente de errores técnicos reales. Los errores resueltos se conservan como evidencia histórica y ningún reporte incluye claves, tokens ni cookies.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {copiedFeedback && (
            <span className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-200">
              <Check size={12} /> {copiedFeedback}
            </span>
          )}
          <button
            type="button"
            onClick={() => void handleCopyReport('Pendientes copiados', 'txt', { view: 'pending' })}
            className="btn-base text-[11.5px]"
          >
            <ClipboardCopy size={13} /> Copiar pendientes
          </button>
          <button
            type="button"
            onClick={() => void handleCopyReport('Informe completo copiado', 'markdown', { view: 'archive' })}
            className="btn-base text-[11.5px]"
          >
            <FileText size={13} /> Copiar informe MD
          </button>
          <button
            type="button"
            onClick={() => void handleDownloadReport('json')}
            className="btn-base text-[11.5px]"
            title="Descargar JSON sanitizado"
          >
            <FileJson size={13} /> JSON
          </button>
          <button
            type="button"
            onClick={() => void handleDownloadReport('markdown')}
            className="btn-base text-[11.5px]"
            title="Descargar Markdown sanitizado"
          >
            <Download size={13} /> MD
          </button>
          <button
            type="button"
            onClick={() => void handleDownloadReport('txt')}
            className="btn-base text-[11.5px]"
            title="Descargar TXT sanitizado"
          >
            <Download size={13} /> TXT
          </button>
          <button
            type="button"
            onClick={() => void loadVault()}
            className="btn-base px-2.5 text-[11.5px]"
            title="Actualizar vault"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* Real-data Summary Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="glass-surface rounded-lg px-3.5 py-2.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-[#8EA0C2]">
            Total archivados
          </div>
          <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-[#EEF2FF]">
            {summary.total}
          </div>
        </div>
        <div className="glass-surface rounded-lg px-3.5 py-2.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-emerald-300/85">
            Resueltos (evidencia)
          </div>
          <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-emerald-300">
            {summary.resolved}
          </div>
        </div>
        <div className="glass-surface rounded-lg px-3.5 py-2.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-amber-300/90">
            Pendientes de solución
          </div>
          <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-amber-200">
            {summary.pendingTotal}
          </div>
        </div>
        <div className="glass-surface rounded-lg px-3.5 py-2.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-[#00BFFF]/85">
            No reproducibles
          </div>
          <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-[#7DD3FC]">
            {summary.nonReproducible}
          </div>
        </div>
      </div>

      {/* Two Primary Views */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setView('archive');
              setPage(1);
            }}
            className={`btn-base text-[12px] ${
              view === 'archive' ? 'btn-primary' : 'btn-ghost'
            }`}
          >
            <Archive size={13} /> Archivo de errores
            <span className="ml-1 font-mono text-[11px] tabular-nums opacity-85">
              {summary.total}
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              setView('pending');
              setPage(1);
            }}
            className={`btn-base text-[12px] ${
              view === 'pending' ? 'btn-primary' : 'btn-ghost'
            }`}
          >
            <AlertTriangle size={13} /> Errores pendientes de solución
            <span className="ml-1 font-mono text-[11px] tabular-nums opacity-85">
              {summary.pendingTotal}
            </span>
          </button>
        </div>
        {runIdFilter && (
          <button
            type="button"
            onClick={() => void handleCopyReport(`Run ${runIdFilter} copiado`, 'txt', { runId: runIdFilter })}
            className="btn-base text-[11.5px]"
          >
            <ClipboardCopy size={12} /> Copiar por Run ID ({runIdFilter})
          </button>
        )}
      </div>

      {/* Compact Filters */}
      <div className="glass-surface grid grid-cols-1 gap-2 rounded-lg p-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5">
        <label className="relative flex items-center sm:col-span-2 lg:col-span-2 xl:col-span-2">
          <Search size={13} className="pointer-events-none absolute left-2.5 text-[#8EA0C2]" />
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder="Buscar error, archivo, causa, Run ID..."
            className="field-input w-full pl-8 text-[12px]"
          />
        </label>

        <select
          value={severity}
          onChange={(e) => {
            setSeverity(e.target.value);
            setPage(1);
          }}
          className="field-input text-[12px]"
        >
          <option value="">Todas las severidades</option>
          <option value="critical">Crítico</option>
          <option value="error">Error</option>
          <option value="warning">Warning</option>
        </select>

        <select
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
          className="field-input text-[12px]"
        >
          <option value="">Todos los estados</option>
          <option value="pending">Pendiente</option>
          <option value="diagnosing">En diagnóstico</option>
          <option value="repairing">En reparación</option>
          <option value="verifying">En verificación</option>
          <option value="resolved">Resuelto</option>
          <option value="escalated">Escalado</option>
        </select>

        <select
          value={agent}
          onChange={(e) => {
            setAgent(e.target.value);
            setPage(1);
          }}
          className="field-input text-[12px]"
        >
          <option value="">Todos los agentes</option>
          {summary.distinct.agents.map((a) => (
            <option key={a} value={a}>{a}</option>
          ))}
        </select>

        <select
          value={provider}
          onChange={(e) => {
            setProvider(e.target.value);
            setPage(1);
          }}
          className="field-input text-[12px]"
        >
          <option value="">Todos los proveedores</option>
          {summary.distinct.providers.map((p) => (
            <option key={p} value={p}>{p}</option>
          ))}
        </select>

        <select
          value={model}
          onChange={(e) => {
            setModel(e.target.value);
            setPage(1);
          }}
          className="field-input text-[12px]"
        >
          <option value="">Todos los modelos</option>
          {summary.distinct.models.map((m) => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>

        <select
          value={project}
          onChange={(e) => {
            setProject(e.target.value);
            setPage(1);
          }}
          className="field-input text-[12px]"
        >
          <option value="">Todos los proyectos</option>
          {summary.distinct.projects.map((p) => (
            <option key={p} value={p}>{p}</option>
          ))}
        </select>

        <select
          value={runIdFilter}
          onChange={(e) => {
            setRunIdFilter(e.target.value);
            setPage(1);
          }}
          className="field-input text-[12px]"
        >
          <option value="">Todos los Run ID</option>
          {summary.distinct.runIds.map((id) => (
            <option key={id} value={id}>{id}</option>
          ))}
        </select>

        <div className="flex items-center gap-1.5">
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => {
              setDateFrom(e.target.value);
              setPage(1);
            }}
            className="field-input w-full text-[11.5px]"
            aria-label="Fecha desde"
          />
          <input
            type="date"
            value={dateTo}
            onChange={(e) => {
              setDateTo(e.target.value);
              setPage(1);
            }}
            className="field-input w-full text-[11.5px]"
            aria-label="Fecha hasta"
          />
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">
          {errorMsg}
        </div>
      )}

      {/* Results Table */}
      <div className="glass-surface overflow-hidden rounded-xl">
        {loading && entries.length === 0 ? (
          <div className="p-8 text-center text-[13px] text-[#8EA0C2]">
            Cargando registros del Vault...
          </div>
        ) : entries.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 p-10 text-center">
            <ShieldCheck size={28} className="text-emerald-400/75" />
            <div className="text-[13.5px] font-medium text-[#EEF2FF]">
              {view === 'pending'
                ? 'No hay errores pendientes con estos filtros'
                : 'Aún no hay errores técnicos registrados'}
            </div>
            <p className="max-w-md text-[12px] text-[#8EA0C2]">
              Esta bóveda registra únicamente fallos técnicos reales (runtime, compilación, contratos, proveedores o validación) y conserva la evidencia incluso después de resolverse.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-left text-[12px]">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] bg-[#070B18]/60 text-[11px] uppercase tracking-wider text-[#8EA0C2]">
                  <th className="px-3 py-2.5">ID / Fecha</th>
                  <th className="px-3 py-2.5">Severidad</th>
                  <th className="px-3 py-2.5">Estado</th>
                  <th className="px-3 py-2.5">Tipo / Componente</th>
                  <th className="px-3 py-2.5">Agente / Modelo</th>
                  <th className="px-3 py-2.5">Proyecto / Run</th>
                  <th className="px-3 py-2.5 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {entries.map((item) => {
                  const st = STATUS_LABEL[item.status] || STATUS_LABEL.pending;
                  const sv = SEVERITY_LABEL[item.severity] || SEVERITY_LABEL.error;
                  return (
                    <tr
                      key={item.id}
                      onClick={() => setSelected(item)}
                      className="cursor-pointer transition-colors hover:bg-[#8B5CF6]/10"
                    >
                      <td className="px-3 py-2.5 align-top">
                        <div className="font-mono text-[11.5px] font-medium text-[#EEF2FF]">
                          {item.id}
                        </div>
                        <div className="font-mono text-[10.5px] tabular-nums text-[#8EA0C2]">
                          {item.timestamp.replace('T', ' ').slice(0, 19)}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <span className={`inline-block rounded border px-1.5 py-0.5 text-[10.5px] font-semibold ${sv.cls}`}>
                          {sv.label}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <span className={`inline-block rounded border px-1.5 py-0.5 text-[10.5px] font-semibold ${st.cls}`}>
                          {st.label}
                        </span>
                        {item.nonReproducible && (
                          <div className="mt-0.5 font-mono text-[10px] text-[#7DD3FC]">
                            No reproducible
                          </div>
                        )}
                      </td>
                      <td className="max-w-[260px] px-3 py-2.5 align-top">
                        <div className="truncate font-medium text-[#EEF2FF]">
                          {item.errorType}
                        </div>
                        <div className="truncate font-mono text-[11px] text-[#8EA0C2]">
                          {item.affectedFileOrComponent}
                        </div>
                      </td>
                      <td className="max-w-[200px] px-3 py-2.5 align-top">
                        <div className="truncate text-[#EEF2FF]">{item.agent}</div>
                        <div className="truncate font-mono text-[10.5px] text-[#8EA0C2]">
                          {item.provider} / {item.model}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <div className="text-[#EEF2FF]">{item.project}</div>
                        <div className="font-mono text-[10.5px] text-[#8EA0C2]">
                          {item.runId}
                        </div>
                      </td>
                      <td
                        className="px-3 py-2.5 text-right align-top"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => void handleCopyReport(`Copiado ${item.id}`, 'txt', { errorId: item.id })}
                          className="btn-base btn-ghost px-2 py-1 text-[11px]"
                          title="Copiar informe individual sanitizado"
                        >
                          <ClipboardCopy size={12} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-[var(--border-hairline)] px-3.5 py-2 text-[11.5px] text-[#8EA0C2]">
            <span className="font-mono tabular-nums">
              Página {page} de {totalPages} · {totalCount} registros
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="btn-base px-2 py-1 text-[11px]"
              >
                <ChevronLeft size={13} />
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="btn-base px-2 py-1 text-[11px]"
              >
                <ChevronRight size={13} />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Detailed Inspection Modal */}
      {selected && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#030612]/80 p-4 backdrop-blur-sm"
          onClick={() => setSelected(null)}
        >
          <div
            className="glass-card max-h-[88vh] w-full max-w-3xl overflow-y-auto rounded-2xl p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] pb-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[12px] font-semibold text-[#A78BFA]">
                    {selected.id}
                  </span>
                  <span className={`rounded border px-1.5 py-0.5 text-[10.5px] font-semibold ${(SEVERITY_LABEL[selected.severity] || SEVERITY_LABEL.error).cls}`}>
                    {(SEVERITY_LABEL[selected.severity] || SEVERITY_LABEL.error).label}
                  </span>
                  <span className={`rounded border px-1.5 py-0.5 text-[10.5px] font-semibold ${(STATUS_LABEL[selected.status] || STATUS_LABEL.pending).cls}`}>
                    {(STATUS_LABEL[selected.status] || STATUS_LABEL.pending).label}
                  </span>
                </div>
                <h4 className="mt-1 font-display text-[16px] font-semibold text-[#EEF2FF]">
                  {selected.errorType} · {selected.affectedFileOrComponent}
                </h4>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="btn-base btn-ghost px-2 py-1"
                aria-label="Cerrar detalle"
              >
                <X size={16} />
              </button>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-3 text-[12px] sm:grid-cols-3">
              <div>
                <div className="text-[10.5px] uppercase text-[#8EA0C2]">Fecha y hora</div>
                <div className="font-mono tabular-nums text-[#EEF2FF]">{selected.timestamp}</div>
              </div>
              <div>
                <div className="text-[10.5px] uppercase text-[#8EA0C2]">Proyecto / Run ID</div>
                <div className="font-mono text-[#EEF2FF]">{selected.project} · {selected.runId}</div>
              </div>
              <div>
                <div className="text-[10.5px] uppercase text-[#8EA0C2]">Agente</div>
                <div className="text-[#EEF2FF]">{selected.agent}</div>
              </div>
              <div>
                <div className="text-[10.5px] uppercase text-[#8EA0C2]">Proveedor / Modelo</div>
                <div className="font-mono text-[#EEF2FF]">{selected.provider} / {selected.model}</div>
              </div>
              <div>
                <div className="text-[10.5px] uppercase text-[#8EA0C2]">Reintentos</div>
                <div className="font-mono tabular-nums text-[#EEF2FF]">{selected.retryCount}</div>
              </div>
              <div>
                <div className="text-[10.5px] uppercase text-[#8EA0C2]">Estado operativo</div>
                <select
                  disabled={updatingId === selected.id}
                  value={selected.status}
                  onChange={(e) =>
                    void handleUpdateRecord(selected.id, {
                      status: e.target.value as ErrorVaultStatus,
                    })
                  }
                  className="field-input mt-0.5 w-full py-1 text-[11.5px]"
                >
                  <option value="pending">Pendiente</option>
                  <option value="diagnosing">En diagnóstico</option>
                  <option value="repairing">En reparación</option>
                  <option value="verifying">En verificación</option>
                  <option value="resolved">Resuelto</option>
                  <option value="escalated">Escalado</option>
                </select>
              </div>
            </div>

            <label className="mt-3 flex cursor-pointer items-center gap-2 text-[12px] text-[#8EA0C2]">
              <input
                type="checkbox"
                checked={selected.nonReproducible}
                disabled={updatingId === selected.id}
                onChange={(e) =>
                  void handleUpdateRecord(selected.id, {
                    nonReproducible: e.target.checked,
                  })
                }
              />
              Marcar como no reproducible actualmente (sin eliminar del historial)
            </label>

            <div className="mt-4 space-y-3 text-[12.5px]">
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-[#8EA0C2]">
                  Mensaje técnico sanitizado
                </div>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--border-hairline)] bg-[#050814] p-3 font-mono text-[11.5px] text-rose-200">
                  {selected.technicalMessage}
                </pre>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="glass-surface rounded-lg p-3">
                  <div className="text-[11px] font-semibold uppercase text-[#8EA0C2]">
                    Causa probable
                  </div>
                  <p className="mt-1 text-[#EEF2FF]">{selected.probableCause || '-'}</p>
                </div>
                <div className="glass-surface rounded-lg p-3">
                  <div className="text-[11px] font-semibold uppercase text-[#8EA0C2]">
                    Diagnóstico
                  </div>
                  <p className="mt-1 text-[#EEF2FF]">{selected.diagnosis || 'Sin diagnóstico registrado.'}</p>
                </div>
              </div>

              <div className="glass-surface rounded-lg p-3">
                <div className="text-[11px] font-semibold uppercase text-[#8EA0C2]">
                  Solución aplicada / propuesta
                </div>
                <p className="mt-1 text-[#EEF2FF]">{selected.solutionAppliedOrProposed || 'Pendiente.'}</p>
              </div>

              <div className="glass-surface rounded-lg p-3">
                <div className="text-[11px] font-semibold uppercase text-[#8EA0C2]">
                  Validaciones (Typecheck / Lint / Tests / Build / Live Studio)
                </div>
                <div className="mt-2 flex flex-wrap gap-2 font-mono text-[11px]">
                  {(['typecheck', 'lint', 'tests', 'build', 'liveStudio'] as const).map((key) => {
                    const val = selected.validationResults?.[key] || 'N/A';
                    const cls =
                      val === 'PASS'
                        ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-200'
                        : val === 'FAIL'
                          ? 'border-rose-500/35 bg-rose-500/15 text-rose-200'
                          : 'border-[var(--border-hairline)] bg-[#050814]/60 text-[#8EA0C2]';
                    return (
                      <span key={key} className={`rounded border px-2 py-0.5 ${cls}`}>
                        {key}: {val}
                      </span>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3">
                <div className="flex items-center gap-1.5 text-[11.5px] text-emerald-300">
                  <CheckCircle2 size={13} />
                  <span>Secretos redactados automáticamente</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleCopyReport(`Copiado ${selected.id}`, 'txt', { errorId: selected.id })}
                    className="btn-base btn-primary text-[11.5px]"
                  >
                    <ClipboardCopy size={13} /> Copiar informe técnico
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadReport('markdown', { errorId: selected.id })}
                    className="btn-base text-[11.5px]"
                  >
                    <Download size={13} /> MD
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadReport('json', { errorId: selected.id })}
                    className="btn-base text-[11.5px]"
                  >
                    <Download size={13} /> JSON
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
