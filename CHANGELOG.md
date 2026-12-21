# Changelog

## [4.6.0] - 2026-12-19

### Real Autonomous Execution & Intelligence Evolution (Zero False Positives)
- **Sincronización oficial de versión `4.6.0`**: Actualización coherente en `shared/version.ts`, `package.json`, `metadata.json`, `index.html`, `README.md`, `tests/versionConsistency.test.ts`, `tests/minatoBeta.test.ts` y `tests/evolution311.test.ts`.
- **Multi-Agent Engine 3.0 (`server/autonomous/multiAgentCoordinator.ts`)**: Integración con el `ProviderRegistry` existente en `server.ts` (rotación y failover sin nuevas API keys), selección contextual de herramientas (eliminando regex estático), detección explícita de ciclos (Kahn), bloqueo estricto de subtareas dependientes ante fallos previos, eliminación del bypass de locks exclusivos, `phaseTrace[]` completo, reintentos acotados y etiquetado explícito `executionMode: 'simulated_test'`, `simulated: true` para ejecutores de prueba.
- **Skill Engine 3.0 (`server/autonomous/skillExecutionEngine.ts`)**: Ciclo ampliado (`DISCOVERED | SELECTED | LOADED | INJECTED | EXECUTING | VERIFIED | COMPLETED | FAILED | BLOCKED | SKIPPED`) con evidencias individuales por Skill (`evidences[]`, `relatedOperations[]`). Prohibición absoluta de marcar `COMPLETED`/`verifiedUsed` únicamente por inyección de contexto.
- **Universal Execution Dispatcher 3.0 (`server/autonomous/universalDispatcher.ts`)**: Comprobación real de readiness (`checkToolReadiness`), selección contextual (`selectToolsContextual`), nuevas herramientas seguras (`native:workspace.mkdir`, `native:workspace.delete` con aprobación de un solo uso y `native:workspace.test_runner` con allowlist `test|build|typecheck|lint` y `shell: false`), además de endpoints `GET /api/autonomous/tools/readiness` y `POST /api/autonomous/tools/select`.
- **Computer Use Linux Worker (`server/autonomous/computerUseLinuxWorker.ts`)**: Campos `isRealBinaryVerified` y `protocolTestOnly` para distinguir rigurosamente un binario Rust real de un script de protocolo, más `ensureConnected()`.
- **Execution Receipt 3.0 (`server/autonomous/executionVerifier.ts`)**: Recibos SHA-256 v3.0 con `executionMode`, `simulated`, `agentExecutionSummaries`, `skillVerifications`, `toolReadinessSnapshot`, `repairAttempts`, `approvalsUsed` y `redactedArgs`.
- **Loop de autocorrección y etapas Browser (`server/autonomous/autonomousControlHub.ts`)**: Clasificación `found | opened | extracted | analyzed | verified` en navegador/investigación y recuperación acotada con registro `repairAttempts[]`.
- **Suite clasificada 4.6.0 (`tests/minato460RealExecution.test.ts`)**: Pruebas estrictamente separadas entre simuladas y reales en categorías A–G.

## [4.5.0] - 2026-12-19

### Real Autonomous Execution — Universal Intelligence Evolution
- **Sincronización oficial de versión `4.5.0`**: Actualización coherente de `shared/version.ts`, `package.json`, `metadata.json`, `index.html`, `README.md`, `tests/versionConsistency.test.ts`, `tests/minatoBeta.test.ts` y `tests/evolution311.test.ts`.
- **Universal Execution Dispatcher 2.0 (`server/autonomous/universalDispatcher.ts`)**: Pipeline real `Registry → Discovery → Capability Matching → Permission Validation → Dispatcher → Tool Adapter → Execution → Evidence → Audit`. Adaptadores reales para `native:computer_use.{probe,interact,linux_worker}`, `native:browser.{extract,research,interact}`, `native:workflow.{engine,run,organize_propose}`, `native:workspace.{inspect,list,read,write,git_status,git_diff}`, `cap:<id>` y `mcp:<serverId>:<toolName>` con protección de conflicto optimista (`expectedSha256`), timeout y cancelación `AbortSignal`.
- **Multi-Agent Coordinator 2.0 (`server/autonomous/multiAgentCoordinator.ts`)**: Ejecución real en olas DAG (paralelo independiente + secuencial dependiente) sobre los **32 agentes especializados**, despacho `AcpEnvelope` por cada agente (superando el límite a `selectedAgents[0]`), contexto ascendente compartido y bloqueo de rutas exclusivas contra colisiones.
- **Skill Engine 2.0 (`server/autonomous/skillExecutionEngine.ts`)**: Ciclo de vida verificable (`DISCOVERED → SELECTED → LOADED → EXECUTING → COMPLETED | FAILED | BLOCKED`) sobre las **14 Skills activas**, carga de instrucciones completas, resolución transitiva de dependencias, comprobación de herramientas recomendadas y prohibición de marcar `COMPLETED` sin inyección y ejecución verificada.
- **Computer Use Linux Worker (`server/autonomous/computerUseLinuxWorker.ts`)**: Adaptador MCP real por stdio JSON-RPC 2.0 (`spawn` con `shell: false`) con estados honestos `NOT_DETECTED | DETECTED | AVAILABLE | CONNECTED | EXECUTABLE | VERIFIED`, manteniendo el comportamiento fail-closed en entornos headless.
- **Verification Engine 2.0 (`server/autonomous/executionVerifier.ts`)**: `ExecutionReceipt` v2.0 con `executionId`, `agentIds`, `skillIds`, `toolIds`, `evidencesCount`, `errorsCount`, `recoveryAttempts` y resúmenes consolidados.
- **Nuevos endpoints (`server/routes/autonomous.ts`)**: `POST /api/autonomous/tools/dispatch`, `GET /api/autonomous/tools/executions`, `GET /api/autonomous/skills/lifecycle`, `GET /api/autonomous/multiagent/runs`, `GET /api/autonomous/computer-use/worker-status` y `POST /api/autonomous/computer-use/worker-connect`.
- **Pruebas reales 4.5.0 (`tests/minato450RealExecution.test.ts`)**: Cobertura integral de categorías A–G incluyendo roundtrip stdio JSON-RPC 2.0 real con subproceso Node, DAG multi-agente, ciclo de vida de Skills, conflictos optimistas en Workspace, recuperación y recibos v2.0.

## [4.4.0] - 2026-12-19

### Universal Autonomous Intelligence, auditoría maestra de 9 repositorios, recibos SHA-256 y Tool Registry unificado
- **Sincronización oficial de versión `4.4.0`**: Actualización coherente de `shared/version.ts`, `package.json`, `metadata.json`, `index.html`, `README.md`, `tests/versionConsistency.test.ts`, `tests/minatoBeta.test.ts` y `tests/evolution311.test.ts`.
- **Auditoría real de los 9 repositorios externos (`server/autonomous/autonomousControlHub.ts`, `src/components/AutonomousControlTab.tsx`, `MINATO_4.4.0_MASTER_REPORT.md`)**: Matriz actualizada con `auditStatus: 'AUDITED'`, `status: 'EVALUATED_EXTERNAL'`, `presentInWorkspace: false`, licencias exactas (incluyendo exclusión legal de **Skyvern AGPL-3.0**), `zipFile`, `fileCount`, `stack`, `url` y `integrationProposal` de los 9 proyectos (25,902 archivos auditados en origen).
- **Seguridad reforzada (`server/autonomous/permissionManager.ts`)**: Protección anti-replay de un solo uso en `consumeApprovedRequest()`, confinamiento de rutas con protección contra escape por enlaces simbólicos (`fs.realpathSync`), patrones ampliados ES/EN de prompt injection, envoltorio `wrapUntrustedContent()` y validación estricta de subcomandos `git` de solo lectura.
- **Chat Global y Sistema Universal de Herramientas (`server/capabilities/toolRegistry.ts`, `server/autonomous/autonomousControlHub.ts`, `server/engineering/skills/registry.ts`, `server/orchestrator.ts`)**: Nuevo `listUniversalTools()` unificando herramientas nativas, builtin, dinámicas y MCP; eliminado el tope artificial de `maxSkills: 8` / `maxSkills: 3` para habilitar las 14 Skills activas según relevancia y presupuesto de contexto; `MAX_REPLAY_EVENTS` y `MINATO_MAX_EXTRACTED_URLS` configurables.
- **Recibos verificables SHA-256 y auditoría redactada (`server/autonomous/executionVerifier.ts`)**: Generación automática de `ExecutionReceipt` canónico (`receiptHash`) al finalizar tareas y registro persistente `AuditEventRecord` con redacción de credenciales.
- **Motores 2.0**:
  - `ComputerUseEngine`: diagnósticos `DesktopRouteDiagnostics` (probe de `computer-use-linux`, `/dev/uinput` R/W, `xdg-desktop-portal`, `wlr-randr`) con fallo cerrado explícito en ausencia de ruta válida.
  - `BrowserAutomationEngine`: políticas por sitio inspiradas en Nanobrowser (`ask` / `auto_read` / `blocked`) y etiquetado `wrapUntrustedContent()` ante inyección detectada.
  - `WorkflowEngine`: versionado automático en `upsertWorkflow`, interpolación segura de variables `{{var}}`, redacción de secretos al grabar pasos (`recordStep`), y respeto a `idempotent: false`.
  - `TaskMemoryStore` y `ErrorRecoveryEngine`: TTL de expiración, ámbito `projectId`, invariante `isAuthority: false`, capacidad configurable (`MINATO_TASK_MEMORY_MAX_ENTRIES`), detección de bucles repetitivos (≥3) y guarda no-idempotente.
- **Nuevos endpoints (`server/routes/autonomous.ts`)**: `GET /api/autonomous/tools/universal`, `GET /api/autonomous/tasks/:taskId/receipt`, `GET /api/autonomous/audit-events`, `GET/POST/DELETE /api/autonomous/browser/policy`, `POST /api/autonomous/execute` y soporte de `variables`/`idempotent`/`compensationHint`/`projectId`/`verifiedOnly`/`ttlMs`.
- **Nota honesta de entorno**: Las pruebas físicas en sesión gráfica Kubuntu KDE Plasma 6 Wayland, `/dev/uinput`, AT-SPI y navegadores Firefox/Chromium GUI permanecen marcadas honestamente como `BLOCKED` / `NOT_TESTED` dentro del contenedor headless.

## [4.3.0] - 2026-12-19

### Autonomous Control 3.0, integración unificada en Chat Global, SSE replay y recuperación efectiva de workflows
- **Sincronización oficial de versión `4.3.0`**: Alineación de `shared/version.ts`, `package.json`, `metadata.json`, `index.html`, `README.md`, `security_spec.md`, `MINATO_AUTONOMOUS_SYSTEM.md`, extensiones integradas y pruebas (`tests/versionConsistency.test.ts`, `tests/minatoBeta.test.ts`, `tests/evolution311.test.ts`).
- **Chat Global unificado (`src/components/GlobalChatTab.tsx`, `server/routes/globalChat.ts`)**: Botones **Plan autónomo** y **Ejecutar autónomo** integrados en el compositor principal con tarjeta inline compacta (Dark Neon Glass) que muestra agentes/skills seleccionados, pasos ejecutados por motor, pistas de recuperación, artefactos creados y botones inline **Aprobar y ejecutar / Rechazar**.
- **Hub autónomo sin recortes artificiales (`server/autonomous/autonomousControlHub.ts`)**: Eliminados los límites `.slice(0, 8)` / `.slice(0, 5)` en la selección dinámica de agentes y Skills; nuevo paso real de solo lectura `workspace_inspect`; `findRecoveryContext()` combinando `TaskMemoryStore` y `ErrorIntelligenceVault` (sanitizado sin secretos); buffer circular SSE (`200` eventos) con `replayEventsSince()` y matriz honesta de los 9 repositorios externos ausentes (`auditStatus: 'NOT_AVAILABLE'`).
- **SSE reconectable y nuevos endpoints (`server/routes/autonomous.ts`)**: Soporte de `Last-Event-ID` / `?lastEventId=` con deduplicación en `GET /api/autonomous/events`, `POST /api/autonomous/workflows/recover-overdue` y `GET /api/autonomous/recovery-context`.
- **Browser Automation 3.0 (`server/autonomous/browserAutomationEngine.ts`)**: Detección de `capabilities.webSocketUrl` (Firefox WebDriver BiDi) en `probeFirefoxWebDriver()` y escaneo anti prompt-injection (`promptInjectionFlagged`) en contenido extraído de Firefox WebDriver y Chromium CDP.
- **Recuperación efectiva de workflows vencidos (`server/autonomous/workflowEngine.ts`)**: `recoverOverdueWorkflows()` ejecuta automáticamente flujos seguros atrasados con claves de idempotencia `sched:<id>:<nextRunAt>` y crea solicitudes de aprobación explícita para flujos controlados/sensibles.
- **Fix de seguridad en Live Preview (`server/routes/liveStudio.ts`)**: `createLivePreviewMiddleware` ahora devuelve `403` (`X-Minato-Preview-Error: cross_project`) cuando el propietario ya posee un proyecto activo autorizado e intenta acceder con un token de otro proyecto, preservando `404` (`project_missing`) cuando no hay ningún proyecto autorizado.
- **Nota honesta de entorno**: Los 9 repositorios externos siguen ausentes en el workspace (`NOT_AVAILABLE`); las pruebas físicas de GUI Wayland permanecen `NOT_TESTED` en entorno headless; y `tests/optimizationIntegrity.test.ts:113` espera `>= 7` registros históricos en `/root/.minato/minato-studio-3/error-intelligence-vault.json` (el contenedor solo contiene 1 registro real de runtime).

## [4.2.1] - 2026-12-19

### Autonomous Control 2.0, ejecución universal, recuperación de flujos y consistencia de versión
- **Sincronización oficial de versión `4.2.1`**: Alineación de `shared/version.ts`, `package.json`, `metadata.json`, `index.html`, `README.md`, `security_spec.md`, extensiones integradas y pruebas (`tests/versionConsistency.test.ts`, `tests/minatoBeta.test.ts`, `tests/evolution311.test.ts`).
- **Computer Use Engine 2.0 (`server/autonomous/computerUseEngine.ts`)**: Resolución de coordenadas lógicas/físicas, parseo de `kscreen-doctor` y `xrandr`, operaciones de puntero (`mouse_move`, `click`, `double_click`, `right_click`, `scroll`, `drag`) con `ydotool` bajo aprobación obligatoria, `atspi_tree`, verificación visual SHA-256 antes/después (`verify_action`) y rechazo honesto en entornos headless.
- **Browser Automation Engine 2.0 (`server/autonomous/browserAutomationEngine.ts`)**: Validación SSRF loopback-only para endpoints de control, integración real CDP (HTTP + WebSocket nativo) y Firefox W3C WebDriver, `performAction()` con fallback `http_dom` honesto (`back`, `forward`, `reload`, `scroll`, `click` de enlaces, `wait`, `get_dom`, rechazando `type`/`submit_form`/`screenshot` sin sesión real) y `getCachedSummary()` con conteo real de navegadores locales.
- **Workflow Engine persistente (`server/autonomous/workflowEngine.ts`)**: Restauración de programación tras reinicio con detección de atrasos (`recoveredOverdueWorkflowIds`), claves de idempotencia (`nextRunAt`, `lastScheduledSlot`), recuperación honesta de ejecuciones `RUNNING` a `PARTIALLY_COMPLETED`, checkpoints persistentes y `resumeRun()`, dependencias (`dependsOn`), condiciones (`condition`) y protección de pasos `irreversible`.
- **ACP interno transparente (`server/autonomous/acpAdapter.ts`)**: Identificador `ACP/1.0-minato-internal` (`standardAcpCompliant: false`, `externalWireDaemon: false`), `getCompatibilityReport()`, ciclo de vida con `correlationId`/`sessionId`/`state` y cancelación (`cancelRun`).
- **Autonomous Control Hub & Chat Global (`server/autonomous/autonomousControlHub.ts`, `server/routes/globalChat.ts`, `server/routes/autonomous.ts`)**: Integración con `SkillRegistry` (14 Skills) y los 32 agentes existentes, ejecución real `POST /api/global-chat/autonomous-execute`, stream SSE autenticado `GET /api/autonomous/events`, matriz honesta de auditoría de repositorios externos (`GET /api/autonomous/audit/repos`) y UI conectada en `src/components/AutonomousControlTab.tsx`.
- **Limitaciones verificadas**: Las pruebas físicas de GUI (KDE Plasma 6 Wayland, `ydotool`, `wtype`, `spectacle`, AT-SPI, Firefox/Chromium GUI) requieren sesión gráfica real y permanecen marcadas como `NOT_TESTED` en entorno headless.

## [4.1.1] - 2026-12-18

### Actualización oficial de versión, seguridad multiusuario y rediseño visual macOS Tahoe
- **Fuente única de verdad de versión (`shared/version.ts`)**: Unificación oficial de `4.1.1` entre `package.json`, `metadata.json`, `index.html`, backend (`server.ts`, `/api/health`, `/api/status`, registro de extensiones, investigación web/repos, cliente MCP) y frontend (`App.tsx`, `DashboardTab`, `SettingsTab`, `EngineeringTab`).
- **Aislamiento de seguridad reforzado**: Filtrado estricto por `ownerUid` de sesión en `/api/intelligence/*` (incluyendo SSE, exportaciones y paquetes diagnósticos) y eliminación de bypass cruzado en telemetría y controles de ejecución de Chat Global (`/api/global-chat/runs/:runId/*`).
- **Rediseño visual macOS Tahoe + Dark Neon Glass**: Sidebar glass agrupado y colapsable (`252px` / `72px`), barra superior limpia, Command Center en Dashboard, corrección de rejilla maestro-detalle en System Intelligence y migración de estilos base a `@layer components` en Tailwind v4 para eliminar solapamientos en buscadores.
- **Pruebas de consistencia de versión (`tests/versionConsistency.test.ts`)**: Verificación automatizada de coherencia `4.1.1` entre manifiesto, metadatos, HTML, frontend, backend y extensiones.

## [3.1.1] - 2026-12-16

### Evolución universal de conocimiento, investigación, MCP, Gemini Interactions y aislamiento
- **Investigación web multi-motor y proporcional (`server/capabilities/webResearch.ts`, `researchHub.ts`)**: Registro modular de motores (`duckduckgo`, `wikipedia`, `hackernews`, `arxiv`, `openalex`), extracción HTML de fechas/metadatos y detección de obsolescencia, seguimiento de enlaces con guardia SSRF (`safeFetch`), envoltorio anti prompt-injection (`[EXTERNAL_UNTRUSTED_DATA]`), detección de contradicciones entre fuentes, preguntas de seguimiento, caché persistente y clasificación proporcional de complejidad (`none` en preguntas triviales).
- **Investigación de repositorios, paquetes y seguridad (`server/capabilities/repoResearch.ts`, `routes/repos.ts`, `ReposTab.tsx`)**: Integración con GitHub, GitLab, Sourcegraph, npm, PyPI y OSV (`api.osv.dev`); inspección de releases, tags, commits, issues, PRs, README, changelog, dependencias y lectura de archivos arbitrarios (acceso privado solo con token transitorio de sesión), más evaluador de compatibilidad contra el proyecto activo.
- **Google Gemini Interactions API y Embeddings (`server/providers.ts`)**: Integración con `@google/genai` `ai.interactions.create`, encadenamiento `previous_interaction_id`, herramientas nativas (`google_search`, `url_context`, `code_execution`), bucle multi-ronda `function_call` → `function_result`, extracción de citaciones y embeddings `gemini-embedding-2`.
- **Cliente MCP real JSON-RPC 2.0 (`server/mcp/client.ts`, `routes/mcp.ts`, `EngineeringTab.tsx`)**: Transporte HTTP/SSE real, credenciales cifradas AES-256-GCM, validación SSRF, descubrimiento de tools y resources, registro de actividad y compuerta `approvalToken` (`mcp_tool_exec`) para tools mutantes o sensibles.
- **Índice RAG híbrido y aislamiento estricto por usuario (`server/capabilities/knowledgeIndex.ts`, `routes/knowledge.ts`, `DocumentsTab.tsx`, `community/quotaManager.ts`)**: Fragmentación con control de vigencia, recuperación híbrida léxica + semántica, aislamiento por `ownerUid` (`X-Minato-Uid`) en conversaciones, memoria, documentos, tareas, media, repos, sesiones globales, RAG y MCP, y cuotas persistentes por categoría (`byok`, `local`, `owner_configured`, `paid_credits`, `community_shared`).
- **Coherencia de versión `3.1.1`**: Unificación de versión en `package.json`, endpoints `/api/health` y `/api/status`, registro de extensiones y pruebas automatizadas en `tests/evolution311.test.ts`.

## [3.1.0] - 2026-12-14

### Seguridad crítica y endurecimiento
- **Sesiones, CSRF y Host/Origin**: El servidor escucha en `127.0.0.1` por defecto (`MINATO_ALLOW_EXTERNAL` explícito para exposición externa junto con `MINATO_ADMIN_SECRET`). Los tokens HMAC de sesión incluyen expiración (TTL), revocación (`/api/auth/logout`), verificación estricta de `Origin`/`Host` sin confiar en cabeceras falsificables del cliente, y protección administrativa.
- **Aislamiento de Live Studio**: Vistas previas servidas mediante tokens temporales vinculados al proyecto (`/preview/:token/*` y soporte `MINATO_PREVIEW_ORIGIN`) con `Content-Security-Policy` restrictiva (`connect-src 'none'`), `Referrer-Policy: no-referrer`, bloqueo de acceso a `localStorage`/API keys y exclusión de dotfiles sensibles.
- **Proveedores, Vault y SSRF**: Al cambiar el dominio/URL de un proveedor se eliminan automáticamente las claves guardadas; todas las credenciales en reposo se cifran con AES-256-GCM (`server/cryptoVault.ts`) sin exponerse al frontend ni a logs; y `server/netGuard.ts` (`safeFetch`) valida DNS contra rangos privados/reservados, redirecciones HTTP y certificados TLS.
- **Git, Terminal controlada y Chat Global**: Lista blanca estricta de flags y subcomandos de solo lectura para `git`, `python3`, `pytest` y utilidades permitidas; verificación de symlinks con `realpathSync`; registro estructurado de auditoría (`/api/agent/audit`); soporte opcional `MINATO_DOCKER_SANDBOX`; y valor seguro por defecto `allowWorkspaceWrite = false` en Chat Global.
- **Backups SHA-256 y Firestore**: Manifiestos `.sha256.json` verificados antes de cada restauración, advertencia explícita ante fallback a `/tmp`, reglas Firestore ampliadas (`studioSync`) validadas con `eslint-plugin-security-rules` y pruebas unitarias en `tests/firestore.rules.test.ts`.
- **Dependencias**: Actualización de paquetes críticos (`express`, `vite`, `@google/genai`, `vitest`) y generación de `package-lock.json` con `npm audit --omit=dev` limpio.

### Evolución arquitectónica e inteligencia 3.1
- **Proveedores, Favoritos y Scorecards**: Adaptadores formales (`server/providers/adapters.ts`), endpoints `/api/studio/favorites` y `/api/studio/scorecards`, y filtros de favoritos (`★`) en `ModelsTab.tsx`.
- **Orquestación Multi-Agente y Coding Agent 2.0**: Bus de mensajes entre agentes (`MultiAgentMessageBus`), orden topológico DAG (`buildAgentExecutionDag`), detector de contradicciones técnicas (`detectRoundContradictions`) y grafo de dependencias de código 1-hop (`server/codeGraph.ts`).
- **Memoria 3 niveles + BM25**: Niveles `short_term`, `project` y `long_term` con búsqueda semántica BM25 (`/api/memory/search`) integrada en `MemoryManagerModal.tsx` y en los flujos de agentes.
- **Observabilidad y Modularización Frontend**: Gráficos SVG en `UsageResourcesPanel.tsx` y `DashboardTab.tsx` (disponibilidad, latencia, tokens reales vs. estimados, coste USD y benchmarks por rol), carga diferida con `React.lazy` + `Suspense` en `App.tsx`, y extracción de subcomponentes (`live-studio/codeUtils.tsx`, `global-chat/AgentExecutionCard.tsx`, `providers/BackupKeysSection.tsx`).

## [2.0.0] - 2026-12-13

### Seguridad de API, aprobaciones y aislamiento
- Autenticación obligatoria en rutas `/api/*` mediante tokens HMAC efímeros (`X-Minato-Session`) en memoria del cliente y verificación de mismo origen.
- Aprobación validada en el servidor con tokens HMAC de un solo uso ligados al digest del payload para escrituras de archivos, restauraciones, ejecución de comandos y aplicación de diffs del agente (`previewToken`, `proposalToken`, `approvalToken`).
- Endurecimiento de `AgentTools`: eliminación de `node`, `npm`, `cat`, `head` y `tail` de la terminal controlada, restricción estricta de `python -m`, validación de rutas en argumentos y saneamiento de variables de entorno hijas (`buildSafeChildEnv`).
- Endurecimiento de `WorkspaceManager`: comparación por prefijo de rutas de sistema prohibidas, protección de directorios sensibles del usuario (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config`, `~/.kube`, `~/.docker`), verificación real con `fs.realpathSync` y almacenamiento persistente en `~/.minato` (con respaldo en `/tmp`).
- Guardia SSRF con resolución DNS y bloqueo de rangos privados/reservados IPv4/IPv6 en `server/providers.ts`, manteniendo HTTP loopback únicamente para Ollama local.
- Incorporación de `helmet`, `express-rate-limit`, validación de entradas con `zod` y cancelación inmediata de streams al proveedor cuando el cliente cierra la petición.
- Opción de privacidad *Solo en navegador* para conservar API keys únicamente en `localStorage` sin subirlas a Firestore.

### Arquitectura, proveedores e interfaz
- Modularización de `server.ts` en routers dedicados (`server/routes/chat.ts`, `providers.ts`, `workspace.ts`, `agent.ts`) más `server/security.ts` y `server/validation.ts`.
- Respeto estricto al proveedor y modelo elegidos por el usuario tanto en Chat IA como en Agente, con sincronización directa al guardar o probar conexión y catálogo embebido de respaldo en `server/defaultFileFormats.ts`.
- Actualización visual con tokens CSS, superficies glassmorphism, acentos cyan accesibles, cursor de streaming, soporte `prefers-reduced-motion` y limpieza de `package.json`.
- Incorporación de suite automatizada de seguridad en `tests/security.test.ts` (Vitest).

## [1.0.0] - 2026-12-12

### Base inicial
- Prototipo inicial multi-proveedor, explorador de workspace, backups atómicos y Coding Agent.
