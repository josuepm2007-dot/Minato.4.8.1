import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FileSearch,
  Lock,
  ShieldAlert,
  X,
} from 'lucide-react';
import type {
  FormatRegistrySnapshot,
  UploadedAttachment,
  ValidationStatus,
} from '../types';
import { apiFetch } from '../utils/http';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function getValidationMeta(status: ValidationStatus): {
  label: string;
  colorClass: string;
} {
  switch (status) {
    case 'valid':
      return { label: 'Válido', colorClass: 'text-emerald-400' };
    case 'warning':
      return { label: 'Advertencia', colorClass: 'text-amber-400' };
    case 'spoofed':
      return { label: 'Extensión no coincide', colorClass: 'text-rose-400' };
    case 'corrupted':
      return { label: 'Corrupto o bloqueado', colorClass: 'text-rose-400' };
    case 'encrypted':
      return { label: 'Cifrado', colorClass: 'text-amber-400' };
    case 'unsupported':
      return { label: 'No catalogado', colorClass: 'text-sky-400' };
  }
}

function detectionMethodLabel(
  method: UploadedAttachment['detectionMethod']
): string {
  switch (method) {
    case 'signature':
      return 'Firma binaria (magic bytes)';
    case 'extension':
      return 'Extensión de archivo';
    case 'content-heuristic':
      return 'Análisis de contenido';
    default:
      return 'Desconocido';
  }
}

export function FileDetailsModal({
  attachment,
  onClose,
}: {
  attachment: UploadedAttachment | null;
  onClose: () => void;
}) {
  const [fullText, setFullText] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!attachment) return;
    setFullText(null);
    setLoading(true);
    apiFetch(`/api/files/${encodeURIComponent(attachment.id)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && typeof data.extractedText === 'string') {
          setFullText(data.extractedText);
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [attachment]);

  if (!attachment) return null;

  const val = getValidationMeta(attachment.validationStatus);
  const displayContent = fullText ?? attachment.extractedPreview;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
      <div className="glass flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <FileSearch size={17} className="shrink-0 text-sky-400" />
            <div className="min-w-0">
              <h3 className="truncate text-[14.5px] font-semibold text-slate-100">
                {attachment.filename}
              </h3>
              <p className="tabular-nums text-[12px] text-slate-400">
                {attachment.formatName} · {attachment.categoryName} ·{' '}
                {formatBytes(attachment.size)}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-base btn-ghost p-1.5"
            aria-label="Cerrar"
          >
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          {/* Validation summary */}
          <div className="grid grid-cols-1 gap-3 border-b border-slate-800/80 pb-4 text-[12.5px] sm:grid-cols-2">
            <div>
              <span className="text-slate-500">Estado de validación: </span>
              <span className={`font-semibold ${val.colorClass}`}>
                {val.label}
              </span>
            </div>
            <div>
              <span className="text-slate-500">Detección: </span>
              <span className="text-slate-200">
                {detectionMethodLabel(attachment.detectionMethod)}
              </span>
            </div>
            <div>
              <span className="text-slate-500">MIME detectado: </span>
              <span className="font-mono text-sky-300">
                {attachment.mimeType}
              </span>
            </div>
            <div>
              <span className="text-slate-500">SHA-256: </span>
              <span className="font-mono text-slate-300">
                {attachment.sha256.slice(0, 20)}...
              </span>
            </div>
          </div>

          {/* Alerts / Warnings */}
          {(attachment.errors.length > 0 || attachment.warnings.length > 0) && (
            <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3.5 text-[12.5px]">
              {attachment.errors.map((e, idx) => (
                <div key={`e-${idx}`} className="flex items-start gap-2 text-rose-300">
                  <ShieldAlert size={14} className="mt-0.5 shrink-0" />
                  <span>{e}</span>
                </div>
              ))}
              {attachment.warnings.map((w, idx) => (
                <div key={`w-${idx}`} className="flex items-start gap-2 text-amber-300">
                  {attachment.validationStatus === 'encrypted' ? (
                    <Lock size={14} className="mt-0.5 shrink-0" />
                  ) : (
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                  )}
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Metadata */}
          {Object.keys(attachment.metadata).length > 0 && (
            <div className="space-y-2">
              <h4 className="text-[12px] font-semibold text-slate-400">
                Metadatos extraídos
              </h4>
              <dl className="divide-y divide-slate-800/70 rounded-lg border border-slate-800 bg-[#090c14] px-3.5 text-[12.5px]">
                {Object.entries(attachment.metadata).map(([k, v]) => (
                  <div
                    key={k}
                    className="flex items-center justify-between gap-4 py-2"
                  >
                    <dt className="font-mono text-slate-400">{k}</dt>
                    <dd className="truncate font-mono text-slate-200">
                      {String(v)}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          {/* Extracted Content */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h4 className="text-[12px] font-semibold text-slate-400">
                Contenido / estructura extraída para la IA
              </h4>
              <span className="tabular-nums text-[11.5px] text-slate-500">
                {loading
                  ? 'Cargando...'
                  : `${attachment.extractedLength.toLocaleString('es-ES')} caracteres`}
              </span>
            </div>
            <pre className="max-h-72 overflow-auto rounded-lg border border-slate-800 bg-[#070a11] p-3.5 font-mono text-[12px] leading-relaxed text-slate-200">
              {displayContent ||
                (attachment.hasInlineImage
                  ? 'Imagen rasterizada lista para análisis multimodal directo por el modelo.'
                  : 'Sin contenido textual extraíble; se enviarán los metadatos y firma binaria.')}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}

export function FormatCatalogModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [catalog, setCatalog] = useState<FormatRegistrySnapshot | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');

  useEffect(() => {
    if (!open || catalog) return;
    apiFetch('/api/formats')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data) setCatalog(data);
      })
      .catch(() => {});
  }, [open, catalog]);

  const filteredFormats = useMemo(() => {
    if (!catalog) return [];
    const q = query.trim().toLowerCase();
    return catalog.formats.filter((f) => {
      if (category !== 'all' && f.category !== category) return false;
      if (!q) return true;
      return (
        f.name.toLowerCase().includes(q) ||
        f.description.toLowerCase().includes(q) ||
        f.extensions.some((e) => e.toLowerCase().includes(q)) ||
        f.mime_types.some((m) => m.toLowerCase().includes(q))
      );
    });
  }, [catalog, query, category]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
      <div className="glass flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Database size={17} className="shrink-0 text-indigo-400" />
            <div>
              <h3 className="text-[14.5px] font-semibold text-slate-100">
                Base de datos de formatos de MINATO Beta
              </h3>
              <p className="tabular-nums text-[12px] text-slate-400">
                {catalog
                  ? `${catalog.stats.totalCategories} categorías · ${catalog.stats.totalFormatSpecs} familias · ${catalog.stats.totalExtensions} extensiones + detección por firma binaria`
                  : 'Cargando registro de formatos...'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-base btn-ghost p-1.5"
            aria-label="Cerrar"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3 border-b border-slate-800/80 bg-[#0c101b] px-5 py-3">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar extensión (.pdf, .gguf, .sqlite, .dwg...) o formato..."
            className="field-input min-w-[220px] flex-1 py-1.5 text-[12.5px]"
          />
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="field-input py-1.5 text-[12.5px]"
          >
            <option value="all">Todas las categorías</option>
            {catalog?.categories.map((c) => (
              <option key={c.key} value={c.key}>
                {c.id} · {c.name}
              </option>
            ))}
          </select>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead className="sticky top-0 border-b border-slate-800 bg-[#0b0f19] text-[11.5px] font-semibold text-slate-400">
              <tr>
                <th className="px-5 py-2.5">Formato</th>
                <th className="px-4 py-2.5">Extensiones</th>
                <th className="px-4 py-2.5">Categoría</th>
                <th className="px-5 py-2.5">Capacidades</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {filteredFormats.map((f) => {
                const catName =
                  catalog?.categories.find((c) => c.key === f.category)?.name ||
                  f.category;
                return (
                  <tr key={f.id} className="hover:bg-slate-800/30">
                    <td className="px-5 py-3 align-top">
                      <div className="font-medium text-slate-100">{f.name}</div>
                      <div className="mt-0.5 text-[11.5px] text-slate-400">
                        {f.description}
                      </div>
                    </td>
                    <td className="max-w-xs px-4 py-3 align-top font-mono text-[11.5px] text-sky-300">
                      {f.extensions.slice(0, 12).join(' ')}
                      {f.extensions.length > 12
                        ? ` +${f.extensions.length - 12}`
                        : ''}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 align-top text-slate-300">
                      {catName}
                    </td>
                    <td className="whitespace-nowrap px-5 py-3 align-top text-[11.5px]">
                      <div className="flex items-center gap-1.5 text-emerald-400">
                        <CheckCircle2 size={12} />
                        <span>
                          {f.supported_level === 'full'
                            ? 'Lectura completa'
                            : f.supported_level === 'container'
                              ? 'Inspección de contenedor'
                              : f.supported_level === 'metadata'
                                ? 'Metadatos y estructura'
                                : 'Firma y cabecera'}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-slate-500">
                        {f.signatures.length > 0
                          ? `Firma binaria (${f.signatures.length})`
                          : 'Por extensión / texto'}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
