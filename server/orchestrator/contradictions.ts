import type { GlobalAgentExecution } from '../types.ts';

export function detectRoundContradictions(
  executions: GlobalAgentExecution[]
): string[] {
  const contradictions: string[] = [];
  const completed = executions.filter(
    (e) => e.status === 'completed' && e.output.trim().length > 0
  );
  if (completed.length < 2) return contradictions;

  const techPairs: Array<[string, RegExp, string, RegExp]> = [
    ['SQLite', /\bsqlite\b/i, 'PostgreSQL', /\bpostgres(?:ql)?\b/i],
    ['React', /\breact\b/i, 'Vue/Svelte/Angular', /\b(vue|svelte|angular)\b/i],
    ['TypeScript', /\btypescript\b/i, 'Python/Flask/FastAPI', /\b(flask|fastapi|django)\b/i],
    ['Tailwind CSS', /\btailwind\b/i, 'Bootstrap/Material UI', /\b(bootstrap|material-ui|mui)\b/i],
    ['REST API', /\brest\b/i, 'GraphQL', /\bgraphql\b/i],
    ['JWT Stateless', /\bjwt\b/i, 'Session Cookies', /\bsession\s+cookie/i],
    ['Prisma', /\bprisma\b/i, 'Drizzle ORM', /\bdrizzle\b/i],
  ];

  for (const [labelA, reA, labelB, reB] of techPairs) {
    const groupA = completed.filter((e) => reA.test(e.output) && !reB.test(e.output));
    const groupB = completed.filter((e) => reB.test(e.output) && !reA.test(e.output));
    if (groupA.length > 0 && groupB.length > 0) {
      contradictions.push(
        `Conflicto de stack (${labelA} vs ${labelB}): ${groupA.map((x) => x.agentName).join(', ')} sugiere ${labelA}, mientras ${groupB.map((x) => x.agentName).join(', ')} propone ${labelB}.`
      );
    }
  }

  const securityWarnings = completed.filter(
    (e) =>
      (e.role === 'auditor' ||
        /(appsec|secrets|dependency|permission|code_reviewer|qa_engineer)/.test(
          String(e.specializedRole || '')
        )) &&
      /\b(vulnerabilidad|riesgo crítico|bloqueador|insegur|rechazar|contradicción|secreto expuesto|xss|ssrf|sql injection)\b/i.test(
        e.output
      )
  );
  if (securityWarnings.length > 0) {
    contradictions.push(
      `Alerta de Auditoría/Calidad (${securityWarnings.map((s) => s.agentName).join(', ')}): se detectaron riesgos críticos o bloqueadores que deben resolverse antes de aplicar cambios.`
    );
  }

  // Detect conflicting file creation vs deletion or different target entrypoints
  const touchedIndexHtml = completed.filter((e) =>
    (e.touchedFiles || []).some((f) => f.endsWith('index.html'))
  );
  if (touchedIndexHtml.length > 1) {
    const paths = Array.from(
      new Set(
        touchedIndexHtml.flatMap((e) =>
          (e.touchedFiles || []).filter((f) => f.endsWith('index.html'))
        )
      )
    );
    if (paths.length > 1) {
      contradictions.push(
        `Conflicto de rutas HTML: múltiples agentes escribieron entradas distintas (${paths.join(', ')}).`
      );
    }
  }

  return contradictions;
}
