import http from 'node:http';
import express from 'express';
import { describe, expect, it } from 'vitest';
import { MinatoNativeEngine } from '../server/nativeEngine.ts';
import { createIntelligenceRouter } from '../server/routes/intelligence.ts';
import {
  BOOT_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  formatSessionCookieHeader,
  isSameOriginBrowserRequest,
  issueBootChallenge,
  issueSessionToken,
  parseCookies,
  requireApiSession,
  verifyAndConsumeBootChallenge,
} from '../server/security.ts';

function buildBootTestApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());

  const nativeEngine = new MinatoNativeEngine({ binaryPath: '/nonexistent/minato-native-engine' });

  app.get(['/', '/settings'], (req, res) => {
    const { challengeToken, bootCookieToken } = issueBootChallenge();
    res.append(
      'Set-Cookie',
      formatSessionCookieHeader(BOOT_COOKIE_NAME, bootCookieToken, req, {
        httpOnly: true,
        maxAgeSec: 300,
      })
    );
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/html; charset=utf-8').send(
      `<!doctype html><html><head><meta name="minato-boot-challenge" content="${challengeToken}" /></head><body>ok</body></html>`
    );
  });

  app.post('/api/auth/session', (req, res) => {
    const bodyObj = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      challenge?: unknown;
    };
    const customHeader = String(req.headers['x-requested-with'] || '').trim();
    const challenge = typeof bodyObj.challenge === 'string' ? bodyObj.challenge.trim() : '';
    const cookies = parseCookies(req);
    const bootCookie = cookies[BOOT_COOKIE_NAME] || '';
    if (
      customHeader !== 'MinatoStudio' ||
      !isSameOriginBrowserRequest(req) ||
      !verifyAndConsumeBootChallenge(challenge, bootCookie)
    ) {
      res.status(403).json({
        error: 'Solicitud de sesión rechazada: desafío de arranque o credencial inválida.',
      });
      return;
    }

    const session = issueSessionToken('workspace');
    const ttlSec = Math.floor((session.expiresAt - Date.now()) / 1000);
    res.setHeader('Set-Cookie', [
      formatSessionCookieHeader(SESSION_COOKIE_NAME, session.token, req, {
        httpOnly: true,
        maxAgeSec: ttlSec,
      }),
      formatSessionCookieHeader(CSRF_COOKIE_NAME, session.csrfToken, req, {
        httpOnly: false,
        maxAgeSec: ttlSec,
      }),
      formatSessionCookieHeader(BOOT_COOKIE_NAME, '', req, {
        httpOnly: true,
        maxAgeSec: 0,
      }),
    ]);
    res.json({
      token: session.token,
      csrfToken: session.csrfToken,
      expiresAt: session.expiresAt,
      role: session.role,
    });
  });

  app.use('/api', requireApiSession);
  app.use(
    '/api/intelligence',
    createIntelligenceRouter({
      supervisor: {} as never,
      repairEngine: {} as never,
      providers: {} as never,
      studioStore: {} as never,
      workspace: {} as never,
      nativeEngine,
    })
  );

  return { app, nativeEngine };
}

describe('MINATO 4.8.0 — Autenticación de arranque (minato_boot + CSRF)', () => {
  it('emite desafío en HTML + cookie minato_boot, valida una sola vez, exige CSRF y protege /api/intelligence/native-engine', async () => {
    const { app, nativeEngine } = buildBootTestApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Fresh HTML bootstrap on SPA route with HTTPS proxy headers
      const fwdHost = 'ais-dev-test.run.app';
      const fwdOrigin = `https://${fwdHost}`;
      const pageRes = await fetch(`${base}/settings`, {
        headers: {
          Accept: 'text/html',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': fwdHost,
        },
      });
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get('cache-control')).toBe('no-store');
      const html = await pageRes.text();
      const chMatch = html.match(/<meta\s+name="minato-boot-challenge"\s+content="([^"]+)"/i);
      expect(chMatch?.[1]).toBeTruthy();
      const challenge = chMatch![1];

      const bootSetCookie = pageRes.headers
        .getSetCookie()
        .find((c) => c.startsWith(`${BOOT_COOKIE_NAME}=`))!;
      expect(bootSetCookie).toContain('HttpOnly');
      expect(bootSetCookie).toContain('Secure');
      expect(bootSetCookie).toContain('SameSite=None');
      expect(bootSetCookie).toContain('Partitioned');
      const bootCookiePair = bootSetCookie.split(';')[0];

      // 2. Reject without cookie
      const noCookieRes = await fetch(`${base}/api/auth/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'MinatoStudio',
          'X-Forwarded-Host': fwdHost,
          Origin: fwdOrigin,
        },
        body: JSON.stringify({ challenge }),
      });
      expect(noCookieRes.status).toBe(403);

      // 3. Reject cross-origin
      const crossOriginRes = await fetch(`${base}/api/auth/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'MinatoStudio',
          'X-Forwarded-Host': fwdHost,
          Origin: 'https://evil.example.com',
          Cookie: bootCookiePair,
        },
        body: JSON.stringify({ challenge }),
      });
      expect(crossOriginRes.status).toBe(403);

      // 4. Reject missing X-Requested-With
      const missingHdrRes = await fetch(`${base}/api/auth/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Host': fwdHost,
          Origin: fwdOrigin,
          Cookie: bootCookiePair,
        },
        body: JSON.stringify({ challenge }),
      });
      expect(missingHdrRes.status).toBe(403);

      // 5. Succeed once with valid challenge + cookie + same-origin + header
      const okRes = await fetch(`${base}/api/auth/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'MinatoStudio',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': fwdHost,
          Origin: fwdOrigin,
          Cookie: bootCookiePair,
        },
        body: JSON.stringify({ challenge }),
      });
      expect(okRes.status).toBe(200);
      const sessionData = (await okRes.json()) as { token: string; csrfToken: string };
      expect(sessionData.token).toBeTruthy();
      expect(sessionData.csrfToken).toBeTruthy();

      const issuedCookies = okRes.headers.getSetCookie();
      expect(issuedCookies.some((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`) && c.includes('HttpOnly') && c.includes('Secure') && c.includes('SameSite=None') && c.includes('Partitioned'))).toBe(true);
      expect(issuedCookies.some((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`) && !c.includes('HttpOnly') && c.includes('Secure'))).toBe(true);
      expect(issuedCookies.some((c) => c.startsWith(`${BOOT_COOKIE_NAME}=`) && c.includes('Max-Age=0'))).toBe(true);

      const sessionCookiePair = issuedCookies
        .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`))!
        .split(';')[0];

      // 6. Reject reused challenge
      const replayRes = await fetch(`${base}/api/auth/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'MinatoStudio',
          'X-Forwarded-Host': fwdHost,
          Origin: fwdOrigin,
          Cookie: bootCookiePair,
        },
        body: JSON.stringify({ challenge }),
      });
      expect(replayRes.status).toBe(403);

      // 7. Protected route requires valid session
      const unauthNative = await fetch(`${base}/api/intelligence/native-engine`);
      expect(unauthNative.status).toBe(401);

      const authNative = await fetch(`${base}/api/intelligence/native-engine`, {
        headers: {
          'X-Minato-Session': sessionData.token,
          'X-Minato-CSRF': sessionData.csrfToken,
        },
      });
      expect(authNative.status).toBe(200);

      // 8. Cookie-authenticated mutating route requires matching X-Minato-CSRF
      const noCsrfRes = await fetch(`${base}/api/intelligence/native-engine/probe`, {
        method: 'POST',
        headers: {
          'X-Forwarded-Host': fwdHost,
          Origin: fwdOrigin,
          Cookie: sessionCookiePair,
        },
      });
      expect(noCsrfRes.status).toBe(403);

      const withCsrfRes = await fetch(`${base}/api/intelligence/native-engine/probe`, {
        method: 'POST',
        headers: {
          'X-Forwarded-Host': fwdHost,
          Origin: fwdOrigin,
          Cookie: sessionCookiePair,
          'X-Minato-CSRF': sessionData.csrfToken,
        },
      });
      expect(withCsrfRes.status).toBe(200);
    } finally {
      server.close();
      await nativeEngine.shutdown();
    }
  });
});
