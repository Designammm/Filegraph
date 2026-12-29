import {
  extractJohnnyDecimal,
  getBaseStem,
  isRtlText,
  ParsedTextMeta,
  parseOfflineTextContent,
} from './classifier';
import { transitionFileProcessingState } from './stateMachine';
import { sanitizeShortText } from './storage';
import {
  ContentRepresentation,
  ContentRepresentationKind,
  EvidenceSource,
  ExtractedFact,
  ExtractedFactKind,
  FileProcessingState,
  TEXT_EXTENSIONS,
} from '../types/graph';

// ============================================================================
// CONSTANTS & BOUNDED SLICE CAPS (OFFLINE, ZERO-DOM, LOW-MEMORY)
// ============================================================================

const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024; // Matches Stage 5 cap
const PSD_RESOURCE_SLICE_CAP = 512 * 1024; // 512KB cap for scan-time 8BIM/XMP metadata
const VECTOR_HEAD_SLICE_CAP = 256 * 1024; // 256KB head slice for PDF/AI/INDD/EPS XMP
const VECTOR_TAIL_SLICE_CAP = 64 * 1024; // 64KB tail slice for trailing XMP packets
const MAGIC_PROBE_BYTES = 64;
const MAX_FACTS_PER_FILE = 36;

const PSD_EXTS = new Set(['.psd', '.psb']);
const VECTOR_LAYOUT_EXTS = new Set(['.ai', '.indd', '.eps', '.pdf']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const FONT_EXTS = new Set(['.ttf', '.otf', '.woff', '.woff2']);
const ARCHIVE_EXTS = new Set(['.zip', '.tar', '.gz', '.7z', '.bak']);

const PSD_COLOR_MODES: Record<number, string> = {
  0: 'BITMAP',
  1: 'GRAYSCALE',
  2: 'INDEXED',
  3: 'RGB',
  4: 'CMYK',
  7: 'MULTICHANNEL',
  8: 'DUOTONE',
  9: 'LAB',
};

const DUMP_FOLDER_RX = /(^|\/)(00_?inbox|inbox|downloads|desktop|temp|tmp|scratch|misc|unsorted)$/i;
const VERSION_MARKER_RX =
  /(?:\[recovered\]|[-_\s]+(?:v\d+|versio?n\s*\d+|final|draft|wip|master|copy|bak))(?=\.[^.]+$|$)/i;

const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'have',
  'are',
  'was',
  'were',
  'will',
  'into',
  'your',
  'about',
  'notes',
  'file',
  'true',
  'false',
  'null',
  'none',
  'http',
  'https',
  'www',
  'com',
]);

// ============================================================================
// PUBLIC INTERFACES FOR STAGES 6 & 7
// ============================================================================

export interface ExtractionInputMetadata {
  relativePath: string;
  name: string;
  rootName: string;
  ext: string;
  sizeBytes: number;
  lastModified: number;
  fingerprint: string;
  assetId: string;
  file?: File;
  processingState: FileProcessingState;
}

export interface ExtractionInputContent {
  metadata: ExtractionInputMetadata;
  textContent?: string;
  contentExtracted: boolean;
  contentError?: string;
  processingState: FileProcessingState;
}

export interface BinaryHeaderSummary {
  format: string;
  specs: string;
  width?: number;
  height?: number;
  pageCount?: number;
  xmpTags: string[];
  xmpTitle?: string;
  xmpCreatorTool?: string;
  hasXmpPacket: boolean;
  isPdfCompatible?: boolean;
}

export interface Stage6RepresentationResult {
  representations: ContentRepresentation[];
  parsedText: ParsedTextMeta | null;
  headings: string[];
  topTokens: string[];
  jsonKeys: string[];
  binaryInfo: BinaryHeaderSummary | null;
  warnings: string[];
}

export interface AnalyzedFileEvidence {
  fileId: string;
  representations: ContentRepresentation[];
  facts: ExtractedFact[];
  xmpTags: string[];
  binarySpecs?: string;
  warnings: string[];
  processingState: FileProcessingState;
}

// ============================================================================
// DETERMINISTIC HASH & XML/TEXT HELPERS
// ============================================================================

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function makeRepId(fileId: string, kind: ContentRepresentationKind): string {
  return `rep:${kind}:${fnv1a32Hex(`${fileId}|${kind}`)}`;
}

function makeFactId(fileId: string, kind: ExtractedFactKind, key: string, value: string): string {
  return `fact:${kind}:${fnv1a32Hex(`${fileId}|${kind}|${key}|${value}`)}`;
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#xA;/gi, ' ')
    .replace(/&#xD;/gi, ' ');
}

function extractXmpFields(xmlText: string): {
  hasXmpPacket: boolean;
  xmpTags: string[];
  pageCount?: number;
  title?: string;
  creatorTool?: string;
} {
  const hasXmpPacket = /<x:xmpmeta|<rdf:RDF|<dc:subject|<xmpTPg:NPages/i.test(xmlText);
  if (!hasXmpPacket) {
    return { hasXmpPacket: false, xmpTags: [] };
  }

  // <dc:subject> tags
  const xmpTags: string[] = [];
  const seen = new Set<string>();
  const subjectMatch = xmlText.match(/<dc:subject[^>]*>([\s\S]*?)<\/dc:subject>/i);
  if (subjectMatch) {
    const liRegex = /<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/gi;
    let m: RegExpExecArray | null;
    while ((m = liRegex.exec(subjectMatch[1])) !== null) {
      const clean = sanitizeShortText(
        decodeXmlEntities(m[1]).trim().replace(/^#/, '').replace(/\s+/g, '-').toLowerCase(),
        42
      );
      if (clean.length >= 2 && !seen.has(clean)) {
        seen.add(clean);
        xmpTags.push(clean);
      }
    }
  }

  // <xmpTPg:NPages>
  const pagesMatch = xmlText.match(
    /<xmpTPg:NPages[^>]*>\s*(\d+)\s*<\/xmpTPg:NPages>|xmpTPg:NPages="(\d+)"/i
  );
  const pageCount = pagesMatch ? parseInt(pagesMatch[1] || pagesMatch[2], 10) : undefined;

  // <dc:title>
  const titleMatch = xmlText.match(
    /<dc:title[^>]*>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>[\s\S]*?<\/dc:title>/i
  );
  const title = titleMatch ? sanitizeShortText(decodeXmlEntities(titleMatch[1]), 96) || undefined : undefined;

  // <xmp:CreatorTool>
  const creatorMatch = xmlText.match(
    /<xmp:CreatorTool[^>]*>([\s\S]*?)<\/xmp:CreatorTool>|xmp:CreatorTool="([^"]+)"/i
  );
  const creatorTool = creatorMatch
    ? sanitizeShortText(decodeXmlEntities(creatorMatch[1] || creatorMatch[2]), 64) || undefined
    : undefined;

  return {
    hasXmpPacket: true,
    xmpTags,
    pageCount: typeof pageCount === 'number' && Number.isFinite(pageCount) ? pageCount : undefined,
    title,
    creatorTool,
  };
}

function extractMarkdownHeadings(textContent: string): string[] {
  const withoutFm = textContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const headings: string[] = [];
  const rx = /^#{1,3}\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(withoutFm)) !== null && headings.length < 4) {
    const clean = sanitizeShortText(m[1].replace(/[#*_`[\]]/g, '').trim(), 80);
    if (clean.length >= 2) headings.push(clean);
  }
  return headings;
}

function extractTopTokens(textContent: string, limit = 6): string[] {
  const withoutFm = textContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const matches = withoutFm.toLowerCase().match(/[a-z\u0600-\u06FF][a-z0-9_\-\u0600-\u06FF\u200C]{2,28}/g);
  if (!matches) return [];

  const freq = new Map<string, number>();
  for (const rawTok of matches) {
    const tok = rawTok.replace(/^[-_]+|[-_]+$/g, '');
    if (tok.length < 3 || STOPWORDS.has(tok) || /^\d+$/.test(tok)) continue;
    freq.set(tok, (freq.get(tok) || 0) + 1);
  }

  return Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([tok]) => tok);
}

function extractJsonTopLevelKeys(textContent: string): string[] {
  try {
    const parsed = JSON.parse(textContent) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.keys(parsed as Record<string, unknown>)
        .map((k) => sanitizeShortText(k, 40))
        .filter(Boolean)
        .slice(0, 12);
    }
  } catch {
    // Partial slice (e.g. >8KB JSON) — fallback to lightweight regex key scan
    const keys = new Set<string>();
    const rx = /"([a-zA-Z0-9_$-]{2,36})"\s*:/g;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(textContent)) !== null && keys.size < 10) {
      keys.add(m[1]);
    }
    return Array.from(keys);
  }
  return [];
}

// ============================================================================
// ZERO-DOM BOUNDED BINARY HEADER & XMP METADATA PARSERS
// ============================================================================

async function inspectPsdBinaryHeader(file: File): Promise<BinaryHeaderSummary> {
  if (file.size < 34) {
    return {
      format: 'PSD',
      specs: 'INVALID PSD HEADER',
      xmpTags: [],
      hasXmpPacket: false,
    };
  }

  const headerBuf = await file.slice(0, 64).arrayBuffer();
  const headerView = new DataView(headerBuf);
  const magic = headerView.getUint32(0, false);
  const version = headerView.getUint16(4, false);

  if (magic !== 0x38425053 || (version !== 1 && version !== 2)) {
    return {
      format: 'PSD',
      specs: 'UNRECOGNIZED PSD/PSB SIGNATURE',
      xmpTags: [],
      hasXmpPacket: false,
    };
  }

  const channels = headerView.getUint16(12, false);
  const height = headerView.getUint32(14, false);
  const width = headerView.getUint32(18, false);
  const bitDepth = headerView.getUint16(22, false);
  const colorModeCode = headerView.getUint16(24, false);
  const colorMode = PSD_COLOR_MODES[colorModeCode] ?? `MODE ${colorModeCode}`;
  const colorModeLen = headerView.getUint32(26, false);

  const format = version === 2 ? 'PSB' : 'PSD';
  const specs = `${format} · ${colorMode} · ${bitDepth}-BIT · ${channels}CH · ${width}×${height}`;

  const imgResLenOffset = 30 + colorModeLen;
  if (imgResLenOffset + 4 > file.size) {
    return { format, specs, width, height, xmpTags: [], hasXmpPacket: false };
  }

  const lenBuf = await file.slice(imgResLenOffset, imgResLenOffset + 4).arrayBuffer();
  const imgResLen = new DataView(lenBuf).getUint32(0, false);
  const resStart = 34 + colorModeLen;
  const resEnd = Math.min(file.size, resStart + Math.min(imgResLen, PSD_RESOURCE_SLICE_CAP));

  if (resEnd <= resStart) {
    return { format, specs, width, height, xmpTags: [], hasXmpPacket: false };
  }

  const resBuf = await file.slice(resStart, resEnd).arrayBuffer();
  const resBytes = new Uint8Array(resBuf);
  const resView = new DataView(resBuf);
  let pos = 0;

  while (pos + 12 <= resBytes.length) {
    const sig = resView.getUint32(pos, false);
    if (sig !== 0x3842494d) break; // "8BIM"
    pos += 4;

    const id = resView.getUint16(pos, false);
    pos += 2;

    const nameLen = resBytes[pos];
    const paddedNameLen = (1 + nameLen) % 2 === 0 ? 1 + nameLen : 2 + nameLen;
    pos += paddedNameLen;

    if (pos + 4 > resBytes.length) break;
    const dataSize = resView.getUint32(pos, false);
    pos += 4;

    const dataOffset = pos;
    const dataEnd = Math.min(resBytes.length, dataOffset + dataSize);

    if (id === 0x0424 && dataEnd > dataOffset) {
      const xmlText = new TextDecoder('utf-8', { fatal: false }).decode(
        resBytes.subarray(dataOffset, dataEnd)
      );
      const xmp = extractXmpFields(xmlText);
      return {
        format,
        specs,
        width,
        height,
        pageCount: xmp.pageCount,
        xmpTags: xmp.xmpTags,
        xmpTitle: xmp.title,
        xmpCreatorTool: xmp.creatorTool,
        hasXmpPacket: xmp.hasXmpPacket,
      };
    }

    pos = dataOffset + dataSize + (dataSize % 2);
  }

  return { format, specs, width, height, xmpTags: [], hasXmpPacket: false };
}

async function inspectVectorLayoutHeader(file: File, ext: string): Promise<BinaryHeaderSummary> {
  const lowerExt = ext.toLowerCase();
  const headBuf = await file.slice(0, Math.min(file.size, VECTOR_HEAD_SLICE_CAP)).arrayBuffer();
  const headBytes = new Uint8Array(headBuf);
  const headView = new DataView(headBuf);

  const probeLen = Math.min(1024, headBytes.length);
  const probeAscii = new TextDecoder('iso-8859-1').decode(headBytes.subarray(0, probeLen));
  const pdfVersionMatch = probeAscii.match(/%PDF-(\d+\.\d+)/);
  const isPdfCompatible = Boolean(pdfVersionMatch || probeAscii.includes('%PDF-'));

  let isDosEps = false;
  if (lowerExt === '.eps' && headBytes.length >= 28) {
    const magicLE = headView.getUint32(0, true);
    const magicBE = headView.getUint32(0, false);
    isDosEps = magicLE === 0xc5d0d3c6 || magicBE === 0xc5d0d3c6;
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  const headText = decoder.decode(headBytes);
  let tailText = '';
  if (file.size > VECTOR_HEAD_SLICE_CAP) {
    const tailStart = Math.max(VECTOR_HEAD_SLICE_CAP, file.size - VECTOR_TAIL_SLICE_CAP);
    const tailBuf = await file.slice(tailStart, file.size).arrayBuffer();
    tailText = decoder.decode(new Uint8Array(tailBuf));
  }

  const headXmp = extractXmpFields(headText);
  const tailXmp = tailText ? extractXmpFields(tailText) : { hasXmpPacket: false, xmpTags: [] };
  const xmpTags = Array.from(new Set([...headXmp.xmpTags, ...tailXmp.xmpTags]));
  const pageCount = headXmp.pageCount ?? tailXmp.pageCount;
  const xmpTitle = headXmp.title ?? tailXmp.title;
  const xmpCreatorTool = headXmp.creatorTool ?? tailXmp.creatorTool;
  const hasXmpPacket = headXmp.hasXmpPacket || tailXmp.hasXmpPacket;

  const specParts: string[] = [];
  if (lowerExt === '.ai') {
    specParts.push(isPdfCompatible ? 'PDF-COMPATIBLE AI' : 'ILLUSTRATOR VECTOR');
    if (pageCount) specParts.push(`${pageCount} ${pageCount === 1 ? 'ARTBOARD' : 'ARTBOARDS'}`);
  } else if (lowerExt === '.indd') {
    specParts.push('INDESIGN LAYOUT');
    if (pageCount) specParts.push(`${pageCount} ${pageCount === 1 ? 'PAGE' : 'PAGES'}`);
  } else if (lowerExt === '.eps') {
    specParts.push(isDosEps ? 'DOS EPS BINARY' : 'POSTSCRIPT EPS');
  } else {
    specParts.push(pdfVersionMatch ? `PDF ${pdfVersionMatch[1]}` : 'PDF DOCUMENT');
    if (pageCount) specParts.push(`${pageCount} ${pageCount === 1 ? 'PAGE' : 'PAGES'}`);
  }

  return {
    format: lowerExt.replace('.', '').toUpperCase(),
    specs: specParts.join(' · '),
    pageCount,
    xmpTags,
    xmpTitle,
    xmpCreatorTool,
    hasXmpPacket,
    isPdfCompatible,
  };
}

async function inspectGenericBinaryHeader(file: File, ext: string): Promise<BinaryHeaderSummary> {
  const lowerExt = ext.toLowerCase();
  const probeSize = Math.min(file.size, MAGIC_PROBE_BYTES);
  const buf = await file.slice(0, probeSize).arrayBuffer();
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR width/height at offsets 16 and 20
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return {
      format: 'PNG',
      specs: `PNG · ${width}×${height}`,
      width,
      height,
      xmpTags: [],
      hasXmpPacket: false,
    };
  }

  // JPEG SOI: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return {
      format: 'JPEG',
      specs: 'JPEG RASTER IMAGE',
      xmpTags: [],
      hasXmpPacket: false,
    };
  }

  // GIF87a / GIF89a
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    return {
      format: 'GIF',
      specs: `GIF · ${width}×${height}`,
      width,
      height,
      xmpTags: [],
      hasXmpPacket: false,
    };
  }

  // WEBP (RIFF....WEBP)
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return {
      format: 'WEBP',
      specs: 'WEBP IMAGE',
      xmpTags: [],
      hasXmpPacket: false,
    };
  }

  // SVG text probe
  if (lowerExt === '.svg') {
    const textProbe = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    return {
      format: 'SVG',
      specs: /<svg|<\?xml/i.test(textProbe) ? 'SVG VECTOR XML' : 'SVG FILE',
      xmpTags: [],
      hasXmpPacket: false,
    };
  }

  // Fonts
  if (FONT_EXTS.has(lowerExt)) {
    const sig = bytes.length >= 4 ? view.getUint32(0, false) : 0;
    const format =
      sig === 0x4f54544f
        ? 'OPENTYPE'
        : sig === 0x00010000
          ? 'TRUETYPE'
          : sig === 0x774f4632
            ? 'WOFF2'
            : sig === 0x774f4646
              ? 'WOFF'
              : lowerExt.replace('.', '').toUpperCase();
    return {
      format,
      specs: `${format} FONT`,
      xmpTags: [],
      hasXmpPacket: false,
    };
  }

  // ZIP / PK archive
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return {
      format: 'ZIP',
      specs: `${lowerExt.replace('.', '').toUpperCase() || 'ZIP'} ARCHIVE`,
      xmpTags: [],
      hasXmpPacket: false,
    };
  }

  if (IMAGE_EXTS.has(lowerExt)) {
    const fmt = lowerExt.replace('.', '').toUpperCase();
    return { format: fmt, specs: `${fmt} IMAGE`, xmpTags: [], hasXmpPacket: false };
  }

  if (ARCHIVE_EXTS.has(lowerExt)) {
    const fmt = lowerExt.replace('.', '').toUpperCase();
    return { format: fmt, specs: `${fmt} ARCHIVE`, xmpTags: [], hasXmpPacket: false };
  }

  const fallbackFmt = lowerExt.replace('.', '').toUpperCase() || 'BINARY';
  return {
    format: fallbackFmt,
    specs: `${fallbackFmt} BINARY (${file.size} B)`,
    xmpTags: [],
    hasXmpPacket: false,
  };
}

// ============================================================================
// STAGE 6: CONTENT REPRESENTATION BUILDER
// ============================================================================

export async function buildContentRepresentations(
  extracted: ExtractionInputContent,
  now = Date.now()
): Promise<Stage6RepresentationResult> {
  const { metadata, textContent, contentError } = extracted;
  const fileId = metadata.relativePath;
  const ext = metadata.ext.toLowerCase();
  const representations: ContentRepresentation[] = [];
  const warnings: string[] = [];

  let parsedText: ParsedTextMeta | null = null;
  let headings: string[] = [];
  let topTokens: string[] = [];
  let jsonKeys: string[] = [];
  let binaryInfo: BinaryHeaderSummary | null = null;

  // Branch A: Text / Structured Document Formats
  if (TEXT_EXTENSIONS.has(ext)) {
    if (contentError) {
      warnings.push(contentError);
      representations.push({
        id: makeRepId(fileId, 'text_excerpt'),
        fileId,
        kind: 'text_excerpt',
        status: 'FAILED',
        mimeOrExt: ext,
        byteLength: metadata.sizeBytes,
        extractedAt: now,
        errorMessage: sanitizeShortText(contentError, 160),
      });
      return { representations, parsedText, headings, topTokens, jsonKeys, binaryInfo, warnings };
    }

    if (metadata.sizeBytes > MAX_TEXT_READ_BYTES && textContent === undefined) {
      representations.push({
        id: makeRepId(fileId, 'text_excerpt'),
        fileId,
        kind: 'text_excerpt',
        status: 'SKIPPED',
        mimeOrExt: ext,
        byteLength: metadata.sizeBytes,
        summary: 'Skipped: file exceeds 2MB offline text extraction cap',
        extractedAt: now,
      });
      return { representations, parsedText, headings, topTokens, jsonKeys, binaryInfo, warnings };
    }

    const content = textContent ?? '';
    parsedText = parseOfflineTextContent(content);
    headings = extractMarkdownHeadings(content);
    topTokens = extractTopTokens(content, 6);
    if (ext === '.json') {
      jsonKeys = extractJsonTopLevelKeys(content);
    }

    representations.push({
      id: makeRepId(fileId, 'text_excerpt'),
      fileId,
      kind: 'text_excerpt',
      status: content.trim().length > 0 ? 'READY' : 'SKIPPED',
      mimeOrExt: ext,
      byteLength: content.length,
      contentHash: fnv1a32Hex(content),
      summary: parsedText.excerpt || (content.trim().length === 0 ? 'Empty text file' : undefined),
      extractedAt: now,
    });

    const fmKeys = Object.keys(parsedText.frontmatter);
    if (fmKeys.length > 0) {
      representations.push({
        id: makeRepId(fileId, 'frontmatter'),
        fileId,
        kind: 'frontmatter',
        status: 'READY',
        mimeOrExt: ext,
        summary: `YAML keys: ${fmKeys.slice(0, 8).join(', ')}`,
        extractedAt: now,
      });
    } else if (jsonKeys.length > 0) {
      representations.push({
        id: makeRepId(fileId, 'frontmatter'),
        fileId,
        kind: 'frontmatter',
        status: 'READY',
        mimeOrExt: ext,
        summary: `JSON keys: ${jsonKeys.slice(0, 8).join(', ')}`,
        extractedAt: now,
      });
    }

    const summaryTokens = Array.from(
      new Set([...parsedText.keywords, ...parsedText.hashtags, ...topTokens])
    ).slice(0, 10);

    representations.push({
      id: makeRepId(fileId, 'token_summary'),
      fileId,
      kind: 'token_summary',
      status: summaryTokens.length > 0 || headings.length > 0 ? 'READY' : 'SKIPPED',
      mimeOrExt: ext,
      summary:
        summaryTokens.length > 0
          ? summaryTokens.join(', ')
          : headings[0] || 'No salient tokens extracted',
      extractedAt: now,
    });

    return { representations, parsedText, headings, topTokens, jsonKeys, binaryInfo, warnings };
  }

  // Branch B: Binary / Studio Media Formats (strictly slice-bounded)
  const file = metadata.file;
  if (!file || metadata.sizeBytes === 0) {
    representations.push({
      id: makeRepId(fileId, 'binary_header'),
      fileId,
      kind: 'binary_header',
      status: 'SKIPPED',
      mimeOrExt: ext || 'binary',
      byteLength: metadata.sizeBytes,
      summary: metadata.sizeBytes === 0 ? 'Empty binary file (0 bytes)' : 'File handle unavailable',
      extractedAt: now,
    });
    return { representations, parsedText, headings, topTokens, jsonKeys, binaryInfo, warnings };
  }

  try {
    if (PSD_EXTS.has(ext)) {
      binaryInfo = await inspectPsdBinaryHeader(file);
    } else if (VECTOR_LAYOUT_EXTS.has(ext)) {
      binaryInfo = await inspectVectorLayoutHeader(file, ext);
    } else {
      binaryInfo = await inspectGenericBinaryHeader(file, ext);
    }

    representations.push({
      id: makeRepId(fileId, 'binary_header'),
      fileId,
      kind: 'binary_header',
      status: 'READY',
      mimeOrExt: ext || 'binary',
      byteLength: metadata.sizeBytes,
      contentHash: metadata.fingerprint,
      summary: binaryInfo.specs,
      extractedAt: now,
    });

    if (PSD_EXTS.has(ext) || VECTOR_LAYOUT_EXTS.has(ext)) {
      representations.push({
        id: makeRepId(fileId, 'xmp_metadata'),
        fileId,
        kind: 'xmp_metadata',
        status: binaryInfo.hasXmpPacket ? 'READY' : 'SKIPPED',
        mimeOrExt: ext,
        summary: binaryInfo.hasXmpPacket
          ? [
              binaryInfo.xmpTags.length > 0 ? `tags: ${binaryInfo.xmpTags.slice(0, 8).join(', ')}` : null,
              binaryInfo.pageCount ? `pages: ${binaryInfo.pageCount}` : null,
              binaryInfo.xmpCreatorTool ? `tool: ${binaryInfo.xmpCreatorTool}` : null,
            ]
              .filter(Boolean)
              .join(' · ') || 'Embedded XMP packet detected'
          : 'No embedded XMP packet found in bounded header/tail slice',
        extractedAt: now,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Binary header extraction failed';
    warnings.push(msg);
    representations.push({
      id: makeRepId(fileId, 'binary_header'),
      fileId,
      kind: 'binary_header',
      status: 'FAILED',
      mimeOrExt: ext || 'binary',
      byteLength: metadata.sizeBytes,
      extractedAt: now,
      errorMessage: sanitizeShortText(msg, 160),
    });
  }

  return { representations, parsedText, headings, topTokens, jsonKeys, binaryInfo, warnings };
}

// ============================================================================
// STAGE 7: EVIDENCE FACT EXTRACTION (PROVENANCE-TAGGED & BOUNDED)
// ============================================================================

export function extractEvidenceFacts(
  metadata: ExtractionInputMetadata,
  stage6: Stage6RepresentationResult,
  now = Date.now()
): ExtractedFact[] {
  const fileId = metadata.relativePath;
  const facts: ExtractedFact[] = [];
  const seen = new Set<string>();

  const pushFact = (
    kind: ExtractedFactKind,
    key: string,
    value: string,
    source: EvidenceSource,
    confidence?: number
  ) => {
    if (facts.length >= MAX_FACTS_PER_FILE) return;
    const cleanVal = sanitizeShortText(value, 140);
    if (!cleanVal) return;
    const dedupKey = `${kind}|${key}|${cleanVal.toLowerCase()}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    facts.push({
      id: makeFactId(fileId, kind, key, cleanVal),
      fileId,
      kind,
      key,
      value: cleanVal,
      source,
      extractedAt: now,
      confidence,
    });
  };

  // 1. Fingerprint & Core File Metadata Facts
  if (metadata.fingerprint) {
    pushFact('fingerprint', 'content_fingerprint', metadata.fingerprint, 'FILE_METADATA', 1.0);
  }
  if (metadata.ext) {
    pushFact('metadata', 'extension', metadata.ext.toLowerCase(), 'FILE_METADATA', 1.0);
  }
  pushFact('metadata', 'size_bytes', String(metadata.sizeBytes), 'FILE_METADATA', 1.0);

  const normalizedPath = metadata.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalizedPath.split('/').filter(Boolean);
  const folderPath = segments.length > 1 ? segments.slice(0, -1).join('/') : '';

  if (folderPath) {
    pushFact('structure', 'folder_path', folderPath, 'PATH_HEURISTIC', 0.95);
    pushFact('structure', 'parent_folder', segments[segments.length - 2], 'PATH_HEURISTIC', 0.9);
    if (DUMP_FOLDER_RX.test(folderPath)) {
      pushFact('structure', 'inbox_or_dump_folder', 'true', 'PATH_HEURISTIC', 0.85);
    }
    const numberedFolder = segments
      .slice(0, -1)
      .find((seg) => /^\d{3}\s*[-_]/.test(seg));
    if (numberedFolder) {
      pushFact('structure', 'numbered_project_folder', numberedFolder, 'PATH_HEURISTIC', 0.86);
    }
  } else {
    pushFact('structure', 'root_level_file', 'true', 'PATH_HEURISTIC', 0.8);
  }

  const stem = getBaseStem(metadata.name);
  if (stem.length >= 2) {
    pushFact('metadata', 'base_stem', stem, 'FILE_METADATA', 0.9);
  }

  const versionMatch = metadata.name.match(VERSION_MARKER_RX);
  if (versionMatch) {
    pushFact('metadata', 'version_marker', versionMatch[0].trim(), 'PATH_HEURISTIC', 0.88);
  }

  if (isRtlText(normalizedPath)) {
    pushFact('metadata', 'script', 'rtl', 'FILE_METADATA', 0.95);
  }

  const jdFromPath = extractJohnnyDecimal(normalizedPath);
  if (jdFromPath) {
    pushFact('structure', 'johnny_decimal', jdFromPath, 'PATH_HEURISTIC', 0.95);
  }

  // 2. Explicit Content & Frontmatter Facts
  if (stage6.parsedText) {
    const fm = stage6.parsedText.frontmatter;
    if (typeof fm.para === 'string' && fm.para.trim()) {
      pushFact('frontmatter', 'para', fm.para.trim(), 'EXPLICIT_CONTENT', 0.95);
    }
    if (typeof fm.type === 'string' && fm.type.trim()) {
      pushFact('frontmatter', 'type', fm.type.trim(), 'EXPLICIT_CONTENT', 0.94);
    }
    if (typeof fm.project === 'string' && fm.project.trim()) {
      pushFact('frontmatter', 'project', fm.project.trim(), 'EXPLICIT_CONTENT', 0.95);
    }
    if (typeof fm.jd === 'string') {
      const fmJd = extractJohnnyDecimal(fm.jd);
      if (fmJd) pushFact('frontmatter', 'johnny_decimal', fmJd, 'EXPLICIT_CONTENT', 0.96);
    }
    if (typeof fm.title === 'string' && fm.title.trim()) {
      pushFact('frontmatter', 'title', fm.title.trim(), 'EXPLICIT_CONTENT', 0.92);
    }
    if (typeof fm.status === 'string' && fm.status.trim()) {
      pushFact('frontmatter', 'status', fm.status.trim(), 'EXPLICIT_CONTENT', 0.9);
    }
    const fmTags = Array.isArray(fm.tags)
      ? fm.tags
      : typeof fm.tags === 'string'
        ? fm.tags.split(',')
        : [];
    for (const t of fmTags.slice(0, 6)) {
      const cleanTag = t.trim().toLowerCase();
      if (cleanTag) pushFact('frontmatter', 'tag', cleanTag, 'EXPLICIT_CONTENT', 0.94);
    }

    for (const wl of stage6.parsedText.wikilinks.slice(0, 8)) {
      pushFact('wikilink', 'target', wl, 'EXPLICIT_CONTENT', 0.96);
    }

    for (const h of stage6.headings.slice(0, 2)) {
      pushFact('content', 'heading', h, 'EXPLICIT_CONTENT', 0.85);
    }

    for (const tag of stage6.parsedText.hashtags.slice(0, 6)) {
      pushFact('content', 'hashtag', tag, 'EXPLICIT_CONTENT', 0.88);
    }

    for (const kw of stage6.parsedText.keywords.slice(0, 4)) {
      pushFact('content', 'keyword_signal', kw, 'EXPLICIT_CONTENT', 0.78);
    }

    for (const tok of stage6.topTokens.slice(0, 4)) {
      pushFact('content', 'salient_token', tok, 'EXPLICIT_CONTENT', 0.65);
    }
  }

  if (stage6.jsonKeys.length > 0) {
    pushFact('structure', 'json_keys', stage6.jsonKeys.slice(0, 8).join(','), 'EXPLICIT_CONTENT', 0.85);
  }

  // 3. Binary Header & XMP Facts
  if (stage6.binaryInfo) {
    pushFact('structure', 'binary_format', stage6.binaryInfo.format, 'FILE_METADATA', 0.95);
    pushFact('structure', 'binary_specs', stage6.binaryInfo.specs, 'FILE_METADATA', 0.92);
    if (stage6.binaryInfo.width && stage6.binaryInfo.height) {
      pushFact(
        'metadata',
        'dimensions',
        `${stage6.binaryInfo.width}x${stage6.binaryInfo.height}`,
        'FILE_METADATA',
        0.96
      );
    }
    if (stage6.binaryInfo.pageCount) {
      pushFact('xmp', 'page_count', String(stage6.binaryInfo.pageCount), 'FILE_METADATA', 0.92);
    }
    if (stage6.binaryInfo.xmpTitle) {
      pushFact('xmp', 'title', stage6.binaryInfo.xmpTitle, 'FILE_METADATA', 0.9);
    }
    if (stage6.binaryInfo.xmpCreatorTool) {
      pushFact('xmp', 'creator_tool', stage6.binaryInfo.xmpCreatorTool, 'FILE_METADATA', 0.9);
    }
    for (const xTag of stage6.binaryInfo.xmpTags.slice(0, 8)) {
      pushFact('xmp', 'subject', xTag, 'FILE_METADATA', 0.9);
    }
  }

  return facts;
}

// ============================================================================
// COMBINED STAGES 6 + 7 COORDINATOR (TRANSITIONS -> ANALYZED)
// ============================================================================

export async function analyzeExtractedFile(
  extracted: ExtractionInputContent,
  options?: { now?: number }
): Promise<AnalyzedFileEvidence> {
  const now = options?.now ?? Date.now();
  const stage6 = await buildContentRepresentations(extracted, now);
  const facts = extractEvidenceFacts(extracted.metadata, stage6, now);

  const transitioned = transitionFileProcessingState(extracted.processingState, 'ANALYZED', {
    targetId: extracted.metadata.relativePath,
    now,
  });

  return {
    fileId: extracted.metadata.relativePath,
    representations: stage6.representations,
    facts,
    xmpTags: stage6.binaryInfo?.xmpTags ?? [],
    binarySpecs: stage6.binaryInfo?.specs,
    warnings: stage6.warnings,
    processingState: transitioned.state,
  };
}
