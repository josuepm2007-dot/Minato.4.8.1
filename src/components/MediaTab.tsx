import React, { useEffect, useState } from 'react';
import {
  Download,
  FolderPlus,
  Image as ImageIcon,
  Layers,
  Loader2,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import type { MediaAsset, PublicProvider, StudioSettings } from '../types';
import {
  apiFetch,
  fetchAuthenticatedBlobUrl,
  readJsonResponse,
  requestServerApproval,
} from '../utils/http';
import type { SavedProviderRecord } from '../utils/providerStorage';

interface MediaTabProps {
  assets: MediaAsset[];
  providers: PublicProvider[];
  activeProjectPath: string;
  settings: StudioSettings;
  getSavedProvidersForSync: () => SavedProviderRecord[];
  onRefreshMedia: () => Promise<void>;
  onRefreshWorkspace: () => Promise<void>;
  onConfirm: (
    title: string,
    message: string,
    variant?: 'info' | 'warning' | 'danger'
  ) => Promise<boolean>;
  onPrompt: (
    title: string,
    message: string,
    defaultValue?: string
  ) => Promise<string | null>;
  onAlert: (title: string, message: string) => Promise<void>;
  onStatusMessage: (msg: string) => void;
}

const IMAGE_MODELS: Array<{
  provider: string;
  modelId: string;
  label: string;
  free: boolean;
}> = [
  {
    provider: 'Pollinations',
    modelId: 'flux',
    label: 'Pollinations · Flux (Gratis sin key)',
    free: true,
  },
  {
    provider: 'Pollinations',
    modelId: 'kontext',
    label: 'Pollinations · Kontext (Gratis sin key)',
    free: true,
  },
  {
    provider: 'Pollinations',
    modelId: 'turbo',
    label: 'Pollinations · Turbo rápido (Gratis)',
    free: true,
  },
  {
    provider: 'Gemini',
    modelId: 'gemini-3.1-flash-lite-image',
    label: 'Gemini · 3.1 Flash Lite Image (Gratis con key)',
    free: true,
  },
  {
    provider: 'Gemini',
    modelId: 'gemini-nano-banana-3',
    label: 'Gemini · Nano Banana 3 (Gratis con key)',
    free: true,
  },
  {
    provider: 'Gemini',
    modelId: 'gemini-3-pro-image',
    label: 'Gemini · 3 Pro Image (Pago)',
    free: false,
  },
  {
    provider: 'OpenAI',
    modelId: 'gpt-image-1',
    label: 'OpenAI · GPT Image 1 (Pago)',
    free: false,
  },
];

function AuthMediaImage({
  asset,
  className = '',
}: {
  asset: MediaAsset;
  className?: string;
}) {
  const [blobUrl, setBlobUrl] = useState<string>('');
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    let createdUrl = '';
    setError(false);
    fetchAuthenticatedBlobUrl(asset.fileUrl)
      .then((url) => {
        if (!active) {
          URL.revokeObjectURL(url);
          return;
        }
        createdUrl = url;
        setBlobUrl(url);
      })
      .catch(() => {
        if (active) setError(true);
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [asset.fileUrl]);

  if (error) {
    return (
      <div
        className={`flex items-center justify-center bg-slate-900 text-[12px] text-rose-300 ${className}`}
      >
        No se pudo cargar vista previa
      </div>
    );
  }
  if (!blobUrl) {
    return (
      <div
        className={`flex items-center justify-center bg-slate-900 text-[12px] text-slate-500 ${className}`}
      >
        <Loader2 size={16} className="animate-spin text-sky-400" />
      </div>
    );
  }
  return (
    <img
      src={blobUrl}
      alt={asset.prompt}
      className={className}
    />
  );
}

export function MediaTab({
  assets,
  providers,
  activeProjectPath,
  settings,
  getSavedProvidersForSync,
  onRefreshMedia,
  onRefreshWorkspace,
  onConfirm,
  onPrompt,
  onAlert,
  onStatusMessage,
}: MediaTabProps) {
  const [selectedChoiceIdx, setSelectedChoiceIdx] = useState(0);
  const [prompt, setPrompt] = useState('');
  const [aspectRatio, setAspectRatio] = useState<'1:1' | '16:9' | '9:16' | '4:3' | '3:2'>('1:1');
  const [seedInput, setSeedInput] = useState('');
  const [referenceAssetId, setReferenceAssetId] = useState('');
  const [allowPaid, setAllowPaid] = useState(!settings.freeModeOnly);
  const [generating, setGenerating] = useState(false);
  const [selectedAssetId, setSelectedAssetId] = useState<string>('');

  const availableChoices = IMAGE_MODELS.filter((m) => allowPaid || m.free);
  const activeChoice =
    availableChoices[selectedChoiceIdx] || availableChoices[0] || IMAGE_MODELS[0];

  const selectedAsset =
    assets.find((a) => a.id === selectedAssetId) || assets[0] || null;

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) {
      await onAlert('Generación multimedia', 'Escribe un prompt descriptivo.');
      return;
    }
    setGenerating(true);
    onStatusMessage(
      `Generando imagen con ${activeChoice.provider} (${activeChoice.modelId})...`
    );
    try {
      const savedList = getSavedProvidersForSync();
      const matchingProvider = savedList.find(
        (p) => p.name === activeChoice.provider
      );
      const parsedSeed = seedInput.trim() ? Number(seedInput.trim()) : undefined;
      const res = await apiFetch('/api/media/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: prompt.trim(),
          providerName: activeChoice.provider,
          modelId: activeChoice.modelId,
          aspectRatio,
          seed: Number.isFinite(parsedSeed) ? parsedSeed : undefined,
          referenceAssetId: referenceAssetId || undefined,
          allowPaid,
          projectPath: activeProjectPath || undefined,
          providerConfig: matchingProvider,
        }),
      });
      const data = await readJsonResponse<{ asset: MediaAsset }>(
        res,
        'No se pudo generar la imagen.'
      );
      await onRefreshMedia();
      setSelectedAssetId(data.asset.id);
      onStatusMessage(`Imagen generada con ${data.asset.providerName}`);
    } catch (err: unknown) {
      await onAlert(
        'Generación multimedia',
        err instanceof Error ? err.message : String(err)
      );
      onStatusMessage('Error generando imagen');
    } finally {
      setGenerating(false);
    }
  };

  const handleDownload = async (asset: MediaAsset) => {
    try {
      const blobUrl = await fetchAuthenticatedBlobUrl(asset.fileUrl);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = asset.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
    } catch (err: unknown) {
      await onAlert('Descarga', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveToProject = async (asset: MediaAsset) => {
    if (!activeProjectPath) {
      await onAlert(
        'Proyecto requerido',
        'Activa primero un proyecto en Proyectos (Workspace) para guardar la imagen dentro.'
      );
      return;
    }
    const defaultRel = `public/assets/generated/${asset.filename}`;
    const relPath = await onPrompt(
      'Guardar imagen en proyecto',
      'Ruta relativa dentro del proyecto activo:',
      defaultRel
    );
    if (!relPath || !relPath.trim()) return;
    const cleanPath = relPath.trim();
    const ok = await onConfirm(
      'Confirmar escritura',
      `¿Guardar la imagen en "${cleanPath}" dentro del proyecto activo?`,
      'info'
    );
    if (!ok) return;

    try {
      const approvalToken = await requestServerApproval('media_save_to_project', {
        assetId: asset.id,
        relativePath: cleanPath,
      });
      const res = await apiFetch('/api/media/save-to-project', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assetId: asset.id,
          relativePath: cleanPath,
          approvalToken,
        }),
      });
      await readJsonResponse(res, 'No se pudo guardar en el proyecto.');
      await onRefreshMedia();
      await onRefreshWorkspace();
      onStatusMessage(`Imagen guardada en ${cleanPath}`);
    } catch (err: unknown) {
      await onAlert('Guardar en proyecto', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteAsset = async (asset: MediaAsset) => {
    const ok = await onConfirm(
      'Eliminar imagen',
      '¿Eliminar esta imagen de la galería de estudio?',
      'danger'
    );
    if (!ok) return;
    try {
      const res = await apiFetch(`/api/media/${encodeURIComponent(asset.id)}`, {
        method: 'DELETE',
      });
      await readJsonResponse(res, 'No se pudo eliminar.');
      if (referenceAssetId === asset.id) setReferenceAssetId('');
      await onRefreshMedia();
    } catch (err: unknown) {
      await onAlert('Eliminar', err instanceof Error ? err.message : String(err));
    }
  };

  const hasGeminiKey = providers.some(
    (p) => (p.type === 'gemini' || p.name === 'Gemini') && p.hasKey
  );

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col lg:flex-row">
      {/* Left Studio Controls */}
      <aside className="surface-panel flex w-full shrink-0 flex-col overflow-y-auto border-b p-5 lg:w-96 lg:border-r lg:border-b-0">
        <div className="mb-4 flex items-center gap-2.5">
          <ImageIcon size={17} className="text-emerald-400" />
          <div>
            <h2 className="text-[14px] font-semibold text-slate-100">
              Estudio de Generación Multimedia
            </h2>
            <p className="text-[12px] text-slate-400">
              Crea ilustraciones, UI, recursos o edita desde una referencia
            </p>
          </div>
        </div>

        <form onSubmit={handleGenerate} className="space-y-4">
          <div className="space-y-1">
            <label className="text-[12px] font-medium text-slate-300">
              Motor y modelo visual
            </label>
            <select
              value={availableChoices.indexOf(activeChoice)}
              onChange={(e) => setSelectedChoiceIdx(Number(e.target.value))}
              className="field-input w-full text-[12.5px]"
            >
              {availableChoices.map((c, idx) => (
                <option key={`${c.provider}-${c.modelId}`} value={idx}>
                  {c.label}
                </option>
              ))}
            </select>
            {activeChoice.provider === 'Gemini' && !hasGeminiKey && (
              <p className="text-[11.5px] text-amber-300">
                Requiere API Key de Gemini configurada en Proveedores. Pollinations funciona sin clave.
              </p>
            )}
          </div>

          <div className="space-y-1">
            <label className="text-[12px] font-medium text-slate-300">
              Prompt visual
            </label>
            <textarea
              rows={5}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Describe composición, iluminación, estilo artístico, paleta de colores y detalles técnicos..."
              className="field-input w-full resize-none bg-[#070a11] p-3 text-[13px] leading-relaxed"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-[12px] font-medium text-slate-300">
                Relación de aspecto
              </label>
              <select
                value={aspectRatio}
                onChange={(e) =>
                  setAspectRatio(
                    e.target.value as '1:1' | '16:9' | '9:16' | '4:3' | '3:2'
                  )
                }
                className="field-input w-full text-[12.5px]"
              >
                <option value="1:1">1:1 (Cuadrado)</option>
                <option value="16:9">16:9 (Panorámico)</option>
                <option value="9:16">9:16 (Vertical)</option>
                <option value="4:3">4:3 (Clásico)</option>
                <option value="3:2">3:2 (Fotografía)</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-medium text-slate-300">
                Semilla (opcional)
              </label>
              <input
                type="number"
                value={seedInput}
                onChange={(e) => setSeedInput(e.target.value)}
                placeholder="Aleatoria"
                className="field-input tabular-nums w-full text-[12.5px]"
              />
            </div>
          </div>

          {assets.length > 0 && (
            <div className="space-y-1">
              <label className="text-[12px] font-medium text-slate-300">
                Imagen de referencia para edición (opcional)
              </label>
              <select
                value={referenceAssetId}
                onChange={(e) => setReferenceAssetId(e.target.value)}
                className="field-input w-full text-[12px]"
              >
                <option value="">Generar desde cero</option>
                {assets.map((a) => (
                  <option key={a.id} value={a.id}>
                    Editar: {a.prompt.slice(0, 42)}
                  </option>
                ))}
              </select>
            </div>
          )}

          <label className="flex cursor-pointer items-center gap-2 text-[12px] text-slate-300">
            <input
              type="checkbox"
              checked={!allowPaid}
              onChange={(e) => {
                setAllowPaid(!e.target.checked);
                setSelectedChoiceIdx(0);
              }}
              className="h-3.5 w-3.5 accent-emerald-400"
            />
            Restringir a motores gratuitos (Pollinations / Gemini Flash Lite)
          </label>

          <button
            type="submit"
            disabled={generating || !prompt.trim()}
            className="btn-base btn-primary w-full justify-center py-2 text-[13px]"
          >
            {generating ? (
              <>
                <Loader2 size={14} className="animate-spin" />
                Generando imagen...
              </>
            ) : (
              <>
                <Wand2 size={14} />
                {referenceAssetId ? 'Editar con referencia' : 'Generar imagen'}
              </>
            )}
          </button>
        </form>
      </aside>

      {/* Right Stage + Gallery */}
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto p-6">
        <div className="mx-auto w-full max-w-5xl space-y-6">
          {selectedAsset ? (
            <section className="surface-panel overflow-hidden rounded-xl border">
              <div className="grid grid-cols-1 lg:grid-cols-[1.35fr_1fr]">
                <div className="flex min-h-[300px] items-center justify-center bg-[#060910] p-4">
                  <AuthMediaImage
                    asset={selectedAsset}
                    className="max-h-[460px] w-auto rounded-lg object-contain shadow-xl"
                  />
                </div>

                <div className="flex flex-col justify-between border-t border-[var(--border-hairline)] p-5 lg:border-t-0 lg:border-l">
                  <div className="space-y-3">
                    <div className="flex items-center gap-2 text-[12px] text-sky-400">
                      <Sparkles size={14} />
                      <span className="font-semibold">
                        {selectedAsset.providerName} · {selectedAsset.modelId}
                      </span>
                    </div>
                    <div>
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                        Prompt
                      </div>
                      <p className="mt-1 text-[13px] leading-relaxed text-slate-200">
                        {selectedAsset.prompt}
                      </p>
                    </div>
                    {selectedAsset.revisedPrompt && (
                      <div>
                        <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                          Nota del modelo
                        </div>
                        <p className="mt-1 text-[12px] text-slate-400">
                          {selectedAsset.revisedPrompt}
                        </p>
                      </div>
                    )}
                    <div className="tabular-nums font-mono text-[11.5px] text-slate-400">
                      {selectedAsset.aspectRatio} · {selectedAsset.width}×
                      {selectedAsset.height} px
                    </div>
                    {selectedAsset.savedToWorkspacePath && (
                      <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 font-mono text-[11.5px] text-emerald-300">
                        Guardada en: {selectedAsset.savedToWorkspacePath}
                      </div>
                    )}
                  </div>

                  <div className="mt-5 flex flex-wrap gap-2 border-t border-[var(--border-hairline)] pt-4">
                    <button
                      type="button"
                      onClick={() => handleDownload(selectedAsset)}
                      className="btn-base py-1.5 text-[12px]"
                    >
                      <Download size={13} />
                      Descargar
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setReferenceAssetId(selectedAsset.id);
                        setPrompt(`Edita esta imagen: `);
                      }}
                      className="btn-base py-1.5 text-[12px]"
                    >
                      <Layers size={13} />
                      Usar como base
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSaveToProject(selectedAsset)}
                      className="btn-base btn-primary py-1.5 text-[12px]"
                    >
                      <FolderPlus size={13} />
                      Guardar en proyecto
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteAsset(selectedAsset)}
                      className="btn-base btn-danger py-1.5 text-[12px]"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              </div>
            </section>
          ) : (
            <section className="surface-panel flex flex-col items-center justify-center rounded-xl border border-dashed p-12 text-center">
              <ImageIcon size={28} className="mb-3 text-slate-600" />
              <h3 className="text-[15px] font-semibold text-slate-200">
                Galería multimedia lista
              </h3>
              <p className="mt-1.5 max-w-md text-[13px] text-slate-400">
                Escribe un prompt en el panel izquierdo y genera ilustraciones o prototipos visuales con Pollinations gratuito, Gemini Image o OpenAI.
              </p>
            </section>
          )}

          {assets.length > 0 && (
            <section className="space-y-3">
              <h3 className="text-[13px] font-semibold text-slate-300">
                Historial generado ({assets.length})
              </h3>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                {assets.map((asset) => {
                  const active = selectedAsset?.id === asset.id;
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      onClick={() => setSelectedAssetId(asset.id)}
                      className={`group overflow-hidden rounded-lg border text-left transition-colors ${
                        active
                          ? 'border-sky-400 ring-1 ring-sky-400/50'
                          : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] hover:border-slate-600'
                      }`}
                    >
                      <div className="aspect-square w-full overflow-hidden bg-slate-950">
                        <AuthMediaImage
                          asset={asset}
                          className="h-full w-full object-cover transition-transform group-hover:scale-105"
                        />
                      </div>
                      <div className="p-2">
                        <div className="truncate text-[11.5px] font-medium text-slate-200">
                          {asset.prompt}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10.5px] text-slate-500">
                          {asset.providerName} · {asset.modelId}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
