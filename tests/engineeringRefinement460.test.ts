import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import {
  collectSafeSourceFiles,
  runCrossModuleVerifier,
  runQualityClassificationGate,
} from '../server/capabilities/specializedAnalyzers.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SPECIALIZED_AGENT_CATALOG } from '../server/engineering/agents/catalog.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIsolatedStack() {
  const dataDir = makeTempDir('minato-ref460-data-');
  const wsRoot = makeTempDir('minato-ref460-ws-');
  const workspace = new WorkspaceManager(wsRoot);
  const mcpManager = new McpClientManager({ dataDir });
  const skillRegistry = new SkillRegistry();
  const toolRegistry = new ToolCapabilityRegistry();
  const messageBus = new MultiAgentMessageBus();
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager,
    skillRegistry,
    toolRegistry,
    messageBus,
  });
  return { hub, dataDir, wsRoot, workspace, skillRegistry, toolRegistry, messageBus };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
});

describe('MINATO 4.6.0 — Mejora 1: Cross Module Verifier', () => {
  it('handles small files, large files with trailing static/dynamic imports, ESM .js->.ts, cycles, type-only imports, binaries, and escaping symlinks', () => {
    const root = makeTempDir('minato-cm-');
    const outside = makeTempDir('minato-cm-outside-');
    fs.mkdirSync(path.join(root, 'server'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });

    // 1. Helper modules for ESM .js -> .ts resolution
    fs.writeFileSync(path.join(root, 'server', 'helper.ts'), 'export const helper = () => 42;\n', 'utf-8');
    fs.writeFileSync(path.join(root, 'server', 'dynamicTarget.ts'), 'export const dyn = true;\n', 'utf-8');
    fs.writeFileSync(path.join(root, 'server', 'typesOnly.ts'), 'export interface SharedType { id: string }\n', 'utf-8');

    // 2. Small file without truncation
    fs.writeFileSync(
      path.join(root, 'server', 'small.ts'),
      `import { helper } from './helper.js';\nexport const val = helper();\n`,
      'utf-8'
    );

    // 3. Large file (> 32 KB) with valid static + dynamic imports at the very end
    const padding = '// '.padEnd(100, 'x') + '\n';
    const largeBody = padding.repeat(340); // ~34 KB > old 28 KB cap
    fs.writeFileSync(
      path.join(root, 'server', 'largeWithImports.ts'),
      `${largeBody}\nimport { helper } from './helper.ts';\nexport async function load() { const m = await import('./dynamicTarget.ts'); return helper() + (m.dyn ? 1 : 0); }\n`,
      'utf-8'
    );

    // 4. Real broken import
    fs.writeFileSync(
      path.join(root, 'server', 'broken.ts'),
      `import { nope } from './doesNotExist.ts';\nexport const bad = nope;\n`,
      'utf-8'
    );

    // 5. Runtime cycle (a <-> b)
    fs.writeFileSync(
      path.join(root, 'server', 'cycleA.ts'),
      `import { bVal } from './cycleB.ts';\nexport const aVal = () => bVal();\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(root, 'server', 'cycleB.ts'),
      `import { aVal } from './cycleA.ts';\nexport const bVal = () => aVal();\n`,
      'utf-8'
    );

    // 6. Type-only cycle (typeA <-> typeB)
    fs.writeFileSync(
      path.join(root, 'server', 'typeA.ts'),
      `import type { TypeB } from './typeB.ts';\nexport interface TypeA { b?: TypeB }\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(root, 'server', 'typeB.ts'),
      `import { type TypeA } from './typeA.ts';\nexport interface TypeB { a?: TypeA }\n`,
      'utf-8'
    );

    // 7. Binary file with .ts extension (should be skipped and counted)
    const binBuf = Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x00, 0xff, 0xfe]);
    fs.writeFileSync(path.join(root, 'server', 'binary.ts'), binBuf);

    // 8. Symlink pointing outside authorized workspace (should be blocked)
    fs.writeFileSync(path.join(outside, 'secret.ts'), `import './never.ts';\nexport const x = 1;\n`, 'utf-8');
    fs.symlinkSync(path.join(outside, 'secret.ts'), path.join(root, 'server', 'escapedLink.ts'));

    const res = runCrossModuleVerifier(root, { maxFiles: 50 });

    // Large file imports & ESM .js -> .ts resolve cleanly (only broken.ts fails)
    const brokenFindings = res.findings.filter((f) => f.category === 'broken_import');
    expect(brokenFindings).toHaveLength(1);
    expect(brokenFindings[0].file).toBe('server/broken.ts');
    expect(brokenFindings[0].classification).toBe('real');

    // Runtime cycle vs type-only cycle differentiated cleanly
    const runtimeCycles = res.findings.filter((f) => f.category === 'circular_import');
    const typeCycles = res.findings.filter((f) => f.category === 'circular_type_import');
    expect(runtimeCycles).toHaveLength(1);
    expect(runtimeCycles[0].severity).toBe('warning');
    expect(runtimeCycles[0].classification).toBe('real');
    expect(typeCycles).toHaveLength(1);
    expect(typeCycles[0].severity).toBe('info');
    expect(typeCycles[0].classification).toBe('possible_false_positive');

    expect(Number(res.metrics.typeOnlyImports)).toBeGreaterThanOrEqual(2);
    expect(Number(res.metrics.runtimeImports)).toBeGreaterThanOrEqual(4);
    expect(Number(res.metrics.truncatedFilesCount)).toBe(0);
    expect(Number(res.metrics.binarySkippedCount)).toBe(1);
    expect(Number(res.metrics.symlinksBlocked)).toBe(1);
    expect(Number(res.metrics.coveragePct)).toBe(100);
    expect(res.ok).toBe(false); // broken.ts really is broken
  });

  it('does NOT produce false-positive broken imports when a file is deliberately truncated at maxBytesPerFile', () => {
    const root = makeTempDir('minato-cm-trunc-');
    fs.mkdirSync(path.join(root, 'server'), { recursive: true });
    fs.writeFileSync(path.join(root, 'server', 'real.ts'), 'export const ok = 1;\n', 'utf-8');

    // Place a valid import right across the 1024-byte truncation boundary.
    const prefix = '// ' + 'a'.repeat(1008) + '\n';
    const content = `${prefix}import { ok } from './real.ts';\nexport const x = ok;\n`;
    fs.writeFileSync(path.join(root, 'server', 'cut.ts'), content, 'utf-8');

    const scan = collectSafeSourceFiles(root, { maxFiles: 10, maxBytesPerFile: 1024 });
    expect(scan.truncatedFiles).toContain('server/cut.ts');

    const res = runCrossModuleVerifier(root, { maxFiles: 10, maxBytesPerFile: 1024 });
    expect(res.findings.some((f) => f.category === 'broken_import')).toBe(false);
    expect(res.findings.some((f) => f.category === 'truncated_analysis_skipped')).toBe(true);
    expect(res.truncated).toBe(true);
    expect(Number(res.metrics.truncatedFilesCount)).toBe(1);
    expect(res.ok).toBe(true);
  });

  it('eliminates the historical false positive at tests/security.test.ts:672 on the real MINATO repo', () => {
    const res = runCrossModuleVerifier(process.cwd(), { maxFiles: 240 });
    const secBroken = res.findings.filter(
      (f) => f.category === 'broken_import' && f.file === 'tests/security.test.ts'
    );
    expect(secBroken).toHaveLength(0);
    expect(Number(res.metrics.truncatedFilesCount)).toBe(0);
    expect(Number(res.metrics.coveragePct)).toBe(100);
  });
});

describe('MINATO 4.6.0 — Mejora 2: Quality Classification Gate', () => {
  it('distinguishes real executable sinks from strings/regexes/docs and classifies secrets without blanket test exclusions', () => {
    const root = makeTempDir('minato-qcg-');
    fs.mkdirSync(path.join(root, 'server'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });

    // Build tokens dynamically so this test file itself does not look like a raw credential
    const highEntropyProd = ['sk-', 'Q7mK9pR2', 'tV5wX8zB', '3cF6hJ1n', 'L4qY7dP9'].join('');
    const highEntropyInTest = ['sk-', 'Z8nL4rT6', 'vM2qW9xC', '5dG7kJ3p', 'H1fB6sN8'].join('');
    const syntheticTestFake = ['AIza', 'SyFakePlaceholderKeyForTests12345'].join('');
    const syntheticLookalike = ['sk-', 'test1234', '56789012', '34567890'].join('');

    // Production file with REAL eval(), REAL innerHTML, string mention of eval(), regex for eval(), comment mentioning innerHTML, and REAL secret
    fs.writeFileSync(
      path.join(root, 'server', 'sample.ts'),
      [
        '// Ejemplo documental: evitar el.innerHTML = userInput y eval()',
        `export const msg = 'Uso potencialmente inseguro de eval().';`,
        `export const rx = /\\beval\\s*\\(|dangerouslySetInnerHTML|\\.innerHTML\\s*=/;`,
        `export const ruleTitle = 'Inserción directa de HTML (innerHTML / dangerouslySetInnerHTML)';`,
        `export function runUnsafe(code: string) { return eval(code); }`,
        `export function writeUnsafe(el: { innerHTML: string }, html: string) { el.innerHTML = html; }`,
        `export const leaked = '${highEntropyProd}';`,
      ].join('\n'),
      'utf-8'
    );

    // Test file with BOTH clearly synthetic fixtures AND an unclassified high-entropy token
    fs.writeFileSync(
      path.join(root, 'tests', 'secrets.test.ts'),
      [
        `const apiKey = '${syntheticTestFake}';`,
        `const fakeLookalike = '${syntheticLookalike}';`,
        `const accidentalReal = '${highEntropyInTest}';`,
        `export const vals = [apiKey, fakeLookalike, accidentalReal];`,
      ].join('\n'),
      'utf-8'
    );

    const res = runQualityClassificationGate(root, { maxFiles: 20, focus: 'general' });

    // Real eval() caught ONLY on executable line 5
    const evalFindings = res.findings.filter((f) => f.category === 'dynamic_code_exec');
    expect(evalFindings).toHaveLength(1);
    expect(evalFindings[0].line).toBe(5);
    expect(evalFindings[0].classification).toBe('real');

    // Real innerHTML caught ONLY on executable line 6
    const xssFindings = res.findings.filter((f) => f.category === 'xss_sink');
    expect(xssFindings).toHaveLength(1);
    expect(xssFindings[0].line).toBe(6);
    expect(xssFindings[0].classification).toBe('real');

    // Secrets: all 4 are reported (redacted!), 2 synthetic info, 2 real critical (including unclassified token in tests/)
    const secretFindings = res.findings.filter((f) => f.category === 'hardcoded_secret');
    expect(secretFindings).toHaveLength(4);
    for (const sf of secretFindings) {
      expect(sf.evidence).toContain('REDACTADO');
      expect(sf.evidence).not.toContain('Q7mK9pR2');
      expect(sf.evidence).not.toContain('Z8nL4rT6');
      expect(sf.classificationReason).toBeTruthy();
    }
    const realSecrets = secretFindings.filter(
      (f) => f.classification === 'real' && f.severity === 'critical'
    );
    const syntheticSecrets = secretFindings.filter(
      (f) => f.classification === 'synthetic_fixture' && f.severity === 'info'
    );
    expect(realSecrets).toHaveLength(2);
    expect(syntheticSecrets).toHaveLength(2);
    expect(Number(res.metrics.suppressedNonExecutable)).toBeGreaterThanOrEqual(2);
    expect(res.ok).toBe(false);
  });

  it('produces zero non-executable analyzer self-matches on server/agent.ts and server/engineering/security/audit.ts', () => {
    const res = runQualityClassificationGate(process.cwd(), { maxFiles: 240, focus: 'owasp' });
    const agentSelf = res.findings.filter(
      (f) =>
        (f.file === 'server/agent.ts' || f.file === 'server/engineering/security/audit.ts') &&
        (f.category === 'dynamic_code_exec' || f.category === 'xss_sink' || f.category === 'command_injection_surface')
    );
    expect(agentSelf).toHaveLength(0);
    // And real production files have 0 real critical hardcoded secrets
    const realProdSecrets = res.findings.filter(
      (f) =>
        f.category === 'hardcoded_secret' &&
        f.classification === 'real' &&
        !f.file.startsWith('tests/')
    );
    expect(realProdSecrets).toHaveLength(0);
  });
});

describe('MINATO 4.6.0 — Mejora 3: Selección inteligente de agentes y Skills', () => {
  it('routes all 8 prompt archetypes accurately without indiscriminate over-selection', () => {
    const { hub } = createIsolatedStack();
    try {
      // 1. Token budget
      const tok = hub.analyzeAutonomousIntent(
        'Analiza el presupuesto de tokens del proyecto en solo lectura sin modificar archivos.'
      );
      expect(tok.requiresAutonomousControl).toBe(true);
      expect(tok.selectedAgentIds).toContain('agent-context-manager');
      expect(tok.selectedSkillIds).toContain('skill-context-budget-compaction');

      // 2. Compaction
      const comp = hub.analyzeAutonomousIntent(
        'Compactar el contexto y generar un resumen de conversación preservando evidencia.'
      );
      expect(comp.requiresAutonomousControl).toBe(true);
      expect(comp.selectedAgentIds).toContain('agent-context-manager');
      expect(comp.selectedSkillIds).toContain('skill-context-budget-compaction');

      // 3. Truncation
      const trunc = hub.analyzeAutonomousIntent(
        'Verifica si existe truncamiento o archivos incompletos en solo lectura.'
      );
      expect(trunc.selectedAgentIds).toContain('agent-context-manager');
      expect(trunc.selectedAgentIds).toContain('agent-build-fixer');

      // 4. Memory continuity
      const mem = hub.analyzeAutonomousIntent(
        'Audita la memoria y continuidad de contexto de la sesión actual en solo lectura.'
      );
      expect(mem.selectedAgentIds).toContain('agent-context-manager');
      expect(mem.selectedAgentIds).toContain('agent-researcher');

      // 5. Normal programming request (must NOT pull agent-context-manager)
      const prog = hub.analyzeAutonomousIntent(
        'Crea una función TypeScript para ordenar usuarios por nombre.'
      );
      expect(prog.selectedAgentIds).not.toContain('agent-context-manager');

      // 6. Conversational greeting
      const greet = hub.analyzeAutonomousIntent('Hola, ¿cómo estás hoy?');
      expect(greet.requiresAutonomousControl).toBe(false);
      expect(greet.intentClassification).toBe('CONVERSATIONAL');

      // 7. All 25 Skills (focused agents, NOT all 40)
      const allSkills = hub.analyzeAutonomousIntent(
        'Evalúa las 25 skills registradas en solo lectura sin modificar archivos.'
      );
      expect(allSkills.selectedSkillIds).toHaveLength(25);
      expect(allSkills.selectedAgentIds).toContain('agent-context-manager');
      expect(allSkills.selectedAgentIds).toContain('agent-researcher');
      expect(allSkills.selectedAgentIds.length).toBeLessThan(SPECIALIZED_AGENT_CATALOG.length);

      // 8. All 40 agents
      const allAgents = hub.analyzeAutonomousIntent(
        'Coordina los 40 agentes para auditar el proyecto en solo lectura.'
      );
      expect(allAgents.selectedAgentIds).toHaveLength(40);
    } finally {
      hub.shutdown();
    }
  });

  it('executes skill-context-budget-compaction E2E via specialized cap:truncation_detector (no longer SKIPPED)', async () => {
    const { hub, wsRoot } = createIsolatedStack();
    try {
      fs.mkdirSync(path.join(wsRoot, 'server'), { recursive: true });
      fs.writeFileSync(path.join(wsRoot, 'server', 'index.ts'), 'export const hello = "world";\n', 'utf-8');

      const res = await hub.executeUniversalInstruction(
        'Analiza el presupuesto de tokens, compactar contexto y detectar truncamiento en solo lectura sin modificar archivos.',
        'owner-ref460'
      );

      expect(res.simulated).toBe(false);
      expect(res.receipt?.receiptVersion).toBe('3.0');
      expect(res.receipt?.receiptHash).toMatch(/^[a-f0-9]{64}$/);
      expect(res.multiAgentReport?.subtaskResults.some((s) => s.agentId === 'agent-context-manager')).toBe(true);

      const skillRec = res.skillExecutions?.find(
        (r) => r.skillId === 'skill-context-budget-compaction'
      );
      expect(skillRec).toBeDefined();
      expect(skillRec?.verifiedUsed).toBe(true);
      expect(['VERIFIED', 'COMPLETED']).toContain(skillRec?.state);
      const verifiedToolIds = (skillRec?.verificationRecords || []).map((v) => v.toolId);
      expect(verifiedToolIds).toContain('cap:truncation_detector');
      expect(skillRec?.instructionsSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(skillRec?.verificationHash).toMatch(/^[a-f0-9]{16,64}$/);
    } finally {
      hub.shutdown();
    }
  });
});

describe('MINATO 4.6.0 — Mejora 4: Live Studio safe DOM overlay', () => {
  function extractRenderOverlayFn(): string {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'server/routes/liveStudio.ts'), 'utf-8');
    const start = src.indexOf('function renderErrorOverlay(title, detail)');
    const end = src.indexOf('window.__minatoShowPreviewError', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return src.slice(start, end);
  }

  function createMiniDom() {
    type MiniEl = {
      tagName: string;
      id: string;
      type: string;
      attributes: Record<string, string>;
      children: MiniEl[];
      parentNode: MiniEl | null;
      _text: string;
      textContent: string;
      firstChild: MiniEl | null;
      childElementCount: number;
      setAttribute(name: string, val: string): void;
      appendChild(child: MiniEl): MiniEl;
      removeChild(child: MiniEl): MiniEl;
      addEventListener(ev: string, fn: () => void): void;
      remove(): void;
    };

    const byId = new Map<string, MiniEl>();
    const makeEl = (tag: string): MiniEl => {
      const el: MiniEl = {
        tagName: tag.toUpperCase(),
        id: '',
        type: '',
        attributes: {},
        children: [],
        parentNode: null,
        _text: '',
        get textContent() {
          return this._text;
        },
        set textContent(v: string) {
          this._text = String(v);
        },
        get firstChild() {
          return this.children[0] || null;
        },
        get childElementCount() {
          return this.children.length;
        },
        setAttribute(name: string, val: string) {
          this.attributes[name] = String(val);
        },
        appendChild(child: MiniEl) {
          child.parentNode = this;
          this.children.push(child);
          if (child.id) byId.set(child.id, child);
          return child;
        },
        removeChild(child: MiniEl) {
          this.children = this.children.filter((c) => c !== child);
          child.parentNode = null;
          if (child.id) byId.delete(child.id);
          return child;
        },
        addEventListener() {},
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this);
          if (this.id) byId.delete(this.id);
        },
      };
      return el;
    };

    const body = makeEl('body');
    const doc = {
      readyState: 'complete',
      body,
      createElement: makeEl,
      getElementById(id: string) {
        if (id === 'minato-preview-error-overlay') {
          return body.children.find((c) => c.id === id) || null;
        }
        return byId.get(id) || null;
      },
      querySelector() {
        return null;
      },
      addEventListener() {},
    };
    return { doc, body };
  }

  it('uses createElement/textContent/appendChild with zero innerHTML and renders all payloads strictly as plain text', () => {
    const fnSrc = extractRenderOverlayFn();
    expect(fnSrc).not.toMatch(/\.innerHTML\s*=/);
    expect(fnSrc).not.toMatch(/\.outerHTML\s*=/);
    expect(fnSrc).toContain('document.createElement');
    expect(fnSrc).toContain('textContent');
    expect(fnSrc).toContain('appendChild');

    const { doc } = createMiniDom();
    const sandbox = {
      document: doc,
      capturedErrors: [] as Array<{ title: string; detail: string }>,
      isPageBlank: () => true,
      render: null as null | ((t: unknown, d: unknown) => void),
    };
    vm.runInNewContext(`${fnSrc}\nrender = renderErrorOverlay;`, sandbox);

    const payloads: Array<[unknown, unknown]> = [
      ['Texto normal', 'Detalle normal de error'],
      ['<b>HTML</b> & "comillas"', "<i>detalle</i> 'especial'"],
      ['<script>alert(1)</script>', '<script>fetch("http://evil")</script>'],
      ['<img src=x onerror=alert(1)>', '<svg onload=alert(2)>'],
      ['Especiales <>&\'"/\\', 'Línea 1\nLínea 2\t<>'],
      ['', ''],
      [null, 'E'.repeat(5500)],
    ];

    for (const [title, detail] of payloads) {
      sandbox.render!(title, detail);
    }

    const overlay = doc.getElementById('minato-preview-error-overlay');
    expect(overlay).not.toBeNull();
    // Header + up to 6 capped error cards
    expect(overlay!.children.length).toBe(7);

    // Collect every element recursively to ensure zero script/img/svg tags or on* attributes were ever created
    const walk = (el: { tagName: string; attributes: Record<string, string>; children: unknown[]; textContent: string }) => {
      expect(['SCRIPT', 'IMG', 'SVG', 'IFRAME']).not.toContain(el.tagName);
      for (const attr of Object.keys(el.attributes)) {
        expect(attr.toLowerCase()).not.toMatch(/^on/);
      }
      for (const child of el.children) {
        walk(child as typeof el);
      }
    };
    walk(overlay!);

    // Script & img payloads preserved verbatim as plain textContent
    const scriptCard = overlay!.children[3];
    expect(scriptCard.children[0].textContent).toBe('<script>alert(1)</script>');
    expect(scriptCard.children[1].textContent).toBe('<script>fetch("http://evil")</script>');
    const imgCard = overlay!.children[4];
    expect(imgCard.children[0].textContent).toBe('<img src=x onerror=alert(1)>');
    expect(imgCard.children[1].textContent).toBe('<svg onload=alert(2)>');

    // Empty error renders cleanly without throwing
    const emptyCard = overlay!.children[6];
    expect(emptyCard.children[0].textContent).toBe('Error');
    expect(emptyCard.children.length).toBe(1);

    // Also verify the 7th payload (long 5500-char detail) renders cleanly as plain text
    const { doc: docLong } = createMiniDom();
    const sbLong = {
      document: docLong,
      capturedErrors: [] as Array<{ title: string; detail: string }>,
      isPageBlank: () => true,
      render: null as null | ((t: unknown, d: unknown) => void),
    };
    vm.runInNewContext(`${fnSrc}\nrender = renderErrorOverlay;`, sbLong);
    sbLong.render!('Error extenso', 'E'.repeat(5500));
    const longOverlay = docLong.getElementById('minato-preview-error-overlay');
    expect(longOverlay!.children[1].children[1].textContent.length).toBe(5500);
  });
});
