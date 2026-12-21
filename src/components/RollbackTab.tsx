import React, { useMemo, useState } from 'react';
import { CheckSquare, RefreshCw, RotateCcw, Square, Trash2 } from 'lucide-react';
import type { BackupEntry } from '../types';
import { apiFetch, readJsonResponse, requestServerApproval } from '../utils/http';

interface RollbackTabProps {
  backups: BackupEntry[];
  onRefresh: () => Promise<void>;
  onRefreshWorkspace: () => Promise<void>;
  onConfirm: (
    title: string,
    message: string,
    variant?: 'info' | 'warning' | 'danger'
  ) => Promise<boolean>;
  onAlert: (title: string, message: string) => Promise<void>;
}

type BackupFilterKind = 'all' | 'deleted' | 'edit';

export function RollbackTab({
  backups,
  onRefresh,
  onRefreshWorkspace,
  onConfirm,
  onAlert,
}: RollbackTabProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [filterKind, setFilterKind] = useState<BackupFilterKind>('all');
  const [busy, setBusy] = useState(false);

  const isDeletedBackup = (b: BackupEntry): boolean =>
    Boolean(b.isDeleted || b.kind === 'deleted' || b.timestamp.startsWith('before-delete-'));

  const counts = useMemo(() => {
    let deleted = 0;
    let edit = 0;
    for (const b of backups) {
      if (isDeletedBackup(b)) deleted += 1;
      else edit += 1;
    }
    return { all: backups.length, deleted, edit };
  }, [backups]);

  const visibleBackups = useMemo(() => {
    if (filterKind === 'deleted') return backups.filter(isDeletedBackup);
    if (filterKind === 'edit') return backups.filter((b) => !isDeletedBackup(b));
    return backups;
  }, [backups, filterKind]);

  const validSelectedIds = useMemo(
    () =>
      Array.from(selectedIds).filter((id) => backups.some((b) => b.id === id)),
    [selectedIds, backups]
  );

  const allVisibleSelected =
    visibleBackups.length > 0 &&
    visibleBackups.every((b) => selectedIds.has(b.id));

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const b of visibleBackups) next.delete(b.id);
      } else {
        for (const b of visibleBackups) next.add(b.id);
      }
      return next;
    });
  };

  const handleRestoreSingle = async (backupId: string) => {
    const target = backups.find((b) => b.id === backupId);
    const deleted = target ? isDeletedBackup(target) : false;
    const ok = await onConfirm(
      deleted ? 'Recuperar archivo eliminado' : 'Confirmar restauración',
      deleted
        ? `Se recuperará el archivo eliminado en su ruta original (recreando carpetas si hace falta).\n\n${backupId}`
        : `Se restaurará esta copia y se guardará la versión actual como respaldo de seguridad. ¿Continuar?\n\n${backupId}`,
      'warning'
    );
    if (!ok) return;

    setBusy(true);
    try {
      const approvalToken = await requestServerApproval('backup_restore', {
        backupId,
      });
      const res = await apiFetch('/api/backups/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupId, approvalToken }),
      });
      const data = await readJsonResponse<{ restored: string }>(
        res,
        'Error restaurando backup.'
      );
      await onAlert('MINATO Beta', `Archivo restaurado:\n${data.restored}`);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(backupId);
        return next;
      });
      await onRefresh();
      await onRefreshWorkspace();
    } catch (err: unknown) {
      await onAlert('Error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreSelected = async () => {
    if (validSelectedIds.length === 0) return;
    if (validSelectedIds.length === 1) {
      await handleRestoreSingle(validSelectedIds[0]);
      return;
    }
    const ok = await onConfirm(
      'Restauración masiva de archivos',
      `¿Restaurar ${validSelectedIds.length} archivo(s) seleccionado(s)?\nLos archivos existentes se respaldarán automáticamente y los eliminados se recrearán intactos.`,
      'warning'
    );
    if (!ok) return;

    setBusy(true);
    try {
      const approvalToken = await requestServerApproval('backup_restore', {
        backupIds: validSelectedIds,
      });
      const res = await apiFetch('/api/backups/restore-bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupIds: validSelectedIds, approvalToken }),
      });
      const data = await readJsonResponse<{
        restored?: Array<{ backupId: string; restored: string }>;
        failed?: Array<{ backupId: string; error: string }>;
      }>(res, 'Error ejecutando restauración masiva.');
      const okCount = data.restored?.length || 0;
      const failCount = data.failed?.length || 0;
      const detail =
        failCount > 0
          ? `Restaurados: ${okCount}\nFallidos: ${failCount}\n${(data.failed || [])
              .slice(0, 5)
              .map((f) => `- ${f.backupId}: ${f.error}`)
              .join('\n')}`
          : `Se restauraron correctamente ${okCount} archivo(s) sin pérdida de datos.`;
      await onAlert('Restauración masiva', detail);
      setSelectedIds(new Set());
      await onRefresh();
      await onRefreshWorkspace();
    } catch (err: unknown) {
      await onAlert('Error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      {/* Header */}
      <div className="surface-panel flex flex-wrap items-center justify-between gap-4 border-b px-6 py-3">
        <div>
          <h2 className="text-[14px] font-semibold text-slate-100">
            Historial de copias y recuperación de archivos
          </h2>
          <p className="tabular-nums text-[12px] text-slate-400">
            {counts.all} respaldo(s) en total · {counts.deleted} archivo(s) eliminado(s) recuperable(s)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-0.5 text-[11.5px]">
            <button
              type="button"
              onClick={() => setFilterKind('all')}
              className={`rounded-md px-2.5 py-1 transition-colors ${
                filterKind === 'all'
                  ? 'bg-[#A78BFA]/20 text-[#E9D5FF]'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Todos ({counts.all})
            </button>
            <button
              type="button"
              onClick={() => setFilterKind('deleted')}
              className={`rounded-md px-2.5 py-1 transition-colors ${
                filterKind === 'deleted'
                  ? 'bg-[#00BFFF]/20 text-[#7DD3FC]'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Eliminados ({counts.deleted})
            </button>
            <button
              type="button"
              onClick={() => setFilterKind('edit')}
              className={`rounded-md px-2.5 py-1 transition-colors ${
                filterKind === 'edit'
                  ? 'bg-[#A78BFA]/20 text-[#E9D5FF]'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Ediciones ({counts.edit})
            </button>
          </div>

          <button
            type="button"
            disabled={busy}
            onClick={onRefresh}
            className="btn-base py-1.5 text-[12px]"
          >
            <RefreshCw size={13} />
            Actualizar
          </button>
          <button
            type="button"
            disabled={busy || visibleBackups.length === 0}
            onClick={toggleSelectAllVisible}
            className="btn-base py-1.5 text-[12px]"
          >
            {allVisibleSelected ? <CheckSquare size={13} /> : <Square size={13} />}
            {allVisibleSelected ? 'Deseleccionar' : 'Seleccionar todos'}
          </button>
          <button
            type="button"
            disabled={busy || validSelectedIds.length === 0}
            onClick={handleRestoreSelected}
            className="btn-base btn-primary py-1.5 text-[12px] disabled:opacity-50"
          >
            <RotateCcw size={13} />
            {validSelectedIds.length > 1
              ? `Restaurar seleccionados (${validSelectedIds.length})`
              : 'Restaurar seleccionado'}
          </button>
        </div>
      </div>

      {/* Table / Empty State */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {visibleBackups.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-6 py-16 text-center">
            <RotateCcw size={24} className="mb-3 text-slate-600" />
            <h3 className="text-[14px] font-semibold text-slate-300">
              {filterKind === 'deleted'
                ? 'Sin archivos eliminados recuperables en este proyecto'
                : 'Sin copias de seguridad registradas'}
            </h3>
            <p className="mt-1.5 max-w-md text-[13px] text-slate-500">
              Cada edición guardada o archivo eliminado crea automáticamente un respaldo reversible aquí sin perder contenido.
            </p>
          </div>
        ) : (
          <table className="w-full border-collapse text-left">
            <thead className="surface-panel sticky top-0 border-b text-[12px] font-medium text-slate-400 backdrop-blur-md">
              <tr>
                <th className="w-10 px-4 py-2.5">
                  <span className="sr-only">Seleccionar</span>
                </th>
                <th className="px-4 py-2.5">Tipo</th>
                <th className="px-4 py-2.5">Marca temporal</th>
                <th className="px-4 py-2.5">Archivo</th>
                <th className="px-4 py-2.5 text-right">Tamaño</th>
                <th className="px-4 py-2.5 text-right">Acción</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 font-mono text-[12.5px]">
              {visibleBackups.map((b) => {
                const selected = selectedIds.has(b.id);
                const deleted = isDeletedBackup(b);
                return (
                  <tr
                    key={b.id}
                    onClick={() => toggleSelect(b.id)}
                    className={`cursor-pointer transition-colors ${
                      selected
                        ? 'bg-[#A78BFA]/15 text-slate-100'
                        : 'text-slate-300 hover:bg-slate-800/40'
                    }`}
                  >
                    <td className="px-4 py-2.5">
                      {selected ? (
                        <CheckSquare size={14} className="text-[#00BFFF]" />
                      ) : (
                        <Square size={14} className="text-slate-500" />
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 font-sans">
                      {deleted ? (
                        <span className="inline-flex items-center gap-1 rounded border border-[#00BFFF]/35 bg-[#00BFFF]/15 px-2 py-0.5 text-[10.5px] font-medium text-[#7DD3FC]">
                          <Trash2 size={10} />
                          Eliminado
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded border border-[#A78BFA]/30 bg-[#A78BFA]/10 px-2 py-0.5 text-[10.5px] text-[#DDD6FE]">
                          Edición
                        </span>
                      )}
                    </td>
                    <td className="tabular-nums whitespace-nowrap px-4 py-2.5 text-slate-400">
                      {b.timestamp}
                    </td>
                    <td className="px-4 py-2.5 text-sky-300">
                      {b.relative_path}
                    </td>
                    <td className="tabular-nums whitespace-nowrap px-4 py-2.5 text-right text-slate-400">
                      {b.size.toLocaleString('es-ES')} B
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right font-sans">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleRestoreSingle(b.id);
                        }}
                        className="btn-base px-2.5 py-1 text-[11px] text-[#7DD3FC] disabled:opacity-50"
                      >
                        <RotateCcw size={11} />
                        {deleted ? 'Recuperar' : 'Restaurar'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
