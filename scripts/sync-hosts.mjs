#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_URL = 'https://github.com/mortal7520/collab-hub';
const SHORT_DESC = 'Thin-shell multi-agent orchestrator wiring real MIT/Apache-2.0 OSS tools across local and cloud coding agents.';
const CLAUDE_ONLY_RE = [
  /\$\{CLAUDE_PLUGIN_ROOT\}/,
  /mcp__collab-hub/i,
  /\/reload-plugins/i,
  /[A-Za-z]:\\Users\\(?!Public|Default)[A-Za-z0-9._-]+\\/i,
];

function json(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function assertSafeRel(rel) {
  const bad = (seg) => seg === '..' || seg === '.' || seg === '';
  if (path.isAbsolute(rel) || rel.includes('\\') || rel.split('/').some(bad)) {
    throw new Error(`Unsafe host artifact path: ${rel}`);
  }
}

function assertHostClean(rel, content) {
  if (rel.startsWith('.claude-plugin/')) return;
  for (const re of CLAUDE_ONLY_RE) {
    if (re.test(content)) throw new Error(`Host artifact ${rel} leaks restricted token (${re})`);
  }
}

function skillDoc(name, description, body) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body.trim()}\n`;
}

export function buildHostArtifacts(rootDir = DEFAULT_ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const version = String(pkg.version || '10.1.0');
  const guide = fs.readFileSync(path.join(rootDir, 'docs', 'tool-guide.md'), 'utf8').replace(/\r\n/g, '\n').trim();
  const skillBody = skillDoc('collab-hub', SHORT_DESC, guide);
  const stdMcp = {
    mcpServers: {
      'collab-hub': { command: 'collab-hub', args: ['mcp'], type: 'stdio' },
    },
  };

  const out = {
    // 1. Claude Code native plugin + repo marketplace
    '.claude-plugin/plugin.json': json({
      name: 'collab-hub',
      version,
      description: SHORT_DESC,
      author: { name: 'CollabHub Maintainers', url: REPO_URL },
      repository: REPO_URL,
      license: 'MIT',
      skills: './skills/',
      mcpServers: { 'collab-hub': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/collab-hub.mjs', 'mcp'] } },
    }),
    '.claude-plugin/marketplace.json': json({
      name: 'collab-hub',
      owner: { name: 'CollabHub Maintainers', url: REPO_URL },
      plugins: [{ name: 'collab-hub', description: SHORT_DESC, source: './', version }],
    }),
    'skills/collab-hub/SKILL.md': skillBody,

    // 2. OpenAI Codex CLI native plugin (strict subdirectory required by openai/codex#17066)
    '.agents/plugins/marketplace.json': json({
      name: 'collab-hub-marketplace',
      plugins: [{
        name: 'collab-hub',
        description: SHORT_DESC,
        source: { source: 'local', path: './plugins/collab-hub' },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Developer Tools',
      }],
    }),
    'plugins/collab-hub/.codex-plugin/plugin.json': json({
      name: 'collab-hub',
      version,
      description: SHORT_DESC,
      author: { name: 'CollabHub Maintainers', url: REPO_URL },
      skills: './skills/',
      mcpServers: './.mcp.json',
      interface: {
        displayName: 'CollabHub',
        developerName: 'CollabHub Maintainers',
        category: 'Developer Tools',
        capabilities: ['Interactive', 'Write'],
        shortDescription: SHORT_DESC,
        longDescription: 'Unified multi-agent control plane wiring worktrees, weave semantic merge, sem diff, mcp-agent-mail leases, cross-family blind review, and cloud engines (Codex Cloud, Jules, Muse, Dots).',
        websiteURL: REPO_URL,
      },
    }),
    'plugins/collab-hub/.mcp.json': json(stdMcp),
    'plugins/collab-hub/skills/collab-hub/SKILL.md': skillBody,

    // 3. Google Gemini CLI native extension (`gemini extensions link <repo>`)
    'gemini-extension.json': json({
      name: 'collab-hub',
      version,
      description: SHORT_DESC,
      contextFileName: 'docs/tool-guide.md',
      mcpServers: {
        'collab-hub': { command: 'node', args: ['${extensionPath}/bin/collab-hub.mjs', 'mcp'] },
      },
    }),

    // 4. Antigravity (AGY) & cross-agent .agents / .gemini skills + project MCP
    '.agents/skills/collab-hub/SKILL.md': skillBody,
    '.gemini/skills/collab-hub/SKILL.md': skillBody,
    '.agents/mcp.json': json(stdMcp),

    // 5. WSL DeepSeek Harness (DSH) integration guide
    'docs/dsh-integration.md': [
      `# CollabHub v${version} — WSL DSH Integration`,
      '',
      'DSH connects bidirectionally to CollabHub via `dsh-baton` (Windows -> WSL) and the `collab-hub` CLI (WSL -> Windows).',
      '',
      '## Quick Verification',
      '- Check fleet & OSS slots: `node <path-to-collab-hub>/bin/collab-hub.mjs doctor`',
      '- Run ad-hoc cross-family blind review: `node <path-to-collab-hub>/bin/collab-hub.mjs review --working --author <claude|codex|gemini|agy>` *(DSH is multi-vendor, so specify the single-vendor model family that authored the diff)*',
      '- Pre-execution shell & secret guard: `npx -y cc-safety-net@latest doctor` (supports `deepseek-harness`).',
      '',
      guide,
      '',
    ].join('\n'),
  };

  for (const [rel, content] of Object.entries(out)) {
    assertSafeRel(rel);
    assertHostClean(rel, content);
  }
  return out;
}

function readDiskLF(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : null;
}

export function syncHosts({ rootDir = DEFAULT_ROOT, check = false } = {}) {
  const artifacts = buildHostArtifacts(rootDir);
  const drifted = [];
  for (const [rel, content] of Object.entries(artifacts)) {
    const file = path.join(rootDir, rel);
    if (check) {
      if (readDiskLF(file) !== content) drifted.push(rel);
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }
  return { ok: drifted.length === 0, count: Object.keys(artifacts).length, drifted };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const check = process.argv.includes('--check');
  const res = syncHosts({ check });
  if (check && !res.ok) {
    process.stderr.write(`host artifacts out of date — run \`node scripts/sync-hosts.mjs\`:\n${res.drifted.map((d) => `  - ${d}`).join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write(check ? `host artifacts up to date (${res.count} files)\n` : `wrote ${res.count} host artifacts\n`);
}
