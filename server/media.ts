import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { isAnyEncryptedSecret } from './cryptoVault.ts';
import { safeFetch } from './netGuard.ts';
import {
  assertSafeOutboundUrl,
  type ProviderRegistry,
  sanitizeApiKey,
} from './providers.ts';
import { MEDIA_ASSETS_DIR, type StudioStore } from './studioStore.ts';
import type { MediaAsset, TaskRecord } from './types.ts';

export interface MediaGenerateInput {
  prompt: string;
  providerName: string;
  modelId: string;
  aspectRatio: string;
  width: number;
  height: number;
  seed?: number;
  referenceAssetId?: string;
  allowPaid?: boolean;
  projectPath?: string;
  ownerUid?: string;
}

function extensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  return 'png';
}

function dimensionsFromAspect(
  aspectRatio: string,
  width: number,
  height: number
): { width: number; height: number } {
  if (aspectRatio === '16:9') return { width: 1280, height: 720 };
  if (aspectRatio === '9:16') return { width: 720, height: 1280 };
  if (aspectRatio === '4:3') return { width: 1024, height: 768 };
  if (aspectRatio === '3:4') return { width: 768, height: 1024 };
  if (aspectRatio === '3:2') return { width: 1200, height: 800 };
  return { width: width || 1024, height: height || 1024 };
}

export async function generateMediaImage(
  input: MediaGenerateInput,
  providers: ProviderRegistry,
  studioStore: StudioStore
): Promise<{ asset: MediaAsset; task: TaskRecord }> {
  const ownerUid = input.ownerUid?.trim() || 'local';
  const settings = studioStore.getSettings(ownerUid);
  const providerName = input.providerName.trim() || 'Pollinations';
  const modelId = input.modelId.trim() || 'flux';
  const allowPaid = Boolean(input.allowPaid);

  providers.checkFreeModeCompliance(
    providerName,
    modelId,
    settings.freeModeOnly,
    allowPaid,
    ownerUid
  );

  const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
  const startedAt = new Date().toISOString();
  const task: TaskRecord = {
    id: taskId,
    ownerUid,
    type: 'image_gen',
    title: `Generación visual (${providerName} · ${modelId}): ${input.prompt.slice(0, 50)}`,
    status: 'running',
    progress: 20,
    agentIds: [],
    dependsOn: [],
    startedAt,
    meta: { providerName, modelId, aspectRatio: input.aspectRatio },
  };
  studioStore.upsertTask(task);

  const dims = dimensionsFromAspect(input.aspectRatio, input.width, input.height);

  try {
    let buffer: Buffer;
    let mimeType = 'image/png';
    let revisedPrompt: string | undefined;

    const lowerProv = providerName.toLowerCase();

    if (lowerProv.includes('pollinations')) {
      const seed = input.seed ?? Math.floor(Math.random() * 1_000_000);
      const rawUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(
        input.prompt
      )}?width=${dims.width}&height=${dims.height}&model=${encodeURIComponent(
        modelId
      )}&seed=${seed}&nologo=true`;
      const safeUrl = await assertSafeOutboundUrl(rawUrl, false);

      const lease = providers.acquireKeyForProvider(providerName, ownerUid);
      const apiKey = sanitizeApiKey(lease.key || '');
      if (apiKey && isAnyEncryptedSecret(apiKey)) {
        const decErr = new Error(
          'Error de descifrado AES-GCM: la API Key de Pollinations permanece cifrada y no puede enviarse.'
        );
        lease.release(false, 0, decErr);
        throw decErr;
      }
      const headers: Record<string, string> = {
        Accept: 'image/*',
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60_000);
      const reqStart = Date.now();
      let res: Response;
      try {
        res = await safeFetch(
          safeUrl,
          { headers, signal: controller.signal },
          { allowLocal: false, allowRedirects: true, maxRedirects: 2 }
        );
      } catch (err) {
        lease.release(false, Date.now() - reqStart, err);
        throw err;
      } finally {
        clearTimeout(timer);
      }

      if (!res.ok) {
        const errCt = (res.headers.get('content-type') || '').toLowerCase();
        let detail = '';
        if (!errCt.startsWith('image/') && !errCt.includes('octet-stream')) {
          const rawErr = (await res.text().catch(() => '')).slice(0, 300);
          const hasBinary = /[\x00-\x08\x0E-\x1F\uFFFD]|JFIF|Exif/i.test(rawErr);
          if (!hasBinary) {
            detail = rawErr.trim();
          }
        }
        const err =
          res.status === 402
            ? new Error(
                `Pollinations devolvió HTTP 402 (créditos Pollen insuficientes o límite público agotado para este modelo). Configura tu API Key en Proveedores (enter.pollinations.ai) o usa Gemini / OpenAI.${detail ? ` (${detail})` : ''}`
              )
            : new Error(
                `Pollinations no pudo generar la imagen (HTTP ${res.status}): ${detail || 'intenta otro modelo como flux o turbo.'}`
              );
        lease.release(false, Date.now() - reqStart, err, res.status, res.headers);
        throw err;
      }

      const ct = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
      if (!ct.startsWith('image/')) {
        const typeErr = new Error(`Pollinations devolvió un tipo inesperado (${ct}).`);
        lease.release(false, Date.now() - reqStart, typeErr);
        throw typeErr;
      }
      mimeType = ct;
      buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length < 256) {
        const emptyErr = new Error('La imagen recibida de Pollinations está vacía o corrupta.');
        lease.release(false, Date.now() - reqStart, emptyErr);
        throw emptyErr;
      }
      lease.release(true, Date.now() - reqStart, undefined, res.status, res.headers);
    } else if (lowerProv.includes('gemini')) {
      const targetProv = providers.get(providerName, ownerUid)
        ? providerName
        : providers.get('Gemini', ownerUid)
          ? 'Gemini'
          : providerName;
      const lease = providers.acquireKeyForProvider(targetProv, ownerUid);
      const apiKey = sanitizeApiKey(lease.key || '');
      if (!apiKey || isAnyEncryptedSecret(apiKey)) {
        const msg = apiKey
          ? `Error de descifrado AES-GCM: la API Key de ${targetProv} permanece cifrada.`
          : `Missing ${targetProv} key`;
        lease.release(false, 0, new Error(msg));
        throw new Error(
          apiKey
            ? `Error de descifrado AES-GCM en la API Key de ${targetProv}. Revisa la configuración en Proveedores.`
            : `Configura tu API Key de ${targetProv} en Proveedores para generar imágenes.`
        );
      }
      const ai = new GoogleGenAI({ apiKey });
      const parts: Array<
        | { text: string }
        | { inlineData: { mimeType: string; data: string } }
      > = [];

      if (input.referenceAssetId) {
        const refAsset = studioStore.getMediaAsset(input.referenceAssetId, ownerUid);
        if (refAsset) {
          const refFile = path.join(
            MEDIA_ASSETS_DIR,
            path.basename(refAsset.filename)
          );
          if (fs.existsSync(refFile)) {
            parts.push({
              inlineData: {
                mimeType: refAsset.mimeType,
                data: fs.readFileSync(refFile).toString('base64'),
              },
            });
          }
        }
      }
      parts.push({ text: input.prompt });

      const cleanModel = modelId.replace(/^models\//, '').trim();
      const reqStart = Date.now();
      let response;
      try {
        response = await ai.models.generateContent({
          model: cleanModel,
          contents: [{ role: 'user', parts }],
          config: {
            imageConfig: {
              aspectRatio: input.aspectRatio || '1:1',
            },
          },
        });
      } catch (err: unknown) {
        const httpStatus =
          typeof (err as { status?: unknown })?.status === 'number'
            ? (err as { status: number }).status
            : undefined;
        lease.release(false, Date.now() - reqStart, err, httpStatus);
        throw err;
      }

      let imgBase64 = '';
      let foundMime = 'image/png';
      const candidateParts = response.candidates?.[0]?.content?.parts || [];
      for (const part of candidateParts) {
        const typedPart = part as {
          thought?: boolean;
          text?: string;
          inlineData?: { data?: string; mimeType?: string };
        };
        if (typedPart.thought) continue;
        if (typedPart.inlineData?.data) {
          imgBase64 = typedPart.inlineData.data;
          foundMime = typedPart.inlineData.mimeType || 'image/png';
          break;
        }
        if (typedPart.text) {
          revisedPrompt = typedPart.text;
        }
      }
      if (!imgBase64) {
        const emptyErr = new Error(
          `El modelo "${cleanModel}" no devolvió datos de imagen. Verifica que sea un modelo de imagen válido y con facturación habilitada.`
        );
        lease.release(false, Date.now() - reqStart, emptyErr);
        throw emptyErr;
      }
      lease.release(true, Date.now() - reqStart);
      mimeType = foundMime;
      buffer = Buffer.from(imgBase64, 'base64');
    } else if (lowerProv.includes('openai')) {
      const targetProv = providers.get('OpenAI', ownerUid) ? 'OpenAI' : providerName;
      const lease = providers.acquireKeyForProvider(targetProv, ownerUid);
      const apiKey = sanitizeApiKey(lease.key || '');
      if (!apiKey || isAnyEncryptedSecret(apiKey)) {
        const msg = apiKey
          ? 'Error de descifrado AES-GCM: la API Key de OpenAI permanece cifrada.'
          : 'Missing OpenAI key';
        lease.release(false, 0, new Error(msg));
        throw new Error(
          apiKey
            ? 'Error de descifrado AES-GCM en la API Key de OpenAI. Revisa la configuración en Proveedores.'
            : 'Configura tu API Key de OpenAI en Proveedores.'
        );
      }
      const endpoint = await assertSafeOutboundUrl(
        'https://api.openai.com/v1/images/generations',
        false
      );
      const sizeStr =
        dims.width > dims.height
          ? '1536x1024'
          : dims.height > dims.width
            ? '1024x1536'
            : '1024x1024';

      const reqStart = Date.now();
      let res: Response;
      try {
        res = await safeFetch(
          endpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model: modelId,
              prompt: input.prompt,
              n: 1,
              size: modelId === 'dall-e-3' ? '1024x1024' : sizeStr,
              ...(modelId === 'dall-e-3' ? { response_format: 'b64_json' } : {}),
            }),
          },
          { allowLocal: false, allowRedirects: false }
        );
      } catch (err) {
        lease.release(false, Date.now() - reqStart, err);
        throw err;
      }
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 400);
        const err = new Error(`Error OpenAI Images (${res.status}): ${detail}`);
        lease.release(false, Date.now() - reqStart, err, res.status, res.headers);
        throw err;
      }
      const json = (await res.json()) as {
        data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
      };
      const item = json.data?.[0];
      if (!item) {
        const emptyErr = new Error('OpenAI no devolvió ninguna imagen.');
        lease.release(false, Date.now() - reqStart, emptyErr);
        throw emptyErr;
      }
      revisedPrompt = item.revised_prompt;
      if (item.b64_json) {
        buffer = Buffer.from(item.b64_json, 'base64');
        mimeType = 'image/png';
      } else if (item.url) {
        const safeImgUrl = await assertSafeOutboundUrl(item.url, false);
        const imgRes = await safeFetch(
          safeImgUrl,
          {},
          { allowLocal: false, allowRedirects: true, maxRedirects: 2 }
        );
        if (!imgRes.ok) {
          const dlErr = new Error(`No se pudo descargar la imagen generada (${imgRes.status}).`);
          lease.release(false, Date.now() - reqStart, dlErr, imgRes.status);
          throw dlErr;
        }
        mimeType = (imgRes.headers.get('content-type') || 'image/png').split(';')[0];
        buffer = Buffer.from(await imgRes.arrayBuffer());
      } else {
        const missingErr = new Error('Respuesta de OpenAI sin imagen.');
        lease.release(false, Date.now() - reqStart, missingErr);
        throw missingErr;
      }
      lease.release(true, Date.now() - reqStart, undefined, res.status, res.headers);
    } else {
      throw new Error(
        `El proveedor "${providerName}" no tiene soporte configurado para generación de imágenes. Usa Pollinations (gratis), Gemini o OpenAI.`
      );
    }

    const assetId = `img-${crypto.randomUUID().slice(0, 10)}`;
    const ext = extensionFromMime(mimeType);
    const filename = `${assetId}.${ext}`;
    const asset: MediaAsset = {
      id: assetId,
      ownerUid,
      prompt: input.prompt,
      revisedPrompt,
      providerName,
      modelId,
      width: dims.width,
      height: dims.height,
      aspectRatio: input.aspectRatio || '1:1',
      mimeType,
      filename,
      fileUrl: `/api/media/file/${assetId}`,
      projectPath: input.projectPath || undefined,
      createdAt: new Date().toISOString(),
    };

    studioStore.saveMediaAsset(asset, buffer);

    const finishedTask = studioStore.upsertTask({
      ...task,
      status: 'completed',
      progress: 100,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - Date.parse(startedAt),
      resultSummary: `Imagen generada (${dims.width}x${dims.height}) con ${providerName}/${modelId}.`,
    });

    return { asset, task: finishedTask };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    studioStore.upsertTask({
      ...task,
      status: 'failed',
      progress: 100,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - Date.parse(startedAt),
      error: msg,
    });
    throw err;
  }
}
