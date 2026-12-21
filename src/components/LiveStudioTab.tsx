import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Columns2,
  Edit3,
  Eye,
  FileCode2,
  FilePlus2,
  FolderPlus,
  GitCompare,
  Globe,
  Hammer,
  Maximize2,
  Minimize2,
  Monitor,
  Network,
  PanelBottomClose,
  PanelBottomOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  Server,
  Smartphone,
  Square,
  Tablet,
  Terminal,
  TestTube2,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import type {
  BackupEntry,
  FileChangeAttribution,
  LiveStudioActivityEvent,
  LiveStudioStateSnapshot,
  WorkspaceFile,
  WorkspaceSearchMatch,
} from '../types';
import { apiFetch, readJsonResponse, requestServerApproval } from '../utils/http';
import type { SavedProviderRecord } from '../utils/providerStorage';
import {
  buildFileTree,
  detectLanguageLabel,
  DiffBackupModal,
  highlightLineTokens,
  type TreeNode,
} from './live-studio/codeUtils';
import {
  ExplorerStatusBadge,
  FileTypeIcon,
  FolderTypeIcon,
} from './file-explorer/fileVisuals';

interface LiveStudioTabProps {
  activeProjectPath: string;
  activeProjectId?: string;
  getSavedProvidersForSync?: () => SavedProviderRecord[];
  onRefreshWorkspace: () => Promise<void>;
  onRefreshBackups: () => Promise<void>;
  onNavigateToGlobalChat: () => void;
  onAlert: (title: string, message: string) => Promise<void>;
  onConfirm: (
    title: string,
    message: string,
    variant?: 'info' | 'warning' | 'danger'
  ) => Promise<boolean>;
  onPrompt: (
    title: string,
    message: string,
    defaultValue?: string
  ) => Promise<string | null>;
  onStatusMessage: (msg: string) => void;
}

type StudioViewMode = 'split' | 'preview' | 'code';
type ViewportSize = 'desktop' | 'tablet' | 'mobile';
type ConsoleTabId = 'activity' | 'errors' | 'build' | 'tests' | 'terminal';

interface OpenEditorTab {
  path: string;
  projectPath?: string;
  content: string;
  savedContent: string;
  loading?: boolean;
}

interface DiagnosticIssue {
  file: string;
  line: number;
  message: string;
  severity?: 'error' | 'warning';
}

interface PreviewRuntimeMessage {
  id: string;
  kind: 'error' | 'warn';
  category?: string;
  message: string;
  detail?: string;
  timestamp: string;
}

interface PreviewArchitectureSummary {
  kind: 'frontend' | 'backend' | 'fullstack' | 'unknown';
  stack: string[];
  hasFrontendEntry: boolean;
  hasBackendEntry: boolean;
  backendCandidate?: {
    entryFile: string;
    runtime: 'node' | 'tsx';
    usesWebSocket: boolean;
    requiresSecrets: boolean;
    missingSecretHints: string[];
    safeToSpawn: boolean;
    reason?: string;
  };
  apiRoutesDetected: string[];
  firebase: {
    status: 'not-used' | 'configured' | 'incomplete' | 'duplicate-init';
    projectId?: string;
    warnings: string[];
  };
}

interface PreviewBackendSummary {
  state: 'stopped' | 'starting' | 'running' | 'error' | 'blocked';
  projectPath: string;
  entryFile?: string;
  runtime?: 'node' | 'tsx';
  port?: number;
  error?: string;
  usesWebSocket: boolean;
  requiresSecrets: boolean;
  missingSecretHints: string[];
  logCount: number;
}

export function LiveStudioTab({
  activeProjectPath,
  activeProjectId,
  getSavedProvidersForSync,
  onRefreshWorkspace,
  onRefreshBackups,
  onNavigateToGlobalChat,
  onAlert,
  onConfirm,
  onPrompt,
  onStatusMessage,
}: LiveStudioTabProps) {
  const [snapshot, setSnapshot] = useState<LiveStudioStateSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<StudioViewMode>('split');
  const [viewport, setViewport] = useState<ViewportSize>('desktop');
  const [explorerOpen, setExplorerOpen] = useState(true);
  const [consoleOpen, setConsoleOpen] = useState(true);
  const [consoleTab, setConsoleTab] = useState<ConsoleTabId>('activity');
  const [consoleHeight, setConsoleHeight] = useState(172);
  const [explorerWidth, setExplorerWidth] = useState(228);
  const [splitRatio, setSplitRatio] = useState(0.56);
  const [previewFullscreen, setPreviewFullscreen] = useState(false);

  // Explorer & search
  const [fileFilter, setFileFilter] = useState('');
  const [searchMode, setSearchMode] = useState<'files' | 'code'>('files');
  const [codeMatches, setCodeMatches] = useState<WorkspaceSearchMatch[]>([]);
  const [searchingCode, setSearchingCode] = useState(false);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});

  // Code Editor tabs & find
  const [openTabs, setOpenTabs] = useState<OpenEditorTab[]>([]);
  const [activeTabPath, setActiveTabPath] = useState('');
  const [savingPath, setSavingPath] = useState('');
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [cursorInfo, setCursorInfo] = useState({ line: 1, col: 1 });

  // Diff / Backup compare modal
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [diffBackupId, setDiffBackupId] = useState('');
  const [diffPatch, setDiffPatch] = useState('');
  const [diffLoading, setDiffLoading] = useState(false);

  // Console execution outputs
  const [buildOutput, setBuildOutput] = useState('');
  const [buildOk, setBuildOk] = useState<boolean | null>(null);
  const [testsOutput, setTestsOutput] = useState('');
  const [testsOk, setTestsOk] = useState<boolean | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticIssue[]>([]);
  const [previewErrors, setPreviewErrors] = useState<PreviewRuntimeMessage[]>([]);
  const [runningAction, setRunningAction] = useState<string>('');
  const [repairingStudio, setRepairingStudio] = useState(false);
  const [terminalCmd, setTerminalCmd] = useState('git status');
  const [terminalOutput, setTerminalOutput] = useState('');
  const [runningTerminal, setRunningTerminal] = useState(false);

  // Full-stack architecture & isolated backend state
  const [architecture, setArchitecture] = useState<PreviewArchitectureSummary | null>(null);
  const [backendStatus, setBackendStatus] = useState<PreviewBackendSummary | null>(null);
  const [backendBusy, setBackendBusy] = useState(false);
  const [recoveringWorkspace, setRecoveringWorkspace] = useState(false);
  const recoverZipInputRef = useRef<HTMLInputElement | null>(null);
  const [recoveryInfo, setRecoveryInfo] = useState<{
    needed: boolean;
    requestedProjectId?: string;
    requestedProjectPath?: string;
    error?: string;
    outcome?: 'full' | 'partial' | 'metadata_only' | 'pending_source_import';
    sourceKind?: string;
    message?: string;
  }>({ needed: false });

  // Preview iframe reload, isolated token & entry selection
  const [previewVersion, setPreviewVersion] = useState(1);
  const [selectedPreviewEntry, setSelectedPreviewEntry] = useState('');
  const [previewIframeSrc, setPreviewIframeSrc] = useState('');
  const [previewLoadError, setPreviewLoadError] = useState('');
  const previewBridgeNonceRef = useRef<string>('');
  const previewRenewTimerRef = useRef<number | null>(null);
  const lastSyncedProjectPathRef = useRef<string>('');
  const reloadTimerRef = useRef<number | null>(null);
  const stateRefreshTimerRef = useRef<number | null>(null);
  const codeTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const codeHighlightRef = useRef<HTMLPreElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);

  const schedulePreviewReload = useCallback(() => {
    if (reloadTimerRef.current) {
      window.clearTimeout(reloadTimerRef.current);
    }
    reloadTimerRef.current = window.setTimeout(() => {
      reloadTimerRef.current = null;
      setPreviewErrors([]);
      setPreviewVersion((v) => v + 1);
    }, 350);
  }, []);

  useEffect(() => {
    return () => {
      if (reloadTimerRef.current) {
        window.clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = null;
      }
      if (stateRefreshTimerRef.current) {
        window.clearTimeout(stateRefreshTimerRef.current);
        stateRefreshTimerRef.current = null;
      }
      if (previewRenewTimerRef.current) {
        window.clearTimeout(previewRenewTimerRef.current);
        previewRenewTimerRef.current = null;
      }
    };
  }, []);

  const refreshState = useCallback(async () => {
    const params = new URLSearchParams();
    if (activeProjectPath) params.set('projectPath', activeProjectPath);
    if (activeProjectId) params.set('projectId', activeProjectId);
    const qs = params.toString();
    const url = qs ? `/api/live-studio/state?${qs}` : '/api/live-studio/state';
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await apiFetch(url);
        const data = await readJsonResponse<
          LiveStudioStateSnapshot & {
            activeProjectId?: string;
            recoveryOutcome?: 'full' | 'partial' | 'metadata_only' | 'pending_source_import';
            recoverySourceKind?: string;
            recoveryMessage?: string;
            recoveryNeeded?: boolean;
            requestedProjectId?: string;
            requestedProjectPath?: string;
            recoveryError?: string;
          }
        >(res, 'Error cargando estado de Live Studio.');
        setSnapshot(data);
        setRecoveryInfo({
          needed: Boolean(data.recoveryNeeded),
          requestedProjectId: data.requestedProjectId || data.activeProjectId,
          requestedProjectPath: data.requestedProjectPath || data.activePath,
          error: data.recoveryError,
          outcome: data.recoveryOutcome,
          sourceKind: data.recoverySourceKind,
          message: data.recoveryMessage,
        });
        setPreviewLoadError('');
        setLoading(false);
        return;
      } catch (err: unknown) {
        lastErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 450));
        }
      }
    }
    setPreviewLoadError(
      lastErr instanceof Error ? lastErr.message : 'Error cargando estado de Live Studio.'
    );
    setLoading(false);
  }, [activeProjectPath, activeProjectId]);

  const scheduleStateRefresh = useCallback(() => {
    if (stateRefreshTimerRef.current) {
      window.clearTimeout(stateRefreshTimerRef.current);
    }
    stateRefreshTimerRef.current = window.setTimeout(() => {
      stateRefreshTimerRef.current = null;
      refreshState().catch(() => {});
    }, 250);
  }, [refreshState]);

  useEffect(() => {
    refreshState();
  }, [refreshState, activeProjectPath, activeProjectId]);

  const handleRecoverRequestedProject = useCallback(async () => {
    const pid = recoveryInfo.requestedProjectId || activeProjectId || '';
    if (!pid || recoveringWorkspace) return;
    setRecoveringWorkspace(true);
    try {
      const res = await apiFetch('/api/workspace/projects/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: pid,
          name:
            recoveryInfo.requestedProjectPath?.split('/').pop() ||
            pid,
          description: 'Workspace recuperado directamente desde Live Studio.',
          projectType: 'web',
          techStack: [],
        }),
      });
      const data = await readJsonResponse<{
        project?: { name?: string; path?: string; projectId?: string };
        recoveryReport?: {
          outcome?: 'full' | 'partial' | 'metadata_only' | 'pending_source_import';
          sourceKind?: string;
          message?: string;
        };
      }>(res, 'No se pudo recuperar el workspace del proyecto.');
      const report = data.recoveryReport;
      setRecoveryInfo({
        needed: false,
        requestedProjectId: data.project?.projectId || pid,
        requestedProjectPath: data.project?.path,
        outcome: report?.outcome,
        sourceKind: report?.sourceKind,
        message: report?.message,
      });
      onStatusMessage(
        report?.message ||
          `Workspace "${data.project?.name || pid}" recuperado en Live Studio.`
      );
      await onRefreshWorkspace();
      await refreshState();
    } catch (err: unknown) {
      await onAlert(
        'Recuperar workspace',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setRecoveringWorkspace(false);
    }
  }, [
    recoveryInfo,
    activeProjectId,
    recoveringWorkspace,
    onRefreshWorkspace,
    refreshState,
    onStatusMessage,
    onAlert,
  ]);

  const handleRecoverProjectFromZip = useCallback(
    async (file: File) => {
      const pid = recoveryInfo.requestedProjectId || activeProjectId || '';
      if (!pid || recoveringWorkspace) return;
      setRecoveringWorkspace(true);
      try {
        const formData = new FormData();
        formData.append('file', file);
        const res = await apiFetch(
          `/api/workspace/projects/${encodeURIComponent(pid)}/recover-from-zip`,
          { method: 'POST', body: formData }
        );
        const data = await readJsonResponse<{
          project?: { name?: string; path?: string; projectId?: string };
          recoveryReport?: {
            outcome?: 'full' | 'partial' | 'metadata_only' | 'pending_source_import';
            sourceKind?: string;
            message?: string;
          };
        }>(res, 'No se pudo restaurar el código fuente desde el ZIP.');
        setRecoveryInfo({
          needed: false,
          requestedProjectId: data.project?.projectId || pid,
          requestedProjectPath: data.project?.path,
          outcome: data.recoveryReport?.outcome,
          sourceKind: data.recoveryReport?.sourceKind,
          message: data.recoveryReport?.message,
        });
        onStatusMessage(
          data.recoveryReport?.message ||
            `Código fuente restaurado desde ${file.name} en Live Studio.`
        );
        await onRefreshWorkspace();
        await refreshState();
      } catch (err: unknown) {
        await onAlert(
          'Importar ZIP original',
          err instanceof Error ? err.message : String(err)
        );
      } finally {
        setRecoveringWorkspace(false);
        if (recoverZipInputRef.current) recoverZipInputRef.current.value = '';
      }
    },
    [
      recoveryInfo.requestedProjectId,
      activeProjectId,
      recoveringWorkspace,
      onRefreshWorkspace,
      refreshState,
      onStatusMessage,
      onAlert,
    ]
  );

  const refreshArchitecture = useCallback(async () => {
    try {
      const targetPath = snapshot?.activePath || activeProjectPath;
      const params = new URLSearchParams();
      if (targetPath) params.set('projectPath', targetPath);
      if (activeProjectId) params.set('projectId', activeProjectId);
      const qs = params.toString();
      const res = await apiFetch(
        qs ? `/api/live-studio/architecture?${qs}` : '/api/live-studio/architecture'
      );
      if (!res.ok) {
        setArchitecture(null);
        setBackendStatus(null);
        return;
      }
      const data = await readJsonResponse<{
        architecture?: PreviewArchitectureSummary;
        backend?: PreviewBackendSummary;
      }>(res, 'Error leyendo arquitectura del proyecto.');
      setArchitecture(data.architecture || null);
      setBackendStatus(data.backend || null);
    } catch {
      setArchitecture(null);
      setBackendStatus(null);
    }
  }, [snapshot?.activePath, activeProjectPath, activeProjectId]);

  useEffect(() => {
    if (!snapshot?.activePath) {
      setArchitecture(null);
      setBackendStatus(null);
      return;
    }
    void refreshArchitecture();
  }, [snapshot?.activePath, refreshArchitecture]);

  const handleBackendAction = useCallback(
    async (action: 'start' | 'stop' | 'restart') => {
      if (backendBusy) return;
      setBackendBusy(true);
      try {
        const res = await apiFetch(`/api/live-studio/backend/${action}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectPath: snapshot?.activePath || activeProjectPath || undefined,
            projectId: activeProjectId || undefined,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          backend?: PreviewBackendSummary;
          error?: string;
        };
        if (data.backend) {
          setBackendStatus(data.backend);
          if (data.backend.state === 'running') {
            onStatusMessage(
              `Backend aislado activo en puerto interno ${data.backend.port ?? ''}.`
            );
            setPreviewVersion((v) => v + 1);
          } else if (data.backend.state === 'stopped') {
            onStatusMessage('Backend aislado detenido.');
          } else if (data.backend.error) {
            setPreviewErrors((prev) => [
              {
                id: `be_${Date.now()}`,
                kind: 'error',
                category:
                  data.backend?.state === 'blocked'
                    ? 'sandbox_error'
                    : 'backend_start_error',
                message: data.backend?.error || 'Error iniciando backend aislado.',
                timestamp: new Date().toISOString(),
              },
              ...prev.slice(0, 50),
            ]);
          }
        } else if (data.error) {
          setPreviewErrors((prev) => [
            {
              id: `be_${Date.now()}`,
              kind: 'error',
              category: 'backend_start_error',
              message: data.error || 'Error gestionando backend aislado.',
              timestamp: new Date().toISOString(),
            },
            ...prev.slice(0, 50),
          ]);
        }
      } catch (err: unknown) {
        setPreviewErrors((prev) => [
          {
            id: `be_${Date.now()}`,
            kind: 'error',
            category: 'backend_connection_error',
            message: err instanceof Error ? err.message : String(err),
            timestamp: new Date().toISOString(),
          },
          ...prev.slice(0, 50),
        ]);
      } finally {
        setBackendBusy(false);
      }
    },
    [backendBusy, onStatusMessage]
  );

  // Real-time SSE activity feed with automatic reconnect & backoff
  useEffect(() => {
    let controller: AbortController | null = null;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let backoffTimer: number | null = null;
    let resolveBackoff: (() => void) | null = null;
    let cancelled = false;
    let reconnectAttempt = 0;

    const connectSse = async () => {
      while (!cancelled) {
        controller = new AbortController();
        try {
          const res = await apiFetch('/api/live-studio/events', {
            signal: controller.signal,
          });
          if (!res.ok || !res.body) {
            throw new Error(`SSE status ${res.status}`);
          }
          reconnectAttempt = 0;
          const reader = res.body.getReader();
          activeReader = reader;
          const decoder = new TextDecoder('utf-8');
          let buffer = '';
          while (!cancelled) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop() ?? '';
            for (const frame of frames) {
              for (const rawLine of frame.split(/\r?\n/)) {
                const line = rawLine.trim();
                if (!line.startsWith('data:')) continue;
                const jsonStr = line.slice(5).trim();
                if (!jsonStr) continue;
                try {
                  const payload = JSON.parse(jsonStr) as {
                    event?: string;
                    activity?: LiveStudioActivityEvent;
                  };
                  if (payload.event === 'activity' && payload.activity) {
                    const act = payload.activity;
                    setSnapshot((prev) =>
                      prev
                        ? {
                            ...prev,
                            activityLog: [act, ...prev.activityLog].slice(0, 80),
                          }
                        : prev
                    );
                    if (
                      act.type === 'file_created' ||
                      act.type === 'file_modified' ||
                      act.type === 'folder_created' ||
                      act.type === 'path_renamed' ||
                      act.type === 'path_deleted' ||
                      act.type === 'backup_restored' ||
                      act.type === 'build' ||
                      act.type === 'preview'
                    ) {
                      scheduleStateRefresh();
                      schedulePreviewReload();
                      if (
                        (act.type === 'file_modified' || act.type === 'backup_restored') &&
                        act.path
                      ) {
                        const modifiedPath = act.path;
                        apiFetch(
                          `/api/workspace/file?path=${encodeURIComponent(modifiedPath)}`
                        )
                          .then((r) => (r.ok ? r.json() : null))
                          .then((data: { content?: string } | null) => {
                            if (cancelled || !data || typeof data.content !== 'string') return;
                            setOpenTabs((prev) =>
                              prev.map((t) =>
                                t.path === modifiedPath && t.content === t.savedContent
                                  ? {
                                      ...t,
                                      content: data.content!,
                                      savedContent: data.content!,
                                    }
                                  : t
                              )
                            );
                          })
                          .catch(() => {});
                      }
                    }
                  }
                } catch {
                  // ignore malformed frame
                }
              }
            }
          }
        } catch {
          // reconnect below unless cancelled
        } finally {
          if (activeReader) {
            activeReader.cancel().catch(() => {});
            activeReader = null;
          }
        }
        if (cancelled) break;
        reconnectAttempt = Math.min(reconnectAttempt + 1, 5);
        const backoffMs = Math.min(10_000, 1000 * Math.pow(1.6, reconnectAttempt - 1));
        await new Promise<void>((resolve) => {
          resolveBackoff = resolve;
          backoffTimer = window.setTimeout(() => {
            backoffTimer = null;
            resolveBackoff = null;
            resolve();
          }, backoffMs);
        });
      }
    };

    void connectSse();
    return () => {
      cancelled = true;
      controller?.abort();
      if (activeReader) {
        activeReader.cancel().catch(() => {});
        activeReader = null;
      }
      if (backoffTimer !== null) {
        window.clearTimeout(backoffTimer);
        backoffTimer = null;
      }
      if (resolveBackoff) {
        const done = resolveBackoff;
        resolveBackoff = null;
        done();
      }
    };
  }, [schedulePreviewReload, scheduleStateRefresh]);

  // Listen to preview iframe postMessage runtime errors/warnings (verified by bridgeNonce from opaque sandbox origin)
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== 'null' && ev.origin !== window.location.origin) return;
      const data = ev.data as {
        type?: string;
        nonce?: string;
        kind?: 'error' | 'warn';
        category?: string;
        message?: string;
        detail?: string;
        timestamp?: string;
      };
      if (!data || data.type !== 'minato-preview-event') return;
      if (
        !previewBridgeNonceRef.current ||
        data.nonce !== previewBridgeNonceRef.current
      ) {
        return;
      }
      const msgText = String(data.message || 'Error en vista previa');
      if (
        data.kind === 'warn' &&
        /cdn\.tailwindcss\.com\s+should\s+not\s+be\s+used\s+in\s+production/i.test(
          msgText
        )
      ) {
        return;
      }
      setPreviewErrors((prev) => [
        {
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: data.kind === 'warn' ? 'warn' : 'error',
          category: typeof data.category === 'string' ? data.category : undefined,
          message: msgText,
          detail: data.detail,
          timestamp: data.timestamp || new Date().toISOString(),
        },
        ...prev.slice(0, 50),
      ]);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const openFileInEditor = useCallback(
    async (relPath: string, expectedProjectPath?: string) => {
      const targetProj = expectedProjectPath || snapshot?.activePath || activeProjectPath;
      const existing = openTabs.find(
        (t) => t.path === relPath && (!t.projectPath || t.projectPath === targetProj)
      );
      if (existing && lastSyncedProjectPathRef.current === targetProj) {
        setActiveTabPath(relPath);
        return;
      }
      setOpenTabs((prev) =>
        prev.some((t) => t.path === relPath && t.projectPath === targetProj)
          ? prev
          : [
              ...prev.filter((t) => !t.projectPath || t.projectPath === targetProj),
              { path: relPath, projectPath: targetProj, content: '', savedContent: '', loading: true },
            ]
      );
      setActiveTabPath(relPath);
      try {
        const fileParams = new URLSearchParams({ path: relPath });
        if (targetProj) {
          fileParams.set('projectPath', targetProj);
        }
        const res = await apiFetch(`/api/workspace/file?${fileParams.toString()}`);
        const data = await readJsonResponse<{ content?: string }>(
          res,
          'No se pudo leer el archivo.'
        );
        // Ignore stale responses if the user switched projects while reading the file
        if (
          targetProj &&
          lastSyncedProjectPathRef.current &&
          lastSyncedProjectPathRef.current !== targetProj
        ) {
          return;
        }
        const content = data.content || '';
        setOpenTabs((prev) =>
          prev.map((t) =>
            t.path === relPath
              ? { ...t, content, savedContent: content, loading: false }
              : t
          )
        );
      } catch (err: unknown) {
        if (
          targetProj &&
          lastSyncedProjectPathRef.current &&
          lastSyncedProjectPathRef.current !== targetProj
        ) {
          return;
        }
        setOpenTabs((prev) => prev.filter((t) => t.path !== relPath));
        await onAlert('Editor', err instanceof Error ? err.message : String(err));
      }
    },
    [onAlert, openTabs, snapshot?.activePath, activeProjectPath]
  );

  // Reset all project-scoped editor & preview state whenever activePath switches externally
  useEffect(() => {
    const currentPath = snapshot?.activePath || '';
    if (!currentPath) return;
    if (lastSyncedProjectPathRef.current && lastSyncedProjectPathRef.current !== currentPath) {
      setOpenTabs([]);
      setActiveTabPath('');
      setSelectedPreviewEntry('');
      setPreviewErrors([]);
      setDiagnostics([]);
      setBuildOutput('');
      setBuildOk(null);
      setTestsOutput('');
      setTestsOk(null);
      setPreviewIframeSrc('');
      setPreviewLoadError('');
      setCodeMatches([]);
      setExpandedDirs({});
    }
    lastSyncedProjectPathRef.current = currentPath;
  }, [snapshot?.activePath]);

  // Auto-open entry file when project switches or has no open tabs for THIS project
  useEffect(() => {
    if (!snapshot || snapshot.files.length === 0) return;
    if (
      lastSyncedProjectPathRef.current &&
      lastSyncedProjectPathRef.current !== snapshot.activePath
    ) {
      return;
    }
    const projectTabs = openTabs.filter(
      (t) => !t.projectPath || t.projectPath === snapshot.activePath
    );
    const stillValid = projectTabs.some((t) =>
      snapshot.files.some((f) => f.path === t.path)
    );
    if (projectTabs.length === 0 || !stillValid) {
      const preferred =
        (snapshot.previewEntry &&
          snapshot.files.find((f) => f.path === snapshot.previewEntry)) ||
        snapshot.files.find((f) => f.path === 'index.html') ||
        snapshot.files.find((f) => /(?:^|\/)index\.html?$/i.test(f.path)) ||
        snapshot.files.find((f) => /src\/(App|main)\.(tsx|ts|jsx|js)$/.test(f.path)) ||
        snapshot.files[0];
      if (preferred) {
        openFileInEditor(preferred.path, snapshot.activePath);
      }
    }
  }, [snapshot, openTabs, openFileInEditor]);

  const activePreviewEntry = useMemo(() => {
    if (!snapshot) return '';
    if (
      selectedPreviewEntry &&
      snapshot.htmlEntries?.includes(selectedPreviewEntry)
    ) {
      return selectedPreviewEntry;
    }
    return snapshot.previewEntry || '';
  }, [snapshot, selectedPreviewEntry]);

  useEffect(() => {
    if (previewRenewTimerRef.current) {
      window.clearTimeout(previewRenewTimerRef.current);
      previewRenewTimerRef.current = null;
    }
    if (!snapshot?.activePath || !snapshot.hasIndexHtml) {
      setPreviewIframeSrc('');
      return;
    }
    let cancelled = false;
    setPreviewLoadError('');
    const targetProjectPath = snapshot.activePath || activeProjectPath;

    const issueAndSchedule = async (attempt = 0) => {
      try {
        const res = await apiFetch('/api/live-studio/preview-token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            entry: activePreviewEntry,
            projectPath: targetProjectPath || undefined,
            projectId: activeProjectId || undefined,
          }),
        });
        const data = await readJsonResponse<{
          previewUrl?: string;
          bridgeNonce?: string;
          expiresAt?: number;
        }>(res, 'No se pudo autenticar la vista previa.');
        if (!cancelled && data.previewUrl) {
          previewBridgeNonceRef.current = data.bridgeNonce || '';
          const sep = data.previewUrl.includes('?') ? '&' : '?';
          setPreviewIframeSrc(`${data.previewUrl}${sep}v=${previewVersion}`);
          setPreviewLoadError('');
          // Automatically renew preview token 2 minutes before expiry (min 30s)
          if (typeof data.expiresAt === 'number' && data.expiresAt > Date.now()) {
            const leadMs = Math.max(30_000, data.expiresAt - Date.now() - 120_000);
            previewRenewTimerRef.current = window.setTimeout(() => {
              previewRenewTimerRef.current = null;
              if (!cancelled) {
                void issueAndSchedule(0);
              }
            }, Math.min(leadMs, 24 * 60 * 60 * 1000));
          }
        }
      } catch (err: unknown) {
        if (cancelled) return;
        if (attempt < 2) {
          previewRenewTimerRef.current = window.setTimeout(() => {
            previewRenewTimerRef.current = null;
            if (!cancelled) {
              void issueAndSchedule(attempt + 1);
            }
          }, (attempt + 1) * 700);
          return;
        }
        setPreviewIframeSrc('');
        setPreviewLoadError(
          err instanceof Error ? err.message : 'No se pudo cargar la vista previa.'
        );
      }
    };

    void issueAndSchedule(0);
    return () => {
      cancelled = true;
      if (previewRenewTimerRef.current) {
        window.clearTimeout(previewRenewTimerRef.current);
        previewRenewTimerRef.current = null;
      }
    };
  }, [
    snapshot?.activePath,
    snapshot?.hasIndexHtml,
    activeProjectPath,
    activeProjectId,
    activePreviewEntry,
    previewVersion,
  ]);

  const activeTab = useMemo(
    () =>
      openTabs.find(
        (t) =>
          t.path === activeTabPath &&
          (!t.projectPath || !snapshot?.activePath || t.projectPath === snapshot.activePath)
      ) || null,
    [openTabs, activeTabPath, snapshot?.activePath]
  );

  const isDirty = Boolean(activeTab && activeTab.content !== activeTab.savedContent);

  const handleSaveActiveFile = useCallback(async () => {
    if (!activeTab || activeTab.loading) return;
    setSavingPath(activeTab.path);
    try {
      const approvalToken = await requestServerApproval('workspace_file_save', {
        path: activeTab.path,
        content: activeTab.content,
      });
      const res = await apiFetch('/api/workspace/file/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: activeTab.path,
          content: activeTab.content,
          approvalToken,
        }),
      });
      await readJsonResponse(res, 'Error guardando archivo.');
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.path === activeTab.path ? { ...t, savedContent: t.content } : t
        )
      );
      await Promise.all([refreshState(), onRefreshWorkspace(), onRefreshBackups()]);
      schedulePreviewReload();
      onStatusMessage(`Guardado: ${activeTab.path}`);
    } catch (err: unknown) {
      await onAlert('Guardar archivo', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPath('');
    }
  }, [
    activeTab,
    onAlert,
    onRefreshBackups,
    onRefreshWorkspace,
    onStatusMessage,
    refreshState,
    schedulePreviewReload,
  ]);

  // Global keyboard shortcuts inside Live Studio (Ctrl+S, Ctrl+F)
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
        if (activeTab) {
          ev.preventDefault();
          handleSaveActiveFile();
        }
      } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f') {
        if (viewMode !== 'preview' && activeTab) {
          ev.preventDefault();
          setFindOpen(true);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, handleSaveActiveFile, viewMode]);

  const handleSwitchProject = async (folderPath: string) => {
    if (!folderPath) return;
    try {
      const res = await apiFetch('/api/workspace/projects/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderPath }),
      });
      await readJsonResponse(res, 'No se pudo cambiar de proyecto.');
      setOpenTabs([]);
      setActiveTabPath('');
      setSelectedPreviewEntry('');
      setPreviewErrors([]);
      await Promise.all([refreshState(), onRefreshWorkspace(), onRefreshBackups()]);
      schedulePreviewReload();
      onStatusMessage(`Proyecto activo: ${folderPath.split('/').pop()}`);
    } catch (err: unknown) {
      await onAlert('Proyecto', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateWebTemplate = async () => {
    const name = await onPrompt(
      'Nuevo proyecto web en vivo',
      'Nombre de la carpeta sandbox (se creará index.html, styles.css y app.js):',
      `minato-web-${Date.now().toString().slice(-4)}`
    );
    if (!name || !name.trim()) return;
    try {
      const res = await apiFetch('/api/live-studio/template/web', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sandboxName: name.trim() }),
      });
      const data = await readJsonResponse<LiveStudioStateSnapshot>(
        res,
        'No se pudo crear la plantilla web.'
      );
      setSnapshot(data);
      setOpenTabs([]);
      setActiveTabPath('');
      setSelectedPreviewEntry('');
      setPreviewErrors([]);
      await Promise.all([onRefreshWorkspace(), onRefreshBackups()]);
      schedulePreviewReload();
      onStatusMessage(`Proyecto web "${name.trim()}" listo en Live Studio`);
    } catch (err: unknown) {
      await onAlert('Plantilla Web', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateFile = async () => {
    const rel = await onPrompt(
      'Crear archivo',
      'Ruta relativa del nuevo archivo (ej: src/utils.ts):',
      'src/nuevo.ts'
    );
    if (!rel || !rel.trim()) return;
    const cleanRel = rel.trim();
    try {
      const approvalToken = await requestServerApproval('workspace_file_create', {
        path: cleanRel,
        content: '',
      });
      const res = await apiFetch('/api/workspace/file/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: cleanRel, content: '', approvalToken }),
      });
      await readJsonResponse(res, 'Error creando archivo.');
      await Promise.all([refreshState(), onRefreshWorkspace()]);
      await openFileInEditor(cleanRel);
    } catch (err: unknown) {
      await onAlert('Crear archivo', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateFolder = async () => {
    const rel = await onPrompt(
      'Crear carpeta',
      'Ruta de la nueva carpeta (ej: src/components):',
      'src/components'
    );
    if (!rel || !rel.trim()) return;
    const cleanRel = rel.trim();
    try {
      const approvalToken = await requestServerApproval('workspace_folder_create', {
        path: cleanRel,
      });
      const res = await apiFetch('/api/live-studio/folder/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: cleanRel, approvalToken }),
      });
      const data = await readJsonResponse<LiveStudioStateSnapshot>(
        res,
        'Error creando carpeta.'
      );
      setSnapshot(data);
      setExpandedDirs((prev) => ({ ...prev, [cleanRel]: true }));
      await onRefreshWorkspace();
    } catch (err: unknown) {
      await onAlert('Crear carpeta', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRenamePath = async (oldPath: string) => {
    const newPath = await onPrompt(
      'Renombrar o mover',
      `Nueva ruta para "${oldPath}":`,
      oldPath
    );
    if (!newPath || !newPath.trim() || newPath.trim() === oldPath) return;
    const cleanNew = newPath.trim();
    try {
      const approvalToken = await requestServerApproval('workspace_rename', {
        oldPath,
        newPath: cleanNew,
      });
      const res = await apiFetch('/api/live-studio/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldPath, newPath: cleanNew, approvalToken }),
      });
      const data = await readJsonResponse<LiveStudioStateSnapshot>(
        res,
        'Error renombrando ruta.'
      );
      setSnapshot(data);
      setOpenTabs((prev) =>
        prev.map((t) => (t.path === oldPath ? { ...t, path: cleanNew } : t))
      );
      if (activeTabPath === oldPath) setActiveTabPath(cleanNew);
      await onRefreshWorkspace();
      schedulePreviewReload();
    } catch (err: unknown) {
      await onAlert('Renombrar', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeletePath = async (targetPath: string) => {
    const ok = await onConfirm(
      'Eliminar del proyecto',
      `¿Eliminar "${targetPath}"? (Si es un archivo se creará un backup automático antes de eliminarlo).`,
      'danger'
    );
    if (!ok) return;
    try {
      const approvalToken = await requestServerApproval('workspace_delete', {
        path: targetPath,
      });
      const res = await apiFetch('/api/live-studio/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath, approvalToken }),
      });
      const data = await readJsonResponse<LiveStudioStateSnapshot>(
        res,
        'Error eliminando elemento.'
      );
      setSnapshot(data);
      setOpenTabs((prev) => prev.filter((t) => t.path !== targetPath));
      if (activeTabPath === targetPath) setActiveTabPath('');
      await Promise.all([onRefreshWorkspace(), onRefreshBackups()]);
      schedulePreviewReload();
    } catch (err: unknown) {
      await onAlert('Eliminar', err instanceof Error ? err.message : String(err));
    }
  };

  const handleControlledAction = async (
    action: 'build' | 'tests' | 'diagnostics' | 'typecheck'
  ) => {
    setRunningAction(action);
    setConsoleOpen(true);
    if (action === 'build' || action === 'typecheck') setConsoleTab('build');
    else if (action === 'tests') setConsoleTab('tests');
    else setConsoleTab('errors');

    try {
      const approvalToken = await requestServerApproval('live_studio_exec', {
        action,
        target: '',
      });
      const res = await apiFetch('/api/live-studio/exec', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, target: '', approvalToken }),
      });
      const data = await readJsonResponse<{
        ok: boolean;
        command: string;
        stdout: string;
        stderr: string;
        returncode: number;
        issues?: DiagnosticIssue[];
        snapshot?: LiveStudioStateSnapshot;
      }>(res, `Error ejecutando ${action}.`);

      if (data.snapshot) setSnapshot(data.snapshot);
      const formatted = `$ ${data.command}\n${data.stdout || ''}${data.stderr ? `\n${data.stderr}` : ''}\n[exit ${data.returncode}]`;

      if (action === 'build' || action === 'typecheck') {
        setBuildOutput(formatted);
        setBuildOk(data.ok);
        if (data.ok) schedulePreviewReload();
      } else if (action === 'tests') {
        setTestsOutput(formatted);
        setTestsOk(data.ok);
      } else if (action === 'diagnostics') {
        const mergedIssues: DiagnosticIssue[] = [...(data.issues || [])];
        try {
          const valRes = await apiFetch('/api/live-studio/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          });
          if (valRes.ok) {
            const valData = (await valRes.json()) as {
              completenessIssues?: Array<{ file: string; issues: string[] }>;
              crossModule?: { issues: Array<{ fromFile: string; reason: string }> };
              webgl?: { findings: Array<{ file: string; severity: 'error' | 'warning'; message: string }> };
              dependencies?: { requiresInstallApproval: boolean; missingPackages: string[] };
              esbuildBundleOk?: boolean | null;
              esbuildBundleError?: string;
            };
            for (const c of valData.completenessIssues || []) {
              mergedIssues.push({
                file: c.file,
                line: 1,
                severity: 'error',
                message: `Incompleto/truncado: ${c.issues.join('; ')}`,
              });
            }
            for (const x of valData.crossModule?.issues || []) {
              mergedIssues.push({
                file: x.fromFile,
                line: 1,
                severity: 'error',
                message: `Import cruzado: ${x.reason}`,
              });
            }
            for (const w of valData.webgl?.findings || []) {
              mergedIssues.push({
                file: w.file,
                line: 1,
                severity: w.severity,
                message: `WebGL/Three.js: ${w.message}`,
              });
            }
            if (valData.dependencies?.requiresInstallApproval) {
              mergedIssues.push({
                file: 'package.json',
                line: 1,
                severity: 'warning',
                message: `Dependencias faltantes localmente: ${valData.dependencies.missingPackages.join(', ')}`,
              });
            }
            if (valData.esbuildBundleOk === false && valData.esbuildBundleError) {
              mergedIssues.push({
                file: 'index.html',
                line: 1,
                severity: 'error',
                message: `Bundler ESM: ${valData.esbuildBundleError}`,
              });
            }
          }
        } catch {
          // keep baseline diagnostics
        }
        setDiagnostics(mergedIssues);
      }
      onStatusMessage(
        `${action.toUpperCase()}: ${data.ok ? 'completado sin errores' : `con incidencias (exit ${data.returncode})`}`
      );
    } catch (err: unknown) {
      await onAlert(
        'Ejecución Live Studio',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setRunningAction('');
    }
  };

  const handleRepairStudioErrors = async () => {
    const projectPath = snapshot?.activePath || activeProjectPath || '';
    if (!projectPath) {
      await onAlert('Autorreparación', 'No hay proyecto activo seleccionado en Live Studio.');
      return;
    }

    const orderedPreview = [
      ...previewErrors.filter((e) => e.kind === 'error'),
      ...previewErrors.filter((e) => e.kind !== 'error'),
    ];
    const previewSummary = orderedPreview
      .slice(0, 6)
      .map((e) => `[Preview ${e.kind}] ${e.message}${e.detail ? ` (${e.detail})` : ''}`);
    const diagSummary = diagnostics
      .slice(0, 8)
      .map((d) => `${d.file}:${d.line} [${d.severity || 'error'}] ${d.message}`);
    const combinedErrors = [...previewSummary, ...diagSummary];
    const errorDescription =
      combinedErrors.length > 0
        ? combinedErrors.join('\n')
        : 'Revisar y reparar errores de compilación, sintaxis o vista previa en el proyecto activo.';

    setRepairingStudio(true);
    setConsoleOpen(true);
    setConsoleTab('errors');
    try {
      const providerConfigs = getSavedProvidersForSync
        ? getSavedProvidersForSync()
        : undefined;

      // 1. Reportar incidente al supervisor
      const errRes = await apiFetch('/api/intelligence/client-error', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          component: 'LiveStudio',
          operation: 'live_studio_preview_repair',
          message: errorDescription.slice(0, 1500),
          url: activePreviewEntry || '/live-studio',
        }),
      });
      const errData = await readJsonResponse<{
        incident?: { id: string };
      }>(errRes, 'No se pudo registrar el incidente para autorreparación.');
      const incidentId = errData.incident?.id || '';

      // 2. Generar staging preview sin mutar archivos
      const prevRes = await apiFetch('/api/intelligence/repair/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          incidentId,
          projectPath,
          taskDescription: errorDescription,
          providerConfigs,
        }),
      });
      const prevData = await readJsonResponse<{
        incidentId?: string;
        diagnosis?: string;
        staged?: {
          patchHash: string;
          summary: string;
          files: Array<{ path: string; action: string }>;
        } | null;
      }>(prevRes, 'No se pudo generar el plan de reparación.');

      if (!prevData.staged || prevData.staged.files.length === 0) {
        await onAlert(
          'Diagnóstico de Autorreparación',
          prevData.diagnosis ||
            'No se generó un parche aplicable automáticamente. Revisa los modelos activos o la consola de errores.'
        );
        return;
      }

      const filesLabel = prevData.staged.files
        .map((f) => `${f.action === 'create' ? '[+]' : '[~]'} ${f.path}`)
        .join('\n');
      const confirmed = await onConfirm(
        'Confirmar autorreparación en Live Studio',
        `${prevData.staged.summary}\n\nArchivos afectados:\n${filesLabel}\n\n¿Aplicar reparación con respaldo y rollback automático ante regresiones?`,
        'warning'
      );
      if (!confirmed) return;

      // 3. Solicitar aprobación de servidor ligada al payload exacto
      const resolvedIncidentId = prevData.incidentId || incidentId;
      const approvalToken = await requestServerApproval('intelligence_repair', {
        incidentId: resolvedIncidentId,
        projectPath,
        approvedWrite: true,
        approvedExec: false,
      });

      // 4. Aplicar ciclo completo de reparación
      const repairRes = await apiFetch('/api/intelligence/repair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          incidentId: resolvedIncidentId,
          projectPath,
          taskDescription: errorDescription,
          approvedWrite: true,
          approvedExec: false,
          expectedPatchHash: prevData.staged.patchHash,
          approvalToken,
          providerConfigs,
        }),
      });
      const repairData = await readJsonResponse<{
        rolledBack?: boolean;
        appliedFiles?: string[];
        incident?: { diagnosis?: string; proposedSolution?: string };
      }>(repairRes, 'Error aplicando la autorreparación.');

      const applied = repairData.appliedFiles || [];
      if (repairData.rolledBack) {
        await onAlert(
          'Rollback Automático',
          'Se detectó una regresión tras aplicar el parche y el sistema restauró los archivos automáticamente.'
        );
      } else if (applied.length > 0) {
        const repairProjPath = snapshot?.activePath || activeProjectPath;
        for (const relPath of applied) {
          if (openTabs.some((t) => t.path === relPath)) {
            const p = new URLSearchParams({ path: relPath });
            if (repairProjPath) p.set('projectPath', repairProjPath);
            apiFetch(`/api/workspace/file?${p.toString()}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((d: { content?: string } | null) => {
                if (!d || typeof d.content !== 'string') return;
                if (repairProjPath && lastSyncedProjectPathRef.current !== repairProjPath) return;
                setOpenTabs((prev) =>
                  prev.map((t) =>
                    t.path === relPath
                      ? { ...t, content: d.content!, savedContent: d.content! }
                      : t
                  )
                );
              })
              .catch(() => {});
          }
        }
        setPreviewErrors([]);
        setDiagnostics([]);
        await Promise.all([refreshState(), onRefreshWorkspace(), onRefreshBackups()]);
        schedulePreviewReload();
        onStatusMessage(`Autorreparación aplicada (${applied.length} archivo(s))`);
      } else {
        await onAlert(
          'Autorreparación',
          repairData.incident?.diagnosis || 'La reparación finalizó sin cambios en disco.'
        );
      }
    } catch (err: unknown) {
      await onAlert(
        'Autorreparación Live Studio',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setRepairingStudio(false);
    }
  };

  const handleRunTerminal = async (cmdOverride?: string) => {
    const cmd = (cmdOverride ?? terminalCmd).trim();
    if (!cmd) return;
    setRunningTerminal(true);
    setConsoleOpen(true);
    setConsoleTab('terminal');
    try {
      const approvalToken = await requestServerApproval('agent_command', {
        command: cmd,
      });
      const res = await apiFetch('/api/agent/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd, approvalToken }),
      });
      const data = await readJsonResponse<{
        command: string;
        stdout: string;
        stderr: string;
        returncode: number;
      }>(res, 'Error ejecutando comando.');
      setTerminalOutput(
        (prev) =>
          `${prev ? `${prev}\n\n` : ''}$ ${data.command}\n${data.stdout || ''}${data.stderr ? `\n${data.stderr}` : ''}\n[exit ${data.returncode}]`
      );
    } catch (err: unknown) {
      setTerminalOutput(
        (prev) =>
          `${prev ? `${prev}\n\n` : ''}$ ${cmd}\nError: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setRunningTerminal(false);
    }
  };

  const handleGlobalSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = fileFilter.trim();
    if (!q) {
      setCodeMatches([]);
      return;
    }
    setSearchingCode(true);
    try {
      const searchParams = new URLSearchParams({ q });
      if (snapshot?.activePath || activeProjectPath) {
        searchParams.set('projectPath', snapshot?.activePath || activeProjectPath);
      }
      const res = await apiFetch(`/api/live-studio/search?${searchParams.toString()}`);
      const data = await readJsonResponse<{ matches?: WorkspaceSearchMatch[] }>(
        res,
        'Error buscando en código.'
      );
      setCodeMatches(data.matches || []);
    } catch (err: unknown) {
      await onAlert('Búsqueda', err instanceof Error ? err.message : String(err));
    } finally {
      setSearchingCode(false);
    }
  };

  const activeFileBackups = useMemo<BackupEntry[]>(() => {
    if (!snapshot || !activeTab) return [];
    return snapshot.backups.filter((b) => b.relative_path === activeTab.path);
  }, [snapshot, activeTab]);

  const loadBackupDiff = async (backupId: string) => {
    if (!activeTab || !backupId) return;
    setDiffBackupId(backupId);
    setDiffLoading(true);
    try {
      const diffParams = new URLSearchParams({ path: activeTab.path, backupId });
      if (snapshot?.activePath || activeProjectPath) {
        diffParams.set('projectPath', snapshot?.activePath || activeProjectPath);
      }
      const res = await apiFetch(`/api/live-studio/diff?${diffParams.toString()}`);
      const data = await readJsonResponse<{ patch: string }>(
        res,
        'No se pudo comparar el backup.'
      );
      setDiffPatch(data.patch);
    } catch (err: unknown) {
      await onAlert('Comparar Backup', err instanceof Error ? err.message : String(err));
    } finally {
      setDiffLoading(false);
    }
  };

  const handleRestoreBackupFromDiff = async () => {
    if (!diffBackupId || !activeTab) return;
    const ok = await onConfirm(
      'Restaurar versión anterior',
      `¿Restaurar "${activeTab.path}" a la versión ${diffBackupId.split('/')[0]}? Se guardará un respaldo de seguridad del estado actual.`,
      'warning'
    );
    if (!ok) return;
    try {
      const approvalToken = await requestServerApproval('backup_restore', {
        backupId: diffBackupId,
      });
      const res = await apiFetch('/api/backups/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupId: diffBackupId, approvalToken }),
      });
      await readJsonResponse(res, 'Error restaurando backup.');
      const reloadParams = new URLSearchParams({ path: activeTab.path });
      if (snapshot?.activePath || activeProjectPath) {
        reloadParams.set('projectPath', snapshot?.activePath || activeProjectPath);
      }
      const reloadedRes = await apiFetch(`/api/workspace/file?${reloadParams.toString()}`);
      const reloaded = await readJsonResponse<{ content: string }>(reloadedRes);
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.path === activeTab.path
            ? { ...t, content: reloaded.content, savedContent: reloaded.content }
            : t
        )
      );
      setDiffModalOpen(false);
      await Promise.all([refreshState(), onRefreshWorkspace(), onRefreshBackups()]);
      schedulePreviewReload();
      onStatusMessage(`Versión restaurada: ${activeTab.path}`);
    } catch (err: unknown) {
      await onAlert('Restaurar', err instanceof Error ? err.message : String(err));
    }
  };

  const attributionByPath = useMemo(() => {
    const map = new Map<string, FileChangeAttribution>();
    for (const att of snapshot?.attributions || []) {
      map.set(att.path, att);
    }
    return map;
  }, [snapshot?.attributions]);

  const diagnosticCountByPath = useMemo(() => {
    const map = new Map<string, { errors: number; warnings: number }>();
    for (const d of diagnostics) {
      const key = String(d.file || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!key) continue;
      const cur = map.get(key) || { errors: 0, warnings: 0 };
      if (d.severity === 'warning') cur.warnings += 1;
      else cur.errors += 1;
      map.set(key, cur);
    }
    return map;
  }, [diagnostics]);

  const filteredFiles = useMemo(() => {
    const list = snapshot?.files || [];
    if (searchMode !== 'files' || !fileFilter.trim()) return list;
    const needle = fileFilter.trim().toLowerCase();
    return list.filter((f) => f.path.toLowerCase().includes(needle));
  }, [snapshot?.files, searchMode, fileFilter]);

  const fileTree = useMemo(() => buildFileTree(filteredFiles), [filteredFiles]);

  const findMatchCount = useMemo(() => {
    if (!findQuery || !activeTab) return 0;
    const lower = activeTab.content.toLowerCase();
    const needle = findQuery.toLowerCase();
    let count = 0;
    let idx = 0;
    while ((idx = lower.indexOf(needle, idx)) !== -1) {
      count += 1;
      idx += needle.length;
    }
    return count;
  }, [activeTab, findQuery]);

  const activeLanguage = activeTab ? detectLanguageLabel(activeTab.path) : 'Texto';
  const activeContent = activeTab?.content ?? '';
  const activeLines = useMemo(
    () => (activeTab ? activeContent.split('\n') : []),
    [activeTab, activeContent]
  );
  const highlightedLineNodes = useMemo(
    () =>
      activeLines.map((line, idx) => (
        <div key={idx}>{highlightLineTokens(line, activeLanguage)}</div>
      )),
    [activeLines, activeLanguage]
  );

  const totalErrorCount =
    diagnostics.filter((d) => d.severity !== 'warning').length +
    previewErrors.filter((e) => e.kind === 'error').length;

  const syncEditorScroll = () => {
    const ta = codeTextareaRef.current;
    if (!ta) return;
    if (codeHighlightRef.current) {
      codeHighlightRef.current.scrollTop = ta.scrollTop;
      codeHighlightRef.current.scrollLeft = ta.scrollLeft;
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = ta.scrollTop;
    }
  };

  const updateCursorFromEvent = (ta: HTMLTextAreaElement) => {
    const pos = ta.selectionStart || 0;
    const before = ta.value.slice(0, pos);
    const lines = before.split('\n');
    setCursorInfo({
      line: lines.length,
      col: (lines[lines.length - 1]?.length || 0) + 1,
    });
  };

  const renderTreeNodes = (nodes: TreeNode[], depth = 0): React.ReactNode =>
    nodes.map((node) => {
      if (node.isDir) {
        const expanded =
          expandedDirs[node.path] !== undefined
            ? expandedDirs[node.path]
            : depth < 2 || Boolean(fileFilter.trim());
        return (
          <div key={node.path}>
            <div
              className="group flex items-center justify-between rounded-md border border-transparent px-1.5 py-1 text-[12px] text-slate-300 transition-colors hover:border-sky-400/20 hover:bg-slate-800/55 hover:text-slate-100"
              style={{ paddingLeft: `${depth * 12 + 6}px` }}
            >
              <button
                type="button"
                onClick={() =>
                  setExpandedDirs((prev) => ({
                    ...prev,
                    [node.path]: !expanded,
                  }))
                }
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {expanded ? (
                  <ChevronDown size={12} className="shrink-0 text-slate-500 transition-colors group-hover:text-sky-300" />
                ) : (
                  <ChevronRight size={12} className="shrink-0 text-slate-500 transition-colors group-hover:text-sky-300" />
                )}
                <FolderTypeIcon name={node.name} path={node.path} expanded={expanded} size={14} />
                <span className="truncate font-medium">{node.name}</span>
              </button>
              <div className="hidden items-center gap-0.5 group-hover:flex">
                <button
                  type="button"
                  title="Renombrar carpeta"
                  onClick={() => handleRenamePath(node.path)}
                  className="rounded p-0.5 text-slate-400 hover:text-sky-300"
                >
                  <Edit3 size={11} />
                </button>
                <button
                  type="button"
                  title="Eliminar carpeta"
                  onClick={() => handleDeletePath(node.path)}
                  className="rounded p-0.5 text-slate-400 hover:text-rose-400"
                >
                  <Trash2 size={11} />
                </button>
              </div>
            </div>
            {expanded && renderTreeNodes(node.children, depth + 1)}
          </div>
        );
      }

      const active = activeTabPath === node.path;
      const att = attributionByPath.get(node.path);
      const tabDirty = openTabs.some(
        (t) => t.path === node.path && t.content !== t.savedContent
      );
      const normPath = node.path.replace(/\\/g, '/').replace(/^\/+/, '');
      const diagCounts = diagnosticCountByPath.get(normPath);

      return (
        <div
          key={node.path}
          className={`group flex items-center justify-between rounded-md px-1.5 py-1 text-[12px] transition-all ${
            active
              ? 'border border-sky-400/35 bg-sky-500/12 text-slate-100 shadow-[inset_2px_0_0_rgba(56,189,248,0.85),0_0_12px_rgba(56,189,248,0.08)]'
              : 'border border-transparent text-slate-300 hover:border-sky-400/18 hover:bg-slate-800/50 hover:text-slate-100'
          }`}
          style={{ paddingLeft: `${depth * 12 + 14}px` }}
        >
          <button
            type="button"
            onClick={() => openFileInEditor(node.path)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <FileTypeIcon path={node.path} size={14} />
            <span className="truncate font-mono text-[11.5px]">{node.name}</span>
          </button>

          <div className="flex shrink-0 items-center gap-1">
            <ExplorerStatusBadge
              status={att?.status}
              dirty={tabDirty}
              errorCount={diagCounts?.errors || 0}
              warningCount={diagCounts?.warnings || 0}
              agentTitle={att ? `${att.agentName}: ${att.summary || att.status}` : undefined}
            />
            <div className="hidden items-center gap-0.5 group-hover:flex">
              <button
                type="button"
                title="Renombrar archivo"
                onClick={() => handleRenamePath(node.path)}
                className="rounded p-0.5 text-slate-400 hover:text-sky-300"
              >
                <Edit3 size={11} />
              </button>
              <button
                type="button"
                title="Eliminar archivo"
                onClick={() => handleDeletePath(node.path)}
                className="rounded p-0.5 text-slate-400 hover:text-rose-400"
              >
                <Trash2 size={11} />
              </button>
            </div>
          </div>
        </div>
      );
    });

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      {/* Top Studio Header Bar (AI Studio inspired) */}
      <div className="surface-panel flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2">
        <div className="flex flex-wrap items-center gap-2">
          {/* Segmented Mode Switcher: Preview | Split | Code */}
          <div className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-0.5 text-[11.5px]">
            <button
              type="button"
              onClick={() => setViewMode('preview')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-semibold transition-colors ${
                viewMode === 'preview'
                  ? 'bg-indigo-500/25 text-sky-200 border border-sky-400/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Eye size={13} />
              Preview
            </button>
            <button
              type="button"
              onClick={() => setViewMode('split')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-semibold transition-colors ${
                viewMode === 'split'
                  ? 'bg-indigo-500/25 text-sky-200 border border-sky-400/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Columns2 size={13} />
              Split
            </button>
            <button
              type="button"
              onClick={() => setViewMode('code')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-semibold transition-colors ${
                viewMode === 'code'
                  ? 'bg-indigo-500/25 text-sky-200 border border-sky-400/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Code2 size={13} />
              Code
            </button>
          </div>

          {/* Project Selector */}
          <select
            value={snapshot?.activePath || ''}
            onChange={(e) => handleSwitchProject(e.target.value)}
            aria-label="Proyecto activo en Live Studio"
            className="field-input max-w-[240px] py-1 text-[12px]"
          >
            {(snapshot?.projects || []).map((p) => {
              const dupCount = (snapshot?.projects || []).filter(
                (other) => other.name === p.name
              ).length;
              const folder = p.path.split('/').pop() || p.name;
              const label = dupCount > 1 && folder !== p.name ? `${p.name} (${folder.slice(-6)})` : p.name;
              return (
                <option key={p.path} value={p.path} title={p.path}>
                  {label}
                </option>
              );
            })}
          </select>

          <button
            type="button"
            onClick={handleCreateWebTemplate}
            className="btn-base py-1 text-[11.5px] text-sky-300"
            title="Crear plantilla web HTML/CSS/JS lista para vista previa"
          >
            <Globe size={13} />
            Nuevo Web App
          </button>

          <button
            type="button"
            onClick={() => setExplorerOpen((v) => !v)}
            className="btn-base btn-ghost px-2 py-1 text-[11.5px]"
            title="Mostrar/ocultar explorador de archivos"
          >
            {explorerOpen ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />}
          </button>
        </div>

        {/* Center/Right: Viewport + Actions + Status */}
        <div className="flex flex-wrap items-center gap-2">
          {viewMode !== 'code' && (
            <div className="flex items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-0.5">
              <button
                type="button"
                onClick={() => setViewport('desktop')}
                title="Escritorio (100%)"
                className={`rounded p-1 ${
                  viewport === 'desktop'
                    ? 'bg-indigo-500/25 text-sky-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Monitor size={13} />
              </button>
              <button
                type="button"
                onClick={() => setViewport('tablet')}
                title="Tablet (768px)"
                className={`rounded p-1 ${
                  viewport === 'tablet'
                    ? 'bg-indigo-500/25 text-sky-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Tablet size={13} />
              </button>
              <button
                type="button"
                onClick={() => setViewport('mobile')}
                title="Móvil (390px)"
                className={`rounded p-1 ${
                  viewport === 'mobile'
                    ? 'bg-indigo-500/25 text-sky-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Smartphone size={13} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setPreviewErrors([]);
                  setPreviewVersion((v) => v + 1);
                }}
                title="Recargar vista previa"
                className="rounded p-1 text-slate-400 hover:text-sky-300"
              >
                <RefreshCw size={13} />
              </button>
              <button
                type="button"
                onClick={() => setPreviewFullscreen((v) => !v)}
                title="Ampliar vista previa"
                className="rounded p-1 text-slate-400 hover:text-sky-300"
              >
                {previewFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
            </div>
          )}

          <button
            type="button"
            disabled={Boolean(runningAction)}
            onClick={() => handleControlledAction('diagnostics')}
            className="btn-base py-1 text-[11.5px]"
          >
            <AlertTriangle size={12} className="text-amber-300" />
            {runningAction === 'diagnostics' ? 'Analizando...' : 'Diagnóstico'}
          </button>

          <button
            type="button"
            disabled={Boolean(runningAction)}
            onClick={() => handleControlledAction('build')}
            className="btn-base py-1 text-[11.5px]"
          >
            <Hammer size={12} className="text-sky-300" />
            {runningAction === 'build' ? 'Compilando...' : 'Build'}
          </button>

          <button
            type="button"
            disabled={Boolean(runningAction)}
            onClick={() => handleControlledAction('tests')}
            className="btn-base py-1 text-[11.5px]"
          >
            <TestTube2 size={12} className="text-emerald-300" />
            {runningAction === 'tests' ? 'Probando...' : 'Tests'}
          </button>

          <button
            type="button"
            onClick={onNavigateToGlobalChat}
            className="btn-base btn-primary py-1 text-[11.5px]"
            title="Abrir orquestación multiagente"
          >
            <Network size={12} />
            Chat Global
          </button>

          <button
            type="button"
            onClick={() => {
              if (totalErrorCount > 0) {
                setConsoleOpen(true);
                setConsoleTab('errors');
              }
            }}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium ${
              totalErrorCount > 0
                ? 'cursor-pointer border-rose-500/40 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
            }`}
            title={totalErrorCount > 0 ? 'Abrir panel de errores' : 'Vista previa activa'}
          >
            {totalErrorCount > 0 ? (
              <>
                <AlertTriangle size={11} />
                {totalErrorCount} error(es)
              </>
            ) : (
              <>
                <CheckCircle2 size={11} />
                En vivo
              </>
            )}
          </button>
        </div>
      </div>

      <input
        ref={recoverZipInputRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleRecoverProjectFromZip(f);
        }}
      />

      {(recoveryInfo.needed ||
        recoveryInfo.outcome === 'pending_source_import' ||
        recoveryInfo.outcome === 'metadata_only' ||
        recoveryInfo.outcome === 'partial') && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#A78BFA]/35 bg-[linear-gradient(90deg,rgba(88,28,135,0.28),rgba(14,116,144,0.18))] px-4 py-2.5 text-[12px] text-[#E9D5FF]">
          <div className="min-w-0 flex-1">
            <span className="font-semibold text-[#F5F3FF]">
              {recoveryInfo.outcome === 'partial'
                ? 'Recuperación parcial:'
                : recoveryInfo.outcome === 'metadata_only' ||
                    recoveryInfo.outcome === 'pending_source_import'
                  ? 'Solo metadatos recuperados — código fuente pendiente:'
                  : 'Este proyecto aún no tiene archivos locales en este backend.'}
            </span>{' '}
            <span className="text-[#CBD5E1]">
              {recoveryInfo.message ||
                'Se buscarán snapshots, backups before-delete y respaldos ZIP antes de crear archivos por defecto. También puedes importar el ZIP original directamente aquí.'}
            </span>
          </div>
          {(recoveryInfo.requestedProjectId || activeProjectId) && (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={recoveringWorkspace}
                onClick={() => void handleRecoverRequestedProject()}
                className="btn-base px-3 py-1.5 text-[11.5px] disabled:opacity-50"
              >
                <RefreshCw size={12} className={recoveringWorkspace ? 'animate-spin' : ''} />
                {recoveringWorkspace ? 'Buscando...' : 'Buscar respaldos locales'}
              </button>
              <button
                type="button"
                disabled={recoveringWorkspace}
                onClick={() => recoverZipInputRef.current?.click()}
                className="btn-base btn-primary px-3 py-1.5 text-[11.5px] disabled:opacity-50"
              >
                <Upload size={12} />
                Importar ZIP original
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main Studio Body (Explorer + Editor/Preview + Collapsible Console) */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          ref={splitContainerRef}
          className="flex min-h-0 flex-1 overflow-hidden"
        >
          {/* Left File Explorer */}
          {explorerOpen && !previewFullscreen && viewMode !== 'preview' && (
            <aside
              className="surface-panel flex shrink-0 flex-col border-r"
              style={{ width: `${explorerWidth}px` }}
            >
              <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-2.5 py-2">
                <span className="text-[11.5px] font-semibold uppercase tracking-wider text-slate-400">
                  Explorador
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={handleCreateFile}
                    title="Nuevo archivo"
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-sky-300"
                  >
                    <FilePlus2 size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={handleCreateFolder}
                    title="Nueva carpeta"
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-sky-300"
                  >
                    <FolderPlus size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => refreshState()}
                    title="Refrescar archivos"
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                  >
                    <RefreshCw size={12} />
                  </button>
                </div>
              </div>

              {/* Search bar (Files vs Global Code Search) */}
              <div className="space-y-1.5 border-b border-[var(--border-hairline)] p-2">
                <div className="flex gap-1 text-[10.5px]">
                  <button
                    type="button"
                    onClick={() => setSearchMode('files')}
                    className={`flex-1 rounded py-0.5 font-semibold ${
                      searchMode === 'files'
                        ? 'bg-indigo-500/20 text-sky-200'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Archivos
                  </button>
                  <button
                    type="button"
                    onClick={() => setSearchMode('code')}
                    className={`flex-1 rounded py-0.5 font-semibold ${
                      searchMode === 'code'
                        ? 'bg-indigo-500/20 text-sky-200'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    En código
                  </button>
                </div>
                <form onSubmit={handleGlobalSearch} className="relative">
                  <Search
                    size={13}
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[#64759B]"
                  />
                  <input
                    type="text"
                    value={fileFilter}
                    onChange={(e) => setFileFilter(e.target.value)}
                    placeholder={
                      searchMode === 'files'
                        ? 'Filtrar archivos...'
                        : 'Buscar texto y Enter...'
                    }
                    className="field-input w-full py-1.5 pr-2 pl-8 text-[11.5px]"
                  />
                </form>
              </div>

              {/* File Tree or Global Code Search Results */}
              <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {loading ? (
                  <div className="p-3 text-[12px] text-slate-500">
                    Cargando proyecto...
                  </div>
                ) : searchMode === 'code' ? (
                  <div className="space-y-1">
                    {searchingCode ? (
                      <div className="p-2 text-[11.5px] text-slate-400">
                        Buscando en archivos...
                      </div>
                    ) : codeMatches.length === 0 ? (
                      <div className="p-2 text-[11.5px] text-slate-500">
                        Escribe un término y presiona Enter para buscar en todo el proyecto.
                      </div>
                    ) : (
                      codeMatches.map((m, idx) => (
                        <button
                          key={`${m.path}-${m.line}-${idx}`}
                          type="button"
                          onClick={() => openFileInEditor(m.path)}
                          className="w-full rounded-md border border-transparent px-2 py-1.5 text-left transition-colors hover:border-sky-500/30 hover:bg-slate-800/55"
                        >
                          <div className="flex items-center justify-between gap-1.5 font-mono text-[10.5px] text-sky-300">
                            <span className="flex min-w-0 items-center gap-1.5 truncate">
                              <FileTypeIcon path={m.path} size={13} />
                              <span className="truncate">{m.path}</span>
                            </span>
                            <span className="shrink-0 text-slate-500">:{m.line}</span>
                          </div>
                          <div className="truncate pl-5 font-mono text-[11px] text-slate-400">
                            {m.preview}
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                ) : fileTree.length === 0 ? (
                  <div className="p-3 text-[12px] text-slate-500">
                    Sin archivos que coincidan.
                  </div>
                ) : (
                  renderTreeNodes(fileTree)
                )}
              </div>

              {/* Explorer Footer attribution legend */}
              <div className="flex items-center justify-between border-t border-[var(--border-hairline)] px-2.5 py-1.5 text-[10.5px] text-slate-500">
                <span>{snapshot?.files.length || 0} archivos</span>
                <span>N=Nuevo · M=Editado</span>
              </div>
            </aside>
          )}

          {/* Explorer resize handle */}
          {explorerOpen && !previewFullscreen && viewMode !== 'preview' && (
            <div
              role="separator"
              aria-orientation="vertical"
              onMouseDown={(e) => {
                const startX = e.clientX;
                const startW = explorerWidth;
                const onMove = (ev: MouseEvent) => {
                  setExplorerWidth(
                    Math.max(180, Math.min(440, startW + (ev.clientX - startX)))
                  );
                };
                const onUp = () => {
                  window.removeEventListener('mousemove', onMove);
                  window.removeEventListener('mouseup', onUp);
                };
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', onUp);
              }}
              className="w-1 cursor-col-resize bg-transparent transition-colors hover:bg-sky-500/40"
            />
          )}

          {/* Center Code Editor Pane */}
          {!previewFullscreen && viewMode !== 'preview' && (
            <section
              className="flex min-w-0 flex-1 flex-col bg-[#080b13]"
              style={
                viewMode === 'split'
                  ? { flexBasis: `${Math.round(splitRatio * 100)}%`, flexGrow: splitRatio }
                  : undefined
              }
            >
              {/* Tabs Strip + Save/Diff/Find Actions */}
              <div className="surface-panel flex items-center justify-between gap-2 border-b px-2 py-1">
                <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                  {openTabs.map((tab) => {
                    const active = tab.path === activeTabPath;
                    const dirty = tab.content !== tab.savedContent;
                    const tabDiag = diagnosticCountByPath.get(
                      tab.path.replace(/\\/g, '/').replace(/^\/+/, '')
                    );
                    return (
                      <div
                        key={tab.path}
                        className={`flex max-w-[230px] shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px] transition-colors ${
                          active
                            ? 'border-sky-400/40 bg-sky-500/14 text-slate-100 shadow-[inset_0_-2px_0_rgba(56,189,248,0.85)]'
                            : 'border-transparent bg-slate-900/50 text-slate-400 hover:border-sky-400/20 hover:text-slate-200'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => setActiveTabPath(tab.path)}
                          className="flex min-w-0 items-center gap-1.5 truncate font-mono"
                        >
                          <FileTypeIcon path={tab.path} size={13} />
                          <span className="truncate">{tab.path.split('/').pop()}</span>
                          <ExplorerStatusBadge
                            dirty={dirty}
                            errorCount={tabDiag?.errors || 0}
                            warningCount={tabDiag?.warnings || 0}
                          />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const remaining = openTabs.filter(
                              (t) => t.path !== tab.path
                            );
                            setOpenTabs(remaining);
                            if (activeTabPath === tab.path) {
                              setActiveTabPath(remaining[0]?.path || '');
                            }
                          }}
                          className="rounded p-0.5 text-slate-500 hover:text-rose-300"
                          aria-label={`Cerrar ${tab.path}`}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    );
                  })}
                </div>

                {activeTab && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setFindOpen((v) => !v)}
                      className="btn-base px-2 py-1 text-[11px]"
                      title="Buscar en archivo (Ctrl+F)"
                    >
                      <Search size={12} />
                    </button>
                    <button
                      type="button"
                      disabled={activeFileBackups.length === 0}
                      onClick={() => {
                        setDiffModalOpen(true);
                        if (activeFileBackups[0]) {
                          loadBackupDiff(activeFileBackups[0].id);
                        }
                      }}
                      className="btn-base px-2 py-1 text-[11px]"
                      title={
                        activeFileBackups.length > 0
                          ? `Comparar con backups (${activeFileBackups.length})`
                          : 'Sin backups previos para este archivo'
                      }
                    >
                      <GitCompare size={12} />
                      Diff ({activeFileBackups.length})
                    </button>
                    <button
                      type="button"
                      disabled={!isDirty || savingPath === activeTab.path}
                      onClick={handleSaveActiveFile}
                      className="btn-base btn-primary px-2.5 py-1 text-[11.5px]"
                      title="Guardar cambios con backup automático (Ctrl+S)"
                    >
                      <Save size={12} />
                      {savingPath === activeTab.path ? 'Guardando...' : 'Guardar'}
                    </button>
                  </div>
                )}
              </div>

              {/* In-file Find Bar */}
              {findOpen && activeTab && (
                <div className="flex items-center gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[12px]">
                  <Search size={13} className="text-sky-400" />
                  <input
                    type="text"
                    autoFocus
                    value={findQuery}
                    onChange={(e) => setFindQuery(e.target.value)}
                    placeholder="Buscar dentro de este archivo..."
                    className="field-input flex-1 py-0.5 text-[12px]"
                  />
                  <span className="tabular-nums text-[11px] text-slate-400">
                    {findQuery ? `${findMatchCount} coincidencia(s)` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setFindOpen(false);
                      setFindQuery('');
                    }}
                    className="text-slate-400 hover:text-slate-200"
                  >
                    <X size={13} />
                  </button>
                </div>
              )}

              {/* Editor Canvas with Line Numbers + Syntax Highlight Overlay */}
              {activeTab ? (
                <div className="relative flex min-h-0 flex-1 overflow-hidden">
                  {/* Line Numbers Gutter */}
                  <div
                    ref={gutterRef}
                    aria-hidden="true"
                    className="w-12 shrink-0 select-none overflow-hidden border-r border-[var(--border-hairline)] bg-[#060911] py-3 pr-2 text-right font-mono text-[12px] leading-[1.6] text-slate-600 tabular-nums"
                  >
                    {activeLines.map((_, idx) => (
                      <div key={idx}>{idx + 1}</div>
                    ))}
                  </div>

                  {/* Highlighted layer + Transparent Editable Textarea */}
                  <div className="relative min-w-0 flex-1 overflow-hidden">
                    <pre
                      ref={codeHighlightRef}
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 m-0 overflow-hidden whitespace-pre p-3 font-mono text-[12.5px] leading-[1.6] text-slate-200"
                    >
                      {highlightedLineNodes}
                    </pre>
                    <textarea
                      ref={codeTextareaRef}
                      value={activeTab.content}
                      disabled={activeTab.loading}
                      spellCheck={false}
                      wrap="off"
                      onScroll={syncEditorScroll}
                      onClick={(e) => updateCursorFromEvent(e.currentTarget)}
                      onKeyUp={(e) => updateCursorFromEvent(e.currentTarget)}
                      onChange={(e) => {
                        const val = e.target.value;
                        setOpenTabs((prev) =>
                          prev.map((t) =>
                            t.path === activeTab.path ? { ...t, content: val } : t
                          )
                        );
                        updateCursorFromEvent(e.currentTarget);
                      }}
                      className="relative z-10 h-full w-full resize-none overflow-auto whitespace-pre border-0 bg-transparent p-3 font-mono text-[12.5px] leading-[1.6] text-transparent caret-sky-400 outline-none selection:bg-sky-500/30"
                    />
                  </div>
                </div>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center p-6 text-center text-slate-400">
                  <FileCode2 size={32} className="mb-2 text-slate-600" />
                  <p className="text-[13px] font-medium text-slate-300">
                    Selecciona un archivo en el explorador para editarlo
                  </p>
                  <p className="mt-1 text-[12px] text-slate-500">
                    Los cambios realizados por agentes o manualmente crean respaldos automáticos.
                  </p>
                </div>
              )}

              {/* Editor Status Bar */}
              {activeTab && (
                <div className="surface-panel flex items-center justify-between border-t px-3 py-1 font-mono text-[11px] text-slate-400">
                  <span className="truncate">{activeTab.path}</span>
                  <div className="flex shrink-0 items-center gap-3 tabular-nums">
                    <span>
                      Ln {cursorInfo.line}, Col {cursorInfo.col}
                    </span>
                    <span>{activeLanguage}</span>
                    {isDirty ? (
                      <span className="text-amber-300">Sin guardar</span>
                    ) : (
                      <span className="text-emerald-400">Sincronizado</span>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Split resize handle */}
          {!previewFullscreen && viewMode === 'split' && (
            <div
              role="separator"
              aria-orientation="vertical"
              onMouseDown={(e) => {
                const container = splitContainerRef.current;
                if (!container) return;
                const rect = container.getBoundingClientRect();
                const usable = rect.width - (explorerOpen ? explorerWidth : 0);
                const leftOffset = rect.left + (explorerOpen ? explorerWidth : 0);
                const onMove = (ev: MouseEvent) => {
                  if (usable <= 0) return;
                  const ratio = (ev.clientX - leftOffset) / usable;
                  setSplitRatio(Math.max(0.25, Math.min(0.75, ratio)));
                };
                const onUp = () => {
                  window.removeEventListener('mousemove', onMove);
                  window.removeEventListener('mouseup', onUp);
                };
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', onUp);
              }}
              className="w-1.5 cursor-col-resize bg-[var(--border-hairline)] transition-colors hover:bg-sky-400/50"
            />
          )}

          {/* Right Live Preview Pane */}
          {(viewMode === 'preview' || viewMode === 'split' || previewFullscreen) && (
            <section
              className="flex min-w-0 flex-1 flex-col bg-[#06080f]"
              style={
                !previewFullscreen && viewMode === 'split'
                  ? {
                      flexBasis: `${Math.round((1 - splitRatio) * 100)}%`,
                      flexGrow: 1 - splitRatio,
                    }
                  : undefined
              }
            >
              <div className="surface-panel flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-[11.5px]">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                      previewErrors.some((e) => e.kind === 'error')
                        ? 'bg-rose-400'
                        : previewErrors.length > 0
                          ? 'bg-amber-400'
                          : 'bg-emerald-400'
                    }`}
                  />
                  <span className="shrink-0 font-semibold text-slate-200">Vista previa en vivo</span>
                  {architecture && (
                    <span
                      className="shrink-0 rounded border border-sky-500/35 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-sky-300"
                      title={`Stack: ${architecture.stack.join(', ') || 'desconocido'}`}
                    >
                      {architecture.kind === 'fullstack'
                        ? 'Full Stack'
                        : architecture.kind === 'backend'
                          ? 'Backend'
                          : architecture.kind === 'frontend'
                            ? 'Frontend'
                            : 'Proyecto'}
                    </span>
                  )}
                  {architecture && architecture.firebase.status !== 'not-used' && (
                    <span
                      className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                        architecture.firebase.status === 'configured'
                          ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                          : 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                      }`}
                      title={
                        architecture.firebase.warnings.length > 0
                          ? architecture.firebase.warnings.join(' | ')
                          : `Firebase (${architecture.firebase.projectId || 'configurado'})`
                      }
                    >
                      {architecture.firebase.status === 'configured'
                        ? 'Firebase OK'
                        : architecture.firebase.status === 'duplicate-init'
                          ? 'Firebase dup'
                          : 'Firebase cfg'}
                    </span>
                  )}
                  {snapshot?.htmlEntries && snapshot.htmlEntries.length > 1 ? (
                    <select
                      value={activePreviewEntry}
                      onChange={(e) => {
                        setSelectedPreviewEntry(e.target.value);
                        setPreviewErrors([]);
                        setPreviewVersion((v) => v + 1);
                      }}
                      aria-label="Punto de entrada HTML en vista previa"
                      className="field-input max-w-[200px] py-0.5 font-mono text-[11px]"
                    >
                      {snapshot.htmlEntries.map((entry) => (
                        <option key={entry} value={entry}>
                          /{entry}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="truncate font-mono text-[11px] text-slate-500">
                      /live-preview/{activePreviewEntry} · {snapshot?.projectType || 'empty'}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {architecture?.hasBackendEntry && (
                    <div className="flex items-center gap-1 rounded border border-slate-700/70 bg-slate-900/70 px-1.5 py-0.5 text-[10.5px]">
                      <Server
                        size={11}
                        className={
                          backendStatus?.state === 'running'
                            ? 'text-emerald-400'
                            : backendStatus?.state === 'error'
                              ? 'text-rose-400'
                              : backendStatus?.state === 'blocked'
                                ? 'text-amber-400'
                                : 'text-slate-400'
                        }
                      />
                      <span
                        className={
                          backendStatus?.state === 'running'
                            ? 'text-emerald-300'
                            : backendStatus?.state === 'error'
                              ? 'text-rose-300'
                              : backendStatus?.state === 'blocked'
                                ? 'text-amber-300'
                                : 'text-slate-300'
                        }
                        title={
                          backendStatus?.error ||
                          architecture.backendCandidate?.reason ||
                          architecture.backendCandidate?.entryFile ||
                          ''
                        }
                      >
                        {backendStatus?.state === 'running'
                          ? `Backend activo`
                          : backendStatus?.state === 'starting'
                            ? 'Iniciando...'
                            : backendStatus?.state === 'error'
                              ? 'Error backend'
                              : backendStatus?.state === 'blocked'
                                ? 'Bloqueado'
                                : 'Backend detenido'}
                      </span>
                      {backendStatus?.state === 'running' ? (
                        <>
                          <button
                            type="button"
                            disabled={backendBusy}
                            onClick={() => void handleBackendAction('restart')}
                            title="Reiniciar backend aislado"
                            className="rounded p-0.5 text-slate-300 hover:bg-slate-700/70 hover:text-sky-300 disabled:opacity-50"
                          >
                            <RotateCw size={11} />
                          </button>
                          <button
                            type="button"
                            disabled={backendBusy}
                            onClick={() => void handleBackendAction('stop')}
                            title="Detener backend aislado"
                            className="rounded p-0.5 text-slate-300 hover:bg-slate-700/70 hover:text-rose-300 disabled:opacity-50"
                          >
                            <Square size={10} />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={backendBusy}
                          onClick={() => void handleBackendAction('start')}
                          title="Iniciar backend aislado en loopback"
                          className="rounded p-0.5 text-slate-300 hover:bg-slate-700/70 hover:text-emerald-300 disabled:opacity-50"
                        >
                          <Play size={11} />
                        </button>
                      )}
                    </div>
                  )}
                  <span className="text-[11px] text-slate-400">
                    {viewport === 'desktop'
                      ? 'Desktop 100%'
                      : viewport === 'tablet'
                        ? 'Tablet 768px'
                        : 'Mobile 390px'}
                  </span>
                </div>
              </div>

              {previewErrors.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11.5px] text-amber-200">
                  <span className="min-w-0 flex-1 truncate font-mono">
                    [{previewErrors[0].kind.toUpperCase()}
                    {previewErrors[0].category ? ` · ${previewErrors[0].category}` : ''}]{' '}
                    {previewErrors[0].message}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={repairingStudio}
                      onClick={() => void handleRepairStudioErrors()}
                      className="btn-base border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-200 hover:bg-sky-500/25"
                    >
                      <Wrench size={11} />
                      {repairingStudio ? 'Reparando...' : 'Autorreparar'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setConsoleOpen(true);
                        setConsoleTab('errors');
                      }}
                      className="btn-base px-2 py-0.5 text-[11px] text-amber-100"
                    >
                      Ver consola ({previewErrors.length})
                    </button>
                  </div>
                </div>
              )}

              <div className="flex min-h-0 flex-1 items-stretch justify-center overflow-auto bg-[radial-gradient(circle_at_top,rgba(56,189,248,0.06),transparent_60%)] p-3">
                {snapshot?.hasIndexHtml ? (
                  <div
                    className={`flex min-h-0 flex-col overflow-hidden rounded-xl border border-slate-700/60 bg-[#090d16] shadow-2xl transition-all duration-200 ${
                      viewport === 'desktop' ? 'w-full' : ''
                    }`}
                    style={
                      viewport === 'tablet'
                        ? { width: '768px', maxWidth: '100%' }
                        : viewport === 'mobile'
                          ? { width: '390px', maxWidth: '100%' }
                          : undefined
                    }
                  >
                    {previewIframeSrc ? (
                      <iframe
                        key={`${snapshot.activePath}_${activePreviewEntry}_${previewVersion}`}
                        src={previewIframeSrc}
                        title="MINATO Live Preview"
                        sandbox="allow-scripts allow-forms allow-modals"
                        referrerPolicy="no-referrer"
                        className="h-full min-h-[280px] w-full flex-1 border-0 bg-[#090d16]"
                      />
                    ) : previewLoadError ? (
                      <div className="flex h-full min-h-[280px] w-full flex-1 flex-col items-center justify-center gap-3 bg-slate-950 p-4 text-center text-xs text-rose-300">
                        <p>{previewLoadError}</p>
                        <button
                          type="button"
                          onClick={() => {
                            setPreviewLoadError('');
                            setPreviewVersion((v) => v + 1);
                            refreshState();
                          }}
                          className="btn-base py-1 text-[11.5px]"
                        >
                          <RefreshCw size={12} />
                          Reintentar
                        </button>
                      </div>
                    ) : (
                      <div className="flex h-full min-h-[280px] w-full flex-1 items-center justify-center bg-slate-950 text-xs text-slate-400">
                        Preparando entorno aislado de vista previa...
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex max-w-lg flex-col items-center justify-center self-center rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-6 text-center shadow-xl">
                    <Globe size={34} className="mb-3 text-sky-400" />
                    <h3 className="text-[15px] font-semibold text-slate-100">
                      Proyecto {snapshot?.projectType === 'python' ? 'Python / Backend' : 'Node / CLI'}:{' '}
                      {snapshot?.projectName || 'Sin proyecto'}
                    </h3>
                    <p className="mt-1.5 text-[12.5px] leading-relaxed text-slate-400">
                      Este proyecto no contiene un punto de entrada <code className="text-sky-300">index.html</code> para renderizar en navegador. Puedes ejecutar sus pruebas o crear una aplicación web interactiva.
                    </p>
                    <div className="mt-4 flex flex-wrap justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleControlledAction('tests')}
                        className="btn-base py-1.5 text-[12px]"
                      >
                        <Play size={12} />
                        Ejecutar Pruebas
                      </button>
                      <button
                        type="button"
                        onClick={() => handleControlledAction('diagnostics')}
                        className="btn-base py-1.5 text-[12px]"
                      >
                        <AlertTriangle size={12} />
                        Diagnóstico estático
                      </button>
                      <button
                        type="button"
                        onClick={handleCreateWebTemplate}
                        className="btn-base btn-primary py-1.5 text-[12px]"
                      >
                        <Globe size={12} />
                        Crear Web App Demo
                      </button>
                      <button
                        type="button"
                        onClick={onNavigateToGlobalChat}
                        className="btn-base py-1.5 text-[12px] text-sky-300"
                      >
                        <Network size={12} />
                        Aplicar desde Chat Global
                      </button>
                    </div>
                    {snapshot &&
                      snapshot.projects.filter((p) => p.path !== snapshot.activePath)
                        .length > 0 && (
                        <div className="mt-4 w-full border-t border-[var(--border-hairline)] pt-3">
                          <div className="mb-1.5 text-[11px] font-semibold text-slate-400">
                            Otros proyectos detectados en el sandbox:
                          </div>
                          <div className="flex flex-wrap justify-center gap-1.5">
                            {snapshot.projects
                              .filter((p) => p.path !== snapshot.activePath)
                              .map((p) => (
                                <button
                                  key={p.path}
                                  type="button"
                                  onClick={() => handleSwitchProject(p.path)}
                                  className="rounded border border-sky-500/35 bg-sky-500/10 px-2.5 py-1 font-mono text-[11.5px] text-sky-200 hover:bg-sky-500/20"
                                >
                                  Abrir {p.name}
                                </button>
                              ))}
                          </div>
                        </div>
                      )}
                    {testsOutput && (
                      <pre className="mt-4 max-h-40 w-full overflow-auto rounded-lg border border-[var(--border-hairline)] bg-[#060911] p-3 text-left font-mono text-[11px] text-slate-300">
                        {testsOutput}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}
        </div>

        {/* Bottom Console Drawer Resize Handle */}
        {consoleOpen && !previewFullscreen && (
          <div
            role="separator"
            aria-orientation="horizontal"
            onMouseDown={(e) => {
              const startY = e.clientY;
              const startH = consoleHeight;
              const onMove = (ev: MouseEvent) => {
                setConsoleHeight(
                  Math.max(120, Math.min(460, startH - (ev.clientY - startY)))
                );
              };
              const onUp = () => {
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', onUp);
              };
              window.addEventListener('mousemove', onMove);
              window.addEventListener('mouseup', onUp);
            }}
            className="h-1.5 cursor-row-resize bg-[var(--border-hairline)] transition-colors hover:bg-sky-400/50"
          />
        )}

        {/* Collapsible Bottom Console Drawer */}
        {!previewFullscreen && (
          <div
            className="surface-panel flex shrink-0 flex-col border-t"
            style={{ height: consoleOpen ? `${consoleHeight}px` : '34px' }}
          >
            {/* Console Tabs Header */}
            <div className="flex h-[34px] shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-3 text-[11.5px]">
              <div className="flex items-center gap-1 overflow-x-auto">
                <button
                  type="button"
                  onClick={() => {
                    setConsoleTab('activity');
                    setConsoleOpen(true);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium ${
                    consoleTab === 'activity' && consoleOpen
                      ? 'bg-indigo-500/20 text-sky-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Activity size={12} />
                  Actividad de agentes ({snapshot?.activityLog.length || 0})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConsoleTab('errors');
                    setConsoleOpen(true);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium ${
                    consoleTab === 'errors' && consoleOpen
                      ? 'bg-indigo-500/20 text-sky-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <AlertTriangle size={12} />
                  Errores y advertencias ({diagnostics.length + previewErrors.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConsoleTab('build');
                    setConsoleOpen(true);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium ${
                    consoleTab === 'build' && consoleOpen
                      ? 'bg-indigo-500/20 text-sky-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Hammer size={12} />
                  Build
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConsoleTab('tests');
                    setConsoleOpen(true);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium ${
                    consoleTab === 'tests' && consoleOpen
                      ? 'bg-indigo-500/20 text-sky-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <TestTube2 size={12} />
                  Pruebas
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConsoleTab('terminal');
                    setConsoleOpen(true);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium ${
                    consoleTab === 'terminal' && consoleOpen
                      ? 'bg-indigo-500/20 text-sky-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Terminal size={12} />
                  Terminal controlada
                </button>
              </div>

              <button
                type="button"
                onClick={() => setConsoleOpen((v) => !v)}
                className="rounded p-1 text-slate-400 hover:text-slate-200"
                title={consoleOpen ? 'Contraer consola' : 'Expandir consola'}
              >
                {consoleOpen ? <PanelBottomClose size={14} /> : <PanelBottomOpen size={14} />}
              </button>
            </div>

            {/* Console Content */}
            {consoleOpen && (
              <div className="min-h-0 flex-1 overflow-y-auto bg-[#060911] p-2.5 font-mono text-[11.5px]">
                {consoleTab === 'activity' && (
                  <div className="space-y-1">
                    {!snapshot || snapshot.activityLog.length === 0 ? (
                      <div className="text-slate-500">
                        Sin eventos recientes. Cuando los agentes o tú editen archivos o ejecuten builds/pruebas, aparecerán aquí en tiempo real.
                      </div>
                    ) : (
                      snapshot.activityLog.map((ev) => (
                        <div
                          key={ev.id}
                          className="flex items-center justify-between gap-3 rounded px-2 py-1 hover:bg-slate-900/70"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                ev.status === 'error'
                                  ? 'bg-rose-400'
                                  : ev.status === 'warning'
                                    ? 'bg-amber-400'
                                    : ev.status === 'running'
                                      ? 'bg-sky-400'
                                      : 'bg-emerald-400'
                              }`}
                            />
                            <span className="shrink-0 font-semibold text-sky-300">
                              {ev.agentName || 'Sistema'}
                            </span>
                            <span className="truncate text-slate-300">{ev.message}</span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2 text-[10.5px] text-slate-500">
                            {ev.path && (
                              <button
                                type="button"
                                onClick={() => openFileInEditor(ev.path!)}
                                className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-sky-300 hover:bg-sky-500/20"
                              >
                                Abrir {ev.path}
                              </button>
                            )}
                            <span>{new Date(ev.timestamp).toLocaleTimeString()}</span>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}

                {consoleTab === 'errors' && (
                  <div className="space-y-1.5">
                    {(previewErrors.length > 0 || diagnostics.length > 0) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-sky-500/25 bg-sky-500/10 px-2.5 py-1.5">
                        <span className="text-[11px] text-sky-200">
                          {previewErrors.length} evento(s) de vista previa · {diagnostics.length} diagnóstico(s) estático(s)
                        </span>
                        <button
                          type="button"
                          disabled={repairingStudio}
                          onClick={() => void handleRepairStudioErrors()}
                          className="btn-base border-sky-500/40 bg-sky-500/20 px-2.5 py-0.5 text-[11px] text-sky-100 hover:bg-sky-500/30"
                        >
                          <Wrench size={11} />
                          {repairingStudio ? 'Autorreparando...' : 'Autorreparar proyecto'}
                        </button>
                      </div>
                    )}
                    {previewErrors.map((err) => (
                      <div
                        key={err.id}
                        className={`rounded border px-2.5 py-1.5 ${
                          err.kind === 'error'
                            ? 'border-rose-500/35 bg-rose-500/10 text-rose-200'
                            : 'border-amber-500/35 bg-amber-500/10 text-amber-200'
                        }`}
                      >
                        <span className="font-semibold">
                          [Preview {err.kind}
                          {err.category ? ` · ${err.category}` : ''}]
                        </span>{' '}
                        {err.message} {err.detail ? `(${err.detail})` : ''}
                      </div>
                    ))}
                    {diagnostics.map((d, idx) => (
                      <button
                        key={`${d.file}-${d.line}-${idx}`}
                        type="button"
                        onClick={() => openFileInEditor(d.file)}
                        className="flex w-full items-center justify-between rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-left text-amber-200 hover:bg-amber-500/15"
                      >
                        <span>
                          <span className="font-semibold text-sky-300">
                            {d.file}:{d.line}
                          </span>{' '}
                          — {d.message}
                        </span>
                        <span className="text-[10px] uppercase">{d.severity || 'error'}</span>
                      </button>
                    ))}
                    {previewErrors.length === 0 && diagnostics.length === 0 && (
                      <div className="text-emerald-400">
                        Sin errores de runtime ni diagnósticos pendientes. Pulsa "Diagnóstico" para analizar TypeScript, JS, HTML, CSS y Python.
                      </div>
                    )}
                  </div>
                )}

                {consoleTab === 'build' && (
                  <div>
                    {buildOutput ? (
                      <pre
                        className={`whitespace-pre-wrap ${
                          buildOk ? 'text-emerald-300' : 'text-rose-200'
                        }`}
                      >
                        {buildOutput}
                      </pre>
                    ) : (
                      <div className="text-slate-500">
                        Pulsa "Build" en la barra superior para compilar y verificar el proyecto activo.
                      </div>
                    )}
                  </div>
                )}

                {consoleTab === 'tests' && (
                  <div>
                    {testsOutput ? (
                      <pre
                        className={`whitespace-pre-wrap ${
                          testsOk ? 'text-emerald-300' : 'text-rose-200'
                        }`}
                      >
                        {testsOutput}
                      </pre>
                    ) : (
                      <div className="text-slate-500">
                        Pulsa "Tests" para ejecutar las pruebas reales del proyecto.
                      </div>
                    )}
                  </div>
                )}

                {consoleTab === 'terminal' && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {['git status', 'git diff', 'ls -la', 'python3 -m unittest'].map(
                        (preset) => (
                          <button
                            key={preset}
                            type="button"
                            disabled={runningTerminal}
                            onClick={() => {
                              setTerminalCmd(preset);
                              handleRunTerminal(preset);
                            }}
                            className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300 hover:border-sky-500/40 hover:text-sky-200"
                          >
                            {preset}
                          </button>
                        )
                      )}
                    </div>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        handleRunTerminal();
                      }}
                      className="flex gap-2"
                    >
                      <input
                        type="text"
                        value={terminalCmd}
                        onChange={(e) => setTerminalCmd(e.target.value)}
                        placeholder="Comando permitido (git status, ls, pytest, python3 -m unittest, node --check...)"
                        className="field-input flex-1 py-1 font-mono text-[11.5px]"
                      />
                      <button
                        type="submit"
                        disabled={runningTerminal}
                        className="btn-base btn-primary py-1 text-[11.5px]"
                      >
                        <Play size={11} />
                        Ejecutar
                      </button>
                    </form>
                    {terminalOutput && (
                      <pre className="whitespace-pre-wrap rounded border border-[var(--border-hairline)] bg-slate-950 p-2 text-slate-200">
                        {terminalOutput}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Backup Diff & Restore Modal */}
      {activeTab && (
        <DiffBackupModal
          open={diffModalOpen}
          filePath={activeTab.path}
          backups={activeFileBackups}
          selectedBackupId={diffBackupId}
          diffLoading={diffLoading}
          diffPatch={diffPatch}
          onSelectBackup={loadBackupDiff}
          onRestoreBackup={handleRestoreBackupFromDiff}
          onClose={() => setDiffModalOpen(false)}
        />
      )}
    </div>
  );
}
