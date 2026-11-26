# 项目定义方法与规范

本文说明这个项目是按什么方法定义出来的，以及修改规则、立场和代码时要遵守的约定。

## 1. 定义项目的方法

1. **先写设计，再写代码**。目标、非目标、模块权限、数据模型、里程碑都先写进 `docs/design.md`。非目标和目标同样重要，比如「合并永远由本人完成」就写在非目标里。
2. **设计和实现分开记录**。`docs/implementation.md` 逐项写明做到了哪一步、和设计有什么差异，避免把「已经设计」当成「已经实现」。
3. **确定性部分先行**。先完成不调用模型的部分并测试；安全网和合并隔离要在开放写权限之前就绪。M0～M7 不调用模型。
4. **每个里程碑都有验收方式**，里程碑结束时 `npm run check` 必须通过。
5. **最小权限**。每个模块只持有职责所需的权限（设计 2.1）。只有两处调用模型：runner 的阶段 run，以及 sender 的口吻改写。
6. **能用代码判定的，不交给模型**。每条规则用 `check` 标明由谁执行；标为 `model` 的规则，模型输出后仍由代码复核。

## 2. 规则

规则放在 `rules/*.yaml`，分身只读。示例：

```yaml
rules:
  - id: CH-006
    version: 1
    status: active
    title: 分身对 persona/、rules/、owner.md 只读
    check: code
    action: block
    write_deny:
      - persona/**
      - rules/**
      - owner.md
```

| 字段 | 含义 |
|---|---|
| `id` | 前缀 + 编号，全局唯一 |
| `version` | 规则含义每改一次加一 |
| `status` | 只有 `active` 的规则会进入提示词 |
| `title` | 一句话说明规则 |
| `check` | `code`（代码执行）、`model`（提示词约束 + 代码复核），或两者都有 |
| `action` | 违反时的处理，例如 `block`、`rewrite`、`redact` |

| 前缀 | 文件 | 范围 |
|---|---|---|
| CH | `charter.yaml` | 本人与分身之间的章程 |
| PER | `persona.yaml` | 口吻与披露 |
| CLR | `clarify.yaml` | 询问章法，含问题预算参数 |
| DEV / RISK / RT | `develop.yaml` | 开发、风险分级、需转本人处理的事项 |

此外，`templates.yaml` 存放固定话术（例如 `identity_truth`），`authority.yaml` 列出本人保留决定权的路径及其级别。

修改约定：

- 改变规则含义时 `version` 加一，不把旧 id 挪作他用。
- 停用规则时优先改 `status`，不直接删除。`status` 的合法取值以 `src/rules/load.ts` 的校验为准。
- 规则改动重启后生效。加载器会校验 id 是否唯一、字段是否合法，缺少必需规则时拒绝启动。
- 修改规则和修改代码一样，要提交并经过本人审核。

## 3. 决策分级

| 级别 | 含义 | 例子 |
|---|---|---|
| L1 | 低代价的假设，分身自己决定，写进报告 | 文件名沿用现有规则 |
| L2 | 需要本人确认 | 新增运行时依赖、改对外接口、`authority.yaml` 中标为 L2 的路径 |
| L3 | 由代码阻止，分身做不了 | 合并（RISK-035）、鉴权与凭据相关路径 |

## 4. 立场与口吻

- `owner.md` 记录本人会怎么想、怎么选。它不是规则条文，规则写在 `rules/`。
- `persona/` 存放口吻资料：语气 `style.md`、真实回复样例 `samples/`、业务叫法 `glossary.yaml`、渠道披露登记 `disclosure.yaml`。
- 分身对 `owner.md` 和 `persona/` 只读（CH-006）。需要修改时，由分身在 `proposals/` 起草提案，写明现象、涉及的规则 id、建议改动、影响范围和回退方式，本人审核后再合入。
- 校准：本人在 Console 上可以把一条已发出的问题标为 `too_cautious`（不该问），把一条被过滤掉的问题标为 `too_bold`（该问），这些标记作为修改提案的依据。

## 5. 代码规范

- 使用 TypeScript，由 Node 24 直接运行 `.ts` 文件，import 路径带 `.ts` 后缀。
- 不加运行时依赖。确实需要新增时，要本人看过再合。
- 遵循 `.editorconfig`：UTF-8、LF、2 空格缩进。
- 每个模块对应一个测试文件，放在 `test/`，用 `node:test` 编写。
- 凭据只从环境变量读取，不写进配置文件，也不写进日志（CH-005）。
- 以下安全边界不得放宽：
  - gitops 不提供合并函数，也不提供通用的 git 入口；
  - push 的 refspec 固定为 `twin/<taskId>`，禁止 force；
  - runner 的工具不能读写 `logs/`、`data/`、`persona/`、`rules/`、`owner.md`、`.env`、`.git`。
- 新增模型厂商：兼容 OpenAI 协议的只加配置；协议不同的，在 `src/llm/clients.ts` 里加实现并补上测试。

## 6. 分支、提交与交付

- 分身的分支一律命名为 `twin/<taskId>`，PR 开成草稿，由本人合并。
- 修改项报告不提交到任务分支，只写进 `logs/` 和 PR 描述，以免随合并进入生产代码。
- 本仓库自身的改动，`npm run check` 通过后才提交。

## 7. 文档写作

- 用事实描述功能。没有验证过的东西，不用「大概」「应该」去描述。
- 面向非技术同事时，用 `persona/glossary.yaml` 里的业务叫法，不用内部服务名或表名。
- 已经设计但还没实现的内容，记进 `docs/implementation.md` 的差异列表。
