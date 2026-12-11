# 终端权限：实现与验收

本次实现只覆盖 Agent 的 `execute_terminal`，平台为 macOS 与 Linux。用户交互终端、文件工具、内置浏览器和 MCP 继续使用原有边界。它不是整个 Agent 或整个桌面应用的统一安全模式。

## 两档行为

| 模式 | 默认文件范围 | 默认网络 | 越界处理 |
| --- | --- | --- | --- |
| 请求批准 `request_approval` | 工作区和 own scratch 可写；其他可读路径只读；系统 `.cosir` 禁读，skills/scratch/attachments 保留读取例外（`ProtectedPaths.readable_roots`） | 关闭 IP 网络（Linux 保留沙箱私有回环，见下） | 用户放行的本机目标直接可用；其余设置 `escalation`（`in_sandbox` / `no_sandbox`）并在 `intent` 里说明用途，用户批准这条原命令后执行 |
| 完全访问权限 `full_access` | 当前 OS 用户权限 | 当前 OS 用户权限 | 直接执行，不进入终端沙箱，不要求单次批准；不自动 sudo |

终端权限是会话的事实（`sessions.terminal_permission_mode`），前端只从 snapshot 读、经命令切换，不在本地保存。新会话默认请求批准；本机确定不支持沙箱时默认完全访问权限，且不能选请求批准。运行中随时可切：Agent 每条命令启动时现读「本会话与所有权祖先中最严的那个」，降权立即对子 Agent 生效，已启动的命令沿用启动时的策略。`session_send` 不能发给另一棵所有权树里权限更宽的会话。

提权分两档，都只对这条命令及其子进程生效、批准的是整个 shell 命令。`in_sandbox` 一次给足 IP 网络与工作区外写入（写域为 `/`），模型不必猜命令会写哪些目录；网络包含互联网、局域网、localhost 与监听端口，不按域名过滤；控制目录、后端/宿主/前端程序和 Worker 保持只读，系统数据保持禁读，own scratch 是独立的显式写入例外。`no_sandbox` 这条命令不进沙箱、等同完全访问（可改写控制目录与放行配置），给沙箱怎么放都够不着的目标（其他 App、ssh-agent、钥匙串、沙箱外进程），审批卡照实说明。

用户放行（系统级 `config/terminal_sandbox_grants.json`，配置页「终端沙箱」，`service/configuration/terminal_sandbox_grants.py`）让请求批准模式下的每条命令不经批准就能连这些目标：Mach 服务（全名或 `com.x.*` 前缀，`com.apple.` 只能写全名）、Unix socket 路径（可写 `${SSH_AUTH_SOCK}`，命令启动时展开并解析真实路径）、localhost、Apple Events。只在系统级、Agent 只能只读查看，文件坏了按没有放行处理；只有 macOS 能落实，其他平台为空；能否落实是沙箱能力 `GET /terminal/sandbox` 的 `grants_enforceable`（只看平台），为假时系统配置不显示这一项。

路径在批准前解析，Rust 启动前重新验证实际路径。工作目录可以是可读的外部目录，工作目录不是权限边界。终端不交写入事实，写入范围只由 OS 沙箱限制；改到读过的文件由读后变更通知告知模型。终端输出逐字、未截断地显示了文件当前行时算模型读过这些行（`app/tools/file_system/reads_in_output.py`，按内容比对、宁漏勿错，命令原文只用来挑候选路径），与 `read_file` 的读取同一套已读规则。

## 事实与进程边界

```text
Composer 模式 → UserInput/AgentMessage RunLaunch → RunLedger → RunRecord/SQLite
                                                    ↓
ExecuteTerminalTool：构建本条有效策略，等待单次决定，准备文件证据
                                                    ↓
LocalExecutionBackend → Worker start_exec(policy) → Rust 平台沙箱 → shell/子进程
                                                    ↓
终端输出读取沿用启动时的策略；批准投影进 Session snapshot
```

- `app/tools/terminal_runtime/permissions/execution_policy.py` 构建有效文件与网络策略（沙箱能力探测在同目录 `sandbox_capability.py`）；Python 侧的终端观察消费它，不能在沙箱外替命令打开禁读文件。
- 要批准时工具返回等待占位，与 `ask_user` 同一条链路：Run 挂起，用户经通用决定入口作答，批准后由系统照原参数执行原调用，不经模型重发（`core/workflow/user_decision/held_call.py`）。执行前重新检查会话权限、工作目录、放行与沙箱能力；确认批准与执行分先后提交，至多执行一次。
- 用户发新消息、停止、撤回或删除 Session 使等待作废，未批准的命令不会执行。后端重启不影响挂起中的审批，卡片照旧可点；执行到一半被打断的推到「已中断」，不自动重放。子 Agent 不能申请批准，越权命令当场拒绝，由它写进汇报。
- 权限通知在每次模型请求前推导（`notices.request_notices`），有效权限或生效的放行变了才发。前置通知、空 assistant 草稿不会另占一个可见回合；写入与冷重建共用 `core/context/turn_visibility.py`。
- 日志事件 `terminal_policy_resolved`、`tool_decision_enqueued` 和 `held_call_claimed` 关联 session/run/tool call；终端、批准、策略失败均使用现有落盘日志链路。

## macOS

Rust 直接构造 Seatbelt profile，经系统 `/usr/bin/sandbox-exec` 执行；默认拒绝，子进程继承。每个允许写域扣除控制区，scratch 单独恢复；系统分给本用户的临时目录也可写（macOS 的 `mktemp` 不认 `TMPDIR`）；进程自身资源（`/dev/fd/N`、`/dev/tty`、自己新开的 pty）可用，别的终端的 tty 从所有读写域扣除，`/` 可写也不例外；保护路径的祖先禁止改名，特殊 fcntl 写入被拒绝。默认放行一组不越过文件与网络边界的系统服务（dirhelper、偏好设置、字体、日志、通知、LaunchServices 只读查询，对齐 sandbox-runtime）。默认网络关闭，获准后只开放 IP 和 DNS/TLS 所需的精确系统服务（含钥匙串 SecurityServer），包括 `/private/var/run/mDNSResponder` 的出站解析通道。其他 Unix socket、Mach 服务和桌面自动化通道只按用户放行开放（`sandbox/grants.rs` 与 `macos.rs`）。

正常命令、超时、取消和进程组清理由现有 Worker 生命周期负责。macOS 下主动 `setsid`、daemonize 或其他脱离进程组的程序，不能保证全部随停止回收；它们仍继承沙箱限制。此实现不把命令停止等同于文件副作用回滚。

## Linux

Worker 同目录自带非 setuid 的 `cosir-bwrap`；不依赖系统 PATH 中的 bwrap，不启动 Node 服务，不让 Worker 自重入。独立 user/PID/IPC namespace，禁止再次创建嵌套 user namespace（同时覆盖 raw clone/clone3 取回 namespace capabilities 的路径）；默认另有 network namespace。根文件系统只读，再绑定本条写域；保护路径祖先固定为挂载点，防止改名后重建旧控制程序路径。先恢复只读保护，再遮蔽系统数据，恢复读例外（skills/scratch/attachments）的只读子挂载，scratch 另以可写挂载恢复；最后把被遮蔽数据根设回只读。`/proc`、`/dev` 的固定视图晚于广泛目录授权，批准 `/` 也不能恢复宿主 proc。

seccomp 通过 FD 传给 bwrap，始终限制 ptrace、跨进程内存、mount、namespace 变更、io_uring 等旁路。网络边界只由 network namespace 决定：不联网时 `--unshare-net`，命令只有私有的 `lo`，能在沙箱里起服务、连本地端口，出不了外网、也碰不到宿主回环上的服务；获准联网时留在宿主网络。seccomp 两档都只放行 AF_INET/AF_INET6，不重复禁网，也不开放宿主 Unix socket（seccomp 不能按路径放行，用户放行在 Linux 上不生效，连宿主 localhost 仍要 `in_sandbox`）。macOS 没有私有回环，默认档的回环按用户放行开放，两平台默认档的这一点有意不同；匿名 AF_UNIX stream pair 用于子进程管理，DGRAM/RAW pair 均拒绝。x86_64 的 x32 编号空间拒绝。bwrap 的 PID 1 负责收割子进程，退出时销毁 PID namespace。

停止与完全访问路径同一套宽限（HUP → TERM → KILL）：Worker 拉起的是 bwrap 外壳，命令在它新建的 PID namespace 里，沙箱层把这一边界声明给进程归属（`sandbox::SandboxCommand`、`containment::ExecBoundary`），宽限信号按命名空间发给命令及其子孙、不发给外壳（外壳一死，`--die-with-parent` 会让整个命名空间被直接杀掉），宽限到点 KILL 命名空间的 init、复查到命名空间为空；命令在里面 `setsid` 也逃不出。两处差异来自 bwrap 自身：命令正常退出时外壳随即退出、命名空间被销毁，留下的后台进程没有宽限；被信号结束的命令由外壳报成退出码 `128+n`，后端看到的是 `exit_code` 而不是 `signal`。

构建依赖 C 编译器、pkg-config 与 libcap 开发包（Ubuntu/Debian 为 `libcap-dev`）；运行要求宿主允许非特权 user namespace、对应 namespace/mount 操作和 seccomp。能力探测真实启动一次最小沙箱，系统拒绝（worker 退出码 3）则拒绝请求批准模式、绝不自动裸跑；探测自己没跑起来只算没结论，下次再探、不降级。容器限制、AppArmor 或禁用 user namespace 的机器可能不可用，需要调整宿主环境或由用户显式选择完全访问权限。

第三方来源固定于 `apps/terminal-worker/vendor/`；bubblewrap 0.11.2 为 LGPL-2.0-or-later，Codex 复用的 profile/build/wrapper 规则为 Apache-2.0，保留源码来源、LICENSE、NOTICE。stage 产物携带第三方许可和 vendored C 源码；Linux 附带 helper，其他平台不附带它。

## 本机控制 API 身份

获准联网的命令能访问 localhost，因此后端不再仅依赖 CORS。Electron main 为每代后端生成随机 capability，仅在可信主窗口顶层 frame 的直连请求中由网络钩子注入。调用方自行提供的同名头先删除；外部请求重定向进后端不能取得身份，离开后端时不携带身份。

HTTP 与 WebSocket 在同一个 ASGI 边界验证；`/health` 公开，`/host/link` 保留独立的首帧 token，OPTIONS 只用于预检。capability 不进 renderer API、snapshot、工具参数或用户命令环境。开发工具若绕过 Electron 直接调用后端，须自行设置 `CODING_AGENT_API_TOKEN` 并携带对应 `X-Cosir-Capability`；没有无身份的开发旁路。

## 交付与验证记录（2026-11-22）

以下区分已执行与待执行，CI 配置本身不算通过证据：

- macOS Apple Silicon：真实 Rust Worker 全套 **51 项通过**，含保护根内普通授权和祖先改名回归；独立审查 36/36 原生/环境验证通过，包含大小写、firmlink、软链、hardlink 创建、IPv4/IPv6、Unix socket、Mach、fcntl 80/110 和真实系统 curl HTTPS。
- Electron：真实宿主、后端、SQLite、批准 UI 和 Rust 命令；仅模型 HTTP 响应替换为本地固定流。7 项桌面 E2E 通过：批准前不执行、允许一次、拒绝不执行、重复批准 409、完全访问下一 Run 生效；另验证 HTTP/SSE/终端 WebSocket 输入、iframe 拒绝、无身份 WS 拒绝、重定向无提权/泄漏、关闭与退出。
- 前端/宿主：1,226 项单测通过；前端与 Electron TypeScript 构建通过；release stage 的 sandbox probe 与 PTY 冒烟通过。
- 后端全量 **3,023 passed、23 skipped、1 xfailed**；独立审查发现的取消竞争、旧 full 子 Agent 后台唤醒、同事务读取和首轮通知/草稿回合问题均有对应回归。精确计数以本次交付结果为准。
- Linux Ubuntu 22.04 x86_64（kernel `5.15.0-124-generic`，Rust/Cargo 1.99.0）：bundled C helper 与 Worker 原生构建、**54 项 native 测试**、Clippy、release staging 和真实 sandbox probe 均通过。独立 release 验收：root（UID 0）与 nobody（UID 65534）各 **11/11 通过、0 失败、0 跳过**；覆盖写域、保护区、额外/父目录/根授权、原始 user namespace 创建、网络与 Unix socket、真实 HTTPS，以及正常结束/shutdown/后端 EOF/Worker SIGKILL 后的 setsid 子进程收尾。获准网络和完全访问的 HTTPS 均返回 HTTP/2 200，关闭网络不能解析/连接。源码、公开依赖、工具链与假数据只在专属临时目录验证，不修改系统工具链或服务；证据取回后，远端源码、工具链、依赖及两套测试假数据目录已清理。
  Release Worker SHA256：`e5b07223d57daaad186d80950fe5302879db86d8248f940deff9cebb30d3c23c`；bundled helper SHA256：`4b101e6cf816342cb4c3ac654aea7859a26dbd3ebc6c3644b9f606111009ce49`。原始 clone 的宿主/full-access 阳性对照成功，限制模式网络开/关均被内核配额拒绝，避免把宿主不支持误判为隔离有效。本次 Linux 实机证据限于该 x86_64 环境。
- Linux aarch64（2026-12-04 虚拟机回归，Lima vz，源码快照基于 `d957bb31`）：Ubuntu 22.04（5.15）、Ubuntu 24.04（6.8）、Debian 13（6.12）、Fedora 43（6.17，SELinux Enforcing 无 AVC 拒绝）上 Rust Worker **78 项全过**；沙箱隔离、三种结束方式下的进程清理、端到端场景全部通过。Ubuntu 24.04 默认（AppArmor 限制非特权 userns）与 userns 被禁时探测确定不支持、新会话默认完全访问。已知差异与缺陷见 `docs/plan/vm-cross-platform-regression.md` §8：seccomp 拒绝 SEQPACKET socketpair 与 netlink，沙箱内 cargo 构建、`ip`、`os.networkInterfaces()`、无头 Chromium 不可用。Arch aarch64 官方镜像在 vz 下无法启动，未测。
- Windows：本次不实现限制模式，探测明确不可用；已有用户终端与完全访问路径保留，Rust Windows 目标交叉检查与 Clippy 已通过。

本次数据库增加 Run 权限字段，按绿地项目约定不做旧 schema 迁移。验收始终使用隔离的新数据库，未删除用户原数据。现有旧开发数据库需在停止应用后另行重建，或通过 `CODING_AGENT_DATA_DIR` 使用新数据根。

验证入口：

```sh
cargo test --package cosir-terminal-worker
cargo clippy --package cosir-terminal-worker --all-targets -- -D warnings
cd apps/backend
.venv/bin/python -m pytest -q
cd ../desktop
npm run build
npm run test:unit
npm exec playwright -- test -c playwright.desktop.config.ts desktop-smoke terminal-permissions local-control-identity
npm run stage:terminal-worker
npm run test:terminal-worker-bundle
```

macOS 原生 sandbox 测试必须在允许 sandbox-exec 的宿主执行，外部再套一层受限执行沙箱会使探测失败。测试不读取真实凭据，Electron 的 HOME 和数据根均隔离到临时目录；代码保持未提交。

相对开工前快照，本次约新增 10,600 行、删除/替换 660 行，其中约 6,550 行为 vendored 源码和许可；其余主要是权限执行、跨进程身份、批准展示及现有消费方/测试契约同步。原先 42 个已修改或未跟踪路径均保留，未重置或暂存用户改动；HEAD 未变化。精确文件数会随最终文档整理略有变化。


## GitHub Actions Linux 实测（2026-11-23）

当前工作区快照在 Ubuntu 22.04.5 LTS x86_64 上通过终端权限与沙箱核心验收。三次运行均先核对同一份 1,903 个源码文件的 SHA-256 清单。内核为 `6.8.0-1070-azure`，测试以普通用户 `runner`（UID 1001）运行。

| 范围 | 实测结果 |
| --- | --- |
| Rust Worker 与沙箱 | 56 项通过，含 11 项原生沙箱权限测试。Clippy、debug 和 release 沙箱探测、release 包 PTY 冒烟均通过。[主运行](https://github.com/tianjiashu/cosir/actions/runs/45109452457) |
| `execute_terminal` → release Worker | 默认受限、单次批准和完全访问分别在 IPv4、IPv6 回环服务上实测，6/6 通过。用实际文件和服务端请求计数核实：外部工作目录不会扩大写域；批准前命令未启动，批准后恰好执行一次；批准后控制目录仍只读，受保护数据仍禁读。[主运行](https://github.com/tianjiashu/cosir/actions/runs/45109452457) |
| release 网络与进程清理 | 8/8 通过，零跳过。默认受限时无法连接 IPv4、IPv6 回环服务和公网 HTTPS，联网授权及完全访问时可连接。命令自然退出、显式停止、后端 stdin EOF、Worker 被强杀后，宿主均确认测试子进程已退出。缺少随包 helper 时，受限命令启动失败，磁盘上没有执行标记。[release 补测](https://github.com/tianjiashu/cosir/actions/runs/45109713556) |
| Linux 桌面 | 终端前端单测 77 项通过，桌面构建成功。真实 Electron E2E 6/6 通过，覆盖允许一次、拒绝、新输入接管本人和子 Agent 的审批、终端 WebSocket 输入，以及后端重启后的控制身份换新。[主运行](https://github.com/tianjiashu/cosir/actions/runs/45109452457) |

### zsh 首轮失败与后端复测

首轮后端终端相关用例为 **427 通过、29 跳过、9 个夹具初始化错误**，主运行因此标红。9 个错误都发生在等待 zsh 集成进入 `ready` 时，用例尚未进入行为断言。历史上出过问题的超时温和停止用例在同一 runner 单独连续运行 3 次，全部通过。[首轮 Actions 日志](https://github.com/tianjiashu/cosir/actions/runs/45109452457)

首轮工作流漏了仓库 Linux CI 已有的 `compaudit` 准备步骤。对照运行捕获到真实 PTY 画面：`/usr/share/zsh/vendor-completions` 的写权限触发 zsh 的 `compinit` 交互确认，shell 停在提示处，集成状态保持 `starting`。按仓库配置移除该目录的组和其他用户写权限后，`compaudit` 无告警，集成进入 `ready`。同一源码、同一批后端用例复测为 **435 通过、30 跳过、0 错误**。首轮的 9 个错误中，8 项通过，1 项进入用例后按 Windows 专属条件跳过。[zsh 启动画面对照与复测](https://github.com/tianjiashu/cosir/actions/runs/45110157015)

最终 30 个跳过项中，9 项指定了 runner 上没有的 Homebrew bash 路径，21 项依赖 Windows、PowerShell 或 ConPTY 等平台条件。Linux 的 `/bin/bash` 和 zsh 均已实测。

## 审批并入等用户决定的链路（2026-12-11）

原先审批在工具线程里等待、登记在进程内，等待数达到线程池上限后后端整体不再响应，重启也会丢失；现与提问共用一条链路，上文 2026-11 的验证记录里关于进程内审批与新输入接管的部分只反映当时的实现。方案与取舍见 `docs/plan/human-decision-unification-plan.md`。

**Worker 温和收尾契约（已解决）。** 偶发缺标记的根因是 Worker 在宽限期里每 20ms 重发 TERM，收尾本身被打断。现改为每种信号只发一次：HUP，0.5 秒后仍在的发 TERM，满 1 秒发 KILL（`containment.rs`），该用例改为收尾 0.2 秒的确定性用例并覆盖 TERM 阶段。
