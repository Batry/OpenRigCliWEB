# OpenRigWeb

浏览器里的 OpenRig 本地控制台。Web 服务以当前系统用户身份运行，并调用同一用户环境中的 OpenRig CLI。目前可直接从源码在 macOS、Linux 和 WSL 中运行；Windows 原生应用入口和 macOS `.app` 尚未交付。

本仓库正在按[技术方案](docs/openrig-web-technical-plan.zh-CN.md)分阶段实现。阶段 1 到 7 的源码和自动化测试已经落地：跨平台路径与运行环境、OpenRig 安装管理和诊断、供应商与凭据管理、隔离运行时注入、可编辑的 Agent、Prompt 和工作流配置、带幂等、批准、重试和重启恢复的通用 DAG 调度，以及独立 worktree、集成合并和产物验收。设置页可以添加 OpenAI 或 Anthropic 兼容中转站、填写 Base URL 与 API Key、刷新模型列表、添加手工模型并测试连接；每个 Agent 和节点可以选择独立模型。真实中转站的认证矩阵仍需在提供可用 Key 后逐项验证。阶段 8 到 9 待交付，包括签名并公证的 macOS 应用、应用更新与卸载，以及旧结构迁移清理。

## 启动

在 macOS、Linux 或 WSL 的项目目录执行：

```sh
bash scripts/start.sh
```

也可以从 Windows 项目目录双击 `start.cmd`，或在 PowerShell 中执行 `./start.cmd`；该入口通过 WSL 启动同一套服务。打开 [本地控制台](http://localhost:4173)。保留这个窗口，按 Ctrl+C 可停止 Web 服务。已经运行的 Rig 和 OpenRig Daemon 会继续运行。

源码运行需要 Node.js 22.13 或更新版本、npm，以及供 AI Seat 使用的 tmux。启动脚本会安装缺少的项目依赖。若设置了 `RIG_BIN`，脚本尊重该显式路径；否则优先使用受管工具目录，再使用 PATH 中的原生 `rig`。只有找不到可用原生 CLI，或 PATH 中只有 WSL 挂载盘上的启动器时，脚本才会在平台工具目录安装 OpenRig。托管工具、运行数据和日志目录由同一个路径模块计算，具体位置见下方表格。在 WSL 内安装和构建项目依赖，避免在同一 `node_modules` 目录混用 Windows 与 Linux 原生模块。

## 第一个项目

1. 点击「新建项目」，输入项目名和当前系统上的工作目录。中文显示名默认生成英文目录名。OpenRig 0.7.32 启动时需要 ASCII 路径，允许空格。Rig 名使用小写英文字母、数字和连字符。默认允许 `~/projects`；WSL 中若存在 `/mnt/d/Project` 也会加入默认列表。表单中填写绝对路径，例如 macOS 的 `/Users/<name>/projects/My App`。
2. 选择 Terminal 进行本地终端测试。使用 AI 时先在当前系统配置相应运行环境。启动时会检测 `codex`、`claude` 和 `pi` 可执行文件。连接诊断页可查看 Codex 配置目录。
3. 「创建并启动」会按需初始化目录、启动 Daemon、创建单 Seat Rig 并核实绑定。非空普通目录会先展示拟补充的文件。选择「仅创建项目」可先准备工作区，稍后在详情页启动。
4. 已有 OpenRig 工作区选「登记已有项目」。登记后可绑定现有 Rig。首次绑定前可以修改目录。取消登记会保留工作目录、Rig 和任务。已停止的绑定 Rig 使用 `rig up <name> --existing --json` 恢复，恢复能力取决于 OpenRig 保留的快照。
5. 在项目工作树中新建 Mission，再在对应 Mission 下创建 Slice。Mission 示例 `release-1.2.3`，Slice 示例 `first-slice`。已存在的同名条目会复用。原生 CLI 在外部修改后点击「刷新工作树」。

### 模型与运行环境

Web 根据 OpenRig 返回的真实 Seat 身份、工作目录、启动状态和输入提示判断能否派单，不依赖 `codex login status`。这项检查不会发送模型请求，也不能保证供应商可用或额度充足。

在「设置」中可以直接添加 OpenAI-compatible 或 Anthropic-compatible 中转站。名称、协议、Base URL 和模型元数据保存在单独的供应商目录；API Key 默认写入系统凭据库，不会出现在供应商配置、模型缓存、日志或 API 响应中。页面可刷新模型目录、添加手工模型，并分别执行不生成文本的元数据测试或显式选择模型的最小生成测试。中转站目录失效、认证失败、限流和旧配置冲突会作为可见错误返回。`RIGWEB_ALLOW_FILE_CREDENTIALS=1` 与 `RIGWEB_CREDENTIAL_FILE` 只用于显式选择文件凭据库的隔离环境。

Agent 配置会把所选模型与 Prompt 修订冻结到运行快照，调度器再通过 Codex、Claude Code 或 Pi 的隔离运行目录和启动包装器注入对应配置。适配器状态和实际请求能力分开显示；未通过当前适配器验收的组合不会被当作已验证模型。CC Switch 是可选的外部工具，不是依赖；OpenRigWeb 不读取或修改它管理的目录。

## 自主开发

打开 [自主开发](http://localhost:4173/#studio)，在顶部选择项目，或从项目详情点击「自主开发」。输入需求和验收标准。草稿保存在当前数据目录的 `development.sqlite`。仅「开始开发」会触发实际派单。保持 Web 服务运行，关闭浏览器不影响后台调度。

- 首次运行建议使用默认的引导模式。规划完成后查看任务分工，批准后开发。独立测试和评审通过后还需批准交付。手动模式在每次阶段转换时审批。全自动模式按阶段推进，遇到授权、阻塞和未领取仍需人工处理。
- 精简团队由 Lead、开发、QA、评审组成。全栈团队把开发分为前端和后端。需要已绑定的 `main.lead` 和 AI 运行环境。现有团队按角色名匹配，缺失成员使用项目的运行环境，通过 `rig grow` 在同一工作目录创建。模型由该运行环境配置。Terminal 只能保存草稿。遇到登录或信任提示，在对应 Seat 中手动处理后重新检查。请从普通终端启动服务，避免继承其他 Seat 的派单身份。
- 输入示例可用「实现博客首页和文章详情，提供一个本地示例文章」。验收标准可以填写「首页能跳转到详情，未知文章返回 404，手机宽度无横向滚动，构建与测试通过」。
- 每个项目同时只允许一个活动运行。并发数是派发上限，同一阶段最多同时执行前后端或测试与评审两个任务。默认并发 2、时限 60 分钟、最多自动修复 1 轮。时限是调度截止时间，审批和暂停也计时。暂停、取消、超时只停止后续派发，已经提交的任务可能继续运行和计费。成员创建后保留。没有强制费用上限。
- 每轮运行会在工作树中创建一个 Mission 和多个 Slice。Agent 收到的任务包含当前分工和回执要求。两分钟未领取会阻塞，先检查供应商配置、权限及队列，按「重试」核对回执。已关闭且失败的阶段会创建新任务，已提交但结果未知时复用原 ID。备注随下一张派单发送。Web 重启后恢复未结束的调度。
- 工作流调度从运行开始时冻结的 Git 提交创建隔离环境。写入节点使用独立 branch 和 worktree，集成节点只合并已经验收的提交。合并冲突会把节点置为阻塞，并中止未完成的 merge。队列创建响应丢失时，恢复过程复用原 Attempt、任务 ID、worktree 和 branch，不重新启动 Seat；重试会创建新身份，同时保留旧记录。清理只移除干净的 worktree，并保留 branch 与 commit；脏目录会被拒绝并保留。原项目未提交的修改不进入隔离分支。
- Agent 写入的 `PASS` 和 manifest 只是待审查输入。控制器检查 manifest 的字段集合、运行、节点、尝试和提交身份、普通文件类型与路径边界，并按已提交的 Git tree 校验文件 SHA-256。复验命令只接受冻结基线 `package.json` 声明的 `check`、`test` 和 `build`。解析器不经过 shell，命令有超时和输出上限。Git、manifest 和命令验证全部通过后，节点才会被接受并解锁后继。
- 点击已创建的成员可查看终端快照和原生会话用量。Git 变更为项目级，项目目录必须是独立仓库根。费用和 Token 缺失时显示暂无数据。终端和变更只做有限脱敏，请勿向他人公开服务或把密钥填入需求。取消登记会使原项目的本地历史无法从新登记中访问。

## 数据与边界

- 只监听 `127.0.0.1`。面向可信本地用户，不要通过反向代理或端口转发公开。Web 写操作校验 Host、Origin 和会话令牌。没有通用 shell 执行接口。项目目录的限制用于约束 Web 操作，运行中的 Agent 仍拥有当前系统用户及自身运行环境授予的权限。
- SQLite 记录目录、项目、操作 ID、绑定、工作流 Attempt、验收和集成结果。每个数据目录只运行一个 Web 进程。隔离 attempt 的 worktree 位于受管数据目录，原项目的 worktree 登记保持不变。任务和运行状态由 OpenRig 提供。每个项目可绑定一个 Rig。
- 服务端共享快照，以队列事件触发刷新，正常情况下每 5 秒轮询。上游异常时退避，保留上次成功时间。默认最多查前 64 个 Rig 的 Seat 详情和每个队列最近 50 项。页面提示结果截断。任务详情可查看状态历史、原生结果与产物引用。
- 「待核实」表示未能确认上次操作。先重查，核对 Rig 名和工作目录，避免重复拉起。如果有同名 Rig，使用「绑定已有 Rig」。工作区完成后即使启动失败，仍可打开项目。
- 没有原生 proof 时标为未知。队列记录完成与成果验收分开展示。自主开发会向原生队列派单。控制台只读展示终端，不提供任意终端输入、删除磁盘项目或远程访问。

默认目录如下，显式覆盖仍会生效：

| 内容 | macOS | Linux / WSL | Windows |
| --- | --- | --- | --- |
| Web 数据 | `~/Library/Application Support/OpenRigWeb/data` | `${XDG_DATA_HOME:-~/.local/share}/openrigweb` | `%LOCALAPPDATA%\OpenRigWeb\data` |
| 控制台配置 | `~/Library/Application Support/OpenRigWeb/config` | `${XDG_CONFIG_HOME:-~/.config}/openrigweb` | `%APPDATA%\OpenRigWeb\config` |
| 模型缓存 | `~/Library/Caches/OpenRigWeb` | `${XDG_CACHE_HOME:-~/.cache}/openrigweb` | `%LOCALAPPDATA%\OpenRigWeb\cache` |
| 受管工具 | `~/Library/Application Support/OpenRigWeb/tools` | `${XDG_DATA_HOME:-~/.local/share}/openrigweb/tools` | `%LOCALAPPDATA%\OpenRigWeb\tools` |
| 日志 | `~/Library/Logs/OpenRigWeb` | `${XDG_STATE_HOME:-~/.local/state}/openrigweb/logs` | `%LOCALAPPDATA%\OpenRigWeb\logs` |

路径迁移不会移动已有 OpenRig 实例或项目目录。Linux 旧版 `~/.local/share/rigcliweb/data` 保留在原处，不会自动删除或搬入新目录；如需沿用，请显式设置 `RIGWEB_DATA`。`OPENRIG_HOME` 默认始终是 `~/.openrig`，不随 `RIGWEB_DATA` 改变。

## 配置

在启动前设置当前 shell 的环境变量。

| 变量 | 用途 |
| --- | --- |
| `RIG_BIN` | OpenRig CLI 的绝对路径，优先于受管工具目录和 PATH |
| `OPENRIG_HOME` | OpenRig 实例目录，默认 `~/.openrig` |
| `RIGWEB_DATA` | 控制台数据目录；默认值见上表。覆盖后受管工具和运行时也随该数据目录移动，已有目录不会被搬迁 |
| `RIGWEB_CONFIG` | 控制台配置目录，保存供应商、手工模型等非秘密配置；默认随操作系统 |
| `RIGWEB_CACHE` | 模型目录缓存目录；默认随操作系统 |
| `RIGWEB_LOGS` | 控制台日志目录；默认随操作系统 |
| `RIGWEB_ROOTS` | 允许的项目根目录。macOS、Linux 和 WSL 用冒号分隔，例如 `$HOME/projects:/Volumes/Work`；Windows 用分号分隔。配置会替换默认列表 |
| `CODEX_HOME` | Codex 配置目录，默认 `~/.codex` |
| `RIGWEB_PORT` | Web 端口，默认 `4173` |
| `RIGWEB_DAEMON_PORT` | 新启动的 Daemon 端口。已运行的实例使用其原生发现记录 |
| `RIGWEB_KERNEL` | 默认启动 Daemon 时使用 `--no-kernel`，避免同时拉起其他 Agent。设为 `1` 采用 OpenRig 默认 Kernel 行为 |

## 开发与复验

```sh
bash scripts/npm.sh ci
bash scripts/npm.sh run build
bash scripts/npm.sh test
bash scripts/npm.sh run test:providers:e2e
```

`test:providers:e2e` 会构建并启动真实的 Web 子进程，使用随机端口、临时数据/配置/缓存目录和本地 OpenAI、Anthropic 假供应商完成双协议验收。它不访问系统凭据库或真实中转站，并检查测试密钥没有进入响应、日志或非凭据数据文件。

### 工作流 Git 与恢复验收

以下命令在当前 macOS 机器上运行。真实集成测试创建临时 Git 仓库和 SQLite 数据库，并执行分支、worktree、合并、冲突、恢复与产物验收。

```sh
npx tsx --test tests/workflow-git-integration.test.ts
npm run check -- --pretty false
npm test
npm run build
```

2026-12-19 的结果是：真实集成测试 11/11 通过，全量测试 233/233 通过，类型检查退出码为 0，前端、服务端和运行时包装器构建成功。真实中转站认证、签名 macOS `.app` 和独立 Intel macOS 主机验收不在这些结果中。

在 macOS、Linux 或 WSL 的项目目录创建一个单独的测试实例。以下命令会在临时目录生成工作区、单独数据库和真实 Terminal Seat。

```sh
export OPENRIG_HOME=$(mktemp -d /tmp/rigcliweb-test-XXXXXX)
echo "$OPENRIG_HOME"
export RIGWEB_ROOTS="$OPENRIG_HOME/projects" RIGWEB_DATA="$OPENRIG_HOME/web"
export RIGWEB_DAEMON_PORT=14680 RIGWEB_PORT=4176
bash scripts/start.sh
```

在提供 Chrome 的桌面环境执行浏览器冒烟测试。检查目录名包含空格的项目、启动回读、Mission、Slice、刷新和窄屏布局。截图写入系统临时目录。

```sh
RIGWEB_E2E_URL=http://localhost:4176 node scripts/smoke.mjs
```

在第二个终端将 `OPENRIG_HOME` 设为上一步打印的隔离目录，然后从项目目录执行 `node scripts/benchmark.mjs`。脚本对健康检查和工作树列表各比较 20 次直接读取与 20 次 Web 读取的 p95，分别检查 100 ms 和 500 ms 额外开销上限。短跑差异受缓存与调度影响，不能据此判断 Web 比原生 CLI 更快。

结束试验时，在仍设置了隔离 `OPENRIG_HOME` 的终端中，使用当前系统上的 OpenRig CLI 执行 `rig down <试验名称>` 停止测试 Rig，再使用同一 CLI 的 `daemon stop` 停止该测试实例。最后用 Ctrl+C 关闭测试 Web 进程。控制台返回的 CLI 路径和按平台计算的受管工具目录都可用来确定应使用哪一个可执行文件。

### 自主开发联调

使用上面隔离实例的环境变量，确保测试 Daemon 已经运行，然后在项目目录执行 `node_modules/.bin/tsx scripts/studio-smoke.ts`。脚本要求 `OPENRIG_HOME` 为独立临时目录，且 `RIGWEB_DAEMON_PORT` 指向对应的独立端口。它会创建一个临时 Terminal Rig，模拟模型就绪和证据，使用真实 `rig grow`、工作树、队列和 tmux Seat 走完六张任务，最后停止该 Rig。脚本不验证模型生成代码的质量，也不修改正式项目。
