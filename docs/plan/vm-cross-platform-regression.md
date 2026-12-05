# 虚拟机跨平台回归方案

在本机虚拟机上补 CI 覆盖不到的平台差异：arm64 Linux、多发行版与内核配置、桌面版 Windows 11。本文是执行方案；
结果回填各用例的「结论」列，Linux / Windows 的实机验收结论同步到 `docs/development/terminal-permissions.md`。

## 1. 目标与边界

**要回答的问题**

1. 终端沙箱在不同发行版、内核配置、CPU 架构上，探测结论是否如实（只出现「支持」「确定不支持」，不出现误判），
   支持时隔离是否真的成立，不支持时产品是否正确降级。
2. 命令与会话结束、后端退出、宿主崩溃时，各平台都不留孤儿进程。
3. 后端在 Linux / Windows 上的路径、文件身份、编码、shell 环境行为符合代码里写明的契约。
4. 桌面宿主在 Linux（非发布平台，只求不坏）与 Windows 11 桌面版上的窗口、托盘、退出、文件出口、内置浏览器、终端交互。

**不做**

- 不测性能上限与长时间稳定性（`perf.py` 只取基线，不设门槛）。
- 不测 Windows 10：ARM Mac 上没有正式的 Windows 10 ARM，ConPTY 重排（Win10）仍靠真机或云主机。
- 不测安装包：仓库没有安装包配置（`apps/desktop/package.json` 的 `build:bundle` 只暂存后端与 Worker）。
- 不把虚拟机接进 CI：本方案是本机回归，结论稳定后再决定哪些用例值得进 CI。

## 2. 现有覆盖与缺口

| 层 | CI 现状（`.github/workflows/`） | 虚拟机要补的 |
|---|---|---|
| Rust Worker | `desktop-host.yml:100-121` 三平台 `cargo test`，全是 x86_64（macOS 除外） | arm64 Linux 全部沙箱路径（seccomp aarch64 分支从未运行，`linux_seccomp.rs:61-64`）；探测「确定不支持」在 Linux 上没有任何测试；AppArmor / userns 被禁 / SELinux / tmpfs `/tmp` / fuse 挂载；Windows Job Object、ConPTY、Ctrl+C 没有 Rust 测试 |
| 后端 | Linux 跑全量，Windows / macOS 只跑终端等子集（`desktop-host.yml:168-193`，注释说明 Windows 全量会报出一大片） | Windows 全量（文件身份、受保护路径、junction 对抗、工作区文件）；arm64；多发行版 shell 与登录环境；非 UTF-8 控制台代码页；共享挂载 / FAT / casefold 文件系统 |
| 桌面 | desktop job 只有 Windows 与 macOS（`desktop-host.yml:201-208`），E2E 一律隐藏窗口；`browser-engine` 在 Windows 上 `continue-on-error`（`:258-263`）；`terminal-paste`、`terminal-approval-input`、`browser-corners`、`dock-agent-browser-tab`、`composer-images` 不在任何 CI 里；vitest 只跑约 4 个文件 | Linux 桌面整链路；可见窗口下的浏览器面板；Windows 11 桌面版（不是 Server）上的托盘、外框、剪贴板、注销关机；宿主崩溃时 Worker / 交互终端 / MCP 孙进程的收尾（现有启动冒烟只在 ready 时取进程树，那时这些进程还不存在） |
| 端到端 | 无 | 真实后端 + 假模型 + 真实 Worker 的业务场景（复用 `8850f90c:tmp-linux-e2e/`，见 §5.3） |

Linux 实机验收目前只有 Ubuntu 22.04 x86_64（`terminal-permissions.md:70`，原文「aarch64 与其他发行版未实测」）。

## 3. 环境矩阵

宿主：Apple Silicon，24 GB 内存、15 核。Linux 用 Lima（已装 2.3.0），Windows 用 UTM 或 VMware Fusion。
并发上限见 §4.2。

| 代号 | 系统 | 关键配置 | 主要用途 |
|---|---|---|---|
| U24 | Ubuntu 24.04 arm64 | 默认 `kernel.apparmor_restrict_unprivileged_userns=1` | 探测「确定不支持」与降级；切换 sysctl 后的「支持」 |
| U22 | Ubuntu 22.04 arm64 | 默认无 AppArmor userns 限制 | 与已有 x86_64 验收对照的 arm64 基线 |
| DEB13 | Debian 13 arm64 | `/tmp` 为 tmpfs；`/bin/sh` 为 dash；可设 `kernel.unprivileged_userns_clone=0` | 挂载差异、userns 被禁 |
| F43 | Fedora 43 arm64 | SELinux Enforcing；`/bin/sh` 为 bash | SELinux、bash 集成（`/etc/bashrc`、vte.sh） |
| ARCH | Arch Linux arm64（可选） | 滚动内核 | 新内核回归；最小安装缺依赖的提示 |
| W11 | Windows 11 ARM | 中文系统一份、日文代码页切换一次 | Job Object、ConPTY、Windows 全量后端、桌面版行为；x64 产物走模拟、arm64 原生构建各跑一次 |

**环境规约**

- 工作区与数据根放在虚拟机本地盘（Lima 默认把宿主主目录挂成只读的 virtiofs），挂载目录只在 §5.2 S12 与 §5.4 P3 里用。
- 数据根一律显式设 `CODING_AGENT_DATA_DIR`（Linux 不设会直接报错，这本身是 B1 用例）。
- 每台虚拟机装完依赖后做一次快照，用例之间按需回滚，改 sysctl 的用例结束后恢复。
- 依赖：Linux 需要 `libcap-dev`/`libcap-devel`、pkg-config、python3、procps、bash、zsh、git、curl、Rust、uv、Node；
  W11 需要 Rust（msvc）、uv、Node、Git Bash。缺测试依赖导致的失败不算产品缺陷，记成环境问题。
- 源码从宿主同步一份到虚拟机本地盘再构建（不在只读挂载上构建）。

## 4. 一次性执行编排

一次启动、全部阶段跑完，由主 Agent 编排、8 个子 Agent 执行。人只在开跑前给齐授权、中途装一次 Windows。

### 4.1 角色与分工

每个虚拟机只归一个子 Agent，互不共享状态；子 Agent 只改自己虚拟机里的源码副本，仓库只由主 Agent 与 A0 改。

| 子 Agent | 负责 | 用例 | 依赖 |
|---|---|---|---|
| A0 准备 | 端到端脚本移入仓库并按 §5.3 适配；每个发行版的 Lima 配置（依赖、4 GB 内存、本地盘）；源码快照打包；结果格式 | — | 无 |
| A1 Ubuntu 24.04 | 默认配置与改 sysctl 后的全部探测、降级、隔离 | N1–N4、S1–S11、S14、E1–E4、E6、P1、P3 | A0 |
| A2 Debian 13 | userns 被禁、tmpfs `/tmp`、挂载差异、dash | N1–N2、S3、S7–S10、S12、E1–E2、P3 | A0 |
| A3 Ubuntu 22.04 → Fedora 43 → Arch | 依次建、跑完即删：arm64 基线、SELinux、shell 矩阵、新内核 | N1–N2、S7–S10、S13、E1–E2、P1–P2 | A0 |
| A4 Linux 桌面 | 复用 A1 的虚拟机，Xvfb 下跑桌面 E2E | UI1–UI6、UI9（Linux 部分） | A1 跑完 |
| A5 Windows 命令行 | 经 OpenSSH 跑全部命令行用例 | N1–N3、N5、S15、E1–E5、P4–P6、UI1–UI6、UI9 | 用户装好 W11 |
| A6 Windows 界面 | 经截屏操作 UTM 窗口做人工类用例；Linux 的外框与托盘同样在这里补 | UI7、UI8、UI10–UI12 | A5 跑完 |
| A7 复核 | 不看执行者结论，对每条「缺陷」独立复现一次、对第 6 节每条疑似缺陷给出确认或否定 | 第 6 节 | 全部执行完 |

主 Agent：派发、盯资源、汇总结果回填本文与 `terminal-permissions.md`，不亲自执行用例。

### 4.2 时间线与资源

宿主 24 GB 内存、15 核。同时运行的虚拟机不超过三台：Linux 各 4 GB，Windows 8 GB；Rust 与 Electron 构建错开，
同一时刻至多两台在编译。

| 时段 | 并行内容 | 预计 |
|---|---|---|
| T0 | A0 准备；用户同时下载并安装 Windows（约 1 小时，见 4.3） | 1–1.5 小时 |
| T1 | A1、A2、A3 并行（三台 Linux） | 3–4 小时 |
| T2 | A4（A1 的虚拟机）与 A5（W11）并行；A3 的后续发行版若未跑完继续 | 3–4 小时 |
| T3 | A6；完成后 A7 复核 | 2–3 小时 |
| T4 | 主 Agent 汇总、回填文档、给出缺陷清单 | 0.5 小时 |

总计约 10–12 小时墙钟时间，可以过夜跑；其中需要用户在场的只有 T0 装 Windows 与 T3 开头的确认。

### 4.3 开跑前一次给齐的授权

以下事项不能由 Agent 代办或需要用户点头，开跑前一次确认：

1. 用 Homebrew 安装 UTM；Lima 下载各发行版官方云镜像（每个约 600 MB）。
2. 下载 Windows 11 ARM 镜像（微软官网，约 6 GB），安装时的许可条款由用户本人接受；安装完由用户开启 OpenSSH 服务、
   建一个测试账户（密码由用户设置、写进 W11 的本地配置，不进对话）。
3. A6 用截屏操作 UTM 窗口：需要用户授权电脑操作对 UTM 的访问；期间屏幕上会出现虚拟机窗口。
4. 虚拟机内的 `sudo`、改 sysctl、装包只作用于虚拟机本身，不碰宿主系统。

### 4.4 规则

- **只测不修**：发现的缺陷只登记（现象、复现命令、日志路径），不改产品代码；修复按第零铁律另立任务。
- **失败分类**：每条失败先判是产品缺陷、测试写法问题还是环境问题；同一用例最多重跑一次，两次不一致记为不稳定。
- **时限**：每个子 Agent 有时间上限（A1–A3 各 5 小时，A5 5 小时，A6 3 小时），超时交回已完成的结果与卡住的位置。
- **证据**：结果统一写成 JSON（用例、环境、结论、证据路径、日志摘录），原始日志、截图、trace 放 scratch。
- **收尾**：跑完删除 Linux 虚拟机，保留 W11 快照；不留后台进程。

## 5. 回归用例

判定统一：每条用例给「预期」与「判定」；出现与预期不符记缺陷，附日志路径与复现命令；环境缺依赖记环境问题。
用例编号：N 原生套件、S 沙箱与进程、E 端到端、P 后端平台契约、UI 桌面；缺陷编号 R / B / H 见第 6 节。
自动化程度：A = 脚本可判定；S = 半自动（脚本执行、人看结果）；M = 人工。

### 5.1 原生测试套件（每台虚拟机）

| ID | 内容 | 环境 | 判定 | 自动化 |
|---|---|---|---|---|
| N1 | `cargo test -p cosir-terminal-worker --no-fail-fast` | 全部 | 全过；重点看 `sandbox_permissions.rs` 的 raw_clone（arm64 用 clone 号 220，`:369`）、socketpair、两个私有回环用例 | A |
| N2 | 后端全量 `uv run pytest -q -rs`（Worker 先构建） | Linux 全部、W11 | Linux 全过；W11 首次跑出的失败逐条分类：产品缺陷 / 测试写法默认 Unix / 环境，后两类不阻塞但要登记 | A |
| N3 | 前端 `vitest run tests/unit` 全量、`tsc --noEmit` | U24、W11 | 全过（CI 只跑其中约 4 个文件） | A |
| N4 | 构建变体：`COSIR_SKIP_BWRAP_BUILD=1` 构建后跑探测；对正式构建的 `cosir-bwrap` 跑 `ldd` | U24 | 探测退出码为 3 且 stderr 说清楚原因（现状见缺陷 R1）；`ldd` 列出 libcap.so.2，记入发布约束 | S |
| N5 | W11 上 `uv sync --frozen` | W11（arm64 原生 Python） | 记录 httptools 是否需要从源码编译（lock 里没有 win_arm64 wheel，缺陷 B4） | S |

### 5.2 终端沙箱与进程清理（Linux 重点）

驱动方式：直接跑 `terminal-worker --probe-sandbox`；单条命令用小脚本照 `tests/sandbox_permissions.rs:44-97` 写帧驱动。

| ID | 场景 | 环境 | 步骤 | 预期 / 判定 | 自动化 |
|---|---|---|---|---|---|
| S1 | 探测：默认配置 | U24 | `--probe-sandbox; echo $?` | 退出 3，stderr 带 bwrap 原因；出现 0 或 1 为缺陷 | A |
| S2 | 探测：解除 AppArmor 限制 | U24 | `sysctl kernel.apparmor_restrict_unprivileged_userns=0` 后再探 | 退出 0 | A |
| S3 | 探测：userns 被禁 | U24、DEB13 | `user.max_user_namespaces=0`；DEB13 另测 `kernel.unprivileged_userns_clone=0` | 退出 3 | A |
| S4 | 探测：容器内 | U24 + podman | 在容器里跑探测 | 退出 3（`--proc` 挂不上）；不能是 0 | S |
| S5 | 降级链路 | U24 默认配置 | 起后端，等探测落定后新建会话 | 新会话默认完全访问；切到请求批准返回 409；配置页说明不支持原因 | A |
| S6 | 探测未落定时建会话 | U24 默认、W11 | 后端 ready 后立刻 `PUT unstarted-session` 并发一条终端命令 | 不应出现「会话卡在请求批准、每条命令都报不支持」（缺陷 B1） | A |
| S7 | 支持时的隔离 | U22、U24（解除限制）、DEB13、F43 | 写可写根外、读系统 `.cosir`、写 `~/.cosir`、连宿主 localhost、建 Unix socket、`unshare -U` | 全部被拒；本机回环在沙箱里是私有的（命令里起的服务能连，宿主的连不到） | A |
| S8 | 日常写法 | 同 S7 | 端到端脚本 T3：stderr 重定向、`mktemp`、python pty、git、npm install 到工作区 | 全过 | A |
| S9 | 停止的宽限 | 同 S7 | 受限模式跑 `trap 'echo bye' TERM; sleep 60`，后端停止 | 收尾语句执行；1 秒内结束 | A |
| S10 | 不留孤儿 | 同 S7 | 受限模式起 `setsid`、`nohup`、忽略信号的 fork 炸弹后分别 shutdown、关 stdin、`kill -9` worker | `pgrep -f <标记>` 为空 | A |
| S11 | 两个已知差异钉成断言 | U24 | 命令自己 `kill -TERM $$`；命令退出后留后台进程 | 受限档报 `exit_code=143`、完全访问档报 `signal=15`；残留进程无宽限直接结束——与 `terminal-permissions.md:50` 一致即通过 | A |
| S12 | 挂载差异 | DEB13、U24 | `/tmp` 为 tmpfs；`$HOME` 下挂一个 fuse 目录；工作区放在 virtiofs 挂载上 | 探测 0；S8 通过；不出现 "Can't remount readonly" | S |
| S13 | SELinux | F43 | Enforcing 下跑 N1、S7、S8 后 `ausearch -m avc -ts recent` | 无 bwrap / worker 相关拒绝 | S |
| S14 | 联网档兼容性 | U24（解除限制） | `in_sandbox` 联网档跑 `ip addr`、`node -e "os.networkInterfaces()"`、无头 Chromium | 记录结果；失败的项决定接受还是放开（缺陷 R2） | S |
| S15 | Windows Worker | W11 | 会话模式 ConPTY 输入、调整尺寸、Ctrl+C 打断 `ping -t`；关会话后 `tasklist` 无残留；受限模式报 `start_failed`、探测退出 3；`raw_args` 下 cmd 引号 | 全部如预期；停止无宽限是已知差异（R3），记录不判缺陷 | S |

### 5.3 真实后端端到端

骨架：提交 `8850f90c` 的 `tmp-linux-e2e/`（`harness.py` 拉起真实后端与隔离数据根、`fake_llm.py` 按关键字驱动的假模型、
`functional.py` S1–S8、`terminal_scenarios.py` T1–T6、`perf.py`）。先移进仓库内一个正式位置（建议
`apps/backend/tests/e2e_real/`，与 pytest 隔离，不进默认收集），再做以下适配：

1. Worker 路径改读环境变量（Windows 带 `.exe`）。
2. 假模型下发的命令按宿主平台选 POSIX 版或 PowerShell 版。
3. 找孤儿进程改用 psutil（现在用 `ps -axo`，busybox 与 Windows 都不行）。
4. 沙箱不支持时 T3 改为断言「新会话默认完全访问」，不判失败。
5. 结果输出 JSON，便于回填本文。

| ID | 场景 | 环境 | 判定 | 自动化 |
|---|---|---|---|---|
| E1 | functional S1–S8：工具调用全链路、实时与冷重建一致、委派汇报、中途停止、终端审批与插话取代批准、附件、三会话并发、优雅退出后重启冷重建一致 | U24、DEB13、F43、W11 | 全 PASS；后端日志无 ERROR / Traceback | A |
| E2 | terminal_scenarios T1–T6：超长输出落进临时目录、后台命令回投、沙箱日常写法、fork 清理、灾难性正则、往终端填命令；结束后无孤儿 | 同上 | 同上 | A |
| E3 | 同批调用均分篇幅（本次改动）：8 个、25 个并行终端调用 | U24、W11 | 每条不超过份额、全文文件逐字节相等、每个调用一份；与 macOS 上的结果一致 | A |
| E4 | 启动与退出：不设数据根启动；关 stdin；`kill -9` harness | Linux 全部、W11 | Linux 不设数据根立即报错退出，W11 落到 `%USERPROFILE%\.cosir`；关 stdin 15 秒内退出码 0、bootstate `stopped`；无 Worker / MCP 残留 | A |
| E5 | MCP stdio：Linux `npx`、W11 `npx.cmd` 服务 | U24、W11 | 连接、调用、空闲回收；后端退出后无子进程残留 | A |
| E6 | 性能基线：`perf.py` + slowsql | U24 | 只记录心跳 p99 / 最大值，作为 arm64 基线 | A |

### 5.4 后端平台契约

| ID | 场景 | 环境 | 预期 / 判定 | 自动化 |
|---|---|---|---|---|
| P1 | shell 矩阵：默认 shell 分别为 bash、zsh、fish、dash | U24、F43、ARCH | 登录环境合并后 PATH 正确（日志有 `login_shell_env_resolved`）；bash / zsh 集成进入 ready、started/returned 成对；fish 报 `unsupported_shell` 但可正常交互；zsh 人为制造 compaudit 不安全目录时不卡住 | A |
| P2 | 登录环境取不到 | 去掉 `/usr/bin/printf` 的最小环境（或 NixOS） | 只出 warning、不挡启动（缺陷 B5） | S |
| P3 | 文件系统矩阵 | U24（virtiofs、tmpfs、loop FAT、casefold ext4）、W11（FAT U 盘镜像、网络盘） | 添加工作区、读写、越界与符号链接对抗；inode 为 0 的卷明确拒绝，越界路径不放行 | S |
| P4 | 编码 | W11 中文、日文代码页 | `dir`、`type`、PowerShell `Out-File`（UTF-16）输出在卡片与模型正文里不乱码（缺陷 B2） | S |
| P5 | 换行 | W11 | CRLF 文件经 `edit_file`、`apply_patch` 后换行保持 | A |
| P6 | 文件监听 | W11 | 保留 mtime 的覆盖写入能被察觉（缺陷 B3） | A |

### 5.5 桌面宿主

Linux 用 `xvfb-run` 跑 Playwright；W11 先跑隐藏窗口用例，再做可见窗口与人工部分。

| ID | 场景 | 环境 | 预期 / 判定 | 自动化 |
|---|---|---|---|---|
| UI1 | 宿主崩溃不留孤儿：先开交互终端、跑一条长 `execute_terminal`、启用 stdio MCP，再强杀 Electron 主进程 | U24、W11 | 30 秒内后端、Worker、shell、MCP 全部消失（扩展 `scripts/verify-desktop-launch.mjs`）；Windows 上验证 AGENTS.md 关于 Job Object 的描述（缺陷 H3） | A |
| UI2 | `desktop-smoke` 全套 | U24、W11 | 全过；退出耗时小于 11 秒 | A |
| UI3 | `browser-engine` 全套，重点 `:782` 后台标签截图、`:686` body 滚动、`:1327`/`:1446` 跨站 iframe；另手动跑 `scripts/test-browser-native.mjs` | U24、W11 | 全过（W11 视同去掉 `continue-on-error`）；不过的收集 trace | A |
| UI4 | CI 之外的 spec：`terminal-paste`、`terminal-approval-input`、`browser-corners`、`dock-agent-browser-tab`、`composer-images` | U24（W11 跳过的照旧） | 全过 | A |
| UI5 | 后端崩溃恢复：ready 后杀后端两次 | U24、W11 | 第一次恢复 ready，第二次 failed，点重试回到 ready；desktop 日志 `backend_crash_recovery_started` 只出现一次 | S |
| UI6 | 单实例与数据根 | U24 | 二次启动只唤起已有窗口；数据落在 `~/.config/Cosir/.cosir`（显式数据根时随之隔离） | A |
| UI7 | 窗口外框 | U24、W11（亮 / 暗） | Linux 只有一套原生标题栏与菜单栏、页面顶部不被遮挡；W11 按钮颜色正确、标题栏一行的按钮可点（实际点击，拖动区吞点击 Playwright 测不出） | M |
| UI8 | 托盘与找回窗口 | U24（GNOME 无托盘扩展 / 有 AppIndicator）、W11 | 关窗后能找回窗口；托盘「退出并停止运行」走退出确认（缺陷 H1） | M |
| UI9 | 文件出口 | U24、W11 | W11 打开 `.lnk`、`.ps1`、`.url` 弹确认、默认在文件夹中显示、缩略图可出；Linux 打开 `.desktop` 与无后缀可执行文件弹确认，不显示快速查看与缩略图入口 | S |
| UI10 | 终端交互（AGENTS.md Windows 待办） | W11 | PowerShell、cmd、Git Bash 下多行粘贴确认；调整面板高度后不出现重复行；`C:\Users\带 空格\…` 路径链接可点；复制输出粘到记事本换行正确 | M |
| UI11 | 快捷键 | U24、W11 | `shortcuts.ts` 中 `other`/`linux` 分写的键逐条点验；德语键盘 AltGr 输入 `@` 不被吞 | M |
| UI12 | 注销与关机 | W11 | 运行中注销或关机不出现「应用阻止关机」，后端与终端子进程不残留（缺陷 H2） | M |

## 6. 待验证的疑似缺陷

调研中发现、代码证据已核对、需要虚拟机确认的问题。确认后按第零铁律另立任务修复，本方案不改代码。

| 编号 | 现象 | 证据 | 置信度 | 验证用例 |
|---|---|---|---|---|
| R1 | 探测把「准备失败」报成「确定不支持」：`command()` 的任何错误（含 seccomp 临时文件写失败、路径校验）与沙箱里 sh 的任何非 0 退出（含 `cosir-bwrap` 未编进时的 panic）都返回 Refused；后端会在整个进程里缓存，新会话降成完全访问。与同文件「准备失败不能当拒绝」的说明不一致 | `apps/terminal-worker/src/sandbox/mod.rs:64-71`、`:109-116`；`bwrap.rs:32-41` | 中 | N4、S1–S4 |
| R2 | Linux 联网档的 seccomp 仍拒绝 AF_NETLINK 与非 stream 的 socketpair，`ip`、`getifaddrs`、Chromium 可能失败；macOS 联网档无此限制，文档没写这一后果 | `linux_seccomp.rs:34-53` | 中低（可能有意） | S14 |
| R3 | Windows 停止直接 `TerminateJobObject`，无宽限，命令收尾跑不到；Rust 层无测试 | `process/containment.rs:454` | 中（行为差异） | S15 |
| B1 | 后端启动后沙箱探测还没落定时建的会话默认落成请求批准并持久化；新会话页反复复用它，在不支持沙箱的机器上每条命令都报不支持，直到用户手动切换 | `service/session/session_service.py:681-687`；`execute_terminal.py:358-361` | 中 | S6 |
| B2 | 输出解码先试 GBK 再试本机编码：日文 / 韩文 Windows 输出被误判成 GBK；UTF-16 输出按 `\n` 切行会解坏 | `tools/terminal_runtime/command/output_decoder.py:26` | 中 | P4 |
| B3 | 文件版本里的 `st_ctime_ns` 在 Windows 上是创建时间，保留 mtime 的覆盖写入察觉不到，与 `file_watch.py` 的说明冲突（docstring 漂移） | `service/workspace_files/content/file_content.py:35` | 中 | P6 |
| B4 | httptools 在 lock 里没有 win_arm64 wheel，Windows ARM 原生 Python 安装需要 MSVC | `apps/backend/uv.lock:738` | 高 | N5 |
| B5 | 登录环境合并写死 `/usr/bin/printf`、`/usr/bin/env -0`，NixOS / busybox 上必然失败，从图形界面启动时 PATH 退化 | `tools/shell/login_environment.py:101` | 低–中 | P2 |
| H1 | Linux 关窗只隐藏，GNOME 默认无托盘、AppIndicator 不发 click，找回窗口只能再次启动应用 | `electron/main/window.ts:54-59`、`tray.ts:35` | 中（Linux 非发布平台） | UI8 |
| H2 | 没有 `session-end` / `query-session-end` 处理，Windows 注销或关机时关窗被拦成隐藏，可能阻止关机、后端不走优雅退出 | 全仓无对应处理；`window.ts:54-57` | 中低 | UI12 |
| H3 | AGENTS.md 与 `backend/process.ts:27-28` 说宿主崩溃时后端连同子进程被 Job Object 结束；若 libuv 的 Job 允许脱离，Worker、MCP 孙进程实际靠管道 EOF 与 Worker 自己的 Job 收尾。现有冒烟测不到 | `apps/desktop/electron/main/backend/process.ts:27-28` | 中低（libuv 行为未在仓内核实） | UI1 |

## 7. 产出与验收

- 每条用例的结论（通过 / 缺陷 / 环境问题 / 跳过及理由）回填到本文第 5 节表格末尾的「结论」列（执行时追加）。
- 原始证据放 scratch（日志、JSON 结果、截图、trace），文档里只引用路径与摘要。
- Linux 与 Windows 的实机验收段落更新到 `docs/development/terminal-permissions.md`，写明系统版本、内核、架构、构建哈希与通过数，
  替换「aarch64 与其他发行版未实测」。
- 第 6 节确认为缺陷的条目各自立任务；被否定的条目注明证据后删除。
- 本方案通过的标准：§5.1–§5.4 的 A 类用例在 U24、DEB13 与 W11 上全部有结论，且没有未登记的失败；M 类用例至少在 W11 上完成一遍。

## 8. 执行结论（2026-12-04）

被测版本：源码快照（`d957bb31` 加当时未提交改动，00:19 打包）；之后工作树里的改动未覆盖。Windows（A5/A6）按用户决定本次不跑；
Arch 官方 aarch64 镜像在 vz 下无法启动，记环境问题，其 shell 矩阵改在 Ubuntu 22.04 上补跑。证据在本机 scratch
`vm-regression/{a1,a2,a3,a4,a7}/`，每条缺陷由 A7 独立复现或否定。

| 环境 | 结果 |
|---|---|
| Ubuntu 24.04 | 27 条结论：21 通过、5 失败、1 跳过；桌面 13 条：9 通过、2 失败、1 环境、1 跳过 |
| Debian 13 | 227 条：216 通过、9 失败、2 跳过 |
| Ubuntu 22.04 / Fedora 43 / Arch | 201 条：175 通过、15 失败、10 环境（Arch）、1 跳过 |

全部环境通过的主线：Worker 原生测试 78/78、沙箱隔离（S7）、进程清理（S10）、端到端 E1–E3（含同批调用均分篇幅）、
探测三态与降级（S1–S5）、宿主崩溃与后端崩溃恢复（UI1、UI5）、browser-engine 59/59。

**确认的缺陷**（按根因合并，严重度按对用户的实际影响）：

| 组 | 内容 | 关键位置 | 严重度 |
|---|---|---|---|
| G1 seccomp 过严 | 两个沙箱档都拒 `socketpair(SEQPACKET/DGRAM)`、`socket(AF_NETLINK/AF_UNIX)`：沙箱内 cargo / rustc 构建失败（Rust `Command` 带 `pre_exec` 时用 SEQPACKET pair），`ip`、`os.networkInterfaces()`、无头 Chromium 不可用 | `apps/terminal-worker/src/sandbox/linux_seccomp.rs:34-53` | Linux 上高 |
| G2 沙箱能力判定与默认权限 | R1 探测把准备失败、组件崩溃报成确定拒绝并整进程缓存；B1 探测未落定时建的会话冻结为请求批准、新会话页复用它；N6 界面只说「不支持」不说原因 | `sandbox/mod.rs:109-116`、`session_service.py:681-687`、`terminal-permission-selector.tsx:48-52` | 中 |
| G3 停止信号序列 | 执行模式与会话模式共用 HUP→TERM→KILL：只处理 TERM 的命令（uvicorn、Node 服务、测试运行器）收尾不执行；Windows 直接结束作业、无宽限（R3，需实机） | `process/containment.rs:145-148`、`:447-456` | 中低 |
| G4 输出解码 | 先试 GBK：日文、韩文、俄文本机编码整行解坏；UTF-16 不在候选内 | `command/output_decoder.py:26` | 非中文 Windows 用户高 |
| G5 登录环境合并 | 首尾标记相同，dash 作登录 shell 时 `_=<标记>` 让解析提前结束，静默丢失 PATH 等 | `tools/shell/login_environment.py:100`、`:126-127` | 低 |
| G6 文件版本签名 | 同尺寸改写落在时间戳同一粒度内察觉不到（Linux 1–4ms、FAT 2s）；Windows `st_ctime` 是创建时间；同一概念三份写法 | `file_content.py:32-36`、`file_version.py:23-30`、`utils/file_signature.py:30` | 低 |
| G7 其他 | 默认档写家目录缓存的工具失败（`uv venv` 等，提示缺口）；Run 列表按墙钟排序，时钟回拨即乱序；首条消息后极短窗口内新会话页复用同一会话；casefold 文件系统上 `canonical_path` 不给磁盘大小写；Linux 无托盘时关窗后应用内找不回窗口；httptools 无 win_arm64 wheel | `execution_policy.py:101-107`、`run_crud.py:280-283`、`session_record.py:44-57`、`file_identity.py:105`、`tray.ts:35`、`uv.lock:738` | 低 |

**否定或改写**：联网档 npm 失败（测试手搓了产品里不存在的策略，产品的联网档可写 `/`）；zsh 提问时 Agent 填入被当作回答
（填入前置条件挡住了）；Linux 停靠标签「移动目标」守卫失效（冻结帧内自洽，测试按 macOS 写）；H2、H3 只能 Windows 实机定论。

**应改测试而非产品**：假设纳秒时间戳的 4 个快速改写用例；依赖墙钟排序的 Run 顺序断言；`test_start_session` 等夹具在后台投影收尾前复原注册表；
桌面 E2E 的 terminal-permissions、terminal-approval-input 没按沙箱状态跳过；`browser-native` 的移动目标断言。

**docstring 漂移（只报告未改）**：`file_watch.py:8-10`（ctime 改不回去）、`file_identity.py:105`（取磁盘大小写）、
`login_environment.py`（`_` 会变成 `/usr/bin/env`）、`desktop/electron/main/backend/process.ts:27-28` 与 AGENTS.md 的 Job Object 描述（待 Windows 核实）。
