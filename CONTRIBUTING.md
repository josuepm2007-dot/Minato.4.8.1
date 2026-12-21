# Guía de Contribución — MINATO AI STUDIO

¡Gracias por tu interés en contribuir a **MINATO AI STUDIO**! Este proyecto busca ser una plataforma abierta, modular, segura y accesible para estudiantes, desarrolladores e investigadores.

---

## 1. Requisitos previos y puesta en marcha

1. **Node.js >= 20** y **npm**.
2. Instalar dependencias:
   ```bash
   npm install
   ```
3. (Opcional) Copiar `.env.example` a `.env` para ajustar cuotas comunitarias o secretos locales sin subir `.env` al repositorio.
4. Ejecutar en desarrollo:
   ```bash
   npm run dev
   ```
   El servidor inicia en `http://127.0.0.1:3000`.

---

## 2. Arquitectura en resumen

- **Frontend (`src/`)**: React 19 + TypeScript + Vite + Tailwind CSS v4.
  - `src/App.tsx`: shell principal, autenticación Google/Firebase, sincronización segura por sesión y carga diferida (`React.lazy`).
  - `src/components/`: pestañas modulares (`DashboardTab`, `GlobalChatTab`, `LiveStudioTab`, `ProvidersTab`, `ModelsTab`, `EngineeringTab`, etc.).
  - `src/services/firestoreStore.ts`: persistencia Firestore aislada por `ownerId == request.auth.uid`.
- **Backend (`server.ts` y `server/`)**: Express + TypeScript (`tsx`).
  - `server/providers.ts`: presets de 28+ proveedores HTTPS, adaptadores universales, streaming SSE y catálogo de modelos.
  - `server/resilience/keyEngine.ts`: `KeyPoolManager` con rotación LRU, pesos, circuit breakers y clasificación HTTP (`401/402/403/429/5xx`).
  - `server/router.ts`: `SmartModelRouter` por capacidades (`chat`, `code`, `reasoning`, `vision`, `image_generation`).
  - `server/orchestrator.ts`: motor universal de **Chat Global** con planificación DAG, contradicciones, herramientas reales (`doc_search`, `web_fetch` SSRF-safe) y continuidad.
  - `server/community/quotaManager.ts`: gestión justa de acceso comunitario compartido frente a claves propias (BYOK) y modelos locales.
  - `server/engineering/`: Engineering Core (workflows, 24 categorías de skills, learning, evals, quality gates, AppSec, Git worktrees, persistencia SHA-256 y `extensions/registry.ts`).
  - `server/netGuard.ts` y `server/security.ts`: guardia SSRF/DNS-rebinding, sesiones HMAC, CSRF, validación `Origin`/`Host` y tokens de aprobación explícita.

---

## 3. Cómo añadir un nuevo proveedor OpenAI-compatible

1. Verifica que el endpoint use **HTTPS** público (nunca URLs locales salvo Ollama/LM Studio explícitos) y documente claramente sus límites/precios.
2. En `server/providers.ts`:
   - Añade la entrada en `PROVIDER_PRESETS` indicando `type`, `url`, `model`, `tier`, `accessTier`, `capabilities`, `billingNote`, `keyUrl` y `keyLabel`.
   - Añade sus modelos verificados en `CURATED_CATALOG_MODELS`.
   - Si es un servicio de pago sin nivel gratuito, inclúyelo en `isModelFreeModeAllowed(...)`.
3. Ejecuta `npm test` para confirmar que `tests/security.test.ts` y `tests/evolutionUniversal.test.ts` validan URL, metadatos y reglas de modo gratuito.

---

## 4. Cómo registrar una extensión o conector declarativo

MINATO cuenta con un registro versionado con checksums SHA-256 en `server/engineering/extensions/registry.ts` y visible desde **Engineering Core → Extensiones**.

Ejemplo de manifiesto válido:

```json
{
  "id": "community.mi-conector",
  "name": "Mi Conector Comunitario",
  "version": "1.0.0",
  "category": "mcp_connector",
  "description": "Descripción clara de capacidades y alcance.",
  "entryType": "mcp_manifest",
  "permissions": ["workspace_read"],
  "capabilities": ["context_summary"],
  "minStudioVersion": "3.1.0"
}
```

Categorías permitidas: `provider_preset`, `agent_tool`, `agent_profile`, `skill_pack`, `mcp_connector`, `workflow_hook`.
Permisos permitidos: `provider_network`, `workspace_read`, `workspace_write_approved`, `memory_read`, `document_read`, `telemetry_read`, `agent_hook`.

---

## 5. Reglas de seguridad innegociables para PRs

1. **Cero secretos en el repositorio**: nunca incluyas API keys reales, tokens, credenciales de servicio ni `.env` con secretos.
2. **Privacidad y aislamiento multiusuario**: nunca compartas claves ni datos entre usuarios; no debilites `firestore.rules`.
3. **Respeto a SSRF y aprobaciones**: toda petición saliente a URLs externas debe usar `safeFetch` / `validateEndpointUrl` (`server/netGuard.ts`) y cualquier mutación sensible en workspace debe requerir `approvalToken`.
4. **Sin código muerto ni duplicación**: amplía los registros y adaptadores existentes en lugar de crear sistemas paralelos.

---

## 6. Verificación obligatoria antes de enviar cambios

```bash
npm test            # Suite Vitest completa
npm run typecheck   # TypeScript estricto (tsc --noEmit)
npm run lint:eslint # ESLint + reglas de seguridad Firestore
npm run build       # Compilación de producción Vite
```
