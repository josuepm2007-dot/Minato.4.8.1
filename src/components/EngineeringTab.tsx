import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  Cpu,
  Download,
  FileCode2,
  FlaskConical,
  FolderGit2,
  GitBranch,
  GitMerge,
  Layers,
  Loader2,
  Pause,
  Play,
  Plug,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { MINATO_VERSION } from '../../shared/version';
import type {
  EngineeringSkill,
  EvaluationRunRecord,
  ExtensionRecord,
  LearningEntry,
  LearningState,
  McpActivityLogEntry,
  McpServerPublic,
  McpToolDescriptor,
  PersistenceHealthReport,
  QualityGateReport,
  QualityGateStatus,
  SecurityAuditReport,
  SkillCategory,
  WorkflowDefinition,
  WorkflowId,
  WorkflowRunRecord,
  WorktreeSession,
} from '../types';
import { apiFetch, readJsonResponse, requestServerApproval } from '../utils/http';

interface EngineeringTabProps {
  activeProjectPath: string;
  onAlert: (title: string, message: string) => Promise<void>;
  onConfirm: (
    title: string,
    message: string,
    variant?: 'info' | 'warning' | 'danger'
  ) => Promise<boolean>;
  onStatusMessage: (msg: string) => void;
}

type EngineeringSection =
  | 'workflows'
  | 'skills'
  | 'learning'
  | 'quality'
  | 'security'
  | 'isolation'
  | 'extensions';

const GATE_BADGE: Record<QualityGateStatus, string> = {
  PASS: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
  FAIL: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
  WARNING: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
  SKIPPED: 'border-slate-600/50 bg-slate-800/70 text-slate-300',
  NOT_AVAILABLE: 'border-slate-700/70 bg-slate-900 text-slate-400',
};

const LEARNING_BADGE: Record<LearningState, string> = {
  Candidate: 'border-sky-500/35 bg-sky-500/10 text-sky-300',
  Evaluating: 'border-indigo-500/35 bg-indigo-500/10 text-indigo-300',
  Approved: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
  Rejected: 'border-rose-500/35 bg-rose-500/10 text-rose-300',
  Deprecated: 'border-slate-600 bg-slate-800/70 text-slate-400',
};

const SEVERITY_BADGE: Record<string, string> = {
  critical: 'border-red-500/50 bg-red-500/20 text-red-200',
  high: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
  medium: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
  low: 'border-sky-500/35 bg-sky-500/10 text-sky-300',
};

export function EngineeringTab({
  activeProjectPath,
  onAlert,
  onConfirm,
  onStatusMessage,
}: EngineeringTabProps) {
  const [section, setSection] = useState<EngineeringSection>('workflows');

  // Workflows
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>([]);
  const [workflowRuns, setWorkflowRuns] = useState<WorkflowRunRecord[]>([]);
  const [workflowObjective, setWorkflowObjective] = useState('');
  const [wfSubprocessChecks, setWfSubprocessChecks] = useState(false);
  const [wfAllowWrite, setWfAllowWrite] = useState(false);
  const [wfUseWorktree, setWfUseWorktree] = useState(false);
  const [runningWorkflowId, setRunningWorkflowId] = useState<WorkflowId | ''>('');

  // Skills
  const [categories, setCategories] = useState<SkillCategory[]>([]);
  const [skills, setSkills] = useState<EngineeringSkill[]>([]);
  const [skillCategoryFilter, setSkillCategoryFilter] = useState<string>('all');
  const [skillSearch, setSkillSearch] = useState('');
  const [showNewSkillForm, setShowNewSkillForm] = useState(false);
  const [newSkillName, setNewSkillName] = useState('');
  const [newSkillCategory, setNewSkillCategory] =
    useState<SkillCategory>('architecture');
  const [newSkillDescription, setNewSkillDescription] = useState('');
  const [newSkillInstructions, setNewSkillInstructions] = useState('');
  const [newSkillTriggers, setNewSkillTriggers] = useState('');

  // Continuous Learning
  const [learnings, setLearnings] = useState<LearningEntry[]>([]);
  const [learningFilter, setLearningFilter] = useState<LearningState | 'all'>('all');
  const [showNewLearningForm, setShowNewLearningForm] = useState(false);
  const [newLearningTitle, setNewLearningTitle] = useState('');
  const [newLearningPattern, setNewLearningPattern] = useState('');
  const [newLearningTrigger, setNewLearningTrigger] = useState('');
  const [newLearningAction, setNewLearningAction] = useState('');
  const [newLearningEvidence, setNewLearningEvidence] = useState('');

  // Evaluations & Quality Gates
  const [evalRuns, setEvalRuns] = useState<EvaluationRunRecord[]>([]);
  const [evalComparison, setEvalComparison] = useState<
    Array<{
      subjectId: string;
      subjectType: string;
      runs: number;
      avgScore: number;
      latestScore: number;
      passRatePct: number;
      regressionCount: number;
    }>
  >([]);
  const [qualityReport, setQualityReport] = useState<QualityGateReport | null>(null);
  const [gateSubprocessChecks, setGateSubprocessChecks] = useState(false);
  const [runningEvals, setRunningEvals] = useState(false);
  const [runningGates, setRunningGates] = useState(false);

  // Security Audit
  const [securityReport, setSecurityReport] = useState<SecurityAuditReport | null>(
    null
  );
  const [runningAudit, setRunningAudit] = useState(false);

  // Worktrees & Persistence
  const [worktreeAvailability, setWorktreeAvailability] = useState<{
    available: boolean;
    mode: 'git_worktree' | 'unavailable_no_git';
    reason: string;
  } | null>(null);
  const [worktrees, setWorktrees] = useState<WorktreeSession[]>([]);
  const [worktreeTaskLabel, setWorktreeTaskLabel] = useState('feature-audit');
  const [worktreeDiff, setWorktreeDiff] = useState<{
    branchName: string;
    worktreePath: string;
    diff: string;
    hasChanges: boolean;
    aheadCommits: number;
    changedFiles: string[];
  } | null>(null);
  const [persistenceHealth, setPersistenceHealth] =
    useState<PersistenceHealthReport | null>(null);
  const [extensions, setExtensions] = useState<ExtensionRecord[]>([]);
  const [showNewExtForm, setShowNewExtForm] = useState(false);
  const [extManifestJson, setExtManifestJson] = useState(
    JSON.stringify(
      {
        id: 'community.custom-connector',
        name: 'Custom Community Connector',
        version: '1.0.0',
        category: 'mcp_connector',
        description: 'Conector declarativo comunitario con acceso de solo lectura.',
        entryType: 'mcp_manifest',
        permissions: ['workspace_read'],
        capabilities: ['read_summary'],
        minStudioVersion: MINATO_VERSION,
      },
      null,
      2
    )
  );
  const [busyAction, setBusyAction] = useState(false);

  // Real MCP JSON-RPC Client state
  const [mcpServers, setMcpServers] = useState<McpServerPublic[]>([]);
  const [mcpActivity, setMcpActivity] = useState<McpActivityLogEntry[]>([]);
  const [showNewMcpForm, setShowNewMcpForm] = useState(false);
  const [mcpName, setMcpName] = useState('');
  const [mcpEndpointUrl, setMcpEndpointUrl] = useState('');
  const [mcpTransport, setMcpTransport] = useState<
    'streamable_http' | 'sse_http'
  >('streamable_http');
  const [mcpBearerToken, setMcpBearerToken] = useState('');
  const [mcpToolArgsJson, setMcpToolArgsJson] = useState('{}');
  const [mcpOutput, setMcpOutput] = useState<string>('');

  const loadWorkflows = useCallback(async () => {
    const res = await apiFetch('/api/engineering/workflows');
    if (!res.ok) return;
    const data = await readJsonResponse<{
      workflows?: WorkflowDefinition[];
      runs?: WorkflowRunRecord[];
    }>(res);
    setWorkflows(data.workflows || []);
    setWorkflowRuns(data.runs || []);
  }, []);

  const loadSkills = useCallback(async () => {
    const res = await apiFetch('/api/engineering/skills');
    if (!res.ok) return;
    const data = await readJsonResponse<{
      categories?: SkillCategory[];
      skills?: EngineeringSkill[];
    }>(res);
    setCategories(data.categories || []);
    setSkills(data.skills || []);
  }, []);

  const loadLearnings = useCallback(async () => {
    const res = await apiFetch('/api/engineering/learnings');
    if (!res.ok) return;
    const data = await readJsonResponse<{ learnings?: LearningEntry[] }>(res);
    setLearnings(data.learnings || []);
  }, []);

  const loadEvaluations = useCallback(async () => {
    const res = await apiFetch('/api/engineering/evaluations');
    if (!res.ok) return;
    const data = await readJsonResponse<{
      runs?: EvaluationRunRecord[];
      comparison?: typeof evalComparison;
    }>(res);
    setEvalRuns(data.runs || []);
    setEvalComparison(data.comparison || []);
  }, []);

  const loadWorktreesAndHealth = useCallback(async () => {
    const qs = activeProjectPath
      ? `?projectPath=${encodeURIComponent(activeProjectPath)}`
      : '';
    const [wtRes, healthRes] = await Promise.all([
      apiFetch(`/api/engineering/worktrees${qs}`),
      apiFetch('/api/engineering/persistence/health'),
    ]);
    if (wtRes.ok) {
      const wtData = await readJsonResponse<{
        availability?: typeof worktreeAvailability;
        worktrees?: WorktreeSession[];
      }>(wtRes);
      if (wtData.availability) setWorktreeAvailability(wtData.availability);
      setWorktrees(wtData.worktrees || []);
    }
    if (healthRes.ok) {
      const hData = await readJsonResponse<{ health?: PersistenceHealthReport }>(
        healthRes
      );
      if (hData.health) setPersistenceHealth(hData.health);
    }
  }, [activeProjectPath]);

  const loadQualityGates = useCallback(async () => {
    const res = await apiFetch('/api/engineering/quality-gates');
    if (!res.ok) return;
    const data = await readJsonResponse<{ reports?: QualityGateReport[] }>(res);
    if (data.reports && data.reports.length > 0) {
      setQualityReport((prev) => prev || data.reports![0]);
    }
  }, []);

  const loadExtensions = useCallback(async () => {
    const res = await apiFetch('/api/engineering/extensions');
    if (!res.ok) return;
    const data = await readJsonResponse<{ extensions?: ExtensionRecord[] }>(res);
    setExtensions(data.extensions || []);
  }, []);

  const loadMcp = useCallback(async () => {
    const [srvRes, actRes] = await Promise.all([
      apiFetch('/api/mcp/servers'),
      apiFetch('/api/mcp/activity'),
    ]);
    if (srvRes.ok) {
      const sData = await readJsonResponse<{ servers?: McpServerPublic[] }>(
        srvRes
      );
      setMcpServers(sData.servers || []);
    }
    if (actRes.ok) {
      const aData = await readJsonResponse<{ activity?: McpActivityLogEntry[] }>(
        actRes
      );
      setMcpActivity(aData.activity || []);
    }
  }, []);

  useEffect(() => {
    loadWorkflows();
    loadSkills();
    loadLearnings();
    loadEvaluations();
    loadQualityGates();
    loadWorktreesAndHealth();
    loadExtensions();
    loadMcp();
  }, [
    loadWorkflows,
    loadSkills,
    loadLearnings,
    loadEvaluations,
    loadQualityGates,
    loadWorktreesAndHealth,
    loadExtensions,
    loadMcp,
  ]);

  const handleSaveMcpServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim() || !mcpEndpointUrl.trim()) return;
    setBusyAction(true);
    try {
      const res = await apiFetch('/api/mcp/servers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: mcpName.trim(),
          endpointUrl: mcpEndpointUrl.trim(),
          transport: mcpTransport,
          bearerToken: mcpBearerToken.trim() || undefined,
        }),
      });
      const data = await readJsonResponse<{ servers?: McpServerPublic[] }>(
        res,
        'No se pudo registrar el servidor MCP.'
      );
      if (data.servers) setMcpServers(data.servers);
      setMcpName('');
      setMcpEndpointUrl('');
      setMcpBearerToken('');
      setShowNewMcpForm(false);
      onStatusMessage('Servidor MCP registrado con credenciales cifradas');
    } catch (err: unknown) {
      await onAlert('MCP', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleConnectMcp = async (srv: McpServerPublic) => {
    setBusyAction(true);
    try {
      const res = await apiFetch(
        `/api/mcp/servers/${encodeURIComponent(srv.id)}/connect`,
        { method: 'POST' }
      );
      const data = await readJsonResponse<{ servers?: McpServerPublic[] }>(
        res,
        'Error conectando al servidor MCP.'
      );
      if (data.servers) setMcpServers(data.servers);
      await loadMcp();
      onStatusMessage(`MCP conectado: ${srv.name}`);
    } catch (err: unknown) {
      await onAlert('MCP', err instanceof Error ? err.message : String(err));
      await loadMcp();
    } finally {
      setBusyAction(false);
    }
  };

  const handleDisconnectMcp = async (srv: McpServerPublic) => {
    setBusyAction(true);
    try {
      const res = await apiFetch(
        `/api/mcp/servers/${encodeURIComponent(srv.id)}/disconnect`,
        { method: 'POST' }
      );
      const data = await readJsonResponse<{ servers?: McpServerPublic[] }>(res);
      if (data.servers) setMcpServers(data.servers);
      await loadMcp();
    } catch (err: unknown) {
      await onAlert('MCP', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleDeleteMcp = async (srv: McpServerPublic) => {
    const ok = await onConfirm(
      'Eliminar servidor MCP',
      `¿Eliminar "${srv.name}" y sus credenciales cifradas?`,
      'danger'
    );
    if (!ok) return;
    setBusyAction(true);
    try {
      const res = await apiFetch(
        `/api/mcp/servers/${encodeURIComponent(srv.id)}`,
        { method: 'DELETE' }
      );
      const data = await readJsonResponse<{ servers?: McpServerPublic[] }>(res);
      if (data.servers) setMcpServers(data.servers);
      await loadMcp();
    } catch (err: unknown) {
      await onAlert('MCP', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleReadMcpResource = async (srv: McpServerPublic, uri: string) => {
    setBusyAction(true);
    try {
      const res = await apiFetch(
        `/api/mcp/servers/${encodeURIComponent(srv.id)}/resources/read`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uri }),
        }
      );
      const data = await readJsonResponse<Record<string, unknown>>(
        res,
        'No se pudo leer recurso MCP.'
      );
      setMcpOutput(JSON.stringify(data, null, 2));
      await loadMcp();
    } catch (err: unknown) {
      await onAlert('MCP Recurso', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCallMcpTool = async (
    srv: McpServerPublic,
    tool: McpToolDescriptor
  ) => {
    let parsedArgs: Record<string, unknown> = {};
    try {
      const raw = mcpToolArgsJson.trim();
      parsedArgs = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      await onAlert('MCP Tool', 'Los argumentos deben ser un objeto JSON válido.');
      return;
    }
    let approvalToken: string | undefined;
    if (!tool.readOnly) {
      const ok = await onConfirm(
        `Autorizar herramienta MCP (${tool.name})`,
        `Esta herramienta en "${srv.name}" puede modificar estado o ejecutar acciones externas.\n\nArgumentos:\n${JSON.stringify(parsedArgs, null, 2)}`,
        'warning'
      );
      if (!ok) return;
      approvalToken = await requestServerApproval('mcp_tool_exec', {
        serverId: srv.id,
        toolName: tool.name,
        arguments: parsedArgs,
      });
    }
    setBusyAction(true);
    try {
      const res = await apiFetch(
        `/api/mcp/servers/${encodeURIComponent(srv.id)}/tools/call`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            toolName: tool.name,
            arguments: parsedArgs,
            approvalToken,
          }),
        }
      );
      const data = await readJsonResponse<Record<string, unknown>>(
        res,
        `Error ejecutando herramienta MCP "${tool.name}".`
      );
      setMcpOutput(JSON.stringify(data, null, 2));
      await loadMcp();
    } catch (err: unknown) {
      await onAlert('MCP Tool', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleRunWorkflow = async (workflowId: WorkflowId) => {
    const wfDef = workflows.find((w) => w.id === workflowId);
    const wantsWrite = Boolean(wfAllowWrite && wfDef?.mutatesFiles);
    const effectiveObjective =
      workflowObjective.trim() ||
      `Ejecución de workflow ${workflowId} sobre proyecto activo`;

    if (wantsWrite && !activeProjectPath) {
      await onAlert(
        'Proyecto requerido',
        'Selecciona un proyecto activo en Workspace / Live Studio antes de autorizar escritura controlada de archivos en un workflow.'
      );
      return;
    }

    if (wantsWrite) {
      const confirmed = await onConfirm(
        `Autorizar escritura controlada (/${workflowId})`,
        `Este workflow preparará diffs SHA-256, creará backups${wfUseWorktree ? ' en Git Worktree aislado' : ''}, aplicará modificaciones reales en "${activeProjectPath}" y revertirá automáticamente si detecta regresiones en Quality Gates. ¿Continuar?`,
        'warning'
      );
      if (!confirmed) return;
    }

    setRunningWorkflowId(workflowId);
    try {
      let approvalToken: string | undefined;
      if (wantsWrite) {
        approvalToken = await requestServerApproval('engineering_workflow_exec', {
          workflowId,
          projectPath: activeProjectPath,
          objective: effectiveObjective,
        });
      }

      const res = await apiFetch('/api/engineering/workflows/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workflowId,
          objective: effectiveObjective,
          projectPath: activeProjectPath || undefined,
          runSubprocessChecks: wfSubprocessChecks,
          allowWorkspaceWrite: wantsWrite,
          useWorktree: wantsWrite ? wfUseWorktree : false,
          approvalToken,
        }),
      });
      const data = await readJsonResponse<{ run: WorkflowRunRecord }>(
        res,
        'No se pudo ejecutar el workflow.'
      );
      await Promise.all([
        loadWorkflows(),
        loadLearnings(),
        loadWorktreesAndHealth(),
      ]);
      onStatusMessage(
        `Workflow "${workflowId}" finalizado (${data.run.status}${
          data.run.touchedFiles?.length
            ? ` · ${data.run.touchedFiles.length} archivo(s)`
            : ''
        })`
      );
    } catch (err: unknown) {
      await onAlert('Workflows', err instanceof Error ? err.message : String(err));
    } finally {
      setRunningWorkflowId('');
    }
  };

  const handleWorkflowControl = async (
    runId: string,
    action: 'pause' | 'resume' | 'cancel'
  ) => {
    try {
      const res = await apiFetch(
        `/api/engineering/workflows/runs/${encodeURIComponent(runId)}/${action}`,
        { method: 'POST' }
      );
      await readJsonResponse(res, 'No se pudo actualizar el workflow.');
      await loadWorkflows();
    } catch (err: unknown) {
      await onAlert('Workflows', err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleSkillStatus = async (
    skill: EngineeringSkill,
    nextStatus: 'active' | 'inactive' | 'deprecated'
  ) => {
    try {
      const res = await apiFetch(
        `/api/engineering/skills/${encodeURIComponent(skill.id)}/status`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: nextStatus }),
        }
      );
      await readJsonResponse(res, 'No se pudo cambiar estado de la skill.');
      await loadSkills();
      onStatusMessage(`Skill "${skill.name}" → ${nextStatus}`);
    } catch (err: unknown) {
      await onAlert('Skills', err instanceof Error ? err.message : String(err));
    }
  };

  const handleTestSkill = async (skill: EngineeringSkill) => {
    try {
      const res = await apiFetch(
        `/api/engineering/skills/${encodeURIComponent(skill.id)}/test`,
        { method: 'POST' }
      );
      const data = await readJsonResponse<{
        result: { passed: boolean; checkedAt: string; details: string };
      }>(res, 'No se pudo probar la skill.');
      await loadSkills();
      await onAlert(
        `Self-Test: ${skill.name}`,
        `Resultado: ${data.result.passed ? 'PASS' : 'FAIL'}\nFecha: ${data.result.checkedAt}\n\n${data.result.details}`
      );
    } catch (err: unknown) {
      await onAlert('Skills', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const triggers = newSkillTriggers
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await apiFetch('/api/engineering/skills', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newSkillName.trim(),
          category: newSkillCategory,
          description: newSkillDescription.trim(),
          instructions: newSkillInstructions.trim(),
          triggers: triggers.length > 0 ? triggers : [newSkillCategory],
        }),
      });
      await readJsonResponse(res, 'No se pudo guardar la skill.');
      setShowNewSkillForm(false);
      setNewSkillName('');
      setNewSkillDescription('');
      setNewSkillInstructions('');
      setNewSkillTriggers('');
      await loadSkills();
      onStatusMessage('Skill registrada en el catálogo');
    } catch (err: unknown) {
      await onAlert('Skills', err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportSkills = async () => {
    try {
      const res = await apiFetch('/api/engineering/skills/export');
      const data = await readJsonResponse<Record<string, unknown>>(
        res,
        'Error exportando skills.'
      );
      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `minato-skills-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: unknown) {
      await onAlert('Exportar Skills', err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportSkillsFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw) as { skills?: unknown[] } | unknown[];
      const skillList = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.skills)
          ? parsed.skills
          : [];
      const res = await apiFetch('/api/engineering/skills/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skills: skillList }),
      });
      const data = await readJsonResponse<{ imported: number; skipped: number }>(
        res,
        'Error importando skills.'
      );
      await loadSkills();
      onStatusMessage(
        `Skills importadas: ${data.imported} (omitidas: ${data.skipped})`
      );
    } catch (err: unknown) {
      await onAlert('Importar Skills', err instanceof Error ? err.message : String(err));
    } finally {
      e.target.value = '';
    }
  };

  const handleRecordLearning = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch('/api/engineering/learnings/record', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: newLearningTitle.trim(),
          pattern: newLearningPattern.trim(),
          trigger: newLearningTrigger.trim(),
          context: activeProjectPath || 'global',
          recommendedAction: newLearningAction.trim(),
          evidence: newLearningEvidence
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean),
          projectPath: activeProjectPath || undefined,
        }),
      });
      await readJsonResponse(res, 'Error registrando aprendizaje.');
      setShowNewLearningForm(false);
      setNewLearningTitle('');
      setNewLearningPattern('');
      setNewLearningTrigger('');
      setNewLearningAction('');
      setNewLearningEvidence('');
      await loadLearnings();
    } catch (err: unknown) {
      await onAlert('Learning', err instanceof Error ? err.message : String(err));
    }
  };

  const handleLearningAction = async (
    entry: LearningEntry,
    action: 'evaluate' | 'approve' | 'reject' | 'revert',
    scope: 'project' | 'global' = 'project'
  ) => {
    try {
      const res = await apiFetch(
        `/api/engineering/learnings/${encodeURIComponent(entry.id)}/${action}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scope,
            reason: action === 'reject' ? 'Rechazado tras revisión humana' : undefined,
          }),
        }
      );
      await readJsonResponse(res, 'Error actualizando aprendizaje.');
      await loadLearnings();
      onStatusMessage(`Aprendizaje "${entry.title}" → ${action}`);
    } catch (err: unknown) {
      await onAlert('Learning', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunEvalSuite = async () => {
    setRunningEvals(true);
    try {
      const res = await apiFetch('/api/engineering/evaluations/run-suite', {
        method: 'POST',
      });
      const data = await readJsonResponse<{
        executed: EvaluationRunRecord[];
        runs: EvaluationRunRecord[];
        comparison: typeof evalComparison;
      }>(res, 'Error ejecutando suite de evaluación.');
      setEvalRuns(data.runs || []);
      setEvalComparison(data.comparison || []);
      onStatusMessage(
        `Suite de evaluación completada (${data.executed?.length || 0} benchmarks)`
      );
    } catch (err: unknown) {
      await onAlert('Evaluaciones', err instanceof Error ? err.message : String(err));
    } finally {
      setRunningEvals(false);
    }
  };

  const handleRunQualityGates = async () => {
    setRunningGates(true);
    try {
      const res = await apiFetch('/api/engineering/quality-gates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectPath: activeProjectPath || undefined,
          runSubprocessChecks: gateSubprocessChecks,
        }),
      });
      const data = await readJsonResponse<{ report: QualityGateReport }>(
        res,
        'Error ejecutando Quality Gates.'
      );
      setQualityReport(data.report);
      onStatusMessage(`Quality Gates: ${data.report.overallStatus}`);
    } catch (err: unknown) {
      await onAlert('Quality Gates', err instanceof Error ? err.message : String(err));
    } finally {
      setRunningGates(false);
    }
  };

  const handleRunSecurityAudit = async () => {
    setRunningAudit(true);
    try {
      const res = await apiFetch('/api/engineering/security-audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectPath: activeProjectPath || undefined,
        }),
      });
      const data = await readJsonResponse<{ report: SecurityAuditReport }>(
        res,
        'Error ejecutando auditoría de seguridad.'
      );
      setSecurityReport(data.report);
      onStatusMessage(
        `Auditoría de seguridad completada (risk score ${data.report.riskScore}/100)`
      );
    } catch (err: unknown) {
      await onAlert('Security Engine', err instanceof Error ? err.message : String(err));
    } finally {
      setRunningAudit(false);
    }
  };

  const handleCreateWorktree = async () => {
    setBusyAction(true);
    try {
      const res = await apiFetch('/api/engineering/worktrees/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectPath: activeProjectPath || undefined,
          taskLabel: worktreeTaskLabel.trim() || 'task',
        }),
      });
      const data = await readJsonResponse<{ session: WorktreeSession }>(
        res,
        'Error creando worktree.'
      );
      await loadWorktreesAndHealth();
      onStatusMessage(data.session.note);
    } catch (err: unknown) {
      await onAlert('Git Worktree', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleDiffWorktree = async (wt: WorktreeSession) => {
    setBusyAction(true);
    try {
      const res = await apiFetch('/api/engineering/worktrees/diff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectPath: activeProjectPath || undefined,
          worktreePath: wt.worktreePath,
        }),
      });
      const data = await readJsonResponse<{
        branchName: string;
        diff: string;
        hasChanges: boolean;
        aheadCommits: number;
        changedFiles: string[];
      }>(res, 'Error calculando diff del worktree.');
      setWorktreeDiff({
        branchName: data.branchName || wt.branchName,
        worktreePath: wt.worktreePath,
        diff: data.diff || '',
        hasChanges: Boolean(data.hasChanges),
        aheadCommits: data.aheadCommits || 0,
        changedFiles: data.changedFiles || [],
      });
    } catch (err: unknown) {
      await onAlert('Git Worktree Diff', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleMergeWorktree = async (wt: WorktreeSession) => {
    if (!activeProjectPath) {
      await onAlert('Git Worktree Merge', 'Selecciona un proyecto activo primero.');
      return;
    }
    const ok = await onConfirm(
      'Fusionar Worktree en Rama Base',
      `¿Fusionar los commits de "${wt.branchName}" en el proyecto principal? MINATO bloqueará el merge si la rama base tiene cambios sin confirmar.`,
      'warning'
    );
    if (!ok) return;
    setBusyAction(true);
    try {
      const approvalToken = await requestServerApproval(
        'engineering_worktree_merge',
        {
          projectPath: activeProjectPath,
          worktreePath: wt.worktreePath,
        }
      );
      const res = await apiFetch('/api/engineering/worktrees/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectPath: activeProjectPath,
          worktreePath: wt.worktreePath,
          approvalToken,
        }),
      });
      const data = await readJsonResponse<{
        merged: boolean;
        targetBranch: string;
        message: string;
      }>(res, 'No se pudo fusionar el worktree.');
      await loadWorktreesAndHealth();
      setWorktreeDiff(null);
      onStatusMessage(data.message || `Worktree fusionado en ${data.targetBranch}`);
    } catch (err: unknown) {
      await onAlert('Git Worktree Merge', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCleanupWorktree = async (wtPath: string) => {
    setBusyAction(true);
    try {
      const res = await apiFetch('/api/engineering/worktrees/cleanup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectPath: activeProjectPath || undefined,
          worktreePath: wtPath,
        }),
      });
      await readJsonResponse(res, 'Error limpiando worktree.');
      if (worktreeDiff?.worktreePath === wtPath) {
        setWorktreeDiff(null);
      }
      await loadWorktreesAndHealth();
      onStatusMessage('Worktree limpiado correctamente');
    } catch (err: unknown) {
      await onAlert('Git Worktree', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCreateBackup = async (storeName: string) => {
    setBusyAction(true);
    try {
      const res = await apiFetch('/api/engineering/persistence/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storeName }),
      });
      await readJsonResponse(res, 'Error creando backup.');
      await loadWorktreesAndHealth();
      onStatusMessage(`Checkpoint creado para store "${storeName}"`);
    } catch (err: unknown) {
      await onAlert('Persistencia', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleRollbackBackup = async (backupId: string) => {
    const ok = await onConfirm(
      'Restaurar respaldo versionado',
      `¿Restaurar el store al respaldo "${backupId}"? Se verificará primero el SHA-256 del archivo.`,
      'warning'
    );
    if (!ok) return;
    setBusyAction(true);
    try {
      const approvalToken = await requestServerApproval('engineering_migration', {
        backupId,
      });
      const res = await apiFetch('/api/engineering/persistence/rollback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupId, approvalToken }),
      });
      const data = await readJsonResponse<{ ok: boolean; error?: string }>(
        res,
        'Error ejecutando rollback.'
      );
      if (!data.ok) {
        throw new Error(data.error || 'Rollback rechazado por integridad.');
      }
      await Promise.all([
        loadWorktreesAndHealth(),
        loadSkills(),
        loadLearnings(),
        loadWorkflows(),
      ]);
      onStatusMessage(`Rollback verificado completado (${backupId})`);
    } catch (err: unknown) {
      await onAlert('Rollback', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleRegisterExtension = async () => {
    setBusyAction(true);
    try {
      const parsedManifest = JSON.parse(extManifestJson);
      const res = await apiFetch('/api/engineering/extensions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manifest: parsedManifest }),
      });
      const data = await readJsonResponse<{ extensions?: ExtensionRecord[] }>(
        res,
        'Manifiesto de extensión inválido.'
      );
      if (data.extensions) setExtensions(data.extensions);
      setShowNewExtForm(false);
      await loadWorktreesAndHealth();
      onStatusMessage('Extensión registrada y validada correctamente');
    } catch (err: unknown) {
      await onAlert('Extensiones', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleToggleExtension = async (ext: ExtensionRecord) => {
    setBusyAction(true);
    try {
      const res = await apiFetch(
        `/api/engineering/extensions/${encodeURIComponent(ext.manifest.id)}/toggle`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !ext.enabled }),
        }
      );
      const data = await readJsonResponse<{ extensions?: ExtensionRecord[] }>(
        res,
        'No se pudo actualizar el estado de la extensión.'
      );
      if (data.extensions) setExtensions(data.extensions);
      onStatusMessage(
        `${ext.manifest.name}: ${!ext.enabled ? 'habilitada' : 'deshabilitada'}`
      );
    } catch (err: unknown) {
      await onAlert('Extensiones', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleRemoveExtension = async (ext: ExtensionRecord) => {
    const ok = await onConfirm(
      'Eliminar extensión personalizada',
      `¿Eliminar "${ext.manifest.name}" (${ext.manifest.id}) del registro de extensiones?`,
      'warning'
    );
    if (!ok) return;
    setBusyAction(true);
    try {
      const res = await apiFetch(
        `/api/engineering/extensions/${encodeURIComponent(ext.manifest.id)}`,
        { method: 'DELETE' }
      );
      const data = await readJsonResponse<{ extensions?: ExtensionRecord[] }>(
        res,
        'No se pudo eliminar la extensión.'
      );
      if (data.extensions) setExtensions(data.extensions);
      onStatusMessage(`Extensión "${ext.manifest.id}" eliminada`);
    } catch (err: unknown) {
      await onAlert('Extensiones', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const filteredSkills = useMemo(() => {
    const q = skillSearch.trim().toLowerCase();
    return skills.filter((s) => {
      if (skillCategoryFilter !== 'all' && s.category !== skillCategoryFilter) {
        return false;
      }
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.triggers.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [skills, skillCategoryFilter, skillSearch]);

  const filteredLearnings = useMemo(() => {
    if (learningFilter === 'all') return learnings;
    return learnings.filter((l) => l.state === learningFilter);
  }, [learnings, learningFilter]);

  const navItems: Array<{
    id: EngineeringSection;
    label: string;
    icon: React.ComponentType<{ size?: number; className?: string }>;
    badge?: string;
  }> = [
    {
      id: 'workflows',
      label: 'Workflows (15)',
      icon: Layers,
      badge: String(workflows.length),
    },
    {
      id: 'skills',
      label: 'Skills (24 cat.)',
      icon: Sparkles,
      badge: `${skills.filter((s) => s.status === 'active').length}/${skills.length}`,
    },
    {
      id: 'learning',
      label: 'Continuous Learning',
      icon: Cpu,
      badge: String(learnings.length),
    },
    {
      id: 'quality',
      label: 'Evaluación & Gates',
      icon: FlaskConical,
      badge: qualityReport ? qualityReport.overallStatus : undefined,
    },
    {
      id: 'security',
      label: 'Security Engine',
      icon: ShieldAlert,
      badge: securityReport ? `${securityReport.findings.length}` : undefined,
    },
    {
      id: 'isolation',
      label: 'Worktrees & Persistencia',
      icon: GitBranch,
      badge: persistenceHealth
        ? persistenceHealth.healthy
          ? 'OK'
          : 'WARN'
        : undefined,
    },
    {
      id: 'extensions',
      label: 'Extensiones',
      icon: Puzzle,
      badge: `${extensions.filter((e) => e.enabled).length}/${extensions.length}`,
    },
  ];

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      {/* Header Bar */}
      <div className="surface-panel flex flex-wrap items-center justify-between gap-3 border-b px-6 py-2.5">
        <div className="flex items-center gap-2.5">
          <ShieldCheck size={17} className="text-sky-400" />
          <div>
            <h2 className="text-[14px] font-semibold text-slate-100">
              MINATO ENGINEERING CORE
            </h2>
            <p className="text-[11px] text-slate-400">
              Proyecto activo:{' '}
              <span className="font-mono text-slate-300">
                {activeProjectPath || 'Sin proyecto seleccionado'}
              </span>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-0.5">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                  active
                    ? 'bg-indigo-500/25 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Icon size={13} />
                <span>{item.label}</span>
                {item.badge && (
                  <span className="rounded bg-slate-800 px-1.5 py-0.2 font-mono text-[10px] text-sky-300">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Main Content */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-7xl space-y-5">
          {/* 1. WORKFLOWS */}
          {section === 'workflows' && (
            <div className="space-y-4">
              <section className="surface-panel rounded-xl border p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-[260px] flex-1">
                    <label className="text-[11.5px] font-medium text-slate-300">
                      Objetivo del workflow de ingeniería
                    </label>
                    <input
                      type="text"
                      value={workflowObjective}
                      onChange={(e) => setWorkflowObjective(e.target.value)}
                      placeholder="Ej. Auditar seguridad, validar TypeScript/tests o planificar refactor de módulos..."
                      className="field-input mt-1 w-full text-[12.5px]"
                    />
                  </div>
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <label className="flex cursor-pointer items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3 py-1.5 text-[12px] text-slate-300">
                      <input
                        type="checkbox"
                        checked={wfSubprocessChecks}
                        onChange={(e) => setWfSubprocessChecks(e.target.checked)}
                        className="h-3.5 w-3.5 accent-sky-400"
                      />
                      Subprocesos reales (lint / tsc / test / build)
                    </label>
                    <label
                      className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-[12px] ${
                        wfAllowWrite
                          ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                          : 'border-[var(--border-hairline)] bg-[var(--bg-input)] text-slate-300'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={wfAllowWrite}
                        onChange={(e) => setWfAllowWrite(e.target.checked)}
                        className="h-3.5 w-3.5 accent-amber-400"
                      />
                      Autorizar modificación controlada
                    </label>
                    {wfAllowWrite && (
                      <label className="flex cursor-pointer items-center gap-2 rounded-md border border-indigo-500/35 bg-indigo-500/10 px-3 py-1.5 text-[12px] text-indigo-200">
                        <input
                          type="checkbox"
                          checked={wfUseWorktree}
                          onChange={(e) => setWfUseWorktree(e.target.checked)}
                          className="h-3.5 w-3.5 accent-indigo-400"
                        />
                        Aislar en Git Worktree
                      </label>
                    )}
                  </div>
                </div>
              </section>

              <section className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                {workflows.map((wf) => {
                  const isRunning = runningWorkflowId === wf.id;
                  return (
                    <div
                      key={wf.id}
                      className="surface-panel flex flex-col justify-between rounded-xl border p-4"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] font-semibold uppercase text-sky-300">
                            /{wf.id}
                          </span>
                          <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                            {wf.recommendedRoutingProfile}
                          </span>
                        </div>
                        <h3 className="mt-1 text-[13.5px] font-semibold text-slate-100">
                          {wf.name}
                        </h3>
                        <p className="mt-1 text-[12px] leading-relaxed text-slate-400">
                          {wf.description}
                        </p>
                        <div className="mt-2.5 flex flex-wrap gap-1">
                          {wf.phases.map((p) => (
                            <span
                              key={p}
                              className="rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-200"
                            >
                              {p}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="mt-3 flex items-center justify-between border-t border-[var(--border-hairline)] pt-2.5">
                        <span className="text-[11px] text-slate-500">
                          {wf.steps.length} paso(s) ·{' '}
                          {wf.mutatesFiles
                            ? wfAllowWrite
                              ? 'Escritura autorizada'
                              : 'Propuesta / Aprobación'
                            : 'Lectura/Análisis'}
                        </span>
                        <button
                          type="button"
                          disabled={Boolean(runningWorkflowId)}
                          onClick={() => handleRunWorkflow(wf.id)}
                          className="btn-base btn-primary py-1 text-[11.5px]"
                        >
                          {isRunning ? (
                            <Loader2 size={12} className="animate-spin" />
                          ) : (
                            <Play size={12} />
                          )}
                          {isRunning ? 'Ejecutando...' : 'Ejecutar'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </section>

              {workflowRuns.length > 0 && (
                <section className="surface-panel rounded-xl border p-4">
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="text-[13.5px] font-semibold text-slate-100">
                      Historial reciente de Workflows ({workflowRuns.length})
                    </h3>
                    <button
                      type="button"
                      onClick={loadWorkflows}
                      className="btn-base py-1 text-[11.5px]"
                    >
                      <RefreshCw size={12} />
                      Actualizar
                    </button>
                  </div>
                  <div className="space-y-2.5">
                    {workflowRuns.slice(0, 10).map((run) => (
                      <div
                        key={run.id}
                        className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-semibold text-sky-300">
                              /{run.workflowId}
                            </span>
                            <span className="text-slate-200">{run.objective}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            {run.status === 'running' && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleWorkflowControl(run.id, 'pause')}
                                  className="btn-base px-2 py-0.5 text-[11px]"
                                >
                                  <Pause size={11} />
                                  Pausar
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleWorkflowControl(run.id, 'cancel')}
                                  className="btn-base btn-danger px-2 py-0.5 text-[11px]"
                                >
                                  <Square size={11} />
                                  Cancelar
                                </button>
                              </>
                            )}
                            {run.status === 'paused' && (
                              <button
                                type="button"
                                onClick={() => handleWorkflowControl(run.id, 'resume')}
                                className="btn-base px-2 py-0.5 text-[11px] text-emerald-300"
                              >
                                <Play size={11} />
                                Reanudar
                              </button>
                            )}
                            <span
                              className={`font-mono text-[11px] ${
                                run.status === 'completed'
                                  ? 'text-emerald-400'
                                  : run.status === 'failed'
                                    ? 'text-rose-400'
                                    : 'text-amber-300'
                              }`}
                            >
                              {run.status}
                            </span>
                          </div>
                        </div>
                        {run.artifactSummary && (
                          <div className="mt-1 text-[11.5px] text-slate-300">
                            {run.artifactSummary}
                          </div>
                        )}
                        <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-slate-400">
                          <span>Fase: {run.currentPhase}</span>
                          {run.approvalState && (
                            <span>· Aprobación: {run.approvalState}</span>
                          )}
                          {run.qualityGateReportId && (
                            <span className="text-sky-300">
                              · Gate: {run.qualityGateReportId}
                            </span>
                          )}
                          {run.touchedFiles && run.touchedFiles.length > 0 && (
                            <span className="text-emerald-300">
                              · Tocados ({run.touchedFiles.length}): {run.touchedFiles.join(', ')}
                            </span>
                          )}
                        </div>
                        {run.steps.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {run.steps.map((st) => (
                              <span
                                key={st.stepId}
                                title={st.summary}
                                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                                  st.status === 'completed'
                                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                                    : st.status === 'failed'
                                      ? 'border-rose-500/30 bg-rose-500/10 text-rose-300'
                                      : 'border-slate-700 bg-slate-900 text-slate-400'
                                }`}
                              >
                                {st.title}: {st.status}
                              </span>
                            ))}
                          </div>
                        )}
                        {run.preparedChanges && run.preparedChanges.length > 0 && (
                          <div className="mt-2 space-y-1 border-t border-slate-800 pt-1.5">
                            <div className="text-[11px] font-medium text-sky-300">
                              Cambios preparados / parche SHA-256 ({run.preparedChanges.length})
                            </div>
                            {run.preparedChanges.slice(0, 3).map((pc, idx) => (
                              <details
                                key={`${pc.path}-${idx}`}
                                className="rounded border border-slate-800 bg-slate-950/70 px-2 py-1"
                              >
                                <summary className="cursor-pointer font-mono text-[10.5px] text-slate-200">
                                  [{pc.action}] {pc.path} ·{' '}
                                  <span
                                    className={
                                      pc.applied ? 'text-emerald-300' : 'text-amber-300'
                                    }
                                  >
                                    {pc.applied ? 'aplicado' : 'staged'}
                                  </span>
                                  {pc.patchHash ? ` · ${pc.patchHash.slice(0, 10)}` : ''}
                                </summary>
                                <pre className="mt-1 max-h-36 overflow-auto font-mono text-[10px] text-slate-400">
                                  {pc.diff}
                                </pre>
                              </details>
                            ))}
                          </div>
                        )}
                        {run.logs.length > 0 && (
                          <div className="mt-2 max-h-28 space-y-0.5 overflow-y-auto border-t border-slate-800 pt-1.5 font-mono text-[10.5px] text-slate-400">
                            {run.logs.map((l, idx) => (
                              <div key={idx}>{l}</div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}

          {/* 2. SKILLS */}
          {section === 'skills' && (
            <div className="space-y-4">
              <section className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={skillSearch}
                    onChange={(e) => setSkillSearch(e.target.value)}
                    placeholder="Buscar skill por nombre o trigger..."
                    className="field-input w-64 text-[12px]"
                  />
                  <select
                    value={skillCategoryFilter}
                    onChange={(e) => setSkillCategoryFilter(e.target.value)}
                    className="field-input text-[12px]"
                  >
                    <option value="all">Todas las categorías ({categories.length})</option>
                    {categories.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowNewSkillForm((v) => !v)}
                    className="btn-base btn-primary py-1.5 text-[12px]"
                  >
                    <Plus size={13} />
                    Nueva Skill
                  </button>
                  <button
                    type="button"
                    onClick={handleExportSkills}
                    className="btn-base py-1.5 text-[12px]"
                  >
                    <Download size={13} />
                    Exportar JSON
                  </button>
                  <label className="btn-base cursor-pointer py-1.5 text-[12px]">
                    <Upload size={13} />
                    Importar JSON
                    <input
                      type="file"
                      accept=".json,application/json"
                      className="hidden"
                      onChange={handleImportSkillsFile}
                    />
                  </label>
                </div>
              </section>

              {showNewSkillForm && (
                <form
                  onSubmit={handleCreateSkill}
                  className="surface-panel space-y-3 rounded-xl border border-sky-500/35 p-4 text-[12px]"
                >
                  <h3 className="text-[13.5px] font-semibold text-slate-100">
                    Registrar Skill de Ingeniería
                  </h3>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <input
                      required
                      type="text"
                      value={newSkillName}
                      onChange={(e) => setNewSkillName(e.target.value)}
                      placeholder="Nombre (ej. OWASP API Hardening)"
                      className="field-input"
                    />
                    <select
                      value={newSkillCategory}
                      onChange={(e) =>
                        setNewSkillCategory(e.target.value as SkillCategory)
                      }
                      className="field-input"
                    >
                      {categories.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    required
                    type="text"
                    value={newSkillDescription}
                    onChange={(e) => setNewSkillDescription(e.target.value)}
                    placeholder="Descripción corta..."
                    className="field-input w-full"
                  />
                  <input
                    type="text"
                    value={newSkillTriggers}
                    onChange={(e) => setNewSkillTriggers(e.target.value)}
                    placeholder="Triggers separados por coma (ej. auth, jwt, rate limit)"
                    className="field-input w-full"
                  />
                  <textarea
                    required
                    rows={3}
                    value={newSkillInstructions}
                    onChange={(e) => setNewSkillInstructions(e.target.value)}
                    placeholder="Instrucciones técnicas accionables que se inyectarán selectivamente..."
                    className="field-input w-full"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowNewSkillForm(false)}
                      className="btn-base"
                    >
                      Cancelar
                    </button>
                    <button type="submit" className="btn-base btn-primary">
                      Guardar Skill
                    </button>
                  </div>
                </form>
              )}

              <section className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {filteredSkills.map((sk) => (
                  <div
                    key={sk.id}
                    className="surface-panel flex flex-col justify-between rounded-xl border p-4 text-[12px]"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-slate-100">
                              {sk.name}
                            </span>
                            <span className="rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-200">
                              {sk.category}
                            </span>
                            <span className="font-mono text-[10.5px] text-slate-500">
                              v{sk.version}
                            </span>
                          </div>
                          <p className="mt-1 text-slate-400">{sk.description}</p>
                        </div>
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                            sk.status === 'active'
                              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                              : sk.status === 'inactive'
                                ? 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                                : 'border-slate-700 bg-slate-900 text-slate-500'
                          }`}
                        >
                          {sk.status}
                        </span>
                      </div>

                      <div className="mt-2 flex flex-wrap gap-1">
                        {sk.triggers.slice(0, 6).map((t) => (
                          <span
                            key={t}
                            className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400"
                          >
                            #{t}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5 text-[11px]">
                      <div className="font-mono text-slate-500">
                        Usos: {sk.usageCount}
                        {sk.lastTestResult && (
                          <span
                            className={`ml-2 ${
                              sk.lastTestResult.passed ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            · Self-test: {sk.lastTestResult.passed ? 'PASS' : 'FAIL'}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleTestSkill(sk)}
                          className="btn-base px-2 py-0.5 text-[11px]"
                        >
                          Self-Test
                        </button>
                        <select
                          value={sk.status}
                          onChange={(e) =>
                            handleToggleSkillStatus(
                              sk,
                              e.target.value as 'active' | 'inactive' | 'deprecated'
                            )
                          }
                          aria-label={`Estado de ${sk.name}`}
                          className="field-input py-0.5 text-[11px]"
                        >
                          <option value="active">Activa</option>
                          <option value="inactive">Inactiva</option>
                          <option value="deprecated">Deprecada</option>
                        </select>
                      </div>
                    </div>
                  </div>
                ))}
              </section>
            </div>
          )}

          {/* 3. CONTINUOUS LEARNING */}
          {section === 'learning' && (
            <div className="space-y-4">
              <section className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    ['all', 'Candidate', 'Evaluating', 'Approved', 'Rejected', 'Deprecated'] as const
                  ).map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setLearningFilter(st)}
                      className={`rounded-md border px-2.5 py-1 text-[11.5px] font-medium ${
                        learningFilter === st
                          ? 'border-sky-500/45 bg-sky-500/15 text-sky-200'
                          : 'border-[var(--border-hairline)] bg-[var(--bg-input)] text-slate-400'
                      }`}
                    >
                      {st === 'all' ? 'Todos' : st}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setShowNewLearningForm((v) => !v)}
                  className="btn-base btn-primary py-1.5 text-[12px]"
                >
                  <Plus size={13} />
                  Registrar candidato
                </button>
              </section>

              {showNewLearningForm && (
                <form
                  onSubmit={handleRecordLearning}
                  className="surface-panel space-y-3 rounded-xl border border-sky-500/35 p-4 text-[12px]"
                >
                  <h3 className="text-[13.5px] font-semibold text-slate-100">
                    Nuevo Aprendizaje Candidato (flujo obligatorio de evaluación)
                  </h3>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <input
                      required
                      type="text"
                      value={newLearningTitle}
                      onChange={(e) => setNewLearningTitle(e.target.value)}
                      placeholder="Título breve del patrón..."
                      className="field-input"
                    />
                    <input
                      required
                      type="text"
                      value={newLearningTrigger}
                      onChange={(e) => setNewLearningTrigger(e.target.value)}
                      placeholder="Trigger / señal de error o contexto..."
                      className="field-input"
                    />
                  </div>
                  <textarea
                    required
                    rows={2}
                    value={newLearningPattern}
                    onChange={(e) => setNewLearningPattern(e.target.value)}
                    placeholder="Patrón recurrente observado..."
                    className="field-input w-full"
                  />
                  <textarea
                    required
                    rows={2}
                    value={newLearningAction}
                    onChange={(e) => setNewLearningAction(e.target.value)}
                    placeholder="Acción recomendada verificada..."
                    className="field-input w-full"
                  />
                  <textarea
                    required
                    rows={2}
                    value={newLearningEvidence}
                    onChange={(e) => setNewLearningEvidence(e.target.value)}
                    placeholder="Evidencia observada (una línea por referencia)..."
                    className="field-input w-full"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowNewLearningForm(false)}
                      className="btn-base"
                    >
                      Cancelar
                    </button>
                    <button type="submit" className="btn-base btn-primary">
                      Guardar candidato
                    </button>
                  </div>
                </form>
              )}

              {filteredLearnings.length === 0 ? (
                <div className="surface-panel rounded-xl border border-dashed p-8 text-center text-[12.5px] text-slate-400">
                  No hay aprendizajes registrados en este estado. Se capturan automáticamente al finalizar ejecuciones o reparaciones del supervisor, o manualmente arriba.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {filteredLearnings.map((l) => (
                    <div
                      key={l.id}
                      className="surface-panel rounded-xl border p-4 text-[12px]"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-slate-100">
                              {l.title}
                            </span>
                            <span
                              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${LEARNING_BADGE[l.state]}`}
                            >
                              {l.state}
                            </span>
                            <span className="font-mono text-[11px] text-slate-400">
                              Confianza: {(l.confidence * 100).toFixed(0)}% · Frecuencia: {l.frequency}x
                            </span>
                          </div>
                          <p className="mt-1 text-slate-300">{l.pattern}</p>
                          <p className="mt-1 text-sky-300">
                            Acción recomendada: {l.recommendedAction}
                          </p>
                          <div className="mt-1.5 text-[11px] text-slate-400">
                            Evidencia: {l.evidence.join(' | ')}
                          </div>
                          {l.evaluationNotes && (
                            <div className="mt-1 text-[11px] text-amber-300">
                              Evaluación: {l.evaluationNotes}
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {(l.state === 'Candidate' || l.state === 'Evaluating') && (
                            <>
                              <button
                                type="button"
                                onClick={() => handleLearningAction(l, 'evaluate')}
                                className="btn-base px-2 py-1 text-[11px]"
                              >
                                Evaluar
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  handleLearningAction(l, 'approve', 'project')
                                }
                                className="btn-base px-2 py-1 text-[11px] text-emerald-300"
                              >
                                Promover a Proyecto
                              </button>
                              <button
                                type="button"
                                onClick={() => handleLearningAction(l, 'reject')}
                                className="btn-base btn-danger px-2 py-1 text-[11px]"
                              >
                                Rechazar
                              </button>
                            </>
                          )}
                          {l.state === 'Approved' && (
                            <button
                              type="button"
                              onClick={() => handleLearningAction(l, 'revert')}
                              className="btn-base btn-danger px-2 py-1 text-[11px]"
                            >
                              <RotateCcw size={11} />
                              Revertir promoción
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 4. EVALUATIONS & QUALITY GATES */}
          {section === 'quality' && (
            <div className="space-y-5">
              {/* Quality Gates 10-check runner */}
              <section className="surface-panel rounded-xl border p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-[14px] font-semibold text-slate-100">
                      Quality Gates (10 verificaciones reales del proyecto)
                    </h3>
                    <p className="text-[11.5px] text-slate-400">
                      Nunca se marcan checks como aprobados sin herramienta real: lo no configurado aparece como NOT_AVAILABLE o SKIPPED.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="flex cursor-pointer items-center gap-2 text-[12px] text-slate-300">
                      <input
                        type="checkbox"
                        checked={gateSubprocessChecks}
                        onChange={(e) => setGateSubprocessChecks(e.target.checked)}
                        className="h-3.5 w-3.5 accent-sky-400"
                      />
                      Ejecutar lint/tsc/tests/build reales
                    </label>
                    <button
                      type="button"
                      disabled={runningGates}
                      onClick={handleRunQualityGates}
                      className="btn-base btn-primary py-1.5 text-[12px]"
                    >
                      {runningGates ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <CheckCircle2 size={13} />
                      )}
                      {runningGates ? 'Verificando...' : 'Ejecutar Quality Gates'}
                    </button>
                  </div>
                </div>

                {qualityReport && (
                  <div className="mt-4 space-y-2.5">
                    <div className="flex items-center justify-between text-[12px]">
                      <span className="font-mono text-slate-400">
                        Reporte: {qualityReport.id} · {qualityReport.projectPath}
                      </span>
                      <span
                        className={`rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                          qualityReport.overallStatus === 'PASS'
                            ? GATE_BADGE.PASS
                            : qualityReport.overallStatus === 'FAIL'
                              ? GATE_BADGE.FAIL
                              : GATE_BADGE.WARNING
                        }`}
                      >
                        Estado global: {qualityReport.overallStatus}
                      </span>
                    </div>
                    <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                      {qualityReport.checks.map((chk) => (
                        <div
                          key={chk.key}
                          className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-slate-100">
                              {chk.label}
                            </span>
                            <span
                              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${GATE_BADGE[chk.status]}`}
                            >
                              {chk.status}
                            </span>
                          </div>
                          <div className="mt-1 text-[11.5px] text-slate-300">
                            {chk.summary}
                          </div>
                          <div className="mt-1 font-mono text-[10.5px] text-slate-500">
                            {chk.toolUsed}
                            {chk.command ? ` (${chk.command})` : ''} · {chk.durationMs}ms
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>

              {/* Evaluation Harness & Benchmarks */}
              <section className="surface-panel rounded-xl border p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-[14px] font-semibold text-slate-100">
                      Evaluation & Benchmark Harness
                    </h3>
                    <p className="text-[11.5px] text-slate-400">
                      Benchmarks deterministas con detección de regresiones contra baseline histórico y reporte honesto de tokens/costo.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={runningEvals}
                    onClick={handleRunEvalSuite}
                    className="btn-base btn-primary py-1.5 text-[12px]"
                  >
                    {runningEvals ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <FlaskConical size={13} />
                    )}
                    {runningEvals ? 'Evaluando...' : 'Ejecutar Suite Integrada'}
                  </button>
                </div>

                {evalComparison.length > 0 && (
                  <div className="mt-4 overflow-x-auto">
                    <table className="w-full text-left text-[12px]">
                      <thead>
                        <tr className="border-b border-[var(--border-hairline)] text-[11px] text-slate-400">
                          <th className="py-2 pr-3">Sujeto</th>
                          <th className="py-2 pr-3">Tipo</th>
                          <th className="py-2 pr-3">Ejecuciones</th>
                          <th className="py-2 pr-3">Score Promedio</th>
                          <th className="py-2 pr-3">Último Score</th>
                          <th className="py-2 pr-3">Pass Rate</th>
                          <th className="py-2">Regresiones</th>
                        </tr>
                      </thead>
                      <tbody>
                        {evalComparison.map((row) => (
                          <tr
                            key={`${row.subjectType}-${row.subjectId}`}
                            className="border-b border-slate-800/70 font-mono text-[11.5px]"
                          >
                            <td className="py-2 pr-3 font-sans font-semibold text-slate-200">
                              {row.subjectId}
                            </td>
                            <td className="py-2 pr-3 text-slate-400">
                              {row.subjectType}
                            </td>
                            <td className="py-2 pr-3">{row.runs}</td>
                            <td className="py-2 pr-3 text-sky-300">
                              {(row.avgScore * 100).toFixed(0)}%
                            </td>
                            <td className="py-2 pr-3">
                              {(row.latestScore * 100).toFixed(0)}%
                            </td>
                            <td className="py-2 pr-3 text-emerald-300">
                              {row.passRatePct}%
                            </td>
                            <td className="py-2">
                              <span
                                className={
                                  row.regressionCount > 0
                                    ? 'text-rose-400'
                                    : 'text-slate-500'
                                }
                              >
                                {row.regressionCount}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {evalRuns.length > 0 && (
                  <div className="mt-4 space-y-2">
                    {evalRuns.slice(0, 6).map((er) => (
                      <div
                        key={er.id}
                        className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-slate-100">
                            {er.benchmarkName} ({er.subjectId})
                          </span>
                          <div className="flex items-center gap-2 font-mono text-[11px]">
                            <span
                              className={
                                er.passed ? 'text-emerald-400' : 'text-rose-400'
                              }
                            >
                              {(er.overallScore * 100).toFixed(1)}% ·{' '}
                              {er.passed ? 'PASS' : 'FAIL'}
                            </span>
                            {er.regressionDetected && (
                              <span className="rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-rose-300">
                                Regresión vs baseline
                              </span>
                            )}
                            <span className="text-slate-500">
                              Costo: {er.costBasis}
                            </span>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* 5. SECURITY ENGINE */}
          {section === 'security' && (
            <div className="space-y-4">
              <section className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
                <div>
                  <h3 className="text-[14px] font-semibold text-slate-100">
                    Security Engine (AgentShield Architecture)
                  </h3>
                  <p className="text-[11.5px] text-slate-400">
                    Escanea código fuente, configuración de agentes, permisos, scripts de package.json y secretos expuestos sin modificar archivos.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={runningAudit}
                  onClick={handleRunSecurityAudit}
                  className="btn-base btn-primary py-1.5 text-[12px]"
                >
                  {runningAudit ? (
                    <Loader2 size={13} className="animate-spin" />
                  ) : (
                    <ShieldAlert size={13} />
                  )}
                  {runningAudit ? 'Auditando...' : 'Ejecutar Auditoría de Seguridad'}
                </button>
              </section>

              {securityReport && (
                <>
                  <section className="grid grid-cols-2 gap-3 sm:grid-cols-6">
                    <div className="surface-panel rounded-lg border p-3">
                      <div className="text-[11px] text-slate-400">Risk Score</div>
                      <div className="mt-1 font-mono text-[20px] font-bold text-slate-100">
                        {securityReport.riskScore}/100
                      </div>
                    </div>
                    <div className="surface-panel rounded-lg border p-3">
                      <div className="text-[11px] text-slate-400">Archivos / Agentes</div>
                      <div className="mt-1 font-mono text-[16px] font-bold text-slate-200">
                        {securityReport.scannedFiles} / {securityReport.scannedAgents}
                      </div>
                    </div>
                    {(['critical', 'high', 'medium', 'low'] as const).map((sev) => (
                      <div key={sev} className="surface-panel rounded-lg border p-3">
                        <div className="text-[11px] uppercase text-slate-400">
                          {sev}
                        </div>
                        <div className="mt-1 font-mono text-[20px] font-bold text-slate-100">
                          {securityReport.countsBySeverity[sev]}
                        </div>
                      </div>
                    ))}
                  </section>

                  <section className="surface-panel space-y-2.5 rounded-xl border p-4">
                    <h4 className="text-[13px] font-semibold text-slate-200">
                      Hallazgos detectados ({securityReport.findings.length})
                    </h4>
                    {securityReport.findings.length === 0 ? (
                      <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4 text-[12.5px] text-emerald-200">
                        No se detectaron hallazgos de riesgo estático en los archivos analizados.
                      </div>
                    ) : (
                      securityReport.findings.map((f) => (
                        <div
                          key={f.id}
                          className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase ${SEVERITY_BADGE[f.severity]}`}
                              >
                                {f.severity}
                              </span>
                              <span className="font-semibold text-slate-100">
                                {f.title}
                              </span>
                              <span className="font-mono text-[11px] text-sky-300">
                                {f.file}:{f.line}
                              </span>
                            </div>
                            <span className="font-mono text-[10.5px] text-slate-400">
                              {f.category} · conf: {f.confidence}
                            </span>
                          </div>
                          <div className="mt-1.5 rounded bg-slate-950/70 px-2.5 py-1.5 font-mono text-[11px] text-slate-300">
                            {f.evidence}
                          </div>
                          <div className="mt-1.5 text-[11.5px] text-slate-400">
                            <strong>Impacto:</strong> {f.impact}
                          </div>
                          <div className="mt-1 text-[11.5px] text-emerald-300">
                            <strong>Recomendación:</strong> {f.recommendation}
                          </div>
                        </div>
                      ))
                    )}

                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-[11.5px] text-amber-200">
                      <div className="mb-1 font-semibold">Limitaciones honestas del análisis:</div>
                      <ul className="list-inside list-disc space-y-0.5 text-amber-200/90">
                        {securityReport.limitations.map((lim, i) => (
                          <li key={i}>{lim}</li>
                        ))}
                      </ul>
                    </div>
                  </section>
                </>
              )}
            </div>
          )}

          {/* 6. WORKTREES & VERSIONED PERSISTENCE */}
          {section === 'isolation' && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              {/* Git Worktree Isolation */}
              <section className="surface-panel space-y-3 rounded-xl border p-4 text-[12px]">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <FolderGit2 size={15} className="text-sky-400" />
                    <h3 className="text-[13.5px] font-semibold text-slate-100">
                      Aislamiento de Workspace (Git Worktree)
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={loadWorktreesAndHealth}
                    className="btn-base px-2 py-1 text-[11px]"
                  >
                    <RefreshCw size={11} />
                  </button>
                </div>

                {worktreeAvailability && (
                  <div
                    className={`rounded-lg border p-3 ${
                      worktreeAvailability.available
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                        : 'border-amber-500/30 bg-amber-500/10 text-amber-200'
                    }`}
                  >
                    <div className="font-mono text-[11px] font-semibold">
                      Modo: {worktreeAvailability.mode}
                    </div>
                    <div className="mt-1 text-[11.5px]">
                      {worktreeAvailability.reason}
                    </div>
                  </div>
                )}

                <div className="flex gap-2">
                  <input
                    type="text"
                    value={worktreeTaskLabel}
                    onChange={(e) => setWorktreeTaskLabel(e.target.value)}
                    placeholder="Etiqueta de rama aislada..."
                    className="field-input flex-1"
                  />
                  <button
                    type="button"
                    disabled={busyAction || !worktreeAvailability?.available}
                    onClick={handleCreateWorktree}
                    className="btn-base btn-primary"
                  >
                    Crear Worktree
                  </button>
                </div>

                {worktrees.length > 0 && (
                  <div className="space-y-2">
                    {worktrees.map((wt) => (
                      <div
                        key={wt.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11.5px] text-sky-300">
                            <span className="truncate">{wt.branchName || wt.worktreePath}</span>
                            {wt.isMain && (
                              <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[9.5px] text-slate-300">
                                main
                              </span>
                            )}
                            {wt.dirty && (
                              <span className="rounded border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 text-[9.5px] text-amber-300">
                                dirty
                              </span>
                            )}
                          </div>
                          <div className="truncate text-[11px] text-slate-400">
                            {wt.worktreePath} · {wt.status}
                            {wt.head ? ` · ${wt.head.slice(0, 7)}` : ''}
                          </div>
                        </div>
                        {wt.status === 'active' && !wt.isMain && (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => handleDiffWorktree(wt)}
                              className="btn-base px-2 py-1 text-[11px] text-sky-300"
                            >
                              <FileCode2 size={11} />
                              Diff
                            </button>
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => handleMergeWorktree(wt)}
                              className="btn-base px-2 py-1 text-[11px] text-emerald-300"
                            >
                              <GitMerge size={11} />
                              Merge
                            </button>
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => handleCleanupWorktree(wt.worktreePath)}
                              className="btn-base btn-danger px-2 py-1 text-[11px]"
                            >
                              Limpiar
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {worktreeDiff && (
                  <div className="rounded-lg border border-sky-500/30 bg-slate-950/70 p-3">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="font-mono text-[11.5px] font-semibold text-sky-300">
                        Diff Worktree: {worktreeDiff.branchName} · Commits ahead:{' '}
                        {worktreeDiff.aheadCommits} · Archivos:{' '}
                        {worktreeDiff.changedFiles.length}
                      </span>
                      <button
                        type="button"
                        onClick={() => setWorktreeDiff(null)}
                        className="text-[11px] text-slate-400 hover:text-slate-200"
                      >
                        Cerrar
                      </button>
                    </div>
                    <pre className="max-h-52 overflow-auto font-mono text-[10.5px] text-slate-300">
                      {worktreeDiff.diff || 'Sin cambios respecto a la rama base.'}
                    </pre>
                  </div>
                )}
              </section>

              {/* Versioned Persistence & Rollback */}
              <section className="surface-panel space-y-3 rounded-xl border p-4 text-[12px]">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Archive size={15} className="text-indigo-400" />
                    <h3 className="text-[13.5px] font-semibold text-slate-100">
                      Persistencia Versionada, Checksums y Rollback
                    </h3>
                  </div>
                  {persistenceHealth && (
                    <span
                      className={`rounded border px-2 py-0.5 font-mono text-[10.5px] ${
                        persistenceHealth.healthy
                          ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                          : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                      }`}
                    >
                      {persistenceHealth.healthy ? 'Integridad OK' : 'Corrupción detectada'}
                    </span>
                  )}
                </div>

                {persistenceHealth && (
                  <>
                    <div className="space-y-1.5">
                      {persistenceHealth.stores.map((s) => (
                        <div
                          key={s.storeName}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3 py-2"
                        >
                          <div>
                            <span className="font-mono font-semibold text-slate-200">
                              {s.storeName}.v{s.schemaVersion}.json
                            </span>
                            <span className="ml-2 text-[11px] text-slate-400">
                              ({s.exists ? 'activo' : 'pendiente'} · v{s.expectedVersion})
                            </span>
                          </div>
                          <div className="flex items-center gap-2">
                            <span
                              className={`font-mono text-[10.5px] ${
                                s.checksumValid ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              SHA-256: {s.checksumValid ? 'válido' : 'inválido'}
                            </span>
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => handleCreateBackup(s.storeName)}
                              className="btn-base px-2 py-0.5 text-[11px]"
                            >
                              Checkpoint
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="border-t border-[var(--border-hairline)] pt-3">
                      <h4 className="mb-2 text-[12px] font-semibold text-slate-300">
                        Backups automáticos y manuales ({persistenceHealth.backups.length})
                      </h4>
                      {persistenceHealth.backups.length === 0 ? (
                        <div className="text-[11.5px] text-slate-500">
                          Aún no hay backups creados. Usa "Checkpoint" arriba para crear uno verificable.
                        </div>
                      ) : (
                        <div className="max-h-52 space-y-1.5 overflow-y-auto">
                          {persistenceHealth.backups.slice(0, 12).map((b) => (
                            <div
                              key={b.id}
                              className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-slate-950/60 px-2.5 py-1.5"
                            >
                              <div className="min-w-0">
                                <div className="truncate font-mono text-[11px] text-slate-200">
                                  {b.id}
                                </div>
                                <div className="font-mono text-[10px] text-slate-500">
                                  {b.storeName} · v{b.schemaVersion} · {b.sizeBytes}B ·{' '}
                                  {new Date(b.createdAt).toLocaleString()}
                                </div>
                              </div>
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => handleRollbackBackup(b.id)}
                                className="btn-base px-2 py-0.5 text-[11px] text-amber-300"
                              >
                                <RotateCcw size={11} />
                                Restaurar
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </section>
            </div>
          )}

          {/* 7. FORMAL EXTENSION & REAL MCP CONNECTORS */}
          {section === 'extensions' && (
            <div className="space-y-4">
              {/* Real JSON-RPC 2.0 MCP Client Panel */}
              <section className="surface-panel space-y-3 rounded-xl border p-4 text-[12px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="flex items-center gap-2 text-[13.5px] font-semibold text-slate-100">
                      <Plug size={14} className="text-cyan-400" />
                      Conectores MCP Reales (JSON-RPC 2.0 · {mcpServers.length})
                    </h3>
                    <p className="mt-0.5 text-[11.5px] text-slate-400">
                      Conexión real HTTP/SSE con descubrimiento de tools y resources, credenciales cifradas AES-256-GCM y aprobación explícita para tools mutantes.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={loadMcp}
                      className="btn-base px-2.5 py-1.5 text-[11.5px]"
                    >
                      <RefreshCw size={12} />
                      Actualizar
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowNewMcpForm((v) => !v)}
                      className="btn-base btn-primary text-[11.5px]"
                    >
                      <Plus size={12} />
                      Añadir servidor MCP
                    </button>
                  </div>
                </div>

                {showNewMcpForm && (
                  <form
                    onSubmit={handleSaveMcpServer}
                    className="grid grid-cols-1 gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 md:grid-cols-2"
                  >
                    <input
                      type="text"
                      value={mcpName}
                      onChange={(e) => setMcpName(e.target.value)}
                      placeholder="Nombre (ej. GitHub MCP / Docs MCP)"
                      className="field-input text-[12px]"
                    />
                    <input
                      type="url"
                      value={mcpEndpointUrl}
                      onChange={(e) => setMcpEndpointUrl(e.target.value)}
                      placeholder="https://mcp.ejemplo.com/rpc"
                      className="field-input font-mono text-[12px]"
                    />
                    <select
                      value={mcpTransport}
                      onChange={(e) =>
                        setMcpTransport(
                          e.target.value as 'streamable_http' | 'sse_http'
                        )
                      }
                      className="field-input text-[12px]"
                    >
                      <option value="streamable_http">Streamable HTTP</option>
                      <option value="sse_http">SSE + HTTP</option>
                    </select>
                    <input
                      type="password"
                      value={mcpBearerToken}
                      onChange={(e) => setMcpBearerToken(e.target.value)}
                      placeholder="Bearer token (opcional, cifrado en servidor)"
                      autoComplete="off"
                      className="field-input font-mono text-[12px]"
                    />
                    <div className="flex justify-end gap-2 md:col-span-2">
                      <button
                        type="button"
                        onClick={() => setShowNewMcpForm(false)}
                        className="btn-base px-3 py-1 text-[11.5px]"
                      >
                        Cancelar
                      </button>
                      <button
                        type="submit"
                        disabled={
                          busyAction || !mcpName.trim() || !mcpEndpointUrl.trim()
                        }
                        className="btn-base btn-primary text-[11.5px]"
                      >
                        Guardar servidor MCP
                      </button>
                    </div>
                  </form>
                )}

                {mcpServers.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-800 p-4 text-center text-[11.5px] text-slate-500">
                    No hay servidores MCP registrados todavía para esta cuenta.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] text-slate-400">
                        Argumentos JSON para invocación de tool:
                      </span>
                      <input
                        type="text"
                        value={mcpToolArgsJson}
                        onChange={(e) => setMcpToolArgsJson(e.target.value)}
                        className="field-input min-w-[240px] flex-1 py-1 font-mono text-[11px]"
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      {mcpServers.map((srv) => (
                        <div
                          key={srv.id}
                          className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="font-semibold text-slate-100">
                                {srv.name}
                              </div>
                              <div className="truncate font-mono text-[10.5px] text-slate-400">
                                {srv.endpointUrl}
                              </div>
                            </div>
                            <span
                              className={`shrink-0 rounded border px-2 py-0.5 text-[10px] ${
                                srv.status === 'connected'
                                  ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                                  : srv.status === 'error'
                                    ? 'border-rose-500/35 bg-rose-500/15 text-rose-300'
                                    : 'border-slate-700 bg-slate-900 text-slate-400'
                              }`}
                            >
                              {srv.status}
                            </span>
                          </div>

                          {srv.lastError && (
                            <div className="text-[11px] text-rose-300">
                              {srv.lastError}
                            </div>
                          )}

                          <div className="flex flex-wrap gap-1.5">
                            {srv.status === 'connected' ? (
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => handleDisconnectMcp(srv)}
                                className="btn-base px-2 py-1 text-[11px]"
                              >
                                Desconectar
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => handleConnectMcp(srv)}
                                className="btn-base btn-primary px-2 py-1 text-[11px]"
                              >
                                Conectar
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => handleDeleteMcp(srv)}
                              className="btn-base btn-danger px-2 py-1 text-[11px]"
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>

                          {srv.tools.length > 0 && (
                            <div className="space-y-1 border-t border-slate-800 pt-2">
                              <div className="text-[10.5px] font-semibold text-slate-300">
                                Tools ({srv.tools.length}):
                              </div>
                              <div className="flex flex-wrap gap-1">
                                {srv.tools.map((t) => (
                                  <button
                                    key={t.name}
                                    type="button"
                                    disabled={busyAction || srv.status !== 'connected'}
                                    onClick={() => handleCallMcpTool(srv, t)}
                                    title={t.description || t.name}
                                    className={`rounded border px-2 py-0.5 font-mono text-[10px] ${
                                      t.readOnly
                                        ? 'border-sky-500/35 bg-sky-500/10 text-sky-200 hover:bg-sky-500/20'
                                        : 'border-amber-500/35 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20'
                                    }`}
                                  >
                                    {t.name} ({t.readOnly ? 'RO' : 'RW'})
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}

                          {srv.resources.length > 0 && (
                            <div className="space-y-1 border-t border-slate-800 pt-2">
                              <div className="text-[10.5px] font-semibold text-slate-300">
                                Resources ({srv.resources.length}):
                              </div>
                              <div className="flex flex-wrap gap-1">
                                {srv.resources.map((r) => (
                                  <button
                                    key={r.uri}
                                    type="button"
                                    disabled={busyAction || srv.status !== 'connected'}
                                    onClick={() => handleReadMcpResource(srv, r.uri)}
                                    className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] text-slate-300 hover:border-cyan-500/40"
                                  >
                                    {r.name}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {mcpOutput && (
                  <pre className="max-h-56 overflow-y-auto rounded border border-slate-800 bg-[var(--bg-input)] p-2.5 font-mono text-[11px] text-slate-200 whitespace-pre-wrap">
                    {mcpOutput}
                  </pre>
                )}

                {mcpActivity.length > 0 && (
                  <details className="rounded border border-slate-800 p-2">
                    <summary className="cursor-pointer text-[11px] font-semibold text-slate-300">
                      Actividad MCP reciente ({mcpActivity.length})
                    </summary>
                    <div className="mt-2 max-h-40 space-y-1 overflow-y-auto font-mono text-[10.5px]">
                      {mcpActivity.slice(0, 15).map((act) => (
                        <div key={act.id} className="text-slate-400">
                          [{act.ok ? 'OK' : 'ERR'}] {act.serverName} · {act.action} ·{' '}
                          {act.detail} ({act.durationMs}ms)
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </section>

              <section className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 text-[12px]">
                <div>
                  <h3 className="text-[13.5px] font-semibold text-slate-100">
                    Registro Formal de Extensiones y Conectores ({extensions.length})
                  </h3>
                  <p className="mt-0.5 text-[11.5px] text-slate-400">
                    Manifiestos declarativos validados con versión semver, permisos explícitos y almacenamiento SHA-256 sin acceso cruzado entre usuarios.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={loadExtensions}
                    className="btn-base px-2.5 py-1.5 text-[11.5px]"
                  >
                    <RefreshCw size={12} />
                    Actualizar
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowNewExtForm((v) => !v)}
                    className="btn-base btn-primary text-[11.5px]"
                  >
                    <Plus size={12} />
                    Registrar manifiesto
                  </button>
                </div>
              </section>

              {showNewExtForm && (
                <section className="surface-panel space-y-3 rounded-xl border p-4 text-[12px]">
                  <div className="font-semibold text-slate-200">
                    Registrar Manifiesto de Extensión (JSON validado)
                  </div>
                  <textarea
                    value={extManifestJson}
                    onChange={(e) => setExtManifestJson(e.target.value)}
                    rows={11}
                    className="field-input w-full font-mono text-[11.5px]"
                    spellCheck={false}
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowNewExtForm(false)}
                      className="btn-base px-3 py-1.5 text-[11.5px]"
                    >
                      Cancelar
                    </button>
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={handleRegisterExtension}
                      className="btn-base btn-primary text-[11.5px]"
                    >
                      Validar y registrar
                    </button>
                  </div>
                </section>
              )}

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {extensions.map((ext) => (
                  <article
                    key={ext.manifest.id}
                    className="surface-panel flex flex-col justify-between gap-3 rounded-xl border p-4 text-[12px]"
                  >
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <h4 className="text-[13px] font-semibold text-slate-100">
                              {ext.manifest.name}
                            </h4>
                            <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                              v{ext.manifest.version}
                            </span>
                            {ext.builtin ? (
                              <span className="rounded border border-indigo-500/35 bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-300">
                                Integrada
                              </span>
                            ) : (
                              <span className="rounded border border-teal-500/35 bg-teal-500/15 px-1.5 py-0.5 text-[10px] text-teal-300">
                                Comunidad
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 font-mono text-[10.5px] text-slate-400">
                            {ext.manifest.id} · {ext.manifest.category} · {ext.manifest.entryType}
                          </div>
                        </div>

                        <span
                          className={`shrink-0 rounded border px-2 py-0.5 text-[10px] font-medium ${
                            ext.enabled
                              ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                              : 'border-slate-700 bg-slate-900 text-slate-400'
                          }`}
                        >
                          {ext.enabled ? 'Activa' : 'Pausada'}
                        </span>
                      </div>

                      <p className="text-[11.5px] leading-relaxed text-slate-300">
                        {ext.manifest.description}
                      </p>

                      <div className="flex flex-wrap gap-1">
                        {ext.manifest.permissions.map((perm) => (
                          <span
                            key={perm}
                            className="rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-200"
                          >
                            perm:{perm}
                          </span>
                        ))}
                        {ext.manifest.capabilities.map((cap) => (
                          <span
                            key={cap}
                            className="rounded border border-slate-700/80 bg-slate-900/70 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
                          >
                            {cap}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5">
                      <span className="text-[10.5px] text-slate-400">
                        {ext.compatibilityNote}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={() => handleToggleExtension(ext)}
                          className="btn-base px-2.5 py-1 text-[11px]"
                        >
                          {ext.enabled ? 'Deshabilitar' : 'Habilitar'}
                        </button>
                        {!ext.builtin && (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => handleRemoveExtension(ext)}
                            className="btn-base btn-danger px-2 py-1 text-[11px]"
                            title="Eliminar extensión personalizada"
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

