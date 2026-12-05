# 虚拟机跨平台回归：Linux 执行手册

执行方案见 `docs/plan/vm-cross-platform-regression.md`；本目录是执行用的配置与脚本。

| 文件 | 用途 |
|---|---|
| `lima/<发行版>.yaml` | U24 / U22 / DEB13 / F43 / ARCH 的 Lima 配置：arm64 + vz、4 核 4GiB 40GiB、不挂载宿主目录 |
| `lima/toolchain.yaml` | 各配置经 `base` 引入的共用工具链：Node 22、rustup 稳定版、uv |
| `snapshot.sh` | 把工作树（含未提交改动）打成 tar.gz，拷进虚拟机构建 |
| `results-schema.md` | 各执行者统一的结果 JSON 格式 |

各发行版额外装：编译依赖（gcc/make、pkg-config、libcap 开发包）、python3、procps、bash、zsh、fish、git、curl、psmisc；
U24 另装 podman（S4）、xvfb 与 Electron 运行库（桌面 E2E，A4）。

## 1. 建机

```bash
cd <仓库根>
limactl create --name u24 --tty=false scripts/vm-regression/lima/ubuntu-24.04.yaml
limactl start u24          # 首次启动会跑 provision（装包、Node、rustup、uv），约 5–10 分钟，等它返回
```

其他发行版同理：`u22`←`ubuntu-22.04.yaml`、`deb13`←`debian-13.yaml`、`f43`←`fedora-43.yaml`、`arch`←`archlinux.yaml`。
配置改过后先 `limactl validate scripts/vm-regression/lima/<文件>.yaml`。

- **基线快照**：vz 不支持 `limactl snapshot`（只有 qemu 支持）。装完依赖后 `limactl stop u24 && limactl clone u24 u24-base`，
  需要回滚时删掉 `u24` 再 `limactl clone u24-base u24`。
- **Arch**：上游模板的 aarch64 镜像是 2022 年的 Arch Linux ARM 社区镜像，provision 会先刷新密钥环再整体升级，可能失败；
  失败记 `env`，不阻塞其他发行版。
- provision 失败时看 `limactl shell u24 -- sudo cat /var/log/cloud-init-output.log`（Lima 的 boot 日志在
  `~/.lima/u24/serial*.log`）。

## 2. 拷源码

```bash
scripts/vm-regression/snapshot.sh /path/to/source.tar.gz
limactl copy /path/to/source.tar.gz u24:/tmp/source.tar.gz
limactl shell --workdir / u24 -- bash -lc 'rm -rf ~/src && mkdir -p ~/src && tar -xzf /tmp/source.tar.gz -C ~/src'
```

源码在虚拟机本地盘 `~/src/cosir`（不在挂载上构建）。快照没有 `.git`，`run_all` 的 `git_head` 记为 `unknown`，
在结果的 `meta.notes` 里写快照文件名与宿主 `git rev-parse HEAD`。

## 3. 构建与跑

以下命令都在 `limactl shell --workdir / u24 -- bash -lc '…'` 里执行（`-l` 让 `~/.cargo/bin`、`~/.local/bin` 进 PATH；
不带 `--workdir` 时 Lima 会试图进入宿主当前目录，虚拟机里没有它）。

```bash
cd ~/src/cosir
export CARGO_BUILD_JOBS=4
cargo build -p cosir-terminal-worker                      # 产出 target/debug/terminal-worker 与 cosir-bwrap

# N1 Worker 测试
cargo test -p cosir-terminal-worker --no-fail-fast 2>&1 | tee ~/n1.log
# S1 探测（退出码 0 支持 / 3 确定不支持）
target/debug/terminal-worker --probe-sandbox; echo "exit=$?"

# N2 后端全量（Linux 直跑后端必须显式给数据根）
cd apps/backend && uv sync --frozen
CODING_AGENT_DATA_DIR=$HOME/cosir-pytest-data uv run pytest -q -rs 2>&1 | tee ~/n2.log

# E1–E3 端到端（结果 JSON 见 results-schema.md）
uv run python tests/e2e_real/run_all.py --env U24-default --work-dir ~/e2e/U24-default --out ~/e2e/U24-default.json
# E6 性能基线（只 U24）
uv run python tests/e2e_real/run_all.py perf --env U24-default --work-dir ~/e2e/U24-perf --out ~/e2e/U24-perf.json
SLOW_SQL_MS=30 uv run python tests/e2e_real/run_all.py perf --env U24-slowsql --work-dir ~/e2e/U24-slowsql --out ~/e2e/U24-slowsql.json
```

取回结果：`limactl copy u24:/home/$(whoami).linux/e2e/U24-default.json ./`（虚拟机里的用户主目录是
`/home/<宿主用户名>.linux`，以 `limactl shell u24 -- bash -lc 'echo $HOME'` 为准）。

### 桌面 E2E（A4，只 U24）

```bash
cd ~/src/cosir/apps/desktop
npm ci
npm run build
xvfb-run -a npx playwright test -c playwright.desktop.config.ts desktop-smoke
```

## 4. 注意

- 改 sysctl 的用例（S2、S3）跑完恢复原值；结果文件按配置分开（`U24-default.json`、`U24-userns-unrestricted.json`）。
- 同一时刻至多两台在编译（方案 §4.2）；`CARGO_BUILD_JOBS=4` 与 4 核配置对应。
- Ubuntu 的 `/etc/zsh/zshrc` 遇到 compaudit 不安全目录会停在提问上，zsh 相关用例超时先按
  `.github/workflows/desktop-host.yml` 的「Install zsh」一步收回写权限。
- 收尾：`limactl delete -f u24 u24-base`，不留后台进程。
