import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { afterEach, describe, expect, it } from 'vitest';
import { createCredentialInitMonitor } from '../server/credentialService.ts';
import {
  buildCspDirectives,
  createFileRevocationStore,
  createScopedTokenSigner,
  getSessionRevocationStatus,
  getSigningKeyStatus,
  inspectSessionToken,
  issueSessionToken,
  resolveSigningKeyConfig,
  resolveTrustProxyConfig,
  revokeSessionToken,
  setSessionRevocationStoreForTests,
} from '../server/security.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sendHttpGet(
  port: number,
  urlPath: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method: 'GET', headers },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Forensic Remediation 4.6.0 — H-01, H-02, M-01, M-02, M-03', () => {
  const tempDirs: string[] = [];

  const trackTempDir = (dir: string) => {
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    setSessionRevocationStoreForTests(null);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('H-01: Multi-instance shared signing key resolution & validation', () => {
    it('allows instance B to verify tokens signed by instance A with matching MINATO_API_SECRET', () => {
      const sharedSecret = crypto.randomBytes(32).toString('hex');
      const cfgA = resolveSigningKeyConfig({ MINATO_API_SECRET: sharedSecret, K_SERVICE: 'minato-svc' });
      const cfgB = resolveSigningKeyConfig({ MINATO_API_SECRET: sharedSecret, K_SERVICE: 'minato-svc' });

      expect(cfgA.source).toBe('env');
      expect(cfgA.sharedAcrossInstances).toBe(true);
      expect(cfgA.keyFingerprint).toBe(cfgB.keyFingerprint);
      expect(cfgA.keyFingerprint).toMatch(/^[a-f0-9]{16}$/);
      expect(cfgA.warning).toBeUndefined();

      const signerA = createScopedTokenSigner(cfgA.key);
      const signerB = createScopedTokenSigner(cfgB.key);
      const otherSigner = createScopedTokenSigner(crypto.randomBytes(32).toString('hex'));

      const token = signerA.sign({
        kind: 'session',
        sid: 'sid-cross-instance-1',
        uid: 'alice',
        role: 'workspace',
        nonce: 'abc123',
        exp: Date.now() + 60_000,
      });

      const ok = signerB.verify(token);
      expect(ok.payload?.sid).toBe('sid-cross-instance-1');
      expect(ok.payload?.uid).toBe('alice');
      expect(ok.reason).toBeUndefined();

      const rejected = otherSigner.verify(token);
      expect(rejected.payload).toBeNull();
      expect(rejected.reason).toBe('invalid');
    });

    it('rejects short MINATO_API_SECRET without leaking the secret value', () => {
      const shortSecret = 'too-short-secret-value-123';
      let caught = '';
      try {
        resolveSigningKeyConfig({ MINATO_API_SECRET: shortSecret });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      expect(caught).toContain('al menos 32 caracteres');
      expect(caught).not.toContain(shortSecret);
    });

    it('warns in Cloud Run when MINATO_API_SECRET is absent and fails closed when strictly required', () => {
      const tmp = trackTempDir(makeTempDir('minato-h01-cr-'));
      const warned = resolveSigningKeyConfig({ K_SERVICE: 'minato-prod' }, { dataDir: tmp });
      expect(warned.sharedAcrossInstances).toBe(false);
      expect(warned.source).toBe('local_file');
      expect(warned.warning).toContain('Cloud Run detectado sin MINATO_API_SECRET');

      expect(() =>
        resolveSigningKeyConfig({
          K_SERVICE: 'minato-prod',
          MINATO_REQUIRE_SHARED_SIGNING_KEY: 'true',
        })
      ).toThrow(/MINATO_REQUIRE_SHARED_SIGNING_KEY=true/);
    });

    it('persists local fallback signing key with mode 0600 and exposes only fingerprint in status', () => {
      const tmp = trackTempDir(makeTempDir('minato-h01-local-'));
      const first = resolveSigningKeyConfig({}, { dataDir: tmp });
      const second = resolveSigningKeyConfig({}, { dataDir: tmp });
      const keyFile = path.join(tmp, '.minato-signing-key');
      const mode = fs.statSync(keyFile).mode & 0o777;

      expect(first.source).toBe('local_file');
      expect(first.keyFingerprint).toBe(second.keyFingerprint);
      expect(mode).toBe(0o600);

      const status = getSigningKeyStatus();
      expect(status.keyFingerprint).toMatch(/^[a-f0-9]{16}$/);
      expect('key' in status).toBe(false);
    });
  });

  describe('H-02: Persistent, atomic, fail-closed session revocation', () => {
    it('revokes sessions across simulated restart and preserves multi-user isolation with hashed SIDs only', () => {
      const tmp = trackTempDir(makeTempDir('minato-h02-restart-'));
      const revFile = path.join(tmp, 'revoked-sessions.json');
      const store1 = createFileRevocationStore(revFile);
      setSessionRevocationStoreForTests(store1);

      const alice = issueSessionToken('workspace', { uid: 'alice-uid', email: 'alice@example.com', emailVerified: true });
      const bob = issueSessionToken('workspace', { uid: 'bob-uid', email: 'bob@example.com', emailVerified: true });

      expect(inspectSessionToken(alice.token)?.uid).toBe('alice-uid');
      expect(inspectSessionToken(bob.token)?.uid).toBe('bob-uid');

      revokeSessionToken(alice.token);
      expect(inspectSessionToken(alice.token)).toBeNull();
      expect(inspectSessionToken(bob.token)?.uid).toBe('bob-uid');

      // On-disk file must contain ONLY SHA-256 hashed sid keys, never raw sid or token
      const rawDisk = fs.readFileSync(revFile, 'utf-8');
      expect(rawDisk).not.toContain(alice.sid);
      expect(rawDisk).not.toContain(alice.token);
      const mode = fs.statSync(revFile).mode & 0o777;
      expect(mode).toBe(0o600);

      // Simulated server restart with a brand-new file store pointing to the same file
      const store2 = createFileRevocationStore(revFile);
      setSessionRevocationStoreForTests(store2);
      expect(inspectSessionToken(alice.token)).toBeNull();
      expect(inspectSessionToken(bob.token)?.uid).toBe('bob-uid');
      expect(getSessionRevocationStatus().available).toBe(true);
      expect(getSessionRevocationStatus().entryCount).toBe(1);
    });

    it('propagates revocation across separate OS processes sharing the revocation file', () => {
      const tmp = trackTempDir(makeTempDir('minato-h02-xproc-'));
      const revFile = path.join(tmp, 'revoked-sessions.json');
      const sharedSecret = crypto.randomBytes(32).toString('hex');
      const store = createFileRevocationStore(revFile);
      setSessionRevocationStoreForTests(store);

      // Issue a token signed by a known shared key and verify a child process observes revocation
      const signer = createScopedTokenSigner(sharedSecret);
      const sid = `sid-xproc-${crypto.randomUUID()}`;
      const sidHash = crypto
        .createHash('sha256')
        .update(`minato-revoked-sid:${sid}`, 'utf-8')
        .digest('hex');
      const exp = Date.now() + 60_000;
      const token = signer.sign({
        kind: 'session',
        sid,
        uid: 'cross-proc-user',
        role: 'workspace',
        nonce: 'n1',
        exp,
      });

      // Child process checks before revocation (expect valid)
      const checkScript = `
        import { createFileRevocationStore } from './server/security.ts';
        import crypto from 'node:crypto';
        const store = createFileRevocationStore(process.env.REV_FILE);
        const h = crypto.createHash('sha256').update('minato-revoked-sid:' + process.env.SID, 'utf-8').digest('hex');
        console.log(JSON.stringify({ revoked: store.isRevoked(h, Date.now()) }));
      `;
      const beforeOut = execFileSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', checkScript],
        {
          cwd: process.cwd(),
          env: { ...process.env, REV_FILE: revFile, SID: sid, MINATO_API_SECRET: sharedSecret, NODE_ENV: 'test' },
          encoding: 'utf-8',
        }
      ).trim();
      expect(JSON.parse(beforeOut)).toEqual({ revoked: false });

      // Revoke in parent process
      store.revoke(sidHash, exp, Date.now());
      expect(signer.verify(token).payload?.sid).toBe(sid);

      // Child process checks after revocation (expect revoked === true)
      const afterOut = execFileSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', checkScript],
        {
          cwd: process.cwd(),
          env: { ...process.env, REV_FILE: revFile, SID: sid, MINATO_API_SECRET: sharedSecret, NODE_ENV: 'test' },
          encoding: 'utf-8',
        }
      ).trim();
      expect(JSON.parse(afterOut)).toEqual({ revoked: true });
    });

    it('prunes expired revocation entries automatically during cleanup', () => {
      const tmp = trackTempDir(makeTempDir('minato-h02-expire-'));
      const revFile = path.join(tmp, 'revoked-sessions.json');
      const store = createFileRevocationStore(revFile);
      const now = Date.now();
      store.revoke('expired-hash', now - 1000, now - 2000);
      store.revoke('active-hash', now + 60_000, now);
      store.cleanup?.(now);
      expect(store.isRevoked('expired-hash', now)).toBe(false);
      expect(store.isRevoked('active-hash', now)).toBe(true);
      expect(store.getStatus().entryCount).toBe(1);
    });

    it('fails closed when revocation store file is corrupted', () => {
      const tmp = trackTempDir(makeTempDir('minato-h02-corrupt-'));
      const revFile = path.join(tmp, 'revoked-sessions.json');
      const store = createFileRevocationStore(revFile);
      setSessionRevocationStoreForTests(store);

      const user = issueSessionToken('workspace', { uid: 'safe-user', emailVerified: true });
      expect(inspectSessionToken(user.token)?.uid).toBe('safe-user');

      // Corrupt the revocation store on disk
      fs.writeFileSync(revFile, '{not-valid-json!!!', 'utf-8');

      // Must reject token (fail-closed) and mark store unavailable
      expect(inspectSessionToken(user.token)).toBeNull();
      const status = getSessionRevocationStatus();
      expect(status.available).toBe(false);
      expect(status.scope).toBe('unavailable');
    });
  });

  describe('M-01: Credential Service initialization observability & secret redaction', () => {
    it('tracks pending -> degraded -> recovered -> ok and redacts secrets from failure errors', () => {
      const monitor = createCredentialInitMonitor();
      expect(monitor.getSnapshot().state).toBe('pending');
      expect(monitor.getSnapshot().available).toBe(false);
      expect(monitor.getSnapshot().attemptCount).toBe(0);

      const degraded = monitor.recordSuccess({
        canSealNewCredentials: false,
        keySource: 'unconfigured',
        configurationError: 'Falta clave maestra; no usar sk-abcdefghijklmnopqrstuvwxyz123456',
      });
      expect(degraded.state).toBe('degraded');
      expect(degraded.available).toBe(true);
      expect(degraded.canSeal).toBe(false);
      expect(degraded.sanitizedError).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');

      const recovered = monitor.recordSuccess({
        canSealNewCredentials: true,
        keySource: 'env_master',
      });
      expect(recovered.state).toBe('recovered');
      expect(recovered.canSeal).toBe(true);
      expect(recovered.source).toBe('env_master');
      expect(recovered.sanitizedError).toBeNull();
      expect(recovered.attemptCount).toBe(2);

      const fakeGoogleKey = `AIza${'B'.repeat(35)}`;
      const failed = monitor.recordFailure(new Error(`RPC error with key ${fakeGoogleKey}`));
      expect(failed.state).toBe('failed');
      expect(failed.available).toBe(false);
      expect(failed.canSeal).toBe(false);
      expect(failed.sanitizedError).not.toContain(fakeGoogleKey);
    });

    it('reports ok directly when first initialization succeeds with sealing enabled', () => {
      const monitor = createCredentialInitMonitor();
      const ok = monitor.recordSuccess({
        canSealNewCredentials: true,
        keySource: 'local_managed',
      });
      expect(ok.state).toBe('ok');
      expect(ok.available).toBe(true);
      expect(ok.canSeal).toBe(true);
      expect(ok.initializedAt).toBeTruthy();
    });
  });

  describe('M-02: Environment-aware CSP hardening', () => {
    it('removes unsafe-inline and unsafe-eval from scriptSrc in production while keeping Firebase & app directives', () => {
      const prod = buildCspDirectives({ isProduction: true });
      expect(prod.scriptSrc).toContain("'self'");
      expect(prod.scriptSrc).toContain('https://apis.google.com');
      expect(prod.scriptSrc).not.toContain("'unsafe-inline'");
      expect(prod.scriptSrc).not.toContain("'unsafe-eval'");
      expect(prod.objectSrc).toEqual(["'none'"]);
      expect(prod.connectSrc).toContain('https://identitytoolkit.googleapis.com');
      expect(prod.frameSrc).toContain('https://*.firebaseapp.com');

      const dev = buildCspDirectives({ isProduction: false });
      expect(dev.scriptSrc).toContain("'unsafe-inline'");
      expect(dev.scriptSrc).toContain("'unsafe-eval'");

      const prodOptEval = buildCspDirectives({
        isProduction: true,
        allowUnsafeEval: true,
        previewOriginEnv: 'https://preview.example.com',
      });
      expect(prodOptEval.scriptSrc).toContain("'unsafe-eval'");
      expect(prodOptEval.scriptSrc).not.toContain("'unsafe-inline'");
      expect(prodOptEval.frameSrc).toContain('https://preview.example.com');
    });

    it('keeps index.html free of inline <script> tags and Live Studio iframe free of allow-same-origin', () => {
      const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
      const scriptTags = indexHtml.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
      for (const tag of scriptTags) {
        expect(tag).toMatch(/\bsrc=/i);
      }

      const liveStudio = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/LiveStudioTab.tsx'),
        'utf-8'
      );
      const sandboxMatch = liveStudio.match(/sandbox="([^"]+)"/);
      expect(sandboxMatch).toBeTruthy();
      expect(sandboxMatch?.[1]).not.toContain('allow-same-origin');
    });
  });

  describe('M-03: Environment-aware trust proxy & spoofed X-Forwarded-For protection', () => {
    it('resolves trust proxy accurately across local, Cloud Run, and explicit configurations', () => {
      expect(resolveTrustProxyConfig({})).toBe('loopback');
      expect(resolveTrustProxyConfig({ K_SERVICE: 'minato-svc' })).toBe(1);
      expect(resolveTrustProxyConfig({ MINATO_TRUST_PROXY: 'false' })).toBe(false);
      expect(resolveTrustProxyConfig({ MINATO_TRUST_PROXY: '0' })).toBe(false);
      expect(resolveTrustProxyConfig({ MINATO_TRUST_PROXY: 'off' })).toBe(false);
      expect(resolveTrustProxyConfig({ MINATO_TRUST_PROXY: 'true' })).toBe(1);
      expect(resolveTrustProxyConfig({ MINATO_TRUST_PROXY: '2' })).toBe(2);
      expect(resolveTrustProxyConfig({ MINATO_TRUST_PROXY: '99' })).toBe(5);
      expect(resolveTrustProxyConfig({ MINATO_TRUST_PROXY: '10.0.0.0/8' })).toBe('10.0.0.0/8');
    });

    it('ignores spoofed X-Forwarded-For beyond 1 hop and enforces rate limiting accurately', async () => {
      // Test A: trust proxy = false (direct untrusted socket ignores spoofed XFF entirely)
      const directApp = express();
      directApp.set('trust proxy', resolveTrustProxyConfig({ MINATO_TRUST_PROXY: 'false' }));
      directApp.use(
        rateLimit({
          windowMs: 60_000,
          max: 1,
          standardHeaders: true,
          legacyHeaders: false,
        })
      );
      directApp.get('/ping', (req, res) => res.json({ ip: req.ip }));

      const directServer = await new Promise<http.Server>((resolve) => {
        const s = directApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const addr = directServer.address() as { port: number };
        const r1 = await sendHttpGet(addr.port, '/ping', { 'X-Forwarded-For': '203.0.113.10' });
        const r2 = await sendHttpGet(addr.port, '/ping', { 'X-Forwarded-For': '198.51.100.77' });
        expect(r1.status).toBe(200);
        expect(JSON.parse(r1.body).ip).not.toBe('203.0.113.10');
        // Second request with DIFFERENT spoofed XFF MUST still hit rate limit (429)
        expect(r2.status).toBe(429);
      } finally {
        await new Promise<void>((resolve) => directServer.close(() => resolve()));
      }

      // Test B: trust proxy = 1 (Cloud Run single hop takes rightmost XFF entry, ignoring spoofed prefix)
      const proxyApp = express();
      proxyApp.set('trust proxy', resolveTrustProxyConfig({ K_SERVICE: 'minato-svc' }));
      proxyApp.get('/ip', (req, res) => res.json({ ip: req.ip }));

      const proxyServer = await new Promise<http.Server>((resolve) => {
        const s = proxyApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const addr = proxyServer.address() as { port: number };
        const res = await sendHttpGet(addr.port, '/ip', {
          'X-Forwarded-For': '1.2.3.4, 203.0.113.99',
        });
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body).ip).toBe('203.0.113.99');
      } finally {
        await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      }
    });
  });
});
