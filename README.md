<p align="center"><img src="docs/hero.gif" alt="Aegis 守门：dock 胶囊展开面板，拦截危险命令" width="760"></p>

# dsh-aegis · Aegis 守门

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 装一层**本地**治理：
危险动作门与循环熔断、每轮 `git diff` 审计、profile 安全基线、会话检查点、上下文分项透视，
外加一个可选的本地对比台。

它**没有页面、没有 HTTP 接口、没有网络请求**。交互只有三样：输入栏里的一枚 `AEGIS` 胶囊
（展开成一块内联面板）、一条 `/aegis` 命令、以及八个 `aegis_*` 工具。

| | |
| --- | --- |
| 形态 | 输入栏 dock 内联面板（不是悬浮窗、不 portal 到 `document.body`） |
| 依赖 | 零依赖，只从宿主模块表取 `react` |
| 数据 | 全部在本机：`<DSH home>/aegis/<profile>/` |
| 网络 | 无 |
| 测试 | `node --test "tests/*.test.js"` → 150 pass / 0 fail |

## 它解决什么

长时间运行的智能体会话通常在几个固定位置出问题，Aegis 给每一处一个只读报告：

| 痛点 | Aegis 的做法 |
| --- | --- |
| 智能体顺手 `Remove-Item -Recurse` / `git reset --hard` | 在 `tools/pre-execute` 上拦截：`high` 询问、`critical`/`blocked` 拒绝，附命中的规则与理由 |
| 同一个失败调用反复重试，烧上下文 | 熔断按重复、连续失败、连续拒绝、每轮步数、每会话调用数触发 |
| 一轮改完悄悄把测试/断言删了 | 每轮 `turn/end` 后审计 `git diff -U0`：被删的断言、新增依赖、越界模块、敏感路径 |
| 不知道自己给了多大权限 | `aegis_baseline` 检查 `danger-full-access`、放宽审批、patch 明文凭据、项目 `.env` |
| 上下文悄悄接近上限 | `aegis_context` 按系统 / 工具定义 / 消息三段给出估算与瘦身建议 |
| "它到底动了什么？" | 检查点记录调用、触达文件、轮次与步号，并能生成重放计划 |

## 安装

**插件市场**（合并进索引后）：

```text
plugin_manager install_bundle  target=dsh-aegis
```

**npm**（已发布 1.2.2）：

```text
plugin_manager install_bundle  target=dsh-aegis
```

**GitHub 固定提交**（市场 pin 或想锁版本时）：

```text
plugin_manager install_bundle  target=github:krfenz/dsh-aegis#<40 位 commit SHA>
```

**本地目录**（开发用，link 安装，不改依赖树）：

```text
plugin_manager install_bundle  target=G:\aiIT\dshpluginmake\plugins\governance\dsh-aegis
```

安装后 profile 里多一行 `include:aegis`，刷新页面即可在输入框上方 dock 看到 `AEGIS` 胶囊。

停用 / 卸载：

```text
plugin_manager set_plugin     target=include:aegis  enabled=false
plugin_manager remove_bundle  target=dsh-aegis
```

停用是干净的：命令、策略钩子、面板、工具随连接断开；磁盘上的快照**不会**被删除。

## 用法

- **胶囊**：点一下展开面板，自动拉一次 `/aegis status`。面板里三个按钮：`切换`、`检查点`、`刷新`。
  文本、按钮与提示都走宿主的 locale 服务（`en` / `zh`），并跟随主题变量。
- **命令**：`/aegis`（= `status`）、`/aegis on|off|toggle`、`/aegis checkpoint`、`/aegis cleanup`。
- **工具**：直接对模型说，例如「用 aegis_status 看一下护栏状态」「审一下这次 diff，标出被删的断言」
  「给当前会话做个检查点」。

## 工具

| 工具 | 说明 |
| --- | --- |
| `aegis_status` | 插件状态、模块开关、熔断与 gate 模式、服务、最近一次自动审计 |
| `aegis_scan` | 静态审计一个包目录的能力信号（子进程 / 删文件 / 外联 / 读 env / 安装脚本 / 原生二进制） |
| `aegis_diff` | 审计 `git diff -U0`：被删的断言、新增依赖、模块边界扩散、敏感路径，并映射回触达它的工具调用 |
| `aegis_mcp` | 审计当前 profile 的 MCP 配置（command/args/cwd、url/headers、`curl\|sh`、URL 内嵌凭据；值永不打印） |
| `aegis_baseline` | profile 与工作区基线：`danger-full-access`、放宽审批、明文凭据、link 依赖、项目 `.env` |
| `aegis_context` | 上下文分项：优先用宿主的 `contextBreakdown`，否则本地折叠估算，并给节省建议 |
| `aegis_checkpoint` | `create` / `list` / `plan` / `clear`：快照记录边界事实、最近调用与触达文件 |
| `aegis_bench` | 可选的本地对比台：`run` / `recent` / `history` / `cancel` |

`enforce` 模式下判定为 high 及以上的动作，会在触发前自动落一份检查点。

## 配置

所有开关都是插件 config 字段，profile 里用一条 `- id: aegis` 的 patch 条目覆写（整块替换，插件会校验）。
默认值：

```yaml
- insert:
    - id: aegis
      config:
        enabled: true            # 总开关（运行时也可用 /aegis 或面板按钮切换）
        modules:
          guard: true            # 危险动作门、基线与 /aegis
          checkpoint: true       # 检查点与自动快照
          contextLens: true      # 上下文分项
          evalBench: true        # 对比台
        breaker:
          mode: off              # off | warn | halt
          repeatThreshold: 5
          failureThreshold: 4
          denialThreshold: 8
          maxStepsPerTurn: 0     # 0 = 不限
          maxCallsPerSession: 0
        gate:
          mode: audit            # off | audit | enforce
          deny: []
          patterns: []
          allow: []
        snapshot:
          keep: 20
          tailEvents: 40
        contextLens:
          warnRatio: 0.72
          warnTokens: 0
        evalBench:
          maxCases: 50
          timeoutMs: 120000
        autoAudit:
          enabled: false         # 每轮 turn/end 后自动 diff 审计
          maxFindings: 5
          root: ''               # 留空 = 会话工作区（session.header.cwd）
        mcpDefaults:
          flagRemoteUrls: true
          includeNames: true
```

## 数据

- 目录：`<DSH home>/aegis/<profileName>/`，快照在 `snapshots/sessions/session-<id>/<snapshotId>.json`。
- 决策记录**只在内存**（每会话最近 200 条），随进程结束消失。
- 卸载只清理内存状态与订阅，**不删**快照文件；不再需要时手动删除该目录。

## 安全边界

- 无网络、无监听端口、无 HTTP 路由、无页面。
- 面板只通过会话命令 `remote.commands.execute(sessionId, '/aegis …', [])` 触达宿主，权限与手敲命令一致。
- 快照与 profile 同权限，里面可能有工具参数与文件路径，按敏感数据处理。
- `aegis_bench` 会调用你配置的 `llm` 服务，产生真实模型调用成本。
- 静态体检按文本信号判断，只提示风险，不等于恶意判定。

## 兼容性

- DSH `0.2.2-rc.5`（Web 界面）上开发与验证；`engines.dsh` 声明为 `>=0.2.2-rc.5`。
- 只用公开 API：`tools/pre-execute`、`tools/result`、`agent/pre-step`、`session/event`、
  `sessionProjections`、`commands`、`llm`、`slots`、`locale`、`remote.commands`。
- Host 半不 import 任何 DSH 包；Web 半只 `require('react')`。

## 开发

```bash
node --test "tests/*.test.js"
```

结构：

- `index.js` — Host 半：config 校验、工具、策略钩子、`/aegis` 命令、`aegis` 服务
- `client.js` — Web 半：一个 `conversation.composer.dock` 条目（胶囊 + 内联面板），注册词典走 locale 服务
- `lib/` — guard、guardrail、gate、diff、mcp、snapshot、context-lens、eval-bench、util
- `locale/` — `en.json` / `zh.json`（`meta.title`、`meta.description`、`meta.detail` 与界面文案）
- `docs/` — 插件详情页（`DETAIL.md` / `DETAIL.zh.md`）与面板示意图
- `icon.svg` — 插件图标（36×36）

## 已知限制

- 快照是**恢复点**，不是工作区备份：它不复制文件内容，回滚靠把计划重放给模型。
- gate 只覆盖经过 `tools/pre-execute` 的调用；不经过该钩子的动作不在门内。
- 面板显示 `/aegis status` 的纯文本，打开时拉一次、操作后再拉一次，不自动轮询。
- `aegis_diff` 的 git 模式只覆盖**已跟踪**改动（untracked 不在 `git diff` 里）。
- 上下文分项在宿主没有 token 计量时是估算值，以宿主计量为准。

## English

`dsh-aegis` is a local governance overlay for DeepSeek Harness. An `AEGIS` chip in the composer
dock opens an inline panel (status text, toggle, checkpoint, refresh); one `/aegis` command and
eight `aegis_*` tools do the work. There is no page, no HTTP route and no network egress.
`tools/pre-execute` gates high-risk calls, `autoAudit` audits each turn's `git diff`, `aegis_scan`
/ `aegis_mcp` / `aegis_baseline` audit capability signals and configuration, `aegis_checkpoint`
snapshots a session and can plan a re-issue, `aegis_context` breaks context down by compartment,
and `aegis_bench` compares model variants locally. Snapshots live under
`<DSH home>/aegis/<profile>/` and survive uninstall. Tests: `node --test "tests/*.test.js"`.

## License

MIT

更多插件 / More by krfenz: <https://krfenz.github.io/dsh-plugin-showcase/>
