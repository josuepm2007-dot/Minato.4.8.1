import React from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock,
  FileCheck2,
  Loader2,
  Play,
  ShieldAlert,
  ShieldCheck,
  Target,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';

export interface LinkedTaskSummary {
  id: string;
  goal: string;
  engine: string;
  agentName: string;
  status: string;
  verified: boolean;
  toolsUsed: string[];
  resultSummary?: string;
  errors: string[];
  evidencesCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalDetailRecord {
  id: string;
  ownerUid?: string;
  taskId?: string;
  category: string;
  riskLevel: 'LOW' | 'CONTROLLED' | 'SENSITIVE';
  title: string;
  description: string;
  target: string;
  payloadSummary?: Record<string, unknown>;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | string;
  createdAt: string;
  resolvedAt?: string;
  expiresAt?: string;
  resolvedBy?: string;
  linkedTask?: LinkedTaskSummary | null;
}

function riskBadgeClass(risk: string): string {
  const r = risk.toUpperCase();
  if (r === 'SENSITIVE') return 'border-rose-400/45 bg-rose-500/20 text-rose-200';
  if (r === 'CONTROLLED') return 'border-amber-400/45 bg-amber-500/20 text-amber-200';
  return 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200';
}

function statusBadgeClass(status: string): string {
  const s = status.toLowerCase();
  if (s === 'approved' || s === 'completed') return 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200';
  if (s === 'pending' || s === 'waiting_approval') return 'border-amber-400/40 bg-amber-500/15 text-amber-200';
  if (s === 'rejected' || s === 'expired' || s === 'cancelled' || s === 'failed') {
    return 'border-rose-400/40 bg-rose-500/15 text-rose-200';
  }
  return 'border-white/15 bg-white/5 text-slate-300';
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v)).filter(Boolean);
}

export function AutonomousApprovalPanel({
  approval,
  busy,
  error,
  onClose,
  onApprove,
  onReject,
  onOpenReceipt,
  onExecuteApproved,
  executing,
}: {
  approval: ApprovalDetailRecord;
  busy: boolean;
  error?: string | null;
  onClose: () => void;
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
  onOpenReceipt?: (taskId: string) => void;
  onExecuteApproved?: (approval: ApprovalDetailRecord) => void;
  executing?: boolean;
}) {
  const payload = approval.payloadSummary || {};
  const agents = Array.from(
    new Set([
      ...asStringArray(payload.agentNames),
      ...asStringArray(payload.agentIds),
      ...(approval.linkedTask?.agentName ? [approval.linkedTask.agentName] : []),
    ])
  );
  const tools = Array.from(
    new Set([
      ...(typeof payload.toolId === 'string' && payload.toolId ? [payload.toolId] : []),
      ...asStringArray(payload.selectedTools),
      ...(approval.linkedTask?.toolsUsed || []),
    ])
  );
  const engines = asStringArray(payload.engines);
  const skills = asStringArray(payload.skills);
  const argsKeys = asStringArray(payload.argsKeys);
  const steps = asStringArray(payload.steps);
  const canExecuteWithApproval =
    approval.status === 'approved' &&
    approval.target === 'chat-global-autonomous' &&
    typeof payload.instruction === 'string' &&
    payload.instruction.trim().length > 0 &&
    Boolean(onExecuteApproved);

  return (
    <div
      data-testid="approval-detail-panel"
      className="glass-card rounded-2xl border border-amber-400/35 p-5 sm:p-6 shadow-[0_0_32px_-12px_rgba(245,158,11,0.28)] space-y-5"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert size={17} className="shrink-0 text-amber-300" />
            <h3 className="text-sm font-semibold text-white">Detalle de aprobación</h3>
            <span className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold uppercase ${statusBadgeClass(approval.status)}`}>
              {approval.status}
            </span>
            <span className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold uppercase ${riskBadgeClass(approval.riskLevel)}`}>
              Riesgo: {approval.riskLevel}
            </span>
            <span className="rounded-md border border-violet-400/35 bg-violet-500/15 px-2 py-0.5 font-mono text-[10px] text-violet-200">
              {approval.category}
            </span>
          </div>
          <p className="mt-2 break-all font-mono text-[11px] text-slate-400">
            ID: {approval.id}
            {approval.taskId ? ` · taskId: ${approval.taskId}` : ''}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Cerrar detalle de aprobación"
          className="rounded-lg border border-white/15 bg-white/5 p-1.5 text-slate-300 transition hover:border-amber-400/40 hover:text-white"
        >
          <X size={14} />
        </button>
      </div>

      {/* Inline error feedback */}
      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-400/40 bg-rose-500/15 px-4 py-3 text-xs text-rose-100">
          <AlertTriangle size={15} className="mt-0.5 shrink-0 text-rose-300" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {/* Action requested */}
      <div className="rounded-xl border border-white/10 bg-black/30 p-4 space-y-2">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-amber-200/90">
          Acción solicitada
        </div>
        <div className="text-sm font-semibold text-white">{approval.title}</div>
        <p className="break-words text-xs leading-relaxed text-slate-300">
          {approval.description || 'Sin descripción adicional.'}
        </p>
      </div>

      {/* Metadata grid: Agent, Tools, Target/Resources, Timestamps */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-white/10 bg-black/25 p-4 text-xs space-y-2">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-violet-200">
            <Bot size={13} /> Agente(s) responsable(s)
          </div>
          {agents.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {agents.map((ag) => (
                <span
                  key={ag}
                  className="rounded-md border border-violet-400/30 bg-violet-500/10 px-2 py-0.5 text-[11px] text-violet-100"
                >
                  {ag}
                </span>
              ))}
            </div>
          ) : (
            <div className="text-[11px] text-slate-400">No especificado en la solicitud</div>
          )}
          {engines.length > 0 && (
            <div className="pt-1 text-[11px] text-slate-400">
              Motores: <span className="font-mono text-cyan-200">{engines.join(', ')}</span>
            </div>
          )}
          {skills.length > 0 && (
            <div className="text-[11px] text-slate-400">
              Skills: <span className="text-emerald-200">{skills.join(', ')}</span>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-white/10 bg-black/25 p-4 text-xs space-y-2">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-cyan-200">
            <Wrench size={13} /> Herramientas involucradas
          </div>
          {tools.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {tools.map((tool) => (
                <span
                  key={tool}
                  className="break-all rounded-md border border-cyan-400/30 bg-cyan-500/10 px-2 py-0.5 font-mono text-[10px] text-cyan-100"
                >
                  {tool}
                </span>
              ))}
            </div>
          ) : (
            <div className="text-[11px] text-slate-400">
              Operación protegida por categoría <span className="font-mono">{approval.category}</span>
            </div>
          )}
          {argsKeys.length > 0 && (
            <div className="pt-1 text-[11px] text-slate-400">
              Parámetros: <span className="font-mono text-slate-200">{argsKeys.join(', ')}</span>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-white/10 bg-black/25 p-4 text-xs space-y-2">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-200">
            <Target size={13} /> Recursos afectados
          </div>
          <div className="break-all font-mono text-[11px] text-white">{approval.target}</div>
          {typeof payload.moveCount === 'number' && (
            <div className="text-[11px] text-slate-400">
              Archivos a mover: <span className="font-semibold text-amber-200">{payload.moveCount}</span>
            </div>
          )}
          {typeof payload.proposalId === 'string' && (
            <div className="break-all text-[11px] text-slate-400">
              Propuesta: <span className="font-mono text-slate-200">{payload.proposalId}</span>
            </div>
          )}
          {steps.length > 0 && (
            <ul className="list-disc space-y-1 pl-4 text-[11px] text-slate-300">
              {steps.map((st, idx) => (
                <li key={idx}>{st}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-xl border border-white/10 bg-black/25 p-4 text-xs space-y-2">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-300">
            <Clock size={13} /> Vigencia y trazabilidad
          </div>
          <div className="text-[11px] text-slate-300">
            Creada: <span className="text-slate-100">{new Date(approval.createdAt).toLocaleString()}</span>
          </div>
          {approval.expiresAt && (
            <div className="text-[11px] text-slate-300">
              Expira: <span className="text-amber-200">{new Date(approval.expiresAt).toLocaleString()}</span>
            </div>
          )}
          {approval.resolvedAt && (
            <div className="text-[11px] text-slate-300">
              Resuelta: <span className="text-slate-100">{new Date(approval.resolvedAt).toLocaleString()}</span>
              {approval.resolvedBy ? ` por ${approval.resolvedBy}` : ''}
            </div>
          )}
        </div>
      </div>

      {/* Linked Task */}
      {approval.linkedTask && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 text-xs">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-white">Tarea vinculada</span>
              <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${statusBadgeClass(approval.linkedTask.status)}`}>
                {approval.linkedTask.status}
              </span>
            </div>
            <div className="mt-1 break-words text-[11px] text-slate-300">
              {approval.linkedTask.goal}
            </div>
            {approval.linkedTask.resultSummary && (
              <div className="mt-1 break-words text-[11px] text-slate-400">
                {approval.linkedTask.resultSummary}
              </div>
            )}
          </div>
          {onOpenReceipt && (
            <button
              type="button"
              onClick={() => onOpenReceipt(approval.linkedTask!.id)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-cyan-400/35 bg-cyan-500/15 px-3 py-1.5 text-[11px] font-semibold text-cyan-200 transition hover:bg-cyan-500/25"
            >
              <FileCheck2 size={12} />
              Ver Receipt 3.0
            </button>
          )}
        </div>
      )}

      {/* Raw redacted payload summary */}
      {Object.keys(payload).length > 0 && (
        <details className="rounded-xl border border-white/10 bg-black/25 px-4 py-3 text-xs">
          <summary className="cursor-pointer select-none font-medium text-slate-300 hover:text-white">
            Ver payload técnico redactado
          </summary>
          <pre className="mt-3 max-h-48 overflow-auto rounded-lg border border-white/10 bg-black/40 p-3 font-mono text-[11px] text-cyan-100">
            {JSON.stringify(payload, null, 2)}
          </pre>
        </details>
      )}

      {/* Explicit action controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4">
        <div className="flex items-center gap-2 text-[11px] text-slate-400">
          <ShieldCheck size={14} className="shrink-0 text-emerald-300" />
          <span>
            Autorización explícita de un solo uso: ninguna operación sensible se ejecuta automáticamente.
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {approval.status === 'pending' && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => onApprove(approval.id)}
                data-testid="approval-detail-approve"
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-400/45 bg-emerald-500/20 px-4 py-2 text-xs font-semibold text-emerald-100 transition hover:bg-emerald-500/30 disabled:opacity-50"
              >
                {busy ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />}
                Aprobar explícitamente
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => onReject(approval.id)}
                data-testid="approval-detail-reject"
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/45 bg-rose-500/20 px-4 py-2 text-xs font-semibold text-rose-100 transition hover:bg-rose-500/30 disabled:opacity-50"
              >
                {busy ? <Loader2 size={13} className="animate-spin" /> : <XCircle size={13} />}
                Rechazar
              </button>
            </>
          )}
          {canExecuteWithApproval && (
            <button
              type="button"
              disabled={executing}
              onClick={() => onExecuteApproved!(approval)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-400/45 bg-cyan-500/20 px-4 py-2 text-xs font-semibold text-cyan-100 transition hover:bg-cyan-500/30 disabled:opacity-50"
            >
              {executing ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
              Ejecutar con esta aprobación
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
