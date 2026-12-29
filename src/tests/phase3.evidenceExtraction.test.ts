import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  analyzeFileContent,
  classifyExtractedFile,
  discoverFilesFromFileList,
  extractFileContent,
  extractFileMetadata,
  makeNodeKey,
  runManagedScanPipeline,
} from '../engine/processPipeline';
import {
  analyzeExtractedFile,
  buildContentRepresentations,
  extractEvidenceFacts,
} from '../engine/evidenceExtractor';
import { serializeWorkspaceForExport } from '../engine/migrations';
import { hydrateStateDefaults, parseImportedWorkspaceJson } from '../engine/storage';
import { FileNode } from '../types/graph';

function makeMockFile(
  name: string,
  relPath: string,
  content: string | Uint8Array,
  type = 'text/plain',
  lastModified = 1710000000000
): File {
  const part: BlobPart =
    typeof content === 'string'
      ? content
      : content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) as ArrayBuffer;
  const file = new File([part], name, { type, lastModified });
  Object.defineProperty(file, 'webkitRelativePath', {
    value: relPath,
    configurable: true,
  });
  return file;
}

function makeMockFileList(files: File[]): FileList {
  const list: Record<number | string, unknown> = {
    length: files.length,
    item: (idx: number) => files[idx] ?? null,
    [Symbol.iterator]: function* () {
      for (const f of files) yield f;
    },
  };
  files.forEach((f, idx) => {
    list[idx] = f;
  });
  return list as unknown as FileList;
}

/**
 * Builds a minimal valid binary PSD v1 file with an embedded 8BIM 0x0424 XMP packet.
 */
function buildSyntheticPsdBytes(width: number, height: number, xmpXml: string): Uint8Array {
  const xmpBytes = new TextEncoder().encode(xmpXml);
  const xmpPad = xmpBytes.length % 2;
  // 8BIM resource block: 4B sig + 2B id + 2B empty pascal name (0x00, 0x00) + 4B size + payload + pad
  const blockLen = 4 + 2 + 2 + 4 + xmpBytes.length + xmpPad;
  // PSD Header (26B) + ColorModeLen (4B = 0) + ImageResLen (4B) + block
  const totalLen = 26 + 4 + 4 + blockLen;
  const buf = new ArrayBuffer(totalLen);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  // "8BPS"
  view.setUint32(0, 0x38425053, false);
  // Version 1 (PSD)
  view.setUint16(4, 1, false);
  // Channels = 4
  view.setUint16(12, 4, false);
  // Height, Width
  view.setUint32(14, height, false);
  view.setUint32(18, width, false);
  // Bit depth = 8
  view.setUint16(22, 8, false);
  // Color mode = 3 (RGB)
  view.setUint16(24, 3, false);
  // Color mode data length = 0
  view.setUint32(26, 0, false);
  // Image resources section length
  view.setUint32(30, blockLen, false);

  let pos = 34;
  // "8BIM"
  view.setUint32(pos, 0x3842494d, false);
  pos += 4;
  // Resource ID 0x0424 (XMP)
  view.setUint16(pos, 0x0424, false);
  pos += 2;
  // Empty even-padded Pascal string
  bytes[pos] = 0;
  bytes[pos + 1] = 0;
  pos += 2;
  // Payload length
  view.setUint32(pos, xmpBytes.length, false);
  pos += 4;
  bytes.set(xmpBytes, pos);

  return bytes;
}

/**
 * Builds a minimal valid PNG header with an IHDR chunk containing width & height.
 */
function buildSyntheticPngBytes(width: number, height: number): Uint8Array {
  const buf = new ArrayBuffer(32);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  // PNG signature
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length (13) + "IHDR"
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

describe('Phase 3 — Stage 6 & 7 Content Representations and Evidence Facts', () => {
  it('extracts text_excerpt, frontmatter, token_summary, and provenance facts from Markdown', async () => {
    const mdBody = `---
para: PROJECT
type: brief
project: Solaris-Rebrand
jd: 11.02
tags: [branding, typography]
---
# Solaris Identity Launch Brief

Deliverable spec linking [[Hero_Master_v2.psd]] and [[Palette_Guide]].
Focus on #atelier-grid and clean functionalism.`;

    const file = makeMockFile(
      '11.02_Solaris_Brief_v2.md',
      'Studio/10.01_Projects/11.02_Solaris_Brief_v2.md',
      mdBody,
      'text/markdown'
    );
    const discovery = await discoverFilesFromFileList(makeMockFileList([file]));
    const metadata = await extractFileMetadata(discovery.discovered[0]);
    const extracted = await extractFileContent(metadata);
    const analysis = await analyzeFileContent(extracted);

    assert.equal(analysis.processingState, 'ANALYZED');
    assert.equal(analysis.warnings.length, 0);

    const repKinds = analysis.representations.map((r) => r.kind);
    assert.ok(repKinds.includes('text_excerpt'));
    assert.ok(repKinds.includes('frontmatter'));
    assert.ok(repKinds.includes('token_summary'));
    assert.ok(analysis.representations.every((r) => r.status === 'READY'));

    const findFact = (kind: string, key: string, value?: string) =>
      analysis.facts.find(
        (f) => f.kind === kind && f.key === key && (value === undefined || f.value === value)
      );

    assert.ok(findFact('fingerprint', 'content_fingerprint'));
    assert.ok(findFact('frontmatter', 'para', 'PROJECT'));
    assert.ok(findFact('frontmatter', 'project', 'Solaris-Rebrand'));
    assert.ok(findFact('frontmatter', 'johnny_decimal', '11.02'));
    assert.ok(findFact('wikilink', 'target', 'Hero_Master_v2.psd'));
    assert.ok(findFact('content', 'heading', 'Solaris Identity Launch Brief'));
    assert.ok(findFact('content', 'hashtag', 'atelier-grid'));
    assert.ok(findFact('metadata', 'version_marker'));
    assert.equal(findFact('frontmatter', 'project')?.source, 'EXPLICIT_CONTENT');
    assert.equal(findFact('fingerprint', 'content_fingerprint')?.source, 'FILE_METADATA');
  });

  it('extracts JSON top-level structural keys and bounded representations', async () => {
    const jsonFile = makeMockFile(
      'workflow.json',
      'Studio/Tools/workflow.json',
      JSON.stringify({ pipeline: 'ollama', model: 'qwen3.5:9b', nodes: [1, 2, 3] }, null, 2),
      'application/json'
    );
    const discovery = await discoverFilesFromFileList(makeMockFileList([jsonFile]));
    const metadata = await extractFileMetadata(discovery.discovered[0]);
    const extracted = await extractFileContent(metadata);
    const analysis = await analyzeFileContent(extracted);

    assert.equal(analysis.processingState, 'ANALYZED');
    const fmRep = analysis.representations.find((r) => r.kind === 'frontmatter');
    assert.ok(fmRep && fmRep.status === 'READY');
    assert.ok(fmRep.summary?.includes('pipeline'));

    const jsonKeysFact = analysis.facts.find((f) => f.kind === 'structure' && f.key === 'json_keys');
    assert.ok(jsonKeysFact);
    assert.ok(jsonKeysFact.value.includes('pipeline'));
    assert.ok(jsonKeysFact.value.includes('model'));
  });

  it('extracts PSD binary header specs and embedded 8BIM XMP tags without DOM dependencies', async () => {
    const xmpXml = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
      <xmp:CreatorTool>Adobe Photoshop 2025</xmp:CreatorTool>
      <dc:subject><rdf:Bag><rdf:li>Solaris Keyvisual</rdf:li><rdf:li>Braun-Grid</rdf:li></rdf:Bag></dc:subject>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`;

    const psdBytes = buildSyntheticPsdBytes(1920, 1080, xmpXml);
    const psdFile = makeMockFile(
      'Hero_Master_v2.psd',
      'Studio/10.01_Projects/Hero_Master_v2.psd',
      psdBytes,
      'application/octet-stream'
    );

    const discovery = await discoverFilesFromFileList(makeMockFileList([psdFile]));
    const metadata = await extractFileMetadata(discovery.discovered[0]);
    const extracted = await extractFileContent(metadata);
    assert.equal(extracted.contentExtracted, false);

    const analysis = await analyzeFileContent(extracted);
    assert.equal(analysis.processingState, 'ANALYZED');
    assert.deepEqual(analysis.xmpTags, ['solaris-keyvisual', 'braun-grid']);
    assert.ok(analysis.binarySpecs?.includes('RGB · 8-BIT · 4CH · 1920×1080'));

    const binRep = analysis.representations.find((r) => r.kind === 'binary_header');
    const xmpRep = analysis.representations.find((r) => r.kind === 'xmp_metadata');
    assert.equal(binRep?.status, 'READY');
    assert.equal(xmpRep?.status, 'READY');

    assert.ok(analysis.facts.some((f) => f.kind === 'metadata' && f.key === 'dimensions' && f.value === '1920x1080'));
    assert.ok(analysis.facts.some((f) => f.kind === 'xmp' && f.key === 'subject' && f.value === 'solaris-keyvisual'));
    assert.ok(analysis.facts.some((f) => f.kind === 'xmp' && f.key === 'creator_tool' && f.value === 'Adobe Photoshop 2025'));
  });

  it('extracts PDF/AI vector headers, page counts, and PNG IHDR dimensions', async () => {
    const pdfPayload = `%PDF-1.7
<x:xmpmeta><rdf:RDF><rdf:Description xmlns:xmpTPg="http://ns.adobe.com/xap/1.0/t/pg/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<xmpTPg:NPages>12</xmpTPg:NPages>
<dc:subject><rdf:Bag><rdf:li>Brand Guidelines</rdf:li></rdf:Bag></dc:subject>
</rdf:Description></rdf:RDF></x:xmpmeta>`;

    const pdfFile = makeMockFile('Solaris_Book.pdf', 'Studio/Brand/Solaris_Book.pdf', pdfPayload, 'application/pdf');
    const pngFile = makeMockFile('Preview.png', 'Studio/Brand/Preview.png', buildSyntheticPngBytes(1280, 720), 'image/png');

    const discovery = await discoverFilesFromFileList(makeMockFileList([pdfFile, pngFile]));
    const pdfEntry = discovery.discovered.find((d) => d.name === 'Solaris_Book.pdf')!;
    const pngEntry = discovery.discovered.find((d) => d.name === 'Preview.png')!;

    const pdfAnalysis = await analyzeFileContent(await extractFileContent(await extractFileMetadata(pdfEntry)));
    assert.ok(pdfAnalysis.binarySpecs?.includes('PDF 1.7'));
    assert.ok(pdfAnalysis.binarySpecs?.includes('12 PAGES'));
    assert.ok(pdfAnalysis.facts.some((f) => f.kind === 'xmp' && f.key === 'page_count' && f.value === '12'));
    assert.ok(pdfAnalysis.xmpTags.includes('brand-guidelines'));

    const pngAnalysis = await analyzeFileContent(await extractFileContent(await extractFileMetadata(pngEntry)));
    assert.equal(pngAnalysis.binarySpecs, 'PNG · 1280×720');
    assert.ok(pngAnalysis.facts.some((f) => f.kind === 'metadata' && f.key === 'dimensions' && f.value === '1280x720'));
  });

  it('records FAILED and SKIPPED extraction states cleanly without dropping metadata facts', async () => {
    // 1. Failed text extraction
    const failedInput = {
      metadata: {
        relativePath: 'Notes/corrupt.md',
        name: 'corrupt.md',
        rootName: 'Studio',
        ext: '.md',
        sizeBytes: 512,
        lastModified: 1710000000000,
        fingerprint: '0123456789abcdef',
        assetId: 'fp:0123456789abcdef',
        processingState: 'METADATA_EXTRACTED' as const,
      },
      contentExtracted: false,
      contentError: 'Permission denied reading slice',
      processingState: 'METADATA_EXTRACTED' as const,
    };

    const failedAnalysis = await analyzeExtractedFile(failedInput);
    assert.equal(failedAnalysis.processingState, 'ANALYZED');
    assert.equal(failedAnalysis.representations[0].status, 'FAILED');
    assert.equal(failedAnalysis.representations[0].errorMessage, 'Permission denied reading slice');
    assert.ok(failedAnalysis.facts.some((f) => f.kind === 'fingerprint' && f.value === '0123456789abcdef'));

    // 2. Oversized text file (>2MB cap)
    const skippedStage6 = await buildContentRepresentations({
      metadata: {
        ...failedInput.metadata,
        relativePath: 'Logs/huge.txt',
        name: 'huge.txt',
        ext: '.txt',
        sizeBytes: 3 * 1024 * 1024,
      },
      contentExtracted: false,
      processingState: 'METADATA_EXTRACTED',
    });
    assert.equal(skippedStage6.representations[0].status, 'SKIPPED');
    assert.ok(skippedStage6.representations[0].summary?.includes('2MB'));

    const facts = extractEvidenceFacts(failedInput.metadata, skippedStage6);
    assert.ok(facts.length >= 3);
  });
});

describe('Phase 3 — Managed Pipeline Integration & Persistence Round-Trip', () => {
  it('runs Stages 3->4->5->6->7->8, enriches fresh PSD tags from XMP, and preserves human locks on rescan', async () => {
    const xmpXml = `<x:xmpmeta><rdf:RDF><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:subject><rdf:Bag><rdf:li>Xmp-Tag-One</rdf:li></rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>`;
    const psdA = makeMockFile(
      'Fresh_Asset.psd',
      'Studio/Brand/Fresh_Asset.psd',
      buildSyntheticPsdBytes(800, 600, xmpXml),
      'application/octet-stream'
    );
    const psdLocked = makeMockFile(
      'Locked_Asset.psd',
      'Studio/Brand/Locked_Asset.psd',
      buildSyntheticPsdBytes(1024, 1024, xmpXml),
      'application/octet-stream'
    );

    const existingLockedNode: FileNode = {
      id: 'Brand/Locked_Asset.psd',
      name: 'Locked_Asset.psd',
      ext: '.psd',
      relativePath: 'Brand/Locked_Asset.psd',
      folderPath: 'Brand',
      rootName: 'Studio',
      sizeBytes: psdLocked.size,
      lastModified: psdLocked.lastModified,
      domainLayer: 'TASKS_PROJECTS',
      paraStatus: 'PROJECT',
      johnnyDecimal: '12.05',
      suggestedJd: '12.05',
      gtdState: 'NEXT_ACTION',
      tags: ['human-only-tag'],
      wikilinks: [],
      confidence: 1,
      confidenceReason: 'Human verified',
      locked: true,
      userModified: true,
      verified: true,
      processingState: 'VERIFIED',
    };

    const preservedMap = new Map<string, FileNode>([
      [makeNodeKey('Studio', existingLockedNode.relativePath), existingLockedNode],
    ]);

    const discovery = await discoverFilesFromFileList(makeMockFileList([psdA, psdLocked]));
    const result = await runManagedScanPipeline(discovery, {
      folderRules: [],
      existingPreservedMap: preservedMap,
    });

    assert.equal(result.session.state, 'COMPLETED');
    assert.equal(result.nodes.length, 2);

    const freshNode = result.nodes.find((n) => n.name === 'Fresh_Asset.psd')!;
    assert.ok(freshNode.tags.includes('xmp-tag-one'));
    assert.ok((freshNode.representations?.length ?? 0) >= 2);
    assert.ok((freshNode.facts?.length ?? 0) >= 5);

    const lockedNode = result.nodes.find((n) => n.name === 'Locked_Asset.psd')!;
    // Human classification and tags remain strictly intact
    assert.equal(lockedNode.domainLayer, 'TASKS_PROJECTS');
    assert.equal(lockedNode.paraStatus, 'PROJECT');
    assert.deepEqual(lockedNode.tags, ['human-only-tag']);
    assert.equal(lockedNode.processingState, 'VERIFIED');
    // Fresh disk evidence representations and facts are still attached
    assert.ok((lockedNode.representations?.length ?? 0) >= 2);
    assert.ok((lockedNode.facts?.length ?? 0) >= 5);
  });

  it('preserves representations and facts across JSON export/import and strips control chars', () => {
    const fileNode: FileNode = {
      id: 'Notes/spec.md',
      name: 'spec.md',
      ext: '.md',
      relativePath: 'Notes/spec.md',
      folderPath: 'Notes',
      rootName: 'Studio',
      sizeBytes: 120,
      lastModified: 1710000000000,
      domainLayer: 'KNOWLEDGE',
      paraStatus: 'RESOURCE',
      johnnyDecimal: null,
      suggestedJd: '30.01',
      gtdState: 'REFERENCE',
      tags: ['knowledge-base'],
      wikilinks: [],
      confidence: 0.85,
      confidenceReason: 'Test',
      locked: false,
      representations: [
        {
          id: 'rep:text_excerpt:abcd1234',
          fileId: 'Notes/spec.md',
          kind: 'text_excerpt',
          status: 'READY',
          mimeOrExt: '.md',
          summary: 'Clean\x00summary\x07text',
          extractedAt: 1710000000000,
        },
      ],
      facts: [
        {
          id: 'fact:content:heading:1234abcd',
          fileId: 'Notes/spec.md',
          kind: 'content',
          key: 'heading',
          value: 'Title\x1bInjected',
          source: 'EXPLICIT_CONTENT',
          extractedAt: 1710000000000,
          confidence: 0.9,
        },
      ],
    };

    const persisted = hydrateStateDefaults({
      workspaceName: 'Studio',
      nodes: [fileNode],
    });
    const exportedJson = JSON.stringify(serializeWorkspaceForExport(persisted));
    const reimported = parseImportedWorkspaceJson(exportedJson);

    const node = reimported.nodes[0];
    assert.equal(node.representations?.length, 1);
    assert.equal(node.representations?.[0].summary, 'Cleansummarytext');
    assert.equal(node.facts?.length, 1);
    assert.equal(node.facts?.[0].value, 'TitleInjected');

    // Also verify direct classifyExtractedFile without explicit analysis remains backward-compatible
    const direct = classifyExtractedFile(
      {
        metadata: {
          entry: {
            relativePath: 'Notes/spec.md',
            name: 'spec.md',
            rootName: 'Studio',
            getFile: () => Promise.resolve(makeMockFile('spec.md', 'Studio/Notes/spec.md', 'hello')),
            processingState: 'DISCOVERED',
          },
          file: makeMockFile('spec.md', 'Studio/Notes/spec.md', 'hello'),
          ext: '.md',
          sizeBytes: 5,
          lastModified: 1710000000000,
          fingerprint: 'aaaabbbbccccdddd',
          assetId: 'fp:aaaabbbbccccdddd',
          processingState: 'METADATA_EXTRACTED',
        },
        textContent: 'hello',
        contentExtracted: true,
        processingState: 'CONTENT_EXTRACTED',
      },
      [],
      null
    );
    assert.equal(direct.processingState, 'CLASSIFIED');
  });
});
