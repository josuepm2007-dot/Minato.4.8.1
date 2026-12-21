import React, { useState } from 'react';
import {
  CheckCircle2,
  FileDiff,
  Play,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Wrench,
} from 'lucide-react';
import type {
  BackupEntry,
  PreparedChange,
  ProposalItem,
  ToolRunResult,
} from '../types';
import {
  apiFetch,
  readJsonResponse,
  requestServerApproval,
} from '../utils/http';
import { isQuotaOrKeyErrorMessage } from '../utils/providerStorage';

interface AgentTabProps {
  activeProjectPath: string;
  availableProviders: string[];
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
  initialTask?: string;
}

export function AgentTab({
  activeProjectPath,
  availableProviders,
  selectedProvider,
  activeProviderModel = '',
  onSelectProvider,
  getProviderConfig,
  backups,
  onRefreshWorkspace,
  onRefreshBackups,
  onConfirm,
  onAlert,
  onBusyChange,
  onKeyError,
  initialTask = '',
}: AgentTabProps) {
  const effectiveProvider = availableProviders.includes(selectedProvider)
    ? selectedProvider
    : availableProviders[0] || '';
  const [task, setTask] = useState(initialTask);
  const [agentOutput, setAgentOutput] = useState('');
  const [commandInput, setCommandInput] = useState('');
  const [toolOutput, setToolOutput] = useState('');
  const [proposals, setProposals] = useState<ProposalItem[]>([]);
  const [proposalToken, setProposalToken] = useState('');
  const [selectedProposalIdx, setSelectedProposalIdx] = useState<number>(-1);
  const [filePath, setFilePath] = useState('');
  const [newContent, setNewContent] = useState('');
  const [diffText, setDiffText] = useState('');
  const [pendingChange, setPendingChange] = useState<PreparedChange | null>(
    null
  );
  const [previewToken, setPreviewToken] = useState('');
  const [selectedBackupId, setSelectedBackupId] = useState('');
  const effectiveBackupId = backups.some((b) => b.id === selectedBackupId)
    ? selectedBackupId
    : '';
  const [status, setStatus] = useState('Listo');
  const [busy, setBusy] = useState(false);

  const setLoading = (v: boolean) => {
    setBusy(v);
    onBusyChange(v);
  };

  const ensureWorkspace = async () => {
    if (!activeProjectPath) {
      await onAlert('MINATO Beta', 'Autoriza primero una carpeta en Workspace.');
      return false;
    }
    return true;
  };

  const handleAnalyze = async () => {
    if (!(await ensureWorkspace()) || !task.trim()) return;
    setLoading(true);
    setStatus('Analizando proyecto...');
    setAgentOutput('Analizando proyecto...');
    try {
      const res = await apiFetch('/api/agent/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task,
          provider: effectiveProvider || undefined,
          providerConfig: effectiveProvider
            ? getProviderConfig?.(effectiveProvider)
            : undefined,
        }),
      });
      const data = await readJsonResponse<{
        provider: string;
        model?: string;
        response: string;
      }>(res, 'Error en análisis.');
      setAgentOutput(
        `[${data.provider}${data.model ? ` · ${data.model}` : ''}]\n\n${data.response}`
      );
      setStatus('Análisis completado');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setAgentOutput(`Error:\n${msg}`);
      setStatus('Error');
      if (onKeyError && isQuotaOrKeyErrorMessage(msg)) {
        onKeyError(selectedProvider || 'Groq', msg);
      }
    } finally {
      setLoading(false);
    }
  };

  const handlePropose = async () => {
    if (!(await ensureWorkspace()) || !task.trim()) return;
    setLoading(true);
    setProposals([]);
    setProposalToken('');
    setSelectedProposalIdx(-1);
    setStatus('Proponiendo cambios...');
    setAgentOutput('Generando propuesta de cambios...');
    try {
      const res = await apiFetch('/api/agent/propose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task,
          provider: effectiveProvider || undefined,
          providerConfig: effectiveProvider
            ? getProviderConfig?.(effectiveProvider)
            : undefined,
        }),
      });
      const data = await readJsonResponse<{
        provider: string;
        model?: string;
        summary?: string;
        changes?: ProposalItem[];
        proposalToken?: string;
      }>(res, 'Error al proponer.');
      const items: ProposalItem[] = data.changes || [];
      setProposals(items);
      setProposalToken(data.proposalToken || '');
      const header = data.model
        ? `[${data.provider} · ${data.model}]`
        : `[${data.provider}]`;
      const lines = [`${header} ${data.summary || 'Propuesta generada.'}`, ''];
      if (items.length === 0) {
        lines.push('No se generaron cambios válidos sobre archivos del proyecto.');
      } else {
        for (const c of items) {
          lines.push(
            `- [${c.action.toUpperCase()} · ${c.mode}] ${c.path}: ${c.reason}`
          );
        }
        await loadProposal(items[0], 0);
      }
      setAgentOutput(lines.join('\n'));
      setStatus(`Propuestas listas: ${items.length}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setAgentOutput(`Error:\n${msg}`);
      setStatus('Error');
      if (onKeyError && isQuotaOrKeyErrorMessage(msg)) {
        onKeyError(selectedProvider || 'Groq', msg);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleDiagnose = async () => {
    if (!(await ensureWorkspace())) return;
    const errText = toolOutput.trim() || task.trim();
    if (!errText) {
      await onAlert(
        'MINATO Beta',
        'Ejecuta primero pruebas/análisis o describe el error en la tarea.'
      );
      return;
    }
    setLoading(true);
    setProposals([]);
    setProposalToken('');
    setSelectedProposalIdx(-1);
    setStatus('Diagnosticando...');
    setAgentOutput('Diagnosticando errores y preparando corrección...');
    try {
      const res = await apiFetch('/api/agent/diagnose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          errorOutput: errText,
          task,
          provider: effectiveProvider || undefined,
          providerConfig: effectiveProvider
            ? getProviderConfig?.(effectiveProvider)
            : undefined,
        }),
      });
      const data = await readJsonResponse<{
        provider: string;
        model?: string;
        summary?: string;
        changes?: ProposalItem[];
        proposalToken?: string;
      }>(res, 'Error en diagnóstico.');
      const items: ProposalItem[] = data.changes || [];
      setProposals(items);
      setProposalToken(data.proposalToken || '');
      const lines = [
        `[${data.provider}${data.model ? ` · ${data.model}` : ''}] ${data.summary || 'Diagnóstico completado.'}`,
        '',
        ...items.map(
          (c) => `- [${c.action.toUpperCase()} · ${c.mode}] ${c.path}: ${c.reason}`
        ),
      ];
      if (items.length > 0) await loadProposal(items[0], 0);
      setAgentOutput(lines.join('\n'));
      setStatus(`Propuestas listas: ${items.length}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setAgentOutput(`Error:\n${msg}`);
      setStatus('Error');
      if (onKeyError && isQuotaOrKeyErrorMessage(msg)) {
        onKeyError(selectedProvider || 'Groq', msg);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleAutonomous = async () => {
    if (!(await ensureWorkspace())) return;
    const ok = await onConfirm(
      'Autorizar ciclo autónomo',
      'El agente podrá:\n1. Proponer y aplicar parches atómicos (con backup previo).\n2. Ejecutar la suite de pruebas en entorno controlado.\n3. Reintentar correcciones hasta que pasen (máx. 2 iteraciones).\n\n¿Autorizar este ciclo controlado?',
      'warning'
    );
    if (!ok) return;

    setLoading(true);
    setStatus('Ciclo autónomo en curso...');
    setAgentOutput('Ejecutando ciclo autónomo controlado...');
    setToolOutput('Ciclo autónomo en ejecución...');
    try {
      const approvalToken = await requestServerApproval('agent_autonomous', {
        task,
        maxIterations: 2,
      });
      const res = await apiFetch('/api/agent/autonomous', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task,
          provider: effectiveProvider || undefined,
          providerConfig: effectiveProvider
            ? getProviderConfig?.(effectiveProvider)
            : undefined,
          maxIterations: 2,
          approvalToken,
        }),
      });
      const data = await readJsonResponse<{
        ok: boolean;
        steps?: unknown[];
        applied?: Array<{ modified: string; backup?: string | null }>;
        final_tests?: { stdout?: string; stderr?: string };
      }>(res, 'Error en ciclo autónomo.');
      const lines = [
        `Ciclo autónomo finalizado · Tests: ${data.ok ? 'OK' : 'Con errores'}`,
        ...(data.steps || []).map((s: unknown) => `- ${JSON.stringify(s)}`),
      ];
      if (data.applied?.length) {
        lines.push(`\nArchivos modificados/creados (${data.applied.length}):`);
        for (const a of data.applied) {
          lines.push(`  * ${a.modified} (backup: ${a.backup || 'nuevo'})`);
        }
      }
      setAgentOutput(lines.join('\n'));
      const ft = data.final_tests;
      if (ft) {
        setToolOutput([ft.stdout, ft.stderr].filter(Boolean).join('\n'));
      }
      setStatus(data.ok ? 'Ciclo autónomo OK' : 'Ciclo autónomo incompleto');
      if (data.applied?.length) {
        await onRefreshWorkspace();
        await onRefreshBackups();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setAgentOutput(`Error:\n${msg}`);
      setStatus('Error');
      if (onKeyError && isQuotaOrKeyErrorMessage(msg)) {
        onKeyError(selectedProvider || 'Groq', msg);
      }
    } finally {
      setLoading(false);
    }
  };

  const formatToolResult = (result: ToolRunResult) => {
    const parts = [
      `$ ${result.command} (rc=${result.returncode}, ${result.duration_ms} ms)`,
    ];
    if (result.stdout?.trim()) parts.push(`STDOUT:\n${result.stdout.trim()}`);
    if (result.stderr?.trim()) parts.push(`STDERR:\n${result.stderr.trim()}`);
    setToolOutput(parts.join('\n\n'));
    setStatus(
      result.ok
        ? 'Herramienta OK'
        : `Error en comando (rc=${result.returncode})`
    );
  };

  const handleRunCommand = async () => {
    if (!(await ensureWorkspace()) || !commandInput.trim()) return;
    const ok = await onConfirm(
      'Autorizar comando',
      `¿Ejecutar comando controlado en el proyecto?\n\n${commandInput.trim()}`,
      'warning'
    );
    if (!ok) return;

    setLoading(true);
    setStatus('Ejecutando comando...');
    try {
      const cmd = commandInput.trim();
      const approvalToken = await requestServerApproval('agent_command', {
        command: cmd,
      });
      const res = await apiFetch('/api/agent/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd, approvalToken }),
      });
      const data = await readJsonResponse<ToolRunResult>(
        res,
        'Error ejecutando comando.'
      );
      formatToolResult(data);
    } catch (err: unknown) {
      setToolOutput(
        `Error:\n${err instanceof Error ? err.message : String(err)}`
      );
      setStatus('Error');
    } finally {
      setLoading(false);
    }
  };

  const handleRunTests = async () => {
    if (!(await ensureWorkspace())) return;
    const ok = await onConfirm(
      'Autorizar pruebas',
      '¿Ejecutar las pruebas del proyecto dentro del workspace?',
      'info'
    );
    if (!ok) return;
    setLoading(true);
    setStatus('Ejecutando pruebas...');
    try {
      const approvalToken = await requestServerApproval('agent_tests', {
        target: '',
      });
      const res = await apiFetch('/api/agent/tests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: '', approvalToken }),
      });
      const data = await readJsonResponse<ToolRunResult>(
        res,
        'Error ejecutando tests.'
      );
      formatToolResult(data);
    } catch (err: unknown) {
      setToolOutput(
        `Error:\n${err instanceof Error ? err.message : String(err)}`
      );
      setStatus('Error');
    } finally {
      setLoading(false);
    }
  };

  const handleAnalyzeSyntax = async () => {
    if (!(await ensureWorkspace())) return;
    setLoading(true);
    try {
      const res = await apiFetch('/api/agent/analyze-syntax', { method: 'POST' });
      const report = await readJsonResponse<{
        ok: boolean;
        checked_files: number;
        issues: Array<{ file: string; line: number; message: string }>;
      }>(res, 'Error analizando sintaxis.');
      if (report.ok) {
        setToolOutput(
          `Análisis sintáctico OK: ${report.checked_files} archivo(s) verificados.`
        );
        setStatus('Sintaxis OK');
      } else {
        const lines = [
          `Problemas detectados (${report.issues.length}/${report.checked_files} archivos):`,
          ...report.issues.map(
            (i: { file: string; line: number; message: string }) =>
              `- ${i.file}:${i.line}: ${i.message}`
          ),
        ];
        setToolOutput(lines.join('\n'));
        setStatus('Errores de sintaxis detectados');
      }
    } catch (err: unknown) {
      setToolOutput(
        `Error:\n${err instanceof Error ? err.message : String(err)}`
      );
      setStatus('Error');
    } finally {
      setLoading(false);
    }
  };

  const generatePreview = async (
    targetPath: string,
    content: string,
    action?: 'modify' | 'create'
  ) => {
    if (!activeProjectPath || !targetPath.trim()) {
      await onAlert('MINATO Beta', 'Selecciona un proyecto y un archivo.');
      return;
    }
    setPendingChange(null);
    setPreviewToken('');
    setDiffText('');
    try {
      const res = await apiFetch('/api/agent/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: targetPath.trim(),
          content,
          action,
        }),
      });
      const data = await readJsonResponse<{
        diff?: string;
        change: PreparedChange;
        previewToken?: string;
      }>(res, 'Error al generar diff.');
      if (!data.diff) {
        setDiffText('No existen diferencias.');
        setStatus('Sin cambios');
        return;
      }
      setPendingChange(data.change);
      setPreviewToken(data.previewToken || '');
      setDiffText(data.diff);
      setStatus('Cambios preparados');
    } catch (err: unknown) {
      await onAlert(
        'Error al generar diff',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const loadProposal = async (item: ProposalItem, index: number) => {
    setSelectedProposalIdx(index);
    setFilePath(item.path);
    setNewContent(item.content);
    await generatePreview(item.path, item.content, item.action);
  };

  const handleApplySingle = async () => {
    if (!pendingChange || !previewToken) return;
    const actionText =
      pendingChange.action === 'create' ? 'crear' : 'modificar';
    const ok = await onConfirm(
      'Autorización Minato',
      `¿Deseas ${actionText} este archivo?\n\n${pendingChange.path}\n\nSe aplicará de forma atómica con respaldo previo si existe.`,
      'warning'
    );
    if (!ok) return;

    try {
      const approvalToken = await requestServerApproval('agent_apply', {
        previewToken,
      });
      const res = await apiFetch('/api/agent/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          change: pendingChange,
          previewToken,
          approvalToken,
        }),
      });
      const data = await readJsonResponse<{
        modified: string;
        backup?: string | null;
      }>(res, 'Error al aplicar cambio.');
      const backupLine = data.backup
        ? `Backup: ${data.backup}`
        : 'Archivo nuevo creado.';
      await onAlert(
        'MINATO Beta',
        `Operación aplicada correctamente.\n\nArchivo: ${data.modified}\n${backupLine}`
      );
      setDiffText((prev) => `${prev}\n\n--- Modificación aplicada ---`);
      setPendingChange(null);
      setPreviewToken('');
      setStatus('Modificación aplicada');
      await onRefreshWorkspace();
      await onRefreshBackups();
    } catch (err: unknown) {
      await onAlert(
        'Error al aplicar',
        err instanceof Error ? err.message : String(err)
      );
      setStatus('Modificación rechazada');
    }
  };

  const handleApplyAllProposals = async () => {
    if (!activeProjectPath || proposals.length === 0 || !proposalToken) return;
    const previewList = proposals
      .map((c) => `- [${c.action.toUpperCase()}] ${c.path}`)
      .join('\n');
    const ok = await onConfirm(
      'Autorización multi-archivo',
      `¿Aplicar los ${proposals.length} cambios propuestos?\n\n${previewList}\n\nCada modificación creará un backup previo.`,
      'warning'
    );
    if (!ok) return;

    try {
      const approvalToken = await requestServerApproval('agent_apply_all', {
        proposalToken,
      });
      const normalizedChanges = proposals.map((c) => ({
        path: c.path,
        action: c.action,
        content: c.content,
      }));
      const res = await apiFetch('/api/agent/apply-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          changes: normalizedChanges,
          proposalToken,
          approvalToken,
        }),
      });
      const data = await readJsonResponse<{ results: unknown[] }>(
        res,
        'Error aplicando cambios.'
      );
      await onAlert(
        'MINATO Beta',
        `Se aplicaron correctamente ${data.results.length} archivo(s).`
      );
      setProposals([]);
      setProposalToken('');
      setSelectedProposalIdx(-1);
      setPendingChange(null);
      setPreviewToken('');
      setStatus(`Aplicados ${data.results.length} archivo(s)`);
      await onRefreshWorkspace();
      await onRefreshBackups();
    } catch (err: unknown) {
      await onAlert(
        'Error multi-archivo',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const handleRestoreBackup = async () => {
    if (!effectiveBackupId) {
      await onAlert('MINATO Beta', 'Selecciona un backup.');
      return;
    }
    const ok = await onConfirm(
      'Restaurar backup',
      '¿Restaurar esta versión?\n\nEl archivo actual será respaldado antes de restaurarlo.',
      'warning'
    );
    if (!ok) return;

    try {
      const approvalToken = await requestServerApproval('backup_restore', {
        backupId: effectiveBackupId,
      });
      const res = await apiFetch('/api/backups/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupId: effectiveBackupId, approvalToken }),
      });
      const data = await readJsonResponse<{
        restored: string;
        safety_backup: string;
      }>(res, 'Error al restaurar.');
      await onAlert(
        'MINATO Beta',
        `Restauración completada.\n\nArchivo: ${data.restored}\nCopia de seguridad: ${data.safety_backup}`
      );
      await onRefreshBackups();
      await onRefreshWorkspace();
    } catch (err: unknown) {
      await onAlert(
        'Error al restaurar',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  return (
    <div className="grid h-full min-h-0 grid-cols-1 lg:grid-cols-2">
      {/* Left Column: Task, Output & Controlled Tools */}
      <div className="surface-canvas flex min-h-0 flex-col border-b border-[var(--border-hairline)] lg:border-r lg:border-b-0">
        <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-5 py-2.5">
          <div className="flex items-center gap-2.5">
            <h2 className="text-[13.5px] font-semibold text-slate-100">
              Agente de programación
            </h2>
            <select
              disabled={busy}
              value={effectiveProvider}
              onChange={(e) => onSelectProvider(e.target.value)}
              aria-label="Proveedor del agente"
              className="field-input py-1 text-[11.5px]"
            >
              {availableProviders.length === 0 ? (
                <option value="">Sin proveedores</option>
              ) : (
                availableProviders.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))
              )}
            </select>
            {activeProviderModel && (
              <span
                className="hidden max-w-[170px] truncate font-mono text-[11px] text-slate-400 xl:inline"
                title={activeProviderModel}
              >
                {activeProviderModel}
              </span>
            )}
          </div>
          <span className="font-mono text-[11.5px] text-sky-400">{status}</span>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          <section className="space-y-3">
            <label className="block text-[12.5px] font-medium text-slate-300">
              Instrucción para el agente
            </label>
            <textarea
              rows={3}
              disabled={busy}
              value={task}
              onChange={(e) => setTask(e.target.value)}
              placeholder="Describe qué quieres que el agente analice, corrija o implemente..."
              className="field-input w-full resize-y"
            />

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy || !task.trim()}
                onClick={handleAnalyze}
                className="btn-base"
              >
                Analizar proyecto
              </button>
              <button
                type="button"
                disabled={busy || !task.trim()}
                onClick={handlePropose}
                className="btn-base btn-primary"
              >
                Proponer cambios
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleDiagnose}
                className="btn-base"
              >
                Diagnosticar y corregir
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleAutonomous}
                className="btn-base"
              >
                Ciclo autónomo
              </button>
            </div>

            <textarea
              readOnly
              rows={6}
              spellCheck={false}
              value={agentOutput}
              placeholder="La respuesta del agente aparecerá aquí..."
              className="field-input w-full resize-y font-mono text-[12px] leading-relaxed"
            />
          </section>

          <section className="space-y-3 border-t border-[var(--border-hairline)] pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-2 text-[13px] font-semibold text-slate-200">
                <Terminal size={14} className="text-sky-400" />
                Terminal controlada
              </span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleRunTests}
                  className="btn-base py-1.5 text-[12px]"
                >
                  <CheckCircle2 size={13} />
                  Ejecutar tests
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleAnalyzeSyntax}
                  className="btn-base py-1.5 text-[12px]"
                >
                  <Wrench size={13} />
                  Analizar sintaxis
                </button>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                disabled={busy}
                spellCheck={false}
                value={commandInput}
                onChange={(e) => setCommandInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleRunCommand();
                }}
                placeholder="Comando permitido (python3 -m unittest, git status, ls -la...)"
                className="field-input min-w-[200px] flex-1 font-mono text-[12px]"
              />
              <button
                type="button"
                disabled={busy || !commandInput.trim()}
                onClick={handleRunCommand}
                className="btn-base"
              >
                <Play size={13} />
                Ejecutar
              </button>
            </div>

            <textarea
              readOnly
              rows={5}
              spellCheck={false}
              value={toolOutput}
              placeholder="Salida de comandos y pruebas..."
              className="field-input w-full resize-y font-mono text-[12px] text-sky-200"
            />
          </section>
        </div>
      </div>

      {/* Right Column: Proposals, Diff Preview & Rollback */}
      <div className="surface-panel flex min-h-0 flex-col">
        <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-5 py-2.5">
          <span className="text-[13.5px] font-semibold text-slate-200">
            Revisión de cambios y diff
          </span>
          <button
            type="button"
            disabled={proposals.length === 0 || !proposalToken || busy}
            onClick={handleApplyAllProposals}
            className="btn-base btn-primary py-1.5 text-[12px]"
          >
            Aprobar y aplicar todo ({proposals.length})
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          {/* Proposals list */}
          <section className="space-y-2">
            <div className="text-[12px] font-medium text-slate-400">
              Propuestas generadas
            </div>
            <div className="max-h-32 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-1">
              {proposals.length === 0 ? (
                <p className="px-3 py-2 text-[12.5px] text-slate-500">
                  Aún no hay propuestas generadas.
                </p>
              ) : (
                proposals.map((p, idx) => {
                  const selected = selectedProposalIdx === idx;
                  return (
                    <button
                      key={`${p.path}-${idx}`}
                      type="button"
                      onClick={() => loadProposal(p, idx)}
                      className={`flex w-full items-center justify-between rounded px-3 py-1.5 text-left font-mono text-[12px] transition-colors ${
                        selected
                          ? 'bg-indigo-500/20 font-medium text-slate-100'
                          : 'text-slate-300 hover:bg-slate-800/60'
                      }`}
                    >
                      <span className="truncate">
                        {p.action === 'create' ? '+ ' : '~ '}
                        {p.path}
                      </span>
                      <span className="ml-2 shrink-0 text-[11px] text-slate-400">
                        {p.mode}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </section>

          {/* File editor & Diff trigger */}
          <section className="space-y-2.5 border-t border-[var(--border-hairline)] pt-4">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                spellCheck={false}
                value={filePath}
                onChange={(e) => setFilePath(e.target.value)}
                placeholder="Ruta relativa: src/app.ts"
                className="field-input min-w-[180px] flex-1 font-mono text-[12px]"
              />
              <button
                type="button"
                onClick={() => generatePreview(filePath, newContent)}
                className="btn-base py-1.5 text-[12px]"
              >
                <FileDiff size={13} />
                Generar diff
              </button>
              <button
                type="button"
                disabled={!pendingChange || !previewToken}
                onClick={handleApplySingle}
                className="btn-base btn-primary py-1.5 text-[12px]"
              >
                <ShieldCheck size={13} />
                Aprobar y aplicar
              </button>
            </div>

            <textarea
              rows={5}
              spellCheck={false}
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
              placeholder="Contenido propuesto o editado..."
              className="field-input w-full resize-y font-mono text-[12px]"
            />
          </section>

          {/* Diff Viewer */}
          <section className="space-y-2">
            <div className="text-[12px] font-medium text-slate-400">
              Vista previa de modificaciones
            </div>
            <pre className="max-h-56 min-h-32 overflow-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] py-2 font-mono text-[12px] leading-relaxed">
              {diffText ? (
                diffText.split('\n').map((line, i) => {
                  const isAdded =
                    line.startsWith('+') && !line.startsWith('+++');
                  const isRemoved =
                    line.startsWith('-') && !line.startsWith('---');
                  const isHunk = line.startsWith('@@');
                  const cls = isAdded
                    ? 'bg-emerald-500/10 text-emerald-300'
                    : isRemoved
                      ? 'bg-rose-500/10 text-rose-300'
                      : isHunk
                        ? 'bg-sky-500/10 text-sky-300'
                        : 'text-slate-300';
                  return (
                    <div key={i} className={`px-3 ${cls}`}>
                      {line || ' '}
                    </div>
                  );
                })
              ) : (
                <span className="block px-3 py-1 text-slate-500">
                  Genera un diff para inspeccionar los cambios antes de guardarlos.
                </span>
              )}
            </pre>
          </section>

          {/* Quick Backup History */}
          <section className="space-y-2 border-t border-[var(--border-hairline)] pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-slate-400">
                Historial de backups
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={onRefreshBackups}
                  className="btn-base py-1 text-[11.5px]"
                >
                  Actualizar
                </button>
                <button
                  type="button"
                  disabled={!effectiveBackupId}
                  onClick={handleRestoreBackup}
                  className="btn-base py-1 text-[11.5px]"
                >
                  <RotateCcw size={12} />
                  Restaurar
                </button>
              </div>
            </div>
            <div className="max-h-28 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-1">
              {backups.length === 0 ? (
                <p className="px-3 py-2 text-[12px] text-slate-500">
                  Sin backups para este proyecto.
                </p>
              ) : (
                backups.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => setSelectedBackupId(b.id)}
                    className={`flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left font-mono text-[11.5px] ${
                      effectiveBackupId === b.id
                        ? 'bg-indigo-500/20 text-slate-100'
                        : 'text-slate-400 hover:bg-slate-800/50'
                    }`}
                  >
                    <span className="truncate">
                      {b.timestamp} · {b.relative_path}
                    </span>
                    <span className="tabular-nums ml-2 shrink-0 text-slate-500">
                      {b.size} B
                    </span>
                  </button>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
