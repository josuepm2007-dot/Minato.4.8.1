/**
 * Legacy compatibility facade for MINATO's persistent credential engine.
 * All `.vault-key` / `MINATO_VAULT_SECRET` startup locks have been removed.
 * Authoritative implementation lives in `./credentialService.ts`.
 */
export {
  type CredentialAuditEvent,
  type CredentialFormat,
  type CredentialKeySource,
  type CredentialSystemStatus,
  type VaultSecretFormat,
  type VaultStatus,
  VaultLockedError,
  decryptSecret,
  decryptSecretForUser,
  encryptSecret,
  encryptSecretForUser,
  getCredentialAuditLog,
  getCredentialSystemStatus,
  getVaultStatus,
  initializeCredentialService,
  inspectEncryptedSecret,
  isAnyEncryptedSecret,
  isEncryptedSecret,
  redactSecrets,
  resealSecretForUser,
  resetVaultCacheForTest,
  sanitizeForExport,
  tryDecryptSecret,
  tryDecryptSecretForUser,
} from './credentialService.ts';
