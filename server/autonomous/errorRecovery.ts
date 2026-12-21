import type { ErrorIntelligenceVault } from '../errorIntelligenceVault.ts';
import { sanitizeVaultText } from '../errorIntelligenceVault.ts';
import type { TaskMemoryStore } from './taskMemory.ts';

export type ErrorRecoverabilityClass =
  | 'transient_network'
  | 'timeout'
  | 'rate_limit'
  | 'quota_exhausted'
  | 'service_offline'
  | 'vault_locked'
  | 'auth_invalid'
  | 'model_retired'
  | 'model_unavailable'
  | 'context_overflow'
  | 'parsing_error'
  | 'tool_error'
  | 'persistence_error'
  | 'permission_required'
  | 'missing_dependency'
  | 'unsupported_env'
  | 'validation_error'
  | 'fatal';

export interface RecoveryDiagnosis {
  errorClass: ErrorRecoverabilityClass;
  recoverable: boolean;
  recommendedAction: string;
  shouldRetry: boolean;
  repeatedLoopDetected: boolean;
  occurrenceCount: number;
  compensationHint: string;
  suggestedBackoffMs: number;
  knownSolutions: Array<{ source: 'task_memory' | 'error_vault'; summary: string; verified: boolean }>;
  vaultRecordId?: string;
}

export class ErrorRecoveryEngine {
  private readonly errorVault?: ErrorIntelligenceVault;
  private readonly taskMemory: TaskMemoryStore;
  private recentSignatures = new Map<string, { count: number; lastSeenMs: number }>();

  constructor(options: { errorVault?: ErrorIntelligenceVault; taskMemory: TaskMemoryStore }) {
    this.errorVault = options.errorVault;
    this.taskMemory = options.taskMemory;
  }

  resetSignature(ownerUid: string, engine: string, toolName?: string): void {
    const prefix = `${ownerUid}:${engine}:${toolName || ''}:`;
    for (const key of Array.from(this.recentSignatures.keys())) {
      if (key.startsWith(prefix)) this.recentSignatures.delete(key);
    }
  }

  classifyError(rawError: string): ErrorRecoverabilityClass {
    const lower = rawError.toLowerCase();
    if (/err_vault_locked|zk_vault_locked|bóveda zero-knowledge bloqueada|vault locked|bóveda.*bloqueada/.test(lower)) {
      return 'vault_locked';
    }
    if (/err_provider_auth_invalid|invalid_api_key|api_key_invalid|\b401\b|incorrect api key|expired api key/.test(lower)) {
      return 'auth_invalid';
    }
    if (/\b410\b|retirado oficialmente|endpoint retired|err_model_retired/.test(lower)) {
      return 'model_retired';
    }
    if (/model_not_found|model not found|modelo no disponible|err_model_unavailable|\b404\b.*model/.test(lower)) {
      return 'model_unavailable';
    }
    if (/quota_exhausted|insufficient_quota|cuota agotada|créditos pollen|saldo insuficiente|\b402\b|\b423\b/.test(lower)) {
      return 'quota_exhausted';
    }
    if (/rate_limit|rate limit|too many requests|tokens per minute|requests per minute|\b429\b/.test(lower)) {
      return 'rate_limit';
    }
    if (/context_length_exceeded|context_too_large|err_context_overflow|payload too large|\b413\b/.test(lower)) {
      return 'context_overflow';
    }
    if (/econnrefused|service offline|err_provider_offline/.test(lower)) {
      return 'service_offline';
    }
    if (/aprobaci|approval|permiso|permission|\b403\b|unauthorized/.test(lower)) return 'permission_required';
    if (/timeout|aborted|timed out|etimedout|\b408\b/.test(lower)) return 'timeout';
    if (/econnreset|eai_again|\b502\b|\b503\b|\b504\b|network|fetch failed|overloaded|high demand/.test(lower)) {
      return 'transient_network';
    }
    if (/syntaxerror.*json|json inválido|unexpected token.*json|err_empty_or_malformed|parsing|respuesta vacía/.test(lower)) {
      return 'parsing_error';
    }
    if (/err_tool|tool_error|herramienta no permitida|unavailable tool/.test(lower)) {
      return 'tool_error';
    }
    if (/enospc|eacces|eperm|persistencia|disk full|write failed/.test(lower)) {
      return 'persistence_error';
    }
    if (/no disponible en este entorno|headless|wayland|display|not found.*binary|enoent/.test(lower)) {
      return 'unsupported_env';
    }
    if (/cannot find module|missing package|dependencia/.test(lower)) return 'missing_dependency';
    if (/inválid|invalid|schema|zod|validation/.test(lower)) return 'validation_error';
    return 'fatal';
  }

  diagnoseAndRecord(input: {
    ownerUid: string;
    engine: string;
    agentName: string;
    toolName?: string;
    error: unknown;
    attempt?: number;
    maxRetries?: number;
    isIdempotent?: boolean;
    compensationHint?: string;
  }): RecoveryDiagnosis {
    const cleanMsg = sanitizeVaultText(
      input.error instanceof Error ? input.error.message : String(input.error)
    );
    const errorClass = this.classifyError(cleanMsg);
    const attempt = input.attempt ?? 0;
    const maxRetries = Math.max(0, Math.min(3, input.maxRetries ?? 1));

    // Loop detection: stop auto-retrying if the exact same signature repeats >= 3 times inside 10 min
    const sigKey = `${input.ownerUid}:${input.engine}:${input.toolName || ''}:${cleanMsg.slice(0, 80).toLowerCase()}`;
    const nowMs = Date.now();
    const prevSig = this.recentSignatures.get(sigKey);
    const withinWindow = prevSig && nowMs - prevSig.lastSeenMs < 10 * 60_000;
    const occurrenceCount = withinWindow ? prevSig.count + 1 : 1;
    this.recentSignatures.set(sigKey, { count: occurrenceCount, lastSeenMs: nowMs });
    if (this.recentSignatures.size > 400) {
      const oldest = this.recentSignatures.keys().next().value;
      if (oldest) this.recentSignatures.delete(oldest);
    }
    const repeatedLoopDetected = occurrenceCount >= 3;
    const idempotentAllowed = input.isIdempotent !== false;

    const recoverable =
      (errorClass === 'transient_network' ||
        errorClass === 'timeout' ||
        errorClass === 'rate_limit') &&
      !repeatedLoopDetected;
    const shouldRetry = recoverable && idempotentAllowed && attempt < maxRetries;
    const suggestedBackoffMs = shouldRetry
      ? Math.min(8000, (errorClass === 'rate_limit' ? 800 : 400) * Math.pow(2, attempt))
      : 0;

    const knownSolutions: RecoveryDiagnosis['knownSolutions'] = [];
    const memoryHits = this.taskMemory.list(input.ownerUid, {
      kind: 'error_solution',
      query: cleanMsg.slice(0, 60),
    });
    for (const hit of memoryHits.slice(0, 3)) {
      knownSolutions.push({
        source: 'task_memory',
        summary: hit.summary,
        verified: hit.verified,
      });
    }

    if (this.errorVault) {
      const vaultHits = this.errorVault.listPaged({
        ownerUid: input.ownerUid,
        search: cleanMsg.split(/\s+/).slice(0, 3).join(' '),
        pageSize: 3,
      });
      for (const vh of vaultHits.entries) {
        if (vh.solutionAppliedOrProposed) {
          knownSolutions.push({
            source: 'error_vault',
            summary: vh.solutionAppliedOrProposed,
            verified: vh.status === 'resolved',
          });
        }
      }
    }

    let recommendedAction = 'Registrar el error y solicitar revisión del usuario.';
    let compensationHint =
      input.compensationHint?.trim() || 'Verificar el estado actual antes de relanzar la operación.';
    if (repeatedLoopDetected) {
      recommendedAction = 'Bucle de error repetitivo detectado: detener reintentos automáticos y escalar al usuario o cambiar de estrategia.';
      compensationHint = 'Restaurar checkpoint previo si hubo modificaciones parciales.';
    } else if (!idempotentAllowed && (errorClass === 'transient_network' || errorClass === 'timeout')) {
      recommendedAction = 'Operación no idempotente: no se reintenta automáticamente para evitar efectos duplicados.';
      compensationHint = 'Comprobar si la acción ya se ejecutó externamente antes de continuar.';
    } else if (errorClass === 'vault_locked') {
      recommendedAction = 'Bóveda Zero-Knowledge bloqueada: no reintentar ni modificar credenciales; solicitar desbloqueo normal en la app.';
      compensationHint = 'Credenciales selladas intactas; usar únicamente alternativas disponibles sin bóveda.';
    } else if (errorClass === 'auth_invalid') {
      recommendedAction = 'Credencial rechazada (401): no reintentar con la misma clave; rotar a respaldo sano o actualizar en Proveedores.';
      compensationHint = 'Mantener la clave aislada temporalmente.';
    } else if (errorClass === 'model_retired') {
      recommendedAction = 'Modelo retirado (410): omitir en selección automática y cambiar a un modelo activo compatible.';
      compensationHint = 'No penalizar la API Key por un endpoint retirado.';
    } else if (errorClass === 'model_unavailable') {
      recommendedAction = 'Modelo no disponible (404): verificar ID de modelo y alternar a un modelo vigente.';
      compensationHint = 'No penalizar la clave por un modelo inexistente.';
    } else if (errorClass === 'quota_exhausted') {
      recommendedAction = 'Cuota o saldo agotado (402/créditos): conmutar a clave de respaldo o proveedor gratuito disponible.';
      compensationHint = 'No repetir en bucle sobre la cuenta sin saldo.';
    } else if (errorClass === 'rate_limit') {
      recommendedAction = 'Límite temporal (429): aplicar cooldown respetando Retry-After y rotar clave disponible en el pool.';
      compensationHint = 'Evitar ráfagas paralelas sobre la misma clave.';
    } else if (errorClass === 'service_offline') {
      recommendedAction = 'Servicio local/remoto sin conexión (ECONNREFUSED): omitir temporalmente y usar proveedor en línea disponible.';
      compensationHint = 'Verificar si Ollama/LM Studio está iniciado antes de reintentar.';
    } else if (errorClass === 'context_overflow') {
      recommendedAction = 'Contexto excedido: compactar payload preservando evidencia crítica y reintentar sin penalizar la clave.';
      compensationHint = 'Reducir historial o adjuntos antes del reintento.';
    } else if (errorClass === 'parsing_error') {
      recommendedAction = 'Respuesta vacía o JSON inválido: validar contrato de salida antes de aceptar el resultado.';
      compensationHint = 'No marcar como éxito si el contenido no pasó validación.';
    } else if (errorClass === 'tool_error') {
      recommendedAction = 'Error en herramienta: comprobar permisos, entradas y disponibilidad antes de volver a invocarla.';
      compensationHint = 'Evitar repetir llamadas defectuosas sin ajustar argumentos.';
    } else if (errorClass === 'persistence_error') {
      recommendedAction = 'Error de persistencia/disco: abortar sobrescrituras y preservar respaldos previos.';
      compensationHint = 'Verificar espacio disponible y permisos de escritura.';
    } else if (errorClass === 'transient_network') {
      recommendedAction = 'Reintentar con espera exponencial controlada.';
      compensationHint = 'Mantener idempotencyKey al reintentar.';
    } else if (errorClass === 'timeout') {
      recommendedAction = 'Reintentar una vez o reducir alcance / aumentar timeout en perfil BALANCED.';
      compensationHint = 'Comprobar procesos activos antes de relanzar.';
    } else if (errorClass === 'permission_required') {
      recommendedAction = 'Solicitar aprobación explícita antes de continuar.';
      compensationHint = 'Ninguna modificación realizada; esperar autorización.';
    } else if (errorClass === 'unsupported_env') {
      recommendedAction = 'Informar requisito real del entorno y usar alternativa compatible.';
      compensationHint = 'Conmutar a backend compatible (HTTP/DOM, AT-SPI o modo lectura).';
    } else if (errorClass === 'missing_dependency') {
      recommendedAction = 'Comprobar dependencias instaladas o usar alternativa integrada.';
      compensationHint = 'No modificar archivos del proyecto hasta resolver la dependencia.';
    } else if (errorClass === 'validation_error') {
      recommendedAction = 'Corregir parámetros de entrada según el esquema esperado.';
      compensationHint = 'Ajustar entrada antes de volver a invocar la herramienta.';
    }

    if (input.compensationHint?.trim()) {
      compensationHint = input.compensationHint.trim();
    }

    let vaultRecordId: string | undefined;
    if (this.errorVault) {
      const rec = this.errorVault.recordError({
        ownerUid: input.ownerUid,
        project: 'autonomous-control',
        agent: input.agentName,
        errorType: `autonomous_${errorClass}`,
        severity: repeatedLoopDetected ? 'critical' : recoverable ? 'warning' : 'error',
        affectedFileOrComponent: input.toolName || input.engine,
        technicalMessage: cleanMsg,
        probableCause: recommendedAction,
        diagnosis: `Clasificado como ${errorClass} (intento ${attempt + 1}/${maxRetries + 1}, repetición #${occurrenceCount}${idempotentAllowed ? '' : ', no-idempotente'}).`,
        solutionAppliedOrProposed: knownSolutions[0]?.summary || recommendedAction,
        retryCount: attempt,
        status: shouldRetry ? 'repairing' : 'pending',
      });
      vaultRecordId = rec?.id;
    }

    return {
      errorClass,
      recoverable,
      recommendedAction,
      shouldRetry,
      repeatedLoopDetected,
      occurrenceCount,
      compensationHint,
      suggestedBackoffMs,
      knownSolutions,
      vaultRecordId,
    };
  }

  recordVerifiedFix(input: {
    ownerUid: string;
    engine: string;
    errorSignature: string;
    solution: string;
    toolName?: string;
    vaultRecordId?: string;
  }): void {
    this.taskMemory.recordErrorSolution({
      ownerUid: input.ownerUid,
      errorSignature: input.errorSignature,
      solution: input.solution,
      engine: input.engine,
      toolName: input.toolName,
      verified: true,
    });
    if (this.errorVault && input.vaultRecordId) {
      this.errorVault.update(input.vaultRecordId, input.ownerUid, {
        status: 'resolved',
        solutionAppliedOrProposed: input.solution,
      });
    }
  }
}
