# CollabHub 第一性原理架构与实施计划

2026 年 12 月 17 日　·　架构定稿　·　实施按阶段验收

## 01　一个人，一支会自己想办法的团队

一个人给出愿景，一支专业 AI 团队能面向任何事业发现问题、组织工作，把想法做成有人能用的成果。遇到意外，它能改变做法。发现方向可能错了，它能拿出证据，给你更好的选择。

> 第一项验收就看能否接力。关掉发起会话，下一位成员只凭项目和委托编号，就能找到有效原件、处理剩余问题、完成交付。

### 整体架构

- 你决定方向、止损、审美价值和新的不可逆承诺。
- 目标写清为谁解决什么问题，达到什么结果才算完成。
- 发现机会。观察异常、识别未知、挑战目标的前提。
- 推进交付。围绕缺口组队、制作、验证、修正。
- 探索替代。用独立预算尝试不同做法，保留有价值的发现。
- 共享依据。观察、假设、作品、反例、版本和交付回执彼此可追溯。
- 真实反馈。结果改变下一轮的问题、方法和资源分配。

### 你实际会看到什么

先看到可用的成品、改变结果的关键证据和剩余风险。每次最多给出两个经过反证筛选的替代选项。分工、核对、接力、返工和例行维护由团队完成。

**选定的结构**　保留 ④ 作品有来历、② 按问题组队、⑥ 给意外发现留分支。先让一件工作走完全程，再按实际需要拆分能力。

## 02　哪些是原则，哪些可以推翻

集体智慧、自主协作、专业能力、资源调度、持续进化、释放你的精力，这六个目标保持不变。实现方式随证据调整。

### 对上一版的六处修正

| 原来容易走偏的地方 | 本次取舍 | 怎样发现做错了 |
| --- | --- | --- |
| 过早定死模块数 | 保留职责边界。先用同一套本地运行时，出现真实替换需求再拆 | 换个行业要改内核，或要同时改多处同一判断 |
| 只记录成品 | 在第一份作品出现前就能保存观察、假设和反例 | 新成员只能看到结论，找不到当时的依据 |
| 只认领已知问题 | 团队可以从异常、意外成功和矛盾中提出新问题 | 总能按清单做完，却反复错过真实需要 |
| 盲审覆盖过宽 | 常规项优先自动核对。关键方案保留跨家族独立证伪 | 普通任务等待过长，或关键错误无人挑战 |
| 按行数评价精简 | 优先删除重复判断、人工步骤和无用状态。统计全量代价 | 内核变短，外围脚本、常驻服务和维护步骤却增加 |
| 所有试验都排队 | 验收按依赖推进。在首轮演练中检验最可能推翻方案的假设 | 等到最后才发现交付物只支持代码，或没人能接手 |

### 三项必须保留的主动权

**发现机会**　成员可以提出你和本次统筹者都没问过的问题。先拿已有材料寻找反例，值得投入才试做。

**发明方法**　成熟方案不适用时，可以提出更简单的办法。与现有方法同题对照，失败就撤回，保留失败条件。

**质疑目标**　成员可以指出原方案即使成功也解决不了实际问题。能在原意内改进的直接做。真正改变受众、价值、预算上限或承诺时才交你决定。

## 03　团队靠什么共同工作

在一个项目内，用可追溯的记录支撑三种工作。发现可以早于制作，探索可以和主线并行，交付后的观察还可以推翻先前的判断。协作过程可以循环，每个新版本只引用已经存在的版本。

### 需要记住的事实

| 对象 | 最少保留什么 | 谁能改变它 |
| --- | --- | --- |
| 目标约定 | 使用者、预期变化、验收办法、不可退让的条件、预算与边界 | 用户定方向。团队在范围内细化，变更留版本 |
| 观察与假设 | 来源、时间、已知局限、猜想、什么证据能推翻它 | 任何成员可提。出现反证时保留旧判断及其依据 |
| 问题与认领 | 哪条条件未满足、相关版本、依赖、负责人、有效期和剩余资源 | 成员提出或认领。运行时保证同一动作同一时刻只有一位执行者 |
| 作品与证据 | 原件引用、内容摘要、父版本、实际使用的材料、贡献者与工具版本 | 创作和核验分别留痕。新版本不覆盖旧版本 |
| 交付与效果 | 准确版本、目标位置、原动作编号、读回结果、使用反馈 | 执行方记录尝试。目标端回执和真实使用说明结果 |

### 不能混在一起的三种状态

**工作**可能正在进行、缺输入、等原回执或已停止。**作品**可以已有初稿、待核验、被反例推翻或满足条件。**交付**可以尚未执行、结果未知、已读回或效果待观察。一次任务完成，只能证明对应的工作已结束。

### 为什么版本依赖必须无环

假定初稿 A1 引用了某段采访。成员提出反例 E1，指出录音归错了人。改稿 A2 引用 A1 和 E1，必须核对新归因。另一份只依赖照片的图表仍可用。新成员能直接找出受影响部分，既不用重做整份作品，也不能拿 A1 的旧检查为 A2 背书。

内容摘要用于确认拿到哪一份原件。来源是否可靠、谁有权读取、结论是否成立，分别核对。

## 04　一个运行时，四项稳定职责

沿用本机 Node.js、SQLite 和现有工具。CLI、MCP 与界面读取同一份状态。本次统筹者（Steward）负责理解委托、协调例外、核齐交付依据。任何在线且有权、有能力的宿主均可接棒，沿用原编号、预算和范围。同一时刻只有一方持有该委托的统筹权。

### 运行时必须统一的判断

| 职责 | 只负责回答 | 优先复用 |
| --- | --- | --- |
| 目标约定 | 要达到什么结果，哪些条件不能自行改变 | goal |
| 作品与证据 | 使用了哪个版本，什么证据支持或推翻它 | goal-graph、candidates |
| 持续接力 | 哪些成果可用，谁来补缺口 | db、run-request、workflow、reconcile、task-poll |
| 验证与边界 | 核验哪一版，动作能否执行、是否生效 | delivery、review、gates |

### 六类能力按需替换

| 能力 | 事前约定 | 运行中留下的事实 |
| --- | --- | --- |
| 目标理解 | 要解决的需要、成功及止损条件 | 已满足的条件和仍待验证的前提 |
| 团队协作 | 问题范围、所需技能、独立性 | 认领与交接、异议、取舍依据 |
| 作品管理 | 格式、可访问范围、依赖规则 | 原件、版本、来源与失效范围 |
| 专业生产 | 行业工作流、工具与核验方法 | 实际可执行情况、结果与局限 |
| 资源分配 | 时间、费用、设备、订阅和指定成员 | 可用容量、失败消耗、冷却和等待 |
| 经验学习 | 适用条件、比较方法、退出条件 | 真实收益、反例、置信度与最近复验 |

统筹、制作和独立核验分别记名。统筹者不能替自己参与的版本签独立结论。成员直接交流，交接不靠聊天上下文。上述职责按真实替换需求拆分，不预建六套服务。

## 05　从一句愿景，到一支合适的团队

先看谁在使用、希望发生什么改变、怎样判断有用。把你指定的办法与背后的目的分别记下。遇到模糊但可逆的细节，团队写明假设，先用成本最低的办法试出答案。

### 每次只解决最值得解决的不确定性

1. **先查已有的成果。** 查项目原件、已验证的方法、业界工作流和可用开源项目。满足条件的部分直接复用。缺什么，才为它组织工作。
2. **找最可能改变结果的问题。** 优先处理会让整条路线失效的前提、阻碍交付的缺口和影响重大的未知。便宜且能尽早淘汰错误路线的试验先做。
3. **选择协作方式。** 本地工具能确定回答的交给工具。需要连续思考的工作由一个成员做到底。可独立验证的部分并行。关键假设由没有看过初案的另一家族独立挑战。
4. **按证据重新分配。** 做完一步就确认还有没有缺口。能交付就收束。不同成员争取同一问题时，只认领一次。想独立试验另一种解法，就保留各自的版本。

### 怎样使用现有资源

先排除没有权限、工具、实际能力或违反独立性要求的选项，再比较同类任务的实绩、增量费用、等待时间和设备压力。可达只说明能连接，能写文件也不代表能运行本地命令。未知能力先做低成本、无副作用的核验。

沿用 Codex、AGY、DSH、Muse 等现有正式通道。自动选择允许在派发前根据资源变化调整。指定成员、通道和审查家族始终保留。碰到限流，先做不受影响的部分。已经送出的工作只追原编号。

### 怎样让新方法有机会胜出

陌生行业先按第 08 节完成最小验证。新方法要写明原做法为何不适用、预计改善什么、怎样推翻它。用同一份输入比较，给新方法单独限额。没有额外收益就停，能复验才复用。若行业惯例已经足够好，直接采用，记录出处、版本和使用限制。

## 06　让异议有用，让探索有边界

成员有权质疑目标。异议要指出具体假设、材料或版本，说明证据能改变什么决定。先独立判断，再交流。一般建议留在记录里。

### 三种工作可以同时存在

| 工作 | 触发条件与最小动作 | 怎样结束 |
| --- | --- | --- |
| 主线 | 存在未满足的验收条件。认领一个可验证的缺口 | 交付可用结果，或明确无法继续的具体原因 |
| 发现 | 出现异常、矛盾、意外成功、反复返工或被忽略的对象。提出可证伪解释 | 线索保留来源。影响当前目标的发现转为待解问题 |
| 探索 | 有明显不同的解法，且能在剩余预算内低成本试验 | 胜出则替换做法，有独特价值则保留，超预算即止 |

**默认保留至少 80% 给主线与必要验证。** 发现和可选探索合计最多 20%，按可计量的工时、额度和费用分别累计，分支与重试共用总账。每次先预留上限，超预算前停，余量可还给主线。20% 是上限，不授予费用或外发权限。无余量只记线索。

**能交付就先交付。** 仅当反例证实会使目标失去用途、造成损失或违反硬条件时，暂停受影响部分并修正。必要核验不能算作可裁撤探索。替代方案先经内部证伪，每次最多呈报两项，不凑数。

### 三层验证分别回答不同问题

**L1　客观条件满足吗？**　按领域核原件、重算数字、执行检查、检查渲染或回放。报告检查覆盖的部分。长度正确仍可能归因错误。

**L2　经得住反驳吗？**　关键版本须由未参与该版实质方案或制作的另一模型家族盲审。核对审查确已执行、范围完整、无作者会话、结论有依据。缺合格家族时保留待审，不能自审或暗换。

**L3　现实中有用吗？**　通过真实使用、目标端结果和关键取舍观察效果。人的审美判断能决定选哪一版，无法代替行为数据。没有反馈时标明待观察，按原约定区分已交付与效果已证实。

## 07　失败之后，留下能继续的工作

SQLite 保存进度与原件引用。现有本机 Reconciler 随服务运行，能核对任务及处理已启用的排队批次。其进程内防重入不能保证跨宿主唯一执行。Stage 0 验证可接手，Stage 1 才验自动续航，不增常驻服务。

### 哪些可以继续，哪些只能查证

| 情况 | 团队自己做什么 | 不能做什么 |
| --- | --- | --- |
| 规划成员仍活跃 | 父任务跟随真实子任务，新客户端看到同一进展 | 因为实施还没开始就显示空闲 |
| 已有原件，成员中断 | 保留原件，核版本和完成范围，缺验证就补验证 | 把未核片段当成成品，或整单重做 |
| 成员受限或工具缺失 | 确认实际能力，保留已完成部分，推进独立工作 | 暗换指定成员、扩权或无限重试 |
| 旧成员迟到 | 核实认领是否仍有效、输入是否改变，旧结果可作旁证 | 覆盖新版本或重复执行副作用 |
| 发出后断线 | 只查原编号和目标端，未证实时保留未知 | 把超时等同失败，换编号补发 |
| 关键证据失效 | 只重开依赖它的问题，独立分支保持可用 | 全局清空结果或沿用失效结论 |

### 谁唤醒，何时休眠

**有工作**　成员落盘、租约到期、限流解除或宿主启动时，由已有循环按项目和任务核对状态。范围和预算允许才唤起下一位。用 SQLite 短事务认领、写入执行代次，提交时复查版本和代次。旧主失效后才能接替。模型、文件及网络操作不占用数据库事务。

**暂时不能做**　有在途或冷却就等原回执或到期再查。若全部卡在取舍或止损，保存待决项，停止模型消耗，通过已授权通道只报一次进展、阻因、可选方案和所需决定。无通道则留本机。同一状态不重复通知。所有宿主离线时等下次启动，不宣称后台仍在运行。

## 08　一本手册，还是一张选择卡

**以下是设计推演，尚未实测。** 假设你说，“让第一次来工作室的人，能独立挑到适合自己的第一套手工工具。我原本想做一本新手手册。”这句话同时包含一个目标和一个初步办法。

### 进入陌生行业，先做三件事

1. **找真实标尺。** 先查行业依据、原始数据与常见失败。这里看新手能否在没有讲师提示时正确选用，记录误选和耗时。
2. **找现成工具。** 优先调用专业工具、模板、开源实现和真实数据。此例核对刷具规格、实际笔触、打印标尺。缺原件就标明缺口，不能凭文字补齐。
3. **先试最小实物。** 批量制作前，在允许的真实环境中先印一张，量比例，观察实际使用并据此校准。只完成印刷检查时，使用效果仍待观察。

### 反例改变了交付物

初案按工具类别和尺寸编写。独立成员提出反例，两把同样宽的刷子，一把适合铺底色，另一把适合画纹理。只看尺寸仍然选不出来。团队核对原件后，把入口改成“你第一件想完成的事是什么”，保留已经核实的尺寸表作为附录。

### 用一个小实验检验发现

另一个成员发现，读者还会在工作台前反复对照实物。于是试做一张印有等比例笔头和实际笔触的选择卡，先核对打印缩放。若这张卡单独有用就随手册交付。若它更有效，优先给读者看卡。把它改为付费课程会改变方向，由你决定。

### 如果制作中途换人

原作者退出后，新成员能取回已核的尺寸、类别反例、卡片版本和待查的打印比例，直接验证成品。原尺寸来源若有误，只让引用它的表格和卡片失效。已经证实的场景问题仍然保留。

### 为什么这件事值得做第二次

即使大家都喜欢卡片，若实际误选没有减少，也不把它升级为通用方法。下一份相近任务再检验“先从用途入手”能否迁移。

## 09　从哪里开始

用已核对的本机正式版做行为参照，在隔离工作树验证。保全原主检出和有用历史。启动版本、仓库主线与开发候选各自说明用途，避免把不同现场拼成一个已经上线的结果。

### 2026 年 12 月 17 日的现场

| 对象 | 已核事实 | 对计划的影响 |
| --- | --- | --- |
| 本机正式版 | 93ab0c46a，106 个受版本管理的文件逐件匹配 | 用它重现旧行为，保持生产不动 |
| 原目录与远端 | 原目录 233750f，有 8 项已跟踪改动、5 项未跟踪。此前远端 9e16467 | 保留本地改动。实施前重核远端，不整树覆盖 |
| 后续候选 | e4a224b 整套有一项未过，92b9ab3 缺有效独审结论 | 按能力核证据，只吸收经验证的部分 |
| 新架构分支 | 2b2eed0 只更新文档 | 此处为定稿前快照，功能以可复核运行结果为准 |

### 两个问题比行数更重要

**现场一**　父任务显示空闲，规划者仍在工作。历史记录中曾出现这一情况。隔离环境用模拟成员复现，父任务显示 0，执行记录显示 1。若另一个客户端据此补派，就可能重复工作。

**现场二**　成员已经留下补丁但未完成验证，另一项实施已完成检查却缺独审。下一步分别应该是核原件并补验证、保留版本并补独审。两个问题都不能靠整单重派解决。

### 冻结基线，避免制造减量

本机参照版的 core 目录为 19 个文件、6,962 行。运行时代码共 40 个文件、13,347 行，已包含 core。维护脚本另计 861 行，测试另计 14,446 行。目录边界不等于将来的内核边界。

对照时同时看重复判断、状态写入、依赖方向、常驻进程、维护步骤和真实用时。移动文件、缩短命名或删除测试不算改进。新增复杂度必须对应一项可验证的收益。

## 10　Stage 0　先交付一条完整主干

**首件交付**　一次真实委托，原进程退出，接手方只凭项目和编号找回有效原件和未解问题，补齐缺口，交付有版本和依据的本地成果。查询只读，接续有明确动作。本关证明换端可完成，主动唤醒另验。

### 实施顺序与每步可见成果

| 顺序 | 要贯通的部分 | 当场如何验收 |
| --- | --- | --- |
| 0.1 | 固定同题输入和旧版表现 | 同时覆盖规划中、验证缺失、独审未过、正常完成和送达不明 |
| 0.2 | 让父任务、规划、执行、修订和独审共用同一组可核对的回执 | 活跃成员为 1 时两个入口都读到 1。只读查询不产生任何派发 |
| 0.3 | 已有原件、验证和缺口一起交接 | 关闭发起进程，新 CLI 和新 MCP 对版本、依据和下一步判断一致。正文按原有访问范围读取 |
| 0.4 | 走到交付端，读回真实文件 | 接手者在原授权内补缺并交付，收件端独立打开核对。变更来源只影响相关结果，重复读不重发 |
| 0.5 | 对照替换旧判断，演练回退 | 历史记录仍能读，未知值不伪补。切回旧读法可继续使用原数据。清楚列出移除的重复路径 |

### 现场整理与主干并行，先不碰在用版本

建树前的盘点覆盖 59 个工作树、82 个本地分支。33 个状态干净且提交已被参照版包含的工作树中，31 个仍有忽略项。新建的架构工作树要单独计入下次盘点。

每处现场都有去向。对可重建且已完成的临时工作树，先在副本预演隔离归档、原位恢复及内容核对。自动回收仅处理通过恢复验证的临时副本。活跃、独有、用途不明的现场及分支保留。通过条件是全量可追溯和真实恢复成功，删除数量不作为指标。

**本关不做**　不升级生产、不增加模型适配或界面。旧单只读，新实测用独立编号。

## 11　Stage 1 与 2　让团队自己接力和纠错

验收按依赖推进。Stage 0 就用一份非代码原件和一条反例检验主干能否表达这些关系。提前发现设计错误，不提前建设整套能力，也不把推演算作过关。

### Stage 1　两次失败后依然完成同一件事

**交付范围**　关闭发起端，保留现有本机服务。不给第二客户端手动接力指令，验证循环能发现缺口、只认领一次、从有效版本自动继续。

| 故障注入，仅限隔离环境 | 预期行为 | 失败判定 |
| --- | --- | --- |
| 成员保存一份可核验原件后退出 | 接手者读取原件，只处理未完成部分 | 重做已核成果、丢掉独立分支或旧成员覆盖新稿 |
| 另一项自动分配的工作在确认尚未送达时遇到限流 | 暂缓该资源，先做独立部分，按剩余预算补位 | 重派送达不明的任务、擅换指定成员或由人传话 |

对同一真实长任务注入两种故障。合格结果应能直接使用，重复外部动作和人工接力均为零。另测多宿主争抢、旧执行者迟到、指定成员不可用、结果未知和全阻塞。只认领一次，不越权、不补发、同一阻因只通知一次。

### Stage 2　用非软件成果证明集体智慧

**交付范围**　按第 08 节选标尺、用真工具、先试实物。不同家族的成员只看原题和必要材料，独立提出解法。交叉核对后由负责交付的成员按证据取舍。

保留两条可复核的变化。第一条从原方案追到反例、实质修订和新验证。第二条从意外发现追到独立预算、可用增量和采纳理由。探索也可以输。未出现真实改进时保留负结果，不能安排一个人故意犯错来过关。

**验收依据**　L1 原件可查，L2 跨家族评审完整，L3 有实际使用或对应关键取舍。没有真实反馈时明确哪些结论仍然悬而未决。

## 12　Stage 3　让第二次工作真的更好

一次成功先作为待检验的经验。分别记录工作方法、验证器、成员、资源和难度。题目容易、额度恢复、网络变快，都可能造成“团队学会了”的错觉。

### 双轮陌生事业盲测

**第一轮**　用一句陌生事业愿景启动。按第 08 节核实标尺、现成工具和最小实物，收到真实反馈后才扩大制作。事先约定质量底线、难度范围、时间口径、费用边界和反馈窗口。保存初始方法作为对照。

**第二轮**　给出相近的新问题。允许复用已验证的方法和工具，不复用第一轮答案。隐藏版本与前一轮评价，按事先约定的标准检查。若任务差异太大或资源条件明显不同，结论标为不可比。

### 六个目标怎样验收

| 目标 | 实际记录 | 防止误判 |
| --- | --- | --- |
| 集体智慧 | 哪条异议改变了什么，复验后有何改善 | 不按异议数或修订率奖励返工 |
| 自主协作 | 自主交付占比、故障后有效版本的保留比例 | 自主交付统计含停止和失败。保留率只计原来有效的独立成果 |
| 专业能力 | 陌生领域能否交付独立可用的首件成品 | 每一项专业判断有来源和适用范围 |
| 资源调度 | 全部消耗除以成功交付数、端到端耗时、限流后的结果 | 计入失败与等待。无成功时不计算单价，未知费用单列 |
| 持续进化 | 同类任务返工、耗时和质量的变化 | 留下被淘汰的方法、原因与恢复依据 |
| 释放精力 | 本人日常协调的次数与时间 | 区分方向取舍与被迫救火。起点是零就保持零 |

### 通过条件

第二题在质量不降下，耗时、返工和日常介入相对首轮改善，原为零的保持零。展示一条失效方法退出默认选择，以及一个超出最初设想且经验证有用的方案。两轮足以展示案例，长期推广还要靠更多独立任务复验。

## 13　经验怎样留下，又怎样退出

自然结构里最值得借鉴的是适应变化的能力。团队应能保留差异、修复局部损伤、停止无效消耗。每借一种机制，都要说明它解决了什么，以及在什么情况下应该放弃。

### 把自然启发变成可检验的工程取舍

| 启发 | 具体做法 | 如果判断错了 |
| --- | --- | --- |
| 按需激活 | 已有证据足够就不生成。缺专业判断时才调用合适成员 | 错失关键反例，说明激活条件过窄 |
| 分散探索 | 成员先独立寻找差异。只共享完成任务所需的材料 | 所有方案都来自同一条未经验证的材料，就要更换取证路径 |
| 局部再生 | 按版本依赖找受损范围，优先保留独立成果 | 反复全量重做，说明依赖过粗或记录不完整 |
| 多样性与淘汰 | 不同用途保留各自有优势的解法，让过时方法退出默认选择 | 所有任务都选同一种方法，就用新题复查是否过早收敛 |

### 一种新做法的生命周期

**提出**　记录适用情境、旧方法的失败证据、改进假设、最低成本试验、何时撤回。先查有无成熟方案和可用许可。

**试用**　保留原做法作对照，让候选在相同条件下接受核验。检查器、执行方法、模型和输入版本分别记录。不能一边改答案一边改通过标准。

**复用**　真实新题再次受益后，才提高同类场景的优先级。样本少时只在原情境采用。若近期反例增加、工具已变或收益不再出现，则降权、停用、保留再检验入口。

**跨项目借用**　优先共享可独立解释的方法和验证器。原始材料、工作会话、账户权限和外发许可留在原项目。新领域重新验证，不能借用旧领域的成功结论。

## 14　怎样迁移，怎样退回

### 同一个决定只做一次

**绿区**　范围内只读研究、本地制作、隔离验证、无外部影响的草稿预演，团队直接完成。

**黄区**　已明确允许的测试渠道、对象、小流量或费用实验，按账户、动作、期限、次数与累计限额执行。执行前预留额度并记录唯一动作，之后读回和汇报。超限前停，结果不明只查不重发。无明示额度不花钱。

**红区**　首次正式公开、超额开支、不可逆删除、隐私和正式商业或法律承诺由本人决定。已明确的同一范围不再询问。颜色不授予权限，保持系统、账号原生权限与防误删、防损坏、防重复外发。

### 先收敛，再扩展

| 现在的负担 | 替代与验证 | 回退办法 |
| --- | --- | --- |
| 入口各自猜进度 | 用新旧入口读取同一批记录，解释差异后去掉重复判断 | 保留旧入口与原记录，切回原读法 |
| 通用流程写死模型和行业规则 | 先复用原默认行为。第二个真实用例出现再提取变化部分 | 恢复旧策略，保留历史版本 |
| 有些流程依赖代码仓库 | 用非代码原件贯通来历与验证。软件仍走已有隔离与合并工具 | 回到原件引用，原文件不移动 |
| 失效经验反复进入新任务 | 新方法先并列试用。收益消失时退出默认选择，保留失败记录 | 按版本恢复选择依据，避免改写历史 |
| 逐版本登记与重复人工确认 | 在产品里移除重复身份校验。复用宿主原生权限，每次只核实际目标、范围和结果 | 升级与回退成对演练，未通过前不动现网 |

### 从隔离环境到正式环境

先验历史兼容、同题对照、关键变更独审及回退。同一项最多两轮 CI，不拆单规避。Stage 0 不动生产。后续在明确范围内，排空后经正式入口切换，复核版本、旧数据与成品。异常退回已验版本，保留新增成果，不重放旧动作。

**每次只交给你四样东西**　能用的成果、关键改变及依据、仍存在的局限、真正需要你决定的少数取舍。

## 15　借哪些经验，舍弃哪些负担

这些资料为设计提供先例。链接指向实际核过的版本或原始文献。本次没有接入新平台，没有导入第三方代码。外部研究结果不能替代 CollabHub 的同题实测。

### 推荐借用的具体机制

| 来源与许可 | 取用的经验 | 为何不整套引入 |
| --- | --- | --- |
| [RD-Agent · 484776c](https://github.com/microsoft/RD-Agent/blob/484776c211e4fbbeef03e0ec00d6bbee7362a4f4/rdagent/components/workflow/rd_loop.py)　MIT | 先提假设，再做能推翻它的实验，从反馈改假设 | 其科研场景和容器环境不适合作为所有行业的前置条件 |
| [控制器 · 4d4ceef](https://github.com/kubernetes-sigs/controller-runtime/blob/4d4ceef57fc970b67deea0019d5d40d4990fe3a4/pkg/reconcile/reconcile.go)　Apache 2.0 | 触发后比较当前事实与期望，找出尚缺的工作 | 本机保留一个权威状态来源，不引入 Kubernetes |
| [LangGraph · 4748a0f](https://github.com/langchain-ai/langgraph/blob/4748a0f968a89d49985f1a5fdada93897e687afe/libs/langgraph/langgraph/pregel/_loop.py)　MIT | 从检查点恢复，保留已经写出的有效结果 | 复用现有 SQLite、任务和步骤，避免维护两套执行记录 |
| [GEPA · a1c0d03](https://github.com/gepa-ai/gepa/blob/a1c0d0339aaac1b547448c3b7f0aa7eab63ecc47/src/gepa/core/engine.py)　MIT | 根据具体失败提出改进，保留各有优势的候选 | 小样本先看真实改进，暂不引入自动优化训练循环 |

### 影响本稿判断的四项依据

- [W3C PROV-DM · 2013](https://www.w3.org/TR/2013/REC-prov-dm-20130430/)　分开实体、活动和参与者。作品能追到来历，判断仍需独立核验。
- [团队规模与任务结构 · v3](https://arxiv.org/abs/2512.08296v3)　在所测环境中，可拆分任务和连续规划受协作方式的影响不同。因此按任务选择人数。
- [多智能体失败分类 · v3](https://arxiv.org/abs/2503.13657v3)　把系统设计、成员间理解偏差和任务验证各自列为反例来源。
- [MAP-Elites · v1](https://arxiv.org/abs/1504.04909v1)　对不同用途保留各有优势的解法。探索必须说明差异对谁有价值。

### 先用手头已有的东西

本机沿用 Node.js 和 SQLite，Windows 与 WSL 通过已有正式通道协作。按仓库清单复用 weave 0.7.1、sem 0.30.1、fallow 3.54.0、ast-grep 0.51.3 与 mcp-agent-mail 0.3.41。Git 作为本机独立工具。外部能力按需调用，不重新包装账户或复制业务平台。

## 附录　现行集成与兼容约定

Node.js 运行时不增加 npm 依赖。以下四层描述已有工具的分工，和上文四项内核职责分别演进。

### 1. System-Wide Division of Labor (Zero Overlap)

| Layer | Responsibility | Authoritative Tools | Explicitly Out of Scope |
|---|---|---|---|
| **1. Isolated Bot & OS Sandbox Layer** | Persistent named bots, `@name` group chat, remote/mobile encrypted control, and OS-enforced filesystem/network isolation | `leepokai/Codync`, Windows `@anthropic-ai/sandbox-runtime` (`srt-win.exe` WFP+SID), WSL `bwrap`/`unshare` | No duplicate chatroom inside CollabHub; no fake env-var-only sandboxes |
| **2. Host Auto-Activation Layer** | Automatic hooks, safety guards, and read-only multi-vendor panels in every CLI/Desktop agent | `cc-safety-net`, `deliberation`, `openai/codex-plugin-cc`, unified `collab-hub` MCP + hooks | No duplicate MCP registrations or split dev/release versions per host |
| **3. CollabHub Control Plane** | Durable SQLite state machine, owner-PID-safe reconciler, real git worktree + mail-lease parallelism, bounded `<=2` CI loop, cross-family blind review, scoped local delivery | `core/`, `drivers/`, `adapters/`, `surface/`, `bin/` | No zero-sample Bandit black-box router; no proxy wrappers around native MCP tools |
| **4. Native Local Capability Organs** | GUI automation, logged-in browser, web search/crawl, writing/fact-lock, cloud notebooks | Direct host MCP/CLI: `CuaDriver`, `EgoLite`, `WebSearchCrawl`, `WriteHub`, `UltraToolkit`, plus bounded `muse-tools` | Never wrapped behind redundant CollabHub RPC proxies |

### 2. Repository Directory Map

```text
core/       Control plane and existing domain integrations (config, db, gates, proc, sandbox, tools, runtime, reconcile, workflow, import-v7)
drivers/    External engine transports (index dispatcher, cli, dsh, muse, cloud)
adapters/   Real OSS tool integrations (vcs, mail, diff, review)
surface/    Thin interfaces (mcp [6 tools], http, http-routes [10 routes], hooks, ui.html, ui.js)
bin/        CLI entrypoint (collab-hub.mjs, cli-commands.mjs, collab-hub-hud.cmd)
scripts/    Structural quality gate (check-budget.mjs) and single-source host manifest generator (sync-hosts.mjs)
```

### 3. Core Invariants (Six Hard Laws)

1. **Local delivery** follows operating system and repository access. The team resolves both reviewed commits and calls `collab-hub merge --repo ABSOLUTE_ROOT --base BASE --branch SOURCE --from BASE_SHA --to HEAD_SHA`. A dry run is optional. A local fast-forward needs no per-release registration or interactive step. The command records the attempt before Git runs. Inspect the result after interruption. External maintenance programs remain separate deployments. See [SECURITY.md](../SECURITY.md).
2. **Single-Agent Default, Real Parallelism on Disjoint `file_sets`:** Parallel execution creates isolated git worktrees and acquires/releases `mcp-agent-mail` file leases in `try/finally`.
3. **Bounded CI (`MAX_CI_ROUNDS = 2`):** Round 3 always stops in `needs_human`.
4. **Cross-Family Blind Review:** Author is derived server-side (`task_id` / branch / git metadata) and pinned members never silently fail over across model families.
5. **Owner-PID-Safe Durable Execution:** Tasks/steps stamp `owner_pid + owner_pid_start_time` so `:5290` reconciler never kills live sibling MCP/CLI children; remote `dispatched` tasks re-attach by `external_id` without tripping crash circuit breakers.
6. **Zero Consumer OAuth Proxying:** Official local CLIs and API-key-only Magpie gateway only.

### 4. Route receipts, blind review preference, memory caps, and delegate status

Official Codex CLI turns pin `gpt-6.3-astra` via `CODEX_PINNED_MODEL` on all fresh
turns and add `model_reasoning_effort="xhigh"` only for fresh `review` turns when
the [Astra review opt-in](agy-neon.md) is enabled. Resume turns (`sessionId` set)
never force `--model` or reasoning effort (`requested: { model: null, effort: null }`).
Codex responses expose `model_route` (`requested`, `observed`, `verification`) on
`steps[].output` and executed Codex blind reviews. `observed` records only
structured `turn.completed` metadata (`model`, `reasoning_effort` or
`model_reasoning_effort`); missing metadata yields `verification: "unknown"` with
no text or thread-default inference. An explicit model mismatch yields
`verification: "mismatch"` and fails closed with `MODEL_MISMATCH` without retries
or cross-engine failover. Large Codex receipts retain route metadata and session ID
with `_truncated` and a text excerpt.

For new tasks, `constraints.engine_input_version = 2` hashes the driver, resolved
Codex request (matching actual fresh vs resume argv, plus resume session ID when
present), full prompt digest, intent, round, and member. Changing the resolved
route invalidates that step's cache. A persisted output session from the same completed step does not convert it into a new resume request. Existing v1 tasks retain their original hash
scheme so upgrades never replay completed turns against a different engine or
backfill missing observations. Bound remote jobs still reattach.

**Auto blind review preference:** When `reviewerMember` is `"auto"`, blind review
prefers an available, eligible `codex` reviewer for non-`openai` authors only,
preserving explicit reviewers, cross-family separation, and standard availability
checks (cooldowns, `needs_auth`, offline streak, disabled, or non-reviewer role).

**Local parallel memory cap:** New `parallel_disjoint` plans with local workers
cap `max_concurrency` using `os.freemem()` (`< 2 GiB` -> `1`, `< 4 GiB` -> `2`,
otherwise the existing max) and expose the decision in `plan.memory_cap`. Remote-only
batches (including asynchronous DSH) preserve full capacity, lower requested caps are never raised, and existing
persisted batches, mail leases, and the 2-round CI loop remain unchanged.

**Delegate JSON compatibility:** callers that previously used `ok` to check only
worker completion must now read `implementation_completed`. `ok` requires all
workers complete *and* every requested review stage to finish (`prepared` by
default, `executed` with `--execute-review`). `review_status` may also be
`not_started`, `pending`, `failed`, or `partial` for mixed batches. Successful
review entries identify the task and the pinned base and head SHAs. `executed`
means text was returned, including a possible rejection; it is not approval.
`merge_ready` remains false: `merge_status` is `blocked` without a completed
review and `unverified` afterwards. Neither text nor a Weave preview grants
permission. Check findings and CI against the revisions before requesting the
installed local merge policy.

## GitHub source releases

The local CLI ships with the app. A new repository or version needs no extra installer, project list or program fingerprint. Use an existing GitHub CLI session. Keep the JSON input local, with exactly five strings: `repo` (owner/name), `sha` (full default branch tip), `tag`, `title`, `body`.

- `collab-hub release --check FILE` reads the account, repository, push CI, tip and previous releases. Automation saves the JSON preview and its expectedHash.
- `collab-hub release --deliver FILE DIGEST` repeats the checks, records one attempt and creates a published Latest source release. It never pushes a branch or uploads local files.
- `collab-hub release --withdraw PREVIEW DIGEST` closes that exact preview before sending.
- `collab-hub release --inspect FILE` checks the remote tag, commit and release. After an uncertain result use inspection only. A missing tag does not prove the attempt failed.

Reuse [GitHub CLI v2.104.0](https://github.com/cli/cli/tree/v2.104.0) (MIT) for account and API access. [Release Please v17.13.0](https://github.com/googleapis/release-please/tree/v17.13.0) (Apache-2.0) manages version PRs, which this workflow does not need. No new runtime dependency or daemon.
