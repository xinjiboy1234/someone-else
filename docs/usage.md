# 使用方法

## 1. 环境

- Node.js 24 或更高版本（依赖内置的 `node:sqlite` 和 TypeScript type stripping）。
- git。
- 没有运行时依赖。`npm install` 只安装 TypeScript 和类型定义。

## 2. 安装与验证

```bash
npm install
npm run check   # 类型检查 + 全部测试
npm run demo    # 在临时 git 仓库里用 faux provider 跑一遍完整流程
```

## 3. 命令

| 命令 | 作用 |
|---|---|
| `npm run init` | 初始化运行环境 |
| `npm start` | 启动 Console，默认地址 http://127.0.0.1:55660 |
| `npm run demo` | 演示完整流程 |
| `node src/index.ts status` | 查看任务状态 |
| `node src/index.ts selfcheck` | 运行权限自检 |
| `node src/index.ts help` | 列出全部命令 |

Console 口令取自 `TWIN_CONSOLE_PASSWORD`。没有设置时会自动生成，保存在 `data/console.token`。Console 只监听本机地址。

## 4. 接管一个仓库

编辑 `config/twin.yaml` 的 `repo` 段：

```yaml
repo:
  path: E:/work/order-center   # 被接管的仓库
  main_branch: main
  remote: origin
  platform: github             # 或 none，此时只交付本地分支
  owner: your-github-login     # 本人账号
  agent_account: twin-bot      # 分身账号
test_deploy_command: ''        # 测试环境部署命令
```

凭据一律放在环境变量里：`TWIN_GITOPS_TOKEN`（分身的代码托管令牌）、`TWIN_WEBHOOK_SECRET`（merged 回调验签）。权限自检不通过时，推送会被强制关闭，只交付本地分支。

被接管的仓库里要有 `README.md` 或 `AGENTS.md`，写清业务背景、模块划分和测试命令。模型主要靠这些文档了解项目。

## 5. 接入模型

```yaml
runner:
  provider: command
  command: node <本项目绝对路径>/src/llm/adapter.ts
```

```bash
export DEEPSEEK_API_KEY=sk-...
```

`command` 必须写绝对路径，因为子进程的工作目录是任务 worktree。

切换厂商有三种方式，优先级从高到低：环境变量 `TWIN_LLM_PROVIDER`（所有阶段一起切换）、`llm.phases.<阶段>`、`llm.active`。要临时换模型，设置 `TWIN_LLM_MODEL`。

| provider | API key 环境变量 |
|---|---|
| deepseek | `DEEPSEEK_API_KEY` |
| qwen | `DASHSCOPE_API_KEY` |
| openai | `OPENAI_API_KEY` |
| claude | `ANTHROPIC_API_KEY` |

其他兼容 OpenAI 协议的服务，在 `llm.providers` 下加一段配置即可（字段为 `protocol`、`base_url`、`model`、`api_key_env`），不用改代码。

## 6. 一个需求的处理过程

1. 在 Console 的「模拟同事」页提交需求（真实聊天渠道还没有接入）。
2. 分身复述需求并提出澄清问题，问题经过过滤后才发给对方。对方可以用「1A 2B」「都行」这样的简写回答。
3. 分身生成计划。`plan_gate: wait` 时，计划要本人在 Console 上批准。
4. 开发、检查，再用 `test_deploy_command` 部署测试环境。
5. 生成修改项报告，写到 `logs/<taskId>/report-vN.md`，有平台时同步到草稿 PR 描述，然后通知双方。
6. 本人审阅报告后，在代码托管平台上自己合并。收到 merged 回调后，任务关闭。

在这个过程中，本人可以随时在 Console 上叫停、接手、恢复、取消任务，或者逐项确认待确认事项。

## 7. 正式使用前的准备

- `persona/style.md`、`persona/samples/`、`persona/glossary.yaml`：写入本人的真实资料。
- `persona/disclosure.yaml`：登记每个渠道的披露方式。没有登记为已披露的渠道，分身不会往里发消息。
- 分身的独立平台账号，以及一个只能推送 `twin/*` 的令牌。
- 主分支保护设置。

## 8. 常见问题

- **develop 阶段报「需要工具循环」**：当前的适配器只做单次调用，改不了文件，也跑不了测试。这是已知限制，见 `docs/implementation.md`。
- **推送被关闭**：说明权限自检没有通过，可能是没有配置分身账号，也可能是账号权限过高。到 Console 的自检页查看原因。
- **找不到 adapter**：检查 `runner.command` 是不是写成了相对路径。
