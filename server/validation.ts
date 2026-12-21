import { z } from 'zod';

const providerTypeSchema = z.enum([
  'auto',
  'openai_compatible',
  'gemini',
  'anthropic',
  'ollama',
  'lm_studio',
]);

const backupKeyEntrySchema = z.object({
  id: z.string().trim().max(80).optional(),
  label: z.string().max(60).optional(),
  key: z.string().max(500),
  sealedKey: z.string().max(500).optional(),
  exhausted: z.boolean().optional(),
  enabled: z.boolean().optional(),
  priority: z.coerce.number().int().min(1).max(999).optional(),
  weight: z.coerce.number().int().min(1).max(100).optional(),
});

export const MAX_BACKUP_KEYS_PER_PROVIDER = 100;
export const MAX_KEYS_PER_PROVIDER = 100;

export const providerUpsertSchema = z.object({
  name: z.string().trim().min(1, 'El nombre es obligatorio.').max(80),
  oldName: z.string().trim().max(80).optional(),
  type: providerTypeSchema.default('auto'),
  url: z.string().trim().min(1, 'El endpoint es obligatorio.').max(500),
  model: z.string().trim().min(1, 'El modelo es obligatorio.').max(160),
  key: z.string().max(500).optional(),
  sealedKey: z.string().max(500).optional(),
  backupKeys: z.array(backupKeyEntrySchema).max(MAX_BACKUP_KEYS_PER_PROVIDER).optional(),
  keepExistingKey: z.boolean().optional(),
  enabled: z.boolean().optional(),
  priority: z.coerce.number().min(1).max(999).optional(),
});

export const vaultSealSchema = z.object({
  providerName: z.string().trim().max(80).optional(),
  secret: z.string().max(500).optional(),
  backupSecrets: z.array(z.string().max(500)).max(MAX_BACKUP_KEYS_PER_PROVIDER).optional(),
});

const zkKdfParamsSchema = z.object({
  N: z.number().int().min(4096).max(131072),
  r: z.number().int().min(1).max(32),
  p: z.number().int().min(1).max(8),
  keyLen: z.literal(32),
});

const zkEnvelopePartSchema = z.object({
  kdf: z.literal('scrypt'),
  kdfParams: zkKdfParamsSchema,
  salt: z.string().min(16).max(128),
  wrappedMasterKey: z.string().min(32).max(256),
  iv: z.string().min(12).max(64),
  authTag: z.string().min(16).max(64),
});

export const zkVaultEnvelopeSchema = z.object({
  version: z.literal(1),
  keyId: z.string().regex(/^zk[0-9a-f]{6}$/),
  uid: z.string().min(1).max(128),
  kdf: z.literal('scrypt'),
  kdfParams: zkKdfParamsSchema,
  salt: z.string().min(16).max(128),
  wrappedMasterKey: z.string().min(32).max(256),
  iv: z.string().min(12).max(64),
  authTag: z.string().min(16).max(64),
  recoveryEnvelope: zkEnvelopePartSchema,
  createdAt: z.unknown().optional(),
  updatedAt: z.unknown().optional(),
});

export const zkVaultCreateSchema = z.object({
  passphrase: z.string().min(12).max(256),
});

export const zkVaultConfirmSchema = z.object({
  pendingToken: z.string().min(16).max(256),
  savedConfirmation: z.literal(true),
  recoveryCodeCheck: z.string().min(20).max(160),
});

export const zkVaultCancelSchema = z.object({
  pendingToken: z.string().min(8).max(256).optional(),
});

export const zkVaultUnlockSchema = z.object({
  passphrase: z.string().min(1).max(256),
  envelope: zkVaultEnvelopeSchema,
});

export const zkVaultRecoverSchema = z.object({
  recoveryCode: z.string().min(20).max(160),
  envelope: zkVaultEnvelopeSchema,
  newPassphrase: z.string().min(12).max(256).optional(),
});

export const zkVaultChangePassphraseSchema = z.object({
  currentPassphrase: z.string().min(1).max(256),
  newPassphrase: z.string().min(12).max(256),
  envelope: zkVaultEnvelopeSchema,
});

export const zkVaultMigrateSchema = z.object({
  items: z
    .array(
      z.object({
        docId: z.string().min(1).max(128),
        providerName: z.string().min(1).max(80),
        primaryCiphertext: z.string().max(1200).optional(),
        backupCiphertexts: z
          .array(
            z.object({
              index: z.number().int().min(0).max(MAX_BACKUP_KEYS_PER_PROVIDER - 1),
              ciphertext: z.string().max(1200),
            })
          )
          .max(MAX_BACKUP_KEYS_PER_PROVIDER)
          .optional(),
      })
    )
    .max(100),
});

export const zkVaultRotateSchema = z.object({
  passphrase: z.string().min(1).max(256),
  envelope: zkVaultEnvelopeSchema,
});

export const providerSyncSchema = z.object({
  ownerUid: z.string().trim().max(128).optional(),
  clearSession: z.boolean().optional(),
  providers: z.array(z.record(z.string(), z.unknown())).max(100),
});

export const providerRotateKeySchema = z.object({
  name: z.string().trim().min(1).max(80),
  newKey: z.string().max(500).optional(),
  backupIndex: z.number().int().min(0).max(MAX_BACKUP_KEYS_PER_PROVIDER - 1).optional(),
  label: z.string().max(60).optional(),
  archiveOldKey: z.boolean().optional(),
  markOldExhausted: z.boolean().optional(),
  reactivateBackupIndex: z.number().int().min(0).max(MAX_BACKUP_KEYS_PER_PROVIDER - 1).optional(),
  deleteBackupIndex: z.number().int().min(0).max(MAX_BACKUP_KEYS_PER_PROVIDER - 1).optional(),
});

export const providerKeysAddSchema = z.object({
  keys: z
    .array(
      z.object({
        label: z.string().max(60).optional(),
        key: z.string().trim().min(1).max(500),
        enabled: z.boolean().optional(),
        priority: z.coerce.number().int().min(1).max(999).optional(),
        weight: z.coerce.number().int().min(1).max(100).optional(),
      })
    )
    .min(1)
    .max(MAX_BACKUP_KEYS_PER_PROVIDER),
});

export const providerKeyUpdateSchema = z.object({
  label: z.string().trim().min(1).max(60).optional(),
  key: z.string().max(500).optional(),
  enabled: z.boolean().optional(),
  exhausted: z.boolean().optional(),
  priority: z.coerce.number().int().min(1).max(999).optional(),
  weight: z.coerce.number().int().min(1).max(100).optional(),
  reactivate: z.boolean().optional(),
});

export const resilienceBudgetSchema = z.object({
  maxDailyRequests: z.coerce.number().int().min(10).max(1_000_000).optional(),
  maxDailyEstimatedUsd: z.coerce.number().min(0).max(10_000).optional(),
  perKeyMaxRequestsPerMinute: z.coerce.number().int().min(1).max(5000).optional(),
  perProviderTimeoutMs: z.coerce.number().int().min(5_000).max(300_000).optional(),
  circuitBreakerThreshold: z.coerce.number().int().min(1).max(20).optional(),
  circuitBreakerCooldownMs: z.coerce.number().int().min(5_000).max(3_600_000).optional(),
});

export const providerTestSchema = z.object({
  name: z.string().trim().max(80).optional(),
  type: providerTypeSchema.default('auto'),
  url: z.string().trim().min(1, 'Completa el endpoint.').max(500),
  model: z.string().trim().min(1, 'Completa el modelo.').max(160),
  key: z.string().max(500).optional(),
  useStoredKey: z.boolean().optional(),
});

export const providerModelsSchema = z.object({
  name: z.string().trim().max(80).optional(),
  type: providerTypeSchema.default('auto'),
  url: z.string().trim().min(1, 'Completa el endpoint.').max(500),
  key: z.string().max(500).optional(),
  useStoredKey: z.boolean().optional(),
});

export const chatStreamSchema = z.object({
  clientManaged: z.boolean().optional(),
  conversationId: z.union([z.string(), z.number()]).optional(),
  message: z.string().max(200_000).optional(),
  provider: z.string().trim().max(80).optional(),
  modelOverride: z.string().trim().max(160).optional(),
  systemInstruction: z.string().max(20_000).optional(),
  allowPaid: z.boolean().optional(),
  providerConfig: z.record(z.string(), z.unknown()).optional(),
  attachmentIds: z.array(z.string().max(100)).max(20).optional(),
  documentIds: z.array(z.string().max(100)).max(20).optional(),
  memoryProjectPath: z.string().max(500).optional(),
  history: z.array(z.unknown()).max(100).optional(),
  researchMode: z.enum(['auto', 'off', 'web', 'deep', 'repos']).optional(),
  urls: z.array(z.string().trim().max(1000)).max(6).optional(),
  useKnowledgeRag: z.boolean().optional(),
  useGoogleSearch: z.boolean().optional(),
  useUrlContext: z.boolean().optional(),
  previousInteractionId: z.string().trim().max(200).optional(),
  reducedContext: z.boolean().optional(),
  previousSummary: z.string().max(10_000).optional(),
  bypassCache: z.boolean().optional(),
  ownerUid: z.string().trim().max(128).optional(),
});

export const workspaceAuthorizeSchema = z.object({
  folderPath: z.string().max(500).optional(),
  sandboxName: z.string().max(120).optional(),
});

export const workspaceFileCreateSchema = z.object({
  path: z.string().trim().min(1).max(500),
  content: z.string().max(2_000_000).default(''),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const workspaceFileSaveSchema = z.object({
  path: z.string().trim().min(1).max(500),
  content: z.string().max(2_000_000),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const backupRestoreSchema = z.object({
  backupId: z.string().trim().min(1).max(600),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
  projectId: z.string().trim().max(120).optional(),
  projectPath: z.string().trim().max(500).optional(),
});

export const backupsBulkRestoreSchema = z.object({
  backupIds: z.array(z.string().trim().min(1).max(600)).min(1).max(500),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
  projectId: z.string().trim().max(120).optional(),
  projectPath: z.string().trim().max(500).optional(),
});

export const workspaceFolderCreateSchema = z.object({
  path: z.string().trim().min(1).max(500),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const workspaceRenameSchema = z.object({
  oldPath: z.string().trim().min(1).max(500),
  newPath: z.string().trim().min(1).max(500),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const workspaceDeleteSchema = z.object({
  path: z.string().trim().min(1).max(500),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const liveStudioExecSchema = z.object({
  action: z.enum(['build', 'tests', 'diagnostics', 'typecheck', 'lint']),
  target: z.string().max(300).optional(),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const approvalConfirmSchema = z.object({
  scope: z.enum([
    'agent_apply',
    'agent_apply_all',
    'agent_autonomous',
    'agent_command',
    'agent_tests',
    'workspace_file_create',
    'workspace_file_save',
    'workspace_folder_create',
    'workspace_rename',
    'workspace_delete',
    'live_studio_exec',
    'backup_restore',
    'media_save_to_project',
    'repo_import',
    'intelligence_repair',
    'intelligence_rollback',
    'db_migration_apply',
    'engineering_workflow_exec',
    'engineering_repair_patch',
    'engineering_migration',
    'engineering_worktree_merge',
    'engineering_learning_promote',
    'mcp_tool_exec',
  ]),
  payload: z.unknown(),
});

export const firebaseAuthSchema = z.object({
  idToken: z.string().trim().min(20, 'Firebase ID Token requerido.').max(12_000),
});

export const projectStatusSchema = z.enum([
  'Nuevo',
  'En desarrollo',
  'En ejecución',
  'Pendiente',
  'Completado',
  'Con errores',
  'Archivado',
]);

export const projectTypeSchema = z.enum([
  'web',
  'api',
  'backend',
  'fullstack',
  'script',
  'agent',
  'library',
  'other',
]);

export const projectCreateSchema = z.object({
  name: z.string().trim().min(1, 'El nombre del proyecto es obligatorio.').max(120),
  description: z.string().max(2000).default(''),
  goal: z.string().max(2000).default(''),
  projectType: projectTypeSchema.default('web'),
  techStack: z.array(z.string().trim().max(40)).max(20).default([]),
  customInstructions: z.string().max(12_000).optional(),
  instructions: z.string().max(12_000).optional(),
  initialFiles: z
    .array(
      z.object({
        path: z.string().trim().min(1).max(300),
        content: z.string().max(200_000).default(''),
      })
    )
    .max(25)
    .optional(),
});

export const projectUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  goal: z.string().max(2000).optional(),
  projectType: projectTypeSchema.optional(),
  techStack: z.array(z.string().trim().max(40)).max(20).optional(),
  customInstructions: z.string().max(12_000).optional(),
  instructions: z.string().max(12_000).optional(),
  status: projectStatusSchema.optional(),
  archived: z.boolean().optional(),
});

export const projectDuplicateSchema = z.object({
  newName: z.string().trim().min(1).max(120).optional(),
  name: z.string().trim().min(1).max(120).optional(),
});

export const projectRollbackSchema = z.object({
  versionId: z.string().trim().min(1).max(120),
});

export const projectRecoverySourcesSchema = z.object({
  projectId: z.string().trim().min(1, 'projectId requerido.').max(120),
  name: z.string().trim().min(1, 'El nombre del proyecto es obligatorio.').max(120),
  path: z.string().trim().max(500).optional(),
});

export const projectRecoverSchema = z.object({
  projectId: z.string().trim().min(1, 'projectId requerido.').max(120),
  name: z.string().trim().min(1, 'El nombre del proyecto es obligatorio.').max(120),
  path: z.string().trim().max(500).optional(),
  description: z.string().max(2000).default(''),
  goal: z.string().max(2000).default(''),
  projectType: projectTypeSchema.default('web'),
  techStack: z.array(z.string().trim().max(40)).max(20).default([]),
  customInstructions: z.string().max(12_000).optional(),
  status: projectStatusSchema.optional(),
  archived: z.boolean().optional(),
  deletedAt: z.string().max(64).nullable().optional(),
  createdAt: z.string().max(64).optional(),
  updatedAt: z.string().max(64).optional(),
  versionCount: z.coerce.number().int().min(0).max(10_000).optional(),
  errorCount: z.coerce.number().int().min(0).max(100_000).optional(),
  lastAgentAction: z.string().max(240).optional(),
  lastError: z.string().max(500).optional(),
  preferredVersionId: z.string().trim().max(120).optional(),
  allowOverwriteNewer: z.boolean().optional(),
  preferredSource: z
    .enum(['auto', 'local_dir', 'version_snapshot', 'file_backups', 'zip_archive', 'metadata_only'])
    .optional(),
  initialFiles: z
    .array(
      z.object({
        path: z.string().trim().min(1).max(300),
        content: z.string().max(200_000).default(''),
      })
    )
    .max(50)
    .optional(),
});

export const projectsBulkRestoreSchema = z.object({
  projectIds: z.array(z.string().trim().min(1).max(120)).min(1).max(200),
});

export const projectsBulkDeleteSchema = z.object({
  projectIds: z.array(z.string().trim().min(1).max(120)).min(1).max(200),
  confirmed: z.literal(true),
});

export const projectResearchSaveSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  query: z.string().trim().min(1).max(2000),
  plan: z.string().trim().max(64).default('quick_web'),
  enginesUsed: z.array(z.string().trim().max(40)).max(15).default([]),
  findingsMarkdown: z.string().max(100_000).default(''),
  citations: z.array(z.record(z.string(), z.unknown())).max(30).default([]),
  contradictions: z.array(z.record(z.string(), z.unknown())).max(20).default([]),
  staleWarnings: z.array(z.string().max(500)).max(20).default([]),
});

export const conversationUpdateSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  projectId: z.string().trim().max(128).optional(),
  customInstructions: z.string().max(12_000).optional(),
  summary: z.string().max(12_000).optional(),
  archived: z.boolean().optional(),
  trashed: z.boolean().optional(),
});

export const agentTaskSchema = z.object({
  task: z.string().trim().min(1, 'Ingresa una instrucción para el agente.').max(50_000),
  provider: z.string().trim().max(80).optional(),
  modelOverride: z.string().trim().max(160).optional(),
  allowPaid: z.boolean().optional(),
  providerConfig: z.record(z.string(), z.unknown()).optional(),
});

export const agentDiagnoseSchema = z.object({
  errorOutput: z.string().max(100_000).default(''),
  task: z.string().max(50_000).default(''),
  provider: z.string().trim().max(80).optional(),
  modelOverride: z.string().trim().max(160).optional(),
  allowPaid: z.boolean().optional(),
  providerConfig: z.record(z.string(), z.unknown()).optional(),
});

export const agentAutonomousSchema = z.object({
  task: z.string().max(50_000).default(''),
  provider: z.string().trim().max(80).optional(),
  modelOverride: z.string().trim().max(160).optional(),
  allowPaid: z.boolean().optional(),
  providerConfig: z.record(z.string(), z.unknown()).optional(),
  maxIterations: z.coerce.number().int().min(1).max(4).default(2),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const agentPreviewSchema = z.object({
  path: z.string().trim().min(1).max(500),
  content: z.string().max(2_000_000).default(''),
  action: z.enum(['modify', 'create']).optional(),
});

export const agentApplySchema = z.object({
  change: z.object({
    path: z.string().trim().min(1).max(500),
    action: z.enum(['modify', 'create']),
    original_hash: z.string().nullable(),
    new_content: z.string().max(2_000_000),
  }),
  previewToken: z.string().min(10, 'Token de vista previa requerido.'),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const agentApplyAllSchema = z.object({
  changes: z
    .array(
      z.object({
        path: z.string().trim().min(1).max(500),
        action: z.enum(['modify', 'create']),
        content: z.string().max(2_000_000),
      })
    )
    .min(1),
  proposalToken: z.string().min(10, 'Token de propuesta requerido.'),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const agentCommandSchema = z.object({
  command: z.string().trim().min(1).max(1000),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const agentTestsSchema = z.object({
  target: z.string().trim().max(300).optional(),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

// --- MINATO 3.0 Schemas ---

export const agentRoleSchema = z.enum([
  'architect',
  'developer',
  'designer',
  'analyst',
  'auditor',
  'documenter',
  'creative',
  'researcher',
  'custom',
]);

export const agentToolSchema = z.enum([
  'workspace_read',
  'diff_propose',
  'doc_search',
  'image_gen',
  'memory_rw',
  'code_diagnostics',
]);

export const agentProfileUpsertSchema = z.object({
  id: z.string().trim().max(100).optional(),
  name: z.string().trim().min(1, 'El nombre del agente es obligatorio.').max(80),
  description: z.string().trim().max(500).optional(),
  role: agentRoleSchema.default('custom'),
  specializedRole: z.string().trim().max(80).optional(),
  domain: z.enum(['architecture', 'development', 'quality', 'security', 'intelligence']).optional(),
  specialty: z.string().trim().min(1, 'La especialidad es obligatoria.').max(160),
  providerName: z.string().trim().max(80).default(''),
  modelId: z.string().trim().max(160).default(''),
  systemInstructions: z.string().max(12_000).default(''),
  allowedTools: z.array(agentToolSchema).max(10).default(['workspace_read', 'doc_search']),
  canWriteFiles: z.boolean().default(false),
  restrictions: z.array(z.string().max(240)).max(20).optional(),
  budget: z
    .object({
      maxTokensPerRun: z.coerce.number().int().min(1000).max(200_000),
      maxDurationSec: z.coerce.number().int().min(10).max(600),
      maxToolCalls: z.coerce.number().int().min(1).max(100),
    })
    .optional(),
  color: z.string().trim().max(40).default('#6366f1'),
  enabled: z.boolean().default(true),
});

export const globalSessionUpsertSchema = z.object({
  id: z.string().trim().max(100).optional(),
  title: z.string().trim().min(1).max(140).default('Sesión Global'),
  projectPath: z.string().max(500).default(''),
  mode: z.enum(['parallel', 'rounds', 'review']).default('rounds'),
  maxRounds: z.coerce.number().int().min(1).max(5).default(2),
  freeModeOnly: z.boolean().optional(),
  selectedAgentIds: z.array(z.string().max(100)).max(200).default([]),
});

export const manualAgentOverrideSchema = z.object({
  agentId: z.string().trim().min(1).max(100),
  providerName: z.string().trim().max(80).optional(),
  modelId: z.string().trim().max(160).optional(),
  specialty: z.string().trim().max(200).optional(),
  assignedTask: z.string().trim().max(4000).optional(),
  canWriteFiles: z.boolean().optional(),
  allowFallback: z.boolean().optional(),
});

export const globalChatRunSchema = z.object({
  sessionId: z.string().trim().max(100).optional(),
  instruction: z.string().trim().min(1, 'Escribe una instrucción global.').max(100_000),
  agentIds: z.array(z.string().trim().min(1).max(100)).max(200).default([]),
  mode: z.enum(['parallel', 'rounds', 'review']).default('rounds'),
  coordinationMode: z.enum(['auto', 'manual']).default('auto'),
  selectionScope: z.enum(['catalog', 'selected']).optional(),
  routingProfile: z
    .enum([
      'fast',
      'balanced',
      'deep_reasoning',
      'coding',
      'research',
      'security',
      'budget',
      'free_only',
    ])
    .optional(),
  allowWorkspaceWrite: z.boolean().optional(),
  autoSelectAgents: z.boolean().default(true),
  manualOverrides: z.array(manualAgentOverrideSchema).max(200).optional(),
  maxRounds: z.coerce.number().int().min(1).max(5).default(2),
  orchestratorProvider: z.string().trim().max(80).optional(),
  orchestratorModel: z.string().trim().max(160).optional(),
  allowPaid: z.boolean().optional(),
  attachmentIds: z.array(z.string().max(100)).max(20).optional(),
  documentIds: z.array(z.string().max(100)).max(20).optional(),
  projectPath: z.string().max(500).optional(),
  memoryScopes: z
    .array(
      z.enum([
        'global',
        'project',
        'conversation',
        'agent',
        'task_history',
        'short_term',
        'long_term',
      ])
    )
    .max(7)
    .optional(),
  providerConfigs: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
  reducedContext: z.boolean().optional(),
});

export const globalChatCancelSchema = z.object({
  runId: z.string().trim().min(1).max(100),
  agentId: z.string().trim().max(100).optional(),
});

export const globalChatLiveNoteSchema = z.object({
  runId: z.string().trim().min(1).max(100),
  content: z.string().trim().min(1).max(20_000),
});

export const globalChatApplyRunSchema = z.object({
  sessionId: z.string().trim().max(100).optional(),
  runId: z.string().trim().min(1).max(100),
  projectPath: z.string().max(500).optional(),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const globalChatResumeSchema = z.object({
  runId: z.string().trim().min(1).max(100),
  forceManualResume: z.boolean().optional(),
  allowPaid: z.boolean().optional(),
  providerConfigs: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
});

export const intelligenceRepairSchema = z.object({
  incidentId: z.string().trim().max(100).optional(),
  taskDescription: z.string().trim().max(20_000).optional(),
  projectPath: z.string().trim().max(500).optional(),
  allowPaid: z.boolean().optional(),
  approvedWrite: z.boolean().optional(),
  approvedExec: z.boolean().optional(),
  maxConsultedModels: z.coerce.number().int().min(1).max(6).optional(),
  approvalToken: z.string().min(10).optional(),
  expectedPatchHash: z.string().trim().max(128).optional(),
  previewOnly: z.boolean().optional(),
  providerConfigs: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
});

export const intelligenceClientErrorSchema = z.object({
  component: z.string().trim().min(1).max(160),
  message: z.string().trim().min(1).max(8_000),
  stack: z.string().max(12_000).optional(),
  url: z.string().max(500).optional(),
  operation: z.string().max(160).optional(),
});

export const intelligenceDbDesignSchema = z.object({
  dialect: z.enum(['sqlite', 'postgresql', 'mysql', 'mariadb', 'sqlserver', 'mongodb']),
  orm: z.enum(['drizzle', 'prisma', 'none']).default('drizzle'),
  isProductionTarget: z.boolean().optional(),
  applyToWorkspace: z.boolean().optional(),
  targetRelativePath: z.string().max(300).optional(),
  approvalToken: z.string().min(10).optional(),
  tables: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        columns: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(80),
              type: z.string().trim().min(1).max(60),
              primaryKey: z.boolean().optional(),
              nullable: z.boolean().optional(),
              unique: z.boolean().optional(),
              defaultValue: z.string().max(120).optional(),
              references: z
                .object({
                  table: z.string().trim().min(1).max(80),
                  column: z.string().trim().min(1).max(80),
                  onDelete: z.enum(['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION']).optional(),
                })
                .optional(),
            })
          )
          .min(1)
          .max(60),
        indexes: z
          .array(
            z.object({
              name: z.string().trim().max(80).optional(),
              columns: z.array(z.string().trim().min(1).max(80)).min(1).max(10),
              unique: z.boolean().optional(),
            })
          )
          .max(20)
          .optional(),
      })
    )
    .min(1)
    .max(40),
});

export const mediaGenerateSchema = z.object({
  prompt: z.string().trim().min(1, 'Describe la imagen que deseas generar.').max(10_000),
  providerName: z.string().trim().max(80).default('Pollinations'),
  modelId: z.string().trim().max(160).default('flux'),
  aspectRatio: z.string().trim().max(20).default('1:1'),
  width: z.coerce.number().int().min(256).max(2048).default(1024),
  height: z.coerce.number().int().min(256).max(2048).default(1024),
  seed: z.coerce.number().int().optional(),
  referenceAssetId: z.string().trim().max(100).optional(),
  allowPaid: z.boolean().optional(),
  projectPath: z.string().max(500).optional(),
  providerConfig: z.record(z.string(), z.unknown()).optional(),
});

export const mediaSaveToProjectSchema = z.object({
  assetId: z.string().trim().min(1).max(100),
  relativePath: z.string().trim().min(1).max(400),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const memoryCreateSchema = z.object({
  scope: z.enum([
    'global',
    'project',
    'conversation',
    'agent',
    'task_history',
    'short_term',
    'long_term',
  ]),
  scopeId: z.string().max(300).default('global'),
  tier: z.enum(['short_term', 'project', 'long_term']).optional(),
  title: z.string().trim().min(1, 'El título es obligatorio.').max(160),
  content: z.string().trim().min(1, 'El contenido es obligatorio.').max(40_000),
  tags: z.array(z.string().trim().max(40)).max(15).default([]),
  sourceAgentId: z.string().max(100).optional(),
  pinned: z.boolean().default(false),
});

export const memoryUpdateSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  content: z.string().trim().min(1).max(40_000).optional(),
  tags: z.array(z.string().trim().max(40)).max(15).optional(),
  pinned: z.boolean().optional(),
  tier: z.enum(['short_term', 'project', 'long_term']).optional(),
});

export const repoImportSchema = z.object({
  url: z.string().trim().min(10, 'Ingresa una URL HTTPS de repositorio.').max(500),
  branch: z.string().trim().max(120).optional(),
  name: z.string().trim().max(120).optional(),
  approvalToken: z.string().min(10, 'Token de aprobación requerido.'),
});

export const studioSettingsUpdateSchema = z.object({
  freeModeOnly: z.boolean().optional(),
  defaultMaxRounds: z.coerce.number().int().min(1).max(5).optional(),
  defaultMaxConcurrentAgents: z.coerce.number().int().min(1).max(32).optional(),
  defaultAgentTimeoutSec: z.coerce.number().int().min(15).max(180).optional(),
  maxCallsPerRun: z.coerce.number().int().min(2).max(250).optional(),
  favoriteModels: z.array(z.string().trim().max(240)).max(100).optional(),
  researchModeDefault: z.enum(['auto', 'off', 'web', 'deep', 'repos']).optional(),
  autoSaveEnabled: z.boolean().optional(),
  autoSaveDelayMs: z.coerce.number().int().min(1000).max(30_000).optional(),
  lastActiveProjectId: z.string().trim().max(128).optional(),
  lastActiveProjectPath: z.string().trim().max(500).optional(),
});

export function parseWithSchema<T>(
  schema: z.ZodType<T>,
  data: unknown
): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const first = result.error.issues[0];
    throw new Error(first?.message || 'Datos de entrada inválidos.');
  }
  return result.data;
}
