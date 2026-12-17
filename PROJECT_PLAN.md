# OpenRig 本地 Web 监控与项目管理方案

在 Windows 浏览器里创建和启动 Ubuntu WSL 中的 OpenRig 项目。首版支持指定项目目录、初始化工作区、启动并绑定 Rig，以及查看 Seat、任务和阻塞。Mission / Slice 管理也在首版交付。默认按单人、单机和一套本机 OpenRig 安装设计。

交付顺序为 PR 1 → PR 2 → PR 3 → PR 4。PR 1 验证实机接入，PR 2 交付只读监控，PR 3 交付新建项目和启动 Rig，PR 4 交付 Mission / Slice 管理。PR 2 至 PR 4 合并前在 Windows 浏览器审阅各自的交互。以下文件路径为拟定的改动范围。

## 本机情况与技术选择

2026 年 12 月 17 日，Windows 上的 Ubuntu WSL 2 正在运行。WSL 中调用 `rig --version` 得到 `0.7.32 (1b01bc72)`，但 PATH 解析到 `/mnt/c/Users/batry/AppData/Roaming/npm/rig`。`rig status --json` 返回 `state=unverified`、`reachable=null`。这表示本次探测未收到 Daemon 响应。Linux 侧应使用的可执行文件、实例身份、已登记项目和实际 API 响应仍待确认。追加只读探测确认了 `rig create --cwd` 和 `--json` 参数。`rig config init-workspace --root <临时目标> --dry-run --json` 返回成功并列出拟生成的文件，随后检查确认目标目录未创建。实际 Daemon 启动、Rig 拉起和 Seat 工作目录仍待实机验收。

技术栈采用 React + Vite + TypeScript、Fastify 和 SQLite。Windows 浏览器访问 `http://localhost:4173`，WSL 内的 Fastify 只监听回环地址，提供静态页面和同源应用 API。Fastify 与 OpenRig Daemon 在同一 WSL 实例内通信。微软的 WSL 网络文档说明 Windows 可通过 `localhost` 访问 WSL 中的应用，这台电脑上的端到端访问会在 PR 1 实测。应用 SQLite 文件放在 WSL 的 Linux 文件系统。

OpenRig 已有 TUI 和可启用的官方 Web UI。RIGcliWeb 的首屏以跨项目的进度、阻塞和任务结果为主，点进项目后再看具体 Rig 和 Seat。原有 Mission / Slice 继续由 OpenRig 的工作树管理。首版的写入包括新建项目并启动 Rig、登记已有项目、取消登记、显式绑定 Rig、创建 Mission 和 Slice。终端交互、Web 派单、多用户和远程访问放到后续版本评估。

## 数据和页面

| 数据 | 来源与关联 |
| --- | --- |
| 项目登记 | Web SQLite 保存本地 ID、WSL 工作区真实路径、显示名、启动用的 Rig 名和 runtime。取消登记只移除 Web 侧登记与关联。 |
| 项目与 Rig 关系 | 新建成功后保存 OpenRig 返回并复核过的 `rigId`。登记已有目录时可手动选择已有 Rig。未关联任务可在 Rig 页查看。 |
| 启动记录 | SQLite 保存操作 ID、项目 ID、当前阶段和上游 Rig 身份。工作区就绪、Daemon 就绪、Seat 启动分别确认，便于重启后继续核实。 |
| Mission / Slice | 读取已有 OpenRig 工作树，使用原生 ID 标识 scope。创建通过上游支持的命令，保存后重新读取工作树确认结果。 |
| Rig、Seat、队列任务与任务历史 | OpenRig Daemon 提供。队列任务使用 `qitemId`，展示原始状态、负责人和最新时间。只按显式 scope 归属 Mission / Slice。 |
| 最后成功刷新时间 | 应用进程内保留最近成功快照及时间。断线显示旧数据和时间，首次无快照时显示连接状态。列表被上游截断时标明显示范围。 |

| 页面 | 首版操作 |
| --- | --- |
| 总览 | 看 Daemon 状态、最近刷新时间、活跃 Rig、进行中和阻塞任务，按项目进入详情。 |
| 项目 | 新建项目并启动 Rig，设置 WSL 工作目录，查看启动进度。也可登记已有工作区、绑定 Rig、管理 Mission / Slice。 |
| Rig 与任务 | 查看 Seat、最近任务和状态筛选。任务详情展示状态流转、原生结果及可获取的产物引用。 |

首页优先展示阻塞和 OpenRig 明确报告的待人工处理事项。任务的 `done` 表示队列记录已完成，项目进度和交付结论分别来自 scope 和 proof 信息。未能获取 proof 时显示未知。

## 新建项目与工作目录

1. 在「新建项目」填写项目名，选择 WSL 工作目录和已配置的 Agent runtime。默认建议使用 WSL 主目录下的 `projects`，也支持配置允许的 Windows 挂载目录，例如 `/mnt/d/Projects/My Project`。提交前显示实际使用的目录。
2. 新目录或空目录走「创建项目」。Web 后端先验证真实父目录、写权限和路径边界，再使用 `rig config init-workspace --root <绝对目录> --json` 初始化。已有 OpenRig 工作区走「登记已有项目」。普通非空目录先展示初始化预览，由用户明确选择是否初始化。初始化使用 OpenRig 的冲突检查并保留已有文件。
3. 点击「创建并启动」后先保存项目和启动记录，再准备工作区。只在确认 Daemon 已停止时调用 `rig daemon start`，随后验证健康接口和实例身份。连接未确认或鉴权失败时显示诊断，等核实后再继续。首页也提供单独的「启动 OpenRig」按钮，用于启动已确认停止的 Daemon。
4. 准备完成后，用 `rig create <rig-name> --cwd <绝对目录> --runtime <runtime> --json` 创建并启动一个 Seat。Web 以固定可执行文件和参数数组调用 CLI，并以项目目录作为进程工作目录。原生 JSON 交回 `rigId` 后，Web 重新读取 Rig 和 Seat 状态。确认启动后自动绑定并打开项目监控页。
5. 「启动 Rig」也可在已登记项目里触发。未关联 Rig 时复用创建流程。已关联的 Rig 直接按原生身份查询，已运行就打开监控，已停止时按已验证的原生名称恢复，候选命令为 `rig up <rig-name> --existing --json`，上线前核对恢复后的 Seat 工作目录。首版在首次关联前允许修改项目目录，关联后将已用目录显示为只读，以免现有 Seat 继续在旧目录运行。

工作区初始化、Daemon 启动和 Seat 启动各有独立状态。网络超时、CLI 非正常退出或 Web 服务重启后，先按已记录的项目路径、预留 Rig 名和已知 `rigId` 核实结果。能确认是同一次操作时补齐绑定，身份有歧义时显示待确认。相同操作 ID 复用已有记录，同一项目的并发启动合并。目录初始化成功但 Seat 启动失败时，项目仍可打开，修复后从失败阶段继续。

## PR 1 · 验证接入和本机启动

- [ ] **范围**　`package.json`、`server/openrig/`、`server/app.ts`、`README.md`。建立单进程启动入口、连接诊断和最小静态页面。
- [ ] **实现**　以实际服务用户定位原生或明确受支持的 `rig`，确认该用户的工作区和配置来源。用 `rig status --json` 发现 Daemon，并验证 `GET /healthz`、`GET /api/ps?seats=true` 和一个 Rig 的 `GET /api/queue/list?rig=…`。记录所需鉴权和字段样本，去除凭证及任务正文。配置的 CLI 绝对路径、可执行版本和 Daemon 目标均要可诊断。
- [ ] **代码验证**　对运行中、已停止、未确认、超时和鉴权失败分别验证诊断结果。检查新旧字段缺失时的降级。
- [ ] **实机验收**　从 WSL 读真实实例，使用一个已有 Rig，或在授权后使用隔离试验 Rig。Windows 浏览器能打开 Web 诊断页，并与 WSL 侧看到同一实例。记录实际 CLI 路径、Daemon 版本及接口结果，确认后开始 PR 2。
- [ ] **性能验收**　在同一实例上先测直接 `/healthz` 的基线，再测 Web 逐请求转发。初始门槛为 Web p95 相对直接调用的额外耗时不超过 100 ms。这是验收设定，待实测。

## PR 2 · 交付只读监控

- [ ] **依赖与范围**　依赖 PR 1。改动 `server/openrig/`、`server/routes/monitor.ts` 和 `web/src/monitor/`。
- [ ] **实现**　先取快照再更新。服务端使用有界查询和退避重试，多标签页共享同一轮数据刷新。健康状态下先按 5 秒间隔刷新，失败时退避。若实机验证 SSE 可用，用事件提前触发合并后的重新读取，保留定时刷新以覆盖事件流里缺失的状态变更，断线重连后重新取快照。队列详情按需获取状态流转。
- [ ] **代码验证**　覆盖旧快照、空队列、未知状态、截断结果和 SSE 重连后的快照覆盖。缺席的状态信息显示未知。
- [ ] **实机验收**　在原生 CLI/TUI 更新试验任务，观察 Windows 浏览器的队列和详情同步。断开试验实例后，页面显示连接故障和最近成功时间。恢复后显示当前状态，无重复任务。完成交互审阅。
- [ ] **性能验收**　沿用 PR 1 的真实队列数据和上游请求基线。用两个标签页触发刷新，轮询模式下每个活跃查询范围每轮最多一次同种上游请求。健康状态下，试验任务的变更在 10 秒内显示。两个数值均为工程验收目标。

## PR 3 · 交付新建项目和启动 Rig

- [ ] **依赖与范围**　依赖 PR 2。改动 `server/openrig/`、`server/projects/`、`server/routes/projects.ts` 和 `web/src/projects/`。交付「创建并启动」、项目内「启动 Rig」及首页「启动 OpenRig」。
- [ ] **实现**　SQLite 以真实路径约束项目唯一性，保存分阶段启动状态和操作 ID。同一实例的 Daemon 启动请求合并，使用已验证的服务用户与 CLI 配置。工作目录允许列表在服务端检查。针对不存在的目录检查真实父路径，创建后再次检查真实路径，发现符号链接越界则停止。所有写操作复用同源会话、Host / Origin 校验及 CSRF 防护。
- [ ] **代码验证**　覆盖包含空格的目录、既有文件冲突、路径越界、重复点击、项目名冲突、Daemon 状态未确认、CLI 超时但已创建 Rig、部分成功，以及 Web 重启后的核实和续跑。
- [ ] **实机验收**　用独立试验实例从已停止的 Daemon 和一个尚不存在的测试目录开始。在 Windows 浏览器创建项目，一次点击完成目录初始化、Daemon 启动和 Seat 启动。从 Daemon 查询返回的 Rig / Seat，并在试验 Seat 的受控命令中执行 `pwd -P`，验证结果等于表单显示的绝对目录。对已有目录再验一次，检查原有测试文件内容。重启 Web 服务后项目和绑定仍在，重复提交只产生一个 Rig。已关联 Rig 的恢复路径用原生命令单独验证后接入。完成交互审阅。
- [ ] **性能验收**　先在同一试验实例测原生初始化与创建 Rig 的耗时，再测网页流程。首个目标为提交后 1 秒内显示已受理并返回操作 ID，长时间启动期间可查看进度。启动阶段分别记录原生耗时和 Web 额外耗时，重复提交验证上游写调用只有一次。这些是验收目标，待实测。

## PR 4 · 交付 Mission / Slice 管理

- [ ] **依赖与范围**　依赖 PR 3。复用项目登记和路径验证。改动 `server/projects/`、`server/routes/projects.ts`、`web/src/projects/` 和 `README.md`。
- [ ] **实现**　浏览器按项目 ID 提交写请求，后端从登记记录解析工作区。读取原生工作树，在测试工作区验证 `rig scope --workspace <root> mission create <name>` 和 `rig scope --workspace <root> slice create <mission> <slug>` 后接入表单。使用固定命令和参数数组，校验项目路径及标识，工作区外路径和符号链接越界一律拒绝。写入超时先重新读取工作树核对结果，再决定是否允许重试。同源会话、Host / Origin 校验和 CSRF 防护覆盖写操作，凭证留在服务端。
- [ ] **代码验证**　覆盖重复登记、非法路径、重复提交、同名冲突、写入超时后已生效和无效项目 ID。按真实路径校验项目根目录。
- [ ] **实机验收**　登记一个带有既有 Mission / Slice 的测试工作区，在 Web 创建一条 Mission 和 Slice，用原生 CLI 读回同一对象。两次提交同一个创建请求只生成一条记录。重启 Web 服务后登记仍在，取消登记后用 CLI 确认工作树仍可读。完成交互审阅。
- [ ] **性能验收**　以同一测试工作树的 `rig scope --workspace <root> mission ls --json` 和 `rig scope --workspace <root> slice ls --json` 的组合用时为基线，测重启 Web 后项目详情第一次载入。初始门槛为 Web p95 的额外耗时不超过 500 ms，并检查命令调用次数与页面请求数。数值为工程验收目标。

## 接口依据

- OpenRig v0.7.32 文档 *Writing a daemon client*，涵盖发现、健康、令牌、队列和事件流。队列事件流只覆盖部分变更，适合触发快照刷新。
- OpenRig v0.7.32 文档 *The work tree* 和生成的 *CLI Reference*，涵盖原生项目结构、scope 操作和 proof。本机 CLI 帮助与安装包也核对了 `config init-workspace`、`daemon start`、`create --cwd` 的用途。`rig up <spec> --cwd` 的目录覆盖只对当次运行有效，多 Seat 模板和持久恢复策略待后续验证。
- OpenRig 文档 *Browser access and allowed addresses*，涵盖官方 Web 界面和跨源访问。应用自己的 API 只对上面列出的业务操作开放。
- Microsoft Learn *Accessing network applications with WSL*，涵盖 Windows 到 WSL 的 localhost 访问。
