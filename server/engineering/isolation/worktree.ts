import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorktreeMode, WorktreeSession } from '../types.ts';

const execFileAsync = promisify(execFile);

export interface GitAvailabilityResult {
  available: boolean;
  mode: WorktreeMode;
  branch?: string;
  dirty?: boolean;
  reason: string;
}

export class WorkspaceIsolationManager {
  async inspectGitAvailability(projectPath: string): Promise<GitAvailabilityResult> {
    const resolved = path.resolve(projectPath);
    if (!fs.existsSync(resolved)) {
      return {
        available: false,
        mode: 'unavailable_no_git',
        reason: 'La ruta del proyecto no existe.',
      };
    }

    try {
      const { stdout } = await execFileAsync(
        'git',
        ['rev-parse', '--is-inside-work-tree'],
        { cwd: resolved, timeout: 4_000 }
      );
      if (stdout.trim() !== 'true') {
        return {
          available: false,
          mode: 'unavailable_no_git',
          reason: 'El proyecto no está dentro de un repositorio Git.',
        };
      }
    } catch {
      return {
        available: false,
        mode: 'unavailable_no_git',
        reason: 'No se detectó repositorio .git válido en el proyecto; el aislamiento por worktree no está disponible.',
      };
    }

    let branch = 'HEAD';
    let dirty = false;
    try {
      const { stdout: bOut } = await execFileAsync(
        'git',
        ['rev-parse', '--abbrev-ref', 'HEAD'],
        { cwd: resolved, timeout: 4_000 }
      );
      branch = bOut.trim() || 'HEAD';
      const { stdout: statusOut } = await execFileAsync(
        'git',
        ['status', '--porcelain'],
        { cwd: resolved, timeout: 4_000 }
      );
      dirty = statusOut
        .split(/\r?\n/)
        .some((l) => {
          const entry = l.slice(3).trim();
          return Boolean(l.trim()) && !entry.startsWith('.minato-worktrees');
        });
    } catch {
      // keep defaults
    }

    return {
      available: true,
      mode: 'git_worktree',
      branch,
      dirty,
      reason: `Repositorio Git válido detectado en rama "${branch}"${dirty ? ' (con cambios locales sin confirmar)' : ''}.`,
    };
  }

  async listWorktrees(projectPath: string): Promise<{
    availability: GitAvailabilityResult;
    worktrees: Array<WorktreeSession & { path: string; branch: string; head: string }>;
  }> {
    const resolvedProject = path.resolve(projectPath);
    const availability = await this.inspectGitAvailability(resolvedProject);
    if (!availability.available) {
      return { availability, worktrees: [] };
    }

    try {
      const { stdout } = await execFileAsync(
        'git',
        ['worktree', 'list', '--porcelain'],
        { cwd: resolvedProject, timeout: 5_000 }
      );
      const entries: Array<WorktreeSession & { path: string; branch: string; head: string }> = [];
      let current: { path?: string; branch?: string; head?: string } = {};
      const pushEntry = async () => {
        if (!current.path) return;
        const cleanBranch = (current.branch || 'detached').replace(/^refs\/heads\//, '');
        const isMain = path.resolve(current.path) === path.resolve(resolvedProject);
        let dirty = false;
        try {
          const { stdout: st } = await execFileAsync(
            'git',
            ['status', '--porcelain'],
            { cwd: current.path, timeout: 4_000 }
          );
          dirty = st
            .split(/\r?\n/)
            .some((l) => {
              const entry = l.slice(3).trim();
              return Boolean(l.trim()) && !entry.startsWith('.minato-worktrees');
            });
        } catch {
          dirty = false;
        }
        entries.push({
          id: `wt-${crypto.createHash('sha1').update(current.path).digest('hex').slice(0, 8)}`,
          projectPath: resolvedProject,
          worktreePath: current.path,
          path: current.path,
          branchName: cleanBranch,
          branch: cleanBranch,
          baseBranch: availability.branch || 'HEAD',
          head: current.head || '',
          status: 'active',
          mode: 'git_worktree',
          createdAt: new Date().toISOString(),
          note: isMain
            ? `Workspace principal (${cleanBranch})${dirty ? ' · cambios locales sin confirmar' : ''}`
            : `Worktree aislado (${cleanBranch})${dirty ? ' · con cambios locales' : ''}`,
          isMain,
          dirty,
        });
      };

      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) {
          await pushEntry();
          current = {};
          continue;
        }
        if (line.startsWith('worktree ')) current.path = line.slice(9).trim();
        else if (line.startsWith('HEAD ')) current.head = line.slice(5).trim();
        else if (line.startsWith('branch ')) current.branch = line.slice(7).trim();
      }
      await pushEntry();
      return { availability, worktrees: entries };
    } catch {
      return { availability, worktrees: [] };
    }
  }

  async createIsolatedWorktree(
    projectPath: string,
    taskLabel = 'task'
  ): Promise<WorktreeSession> {
    const resolved = path.resolve(projectPath);
    const availability = await this.inspectGitAvailability(resolved);
    if (!availability.available) {
      return {
        id: `wt-${crypto.randomUUID().slice(0, 8)}`,
        projectPath: resolved,
        worktreePath: '',
        branchName: '',
        baseBranch: '',
        status: 'unavailable',
        mode: 'unavailable_no_git',
        createdAt: new Date().toISOString(),
        note: availability.reason,
      };
    }

    const safeSlug =
      taskLabel.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 24) || 'task';
    const stamp = Date.now().toString(36);
    const worktreesDir = path.join(resolved, '.minato-worktrees');
    fs.mkdirSync(worktreesDir, { recursive: true });
    try {
      const excludeFile = path.join(resolved, '.git', 'info', 'exclude');
      if (fs.existsSync(path.dirname(excludeFile))) {
        const currentExclude = fs.existsSync(excludeFile)
          ? fs.readFileSync(excludeFile, 'utf-8')
          : '';
        if (!currentExclude.includes('.minato-worktrees')) {
          fs.appendFileSync(
            excludeFile,
            `${currentExclude.endsWith('\n') || currentExclude === '' ? '' : '\n'}.minato-worktrees/\n`,
            'utf-8'
          );
        }
      }
    } catch {
      // non-fatal if .git is a worktree file or read-only
    }
    const worktreePath = path.join(worktreesDir, `${safeSlug}-${stamp}`);
    const branchName = `minato/${safeSlug}-${stamp}`;

    await execFileAsync(
      'git',
      ['worktree', 'add', '-b', branchName, worktreePath],
      { cwd: resolved, timeout: 15_000 }
    );

    return {
      id: `wt-${crypto.randomUUID().slice(0, 8)}`,
      projectPath: resolved,
      worktreePath,
      branchName,
      baseBranch: availability.branch || 'HEAD',
      status: 'active',
      mode: 'git_worktree',
      createdAt: new Date().toISOString(),
      note: `Worktree real creado en ${worktreePath} sobre rama ${branchName}.`,
      isMain: false,
      dirty: false,
    };
  }

  async diffWorktree(
    projectPath: string,
    worktreePath: string
  ): Promise<{
    branchName: string;
    statusOutput: string;
    diff: string;
    filesChanged: string[];
    changedFiles: string[];
    aheadCommits: number;
    hasChanges: boolean;
  }> {
    const resolvedProject = path.resolve(projectPath);
    const allowedParent = path.resolve(resolvedProject, '.minato-worktrees');
    const resolvedTarget = path.resolve(worktreePath);
    if (!resolvedTarget.startsWith(allowedParent + path.sep)) {
      throw new Error(
        'Solo se pueden inspeccionar worktrees creados dentro de .minato-worktrees/.'
      );
    }

    const { stdout: branchOut } = await execFileAsync(
      'git',
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      { cwd: resolvedTarget, timeout: 5_000 }
    );
    const branchName = branchOut.trim();
    const { stdout: statusOut } = await execFileAsync(
      'git',
      ['status', '--porcelain'],
      { cwd: resolvedTarget, timeout: 5_000 }
    );
    const { stdout: diffUnstaged } = await execFileAsync(
      'git',
      ['diff'],
      { cwd: resolvedTarget, timeout: 10_000 }
    );
    const baseBranchRes = await this.inspectGitAvailability(resolvedProject);
    let diffCommitted = '';
    let committedNames: string[] = [];
    let aheadCommits = 0;
    if (baseBranchRes.branch && branchName) {
      try {
        const [{ stdout: diffOut }, { stdout: namesOut }, { stdout: countOut }] =
          await Promise.all([
            execFileAsync(
              'git',
              ['diff', `${baseBranchRes.branch}..${branchName}`],
              { cwd: resolvedProject, timeout: 10_000 }
            ),
            execFileAsync(
              'git',
              ['diff', '--name-only', `${baseBranchRes.branch}..${branchName}`],
              { cwd: resolvedProject, timeout: 10_000 }
            ),
            execFileAsync(
              'git',
              ['rev-list', '--count', `${baseBranchRes.branch}..${branchName}`],
              { cwd: resolvedProject, timeout: 5_000 }
            ),
          ]);
        diffCommitted = diffOut;
        committedNames = namesOut
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        aheadCommits = Number(countOut.trim()) || 0;
      } catch {
        diffCommitted = '';
      }
    }

    const unstagedNames = statusOut
      .split(/\r?\n/)
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
    const changedFiles = Array.from(new Set([...committedNames, ...unstagedNames]));
    const combinedDiff = [diffCommitted.trim(), diffUnstaged.trim()]
      .filter(Boolean)
      .join('\n\n');

    return {
      branchName,
      statusOutput: statusOut.trim(),
      diff: combinedDiff,
      filesChanged: changedFiles,
      changedFiles,
      aheadCommits,
      hasChanges: combinedDiff.length > 0 || changedFiles.length > 0 || aheadCommits > 0,
    };
  }

  async mergeWorktree(
    projectPath: string,
    worktreePath: string,
    approved = false,
    commitMessage = 'Minato isolated worktree changes'
  ): Promise<{
    merged: boolean;
    branchName: string;
    targetBranch: string;
    message: string;
  }> {
    if (!approved) {
      throw new Error('La fusión de un worktree aislado requiere aprobación explícita.');
    }
    const resolvedProject = path.resolve(projectPath);
    const allowedParent = path.resolve(resolvedProject, '.minato-worktrees');
    const resolvedTarget = path.resolve(worktreePath);
    if (!resolvedTarget.startsWith(allowedParent + path.sep)) {
      throw new Error(
        'Solo se pueden fusionar worktrees creados dentro de .minato-worktrees/.'
      );
    }

    const availability = await this.inspectGitAvailability(resolvedProject);
    if (!availability.available || !availability.branch) {
      throw new Error(availability.reason);
    }
    if (availability.dirty) {
      throw new Error(
        'El workspace principal tiene cambios locales sin confirmar; resuélvelos antes de fusionar para evitar pérdida de datos.'
      );
    }

    const { stdout: branchOut } = await execFileAsync(
      'git',
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      { cwd: resolvedTarget, timeout: 5_000 }
    );
    const branchName = branchOut.trim();

    // Commit any staged/unstaged changes inside the isolated worktree first
    const { stdout: wtStatus } = await execFileAsync(
      'git',
      ['status', '--porcelain'],
      { cwd: resolvedTarget, timeout: 5_000 }
    );
    if (wtStatus.trim().length > 0) {
      await execFileAsync('git', ['add', '-A'], { cwd: resolvedTarget, timeout: 10_000 });
      await execFileAsync(
        'git',
        [
          '-c',
          'user.name=Minato Engineering',
          '-c',
          'user.email=engineering@minato.local',
          'commit',
          '-m',
          commitMessage,
        ],
        { cwd: resolvedTarget, timeout: 10_000 }
      );
    }

    await execFileAsync('git', ['merge', '--no-ff', branchName, '-m', `Merge ${branchName}`], {
      cwd: resolvedProject,
      timeout: 15_000,
    });

    return {
      merged: true,
      branchName,
      targetBranch: availability.branch,
      message: `Rama aislada ${branchName} fusionada limpiamente en ${availability.branch}.`,
    };
  }

  async cleanupWorktree(projectPath: string, worktreePath: string): Promise<{
    cleaned: boolean;
    message: string;
  }> {
    const resolvedProject = path.resolve(projectPath);
    const allowedParent = path.resolve(resolvedProject, '.minato-worktrees');
    const resolvedTarget = path.resolve(worktreePath);
    if (!resolvedTarget.startsWith(allowedParent + path.sep)) {
      throw new Error(
        'Solo se pueden limpiar worktrees creados dentro de .minato-worktrees/.'
      );
    }

    const availability = await this.inspectGitAvailability(resolvedProject);
    if (!availability.available) {
      return {
        cleaned: false,
        message: availability.reason,
      };
    }

    // Refuse forced deletion if there are uncommitted edits inside the worktree
    const { stdout: statusOut } = await execFileAsync(
      'git',
      ['status', '--porcelain'],
      { cwd: resolvedTarget, timeout: 5_000 }
    );
    if (statusOut.trim().length > 0) {
      return {
        cleaned: false,
        message: 'El worktree tiene cambios sin confirmar; limpieza cancelada para evitar pérdida de datos.',
      };
    }

    await execFileAsync('git', ['worktree', 'remove', resolvedTarget], {
      cwd: resolvedProject,
      timeout: 10_000,
    });
    return {
      cleaned: true,
      message: `Worktree eliminado limpiamente: ${resolvedTarget}`,
    };
  }
}
