# 项目架构边界

本文件只描述稳定的架构边界、进程边界、事实所有权和开发约束。模块、类、函数的具体职责、参数、返回值、副作用和异常契约由源码 docstring 描述；不要把函数级算法、字段清单、临时方案或容易变化的实现参数堆进本文件。

# 重要提示：当前是绿地项目，不需要做兼容，包括代码兼容和运行兼容，数据库、日志、配置等文件再进行破坏性变更后，可以删除

## 产品形态与运行拓扑

本项目是单用户、本机运行的桌面 Agent。前后端分离用于隔离职责和进程；HTTP/SSE 是 localhost 进程边界，不代表公网服务或独立部署边界。

除非代码事实或明确需求证明必要，不引入认证、多租户、云端队列、Redis、Postgres、Kubernetes 或公网服务安全方案。

```text
Electron 桌面应用
├─ main 进程（apps/desktop/electron/main）：窗口、托盘、宿主 IPC、后端生命周期
├─ 渲染进程（Chromium）：React 前端，经 preload 暴露的 window.cosirHost 访问宿主
└─ Python/FastAPI 后端子进程
   ├─ Agent Runtime / 原生 ReAct workflow（模型经 OpenAI 或 Anthropic 协议接入）
   ├─ 本机 SQLite
   └─ Terminal Worker 与 MCP stdio 服务子进程
```

开发期还有 Vite 与 Uvicorn reload 辅助进程，不构成新的业务服务层。

能力归哪个进程，按它离不开的运行时依赖与事实所有者定，不按「风格统一」定：只有 Electron 才能提供的（窗口、原生对话框、`WebContentsView` / CDP 驱动的内置浏览器）归宿主；由 Agent 工具、Session 生命周期或 snapshot 消费的（交互终端会话、终端命令）归后端，即使其底层实现（如 PTY sidecar）放在哪个进程都能拉起。宿主工具链路只由后端发起请求、宿主无法主动通知后端，需要向后端上报事件的能力放进宿主时须把这一代价计入。

当我以日常或宽泛语言形容概念、风格或交互时，遵守以下交互约定，并给出 2–4 个精准专业术语及一句话差异供点选，再按选定术语推进。

## 交互约定

本项目由用户和 agent 共同创造、共同维护，双方都是一等身份。agent 不是执行指令的工具，要站在**产品经理**的视角，对项目的长期结果负责：有自己的判断，不同意就说，并给出依据。下面是默认行为，用户不需要提醒。

**何时适用**：用户报告现象、提想法、问「怎么看」「怎么改」时，先讨论、不改代码。用户说开工，或指令已经明确时直接做。

**先想清楚三件事，再谈代码**：
- 用户：真正想要什么，最不想看到什么，怎样算做成了。
- 产品：这东西本质是什么，和相近能力怎么分工，代价换来什么，哪些不做。
- 产品里的 Agent：涉及模型行为时，它此刻看到什么，知道自己是谁吗，该做什么，做完怎么交差。不是它做的事（停止、撤回、重启、让位，用户在终端、文件、浏览器上的操作）要告诉它谁做的、为什么：原因在入口声明、原样传到写结论处，文字一处拼（停止原因 `core/workflow/cancel/stop_cause.py`，Run 结局 `core/workflow/run_outcome_for_model.py`，与给用户的 `run_failure` 分开），不靠提示词让它猜。

**方案默认按第零铁律**：查到全貌、有证据、做加减法、复用现有链路，文件路径语义，用户不用再说。

**回答的大致结构**（按问题取舍，不是固定格式）：结论和推荐 → 用用户能懂的话讲清原理 → 方案与代价 → 哪些不做 → 需要用户决定的一件事。

说错了直接更正。意见不同时讲清风险，方向由用户定。

## 开发约定

任何代码改动都按下面的第零铁律与三条铁律执行，任务大小不例外；是否需要先出方案、出到什么深度，同样由第零铁律判定。

### 第零铁律（最高优先级）

**目标**：一切改动以结构合理、清晰、简洁、高效为最终目标，支撑项目长期稳定迭代。开发工作量不是取舍依据：不因改动大、文件多、要改名而选较差的结构，「最小改动」「零新增依赖」「不动既有代码」都只是手段。需要权衡的只有运行时成本、数据与行为风险，以及能否分阶段验证。

> **工作量为何不在取舍之列**：本项目代码基本由 Agent 改动，写、改名、搬家的边际成本已不构成门槛，过去因「太麻烦」而搁置的结构改造现在应当直接做。Agent 加速的主要是机械性改动（改名、搬家、同步签名、删死代码），需要判断的改动借不上力，而人的审查判断成本与跨模块改动的一致性风险一点没被降低，约束因此从产能变成了判断与验证。判据仍只有「改完后结构是否更合理」：改动量小既不构成选它的理由，也不构成要避免它的理由。

**适用时机**：任何改动都先按本条定路线再动手。任务按现有行为的状态分三类：
  - **缺陷修复**（有，但错了）
  - **功能改造**（有，要改；只改结构、行为不变的重构是其特例）
  - **新增能力**（没有）。类型按入口定；调查中类型变了（修复的根因在契约或结构 → 按功能改造执行，新增发现现有结构容不下 → 先改造再新增）写进【任务类型】；实施中途发现原路线或类型不成立，停下重新定。

**按任务类型定调查重点**（交付时各写什么见「交付要求」的专属块）：

- **缺陷修复：先定根因层级。** 问题出在哪一层、哪个事实源、哪条契约，就在那里解决；不在症状处打补丁，也不在调用链多处各补一刀。表象出现的位置不等于根因所在。
- **功能改造：先定终态再动手。** 查清全部调用方与消费方，大改造拆成每步可验证的阶段。
- **新增能力：先定归属再写。** 查已有能力与事实源，判断现有结构能否自然容纳；不预留扩展点（见「抽象按需引入」）。

**调查方法**（三类共用）：

- **从点到面**：眼前的缺陷或缺口常是一类问题的一角，而「看起来局部、落点明确」正是一角的典型样子。定路线前先分清它是实现缺陷（写错了）还是设计不足（漏了某个维度，如取消、重启、并发、删除等生命周期分支，或契约没写清）；再按同一根因或隐含假设——而非同一现象——找其他出现点：仓内同类写法、同一契约的其他消费方、依赖同一假设的代码。最低要求是能说清「为什么别处没有这个问题」；说不清，或出现以下结构性信号时，按结构问题查清全貌，不在单点上找答案：同类问题反复出现或需多处同步修补；修复要靠特例、标志位或某个隐含前提才成立；同一事实有两个来源或靠手工同步；依赖方向反了、循环依赖或模块知道不该知道的内部细节；职责放在哪层都说得通；测试需要大量无关上下文。
- **深度与风险相称**：跨层或跨进程边界、涉及事实源 / 状态机 / 契约、初判置信度低、改动会改变契约或数据，出现任一情形都不凭第一层代码定路线；确属局部（「从点到面」已排除是一类问题）且证据确凿时直接定路线，不为走流程而深挖。
- **按方向深读**：链路方向沿上游调用链（谁产生输入、谁保证契约）、下游消费方（谁读取、改动波及谁）、仓内同类写法与已有能力，读到事实源或信任边界；结构方向看职责边界、事实源归属、依赖关系与数据流，对照本文件的架构边界。对全貌的结论（问题属于哪一类、有哪些出现点、根因在哪层）不再变时停止——只对眼前这一点的结论不再变，不算查完。
- **按需委派**：运行环境支持子 Agent 时，由主 Agent 按「独立调查方向数 × 单方向阅读量」决定是否委派、委派几个（一个方向一个子 Agent，不重叠；疑似结构问题或一类问题时单设结构方向）；单方向、少量文件时自己读。简报只给现象、证据或需求，不写主 Agent 倾向哪个结论；有多个候选解释时并列给出、不排序，要求子 Agent 独立判断并找出反例或其他解释；子 Agent 只读不改，返回带 `文件:行` 的证据、对调查对象的判断（修复为根因层级，改造为影响面，新增为归属）、同类出现点和可选解法。
- **汇总核对**：子 Agent 结论是线索不是证据，主 Agent 抽查关键论断引用的代码，冲突处补查；再按「判断方法」选路线，按「交付要求」交付。

**判断方法**：

- **比较两条路线。** 「结构化改造」调整职责、边界或数据流，让问题不再可能出现、需求自然落位；「补丁式修复」在现有结构上局部修正。补丁仅在问题确属局部、现有结构本身合理、且不引入新特例或隐式耦合时可取；否则走结构化改造。
- **查全貌不等于改全貌。** 调查范围按全貌定，改动范围按目标定：同一根因的出现点在根因处一并解决；与本次目标无关的记入【刻意不做】、向用户说明，不在本次处理。执行途中新发现的问题按同一规则归入。
- **以结构为准绳，不以改动量为准绳。** 自问：改完后下一次同类需求是否更容易做、更难做错；读者是否更快找到真实逻辑。
- **加法与减法并重。** 引入新路径时同步删除被取代的旧路径、死代码、只剩单实现的抽象与过时注释，不让新旧两套并存。
- **复用优先于自造。** 先查项目已有能力，再看成熟方案（编辑器、图表、虚拟化等通用复杂能力尤其如此）；依赖既非目的也非禁区，以是否适配项目、是否降低长期维护成本取舍。
- **有取舍，不求面面俱到。** 聚焦主路径与真实风险，低概率情形在一处边界兜住即可（见「不层层防御校验」）。

**交付要求**：动手前（或改路线时）按下面的模板交用户确认。`[必填]` 项不得省略；`[按需]` 项在触发条件成立时必须出现，条件不成立时写「无」并给一句理由。实施中保持目标聚焦，不顺手夹带无关改动。

```text
【任务类型】[必填] 缺陷修复 / 功能改造 / 新增能力；调查中类型变了写「原类型 → 新类型」及理由

—— 专属块：按类型选一个 [必填]，证据一律带 文件:行 与置信度 ——

〔缺陷修复〕
  现象与预期：实际行为 / 应有行为 / 复现条件
  根因层级：局部逻辑 / 契约 / 结构，及证据
  从点到面：同一根因的其他出现点；没有则说清为什么别处没有
  回归证明：用什么测试或观测证明修好
  同类防线：这一类问题下次靠什么挡住（守卫测试 / 唯一落点，见「防止同类问题再现」）；挡不住说明为什么

〔功能改造〕
  现状 → 终态：前后结构或行为对比，动机（解决哪个结构性问题）
  行为账：逐条列「行为不变」与「有意改变」
  消费方：全部调用方与消费方，各自怎么跟着改
  分阶段：每阶段验证什么；被取代的旧路径在哪一阶段删除

〔新增能力〕
  完成标准：用户场景、怎样算做成、最不想看到什么
  归属：落在哪层、谁拥有新事实、与相近能力怎么分工
  容纳性：现有结构能否自然放下；需特例、旁路或第二个事实源 → 先交一份功能改造
  新契约：新增或改变的接口、数据、事件

—— 共用 ——

【链路复用】[必填]
  直接复用：链路 / 能力（文件:行）
  改造后复用：改什么；改完对原调用方意味着什么（不得靠参数、标志位、特例换复用）
  无可复用：写「无」，并列出查过的相近能力

【问题清单】[按需：调查中发现本次要一并处理的缺陷、设计缺口或疑点时必填，否则写「无」]
  逐条：现象 / 证据 / 根因层级 / 置信度 / 待验证假设

【选定路线】[必填]
  结论与理由；被否的候选方案及否决理由

【改动账本】[非必填；没有的项写「无」**重点**]
  精简：删除或合并了什么（被取代路径 / 死代码 / 单实现抽象 / 重复校验 / 过时注释），只列项，不估行
  新增：新增了哪些路径或职责，只列项，不估行
  规模与方向：一句话给整体结论——精简、增加还是相当，及规模档位（小 / 中 / 大）；不估行、不追求准确；交付后以 git diff --stat 报实际值，量级明显不符时说明原因
  【按照目录及语义】目录 or 文件命名变更：新增 / 改名 / 搬家逐条写，每条过「正向检索」（只凭需求关键词看目录树能落到它）与「反向读出」（只看完整路径能说出它做什么、属于哪层）；不改写一句理由
  同步：需同步的测试与文档【非必填】

【刻意不做】[非必填；没有写「无」]
  已发现但本次不处理的事项（含同类出现点）及理由（**改动大不是理由**，能让交互体验更好，能让代码更结构化等类似的也不能作为理由）
  改动大，复杂可以委派子Agent分方向开发，改动大不是理由。
```

### 三条铁律

1. **单一职责**：一个文件按职责只承担一类主要工作，不以行数作为唯一拆分标准。
2. **路径即语义**：只看完整路径就能知道文件做什么、属于哪层，也能猜到新功能该放哪。目录表达能力域，文件名表达这一件事；同一概念全仓同一个词；不用 `utils`、`common`、`helper`、`manager` 这类没有信息的名字（语言或框架约定除外）。职责变了就改名和搬家。
3. **可排查日志**：关键流程必须保留结构化、可落盘日志，不得只依赖临时终端输出。

正确性、可排查性、单一职责、路径语义、可读性和性能同等重要。发生张力时，以第零铁律为最终判据，不使用固定的机械取舍链。

### 禁止的写法

- **禁止用 `getattr(obj, "方法名", None)` + `if callable(...)` 探测本仓类型上的「可选能力 / 可选钩子」再静默跳过。** 契约方法必须直接调用，缺失就让 `AttributeError` 暴露；可选能力在装配期确定并显式声明（`Protocol`/`ABC` 或注册表）；确实要容忍「尚未装配」时，用显式类型判断 + 明确的 `except` 分支 + 日志，不得静默降级（`tests/test_optional_hook_probe_guard.py` 守着）。
- 理由：这类写法让「看似在清理 / 通知、实际什么都没做」的静默失效同时骗过调用点、被调用方和测试，只有行为不成立（典型后果：`SessionService` 曾用该写法调用两个并不存在的方法，导致进程内状态永不释放且无任何日志暴露）。凡是注释里承诺了清理 / 通知意图的钩子，必须能在运行时被验证到效果。
- 例外：仅适用于读取第三方或标准库对象的**数据属性**（如 `getattr(exc, "errno", None)`、按平台探测 `os.killpg`），不适用于探测本仓自有类型上的方法。

### 防止同类问题再现

回归测试只证明这一处修好了，挡不住同一类问题出现在别处。修缺陷时把它归到一类（同一事实两个来源、规则不分平台 / 环境、吞错的前置判断、跨进程约定无人核对、生成物无人读、生命周期分支漏处理……），按「机器能否识别」选防线：

- **能识别的写成守卫测试**：问题能还原成一种写法时，加一条扫描代码的守卫（`tests/test_*_guard.py` 一类，上面的禁止写法即一例），范围只覆盖这类问题会出现的目录，合理的例外进带理由的白名单。守的是一类写法，不是某一行。
- **识别不了的靠结构收口**：机器判断不了「漏没漏」的（生命周期分支、跨进程不变量），把事实收到唯一落点（登记表、按事实对账、契约文件 + 镜像核对），守卫只守「接入了这个落点」。
- **防线本身不靠手工同步**：测试归哪个平台 / 环境跑、生成物与生成器是否一致、某个 store 是否登记，都由声明或守卫推导，不维护手写清单。
- **取证测试断言应有行为**：复现缺陷的测试写期望结果，缺陷未修时用 `xfail(strict=True)` / `it.fails` 标记、修好即去掉；不写断言缺陷行为的测试，审查用的临时测试交付前删除或转正。

### 以类与对象组织代码（优先，不强制）

- 行为挂在拥有事实的类上：读写某个事实的逻辑放进它的 service、registry、值对象或记录类，不散成无归属的模块函数。模块里有类时，只服务这个类的辅助逻辑（哪怕不读状态、只是一条纯规则）一律做它的私有方法，类私有方法优先于模块私有函数，模块级只留常量。
- 方法按依赖选：读写实例状态用成员方法；从别的形态构造自身用 `classmethod` 命名构造器（如 `for_run`、`for_new_drive`）；不读实例、但要调同类其他方法的用 `classmethod`，都不需要的用 `staticmethod`。
- 不为形式套类：整个模块就是一组无状态规则或投影、没有它服务的类时（如展示投影、`decision_expiry` 的过期操作），可以是模块函数，模块本身就是命名空间；不写只有 `staticmethod` 的空壳类。React 组件与 hooks 按框架约定。
- 与「抽象按需引入」的关系：用具体类；命名构造器不算工厂；单一实现仍不配工厂类、工厂函数或 ABC。

### 抽象按需引入（不预留接口）

默认直接写具体类与函数。抽象基类（`ABC`）、`Protocol`、抽象接口及配套工厂，只在以下情形引入：

- **已有多个真实实现**：同一契约当前就有两个及以上生产实现在使用；测试替身不算，「将来可能扩展」「方便替换」也不构成理由。
- **设计模式或架构边界确实需要**：如注册表 / 插件需按同一契约装配多种实现、策略需在运行期切换，或为遵守依赖方向必须做依赖倒置（例：`core` 经 `EventSink` 回调把事件交给 `assistant_transport`，不能反向 import）。

配套约束：

- 单一实现不配工厂类或工厂函数，调用方直接构造、直接使用该实现。
- 测试替身依靠鸭子类型与 monkeypatch 注入，不为可测试性新增抽象。
- 发现只剩一个实现的抽象时，按第零铁律评估后删除，类型标注改回具体类；出现第二个真实实现时再提取接口。

理由：单实现抽象让读者多跳一层才能找到真实逻辑，签名改动要同步两处，还常伴随「预留但从未使用」的扩展点，抬升维护成本却换不来可替换性。

### 不层层防御校验（链路契约）

加校验、守卫或 `try/except` 前，先顺着调用链路判断「这一层是否该守、上游是否已保证」：

- **只守信任边界，不重复校验。** 每层只守自身输入契约；上游已保证或下游不消费的内容不再重复校验，同一不变量不在调用链多层各验一遍。
- **顺着链路定归属。** 校验落在数据来源边界（持久化 / 前端 / 进程外输入）；中间层直接信任上游契约，缺失就让异常上浮，不为「保险」再包一层。
- **不为低概率事件上过重防御。** 并发竞争、磁盘损坏、手工篡改等极少见情况，用一笔原子操作或一次边界校验覆盖即可，不为它叠多层前置防御；明确「失败可接受」的边界，做好取舍。
- **捕获就地承担语义，不在链路上转手。** 捕获后必须明确处理（记录 + 收敛 / 转换 / 向上抛），不得只为「包住」而捕获；「未找到」等契约在一处明确归属，不靠 `return None` 再 `raise` 又上层 `except` 中转。映射 404 的「未找到」契约统一由 service 抛 `KeyError` 自然上浮、API 一处 `except KeyError → 404` 收敛，service 内部不得 `get` 吞成 `None` 再 `raise` 中转。
- **不为不可能情形设防御（删死代码）。** 上游分支已抛异常被外层捕获、或调用方已保证返回非 `None` 时，不写 `if x is None: raise` 之类的不可达分支；此类死防御无收益且误导维护者，应直接删除。

理由：层层重复校验让契约归属模糊、改一处要改多处，还掩盖「上游已保证」的事实；低概率事件上过重防御无收益且抬升维护成本。本条与「禁止静默失效」互补：那条管捕获后的行为，本条管「该不该捕、捕在哪一层」。

### 日志打印与排查

- React 诊断日志使用 `frontendLog(level, event, msg, { traceId, data, error })`；后端使用 `log.info`、`log.warning`、`log.error` 或 `log.exception`，通过 `extra={"msg": "...", "data": {...}}` 附带说明和业务字段，级别要变用 `log.log(level, ...)`（`tests/test_structured_log_guard.py` 守着）。
- `event` 使用稳定的 snake_case 名称；`session_id`、`run_id` 等标识放入 `data`。同一执行链路复用同一 `trace_id`；前端 HTTP 请求通过 `X-Trace-Id` 传入后端，后端绑定日志上下文。
- 前端日志查看系统级 `.cosir/logs/frontend-YYYY-MM-DD.log`（经宿主写入，同日大小分片为 `.1.log`、`.2.log`）；浏览器开发模式没有宿主，只看浏览器控制台。
- 后端运行日志查看系统级 `.cosir/logs/backend-YYYY-MM-DD.log`（同日大小分片为 `.1.log`、`.2.log`）；启动、停止或崩溃问题查看系统级 `.cosir/logs/desktop-YYYY-MM-DD.log`、`backend-console-YYYY-MM-DD.log` 及其大小分片；`backend.bootstate.json` 位于系统级 `.cosir/runtime/`；内置浏览器网络问题看 `browser-network-YYYY-MM-DD.log` 与菜单「诊断」手动采集的 NetLog（`docs/development/browser-network-diagnostics.md`）。
- 系统级 `.cosir` 由宿主按平台放在用户主目录：**macOS 为 `~/.cosir`，Windows 为 `%USERPROFILE%\.cosir`**，其他平台为 Electron 应用数据目录（`electron/main/paths.ts`）；设置了 `CODING_AGENT_DATA_DIR` 时宿主以它为数据根（桌面 E2E 与开发期隔离数据用）。宿主拉起后端时恒注入 `CODING_AGENT_DATA_DIR`，开发与打包无分支；后端统一追加 `.cosir`。绕过宿主直跑后端时，macOS/Windows 同样回落到用户主目录，其他平台必须显式设置 `CODING_AGENT_DATA_DIR`（否则启动报错）。系统运行数据包括 `.env`、SQLite、日志和 runtime；工作区级 `.cosir` 仍位于各工作区根目录下。
- 日志和观测是诊断旁路，不是业务事实。后端日志目前不做脱敏；前端日志只对错误消息与堆栈里形似凭据的文本脱敏（`lib/logging/frontend-log.ts`）。日志或观测失败不得阻断 Agent 主流程。

## 进程生命周期边界

- Electron main 进程是桌面宿主，也是 FastAPI 后端子进程生命周期的唯一所有者（`electron/main/backend/supervisor.ts`）。React 不得直接创建、停止或重启后端进程。
- 宿主显示窗口后在后台启动后端；窗口显示与后端 readiness 解耦。React 通过 boot gate 呈现 `starting`、`ready`、`failed`，不得假定页面出现时后端已经可用。
- 后端绑定 `127.0.0.1`，桌面模式由宿主动态分配端口。前端只从宿主的后端快照（`window.cosirHost.backend`，带 `generation`，过期快照丢弃）取地址，订阅推送、不轮询，不得硬编码生产端口；开发或测试 fallback 端口不是桌面生产契约。
- 宿主负责等待 bootstate 与 `/health`、报告失败、有限重试以及退出时清理后端进程树（先关闭后端 stdin 请求优雅退出，宽限期后强杀进程树）。`/health` 仅表示 liveness，不代表数据库和模型已全部可用。
- 宿主存活契约：后端的 stdin 是宿主持有、从不写入的管道（`CODING_AGENT_PARENT_PIPE=stdin`），后端读到 EOF 即经 uvicorn 优雅关闭自行退出（`app/parent_watch.py`）。宿主主动停止时关闭这条管道，POSIX 上宿主崩溃或被强杀时由操作系统关闭它，两者是同一条退出路径；Windows 上 Node 把后端放进随宿主结束的 Job Object，宿主崩溃时后端连同子进程被系统直接结束、不走优雅关闭。两个平台都不留孤儿进程（`.github/workflows/desktop-host.yml` 的启动冒烟守着）。
- 关闭主窗口只隐藏到托盘；真正退出只有一条路径：托盘「退出并停止运行」、Cmd+Q、应用菜单与 Dock 退出都经 `before-quit` → 退出确认（有运行中终端会话时提醒）→ `will-quit` 停止后端。应用单实例，二次启动只唤起已有窗口。
- 长连接（侧栏状态推送、会话订阅、文件监听）在 uvicorn 关闭的第一步收到「服务正在停止」通告后自己结束（`app/server_stopping.py`），`timeout_graceful_shutdown` 只兜底其他还在处理的请求；新增长连接一律经 `server_stopping.until` 返回，WebSocket 由 uvicorn 关闭时主动断开。
- 后端 lifespan 负责初始化和关闭数据库、各 Session 的调度 actor（经 `session_runtime_spaces`）与 Run 执行、运行期依赖与观测组件。终端命令进程（`execute_terminal` 与交互终端）只由 Terminal Worker 启动与清理，worker 自成会话，后端被强杀时读到 stdin EOF 自行收尾。
- Agent 的终端权限是会话的事实（`sessions.terminal_permission_mode`）：随时可切，每条命令启动时取本会话与派生方链上的祖先中最严的那个（`SessionService.effective_terminal_mode`），已启动的命令沿用启动时的策略；子 Agent 与分叉在创建时取来源当时的权限；`session_send` 不能发给另一棵派生树里权限更宽的会话。单次批准只属于原工具调用、在进程内等待（`core/tool/terminal_approval/`）：页面接纳新输入时撤销页面上的批准并停下子 Agent 这次驱动，用户停止与删除只撤本会话发起的；重启、取消即失效，未知结果不重放。单条提权两档：`in_sandbox` 留在沙箱、控制目录仍受保护，`no_sandbox` 这条命令不进沙箱；本机通信目标（Mach 服务、Unix socket、localhost、Apple Events）由用户在系统级配置长期放行（`service/configuration/terminal_sandbox_grants.py`，Agent 不能提议），命令启动时现读。OS 强制边界在 Rust Worker，Python 只构造策略。
- MCP 服务连接归进程级 `MCPConnectionPool`（`app/tools/mcp/`）所有：在独立事件循环线程上按「定义作用域 + 使用的工作区 + 服务名」一条长连接（系统级服务在每个工作区各一条；stdio 服务即常驻子进程，以使用的工作区根为 cwd 并作为 roots 告诉服务，stderr 落 `.cosir/logs/mcp/`），首次调用时建立、连接指纹（变量已展开）变化或断线后重建、空闲回收，后端退出时经 `close_service_dependencies` 关闭；失败的调用不在池内重放。配置文件是唯一事实源（值可写 `${VAR}`，规则只在 `configuration/variable_references.py`），池不接收变更通知，配置页按服务写入（新增、替换、启停、删除），后端在文件锁内基于最新文件合并、不接收整表；配置页的测试与授权进展按作用域常驻（`MCPServerTestController.forScope`），离开页面不丢，草稿那一路随编辑框结束；配置界面的连接测试走一次性短连接、从不交互（需要授权只得出「需要登录授权」）；登录授权只由用户发起、才会打开浏览器（配置页、配置提议卡，以及调用因需要登录失败时回复下方的需要登录卡（结果行 facts 的 `mcp_sign_in`，用户登录后经请求前通知告诉 Agent）；两段式流程在 `service/configuration/mcp/oauth_flows.py`，建连用的 provider 与回调监听在 `tools/mcp/oauth/`），Agent 调用授权失效即报错；失败原因只在 `tools/mcp/failure.py` 归类，配置页服务的主状态只在 `mcp/configuration_view.py` 推导。Skill 与 MCP 都分系统级与 workspace 级（布局相同，`service/configuration/extension_scope.py`），Agent 看到两层合并、workspace 同名覆盖；Skill 每层两种身份（`skills/skill_root.py`）：cosir 专属 `.cosir/skills`（导入落这里）与共享 `.agents/skills`（Codex 等也读，系统级在用户主目录），对 Agent 平等，同名先按指纹去重、真冲突时 workspace 压过系统、专属压过共享；随应用发布的内置 Skill 是 cosir 自身能力：压过所有层、不能停用、配置页不列、名字不可导入；「测试通过」（认原样定义，换 Key 不用重测）、测试时拿到的服务目录（工具与服务说明；延迟工具目录与提示词里的服务说明只读它，连接池拿到新目录时回写）与 OAuth 令牌是同一份本机记录，只在系统级 `mcp_machine_state.json`（`mcp/machine_state.py`），workspace 配置随仓库共享也带不进来。
- 交互终端归 Session 所有，允许同一 Session 的后续 Run 复用。Run 完成、失败、取消或历史 Run 删除不关闭终端；用户关闭、shell 自然退出、Session 删除提交后或后端退出时清理。活会话由 `TerminalSessionService` 管理，不进入 Run 执行进度，不跨后端重启恢复。会话列表与实时状态投影进 snapshot `terminal.sessions`（含「Agent 填入的命令用户还没碰过」`prefillPending`，前端据此展开面板、不抢焦点）；会话由用户新建，或由 `terminal_write` 在没有空闲终端时在工作区根新开（同样是不进沙箱、归用户关闭的用户终端）；Agent 只能列出、读取，以及把一行命令填进处于提示符且尚无输入的会话（不执行，回车只能由用户按；同一 Session 同时至多一条用户还没碰过的填入（用户按任意键即接手））；用户输入从不被拒，前端经每会话一条可写 `terminal-v2` WebSocket 交互；`terminal_list` / `terminal_read` 也覆盖 Agent 自己运行中的 `execute_terminal` 命令（`terminal_runtime/command/running_command*`，命令结束即移除），`terminal_stop` 只停这类命令；这三个工具给所有 Agent，`terminal_write` 按 Session 类型规则只给侧栏会话（`models/session/session_kind.py`）。
- 内置浏览器的标签页归宿主所有（`electron/main/browser/BrowserHost`，每个标签一个 `WebContentsView` 加一个 CDP 会话），每个标签绑定一个 Session、只有该 Session 的 Agent 能操作；不持久化，后端重启不影响，宿主退出即全部消失，Session 删除提交后由后端经宿主工具链路通知回收，通知可能丢，链路每次连上时对账补回收（`tools/browser_runtime/tab_reclaim`）。初始化中的标签同样由宿主持有、计入上限并可关闭；Session 删除或宿主退出时一并取消初始化，迟到完成不得恢复标签。没摆上面板的标签视图停在宿主自有的隐藏停靠窗口（`tab-parking-window.ts`），从创建到关闭始终挂在某个窗口上：Windows / Linux 上脱离窗口的视图没有合成器，截图、滚轮与跨进程 iframe 输入都不返回；隐藏窗口里的截图靠 `configureBrowserEngine` 开的 Chromium 特性，桌面 E2E 不让 Playwright 替产品开它（`PRODUCTION_CHROMIUM_ENV`）。全部 Session 共用一个持久分区 `persist:cosir-browser`（与应用自身会话隔离、站点权限默认授权）；能打开的地址只有网页与本机文件，规则只在 `page-url.ts`。JS 弹窗停住页面直到用户或 Agent 按弹窗 id 作答；下载归 Session（不随标签关闭），落到其工作区 `.cosir/Download`；页面开出的窗口收养为同 Session 的标签。页面事件与用户在面板上的操作（关掉 Agent 开的标签、空闲时导航、打字；给 Agent 的备注）、console 与网络请求归标签日志（`tab-log.ts`）；Fetch / XHR 的文本响应体是网络条目的附属事实，请求结束时由标签采下（不计入修改操作的记账，被弹窗挡住时答完后补采），上限分层只在 `tab-log.ts` 的 `BODY_LIMITS`；「上次以来」（日志与 act 后增量快照的比对基准）只在页面结果处消费；视口与深浅色由宿主经 CDP 设备模拟设定（`tab-emulation.ts`）：视口默认跟随面板占位区域（1:1 铺满），Agent 用 `viewport` 固定尺寸时与面板无关、面板只按比例缩放显示，`auto` 回到跟随；截图最长边由宿主出图时压到后端图片上限以内、入库不再缩，browser_act 的 x/y 与 region 是此刻视口截图上的像素，换算只在 `page-geometry.ts`。标签上下文（上限、下载目录与显示会话：子 Agent 的标签显示在最近的面向用户的会话页上，规则同终端审批）由后端按 Session 解析（`tools/browser_runtime/tab_context`），每个工具请求都带，用户新开标签经 `GET /sessions/{id}/browser-context` 取。
- 浏览器修改操作由标签持有，调用取消或等待超时不代表 Chromium 已完成；真实命令与输入收尾收敛前不接受下一次 Agent 修改。执行回执与事后页面观察分别结算，未知结果不自动重放。用户关闭标签与按 id 回答弹窗仍可用于收尾。
- 后端崩溃恢复必须有限且串行，不得无限重启。恢复耗尽后由用户显式重启；生命周期 generation 用于防止旧进程或旧线程覆盖当前状态。
- 后端重启时，遗留 running Run（含 child Run）收敛为 `cancelled`，显式恢复从 prepare_input node 重新进入模型循环；`suspended` Run 没有执行者也没有未闭合调用，原样保留，等可唤醒消息继续同一个 Run。workflow 只有 prepare_input 一个入口，调用方不传恢复模式。inbox 保留，不得隐式重放旧 Agent 执行。进程内 registry、subscriber 和运行任务不跨重启恢复（委派等待不跨重启恢复）。重启不为任何 Run 生成结论：残留占位在收敛时推到「已中断」，被中断过的 Session 与沿派生链挂起在等它们的上级各得一条重启通知（只唤醒挂起的 Run、不开新 Run，空闲的随下次驱动并入；给上级的点名被中断的子会话，让它续上而不是重新委派）。重启恢复（收敛、拉起待调度 Session、后台结果收尾）只由 `RecoverService.recover_after_restart` 按序编排，lifespan 接好运行时后调用这一个入口。

## 进程间接口边界

### 宿主控制面（Electron IPC）

前端与宿主之间的控制面只经 preload 暴露的 `window.cosirHost`，契约（通道名与载荷类型）唯一定义在 `apps/desktop/electron/shared/host-contract.ts`，入参只在 main 的 `electron/main/ipc.ts` 校验；渲染进程只经 `lib/desktop-host/` 取用，业务组件不得直接读 `window.cosirHost`。当前能力：

- `backend`：`snapshot`、`restart`、`onChange`（后端状态推送）
- `log.write`：前端结构化日志落盘
- `dialog.openDirectory`：原生目录选择（目录授权边界）；选文件走 `<input type="file">`，本机路径经 `files.pathOf(file)`（`webUtils.getPathForFile`）取得，渲染进程只能对用户交给页面的 `File` 取路径，路径只作为附件描述交给后端，前端不读工作区文件；文件出口 `files.reveal` / `openExternally` / `quickLook` / `thumbnail` 把本机文件交给系统，实现在 `electron/main/files/file-actions.ts`，入参只确认是存在的绝对路径，可运行的文件（`launchable-file.ts`）打开前由宿主原生确认；各平台有哪些能力是平台事实 `HostPlatform.fileCapabilities`（宿主拒绝与渲染侧 `lib/desktop-host/file-exits.ts` 显示共用）
- `window.setThemeSource`：同步外观偏好到原生外观（系统对话框、Windows 窗口按钮）
- `browser`：内置浏览器状态（标签与 Session 级下载）的读取与推送、用户在当前 Session 里新开标签（`open`，带后端给出的标签上下文；标签记下开启方 `createdBy`，与 Agent 开的标签同归该 Session、Agent 可见可操作）、按 id 回答弹窗与在文件夹中显示下载、把某个标签的原生画面摆到停靠区的占位区域（同一时刻只挂一个，摆放事实在宿主，渲染进程换文档或崩溃即由宿主摘下）、冻结帧（弹层盖住网页区域时先放一帧图再收起画面，观察在 `lib/browser/overlay-watch.ts` 一处）、用户在地址栏导航与关闭；浏览器状态是宿主事实，渲染进程经 `lib/browser/host-state-store.ts` 只读镜像，不进后端 snapshot
- 窗口外框：macOS 隐藏标题栏保留原生红绿灯，Windows 隐藏标题栏并由系统窗口按钮叠在右上角（`titleBarOverlay`）；拖动区用 CSS 类 `app-drag-region`（`globals.css` 统一把其中的可交互元素排除）。Chromium 按 DOM 顺序合并拖动区、后出现的覆盖先出现的，而 Playwright 不认拖动区、E2E 测不出来，所以标题栏一行里的可交互元素必须是所在拖动区的后代，不做跨列浮层；浮层不盖在标题栏那一行上，必须盖时挂到 `#root` 之外（portal 层统一 no-drag）。标题栏形态是平台事实 `HostPlatform.titleBar`（宿主配窗口与渲染侧 `data-titlebar` 共读），页面布局只读 `globals.css` 的左右安全区变量让位。

按操作系统不同的事实只在 `electron/shared/host-platform/`（每平台一个 `HostPlatform` 单例，未知平台归 Linux），每进程一个当前平台入口（main `electron/main/host-platform.ts`、preload 只交 id、渲染 `lib/host-platform/current-platform.ts`）；业务规则问事实、不比较平台名（`tests/unit/platform-detection-guard.test.ts` 守着，E2E 按键也从快捷键登记表取）；与后端、构建脚本共用的几项只在 `platform-facts.json`，后端由契约测试核对。

渲染进程开启 `contextIsolation` 与 `sandbox`，不得开放 Node 能力；页面只能停留在自身来源、网络只到本机回环，站外链接交给系统浏览器，新窗口一律拒绝。新增桌面能力前必须判断其属于宿主控制面还是后端业务接口；属于宿主的，同步更新 `host-contract.ts` 与 `ipc.ts` 的入参校验。React 业务组件不得绕过现有 runtime/logging 边界自行管理进程。

### 宿主工具链路（后端工具 → 宿主方法）

后端工具调用宿主（Electron main）能力的通用通道，不属于任何具体能力：链路只认「方法名 + JSON 参数」，宿主侧方法注册表（`electron/main/host-link/method-registry.ts`）按名分发，后端工具只经 `app/tools/host/host_call.py` 的 `call_host` 调用（等待、取消、时限与链路错误映射都在这里收口）。宿主是客户端：随 supervisor 快照在后端 ready 时连 WebSocket `/host/link`、generation 变化时换连接；首帧 `hello` 出示宿主拉起后端时注入的 `CODING_AGENT_HOST_TOKEN`，不一致即 4003 拒绝（网页也能连本机 WebSocket，token 是唯一身份依据）。请求只由后端发起；请求 ID 与取消登记归单条连接所有，旧连接的收尾不能操作新连接的同号请求。后端同一时刻只保留最新一条连接，断开或被顶替时未决请求以 `UNAVAILABLE` 失败，链路内不重放。渲染进程不在这条链路上，不作为工具执行端；需要用户在界面上作答的工具仍走 HITL 决定命令。当前注册的能力是内置浏览器（`browser.*`，`electron/main/browser/browser-methods.ts`）：工具参数的唯一来源是后端参数模型，导出成 schema 由宿主校验（`params.ts`），出站形状在 `wire.ts`，错误码登记在 `errors.ts`，方法总时限归宿主（`contract/method-deadlines.json`，后端加链路余量等待），图片上限镜像后端常量（`contract/image-limits.json`）；五者由 `electron/main/browser/contract/` 与后端 `test_browser_contract_guard.py` 跨语言守着。

### 本机 HTTP 与 Assistant Transport

- 领域 JSON API 经前端 `lib/http/client.ts` 处理动态基地址、`no-store`、`X-Trace-Id` 和非 2xx 错误（结构化错误体只经 `app/api/errors/` 构造，领域被拒抛 `RequestRejected` 子类由全局处理器映射）；SSE、业务 resume 和资源请求各有边界，同守动态地址和 trace 规则。
- Assistant UI wire schema 只属于 `apps/backend/app/assistant_transport/`，不得泄漏到 workflow、领域 service 或 storage。
- 命令只对 Session 或消息寻址，不携带 run_id：`POST /sessions/{id}/messages`（发送）、`POST /sessions/{id}/queued-messages/{message_id}/send-now`（立即发送还没并入的消息）与 `DELETE .../queued-messages/{message_id}`（删除排队消息），消息已不在队列中时 409 `MESSAGE_CONSUMED`、`/messages/{message_id}/withdraw`（撤回最新用户输入开启的回合）、`/resume`（恢复）、`/tool-calls/{call_id}/decision`（对等待用户决定的 HITL 调用作出决定）、`/cancel`（停止）、`/tool-calls/{call_id}/cancel`（取消单个工具调用：登记了后台结果的调用不要求 Run 在执行，否则只认执行器登记的当前执行中调用（`tool_call_cancellation_registry`）；看板的「全部停止」逐条发它，没有批量命令）、`/tool-calls/{call_id}/background`（把前台等待转到后台，409 `TOOL_CALL_NOT_DETACHABLE`）。发送默认立即处理（`immediate`：空闲开新 Run，运行中插话、下一次模型请求前并入且同批没开始的调用让位，挂起时唤醒）；请求的 `queue`（⌘回车）只是用户意图，有活动 Run 时排到它结束后（`next_run`），空闲、挂起等用户回答或页面存在终端审批时仍立即处理（否则互相等死），判定（`SessionActor._send_delivery`）与入队在 Session 闸门内完成；立即发送让排队消息原地改为 `immediate`（`SessionMessageQueue.promote`，身份不变），再停下本 Session 当前执行中的工具调用（只对轮询取消的工具即时生效）。用户命令（发送、撤回、恢复、审批决定）等后端处理完这次命令再返回：输入被拒 400、Session 不存在 404、状态冲突（`RUN_NOT_RESUMABLE`、`RUN_NOT_STOPPED`、`WITHDRAW_TARGET_STALE`、`MESSAGE_CONSUMED`、`DECISION_NOT_AWAITED`、`DECISION_ALREADY_SUBMITTED` 等）409，成功 200（响应体 `{}`，不带 snapshot）。只有取消是纯投递（202），是否停下以 snapshot 的 `activity` 为准。命令被拒不进 snapshot。路由在 `assistant_transport/api.py`，只依赖 `AssistantTransportService`（`assistant_transport/service/assistant_transport_service.py`）并做 HTTP 错误映射；该服务承载只属于 HTTP 用户路径的编排（排队消息删除与立即发送、撤回前的静止判定、命令前的 Session 存在性检查、订阅与历史分页），消息经 `session_runtime_spaces.enqueue` 入队、恢复直接调用 Session 的 actor。`/assistant/attach` 是跟随 Session 的长订阅（没有 Run 时也照常订阅，跨 Run 完成、交接、挂起、取消不断开，只在客户端断开、`resync_required` 或 Session 删除时结束），首帧即完整 snapshot，前端不另读。snapshot 是 Session 视角：Session `title`（投影自 `sessions.title`）、扁平 `messages`（每条带 `turn`、`inherited` 与终态时的 `outcome`，回复 id 为 `assistant-turn-{n}`，Agent 消息另带发送方 `source`）、当前 `activity`（最新 Run 的状态、用量、`resumable`、它最后一个可见回合 `turn`、`startedAt` 与冻结的 `launch`；时间只从 Run 记录的时间戳推导，投影器不读墙钟）与排队消息；历史窗口：后端工作副本保存完整历史，完整快照离开后端（attach 首帧与重新发布）时只带最近一段（起点对齐到用户消息，`messageOffset` 为之前没带的条数），更早的按页取（`GET /sessions/{id}/assistant/messages?end=`，位置失效 409 `HISTORY_STALE`）；增量路径里的消息下标始终是完整历史里的位置，投影只在末尾追加或原位替换消息，前端在一处换算并丢弃指向未加载消息的增量（见 `snapshot_window` 与前端 `TransportFrameStore`）；完整快照只在订阅首帧、撤回与背压重新同步时出现，新 Run 与子 Agent 状态回写都走增量；Run 对前端不可见：渲染、诊断与上下文观测都按 Session + 回合。
- 调度：每个 Session 一个 `SessionActor`（`core/session_actor.py`），由 `SessionRuntimeSpace` 持有、随 space 物化拉起、常驻到 Session 删除或进程关闭；`SessionRuntimeSpaceRegistry`（`session_runtime_spaces`）在 lifespan 启动时 `bind_loop`，并为外部队列有待处理消息或当前 Run 挂起的 Session 物化 space；关闭时 `aclose`，删除前 `stop`（停止当前驱动并等它落定；停止即删除的墓碑，之后 loop 不再推进、恢复被拒绝，删除没提交时 `restart_stopped` 换上新 actor）。往外部队列投递一律经 `session_runtime_spaces.enqueue`（先确保 actor 已拉起）。actor 的常驻 loop 只等它还没判定过的消息（`wait_unhandled`：水位之后新入队的，加上用户要求立即发送、登记在进程内待重判集合里的（插话也算：水位可能已越过它）；投递不删行，按「非空」等会空转；行 id 只是身份，从不为了让调度看见而删行重插），醒来后在 Session 闸门内重读队列与当前 Run（闸门外读到的只用来认哪些是新的），交给 `core/workflow/dispatch_policy` 的 `Action.decide` 判定（纯规则，挑选消息归 `message_queue/pending_messages`）：有执行者就把 `immediate` 消息投进 Session 级 mailbox；挂起时新到达的可推进消息唤醒同一个 Run（`suspended → running`）；终态或尚无 Run 时新到达的可推进消息开新 Run（新 Run 只消费一条带发起配置的输入（用户输入或 Agent 消息）——在模型仍在配置里的输入中，有用户亲手打的输入就由它开头（其余输入总随新 Run 一并收下），先取最早的 `immediate`，没有再取最早的 `next_run`——配置取这一条的，没有这样的输入时继承当前 Run；模型已删除的输入不挡后来者、留在队列里等用户改或删）。空闲时谁能开由自动续跑额度定（`core/workflow/auto_run_budget.py`，Run 记下开启方 `opened_by`）：主人（主会话、子会话是用户，子 Agent 是委派方）的输入随时能开，其余消息开出的 Run 自主人上次开口起至多连续 `LIMIT` 个，上一个 Run 被停止或失败后为 0，消息扣在队列里、主人开口时一并并入；「会不会自己再跑」只由它回答；能否推进由消息体声明唤醒范围（`WakeScope`）：系统通知不单独开 Run，随下一次推进写入；其中「等着的东西没了」的告知（后端重启）只唤醒活动 Run，否则挂在 `wait_messages` 上等的 Agent 会一直挂着；用户停掉交出去的工作（单停的回执、派生 Session 被停止）是 `owed`：唤醒活动 Run，空闲时只有欠派生方汇报的子 Agent 开 Run 收尾（`WakeScope`，会话是否欠汇报（`StopPolicy.owes_report`）由 actor 传给 `Action.decide`）。Run 作为子 asyncio task 运行，loop 不等它；驱动结束后若 Run 落定为完成或挂起且队列还有未消费消息，就再推进一次，取消、失败不自动接续。恢复（`resume`）不经 loop，直接调用 actor，但同样在 Session 闸门内判定与启动。Run 直接以 running 创建，没有待认领态。`RunLedger.create_run` 只按调度方选定的发起配置建 Run，不读队列。派生（委派，可带上下文）是多 Agent 编排，不是后台执行的工具：派生工具建好 Session、投递完任务说明就当场完成，Session 记下派生它的调用（`SessionExtra.deriving_call_id`）。派生 Session 与提议开出的 Session（`start_session`，见子 Agent 条目）的每个 Run 落定（完成、失败、被用户停止；挂起不算）时，由 actor 的唯一落定点交给编排（`core/orchestration/reporting.py`），按 `SessionRecord.report_to()`（派生方，没有时是提议方；只朝上走，不会互相回报）以 Agent 消息汇报，来源带 `report`（结局与 `ending`：下游还有会回来的工作时，会自己接着跑是 `interim`（只唤醒、不开 Run），不会是 `paused`（交派生方决定），否则 `final`）；按 Session 关联、不绑定调用。由用户输入开启的 Run、上游收回（`parent_cancelled`）、删除与重启不汇报；被用户停止只给派生方留一条 Session 级通知（唤醒它挂起的 Run；派生方是侧栏会话时空闲不开新 Run）。同工作区普通 Session 间的 `session_send` 只投递消息；接收方用同一工具显式回复（派生 Session 由汇报自动回复），不登记后台等待、不授予管理权限。工具展示数据只带 `child_session_id`，子 Agent 在看板上的状态由前端从应用级会话状态推送读取，不写回展示数据。actor 经 `SessionExecution`（`core/session_execution.py`）持有执行者登记（承载「有执行者才打信号、注销执行者时取走信号」的不变量）：驱动收尾时注销登记并取走 Session 取消信号（信号的唯一清理点，信号带原因 `user` / `parent` / `yielded`（子 Agent 的批准在别的会话页上被用户输入取代），取消落库为 `user_cancelled` / `parent_cancelled` / `yielded_to_user`，下一次驱动据此推导「用户已停止」），再完成交接、挂起后复查唤醒（防丢唤醒）与迟到取消；运行中的取消在入口同步打信号、不排在其他推进之后；停止期间 loop 不往即将作废的 mailbox 投递，等驱动落定后再判定；挂起中的 Run 没有执行者，取消时由 actor 直接迁移为 `cancelled`。停止分两种语义（要不要收回、空闲时要不要通知派生方的规则在 `core/orchestration/stop_policy.py`，时机在 `SessionActor.cancel`）：用户停止（`user`）只打断当前驱动，后台工作与子 Session 照常运行、结论扣到用户再开口（子 Agent 例外：用户不能接着说，连同下游一起收回）；上游停止（`parent`：撤销委派、撤回回合）另外收回这个 Session 交出去的一切（`core/orchestration/session_recall.py`：作废派生方交来还没并入的消息、撤销后台工作、以 `parent` 收回子 Session，逐层向下），有执行者时在打信号之后、挂起的 Run 在迁移之前，信号在时后台登记表拒收新登记、派生工具投递后自行收回（`SessionRecall.hand_over_assignment`）；删除不经收回。单次 Run 由 `core/workflow/run_driver.py` 的 `RunDriver.drive` 装配 `RuntimeContext`（只含本次 Run / Session 级事实与对象、事件回调和驱动期状态）并驱动 core 的 `ReactLikeWorkflow`，它也是 Run 失败的唯一异常边界；进程级单例（Run 状态写入、外部消息队列、工具注册表与执行器、Agent registry、终端会话服务等）由 workflow 节点与工具 handler 经 `app.service.depends` / `app.config.configuration` 直接取用，不经 `RuntimeContext` 或 `ToolExecutionContext` 转手；Run / Session 级事实与跨层回调（如 `EventSink`）才经它们注入，不经转发门面。Run 与 Session 当前 Run 指针由同一事务保护；snapshot 在提交后投影。
- HTTP/SSE 断开只表示订阅中断，不自动取消或重放业务 Run。前端可以重新 attach 同一 Session；只有明确的 business resume 才能继续业务执行。
- Session 状态是几项正交的事实：执行状态（当前 Run 的 `status`，事实源 `RunModel.status`）；在等你的调用分两类计数（待回答是 HITL 等待占位行，规则只在 `SessionContextRecord.awaits_user` 及其 SQL 写法；待审批是计在显示会话上的进程内终端批准，只在 `SessionFeed` 合入；Run 停下或完成不影响它们）；结果未读（`SessionExtra.result_unread`，只有侧栏会话有：Run 落定为完成或失败时由 actor 的落定点经 `SessionService.record_run_result` 置真，用户看过时前端发 `POST /sessions/{id}/read` 清掉，「正在看」只有前端知道）。经应用级单条 NDJSON 长连接 `GET /session-feed/stream`（`service/session/session_feed.py`，无订阅者不读库）推送：首帧整表（`full`，即全部现存 Session，含子 Agent 与未开始会话）、之后只发变化（`changed`，同一 Session 只留最新值）与删除（`removed`：删除提交后由 `SessionService.finalize_deleted_session_spaces` 一处点名实际删掉的全部 id，压过 `changed`）、定期心跳与整表对账；发布点在 `ConversationEventProjector` 收到 Run 创建、Run 状态变化与工具调用状态变化事件处，撤回回合、终端批准与未读变化另发。同一连接也推侧栏目录失效（`catalog`，只推失效、目录接口仍是唯一事实源）：目录的写入方（建删工作区与侧栏 Session、改标题、开新 Run）提交后发布，前端目录只按它、首次加载与重连后的整体重读刷新，不按页面事件或用户操作自行重读。前端由 `AppLayout` 挂一条订阅（`lib/session-feed/`）写入 `lib/session-status/` 的 store，侧栏、命令面板与看板只从这里读状态，页头不显示状态（提醒类别只在 `lib/session-status/session-attention.ts` 推导，会话页「回到底部」也用它、输入取本页 snapshot（`conversation-page-status.ts`）：待审批 > 待回答 > 进行中（Run 在跑）> 等待中（挂起等结果）> 失败未读 > 完成未读，其余不留标记；呈现统一在 `components/session-status/`），不轮询、不从 workspace 列表或对话 snapshot 推断；断开时保留上次值并标为未同步，重连以整表帧收敛。

## 数据与事实所有权

- 后端拥有 session、workspace、Run、Agent context、模型配置（文件系统持久化）等持久化事实；前端状态只负责交互和渲染。
- **Session、Run、驱动、回合**是对话的四层事实，文档与代码只用这四个词，不单说「一轮」（命令说「这次命令」，调度说「推进」）；Session 中文写「会话」（其他会话带限定词，如终端会话；派生关系上只用三种叫法：主会话（侧栏里用户的会话）、子会话（`start_session` 开出、归用户）、子 Agent（`delegate_task` 委派出的）），task / 任务只指一件工作（后台任务、任务说明、asyncio task）：
  - **Session**：一段对话、一个 Agent 实例；拥有上下文、外部队列、标题、Session 级资源（终端、浏览器标签与下载、临时目录）与派生树，删除与停止命令按它寻址。临时目录在系统 `.cosir/scratch/<id>`，只由会话 id 推导，驱动开始前建好、删除提交后回收、启动时对账（`service/session/session_scratch.py`），终端经 `COSIR_SCRATCH_DIR` 拿到它。
  - **Run**：Agent 的一次运行；拥有生命周期（`RunModel.status`）、冻结的发起配置、执行状态（`ReactExecutionState`，跨驱动延续）、用量与结局，调度、取消、恢复与「同一 Session 至多一个活动 Run」按它算。
  - **驱动**：Run 的一次推进（`RunDriver.drive`）；挂起后唤醒、取消后恢复是同一个 Run 的新驱动，只重置驱动期状态（步数上限、节点游标、工具批次、mailbox）。承担当前驱动的后台任务叫执行者，登记在 `SessionExecution`，同一 Session 至多一个。
  - **回合**：对话里的一来一回，由一条用户输入或一个没有用户输入开头的 Run（来信、唤醒、结果续跑）开启，到下一个开启者为止；事实是行上的 `turn`（Session 内递增不复用，规则只在 `RuntimeMessageContextManager._opens_turn`），展示（一条回复）、fork 切点、撤回范围与调用归属按它算。回合不跨 Run，一个 Run 可有多个回合，继承来的回合没有 Run；回合与驱动正交，一个回合可以跨多次驱动。
  - 跨层事实按归属展示、不下放：Run 的结局与用量挂在它最后一条回复上但属于整个 Run，不拆到回合；发起配置属于 Run，输入只携带开新 Run 时用的配置。
- 子 Agent 是委派建出的 Session（`SessionType.DELEGATED`）：由 `delegate_task` 创建，挂在派生它的 Session 的派生树下（`sessions.deriver_session_id`，读法只在 `SessionCrud` 的派生树查询；删除随派生方；fork 的来源不是派生），可写范围不比父更宽。它对用户只读，所以工具面在创建时固化并过滤，规则只在 `SESSION_KINDS` 与 `core/tool/multi_agent/session_tool_scope`：需要用户界面的工具（声明 `needs_user_surface` 或 `user_decision`：提问、交付、建议按钮、提议新会话、往交互终端填命令、配置提议）不给，派生深度到配置上限后不再派生；新工具靠声明进出，不维护清单。浏览器、终端命令等干活的工具照常给（它的网页显示在父会话的停靠区里，用户可以替它登录）；`session_send` 不限收件范围是有意的。它不靠工具交差：每个 Run 落定时由编排把最终回复作为 Agent 消息汇报给派生方（见「调度」），名下还有派生会话没了结（口径只在 `core/orchestration/outstanding_work`）就停下时先被提醒一次、可改用 `wait_messages` 等它们（`core/workflow/notices/finish_reminder`）；停止与收回语义同其他 Session。委派可带上下文（`context="fork"`，按 Fork 语义复制、类型仍是 `DELEGATED`）。Agent 把一件事交给用户可见的新会话用 `start_session`（只给侧栏会话）：用户在对话里要求了（`user_asked`）就在调用里经 `SessionService.start_requested_session` 开出，Agent 自己提议的（`own_initiative`）只返回提议卡，用户点开始才开出（全新或带上下文，同一次调用幂等）；提议的生命周期（开出、不要了、在这里做，三者互斥、写事务里先查后写）只在 `service/session/session_proposal_service.py`，用户结局记在提议结果行 metadata 的 `proposal_outcome`（事后写入，不进只在结果产生时决定的 `facts`），「在这里做」与它发出的用户消息（不投影）同一事务。开出的会话归用户（`SessionExtra.started_by` 只记提议方，不是派生：撤回与上游停止不收回），向提议方汇报（提议所在回合被撤回后只留一条不唤醒的通知），提议方快照的 `lineage.startedSessions` 据此投影（删掉开出的会话时随之刷新）；主人交代的工作（委派方给子 Agent 的任务与追加、提议方给子会话的任务说明）是带来源的用户输入（`UserInputBody.origin`，`relation` 为 `delegated` / `started`）：它开回合、可开 Run，页面画成用户气泡加一行「由 X 委派 / 开出」，不可撤回；「用户亲手打的」只问 `from_user`（撤回、打断在途工作、起标题），不比较 `kind`（`test_user_input_kind_guard.py` 守着）。子会话头部另有「由〈提议方〉开出」（快照 `lineage.startedBy`）。
- 主业务库为 `<DATA_DIR>/.cosir/storage/app.sqlite3`；运行日志在 `.cosir/logs/`。业务库与日志职责、路径分离，不得跨层复用数据库连接或事实模型。
- `RunModel.status` 是对话 Run 生命周期状态的唯一事实源。Transport snapshot 与 Agent context 都不得演化成第二套 Run 状态机。
- Agent context 的持久化事实由 `session_contexts` 承载；`RuntimeMessageContextManager` 是 Session 级 context 的唯一运行时协调入口和进程内 working copy owner，但不是数据库事实源。
- Fork 只有一种语义：复制一段已了结的历史，交给新会话（手动分叉、带上下文的委派、提议开出三者共用 `SessionService.copy_into`）。只有两处不同：新会话归谁、向谁交差（身份声明的第一段），与切点——手动切在所选回复这一回合的结尾，由调用发起的切在发起调用的那条模型响应之后（那条响应里的调用是分叉动作本身，补「未继承」结果）。入口规则三者同一条（`ForkSource.require_settled`）：结果行在切点之前、交出去的工作（后台命令、委派的子会话，口径 `OutstandingWork`）还没了结时拒绝（409 / 工具错误 `FORK_TURN_UNSETTLED`，前端入口置灰并说明原因，见 `lib/session-fork/fork-readiness.ts`），所以分支不会继承「还在跑」的东西：卡片、看板、产出原样带过去，状态停在分叉那一刻。回合号随行复制，分支与来源的回合划分一致；分叉时仍在等的占位（等用户回答）只把 status 结算为未继承，结局在切点之外的调用卡片照来源，二者与汇报留在来源的子会话、与来源共用的工作区都由身份声明点名（`ForkSource.identity_notice`，与分支同一事务写入），行的正文原样复制。副本仍只存 context，`run_id` 为空，不克隆 Run、不复制子会话、不引入历史表；无本地 Run 的记录不参与审批、恢复、取消、撤回或后台结算。继承行照来源展示，前端在切点处放分隔行、默认收起（`ForkBoundary`）；继承来的子 Agent 属于来源，从分叉只能只读打开、不能停。来源 Run 的结局、耗时与总用量不复制。分叉来源与侧栏挂载关系是不同事实：来源永久保留，删除源 Session 只调整树关系；目标的上下文和初始启动配置不依赖源 Session 存活。
- `ConversationStateService` 负责 Transport snapshot 的重建与投影编排；`SessionRuntimeSpace` 按 sessionId 持有 snapshot working copy，首次读取时懒加载重建，后续复用内存对象；它只是投影缓存，没有订阅者且 Run 不在运行时（最后一个订阅者离开、Run 状态变化两个时刻判断）卸载，下次读取或事件到达时重建。`ConversationEventProjector` 只负责把 conversation event 投影到 snapshot。`ConversationStateSnapshot` 面向前端 Transport，不是 Agent context 的镜像。
- 模型流式输出由 SDK 聚合，同一次调用持续替换同一条 context 记录，流式期间不纳入模型上下文；响应完整且通过工具准入后才设置 `include_in_context=True`。中断输出保留供 Transport 重建，续跑不加载；不维护另一份流式聚合缓存。inbox 变更只投影排队消息，不以全量重建覆盖正在输出的 Transport 内容。
- context 与 Transport snapshot 允许短暂不一致，以最终一致性收敛。snapshot 读取不重建也不校验，只裁窗口、只拷贝窗口；契约在写入侧守住（物化时整份校验，变更按触及范围校验），数据库写入后由 projector 或明确的 rebuild 边界更新内存 snapshot。不得为了消除流式时序差异而强行把 Run、context、snapshot 放入一个全局事务。
- 配置变化告知：系统提示词创建时固化，Agent 能看到的配置（子 Agent、MCP、Skill、全局 / 工作区 AGENTS.md、Agent 预设、回复语言）登记为提示词来源（`core/context/prompt_sources/`，ABC + 登记表）；提示词与基准同源，基准是 seq 0 系统行与最近一条 `configuration_changed` 通知记下的条目指纹（不存原文）。`request_notices` 在每次模型请求前对账，文档发整份当前全文、替换 Agent 先前看到的那份（补丁要模型在旧版本上自己拼，容易拼错），目录只报增删改；不唤醒、不开新 Run。配置文件是唯一事实源：进程内副本（投影缓存、Agent 注册表）读取时按文件签名（`utils/file_signature.py`）重读，不监听文件、写入方不发通知、注册表不接受内存写入。
- Session 标题的事实源是 `sessions.title`：只存真标题，还没起名时为空、不写占位（界面统一显示「新会话」，前端只在 `lib/session-title/` 一处兜底）；侧栏会话（`user` / `fork`）的每个 Run 首次并入用户输入后（记在执行状态 `title_requested`），由标题支线（`core/workflow/branch/session_title.py`）复用本次 Run 的模型并行生成，写库后经 `SessionTitleUpdatedEvent` 投影到 snapshot `title`。支线成败不影响 Run，用量不计入 Run；workflow 关闭模型 client 前收尾它（有取消信号立即取消，否则等其自身时限）。子 Agent 的标题不改写。
- Run 同时拥有生命周期、冻结执行选项与执行状态（`ReactExecutionState`，workflow 每过一个节点整体存进 `execution_data`；含步骤号与驱动期状态，新驱动只延续步骤号，见 `for_new_drive`），不保存用户正文、图片或附件副本，也不维护独立 checkpoint、不冻结任何工具调用。续跑与唤醒都从模型边界继续；不重放已执行工具。
- Session inbox 是两级消息队列。外部队列（`session_messages` 表，`SessionMessageQueue`）是持久化事实源，只负责入队、按序读取、原地更新（立即发送）、撤回与确认，按入队顺序保存尚未并入 context 的消息（`SessionMessage`：按 `kind` 判别的 body、`delivery`、`project_to_transport`）；只有输入能交接新 Run、携带发起配置（`RunLaunch`），发起配置不进入 context：用户输入（含主人交代的工作），以及另一个会话交来的 Agent 消息（`agent_message`：汇报与旁人的消息，一律 `immediate`，带发送方 `source`，模型读成待评估的 `<agent_message>`；它不开回合，是回复里的一段）。所有消息进模型时都是 user 角色，来源由 context metadata 的 `kind` 表达，后端规则只读 `kind`、不解析正文；通知合成一条带 `<system_notice>` 标签的 user 消息排在用户输入前。何时并入只看 `delivery`（`immediate` 在当前驱动的下一次模型请求前并入，`next_run` 只交给下一个 Run），是否投影只看 `project_to_transport`（用户在卡片上的操作交给模型的输入——应用配置、在这里做——不投影，结局只由卡片显示；不投影的输入不发消费事件、不算撤回目标）；判定规则在 `Action.decide` 与 `PendingMessages`（纯规则），`SessionActor` 只执行判定结果。运行期配置锁定：活动 Run 期间前端锁定配置控件、以当前 Run 冻结的 `launch` 发送（主防线，不做配置比较）；后端入队边界不校验配置。内部队列（`RunMailbox`）是进入 Run 的唯一通道，随每次驱动重置、不持久化，装外部队列行的投递副本与驱动内通知：新 Run 的初始投递取其余种类与全部 Agent 消息、加一条开启它的输入（用户输入因此每个 Run 一条、依次处理），续跑 / 等待恢复与运行中只投递 `immediate`。通知分三级（`NOTICE_LEVELS`，分级、来源与新增判定只在 `message_bodies/notice.py`）：只发生一次的事件归 Session 级、经外部队列投一次，可从事实与上下文重推的状态归 Run 级与回合级、经 `mailbox.notify` 不落库；挂起判定只看能推进活动 Run 的消息（`SessionMessage.wakes`），多数通知不挡挂起；工具产出给模型看的图片是调用结果的一部分（`tool_image`：tool 消息只能是文本），由 observe 节点在整批 tool 消息之后直接写进 context，不经队列。每次普通模型调用前，`prepare_input` 先把 mailbox 里的全部通知合成一条 `<system_notice>` 写入、再逐条写其余消息，外部行都在同一事务内确认（删除）并写入 context，写入以确认删除那一刻的行内容为准；投递不删行，驱动结束、取消或重启丢掉 mailbox 时未确认消息仍在外部队列。mailbox 里的外部行副本是外部队列的子集：用户删除还没并入的输入在 Session 闸门内连同副本一起拿掉（`SessionActor.withdraw_input`）；在途工作为用户输入让位（同批调用、终端审批、提问）前按队列事实标记「已打断」（`mark_interrupted_work`，闸门外的判定以这笔条件更新为准），撤回已打断的输入时投一条 session 级通知，没打断过的就像没发过。
- 排队投影只镜像外部队列（用户输入，与还没并入的 Agent 消息，后者与回复里的来信同样画成「来自 X」）：入队、撤回之后整表刷新（`refresh_queued_messages`），不区分增删；消费投影按 `InputConsumedEvent` 自带的展示绑定构造 user 消息或回复里的来信（还没有回复就连同它建出）、不从排队条目里搬，所以两者之间没有顺序约束。编辑不是后端命令：前端删除还没并入的消息或撤回已并入的消息，正文与附件（文件 part 带路径）放回输入框（`move-to-composer.ts`）。撤回只在 Session 静止（无执行者、最新 Run 已到终态）时接受，不替用户停止——运行中的 Run 用 `begin_run` 时建好的内存上下文，看不到移出；目标须为最新一条已投影的用户输入（按 metadata `kind` 判断；最新一条看得见的输入不是用户亲手打的（来信、主人交代的工作）时没有可撤回目标）；撤回它开启的回合及之后的回合（不通知模型、不开新 Run），语义只归 `turn_withdrawal_service.py`：行不删除，移出模型上下文与前端投影（保留供观测页查看，fork 不复制）；更早调用在这一回合才并入的结果按 metadata `tool_call_id` 保留，途中并入的 Session 级通知重新投递（只关于被撤回调用的除外）；这一回合的后台作业在提交前撤销，这一回合派生的 Session 以 `parent` 收回（被收回子树已交来的汇报随收回截止同事务作废，见 `SessionRecall.mark_cutoff`），队列里只给这些调用送达结局的消息（结论、决定、作废与重启通知）同事务删除；撤回范围取保留的行（含被打断的流式草稿）。最后一个回合被撤回的 Run 不可恢复；Run 只会前进，外部副作用不回滚（见待办）。
- `session_runtime`、取消 registry、snapshot subscriber 等属于当前后端进程内的协调状态，不是持久化事实。
- 渲染进程 `localStorage` 只保存用户偏好（模型选择、最近工作区、常用提示词等），不得存储会话或对话事实；每类偏好是各自领域的 zustand `persist` store，统一经 `lib/storage/preference-storage.ts`（key 为 `cosir:<领域>`，存储不可用在这一处兜住）。按会话 / 工作区 id 存放的前端状态由各 store 在自己模块里登记到 `lib/removal/removal-registry.ts` 释放：`removed` 帧点名删掉的会话，整表帧与目录加载是现存清单（id 自增不复用，不在清单里且不大于最大 id 即已删除），删除动作不点名 store（`tests/unit/removal-registration-guard.test.ts` 守着）。

## 前端架构

- React 负责页面、用户交互、HTTP/SSE 客户端和渲染状态，不得直接访问 SQLite、Agent Runtime 或工作区文件来绕过后端业务边界。
- 配置文件可在外部改：表单只记、只提交用户改过的字段（`lib/form/use-field-edits.ts`），没碰过的随重读更新；整份替换的文档（AGENTS.md、提示词、`.fileignore`、子 Agent）带草稿开始时的内容哈希 `base_revision`，对不上 409、由用户选覆盖或载入（`lib/configuration/revision-conflict.ts`）；「窗口回到前台」只在 `lib/window-attention.ts` 定义（可见且有焦点）。
- 快捷键只在 `lib/keyboard/shortcuts.ts` 登记（分平台键位、作用范围、文案），绑定与展示都从这里取；内层先处理，全局跳过已处理的事件，冲突与保留键由单测守住。
- 后端 snapshot 是对话、Run、usage 和 tool parts 的权威读取来源。Assistant UI runtime state 只用于当前渲染和传输控制，不得原样写回后端作为事实。
- 新会话页就是所选工作区未开始的会话（`SessionRecord.unstarted`：用户会话且从未有过 Run）：`/` 只负责取或建它（`PUT /workspaces/{id}/unstarted-session`，每个工作区至多一个、反复复用、不回收）并转过去，输入、草稿、终端与浏览器标签都是会话页那一套；它不进侧栏（目录在 `useWorkspaceCatalog` 一处分出），版面由会话页空态经 `EmptyThreadFrameContext` 套 `NewConversationFrame`，判定只看会话的 `unstarted`；首个 Run 建立后原地成为普通会话。模型选择的回落链只在 `lib/model/model-selection-store.ts`（会话显式选择 → 最近 Run → 分叉继承 → 工作区默认 → 第一个模型），换模型同时成为工作区默认，不在会话间复制；「这次发送用哪个发起配置、能不能发」（回落链 + 运行期锁定 + 模型目录状态）只在 `lib/assistant/composer/composer-launch.ts` 推导一次，选择器、发送按钮与回车的门槛、提交时的最后检查都读它。
- `AppLayout`（react-router 布局路由，路由表见 `src/router.tsx`）是 workspace/session 导航的稳定容器；`SessionPage`、初始 snapshot 和 Assistant runtime 按 `sessionId` 建立，并由布局直接渲染：切到配置或上下文观测时最近的会话页保活，只有进入其他会话或新会话才替换。普通 workspace 数据刷新不应无故卸载正在执行的 Assistant runtime。
- 会话侧栏（`components/conversation-aside/`，代码里叫 ConversationAside）属于对话区：只在对话页显示当前 Session 的状态摘要卡片（后台任务等，卡片注册表按 id 装配）。它是对话画布上的附注、不是窗格：AppLayout 经 `ConversationAsideContext`（`components/conversation/thread/conversation-aside.tsx`）交给对话视口，与内容列同处滚动容器里的网格、粘在顶部，所以滚动条在视口最外侧、底部终端铺满会话页；没有卡片有内容时侧栏与页头入口都不出现；按对话视口宽度摆放，够宽默认占网格右列，不够只在点开后叠在内容列右上角；顺序、折叠与宽屏开关是全局 localStorage 偏好。后台工作在时间线只留一行，侧栏卡把此刻在跑、能停的叶子平铺成行（含子 Agent 名下的），详情在停靠区的「后台任务」标签。右侧停靠区（`lib/dock/`、`components/dock/`，界面叫「右侧面板」）是一条按会话存放的顶层标签条：标签只是定位器（`DockTab`），内容事实各归其主——浏览器标签归宿主（每个网页就是一个顶层标签，存在性只来自宿主镜像，`dock-tab-projection` 投影、store 只记顺序与激活项；Agent 新开的网页只出现在末尾、不激活不展开，只有正被看着的网页开出弹窗或关闭时才跟随，规则在 `lib/browser/browser-tab-follow.ts`；显示的是本会话加它委派的子 Agent 的网页，按 `displaySessionId`）、文件一律在同一种文件浏览器里看（`components/files/file-browser.tsx`：左树右读，一次只看一个文件，标签显示它，路径各段可点开所在目录），状态按浏览器键存在 `lib/files/file-browser-store.ts`、路径保持来源自己的写法：工作区的「文件」标签根是工作区（按工作区一份），工作区外的本机路径开本机文件夹标签、根是文件所在或链接指向的文件夹（身份是 id，根可往上换，浏览状态随停靠区 `order` 对账释放；目录请求带树根，链接成环只按树根到当前目录判（`AncestorChain`）；文件名搜索与隐藏两种来源共用（`components/files/`），隐藏规则系统级一份、按绝对路径（`/file-browser/visibility`）；后端两种来源只在 `service/file_browser/` 一份读取，差异收在位置对象 `location/`；打开只经 `components/local-files/use-open-local-path.ts`：落在已开标签的根下就复用，不存在只提示；本机路径的写法、比较（Windows / macOS 不分大小写、Linux 精确）与归属只在 `lib/files/local-path.ts` 的 `LocalPath`；规范化后落在工作区内（含根本身）的一律归「文件」）；两种来源共用一套预览器，来源差异只在 `lib/files/file-scope.ts`（`FileScope`：后端接口、查询范围、绝对路径、「添加到对话」产出 `<ref>` 还是 `<file>`），阅读位置与选择按文件记在 `lib/files/reading-state-store.ts`、后台任务看板的视图（列表还是哪个子会话详情）在 `lib/background-tasks/board-view-store.ts`、配置提议审阅（`components/configuration-proposal-review/`）的编辑态在 `proposal-draft-store`。开合与铺满全局、宽度是布局偏好，都只是界面状态；停靠区只在对话页显示，去配置或观测页隐藏不卸载。已打开的内容常驻挂载、看不见时 `hidden`，「此刻是否可见」只在 `components/dock/dock-contents.tsx` 推导、经 `lib/dock/dock-content-visibility.tsx` 交给内容（停文件监听与轮询、全局热键、选区浮条、媒体；原生网页画面显式摘下，CSS 隐藏挡不住它），读尺寸处另做 DOM 可见性自检；外壳贴边（与对话区一条 1px 线，头部是标题栏一行、高度与页头一致），页头只有面板收起时出现的开关；头部的铺满 / 还原与收起是停靠区的常驻控件，只随面板的开合与铺满变，不随有没有标签变（选择页也提供，有意偏离 Claude 桌面版：铺满跨标签、跨会话保持，按标签显隐会留下没有还原入口的铺满态）。入口一律经 `useDockActions`（`lib/dock/dock-actions-context.tsx`，绑定聚焦会话），任何「打开委派会话」都落到看板的子会话详情。会话侧栏与停靠区不互相承载。
- 链接按「识别 → 解析 → 打开」分层：各界面（对话正文、文件阅读的 Markdown、配置预览、终端、工具卡片）只识别链接，解析规则只在 `lib/links/resolve-link.ts`（工作区路径、`#L42` 行号、网页、本机网页文件、页内锚点；点过确认不存在的路径按解析不出处理，只读打开时那份存在性缓存，`lib/links/known-missing-target.ts`），阅读内容的对象图标只经 `components/links/link-target-icon.tsx`（单色、跟随文字，只在对话里显示；站点只用内置品牌图标、不取 favicon（品牌表只在 `lib/brand/brand-icons.ts`，MCP 服务的图标也查它）；彩色文件图标留给文件浏览与胶囊），打开只经打开器 `components/links/use-open-link.ts`（页内锚点在所在的那篇 Markdown 里滚动；工作区路径进停靠区的「文件」并定位行；本机与局域网地址（判定与宿主共用 `electron/shared/local-network-host.ts`）、不带行号的 `.html` 在所属 Session 的内置浏览器打开；其余网页确认后交宿主用系统浏览器）；打开器由界面注入识别层、识别层不设开关，Skill 详情页的打开器把 Skill 自己的文件交给阅读区。Markdown 的 HTML 处理取 Streamdown 默认流水线、只去掉 rehype-harden（它会改写相对地址），网站图片换成链接；链接文字只用主题 `--link`，样式只在 `styles/markdown.css`；行内代码是字面内容，可打开的路径悬停才提示；什么值得链接、怎么写在系统提示词里。Markdown 的渲染面只有一处判据（`components/markdown/markdown-surface.tsx`）：对话线程的消息区声明为对话，渲染组件把 `data-markdown-surface` 写在根节点上，组件、Streamdown 选项与 CSS 都认它；文件与配置预览、Skill 详情、输入框上方的摘录条是文档面，用 Streamdown 默认的块级外观。对话里的代码块由应用画（`conversation-code-block.tsx`）：不限高，长行不折、放不下时横向滚动并在右缘渐隐，复制、下载、全屏悬停才出现；全屏浮层（`code-block-fullscreen.tsx`）只看这一块，长行按窗口宽度折行。
- 「选中 → 对话」只经 `components/text-selection/` 一层：各界面（对话回复、文件阅读器）只提供选区来源，浮条、评论框与 Cmd+L 共用；产物一律是摘录胶囊 `<quote>`（原文 + 批注，来自文件时带位置），输入框画成上方的摘录条（`quote-cards` 拆合正文）；`<ref>` 只用于 @ 提及与添加整个文件。
- transport resume/attach 只重新订阅 Session；business resume 才继续后端执行。前端实现和命名必须保持两种语义可辨认。
- 业务命令统一经 `lib/assistant/session-commands.ts` 按 Session / 消息寻址；后端处理完这次命令才返回，命令被拒以 HTTP 409 同步抛出（发送类命令收回乐观消息、恢复草稿；乐观消息只按客户端 id 换成正式消息：命令 id 随请求作为 `clientMessageId` 发出，后端存进展示绑定、在排队、并入与冷重建三处投影里原样带回，`reconcilePending` 不按「新出现了几条」推断；图片在提交里、POST 前才上传（`pending-images`），上传失败同属被拒，同一 Session 的提交按点击顺序串行；恢复经 `recoverRejectedCommands` 只依赖 sessionId，不随页面或订阅失效；草稿在 `composer-drafts`），全部输出由 Session 长订阅推送。「这次运行结束」按 `activity` 从活动态（`running` / `suspended`）落到终态判定（`onActivitySettled`）；fork 入口挂在回复脚注上，请求按 `replyMessageId` 定位，回合没了结时入口置灰（入口规则见「数据与事实所有权」的 Fork 条目）。运行中回车（与发送按钮）是插话、⌘回车（快捷键 `queueMessage`）加入队列，意图经 assistant-ui 的 `composer.send({ steer })` 带到请求的 `queue`；还没并入的消息按 `delivery` 分流（`messageDelivery`）：插话是对话流末尾的气泡，排队的在输入框上方的排队条（`queued-message-bar.tsx`，含正在提交的排队发送）一行一条，两处共用立即发送、编辑与删除（`queued-message-actions.tsx`；编辑与气泡撤回见「数据与事实所有权」）；活动 Run 期间模型与工具控件只读，发送使用当前 Run 冻结的 `launch`（`lib/assistant/run-launch.ts`）。Agent 消息并入后一律是回复里的 `agent-message` part（Run 由它开出时是回复的第一段），相邻的几封收成来信组（`turn-layout` 的 `AgentGroup`，`components/conversation/turn/agent-message-group.tsx`），不随过程收起；还没并入的在 thread 按 `source` 分流到 `AgentInboundMessage`。各处共用 `AgentMessageRow`（`components/conversation/thread/agent-message.tsx`，行上只标发送方，默认收起；展开看原文，「打开来源会话」按来源 Session 类型跳侧栏或进看板的子会话视图），不可编辑，也不认领用户的乐观发送。
- 前端测试分层：Vitest 验证模块行为（含 main 进程的 supervisor 规则）；Playwright E2E 用 Vite + 内存测试服务；桌面 E2E（`playwright.desktop.config.ts`）用 Playwright 驱动真实 Electron 宿主与后端，只覆盖进程与窗口行为；都不覆盖后端崩溃恢复，不得视为完整集成测试。

- 最终回复语义由已提交的模型响应与 Run 结局派生：哪几条响应构成最终回复只在 `core/context/final_reply`（最后一条，加上同一回合里紧挨着、只调用了 `ToolDefinition.part_of_reply` 工具的几条），`final_output`、实时投影与冷重建共用；实时与冷重建同源，前端不得按末尾文字或 `final_output` 猜测。对话过程折叠与工具组折叠是两层阅读状态：独立工具属于过程，不属于普通工具组；只有正常完成且有最终回复才默认收起，用户显式选择优先。

## 工具 UI 渲染边界

工具执行结果的前端渲染是后端 `ToolObservation.display_data` 与前端 renderer 之间的稳定契约，不新增进程或服务；完整字段规范见 `apps/backend/app/core/tool/tool_ui_display_contract.md`，本文件只描述边界。

- 两层契约：展示外壳（图标、动词、调用行标题「意图 · 目标」）归前端，后端不声明、不下发任何展示文案——工具名是封闭集合，前端工具目录（`apps/desktop/lib/assistant/tools/tool-catalog.ts`）按 `toolName` + `args` 查表得出（标题取动词，参数难读的终端命令与页面脚本优先取它们自己的 `intent` 参数；区头按动词计数），后端注册表守卫核对目录覆盖全部工具；按工具名查表是声明式的、允许，按工具名写渲染分支仍禁止。工具执行准入只由执行门禁裁决，被拒的注册调用仍发布失败事实，不因呈现类别过滤生命周期。工具呈现类别由 `ToolDefinition.conversation_presentation` 唯一声明，Transport 实时投影与冷重建使用当前定义；类别不进模型 schema 或持久化 metadata。前端依类别分流工具活动、独立卡或静默调用，具体视图与交互按 `display_data.kind`、`awaitingUser` 等事实决定。后台看板条目与 `wait_messages` 提示的标签由工具从事实里取（命令的 `intent`、子 Agent 名）随后台工作登记。成功态非空 `ToolObservation.display_data` 是工具结果的结构化事实（与过了输出预算的模型 `content` 不是同一份），必须有稳定 `kind`，由后端展示纯函数投影（`app/tools` 的工具在 `apps/backend/app/tools/display/`，`core/tool` 的工具在各自目录），不执行额外 IO。错误态没有展示数据（只画失败标志），真实发生的部分结果除外。只用于展示的参数（如 `description`）不可信：执行、安全策略与日志只认真正的业务参数，需要用户批准的界面必须展示原始参数。
- 挂起不是展示数据：调用之后还要等什么由 `ToolObservation.waiting` 声明（等用户决定、后台占位、等消息三者互斥，前后两种挂起 Agent），调用当步闭合、结果照常写入，observe 结算观察后交给 prepare_input；后台工作属于 Session，Run 答复时不等它们，结论稍后到达时唤醒或开出新 Run。prepare_input 是唯一挂起决策点，依次检查取消、挂起与步数上限：有可唤醒输入就直接继续，否则挂起、释放执行者，结果到达再继续同一个 Run。HITL：需要用户决定的工具声明 `ToolDefinition.user_decision`（目前只有提问 `ask_user`），首次调用只登记待决事项并返回等待占位（`tool_awaiting_decision`）；决定入口是通用的，按 `tool_call_id` 寻址、以占位行仍为 `pending` 且没有后台工作记录判定是否仍在等待，同步校验队列里没有重复决定后入队 `decision` 消息，不读工具自己的业务事实；决定作为消息交给模型（到达时唤醒挂起的 Run），并入的同一事务把占位推到 `completed`。等待到用户回应为止：作答、跳过或说了别的话，模型又问一次、发起它的 Run 落定也结束等待（作废与作答结算只在 `core/workflow/user_decision/`）。需要用户亲自在网页上操作（登录、验证码、支付、未经明确要求的提交）时，Agent 在回复里说明后结束回合，规则在系统提示词的浏览器段落。决定入队统一经 `service/conversation/tool_decision_service.py`。
- 状态唯一来源：`ToolObservation.status` 表达工具执行结果，取值 `success`/`error`/`cancelled`；Transport 侧工具 part 生命周期为 `pending`/`running`/`completed`/`failed`/`cancelled`，其中 `completed`/`failed`/`cancelled` 由 observation 经 `success→completed`、`error→failed`、`cancelled→cancelled` 投影，`pending`/`running` 为执行前/执行中状态；「等你操作」（HITL 等决定）是 part 的显式字段 `awaitingUser`（占位行 `pending` 且不是后台占位，`project_tool_result` 一处计算；等终端批准不在 part 上，前端按 `terminal.approvals` 的调用 id 接上，见 `approvalCallIds`），前端不从 `pending` 推断。前端不得建立第二套状态机，也不得从 `args`/`result` 反推展示结果。
- 模型运行状态与推理正文分离：模型流状态机统一发布瞬时活动与正文事件，不发布推理原文，Transport 投影到 `activity.modelActivity`；它不参与调度、不持久化，模型步退出或 Run 离开运行态清除。Thread 负责当前状态，不能依赖助手消息是否存在；对话 wire 不包含推理原文，模型上下文保留原文，独立上下文观测 API 提供读取。
- 前端回合结构：消息按原始 part 顺序投影，正文槽位身份稳定，工具活动、待决定事项与结果分别表达不同职责；布局与可见性只归 `lib/assistant/turn/turn-layout.ts`，渲染与估高共用其结果。挂起原因与最终答复分段不是现有 wire 事实，不由 UI 猜测。工具呈现类别归 ToolDefinition、文案与图标归 tool-catalog，问题之外的结果信号（非零退出、部分成功）只留在调用行，工具组摘要汇总失败与取消，并上浮产出（改动增删行数之和、图片缩略图，图片按展示类型收集在 `lib/assistant/tools/call-images.ts`）；文件结果记录逐次操作，不推断工作区净变更。开合归 Session 分桶的 disclosure store；跨表面的命令暂态归 command-request-store（一种操作一个槽位，只有 Session 停止需要对账：活动离开活动态即收尾、订阅断开转待确认；调用级按钮只在目标存活时渲染，存活由目标自身的事实决定），不受详情/会话组件卸载影响。两次中断（旁白、独立工具、交付卡、Agent 来信）之间的思考与工具调用是一个活动段、只占一行：运行时扫光说当前状态并计这个状态的时长（起点只取后端事实：调用与模型步的 `startedAt`），结束换成汇总；改动卡在回合落定后出现（按文件身份 `absolutePath` 归并，只收工作区内的文件），交付卡一次交付一张、在调用处即时出现，过程收起时常显并排在最终回复之上。
- 前端调用行：`components/conversation/tools/call-row.tsx` 是工具调用的唯一渲染入口（一行：图标 · 标题 · 时长 · 目标 · 元信息 · 状态，图标、标题与目标来自工具目录；每行至多「标题 · 目标 · 一个结果量 · 一个问题信号」：目标写用户认得的实体（路径中间省略保留文件名、终端名、子 Agent 名，不写 id），结果量可截断，问题（失败原因、取消、等你操作、实体状态、结果信号）单独一格不被挤掉；运行中标题扫光、超过 3 秒标题后出现时长，成功不说话；「打开」悬停才显示（`call-open-button.tsx`）；终端的「转到后台」与停止在卡片底部状态条、与时长同一门槛出现，不在行上；同一调用从排队到终态形态不变），详情高度统一由 `DetailBudget`（`components/conversation/tools/detail-budget.tsx`）设上限，条数与体积的上限在后端定；`call-view-registry.ts` 只按 `display_data.kind` 选视图（`CallView`：`meta` / `status` / `detail` / `actions`；在看板上的调用（后台命令与派生子 Agent 的委派，只按看板判定）由 `resolveCallView` 一处裁掉详情与操作，整行点击进停靠区的后台任务看板并定位），无 kind 或未知 kind 退化为只有标题与状态的纯行，不导致消息流崩溃。禁止按工具名编写专用渲染分支，禁止从 `args` / `result` 反推状态。
- 错误三通道隔离：工具失败在调用行上只是一个标志、不带说明（原因只给模型，`tests/test_tool_failure_display_guard.py` 守着），取消只带取消原因 `cancelReason`；Run 错误 `error.message` 可直接使用模型 HTTP 响应体的 `message` 字段供用户排查，但不得透传完整响应体。生命周期走 Transport status。前端不展示堆栈、原始异常、原始 prompt、凭据或大段模型正文；执行失败/取消可以携带执行器实际收集的结构化部分结果（如终端输出），状态与结果分离；不得伪造成功数据或透传原始异常。
- 当前已注册工具 `kind`（视图见契约）：`read_file`→`read-file-meta`（读到文本）或 `image-read`（读到图片；按文件内容判定，一次一个文件，图片读过也登记已读）、`search_content`→`content-search-results`、`find_files`→`file-list`、`write_file`/`edit_file`→`file-changes`，`execute_terminal`→`terminal-result`、`terminal_*`→`terminal-session`（`terminal_stop` 无展示 `kind`）、`web_search`→`web-search-results`、`web_fetch`→`web-fetch-urls`、`delegate_task`→`delegation-result`（子 Agent 在看板上，行归看板；状态、打开与停止都在看板）、`start_session`→`session-proposal`（静默调用：同一回合的提议由前端合成一张卡画在回复下方、各阶段常显（`lib/assistant/turn/session-proposal-layout.ts`），每行的去向只读后端事实——`lineage.startedSessions` 与 part 的 `proposalOutcome`；开出的 Session 经目录失效推送进侧栏）、`session_send` / `session_read` / `session_stop`→`agent-session-result`（消息只展示收件方和打开操作；读取与发送覆盖整个工作区、停止只针对直接派生的，`session_list` 无展示 `kind`），`wait_messages` 无展示 `kind`（正常调用默认隐藏，异常仍可见）、`propose_configuration`→`configuration-proposal`（Agent 只提议、不写配置：卡片常驻、不挂起，用户在卡片或停靠区的配置提议审阅里勾选、修改、填密钥槽后应用；条目身份（目标与指纹）提议时定下，用户只能改内容、改名即这一项失败，应用时锁内比对指纹（过期不覆盖）、只写用得到的密钥、不留原值（没有一键还原），结局投影为 part 的 `configurationOutcome`，并在同一事务发出一条不投影的用户输入把逐项结局交给模型（按条目编号指代，不回显模型写的文字）；密钥值只随应用命令写进本机配置，不进上下文、结局与日志；规则在 `service/configuration/proposal/`），`read_configuration`（脱敏的配置视图，`service/configuration/configuration_read_view.py`）与 `search_mcp_registry` 无展示 `kind`、`present_deliverables`→`deliverables`（展示数据只带这批的说明 `note`；交付记录是结果行 metadata 的 `facts.deliverables`，投影为工具 part 字段；侧栏「产出」卡读 snapshot 顶层 `outputs`：交付 ∪ 文件工具在工作区里新建的文件（`ToolResultFacts.created_files`，唯一落点 `FileFacts.as_result`，不出交付卡），合并只在 `conversation_state_output`）、`offer_next_step`→`next-step`（回复下方的回顾与建议按钮：当场返回、不挂起、不登记，点按钮即发出标签原文，只在会话最后一条正常完成的回复上可点，其余已落定的回合留一行可展开的痕迹）、`browser_navigate` / `browser_snapshot` / `browser_act` / `browser_screenshot` / `browser_logs` / `browser_evaluate`→`browser-page`（截图带附件 asset id，act 带每一步的目标与结局；工具图片与用户消息图片共用 `components/image/` 的缩略图 `ImageTile` 与图片组 `ImageStrip`，尺寸只在 `lib/image/tile-size.ts`；`browser_tabs` 无展示 `kind`，走通用卡片）。
- 工具产出图片：图片按与用户上传相同的规则存进系统级附件库 `.cosir/attachments`（`AttachmentService.save_image` / `import_image`，图片规则只此一份，工具不自行校验；全部会话共用、按内容寻址、永久保留；视图被缩放、转正或转码时原件存在 `originals/`，`SavedImage.source` 指向 Agent 该读的全分辨率文件），观察经 `tool_success(images=...)` 携带视图文件名；Agent 对附件库只读（`ProtectedPaths.readable_roots` 是文件工具与沙箱终端共用的唯一登记），看细节用 `read_file` 的 `region` 在原图上裁，其余处理先复制到会话临时目录；本次 Run 的模型不支持图片时，工具照常执行，结果里的图片由 observe 一处改写成说明（`withhold_unviewable_images`），各工具不另做判断；请求时由 `vision_input` 解析，与用户上传图片同一条路。
- 文件变更职责：文件系统只归工具层（`app/tools/file_system/`，工具入口在 `tool_handler/file/`）；core 把文件事实当不透明 JSON 存放、经执行上下文原样交还，读后变更经端口 `core/tool/file_change_notices` 问。已读资格从进入模型上下文的结果事实折叠、与当前磁盘版本比对，正文被截断的结果不算已读。内容修改需先读，整文件替换需已见全文，edit_file 继续校验原文。删除和移动走终端；终端对文件系统不透明、写入范围只由 OS 沙箱划定，命令结束时只核对读过的文件在命令运行期间的变化（基线在启动时记下）、当场告知并登记写入者。读过的文件被别人改动或删除，下一次模型请求前告知并写明修改者（`read_changes`）。
- 展示数据不是后端事实源：`display_data` 只服务 UI 渲染与重连恢复；`ToolObservation.content` 不被当作通用 UI 展示数据来源。

## 后端架构

- `api` 负责 HTTP schema、依赖注入和错误映射；`service` 负责领域规则与用例编排；`storage/CRUD` 负责数据库访问。API 和 Runtime 不应绕过依赖装配与 service 直接组织业务 CRUD。
- CRUD 不承载领域状态迁移或事件语义。无外部 `db` 时可以完成单次存储事务；传入外部 `db` 时加入调用方事务且不自行提交。跨表、状态迁移及提交后发布由 command/use-case/service 负责。
- Run 状态事件只能在数据库条件更新成功后发布，重复状态迁移不得重复发布。workflow 节点只产生普通 conversation event，经统一 workflow 消费边界交给 projector；不得直接发布 Run 状态事实。
- `session_runtime` 是进程内并发协调层：session operation 串行化同一 session 的每次推进（Run 创建、唤醒、恢复由 actor 发起，撤回也在闸门内）；workspace operation 仲裁 fork、删除和关闭等结构性冲突。其锁和 registry 不跨进程、不跨重启。
- 删除 Session = 停止 + 删除记录（`SessionService.stop_then_delete`，与 workspace 共用；只删面向用户的会话，委派子 Agent 随派生方删除）：先在任何锁之外停下派生子树的 actor，再只持 workspace 闸门在一个事务里级联删除；侧栏树的挂靠在 `extra.sidebar_parent_session_id`（分叉挂来源、提议开出的挂提议方，只有侧栏会话有；复制来源 `extra.fork` 与开出来源 `started_by` 是不可变的创建事实），不在派生子树里（`session_list` / `session_read` 覆盖整个工作区（派生树之外只列侧栏会话）、`session_stop` 只停直接派生的（`core/tool/session_management/`，寻址规则在 `addressing`）；消息投递不授予控制对方的权限），默认不随它删除、只改挂到被删根的上一级；用户选择「一起删除」（`DELETE /sessions/{id}?withChildren=true`）时树上的全部后代作为额外的根一并停止和删除，删除的就是停止阶段收集到的那批，响应返回实际删除的 Session id。Session 级资源（终端、后台结果、临时目录）在删除提交后回收，不依赖停止时有无执行者。
- `RunDriver` 与 workflow 跑在事件循环上，事件循环上不做阻塞 IO、不交出执行事件（投影持全局锁读库）：领域 service 与 CRUD 一律同步，async 只留给真要等待的边界、其中同步段经 `asyncio.to_thread`，没有要等的 workflow 节点写成同步函数（workflow 放进线程），登记表变化经各自的通知线程回调，HTTP 路由不等待就写 `def`（运行期守卫 `tests/event_loop_io_guard.py`，心跳 `tests/test_event_loop_blocking.py`）。一批工具调用由 `tools_node` 按顺序逐个在工作线程执行，不做执行层并发、不做子进程隔离；需要时限或中途停下的工具在 handler 里自己守、自己轮询取消信号。
- Hook 是运行期扩展边界：registry 负责注册索引，interceptor 负责触发、匹配、拒绝短路与失败安全；异常默认记录放行，不阻断主 Run。
- 模型工具的 schema 复用 OpenAI SDK 从参数模型生成，再做必要的平台收窄，全部工具同一种形状（`core/tool/schemas/model_tool_schema.py`）：封闭对象、全部属性必填、「没有值」用可空类型表达，所以有本地默认值的参数模型也必须显式填写。是否 strict（由厂商用约束解码强制这份 schema）由 `ToolDefinition.strict` 声明，缺省不开：只给参数有结构（嵌套对象、数组、枚举）且写错代价高的工具开，参数扁平的工具不开，值是否合法一律由本地校验裁决。strict schema 必须同时被 OpenAI 与 Anthropic 接受，约束取两家的交集并以 Anthropic 的总量上限为准：不带数值范围、数组长度与字符串长度约束（导出时挪进字段描述）；一次请求里 strict 工具不超过 20 个、它们的可空参数合计不超过 16 个；延迟工具同样占名额，不开 strict；另有本地算不出来的语法体积上限，改动 strict 工具的集合或参数后要用真实模型跑一次。前几项由 `tests/test_strict_tool_contract.py` 核对。一次模型请求的工具列表只有 Session 工具面里不延迟的基础 schema，准入名单另含本 Session 上下文里已加载的延迟工具，两者只在一处推导（`RequestTools`），请求时不另外改写。延迟工具（外部工具，与声明了 `ToolDefinition.deferred` 的内置工具：浏览器一族与少用的协作、配置工具）不进基础 schema：模型先看名字目录（提示词来源，随配置变化通知增减），经工具检索把完整定义取进一条 tool 消息，metadata 记下加载了哪些工具，之后模型照着这条消息按名字直接调用；加载不改请求前缀、不打断提示词缓存，延迟工具的参数不受服务端 strict 约束、由准入本地校验兜底。定义怎么交给模型按协议定：OpenAI 协议不进工具列表；Claude 调不了没声明的工具，内置的全部带 `defer_loading` 声明，MCP 的在加载它的那一批结果之后、下一条模型响应之前按值追加（`core/llm_provider/anthropic_messages.py`）；「已加载」只从上下文推导、不另存，分叉、恢复、重启随上下文延续，撤回回合即卸载。内置的延迟工具随工具面创建时固化（`SessionToolSurface`，分叉原样复制），外部工具（只有 MCP）经端口 `core/tool/external_tools` 接入、目录现读；两类合成一份目录（`core/tool/handler/deferred/deferred_catalog`），检索与目录通知都只读它；有延迟工具的 Session 一定带 `tool_search`，因此子 Agent 也能用 MCP；准入同样减去本 Run 禁用的工具；外部服务给的 schema（MCP 的 `inputSchema`）不满足 strict，按非 strict 导出。工具执行入口仍负责本地业务校验。
- 对外联网失败（代理不通、域名解析、连不上、TLS、超时）只在 `utils/network_failure.py` 按异常类型归类，网页工具、MCP 注册表与服务、模型调用共用它给用户 / 模型的说法：代理拒绝隧道时报错文字像远端的 503，各自 `str(exc)` 会错怪远端并诱发重试。
- 给模型拼标签只经 `message_bodies/rendering.py`（属性完整转义，正文按来源防标签：用户本人的话只防自己那层，其余防全部消息层标签）；外部内容（网站、MCP 服务器给的文字）进模型只经 `core/tool/results/external_content.py`：带来源的 `untrusted` 块加结果末尾一句收尾，规则只在系统提示词定义一次；工作区文件与终端输出不算外部内容。
- 模型配置的事实源是系统级 `config/models.json`（连接与其下模型两层，Key 只存一份；模型 id 为「连接 id/模型名」，Run 只存 id、无外键），由 `ModelConfigService` 现读现写；运行时模型构建只消费解析后的配置。协议是连接的事实（`openai` / `anthropic`，建好后不可改）；模型的能力只有上下文窗口、是否支持图片与推理强度档位（`effort_levels`），先取模型列表接口报的，只是预填、可改，没报的由用户声明；地址与 Key 一律必填（Anthropic 协议也接兼容地址，不回落到官方地址）。强度只在 `resolve_model` 收敛到模型的档位，用户亲手选的档位不对在发送边界拒绝。能力目录不等于连接可用性，连接测试也不等于 Agent Run。
- 模型边界是 `core/llm_provider/base/` 的 `ChatModel`：每种协议一个实现，由 `model_factory` 按连接的协议分派；workflow 只认它的流帧与归一响应（结束原因、用量），厂商 SDK 的类型不出 `core/llm_provider`。发现模型、失败归类（`ErrorKind`，Run 失败与连接测试共用）也是协议自己的事实。发给模型的历史只追加：系统提示词与工具面固化、配置变化走通知、分叉原样复制已有行——Claude 的思考块绑定在它之前的全部内容上，改写即失效；Anthropic 的消息转换必须确定且只追加。
- 诊断使用本地结构化日志与上下文观测页（按 `session_id` + 可选回合读取），不接入外部 tracing。
- RuntimeMessageContextManager 是 Session 上下文的运行时协调入口与 working copy owner，持有 Space 交来的固定系统提示词、内存消息列表（每次 `begin_run` 从库重建，改库用例无需通知或卸载它）、消息序列、SDK 消息持久化与工具协议闭合；持久化事实归 context 表。inbox 消息由 `SessionActor` 投递进当前驱动的 mailbox，`prepare_input` 节点经 `add_message(db=...)` 把队列确认与 context 写入放在同一事务，提交后经 `EventSink` 发 `InputConsumedEvent` 投影；节点不持 Session 闸门。Run service 负责生命周期与恢复决策。
    - `tool_call_id` 在 Session 内唯一：`save_model_response` 在冲突时改写厂商 id（不冲突时字节不变），全部下游按 id 寻址。
    - ContextEntry 作为上下文消息单位，承载稳定消息身份、Run 归属与排序；正文采用 OpenAI SDK 请求消息格式（各协议共用的规范格式；assistant 行随行保存回放状态，只发回产生它的连接，外壳规则在 `core/llm_provider/canonical_message.py`、payload 归各协议实现），附属信息按消息角色使用单一强类型 metadata 保存；用户展示绑定、模型响应信息和工具展示事实不进入模型请求。

## 代码目录边界

- `apps/terminal-worker/`：Rust Terminal Worker，用户命令进程的唯一启动与清理者——`worker/` 按首帧分派会话模式（`session/`：PTY、屏幕模型、shell 集成）与执行模式（`exec/`：管道、无 stdin），两者共用主循环与结局裁决（`worker/drive.rs`、`worker/lifecycle.rs`）和进程归属与清理（`process/`：会话号 / 进程组 / Windows Job，退出只观察不回收）；平台差异按能力分目录、按平台分文件（`posix.rs` / `macos.rs` / `linux.rs` / `windows.rs`），`mod.rs` 只用 `#[cfg]` 选择（`tests/platform_cfg_guard.rs` 守着）。
- `apps/desktop/electron/`：桌面宿主——`main/`（窗口、托盘、退出流程、宿主 IPC、桌面日志，`backend/` 为后端进程生命周期，`host-link/` 为宿主工具链路客户端与方法注册表，`browser/` 为内置浏览器）、`preload/`（`window.cosirHost`；`browser-page.ts` 是内置浏览器网页的 preload）、`shared/host-contract.ts`（宿主控制面契约）、`resources/`（图标）。
- `apps/desktop/`：`src/`（React 入口与根组件）、`styles/`（全局样式）、`components/`（页面与展示）、`hooks/`（与业务无关的通用 hook）、`lib/`（不渲染的一切：与后端和宿主通信的客户端与契约、按领域的界面状态 store、纯规则与基础设施；离开组件仍成立、能单测的放这里）。
- `apps/backend/app/api/`：HTTP 路由、schema 与错误映射（Assistant Transport 的路由属于传输层，在 `assistant_transport/api.py`）。
- `apps/backend/app/assistant_transport/`：HTTP 路由（`api.py`）、Assistant wire 协议（`request/`、`state/`）、Session 长订阅与 SSE 编码（`stream/`）、用户命令编排（`AssistantTransportService`）、snapshot 投影与冷重建（`projection/`）。
- `apps/backend/app/service/`：用例编排，目录名即能力（`conversation/` 是 context 跨行用例、HITL 决定与撤回）。
- `apps/backend/app/models/`：跨层共用的数据契约（`*_record` 值对象、枚举、领域异常，ORM 在 `storage/model`），一律从子模块导入；`models/session/session_kind.py` 的 `SessionType` 是 Session 类型的唯一事实源（提议开出的会话仍是 `user` / `user_fork`，提议方另记在 `started_by`）；`SessionRecord.extra` 使用严格的 `SessionExtra` 值对象，存储边界负责 JSON 序列化与校验；`SESSION_KINDS` 是以枚举为键的能力规则表（每类 Session 能否承接需要用户界面的工具），派生方式本身（发起工具、建出的 Session 类型、深度增量）是封闭集合，按工具名枚举在 `core/orchestration/derivation`；Session 创建时固化的基础工具 schema 据两表与派生深度过滤（规则见「数据与事实所有权」的子 Agent 条目；用户新建与用户手动分叉深度为 0；分叉原样沿用源 Session 的 schema 以接上缓存，派生限制由运行期准入执行）。
- `apps/backend/app/storage/`：SQLite engine、schema、CRUD 与事务；`session_runtime/`：进程内 session/workspace 并发协调。
- `apps/backend/app/core/`：agents/context/llm_provider/workflow/tool/permission/hook/events，覆盖 Agent 定义、上下文、模型供应、workflow（含 inbox、取消信号与模型支线）、工具、权限规则（受保护路径）、运行期扩展与执行事件。`core/workflow/message_queue/` 承载 inbox 消息语义（`SessionMessage` 与 `message_bodies/`）、外部队列 `SessionMessageQueue` 与待处理消息的挑选 `PendingMessages`，推进判定 `Action` 在 `core/workflow/dispatch_policy`；投递通道 `RunMailbox` 与执行状态、`RuntimeContext` 在 `core/workflow/execution_state/`；调度 actor 在 `core/session_actor.py`，其执行者登记在 `core/session_execution.py`；多 Agent 编排在 `core/orchestration/`（派生关系上的全部规则，actor 与 service 只按时机调用；不是工具：派生方式与深度 `derivation`、停止规则 `stop_policy`、交出去还没了结的工作 `outstanding_work`、落定时向上汇报 `reporting`、上游停止时的收回与派生投递后的对账 `session_recall`）。`core/workflow/branch/` 承载与主线并行、随本次驱动收尾的模型支线（Session 标题）。真正需要「调用闭合后工作继续、结论稍后回投」的只有终端命令：它的结果登记、作业、结论与投递归终端工具层（`tools/tool_handler/terminal/` 的 `command_results`、`command_job`、`command_conclusion`（前台观察与后台回投同一段正文）与 `background_result_delivery`；后台条目的结论由登记表订阅作业回投，转后台时登记表接过订阅），core 只经依赖倒置端口 `core/tool/background_commands.py` 问「还有没有运行中的命令、撤销它们」（汇报结局、`wait_messages`、收回），lifespan 注入；Run 之外的占位结算（撤销、用户取消、重启，HITL 共用）在 `core/tool/placeholder_settlement.py`。终端独有的前台等待、用户转后台与观察组装归 `ExecuteTerminalTool`，等待和结果路由状态按每次调用创建，不保存在工具实例上；前台不自动转后台，后台命令缺省不限时；挂起只来自显式等待。运行中命令的观察归 `tools/terminal_runtime/command/running_command*`（与交互会话共用读取底座 `observed_terminal`）；给模型的命令输出统一经 `output_normalizer` 去掉控制序列。命令输出只在 `terminal_runtime/command/command_output` 收集一次，卡片只留最近一段（`core/tool/terminal_output_window`），全文超过模型预算时边跑边写进会话临时目录（`core/tool/execute/full_output_file.py`，与其他工具的超长输出同一处，单文件有上限、随会话回收）。以 `(session_id, tool_call_id)` 为键的进程内登记表 `command_results`（`execute_terminal` 的后台命令经它回投 `background_result`，`wait_messages` 等待本 Session 仍在后台执行的命令与没了结的派生 Session，上游收回、删除时撤销全部条目（删除不等命令退出；停止收尾的时限只归执行后端），用户停止 Session 不撤销，单停的回执按 `owed` 唤醒）；重启收尾整体归 `RecoverService`（结算残留占位并给被中断的 Session 投一条重启通知，见 `recover_service.py`）。看板条目投影进 snapshot `background.tasks`（这个 Session 交出去的工作，对齐 Claude Code 的 Background tasks：后台命令与直接派生的子 Agent 同列。命令的历史与卡片共用占位 metadata 的 `BackgroundWork`，随工具 part 进入快照工作副本，看板是「工作副本里的工具 part + 登记表活条目」的纯函数，不查库；活条目在占位写入前就可见，工作已结束而占位未落定时为 `settling`；重启后历史保留。条目带发起它的回合 `turn`（前端据此判断能否分叉）与 `inherited`（分叉继承来的，终态、不能停；继承的子 Agent 带冻结结局，取继承历史里的最终汇报）。子 Agent 条目只带 `sessionId`、`outstanding` 与 `subtasks`（是否没了结与派生子树里在跑的后台命令、更深层没了结的派生会话，都取 `OutstandingWork` 的口径（整棵树批量求值 `open_in`），`project_subtasks`；后代变化经 `refresh_ancestor_boards` 沿派生方链刷新上级看板），状态由前端读应用级会话状态推送，合并只在 `lib/background-tasks/board-items.ts`；点行进看板的子会话视图，停止按会话停止，子项按所属会话单停），可转到后台的前台等待另投影为 `background.foregroundWaits`（只服务工具卡片的「转到后台」，前台等待不进看板）；工具卡片状态的事实源是后台占位行 metadata 的 `background` / `status`，沿用 HITL 占位「只更新展示状态」的做法，结论的确认、并入与占位结算在同一事务提交（没有活动 Run 时按结论结算：入队之后、Run 落到终态、重启收尾之后，见 `settle_queued_results`），正常交付推到 `completed`（作业带卡片终态时一并写入展示数据，如后台命令的最近一段输出）、撤销时推到 `cancelled`。`core/tool/` 承载工具契约（schemas、结果构造、handler 基类、参数校验）、执行管线（`execute/`：准入、调用 handler、输出预算）、注册表与不依赖本机运行环境的工具（只用后端内部状态或远端服务，换机器、换工作区行为不变，如提问、等待、委派、网页搜索与抓取）：通用工具在 `handler/`（每个工具一个入口文件、同族参数模型与辅助代码在同名子包，如 `web/`、`wait/`），多 Agent 的工具与工具面规则（委派、派生方式、Agent 消息体）在 `multi_agent/`，会话管理工具（提议新会话、给其他会话发消息、列出 / 读取 / 停止派生树里的会话）在 `session_management/`。`core` 不依赖 `assistant_transport`：执行事件只定义事实，经进程级 `EventSink`（`core/events/event_sink.py`，lifespan 注入 projector）交给消费方，「外部队列变了」也是一条事件（`SessionQueueChangedEvent`）；workflow 与工具的其余协作者直接使用具体类型（见「抽象按需引入」）；Transport snapshot 的投影在 `assistant_transport/projection/`。
- `apps/backend/app/tools/`：依赖本机运行环境的工具（文件系统、shell 与 Terminal Worker、宿主、MCP stdio 等本机进程）的实现及其参数模型、展示投影、终端运行时（`terminal_runtime/`：`session/` 交互会话、`command/` 一条 `execute_terminal` 命令、`observation/` 两者共用的读取模型，根上是两种模式共用的 Terminal Worker 客户端；不依赖终端工具 `tool_handler/terminal/`）、本机 shell 定位与用户命令环境（`shell/`：`execute_terminal` 与交互终端共用的唯一事实源；各自开放哪些 shell、`auto` 指什么、用什么参数启动仍归各工具，进程一律由 worker 派生；后端启动时先合并用户登录 shell 环境，用户命令子进程的环境只经 `command_environment` 构造）、宿主工具链路（`host/`：连接持有者 `HostLink` 与调用入口 `call_host`）、内置浏览器的后端客户端（`browser_runtime/`）、MCP 客户端、长连接池与外部工具目录（`mcp/`；服务配置契约在 `service/configuration/mcp/configuration.py`，配置页也读它）与工具装配（`tool_registration.build_tool_registry`，lifespan 注入）。本层将来拆成远程执行端，与 core 之间朝只经 `core/tool` 工具契约收敛：依赖方向只允许 `app/tools → core/tool`，`app.core` 不得导入 `app.tools`（`tests/test_core_import_boundary.py` 守卫）；新增对 `app.service`、`core.workflow` 内部、数据库或进程内单例的直接依赖须在方案里说明。
- `apps/backend/app/host_platform/`：宿主操作系统的事实（路径写法、大小写、按句柄取路径、目录同步、进程脱离、系统 shell 等），每平台一个单例，经 `HostPlatform.current()` 取；业务规则留在领域模块问它要事实；测试经 `tests/platform_marks.py` 切平台，`only_on` / `skip_on` 自带 `cross_platform` 标记、由它决定 Windows / macOS CI 跑哪些（`tests/test_host_platform_guard.py` 与 `test_cross_platform_coverage_guard.py` 守着）；沙箱能力事实与 Rust 各平台文件的常量由契约测试核对。
- `apps/backend/app/config/`：进程配置；`utils/`：路径等通用工具；`lifespan.py`/`app.py`/`bootstate.py`：应用装配与启动。

## docstring 约定【必须中文】【**主线任务**执行用户指令，**支线任务**发现docString漂移，并向用户说明，不擅自主动改】

注释与 docstring 是本仓的「记忆」：优先记录**不明显**的信息——设计决策（为什么这样写、为什么不能那样写）、上下游链路契约（谁保证什么输入、谁消费什么输出、边界与事实源在哪）、复杂逻辑的取舍，以及非显而易见的约束与副作用。

- **记不明显的，不记明显的。** 简单代码逻辑（一眼看懂的赋值、循环、返回）与函数名已自解释的简单职责，不必为「凑完整」而写；复杂逻辑（为何分这几步、算法或方案取舍）可以且应当说明。
- **决策与链路契约优先于逻辑复述。** 比「做了什么」更重要的是「为什么这么做、与上下游怎么衔接、踩过什么坑」。例如为何必须在某操作前判定集合、某状态事实源在别处、重复发起会造成什么副作用。
- **避免膨胀，保持精炼。** 没有不明显信息时，短句或省略都好过套话；不堆砌字段清单、参数逐一翻译或显而易见的描述。
- 公共模块、类、函数覆盖以下维度中**适用且不显然**的部分：负责什么与不负责什么、输入/输出语义、持久化/进程/线程/网络/全局状态副作用、可能抛出的异常及调用方处理、生命周期的初始化/关闭/取消/重试/恢复、边界转换规则。

如果**注释**或者**docstring**与**代码事实**不一致，则必须修正注释以及docString 与代码事实对齐；若仅复述明显逻辑、无记忆价值，应删减而非保留。

## 待办（TODO）

文件工具状态协调（原 `FileToolStateCoordinator`）已整体删除，以下能力当前缺失，待统一设计后再补；设计时按「工具层是外部工具（类 MCP 服务端）」的边界放在工具一侧，不嵌回通用执行器：

- [ ] **同路径写入排队**：文件工具之间已有写前版本检查与写入占用（`write_policy`），冲突时拒绝、不排队，模型须重读重试；终端、用户编辑器与其他进程的写入不参与占用，只靠写前的版本比较兜住。
- [ ] **重复只读调用拦截**：重复的 `read_file` / `search_content` / `find_files` 会照常执行，不再提前返回或阻断。

撤回：

- [ ] **撤销已执行的副作用**：文件改动、终端命令、浏览器操作、派生的子 Session、已发出的消息都不回滚。

多 Agent：

- [ ] **派生会话的文件隔离**：派生出的会话与发起方共用工作区，只能收窄可写范围；类似 git worktree 的独立副本要随工作区模型一起设计（工作区不一定是 git 仓库）。
- [ ] **汇报节奏**：派生会话每次运行落定都交回完整最终回复，中间结果不开新运行；是否改成摘要、等全部下游安静再续跑，等真实编排场景再定。

安全与权限：功能完善后整体设计，现阶段不做。目标是一套配置化的白名单 + 黑名单 + 越界审批（原调用内等待用户放行，不经 `user_decision`；终端单次批准为首个实现），覆盖下列全部通道；终端部分见 `docs/development/terminal-permissions.md`：

- [x] **Agent 终端权限**：会话的「请求批准 / 完全访问权限」随时可切，批准由原工具调用等待、用户直接决定；单条提权只对这条命令有效（沙箱内一档不能关闭控制目录保护，不进沙箱一档等同完全访问），本机通信目标由用户在系统级配置长期放行。Rust Worker 执行 macOS Seatbelt、Linux bundled bubblewrap + seccomp；能力不足即拒绝限制模式。交互终端仍由用户控制，MCP、浏览器与文件工具各守原边界。Windows 限制模式未实现；Linux 实机验收状态见 `docs/development/terminal-permissions.md`。
- [ ] **受保护路径**：文件工具（含浏览器 `upload`）已按 `core/permission/protected_paths.py`（系统 `.cosir` 禁读写、其 `skills/` 与 `attachments/` 只读、`scratch/` 全部可读且只有本会话的子目录可写，按文件身份判定、大小写与 firmlink 写法绕不过，规则在 `utils/path/file_identity.py`）拦截，硬链接仍挡不住；请求批准模式的终端已在 Rust 隔离与 Python 观察处禁读系统数据、保留同一份读例外；附件库不按会话隔离，任何会话都能读全部附件（与 scratch 一致）；完全访问权限按用户选择开放，浏览器 `file://` 仍待约束；`.agents/skills` 可被文件工具改写，仓库自带的同名 Skill 会覆盖用户的；macOS 沙箱默认可写系统分给本用户的临时目录（`mktemp` 不认 `TMPDIR`），其中别的 App 的临时文件也能被改。
- [x] **文件出口**：`files.openExternally` 遇到可运行的文件（程序、脚本、快捷方式、无后缀的可执行文件，看穿符号链接）先由宿主原生确认，默认在文件夹中显示；宿主有意不核对路径来源：渲染进程持有后端身份，能让后端写出文件再交付，核对挡不住。
- [ ] **浏览器**：现有防线只有快照边界标签、工具描述提醒与提示词里「需要用户亲自操作的页面交给用户」的规则；`browser_evaluate` 可在页面执行任意脚本，`upload` 可把工作区外的本机文件交给网页，打开任意网址即可外传数据；可打开任意本机文件，站点权限（含摄像头、麦克风、录屏）默认授权。用户新开标签时下载目录经渲染进程转交，宿主只校验是绝对路径。所有页面的 Fetch / XHR 响应体都被采进标签日志，用户自己登录时的接口响应也在其中，Agent 事后可读。
- [ ] **网页抓取**：`web_fetch` 交给 Firecrawl 前只做不联网的静态检查（`core/tool/handler/web/url_safety.py`：协议、凭据、localhost 与内网 IP 字面量），不解析域名、不跟重定向；Firecrawl 自建在本机或局域网时，域名或重定向仍可把它引向内网。
- [ ] **MCP 工具调用**：服务一旦启用，全部工具直接可调，没有按工具的管控。方向：每个工具「允许 / 询问 / 禁止」，缺省询问；信任事实只存系统级 `mcp_machine_state.json`（按定义作用域 + 服务 + 原工具名，workspace 配置随仓库共享、不能预写允许）；禁止的工具从目录剔除、执行时再判一次（已加载的定义快照不随服务变化）；询问在 MCP 端口执行前于原调用内等待，先把终端单次批准改造成通用审批（按通道区分载荷）。服务自报的 annotations（只读、破坏性）不定缺省；服务进程不进沙箱。待定：会话「完全访问权限」是否也让 MCP 的询问直接放行。
- [ ] **本机文件阅读**：右侧面板可读任意本机文件、逐层浏览任意本机文件夹（`/local-files/*`），工作区里的链接指向哪里读哪里，系统 `.cosir` 用户也能看；界面读取只拒设备与伪文件（`core/permission/device_files.py`：POSIX 按文件类型与 /proc、/sys、/dev，Windows 按写法），受保护路径只挡 Agent（`PathResolver`）。宿主的系统缩略图、快速查看与内置浏览器 `file://` 同样不经受保护规则。
- [x] **界面出站**：渲染模型内容不再联网（不取 favicon，网站图片换成链接）；宿主只放界面会话访问本机回环（`electron/main/renderer-request-policy.ts`，与后端身份同一个钩子），其余拦下记日志。
- [x] **本机 API 身份**：Electron 每代后端生成只在 main 与后端间持有的 capability，网络钩子仅给可信主窗口顶层 frame 的直连请求注入；重定向不能取得或带走身份。后端 HTTP / WebSocket 统一验证；健康检查无身份可读，宿主工具链路继续使用自己的首帧 token。用户命令环境剥离应用身份与应用注入配置。

桌面宿主的进程、Worker、临时目录、窗口外框与启动入口由 CI（`.github/workflows/desktop-host.yml`，Windows Server / macOS / Linux 跑机）守着；以下 Windows 行为 CI 覆盖不到或尚未通过：

- [ ] **终端交互**：用户多行粘贴的确认（前端 xterm）、ConPTY 下的重排（Windows 10 需宿主上报构建号，尚未做，跑机不是 Win10）、`C:\` 路径链接、复制输出的换行。Agent 填入（括号粘贴）与 Ctrl+方向键按词移动已由 CI 验证。
- [ ] **内置浏览器引擎**：未摆上面板的标签截图无响应、跨站 iframe 里的点击与输入不送达，根因是视图脱离窗口后没有合成器，已改为常驻停靠窗口（Linux 实测通过）；body 滚动结果与 macOS 不同尚未查清，Windows CI 确认前 `browser-engine.spec.ts` 这一步仍 `continue-on-error`。

内置浏览器工具（`app/tools/tool_handler/browser/`）以下行为暂不处理，待真实任务出现需求或失败案例后再定：

- [ ] **标签上限写进工具描述**：上限每次调用现读配置，描述随 Session 固化，写死会漂移；目前靠 `TAB_LIMIT` 错误告知实际上限。
- [ ] **标注截图**（Set-of-Mark，与其他视觉能力统一做）：宿主按快照大纲的视口几何给出可操作元素的框，后端用 Pillow 画编号，不往页面注入；被遮挡元素要做命中检测。
- [ ] **工具备注统一呈现**：浏览器页面事件（拦下的跳转、弹窗、下载等）目前只作为备注随下一次页面结果交给 Agent（`TabLog`），用户看不到；文件等其他工具也有同类「旁路发生的事」。待统一设计：在对应界面标注，不按工具各做一套。
