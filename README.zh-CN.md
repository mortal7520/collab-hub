<picture><source media="(prefers-color-scheme: dark)" srcset="assets/masthead-dark.svg"><img src="assets/masthead-light.svg" alt="CollabHub"></picture>

<p align="center"><strong>愿我们共同创造的，超出每个人最初的想象。</strong><br>一个开源的多智能体协作系统，从软件开发开始。</p>

<p align="center"><a href="#快速开始">快速开始</a> · <a href="docs/goal-checks.md#connect-your-agents">CLI / MCP</a> · <a href="https://github.com/mortal7520/collab-hub/releases/latest">版本</a> · <a href="LICENSE">MIT</a> · <a href="README.md">English</a></p>

## 为什么做 CollabHub

我希望在心中有了方向、尚未想清路径的时候，就能把想法交给一支团队。有人质疑最初的假设，有人从质疑中看见新的机会。最终做成的事，或许比我最初设想的更值得做。

这是我想用 CollabHub 培养的集体智慧。我期待一支各有所长的 AI 团队，能借鉴各行各业的经验，调动已有的模型、算力和工具，自行筹划、分工协作，在实践中修正判断，直到把事情做成。

我便能把心力留给愿景、审美和关键取舍。将来即便投身全然不同的事业，这支团队也能带着我们从成败中学到的一切，再次出发。

## 团队能做什么

有一次交接，我们遇到一个问题。两份文件，每个字节都一样，打开哪份有区别吗？

一位成员指出，内容虽然相同，两份文件通过的检查却可能不同。只比对正文，分不出哪份才是约定的那一版。现在，接手的人可以用[收据](docs/goal-checks.md#handing-off-a-team-goal)核对项目、委托和当时的检查，取回约定的那一版。

- **一起想办法**　负责规划的成员可以请同伴找反例，顺着新线索继续追问，也可以把值得一试的想法留到下一次。
- **分头动手**　接入你已有的 Codex、Claude Code 或 Gemini CLI。彼此独立的改动可以分到不同的 Git 工作区。再请不同家族的模型只看要求和改动，独立复核。
- **换个会话接着做**　凭项目和委托编号找回进度。对有明确核验方法的只读团队任务，只要本机服务仍在运行，关掉终端后团队也能继续。

## 快速开始

准备好 Git 和 Node.js 22.13 或更高版本，在 PowerShell 或 Bash 里试试刚才的问题。无需安装依赖，也不会调用模型。

```sh
git clone https://github.com/mortal7520/collab-hub.git
cd collab-hub
node bin/collab-hub.mjs goal --team --cwd "$PWD" --request-id handoff-01 --prompt "两份文件内容完全相同，怎么判断哪份才是要交付的版本？"
```

看到 `"status": "preview"`，就能知道谁来规划、预计能同时请几位成员独立回答。想让团队实际讨论，先[接入助手](docs/goal-checks.md#connect-your-agents)，再给最后一条命令加上 `--execute`。换一个问题时，给它一个新编号。

实际派出任务后，回到同一台机器上的同一个项目，运行下面这条命令，就能看到工作到了哪一步、哪份原件可用、收件端有没有拿到。

```sh
node bin/collab-hub.mjs poll goal:handoff-01 --cwd "$PWD" --handoff
```

## 接下来

[在 MCP 客户端里用](docs/goal-checks.md#connect-your-agents) · [让团队在后台接力](docs/goal-checks.md#letting-the-local-service-finish-a-checked-team-goal) · [分工改代码](docs/goal-checks.md#dividing-implementation-work) · [了解架构](docs/ARCHITECTURE.md)

[参与贡献](CONTRIBUTING.md) · [报告安全问题](SECURITY.md) · [更新记录](CHANGELOG.md) · [MIT 许可](LICENSE)
