import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Archive,
  Brain,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Cloud,
  Code2,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  FileCode2,
  Folder,
  FolderGit2,
  FolderPlus,
  GitBranch,
  GitCompare,
  Globe,
  HardDrive,
  History,
  MessageSquare,
  Network,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  SendToBack,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  BackupEntry,
  Conversation,
  OperationLog,
  ProjectActivitySummary,
  ProjectRecord,
  ProjectRecoveryReport,
  ProjectResearchItem,
  ProjectStatus,
  ProjectSyncActionResult,
  ProjectType,
  ProjectVersionSnapshot,
  SyncStatusSnapshot,
  WorkspaceFile,
  WorkspaceProject,
} from '../types';
import {
  listUserProjectResearch,
  listUserProjectVersions,
} from '../services/firestoreStore';
import { persistenceSyncManager } from '../services/persistenceSyncManager';
import {
  apiFetch,
  fetchAuthenticatedBlobUrl,
  readJsonResponse,
  requestServerApproval,
} from '../utils/http';
import {
  extractPendingProjectOps,
  mergeProjectRecords,
} from '../utils/projectSync';
import { FileTypeIcon, FolderTypeIcon } from './file-explorer/fileVisuals';

interface WorkspaceTabProps {
  activePath: string;
  activeProjectId?: string;
  projects: WorkspaceProject[];
  projectRecords?: ProjectRecord[];
  conversations?: Conversation[];
  files: WorkspaceFile[];
  operations: OperationLog[];
  onRefresh: (query?: string) => Promise<void>;
  onRefreshBackups: () => Promise<void>;
  onSendSelectionToChat: (fileRef: string, snippet: string) => void;
  onOpenConversation?: (conversationId: string) => Promise<void> | void;
  onCreateConversationForProject?: (projectId: string) => Promise<void> | void;
  onOpenInGlobalChat?: (projectPath: string, projectId?: string) => Promise<void> | void;
  onOpenInLiveStudio?: (projectPath: string, projectId?: string) => Promise<void> | void;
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
  onAlert: (title: string, message: string) => Promise<void>;
  onStatusMessage?: (msg: string) => void;
  onOpenProjectMemory?: () => void;
  onOpenRepos?: () => void;
  syncSnapshot?: SyncStatusSnapshot;
  cloudUid?: string | null;
  onSyncProjectUpsert?: (project: ProjectRecord) => Promise<ProjectSyncActionResult>;
  onSyncProjectDelete?: (projectId: string) => Promise<ProjectSyncActionResult>;
  onSyncProjectVersion?: (
    version: ProjectVersionSnapshot,
    nextVersionCount: number,
    lastAgentAction?: string
  ) => Promise<ProjectSyncActionResult>;
  onSyncProjectResearchDelete?: (
    projectId: string,
    researchId: string
  ) => Promise<ProjectSyncActionResult>;
}

interface TreeNode {
  name: string;
  path: string;
  isFile: boolean;
  children: TreeNode[];
}

interface VersionDiffItem {
  path: string;
  status: 'added' | 'modified' | 'removed';
  beforeSize?: number;
  afterSize?: number;
}

const PROJECT_TYPES: Array<{ value: ProjectType; label: string }> = [
  { value: 'web', label: 'Web App / SPA' },
  { value: 'fullstack', label: 'Full-Stack' },
  { value: 'api', label: 'API / Servicio' },
  { value: 'backend', label: 'Backend' },
  { value: 'script', label: 'Script / CLI' },
  { value: 'agent', label: 'Agente IA' },
  { value: 'library', label: 'Librería / SDK' },
  { value: 'other', label: 'Otro' },
];

const PROJECT_STATUSES: ProjectStatus[] = [
  'Nuevo',
  'En desarrollo',
  'En ejecución',
  'Pendiente',
  'Completado',
  'Con errores',
  'Archivado',
];

function buildTree(files: WorkspaceFile[]): TreeNode[] {
  const root: TreeNode[] = [];
  const dirMap = new Map<string, TreeNode>();

  for (const file of files) {
    const parts = file.path.split('/');
    let parentChildren = root;
    let prefix = '';

    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      let dirNode = dirMap.get(prefix);
      if (!dirNode) {
        dirNode = {
          name: parts[i],
          path: prefix,
          isFile: false,
          children: [],
        };
        dirMap.set(prefix, dirNode);
        parentChildren.push(dirNode);
      }
      parentChildren = dirNode.children;
    }

    parentChildren.push({
      name: parts[parts.length - 1],
      path: file.path,
      isFile: true,
      children: [],
    });
  }
  return root;
}

function isRemoteOnlyProject(proj: ProjectRecord): boolean {
  return proj.localExists === false || (proj.syncSource === 'firestore' && proj.localExists !== true);
}

function getSyncBadgeInfo(proj: ProjectRecord): { label: string; className: string } {
  const st = proj.syncStatus;
  if (st === 'conflict') {
    return {
      label: 'Conflicto',
      className: 'border-rose-400/40 bg-rose-500/15 text-rose-300',
    };
  }
  if (st === 'error') {
    return {
      label: 'Error sync',
      className: 'border-rose-400/40 bg-rose-500/15 text-rose-300',
    };
  }
  if (st === 'pending') {
    return {
      label: 'Pendiente',
      className: 'border-amber-400/40 bg-amber-500/15 text-amber-300',
    };
  }
  if (st === 'remote_only' || proj.syncSource === 'firestore') {
    return {
      label: 'Solo Firebase',
      className: 'border-violet-400/40 bg-violet-500/15 text-violet-300',
    };
  }
  if (st === 'synced' || proj.syncSource === 'synced') {
    return {
      label: 'Sincronizado',
      className: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300',
    };
  }
  return {
    label: 'Solo local',
    className: 'border-slate-700 bg-slate-800/80 text-slate-300',
  };
}

function getStorageLabel(proj: ProjectRecord): { label: string; isCloud: boolean; isLocal: boolean } {
  const loc = proj.storageLocation;
  if (loc === 'local_and_firebase' || (proj.localExists && proj.remoteExists)) {
    return { label: 'Local + Firebase', isCloud: true, isLocal: true };
  }
  if (loc === 'firebase' || (proj.remoteExists && proj.localExists === false)) {
    return { label: 'Firebase (metadatos)', isCloud: true, isLocal: false };
  }
  return { label: 'Local', isCloud: false, isLocal: true };
}

function getRecoveryOutcomeBadge(
  proj: ProjectRecord
): { label: string; className: string; needsSourceImport: boolean } | null {
  const outcome = proj.recoveryOutcome;
  if (outcome === 'full') {
    return {
      label: 'Recuperación completa',
      className: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300',
      needsSourceImport: false,
    };
  }
  if (outcome === 'partial') {
    return {
      label: 'Recuperación parcial',
      className: 'border-amber-400/40 bg-amber-500/15 text-amber-200',
      needsSourceImport: true,
    };
  }
  if (outcome === 'metadata_only') {
    return {
      label: 'Solo metadatos',
      className: 'border-violet-400/40 bg-violet-500/15 text-violet-200',
      needsSourceImport: true,
    };
  }
  if (outcome === 'pending_source_import') {
    return {
      label: 'Pendiente de importar código fuente',
      className: 'border-rose-400/40 bg-rose-500/15 text-rose-200',
      needsSourceImport: true,
    };
  }
  return null;
}

function getIntegrityBadge(
  proj: ProjectRecord
): { label: string; className: string; title: string } | null {
  const status = proj.integrityStatus;
  if (!status) return null;
  const backupNote = proj.lastBackupAt
    ? ` · Último respaldo: ${formatDateShort(proj.lastBackupAt)}`
    : '';
  if (status === 'verified') {
    return {
      label: 'Integridad verificada',
      className: 'border-emerald-400/35 bg-emerald-500/12 text-emerald-300',
      title: `Archivos locales presentes y verificables${backupNote}`,
    };
  }
  if (status === 'partial') {
    return {
      label: 'Integridad parcial',
      className: 'border-amber-400/35 bg-amber-500/12 text-amber-200',
      title: `Recuperación o sincronización parcial${backupNote}`,
    };
  }
  if (status === 'metadata_only') {
    return {
      label: 'Solo metadatos',
      className: 'border-[#A78BFA]/35 bg-[#A78BFA]/12 text-[#DDD6FE]',
      title: `No se encontraron archivos fuente locales${backupNote}`,
    };
  }
  return {
    label: 'Sin archivos locales',
    className: 'border-rose-400/35 bg-rose-500/12 text-rose-200',
    title: `La carpeta del proyecto no existe en el backend local${backupNote}`,
  };
}

interface ZipImportReportClient {
  totalEntriesInZip?: number;
  extractedFiles: number;
  totalExtractedBytes?: number;
  maxDepth?: number;
  batchesProcessed?: number;
  duplicates?: Array<{ originalPath: string; savedAs: string; action: string }>;
  corruptedEntries?: Array<{ path: string; error: string }>;
  unsafePaths?: Array<{ path: string; reason: string }>;
  skippedIgnoredCount?: number;
  skippedSensitiveCount?: number;
  skippedOversizedFiles?: Array<{ path: string; size: number; limitBytes: number }>;
  snapshotCreated?: boolean;
  snapshotNote?: string;
  warnings?: string[];
}

interface ZipImportUiProgress {
  fileName: string;
  phase: 'preparing' | 'uploading' | 'assembling' | 'extracting' | 'finalizing';
  uploadedBytes: number;
  totalBytes: number;
  chunkIndex: number;
  totalChunks: number;
  extractedFiles: number;
  totalFiles: number;
  batchIndex: number;
  totalBatches: number;
  uploadId?: string;
}

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatZipImportSummary(
  projectName: string,
  report: ZipImportReportClient | undefined,
  syncSuffix: string
): { statusText: string; detailModal?: string } {
  if (!report) {
    return { statusText: `Proyecto importado desde ZIP: ${projectName}${syncSuffix}` };
  }
  const depthPart = report.maxDepth ? `, profundidad ${report.maxDepth}` : '';
  const batchPart =
    report.batchesProcessed && report.batchesProcessed > 1
      ? `, ${report.batchesProcessed} lotes`
      : '';
  const statusText = `ZIP importado: ${projectName} (${report.extractedFiles} archivo(s)${depthPart}${batchPart})${syncSuffix}`;

  const notes: string[] = [];
  if (report.duplicates && report.duplicates.length > 0) {
    notes.push(`${report.duplicates.length} colisión(es)/duplicado(s) preservados o deduplicados.`);
  }
  if (report.corruptedEntries && report.corruptedEntries.length > 0) {
    notes.push(`${report.corruptedEntries.length} entrada(s) dañada(s) aisladas sin detener la importación.`);
  }
  if (report.unsafePaths && report.unsafePaths.length > 0) {
    notes.push(`${report.unsafePaths.length} ruta(s) insegura(s) omitida(s).`);
  }
  if (report.skippedOversizedFiles && report.skippedOversizedFiles.length > 0) {
    notes.push(`${report.skippedOversizedFiles.length} archivo(s) excedieron el límite individual.`);
  }
  if (report.skippedIgnoredCount && report.skippedIgnoredCount > 0) {
    notes.push(`${report.skippedIgnoredCount} archivo(s) en carpetas ignoradas omitidos.`);
  }
  if (report.skippedSensitiveCount && report.skippedSensitiveCount > 0) {
    notes.push(`${report.skippedSensitiveCount} archivo(s) sensible(s) protegidos omitidos.`);
  }
  if (report.snapshotNote) {
    notes.push(report.snapshotNote);
  }

  return {
    statusText,
    detailModal:
      notes.length > 0
        ? `Se importaron ${report.extractedFiles} archivo(s) en "${projectName}"${depthPart}.\n\nAvisos:\n- ${notes.join('\n- ')}`
        : undefined,
  };
}

function formatDateShort(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString('es-ES', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

export function WorkspaceTab({
  activePath,
  activeProjectId = '',
  projects,
  projectRecords = [],
  conversations = [],
  files,
  operations,
  onRefresh,
  onRefreshBackups,
  onSendSelectionToChat,
  onOpenConversation,
  onCreateConversationForProject,
  onOpenInGlobalChat,
  onOpenInLiveStudio,
  onConfirm,
  onPrompt,
  onAlert,
  onStatusMessage,
  onOpenProjectMemory,
  onOpenRepos,
  syncSnapshot,
  cloudUid = null,
  onSyncProjectUpsert,
  onSyncProjectDelete,
  onSyncProjectVersion,
  onSyncProjectResearchDelete,
}: WorkspaceTabProps) {
  const [hubView, setHubView] = useState<'hub' | 'explorer' | 'manage'>('hub');
  const [filter, setFilter] = useState('');
  const [currentFile, setCurrentFile] = useState<string | null>(null);
  const [editorText, setEditorText] = useState('');
  const [savedText, setSavedText] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());

  // Proyectos Hub state
  const [allRecords, setAllRecords] = useState<ProjectRecord[]>(projectRecords);
  const [projectSearch, setProjectSearch] = useState('');
  const [scopeTab, setScopeTab] = useState<'active' | 'archived' | 'trashed'>('active');
  const [typeFilter, setTypeFilter] = useState<ProjectType | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<ProjectStatus | 'all'>('all');
  const [sortBy, setSortBy] = useState<'recent' | 'name' | 'errors'>('recent');

  // Create structured project modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<ProjectType>('web');
  const [newDesc, setNewDesc] = useState('');
  const [newGoal, setNewGoal] = useState('');
  const [newStack, setNewStack] = useState('TypeScript, React');
  const [newInstructions, setNewInstructions] = useState('');
  const [creating, setCreating] = useState(false);

  // Selected project for Manage view
  const [managedProjectId, setManagedProjectId] = useState<string>(activeProjectId);
  const [manageSubTab, setManageSubTab] = useState<
    'overview' | 'versions' | 'research' | 'chats' | 'activity'
  >('overview');
  const [versions, setVersions] = useState<ProjectVersionSnapshot[]>([]);
  const [diffFrom, setDiffFrom] = useState('');
  const [diffTo, setDiffTo] = useState('');
  const [versionDiffs, setVersionDiffs] = useState<VersionDiffItem[] | null>(null);
  const [projectResearch, setProjectResearch] = useState<ProjectResearchItem[]>([]);
  const [activitySummary, setActivitySummary] = useState<ProjectActivitySummary | null>(null);
  const [editMeta, setEditMeta] = useState<{
    name: string;
    description: string;
    goal: string;
    projectType: ProjectType;
    techStack: string;
    customInstructions: string;
    status: ProjectStatus;
  } | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [busyProjectIds, setBusyProjectIds] = useState<Set<string>>(new Set());
  const [selectedTrashProjectIds, setSelectedTrashProjectIds] = useState<Set<string>>(new Set());
  const [deletedFilesModalProject, setDeletedFilesModalProject] = useState<ProjectRecord | null>(null);
  const [deletedFilesList, setDeletedFilesList] = useState<BackupEntry[]>([]);
  const [deletedFilesLoading, setDeletedFilesLoading] = useState(false);
  const [deletedFilesError, setDeletedFilesError] = useState('');
  const [selectedDeletedFileIds, setSelectedDeletedFileIds] = useState<Set<string>>(new Set());
  const [restoringDeletedFiles, setRestoringDeletedFiles] = useState(false);
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const recoverZipInputRef = useRef<HTMLInputElement | null>(null);
  const recoverZipTargetRef = useRef<ProjectRecord | null>(null);

  const setProjectBusy = useCallback((projectId: string, busy: boolean) => {
    setBusyProjectIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(projectId);
      else next.delete(projectId);
      return next;
    });
  }, []);

  const [zipImportProgress, setZipImportProgress] = useState<ZipImportUiProgress | null>(null);
  const zipCancelRequestedRef = useRef(false);
  const activeZipUploadIdRef = useRef<string | null>(null);

  useEffect(() => {
    setAllRecords(projectRecords);
  }, [projectRecords]);

  useEffect(() => {
    if (activeProjectId && !managedProjectId) {
      setManagedProjectId(activeProjectId);
    }
  }, [activeProjectId, managedProjectId]);

  const [recordsLoadError, setRecordsLoadError] = useState('');

  const fetchAllProjectRecords = useCallback(async () => {
    try {
      const res = await apiFetch(
        '/api/workspace/projects?includeArchived=true&includeTrashed=true'
      );
      if (!res.ok) {
        setRecordsLoadError(
          `No se pudo verificar el estado local (HTTP ${res.status}). Se conservan los proyectos cargados.`
        );
        return;
      }
      const data = await readJsonResponse<{
        ownerUid?: string;
        projects?: ProjectRecord[];
      }>(res, '');
      // Never overwrite signed-in user projects with a mismatched owner response
      if (cloudUid && data.ownerUid && data.ownerUid !== cloudUid) {
        setRecordsLoadError('Sesión sincronizándose; reintenta en unos segundos.');
        return;
      }
      if (data.projects) {
        const remoteRecords = projectRecords.filter(
          (p) => p.syncSource === 'firestore' || p.syncSource === 'synced' || p.remoteExists
        );
        const pendingOps = extractPendingProjectOps(
          persistenceSyncManager.getQueuedOperations()
        );
        const merged = mergeProjectRecords({
          localRecords: data.projects,
          remoteRecords,
          remoteAvailable: Boolean(cloudUid),
          pendingOps,
          ownerUid: cloudUid,
        });
        setAllRecords(merged);
        setRecordsLoadError('');
      }
    } catch {
      setRecordsLoadError(
        'Error temporal de red verificando proyectos locales. Tus proyectos se mantienen visibles.'
      );
    }
  }, [projectRecords, cloudUid]);

  useEffect(() => {
    void fetchAllProjectRecords();
  }, [fetchAllProjectRecords, scopeTab, projects.length, projectRecords.length]);

  const managedProject = useMemo(() => {
    return (
      allRecords.find((p) => p.projectId === managedProjectId) ||
      (activeProjectId ? allRecords.find((p) => p.projectId === activeProjectId) : undefined) ||
      (activePath ? allRecords.find((p) => p.path === activePath) : undefined) ||
      allRecords[0] ||
      null
    );
  }, [allRecords, managedProjectId, activeProjectId, activePath]);

  useEffect(() => {
    if (!managedProject) {
      setEditMeta(null);
      return;
    }
    setEditMeta({
      name: managedProject.name,
      description: managedProject.description,
      goal: managedProject.goal,
      projectType: managedProject.projectType,
      techStack: (managedProject.techStack || []).join(', '),
      customInstructions: managedProject.customInstructions || '',
      status: managedProject.status,
    });
  }, [managedProject]);

  const loadManagedDetails = useCallback(
    async (pid: string, target?: ProjectRecord | null) => {
      if (!pid) return;
      const remoteOnly = target ? isRemoteOnlyProject(target) : false;
      try {
        const [vRes, rRes, aRes, cloudVers, cloudRes] = await Promise.all([
          remoteOnly
            ? Promise.resolve(null)
            : apiFetch(`/api/workspace/projects/${encodeURIComponent(pid)}/versions`).catch(() => null),
          apiFetch(`/api/research/projects/${encodeURIComponent(pid)}/research`).catch(() => null),
          remoteOnly
            ? Promise.resolve(null)
            : apiFetch(`/api/workspace/projects/${encodeURIComponent(pid)}/activity`).catch(() => null),
          cloudUid ? listUserProjectVersions(cloudUid, pid).catch(() => []) : Promise.resolve([]),
          cloudUid ? listUserProjectResearch(cloudUid, pid).catch(() => []) : Promise.resolve([]),
        ]);

        const verById = new Map<string, ProjectVersionSnapshot>();
        for (const cv of cloudVers) verById.set(cv.versionId, cv);
        if (vRes && vRes.ok) {
          const vData = await readJsonResponse<{ versions?: ProjectVersionSnapshot[] }>(
            vRes,
            ''
          );
          for (const lv of vData.versions || []) {
            verById.set(lv.versionId, lv);
          }
        }
        const mergedVers = Array.from(verById.values()).sort(
          (a, b) => (b.versionNumber || 0) - (a.versionNumber || 0)
        );
        setVersions(mergedVers);
        if (mergedVers.length >= 2) {
          setDiffFrom(mergedVers[1].versionId);
          setDiffTo(mergedVers[0].versionId);
        } else {
          setDiffFrom('');
          setDiffTo('');
        }
        setVersionDiffs(null);

        const resById = new Map<string, ProjectResearchItem>();
        for (const cr of cloudRes) resById.set(cr.id, cr);
        if (rRes && rRes.ok) {
          const rData = await readJsonResponse<{ items?: ProjectResearchItem[] }>(
            rRes,
            ''
          );
          for (const lr of rData.items || []) {
            resById.set(lr.id, lr);
          }
        }
        setProjectResearch(
          Array.from(resById.values()).sort((a, b) =>
            (b.createdAt || '').localeCompare(a.createdAt || '')
          )
        );

        if (aRes && aRes.ok) {
          const aData = await readJsonResponse<{ summary?: ProjectActivitySummary }>(
            aRes,
            ''
          );
          setActivitySummary(aData.summary || null);
        } else {
          setActivitySummary(null);
        }
      } catch {
        // non-blocking details load
      }
    },
    [cloudUid]
  );

  useEffect(() => {
    if (hubView === 'manage' && managedProject?.projectId) {
      void loadManagedDetails(managedProject.projectId, managedProject);
    }
  }, [hubView, managedProject, loadManagedDetails]);

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    const list = allRecords.filter((p) => {
      const isTrashed = Boolean(p.deletedAt);
      const isArchived = Boolean(p.archived) && !isTrashed;
      if (scopeTab === 'trashed' && !isTrashed) return false;
      if (scopeTab === 'archived' && !isArchived) return false;
      if (scopeTab === 'active' && (isTrashed || isArchived)) return false;
      if (typeFilter !== 'all' && p.projectType !== typeFilter) return false;
      if (statusFilter !== 'all' && p.status !== statusFilter) return false;
      if (q) {
        const hay = `${p.name} ${p.description} ${p.goal} ${p.techStack.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'errors') return (b.errorCount || 0) - (a.errorCount || 0);
      return (b.updatedAt || '').localeCompare(a.updatedAt || '');
    });
  }, [allRecords, projectSearch, scopeTab, typeFilter, statusFilter, sortBy]);

  const scopeCounts = useMemo(() => {
    let active = 0;
    let archived = 0;
    let trashed = 0;
    for (const p of allRecords) {
      if (p.deletedAt) trashed += 1;
      else if (p.archived) archived += 1;
      else active += 1;
    }
    return { active, archived, trashed };
  }, [allRecords]);

  const projectConversations = useMemo(() => {
    if (!managedProject) return [];
    return conversations.filter(
      (c) => !c.deletedAt && c.projectId === managedProject.projectId
    );
  }, [conversations, managedProject]);

  const tree = useMemo(() => buildTree(files), [files]);
  const isDirty = currentFile !== null && editorText !== savedText;

  const handleFilterChange = async (val: string) => {
    setFilter(val);
    await onRefresh(val);
  };

  const activateProject = async (
    project: ProjectRecord | { path: string; projectId?: string }
  ): Promise<boolean> => {
    const full = 'syncSource' in project ? project : undefined;
    if (full && isRemoteOnlyProject(full)) {
      await onAlert(
        'Proyecto solo en Firebase',
        `"${full.name}" existe únicamente en Firestore (no tiene archivos locales en este backend).\nPuedes editar sus metadatos, archivarlo, enviarlo a la papelera, restaurarlo o eliminarlo desde "Administrar".`
      );
      return false;
    }
    const res = await apiFetch('/api/workspace/projects/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: project.projectId || undefined,
        folderPath: project.path || undefined,
      }),
    });
    await readJsonResponse(res, 'Error activando proyecto.');
    setCurrentFile(null);
    setEditorText('');
    setSavedText('');
    await onRefresh(filter);
    await onRefreshBackups();
    await fetchAllProjectRecords();
    return true;
  };

  const handleSelectProject = async (folderPath: string) => {
    if (!folderPath || folderPath === activePath) return;
    const match = allRecords.find((p) => p.path === folderPath);
    try {
      await activateProject(match || { path: folderPath });
    } catch (err: unknown) {
      await onAlert(
        'Proyectos',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const formatSyncSuffix = (syncRes?: ProjectSyncActionResult): string => {
    if (!cloudUid || !onSyncProjectUpsert) return '';
    if (!syncRes || syncRes.ok) return ' y sincronizado con Firebase';
    if (syncRes.queued || syncRes.offline) return ' (pendiente de sincronizar con Firebase)';
    return ` (aviso Firebase: ${syncRes.error || 'error'})`;
  };

  const handleCreateStructuredProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newName.trim();
    if (!clean) {
      await onAlert('MINATO Beta', 'El nombre del proyecto es obligatorio.');
      return;
    }
    setCreating(true);
    try {
      const techStack = newStack
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await apiFetch('/api/workspace/projects/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: clean,
          description: newDesc.trim(),
          goal: newGoal.trim(),
          projectType: newType,
          techStack,
          customInstructions: newInstructions.trim(),
        }),
      });
      const data = await readJsonResponse<{ project: ProjectRecord }>(
        res,
        'No se pudo crear el proyecto.'
      );
      const syncRes = onSyncProjectUpsert
        ? await onSyncProjectUpsert(data.project)
        : undefined;
      setCreateOpen(false);
      setNewName('');
      setNewDesc('');
      setNewGoal('');
      setNewInstructions('');
      setManagedProjectId(data.project.projectId);
      setScopeTab('active');
      await onRefresh(filter);
      await onRefreshBackups();
      await fetchAllProjectRecords();
      onStatusMessage?.(
        `Proyecto "${data.project.name}" creado${formatSyncSuffix(syncRes)}`
      );
    } catch (err: unknown) {
      await onAlert(
        'Crear proyecto',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setCreating(false);
    }
  };

  const handleSaveProjectMeta = async () => {
    if (!managedProject || !editMeta) return;
    setBusyAction(true);
    try {
      const techStack = editMeta.techStack
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const now = new Date().toISOString();

      if (isRemoteOnlyProject(managedProject)) {
        if (!onSyncProjectUpsert || !cloudUid) {
          throw new Error(
            'Este proyecto existe únicamente en Firebase. Inicia sesión para guardar cambios.'
          );
        }
        const remoteNext: ProjectRecord = {
          ...managedProject,
          name: editMeta.name.trim() || managedProject.name,
          description: editMeta.description.trim(),
          goal: editMeta.goal.trim(),
          projectType: editMeta.projectType,
          techStack,
          customInstructions: editMeta.customInstructions.trim(),
          status: editMeta.status,
          updatedAt: now,
          lastSavedAt: now,
        };
        const syncRes = await onSyncProjectUpsert(remoteNext);
        if (!syncRes.ok) {
          throw new Error(syncRes.error || 'No se pudieron guardar los cambios en Firebase.');
        }
        await onRefresh(filter);
        onStatusMessage?.('Metadatos guardados y sincronizados en Firebase');
        return;
      }

      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(managedProject.projectId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: editMeta.name.trim(),
            description: editMeta.description,
            goal: editMeta.goal,
            projectType: editMeta.projectType,
            techStack,
            customInstructions: editMeta.customInstructions,
            status: editMeta.status,
          }),
        }
      );
      const data = await readJsonResponse<{ project?: ProjectRecord }>(
        res,
        'Error actualizando proyecto.'
      );
      const nextRec: ProjectRecord = data.project || {
        ...managedProject,
        name: editMeta.name.trim() || managedProject.name,
        description: editMeta.description.trim(),
        goal: editMeta.goal.trim(),
        projectType: editMeta.projectType,
        techStack,
        customInstructions: editMeta.customInstructions.trim(),
        status: editMeta.status,
        updatedAt: now,
        lastSavedAt: now,
      };
      const syncRes = onSyncProjectUpsert
        ? await onSyncProjectUpsert(nextRec)
        : undefined;
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(`Metadatos del proyecto guardados${formatSyncSuffix(syncRes)}`);
    } catch (err: unknown) {
      await onAlert(
        'Actualizar proyecto',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setBusyAction(false);
    }
  };

  const handleDuplicateProject = async (project: ProjectRecord) => {
    if (busyProjectIds.has(project.projectId)) return;
    if (isRemoteOnlyProject(project)) {
      await onAlert(
        'Duplicar proyecto',
        `"${project.name}" existe únicamente en Firebase y no tiene archivos locales en este backend para duplicar.`
      );
      return;
    }
    const suggested = `${project.name} copia`;
    const newTitle = await onPrompt(
      'Duplicar proyecto',
      'Nombre para la copia del proyecto:',
      suggested
    );
    if (!newTitle || !newTitle.trim()) return;
    setBusyAction(true);
    setProjectBusy(project.projectId, true);
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/duplicate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ newName: newTitle.trim() }),
        }
      );
      const data = await readJsonResponse<{ project: ProjectRecord }>(
        res,
        'Error duplicando proyecto.'
      );
      const syncRes = onSyncProjectUpsert
        ? await onSyncProjectUpsert(data.project)
        : undefined;
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(
        `Proyecto duplicado: ${data.project.name}${formatSyncSuffix(syncRes)}`
      );
    } catch (err: unknown) {
      await onAlert(
        'Duplicar proyecto',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setBusyAction(false);
      setProjectBusy(project.projectId, false);
    }
  };

  const handleArchiveToggle = async (project: ProjectRecord) => {
    if (busyProjectIds.has(project.projectId)) return;
    const nextArchived = !project.archived;
    const nextStatus: ProjectStatus = nextArchived ? 'Archivado' : 'En desarrollo';
    setProjectBusy(project.projectId, true);
    try {
      const now = new Date().toISOString();
      if (isRemoteOnlyProject(project)) {
        if (!onSyncProjectUpsert || !cloudUid) {
          throw new Error('Inicia sesión para archivar proyectos remotos de Firebase.');
        }
        const remoteNext: ProjectRecord = {
          ...project,
          archived: nextArchived,
          status: nextStatus,
          updatedAt: now,
        };
        const syncRes = await onSyncProjectUpsert(remoteNext);
        if (!syncRes.ok) {
          throw new Error(
            syncRes.error || 'No se pudo actualizar el estado en Firebase.'
          );
        }
        await onRefresh(filter);
        onStatusMessage?.(
          nextArchived
            ? 'Proyecto archivado en Firebase'
            : 'Proyecto desarchivado en Firebase'
        );
        return;
      }

      const endpoint = nextArchived ? 'archive' : 'unarchive';
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/${endpoint}`,
        {
          method: 'POST',
        }
      );
      const updated = await readJsonResponse<{ project?: ProjectRecord }>(
        res,
        'Error archivando proyecto.'
      );
      const recordToSync: ProjectRecord = updated.project || {
        ...project,
        archived: nextArchived,
        status: nextStatus,
        updatedAt: now,
      };
      const syncRes = onSyncProjectUpsert
        ? await onSyncProjectUpsert(recordToSync)
        : undefined;
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(
        `${nextArchived ? 'Proyecto archivado' : 'Proyecto desarchivado'}${formatSyncSuffix(syncRes)}`
      );
    } catch (err: unknown) {
      await onAlert('Proyecto', err instanceof Error ? err.message : String(err));
    } finally {
      setProjectBusy(project.projectId, false);
    }
  };

  const handleTrashProject = async (project: ProjectRecord) => {
    if (busyProjectIds.has(project.projectId)) return;
    const ok = await onConfirm(
      'Mover proyecto a la papelera',
      `¿Enviar "${project.name}" a la papelera? Podrás restaurarlo después.`,
      'warning'
    );
    if (!ok) return;
    setProjectBusy(project.projectId, true);
    try {
      const now = new Date().toISOString();
      if (isRemoteOnlyProject(project)) {
        if (!onSyncProjectUpsert || !cloudUid) {
          throw new Error('Inicia sesión para mover a la papelera proyectos de Firebase.');
        }
        const remoteNext: ProjectRecord = {
          ...project,
          deletedAt: now,
          updatedAt: now,
        };
        const syncRes = await onSyncProjectUpsert(remoteNext);
        if (!syncRes.ok) {
          throw new Error(
            syncRes.error || 'No se pudo mover a la papelera en Firebase.'
          );
        }
        await onRefresh(filter);
        onStatusMessage?.(`Proyecto "${project.name}" enviado a la papelera en Firebase`);
        return;
      }

      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/trash`,
        { method: 'POST' }
      );
      const updated = await readJsonResponse<{ project?: ProjectRecord }>(
        res,
        'Error moviendo a papelera.'
      );
      const recordToSync: ProjectRecord = updated.project || {
        ...project,
        deletedAt: now,
        updatedAt: now,
      };
      const syncRes = onSyncProjectUpsert
        ? await onSyncProjectUpsert(recordToSync)
        : undefined;
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(
        `Proyecto "${project.name}" enviado a la papelera${formatSyncSuffix(syncRes)}`
      );
    } catch (err: unknown) {
      await onAlert('Papelera', err instanceof Error ? err.message : String(err));
    } finally {
      setProjectBusy(project.projectId, false);
    }
  };

  const handleRestoreProject = async (project: ProjectRecord) => {
    if (busyProjectIds.has(project.projectId)) return;
    setProjectBusy(project.projectId, true);
    try {
      const now = new Date().toISOString();
      const restoredStatus: ProjectStatus =
        project.status === 'Archivado' ? 'En desarrollo' : project.status;

      if (isRemoteOnlyProject(project)) {
        if (!onSyncProjectUpsert || !cloudUid) {
          throw new Error('Inicia sesión para restaurar proyectos de Firebase.');
        }
        const remoteNext: ProjectRecord = {
          ...project,
          deletedAt: null,
          archived: false,
          status: restoredStatus,
          updatedAt: now,
        };
        const syncRes = await onSyncProjectUpsert(remoteNext);
        if (!syncRes.ok) {
          throw new Error(
            syncRes.error || 'No se pudo restaurar el proyecto en Firebase.'
          );
        }
        await onRefresh(filter);
        onStatusMessage?.(`Proyecto "${project.name}" restaurado en Firebase`);
        return;
      }

      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/restore`,
        { method: 'POST' }
      );
      const updated = await readJsonResponse<{ project?: ProjectRecord }>(
        res,
        'Error restaurando proyecto.'
      );
      const recordToSync: ProjectRecord = updated.project || {
        ...project,
        deletedAt: null,
        archived: false,
        status: restoredStatus,
        updatedAt: now,
      };
      const syncRes = onSyncProjectUpsert
        ? await onSyncProjectUpsert(recordToSync)
        : undefined;
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(
        `Proyecto "${project.name}" restaurado${formatSyncSuffix(syncRes)}`
      );
    } catch (err: unknown) {
      await onAlert('Restaurar', err instanceof Error ? err.message : String(err));
    } finally {
      setProjectBusy(project.projectId, false);
    }
  };

  const handleRecoverProject = async (
    project: ProjectRecord,
    openAfter: 'studio' | 'explorer' | 'none' = 'none'
  ): Promise<ProjectRecord | null> => {
    if (busyProjectIds.has(project.projectId)) return null;
    setProjectBusy(project.projectId, true);
    try {
      const res = await apiFetch('/api/workspace/projects/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.projectId,
          name: project.name,
          description: project.description || '',
          goal: project.goal || '',
          projectType: project.projectType || 'web',
          techStack: project.techStack || [],
          customInstructions: project.customInstructions || '',
          status: project.status,
          archived: Boolean(project.archived),
          deletedAt: project.deletedAt ?? null,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          versionCount: project.versionCount || 0,
          errorCount: project.errorCount || 0,
          lastAgentAction: project.lastAgentAction,
          lastError: project.lastError,
        }),
      });
      const data = await readJsonResponse<{
        project: ProjectRecord;
        existedLocally?: boolean;
        createdNewFiles?: boolean;
        recoveryReport?: ProjectRecoveryReport;
      }>(res, 'No se pudo recuperar el workspace local del proyecto.');
      const recovered = data.project;
      const report = data.recoveryReport || recovered.recoveryReport;
      await onRefresh(filter);
      await fetchAllProjectRecords();
      if (report?.outcome === 'pending_source_import' || report?.outcome === 'metadata_only') {
        onStatusMessage?.(
          `Solo metadatos recuperados para "${recovered.name}". Importa el ZIP original para restaurar su código fuente.`
        );
      } else if (report?.outcome === 'partial') {
        onStatusMessage?.(report.message);
      } else {
        onStatusMessage?.(
          report?.message ||
            (data.existedLocally
              ? `Workspace "${recovered.name}" revinculado con Firebase.`
              : `Workspace "${recovered.name}" recuperado (ID preservado).`)
        );
      }
      if (openAfter === 'studio') {
        await onOpenInLiveStudio?.(recovered.path, recovered.projectId);
      } else if (openAfter === 'explorer') {
        setManagedProjectId(recovered.projectId);
        setHubView('explorer');
      }
      return recovered;
    } catch (err: unknown) {
      await onAlert(
        'Recuperar proyecto',
        err instanceof Error ? err.message : String(err)
      );
      return null;
    } finally {
      setProjectBusy(project.projectId, false);
    }
  };

  const triggerRecoverZipForProject = (project: ProjectRecord) => {
    recoverZipTargetRef.current = project;
    if (recoverZipInputRef.current) {
      recoverZipInputRef.current.value = '';
      recoverZipInputRef.current.click();
    }
  };

  const handleRecoverProjectFromZip = async (project: ProjectRecord, file: File) => {
    if (busyProjectIds.has(project.projectId)) return;
    setProjectBusy(project.projectId, true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('name', project.name);
      if (project.description) formData.append('description', project.description);
      if (project.goal) formData.append('goal', project.goal);
      if (project.projectType) formData.append('projectType', project.projectType);
      if (project.techStack?.length) {
        formData.append('techStack', JSON.stringify(project.techStack));
      }
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/recover-from-zip`,
        {
          method: 'POST',
          body: formData,
        }
      );
      const data = await readJsonResponse<{
        project: ProjectRecord;
        recoveryReport?: ProjectRecoveryReport;
      }>(res, 'No se pudo restaurar el código fuente desde el ZIP.');
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(
        data.recoveryReport?.message ||
          `Código fuente de "${data.project.name}" restaurado desde ${file.name}.`
      );
    } catch (err: unknown) {
      await onAlert(
        'Importar ZIP original',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setProjectBusy(project.projectId, false);
      recoverZipTargetRef.current = null;
      if (recoverZipInputRef.current) recoverZipInputRef.current.value = '';
    }
  };

  const handleSyncSingleProject = async (project: ProjectRecord) => {
    if (busyProjectIds.has(project.projectId)) return;
    if (!onSyncProjectUpsert || !cloudUid) {
      await fetchAllProjectRecords();
      await onRefresh(filter);
      onStatusMessage?.('Estado local actualizado. Inicia sesión para sincronizar con Firebase.');
      return;
    }
    setProjectBusy(project.projectId, true);
    try {
      const syncRes = await onSyncProjectUpsert(project);
      await onRefresh(filter);
      await fetchAllProjectRecords();
      if (syncRes.ok) {
        onStatusMessage?.(`Proyecto "${project.name}" sincronizado correctamente con Firebase.`);
      } else if (syncRes.conflict) {
        await onAlert(
          'Conflicto de sincronización',
          `Se detectó una versión más reciente de "${project.name}" en Firebase. Actualizamos la lista para proteger tus cambios antes de sobrescribir.`
        );
      } else {
        await onAlert(
          'Sincronización',
          syncRes.error || 'No se pudo sincronizar el proyecto con Firebase.'
        );
      }
    } finally {
      setProjectBusy(project.projectId, false);
    }
  };

  const toggleTrashProjectSelection = (projectId: string) => {
    setSelectedTrashProjectIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const handleBulkRestoreProjects = async (targets: ProjectRecord[]) => {
    if (targets.length === 0) return;
    const ok = await onConfirm(
      'Restaurar proyectos seleccionados',
      `¿Restaurar ${targets.length} proyecto(s) desde la papelera? Todos sus datos y metadatos se conservarán intactos.`,
      'info'
    );
    if (!ok) return;
    setBusyAction(true);
    try {
      const localTargets = targets.filter((p) => !isRemoteOnlyProject(p));
      const remoteTargets = targets.filter((p) => isRemoteOnlyProject(p));
      let restoredCount = 0;
      const errors: string[] = [];

      if (localTargets.length > 0) {
        const res = await apiFetch('/api/workspace/projects/restore-bulk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectIds: localTargets.map((p) => p.projectId),
          }),
        });
        const data = await readJsonResponse<{
          restored?: ProjectRecord[];
          failed?: Array<{ projectId: string; error: string }>;
        }>(res, 'No se pudo ejecutar la restauración masiva local.');
        for (const r of data.restored || []) {
          restoredCount += 1;
          if (onSyncProjectUpsert && cloudUid) {
            await onSyncProjectUpsert(r);
          }
        }
        for (const f of data.failed || []) {
          errors.push(`${f.projectId}: ${f.error}`);
        }
      }

      if (remoteTargets.length > 0) {
        const now = new Date().toISOString();
        for (const proj of remoteTargets) {
          if (!onSyncProjectUpsert || !cloudUid) {
            errors.push(`${proj.name}: inicia sesión para restaurar desde Firebase.`);
            continue;
          }
          const syncRes = await onSyncProjectUpsert({
            ...proj,
            deletedAt: null,
            archived: false,
            status: proj.status === 'Archivado' ? 'En desarrollo' : proj.status,
            updatedAt: now,
          });
          if (syncRes.ok) restoredCount += 1;
          else errors.push(`${proj.name}: ${syncRes.error || 'error Firebase'}`);
        }
      }

      setSelectedTrashProjectIds(new Set());
      await onRefresh(filter);
      await fetchAllProjectRecords();
      if (errors.length > 0) {
        await onAlert(
          'Restauración masiva parcial',
          `Restaurados: ${restoredCount}\nPendientes/errores:\n- ${errors.join('\n- ')}`
        );
      } else {
        onStatusMessage?.(`Se restauraron ${restoredCount} proyecto(s) desde la papelera.`);
      }
    } catch (err: unknown) {
      await onAlert('Restauración masiva', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleBulkPermanentDeleteProjects = async (targets: ProjectRecord[]) => {
    if (targets.length === 0) return;
    const sampleNames = targets.slice(0, 5).map((p) => `• ${p.name}`).join('\n');
    const extraCount = targets.length > 5 ? `\n... y ${targets.length - 5} más` : '';
    const hasCloud = Boolean(cloudUid && onSyncProjectDelete);
    const scopeNote = hasCloud
      ? 'Sus archivos locales, versiones, respaldos y registros en Firebase serán eliminados permanentemente.'
      : 'Sus archivos locales, versiones y respaldos serán eliminados permanentemente.';
    const ok = await onConfirm(
      `Eliminar permanentemente ${targets.length} proyecto(s)`,
      `Vas a eliminar de forma DEFINITIVA e IRREVERSIBLE exactamente ${targets.length} proyecto(s) de la papelera:\n\n${sampleNames}${extraCount}\n\n${scopeNote}\n¿Confirmas esta eliminación masiva?`,
      'danger'
    );
    if (!ok) return;

    setBusyAction(true);
    try {
      const localTargets = targets.filter((p) => !isRemoteOnlyProject(p));
      const remoteTargets = targets.filter((p) => isRemoteOnlyProject(p));
      const succeededIds = new Set<string>();
      const failedIds = new Set<string>();
      const errors: string[] = [];
      let deletedCount = 0;

      if (localTargets.length > 0) {
        const res = await apiFetch('/api/workspace/projects/delete-permanent-bulk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectIds: localTargets.map((p) => p.projectId),
            confirmed: true,
          }),
        });
        const data = await readJsonResponse<{
          deleted?: Array<{ projectId: string; deletedLocal?: boolean }>;
          failed?: Array<{ projectId: string; error: string }>;
        }>(res, 'No se pudo ejecutar la eliminación masiva permanente.');

        const localNameMap = new Map(localTargets.map((p) => [p.projectId, p.name]));
        for (const d of data.deleted || []) {
          const label = localNameMap.get(d.projectId) || d.projectId;
          if (hasCloud && onSyncProjectDelete) {
            const syncRes = await onSyncProjectDelete(d.projectId);
            if (!syncRes.ok) {
              errors.push(`${label}: eliminado localmente, pero falló en Firebase (${syncRes.error || 'error'})`);
              failedIds.add(d.projectId);
              continue;
            }
          }
          succeededIds.add(d.projectId);
          deletedCount += 1;
        }
        for (const f of data.failed || []) {
          const label = localNameMap.get(f.projectId) || f.projectId;
          errors.push(`${label}: ${f.error}`);
          failedIds.add(f.projectId);
        }
      }

      if (remoteTargets.length > 0) {
        for (const proj of remoteTargets) {
          if (!hasCloud || !onSyncProjectDelete) {
            errors.push(`${proj.name}: inicia sesión para eliminar registros de Firebase.`);
            failedIds.add(proj.projectId);
            continue;
          }
          const syncRes = await onSyncProjectDelete(proj.projectId);
          if (syncRes.ok) {
            succeededIds.add(proj.projectId);
            deletedCount += 1;
          } else {
            errors.push(`${proj.name}: ${syncRes.error || 'error Firebase'}`);
            failedIds.add(proj.projectId);
          }
        }
      }

      if (succeededIds.size > 0) {
        setAllRecords((prev) => prev.filter((p) => !succeededIds.has(p.projectId)));
      }
      setSelectedTrashProjectIds((prev) => {
        const next = new Set<string>();
        for (const id of prev) {
          if (failedIds.has(id)) next.add(id);
        }
        return next;
      });
      await onRefresh(filter);
      await fetchAllProjectRecords();
      if (errors.length > 0) {
        await onAlert(
          'Eliminación masiva parcial',
          `Eliminados permanentemente: ${deletedCount}\nPendientes/errores (${errors.length}):\n- ${errors.join('\n- ')}`
        );
      } else {
        onStatusMessage?.(
          `Se eliminaron permanentemente ${deletedCount} proyecto(s) de la papelera.`
        );
      }
    } catch (err: unknown) {
      await onAlert(
        'Eliminación masiva',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setBusyAction(false);
    }
  };

  const handleOpenDeletedFiles = async (project: ProjectRecord) => {
    setDeletedFilesModalProject(project);
    setDeletedFilesList([]);
    setDeletedFilesError('');
    setSelectedDeletedFileIds(new Set());
    if (isRemoteOnlyProject(project)) {
      setDeletedFilesError(
        'Este proyecto aún no tiene archivos locales en este backend. Recupéralo primero para inspeccionar respaldos locales.'
      );
      return;
    }
    setDeletedFilesLoading(true);
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/trash-files`
      );
      const data = await readJsonResponse<{ deletedFiles?: BackupEntry[] }>(
        res,
        'No se pudieron cargar los archivos eliminados del proyecto.'
      );
      setDeletedFilesList(data.deletedFiles || []);
    } catch (err: unknown) {
      setDeletedFilesError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletedFilesLoading(false);
    }
  };

  const handleRestoreDeletedFiles = async (backupIds: string[]) => {
    if (!deletedFilesModalProject || backupIds.length === 0) return;
    const ok = await onConfirm(
      backupIds.length === 1 ? 'Recuperar archivo eliminado' : 'Recuperar archivos seleccionados',
      `¿Restaurar ${backupIds.length} archivo(s) eliminado(s) en "${deletedFilesModalProject.name}"?\nLos archivos se recrearán en su ruta original sin borrar ningún respaldo histórico.`,
      'info'
    );
    if (!ok) return;
    setRestoringDeletedFiles(true);
    try {
      const approvalToken = await requestServerApproval('backup_restore', {
        backupIds,
        projectId: deletedFilesModalProject.projectId,
      });
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(deletedFilesModalProject.projectId)}/trash-files/restore`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ backupIds, approvalToken }),
        }
      );
      const data = await readJsonResponse<{
        restored?: Array<{ backupId: string; restored: string }>;
        failed?: Array<{ backupId: string; error: string }>;
        deletedFiles?: BackupEntry[];
      }>(res, 'Error restaurando archivos eliminados.');
      const okCount = data.restored?.length || 0;
      const failCount = data.failed?.length || 0;
      setDeletedFilesList(data.deletedFiles || []);
      setSelectedDeletedFileIds(new Set());
      await onRefresh(filter);
      await onRefreshBackups();
      await fetchAllProjectRecords();
      if (failCount > 0) {
        await onAlert(
          'Recuperación parcial',
          `Recuperados: ${okCount}\nFallidos: ${failCount}\n${(data.failed || [])
            .slice(0, 5)
            .map((f) => `- ${f.backupId}: ${f.error}`)
            .join('\n')}`
        );
      } else {
        onStatusMessage?.(
          `Se recuperaron ${okCount} archivo(s) eliminado(s) en "${deletedFilesModalProject.name}".`
        );
      }
    } catch (err: unknown) {
      await onAlert(
        'Recuperar archivos',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setRestoringDeletedFiles(false);
    }
  };

  const handlePermanentDeleteProject = async (project: ProjectRecord) => {
    if (busyProjectIds.has(project.projectId)) return;
    const remoteOnly = isRemoteOnlyProject(project);
    const hasCloud = Boolean(cloudUid && onSyncProjectDelete);
    const scopeDescription = remoteOnly
      ? 'su registro, versiones e investigaciones en Firebase'
      : hasCloud
        ? 'sus archivos en sandbox, versiones, investigaciones locales y su registro en Firebase'
        : 'sus archivos en sandbox, versiones e investigaciones locales';
    const ok = await onConfirm(
      'Eliminar proyecto permanentemente',
      `¿Eliminar definitivamente "${project.name}" (${scopeDescription})?\nEsta acción no se puede deshacer.`,
      'danger'
    );
    if (!ok) return;

    setProjectBusy(project.projectId, true);
    try {
      let existedLocally = false;
      let deletedLocal = false;

      if (!remoteOnly) {
        const res = await apiFetch(
          `/api/workspace/projects/${encodeURIComponent(project.projectId)}`,
          { method: 'DELETE' }
        );

        let body: {
          deleted?: boolean;
          existedLocally?: boolean;
          deletedLocal?: boolean;
          code?: string;
          error?: string;
        } = {};
        try {
          body = (await res.json()) as typeof body;
        } catch {
          body = {};
        }

        if (res.ok) {
          existedLocally = body.existedLocally !== false;
          deletedLocal = body.deletedLocal !== false;
        } else if (res.status === 404 && body.code === 'LOCAL_NOT_FOUND') {
          // Distinguir explícitamente: no existe en el backend local, pero puede existir en Firestore
          existedLocally = false;
          deletedLocal = false;
        } else if (res.status === 403) {
          throw new Error(
            body.error || 'Acceso denegado: este proyecto pertenece a otro usuario.'
          );
        } else {
          throw new Error(
            body.error || `Error eliminando proyecto localmente (HTTP ${res.status}).`
          );
        }
      }

      if (!hasCloud && !existedLocally && !remoteOnly) {
        throw new Error(
          'El proyecto no se encontró en el Workspace local y no hay sesión activa de Firebase.'
        );
      }

      if (hasCloud && onSyncProjectDelete) {
        const syncRes = await onSyncProjectDelete(project.projectId);
        if (!syncRes.ok) {
          if (syncRes.offline || syncRes.queued) {
            await onRefresh(filter);
            await fetchAllProjectRecords();
            onStatusMessage?.(
              deletedLocal
                ? `"${project.name}" eliminado localmente; eliminación en Firebase en cola por falta de conexión`
                : `Eliminación de "${project.name}" en Firebase en cola por falta de conexión`
            );
            return;
          }
          const prefix = deletedLocal
            ? 'Eliminado en el Workspace local, pero falló la eliminación en Firebase (eliminación parcial — puedes reintentar): '
            : 'No se pudo eliminar en Firebase: ';
          await onRefresh(filter);
          await fetchAllProjectRecords();
          throw new Error(`${prefix}${syncRes.error || 'Error desconocido en Firestore.'}`);
        }
      }

      setAllRecords((prev) => prev.filter((p) => p.projectId !== project.projectId));
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(
        remoteOnly || !existedLocally
          ? `Proyecto "${project.name}" eliminado definitivamente de Firebase`
          : hasCloud
            ? `Proyecto "${project.name}" eliminado definitivamente (local y Firebase)`
            : `Proyecto "${project.name}" eliminado definitivamente`
      );
    } catch (err: unknown) {
      await onAlert('Eliminar', err instanceof Error ? err.message : String(err));
    } finally {
      setProjectBusy(project.projectId, false);
    }
  };

  const handleExportZip = async (project: ProjectRecord) => {
    if (isRemoteOnlyProject(project)) {
      await onAlert(
        'Exportar ZIP',
        `"${project.name}" existe únicamente en Firebase y no tiene archivos locales en este backend para exportar.`
      );
      return;
    }
    try {
      onStatusMessage?.(`Generando ZIP de ${project.name}...`);
      const url = await fetchAuthenticatedBlobUrl(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/export`
      );
      const a = document.createElement('a');
      a.href = url;
      a.download = `${project.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'proyecto'}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      onStatusMessage?.(`ZIP exportado: ${project.name}`);
    } catch (err: unknown) {
      await onAlert(
        'Exportar ZIP',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const handleCancelZipImport = async () => {
    zipCancelRequestedRef.current = true;
    const uploadId = activeZipUploadIdRef.current;
    if (uploadId) {
      try {
        await apiFetch(`/api/workspace/projects/import-zip/${encodeURIComponent(uploadId)}`, {
          method: 'DELETE',
        });
      } catch {
        // Ignore network failure while cancelling
      }
    }
    onStatusMessage?.('Cancelando importación ZIP...');
  };

  const handleImportZip = async (file: File) => {
    const CHUNKED_THRESHOLD_BYTES = 8 * 1024 * 1024;
    const defaultName = file.name.replace(/\.zip$/i, '');
    zipCancelRequestedRef.current = false;
    activeZipUploadIdRef.current = null;
    setBusyAction(true);
    setZipImportProgress({
      fileName: file.name,
      phase: 'preparing',
      uploadedBytes: 0,
      totalBytes: file.size,
      chunkIndex: 0,
      totalChunks: 1,
      extractedFiles: 0,
      totalFiles: 0,
      batchIndex: 0,
      totalBatches: 0,
    });

    try {
      let chunkSizeBytes = 4 * 1024 * 1024;
      let maxUploadBytes = 250 * 1024 * 1024;
      try {
        const limRes = await apiFetch('/api/workspace/projects/import-zip/limits');
        if (limRes.ok) {
          const limData = (await limRes.json()) as {
            chunkSizeBytes?: number;
            maxUploadBytes?: number;
          };
          if (typeof limData.chunkSizeBytes === 'number' && limData.chunkSizeBytes >= 64 * 1024) {
            chunkSizeBytes = limData.chunkSizeBytes;
          }
          if (typeof limData.maxUploadBytes === 'number' && limData.maxUploadBytes >= 0) {
            maxUploadBytes = limData.maxUploadBytes;
          }
        }
      } catch {
        // Keep safe defaults below Cloud Run 32 MiB HTTP/1.1 limit
      }

      if (maxUploadBytes > 0 && file.size > maxUploadBytes) {
        throw new Error(
          `El archivo ZIP (${formatBytesCompact(file.size)}) supera el límite configurado del servidor (${formatBytesCompact(maxUploadBytes)}).`
        );
      }

      let importedProject: ProjectRecord;
      let importedReport: ZipImportReportClient | undefined;

      if (file.size > CHUNKED_THRESHOLD_BYTES) {
        const initRes = await apiFetch('/api/workspace/projects/import-zip/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: file.name,
            totalSize: file.size,
            chunkSize: chunkSizeBytes,
            name: defaultName,
          }),
        });
        const initData = await readJsonResponse<{
          uploadId: string;
          chunkSize: number;
          totalChunks: number;
        }>(initRes, 'No se pudo iniciar la subida por fragmentos.');

        const { uploadId, totalChunks } = initData;
        const serverChunkSize = initData.chunkSize || chunkSizeBytes;
        activeZipUploadIdRef.current = uploadId;

        for (let i = 0; i < totalChunks; i += 1) {
          if (zipCancelRequestedRef.current) {
            throw new Error('Importación ZIP cancelada por el usuario.');
          }
          const start = i * serverChunkSize;
          const end = Math.min(file.size, start + serverChunkSize);
          const blob = file.slice(start, end);

          setZipImportProgress({
            fileName: file.name,
            phase: 'uploading',
            uploadedBytes: start,
            totalBytes: file.size,
            chunkIndex: i + 1,
            totalChunks,
            extractedFiles: 0,
            totalFiles: 0,
            batchIndex: 0,
            totalBatches: 0,
            uploadId,
          });

          let uploaded = false;
          let lastErr: unknown;
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            if (zipCancelRequestedRef.current) {
              throw new Error('Importación ZIP cancelada por el usuario.');
            }
            try {
              const form = new FormData();
              form.append('chunkIndex', String(i));
              form.append('chunk', blob, `chunk-${i}.part`);
              const chunkRes = await apiFetch(
                `/api/workspace/projects/import-zip/${encodeURIComponent(uploadId)}/chunk`,
                { method: 'POST', body: form }
              );
              await readJsonResponse(chunkRes, `Error subiendo fragmento ${i + 1}/${totalChunks}.`);
              uploaded = true;
              break;
            } catch (err: unknown) {
              lastErr = err;
              if (attempt < 3) {
                await new Promise<void>((resolve) => setTimeout(resolve, 450 * attempt));
              }
            }
          }
          if (!uploaded) {
            throw lastErr instanceof Error
              ? lastErr
              : new Error(`No se pudo subir el fragmento ${i + 1}/${totalChunks}.`);
          }

          setZipImportProgress((prev) =>
            prev ? { ...prev, uploadedBytes: end, chunkIndex: i + 1 } : prev
          );
        }

        const completeRes = await apiFetch(
          `/api/workspace/projects/import-zip/${encodeURIComponent(uploadId)}/complete`,
          { method: 'POST' }
        );
        await readJsonResponse(completeRes, 'No se pudo iniciar la extracción del ZIP.');

        let completedData: {
          status: string;
          project?: ProjectRecord;
          report?: ZipImportReportClient;
          error?: string;
        } | null = null;

        while (true) {
          if (zipCancelRequestedRef.current) {
            throw new Error('Importación ZIP cancelada por el usuario.');
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 400));
          const statusRes = await apiFetch(
            `/api/workspace/projects/import-zip/${encodeURIComponent(uploadId)}/status`
          );
          const st = await readJsonResponse<{
            status: 'uploading' | 'assembling' | 'extracting' | 'completed' | 'failed' | 'cancelled';
            progress?: {
              phase?: string;
              extractedFiles?: number;
              total?: number;
              batchIndex?: number;
              totalBatches?: number;
            };
            project?: ProjectRecord;
            report?: ZipImportReportClient;
            error?: string;
          }>(statusRes, 'No se pudo consultar el progreso de la importación.');

          setZipImportProgress({
            fileName: file.name,
            phase:
              st.status === 'assembling'
                ? 'assembling'
                : st.progress?.phase === 'finalizing'
                  ? 'finalizing'
                  : 'extracting',
            uploadedBytes: file.size,
            totalBytes: file.size,
            chunkIndex: totalChunks,
            totalChunks,
            extractedFiles: st.progress?.extractedFiles || 0,
            totalFiles: st.progress?.total || 0,
            batchIndex: st.progress?.batchIndex || 0,
            totalBatches: st.progress?.totalBatches || 0,
            uploadId,
          });

          if (st.status === 'completed') {
            completedData = st;
            break;
          }
          if (st.status === 'failed' || st.status === 'cancelled') {
            throw new Error(st.error || 'La importación ZIP no pudo completarse.');
          }
        }

        if (!completedData?.project) {
          throw new Error('El servidor terminó sin devolver el proyecto importado.');
        }
        importedProject = completedData.project;
        importedReport = completedData.report;
      } else {
        setZipImportProgress({
          fileName: file.name,
          phase: 'uploading',
          uploadedBytes: 0,
          totalBytes: file.size,
          chunkIndex: 1,
          totalChunks: 1,
          extractedFiles: 0,
          totalFiles: 0,
          batchIndex: 0,
          totalBatches: 0,
        });
        const form = new FormData();
        form.append('file', file);
        form.append('name', defaultName);
        const res = await apiFetch('/api/workspace/projects/import-zip', {
          method: 'POST',
          body: form,
        });
        const data = await readJsonResponse<{
          project: ProjectRecord;
          report?: ZipImportReportClient;
        }>(res, 'No se pudo importar el ZIP.');
        importedProject = data.project;
        importedReport = data.report;
      }

      const syncRes = onSyncProjectUpsert
        ? await onSyncProjectUpsert(importedProject)
        : undefined;
      await onRefresh(filter);
      await fetchAllProjectRecords();
      setManagedProjectId(importedProject.projectId);
      setScopeTab('active');

      const summary = formatZipImportSummary(
        importedProject.name,
        importedReport,
        formatSyncSuffix(syncRes)
      );
      onStatusMessage?.(summary.statusText);
      if (summary.detailModal) {
        await onAlert('Importación ZIP completada', summary.detailModal);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (zipCancelRequestedRef.current || msg.toLowerCase().includes('cancelada')) {
        onStatusMessage?.('Importación ZIP cancelada.');
      } else {
        await onAlert('Importar ZIP', msg);
      }
    } finally {
      activeZipUploadIdRef.current = null;
      zipCancelRequestedRef.current = false;
      setZipImportProgress(null);
      setBusyAction(false);
      if (zipInputRef.current) zipInputRef.current.value = '';
    }
  };

  const handleCreateSnapshot = async () => {
    if (!managedProject) return;
    if (isRemoteOnlyProject(managedProject)) {
      await onAlert(
        'Versiones',
        'Crear instantáneas de archivos requiere que el proyecto tenga archivos locales en este backend.'
      );
      return;
    }
    const label = await onPrompt(
      'Crear instantánea de versión',
      'Etiqueta para esta versión:',
      `Snapshot manual ${new Date().toLocaleTimeString('es-ES')}`
    );
    if (label === null) return;
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(managedProject.projectId)}/versions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: label.trim() || 'Snapshot manual' }),
        }
      );
      const data = await readJsonResponse<{
        snapshot?: ProjectVersionSnapshot;
        versions?: ProjectVersionSnapshot[];
      }>(res, 'Error creando versión.');
      let syncNote = '';
      if (onSyncProjectVersion && data.snapshot) {
        const nextCount = data.versions?.length || data.snapshot.versionNumber;
        const syncRes = await onSyncProjectVersion(
          data.snapshot,
          nextCount,
          `Snapshot: ${data.snapshot.label}`
        );
        syncNote = syncRes.ok
          ? ' y sincronizada en Firebase'
          : ` (aviso Firebase: ${syncRes.error || 'pendiente'})`;
      }
      await loadManagedDetails(managedProject.projectId, managedProject);
      await fetchAllProjectRecords();
      onStatusMessage?.(`Versión guardada correctamente${syncNote}`);
    } catch (err: unknown) {
      await onAlert('Versiones', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCompareVersions = async () => {
    if (!managedProject || !diffFrom || !diffTo) return;
    if (isRemoteOnlyProject(managedProject)) {
      await onAlert(
        'Diff de versiones',
        'El diff detallado de archivos requiere acceso a los snapshots locales del proyecto.'
      );
      return;
    }
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(managedProject.projectId)}/versions/diff?from=${encodeURIComponent(diffFrom)}&to=${encodeURIComponent(diffTo)}`
      );
      const data = await readJsonResponse<{ diffs?: VersionDiffItem[] }>(
        res,
        'Error calculando diferencias.'
      );
      setVersionDiffs(data.diffs || []);
    } catch (err: unknown) {
      await onAlert('Diff de versiones', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRollbackVersion = async (v: ProjectVersionSnapshot) => {
    if (!managedProject) return;
    if (isRemoteOnlyProject(managedProject)) {
      await onAlert(
        'Rollback',
        'Restaurar archivos a una versión anterior requiere que el proyecto exista localmente en este backend.'
      );
      return;
    }
    const ok = await onConfirm(
      'Restaurar versión del proyecto',
      `¿Restaurar "${managedProject.name}" a v${v.versionNumber} (${v.label})?\n\nMINATO Beta creará automáticamente un respaldo preventivo (pre_rollback) antes de restaurar.`,
      'warning'
    );
    if (!ok) return;
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(managedProject.projectId)}/rollback`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ versionId: v.versionId }),
        }
      );
      await readJsonResponse(res, 'Error restaurando versión.');
      await onRefresh(filter);
      await onRefreshBackups();
      await loadManagedDetails(managedProject.projectId, managedProject);
      await fetchAllProjectRecords();
      onStatusMessage?.(`Proyecto restaurado a v${v.versionNumber} (con snapshot pre_rollback)`);
    } catch (err: unknown) {
      await onAlert('Rollback', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteResearchItem = async (researchId: string) => {
    if (!managedProject) return;
    try {
      const res = await apiFetch(
        `/api/research/projects/${encodeURIComponent(managedProject.projectId)}/research/${encodeURIComponent(researchId)}`,
        { method: 'DELETE' }
      );
      if (!res.ok && res.status !== 404) {
        await readJsonResponse(res, 'Error eliminando investigación.');
      }
      if (onSyncProjectResearchDelete) {
        const syncRes = await onSyncProjectResearchDelete(
          managedProject.projectId,
          researchId
        );
        if (!syncRes.ok) {
          throw new Error(
            syncRes.error || 'No se pudo eliminar la investigación en Firebase.'
          );
        }
      }
      await loadManagedDetails(managedProject.projectId, managedProject);
    } catch (err: unknown) {
      await onAlert('Investigación', err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenFile = async (relPath: string) => {
    try {
      const res = await apiFetch(
        `/api/workspace/file?path=${encodeURIComponent(relPath)}`
      );
      const data = await readJsonResponse<{ content: string }>(
        res,
        'No se pudo abrir.'
      );
      setCurrentFile(relPath);
      setEditorText(data.content);
      setSavedText(data.content);
    } catch (err: unknown) {
      await onAlert(
        'Archivo',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const handleCreateFile = async () => {
    if (!activePath) {
      await onAlert('MINATO Beta', 'Selecciona o crea primero un proyecto.');
      return;
    }
    const rel = await onPrompt(
      'Nuevo archivo',
      'Ruta relativa dentro del proyecto:'
    );
    if (!rel || !rel.trim()) return;
    const cleanRel = rel.trim();
    const ok = await onConfirm(
      'Confirmar creación',
      `¿Crear el archivo?\n\n${cleanRel}`,
      'info'
    );
    if (!ok) return;

    try {
      const approvalToken = await requestServerApproval(
        'workspace_file_create',
        { path: cleanRel, content: '' }
      );
      const res = await apiFetch('/api/workspace/file/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: cleanRel, content: '', approvalToken }),
      });
      await readJsonResponse(res, 'Error creando archivo.');
      setCurrentFile(cleanRel);
      setEditorText('');
      setSavedText('');
      await onRefresh(filter);
    } catch (err: unknown) {
      await onAlert('Error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveFile = async () => {
    if (!currentFile) return;
    const ok = await onConfirm(
      'Confirmar modificación',
      `¿Crear una copia de seguridad y modificar?\n\n${currentFile}`,
      'warning'
    );
    if (!ok) return;

    try {
      const approvalToken = await requestServerApproval(
        'workspace_file_save',
        { path: currentFile, content: editorText }
      );
      const res = await apiFetch('/api/workspace/file/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: currentFile,
          content: editorText,
          approvalToken,
        }),
      });
      const data = await readJsonResponse<{ backup?: string }>(
        res,
        'Error guardando archivo.'
      );
      setSavedText(editorText);
      await onAlert('MINATO Beta', `Archivo guardado.\nBackup:\n${data.backup}`);
      await onRefresh(filter);
      await onRefreshBackups();
    } catch (err: unknown) {
      await onAlert('Error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleGit = async (cmd: string) => {
    if (!activePath) {
      await onAlert('Git', 'Selecciona o crea primero un proyecto.');
      return;
    }
    try {
      const approvalToken = await requestServerApproval('agent_command', {
        command: cmd,
      });
      const res = await apiFetch('/api/agent/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd, approvalToken }),
      });
      const data = await readJsonResponse<{ stdout?: string; stderr?: string }>(
        res,
        'Error git.'
      );
      const out = (data.stdout || data.stderr || '(sin cambios)').trim();
      await onAlert(cmd, out.slice(0, 3500));
    } catch (err: unknown) {
      await onAlert('Git', err instanceof Error ? err.message : String(err));
    }
  };

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const renderNodes = (nodes: TreeNode[], depth = 0): React.ReactNode =>
    nodes.map((node) => {
      if (!node.isFile) {
        const isCollapsed = !filter.trim() && collapsedDirs.has(node.path);
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              style={{ paddingLeft: `${10 + depth * 14}px` }}
              className="group flex w-full items-center gap-1.5 rounded-md border border-transparent py-1.5 pr-2 text-left text-[12.5px] text-slate-300 transition-colors hover:border-sky-400/20 hover:bg-slate-800/50 hover:text-slate-100"
            >
              {isCollapsed ? (
                <ChevronRight size={13} className="shrink-0 text-slate-500 transition-colors group-hover:text-sky-300" />
              ) : (
                <ChevronDown size={13} className="shrink-0 text-slate-500 transition-colors group-hover:text-sky-300" />
              )}
              <FolderTypeIcon name={node.name} path={node.path} expanded={!isCollapsed} size={14} />
              <span className="truncate font-medium">{node.name}</span>
            </button>
            {!isCollapsed && renderNodes(node.children, depth + 1)}
          </div>
        );
      }
      const selected = currentFile === node.path;
      return (
        <button
          key={node.path}
          type="button"
          onClick={() => handleOpenFile(node.path)}
          style={{ paddingLeft: `${26 + depth * 14}px` }}
          className={`flex w-full items-center gap-1.5 rounded-md border py-1.5 pr-2 text-left text-[12.5px] transition-all ${
            selected
              ? 'border-sky-400/35 bg-sky-500/12 font-medium text-slate-100 shadow-[inset_2px_0_0_rgba(56,189,248,0.85),0_0_12px_rgba(56,189,248,0.08)]'
              : 'border-transparent text-slate-300 hover:border-sky-400/18 hover:bg-slate-800/50 hover:text-slate-100'
          }`}
        >
          <FileTypeIcon path={node.path} size={14} />
          <span className="truncate font-mono text-[12px]">{node.name}</span>
        </button>
      );
    });

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      {/* Hidden ZIP import input */}
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleImportZip(f);
        }}
      />
      {/* Hidden per-project ZIP recovery input (preserves exact projectId) */}
      <input
        ref={recoverZipInputRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          const target = recoverZipTargetRef.current;
          if (f && target) void handleRecoverProjectFromZip(target, f);
        }}
      />

      {/* Top Proyectos Hub Sub-bar */}
      <div className="surface-panel flex flex-wrap items-center justify-between gap-3 border-b px-5 py-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setHubView('hub')}
            className={`btn-base py-1.5 text-[12px] ${
              hubView === 'hub' ? 'btn-primary' : ''
            }`}
          >
            <Folder size={13} />
            Proyectos ({allRecords.filter((p) => !p.deletedAt).length})
          </button>
          <button
            type="button"
            onClick={() => setHubView('explorer')}
            className={`btn-base py-1.5 text-[12px] ${
              hubView === 'explorer' ? 'btn-primary' : ''
            }`}
          >
            <Code2 size={13} />
            Explorador y Editor
          </button>
          <button
            type="button"
            onClick={() => {
              if (!managedProjectId && activeProjectId) {
                setManagedProjectId(activeProjectId);
              }
              setHubView('manage');
            }}
            className={`btn-base py-1.5 text-[12px] ${
              hubView === 'manage' ? 'btn-primary' : ''
            }`}
          >
            <History size={13} />
            Administrar y Versiones
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busyAction}
            onClick={() => zipInputRef.current?.click()}
            className="btn-base py-1.5 text-[12px]"
          >
            <Upload size={13} />
            Importar ZIP
          </button>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="btn-base btn-primary py-1.5 text-[12px]"
          >
            <FolderPlus size={13} />
            Nuevo proyecto
          </button>
        </div>
      </div>

      {/* Live ZIP Import Progress Banner */}
      {zipImportProgress && (() => {
        const isUploading =
          zipImportProgress.phase === 'uploading' || zipImportProgress.phase === 'preparing';
        const uploadPct =
          zipImportProgress.totalBytes > 0
            ? Math.min(
                100,
                Math.round((zipImportProgress.uploadedBytes / zipImportProgress.totalBytes) * 100)
              )
            : 0;
        const extractPct =
          zipImportProgress.totalFiles > 0
            ? Math.min(
                100,
                Math.round((zipImportProgress.extractedFiles / zipImportProgress.totalFiles) * 100)
              )
            : 0;
        const displayPct = isUploading
          ? uploadPct
          : zipImportProgress.phase === 'assembling'
            ? 100
            : zipImportProgress.phase === 'finalizing'
              ? 100
              : extractPct;
        const phaseLabel =
          zipImportProgress.phase === 'preparing'
            ? 'Preparando subida...'
            : zipImportProgress.phase === 'uploading'
              ? zipImportProgress.totalChunks > 1
                ? `Subiendo fragmento ${zipImportProgress.chunkIndex}/${zipImportProgress.totalChunks} (${formatBytesCompact(zipImportProgress.uploadedBytes)} / ${formatBytesCompact(zipImportProgress.totalBytes)})`
                : `Subiendo ${formatBytesCompact(zipImportProgress.totalBytes)}...`
              : zipImportProgress.phase === 'assembling'
                ? 'Ensamblando archivo ZIP en el servidor...'
                : zipImportProgress.phase === 'finalizing'
                  ? 'Registrando proyecto y verificando archivos...'
                  : zipImportProgress.totalFiles > 0
                    ? `Extrayendo ${zipImportProgress.extractedFiles}/${zipImportProgress.totalFiles} archivos (lote ${zipImportProgress.batchIndex}/${zipImportProgress.totalBatches})`
                    : 'Analizando entradas del archivo ZIP...';

        return (
          <div className="border-b border-sky-400/25 bg-slate-950/90 px-5 py-2.5 backdrop-blur-md">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2 text-[12px]">
                  <span className="truncate font-medium text-sky-200">
                    {zipImportProgress.fileName} — {phaseLabel}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-sky-300">
                    {displayPct}%
                  </span>
                </div>
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-sky-500 via-cyan-400 to-emerald-400 transition-all duration-300"
                    style={{ width: `${Math.max(4, displayPct)}%` }}
                  />
                </div>
              </div>
              {zipImportProgress.uploadId && (
                <button
                  type="button"
                  onClick={() => void handleCancelZipImport()}
                  className="btn-base py-1 text-[11.5px] text-rose-300 hover:border-rose-400/40 hover:bg-rose-500/15"
                >
                  <X size={12} />
                  Cancelar
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {/* HUB VIEW */}
      {hubView === 'hub' && (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto max-w-6xl space-y-4">
            {/* Search, Scope Tabs & Filters */}
            <div className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {(['active', 'archived', 'trashed'] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setScopeTab(tab)}
                    className={`rounded-md border px-2.5 py-1 text-[12px] font-medium tabular-nums transition-colors ${
                      scopeTab === tab
                        ? 'border-sky-400/40 bg-sky-500/15 text-sky-200'
                        : 'border-transparent text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
                    }`}
                  >
                    {tab === 'active'
                      ? `Activos (${scopeCounts.active})`
                      : tab === 'archived'
                        ? `Archivados (${scopeCounts.archived})`
                        : `Papelera (${scopeCounts.trashed})`}
                  </button>
                ))}
                {syncSnapshot && (
                  <span
                    className={`ml-2 text-[11px] font-medium ${
                      syncSnapshot.status === 'saved'
                        ? 'text-emerald-400'
                        : syncSnapshot.status === 'saving'
                          ? 'text-cyan-300'
                          : syncSnapshot.status === 'offline'
                            ? 'text-amber-300'
                            : syncSnapshot.status === 'pending'
                              ? 'text-indigo-300'
                              : 'text-rose-400'
                    }`}
                  >
                    {syncSnapshot.status === 'saved'
                      ? 'Guardado en Firebase'
                      : syncSnapshot.status === 'saving'
                        ? 'Guardando...'
                        : syncSnapshot.status === 'offline'
                          ? 'Sin conexión'
                          : syncSnapshot.status === 'pending'
                            ? `Pendiente (${syncSnapshot.pendingCount})`
                            : syncSnapshot.conflictDetected
                              ? 'Conflicto detectado'
                              : 'Error al guardar'}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-0 flex-1 sm:flex-none">
                  <Search
                    size={14}
                    className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[#64759B]"
                  />
                  <input
                    type="text"
                    value={projectSearch}
                    onChange={(e) => setProjectSearch(e.target.value)}
                    placeholder="Buscar proyectos o stack..."
                    className="field-input w-full py-2 pl-9 text-[12px] sm:w-56"
                  />
                </div>
                <select
                  value={typeFilter}
                  onChange={(e) =>
                    setTypeFilter(e.target.value as ProjectType | 'all')
                  }
                  aria-label="Filtrar por tipo"
                  className="field-input py-2 text-[12px]"
                >
                  <option value="all">Todos los tipos</option>
                  {PROJECT_TYPES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
                <select
                  value={statusFilter}
                  onChange={(e) =>
                    setStatusFilter(e.target.value as ProjectStatus | 'all')
                  }
                  aria-label="Filtrar por estado"
                  className="field-input py-2 text-[12px]"
                >
                  <option value="all">Todos los estados</option>
                  {PROJECT_STATUSES.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
                <select
                  value={sortBy}
                  onChange={(e) =>
                    setSortBy(e.target.value as 'recent' | 'name' | 'errors')
                  }
                  aria-label="Ordenar proyectos"
                  className="field-input py-2 text-[12px]"
                >
                  <option value="recent">Más recientes</option>
                  <option value="name">Nombre A-Z</option>
                  <option value="errors">Con errores primero</option>
                </select>
              </div>
            </div>

            {recordsLoadError && (
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/35 bg-amber-500/10 px-4 py-2 text-[12px] text-amber-200">
                <span>{recordsLoadError}</span>
                <button
                  type="button"
                  onClick={() => {
                    void fetchAllProjectRecords();
                    void onRefresh(filter);
                  }}
                  className="btn-base px-2.5 py-1 text-[11px] text-amber-100"
                >
                  <RefreshCw size={11} />
                  Reintentar
                </button>
              </div>
            )}

            {scopeTab === 'trashed' && filteredProjects.length > 0 && (
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#A78BFA]/30 bg-[linear-gradient(90deg,rgba(88,28,135,0.22),rgba(14,116,144,0.14))] px-4 py-2.5 text-[12px]">
                <div className="flex flex-wrap items-center gap-2 text-[#E9D5FF]">
                  <span className="font-medium">
                    Papelera: {filteredProjects.length} proyecto(s) visible(s)
                  </span>
                  {selectedTrashProjectIds.size > 0 && (
                    <span className="text-[#7DD3FC]">
                      · {selectedTrashProjectIds.size} seleccionado(s)
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => {
                      const allSelected = filteredProjects.every((p) =>
                        selectedTrashProjectIds.has(p.projectId)
                      );
                      setSelectedTrashProjectIds(
                        allSelected
                          ? new Set()
                          : new Set(filteredProjects.map((p) => p.projectId))
                      );
                    }}
                    className="btn-base px-2.5 py-1 text-[11.5px]"
                  >
                    {filteredProjects.every((p) => selectedTrashProjectIds.has(p.projectId)) ? (
                      <CheckSquare size={12} />
                    ) : (
                      <Square size={12} />
                    )}
                    {filteredProjects.every((p) => selectedTrashProjectIds.has(p.projectId))
                      ? 'Deseleccionar todos'
                      : 'Seleccionar todos'}
                  </button>
                  <button
                    type="button"
                    disabled={busyAction || selectedTrashProjectIds.size === 0}
                    onClick={() => {
                      const targets = filteredProjects.filter((p) =>
                        selectedTrashProjectIds.has(p.projectId)
                      );
                      void handleBulkRestoreProjects(targets);
                    }}
                    className="btn-base btn-primary px-3 py-1 text-[11.5px] disabled:opacity-50"
                  >
                    <RotateCcw size={12} />
                    Restaurar seleccionados ({selectedTrashProjectIds.size})
                  </button>
                  <button
                    type="button"
                    disabled={busyAction || selectedTrashProjectIds.size === 0}
                    onClick={() => {
                      const targets = filteredProjects.filter((p) =>
                        selectedTrashProjectIds.has(p.projectId)
                      );
                      void handleBulkPermanentDeleteProjects(targets);
                    }}
                    className="btn-base border border-rose-400/45 bg-rose-500/15 px-3 py-1 text-[11.5px] text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                  >
                    <Trash2 size={12} />
                    Eliminar permanentemente seleccionados ({selectedTrashProjectIds.size})
                  </button>
                </div>
              </div>
            )}

            {filteredProjects.length === 0 ? (
              <div className="glass-card flex flex-col items-center justify-center rounded-2xl border-dashed p-12 text-center">
                <Folder size={30} className="mb-3 text-[#64759B]" />
                <h3 className="font-display text-[15px] font-semibold text-[#F1F5FF]">
                  {scopeTab === 'active'
                    ? 'No hay proyectos que coincidan'
                    : scopeTab === 'archived'
                      ? 'Sin proyectos archivados'
                      : 'La papelera está vacía'}
                </h3>
                <p className="mt-1 max-w-md text-[12.5px] text-[#98A8CA]">
                  Crea un proyecto estructurado con plantilla, importa un ZIP o ajusta los filtros de búsqueda.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                {filteredProjects.map((proj) => {
                  const isCurrent = activeProjectId
                    ? proj.projectId === activeProjectId
                    : Boolean(activePath) && proj.path === activePath;
                  const isBusy = busyProjectIds.has(proj.projectId);
                  const syncBadge = getSyncBadgeInfo(proj);
                  const storageInfo = getStorageLabel(proj);
                  const remoteOnly = isRemoteOnlyProject(proj);
                  const trashedSelected = selectedTrashProjectIds.has(proj.projectId);
                  const linkedConvCount = conversations.filter(
                    (c) => !c.deletedAt && c.projectId === proj.projectId
                  ).length;
                  const fileCountLabel = remoteOnly
                    ? 'Sin copia local'
                    : typeof proj.fileCount === 'number'
                      ? `${proj.fileCount} archivo(s)${typeof proj.folderCount === 'number' ? ` · ${proj.folderCount} carpeta(s)` : ''}`
                      : 'Archivos locales';
                  const integrityBadge = getIntegrityBadge(proj);
                  const deletedBackupCount = proj.deletedBackupCount || 0;
                  return (
                    <article
                      key={proj.projectId}
                      className={`glass-card flex min-w-0 flex-col justify-between gap-4 rounded-2xl p-5 transition-all ${
                        trashedSelected
                          ? 'ring-1 ring-[#A78BFA]/70'
                          : isCurrent
                            ? 'ring-1 ring-[#00BFFF]/45'
                            : 'hover:border-[#A78BFA]/35'
                      }`}
                    >
                      <div className="min-w-0 space-y-2.5">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              {Boolean(proj.deletedAt) && (
                                <button
                                  type="button"
                                  onClick={() => toggleTrashProjectSelection(proj.projectId)}
                                  aria-label={`Seleccionar ${proj.name}`}
                                  className="text-[#A78BFA] hover:text-[#7DD3FC]"
                                >
                                  {trashedSelected ? (
                                    <CheckSquare size={15} className="text-[#00BFFF]" />
                                  ) : (
                                    <Square size={15} />
                                  )}
                                </button>
                              )}
                              <h3 className="font-display truncate text-[16px] font-semibold text-[#F1F5FF]">
                                {proj.name}
                              </h3>
                              {isCurrent && (
                                <span className="tahoe-chip shrink-0 border border-[#00BFFF]/35 bg-[#00BFFF]/15 text-[10.5px] font-semibold text-[#7DD3FC]">
                                  Activo
                                </span>
                              )}
                              <span
                                title={proj.lastSyncError || syncBadge.label}
                                className={`tahoe-chip shrink-0 border text-[10.5px] ${syncBadge.className}`}
                              >
                                {syncBadge.label}
                              </span>
                              {(() => {
                                const recBadge = getRecoveryOutcomeBadge(proj);
                                if (!recBadge) return null;
                                return (
                                  <span
                                    title={proj.recoveryReport?.message || recBadge.label}
                                    className={`tahoe-chip shrink-0 border text-[10.5px] ${recBadge.className}`}
                                  >
                                    {recBadge.label}
                                  </span>
                                );
                              })()}
                            </div>
                            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11.5px] text-[#98A8CA]">
                              <span className="rounded-md border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] px-2 py-0.5 font-mono text-[10.5px] text-[#A78BFA]">
                                {proj.projectType}
                              </span>
                              <span className="inline-flex items-center gap-1 text-[11px] text-[#CBD5E1]">
                                {storageInfo.isCloud ? (
                                  <Cloud size={11} className="text-[#A78BFA]" />
                                ) : (
                                  <HardDrive size={11} className="text-[#7DD3FC]" />
                                )}
                                {storageInfo.label}
                              </span>
                              {integrityBadge && !remoteOnly && (
                                <span
                                  title={integrityBadge.title}
                                  className={`tahoe-chip shrink-0 border text-[10.5px] ${integrityBadge.className}`}
                                >
                                  {integrityBadge.label}
                                </span>
                              )}
                              <span>· {fileCountLabel}</span>
                              <span>· {proj.status}</span>
                              <span>· v{proj.versionCount || 0}</span>
                              {proj.deletedAt && (
                                <span className="text-rose-200/90">
                                  · Papelera: {formatDateShort(proj.deletedAt)}
                                </span>
                              )}
                              {proj.archived && proj.archivedAt && !proj.deletedAt && (
                                <span className="text-amber-200/90">
                                  · Archivado: {formatDateShort(proj.archivedAt)}
                                </span>
                              )}
                              {linkedConvCount > 0 && (
                                <span>· {linkedConvCount} chat(s)</span>
                              )}
                              {deletedBackupCount > 0 && (
                                <button
                                  type="button"
                                  onClick={() => void handleOpenDeletedFiles(proj)}
                                  className="inline-flex items-center gap-1 rounded border border-[#00BFFF]/35 bg-[#00BFFF]/12 px-1.5 py-0.5 text-[10.5px] font-medium text-[#7DD3FC] hover:bg-[#00BFFF]/22"
                                  title="Ver y recuperar archivos eliminados de este proyecto"
                                >
                                  <Trash2 size={10} />
                                  {deletedBackupCount} eliminado(s)
                                </button>
                              )}
                            </div>
                          </div>

                          <span className="shrink-0 font-mono text-[11px] text-[#64759B]">
                            {formatDateShort(proj.updatedAt)}
                          </span>
                        </div>

                        {(remoteOnly ||
                          proj.recoveryOutcome === 'pending_source_import' ||
                          proj.recoveryOutcome === 'metadata_only' ||
                          proj.recoveryOutcome === 'partial') &&
                          !proj.deletedAt && (
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#A78BFA]/25 bg-[#A78BFA]/10 px-3 py-1.5 text-[11.5px] text-[#DDD6FE]">
                              <span className="min-w-0 flex-1">
                                {proj.recoveryReport?.message ||
                                  (proj.recoveryOutcome === 'partial'
                                    ? 'Recuperación parcial: algunos archivos podrían faltar o tener conflictos.'
                                    : 'Solo metadatos disponibles. Se buscará respaldo real (snapshots, backups o ZIP) antes de inicializar.')}
                              </span>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => triggerRecoverZipForProject(proj)}
                                className="inline-flex shrink-0 items-center gap-1 rounded border border-[#00BFFF]/40 bg-[#00BFFF]/15 px-2 py-0.5 text-[10.5px] font-medium text-[#7DD3FC] hover:bg-[#00BFFF]/25 disabled:opacity-50"
                                title="Restaurar el código fuente original desde un archivo ZIP en este mismo projectId"
                              >
                                <Upload size={10} />
                                Importar ZIP original
                              </button>
                            </div>
                          )}

                        {proj.syncStatus === 'conflict' && (
                          <div className="rounded-lg border border-rose-400/35 bg-rose-500/10 px-3 py-1.5 text-[11.5px] text-rose-200">
                            Conflicto detectado con Firebase. Revisa y sincroniza antes de sobrescribir.
                          </div>
                        )}

                        {proj.description && (
                          <p className="line-clamp-2 text-[12.5px] leading-relaxed text-[#CBD5E1]">
                            {proj.description}
                          </p>
                        )}
                        {proj.goal && (
                          <p className="line-clamp-1 text-[11.5px] text-[#98A8CA]">
                            Objetivo: {proj.goal}
                          </p>
                        )}
                        {proj.techStack.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {proj.techStack.slice(0, 6).map((tag) => (
                              <span
                                key={tag}
                                className="rounded-md border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] px-2 py-0.5 font-mono text-[10.5px] text-[#98A8CA]"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Quick Actions */}
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3.5">
                        {!proj.deletedAt ? (
                          <>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                disabled={isBusy}
                                title={
                                  remoteOnly
                                    ? 'Inicializar workspace editable preservando ID de Firebase y abrir en Live Studio'
                                    : 'Abrir en Live Studio para ver, crear, editar y previsualizar archivos'
                                }
                                onClick={async () => {
                                  if (remoteOnly) {
                                    await handleRecoverProject(proj, 'studio');
                                    return;
                                  }
                                  const activated = await activateProject(proj);
                                  if (activated) await onOpenInLiveStudio?.(proj.path, proj.projectId);
                                }}
                                className={`btn-base px-3 py-1.5 text-[11.5px] disabled:opacity-50 ${
                                  remoteOnly
                                    ? 'border border-[#A78BFA]/45 bg-[#A78BFA]/18 text-[#E9D5FF] hover:bg-[#A78BFA]/28'
                                    : 'btn-primary text-[#F1F5FF]'
                                }`}
                              >
                                <Code2 size={12} />
                                {isBusy && remoteOnly
                                  ? 'Recuperando...'
                                  : remoteOnly
                                    ? 'Recuperar y abrir Studio'
                                    : 'Live Studio'}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                title={
                                  remoteOnly
                                    ? 'Recuperar workspace local para explorar y editar archivos'
                                    : 'Explorar y editar archivos del proyecto'
                                }
                                onClick={async () => {
                                  if (remoteOnly) {
                                    await handleRecoverProject(proj, 'explorer');
                                    return;
                                  }
                                  const activated = await activateProject(proj);
                                  if (activated) setHubView('explorer');
                                }}
                                className="btn-base px-2.5 py-1.5 text-[11.5px] text-[#7DD3FC] disabled:opacity-50"
                              >
                                <Folder size={12} />
                                Ver archivos
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={async () => {
                                  if (remoteOnly) {
                                    const recovered = await handleRecoverProject(proj, 'none');
                                    if (recovered) {
                                      await onOpenInGlobalChat?.(recovered.path, recovered.projectId);
                                    }
                                    return;
                                  }
                                  const activated = await activateProject(proj);
                                  if (activated) await onOpenInGlobalChat?.(proj.path, proj.projectId);
                                }}
                                className="btn-base px-2.5 py-1.5 text-[11.5px] disabled:opacity-50"
                              >
                                <Network size={12} />
                                Chat Global
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleSyncSingleProject(proj)}
                                title="Sincronizar metadatos con Firebase"
                                className="btn-base px-2.5 py-1.5 text-[11.5px] disabled:opacity-50"
                              >
                                <RefreshCw size={12} className={isBusy ? 'animate-spin' : ''} />
                                Sincronizar
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => {
                                  setManagedProjectId(proj.projectId);
                                  setHubView('manage');
                                }}
                                className="btn-base px-2.5 py-1.5 text-[11.5px] disabled:opacity-50"
                              >
                                Administrar
                              </button>
                            </div>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                disabled={isBusy || remoteOnly}
                                onClick={() => handleDuplicateProject(proj)}
                                title={remoteOnly ? 'Duplicar requiere archivos locales' : 'Duplicar proyecto'}
                                className="btn-base btn-ghost p-1.5 text-[#98A8CA] hover:text-[#F1F5FF] disabled:opacity-40"
                              >
                                <Copy size={13} />
                              </button>
                              <button
                                type="button"
                                disabled={isBusy || remoteOnly}
                              onClick={() => handleExportZip(proj)}
                              title={remoteOnly ? 'Exportar ZIP requiere archivos locales' : 'Exportar ZIP'}
                              className="btn-base btn-ghost p-1.5 text-slate-400 hover:text-sky-300 disabled:opacity-40"
                            >
                              <Download size={13} />
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleArchiveToggle(proj)}
                              title={proj.archived ? 'Desarchivar' : 'Archivar'}
                              className="btn-base btn-ghost p-1.5 text-slate-400 hover:text-amber-300 disabled:opacity-40"
                            >
                              <Archive size={13} />
                            </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleTrashProject(proj)}
                                title="Mover a papelera"
                                className="btn-base btn-ghost p-1.5 text-[#98A8CA] hover:text-[#FCA5A5] disabled:opacity-40"
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleRestoreProject(proj)}
                              className="btn-base px-2.5 py-1 text-[11.5px] text-emerald-300 disabled:opacity-50"
                            >
                              <RotateCcw size={12} />
                              Restaurar
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handlePermanentDeleteProject(proj)}
                              className="btn-base btn-danger px-2.5 py-1 text-[11.5px] disabled:opacity-50"
                            >
                              <Trash2 size={12} />
                              {isBusy ? 'Eliminando...' : 'Eliminar definitivo'}
                            </button>
                          </>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* MANAGE / VERSIONS / RESEARCH / ACTIVITY VIEW */}
      {hubView === 'manage' && (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {!managedProject ? (
            <div className="mx-auto max-w-2xl rounded-xl border border-dashed border-slate-800 p-8 text-center text-[13px] text-slate-400">
              Selecciona o crea un proyecto para administrar su historial, versiones, chats e investigaciones.
            </div>
          ) : (
            <div className="mx-auto max-w-5xl space-y-5">
              <div className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-[16px] font-bold text-slate-100">
                      {managedProject.name}
                    </h2>
                    <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-sky-300">
                      {managedProject.projectType}
                    </span>
                    <span className="text-[12px] text-slate-400">
                      {managedProject.status}
                    </span>
                    <span
                      className={`rounded border px-2 py-0.5 text-[10.5px] font-medium ${getSyncBadgeInfo(managedProject).className}`}
                    >
                      {getSyncBadgeInfo(managedProject).label}
                    </span>
                  </div>
                  <p className="mt-0.5 font-mono text-[11.5px] text-slate-500">
                    {managedProject.path || `ID remoto: ${managedProject.projectId}`}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={managedProject.projectId}
                    onChange={(e) => setManagedProjectId(e.target.value)}
                    aria-label="Cambiar proyecto administrado"
                    className="field-input py-1.5 text-[12px]"
                  >
                    {allRecords
                      .filter((p) => !p.deletedAt || p.projectId === managedProject.projectId)
                      .map((p) => (
                        <option key={p.projectId} value={p.projectId}>
                          {p.name}{p.deletedAt ? ' (Papelera)' : ''}
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    onClick={async () => {
                      if (isRemoteOnlyProject(managedProject)) {
                        await onOpenInGlobalChat?.('', managedProject.projectId);
                        return;
                      }
                      const activated = await activateProject(managedProject);
                      if (activated) await onOpenInGlobalChat?.(managedProject.path, managedProject.projectId);
                    }}
                    className="btn-base btn-primary py-1.5 text-[12px]"
                  >
                    <Network size={13} />
                    Chat Global
                  </button>
                  <button
                    type="button"
                    disabled={busyProjectIds.has(managedProject.projectId)}
                    onClick={async () => {
                      if (isRemoteOnlyProject(managedProject)) {
                        await handleRecoverProject(managedProject, 'studio');
                        return;
                      }
                      const activated = await activateProject(managedProject);
                      if (activated) await onOpenInLiveStudio?.(managedProject.path, managedProject.projectId);
                    }}
                    className={`btn-base py-1.5 text-[12px] disabled:opacity-50 ${
                      isRemoteOnlyProject(managedProject)
                        ? 'border border-[#A78BFA]/45 bg-[#A78BFA]/18 text-[#E9D5FF]'
                        : 'text-sky-300'
                    }`}
                  >
                    <Code2 size={13} />
                    {isRemoteOnlyProject(managedProject)
                      ? 'Recuperar y abrir Live Studio'
                      : 'Live Studio'}
                  </button>
                  <button
                    type="button"
                    disabled={busyProjectIds.has(managedProject.projectId)}
                    onClick={() => triggerRecoverZipForProject(managedProject)}
                    className="btn-base py-1.5 text-[12px] text-[#7DD3FC] disabled:opacity-50"
                    title="Importar un archivo ZIP original directamente en este mismo projectId"
                  >
                    <Upload size={13} />
                    Importar ZIP original
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleOpenDeletedFiles(managedProject)}
                    className="btn-base py-1.5 text-[12px] text-[#7DD3FC]"
                  >
                    <Trash2 size={13} />
                    Archivos eliminados ({managedProject.deletedBackupCount || 0})
                  </button>
                  {onOpenProjectMemory && (
                    <button
                      type="button"
                      disabled={isRemoteOnlyProject(managedProject)}
                      onClick={async () => {
                        const activated = await activateProject(managedProject);
                        if (activated) onOpenProjectMemory();
                      }}
                      className="btn-base py-1.5 text-[12px] disabled:opacity-50"
                    >
                      <Brain size={13} />
                      Memoria
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] pb-2">
                {(
                  [
                    { id: 'overview', label: 'Configuración y Metadatos', icon: Edit3 },
                    { id: 'versions', label: `Versiones (${versions.length})`, icon: GitCompare },
                    {
                      id: 'research',
                      label: `Información Universal (${projectResearch.length})`,
                      icon: Globe,
                    },
                    {
                      id: 'chats',
                      label: `Conversaciones (${projectConversations.length})`,
                      icon: MessageSquare,
                    },
                    { id: 'activity', label: 'Panel de Actividad', icon: Activity },
                  ] as const
                ).map((sub) => {
                  const Icon = sub.icon;
                  return (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => setManageSubTab(sub.id)}
                      className={`btn-base py-1.5 text-[12px] ${
                        manageSubTab === sub.id ? 'btn-primary' : ''
                      }`}
                    >
                      <Icon size={13} />
                      {sub.label}
                    </button>
                  );
                })}
              </div>

              {manageSubTab === 'overview' && editMeta && (
                <div className="surface-panel space-y-4 rounded-xl border p-5">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="text-[12px] font-medium text-slate-300">
                        Nombre
                      </label>
                      <input
                        type="text"
                        value={editMeta.name}
                        onChange={(e) =>
                          setEditMeta({ ...editMeta, name: e.target.value })
                        }
                        className="field-input w-full text-[13px]"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <label className="text-[12px] font-medium text-slate-300">
                          Tipo
                        </label>
                        <select
                          value={editMeta.projectType}
                          onChange={(e) =>
                            setEditMeta({
                              ...editMeta,
                              projectType: e.target.value as ProjectType,
                            })
                          }
                          className="field-input w-full text-[12.5px]"
                        >
                          {PROJECT_TYPES.map((t) => (
                            <option key={t.value} value={t.value}>
                              {t.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <label className="text-[12px] font-medium text-slate-300">
                          Estado
                        </label>
                        <select
                          value={editMeta.status}
                          onChange={(e) =>
                            setEditMeta({
                              ...editMeta,
                              status: e.target.value as ProjectStatus,
                            })
                          }
                          className="field-input w-full text-[12.5px]"
                        >
                          {PROJECT_STATUSES.map((s) => (
                            <option key={s} value={s}>
                              {s}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[12px] font-medium text-slate-300">
                      Descripción
                    </label>
                    <textarea
                      rows={2}
                      value={editMeta.description}
                      onChange={(e) =>
                        setEditMeta({ ...editMeta, description: e.target.value })
                      }
                      className="field-input w-full text-[12.5px]"
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="text-[12px] font-medium text-slate-300">
                        Objetivo técnico / producto
                      </label>
                      <input
                        type="text"
                        value={editMeta.goal}
                        onChange={(e) =>
                          setEditMeta({ ...editMeta, goal: e.target.value })
                        }
                        className="field-input w-full text-[12.5px]"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[12px] font-medium text-slate-300">
                        Stack tecnológico (separado por comas)
                      </label>
                      <input
                        type="text"
                        value={editMeta.techStack}
                        onChange={(e) =>
                          setEditMeta({ ...editMeta, techStack: e.target.value })
                        }
                        className="field-input w-full text-[12.5px]"
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[12px] font-medium text-slate-300">
                      Instrucciones personalizadas del proyecto
                    </label>
                    <textarea
                      rows={3}
                      value={editMeta.customInstructions}
                      onChange={(e) =>
                        setEditMeta({
                          ...editMeta,
                          customInstructions: e.target.value,
                        })
                      }
                      placeholder="Reglas arquitectónicas, convenciones o contexto que los agentes deben respetar en este proyecto..."
                      className="field-input w-full text-[12.5px]"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleDuplicateProject(managedProject)}
                        className="btn-base py-1.5 text-[12px]"
                      >
                        <Copy size={13} />
                        Duplicar
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportZip(managedProject)}
                        className="btn-base py-1.5 text-[12px]"
                      >
                        <Download size={13} />
                        Exportar ZIP
                      </button>
                    </div>
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={handleSaveProjectMeta}
                      className="btn-base btn-primary py-1.5 text-[12.5px]"
                    >
                      <Save size={13} />
                      Guardar cambios del proyecto
                    </button>
                  </div>
                </div>
              )}

              {manageSubTab === 'versions' && (
                <div className="space-y-4">
                  <div className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={diffFrom}
                        onChange={(e) => setDiffFrom(e.target.value)}
                        aria-label="Versión base"
                        className="field-input py-1.5 text-[12px]"
                      >
                        <option value="">Base...</option>
                        {versions.map((v) => (
                          <option key={v.versionId} value={v.versionId}>
                            v{v.versionNumber} · {v.label}
                          </option>
                        ))}
                      </select>
                      <span className="text-[12px] text-slate-500">→</span>
                      <select
                        value={diffTo}
                        onChange={(e) => setDiffTo(e.target.value)}
                        aria-label="Versión destino"
                        className="field-input py-1.5 text-[12px]"
                      >
                        <option value="">Destino...</option>
                        {versions.map((v) => (
                          <option key={v.versionId} value={v.versionId}>
                            v{v.versionNumber} · {v.label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={!diffFrom || !diffTo}
                        onClick={handleCompareVersions}
                        className="btn-base py-1.5 text-[12px]"
                      >
                        <GitCompare size={13} />
                        Comparar
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={handleCreateSnapshot}
                      className="btn-base btn-primary py-1.5 text-[12px]"
                    >
                      <Plus size={13} />
                      Crear snapshot manual
                    </button>
                  </div>

                  {versionDiffs && (
                    <div className="surface-panel rounded-xl border p-4">
                      <div className="mb-2 flex items-center justify-between">
                        <h4 className="text-[12.5px] font-semibold text-sky-300">
                          Diferencias entre versiones ({versionDiffs.length} cambio(s))
                        </h4>
                        <button
                          type="button"
                          onClick={() => setVersionDiffs(null)}
                          className="text-[11.5px] text-slate-400 hover:text-slate-200"
                        >
                          Cerrar
                        </button>
                      </div>
                      {versionDiffs.length === 0 ? (
                        <p className="text-[12px] text-slate-400">
                          Sin diferencias de archivos entre estas versiones.
                        </p>
                      ) : (
                        <ul className="space-y-1 font-mono text-[11.5px]">
                          {versionDiffs.map((d) => (
                            <li key={d.path} className="flex items-center gap-2">
                              <span
                                className={
                                  d.status === 'added'
                                    ? 'text-emerald-400'
                                    : d.status === 'removed'
                                      ? 'text-rose-400'
                                      : 'text-amber-300'
                                }
                              >
                                [{d.status}]
                              </span>
                              <span className="text-slate-200">{d.path}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  <div className="space-y-2">
                    {versions.length === 0 ? (
                      <div className="surface-panel rounded-xl border p-6 text-center text-[12.5px] text-slate-400">
                        Sin instantáneas de versión registradas todavía.
                      </div>
                    ) : (
                      versions.map((v) => (
                        <div
                          key={v.versionId}
                          className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-indigo-300">
                                v{v.versionNumber}
                              </span>
                              <span className="font-medium text-slate-100">
                                {v.label}
                              </span>
                              <span className="rounded border border-slate-700 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                                {v.trigger}
                              </span>
                            </div>
                            <div className="mt-1 text-[11.5px] text-slate-400">
                              {v.summary} · {v.fileCount} archivo(s) · {v.actorName} ·{' '}
                              {formatDateShort(v.createdAt)}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRollbackVersion(v)}
                            className="btn-base py-1.5 text-[12px] text-amber-300"
                          >
                            <RotateCcw size={12} />
                            Restaurar versión
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {manageSubTab === 'research' && (
                <div className="space-y-3">
                  {projectResearch.length === 0 ? (
                    <div className="surface-panel rounded-xl border p-8 text-center text-[13px] text-slate-400">
                      No hay investigaciones de Información Universal guardadas en este proyecto. Usa &quot;Guardar en proyecto&quot; desde Chat IA.
                    </div>
                  ) : (
                    projectResearch.map((item) => (
                      <article
                        key={item.id}
                        className="surface-panel space-y-2 rounded-xl border p-4"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <h4 className="text-[13.5px] font-semibold text-sky-300">
                              {item.query}
                            </h4>
                            <div className="mt-0.5 text-[11px] text-slate-400">
                              {formatDateShort(item.createdAt)} · Motores:{' '}
                              {item.enginesUsed.join(', ') || 'universal'} ·{' '}
                              {item.citations.length} fuente(s)
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleDeleteResearchItem(item.id)}
                            className="btn-base btn-ghost p-1 text-slate-400 hover:text-rose-400"
                            title="Eliminar investigación"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                        <p className="line-clamp-4 whitespace-pre-wrap text-[12px] text-slate-300">
                          {item.findingsMarkdown}
                        </p>
                        {item.citations.length > 0 && (
                          <div className="flex flex-wrap gap-2 pt-1">
                            {item.citations.slice(0, 6).map((c) =>
                              /^https?:\/\//i.test(c.url) ? (
                                <a
                                  key={c.id}
                                  href={c.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-0.5 text-[11px] text-sky-300 hover:border-sky-400"
                                >
                                  <span className="max-w-[180px] truncate">
                                    {c.title || c.url}
                                  </span>
                                  <ExternalLink size={10} />
                                </a>
                              ) : null
                            )}
                          </div>
                        )}
                      </article>
                    ))
                  )}
                </div>
              )}

              {manageSubTab === 'chats' && (
                <div className="surface-panel space-y-3 rounded-xl border p-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-[13px] font-semibold text-slate-200">
                      Conversaciones asociadas al proyecto
                    </h4>
                    {onCreateConversationForProject && (
                      <button
                        type="button"
                        onClick={() =>
                          onCreateConversationForProject(managedProject.projectId)
                        }
                        className="btn-base btn-primary py-1.5 text-[12px]"
                      >
                        <Plus size={12} />
                        Nuevo chat en este proyecto
                      </button>
                    )}
                  </div>
                  {projectConversations.length === 0 ? (
                    <p className="text-[12.5px] text-slate-400">
                      Aún no hay conversaciones vinculadas a este proyecto.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {projectConversations.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => onOpenConversation?.(c.id)}
                          className="flex w-full items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3 py-2 text-left text-[12.5px] hover:border-sky-500/40"
                        >
                          <span className="truncate font-medium text-slate-200">
                            {c.title}
                          </span>
                          <span className="shrink-0 font-mono text-[11px] text-slate-400">
                            {c.message_count} msg · {formatDateShort(c.updated_at)}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {manageSubTab === 'activity' && (
                <div className="surface-panel space-y-4 rounded-xl border p-4">
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                      <div className="text-[11px] text-slate-400">Archivos</div>
                      <div className="mt-1 font-mono text-[16px] font-bold text-slate-100">
                        {activitySummary?.fileCount ?? files.length}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                      <div className="text-[11px] text-slate-400">Versiones</div>
                      <div className="mt-1 font-mono text-[16px] font-bold text-sky-300">
                        {activitySummary?.versionCount ?? versions.length}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                      <div className="text-[11px] text-slate-400">Errores</div>
                      <div className="mt-1 font-mono text-[16px] font-bold text-amber-300">
                        {activitySummary?.errorCount ?? managedProject.errorCount}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                      <div className="text-[11px] text-slate-400">Último guardado</div>
                      <div className="mt-1 font-mono text-[11.5px] text-slate-200">
                        {formatDateShort(
                          activitySummary?.lastSavedAt || managedProject.lastSavedAt
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="space-y-1 font-mono text-[11.5px] text-slate-400">
                    {(activitySummary?.recentOperations || operations).map((op, i) => (
                      <div key={i} className="truncate">
                        <span className="text-slate-500">{op.timestamp}</span> ·{' '}
                        <span className="text-slate-200">{op.action}</span> ·{' '}
                        {op.target} · {op.detail}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* EXPLORER & CODE EDITOR VIEW */}
      {hubView === 'explorer' && (
        <div className="flex min-h-0 flex-1">
          {/* Left Explorer */}
          <aside className="surface-panel flex w-72 shrink-0 flex-col border-r">
            <div className="space-y-2.5 border-b border-slate-800/80 p-3.5">
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-semibold text-slate-300">
                  Explorador de proyecto
                </span>
                <button
                  type="button"
                  onClick={() => setCreateOpen(true)}
                  title="Nuevo proyecto"
                  aria-label="Nuevo proyecto"
                  className="btn-base btn-ghost p-1.5 text-sky-400"
                >
                  <FolderPlus size={14} />
                </button>
              </div>

              <select
                value={activePath}
                onChange={(e) => handleSelectProject(e.target.value)}
                aria-label="Seleccionar proyecto autorizado"
                className="field-input w-full py-1.5 text-[12.5px]"
              >
                {projects.length === 0 ? (
                  <option value="">Ningún proyecto activo</option>
                ) : (
                  projects.map((p) => (
                    <option key={p.path} value={p.path}>
                      {p.name}
                    </option>
                  ))
                )}
              </select>

              <input
                type="text"
                value={filter}
                onChange={(e) => handleFilterChange(e.target.value)}
                placeholder="Filtrar archivos..."
                className="field-input w-full py-1.5 text-[12.5px]"
              />
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {tree.length === 0 ? (
                <p className="p-3 text-[12.5px] text-slate-500">Sin archivos.</p>
              ) : (
                renderNodes(tree)
              )}
            </div>

            <div className="space-y-2 border-t border-slate-800/80 p-3">
              <button
                type="button"
                onClick={handleCreateFile}
                className="btn-base w-full py-1.5 text-[12px]"
              >
                <Plus size={13} />
                Nuevo archivo
              </button>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => handleGit('git status')}
                  className="btn-base min-w-0 justify-center px-2.5 py-1.5 text-[12px]"
                >
                  <GitBranch size={12} className="shrink-0" />
                  <span className="truncate">Git status</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleGit('git diff')}
                  className="btn-base min-w-0 justify-center px-2.5 py-1.5 text-[12px]"
                >
                  <GitBranch size={12} className="shrink-0" />
                  <span className="truncate">Git diff</span>
                </button>
              </div>
            </div>
          </aside>

          {/* Right Code Editor + Operations Log */}
          <div className="surface-canvas flex min-w-0 flex-1 flex-col">
            <div className="surface-panel flex min-h-12 flex-wrap items-center justify-between gap-3 border-b px-5 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                {currentFile && <FileTypeIcon path={currentFile} size={15} />}
                <span className="truncate font-mono text-[13px] font-medium text-sky-300">
                  {currentFile || 'Sin archivo abierto'}
                </span>
                {isDirty && (
                  <>
                    <span className="text-slate-600" aria-hidden="true">
                      ·
                    </span>
                    <span className="shrink-0 text-[12px] font-medium text-amber-400">
                      Sin guardar
                    </span>
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onOpenProjectMemory && (
                  <button
                    type="button"
                    onClick={onOpenProjectMemory}
                    className="btn-base py-1.5 text-[12px] text-sky-300"
                  >
                    <Brain size={13} />
                    Memoria proyecto
                  </button>
                )}
                {onOpenRepos && (
                  <button
                    type="button"
                    onClick={onOpenRepos}
                    className="btn-base py-1.5 text-[12px]"
                  >
                    <FolderGit2 size={13} />
                    Repositorios
                  </button>
                )}
                <button
                  type="button"
                  disabled={!editorText.trim()}
                  onClick={() =>
                    onSendSelectionToChat(
                      currentFile || 'fragmento',
                      editorText.trim()
                    )
                  }
                  className="btn-base py-1.5 text-[12px]"
                >
                  <SendToBack size={13} />
                  Enviar al chat
                </button>
                <button
                  type="button"
                  disabled={!currentFile}
                  onClick={handleSaveFile}
                  className="btn-base btn-primary py-1.5 text-[12px]"
                >
                  <Save size={13} />
                  Guardar cambios
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-[3] p-4">
              {currentFile ? (
                <textarea
                  value={editorText}
                  onChange={(e) => setEditorText(e.target.value)}
                  spellCheck={false}
                  className="field-input h-full w-full resize-none bg-[#070a11] p-4 font-mono text-[13px] leading-relaxed [tab-size:2]"
                />
              ) : (
                <div className="flex h-full flex-col items-center justify-center rounded-lg border border-dashed border-slate-800/80 bg-[#070a11]/60 px-6 text-center">
                  <FileCode2 size={24} className="mb-3 text-slate-600" />
                  <h3 className="text-[14px] font-semibold text-slate-300">
                    Ningún archivo abierto
                  </h3>
                  <p className="mt-1.5 max-w-sm text-[13px] text-slate-500">
                    Selecciona cualquier archivo del explorador lateral para inspeccionarlo, editarlo o enviarlo al chat.
                  </p>
                </div>
              )}
            </div>

            <div className="surface-panel border-t px-5 py-3">
              <div className="mb-1.5 text-[12px] font-semibold text-slate-400">
                Registro de operaciones
              </div>
              <div className="h-24 overflow-y-auto font-mono text-[11.5px] leading-relaxed text-slate-400">
                {operations.length === 0 ? (
                  <span className="text-slate-600">
                    Sin operaciones registradas.
                  </span>
                ) : (
                  operations.map((op, i) => (
                    <div key={i} className="truncate">
                      <span className="tabular-nums text-slate-500">
                        {op.timestamp}
                      </span>{' '}
                      · <span className="text-slate-300">{op.action}</span> ·{' '}
                      {op.target} · {op.detail}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* STRUCTURED PROJECT CREATION MODAL */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={handleCreateStructuredProject}
            className="surface-panel w-full max-w-lg space-y-4 rounded-xl border border-slate-700 p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] pb-3">
              <h3 className="text-[15px] font-bold text-slate-100">
                Crear nuevo proyecto en MINATO Beta
              </h3>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="btn-base btn-ghost p-1 text-slate-400"
              >
                <X size={15} />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Nombre del proyecto *
                </label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="mi-app-minato"
                  className="field-input w-full text-[13px]"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Plantilla / Tipo
                </label>
                <select
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as ProjectType)}
                  className="field-input w-full text-[12.5px]"
                >
                  {PROJECT_TYPES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-medium text-slate-300">
                Descripción
              </label>
              <input
                type="text"
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="Resumen breve de lo que construirá este proyecto"
                className="field-input w-full text-[12.5px]"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Objetivo
                </label>
                <input
                  type="text"
                  value={newGoal}
                  onChange={(e) => setNewGoal(e.target.value)}
                  placeholder="MVP funcional listo para preview"
                  className="field-input w-full text-[12.5px]"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Stack tecnológico
                </label>
                <input
                  type="text"
                  value={newStack}
                  onChange={(e) => setNewStack(e.target.value)}
                  placeholder="TypeScript, React, Express"
                  className="field-input w-full text-[12.5px]"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-medium text-slate-300">
                Instrucciones personalizadas (opcional)
              </label>
              <textarea
                rows={2}
                value={newInstructions}
                onChange={(e) => setNewInstructions(e.target.value)}
                placeholder="Convenciones de código, arquitectura o restricciones para los agentes"
                className="field-input w-full text-[12.5px]"
              />
            </div>

            <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] pt-3">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="btn-base py-1.5 text-[12px]"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={creating}
                className="btn-base btn-primary py-1.5 text-[12.5px]"
              >
                <FolderPlus size={13} />
                {creating ? 'Creando...' : 'Crear y activar'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* DELETED FILES RECOVERY MODAL */}
      {deletedFilesModalProject && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#03050d]/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Recuperar archivos eliminados"
        >
          <div className="glass-card flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[#A78BFA]/35 shadow-2xl">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-4">
              <div>
                <h3 className="font-display text-[15px] font-semibold text-[#F1F5FF]">
                  Archivos eliminados recuperables — {deletedFilesModalProject.name}
                </h3>
                <p className="mt-0.5 text-[12px] text-[#98A8CA]">
                  {deletedFilesLoading
                    ? 'Consultando respaldos before-delete...'
                    : `${deletedFilesList.length} archivo(s) encontrado(s) · Ningún respaldo se elimina al restaurar`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDeletedFilesModalProject(null)}
                className="btn-base btn-ghost p-1.5 text-[#98A8CA] hover:text-[#F1F5FF]"
                aria-label="Cerrar modal"
              >
                <X size={16} />
              </button>
            </div>

            {deletedFilesError && (
              <div className="border-b border-amber-400/25 bg-amber-500/10 px-5 py-2.5 text-[12px] text-amber-200">
                {deletedFilesError}
              </div>
            )}

            {deletedFilesList.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[rgba(8,12,26,0.55)] px-5 py-2.5">
                <button
                  type="button"
                  disabled={restoringDeletedFiles}
                  onClick={() => {
                    const allSelected = deletedFilesList.every((f) =>
                      selectedDeletedFileIds.has(f.id)
                    );
                    setSelectedDeletedFileIds(
                      allSelected
                        ? new Set()
                        : new Set(deletedFilesList.map((f) => f.id))
                    );
                  }}
                  className="btn-base px-2.5 py-1 text-[11.5px]"
                >
                  {deletedFilesList.every((f) => selectedDeletedFileIds.has(f.id)) ? (
                    <CheckSquare size={12} />
                  ) : (
                    <Square size={12} />
                  )}
                  {deletedFilesList.every((f) => selectedDeletedFileIds.has(f.id))
                    ? 'Deseleccionar todos'
                    : 'Seleccionar todos'}
                </button>
                <button
                  type="button"
                  disabled={restoringDeletedFiles || selectedDeletedFileIds.size === 0}
                  onClick={() =>
                    void handleRestoreDeletedFiles(Array.from(selectedDeletedFileIds))
                  }
                  className="btn-base btn-primary px-3 py-1 text-[11.5px] disabled:opacity-50"
                >
                  <RotateCcw size={12} />
                  {restoringDeletedFiles
                    ? 'Recuperando...'
                    : `Restaurar seleccionados (${selectedDeletedFileIds.size})`}
                </button>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
              {deletedFilesLoading ? (
                <div className="py-12 text-center text-[12.5px] text-[#98A8CA]">
                  Cargando respaldos de archivos eliminados...
                </div>
              ) : deletedFilesList.length === 0 ? (
                <div className="py-12 text-center text-[12.5px] text-[#98A8CA]">
                  No se encontraron archivos con respaldo before-delete en este proyecto.
                </div>
              ) : (
                <div className="divide-y divide-slate-800/60">
                  {deletedFilesList.map((entry) => {
                    const checked = selectedDeletedFileIds.has(entry.id);
                    return (
                      <div
                        key={entry.id}
                        onClick={() => {
                          setSelectedDeletedFileIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(entry.id)) next.delete(entry.id);
                            else next.add(entry.id);
                            return next;
                          });
                        }}
                        className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg px-2.5 py-2.5 transition-colors ${
                          checked ? 'bg-[#A78BFA]/15' : 'hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          {checked ? (
                            <CheckSquare size={14} className="shrink-0 text-[#00BFFF]" />
                          ) : (
                            <Square size={14} className="shrink-0 text-slate-500" />
                          )}
                          <div className="min-w-0">
                            <p className="truncate font-mono text-[12.5px] text-[#7DD3FC]">
                              {entry.relative_path}
                            </p>
                            <p className="font-mono text-[10.5px] text-[#64759B]">
                              {entry.timestamp} · {entry.size.toLocaleString('es-ES')} B
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={restoringDeletedFiles}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleRestoreDeletedFiles([entry.id]);
                          }}
                          className="btn-base shrink-0 px-2.5 py-1 text-[11px] text-[#7DD3FC] disabled:opacity-50"
                        >
                          <RotateCcw size={11} />
                          Recuperar
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end border-t border-[var(--border-hairline)] px-5 py-3">
              <button
                type="button"
                onClick={() => setDeletedFilesModalProject(null)}
                className="btn-base py-1.5 text-[12px]"
              >
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
