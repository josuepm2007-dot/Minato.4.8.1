import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  AlertTriangle,
  Activity,
  Bot,
  CheckCircle2,
  Cloud,
  CloudOff,
  Code2,
  Cpu,
  FileText,
  FolderGit2,
  FolderTree,
  Gift,
  History,
  Image as ImageIcon,
  LayoutDashboard,
  Loader2,
  LogIn,
  LogOut,
  Menu,
  MessageSquare,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  RefreshCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { DashboardTab } from './components/DashboardTab';
import {
  KeySwitchModal,
  type KeySwitchRequest,
} from './components/KeySwitchModal';
import { MemoryManagerModal } from './components/MemoryManagerModal';
import { ModalDialog, type ModalRequest } from './components/ModalDialog';
import { auth, signInWithGoogle, signOutUser } from './firebase';
import { MINATO_VERSION_TAG } from '../shared/version';

const GlobalChatTab = lazy(() =>
  import('./components/GlobalChatTab').then((m) => ({ default: m.GlobalChatTab }))
);
const AgentsTab = lazy(() =>
  import('./components/AgentsTab').then((m) => ({ default: m.AgentsTab }))
);
const ChatTab = lazy(() =>
  import('./components/ChatTab').then((m) => ({ default: m.ChatTab }))
);
const DocumentsTab = lazy(() =>
  import('./components/DocumentsTab').then((m) => ({ default: m.DocumentsTab }))
);
const EngineeringTab = lazy(() =>
  import('./components/EngineeringTab').then((m) => ({ default: m.EngineeringTab }))
);
const AutonomousControlTab = lazy(() =>
  import('./components/AutonomousControlTab').then((m) => ({
    default: m.AutonomousControlTab,
  }))
);
const HistoryTab = lazy(() =>
  import('./components/HistoryTab').then((m) => ({ default: m.HistoryTab }))
);
const LiveStudioTab = lazy(() =>
  import('./components/LiveStudioTab').then((m) => ({ default: m.LiveStudioTab }))
);
const MediaTab = lazy(() =>
  import('./components/MediaTab').then((m) => ({ default: m.MediaTab }))
);
const ModelsTab = lazy(() =>
  import('./components/ModelsTab').then((m) => ({ default: m.ModelsTab }))
);
const ProvidersTab = lazy(() =>
  import('./components/ProvidersTab').then((m) => ({ default: m.ProvidersTab }))
);
const ReposTab = lazy(() =>
  import('./components/ReposTab').then((m) => ({ default: m.ReposTab }))
);
const SettingsTab = lazy(() =>
  import('./components/SettingsTab').then((m) => ({ default: m.SettingsTab }))
);
const SystemIntelligenceTab = lazy(() =>
  import('./components/SystemIntelligenceTab').then((m) => ({
    default: m.SystemIntelligenceTab,
  }))
);
const TasksTab = lazy(() =>
  import('./components/TasksTab').then((m) => ({ default: m.TasksTab }))
);
const WorkspaceTab = lazy(() =>
  import('./components/WorkspaceTab').then((m) => ({ default: m.WorkspaceTab }))
);
import {
  addUserMessage,
  createUserConversation,
  deleteUserConversation,
  deleteUserProject,
  deleteUserProjectResearch,
  deleteUserProvider,
  ensureUserWorkspaceInitialized,
  extractEncV3KeyId,
  fetchServerVaultStatus,
  listConversationMessages,
  listUserConversations,
  listUserProjects,
  listUserProvidersDetailed,
  type ProviderListDiagnostics,
  recordUserProjectVersion,
  renameUserConversation,
  saveSelectedProviderPref,
  saveUserProjectResearch,
  saveUserProvider,
  saveUserWorkspacePrefs,
  sealSecretsViaServerVault,
  type ServerVaultStatus,
  updateUserConversation,
  updateUserProjectVersionStats,
  upsertUserProject,
} from './services/firestoreStore';
import { persistenceSyncManager } from './services/persistenceSyncManager';
import type {
  AgentProfile,
  BackupEntry,
  ChatMessage,
  ContextOptimizationNotice,
  ContextOverflowAlert,
  Conversation,
  GlobalSession,
  MediaAsset,
  MemoryScope,
  ModelCatalogEntry,
  OperationLog,
  ProjectRecord,
  ProjectResearchItem,
  ProjectSyncActionResult,
  ProjectVersionSnapshot,
  ProviderPreset,
  ProviderType,
  PublicProvider,
  RepoSource,
  ResearchCitation,
  ResearchContradiction,
  ResearchUserMode,
  ResilienceBudgetConfig,
  ResilienceOverviewSnapshot,
  StoredDocumentItem,
  StudioSettings,
  SyncStatusSnapshot,
  SystemStatus,
  TabId,
  TaskRecord,
  UploadedAttachment,
  WorkspaceFile,
  WorkspaceProject,
} from './types';
import {
  deleteLocalConversationData,
  formatHistoryForApi,
  loadLocalConversations,
  loadLocalMessagesMap,
  loadSelectedProviderLocal,
  saveLocalConversations,
  saveLocalMessagesForConversation,
  saveSelectedProviderLocal,
} from './utils/conversationStorage';
import {
  extractPendingProjectOps,
  mergeProjectRecords,
} from './utils/projectSync';
import {
  apiFetch,
  clearFirebaseSession,
  exchangeFirebaseIdToken,
  getCurrentBootId,
  markBootSynced,
  notifyZkVaultRefresh,
  readJsonResponse,
  registerFirebaseTokenProvider,
  registerProviderRecoveryHandler,
  resetBootSyncState,
  setClientOwnerUid,
} from './utils/http';
import {
  clearLocalProviders,
  computeProvidersDigest,
  deleteLocalProvider,
  findEndpointUrlIssue,
  isQuotaOrKeyErrorMessage,
  loadLocalOnlyCloudKeysPref,
  loadLocalProviders,
  maskClientApiKey,
  mergeProviderLists,
  rotateLocalProviderKey,
  sanitizeBackupKeys,
  sanitizeClientApiKey,
  saveLocalOnlyCloudKeysPref,
  saveLocalProviders,
  stripSecretsForRequest,
  type SavedProviderRecord,
  upsertLocalProvider,
} from './utils/providerStorage';

const NAV_ITEMS: Array<{
  id: TabId;
  label: string;
  group: 'Estudio' | 'Inteligencia IA' | 'Ingeniería' | 'Sistema';
  icon: React.ComponentType<{ size?: number; className?: string; style?: React.CSSProperties }>;
  accent: string;
}> = [
  { id: 'dashboard', label: 'Dashboard', group: 'Estudio', icon: LayoutDashboard, accent: '#38bdf8' },
  { id: 'live-studio', label: 'Live Studio', group: 'Estudio', icon: Code2, accent: '#f59e0b' },
  { id: 'global-chat', label: 'Chat Global', group: 'Estudio', icon: Network, accent: '#00BFFF' },
  { id: 'chat', label: 'Chat IA', group: 'Estudio', icon: MessageSquare, accent: '#a78bfa' },
  { id: 'agents', label: 'Agentes IA', group: 'Inteligencia IA', icon: Bot, accent: '#10b981' },
  { id: 'providers', label: 'Proveedores', group: 'Inteligencia IA', icon: Plug, accent: '#6366f1' },
  { id: 'models', label: 'Modelos', group: 'Inteligencia IA', icon: Cpu, accent: '#818cf8' },
  { id: 'media', label: 'Multimedia', group: 'Inteligencia IA', icon: ImageIcon, accent: '#e879f9' },
  { id: 'documents', label: 'Documentos', group: 'Ingeniería', icon: FileText, accent: '#14b8a6' },
  { id: 'repos', label: 'Repositorios', group: 'Ingeniería', icon: FolderGit2, accent: '#22d3ee' },
  { id: 'tasks', label: 'Centro de tareas', group: 'Ingeniería', icon: Activity, accent: '#f97316' },
  { id: 'intelligence', label: 'System Intelligence', group: 'Ingeniería', icon: ShieldAlert, accent: '#fb7185' },
  { id: 'engineering', label: 'Engineering Core', group: 'Ingeniería', icon: ShieldCheck, accent: '#a855f7' },
  { id: 'autonomous-control', label: 'Autonomous Control', group: 'Ingeniería', icon: Cpu, accent: '#34d399' },
  { id: 'workspace', label: 'Proyectos', group: 'Sistema', icon: FolderTree, accent: '#06b6d4' },
  { id: 'history', label: 'Historial', group: 'Sistema', icon: History, accent: '#f43f5e' },
  { id: 'settings', label: 'Configuración', group: 'Sistema', icon: Settings, accent: '#cbd5e1' },
];

const NAV_GROUPS: Array<'Estudio' | 'Inteligencia IA' | 'Ingeniería' | 'Sistema'> = [
  'Estudio',
  'Inteligencia IA',
  'Ingeniería',
  'Sistema',
];

const DEFAULT_STUDIO_SETTINGS: StudioSettings = {
  freeModeOnly: true,
  defaultMaxRounds: 2,
  defaultMaxConcurrentAgents: 6,
  defaultAgentTimeoutSec: 90,
  maxCallsPerRun: 24,
  favoriteModels: [],
};

export function App() {
  const [activeTab, setActiveTab] = useState<TabId>('dashboard');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('minato.sidebar.collapsed') === '1';
    } catch {
      return false;
    }
  });
  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('minato.sidebar.collapsed', next ? '1' : '0');
      } catch {
        // ignore storage restrictions
      }
      return next;
    });
  }, []);
  const [visitedTabs, setVisitedTabs] = useState<Set<TabId>>(
    () => new Set<TabId>(['dashboard'])
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState('Listo');
  const [busy, setBusy] = useState(false);
  const [syncSnapshot, setSyncSnapshot] = useState<SyncStatusSnapshot>(() =>
    persistenceSyncManager.getSnapshot()
  );

  // Firebase Auth & Cloud sync
  const [authReady, setAuthReady] = useState(false);
  const [cloudUser, setCloudUser] = useState<User | null>(null);
  const [authBusy, setAuthBusy] = useState(false);

  // Providers & status
  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [providers, setProviders] = useState<PublicProvider[]>([]);
  const [availableProviders, setAvailableProviders] = useState<string[]>([]);
  const [resilienceOverview, setResilienceOverview] =
    useState<ResilienceOverviewSnapshot | null>(null);
  const [presets, setPresets] = useState<Record<string, ProviderPreset>>({});
  const [selectedProvider, setSelectedProvider] = useState(() =>
    loadSelectedProviderLocal()
  );
  const [localOnlyCloudKeys, setLocalOnlyCloudKeys] = useState(() =>
    loadLocalOnlyCloudKeysPref()
  );
  const localOnlyCloudKeysRef = useRef(localOnlyCloudKeys);
  const [providerDiagnostics, setProviderDiagnostics] =
    useState<ProviderListDiagnostics | null>(null);
  const [vaultStatus, setVaultStatus] = useState<ServerVaultStatus | null>(null);

  // Minato operational state
  const [studioSettings, setStudioSettings] = useState<StudioSettings>(
    DEFAULT_STUDIO_SETTINGS
  );
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [globalSessions, setGlobalSessions] = useState<GlobalSession[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [mediaAssets, setMediaAssets] = useState<MediaAsset[]>([]);
  const [documents, setDocuments] = useState<StoredDocumentItem[]>([]);
  const [repos, setRepos] = useState<RepoSource[]>([]);
  const [modelCatalog, setModelCatalog] = useState<ModelCatalogEntry[]>([]);
  const [memoryModalOpen, setMemoryModalOpen] = useState(false);
  const [memoryInitialScope, setMemoryInitialScope] = useState<
    MemoryScope | 'all'
  >('all');
  const [memoryInitialScopeId, setMemoryInitialScopeId] = useState('');
  const [agentsSubTab, setAgentsSubTab] = useState<'profiles' | 'coder'>(
    'profiles'
  );
  const [coderHandoffTask, setCoderHandoffTask] = useState('');

  // Conversations & Chat
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<
    string | null
  >(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatDraft, setChatDraft] = useState('');
  const [chatModelOverride, setChatModelOverride] = useState('');
  const [chatUseProjectMemory, setChatUseProjectMemory] = useState(true);
  const [chatResearchMode, setChatResearchMode] =
    useState<ResearchUserMode>('auto');
  const [chatBypassCache, setChatBypassCache] = useState(false);
  const [chatUseKnowledgeRag, setChatUseKnowledgeRag] = useState(true);
  const [chatSelectedDocIds, setChatSelectedDocIds] = useState<string[]>([]);
  const [chatContextNotice, setChatContextNotice] =
    useState<ContextOptimizationNotice | null>(null);
  const [chatContextOverflow, setChatContextOverflow] =
    useState<ContextOverflowAlert | null>(null);

  // Workspace & Proyectos Hub
  const [activeProjectPath, setActiveProjectPath] = useState('');
  const [activeProjectId, setActiveProjectId] = useState('');
  const [projects, setProjects] = useState<WorkspaceProject[]>([]);
  const [projectRecords, setProjectRecords] = useState<ProjectRecord[]>([]);
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[]>([]);
  const [operations, setOperations] = useState<OperationLog[]>([]);
  const [backups, setBackups] = useState<BackupEntry[]>([]);

  // Modal & Key Switch state
  const [modal, setModal] = useState<ModalRequest | null>(null);
  const [keySwitchModal, setKeySwitchModal] =
    useState<KeySwitchRequest | null>(null);

  // Authoritative client-side cache of saved providers (user-scoped localStorage + Firestore)
  const cloudUserRef = useRef<User | null>(null);
  const activeOwnerUidRef = useRef<string>('local');
  const authInitResolveRef = useRef<(() => void) | null>(null);
  const authInitPromiseRef = useRef<Promise<void>>(
    new Promise((resolve) => {
      authInitResolveRef.current = resolve;
    })
  );
  const savedProvidersRef = useRef<SavedProviderRecord[]>(loadLocalProviders('local'));
  const providersSyncedRef = useRef(false);
  const lastSyncedSignatureRef = useRef<string>('');
  const syncPromiseRef = useRef<
    Promise<{ providers?: PublicProvider[]; available?: string[] } | null> | null
  >(null);
  const syncInFlightSigRef = useRef<string>('');
  const chatAbortRef = useRef<AbortController | null>(null);
  const activeStreamTextRef = useRef('');
  const interactionIdsRef = useRef<Record<string, string>>({});
  const progressiveSummaryByConvRef = useRef<Record<string, string>>({});
  const pendingOverflowRetryRef = useRef<{
    conversationId: string;
    text: string;
    attachments: UploadedAttachment[];
    documentIds: string[];
    onStreamUpdate: (info: {
      provider: string;
      model: string;
      text: string;
      researchStatus?: string;
      citations?: ResearchCitation[];
    }) => void;
  } | null>(null);
  const pendingAttemptRef = useRef<{
    conversationId: string;
    text: string;
    attachments: UploadedAttachment[];
    onStreamUpdate: (info: {
      provider: string;
      model: string;
      text: string;
      researchStatus?: string;
      citations?: ResearchCitation[];
    }) => void;
  } | null>(null);

  // Global frontend error & unhandled rejection observer -> MINATO Intelligence Log Center
  useEffect(() => {
    const seen = new Set<string>();
    const reportUiError = (component: string, message: string, stack?: string) => {
      const cleanMsg = String(message || '').trim();
      if (!cleanMsg || seen.has(cleanMsg)) return;
      if (seen.size > 40) seen.clear();
      seen.add(cleanMsg);
      apiFetch('/api/intelligence/client-error', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          component,
          operation: 'window_observer',
          message: cleanMsg.slice(0, 1500),
          stack: stack ? stack.slice(0, 2000) : undefined,
          url: window.location.pathname,
        }),
      }).catch(() => {});
    };

    const onWinError = (ev: ErrorEvent) => {
      reportUiError(
        `ui:${ev.filename ? ev.filename.split('/').pop() : 'window'}`,
        ev.message || 'Unhandled window error',
        ev.error instanceof Error ? ev.error.stack : undefined
      );
    };
    const onUnhandled = (ev: PromiseRejectionEvent) => {
      const reason = ev.reason;
      const msg = reason instanceof Error ? reason.message : String(reason || 'Unhandled rejection');
      reportUiError(
        'ui:promise',
        msg,
        reason instanceof Error ? reason.stack : undefined
      );
    };
    window.addEventListener('error', onWinError);
    window.addEventListener('unhandledrejection', onUnhandled);
    return () => {
      window.removeEventListener('error', onWinError);
      window.removeEventListener('unhandledrejection', onUnhandled);
    };
  }, []);
  const pendingRetryRef = useRef<{
    text: string;
    attachments: UploadedAttachment[];
    onStreamUpdate: (info: {
      provider: string;
      model: string;
      text: string;
    }) => void;
  } | null>(null);

  const showAlert = useCallback((title: string, message: string) => {
    return new Promise<void>((resolve) => {
      setModal({
        mode: 'alert',
        title,
        message,
        variant: 'info',
        resolve: () => resolve(),
      });
    });
  }, []);

  const showConfirm = useCallback(
    (
      title: string,
      message: string,
      variant: 'info' | 'warning' | 'danger' = 'info'
    ) => {
      return new Promise<boolean>((resolve) => {
        setModal({
          mode: 'confirm',
          title,
          message,
          variant,
          resolve: (v) => resolve(Boolean(v)),
        });
      });
    },
    []
  );

  const showPrompt = useCallback(
    (title: string, message: string, defaultValue = '') => {
      return new Promise<string | null>((resolve) => {
        setModal({
          mode: 'prompt',
          title,
          message,
          defaultValue,
          resolve: (v) => resolve(typeof v === 'string' ? v : null),
        });
      });
    },
    []
  );

  const showSelect = useCallback(
    (title: string, message: string, options: string[]) => {
      return new Promise<string | null>((resolve) => {
        setModal({
          mode: 'select',
          title,
          message,
          options,
          resolve: (v) => resolve(typeof v === 'string' ? v : null),
        });
      });
    },
    []
  );

  const refreshStatus = useCallback(async () => {
    const res = await apiFetch('/api/status');
    if (res.ok) {
      const data = await readJsonResponse<SystemStatus>(
        res,
        'Error cargando estado.'
      );
      setSystemStatus(data);
      if (data.settings) {
        setStudioSettings(data.settings);
      }
    }
  }, []);

  const refreshAgents = useCallback(async () => {
    const res = await apiFetch('/api/agents');
    if (res.ok) {
      const data = await readJsonResponse<{ agents?: AgentProfile[] }>(
        res,
        'Error cargando agentes.'
      );
      setAgents(data.agents || []);
    }
  }, []);

  const refreshGlobalSessions = useCallback(async () => {
    const res = await apiFetch('/api/global-sessions');
    if (res.ok) {
      const data = await readJsonResponse<{ sessions?: GlobalSession[] }>(
        res,
        'Error cargando sesiones globales.'
      );
      setGlobalSessions(data.sessions || []);
    }
  }, []);

  const refreshTasks = useCallback(async () => {
    const res = await apiFetch('/api/tasks');
    if (res.ok) {
      const data = await readJsonResponse<{ tasks?: TaskRecord[] }>(
        res,
        'Error cargando tareas.'
      );
      setTasks(data.tasks || []);
    }
  }, []);

  const refreshMedia = useCallback(async () => {
    const res = await apiFetch('/api/media');
    if (res.ok) {
      const data = await readJsonResponse<{ assets?: MediaAsset[] }>(
        res,
        'Error cargando multimedia.'
      );
      setMediaAssets(data.assets || []);
    }
  }, []);

  const refreshDocuments = useCallback(async () => {
    const res = await apiFetch('/api/documents');
    if (res.ok) {
      const data = await readJsonResponse<{ documents?: StoredDocumentItem[] }>(
        res,
        'Error cargando documentos.'
      );
      setDocuments(data.documents || []);
    }
  }, []);

  const refreshRepos = useCallback(async () => {
    const res = await apiFetch('/api/repos');
    if (res.ok) {
      const data = await readJsonResponse<{ repos?: RepoSource[] }>(
        res,
        'Error cargando repositorios.'
      );
      setRepos(data.repos || []);
    }
  }, []);

  const refreshCatalog = useCallback(async (freeOnlyOverride?: boolean) => {
    const query =
      typeof freeOnlyOverride === 'boolean'
        ? `?freeOnly=${freeOnlyOverride ? 'true' : 'false'}`
        : '';
    const res = await apiFetch(`/api/providers/catalog${query}`);
    if (res.ok) {
      const data = await readJsonResponse<{ models?: ModelCatalogEntry[] }>(
        res,
        'Error cargando catálogo de modelos.'
      );
      setModelCatalog(data.models || []);
    }
  }, []);

  const pushProvidersToServer = useCallback(
    async (
      records: SavedProviderRecord[],
      options?: { clearSession?: boolean; force?: boolean; ownerUid?: string }
    ) => {
      const ownerUid = options?.ownerUid || activeOwnerUidRef.current || 'local';
      const bootId = getCurrentBootId() || 'pending';
      const digest = computeProvidersDigest(records);
      const signature = `${bootId}::${ownerUid}::${digest}`;

      if (records.length === 0 && !options?.clearSession) {
        providersSyncedRef.current = true;
        if (bootId !== 'pending') {
          lastSyncedSignatureRef.current = signature;
          markBootSynced(bootId);
        }
        return null;
      }

      if (
        !options?.force &&
        !options?.clearSession &&
        bootId !== 'pending' &&
        lastSyncedSignatureRef.current === signature
      ) {
        markBootSynced(bootId);
        providersSyncedRef.current = true;
        return null;
      }

      if (syncPromiseRef.current && syncInFlightSigRef.current === signature) {
        return syncPromiseRef.current;
      }

      const validRecords = records.filter((p) => !findEndpointUrlIssue(p.url));

      const run = (async () => {
        const syncRes = await apiFetch('/api/providers/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ownerUid,
            clearSession: Boolean(options?.clearSession),
            providers: validRecords,
          }),
        });
        if (!syncRes.ok) return null;
        const data = await readJsonResponse<{
          providers?: PublicProvider[];
          available?: string[];
          bootId?: string;
        }>(syncRes, 'Error sincronizando proveedores.');
        const resolvedBoot = data.bootId || getCurrentBootId() || bootId;
        if (resolvedBoot && resolvedBoot !== 'pending') {
          lastSyncedSignatureRef.current = `${resolvedBoot}::${ownerUid}::${digest}`;
          markBootSynced(resolvedBoot);
        }
        providersSyncedRef.current = true;
        return data;
      })().finally(() => {
        if (syncInFlightSigRef.current === signature) {
          syncPromiseRef.current = null;
          syncInFlightSigRef.current = '';
        }
      });

      syncInFlightSigRef.current = signature;
      syncPromiseRef.current = run;
      return run;
    },
    []
  );

  const refreshProviders = useCallback(async (): Promise<string[]> => {
    const res = await apiFetch('/api/providers');
    if (!res.ok) return [];
    let data = await readJsonResponse<{
      providers?: PublicProvider[];
      available?: string[];
      presets?: Record<string, ProviderPreset>;
      vaultStatus?: ServerVaultStatus;
      credentialStatus?: ServerVaultStatus;
    }>(res, 'Error cargando proveedores.');
    const resolvedCredStatus = data.credentialStatus || data.vaultStatus;
    if (resolvedCredStatus) {
      setVaultStatus(resolvedCredStatus);
    }

    const saved = savedProvidersRef.current.filter(
      (p) => !findEndpointUrlIssue(p.url)
    );
    const serverList = data.providers || [];
    if (
      serverList.some(
        (sp) => sp.vaultLocked || sp.credentialState === 'zk_vault_locked'
      )
    ) {
      notifyZkVaultRefresh('provider_vault_locked');
    }
    const serverNeedsResync = saved.some((s) => {
      const isLocal =
        s.type === 'ollama' ||
        s.url.includes('127.0.0.1') ||
        s.url.includes('localhost');
      const hasCreds =
        Boolean(s.key || s.sealedKey || s.hasKey) ||
        s.backupKeys.length > 0 ||
        isLocal;
      const match = serverList.find((sp) => sp.name === s.name);
      if (!match) {
        return hasCreds;
      }
      if (
        match.hasKey &&
        (match.decryptionError ||
          match.vaultLocked ||
          match.credentialState === 'zk_vault_locked') &&
        !s.key
      ) {
        return false;
      }
      return (
        (!match.hasKey && Boolean(s.key || s.sealedKey)) ||
        match.model !== s.model ||
        match.url !== s.url ||
        match.type !== s.type ||
        match.enabled !== s.enabled ||
        match.priority !== s.priority ||
        (match.backupKeys?.length ?? 0) !== s.backupKeys.length
      );
    });

    if (serverNeedsResync && saved.length > 0) {
      const synced = await pushProvidersToServer(saved);
      if (synced) {
        data = {
          ...data,
          providers: synced.providers || data.providers,
          available: synced.available || data.available,
        };
      }
    } else {
      providersSyncedRef.current = true;
    }

    setProviders(data.providers || []);
    const avail: string[] = data.available || [];
    setAvailableProviders(avail);
    if (data.presets) setPresets(data.presets);
    setSelectedProvider((prev) => {
      const candidate = prev || loadSelectedProviderLocal();
      const next = candidate && avail.includes(candidate) ? candidate : avail[0] || '';
      saveSelectedProviderLocal(next);
      return next;
    });
    apiFetch('/api/providers/resilience')
      .then((r) =>
        r.ok
          ? (r.json() as Promise<ResilienceOverviewSnapshot>)
          : Promise.resolve(null)
      )
      .then((snap) => {
        if (snap) setResilienceOverview(snap);
      })
      .catch(() => {});
    await refreshStatus();
    return avail;
  }, [pushProvidersToServer, refreshStatus]);

  const refreshResilience = useCallback(async () => {
    const res = await apiFetch('/api/providers/resilience');
    if (res.ok) {
      const snap = await readJsonResponse<ResilienceOverviewSnapshot>(
        res,
        'Error cargando telemetría de resiliencia.'
      );
      setResilienceOverview(snap);
    }
  }, []);

  const refreshWorkspace = useCallback(
    async (query = '') => {
      let res: Response;
      let allLocalRes: Response | null = null;
      try {
        [res, allLocalRes] = await Promise.all([
          apiFetch('/api/workspace'),
          apiFetch('/api/workspace/projects?includeArchived=true&includeTrashed=true').catch(
            () => null
          ),
        ]);
      } catch {
        // Transient network/auth-refresh failure: keep existing projects & active context intact
        return;
      }
      if (!res.ok) return;
      const data = await readJsonResponse<{
        ownerUid?: string;
        activePath?: string;
        activeProjectId?: string;
        activeProject?: ProjectRecord;
        projects?: WorkspaceProject[];
        projectRecords?: ProjectRecord[];
        operations?: OperationLog[];
        files?: WorkspaceFile[];
      }>(res, 'Error cargando workspace.');

      const user = cloudUserRef.current;
      // Defense-in-depth: never overwrite a signed-in user's project list with another owner's workspace
      if (user && data.ownerUid && data.ownerUid !== user.uid) {
        return;
      }

      let localRecords = data.projectRecords || [];
      if (allLocalRes && allLocalRes.ok) {
        try {
          const allLocalData = await readJsonResponse<{
            ownerUid?: string;
            projects?: ProjectRecord[];
          }>(allLocalRes, 'Error listando proyectos locales.');
          if (
            Array.isArray(allLocalData.projects) &&
            (!user || !allLocalData.ownerUid || allLocalData.ownerUid === user.uid)
          ) {
            localRecords = allLocalData.projects;
          }
        } catch {
          // Keep /api/workspace projectRecords fallback
        }
      }

      const nextActivePath = data.activePath || '';
      const nextActiveId = data.activeProjectId || data.activeProject?.projectId || '';
      setActiveProjectPath(nextActivePath);
      setActiveProjectId(nextActiveId);
      setProjects(data.projects || []);
      setOperations(data.operations || []);

      let remoteRecords: ProjectRecord[] = [];
      let remoteAvailable = false;
      if (user) {
        try {
          remoteRecords = await listUserProjects(user.uid);
          remoteAvailable = true;
        } catch {
          // Offline or transient Firestore error: keep backend records without overwriting cloud
          remoteAvailable = false;
        }
      }

      const pendingOps = extractPendingProjectOps(
        persistenceSyncManager.getQueuedOperations()
      );
      const mergedRecords = mergeProjectRecords({
        localRecords,
        remoteRecords,
        remoteAvailable,
        pendingOps,
        ownerUid: user?.uid || null,
      });
      setProjectRecords(mergedRecords);

      if (query.trim()) {
        const fRes = await apiFetch(
          `/api/workspace/files?q=${encodeURIComponent(query)}`
        );
        if (fRes.ok) {
          const fData = await readJsonResponse<{ files?: WorkspaceFile[] }>(
            fRes,
            'Error filtrando archivos.'
          );
          setWorkspaceFiles(fData.files || []);
        }
      } else {
        setWorkspaceFiles(data.files || []);
      }

      if (user && nextActivePath && nextActiveId) {
        saveUserWorkspacePrefs(user.uid, {
          lastActiveProjectId: nextActiveId,
          lastActiveProjectPath: nextActivePath,
        }).catch(() => {});
      }
      await refreshStatus();
    },
    [refreshStatus]
  );

  const handleSyncProjectUpsert = useCallback(
    async (project: ProjectRecord): Promise<ProjectSyncActionResult> => {
      const user = cloudUserRef.current;
      if (!user) {
        return { ok: true };
      }
      const key = `proj_upsert_${project.projectId}`;
      const ok = await persistenceSyncManager.runConfirmedSave(
        key,
        async () => {
          await upsertUserProject(
            user.uid,
            project,
            project.remoteUpdatedAt
              ? { expectedUpdatedAt: project.remoteUpdatedAt }
              : undefined
          );
        },
        {
          key,
          label: `Sincronizar proyecto "${project.name}"`,
          payload: {
            kind: 'project_upsert',
            project,
          },
        }
      );
      if (ok) {
        persistenceSyncManager.removeQueuedOperation(key);
        return { ok: true };
      }
      const snap = persistenceSyncManager.getSnapshot();
      const errMsg = snap.lastError || 'No se pudo sincronizar el proyecto con Firebase.';
      const isOffline = snap.status === 'offline';
      const isPerm = /permission-denied|insufficient permissions|otro usuario/i.test(errMsg);
      const isConflict = snap.conflictDetected || /conflict|más recientemente/i.test(errMsg);
      return {
        ok: false,
        queued: isOffline,
        offline: isOffline,
        permissionDenied: isPerm,
        conflict: isConflict,
        error: errMsg,
        code: isOffline
          ? 'OFFLINE'
          : isPerm
            ? 'PERMISSION_DENIED'
            : isConflict
              ? 'PROJECT_CONFLICT'
              : 'PARTIAL_FAILURE',
      };
    },
    []
  );

  const handleSyncProjectDelete = useCallback(
    async (projectId: string): Promise<ProjectSyncActionResult> => {
      const user = cloudUserRef.current;
      if (!user) {
        return { ok: true };
      }
      const upsertKey = `proj_upsert_${projectId}`;
      const delKey = `proj_del_${projectId}`;
      persistenceSyncManager.removeQueuedOperation(upsertKey);

      let lastErr: string | undefined;
      let isPerm = false;
      let isOwnerMismatch = false;
      const ok = await persistenceSyncManager.runConfirmedSave(
        delKey,
        async () => {
          const res = await deleteUserProject(user.uid, projectId);
          if (res.partialFailure) {
            isPerm = Boolean(res.permissionDenied);
            isOwnerMismatch = Boolean(res.ownerMismatch);
            const joined = res.errors.join(' | ');
            lastErr = `Eliminación parcial en Firestore (${res.projectId}): ${joined}`;
            throw new Error(lastErr);
          }
        },
        {
          key: delKey,
          label: `Eliminar proyecto en Firestore (${projectId})`,
          payload: {
            kind: 'project_delete',
            projectId,
          },
        }
      );

      if (ok) {
        persistenceSyncManager.removeQueuedOperation(delKey);
        setProjectRecords((prev) => prev.filter((p) => p.projectId !== projectId));
        if (activeProjectId === projectId) {
          setActiveProjectId('');
          setActiveProjectPath('');
          saveUserWorkspacePrefs(user.uid, {
            lastActiveProjectId: '',
            lastActiveProjectPath: '',
          }).catch(() => {});
        }
        return { ok: true };
      }

      const snap = persistenceSyncManager.getSnapshot();
      const errMsg = lastErr || snap.lastError || 'No se pudo eliminar el proyecto en Firebase.';
      const isOffline = snap.status === 'offline';
      const perm = isPerm || /permission-denied|insufficient permissions/i.test(errMsg);
      return {
        ok: false,
        queued: isOffline,
        offline: isOffline,
        permissionDenied: perm,
        error: errMsg,
        code: isOwnerMismatch
          ? 'PROJECT_OWNER_MISMATCH'
          : isOffline
            ? 'OFFLINE'
            : perm
              ? 'PERMISSION_DENIED'
              : 'PARTIAL_FAILURE',
      };
    },
    [activeProjectId]
  );

  const handleSyncProjectVersion = useCallback(
    async (
      version: ProjectVersionSnapshot,
      nextVersionCount: number,
      lastAgentAction?: string
    ): Promise<ProjectSyncActionResult> => {
      const user = cloudUserRef.current;
      if (!user) return { ok: true };
      const ok = await persistenceSyncManager.runConfirmedSave(
        `proj_ver_${version.projectId}_${version.versionId}`,
        async () => {
          await recordUserProjectVersion(user.uid, version);
          await updateUserProjectVersionStats(
            user.uid,
            version.projectId,
            nextVersionCount,
            lastAgentAction
          );
        }
      );
      if (ok) return { ok: true };
      const snap = persistenceSyncManager.getSnapshot();
      return {
        ok: false,
        offline: snap.status === 'offline',
        error: snap.lastError || 'No se pudo sincronizar la versión en Firebase.',
      };
    },
    []
  );

  const handleSyncProjectResearchDelete = useCallback(
    async (projectId: string, researchId: string): Promise<ProjectSyncActionResult> => {
      const user = cloudUserRef.current;
      if (!user) return { ok: true };
      const ok = await persistenceSyncManager.runConfirmedSave(
        `proj_res_del_${projectId}_${researchId}`,
        async () => {
          await deleteUserProjectResearch(user.uid, projectId, researchId);
        }
      );
      if (ok) return { ok: true };
      const snap = persistenceSyncManager.getSnapshot();
      return {
        ok: false,
        offline: snap.status === 'offline',
        error: snap.lastError || 'No se pudo eliminar la investigación en Firebase.',
      };
    },
    []
  );

  const refreshBackups = useCallback(async () => {
    const res = await apiFetch('/api/backups');
    if (res.ok) {
      const data = await readJsonResponse<{ backups?: BackupEntry[] }>(
        res,
        'Error cargando backups.'
      );
      setBackups(data.backups || []);
    }
  }, []);

  const loadConversationMessages = useCallback(
    async (id: string, userOverride?: User | null) => {
      setChatContextNotice(null);
      setChatContextOverflow(null);
      pendingOverflowRetryRef.current = null;
      const activeUser = userOverride !== undefined ? userOverride : cloudUser;
      if (activeUser) {
        const msgs = await listConversationMessages(activeUser.uid, id);
        setActiveConversationId(id);
        setMessages(msgs);
        return;
      }
      const localMap = loadLocalMessagesMap();
      const localMsgs = localMap[id];
      if (Array.isArray(localMsgs)) {
        setActiveConversationId(String(id));
        setMessages(localMsgs);
        return;
      }
      const res = await apiFetch(`/api/conversations/${id}/messages`);
      if (!res.ok) {
        setActiveConversationId(String(id));
        setMessages([]);
        return;
      }
      const data = await readJsonResponse<{ messages?: ChatMessage[] }>(
        res,
        'Error cargando mensajes.'
      );
      const normalized = (data.messages || []).map((m: ChatMessage) => ({
        ...m,
        id: String(m.id),
        conversation_id: String(m.conversation_id),
      }));
      saveLocalMessagesForConversation(String(id), normalized);
      setActiveConversationId(String(id));
      setMessages(normalized);
    },
    [cloudUser]
  );

  const refreshConversations = useCallback(
    async (selectId?: string, userOverride?: User | null) => {
      const activeUser = userOverride !== undefined ? userOverride : cloudUser;
      if (activeUser) {
        let list = await listUserConversations(activeUser.uid);
        if (list.length === 0) {
          const created = await createUserConversation(
            activeUser.uid,
            'Nueva conversación'
          );
          list = [created];
        }
        setConversations(list);
        const targetId =
          selectId && list.some((c) => c.id === selectId)
            ? selectId
            : activeConversationId &&
                list.some((c) => c.id === activeConversationId)
              ? activeConversationId
              : list[0].id;
        await loadConversationMessages(targetId, activeUser);
        return;
      }

      let list = loadLocalConversations();
      if (list.length === 0) {
        try {
          const res = await apiFetch('/api/conversations');
          if (res.ok) {
            const data = await readJsonResponse<{ conversations?: Conversation[] }>(
              res,
              'Error cargando conversaciones.'
            );
            list = (data.conversations || []).map((c: Conversation) => ({
              ...c,
              id: String(c.id),
            }));
          }
        } catch {
          // ignore network errors
        }
      }
      if (list.length === 0) {
        const now = new Date().toISOString();
        list = [
          {
            id: `local_${Date.now()}`,
            title: 'Nueva conversación',
            created_at: now,
            updated_at: now,
            message_count: 0,
          },
        ];
      }
      saveLocalConversations(list);
      setConversations(list);
      const targetId =
        selectId && list.some((c) => c.id === selectId)
          ? selectId
          : activeConversationId &&
              list.some((c) => c.id === activeConversationId)
            ? activeConversationId
            : list[0].id;
      await loadConversationMessages(targetId, null);
    },
    [activeConversationId, cloudUser, loadConversationMessages]
  );

  useEffect(() => {
    setVisitedTabs((prev) => {
      if (prev.has(activeTab)) return prev;
      const next = new Set(prev);
      next.add(activeTab);
      return next;
    });
  }, [activeTab]);

  useEffect(() => {
    const unsubSync = persistenceSyncManager.subscribe(setSyncSnapshot);
    persistenceSyncManager.setQueueExecutor(async (op) => {
      const user = cloudUserRef.current;
      const kind = String(op.payload.kind || '');
      if (kind === 'settings') {
        const patch = (op.payload.patch || {}) as Partial<StudioSettings>;
        const res = await apiFetch('/api/settings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        await readJsonResponse(res, 'No se pudieron sincronizar los ajustes.');
        if (user) {
          await saveUserWorkspacePrefs(user.uid, { settings: patch });
        }
      } else if (kind === 'conv_update' && user) {
        const convId = String(op.payload.conversationId || '');
        const patch = (op.payload.patch || {}) as Record<string, unknown>;
        if (convId) {
          await updateUserConversation(user.uid, convId, patch);
        }
      } else if (kind === 'project_upsert' && user && op.payload.project) {
        const target = op.payload.project as ProjectRecord;
        const hasPendingDelete = persistenceSyncManager
          .getQueuedOperations()
          .some((q) => q.payload.kind === 'project_delete' && q.payload.projectId === target.projectId);
        if (!hasPendingDelete) {
          await upsertUserProject(user.uid, target);
        }
      } else if (kind === 'project_delete' && user && op.payload.projectId) {
        const res = await deleteUserProject(user.uid, String(op.payload.projectId));
        if (res.partialFailure) {
          throw new Error(
            `Eliminación parcial en Firestore (${res.projectId}): ${res.errors.join(' | ')}`
          );
        }
      } else if (kind === 'project_research' && user && op.payload.item) {
        await saveUserProjectResearch(user.uid, op.payload.item as ProjectResearchItem);
      }
    });
    return () => {
      unsubSync();
      persistenceSyncManager.setQueueExecutor(null);
    };
  }, []);

  useEffect(() => {
    refreshWorkspace();
    refreshAgents();
    refreshGlobalSessions();
    refreshCatalog();

    const secondaryTimer = window.setTimeout(() => {
      refreshBackups();
      refreshTasks();
      refreshMedia();
      refreshDocuments();
      refreshRepos();
    }, 320);

    return () => window.clearTimeout(secondaryTimer);
  }, []);

  useEffect(() => {
    registerProviderRecoveryHandler(async ({ reason }) => {
      await Promise.race([
        authInitPromiseRef.current,
        new Promise<void>((resolve) => window.setTimeout(resolve, 8000)),
      ]);
      const user = cloudUserRef.current;
      const ownerUid = user?.uid || 'local';
      if (
        user &&
        (reason === 'boot_changed' ||
          reason === 'session_401' ||
          savedProvidersRef.current.length === 0)
      ) {
        try {
          const { providers: cloudProviders, diagnostics } =
            await listUserProvidersDetailed(user.uid);
          setProviderDiagnostics(diagnostics);
          const localProviders = loadLocalProviders(user.uid);
          const { merged } = mergeProviderLists(
            cloudProviders.map((cp) => ({
              name: cp.name,
              type: cp.type,
              url: cp.url,
              model: cp.model,
              key: cp.key,
              sealedKey: cp.sealedKey,
              hasKey: cp.hasKey,
              backupKeys: cp.backupKeys || [],
              enabled: cp.enabled,
              priority: cp.priority,
              decryptionError: cp.decryptionError,
              configurationIssue: cp.configurationIssue,
              needsMigrationToV2: cp.needsMigrationToV2,
              needsLegacyUpgrade: cp.needsLegacyUpgrade,
              legacyPendingRecovery: cp.legacyPendingRecovery,
              recoveredVia: cp.recoveredVia,
              legacyFormat: cp.legacyFormat,
              recoveryStatus: cp.recoveryStatus,
            })),
            localProviders,
            user.uid
          );
          savedProvidersRef.current = merged;
        } catch {
          // Offline/transient Firestore fallback: retain verified owner-scoped cache
          if (savedProvidersRef.current.length === 0) {
            savedProvidersRef.current = loadLocalProviders(user.uid);
          }
        }
      }

      if (savedProvidersRef.current.length > 0) {
        const synced = await pushProvidersToServer(savedProvidersRef.current, {
          ownerUid,
          force: reason === 'boot_changed' || reason === 'session_401',
        });
        if (synced && (reason === 'boot_changed' || reason === 'session_401')) {
          if (synced.providers) setProviders(synced.providers);
          if (synced.available) setAvailableProviders(synced.available);
        }
      }
      if (reason === 'boot_changed' || reason === 'session_401') {
        const latestVault = await fetchServerVaultStatus().catch(() => null);
        if (latestVault) setVaultStatus(latestVault);
        notifyZkVaultRefresh(reason);
      }
    });

    let lastProbeAt = 0;
    const probeBackendBoot = () => {
      const now = Date.now();
      if (now - lastProbeAt < 5000) return;
      lastProbeAt = now;
      apiFetch('/api/health').catch(() => {});
    };
    window.addEventListener('focus', probeBackendBoot);
    window.addEventListener('online', probeBackendBoot);

    return () => {
      registerProviderRecoveryHandler(null);
      window.removeEventListener('focus', probeBackendBoot);
      window.removeEventListener('online', probeBackendBoot);
    };
  }, [pushProvidersToServer]);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      cloudUserRef.current = user;
      setCloudUser(user);
      setAuthReady(true);
      if (user) {
        const prevOwner = activeOwnerUidRef.current;
        const switchedAccount =
          prevOwner !== 'local' && prevOwner !== user.uid;
        if (switchedAccount) {
          savedProvidersRef.current = [];
          resetBootSyncState();
          lastSyncedSignatureRef.current = '';
        }
        activeOwnerUidRef.current = user.uid;
        setClientOwnerUid(user.uid);
        persistenceSyncManager.setOwnerUid(user.uid);
        registerFirebaseTokenProvider((forceRefresh) =>
          user.getIdToken(Boolean(forceRefresh))
        );
        try {
          setStatusMessage('Iniciando espacio privado en MINATO Beta...');
          const idToken = await user.getIdToken();
          await exchangeFirebaseIdToken(idToken);
          const profile = await ensureUserWorkspaceInitialized(user);
          if (profile.settings?.researchModeDefault) {
            setChatResearchMode(profile.settings.researchModeDefault);
          }

          const [{ providers: cloudProviders, diagnostics }, currentVaultStatus] =
            await Promise.all([
              listUserProvidersDetailed(user.uid),
              fetchServerVaultStatus().catch(() => null),
            ]);
          setProviderDiagnostics(diagnostics);
          if (currentVaultStatus) {
            setVaultStatus(currentVaultStatus);
          }

          const activeKeyId = currentVaultStatus?.activeKeyId?.trim() || '';
          const canSealToV3 = Boolean(
            currentVaultStatus &&
              !currentVaultStatus.locked &&
              currentVaultStatus.canSealNewCredentials !== false &&
              currentVaultStatus.keySource !== 'unconfigured'
          );
          const isLegacyServerCipher = (raw?: string) => {
            const trimmed = String(raw || '').trim();
            return trimmed.startsWith('enc:v2:') || trimmed.startsWith('enc:v1:');
          };
          const isZkEncV3 = (raw?: string) => {
            const kid = extractEncV3KeyId(raw);
            return Boolean(kid && /^zk[0-9a-f]{6}$/i.test(kid));
          };
          const isOutdatedEncV3 = (raw?: string) => {
            const kid = extractEncV3KeyId(raw);
            // Never auto-migrate Zero-Knowledge vault credentials (zk*) during login.
            // They must only be decrypted/re-sealed by explicit user action after unlocking their ZK vault.
            if (!kid || isZkEncV3(raw)) return false;
            return Boolean(
              activeKeyId &&
                activeKeyId !== 'unconfigured' &&
                kid !== activeKeyId
            );
          };
          const needsBackendReseal = (raw?: string) =>
            isLegacyServerCipher(raw) || isOutdatedEncV3(raw);
          const migrationCandidates = cloudProviders.filter(
            (cp) =>
              (cp.needsMigrationToV2 &&
                !cp.decryptionError &&
                (Boolean(cp.key) || cp.backupKeys.some((b) => Boolean(b.key)))) ||
              ((cp.needsLegacyUpgrade ||
                isOutdatedEncV3(cp.sealedKey) ||
                cp.backupKeys.some((b) => isOutdatedEncV3(b.sealedKey))) &&
                (needsBackendReseal(cp.sealedKey) ||
                  cp.backupKeys.some((b) => needsBackendReseal(b.sealedKey))))
          );
          if (migrationCandidates.length > 0 && !localOnlyCloudKeysRef.current && canSealToV3) {
            for (const cp of migrationCandidates) {
              const primarySource =
                cp.key || (needsBackendReseal(cp.sealedKey) ? cp.sealedKey || '' : '');
              const upgradeBackups = cp.backupKeys.filter(
                (b) => Boolean(b.key) || (!b.key && needsBackendReseal(b.sealedKey))
              );
              const trySealSlots = async (
                usePlainOnly: boolean
              ): Promise<boolean> => {
                const pSrc = usePlainOnly ? cp.key || '' : primarySource;
                const bSrcList = usePlainOnly
                  ? cp.backupKeys.filter((b) => Boolean(b.key))
                  : upgradeBackups;
                if (!pSrc && bSrcList.length === 0) return false;
                const sealedRes = await sealSecretsViaServerVault({
                  providerName: cp.name,
                  ...(pSrc ? { secret: pSrc } : {}),
                  ...(bSrcList.length > 0
                    ? {
                        backupSecrets: bSrcList.map(
                          (b) => b.key || b.sealedKey || ''
                        ),
                      }
                    : {}),
                });
                if (!sealedRes.verified || sealedRes.format !== 'enc_v3') {
                  return false;
                }
                let bIdx = 0;
                const migratedBackups = cp.backupKeys.map((b) => {
                  const shouldSeal = usePlainOnly
                    ? Boolean(b.key)
                    : Boolean(b.key) || (!b.key && needsBackendReseal(b.sealedKey));
                  if (!shouldSeal) return b;
                  const sealedBackup = sealedRes.sealedBackups?.[bIdx++] || '';
                  if (!sealedBackup.startsWith('enc:v3:')) return b;
                  return {
                    ...b,
                    key: '',
                    sealedKey: sealedBackup,
                  };
                });
                const migratedPrimarySealed = pSrc
                  ? sealedRes.sealed || cp.sealedKey
                  : cp.sealedKey;
                if (pSrc && !migratedPrimarySealed?.startsWith('enc:v3:')) {
                  return false;
                }
                await saveUserProvider(user.uid, {
                  name: cp.name,
                  type: cp.type,
                  url: cp.url,
                  model: cp.model,
                  key: '',
                  ...(migratedPrimarySealed
                    ? { sealedKey: migratedPrimarySealed }
                    : {}),
                  backupKeys: migratedBackups,
                  enabled: cp.enabled,
                  priority: cp.priority,
                });
                cp.key = '';
                cp.sealedKey = migratedPrimarySealed;
                cp.hasKey = Boolean(migratedPrimarySealed || cp.hasKey);
                cp.backupKeys = migratedBackups;
                cp.needsMigrationToV2 = false;
                cp.needsLegacyUpgrade = migratedBackups.some((b) =>
                  isLegacyServerCipher(b.sealedKey)
                );
                cp.legacyPendingRecovery = false;
                return true;
              };

              try {
                await trySealSlots(false);
              } catch {
                // Case B or partial mixed doc: seal any plaintext slots if present,
                // while preserving unreadable legacy enc:v2/enc:v1 intact in Firestore.
                let partialOk = false;
                if (cp.needsMigrationToV2) {
                  try {
                    partialOk = await trySealSlots(true);
                  } catch {
                    partialOk = false;
                  }
                }
                if (!partialOk && cp.needsLegacyUpgrade) {
                  cp.legacyPendingRecovery = true;
                }
              }
            }
          }

          const localProviders = loadLocalProviders(user.uid);
          const { merged, toUploadToCloud } = mergeProviderLists(
            cloudProviders.map((cp) => ({
              name: cp.name,
              type: cp.type,
              url: cp.url,
              model: cp.model,
              key: cp.key,
              sealedKey: cp.sealedKey,
              hasKey: cp.hasKey,
              backupKeys: cp.backupKeys || [],
              enabled: cp.enabled,
              priority: cp.priority,
              decryptionError: cp.decryptionError,
              configurationIssue: cp.configurationIssue,
              needsMigrationToV2: cp.needsMigrationToV2,
              needsLegacyUpgrade: cp.needsLegacyUpgrade,
              legacyPendingRecovery: cp.legacyPendingRecovery,
              recoveredVia: cp.recoveredVia,
              legacyFormat: cp.legacyFormat,
              recoveryStatus: cp.recoveryStatus,
            })),
            localProviders,
            user.uid
          );
          savedProvidersRef.current = merged;

          for (const item of toUploadToCloud) {
            try {
              const cloudPayload = localOnlyCloudKeysRef.current
                ? { ...item, key: '', sealedKey: undefined, clearKey: true, backupKeys: [] }
                : item;
              await saveUserProvider(user.uid, cloudPayload);
            } catch {
              // non-blocking upload of local pre-login metadata/keys
            }
          }

          if (merged.length > 0 || switchedAccount) {
            await pushProvidersToServer(merged, {
              ownerUid: user.uid,
              clearSession: switchedAccount,
              force: true,
            });
          }

          if (profile.lastActiveProjectId || profile.lastActiveProjectPath) {
            await apiFetch('/api/workspace/projects/active', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                projectId: profile.lastActiveProjectId || undefined,
                folderPath: profile.lastActiveProjectPath || undefined,
              }),
            }).catch(() => {});
          }

          const [avail] = await Promise.all([
            refreshProviders(),
            refreshWorkspace(),
            refreshConversations(undefined, user),
          ]);
          if (
            profile.selectedProvider &&
            avail.includes(profile.selectedProvider)
          ) {
            saveSelectedProviderLocal(profile.selectedProvider);
            setSelectedProvider(profile.selectedProvider);
          }
          await persistenceSyncManager.flushOfflineQueue();
          const pendingRecoveryNames = cloudProviders
            .filter((cp) => cp.decryptionError || cp.legacyPendingRecovery)
            .map((cp) => cp.name);
          setStatusMessage(
            diagnostics.permissionDenied
              ? 'Error de permisos en Firestore al recuperar proveedores'
              : diagnostics.firebaseUnavailable
                ? 'Sin conexión con Firebase Firestore al recuperar proveedores'
                : pendingRecoveryNames.length > 0
                  ? `MINATO Beta listo (${user.email || 'Google'}) · Credenciales legadas pendientes de recuperación: ${pendingRecoveryNames.join(', ')}`
                  : `MINATO Beta listo (${user.email || 'Google'})`
          );
        } catch (err: unknown) {
          setStatusMessage('Error al sincronizar con Firestore');
          await showAlert(
            'Error de sincronización',
            err instanceof Error ? err.message : String(err)
          );
        } finally {
          authInitResolveRef.current?.();
          authInitResolveRef.current = null;
        }
      } else {
        const prevOwner = activeOwnerUidRef.current;
        const wasCloudUser = prevOwner !== 'local';
        if (wasCloudUser) {
          clearLocalProviders(prevOwner);
          resetBootSyncState();
          lastSyncedSignatureRef.current = '';
          setProviderDiagnostics(null);
        }
        registerFirebaseTokenProvider(null);
        if (wasCloudUser) {
          await clearFirebaseSession();
        }
        activeOwnerUidRef.current = 'local';
        setClientOwnerUid(null);
        persistenceSyncManager.setOwnerUid('local');
        const localProviders = loadLocalProviders('local');
        savedProvidersRef.current = localProviders;
        if (localProviders.length > 0 || wasCloudUser) {
          await pushProvidersToServer(localProviders, {
            ownerUid: 'local',
            clearSession: wasCloudUser,
            force: wasCloudUser,
          });
        }
        if (wasCloudUser) {
          setProjectRecords([]);
          setActiveProjectId('');
          setActiveProjectPath('');
        }
        await refreshProviders();
        await refreshWorkspace();
        await refreshConversations(undefined, null);
        setStatusMessage('Sesión local lista');
        authInitResolveRef.current?.();
        authInitResolveRef.current = null;
      }
    });
    return unsubscribe;
  }, []);

  const handleGoogleSignIn = async () => {
    setAuthBusy(true);
    try {
      await signInWithGoogle();
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      if (rawMsg.includes('auth/unauthorized-domain')) {
        const host = window.location.hostname;
        const projectId = auth.app.options.projectId || '';
        await showAlert(
          'Dominio no autorizado en Firebase',
          `Este dominio (${host}) aún no está autorizado en Firebase Authentication.\n\nPara iniciar sesión con tu cuenta existente, abre Firebase Console → Authentication → Settings → Authorized domains${projectId ? ` (proyecto: ${projectId})` : ''} y agrega:\n${host}`
        );
      } else {
        await showAlert('Inicio de sesión', rawMsg);
      }
    } finally {
      setAuthBusy(false);
    }
  };

  const handleGoogleSignOut = async () => {
    const ok = await showConfirm(
      'Cerrar sesión de nube',
      'Tus datos seguirán guardados de forma segura en Firebase Firestore. ¿Desconectar esta sesión?',
      'info'
    );
    if (!ok) return;
    setAuthBusy(true);
    try {
      await clearFirebaseSession();
      await signOutUser();
    } finally {
      setAuthBusy(false);
    }
  };


  const handleCreateConversation = async (projectIdOverride?: string) => {
    const linkedProjectId =
      projectIdOverride !== undefined
        ? projectIdOverride || undefined
        : activeProjectId || undefined;
    if (cloudUser) {
      let created: Conversation | null = null;
      await persistenceSyncManager.runConfirmedSave(
        'conv_create',
        async () => {
          created = await createUserConversation(
            cloudUser.uid,
            'Nueva conversación',
            {
              projectId: linkedProjectId,
            }
          );
        },
        undefined
      );
      if (created) {
        await refreshConversations((created as Conversation).id, cloudUser);
      }
      return;
    }
    const now = new Date().toISOString();
    const created: Conversation = {
      id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: 'Nueva conversación',
      ...(linkedProjectId ? { projectId: linkedProjectId } : {}),
      created_at: now,
      updated_at: now,
      message_count: 0,
    };
    const next = [created, ...loadLocalConversations()];
    saveLocalConversations(next);
    saveLocalMessagesForConversation(created.id, []);
    setConversations(next);
    setActiveConversationId(created.id);
    setMessages([]);
  };

  const handleRenameConversation = async (targetId?: string) => {
    const conv = conversations.find(
      (c) => c.id === (targetId || activeConversationId)
    );
    if (!conv) return;
    const newTitle = await showPrompt(
      'Renombrar conversación',
      'Nuevo título:',
      conv.title
    );
    if (newTitle === null) return;
    if (cloudUser) {
      try {
        await persistenceSyncManager.runConfirmedSave(
          `conv_rename_${conv.id}`,
          async () => {
            await renameUserConversation(cloudUser.uid, conv.id, newTitle);
          }
        );
        await refreshConversations(conv.id, cloudUser);
      } catch (err: unknown) {
        await showAlert(
          'MINATO Beta',
          err instanceof Error ? err.message : String(err)
        );
      }
      return;
    }
    const clean = newTitle.trim();
    if (!clean) {
      await showAlert(
        'MINATO Beta',
        'El título de la conversación no puede estar vacío.'
      );
      return;
    }
    const next = loadLocalConversations().map((c) =>
      c.id === conv.id
        ? { ...c, title: clean, updated_at: new Date().toISOString() }
        : c
    );
    saveLocalConversations(next);
    setConversations(next);
  };

  const handleDeleteConversation = async (targetId?: string) => {
    const conv = conversations.find(
      (c) => c.id === (targetId || activeConversationId)
    );
    if (!conv) return;
    const ok = await showConfirm(
      'Eliminar conversación definitivamente',
      `¿Eliminar permanentemente la conversación '${conv.title}' y su historial?`,
      'danger'
    );
    if (!ok) return;
    if (cloudUser) {
      await persistenceSyncManager.runConfirmedSave(
        `conv_del_${conv.id}`,
        async () => {
          await deleteUserConversation(cloudUser.uid, conv.id);
        }
      );
      await refreshConversations(undefined, cloudUser);
      return;
    }
    deleteLocalConversationData(conv.id);
    await refreshConversations(undefined, null);
  };

  const handleArchiveConversation = async (
    conversationId: string,
    archived: boolean
  ) => {
    setConversations((prev) => {
      const next = prev.map((c) =>
        c.id === conversationId
          ? { ...c, archived, updated_at: new Date().toISOString() }
          : c
      );
      if (!cloudUser) saveLocalConversations(next);
      return next;
    });
    if (cloudUser) {
      await persistenceSyncManager.runConfirmedSave(
        `conv_arch_${conversationId}`,
        async () => {
          await updateUserConversation(cloudUser.uid, conversationId, {
            archived,
          });
        },
        {
          key: `conv_arch_${conversationId}`,
          label: archived ? 'Archivar conversación' : 'Desarchivar conversación',
          payload: {
            kind: 'conv_update',
            conversationId,
            patch: { archived },
          },
        }
      );
    }
  };

  const handleTrashConversation = async (conversationId: string) => {
    const deletedAt = new Date().toISOString();
    setConversations((prev) => {
      const next = prev.map((c) =>
        c.id === conversationId ? { ...c, deletedAt } : c
      );
      if (!cloudUser) saveLocalConversations(next);
      return next;
    });
    if (cloudUser) {
      await persistenceSyncManager.runConfirmedSave(
        `conv_trash_${conversationId}`,
        async () => {
          await updateUserConversation(cloudUser.uid, conversationId, {
            deletedAt,
          });
        }
      );
    }
  };

  const handleRestoreConversation = async (conversationId: string) => {
    setConversations((prev) => {
      const next = prev.map((c) =>
        c.id === conversationId ? { ...c, deletedAt: null } : c
      );
      if (!cloudUser) saveLocalConversations(next);
      return next;
    });
    if (cloudUser) {
      await persistenceSyncManager.runConfirmedSave(
        `conv_restore_${conversationId}`,
        async () => {
          await updateUserConversation(cloudUser.uid, conversationId, {
            deletedAt: null,
          });
        }
      );
    }
  };

  const handleLinkConversationProject = async (
    conversationId: string,
    projectId: string
  ) => {
    setConversations((prev) => {
      const next = prev.map((c) =>
        c.id === conversationId
          ? {
              ...c,
              projectId: projectId || undefined,
              updated_at: new Date().toISOString(),
            }
          : c
      );
      if (!cloudUser) saveLocalConversations(next);
      return next;
    });
    if (cloudUser) {
      await persistenceSyncManager.runConfirmedSave(
        `conv_proj_${conversationId}`,
        async () => {
          await updateUserConversation(cloudUser.uid, conversationId, {
            projectId,
          });
        },
        {
          key: `conv_proj_${conversationId}`,
          label: 'Vincular conversación a proyecto',
          payload: {
            kind: 'conv_update',
            conversationId,
            patch: { projectId },
          },
        }
      );
    }
  };

  const handlePersistProvider = useCallback(
    async (input: {
      name: string;
      oldName?: string;
      type: ProviderType;
      url: string;
      model: string;
      key?: string;
      keepExistingKey?: boolean;
      clearKey?: boolean;
      enabled: boolean;
      priority: number;
    }) => {
      const { list, saved } = upsertLocalProvider(
        savedProvidersRef.current,
        input,
        activeOwnerUidRef.current
      );
      savedProvidersRef.current = list;
      if (cloudUser) {
        const cleanInput = sanitizeClientApiKey(input.key || '');
        const keepKey = Boolean(
          input.keepExistingKey || (!cleanInput && !input.clearKey && saved.hasKey)
        );
        const cloudPayload = localOnlyCloudKeysRef.current
          ? {
              name: saved.name,
              oldName: input.oldName,
              type: saved.type,
              url: saved.url,
              model: saved.model,
              key: '',
              sealedKey: undefined,
              clearKey: true,
              backupKeys: [],
              enabled: saved.enabled,
              priority: saved.priority,
            }
          : {
              name: saved.name,
              oldName: input.oldName,
              type: saved.type,
              url: saved.url,
              model: saved.model,
              key: saved.key,
              ...(saved.sealedKey ? { sealedKey: saved.sealedKey } : {}),
              keepExistingKey: keepKey,
              ...(input.clearKey ? { clearKey: true } : {}),
              backupKeys: saved.backupKeys,
              enabled: saved.enabled,
              priority: saved.priority,
            };
        const saveRes = await saveUserProvider(cloudUser.uid, cloudPayload);
        if (saveRes.sealedKey && !localOnlyCloudKeysRef.current) {
          savedProvidersRef.current = savedProvidersRef.current.map((p) =>
            p.name === saved.name
              ? {
                  ...p,
                  sealedKey: saveRes.sealedKey,
                  hasKey: true,
                  decryptionError: undefined,
                  configurationIssue: undefined,
                }
              : p
          );
        }
      }
    },
    [cloudUser]
  );

  const handleToggleLocalOnlyCloudKeys = useCallback(
    async (localOnly: boolean) => {
      setLocalOnlyCloudKeys(localOnly);
      localOnlyCloudKeysRef.current = localOnly;
      saveLocalOnlyCloudKeysPref(localOnly);
      if (cloudUser) {
        for (const item of savedProvidersRef.current) {
          try {
            await saveUserProvider(
              cloudUser.uid,
              localOnly
                ? { ...item, key: '', sealedKey: undefined, clearKey: true, backupKeys: [] }
                : { ...item, keepExistingKey: Boolean(!item.key && item.hasKey) }
            );
          } catch {
            // ignore individual sync errors
          }
        }
        setStatusMessage(
          localOnly
            ? 'Privacidad activa: API keys solo en este navegador (metadatos en Firestore)'
            : 'Claves respaldadas en tu colección privada de Firestore'
        );
      }
    },
    [cloudUser]
  );

  const handleDeletePersistedProvider = useCallback(
    async (name: string) => {
      savedProvidersRef.current = deleteLocalProvider(
        savedProvidersRef.current,
        name,
        activeOwnerUidRef.current
      );
      if (cloudUser) {
        await deleteUserProvider(cloudUser.uid, name);
      }
    },
    [cloudUser]
  );

  const handleRotateProviderKey = useCallback(
    async (input: {
      name: string;
      newKey?: string;
      backupIndex?: number;
      label?: string;
      archiveOldKey?: boolean;
      markOldExhausted?: boolean;
      reactivateBackupIndex?: number;
      deleteBackupIndex?: number;
      fallbackMeta?: {
        type: ProviderType;
        url: string;
        model: string;
        enabled: boolean;
        priority: number;
      };
    }) => {
      // Ensure server has the provider record before rotating if server restarted
      if (savedProvidersRef.current.length > 0) {
        await pushProvidersToServer(savedProvidersRef.current);
      }
      const res = await apiFetch('/api/providers/rotate-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      await readJsonResponse(res, 'No se pudo cambiar la clave del proveedor.');

      const existingProvider = providers.find((p) => p.name === input.name);
      const meta =
        input.fallbackMeta ||
        (existingProvider
          ? {
              type: existingProvider.type,
              url: existingProvider.url,
              model: existingProvider.model,
              enabled: existingProvider.enabled,
              priority: existingProvider.priority,
            }
          : undefined);

      const { list, updated } = rotateLocalProviderKey(
        savedProvidersRef.current,
        input.name,
        input,
        meta,
        activeOwnerUidRef.current
      );
      savedProvidersRef.current = list;
      if (cloudUser && updated) {
        await saveUserProvider(
          cloudUser.uid,
          localOnlyCloudKeysRef.current
            ? { ...updated, key: '', sealedKey: undefined, backupKeys: [] }
            : updated
        );
      }
      await refreshProviders();
    },
    [cloudUser, providers, pushProvidersToServer, refreshProviders]
  );

  const persistRecordLocalAndCloud = useCallback(
    async (updatedRecord: SavedProviderRecord, nextList: SavedProviderRecord[]) => {
      savedProvidersRef.current = nextList;
      saveLocalProviders(nextList, activeOwnerUidRef.current);
      if (cloudUser) {
        await saveUserProvider(
          cloudUser.uid,
          localOnlyCloudKeysRef.current
            ? { ...updatedRecord, key: '', sealedKey: undefined, backupKeys: [] }
            : updatedRecord
        );
      }
    },
    [cloudUser]
  );

  const handleAddPoolKeys = useCallback(
    async (
      providerName: string,
      keys: Array<{
        label?: string;
        key: string;
        enabled?: boolean;
        priority?: number;
        weight?: number;
      }>
    ) => {
      if (savedProvidersRef.current.length > 0) {
        await pushProvidersToServer(savedProvidersRef.current);
      }
      const res = await apiFetch(
        `/api/providers/${encodeURIComponent(providerName)}/keys`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys }),
        }
      );
      const data = await readJsonResponse<{
        provider?: PublicProvider;
        providers?: PublicProvider[];
        available?: string[];
        resilience?: ResilienceOverviewSnapshot;
      }>(res, 'No se pudieron agregar las claves.');

      const existingLocal = savedProvidersRef.current.find(
        (p) => p.name === providerName
      );
      if (existingLocal) {
        let primary = existingLocal.key;
        const preserveSealedPrimary =
          !primary && Boolean(existingLocal.sealedKey || existingLocal.hasKey);
        const backups = [...(existingLocal.backupKeys || [])];
        for (const k of keys) {
          const clean = sanitizeClientApiKey(k.key);
          if (!clean) continue;
          if (!primary && !preserveSealedPrimary) {
            primary = clean;
            continue;
          }
          if (clean === primary || backups.some((b) => sanitizeClientApiKey(b.key) === clean)) {
            continue;
          }
          backups.push({
            label: k.label?.trim() || `Key ${backups.length + 2}`,
            key: clean,
            exhausted: false,
            enabled: k.enabled !== false,
            priority: k.priority,
            weight: k.weight,
          });
        }
        const updatedRecord: SavedProviderRecord = {
          ...existingLocal,
          key: primary,
          ...(primary ? { sealedKey: undefined } : {}),
          backupKeys: sanitizeBackupKeys(backups, primary),
        };
        const nextList = savedProvidersRef.current.map((p) =>
          p.name === providerName ? updatedRecord : p
        );
        await persistRecordLocalAndCloud(updatedRecord, nextList);
      }

      if (data.providers) setProviders(data.providers);
      if (data.available) setAvailableProviders(data.available);
      if (data.resilience) setResilienceOverview(data.resilience);
    },
    [persistRecordLocalAndCloud, pushProvidersToServer]
  );

  const handleUpdatePoolKey = useCallback(
    async (
      providerName: string,
      keyId: string,
      patch: {
        label?: string;
        key?: string;
        enabled?: boolean;
        exhausted?: boolean;
        priority?: number;
        weight?: number;
        reactivate?: boolean;
      },
      metaHint?: { keyPreview?: string; slot?: 'primary' | 'backup'; backupIndex?: number }
    ) => {
      if (savedProvidersRef.current.length > 0) {
        await pushProvidersToServer(savedProvidersRef.current);
      }
      const res = await apiFetch(
        `/api/providers/${encodeURIComponent(providerName)}/keys/${encodeURIComponent(keyId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        }
      );
      const data = await readJsonResponse<{
        providers?: PublicProvider[];
        available?: string[];
        resilience?: ResilienceOverviewSnapshot;
      }>(res, 'No se pudo actualizar la clave.');

      const existingLocal = savedProvidersRef.current.find(
        (p) => p.name === providerName
      );
      if (existingLocal) {
        let nextPrimary = existingLocal.key;
        const backups = [...(existingLocal.backupKeys || [])];
        const isPrimary =
          metaHint?.slot === 'primary' ||
          (metaHint?.keyPreview &&
            maskClientApiKey(existingLocal.key) === metaHint.keyPreview);
        if (isPrimary) {
          if (patch.key) {
            nextPrimary = sanitizeClientApiKey(patch.key);
          }
        } else {
          const idx = backups.findIndex(
            (b, i) =>
              b.id === keyId ||
              (metaHint?.keyPreview &&
                maskClientApiKey(b.key) === metaHint.keyPreview) ||
              (typeof metaHint?.backupIndex === 'number' &&
                metaHint.backupIndex === i)
          );
          if (idx >= 0) {
            const cur = backups[idx];
            backups[idx] = {
              ...cur,
              label: patch.label ?? cur.label,
              key: patch.key ? sanitizeClientApiKey(patch.key) : cur.key,
              enabled: patch.enabled ?? cur.enabled,
              exhausted:
                patch.reactivate || patch.exhausted === false
                  ? false
                  : patch.exhausted ?? cur.exhausted,
              priority: patch.priority ?? cur.priority,
              weight: patch.weight ?? cur.weight,
            };
          }
        }
        const updatedRecord: SavedProviderRecord = {
          ...existingLocal,
          key: nextPrimary,
          ...(isPrimary && patch.key ? { sealedKey: undefined } : {}),
          backupKeys: sanitizeBackupKeys(backups, nextPrimary),
        };
        const nextList = savedProvidersRef.current.map((p) =>
          p.name === providerName ? updatedRecord : p
        );
        await persistRecordLocalAndCloud(updatedRecord, nextList);
      }

      if (data.providers) setProviders(data.providers);
      if (data.available) setAvailableProviders(data.available);
      if (data.resilience) setResilienceOverview(data.resilience);
    },
    [persistRecordLocalAndCloud, pushProvidersToServer]
  );

  const handleDeletePoolKey = useCallback(
    async (
      providerName: string,
      keyId: string,
      metaHint?: { keyPreview?: string; slot?: 'primary' | 'backup'; backupIndex?: number }
    ) => {
      if (savedProvidersRef.current.length > 0) {
        await pushProvidersToServer(savedProvidersRef.current);
      }
      const res = await apiFetch(
        `/api/providers/${encodeURIComponent(providerName)}/keys/${encodeURIComponent(keyId)}`,
        { method: 'DELETE' }
      );
      const data = await readJsonResponse<{
        providers?: PublicProvider[];
        available?: string[];
        resilience?: ResilienceOverviewSnapshot;
      }>(res, 'No se pudo eliminar la clave.');

      const existingLocal = savedProvidersRef.current.find(
        (p) => p.name === providerName
      );
      if (existingLocal) {
        let nextPrimary = existingLocal.key;
        const backups = [...(existingLocal.backupKeys || [])];
        const isPrimary =
          metaHint?.slot === 'primary' ||
          (metaHint?.keyPreview &&
            maskClientApiKey(existingLocal.key) === metaHint.keyPreview);
        if (isPrimary) {
          const promoted = backups.shift();
          nextPrimary = promoted ? sanitizeClientApiKey(promoted.key) : '';
        } else {
          const idx = backups.findIndex(
            (b, i) =>
              b.id === keyId ||
              (metaHint?.keyPreview &&
                maskClientApiKey(b.key) === metaHint.keyPreview) ||
              (typeof metaHint?.backupIndex === 'number' &&
                metaHint.backupIndex === i)
          );
          if (idx >= 0) backups.splice(idx, 1);
        }
        const updatedRecord: SavedProviderRecord = {
          ...existingLocal,
          key: nextPrimary,
          ...(isPrimary ? { sealedKey: undefined } : {}),
          backupKeys: sanitizeBackupKeys(backups, nextPrimary),
        };
        const nextList = savedProvidersRef.current.map((p) =>
          p.name === providerName ? updatedRecord : p
        );
        await persistRecordLocalAndCloud(updatedRecord, nextList);
      }

      if (data.providers) setProviders(data.providers);
      if (data.available) setAvailableProviders(data.available);
      if (data.resilience) setResilienceOverview(data.resilience);
    },
    [persistRecordLocalAndCloud, pushProvidersToServer]
  );

  const handleTestPoolKey = useCallback(
    async (providerName: string, keyId: string) => {
      if (savedProvidersRef.current.length > 0) {
        await pushProvidersToServer(savedProvidersRef.current);
      }
      const res = await apiFetch(
        `/api/providers/${encodeURIComponent(providerName)}/keys/${encodeURIComponent(keyId)}/test`,
        { method: 'POST' }
      );
      const data = await readJsonResponse<{
        ok: boolean;
        message: string;
        providers?: PublicProvider[];
        available?: string[];
        resilience?: ResilienceOverviewSnapshot;
      }>(res, 'Error probando API Key.');
      if (data.providers) setProviders(data.providers);
      if (data.available) setAvailableProviders(data.available);
      if (data.resilience) setResilienceOverview(data.resilience);
      return { ok: data.ok, message: data.message };
    },
    [pushProvidersToServer]
  );

  const handleUpdateResilienceBudget = useCallback(
    async (patch: Partial<ResilienceBudgetConfig>) => {
      const res = await apiFetch('/api/providers/resilience/budget', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await readJsonResponse<{
        resilience?: ResilienceOverviewSnapshot;
      }>(res, 'No se pudo actualizar la política de resiliencia.');
      if (data.resilience) setResilienceOverview(data.resilience);
    },
    []
  );

  const handleUpdateStudioSettings = useCallback(
    async (patch: Partial<StudioSettings>) => {
      try {
        const ok = await persistenceSyncManager.runConfirmedSave(
          'studio_settings',
          async () => {
            const res = await apiFetch('/api/settings', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(patch),
            });
            const data = await readJsonResponse<{ settings: StudioSettings }>(
              res,
              'Error actualizando configuración.'
            );
            setStudioSettings(data.settings);
            if (cloudUserRef.current) {
              await saveUserWorkspacePrefs(cloudUserRef.current.uid, {
                settings: patch,
              });
            }
            if (patch.researchModeDefault) {
              setChatResearchMode(patch.researchModeDefault);
            }
            await refreshCatalog(data.settings.freeModeOnly);
            await refreshStatus();
            setStatusMessage(
              data.settings.freeModeOnly
                ? 'Modo 100% Gratuito activo'
                : 'Modo Mixto activo (Gratis + Pago)'
            );
          },
          {
            key: 'studio_settings',
            label: 'Ajustes del estudio',
            payload: { kind: 'settings', patch },
          }
        );
        if (!ok && navigator.onLine) {
          throw new Error(
            persistenceSyncManager.getSnapshot().lastError ||
              'Error actualizando configuración.'
          );
        }
      } catch (err: unknown) {
        await showAlert(
          'Configuración',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [refreshCatalog, refreshStatus, showAlert]
  );

  const handleUpdateConversationInstructions = useCallback(
    (conversationId: string, instructions: string) => {
      setConversations((prev) => {
        const next = prev.map((c) =>
          c.id === conversationId ? { ...c, customInstructions: instructions } : c
        );
        if (!cloudUser) {
          saveLocalConversations(next);
        }
        return next;
      });
      if (cloudUser) {
        const delayMs = Math.max(1000, studioSettings.autoSaveDelayMs || 1200);
        persistenceSyncManager.scheduleSave(
          `conv_instr_${conversationId}`,
          async () => {
            await updateUserConversation(cloudUser.uid, conversationId, {
              customInstructions: instructions,
            });
          },
          delayMs,
          {
            key: `conv_instr_${conversationId}`,
            label: 'Instrucciones de conversación',
            payload: {
              kind: 'conv_update',
              conversationId,
              patch: { customInstructions: instructions },
            },
          }
        );
      }
    },
    [cloudUser, studioSettings.autoSaveDelayMs]
  );

  const handleSaveResearchToProject = useCallback(
    async (msg: ChatMessage, targetProjectId?: string) => {
      const pid = targetProjectId || activeProjectId;
      if (!pid) {
        await showAlert(
          'MINATO Beta',
          'Selecciona o crea un proyecto primero para guardar esta investigación.'
        );
        return;
      }
      const queryText =
        [...messages]
          .reverse()
          .find((m) => m.role === 'user')?.content || 'Investigación guardada';
      await persistenceSyncManager.runConfirmedSave(
        `save_research_${msg.id}`,
        async () => {
          const res = await apiFetch(
            `/api/research/projects/${encodeURIComponent(pid)}/research`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                query: queryText.slice(0, 1500),
                plan: msg.researchPlan || '',
                enginesUsed: Array.from(
                  new Set((msg.citations || []).map((c) => c.engine).filter(Boolean))
                ),
                findingsMarkdown: msg.content,
                citations: msg.citations || [],
                contradictions: msg.contradictions || [],
                staleWarnings: msg.staleWarnings || [],
              }),
            }
          );
          const data = await readJsonResponse<{ item?: ProjectResearchItem }>(
            res,
            'No se pudo guardar la investigación en el proyecto.'
          );
          if (cloudUserRef.current && data.item) {
            await saveUserProjectResearch(cloudUserRef.current.uid, data.item);
          }
          setStatusMessage('Investigación guardada en el proyecto activo');
        }
      );
    },
    [activeProjectId, messages, showAlert]
  );

  const sendChatAttempt = useCallback(
    async (
      text: string,
      onStreamUpdate: (info: {
        provider: string;
        model: string;
        text: string;
        researchStatus?: string;
        citations?: ResearchCitation[];
      }) => void,
      attachments: UploadedAttachment[] = [],
      options?: {
        skipUserAppend?: boolean;
        regenerate?: boolean;
        reducedContext?: boolean;
        documentIdsOverride?: string[];
        providerOverride?: string;
        modelOverride?: string;
        conversationIdOverride?: string;
      }
    ): Promise<boolean> => {
      const targetConvId =
        options?.conversationIdOverride || activeConversationId;
      if (!targetConvId) return false;

      if (chatAbortRef.current) {
        chatAbortRef.current.abort();
      }
      const abortController = new AbortController();
      chatAbortRef.current = abortController;
      activeStreamTextRef.current = '';
      setChatContextNotice(null);
      setChatContextOverflow(null);
      pendingAttemptRef.current = {
        conversationId: targetConvId,
        text,
        attachments,
        onStreamUpdate,
      };

      setBusy(true);
      const activeProviderName =
        options?.providerOverride ?? selectedProvider;
      const activeConv = conversations.find((c) => c.id === targetConvId);
      const docsToSend = options?.documentIdsOverride ?? [...chatSelectedDocIds];
      const displayText =
        text ||
        (attachments.length > 0 || docsToSend.length > 0
          ? 'Reconoce, valida y analiza el contenido de los archivos y documentos adjuntos.'
          : '');

      // Build complete prior conversation history (never drops context across providers!)
      let historySource = messages;
      if (options?.regenerate) {
        while (
          historySource.length > 0 &&
          historySource[historySource.length - 1].role === 'assistant'
        ) {
          historySource = historySource.slice(0, -1);
        }
        if (!cloudUser) {
          setMessages(historySource);
          saveLocalMessagesForConversation(targetConvId, historySource);
        }
      }
      if (options?.skipUserAppend && historySource.length > 0) {
        const lastMsg = historySource[historySource.length - 1];
        if (
          lastMsg.role === 'user' &&
          lastMsg.content.trim() === displayText.trim()
        ) {
          historySource = historySource.slice(0, -1);
        }
      }
      const previousHistory = formatHistoryForApi(historySource, 30);

      let autoTitle: string | undefined;
      if (activeConv && activeConv.title === 'Nueva conversación') {
        const base =
          displayText.trim() ||
          (attachments[0]?.filename
            ? `Archivo: ${attachments[0].filename}`
            : '');
        const singleLine = base.split(/\s+/).join(' ').trim();
        if (singleLine) {
          autoTitle =
            singleLine.slice(0, 45) + (singleLine.length > 45 ? '...' : '');
        }
      }

      if (!options?.skipUserAppend) {
        const optimisticUser: ChatMessage = {
          id: `local_${Date.now()}`,
          conversation_id: targetConvId,
          role: 'user',
          content: displayText,
          provider: activeProviderName,
          model: '',
          created_at: new Date().toISOString(),
          attachments: attachments.length > 0 ? attachments : undefined,
        };
        const nextLocalMsgs = [...messages, optimisticUser];
        setMessages(nextLocalMsgs);
        if (!cloudUser) {
          saveLocalMessagesForConversation(targetConvId, nextLocalMsgs);
          const nowIso = new Date().toISOString();
          const updatedConvs = loadLocalConversations().map((c) =>
            c.id === targetConvId
              ? {
                  ...c,
                  title: autoTitle || c.title,
                  updated_at: nowIso,
                  message_count: nextLocalMsgs.length,
                }
              : c
          );
          saveLocalConversations(updatedConvs);
          setConversations(updatedConvs);
        }
      }

      let failedProviderName =
        activeProviderName || availableProviders[0] || '';
      let isKeyError = false;
      let overflowMeta: ContextOverflowAlert | null = null;
      setStatusMessage(
        `Conectando con ${activeProviderName || availableProviders[0] || 'IA'}...`
      );

      let userTurnSaved = Boolean(options?.skipUserAppend) || !cloudUser;
      try {
        if (!providersSyncedRef.current && savedProvidersRef.current.length > 0) {
          await pushProvidersToServer(savedProvidersRef.current);
        }

        if (cloudUser && !options?.skipUserAppend) {
          await addUserMessage(
            cloudUser.uid,
            targetConvId,
            {
              role: 'user',
              content: displayText,
              provider: activeProviderName,
              model: '',
              attachments,
            },
            autoTitle
          );
          userTurnSaved = true;
        }

        const resolvedProviderName =
          activeProviderName || availableProviders[0] || '';
        const activeSavedConfig = resolvedProviderName
          ? savedProvidersRef.current.find(
              (p) => p.name === resolvedProviderName
            )
          : undefined;

        const requestStream = async () =>
          apiFetch('/api/chat/stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: abortController.signal,
            body: JSON.stringify({
              clientManaged: true,
              conversationId: targetConvId,
              history: previousHistory,
              message: text,
              provider: resolvedProviderName || undefined,
              modelOverride:
                options?.modelOverride || chatModelOverride || undefined,
              systemInstruction: activeConv?.customInstructions || undefined,
              allowPaid: !studioSettings.freeModeOnly,
              memoryProjectPath:
                chatUseProjectMemory && activeProjectPath
                  ? activeProjectPath
                  : undefined,
              documentIds: docsToSend,
              providerConfig: activeSavedConfig
                ? stripSecretsForRequest([activeSavedConfig])[0]
                : undefined,
              attachmentIds: attachments.map((a) => a.id),
              researchMode: chatResearchMode,
              bypassCache: chatBypassCache,
              useKnowledgeRag: chatUseKnowledgeRag,
              useGoogleSearch: chatResearchMode !== 'off',
              useUrlContext: chatResearchMode !== 'off',
              reducedContext: Boolean(options?.reducedContext),
              previousSummary:
                progressiveSummaryByConvRef.current[targetConvId] || undefined,
              previousInteractionId:
                !options?.regenerate && interactionIdsRef.current[targetConvId]
                  ? interactionIdsRef.current[targetConvId]
                  : undefined,
            }),
          });
        setChatSelectedDocIds([]);

        let res = await requestStream();
        if (res.status === 400 && savedProvidersRef.current.length > 0) {
          // If server restarted in memory, force full resync of all user providers and retry
          await pushProvidersToServer(savedProvidersRef.current, {
            ownerUid: activeOwnerUidRef.current,
            force: true,
          });
          res = await requestStream();
        }

        if (!res.ok) {
          if (res.status === 429) {
            const quotaBody = (await res.json().catch(() => null)) as {
              error?: string;
              communityQuota?: { alternatives?: string[]; reason?: string };
            } | null;
            const altText = quotaBody?.communityQuota?.alternatives?.length
              ? `\nAlternativas disponibles: ${quotaBody.communityQuota.alternatives.join(', ')}.`
              : '';
            throw new Error(
              (quotaBody?.error ||
                quotaBody?.communityQuota?.reason ||
                'Cuota compartida temporal alcanzada.') + altText
            );
          }
          await readJsonResponse(res, 'Error al enviar mensaje.');
        }

        const reader = res.body?.getReader();
        if (!reader) throw new Error('Stream no disponible.');
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let streamProvider = activeProviderName;
        let streamModel = '';
        let streamText = '';
        let liveResearchStatus = '';
        let liveCitations: ResearchCitation[] = [];
        let liveContradictions: ResearchContradiction[] = [];
        let liveStaleWarnings: string[] = [];
        let liveResearchPlan = '';
        let liveInteractionId = '';
        let donePayload: {
          provider: string;
          model: string;
          response: string;
          citations?: ResearchCitation[];
          researchPlan?: string;
          contradictions?: ResearchContradiction[];
          staleWarnings?: string[];
          interactionId?: string;
        } | null = null;

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const events = buffer.split(/\r?\n\r?\n/);
          buffer = events.pop() ?? '';

          for (const rawEvent of events) {
            for (const rawLine of rawEvent.split(/\r?\n/)) {
              const line = rawLine.trim();
              if (!line.startsWith('data:')) continue;
              const jsonStr = line.slice(5).trim();
              if (!jsonStr || jsonStr === '[DONE]') continue;
              let payload: {
                event?: string;
                provider?: string;
                model?: string;
                delta?: string;
                response?: string;
                error?: string;
                keyError?: boolean;
                nonDestructive?: boolean;
                keyId?: string;
                backupIndex?: number;
                newKeyPreview?: string;
                stage?: string;
                message?: string;
                detail?: string;
                tool?: string;
                status?: string;
                plan?: string;
                citations?: ResearchCitation[];
                contradictions?: ResearchContradiction[];
                staleWarnings?: string[];
                interactionId?: string;
                researchPlan?: string;
                estimatedTokensBefore?: number;
                estimatedTokensAfter?: number;
                maxInputTokens?: number;
                compactedComponents?: string[];
                retryPass?: boolean;
                progressiveSummary?: string;
                contextOverflow?: boolean;
                overflowComponent?: string;
                canRetryReduced?: boolean;
              };
              try {
                payload = JSON.parse(jsonStr);
              } catch {
                continue;
              }
              if (payload.event === 'context_optimized') {
                setChatContextNotice({
                  provider: payload.provider || streamProvider,
                  model: payload.model || streamModel,
                  estimatedTokensBefore: Number(payload.estimatedTokensBefore || 0),
                  estimatedTokensAfter: Number(payload.estimatedTokensAfter || 0),
                  maxInputTokens: Number(payload.maxInputTokens || 0),
                  compactedComponents: Array.isArray(payload.compactedComponents)
                    ? payload.compactedComponents.map(String)
                    : [],
                  retryPass: Boolean(payload.retryPass),
                });
                if (
                  typeof payload.progressiveSummary === 'string' &&
                  payload.progressiveSummary.trim()
                ) {
                  progressiveSummaryByConvRef.current[targetConvId] =
                    payload.progressiveSummary;
                }
              } else if (payload.event === 'research_status') {
                liveResearchStatus =
                  payload.message || payload.stage || 'Investigando...';
                setStatusMessage(liveResearchStatus);
                onStreamUpdate({
                  provider: streamProvider,
                  model: streamModel,
                  text: streamText,
                  researchStatus: liveResearchStatus,
                  citations: liveCitations,
                });
              } else if (payload.event === 'tool_event') {
                const toolText = payload.detail
                  ? `${payload.tool || 'herramienta'}: ${payload.detail}`
                  : `Ejecutando ${payload.tool || 'herramienta'} (${payload.status || 'ok'})`;
                liveResearchStatus = toolText;
                setStatusMessage(toolText);
                onStreamUpdate({
                  provider: streamProvider,
                  model: streamModel,
                  text: streamText,
                  researchStatus: liveResearchStatus,
                  citations: liveCitations,
                });
              } else if (payload.event === 'sources') {
                if (Array.isArray(payload.citations)) {
                  liveCitations = payload.citations;
                }
                if (Array.isArray(payload.contradictions)) {
                  liveContradictions = payload.contradictions;
                }
                if (Array.isArray(payload.staleWarnings)) {
                  liveStaleWarnings = payload.staleWarnings;
                }
                if (payload.plan) {
                  liveResearchPlan = payload.plan;
                }
                onStreamUpdate({
                  provider: streamProvider,
                  model: streamModel,
                  text: streamText,
                  researchStatus:
                    liveCitations.length > 0
                      ? `${liveCitations.length} fuente(s) consultada(s)`
                      : liveResearchStatus,
                  citations: liveCitations,
                });
              } else if (payload.event === 'interaction' && payload.interactionId) {
                liveInteractionId = payload.interactionId;
                interactionIdsRef.current[targetConvId] = payload.interactionId;
              } else if (payload.event === 'start') {
                streamProvider = payload.provider || streamProvider;
                streamModel = payload.model || '';
                setStatusMessage(
                  `Generando respuesta con ${streamProvider}${streamModel ? ` (${streamModel})` : ''}...`
                );
                onStreamUpdate({
                  provider: streamProvider,
                  model: streamModel,
                  text: streamText,
                  researchStatus: liveResearchStatus || undefined,
                  citations: liveCitations,
                });
              } else if (payload.event === 'key_rotated') {
                const rotProv = payload.provider || streamProvider;
                if (
                  !payload.nonDestructive &&
                  typeof payload.backupIndex === 'number'
                ) {
                  const { list, updated } = rotateLocalProviderKey(
                    savedProvidersRef.current,
                    rotProv,
                    {
                      backupIndex: payload.backupIndex,
                      archiveOldKey: true,
                      markOldExhausted: true,
                    },
                    undefined,
                    activeOwnerUidRef.current
                  );
                  savedProvidersRef.current = list;
                  if (cloudUser && updated) {
                    saveUserProvider(
                      cloudUser.uid,
                      localOnlyCloudKeysRef.current
                        ? { ...updated, key: '', sealedKey: undefined, backupKeys: [] }
                        : updated
                    ).catch(() => {});
                  }
                }
                refreshProviders().catch(() => {});
                setStatusMessage(
                  `Rotación automática en ${rotProv} → ${payload.newKeyPreview || 'respaldo'}`
                );
              } else if (payload.event === 'chunk') {
                if (payload.model) streamModel = payload.model;
                streamText += payload.delta || '';
                activeStreamTextRef.current = streamText;
                onStreamUpdate({
                  provider: streamProvider,
                  model: streamModel,
                  text: streamText,
                  researchStatus: liveResearchStatus || undefined,
                  citations: liveCitations,
                });
              } else if (payload.event === 'done') {
                const finalInteractionId =
                  payload.interactionId || liveInteractionId || undefined;
                if (finalInteractionId) {
                  interactionIdsRef.current[targetConvId] = finalInteractionId;
                }
                if (
                  typeof payload.progressiveSummary === 'string' &&
                  payload.progressiveSummary.trim()
                ) {
                  progressiveSummaryByConvRef.current[targetConvId] =
                    payload.progressiveSummary;
                }
                donePayload = {
                  provider: payload.provider || streamProvider,
                  model: payload.model || streamModel,
                  response: payload.response || streamText,
                  citations: Array.isArray(payload.citations)
                    ? payload.citations
                    : liveCitations,
                  researchPlan: payload.researchPlan || liveResearchPlan || undefined,
                  contradictions: Array.isArray(payload.contradictions)
                    ? payload.contradictions
                    : liveContradictions,
                  staleWarnings: Array.isArray(payload.staleWarnings)
                    ? payload.staleWarnings
                    : liveStaleWarnings,
                  interactionId: finalInteractionId,
                };
                const info = donePayload.model
                  ? `${donePayload.provider} (${donePayload.model})`
                  : donePayload.provider;
                setStatusMessage(`Respuesta recibida de ${info}`);
              } else if (payload.event === 'error') {
                failedProviderName = payload.provider || failedProviderName;
                isKeyError = Boolean(payload.keyError);
                if (payload.contextOverflow) {
                  overflowMeta = {
                    message:
                      payload.error ||
                      'La solicitud superó el límite de contexto del modelo seleccionado.',
                    overflowComponent: payload.overflowComponent,
                    canRetryReduced: Boolean(payload.canRetryReduced ?? true),
                    provider: failedProviderName,
                  };
                }
                throw new Error(payload.error || 'Error en proveedor.');
              }
            }
          }
        }

        if (donePayload) {
          const researchFields = {
            ...(donePayload.citations && donePayload.citations.length > 0
              ? { citations: donePayload.citations }
              : {}),
            ...(donePayload.researchPlan
              ? { researchPlan: donePayload.researchPlan }
              : {}),
            ...(donePayload.contradictions && donePayload.contradictions.length > 0
              ? { contradictions: donePayload.contradictions }
              : {}),
            ...(donePayload.staleWarnings && donePayload.staleWarnings.length > 0
              ? { staleWarnings: donePayload.staleWarnings }
              : {}),
            ...(donePayload.interactionId
              ? { interactionId: donePayload.interactionId }
              : {}),
          };
          if (cloudUser) {
            await persistenceSyncManager.runConfirmedSave(
              `msg_${targetConvId}`,
              async () => {
                await addUserMessage(cloudUser.uid, targetConvId, {
                  role: 'assistant',
                  content: donePayload!.response,
                  provider: donePayload!.provider,
                  model: donePayload!.model,
                  citations: donePayload!.citations,
                  researchPlan: donePayload!.researchPlan,
                  researchMode: chatResearchMode,
                });
              }
            );
            await refreshConversations(targetConvId, cloudUser);
            if (Object.keys(researchFields).length > 0) {
              setMessages((prev) => {
                const idx = [...prev]
                  .reverse()
                  .findIndex((m) => m.role === 'assistant');
                if (idx < 0) return prev;
                const realIdx = prev.length - 1 - idx;
                return prev.map((m, i) =>
                  i === realIdx ? { ...m, ...researchFields } : m
                );
              });
            }
          } else {
            const assistantMsg: ChatMessage = {
              id: `local_ast_${Date.now()}`,
              conversation_id: targetConvId,
              role: 'assistant',
              content: donePayload.response,
              provider: donePayload.provider,
              model: donePayload.model,
              created_at: new Date().toISOString(),
              ...researchFields,
            };
            const existingLocal = loadLocalMessagesMap()[targetConvId] || messages;
            const updatedMsgs = [...existingLocal, assistantMsg];
            saveLocalMessagesForConversation(targetConvId, updatedMsgs);
            setMessages(updatedMsgs);
            const nowIso = new Date().toISOString();
            const updatedConvs = loadLocalConversations().map((c) =>
              c.id === targetConvId
                ? {
                    ...c,
                    updated_at: nowIso,
                    message_count: updatedMsgs.length,
                  }
                : c
            );
            saveLocalConversations(updatedConvs);
            setConversations(updatedConvs);
          }
        }

        pendingRetryRef.current = null;
        pendingOverflowRetryRef.current = null;
        pendingAttemptRef.current = null;
        return true;
      } catch (err: unknown) {
        if (
          abortController.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return true;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (cloudUser) {
          await refreshConversations(targetConvId, cloudUser);
        }
        if (overflowMeta) {
          pendingOverflowRetryRef.current = {
            conversationId: targetConvId,
            text,
            attachments,
            documentIds: docsToSend,
            onStreamUpdate,
          };
          setChatContextOverflow(overflowMeta);
          setStatusMessage('Contexto excedido · disponible reintento reducido');
          return userTurnSaved;
        } else if (isKeyError || isQuotaOrKeyErrorMessage(msg)) {
          pendingRetryRef.current = {
            text,
            attachments,
            onStreamUpdate,
          };
          setKeySwitchModal({
            providerName:
              failedProviderName ||
              activeProviderName ||
              availableProviders[0] ||
              'Groq',
            reason: msg,
            exhaustedMode: true,
            hasRetry: true,
          });
          return true;
        } else {
          setStatusMessage('Error al generar respuesta');
          await showAlert('MINATO Beta - Error', msg);
          return userTurnSaved;
        }
      } finally {
        if (chatAbortRef.current === abortController) {
          chatAbortRef.current = null;
          pendingAttemptRef.current = null;
          activeStreamTextRef.current = '';
          setBusy(false);
        }
      }
    },
      [
        activeConversationId,
        activeProjectPath,
        availableProviders,
        chatBypassCache,
        chatModelOverride,
        chatResearchMode,
        chatSelectedDocIds,
        chatUseKnowledgeRag,
        chatUseProjectMemory,
        cloudUser,
        conversations,
        messages,
        pushProvidersToServer,
        refreshConversations,
        refreshProviders,
        selectedProvider,
        showAlert,
        studioSettings.freeModeOnly,
      ]
  );

  const handleStopGeneration = useCallback(() => {
    if (chatAbortRef.current) {
      chatAbortRef.current.abort();
      chatAbortRef.current = null;
    }
    pendingAttemptRef.current = null;
    activeStreamTextRef.current = '';
    setBusy(false);
    setStatusMessage('Generación detenida');
  }, []);

  const handleSelectProvider = async (name: string) => {
    setSelectedProvider(name);
    saveSelectedProviderLocal(name);
    setStatusMessage(`Proveedor activo: ${name} (continúa el historial actual)`);
    if (cloudUser) {
      saveSelectedProviderPref(cloudUser.uid, name).catch(() => {});
    }

    // If a previous provider was stuck loading with no output yet, switch and retry immediately!
    const pending = pendingAttemptRef.current;
    if (chatAbortRef.current && pending && !activeStreamTextRef.current) {
      chatAbortRef.current.abort();
      chatAbortRef.current = null;
      pendingAttemptRef.current = null;
      await sendChatAttempt(
        pending.text,
        pending.onStreamUpdate,
        pending.attachments,
        {
          skipUserAppend: true,
          providerOverride: name,
          conversationIdOverride: pending.conversationId,
        }
      );
    }
  };

  const handleSendMessage = async (
    text: string,
    onStreamUpdate: (info: {
      provider: string;
      model: string;
      text: string;
      researchStatus?: string;
      citations?: ResearchCitation[];
    }) => void,
    attachments: UploadedAttachment[] = []
  ): Promise<boolean> => {
    return sendChatAttempt(text, onStreamUpdate, attachments, {
      skipUserAppend: false,
    });
  };

  const handleRegenerateLast = async (
    onStreamUpdate: (info: {
      provider: string;
      model: string;
      text: string;
      researchStatus?: string;
      citations?: ResearchCitation[];
    }) => void
  ): Promise<boolean> => {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    if (!lastUser) return false;
    return sendChatAttempt(
      lastUser.content,
      onStreamUpdate,
      lastUser.attachments || [],
      {
        skipUserAppend: true,
        regenerate: true,
      }
    );
  };

  const handleRetryReducedContext = async (
    onStreamUpdate: (info: {
      provider: string;
      model: string;
      text: string;
      researchStatus?: string;
      citations?: ResearchCitation[];
    }) => void
  ): Promise<boolean> => {
    const pending = pendingOverflowRetryRef.current;
    if (!pending) return false;
    setChatContextOverflow(null);
    return sendChatAttempt(
      pending.text,
      onStreamUpdate || pending.onStreamUpdate,
      pending.attachments,
      {
        skipUserAppend: true,
        reducedContext: true,
        documentIdsOverride: pending.documentIds,
        conversationIdOverride: pending.conversationId,
      }
    );
  };

  const handleSendSelectionToChat = (fileRef: string, snippet: string) => {
    const block = `Archivo \`${fileRef}\`:\n\`\`\`\n${snippet}\n\`\`\`\n`;
    setChatDraft((prev) => (prev.trim() ? `${prev.trim()}\n\n${block}` : block));
    setActiveTab('chat');
  };

  const handleActivateCatalogModel = async (
    providerName: string,
    modelId: string
  ) => {
    const existing = savedProvidersRef.current.find(
      (p) => p.name === providerName
    );
    const preset = presets[providerName];
    const targetUrl = existing?.url || preset?.url || '';
    const targetType = existing?.type || preset?.type || 'auto';
    if (!targetUrl) {
      await showAlert(
        'Catálogo de modelos',
        `Configura primero el proveedor "${providerName}" en Proveedores.`
      );
      setActiveTab('providers');
      return;
    }
    try {
      const payload = {
        name: providerName,
        oldName: existing ? providerName : undefined,
        type: targetType,
        url: targetUrl,
        model: modelId,
        key: '',
        keepExistingKey: Boolean(existing?.key),
        enabled: true,
        priority: existing?.priority || 50,
      };
      const res = await apiFetch('/api/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      await readJsonResponse(res, 'Error activando modelo.');
      await handlePersistProvider(payload);
      await refreshProviders();
      setChatModelOverride(modelId);
      setStatusMessage(`Modelo activo: ${providerName} · ${modelId}`);
    } catch (err: unknown) {
      await showAlert(
        'Modelos',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const handleTestCatalogModelInChat = async (
    providerName: string,
    modelId: string
  ) => {
    await handleActivateCatalogModel(providerName, modelId);
    await handleSelectProvider(providerName);
    setChatModelOverride(modelId);
    setActiveTab('chat');
  };

  const handleToggleFavoriteModel = async (
    providerName: string,
    modelId: string
  ) => {
    try {
      const res = await apiFetch('/api/studio/favorites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelKey: `${providerName}::${modelId}` }),
      });
      const data = await readJsonResponse<{
        favoriteModels: string[];
        favorited: boolean;
      }>(res, 'Error actualizando favoritos.');
      setStudioSettings((prev) => ({
        ...prev,
        favoriteModels: data.favoriteModels,
      }));
      setStatusMessage(
        data.favorited
          ? `Modelo guardado en favoritos: ${modelId}`
          : `Modelo quitado de favoritos: ${modelId}`
      );
    } catch (err: unknown) {
      await showAlert(
        'Modelos favoritos',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const openMemoryManager = (
    scope: MemoryScope | 'all' = 'all',
    scopeId = ''
  ) => {
    setMemoryInitialScope(scope);
    setMemoryInitialScopeId(scopeId);
    setMemoryModalOpen(true);
  };

  const projectName = activeProjectPath
    ? activeProjectPath.split('/').pop() || activeProjectPath
    : '';
  const activeNavItem = NAV_ITEMS.find((n) => n.id === activeTab);
  const effectiveSelectedProvider = availableProviders.includes(selectedProvider)
    ? selectedProvider
    : availableProviders[0] || '';
  const effectiveSelectedModel =
    chatModelOverride ||
    providers.find((p) => p.name === effectiveSelectedProvider)?.model ||
    '';

  const renderSidebarContent = (compact = false) => (
    <>
      <div
        className={`flex h-14 shrink-0 items-center border-b border-[var(--border-hairline)] ${
          compact ? 'justify-center px-2' : 'justify-between gap-2.5 px-4'
        }`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#8B5CF6]/25 via-[#3B82F6]/20 to-[#00BFFF]/20 ring-1 ring-[#A78BFA]/35 shadow-sm shadow-[#8B5CF6]/25">
            <img
              src="/minato-icon.svg"
              alt="MINATO Beta"
              className="h-5 w-5 rounded"
            />
          </div>
          {!compact && (
            <div className="flex min-w-0 flex-col leading-none">
              <div className="flex items-baseline gap-1.5">
                <span className="brand-gradient font-display text-[15.5px] font-bold tracking-tight whitespace-nowrap">
                  MINATO Beta
                </span>
                <span className="shrink-0 font-mono text-[10px] text-[#64759B]">
                  {MINATO_VERSION_TAG}
                </span>
              </div>
              <span className="mt-0.5 text-[10px] font-medium tracking-wider text-[#64759B] uppercase whitespace-nowrap">
                AI Studio Tahoe
              </span>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          aria-label="Cerrar menú"
          className="btn-base btn-ghost p-1.5 text-slate-400 lg:hidden"
        >
          <X size={16} />
        </button>
      </div>

      <nav
        aria-label="Navegación principal"
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 py-3"
      >
        {NAV_GROUPS.map((group) => {
          const items = NAV_ITEMS.filter((i) => i.group === group);
          return (
            <div key={group} className="space-y-0.5">
              {!compact && (
                <div className="px-3 pb-1 text-[10px] font-semibold tracking-[0.11em] text-[#64759B] uppercase">
                  {group}
                </div>
              )}
              {items.map((item) => {
                const active = activeTab === item.id;
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    title={item.label}
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileNavOpen(false);
                    }}
                    className={`tahoe-nav-item transition-all ${
                      active ? 'tahoe-nav-item-active' : 'hover:bg-white/[0.04]'
                    } ${compact ? 'justify-center px-2 py-2' : ''}`}
                    style={
                      active
                        ? {
                            borderColor: `${item.accent}55`,
                            background: `linear-gradient(90deg, ${item.accent}24 0%, ${item.accent}0a 100%)`,
                            boxShadow: `inset 2px 0 0 ${item.accent}, 0 0 18px ${item.accent}1a`,
                          }
                        : undefined
                    }
                  >
                    <Icon
                      size={15}
                      className="shrink-0 transition-transform"
                      style={{
                        color: active ? item.accent : `${item.accent}cc`,
                        filter: active ? `drop-shadow(0 0 6px ${item.accent}88)` : undefined,
                      }}
                    />
                    {!compact && (
                      <span
                        className={`truncate ${active ? 'font-semibold text-white' : ''}`}
                      >
                        {item.label}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>

      {/* Personal Firestore Cloud Account Box */}
      {!compact && (
        <div className="mx-2.5 mb-2.5 rounded-xl border border-[var(--border-hairline)] bg-[rgba(19,26,48,0.62)] p-3 text-[12px]">
          {!authReady ? (
            <div className="text-[#64759B]">Conectando nube...</div>
          ) : cloudUser ? (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-[#22C55E]">
                <Cloud size={13} className="shrink-0" />
                <span className="truncate font-medium">Sesión privada activa</span>
              </div>
              <div className="truncate text-[11.5px] text-[#E2E8F0]">
                {cloudUser.email || cloudUser.displayName}
              </div>
              <button
                type="button"
                disabled={authBusy}
                onClick={handleGoogleSignOut}
                className="btn-base w-full justify-center py-1.5 text-[11.5px]"
              >
                <LogOut size={12} />
                Desconectar
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="text-[11px] leading-relaxed text-[#98A8CA]">
                Activa tu espacio privado con Google para sincronizar proyectos y bóveda.
              </div>
              <button
                type="button"
                disabled={authBusy}
                onClick={handleGoogleSignIn}
                className="btn-base btn-primary w-full justify-center py-1.5 text-[12px]"
              >
                <LogIn size={13} />
                {authBusy ? 'Conectando...' : 'Entrar con Google'}
              </button>
            </div>
          )}
        </div>
      )}

      <div
        className={`flex items-center border-t border-[var(--border-hairline)] text-[11.5px] ${
          compact ? 'justify-center px-2 py-2.5' : 'justify-between gap-2 px-3.5 py-2.5'
        }`}
      >
        {!compact && (
          <div className="min-w-0">
            <div className="truncate font-medium text-[#E2E8F0]">
              {projectName || 'Sin proyecto'}
            </div>
            <div className="tabular-nums mt-0.5 truncate text-[11px] text-[#64759B]">
              {availableProviders.length > 0
                ? `${availableProviders.length} proveedor(es) listo(s)`
                : 'Inicializando...'}
            </div>
          </div>
        )}
        <button
          type="button"
          onClick={toggleSidebarCollapsed}
          title={compact ? 'Expandir menú lateral' : 'Contraer menú lateral'}
          aria-label={compact ? 'Expandir menú lateral' : 'Contraer menú lateral'}
          className="btn-base btn-ghost hidden shrink-0 p-1.5 text-[#98A8CA] lg:inline-flex"
        >
          {compact ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
        </button>
      </div>
    </>
  );

  const syncBadge = (() => {
    switch (syncSnapshot.status) {
      case 'saving':
        return {
          label: 'Guardando...',
          cls: 'border-[#00BFFF]/35 bg-[#00BFFF]/10 text-[#7DD3FC]',
          icon: <RefreshCw size={11} className="animate-spin" />,
        };
      case 'offline':
        return {
          label:
            syncSnapshot.pendingCount > 0
              ? `Sin conexión (${syncSnapshot.pendingCount})`
              : 'Sin conexión',
          cls: 'border-[#F59E0B]/35 bg-[#F59E0B]/10 text-[#FCD34D]',
          icon: <CloudOff size={11} />,
        };
      case 'pending':
        return {
          label: `Pendiente (${syncSnapshot.pendingCount || 1})`,
          cls: 'border-[#F59E0B]/35 bg-[#F59E0B]/10 text-[#FCD34D]',
          icon: <RefreshCw size={11} />,
        };
      case 'error':
        return {
          label: 'Error al guardar',
          cls: 'border-[#EF4444]/40 bg-[#EF4444]/10 text-[#FCA5A5]',
          icon: <AlertTriangle size={11} />,
        };
      default:
        return {
          label: 'Guardado',
          cls: 'border-[#22C55E]/30 bg-[#22C55E]/10 text-[#86EFAC]',
          icon: <CheckCircle2 size={11} />,
        };
    }
  })();

  return (
    <div className="surface-canvas flex h-screen max-w-[100vw] overflow-hidden text-[#F1F5FF]">
      {/* Desktop Left Navigation Rail */}
      <aside
        className={`tahoe-sidebar hidden shrink-0 flex-col border-r transition-[width] duration-200 ease-out lg:flex ${
          sidebarCollapsed ? 'w-[72px]' : 'w-[252px]'
        }`}
      >
        {renderSidebarContent(sidebarCollapsed)}
      </aside>

      {/* Mobile / Tablet Navigation Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-[#050814]/75 backdrop-blur-sm"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="tahoe-sidebar relative z-10 flex w-[264px] max-w-[85vw] flex-col border-r">
            {renderSidebarContent(false)}
          </aside>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="tahoe-topbar flex h-14 shrink-0 items-center justify-between gap-3 border-b px-3.5 sm:px-5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Abrir navegación"
              className="btn-base btn-ghost shrink-0 p-1.5 text-[#CBD5E1] lg:hidden"
            >
              <Menu size={17} />
            </button>
            <div className="flex min-w-0 items-center gap-2">
              <span className="font-display shrink-0 text-[15px] font-semibold tracking-tight text-[#F1F5FF] whitespace-nowrap">
                {activeNavItem?.label}
              </span>
              {projectName && (
                <span className="hidden shrink-0 rounded-md border border-[var(--border-hairline)] bg-[rgba(19,26,48,0.75)] px-2 py-0.5 font-mono text-[10.5px] text-[#A78BFA] sm:inline-flex">
                  {projectName}
                </span>
              )}
              <span className="hidden text-[#64759B] xl:inline" aria-hidden="true">
                ·
              </span>
              <span className="hidden min-w-0 truncate text-[12px] text-[#98A8CA] xl:inline">
                {statusMessage}
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2 text-[11.5px]">
            <button
              type="button"
              onClick={() => {
                void persistenceSyncManager.flushOfflineQueue();
              }}
              title={
                syncSnapshot.lastError ||
                (syncSnapshot.lastSyncedAt
                  ? `Última confirmación: ${new Date(syncSnapshot.lastSyncedAt).toLocaleTimeString()}`
                  : 'Estado real de sincronización')
              }
              className={`tahoe-chip border transition-colors ${syncBadge.cls}`}
            >
              {syncBadge.icon}
              <span className="hidden sm:inline">{syncBadge.label}</span>
            </button>

            <span
              className={`tahoe-chip hidden border sm:inline-flex ${
                studioSettings.freeModeOnly
                  ? 'border-[#22C55E]/30 bg-[#22C55E]/10 text-[#86EFAC]'
                  : 'border-[#F59E0B]/30 bg-[#F59E0B]/10 text-[#FCD34D]'
              }`}
            >
              {studioSettings.freeModeOnly ? (
                <>
                  <Gift size={11} />
                  <span>Modo Gratis</span>
                </>
              ) : (
                <>
                  <ShieldCheck size={11} />
                  <span>Modo Mixto</span>
                </>
              )}
            </span>

            {availableProviders.length > 0 && (
              <span
                className="hidden max-w-[230px] shrink-0 truncate whitespace-nowrap rounded-lg border border-[var(--border-hairline)] bg-[rgba(19,26,48,0.68)] px-2.5 py-1 font-mono text-[11px] text-[#E2E8F0] md:inline-block"
                title={
                  effectiveSelectedModel
                    ? `${effectiveSelectedProvider} · ${effectiveSelectedModel}`
                    : effectiveSelectedProvider
                }
              >
                <span>{effectiveSelectedProvider}</span>
                {effectiveSelectedModel ? (
                  <span className="text-[#64759B]">
                    {` · ${effectiveSelectedModel}`}
                  </span>
                ) : null}
              </span>
            )}
          </div>
        </header>

        <div className="h-[2px] w-full shrink-0 overflow-hidden bg-transparent">
          {busy && (
            <div className="minato-progress-bar h-full w-1/3 bg-gradient-to-r from-[#8B5CF6] via-[#00BFFF] to-[#EC4899]" />
          )}
        </div>

        <main className="min-h-0 min-w-0 flex-1 overflow-hidden">
          <Suspense
            fallback={
              <div className="flex h-full min-h-0 flex-col gap-4 bg-transparent p-6">
                <div className="flex items-center gap-2.5 text-[13px] text-[#98A8CA]">
                  <Loader2 size={15} className="animate-spin text-[#00BFFF]" />
                  <span>Cargando módulo...</span>
                </div>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <div className="tahoe-kpi h-24 rounded-2xl" />
                  <div className="tahoe-kpi h-24 rounded-2xl" />
                  <div className="tahoe-kpi h-24 rounded-2xl" />
                </div>
                <div className="glass-card min-h-[220px] flex-1 rounded-2xl" />
              </div>
            }
          >
          {visitedTabs.has('dashboard') && (
            <div className={activeTab === 'dashboard' ? 'h-full min-h-0' : 'hidden'}>
              <DashboardTab
                activeProjectPath={activeProjectPath}
                providers={providers}
                availableProviders={availableProviders}
                agents={agents}
                globalSessions={globalSessions}
                tasks={tasks}
                mediaAssets={mediaAssets}
                documents={documents}
                repos={repos}
                settings={studioSettings}
                onNavigate={(tab) => setActiveTab(tab)}
                onToggleFreeMode={(freeOnly) =>
                  handleUpdateStudioSettings({ freeModeOnly: freeOnly })
                }
                onOpenMemoryManager={() => openMemoryManager('all', '')}
              />
            </div>
          )}

          {visitedTabs.has('live-studio') && (
            <div className={activeTab === 'live-studio' ? 'h-full min-h-0' : 'hidden'}>
              <LiveStudioTab
                activeProjectPath={activeProjectPath}
                activeProjectId={activeProjectId}
                getSavedProvidersForSync={() =>
                  stripSecretsForRequest(
                    savedProvidersRef.current.filter(
                      (p) => !findEndpointUrlIssue(p.url)
                    )
                  )
                }
                onRefreshWorkspace={() => refreshWorkspace()}
                onRefreshBackups={refreshBackups}
                onNavigateToGlobalChat={() => setActiveTab('global-chat')}
                onAlert={showAlert}
                onConfirm={showConfirm}
                onPrompt={showPrompt}
                onStatusMessage={setStatusMessage}
              />
            </div>
          )}

          {visitedTabs.has('global-chat') && (
            <div className={activeTab === 'global-chat' ? 'h-full min-h-0' : 'hidden'}>
              <GlobalChatTab
                sessions={globalSessions}
                agents={agents}
                availableProviders={availableProviders}
                modelCatalog={modelCatalog}
                documents={documents}
                activeProjectPath={activeProjectPath}
                settings={studioSettings}
                getSavedProvidersForSync={() =>
                  stripSecretsForRequest(
                    savedProvidersRef.current.filter(
                      (p) => !findEndpointUrlIssue(p.url)
                    )
                  )
                }
                onRefreshSessions={refreshGlobalSessions}
                onRefreshTasks={refreshTasks}
                onRefreshWorkspace={() => refreshWorkspace()}
                onOpenMemoryManager={() =>
                  openMemoryManager(
                    activeProjectPath ? 'project' : 'global',
                    activeProjectPath || 'global'
                  )
                }
                onOpenLiveStudio={async (targetProjectPath?: string) => {
                  if (targetProjectPath && targetProjectPath !== activeProjectPath) {
                    try {
                      const res = await apiFetch('/api/workspace/projects/authorize', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ folderPath: targetProjectPath }),
                      });
                      if (res.ok) {
                        await refreshWorkspace();
                      }
                    } catch {
                      // keep current active workspace if authorization fails
                    }
                  }
                  setActiveTab('live-studio');
                }}
                onOpenIntelligence={() => setActiveTab('intelligence')}
                onSendSynthesisToCodingAgent={(synthesisPrompt) => {
                  setCoderHandoffTask(synthesisPrompt);
                  setAgentsSubTab('coder');
                  setActiveTab('agents');
                }}
                onAlert={showAlert}
                onConfirm={showConfirm}
                onPrompt={showPrompt}
                onStatusMessage={setStatusMessage}
                onBusyChange={setBusy}
              />
            </div>
          )}

          {visitedTabs.has('chat') && (
            <div className={activeTab === 'chat' ? 'h-full min-h-0' : 'hidden'}>
              <ChatTab
                conversations={conversations}
                activeConversationId={activeConversationId}
                messages={messages}
                availableProviders={availableProviders}
                selectedProvider={effectiveSelectedProvider}
                activeProviderModel={effectiveSelectedModel}
                onSelectProvider={handleSelectProvider}
                onSelectConversation={(id) => loadConversationMessages(id)}
                onCreateConversation={() => handleCreateConversation()}
                onRenameConversation={() => handleRenameConversation()}
                onDeleteConversation={() => handleDeleteConversation()}
                onArchiveConversation={handleArchiveConversation}
                onTrashConversation={handleTrashConversation}
                onRestoreConversation={handleRestoreConversation}
                onLinkConversationProject={handleLinkConversationProject}
                onSaveResearchToProject={handleSaveResearchToProject}
                projects={projectRecords}
                activeProjectId={activeProjectId}
                bypassCache={chatBypassCache}
                onToggleBypassCache={setChatBypassCache}
                onSendMessage={handleSendMessage}
                onStopGeneration={handleStopGeneration}
                workspaceFiles={workspaceFiles}
                activeProjectPath={activeProjectPath}
                draftInput={chatDraft}
                setDraftInput={setChatDraft}
                onShowAlert={showAlert}
                onSelectItem={showSelect}
                onStatusMessage={setStatusMessage}
                onOpenProviders={() => setActiveTab('providers')}
                onOpenKeySwitch={(providerName) =>
                  setKeySwitchModal({
                    providerName,
                    exhaustedMode: false,
                    hasRetry: false,
                  })
                }
                busy={busy}
                modelOverride={chatModelOverride}
                onChangeModelOverride={setChatModelOverride}
                modelCatalog={modelCatalog}
                useProjectMemory={chatUseProjectMemory}
                onToggleProjectMemory={setChatUseProjectMemory}
                researchMode={chatResearchMode}
                onChangeResearchMode={setChatResearchMode}
                useKnowledgeRag={chatUseKnowledgeRag}
                onToggleKnowledgeRag={setChatUseKnowledgeRag}
                onUpdateConversationInstructions={
                  handleUpdateConversationInstructions
                }
                onRegenerateLast={handleRegenerateLast}
                contextNotice={chatContextNotice}
                contextOverflow={chatContextOverflow}
                onRetryReducedContext={handleRetryReducedContext}
                onDismissContextOverflow={() => setChatContextOverflow(null)}
                libraryDocuments={documents}
                selectedDocIds={chatSelectedDocIds}
                onToggleDocId={(docId) =>
                  setChatSelectedDocIds((prev) =>
                    prev.includes(docId)
                      ? prev.filter((id) => id !== docId)
                      : [...prev, docId]
                  )
                }
              />
            </div>
          )}

          {activeTab === 'agents' && (
            <AgentsTab
              agents={agents}
              availableProviders={availableProviders}
              modelCatalog={modelCatalog}
              onRefreshAgents={refreshAgents}
              onOpenMemoryForAgent={(agentId) =>
                openMemoryManager('agent', agentId)
              }
              activeProjectPath={activeProjectPath}
              selectedProvider={effectiveSelectedProvider}
              activeProviderModel={effectiveSelectedModel}
              onSelectProvider={handleSelectProvider}
              getProviderConfig={(name) =>
                savedProvidersRef.current.find((p) => p.name === name)
              }
              backups={backups}
              onRefreshWorkspace={() => refreshWorkspace()}
              onRefreshBackups={refreshBackups}
              onConfirm={showConfirm}
              onAlert={showAlert}
              onBusyChange={setBusy}
              onKeyError={(providerName, reason) =>
                setKeySwitchModal({
                  providerName,
                  reason,
                  exhaustedMode: true,
                  hasRetry: false,
                })
              }
              initialSubTab={agentsSubTab}
              initialCoderTask={coderHandoffTask}
            />
          )}

          {visitedTabs.has('workspace') && (
            <div className={activeTab === 'workspace' ? 'h-full min-h-0' : 'hidden'}>
              <WorkspaceTab
                activePath={activeProjectPath}
                activeProjectId={activeProjectId}
                projects={projects}
                projectRecords={projectRecords}
                conversations={conversations}
                files={workspaceFiles}
                operations={operations}
                syncSnapshot={syncSnapshot}
                cloudUid={cloudUser?.uid || null}
                onSyncProjectUpsert={handleSyncProjectUpsert}
                onSyncProjectDelete={handleSyncProjectDelete}
                onSyncProjectVersion={handleSyncProjectVersion}
                onSyncProjectResearchDelete={handleSyncProjectResearchDelete}
                onRefresh={refreshWorkspace}
                onRefreshBackups={refreshBackups}
                onSendSelectionToChat={handleSendSelectionToChat}
                onOpenConversation={async (conversationId) => {
                  await loadConversationMessages(conversationId);
                  setActiveTab('chat');
                }}
                onCreateConversationForProject={async (pid) => {
                  await handleCreateConversation(pid);
                  setActiveTab('chat');
                }}
                onOpenInGlobalChat={async (projectPath, projectId) => {
                  if (projectPath && (projectPath !== activeProjectPath || (projectId && projectId !== activeProjectId))) {
                    await apiFetch('/api/workspace/projects/active', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        projectId: projectId || undefined,
                        folderPath: projectPath,
                      }),
                    }).catch(() => {});
                    await refreshWorkspace();
                  }
                  setActiveTab('global-chat');
                }}
                onOpenInLiveStudio={async (projectPath, projectId) => {
                  if (projectPath && (projectPath !== activeProjectPath || (projectId && projectId !== activeProjectId))) {
                    try {
                      const res = await apiFetch('/api/workspace/projects/active', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          projectId: projectId || undefined,
                          folderPath: projectPath,
                        }),
                      });
                      if (!res.ok) {
                        const errData = (await res.json().catch(() => ({}))) as { error?: string };
                        setStatusMessage(
                          errData.error || 'No se pudo activar el proyecto; intentando recuperar en Live Studio...'
                        );
                      } else {
                        await refreshWorkspace();
                      }
                    } catch (err: unknown) {
                      setStatusMessage(
                        err instanceof Error
                          ? `Aviso al abrir proyecto: ${err.message}`
                          : 'Error temporal activando proyecto en Live Studio.'
                      );
                    }
                  }
                  if (projectPath) setActiveProjectPath(projectPath);
                  if (projectId) setActiveProjectId(projectId);
                  setActiveTab('live-studio');
                }}
                onConfirm={showConfirm}
                onPrompt={showPrompt}
                onAlert={showAlert}
                onStatusMessage={setStatusMessage}
                onOpenProjectMemory={() =>
                  openMemoryManager(
                    activeProjectPath ? 'project' : 'global',
                    activeProjectPath || 'global'
                  )
                }
                onOpenRepos={() => setActiveTab('repos')}
              />
            </div>
          )}

          {activeTab === 'providers' && (
            <ProvidersTab
              providers={providers}
              presets={presets}
              cloudActive={Boolean(cloudUser)}
              cloudUserUid={cloudUser?.uid || null}
              cloudUserEmail={cloudUser?.email || null}
              localOnlyCloudKeys={localOnlyCloudKeys}
              onToggleLocalOnlyCloudKeys={handleToggleLocalOnlyCloudKeys}
              providerDiagnostics={providerDiagnostics}
              vaultStatus={vaultStatus}
              onVaultStatusChange={setVaultStatus}
              selectedProvider={effectiveSelectedProvider}
              onSelectProvider={handleSelectProvider}
              onUseInChat={async (providerName) => {
                await handleSelectProvider(providerName);
                setActiveTab('chat');
              }}
              onPersistProvider={handlePersistProvider}
              onDeletePersistedProvider={handleDeletePersistedProvider}
              onRotateKey={handleRotateProviderKey}
              onRefresh={async () => {
                await refreshProviders();
                await refreshCatalog();
              }}
              onConfirm={showConfirm}
              onAlert={showAlert}
              freeModeOnly={studioSettings.freeModeOnly}
              onToggleFreeMode={(freeOnly) =>
                handleUpdateStudioSettings({ freeModeOnly: freeOnly })
              }
              onOpenModelsCatalog={() => setActiveTab('models')}
              resilience={resilienceOverview}
              onRefreshResilience={refreshResilience}
              onAddPoolKeys={handleAddPoolKeys}
              onUpdatePoolKey={handleUpdatePoolKey}
              onDeletePoolKey={handleDeletePoolKey}
              onTestPoolKey={handleTestPoolKey}
              onUpdateResilienceBudget={handleUpdateResilienceBudget}
            />
          )}

          {activeTab === 'models' && (
            <ModelsTab
              catalog={modelCatalog}
              providers={providers}
              settings={studioSettings}
              onRefreshCatalog={refreshCatalog}
              onActivateModel={handleActivateCatalogModel}
              onTestModelInChat={handleTestCatalogModelInChat}
              onToggleFavorite={handleToggleFavoriteModel}
              onAlert={showAlert}
              onStatusMessage={setStatusMessage}
            />
          )}

          {activeTab === 'media' && (
            <MediaTab
              assets={mediaAssets}
              providers={providers}
              activeProjectPath={activeProjectPath}
              settings={studioSettings}
              getSavedProvidersForSync={() =>
                stripSecretsForRequest(
                  savedProvidersRef.current.filter(
                    (p) => !findEndpointUrlIssue(p.url)
                  )
                )
              }
              onRefreshMedia={refreshMedia}
              onRefreshWorkspace={() => refreshWorkspace()}
              onConfirm={showConfirm}
              onPrompt={showPrompt}
              onAlert={showAlert}
              onStatusMessage={setStatusMessage}
            />
          )}

          {activeTab === 'documents' && (
            <DocumentsTab
              documents={documents}
              onRefreshDocuments={refreshDocuments}
              onSendToChat={(doc) => {
                setChatSelectedDocIds((prev) =>
                  prev.includes(doc.id) ? prev : [...prev, doc.id]
                );
                setActiveTab('chat');
                setStatusMessage(`Documento adjunto a Chat IA: ${doc.filename}`);
              }}
              onSendToGlobalChat={(doc) => {
                setActiveTab('global-chat');
                setStatusMessage(
                  `Selecciona "${doc.filename}" en Biblioteca dentro de Chat Global`
                );
              }}
              onAlert={showAlert}
              onConfirm={showConfirm}
              onStatusMessage={setStatusMessage}
            />
          )}

          {activeTab === 'repos' && (
            <ReposTab
              repos={repos}
              activeProjectPath={activeProjectPath}
              onRefreshRepos={refreshRepos}
              onRefreshWorkspace={() => refreshWorkspace()}
              onOpenInWorkspace={() => setActiveTab('workspace')}
              onAnalyzeInGlobalChat={(_repo, promptText) => {
                setActiveTab('global-chat');
                setStatusMessage(
                  `Pega o ejecuta análisis del repositorio: ${promptText.slice(0, 60)}...`
                );
              }}
              onConfirm={showConfirm}
              onAlert={showAlert}
              onStatusMessage={setStatusMessage}
            />
          )}

          {activeTab === 'tasks' && (
            <TasksTab
              tasks={tasks}
              onRefreshTasks={refreshTasks}
              onAlert={showAlert}
            />
          )}

          {activeTab === 'intelligence' && (
            <SystemIntelligenceTab
              activeProjectPath={activeProjectPath}
              allowPaid={!studioSettings.freeModeOnly}
              getSavedProvidersForSync={() =>
                stripSecretsForRequest(
                  savedProvidersRef.current.filter(
                    (p) => !findEndpointUrlIssue(p.url)
                  )
                )
              }
              onRefreshWorkspace={() => refreshWorkspace()}
              onAlert={showAlert}
              onConfirm={showConfirm}
              onStatusMessage={setStatusMessage}
            />
          )}

          {activeTab === 'engineering' && (
            <EngineeringTab
              activeProjectPath={activeProjectPath}
              onAlert={showAlert}
              onConfirm={showConfirm}
              onStatusMessage={setStatusMessage}
            />
          )}

          {activeTab === 'autonomous-control' && (
            <div className="h-full min-h-0 w-full">
              <AutonomousControlTab
                activeProjectPath={activeProjectPath}
                onStatusMessage={setStatusMessage}
              />
            </div>
          )}

          {activeTab === 'history' && (
            <HistoryTab
              globalSessions={globalSessions}
              conversations={conversations}
              backups={backups}
              onRefreshBackups={refreshBackups}
              onRefreshWorkspace={() => refreshWorkspace()}
              onOpenConversation={async (conversationId) => {
                await loadConversationMessages(conversationId);
                setActiveTab('chat');
              }}
              onOpenGlobalChat={() => setActiveTab('global-chat')}
              onConfirm={showConfirm}
              onAlert={showAlert}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsTab
              status={systemStatus}
              cloudUserUid={cloudUser?.uid || null}
              cloudUserEmail={cloudUser?.email || null}
              localOnlyCloudKeys={localOnlyCloudKeys}
              studioSettings={studioSettings}
              syncSnapshot={syncSnapshot}
              onUpdateStudioSettings={handleUpdateStudioSettings}
              onVaultStatusChange={setVaultStatus}
              onOpenMemoryManager={() => openMemoryManager('all', '')}
              onRefreshWorkspace={() => refreshWorkspace()}
              onRefreshProviders={async () => {
                await refreshProviders();
                await refreshCatalog();
              }}
              onRefreshBackups={refreshBackups}
            />
          )}
          </Suspense>
        </main>
      </div>

      <MemoryManagerModal
        open={memoryModalOpen}
        onClose={() => setMemoryModalOpen(false)}
        activeProjectPath={activeProjectPath}
        agents={agents}
        initialScope={memoryInitialScope}
        initialScopeId={memoryInitialScopeId}
      />

      <ModalDialog modal={modal} onClose={() => setModal(null)} />
      <KeySwitchModal
        request={keySwitchModal}
        providers={providers}
        availableProviders={availableProviders}
        presets={presets}
        onClose={() => setKeySwitchModal(null)}
        onApplyNewKey={async ({
          providerName,
          newKey,
          archiveOldKey,
          markOldExhausted,
          retry,
        }) => {
          await handleRotateProviderKey({
            name: providerName,
            newKey,
            archiveOldKey,
            markOldExhausted,
          });
          setKeySwitchModal(null);
          setStatusMessage(`Nueva clave guardada para ${providerName}`);
          if (retry && pendingRetryRef.current) {
            const pending = pendingRetryRef.current;
            pendingRetryRef.current = null;
            await sendChatAttempt(
              pending.text,
              pending.onStreamUpdate,
              pending.attachments,
              { skipUserAppend: true, providerOverride: providerName }
            );
          }
        }}
        onSelectBackupKey={async ({
          providerName,
          backupIndex,
          markOldExhausted,
          retry,
        }) => {
          await handleRotateProviderKey({
            name: providerName,
            backupIndex,
            archiveOldKey: true,
            markOldExhausted,
          });
          setKeySwitchModal(null);
          setStatusMessage(`Clave de respaldo activada en ${providerName}`);
          if (retry && pendingRetryRef.current) {
            const pending = pendingRetryRef.current;
            pendingRetryRef.current = null;
            await sendChatAttempt(
              pending.text,
              pending.onStreamUpdate,
              pending.attachments,
              { skipUserAppend: true, providerOverride: providerName }
            );
          }
        }}
        onSwitchProvider={async (altProvider, retry) => {
          await handleSelectProvider(altProvider);
          setKeySwitchModal(null);
          setStatusMessage(`Cambiado a ${altProvider}`);
          if (retry && pendingRetryRef.current) {
            const pending = pendingRetryRef.current;
            pendingRetryRef.current = null;
            await sendChatAttempt(
              pending.text,
              pending.onStreamUpdate,
              pending.attachments,
              { skipUserAppend: true, providerOverride: altProvider }
            );
          }
        }}
        onOpenProvidersTab={() => setActiveTab('providers')}
      />
    </div>
  );
}

export default App;
