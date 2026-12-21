import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import { extractText, getMeta } from 'unpdf';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_FORMATS,
  DEFAULT_VALIDATION_RULES,
} from './defaultFileFormats.ts';
import type {
  AnalyzedUploadRecord,
  ChatImagePart,
  StoredAttachmentSummary,
  ValidationStatus,
} from './types.ts';

export interface FormatCategory {
  id: string;
  key: string;
  name: string;
  description: string;
}

export interface FormatSignature {
  offset: number;
  hex: string;
}

export interface FormatDefinition {
  id: string;
  name: string;
  category: string;
  extensions: string[];
  mime_types: string[];
  signatures: FormatSignature[];
  description: string;
  parser: string;
  text_extraction: boolean;
  metadata_extraction: boolean;
  ai_analysis: boolean;
  encrypted_possible: boolean;
  supported_level: 'full' | 'metadata' | 'container' | 'header';
}

export interface ValidationRules {
  maxFileSizeBytes: number;
  maxFilesPerUpload: number;
  maxTextExtractChars: number;
  maxPromptContextChars: number;
  maxZipUncompressedBytes: number;
  maxZipCompressionRatio: number;
  maxZipEntries: number;
  prohibitAutoExecution: boolean;
  detectSpoofedExtensions: boolean;
  detectEncryptedContainers: boolean;
  blockPathTraversalInArchives: boolean;
}

const DATA_DIR = path.resolve(process.cwd(), 'data', 'file-formats');

function loadJsonOrFallback<T>(filename: string, fallback: T): T {
  try {
    const target = path.join(DATA_DIR, filename);
    if (fs.existsSync(target)) {
      return JSON.parse(fs.readFileSync(target, 'utf8')) as T;
    }
  } catch {
    // Fallback to embedded defaults if JSON files are absent or invalid
  }
  return fallback;
}

const categoriesList: FormatCategory[] = loadJsonOrFallback(
  'categories.json',
  DEFAULT_CATEGORIES
);
const formatsList: FormatDefinition[] = loadJsonOrFallback(
  'formats.json',
  DEFAULT_FORMATS
);
export const VALIDATION_RULES: ValidationRules = loadJsonOrFallback(
  'validation-rules.json',
  DEFAULT_VALIDATION_RULES
);

const categoryMap = new Map<string, FormatCategory>(
  categoriesList.map((c) => [c.key, c])
);
const formatById = new Map<string, FormatDefinition>(
  formatsList.map((f) => [f.id, f])
);
const formatsByExt = new Map<string, FormatDefinition[]>();

for (const fmt of formatsList) {
  for (const ext of fmt.extensions) {
    const key = ext.toLowerCase();
    const list = formatsByExt.get(key) || [];
    list.push(fmt);
    formatsByExt.set(key, list);
  }
}

export function getFormatRegistrySnapshot() {
  return {
    categories: categoriesList,
    formats: formatsList,
    rules: VALIDATION_RULES,
    stats: {
      totalCategories: categoriesList.length,
      totalFormatSpecs: formatsList.length,
      totalExtensions: formatsByExt.size,
    },
  };
}

// --- Magic Byte Helpers ---

function matchesHexSignature(buffer: Buffer, sig: FormatSignature): boolean {
  const cleanHex = sig.hex.replace(/\s+/g, '').toUpperCase();
  const byteLen = cleanHex.length / 2;
  if (byteLen <= 0 || buffer.length < sig.offset + byteLen) return false;
  const slice = buffer.subarray(sig.offset, sig.offset + byteLen);
  return slice.toString('hex').toUpperCase() === cleanHex;
}

function detectSignatureFormat(buffer: Buffer): {
  formatId: string;
  detail: string;
} | null {
  if (buffer.length < 2) return null;

  // RIFF family: WAV vs WEBP vs AVI
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF'
  ) {
    const sub = buffer.subarray(8, 12).toString('ascii');
    if (sub === 'WAVE') return { formatId: 'wav', detail: 'RIFF WAVE' };
    if (sub === 'WEBP') return { formatId: 'webp', detail: 'RIFF WEBP' };
    if (sub === 'AVI ') return { formatId: 'avi', detail: 'RIFF AVI' };
  }

  // ISOBMFF ftyp family: HEIC/HEIF/AVIF/MP4/MOV/M4A
  if (
    buffer.length >= 12 &&
    buffer.subarray(4, 8).toString('ascii') === 'ftyp'
  ) {
    const brand = buffer.subarray(8, 12).toString('ascii').toLowerCase();
    if (['heic', 'heix', 'hevc', 'mif1', 'msf1', 'avif', 'avis'].includes(brand)) {
      return { formatId: 'heif-avif', detail: `ISOBMFF ftyp=${brand}` };
    }
    if (brand === 'm4a ' || brand === 'm4b ') {
      return { formatId: 'audio-other', detail: `ISOBMFF ftyp=${brand}` };
    }
    return { formatId: 'mp4-mov', detail: `ISOBMFF ftyp=${brand}` };
  }

  // ZIP / PK container (may be DOCX/XLSX/PPTX/ODT/ODS/ODP/EPUB/ZIP)
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    ((buffer[2] === 0x03 && buffer[3] === 0x04) ||
      (buffer[2] === 0x05 && buffer[3] === 0x06))
  ) {
    return { formatId: 'zip', detail: 'PK ZIP Container' };
  }

  // Explicit magic byte checks across registry
  for (const fmt of formatsList) {
    if (fmt.id === 'zip' || fmt.id === 'docx' || fmt.id === 'xlsx' || fmt.id === 'pptx' || fmt.id === 'odt' || fmt.id === 'ods' || fmt.id === 'epub') {
      continue;
    }
    for (const sig of fmt.signatures) {
      if (matchesHexSignature(buffer, sig)) {
        return { formatId: fmt.id, detail: `Magic ${sig.hex}@${sig.offset}` };
      }
    }
  }

  return null;
}

function isLikelyTextBuffer(buffer: Buffer): {
  isText: boolean;
  nullBytes: number;
  printableRatio: number;
} {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (sample.length === 0) {
    return { isText: true, nullBytes: 0, printableRatio: 1 };
  }
  let nullBytes = 0;
  let controlBytes = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i];
    if (b === 0) {
      nullBytes++;
    } else if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      controlBytes++;
    }
  }
  const printableRatio = 1 - (nullBytes + controlBytes) / sample.length;
  const isText = nullBytes === 0 && printableRatio > 0.92;
  return { isText, nullBytes, printableRatio };
}

function inferTextFormatFromContent(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return 'plain-text';
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { cells?: unknown }).cells) &&
        (parsed as { nbformat?: unknown }).nbformat
      ) {
        return 'jupyter-notebook';
      }
      return 'config-structured';
    } catch {
      // not valid JSON
    }
  }
  if (trimmed.startsWith('<svg') || (trimmed.startsWith('<?xml') && trimmed.includes('<svg'))) {
    return 'svg';
  }
  if (
    trimmed.startsWith('<!DOCTYPE html') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<?xml') ||
    trimmed.startsWith('#!')
  ) {
    return 'code-source';
  }
  if (trimmed.includes('-----BEGIN ')) {
    return 'certificates-pem';
  }
  return null;
}

function resolveDeclaredExtension(filename: string): string {
  const lower = path.basename(filename).toLowerCase();
  if (lower === 'dockerfile' || lower === 'makefile' || lower === 'rakefile' || lower === 'gemfile') {
    return lower;
  }
  if (lower.endsWith('.tar.gz')) return '.tar.gz';
  if (lower.endsWith('.env.local')) return '.env.local';
  if (lower.endsWith('.env.production')) return '.env.production';
  const ext = path.extname(lower);
  if (!ext && lower.startsWith('.')) return lower;
  return ext;
}

// --- XML & OOXML / ODF Helpers ---

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripXmlToText(xml: string, blockTagPattern: RegExp): string {
  const withBreaks = xml.replace(blockTagPattern, '\n');
  const stripped = withBreaks.replace(/<[^>]+>/g, '');
  return decodeXmlEntities(stripped)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// --- Binary Metadata Parsers ---

function parsePngInfo(buf: Buffer): Record<string, string | number | boolean> {
  if (buf.length < 24) return { validHeader: false };
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24] ?? 0;
  const colorType = buf[25] ?? 0;
  return {
    width,
    height,
    dimensions: `${width}x${height}`,
    bitDepth,
    colorType,
  };
}

function parseGifInfo(buf: Buffer): Record<string, string | number | boolean> {
  if (buf.length < 10) return { validHeader: false };
  const version = buf.subarray(0, 6).toString('ascii');
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  return {
    version,
    width,
    height,
    dimensions: `${width}x${height}`,
  };
}

function parseBmpInfo(buf: Buffer): Record<string, string | number | boolean> {
  if (buf.length < 26) return { validHeader: false };
  const width = buf.readInt32LE(18);
  const height = Math.abs(buf.readInt32LE(22));
  return { width, height, dimensions: `${width}x${height}` };
}

function parseJpegInfo(buf: Buffer): Record<string, string | number | boolean> {
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2;
      continue;
    }
    if (marker === 0xda) break; // SOS
    const len = buf.readUInt16BE(offset + 2);
    if (len < 2 || offset + 2 + len > buf.length) break;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 9 <= buf.length) {
        const precision = buf[offset + 4];
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        return {
          width,
          height,
          dimensions: `${width}x${height}`,
          precision,
        };
      }
    }
    offset += 2 + len;
  }
  return {};
}

function parseWebpInfo(buf: Buffer): Record<string, string | number | boolean> {
  if (buf.length < 30) return {};
  const chunk = buf.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { codec: 'VP8X', width, height, dimensions: `${width}x${height}` };
  }
  if (chunk === 'VP8 ' && buf.length >= 30) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { codec: 'VP8', width, height, dimensions: `${width}x${height}` };
  }
  if (chunk === 'VP8L' && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { codec: 'VP8L', width, height, dimensions: `${width}x${height}` };
  }
  return { codec: chunk };
}

function parseWavInfo(buf: Buffer): Record<string, string | number | boolean> {
  if (buf.length < 44) return {};
  let offset = 12;
  const info: Record<string, string | number | boolean> = {};
  let byteRate = 0;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 24 <= buf.length) {
      info.channels = buf.readUInt16LE(offset + 10);
      info.sampleRateHz = buf.readUInt32LE(offset + 12);
      byteRate = buf.readUInt32LE(offset + 16);
      info.bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (id === 'data') {
      dataSize = size;
    }
    offset += 8 + size + (size % 2);
  }
  if (byteRate > 0 && dataSize > 0) {
    info.durationSeconds = Number((dataSize / byteRate).toFixed(2));
  }
  return info;
}

function parseFlacInfo(buf: Buffer): Record<string, string | number | boolean> {
  if (buf.length < 42) return {};
  // STREAMINFO starts at byte 8 (4 magic + 4 block header)
  const srBits = (buf[18] << 12) | (buf[19] << 4) | (buf[20] >> 4);
  const channels = ((buf[20] >> 1) & 0x07) + 1;
  const bps = (((buf[20] & 0x01) << 4) | (buf[21] >> 4)) + 1;
  const totalSamples =
    (BigInt(buf[21] & 0x0f) << 32n) | BigInt(buf.readUInt32BE(22));
  const duration =
    srBits > 0 ? Number((Number(totalSamples) / srBits).toFixed(2)) : 0;
  return {
    sampleRateHz: srBits,
    channels,
    bitsPerSample: bps,
    durationSeconds: duration,
  };
}

function parseMp3Info(buf: Buffer): Record<string, string | number | boolean> {
  const info: Record<string, string | number | boolean> = {};
  if (buf.length >= 10 && buf.subarray(0, 3).toString('ascii') === 'ID3') {
    info.id3Version = `2.${buf[3]}.${buf[4]}`;
    const tagSize =
      ((buf[6] & 0x7f) << 21) |
      ((buf[7] & 0x7f) << 14) |
      ((buf[8] & 0x7f) << 7) |
      (buf[9] & 0x7f);
    info.id3TagBytes = tagSize;
  }
  return info;
}

function parseIsobmffInfo(buf: Buffer): Record<string, string | number | boolean> {
  const info: Record<string, string | number | boolean> = {};
  if (buf.length >= 16 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    info.majorBrand = buf.subarray(8, 12).toString('ascii').trim();
    const brands: string[] = [];
    const ftypLen = Math.min(buf.readUInt32BE(0), buf.length, 128);
    for (let i = 16; i + 4 <= ftypLen; i += 4) {
      const b = buf.subarray(i, i + 4).toString('ascii').trim();
      if (b) brands.push(b);
    }
    if (brands.length) info.compatibleBrands = brands.join(', ');
  }
  return info;
}

function parseSqliteMetadata(buf: Buffer): {
  meta: Record<string, string | number | boolean>;
  schemaText: string;
} {
  if (buf.length < 100) {
    return { meta: { validSqlite: false }, schemaText: '' };
  }
  let pageSize = buf.readUInt16BE(16);
  if (pageSize === 1) pageSize = 65536;
  const encCode = buf.readUInt32LE(56);
  const encoding =
    encCode === 1 ? 'UTF-8' : encCode === 2 ? 'UTF-16le' : encCode === 3 ? 'UTF-16be' : 'Unknown';
  const dbPages = buf.readUInt32LE(28);
  const schemaTextRaw = buf.subarray(0, Math.min(buf.length, 512 * 1024)).toString('utf8');
  const ddlMatches = schemaTextRaw.match(
    /CREATE\s+(?:TABLE|VIEW|INDEX|TRIGGER)\s+[^;\x00-\x08]{3,400}/gi
  );
  const uniqueDdl = Array.from(new Set(ddlMatches || [])).slice(0, 60);
  return {
    meta: {
      pageSize,
      pageCount: dbPages,
      encoding,
      detectedStatements: uniqueDdl.length,
    },
    schemaText: uniqueDdl.length
      ? `Esquema SQLite detectado:\n${uniqueDdl.map((s) => `${s};`).join('\n')}`
      : 'Base de datos SQLite válida (sin sentencias CREATE visibles en las primeras páginas o tabla vacía).',
  };
}

function parseGgufInfo(buf: Buffer): Record<string, string | number | boolean> {
  if (buf.length < 24) return {};
  const version = buf.readUInt32LE(4);
  const tensorCount =
    version >= 2 ? Number(buf.readBigUInt64LE(8)) : buf.readUInt32LE(8);
  const kvCount =
    version >= 2 ? Number(buf.readBigUInt64LE(16)) : buf.readUInt32LE(12);
  return {
    ggufVersion: version,
    tensorCount,
    metadataKvCount: kvCount,
  };
}

function parseSafetensorsInfo(buf: Buffer): {
  meta: Record<string, string | number | boolean>;
  text: string;
} {
  if (buf.length < 16) return { meta: {}, text: '' };
  const headerLenBig = buf.readBigUInt64LE(0);
  const headerLen = Number(headerLenBig);
  if (!Number.isFinite(headerLen) || headerLen <= 2 || headerLen > 10_000_000 || 8 + headerLen > buf.length) {
    return { meta: { validHeader: false }, text: '' };
  }
  try {
    const jsonStr = buf.subarray(8, 8 + headerLen).toString('utf8');
    const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
    const keys = Object.keys(parsed).filter((k) => k !== '__metadata__');
    const sample = keys.slice(0, 40).map((k) => {
      const entry = parsed[k] as { dtype?: string; shape?: number[] };
      return `- ${k}: dtype=${entry?.dtype || '?'}, shape=[${(entry?.shape || []).join(', ')}]`;
    });
    return {
      meta: {
        tensorCount: keys.length,
        headerBytes: headerLen,
        hasMetadata: Boolean(parsed.__metadata__),
      },
      text: `Cabecera Safetensors (${keys.length} tensores):\n${sample.join('\n')}`,
    };
  } catch {
    return { meta: { validHeader: false }, text: '' };
  }
}

function parseGlbInfo(buf: Buffer): {
  meta: Record<string, string | number | boolean>;
  text: string;
} {
  if (buf.length < 20) return { meta: {}, text: '' };
  const version = buf.readUInt32LE(4);
  const totalLength = buf.readUInt32LE(8);
  const chunk0Len = buf.readUInt32LE(12);
  const chunk0Type = buf.subarray(16, 20).toString('ascii');
  if (chunk0Type === 'JSON' && 20 + chunk0Len <= buf.length && chunk0Len <= 4_000_000) {
    const jsonText = buf.subarray(20, 20 + chunk0Len).toString('utf8').trim();
    return {
      meta: { gltfVersion: version, declaredLength: totalLength },
      text: jsonText.slice(0, 20_000),
    };
  }
  return { meta: { gltfVersion: version, declaredLength: totalLength }, text: '' };
}

function parseRtfToText(raw: string): string {
  return raw
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\line/g, '\n')
    .replace(/\\tab/g, '\t')
    .replace(/\\'([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseIpynbToText(raw: string): {
  text: string;
  cellCount: number;
} {
  const nb = JSON.parse(raw) as {
    cells?: Array<{
      cell_type?: string;
      source?: string[] | string;
    }>;
  };
  const cells = Array.isArray(nb.cells) ? nb.cells : [];
  const out: string[] = [];
  cells.forEach((cell, i) => {
    const src = Array.isArray(cell.source)
      ? cell.source.join('')
      : String(cell.source || '');
    out.push(`### Celda ${i + 1} (${cell.cell_type || 'unknown'})\n${src}`);
  });
  return { text: out.join('\n\n'), cellCount: cells.length };
}

// --- Safe ZIP / OOXML / ODF / EPUB Inspector ---

async function inspectZipContainer(
  buffer: Buffer,
  declaredExt: string
): Promise<{
  detectedZipSubformat: string;
  entriesCount: number;
  encrypted: boolean;
  zipBombRisk: boolean;
  pathTraversalRisk: boolean;
  listingText: string;
  extractedText: string;
}> {
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files);
  const entryLimit = VALIDATION_RULES.maxZipEntries;
  let totalUncompressed = 0;
  let encrypted = false;
  let pathTraversalRisk = false;
  let zipBombRisk = false;
  const listing: string[] = [];

  for (const name of names.slice(0, entryLimit)) {
    const entry = zip.files[name];
    if (
      name.includes('..') ||
      path.isAbsolute(name) ||
      name.startsWith('\\')
    ) {
      pathTraversalRisk = true;
    }
    const internal = entry as unknown as {
      _data?: { uncompressedSize?: number; compressedSize?: number; bitFlag?: number };
    };
    const uncompressed = internal._data?.uncompressedSize || 0;
    const bitFlag = internal._data?.bitFlag || 0;
    if ((bitFlag & 1) === 1) encrypted = true;
    totalUncompressed += uncompressed;
    if (!entry.dir) {
      listing.push(`${name} (${uncompressed} B)`);
    }
  }

  if (
    names.length > entryLimit ||
    totalUncompressed > VALIDATION_RULES.maxZipUncompressedBytes ||
    (buffer.length > 0 &&
      totalUncompressed / buffer.length > VALIDATION_RULES.maxZipCompressionRatio)
  ) {
    zipBombRisk = true;
  }

  // Detect ZIP-based specific format
  let subformat = 'zip';
  if (zip.file('word/document.xml')) subformat = 'docx';
  else if (zip.file('xl/workbook.xml')) subformat = 'xlsx';
  else if (zip.file('ppt/presentation.xml')) subformat = 'pptx';
  else if (zip.file('META-INF/container.xml')) subformat = 'epub';
  else if (zip.file('mimetype')) {
    const mimeStr = (await zip.file('mimetype')!.async('string')).trim();
    if (mimeStr.includes('opendocument.text')) subformat = 'odt';
    else if (mimeStr.includes('opendocument.spreadsheet')) subformat = 'ods';
    else if (mimeStr.includes('opendocument.presentation')) subformat = 'odp';
    else if (mimeStr.includes('epub')) subformat = 'epub';
  } else if (declaredExt === '.odt') subformat = 'odt';
  else if (declaredExt === '.ods') subformat = 'ods';

  if (zipBombRisk || pathTraversalRisk || encrypted) {
    return {
      detectedZipSubformat: subformat,
      entriesCount: names.length,
      encrypted,
      zipBombRisk,
      pathTraversalRisk,
      listingText: listing.slice(0, 120).join('\n'),
      extractedText: '',
    };
  }

  let extractedText = '';

  if (subformat === 'docx') {
    const parts: string[] = [];
    const docXml = await zip.file('word/document.xml')?.async('string');
    if (docXml) {
      parts.push(stripXmlToText(docXml, /<\/(?:w:p|w:tr|w:br|w:cr)>/g));
    }
    for (const extra of names.filter((n) => /^word\/(header|footer|comments)\d*\.xml$/.test(n))) {
      const xml = await zip.file(extra)?.async('string');
      if (xml) parts.push(`[${extra}]\n${stripXmlToText(xml, /<\/(?:w:p|w:tr)>/g)}`);
    }
    extractedText = parts.filter(Boolean).join('\n\n');
  } else if (subformat === 'xlsx') {
    const sharedStrings: string[] = [];
    const ssXml = await zip.file('xl/sharedStrings.xml')?.async('string');
    if (ssXml) {
      const siMatches = ssXml.match(/<si[\s\S]*?<\/si>/g) || [];
      for (const si of siMatches) {
        sharedStrings.push(stripXmlToText(si, /<\/t>/g).replace(/\n+/g, ' '));
      }
    }
    const sheetNames = names
      .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
      .sort();
    const sheetTexts: string[] = [];
    for (const sheet of sheetNames.slice(0, 10)) {
      const xml = await zip.file(sheet)?.async('string');
      if (!xml) continue;
      const rows = xml.match(/<row[\s\S]*?<\/row>/g) || [];
      const rowLines: string[] = [];
      for (const row of rows.slice(0, 300)) {
        const cells = row.match(/<c[\s\S]*?<\/c>/g) || [];
        const vals = cells.map((c) => {
          const isShared = /\bt="s"/.test(c);
          const vMatch = c.match(/<v>([\s\S]*?)<\/v>/);
          const inlineMatch = c.match(/<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>[\s\S]*?<\/is>/);
          if (inlineMatch) return decodeXmlEntities(inlineMatch[1]);
          if (vMatch) {
            if (isShared) {
              const idx = Number(vMatch[1]);
              return sharedStrings[idx] ?? vMatch[1];
            }
            return vMatch[1];
          }
          return '';
        });
        rowLines.push(vals.join(' | '));
      }
      sheetTexts.push(`=== ${sheet} ===\n${rowLines.join('\n')}`);
    }
    extractedText = sheetTexts.join('\n\n');
  } else if (subformat === 'pptx') {
    const slideFiles = names
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const slides: string[] = [];
    for (const sf of slideFiles.slice(0, 100)) {
      const xml = await zip.file(sf)?.async('string');
      if (xml) {
        const txt = stripXmlToText(xml, /<\/(?:a:p|p:sp)>/g);
        if (txt) slides.push(`--- ${sf} ---\n${txt}`);
      }
    }
    extractedText = slides.join('\n\n');
  } else if (subformat === 'odt' || subformat === 'ods' || subformat === 'odp') {
    const contentXml = await zip.file('content.xml')?.async('string');
    if (contentXml) {
      extractedText = stripXmlToText(
        contentXml,
        /<\/(?:text:p|text:h|table:table-row)>/g
      );
    }
  } else if (subformat === 'epub') {
    const xhtmlFiles = names
      .filter((n) => /\.(xhtml|html|htm)$/i.test(n))
      .sort();
    const chapters: string[] = [];
    let totalLen = 0;
    for (const f of xhtmlFiles.slice(0, 40)) {
      const html = await zip.file(f)?.async('string');
      if (!html) continue;
      const clean = stripXmlToText(html, /<\/(?:p|div|h\d|li|br)>/gi);
      if (clean) {
        chapters.push(`--- ${f} ---\n${clean}`);
        totalLen += clean.length;
        if (totalLen > VALIDATION_RULES.maxTextExtractChars) break;
      }
    }
    extractedText = chapters.join('\n\n');
  } else {
    // Generic ZIP: list structure + extract readable text files inside
    const textEntries = names
      .filter((n) =>
        /\.(txt|md|json|yaml|yml|toml|py|js|ts|tsx|jsx|html|css|sql|sh|xml|csv|env|ini|cfg|rs|go|java|c|cpp|h)$/i.test(
          n
        )
      )
      .slice(0, 15);
    const snippets: string[] = [
      `Contenido del archivo ZIP (${names.length} entrada(s)):\n${listing.slice(0, 120).join('\n')}`,
    ];
    let budget = 35_000;
    for (const te of textEntries) {
      if (budget <= 0) break;
      const file = zip.file(te);
      if (!file || file.dir) continue;
      try {
        const content = await file.async('string');
        const chunk = content.slice(0, Math.min(content.length, 4000, budget));
        snippets.push(`--- ${te} ---\n${chunk}`);
        budget -= chunk.length;
      } catch {
        continue;
      }
    }
    extractedText = snippets.join('\n\n');
  }

  return {
    detectedZipSubformat: subformat,
    entriesCount: names.length,
    encrypted,
    zipBombRisk,
    pathTraversalRisk,
    listingText: listing.slice(0, 120).join('\n'),
    extractedText,
  };
}

// --- Upload Store & Main Analyzer ---

export class UploadAnalyzerStore {
  private uploads = new Map<string, AnalyzedUploadRecord>();
  private maxStored = 120;

  get(id: string): AnalyzedUploadRecord | undefined {
    return this.uploads.get(id);
  }

  getMany(ids: string[]): AnalyzedUploadRecord[] {
    const result: AnalyzedUploadRecord[] = [];
    for (const id of ids) {
      const rec = this.uploads.get(id);
      if (rec) result.push(rec);
    }
    return result;
  }

  toPublicSummary(rec: AnalyzedUploadRecord): StoredAttachmentSummary {
    const {
      extractedText: _t,
      truncated: _tr,
      inlineImage: _img,
      createdAt: _ca,
      ...summary
    } = rec;
    return summary;
  }

  private saveRecord(rec: AnalyzedUploadRecord) {
    this.uploads.set(rec.id, rec);
    if (this.uploads.size > this.maxStored) {
      const oldestKey = this.uploads.keys().next().value;
      if (oldestKey) this.uploads.delete(oldestKey);
    }
  }

  async analyzeFile(
    rawFilename: string,
    browserMime: string,
    buffer: Buffer
  ): Promise<AnalyzedUploadRecord> {
    const filename = path.basename(rawFilename || 'archivo_sin_nombre');
    const declaredExt = resolveDeclaredExtension(filename);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const id = crypto.randomUUID();

    const warnings: string[] = [];
    const errors: string[] = [];
    const metadata: Record<string, string | number | boolean> = {
      declaredExtension: declaredExt || '(sin extensión)',
      browserMime: browserMime || 'application/octet-stream',
    };

    if (buffer.length === 0) {
      errors.push('El archivo está vacío (0 bytes).');
    } else if (buffer.length > VALIDATION_RULES.maxFileSizeBytes) {
      errors.push(
        `El archivo supera el límite permitido (${Math.round(VALIDATION_RULES.maxFileSizeBytes / (1024 * 1024))} MB).`
      );
    }

    // Step 1: Identify by magic signature, extension, and content heuristics
    const sigMatch = detectSignatureFormat(buffer);
    const extMatches = declaredExt ? formatsByExt.get(declaredExt) || [] : [];
    const textProbe = isLikelyTextBuffer(buffer);

    let resolvedFormat: FormatDefinition | undefined;
    let detectionMethod: AnalyzedUploadRecord['detectionMethod'] = 'unknown';

    if (sigMatch) {
      resolvedFormat = formatById.get(sigMatch.formatId);
      detectionMethod = 'signature';
      metadata.signatureDetail = sigMatch.detail;
    }

    let zipResult: Awaited<ReturnType<typeof inspectZipContainer>> | null = null;

    // Refine ZIP subformat (docx/xlsx/pptx/odt/ods/epub)
    if (sigMatch?.formatId === 'zip' && errors.length === 0) {
      try {
        zipResult = await inspectZipContainer(buffer, declaredExt);
        metadata.zipEntries = zipResult.entriesCount;
        metadata.zipSubformat = zipResult.detectedZipSubformat;
        const subFmt =
          zipResult.detectedZipSubformat === 'odt' ||
          zipResult.detectedZipSubformat === 'ods' ||
          zipResult.detectedZipSubformat === 'odp'
            ? zipResult.detectedZipSubformat === 'odp'
              ? 'odp-ppt'
              : zipResult.detectedZipSubformat
            : zipResult.detectedZipSubformat;
        if (formatById.has(subFmt)) {
          resolvedFormat = formatById.get(subFmt);
        }
        if (zipResult.zipBombRisk) {
          errors.push(
            'Contenedor comprimido bloqueado por riesgo de expansión excesiva (ZIP bomb).'
          );
        }
        if (zipResult.pathTraversalRisk) {
          errors.push(
            'El contenedor contiene rutas internas inseguras (path traversal).'
          );
        }
        if (zipResult.encrypted) {
          warnings.push('El archivo comprimido contiene entradas cifradas con contraseña.');
        }
      } catch {
        errors.push('El contenedor ZIP está corrupto o truncado.');
      }
    }

    if (!resolvedFormat && extMatches.length > 0) {
      resolvedFormat = extMatches[0];
      detectionMethod = 'extension';
    }

    if (!resolvedFormat && textProbe.isText) {
      const textSample = buffer.subarray(0, 65536).toString('utf8');
      const heuristicId = inferTextFormatFromContent(textSample);
      if (heuristicId && formatById.has(heuristicId)) {
        resolvedFormat = formatById.get(heuristicId);
        detectionMethod = 'content-heuristic';
      } else {
        resolvedFormat = formatById.get('plain-text');
        detectionMethod = 'content-heuristic';
      }
    }

    // Step 2: Spoofing & consistency validation
    let validationStatus: ValidationStatus = 'valid';
    if (VALIDATION_RULES.detectSpoofedExtensions && sigMatch && declaredExt) {
      const sigId = resolvedFormat?.id || sigMatch.formatId;
      const compatibleWithDeclared =
        extMatches.some((f) => f.id === sigId) ||
        (sigMatch.formatId === 'zip' &&
          ['.docx', '.docm', '.dotx', '.xlsx', '.xlsm', '.xlsb', '.pptx', '.pptm', '.ppsx', '.odt', '.ods', '.odp', '.epub', '.zip', '.jar', '.apk', '.ipa', '.whl', '.3mf', '.ora', '.kra'].includes(
            declaredExt
          )) ||
        (sigMatch.formatId === 'mp4-mov' &&
          ['.mp4', '.m4v', '.mov', '.m4a', '.3gp', '.3g2', '.heic', '.avif'].includes(
            declaredExt
          ));

      if (!compatibleWithDeclared && extMatches.length > 0) {
        validationStatus = 'spoofed';
        warnings.push(
          `La extensión declarada (${declaredExt}) no coincide con la firma binaria real (${resolvedFormat?.name || sigMatch.detail}).`
        );
      }
    }

    if (
      sigMatch?.formatId === 'executables-elf-pe' ||
      sigMatch?.formatId === 'linux-packages'
    ) {
      warnings.push(
        'Archivo binario ejecutable/paquete detectado: ejecución automática estrictamente prohibida.'
      );
    }

    // Step 3: Content & Metadata Extraction
    let extractedText = '';
    let inlineImage: ChatImagePart | undefined;

    if (errors.length === 0) {
      const fmtId = resolvedFormat?.id || 'unknown';
      try {
        if (fmtId === 'pdf') {
          const uint8 = new Uint8Array(buffer);
          const { text, totalPages } = await extractText(uint8, {
            mergePages: true,
          });
          metadata.pages = totalPages;
          try {
            const meta = await getMeta(uint8);
            if (meta?.info && typeof meta.info === 'object') {
              const info = meta.info as unknown as Record<string, unknown>;
              if (info.Title) metadata.title = String(info.Title);
              if (info.Author) metadata.author = String(info.Author);
              if (info.Producer) metadata.producer = String(info.Producer);
            }
          } catch {
            // ignore optional pdf metadata errors
          }
          extractedText = text || '';
          if (!extractedText.trim()) {
            warnings.push(
              'El PDF no contiene capa de texto extraíble (puede ser escaneado o basado en imágenes).'
            );
          }
        } else if (zipResult) {
          extractedText = zipResult.extractedText || zipResult.listingText;
        } else if (
          fmtId === 'gzip-tar' &&
          buffer.length >= 2 &&
          buffer[0] === 0x1f &&
          buffer[1] === 0x8b
        ) {
          try {
            const gunzipped = zlib.gunzipSync(buffer, {
              maxOutputLength: 50 * 1024 * 1024,
            });
            metadata.decompressedBytes = gunzipped.length;
            const probe = isLikelyTextBuffer(gunzipped);
            if (probe.isText) {
              extractedText = gunzipped.toString('utf8');
            } else {
              extractedText = `Archivo comprimido GZip descomprimido (${gunzipped.length} B, contenido binario o TAR).`;
            }
          } catch {
            errors.push('No se pudo descomprimir el flujo GZip (corrupto o supera límite seguro).');
          }
        } else if (fmtId === 'sqlite') {
          const parsed = parseSqliteMetadata(buffer);
          Object.assign(metadata, parsed.meta);
          extractedText = parsed.schemaText;
        } else if (fmtId === 'gguf') {
          Object.assign(metadata, parseGgufInfo(buffer));
          extractedText = `Modelo LLM GGUF detectado (${JSON.stringify(metadata)}).`;
        } else if (fmtId === 'safetensors') {
          const parsed = parseSafetensorsInfo(buffer);
          Object.assign(metadata, parsed.meta);
          extractedText = parsed.text;
        } else if (fmtId === 'glb') {
          const parsed = parseGlbInfo(buffer);
          Object.assign(metadata, parsed.meta);
          extractedText = parsed.text;
        } else if (fmtId === 'png') {
          Object.assign(metadata, parsePngInfo(buffer));
          if (buffer.length <= 8 * 1024 * 1024) {
            inlineImage = {
              mimeType: 'image/png',
              base64: buffer.toString('base64'),
              filename,
            };
          }
        } else if (fmtId === 'jpeg') {
          Object.assign(metadata, parseJpegInfo(buffer));
          if (buffer.length <= 8 * 1024 * 1024) {
            inlineImage = {
              mimeType: 'image/jpeg',
              base64: buffer.toString('base64'),
              filename,
            };
          }
        } else if (fmtId === 'gif') {
          Object.assign(metadata, parseGifInfo(buffer));
          if (buffer.length <= 8 * 1024 * 1024) {
            inlineImage = {
              mimeType: 'image/gif',
              base64: buffer.toString('base64'),
              filename,
            };
          }
        } else if (fmtId === 'webp') {
          Object.assign(metadata, parseWebpInfo(buffer));
          if (buffer.length <= 8 * 1024 * 1024) {
            inlineImage = {
              mimeType: 'image/webp',
              base64: buffer.toString('base64'),
              filename,
            };
          }
        } else if (fmtId === 'bmp') {
          Object.assign(metadata, parseBmpInfo(buffer));
        } else if (fmtId === 'wav') {
          Object.assign(metadata, parseWavInfo(buffer));
        } else if (fmtId === 'flac') {
          Object.assign(metadata, parseFlacInfo(buffer));
        } else if (fmtId === 'mp3') {
          Object.assign(metadata, parseMp3Info(buffer));
        } else if (fmtId === 'mp4-mov' || fmtId === 'heif-avif') {
          Object.assign(metadata, parseIsobmffInfo(buffer));
        } else if (fmtId === 'rtf') {
          extractedText = parseRtfToText(buffer.toString('utf8'));
        } else if (fmtId === 'jupyter-notebook') {
          try {
            const nb = parseIpynbToText(buffer.toString('utf8'));
            metadata.cells = nb.cellCount;
            extractedText = nb.text;
          } catch {
            warnings.push('El archivo .ipynb tiene errores de sintaxis JSON.');
            extractedText = buffer.toString('utf8');
          }
        } else if (textProbe.isText) {
          const rawText = buffer.toString('utf8').replace(/^\uFEFF/, '');
          metadata.lines = rawText.split(/\r?\n/).length;
          if (declaredExt === '.json') {
            try {
              JSON.parse(rawText);
              metadata.validJson = true;
            } catch (e: unknown) {
              metadata.validJson = false;
              warnings.push(
                `JSON con error de sintaxis: ${e instanceof Error ? e.message : String(e)}`
              );
            }
          }
          if (
            rawText.includes('-----BEGIN ENCRYPTED') ||
            rawText.includes('Proc-Type: 4,ENCRYPTED')
          ) {
            validationStatus = 'encrypted';
            warnings.push('Contenido criptográfico protegido con contraseña.');
          }
          extractedText = rawText;
        } else {
          // Binary fallback: provide hex signature + printable ASCII strings
          const headHex = buffer
            .subarray(0, 64)
            .toString('hex')
            .match(/.{1,2}/g)
            ?.join(' ') || '';
          const asciiStrings = buffer
            .subarray(0, Math.min(buffer.length, 64 * 1024))
            .toString('latin1')
            .match(/[ -~]{6,}/g)
            ?.slice(0, 30)
            .join('\n');
          metadata.binaryFile = true;
          extractedText = `Cabecera hexadecimal (primeros 64 bytes):\n${headHex}${
            asciiStrings ? `\n\nCadenas legibles detectadas:\n${asciiStrings}` : ''
          }`;
          if (!resolvedFormat) {
            warnings.push(
              'Formato binario no catalogado: solo se extrajeron firma hexadecimal y metadatos básicos.'
            );
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/password|encrypt/i.test(msg)) {
          validationStatus = 'encrypted';
          warnings.push('El archivo está cifrado o protegido con contraseña.');
        } else {
          errors.push(`Error leyendo estructura del formato: ${msg}`);
        }
      }
    }

    if (errors.length > 0 && validationStatus === 'valid') {
      validationStatus = 'corrupted';
    } else if (warnings.length > 0 && validationStatus === 'valid') {
      validationStatus = 'warning';
    } else if (!resolvedFormat && validationStatus === 'valid') {
      validationStatus = 'unsupported';
    }

    const maxChars = VALIDATION_RULES.maxTextExtractChars;
    const truncated = extractedText.length > maxChars;
    const boundedText = truncated
      ? `${extractedText.slice(0, maxChars)}\n\n... [contenido truncado a ${maxChars} caracteres]`
      : extractedText;

    const categoryKey = resolvedFormat?.category || 'other';
    const categoryName = categoryMap.get(categoryKey)?.name || 'Otros y binarios';

    const record: AnalyzedUploadRecord = {
      id,
      filename,
      size: buffer.length,
      sha256,
      formatId: resolvedFormat?.id || 'unknown',
      formatName:
        resolvedFormat?.name ||
        (textProbe.isText ? 'Texto plano / Desconocido' : 'Binario desconocido'),
      category: categoryKey,
      categoryName,
      mimeType:
        resolvedFormat?.mime_types[0] ||
        browserMime ||
        (textProbe.isText ? 'text/plain' : 'application/octet-stream'),
      detectionMethod,
      supportedLevel:
        resolvedFormat?.supported_level || (textProbe.isText ? 'full' : 'header'),
      validationStatus,
      warnings,
      errors,
      metadata,
      extractedPreview: boundedText.slice(0, 600),
      extractedLength: boundedText.length,
      hasInlineImage: Boolean(inlineImage),
      extractedText: boundedText,
      truncated,
      inlineImage,
      createdAt: Date.now(),
    };

    this.saveRecord(record);
    return record;
  }
}

export function formatAttachmentsForPrompt(
  records: AnalyzedUploadRecord[]
): { contextText: string; images: ChatImagePart[] } {
  if (records.length === 0) return { contextText: '', images: [] };

  const images: ChatImagePart[] = [];
  const totalBudget = VALIDATION_RULES.maxPromptContextChars;
  const perFileBudget = Math.max(
    2500,
    Math.floor(totalBudget / records.length)
  );

  const blocks = records.map((r) => {
    if (r.inlineImage) images.push(r.inlineImage);
    const metaLines = Object.entries(r.metadata)
      .map(([k, v]) => `  - ${k}: ${v}`)
      .join('\n');
    const warnLines = [...r.errors, ...r.warnings]
      .map((w) => `  - ALERTA: ${w}`)
      .join('\n');
    const contentChunk = r.extractedText
      ? r.extractedText.slice(0, perFileBudget) +
        (r.extractedText.length > perFileBudget
          ? '\n... [extracto limitado para contexto de IA]'
          : '')
      : '(sin texto extraíble; analizar según metadatos o imagen adjunta)';

    return [
      `=== ARCHIVO SUBIDO: ${r.filename} ===`,
      `Formato reconocido: ${r.formatName} [${r.categoryName}] (${r.mimeType})`,
      `Detección: ${r.detectionMethod} | Nivel: ${r.supportedLevel} | Estado validación: ${r.validationStatus}`,
      `Tamaño: ${r.size} bytes | SHA-256: ${r.sha256.slice(0, 16)}...`,
      metaLines ? `Metadatos:\n${metaLines}` : '',
      warnLines ? `Validación y alertas:\n${warnLines}` : '',
      `Contenido / Estructura extraída:\n${contentChunk}`,
    ]
      .filter(Boolean)
      .join('\n');
  });

  return {
    contextText: blocks.join('\n\n'),
    images,
  };
}
