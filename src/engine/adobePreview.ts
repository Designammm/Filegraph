// Pure TypeScript, zero-dependency offline binary preview & metadata parser
// Uses File.slice() + DataView so 300MB+ Adobe studio files never load fully into RAM.

export type PreviewKind =
  | 'image'
  | 'vector_layout'
  | 'audio'
  | 'video'
  | 'font'
  | 'unsupported';

export interface AssetPreviewResult {
  kind: PreviewKind;
  /** Preview image blob URL (direct image, PSD/PSB 8BIM thumbnail, or XMP thumbnail) */
  imageUrl?: string;
  /** Audio or video blob URL */
  mediaUrl?: string;
  /** Zero-copy application/pdf blob URL for PDF-compatible .ai and .pdf files */
  pdfUrl?: string;
  /** Loaded FontFace family name for .ttf/.otf/.woff/.woff2 live specimen */
  fontFamily?: string;
  /** Tabular monospace technical specification readout */
  specs: string;
  /** Embedded XMP <dc:subject> tags extracted from Adobe binary headers */
  xmpTags: string[];
  /** Optional status hint when a studio file has no embedded thumbnail */
  notice?: string;
  /** Deterministically revokes all generated blob: URLs and unloads FontFace */
  dispose: () => void;
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg']);
const AUDIO_EXTS = new Set(['.mp3', '.wav']);
const VIDEO_EXTS = new Set(['.mp4', '.mov']);
const FONT_EXTS = new Set(['.ttf', '.otf', '.woff', '.woff2']);
const PSD_EXTS = new Set(['.psd', '.psb']);
const VECTOR_LAYOUT_EXTS = new Set(['.ai', '.indd', '.eps', '.pdf']);

export function isPreviewableExtension(ext: string): boolean {
  const lower = ext.toLowerCase();
  return (
    IMAGE_EXTS.has(lower) ||
    AUDIO_EXTS.has(lower) ||
    VIDEO_EXTS.has(lower) ||
    FONT_EXTS.has(lower) ||
    PSD_EXTS.has(lower) ||
    VECTOR_LAYOUT_EXTS.has(lower)
  );
}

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

function parseXmpSubjectTags(xmlText: string): string[] {
  const subjectMatch = xmlText.match(/<dc:subject[^>]*>([\s\S]*?)<\/dc:subject>/i);
  if (!subjectMatch) return [];
  const inner = subjectMatch[1];
  const tags: string[] = [];
  const seen = new Set<string>();
  const liRegex = /<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/gi;
  let m: RegExpExecArray | null;
  while ((m = liRegex.exec(inner)) !== null) {
    const clean = decodeXmlEntities(m[1])
      .trim()
      .replace(/^#/, '')
      .replace(/\s+/g, '-')
      .toLowerCase();
    if (clean.length >= 2 && clean.length <= 42 && !seen.has(clean)) {
      seen.add(clean);
      tags.push(clean);
    }
  }
  return tags;
}

function decodeBase64ToJpegBlob(rawBase64: string): Blob | null {
  try {
    const cleaned = rawBase64
      .replace(/&#xA;|&#xD;|&#10;|&#13;/gi, '')
      .replace(/\s+/g, '');
    if (cleaned.length < 32) return null;
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: 'image/jpeg' });
  } catch {
    return null;
  }
}

async function swapRedBlueJpegToBlob(bgrJpegBytes: Uint8Array): Promise<Blob | null> {
  const srcBlob = new Blob([bgrJpegBytes.buffer as ArrayBuffer], { type: 'image/jpeg' });
  const srcUrl = URL.createObjectURL(srcBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode legacy 0x0409 thumbnail'));
      el.src = srcUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    if (canvas.width === 0 || canvas.height === 0) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const px = imgData.data;
    for (let i = 0; i < px.length; i += 4) {
      const r = px[i];
      px[i] = px[i + 2];
      px[i + 2] = r;
    }
    ctx.putImageData(imgData, 0, 0);
    return await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.92)
    );
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(srcUrl);
  }
}

/**
 * 1. PSD & PSB Binary Resource Extractor
 * Parses only the 64B header + Image Resources section (capped at 12MB).
 */
export async function extractPsdPreview(file: File): Promise<AssetPreviewResult> {
  const createdUrls: string[] = [];
  const dispose = () => {
    for (const url of createdUrls) {
      URL.revokeObjectURL(url);
    }
    createdUrls.length = 0;
  };

  try {
    if (file.size < 34) {
      return {
        kind: 'image',
        specs: 'INVALID PSD HEADER',
        xmpTags: [],
        notice: 'File is smaller than a valid Photoshop header.',
        dispose,
      };
    }

    const headerBuf = await file.slice(0, 64).arrayBuffer();
    const headerView = new DataView(headerBuf);

    // Verify "8BPS" (0x38425053)
    const magic = headerView.getUint32(0, false);
    const version = headerView.getUint16(4, false);
    if (magic !== 0x38425053 || (version !== 1 && version !== 2)) {
      return {
        kind: 'image',
        specs: 'UNRECOGNIZED PSD/PSB SIGNATURE',
        xmpTags: [],
        notice: 'Header magic did not match 8BPS v1/v2.',
        dispose,
      };
    }

    const channels = headerView.getUint16(12, false);
    const height = headerView.getUint32(14, false);
    const width = headerView.getUint32(18, false);
    const bitDepth = headerView.getUint16(22, false);
    const colorModeCode = headerView.getUint16(24, false);
    const colorMode = PSD_COLOR_MODES[colorModeCode] ?? `MODE ${colorModeCode}`;
    const colorModeLen = headerView.getUint32(26, false);

    const formatTag = version === 2 ? 'PSB · ' : '';
    const specs = `${formatTag}${colorMode} · ${bitDepth}-BIT · ${channels}CH · ${width}×${height}`;

    const imgResLenOffset = 30 + colorModeLen;
    if (imgResLenOffset + 4 > file.size) {
      return {
        kind: 'image',
        specs,
        xmpTags: [],
        notice: 'No Image Resources section found.',
        dispose,
      };
    }

    const lenBuf = await file.slice(imgResLenOffset, imgResLenOffset + 4).arrayBuffer();
    const imgResLen = new DataView(lenBuf).getUint32(0, false);

    const resStart = 34 + colorModeLen;
    const maxSliceLen = Math.min(imgResLen, 12 * 1024 * 1024);
    const resEnd = Math.min(file.size, resStart + maxSliceLen);

    let primaryThumbBlob: Blob | null = null;
    let legacyBgrBytes: Uint8Array | null = null;
    let xmpTags: string[] = [];

    if (resEnd > resStart) {
      const resBuf = await file.slice(resStart, resEnd).arrayBuffer();
      const resBytes = new Uint8Array(resBuf);
      const resView = new DataView(resBuf);
      let pos = 0;

      while (pos + 12 <= resBytes.length) {
        const sig = resView.getUint32(pos, false);
        // "8BIM" = 0x3842494D
        if (sig !== 0x3842494d) break;
        pos += 4;

        const id = resView.getUint16(pos, false);
        pos += 2;

        // Even-padded Pascal string name
        const nameLen = resBytes[pos];
        const paddedNameLen = (1 + nameLen) % 2 === 0 ? 1 + nameLen : 2 + nameLen;
        pos += paddedNameLen;

        if (pos + 4 > resBytes.length) break;
        const dataSize = resView.getUint32(pos, false);
        pos += 4;

        const dataOffset = pos;
        const dataEnd = Math.min(resBytes.length, dataOffset + dataSize);

        if (id === 0x040c && dataSize > 28 && dataOffset + 30 <= resBytes.length) {
          // 1036: Standard RGB JPEG thumbnail starts at +28 (verify 0xFFD8 SOI)
          const jpegStart = dataOffset + 28;
          if (resBytes[jpegStart] === 0xff && resBytes[jpegStart + 1] === 0xd8) {
            primaryThumbBlob = new Blob([resBytes.slice(jpegStart, dataEnd)], {
              type: 'image/jpeg',
            });
          }
        } else if (
          id === 0x0409 &&
          !primaryThumbBlob &&
          dataSize > 28 &&
          dataOffset + 30 <= resBytes.length
        ) {
          // 1033: Legacy BGR JPEG thumbnail fallback
          const jpegStart = dataOffset + 28;
          if (resBytes[jpegStart] === 0xff && resBytes[jpegStart + 1] === 0xd8) {
            legacyBgrBytes = resBytes.slice(jpegStart, dataEnd);
          }
        } else if (id === 0x0424 && dataEnd > dataOffset) {
          // 1060: Embedded XMP packet
          const xmlText = new TextDecoder('utf-8', { fatal: false }).decode(
            resBytes.subarray(dataOffset, dataEnd)
          );
          xmpTags = parseXmpSubjectTags(xmlText);
        }

        // Advance past data + even padding byte
        pos = dataOffset + dataSize + (dataSize % 2);
      }
    }

    let finalBlob = primaryThumbBlob;
    if (!finalBlob && legacyBgrBytes) {
      finalBlob = await swapRedBlueJpegToBlob(legacyBgrBytes);
    }

    let imageUrl: string | undefined;
    if (finalBlob) {
      imageUrl = URL.createObjectURL(finalBlob);
      createdUrls.push(imageUrl);
    }

    return {
      kind: 'image',
      imageUrl,
      specs,
      xmpTags,
      notice: imageUrl
        ? undefined
        : 'No embedded 8BIM thumbnail resource (re-save with Maximize Compatibility).',
      dispose,
    };
  } catch {
    dispose();
    return {
      kind: 'image',
      specs: 'PSD/PSB PARSE ERROR',
      xmpTags: [],
      notice: 'Unable to read Photoshop binary header from file.',
      dispose,
    };
  }
}

/**
 * 2. Illustrator (.ai), InDesign (.indd), EPS (.eps), & PDF (.pdf) Parser
 * Reads only a 1.5MB head slice + 512KB tail slice for XMP thumbnails, pages, and tags.
 */
export async function extractVectorLayoutPreview(
  file: File,
  ext: string
): Promise<AssetPreviewResult> {
  const lowerExt = ext.toLowerCase();
  const createdUrls: string[] = [];
  const dispose = () => {
    for (const url of createdUrls) {
      URL.revokeObjectURL(url);
    }
    createdUrls.length = 0;
  };

  try {
    const HEAD_LIMIT = 1_572_864; // 1.5 MB
    const TAIL_LIMIT = 524_288; // 512 KB

    const headBuf = await file.slice(0, Math.min(file.size, HEAD_LIMIT)).arrayBuffer();
    const headBytes = new Uint8Array(headBuf);
    const headView = new DataView(headBuf);

    // Check first 1024 bytes for %PDF- header (PDF-compatible .ai or .pdf)
    const probeLen = Math.min(1024, headBytes.length);
    const probeAscii = new TextDecoder('iso-8859-1').decode(headBytes.subarray(0, probeLen));
    const isPdfCompatible = probeAscii.includes('%PDF-');

    // Check DOS EPS Binary Header (0xC5D0D3C6)
    let isDosEps = false;
    let epsTiffLen = 0;
    if (lowerExt === '.eps' && headBytes.length >= 28) {
      const magicLE = headView.getUint32(0, true);
      const magicBE = headView.getUint32(0, false);
      if (magicLE === 0xc5d0d3c6 || magicBE === 0xc5d0d3c6) {
        isDosEps = true;
        const tiffOffset = headView.getUint32(20, true);
        const tiffLen = headView.getUint32(24, true);
        if (tiffLen > 0 && tiffOffset + tiffLen <= file.size) {
          epsTiffLen = tiffLen;
        }
      }
    }

    const decoder = new TextDecoder('utf-8', { fatal: false });
    const headText = decoder.decode(headBytes);
    let tailText = '';
    if (file.size > HEAD_LIMIT) {
      const tailStart = Math.max(HEAD_LIMIT, file.size - TAIL_LIMIT);
      const tailBuf = await file.slice(tailStart, file.size).arrayBuffer();
      tailText = decoder.decode(new Uint8Array(tailBuf));
    }

    // Extract XMP embedded JPEG thumbnail (<xmpGImg:image>)
    const thumbRegex = /<xmpGImg:image[^>]*>([\s\S]*?)<\/xmpGImg:image>/i;
    const thumbMatch = headText.match(thumbRegex) || tailText.match(thumbRegex);
    let imageUrl: string | undefined;
    if (thumbMatch && thumbMatch[1]) {
      const thumbBlob = decodeBase64ToJpegBlob(thumbMatch[1]);
      if (thumbBlob) {
        imageUrl = URL.createObjectURL(thumbBlob);
        createdUrls.push(imageUrl);
      }
    }

    // Extract page / artboard count (<xmpTPg:NPages>)
    const pagesRegex = /<xmpTPg:NPages[^>]*>\s*(\d+)\s*<\/xmpTPg:NPages>|xmpTPg:NPages="(\d+)"/i;
    const pagesMatch = headText.match(pagesRegex) || tailText.match(pagesRegex);
    const pageCount = pagesMatch ? parseInt(pagesMatch[1] || pagesMatch[2], 10) : null;

    // Extract XMP <dc:subject> tags (check head, then tail)
    const headTags = parseXmpSubjectTags(headText);
    const tailTags = tailText ? parseXmpSubjectTags(tailText) : [];
    const xmpTags = Array.from(new Set([...headTags, ...tailTags]));

    // Extract EPS %%BoundingBox dimensions if present
    let bboxDims: string | null = null;
    if (lowerExt === '.eps' || lowerExt === '.ai') {
      const bboxRegex = /%%(?:HiRes)?BoundingBox:\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/i;
      const bboxMatch = headText.match(bboxRegex) || tailText.match(bboxRegex);
      if (bboxMatch) {
        const w = Math.round(Math.abs(parseFloat(bboxMatch[3]) - parseFloat(bboxMatch[1])));
        const h = Math.round(Math.abs(parseFloat(bboxMatch[4]) - parseFloat(bboxMatch[2])));
        if (w > 0 && h > 0) {
          bboxDims = `${w}×${h} PT`;
        }
      }
    }

    // Zero-copy application/pdf blob URL for PDF-compatible .ai and .pdf
    let pdfUrl: string | undefined;
    if (isPdfCompatible || lowerExt === '.pdf') {
      pdfUrl = URL.createObjectURL(new Blob([file], { type: 'application/pdf' }));
      createdUrls.push(pdfUrl);
    }

    // Build crisp technical spec bar
    const specParts: string[] = [];
    if (lowerExt === '.ai') {
      specParts.push(isPdfCompatible ? 'PDF-COMPATIBLE AI' : 'ILLUSTRATOR VECTOR');
      if (pageCount) specParts.push(`${pageCount} ${pageCount === 1 ? 'ARTBOARD' : 'ARTBOARDS'}`);
    } else if (lowerExt === '.indd') {
      specParts.push('INDESIGN LAYOUT');
      if (pageCount) specParts.push(`${pageCount} ${pageCount === 1 ? 'PAGE' : 'PAGES'}`);
    } else if (lowerExt === '.eps') {
      specParts.push(isDosEps ? 'DOS EPS BINARY' : 'POSTSCRIPT EPS');
      if (epsTiffLen > 0) specParts.push(`TIFF PREVIEW ${Math.round(epsTiffLen / 1024)}KB`);
    } else {
      specParts.push('PDF DOCUMENT');
      if (pageCount) specParts.push(`${pageCount} ${pageCount === 1 ? 'PAGE' : 'PAGES'}`);
    }
    if (bboxDims) specParts.push(bboxDims);

    const notice =
      !imageUrl && !pdfUrl
        ? lowerExt === '.indd'
          ? 'No XMP preview embedded in this InDesign file (enable Always Save Preview Images in InDesign).'
          : 'No embedded XMP preview found in file header.'
        : undefined;

    return {
      kind: 'vector_layout',
      imageUrl,
      pdfUrl,
      specs: specParts.join(' · '),
      xmpTags,
      notice,
      dispose,
    };
  } catch {
    dispose();
    return {
      kind: 'vector_layout',
      specs: `${lowerExt.replace('.', '').toUpperCase()} PARSE ERROR`,
      xmpTags: [],
      notice: 'Unable to parse vector/layout binary slices.',
      dispose,
    };
  }
}

/**
 * 3. Unified Asset Preview Dispatcher (PSD/PSB, AI/INDD/EPS/PDF, Images, Audio, Video, Fonts)
 */
export async function extractAssetPreview(
  file: File,
  ext: string
): Promise<AssetPreviewResult> {
  const lower = ext.toLowerCase();

  if (PSD_EXTS.has(lower)) {
    return extractPsdPreview(file);
  }

  if (VECTOR_LAYOUT_EXTS.has(lower)) {
    return extractVectorLayoutPreview(file, lower);
  }

  if (IMAGE_EXTS.has(lower)) {
    const url = URL.createObjectURL(file);
    return {
      kind: 'image',
      imageUrl: url,
      specs: `${lower.replace('.', '').toUpperCase()} RASTER/VECTOR IMAGE`,
      xmpTags: [],
      dispose: () => URL.revokeObjectURL(url),
    };
  }

  if (AUDIO_EXTS.has(lower)) {
    const url = URL.createObjectURL(file);
    return {
      kind: 'audio',
      mediaUrl: url,
      specs: `${lower.replace('.', '').toUpperCase()} AUDIO STREAM`,
      xmpTags: [],
      dispose: () => URL.revokeObjectURL(url),
    };
  }

  if (VIDEO_EXTS.has(lower)) {
    const url = URL.createObjectURL(file);
    return {
      kind: 'video',
      mediaUrl: url,
      specs: `${lower.replace('.', '').toUpperCase()} VIDEO STREAM`,
      xmpTags: [],
      dispose: () => URL.revokeObjectURL(url),
    };
  }

  if (FONT_EXTS.has(lower)) {
    const MAX_FONT_PREVIEW_BYTES = 30 * 1024 * 1024;
    if (file.size > MAX_FONT_PREVIEW_BYTES) {
      return {
        kind: 'font',
        specs: `FONT SIZE LIMIT · ${lower.toUpperCase()}`,
        xmpTags: [],
        notice: 'Font file exceeds the 30 MB live-preview memory cap and was not loaded into RAM.',
        dispose: () => {},
      };
    }

    const familyName = `InspectorPreviewFont_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    try {
      const buf = await file.arrayBuffer();
      const face = new FontFace(familyName, buf);
      await face.load();
      document.fonts.add(face);
      const formatLabel =
        lower === '.otf'
          ? 'OPENTYPE'
          : lower === '.ttf'
            ? 'TRUETYPE'
            : lower === '.woff2'
              ? 'WOFF2 WEBFONT'
              : 'WOFF WEBFONT';
      return {
        kind: 'font',
        fontFamily: familyName,
        specs: `${formatLabel} · ${lower.toUpperCase()}`,
        xmpTags: [],
        dispose: () => {
          try {
            document.fonts.delete(face);
          } catch {
            // ignore
          }
        },
      };
    } catch {
      return {
        kind: 'font',
        specs: `FONT LOAD ERROR · ${lower.toUpperCase()}`,
        xmpTags: [],
        notice: 'Browser could not decode this font binary.',
        dispose: () => {},
      };
    }
  }

  return {
    kind: 'unsupported',
    specs: lower.replace('.', '').toUpperCase() || 'BINARY FILE',
    xmpTags: [],
    dispose: () => {},
  };
}
