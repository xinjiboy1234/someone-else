# someone-else（另有其人）

以本人口吻接待同事的需求，完成澄清、计划、开发、测试环境部署，交付一个待合并分支和一份可以逐项审阅的修改项报告。合并不做，永远由本人完成。

这是按 `docs/design.md` 落地的第一版实现：M0～M7 的确定性部分、M8 的 runner/工具沙箱、M9 的报告、M10 的 Console 操作都已连通；模型 provider 默认是确定性的 `faux`（用于开发和演示），也可以换成外部 agent 命令。逐项状态和已知差异见 `docs/implementation.md`。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/background.md](docs/background.md) | 背景与来历 |
| [docs/usage.md](docs/usage.md) | 使用方法 |
| [docs/conventions.md](docs/conventions.md) | 定义项目的方法与规范 |
| [docs/design.md](docs/design.md) | 落地方案与细节设计 |
| [docs/implementation.md](docs/implementation.md) | 实现状态与已知差异 |

## 快速开始

需要 Node.js 24+（使用内置 `node:sqlite` 与 TypeScript type stripping，无运行时依赖）。

```bash
npm install
npm run check        # tsc --noEmit + node --test
npm run demo         # 在临时 git 仓库跑一遍完整流程
npm start            # 启动 Console：http://127.0.0.1:55660
```

`npm start` 会打印登录口令；口令也保存在 `data/console.token`。Console 只监听 `127.0.0.1`，没有公网暴露设计。

初始化本仓库：

```bash
npm run init
```

## 它现在能做什么

- 收到需求（Console「模拟同事」或 `Twin.submitRequirement`）→ 澄清 → 计划 → 开发 → 检查 → 部署 → 报告 → 通知。
- 问题按 5.3 过滤：有出处、实现细节、对方看不出区别、低代价的候选问题不会发出去；低代价问题变成报告里的 L1 假设。
- 问题预算：每轮最多 3 个、每任务最多 5 个；超出时停止并通知本人。
- 解析「AA」「1A 2B」「都行」这类简写。
- 执行日志独立于模型上下文：JSONL、哈希链、脱敏、blob、断链检测、保留期清理。
- sender 出站：披露检查、口吻改写、事实字段校验、禁用词、身份询问固定模板。
- 修改项报告：代码生成 + 模型两段说明（校验不过就删掉），写进 `logs/<task>/report-vN.md` 和草稿 PR 描述（有平台时）。
- 合并权限三层隔离：gitops 没有合并函数/baseline 校验/自检失败只交付本地分支，平台回调必须验签。
- Console：总览、任务详情、对话（原文/改写对照）、被过滤问题、执行日志（过滤 + SSE）、报告版本对照、规则命中、自检、模拟同事、叫停/接手/批准计划/逐项确认。

## 目录

```text
rules/          规则（CH / PER / CLR / DEV / RISK / RT）+ 模板 + authority.paths
owner.md        本人立场记录（分身只读）
persona/        口吻资料与渠道披露登记（分身只读）
config/         twin.yaml：仓库、Console、runner、日志保留
src/
  core/         状态机、事件、存储、调度器（Twin）
  rules/        规则加载、校验、模板渲染
  questions/    问题过滤、预算、格式化、简写解析
  journal/      只追加执行日志（哈希链、脱敏、blob）
  notify/       outbox、sender、口吻、身份识别、Notifier
  report/       修改项报告生成、校验、PR 描述同步
  gitops/       分支/worktree/提交/推送/草稿 PR/权限自检
  deploy/       测试环境部署（只拿测试环境 env）
  runner/       阶段提示词、工具沙箱、faux/command provider、子进程入口
  console/      Node http Console（SSR、CSRF、SSE）
test/           每个模块一个测试文件
data/           twin.db（gitignore）
logs/           执行日志（gitignore）
worktrees/      任务 worktree（gitignore）
```

## 配置

主配置在 `config/twin.yaml`，凭据只从环境变量读取：

| 变量 | 用途 |
|---|---|
| `TWIN_CONSOLE_PASSWORD` | Console 口令；不设置时用 `data/console.token` |
| `TWIN_GITOPS_TOKEN` | 分身账号的代码托管令牌；只给 gitops |
| `TWIN_AGENT_ACCOUNT` | 分身平台账号，用于权限自检和 mergedBy 检查 |
| `TWIN_REPO_PATH` | 被接管的仓库路径 |
| `TWIN_MAIN_BRANCH` | 主分支，默认 `main` |
| `TWIN_PUSH_REMOTE_BRANCH` | 是否允许推送 `twin/*`，默认 true；自检失败会强制 false |
| `TWIN_DEPLOY_COMMAND` | 测试环境部署命令 |
| `TWIN_AGENT_PROVIDER` | `faux` 或 `command` |
| `TWIN_AGENT_COMMAND` | `command` provider 的可执行命令 |
| `TWIN_WEBHOOK_SECRET` | GitHub webhook 验签 secret；不配置则拒绝 merged 回调 |
| `GITHUB_REPOSITORY` | `owner/repo`，默认从 origin 解析 |

规则文件修改后重启生效；加载器对 id、version、status、check 做校验，缺必需规则会拒绝启动。

## 接入真实模型 / agent

默认 `runner.provider=faux` 只用于开发和演示。接真实 agent 时设 `runner.provider=command`，命令从 stdin 收到一条 JSON：

```json
{ "type": "stage", "taskId": "T-0001", "phase": "clarify", "prompt": "...", "worktree": "...", "round": 1 }
```

在 stdout 最后一行返回：

```json
{ "model": "example-agent", "stopReason": "end_turn", "submission": { "kind": "clarification_complete" } }
```

`submission` 的 kind 必须与阶段匹配（`clarification_needed` / `clarification_complete` / `plan_ready` / `development_finished` / `explain`）。工具调用由本进程的 `ToolHost` 执行，外部 agent 拿不到读 `logs/`、`data/` 的能力。

`src/runner/child.ts` 是子进程入口（stdin/stdout 一次交换），可用于把 runner 放进只挂载 worktree 的容器；当前 `Twin` 默认进程内调用，方便第一版调试。

## 安全边界

- gitops 公开接口只有：`createBranch`、`ensureWorktree`、`commitStep`、`revertCommit`、`mergeBaseIntoTask`（方向固定 主→任务）、`pushTaskBranch`、`openDraftPr`、`updateTaskPrBody`。没有合并到主分支的函数，也没有通用 `git(args)` 入口。
- push 的 refspec 由代码拼出，固定 `refs/heads/twin/<taskId>:refs/heads/twin/<taskId>`，禁止 force；自检未通过时 `pushAllowed=false`。
- runner 工具拒绝 `logs/`、`data/`、`persona/`、`rules/`、`owner.md`、`.env`、`.git`；bash 只放行测试/类型检查/只读 git，出现 `merge` / `push` / shell 元字符直接拦截。
- Console 写操作走 Owner 事件 + CSRF；所有外部文本 HTML 转义；平台 merged 回调必须 HMAC 验签；`mergedBy` 是分身账号时按安全事件停止任务。
- 报告不提交到任务分支，只写 `logs/` 和 PR 描述，避免随合并进入生产代码。

## 与设计的差异 / 尚未完成

- 真实聊天渠道未接：入站只有 Console 模拟页和 API，出站默认写系统日志；`WebhookNotifier` 已留好接口。
- 口吻改写默认是 `NoopVoiceRewriter`（原文照发），事实校验、禁用词、回退逻辑都在 sender 中就绪；接模型后替换 `voice` 即可。
- 执行日志的 system 部分使用单个 `logs/system/journal.jsonl`，没有按天分文件。
- Console 的「报告版本差异」是并排显示两版，不是逐行 diff。
- `runner` 目前进程内执行；子进程入口已实现但没有在 `Twin` 中强制启用。
- GitHub 之外只有 `platform: none`；GitLab 客户端未实现。
- 真实运行前仍需本人提供 `persona/` 内容、渠道披露登记、分身平台账号和主分支保护设置（见设计 12.1）。

## 测试

```bash
npm test
```

覆盖：YAML 子集、规则校验、状态机表、日志哈希链/断链/脱敏、问题过滤/预算/格式/解析、sender 披露/事实校验/禁用词/身份模板、报告生成与段落校验、gitops 主分支不变与越界参数拒绝、runner 工具沙箱、Console 鉴权/CSRF/转义、完整 faux 流程。
