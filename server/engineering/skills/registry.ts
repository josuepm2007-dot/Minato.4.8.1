import crypto from 'node:crypto';
import type { AgentRole, AgentToolId } from '../../types.ts';
import type { VersionedPersistenceManager } from '../persistence.ts';
import type {
  EngineeringSkill,
  SkillCategory,
  SkillStatus,
  SkillTestResult,
} from '../types.ts';

const STORE_NAME = 'skills';

export const ALL_SKILL_CATEGORIES: SkillCategory[] = [
  'languages',
  'frameworks',
  'backend',
  'frontend',
  'apis',
  'databases',
  'migrations',
  'architecture',
  'testing',
  'tdd',
  'security',
  'appsec',
  'debugging',
  'refactoring',
  'performance',
  'documentation',
  'devops',
  'containers',
  'git_workflows',
  'code_review',
  'model_routing',
  'context_management',
  'continuous_learning',
  'evaluation',
  'observability',
  'reliability',
  'accessibility',
  'data_engineering',
  'integrations',
  'release',
];

function seedEngineeringSkills(): EngineeringSkill[] {
  const now = new Date().toISOString();
  const base: Array<
    Omit<EngineeringSkill, 'usageCount' | 'successRate' | 'createdAt' | 'updatedAt' | 'status'>
  > = [
    {
      id: 'skill-ts-strict-engineering',
      name: 'TypeScript Strict & Modular Contracts',
      category: 'languages',
      version: '1.0.0',
      description: 'Tipos estrictos sin any injustificado, contratos explícitos y compilación limpia con tsc.',
      instructions:
        'Usa interfaces explícitas, uniones discriminadas, manejo exhaustivo de errores (unknown en catch) y evita @ts-ignore o as any.',
      triggers: ['typescript', 'tsconfig', 'type', 'interface', 'compilacion', 'tsc'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'code_diagnostics', 'diff_propose'],
      languages: ['TypeScript', 'JavaScript'],
      restrictions: ['No usar any para suprimir errores reales de contrato'],
      examples: ['catch (err: unknown) { const msg = err instanceof Error ? err.message : String(err); }'],
    },
    {
      id: 'skill-react-tailwind-ui',
      name: 'React + Tailwind Clean Architecture',
      category: 'frontend',
      version: '1.0.0',
      description: 'Componentes modulares en React 19 con Tailwind v4 y estados reales de carga/vacío/error.',
      instructions:
        'Mantén la jerarquía visual, separa lógica en helpers/hooks, maneja estados vacíos honestos sin datos simulados y usa apiFetch para peticiones autenticadas.',
      triggers: ['react', 'tailwind', 'componente', 'ui', 'modal', 'frontend', 'tab'],
      dependencies: ['skill-ts-strict-engineering'],
      recommendedTools: ['workspace_read', 'diff_propose'],
      languages: ['TypeScript', 'HTML', 'CSS'],
      restrictions: ['Prohibido fabricar métricas falsas o placeholders en producción'],
      examples: ['Mostrar "No ejecutado" o "0" cuando no existan ejecuciones registradas.'],
    },
    {
      id: 'skill-express-api-hardening',
      name: 'Express API Validation & Auth Guardrails',
      category: 'backend',
      version: '1.0.0',
      description: 'Validación Zod en endpoints, autorización por sesión/CSRF y respuestas seguras sin secretos.',
      instructions:
        'Valida todo payload con parseWithSchema, exige requireApiSession y verifyApprovalToken en mutaciones sensibles, y aplica redactSecrets antes de responder errores.',
      triggers: ['express', 'api', 'route', 'endpoint', 'middleware', 'zod', 'backend'],
      dependencies: ['skill-ts-strict-engineering'],
      recommendedTools: ['workspace_read', 'diff_propose', 'code_diagnostics'],
      languages: ['TypeScript'],
      restrictions: ['Nunca devolver stack traces crudos o API keys en errores HTTP'],
      examples: ['const payload = parseWithSchema(schema, req.body || {});'],
    },
    {
      id: 'skill-sql-safe-migrations',
      name: 'Database Schema & Reversible Migrations',
      category: 'migrations',
      version: '1.0.0',
      description: 'Diseño relacional seguro con backups previos, verificación de checksum y plan de rollback.',
      instructions:
        'Antes de aplicar migraciones crea respaldo automático, valida integridad estructural y prohíbe DROP/TRUNCATE sin aprobación explícita.',
      triggers: ['sql', 'schema', 'migration', 'postgres', 'sqlite', 'database', 'drizzle'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'code_diagnostics'],
      languages: ['SQL', 'TypeScript'],
      restrictions: ['Requiere aprobación explícita vinculada al archivo/migración'],
      examples: ['Backup automático previo + migración idempotente + verificación posterior.'],
    },
    {
      id: 'skill-tdd-red-green-refactor',
      name: 'TDD Red-Green-Refactor Discipline',
      category: 'tdd',
      version: '1.0.0',
      description: 'Define caso de prueba reproducible primero, implementa cambio mínimo y refactoriza verificando.',
      instructions:
        '1) Redacta prueba que reproduzca el fallo o requisito; 2) Verifica que falla por el motivo esperado; 3) Implementa lo mínimo para pasar; 4) Refactoriza manteniendo verde.',
      triggers: ['tdd', 'test', 'vitest', 'prueba', 'regresion', 'unit', 'spec'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'diff_propose', 'code_diagnostics'],
      languages: ['TypeScript', 'Python', 'JavaScript'],
      restrictions: ['Nunca marcar pruebas como aprobadas sin haberlas ejecutado realmente'],
      examples: ['tests/*.test.ts con tempdir aislado en os.tmpdir()'],
    },
    {
      id: 'skill-appsec-owasp-audit',
      name: 'AppSec & OWASP Verification',
      category: 'appsec',
      version: '1.0.0',
      description: 'Detección de XSS, SSRF, path traversal, shell injection y secretos expuestos.',
      instructions:
        'Usa execFile con lista blanca de argumentos (nunca shell interpolation), confina rutas con workspace.safePath y revisa reglas CORS/CSP.',
      triggers: ['seguridad', 'security', 'xss', 'ssrf', 'traversal', 'secret', 'owasp', 'audit'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'code_diagnostics'],
      languages: ['TypeScript', 'JavaScript', 'Python', 'SQL'],
      restrictions: ['No modificar configuraciones de seguridad automáticamente sin aprobación'],
      examples: ['execFile("git", ["status"], { cwd }) en lugar de exec("git ...")'],
    },
    {
      id: 'skill-build-fix-surgical',
      name: 'Surgical Build & Typecheck Recovery',
      category: 'debugging',
      version: '1.0.0',
      description: 'Corrección mínima de errores tsc, imports rotos y fallos de bundler Vite.',
      instructions:
        'Lee el error exacto del compilador, inspecciona definiciones reales antes de editar y valida re-ejecutando typecheck/build.',
      triggers: ['build', 'error', 'compile', 'vite', 'broken', 'import', 'fix'],
      dependencies: ['skill-ts-strict-engineering'],
      recommendedTools: ['workspace_read', 'code_diagnostics', 'diff_propose'],
      languages: ['TypeScript', 'JavaScript'],
      restrictions: ['Prohibido ocultar errores desactivando checks o eliminando tests'],
      examples: ['Corregir firma incompatible alineando la interfaz compartida.'],
    },
    {
      id: 'skill-code-review-evidence',
      name: 'Evidence-Backed Code Review',
      category: 'code_review',
      version: '1.0.0',
      description: 'Revisión crítica estructurada por severidad, evidencia de archivo/línea y casos límite.',
      instructions:
        'Cita archivo y línea exacta, distingue riesgo real vs estilo, señala pruebas faltantes y valida separación de permisos.',
      triggers: ['review', 'revision', 'pr', 'diff', 'calidad', 'refactor'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'code_diagnostics'],
      languages: ['TypeScript', 'Python', 'JavaScript'],
      restrictions: ['El revisor no auto-aprueba sus propios cambios'],
      examples: ['[HIGH] server/routes/x.ts:42 — Falta validar aprobación antes de escribir.'],
    },
    {
      id: 'skill-architecture-modular',
      name: 'Modular System Architecture & Boundaries',
      category: 'architecture',
      version: '1.0.0',
      description: 'Separación clara entre transporte HTTP, lógica de dominio, persistencia y UI.',
      instructions:
        'Evita duplicar orquestadores o tiendas existentes; extiende módulos con interfaces limpias y flujos unidireccionales.',
      triggers: ['arquitectura', 'architecture', 'diseño', 'modular', 'plan', 'contrato'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'doc_search'],
      languages: ['TypeScript', 'Python'],
      restrictions: ['No crear abstracciones especulativas sin uso real'],
      examples: ['Rutas en server/routes/* delegan lógica a server/engineering/*'],
    },
    {
      id: 'skill-context-budget-compaction',
      name: 'Selective Context & Evidence Compaction',
      category: 'context_management',
      version: '1.0.0',
      description: 'Carga selectiva por grafo de dependencias preservando errores, archivos y evidencia.',
      instructions:
        'Prioriza archivos directamente referenciados y vecinos de importación; compacta prosa larga sin perder rutas de archivo ni trazas.',
      triggers: ['contexto', 'context', 'tokens', 'compactar', 'grafo', 'dependencias'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'memory_rw'],
      languages: ['TypeScript'],
      restrictions: ['Nunca descartar evidencia verificada ni resultados de prueba en compactación'],
      examples: ['Incluir top-K archivos por relevancia + edges del codeGraph.'],
    },
    {
      id: 'skill-continuous-learning-gate',
      name: 'Continuous Learning Candidate Verification',
      category: 'continuous_learning',
      version: '1.0.0',
      description: 'Extrae patrones verificables como Candidate, deduplica y promueve solo tras evaluación.',
      instructions:
        'Registra trigger, contexto, acción recomendada y evidencia real. Nunca promuevas aprendizajes sin evaluación y aprobación.',
      triggers: ['learning', 'aprendizaje', 'patron', 'leccion', 'memoria'],
      dependencies: [],
      recommendedTools: ['memory_rw', 'doc_search'],
      languages: ['TypeScript'],
      restrictions: ['Prohibida promoción automática sin estado Approved'],
      examples: ['Candidate -> Evaluating -> Approved -> Promoted Memory'],
    },
    {
      id: 'skill-git-worktree-isolation',
      name: 'Git Worktree Safe Isolation',
      category: 'git_workflows',
      version: '1.0.0',
      description: 'Aislamiento por worktree real cuando existe repositorio Git; reporte honesto si no existe .git.',
      instructions:
        'Comprueba git rev-parse primero. Solo crea worktrees reales si existe repo Git válido; nunca ejecutes git reset --hard destructivo.',
      triggers: ['git', 'worktree', 'branch', 'rama', 'merge', 'aislamiento'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'code_diagnostics'],
      languages: ['Bash', 'TypeScript'],
      restrictions: ['Prohibido simular worktrees cuando el directorio no es un repositorio Git'],
      examples: ['git worktree add .minato-worktrees/task-1 -b minato/task-1'],
    },
    {
      id: 'skill-threejs-webgl-3d',
      name: 'Three.js WebGL Procedural 3D & Interaction',
      category: 'frontend',
      version: '1.0.0',
      description: 'Escenas 3D interactivas con Three.js puro en React useRef, texturas Canvas2D/GLSL, OrbitControls y limpieza GPU.',
      instructions:
        'Monta WebGLRenderer dentro de useRef con ResizeObserver, SRGBColorSpace + ACESFilmicToneMapping, OrbitControls desde three/addons/controls/OrbitControls.js, texturas procedurales cuando no hay bitmaps externos, cancelAnimationFrame + dispose() al desmontar y listener webglcontextlost.',
      triggers: ['three', 'threejs', 'webgl', '3d', 'solar', 'planeta', 'shader', 'orbita', 'canvas'],
      dependencies: ['skill-react-tailwind-ui'],
      recommendedTools: ['workspace_read', 'diff_propose', 'code_diagnostics'],
      languages: ['TypeScript', 'GLSL'],
      restrictions: ['Nunca simular escenas 3D con maquetas estáticas ni olvidar dispose() y cancelAnimationFrame'],
      examples: ['import { OrbitControls } from "three/addons/controls/OrbitControls.js";'],
    },
    {
      id: 'skill-incremental-anti-truncation',
      name: 'Incremental Large-Project Anti-Truncation',
      category: 'architecture',
      version: '1.0.0',
      description: 'Construcción modular incremental para proyectos extensos sin truncamientos, stubs ni archivos incompletos.',
      instructions:
        'Divide proyectos grandes en módulos independientes con contratos explícitos; entrega cada archivo completo sin "..." ni placeholders y verifica cierres de llaves/tags y exportaciones cruzadas.',
      triggers: ['grande', 'extenso', 'modulo', 'arquitectura', 'completo', 'truncamiento', 'simulador'],
      dependencies: ['skill-architecture-modular'],
      recommendedTools: ['workspace_read', 'diff_propose', 'code_diagnostics'],
      languages: ['TypeScript', 'HTML', 'CSS'],
      restrictions: ['Prohibido emitir "// ... resto del código" o truncar bloques minato-actions'],
      examples: ['Dividir en DataEngine, SceneRenderer, CameraController, Explorer, Comparison, Timeline y HUD.'],
    },
    // --- 11 NEW VERIFIABLE SKILLS (MINATO 25-SKILL EXPANSION) ---
    {
      id: 'skill-observability-tracing',
      name: 'Observability, Tracing & Error Grouping',
      category: 'observability',
      version: '1.0.0',
      description: 'Trazabilidad con correlation IDs, logs estructurados sin secretos y agrupación de errores persistentes.',
      instructions:
        'Asigna correlationId/runId consistente entre módulos, separa mensaje humano y detalle técnico, aplica redactSecrets antes de persistir y agrupa incidencias por huella estable.',
      purpose: 'Permitir reconstruir el recorrido extremo a extremo de cualquier instrucción de Chat Global.',
      activationCondition: 'Se activa en auditorías de observabilidad, trazas, logs, telemetría o agrupación de errores.',
      expectedInputs: ['Eventos de ejecución', 'Errores originales', 'Identificadores de proyecto/run'],
      expectedOutputs: ['Eventos correlacionados', 'Resumen de incidencias agrupadas', 'Evidencia trazable'],
      procedure: [
        'Validar presencia de runId/correlationId, origen y severidad.',
        'Sanitizar detalles técnicos con redactSecrets.',
        'Agrupar errores recurrentes preservando registros individuales.',
      ],
      validationCriteria: ['Ningún secreto en registros', 'Timestamps ISO válidos', 'Correlación verificable'],
      errorHandling: 'Si un emisor falla, conservar error en memoria acotada y marcar origen como degraded.',
      triggers: ['observabilidad', 'observability', 'tracing', 'traza', 'telemetria', 'correlation', 'logs', 'diagnostico'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'code_diagnostics'],
      languages: ['TypeScript', 'JavaScript'],
      restrictions: ['Nunca registrar API keys, tokens, cookies ni passphrases'],
      examples: ['correlationId: run-8a3f1c -> global_chat -> task -> agent -> live_studio'],
    },
    {
      id: 'skill-resilience-recovery',
      name: 'Resilience, Retries & Rollback Safety',
      category: 'reliability',
      version: '1.0.0',
      description: 'Circuit breakers, reintentos adaptativos, fallback de proveedores y puntos de recuperación seguros.',
      instructions:
        'Clasifica el fallo (transitorio vs permanente) antes de reintentar, evita reintentos inútiles ante 401/403/400, crea checkpoint previo a reparaciones y preserva el contexto en fallbacks.',
      purpose: 'Mantener continuidad operativa ante fallos de proveedores, red o compilación.',
      activationCondition: 'Se activa ante fallos, reintentos, timeouts, circuit breakers, fallback o recuperación.',
      expectedInputs: ['Tipo de error', 'Proveedor actual y alternativos', 'Estado/checkpoint previo'],
      expectedOutputs: ['Plan de recuperación verificado', 'Registro de fallback', 'Resultado comparado'],
      procedure: [
        'Clasificar causa del error sin mutar estado.',
        'Evitar reintentos sobre errores permanentes de autenticación o esquema.',
        'Ejecutar fallback compatible conservando el contexto y verificar salida.',
      ],
      validationCriteria: ['Proveedor fallido y alternativo registrados', 'Sin loops infinitos de reintento'],
      errorHandling: 'Si todas las alternativas fallan, conservar evidencia original y escalar a intervención humana.',
      triggers: ['resiliencia', 'resilience', 'recovery', 'recuperacion', 'rollback', 'retry', 'reintento', 'circuit', 'fallback', 'timeout'],
      dependencies: ['skill-observability-tracing'],
      recommendedTools: ['workspace_read', 'code_diagnostics'],
      languages: ['TypeScript', 'JavaScript'],
      restrictions: ['Nunca sobrescribir silenciosamente cambios del usuario ni declarar éxito sin verificar'],
      examples: ['Checkpoint -> reparación mínima -> verificación -> commit o rollback'],
    },
    {
      id: 'skill-wcag-accessibility',
      name: 'WCAG 2.2 AA Accessibility & Responsive UX',
      category: 'accessibility',
      version: '1.0.0',
      description: 'Contraste legible, semántica ARIA, navegación por teclado y adaptación escritorio/tablet/móvil.',
      instructions:
        'Exige etiquetas aria-label/htmlFor en controles, foco visible, contraste mínimo 4.5:1 en texto normal, soporte de Escape en modales y breakpoints responsivos sin overflow horizontal.',
      purpose: 'Garantizar accesibilidad real y legibilidad en todos los módulos Dark Neon Glass.',
      activationCondition: 'Se activa al diseñar o auditar UI, accesibilidad, contraste, teclado o responsividad.',
      expectedInputs: ['Componentes TSX/HTML', 'Clases Tailwind', 'Flujos de interacción'],
      expectedOutputs: ['Hallazgos WCAG con línea exacta', 'Mejoras de contraste/ARIA verificadas'],
      procedure: [
        'Auditar controles interactivos (botones, inputs, selects, tabs) por etiquetas accesibles.',
        'Verificar contraste, foco de teclado y orden de tabulación.',
        'Comprobar adaptación responsive en 375px, 768px y 1280px+.',
      ],
      validationCriteria: ['Cero botones solo-icono sin aria-label', 'Sin pérdida de legibilidad sobre glass dark'],
      errorHandling: 'Si falta validación de navegador real, reportar límites de análisis estático honestamente.',
      triggers: ['accesibilidad', 'accessibility', 'wcag', 'aria', 'contraste', 'teclado', 'responsive', 'movil', 'ux'],
      dependencies: ['skill-react-tailwind-ui'],
      recommendedTools: ['workspace_read', 'diff_propose', 'code_diagnostics'],
      languages: ['TypeScript', 'HTML', 'CSS'],
      restrictions: ['No sacrificar legibilidad ni contraste por efectos neón decorativos'],
      examples: ['<button aria-label="Descargar informe Markdown" ...>'],
    },
    {
      id: 'skill-data-pipeline-integrity',
      name: 'Data Validation, Exports & Secret Redaction',
      category: 'data_engineering',
      version: '1.0.0',
      description: 'Transformaciones idempotentes, exportación segura MD/JSON/CSV sin truncamiento ni fuga de secretos.',
      instructions:
        'Valida esquemas antes de exportar o transformar, escapa caracteres sensibles, redacta cualquier secreto con redactSecrets/sanitizeForExport y documenta el rango temporal y filtros aplicados.',
      purpose: 'Asegurar integridad y seguridad de exportaciones e informes técnicos.',
      activationCondition: 'Se activa en pipelines de datos, ETL, exportación MD/JSON/CSV o informes estructurados.',
      expectedInputs: ['Colección de eventos o documentos', 'Filtros activos', 'Formato destino'],
      expectedOutputs: ['Archivo MD/JSON válido y completo', 'Metadatos de conteo y rango temporal'],
      procedure: [
        'Aplicar filtros declarados sin truncar silenciosamente.',
        'Ejecutar sanitización estricta de claves y tokens.',
        'Validar parseo JSON o estructura Markdown antes de entregar.',
      ],
      validationCriteria: ['JSON parseable', 'Cero secretos exportados', 'Conteo coincide con eventos filtrados'],
      errorHandling: 'Si el payload excede límites, dividir por lotes en lugar de truncar sin aviso.',
      triggers: ['exportar', 'export', 'json', 'markdown', 'csv', 'etl', 'pipeline', 'datos', 'redaccion', 'informe'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'code_diagnostics', 'diff_propose'],
      languages: ['TypeScript', 'SQL', 'JSON'],
      restrictions: ['Prohibido exportar API keys, contraseñas, tokens de sesión o passphrases'],
      examples: ['sanitizeForExport(payload) antes de generar Blob JSON descargable'],
    },
    {
      id: 'skill-api-integration-oauth',
      name: 'External APIs, OAuth & SSRF Protection',
      category: 'integrations',
      version: '1.0.0',
      description: 'Integraciones seguras con APIs externas, flujos OAuth 2.0/OIDC, webhooks y guardia SSRF.',
      instructions:
        'Valida URLs externas con guardas anti-SSRF, protege callbacks OAuth con state CSRF, nunca hardcodees tokens y sincroniza estado de proveedores sin exponer secretos.',
      purpose: 'Conectar servicios externos y sincronizar credenciales de forma segura.',
      activationCondition: 'Se activa en integraciones externas, OAuth, webhooks, SDKs o sincronización de proveedores.',
      expectedInputs: ['Especificación de API/webhook', 'Esquema de autenticación', 'Políticas de red'],
      expectedOutputs: ['Cliente tipado seguro', 'Validación SSRF/CSRF', 'Diagnóstico de sincronización'],
      procedure: [
        'Revisar validación de destino HTTP y timeouts explícitos.',
        'Verificar flujo de tokens sin fuga al cliente o logs.',
        'Comprobar manejo de errores 401/403/429/5xx.',
      ],
      validationCriteria: ['Sin credenciales hardcodeadas', 'Timeouts definidos', 'SSRF bloqueado'],
      errorHandling: 'Degradar limpiamente mostrando estado real de indisponibilidad sin simular respuestas.',
      triggers: ['oauth', 'webhook', 'integracion', 'integration', 'sync', 'sincronizacion', 'proveedor', 'sdk', 'oidc'],
      dependencies: ['skill-express-api-hardening'],
      recommendedTools: ['workspace_read', 'code_diagnostics', 'diff_propose'],
      languages: ['TypeScript', 'JavaScript'],
      restrictions: ['No solicitar API keys ya almacenadas ni exponer tokens en respuestas'],
      examples: ['validateOutboundUrl(targetUrl) antes de fetch()'],
    },
    {
      id: 'skill-e2e-browser-automation',
      name: 'E2E User Journeys & Browser Verification',
      category: 'testing',
      version: '1.0.0',
      description: 'Diseño de pruebas E2E de flujos críticos de usuario y detección honesta de binarios Playwright.',
      instructions:
        'Modela recorridos completos (inicio, navegación, error, persistencia, exportación), comprueba disponibilidad real de Chromium/Playwright antes de ejecutar y reporta BLOCKED si faltan binarios.',
      purpose: 'Validar flujos críticos desde la perspectiva real del usuario sin fingir ejecuciones.',
      activationCondition: 'Se activa al solicitar pruebas E2E, Playwright, navegador o verificación de flujos UI.',
      expectedInputs: ['Flujos críticos', 'URLs o componentes', 'Entorno disponible'],
      expectedOutputs: ['Especificación E2E reproducible', 'Resultado real o estado BLOCKED documentado'],
      procedure: [
        'Comprobar disponibilidad de binarios de navegador en el entorno.',
        'Definir aserciones sobre estado real, accesibilidad y errores de consola.',
        'Ejecutar pruebas o documentar exactamente el requisito faltante.',
      ],
      validationCriteria: ['Sin resultados simulados', 'Cobertura de casos positivos y negativos'],
      errorHandling: 'Si Playwright/Chromium no están instalados, marcar BLOCKED con comando de instalación.',
      triggers: ['e2e', 'playwright', 'navegador', 'browser', 'selenium', 'chromium', 'smoke'],
      dependencies: ['skill-tdd-red-green-refactor'],
      recommendedTools: ['workspace_read', 'code_diagnostics', 'diff_propose'],
      languages: ['TypeScript', 'JavaScript'],
      restrictions: ['Prohibido declarar pruebas de navegador aprobadas sin ejecución real en navegador'],
      examples: ['page.getByRole("button", { name: "Descargar Markdown" }).click()'],
    },
    {
      id: 'skill-performance-profiling',
      name: 'Runtime Performance, Caching & Concurrency',
      category: 'performance',
      version: '1.0.0',
      description: 'Auditoría de concurrencia adaptativa, streaming SSE, renders excesivos, cachés y tamaño de bundle.',
      instructions:
        'Mide antes de optimizar, elimina lecturas redundantes usando caché validado por mtime/hash, controla concurrencia según recursos y evita re-renders innecesarios en tablas o streams.',
      purpose: 'Acelerar tiempos de respuesta y fluidez de UI sin degradar exactitud.',
      activationCondition: 'Se activa en tareas de rendimiento, latencia, concurrencia, memoria, caché o bundle.',
      expectedInputs: ['Rutas críticas o componentes', 'Perfiles de ejecución', 'Límites de concurrencia'],
      expectedOutputs: ['Optimizaciones medibles', 'Comparativa antes/después con datos reales'],
      procedure: [
        'Identificar llamadas secuenciales independientes o I/O repetido.',
        'Aplicar paralelismo acotado o caché seguro.',
        'Medir impacto real sin fabricar cifras.',
      ],
      validationCriteria: ['Cero regresiones funcionales', 'Métricas reportadas provienen de ejecución real'],
      errorHandling: 'Revertir cualquier optimización que reduzca consistencia o legibilidad sin ganancia clara.',
      triggers: ['rendimiento', 'performance', 'latencia', 'concurrencia', 'cache', 'memoria', 'bundle', 'sse', 'optimizar'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'code_diagnostics', 'diff_propose'],
      languages: ['TypeScript', 'JavaScript'],
      restrictions: ['Prohibido inventar benchmarks o métricas no medidas'],
      examples: ['Caché validado por mtimeMs y size para evitar parsear JSON sin cambios'],
    },
    {
      id: 'skill-release-readiness',
      name: 'Release Gates, Lockfile & Deployment Readiness',
      category: 'release',
      version: '1.0.0',
      description: 'Verificación de build, tsc, ESLint, lockfile reproducible, exclusiones de despliegue y checklist de versión.',
      instructions:
        'Confirma integridad de bun.lock/package.json, verifica compilación y linter limpios, revisa archivos sensibles fuera de despliegue y conserva intactos ZIP históricos y .env.example.',
      purpose: 'Asegurar despliegues reproducibles y sin fugas de configuración.',
      activationCondition: 'Se activa en preparación de releases, CI/CD, despliegue Cloud Run, Docker o versionado.',
      expectedInputs: ['Configuración de build/despliegue', 'Estado de tests/lint', 'Manifiestos de versión'],
      expectedOutputs: ['Checklist de preparación', 'Advertencias externas documentadas'],
      procedure: [
        'Verificar build, TypeScript y ESLint.',
        'Comprobar consistencia de lockfile y ausencia de secretos.',
        'Documentar pendientes externos (Secret Manager, proxies, emuladores).',
      ],
      validationCriteria: ['Build verde', 'Versiones consistentes', 'Cero secretos en artefacto'],
      errorHandling: 'Bloquear recomendación de producción si existen hallazgos críticos abiertos.',
      triggers: ['release', 'deploy', 'despliegue', 'cloudrun', 'docker', 'lockfile', 'version', 'ci', 'devops', 'produccion'],
      dependencies: ['skill-build-fix-surgical'],
      recommendedTools: ['workspace_read', 'code_diagnostics'],
      languages: ['TypeScript', 'YAML', 'Bash'],
      restrictions: ['No cambiar versiones ni borrar archivos históricos sin autorización explícita'],
      examples: ['bun install --frozen-lockfile --dry-run && npm run build'],
    },
    {
      id: 'skill-document-versioning',
      name: 'Structured Document Authoring & Versioning',
      category: 'documentation',
      version: '1.0.0',
      description: 'Creación, edición, versionado inmutable, comparación de diferencias e indexación RAG de documentos.',
      instructions:
        'Genera documentos estructurados (MD/TXT/JSON), conserva cada versión anterior con autor (usuario o agente), permite comparar cambios y restaurar versiones sin sobrescritura silenciosa.',
      purpose: 'Convertir Documentos en la base de conocimiento viva generada por usuarios y agentes.',
      activationCondition: 'Se activa al redactar informes, manuales, arquitectura, APIs, planes o gestionar versiones.',
      expectedInputs: ['Tema/contenido', 'Formato (MD/TXT/JSON)', 'Autor/proyecto asociado'],
      expectedOutputs: ['Documento persistido y versionado', 'Entrada en Historial', 'Índice RAG opcional'],
      procedure: [
        'Guardar snapshot de la versión previa antes de editar.',
        'Registrar autor, timestamp y motivo del cambio.',
        'Ofrecer descarga fiel y recuperación de cualquier versión.',
      ],
      validationCriteria: ['Historial de versiones intacto', 'Diff preciso', 'Cero sobrescritura silenciosa'],
      errorHandling: 'Rechazar formatos no soportados de forma explícita en vez de simular conversión.',
      triggers: ['documento', 'documentacion', 'manual', 'informe', 'versionado', 'wiki', 'guia', 'spec', 'md', 'txt'],
      dependencies: [],
      recommendedTools: ['workspace_read', 'doc_search', 'memory_rw'],
      languages: ['Markdown', 'Text', 'JSON'],
      restrictions: ['No fingir edición nativa de PDF/DOCX binarios; indicar claramente importación/extracción'],
      examples: ['v1 (agent-architect) -> v2 (agent-documenter) con restauración segura a v1'],
    },
    {
      id: 'skill-task-orchestration-dag',
      name: 'Task Decomposition, DAG & Progress Tracking',
      category: 'architecture',
      version: '1.0.0',
      description: 'Descomposición en tareas y subtareas con dependencias, estados reales y progreso verificable.',
      instructions:
        'Divide instrucciones complejas en tareas con agentes asignados, Skills, dependencias explícitas y criterios de aceptación. Calcula el progreso únicamente desde subtareas completadas reales.',
      purpose: 'Sincronizar Chat Global con el Centro de Tareas en tiempo real.',
      activationCondition: 'Se activa en proyectos complejos, planes multiagente, subtareas o coordinación de trabajos.',
      expectedInputs: ['Instrucción de usuario', 'Catálogo de agentes/Skills', 'Estado de tareas'],
      expectedOutputs: ['Plan DAG ejecutable', 'Tareas persistidas', 'Progreso derivado de hechos'],
      procedure: [
        'Detectar dependencias y ciclos antes de despachar.',
        'Asignar únicamente los agentes necesarios por subtarea.',
        'Actualizar estado real (pendiente, planificada, en ejecución, pausada, completada, fallida, cancelada, intervención).',
      ],
      validationCriteria: ['Sin porcentajes inventados', 'Acciones de pausa/reanudar/cancelar/reintentar persistidas'],
      errorHandling: 'Si una dependencia falla, marcar tareas dependientes como requiriendo intervención.',
      triggers: ['tarea', 'tareas', 'dag', 'planificar', 'subtarea', 'orquestacion', 'coordinar', 'proyecto', 'multiagente'],
      dependencies: ['skill-architecture-modular'],
      recommendedTools: ['workspace_read', 'memory_rw'],
      languages: ['TypeScript'],
      restrictions: ['No marcar progreso 100% si alguna subtarea obligatoria falló o fue omitida'],
      examples: ['completedSubtasks / totalSubtasks * 100'],
    },
    {
      id: 'skill-live-studio-diagnostics',
      name: 'Live Studio Operation Journal & Safe Repair',
      category: 'debugging',
      version: '1.0.0',
      description: 'Registro estructurado de operaciones, errores agrupados y reparación segura con verificación en Live Studio.',
      instructions:
        'Registra cada creación, edición, compilación, preview y error en Live Studio con secuencia, proyecto, archivo, agente y causa probable. Antes de reparar, guarda respaldo y verifica compilación.',
      purpose: 'Ofrecer auditoría completa y recuperación controlada dentro de Live Studio.',
      activationCondition: 'Se activa al operar en Live Studio, depurar preview, agrupar errores o reparar código.',
      expectedInputs: ['Operación/error de Live Studio', 'Contexto de proyecto/archivo', 'Agente responsable'],
      expectedOutputs: ['Registro secuencial persistido', 'Incidencia agrupada', 'Verificación post-reparación'],
      procedure: [
        'Capturar error original con archivo y línea cuando exista.',
        'Agrupar por huella estable conservando cada ocurrencia individual.',
        'Crear punto de recuperación antes de aplicar reparación y re-verificar.',
      ],
      validationCriteria: ['Registros persistidos entre reinicios', 'Reintentos y resultados comparados'],
      errorHandling: 'Si la reparación no resuelve el error, conservar los errores originales e informar al usuario.',
      triggers: ['livestudio', 'live studio', 'preview', 'compilar', 'sintaxis', 'reparar', 'depurar', 'ejecucion'],
      dependencies: ['skill-observability-tracing', 'skill-build-fix-surgical'],
      recommendedTools: ['workspace_read', 'code_diagnostics', 'diff_propose'],
      languages: ['TypeScript', 'JavaScript', 'HTML', 'CSS', 'Python'],
      restrictions: ['No declarar reparado un error sin nueva verificación limpia'],
      examples: ['Agrupar TS2339 recurrentes mostrando primera/última aparición y proyectos afectados'],
    },
  ];

  return base.map((item) => ({
    ...item,
    status: 'active' as SkillStatus,
    usageCount: 0,
    successRate: 1,
    createdAt: now,
    updatedAt: now,
  }));
}

export class SkillRegistry {
  private readonly persistence?: VersionedPersistenceManager;
  private skills: EngineeringSkill[];

  constructor(persistence?: VersionedPersistenceManager) {
    this.persistence = persistence;
    const seeded = seedEngineeringSkills();
    if (this.persistence) {
      const loaded = this.persistence.loadStore<EngineeringSkill[]>(STORE_NAME, seeded, {
        validate: (d): d is EngineeringSkill[] => Array.isArray(d),
      });
      this.skills = loaded.data.length > 0 ? loaded.data : seeded;
      // Ensure any new baseline skills added in code are available if missing
      const existingIds = new Set(this.skills.map((s) => s.id));
      let added = false;
      for (const s of seeded) {
        if (!existingIds.has(s.id)) {
          this.skills.push(s);
          added = true;
        }
      }
      if (added) this.persist();
    } else {
      this.skills = seeded;
    }
  }

  private persist(): void {
    if (!this.persistence) return;
    this.persistence.saveStore(STORE_NAME, this.skills);
  }

  list(filter?: { category?: SkillCategory; status?: SkillStatus }): EngineeringSkill[] {
    return this.skills
      .filter((s) => {
        if (filter?.category && s.category !== filter.category) return false;
        if (filter?.status && s.status !== filter.status) return false;
        return true;
      })
      .map((s) => ({ ...s }));
  }

  get(id: string): EngineeringSkill | undefined {
    const found = this.skills.find((s) => s.id === id);
    return found ? { ...found } : undefined;
  }

  upsert(
    input: Omit<
      EngineeringSkill,
      'id' | 'usageCount' | 'successRate' | 'createdAt' | 'updatedAt'
    > & { id?: string }
  ): EngineeringSkill {
    const now = new Date().toISOString();
    const idx = input.id ? this.skills.findIndex((s) => s.id === input.id) : -1;
    if (idx >= 0) {
      const prev = this.skills[idx];
      const updated: EngineeringSkill = {
        ...prev,
        ...input,
        id: prev.id,
        updatedAt: now,
      };
      this.skills[idx] = updated;
      this.persist();
      return { ...updated };
    }
    const created: EngineeringSkill = {
      ...input,
      id: input.id?.trim() || `skill-${crypto.randomUUID().slice(0, 8)}`,
      usageCount: 0,
      successRate: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.skills.push(created);
    this.persist();
    return { ...created };
  }

  setStatus(id: string, status: SkillStatus): EngineeringSkill | null {
    const idx = this.skills.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    this.skills[idx] = {
      ...this.skills[idx],
      status,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return { ...this.skills[idx] };
  }

  runSelfTest(id: string): SkillTestResult | null {
    const idx = this.skills.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const skill = this.skills[idx];
    const errors: string[] = [];
    if (!skill.name.trim()) errors.push('Nombre vacío.');
    if (!skill.instructions.trim() || skill.instructions.trim().length < 20) {
      errors.push('Instrucciones insuficientes (< 20 caracteres).');
    }
    if (!/^\d+\.\d+\.\d+$/.test(skill.version)) {
      errors.push(`Versión semver inválida: "${skill.version}".`);
    }
    if (!Array.isArray(skill.triggers) || skill.triggers.length === 0) {
      errors.push('Debe definir al menos 1 trigger para carga selectiva.');
    }
    for (const depId of skill.dependencies) {
      const dep = this.skills.find((s) => s.id === depId);
      if (!dep) {
        errors.push(`Dependencia faltante: "${depId}".`);
      } else if (dep.status === 'deprecated') {
        errors.push(`Dependencia deprecada: "${depId}".`);
      }
    }

    const result: SkillTestResult = {
      passed: errors.length === 0,
      checkedAt: new Date().toISOString(),
      details:
        errors.length === 0
          ? `Validación estructural y de dependencias aprobada (${skill.triggers.length} triggers, v${skill.version}).`
          : `Fallos detectados: ${errors.join(' ')}`,
    };
    this.skills[idx] = {
      ...skill,
      lastTestResult: result,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return result;
  }

  recordUsage(id: string, ok: boolean): void {
    const idx = this.skills.findIndex((s) => s.id === id);
    if (idx < 0) return;
    const s = this.skills[idx];
    const nextCount = s.usageCount + 1;
    const prevSuccesses = s.successRate * s.usageCount;
    const nextRate = Number(
      ((prevSuccesses + (ok ? 1 : 0)) / nextCount).toFixed(3)
    );
    this.skills[idx] = {
      ...s,
      usageCount: nextCount,
      successRate: nextRate,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
  }

  /**
   * Selective skill loading with explicit rationale, deduplication, and tool-compatibility check.
   */
  selectSkillsWithRationale(options: {
    instruction: string;
    detectedLanguages?: string[];
    role?: AgentRole;
    allowedTools?: AgentToolId[];
    excludeSkillIds?: string[];
    maxSkills?: number;
  }): Array<{
    skill: EngineeringSkill;
    score: number;
    matchedTriggers: string[];
    reasons: string[];
    missingTools: AgentToolId[];
  }> {
    const normalize = (val: string) =>
      String(val || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
    const text = normalize(options.instruction || '');
    const langs = new Set((options.detectedLanguages || []).map((l) => l.toLowerCase()));
    const excluded = new Set(options.excludeSkillIds || []);
    const allowedToolSet = options.allowedTools ? new Set(options.allowedTools) : null;
    const activeCatalogCount = Math.max(1, this.skills.filter((s) => s.status === 'active').length);
    const maxSkills =
      options.maxSkills !== undefined
        ? Math.max(1, Math.min(activeCatalogCount, options.maxSkills))
        : activeCatalogCount;

    const roleCategoryAffinities: Record<string, SkillCategory[]> = {
      architect: ['architecture', 'databases', 'migrations', 'context_management'],
      developer: ['languages', 'frontend', 'backend', 'apis', 'debugging', 'refactoring', 'tdd'],
      designer: ['frontend', 'documentation'],
      analyst: ['architecture', 'evaluation', 'performance', 'context_management'],
      auditor: ['security', 'appsec', 'code_review', 'testing', 'tdd'],
      documenter: ['documentation', 'architecture'],
      researcher: ['continuous_learning', 'context_management', 'documentation'],
    };
    const affinities = new Set(
      options.role ? roleCategoryAffinities[options.role] || [] : []
    );

    const seenIds = new Set<string>();
    const results = this.skills
      .filter((s) => {
        if (s.status !== 'active') return false;
        if (excluded.has(s.id) || seenIds.has(s.id)) return false;
        if (options.role && s.compatibleRoles && s.compatibleRoles.length > 0 && !s.compatibleRoles.includes(options.role)) {
          return false;
        }
        seenIds.add(s.id);
        return true;
      })
      .map((s) => {
        let score = 0;
        const matchedTriggers: string[] = [];
        const reasons: string[] = [];
        for (const trig of s.triggers) {
          if (trig && text.includes(normalize(trig))) {
            score += 3;
            matchedTriggers.push(trig);
          }
        }
        if (matchedTriggers.length > 0) {
          reasons.push(`triggers: ${matchedTriggers.slice(0, 3).join(', ')}`);
        }
        const matchedLangs: string[] = [];
        for (const lang of s.languages) {
          if (langs.has(lang.toLowerCase())) {
            score += 2;
            matchedLangs.push(lang);
          }
        }
        if (matchedLangs.length > 0) {
          reasons.push(`lenguajes: ${matchedLangs.join(', ')}`);
        }
        if (affinities.has(s.category)) {
          score += 2;
          reasons.push(`afinidad con rol ${options.role}`);
        }
        const missingTools = allowedToolSet
          ? s.recommendedTools.filter((t) => !allowedToolSet.has(t))
          : [];
        if (missingTools.length > 0 && missingTools.length === s.recommendedTools.length) {
          score -= 1;
        }
        return {
          skill: {
            ...s,
            purpose: s.purpose || s.description,
            activationCondition:
              s.activationCondition || `Se activa con: ${s.triggers.slice(0, 5).join(', ')}`,
            expectedInputs: s.expectedInputs || ['Instrucción del usuario', 'Archivos/contexto relevante'],
            expectedOutputs: s.expectedOutputs || ['Aplicación verificable de la guía o diagnóstico'],
          },
          score,
          matchedTriggers,
          reasons,
          missingTools,
        };
      })
      .filter((entry) => entry.score >= 2)
      .sort((a, b) => b.score - a.score || b.skill.successRate - a.skill.successRate)
      .slice(0, maxSkills);

    return results;
  }

  /**
   * Selective skill loading: only active skills matching instruction, detected languages, or agent role.
   */
  selectSkillsForTask(options: {
    instruction: string;
    detectedLanguages?: string[];
    role?: AgentRole;
    maxSkills?: number;
  }): EngineeringSkill[] {
    return this.selectSkillsWithRationale(options).map((entry) => entry.skill);
  }

  exportJson(): { exportedAt: string; count: number; skills: EngineeringSkill[] } {
    return {
      exportedAt: new Date().toISOString(),
      count: this.skills.length,
      skills: this.list(),
    };
  }

  importJson(rawSkills: Array<Partial<EngineeringSkill>>): {
    imported: number;
    skipped: number;
  } {
    let imported = 0;
    let skipped = 0;
    for (const item of rawSkills) {
      if (
        !item ||
        typeof item.name !== 'string' ||
        !item.name.trim() ||
        typeof item.instructions !== 'string' ||
        !item.instructions.trim()
      ) {
        skipped += 1;
        continue;
      }
      const category: SkillCategory = ALL_SKILL_CATEGORIES.includes(
        item.category as SkillCategory
      )
        ? (item.category as SkillCategory)
        : 'languages';

      this.upsert({
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined,
        name: item.name.trim(),
        category,
        version: typeof item.version === 'string' && /^\d+\.\d+\.\d+$/.test(item.version) ? item.version : '1.0.0',
        description: typeof item.description === 'string' ? item.description : item.name.trim(),
        instructions: item.instructions.trim(),
        triggers: Array.isArray(item.triggers)
          ? item.triggers.map((t) => String(t).trim()).filter(Boolean)
          : ['general'],
        dependencies: Array.isArray(item.dependencies)
          ? item.dependencies.map((d) => String(d).trim()).filter(Boolean)
          : [],
        recommendedTools: Array.isArray(item.recommendedTools)
          ? (item.recommendedTools as AgentToolId[])
          : ['workspace_read'],
        languages: Array.isArray(item.languages)
          ? item.languages.map((l) => String(l).trim()).filter(Boolean)
          : ['TypeScript'],
        restrictions: Array.isArray(item.restrictions)
          ? item.restrictions.map((r) => String(r).trim()).filter(Boolean)
          : [],
        examples: Array.isArray(item.examples)
          ? item.examples.map((e) => String(e).trim()).filter(Boolean)
          : [],
        status:
          item.status === 'active' || item.status === 'inactive' || item.status === 'deprecated'
            ? item.status
            : 'active',
      });
      imported += 1;
    }
    return { imported, skipped };
  }
}
