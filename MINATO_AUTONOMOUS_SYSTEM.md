# MINATO AI STUDIO — Arquitectura del Sistema Autónomo, Supervisión y Autorreparación

Este documento describe la arquitectura real implementada en **MINATO AI STUDIO** para la supervisión autónoma, trazabilidad estructurada de incidentes, autorreparación multiagente con rollback automático, continuidad por checkpoints, diagnóstico universal multilenguaje y diseño seguro de bases de datos.

---

## 1. Arquitectura General (Antes vs. Después)

### Estado Base Conservado
Se conservaron íntegramente los módulos funcionales existentes de MINATO AI STUDIO:
- **Backend Express + Vite (`server.ts`)**: Sesiones HMAC-SHA256 (`X-Minato-Session` + `X-Minato-CSRF`), desafío de arranque (`minato-boot-challenge`), validación Zod (`server/validation.ts`), protección SSRF (`server/netGuard.ts`), bóveda cifrada AES-256-GCM (`server/cryptoVault.ts`) y Live Preview aislado (`/live-preview`).
- **Orquestación Multiagente (`server/orchestrator.ts`, `server/router.ts`)**: `SmartModelRouter` (modos Automático y Manual), grafo DAG de dependencias (`buildAgentExecutionDag`), bus de mensajes (`MultiAgentMessageBus`) y detección de contradicciones.
- **Proveedores y Cuotas (`server/providers.ts`, `server/usageTracker.ts`)**: Adaptadores formales (OpenAI, Gemini, Anthropic, Ollama), rotación de claves de respaldo y telemetría de tokens/costos.
- **Workspace y Agente de Programación (`server/workspace.ts`, `server/agent.ts`)**: Sandbox seguro, respaldos SHA-256 previos a cada modificación y terminal controlada con lista blanca de comandos.
- **Frontend React (`src/App.tsx` y componentes)**: Navegación lateral de 15 vistas, Firebase Auth + Firestore opcional con privacidad de claves locales, Chat IA, Chat Global, Live Studio, Agentes, Proveedores, Modelos, Multimedia, Documentos, Repositorios, Tareas, Proyectos, Historial y Configuración.

### Capas Autónomas Añadidas (Sin Simulación)
1. **`MINATO INTELLIGENCE LOG CENTER` (`server/intelligenceLogs.ts`)**
2. **`MINATO AUTONOMOUS SUPERVISOR` y `MINATO AUTONOMOUS REPAIR ENGINE` (`server/supervisor.ts`)**
3. **`TaskContinuityManager` (`server/taskContinuity.ts`)**
4. **Diagnóstico Multilenguaje Universal (`server/languageDiagnostics.ts`)**
5. **Arquitecto Dinámico de Bases de Datos (`server/dbArchitect.ts`)**
6. **API de Inteligencia (`/api/intelligence/*` en `server/routes/intelligence.ts`)**
7. **Interfaz `MINATO SYSTEM INTELLIGENCE` (`src/components/SystemIntelligenceTab.tsx`), observador global UI (`src/App.tsx`, `src/components/ErrorBoundary.tsx`) e integración en vivo en Chat Global (`src/components/GlobalChatTab.tsx`)**

---

## 2. MINATO AUTONOMOUS SUPERVISOR (`server/supervisor.ts`)

`MinatoAutonomousSupervisor` observa de forma continua las operaciones del servidor Express, `Chat IA`, `Chat Global` (`GlobalOrchestrator`), herramientas del agente y excepciones del frontend enviadas a `/api/intelligence/client-error`.

### Clasificación Real de Causas y Orígenes
Mediante `diagnoseFailure(...)`, cada incidente se clasifica por origen (`provider`, `model`, `agent`, `tool`, `project`, `database`, `ui`, `user`, `system`), severidad (`info`, `warning`, `error`, `critical`) y tipo:
- **`user_cancelled` (`origin: 'user'`)**: Cancelación voluntaria del usuario. **Regla estricta:** `shouldAutoRetry = false` y `recommendedAction = 'none_user_cancelled'`. Nunca se reinicia automáticamente.
- **`timeout` (`cancellationKind: 'timeout'`)** y **`internal_abort` (`cancellationKind: 'internal'`)**: Interrupciones no solicitadas por el usuario; habilitan recuperación automática desde checkpoint dentro del presupuesto máximo de reintentos.
- **`invalid_key`** (HTTP 401/403): Indica fallo de credenciales del proveedor (rotación de clave de respaldo o cambio de proveedor).
- **`quota_exhausted`** (HTTP 402/423 o saldo insuficiente): Distingue agotamiento de cuota upstream de fallos del proyecto local y conmuta a alternativas gratuitas saludables.
- **`rate_limit`** (HTTP 429/503): Aplica espera progresiva y conmutación de proveedor/modelo.
- **`context_too_large`** (HTTP 413 o exceso de ventana): Activa compactación de contexto o cambio a modelo con mayor ventana.
- **`model_unavailable`** (HTTP 404 / modelo retirado o incompatible): Rota al siguiente modelo activo del proveedor o realiza fallback.
- **`connection_error`** (`ECONNREFUSED`, `ENOTFOUND`, `fetch failed`): Detecta proveedores locales apagados o errores de red sin bloquear la sesión.
- **`empty_or_malformed` / `incompatible_tools`**: Reintenta con modelo compatible.
- **`ui_runtime_error` (`origin: 'ui'`)**: Capturado por `ErrorBoundary` y `window.onerror` / `unhandledrejection` en `src/App.tsx`.
- **`code_syntax_or_runtime` (`origin: 'project'`)**: Errores `SyntaxError`, `TypeError`, `ReferenceError`, `TSxxxx`, `py_compile`, etc.
- **`database_error` (`origin: 'database'`)**: Errores SQL, claves foráneas, restricciones o migraciones (`severity: 'critical'`).

---

## 3. MINATO INTELLIGENCE LOG CENTER (`server/intelligenceLogs.ts`)

Centraliza hasta 600 registros persistentes en disco dentro de `STUDIO_DATA_ROOT`:
- `intelligence-logs.json` (índice estructurado atómico)
- `intelligence-logs.jsonl` (espejo línea por línea para auditoría)

### Los 17 Campos Estructurados por Incidente
Cada registro (`IntelligenceIncidentRecord`) almacena:
1. `id`: Identificador único (`inc-YYYYMMDD-xxxxxxxx`)
2. `timestamp`: Marca temporal ISO-8601
3. `agentName`: Agente u observador (`Orquestador Central`, `Programador`, `Auditor`, `Frontend UI`, `Express API`, `DB Architect`, etc.)
4. `providerName`: Proveedor involucrado
5. `modelId`: Modelo exacto utilizado
6. `operation`: Operación en curso
7. `componentOrFile`: Archivo, ruta o componente afectado
8. `errorType`: Categoría técnica del fallo
9. `originalTechnicalMessage`: Mensaje técnico original **sanitizado**
10. `probableCause`: Causa probable inferida
11. `diagnosis`: Diagnóstico técnico completo
12. `proposedSolution`: Solución recomendada o aplicada
13. `consultedModels`: Lista de modelos consultados (`providerName`, `modelId`, `role`, `riskScore`, `confidence`, `summary`, `ok`, `durationMs`)
14. `executedChanges`: Cambios ejecutados (`modify`, `create`, `rollback`, `model_switch`, `context_compact`, `config`, con `backupId`)
15. `testResults`: Resultado de verificación estática y pruebas (`passed`, `staticChecksOk`, `testsExecuted`, `testsOk`, `regressionsDetected`, `rolledBack`, `details`)
16. `finalStatus`: `pending` | `diagnosing` | `repairing` | `verifying` | `resolved` | `escalated`
17. `durationMs`: Duración total en milisegundos

Incluye además correlación automática de incidentes recientes (`relatedIncidentIds` en ventana de 15 minutos por `runId` o `componentOrFile + errorType`) y emisión SSE en tiempo real vía `GET /api/intelligence/logs/stream`.

### Sanitización Obligatoria de Secretos
Toda entrada y exportación pasa por `redactSecrets` y `sanitizeForExport` (`server/cryptoVault.ts`):
- Redacta tokens `sk-...`, `gsk_...`, `AIza...`, `hf_...`, cabeceras `Bearer ...` y claves sensibles en objetos anidados.
- Nunca persiste ni exporta API keys, contraseñas ni tokens de sesión.

---

## 4. MINATO AUTONOMOUS REPAIR ENGINE (`server/supervisor.ts`)

Implementa el ciclo completo de autorreparación en **7 fases**:
1. **Detección**: Crea o recupera el incidente en `IntelligenceLogCenter`. Bloquea reinicios si `cancellationKind === 'user'` y escala automáticamente si `retryCount >= maxRetries`.
2. **Diagnóstico base**: Ejecuta `runMultiLanguageAudit` sobre el proyecto activo para medir el número real de errores base (`baselineErrors`).
3. **Consulta multi-modelo**: `selectConsultationTargets` prioriza proveedores gratuitos y saludables sin cooldown ni claves inválidas, asignando roles técnicos complementarios (`root_cause`, `solution_proposal`, `risk_audit`).
4. **Consenso técnico**: Consolida opiniones válidas, ordena conjuntos de parches candidatos por menor `riskScore` (`<= 7`) y combina el diagnóstico determinista local si no hay modelos externos disponibles.
5. **Reparación con respaldo previo**: Exige aprobación explícita (`approvalToken` del ámbito `intelligence_repair` y `approvedWrite: true`). Captura un snapshot completo en memoria y backup SHA-256 en `WorkspaceManager` antes de escribir.
6. **Verificación y Rollback Automático**: Vuelve a ejecutar `runMultiLanguageAudit` y (si `approvedExec: true` y existen pruebas) `AgentTools.runTests(true)`. Si `afterAudit.totalErrors > baselineErrors` o fallan las pruebas (`testsOk === false`), **revierte automáticamente todos los archivos modificados o creados**, registra entradas `action: 'rollback'`, marca `rolledBack: true` y cambia el estado del incidente a `escalated`.
7. **Documentación**: Persiste el diagnóstico final, cambios ejecutados, resultados reales de verificación y tiempo empleado.

---

## 5. Continuidad de Tareas y Checkpoints (`server/taskContinuity.ts`)

`TaskContinuityManager` persiste el estado operativo en `task-checkpoints.json`:
- **Deduplicación de instrucciones**: `computeInstructionFingerprint(sessionId, instruction, projectPath)` detecta ejecuciones activas equivalentes dentro de una ventana de 10 minutos (`findDuplicateActiveTask`) y emite advertencia en `supervisor_event` para evitar trabajo duplicado.
- **Checkpoints incrementales**: Guarda ronda actual, `projectPath`, agentes completados, agentes fallidos, `repairAttemptCount`, `maxRepairAttempts`, bandera `cancelledByUser` y snapshot completo de `GlobalChatRun`.
- **Protección contra reinicio tras cancelación manual**: `canAutoRecover` y `GlobalOrchestrator.resumeFromCheckpoint` rechazan cualquier reanudación automática cuando `cancelledByUser === true` o se agotó `maxRepairAttempts`, exigiendo confirmación explícita (`forceManualResume: true`) desde la interfaz.
- **Reanudación con contexto preservado**: `buildResumeContext` conserva las salidas completadas y reanuda únicamente los agentes/rondas pendientes preservando el `projectPath`.

---

## 6. Diagnóstico Multilenguaje Universal (`server/languageDiagnostics.ts`)

Soporta análisis real sobre **22 lenguajes**:
- **Validadores integrados / TypeScript Compiler**: TypeScript (`.ts`, `.tsx`, `.jsx` via `typescript.transpileModule`), JSON, HTML (desbalance de `<script>` y detección de `innerHTML`/`document.write`), CSS/SCSS, SQL (guardia contra `DROP`/`TRUNCATE`/`DELETE` sin `WHERE`), YAML (detección de tabulaciones), XML y Markdown.
- **Sondeo real de herramientas externas**: `probeLanguageToolchain` verifica con `execFile` si existen binarios reales para Python (`python3 -m py_compile`), JavaScript (`node --check`), Bash (`bash -n`), PHP (`php -l`), Ruby (`ruby -c`), Java (`javac`), C (`gcc`), C++ (`g++`), C# (`dotnet`), Go (`gofmt`), Rust (`rustc`), Kotlin (`kotlinc`), Swift (`swiftc`) y PowerShell (`pwsh`).
- **Transparencia absoluta**: Si un compilador no está instalado en el entorno, reporta `installed: false` y `checkedWithExternalTool: false`, aplicando únicamente validación estructural local (`checkBalancedBraces` y `checkSecretLeaks`) sin simular compilaciones inexistentes.

---

## 7. Arquitecto Dinámico de Bases de Datos (`server/dbArchitect.ts`)

`analyzeAndDesignDatabase` diseña y valida esquemas para **SQLite, PostgreSQL, MySQL, MariaDB, SQL Server y MongoDB**:
- Genera **diagramas ER en Mermaid** (`erDiagram`), **DDL SQL / validadores `$jsonSchema`**, **scripts de migración transaccional** (`BEGIN; ... COMMIT;` / `BEGIN TRANSACTION; ... COMMIT TRANSACTION;`) y **snippets ORM** para **Drizzle** o **Prisma**.
- Detecta tablas sin `PRIMARY KEY`, claves foráneas apuntando a tablas inexistentes y recomienda índices para columnas FK o de filtrado frecuente (`email`, `slug`, `status`, `user_id`, `created_at`, etc.).
- **Protección de Producción**: Si `isProductionTarget: true` sin `hasBackupVerified: true`, marca `productionSafe: false`, `requiresExplicitApproval: true` y exige respaldo verificado + token de aprobación `db_migration_apply` antes de guardar migraciones en disco.

---

## 8. Endpoints HTTP y Panel Visual (`MINATO SYSTEM INTELLIGENCE`)

### Rutas bajo `/api/intelligence` (protegidas por `requireApiSession` + `X-Minato-CSRF`)
- `GET /api/intelligence/logs`: Consulta filtrada (`agentName`, `providerName`, `modelId`, `errorType`, `severity`, `finalStatus`, `search`) + estadísticas y listas únicas (`distinct`).
- `GET /api/intelligence/logs/stream`: Stream SSE de incidentes en tiempo real.
- `GET /api/intelligence/logs/:id`: Detalle completo de un incidente.
- `POST /api/intelligence/client-error`: Recepción de errores de UI / `ErrorBoundary` / `unhandledrejection`.
- `POST /api/intelligence/repair`: Ejecución diagnóstica o autorreparación con parche y verificación (requiere `approvalToken` con ámbito `intelligence_repair` cuando `approvedWrite` o `approvedExec` es `true`).
- `GET /api/intelligence/export`: Exportación sanitizada en `json`, `jsonl`, `markdown` o `html` (con soporte `download=1`).
- `GET /api/intelligence/gemini-package`: Paquete JSON sanitizado listo para pegar o subir en **Gemini AI Studio**, incluyendo arquitectura, proveedores activos (sin claves), componentes afectados, errores, pruebas reales ejecutadas, checkpoints y estado de compiladores.
- `GET /api/intelligence/checkpoints`: Listado de checkpoints persistidos.
- `POST /api/intelligence/languages/audit`: Estado real de los 22 lenguajes y auditoría sobre el proyecto activo.
- `POST /api/intelligence/db/design`: Diseño ER/DDL/ORM/migración y guardado opcional con token `db_migration_apply`.

### Panel Visual en Frontend (`src/components/SystemIntelligenceTab.tsx`)
Accesible desde la barra lateral en **System Intelligence** y directamente desde la barra de supervisión de **Chat Global**:
- **Registro de actividad**: KPIs en vivo, filtros por búsqueda, agente, proveedor, modelo, tipo de error, severidad y estado final, actualización automática cada 5s, vista maestro-detalle con los 17 campos y botones de diagnóstico/autorreparación.
- **Informes y Paquete Gemini**: Descarga directa en JSON, JSONL, Markdown y HTML, generador de Paquete Diagnóstico para Gemini AI Studio y visor de checkpoints.
- **Multilenguaje y Arquitecto DB**: Estado real de los 22 lenguajes, auditoría del proyecto activo, editor de tablas JSON, selector de motor/ORM y previsualización DDL + ER Mermaid.

---

## 9. Verificación y Límites de Seguridad

- **Pruebas automatizadas**: Verificadas en `tests/autonomous32.test.ts` junto con las suites existentes (`tests/security.test.ts`, `tests/security31.test.ts`, `tests/minato3.test.ts`, `tests/evolution31.test.ts`, `tests/firestore.rules.test.ts`).
- **Límites de seguridad**: Ninguna operación destructiva, escritura de parches o migración DB se ejecuta sin confirmación explícita del usuario y verificación HMAC del `approvalToken` en servidor.

---

## 10. Autonomous Control 2.0 (MINATO Beta v4.2.1)

Infraestructura integrada con Chat Global (sin crear chats paralelos ni duplicar agentes/Skills):

- **Computer Use Engine 2.0 (`server/autonomous/computerUseEngine.ts`)**:
  - Parseo real de geometría multimonitor (`kscreen-doctor` y `xrandr`) y resolución de coordenadas `logical`/`physical` con límites estrictos.
  - Acciones de puntero (`mouse_move`, `click`, `double_click`, `right_click`, `scroll`, `drag`) vía `ydotool`, escritura/atajos vía `wtype`, lectura de árbol `atspi_tree` y verificación visual SHA-256 antes/después (`verify_action`).
  - Todas las acciones de entrada exigen aprobación explícita. En entornos headless sin display/binarios devuelve `{ ok: false, executed: false }` y nunca simula clics ni capturas.
- **Browser Automation Engine 2.0 (`server/autonomous/browserAutomationEngine.ts`)**:
  - Motor HTTP/DOM SSRF-safe + soporte loopback real para **Chromium CDP** (`/json/version`, `/json/list`, comandos WebSocket) y **Firefox W3C WebDriver** (`/status`, sesiones y acciones interactivas).
  - Rechaza estrictamente endpoints de control que no sean loopback.
  - Acciones `performAction()` con fallback honesto en `http_dom` (`back`, `forward`, `reload`, `scroll`, `click` por enlace, `wait`, `get_dom`; rechaza `type`, `submit_form` y `screenshot` sin sesión real).
- **Workflow Engine Persistente (`server/autonomous/workflowEngine.ts`)**:
  - Restauración de flujos programados tras reinicio con detección de atrasos (`recoveredOverdueWorkflowIds`), `nextRunAt` + `lastScheduledSlot` e idempotencia.
  - Recuperación honesta de ejecuciones `RUNNING` interrumpidas a `PARTIALLY_COMPLETED`.
  - Checkpoints persistentes y `resumeRun()` (`POST /api/autonomous/workflows/runs/:runId/resume`), soporte `dependsOn`, `condition` y protección de pasos `irreversible`.
- **Puente Interno ACP (`server/autonomous/acpAdapter.ts`)**:
  - Identificado explícitamente como `ACP/1.0-minato-internal` (`standardAcpCompliant: false`, `externalWireDaemon: false`), sobre `MultiAgentMessageBus` con `correlationId`, `sessionId`, `state` y cancelación (`cancelRun`).
- **Hub Universal y Streaming SSE (`server/autonomous/autonomousControlHub.ts`, `server/routes/autonomous.ts`, `server/routes/globalChat.ts`)**:
  - Conecta los **32 agentes** existentes y las **14 Skills** de `SkillRegistry`.
  - Ejecución universal real en `POST /api/global-chat/autonomous-execute`.
  - Flujo SSE autenticado en `GET /api/autonomous/events` (consumido por `AutonomousControlTab.tsx` vía `apiFetch` manteniendo cabeceras `X-Minato-Session`/`X-Minato-CSRF`/`X-Minato-Uid`).
  - Matriz honesta de auditoría de 9 repositorios externos en `GET /api/autonomous/audit/repos` (ninguno presente en el workspace; `Skyvern` excluido por licencia AGPL).
- **Estado de pruebas físicas GUI**: Las pruebas sobre KDE Plasma 6 Wayland físico, `ydotool`, `wtype`, `spectacle`, `AT-SPI`, Firefox GUI y Chromium GUI requieren sesión gráfica real y están documentadas como `NOT_TESTED` en entorno headless.

---

## 11. Autonomous Control 3.0 (MINATO Beta v4.3.0)

- **Chat Global como centro único**: Controles inline **Plan autónomo** y **Ejecutar autónomo** en `src/components/GlobalChatTab.tsx` conectados a `/api/global-chat/autonomous-plan`, `/api/global-chat/autonomous-execute` y `/api/autonomous/approvals/:id/resolve`.
- **Escalado completo sin topes artificiales**: Selección dinámica sin `.slice(0, 8)` / `.slice(0, 5)` sobre los **32 agentes** y **14 Skills**.
- **Inspección real y memoria combinada**: Paso read-only `workspace_inspect` y `findRecoveryContext()` que une `TaskMemoryStore` + `ErrorIntelligenceVault` (sanitizado).
- **SSE reconectable**: Buffer acotado (`200` eventos) con replay por `Last-Event-ID` / `?lastEventId=` y deduplicación.
- **Browser Automation 3.0**: Sondeo de soporte Firefox WebDriver BiDi (`webSocketUrl`) y escaneo anti prompt-injection también en CDP y Firefox WebDriver.
- **Recuperación efectiva de workflows vencidos**: `recoverOverdueWorkflows()` (`POST /api/autonomous/workflows/recover-overdue`) ejecuta flujos seguros con idempotencia y pide aprobación explícita para flujos con pasos mutables/sensibles.
- **Auditoría honesta**: Los 9 repositorios externos (`computer-use-linux-main`, `Agent-S-main`, `OpenComputer-main`, `orbit-desktop-main`, `skyvern-main`, `OpenAdapt-main`, `browser-use-main`, `nanobrowser-master`, `OpenHands-main`) están marcados `NOT_AVAILABLE` / `NOT_PRESENT` por no existir en el workspace ni disponerse de enlaces externos; `Skyvern` sigue excluido por licencia AGPL-3.0.

