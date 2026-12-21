import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bot,
  CalendarClock,
  CheckCircle2,
  Clock,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  XCircle,
} from 'lucide-react';
import type { TaskRecord, TaskStatus, TaskType } from '../types';
import { apiFetch, readJsonResponse } from '../utils/http';

interface TasksTabProps {
  tasks: TaskRecord[];
  onRefreshTasks: () => Promise<void>;
  onAlert: (title: string, message: string) => Promise<void>;
}

const STATUS_META: Record<
  TaskStatus,
  { label: string; colorClass: string; badgeClass: string }
> = {
  pending: {
    label: 'Pendiente',
    colorClass: 'text-slate-300',
    badgeClass: 'border-slate-600/50 bg-slate-800/70 text-slate-200',
  },
  queued: {
    label: 'Pendiente / En cola',
    colorClass: 'text-slate-300',
    badgeClass: 'border-slate-600/50 bg-slate-800/70 text-slate-200',
  },
  planned: {
    label: 'Planificada',
    colorClass: 'text-indigo-300',
    badgeClass: 'border-indigo-500/40 bg-indigo-500/15 text-indigo-200',
  },
  running: {
    label: 'En ejecución',
    colorClass: 'text-sky-400',
    badgeClass: 'border-sky-500/40 bg-sky-500/15 text-sky-200',
  },
  paused: {
    label: 'Pausada',
    colorClass: 'text-amber-300',
    badgeClass: 'border-amber-500/40 bg-amber-500/15 text-amber-200',
  },
  completed: {
    label: 'Completada',
    colorClass: 'text-emerald-400',
    badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200',
  },
  failed: {
    label: 'Fallida',
    colorClass: 'text-rose-400',
    badgeClass: 'border-rose-500/40 bg-rose-500/15 text-rose-200',
  },
  cancelled: {
    label: 'Cancelada',
    colorClass: 'text-orange-300',
    badgeClass: 'border-orange-500/40 bg-orange-500/15 text-orange-200',
  },
  needs_intervention: {
    label: 'Requiere intervención',
    colorClass: 'text-fuchsia-300',
    badgeClass: 'border-fuchsia-500/45 bg-fuchsia-500/15 text-fuchsia-200',
  },
};

const TYPE_LABELS: Record<TaskType, string> = {
  global_chat: 'Chat Global',
  image_gen: 'Multimedia',
  repo_import: 'Repositorio',
  doc_analysis: 'Documento',
  agent_task: 'Agente',
};

function computeRealProgress(task: TaskRecord): number {
  if (Array.isArray(task.subtasks) && task.subtasks.length > 0) {
    const done = task.subtasks.filter((s) => s.status === 'completed').length;
    return Math.round((done / task.subtasks.length) * 100);
  }
  if (task.status === 'completed') return 100;
  return Math.max(0, Math.min(100, Number(task.progress || 0)));
}

export function TasksTab({ tasks, onRefreshTasks, onAlert }: TasksTabProps) {
  const [statusFilter, setStatusFilter] = useState<TaskStatus | 'all'>('all');
  const [typeFilter, setTypeFilter] = useState<TaskType | 'all'>('all');
  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState('');

  const hasActive = tasks.some(
    (t) => t.status === 'running' || t.status === 'queued' || t.status === 'pending'
  );

  useEffect(() => {
    if (!hasActive) return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      onRefreshTasks().catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [hasActive, onRefreshTasks]);

  const counts = useMemo(() => {
    const map = {
      total: tasks.length,
      active: 0,
      completed: 0,
      failed: 0,
      paused: 0,
      intervention: 0,
    };
    for (const t of tasks) {
      if (t.status === 'running' || t.status === 'queued' || t.status === 'pending' || t.status === 'planned') {
        map.active += 1;
      } else if (t.status === 'completed') {
        map.completed += 1;
      } else if (t.status === 'failed') {
        map.failed += 1;
      } else if (t.status === 'paused') {
        map.paused += 1;
      } else if (t.status === 'needs_intervention') {
        map.intervention += 1;
      }
    }
    return map;
  }, [tasks]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tasks.filter((t) => {
      if (statusFilter !== 'all' && t.status !== statusFilter) return false;
      if (typeFilter !== 'all' && t.type !== typeFilter) return false;
      if (q) {
        const hay = `${t.id} ${t.title} ${t.description || ''} ${t.projectId || ''} ${t.agentIds.join(' ')} ${(t.skills || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tasks, statusFilter, typeFilter, search]);

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshTasks();
    } finally {
      setRefreshing(false);
    }
  };

  const runTaskAction = async (
    task: TaskRecord,
    action: 'cancel' | 'pause' | 'resume' | 'retry',
    errorTitle: string
  ) => {
    setBusyTaskId(task.id);
    try {
      const res = await apiFetch(
        `/api/tasks/${encodeURIComponent(task.id)}/${action}`,
        { method: 'POST' }
      );
      await readJsonResponse(res, errorTitle);
      await onRefreshTasks();
    } catch (err: unknown) {
      await onAlert('Centro de tareas', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTaskId('');
    }
  };

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      <div className="surface-panel flex flex-wrap items-center justify-between gap-3 border-b px-6 py-3">
        <div className="flex items-center gap-2.5">
          <Activity size={17} className="text-orange-400" />
          <div>
            <h2 className="text-[14px] font-semibold text-slate-100">
              Centro de Tareas y Coordinación
            </h2>
            <p className="text-[12px] text-slate-400">
              Ejecuciones reales, dependencias, agentes asignados, Skills y control operativo con trazabilidad en Historial
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar tarea, ID, agente..."
            aria-label="Buscar tareas"
            className="field-input w-48 py-1.5 text-[12px]"
          />

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as TaskStatus | 'all')}
            aria-label="Filtrar por estado"
            className="field-input py-1.5 text-[12px]"
          >
            <option value="all">Todos los estados</option>
            <option value="pending">Pendientes</option>
            <option value="queued">En cola</option>
            <option value="planned">Planificadas</option>
            <option value="running">En ejecución</option>
            <option value="paused">Pausadas</option>
            <option value="completed">Completadas</option>
            <option value="failed">Fallidas</option>
            <option value="cancelled">Canceladas</option>
            <option value="needs_intervention">Requieren intervención</option>
          </select>

          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as TaskType | 'all')}
            aria-label="Filtrar por tipo"
            className="field-input py-1.5 text-[12px]"
          >
            <option value="all">Todos los tipos</option>
            <option value="global_chat">Chat Global</option>
            <option value="image_gen">Multimedia</option>
            <option value="repo_import">Repositorios</option>
            <option value="doc_analysis">Documentos</option>
            <option value="agent_task">Agentes</option>
          </select>

          <button
            type="button"
            onClick={handleManualRefresh}
            className="btn-base py-1.5 text-[12px]"
          >
            <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
            Actualizar
          </button>
        </div>
      </div>

      {/* Real derived summary strip */}
      <div className="grid grid-cols-2 gap-2.5 border-b border-[var(--border-hairline)] px-6 py-3 sm:grid-cols-3 lg:grid-cols-6">
        {[
          { label: 'Total', value: counts.total, cls: 'text-slate-100' },
          { label: 'Activas / Plan', value: counts.active, cls: 'text-sky-300' },
          { label: 'Completadas', value: counts.completed, cls: 'text-emerald-300' },
          { label: 'Pausadas', value: counts.paused, cls: 'text-amber-300' },
          { label: 'Fallidas', value: counts.failed, cls: 'text-rose-300' },
          { label: 'Intervención', value: counts.intervention, cls: 'text-fuchsia-300' },
        ].map((card) => (
          <div
            key={card.label}
            className="rounded-lg border border-slate-800/80 bg-slate-950/45 px-3 py-2"
          >
            <div className="text-[11px] text-slate-400">{card.label}</div>
            <div className={`font-mono text-[16px] font-semibold tabular-nums ${card.cls}`}>
              {card.value}
            </div>
          </div>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        {filtered.length === 0 ? (
          <div className="mx-auto max-w-xl rounded-xl border border-dashed border-slate-800 p-10 text-center text-[13px] text-slate-500">
            No hay tareas registradas con los filtros actuales.
          </div>
        ) : (
          <div className="mx-auto max-w-5xl space-y-3">
            {filtered.map((task) => {
              const st = STATUS_META[task.status] || STATUS_META.queued;
              const progress = computeRealProgress(task);
              const isBusy = busyTaskId === task.id;
              return (
                <article
                  key={task.id}
                  className="surface-panel space-y-3 rounded-xl border border-slate-800/90 p-4 transition-colors hover:border-orange-500/35"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-300">
                          {TYPE_LABELS[task.type] || task.type}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-semibold ${st.badgeClass}`}
                        >
                          {task.status === 'completed' && <CheckCircle2 size={11} />}
                          {task.status === 'failed' && <XCircle size={11} />}
                          {task.status === 'paused' && <Pause size={11} />}
                          {task.status === 'planned' && <CalendarClock size={11} />}
                          {task.status === 'needs_intervention' && <AlertTriangle size={11} />}
                          {(task.status === 'running' || task.status === 'queued' || task.status === 'pending') && (
                            <Clock size={11} />
                          )}
                          {st.label}
                        </span>
                        {task.priority && task.priority !== 'normal' && (
                          <span className="rounded border border-orange-500/30 bg-orange-500/10 px-1.5 py-0.5 font-mono text-[10px] uppercase text-orange-200">
                            {task.priority}
                          </span>
                        )}
                        <span className="font-mono text-[10.5px] text-slate-500">
                          {task.id}
                        </span>
                      </div>

                      <h3 className="text-[13.5px] font-semibold text-slate-100">
                        {task.title}
                      </h3>
                      {task.description && (
                        <p className="text-[12px] text-slate-400">{task.description}</p>
                      )}

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-slate-400">
                        {task.projectId && (
                          <span className="font-mono text-cyan-300">
                            Proyecto: {task.projectId}
                          </span>
                        )}
                        {task.agentIds.length > 0 && (
                          <span className="inline-flex items-center gap-1 text-emerald-300">
                            <Bot size={11} />
                            {task.agentIds.join(', ')}
                          </span>
                        )}
                        {task.skills && task.skills.length > 0 && (
                          <span className="font-mono text-[11px] text-violet-300">
                            Skills: {task.skills.length}
                          </span>
                        )}
                        {task.providers && task.providers.length > 0 && (
                          <span className="font-mono text-[11px] text-indigo-300">
                            Proveedores: {task.providers.join(', ')}
                          </span>
                        )}
                        {task.dependsOn.length > 0 && (
                          <span className="font-mono text-[11px] text-slate-400">
                            Depende de: {task.dependsOn.join(', ')}
                          </span>
                        )}
                        {typeof task.durationMs === 'number' && (
                          <span className="font-mono tabular-nums">
                            {task.durationMs} ms
                          </span>
                        )}
                        <span className="font-mono text-[11px] text-slate-500">
                          {new Date(task.startedAt).toLocaleString()}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {(task.status === 'running' || task.status === 'queued' || task.status === 'pending') && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => runTaskAction(task, 'pause', 'No se pudo pausar la tarea.')}
                          className="btn-base px-2.5 py-1 text-[11px] text-amber-200"
                        >
                          <Pause size={11} />
                          Pausar
                        </button>
                      )}
                      {task.status === 'paused' && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => runTaskAction(task, 'resume', 'No se pudo reanudar la tarea.')}
                          className="btn-base px-2.5 py-1 text-[11px] text-sky-200"
                        >
                          <Play size={11} />
                          Reanudar
                        </button>
                      )}
                      {(task.status === 'failed' || task.status === 'cancelled' || task.status === 'needs_intervention') && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => runTaskAction(task, 'retry', 'No se pudo reintentar la tarea.')}
                          className="btn-base px-2.5 py-1 text-[11px] text-emerald-200"
                        >
                          <RotateCcw size={11} />
                          Reintentar
                        </button>
                      )}
                      {(task.status === 'running' || task.status === 'queued' || task.status === 'pending' || task.status === 'paused') && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => runTaskAction(task, 'cancel', 'No se pudo cancelar la tarea.')}
                          className="btn-base btn-danger px-2.5 py-1 text-[11px]"
                        >
                          <Square size={10} />
                          Cancelar
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Verified progress bar */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] text-slate-400">
                      <span>
                        Progreso verificable
                        {task.subtasks && task.subtasks.length > 0
                          ? ` (${task.subtasks.filter((s) => s.status === 'completed').length}/${task.subtasks.length} subtareas)`
                          : ''}
                      </span>
                      <span className="font-mono tabular-nums text-slate-200">{progress}%</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-900">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-orange-500 to-amber-400 transition-all"
                        style={{ width: `${progress}%` }}
                      />
                    </div>
                  </div>

                  {task.subtasks && task.subtasks.length > 0 && (
                    <div className="grid grid-cols-1 gap-1.5 border-t border-[var(--border-hairline)] pt-2 sm:grid-cols-2">
                      {task.subtasks.map((sub) => (
                        <div
                          key={sub.id}
                          className="flex items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-950/45 px-2.5 py-1.5 text-[11.5px]"
                        >
                          <span className="truncate text-slate-200">{sub.title}</span>
                          <span className="shrink-0 font-mono text-[10px] text-slate-400">
                            {STATUS_META[sub.status]?.label || sub.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {task.resultSummary && (
                    <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-[12px] text-emerald-200">
                      {task.resultSummary}
                    </div>
                  )}

                  {task.error && (
                    <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 font-mono text-[11.5px] text-rose-200">
                      {task.error}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
