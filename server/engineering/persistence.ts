import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STUDIO_DATA_ROOT } from '../studioStore.ts';

export const CURRENT_ENGINEERING_SCHEMA_VERSION = 1;

export interface VersionedEnvelope<T> {
  schemaVersion: number;
  storeName: string;
  updatedAt: string;
  checksumSha256: string;
  data: T;
}

export interface StoreHealthEntry {
  storeName: string;
  filePath: string;
  exists: boolean;
  schemaVersion: number;
  expectedVersion: number;
  checksumValid: boolean;
  migratedFrom?: number;
  error?: string;
}

export interface PersistenceBackupInfo {
  id: string;
  storeName: string;
  filePath: string;
  schemaVersion: number;
  createdAt: string;
  sizeBytes: number;
}

export interface PersistenceHealthReport {
  dataRoot: string;
  healthy: boolean;
  stores: StoreHealthEntry[];
  backups: PersistenceBackupInfo[];
  corruptedStores: string[];
}

export type StoreMigrationFn<T> = (raw: unknown, fromVersion: number) => T;

export function resolveEngineeringRoot(customBaseDir?: string): string {
  const base = customBaseDir?.trim()
    ? path.join(path.resolve(customBaseDir), 'minato-studio-3')
    : STUDIO_DATA_ROOT;
  const engDir = path.join(base, 'engineering');
  fs.mkdirSync(engDir, { recursive: true });
  return engDir;
}

export function computeChecksum(data: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(data))
    .digest('hex');
}

export function atomicWriteFile(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tmp, content, 'utf-8');
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    if (fs.existsSync(tmp)) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
    }
    throw err;
  }
}

export class VersionedPersistenceManager {
  private readonly rootDir: string;
  private readonly backupsDir: string;

  constructor(customBaseDir?: string) {
    this.rootDir = resolveEngineeringRoot(customBaseDir);
    this.backupsDir = path.join(this.rootDir, 'backups');
    fs.mkdirSync(this.backupsDir, { recursive: true });
  }

  getRootDir(): string {
    return this.rootDir;
  }

  getStorePath(storeName: string): string {
    const clean = storeName.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(this.rootDir, `${clean}.v1.json`);
  }

  createStoreBackup(storeName: string, reason = 'manual'): PersistenceBackupInfo | null {
    const filePath = this.getStorePath(storeName);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf-8');
    let schemaVersion = 0;
    try {
      const parsed = JSON.parse(raw) as Partial<VersionedEnvelope<unknown>>;
      if (typeof parsed.schemaVersion === 'number') {
        schemaVersion = parsed.schemaVersion;
      }
    } catch {
      schemaVersion = 0;
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeReason = reason.replace(/[^a-zA-Z0-9_-]/g, '-');
    const backupId = `${storeName}__${stamp}__${safeReason}__${crypto.randomUUID().slice(0, 6)}.json`;
    const backupPath = path.join(this.backupsDir, backupId);
    atomicWriteFile(backupPath, raw);

    return {
      id: backupId,
      storeName,
      filePath: backupPath,
      schemaVersion,
      createdAt: new Date().toISOString(),
      sizeBytes: Buffer.byteLength(raw, 'utf-8'),
    };
  }

  listBackups(storeName?: string): PersistenceBackupInfo[] {
    if (!fs.existsSync(this.backupsDir)) return [];
    const entries = fs.readdirSync(this.backupsDir, { withFileTypes: true });
    const result: PersistenceBackupInfo[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const parts = entry.name.split('__');
      const name = parts[0] || 'unknown';
      if (storeName && name !== storeName) continue;
      const fullPath = path.join(this.backupsDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        let schemaVersion = 0;
        try {
          const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as Partial<
            VersionedEnvelope<unknown>
          >;
          if (typeof parsed.schemaVersion === 'number') {
            schemaVersion = parsed.schemaVersion;
          }
        } catch {
          schemaVersion = 0;
        }
        result.push({
          id: entry.name,
          storeName: name,
          filePath: fullPath,
          schemaVersion,
          createdAt: stat.mtime.toISOString(),
          sizeBytes: stat.size,
        });
      } catch {
        continue;
      }
    }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  rollbackFromBackup(backupId: string): {
    ok: boolean;
    storeName: string;
    restoredPath: string;
    safetyBackupId?: string;
  } {
    const cleanId = path.basename(backupId);
    const backupPath = path.resolve(this.backupsDir, cleanId);
    if (!backupPath.startsWith(path.resolve(this.backupsDir) + path.sep)) {
      throw new Error('Ruta de respaldo inválida.');
    }
    if (!fs.existsSync(backupPath)) {
      throw new Error(`Respaldo no encontrado: ${cleanId}`);
    }
    const content = fs.readFileSync(backupPath, 'utf-8');
    let parsed: Partial<VersionedEnvelope<unknown>>;
    try {
      parsed = JSON.parse(content) as Partial<VersionedEnvelope<unknown>>;
    } catch {
      throw new Error('El respaldo seleccionado está corrupto y no es JSON válido.');
    }
    const storeName =
      typeof parsed.storeName === 'string' && parsed.storeName.trim()
        ? parsed.storeName.trim()
        : cleanId.split('__')[0] || 'unknown';

    if (
      typeof parsed.checksumSha256 === 'string' &&
      parsed.data !== undefined &&
      computeChecksum(parsed.data) !== parsed.checksumSha256
    ) {
      throw new Error('Verificación SHA-256 fallida para el respaldo seleccionado.');
    }

    const safety = this.createStoreBackup(storeName, 'before-rollback');
    const targetPath = this.getStorePath(storeName);
    atomicWriteFile(targetPath, content);

    const verifiedRead = fs.readFileSync(targetPath, 'utf-8');
    if (verifiedRead !== content) {
      throw new Error('La verificación posterior al rollback no coincidió.');
    }

    return {
      ok: true,
      storeName,
      restoredPath: targetPath,
      safetyBackupId: safety?.id,
    };
  }

  saveStore<T>(
    storeName: string,
    data: T,
    expectedVersion = CURRENT_ENGINEERING_SCHEMA_VERSION
  ): VersionedEnvelope<T> {
    const envelope: VersionedEnvelope<T> = {
      schemaVersion: expectedVersion,
      storeName,
      updatedAt: new Date().toISOString(),
      checksumSha256: computeChecksum(data),
      data,
    };
    const filePath = this.getStorePath(storeName);
    atomicWriteFile(filePath, JSON.stringify(envelope, null, 2));
    return envelope;
  }

  loadStore<T>(
    storeName: string,
    fallback: T,
    options?: {
      expectedVersion?: number;
      validate?: (data: unknown) => data is T;
      migrate?: StoreMigrationFn<T>;
    }
  ): {
    data: T;
    health: StoreHealthEntry;
  } {
    const expectedVersion = options?.expectedVersion ?? CURRENT_ENGINEERING_SCHEMA_VERSION;
    const filePath = this.getStorePath(storeName);
    if (!fs.existsSync(filePath)) {
      const saved = this.saveStore(storeName, fallback, expectedVersion);
      return {
        data: saved.data,
        health: {
          storeName,
          filePath,
          exists: true,
          schemaVersion: expectedVersion,
          expectedVersion,
          checksumValid: true,
        },
      };
    }

    try {
      const rawText = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(rawText) as Partial<VersionedEnvelope<unknown>>;

      // Handle legacy un-enveloped payloads or older schemaVersion
      const hasEnvelope =
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.schemaVersion === 'number' &&
        'data' in parsed;

      if (!hasEnvelope) {
        this.createStoreBackup(storeName, 'pre-migrate-v0');
        const migrated = options?.migrate
          ? options.migrate(parsed, 0)
          : (fallback as T);
        if (options?.validate && !options.validate(migrated)) {
          throw new Error('Validación fallida tras migración desde v0.');
        }
        this.saveStore(storeName, migrated, expectedVersion);
        return {
          data: migrated,
          health: {
            storeName,
            filePath,
            exists: true,
            schemaVersion: expectedVersion,
            expectedVersion,
            checksumValid: true,
            migratedFrom: 0,
          },
        };
      }

      const storedChecksum = parsed.checksumSha256;
      const computed = computeChecksum(parsed.data);
      const checksumValid =
        typeof storedChecksum === 'string' && storedChecksum === computed;

      if (!checksumValid) {
        this.createStoreBackup(storeName, 'corrupted-checksum');
        return {
          data: fallback,
          health: {
            storeName,
            filePath,
            exists: true,
            schemaVersion: parsed.schemaVersion || 0,
            expectedVersion,
            checksumValid: false,
            error: 'Checksum SHA-256 inválido: posible corrupción externa.',
          },
        };
      }

      const storedVersion = parsed.schemaVersion ?? 0;
      if (storedVersion !== expectedVersion) {
        this.createStoreBackup(storeName, `pre-migrate-v${storedVersion}`);
        const migrated = options?.migrate
          ? options.migrate(parsed.data, storedVersion)
          : (parsed.data as T);
        if (options?.validate && !options.validate(migrated)) {
          throw new Error(`Validación fallida al migrar de v${storedVersion} a v${expectedVersion}.`);
        }
        this.saveStore(storeName, migrated, expectedVersion);
        return {
          data: migrated,
          health: {
            storeName,
            filePath,
            exists: true,
            schemaVersion: expectedVersion,
            expectedVersion,
            checksumValid: true,
            migratedFrom: storedVersion,
          },
        };
      }

      if (options?.validate && !options.validate(parsed.data)) {
        return {
          data: fallback,
          health: {
            storeName,
            filePath,
            exists: true,
            schemaVersion: storedVersion,
            expectedVersion,
            checksumValid: false,
            error: 'Estructura de datos incompatible con el esquema esperado.',
          },
        };
      }

      return {
        data: parsed.data as T,
        health: {
          storeName,
          filePath,
          exists: true,
          schemaVersion: storedVersion,
          expectedVersion,
          checksumValid: true,
        },
      };
    } catch (err: unknown) {
      return {
        data: fallback,
        health: {
          storeName,
          filePath,
          exists: true,
          schemaVersion: 0,
          expectedVersion,
          checksumValid: false,
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  inspectHealth(knownStores: string[] = []): PersistenceHealthReport {
    const storeNames = new Set<string>(knownStores);
    if (fs.existsSync(this.rootDir)) {
      for (const entry of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.v1.json')) {
          storeNames.add(entry.name.replace(/\.v1\.json$/, ''));
        }
      }
    }

    const stores: StoreHealthEntry[] = [];
    const corruptedStores: string[] = [];

    for (const name of Array.from(storeNames).sort()) {
      const filePath = this.getStorePath(name);
      if (!fs.existsSync(filePath)) {
        stores.push({
          storeName: name,
          filePath,
          exists: false,
          schemaVersion: 0,
          expectedVersion: CURRENT_ENGINEERING_SCHEMA_VERSION,
          checksumValid: true,
        });
        continue;
      }
      try {
        const parsed = JSON.parse(
          fs.readFileSync(filePath, 'utf-8')
        ) as Partial<VersionedEnvelope<unknown>>;
        const checksumValid =
          typeof parsed.checksumSha256 === 'string' &&
          parsed.data !== undefined &&
          computeChecksum(parsed.data) === parsed.checksumSha256;
        const entry: StoreHealthEntry = {
          storeName: name,
          filePath,
          exists: true,
          schemaVersion:
            typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 0,
          expectedVersion: CURRENT_ENGINEERING_SCHEMA_VERSION,
          checksumValid,
        };
        if (!checksumValid) {
          entry.error = 'Checksum SHA-256 inválido.';
          corruptedStores.push(name);
        }
        stores.push(entry);
      } catch (err: unknown) {
        corruptedStores.push(name);
        stores.push({
          storeName: name,
          filePath,
          exists: true,
          schemaVersion: 0,
          expectedVersion: CURRENT_ENGINEERING_SCHEMA_VERSION,
          checksumValid: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      dataRoot: this.rootDir,
      healthy: corruptedStores.length === 0,
      stores,
      backups: this.listBackups(),
      corruptedStores,
    };
  }
}
