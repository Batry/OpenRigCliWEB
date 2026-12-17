# RIGcliWeb

Windows 浏览器里的 OpenRig 本地控制台。Web 服务和 OpenRig 在同一个 Ubuntu WSL 用户下运行。

## 启动

双击 `start.cmd`，或者在项目目录的 PowerShell 中执行 `./start.cmd`。打开 [本地控制台](http://localhost:4173)。保留这个窗口，按 Ctrl+C 可停止 Web 服务。已经运行的 Rig 和 OpenRig Daemon 会继续运行。

也可以在 Ubuntu 中执行以下命令。

```sh
cd /mnt/d/Project/RIGcliWeb
bash scripts/start.sh
```

需要 Linux Node.js 22.13 或更新版本、npm 和 tmux。本机使用 Node.js 22.22.1、OpenRig 0.7.32。启动脚本首次运行会安装缺少的项目依赖。若 PATH 中只有 Windows 版 rig 或没有 rig，脚本会在 `~/.local/share/rigcliweb/tools` 安装匹配的 Linux 版。请在 WSL 内安装和构建项目依赖，避免在同一 node_modules 目录混用 Windows 和 Linux 原生模块。

## 第一个项目

1. 点击「新建项目」，输入项目名和 WSL 工作目录。中文显示名默认生成英文目录名。OpenRig 0.7.32 启动时需要 ASCII 路径，允许空格。Rig 名使用小写英文字母、数字和连字符。默认允许 `~/projects` 及已存在的 `/mnt/d/Project` 下的子目录。表单中填写绝对路径，例如 `/mnt/d/Project/My App`。
2. 选择 Terminal 进行本地终端测试。使用 AI 时先在 WSL 配置相应运行环境。启动时会检测 `codex`、`claude` 和 `pi` 可执行文件。连接诊断页可查看 Codex 配置目录。
3. 「创建并启动」会按需初始化目录、启动 Daemon、创建单 Seat Rig 并核实绑定。非空普通目录会先展示拟补充的文件。选择「仅创建项目」可先准备工作区，稍后在详情页启动。
4. 已有 OpenRig 工作区选「登记已有项目」。登记后可绑定现有 Rig。首次绑定前可以修改目录。取消登记会保留工作目录、Rig 和任务。已停止的绑定 Rig 使用 `rig up <name> --existing --json` 恢复，恢复能力取决于 OpenRig 保留的快照。
5. 在项目工作树中新建 Mission，再在对应 Mission 下创建 Slice。Mission 示例 `release-1.2.3`，Slice 示例 `first-slice`。已存在的同名条目会复用。原生 CLI 在外部修改后点击「刷新工作树」。

### CC Switch 中转

Web 根据 OpenRig 返回的真实 Seat 身份、工作目录、启动状态和输入提示判断能否派单，不依赖 `codex login status`。这项检查不会发送模型请求，也不能保证供应商可用或额度充足。

在「连接诊断」查看 WSL 配置目录。Windows 上的 CC Switch 可以在「设置 → 应用配置 → Codex」指定 WSL 的 `.codex` 目录，例如 `\\wsl.localhost\Ubuntu\home\batry\.codex`。切换目录会改变 CC Switch 管理的目标，请先确认是否仍要管理 Windows 那一份。配置后应用所选供应商，核对现有终端是否需要重新加载配置。Web 不复制密钥，也不会改写 CC Switch 的设置。

## 自主开发

打开 [自主开发](http://localhost:4173/#studio)，在顶部选择项目，或从项目详情点击「自主开发」。输入需求和验收标准。草稿保存在 WSL 的 `RIGWEB_DATA/development.sqlite`。仅「开始开发」会触发实际派单。保持 Web 服务运行，关闭浏览器不影响后台调度。

- 首次运行建议使用默认的引导模式。规划完成后查看任务分工，批准后开发。独立测试和评审通过后还需批准交付。手动模式在每次阶段转换时审批。全自动模式按阶段推进，遇到授权、阻塞和未领取仍需人工处理。
- 精简团队由 Lead、开发、QA、评审组成。全栈团队把开发分为前端和后端。需要已绑定的 `main.lead` 和 AI 运行环境。现有团队按角色名匹配，缺失成员使用项目的运行环境，通过 `rig grow` 在同一工作目录创建。模型由该运行环境配置。Terminal 只能保存草稿。遇到登录或信任提示，在对应 Seat 中手动处理后重新检查。请从普通 Ubuntu 终端启动服务，避免继承其他 Seat 的派单身份。
- 输入示例可用「实现博客首页和文章详情，提供一个本地示例文章」。验收标准可以填写「首页能跳转到详情，未知文章返回 404，手机宽度无横向滚动，构建与测试通过」。
- 每个项目同时只允许一个活动运行。并发数是派发上限，同一阶段最多同时执行前后端或测试与评审两个任务。默认并发 2、时限 60 分钟、最多自动修复 1 轮。时限是调度截止时间，审批和暂停也计时。暂停、取消、超时只停止后续派发，已经提交的任务可能继续运行和计费。成员创建后保留。没有强制费用上限。
- 每轮运行会在工作树中创建一个 Mission 和多个 Slice。Agent 收到的任务包含当前分工和回执要求。两分钟未领取会阻塞，先检查供应商配置、权限及队列，按「重试」核对回执。已关闭且失败的阶段会创建新任务，已提交但结果未知时复用原 ID。备注随下一张派单发送。Web 重启后恢复未结束的调度。
- 开发和评审共享同一项目目录，文件范围依赖 Agent 遵守分工。首次使用建议在可恢复的代码副本上运行。控制台将规划、测试和评审证据关联到项目的 `.rigweb/` 目录，校验步骤 ID、领取记录、构建和测试命令与退出码、独立评审结论。证据由 Agent 写入，服务端不会直接执行 Agent 提交的命令。交付后可下载 Markdown 报告。验收时仍需判断证据是否真实、是否覆盖需求。
- 点击已创建的成员可查看终端快照和原生会话用量。Git 变更为项目级，项目目录必须是独立仓库根。费用和 Token 缺失时显示暂无数据。终端和变更只做有限脱敏，请勿向他人公开服务或把密钥填入需求。取消登记会使原项目的本地历史无法从新登记中访问。

## 数据与边界

- 只监听 `127.0.0.1`。面向可信本地用户，不要通过反向代理或端口转发公开。Web 写操作校验 Host、Origin 和会话令牌。没有通用 shell 执行接口。项目目录的限制用于约束 Web 操作，运行中的 Agent 仍拥有所在 Linux 用户及自身运行环境授予的权限。
- SQLite 记录目录、项目、操作 ID 和绑定。每个数据目录只运行一个 Web 进程。工作树保存在项目内，任务和运行状态由 OpenRig 提供。每个项目可绑定一个 Rig。
- 服务端共享快照，以队列事件触发刷新，正常情况下每 5 秒轮询。上游异常时退避，保留上次成功时间。默认最多查前 64 个 Rig 的 Seat 详情和每个队列最近 50 项。页面提示结果截断。任务详情可查看状态历史、原生结果与产物引用。
- 「待核实」表示未能确认上次操作。先重查，核对 Rig 名和工作目录，避免重复拉起。如果有同名 Rig，使用「绑定已有 Rig」。工作区完成后即使启动失败，仍可打开项目。
- 没有原生 proof 时标为未知。队列记录完成与成果验收分开展示。自主开发会向原生队列派单。控制台只读展示终端，不提供任意终端输入、删除磁盘项目或远程访问。

## 配置

在启动前设置 WSL 环境变量。

| 变量 | 用途 |
| --- | --- |
| `RIG_BIN` | OpenRig CLI 的绝对路径，优先于独立工具目录和 PATH |
| `OPENRIG_HOME` | OpenRig 实例目录，默认 `~/.openrig` |
| `RIGWEB_DATA` | 控制台数据目录，默认 `~/.local/share/rigcliweb/data` |
| `RIGWEB_ROOTS` | 以冒号分隔的允许目录，例如 `/home/batry/projects:/mnt/d/Project`。配置会替换默认列表 |
| `RIGWEB_PORT` | Web 端口，默认 `4173` |
| `RIGWEB_DAEMON_PORT` | 新启动的 Daemon 端口。已运行的实例使用其原生发现记录 |
| `RIGWEB_KERNEL` | 默认启动 Daemon 时使用 `--no-kernel`，避免同时拉起其他 Agent。设为 `1` 采用 OpenRig 默认 Kernel 行为 |

## 开发与复验

```sh
bash scripts/npm.sh ci
bash scripts/npm.sh run build
bash scripts/npm.sh test
```

在 Ubuntu 的项目目录创建一个单独的测试实例。以下命令会在临时目录生成工作区、单独数据库和真实 Terminal Seat。

```sh
export OPENRIG_HOME=$(mktemp -d /tmp/rigcliweb-test-XXXXXX)
echo "$OPENRIG_HOME"
export RIGWEB_ROOTS="$OPENRIG_HOME/projects" RIGWEB_DATA="$OPENRIG_HOME/web"
export RIGWEB_DAEMON_PORT=14680 RIGWEB_PORT=4176
bash scripts/start.sh
```

在 Windows PowerShell 的项目目录执行 Chrome 冒烟测试。检查目录名包含空格的项目、启动回读、Mission、Slice、刷新和窄屏布局。截图写入 Windows 临时目录。

```powershell
$env:RIGWEB_E2E_URL='http://localhost:4176'
node scripts/smoke.mjs
```

在第二个 Ubuntu 终端将 `OPENRIG_HOME` 设为上一步打印的隔离目录，然后从项目目录执行 `node scripts/benchmark.mjs`。脚本对健康检查和工作树列表各比较 20 次直接读取与 20 次 Web 读取的 p95，分别检查 100 ms 和 500 ms 额外开销上限。短跑差异受缓存与调度影响，不能据此判断 Web 比原生 CLI 更快。

结束试验时，在仍设置了隔离 `OPENRIG_HOME` 的终端中，使用 `~/.local/share/rigcliweb/tools/node_modules/.bin/rig down <试验名称>` 停止测试 Rig，再使用同一 CLI 的 `daemon stop` 停止该测试实例。最后用 Ctrl+C 关闭测试 Web 进程。

### 自主开发联调

使用上面隔离实例的环境变量，确保测试 Daemon 已经运行，然后在 WSL 项目目录执行 `node_modules/.bin/tsx scripts/studio-smoke.ts`。脚本要求 `OPENRIG_HOME` 为独立临时目录，且 `RIGWEB_DAEMON_PORT` 指向对应的独立端口。它会创建一个临时 Terminal Rig，模拟模型就绪和证据，使用真实 `rig grow`、工作树、队列和 tmux Seat 走完六张任务，最后停止该 Rig。脚本不验证模型生成代码的质量，也不修改正式项目。