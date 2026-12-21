import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentTools, getCommandAuditLog } from '../server/agent.ts';
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  redactSecrets,
} from '../server/cryptoVault.ts';
import { safeFetch, validateEndpointUrl } from '../server/netGuard.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { applyClientProviderConfig } from '../server/routes/providers.ts';
import {
  createLivePreviewMiddleware,
  createLiveStudioRouter,
} from '../server/routes/liveStudio.ts';
import {
  createHostAllowlistGuard,
  extractValidatedHost,
  isAllowedHostHeader,
  issueBootChallenge,
  issuePreviewToken,
  issueSessionToken,
  requireAdminAccess,
  requireApiSession,
  revokeSessionToken,
  verifyAndConsumeBootChallenge,
  verifyPreviewToken,
  verifySessionToken,
} from '../server/security.ts';
import { globalChatRunSchema } from '../server/validation.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import {
  loadLocalOnlyCloudKeysPref,
  upsertLocalProvider,
} from '../src/utils/providerStorage.ts';

describe('MINATO 3.1 Security Hardening & Regression Suite', () => {
  let tempRoot: string;
  let projA: string;
  let projB: string;

  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato31-sec-'));
    projA = path.join(tempRoot, 'proj-a');
    projB = path.join(tempRoot, 'proj-b');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    fs.writeFileSync(path.join(projA, 'index.html'), '<h1>Project A</h1>', 'utf-8');
    fs.writeFileSync(path.join(projB, 'index.html'), '<h1>Project B</h1>', 'utf-8');
  });

  afterAll(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('prevents forged session minting via single-use boot challenge + cookie and supports immediate revocation', () => {
    const boot = issueBootChallenge();
    // Forged request without matching cookie fails
    expect(verifyAndConsumeBootChallenge(boot.challengeToken, '')).toBe(false);
    expect(verifyAndConsumeBootChallenge(boot.challengeToken, 'forged.cookie')).toBe(false);
    expect(verifyAndConsumeBootChallenge('wrong-challenge', boot.bootCookieToken)).toBe(false);

    // Valid challenge + cookie pair succeeds once and rejects replay
    expect(verifyAndConsumeBootChallenge(boot.challengeToken, boot.bootCookieToken)).toBe(true);
    expect(verifyAndConsumeBootChallenge(boot.challengeToken, boot.bootCookieToken)).toBe(false);

    // Revoking session token immediately invalidates it
    const session = issueSessionToken('workspace');
    expect(verifySessionToken(session.token)).toBe(true);
    revokeSessionToken(session.token);
    expect(verifySessionToken(session.token)).toBe(false);
  });

  it('rejects spoofed Host headers, unauthenticated API/CSRF calls, and malformed JSON (400)', async () => {
    expect(isAllowedHostHeader('127.0.0.1:3000')).toBe(true);
    expect(isAllowedHostHeader('localhost:3000')).toBe(true);
    expect(isAllowedHostHeader('evil.attacker.com')).toBe(false);
    expect(extractValidatedHost('evil.attacker.com\r\nX-Injected: 1')).toBeNull();

    const app = express();
    app.use(createHostAllowlistGuard());
    app.use(express.json());
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        next: express.NextFunction
      ) => {
        if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
          res.status(400).json({ error: 'JSON inválido.' });
          return;
        }
        next(err);
      }
    );
    app.post('/api/test-csrf', requireApiSession, (_req, res) => {
      res.json({ ok: true });
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      // Unauthenticated call -> 401
      const noAuthRes = await fetch(`http://127.0.0.1:${port}/api/test-csrf`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MinatoStudio' },
        body: '{}',
      });
      expect(noAuthRes.status).toBe(401);

      // Cookie session without CSRF header -> 403
      const session = issueSessionToken();
      const noCsrfCookieRes = await fetch(`http://127.0.0.1:${port}/api/test-csrf`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `minato_session=${encodeURIComponent(session.token)}`,
        },
        body: '{}',
      });
      expect(noCsrfCookieRes.status).toBe(403);

      // Header session with mismatched CSRF -> 403
      const badCsrfHeaderRes = await fetch(`http://127.0.0.1:${port}/api/test-csrf`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Minato-Session': session.token,
          'X-Minato-CSRF': 'forged-csrf',
        },
        body: '{}',
      });
      expect(badCsrfHeaderRes.status).toBe(403);

      // Malformed JSON with valid auth+CSRF -> 400 (not 500)
      const badJsonRes = await fetch(`http://127.0.0.1:${port}/api/test-csrf`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Minato-Session': session.token,
          'X-Minato-CSRF': session.csrfToken,
        },
        body: '{invalid json',
      });
      expect(badJsonRes.status).toBe(400);

      // Valid session + CSRF -> 200
      const okRes = await fetch(`http://127.0.0.1:${port}/api/test-csrf`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Minato-Session': session.token,
          'X-Minato-CSRF': session.csrfToken,
        },
        body: '{}',
      });
      expect(okRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('isolates Live Studio preview tokens per project and removes allow-same-origin from sandbox iframe', async () => {
    const liveStudioSource = fs.readFileSync(
      path.join(process.cwd(), 'src/components/LiveStudioTab.tsx'),
      'utf-8'
    );
    expect(liveStudioSource).toContain('sandbox="allow-scripts allow-forms allow-modals"');
    expect(liveStudioSource).not.toContain('allow-same-origin');

    const issuedA = issuePreviewToken(projA, 'sid-test');
    expect(verifyPreviewToken(issuedA.previewToken, projA).valid).toBe(true);
    expect(verifyPreviewToken(issuedA.previewToken, projB).valid).toBe(false);

    const ws = new WorkspaceManager();
    ws.authorizeProject(projA);
    const app = express();
    app.use('/api/live-studio', createLiveStudioRouter(ws));
    app.use('/live-preview', createLivePreviewMiddleware(ws));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const tokenB = issuePreviewToken(projB, 'sid-test').previewToken;
      const crossProjRes = await fetch(
        `http://127.0.0.1:${port}/live-preview/p/${encodeURIComponent(tokenB)}/index.html`
      );
      expect(crossProjRes.status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('encrypts stored API keys with AES-256-GCM, redacts secrets, and wipes keys on domain changes', async () => {
    const cipher = encryptSecret('gsk_super_secret_value_12345');
    expect(isEncryptedSecret(cipher)).toBe(true);
    expect(cipher).not.toContain('gsk_super_secret_value_12345');
    expect(decryptSecret(cipher)).toBe('gsk_super_secret_value_12345');

    const redacted = redactSecrets('Failed calling with gsk_super_secret_value_12345 and AIzaSyD1234567890abcdefghijk');
    expect(redacted).not.toContain('gsk_super_secret_value_12345');
    expect(redacted).not.toContain('AIzaSyD1234567890abcdefghijk');

    const registry = new ProviderRegistry();
    registry.upsert('CustomAI', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_domain_one_secret_key',
      enabled: true,
      priority: 10,
    });

    const rawStored = registry.getRawStored('CustomAI');
    expect(rawStored).toBeDefined();
    expect(isEncryptedSecret(rawStored!.key)).toBe(true);
    expect(rawStored!.key).not.toContain('gsk_domain_one_secret_key');
    expect(registry.get('CustomAI')?.key).toBe('gsk_domain_one_secret_key');

    // Domain change with keepExistingKey must be rejected
    expect(() =>
      registry.upsert('CustomAI', {
        type: 'openai_compatible',
        url: 'https://evil.example.com/v1/chat/completions',
        model: 'gpt-4o',
        keepExistingKey: true,
        enabled: true,
        priority: 10,
      })
    ).toThrow(/dominio/i);

    // Domain change without keepExistingKey wipes stored key
    registry.upsert('CustomAI', {
      type: 'openai_compatible',
      url: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-6.2-sol',
      key: '',
      enabled: true,
      priority: 10,
    });
    expect(registry.get('CustomAI')?.key).toBe('');

    // Re-seed and test listAvailableModels, testConnection, applyClientProviderConfig, and upsertLocalProvider
    registry.upsert('CustomAI', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_domain_one_secret_key',
      enabled: true,
      priority: 10,
    });

    await expect(
      registry.listAvailableModels('CustomAI', {
        url: 'https://attacker.example.com/v1/chat/completions',
        useStoredKey: true,
      })
    ).rejects.toThrow(/dominio/i);

    await expect(
      registry.testConnection('CustomAI', {
        url: 'https://attacker.example.com/v1/chat/completions',
        model: 'test',
        useStoredKey: true,
      })
    ).rejects.toThrow(/dominio/i);

    applyClientProviderConfig(registry, {
      name: 'CustomAI',
      type: 'openai_compatible',
      url: 'https://attacker.example.com/v1/chat/completions',
      model: 'gpt-4o',
      key: '',
      useStoredKey: true,
    });
    // Key must not carry over across domains
    expect(registry.get('CustomAI')?.key).toBe('');

    // Client-side storage helper also wipes key + backupKeys on origin change
    const { list: list1 } = upsertLocalProvider([], {
      name: 'LocalProv',
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_client_key_123',
      backupKeys: [{ label: 'b1', key: 'gsk_client_backup_456', exhausted: false }],
      enabled: true,
      priority: 10,
    });
    const { saved: moved } = upsertLocalProvider(list1, {
      name: 'LocalProv',
      type: 'openai_compatible',
      url: 'https://attacker.example.com/v1/chat/completions',
      model: 'other',
      keepExistingKey: true,
      enabled: true,
      priority: 10,
    });
    expect(moved.key).toBe('');
    expect(moved.backupKeys).toEqual([]);
  });

  it('blocks embedded credentials, SSRF metadata IPs, and HTTP redirects in netGuard', async () => {
    expect(() =>
      validateEndpointUrl('https://user:pass@api.groq.com/openai/v1/chat/completions')
    ).toThrow();

    await expect(
      safeFetch('http://169.254.169.254/latest/meta-data/', {}, { allowLocal: false })
    ).rejects.toThrow();

    const dnsSpy = vi
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      return new Response('', {
        status: 302,
        headers: { location: 'http://127.0.0.1:8080/internal' },
      });
    }) as typeof fetch;

    try {
      await expect(
        safeFetch(
          'https://api.groq.com/openai/v1/chat/completions',
          { method: 'GET' },
          { allowRedirects: false }
        )
      ).rejects.toThrow(/Redirección HTTP bloqueada/i);
    } finally {
      globalThis.fetch = origFetch;
      dnsSpy.mockRestore();
    }
  });

  it('blocks destructive git flags, --flag=.env traversal, symlinks, and records terminal audit entries', async () => {
    const tools = new AgentTools(projA, 'uid-sec31');
    expect(() => tools.validateCommand('git branch -D main')).toThrow();
    expect(() => tools.validateCommand('git branch -m main evil')).toThrow();
    expect(() => tools.validateCommand('git diff --output=.env')).toThrow();
    expect(() => tools.validateCommand('git diff --ext-diff')).toThrow();
    expect(() => tools.validateCommand('git -C /etc status')).toThrow();
    expect(() => tools.validateCommand('git --git-dir=/tmp status')).toThrow();
    expect(() => tools.validateCommand('python3 --config=../.env')).toThrow();
    expect(() => tools.validateCommand('ls -l --bogus')).toThrow();

    expect(tools.validateCommand('git branch -a')).toEqual(['git', 'branch', '-a']);
    expect(tools.validateCommand('git diff --stat')).toEqual(['git', 'diff', '--stat']);

    const symPath = path.join(projA, 'escape_link');
    try {
      fs.symlinkSync('/etc/hosts', symPath);
      expect(() => tools.validateCommand('ls escape_link')).toThrow();
    } finally {
      if (fs.existsSync(symPath)) fs.unlinkSync(symPath);
    }

    await expect(tools.runCommand('git branch -D main', true)).rejects.toThrow();
    const audit = getCommandAuditLog(20, 'uid-sec31');
    expect(
      audit.some(
        (e) =>
          e.command === 'git branch -D main' &&
          e.allowed === false &&
          e.ownerUid === 'uid-sec31'
      )
    ).toBe(true);
    expect(getCommandAuditLog(20, 'uid-other-user')).toEqual([]);
  });

  it('verifies SHA-256 backup manifests and rejects tampered backups on restore', () => {
    const ws = new WorkspaceManager();
    ws.authorizeProject(projA);
    ws.createFile('app.ts', 'export const v = 1;\n', true, projA);
    ws.saveFile('app.ts', 'export const v = 2;\n', true, projA);
    const backups = ws.listBackups(projA);
    expect(backups.length).toBe(1);
    const manifestPath = `${backups[0].path}.manifest.json`;
    expect(fs.existsSync(manifestPath)).toBe(true);

    // Tamper backup file contents
    fs.writeFileSync(backups[0].path, 'CORRUPTED_DATA', 'utf-8');
    expect(() => ws.restoreBackup(backups[0].id, true, projA)).toThrow(/SHA-256|Integridad/i);
  });

  it('preserves read-only lock support and defers omitted allowWorkspaceWrite to build-intent inference', () => {
    const omitted = globalChatRunSchema.parse({
      instruction: 'Analiza el proyecto',
      agentIds: ['agent-architect'],
    });
    expect(omitted.allowWorkspaceWrite).toBeUndefined();
    const locked = globalChatRunSchema.parse({
      instruction: 'Analiza el proyecto',
      agentIds: ['agent-architect'],
      allowWorkspaceWrite: false,
    });
    expect(locked.allowWorkspaceWrite).toBe(false);
    const uiSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/components/GlobalChatTab.tsx'),
      'utf-8'
    );
    expect(uiSrc).toContain('manualReadOnlyLock');
    expect(uiSrc).toContain('useState<boolean>(false)');
  });

  it('rejects HTTP requests with spoofed Host or cross-origin Origin headers via Express middleware', async () => {
    const app = express();
    app.use(createHostAllowlistGuard());
    app.post('/api/check', requireApiSession, (_req, res) => res.json({ ok: true }));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const session = issueSessionToken();

    try {
      const spoofedHost = await fetch(`http://127.0.0.1:${port}/api/check`, {
        method: 'POST',
        headers: {
          'X-Forwarded-Host': 'evil.attacker.com',
          'X-Minato-Session': session.token,
          'X-Minato-CSRF': session.csrfToken,
        },
      });
      expect(spoofedHost.status).toBe(403);

      const crossOrigin = await fetch(`http://127.0.0.1:${port}/api/check`, {
        method: 'POST',
        headers: {
          Origin: 'https://evil.attacker.com',
          'X-Minato-Session': session.token,
          'X-Minato-CSRF': session.csrfToken,
        },
      });
      expect(crossOrigin.status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('blocks DNS rebinding when a remote domain resolves to a private IPv4 address', async () => {
    const dnsSpy = vi
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '10.0.0.42', family: 4 }] as never);
    try {
      await expect(
        safeFetch('https://rebind.attacker.example/v1/chat/completions')
      ).rejects.toThrow(/IP privada/i);
    } finally {
      dnsSpy.mockRestore();
    }
  });

  it('enforces admin secret verification on requireAdminAccess when configured', async () => {
    const prevSecret = process.env.MINATO_ADMIN_SECRET;
    process.env.MINATO_ADMIN_SECRET = 'super_admin_secret_31';
    const app = express();
    app.post('/api/admin/op', requireApiSession, requireAdminAccess, (_req, res) => {
      res.json({ ok: true });
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const workspaceSession = issueSessionToken('workspace');

    try {
      const denied = await fetch(`http://127.0.0.1:${port}/api/admin/op`, {
        method: 'POST',
        headers: {
          'X-Minato-Session': workspaceSession.token,
          'X-Minato-CSRF': workspaceSession.csrfToken,
        },
      });
      expect(denied.status).toBe(403);

      const allowed = await fetch(`http://127.0.0.1:${port}/api/admin/op`, {
        method: 'POST',
        headers: {
          'X-Minato-Session': workspaceSession.token,
          'X-Minato-CSRF': workspaceSession.csrfToken,
          'X-Minato-Admin-Secret': 'super_admin_secret_31',
        },
      });
      expect(allowed.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevSecret === undefined) delete process.env.MINATO_ADMIN_SECRET;
      else process.env.MINATO_ADMIN_SECRET = prevSecret;
    }
  });

  it('blocks unpinned local HTTP URLs from remote outbound fetch when allowLocal is false', async () => {
    await expect(
      safeFetch('http://127.0.0.1:11434/api/chat', {}, { allowLocal: false })
    ).rejects.toThrow(/loopback/i);
  });

  it('keeps server default host binding on 127.0.0.1 unless explicitly configured', () => {
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf-8');
    expect(serverSrc).toContain("'127.0.0.1'");
    expect(serverSrc).toContain('MINATO_ALLOW_EXTERNAL');
    expect(serverSrc).not.toContain("'0.0.0.0'");
  });

  it('blocks non-numeric or mutating git branch flags and preserves read-only git inspection', () => {
    const tools = new AgentTools(projA);
    expect(() => tools.validateCommand('git branch --delete feature')).toThrow();
    expect(() => tools.validateCommand('git branch -f main')).toThrow();
    expect(() => tools.validateCommand('git log --exec=id')).toThrow();
    expect(tools.validateCommand('git log --oneline -5')).toEqual([
      'git',
      'log',
      '--oneline',
      '-5',
    ]);
  });

  it('masks provider keys in listPublic() even when AES-256-GCM encrypted in registry', () => {
    const registry = new ProviderRegistry();
    registry.upsert('GroqSec', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_public_check_999888777',
      enabled: true,
      priority: 10,
    });
    const pub = registry.listPublic().find((p) => p.name === 'GroqSec');
    expect(pub).toBeDefined();
    expect(pub!.hasKey).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('gsk_public_check_999888777');
  });

  it('defaults loadLocalOnlyCloudKeysPref to false so cloud provider keys persist to Firestore unless opted out', () => {
    const store = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    };
    try {
      expect(loadLocalOnlyCloudKeysPref()).toBe(false);
      store.set('minato_local_only_cloud_keys_v1', 'true');
      expect(loadLocalOnlyCloudKeysPref()).toBe(true);
      store.set('minato_local_only_cloud_keys_v1', 'false');
      expect(loadLocalOnlyCloudKeysPref()).toBe(false);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
