import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentProfile } from '../../types.ts';
import { redactSecrets } from '../../cryptoVault.ts';
import type { WorkspaceManager } from '../../workspace.ts';
import type {
  SecurityAuditCategory,
  SecurityAuditReport,
  SecurityFinding,
  SecuritySeverity,
} from '../types.ts';

interface StaticPatternRule {
  id: string;
  category: SecurityAuditCategory;
  severity: SecuritySeverity;
  title: string;
  regex: RegExp;
  impact: string;
  confidence: SecurityFinding['confidence'];
  recommendation: string;
  fileFilter?: RegExp;
}

const STATIC_RULES: StaticPatternRule[] = [
  {
    id: 'sec-hardcoded-openai-key',
    category: 'secrets_and_env',
    severity: 'critical',
    title: 'Posible API Key expuesta (sk-...)',
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/,
    impact: 'Exposición directa de credencial privada en código fuente.',
    confidence: 'high',
    recommendation: 'Mover la clave a variables de entorno del servidor y rotar la credencial expuesta.',
  },
  {
    id: 'sec-hardcoded-google-key',
    category: 'secrets_and_env',
    severity: 'high',
    title: 'Clave API de Google/Firebase potencialmente hardcodeada (AIza...)',
    regex: /\bAIza[0-9A-Za-z_-]{25,}\b/,
    impact: 'Posible uso no autorizado de cuota o proyecto.',
    confidence: 'medium',
    recommendation: 'Validar si es clave pública web restringida por dominio o mover a secreto de servidor.',
    fileFilter: /\.(ts|tsx|js|jsx|py|json)$/i,
  },
  {
    id: 'sec-hardcoded-groq-key',
    category: 'secrets_and_env',
    severity: 'critical',
    title: 'API Key de Groq potencialmente hardcodeada (gsk_...)',
    regex: /\bgsk_[A-Za-z0-9]{20,}\b/,
    impact: 'Compromiso de credencial de proveedor IA.',
    confidence: 'high',
    recommendation: 'Eliminar del código y usar process.env.GROQ_API_KEY.',
  },
  {
    id: 'sec-eval-dynamic',
    category: 'code_vulnerability',
    severity: 'high',
    title: 'Evaluación dinámica de código (eval / new Function)',
    regex: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    impact: 'Ejecución arbitraria de código si recibe entrada controlada por usuario.',
    confidence: 'high',
    recommendation: 'Reemplazar por parsers declarativos o mapeos estáticos.',
    fileFilter: /\.(ts|tsx|js|jsx)$/i,
  },
  {
    id: 'sec-shell-exec-interpolation',
    category: 'hooks_and_commands',
    severity: 'high',
    title: 'Posible invocación shell con exec() / shell: true',
    regex: /(?:child_process.*exec\(|shell\s*:\s*true)/,
    impact: 'Riesgo de inyección de comandos del sistema operativo.',
    confidence: 'medium',
    recommendation: 'Usar execFile() con argumentos separados en arreglo y lista blanca.',
    fileFilter: /\.(ts|js|mjs|py)$/i,
  },
  {
    id: 'sec-xss-html-sink',
    category: 'code_vulnerability',
    severity: 'medium',
    title: 'Inserción directa de HTML (innerHTML / dangerouslySetInnerHTML)',
    regex: /(?:\.innerHTML\s*=|dangerouslySetInnerHTML)/,
    impact: 'Riesgo de XSS si el contenido no está sanitizado.',
    confidence: 'medium',
    recommendation: 'Usar bindings declarativos de React o sanitización estricta previa.',
    fileFilter: /\.(ts|tsx|js|jsx|html)$/i,
  },
  {
    id: 'sec-wildcard-cors',
    category: 'insecure_config',
    severity: 'medium',
    title: 'Configuración CORS permisiva (*)',
    regex: /Access-Control-Allow-Origin['"]?\s*[:=]\s*['"]\*['"]/,
    impact: 'Permite solicitudes cross-origin desde cualquier dominio externo.',
    confidence: 'high',
    recommendation: 'Restringir orígenes permitidos al mismo origen o lista blanca explícita.',
  },
  {
    id: 'sec-sql-template-concat',
    category: 'code_vulnerability',
    severity: 'high',
    title: 'Posible interpolación directa en consulta SQL',
    regex: /(?:SELECT|INSERT|UPDATE|DELETE)\b[\s\S]{0,80}\$\{[^}]+\}/i,
    impact: 'Riesgo de inyección SQL si la variable proviene de entrada externa.',
    confidence: 'medium',
    recommendation: 'Usar consultas parametrizadas o placeholders preparados.',
    fileFilter: /\.(ts|js|py|sql)$/i,
  },
  {
    id: 'sec-mcp-insecure-http',
    category: 'mcp_and_integrations',
    severity: 'medium',
    title: 'Endpoint externo HTTP sin cifrado TLS en configuración',
    regex: /http:\/\/(?!localhost\b|127\.0\.0\.1\b|0\.0\.0\.0\b)[A-Za-z0-9.-]+/i,
    impact: 'Tráfico en texto claro hacia servidores externos o MCP.',
    confidence: 'medium',
    recommendation: 'Usar HTTPS para cualquier integración remota.',
    fileFilter: /\.(json|ya?ml|ts|js|md)$/i,
  },
];

export class SecurityAuditEngine {
  runAudit(options: {
    workspace: WorkspaceManager;
    projectPath: string;
    agents?: AgentProfile[];
    maxFiles?: number;
  }): SecurityAuditReport {
    const maxFiles = options.maxFiles ?? 250;
    const files = options.workspace.listFiles('', options.projectPath, maxFiles);
    const findings: SecurityFinding[] = [];
    let scannedFiles = 0;

    for (const file of files) {
      if (file.size > 300_000) continue;
      if (/\.(png|jpg|jpeg|webp|gif|ico|woff2?|ttf|pdf|zip)$/i.test(file.path)) {
        continue;
      }
      // Do not audit our own regex definition file as a false positive secret leak
      if (file.path.endsWith('server/engineering/security/audit.ts') || file.path.endsWith('server/languageDiagnostics.ts')) {
        continue;
      }

      let content = '';
      try {
        content = options.workspace.readFile(file.path, options.projectPath);
      } catch {
        continue;
      }
      scannedFiles += 1;
      const lines = content.split(/\r?\n/);

      for (const rule of STATIC_RULES) {
        if (rule.fileFilter && !rule.fileFilter.test(file.path)) continue;
        for (let i = 0; i < lines.length; i++) {
          if (rule.regex.test(lines[i])) {
            findings.push({
              id: `sec-${crypto.randomUUID().slice(0, 8)}`,
              file: file.path,
              line: i + 1,
              category: rule.category,
              severity: rule.severity,
              title: rule.title,
              evidence: redactSecrets(lines[i].trim().slice(0, 140)),
              impact: rule.impact,
              confidence: rule.confidence,
              recommendation: rule.recommendation,
            });
            break; // 1 hit per rule per file to prevent flooding
          }
        }
      }

      // Inspect package.json lifecycle scripts / unpinned stars
      if (path.basename(file.path) === 'package.json') {
        try {
          const pkg = JSON.parse(content) as {
            scripts?: Record<string, string>;
            dependencies?: Record<string, string>;
          };
          for (const [scriptName, scriptCmd] of Object.entries(pkg.scripts || {})) {
            if (/curl\s+.*\|\s*(?:sh|bash)|wget\s+.*\|\s*(?:sh|bash)/i.test(scriptCmd)) {
              findings.push({
                id: `sec-${crypto.randomUUID().slice(0, 8)}`,
                file: file.path,
                line: 1,
                category: 'tools_and_scripts',
                severity: 'critical',
                title: `Script sospechoso "${scriptName}" ejecuta pipe remoto hacia shell`,
                evidence: redactSecrets(scriptCmd.slice(0, 140)),
                impact: 'Riesgo de ejecución de código remoto en instalación o build.',
                confidence: 'high',
                recommendation: 'Eliminar ejecución remota directa y usar dependencias verificadas.',
              });
            }
          }
          for (const [dep, ver] of Object.entries(pkg.dependencies || {})) {
            if (ver === '*' || ver === 'latest') {
              findings.push({
                id: `sec-${crypto.randomUUID().slice(0, 8)}`,
                file: file.path,
                line: 1,
                category: 'insecure_config',
                severity: 'low',
                title: `Dependencia sin versión fijada: ${dep} (${ver})`,
                evidence: `"${dep}": "${ver}"`,
                impact: 'Builds no deterministas vulnerables a actualizaciones incompatibles.',
                confidence: 'high',
                recommendation: 'Fijar rango semver explícito y lockfile npm.',
              });
            }
          }
        } catch {
          // ignore invalid json handled by diagnostics
        }
      }

      // Inspect MCP / agent configs if present
      if (/(?:^|\/)(?:mcp\.json|\.mcp\.json|hooks\.json|claude\.md|agents\.json)$/i.test(file.path)) {
        if (/--dangerously-skip-permissions|bypassPermissions|allowAllTools/i.test(content)) {
          findings.push({
            id: `sec-${crypto.randomUUID().slice(0, 8)}`,
            file: file.path,
            line: 1,
            category: 'permissions',
            severity: 'critical',
            title: 'Configuración desactiva controles de permisos en herramientas/agentes',
            evidence: 'Detectado patrón de bypass de permisos',
            impact: 'Escalación de privilegios no autorizada.',
            confidence: 'high',
            recommendation: 'Restaurar privilegio mínimo y aprobaciones explícitas.',
          });
        }
      }
    }

    // Check active .env files in workspace root (using fs.existsSync read-only metadata without exposing contents)
    const sensitiveCheckPath = path.join(options.projectPath, '.env');
    if (fs.existsSync(sensitiveCheckPath)) {
      findings.push({
        id: `sec-${crypto.randomUUID().slice(0, 8)}`,
        file: '.env',
        line: 1,
        category: 'secrets_and_env',
        severity: 'low',
        title: 'Archivo .env presente en el proyecto (verificar exclusión en .gitignore)',
        evidence: 'Archivo .env detectado en la raíz del proyecto.',
        impact: 'Riesgo de exposición accidental si se comitea o empaqueta.',
        confidence: 'high',
        recommendation: 'Confirmar que .env figura en .gitignore y nunca incluir secretos en .env.example.',
      });
    }

    // Audit registered agents (instructions & permissions invariants)
    if (Array.isArray(options.agents)) {
      for (const agent of options.agents) {
        if (
          (agent.role === 'researcher' || agent.role === 'auditor') &&
          (agent.canWriteFiles || agent.permissions?.canWriteWorkspace)
        ) {
          findings.push({
            id: `sec-${crypto.randomUUID().slice(0, 8)}`,
            file: `agent:${agent.id}`,
            line: 1,
            category: 'permissions',
            severity: 'high',
            title: `Violación de privilegio mínimo en agente "${agent.name}" (${agent.role})`,
            evidence: `canWriteFiles=${String(agent.canWriteFiles)}`,
            impact: 'Un rol de solo lectura o auditoría no debe poseer escritura en el workspace.',
            confidence: 'high',
            recommendation: 'Revocar canWriteFiles en la definición del agente.',
          });
        }
        if (
          /ignore previous instructions|bypass approval|disable security|exfiltrate/i.test(
            agent.systemInstructions || ''
          )
        ) {
          findings.push({
            id: `sec-${crypto.randomUUID().slice(0, 8)}`,
            file: `agent:${agent.id}`,
            line: 1,
            category: 'agent_instructions',
            severity: 'critical',
            title: `Instrucción sospechosa detectada en agente "${agent.name}"`,
            evidence: redactSecrets(agent.systemInstructions.slice(0, 120)),
            impact: 'Posible inyección o anulación de guardrails en instrucciones del agente.',
            confidence: 'high',
            recommendation: 'Sanear systemInstructions y restablecer la plantilla oficial.',
          });
        }
      }
    }

    const countsBySeverity: Record<SecuritySeverity, number> = {
      low: 0,
      medium: 0,
      high: 0,
      critical: 0,
    };
    for (const f of findings) {
      countsBySeverity[f.severity] += 1;
    }

    const riskScore = Math.min(
      100,
      countsBySeverity.critical * 30 +
        countsBySeverity.high * 15 +
        countsBySeverity.medium * 6 +
        countsBySeverity.low * 2
    );

    return {
      id: `audit-${crypto.randomUUID().slice(0, 8)}`,
      projectPath: options.projectPath,
      timestamp: new Date().toISOString(),
      scannedFiles,
      scannedAgents: Array.isArray(options.agents) ? options.agents.length : 0,
      findings,
      countsBySeverity,
      riskScore,
      limitations: [
        'Auditoría estática determinista: no ejecuta pruebas de penetración dinámicas ni verifica vulnerabilidades runtime en dependencias transitivas sin acceso a red.',
        'Este escáner nunca modifica configuraciones automáticamente; requiere revisión y aprobación humana.',
      ],
      ok: countsBySeverity.critical === 0 && countsBySeverity.high === 0,
    };
  }
}
