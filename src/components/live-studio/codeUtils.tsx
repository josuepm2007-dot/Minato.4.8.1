import React from 'react';
import { History, RotateCcw, X } from 'lucide-react';
import type { BackupEntry, WorkspaceFile } from '../../types';

export interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  file?: WorkspaceFile;
  children: TreeNode[];
}

export function buildFileTree(files: WorkspaceFile[]): TreeNode[] {
  const root: TreeNode[] = [];
  const dirMap = new Map<string, TreeNode>();

  const ensureDir = (dirPath: string): TreeNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split('/');
    const name = parts[parts.length - 1];
    const node: TreeNode = {
      name,
      path: dirPath,
      isDir: true,
      children: [],
    };
    dirMap.set(dirPath, node);
    if (parts.length === 1) {
      root.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join('/'));
      parent.children.push(node);
    }
    return node;
  };

  for (const file of files) {
    const cleanPath = file.path.replace(/^\/+/, '');
    const parts = cleanPath.split('/');
    const node: TreeNode = {
      name: parts[parts.length - 1],
      path: cleanPath,
      isDir: false,
      file,
      children: [],
    };
    if (parts.length === 1) {
      root.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join('/'));
      parent.children.push(node);
    }
  }

  const sortNodes = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) {
      if (n.isDir) sortNodes(n.children);
    }
  };
  sortNodes(root);
  return root;
}

export function detectLanguageLabel(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
    case 'ts':
      return 'TypeScript';
    case 'tsx':
      return 'TSX';
    case 'js':
    case 'mjs':
      return 'JavaScript';
    case 'jsx':
      return 'JSX';
    case 'html':
    case 'htm':
      return 'HTML';
    case 'css':
      return 'CSS';
    case 'json':
      return 'JSON';
    case 'py':
      return 'Python';
    case 'md':
      return 'Markdown';
    default:
      return ext ? ext.toUpperCase() : 'Texto';
  }
}

export function highlightLineTokens(
  line: string,
  lang: string
): React.ReactNode {
  if (!line) return ' ';
  const trimmed = line.trimStart();
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('<!--')
  ) {
    return <span className="text-slate-500 italic">{line}</span>;
  }

  const tokenRegex =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:import|export|from|const|let|var|function|async|await|return|if|else|for|while|class|interface|type|extends|implements|new|try|catch|throw|def|class|elif|pass|True|False|None|true|false|null|undefined)\b|\b\d+(?:\.\d+)?\b|<\/?[A-Za-z][A-Za-z0-9.-]*|\b[A-Za-z_][A-Za-z0-9_]*(?=\())/g;

  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const tok = match[0];
    let cls = 'text-slate-200';
    if (
      tok.startsWith('"') ||
      tok.startsWith("'") ||
      tok.startsWith('`')
    ) {
      cls = 'text-emerald-300';
    } else if (tok.startsWith('<')) {
      cls = 'text-sky-300';
    } else if (/^\d/.test(tok)) {
      cls = 'text-amber-300';
    } else if (
      /^(import|export|from|const|let|var|function|async|await|return|if|else|for|while|class|interface|type|extends|implements|new|try|catch|throw|def|elif|pass)$/.test(
        tok
      )
    ) {
      cls = 'text-indigo-300 font-medium';
    } else if (/^(True|False|None|true|false|null|undefined)$/.test(tok)) {
      cls = 'text-amber-200';
    } else {
      cls = lang === 'JSON' ? 'text-sky-300' : 'text-cyan-300';
    }
    parts.push(
      <span key={key++} className={cls}>
        {tok}
      </span>
    );
    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }
  return parts;
}

interface DiffBackupModalProps {
  open: boolean;
  filePath: string;
  backups: BackupEntry[];
  selectedBackupId: string;
  diffLoading: boolean;
  diffPatch: string;
  onSelectBackup: (backupId: string) => void;
  onRestoreBackup: () => void;
  onClose: () => void;
}

export function DiffBackupModal({
  open,
  filePath,
  backups,
  selectedBackupId,
  diffLoading,
  diffPatch,
  onSelectBackup,
  onRestoreBackup,
  onClose,
}: DiffBackupModalProps) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="surface-panel flex max-h-[86vh] w-full max-w-4xl flex-col rounded-xl border shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
          <div className="flex items-center gap-2">
            <History size={15} className="text-sky-400" />
            <span className="text-[13.5px] font-semibold text-slate-100">
              Comparar historial de respaldos: {filePath}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-4 py-2.5">
          <select
            value={selectedBackupId}
            onChange={(e) => onSelectBackup(e.target.value)}
            className="field-input max-w-md py-1 text-[12px]"
          >
            {backups.map((b) => (
              <option key={b.id} value={b.id}>
                {b.timestamp} ({b.size} bytes)
              </option>
            ))}
          </select>

          <button
            type="button"
            disabled={!selectedBackupId || diffLoading}
            onClick={onRestoreBackup}
            className="btn-base btn-primary py-1 text-[12px]"
          >
            <RotateCcw size={13} />
            Restaurar esta versión
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto bg-[#060911] p-4 font-mono text-[11.5px] leading-relaxed">
          {diffLoading ? (
            <div className="text-slate-400">Calculando diff...</div>
          ) : (
            diffPatch.split('\n').map((line, i) => (
              <div
                key={i}
                className={
                  line.startsWith('+') && !line.startsWith('+++')
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : line.startsWith('-') && !line.startsWith('---')
                      ? 'bg-rose-500/15 text-rose-300'
                      : line.startsWith('@@')
                        ? 'text-sky-400'
                        : 'text-slate-300'
                }
              >
                {line || ' '}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
