# 在 Paseo 里用 CollabHub

新建会话时选 **CollabHub**，发送一个目标。举例来说，输入“找出方案中最容易被忽略的假设，给一个能推翻它的反例”。想先看分工，可在这句话前面加 `/plan `。

- `/status` 查看当前能力。普通消息会开始新目标。
- `/progress` 查询上次任务。换会话后用 `/progress goal:编号` 查询同一项目的已有记录。界面中断时先查进度，避免重发。
- `/explore 1` 沿候选列出的第一条问题继续，`/evidence 材料` 补充探索所缺的依据。候选仍须验证，不能视为完成交付。
- 只想交给一位成员时，可以直接选择 DSH · WSL、Muse · 中继、Muse · Web 或 Gemini · Web。消息会交给选定服务，请只发送适合该服务的内容。网页端依赖本机已经登录的浏览器，中继和 Muse Code 各自独立。

## 连接与移除

插件使用 [Paseo v0.21.6](https://github.com/getpaseo/paseo/tree/eed4cb7b0d5343afc1d6ece1a7b78b4a1cf60510) 的服务端插件接口（Apache-2.0，第三方组件另计）。通过现有 MCP 按需连接本机 CollabHub，复用原任务和回执。核心无需安装 Paseo。无需复制账号凭据或开启远程中继。

将本目录独立存放，使用 Paseo CLI 的 `paseo plugin install <目录绝对路径>` 安装，`paseo plugin ls` 查看状态。非默认安装路径可在启动后台前设置 `COLLABHUB_NODE` 和 `COLLABHUB_ENTRY`，分别指向 Node 和 CollabHub 入口的绝对路径。

Codex、Claude、Pi、Antigravity 和 Gemini 的交互会话可自动获得 CollabHub MCP 配置。已有同名配置和后台会话会跳过。实际工具可用性取决于各提供方的 MCP 支持与登录状态。设置 `COLLABHUB_PASEO_MCP=0` 可关闭自动接入。可用 `paseo plugin disable collabhub` 停用插件，已有 CollabHub 任务仍归原服务管理。
