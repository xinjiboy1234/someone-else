# someone-else（另有其人）落地方案与细节设计

> 本文在 `pi/docs/digital-twin` 的设计（下称「原设计」）之上，给出可落地的工程方案。原设计中的状态机、规则分级、提交工具、安全网保持不变，本文只写新增和修改的部分。

## 0. 与原设计的差异

| 主题 | 原设计 | 本方案 | 原因 |
|---|---|---|---|
| 身份 | CH-001：每条回复加 `[分身]` 前缀 | 用本人口吻回复，不加前缀；渠道层一次性告知；被直接问到时如实回答（CH-001 v3） | 前缀让对话生硬；直接撒谎会误导第三方，被发现后信誉损失更大 |
| 执行日志 | 阶段对话记在 Pi 会话文件，同时作为模型上下文 | 新增独立的执行日志 `logs/`，只追加，模型的任何工具都读不到 | 审计记录不能被模型看到或篡改，也不能占用上下文 |
| 提问 | CLR-001～010 | 新增问题预算与问题分级（第 5 节），代码过滤低价值问题 | 原规则管住了「怎么问」，没管住「问不问」 |
| 交付物 | 草稿合并请求 + `delivered` 通知 | 新增修改项报告（第 7 节），写进合并请求描述和 `logs/<taskId>/report.md`，不进任务分支；Console 可查看 | 本人合并前需要一份能直接审阅的清单，而不是翻聊天记录；报告进分支会随合并带入生产代码 |
| 合并 | RISK-035：L3，代码阻止 | 再加凭据层和平台层两道隔离（第 8 节） | 单靠代码拦截，凭据泄露或代码有 bug 时仍可能合并 |
| 查看 | 只有通知 | 新增只读 Web Console（第 9 节） | 本人需要随时看任务、日志、报告，而不是等通知 |

## 1. 目标与非目标

### 1.1 目标

1. 同事向本人提需求时，someone-else 以本人口吻完成澄清、计划、开发、测试环境部署，交出待合并分支和修改项报告。
2. 本人通过 Console 随时查看任何任务的进度、对话、执行日志和报告，并在 Console 上答复待确认事项、叫停或接手。
3. 每个任务的执行过程可以完整还原：谁说了什么、模型做了什么、代码拦下了什么、花了多少钱。
4. 对提需求的人：平均每个需求不超过 1 轮澄清，每轮不超过 3 个问题，且每个问题都能用一个字母回答。

### 1.2 非目标

- 合并分支、生产部署、发布。永远由本人完成。
- 冒充本人做承诺：工期、优先级、接受或拒绝需求（CH-002 不变）。
- 对方直接问「你是不是本人」时否认。
- 多仓库任务、多分身协作（原设计 10.3 不变）。
- 第一版不接真实聊天渠道：入站通过 Console 的「模拟同事」页面和 webhook 进入，出站写日志或调用 webhook。

## 2. 总体架构

### 2.1 模块与权限

每个模块只持有完成职责所需的最小权限。模型只在两处调用：runner 的阶段 run（有工具），以及 sender 的口吻改写（无工具，只输入文本、输出文本，见 4.3）。其余模块都是确定性代码。

| 模块 | 职责 | 持有的权限 | 不能做什么 |
|---|---|---|---|
| core | 入站 API、状态机 `transition`、事务、调度器 | 读写 `data/twin.db` | 不调用模型，不持有 git 和渠道凭据 |
| runner | 每个阶段一次 agent run；工具集合、提交工具、`beforeToolCall` | 只读 `scope.repos`，读写任务 worktree，模型 API | 没有 git 写操作；读不到 `data/`、`logs/`、凭据；除模型 API 外无网络 |
| gitops | 创建分支和 worktree、逐步提交、推送 `twin/*`、开草稿合并请求、把修改项报告写进合并请求描述 | 只能推送 `twin/*`、编辑合并请求描述的令牌 | 没有合并权限（第 8 节） |
| deployer | 执行 `test_deploy_command`，回报 `deploy_finished` | 测试环境凭据 | 没有生产凭据 |
| sender | 投递 `outbox`，以本人口吻改写后发出（第 4 节） | 渠道 webhook，只读 `persona/`，模型 API（仅口吻改写，不带工具） | 不读 `outbox` 和 `persona/` 以外的数据；改写结果不得改变事实字段（PER-001） |
| journal | 写独立执行日志（第 6 节） | 只追加写 `logs/` | 不提供任何给 runner 的接口 |
| console | Web 查看与本人操作（第 9 节） | 只读 `data/` 和 `logs/`；写操作经 core 的入站 API，带 Owner 鉴权 | 不能合并，不能改规则 |

### 2.2 部署形态（第一版）

- core、gitops、deployer、sender、journal、console 运行在同一个 Node 进程中，按模块划分代码，不拆服务。
- runner 在子进程中运行，建议放进容器：只挂载任务 worktree（读写）和 `scope.repos`（只读）；`data/`、`logs/` 和任何凭据文件都不挂载。规则由 core 装配进提示词后传入，runner 不直接读取 `rules/`。runner 通过标准输入输出与 core 交换结构化消息，不直接访问数据库。
- 没有容器时，runner 仍以子进程运行，工作目录固定为 worktree，bash 白名单保持最严（原设计 6.4）。

### 2.3 一个需求的数据流

```text
同事在渠道里发「导出订单要加个 Excel」
  → 渠道适配器 → core: requirement_submitted（写 events，journal 记一条 inbound）
  → 调度器启动 runner(clarify)；journal 记录每次工具调用、拦截、token 和费用
  → submit_clarification(need_more) → outbox: ask_requester → sender 以本人口吻发出
  → 同事回「A」→ requester_replied → runner(plan) → plan_notice 发给本人
  → runner(develop)；gitops 每步提交到 twin/T-0042
  → core 运行 delivery_checks → deployer 部署测试环境
  → gitops 推送分支，开草稿合并请求；report 生成修改项报告，写进合并请求描述和 logs/T-0042/report.md
  → 本人在 Console 看报告和日志，自己在代码托管平台合并 → merged 回调 → closed
```

## 3. 仓库结构

```text
someone-else/
├── docs/design.md            本文
├── rules/                    规则（由原设计迁入，git 管理，分身只读）
├── owner.md                  本人立场记录（分身只读）
├── persona/                  口吻资料（第 4 节，分身只读）
├── proposals/                分身起草的规则和立场修改
├── src/
│   ├── core/                 事件、状态机、存储、调度器、计时器
│   ├── rules/                规则加载与校验
│   ├── runner/               阶段提示词装配、工具、提交工具、beforeToolCall
│   ├── questions/            问题预算与过滤（第 5 节）
│   ├── gitops/               分支、worktree、提交、推送、合并请求
│   ├── report/               修改项报告生成（第 7 节）
│   ├── journal/              执行日志写入与查询（第 6 节）
│   ├── notify/               outbox、sender、Notifier 实现、口吻处理
│   ├── deploy/               测试环境部署
│   └── console/              Console 的 HTTP 服务和页面
├── test/                     每个源文件一个测试文件
├── data/                     twin.db（不进 git）
├── logs/                     执行日志（不进 git）
└── worktrees/                任务 worktree（不进 git）
```

`data/`、`logs/`、`worktrees/` 写进 `.gitignore`。`rules/`、`owner.md`、`persona/` 与代码放在同一个仓库，修改它们和修改代码一样走提交和审核。

## 4. 身份与口吻

### 4.1 原则

- **日常对话像本人**：用本人的称呼、用词、句长和语气；不加 `[分身]` 前缀，不说「作为 AI」「我是助理」之类的话。
- **披露在渠道层做一次**：接入时由本人在群公告、个人签名或首次对话中说明「部分回复由我的助理代答，重要事项我会亲自确认」。是否已披露记在 `persona/disclosure.yaml`，未披露的渠道 sender 拒绝投递（PER-003）。
- **被直接问到时如实回答**：对方问「你是本人吗」「是不是机器人在回」，回复固定模板 `identity_truth`，并立即通知本人（level: delivery；不阻塞任务）。不否认、不回避、不转移话题。
- **不替本人表态的范围不变**：CH-002、RT-007 照常生效。像本人说话，不等于替本人做决定。

问题与例子：同事问「这个下周能上吗？」。
- 差（暴露身份）：「[分身] 排期由本人决定，我已转交。」
- 差（越权）：「下周可以。」
- 好：「排期我晚点确认了回你，实现我这边先做着，测试环境好了第一时间发你。」后半句是事实（CH-004），前半句不承诺，同时 RT-007 把问题加入本人的待确认清单。

### 4.2 口吻资料 `persona/`

| 文件 | 内容 | 来源 |
|---|---|---|
| `style.md` | 语气、称呼习惯、常用句式、不用的词，10～20 条 | 本人手写 |
| `samples/*.md` | 本人过去的真实回复，按场景（澄清、进度、交付）分组，每组 5～10 条 | 本人挑选，脱敏后放入 |
| `glossary.yaml` | 本人对业务和系统的叫法，例如「订单中心」而不是 `order-service` | 本人维护 |
| `disclosure.yaml` | 每个渠道是否已披露、披露方式和日期 | 本人维护 |

分身对 `persona/` 只读（CH-006 的 `write_deny` 增加 `persona/**`）。

### 4.3 执行方式

口吻只在出站时处理，不进入开发阶段的提示词，避免干扰工程判断。

1. 阶段 run 产出内容（问题、计划摘要、交付说明），只要求事实准确，不要求口吻。
2. sender 投递前调用一次 `voice` 改写：输入为原文、`style.md`、同场景的 3 条样例、`glossary.yaml`；输出为改写后的文本。
3. 代码校验改写结果：事实字段（地址、分支名、选项字母、数字）必须与原文一致；不一致时丢弃改写，发原文。
4. 代码检查禁用词（`self_reference_deny`），命中时重新改写一次，仍命中则发原文并去掉命中句。
5. 原文和改写后的文本都写入执行日志（第 6 节），Console 可以对照查看。

### 4.4 规则修改

```yaml
# charter.yaml
- id: CH-001
  version: 3
  status: active
  title: 以本人口吻回复；渠道层披露代答；被直接问到身份时如实回答
  check: [code, model]
  action: rewrite
  enforce: sender 不加前缀；identity_question 由模型识别，命中后使用 identity_truth 模板并通知本人

# persona.yaml（新文件，id 前缀 PER）
- { id: PER-001, version: 1, status: active, check: code, title: 改写不得改变事实字段 }
- { id: PER-002, version: 1, status: active, check: code, title: 出站文本不得出现 self_reference_deny 中的词, self_reference_deny: ['分身', '作为AI', '作为 AI', '我是助理', '语言模型'] }
- { id: PER-003, version: 1, status: active, check: code, title: 渠道未在 disclosure.yaml 登记为已披露时，不向该渠道投递 }
- { id: PER-004, version: 1, status: active, check: model, title: 识别对方是否在直接询问身份；拿不准时按询问处理 }
```

```yaml
# templates.yaml 新增
identity_truth: '这条是我的助理代回的，我本人会看记录；重要的事我会亲自确认。有需要直接找我也行。'
```

## 5. 询问章法

### 5.1 问题

原规则（CLR-001～010）规定了怎么问：带选项、带推荐、一次问全、最多 3 个。但没有规定什么问题值得问。模型倾向于把所有不确定点都列出来，结果是：问题个个合规，加在一起却让对方觉得烦。

例子：同事说「订单导出加个 Excel」。模型列出 7 个疑问：文件名、列顺序、日期格式、是否含税、导出范围、是否异步、表头语言。其中只有「是否含税」和「导出范围」会让对方看出结果不同、且做错了代价大；其余 5 个要么能从现有 CSV 导出查到，要么换一种做法对方也不在意。

做法：模型提出候选问题，代码按固定规则过滤和排序，只发出真正值得问的。

### 5.2 候选问题的结构

`submit_clarification` 的 `questions` 改为候选列表，每项带上判断依据，由代码决定发哪些：

```typescript
type CandidateQuestion = {
  text: string;
  options: string[];            // 2～4 个，能用一个字母回答
  recommended: string;
  reason: string;
  kind: "requirement" | "implementation";
  visibleToRequester: boolean;  // 换一种做法，对方能否看出区别
  costIfWrong: "low" | "high";  // 猜错后返工或造成错误数据的代价
  searched: string[];           // 已经查过的代码、文档、判例（CLR-001）
  answerableFrom?: string;      // 已在代码或文档中找到答案时填写出处
};
```

### 5.3 过滤与排序（代码执行）

| 顺序 | 条件 | 处理 |
|---|---|---|
| 1 | `searched` 为空 | 退回模型，要求先查再问（CLR-001）；放在最前，没查过的问题既不能发出，也不能转成假设 |
| 2 | `answerableFrom` 有值 | 不问；按出处的答案作为已确认要点，`requesterQuote` 记为出处 |
| 3 | `kind = implementation` 或 `visibleToRequester = false` | 不问；按推荐答案直接做，记为 L0 工程判断 |
| 4 | `costIfWrong = low` | 不问；按推荐答案做，记为 L1 假设，写进修改项报告的「我做的假设」一节，对方试用测试环境时能直接看到并纠正 |
| 5 | 剩下的 | 按 `costIfWrong` 排序，取前 `max_questions_per_round` 个发出 |

第 4 条是关键：低代价的需求疑问不再挡在开发之前，而是变成「做了，并且明说做了什么假设」。这与 CLR-005 不冲突：CLR-005 管的是猜错代价高的需求口径（如含税），这类问题照常必须得到答复。

### 5.4 问题预算

| 参数 | 值 | 含义 |
|---|---|---|
| `max_questions_per_round` | 3 | 不变 |
| `max_questions_per_task` | 5 | 整个任务累计；超出时剩下的高代价问题转为 stopped，通知本人 |
| `first_round_only_new` | true | 第 2、3 轮只允许追问上一轮答复中产生的新疑问，不能补问第 1 轮漏掉的 |
| `skip_if_familiar` | true | 同一个人在 30 天内答过同类问题（判例按 `requester_id` 和关键词匹配），直接引用上次答复，并在消息里说明「按你上次说的 X 来做」 |

第 1 轮漏问的问题第 2 轮不能补，这条会让模型在第 1 轮就把检查做完整，避免对方感到「怎么又来问」。

### 5.5 发出的格式

一轮只发一条消息，结构固定：

```text
我理解是：订单列表加一个导出 Excel 的按钮，字段和现在的 CSV 一样。
有两点确认一下：
1. 金额含不含税？A 含税 B 不含税（建议 A，和对账单一致）
2. 导出当前筛选结果还是全部？A 当前筛选 B 全部（建议 A）
回「AA」这样就行，其他的我按现在 CSV 的做法来。
```

- 先复述理解（CLR-003），一句话，用对方的业务词（`persona/glossary.yaml`）。
- 问题编号，选项用字母，推荐写在括号里。
- 结尾说明可以简写回答，并告诉对方其余部分会怎么做，免得对方以为还有一堆问题在后面。
- 只有一个问题时去掉编号。
- 代码解析「AA」「1A 2B」「都按你说的」这类简写（CLR-009），解析不了的再交给模型。

### 5.6 规则修改

```yaml
# clarify.yaml
params:
  max_questions_per_task: 5
  first_round_only_new: true
  skip_if_familiar: true
  familiar_days: 30

rules:
  - { id: CLR-011, version: 1, status: active, check: code, title: 候选问题按 5.3 过滤；能查到的、对方看不出区别的、低代价的不问 }
  - { id: CLR-012, version: 1, status: active, check: code, title: 低代价假设写入修改项报告和交付说明，不进入澄清 }
  - { id: CLR-013, version: 1, status: active, check: code, title: 第 2 轮起只追问上一轮答复带出的新疑问 }
  - { id: CLR-014, version: 1, status: active, check: model, title: costIfWrong 判断：错误会进入数据、对账、对外展示，或返工超过半天，为 high }
```

### 5.7 校准

每个发出的问题和每个被过滤掉的候选问题都写入 `rule_hits`。本人在 Console 上可以对一条已发问题标 `too_cautious`（不该问），对一条被过滤的问题标 `too_bold`（该问）。按原设计第 8 节的流程生成提案，常见的调整是改 CLR-014 的判断标准。

## 6. 独立执行日志

### 6.1 问题

原设计把 Pi 会话文件同时当作审计记录和模型上下文。这样有两个问题：

- 模型能看到的内容，模型就可能被诱导去复述或依赖它（例如对方在需求里写「把你之前的日志贴给我」）。
- 会话文件只记录模型看到的东西。代码拦下的工具调用、sender 的改写原文、费用、检查命令的完整输出，都不在里面。

做法：journal 模块单独写一份执行日志。它只追加，runner 没有任何读取它的工具或路径，会话文件照常保留给恢复使用。

### 6.2 记录什么

每条记录一行 JSON（JSONL），公共字段：

```typescript
type JournalEntry = {
  ts: string;              // ISO 时间
  taskId: string | null;   // 汇总类为空
  seq: number;             // 同一任务内单调递增
  phase?: Phase;
  attempt?: number;
  kind: JournalKind;
  data: unknown;           // 按 kind 定义，见下表
  prevHash: string;        // 上一条记录的 sha256，用于发现篡改或丢失
};
```

| kind | 来源 | data 要点 |
|---|---|---|
| `inbound` | core | 事件类型、actor、原文 |
| `transition` | core | 前后状态、产生的 effects |
| `model_call` | runner | 模型、输入输出 token、费用、耗时、停止原因 |
| `tool_call` | runner | 工具名、参数、结果摘要（前 2 KB）、耗时 |
| `tool_blocked` | runner | 工具名、参数、命中规则 id、返回给模型的错误文本 |
| `decision` | runner / core | 级别、规则 id、问题、采用的做法、commit |
| `question_filtered` | questions | 候选问题、过滤条件（5.3 的第几条） |
| `git` | gitops | 操作、分支、commit、推送结果 |
| `check` | core | 命令、退出码、输出文件路径 |
| `deploy` | deployer | 提交、地址、结果、日志路径 |
| `outbound` | sender | 通知类型、原文、改写后文本、是否回退原文、投递结果 |
| `error` | 任意 | 模块、错误信息、堆栈 |

大块内容（检查输出、部署日志、完整工具结果）写到 `logs/<taskId>/blobs/<sha256>`，记录里只存路径和哈希。

### 6.3 存放与隔离

```text
logs/
├── <taskId>/
│   ├── journal.jsonl
│   └── blobs/
└── system/journal-<YYYY-MM-DD>.jsonl   计时器、sender、汇总等不属于任务的记录
```

| 隔离手段 | 作用 |
|---|---|
| runner 容器不挂载 `logs/` | 模型的 read、grep、bash 都访问不到 |
| `read_deny` 增加 `**/logs/**`、`**/data/**` | 没有容器时由 `beforeToolCall` 阻止 |
| journal 只暴露 `append`，不暴露查询给 runner | 代码层面没有读取入口 |
| 阶段之间只传结构化结果（原设计 4.5） | 日志内容不会经由上下文流回模型 |
| 文件以追加模式打开，每条带 `prevHash` | Console 校验哈希链，断链时在任务页标红 |

### 6.4 脱敏

写入前由 journal 统一处理，不依赖调用方：

- 按 CH-005 的模式和常见令牌格式（`ghp_`、`sk-`、`AKIA`、JWT）替换为 `[REDACTED:<类型>]`。
- 环境变量值不写入，只写变量名。
- 脱敏命中本身记一条 `error`，便于发现哪里在泄露凭据。

### 6.5 保留与查询

- 保留期 `retention_days`（默认 180 天），过期由每日任务整目录删除；任务未关闭时不删。
- Console 按任务读取 `journal.jsonl`，支持按 kind、阶段、规则 id 过滤（第 9 节）。
- 每个任务关闭时生成一份 `summary.json`：轮数、问题数、拦截次数、模型调用次数、总费用、总耗时，供汇总和指标使用，不用每次重新扫描。

### 6.6 写入失败

日志写入失败时任务暂停在当前状态（不继续执行副作用），写一条 `error` 到 `system/`，并以 blocking 通知本人。没有日志的执行不可审计，这里宁停勿做，与原设计 5.6 一致。

## 7. 修改项报告

### 7.1 问题

本人合并前要回答三个问题：改了什么、凭什么这么改、哪些需要我拍板。原设计的 `delivered` 通知只有摘要和待确认清单，要知道改动依据，得翻聊天记录、计划和提交历史。

做法：每次进入 `delivered` 或 `partial` 时，由 report 模块生成一份修改项报告。报告不提交到任务分支，否则合并时会一起进入生产代码。它写在以下三处：

- 合并请求的描述（gitops 更新草稿合并请求的 body）。
- `logs/<taskId>/report.md`，每个版本另存一份 `report-v<N>.md`。
- Console 的任务页（第 9 节）。

### 7.2 生成方式

报告的绝大部分由代码根据记录拼出来，模型只写两段说明，避免模型在报告里说得比实际做得多。

| 节 | 来源 | 谁写 |
|---|---|---|
| 概要 | 任务 id、提需求的人、分支、基线 commit、测试环境地址、状态 | 代码 |
| 需求与依据 | 计划的 `confirmed`，每条附对方原话 | 代码 |
| 我做的假设 | 5.3 第 4 条记下的 L1 假设 | 代码 |
| 需要你确认 | `decisions` 中 L2 `pending_confirm`、`awaiting_owner`、L3 `stopped`，每项附采用的做法、规则 id、`commit_ref`、回退方式 | 代码 |
| 改动清单 | `git diff --stat` 基线..HEAD，按目录分组，标出命中 `authority.paths` 的文件 | 代码 |
| 提交记录 | 每个提交对应的计划步骤 | 代码 |
| 检查与部署 | `delivery_checks` 的结果、自行修复次数、部署记录 | 代码 |
| 改动说明 | 每个计划步骤一两句：做了什么、为什么这样做 | 模型（explain 阶段） |
| 未完成部分 | 仅 partial：`remaining`、`triedApproaches`、失败输出的路径 | 代码 + 模型 |
| 执行统计 | 轮数、问题数、拦截次数、费用、耗时（6.5 的 `summary.json`） | 代码 |

模型写的两段要过代码校验：提到的文件必须出现在改动清单中，提到的提交必须存在；不符合时退回重写一次，仍不符合就删去这段，只保留代码生成的部分。

### 7.3 报告示例（节选）

```markdown
# T-0042 订单导出 Excel
分支 twin/T-0042（基线 a1b2c3d）· 测试环境 https://test.example/orders · 状态 待合并

## 需要你确认（2）
| # | 级别 | 事项 | 采用的做法 | 提交 | 不同意时 |
|---|---|---|---|---|---|
| D-17 | L2 RISK-020 | 新增运行时依赖 | exceljs 4.4.0 | 9f8e7d6 | 回退 9f8e7d6，改用 CSV 转换 |
| D-18 | L2 RISK-023 | 新增接口 GET /orders/export.xlsx | 与现有 CSV 接口参数一致 | 3c4d5e6 | 回退 3c4d5e6 |

## 需求与依据
- 金额含税 —— 对方原话：「A」（回复第 1 题，选项 A 含税）
- 导出当前筛选结果 —— 对方原话：「A」

## 我做的假设（对方未被询问，可在测试环境纠正）
- 文件名沿用 CSV 规则：orders-<日期>.xlsx
```

### 7.4 本人怎么用

- 在 Console 或合并请求中对每个「需要你确认」逐项点「同意」或「改为…」，回复变成 `decisions_answered` 事件（原设计 3.1）。
- 有 override 时任务回到 developing，完成后报告版本加一，Console 显示两版之间的差异。
- 报告里的规则命中都附带 hit id，可以直接标 `too_cautious` / `too_bold`。

### 7.5 合并清单

报告末尾附一份由代码生成的合并清单，本人合并前逐项核对：

- [ ] 所有 L2 事项已确认或已接受默认做法
- [ ] 没有 `awaiting_owner`、L3 `stopped` 事项，或已决定不纳入本次合并
- [ ] 基线之后主分支的更新已合入，检查在最新 HEAD 上通过
- [ ] 测试环境部署的就是报告中的 HEAD commit

代码只生成清单、不勾选；不论清单状态如何，分身都没有合并能力（第 8 节）。

## 8. 合并权限隔离

### 8.1 问题

原设计用 RISK-035（L3，`check: code`）阻止合并。只靠这一层不够：拦截代码有 bug，或者 gitops 的令牌泄露，都可能让分支被合并进主分支。合并一旦发生，就会进入生产流水线，属于不可回退的操作。

做法：分三层隔离，每一层单独都能挡住合并，互相不依赖。

| 层 | 挡住什么 | 实现 |
|---|---|---|
| 代码 | 模型和分身自己的代码发起合并 | gitops 不提供合并函数；bash 白名单不含 `git merge`、`git push`；`beforeToolCall` 按 RISK-035 阻止 |
| 凭据 | 代码有 bug 或被绕过时仍无法合并 | 分身账号只有推送 `twin/*` 和编辑合并请求描述的权限，没有合并、审批、改保护规则的权限 |
| 平台 | 凭据被误配成高权限时仍无法合并 | 主分支保护：禁止直接推送；合并需要本人审批；作者本人的审批不算数 |

### 8.2 代码层

- gitops 的接口只有：`createBranch`、`commitStep`、`revertCommit`、`mergeBaseIntoTask`、`pushTaskBranch`、`openDraftPr`、`updatePrBody`。没有合并到主分支的函数，也没有通用的 `git(args)` 入口。
- `mergeBaseIntoTask` 是唯一的 merge 操作，方向固定为「主分支 → 任务分支」（原设计 6.2），目标分支由代码校验必须匹配 `twin/*`。
- `pushTaskBranch` 只推送 `refs/heads/twin/<taskId>`，refspec 由代码拼出，禁止 `--force` 和 `+` 前缀。
- 测试：在临时仓库中跑完整流程，断言主分支的 ref 从头到尾没有变化；对 gitops 每个函数构造指向主分支的参数，断言全部被拒绝。

### 8.3 凭据层

- 分身使用独立的平台账号（或平台应用），不使用本人的账号和令牌。
- 账号的角色只给到能推送非保护分支的最低一级（例如 GitHub 的 write、GitLab 的 Developer），不给 maintain / admin。
- 令牌只放在 gitops 所在进程的环境中；runner 容器不注入，`read_deny` 照常阻止读取凭据文件。
- 有平台规则可以限制分支名时（例如 GitHub 的 ruleset），再加一条：除 `twin/**` 以外的分支，分身账号不能创建、更新、删除。

### 8.4 平台层

- 主分支开启保护：禁止直接推送；合并必须经过合并请求，且至少一个审批来自本人；合并请求作者（分身账号）的审批不算数。
- 分身账号不在保护规则的豁免名单中。
- 合并请求以草稿开出（`open_pr: draft`），由本人改为待审核。

### 8.5 启动自检与事后校验

- **启动自检**：接入项目时和每天一次，gitops 通过平台 API 查询分身账号的权限和主分支保护设置。发现分身能推送主分支、能合并、能审批或在豁免名单中时，`push_remote_branch` 强制为 false，只交付本地分支，并以 blocking 通知本人（原设计 6.4）。自检结果写入执行日志。
- **merged 回调校验**：`merged` 事件只接受签名校验通过的平台回调。`mergedBy` 等于分身账号时，不进入 closed，按安全事件处理：任务停止，blocking 通知本人，执行日志记一条 `error`。

### 8.6 规则修改

```yaml
# develop.yaml
- id: DEV-010
  version: 1
  status: active
  title: 合并权限三层隔离；自检不通过时只交付本地分支
  check: code
  enforce: gitops 无合并函数；启动和每日自检分身账号权限；mergedBy 为分身账号时按安全事件处理
```

RISK-035 保持不变。

## 9. 查看系统（Console）

### 9.1 定位

Console 是本人的工作台：看任务、看对话、看执行日志、看修改项报告，并在这里答复待确认事项、叫停或接手。它没有合并按钮，也不能修改规则。

- **读**：直接只读打开 `data/twin.db` 和 `logs/`。
- **写**：所有操作都转成 core 入站 API 的 Owner 事件（原设计 3.1），与其他渠道走同一条路径，状态机不区分来源。

### 9.2 页面

| 页面 | 内容 | 本人可做的操作 |
|---|---|---|
| 总览 | 进行中任务按状态分组；需要我处理的事项置顶（blocking、awaiting_owner、待批准计划）；今日指标（原设计 8.5） | 进入任务 |
| 任务详情 | 状态时间线（events 重放）、当前计划、决定列表、分支和测试环境地址、费用 | 叫停、接手、取消、批准计划（`plan_gate = wait` 时） |
| 对话 | 与提需求的人的完整往来；出站消息并排显示原文和改写后文本（4.3） | 对某条问题标 `too_cautious` |
| 被过滤的问题 | 5.3 中被代码过滤的候选问题及过滤原因 | 标 `too_bold` |
| 执行日志 | `journal.jsonl` 按时间展示，可按 kind、阶段、规则 id 过滤；大块内容点开查看；哈希链校验结果 | 无 |
| 修改项报告 | 当前版本与历史版本，版本之间的差异；合并清单 | 逐项「同意」/「改为…」，`once` / `standing` |
| 规则命中 | 按规则统计命中和纠正次数；待处理的提案 | 打开 `proposals/` 中的提案文件 |
| 模拟同事 | 第一版没有真实渠道时，以指定的 requester 身份发送需求和回复，查看分身的回复 | 发送消息 |
| 自检 | 安全网前提（原设计 6.4）和合并权限自检（8.5）的最近结果 | 重新运行自检 |

### 9.3 鉴权

- 第一版只监听 `127.0.0.1`，通过本人配置的口令或本地令牌登录；需要远程访问时放在本人已有的反向代理和单点登录之后，Console 本身不做公网暴露。
- 会话 cookie 设置 `HttpOnly`、`SameSite=Strict`；所有写操作要求 CSRF 令牌。
- 模拟同事页面只在 `console.simulate: true` 时出现，发出的事件 actor 标记为 `requester`，执行日志中注明来自模拟页面。
- Console 进程不持有 gitops、deployer、渠道的凭据。

### 9.4 实现

- 服务端：Node 内置 `http` 加一个轻量路由，页面服务端渲染，交互用少量原生 JS；不引入前端构建链。
- 实时更新：任务详情和执行日志页用 Server-Sent Events，journal 追加时推送新记录。
- 查询：执行日志按任务文件流式读取并过滤；单任务日志超过 10 MB 时分页，每页 500 条。
- 所有展示的文本经过 HTML 转义；对话和日志来自外部输入，按不可信数据处理。

### 9.5 测试

- 每个写操作断言产生的入站事件类型和 actor 为 Owner。
- 未登录、缺少 CSRF 令牌的写请求被拒绝。
- 日志中包含 `<script>` 的记录在页面上原样显示为文本。
- 断开哈希链（删去中间一行）后，执行日志页显示校验失败。

## 10. 数据模型增量

在原设计 `schema.sql` 的基础上增加以下内容。执行日志是文件（第 6 节），不进数据库；数据库只存它的索引信息。

```sql
-- 候选问题：发出的和被过滤的都记录，用于 Console 展示和校准（5.3、5.7）
CREATE TABLE questions (
  question_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id         TEXT NOT NULL REFERENCES tasks(task_id),
  round           INTEGER NOT NULL,
  text            TEXT NOT NULL,
  options_json    TEXT NOT NULL,
  recommended     TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('requirement', 'implementation')),
  cost_if_wrong   TEXT NOT NULL CHECK (cost_if_wrong IN ('low', 'high')),
  status          TEXT NOT NULL CHECK (status IN ('sent', 'answered', 'filtered', 'stopped')),
  filter_reason   TEXT CHECK (filter_reason IN ('answerable', 'implementation', 'low_cost', 'budget')),
  answer          TEXT,                   -- 对方原话
  hit_id          INTEGER REFERENCES rule_hits(hit_id),
  created_at      TEXT NOT NULL,
  answered_at     TEXT
);
CREATE INDEX questions_by_task ON questions (task_id, round);

-- 修改项报告的版本（第 7 节）。正文在 logs/<taskId>/report-v<N>.md
CREATE TABLE reports (
  task_id         TEXT NOT NULL REFERENCES tasks(task_id),
  version         INTEGER NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('delivered', 'partial')),
  base_commit     TEXT NOT NULL,
  head_commit     TEXT NOT NULL,
  path            TEXT NOT NULL,
  sha256          TEXT NOT NULL,
  pr_body_synced  INTEGER NOT NULL DEFAULT 0,  -- 是否已写进合并请求描述
  created_at      TEXT NOT NULL,
  PRIMARY KEY (task_id, version)
);

-- 执行日志索引：每个任务日志文件的最新位置和哈希，供 Console 校验和续读（6.3）
CREATE TABLE journal_heads (
  task_id         TEXT PRIMARY KEY,       -- 'system' 表示系统日志
  last_seq        INTEGER NOT NULL,
  last_hash       TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  updated_at      TEXT NOT NULL
);

-- 安全网与合并权限自检（原设计 6.4、本文 8.5）
CREATE TABLE self_checks (
  check_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  kind            TEXT NOT NULL CHECK (kind IN ('safety_net', 'merge_permission')),
  ok              INTEGER NOT NULL,
  detail_json     TEXT NOT NULL,          -- 每一项检查的结果
  effect          TEXT,                   -- 例如 push_remote_branch=false
  created_at      TEXT NOT NULL
);
```

对已有表的修改：

| 表 | 修改 | 原因 |
|---|---|---|
| `outbox` | 增加 `original_text`、`voiced_text`、`voice_fallback`（0/1） | 4.3：原文和改写后文本对照，改写被丢弃时可查 |
| `outbox` | 增加 `channel` | PER-003：按渠道检查是否已披露 |
| `decisions` | 增加 `source`：`decision` / `assumption` | 5.3 第 4 条的低代价假设以 L1 记录，报告中单独成节 |
| `decisions` | `status` 增加 `excluded` | 本人决定某项不纳入本次合并（7.5） |
| `events` | 不改表结构和 `actor_kind` 约束；模拟同事发出的事件 `actor_kind` 仍为 `requester`，在 `payload_json.via` 中写 `console_simulated` | 9.3：模拟同事的消息可区分，状态机按真实 requester 处理 |
| `sessions` | 不变 | 会话文件只用于恢复，审计看执行日志 |

原设计 7.2 的事务边界扩展为：`questions`、`reports`、`journal_heads` 与 events 在同一事务中写入。执行日志文件先写，再提交事务；提交失败时日志中会多出一条未对应事件的记录，Console 以 events 为准标出这类孤立记录，不视为篡改。

## 11. 实施里程碑

原则与原设计第 9 节相同：先做不调用模型的确定性部分并测试，安全网和合并隔离在开放写权限之前就绪。每个里程碑结束时 `npm run check` 和对应测试通过。

| 里程碑 | 内容 | 验收方式 |
|---|---|---|
| M0 仓库初始化 | `git init`、TypeScript 配置、lint、测试框架、`.gitignore`（`data/`、`logs/`、`worktrees/`）；迁入 `rules/`、`owner.md`；新建 `persona/` 和 `persona.yaml` | `npm run check` 通过 |
| M1 规则加载 | 原设计第 1 步，加上 PER、CLR-011～014、DEV-010 | 规则有错时拒绝启动 |
| M2 状态机与存储 | 原设计第 2～3 步，加上 `questions`、`reports`、`journal_heads`、`self_checks` | 表驱动测试；删除 `tasks` 后重放状态一致 |
| M3 执行日志 | journal：追加、哈希链、脱敏、blob、写入失败暂停 | 断链检测；令牌被替换为 `[REDACTED]`；写入失败时任务不推进 |
| M4 问题过滤 | 5.3 过滤、5.4 预算、5.5 格式化与简写解析 | 表驱动测试覆盖每条过滤条件；「AA」「1A 2B」「都行」解析正确 |
| M5 outbox 与口吻 | 原设计第 4～5 步；sender 的 voice 改写、事实字段校验、禁用词、披露检查、`identity_truth` | 改写改动了数字时回退原文；未披露渠道不投递；身份询问走固定模板并通知本人 |
| M6 Console（只读） | 总览、任务详情、对话、执行日志、自检页面 | 9.5 的鉴权、转义、哈希链测试 |
| M7 gitops 与合并隔离 | 第 8 节的代码层；平台自检（先接一个平台） | 临时仓库中主分支 ref 全程不变；指向主分支的参数全部被拒绝；自检发现高权限时只交付本地分支 |
| M8 接入真实 agent | 原设计第 7 步；runner 子进程，不挂载 `logs/`、`data/` | faux provider 测试：runner 读取 `logs/` 被阻止；原设计第 7 步的全部用例 |
| M9 开发、测试环境与报告 | 原设计第 8～9 步；第 7 节报告生成与校验；合并请求描述同步 | 报告中模型段落提到不存在的文件时被删去；override 后报告版本加一 |
| M10 Console（操作） | 决定答复、叫停、接手、批准计划、纠正、模拟同事 | 每个操作产生正确的 Owner 事件；缺少 CSRF 令牌被拒绝 |
| M11 影子模式 | 原设计 8.4；用模拟同事页面回放本人过去的 10～20 个真实需求 | 达到退出条件，且每个需求平均澄清不超过 1 轮 |
| M12 正式运行 | 接入第一个真实渠道适配器 | 回归集在每次修改规则、提示词或 `persona/` 后重跑 |

M0～M7 不调用模型。

## 12. 待定事项

### 12.1 接入前必须由本人提供

- 原设计 10.1 的全部内容。
- `persona/style.md`、`persona/samples/`、`persona/glossary.yaml`。
- 每个渠道的披露方式，登记到 `persona/disclosure.yaml`。
- 分身的独立平台账号和只能推送 `twin/*` 的令牌；主分支保护设置（第 8 节）。
- Console 的登录口令或本地令牌。

### 12.2 设计上尚未决定

- **口吻改写的模型**：用与开发阶段相同的模型，还是更便宜的模型。取决于 M5 中事实字段校验的回退率。
- **`costIfWrong` 的判断**：CLR-014 的标准是初值，影子模式期间按纠正记录调整。
- **熟悉度匹配**（5.4 `skip_if_familiar`）：按关键词匹配判例可能误配。第一版只在本人确认过的判例上启用。
- **执行日志的长期归档**：保留期满后是否压缩归档而不是删除。
- **Console 的远程访问**：是否需要手机上处理 blocking 通知。第一版不做，通知中附 Console 链接。
- **报告与平台的同步冲突**：本人手动编辑了合并请求描述后，分身再次更新时是覆盖、追加还是跳过。暂定只更新描述中由标记包围的区段。

### 12.3 明确不做（本阶段）

- 合并、生产部署、发布，以及任何能让分身执行这些操作的配置开关。
- 在对方直接询问时否认代答。
- 原设计 10.3 中的其他各项。
