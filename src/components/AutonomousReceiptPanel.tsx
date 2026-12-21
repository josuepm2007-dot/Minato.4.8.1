import React, { useState } from 'react';
import {
  CheckCircle2,
  Copy,
  FileCheck2,
  ShieldAlert,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';

export interface ExecutionReceiptView {
  receiptVersion: '1.0' | '2.0' | '3.0';
  taskId: string;
  executionId?: string;
  ownerUid: string;
  engine: string;
  status: string;
  verified: boolean;
  executionMode?: string;
  simulated?: boolean;
  evidenceHashes: string[];
  evidencesCount?: number;
  passedChecks: number;
  failedChecks: number;
  errorsCount?: number;
  recoveryAttempts?: number;
  agentIds?: string[];
  skillIds?: string[];
  toolIds?: string[];
  skillExecutionsSummary?: Array<{
    skillId: string;
    status: string;
    injected: boolean;
    verifiedUsed?: boolean;
    evidencesCount?: number;
  }>;
  skillVerifications?: Array<{
    skillId: string;
    state: string;
    verifiedUsed: boolean;
    evidencesCount: number;
    relatedOperations: string[];
  }>;
  runId?: string;
  receiptId?: string;
  riskLevel?: string;
  effectLevel?: string;
  intentClassification?: string;
  skillsSelected?: string[];
  skillsInjected?: string[];
  skillsExecuted?: string[];
  skillsVerified?: string[];
  summary?: string;
  multiAgentSummary?: {
    totalSubtasks: number;
    completedSubtasks: number;
    failedSubtasks: number;
    blockedSubtasks?: number;
    wavesCount: number;
    parallelWavesCount?: number;
    dagLayersCount?: number;
    duplicateMessagesCount?: number;
    conflictsDetected: number;
    acpEnvelopesCount: number;
    executionMode?: string;
    simulated?: boolean;
    cycleDetected?: boolean;
  };
  agentExecutionSummaries?: Array<{
    subtaskId: string;
    agentId: string;
    status: string;
    executionMode?: string;
    providerUsed?: string;
    modelUsed?: string;
    toolUsed?: string;
    retryCount?: number;
    durationMs: number;
  }>;
  toolDispatchesSummary?: Array<{
    toolId: string;
    status: string;
    durationMs: number;
  }>;
  toolReadinessSnapshot?: Array<{
    toolId: string;
    readinessState: string;
    reason?: string;
  }>;
  repairAttempts?: Array<{
    attempt: number;
    error: string;
    classification: string;
    repairAction: string;
    retestPassed: boolean;
    timestamp: string;
  }>;
  approvalsUsed?: string[];
  redactedArgs?: Array<{ toolId: string; args: Record<string, unknown> }>;
  issuedAt: string;
  receiptHash: string;
}

function pillClass(status: string): string {
  const s = status.toUpperCase();
  if (
    s === 'COMPLETED' ||
    s === 'READY' ||
    s === 'VERIFIED' ||
    s === 'EXECUTED' ||
    s === 'APPROVED'
  ) {
    return 'border-emerald-400/35 bg-emerald-500/15 text-emerald-200';
  }
  if (
    s === 'WAITING_APPROVAL' ||
    s === 'PARTIAL' ||
    s === 'PARTIALLY_COMPLETED' ||
    s === 'AVAILABLE' ||
    s === 'INJECTED' ||
    s === 'SKIPPED' ||
    s === 'RUNNING'
  ) {
    return 'border-amber-400/35 bg-amber-500/15 text-amber-200';
  }
  if (s === 'FAILED' || s === 'ERROR' || s === 'BLOCKED' || s === 'UNAVAILABLE' || s === 'REJECTED') {
    return 'border-rose-400/35 bg-rose-500/15 text-rose-200';
  }
  return 'border-white/15 bg-white/5 text-slate-300';
}

export function AutonomousReceiptPanel({
  receipt,
  onClose,
}: {
  receipt: ExecutionReceiptView;
  onClose: () => void;
}) {
  const [copiedHash, setCopiedHash] = useState(false);

  const handleCopyHash = async () => {
    try {
      await navigator.clipboard.writeText(receipt.receiptHash);
      setCopiedHash(true);
      setTimeout(() => setCopiedHash(false), 1800);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="glass-card rounded-2xl border border-cyan-400/30 p-5 sm:p-6 shadow-[0_0_32px_-12px_rgba(0,191,255,0.28)]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <FileCheck2 size={17} className="shrink-0 text-cyan-300" />
            <h3 className="text-sm font-semibold text-white">
              Execution Receipt v{receipt.receiptVersion}
            </h3>
            <span className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold uppercase ${pillClass(receipt.status)}`}>
              {receipt.status}
            </span>
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-semibold ${
                receipt.verified
                  ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-200'
                  : 'border-amber-400/35 bg-amber-500/15 text-amber-200'
              }`}
            >
              {receipt.verified ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
              {receipt.verified ? 'Verificado' : 'No verificado'}
            </span>
            {receipt.executionMode && (
              <span className="rounded-md border border-violet-400/35 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-200">
                modo: {receipt.executionMode}
              </span>
            )}
            {receipt.simulated && (
              <span className="inline-flex items-center gap-1 rounded-md border border-amber-400/45 bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-100">
                <ShieldAlert size={11} /> SIMULADO
              </span>
            )}
            {receipt.intentClassification && (
              <span className="rounded-md border border-cyan-400/30 bg-cyan-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-cyan-200">
                {receipt.intentClassification}
              </span>
            )}
            {(receipt.effectLevel || receipt.riskLevel) && (
              <span className="rounded-md border border-white/15 bg-white/5 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-200">
                efecto: {receipt.effectLevel || receipt.riskLevel}
              </span>
            )}
          </div>
          <p className="mt-2 break-all font-mono text-[11px] text-slate-400">
            taskId: {receipt.taskId}
            {receipt.runId ? ` · runId: ${receipt.runId}` : ''} · motor: {receipt.engine} · emitido:{' '}
            {new Date(receipt.issuedAt).toLocaleString()}
          </p>
          {receipt.summary && (
            <p className="mt-1.5 text-xs text-slate-300">{receipt.summary}</p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Cerrar recibo"
          className="rounded-lg border border-white/15 bg-white/5 p-1.5 text-slate-300 transition hover:border-cyan-400/40 hover:text-white"
        >
          <X size={14} />
        </button>
      </div>

      {/* Key metrics */}
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-white/10 bg-black/25 p-3.5">
          <div className="text-[10px] uppercase tracking-wider text-slate-400">Checks OK / Fallidos</div>
          <div className="mt-1.5 font-display text-lg font-semibold tabular-nums text-white">
            <span className="text-emerald-300">{receipt.passedChecks}</span>
            <span className="mx-1 text-slate-500">/</span>
            <span className={receipt.failedChecks > 0 ? 'text-rose-300' : 'text-slate-300'}>
              {receipt.failedChecks}
            </span>
          </div>
        </div>
        <div className="rounded-xl border border-white/10 bg-black/25 p-3.5">
          <div className="text-[10px] uppercase tracking-wider text-slate-400">Evidencias hash</div>
          <div className="mt-1.5 font-display text-lg font-semibold tabular-nums text-cyan-300">
            {receipt.evidencesCount ?? receipt.evidenceHashes.length}
          </div>
        </div>
        <div className="rounded-xl border border-white/10 bg-black/25 p-3.5">
          <div className="text-[10px] uppercase tracking-wider text-slate-400">Reintentos / Repair</div>
          <div className="mt-1.5 font-display text-lg font-semibold tabular-nums text-violet-300">
            {receipt.recoveryAttempts ?? receipt.repairAttempts?.length ?? 0}
          </div>
        </div>
        <div className="rounded-xl border border-white/10 bg-black/25 p-3.5">
          <div className="text-[10px] uppercase tracking-wider text-slate-400">Errores</div>
          <div
            className={`mt-1.5 font-display text-lg font-semibold tabular-nums ${
              (receipt.errorsCount || 0) > 0 ? 'text-rose-300' : 'text-slate-200'
            }`}
          >
            {receipt.errorsCount ?? 0}
          </div>
        </div>
      </div>

      {/* Receipt hash */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-black/30 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="text-[10px] uppercase tracking-wider text-slate-400">Hash SHA-256 del Receipt</div>
          <div className="mt-1 break-all font-mono text-[11px] text-cyan-200">{receipt.receiptHash}</div>
        </div>
        <button
          type="button"
          onClick={handleCopyHash}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-cyan-400/35 bg-cyan-500/15 px-3 py-1.5 text-[11px] font-medium text-cyan-200 transition hover:bg-cyan-500/25"
        >
          <Copy size={12} />
          {copiedHash ? 'Copiado' : 'Copiar'}
        </button>
      </div>

      {/* Details grids */}
      <div className="mt-5 space-y-5">
        {receipt.agentExecutionSummaries && receipt.agentExecutionSummaries.length > 0 && (
          <div className="space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-violet-200">
              Agentes ejecutados ({receipt.agentExecutionSummaries.length})
            </h4>
            <div className="grid gap-3 md:grid-cols-2">
              {receipt.agentExecutionSummaries.map((ag) => (
                <div key={`${ag.subtaskId}-${ag.agentId}`} className="rounded-xl border border-white/10 bg-black/25 p-3.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-white">{ag.agentId}</span>
                    <span className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${pillClass(ag.status)}`}>
                      {ag.status}
                    </span>
                  </div>
                  <div className="mt-2 space-y-1 text-[11px] text-slate-400">
                    <div>
                      Subtarea: <span className="font-mono text-slate-300">{ag.subtaskId}</span> · {ag.durationMs} ms
                    </div>
                    {ag.executionMode && <div>Modo: <span className="text-cyan-200">{ag.executionMode}</span></div>}
                    {(ag.providerUsed || ag.modelUsed) && (
                      <div className="break-words">
                        Provider: <span className="text-slate-200">{ag.providerUsed || 'N/A'}</span>
                        {ag.modelUsed ? ` · ${ag.modelUsed}` : ''}
                      </div>
                    )}
                    {ag.toolUsed && <div>Tool: <span className="font-mono text-violet-200">{ag.toolUsed}</span></div>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {receipt.skillVerifications && receipt.skillVerifications.length > 0 && (
          <div className="space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-emerald-200">
              Verificación de Skills ({receipt.skillVerifications.length})
            </h4>
            <div className="grid gap-3 md:grid-cols-2">
              {receipt.skillVerifications.map((sk) => (
                <div key={sk.skillId} className="rounded-xl border border-white/10 bg-black/25 p-3.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-white">{sk.skillId}</span>
                    <span className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${pillClass(sk.state)}`}>
                      {sk.state}
                    </span>
                  </div>
                  <div className="mt-2 text-[11px] text-slate-400">
                    Evidencia verificada: {sk.verifiedUsed ? 'Sí' : 'No'} · {sk.evidencesCount} evidencia(s)
                  </div>
                  {sk.relatedOperations.length > 0 && (
                    <div className="mt-1.5 break-words font-mono text-[10px] text-cyan-200/80">
                      Ops: {sk.relatedOperations.join(', ')}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {receipt.toolReadinessSnapshot && receipt.toolReadinessSnapshot.length > 0 && (
          <div className="space-y-3">
            <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-cyan-200">
              <Wrench size={13} /> Snapshot de Readiness ({receipt.toolReadinessSnapshot.length})
            </h4>
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {receipt.toolReadinessSnapshot.map((tr) => (
                <div key={tr.toolId} className="rounded-xl border border-white/10 bg-black/25 p-3 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 break-all font-mono text-slate-200">{tr.toolId}</span>
                    <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${pillClass(tr.readinessState)}`}>
                      {tr.readinessState}
                    </span>
                  </div>
                  {tr.reason && <div className="mt-1.5 text-slate-400">{tr.reason}</div>}
                </div>
              ))}
            </div>
          </div>
        )}

        {receipt.toolDispatchesSummary && receipt.toolDispatchesSummary.length > 0 && (
          <div className="space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
              Despachos de herramientas ({receipt.toolDispatchesSummary.length})
            </h4>
            <div className="space-y-2">
              {receipt.toolDispatchesSummary.map((td, idx) => (
                <div
                  key={`${td.toolId}-${idx}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-2.5 text-xs"
                >
                  <span className="break-all font-mono text-slate-200">{td.toolId}</span>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] tabular-nums text-slate-400">{td.durationMs} ms</span>
                    <span className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${pillClass(td.status)}`}>
                      {td.status}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {receipt.repairAttempts && receipt.repairAttempts.length > 0 && (
          <div className="space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-amber-200">
              Intentos de autocorrección ({receipt.repairAttempts.length})
            </h4>
            <div className="space-y-2">
              {receipt.repairAttempts.map((ra) => (
                <div key={ra.attempt} className="rounded-xl border border-amber-400/25 bg-amber-500/10 p-3.5 text-[11px]">
                  <div className="flex flex-wrap items-center justify-between gap-2 font-semibold text-amber-100">
                    <span>Intento #{ra.attempt} · {ra.classification}</span>
                    <span>{ra.retestPassed ? 'Retest OK' : 'Retest fallido'}</span>
                  </div>
                  <div className="mt-1.5 text-amber-200/90">Acción: {ra.repairAction}</div>
                  <div className="mt-1 break-words text-rose-200/90">Error: {ra.error}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {receipt.approvalsUsed && receipt.approvalsUsed.length > 0 && (
          <div className="rounded-xl border border-white/10 bg-black/25 px-4 py-3 text-[11px] text-slate-300">
            <span className="font-semibold text-white">Aprobaciones usadas: </span>
            <span className="font-mono text-cyan-200">{receipt.approvalsUsed.join(', ')}</span>
          </div>
        )}
      </div>
    </div>
  );
}
