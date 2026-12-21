import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Database,
  Download,
  Edit3,
  FileCheck2,
  FilePlus2,
  FileText,
  History,
  MessageSquare,
  Network,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type {
  DocumentVersionRecord,
  KnowledgeSearchHit,
  KnowledgeSourceSummary,
  StoredDocumentItem,
} from '../types';
import { apiFetch, readJsonResponse } from '../utils/http';
import {
  FileDetailsModal,
  FormatCatalogModal,
  formatBytes,
  getValidationMeta,
} from './FileInspectorModal';

interface DocumentsTabProps {
  documents: StoredDocumentItem[];
  onRefreshDocuments: () => Promise<void>;
  onSendToChat: (doc: StoredDocumentItem) => void;
  onSendToGlobalChat: (doc: StoredDocumentItem) => void;
  onAlert: (title: string, message: string) => Promise<void>;
  onConfirm: (
    title: string,
    message: string,
    variant?: 'info' | 'warning' | 'danger'
  ) => Promise<boolean>;
  onStatusMessage: (msg: string) => void;
}

type EditableFormat = 'md' | 'txt' | 'json';

function isEditableDoc(doc: StoredDocumentItem): boolean {
  if (doc.editableFormat) return true;
  return /\.(md|markdown|txt|json|csv|yaml|yml|log|ts|tsx|js|jsx|html|css)$/i.test(doc.filename);
}

function defaultFormatFor(doc: StoredDocumentItem): EditableFormat {
  const name = doc.filename.toLowerCase();
  if (name.endsWith('.json')) return 'json';
  if (name.endsWith('.md') || name.endsWith('.markdown')) return 'md';
  return 'txt';
}

function buildLineDiff(prevText: string, nextText: string): Array<{ kind: 'same' | 'add' | 'del'; text: string }> {
  const a = (prevText || '').split('\n');
  const b = (nextText || '').split('\n');
  const maxLen = Math.min(Math.max(a.length, b.length), 180);
  const out: Array<{ kind: 'same' | 'add' | 'del'; text: string }> = [];
  for (let i = 0; i < maxLen; i += 1) {
    const la = a[i];
    const lb = b[i];
    if (la === lb) {
      if (la !== undefined) out.push({ kind: 'same', text: la });
    } else {
      if (la !== undefined) out.push({ kind: 'del', text: la });
      if (lb !== undefined) out.push({ kind: 'add', text: lb });
    }
  }
  return out;
}

export function DocumentsTab({
  documents,
  onRefreshDocuments,
  onSendToChat,
  onSendToGlobalChat,
  onAlert,
  onConfirm,
  onStatusMessage,
}: DocumentsTabProps) {
  const [search, setSearch] = useState('');
  const [uploading, setUploading] = useState(false);
  const [inspecting, setInspecting] = useState<StoredDocumentItem | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Knowledge Index RAG state
  const [ragSources, setRagSources] = useState<KnowledgeSourceSummary[]>([]);
  const [ragQuery, setRagQuery] = useState('');
  const [ragHits, setRagHits] = useState<KnowledgeSearchHit[]>([]);
  const [ragSearching, setRagSearching] = useState(false);
  const [indexingDocId, setIndexingDocId] = useState('');

  // Create / Edit modal state
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [editingDoc, setEditingDoc] = useState<StoredDocumentItem | null>(null);
  const [docFilename, setDocFilename] = useState('');
  const [docFormat, setDocFormat] = useState<EditableFormat>('md');
  const [docContent, setDocContent] = useState('');
  const [docSummary, setDocSummary] = useState('');
  const [docAuthor, setDocAuthor] = useState('Usuario');
  const [savingDoc, setSavingDoc] = useState(false);

  // Version history modal state
  const [versionsDoc, setVersionsDoc] = useState<StoredDocumentItem | null>(null);
  const [versionsList, setVersionsList] = useState<DocumentVersionRecord[]>([]);
  const [selectedVersion, setSelectedVersion] = useState<DocumentVersionRecord | null>(null);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);

  const loadKnowledgeSources = useCallback(async () => {
    try {
      const res = await apiFetch('/api/knowledge/sources');
      if (!res.ok) return;
      const data = await readJsonResponse<{
        sources?: KnowledgeSourceSummary[];
      }>(res);
      setRagSources(data.sources || []);
    } catch {
      // non-blocking
    }
  }, []);

  useEffect(() => {
    void loadKnowledgeSources();
  }, [loadKnowledgeSources, documents.length]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return documents;
    return documents.filter((d) =>
      `${d.filename} ${d.formatName} ${d.categoryName} ${d.extractedPreview}`
        .toLowerCase()
        .includes(q)
    );
  }, [documents, search]);

  const handleUpload = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setUploading(true);
    onStatusMessage(`Analizando e indexando ${files.length} documento(s)...`);
    try {
      const formData = new FormData();
      for (const f of files.slice(0, 10)) {
        formData.append('files', f);
      }
      const res = await apiFetch('/api/files/analyze', {
        method: 'POST',
        body: formData,
      });
      await readJsonResponse(res, 'Error analizando documentos.');
      await onRefreshDocuments();
      onStatusMessage(`${files.length} documento(s) agregados a la biblioteca`);
    } catch (err: unknown) {
      await onAlert('Documentos', err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDelete = async (doc: StoredDocumentItem) => {
    const ok = await onConfirm(
      'Eliminar documento',
      `¿Eliminar "${doc.filename}" de la biblioteca de documentos?`,
      'danger'
    );
    if (!ok) return;
    try {
      const res = await apiFetch(`/api/documents/${encodeURIComponent(doc.id)}`, {
        method: 'DELETE',
      });
      await readJsonResponse(res, 'No se pudo eliminar.');
      await onRefreshDocuments();
      await loadKnowledgeSources();
    } catch (err: unknown) {
      await onAlert('Documentos', err instanceof Error ? err.message : String(err));
    }
  };

  const openCreateModal = () => {
    setEditorMode('create');
    setEditingDoc(null);
    setDocFilename('nuevo-documento.md');
    setDocFormat('md');
    setDocContent('# Nuevo documento\n\nEscribe aquí tu contenido...\n');
    setDocSummary('Creación inicial');
    setDocAuthor('Usuario');
  };

  const openEditModal = (doc: StoredDocumentItem) => {
    setEditorMode('edit');
    setEditingDoc(doc);
    setDocFilename(doc.filename);
    setDocFormat(defaultFormatFor(doc));
    setDocContent(doc.extractedText || '');
    setDocSummary('Actualización manual');
    setDocAuthor(doc.author || 'Usuario');
  };

  const handleSaveEditor = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = docFilename.trim();
    if (!trimmedName) {
      await onAlert('Documentos', 'Ingresa un nombre de archivo válido.');
      return;
    }
    if (docFormat === 'json') {
      try {
        JSON.parse(docContent);
      } catch (err: unknown) {
        await onAlert(
          'JSON inválido',
          err instanceof Error ? err.message : 'El contenido JSON no es válido.'
        );
        return;
      }
    }

    setSavingDoc(true);
    try {
      if (editorMode === 'create') {
        const res = await apiFetch('/api/documents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: trimmedName,
            format: docFormat,
            content: docContent,
            author: docAuthor.trim() || 'Usuario',
            summary: docSummary.trim() || 'Creación inicial',
          }),
        });
        await readJsonResponse(res, 'No se pudo crear el documento.');
        onStatusMessage(`Documento creado: ${trimmedName}`);
      } else if (editorMode === 'edit' && editingDoc) {
        const res = await apiFetch(`/api/documents/${encodeURIComponent(editingDoc.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: trimmedName,
            content: docContent,
            author: docAuthor.trim() || 'Usuario',
            summary: docSummary.trim() || 'Actualización manual',
          }),
        });
        await readJsonResponse(res, 'No se pudo actualizar el documento.');
        onStatusMessage(`Nueva versión guardada: ${trimmedName}`);
      }
      await onRefreshDocuments();
      setEditorMode(null);
      setEditingDoc(null);
    } catch (err: unknown) {
      await onAlert('Documentos', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingDoc(false);
    }
  };

  const openVersionsModal = async (doc: StoredDocumentItem) => {
    setVersionsDoc(doc);
    setVersionsList(doc.versions || []);
    setSelectedVersion(null);
    setLoadingVersions(true);
    try {
      const res = await apiFetch(`/api/documents/${encodeURIComponent(doc.id)}/versions`);
      const data = await readJsonResponse<{ versions?: DocumentVersionRecord[] }>(
        res,
        'No se pudo cargar el historial de versiones.'
      );
      const list = [...(data.versions || [])].sort((a, b) => b.version - a.version);
      setVersionsList(list);
      if (list.length > 0) setSelectedVersion(list[0]);
    } catch (err: unknown) {
      await onAlert('Versiones', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingVersions(false);
    }
  };

  const handleRestoreVersion = async (ver: DocumentVersionRecord) => {
    if (!versionsDoc) return;
    const ok = await onConfirm(
      'Restaurar versión',
      `¿Restaurar "${versionsDoc.filename}" a la versión v${ver.version}? Se creará una nueva versión conservando el historial inmutable.`,
      'warning'
    );
    if (!ok) return;
    setRestoringVersion(ver.version);
    try {
      const res = await apiFetch(`/api/documents/${encodeURIComponent(versionsDoc.id)}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: ver.version, author: 'Usuario' }),
      });
      const data = await readJsonResponse<{ document?: StoredDocumentItem }>(
        res,
        'No se pudo restaurar la versión.'
      );
      await onRefreshDocuments();
      if (data.document) {
        setVersionsDoc(data.document);
        const list = [...(data.document.versions || [])].sort((a, b) => b.version - a.version);
        setVersionsList(list);
        setSelectedVersion(list[0] || null);
      }
      onStatusMessage(`Restaurada versión v${ver.version} en ${versionsDoc.filename}`);
    } catch (err: unknown) {
      await onAlert('Versiones', err instanceof Error ? err.message : String(err));
    } finally {
      setRestoringVersion(null);
    }
  };

  const handleDownloadDocument = async (doc: StoredDocumentItem, format: EditableFormat) => {
    try {
      const res = await apiFetch(
        `/api/documents/${encodeURIComponent(doc.id)}/download?format=${encodeURIComponent(format)}`
      );
      if (!res.ok) throw new Error('No se pudo descargar el documento.');
      const text = await res.text();
      const mime =
        format === 'json'
          ? 'application/json;charset=utf-8'
          : format === 'md'
            ? 'text/markdown;charset=utf-8'
            : 'text/plain;charset=utf-8';
      const blob = new Blob([text], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const base = doc.filename.replace(/\.(md|txt|json)$/i, '') || 'documento';
      a.href = url;
      a.download = `${base}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onStatusMessage(`Descargado ${base}.${format}`);
    } catch (err: unknown) {
      await onAlert('Descargar', err instanceof Error ? err.message : String(err));
    }
  };

  const handleIndexDocumentRag = async (doc: StoredDocumentItem) => {
    if (!doc.extractedText?.trim()) {
      await onAlert(
        'Índice RAG',
        'Este documento no tiene texto extraído suficiente para indexar en fragmentos.'
      );
      return;
    }
    setIndexingDocId(doc.id);
    try {
      const res = await apiFetch('/api/knowledge/index', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceId: `doc:${doc.id}`,
          sourceType: 'document',
          title: doc.filename,
          urlOrPath: doc.filename,
          text: doc.extractedText,
        }),
      });
      const data = await readJsonResponse<{
        sources?: KnowledgeSourceSummary[];
        indexedChunks?: number;
      }>(res, 'No se pudo indexar el documento.');
      if (data.sources) setRagSources(data.sources);
      onStatusMessage(
        `Indexado en RAG: ${doc.filename} (${data.indexedChunks || 0} fragmentos)`
      );
    } catch (err: unknown) {
      await onAlert('Índice RAG', err instanceof Error ? err.message : String(err));
    } finally {
      setIndexingDocId('');
    }
  };

  const handleRagSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = ragQuery.trim();
    if (!q) return;
    setRagSearching(true);
    try {
      const res = await apiFetch('/api/knowledge/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, limit: 6 }),
      });
      const data = await readJsonResponse<{ hits?: KnowledgeSearchHit[] }>(
        res,
        'Error consultando índice de conocimiento.'
      );
      setRagHits(data.hits || []);
    } catch (err: unknown) {
      await onAlert(
        'Búsqueda RAG',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setRagSearching(false);
    }
  };

  const diffRows = useMemo(() => {
    if (!selectedVersion || !versionsDoc) return [];
    return buildLineDiff(selectedVersion.text, versionsDoc.extractedText || '');
  }, [selectedVersion, versionsDoc]);

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) void handleUpload(e.target.files);
        }}
      />

      <div className="surface-panel flex flex-wrap items-center justify-between gap-3 border-b px-6 py-3">
        <div className="flex items-center gap-2.5">
          <FileText size={16} className="text-teal-400" />
          <div>
            <h2 className="text-[14px] font-semibold text-slate-100">
              Centro de Documentos y Versionado
            </h2>
            <p className="text-[12px] text-slate-400">
              {documents.length} documento(s) · CRUD nativo MD/TXT/JSON con versiones inmutables · PDF/DOCX solo importación y extracción
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={openCreateModal}
            className="btn-base border-teal-500/40 bg-teal-500/15 py-1.5 text-[12px] text-teal-200 hover:bg-teal-500/25"
          >
            <FilePlus2 size={13} />
            Nuevo documento
          </button>
          <button
            type="button"
            onClick={() => setCatalogOpen(true)}
            className="btn-base py-1.5 text-[12px]"
          >
            <Database size={13} />
            Catálogo de formatos
          </button>
          <button
            type="button"
            onClick={() => void onRefreshDocuments()}
            className="btn-base py-1.5 text-[12px]"
          >
            <RefreshCw size={13} />
            Actualizar
          </button>
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="btn-base btn-primary py-1.5 text-[12px]"
          >
            <Paperclip size={13} />
            {uploading ? 'Procesando...' : 'Subir documentos'}
          </button>
        </div>
      </div>

      <div className="surface-panel border-b px-6 py-2.5">
        <div className="relative max-w-md">
          <Search
            size={13}
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-500"
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar por nombre, tipo o contenido extraído..."
            className="field-input w-full py-1.5 pl-8 text-[12.5px]"
          />
        </div>
      </div>

      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (e.dataTransfer.files?.length) void handleUpload(e.dataTransfer.files);
        }}
        className="min-h-0 flex-1 overflow-y-auto px-6 py-5"
      >
        <section className="mx-auto mb-5 max-w-6xl space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[13px] font-semibold text-teal-200">
              <BookOpen size={14} className="text-teal-400" />
              Índice de Conocimiento Híbrido (RAG · {ragSources.length} fuentes indexadas)
            </div>
            <button
              type="button"
              onClick={() => void loadKnowledgeSources()}
              className="btn-base px-2 py-1 text-[11px]"
            >
              <RefreshCw size={11} />
              Refrescar índice
            </button>
          </div>

          <form onSubmit={handleRagSearch} className="flex flex-wrap gap-2">
            <input
              type="text"
              value={ragQuery}
              onChange={(e) => setRagQuery(e.target.value)}
              placeholder="Consulta semántica + léxica sobre documentos y fuentes indexadas..."
              className="field-input min-w-[240px] flex-1 py-1.5 text-[12px]"
            />
            <button
              type="submit"
              disabled={ragSearching || !ragQuery.trim()}
              className="btn-base btn-primary py-1.5 text-[12px]"
            >
              {ragSearching ? 'Buscando...' : 'Buscar en RAG'}
            </button>
          </form>

          {ragHits.length > 0 && (
            <div className="space-y-2 border-t border-[var(--border-hairline)] pt-2.5">
              {ragHits.map((hit) => (
                <div
                  key={hit.chunkId}
                  className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5 text-[11.5px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-teal-300">
                      [{hit.sourceType}] {hit.title}
                    </span>
                    <div className="flex items-center gap-2 font-mono text-[10.5px] text-slate-400">
                      <span>score: {hit.score.toFixed(2)}</span>
                      {hit.isStale && (
                        <span className="inline-flex items-center gap-1 text-amber-300">
                          <AlertTriangle size={11} />
                          antiguo
                        </span>
                      )}
                    </div>
                  </div>
                  <p className="mt-1 line-clamp-3 text-slate-300">{hit.snippet}</p>
                </div>
              ))}
            </div>
          )}
        </section>

        {filtered.length === 0 ? (
          <div className="mx-auto flex max-w-xl flex-col items-center rounded-xl border border-dashed border-slate-800 p-10 text-center">
            <FileCheck2 size={28} className="mb-3 text-slate-600" />
            <h3 className="text-[14px] font-semibold text-slate-200">
              Sin documentos en la biblioteca
            </h3>
            <p className="mt-1.5 text-[12.5px] text-slate-400">
              Crea un nuevo documento MD, TXT o JSON directamente aquí, o sube PDFs, hojas de cálculo, ZIP, SQLite, imágenes o código fuente.
            </p>
          </div>
        ) : (
          <div className="mx-auto grid max-w-6xl grid-cols-1 gap-3.5 md:grid-cols-2">
            {filtered.map((doc) => {
              const val = getValidationMeta(doc.validationStatus);
              const editable = isEditableDoc(doc);
              const versionCount = doc.version || doc.versions?.length || 1;
              return (
                <article
                  key={doc.id}
                  className="surface-panel flex flex-col justify-between gap-3 rounded-xl border p-4"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <h3 className="truncate font-mono text-[13px] font-semibold text-slate-100">
                            {doc.filename}
                          </h3>
                          <span className="rounded border border-teal-500/35 bg-teal-500/10 px-1.5 py-0.5 font-mono text-[10px] text-teal-300">
                            v{versionCount}
                          </span>
                        </div>
                        <div className="tabular-nums mt-0.5 text-[11.5px] text-slate-400">
                          {doc.formatName} · {doc.categoryName} ·{' '}
                          {formatBytes(doc.size)} ·{' '}
                          <span className={val.colorClass}>{val.label}</span>
                          {doc.author ? ` · ${doc.author}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDelete(doc)}
                        title="Eliminar documento"
                        className="btn-base btn-ghost p-1 text-slate-400 hover:text-rose-400"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>

                    <p className="line-clamp-3 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-input)] p-2.5 font-mono text-[11.5px] leading-relaxed text-slate-300">
                      {doc.extractedPreview || doc.extractedText || 'Sin vista previa textual.'}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setInspecting(doc)}
                        className="btn-base py-1 text-[11px] text-sky-300"
                      >
                        Inspeccionar
                      </button>
                      {editable && (
                        <button
                          type="button"
                          onClick={() => openEditModal(doc)}
                          className="btn-base py-1 text-[11px] text-teal-300"
                          title="Editar contenido y guardar nueva versión inmutable"
                        >
                          <Edit3 size={11} />
                          Editar
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void openVersionsModal(doc)}
                        className="btn-base py-1 text-[11px] text-indigo-300"
                        title="Ver historial de versiones, diff y restaurar"
                      >
                        <History size={11} />
                        Versiones
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDownloadDocument(doc, defaultFormatFor(doc))}
                        className="btn-base py-1 text-[11px] text-slate-200"
                        title="Descargar documento"
                      >
                        <Download size={11} />
                        .{defaultFormatFor(doc)}
                      </button>
                      <button
                        type="button"
                        disabled={indexingDocId === doc.id}
                        onClick={() => void handleIndexDocumentRag(doc)}
                        className="btn-base py-1 text-[11px] text-cyan-300"
                        title="Indexar o actualizar en el índice RAG del usuario"
                      >
                        <BookOpen size={11} />
                        {indexingDocId === doc.id ? 'Indexando...' : 'RAG'}
                      </button>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onSendToChat(doc)}
                        className="btn-base py-1 text-[11px]"
                      >
                        <MessageSquare size={11} />
                        Chat IA
                      </button>
                      <button
                        type="button"
                        onClick={() => onSendToGlobalChat(doc)}
                        className="btn-base btn-primary py-1 text-[11px]"
                      >
                        <Network size={11} />
                        Chat Global
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* Create / Edit Document Modal */}
      {editorMode && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <form
            onSubmit={handleSaveEditor}
            className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-teal-500/35 bg-[#0B1220] shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
              <div className="flex items-center gap-2">
                {editorMode === 'create' ? (
                  <FilePlus2 size={16} className="text-teal-400" />
                ) : (
                  <Edit3 size={16} className="text-teal-400" />
                )}
                <h3 className="text-[14px] font-semibold text-slate-100">
                  {editorMode === 'create'
                    ? 'Nuevo documento editable (MD / TXT / JSON)'
                    : `Editar documento · ${editingDoc?.filename} (actual v${editingDoc?.version || 1})`}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setEditorMode(null)}
                className="btn-base btn-ghost p-1 text-slate-400 hover:text-slate-100"
              >
                <X size={15} />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] font-medium text-slate-400">
                    Nombre del archivo
                  </label>
                  <input
                    type="text"
                    value={docFilename}
                    onChange={(e) => setDocFilename(e.target.value)}
                    placeholder="arquitectura.md"
                    className="field-input w-full py-1.5 font-mono text-[12px]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-400">
                    Formato
                  </label>
                  <select
                    value={docFormat}
                    disabled={editorMode === 'edit'}
                    onChange={(e) => {
                      const fmt = e.target.value as EditableFormat;
                      setDocFormat(fmt);
                      if (editorMode === 'create') {
                        const base = docFilename.replace(/\.(md|txt|json)$/i, '') || 'nuevo-documento';
                        setDocFilename(`${base}.${fmt}`);
                        if (fmt === 'json' && !docContent.trim().startsWith('{')) {
                          setDocContent('{\n  "titulo": "Nuevo documento",\n  "notas": []\n}\n');
                        }
                      }
                    }}
                    className="field-input w-full py-1.5 text-[12px]"
                  >
                    <option value="md">Markdown (.md)</option>
                    <option value="txt">Texto plano (.txt)</option>
                    <option value="json">JSON (.json)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-400">
                    Autor
                  </label>
                  <input
                    type="text"
                    value={docAuthor}
                    onChange={(e) => setDocAuthor(e.target.value)}
                    className="field-input w-full py-1.5 text-[12px]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-400">
                    Resumen del cambio
                  </label>
                  <input
                    type="text"
                    value={docSummary}
                    onChange={(e) => setDocSummary(e.target.value)}
                    placeholder="Motivo de esta versión..."
                    className="field-input w-full py-1.5 text-[12px]"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-slate-400">
                  Contenido
                </label>
                <textarea
                  value={docContent}
                  onChange={(e) => setDocContent(e.target.value)}
                  rows={14}
                  className="field-input w-full resize-y font-mono text-[12px] leading-relaxed"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
              <button
                type="button"
                onClick={() => setEditorMode(null)}
                className="btn-base py-1.5 text-[12px]"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={savingDoc}
                className="btn-base border-teal-500/45 bg-teal-500/20 py-1.5 text-[12px] text-teal-100 hover:bg-teal-500/30"
              >
                <Save size={13} />
                {savingDoc
                  ? 'Guardando...'
                  : editorMode === 'create'
                    ? 'Crear documento'
                    : 'Guardar nueva versión'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Version History & Diff Modal */}
      {versionsDoc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-indigo-500/35 bg-[#0B1220] shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
              <div className="flex items-center gap-2">
                <History size={16} className="text-indigo-400" />
                <div>
                  <h3 className="text-[14px] font-semibold text-slate-100">
                    Historial de versiones · {versionsDoc.filename}
                  </h3>
                  <p className="text-[11.5px] text-slate-400">
                    Snapshots inmutables con hash SHA-256 · Restaurar crea una nueva versión sin borrar el historial
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setVersionsDoc(null)}
                className="btn-base btn-ghost p-1 text-slate-400 hover:text-slate-100"
              >
                <X size={15} />
              </button>
            </div>

            <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-slate-800 overflow-hidden md:grid-cols-3 md:divide-x md:divide-y-0">
              <div className="max-h-60 overflow-y-auto p-3 md:max-h-none">
                {loadingVersions ? (
                  <p className="p-3 text-[12px] text-slate-400">Cargando versiones...</p>
                ) : versionsList.length === 0 ? (
                  <p className="p-3 text-[12px] text-slate-400">
                    Este documento aún no tiene snapshots adicionales. Al editarlo se creará la v1 y la v2 automáticamente.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {versionsList.map((v) => {
                      const active = selectedVersion?.version === v.version;
                      return (
                        <button
                          key={v.version}
                          type="button"
                          onClick={() => setSelectedVersion(v)}
                          className={`w-full rounded-lg border px-3 py-2 text-left text-[11.5px] transition-colors ${
                            active
                              ? 'border-indigo-500/50 bg-indigo-500/15 text-slate-100'
                              : 'border-slate-800 bg-slate-900/50 text-slate-300 hover:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 font-mono">
                            <span className="font-semibold text-indigo-300">v{v.version}</span>
                            <span className="text-[10px] text-slate-500">
                              {new Date(v.savedAt).toLocaleString()}
                            </span>
                          </div>
                          <div className="mt-0.5 truncate text-[11px] text-slate-300">
                            {v.summary || 'Snapshot'}
                          </div>
                          <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                            {v.author} · {v.contentHash.slice(0, 10)}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="flex min-h-0 flex-col overflow-hidden p-4 md:col-span-2">
                {selectedVersion ? (
                  <>
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="text-[12px] text-slate-300">
                        Comparando <span className="font-mono text-indigo-300">v{selectedVersion.version}</span> contra versión actual (<span className="font-mono text-teal-300">v{versionsDoc.version || 1}</span>)
                      </div>
                      <button
                        type="button"
                        disabled={restoringVersion !== null}
                        onClick={() => void handleRestoreVersion(selectedVersion)}
                        className="btn-base border-amber-500/45 bg-amber-500/15 py-1 text-[11.5px] text-amber-200 hover:bg-amber-500/25"
                      >
                        <RotateCcw size={12} />
                        {restoringVersion === selectedVersion.version
                          ? 'Restaurando...'
                          : `Restaurar v${selectedVersion.version}`}
                      </button>
                    </div>
                    <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-slate-800 bg-slate-950/70 p-3 font-mono text-[11px] leading-relaxed">
                      {diffRows.map((row, idx) => (
                        <div
                          key={idx}
                          className={`whitespace-pre-wrap px-1.5 ${
                            row.kind === 'add'
                              ? 'bg-emerald-500/15 text-emerald-200'
                              : row.kind === 'del'
                                ? 'bg-rose-500/15 text-rose-200 line-through opacity-80'
                                : 'text-slate-400'
                          }`}
                        >
                          {row.kind === 'add' ? '+ ' : row.kind === 'del' ? '- ' : '  '}
                          {row.text}
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <p className="text-[12px] text-slate-400">
                    Selecciona una versión para inspeccionar su diferencia y restaurarla si lo necesitas.
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 px-5 py-3">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleDownloadDocument(versionsDoc, 'md')}
                  className="btn-base py-1 text-[11.5px]"
                >
                  <Download size={11} />
                  Descargar .md
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadDocument(versionsDoc, 'txt')}
                  className="btn-base py-1 text-[11.5px]"
                >
                  <Download size={11} />
                  Descargar .txt
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadDocument(versionsDoc, 'json')}
                  className="btn-base py-1 text-[11.5px]"
                >
                  <Download size={11} />
                  Descargar .json
                </button>
              </div>
              <button
                type="button"
                onClick={() => setVersionsDoc(null)}
                className="btn-base py-1.5 text-[12px]"
              >
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}

      <FileDetailsModal
        attachment={inspecting}
        onClose={() => setInspecting(null)}
      />
      <FormatCatalogModal
        open={catalogOpen}
        onClose={() => setCatalogOpen(false)}
      />
    </div>
  );
}
