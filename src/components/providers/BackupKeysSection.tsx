import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Clock,
  Edit3,
  Eye,
  EyeOff,
  FlaskConical,
  KeyRound,
  Layers,
  Plus,
  Power,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type {
  KeyHealthRecord,
  KeyStatus,
  ProviderResilienceSnapshot,
  PublicBackupKey,
  PublicProvider,
} from '../../types';
import {
  MAX_KEYS_PER_PROVIDER,
  sanitizeClientApiKey,
} from '../../utils/providerStorage';
import { formatRemainingCooldown } from './ProviderIntelligenceDashboard';

interface BackupKeysSectionProps {
  providerName: string;
  providerRecord?: PublicProvider;
  providerResilience?: ProviderResilienceSnapshot;
  savedBackups: PublicBackupKey[];
  rotatingKey: boolean;
  backupLabel: string;
  onBackupLabelChange: (val: string) => void;
  backupKeyInput: string;
  onBackupKeyInputChange: (val: string) => void;
  showBackupKey: boolean;
  onToggleShowBackupKey: () => void;
  onRotateKey: (input: {
    name: string;
    backupIndex?: number;
    archiveOldKey?: boolean;
    markOldExhausted?: boolean;
    reactivateBackupIndex?: number;
    deleteBackupIndex?: number;
  }) => Promise<void>;
  onAddPoolKeys: (
    providerName: string,
    keys: Array<{
      label?: string;
      key: string;
      enabled?: boolean;
      priority?: number;
      weight?: number;
    }>
  ) => Promise<void>;
  onUpdatePoolKey: (
    providerName: string,
    keyId: string,
    patch: {
      label?: string;
      key?: string;
      enabled?: boolean;
      exhausted?: boolean;
      priority?: number;
      weight?: number;
      reactivate?: boolean;
    },
    metaHint?: { keyPreview?: string; slot?: 'primary' | 'backup'; backupIndex?: number }
  ) => Promise<void>;
  onDeletePoolKey: (
    providerName: string,
    keyId: string,
    metaHint?: { keyPreview?: string; slot?: 'primary' | 'backup'; backupIndex?: number }
  ) => Promise<void>;
  onTestPoolKey: (providerName: string, keyId: string) => Promise<void>;
}

const STATUS_BADGE: Record<KeyStatus, { label: string; cls: string }> = {
  available: {
    label: 'Disponible',
    cls: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  },
  in_use: {
    label: 'En uso',
    cls: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
  },
  rate_limited: {
    label: 'Rate Limit',
    cls: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  },
  quota_exhausted: {
    label: 'Cuota agotada',
    cls: 'border-orange-500/30 bg-orange-500/10 text-orange-300',
  },
  invalid_key: {
    label: 'Key inválida',
    cls: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
  },
  insufficient_permissions: {
    label: 'Permisos (403)',
    cls: 'border-rose-500/30 bg-rose-500/10 text-rose-200',
  },
  service_unavailable: {
    label: 'No disponible',
    cls: 'border-amber-500/30 bg-amber-500/10 text-amber-200',
  },
  disabled: {
    label: 'Deshabilitada',
    cls: 'border-slate-600/40 bg-slate-800/60 text-slate-400',
  },
  pending_verification: {
    label: 'Pendiente',
    cls: 'border-indigo-500/30 bg-indigo-500/10 text-indigo-300',
  },
};

export function BackupKeysSection({
  providerName,
  providerRecord,
  providerResilience,
  savedBackups,
  rotatingKey,
  backupLabel,
  onBackupLabelChange,
  backupKeyInput,
  onBackupKeyInputChange,
  showBackupKey,
  onToggleShowBackupKey,
  onRotateKey,
  onAddPoolKeys,
  onUpdatePoolKey,
  onDeletePoolKey,
  onTestPoolKey,
}: BackupKeysSectionProps) {
  const [addMode, setAddMode] = useState<'single' | 'batch'>('single');
  const [newPriority, setNewPriority] = useState(2);
  const [newWeight, setNewWeight] = useState(1);
  const [batchText, setBatchText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [testingKeyId, setTestingKeyId] = useState<string | null>(null);
  const [editingKeyId, setEditingKeyId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editPriority, setEditPriority] = useState(1);
  const [editWeight, setEditWeight] = useState(1);
  const [editSecret, setEditSecret] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const poolKeys: KeyHealthRecord[] = useMemo(() => {
    if (providerResilience?.keys && providerResilience.keys.length > 0) {
      return providerResilience.keys;
    }
    const items: KeyHealthRecord[] = [];
    if (providerRecord?.hasKey && providerRecord.primaryKeyId) {
      items.push({
        keyId: providerRecord.primaryKeyId,
        providerName,
        slot: 'primary',
        backupIndex: -1,
        label: 'Principal',
        keyPreview: providerRecord.keyPreview || '••••',
        enabled: true,
        priority: 1,
        weight: 1,
        status: providerRecord.primaryKeyStatus || 'available',
        circuitState: 'closed',
        activeLeases: 0,
        requests: 0,
        successes: 0,
        errors: 0,
        consecutiveFailures: 0,
        avgLatencyMs: 0,
      });
    }
    savedBackups.forEach((b, idx) => {
      items.push({
        keyId: b.id || `bkp-${idx}`,
        providerName,
        slot: 'backup',
        backupIndex: idx,
        label: b.label,
        keyPreview: b.keyPreview,
        enabled: b.enabled !== false,
        priority: b.priority ?? idx + 2,
        weight: b.weight ?? 1,
        status: b.status || (b.exhausted ? 'quota_exhausted' : 'available'),
        circuitState: 'closed',
        activeLeases: 0,
        requests: b.requests ?? 0,
        successes: 0,
        errors: b.errors ?? 0,
        consecutiveFailures: 0,
        avgLatencyMs: b.avgLatencyMs ?? 0,
        recoverAt: b.recoverAt ?? null,
        lastErrorMessage: b.lastErrorMessage,
      });
    });
    return items;
  }, [providerResilience, providerRecord, savedBackups, providerName]);

  const hasCooldown = useMemo(
    () => poolKeys.some((k) => Boolean(k.recoverAt && k.recoverAt > nowMs)),
    [poolKeys, nowMs]
  );

  useEffect(() => {
    if (!hasCooldown) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasCooldown]);

  const healthyCount = poolKeys.filter(
    (k) => k.enabled && (k.status === 'available' || k.status === 'in_use')
  ).length;

  const totalPoolKeys = poolKeys.length;
  const remainingPoolSlots = Math.max(0, MAX_KEYS_PER_PROVIDER - totalPoolKeys);
  const [limitError, setLimitError] = useState<string | null>(null);

  const parseBatchLines = (
    raw: string
  ): Array<{ label?: string; key: string; priority?: number; weight?: number }> => {
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const parsed: Array<{ label?: string; key: string; priority?: number; weight?: number }> = [];
    const seenKeys = new Set<string>();
    for (const line of lines) {
      // Support formats: "Label: key", "Label,key", "Label | key", or raw key
      const sepMatch = line.match(/^([^:,|]{1,40})\s*[:|,]\s*(.+)$/);
      const rawKey = sepMatch ? sepMatch[2] : line;
      const key = sanitizeClientApiKey(rawKey);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      const idx = parsed.length;
      parsed.push({
        label: sepMatch
          ? sepMatch[1].trim().slice(0, 60)
          : `Key ${poolKeys.length + idx + 1}`,
        key,
        priority: poolKeys.length + idx + 1,
        weight: 1,
      });
    }
    return parsed;
  };

  const handleAddSingle = async () => {
    const cleanKey = sanitizeClientApiKey(backupKeyInput);
    if (!cleanKey) return;
    if (remainingPoolSlots <= 0) {
      setLimitError(
        `Límite máximo alcanzado: ${providerName} admite hasta ${MAX_KEYS_PER_PROVIDER} claves en total.`
      );
      return;
    }
    setLimitError(null);
    setSubmitting(true);
    try {
      await onAddPoolKeys(providerName, [
        {
          label: backupLabel.trim() || `Key ${poolKeys.length + 1}`,
          key: cleanKey,
          enabled: true,
          priority: newPriority,
          weight: newWeight,
        },
      ]);
      onBackupKeyInputChange('');
      onBackupLabelChange('');
      setNewPriority((p) => p + 1);
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddBatch = async () => {
    const parsed = parseBatchLines(batchText);
    if (parsed.length === 0) return;
    if (parsed.length > remainingPoolSlots) {
      setLimitError(
        `Solo hay ${remainingPoolSlots} espacio(s) disponible(s) en ${providerName} (límite máximo: ${MAX_KEYS_PER_PROVIDER} claves en total). No se modificaron las claves existentes.`
      );
      return;
    }
    setLimitError(null);
    setSubmitting(true);
    try {
      await onAddPoolKeys(providerName, parsed);
      setBatchText('');
      setAddMode('single');
    } finally {
      setSubmitting(false);
    }
  };

  const startEdit = (k: KeyHealthRecord) => {
    setEditingKeyId(k.keyId);
    setEditLabel(k.label);
    setEditPriority(k.priority || 1);
    setEditWeight(k.weight || 1);
    setEditSecret('');
  };

  const saveEdit = async (k: KeyHealthRecord) => {
    setSubmitting(true);
    try {
      const cleanSecret = sanitizeClientApiKey(editSecret);
      await onUpdatePoolKey(
        providerName,
        k.keyId,
        {
          ...(k.slot === 'backup' && editLabel.trim() ? { label: editLabel.trim() } : {}),
          ...(k.slot === 'backup' ? { priority: editPriority, weight: editWeight } : {}),
          ...(cleanSecret ? { key: cleanSecret } : {}),
        },
        { keyPreview: k.keyPreview, slot: k.slot, backupIndex: k.backupIndex }
      );
      setEditingKeyId(null);
      setEditSecret('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="surface-panel space-y-3.5 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-[13px] font-semibold text-slate-100">
            <KeyRound size={14} className="text-sky-400" />
            Pool Multi-Clave y Rotación Inteligente ({poolKeys.length}{' '}
            {poolKeys.length === 1 ? 'clave' : 'claves'})
          </h3>
          <p className="mt-0.5 text-[12px] text-slate-400">
            Administra hasta {MAX_KEYS_PER_PROVIDER} claves por proveedor (incluyendo la principal) para {providerName}. El motor balancea carga, aísla errores 401/403/402/429 por clave y las recupera automáticamente al expirar el cooldown.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`tabular-nums rounded border px-2 py-0.5 text-[11px] font-medium ${
              healthyCount > 0
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
            }`}
          >
            {healthyCount}/{poolKeys.length} disponibles
          </span>
          <button
            type="button"
            onClick={() =>
              setAddMode((m) => (m === 'single' ? 'batch' : 'single'))
            }
            className="btn-base py-1 text-[11.5px] text-indigo-300"
          >
            <Layers size={12} />
            {addMode === 'batch' ? 'Agregar 1 clave' : 'Importar lote (5+)'}
          </button>
        </div>
      </div>

      {/* Key List */}
      {poolKeys.length > 0 && (
        <div className="space-y-2">
          {poolKeys.map((k) => {
            const badge = STATUS_BADGE[k.status] || STATUS_BADGE.available;
            const isEditing = editingKeyId === k.keyId;
            const isTesting = testingKeyId === k.keyId;
            const isBusy = rotatingKey || submitting || isTesting;
            const needsRecovery =
              k.status === 'rate_limited' ||
              k.status === 'quota_exhausted' ||
              k.status === 'invalid_key' ||
              k.status === 'insufficient_permissions' ||
              k.status === 'service_unavailable';

            return (
              <div
                key={`${k.slot}-${k.keyId}`}
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3 py-2.5 text-[12px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300 uppercase">
                        {k.slot === 'primary' ? 'Principal' : `#${k.backupIndex + 2}`}
                      </span>
                      <span className="truncate font-medium text-slate-100">
                        {k.label}
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                      {k.circuitState !== 'closed' && (
                        <span className="font-mono text-[10.5px] text-amber-300 uppercase">
                          Circuit {k.circuitState}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-400">
                      <span>{k.keyPreview}</span>
                      <span>· P{k.priority}</span>
                      <span>· Peso {k.weight}</span>
                      <span>· {k.requests} req</span>
                      <span>· {k.errors} err</span>
                      {k.avgLatencyMs > 0 && <span>· {k.avgLatencyMs}ms</span>}
                      {k.recoverAt && k.recoverAt > nowMs && (
                        <span className="inline-flex items-center gap-1 text-amber-300">
                          <Clock size={10} />
                          Recupera en {formatRemainingCooldown(k.recoverAt, nowMs)}
                        </span>
                      )}
                    </div>
                    {k.lastErrorMessage && k.status !== 'available' && (
                      <div className="truncate text-[11px] text-rose-300/90">
                        {k.lastErrorMessage}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    <button
                      type="button"
                      disabled={isBusy || !k.enabled}
                      onClick={async () => {
                        setTestingKeyId(k.keyId);
                        try {
                          await onTestPoolKey(providerName, k.keyId);
                        } finally {
                          setTestingKeyId(null);
                        }
                      }}
                      className="btn-base px-2 py-1 text-[11px] text-sky-300"
                      title="Probar esta API Key"
                    >
                      <FlaskConical size={11} />
                      {isTesting ? '...' : 'Probar'}
                    </button>

                    {needsRecovery && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          onUpdatePoolKey(
                            providerName,
                            k.keyId,
                            { reactivate: true, exhausted: false },
                            {
                              keyPreview: k.keyPreview,
                              slot: k.slot,
                              backupIndex: k.backupIndex,
                            }
                          )
                        }
                        className="btn-base px-2 py-1 text-[11px] text-emerald-300"
                        title="Reactivar clave manualmente"
                      >
                        <RotateCcw size={11} />
                        Reactivar
                      </button>
                    )}

                    {k.slot === 'backup' && (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            onUpdatePoolKey(
                              providerName,
                              k.keyId,
                              { enabled: !k.enabled },
                              {
                                keyPreview: k.keyPreview,
                                slot: k.slot,
                                backupIndex: k.backupIndex,
                              }
                            )
                          }
                          className={`btn-base px-2 py-1 text-[11px] ${
                            k.enabled ? 'text-slate-300' : 'text-emerald-300'
                          }`}
                          title={k.enabled ? 'Pausar clave' : 'Habilitar clave'}
                        >
                          <Power size={11} />
                          {k.enabled ? 'Pausar' : 'Activar'}
                        </button>

                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            onRotateKey({
                              name: providerName,
                              backupIndex: k.backupIndex,
                              archiveOldKey: true,
                              markOldExhausted: false,
                            })
                          }
                          className="btn-base px-2 py-1 text-[11px] text-indigo-300"
                          title="Promover a clave principal"
                        >
                          <Check size={11} />
                          Principal
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() =>
                        isEditing ? setEditingKeyId(null) : startEdit(k)
                      }
                      className="btn-base p-1.5 text-[11px]"
                      title="Editar etiqueta, peso o secreto"
                    >
                      {isEditing ? <X size={11} /> : <Edit3 size={11} />}
                    </button>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() =>
                        onDeletePoolKey(providerName, k.keyId, {
                          keyPreview: k.keyPreview,
                          slot: k.slot,
                          backupIndex: k.backupIndex,
                        })
                      }
                      aria-label="Eliminar clave"
                      className="btn-base btn-danger p-1.5 text-[11px]"
                      title="Eliminar del pool"
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>

                {isEditing && (
                  <div className="mt-2.5 grid grid-cols-1 gap-2 border-t border-slate-800/80 pt-2.5 sm:grid-cols-4">
                    {k.slot === 'backup' && (
                      <>
                        <input
                          type="text"
                          value={editLabel}
                          onChange={(e) => setEditLabel(e.target.value)}
                          placeholder="Etiqueta"
                          className="field-input text-[11.5px]"
                        />
                        <input
                          type="number"
                          min={1}
                          max={999}
                          value={editPriority}
                          onChange={(e) =>
                            setEditPriority(Math.max(1, Number(e.target.value) || 1))
                          }
                          placeholder="Prioridad"
                          title="Prioridad (menor = mayor preferencia)"
                          className="field-input tabular-nums text-[11.5px]"
                        />
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={editWeight}
                          onChange={(e) =>
                            setEditWeight(Math.max(1, Number(e.target.value) || 1))
                          }
                          placeholder="Peso"
                          title="Peso Weighted Round Robin"
                          className="field-input tabular-nums text-[11.5px]"
                        />
                      </>
                    )}
                    <input
                      type="password"
                      value={editSecret}
                      onChange={(e) => setEditSecret(e.target.value)}
                      placeholder="Nueva API Key (opcional)"
                      className="field-input font-mono text-[11.5px] sm:col-span-3"
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => saveEdit(k)}
                        className="btn-base btn-primary py-1 text-[11.5px]"
                      >
                        <Check size={12} />
                        Guardar
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Add Key(s) Form */}
      {addMode === 'single' ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <input
            type="text"
            value={backupLabel}
            onChange={(e) => onBackupLabelChange(e.target.value)}
            placeholder="Etiqueta (ej. Cuenta 2)"
            className="field-input w-36 text-[12px]"
          />
          <input
            type="number"
            min={1}
            max={999}
            value={newPriority}
            onChange={(e) =>
              setNewPriority(Math.max(1, Number(e.target.value) || 2))
            }
            title="Prioridad (1 = máxima)"
            className="field-input tabular-nums w-16 text-[12px]"
          />
          <input
            type="number"
            min={1}
            max={100}
            value={newWeight}
            onChange={(e) =>
              setNewWeight(Math.max(1, Number(e.target.value) || 1))
            }
            title="Peso para rotación ponderada"
            className="field-input tabular-nums w-16 text-[12px]"
          />
          <div className="flex min-w-[200px] flex-1 items-center gap-1.5">
            <input
              type={showBackupKey ? 'text' : 'password'}
              value={backupKeyInput}
              onChange={(e) => onBackupKeyInputChange(e.target.value)}
              placeholder={`Agregar API Key al pool de ${providerName}...`}
              className="field-input min-w-0 flex-1 font-mono text-[12px]"
            />
            <button
              type="button"
              onClick={onToggleShowBackupKey}
              className="btn-base px-2 py-2 text-[12px]"
              aria-label={showBackupKey ? 'Ocultar' : 'Mostrar'}
            >
              {showBackupKey ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
          </div>
          <button
            type="button"
            disabled={
              rotatingKey ||
              submitting ||
              remainingPoolSlots <= 0 ||
              !sanitizeClientApiKey(backupKeyInput)
            }
            onClick={handleAddSingle}
            className="btn-base py-1.5 text-[12px] text-sky-300"
          >
            <Plus size={13} />
            Agregar al pool
          </button>
          {limitError && (
            <p className="w-full text-[11.5px] text-amber-300">{limitError}</p>
          )}
        </div>
      ) : (
        <div className="space-y-2 rounded-md border border-indigo-500/25 bg-indigo-500/5 p-3">
          <div className="text-[11.5px] text-slate-300">
            Pega una clave por línea (o <code className="font-mono text-indigo-300">Etiqueta: clave</code>) para registrar hasta {remainingPoolSlots} clave(s) adicional(es):
          </div>
          <textarea
            rows={5}
            value={batchText}
            onChange={(e) => {
              setBatchText(e.target.value);
              if (limitError) setLimitError(null);
            }}
            placeholder={'Key 1: AIza...\nKey 2: AIza...\nKey 3: AIza...\nKey 4: AIza...\nKey 5: AIza...'}
            className="field-input w-full font-mono text-[11.5px]"
          />
          {limitError && (
            <p className="text-[11.5px] text-amber-300">{limitError}</p>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="tabular-nums text-[11.5px] text-slate-400">
              {parseBatchLines(batchText).length} clave(s) detectada(s) · Pool total: {totalPoolKeys}/{MAX_KEYS_PER_PROVIDER} ({remainingPoolSlots} disponible{remainingPoolSlots === 1 ? '' : 's'})
            </span>
            <button
              type="button"
              disabled={
                submitting ||
                parseBatchLines(batchText).length === 0 ||
                remainingPoolSlots <= 0
              }
              onClick={handleAddBatch}
              className="btn-base btn-primary py-1 text-[12px]"
            >
              <Plus size={13} />
              Importar al pool
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
