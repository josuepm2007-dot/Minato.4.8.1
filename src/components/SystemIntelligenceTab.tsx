import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  ClipboardCopy,
  Database,
  Download,
  FileCode2,
  FileJson,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wrench,
} from 'lucide-react';
import type {
  DbDesignResult,
  DbDialect,
  DbTableSpec,
  GeminiDiagnosticPackage,
  IncidentResolutionStatus,
  IntelligenceIncidentRecord,
  IntelligenceSeverity,
  LanguageToolchainStatus,
  MultiLanguageAuditReport,
  StagedRepairPatch,
  TaskCheckpointRecord,
} from '../types';
import { apiFetch, readJsonResponse, requestServerApproval } from '../utils/http';
import type { SavedProviderRecord } from '../utils/providerStorage';

interface SystemIntelligenceTabProps {
  activeProjectPath: string;
  allowPaid: boolean;
  getSavedProvidersForSync: () => SavedProviderRecord[];
  onRefreshWorkspace?: () => Promise<void>;
  onAlert: (title: string, message: string) => Promise<void>;
  onConfirm: (
    title: string,
    message: string,
    variant?: 'info' | 'warning' | 'danger'
  ) => Promise<boolean>;
  onStatusMessage: (msg: string) => void;
}

type SubView = 'logs' | 'reports' | 'diagnostics';

const SEVERITY_STYLE: Record<IntelligenceSeverity, string> = {
  info: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
  warning: 'border-amber-500/35 bg-amber-500/10 text-amber-300',
  error: 'border-rose-500/35 bg-rose-500/10 text-rose-300',
  critical: 'border-red-500/50 bg-red-500/20 text-red-200',
};

const STATUS_STYLE: Record<IncidentResolutionStatus, string> = {
  pending: 'text-amber-300',
  diagnosing: 'text-sky-300',
  repairing: 'text-indigo-300',
  verifying: 'text-cyan-300',
  resolved: 'text-emerald-400',
  escalated: 'text-rose-400',
};

const DEFAULT_DB_TABLES: DbTableSpec[] = [
  {
    name: 'users',
    columns: [
      { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
      { name: 'email', type: 'TEXT', nullable: false, unique: true },
      { name: 'role', type: 'TEXT', nullable: false, defaultValue: "'member'" },
      { name: 'created_at', type: 'TIMESTAMP', nullable: false },
    ],
  },
  {
    name: 'projects',
    columns: [
      { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
      {
        name: 'owner_id',
        type: 'INTEGER',
        nullable: false,
        references: { table: 'users', column: 'id', onDelete: 'CASCADE' },
      },
      { name: 'title', type: 'TEXT', nullable: false },
      { name: 'status', type: 'TEXT', nullable: false, defaultValue: "'active'" },
    ],
  },
];

export function SystemIntelligenceTab({
  activeProjectPath,
  allowPaid,
  getSavedProvidersForSync,
  onRefreshWorkspace,
  onAlert,
  onConfirm,
  onStatusMessage,
}: SystemIntelligenceTabProps) {
  const [subView, setSubView] = useState<SubView>('logs');

  // Logs & Supervisor state
  const [incidents, setIncidents] = useState<IntelligenceIncidentRecord[]>([]);
  const [stats, setStats] = useState<{
    total: number;
    resolved: number;
    pending: number;
    bySeverity: Record<IntelligenceSeverity, number>;
  }>({
    total: 0,
    resolved: 0,
    pending: 0,
    bySeverity: { info: 0, warning: 0, error: 0, critical: 0 },
  });
  const [distinct, setDistinct] = useState<{
    agentNames: string[];
    providerNames: string[];
    modelIds: string[];
    errorTypes: string[];
  }>({ agentNames: [], providerNames: [], modelIds: [], errorTypes: [] });
  const [selectedIncidentId, setSelectedIncidentId] = useState<string>('');
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [repairBusy, setRepairBusy] = useState(false);
  const [stagedPatch, setStagedPatch] = useState<StagedRepairPatch | null>(null);

  // Filters
  const [searchFilter, setSearchFilter] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [providerFilter, setProviderFilter] = useState('');
  const [modelFilter, setModelFilter] = useState('');
  const [errorTypeFilter, setErrorTypeFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');

  // Reports, Exports & Checkpoints
  const [checkpoints, setCheckpoints] = useState<TaskCheckpointRecord[]>([]);
  const [exportPreview, setExportPreview] = useState<{
    format: string;
    filename: string;
    content: string;
  } | null>(null);
  const [geminiPackage, setGeminiPackage] = useState<GeminiDiagnosticPackage | null>(
    null
  );
  const [loadingExport, setLoadingExport] = useState(false);

  // Multi-language & DB Architect state
  const [toolchains, setToolchains] = useState<LanguageToolchainStatus[]>([]);
  const [langAudit, setLangAudit] = useState<MultiLanguageAuditReport | null>(null);
  const [auditingLangs, setAuditingLangs] = useState(false);

  const [dbDialect, setDbDialect] = useState<DbDialect>('postgresql');
  const [dbOrm, setDbOrm] = useState<'drizzle' | 'prisma' | 'none'>('drizzle');
  const [dbIsProd, setDbIsProd] = useState(false);
  const [dbTablesJson, setDbTablesJson] = useState(() =>
    JSON.stringify(DEFAULT_DB_TABLES, null, 2)
  );
  const [dbResult, setDbResult] = useState<DbDesignResult | null>(null);
  const [dbBusy, setDbBusy] = useState(false);

  const fetchLogs = useCallback(async () => {
    setLoadingLogs(true);
    try {
      const params = new URLSearchParams();
      if (searchFilter.trim()) params.set('search', searchFilter.trim());
      if (agentFilter) params.set('agentName', agentFilter);
      if (providerFilter) params.set('providerName', providerFilter);
      if (modelFilter) params.set('modelId', modelFilter);
      if (errorTypeFilter) params.set('errorType', errorTypeFilter);
      if (severityFilter) params.set('severity', severityFilter);
      if (statusFilter) params.set('finalStatus', statusFilter);

      const res = await apiFetch(`/api/intelligence/logs?${params.toString()}`);
      const data = await readJsonResponse<{
        incidents: IntelligenceIncidentRecord[];
        stats: typeof stats;
        distinct: typeof distinct;
      }>(res, 'No se pudieron cargar los registros del sistema.');
      setIncidents(data.incidents || []);
      if (data.stats) setStats(data.stats);
      if (data.distinct) setDistinct(data.distinct);
      if (data.incidents?.length && !selectedIncidentId) {
        setSelectedIncidentId(data.incidents[0].id);
      }
    } catch {
      // non-blocking background refresh
    } finally {
      setLoadingLogs(false);
    }
  }, [
    searchFilter,
    agentFilter,
    providerFilter,
    modelFilter,
    errorTypeFilter,
    severityFilter,
    statusFilter,
    selectedIncidentId,
  ]);

  const fetchCheckpoints = useCallback(async () => {
    try {
      const res = await apiFetch('/api/intelligence/checkpoints');
      const data = await readJsonResponse<{ checkpoints: TaskCheckpointRecord[] }>(
        res,
        'No se pudieron cargar checkpoints.'
      );
      setCheckpoints(data.checkpoints || []);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    fetchLogs();
    fetchCheckpoints();
  }, [fetchLogs, fetchCheckpoints]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      fetchLogs();
      fetchCheckpoints();
    }, 5000);
    return () => clearInterval(timer);
  }, [autoRefresh, fetchLogs, fetchCheckpoints]);

  const selectedIncident = useMemo(
    () => incidents.find((i) => i.id === selectedIncidentId) || incidents[0] || null,
    [incidents, selectedIncidentId]
  );

  const handleStageRepairPreview = async () => {
    if (repairBusy) return;
    if (!activeProjectPath) {
      await onAlert(
        'Proyecto requerido',
        'Selecciona un proyecto activo para previsualizar el parche de autorreparación.'
      );
      return;
    }
    setRepairBusy(true);
    onStatusMessage('Calculando staging de parche y hashes SHA-256...');
    try {
      const res = await apiFetch('/api/intelligence/repair/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          incidentId: selectedIncident?.id || undefined,
          projectPath: activeProjectPath,
          allowPaid,
          providerConfigs: getSavedProvidersForSync(),
        }),
      });
      const data = await readJsonResponse<{ staged: StagedRepairPatch }>(
        res,
        'No se pudo preparar la vista previa del parche.'
      );
      setStagedPatch(data.staged);
      onStatusMessage(
        `Parche preparado (${data.staged.files.length} archivo(s) · ${data.staged.patchHash.slice(0, 10)})`
      );
    } catch (err: unknown) {
      await onAlert(
        'Staging de Parche',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setRepairBusy(false);
    }
  };

  const handleRunRepair = async (applyChanges: boolean) => {
    if (repairBusy) return;
    if (applyChanges) {
      if (!activeProjectPath) {
        await onAlert(
          'Proyecto requerido',
          'Selecciona o crea un proyecto en Workspace / Live Studio antes de aplicar parches autónomos en disco.'
        );
        return;
      }
      const ok = await onConfirm(
        'Ejecutar Autorreparación con Verificación y Rollback',
        stagedPatch
          ? `MINATO aplicará el parche previsualizado (hash ${stagedPatch.patchHash.slice(0, 10)}) con respaldo y verificación automática (rollback inmediato si detecta regresiones). ¿Continuar?`
          : 'MINATO consultará los modelos disponibles, buscará consenso técnico, aplicará los cambios con respaldo y ejecutará verificación automática (revirtiendo inmediatamente si detecta regresiones). ¿Continuar?',
        'warning'
      );
      if (!ok) return;
    }

    setRepairBusy(true);
    onStatusMessage(
      applyChanges
        ? 'Motor de Autorreparación aplicando consenso y verificando...'
        : 'Supervisor consultando múltiples modelos en modo diagnóstico...'
    );
    try {
      let approvalToken: string | undefined;
      if (applyChanges) {
        approvalToken = await requestServerApproval('intelligence_repair', {
          incidentId: selectedIncident?.id || '',
          projectPath: activeProjectPath || '',
          approvedWrite: true,
          approvedExec: true,
        });
      }

      const res = await apiFetch('/api/intelligence/repair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          incidentId: selectedIncident?.id || undefined,
          projectPath: activeProjectPath || undefined,
          allowPaid,
          approvedWrite: applyChanges,
          approvedExec: applyChanges,
          approvalToken,
          expectedPatchHash:
            applyChanges &&
            stagedPatch &&
            (!stagedPatch.incidentId || stagedPatch.incidentId === selectedIncident?.id)
              ? stagedPatch.patchHash
              : undefined,
          providerConfigs: getSavedProvidersForSync(),
        }),
      });
      const data = await readJsonResponse<{
        incident: IntelligenceIncidentRecord;
        rolledBack: boolean;
        appliedFiles: string[];
      }>(res, 'Error ejecutando el motor de autorreparación.');
      if (applyChanges) setStagedPatch(null);

      await fetchLogs();
      if (data.incident?.id) setSelectedIncidentId(data.incident.id);
      if (applyChanges && onRefreshWorkspace) {
        await onRefreshWorkspace();
      }

      if (data.rolledBack) {
        await onAlert(
          'Rollback Automático Ejecutado',
          'Los cambios propuestos introdujeron regresiones en las pruebas o diagnóstico estático. MINATO restauró los archivos originales automáticamente y escaló el incidente.'
        );
      } else {
        onStatusMessage(
          data.appliedFiles?.length
            ? `Autorreparación verificada (${data.appliedFiles.length} archivo(s))`
            : 'Diagnóstico multi-modelo completado'
        );
      }
    } catch (err: unknown) {
      await onAlert(
        'Motor de Autorreparación',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setRepairBusy(false);
    }
  };

  const handleExportReport = async (
    format: 'json' | 'jsonl' | 'markdown' | 'html',
    downloadNow: boolean,
    onlySelected = false
  ) => {
    setLoadingExport(true);
    try {
      const params = new URLSearchParams({ format });
      if (onlySelected && selectedIncident) {
        params.set('incidentId', selectedIncident.id);
      }
      if (agentFilter) params.set('agentName', agentFilter);
      if (providerFilter) params.set('providerName', providerFilter);
      if (modelFilter) params.set('modelId', modelFilter);
      if (errorTypeFilter) params.set('errorType', errorTypeFilter);
      if (severityFilter) params.set('severity', severityFilter);
      if (statusFilter) params.set('finalStatus', statusFilter);
      if (searchFilter.trim()) params.set('search', searchFilter.trim());

      const res = await apiFetch(`/api/intelligence/export?${params.toString()}`);
      const data = await readJsonResponse<{
        filename: string;
        mimeType: string;
        content: string;
      }>(res, 'No se pudo generar el informe.');

      setExportPreview({
        format,
        filename: data.filename,
        content: data.content,
      });

      if (downloadNow) {
        const blob = new Blob([data.content], { type: data.mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = data.filename;
        a.click();
        URL.revokeObjectURL(url);
        onStatusMessage(`Informe exportado: ${data.filename}`);
      }
    } catch (err: unknown) {
      await onAlert('Exportar informe', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingExport(false);
    }
  };

  const handleBuildGeminiPackage = async (downloadNow = false) => {
    setLoadingExport(true);
    try {
      const params = new URLSearchParams();
      if (selectedIncident) params.set('incidentId', selectedIncident.id);
      const res = await apiFetch(`/api/intelligence/gemini-package?${params.toString()}`);
      const data = await readJsonResponse<{ package: GeminiDiagnosticPackage }>(
        res,
        'No se pudo construir el paquete para Gemini AI Studio.'
      );
      setGeminiPackage(data.package);
      const serialized = JSON.stringify(data.package, null, 2);
      if (downloadNow) {
        const blob = new Blob([serialized], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `minato-gemini-diagnostic-package.json`;
        a.click();
        URL.revokeObjectURL(url);
        onStatusMessage('Paquete diagnóstico sanitizado descargado');
      }
    } catch (err: unknown) {
      await onAlert(
        'Paquete Gemini AI Studio',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setLoadingExport(false);
    }
  };

  const handleRunLanguageAudit = async () => {
    setAuditingLangs(true);
    try {
      const res = await apiFetch('/api/intelligence/languages/audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectPath: activeProjectPath || undefined }),
      });
      const data = await readJsonResponse<{
        toolchains: LanguageToolchainStatus[];
        audit: MultiLanguageAuditReport | null;
      }>(res, 'Error en auditoría multilenguaje.');
      setToolchains(data.toolchains || []);
      setLangAudit(data.audit);
      onStatusMessage(
        data.audit
          ? `Auditoría multilenguaje: ${data.audit.checkedFiles} archivo(s), ${data.audit.totalErrors} error(es)`
          : 'Estados de compiladores del sistema actualizados'
      );
    } catch (err: unknown) {
      await onAlert(
        'Diagnóstico Multilenguaje',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setAuditingLangs(false);
    }
  };

  useEffect(() => {
    if (subView === 'diagnostics' && toolchains.length === 0) {
      handleRunLanguageAudit().catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subView]);

  const handleDesignDatabase = async (applyToWorkspace: boolean) => {
    setDbBusy(true);
    try {
      const parsedTables = JSON.parse(dbTablesJson) as DbTableSpec[];
      const targetRel =
        dbDialect === 'mongodb'
          ? 'schema/schema.mongodb.js'
          : `schema/migration.${dbDialect}.sql`;

      if (applyToWorkspace && dbIsProd) {
        const ok = await onConfirm(
          'Entorno de Producción Marcado',
          'Marcaste este diseño como destino de producción. Verifica tener un respaldo completo y confirma para guardar la migración en el workspace.',
          'danger'
        );
        if (!ok) {
          setDbBusy(false);
          return;
        }
      }

      let approvalToken: string | undefined;
      if (applyToWorkspace) {
        approvalToken = await requestServerApproval('db_migration_apply', {
          dialect: dbDialect,
          targetRelativePath: targetRel,
        });
      }

      const res = await apiFetch('/api/intelligence/db/design', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dialect: dbDialect,
          orm: dbOrm,
          isProductionTarget: dbIsProd,
          applyToWorkspace,
          targetRelativePath: targetRel,
          approvalToken,
          tables: parsedTables,
        }),
      });
      const data = await readJsonResponse<{
        result: DbDesignResult;
        savedFile: string | null;
      }>(res, 'Error diseñando esquema de base de datos.');
      setDbResult(data.result);
      if (data.savedFile && onRefreshWorkspace) {
        await onRefreshWorkspace();
        onStatusMessage(`Esquema/migración guardado en ${data.savedFile}`);
      } else {
        onStatusMessage(`Esquema analizado para ${dbDialect}`);
      }
    } catch (err: unknown) {
      await onAlert(
        'Arquitecto de Bases de Datos',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setDbBusy(false);
    }
  };

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      {/* Header */}
      <div className="surface-panel flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3">
        <div className="flex items-center gap-2.5">
          <ShieldAlert size={18} className="text-sky-400" />
          <div>
            <h2 className="text-[14.5px] font-semibold text-slate-100">
              MINATO SYSTEM INTELLIGENCE
            </h2>
            <p className="text-[11.5px] text-slate-400">
              Supervisor Autónomo · Centro de Registros · Autorreparación · Diagnóstico Multilenguaje & DB
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <button
            type="button"
            onClick={() => setSubView('logs')}
            className={`btn-base py-1.5 ${
              subView === 'logs' ? 'btn-primary' : 'text-slate-300'
            }`}
          >
            <Activity size={13} />
            Registro de actividad
          </button>
          <button
            type="button"
            onClick={() => setSubView('reports')}
            className={`btn-base py-1.5 ${
              subView === 'reports' ? 'btn-primary' : 'text-slate-300'
            }`}
          >
            <FileJson size={13} />
            Informes y Paquete Gemini
          </button>
          <button
            type="button"
            onClick={() => setSubView('diagnostics')}
            className={`btn-base py-1.5 ${
              subView === 'diagnostics' ? 'btn-primary' : 'text-slate-300'
            }`}
          >
            <Database size={13} />
            Multilenguaje y Arquitecto DB
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto max-w-[1550px] space-y-4">
          {subView === 'logs' && (
            <>
              {/* KPI Strip */}
              <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="surface-panel rounded-xl border p-3">
                  <div className="text-[11px] text-slate-400">Eventos registrados</div>
                  <div className="mt-1 font-mono text-[20px] font-semibold tabular-nums text-slate-100">
                    {stats.total}
                  </div>
                </div>
                <div className="surface-panel rounded-xl border p-3">
                  <div className="text-[11px] text-slate-400">Incidentes resueltos</div>
                  <div className="mt-1 font-mono text-[20px] font-semibold tabular-nums text-emerald-400">
                    {stats.resolved}
                  </div>
                </div>
                <div className="surface-panel rounded-xl border p-3">
                  <div className="text-[11px] text-slate-400">Pendientes / Escalados</div>
                  <div className="mt-1 font-mono text-[20px] font-semibold tabular-nums text-amber-300">
                    {stats.pending}
                  </div>
                </div>
                <div className="surface-panel rounded-xl border p-3">
                  <div className="text-[11px] text-slate-400">Errores críticos</div>
                  <div className="mt-1 font-mono text-[20px] font-semibold tabular-nums text-rose-400">
                    {stats.bySeverity.critical + stats.bySeverity.error}
                  </div>
                </div>
              </section>

              {/* Filters */}
              <section className="glass-card rounded-2xl p-3.5 sm:p-4">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="relative min-w-0 sm:col-span-2">
                    <Search
                      size={14}
                      className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#64759B]"
                    />
                    <input
                      type="text"
                      value={searchFilter}
                      onChange={(e) => setSearchFilter(e.target.value)}
                      placeholder="Buscar por ID, error, archivo o causa..."
                      className="field-input w-full py-2 pl-9 text-[12px]"
                    />
                  </div>
                  <select
                    value={agentFilter}
                    onChange={(e) => setAgentFilter(e.target.value)}
                    className="field-input w-full py-2 text-[12px]"
                  >
                    <option value="">Todos los agentes</option>
                    {distinct.agentNames.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                  <select
                    value={providerFilter}
                    onChange={(e) => setProviderFilter(e.target.value)}
                    className="field-input w-full py-2 text-[12px]"
                  >
                    <option value="">Todos los proveedores</option>
                    {distinct.providerNames.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                  <select
                    value={modelFilter}
                    onChange={(e) => setModelFilter(e.target.value)}
                    className="field-input w-full py-2 text-[12px]"
                  >
                    <option value="">Todos los modelos</option>
                    {distinct.modelIds.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                  <select
                    value={errorTypeFilter}
                    onChange={(e) => setErrorTypeFilter(e.target.value)}
                    className="field-input w-full py-2 text-[12px]"
                  >
                    <option value="">Tipo de error</option>
                    {distinct.errorTypes.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                  <select
                    value={severityFilter}
                    onChange={(e) => setSeverityFilter(e.target.value)}
                    className="field-input w-full py-2 text-[12px]"
                  >
                    <option value="">Severidad</option>
                    <option value="critical">Crítico</option>
                    <option value="error">Error</option>
                    <option value="warning">Advertencia</option>
                    <option value="info">Info</option>
                  </select>
                  <select
                    value={statusFilter}
                    onChange={(e) => setStatusFilter(e.target.value)}
                    className="field-input w-full py-2 text-[12px]"
                  >
                    <option value="">Estado final</option>
                    <option value="pending">Pendiente</option>
                    <option value="diagnosing">Diagnosticando</option>
                    <option value="repairing">Reparando</option>
                    <option value="resolved">Resuelto</option>
                    <option value="escalated">Escalado</option>
                  </select>
                </div>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                  <label className="flex cursor-pointer items-center gap-2 text-[#CBD5E1]">
                    <input
                      type="checkbox"
                      checked={autoRefresh}
                      onChange={(e) => setAutoRefresh(e.target.checked)}
                      className="accent-[#00BFFF]"
                    />
                    Monitor en tiempo real (cada 5s)
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setSearchFilter('');
                        setAgentFilter('');
                        setProviderFilter('');
                        setModelFilter('');
                        setErrorTypeFilter('');
                        setSeverityFilter('');
                        setStatusFilter('');
                      }}
                      className="btn-base py-1.5 text-[11.5px]"
                    >
                      Limpiar filtros
                    </button>
                    <button
                      type="button"
                      disabled={loadingLogs}
                      onClick={() => fetchLogs()}
                      className="btn-base py-1.5 text-[11.5px] text-[#7DD3FC]"
                    >
                      <RefreshCw size={12} className={loadingLogs ? 'animate-spin' : ''} />
                      Actualizar
                    </button>
                  </div>
                </div>
              </section>

              {/* Master-Detail Incidents — minmax(0, ...) prevents grid blowout */}
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,0.92fr)_minmax(0,1.28fr)]">
                <section className="glass-card flex max-h-[620px] min-w-0 flex-col overflow-hidden rounded-2xl">
                  <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3 text-[12.5px] font-semibold text-[#F1F5FF]">
                    <span>Incidentes ({incidents.length})</span>
                    <span className="font-mono text-[10.5px] font-normal text-[#64759B]">
                      Click para inspeccionar
                    </span>
                  </div>
                  <div className="min-w-0 flex-1 divide-y divide-[var(--border-hairline)] overflow-y-auto">
                    {incidents.length === 0 ? (
                      <div className="p-6 text-center text-[12.5px] text-[#64759B]">
                        Sin incidentes registrados bajo los filtros actuales.
                      </div>
                    ) : (
                      incidents.map((inc) => (
                        <button
                          key={inc.id}
                          type="button"
                          onClick={() => setSelectedIncidentId(inc.id)}
                          className={`block w-full min-w-0 space-y-1.5 px-4 py-3 text-left transition-colors ${
                            selectedIncident?.id === inc.id
                              ? 'bg-gradient-to-r from-[#8B5CF6]/20 to-[#00BFFF]/8 ring-1 ring-inset ring-[#A78BFA]/30'
                              : 'hover:bg-[rgba(139,92,246,0.08)]'
                          }`}
                        >
                          <div className="flex min-w-0 items-center justify-between gap-2">
                            <span className="min-w-0 truncate font-mono text-[11.5px] font-semibold text-[#F1F5FF]">
                              {inc.agentName} · {inc.errorType}
                            </span>
                            <span
                              className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                                SEVERITY_STYLE[inc.severity]
                              }`}
                            >
                              {inc.severity}
                            </span>
                          </div>
                          <div className="truncate text-[11.5px] text-[#98A8CA]">
                            {inc.originalTechnicalMessage}
                          </div>
                          <div className="flex min-w-0 items-center justify-between gap-2 font-mono text-[10.5px] text-[#64759B]">
                            <span className="min-w-0 truncate">
                              {inc.providerName}/{inc.modelId}
                            </span>
                            <span className={`shrink-0 font-semibold ${STATUS_STYLE[inc.finalStatus]}`}>
                              {inc.finalStatus}
                            </span>
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                </section>

                <section className="glass-card max-h-[620px] min-w-0 overflow-y-auto overflow-x-hidden rounded-2xl p-4 sm:p-5">
                  {!selectedIncident ? (
                    <div className="py-12 text-center text-[13px] text-[#64759B]">
                      Selecciona un incidente para ver los 17 campos de diagnóstico y ejecutar autorreparación.
                    </div>
                  ) : (
                    <div className="min-w-0 space-y-3.5 text-[12px]">
                      <div className="flex min-w-0 flex-col gap-3 border-b border-[var(--border-hairline)] pb-3.5">
                        <div className="min-w-0">
                          <div className="break-all font-mono text-[13.5px] font-semibold text-[#F1F5FF]">
                            {selectedIncident.id}
                          </div>
                          <div className="mt-1 text-[11.5px] text-[#98A8CA]">
                            {new Date(selectedIncident.timestamp).toLocaleString()} · Origen:{' '}
                            <strong className="text-[#00BFFF]">
                              {selectedIncident.origin}
                            </strong>{' '}
                            · Duración: {selectedIncident.durationMs}ms
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={repairBusy}
                            onClick={() => handleRunRepair(false)}
                            className="btn-base py-1.5 text-[11.5px] text-[#7DD3FC]"
                          >
                            {repairBusy ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <ShieldCheck size={12} />
                            )}
                            Diagnosticar
                          </button>
                          <button
                            type="button"
                            disabled={repairBusy}
                            onClick={handleStageRepairPreview}
                            className="btn-base py-1.5 text-[11.5px] text-[#DDD6FE]"
                          >
                            <FileCode2 size={12} />
                            Vista previa parche
                          </button>
                          <button
                            type="button"
                            disabled={repairBusy}
                            onClick={() => handleRunRepair(true)}
                            className="btn-base btn-primary py-1.5 text-[11.5px]"
                          >
                            <Wrench size={12} />
                            {stagedPatch
                              ? 'Aplicar parche verificado'
                              : 'Autorreparar + Verificar'}
                          </button>
                        </div>
                      </div>

                      {stagedPatch && (
                        <div className="rounded-xl border border-[#8B5CF6]/35 bg-[#8B5CF6]/10 p-3 text-[11.5px]">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="break-all font-mono font-semibold text-[#DDD6FE]">
                              Staging SHA-256: {stagedPatch.patchHash.slice(0, 14)} ·{' '}
                              {stagedPatch.consensusStatus}
                            </span>
                            <button
                              type="button"
                              onClick={() => setStagedPatch(null)}
                              className="text-[11px] text-[#98A8CA] hover:text-[#F1F5FF]"
                            >
                              Descartar preview
                            </button>
                          </div>
                          <div className="mt-1 text-[#CBD5E1]">{stagedPatch.summary}</div>
                          {stagedPatch.files.map((pf) => (
                            <details
                              key={pf.path}
                              className="mt-1.5 rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.82)] px-2.5 py-1.5"
                            >
                              <summary className="cursor-pointer break-all font-mono text-[10.5px] text-[#7DD3FC]">
                                [{pf.action}] {pf.path} (nuevo: {pf.newHash.slice(0, 10)})
                              </summary>
                              <pre className="mt-1 max-h-40 overflow-auto font-mono text-[10px] text-[#CBD5E1]">
                                {pf.diff}
                              </pre>
                            </details>
                          ))}
                        </div>
                      )}

                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div className="min-w-0 rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
                          <div className="text-[10.5px] text-[#64759B]">Agente / Operación</div>
                          <div className="mt-0.5 break-words font-mono text-[11.5px] text-[#F1F5FF]">
                            {selectedIncident.agentName} · {selectedIncident.operation}
                          </div>
                        </div>
                        <div className="min-w-0 rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
                          <div className="text-[10.5px] text-[#64759B]">Proveedor / Modelo</div>
                          <div className="mt-0.5 break-words font-mono text-[11.5px] text-[#F1F5FF]">
                            {selectedIncident.providerName} / {selectedIncident.modelId}
                          </div>
                        </div>
                        <div className="min-w-0 rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
                          <div className="text-[10.5px] text-[#64759B]">Archivo o Componente</div>
                          <div className="mt-0.5 break-all font-mono text-[11.5px] text-[#F1F5FF]">
                            {selectedIncident.componentOrFile}
                          </div>
                        </div>
                        <div className="min-w-0 rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
                          <div className="text-[10.5px] text-[#64759B]">Estado Final / Reintentos</div>
                          <div className={`mt-0.5 font-mono text-[11.5px] font-semibold ${STATUS_STYLE[selectedIncident.finalStatus]}`}>
                            {selectedIncident.finalStatus} ({selectedIncident.retryCount}/
                            {selectedIncident.maxRetries})
                            {selectedIncident.repairOutcome
                              ? ` · ${selectedIncident.repairOutcome}`
                              : ''}
                          </div>
                        </div>
                      </div>

                      {selectedIncident.consensus && (
                        <div className="rounded border border-sky-500/30 bg-sky-500/5 p-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                            <span className="font-mono font-semibold text-sky-200">
                              Consenso: {selectedIncident.consensus.status}
                            </span>
                            <span className="font-mono text-slate-300">
                              Acuerdo {(selectedIncident.consensus.agreementScore * 100).toFixed(0)}% ·
                              Evidencia {(selectedIncident.consensus.evidenceScore * 100).toFixed(0)}% ·
                              Riesgo {(selectedIncident.consensus.riskScore * 100).toFixed(0)}%
                            </span>
                          </div>
                          {selectedIncident.consensus.reason && (
                            <div className="mt-1 text-[11px] text-amber-300">
                              Motivo: {selectedIncident.consensus.reason}
                            </div>
                          )}
                        </div>
                      )}

                      <div className="rounded border border-rose-500/25 bg-rose-500/5 p-2.5">
                        <div className="mb-1 text-[10.5px] font-semibold text-rose-300">
                          Mensaje técnico original (secretos redactados)
                        </div>
                        <pre className="whitespace-pre-wrap break-words font-mono text-[11px] text-slate-200">
                          {selectedIncident.originalTechnicalMessage}
                        </pre>
                      </div>

                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5">
                          <div className="mb-1 text-[10.5px] font-semibold text-amber-300">
                            Causa probable
                          </div>
                          <p className="text-slate-300">{selectedIncident.probableCause}</p>
                        </div>
                        <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5">
                          <div className="mb-1 text-[10.5px] font-semibold text-sky-300">
                            Solución propuesta
                          </div>
                          <p className="text-slate-300">{selectedIncident.proposedSolution}</p>
                        </div>
                      </div>

                      {selectedIncident.diagnosis && (
                        <div className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5">
                          <div className="mb-1 text-[10.5px] font-semibold text-slate-300">
                            Diagnóstico técnico
                          </div>
                          <p className="whitespace-pre-wrap text-slate-300">
                            {selectedIncident.diagnosis}
                          </p>
                        </div>
                      )}

                      {selectedIncident.consultedModels.length > 0 && (
                        <div className="rounded border border-indigo-500/25 bg-indigo-500/5 p-2.5">
                          <div className="mb-1.5 text-[10.5px] font-semibold text-indigo-200">
                            Modelos consultados ({selectedIncident.consultedModels.length})
                          </div>
                          <div className="space-y-1.5">
                            {selectedIncident.consultedModels.map((cm, idx) => (
                              <div
                                key={idx}
                                className="rounded border border-slate-800 bg-[var(--bg-surface)] p-2 text-[11px]"
                              >
                                <div className="flex items-center justify-between font-mono">
                                  <span className="text-sky-300">
                                    {cm.providerName}/{cm.modelId} ({cm.role})
                                  </span>
                                  <span className={cm.ok ? 'text-emerald-400' : 'text-rose-400'}>
                                    {cm.ok ? `riesgo ${cm.riskScore}/10` : 'falló'}
                                  </span>
                                </div>
                                <div className="mt-1 text-slate-300">
                                  {cm.summary || cm.error}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {selectedIncident.executedChanges.length > 0 && (
                        <div className="rounded border border-emerald-500/25 bg-emerald-500/5 p-2.5">
                          <div className="mb-1 text-[10.5px] font-semibold text-emerald-300">
                            Cambios ejecutados
                          </div>
                          <ul className="space-y-1 font-mono text-[11px]">
                            {selectedIncident.executedChanges.map((ch, idx) => (
                              <li key={idx} className="text-slate-200">
                                [{ch.action.toUpperCase()}] {ch.path} — {ch.summary}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {selectedIncident.testResults && (
                        <div className="rounded border border-cyan-500/25 bg-cyan-500/5 p-2.5">
                          <div className="mb-1 text-[10.5px] font-semibold text-cyan-300">
                            Resultado de verificación y pruebas
                          </div>
                          <div className="text-slate-200">
                            {selectedIncident.testResults.details}{' '}
                            {selectedIncident.testResults.rolledBack &&
                              '(Rollback automático ejecutado)'}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              </div>
            </>
          )}

          {subView === 'reports' && (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {/* Export & Gemini Package */}
              <section className="surface-panel space-y-3 rounded-xl border p-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-[13.5px] font-semibold text-slate-100">
                    Exportar informes sanitizados
                  </h3>
                  <span className="text-[11px] text-emerald-400">
                    Sin API keys ni tokens
                  </span>
                </div>
                <p className="text-[12px] text-slate-400">
                  Exporta los incidentes filtrados o el incidente seleccionado (
                  {selectedIncident ? selectedIncident.id : 'ninguno'}) en cualquier formato estructurado.
                </p>
                <div className="flex flex-wrap gap-2">
                  {(['json', 'jsonl', 'markdown', 'html'] as const).map((fmt) => (
                    <button
                      key={fmt}
                      type="button"
                      disabled={loadingExport}
                      onClick={() => handleExportReport(fmt, true, false)}
                      className="btn-base py-1.5 text-[12px]"
                    >
                      <Download size={12} />
                      {fmt.toUpperCase()}
                    </button>
                  ))}
                  {selectedIncident && (
                    <button
                      type="button"
                      disabled={loadingExport}
                      onClick={() => handleExportReport('markdown', true, true)}
                      className="btn-base py-1.5 text-[12px] text-sky-300"
                    >
                      <Download size={12} />
                      Solo incidente {selectedIncident.id.slice(0, 12)} (MD)
                    </button>
                  )}
                </div>

                <div className="border-t border-[var(--border-hairline)] pt-3">
                  <div className="mb-1.5 text-[13px] font-semibold text-indigo-200">
                    Paquete diagnóstico para Gemini AI Studio
                  </div>
                  <p className="mb-2 text-[11.5px] text-slate-400">
                    Incluye entorno, proveedores activos (sin claves), registros de errores, causa probable, archivos involucrados, checkpoints y estado real de compiladores.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={loadingExport}
                      onClick={() => handleBuildGeminiPackage(false)}
                      className="btn-base btn-primary py-1.5 text-[12px]"
                    >
                      Generar vista previa
                    </button>
                    <button
                      type="button"
                      disabled={loadingExport}
                      onClick={() => handleBuildGeminiPackage(true)}
                      className="btn-base py-1.5 text-[12px] text-emerald-300"
                    >
                      <Download size={12} />
                      Descargar JSON para Gemini AI Studio
                    </button>
                    {geminiPackage && (
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(
                            JSON.stringify(geminiPackage, null, 2)
                          );
                          onStatusMessage('Paquete Gemini AI Studio copiado');
                        }}
                        className="btn-base py-1.5 text-[12px]"
                      >
                        <ClipboardCopy size={12} />
                        Copiar JSON
                      </button>
                    )}
                  </div>
                </div>

                {geminiPackage && (
                  <pre className="max-h-72 overflow-auto rounded-lg border border-[var(--border-hairline)] bg-[#070a11] p-3 font-mono text-[11px] text-slate-300">
                    {JSON.stringify(geminiPackage, null, 2)}
                  </pre>
                )}

                {exportPreview && !geminiPackage && (
                  <pre className="max-h-72 overflow-auto rounded-lg border border-[var(--border-hairline)] bg-[#070a11] p-3 font-mono text-[11px] text-slate-300">
                    {exportPreview.content}
                  </pre>
                )}
              </section>

              {/* Checkpoints */}
              <section className="surface-panel space-y-3 rounded-xl border p-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-[13.5px] font-semibold text-slate-100">
                    Checkpoints de continuidad de tareas ({checkpoints.length})
                  </h3>
                  <button
                    type="button"
                    onClick={() => fetchCheckpoints()}
                    className="btn-base py-1 text-[11.5px]"
                  >
                    <RefreshCw size={12} />
                    Actualizar
                  </button>
                </div>
                <div className="max-h-[480px] space-y-2 overflow-y-auto">
                  {checkpoints.length === 0 ? (
                    <div className="py-8 text-center text-[12.5px] text-slate-500">
                      No hay checkpoints persistidos todavía.
                    </div>
                  ) : (
                    checkpoints.map((cp) => (
                      <div
                        key={cp.id}
                        className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11.5px] font-semibold text-sky-300">
                            {cp.id} · Ronda {cp.currentRound}/{cp.maxRounds}
                          </span>
                          <span
                            className={`font-mono text-[11px] ${
                              cp.status === 'completed'
                                ? 'text-emerald-400'
                                : cp.status === 'user_cancelled'
                                  ? 'text-amber-300'
                                  : cp.status === 'failed'
                                    ? 'text-rose-400'
                                    : 'text-sky-300'
                            }`}
                          >
                            {cp.status}
                          </span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-slate-300">{cp.instruction}</p>
                        <div className="mt-1.5 flex flex-wrap items-center justify-between font-mono text-[10.5px] text-slate-500">
                          <span>
                            Completados: {cp.completedAgentIds.length} · Fallidos:{' '}
                            {cp.failedAgentIds.length}
                          </span>
                          <span>
                            Intentos reparación: {cp.repairAttemptCount}/{cp.maxRepairAttempts}
                            {cp.cancelledByUser ? ' · Bloqueo manual usuario' : ''}
                          </span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </section>
            </div>
          )}

          {subView === 'diagnostics' && (
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              {/* Multi-language Diagnostics */}
              <section className="surface-panel space-y-3 rounded-xl border p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="flex items-center gap-2 text-[13.5px] font-semibold text-slate-100">
                      <Terminal size={15} className="text-sky-400" />
                      Diagnóstico Multilenguaje Universal (22 lenguajes)
                    </h3>
                    <p className="text-[11.5px] text-slate-400">
                      Detecta compiladores reales disponibles; nunca simula compilaciones inexistentes.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={auditingLangs}
                    onClick={handleRunLanguageAudit}
                    className="btn-base btn-primary py-1.5 text-[12px]"
                  >
                    {auditingLangs ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <FileCode2 size={12} />
                    )}
                    Auditar proyecto activo
                  </button>
                </div>

                <div className="grid max-h-64 grid-cols-2 gap-1.5 overflow-y-auto sm:grid-cols-3">
                  {toolchains.map((tc) => (
                    <div
                      key={tc.language}
                      title={tc.note}
                      className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-semibold text-slate-200">{tc.language}</span>
                        {tc.installed ? (
                          <CheckCircle2 size={12} className="text-emerald-400" />
                        ) : (
                          <span className="text-[10px] text-amber-300">estático</span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[10px] text-slate-400">
                        {tc.toolName} {tc.version ? `· ${tc.version}` : ''}
                      </div>
                    </div>
                  ))}
                </div>

                {langAudit && (
                  <div className="space-y-2 border-t border-[var(--border-hairline)] pt-3 text-[12px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-200">
                        Archivos analizados: {langAudit.checkedFiles} (
                        {langAudit.languagesDetected.join(', ') || 'ninguno'})
                      </span>
                      <span
                        className={`font-mono ${
                          langAudit.ok ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {langAudit.totalErrors} errores · {langAudit.totalWarnings} avisos
                      </span>
                    </div>
                    <div className="max-h-56 space-y-1.5 overflow-y-auto">
                      {langAudit.fileReports
                        .filter((f) => f.issues.length > 0)
                        .map((fr) => (
                          <div
                            key={fr.file}
                            className="rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2 text-[11px]"
                          >
                            <div className="font-mono font-semibold text-sky-300">
                              {fr.file} ({fr.language} · {fr.toolUsed})
                            </div>
                            {fr.issues.map((iss, idx) => (
                              <div
                                key={idx}
                                className={
                                  iss.severity === 'error'
                                    ? 'text-rose-300'
                                    : iss.severity === 'warning'
                                      ? 'text-amber-200'
                                      : 'text-slate-400'
                                }
                              >
                                L{iss.line}: {iss.message}
                              </div>
                            ))}
                          </div>
                        ))}
                    </div>
                  </div>
                )}
              </section>

              {/* Dynamic Database Architect */}
              <section className="surface-panel space-y-3 rounded-xl border p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="flex items-center gap-2 text-[13.5px] font-semibold text-slate-100">
                      <Database size={15} className="text-indigo-400" />
                      Arquitecto de Bases de Datos
                    </h3>
                    <p className="text-[11.5px] text-slate-400">
                      Genera ER Mermaid, DDL multi-motor, migraciones transaccionales, índices y ORM.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-[12px]">
                  <select
                    value={dbDialect}
                    onChange={(e) => setDbDialect(e.target.value as DbDialect)}
                    className="field-input py-1.5"
                  >
                    <option value="postgresql">PostgreSQL</option>
                    <option value="sqlite">SQLite</option>
                    <option value="mysql">MySQL</option>
                    <option value="mariadb">MariaDB</option>
                    <option value="sqlserver">SQL Server</option>
                    <option value="mongodb">MongoDB</option>
                  </select>
                  <select
                    value={dbOrm}
                    onChange={(e) =>
                      setDbOrm(e.target.value as 'drizzle' | 'prisma' | 'none')
                    }
                    className="field-input py-1.5"
                  >
                    <option value="drizzle">ORM: Drizzle</option>
                    <option value="prisma">ORM: Prisma</option>
                    <option value="none">Sin ORM</option>
                  </select>
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-amber-200">
                    <input
                      type="checkbox"
                      checked={dbIsProd}
                      onChange={(e) => setDbIsProd(e.target.checked)}
                      className="accent-rose-500"
                    />
                    Destino Producción
                  </label>
                </div>

                <textarea
                  rows={7}
                  value={dbTablesJson}
                  onChange={(e) => setDbTablesJson(e.target.value)}
                  className="field-input w-full bg-[#070a11] p-2.5 font-mono text-[11px]"
                />

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={dbBusy}
                    onClick={() => handleDesignDatabase(false)}
                    className="btn-base btn-primary py-1.5 text-[12px]"
                  >
                    {dbBusy ? <Loader2 size={12} className="animate-spin" /> : null}
                    Analizar y Generar Esquema
                  </button>
                  <button
                    type="button"
                    disabled={dbBusy || !activeProjectPath}
                    onClick={() => handleDesignDatabase(true)}
                    className="btn-base py-1.5 text-[12px] text-emerald-300"
                  >
                    Guardar migración en proyecto
                  </button>
                </div>

                {dbResult && (
                  <div className="max-h-72 space-y-2 overflow-y-auto border-t border-[var(--border-hairline)] pt-2 text-[11.5px]">
                    {dbResult.integrityWarnings.length > 0 && (
                      <div className="rounded border border-amber-500/35 bg-amber-500/10 p-2 text-amber-200">
                        {dbResult.integrityWarnings.map((w, i) => (
                          <div key={i}>• {w}</div>
                        ))}
                      </div>
                    )}
                    {dbResult.indexRecommendations.length > 0 && (
                      <div className="rounded border border-sky-500/25 bg-sky-500/5 p-2 font-mono text-[11px] text-sky-200">
                        <div className="mb-1 font-sans font-semibold">
                          Índices recomendados:
                        </div>
                        {dbResult.indexRecommendations.map((idxSql, i) => (
                          <div key={i}>{idxSql}</div>
                        ))}
                      </div>
                    )}
                    <pre className="overflow-auto rounded border border-[var(--border-hairline)] bg-[#070a11] p-2.5 font-mono text-[11px] text-slate-300">
                      {`${dbResult.ddlSql}\n\n${dbResult.erMermaid}${
                        dbResult.ormSnippet ? `\n\n// ORM\n${dbResult.ormSnippet}` : ''
                      }`}
                    </pre>
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
