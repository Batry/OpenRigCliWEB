# OpenRigWeb 技术方案

## 跨平台运行、内置模型接入与可配置 Agent 工作流

| 项目 | 内容 |
| --- | --- |
| 文档状态 | 实施中；阶段 1 到 7 已落地源码与自动化测试，阶段 8 到 9 待交付 |
| 方案版本 | 1.0 |
| 代码基线 | `cce7a7a feat: build local OpenRig dashboard and multi-agent project orchestration` |
| 目标产品 | OpenRigWeb 桌面应用与开发者 CLI |
| 日期 | 2026-12-19 |

本文描述目标架构和迁移路径。阶段状态只表示对应源码和自动化验收已经落地。真实中转站认证、签名发行包和独立 Intel macOS 主机仍按“待原型验证”处理。阶段 7 的真实 Git 与 SQLite 集成验收已经在当前 macOS 机器上运行；需要真实模型请求的验收仍待提供可用 Key 和运行时。文中使用三种证据标记：

- **已实测**：已在当前 macOS 机器上执行并得到结果。
- **源码可证**：已从 OpenRigWeb 或 OpenRig CLI 源码、类型定义、命令帮助中确认。
- **待原型验证**：存在技术路径，但必须通过真实进程和真实模型请求验证。

## 1. 决策摘要

OpenRig 继续负责 Seat、队列、会话和任务回执。OpenRigWeb 负责安装与诊断、供应商、凭据、模型目录、Agent 配置、工作流、工作区隔离和用户界面。两者之间有明确边界，OpenRigWeb 不复制一份“另一套任务真相”。

产品采用以下决策。

1. **内置中转站和模型管理，不依赖 CC Switch。** 用户填写供应商协议、Base URL 和 API Key，连接成功后从供应商获取模型列表，也可以手工填写无法发现的模型 ID。
2. **每个 Agent 独立选择模型。** Agent 保存 `providerId`、`modelId`、推理等级和运行时参数。一次运行开始时，调度器为每个节点解析不可变的模型绑定，不使用进程级全局模型变量。
3. **Prompt 是普通 Markdown 文件。** 结构化 Agent 设置和正文分开保存。用户能查看原文、变量、最终渲染文本、来源文件和内容哈希。
4. **团队和阶段不再写死。** `Role` 和 `Phase` 不再是核心领域类型。工作流由节点、依赖、负责人、输入和产物契约组成。
5. **并行写入使用独立 Git worktree。** 同目录执行只用于只读节点或确实需要共享工作树的串行节点。完成声明必须由控制器验证产物。
6. **安装和诊断分层。** CLI 存在、daemon 运行、运行时已安装、运行时已认证、供应商连接成功是五个独立状态。
7. **普通用户不预装 Node、npm 或 tmux。** macOS 发行物是一个签名并公证的应用。开发脚本继续服务仓库贡献者，不承担产品安装职责。
8. **不兼容时停止并说明原因。** 运行时不支持某个供应商协议、认证方式或模型参数时，启动前阻止，不静默换模型，也不依据 `--version` 推断模型可用。

CC Switch 可以在用户机器上与 OpenRigWeb 共存，但它不进入依赖图、安装流程、凭据路径或验收条件。OpenRigWeb 使用自己的运行时配置目录和启动包装器，不修改 CC Switch 管理的默认目录。

## 2. 目标与非目标

### 2.1 目标

- 在 macOS、Linux 和 Windows 上使用同一套领域模型和 API。
- 通过应用完成首次安装、OpenRig 启动、运行时检查、供应商配置和模型测试。
- 从源码或受信任发行渠道自动安装固定版本的 OpenRig，并保留用户已有安装。
- 为 Agent 提供可读、可版本控制、可预览的 Prompt 和角色设置。
- 按 Agent 或工作流节点覆盖供应商、模型、推理等级和权限。
- 通过显式 DAG 表达串行、并行、评审、修复和集成，而不是在代码中枚举阶段。
- 让每次运行可复现、可审计、可取消，并能判断“任务已执行”和“产物已验收”是两件事。
- 让诊断、安装和修复重复执行时得到相同结果。

### 2.2 非目标

- 不替代 OpenRig 的 Seat、队列、会话、原生命令和回执。
- 不把本地控制台改成面向公网的多租户服务。
- 不自动在多个供应商之间切换来掩盖限流、余额不足或模型故障。
- 不允许任意网页脚本或 Prompt 调用任意 shell 命令作为“插件系统”。
- 不承诺所有自称 OpenAI-compatible 或 Anthropic-compatible 的服务具有相同模型目录和参数能力。
- 不在首版实现通用可视化编程语言。工作流只需要节点、依赖、条件、输入输出和人工批准。

## 3. 现状审查

### 3.1 代码结构与约束

项目使用 Node.js、TypeScript、Fastify、React、Vite、SQLite 和 `node:test`。服务端将项目登记、Rig 绑定、工作树、队列观察和多 Agent 自主开发集中在一个本地进程中。

| 位置 | 当前行为 | 影响 |
| --- | --- | --- |
| `server/cli.ts:10` | 使用 `split(':')` 解析 `PATH` | Windows 盘符和路径会破坏查找 |
| `server/cli.ts:14` | 工具目录固定为 `~/.local/share/rigcliweb/tools` | 不符合 macOS、Windows 的应用数据约定 |
| `server/cli.ts:49` | 拼接 `PATH` 时仍使用冒号 | 启动后的运行时查找只在类 Unix 路径下可靠 |
| `server/cli.ts:80` | 运行时只执行 `--version` | 无法证明登录、供应商、模型或配额可用 |
| `server/app.ts:20` | 用户目录、数据目录和默认根目录围绕 `homedir()` 与 WSL 假设构造 | 平台逻辑散落在应用入口 |
| `server/app.ts:24` | `RIGWEB_ROOTS` 使用冒号分隔 | 与 Windows 的 `path.delimiter` 不一致 |
| `shared/development.ts:1` | `Role` 是六种固定值的联合类型 | 新角色需要修改类型和多个分支 |
| `shared/development.ts:2` | `Phase` 是六种固定阶段 | 工作流只能遵循固定线性顺序 |
| `shared/development.ts:6` | 设置只包含团队、并发、时限等少量字段 | Agent、模型、Prompt 和 DAG 没有配置入口 |
| `shared/development.ts:78` | 团队只返回 `compact` 或 `fullstack` 的固定成员 | 用户不能定义自己的协作方式 |
| `server/orchestrator/workflow.ts:25` | 根据阶段和固定团队生成任务 | 节点职责不可声明 |
| `server/orchestrator/workflow.ts:41` | 使用 `switch` 拼接任务 Prompt | Prompt 对用户不可读、不可版本化 |
| `server/orchestrator/scheduler.ts` | 使用固定阶段顺序和固定扩员规则 | 不能表达任意 DAG、条件节点和产物依赖 |
| `server/orchestrator/native.ts` | 校验固定角色、Seat、Session、回执和内容哈希 | 这些严格校验应保留并下沉到适配层 |
| `scripts/start.sh`、`start.cmd` | 安装逻辑写在启动脚本中 | 版本重复，缺少锁、校验、原子替换和平台诊断 |
| `README.md:32` | 通过 CC Switch 配置 Codex | 依赖外部工具，不能让用户直接填写中转站 |

当前并行实现让多个 Agent 共享项目目录，文件不冲突主要依赖 Prompt 中的分工约束。生产级的并行写入需要隔离工作区，不能继续依赖模型遵守自然语言边界。

### 3.2 当前 Mac 安装验证

验证机器为 macOS arm64。以下是截至本文日期已经执行并核实的软件状态，不是文档描述的目标状态。

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| OpenRig | `0.7.32 (1b01bc72)` 已安装 | 已实测 `rig --version` |
| OpenRig 包 | `~/.local/share/rigcliweb/tools/node_modules/@openrig/cli` | 已实测目录存在 |
| 启动包装器 | `~/.local/bin/rig` | 已实测登录 shell 可找到命令 |
| 包装器 Node | Homebrew Node 24，验证版本 `v24.24.0` | 已实测 |
| 系统 Node | `v26.15.1`，普通 `node` 和 `npm` 可运行 | 已实测 |
| tmux | `3.8a` | 已实测 |
| 原生 SQLite 模块 | `better-sqlite3` 已针对 Node 24 重建 | 已实测 |
| daemon | 已启动，监听 `127.0.0.1:7433` | 已实测 `rig doctor` |
| OpenRig 诊断 | `rig doctor --json` 总体为 `healthy: false`；安装、daemon、UI、Node、tmux、目录权限、PATH、端口和监听范围通过，唯一失败项为 `codex_auth` | 已实测；缺失的 cmux 只产生可选警告 |
| Codex CLI | 已安装，版本 `codex-cli 0.172.0` | 已实测，但尚未登录 |
| Claude Code | 未安装 | 已实测 |
| cmux | 未安装 | 已实测，只影响可选 OpenMUX 能力 |

因此，本机 OpenRig 软件和 daemon 已运行；Codex Agent 还不能派发，直到用户在交互终端完成认证。产品不能替用户输入密码、验证码或确认登录条款。

当前包装器固定使用 Node 24，而系统 Node 是 26。这个差异证明运行时版本必须由安装清单管理，不能依赖用户全局 `node` 的偶然版本。

## 4. OpenRig 能力与兼容边界

### 4.1 源码可证的能力

已检查安装包中的 OpenRig 类型定义、启动实现和命令帮助，结果如下。

- Node 和 Agent 配置支持独立的 `model`、`effort`、`advisor`、`env`、`accountHome` 和 `launchWrapper`。
- Rig 成员可以声明 `runtime`、`model`、`effort`、`env`、`cwd`、`launchWrapper` 和 `permissionPolicy`。
- 内置 starter 已展示为某个 Codex Seat 单独设置模型，因此模型不是只能全局配置。
- Claude Code 使用 `CLAUDE_CONFIG_DIR`，Codex 使用 `CODEX_HOME`，Pi 使用 `PI_CODING_AGENT_DIR` 选择独立配置目录。
- Claude 启动实现传递 `--model` 和 `--effort`。
- Pi 启动实现传递 `--model provider/model`。
- Codex adapter 和恢复路径会向 Codex 传递 Seat 的 `model` 与 `effort`。当前 Codex CLI 帮助支持 `-m, --model` 和 `-c key=value`。
- OpenRig 会排除部分继承的供应商环境变量，降低不同账户目录串用凭据的风险。

这些事实支持“按 Agent 保存模型”和“为不同 Agent 分配独立运行时目录”，不足以单独证明“每个中转站在每个运行时上都能工作”。

### 4.2 兼容矩阵

| 能力 | 当前结论 | 实施要求 |
| --- | --- | --- |
| 每个 Seat 保存模型 | 源码可证 | OpenRigWeb 把 Agent 模型绑定编译为该 Seat 字段 |
| 运行时读取模型和推理等级 | 源码可证 | 适配器记录已验证的字段和值域 |
| 每个 Agent 独立配置目录 | 源码可证 | 目录位于 OpenRigWeb 数据区，路径使用平台 API 生成 |
| Codex 自定义 Base URL 和凭据 | 待原型验证 | 用真实 Codex 进程连接本地假端点，再连接真实中转站 |
| Claude Code 自定义 Base URL 和凭据 | 待原型验证 | 不能只写环境变量名称，必须验证实际请求头、路径和流式协议 |
| Pi 自定义供应商 | 待原型验证 | 验证 provider 标识与 `--model provider/model` 的对应关系 |
| 多 Agent 并发使用不同供应商 | 待原型验证 | 每个 Seat 使用独立配置目录和启动包装器，检查凭据、缓存、会话和轨迹隔离 |
| 配置变更只影响新运行 | 待原型验证 | 运行创建快照，通过重启和并发测试验证 |
| 任意中转站自动兼容 | 不支持承诺 | 协议适配失败时阻止启动并要求用户选择兼容运行时或手工模型 |
| `/v1/models` 是通用接口 | 不支持假设 | 每种协议有独立发现适配器，并始终允许手工输入模型 |

运行时适配器只有在真实请求通过后才会在 UI 中标记为“支持此供应商”。单元测试中使用假服务器只能证明请求格式，不能代替兼容性认证。

## 5. 架构原则

### 5.1 用领域注册表取代分支

`principle-model-the-domain` 要求代码围绕稳定概念运行。目标模型包含 `Provider`、`ModelBinding`、`AgentDefinition`、`PromptRevision`、`WorkflowDefinition`、`RunSnapshot`、`NodeAttempt` 和 `Artifact`。新 Agent 或新节点不需要在 `switch` 中增加分支。

`Role` 最多保留为可选的显示标签，不参与权限、调度或 Prompt 分支。`Phase` 被工作流节点 ID 取代。现有六阶段流程通过导入器变成一个内置工作流模板。

### 5.2 在边界解析外部数据

`principle-boundary-discipline` 要求配置、Markdown、OpenRig JSON、供应商响应和 Agent 产物在进入领域层前完成解析与校验。内部代码传递有类型的对象，不在调度器深处解析字符串或假设外部响应形状。

边界解析还意味着 OpenRig 原生队列和回执继续作为执行事实来源。OpenRigWeb 的 SQLite 保存编排快照和界面缓存，不把过期缓存当成任务已领取或已通过的证据。

### 5.3 安装和修改可重复执行

`principle-make-operations-idempotent` 要求安装 OpenRig、更新凭据、导入 Prompt 和重试节点都能安全重复。磁盘更新使用锁、临时目录、校验、提交标记和原子替换。API 写操作使用幂等键。节点重试生成新 attempt，不重复消费同一回执。

### 5.4 普通用户只面对结果

`principle-experience-first` 要求首次启动向导以“是否已经能成功发出一轮模型请求”为目标，而不是先让用户理解 Node、PATH、tmux 和 daemon 参数。普通发行版自带必要组件。需要开发工具时，再在诊断页显示高级细节。

### 5.5 把诊断和兼容检查做成工具

`principle-build-the-lever` 要求安装器、支持流程、CI 和 UI 共用同一套命令，例如 `openrigweb doctor --json`、`openrigweb config validate`、`openrigweb model test --agent <id>`。这些命令重复调用不会改变业务状态，也不会泄露密钥。

### 5.6 每个阶段以真实行为结束

`principle-sequence-verifiable-units` 要求每阶段交付一个可执行结果和可重复验收条件。只完成表结构、接口或页面骨架不算阶段完成。

## 6. 目标架构

```mermaid
flowchart LR
  UI[桌面 UI / 浏览器] --> API[OpenRigWeb 服务]
  API --> CFG[Agent / Prompt / Workflow 文件]
  API --> PROV[Provider 注册表与模型目录]
  API --> SEC[凭据代理与系统密钥库]
  API --> SNAP[不可变运行快照]
  SNAP --> WF[DAG 调度器]
  WF --> WS[工作区与 worktree 管理]
  WF --> RT[运行时适配器]
  RT --> LAUNCH[启动包装器]
  LAUNCH --> SEC
  LAUNCH --> OR[OpenRig Seat 与运行时]
  OR --> QUEUE[OpenRig 队列 / 会话 / 回执]
  WF --> ART[产物验证器]
  QUEUE --> WF
  ART --> UI
  INST[安装管理器与 doctor] --> OR
  INST --> API
```

### 6.1 组件职责

| 组件 | 负责 | 不负责 |
| --- | --- | --- |
| `PlatformPaths` | 按平台计算数据、配置、缓存、日志和运行时目录 | 判断业务是否可运行 |
| `InstallManager` | 发现、安装、更新和修复 OpenRig 及固定依赖 | 登录用户的模型账号 |
| `Diagnostics` | 分层检查安装、daemon、认证、供应商和权限 | 自动绕过认证或付费确认 |
| `ProviderRegistry` | 协议、Base URL、模型目录和连接测试 | 把密钥放进项目配置 |
| `CredentialBroker` | 存取系统密钥、向启动包装器短时发放凭据 | 向浏览器或日志返回值 |
| `ModelCatalog` | 规范供应商模型列表、缓存和手工模型 | 承诺目录发现覆盖所有供应商 |
| `AgentRegistry` | 读取 Agent 定义、Prompt 和权限 | 在运行中热修改已有快照 |
| `WorkflowCompiler` | 校验 DAG、输入输出契约和资源限制 | 猜测隐式依赖 |
| `RunController` | 快照、准备、派发、重试、取消和人工批准 | 取代 OpenRig 队列 |
| `WorkspaceManager` | 分支、worktree、合并和清理 | 直接删除用户未提交修改 |
| `ArtifactVerifier` | 按 schema 和命令证据验证产物 | 相信 Agent 自报 PASS |
| `OpenRigAdapter` | 把领域对象转换为原生 Rig 和队列操作 | 复制原生回执作为另一套权威数据 |
| `RuntimeAdapter` | 生成运行时配置、模型参数和启动包装 | 假设所有兼容协议完全相同 |

## 7. 平台层与数据目录

### 7.1 单一 `PlatformPaths`

功能层不得直接拼接 `homedir()`、`process.platform` 或反斜杠。`PlatformPaths` 接收平台、用户主目录、显式覆盖和产品环境变量，输出有名称的绝对路径。

| 用途 | macOS | Linux | Windows |
| --- | --- | --- | --- |
| 用户数据 | `~/Library/Application Support/OpenRigWeb/data` | `${XDG_DATA_HOME:-~/.local/share}/openrigweb` | `%LOCALAPPDATA%\OpenRigWeb\data` |
| 用户配置 | `~/Library/Application Support/OpenRigWeb/config` | `${XDG_CONFIG_HOME:-~/.config}/openrigweb` | `%APPDATA%\OpenRigWeb\config` |
| 缓存 | `~/Library/Caches/OpenRigWeb` | `${XDG_CACHE_HOME:-~/.cache}/openrigweb` | `%LOCALAPPDATA%\OpenRigWeb\cache` |
| 日志 | `~/Library/Logs/OpenRigWeb` | `${XDG_STATE_HOME:-~/.local/state}/openrigweb/logs` | `%LOCALAPPDATA%\OpenRigWeb\logs` |
| 应用私有工具 | `~/Library/Application Support/OpenRigWeb/tools` | 数据目录下的 `tools` | `%LOCALAPPDATA%\OpenRigWeb\tools` |
| 临时下载 | 数据目录旁的 `tmp` 或系统临时目录 | 系统临时目录 | 系统临时目录 |

应用继续支持显式环境变量覆盖。规范化后在边界统一处理大小写、符号链接、相对路径和尾部分隔符。`RIGWEB_ROOTS` 使用 `path.delimiter` 分隔，并保留一个可读的路径列表 API，不能把平台分隔符暴露给 Web UI。

OpenRig 自身的 `OPENRIG_HOME` 仍由用户或 OpenRig 决定。OpenRigWeb 不因为迁移自己的数据就移动 `~/.openrig`。首次创建 OpenRigWeb 目录时可记录现有 OpenRig 路径，但安装管理器不能静默接管外部实例。

### 7.2 macOS 产品形态

普通用户安装签名并公证的 `OpenRigWeb.app`，分发介质为 DMG。应用包含前端静态资源、Node 服务端、固定 Node 运行时、OpenRig CLI、tmux 和启动帮助程序。依赖放在应用私有运行时目录，按 CPU 架构选择，不调用用户全局 Node。

发布目标为 Apple Silicon 和 Intel。首轮真实验收基线是当前 arm64 机器，x64 必须在独立 macOS 运行器或虚拟机上完成同样的安装和模型请求测试。

应用首次启动执行：

1. 创建平台目录并验证写入权限。
2. 从共享清单确认 OpenRig 版本和架构。
3. 启动只监听 loopback 的 OpenRig daemon。
4. 显示可安装、已安装、待认证的运行时。
5. 引导用户配置第一个供应商并测试模型。
6. 创建或导入一个示例 Agent，渲染 Prompt 后允许用户修改。
7. 运行一条测试工作流，验证真实回执和产物。

卸载分为“移除应用和受管工具”与“同时删除用户项目和供应商配置”。默认保留数据，并明确列出将删除的目录。删除使用可恢复的移入废纸篓或显式确认，不执行宽泛递归删除。

## 8. OpenRig 自动安装与诊断

### 8.1 单一版本清单

新增一个受版本控制的运行时清单，记录 OpenRig、Node、tmux 和原生模块的最低版本、目标平台、架构、下载位置、校验值及许可文本。构建、安装脚本、关于页和更新检查读取同一清单，删除 `scripts/start.sh` 与文档中的重复版本号。

安装记录保存实际可执行文件、版本、CPU 架构、来源、安装修订和校验结果。只读取包名或 PATH 名称不算完成检测。

### 8.2 查找顺序

1. 用户显式配置且通过校验的绝对路径。
2. OpenRigWeb 托管的已提交安装。
3. 外部 `PATH` 中的可执行文件。

每个候选必须输出真实路径和版本。架构不匹配、不能执行或版本不满足最低要求的候选标记为不可用。外部安装不应被自动覆盖。用户可以从 UI 明确选择“改为托管安装”。

### 8.3 原子安装协议

安装操作使用平台文件锁，锁内重新检查目标状态，避免两个窗口同时安装。

1. 解析清单并选定目标平台与架构。
2. 在唯一临时目录下载组件，限制大小和重定向来源。
3. 验证校验值，签名发行物还验证平台签名。
4. 在临时目录解包并执行版本命令和最小启动检查。
5. 写入一个包含清单哈希和完成标记的新修订目录。
6. 原子更新 `current` 指针或平台等价物。
7. 持久化安装记录并清理失败临时目录。

中断后，旧修订仍可使用。下次启动删除无完成标记的临时内容。降级必须由用户选择版本触发，不因网络上出现旧版本自动发生。

### 8.4 分层诊断

`doctor` 返回每项检查的 `ok`、`warning`、`blocked` 或 `unknown`，并包含修复动作标识。诊断不自动执行有副作用的修复。

| 层 | 检查 | 典型错误 |
| --- | --- | --- |
| 平台 | 系统版本、架构、可写目录、磁盘空间 | 目录只读、空间不足 |
| 安装 | 可执行文件、真实版本、清单匹配、来源 | PATH 中是另一版本 |
| daemon | 进程、发现记录、端口、仅 loopback 监听 | 端口被占用、版本不匹配 |
| Agent 运行时 | 可执行文件、配置目录、登录状态 | 未登录、配置目录不属于该 Agent |
| 工具 | tmux、Git、运行时所需外部工具 | 缺少 tmux 或 Git |
| 供应商 | DNS、TLS、认证、协议和指定模型 | 401、429、端点不是兼容协议 |
| 权限 | 项目根、Git 仓库、worktree 可写 | 无权限、目录不是独立仓库 |

“已登录”检查不能只看退出码。它必须由运行时适配器读取该实例专属的状态文件或执行不会产生模型费用的状态命令。最终就绪仍以一次最小真实请求为准。

### 8.5 修复动作

修复只执行明确、可逆且有对应动作 ID 的操作，例如重建 OpenRigWeb 的运行时目录、重启自己启动的 daemon、刷新模型缓存、清理失败安装临时目录。不得杀死未知进程、覆盖用户配置、清除登录状态或删除项目。修复完成后重新运行相关检查。

## 9. 供应商、凭据与模型目录

### 9.1 Provider 领域对象

`Provider` 是本机用户的连接配置。它不放入 Git 项目文件。项目 Agent 只保存稳定的 `providerId` 引用，共享仓库在另一台机器运行时由用户把该引用映射到本机供应商。

```ts
interface Provider {
  id: string
  displayName: string
  protocol: 'openai-compatible' | 'anthropic-compatible'
  baseUrl: string
  credentialRef: string
  catalogAdapter: string
  customHeadersRef?: string
  revision: string
}
```

Base URL 在保存前解析和规范化。只接受 `https:`，以及用户明确允许的 `http:`。明文 HTTP 到非 loopback 地址显示风险并要求确认。重定向到不同源时丢弃认证头，不能把 API Key 转发给重定向目标。

自定义请求头可能含租户标识，也可能是密钥。凡是秘密都进入凭据库，普通字段才显示在 UI。首版不提供任意 JavaScript 请求转换器。

### 9.2 系统凭据库

macOS 使用 Keychain，Windows 使用 Credential Manager，Linux 优先使用 Secret Service。无法提供系统密钥库的无桌面 Linux 环境可以显式启用权限为 `0600` 的本地文件存储，并在 UI 和 `doctor` 中标为较弱保护。SQLite、项目配置、导出包、浏览器存储、运行快照和历史日志都不能保存密钥值。

浏览器只提交新密钥、删除请求或引用 ID。服务端后续读取供应商时返回“已配置”、掩码、最后验证时间和凭据修订，不返回完整值。

### 9.3 不把密钥写进 OpenRig 配置

将 API Key 放入 Rig 成员的 `env` 字段可能被 OpenRig 持久化到自身状态，也会出现在状态导出中。目标实现使用签名并随应用发布的启动包装器。

1. OpenRig 只保存非秘密字段：运行时、模型、推理等级、独立配置目录和包装器路径。
2. Seat 启动时，包装器向本机 `CredentialBroker` 请求该 Agent 与运行所需的凭据。
3. Broker 验证本机调用身份、运行租约和凭据引用，只在内存中返回所需密钥。
4. 包装器把密钥放入即将启动的运行时子进程环境，再执行标准运行时入口。
5. 租约到期、运行取消或进程退出后撤销租约。

运行重启时如果凭据修订已经改变，而旧密钥没有可用租约，运行进入 `blocked/credential_changed`。新产品不为了恢复旧运行而长期保留密钥副本。包装器能否成为 OpenRig 启动的最外层、环境是否被完整传递，必须列为原型门槛。

### 9.4 模型发现

`ProviderAdapter.listModels()` 是可选能力。每个协议适配器负责请求路径、认证头、分页、响应形状、错误格式和限流信息。OpenAI-compatible 常见的 `/models` 路径只是适配细节，不进入领域层。

模型目录规范化为：

```ts
interface ModelDescriptor {
  id: string
  displayName?: string
  contextWindow?: number
  maxOutputTokens?: number
  capabilities?: string[]
  source: 'provider' | 'manual'
  fetchedAt?: string
  providerRevision: string
}
```

未知字段保留为带版本的原始元数据供诊断，不直接决定兼容性。供应商返回的模型名可能重复、带前缀或缺少能力信息。规范化和去重规则必须可测试。

手工模型 ID 始终可用。目录接口 404、协议差异或供应商关闭列表功能时，用户仍可以输入自己付费模型的确切 ID，再执行指定模型的最小请求测试。

缓存键至少包含供应商 ID、协议、规范化 Base URL、适配器版本和供应商配置修订，不包含 API Key。Base URL 或适配器变化后旧目录失效。过期目录可以用于显示，但不能作为请求一定成功的证据。

### 9.5 连接测试和错误分类

测试分两步。第一步请求模型目录或供应商定义的无费用元数据接口。第二步仅在用户点击“测试模型”时发送一条带有严格输出上限的最小请求。

结果必须区分：

- URL 无效或 scheme 不允许。
- DNS 失败。
- TLS 证书或协议失败。
- 认证失败。
- 账号无模型权限。
- 限流及服务端可解析的重试时间。
- 响应不是所声明协议。
- 目录可用但指定模型不存在。
- 模型存在但不接受当前推理等级或请求参数。
- 超时导致结果未知。

目录查询属于可安全重试的 GET 请求。模型生成请求只有在适配器能证明请求没有到达模型时才自动重试；超时不能直接判为未计费。

## 10. Agent 与 Prompt

### 10.1 文件是用户可编辑配置的事实来源

项目配置放在 `.openrigweb/`，不沿用当前用于任务证据的 `.rigweb/`。全局 Agent 模板放在 OpenRigWeb 配置目录。SQLite 保存索引、缓存和运行状态，不取代用户文件。

```text
.openrigweb/
  project.yaml
  agents/
    api-reviewer.yaml
    api-reviewer.md
  schemas/
    review-input.schema.json
    review-output.schema.json
  workflows/
    change-review.yaml
  prompts/
    shared/security-checklist.md
```

UI 编辑 YAML 和 Markdown 时使用原子写入。项目配置可以由 Git 审查。每次启动运行先重新读取文件并计算内容哈希，再保存到不可变快照。正在运行的节点不因磁盘文件变化而改变。

### 10.2 Agent 定义

```yaml
apiVersion: openrigweb/v1
kind: Agent
id: api-reviewer
displayName: API 评审者
runtime:
  id: codex
  profile: isolated
model:
  providerId: company-relay
  modelId: gpt-6-astra
  effort: high
prompt:
  file: agents/api-reviewer.md
permissions:
  workspace: read-only
  tools: [git-read, test-read]
io:
  inputSchema: schemas/review-input.schema.json
  outputSchema: schemas/review-output.schema.json
limits:
  timeoutSeconds: 900
  maxAttempts: 2
```

字段约束如下。

- `id` 在作用域内稳定，显示名可以修改。
- `runtime.id` 选择已安装适配器，不把内部进程名散落在 Prompt 中。
- `model` 必填。解析后形成该 Agent 的默认模型绑定。
- `permissions.workspace` 决定只读共享还是创建独立 worktree。
- 输入和输出 schema 是可验证协议，不以自由文本“请输出 JSON”代替。
- 限额与重试属于 Agent 和节点策略，不能只写在 Prompt 里。

`displayName` 可以叫“负责人”“安全评审”等，但调度器只认 ID、依赖和契约。

### 10.3 Prompt 与模板

Prompt 正文使用 Markdown。变量在受支持的小型模板语法中显式声明，例如 `{{ task.title }}`。不执行任意代码，不访问环境变量，不允许从文件系统读入未声明文件。

渲染器只提供白名单上下文：任务输入、依赖产物、项目约定、批准意见和限额。API Key、其他 Agent 的模型凭据和未选择的对话历史不在上下文中。大产物通过契约引用或摘要传递，不能无界拼接。

UI 同时显示四个视图：

1. 用户正在编辑的 Markdown 原文。
2. 模板变量列表及当前示例值。
3. 一个具体输入下的最终渲染文本。
4. 来源文件、包含的共享片段、内容哈希和最近一次修改。

预览与运行调用同一渲染器。运行记录保存实际渲染结果或等价内容寻址对象。Prompt 中的指令不能改变工具权限、模型绑定或工作区边界。

## 11. 每个 Agent 的模型解析

Agent 编辑页加载供应商列表。选择供应商后显示该供应商缓存的模型目录，也允许搜索和手工输入模型 ID。模型行展示来源、最后发现时间和已知兼容状态。用户选择推理等级；适配器不支持的等级不显示为有效选项。

解析顺序固定为：节点显式覆盖、Agent 默认绑定、运行时适配器校验。没有全局 `currentModel`。批量修改只创建新配置修订，不改变正在运行的任务。

保存配置时可以进行静态校验，例如供应商存在、模型 ID 非空、运行时支持该参数。真正可用性由“测试此 Agent 模型”验证。目录中不存在但手工填写的模型允许保存为“未验证”，启动前必须明确选择继续测试或完成测试。

运行快照包含运行、Agent 和节点的解析结果，以及供应商协议、Base URL、模型 ID、推理等级、运行时适配器版本和凭据引用修订。快照不包含密钥值。模型目录结果只用于记录当时的发现证据，模型存在与否最终仍以供应商响应为准。

## 12. 可配置工作流

### 12.1 工作流定义

工作流是显式 DAG。节点声明负责人、依赖、运行条件、输入来源、输出 schema、工作区模式和批准策略。边只能来自声明的依赖，不从 Prompt 关键词猜测。

```yaml
apiVersion: openrigweb/v1
kind: Workflow
id: change-review
nodes:
  - id: plan
    agent: planner
    outputs: [implementation-plan]
  - id: api
    agent: backend-builder
    dependsOn: [plan]
    workspace: write
    outputs: [change-set, test-evidence]
  - id: web
    agent: frontend-builder
    dependsOn: [plan]
    workspace: write
    outputs: [change-set, test-evidence]
  - id: verify
    agent: verifier
    dependsOn: [api, web]
    workspace: read-only
    outputs: [verification-report]
  - id: review
    agent: reviewer
    dependsOn: [api, web]
    workspace: read-only
    outputs: [review-report]
  - id: integrate
    agent: integrator
    dependsOn: [api, web, verify, review]
    when: verification-passed
    workspace: integrate
    outputs: [integrated-commit]
```

编译器在提交运行前检查：ID 唯一、依赖存在、图无环、输入输出 schema 可解析、Agent 存在、模型绑定可解析、权限足够、并行写入目标可隔离、批准条件有处理者。

### 12.2 调度语义

节点状态由控制器计算，不依赖 Agent 自行宣布“计划完成”。一次派发包含稳定 `runId`、`nodeId` 和 `attemptId`。重复轮询只在同一 attempt 上查回执。

1. 创建不可变运行快照。
2. 为可运行节点准备 workspace 和运行时配置。
3. 通过 OpenRig 创建或复用所需 Seat，再用幂等任务 ID 派发。
4. 观察 OpenRig 队列、会话、结果和回执。
5. 回执到达且 attempt 被接受后，读取声明产物。
6. 按 schema、Git 提交、命令退出码和可重复证据验证产物。
7. 只有验证通过才满足依赖并解锁后继节点。
8. 失败按节点策略产生新 attempt。批准、修复或取消也记录为显式事件。

OpenRig 显示任务完成但 schema 不合法时，节点是“执行完成，验收失败”。它需要修复或人工处理，不能因为原生状态是 completed 就推进集成。

### 12.3 产物协议

产物放在 `.openrigweb/runs/<runId>/<nodeId>/<attemptId>/`。原始 Agent 输出可以作为资料保存，但控制器读取结构化 manifest 和明确列出的文件或 Git 提交。manifest 使用固定的字段集合和大小上限，并且必须是受控目录内的普通文件。控制器核对 `runId`、`nodeId`、`attemptId`、提交编号和产物清单。文件产物必须存在于该提交的 Git tree 中，类型必须是普通文件，SHA-256 必须与 manifest 一致。写入节点还必须产生不同于冻结基线的新提交，且该提交以基线为祖先。

验证器只复验冻结基线 `package.json` 声明的 `check`、`test` 和 `build`。命令解析不经过 shell，并受超时和输出大小限制。Agent 报告 `PASS` 只能作为待审查资料。Git、manifest、文件哈希和命令验证全部通过后，节点才会被接受并解锁依赖节点。

## 13. 工作区与并发隔离

每个写入节点从运行开始时固定的 Git 提交创建独立分支和 worktree。worktree 位于启动时解析为 canonical path 的受管存储根内，路径包含运行、节点和 attempt ID。Agent 的工作目录只指向自己的 worktree。准备 attempt 时，控制器拒绝受控根之外的路径、符号链接 checkout 和路径身份变化。原项目未提交的变更不进入隔离分支，启动前显示这些变更并说明它们不会包含在任务中。

只读验证节点可以共享某个已验证提交。集成节点读取各写入节点的已验收提交，在自己的 worktree 中合并。控制器先用 `merge --abort` 清理失败的合并，再记录冲突路径并把节点置为 blocked。该 worktree 保持干净，HEAD 和 `MERGE_HEAD` 能证明没有遗留未完成合并。后继节点不会在冲突解决前启动。

Attempt、任务 ID、worktree、branch 和产物路径在派发前固定。队列创建响应丢失时，恢复过程复用这些身份，不重复创建 qitem，也不重新启动 Seat。重试会创建新的 Attempt、worktree、branch 和 qitem，同时保留旧 manifest、验收和集成记录。集成结果先写入 SQLite，再启动集成 Seat；服务重启后读取已有结果，不会再次合并。

运行结束默认保留分支和提交，便于审查。release 只移除干净的 worktree，保留 branch 和 commit。脏 worktree 会拒绝 release，目录和未提交修改保持不变。原项目中的 worktree 登记不受这次清理影响。

并发上限分三层：全局、供应商和 Agent。调度器同时遵守 OpenRig Seat 容量、节点声明和速率限制。限流只推迟派发或按策略重试，不自动把任务改发给另一模型。

## 14. 数据与配置边界

### 14.1 文件、SQLite 与 OpenRig 的职责

| 数据 | 事实来源 | 原因 |
| --- | --- | --- |
| Agent、Prompt、工作流定义 | 项目或用户配置目录中的文件 | 可读、可审查、可由 Git 管理 |
| 供应商非秘密设置 | 本机 SQLite | 属于机器和用户，不属于仓库 |
| API Key 和秘密请求头 | 系统凭据库 | 不进入普通数据库和导出 |
| 模型目录缓存 | SQLite 或缓存文件 | 可失效、可重建、含供应商原始元数据 |
| 运行快照、attempt、批准和缓存 | OpenRigWeb SQLite | 属于编排状态，需要事务和迁移 |
| Seat、队列、Session、原生回执 | OpenRig | 已有原生生命周期，不能重复定义 |
| 构建与测试产物 | 指定 worktree 和运行产物目录 | 可重现、可计算哈希、可独立验证 |

### 14.2 建议数据模型

核心表包括：

- `schema_migrations` 和 `settings`：数据库版本与非秘密本机设置。
- `providers`、`provider_revisions`、`credential_records`：连接配置与凭据元数据。
- `model_catalog`、`model_catalog_observations`：可失效的目录缓存。
- `agent_index`、`prompt_index`、`workflow_index`：文件内容的哈希索引，不是权威副本。
- `runs`、`run_snapshots`、`run_model_bindings`：不可变运行输入和解析结果。
- `node_attempts`、`approval_requests`、`dispatch_records`：调度和幂等记录。
- `artifacts`、`verification_results`、`workspace_leases`：验证证据与资源占用。

所有记录带创建、更新时间和修订。状态转换使用事务。数据库只允许一个产品实例写入，应用锁包含用户数据根和实例 ID。迁移先备份不可恢复结构变更所需的最小数据，再从临时数据库提交。

## 15. API 设计

保留当前仅监听 loopback、校验 Host、Origin、CSRF 会话和脱敏错误的基础。新增 API 使用结构化错误码和字段路径，不能把供应商原始响应直接回传给 UI。

### 15.1 系统与安装

- `GET /api/system/status`：平台、版本、数据目录摘要和安装状态。
- `GET /api/diagnostics`：分层诊断，不包含环境变量完整值和密钥。
- `POST /api/diagnostics/:id/repair`：执行白名单修复动作。
- `POST /api/openrig/install`、`POST /api/openrig/activate`：安装或选择已知版本。
- `POST /api/openrig/daemon/ensure`：确保 OpenRigWeb 管理的 daemon 可用。

### 15.2 供应商与模型

- `GET /api/providers`、`POST /api/providers`、`PATCH /api/providers/:id`。
- `PUT /api/providers/:id/credential`、`DELETE /api/providers/:id/credential`。写入请求完成后不回显密钥。
- `POST /api/providers/:id/test`：区分元数据连接和最小模型请求。
- `POST /api/providers/:id/models/refresh`：刷新目录。
- `GET /api/providers/:id/models?query=`：返回规范化目录和来源。
- `POST /api/providers/:id/models`：添加手工模型 ID；不把手工模型伪装成供应商返回。

### 15.3 Agent、Prompt 与工作流

- `GET /api/agents`、`POST /api/agents`、`PATCH /api/agents/:id`、`DELETE /api/agents/:id`。
- `POST /api/prompts/render`：给定 Agent、版本和示例输入返回渲染结果与哈希。
- `POST /api/agents/:id/test-model`：验证该 Agent 的实际模型和运行时组合。
- `GET /api/workflows`、`POST /api/workflows/validate`、`POST /api/workflows`。
- 所有修改带 `If-Match` 或显式修订，冲突时返回当前修订，不覆盖别人刚保存的文件。

### 15.4 运行

- `POST /api/projects/:id/runs`：创建草稿或启动运行，返回快照摘要。
- `GET /api/runs/:id`、`GET /api/runs/:id/graph`：运行和节点状态。
- `POST /api/runs/:id/actions`：批准、拒绝、暂停、取消、重试和补充说明。
- `GET /api/runs/:id/attempts/:attemptId`：原生回执、日志引用、产物和验证结果。

所有产生副作用的请求接收 `Idempotency-Key`。重复提交同一个键和同一请求摘要返回原结果；相同键配合不同正文返回冲突。取消表示停止后续派发，UI 必须继续显示已提交进程和可能产生的费用，直到原生状态确认。

## 16. 用户界面

### 16.1 首次启动

首次启动只有一个主要目标，让用户完成第一轮可信运行。向导每一步显示可验证结果和下一步，不要求用户先打开日志。

1. 检测或安装 OpenRig，显示真实版本和路径摘要。
2. 启动 daemon，显示监听范围和状态。
3. 选择一个已安装运行时，指导用户在交互编辑器完成认证。
4. 填写供应商名称、协议、Base URL 和密钥，完成连接测试。
5. 刷新模型列表，选择模型并发送带输出上限的最小请求。
6. 显示一个可编辑的示例 Agent Prompt 和最终预览。
7. 在隔离测试项目运行最小工作流并验证产物。

### 16.2 日常界面

设置页分别显示供应商、凭据状态、模型目录和运行时兼容矩阵。模型目录的“供应商提供”“手工添加”“上次发现”“测试失败”有不同样式和原因，不能只显示一个绿色圆点。

Agent 编辑页左侧编辑 Agent 字段和模型，右侧编辑 Markdown 并预览。切换模型显示当前供应商和适配器是否支持该组合。项目文件被外部修改后显示差异，用户可以重新载入或保留本地修订，不用静默覆盖。

工作流画布展示节点、依赖和当前状态。画布只是同一 DAG 文件的另一个视图，不能维护独立隐藏边。运行页把“OpenRig 已执行”“产物已验证”“等待批准”分开显示。费用或 token 缺失时显示未知，不能显示为零。

## 17. 安全与隐私

### 17.1 本机边界

服务只监听 `127.0.0.1` 或 `::1`，保留 Host、Origin 和 CSRF 校验。桌面 WebView 使用每次启动的随机端口和会话。浏览器扩展、其他本地进程和同用户恶意程序不在这项校验的完全防护范围内，因此仍使用系统密钥库、最小权限和短时凭据租约。

日志默认隐藏 Authorization、常见密钥字段、Cookie 和查询参数中的凭据。访问日志不记录供应商请求正文。诊断导出包含版本、状态和脱敏错误，不包含环境变量全量快照。

### 17.2 供应商和运行时

下载只接受清单列出的 HTTPS 来源和校验值。运行时配置写入专用目录，文件权限最小化。启动包装器只处理已登记运行和凭据引用，不接受浏览器传入任意命令。

模型端点由用户配置，因此不能简单用“只允许公网域名”阻止企业内网网关。默认阻止无关 `file:`、`data:` 和非 HTTP scheme。跨源重定向不转发认证。错误信息可以显示主机名，不能附带 URL 中的用户名或密钥。

### 17.3 Prompt 与工具

Agent 可能受到依赖文件或网页内容中的 Prompt Injection，因此权限不能由 Prompt 决定。只读、写入、集成和可执行验证命令是控制器配置。外部内容进入上下文时标出来源和边界。模型请求的高风险操作进入人工批准，不因为前一个 Agent 写了“已获准”就通过。

## 18. 运行时适配器

适配器接口把 Agent 模型绑定转为 OpenRig 能执行的配置，同时把运行时就绪和错误转换为领域状态。

```ts
interface RuntimeAdapter {
  id: string
  validateModel(binding: ResolvedModelBinding): ValidationResult
  prepareProfile(input: ProfileInput): RuntimeProfile
  buildSeat(input: SeatInput): SeatRuntimeSpec
  inspectReadiness(profile: RuntimeProfile): Promise<Readiness>
  classifyFailure(result: NativeResult): RuntimeFailure
}
```

`buildSeat` 只返回非秘密字段。`RuntimeProfile` 包含独立 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 或 `PI_CODING_AGENT_DIR`、模型参数、能力开关和启动包装器。适配器版本进入运行快照。

首批实现目标是 Codex、Claude Code 和 Pi。Terminal 是可手工操作的执行环境，不作为自主模型 Agent。每个运行时必须有本地假端点测试和真实中转站认证，覆盖普通响应、流式响应、401、429、超时、取消、重启和多个 Agent 并发。

组合状态为 `verified`、`experimental`、`unsupported` 和 `unknown`。`verified` 需要当前适配器版本的自动化验收记录。`unsupported` 在 Agent 保存或运行启动时阻止。`unknown` 可以用于开发模式，但普通发行版必须明确告知尚未验证，不能默认宣称为成功。

## 19. 从现有实现迁移

### 19.1 配置和运行兼容

现有 `compact` 和 `fullstack` 被转换为两个内置工作流，六个 `Phase` 被转换为节点和依赖。内置 Prompt 拆成 Markdown 文件，行为由当前测试锁定。新调度器只接受新格式。

`development.sqlite` 中的旧运行保留原 schema 供只读查看、取消和审查。迁移不把正在运行的旧记录强行转换成 DAG。新运行写入新表和新状态机。项目绑定和 OpenRig Rig 标识不回写到不兼容结构。

当前 `.rigweb/<step>.json` 证据只作为旧运行资料读取。新运行使用 `.openrigweb/runs/`。迁移前后都不能删除原工作树或 OpenRig 数据。

### 19.2 删除旧路径的顺序

先让设置、CLI、安装和运行快照都调用 `PlatformPaths`，再删除硬编码默认目录。先让模板注册表覆盖所有六种角色和内置团队，再删除 `Role`、`Phase` 类型和 `switch`。先让新调度器通过真实 Terminal 和模型冒烟，再停止创建旧运行。最后删除只服务旧结构的 API、UI 文案和启动脚本逻辑。

搜索路径分隔符列表、硬编码 OpenRig 版本、`compact`、`fullstack` 和 `Phase` 作为迁移检查项。不要保留两条都能写新运行的长期实现。

## 20. 分阶段交付与验收

阶段按依赖排序。每阶段先加失败测试，再实现通过真实入口的行为，最后补充诊断输出。

### 阶段 0：行为基线和合同

冻结当前 Terminal 工作流的关键行为。为路径、安装状态、凭据不落盘、运行快照不可变和 OpenRig 回执映射写契约测试。建立启动包装器和自定义中转站的最小技术验证。

**完成条件：** 当前自动化测试有基线；每个高风险适配器有可执行的技术验证，不以文档推测代替。

### 阶段 1：跨平台路径和 CLI

引入 `PlatformPaths`、平台分隔符、显式覆盖和配置迁移。清理服务入口、安装脚本和 README 中的硬编码目录。

**完成条件：** 三平台路径单测通过；Windows 含盘符和空格的 PATH 可解析；macOS 建立数据目录并保留旧数据；项目根和 OpenRig 根不会因迁移被移动。

### 阶段 2：OpenRig 安装管理与 doctor

实现单一运行时清单、查找优先级、锁、下载校验、原子安装、daemon 状态和分层诊断。开发环境的安装脚本调用同一库。

**完成条件：** 在已装外部 OpenRig、未安装、损坏安装、同时启动两个安装和中断下载五种情形中得到确定结果；重复执行不产生第二个有效修订；不会覆盖外部安装。

### 阶段 3：Provider、凭据和模型目录

实现协议适配器、系统密钥库、Credential Broker、模型规范化、缓存和连接测试。先用本地假服务验证认证、分页、限流和错误，再连接至少一个 OpenAI-compatible 和一个 Anthropic-compatible 中转站。

**完成条件：** 可从 UI 保存 Base URL、Key 和手工模型；能刷新目录并分类错误；数据库、日志、导出、浏览器响应和快照中找不到测试密钥；更换 Base URL 后旧缓存失效。

### 阶段 4：运行时模型注入认证

为 Codex、Claude Code 和 Pi 实现启动包装器与独立配置目录。验证真实请求确实到达所选供应商和模型。未通过的组合标记为不支持，不接入默认模型选择。

**完成条件：** 每个声称支持的运行时通过最小请求、流式响应、认证错误、429、取消和并发。两个 Agent 同时选择不同供应商和配置目录时，不串用密钥、模型、会话或缓存。OpenRig 状态和日志中没有 API Key。

### 阶段 5：Agent、Prompt 和运行快照

实现文件注册表、模型绑定、模板渲染、预览、修订冲突和不可变快照。将现有固定 Prompt 导入为可见文件。

**完成条件：** 用户可创建两个模型不同的 Agent；原始 Markdown、变量和最终渲染一致；运行开始后修改 Prompt、模型或供应商只影响新运行；无效 schema 在启动前指出字段。

### 阶段 6：通用 DAG 调度

把团队和阶段分支替换为 DAG 编译器、依赖调度、条件、批准、重试和 OpenRig 回执映射。导入当前两种团队和六阶段为内置模板。

**完成条件：** 串行、分叉、汇合、跳过、失败重试和人工拒绝都由同一调度器完成；没有新增角色枚举；旧运行仍可查看；取消不会误报已派发进程停止。

### 阶段 7：worktree 隔离和产物验证

**状态：** 已交付源码与自动化测试。

实现每个写入节点的分支与 worktree、只读共享、集成合并、产物 schema 和命令证据验证。

**完成条件：** 两个 Builder 同时修改同一文件不会相互覆盖；各自提交可审查；冲突进入集成阻塞；Agent 写 PASS 但证据缺失时不能解锁后继；清理不会丢失未合并提交。

**验收结果：** 真实 Git 与 SQLite 集成测试覆盖并行写入、冻结基线、自动集成和持久化恢复。测试还覆盖缺 manifest、错误提交、非基线后代、写节点无新提交、冲突清理、队列响应丢失、重试身份隔离、外部删除 worktree 后重建、脏目录保护、干净 release、符号链接逃逸和持久化集成不重复合并。

### 阶段 8：macOS 应用与发行

**状态：** 待交付。

打包前端、服务端、托管运行时和帮助程序。实现签名、公证、首次启动、应用更新、卸载和安全文件访问。安装包不调用用户 Node、npm 或全局 tmux。

**完成条件：** 在干净的 Apple Silicon 和 Intel macOS 环境安装签名包，首次向导完成 OpenRig、认证、供应商、模型请求和测试工作流。系统重启后可恢复，升级保留数据，卸载默认不删除项目。

### 阶段 9：迁移清理

**状态：** 待交付。

把仍引用旧结构的 API、UI、脚本和文档迁移到新边界，停止新产品创建旧运行，删除无用分支和重复版本清单。

**完成条件：** 新运行只走一个调度器；代码检索不再有活跃的固定团队和阶段分支；历史运行仍能打开；旧安装和配置有明确迁移结果。

### 阶段 1 到 7 的实际验证

2026-12-19 在当前 macOS 机器上执行以下命令。

| 命令 | 结果 |
| --- | --- |
| `npx tsx --test tests/workflow-git-integration.test.ts` | 11/11 通过 |
| `npm run check -- --pretty false` | 退出码 0，无 TypeScript 错误 |
| `npm test` | 233/233 通过 |
| `npm run build` | 退出码 0，前端、服务端和运行时包装器构建成功 |

这些结果证明阶段 1 到 7 的本地自动化验收。它们不证明真实中转站认证、签名和公证、干净机器安装或独立 Intel macOS 主机兼容性。

## 21. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| OpenRig 启动包装器语义与假设不同 | 无法在不持久化密钥的情况下注入凭据 | 阶段 0 做真实进程门槛；不行则向 OpenRig 增加受支持的凭据引用机制，不把 Key 写回配置 |
| “兼容协议”实际行为差异 | 模型发现成功但生成失败 | 协议适配器加最小生成请求；按运行时和协议记录认证矩阵 |
| OpenRig 版本升级改变 Seat 字段 | 模型选择失效 | 单一版本清单、适配器契约测试、升级前兼容检查和可回滚修订 |
| 凭据租约复杂度过高 | 启动失败或密钥驻留 | Broker 只支持必要操作，租约绑定运行和 attempt，短时有效并有撤销测试 |
| 工作流并行合并冲突 | 任务停在高价值人工步骤 | 小任务提交、显式集成节点、保留分支、结构化冲突 |
| Prompt 注入扩大工具权限 | 越权写文件或泄露资料 | Prompt 不决定权限；隔离目录、工具白名单、人工批准和日志脱敏 |
| 签名、公证和原生模块构建 | 用户无法安装或启动 | 分架构 CI、干净机器测试、固定 Node ABI、发布前 Gatekeeper 验证 |
| 迁移破坏历史运行 | 用户失去审计和任务控制 | 新旧 schema 并存读取，旧运行只读或取消，不在迁移中删除 OpenRig 数据 |
| 本地服务被网页调用 | 修改配置或触发模型费用 | loopback、Host/Origin/CSRF、幂等键、显式测试动作和最小 CORS |

## 22. 待原型验证清单

以下项目没有在本文中被当作既成事实。每项必须留下命令、版本、假端点或真实中转站结果，以及失败时的产品行为。

1. Codex 通过独立 `CODEX_HOME` 使用自定义供应商 Base URL、协议和短期凭据。
2. Claude Code 通过独立 `CLAUDE_CONFIG_DIR` 接受自定义网关和所选模型。
3. Pi 的 provider 配置与 OpenRig `--model provider/model` 保持一致。
4. OpenRig `launchWrapper` 位于标准运行时启动之前，并能把环境只传给该子进程。
5. 两个并发 Seat 使用不同供应商时，凭据、模型、历史和缓存完全隔离。
6. 供应商配置或 Key 修订后，新运行采用新绑定，旧运行在无旧租约时明确阻塞。
7. OpenAI-compatible 和 Anthropic-compatible 常用的模型目录、流式响应、限流和错误格式。
8. macOS 签名应用内运行 OpenRig、Node 原生模块、tmux 和 Credential Broker 的组合。
9. 应用升级和崩溃恢复不会留下半个安装、失效凭据或重复 daemon。
10. 真实 Codex、Claude Code 或 Pi Seat 在只读验证目录和写入 worktree 中看到正确提交。真实 Git 与 SQLite 集成测试已经覆盖控制器创建的分支、提交、基线、合并和恢复语义，真实运行时进程仍需端到端验收。
11. 取消、重试和 OpenRig 返回值丢失不会重复消费真实 Seat 回执。SQLite 与固定队列身份已有集成测试，真实中转站和 Seat 组合仍需端到端验收。

## 23. 完成定义

这项方案只有同时满足以下行为才算完成：

- 普通 macOS 用户不需要预装 Node、npm 或 tmux，就能安装并运行 OpenRigWeb。
- 用户能在应用内填写中转站 Base URL 和 API Key，获得模型列表，也可手工填写模型。
- 两个 Agent 可独立选择供应商、模型和推理等级，并用真实请求证明各自到达正确模型。
- Agent Prompt 是用户可读、可修改、可预览、受版本控制的文件。
- 用户可以组合和运行自己的多 Agent DAG，控制器按产物而非自报状态推进。
- 密钥不进入项目文件、SQLite、OpenRig 状态、日志、快照或浏览器响应。
- 安装、doctor、配置校验、模型测试、重试和修复可以重复执行。
- CC Switch 不存在时所有核心功能完整可用。

## 24. TokenEater 集成

### 24.1 目标

在现有工作流之上增加一条本地模型代理路径，把“减少 token”“修复工具配对”“按 Agent 分配模型”和“用量费用账本”落成可验证行为。

```text
Agent
→ localhost OpenAI-compatible proxy
→ 请求修复与上下文压缩
→ CredentialBroker/ProviderService
→ Provider
→ 归一化用量
→ 响应
→ Agent
→ 幂等 SQLite 用量与费用账本
```

代理只转发，不自行切换供应商。供应商和模型选择仍由运行开始前冻结的 `WorkflowNodeBinding` 决定；`ModelPlanner` 只生成选择，不访问网络。

### 24.2 已落地源码

| 模块 | 文件 | 职责 |
| --- | --- | --- |
| 协议类型 | `server/tokeneater/types.ts` | 用量状态、压缩指令、修复问题、模型规划和拒绝原因的领域模型 |
| 上下文压缩 | `server/tokeneater/context-compressor.ts` | 独立实现 `regex`、`load`、`save`，同时支持 Chat Completions 与 Responses input；保护系统提示词、最近消息、代码块、工具参数、媒体和最终回答，强制字典与长度上限 |
| 请求修复 | `server/tokeneater/request-repair.ts` | 修复 Chat Completions 与 Responses API 的工具调用/结果配对；合法 JSON 保留原始字节，Responses 只修复无效转义和控制字符 |
| 用量归一化 | `server/tokeneater/usage-normalizer.ts` | 解析 Chat JSON、Responses JSON 和 SSE 用量；未知不显示为零，估算不显示为真实 |
| 模型规划 | `server/tokeneater/model-planner.ts` | 确定性选择；显式 Provider、模型和 fallback 始终优先；保存结构化拒绝原因 |
| 用量账本 | `server/tokeneater/usage-ledger.ts` | 独立 SQLite 账本，按订阅键和请求编号幂等写入 |
| 本地代理 | `server/tokeneater/proxy.ts` | 独立 loopback 端口，独立请求体限制；注入上游凭据、修复请求、压缩上下文、捕获用量并写账本 |

Codex 适配器在 `RIGWEB_TOKEN_PROXY` 不为 `0` 时使用代理 Base URL；代理 URL 包含 `providerId`、`providerRevision` 和 `credentialRevision`，任何修订变化都会让旧租约立即失效。压缩指令通过 `RIGWEB_TOKEN_PROXY_COMPRESSION` 环境变量注入，格式为 TokenEater 指令数组。

### 24.3 按 Agent 的智能模型分配

Agent 定义新增可选字段：

```yaml
model:
  providerId: fallback-provider
  modelId: fallback-model
modelPolicy: auto
autoModel:
  capabilities: [coding, tool-use]
  contextLengthTokens: 64000
  maxOutputTokens: 8192
  budgetUsdPerRun: 0.5
  maxUsdPerRequest: 0.05
  preferFast: true
```

当 `modelPolicy: auto` 时，节点显式覆盖、创建运行时的 `nodeModels`、`agentModels` 仍然最优先；没有显式覆盖的节点由规划器从已配置且已填 Key 的供应商目录中确定性选择。规划器拒绝原因使用 discriminated union，分别表示缺少能力、上下文不足、输出不足、超预算和显式覆盖。

### 24.4 当前验证

| 命令 | 结果 |
| --- | --- |
| `npx tsx --test tests/tokeneater.test.ts` | 通过 |
| `npx tsx --test tests/token-proxy.test.ts` | 通过 |
| `npx tsx --test tests/usage-ledger.test.ts` | 通过 |
| `npm run check` | 退出码 0 |
| `npm test` | 全部通过 |
| `npm run build` | 退出码 0 |

本地代理对 `text/event-stream` 响应做受限流式透传并记录最终用量块，非流式响应仍受限缓冲。真实中转站上的取消、429 和并发仍按阶段 4 的“待原型验证”处理，需要真实 Key 和运行时才能完成认证。
