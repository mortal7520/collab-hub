import { WORKSPACE_ROOT } from './config.mjs';
import { buildMcpHubSnapshot, findMcpTools, importDiscoveredMcpServers, probeMcpServer, syncMcpToClient } from './mcp-hub.mjs';
import { listMemoryNotes, searchMemoryNotes, writeMemoryNote } from './memory.mjs';
import { buildSkillsRulesSnapshot, recommendSkillsAndGuides, syncRuleAcrossTargets, syncSkillAcrossClients } from './skills-hub.mjs';
import { convertDocToMd, getCassStats, getToolkitStatus, packRepoRepomix, reindexSessionsCass, runBeads, searchAstGrep, searchSessionsCass } from './toolkit.mjs';

export const commands = {
  memory({ db, flag, positionals }) {
    const sub = positionals[0] || 'list';
    if (sub === 'list') {
      console.log(JSON.stringify(listMemoryNotes(db, { project: flag('project'), limit: Number(flag('limit', '20')) }), null, 2));
    } else if (sub === 'search') {
      const q = positionals.slice(1).join(' ') || flag('query', '');
      console.log(JSON.stringify(searchMemoryNotes(db, { query: q, project: flag('project'), limit: Number(flag('limit', '15')) }), null, 2));
    } else if (sub === 'write') {
      console.log(JSON.stringify(writeMemoryNote(db, {
        project: flag('project', 'workspace'),
        slug: flag('slug'),
        title: flag('title'),
        content: flag('content'),
        tags: String(flag('tags', '')).split(',').map((s) => s.trim()).filter(Boolean),
        author: flag('author', 'cli'),
      }), null, 2));
    } else {
      throw new Error(`Unknown memory subcommand "${sub}". Use: list | search | write`);
    }
  },
  async pack({ flag, positionals }) {
    console.log(JSON.stringify(await packRepoRepomix({
      projectDir: positionals[0] || flag('dir') || process.cwd(),
      include: flag('include'),
      ignore: flag('ignore'),
      maxChars: Number(flag('max-chars', '24000')),
    }), null, 2));
  },
  async ast({ flag, positionals }) {
    console.log(JSON.stringify(await searchAstGrep({
      projectDir: flag('dir') || process.cwd(),
      pattern: positionals[0] || flag('pattern'),
      lang: flag('lang'),
      maxMatches: Number(flag('max', '40')),
    }), null, 2));
  },
  async sessions({ flag, positionals }) {
    const query = positionals.join(' ') || flag('query', '');
    console.log(JSON.stringify(await searchSessionsCass({
      query,
      limit: Number(flag('limit', '8')),
      agent: flag('agent'),
    }), null, 2));
  },
  async 'cass-index'({ flags }) {
    console.log(JSON.stringify(await reindexSessionsCass({ full: Boolean(flags.full) }), null, 2));
  },
  async doc2md({ flag, positionals }) {
    console.log(JSON.stringify(await convertDocToMd({ filePath: positionals[0] || flag('file'), maxChars: Number(flag('max-chars', '32000')) }), null, 2));
  },
  async beads({ flag, positionals }) {
    console.log(JSON.stringify(await runBeads({
      projectDir: flag('dir') || process.cwd(),
      action: positionals[0] || 'list',
      title: flag('title'),
      description: flag('desc'),
      issueId: flag('id'),
    }), null, 2));
  },
  async toolkit() {
    console.log(JSON.stringify({ ...getToolkitStatus(), cass_archive: await getCassStats() }, null, 2));
  },
  async 'mcp-hub'({ db, flag, flags, positionals }) {
    const sub = positionals[0] || 'snapshot';
    if (sub === 'snapshot') console.log(JSON.stringify(buildMcpHubSnapshot(db), null, 2));
    else if (sub === 'import') console.log(JSON.stringify(importDiscoveredMcpServers(db, { clientId: flag('client') }), null, 2));
    else if (sub === 'probe') console.log(JSON.stringify(await probeMcpServer(db, positionals[1] || flag('id')), null, 2));
    else if (sub === 'find-tools') console.log(JSON.stringify(findMcpTools(db, { query: positionals.slice(1).join(' ') || flag('q', '') }), null, 2));
    else if (sub === 'sync') console.log(JSON.stringify(syncMcpToClient(db, { clientId: flag('client') || positionals[1], confirmed: flags.confirm === true }), null, 2));
    else throw new Error(`Unknown mcp-hub subcommand "${sub}". Use: snapshot | import | probe | find-tools | sync`);
  },
  'skills-hub'({ db, flag, flags, positionals }) {
    const sub = positionals[0] || 'snapshot';
    if (sub === 'snapshot') console.log(JSON.stringify(buildSkillsRulesSnapshot({ projectDir: flag('dir') || WORKSPACE_ROOT }), null, 2));
    else if (sub === 'sync-skill') console.log(JSON.stringify(syncSkillAcrossClients(db, { skillName: flag('skill') || positionals[1], sourceClient: flag('from'), targetClients: flag('to') ? String(flag('to')).split(',') : [], confirmed: flags.confirm === true }), null, 2));
    else if (sub === 'sync-rule') console.log(JSON.stringify(syncRuleAcrossTargets(db, { projectDir: flag('dir') || WORKSPACE_ROOT, sourceRuleId: flag('from', 'agents-md'), targetRuleIds: flag('to') ? String(flag('to')).split(',') : [], confirmed: flags.confirm === true }), null, 2));
    else if (sub === 'guide') {
      console.log(JSON.stringify(recommendSkillsAndGuides({
        query: flag('query', positionals.slice(1).join(' ')),
        topic: flag('topic', ''),
        projectDir: flag('dir') || WORKSPACE_ROOT,
        limit: Number(flag('limit', '10')),
      }), null, 2));
    }
    else throw new Error(`Unknown skills-hub subcommand "${sub}". Use: snapshot | sync-skill | sync-rule | guide`);
  },
};
