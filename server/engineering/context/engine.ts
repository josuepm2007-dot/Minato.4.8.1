import { buildDependencyGraph } from '../../codeGraph.ts';
import type { StudioStore } from '../../studioStore.ts';
import type { WorkspaceManager } from '../../workspace.ts';
import type { ContextBudgetSnapshot } from '../types.ts';

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

function tokenize(text: string): string[] {
  return Array.from(
    new Set(
      String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9_./-]+/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 3)
    )
  );
}

export class ContextEngine {
  buildProjectContext(options: {
    workspace: WorkspaceManager;
    studioStore?: StudioStore;
    projectPath: string;
    instruction: string;
    maxTokenBudget?: number;
  }): {
    contextText: string;
    snapshot: ContextBudgetSnapshot;
  } {
    const maxTokenBudget = Math.max(1_000, Math.min(24_000, options.maxTokenBudget ?? 6_000));
    const keywords = tokenize(options.instruction);
    const graph = buildDependencyGraph(options.workspace, options.projectPath, 180);
    const allFiles = options.workspace.listFiles('', options.projectPath, 220);

    // Score files by prompt mention, dependency centrality, and non-binary relevance
    const ranked = allFiles
      .filter((f) => f.size <= 150_000)
      .filter((f) => !/\.(png|jpg|jpeg|webp|gif|ico|woff2?|ttf|pdf|zip|lock)$/i.test(f.path))
      .map((f) => {
        const lower = f.path.toLowerCase();
        const node = graph.nodes[f.path];
        const centrality = node
          ? node.imports.length + node.importedBy.length * 1.5
          : 0;
        let relevance = centrality * 0.5;
        let reason = centrality > 0 ? `grafo (${Math.round(centrality)} enlaces)` : 'archivo de proyecto';

        for (const kw of keywords) {
          if (lower.includes(kw)) {
            relevance += 5;
            reason = `coincidencia "${kw}"`;
          }
        }
        if (/^(package\.json|tsconfig\.json|README\.md|server\.ts)$/i.test(f.path)) {
          relevance += 2;
        }
        return { file: f, node, relevance, reason };
      })
      .sort((a, b) => b.relevance - a.relevance);

    let usedTokens = 0;
    const includedFiles: ContextBudgetSnapshot['includedFiles'] = [];
    const snippets: string[] = [];
    const seenHashes = new Set<string>();
    const preservedEvidence: string[] = [];

    for (const item of ranked) {
      if (includedFiles.length >= 12) break;
      let raw = '';
      try {
        raw = options.workspace.readFile(item.file.path, options.projectPath);
      } catch {
        continue;
      }

      const trimmed = raw.slice(0, 2_800);
      const sig = `${trimmed.length}:${trimmed.slice(0, 120)}`;
      if (seenHashes.has(sig)) continue;
      seenHashes.add(sig);

      const snippetTokens = estimateTokens(trimmed);
      if (usedTokens + snippetTokens > maxTokenBudget && includedFiles.length >= 2) {
        continue;
      }

      usedTokens += snippetTokens;
      includedFiles.push({
        path: item.file.path,
        reason: item.reason,
        estimatedTokens: snippetTokens,
      });

      const depsInfo =
        item.node && item.node.imports.length > 0
          ? ` | imports: ${item.node.imports.slice(0, 4).join(', ')}`
          : '';
      snippets.push(
        `### ${item.file.path} (${item.reason}${depsInfo})\n\`\`\`\n${trimmed}\n\`\`\``
      );
      preservedEvidence.push(item.file.path);
    }

    let memoryItemsUsed = 0;
    let memorySection = '';
    if (options.studioStore) {
      const rankedProject = options.projectPath
        ? options.studioStore.searchMemory(options.instruction, {
            scope: 'project',
            scopeId: options.projectPath,
            limit: 4,
          })
        : [];
      const rankedGlobal = options.studioStore.searchMemory(options.instruction, {
        scope: 'global',
        limit: 4,
      });
      const memResults = [...rankedProject, ...rankedGlobal]
        .map((r) => r.item)
        .slice(0, 6);
      if (memResults.length > 0) {
        memoryItemsUsed = memResults.length;
        memorySection =
          '\n## Memoria relevante del proyecto\n' +
          memResults
            .map((m) => `- [${m.scope}] ${m.title}: ${m.content.slice(0, 320)}`)
            .join('\n');
        usedTokens += estimateTokens(memorySection);
      }
    }

    const header =
      `## Contexto selectivo del proyecto (${includedFiles.length}/${allFiles.length} archivos, ~${usedTokens} tokens estimados / presupuesto ${maxTokenBudget})\n` +
      `Relaciones de dependencias analizadas: ${graph.edges.length} enlaces.\n\n`;

    return {
      contextText: header + snippets.join('\n\n') + memorySection,
      snapshot: {
        projectPath: options.projectPath,
        totalEstimatedTokens: usedTokens,
        maxTokenBudget,
        includedFiles,
        omittedFilesCount: Math.max(0, allFiles.length - includedFiles.length),
        dependencyEdgesUsed: graph.edges.length,
        memoryItemsUsed,
        compacted: allFiles.length > includedFiles.length,
        preservedEvidence,
      },
    };
  }

  /**
   * Compacts long transcripts while explicitly preserving exact file paths, errors, and test verdicts.
   */
  compactPreservingEvidence(
    transcript: string,
    evidenceItems: string[],
    maxChars = 4_000
  ): { compactedText: string; preservedEvidence: string[] } {
    const cleanEvidence = Array.from(
      new Set(evidenceItems.map((e) => e.trim()).filter(Boolean))
    ).slice(0, 25);

    const evidenceBlock =
      cleanEvidence.length > 0
        ? `[EVIDENCIA PRESERVADA]\n${cleanEvidence.map((e) => `- ${e}`).join('\n')}\n\n`
        : '';

    const remaining = Math.max(400, maxChars - evidenceBlock.length);
    const body =
      transcript.length <= remaining
        ? transcript
        : `${transcript.slice(0, Math.floor(remaining * 0.45))}\n\n...[compactado preservando evidencia]...\n\n${transcript.slice(-Math.floor(remaining * 0.45))}`;

    return {
      compactedText: `${evidenceBlock}${body}`,
      preservedEvidence: cleanEvidence,
    };
  }
}
