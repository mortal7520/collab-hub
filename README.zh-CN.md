# CollabHub v10 — 极简薄壳多智能体中枢（`< 5,000 行`）

CollabHub v10 彻底拆除了旧版 53,000 行单体包袱（已通过 Git 标签 `legacy/v7-monolith` 完整归档），重建为零 npm 运行时依赖的极简薄壳，专注做好**编排、持久恢复、安全闸门**三件事，其余全部直接调用真实顶级 MIT / Apache-2.0 开源二进制。

## 真实串联的开源项目（`tools.json` + `--verify` 校验 SHA-256 与许可证）
- **隔离与语义合并**：`git worktree` + **Ataraxy-Labs/weave**（Git 实体级语义合并驱动，保留普通 3-way 回退）+ 可选 **jj**（`jj op undo` 原子回滚）。
- **语义 Diff 与代码体检**：**Ataraxy-Labs/sem**（28 语言树解析 Diff/Impact）+ **fallow**（死代码/循环依赖/复杂度 CI 体检）+ **ast-grep**。
- **邮箱与文件租约**：**mcp-agent-mail**（`:5291`）。
- **API Key / 本地模型路由**：**yetone/magpie**（启动强校验，发现消费级 OAuth 立即拒绝启动；Codex / Claude / AGY 严格走官方 CLI）。
- **可选只读代码压缩**：**JuliusBrussee/caveman**（严禁压缩指令与安全闸门，仅用于只读 Diff）。

## 6 条硬约束
1. **Tier-2 代码级硬闸门**：合入主干、删脏 worktree、删分支、外发消息在 CLI / HTTP / MCP 三入口无人工审批一律拒绝。
2. **默认单 Agent 起步**：仅当声明互不相交 `file_sets` 且文件租约可用时才并行。
3. **CI 最多 2 轮**：硬上限 `MAX_CI_ROUNDS = 2`，第 3 轮必停在 `needs_human`。
4. **独立跨家族盲审**：审查包只给 `(spec, git diff, sem diff)`，不给作者对话记录，拒绝同家族互审。
5. **持久执行与 15s 对账**：全新 `v10.db`（7 张表，绝不碰旧 `hub.db`）+ 步骤检查点续跑 + `pid + start_time` 孤儿识别 + 4 超时与进程树强杀。
6. **6 个 MCP 工具 + <=10 HTTP 路由 + 零构建 2 视图 UI**（`Needs You` / `Runs`）。

## 常用命令
```bash
node scripts/check-budget.mjs
node bin/collab-hub.mjs tools --verify
node bin/collab-hub.mjs import-v7
node bin/collab-hub.mjs serve --port 5290
npm test
```
