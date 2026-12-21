# Security Specification — MINATO Beta (v4.3.0)

## 1. Trust Boundaries & Server Hardening
1. **Localhost Binding & External Exposure Guard**:
   - The Express server binds to `127.0.0.1` by default (`MINATO_HOST` defaults to loopback).
   - External exposure (`0.0.0.0`) requires explicit `MINATO_ALLOW_EXTERNAL=true` together with strong administrative secret enforcement (`MINATO_ADMIN_SECRET`).
2. **Session Authentication, Firebase ID Token Binding & Origin Validation**:
   - `POST /api/auth/firebase` verifies RS256 Firebase ID Tokens against `gentle-scout-bc43l` JWKS (`verifyFirebaseIdToken`) and binds the verified UID into HMAC-signed `minatoSession` tokens. Spoofed or mismatched `X-Minato-Uid` / `ownerUid` headers are rejected with HTTP 403.
   - `/api/auth/session` mints HMAC-signed, time-expiring session tokens only when request `Origin`/`Referer` and `Host` match the strict allowlist (never trusting spoofed `X-Forwarded-*` headers when external exposure is disabled).
   - Every `/api/*` endpoint (outside `/api/health`, `/api/auth/session`, `/api/auth/firebase`, and token-scoped `/live-preview/*`) enforces `X-Minato-Session` token validation with TTL expiration and revocation support (`/api/auth/logout`).
   - Sensitive write/administrative routes (`/api/workspace/*`, `/api/agent/*`, `/api/providers/*`, `/api/settings`) enforce same-origin validation (`Origin`/`Host`) and single-use payload-bound HMAC approval tokens (`previewToken` / `proposalToken` + `approvalToken`).
   - Admin routes additionally verify `X-Minato-Admin` when `MINATO_ADMIN_SECRET` is configured.
3. **Live Studio Isolated Preview Architecture**:
   - Preview artifacts are served on `/live-preview/p/:token/*` (or an isolated `MINATO_PREVIEW_ORIGIN`) with strict `Content-Security-Policy` headers, `Referrer-Policy: no-referrer`, and sandbox iframe without `allow-same-origin`.
   - Temporary preview tokens (`issuePreviewToken`) bind strictly to the authorized `projectRoot` and `ownerUid`, blocking cross-project, cross-user, directory traversal, and sensitive dotfile access (`.env*`, `.git`, `providers.json`, `*.pem`, `*.key`).
4. **Providers, Persistent Credential Service (`enc:v3`) & SSRF / DNS-Rebinding Protection**:
   - Provider credentials are encrypted server-side exclusively using `enc:v3:<keyId>.<uidHash8>.<salt12>.<iv12>.<tag16>.<ciphertext>` (AES-256-GCM + HKDF-SHA256 + UID/keyId AAD) via `server/credentialService.ts`, requiring a cryptographically random 256-bit master key in Cloud Run/production via Cloud Secret Manager (`MINATO_SECRET_MANAGER_SECRET` + `MINATO_CREDENTIAL_KEY_ID`), Cloud KMS (`MINATO_KMS_KEY_RESOURCE` + `MINATO_KMS_WRAPPED_KEY`), or Secret-Manager-injected `MINATO_CREDENTIAL_MASTER_KEY`, plus controlled key rotation (`MINATO_CREDENTIAL_PREVIOUS_KEYS`). Predictable metadata-derived keys (`cloud_run_managed`) are prohibited for encrypting new credentials; if production keys are not yet configured, the backend remains operational (`operational: true`, `locked: false`) and only blocks new credential sealing (`503 MASTER_KEY_NOT_CONFIGURED`).
   - Legacy `enc:v2`/`enc:v1` ciphertexts and historical `enc:v3:cr*` records transition safely: recoverable entries (including read-only historical `cr*` keys loaded via `registerHistoricalCloudRunReadOnlyKeys`) decrypt in memory and migrate with verification into the active Secret Manager/KMS `enc:v3` key, while unrecoverable legacy entries remain intact in Firestore with `legacy_pending_recovery` state and never lock the backend or other providers.
   - Changing a provider's hostname/domain wipes stored primary and backup API keys (`shouldClearKeysOnHostChange`) and requires re-entering credentials, preventing credential leakage across domains.
   - All outbound HTTP/HTTPS calls (`server/netGuard.ts` -> `safeFetch`) enforce TLS verification, block non-loopback `http://`, resolve DNS prior to connection while rejecting private/loopback/link-local/carrier-grade NAT ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `::1`, `fc00::/7`, `fe80::/10`), and re-validate every HTTP redirect target.
5. **Git, Controlled Terminal & Auditability**:
   - `AgentTools` uses `execFile` without shell interpolation (`shell: false`), strict command allowlist (`python3`, `pytest`, `git` read-only subcommands, `ls`, `wc`, `ruff`, `flake8`, `mypy`), and flag allowlists (blocking `-c`, `-e`, `--upload-pack`, `git push`/`reset`/`clean`, and shell metacharacters).
   - Child environments are scrubbed (`buildSafeChildEnv`) so server secrets and API keys never leak into subprocesses.
   - Every file path argument is canonicalized with `fs.realpathSync` and constrained within the user's authorized workspace root (`WorkspaceManager`), rejecting symlinks pointing outside the project.
   - Every terminal/git execution writes an immutable structured record to the Agent Audit log (`GET /api/agent/audit`), and optional Docker sandbox isolation is supported via `MINATO_DOCKER_SANDBOX=true`.
6. **Backups & Integrity**:
   - Every atomic backup computes and verifies a **SHA-256** checksum inside `.sha256.json` manifests; tampered or mismatched backup manifests are rejected prior to restore.
   - Storage falls back to `/tmp` only when `~/.minato` is unavailable and emits explicit runtime security warnings.
7. **Global Chat Safe Default**:
   - `allowWorkspaceWrite` defaults strictly to `false`; explicit user opt-in is required before multi-agent orchestrations can write workspace files.

## 2. Firestore Data Invariants
1. Every document in `/users/{userId}`, `/users/{userId}/conversations/{conversationId}`, `/users/{userId}/conversations/{conversationId}/messages/{messageId}`, `/users/{userId}/projects/{projectId}`, `/users/{userId}/projects/{projectId}/versions/{versionId}`, `/users/{userId}/projects/{projectId}/research/{researchId}`, `/users/{userId}/tasks/{taskId}`, `/users/{userId}/providers/{providerId}`, `/users/{userId}/agents/{agentId}`, `/users/{userId}/memory/{memoryId}`, and `/users/{userId}/globalSessions/{sessionId}` belongs strictly to `userId` (`ownerId == request.auth.uid == userId`).
2. Only authenticated users with a verified email (`request.auth.token.email_verified == true`) can read or write their own documents.
3. No cross-user reads or list queries are permitted anywhere (zero blanket `isSignedIn()` reads).
4. All document IDs (`userId`, `conversationId`, `messageId`, `projectId`, `versionId`, `researchId`, `taskId`, `providerId`, `agentId`, `memoryId`, `sessionId`) must match `^[a-zA-Z0-9_\-]+$` and be at most 128 characters.
5. `createdAt`, `ownerId`, and `projectId` (where applicable) are immutable once created; all `createdAt`/`updatedAt` timestamps must equal `request.time`.
6. Messages, project versions, and saved project research can only be created when their parent document exists (`existsAfter`). Project version snapshots and chat messages are immutable (`allow update: if false`).
7. All strings and arrays have strict `.size()` bounds; `attachments` on messages is bounded to `<= 10` compact metadata maps; `citations` is bounded to `<= 25` on messages and `<= 30` on saved project research; `techStack` is bounded to `<= 20`; `providers` documents enforce strict URL/type/priority validation.

## 3. The "Dirty Dozen" Adversarial Payloads (All MUST fail with PERMISSION_DENIED)
1. **Unauthenticated read/write**: `auth = null` reading `/users/u1/conversations/c1` -> DENIED.
2. **Unverified email spoofing**: `auth = { uid: 'u1', token: { email: 'u1@example.com', email_verified: false } }` writing `/users/u1` -> DENIED.
3. **Cross-user profile/PII access**: `auth.uid = 'u2'` reading `/users/u1` -> DENIED.
4. **Cross-user list scraping**: `auth.uid = 'u2'` listing `/users/u1/conversations` -> DENIED.
5. **Identity spoofing on create**: `auth.uid = 'u1'` writing `/users/u1/conversations/c1` with `{ ownerId: 'u2', ... }` -> DENIED.
6. **Shadow field injection**: Writing `/users/u1/conversations/c1` with extra field `isAdmin: true` -> DENIED (`keys().hasOnly(...)`).
7. **Oversized path ID poisoning**: Creating doc with `conversationId` of 200+ characters or invalid characters (`../etc`) -> DENIED (`isValidId`).
8. **Timestamp forgery**: Creating `/users/u1/conversations/c1` with client-supplied `createdAt != request.time` -> DENIED.
9. **Immutable field tampering on update**: Updating `createdAt` or `ownerId` on `/users/u1/conversations/c1` -> DENIED.
10. **Orphaned message write**: Creating `/users/u1/conversations/nonexistent/messages/m1` when parent conversation does not exist -> DENIED (`existsAfter`).
11. **Oversized attachment array**: Creating message with 15 attachments or invalid non-map attachment element -> DENIED.
12. **Provider priority / type poisoning**: Creating `/users/u1/providers/p1` with `type: 'arbitrary'` or `priority: -50` or `url` over 500 chars -> DENIED.
