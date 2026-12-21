import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRightLeft,
  Ban,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  Download,
  FileJson,
  FileText,
  FolderGit2,
  History,
  Layers,
  Loader2,
  MessageSquare,
  Network,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  BackupEntry,
  Conversation,
  ExecutionHistoryEntry,
  ExecutionHistorySummary,
  ExecutionSeverity,
  ExecutionStatus,
  GlobalSession,
} from '../types';
import { apiFetch, readJsonResponse } from '../utils/http';
import {
  EXECUTION_SOURCE_LABELS,
  extractExportAdditionalEvidence,
  formatDiagnosticValueForDisplay,
  getDiagnosisSearchableText,
  getStructuredDiagnosisView,
  type ExecutionEntryLike,
} from '../../shared/executionDiagnostics';
import { ErrorIntelligenceVault } from './ErrorIntelligenceVault';
import { MarkdownView } from './MarkdownView';
import { RollbackTab } from './RollbackTab';

interface HistoryTabProps {
  globalSessions: GlobalSession[];
  conversations: Conversation[];
  backups: BackupEntry[];
  onRefreshBackups: () => Promise<void>;
  onRefreshWorkspace: () => Promise<void>;
  onOpenConversation: (conversationId: string) => void;
  onOpenGlobalChat: () => void;
  onConfirm: (
    title: string,
    message: string,
    variant?: 'info' | 'warning' | 'danger'
  ) => Promise<boolean>;
  onAlert: (title: string, message: string) => Promise<void>;
}

type ExecutionViewMode = 'live' | 'good' | 'bad' | 'by_agent' | 'by_run';

const EMPTY_SUMMARY: ExecutionHistorySummary = {
  total: 0,
  good: 0,
  bad: 0,
  active: 0,
  success: 0,
  recovered: 0,
  completedWithWarnings: 0,
  failed: 0,
  blocked: 0,
  cancelled: 0,
  totalRetries: 0,
  totalProviderSwitches: 0,
  avgDurationMs: 0,
  distinct: { agents: [], providers: [], models: [], projects: [], severities: [] },
};

const STATUS_META: Record<
  ExecutionStatus,
  { label: string; badgeClass: string; cardBorder: string; kind: 'good' | 'bad' | 'active' }
> = {
  pending: {
    label: 'ACTIVO · Pendiente',
    badgeClass: 'border-slate-500/35 bg-slate-500/15 text-slate-300',
    cardBorder: 'border-slate-600/35',
    kind: 'active',
  },
  queued: {
    label: 'ACTIVO · En cola',
    badgeClass: 'border-slate-500/35 bg-slate-500/15 text-slate-300',
    cardBorder: 'border-slate-600/35',
    kind: 'active',
  },
  analyzing: {
    label: 'ACTIVO · Analizando',
    badgeClass: 'border-indigo-500/35 bg-indigo-500/15 text-indigo-300',
    cardBorder: 'border-indigo-500/30',
    kind: 'active',
  },
  running: {
    label: 'ACTIVO · En ejecución',
    badgeClass: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
    cardBorder: 'border-sky-500/35',
    kind: 'active',
  },
  waiting_response: {
    label: 'ACTIVO · Esperando respuesta',
    badgeClass: 'border-cyan-500/35 bg-cyan-500/15 text-cyan-300',
    cardBorder: 'border-cyan-500/30',
    kind: 'active',
  },
  recovering: {
    label: 'ACTIVO · Recuperando',
    badgeClass: 'border-amber-500/40 bg-amber-500/15 text-amber-200',
    cardBorder: 'border-amber-500/35',
    kind: 'active',
  },
  retrying: {
    label: 'ACTIVO · Reintentando',
    badgeClass: 'border-amber-500/40 bg-amber-500/15 text-amber-200',
    cardBorder: 'border-amber-500/35',
    kind: 'active',
  },
  success: {
    label: 'BUENO · Éxito',
    badgeClass: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
    cardBorder: 'border-emerald-500/20',
    kind: 'good',
  },
  completed: {
    label: 'BUENO · Completado',
    badgeClass: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
    cardBorder: 'border-emerald-500/20',
    kind: 'good',
  },
  recovered: {
    label: 'BUENO · Recuperado',
    badgeClass: 'border-sky-500/35 bg-sky-500/15 text-sky-300',
    cardBorder: 'border-sky-500/30',
    kind: 'good',
  },
  completed_with_warnings: {
    label: 'BUENO · Con advertencias',
    badgeClass: 'border-amber-500/35 bg-amber-500/15 text-amber-200',
    cardBorder: 'border-amber-500/25',
    kind: 'good',
  },
  failed: {
    label: 'MALO · Fallido',
    badgeClass: 'border-rose-500/35 bg-rose-500/15 text-rose-300',
    cardBorder: 'border-rose-500/30',
    kind: 'bad',
  },
  blocked: {
    label: 'MALO · Bloqueado',
    badgeClass: 'border-fuchsia-500/35 bg-fuchsia-500/15 text-fuchsia-300',
    cardBorder: 'border-fuchsia-500/30',
    kind: 'bad',
  },
  cancelled: {
    label: 'MALO · Cancelado',
    badgeClass: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
    cardBorder: 'border-amber-500/25',
    kind: 'bad',
  },
};

const SEVERITY_META: Record<ExecutionSeverity, { label: string; badgeClass: string }> = {
  info: {
    label: 'info',
    badgeClass: 'border-slate-700 bg-slate-900/70 text-slate-300',
  },
  warning: {
    label: 'warning',
    badgeClass: 'border-amber-500/35 bg-amber-500/10 text-amber-200',
  },
  recoverable_error: {
    label: 'recoverable_error',
    badgeClass: 'border-sky-500/35 bg-sky-500/10 text-sky-200',
  },
  critical_error: {
    label: 'critical_error',
    badgeClass: 'border-rose-500/40 bg-rose-500/15 text-rose-200',
  },
  blocking_error: {
    label: 'blocking_error',
    badgeClass: 'border-fuchsia-500/40 bg-fuchsia-500/15 text-fuchsia-200',
  },
};

const SOURCE_LABELS: Record<string, string> = EXECUTION_SOURCE_LABELS;

function StatusIcon({ status }: { status: ExecutionStatus }) {
  const meta = STATUS_META[status] || STATUS_META.failed;
  if (meta.kind === 'active') return <Loader2 size={11} className="animate-spin" />;
  if (status === 'recovered') return <ShieldCheck size={11} />;
  if (status === 'completed_with_warnings' || status === 'cancelled') {
    return <AlertTriangle size={11} />;
  }
  if (status === 'blocked') return <Ban size={11} />;
  if (meta.kind === 'good') return <CheckCircle2 size={11} />;
  return <XCircle size={11} />;
}

export function HistoryTab({
  globalSessions,
  conversations,
  backups,
  onRefreshBackups,
  onRefreshWorkspace,
  onOpenConversation,
  onOpenGlobalChat,
  onConfirm,
  onAlert,
}: HistoryTabProps) {
  const [subTab, setSubTab] = useState<'global' | 'executions' | 'error_vault' | 'chats' | 'rollback'>('executions');
  const [execView, setExecView] = useState<ExecutionViewMode>('live');
  const [executions, setExecutions] = useState<ExecutionHistoryEntry[]>([]);
  const [execSummary, setExecSummary] = useState<ExecutionHistorySummary>(EMPTY_SUMMARY);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 40;

  const [execLoading, setExecLoading] = useState(false);
  const [execError, setExecError] = useState('');
  const [streamConnected, setStreamConnected] = useState(false);

  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'good' | 'bad' | 'active'>('all');
  const [statusFilter, setStatusFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');
  const [sourceFilter, setSourceFilter] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [providerFilter, setProviderFilter] = useState('');
  const [modelFilter, setModelFilter] = useState('');
  const [projectFilter, setProjectFilter] = useState('');
  const [dateFromFilter, setDateFromFilter] = useState('');
  const [dateToFilter, setDateToFilter] = useState('');
  const [searchFilter, setSearchFilter] = useState('');

  const [expandedDiagIds, setExpandedDiagIds] = useState<Record<string, boolean>>({});
  const [expandedAgentGroups, setExpandedAgentGroups] = useState<Record<string, boolean>>({});
  const [expandedRunGroups, setExpandedRunGroups] = useState<Record<string, boolean>>({});
  const [exportingKey, setExportingKey] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const effectiveOutcomeFilter =
    execView === 'good'
      ? 'good'
      : execView === 'bad'
        ? 'bad'
        : outcomeFilter;

  const buildExportQuery = useCallback(
    (exportAll: boolean) => {
      const qs = new URLSearchParams();
      if (exportAll) {
        qs.set('all', '1');
        return qs;
      }
      if (effectiveOutcomeFilter !== 'all') qs.set('outcome', effectiveOutcomeFilter);
      if (statusFilter) qs.set('status', statusFilter);
      if (severityFilter) qs.set('severity', severityFilter);
      if (sourceFilter) qs.set('source', sourceFilter);
      if (agentFilter) qs.set('agentName', agentFilter);
      if (providerFilter) qs.set('providerName', providerFilter);
      if (modelFilter) qs.set('modelId', modelFilter);
      if (projectFilter) qs.set('projectPath', projectFilter);
      if (dateFromFilter) qs.set('dateFrom', dateFromFilter);
      if (dateToFilter) qs.set('dateTo', dateToFilter);
      if (searchFilter.trim()) qs.set('search', searchFilter.trim());
      return qs;
    },
    [
      agentFilter,
      dateFromFilter,
      dateToFilter,
      effectiveOutcomeFilter,
      modelFilter,
      projectFilter,
      providerFilter,
      searchFilter,
      severityFilter,
      sourceFilter,
      statusFilter,
    ]
  );

  const handleCopyMarkdown = useCallback(async () => {
    setExportingKey('copy-md');
    setExportNotice(null);
    try {
      const qs = buildExportQuery(false);
      qs.set('format', 'md');
      const res = await apiFetch(`/api/intelligence/executions/export?${qs.toString()}`);
      const data = await readJsonResponse<{ content?: string; eventCount?: number }>(
        res,
        'No se pudo generar el informe Markdown.'
      );
      const md = data.content || '';
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(md);
      } else {
        const ta = document.createElement('textarea');
        ta.value = md;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setExportNotice({
        kind: 'ok',
        text: `Markdown copiado al portapapeles (${data.eventCount ?? 0} evento(s)).`,
      });
    } catch (err: unknown) {
      setExportNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setExportingKey(null);
    }
  }, [buildExportQuery]);

  const handleDownloadExport = useCallback(
    async (format: 'md' | 'json', exportAll: boolean) => {
      const key = `${format}-${exportAll ? 'all' : 'filtered'}`;
      setExportingKey(key);
      setExportNotice(null);
      try {
        const qs = buildExportQuery(exportAll);
        qs.set('format', format);
        const res = await apiFetch(`/api/intelligence/executions/export?${qs.toString()}`);
        const data = await readJsonResponse<{
          content?: string;
          filename?: string;
          mimeType?: string;
          eventCount?: number;
        }>(res, `No se pudo exportar en formato ${format.toUpperCase()}.`);
        const blob = new Blob([data.content || ''], {
          type: data.mimeType || (format === 'json' ? 'application/json' : 'text/markdown'),
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = data.filename || `historial-minato.${format}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        setExportNotice({
          kind: 'ok',
          text: `Exportado ${data.filename || `historial.${format}`} (${data.eventCount ?? 0} evento(s)).`,
        });
      } catch (err: unknown) {
        setExportNotice({
          kind: 'err',
          text: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setExportingKey(null);
      }
    },
    [buildExportQuery]
  );

  const loadExecutions = useCallback(async () => {
    setExecLoading(true);
    setExecError('');
    try {
      const qs = new URLSearchParams();
      if (effectiveOutcomeFilter !== 'all') qs.set('outcome', effectiveOutcomeFilter);
      if (statusFilter) qs.set('status', statusFilter);
      if (severityFilter) qs.set('severity', severityFilter);
      if (sourceFilter) qs.set('source', sourceFilter);
      if (agentFilter) qs.set('agentName', agentFilter);
      if (providerFilter) qs.set('providerName', providerFilter);
      if (modelFilter) qs.set('modelId', modelFilter);
      if (projectFilter) qs.set('projectPath', projectFilter);
      if (dateFromFilter) qs.set('dateFrom', dateFromFilter);
      if (dateToFilter) qs.set('dateTo', dateToFilter);
      if (searchFilter.trim()) qs.set('search', searchFilter.trim());
      qs.set('page', String(page));
      qs.set('pageSize', String(execView === 'by_agent' || execView === 'by_run' ? 120 : pageSize));

      const res = await apiFetch(`/api/intelligence/executions?${qs.toString()}`);
      const data = await readJsonResponse<{
        entries?: ExecutionHistoryEntry[];
        summary?: ExecutionHistorySummary;
        totalCount?: number;
        page?: number;
      }>(res, 'No se pudo cargar el historial de ejecuciones.');
      setExecutions(data.entries || []);
      setExecSummary(data.summary || EMPTY_SUMMARY);
      setTotalCount(data.totalCount ?? (data.entries?.length || 0));
    } catch (err: unknown) {
      setExecError(err instanceof Error ? err.message : String(err));
    } finally {
      setExecLoading(false);
    }
  }, [
    agentFilter,
    dateFromFilter,
    dateToFilter,
    effectiveOutcomeFilter,
    execView,
    modelFilter,
    page,
    projectFilter,
    providerFilter,
    searchFilter,
    severityFilter,
    sourceFilter,
    statusFilter,
  ]);

  useEffect(() => {
    if (subTab === 'executions') {
      void loadExecutions();
    }
  }, [loadExecutions, subTab]);

  // Real-time SSE stream for Executions tab
  const entryMatchesCurrentFilters = useCallback(
    (entry: ExecutionHistoryEntry): boolean => {
      if (effectiveOutcomeFilter !== 'all' && entry.outcome !== effectiveOutcomeFilter) {
        return false;
      }
      if (statusFilter && entry.status !== statusFilter) return false;
      if (severityFilter && (entry.severity || 'info') !== severityFilter) return false;
      if (sourceFilter && entry.source !== sourceFilter) return false;
      if (agentFilter && entry.agentName.toLowerCase() !== agentFilter.toLowerCase()) return false;
      if (
        providerFilter &&
        entry.providerName.toLowerCase() !== providerFilter.toLowerCase() &&
        entry.initialProviderName?.toLowerCase() !== providerFilter.toLowerCase()
      ) {
        return false;
      }
      if (
        modelFilter &&
        entry.modelId.toLowerCase() !== modelFilter.toLowerCase() &&
        entry.initialModelId?.toLowerCase() !== modelFilter.toLowerCase()
      ) {
        return false;
      }
      if (projectFilter && (entry.projectPath || '').toLowerCase() !== projectFilter.toLowerCase()) {
        return false;
      }
      if (searchFilter.trim()) {
        const q = searchFilter.trim().toLowerCase();
        if (!getDiagnosisSearchableText(entry as ExecutionEntryLike).includes(q)) return false;
      }
      return true;
    },
    [
      agentFilter,
      effectiveOutcomeFilter,
      modelFilter,
      projectFilter,
      providerFilter,
      searchFilter,
      severityFilter,
      sourceFilter,
      statusFilter,
    ]
  );

  useEffect(() => {
    if (subTab !== 'executions') {
      setStreamConnected(false);
      return;
    }
    const ctrl = new AbortController();
    let cancelled = false;

    const connectSse = async () => {
      try {
        const res = await apiFetch('/api/intelligence/executions/stream', {
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) return;
        setStreamConnected(true);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            const dataLine = frame
              .split('\n')
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim())
              .join('\n');
            if (!dataLine) continue;
            try {
              const payload = JSON.parse(dataLine) as {
                event?: string;
                entry?: ExecutionHistoryEntry;
                summary?: ExecutionHistorySummary;
              };
              if (payload.summary) {
                setExecSummary(payload.summary);
              }
              if (payload.event === 'execution_upsert' && payload.entry) {
                const updated = payload.entry;
                setExecutions((prev) => {
                  const matches = entryMatchesCurrentFilters(updated);
                  const idx = prev.findIndex((e) => e.id === updated.id);
                  if (!matches) {
                    return idx >= 0 ? prev.filter((e) => e.id !== updated.id) : prev;
                  }
                  if (idx >= 0) {
                    const next = [...prev];
                    next[idx] = updated;
                    return next;
                  }
                  return page === 1 ? [updated, ...prev].slice(0, 120) : prev;
                });
              }
            } catch {
              // ignore malformed SSE JSON frame
            }
          }
        }
      } catch {
        // stream aborted or closed
      } finally {
        if (!cancelled) setStreamConnected(false);
      }
    };

    void connectSse();
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [entryMatchesCurrentFilters, page, subTab]);

  const toggleDiagnosis = (id: string) => {
    setExpandedDiagIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const agentGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        agentName: string;
        entries: ExecutionHistoryEntry[];
        goodCount: number;
        recoveredCount: number;
        badCount: number;
        activeCount: number;
        avgMs: number;
        providers: string[];
      }
    >();
    for (const entry of executions) {
      const key = entry.agentName || 'Sistema';
      let grp = map.get(key);
      if (!grp) {
        grp = {
          agentName: key,
          entries: [],
          goodCount: 0,
          recoveredCount: 0,
          badCount: 0,
          activeCount: 0,
          avgMs: 0,
          providers: [],
        };
        map.set(key, grp);
      }
      grp.entries.push(entry);
      if (entry.outcome === 'good') grp.goodCount += 1;
      else if (entry.outcome === 'active') grp.activeCount += 1;
      else grp.badCount += 1;
      if (entry.status === 'recovered') grp.recoveredCount += 1;
      if (entry.providerName && !grp.providers.includes(entry.providerName)) {
        grp.providers.push(entry.providerName);
      }
    }
    return Array.from(map.values())
      .map((g) => ({
        ...g,
        avgMs:
          g.entries.length > 0
            ? Math.round(
                g.entries.reduce((acc, item) => acc + (item.durationMs || 0), 0) / g.entries.length
              )
            : 0,
      }))
      .sort((a, b) => b.entries.length - a.entries.length);
  }, [executions]);

  const runGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        groupKey: string;
        runId?: string;
        source: string;
        timestamp: string;
        projectPath?: string;
        entries: ExecutionHistoryEntry[];
        goodCount: number;
        badCount: number;
        activeCount: number;
        totalSwitches: number;
      }
    >();
    for (const entry of executions) {
      const groupKey = entry.runId || entry.sessionId || entry.id;
      let grp = map.get(groupKey);
      if (!grp) {
        grp = {
          groupKey,
          runId: entry.runId,
          source: entry.source,
          timestamp: entry.timestamp,
          projectPath: entry.projectPath,
          entries: [],
          goodCount: 0,
          badCount: 0,
          activeCount: 0,
          totalSwitches: 0,
        };
        map.set(groupKey, grp);
      }
      grp.entries.push(entry);
      if (entry.outcome === 'good') grp.goodCount += 1;
      else if (entry.outcome === 'active') grp.activeCount += 1;
      else grp.badCount += 1;
      grp.totalSwitches += entry.providerSwitches?.length || 0;
    }
    return Array.from(map.values()).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }, [executions]);

  const allRuns = globalSessions
    .flatMap((s) =>
      s.runs.map((r) => ({
        ...r,
        sessionTitle: s.title,
      }))
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const renderExecutionCard = (entry: ExecutionHistoryEntry) => {
    const meta = STATUS_META[entry.status] || STATUS_META.failed;
    const sevMeta = SEVERITY_META[entry.severity || 'info'] || SEVERITY_META.info;
    const isGood = entry.outcome === 'good';
    const isDiagOpen = Boolean(expandedDiagIds[entry.id]);
    const diagView = getStructuredDiagnosisView(entry as ExecutionEntryLike);
    const additionalEvidence = extractExportAdditionalEvidence(diagView);
    const additionalEntries = Object.entries(additionalEvidence);
    const diagFieldValue = (key: string) =>
      diagView.canonicalFields.find((f) => f.key === key)?.value;

    return (
      <article
        key={entry.id}
        className={`surface-panel space-y-2 rounded-xl border p-4 ${meta.cardBorder}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <span
              className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-semibold ${meta.badgeClass}`}
            >
              <StatusIcon status={entry.status} />
              {meta.label}
            </span>

            <span
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${sevMeta.badgeClass}`}
            >
              {sevMeta.label}
            </span>

            <span className="font-semibold text-slate-100">{entry.agentName}</span>
            <span className="text-slate-500">·</span>
            <span className="font-mono text-[11.5px] text-sky-300">
              {entry.providerName}/{entry.modelId}
            </span>
            <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-300">
              {SOURCE_LABELS[entry.source] || entry.source} · {entry.operation}
              {entry.stage && entry.stage !== entry.operation ? ` (${entry.stage})` : ''}
            </span>
            {entry.projectPath && (
              <span
                className="inline-flex max-w-[200px] items-center gap-1 truncate rounded border border-slate-800 bg-slate-900/70 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-400"
                title={entry.projectPath}
              >
                <FolderGit2 size={10} />
                {entry.projectPath.split('/').slice(-2).join('/') || entry.projectPath}
              </span>
            )}
            {entry.componentOrFile && (
              <span className="max-w-[220px] truncate font-mono text-[11px] text-slate-400">
                {entry.componentOrFile}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-400 tabular-nums">
            <span className="inline-flex items-center gap-1">
              <Clock size={11} />
              {entry.durationMs} ms
            </span>
            {entry.retries > 0 && (
              <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-amber-200">
                {entry.retries} reintento(s)
              </span>
            )}
            {entry.keyRotations > 0 && (
              <span className="rounded border border-purple-500/30 bg-purple-500/10 px-1.5 py-0.5 text-purple-200">
                {entry.keyRotations} rotación(es) key
              </span>
            )}
            <span>{new Date(entry.timestamp).toLocaleString()}</span>
          </div>
        </div>

        {diagView.providerSwitches.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
            {diagView.providerSwitches.map((sw, idx) => (
              <span
                key={`${entry.id}-sw-${idx}`}
                className="inline-flex items-center gap-1 rounded border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 font-mono text-indigo-200"
                title={sw.reason}
              >
                <ArrowRightLeft size={11} />
                {sw.fromProvider}/{sw.fromModel} → {sw.toProvider}/{sw.toModel}
              </span>
            ))}
          </div>
        )}

        {entry.originalError && (
          <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-100">
            <span className="font-semibold text-amber-300">
              Error original preservado
              {entry.originalErrorCategory ? ` (${entry.originalErrorCategory})` : ''}:
            </span>{' '}
            <span className="font-mono break-words">{entry.originalError}</span>
          </div>
        )}

        {entry.recoverySummary && (
          <div
            className={`rounded-lg border px-3 py-2 text-[12px] ${
              isGood
                ? 'border-sky-500/25 bg-sky-500/10 text-sky-100'
                : 'border-slate-700 bg-slate-900/60 text-slate-300'
            }`}
          >
            <span className="font-semibold">Recuperación / diagnóstico:</span>{' '}
            {entry.recoverySummary}
          </div>
        )}

        {entry.finalError && entry.finalError !== entry.originalError && (
          <div className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-100">
            <span className="font-semibold text-rose-300">Error final:</span>{' '}
            <span className="font-mono break-words">{entry.finalError}</span>
          </div>
        )}

        {(diagView.hasStructuredDiagnosis || diagView.hasTimeline || diagView.hasAdditionalEvidence) && (
          <div className="pt-1">
            <button
              type="button"
              onClick={() => toggleDiagnosis(entry.id)}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700/80 bg-slate-900/60 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:border-slate-600 hover:text-slate-100"
            >
              <ShieldAlert size={12} className="text-sky-400" />
              {isDiagOpen
                ? 'Ocultar diagnóstico técnico y timeline'
                : `Ver diagnóstico estructurado${
                    diagView.hasStructuredDiagnosis
                      ? ` (${diagView.canonicalFieldCount} campos${
                          diagView.extraDiagnosisFields.length > 0
                            ? ` +${diagView.extraDiagnosisFields.length} extra`
                            : ''
                        })`
                      : ''
                  } y timeline (${diagView.timeline.length})`}
              {isDiagOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>

            {isDiagOpen && (
              <div className="mt-2.5 space-y-3 rounded-lg border border-slate-800 bg-[var(--bg-input)] p-3 text-[11.5px]">
                {diagView.hasStructuredDiagnosis && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    <div>
                      <span className="text-slate-500">errorCode:</span>{' '}
                      <span className="font-mono text-amber-300">
                        {formatDiagnosticValueForDisplay(diagFieldValue('errorCode'))}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500">errorCategory:</span>{' '}
                      <span className="font-mono text-slate-200">
                        {formatDiagnosticValueForDisplay(diagFieldValue('errorCategory'))}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500">originModule:</span>{' '}
                      <span className="font-mono text-slate-200">
                        {formatDiagnosticValueForDisplay(diagFieldValue('originModule'))}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500">affectedStage:</span>{' '}
                      <span className="font-mono text-slate-200">
                        {formatDiagnosticValueForDisplay(diagFieldValue('affectedStage'))}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500">originProvider / Model:</span>{' '}
                      <span className="font-mono text-sky-300">
                        {formatDiagnosticValueForDisplay(diagFieldValue('originProvider'))}/
                        {formatDiagnosticValueForDisplay(diagFieldValue('originModel'))}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500">canRetryAutomatically:</span>{' '}
                      <span className="font-mono text-slate-200">
                        {diagFieldValue('canRetryAutomatically') ? 'Sí' : 'No'} (intentado:{' '}
                        {diagFieldValue('recoveryAttempted') ? 'Sí' : 'No'})
                      </span>
                    </div>
                    <div className="sm:col-span-2 lg:col-span-3">
                      <span className="text-slate-500">humanSummary:</span>{' '}
                      <span className="text-slate-100">
                        {formatDiagnosticValueForDisplay(diagFieldValue('humanSummary'))}
                      </span>
                    </div>
                    <div className="sm:col-span-2 lg:col-span-3">
                      <span className="text-slate-500">technicalCause:</span>{' '}
                      <span className="text-slate-300">
                        {formatDiagnosticValueForDisplay(diagFieldValue('technicalCause'))}
                      </span>
                    </div>
                    <div className="sm:col-span-2 lg:col-span-3">
                      <span className="text-slate-500">impact:</span>{' '}
                      <span className="text-slate-300">
                        {formatDiagnosticValueForDisplay(diagFieldValue('impact'))}
                      </span>
                    </div>
                    <div className="sm:col-span-2 lg:col-span-3">
                      <span className="text-slate-500">recoveryResult:</span>{' '}
                      <span className="text-sky-200">
                        {formatDiagnosticValueForDisplay(diagFieldValue('recoveryResult'))}
                      </span>
                    </div>
                    <div className="sm:col-span-2 lg:col-span-3">
                      <span className="text-slate-500">suggestedAction:</span>{' '}
                      <span className="text-emerald-300">
                        {formatDiagnosticValueForDisplay(diagFieldValue('suggestedAction'))}
                      </span>
                    </div>
                    <div className="sm:col-span-2 lg:col-span-3">
                      <span className="text-slate-500">rawOriginalError:</span>{' '}
                      <span className="font-mono break-words text-rose-200">
                        {formatDiagnosticValueForDisplay(diagFieldValue('rawOriginalError'))}
                      </span>
                    </div>
                  </div>
                )}

                {diagView.hasTimeline && (
                  <div className="border-t border-slate-800 pt-2">
                    <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                      Línea de tiempo de ejecución
                    </div>
                    <div className="space-y-1">
                      {diagView.timeline.map((ev, tIdx) => (
                        <div
                          key={`${entry.id}-tl-${tIdx}`}
                          className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-300"
                        >
                          <span className="text-slate-500">
                            {new Date(ev.timestamp).toLocaleTimeString()}
                          </span>
                          <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-sky-300">
                            {ev.status}
                          </span>
                          {ev.stage && <span className="text-slate-400">[{ev.stage}]</span>}
                          <span className="break-words text-slate-200">{ev.message}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {additionalEntries.length > 0 && (
                  <div className="border-t border-slate-800 pt-2">
                    <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                      Evidencias adicionales
                    </div>
                    <div className="space-y-1.5 font-mono text-[11px]">
                      {additionalEntries.map(([ek, evVal]) => (
                        <div key={`${entry.id}-ev-${ek}`}>
                          <span className="text-slate-500">{ek}:</span>{' '}
                          <pre className="mt-0.5 whitespace-pre-wrap break-words rounded border border-slate-800 bg-slate-950/60 p-2 text-[10.5px] text-slate-300">
                            {formatDiagnosticValueForDisplay(evVal)}
                          </pre>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </article>
    );
  };

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      <div className="surface-panel flex flex-wrap items-center justify-between gap-3 border-b px-6 py-2.5">
        <div className="flex items-center gap-2.5">
          <History size={16} className="text-sky-400" />
          <h2 className="text-[14px] font-semibold text-slate-100">
            Historial y Copias de Seguridad
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-0.5">
          <button
            type="button"
            onClick={() => setSubTab('executions')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium ${
              subTab === 'executions'
                ? 'bg-indigo-500/20 text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Activity size={12} />
            Ejecuciones ({execSummary.total})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('error_vault')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition-colors ${
              subTab === 'error_vault'
                ? 'border border-[#8B5CF6]/45 bg-[#8B5CF6]/20 text-[#EEF2FF]'
                : 'text-[#8EA0C2] hover:text-[#EEF2FF]'
            }`}
          >
            <ShieldAlert size={12} className="text-[#A78BFA]" />
            Error Intelligence Vault
          </button>
          <button
            type="button"
            onClick={() => setSubTab('global')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium ${
              subTab === 'global'
                ? 'bg-indigo-500/20 text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Network size={12} />
            Chat Global ({allRuns.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('chats')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium ${
              subTab === 'chats'
                ? 'bg-indigo-500/20 text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <MessageSquare size={12} />
            Conversaciones ({conversations.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('rollback')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium ${
              subTab === 'rollback'
                ? 'bg-indigo-500/20 text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <RotateCcw size={12} />
            Restauración ({backups.length})
          </button>
        </div>
      </div>

      {subTab === 'executions' ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto max-w-6xl space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-7">
              <div className="surface-panel rounded-xl border p-3">
                <div className="text-[11px] text-slate-400">Total registradas</div>
                <div className="mt-1 font-mono text-lg font-bold text-slate-100 tabular-nums">
                  {execSummary.total}
                </div>
              </div>
              <div className="surface-panel rounded-xl border border-indigo-500/25 p-3">
                <div className="text-[11px] text-indigo-300">Activas ahora</div>
                <div className="mt-1 font-mono text-lg font-bold text-indigo-300 tabular-nums">
                  {execSummary.active ?? 0}
                </div>
              </div>
              <div className="surface-panel rounded-xl border border-emerald-500/25 p-3">
                <div className="text-[11px] text-emerald-300">Positivas (Bueno)</div>
                <div className="mt-1 font-mono text-lg font-bold text-emerald-400 tabular-nums">
                  {execSummary.good}
                </div>
              </div>
              <div className="surface-panel rounded-xl border border-sky-500/25 p-3">
                <div className="text-[11px] text-sky-300">Recuperadas</div>
                <div className="mt-1 font-mono text-lg font-bold text-sky-400 tabular-nums">
                  {execSummary.recovered}
                </div>
              </div>
              <div className="surface-panel rounded-xl border border-rose-500/25 p-3">
                <div className="text-[11px] text-rose-300">Negativas (Malo)</div>
                <div className="mt-1 font-mono text-lg font-bold text-rose-400 tabular-nums">
                  {execSummary.bad}
                </div>
              </div>
              <div className="surface-panel rounded-xl border p-3">
                <div className="text-[11px] text-slate-400">Switches / Reintentos</div>
                <div className="mt-1 font-mono text-lg font-bold text-amber-300 tabular-nums">
                  {execSummary.totalProviderSwitches} / {execSummary.totalRetries}
                </div>
              </div>
              <div className="surface-panel rounded-xl border p-3">
                <div className="text-[11px] text-slate-400">Duración promedio</div>
                <div className="mt-1 font-mono text-lg font-bold text-slate-100 tabular-nums">
                  {execSummary.avgDurationMs} ms
                </div>
              </div>
            </div>

            {/* 5 Execution Views + Live Stream Indicator */}
            <div className="surface-panel flex flex-wrap items-center justify-between gap-2 rounded-xl border p-2.5">
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    { id: 'live', label: 'Actividad en tiempo real', icon: Radio },
                    { id: 'good', label: `Todo lo bueno (${execSummary.good})`, icon: CheckCircle2 },
                    { id: 'bad', label: `Todo lo malo (${execSummary.bad})`, icon: XCircle },
                    { id: 'by_agent', label: 'Historial por agente', icon: Bot },
                    { id: 'by_run', label: 'Vista global por ejecución', icon: Layers },
                  ] as const
                ).map((tab) => {
                  const Icon = tab.icon;
                  const active = execView === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => {
                        setExecView(tab.id);
                        setPage(1);
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium ${
                        active
                          ? tab.id === 'bad'
                            ? 'bg-rose-500/20 text-rose-200'
                            : tab.id === 'good'
                              ? 'bg-emerald-500/20 text-emerald-200'
                              : 'bg-indigo-500/25 text-slate-100'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Icon size={12} />
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2 text-[11px]">
                <span
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono ${
                    streamConnected
                      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                      : 'border-slate-700 bg-slate-900 text-slate-400'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      streamConnected ? 'animate-pulse bg-emerald-400' : 'bg-slate-500'
                    }`}
                  />
                  {streamConnected ? 'SSE en vivo conectado' : 'Reconectando SSE'}
                </span>
              </div>
            </div>

            {/* Filter Bar */}
            <div className="surface-panel flex flex-wrap items-center gap-2 rounded-xl border p-3">
              {(execView === 'live' || execView === 'by_agent' || execView === 'by_run') && (
                <div className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-0.5 text-[11.5px]">
                  {(
                    [
                      { id: 'all', label: 'Todas' },
                      { id: 'active', label: 'Activas' },
                      { id: 'good', label: 'Bueno' },
                      { id: 'bad', label: 'Malo' },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setOutcomeFilter(item.id);
                        setPage(1);
                      }}
                      className={`rounded-md px-2 py-1 font-medium ${
                        outcomeFilter === item.id
                          ? item.id === 'bad'
                            ? 'bg-rose-500/25 text-rose-200'
                            : item.id === 'good'
                              ? 'bg-emerald-500/25 text-emerald-200'
                              : item.id === 'active'
                                ? 'bg-sky-500/25 text-sky-200'
                                : 'bg-indigo-500/25 text-slate-100'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              )}

              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setPage(1);
                }}
                aria-label="Filtrar por estado"
                className="field-input py-1 text-[12px]"
              >
                <option value="">Todos los estados</option>
                <option value="pending">Pendiente</option>
                <option value="queued">En cola</option>
                <option value="analyzing">Analizando</option>
                <option value="running">En ejecución</option>
                <option value="waiting_response">Esperando respuesta</option>
                <option value="recovering">Recuperando</option>
                <option value="retrying">Reintentando</option>
                <option value="completed">Completado</option>
                <option value="success">Éxito directo</option>
                <option value="recovered">Recuperado</option>
                <option value="completed_with_warnings">Completado con advertencias</option>
                <option value="failed">Fallido</option>
                <option value="blocked">Bloqueado</option>
                <option value="cancelled">Cancelado</option>
              </select>

              <select
                value={severityFilter}
                onChange={(e) => {
                  setSeverityFilter(e.target.value);
                  setPage(1);
                }}
                aria-label="Filtrar por severidad"
                className="field-input py-1 text-[12px]"
              >
                <option value="">Todas las severidades</option>
                <option value="info">info</option>
                <option value="warning">warning</option>
                <option value="recoverable_error">recoverable_error</option>
                <option value="critical_error">critical_error</option>
                <option value="blocking_error">blocking_error</option>
              </select>

              <select
                value={sourceFilter}
                onChange={(e) => {
                  setSourceFilter(e.target.value);
                  setPage(1);
                }}
                aria-label="Filtrar por origen"
                className="field-input py-1 text-[12px]"
              >
                <option value="">Todos los orígenes</option>
                <option value="global_chat">Chat Global</option>
                <option value="chat">Chat IA</option>
                <option value="agent">Agente IA</option>
                <option value="workflow">Workflow</option>
                <option value="research">Research Hub</option>
                <option value="repair">Autorreparación</option>
                <option value="live_studio">Live Studio</option>
                <option value="projects">Proyectos</option>
                <option value="tasks">Centro de tareas</option>
                <option value="documents">Documentos</option>
                <option value="engineering">Engineering Core</option>
                <option value="providers">Proveedores</option>
                <option value="system">Sistema</option>
              </select>

              <select
                value={agentFilter}
                onChange={(e) => {
                  setAgentFilter(e.target.value);
                  setPage(1);
                }}
                aria-label="Filtrar por agente"
                className="field-input py-1 text-[12px]"
              >
                <option value="">Todos los agentes</option>
                {execSummary.distinct.agents.map((ag) => (
                  <option key={ag} value={ag}>
                    {ag}
                  </option>
                ))}
              </select>

              <select
                value={providerFilter}
                onChange={(e) => {
                  setProviderFilter(e.target.value);
                  setPage(1);
                }}
                aria-label="Filtrar por proveedor"
                className="field-input py-1 text-[12px]"
              >
                <option value="">Todos los proveedores</option>
                {execSummary.distinct.providers.map((pv) => (
                  <option key={pv} value={pv}>
                    {pv}
                  </option>
                ))}
              </select>

              <select
                value={modelFilter}
                onChange={(e) => {
                  setModelFilter(e.target.value);
                  setPage(1);
                }}
                aria-label="Filtrar por modelo"
                className="field-input py-1 text-[12px]"
              >
                <option value="">Todos los modelos</option>
                {execSummary.distinct.models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>

              {execSummary.distinct.projects && execSummary.distinct.projects.length > 0 && (
                <select
                  value={projectFilter}
                  onChange={(e) => {
                    setProjectFilter(e.target.value);
                    setPage(1);
                  }}
                  aria-label="Filtrar por proyecto"
                  className="field-input max-w-[200px] py-1 text-[12px]"
                >
                  <option value="">Todos los proyectos</option>
                  {execSummary.distinct.projects.map((p) => (
                    <option key={p} value={p}>
                      {p.split('/').slice(-2).join('/') || p}
                    </option>
                  ))}
                </select>
              )}

              <input
                type="date"
                value={dateFromFilter}
                onChange={(e) => {
                  setDateFromFilter(e.target.value);
                  setPage(1);
                }}
                aria-label="Fecha desde"
                className="field-input py-1 text-[12px]"
              />
              <input
                type="date"
                value={dateToFilter}
                onChange={(e) => {
                  setDateToFilter(e.target.value);
                  setPage(1);
                }}
                aria-label="Fecha hasta"
                className="field-input py-1 text-[12px]"
              />

              <div className="relative min-w-[180px] flex-1">
                <Search
                  size={13}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500"
                />
                <input
                  type="text"
                  value={searchFilter}
                  onChange={(e) => {
                    setSearchFilter(e.target.value);
                    setPage(1);
                  }}
                  placeholder="Buscar por agente, modelo, archivo, runId o error..."
                  className="field-input w-full py-1 pl-8 text-[12px]"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopyMarkdown()}
                  disabled={exportingKey !== null}
                  title="Copiar todos los registros filtrados con diagnóstico estructural completo en Markdown redactado"
                  className="btn-base py-1 text-[11.5px] text-rose-200 hover:border-rose-500/40"
                >
                  {exportingKey === 'copy-md' ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Copy size={12} />
                  )}
                  Copiar MD
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadExport('md', false)}
                  disabled={exportingKey !== null}
                  title="Descargar todos los registros filtrados con diagnóstico estructural completo (.md)"
                  className="btn-base py-1 text-[11.5px] text-sky-200 hover:border-sky-500/40"
                >
                  {exportingKey === 'md-filtered' ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <FileText size={12} />
                  )}
                  .md
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadExport('json', false)}
                  disabled={exportingKey !== null}
                  title="Descargar todos los registros filtrados con diagnóstico estructural jerárquico (.json)"
                  className="btn-base py-1 text-[11.5px] text-emerald-200 hover:border-emerald-500/40"
                >
                  {exportingKey === 'json-filtered' ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <FileJson size={12} />
                  )}
                  .json
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadExport('json', true)}
                  disabled={exportingKey !== null}
                  title="Exportar historial completo del usuario con diagnósticos estructurales en JSON sin truncado"
                  className="btn-base py-1 text-[11.5px] text-indigo-200 hover:border-indigo-500/40"
                >
                  {exportingKey === 'json-all' ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Download size={12} />
                  )}
                  Todo (.json)
                </button>
                <button
                  type="button"
                  onClick={() => void loadExecutions()}
                  disabled={execLoading}
                  className="btn-base py-1 text-[12px]"
                >
                  <RefreshCw size={12} className={execLoading ? 'animate-spin' : ''} />
                  Actualizar
                </button>
              </div>
            </div>

            {exportNotice && (
              <div
                className={`rounded-lg border px-3 py-2 text-[12px] ${
                  exportNotice.kind === 'ok'
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                    : 'border-rose-500/35 bg-rose-500/10 text-rose-200'
                }`}
              >
                {exportNotice.text}
              </div>
            )}

            {execError && (
              <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 text-[12.5px] text-rose-200">
                {execError}
              </div>
            )}

            {executions.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-800 p-10 text-center text-[13px] text-slate-500">
                {execLoading
                  ? 'Cargando historial de ejecuciones...'
                  : 'No hay ejecuciones registradas con los filtros seleccionados.'}
              </div>
            ) : execView === 'by_agent' ? (
              <div className="space-y-3">
                {agentGroups.map((grp) => {
                  const open = Boolean(expandedAgentGroups[grp.agentName]);
                  return (
                    <section
                      key={grp.agentName}
                      className="surface-panel rounded-xl border border-slate-800 p-4"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedAgentGroups((p) => ({ ...p, [grp.agentName]: !open }))
                        }
                        className="flex w-full flex-wrap items-center justify-between gap-2 text-left"
                      >
                        <div className="flex flex-wrap items-center gap-2.5">
                          <Bot size={15} className="text-sky-400" />
                          <span className="text-[13.5px] font-semibold text-slate-100">
                            {grp.agentName}
                          </span>
                          <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                            {grp.entries.length} ejecución(es)
                          </span>
                          <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                            {grp.goodCount} buenas ({grp.recoveredCount} recup.)
                          </span>
                          {grp.badCount > 0 && (
                            <span className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 font-mono text-[11px] text-rose-300">
                              {grp.badCount} malas
                            </span>
                          )}
                          {grp.activeCount > 0 && (
                            <span className="rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-[11px] text-sky-300">
                              {grp.activeCount} activas
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-3 font-mono text-[11px] text-slate-400">
                          <span>{grp.providers.slice(0, 3).join(', ')}</span>
                          <span>~{grp.avgMs} ms</span>
                          {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                        </div>
                      </button>
                      {open && (
                        <div className="mt-3 space-y-2.5">
                          {grp.entries.map(renderExecutionCard)}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            ) : execView === 'by_run' ? (
              <div className="space-y-3">
                {runGroups.map((grp) => {
                  const open = Boolean(expandedRunGroups[grp.groupKey]);
                  return (
                    <section
                      key={grp.groupKey}
                      className="surface-panel rounded-xl border border-slate-800 p-4"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedRunGroups((p) => ({ ...p, [grp.groupKey]: !open }))
                        }
                        className="flex w-full flex-wrap items-center justify-between gap-2 text-left"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <Layers size={15} className="text-indigo-400" />
                          <span className="font-mono text-[12.5px] font-semibold text-slate-100">
                            {grp.runId || grp.groupKey}
                          </span>
                          <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10.5px] text-slate-300">
                            {SOURCE_LABELS[grp.source] || grp.source} · {grp.entries.length} registro(s)
                          </span>
                          <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10.5px] text-emerald-300">
                            {grp.goodCount} ok
                          </span>
                          {grp.badCount > 0 && (
                            <span className="rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 font-mono text-[10.5px] text-rose-300">
                              {grp.badCount} error/bloq
                            </span>
                          )}
                          {grp.totalSwitches > 0 && (
                            <span className="rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10.5px] text-indigo-200">
                              {grp.totalSwitches} fallback(s)
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 font-mono text-[11px] text-slate-400">
                          <span>{new Date(grp.timestamp).toLocaleString()}</span>
                          {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                        </div>
                      </button>
                      {open && (
                        <div className="mt-3 space-y-2.5">
                          {grp.entries.map(renderExecutionCard)}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            ) : (
              <div className="space-y-2.5">{executions.map(renderExecutionCard)}</div>
            )}

            {/* Pagination */}
            {execView !== 'by_agent' && execView !== 'by_run' && totalCount > pageSize && (
              <div className="flex items-center justify-between border-t border-slate-800 pt-3 text-[12px] text-slate-400">
                <span className="font-mono">
                  Página {page} de {totalPages} · {totalCount} ejecuciones coincidentes
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="btn-base py-1 text-[11.5px] disabled:opacity-40"
                  >
                    <ChevronLeft size={13} />
                    Anterior
                  </button>
                  <button
                    type="button"
                    disabled={page >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="btn-base py-1 text-[11.5px] disabled:opacity-40"
                  >
                    Siguiente
                    <ChevronRight size={13} />
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : subTab === 'error_vault' ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto max-w-6xl">
            <ErrorIntelligenceVault onAlert={onAlert} />
          </div>
        </div>
      ) : subTab === 'rollback' ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <RollbackTab
            backups={backups}
            onRefresh={onRefreshBackups}
            onRefreshWorkspace={onRefreshWorkspace}
            onConfirm={onConfirm}
            onAlert={onAlert}
          />
        </div>
      ) : subTab === 'chats' ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto max-w-4xl space-y-2.5">
            {conversations.map((conv) => (
              <div
                key={conv.id}
                className="surface-panel flex items-center justify-between gap-4 rounded-xl border p-4"
              >
                <div className="min-w-0">
                  <h3 className="truncate text-[13.5px] font-semibold text-slate-100">
                    {conv.title}
                  </h3>
                  <div className="tabular-nums mt-0.5 text-[12px] text-slate-400">
                    {conv.message_count} mensaje(s) · Actualizada:{' '}
                    {new Date(conv.updated_at).toLocaleString()}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenConversation(conv.id)}
                  className="btn-base btn-primary shrink-0 py-1.5 text-[12px]"
                >
                  Abrir conversación
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {allRuns.length === 0 ? (
            <div className="mx-auto max-w-xl rounded-xl border border-dashed border-slate-800 p-10 text-center text-[13px] text-slate-500">
              Aún no hay ejecuciones guardadas en Chat Global.
            </div>
          ) : (
            <div className="mx-auto max-w-5xl space-y-4">
              {allRuns.map((run) => (
                <article
                  key={run.id}
                  className="surface-panel space-y-3 rounded-xl border p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-slate-400">
                        <span className="font-semibold text-sky-400">
                          {run.sessionTitle}
                        </span>
                        <span>·</span>
                        <span>Modo {run.mode}</span>
                        <span>·</span>
                        <span className="tabular-nums font-mono">
                          {new Date(run.createdAt).toLocaleString()}
                        </span>
                      </div>
                      <h3 className="mt-1 text-[14px] font-semibold text-slate-100">
                        {run.instruction}
                      </h3>
                    </div>

                    <button
                      type="button"
                      onClick={onOpenGlobalChat}
                      className="btn-base py-1 text-[12px]"
                    >
                      Ir a Chat Global
                    </button>
                  </div>

                  {run.finalSynthesis && (
                    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3.5 text-[12.5px]">
                      <MarkdownView content={run.finalSynthesis} />
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
