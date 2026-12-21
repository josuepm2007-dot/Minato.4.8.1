import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type express from 'express';
import { isLocalLoopbackUrl } from '../netGuard.ts';
import type { ProviderRegistry } from '../providers.ts';
import { parseCookies, SESSION_COOKIE_NAME } from '../security.ts';

export interface CommunityQuotaConfig {
  dailySharedRequestsLimit: number;
  minuteSharedRequestsLimit: number;
  dataDir?: string;
}

export type ProviderResourceCategory =
  | 'byok'
  | 'local'
  | 'owner_configured'
  | 'paid_credits'
  | 'community_shared';

export interface CommunityQuotaCheckResult {
  allowed: boolean;
  tier: 'byok' | 'local' | 'community_shared';
  resourceCategory: ProviderResourceCategory;
  providerName: string;
  usedToday: number;
  dailyLimit: number;
  remainingDaily: number;
  usedLastMinute: number;
  minuteLimit: number;
  remainingMinute: number;
  reason?: string;
  alternatives?: string[];
}

export interface CommunityQuotaSnapshot {
  generatedAt: string;
  actorTier: 'byok' | 'community_shared';
  limits: {
    dailySharedRequestsLimit: number;
    minuteSharedRequestsLimit: number;
  };
  actorUsage: {
    usedToday: number;
    remainingDaily: number;
    usedLastMinute: number;
    remainingMinute: number;
  };
  sharedProviders: string[];
  ownerConfiguredProviders: string[];
  byokProviders: string[];
  localProviders: string[];
  paidCreditProviders: string[];
  guidance: string;
}

interface ActorBucket {
  dayKey: string;
  dayCount: number;
  minuteTimestamps: number[];
}

export class CommunityQuotaManager {
  private readonly buckets = new Map<string, ActorBucket>();
  private config: { dailySharedRequestsLimit: number; minuteSharedRequestsLimit: number };
  private persistPath?: string;

  constructor(config?: Partial<CommunityQuotaConfig>) {
    const envDaily = Number(process.env.MINATO_COMMUNITY_DAILY_LIMIT || 0);
    const envMinute = Number(process.env.MINATO_COMMUNITY_RPM || 0);
    this.config = {
      dailySharedRequestsLimit:
        config?.dailySharedRequestsLimit ??
        (Number.isFinite(envDaily) && envDaily > 0 ? envDaily : 80),
      minuteSharedRequestsLimit:
        config?.minuteSharedRequestsLimit ??
        (Number.isFinite(envMinute) && envMinute > 0 ? envMinute : 12),
    };
    if (config?.dataDir) {
      this.persistPath = path.join(config.dataDir, 'community-quota.json');
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as {
        buckets?: Array<[string, ActorBucket]>;
      };
      const todayKey = new Date().toISOString().slice(0, 10);
      for (const [k, b] of raw.buckets || []) {
        if (b?.dayKey === todayKey) {
          this.buckets.set(k, {
            dayKey: b.dayKey,
            dayCount: Number(b.dayCount) || 0,
            minuteTimestamps: Array.isArray(b.minuteTimestamps) ? b.minuteTimestamps : [],
          });
        }
      }
    } catch {
      // ignore corrupted quota state
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const todayKey = new Date().toISOString().slice(0, 10);
      const entries = Array.from(this.buckets.entries())
        .filter(([, b]) => b.dayKey === todayKey)
        .slice(-400);
      const tmp = `${this.persistPath}.${crypto.randomUUID().slice(0, 6)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ buckets: entries }), 'utf-8');
      fs.renameSync(tmp, this.persistPath);
    } catch {
      // non-fatal persist error
    }
  }

  resolveActorKey(req: express.Request): string {
    const cookies = parseCookies(req);
    const sessionSid =
      (req as express.Request & { minatoSession?: { sid?: string } }).minatoSession?.sid ||
      '';
    const token =
      String(req.headers['x-minato-session'] || '').trim() ||
      cookies[SESSION_COOKIE_NAME] ||
      '';
    const uidHeader = String(req.headers['x-minato-uid'] || '').trim();
    // Bind authenticated UID with server-verified session/socket so headers alone cannot spoof bypasses
    const rawIdentity =
      sessionSid ||
      (token ? `${token}:${uidHeader}` : String(req.ip || req.socket?.remoteAddress || 'local'));
    return crypto
      .createHash('sha256')
      .update(rawIdentity)
      .digest('hex')
      .slice(0, 16);
  }

  classifyResourceCategory(
    providerName: string | undefined,
    providers: ProviderRegistry
  ): ProviderResourceCategory {
    if (!providerName) {
      const firstAvail = providers.availableProviders()[0];
      if (!firstAvail) return 'community_shared';
      return this.classifyResourceCategory(firstAvail, providers);
    }
    const cfg = providers.get(providerName);
    if (!cfg) return 'community_shared';
    if (cfg.type === 'ollama' || isLocalLoopbackUrl(cfg.url)) {
      return 'local';
    }
    const pub = providers.listPublic().find((p) => p.name === providerName);
    if (pub?.source === 'session' && pub.hasKey) {
      return pub.accessTier === 'paid' ? 'paid_credits' : 'byok';
    }
    if (pub?.source === 'env' && pub.hasKey) {
      return pub.accessTier === 'paid' ? 'paid_credits' : 'owner_configured';
    }
    return 'community_shared';
  }

  classifyProviderAccess(
    providerName: string | undefined,
    providers: ProviderRegistry
  ): 'byok' | 'local' | 'community_shared' {
    const cat = this.classifyResourceCategory(providerName, providers);
    if (cat === 'local') return 'local';
    if (cat === 'byok') return 'byok';
    return 'community_shared';
  }

  private getOrCreateBucket(actorKey: string, now = Date.now()): ActorBucket {
    const dayKey = new Date(now).toISOString().slice(0, 10);
    let bucket = this.buckets.get(actorKey);
    if (!bucket || bucket.dayKey !== dayKey) {
      bucket = { dayKey, dayCount: 0, minuteTimestamps: [] };
      this.buckets.set(actorKey, bucket);
    }
    const cutoff = now - 60_000;
    bucket.minuteTimestamps = bucket.minuteTimestamps.filter((ts) => ts >= cutoff);
    if (this.buckets.size > 500) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey && oldestKey !== actorKey) {
        this.buckets.delete(oldestKey);
      }
    }
    return bucket;
  }

  private buildAlternatives(providers: ProviderRegistry): string[] {
    const pub = providers.listPublic();
    const available = new Set(providers.availableProviders());
    const altNames = pub
      .filter(
        (p) =>
          available.has(p.name) &&
          this.classifyProviderAccess(p.name, providers) !== 'community_shared'
      )
      .map((p) => p.name);
    if (!altNames.includes('Ollama')) altNames.push('Ollama (local)');
    return altNames.slice(0, 4);
  }

  checkAndConsume(
    actorKey: string,
    providerName: string | undefined,
    providers: ProviderRegistry,
    units = 1
  ): CommunityQuotaCheckResult {
    const resourceCategory = this.classifyResourceCategory(providerName, providers);
    const tier = this.classifyProviderAccess(providerName, providers);
    const resolvedName = providerName || providers.availableProviders()[0] || 'default';
    const now = Date.now();
    const bucket = this.getOrCreateBucket(actorKey, now);

    if (tier !== 'community_shared') {
      return {
        allowed: true,
        tier,
        resourceCategory,
        providerName: resolvedName,
        usedToday: bucket.dayCount,
        dailyLimit: this.config.dailySharedRequestsLimit,
        remainingDaily: Math.max(0, this.config.dailySharedRequestsLimit - bucket.dayCount),
        usedLastMinute: bucket.minuteTimestamps.length,
        minuteLimit: this.config.minuteSharedRequestsLimit,
        remainingMinute: Math.max(
          0,
          this.config.minuteSharedRequestsLimit - bucket.minuteTimestamps.length
        ),
      };
    }

    const safeUnits = Math.max(1, Math.min(10, Math.round(units)));
    if (bucket.dayCount + safeUnits > this.config.dailySharedRequestsLimit) {
      return {
        allowed: false,
        tier,
        resourceCategory,
        providerName: resolvedName,
        usedToday: bucket.dayCount,
        dailyLimit: this.config.dailySharedRequestsLimit,
        remainingDaily: Math.max(0, this.config.dailySharedRequestsLimit - bucket.dayCount),
        usedLastMinute: bucket.minuteTimestamps.length,
        minuteLimit: this.config.minuteSharedRequestsLimit,
        remainingMinute: Math.max(
          0,
          this.config.minuteSharedRequestsLimit - bucket.minuteTimestamps.length
        ),
        alternatives: this.buildAlternatives(providers),
        reason: `Límite diario comunitario alcanzado (${this.config.dailySharedRequestsLimit} solicitudes/día en recursos compartidos). Agrega tu propia API Key gratuita en Proveedores para operar sin límite comunitario.`,
      };
    }

    if (bucket.minuteTimestamps.length + safeUnits > this.config.minuteSharedRequestsLimit) {
      return {
        allowed: false,
        tier,
        resourceCategory,
        providerName: resolvedName,
        usedToday: bucket.dayCount,
        dailyLimit: this.config.dailySharedRequestsLimit,
        remainingDaily: Math.max(0, this.config.dailySharedRequestsLimit - bucket.dayCount),
        usedLastMinute: bucket.minuteTimestamps.length,
        minuteLimit: this.config.minuteSharedRequestsLimit,
        remainingMinute: Math.max(
          0,
          this.config.minuteSharedRequestsLimit - bucket.minuteTimestamps.length
        ),
        alternatives: this.buildAlternatives(providers),
        reason: `Límite por minuto de acceso comunitario (${this.config.minuteSharedRequestsLimit} req/min). Espera unos segundos o configura tu API Key propia en Proveedores.`,
      };
    }

    bucket.dayCount += safeUnits;
    for (let i = 0; i < safeUnits; i++) {
      bucket.minuteTimestamps.push(now);
    }
    this.saveToDisk();

    return {
      allowed: true,
      tier,
      resourceCategory,
      providerName: resolvedName,
      usedToday: bucket.dayCount,
      dailyLimit: this.config.dailySharedRequestsLimit,
      remainingDaily: Math.max(0, this.config.dailySharedRequestsLimit - bucket.dayCount),
      usedLastMinute: bucket.minuteTimestamps.length,
      minuteLimit: this.config.minuteSharedRequestsLimit,
      remainingMinute: Math.max(
        0,
        this.config.minuteSharedRequestsLimit - bucket.minuteTimestamps.length
      ),
    };
  }

  getStatusSnapshot(actorKey: string, providers: ProviderRegistry): CommunityQuotaSnapshot {
    const bucket = this.getOrCreateBucket(actorKey);
    const pubList = providers.listPublic();
    const availableSet = new Set(providers.availableProviders());
    const sharedProviders: string[] = [];
    const ownerConfiguredProviders: string[] = [];
    const byokProviders: string[] = [];
    const localProviders: string[] = [];
    const paidCreditProviders: string[] = [];

    for (const p of pubList) {
      if (!availableSet.has(p.name)) continue;
      const cat = this.classifyResourceCategory(p.name, providers);
      if (cat === 'byok') byokProviders.push(p.name);
      else if (cat === 'local') localProviders.push(p.name);
      else if (cat === 'owner_configured') ownerConfiguredProviders.push(p.name);
      else if (cat === 'paid_credits') paidCreditProviders.push(p.name);
      else sharedProviders.push(p.name);
    }

    return {
      generatedAt: new Date().toISOString(),
      actorTier: byokProviders.length > 0 ? 'byok' : 'community_shared',
      limits: { ...this.config },
      actorUsage: {
        usedToday: bucket.dayCount,
        remainingDaily: Math.max(0, this.config.dailySharedRequestsLimit - bucket.dayCount),
        usedLastMinute: bucket.minuteTimestamps.length,
        remainingMinute: Math.max(
          0,
          this.config.minuteSharedRequestsLimit - bucket.minuteTimestamps.length
        ),
      },
      sharedProviders,
      ownerConfiguredProviders,
      byokProviders,
      localProviders,
      paidCreditProviders,
      guidance:
        byokProviders.length > 0
          ? 'Tienes claves propias (BYOK) activas en tu sesión/Firebase privado; las llamadas BYOK y modelos locales no consumen cuota comunitaria.'
          : 'Operando con acceso comunitario compartido (resguardado por cuota persistente). Todas las capacidades y módulos están habilitados; puedes añadir tu API Key propia en Proveedores o usar Ollama/LM Studio local.',
    };
  }
}
