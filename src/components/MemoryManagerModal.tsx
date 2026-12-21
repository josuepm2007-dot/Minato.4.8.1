import React, { useCallback, useEffect, useState } from 'react';
import {
  Brain,
  Edit3,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { AgentProfile, MemoryItem, MemoryScope, MemoryTier } from '../types';
import { apiFetch, readJsonResponse } from '../utils/http';

interface MemoryManagerModalProps {
  open: boolean;
  onClose: () => void;
  activeProjectPath: string;
  agents: AgentProfile[];
  initialScope?: MemoryScope | 'all';
  initialScopeId?: string;
}

const SCOPE_LABELS: Record<MemoryScope, string> = {
  global: 'Global',
  project: 'Proyecto',
  conversation: 'Conversación',
  agent: 'Agente',
  task_history: 'Historial de tareas',
  short_term: 'Corto plazo',
  long_term: 'Largo plazo',
};

const TIER_LABELS: Record<MemoryTier, string> = {
  short_term: 'Corto plazo',
  project: 'Proyecto',
  long_term: 'Largo plazo',
};

export function MemoryManagerModal({
  open,
  onClose,
  activeProjectPath,
  agents,
  initialScope = 'all',
  initialScopeId = '',
}: MemoryManagerModalProps) {
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [scopeFilter, setScopeFilter] = useState<MemoryScope | 'all'>(
    initialScope
  );
  const [tierFilter, setTierFilter] = useState<MemoryTier | 'all'>('all');
  const [semanticMode, setSemanticMode] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Form state (create / edit)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formScope, setFormScope] = useState<MemoryScope>('global');
  const [formScopeId, setFormScopeId] = useState('global');
  const [formTitle, setFormTitle] = useState('');
  const [formContent, setFormContent] = useState('');
  const [formTags, setFormTags] = useState('');
  const [formPinned, setFormPinned] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setScopeFilter(initialScope);
      if (initialScope !== 'all') {
        setFormScope(initialScope);
        setFormScopeId(
          initialScopeId ||
            (initialScope === 'project' ? activeProjectPath : 'global')
        );
      }
    }
  }, [open, initialScope, initialScopeId, activeProjectPath]);

  const loadMemories = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const params = new URLSearchParams();
      if (scopeFilter !== 'all') params.set('scope', scopeFilter);
      if (tierFilter !== 'all') params.set('tier', tierFilter);
      if (searchQuery.trim()) params.set('q', searchQuery.trim());
      if (semanticMode && searchQuery.trim()) {
        const res = await apiFetch(`/api/memory/search?${params.toString()}`);
        const data = await readJsonResponse<{
          results?: Array<{ item: MemoryItem; score: number }>;
        }>(res, 'Error buscando en memoria.');
        setItems((data.results || []).map((r) => r.item));
      } else {
        const res = await apiFetch(`/api/memory?${params.toString()}`);
        const data = await readJsonResponse<{ items?: MemoryItem[] }>(
          res,
          'Error cargando memoria.'
        );
        setItems(data.items || []);
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [scopeFilter, tierFilter, semanticMode, searchQuery]);

  useEffect(() => {
    if (open) {
      loadMemories();
    }
  }, [open, loadMemories]);

  const resetForm = () => {
    setEditingId(null);
    setFormScope(scopeFilter === 'all' ? 'global' : scopeFilter);
    setFormScopeId(
      scopeFilter === 'project'
        ? activeProjectPath
        : scopeFilter === 'agent'
          ? agents[0]?.id || ''
          : 'global'
    );
    setFormTitle('');
    setFormContent('');
    setFormTags('');
    setFormPinned(false);
  };

  const startEdit = (item: MemoryItem) => {
    setEditingId(item.id);
    setFormScope(item.scope);
    setFormScopeId(item.scopeId);
    setFormTitle(item.title);
    setFormContent(item.content);
    setFormTags(item.tags.join(', '));
    setFormPinned(item.pinned);
  };

  const handleScopeChange = (nextScope: MemoryScope) => {
    setFormScope(nextScope);
    if (nextScope === 'global') setFormScopeId('global');
    else if (nextScope === 'project') setFormScopeId(activeProjectPath || '');
    else if (nextScope === 'agent') setFormScopeId(agents[0]?.id || '');
    else setFormScopeId('');
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formTitle.trim() || !formContent.trim()) {
      setErrorMsg('Título y contenido son obligatorios.');
      return;
    }
    setSaving(true);
    setErrorMsg('');
    try {
      const tags = formTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 12);

      if (editingId) {
        const res = await apiFetch(`/api/memory/${encodeURIComponent(editingId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: formTitle.trim(),
            content: formContent.trim(),
            tags,
            pinned: formPinned,
          }),
        });
        await readJsonResponse(res, 'Error actualizando memoria.');
      } else {
        const res = await apiFetch('/api/memory', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scope: formScope,
            scopeId:
              formScopeId.trim() ||
              (formScope === 'project' ? activeProjectPath : 'global'),
            title: formTitle.trim(),
            content: formContent.trim(),
            tags,
            pinned: formPinned,
          }),
        });
        await readJsonResponse(res, 'Error guardando memoria.');
      }
      resetForm();
      await loadMemories();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePin = async (item: MemoryItem) => {
    try {
      const res = await apiFetch(`/api/memory/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: !item.pinned }),
      });
      await readJsonResponse(res, 'No se pudo fijar/desfijar.');
      await loadMemories();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const res = await apiFetch(`/api/memory/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      await readJsonResponse(res, 'No se pudo eliminar.');
      if (editingId === id) resetForm();
      await loadMemories();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Gestor de Memoria Compartida"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
    >
      <div className="surface-panel flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-4 border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Brain size={17} className="text-sky-400" />
            <div>
              <h3 className="text-[14.5px] font-semibold text-slate-100">
                Memoria compartida y aislada por ámbito
              </h3>
              <p className="text-[12px] text-slate-400">
                Contexto persistente para Chat IA, Chat Global, Agentes y Proyectos
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar gestor de memoria"
            className="btn-base btn-ghost p-1.5 text-slate-400 hover:text-slate-100"
          >
            <X size={16} />
          </button>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1.35fr_1fr]">
          {/* Left: Memory List */}
          <div className="flex min-h-0 flex-col border-b border-[var(--border-hairline)] lg:border-r lg:border-b-0">
            <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-hairline)] p-3.5">
              <div className="relative min-w-[180px] flex-1">
                <Search
                  size={13}
                  className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-500"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Buscar por título, contenido o etiqueta..."
                  className="field-input w-full py-1.5 pl-8 text-[12.5px]"
                />
              </div>
              <select
                value={scopeFilter}
                onChange={(e) =>
                  setScopeFilter(e.target.value as MemoryScope | 'all')
                }
                aria-label="Filtrar por ámbito"
                className="field-input py-1.5 text-[12.5px]"
              >
                <option value="all">Todos los ámbitos</option>
                <option value="global">Global</option>
                <option value="project">Proyecto</option>
                <option value="agent">Agente</option>
                <option value="conversation">Conversación</option>
                <option value="task_history">Historial de tareas</option>
                <option value="short_term">Corto plazo</option>
                <option value="long_term">Largo plazo</option>
              </select>
              <select
                value={tierFilter}
                onChange={(e) =>
                  setTierFilter(e.target.value as MemoryTier | 'all')
                }
                aria-label="Filtrar por nivel de memoria"
                className="field-input py-1.5 text-[12.5px]"
              >
                <option value="all">Todos los niveles</option>
                <option value="short_term">Nivel: Corto plazo</option>
                <option value="project">Nivel: Proyecto</option>
                <option value="long_term">Nivel: Largo plazo</option>
              </select>
              <label className="flex cursor-pointer items-center gap-1.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-input)] px-2 py-1.5 text-[11.5px] text-slate-300">
                <input
                  type="checkbox"
                  checked={semanticMode}
                  onChange={(e) => setSemanticMode(e.target.checked)}
                  className="h-3.5 w-3.5 accent-sky-400"
                />
                BM25
              </label>
              <button
                type="button"
                onClick={loadMemories}
                disabled={loading}
                className="btn-base py-1.5 text-[12px]"
              >
                <RefreshCw
                  size={12}
                  className={loading ? 'animate-spin' : ''}
                />
                Actualizar
              </button>
            </div>

            {errorMsg && (
              <div className="mx-3.5 mt-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">
                {errorMsg}
              </div>
            )}

            <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3.5">
              {items.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-800 p-6 text-center text-[12.5px] text-slate-500">
                  No hay registros de memoria para este filtro. Crea una regla o conocimiento persistente en el panel derecho.
                </div>
              ) : (
                items.map((item) => (
                  <div
                    key={item.id}
                    className={`rounded-lg border p-3 transition-colors ${
                      editingId === item.id
                        ? 'border-sky-500/50 bg-sky-500/10'
                        : 'border-[var(--border-hairline)] bg-[var(--bg-input)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[10.5px] text-indigo-300">
                            {SCOPE_LABELS[item.scope]}
                          </span>
                          {item.tier && (
                            <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                              {TIER_LABELS[item.tier]}
                            </span>
                          )}
                          {item.pinned && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-400">
                              <Pin size={11} />
                              Fijada
                            </span>
                          )}
                          <h4 className="truncate text-[13px] font-semibold text-slate-100">
                            {item.title}
                          </h4>
                        </div>
                        {item.scopeId && item.scopeId !== 'global' && (
                          <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
                            Ámbito: {item.scopeId}
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleTogglePin(item)}
                          title={item.pinned ? 'Desfijar' : 'Fijar memoria'}
                          className="btn-base btn-ghost p-1 text-slate-400 hover:text-amber-300"
                        >
                          {item.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                        </button>
                        <button
                          type="button"
                          onClick={() => startEdit(item)}
                          title="Editar memoria"
                          className="btn-base btn-ghost p-1 text-slate-400 hover:text-sky-300"
                        >
                          <Edit3 size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(item.id)}
                          title="Eliminar memoria"
                          className="btn-base btn-ghost p-1 text-slate-400 hover:text-rose-400"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>

                    <p className="mt-2 whitespace-pre-wrap text-[12.5px] leading-relaxed text-slate-300">
                      {item.content}
                    </p>

                    {item.tags.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {item.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded border border-slate-700/70 bg-slate-800/70 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-300"
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Right: Create / Edit Form */}
          <form
            onSubmit={handleSave}
            className="flex min-h-0 flex-col justify-between overflow-y-auto p-4"
          >
            <div className="space-y-3.5">
              <div className="flex items-center justify-between">
                <h4 className="text-[13.5px] font-semibold text-slate-100">
                  {editingId ? 'Editar memoria' : 'Nueva entrada de memoria'}
                </h4>
                {editingId && (
                  <button
                    type="button"
                    onClick={resetForm}
                    className="btn-base btn-ghost px-2 py-1 text-[11.5px]"
                  >
                    <Plus size={12} />
                    Nueva
                  </button>
                )}
              </div>

              {!editingId && (
                <>
                  <div className="space-y-1">
                    <label className="text-[12px] font-medium text-slate-300">
                      Ámbito de aislamiento
                    </label>
                    <select
                      value={formScope}
                      onChange={(e) =>
                        handleScopeChange(e.target.value as MemoryScope)
                      }
                      className="field-input w-full text-[12.5px]"
                    >
                      <option value="global">Global (todo el estudio)</option>
                      <option value="project">Proyecto activo</option>
                      <option value="agent">Agente específico</option>
                      <option value="conversation">Conversación</option>
                      <option value="task_history">Historial de tareas</option>
                      <option value="short_term">Corto plazo (sesión)</option>
                      <option value="long_term">Largo plazo (permanente)</option>
                    </select>
                  </div>

                  {formScope !== 'global' && (
                    <div className="space-y-1">
                      <label className="text-[12px] font-medium text-slate-300">
                        Identificador del ámbito
                      </label>
                      {formScope === 'agent' && agents.length > 0 ? (
                        <select
                          value={formScopeId}
                          onChange={(e) => setFormScopeId(e.target.value)}
                          className="field-input w-full text-[12.5px]"
                        >
                          {agents.map((ag) => (
                            <option key={ag.id} value={ag.id}>
                              {ag.name} ({ag.specialty})
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type="text"
                          value={formScopeId}
                          onChange={(e) => setFormScopeId(e.target.value)}
                          placeholder={
                            formScope === 'project'
                              ? activeProjectPath || '/ruta/proyecto'
                              : 'ID de sesión o conversación'
                          }
                          className="field-input w-full font-mono text-[12px]"
                        />
                      )}
                    </div>
                  )}
                </>
              )}

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Título
                </label>
                <input
                  type="text"
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="Ej. Convenciones de API, Estilo visual, Reglas de TypeScript"
                  className="field-input w-full text-[12.5px]"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Contenido / Conocimiento
                </label>
                <textarea
                  rows={6}
                  value={formContent}
                  onChange={(e) => setFormContent(e.target.value)}
                  placeholder="Describe decisiones de arquitectura, restricciones o contexto que los agentes deban recordar..."
                  className="field-input w-full resize-none text-[12.5px]"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Etiquetas (separadas por coma)
                </label>
                <input
                  type="text"
                  value={formTags}
                  onChange={(e) => setFormTags(e.target.value)}
                  placeholder="arquitectura, seguridad, ui"
                  className="field-input w-full text-[12.5px]"
                />
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-slate-200">
                <input
                  type="checkbox"
                  checked={formPinned}
                  onChange={(e) => setFormPinned(e.target.checked)}
                  className="h-4 w-4 accent-sky-400"
                />
                Fijar siempre en el contexto prioritario
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2 border-t border-[var(--border-hairline)] pt-4">
              <button
                type="button"
                onClick={resetForm}
                className="btn-base text-[12.5px]"
              >
                Limpiar
              </button>
              <button
                type="submit"
                disabled={saving}
                className="btn-base btn-primary text-[12.5px]"
              >
                {saving
                  ? 'Guardando...'
                  : editingId
                    ? 'Guardar cambios'
                    : 'Guardar memoria'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
