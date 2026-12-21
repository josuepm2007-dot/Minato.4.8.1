import React from 'react';
import { Loader2, RefreshCw, ShieldAlert } from 'lucide-react';
import type { AgentProfile, GlobalAgentExecution } from '../../types';
import { MarkdownView } from '../MarkdownView';

interface AgentExecutionCardProps {
  execution: GlobalAgentExecution;
  agentProfile?: AgentProfile;
  executionsById?: Record<string, GlobalAgentExecution>;
  badge: { label: string; colorClass: string };
  running: boolean;
  onCancelAgent: (agentId: string) => void;
}

export function AgentExecutionCard({
  execution: ex,
  agentProfile,
  executionsById,
  badge,
  running,
  onCancelAgent,
}: AgentExecutionCardProps) {
  const accent = agentProfile?.color || '#38bdf8';
  const isWorking =
    ex.status === 'working' ||
    ex.status === 'connecting' ||
    ex.status === 'repairing' ||
    ex.status === 'verifying';

  return (
    <article
      className="glass-card flex max-h-[430px] flex-col rounded-xl transition-colors"
      style={{ borderTopColor: accent, borderTopWidth: '2px' }}
    >
      {/* Card Header */}
      <div className="border-b border-[var(--border-hairline)] p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: accent, boxShadow: `0 0 8px ${accent}80` }}
              />
              <h4 className="truncate font-display text-[14px] font-semibold text-[#EEF2FF]">
                {ex.agentName}
              </h4>
              {typeof ex.waveIndex === 'number' && (
                <span className="shrink-0 rounded border border-[#8B5CF6]/35 bg-[#8B5CF6]/15 px-1.5 py-0.5 font-mono text-[9.5px] text-[#C4B5FD]">
                  Ola {ex.waveIndex + 1}
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] text-[#8EA0C2]">
              {[ex.providerName, ex.modelId, ex.specializedRole]
                .filter(Boolean)
                .join(' · ')}
            </div>
            {ex.routingReason && (
              <div className="mt-0.5 truncate text-[10px] text-[#7DD3FC]">
                {ex.routingReason}
              </div>
            )}
            {ex.selectionReason && (
              <div className="mt-0.5 truncate text-[10px] text-emerald-300/85">
                Selección: {ex.selectionReason}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {ex.dynamicallyAdded && (
              <span
                title="Reclutado dinámicamente durante la ejecución"
                className="rounded border border-emerald-400/35 bg-emerald-500/15 px-1 text-[9.5px] text-emerald-200"
              >
                Reclutado
              </span>
            )}
            {ex.retired && (
              <span
                title="Retirado dinámicamente al no ser necesario"
                className="rounded border border-amber-400/35 bg-amber-500/15 px-1 text-[9.5px] text-amber-200"
              >
                Retirado
              </span>
            )}
            {ex.diversityApplied && (
              <span
                title="Modelo/proveedor diversificado respecto a otros agentes"
                className="rounded border border-[#8B5CF6]/35 bg-[#8B5CF6]/15 px-1 text-[9.5px] text-[#C4B5FD]"
              >
                Diverso
              </span>
            )}
            <span className={`text-[11px] font-semibold ${badge.colorClass}`}>
              {badge.label}
            </span>
            {running && isWorking && (
              <button
                type="button"
                onClick={() => onCancelAgent(ex.agentId)}
                title="Cancelar solo este agente"
                className="btn-base btn-danger px-1.5 py-0.5 text-[10.5px]"
              >
                ×
              </button>
            )}
          </div>
        </div>

        {/* Progress bar */}
        <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-[#060A17]">
          <div
            className={`h-full transition-all duration-200 ${
              ex.status === 'error' || ex.status === 'blocked'
                ? 'bg-rose-500'
                : ex.status === 'cancelled' ||
                    ex.status === 'warning' ||
                    ex.status === 'repairing'
                  ? 'bg-amber-400'
                  : ex.status === 'verifying'
                    ? 'bg-[#00BFFF]'
                    : ex.status === 'completed'
                      ? 'bg-emerald-400'
                      : 'bg-gradient-to-r from-[#8B5CF6] to-[#00BFFF]'
            }`}
            style={{ width: `${Math.max(4, ex.progress)}%` }}
          />
        </div>

        <p className="mt-2 line-clamp-2 text-[11.5px] text-[#CBD5E1]">
          {ex.task}
        </p>
        {ex.status === 'blocked' && (ex.blockedByNames?.length || ex.blockerReason) ? (
          <div className="mt-1.5 rounded border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[10.5px] text-rose-200">
            <span className="font-semibold">Bloqueado por dependencia crítica:</span>{' '}
            {ex.blockedByNames?.length
              ? ex.blockedByNames.join(', ')
              : ex.blockerReason}
          </div>
        ) : (
          ex.dependsOnAgentIds &&
          ex.dependsOnAgentIds.length > 0 && (
            <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[#8EA0C2]">
              <span>Deps:</span>
              {ex.dependsOnAgentIds.map((depId, idx) => {
                const depExec = executionsById?.[depId];
                const depName =
                  depExec?.agentName || ex.dependsOnNames?.[idx] || depId;
                const depStatus = depExec?.status;
                const isOptional = (ex.optionalDependencies || []).includes(depId);
                const tone =
                  depStatus === 'completed'
                    ? 'text-emerald-300'
                    : depStatus === 'error' ||
                        depStatus === 'blocked' ||
                        depStatus === 'cancelled'
                      ? isOptional
                        ? 'text-amber-300'
                        : 'text-rose-300'
                      : depStatus === 'working' || depStatus === 'connecting'
                        ? 'text-[#7DD3FC]'
                        : 'text-[#8EA0C2]';
                return (
                  <span
                    key={depId}
                    title={
                      isOptional
                        ? 'Dependencia opcional/informativa (no bloquea esta tarea si falla)'
                        : 'Dependencia crítica'
                    }
                    className={`truncate ${tone}`}
                  >
                    {depName}
                    {isOptional ? ' (opc)' : ''}
                    {depStatus === 'completed'
                      ? ' ✓'
                      : depStatus === 'error'
                        ? ' ✕'
                        : depStatus === 'blocked'
                          ? ' ⊘'
                          : ' …'}
                  </span>
                );
              })}
            </div>
          )
        )}
      </div>

      {/* Card Body */}
      <div className="min-h-[140px] flex-1 space-y-2 overflow-y-auto p-3 text-[12.5px]">
        {ex.recoveryEvents && ex.recoveryEvents.length > 0 && (
          <div className="space-y-1 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-[11px] text-amber-200">
            {ex.recoveryEvents.map((rec, idx) => (
              <div key={`${rec.id}-${idx}`} className="flex items-start gap-1.5">
                <RefreshCw size={11} className="mt-0.5 shrink-0" />
                <span>
                  Fallback ({rec.errorCategory}): {rec.fromProvider}/{rec.fromModel} →{' '}
                  <strong>
                    {rec.toProvider}/{rec.toModel}
                  </strong>
                </span>
              </div>
            ))}
          </div>
        )}

        {ex.toolLogs && ex.toolLogs.length > 0 && (
          <div className="space-y-1 rounded border border-sky-500/25 bg-sky-500/5 p-2 text-[11px]">
            {ex.toolLogs.map((tl, idx) => (
              <div
                key={`${tl.id}-${idx}`}
                className="flex items-start justify-between gap-1.5"
              >
                <span className="font-mono text-sky-300">[{tl.tool}]</span>
                <span className="flex-1 truncate text-slate-300">
                  {tl.summary}
                </span>
                {typeof tl.durationMs === 'number' && (
                  <span className="shrink-0 font-mono text-[10px] text-slate-400">
                    {`${tl.durationMs}ms${tl.cacheHit ? '·caché' : ''}`}
                  </span>
                )}
                <span
                  className={
                    tl.status === 'ok'
                      ? 'text-emerald-400'
                      : tl.status === 'blocked'
                        ? 'text-amber-300'
                        : 'text-rose-400'
                  }
                >
                  {tl.status}
                </span>
              </div>
            ))}
          </div>
        )}

        {ex.generatedAssetUrls && ex.generatedAssetUrls.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {ex.generatedAssetUrls.map((url, idx) => (
              <img
                key={`${url}-${idx}`}
                src={url}
                alt={`Recurso generado por ${ex.agentName}`}
                className="h-20 w-20 rounded border border-slate-700 object-cover"
              />
            ))}
          </div>
        )}

        {ex.touchedFiles && ex.touchedFiles.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 text-[10.5px]">
            <span className="text-slate-400">Archivos:</span>
            {Array.from(new Set(ex.touchedFiles)).map((f) => (
              <span
                key={f}
                className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-emerald-300"
              >
                {f}
              </span>
            ))}
          </div>
        )}

        {ex.error ? (
          <div className="flex items-start gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 p-2.5 text-[12px] text-rose-200">
            <ShieldAlert size={14} className="mt-0.5 shrink-0" />
            <span>{ex.error}</span>
          </div>
        ) : ex.output ? (
          <MarkdownView content={ex.output} />
        ) : (
          <div className="flex items-center gap-2 text-[12px] text-slate-500">
            {isWorking && (
              <Loader2 size={13} className="animate-spin text-sky-400" />
            )}
            <span>
              {isWorking
                ? 'Generando respuesta independiente...'
                : 'Sin salida.'}
            </span>
          </div>
        )}
      </div>

      {/* Card Footer */}
      <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] px-3 py-1.5 text-[11px] text-slate-500">
        <span className="truncate" title={ex.executionId || ex.specialty}>
          {ex.specialty}
        </span>
        <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
          {typeof ex.waitMs === 'number' && ex.waitMs > 0 && (
            <span
              title="Tiempo en espera de dependencias"
              className="text-amber-300/90"
            >
              esp {(ex.waitMs / 1000).toFixed(2)}s
            </span>
          )}
          {typeof ex.modelCallMs === 'number' && ex.modelCallMs > 0 && (
            <span
              title="Tiempo en llamadas al modelo"
              className="text-indigo-300/90"
            >
              ia {(ex.modelCallMs / 1000).toFixed(2)}s
            </span>
          )}
          {ex.usage && (
            <span
              title={
                ex.usage.source === 'provider_reported'
                  ? 'Tokens reportados por proveedor'
                  : 'Tokens estimados por MINATO'
              }
              className={
                ex.usage.source === 'provider_reported'
                  ? 'text-emerald-300'
                  : 'text-amber-300'
              }
            >
              {ex.usage.totalTokens}t
            </span>
          )}
          <span
            title={
              ex.startedAt
                ? `Inicio: ${ex.startedAt}${ex.finishedAt ? ` · Fin: ${ex.finishedAt}` : ''}`
                : undefined
            }
          >
            {typeof ex.durationMs === 'number'
              ? `${(ex.durationMs / 1000).toFixed(2)}s`
              : `Ronda ${ex.round}`}
          </span>
        </div>
      </div>
    </article>
  );
}
