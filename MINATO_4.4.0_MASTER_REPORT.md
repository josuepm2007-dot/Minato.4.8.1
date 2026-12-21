# MINATO Beta 4.4.0 — Master Report (Universal Autonomous Intelligence)

**Versión**: `4.4.0` (`MINATO Beta · v4.4.0`)  
**Fecha**: `2026-12-19`  
**Base evolutiva**: `MINATO AI STUDIO 4.3.0` (`josuepm2007-dot/Minato.4.3.0`)  
**Hardware / OS objetivo**: Kubuntu · KDE Plasma 6 · Wayland · Intel Core i3-1215U (6C/8T) · Intel UHD · 7.5 GiB RAM · Firefox principal (+ Chromium opcional)

---

## A. Auditoría inicial y preservación

- **Baseline SHA-256**: `.minato-audit-baseline/minato-4.4.0-pre-change-manifest.json` (215 archivos previos a los cambios de 4.4.0).
- **Intacto sin modificar**: Firebase, Firestore, Auth, `firestore.rules`, `firebase-applet-config.json`, `src/firebase.ts`, credenciales/claves almacenadas, los **32 agentes especializados**, las **14 Skills activas** y la estética **Dark Neon Glass**.
- **Topes artificiales eliminados**:
  - `server/engineering/skills/registry.ts`: `Math.max(1, Math.min(8, options.maxSkills ?? 4))` → ahora permite seleccionar todas las Skills activas relevantes (`activeCatalogCount`), respetando `options.maxSkills` cuando se especifica explícitamente.
  - `server/orchestrator.ts`: eliminada la restricción fija `maxSkills: 3`; la guía de Skills se ajusta dinámicamente con `compactTextForBudget(..., 3600)`.
  - `server/autonomous/autonomousControlHub.ts`: `MAX_REPLAY_EVENTS` configurable vía `MINATO_MAX_REPLAY_EVENTS` (default `400`, rango `100..2000`) y extracción de URLs configurable vía `MINATO_MAX_EXTRACTED_URLS` (default `12`).
  - `server/autonomous/taskMemory.ts`: capacidad configurable vía `MINATO_TASK_MEMORY_MAX_ENTRIES` (default `1000`, rango `100..5000`).

---

## B. Matriz obligatoria de los 9 repositorios externos auditados

Fuente: `MINATO_NINE_REPOSITORIES_MASTER_AUDIT_77166539.html` (9/9 ZIP con CRC íntegro, **25,902 archivos** inventariados). Ninguno de los repositorios externos está incrustado en el núcleo de MINATO (`presentInWorkspace: false`, `status: EVALUATED_EXTERNAL`, `auditStatus: AUDITED`).

| Proyecto | Capacidad | Estado actual en MINATO | Aportación externa | Integración propuesta | Prioridad | Evidencia |
| --- | --- | --- | --- | --- | --- | --- |
| **computer-use-linux** (MIT, 184 archivos) | Backend nativo Linux de escritorio (AT-SPI, KWin DBus, portal, `/dev/uinput`, `wlr-screencopy`, `doctor` JSON) | `ComputerUseEngine` propio con `DesktopRouteDiagnostics` y probe de `computer-use-linux`, `/dev/uinput` y portal XDG (fail-closed) | Worker Rust ligero CLI + stdio MCP ideal para KDE Plasma 6 Wayland en i3-1215U / 7.5 GiB RAM | Integrar como worker Rust independiente vía MCP stdio; traducir tools a contratos MINATO y conservar autorización propia | **Alta** | `Cargo.toml, README.md, src/, tests/, install.sh, gnome-shell-extension/` · `computer-use-linux-main.zip` · https://github.com/agent-sh/computer-use-linux |
| **Agent S** (Apache-2.0, 865 archivos) | Agente visual de computer-use con grounding, planificación S2–S4 y evaluación OSWorld | Orquestación nativa de 32 agentes + `ExecutionVerifier` y verificación visual SHA-256 | Patrones de grounding, planificación jerárquica y evaluación reproducible | Adoptar solo patrones de grounding/planning/eval en prototipo aislado; no portar dependencias pesadas (`Python >=3.12`, `boto3`, OSWorld) | **Media** | `README.md, models.md, agent_s4/pyproject.toml, gui_agents/, app/, osworld_setup/` · `Agent-S-main.zip` · https://github.com/simular-ai/Agent-S |
| **OpenComputer** (MIT, 43 archivos) | Agente de escritorio visual con IPC estrecho, cancelación y aprobación por acción | `AutonomousPermissionManager` (single-use anti-replay) + cancelación por tarea | Patrones de IPC tipado, approval broker y ciclo screenshot→verify | Reutilizar patrones de IPC, cancelación y aprobación; no desplegar el ejemplo local vLLM (GPU 16 GB excede 7.5 GiB RAM) ni Electron | **Media** | `README.md, ARCHITECTURE.md, package.json, src/main/{automation,llm,ipc}.ts, src/preload/preload.cts, src/shared/contracts.ts` · `OpenComputer-main.zip` · https://github.com/andykr1k/OpenComputer |
| **Orbit Desktop** (MIT, 76 archivos) | Workspace local-first con tools, browser panel, perfiles/skills y aprobaciones | Workspace 2.0, catálogo de Skills/agentes y `ToolCapabilityRegistry` unificado | UX de workspace, perfiles/skills, catálogo de tools y confirmación de escritura | Adoptar patrones UX sin duplicar UI Electron; mantener browser worker separado | **Media** | `README.md, package.json, electron/{agent,browser,execution,tools,preload}.ts, scripts/computer.py, src/BrowserPanel.tsx` · `orbit-desktop-main.zip` · https://github.com/aaka3h/orbit-desktop |
| **Skyvern** (**AGPL-3.0**, 5,791 archivos) | Automatización web natural-language, formularios y extracción estructurada | `BrowserAutomationEngine` propio (HTTP/DOM + Firefox WebDriver/BiDi + Chromium CDP) | Concepto de fallback selector→IA y extracción estructurada | **EXCLUIDO del núcleo por licencia copyleft AGPL-3.0**; solo viable como servicio externo independiente tras revisión legal | **Baja (bloqueo legal)** | `LICENSE, pyproject.toml, docker-compose.yml, skyvern/, skyvern-frontend/, skyvern-ts/` · `skyvern-main.zip` · https://github.com/Skyvern-AI/skyvern |
| **OpenAdapt** (MIT raíz; revisar subpaquetes/third_party, 15,131 archivos) | Captura, compilación/replay determinista de workflows, privacidad y verificación | `WorkflowEngine 2.0` (versionado, variables `{{var}}`, redacción de secretos al grabar, idempotencia, checkpoints) + `ExecutionReceipt` SHA-256 | Arquitectura `record→compile→replay`, pre/post-condiciones, receipts y privacy scrubbing | Prioridad alta para contratos `verify`/`privacy`/`flow` deterministas; no portar el monorepo completo | **Alta** | `README.md, pyproject.toml, packages/capture/, packages/agent/, packages/flow/, packages/kernel/, packages/privacy/, packages/verify/` · `OpenAdapt-main.zip` · https://github.com/OpenAdaptAI/OpenAdapt |
| **Browser Use** (MIT, 149 archivos) | Agente web con REPL + Chrome DevTools Protocol (CDP) + MCP | Adaptador `cdp_remote` (Chromium) y `firefox_webdriver` (W3C WebDriver/BiDi) separados | Worker opcional Chromium/CDP vía `browser-harness` y MCP | Usar opcionalmente solo para Chromium/CDP; conservar adaptador Firefox WebDriver separado (Firefox no acreditado en Browser Use) | **Media** | `README.md, pyproject.toml, browser_use/, tests/, skills/` · `browser-use-main.zip` · https://github.com/browser-use/browser-use |
| **Nanobrowser** (Apache-2.0, 493 archivos) | Extensión Chrome multiagente con panel lateral y políticas por sitio | Políticas por sitio (`ask` / `auto_read` / `blocked`) en `BrowserAutomationEngine` + endpoints `/api/autonomous/browser/policy` | Patrones de sidepanel, política Ask/Auto/Blocked por dominio, concurrencia y compactación | Inspirarse en políticas y compactación sin incrustar extensión Chrome-only en Chat Global | **Media** | `README.md, package.json, src/, entrypoints/, PRIVACY.md, SECURITY.md` · `nanobrowser-master.zip` · https://github.com/nanobrowser/nanobrowser |
| **OpenHands** (MIT; revisar dependencias, 3,170 archivos) | Agent Canvas UI (`@openhands/agent-canvas 1.57.0`): workspace, terminal, MCP, skills, automations | Chat Global unificado, SSE reconectable, terminal/workspace y `AutonomousControlTab` | Patrones UI de workspace, event stream, terminal, MCP, skills y automatizaciones | Reutilizar patrones UI/event-stream sobre el backend nativo de MINATO; no asumir runtime/sandbox Docker incluido | **Media** | `README.md, package.json, src/routes/, src/services/, src/stores/, src/utils/mcp-*, examples/acp-docker/` · `OpenHands-main.zip` · https://github.com/OpenHands/OpenHands |

---

## C. Chat Global como Centro Universal de Ejecución

- **Coordinación real** sobre los **32 agentes especializados**, las **14 Skills activas**, y los motores `computer_use`, `browser`, `workflow`, `mcp` y `workspace`.
- **Nuevo endpoint directo**: `POST /api/autonomous/execute` (además de `POST /api/global-chat/autonomous-execute`).
- **Trazabilidad completa** en `UniversalExecutionResult`: ahora incluye `receiptHash`, `receipt` (`ExecutionReceipt`), `auditEventCount` y `universalToolsCount`.
- **Catálogo unificado**: `ToolCapabilityRegistry.listUniversalTools()` y `GET /api/autonomous/tools/universal` exponen herramientas nativas, builtin, dinámicas y MCP bajo un contrato común (`UniversalToolDescriptor`).

---

## D. Evolución de los motores

1. **Computer Use Engine 2.0 (`server/autonomous/computerUseEngine.ts`)**:
   - Sondeo de `computer-use-linux`, `xdg-desktop-portal`, `wlr-randr` y permisos de lectura/escritura en `/dev/uinput`.
   - Nuevo campo `report.routes: DesktopRouteDiagnostics` (`inputRoute`, `captureRoute`, `uinputPresent`, `uinputWritable`, `computerUseLinuxAvailable`, `xdgPortalAvailable`, `failClosedReason`). Fallo cerrado honesto si no existe ruta válida.
2. **Browser Automation Engine 2.0 (`server/autonomous/browserAutomationEngine.ts`)**:
   - Preservados los 3 modos: HTTP/DOM seguro (SSRF-safe), Chromium CDP y Firefox W3C WebDriver/BiDi.
   - Nuevas políticas por sitio (`ask` / `auto_read` / `blocked`) inspiradas en Nanobrowser (`GET/POST/DELETE /api/autonomous/browser/policy`).
   - Envoltorio explícito `wrapUntrustedContent(...).content` en contenido externo con sospecha de inyección de instrucciones.
3. **Workflow Engine 2.0 (`server/autonomous/workflowEngine.ts`)**:
   - Versionado automático (`version`) en `upsertWorkflow`.
   - Interpolación segura de variables `{{var}}` durante la ejecución.
   - Redacción automática de credenciales y secretos al guardar o grabar pasos (`recordStep`).
   - Bloqueo de reintentos automáticos cuando `step.idempotent === false`, con soporte de `compensationHint`.
4. **Task Memory & Error Recovery (`server/autonomous/taskMemory.ts`, `server/autonomous/errorRecovery.ts`)**:
   - TTL de expiración (`expiresAt`, `pruneExpired()`), ámbito `projectId`, filtro `verifiedOnly` e invariante `isAuthority: false` (la memoria nunca otorga permisos).
   - Detección de bucles repetitivos (≥3 repeticiones en ventana de 10 min) deteniendo reintentos automáticos y respetando `compensationHint` personalizado.
5. **Execution Verifier (`server/autonomous/executionVerifier.ts`)**:
   - Recibos canónicos SHA-256 (`ExecutionReceipt`, `GET /api/autonomous/tasks/:taskId/receipt`).
   - Registro persistente `AuditEventRecord` con redacción de secretos (`GET /api/autonomous/audit-events`).

---

## E. Seguridad y control de permisos

- **Aprobaciones de un solo uso**: protección anti-replay en `AutonomousPermissionManager.consumeApprovedRequest()`.
- **Confinamiento de rutas**: `assertPathWithinRoot()` resuelve enlaces simbólicos con `fs.realpathSync` para impedir escapes fuera del sandbox.
- **Protección frente a contenido no confiable**: detección ampliada ES/EN de prompt injection y delimitación `[UNTRUSTED_DATA ...]` mediante `wrapUntrustedContent()`.
- **Validación de comandos**: lista blanca de subcomandos `git` de solo lectura y bloqueo de flags de configuración/ejecución (`-c`, `--config-env`, `--exec-path`, `--upload-pack`, `--receive-pack`).
- **Aislamiento multiusuario**: todos los endpoints nuevos validan `resolveOwnerUid(req)` y aíslan tareas, recibos, auditoría, flujos y memoria por usuario.

---

## F. Matriz de pruebas y verificación

| Comprobación | Estado | Evidencia / Detalle |
| --- | --- | --- |
| `npm test` (Vitest — 41 archivos) | **PASS** | `41 passed (41)`, `313 passed (313)` (incluyendo `tests/minato440Evolution.test.ts` con 10 pruebas nuevas y `tests/versionConsistency.test.ts` en `4.4.0`) |
| `compile_applet` (`vite build`) | **PASS** | `Build succeeded - the applet is compiled` |
| `lint_applet` (`tsc --noEmit`) | **PASS** | `Linting completed successfully` (0 errores TypeScript) |
| Escaneo de seguridad en archivos modificados | **PASS** | Sin secretos incrustados, sin `eval`/`innerHTML`/`dangerouslySetInnerHTML`, sin TLS inseguro |
| Pruebas físicas KDE Plasma 6 Wayland / `/dev/uinput` / AT-SPI / `spectacle` / `ydotool` | **BLOCKED** | Entorno contenedor headless sin servidor Wayland ni sesión gráfica física |
| Pruebas interactivas GUI en Firefox / Chromium real | **NOT_TESTED** | Requiere sesión de escritorio real con `geckodriver` / Chromium CDP local |
| Integración runtime con binario Rust `computer-use-linux` | **NOT_TESTED** | Binario externo no presente en este contenedor (solo sondeo y fail-closed verificados) |

---

## G. Rendimiento y hardware objetivo

- Diseñado para operar con **baja huella de memoria** en Intel Core i3-1215U / 7.5 GiB RAM:
  - Sin Electron duplicado ni modelos VLM/vLLM locales de 16 GB.
  - Perfil `LIGHT` por defecto para limitar concurrencia y pestañas.
  - Buffers acotados y configurables (`MAX_REPLAY_EVENTS`, `maxEntries` en memoria, `auditEvents` 400, `activity` 300).
  - Cero procesos externos residentes añadidos.

---

## H. Entrega

- **Versión sincronizada**: `4.4.0` en `shared/version.ts`, `package.json`, `metadata.json`, `index.html`, `README.md`, `CHANGELOG.md` y pruebas.
- **Paquete ZIP verificable**: `MINATO-BETA-4.4.0-UNIVERSAL-AUTONOMOUS.zip` (excluye `node_modules`, `.git`, `dist` y `*.zip` antiguos), verificado mediante comprobación CRC y hash SHA-256.
