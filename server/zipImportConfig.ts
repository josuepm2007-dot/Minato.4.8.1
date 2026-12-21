export interface ZipImportLimits {
  /** Max compressed ZIP upload size in bytes (0 = unlimited). */
  maxUploadBytes: number;
  /** Max compressed ZIP upload size in MB (0 = unlimited). */
  maxUploadMb: number;
  /** Max number of file entries inside a ZIP (0 = unlimited). */
  maxFiles: number;
  /** Max total uncompressed bytes extracted from a ZIP (0 = unlimited). */
  maxUncompressedBytes: number;
  /** Max total uncompressed MB (0 = unlimited). */
  maxUncompressedMb: number;
  /** Max single extracted file size in bytes (0 = unlimited). */
  maxSingleFileBytes: number;
  /** Max compression ratio guard against zip bombs (0 = disabled). */
  maxCompressionRatio: number;
  /** Entries processed per async batch before yielding to the event loop. */
  batchSize: number;
  /** Chunk size used by resumable chunked uploads (safely below Cloud Run 32 MiB proxy limit). */
  chunkSizeBytes: number;
  chunkSizeMb: number;
  /** Max files captured in automatic v1 version snapshot after ZIP import. */
  snapshotMaxFiles: number;
  /** Default max files returned by workspace listing APIs. */
  maxListFiles: number;
  /** Honest platform limits outside MINATO's application code. */
  externalPlatformLimits: {
    cloudRunHttp1SingleRequestMb: number;
    cloudRunContainerMemoryMb: number;
    note: string;
  };
}

function readNonNegativeNumberEnv(key: string, fallback: number): number {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function readPositiveIntEnv(key: string, fallback: number, min = 1, max = 10000): number {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(max, parsed);
}

export function getZipImportLimits(): ZipImportLimits {
  const maxUploadMb = readNonNegativeNumberEnv('MINATO_ZIP_MAX_UPLOAD_MB', 250);
  const maxFiles = Math.floor(readNonNegativeNumberEnv('MINATO_ZIP_MAX_FILES', 50_000));
  const maxUncompressedMb = readNonNegativeNumberEnv('MINATO_ZIP_MAX_UNCOMPRESSED_MB', 512);
  const maxSingleFileMb = readNonNegativeNumberEnv('MINATO_ZIP_MAX_SINGLE_FILE_MB', 64);
  const maxCompressionRatio = readNonNegativeNumberEnv('MINATO_ZIP_MAX_COMPRESSION_RATIO', 200);
  const batchSize = readPositiveIntEnv('MINATO_ZIP_BATCH_SIZE', 50, 5, 500);
  // Keep default chunk size at 4 MB so requests always stay far below Cloud Run's 32 MiB HTTP/1.1 limit.
  const chunkSizeMb = Math.max(0.5, Math.min(16, readNonNegativeNumberEnv('MINATO_ZIP_CHUNK_SIZE_MB', 4)));
  const snapshotMaxFiles = Math.floor(
    readNonNegativeNumberEnv('MINATO_ZIP_SNAPSHOT_MAX_FILES', 1000)
  );
  const maxListFiles = readPositiveIntEnv('MINATO_PROJECT_MAX_LIST_FILES', 5000, 100, 100_000);

  return {
    maxUploadBytes: maxUploadMb === 0 ? 0 : Math.floor(maxUploadMb * 1024 * 1024),
    maxUploadMb,
    maxFiles,
    maxUncompressedBytes:
      maxUncompressedMb === 0 ? 0 : Math.floor(maxUncompressedMb * 1024 * 1024),
    maxUncompressedMb,
    maxSingleFileBytes: maxSingleFileMb === 0 ? 0 : Math.floor(maxSingleFileMb * 1024 * 1024),
    maxCompressionRatio,
    batchSize,
    chunkSizeBytes: Math.floor(chunkSizeMb * 1024 * 1024),
    chunkSizeMb,
    snapshotMaxFiles,
    maxListFiles,
    externalPlatformLimits: {
      cloudRunHttp1SingleRequestMb: 32,
      cloudRunContainerMemoryMb: 2048,
      note: 'Google Cloud Run aplica un límite externo de 32 MiB por petición HTTP/1.1 única (error 413 en el proxy antes de llegar al servidor). MINATO usa subida por fragmentos de 4 MB para superar ese límite de forma real sin cargar el ZIP completo en RAM.',
    },
  };
}

export function getProjectListMaxFiles(): number {
  return readPositiveIntEnv('MINATO_PROJECT_MAX_LIST_FILES', 5000, 100, 100_000);
}
