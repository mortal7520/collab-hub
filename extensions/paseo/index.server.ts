import { connection } from './server/provider.mjs';
import { endpoint } from './server/transport.mjs';

export default function contribute(server) {
  server.registerProvider({
    id:'collabhub', label:'CollabHub', description:'交给团队，保留方案来历与未解问题。',
    catalogRefresh:'on_demand', async connect(request) { return connection(request); }
  });
  for (const [member,label] of [['muse','Muse · 中继'],['muse-ego','Muse · Web'],
    ['gemini-ego','Gemini · Web'],['dsh','DSH · WSL']]) {
    server.registerProvider({id:'hub-'+member,label,description:'CollabHub · 指定成员只读研究',
      catalogRefresh:'on_demand',async connect(request) { return connection(request,undefined,member); }});
  }
  server.addHook('agent.open.before', async ({request}) => {
    if (process.env.COLLABHUB_PASEO_MCP==='0' || request.background ||
        !['codex','claude','pi','antigravity','gemini'].includes(request.provider) ||
        Object.keys(request.mcpServers??{}).some(k=>/^collab[-_]?hub$/i.test(k))) return;
    return {...request, mcpServers:{...request.mcpServers,collab_hub:endpoint()}};
  });
  return ()=>{};
}
