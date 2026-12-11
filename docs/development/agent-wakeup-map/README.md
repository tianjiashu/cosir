# Agent 唤醒地图

讲清后端多 Agent 调度链路的一套离线 HTML：**谁能叫醒 Agent、人怎么拍板、下级的结果怎么回来**。
双击 `index.html` 即可在浏览器里看，不依赖网络和服务。

| 页面 | 讲什么 |
| --- | --- |
| `index.html` 总览 | 所有消息进同一个外部队列，调度员按此刻的阶段（运行中 / 挂起 / 空闲）决定投递、唤醒、开新 Run 或不动 |
| `1-wake-rules.html` 唤醒规则 | 可点的矩阵：10 种消息情形 + 16 种系统通知 × 会话状态，每格是真实规则函数算出的结果 |
| `2-decisions.html` 等人拍板 | 提问、终端审批、提议卡三套机制并排；用户不答、停止、已知问题 |
| `3-delegate.html` 子 Agent | 委派当场完成；每个 Run 落定汇报一次；最终 / 已暂停 / 中间三种结局 |
| `4-background.html` 后台命令 | 转后台不挂起，Run 可先结束；结论回投；wait_messages 挂起等 |
| `5-start-session.html` 子会话 | user_asked / own_initiative 两种开法；提议卡三种去向；与子 Agent 的归属对比 |
| `6-stop.html` 停止与刹车 | 停主会话、停子 Agent、上游收回各波及谁；连续自动 Run 的额度 |

除矩阵页外都是分步演示：点「下一步」或用方向键，图上亮一段，右侧换成这一步的关键源码。

## 重新生成

源码变了就重新生成（需要后端依赖，`uv sync` 过即可）：

```bash
cd apps/backend && uv run python ../../docs/development/agent-wakeup-map/tooling/build.py
```

生成脚本会自动设置临时的 `CODING_AGENT_DATA_DIR`，不碰本机数据。

## 怎么防止讲解与代码漂移

- **代码块从源码抽取，不手抄。** `tooling/snippets.py` 按文本锚点定位行号：锚点找不到、或出现不止一次，生成直接失败，
  提示哪个文件哪个锚点要更新。段与段之间自动标出「省略 N 行」。
- **矩阵由真实规则函数算出。** `tooling/matrix.py` 为每种消息构造真实的 `SessionMessage`，在每种会话状态下调用
  `Action.decide`，并用 `sys.settrace` 记录 `decide`、`SessionMessage.wakes`、`PendingMessages.from_principal`
  实际执行到的行，页面上亮的就是这些行。
- **结论有断言。** 生成时断言：通知种类与 `NOTICE_WAKE_SCOPES` 一一对应；额度「用完」两种成因判定相同；
  已知问题那一格确实是 `Stay(held=True)`；判断链的每一句与真实结果一致。规则改了，断言失败，页面不会悄悄讲错。

## 目录

```text
tooling/
  build.py        生成入口：拼外壳、贯穿故事、导航
  shell.html      共用外壳与样式
  stepper.js      分步演示脚本（键盘、URL hash 同步）
  svg.py          画图原语：方框、菱形、折线箭头、泳道、状态条、标签
  snippets.py     按锚点抽取源码并着色
  matrix.py       用 Action.decide 算唤醒矩阵
  pages/          每页一个模块：图 + 步骤 + 每步的源码锚点
```
