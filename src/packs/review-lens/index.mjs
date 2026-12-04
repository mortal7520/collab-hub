import fs from 'node:fs';
import path from 'node:path';
import { MIDDLE_DOT_TEST_RE } from '../../kernel/contracts.mjs';
import { detectPackImportViolations } from '../../kernel/pack-archive.mjs';
import { loadModuleRegistry } from '../../kernel/registry-loader.mjs';

const CHAPTER_DEFS = Object.freeze([
  { id: 'contracts_and_invariants', title: '1. Contracts, Schema DDL & Security Invariants' },
  { id: 'core_domain_callees', title: '2. Core Kernel & Domain Primitives (Callees First)' },
  { id: 'callers_and_surfaces', title: '3. Orchestration Callers, Routes & UI Surfaces' },
  { id: 'verification_and_tests', title: '4. Deterministic Verification & Tests' },
  { id: 'mechanical_collapsed', title: '5. Collapsed Mechanical / Docs / Lockfile Noise' },
]);

const EMPTY_UNBOUND_CATCH_TEST_RE = /\bcatch\s*(?:\([^)\n]*\))?\s*\{\s*\}/;

function classifyDiffPath(filePath, rawBlock) {
  const norm = String(filePath || '').replaceAll('\\', '/');
  const isRenameOnly = /^rename from /m.test(rawBlock) && !/^@@ /m.test(rawBlock);
  if (isRenameOnly || /(?:package-lock\.json|\.lock$|^docs\/|\.md$|\.svg$|\.png$)/i.test(norm)) {
    if (!/(?:^|\/)(?:SPEC|SECURITY|WORKFLOW)\.md$/i.test(norm)) {
      return 'mechanical_collapsed';
    }
  }
  if (/(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(norm)) {
    return 'verification_and_tests';
  }
  if (
    /(?:^|\/)(?:modules\.json|SPEC\.md|SECURITY\.md|WORKFLOW\.md|contracts\.lock\.json)$/i.test(norm)
    || /(?:schema|migration|contracts|sql-authorizer|ifc-sandbox|approval)/i.test(norm)
    || /\bCREATE\s+(?:TABLE|TRIGGER|INDEX)\b/i.test(rawBlock)
  ) {
    return 'contracts_and_invariants';
  }
  if (/^src\/(?:kernel|packs)\//i.test(norm)) {
    return 'core_domain_callees';
  }
  return 'callers_and_surfaces';
}

export function sliceUnifiedDiffIntoChapters({ unified_diff = '' } = {}) {
  const raw = String(unified_diff || '');
  const parts = raw.split(/^diff --git /m).filter((p) => p.trim().length > 0);
  const buckets = new Map(CHAPTER_DEFS.map((c) => [c.id, []]));

  for (const chunk of parts) {
    const fullBlock = `diff --git ${chunk}`;
    const hdrMatch = /^a\/([^\s]+)\s+b\/([^\s]+)/.exec(chunk);
    const filePath = hdrMatch ? hdrMatch[2] : 'unknown';
    const added = (chunk.match(/^\+[^+]/gm) || []).length;
    const removed = (chunk.match(/^-[^-]/gm) || []).length;
    const bucketId = classifyDiffPath(filePath, fullBlock);
    buckets.get(bucketId).push({
      file: filePath,
      added_lines: added,
      removed_lines: removed,
      collapsed_by_default: bucketId === 'mechanical_collapsed',
      diff_excerpt: fullBlock.slice(0, 4000),
    });
  }

  const chapters = CHAPTER_DEFS.map((def) => {
    const items = buckets.get(def.id) || [];
    return {
      id: def.id,
      title: def.title,
      file_count: items.length,
      files: items.map((i) => i.file),
      items,
    };
  });

  return {
    ok: true,
    total_files: parts.length,
    chapters,
  };
}

function walkJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsFiles(full, out);
    else if (/\.[cm]?[jt]sx?$/.test(ent.name)) out.push(full);
  }
  return out;
}

function countLinesNormalized(text) {
  if (!text) return 0;
  const clean = text.endsWith('\n') ? text.slice(0, -1) : text;
  return clean ? clean.split('\n').length : 0;
}

export function checkModularFitness({ repo_root, max_lines = null } = {}) {
  if (!repo_root) throw new Error('repo_root is required for review-lens:check-fitness');
  const root = path.resolve(repo_root);
  let effectiveMaxLines = Number(max_lines);
  if (!Number.isFinite(effectiveMaxLines) || effectiveMaxLines <= 0) {
    try {
      effectiveMaxLines = Number(loadModuleRegistry({ repoRoot: root })?.constraints?.max_pack_file_loc || 400);
    } catch {
      effectiveMaxLines = 400;
    }
  }

  const kernelDir = path.join(root, 'src', 'kernel');
  const packsRoot = path.join(root, 'src', 'packs');
  const files = [kernelDir, packsRoot].flatMap((d) => walkJsFiles(d));

  const oversizedFiles = [];
  const crossPackImports = [];
  const coreHardPackImports = [];
  const middleDotFiles = [];
  const emptyCatchFiles = [];

  for (const absFile of files) {
    const rel = path.relative(root, absFile).replaceAll('\\', '/');
    const text = fs.readFileSync(absFile, 'utf8').replace(/\r\n/g, '\n');
    const lines = countLinesNormalized(text);
    if (lines > effectiveMaxLines) {
      oversizedFiles.push({ file: rel, lines, max_lines: effectiveMaxLines });
    }
    if (MIDDLE_DOT_TEST_RE.test(text)) {
      middleDotFiles.push(rel);
    }
    if (EMPTY_UNBOUND_CATCH_TEST_RE.test(text)) {
      emptyCatchFiles.push(rel);
    }
    const packMatch = /^src\/packs\/([a-z0-9-]+)\//.exec(rel);
    if (packMatch) {
      const ownPack = packMatch[1];
      for (const targetPack of detectPackImportViolations(absFile, text, packsRoot, ownPack)) {
        crossPackImports.push({ file: rel, own_pack: ownPack, forbidden_target: targetPack });
      }
    } else if (rel.startsWith('src/kernel/')) {
      for (const targetPack of detectPackImportViolations(absFile, text, packsRoot, null)) {
        coreHardPackImports.push({ file: rel, forbidden_target: targetPack });
      }
    }
  }

  // Enforce zero static/require/dynamic hard imports from core src/*.mjs into src/packs/*
  const srcRoot = path.join(root, 'src');
  if (fs.existsSync(srcRoot)) {
    for (const ent of fs.readdirSync(srcRoot, { withFileTypes: true })) {
      if (!ent.isFile() || !/\.[cm]?[jt]sx?$/.test(ent.name)) continue;
      const absCore = path.join(srcRoot, ent.name);
      const relCore = `src/${ent.name}`;
      const coreText = fs.readFileSync(absCore, 'utf8').replace(/\r\n/g, '\n');
      for (const targetPack of detectPackImportViolations(absCore, coreText, packsRoot, null)) {
        coreHardPackImports.push({ file: relCore, forbidden_target: targetPack });
      }
    }
  }

  const violations = [
    ...oversizedFiles.map((x) => `oversized:${x.file}(${x.lines})`),
    ...crossPackImports.map((x) => `cross_pack:${x.file}->${x.forbidden_target}`),
    ...coreHardPackImports.map((x) => `core_hard_pack_import:${x.file}->${x.forbidden_target}`),
    ...middleDotFiles.map((f) => `middle_dot:${f}`),
    ...emptyCatchFiles.map((f) => `empty_catch:${f}`),
  ];

  return {
    ok: violations.length === 0,
    checked_files: files.length,
    max_lines: effectiveMaxLines,
    oversized_files: oversizedFiles,
    cross_pack_imports: crossPackImports,
    core_hard_pack_imports: coreHardPackImports,
    middle_dot_files: middleDotFiles,
    empty_catch_files: emptyCatchFiles,
    violations,
  };
}

export function registerPack({ registerCapability }) {
  registerCapability('review-lens:slice-diff', sliceUnifiedDiffIntoChapters, { privileged: false });
  registerCapability('review-lens:check-fitness', checkModularFitness, { privileged: false });
}
