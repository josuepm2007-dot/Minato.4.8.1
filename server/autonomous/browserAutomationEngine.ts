import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MINATO_VERSION } from '../../shared/version.ts';
import { SearchEngineRegistry } from '../capabilities/webResearch.ts';
import { safeFetch } from '../netGuard.ts';
import type { ExecutionVerifier } from './executionVerifier.ts';
import type { AutonomousPermissionManager } from './permissionManager.ts';
import type {
  BrowserEngineStatus,
  BrowserInteractiveActionRequest,
  BrowserInteractiveActionResult,
  BrowserResearchComparison,
  BrowserSitePolicy,
  BrowserTabState,
} from './types.ts';

const execFileAsync = promisify(execFile);

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

export function extractDomSnapshot(html: string, baseUrl: string): {
  title: string;
  description: string;
  headings: string[];
  links: Array<{ text: string; href: string }>;
  forms: Array<{ action: string; method: string; fields: string[] }>;
  tablesCount: number;
  textPreview: string;
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]).slice(0, 160) : baseUrl;

  const descMatch = html.match(
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["'][^>]*>/i
  );
  const description = descMatch ? decodeHtmlEntities(descMatch[1]).slice(0, 320) : '';

  const headings: string[] = [];
  const headingRe = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi;
  let hm: RegExpExecArray | null;
  while ((hm = headingRe.exec(html)) !== null && headings.length < 20) {
    const text = stripTags(hm[1]);
    if (text) headings.push(text.slice(0, 140));
  }

  const links: Array<{ text: string; href: string }> = [];
  const linkRe = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = linkRe.exec(html)) !== null && links.length < 40) {
    const rawHref = lm[1].trim();
    if (/^(javascript|data|mailto|tel):/i.test(rawHref)) continue;
    let absHref = rawHref;
    try {
      absHref = new URL(rawHref, baseUrl).toString();
    } catch {
      continue;
    }
    const text = stripTags(lm[2]).slice(0, 100) || absHref;
    links.push({ text, href: absHref });
  }

  const forms: Array<{ action: string; method: string; fields: string[] }> = [];
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let fm: RegExpExecArray | null;
  while ((fm = formRe.exec(html)) !== null && forms.length < 10) {
    const attrs = fm[1];
    const body = fm[2];
    const actionMatch = attrs.match(/action=["']([^"']*)["']/i);
    const methodMatch = attrs.match(/method=["']([^"']*)["']/i);
    const fields: string[] = [];
    const inputRe = /<(?:input|select|textarea)\b[^>]*name=["']([^"']+)["'][^>]*>/gi;
    let im: RegExpExecArray | null;
    while ((im = inputRe.exec(body)) !== null && fields.length < 20) {
      fields.push(im[1]);
    }
    forms.push({
      action: actionMatch ? actionMatch[1] : baseUrl,
      method: (methodMatch ? methodMatch[1] : 'GET').toUpperCase(),
      fields,
    });
  }

  const tablesCount = (html.match(/<table\b/gi) || []).length;
  const textPreview = stripTags(html).slice(0, 2800);

  return { title, description, headings, links, forms, tablesCount, textPreview };
}

function validateLoopbackControlUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('El endpoint de control del navegador debe usar http:// o https://.');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error('Por seguridad, solo se permiten endpoints CDP/WebDriver en loopback (localhost / 127.0.0.1).');
  }
  return parsed.origin;
}

async function fetchJsonWithTimeout<T>(url: string, init: RequestInit = {}, timeoutMs = 4000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} en ${url}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function sendCdpWsCommand(
  wsUrl: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 8000
): Promise<Record<string, unknown>> {
  const WsCtor = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (!WsCtor) {
    throw new Error('WebSocket nativo no disponible en este runtime de Node.js.');
  }
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const id = Math.floor(Math.random() * 1_000_000) + 1;
    let settled = false;
    const ws = new WsCtor(wsUrl);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`Timeout CDP (${method}) tras ${timeoutMs}ms.`));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id, method, params }));
    });
    ws.addEventListener('message', (ev) => {
      if (settled) return;
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (msg.id === id) {
          settled = true;
          clearTimeout(timer);
          try { ws.close(); } catch { /* ignore */ }
          if (msg.error) reject(new Error(msg.error.message || `Error CDP en ${method}`));
          else resolve(msg.result || {});
        }
      } catch {
        // Ignore unrelated frames
      }
    });
    ws.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Error de conexión WebSocket CDP en ${method}.`));
    });
  });
}

export class BrowserAutomationEngine {
  private readonly permissions: AutonomousPermissionManager;
  private readonly verifier: ExecutionVerifier;
  private tabs = new Map<string, BrowserTabState>();
  private historyLog: Array<{
    id: string;
    ownerUid: string;
    action: string;
    url?: string;
    query?: string;
    ok: boolean;
    summary: string;
    durationMs: number;
    timestamp: string;
  }> = [];

  private cdpEndpointUrl?: string;
  private firefoxWebDriverUrl?: string;
  private firefoxSessionId?: string;
  private lastLocalBrowsersCount = 0;
  private lastCdpConnected = false;
  private lastFirefoxConnected = false;
  private sitePolicies = new Map<string, BrowserSitePolicy>();

  constructor(options: {
    permissions: AutonomousPermissionManager;
    verifier: ExecutionVerifier;
    cdpEndpointUrl?: string;
    firefoxWebDriverUrl?: string;
  }) {
    this.permissions = options.permissions;
    this.verifier = options.verifier;
    this.cdpEndpointUrl = options.cdpEndpointUrl || process.env.MINATO_CDP_ENDPOINT?.trim() || undefined;
    this.firefoxWebDriverUrl =
      options.firefoxWebDriverUrl || process.env.MINATO_FIREFOX_WEBDRIVER_URL?.trim() || undefined;
  }

  getCachedSummary() {
    return {
      localBrowsersCount: this.lastLocalBrowsersCount,
      cdpConnected: this.lastCdpConnected,
      firefoxWebDriverConnected: this.lastFirefoxConnected,
    };
  }

  configureEndpoints(input: { cdpEndpointUrl?: string; firefoxWebDriverUrl?: string }): void {
    if (input.cdpEndpointUrl !== undefined) {
      this.cdpEndpointUrl = input.cdpEndpointUrl.trim()
        ? validateLoopbackControlUrl(input.cdpEndpointUrl)
        : undefined;
    }
    if (input.firefoxWebDriverUrl !== undefined) {
      this.firefoxWebDriverUrl = input.firefoxWebDriverUrl.trim()
        ? validateLoopbackControlUrl(input.firefoxWebDriverUrl)
        : undefined;
    }
  }

  private normalizeDomain(raw: string): string {
    const cleaned = raw.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    if (!cleaned || !/^[a-z0-9.-]+$/.test(cleaned)) {
      throw new Error('Dominio inválido para política de navegación.');
    }
    return cleaned;
  }

  getSitePolicies(): BrowserSitePolicy[] {
    return Array.from(this.sitePolicies.values()).sort((a, b) => a.domain.localeCompare(b.domain));
  }

  setSitePolicy(domain: string, mode: BrowserSitePolicy['mode']): BrowserSitePolicy {
    const norm = this.normalizeDomain(domain);
    const entry: BrowserSitePolicy = {
      domain: norm,
      mode,
      updatedAt: new Date().toISOString(),
    };
    this.sitePolicies.set(norm, entry);
    return entry;
  }

  removeSitePolicy(domain: string): boolean {
    const norm = domain.trim().toLowerCase();
    return this.sitePolicies.delete(norm);
  }

  evaluateSitePolicy(url: string): BrowserSitePolicy['mode'] {
    try {
      const host = new URL(url).hostname.toLowerCase();
      const exact = this.sitePolicies.get(host);
      if (exact) return exact.mode;
      for (const [domain, policy] of this.sitePolicies.entries()) {
        if (host === domain || host.endsWith(`.${domain}`)) {
          return policy.mode;
        }
      }
    } catch {
      return 'ask';
    }
    return 'auto_read';
  }

  private async probeBinary(bin: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('which', [bin], { timeout: 2000 });
      return stdout.trim().split('\n')[0]?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private async probeCdp(): Promise<BrowserEngineStatus['cdpEndpoint']> {
    const raw = this.cdpEndpointUrl;
    if (!raw) {
      this.lastCdpConnected = false;
      return { configured: false, connected: false };
    }
    try {
      const origin = validateLoopbackControlUrl(raw);
      const version = await fetchJsonWithTimeout<{ Browser?: string; webSocketDebuggerUrl?: string }>(
        `${origin}/json/version`,
        {},
        2500
      );
      let remoteTabsCount = 0;
      try {
        const list = await fetchJsonWithTimeout<Array<{ id: string; type?: string }>>(
          `${origin}/json/list`,
          {},
          2500
        );
        remoteTabsCount = Array.isArray(list) ? list.filter((t) => !t.type || t.type === 'page').length : 0;
      } catch {
        // Non-fatal
      }
      this.lastCdpConnected = true;
      return {
        configured: true,
        connected: true,
        url: origin,
        browserVersion: version.Browser,
        remoteTabsCount,
      };
    } catch (err) {
      this.lastCdpConnected = false;
      return {
        configured: true,
        connected: false,
        url: raw,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async probeFirefoxWebDriver(): Promise<BrowserEngineStatus['firefoxWebDriver']> {
    const raw = this.firefoxWebDriverUrl;
    if (!raw) {
      this.lastFirefoxConnected = false;
      return { configured: false, connected: false };
    }
    try {
      const origin = validateLoopbackControlUrl(raw);
      const status = await fetchJsonWithTimeout<{
        value?: {
          ready?: boolean;
          message?: string;
          capabilities?: { webSocketUrl?: string };
        };
      }>(`${origin}/status`, {}, 2500);
      const ready = Boolean(status?.value?.ready ?? true);
      const webSocketUrl =
        typeof status?.value?.capabilities?.webSocketUrl === 'string' &&
        status.value.capabilities.webSocketUrl.trim()
          ? status.value.capabilities.webSocketUrl.trim()
          : undefined;
      this.lastFirefoxConnected = true;
      return {
        configured: true,
        connected: true,
        url: origin,
        ready,
        bidiSupported: Boolean(webSocketUrl),
        webSocketUrl,
        sessionId: this.firefoxSessionId,
      };
    } catch (err) {
      this.lastFirefoxConnected = false;
      return {
        configured: true,
        connected: false,
        url: raw,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getStatus(ownerUid = 'local'): Promise<BrowserEngineStatus> {
    const limits = this.permissions.getResourceLimits(ownerUid);
    const specs = [
      { name: 'Firefox', binary: 'firefox', recommended: true, note: 'Navegador principal del usuario (adaptador W3C WebDriver / geckodriver local).' },
      { name: 'Chromium', binary: 'chromium', recommended: false, note: 'Compatible con adaptador CDP local (MINATO_CDP_ENDPOINT).' },
      { name: 'Google Chrome', binary: 'google-chrome', recommended: false, note: 'Compatible con adaptador CDP local.' },
      { name: 'Brave', binary: 'brave-browser', recommended: false, note: 'Opcional compatible con Chromium CDP.' },
    ];
    const [localBrowsers, cdpEndpoint, firefoxWebDriver] = await Promise.all([
      Promise.all(
        specs.map(async (s) => {
          const binPath = await this.probeBinary(s.binary);
          return {
            name: s.name,
            binary: s.binary,
            available: Boolean(binPath),
            path: binPath,
            recommended: s.recommended,
            note: binPath ? s.note : `${s.name} no instalado en este entorno. No se descarga ni duplica automáticamente.`,
          };
        })
      ),
      this.probeCdp(),
      this.probeFirefoxWebDriver(),
    ]);

    this.lastLocalBrowsersCount = localBrowsers.filter((b) => b.available).length;
    const realBrowserSession = cdpEndpoint.connected || firefoxWebDriver.connected;

    return {
      httpDomEngine: {
        available: true,
        description:
          'Motor HTTP/DOM seguro integrado (SSRF-safe vía netGuard) con historial de pestañas, navegación por enlaces, extracción estructural y comparación multi-fuente.',
      },
      localBrowsers,
      cdpEndpoint,
      firefoxWebDriver,
      interactiveCapabilities: {
        realBrowserSession,
        click: true, // link-follow on http_dom; CSS click on CDP/WebDriver
        type: realBrowserSession,
        scroll: true,
        forms: realBrowserSession,
        tabs: true,
        screenshot: realBrowserSession,
        waitForElement: true,
      },
      activeTabCount: this.listTabs(ownerUid).length,
      maxTabs: limits.maxConcurrentBrowserTabs,
    };
  }

  listTabs(ownerUid = 'local'): BrowserTabState[] {
    return Array.from(this.tabs.values())
      .filter((t) => t.ownerUid === ownerUid)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  listHistory(ownerUid = 'local', limit = 40) {
    return this.historyLog
      .filter((h) => h.ownerUid === ownerUid)
      .slice(-Math.max(1, Math.min(100, limit)))
      .reverse();
  }

  async closeTabAsync(tabId: string, ownerUid = 'local'): Promise<boolean> {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.ownerUid !== ownerUid) return false;
    try {
      if (tab.engine === 'cdp_remote' && tab.remoteTargetId && this.cdpEndpointUrl) {
        const origin = validateLoopbackControlUrl(this.cdpEndpointUrl);
        await fetch(`${origin}/json/close/${encodeURIComponent(tab.remoteTargetId)}`).catch(() => {});
      }
      if (tab.engine === 'firefox_webdriver' && tab.sessionId && this.firefoxWebDriverUrl) {
        const origin = validateLoopbackControlUrl(this.firefoxWebDriverUrl);
        await fetch(`${origin}/session/${encodeURIComponent(tab.sessionId)}`, { method: 'DELETE' }).catch(() => {});
        if (this.firefoxSessionId === tab.sessionId) this.firefoxSessionId = undefined;
      }
    } catch {
      // Best-effort remote teardown
    }
    this.tabs.delete(tabId);
    return true;
  }

  closeTab(tabId: string, ownerUid = 'local'): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.ownerUid !== ownerUid) return false;
    this.tabs.delete(tabId);
    return true;
  }

  private recordHistory(entry: Omit<(typeof this.historyLog)[number], 'id' | 'timestamp'>): void {
    this.historyLog.push({
      ...entry,
      id: `bh-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
    });
    if (this.historyLog.length > 200) {
      this.historyLog = this.historyLog.slice(-150);
    }
  }

  private async ensureFirefoxSession(): Promise<{ origin: string; sessionId: string }> {
    if (!this.firefoxWebDriverUrl) {
      throw new Error('MINATO_FIREFOX_WEBDRIVER_URL no configurado.');
    }
    const origin = validateLoopbackControlUrl(this.firefoxWebDriverUrl);
    if (this.firefoxSessionId) {
      return { origin, sessionId: this.firefoxSessionId };
    }
    const created = await fetchJsonWithTimeout<{ value?: { sessionId?: string } }>(
      `${origin}/session`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capabilities: { alwaysMatch: { browserName: 'firefox' } } }),
      },
      8000
    );
    const sid = created?.value?.sessionId;
    if (!sid) throw new Error('geckodriver no devolvió un sessionId válido.');
    this.firefoxSessionId = sid;
    this.lastFirefoxConnected = true;
    return { origin, sessionId: sid };
  }

  async openAndExtract(input: {
    url: string;
    tabId?: string;
    ownerUid?: string;
    preferEngine?: 'auto' | 'http_dom' | 'cdp_remote' | 'firefox_webdriver';
    signal?: AbortSignal;
  }): Promise<BrowserTabState> {
    const ownerUid = input.ownerUid?.trim() || 'local';
    const limits = this.permissions.getResourceLimits(ownerUid);
    const t0 = Date.now();

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(input.url.trim());
    } catch {
      throw new Error('URL inválida. Usa un enlace completo con https:// o http://.');
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new Error('Solo se permiten URLs con protocolo http: o https:.');
    }
    const siteMode = this.evaluateSitePolicy(parsedUrl.toString());
    if (siteMode === 'blocked') {
      throw new Error(`Acceso bloqueado por política de sitio para "${parsedUrl.hostname}".`);
    }

    const existing = input.tabId ? this.tabs.get(input.tabId) : undefined;
    if (existing && existing.ownerUid !== ownerUid) {
      throw new Error('No autorizado para modificar esta pestaña.');
    }
    if (!existing && this.listTabs(ownerUid).length >= limits.maxConcurrentBrowserTabs) {
      throw new Error(
        `Límite de pestañas alcanzado para el perfil ${limits.profile} (${limits.maxConcurrentBrowserTabs}). Cierra una pestaña antes de abrir otra.`
      );
    }

    // Try Firefox WebDriver if explicitly requested or available when preferEngine='auto'
    const prefer = input.preferEngine || 'http_dom';
    if (prefer === 'firefox_webdriver' || (prefer === 'auto' && this.firefoxWebDriverUrl)) {
      const wdProbe = await this.probeFirefoxWebDriver();
      if (wdProbe.connected) {
        const { origin, sessionId } = await this.ensureFirefoxSession();
        await fetchJsonWithTimeout(
          `${origin}/session/${encodeURIComponent(sessionId)}/url`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: parsedUrl.toString() }),
          },
          limits.defaultTimeoutMs
        );
        const [titleRes, sourceRes] = await Promise.all([
          fetchJsonWithTimeout<{ value?: string }>(`${origin}/session/${encodeURIComponent(sessionId)}/title`, {}, 5000),
          fetchJsonWithTimeout<{ value?: string }>(`${origin}/session/${encodeURIComponent(sessionId)}/source`, {}, 8000),
        ]);
        const html = String(sourceRes.value || '').slice(0, 260_000);
        const injectionCheck = this.permissions.detectPromptInjection(html.slice(0, 20_000));
        const snap = extractDomSnapshot(html, parsedUrl.toString());
        const tabId = existing?.id || `tab-${crypto.randomUUID().slice(0, 8)}`;
        const tab: BrowserTabState = {
          id: tabId,
          ownerUid,
          title: String(titleRes.value || snap.title || parsedUrl.hostname),
          url: parsedUrl.toString(),
          engine: 'firefox_webdriver',
          sessionId,
          status: 'ready',
          history: [...(existing?.history || []).slice(0, (existing?.historyIndex ?? -1) + 1), parsedUrl.toString()].slice(-20),
          historyIndex: Math.min(19, (existing?.historyIndex ?? -1) + 1),
          scrollOffset: 0,
          summary: snap.description || snap.textPreview.slice(0, 260),
          headings: snap.headings,
          links: snap.links,
          linksCount: snap.links.length,
          forms: snap.forms,
          formsCount: snap.forms.length,
          tablesCount: snap.tablesCount,
          extractedTextPreview: injectionCheck.flagged
            ? `[Contenido externo filtrado por posible inyección de instrucciones]\n${this.permissions.wrapUntrustedContent(parsedUrl.hostname, snap.textPreview.slice(0, 1200)).content}`
            : snap.textPreview,
          promptInjectionFlagged: injectionCheck.flagged,
          updatedAt: new Date().toISOString(),
        };
        this.tabs.set(tabId, tab);
        this.verifier.recordActivity({
          ownerUid,
          engine: 'browser',
          agentName: 'Browser Automation Engine',
          action: 'open_firefox_webdriver',
          toolName: 'firefox_webdriver',
          status: 'COMPLETED',
          durationMs: Date.now() - t0,
          detail: injectionCheck.flagged
            ? `Firefox WebDriver abrió ${tab.url} [ALERTA: posible inyección de prompt filtrada]`
            : `Firefox WebDriver abrió ${tab.url}`,
          evidenceCount: 1,
        });
        return tab;
      }
      if (prefer === 'firefox_webdriver') {
        throw new Error(wdProbe.error || 'Firefox WebDriver no está conectado.');
      }
    }

    // Try CDP Remote if explicitly requested or available when preferEngine='auto'
    if (prefer === 'cdp_remote' || (prefer === 'auto' && this.cdpEndpointUrl)) {
      const cdpProbe = await this.probeCdp();
      if (cdpProbe.connected && cdpProbe.url) {
        const target = await fetchJsonWithTimeout<{ id: string; webSocketDebuggerUrl?: string; title?: string; url?: string }>(
          `${cdpProbe.url}/json/new?${encodeURIComponent(parsedUrl.toString())}`,
          { method: 'PUT' },
          6000
        );
        let html = '';
        if (target.webSocketDebuggerUrl) {
          const evalRes = await sendCdpWsCommand(
            target.webSocketDebuggerUrl,
            'Runtime.evaluate',
            { expression: 'document.documentElement.outerHTML', returnByValue: true },
            8000
          );
          const resultObj = evalRes.result as { value?: unknown } | undefined;
          html = String(resultObj?.value || '').slice(0, 260_000);
        }
        const rawCdpHtml = html || `<title>${target.title || parsedUrl.hostname}</title>`;
        const injectionCheck = this.permissions.detectPromptInjection(rawCdpHtml.slice(0, 20_000));
        const snap = extractDomSnapshot(rawCdpHtml, parsedUrl.toString());
        const tabId = existing?.id || `tab-${crypto.randomUUID().slice(0, 8)}`;
        const tab: BrowserTabState = {
          id: tabId,
          ownerUid,
          title: snap.title || target.title || parsedUrl.hostname,
          url: target.url || parsedUrl.toString(),
          engine: 'cdp_remote',
          remoteTargetId: target.id,
          status: 'ready',
          history: [...(existing?.history || []).slice(0, (existing?.historyIndex ?? -1) + 1), parsedUrl.toString()].slice(-20),
          historyIndex: Math.min(19, (existing?.historyIndex ?? -1) + 1),
          scrollOffset: 0,
          summary: snap.description || snap.textPreview.slice(0, 260),
          headings: snap.headings,
          links: snap.links,
          linksCount: snap.links.length,
          forms: snap.forms,
          formsCount: snap.forms.length,
          tablesCount: snap.tablesCount,
          extractedTextPreview: injectionCheck.flagged
            ? `[Contenido externo filtrado por posible inyección de instrucciones]\n${this.permissions.wrapUntrustedContent(parsedUrl.hostname, snap.textPreview.slice(0, 1200)).content}`
            : snap.textPreview,
          promptInjectionFlagged: injectionCheck.flagged,
          updatedAt: new Date().toISOString(),
        };
        this.tabs.set(tabId, tab);
        this.verifier.recordActivity({
          ownerUid,
          engine: 'browser',
          agentName: 'Browser Automation Engine',
          action: 'open_cdp_remote',
          toolName: 'cdp_remote',
          status: 'COMPLETED',
          durationMs: Date.now() - t0,
          detail: injectionCheck.flagged
            ? `CDP abrió ${tab.url} (target ${target.id}) [ALERTA: posible inyección de prompt filtrada]`
            : `CDP abrió ${tab.url} (target ${target.id})`,
          evidenceCount: 1,
        });
        return tab;
      }
      if (prefer === 'cdp_remote') {
        throw new Error(cdpProbe.error || 'CDP no está conectado.');
      }
    }

    const tabId = existing?.id || `tab-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const tab: BrowserTabState = existing || {
      id: tabId,
      ownerUid,
      title: parsedUrl.hostname,
      url: parsedUrl.toString(),
      engine: 'http_dom',
      status: 'loading',
      history: [],
      historyIndex: -1,
      scrollOffset: 0,
      headings: [],
      linksCount: 0,
      formsCount: 0,
      tablesCount: 0,
      extractedTextPreview: '',
      links: [],
      forms: [],
      updatedAt: now,
    };
    tab.status = 'loading';
    tab.url = parsedUrl.toString();
    tab.updatedAt = now;
    this.tabs.set(tabId, tab);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limits.defaultTimeoutMs);
    const onAbort = () => controller.abort();
    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await safeFetch(
        parsedUrl.toString(),
        {
          method: 'GET',
          headers: {
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
            'User-Agent': `Minato-Autonomous-Browser/${MINATO_VERSION}`,
          },
          signal: controller.signal,
        },
        { allowLocal: false, allowRedirects: true, maxRedirects: 3 }
      );

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} al abrir ${parsedUrl.hostname}`);
      }

      const rawBody = (await res.text()).slice(0, 260_000);
      const injectionCheck = this.permissions.detectPromptInjection(rawBody.slice(0, 20_000));
      const snap = extractDomSnapshot(rawBody, parsedUrl.toString());

      tab.title = snap.title || parsedUrl.hostname;
      tab.summary = snap.description || snap.textPreview.slice(0, 260);
      tab.headings = snap.headings;
      tab.links = snap.links;
      tab.linksCount = snap.links.length;
      tab.forms = snap.forms;
      tab.formsCount = snap.forms.length;
      tab.tablesCount = snap.tablesCount;
      tab.scrollOffset = 0;
      tab.extractedTextPreview = injectionCheck.flagged
        ? `[Contenido externo filtrado por posible inyección de instrucciones]\n${this.permissions.wrapUntrustedContent(parsedUrl.hostname, snap.textPreview.slice(0, 1200)).content}`
        : snap.textPreview;
      tab.promptInjectionFlagged = injectionCheck.flagged;
      tab.status = 'ready';
      tab.lastError = undefined;
      tab.history = [...tab.history.slice(0, tab.historyIndex + 1), parsedUrl.toString()].slice(-20);
      tab.historyIndex = tab.history.length - 1;
      tab.updatedAt = new Date().toISOString();

      const durationMs = Date.now() - t0;
      const evidence = this.verifier.createEvidence({
        type: 'dom_extract',
        label: `Extracción web: ${tab.title}`,
        verified: true,
        url: tab.url,
        detail: `HTTP ${res.status}, ${tab.linksCount} enlaces, ${tab.formsCount} formularios, ${tab.headings.length} encabezados.`,
      });
      this.verifier.recordActivity({
        ownerUid,
        engine: 'browser',
        agentName: 'Browser Automation Engine',
        action: 'open_and_extract',
        toolName: 'http_dom_engine',
        status: 'COMPLETED',
        durationMs,
        detail: evidence.detail,
        evidenceCount: 1,
      });
      this.recordHistory({
        ownerUid,
        action: 'open_url',
        url: tab.url,
        ok: true,
        summary: tab.title,
        durationMs,
      });

      return tab;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - t0;
      tab.status = 'error';
      tab.lastError = msg;
      tab.updatedAt = new Date().toISOString();
      this.recordHistory({
        ownerUid,
        action: 'open_url',
        url: parsedUrl.toString(),
        ok: false,
        summary: msg,
        durationMs,
      });
      this.verifier.recordActivity({
        ownerUid,
        engine: 'browser',
        agentName: 'Browser Automation Engine',
        action: 'open_and_extract',
        toolName: 'http_dom_engine',
        status: 'FAILED',
        durationMs,
        detail: msg,
        evidenceCount: 0,
      });
      throw new Error(msg);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
    }
  }

  async performAction(
    req: BrowserInteractiveActionRequest,
    ownerUid = 'local'
  ): Promise<BrowserInteractiveActionResult> {
    const t0 = Date.now();
    const tab = req.tabId ? this.tabs.get(req.tabId) : undefined;
    if (req.tabId && (!tab || tab.ownerUid !== ownerUid)) {
      return {
        ok: false,
        executed: false,
        engine: 'http_dom',
        action: req.action,
        error: 'Pestaña no encontrada o no autorizada.',
        durationMs: Date.now() - t0,
      };
    }

    if (req.action === 'submit_form') {
      const approved = this.permissions.consumeApprovedRequest(req.approvalId, ownerUid, 'browser_interact');
      if (!approved) {
        const apr = this.permissions.requestApproval({
          ownerUid,
          category: 'browser_interact',
          title: 'Aprobar envío de formulario web',
          description: `Se solicita enviar un formulario en ${tab?.url || req.url || 'página actual'}.`,
          target: tab?.url || req.url || 'browser',
          payloadSummary: { action: req.action, selector: req.selector },
        });
        return {
          ok: false,
          executed: false,
          engine: tab?.engine || 'http_dom',
          action: req.action,
          requiresApproval: true,
          approvalRequest: apr,
          error: 'El envío de formularios requiere aprobación explícita del usuario.',
          durationMs: Date.now() - t0,
        };
      }
    }

    try {
      if (req.action === 'navigate') {
        if (!req.url) throw new Error('Se requiere URL para navegar.');
        const updated = await this.openAndExtract({
          url: req.url,
          tabId: tab?.id,
          ownerUid,
          preferEngine: tab?.engine === 'firefox_webdriver' ? 'firefox_webdriver' : tab?.engine === 'cdp_remote' ? 'cdp_remote' : 'http_dom',
        });
        const evidence = this.verifier.createEvidence({
          type: 'dom_extract',
          label: `Navegar a ${updated.url}`,
          verified: updated.status === 'ready',
          url: updated.url,
          detail: updated.title,
        });
        return { ok: true, executed: true, engine: updated.engine, action: 'navigate', tab: updated, evidence, durationMs: Date.now() - t0 };
      }

      if (!tab) {
        throw new Error('Se requiere un tabId activo para esta acción.');
      }

      // --- Firefox WebDriver Live Actions ---
      if (tab.engine === 'firefox_webdriver' && tab.sessionId && this.firefoxWebDriverUrl) {
        const origin = validateLoopbackControlUrl(this.firefoxWebDriverUrl);
        const sBase = `${origin}/session/${encodeURIComponent(tab.sessionId)}`;

        if (req.action === 'back') await fetchJsonWithTimeout(`${sBase}/back`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        else if (req.action === 'forward') await fetchJsonWithTimeout(`${sBase}/forward`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        else if (req.action === 'reload') await fetchJsonWithTimeout(`${sBase}/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        else if (req.action === 'click' || req.action === 'submit_form') {
          if (!req.selector) throw new Error('Se requiere selector CSS.');
          const elRes = await fetchJsonWithTimeout<{ value?: Record<string, string> }>(`${sBase}/element`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ using: 'css selector', value: req.selector }),
          });
          const elId = Object.values(elRes.value || {})[0];
          if (!elId) throw new Error(`Elemento no encontrado: ${req.selector}`);
          await fetchJsonWithTimeout(`${sBase}/element/${encodeURIComponent(elId)}/click`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          });
        } else if (req.action === 'type') {
          if (!req.selector) throw new Error('Se requiere selector CSS.');
          const elRes = await fetchJsonWithTimeout<{ value?: Record<string, string> }>(`${sBase}/element`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ using: 'css selector', value: req.selector }),
          });
          const elId = Object.values(elRes.value || {})[0];
          if (!elId) throw new Error(`Elemento no encontrado: ${req.selector}`);
          await fetchJsonWithTimeout(`${sBase}/element/${encodeURIComponent(elId)}/value`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: req.text || '' }),
          });
        } else if (req.action === 'scroll') {
          const dy = (req.direction === 'up' ? -1 : 1) * Math.max(100, Math.min(2000, req.amount ?? 500));
          await fetchJsonWithTimeout(`${sBase}/execute/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ script: 'window.scrollBy(0, arguments[0]); return window.scrollY;', args: [dy] }),
          });
        } else if (req.action === 'screenshot') {
          const shot = await fetchJsonWithTimeout<{ value?: string }>(`${sBase}/screenshot`, {}, 8000);
          const evidence = this.verifier.createEvidence({
            type: 'screenshot',
            label: `Captura Firefox (${tab.title})`,
            verified: Boolean(shot.value),
            url: tab.url,
            detail: `Captura PNG base64 recibida (${(shot.value || '').length} chars).`,
          });
          return {
            ok: Boolean(shot.value),
            executed: true,
            engine: 'firefox_webdriver',
            action: 'screenshot',
            tab,
            data: { base64Png: shot.value },
            evidence,
            durationMs: Date.now() - t0,
          };
        }

        const [urlRes, titleRes, sourceRes] = await Promise.all([
          fetchJsonWithTimeout<{ value?: string }>(`${sBase}/url`, {}, 5000),
          fetchJsonWithTimeout<{ value?: string }>(`${sBase}/title`, {}, 5000),
          fetchJsonWithTimeout<{ value?: string }>(`${sBase}/source`, {}, 8000),
        ]);
        const snap = extractDomSnapshot(String(sourceRes.value || '').slice(0, 260_000), String(urlRes.value || tab.url));
        tab.url = String(urlRes.value || tab.url);
        tab.title = String(titleRes.value || snap.title);
        tab.headings = snap.headings;
        tab.links = snap.links;
        tab.linksCount = snap.links.length;
        tab.forms = snap.forms;
        tab.formsCount = snap.forms.length;
        tab.tablesCount = snap.tablesCount;
        tab.extractedTextPreview = snap.textPreview;
        tab.updatedAt = new Date().toISOString();
        const evidence = this.verifier.createEvidence({
          type: 'dom_extract',
          label: `Firefox WebDriver: ${req.action}`,
          verified: true,
          url: tab.url,
          detail: `Acción ejecutada en sesión real ${tab.sessionId}.`,
        });
        return { ok: true, executed: true, engine: 'firefox_webdriver', action: req.action, tab, evidence, durationMs: Date.now() - t0 };
      }

      // --- CDP Remote Live Actions ---
      if (tab.engine === 'cdp_remote' && tab.remoteTargetId && this.cdpEndpointUrl) {
        const origin = validateLoopbackControlUrl(this.cdpEndpointUrl);
        const list = await fetchJsonWithTimeout<Array<{ id: string; webSocketDebuggerUrl?: string }>>(`${origin}/json/list`, {}, 4000);
        const target = list.find((t) => t.id === tab.remoteTargetId);
        if (!target?.webSocketDebuggerUrl) {
          throw new Error('La pestaña remota CDP ya no está conectada.');
        }

        if (req.action === 'screenshot') {
          const shot = await sendCdpWsCommand(target.webSocketDebuggerUrl, 'Page.captureScreenshot', { format: 'png' }, 8000);
          const b64 = String(shot.data || '');
          const evidence = this.verifier.createEvidence({
            type: 'screenshot',
            label: `Captura Chromium CDP (${tab.title})`,
            verified: Boolean(b64),
            url: tab.url,
            detail: `Captura PNG base64 recibida (${b64.length} chars).`,
          });
          return { ok: Boolean(b64), executed: true, engine: 'cdp_remote', action: 'screenshot', tab, data: { base64Png: b64 }, evidence, durationMs: Date.now() - t0 };
        }

        const safeSelector = JSON.stringify(req.selector || '');
        const safeText = JSON.stringify(req.text || '');
        let expr = 'document.documentElement.outerHTML';
        if (req.action === 'reload') expr = 'location.reload(); "reloaded"';
        else if (req.action === 'back') expr = 'history.back(); "back"';
        else if (req.action === 'forward') expr = 'history.forward(); "forward"';
        else if (req.action === 'click' || req.action === 'submit_form') {
          expr = `(() => { const el = document.querySelector(${safeSelector}); if (!el) throw new Error('Elemento no encontrado'); el.click(); return 'clicked'; })()`;
        } else if (req.action === 'type') {
          expr = `(() => { const el = document.querySelector(${safeSelector}); if (!el) throw new Error('Elemento no encontrado'); el.focus(); el.value = ${safeText}; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return 'typed'; })()`;
        } else if (req.action === 'scroll') {
          const dy = (req.direction === 'up' ? -1 : 1) * Math.max(100, Math.min(2000, req.amount ?? 500));
          expr = `window.scrollBy(0, ${dy}); String(window.scrollY)`;
        }

        await sendCdpWsCommand(target.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: expr, returnByValue: true }, 8000);
        const domRes = await sendCdpWsCommand(target.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true }, 8000);
        const html = String((domRes.result as { value?: unknown } | undefined)?.value || '').slice(0, 260_000);
        const snap = extractDomSnapshot(html, tab.url);
        tab.title = snap.title;
        tab.headings = snap.headings;
        tab.links = snap.links;
        tab.linksCount = snap.links.length;
        tab.forms = snap.forms;
        tab.formsCount = snap.forms.length;
        tab.extractedTextPreview = snap.textPreview;
        tab.updatedAt = new Date().toISOString();
        const evidence = this.verifier.createEvidence({
          type: 'dom_extract',
          label: `CDP: ${req.action}`,
          verified: true,
          url: tab.url,
          detail: `Acción ejecutada vía CDP WebSocket.`,
        });
        return { ok: true, executed: true, engine: 'cdp_remote', action: req.action, tab, evidence, durationMs: Date.now() - t0 };
      }

      // --- HTTP/DOM Fallback Honest Interactive Operations ---
      if (req.action === 'back') {
        if (tab.historyIndex <= 0) throw new Error('No hay página anterior en el historial.');
        tab.historyIndex -= 1;
        const targetUrl = tab.history[tab.historyIndex];
        const updated = await this.openAndExtract({ url: targetUrl, tabId: tab.id, ownerUid });
        return { ok: true, executed: true, engine: 'http_dom', action: 'back', tab: updated, durationMs: Date.now() - t0 };
      }

      if (req.action === 'forward') {
        if (tab.historyIndex >= tab.history.length - 1) throw new Error('No hay página siguiente en el historial.');
        tab.historyIndex += 1;
        const targetUrl = tab.history[tab.historyIndex];
        const updated = await this.openAndExtract({ url: targetUrl, tabId: tab.id, ownerUid });
        return { ok: true, executed: true, engine: 'http_dom', action: 'forward', tab: updated, durationMs: Date.now() - t0 };
      }

      if (req.action === 'reload' || req.action === 'get_dom') {
        const updated = req.action === 'reload'
          ? await this.openAndExtract({ url: tab.url, tabId: tab.id, ownerUid })
          : tab;
        return { ok: true, executed: true, engine: 'http_dom', action: req.action, tab: updated, durationMs: Date.now() - t0 };
      }

      if (req.action === 'scroll') {
        const delta = (req.direction === 'up' ? -1 : 1) * Math.max(100, Math.min(2000, req.amount ?? 500));
        tab.scrollOffset = Math.max(0, (tab.scrollOffset || 0) + delta);
        tab.updatedAt = new Date().toISOString();
        return {
          ok: true,
          executed: true,
          engine: 'http_dom',
          action: 'scroll',
          tab,
          data: { scrollOffset: tab.scrollOffset, note: 'Scroll virtual sobre vista previa HTTP/DOM.' },
          durationMs: Date.now() - t0,
        };
      }

      if (req.action === 'click') {
        const query = (req.text || req.selector || '').trim().toLowerCase();
        if (!query) throw new Error('Indica el texto o URL parcial del enlace a seguir.');
        const match = tab.links.find(
          (l) => l.text.toLowerCase().includes(query) || l.href.toLowerCase().includes(query)
        );
        if (!match) {
          throw new Error(`No se encontró ningún enlace que coincida con "${req.text || req.selector}" en la pestaña actual.`);
        }
        const updated = await this.openAndExtract({ url: match.href, tabId: tab.id, ownerUid });
        const evidence = this.verifier.createEvidence({
          type: 'dom_extract',
          label: `Seguir enlace: ${match.text}`,
          verified: updated.status === 'ready',
          url: updated.url,
          detail: `Enlace seguido en motor HTTP/DOM (${updated.title}).`,
        });
        return { ok: true, executed: true, engine: 'http_dom', action: 'click', tab: updated, evidence, durationMs: Date.now() - t0 };
      }

      if (req.action === 'wait') {
        const needle = (req.text || req.selector || '').trim().toLowerCase();
        const found = !needle || tab.extractedTextPreview.toLowerCase().includes(needle) || tab.title.toLowerCase().includes(needle);
        return {
          ok: found,
          executed: true,
          engine: 'http_dom',
          action: 'wait',
          tab,
          data: { found, needle },
          error: found ? undefined : `Texto "${req.text || req.selector}" no encontrado en el contenido extraído.`,
          durationMs: Date.now() - t0,
        };
      }

      throw new Error(
        `La acción "${req.action}" requiere una sesión real de navegador (Firefox WebDriver vía MINATO_FIREFOX_WEBDRIVER_URL o Chromium CDP vía MINATO_CDP_ENDPOINT). El motor HTTP/DOM no simula escritura DOM, capturas ni envío de formularios.`
      );
    } catch (err: unknown) {
      return {
        ok: false,
        executed: false,
        engine: tab?.engine || 'http_dom',
        action: req.action,
        tab,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0,
      };
    }
  }

  async researchAndCompare(input: {
    query: string;
    maxSources?: number;
    ownerUid?: string;
    signal?: AbortSignal;
  }): Promise<BrowserResearchComparison> {
    const ownerUid = input.ownerUid?.trim() || 'local';
    const maxSources = Math.max(1, Math.min(5, input.maxSources ?? 4));
    const t0 = Date.now();
    const task = this.verifier.createTask({
      ownerUid,
      goal: `Investigación y comparación web: ${input.query}`,
      engine: 'browser',
      agentName: 'Browser Automation Engine',
      status: 'RUNNING',
    });

    try {
      const registry = new SearchEngineRegistry();
      const searchResult = await registry.searchMultiEngine(input.query, {
        maxTotalHits: maxSources,
        maxResultsPerEngine: Math.max(2, maxSources),
        signal: input.signal,
      });

      const candidates = (searchResult.hits || []).slice(0, maxSources);
      const sources: BrowserResearchComparison['sources'] = [];

      for (const item of candidates) {
        if (input.signal?.aborted) {
          throw new Error('Investigación cancelada por el usuario.');
        }
        try {
          const tab = await this.openAndExtract({
            url: item.url,
            ownerUid,
            signal: input.signal,
          });
          sources.push({
            title: tab.title || item.title,
            url: item.url,
            status: 'ok',
            summary: tab.summary || item.snippet || '',
            highlights: tab.headings.slice(0, 5),
          });
        } catch (err) {
          sources.push({
            title: item.title,
            url: item.url,
            status: 'failed',
            summary: item.snippet || '',
            highlights: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const okSources = sources.filter((s) => s.status === 'ok');
      const reportLines: string[] = [
        `# Informe comparativo: ${input.query}`,
        ``,
        `- **Fuentes analizadas**: ${sources.length} (${okSources.length} abiertas correctamente)`,
        `- **Generado**: ${new Date().toISOString()}`,
        ``,
        `## Tabla comparativa`,
        `| Fuente | Estado | Resumen |`,
        `| --- | --- | --- |`,
        ...sources.map(
          (s) =>
            `| [${s.title.replace(/\|/g, '/')}](${s.url}) | ${s.status === 'ok' ? 'Verificada' : 'Error'} | ${(s.summary || s.error || '-').replace(/\n|\|/g, ' ').slice(0, 140)} |`
        ),
        ``,
        `## Hallazgos principales`,
        ...sources.map((s) => {
          const hs = s.highlights.length > 0 ? s.highlights.map((h) => `  - ${h}`).join('\n') : '  - Sin encabezados extraídos.';
          return `### ${s.title}\n- URL: ${s.url}\n- Estado: ${s.status}\n${hs}`;
        }),
      ];

      const reportMarkdown = reportLines.join('\n');
      const durationMs = Date.now() - t0;

      const ev = this.verifier.createEvidence({
        type: 'report',
        label: `Informe comparativo (${okSources.length}/${sources.length} fuentes)`,
        verified: okSources.length > 0,
        detail: `Consulta: "${input.query}" — ${sources.length} fuentes procesadas.`,
      });
      this.verifier.updateTask(task.id, {
        status: okSources.length > 0 ? 'COMPLETED' : 'PARTIALLY_COMPLETED',
        addTool: 'web_research+http_dom_engine',
        addAction: `Investigadas ${sources.length} fuentes para "${input.query}"`,
        addEvidence: ev,
        addCheck: {
          check: 'Al menos una fuente web extraída correctamente',
          passed: okSources.length > 0,
          detail: `${okSources.length} fuente(s) con extracción DOM exitosa.`,
          evidenceId: ev.id,
        },
        resultSummary: `Informe generado con ${sources.length} fuente(s).`,
        durationMs,
      });

      this.recordHistory({
        ownerUid,
        action: 'research_compare',
        query: input.query,
        ok: okSources.length > 0,
        summary: `${okSources.length}/${sources.length} fuentes comparadas`,
        durationMs,
      });

      return {
        query: input.query,
        totalSourcesOpened: okSources.length,
        sources,
        reportMarkdown,
        generatedAt: new Date().toISOString(),
        durationMs,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.verifier.updateTask(task.id, {
        status: input.signal?.aborted ? 'CANCELLED' : 'FAILED',
        addError: msg,
        durationMs: Date.now() - t0,
      });
      throw new Error(msg);
    }
  }
}
