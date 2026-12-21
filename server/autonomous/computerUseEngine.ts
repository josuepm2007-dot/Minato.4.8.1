import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { computeFileSha256Safe, type ExecutionVerifier } from './executionVerifier.ts';
import type { AutonomousPermissionManager } from './permissionManager.ts';
import type { ComputerUseLinuxWorker } from './computerUseLinuxWorker.ts';
import type {
  AccessibilityNode,
  DesktopActionRequest,
  DesktopActionResult,
  DesktopActionVerification,
  DesktopEnvironmentReport,
  DesktopRouteDiagnostics,
  DisplayGeometry,
  DisplayMonitorInfo,
  Point,
  ToolProbeResult,
} from './types.ts';

const execFileAsync = promisify(execFile);

const ALLOWED_LAUNCH_APPS = new Set([
  'firefox',
  'chromium',
  'google-chrome',
  'brave-browser',
  'dolphin',
  'kate',
  'konsole',
  'kwrite',
  'okular',
  'systemsettings',
]);

const SAFE_KEY_TOKEN_RE = /^[a-zA-Z0-9_]+$/;

async function probeBinary(bin: string): Promise<{ available: boolean; path?: string }> {
  try {
    const { stdout } = await execFileAsync('which', [bin], { timeout: 2500 });
    const found = stdout.trim().split('\n')[0]?.trim();
    return found ? { available: true, path: found } : { available: false };
  } catch {
    return { available: false };
  }
}

async function probeAtSpi(): Promise<boolean> {
  try {
    const py = await probeBinary('python3');
    if (!py.available) return false;
    const { stdout } = await execFileAsync(
      'python3',
      ['-c', 'import gi; gi.require_version("Atspi","2.0"); from gi.repository import Atspi; print("OK")'],
      { timeout: 3000 }
    );
    return stdout.trim().includes('OK');
  } catch {
    return false;
  }
}

export function resolveDesktopCoordinates(
  point: Point,
  coordinateSpace: 'logical' | 'physical' = 'logical',
  geometry?: DisplayGeometry
): { x: number; y: number; coordinateSpace: 'logical' | 'physical'; scaleFactor: number } {
  const scaleFactor = geometry && geometry.scaleFactor > 0 ? geometry.scaleFactor : 1;
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error('Coordenadas inválidas (se requieren números finitos).');
  }
  const maxW = geometry ? Math.max(geometry.physicalWidth, geometry.logicalWidth) : 16_384;
  const maxH = geometry ? Math.max(geometry.physicalHeight, geometry.logicalHeight) : 16_384;

  const targetX = coordinateSpace === 'logical' ? Math.round(point.x * scaleFactor) : Math.round(point.x);
  const targetY = coordinateSpace === 'logical' ? Math.round(point.y * scaleFactor) : Math.round(point.y);

  if (targetX < 0 || targetY < 0 || targetX > maxW || targetY > maxH) {
    throw new Error(
      `Coordenadas (${targetX}, ${targetY}) fuera de los límites del escritorio (${maxW}x${maxH}).`
    );
  }
  return { x: targetX, y: targetY, coordinateSpace, scaleFactor };
}

export function parseKscreenDoctorOutput(raw: string): DisplayGeometry | undefined {
  const monitors: DisplayMonitorInfo[] = [];
  const blocks = raw.split(/Output:\s+/i).slice(1);
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const nameMatch = block.match(/^\d+\s+(\S+)/);
    const geomMatch = block.match(/Geometry:\s*(-?\d+),(-?\d+)\s+(\d+)x(\d+)/i);
    const scaleMatch = block.match(/Scale:\s*([0-9.]+)/i);
    const primary = /\bprimary\b/i.test(block);
    if (!geomMatch) continue;
    const x = Number(geomMatch[1]);
    const y = Number(geomMatch[2]);
    const width = Number(geomMatch[3]);
    const height = Number(geomMatch[4]);
    const scale = scaleMatch ? Math.max(0.5, Number(scaleMatch[1]) || 1) : 1;
    monitors.push({
      id: nameMatch ? nameMatch[1] : `output-${i + 1}`,
      primary,
      width,
      height,
      x,
      y,
      scale,
    });
  }
  if (monitors.length === 0) return undefined;
  const primary = monitors.find((m) => m.primary) || monitors[0];
  const logicalWidth = Math.max(...monitors.map((m) => m.x + m.width));
  const logicalHeight = Math.max(...monitors.map((m) => m.y + m.height));
  const scaleFactor = primary.scale || 1;
  return {
    monitors,
    logicalWidth,
    logicalHeight,
    physicalWidth: Math.round(logicalWidth * scaleFactor),
    physicalHeight: Math.round(logicalHeight * scaleFactor),
    scaleFactor,
    source: 'kscreen-doctor',
  };
}

export function parseXrandrOutput(raw: string): DisplayGeometry | undefined {
  const monitors: DisplayMonitorInfo[] = [];
  const lineRe = /^(\S+)\s+connected(?:\s+(primary))?\s+(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/gm;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(raw)) !== null) {
    monitors.push({
      id: m[1],
      primary: Boolean(m[2]),
      width: Number(m[3]),
      height: Number(m[4]),
      x: Number(m[5]),
      y: Number(m[6]),
      scale: 1,
    });
  }
  if (monitors.length === 0) return undefined;
  const width = Math.max(...monitors.map((mon) => mon.x + mon.width));
  const height = Math.max(...monitors.map((mon) => mon.y + mon.height));
  return {
    monitors,
    logicalWidth: width,
    logicalHeight: height,
    physicalWidth: width,
    physicalHeight: height,
    scaleFactor: 1,
    source: 'xrandr',
  };
}

export class ComputerUseEngine {
  private readonly permissions: AutonomousPermissionManager;
  private readonly verifier: ExecutionVerifier;
  private readonly captureDir: string;
  private linuxWorker?: ComputerUseLinuxWorker;
  private lastProbe?: DesktopEnvironmentReport;
  private lastProbeMs = 0;
  private actionVerifications = new Map<string, DesktopActionVerification>();
  private lastCapturePath?: string;

  constructor(options: {
    permissions: AutonomousPermissionManager;
    verifier: ExecutionVerifier;
    captureDir: string;
    linuxWorker?: ComputerUseLinuxWorker;
  }) {
    this.permissions = options.permissions;
    this.verifier = options.verifier;
    this.captureDir = options.captureDir;
    this.linuxWorker = options.linuxWorker;
  }

  setLinuxWorker(worker: ComputerUseLinuxWorker): void {
    this.linuxWorker = worker;
  }

  private async probeDisplayGeometry(hasTool: (name: string) => boolean): Promise<DisplayGeometry | undefined> {
    try {
      if (hasTool('kscreen-doctor')) {
        const { stdout } = await execFileAsync('kscreen-doctor', ['-o'], { timeout: 3000 });
        const parsed = parseKscreenDoctorOutput(stdout);
        if (parsed) return parsed;
      }
      if (hasTool('xrandr')) {
        const { stdout } = await execFileAsync('xrandr', ['--query'], { timeout: 3000 });
        const parsed = parseXrandrOutput(stdout);
        if (parsed) return parsed;
      }
    } catch {
      // Geometry unavailable
    }
    return undefined;
  }

  async probeEnvironment(force = false): Promise<DesktopEnvironmentReport> {
    if (!force && this.lastProbe && Date.now() - this.lastProbeMs < 15_000) {
      return this.lastProbe;
    }

    const sessionType = (process.env.XDG_SESSION_TYPE || '').trim() || 'headless';
    const waylandDisplay = (process.env.WAYLAND_DISPLAY || '').trim() || null;
    const x11Display = (process.env.DISPLAY || '').trim() || null;
    const desktop = (process.env.XDG_CURRENT_DESKTOP || process.env.DESKTOP_SESSION || '').trim() || 'none';
    const isWayland = sessionType.toLowerCase() === 'wayland' || Boolean(waylandDisplay);
    const isKdePlasma = /kde|plasma/i.test(desktop) || Boolean(process.env.KDE_FULL_SESSION);
    const hasDisplaySession = Boolean(waylandDisplay || x11Display);

    const binarySpecs: Array<{ name: string; purpose: string; waylandCompatible: boolean; note?: string }> = [
      { name: 'spectacle', purpose: 'Captura de pantalla KDE Plasma 6', waylandCompatible: true },
      { name: 'grim', purpose: 'Captura de pantalla Wayland (wlroots)', waylandCompatible: true },
      { name: 'kscreen-doctor', purpose: 'Geometría y escalado DPI de monitores KDE Plasma 6', waylandCompatible: true },
      { name: 'kdotool', purpose: 'Listar y enfocar ventanas en KWin Wayland', waylandCompatible: true },
      { name: 'qdbus6', purpose: 'Control D-Bus KDE Plasma 6 / KWin', waylandCompatible: true },
      { name: 'qdbus', purpose: 'Control D-Bus KDE Plasma / KWin', waylandCompatible: true },
      { name: 'wl-copy', purpose: 'Escritura portapapeles Wayland', waylandCompatible: true },
      { name: 'wl-paste', purpose: 'Lectura portapapeles Wayland', waylandCompatible: true },
      { name: 'wtype', purpose: 'Entrada de teclado virtual Wayland', waylandCompatible: true },
      { name: 'ydotool', purpose: 'Entrada de ratón/clics/scroll/arrastre/teclado uinput Wayland', waylandCompatible: true },
      { name: 'xdg-open', purpose: 'Abrir aplicaciones y URLs mediante XDG', waylandCompatible: true },
      { name: 'xrandr', purpose: 'Geometría de monitores X11/XWayland', waylandCompatible: false },
      {
        name: 'xdotool',
        purpose: 'Automatización X11 (NO universal en Wayland)',
        waylandCompatible: false,
        note: 'Solo funciona en ventanas XWayland/X11, no es solución universal en Wayland.',
      },
      { name: 'computer-use-linux', purpose: 'Backend nativo Rust Linux (AT-SPI, KWin DBus, portal, uinput, doctor JSON)', waylandCompatible: true },
      { name: 'xdg-desktop-portal', purpose: 'Portal XDG RemoteDesktop/ScreenCast para Wayland', waylandCompatible: true },
      { name: 'wlr-randr', purpose: 'Geometría de monitores Wayland (wlroots)', waylandCompatible: true },
      { name: 'firefox', purpose: 'Navegador Firefox principal del usuario', waylandCompatible: true },
      { name: 'chromium', purpose: 'Navegador Chromium opcional (CDP)', waylandCompatible: true },
      { name: 'google-chrome', purpose: 'Navegador Chrome opcional (CDP)', waylandCompatible: true },
      { name: 'brave-browser', purpose: 'Navegador Brave opcional (CDP)', waylandCompatible: true },
    ];

    const probed = await Promise.all(
      binarySpecs.map(async (spec): Promise<ToolProbeResult> => {
        const res = await probeBinary(spec.name);
        return {
          name: spec.name,
          available: res.available,
          path: res.path,
          purpose: spec.purpose,
          waylandCompatible: spec.waylandCompatible,
          note: spec.note,
        };
      })
    );

    const hasTool = (name: string) => probed.some((t) => t.name === name && t.available);
    const atSpiOk = hasDisplaySession ? await probeAtSpi() : false;
    const displayGeometry = hasDisplaySession ? await this.probeDisplayGeometry(hasTool) : undefined;

    const capabilities = {
      screenshot: hasDisplaySession && (hasTool('spectacle') || hasTool('grim')),
      windowList: hasDisplaySession && (hasTool('kdotool') || hasTool('qdbus6') || hasTool('qdbus')),
      windowFocus: hasDisplaySession && hasTool('kdotool'),
      textInput: hasDisplaySession && (hasTool('wtype') || hasTool('ydotool')),
      pointerControl: hasDisplaySession && hasTool('ydotool'),
      keyboardShortcuts: hasDisplaySession && (hasTool('wtype') || hasTool('ydotool')),
      clipboard: hasDisplaySession && (hasTool('wl-copy') || hasTool('wl-paste')),
      appLaunch: hasDisplaySession && (hasTool('xdg-open') || hasTool('firefox')),
      atSpiAccessibility: atSpiOk,
    };

    const detectedBrowsers = probed
      .filter((t) => t.available && ['firefox', 'chromium', 'google-chrome', 'brave-browser'].includes(t.name))
      .map((t) => ({
        name: t.name,
        path: t.path || t.name,
        primary: t.name === 'firefox',
      }));

    const requirements: string[] = [];
    const fallbackGuidance: string[] = [];

    if (!hasDisplaySession) {
      requirements.push(
        'No se detectó sesión gráfica activa (WAYLAND_DISPLAY ni DISPLAY). Este backend parece ejecutarse en un contenedor headless.'
      );
      fallbackGuidance.push(
        'Usa Browser Automation (HTTP/DOM seguro o CDP/WebDriver cuando estén disponibles) y Workspace/MCP para tareas reales en este entorno.'
      );
      fallbackGuidance.push(
        'Para controlar el escritorio Kubuntu KDE Plasma 6 Wayland, ejecuta MINATO localmente en tu sesión Plasma.'
      );
    } else {
      if (isWayland && !capabilities.screenshot) {
        requirements.push('Instala spectacle (incluido en KDE Plasma) o grim para capturas en Wayland.');
      }
      if (isWayland && !capabilities.windowFocus) {
        requirements.push(
          'Para enfocar/listar ventanas en KWin Wayland, instala kdotool o habilita consultas qdbus6 org.kde.KWin.'
        );
      }
      if (isWayland && !capabilities.pointerControl) {
        requirements.push(
          'Para clics, movimiento de ratón, scroll y arrastre en Wayland, instala ydotool y habilita el servicio ydotoold con permisos de /dev/uinput.'
        );
      }
      if (isWayland && !capabilities.textInput) {
        requirements.push(
          'Para entrada de teclado en Wayland se requiere wtype o ydotool (con permisos de /dev/uinput).'
        );
      }
      if (isWayland && !capabilities.clipboard) {
        requirements.push('Instala wl-clipboard (wl-copy / wl-paste) para gestionar el portapapeles en Wayland.');
      }
      if (!capabilities.atSpiAccessibility) {
        requirements.push(
          'Habilita AT-SPI (python3-gi / gir1.2-atspi-2.0) para inspección de controles accesibles sin capturas continuas.'
        );
      }
      fallbackGuidance.push('No se usa xdotool ni PyAutoGUI como solución universal en Wayland.');
    }

    const cuLinuxTool = probed.find((t) => t.name === 'computer-use-linux');
    let uinputPresent = false;
    let uinputWritable = false;
    try {
      if (fs.existsSync('/dev/uinput')) {
        uinputPresent = true;
        fs.accessSync('/dev/uinput', fs.constants.R_OK | fs.constants.W_OK);
        uinputWritable = true;
      }
    } catch {
      uinputWritable = false;
    }
    const xdgPortalAvailable =
      hasTool('xdg-desktop-portal') ||
      fs.existsSync('/usr/libexec/xdg-desktop-portal') ||
      fs.existsSync('/usr/lib/xdg-desktop-portal');

    const inputRoute: DesktopRouteDiagnostics['inputRoute'] = !hasDisplaySession
      ? 'none'
      : hasTool('ydotool') && uinputWritable
        ? 'uinput_ydotool'
        : hasTool('wtype')
          ? 'wtype'
          : xdgPortalAvailable && cuLinuxTool?.available
            ? 'remote_desktop_portal'
            : 'none';

    const captureRoute: DesktopRouteDiagnostics['captureRoute'] = !hasDisplaySession
      ? 'none'
      : hasTool('spectacle')
        ? 'spectacle'
        : hasTool('grim')
          ? 'grim_wlroots'
          : xdgPortalAvailable
            ? 'gnome_portal'
            : x11Display
              ? 'x11'
              : 'none';

    const failClosedReason = !hasDisplaySession
      ? 'Sin sesión gráfica activa (WAYLAND_DISPLAY y DISPLAY ausentes).'
      : inputRoute === 'none'
        ? isWayland && !uinputWritable
          ? 'Sesión Wayland detectada sin ruta válida de entrada (/dev/uinput no escribible, sin wtype ni portal+computer-use-linux).'
          : 'Sin backend de entrada disponible para inyección de eventos.'
        : undefined;

    const workerStatus = this.linuxWorker?.getStatus();
    const routes: DesktopRouteDiagnostics = {
      inputRoute,
      captureRoute,
      uinputPresent,
      uinputWritable,
      computerUseLinuxAvailable: Boolean(cuLinuxTool?.available || workerStatus?.available),
      computerUseLinuxPath: cuLinuxTool?.path || workerStatus?.binaryPath,
      xdgPortalAvailable,
      failClosedReason,
    };

    const report: DesktopEnvironmentReport = {
      platform: process.platform,
      sessionType,
      desktop,
      isKdePlasma,
      isWayland,
      waylandDisplay,
      x11Display,
      hasDisplaySession,
      displayGeometry,
      capabilities,
      tools: probed,
      detectedBrowsers,
      routes,
      requirements,
      fallbackGuidance,
      checkedAt: new Date().toISOString(),
    };

    this.lastProbe = report;
    this.lastProbeMs = Date.now();
    return report;
  }

  getSummaryStatus(): {
    status: 'ready' | 'partial' | 'unavailable';
    sessionType: string;
    isWayland: boolean;
    summary: string;
  } {
    const p = this.lastProbe;
    if (!p) {
      const sessionType = (process.env.XDG_SESSION_TYPE || '').trim() || 'headless';
      const hasDisp = Boolean(process.env.WAYLAND_DISPLAY || process.env.DISPLAY);
      return {
        status: hasDisp ? 'partial' : 'unavailable',
        sessionType,
        isWayland: sessionType.toLowerCase() === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY),
        summary: hasDisp
          ? 'Sesión gráfica detectada — pendiente de sondeo detallado.'
          : 'Sin sesión gráfica local (headless). Diagnóstico real disponible.',
      };
    }
    const caps = Object.values(p.capabilities);
    const activeCount = caps.filter(Boolean).length;
    if (!p.hasDisplaySession || activeCount === 0) {
      return {
        status: 'unavailable',
        sessionType: p.sessionType,
        isWayland: p.isWayland,
        summary: `Headless (${p.sessionType}) — 0/${caps.length} capacidades de escritorio activas.`,
      };
    }
    if (activeCount >= 6) {
      return {
        status: 'ready',
        sessionType: p.sessionType,
        isWayland: p.isWayland,
        summary: `${p.desktop} (${p.sessionType}) — ${activeCount}/${caps.length} capacidades activas.`,
      };
    }
    return {
      status: 'partial',
      sessionType: p.sessionType,
      isWayland: p.isWayland,
      summary: `${p.desktop} (${p.sessionType}) — ${activeCount}/${caps.length} capacidades activas.`,
    };
  }

  verifyAction(actionId: string): DesktopActionVerification | null {
    return this.actionVerifications.get(actionId) || null;
  }

  private async takeScreenshotInternal(
    probe: DesktopEnvironmentReport,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<{ path: string; sha256?: string; methodUsed: string }> {
    fs.mkdirSync(this.captureDir, { recursive: true });
    const outPath = path.join(this.captureDir, `capture-${Date.now()}-${crypto.randomUUID().slice(0, 4)}.png`);
    const hasSpectacle = probe.tools.some((t) => t.name === 'spectacle' && t.available);
    const cmd = hasSpectacle ? 'spectacle' : 'grim';
    const args = hasSpectacle ? ['-b', '-n', '-f', '-o', outPath] : [outPath];
    await execFileAsync(cmd, args, { timeout: timeoutMs, signal });
    const sha256 = computeFileSha256Safe(outPath);
    this.lastCapturePath = outPath;
    return { path: outPath, sha256, methodUsed: cmd };
  }

  private async captureVisualHashIfPossible(
    probe: DesktopEnvironmentReport,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    if (!probe.capabilities.screenshot) return undefined;
    try {
      const cap = await this.takeScreenshotInternal(probe, Math.min(timeoutMs, 8000), signal);
      return cap.sha256;
    } catch {
      return undefined;
    }
  }

  private saveVerification(ver: DesktopActionVerification): DesktopActionVerification {
    this.actionVerifications.set(ver.actionId, ver);
    if (this.actionVerifications.size > 150) {
      const firstKey = this.actionVerifications.keys().next().value;
      if (firstKey) this.actionVerifications.delete(firstKey);
    }
    return ver;
  }

  async executeAction(
    req: DesktopActionRequest,
    ownerUid = 'local',
    signal?: AbortSignal
  ): Promise<DesktopActionResult> {
    const t0 = Date.now();
    const actionId = `cu-${crypto.randomUUID().slice(0, 8)}`;
    const limits = this.permissions.getResourceLimits(ownerUid);
    const probe = await this.probeEnvironment(req.action === 'probe');

    if (req.action === 'verify_action') {
      const ver = req.actionId ? this.verifyAction(req.actionId) : null;
      return {
        ok: Boolean(ver),
        executed: true,
        actionId: req.actionId,
        action: 'verify_action',
        methodUsed: 'verification_store',
        verification: ver || undefined,
        data: ver
          ? { found: true, verification: ver, lastCapturePath: this.lastCapturePath }
          : { found: false },
        error: ver ? undefined : 'No se encontró registro de verificación para ese actionId.',
        durationMs: Date.now() - t0,
      };
    }

    if (req.action === 'probe') {
      const evidence = this.verifier.createEvidence({
        type: 'desktop_probe',
        label: 'Sondeo real del entorno de escritorio',
        verified: true,
        detail: `Sesión: ${probe.sessionType}, Desktop: ${probe.desktop}, Display: ${probe.hasDisplaySession ? 'sí' : 'no'}, Pointer(ydotool): ${probe.capabilities.pointerControl ? 'sí' : 'no'}`,
      });
      this.verifier.recordActivity({
        ownerUid,
        engine: 'computer_use',
        agentName: 'Computer Use Engine',
        action: 'probe',
        toolName: 'desktop_probe',
        status: 'COMPLETED',
        durationMs: Date.now() - t0,
        detail: evidence.detail,
        evidenceCount: 1,
      });
      return {
        ok: true,
        executed: true,
        actionId,
        action: 'probe',
        methodUsed: 'env+which+kscreen+atspi-probe',
        data: probe as unknown as Record<string, unknown>,
        evidence,
        durationMs: Date.now() - t0,
      };
    }

    // Never simulate actions when no display session exists
    if (!probe.hasDisplaySession) {
      const msg =
        'Acción de escritorio NO ejecutada: no existe sesión gráfica activa (WAYLAND_DISPLAY / DISPLAY ausente). MINATO nunca simula clics ni acciones de escritorio.';
      this.verifier.recordActivity({
        ownerUid,
        engine: 'computer_use',
        agentName: 'Computer Use Engine',
        action: req.action,
        status: 'FAILED',
        durationMs: Date.now() - t0,
        detail: msg,
        evidenceCount: 0,
      });
      return {
        ok: false,
        executed: false,
        actionId,
        unavailableReason: msg,
        action: req.action,
        error: msg,
        data: { requirements: probe.requirements, fallbackGuidance: probe.fallbackGuidance },
        durationMs: Date.now() - t0,
      };
    }

    // Permission check for controlled desktop input actions
    const inputActions = new Set<DesktopActionRequest['action']>([
      'type_text',
      'key_shortcut',
      'clipboard_write',
      'click',
      'double_click',
      'right_click',
      'drag',
      'mouse_move',
      'scroll',
    ]);
    if (inputActions.has(req.action)) {
      const approved = this.permissions.consumeApprovedRequest(req.approvalId, ownerUid, 'desktop_input');
      if (!approved) {
        const apr = this.permissions.requestApproval({
          ownerUid,
          category: 'desktop_input',
          title: `Confirmar entrada de escritorio (${req.action})`,
          description: `El agente solicita ejecutar "${req.action}" en la sesión gráfica actual.`,
          target: req.target || 'desktop-session',
          payloadSummary: {
            action: req.action,
            textLength: (req.text || '').length,
            x: req.x,
            y: req.y,
            direction: req.direction,
            amount: req.amount,
          },
        });
        return {
          ok: false,
          executed: false,
          actionId,
          requiresApproval: true,
          approvalRequest: apr,
          action: req.action,
          error: 'Se requiere aprobación explícita del usuario antes de enviar entrada al escritorio.',
          durationMs: Date.now() - t0,
        };
      }
    }

    let recoveryAttempted = false;
    const beforeHash = req.verifyVisual
      ? await this.captureVisualHashIfPossible(probe, limits.defaultTimeoutMs, signal)
      : undefined;

    try {
      if (req.action === 'screenshot') {
        if (!probe.capabilities.screenshot) {
          throw new Error('Ni spectacle ni grim están disponibles en este sistema Wayland.');
        }
        const cap = await this.takeScreenshotInternal(probe, limits.defaultTimeoutMs, signal);
        const verified = this.verifier.verifyFileExists(cap.path, `Captura ${cap.methodUsed}`);
        const ver = this.saveVerification({
          actionId,
          action: 'screenshot',
          verified: verified.check.passed,
          afterHash: cap.sha256,
          detail: verified.check.detail,
          timestamp: new Date().toISOString(),
        });
        return {
          ok: verified.check.passed,
          executed: true,
          actionId,
          action: 'screenshot',
          methodUsed: cap.methodUsed,
          verification: ver,
          data: { path: cap.path, sha256: cap.sha256 },
          evidence: verified.evidence,
          durationMs: Date.now() - t0,
        };
      }

      if (req.action === 'list_windows') {
        if (!probe.capabilities.windowList) {
          throw new Error('kdotool / qdbus6 / qdbus no están disponibles para consultar ventanas KWin.');
        }
        const hasKdotool = probe.tools.some((t) => t.name === 'kdotool' && t.available);
        if (hasKdotool) {
          const { stdout } = await execFileAsync('kdotool', ['search', '--name', '.'], {
            timeout: limits.defaultTimeoutMs,
            signal,
          });
          const ids = stdout.trim().split('\n').filter(Boolean).slice(0, 40);
          const windows: Array<{ id: string; name: string }> = [];
          for (const wid of ids.slice(0, 20)) {
            try {
              const nameRes = await execFileAsync('kdotool', ['getwindowname', wid], { timeout: 2000, signal });
              windows.push({ id: wid, name: nameRes.stdout.trim() || wid });
            } catch {
              windows.push({ id: wid, name: wid });
            }
          }
          const evidence = this.verifier.createEvidence({
            type: 'desktop_action',
            label: 'Listado real de ventanas KWin',
            verified: true,
            detail: `${windows.length} ventana(s) detectada(s) vía kdotool.`,
          });
          return {
            ok: true,
            executed: true,
            actionId,
            action: 'list_windows',
            methodUsed: 'kdotool',
            data: { windowIds: ids, windows },
            evidence,
            durationMs: Date.now() - t0,
          };
        }
        const qdbusBin = probe.tools.some((t) => t.name === 'qdbus6' && t.available) ? 'qdbus6' : 'qdbus';
        const { stdout } = await execFileAsync(qdbusBin, ['org.kde.KWin', '/KWin', 'supportInformation'], {
          timeout: limits.defaultTimeoutMs,
          signal,
        });
        const evidence = this.verifier.createEvidence({
          type: 'desktop_action',
          label: 'Consulta KWin D-Bus',
          verified: stdout.trim().length > 0,
          detail: `Información de KWin recibida (${stdout.length} bytes).`,
        });
        return {
          ok: true,
          executed: true,
          actionId,
          action: 'list_windows',
          methodUsed: qdbusBin,
          data: { preview: stdout.slice(0, 1200) },
          evidence,
          durationMs: Date.now() - t0,
        };
      }

      if (req.action === 'focus_window') {
        if (!probe.capabilities.windowFocus || !req.target) {
          throw new Error('Se requiere kdotool y un identificador/nombre de ventana válido.');
        }
        const target = req.target.trim().slice(0, 80);
        await execFileAsync('kdotool', ['search', '--name', target, 'windowactivate'], {
          timeout: limits.defaultTimeoutMs,
          signal,
        });
        const evidence = this.verifier.createEvidence({
          type: 'desktop_action',
          label: `Enfocar ventana ${target}`,
          verified: true,
          detail: `kdotool ejecutado sobre "${target}".`,
        });
        const ver = this.saveVerification({
          actionId,
          action: 'focus_window',
          verified: true,
          detail: `Ventana "${target}" activada vía kdotool.`,
          timestamp: new Date().toISOString(),
        });
        return {
          ok: true,
          executed: true,
          actionId,
          action: 'focus_window',
          methodUsed: 'kdotool',
          verification: ver,
          evidence,
          durationMs: Date.now() - t0,
        };
      }

      if (req.action === 'launch_app') {
        const app = (req.target || '').trim().toLowerCase();
        if (!ALLOWED_LAUNCH_APPS.has(app)) {
          throw new Error(
            `Aplicación "${app}" no está en la lista permitida (${Array.from(ALLOWED_LAUNCH_APPS).join(', ')}).`
          );
        }
        const appCheck = await probeBinary(app);
        if (!appCheck.available) {
          throw new Error(`La aplicación "${app}" no está instalada en este equipo.`);
        }
        const args = req.text && /^https?:\/\//i.test(req.text.trim()) ? [req.text.trim()] : [];
        const child = execFile(app, args, { timeout: limits.defaultTimeoutMs });
        child.unref();
        const evidence = this.verifier.createEvidence({
          type: 'desktop_action',
          label: `Lanzar aplicación ${app}`,
          verified: true,
          detail: `Proceso iniciado con execFile (${app}).`,
        });
        return {
          ok: true,
          executed: true,
          actionId,
          action: 'launch_app',
          methodUsed: app,
          evidence,
          durationMs: Date.now() - t0,
        };
      }

      if (req.action === 'clipboard_read') {
        const hasPaste = probe.tools.some((t) => t.name === 'wl-paste' && t.available);
        if (!hasPaste) throw new Error('wl-paste no está instalado.');
        const { stdout } = await execFileAsync('wl-paste', ['--no-newline'], {
          timeout: 5000,
          signal,
        });
        const evidence = this.verifier.createEvidence({
          type: 'desktop_action',
          label: 'Lectura de portapapeles Wayland',
          verified: true,
          detail: `Leídos ${stdout.length} caracteres del portapapeles.`,
        });
        return {
          ok: true,
          executed: true,
          actionId,
          action: 'clipboard_read',
          methodUsed: 'wl-paste',
          data: { content: stdout.slice(0, 4000) },
          evidence,
          durationMs: Date.now() - t0,
        };
      }

      if (req.action === 'clipboard_write') {
        const hasCopy = probe.tools.some((t) => t.name === 'wl-copy' && t.available);
        if (!hasCopy) throw new Error('wl-copy no está instalado.');
        const text = String(req.text || '');
        await new Promise<void>((resolve, reject) => {
          const proc = execFile('wl-copy', [], { timeout: 5000, signal }, (err) => {
            if (err) reject(err);
            else resolve();
          });
          proc.stdin?.end(text, 'utf-8');
        });
        const evidence = this.verifier.createEvidence({
          type: 'desktop_action',
          label: 'Escritura en portapapeles Wayland',
          verified: true,
          detail: `Copiados ${text.length} caracteres al portapapeles.`,
        });
        return {
          ok: true,
          executed: true,
          actionId,
          action: 'clipboard_write',
          methodUsed: 'wl-copy',
          evidence,
          durationMs: Date.now() - t0,
        };
      }

      // Pointer & Mouse actions via ydotool (Wayland uinput compatible)
      if (
        req.action === 'mouse_move' ||
        req.action === 'click' ||
        req.action === 'double_click' ||
        req.action === 'right_click' ||
        req.action === 'scroll' ||
        req.action === 'drag'
      ) {
        if (!probe.capabilities.pointerControl) {
          throw new Error(
            'ydotool no está disponible para acciones de ratón en Wayland (instala ydotool y habilita ydotoold).'
          );
        }

        const runPointerOp = async () => {
          if (req.action === 'scroll') {
            const dir = req.direction || 'down';
            const amt = Math.max(1, Math.min(20, Math.round(req.amount ?? 3)));
            const dx = dir === 'left' ? -amt : dir === 'right' ? amt : 0;
            const dy = dir === 'up' ? amt : dir === 'down' ? -amt : 0;
            await execFileAsync('ydotool', ['mousemove', '--wheel', '-x', String(dx), '-y', String(dy)], {
              timeout: 5000,
              signal,
            });
            return { detail: `Scroll ${dir} x${amt} vía ydotool.`, coords: undefined };
          }

          if (req.action === 'drag') {
            if (!req.from || !req.to) {
              throw new Error('Se requieren coordenadas "from" y "to" para arrastrar y soltar.');
            }
            const fromC = resolveDesktopCoordinates(req.from, req.coordinateSpace, probe.displayGeometry);
            const toC = resolveDesktopCoordinates(req.to, req.coordinateSpace, probe.displayGeometry);
            await execFileAsync('ydotool', ['mousemove', '--absolute', '-x', String(fromC.x), '-y', String(fromC.y)], { timeout: 4000, signal });
            await execFileAsync('ydotool', ['click', '0x40'], { timeout: 3000, signal }); // Left down
            await execFileAsync('ydotool', ['mousemove', '--absolute', '-x', String(toC.x), '-y', String(toC.y)], { timeout: 4000, signal });
            await execFileAsync('ydotool', ['click', '0x80'], { timeout: 3000, signal }); // Left up
            return {
              detail: `Arrastre (${fromC.x},${fromC.y}) → (${toC.x},${toC.y}) vía ydotool.`,
              coords: toC,
            };
          }

          if (req.x === undefined || req.y === undefined) {
            throw new Error(`Se requieren coordenadas (x, y) para ${req.action}.`);
          }
          const coords = resolveDesktopCoordinates(
            { x: req.x, y: req.y },
            req.coordinateSpace,
            probe.displayGeometry
          );
          await execFileAsync('ydotool', ['mousemove', '--absolute', '-x', String(coords.x), '-y', String(coords.y)], {
            timeout: 4000,
            signal,
          });
          if (req.action === 'click') {
            await execFileAsync('ydotool', ['click', '0xC0'], { timeout: 3000, signal }); // Left click
          } else if (req.action === 'double_click') {
            await execFileAsync('ydotool', ['click', '--repeat', '2', '--next-delay', '60', '0xC0'], {
              timeout: 4000,
              signal,
            });
          } else if (req.action === 'right_click') {
            await execFileAsync('ydotool', ['click', '0xC1'], { timeout: 3000, signal }); // Right click
          }
          return {
            detail: `${req.action} en (${coords.x}, ${coords.y}) [${coords.coordinateSpace}, escala ${coords.scaleFactor}x] vía ydotool.`,
            coords,
          };
        };

        let opRes: { detail: string; coords?: { x: number; y: number; coordinateSpace: 'logical' | 'physical'; scaleFactor: number } };
        try {
          opRes = await runPointerOp();
        } catch (firstErr) {
          // Single bounded recovery attempt: refocus target window if provided and retry non-drag pointer ops
          if (req.target && probe.capabilities.windowFocus && req.action !== 'drag') {
            recoveryAttempted = true;
            await execFileAsync('kdotool', ['search', '--name', req.target.trim().slice(0, 80), 'windowactivate'], {
              timeout: 4000,
              signal,
            });
            opRes = await runPointerOp();
          } else {
            throw firstErr;
          }
        }

        const afterHash = req.verifyVisual
          ? await this.captureVisualHashIfPossible(probe, limits.defaultTimeoutMs, signal)
          : undefined;
        const visualChanged =
          beforeHash && afterHash ? beforeHash !== afterHash : undefined;

        const ver = this.saveVerification({
          actionId,
          action: req.action,
          verified: true,
          visualChanged,
          beforeHash,
          afterHash,
          detail:
            visualChanged === true
              ? `${opRes.detail} Cambio visual confirmado (SHA-256 distinto).`
              : visualChanged === false
                ? `${opRes.detail} Sin cambio visual detectado tras la acción.`
                : opRes.detail,
          timestamp: new Date().toISOString(),
        });

        const evidence = this.verifier.createEvidence({
          type: 'desktop_action',
          label: `Ratón: ${req.action}`,
          verified: true,
          detail: ver.detail,
        });
        this.verifier.recordActivity({
          ownerUid,
          engine: 'computer_use',
          agentName: 'Computer Use Engine',
          action: req.action,
          toolName: 'ydotool',
          status: 'COMPLETED',
          durationMs: Date.now() - t0,
          detail: ver.detail,
          evidenceCount: 1,
        });
        return {
          ok: true,
          executed: true,
          actionId,
          action: req.action,
          methodUsed: 'ydotool',
          coordinatesUsed: opRes.coords,
          verification: ver,
          recoveryAttempted,
          evidence,
          durationMs: Date.now() - t0,
        };
      }

      if (req.action === 'type_text') {
        const hasWtype = probe.tools.some((t) => t.name === 'wtype' && t.available);
        const hasYdotool = probe.tools.some((t) => t.name === 'ydotool' && t.available);
        if (!hasWtype && !hasYdotool) {
          throw new Error('Ni wtype ni ydotool están instalados para escribir texto en Wayland.');
        }
        const text = String(req.text || '').slice(0, 500);
        const cmd = hasWtype ? 'wtype' : 'ydotool';
        const args = hasWtype ? ['--', text] : ['type', '--', text];
        await execFileAsync(cmd, args, { timeout: limits.defaultTimeoutMs, signal });
        const afterHash = req.verifyVisual
          ? await this.captureVisualHashIfPossible(probe, limits.defaultTimeoutMs, signal)
          : undefined;
        const ver = this.saveVerification({
          actionId,
          action: 'type_text',
          verified: true,
          visualChanged: beforeHash && afterHash ? beforeHash !== afterHash : undefined,
          beforeHash,
          afterHash,
          detail: `Escritos ${text.length} caracteres mediante ${cmd}.`,
          timestamp: new Date().toISOString(),
        });
        const evidence = this.verifier.createEvidence({
          type: 'desktop_action',
          label: 'Escritura de texto en Wayland',
          verified: true,
          detail: ver.detail,
        });
        return {
          ok: true,
          executed: true,
          actionId,
          action: 'type_text',
          methodUsed: cmd,
          verification: ver,
          evidence,
          durationMs: Date.now() - t0,
        };
      }

      if (req.action === 'key_shortcut') {
        const hasWtype = probe.tools.some((t) => t.name === 'wtype' && t.available);
        if (!hasWtype) {
          throw new Error('wtype no está instalado para enviar atajos en Wayland.');
        }
        const keySpec = String(req.text || req.target || '').trim();
        if (!keySpec) throw new Error('Atajo vacío.');
        const parts = keySpec.split('+').map((p) => p.trim()).filter(Boolean).slice(0, 4);
        for (const p of parts) {
          if (!SAFE_KEY_TOKEN_RE.test(p)) {
            throw new Error(`Tecla inválida en atajo: "${p}".`);
          }
        }
        const args: string[] = [];
        for (let i = 0; i < parts.length - 1; i += 1) {
          args.push('-M', parts[i]);
        }
        args.push('-k', parts[parts.length - 1]);
        for (let i = parts.length - 2; i >= 0; i -= 1) {
          args.push('-m', parts[i]);
        }
        await execFileAsync('wtype', args, { timeout: 5000, signal });
        const afterHash = req.verifyVisual
          ? await this.captureVisualHashIfPossible(probe, limits.defaultTimeoutMs, signal)
          : undefined;
        const ver = this.saveVerification({
          actionId,
          action: 'key_shortcut',
          verified: true,
          visualChanged: beforeHash && afterHash ? beforeHash !== afterHash : undefined,
          beforeHash,
          afterHash,
          detail: `Atajo ${keySpec} enviado vía wtype.`,
          timestamp: new Date().toISOString(),
        });
        const evidence = this.verifier.createEvidence({
          type: 'desktop_action',
          label: `Atajo ${keySpec}`,
          verified: true,
          detail: ver.detail,
        });
        return {
          ok: true,
          executed: true,
          actionId,
          action: 'key_shortcut',
          methodUsed: 'wtype',
          verification: ver,
          evidence,
          durationMs: Date.now() - t0,
        };
      }

      if (req.action === 'atspi_probe' || req.action === 'atspi_tree') {
        if (!probe.capabilities.atSpiAccessibility) {
          throw new Error('AT-SPI no está disponible en python3 (instala python3-gi / gir1.2-atspi-2.0).');
        }
        const maxDepth = req.action === 'atspi_tree' ? 2 : 0;
        const script = [
          'import gi, json, sys',
          'gi.require_version("Atspi", "2.0")',
          'from gi.repository import Atspi',
          `max_depth = ${maxDepth}`,
          'def walk(node, depth):',
          '    if not node: return None',
          '    item = {"name": (node.get_name() or "")[:120], "role": (node.get_role_name() or "")[:60], "states": [], "childrenCount": node.get_child_count()}',
          '    try:',
          '        ext = node.get_extents(Atspi.CoordType.SCREEN)',
          '        item["bounds"] = {"x": ext.x, "y": ext.y, "width": ext.width, "height": ext.height}',
          '    except Exception:',
          '        pass',
          '    if depth < max_depth:',
          '        children = []',
          '        for i in range(min(node.get_child_count(), 15)):',
          '            c = walk(node.get_child_at_index(i), depth + 1)',
          '            if c: children.append(c)',
          '        item["children"] = children',
          '    return item',
          'desktop = Atspi.get_desktop(0)',
          'apps = []',
          'for i in range(min(desktop.get_child_count(), 30)):',
          '    w = walk(desktop.get_child_at_index(i), 0)',
          '    if w: apps.append(w)',
          'print(json.dumps(apps))',
        ].join('\n');
        const { stdout } = await execFileAsync('python3', ['-c', script], {
          timeout: 7000,
          signal,
        });
        const nodes = JSON.parse(stdout || '[]') as AccessibilityNode[];
        const evidence = this.verifier.createEvidence({
          type: 'desktop_action',
          label: req.action === 'atspi_tree' ? 'Árbol AT-SPI de accesibilidad' : 'Inspección AT-SPI de aplicaciones',
          verified: true,
          detail: `${nodes.length} aplicación(es) accesible(s) detectada(s).`,
        });
        return {
          ok: true,
          executed: true,
          actionId,
          action: req.action,
          methodUsed: 'at-spi-2.0',
          data: { apps: nodes, tree: nodes },
          evidence,
          durationMs: Date.now() - t0,
        };
      }

      throw new Error(`Acción de escritorio desconocida: ${req.action}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.verifier.recordActivity({
        ownerUid,
        engine: 'computer_use',
        agentName: 'Computer Use Engine',
        action: req.action,
        status: 'FAILED',
        durationMs: Date.now() - t0,
        detail: msg,
        evidenceCount: 0,
      });
      return {
        ok: false,
        executed: false,
        actionId,
        action: req.action,
        recoveryAttempted,
        error: msg,
        durationMs: Date.now() - t0,
      };
    }
  }
}
