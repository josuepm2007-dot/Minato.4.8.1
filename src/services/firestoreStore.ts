import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  documentId,
  getDoc,
  getDocs,
  increment,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  startAfter,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  type CollectionReference,
  type DocumentData,
  type Query,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import type {
  BackupKeyEntry,
  ChatMessage,
  Conversation,
  ProjectRecord,
  ProjectResearchItem,
  ProjectVersionSnapshot,
  ProviderType,
  ResearchCitation,
  ResearchUserMode,
  StudioSettings,
  TaskRecord,
  UploadedAttachment,
} from '../types';
import { apiFetch, readJsonResponse } from '../utils/http';
import {
  MAX_BACKUP_KEYS_PER_PROVIDER,
  sanitizeBackupKeys,
  sanitizeClientApiKey,
} from '../utils/providerStorage';

export type ProviderRecoveryStatus =
  | 'decrypted'
  | 'encrypted_server_vault'
  | 'encrypted_unreadable'
  | 'empty'
  | 'keyless';

export interface StoredFirestoreProvider {
  id: string;
  sourceDocId?: string;
  duplicateDocIds?: string[];
  recoveredVia?: 'owner_query' | 'unfiltered_query' | 'direct_probe';
  ownerIdPresent?: boolean;
  name: string;
  type: ProviderType;
  url: string;
  model: string;
  key: string;
  sealedKey?: string;
  rawEncryptedKey?: string;
  hasKey?: boolean;
  backupKeys: BackupKeyEntry[];
  enabled: boolean;
  priority: number;
  decryptionError?: boolean;
  configurationIssue?: string;
  needsMigrationToV2?: boolean;
  needsLegacyUpgrade?: boolean;
  legacyPendingRecovery?: boolean;
  legacyFormat?: FirestoreSecretFormat;
  recoveryStatus?: ProviderRecoveryStatus;
}

export interface ProviderListDiagnostics {
  uid: string;
  recoveredCount: number;
  docsInspected: number;
  ownerQueryFailed: boolean;
  ownerQueryErrorCode?: 'permission_denied' | 'offline' | 'unknown';
  unfilteredQueryFailed: boolean;
  probeRecoveredCount: number;
  permissionDenied: boolean;
  firebaseUnavailable: boolean;
  errorMessage?: string;
}

export interface UserWorkspaceInitProfile {
  selectedProvider: string;
  lastActiveProjectId: string;
  lastActiveProjectPath: string;
  settings: Partial<StudioSettings>;
  isNewUser: boolean;
}

export const FIRESTORE_PAGE_SIZE = 200;

export interface PaginatedDocEntry<T = Record<string, unknown>> {
  id: string;
  data: T;
  ref?: QueryDocumentSnapshot<DocumentData>['ref'];
}

export interface PaginatedQueryRunner<T = Record<string, unknown>> {
  fetchPage: (cursor: string | null, pageSize: number) => Promise<{
    docs: PaginatedDocEntry<T>[];
    nextCursor: string | null;
  }>;
}

export async function collectAllPages<T = Record<string, unknown>>(
  runner: PaginatedQueryRunner<T>,
  pageSize = FIRESTORE_PAGE_SIZE,
  maxSafetyPages = 100
): Promise<PaginatedDocEntry<T>[]> {
  const safePageSize = Math.max(1, Math.min(500, Math.floor(pageSize)));
  const seen = new Map<string, PaginatedDocEntry<T>>();
  let cursor: string | null = null;
  for (let page = 0; page < maxSafetyPages; page += 1) {
    const res = await runner.fetchPage(cursor, safePageSize);
    for (const d of res.docs) {
      if (!seen.has(d.id)) {
        seen.set(d.id, d);
      }
    }
    if (!res.nextCursor || res.nextCursor === cursor || res.docs.length < safePageSize) {
      break;
    }
    cursor = res.nextCursor;
  }
  return Array.from(seen.values());
}

async function fetchAllDocsPaginated(
  colRef: CollectionReference<DocumentData>,
  constraints: QueryConstraint[] = [],
  pageSize = FIRESTORE_PAGE_SIZE,
  maxSafetyPages = 200
): Promise<QueryDocumentSnapshot<DocumentData>[]> {
  const safePageSize = Math.max(1, Math.min(500, Math.floor(pageSize)));
  const seen = new Map<string, QueryDocumentSnapshot<DocumentData>>();
  let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;

  for (let page = 0; page < maxSafetyPages; page += 1) {
    const q: Query<DocumentData> = lastDoc
      ? query(
          colRef,
          ...constraints,
          orderBy(documentId()),
          startAfter(lastDoc),
          limit(safePageSize)
        )
      : query(colRef, ...constraints, orderBy(documentId()), limit(safePageSize));
    const snap: QuerySnapshot<DocumentData> = await getDocs(q);
    for (const d of snap.docs) {
      if (!seen.has(d.id)) {
        seen.set(d.id, d);
      }
    }
    if (snap.docs.length < safePageSize) break;
    lastDoc = snap.docs[snap.docs.length - 1] ?? null;
    if (!lastDoc) break;
  }

  return Array.from(seen.values());
}

/**
 * Paginated reader strictly scoped inside `users/{uid}/...` that merges documents
 * matching `ownerId == uid` and safely recovers legacy documents inside the same
 * user subtree that omit the `ownerId` field (never accepts a foreign ownerId).
 */
async function fetchAllOwnerDocsWithLegacyFallback(
  colRef: CollectionReference<DocumentData>,
  uid: string,
  pageSize = FIRESTORE_PAGE_SIZE,
  allowLegacyUnfilteredFallback = true
): Promise<QueryDocumentSnapshot<DocumentData>[]> {
  const byId = new Map<string, QueryDocumentSnapshot<DocumentData>>();
  let ownerError: unknown = null;

  try {
    const ownerDocs = await fetchAllDocsPaginated(
      colRef,
      [where('ownerId', '==', uid)],
      pageSize
    );
    for (const d of ownerDocs) {
      byId.set(d.id, d);
    }
  } catch (err) {
    ownerError = err;
  }

  if (!allowLegacyUnfilteredFallback) {
    if (ownerError) {
      throw ownerError;
    }
    return Array.from(byId.values());
  }

  // Always merge unfiltered inside users/{uid}/... when allowed by rules so legacy
  // docs omitting `ownerId` are never skipped when owned docs also exist.

  try {
    const allDocs = await fetchAllDocsPaginated(colRef, [], pageSize);
    for (const d of allDocs) {
      const data = d.data() as Record<string, unknown>;
      if (data.ownerId === undefined || data.ownerId === uid) {
        if (!byId.has(d.id)) {
          byId.set(d.id, d);
        }
      }
    }
    return Array.from(byId.values());
  } catch (unfilteredErr) {
    if (byId.size > 0) {
      return Array.from(byId.values());
    }
    if (ownerError) {
      throw ownerError;
    }
    if (isFirestorePermissionError(unfilteredErr)) {
      return Array.from(byId.values());
    }
    throw unfilteredErr;
  }
}

export interface DeleteProjectResult {
  projectId: string;
  existedInFirestore?: boolean;
  deletedVersions: number;
  deletedResearch: number;
  deletedProjectDoc: boolean;
  partialFailure: boolean;
  ownerMismatch?: boolean;
  permissionDenied?: boolean;
  errors: string[];
}

function toIsoString(ts: unknown): string {
  if (ts instanceof Timestamp) {
    return ts.toDate().toISOString();
  }
  if (
    ts &&
    typeof ts === 'object' &&
    'toDate' in ts &&
    typeof (ts as { toDate: () => Date }).toDate === 'function'
  ) {
    return (ts as { toDate: () => Date }).toDate().toISOString();
  }
  if (typeof ts === 'string' && ts.trim()) {
    return ts;
  }
  return new Date().toISOString();
}

function sanitizeFirestoreId(raw: string, fallbackPrefix = 'doc'): string {
  const clean = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_\-]+/g, '_')
    .slice(0, 128);
  return clean || `${fallbackPrefix}_${Date.now()}`;
}

function makeDocId(prefix: string): string {
  const ts = String(Date.now()).padStart(14, '0');
  const rand =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
  return `${prefix}_${ts}_${rand}`;
}

export function providerDocId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return slug || 'custom_provider';
}

export async function ensureUserWorkspaceInitialized(
  user: User
): Promise<UserWorkspaceInitProfile> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      const initialSettings: Partial<StudioSettings> = {
        freeModeOnly: true,
        researchModeDefault: 'auto',
        autoSaveEnabled: true,
        autoSaveDelayMs: 1200,
      };
      await setDoc(ref, {
        ownerId: user.uid,
        email: (user.email || '').slice(0, 254),
        displayName: (user.displayName || '').slice(0, 120),
        selectedProvider: '',
        lastActiveProjectId: '',
        lastActiveProjectPath: '',
        settings: initialSettings,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return {
        selectedProvider: '',
        lastActiveProjectId: '',
        lastActiveProjectPath: '',
        settings: initialSettings,
        isNewUser: true,
      };
    }
    const data = snap.data() || {};
    return {
      selectedProvider:
        typeof data.selectedProvider === 'string' ? data.selectedProvider : '',
      lastActiveProjectId:
        typeof data.lastActiveProjectId === 'string' ? data.lastActiveProjectId : '',
      lastActiveProjectPath:
        typeof data.lastActiveProjectPath === 'string' ? data.lastActiveProjectPath : '',
      settings:
        data.settings && typeof data.settings === 'object'
          ? (data.settings as Partial<StudioSettings>)
          : {},
      isNewUser: false,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function ensureUserProfile(
  user: User
): Promise<{ selectedProvider: string }> {
  const init = await ensureUserWorkspaceInitialized(user);
  return { selectedProvider: init.selectedProvider };
}

export async function saveSelectedProviderPref(
  uid: string,
  selectedProvider: string
): Promise<void> {
  const path = `users/${uid}`;
  try {
    await updateDoc(doc(db, 'users', uid), {
      selectedProvider: selectedProvider.slice(0, 80),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function saveUserWorkspacePrefs(
  uid: string,
  patch: {
    selectedProvider?: string;
    lastActiveProjectId?: string;
    lastActiveProjectPath?: string;
    settings?: Partial<StudioSettings>;
  }
): Promise<void> {
  const path = `users/${uid}`;
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (patch.selectedProvider !== undefined) {
    payload.selectedProvider = patch.selectedProvider.slice(0, 80);
  }
  if (patch.lastActiveProjectId !== undefined) {
    payload.lastActiveProjectId = patch.lastActiveProjectId.slice(0, 128);
  }
  if (patch.lastActiveProjectPath !== undefined) {
    payload.lastActiveProjectPath = patch.lastActiveProjectPath.slice(0, 500);
  }
  if (patch.settings !== undefined) {
    const cleanSettings: Record<string, unknown> = {};
    if (typeof patch.settings.freeModeOnly === 'boolean') {
      cleanSettings.freeModeOnly = patch.settings.freeModeOnly;
    }
    if (typeof patch.settings.defaultMaxRounds === 'number') {
      cleanSettings.defaultMaxRounds = Math.max(1, Math.min(5, Math.round(patch.settings.defaultMaxRounds)));
    }
    if (typeof patch.settings.defaultMaxConcurrentAgents === 'number') {
      cleanSettings.defaultMaxConcurrentAgents = Math.max(1, Math.min(32, Math.round(patch.settings.defaultMaxConcurrentAgents)));
    }
    if (typeof patch.settings.defaultAgentTimeoutSec === 'number') {
      cleanSettings.defaultAgentTimeoutSec = Math.max(15, Math.min(180, Math.round(patch.settings.defaultAgentTimeoutSec)));
    }
    if (typeof patch.settings.maxCallsPerRun === 'number') {
      cleanSettings.maxCallsPerRun = Math.max(2, Math.min(250, Math.round(patch.settings.maxCallsPerRun)));
    }
    if (patch.settings.researchModeDefault) {
      cleanSettings.researchModeDefault = patch.settings.researchModeDefault;
    }
    if (typeof patch.settings.autoSaveEnabled === 'boolean') {
      cleanSettings.autoSaveEnabled = patch.settings.autoSaveEnabled;
    }
    if (typeof patch.settings.autoSaveDelayMs === 'number') {
      cleanSettings.autoSaveDelayMs = Math.max(1000, Math.min(30000, Math.round(patch.settings.autoSaveDelayMs)));
    }
    if (Array.isArray(patch.settings.favoriteModels)) {
      cleanSettings.favoriteModels = patch.settings.favoriteModels
        .slice(0, 100)
        .map((m) => String(m).slice(0, 240));
    }
    payload.settings = cleanSettings;
  }
  try {
    await updateDoc(doc(db, 'users', uid), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function listUserConversations(
  uid: string
): Promise<Conversation[]> {
  const path = `users/${uid}/conversations`;
  try {
    const docs = await fetchAllOwnerDocsWithLegacyFallback(
      collection(db, 'users', uid, 'conversations'),
      uid,
      FIRESTORE_PAGE_SIZE
    );
    const items: Conversation[] = docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        title: String(data.title || 'Nueva conversación'),
        ...(typeof data.projectId === 'string' && data.projectId
          ? { projectId: data.projectId }
          : {}),
        ...(typeof data.customInstructions === 'string' && data.customInstructions
          ? { customInstructions: data.customInstructions }
          : {}),
        ...(typeof data.summary === 'string' && data.summary
          ? { summary: data.summary }
          : {}),
        archived: Boolean(data.archived),
        deletedAt: typeof data.deletedAt === 'string' ? data.deletedAt : null,
        created_at: toIsoString(data.createdAt),
        updated_at: toIsoString(data.updatedAt),
        message_count: Number(data.messageCount || 0),
      };
    });
    return items.sort((a, b) => {
      const cmp = b.updated_at.localeCompare(a.updated_at);
      return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function createUserConversation(
  uid: string,
  title = 'Nueva conversación',
  options?: { projectId?: string; customInstructions?: string }
): Promise<Conversation> {
  const id = makeDocId('conv');
  const path = `users/${uid}/conversations/${id}`;
  const cleanTitle = (title || 'Nueva conversación').trim().slice(0, 120);
  try {
    await setDoc(doc(db, 'users', uid, 'conversations', id), {
      ownerId: uid,
      title: cleanTitle || 'Nueva conversación',
      ...(options?.projectId ? { projectId: options.projectId.slice(0, 128) } : {}),
      ...(options?.customInstructions
        ? { customInstructions: options.customInstructions.slice(0, 8000) }
        : {}),
      archived: false,
      deletedAt: null,
      messageCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    const now = new Date().toISOString();
    return {
      id,
      title: cleanTitle || 'Nueva conversación',
      ...(options?.projectId ? { projectId: options.projectId } : {}),
      ...(options?.customInstructions
        ? { customInstructions: options.customInstructions }
        : {}),
      archived: false,
      deletedAt: null,
      created_at: now,
      updated_at: now,
      message_count: 0,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function renameUserConversation(
  uid: string,
  conversationId: string,
  newTitle: string
): Promise<void> {
  const cleanTitle = newTitle.trim().slice(0, 120);
  if (!cleanTitle) {
    throw new Error('El título de la conversación no puede estar vacío.');
  }
  const path = `users/${uid}/conversations/${conversationId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'conversations', conversationId), {
      title: cleanTitle,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateUserConversation(
  uid: string,
  conversationId: string,
  patch: {
    title?: string;
    projectId?: string;
    customInstructions?: string;
    summary?: string;
    archived?: boolean;
    deletedAt?: string | null;
    expectedUpdatedAt?: string;
  }
): Promise<void> {
  const path = `users/${uid}/conversations/${conversationId}`;
  const ref = doc(db, 'users', uid, 'conversations', conversationId);
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (patch.title !== undefined && patch.title.trim()) {
    payload.title = patch.title.trim().slice(0, 120);
  }
  if (patch.projectId !== undefined) {
    payload.projectId = patch.projectId.slice(0, 128);
  }
  if (patch.customInstructions !== undefined) {
    payload.customInstructions = patch.customInstructions.slice(0, 8000);
  }
  if (patch.summary !== undefined) {
    payload.summary = patch.summary.slice(0, 12000);
  }
  if (patch.archived !== undefined) {
    payload.archived = Boolean(patch.archived);
  }
  if (patch.deletedAt !== undefined) {
    payload.deletedAt = patch.deletedAt ? patch.deletedAt.slice(0, 64) : null;
  }
  try {
    if (patch.expectedUpdatedAt) {
      const snap = await getDoc(ref);
      if (snap.exists()) {
        const remoteIso = toIsoString(snap.data().updatedAt);
        const expectedMs = Date.parse(patch.expectedUpdatedAt);
        const remoteMs = Date.parse(remoteIso);
        if (Number.isFinite(expectedMs) && Number.isFinite(remoteMs) && remoteMs > expectedMs + 1000) {
          throw new Error(
            'CONFLICT: La conversación fue modificada más recientemente en otro dispositivo. Recarga antes de sobrescribir.'
          );
        }
      }
    }
    await updateDoc(ref, payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteUserConversation(
  uid: string,
  conversationId: string
): Promise<void> {
  const msgsPath = `users/${uid}/conversations/${conversationId}/messages`;
  try {
    while (true) {
      const q = query(
        collection(db, 'users', uid, 'conversations', conversationId, 'messages'),
        where('ownerId', '==', uid),
        limit(200)
      );
      const snap = await getDocs(q);
      if (snap.empty) break;
      const batch = writeBatch(db);
      for (const m of snap.docs) {
        batch.delete(m.ref);
      }
      await batch.commit();
      if (snap.size < 200) break;
    }
    await deleteDoc(doc(db, 'users', uid, 'conversations', conversationId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, msgsPath);
  }
}

export async function listConversationMessages(
  uid: string,
  conversationId: string
): Promise<ChatMessage[]> {
  const path = `users/${uid}/conversations/${conversationId}/messages`;
  try {
    const docs = await fetchAllOwnerDocsWithLegacyFallback(
      collection(db, 'users', uid, 'conversations', conversationId, 'messages'),
      uid,
      FIRESTORE_PAGE_SIZE,
      false
    );
    const list: ChatMessage[] = docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        conversation_id: conversationId,
        role: data.role === 'assistant' ? 'assistant' : 'user',
        content: String(data.content || ''),
        provider: String(data.provider || ''),
        model: String(data.model || ''),
        created_at: toIsoString(data.createdAt),
        ...(Array.isArray(data.attachments) && data.attachments.length > 0
          ? { attachments: data.attachments as UploadedAttachment[] }
          : {}),
        ...(Array.isArray(data.citations) && data.citations.length > 0
          ? { citations: data.citations as ResearchCitation[] }
          : {}),
        ...(typeof data.researchPlan === 'string' && data.researchPlan
          ? { researchPlan: data.researchPlan }
          : {}),
        ...(typeof data.researchMode === 'string'
          ? { researchMode: data.researchMode as ResearchUserMode }
          : {}),
      };
    });
    return list.sort((a, b) => a.id.localeCompare(b.id));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

function compactAttachmentsForFirestore(
  attachments?: UploadedAttachment[]
): UploadedAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.slice(0, 10).map((a) => ({
    id: String(a.id).slice(0, 80),
    filename: String(a.filename).slice(0, 200),
    size: Number(a.size || 0),
    sha256: String(a.sha256 || '').slice(0, 64),
    formatId: String(a.formatId || 'unknown').slice(0, 64),
    formatName: String(a.formatName || '').slice(0, 120),
    category: String(a.category || 'other').slice(0, 64),
    categoryName: String(a.categoryName || '').slice(0, 120),
    mimeType: String(a.mimeType || '').slice(0, 120),
    detectionMethod: a.detectionMethod,
    supportedLevel: a.supportedLevel,
    validationStatus: a.validationStatus,
    warnings: (a.warnings || []).slice(0, 5).map((w) => String(w).slice(0, 200)),
    errors: (a.errors || []).slice(0, 5).map((e) => String(e).slice(0, 200)),
    metadata: {},
    extractedPreview: String(a.extractedPreview || '').slice(0, 600),
    extractedLength: Number(a.extractedLength || 0),
    hasInlineImage: Boolean(a.hasInlineImage),
  }));
}

function compactCitationsForFirestore(
  citations?: ResearchCitation[]
): Array<Record<string, unknown>> | undefined {
  if (!citations || citations.length === 0) return undefined;
  return citations.slice(0, 25).map((c, idx) => ({
    id: String(c.id || `S${idx + 1}`).slice(0, 32),
    title: String(c.title || c.url || 'Fuente').slice(0, 200),
    url: String(c.url || '').slice(0, 500),
    engine: String(c.engine || 'web').slice(0, 40),
    fetchedAt: String(c.fetchedAt || new Date().toISOString()).slice(0, 64),
    snippet: String(c.snippet || '').slice(0, 400),
    ...(c.publishedAt ? { publishedAt: String(c.publishedAt).slice(0, 64) } : {}),
    ...(c.domain ? { domain: String(c.domain).slice(0, 120) } : {}),
    authoritative: Boolean(c.authoritative),
    isStale: Boolean(c.isStale),
  }));
}

export async function addUserMessage(
  uid: string,
  conversationId: string,
  input: {
    role: 'user' | 'assistant';
    content: string;
    provider?: string;
    model?: string;
    attachments?: UploadedAttachment[];
    citations?: ResearchCitation[];
    researchPlan?: string;
    researchMode?: ResearchUserMode;
  },
  autoTitle?: string
): Promise<ChatMessage> {
  const msgId = makeDocId('msg');
  const path = `users/${uid}/conversations/${conversationId}/messages/${msgId}`;
  const compactAttachments = compactAttachmentsForFirestore(input.attachments);
  const compactCitations = compactCitationsForFirestore(input.citations);
  try {
    const batch = writeBatch(db);
    const msgRef = doc(
      db,
      'users',
      uid,
      'conversations',
      conversationId,
      'messages',
      msgId
    );
    batch.set(msgRef, {
      ownerId: uid,
      conversationId,
      role: input.role,
      content: input.content.slice(0, 200000),
      provider: (input.provider || '').slice(0, 80),
      model: (input.model || '').slice(0, 160),
      ...(compactAttachments ? { attachments: compactAttachments } : {}),
      ...(compactCitations ? { citations: compactCitations } : {}),
      ...(input.researchPlan
        ? { researchPlan: String(input.researchPlan).slice(0, 120) }
        : {}),
      ...(input.researchMode ? { researchMode: input.researchMode } : {}),
      createdAt: serverTimestamp(),
    });

    const convRef = doc(db, 'users', uid, 'conversations', conversationId);
    batch.update(convRef, {
      messageCount: increment(1),
      updatedAt: serverTimestamp(),
      ...(autoTitle ? { title: autoTitle.slice(0, 120) } : {}),
    });

    await batch.commit();
    return {
      id: msgId,
      conversation_id: conversationId,
      role: input.role,
      content: input.content,
      provider: input.provider || '',
      model: input.model || '',
      created_at: new Date().toISOString(),
      ...(compactAttachments ? { attachments: compactAttachments } : {}),
      ...(input.citations ? { citations: input.citations } : {}),
      ...(input.researchPlan ? { researchPlan: input.researchPlan } : {}),
      ...(input.researchMode ? { researchMode: input.researchMode } : {}),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function listUserProjects(uid: string): Promise<ProjectRecord[]> {
  const path = `users/${uid}/projects`;
  try {
    const docs = await fetchAllOwnerDocsWithLegacyFallback(
      collection(db, 'users', uid, 'projects'),
      uid,
      FIRESTORE_PAGE_SIZE
    );
    return docs.map((d) => {
      const data = d.data();
      return {
        projectId: String(data.projectId || d.id),
        ownerUid: uid,
        name: String(data.name || d.id),
        path: String(data.path || ''),
        description: String(data.description || ''),
        goal: String(data.goal || ''),
        projectType: (data.projectType || 'web') as ProjectRecord['projectType'],
        techStack: Array.isArray(data.techStack) ? data.techStack.map(String) : [],
        customInstructions: String(data.customInstructions || ''),
        status: (data.status || 'Nuevo') as ProjectRecord['status'],
        archived: Boolean(data.archived),
        deletedAt: typeof data.deletedAt === 'string' ? data.deletedAt : null,
        createdAt: toIsoString(data.createdAt),
        updatedAt: toIsoString(data.updatedAt),
        lastActivityAt: toIsoString(data.updatedAt),
        lastSavedAt: toIsoString(data.updatedAt),
        versionCount: Number(data.versionCount || 0),
        errorCount: Number(data.errorCount || 0),
        ...(typeof data.lastAgentAction === 'string'
          ? { lastAgentAction: data.lastAgentAction }
          : {}),
        ...(typeof data.lastError === 'string' ? { lastError: data.lastError } : {}),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function upsertUserProject(
  uid: string,
  project: ProjectRecord,
  options?: { expectedUpdatedAt?: string }
): Promise<void> {
  const projectId = sanitizeFirestoreId(project.projectId, 'proj');
  const path = `users/${uid}/projects/${projectId}`;
  const ref = doc(db, 'users', uid, 'projects', projectId);
  try {
    const snap = await getDoc(ref);
    const techStack = (project.techStack || [])
      .slice(0, 20)
      .map((t) => String(t).slice(0, 40));
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        projectId,
        name: (project.name || 'Proyecto').slice(0, 120),
        path: (project.path || '').slice(0, 500),
        description: (project.description || '').slice(0, 2000),
        goal: (project.goal || '').slice(0, 2000),
        projectType: project.projectType || 'web',
        techStack,
        customInstructions: (project.customInstructions || '').slice(0, 12000),
        status: project.status || 'Nuevo',
        archived: Boolean(project.archived),
        deletedAt: project.deletedAt ? String(project.deletedAt).slice(0, 64) : null,
        versionCount: Math.max(0, Math.min(10000, Math.round(project.versionCount || 0))),
        errorCount: Math.max(0, Math.min(100000, Math.round(project.errorCount || 0))),
        ...(project.lastAgentAction
          ? { lastAgentAction: project.lastAgentAction.slice(0, 240) }
          : {}),
        ...(project.lastError
          ? { lastError: project.lastError.slice(0, 500) }
          : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const existingData = snap.data();
      if (existingData?.ownerId && existingData.ownerId !== uid) {
        throw new Error(
          'Acceso denegado: este proyecto en Firestore pertenece a otro usuario.'
        );
      }
      if (options?.expectedUpdatedAt) {
        const remoteIso = toIsoString(existingData?.updatedAt);
        const expectedMs = Date.parse(options.expectedUpdatedAt);
        const remoteMs = Date.parse(remoteIso);
        if (Number.isFinite(expectedMs) && Number.isFinite(remoteMs) && remoteMs > expectedMs + 1000) {
          throw new Error(
            'CONFLICT: El proyecto fue actualizado más recientemente en otro dispositivo. Sincroniza antes de sobrescribir.'
          );
        }
      }
      // Strictly matches firestore.rules update group 1:
      // ['name','description','goal','projectType','techStack','customInstructions','status','archived','deletedAt','updatedAt']
      await updateDoc(ref, {
        name: (project.name || 'Proyecto').slice(0, 120),
        description: (project.description || '').slice(0, 2000),
        goal: (project.goal || '').slice(0, 2000),
        projectType: project.projectType || 'web',
        techStack,
        customInstructions: (project.customInstructions || '').slice(0, 12000),
        status: project.status || 'Nuevo',
        archived: Boolean(project.archived),
        deletedAt: project.deletedAt ? String(project.deletedAt).slice(0, 64) : null,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function updateUserProjectVersionStats(
  uid: string,
  projectId: string,
  versionCount: number,
  lastAgentAction?: string
): Promise<void> {
  const cleanPid = sanitizeFirestoreId(projectId, 'proj');
  const path = `users/${uid}/projects/${cleanPid}`;
  const ref = doc(db, 'users', uid, 'projects', cleanPid);
  try {
    // Strictly matches firestore.rules update group 2: ['versionCount', 'lastAgentAction', 'updatedAt']
    await updateDoc(ref, {
      versionCount: Math.max(0, Math.min(10000, Math.round(versionCount || 0))),
      ...(lastAgentAction ? { lastAgentAction: lastAgentAction.slice(0, 240) } : {}),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function listUserProjectVersions(
  uid: string,
  projectId: string
): Promise<ProjectVersionSnapshot[]> {
  const cleanPid = sanitizeFirestoreId(projectId, 'proj');
  const path = `users/${uid}/projects/${cleanPid}/versions`;
  try {
    const docs = await fetchAllOwnerDocsWithLegacyFallback(
      collection(db, 'users', uid, 'projects', cleanPid, 'versions'),
      uid,
      FIRESTORE_PAGE_SIZE
    );
    return docs
      .map((d) => {
        const data = d.data();
        return {
          versionId: String(data.versionId || d.id),
          projectId: cleanPid,
          versionNumber: Number(data.versionNumber || 1),
          label: String(data.label || d.id),
          summary: String(data.summary || ''),
          actorName: String(data.actorName || 'Usuario'),
          trigger: (data.trigger || 'manual') as ProjectVersionSnapshot['trigger'],
          fileCount: Number(data.fileCount || 0),
          files: [],
          createdAt: toIsoString(data.createdAt),
        };
      })
      .sort((a, b) => b.versionNumber - a.versionNumber);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listUserProjectResearch(
  uid: string,
  projectId: string
): Promise<ProjectResearchItem[]> {
  const cleanPid = sanitizeFirestoreId(projectId, 'proj');
  const path = `users/${uid}/projects/${cleanPid}/research`;
  try {
    const docs = await fetchAllOwnerDocsWithLegacyFallback(
      collection(db, 'users', uid, 'projects', cleanPid, 'research'),
      uid,
      FIRESTORE_PAGE_SIZE
    );
    return docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          projectId: cleanPid,
          ownerUid: uid,
          query: String(data.query || 'Investigación'),
          plan: String(data.plan || 'quick_web'),
          enginesUsed: Array.isArray(data.enginesUsed) ? data.enginesUsed.map(String) : [],
          findingsMarkdown: String(data.findingsMarkdown || ''),
          citations: Array.isArray(data.citations) ? (data.citations as ResearchCitation[]) : [],
          contradictions: [],
          staleWarnings: Array.isArray(data.staleWarnings) ? data.staleWarnings.map(String) : [],
          createdAt: toIsoString(data.createdAt),
          updatedAt: toIsoString(data.updatedAt || data.createdAt),
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function deleteUserProject(
  uid: string,
  projectId: string
): Promise<DeleteProjectResult> {
  const cleanPid = sanitizeFirestoreId(projectId, 'proj');
  const result: DeleteProjectResult = {
    projectId: cleanPid,
    existedInFirestore: false,
    deletedVersions: 0,
    deletedResearch: 0,
    deletedProjectDoc: false,
    partialFailure: false,
    errors: [],
  };

  const isPermError = (err: unknown): boolean => {
    const msg = err instanceof Error ? err.message : String(err);
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    return (
      code.includes('permission-denied') ||
      msg.toLowerCase().includes('permission-denied') ||
      msg.toLowerCase().includes('insufficient permissions')
    );
  };

  const projectRef = doc(db, 'users', uid, 'projects', cleanPid);
  try {
    const snap = await getDoc(projectRef);
    if (snap.exists()) {
      result.existedInFirestore = true;
      const data = snap.data();
      if (data?.ownerId && data.ownerId !== uid) {
        result.partialFailure = true;
        result.ownerMismatch = true;
        result.permissionDenied = true;
        result.errors.push('project: El documento pertenece a otro UID.');
        return result;
      }
    }
  } catch (err) {
    result.partialFailure = true;
    if (isPermError(err)) result.permissionDenied = true;
    result.errors.push(
      `project_check: ${err instanceof Error ? err.message : String(err)}`
    );
    return result;
  }

  const deleteSubcollection = async (
    subName: 'versions' | 'research'
  ): Promise<number> => {
    let deleted = 0;
    const colRef = collection(db, 'users', uid, 'projects', cleanPid, subName);
    const docs = await fetchAllOwnerDocsWithLegacyFallback(colRef, uid, FIRESTORE_PAGE_SIZE);
    for (let i = 0; i < docs.length; i += FIRESTORE_PAGE_SIZE) {
      const chunk = docs.slice(i, i + FIRESTORE_PAGE_SIZE);
      const batch = writeBatch(db);
      for (const d of chunk) {
        batch.delete(d.ref);
      }
      await batch.commit();
      deleted += chunk.length;
    }
    return deleted;
  };

  try {
    result.deletedVersions = await deleteSubcollection('versions');
  } catch (err) {
    result.partialFailure = true;
    if (isPermError(err)) result.permissionDenied = true;
    result.errors.push(
      `versions: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  try {
    result.deletedResearch = await deleteSubcollection('research');
  } catch (err) {
    result.partialFailure = true;
    if (isPermError(err)) result.permissionDenied = true;
    result.errors.push(
      `research: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (result.existedInFirestore) {
    try {
      await deleteDoc(projectRef);
      result.deletedProjectDoc = true;
    } catch (err) {
      result.partialFailure = true;
      if (isPermError(err)) result.permissionDenied = true;
      result.errors.push(
        `project: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return result;
}

export async function deleteUserProjectResearch(
  uid: string,
  projectId: string,
  researchId: string
): Promise<void> {
  const cleanPid = sanitizeFirestoreId(projectId, 'proj');
  const cleanRid = sanitizeFirestoreId(researchId, 'res');
  const path = `users/${uid}/projects/${cleanPid}/research/${cleanRid}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'projects', cleanPid, 'research', cleanRid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function recordUserProjectVersion(
  uid: string,
  version: ProjectVersionSnapshot
): Promise<void> {
  const projectId = sanitizeFirestoreId(version.projectId, 'proj');
  const versionId = sanitizeFirestoreId(version.versionId, 'ver');
  const path = `users/${uid}/projects/${projectId}/versions/${versionId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'projects', projectId, 'versions', versionId), {
      ownerId: uid,
      projectId,
      versionId,
      versionNumber: Math.max(1, Math.min(10000, Math.round(version.versionNumber || 1))),
      label: (version.label || `v${version.versionNumber}`).slice(0, 160),
      summary: (version.summary || '').slice(0, 600),
      actorName: (version.actorName || 'Usuario').slice(0, 120),
      trigger: version.trigger || 'manual',
      fileCount: Math.max(0, Math.min(5000, Math.round(version.fileCount || 0))),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function saveUserProjectResearch(
  uid: string,
  item: ProjectResearchItem
): Promise<void> {
  const projectId = sanitizeFirestoreId(item.projectId, 'proj');
  const researchId = sanitizeFirestoreId(item.id, 'res');
  const path = `users/${uid}/projects/${projectId}/research/${researchId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'projects', projectId, 'research', researchId), {
      ownerId: uid,
      projectId,
      query: (item.query || 'Investigación').slice(0, 2000),
      plan: (item.plan || 'quick_web').slice(0, 64),
      enginesUsed: (item.enginesUsed || []).slice(0, 15).map((e) => String(e).slice(0, 40)),
      findingsMarkdown: (item.findingsMarkdown || '').slice(0, 100000),
      citations: compactCitationsForFirestore(item.citations) || [],
      staleWarnings: (item.staleWarnings || []).slice(0, 20).map((w) => String(w).slice(0, 500)),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function listUserTasks(uid: string): Promise<TaskRecord[]> {
  const path = `users/${uid}/tasks`;
  try {
    const docs = await fetchAllOwnerDocsWithLegacyFallback(
      collection(db, 'users', uid, 'tasks'),
      uid,
      FIRESTORE_PAGE_SIZE
    );
    return docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        type: 'agent_task',
        title: String(data.title || 'Tarea'),
        status: (data.status || 'completed') as TaskRecord['status'],
        progress: Number(data.progress || 0),
        agentIds: [],
        dependsOn: [],
        startedAt: toIsoString(data.createdAt),
        finishedAt: toIsoString(data.updatedAt),
        resultSummary:
          typeof data.resultSummary === 'string' ? data.resultSummary : undefined,
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveUserTask(
  uid: string,
  task: Pick<TaskRecord, 'id' | 'title' | 'status' | 'progress' | 'resultSummary'> & {
    projectId?: string;
  }
): Promise<void> {
  const taskId = sanitizeFirestoreId(task.id, 'task');
  const path = `users/${uid}/tasks/${taskId}`;
  const ref = doc(db, 'users', uid, 'tasks', taskId);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        ...(task.projectId ? { projectId: sanitizeFirestoreId(task.projectId, 'proj') } : {}),
        title: (task.title || 'Tarea').slice(0, 200),
        status: task.status || 'queued',
        progress: Math.max(0, Math.min(100, Math.round(task.progress || 0))),
        ...(task.resultSummary
          ? { resultSummary: task.resultSummary.slice(0, 4000) }
          : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        status: task.status || 'queued',
        progress: Math.max(0, Math.min(100, Math.round(task.progress || 0))),
        ...(task.resultSummary
          ? { resultSummary: task.resultSummary.slice(0, 4000) }
          : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

const FIRESTORE_SECRET_PREFIX = 'enc:w1:';
const CANONICAL_APPLET_PROJECT_ID = 'gentle-scout-bc43l';

export type FirestoreSecretFormat =
  | 'empty'
  | 'enc_v3'
  | 'enc_v2'
  | 'enc_w1'
  | 'enc_v1'
  | 'enc_other'
  | 'legacy_json'
  | 'legacy_dot_cipher'
  | 'legacy_base64_blob'
  | 'plaintext';

export interface UnsealSecretResult {
  key: string;
  decrypted: boolean;
  isCiphertext: boolean;
  format: FirestoreSecretFormat;
  migratedFrom?: string;
  error?: string;
}

export interface ServerVaultStatus {
  operational?: boolean;
  locked: boolean;
  canSealNewCredentials?: boolean;
  configurationRequired?: boolean;
  configurationError?: string;
  persistent: boolean;
  durableAcrossRestarts?: boolean;
  ephemeralEnvironment?: boolean;
  keySource:
    | 'cloud_kms'
    | 'secret_manager'
    | 'env_master'
    | 'local_managed'
    | 'unconfigured'
    | 'cloud_run_managed'
    | 'env'
    | 'file'
    | 'legacy_migrated'
    | 'ephemeral_test'
    | 'vitest_ephemeral'
    | 'zk_vault'
    | 'locked';
  activeKeyId?: string;
  keyIdPrefix?: string;
  format?: 'enc_v3' | 'enc_v2';
  externalKmsOrSecretManager?: boolean;
  kmsConfigured?: boolean;
  secretManagerConfigured?: boolean;
  legacyRecoveryKeysLoaded?: number;
  historicalReadOnlyKeysLoaded?: number;
  previousKeysLoaded?: number;
  zkVaultUnlocked?: boolean;
  zkVaultKeyId?: string;
  recommendation?: string;
  baseDir?: string;
  vaultPath?: string;
  errorCode?: string;
  reason?: string;
  warning?: string;
  error?: string;
}

export type CredentialSystemStatus = ServerVaultStatus;

export async function fetchServerVaultStatus(): Promise<ServerVaultStatus> {
  const res = await apiFetch('/api/credentials/status');
  return readJsonResponse<ServerVaultStatus>(
    res,
    'No se pudo consultar el estado del servicio de credenciales.'
  );
}

export const fetchCredentialSystemStatus = fetchServerVaultStatus;

export async function sealSecretsViaServerVault(input: {
  providerName?: string;
  secret?: string;
  backupSecrets?: string[];
}): Promise<{
  format: 'enc_v3' | 'enc_v2';
  verified: boolean;
  sealed: string;
  sealedBackups: string[];
  migrated?: boolean;
  legacyPendingRecovery?: boolean;
  keyId?: string;
}> {
  const res = await apiFetch('/api/credentials/seal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await readJsonResponse<{
    format?: string;
    verified?: boolean;
    sealed?: string;
    backupSealed?: string[];
    sealedBackups?: string[];
    migrated?: boolean;
    legacyPendingRecovery?: boolean;
    keyId?: string;
  }>(res, 'El servicio de credenciales no pudo sellar la credencial en formato enc:v3.');
  if (!data.verified || (data.format !== 'enc_v3' && data.format !== 'enc_v2')) {
    throw new Error('Verificación round-trip fallida al sellar credencial.');
  }
  const rawBackupList = Array.isArray(data.backupSealed)
    ? data.backupSealed
    : Array.isArray(data.sealedBackups)
      ? data.sealedBackups
      : [];
  return {
    format: data.format === 'enc_v2' ? 'enc_v2' : 'enc_v3',
    verified: true,
    sealed: String(data.sealed || ''),
    sealedBackups: rawBackupList.map((s) => String(s || '')),
    migrated: Boolean(data.migrated),
    legacyPendingRecovery: Boolean(data.legacyPendingRecovery),
    ...(data.keyId ? { keyId: data.keyId } : {}),
  };
}

export const sealSecretsViaCredentialService = sealSecretsViaServerVault;

const KNOWN_PLAIN_KEY_PREFIXES = [
  'sk-',
  'gsk_',
  'AIza',
  'nvapi-',
  'hf_',
  'ghp_',
  'gho_',
  'github_pat_',
  'xoxb-',
  'xoxp-',
  'pk_',
  'rk_',
];

function fromAnyBase64(encoded: string): Uint8Array | null {
  const raw = String(encoded || '').trim();
  if (!raw) return null;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) return null;
  const standard = raw.replace(/-/g, '+').replace(/_/g, '/');
  const padded = standard + '==='.slice((standard.length + 3) % 4);
  try {
    if (typeof atob === 'function') {
      const bin = atob(padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(padded, 'base64'));
  } catch {
    return null;
  }
}

export function extractEncV3KeyId(rawInput?: string): string | null {
  const raw = String(rawInput || '').trim();
  if (!raw.startsWith('enc:v3:')) return null;
  const parts = raw.slice('enc:v3:'.length).split('.');
  if (parts.length !== 6) return null;
  return parts[0]?.trim() || null;
}

export function detectEncryptedSecretFormat(rawInput: string): FirestoreSecretFormat {
  const raw = String(rawInput || '').trim();
  if (!raw) return 'empty';
  if (raw.startsWith('enc:v3:')) return 'enc_v3';
  if (raw.startsWith('enc:v2:')) return 'enc_v2';
  if (raw.startsWith(FIRESTORE_SECRET_PREFIX)) return 'enc_w1';
  if (raw.startsWith('enc:v1:')) return 'enc_v1';
  if (/^enc:[a-z0-9_-]{1,16}:/i.test(raw)) return 'enc_other';

  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.iv === 'string' &&
        (typeof parsed.ct === 'string' ||
          typeof parsed.cipher === 'string' ||
          typeof parsed.ciphertext === 'string' ||
          typeof parsed.data === 'string')
      ) {
        return 'legacy_json';
      }
    } catch {
      // not JSON
    }
  }

  const dotParts = raw.split('.');
  if (dotParts.length === 2 || dotParts.length === 3) {
    const seg0 = fromAnyBase64(dotParts[0]);
    const segLast = fromAnyBase64(dotParts[dotParts.length - 1]);
    if (seg0 && segLast && (seg0.length === 12 || seg0.length === 16) && segLast.length >= 16) {
      // Exclude JWTs whose header begins with '{' (0x7b)
      if (seg0[0] !== 0x7b) {
        return 'legacy_dot_cipher';
      }
    }
  }

  if (
    raw.length >= 64 &&
    !KNOWN_PLAIN_KEY_PREFIXES.some((prefix) => raw.startsWith(prefix)) &&
    /^[A-Za-z0-9+/_-]+={0,2}$/.test(raw) &&
    (raw.endsWith('=') || /[+/]/.test(raw))
  ) {
    const decoded = fromAnyBase64(raw);
    if (decoded && decoded.length >= 48) {
      return 'legacy_base64_blob';
    }
  }

  return 'plaintext';
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  const b64 =
    typeof btoa === 'function'
      ? btoa(bin)
      : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): Uint8Array {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((encoded.length + 3) % 4);
  if (typeof atob === 'function') {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

function buildKeyMaterialCandidates(
  uid: string,
  projectIdOverride?: string
): Array<{ label: string; material: string }> {
  const currentProjectId = String(
    projectIdOverride || db?.app?.options?.projectId || 'minato-studio'
  ).trim();
  const projectCandidates = Array.from(
    new Set([currentProjectId, 'minato-studio', CANONICAL_APPLET_PROJECT_ID].filter(Boolean))
  );
  const candidates: Array<{ label: string; material: string }> = [];
  for (const pid of projectCandidates) {
    candidates.push({
      label: pid === currentProjectId ? 'canonical' : `projectId:${pid}`,
      material: `minato-fs-vault-v1:${uid}:${pid}`,
    });
  }
  const legacySalts = [
    { label: 'legacy:uid_only_v1', material: `minato-fs-vault-v1:${uid}` },
    ...projectCandidates.map((pid) => ({
      label: `legacy:raw_uid_pid:${pid}`,
      material: `${uid}:${pid}`,
    })),
    { label: 'legacy:raw_uid', material: uid },
  ];
  return [...candidates, ...legacySalts];
}

async function importAesGcmKeyFromMaterial(materialText: string): Promise<CryptoKey | null> {
  const subtle = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined;
  if (!subtle) return null;
  const material = new TextEncoder().encode(materialText);
  const digest = await subtle.digest('SHA-256', material);
  return subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function validateDecryptedPlaintext(decoded: string): string | null {
  const clean = sanitizeClientApiKey(decoded);
  if (!clean || clean.length < 4) return null;
  if (/[\u0000-\u001f\u007f\ufffd]/.test(clean)) return null;
  if (detectEncryptedSecretFormat(clean) !== 'plaintext') return null;
  return clean;
}

export async function sealFirestoreSecret(
  _uid: string,
  _rawSecret: string,
  _projectIdOverride?: string
): Promise<string> {
  throw new Error(
    'El cifrado legado enc:w1: derivado de UID/ProjectID en navegador fue deshabilitado por seguridad. Las credenciales nuevas deben sellarse mediante el servicio de credenciales del backend (/api/credentials/seal -> enc:v3).'
  );
}

async function tryDecryptWithCandidates(
  uid: string,
  iv: Uint8Array,
  cipher: Uint8Array,
  projectIdOverride?: string
): Promise<{ key: string; migratedFrom?: string } | null> {
  const subtle = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined;
  if (!subtle) return null;
  const candidates = buildKeyMaterialCandidates(uid, projectIdOverride);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  for (const cand of candidates) {
    try {
      const cryptoKey = await importAesGcmKeyFromMaterial(cand.material);
      if (!cryptoKey) continue;
      const plainBuf = await subtle.decrypt(
        { name: 'AES-GCM', iv: iv as Uint8Array<ArrayBuffer> },
        cryptoKey,
        cipher as Uint8Array<ArrayBuffer>
      );
      const valid = validateDecryptedPlaintext(decoder.decode(plainBuf));
      if (valid) {
        return {
          key: valid,
          ...(cand.label !== 'canonical' ? { migratedFrom: cand.label } : {}),
        };
      }
    } catch {
      // try next candidate derivation
    }
  }
  return null;
}

export async function unsealFirestoreSecretWithStatus(
  uid: string,
  storedSecret: string,
  options?: { projectIdOverride?: string }
): Promise<UnsealSecretResult> {
  const raw = String(storedSecret || '').trim();
  const format = detectEncryptedSecretFormat(raw);
  if (format === 'empty') {
    return { key: '', decrypted: true, isCiphertext: false, format };
  }
  if (format === 'plaintext') {
    return {
      key: sanitizeClientApiKey(raw),
      decrypted: true,
      isCiphertext: false,
      format,
    };
  }

  if (
    format === 'enc_v3' ||
    format === 'enc_v2' ||
    format === 'enc_v1' ||
    format === 'enc_other'
  ) {
    return {
      key: '',
      decrypted: false,
      isCiphertext: true,
      format,
      error:
        format === 'enc_v3' || format === 'enc_v2' || format === 'enc_v1'
          ? 'La credencial está protegida con cifrado del servidor y se descifra exclusivamente en el backend autorizado.'
          : 'Formato de credencial cifrada no compatible con WebCrypto del cliente.',
    };
  }

  const subtle = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined;
  if (!subtle) {
    return {
      key: '',
      decrypted: false,
      isCiphertext: true,
      format,
      error: 'WebCrypto no está disponible en este entorno para descifrar la credencial.',
    };
  }

  const pairs: Array<{ iv: Uint8Array; cipher: Uint8Array; mode: string }> = [];

  if (format === 'enc_w1') {
    const body = raw.slice(FIRESTORE_SECRET_PREFIX.length);
    const dotIdx = body.indexOf('.');
    if (dotIdx > 0) {
      const iv = fromBase64Url(body.slice(0, dotIdx));
      const cipher = fromBase64Url(body.slice(dotIdx + 1));
      if (iv.length >= 12 && cipher.length >= 16) {
        pairs.push({ iv, cipher, mode: 'enc:w1' });
      }
    }
  } else if (format === 'legacy_dot_cipher') {
    const parts = raw.split('.');
    if (parts.length === 2) {
      const iv = fromAnyBase64(parts[0]);
      const cipher = fromAnyBase64(parts[1]);
      if (iv && cipher) pairs.push({ iv, cipher, mode: 'legacy_dot_2' });
    } else if (parts.length === 3) {
      const iv = fromAnyBase64(parts[0]);
      const seg1 = fromAnyBase64(parts[1]);
      const seg2 = fromAnyBase64(parts[2]);
      if (iv && seg1 && seg2) {
        const combinedTagEnd = new Uint8Array(seg2.length + seg1.length);
        combinedTagEnd.set(seg2, 0);
        combinedTagEnd.set(seg1, seg2.length);
        pairs.push({ iv, cipher: combinedTagEnd, mode: 'legacy_dot_3_tag_first' });
      }
    }
  } else if (format === 'legacy_json') {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const iv = fromAnyBase64(String(parsed.iv || ''));
      const ct = fromAnyBase64(
        String(parsed.ct || parsed.cipher || parsed.ciphertext || parsed.data || '')
      );
      const tag = parsed.tag ? fromAnyBase64(String(parsed.tag)) : null;
      if (iv && ct) {
        if (tag) {
          const combined = new Uint8Array(ct.length + tag.length);
          combined.set(ct, 0);
          combined.set(tag, ct.length);
          pairs.push({ iv, cipher: combined, mode: 'legacy_json_tag' });
        } else {
          pairs.push({ iv, cipher: ct, mode: 'legacy_json' });
        }
      }
    } catch {
      // ignore invalid json
    }
  } else if (format === 'legacy_base64_blob') {
    const blob = fromAnyBase64(raw);
    if (blob) {
      if (blob.length > 28) {
        pairs.push({ iv: blob.slice(0, 12), cipher: blob.slice(12), mode: 'legacy_blob_iv12' });
      }
      if (blob.length > 32) {
        pairs.push({ iv: blob.slice(0, 16), cipher: blob.slice(16), mode: 'legacy_blob_iv16' });
      }
    }
  }

  for (const pair of pairs) {
    const res = await tryDecryptWithCandidates(
      uid,
      pair.iv,
      pair.cipher,
      options?.projectIdOverride
    );
    if (res) {
      return {
        key: res.key,
        decrypted: true,
        isCiphertext: true,
        format,
        migratedFrom: res.migratedFrom || (format !== 'enc_w1' ? pair.mode : undefined),
      };
    }
  }

  return {
    key: '',
    decrypted: false,
    isCiphertext: true,
    format,
    error:
      'No se pudo descifrar la API Key cifrada almacenada en Firestore con la clave WebCrypto actual. Verifica el proyecto Firebase o vuelve a ingresar la clave para re-cifrarla.',
  };
}

export async function unsealFirestoreSecret(
  uid: string,
  storedSecret: string
): Promise<string> {
  const res = await unsealFirestoreSecretWithStatus(uid, storedSecret);
  return res.key;
}

export interface FirestoreDocSnapshotLike {
  id: string;
  exists: boolean;
  data: Record<string, unknown> | undefined;
}

export interface FirestoreProviderOps {
  queryOwnerDocs: (uid: string) => Promise<FirestoreDocSnapshotLike[]>;
  queryAllDocs: (uid: string) => Promise<FirestoreDocSnapshotLike[]>;
  getProviderDoc: (uid: string, docId: string) => Promise<FirestoreDocSnapshotLike>;
  setProviderDoc: (uid: string, docId: string, data: Record<string, unknown>) => Promise<void>;
  updateProviderDoc: (uid: string, docId: string, data: Record<string, unknown>) => Promise<void>;
  deleteProviderDoc: (uid: string, docId: string) => Promise<void>;
  serverTimestampValue: () => unknown;
  sealSecrets?: typeof sealSecretsViaServerVault;
}

function createDefaultFirestoreProviderOps(): FirestoreProviderOps {
  return {
    queryOwnerDocs: async (uid) => {
      const docs = await fetchAllDocsPaginated(
        collection(db, 'users', uid, 'providers'),
        [where('ownerId', '==', uid)],
        FIRESTORE_PAGE_SIZE
      );
      return docs.map((d) => ({
        id: d.id,
        exists: true,
        data: d.data() as Record<string, unknown>,
      }));
    },
    queryAllDocs: async (uid) => {
      const docs = await fetchAllDocsPaginated(
        collection(db, 'users', uid, 'providers'),
        [],
        FIRESTORE_PAGE_SIZE
      );
      return docs.map((d) => ({
        id: d.id,
        exists: true,
        data: d.data() as Record<string, unknown>,
      }));
    },
    getProviderDoc: async (uid, docId) => {
      const snap = await getDoc(doc(db, 'users', uid, 'providers', docId));
      return {
        id: docId,
        exists: snap.exists(),
        data: snap.exists() ? (snap.data() as Record<string, unknown>) : undefined,
      };
    },
    setProviderDoc: async (uid, docId, data) => {
      await setDoc(doc(db, 'users', uid, 'providers', docId), data);
    },
    updateProviderDoc: async (uid, docId, data) => {
      await updateDoc(doc(db, 'users', uid, 'providers', docId), data);
    },
    deleteProviderDoc: async (uid, docId) => {
      await deleteDoc(doc(db, 'users', uid, 'providers', docId));
    },
    serverTimestampValue: () => serverTimestamp(),
    sealSecrets: sealSecretsViaServerVault,
  };
}

export const KNOWN_PROVIDER_DOC_ID_ALIASES: Record<string, string> = {
  groq: 'Groq',
  gemini: 'Gemini',
  google: 'Gemini',
  google_gemini: 'Gemini',
  'google-gemini': 'Gemini',
  gemini_ai_studio: 'Gemini AI Studio',
  'gemini-ai-studio': 'Gemini AI Studio',
  gemini_studio: 'Gemini AI Studio',
  'gemini-studio': 'Gemini AI Studio',
  google_ai_studio: 'Gemini AI Studio',
  'google-ai-studio': 'Gemini AI Studio',
  aistudio: 'Gemini AI Studio',
  openrouter: 'OpenRouter',
  'open-router': 'OpenRouter',
  open_router: 'OpenRouter',
  nvidia_nim: 'NVIDIA NIM',
  'nvidia-nim': 'NVIDIA NIM',
  nvidia: 'NVIDIA NIM',
  cohere: 'Cohere',
  pollinations: 'Pollinations',
  mistral: 'Mistral',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  anthropic: 'Anthropic',
  sambanova: 'SambaNova',
  siliconflow: 'SiliconFlow',
  scaleway: 'Scaleway',
  cerebras: 'Cerebras',
  hugging_face: 'Hugging Face',
  'hugging-face': 'Hugging Face',
  huggingface: 'Hugging Face',
  together_ai: 'Together AI',
  'together-ai': 'Together AI',
  fireworks_ai: 'Fireworks AI',
  'fireworks-ai': 'Fireworks AI',
  deepinfra: 'DeepInfra',
  hyperbolic: 'Hyperbolic',
  novita_ai: 'Novita AI',
  nebius_ai: 'Nebius AI',
  xai: 'xAI',
  perplexity: 'Perplexity',
  alibaba_qwen: 'Alibaba Qwen',
  moonshot_kimi: 'Moonshot Kimi',
};

function extractRawSecretFromRecord(data: Record<string, unknown> | undefined): string {
  if (!data || typeof data !== 'object') return '';
  const candidates = [data.key, data.apiKey, data.api_key, data.token, data.secret];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) {
      return cand.trim();
    }
  }
  return '';
}

function resolveCanonicalProviderName(
  docId: string,
  data: Record<string, unknown> | undefined
): string {
  const rawName = typeof data?.name === 'string' ? data.name.trim() : '';
  if (rawName) return rawName;
  const normalizedSlug = docId.trim().toLowerCase();
  return KNOWN_PROVIDER_DOC_ID_ALIASES[normalizedSlug] || docId;
}

function isFirestorePermissionError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('permission-denied') ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('unauthenticated')
  );
}

function isFirestoreOfflineError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('unavailable') ||
    msg.includes('offline') ||
    msg.includes('network') ||
    msg.includes('failed to get document')
  );
}

function scoreRecoveredProvider(item: StoredFirestoreProvider): number {
  let score = 0;
  if (item.key) score += 100;
  else if (item.sealedKey) score += 60;
  else if (item.decryptionError) score += 30;
  if (item.backupKeys.some((b) => Boolean(b.key || b.sealedKey))) score += 20;
  if (item.id === providerDocId(item.name)) score += 10;
  if (item.ownerIdPresent) score += 5;
  return score;
}

export async function listUserProvidersDetailed(
  uid: string,
  ops: FirestoreProviderOps = createDefaultFirestoreProviderOps()
): Promise<{
  providers: StoredFirestoreProvider[];
  diagnostics: ProviderListDiagnostics;
}> {
  const collected = new Map<
    string,
    {
      docId: string;
      data: Record<string, unknown>;
      recoveredVia: 'owner_query' | 'unfiltered_query' | 'direct_probe';
    }
  >();

  let ownerQueryFailed = false;
  let ownerQueryErrorCode: ProviderListDiagnostics['ownerQueryErrorCode'];
  let ownerErrorRaw: unknown = null;
  let unfilteredQueryFailed = false;
  let probeRecoveredCount = 0;

  // 1. Primary owner-scoped query
  try {
    const ownerDocs = await ops.queryOwnerDocs(uid);
    for (const d of ownerDocs) {
      if (!d.exists || !d.data) continue;
      if (typeof d.data.ownerId === 'string' && d.data.ownerId !== uid) continue;
      collected.set(d.id, { docId: d.id, data: d.data, recoveredVia: 'owner_query' });
    }
  } catch (err) {
    ownerQueryFailed = true;
    ownerErrorRaw = err;
    ownerQueryErrorCode = isFirestorePermissionError(err)
      ? 'permission_denied'
      : isFirestoreOfflineError(err)
        ? 'offline'
        : 'unknown';
  }

  // 2. Fallback unfiltered query for legacy docs missing ownerId
  try {
    const allDocs = await ops.queryAllDocs(uid);
    for (const d of allDocs) {
      if (!d.exists || !d.data) continue;
      if (typeof d.data.ownerId === 'string' && d.data.ownerId !== uid) continue;
      if (!collected.has(d.id)) {
        collected.set(d.id, { docId: d.id, data: d.data, recoveredVia: 'unfiltered_query' });
      }
    }
  } catch {
    unfilteredQueryFailed = true;
  }

  // 3. Direct getDoc probe for all known canonical & legacy doc IDs
  const probeIds = Object.keys(KNOWN_PROVIDER_DOC_ID_ALIASES).filter(
    (id) => !collected.has(id)
  );
  let probePermErrors = 0;
  let probeOfflineErrors = 0;
  if (probeIds.length > 0) {
    const results = await Promise.allSettled(
      probeIds.map(async (id) => {
        const snap = await ops.getProviderDoc(uid, id);
        return { id, snap };
      })
    );
    for (const res of results) {
      if (res.status === 'fulfilled') {
        const { id, snap } = res.value;
        if (!snap.exists || !snap.data) continue;
        if (typeof snap.data.ownerId === 'string' && snap.data.ownerId !== uid) continue;
        if (!collected.has(id)) {
          collected.set(id, {
            docId: id,
            data: snap.data,
            recoveredVia: 'direct_probe',
          });
          probeRecoveredCount += 1;
        }
      } else {
        if (isFirestorePermissionError(res.reason)) probePermErrors += 1;
        else if (isFirestoreOfflineError(res.reason)) probeOfflineErrors += 1;
      }
    }
  }

  const allReadsDenied =
    collected.size === 0 &&
    ownerQueryFailed &&
    ownerQueryErrorCode === 'permission_denied' &&
    unfilteredQueryFailed &&
    probePermErrors === probeIds.length;
  const allReadsOffline =
    collected.size === 0 &&
    ownerQueryFailed &&
    ownerQueryErrorCode === 'offline' &&
    unfilteredQueryFailed &&
    probeOfflineErrors > 0;

  const decodedItems: StoredFirestoreProvider[] = await Promise.all(
    Array.from(collected.values()).map(async ({ docId, data, recoveredVia }) => {
      const canonicalName = resolveCanonicalProviderName(docId, data);
      const rawPrimary = extractRawSecretFromRecord(data);
      const primaryFormat = detectEncryptedSecretFormat(rawPrimary);
      const primaryIsServerVault =
        primaryFormat === 'enc_v3' ||
        primaryFormat === 'enc_v2' ||
        primaryFormat === 'enc_v1';

      const primaryUnseal: UnsealSecretResult = primaryIsServerVault
        ? { key: '', decrypted: true, isCiphertext: true, format: primaryFormat }
        : await unsealFirestoreSecretWithStatus(uid, rawPrimary);

      const rawBackups = Array.isArray(data.backupKeys)
        ? (data.backupKeys as Array<BackupKeyEntry & Record<string, unknown>>)
        : [];
      let backupDecryptFailures = 0;
      let backupNeedsMigration = false;
      let backupHasLegacyServer = false;
      const unsealedBackups: BackupKeyEntry[] = await Promise.all(
        rawBackups.map(async (b) => {
          const rawB = extractRawSecretFromRecord(b);
          const bFmt = detectEncryptedSecretFormat(rawB);
          if (bFmt === 'enc_v3' || bFmt === 'enc_v2' || bFmt === 'enc_v1') {
            if (bFmt === 'enc_v2' || bFmt === 'enc_v1') {
              backupHasLegacyServer = true;
            }
            return {
              ...b,
              key: '',
              sealedKey: rawB,
            };
          }
          const bRes = await unsealFirestoreSecretWithStatus(uid, rawB);
          if (!bRes.decrypted && bRes.isCiphertext) {
            backupDecryptFailures += 1;
            return {
              ...b,
              key: '',
              ...(rawB ? { sealedKey: rawB } : {}),
            };
          } else if (bRes.decrypted && bRes.key) {
            backupNeedsMigration = true;
          }
          return {
            ...b,
            key: bRes.key,
          };
        })
      );

      const primaryNeedsMigration = Boolean(
        !primaryIsServerVault && primaryUnseal.decrypted && primaryUnseal.key
      );
      const decryptionError =
        (!primaryIsServerVault && !primaryUnseal.decrypted && primaryUnseal.isCiphertext) ||
        backupDecryptFailures > 0;
      const configurationIssue =
        !primaryIsServerVault && !primaryUnseal.decrypted && primaryUnseal.isCiphertext
          ? primaryUnseal.error ||
            'Error de descifrado AES-GCM en la API Key almacenada en Firestore.'
          : backupDecryptFailures > 0
            ? `No se pudieron descifrar ${backupDecryptFailures} clave(s) de respaldo en Firestore.`
            : undefined;

      const backupIsServerVault = unsealedBackups.some((b) => Boolean(b.sealedKey));
      const recoveryStatus: ProviderRecoveryStatus = decryptionError
        ? 'encrypted_unreadable'
        : primaryIsServerVault
          ? 'encrypted_server_vault'
          : primaryUnseal.key
            ? 'decrypted'
            : unsealedBackups.some((b) => Boolean(b.key || b.sealedKey))
              ? backupIsServerVault
                ? 'encrypted_server_vault'
                : 'decrypted'
              : 'empty';

      const primaryIsLegacyServer =
        primaryFormat === 'enc_v2' || primaryFormat === 'enc_v1';
      return {
        id: docId,
        sourceDocId: docId,
        recoveredVia,
        ownerIdPresent: typeof data.ownerId === 'string' && data.ownerId === uid,
        name: canonicalName,
        type: (data.type || 'auto') as ProviderType,
        url: String(data.url || ''),
        model: String(data.model || ''),
        key: primaryUnseal.key,
        ...(primaryIsServerVault ? { sealedKey: rawPrimary } : {}),
        ...(rawPrimary && decryptionError ? { rawEncryptedKey: rawPrimary } : {}),
        hasKey: Boolean(
          primaryIsServerVault ||
            primaryUnseal.key ||
            primaryUnseal.isCiphertext ||
            unsealedBackups.some((b) => Boolean(b.key || b.sealedKey))
        ),
        backupKeys: sanitizeBackupKeys(unsealedBackups, primaryUnseal.key),
        enabled: data.enabled !== false,
        priority: Number(data.priority || 100),
        legacyFormat: primaryFormat,
        recoveryStatus,
        ...(primaryNeedsMigration || backupNeedsMigration
          ? { needsMigrationToV2: true }
          : {}),
        ...(primaryIsLegacyServer || backupHasLegacyServer
          ? { needsLegacyUpgrade: true }
          : {}),
        ...(decryptionError ? { decryptionError: true } : {}),
        ...(configurationIssue ? { configurationIssue } : {}),
      };
    })
  );

  // Deduplicate duplicate provider documents without modifying Firestore originals
  const dedupedByName = new Map<string, StoredFirestoreProvider>();
  for (const item of decodedItems) {
    const key = item.name.trim().toLowerCase();
    const existing = dedupedByName.get(key);
    if (!existing) {
      dedupedByName.set(key, item);
      continue;
    }
    const existingScore = scoreRecoveredProvider(existing);
    const candidateScore = scoreRecoveredProvider(item);
    const winner = candidateScore > existingScore ? item : existing;
    const loser = candidateScore > existingScore ? existing : item;
    const combinedBackups = sanitizeBackupKeys(
      [...(winner.backupKeys || []), ...(loser.backupKeys || [])],
      winner.key
    );
    const dupIds = Array.from(
      new Set([
        ...(existing.duplicateDocIds || [existing.id]),
        ...(item.duplicateDocIds || [item.id]),
      ])
    ).filter((id) => id !== winner.id);

    dedupedByName.set(key, {
      ...winner,
      backupKeys: combinedBackups,
      hasKey: Boolean(
        winner.hasKey ||
          combinedBackups.some((b) => Boolean(b.key || b.sealedKey))
      ),
      ...(dupIds.length > 0 ? { duplicateDocIds: dupIds } : {}),
    });
  }

  const providers = Array.from(dedupedByName.values()).sort(
    (a, b) => a.priority - b.priority || a.name.localeCompare(b.name)
  );

  const diagnostics: ProviderListDiagnostics = {
    uid,
    recoveredCount: providers.length,
    docsInspected: collected.size,
    ownerQueryFailed,
    ...(ownerQueryErrorCode ? { ownerQueryErrorCode } : {}),
    unfilteredQueryFailed,
    probeRecoveredCount,
    permissionDenied: allReadsDenied,
    firebaseUnavailable: allReadsOffline,
    ...(ownerErrorRaw && collected.size === 0
      ? {
          errorMessage:
            ownerErrorRaw instanceof Error
              ? ownerErrorRaw.message
              : String(ownerErrorRaw),
        }
      : {}),
  };

  return { providers, diagnostics };
}

export async function listUserProviders(
  uid: string,
  ops?: FirestoreProviderOps
): Promise<StoredFirestoreProvider[]> {
  const path = `users/${uid}/providers`;
  const { providers, diagnostics } = await listUserProvidersDetailed(uid, ops);
  if (diagnostics.permissionDenied && providers.length === 0) {
    handleFirestoreError(
      new Error(diagnostics.errorMessage || 'Missing or insufficient permissions'),
      OperationType.LIST,
      path
    );
  }
  return providers;
}

function stripBackupForFirestore(b: BackupKeyEntry, sealedKeyValue: string): BackupKeyEntry {
  const entry: BackupKeyEntry = {
    label: String(b.label || 'Respaldo').trim().slice(0, 60),
    key: sealedKeyValue.slice(0, 500),
    exhausted: Boolean(b.exhausted),
  };
  if (typeof b.id === 'string' && b.id.trim()) {
    entry.id = b.id.trim().slice(0, 80);
  }
  if (typeof b.enabled === 'boolean') {
    entry.enabled = b.enabled;
  }
  if (typeof b.priority === 'number' && Number.isFinite(b.priority)) {
    entry.priority = Math.max(1, Math.min(999, Math.round(b.priority)));
  }
  if (typeof b.weight === 'number' && Number.isFinite(b.weight)) {
    entry.weight = Math.max(1, Math.min(100, Math.round(b.weight)));
  }
  return entry;
}

export interface SaveUserProviderResult {
  docId: string;
  sealedKey: string;
  backupKeys: BackupKeyEntry[];
}

export async function saveUserProvider(
  uid: string,
  input: {
    name: string;
    oldName?: string;
    type: ProviderType;
    url: string;
    model: string;
    key?: string;
    sealedKey?: string;
    backupKeys?: BackupKeyEntry[];
    keepExistingKey?: boolean;
    clearKey?: boolean;
    enabled: boolean;
    priority: number;
  },
  ops: FirestoreProviderOps = createDefaultFirestoreProviderOps()
): Promise<SaveUserProviderResult> {
  const newId = providerDocId(input.name);
  const oldId = input.oldName ? providerDocId(input.oldName) : null;
  const path = `users/${uid}/providers/${newId}`;
  const sealFn = ops.sealSecrets || sealSecretsViaServerVault;
  try {
    let existingRawKey = '';
    let existingKey = '';
    let existingKeyPreservedCiphertext = false;
    let existingUrl = '';
    let existingRawBackups: BackupKeyEntry[] = [];
    let existingBackupKeys: BackupKeyEntry[] = [];
    let oldDocExists = false;

    const inspectStoredBackup = async (
      b: BackupKeyEntry & Record<string, unknown>
    ): Promise<BackupKeyEntry> => {
      const rawB = extractRawSecretFromRecord(b);
      const bFmt = detectEncryptedSecretFormat(rawB);
      if (bFmt === 'enc_v3' || bFmt === 'enc_v2' || bFmt === 'enc_v1') {
        return { ...b, key: '', sealedKey: rawB };
      }
      const unsealB = await unsealFirestoreSecretWithStatus(uid, rawB);
      if (!unsealB.decrypted && unsealB.isCiphertext) {
        return { ...b, key: '', sealedKey: rawB };
      }
      return {
        ...b,
        key: unsealB.key,
      };
    };

    if (oldId && oldId !== newId) {
      const oldSnap = await ops.getProviderDoc(uid, oldId);
      if (oldSnap.exists && oldSnap.data) {
        if (typeof oldSnap.data.ownerId === 'string' && oldSnap.data.ownerId !== uid) {
          throw new Error('Acceso denegado: el documento origen pertenece a otro usuario.');
        }
        oldDocExists = true;
        existingUrl = String(oldSnap.data.url || '');
        existingRawKey = extractRawSecretFromRecord(oldSnap.data);
        const oldFmt = detectEncryptedSecretFormat(existingRawKey);
        if (oldFmt === 'enc_v3' || oldFmt === 'enc_v2' || oldFmt === 'enc_v1') {
          existingKeyPreservedCiphertext = true;
        } else {
          const oldUnseal = await unsealFirestoreSecretWithStatus(uid, existingRawKey);
          existingKey = oldUnseal.key;
          existingKeyPreservedCiphertext = !oldUnseal.decrypted && oldUnseal.isCiphertext;
        }
        if (Array.isArray(oldSnap.data.backupKeys)) {
          const rawOldB = oldSnap.data.backupKeys as Array<BackupKeyEntry & Record<string, unknown>>;
          existingRawBackups = rawOldB;
          existingBackupKeys = await Promise.all(rawOldB.map(inspectStoredBackup));
        }
      }
    }

    const snap = await ops.getProviderDoc(uid, newId);
    if (snap.exists && snap.data) {
      if (typeof snap.data.ownerId === 'string' && snap.data.ownerId !== uid) {
        throw new Error('Acceso denegado: el documento pertenece a otro usuario.');
      }
      if (!existingUrl) {
        existingUrl = String(snap.data.url || '');
      }
      if (!existingRawKey) {
        existingRawKey = extractRawSecretFromRecord(snap.data);
        const curFmt = detectEncryptedSecretFormat(existingRawKey);
        if (curFmt === 'enc_v3' || curFmt === 'enc_v2' || curFmt === 'enc_v1') {
          existingKeyPreservedCiphertext = true;
        } else {
          const curUnseal = await unsealFirestoreSecretWithStatus(uid, existingRawKey);
          existingKey = curUnseal.key;
          existingKeyPreservedCiphertext = !curUnseal.decrypted && curUnseal.isCiphertext;
        }
      }
      if (existingRawBackups.length === 0 && Array.isArray(snap.data.backupKeys)) {
        const rawCurB = snap.data.backupKeys as Array<BackupKeyEntry & Record<string, unknown>>;
        existingRawBackups = rawCurB;
        existingBackupKeys = await Promise.all(rawCurB.map(inspectStoredBackup));
      }
    }

    const getOrigin = (raw: string) => {
      try {
        return new URL(raw.trim()).origin.toLowerCase();
      } catch {
        return '';
      }
    };
    const domainChanged = Boolean(
      existingUrl && getOrigin(existingUrl) !== getOrigin(input.url)
    );
    const explicitClear = Boolean(input.clearKey) || domainChanged;
    const cleanInputKey = sanitizeClientApiKey(input.key || '');
    const cleanInputSealedKey =
      !domainChanged &&
      typeof input.sealedKey === 'string' &&
      (input.sealedKey.trim().startsWith('enc:v3:') ||
        input.sealedKey.trim().startsWith('enc:v2:') ||
        input.sealedKey.trim().startsWith('enc:v1:'))
        ? input.sealedKey.trim()
        : '';

    const shouldPreserveCiphertext =
      !explicitClear &&
      !cleanInputKey &&
      !cleanInputSealedKey &&
      existingKeyPreservedCiphertext;

    const resolvedKey = domainChanged
      ? cleanInputKey
      : cleanInputKey ||
        (explicitClear || cleanInputSealedKey ? '' : existingKey);

    const rawBackups = domainChanged
      ? input.backupKeys
      : input.backupKeys !== undefined
        ? input.backupKeys
        : existingBackupKeys;
    const cleanBackups = sanitizeBackupKeys(rawBackups, resolvedKey).slice(
      0,
      MAX_BACKUP_KEYS_PER_PROVIDER
    );

    const preserveExistingRawBackups =
      !explicitClear &&
      input.backupKeys === undefined &&
      cleanBackups.length === 0 &&
      existingRawBackups.length > 0;

    const needsPrimaryServerSeal = Boolean(
      !shouldPreserveCiphertext && !cleanInputSealedKey && resolvedKey
    );
    const plainBackupIndices: number[] = [];
    const plainBackupValues: string[] = [];
    if (!preserveExistingRawBackups) {
      cleanBackups.forEach((b, idx) => {
        const bSealed = typeof b.sealedKey === 'string' ? b.sealedKey.trim() : '';
        if (bSealed && !b.key) {
          return;
        }
        const bPlain = sanitizeClientApiKey(b.key || '');
        if (bPlain) {
          plainBackupIndices.push(idx);
          plainBackupValues.push(bPlain);
        }
      });
    }

    let sealedFromVault = '';
    let sealedBackupsFromVault: string[] = [];
    if (needsPrimaryServerSeal || plainBackupValues.length > 0) {
      const vaultRes = await sealFn({
        providerName: input.name.trim().slice(0, 80),
        ...(needsPrimaryServerSeal ? { secret: resolvedKey } : {}),
        ...(plainBackupValues.length > 0 ? { backupSecrets: plainBackupValues } : {}),
      });
      sealedFromVault = vaultRes.sealed;
      sealedBackupsFromVault = vaultRes.sealedBackups;
    }

    const sealedKey = shouldPreserveCiphertext
      ? existingRawKey
      : cleanInputSealedKey || sealedFromVault;

    const sealedBackups: BackupKeyEntry[] = preserveExistingRawBackups
      ? existingRawBackups
      : cleanBackups.map((b, idx) => {
          const bSealed = typeof b.sealedKey === 'string' ? b.sealedKey.trim() : '';
          if (bSealed && !b.key) {
            return stripBackupForFirestore(b, bSealed);
          }
          const plainIdx = plainBackupIndices.indexOf(idx);
          const finalKey = plainIdx >= 0 ? sealedBackupsFromVault[plainIdx] || '' : '';
          return stripBackupForFirestore(b, finalKey);
        });

    const buildPayload = (backupsToWrite: BackupKeyEntry[]) => ({
      name: input.name.trim().slice(0, 80),
      type: input.type,
      url: input.url.trim().slice(0, 500),
      model: input.model.trim().slice(0, 160),
      key: sealedKey.slice(0, 500),
      backupKeys: backupsToWrite,
      enabled: Boolean(input.enabled),
      priority: Math.max(1, Math.min(999, Math.round(Number(input.priority) || 100))),
      updatedAt: ops.serverTimestampValue(),
    });

    const writeDoc = async (backupsToWrite: BackupKeyEntry[]) => {
      const payload = buildPayload(backupsToWrite);
      if (snap.exists && snap.data) {
        const snapData = snap.data;
        if (!snapData.ownerId || !snapData.createdAt) {
          const legacyBackup = { ...snapData };
          await ops.deleteProviderDoc(uid, newId);
          try {
            await ops.setProviderDoc(uid, newId, {
              ownerId: uid,
              ...payload,
              createdAt: ops.serverTimestampValue(),
            });
          } catch (recreateErr) {
            await ops.setProviderDoc(uid, newId, legacyBackup).catch(() => {});
            throw recreateErr;
          }
        } else {
          await ops.updateProviderDoc(uid, newId, payload);
        }
      } else {
        await ops.setProviderDoc(uid, newId, {
          ownerId: uid,
          ...payload,
          createdAt: ops.serverTimestampValue(),
        });
      }
    };

    try {
      await writeDoc(sealedBackups);
    } catch (writeErr: unknown) {
      const msg =
        writeErr instanceof Error ? writeErr.message : String(writeErr);
      if (
        (msg.includes('permission-denied') ||
          msg.includes('Missing or insufficient permissions')) &&
        sealedBackups.length > 0
      ) {
        throw new Error(
          `Firestore rechazó la escritura del proveedor (${sealedBackups.length} respaldo(s)). No se truncaron ni eliminaron claves de respaldo. Publica las reglas actualizadas de firestore.rules antes de guardar metadatos extendidos.`
        );
      }
      throw writeErr;
    }

    // Delete old renamed document ONLY AFTER new document is safely persisted
    if (oldId && oldId !== newId && oldDocExists) {
      await ops.deleteProviderDoc(uid, oldId);
    }

    return {
      docId: newId,
      sealedKey,
      backupKeys: sealedBackups,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteUserProvider(
  uid: string,
  name: string
): Promise<void> {
  const id = providerDocId(name);
  const path = `users/${uid}/providers/${id}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'providers', id));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

/* ============================================================================
 * Zero-Knowledge Vault ($0) — Firestore Envelope & Backend API Helpers
 * ============================================================================ */

export interface ZkKdfParams {
  N: number;
  r: number;
  p: number;
  keyLen: number;
}

export interface ZkRecoveryEnvelope {
  kdf: 'scrypt';
  kdfParams: ZkKdfParams;
  salt: string;
  wrappedMasterKey: string;
  iv: string;
  authTag: string;
}

export interface ZkVaultEnvelope {
  version: 1;
  keyId: string;
  uid: string;
  kdf: 'scrypt';
  kdfParams: ZkKdfParams;
  salt: string;
  wrappedMasterKey: string;
  iv: string;
  authTag: string;
  recoveryEnvelope: ZkRecoveryEnvelope;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ZkVaultSessionState {
  uid: string;
  keyId: string;
  unlocked: boolean;
  unlockedAt?: string;
  lastActivityAt?: string;
  expiresAt?: string;
  idleLockAt?: string;
  idleTimeoutMs: number;
  ttlMs: number;
}

export interface ZkVaultStatusResponse {
  ok: boolean;
  firebaseAuthenticated: boolean;
  session: ZkVaultSessionState;
  credentialStatus: ServerVaultStatus;
}

export interface ZkVaultMigrationSecretResult {
  status: 'empty' | 'already_migrated' | 'migrated' | 'pending_recovery' | 'error';
  sourceFormat: string;
  targetFormat?: 'enc_v3';
  newCiphertext?: string;
  keyId?: string;
  verified?: boolean;
  errorCode?: string;
  error?: string;
}

export interface ZkVaultMigrationItemResult {
  docId: string;
  providerName: string;
  primary: ZkVaultMigrationSecretResult;
  backups: Array<{ index: number; result: ZkVaultMigrationSecretResult }>;
}

export interface ZkVaultMigrationResponse {
  ok: boolean;
  activeKeyId: string;
  summary: {
    totalSecrets: number;
    migratedCount: number;
    alreadyMigratedCount: number;
    pendingRecoveryCount: number;
    errorCount: number;
  };
  results: ZkVaultMigrationItemResult[];
}

export interface RawProviderCipherSnapshot {
  docId: string;
  providerName: string;
  primaryCiphertext: string;
  backupKeys: Array<{
    id?: string;
    label: string;
    key: string;
    exhausted: boolean;
    enabled?: boolean;
    priority?: number;
    weight?: number;
  }>;
}

export async function fetchUserZkVaultEnvelope(
  uid: string
): Promise<ZkVaultEnvelope | null> {
  const path = `users/${uid}/vault/default`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'vault', 'default'));
    if (!snap.exists()) return null;
    const data = snap.data() as ZkVaultEnvelope;
    return {
      version: data.version,
      keyId: data.keyId,
      uid: data.uid,
      kdf: data.kdf,
      kdfParams: data.kdfParams,
      salt: data.salt,
      wrappedMasterKey: data.wrappedMasterKey,
      iv: data.iv,
      authTag: data.authTag,
      recoveryEnvelope: data.recoveryEnvelope,
      ...(data.createdAt !== undefined ? { createdAt: data.createdAt } : {}),
      ...(data.updatedAt !== undefined ? { updatedAt: data.updatedAt } : {}),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveUserZkVaultEnvelope(
  uid: string,
  envelope: ZkVaultEnvelope
): Promise<void> {
  const path = `users/${uid}/vault/default`;
  try {
    await setDoc(doc(db, 'users', uid, 'vault', 'default'), {
      version: 1,
      keyId: envelope.keyId,
      uid,
      kdf: 'scrypt',
      kdfParams: {
        N: envelope.kdfParams.N,
        r: envelope.kdfParams.r,
        p: envelope.kdfParams.p,
        keyLen: 32,
      },
      salt: envelope.salt,
      wrappedMasterKey: envelope.wrappedMasterKey,
      iv: envelope.iv,
      authTag: envelope.authTag,
      recoveryEnvelope: {
        kdf: 'scrypt',
        kdfParams: {
          N: envelope.recoveryEnvelope.kdfParams.N,
          r: envelope.recoveryEnvelope.kdfParams.r,
          p: envelope.recoveryEnvelope.kdfParams.p,
          keyLen: 32,
        },
        salt: envelope.recoveryEnvelope.salt,
        wrappedMasterKey: envelope.recoveryEnvelope.wrappedMasterKey,
        iv: envelope.recoveryEnvelope.iv,
        authTag: envelope.recoveryEnvelope.authTag,
      },
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateUserZkVaultEnvelope(
  uid: string,
  envelope: ZkVaultEnvelope,
  includeRecoveryAndKeyId = false
): Promise<void> {
  const path = `users/${uid}/vault/default`;
  try {
    const patch: Record<string, unknown> = {
      kdf: 'scrypt',
      kdfParams: {
        N: envelope.kdfParams.N,
        r: envelope.kdfParams.r,
        p: envelope.kdfParams.p,
        keyLen: 32,
      },
      salt: envelope.salt,
      wrappedMasterKey: envelope.wrappedMasterKey,
      iv: envelope.iv,
      authTag: envelope.authTag,
      updatedAt: serverTimestamp(),
    };
    if (includeRecoveryAndKeyId) {
      patch.keyId = envelope.keyId;
      patch.recoveryEnvelope = {
        kdf: 'scrypt',
        kdfParams: {
          N: envelope.recoveryEnvelope.kdfParams.N,
          r: envelope.recoveryEnvelope.kdfParams.r,
          p: envelope.recoveryEnvelope.kdfParams.p,
          keyLen: 32,
        },
        salt: envelope.recoveryEnvelope.salt,
        wrappedMasterKey: envelope.recoveryEnvelope.wrappedMasterKey,
        iv: envelope.recoveryEnvelope.iv,
        authTag: envelope.recoveryEnvelope.authTag,
      };
    }
    await updateDoc(doc(db, 'users', uid, 'vault', 'default'), patch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function verifyUserProviderPersisted(
  uid: string,
  docId: string
): Promise<{ exists: boolean; updatedAt: string | null; backupCount: number }> {
  const path = `users/${uid}/providers/${docId}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'providers', docId));
    if (!snap.exists()) {
      return { exists: false, updatedAt: null, backupCount: 0 };
    }
    const data = snap.data() as Record<string, unknown>;
    return {
      exists: true,
      updatedAt: data.updatedAt ? toIsoString(data.updatedAt) : null,
      backupCount: Array.isArray(data.backupKeys) ? data.backupKeys.length : 0,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function fetchUserRawProviderCipherSnapshots(
  uid: string
): Promise<RawProviderCipherSnapshot[]> {
  const path = `users/${uid}/providers`;
  try {
    const docs = await fetchAllOwnerDocsWithLegacyFallback(
      collection(db, 'users', uid, 'providers'),
      uid,
      FIRESTORE_PAGE_SIZE
    );
    return docs.map((d) => {
      const data = d.data() as Record<string, unknown>;
      const rawBackups = Array.isArray(data.backupKeys) ? data.backupKeys : [];
      return {
        docId: d.id,
        providerName: String(data.name || d.id),
        primaryCiphertext: typeof data.key === 'string' ? data.key : '',
        backupKeys: rawBackups.map((b, idx) => {
          const bk = (b && typeof b === 'object' ? b : {}) as Record<string, unknown>;
          return {
            ...(typeof bk.id === 'string' ? { id: bk.id } : {}),
            label: typeof bk.label === 'string' ? bk.label : `Respaldo ${idx + 1}`,
            key: typeof bk.key === 'string' ? bk.key : '',
            exhausted: Boolean(bk.exhausted),
            ...(typeof bk.enabled === 'boolean' ? { enabled: bk.enabled } : {}),
            ...(typeof bk.priority === 'number' ? { priority: bk.priority } : {}),
            ...(typeof bk.weight === 'number' ? { weight: bk.weight } : {}),
          };
        }),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function patchProviderMigratedCiphertexts(
  uid: string,
  docId: string,
  patch: {
    key?: string;
    backupKeys?: RawProviderCipherSnapshot['backupKeys'];
  }
): Promise<void> {
  const path = `users/${uid}/providers/${docId}`;
  try {
    const payload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };
    if (patch.key !== undefined) {
      payload.key = patch.key;
    }
    if (patch.backupKeys !== undefined) {
      payload.backupKeys = patch.backupKeys;
    }
    await updateDoc(doc(db, 'users', uid, 'providers', docId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function fetchZkVaultStatus(): Promise<ZkVaultStatusResponse> {
  const res = await apiFetch('/api/vault/zk/status');
  return readJsonResponse<ZkVaultStatusResponse>(
    res,
    'No se pudo consultar el estado de la bóveda Zero-Knowledge.'
  );
}

export async function initiateZkVaultCreate(passphrase: string): Promise<{
  ok: boolean;
  pendingToken: string;
  envelope: ZkVaultEnvelope;
  recoveryCode: string;
  keyId: string;
  expiresAt: string;
  passphraseVerified: true;
  recoveryVerified: true;
}> {
  const res = await apiFetch('/api/vault/zk/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passphrase }),
  });
  return readJsonResponse(res, 'No se pudo iniciar la creación de la bóveda Zero-Knowledge.');
}

export async function confirmZkVaultCreate(input: {
  pendingToken: string;
  savedConfirmation: true;
  recoveryCodeCheck: string;
}): Promise<{
  ok: boolean;
  envelope: ZkVaultEnvelope;
  session: ZkVaultSessionState;
  recoveryVerified: true;
  credentialStatus: ServerVaultStatus;
}> {
  const res = await apiFetch('/api/vault/zk/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return readJsonResponse(res, 'No se pudo confirmar la creación de la bóveda Zero-Knowledge.');
}

export async function cancelZkVaultCreate(pendingToken?: string): Promise<void> {
  await apiFetch('/api/vault/zk/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(pendingToken ? { pendingToken } : {}),
  }).catch(() => {});
}

export async function unlockZkVault(input: {
  passphrase: string;
  envelope: ZkVaultEnvelope;
}): Promise<{
  ok: boolean;
  session: ZkVaultSessionState;
  credentialStatus: ServerVaultStatus;
}> {
  const res = await apiFetch('/api/vault/zk/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return readJsonResponse(res, 'No se pudo desbloquear la bóveda Zero-Knowledge.');
}

export async function recoverZkVault(input: {
  recoveryCode: string;
  envelope: ZkVaultEnvelope;
  newPassphrase?: string;
}): Promise<{
  ok: boolean;
  session: ZkVaultSessionState;
  updatedEnvelope?: ZkVaultEnvelope;
  credentialStatus: ServerVaultStatus;
}> {
  const res = await apiFetch('/api/vault/zk/recover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return readJsonResponse(res, 'No se pudo recuperar la bóveda con el Recovery Code.');
}

export async function changeZkVaultPassphrase(input: {
  currentPassphrase: string;
  newPassphrase: string;
  envelope: ZkVaultEnvelope;
}): Promise<{
  ok: boolean;
  updatedEnvelope: ZkVaultEnvelope;
  session: ZkVaultSessionState;
}> {
  const res = await apiFetch('/api/vault/zk/change-passphrase', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return readJsonResponse(res, 'No se pudo cambiar la passphrase de la bóveda.');
}

export async function lockZkVaultSession(): Promise<{
  ok: boolean;
  session: ZkVaultSessionState;
  credentialStatus: ServerVaultStatus;
}> {
  const res = await apiFetch('/api/vault/zk/lock', {
    method: 'POST',
  });
  return readJsonResponse(res, 'No se pudo bloquear la bóveda Zero-Knowledge.');
}

export async function rotateZkVaultKey(input: {
  passphrase: string;
  envelope: ZkVaultEnvelope;
}): Promise<{
  ok: boolean;
  newEnvelope: ZkVaultEnvelope;
  newRecoveryCode: string;
  previousKeyId: string;
  newKeyId: string;
  session: ZkVaultSessionState;
  credentialStatus: ServerVaultStatus;
}> {
  const res = await apiFetch('/api/vault/zk/rotate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return readJsonResponse(res, 'No se pudo rotar la clave maestra (UMK).');
}

export async function migrateCredentialsViaZkVault(items: Array<{
  docId: string;
  providerName: string;
  primaryCiphertext?: string;
  backupCiphertexts?: Array<{ index: number; ciphertext: string }>;
}>): Promise<ZkVaultMigrationResponse> {
  const res = await apiFetch('/api/vault/zk/migrate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
  return readJsonResponse<ZkVaultMigrationResponse>(
    res,
    'No se pudo ejecutar la verificación/migración de credenciales.'
  );
}

