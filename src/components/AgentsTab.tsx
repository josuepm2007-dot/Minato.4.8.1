import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  Brain,
  CheckCircle2,
  Plus,
  Save,
  Trash2,
  Wrench,
} from 'lucide-react';
import type {
  AgentProfile,
  AgentRole,
  AgentToolId,
  BackupEntry,
  EngineeringDomain,
  ModelCatalogEntry,
} from '../types';
import { apiFetch, readJsonResponse } from '../utils/http';
import { AgentTab } from './AgentTab';

interface AgentsTabProps {
  agents: AgentProfile[];
  availableProviders: string[];
  modelCatalog: ModelCatalogEntry[];
  onRefreshAgents: () => Promise<void>;
  onOpenMemoryForAgent: (agentId: string) => void;
  // Props passed through to embedded Coding Agent (AgentTab)
  activeProjectPath: string;
  selectedProvider: string;
  activeProviderModel?: string;
  onSelectProvider: (name: string) => void;
  getProviderConfig?: (name: string) => unknown;
  backups: BackupEntry[];
  onRefreshWorkspace: () => Promise<void>;
  onRefreshBackups: () => Promise<void>;
  onConfirm: (
    title: string,
    message: string,
    variant?: 'info' | 'warning' | 'danger'
  ) => Promise<boolean>;
  onAlert: (title: string, message: string) => Promise<void>;
  onBusyChange: (busy: boolean) => void;
  onKeyError?: (providerName: string, reason: string) => void;
  initialSubTab?: 'profiles' | 'coder';
  initialCoderTask?: string;
}

const ROLE_OPTIONS: Array<{ value: AgentRole; label: string }> = [
  { value: 'architect', label: 'Arquitecto' },
  { value: 'developer', label: 'Programador' },
  { value: 'designer', label: 'Diseñador / UI' },
  { value: 'analyst', label: 'Analista / Lógica' },
  { value: 'auditor', label: 'Auditor de Seguridad' },
  { value: 'documenter', label: 'Documentador' },
  { value: 'creative', label: 'Creativo' },
  { value: 'researcher', label: 'Investigador' },
  { value: 'custom', label: 'Especialidad personalizada' },
];

const TOOL_OPTIONS: Array<{ id: AgentToolId; label: string }> = [
  { id: 'workspace_read', label: 'Leer archivos del proyecto' },
  { id: 'diff_propose', label: 'Proponer cambios (diff)' },
  { id: 'doc_search', label: 'Consultar documentos adjuntos' },
  { id: 'image_gen', label: 'Solicitar generación visual' },
  { id: 'memory_rw', label: 'Leer/escribir memoria compartida' },
  { id: 'code_diagnostics', label: 'Diagnóstico estático de código' },
];

const COLORS = [
  '#38bdf8',
  '#818cf8',
  '#34d399',
  '#f59e0b',
  '#f43f5e',
  '#a78bfa',
  '#fb7185',
  '#22d3ee',
];

export function AgentsTab({
  agents,
  availableProviders,
  modelCatalog,
  onRefreshAgents,
  onOpenMemoryForAgent,
  activeProjectPath,
  selectedProvider,
  activeProviderModel,
  onSelectProvider,
  getProviderConfig,
  backups,
  onRefreshWorkspace,
  onRefreshBackups,
  onConfirm,
  onAlert,
  onBusyChange,
  onKeyError,
  initialSubTab = 'profiles',
  initialCoderTask = '',
}: AgentsTabProps) {
  const [subTab, setSubTab] = useState<'profiles' | 'coder'>(initialSubTab);
  const [editingId, setEditingId] = useState<string | null>(
    agents[0]?.id || null
  );
  const [name, setName] = useState(agents[0]?.name || '');
  const [role, setRole] = useState<AgentRole>(agents[0]?.role || 'custom');
  const [specialty, setSpecialty] = useState(agents[0]?.specialty || '');
  const [providerName, setProviderName] = useState(
    agents[0]?.providerName || availableProviders[0] || ''
  );
  const [modelId, setModelId] = useState(agents[0]?.modelId || '');
  const [systemInstructions, setSystemInstructions] = useState(
    agents[0]?.systemInstructions || ''
  );
  const [allowedTools, setAllowedTools] = useState<AgentToolId[]>(
    agents[0]?.allowedTools || ['workspace_read', 'doc_search', 'memory_rw']
  );
  const [canWriteFiles, setCanWriteFiles] = useState(
    Boolean(agents[0]?.canWriteFiles)
  );
  const [color, setColor] = useState(agents[0]?.color || '#38bdf8');
  const [enabled, setEnabled] = useState(agents[0]?.enabled ?? true);
  const [domainFilter, setDomainFilter] = useState<EngineeringDomain | 'all'>('all');
  const [saving, setSaving] = useState(false);
  const initializedFromPropsRef = useRef(Boolean(agents[0]));

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  useEffect(() => {
    if (!initializedFromPropsRef.current && agents.length > 0 && !editingId) {
      initializedFromPropsRef.current = true;
      loadAgent(agents[0]);
    }
  }, [agents, editingId]);

  const loadAgent = (ag: AgentProfile) => {
    setEditingId(ag.id);
    setName(ag.name);
    setRole(ag.role);
    setSpecialty(ag.specialty);
    setProviderName(ag.providerName);
    setModelId(ag.modelId);
    setSystemInstructions(ag.systemInstructions);
    setAllowedTools(ag.allowedTools || []);
    setCanWriteFiles(ag.canWriteFiles);
    setColor(ag.color || '#38bdf8');
    setEnabled(ag.enabled);
  };

  const handleNewAgent = () => {
    setEditingId(null);
    setName('');
    setRole('custom');
    setSpecialty('');
    setProviderName(availableProviders[0] || '');
    setModelId('');
    setSystemInstructions('');
    setAllowedTools(['workspace_read', 'doc_search', 'memory_rw']);
    setCanWriteFiles(false);
    setColor(COLORS[agents.length % COLORS.length]);
    setEnabled(true);
  };

  const providerModels = useMemo(() => {
    if (!providerName) return modelCatalog;
    return modelCatalog.filter((m) => m.providerName === providerName);
  }, [modelCatalog, providerName]);

  const filteredAgents = useMemo(() => {
    if (domainFilter === 'all') return agents;
    return agents.filter((a) => a.domain === domainFilter);
  }, [agents, domainFilter]);

  const currentEditingAgent = useMemo(
    () => (editingId ? agents.find((a) => a.id === editingId) || null : null),
    [agents, editingId]
  );

  const isWriteLockedByRole = useMemo(() => {
    if (role === 'researcher' || role === 'auditor') return true;
    if (
      currentEditingAgent?.permissions &&
      currentEditingAgent.permissions.canWriteWorkspace === false
    ) {
      return true;
    }
    return false;
  }, [role, currentEditingAgent]);

  const toggleTool = (tool: AgentToolId) => {
    setAllowedTools((prev) =>
      prev.includes(tool) ? prev.filter((t) => t !== tool) : [...prev, tool]
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      await onAlert('Agentes IA', 'El nombre del agente es obligatorio.');
      return;
    }
    setSaving(true);
    try {
      const res = await apiFetch('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: editingId || undefined,
          name: name.trim(),
          role,
          specialty: specialty.trim(),
          providerName: providerName.trim(),
          modelId: modelId.trim(),
          systemInstructions: systemInstructions.trim(),
          allowedTools,
          canWriteFiles,
          color,
          enabled,
        }),
      });
      const data = await readJsonResponse<{ agent: AgentProfile }>(
        res,
        'No se pudo guardar el agente.'
      );
      await onRefreshAgents();
      setEditingId(data.agent.id);
    } catch (err: unknown) {
      await onAlert('Agentes IA', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editingId) return;
    const ok = await onConfirm(
      'Eliminar agente',
      `¿Eliminar el perfil del agente "${name}"?`,
      'danger'
    );
    if (!ok) return;
    try {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(editingId)}`, {
        method: 'DELETE',
      });
      await readJsonResponse(res, 'Error eliminando agente.');
      await onRefreshAgents();
      handleNewAgent();
    } catch (err: unknown) {
      await onAlert('Agentes IA', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      {/* Sub-navigation bar preserving both Agent Profiles & Workspace Coding Agent */}
      <div className="surface-panel flex flex-wrap items-center justify-between gap-3 border-b px-6 py-2.5">
        <div className="flex items-center gap-3">
          <Bot size={16} className="text-sky-400" />
          <h2 className="text-[14px] font-semibold text-slate-100">
            Agentes IA y Automatización
          </h2>
        </div>

        <div className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-0.5">
          <button
            type="button"
            onClick={() => setSubTab('profiles')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition-colors ${
              subTab === 'profiles'
                ? 'bg-indigo-500/20 text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Bot size={13} />
            Perfiles de Agentes ({agents.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('coder')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition-colors ${
              subTab === 'coder'
                ? 'bg-indigo-500/20 text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Wrench size={13} />
            Agente Programador (Workspace)
          </button>
        </div>
      </div>

      {subTab === 'coder' ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <AgentTab
            key={initialCoderTask || 'coder-default'}
            activeProjectPath={activeProjectPath}
            availableProviders={availableProviders}
            selectedProvider={selectedProvider}
            activeProviderModel={activeProviderModel}
            onSelectProvider={onSelectProvider}
            getProviderConfig={getProviderConfig}
            backups={backups}
            onRefreshWorkspace={onRefreshWorkspace}
            onRefreshBackups={onRefreshBackups}
            onConfirm={onConfirm}
            onAlert={onAlert}
            onBusyChange={onBusyChange}
            onKeyError={onKeyError}
            initialTask={initialCoderTask}
          />
        </div>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
          {/* Agents List */}
          <aside className="surface-panel flex max-h-60 w-full min-w-0 shrink-0 flex-col border-b lg:max-h-none lg:w-76 lg:border-r lg:border-b-0">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-2.5">
              <span className="tabular-nums text-[12px] font-semibold text-slate-300">
                Perfiles ({filteredAgents.length}/{agents.length})
              </span>
              <button
                type="button"
                onClick={handleNewAgent}
                className="btn-base btn-ghost px-2 py-1 text-[12px] text-sky-400"
              >
                <Plus size={13} />
                Crear agente
              </button>
            </div>
            <div className="border-b border-[var(--border-hairline)] px-3 py-2">
              <select
                value={domainFilter}
                onChange={(e) =>
                  setDomainFilter(e.target.value as EngineeringDomain | 'all')
                }
                aria-label="Filtrar por dominio de ingeniería"
                className="field-input w-full py-1 text-[11.5px]"
              >
                <option value="all">Todos los dominios ({agents.length})</option>
                <option value="architecture">Arquitectura & Diseño</option>
                <option value="development">Desarrollo</option>
                <option value="quality">Calidad & Verificación</option>
                <option value="security">Seguridad & Hardening</option>
                <option value="intelligence">Inteligencia & Learning</option>
              </select>
            </div>

            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
              {filteredAgents.map((ag) => {
                const selected = editingId === ag.id;
                return (
                  <button
                    key={ag.id}
                    type="button"
                    onClick={() => loadAgent(ag)}
                    className={`w-full rounded-md px-3 py-2.5 text-left transition-colors ${
                      selected
                        ? 'bg-indigo-500/15 text-slate-100'
                        : 'text-slate-300 hover:bg-slate-800/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: ag.color || '#38bdf8' }}
                        />
                        <span className="truncate text-[13px] font-semibold">
                          {ag.name}
                        </span>
                      </div>
                      <span
                        className={`text-[11px] ${
                          ag.enabled ? 'text-emerald-400' : 'text-slate-500'
                        }`}
                      >
                        {ag.enabled ? 'Activo' : 'Pausa'}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-slate-400">
                      {ag.domain && (
                        <span className="rounded bg-slate-800 px-1 py-0.2 font-mono text-[9.5px] uppercase text-sky-300">
                          {ag.domain}
                        </span>
                      )}
                      <span className="truncate">{ag.specialty || ag.role}</span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
                      {ag.providerName || 'Auto'}
                      {ag.modelId ? ` · ${ag.modelId}` : ''}
                    </div>
                  </button>
                );
              })}
            </div>
          </aside>

          {/* Agent Form */}
          <form
            onSubmit={handleSave}
            className="min-w-0 flex-1 overflow-y-auto px-6 py-6"
          >
            <div className="mx-auto max-w-2xl space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-[15px] font-semibold text-slate-100">
                    {editingId ? `Editar agente: ${name}` : 'Nuevo agente especializado'}
                  </h3>
                  <p className="text-[12px] text-slate-400">
                    Conecta cualquier proveedor, modelo, rol e instrucciones para Chat Global.
                  </p>
                </div>
                {editingId && (
                  <button
                    type="button"
                    onClick={() => onOpenMemoryForAgent(editingId)}
                    className="btn-base py-1.5 text-[12px] text-[#7DD3FC]"
                  >
                    <Brain size={13} />
                    Memoria del agente
                  </button>
                )}
              </div>

              {(() => {
                const currentAg = editingId ? agents.find((a) => a.id === editingId) : undefined;
                if (!currentAg || (!currentAg.deliverable && !currentAg.whenToIntervene && !(currentAg.doNotDo?.length))) {
                  return null;
                }
                return (
                  <div className="glass-surface grid gap-2.5 rounded-xl p-3.5 text-[12px] sm:grid-cols-2">
                    {currentAg.deliverable && (
                      <div>
                        <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[#A78BFA]">
                          Entregable principal
                        </div>
                        <div className="mt-0.5 text-[#EEF2FF]">{currentAg.deliverable}</div>
                      </div>
                    )}
                    {currentAg.whenToIntervene && (
                      <div>
                        <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[#00BFFF]">
                          Cuándo interviene
                        </div>
                        <div className="mt-0.5 text-[#CBD5E1]">{currentAg.whenToIntervene}</div>
                      </div>
                    )}
                    {currentAg.doNotDo && currentAg.doNotDo.length > 0 && (
                      <div className="sm:col-span-2">
                        <div className="text-[10.5px] font-semibold uppercase tracking-wider text-amber-300/90">
                          Límites explícitos (no debe hacer)
                        </div>
                        <div className="mt-0.5 text-[#8EA0C2]">
                          {currentAg.doNotDo.join(' · ')}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-[12px] font-medium text-slate-300">
                    Nombre del agente
                  </label>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Ej. Arquitecto Senior, Auditor OWASP"
                    className="field-input w-full text-[13px]"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[12px] font-medium text-slate-300">
                    Rol principal
                  </label>
                  <select
                    value={role}
                    onChange={(e) => setRole(e.target.value as AgentRole)}
                    className="field-input w-full text-[13px]"
                  >
                    {ROLE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Especialidad
                </label>
                <input
                  type="text"
                  value={specialty}
                  onChange={(e) => setSpecialty(e.target.value)}
                  placeholder="Ej. Refactorización TypeScript, revisión de seguridad y rendimiento"
                  className="field-input w-full text-[13px]"
                />
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-[12px] font-medium text-slate-300">
                    Proveedor asignado
                  </label>
                  <select
                    value={providerName}
                    onChange={(e) => {
                      setProviderName(e.target.value);
                      setModelId('');
                    }}
                    className="field-input w-full text-[13px]"
                  >
                    <option value="">Automático (primer disponible)</option>
                    {availableProviders.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-[12px] font-medium text-slate-300">
                    Modelo específico (opcional)
                  </label>
                  <input
                    type="text"
                    value={modelId}
                    onChange={(e) => setModelId(e.target.value)}
                    list="agent-model-suggestions"
                    placeholder="Por defecto el del proveedor"
                    className="field-input w-full font-mono text-[12px]"
                  />
                  <datalist id="agent-model-suggestions">
                    {providerModels.map((m) => (
                      <option key={`${m.providerName}-${m.id}`} value={m.id}>
                        {m.displayName}
                      </option>
                    ))}
                  </datalist>
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Instrucciones de sistema del agente
                </label>
                <textarea
                  rows={4}
                  value={systemInstructions}
                  onChange={(e) => setSystemInstructions(e.target.value)}
                  placeholder="Define su criterio técnico, formato de respuesta y prioridades..."
                  className="field-input w-full resize-none text-[13px]"
                />
              </div>

              <div className="space-y-2">
                <label className="text-[12px] font-medium text-slate-300">
                  Herramientas autorizadas
                </label>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {TOOL_OPTIONS.map((tool) => {
                    const active = allowedTools.includes(tool.id);
                    return (
                      <label
                        key={tool.id}
                        className="flex cursor-pointer items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3 py-2 text-[12px] text-slate-200"
                      >
                        <input
                          type="checkbox"
                          checked={active}
                          onChange={() => toggleTool(tool.id)}
                          className="h-3.5 w-3.5 accent-sky-400"
                        />
                        <span>{tool.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] px-4 py-3 text-[12.5px]">
                <div className="flex flex-wrap items-center gap-4">
                  <label className="flex cursor-pointer items-center gap-2 text-slate-200">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => setEnabled(e.target.checked)}
                      className="h-4 w-4 accent-emerald-400"
                    />
                    Agente habilitado
                  </label>
                  <label
                    className={`flex items-center gap-2 ${
                      isWriteLockedByRole
                        ? 'cursor-not-allowed text-slate-500'
                        : 'cursor-pointer text-slate-200'
                    }`}
                    title={
                      isWriteLockedByRole
                        ? 'Este rol es estrictamente de solo lectura/auditoría'
                        : 'Autoriza proponer cambios de archivo'
                    }
                  >
                    <input
                      type="checkbox"
                      disabled={isWriteLockedByRole}
                      checked={isWriteLockedByRole ? false : canWriteFiles}
                      onChange={(e) => setCanWriteFiles(e.target.checked)}
                      className="h-4 w-4 accent-amber-400"
                    />
                    {isWriteLockedByRole
                      ? 'Solo lectura por contrato de rol'
                      : 'Permitir proponer cambios de archivo'}
                  </label>
                </div>

                <div className="flex items-center gap-1.5">
                  {COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setColor(c)}
                      aria-label={`Color ${c}`}
                      className={`h-5 w-5 rounded-full border-2 ${
                        color === c ? 'border-white scale-110' : 'border-transparent'
                      }`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
              </div>

              {currentEditingAgent && (
                <div className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-4 text-[11.5px] sm:grid-cols-2">
                  <div>
                    <div className="font-semibold text-slate-200">
                      Gobernanza y Presupuesto
                    </div>
                    <div className="mt-1 space-y-0.5 font-mono text-slate-400">
                      <div>
                        Rol esp.: {currentEditingAgent.specializedRole || currentEditingAgent.role}
                      </div>
                      <div>
                        Dominio: {currentEditingAgent.domain || 'general'}
                      </div>
                      {currentEditingAgent.budget && (
                        <div>
                          Límite: {currentEditingAgent.budget.maxTokensPerRun.toLocaleString()} tok ·{' '}
                          {currentEditingAgent.budget.maxDurationSec}s ·{' '}
                          {currentEditingAgent.budget.maxToolCalls} tools
                        </div>
                      )}
                      {currentEditingAgent.metrics && (
                        <div className="text-sky-300">
                          Historial: {currentEditingAgent.metrics.completedRuns}/
                          {currentEditingAgent.metrics.totalRuns} ok ·{' '}
                          {currentEditingAgent.metrics.totalTokens}t ·{' '}
                          {currentEditingAgent.metrics.avgDurationMs}ms prom.
                        </div>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="font-semibold text-slate-200">
                      Restricciones de Seguridad
                    </div>
                    {currentEditingAgent.restrictions &&
                    currentEditingAgent.restrictions.length > 0 ? (
                      <ul className="mt-1 list-inside list-disc space-y-0.5 text-slate-400">
                        {currentEditingAgent.restrictions.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                    ) : (
                      <div className="mt-1 text-slate-500">
                        Sin restricciones adicionales registradas.
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-4">
                {editingId ? (
                  <button
                    type="button"
                    onClick={handleDelete}
                    className="btn-base btn-danger text-[12.5px]"
                  >
                    <Trash2 size={13} />
                    Eliminar perfil
                  </button>
                ) : (
                  <div />
                )}

                <button
                  type="submit"
                  disabled={saving}
                  className="btn-base btn-primary text-[12.5px]"
                >
                  {saving ? (
                    'Guardando...'
                  ) : (
                    <>
                      {editingId ? <CheckCircle2 size={13} /> : <Save size={13} />}
                      Guardar agente
                    </>
                  )}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
