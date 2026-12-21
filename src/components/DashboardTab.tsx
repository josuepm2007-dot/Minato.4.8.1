import React, { useEffect, useState } from 'react';
import {
  Activity,
  ArrowRight,
  BarChart3,
  Bot,
  Brain,
  Cpu,
  FileText,
  FolderGit2,
  FolderTree,
  Gift,
  Image as ImageIcon,
  Layers,
  MessageSquare,
  Network,
  Plug,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type {
  AgentProfile,
  CommunityQuotaSnapshot,
  EngineeringDashboardOverview,
  GlobalSession,
  MediaAsset,
  PublicProvider,
  RepoSource,
  StoredDocumentItem,
  StudioSettings,
  TabId,
  TaskRecord,
  UsageSummarySnapshot,
} from '../types';
import { MINATO_VERSION_TAG } from '../../shared/version';
import { apiFetch, readJsonResponse } from '../utils/http';

interface DashboardTabProps {
  activeProjectPath: string;
  providers: PublicProvider[];
  availableProviders: string[];
  agents: AgentProfile[];
  globalSessions: GlobalSession[];
  tasks: TaskRecord[];
  mediaAssets: MediaAsset[];
  documents: StoredDocumentItem[];
  repos: RepoSource[];
  settings: StudioSettings;
  onNavigate: (tab: TabId) => void;
  onToggleFreeMode: (freeOnly: boolean) => Promise<void>;
  onOpenMemoryManager: () => void;
}

export function DashboardTab({
  activeProjectPath,
  providers,
  availableProviders,
  agents,
  globalSessions,
  tasks,
  mediaAssets,
  documents,
  repos,
  settings,
  onNavigate,
  onToggleFreeMode,
  onOpenMemoryManager,
}: DashboardTabProps) {
  const [usage, setUsage] = useState<UsageSummarySnapshot | null>(null);
  const [engOverview, setEngOverview] =
    useState<EngineeringDashboardOverview | null>(null);
  const [communityQuota, setCommunityQuota] =
    useState<CommunityQuotaSnapshot | null>(null);

  useEffect(() => {
    let active = true;
    apiFetch('/api/studio/usage')
      .then(async (res) => {
        if (!res.ok) return;
        const data = await readJsonResponse<UsageSummarySnapshot>(res, '');
        if (active) setUsage(data);
      })
      .catch(() => {});
    apiFetch('/api/engineering/overview')
      .then(async (res) => {
        if (!res.ok) return;
        const data = await readJsonResponse<{
          overview?: EngineeringDashboardOverview;
        }>(res, '');
        if (active && data.overview) setEngOverview(data.overview);
      })
      .catch(() => {});
    apiFetch('/api/studio/community-quota')
      .then(async (res) => {
        if (!res.ok) return;
        const data = await readJsonResponse<{
          communityQuota?: CommunityQuotaSnapshot;
        }>(res, '');
        if (active && data.communityQuota) {
          setCommunityQuota(data.communityQuota);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const enabledAgents = agents.filter((a) => a.enabled);
  const runningTasks = tasks.filter(
    (t) => t.status === 'running' || t.status === 'queued'
  );
  const recentRuns = globalSessions
    .flatMap((s) => s.runs.map((r) => ({ ...r, sessionTitle: s.title })))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 5);

  const projectName = activeProjectPath
    ? activeProjectPath.split('/').pop() || activeProjectPath
    : 'Sin proyecto activo';

  const kpiCards: Array<{
    label: string;
    value: number;
    suffix?: string;
    icon: React.ComponentType<{ size?: number; className?: string }>;
    iconBg: string;
    iconColor: string;
    accentBar: string;
  }> = [
    {
      label: 'Proveedores activos',
      value: availableProviders.length,
      suffix: `/ ${providers.length}`,
      icon: Plug,
      iconBg: 'bg-[#00BFFF]/12 ring-[#00BFFF]/25',
      iconColor: 'text-[#00BFFF]',
      accentBar: 'from-[#00BFFF] to-[#3B82F6]',
    },
    {
      label: 'Agentes listos',
      value: enabledAgents.length,
      suffix: `/ ${agents.length}`,
      icon: Bot,
      iconBg: 'bg-[#8B5CF6]/15 ring-[#A78BFA]/28',
      iconColor: 'text-[#A78BFA]',
      accentBar: 'from-[#8B5CF6] to-[#EC4899]',
    },
    {
      label: 'Tareas en curso',
      value: runningTasks.length,
      icon: Activity,
      iconBg: 'bg-[#22C55E]/12 ring-[#22C55E]/25',
      iconColor: 'text-[#22C55E]',
      accentBar: 'from-[#22C55E] to-[#00BFFF]',
    },
    {
      label: 'Documentos',
      value: documents.length,
      icon: FileText,
      iconBg: 'bg-[#3B82F6]/14 ring-[#3B82F6]/28',
      iconColor: 'text-[#60A5FA]',
      accentBar: 'from-[#3B82F6] to-[#8B5CF6]',
    },
    {
      label: 'Multimedia',
      value: mediaAssets.length,
      icon: ImageIcon,
      iconBg: 'bg-[#EC4899]/12 ring-[#EC4899]/25',
      iconColor: 'text-[#F472B6]',
      accentBar: 'from-[#EC4899] to-[#A78BFA]',
    },
    {
      label: 'Repositorios',
      value: repos.length,
      icon: FolderTree,
      iconBg: 'bg-[#F59E0B]/12 ring-[#F59E0B]/25',
      iconColor: 'text-[#FBBF24]',
      accentBar: 'from-[#F59E0B] to-[#EC4899]',
    },
  ];

  const quickLaunchers: Array<{
    tab: TabId;
    title: string;
    subtitle: string;
    icon: React.ComponentType<{ size?: number; className?: string }>;
    tileBg: string;
    iconColor: string;
    tag: string;
  }> = [
    {
      tab: 'global-chat',
      title: 'Chat Global Multi-Agente',
      subtitle: 'Ejecuta 4, 8 o más IAs en paralelo con síntesis central y DAG.',
      icon: Network,
      tileBg: 'from-[#00BFFF]/22 to-[#3B82F6]/14 ring-[#00BFFF]/30',
      iconColor: 'text-[#00BFFF]',
      tag: 'Orquestación',
    },
    {
      tab: 'chat',
      title: 'Chat IA Individual',
      subtitle: 'Conversación continua con historial, archivos y @menciones.',
      icon: MessageSquare,
      tileBg: 'from-[#8B5CF6]/24 to-[#6366F1]/14 ring-[#A78BFA]/30',
      iconColor: 'text-[#A78BFA]',
      tag: 'Asistente',
    },
    {
      tab: 'media',
      title: 'Generación Multimedia',
      subtitle: 'Crea y edita imágenes y guárdalas directo en el proyecto.',
      icon: ImageIcon,
      tileBg: 'from-[#EC4899]/22 to-[#8B5CF6]/14 ring-[#EC4899]/30',
      iconColor: 'text-[#F472B6]',
      tag: 'Visual',
    },
    {
      tab: 'repos',
      title: 'Repositorios GitHub',
      subtitle: 'Importa código vía HTTPS seguro o diagnostica proyectos.',
      icon: FolderGit2,
      tileBg: 'from-[#F59E0B]/20 to-[#EF4444]/12 ring-[#F59E0B]/30',
      iconColor: 'text-[#FBBF24]',
      tag: 'Código',
    },
    {
      tab: 'models',
      title: 'Catálogo de Modelos',
      subtitle: 'Explora capacidades, niveles gratuitos y descubre modelos.',
      icon: Cpu,
      tileBg: 'from-[#3B82F6]/24 to-[#00BFFF]/14 ring-[#3B82F6]/30',
      iconColor: 'text-[#60A5FA]',
      tag: 'Modelos',
    },
    {
      tab: 'engineering',
      title: 'Engineering Core',
      subtitle: '15 workflows, 24 categorías de skills, evals y 10 quality gates.',
      icon: ShieldCheck,
      tileBg: 'from-[#22C55E]/20 to-[#00BFFF]/12 ring-[#22C55E]/30',
      iconColor: 'text-[#4ADE80]',
      tag: 'Seguridad',
    },
  ];

  return (
    <div className="surface-canvas h-full min-h-0 overflow-y-auto px-4 py-5 sm:px-6 sm:py-6">
      <div className="mx-auto max-w-6xl space-y-6">
        {/* Hero Command Center */}
        <section className="tahoe-hero rounded-2xl p-5 sm:p-6">
          <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-center">
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="tahoe-chip border border-[#A78BFA]/30 bg-[#8B5CF6]/15 text-[#DDD6FE]">
                  <Sparkles size={11} className="text-[#00BFFF]" />
                  <span>Command Center</span>
                </span>
                <span className="tahoe-chip border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.65)] font-mono text-[#CBD5E1]">
                  {MINATO_VERSION_TAG}
                </span>
                <span
                  className={`tahoe-chip border ${
                    settings.freeModeOnly
                      ? 'border-[#22C55E]/35 bg-[#22C55E]/12 text-[#86EFAC]'
                      : 'border-[#F59E0B]/35 bg-[#F59E0B]/12 text-[#FCD34D]'
                  }`}
                >
                  {settings.freeModeOnly ? (
                    <>
                      <Gift size={11} />
                      <span>Modo 100% Gratuito</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck size={11} />
                      <span>Modo Mixto</span>
                    </>
                  )}
                </span>
                {communityQuota && (
                  <button
                    type="button"
                    onClick={() => onNavigate('providers')}
                    title={communityQuota.guidance}
                    className={`tahoe-chip border transition-colors ${
                      communityQuota.actorTier === 'byok'
                        ? 'border-[#00BFFF]/35 bg-[#00BFFF]/12 text-[#7DD3FC] hover:bg-[#00BFFF]/20'
                        : 'border-[#3B82F6]/35 bg-[#3B82F6]/12 text-[#93C5FD] hover:bg-[#3B82F6]/20'
                    }`}
                  >
                    <span>
                      {communityQuota.actorTier === 'byok'
                        ? `BYOK Privado (${communityQuota.byokProviders.length})`
                        : `Cuota Comunitaria (${communityQuota.actorUsage.remainingDaily}/${communityQuota.limits.dailySharedRequestsLimit})`}
                    </span>
                  </button>
                )}
              </div>

              <div>
                <h1 className="brand-gradient font-display text-[26px] font-bold tracking-tight sm:text-[30px]">
                  MINATO Beta
                </h1>
                <p className="mt-1.5 max-w-2xl text-[13.5px] leading-relaxed text-[#CBD5E1]">
                  Estudio de ingeniería multi-agente con persistencia híbrida, continuidad Chat Global ↔ Live Studio, recuperación inteligente y diagnóstico unificado en tiempo real.
                </p>
              </div>

              {communityQuota && (
                <p className="max-w-2xl text-[12px] text-[#98A8CA]">
                  {communityQuota.guidance}
                </p>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2.5 lg:max-w-[340px] lg:justify-end">
              <button
                type="button"
                onClick={() => onNavigate('global-chat')}
                className="btn-base btn-primary px-4 py-2 text-[13px]"
              >
                <Network size={15} />
                Abrir Chat Global
              </button>
              <button
                type="button"
                onClick={() => onNavigate('live-studio')}
                className="btn-base px-3.5 py-2 text-[12.5px] text-[#7DD3FC]"
              >
                Live Studio
              </button>
              <button
                type="button"
                onClick={onOpenMemoryManager}
                className="btn-base px-3.5 py-2 text-[12.5px] text-[#DDD6FE]"
              >
                <Brain size={14} />
                Memoria
              </button>
              <button
                type="button"
                onClick={() => onToggleFreeMode(!settings.freeModeOnly)}
                className="btn-base px-3.5 py-2 text-[12.5px] text-[#98A8CA]"
              >
                {settings.freeModeOnly
                  ? 'Permitir modelos de pago'
                  : 'Solo gratuitos'}
              </button>
            </div>
          </div>
        </section>

        {/* Bento KPI Row */}
        <section className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 lg:grid-cols-6">
          {kpiCards.map((card) => {
            const Icon = card.icon;
            return (
              <div key={card.label} className="tahoe-kpi rounded-2xl p-4">
                <div
                  className={`pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r opacity-75 ${card.accentBar}`}
                />
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[11.5px] font-medium leading-tight text-[#98A8CA]">
                    {card.label}
                  </span>
                  <div
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ring-1 ${card.iconBg}`}
                  >
                    <Icon size={14} className={card.iconColor} />
                  </div>
                </div>
                <div className="font-display tabular-nums mt-3 flex items-baseline gap-1 text-[24px] font-bold tracking-tight text-[#F1F5FF]">
                  <span>{card.value}</span>
                  {card.suffix && (
                    <span className="text-[12.5px] font-medium text-[#64759B]">
                      {card.suffix}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </section>

        {/* Live Telemetry Strip */}
        {usage && (
          <section className="glass-card rounded-2xl p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#00BFFF]/14 ring-1 ring-[#00BFFF]/30">
                  <BarChart3 size={15} className="text-[#00BFFF]" />
                </div>
                <div>
                  <h2 className="text-[13.5px] font-semibold text-[#F1F5FF]">
                    Observabilidad en Tiempo Real
                  </h2>
                  <p className="text-[11px] text-[#64759B]">
                    Consumo consolidado y tasa de éxito actual
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 font-mono text-[11.5px] tabular-nums">
                <span className="tahoe-chip border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] text-[#E2E8F0]">
                  Tokens {new Intl.NumberFormat('es-ES').format(usage.totals.totalTokens)}
                </span>
                <span className="tahoe-chip border border-[#00BFFF]/25 bg-[#00BFFF]/10 text-[#7DD3FC]">
                  ${(usage.totals.estimatedCostUsd || 0).toFixed(4)}
                </span>
                <span className="tahoe-chip border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.72)] text-[#CBD5E1]">
                  {usage.totals.avgLatencyMs || 0}ms prom.
                </span>
                <span className="tahoe-chip border border-[#22C55E]/25 bg-[#22C55E]/10 text-[#86EFAC]">
                  Éxito{' '}
                  {usage.totals.requests > 0
                    ? `${Math.round((usage.totals.successfulRequests / usage.totals.requests) * 100)}%`
                    : '—'}
                </span>
              </div>
            </div>

            {usage.byProvider.some((p) => p.requests > 0) && (
              <div className="mt-4 overflow-x-auto">
                <svg
                  viewBox="0 0 640 42"
                  className="h-auto w-full min-w-[420px]"
                  role="img"
                  aria-label="Resumen de disponibilidad por proveedor"
                >
                  {usage.byProvider
                    .filter((p) => p.requests > 0)
                    .slice(0, 4)
                    .map((p, idx) => {
                      const x = idx * 160;
                      const pct = Math.max(0, Math.min(100, p.availabilityPct ?? 100));
                      const fill = pct >= 90 ? '#22c55e' : pct >= 60 ? '#f59e0b' : '#ef4444';
                      return (
                        <g key={p.providerName} transform={`translate(${x}, 2)`}>
                          <text x="0" y="12" fill="#cbd5e1" fontSize="10" fontFamily="monospace">
                            {p.providerName.slice(0, 14)} ({pct}%)
                          </text>
                          <rect x="0" y="20" width="144" height="8" rx="4" fill="#1e293b" />
                          <rect
                            x="0"
                            y="20"
                            width={Math.round((pct / 100) * 144)}
                            height="8"
                            rx="4"
                            fill={fill}
                          />
                        </g>
                      );
                    })}
                </svg>
              </div>
            )}
          </section>
        )}

        {/* Engineering Core Health Matrix */}
        {engOverview && (
          <section className="glass-card rounded-2xl p-4 sm:p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#22C55E]/14 ring-1 ring-[#22C55E]/30">
                  <ShieldCheck size={15} className="text-[#22C55E]" />
                </div>
                <div>
                  <h2 className="text-[13.5px] font-semibold text-[#F1F5FF]">
                    MINATO Engineering Core
                  </h2>
                  <p className="text-[11px] text-[#64759B]">
                    Estado real de ejecución, skills, calidad e integridad local
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('engineering')}
                className="btn-base px-3 py-1.5 text-[12px] text-[#7DD3FC]"
              >
                Abrir Consola
                <ArrowRight size={13} />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
                <div className="text-[11px] text-[#98A8CA]">Éxito de Runs</div>
                <div className="font-mono tabular-nums mt-1.5 text-[14px] font-semibold text-[#F1F5FF]">
                  {engOverview.runs.successRatePct !== null
                    ? `${engOverview.runs.successRatePct}%`
                    : 'Sin datos'}
                </div>
                <div className="mt-0.5 text-[10.5px] text-[#64759B]">
                  {engOverview.runs.completedRuns}/{engOverview.runs.totalRuns} ok
                </div>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
                <div className="text-[11px] text-[#98A8CA]">Skills Activas</div>
                <div className="font-mono tabular-nums mt-1.5 text-[14px] font-semibold text-[#00BFFF]">
                  {engOverview.skills.active}/{engOverview.skills.total}
                </div>
                <div className="mt-0.5 text-[10.5px] text-[#64759B]">
                  {engOverview.workflows.catalogCount} workflows
                </div>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
                <div className="text-[11px] text-[#98A8CA]">Aprendizajes</div>
                <div className="font-mono tabular-nums mt-1.5 text-[14px] font-semibold text-[#22C55E]">
                  {engOverview.learnings.approved} aprob.
                </div>
                <div className="mt-0.5 text-[10.5px] text-[#64759B]">
                  {engOverview.learnings.candidate} cand. · {engOverview.learnings.evaluating} eval.
                </div>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
                <div className="text-[11px] text-[#98A8CA]">Evaluaciones</div>
                <div className="font-mono tabular-nums mt-1.5 text-[14px] font-semibold text-[#A78BFA]">
                  {engOverview.evaluations.avgScore !== null
                    ? `${Math.round(engOverview.evaluations.avgScore * 100)}%`
                    : 'Sin evals'}
                </div>
                <div className="mt-0.5 text-[10.5px] text-[#64759B]">
                  Regresiones: {engOverview.evaluations.regressionsDetected}
                </div>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
                <div className="text-[11px] text-[#98A8CA]">Incidentes</div>
                <div className="font-mono tabular-nums mt-1.5 text-[14px] font-semibold text-[#F59E0B]">
                  {engOverview.incidents.resolved}/{engOverview.incidents.total}
                </div>
                <div className="mt-0.5 text-[10.5px] text-[#64759B]">
                  Rollbacks: {engOverview.incidents.rolledBack}
                </div>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.68)] p-3">
                <div className="text-[11px] text-[#98A8CA]">Persistencia</div>
                <div
                  className={`font-mono mt-1.5 text-[14px] font-semibold ${
                    engOverview.persistence.healthy
                      ? 'text-[#22C55E]'
                      : 'text-[#EF4444]'
                  }`}
                >
                  {engOverview.persistence.healthy ? 'Integridad OK' : 'Revisar'}
                </div>
                <div className="mt-0.5 text-[10.5px] text-[#64759B]">
                  Backups: {engOverview.persistence.backupCount}
                </div>
              </div>
            </div>

            {(engOverview.latestQualityGate || engOverview.latestWorkflowRun) && (
              <div className="mt-3 grid grid-cols-1 gap-2.5 text-[11px] sm:grid-cols-2">
                {engOverview.latestQualityGate && (
                  <div className="rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.58)] px-3.5 py-2 font-mono text-[#CBD5E1]">
                    Quality Gate:{' '}
                    <span className="font-semibold text-[#F59E0B]">
                      {engOverview.latestQualityGate.overallStatus}
                    </span>{' '}
                    (PASS {engOverview.latestQualityGate.passCount} · FAIL{' '}
                    {engOverview.latestQualityGate.failCount} · WARN{' '}
                    {engOverview.latestQualityGate.warningCount})
                  </div>
                )}
                {engOverview.latestWorkflowRun && (
                  <div className="rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.58)] px-3.5 py-2 font-mono text-[#CBD5E1]">
                    Workflow:{' '}
                    <span className="font-semibold text-[#A78BFA]">
                      /{engOverview.latestWorkflowRun.workflowId}
                    </span>{' '}
                    · {engOverview.latestWorkflowRun.status} (
                    {engOverview.latestWorkflowRun.touchedFilesCount} archivo(s))
                  </div>
                )}
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#64759B]">
              <span>
                Dominios: Arq {engOverview.agents.byDomain.architecture} · Dev{' '}
                {engOverview.agents.byDomain.development} · Cal{' '}
                {engOverview.agents.byDomain.quality} · Seg{' '}
                {engOverview.agents.byDomain.security} · Int{' '}
                {engOverview.agents.byDomain.intelligence}
              </span>
              <span>{engOverview.usage.costNotice}</span>
            </div>
          </section>
        )}

        {/* Quick Launchers Bento Grid */}
        <section className="space-y-3.5">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-[15.5px] font-semibold tracking-tight text-[#F1F5FF]">
              Módulos del estudio
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('agents')}
              className="text-[12px] font-medium text-[#A78BFA] hover:text-[#00BFFF]"
            >
              Ver los {agents.length} agentes →
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:grid-cols-3">
            {quickLaunchers.map((card) => {
              const Icon = card.icon;
              return (
                <button
                  key={card.tab}
                  type="button"
                  onClick={() => onNavigate(card.tab)}
                  className="tahoe-module-card group flex flex-col justify-between rounded-2xl p-4 text-left"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <div
                        className={`flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br ring-1 ${card.tileBg}`}
                      >
                        <Icon size={18} className={card.iconColor} />
                      </div>
                      <span className="tahoe-chip border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.55)] text-[10.5px] text-[#98A8CA]">
                        {card.tag}
                      </span>
                    </div>
                    <h3 className="font-display mt-3.5 text-[14.5px] font-semibold text-[#F1F5FF]">
                      {card.title}
                    </h3>
                    <p className="mt-1 text-[12.5px] leading-relaxed text-[#98A8CA]">
                      {card.subtitle}
                    </p>
                  </div>
                  <div className="mt-3.5 flex items-center gap-1.5 text-[11.5px] font-medium text-[#7DD3FC] opacity-80 transition-opacity group-hover:opacity-100">
                    <span>Abrir módulo</span>
                    <ArrowRight
                      size={13}
                      className="transition-transform group-hover:translate-x-1"
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Bottom Split: Agents Roster + Recent Global Runs */}
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="glass-card flex min-w-0 flex-col rounded-2xl p-4 sm:p-5">
            <div className="mb-3.5 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Layers size={15} className="shrink-0 text-[#A78BFA]" />
                <h3 className="truncate text-[13.5px] font-semibold text-[#F1F5FF]">
                  Equipo de agentes ({enabledAgents.length} activos)
                </h3>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('agents')}
                className="shrink-0 text-[12px] font-medium text-[#00BFFF] hover:underline"
              >
                Administrar
              </button>
            </div>
            <div className="space-y-2">
              {agents.slice(0, 6).map((ag) => (
                <div
                  key={ag.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.58)] px-3.5 py-2.5 text-[12px]"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full ring-2 ring-white/10"
                        style={{ backgroundColor: ag.color || '#00BFFF' }}
                      />
                      <span className="truncate font-semibold text-[#F1F5FF]">
                        {ag.name}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate pl-4.5 text-[11px] text-[#64759B]">
                      {ag.specialty}
                    </div>
                  </div>
                  <div className="shrink-0 rounded-md border border-[var(--border-hairline)] bg-[rgba(19,26,48,0.75)] px-2 py-0.5 font-mono text-[10.5px] text-[#CBD5E1]">
                    {ag.providerName || 'Auto'}
                    {ag.modelId ? ` · ${ag.modelId.slice(0, 18)}` : ''}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="glass-card flex min-w-0 flex-col rounded-2xl p-4 sm:p-5">
            <div className="mb-3.5 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Network size={15} className="shrink-0 text-[#00BFFF]" />
                <h3 className="truncate text-[13.5px] font-semibold text-[#F1F5FF]">
                  Últimas ejecuciones globales
                </h3>
              </div>
              <span className="shrink-0 truncate rounded-md border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.65)] px-2 py-0.5 font-mono text-[10.5px] text-[#98A8CA]">
                {projectName}
              </span>
            </div>

            {recentRuns.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-[rgba(167,139,250,0.22)] bg-[rgba(8,12,26,0.42)] p-6 text-center text-[12.5px] leading-relaxed text-[#98A8CA]">
                Aún no hay ejecuciones globales registradas. Lanza una instrucción paralela en Chat Global para coordinar varios modelos a la vez.
              </div>
            ) : (
              <div className="space-y-2">
                {recentRuns.map((run) => (
                  <button
                    key={run.id}
                    type="button"
                    onClick={() => onNavigate('global-chat')}
                    className="flex w-full items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[rgba(8,12,26,0.58)] px-3.5 py-2.5 text-left transition-colors hover:border-[#00BFFF]/38"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[12.5px] font-medium text-[#F1F5FF]">
                        {run.instruction}
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-[#64759B]">
                        {run.sessionTitle} · Modo {run.mode} ·{' '}
                        {run.rounds.length} ronda(s)
                      </div>
                    </div>
                    <span
                      className={`tahoe-chip shrink-0 border font-mono text-[10.5px] ${
                        run.status === 'completed'
                          ? 'border-[#22C55E]/30 bg-[#22C55E]/12 text-[#86EFAC]'
                          : run.status === 'error'
                            ? 'border-[#EF4444]/30 bg-[#EF4444]/12 text-[#FCA5A5]'
                            : run.status === 'cancelled'
                              ? 'border-[#F59E0B]/30 bg-[#F59E0B]/12 text-[#FCD34D]'
                              : 'border-[#00BFFF]/30 bg-[#00BFFF]/12 text-[#7DD3FC]'
                      }`}
                    >
                      {run.status}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
