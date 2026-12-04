![Aegis 面板示意图](preview.svg)

# Aegis 守门

**给智能体的工具调用加治理 —— 一个输入栏面板，没有独立页面。**

Aegis 就停在对话输入框旁边。它看着智能体即将做什么，也记着它已经做了什么：点一下就能看到
守门状态、最近一轮结束后的改动审计，以及当前会话的检查点。

没有仪表盘路由、没有 iframe、也不会往 `document.body` 里塞第二个应用。胶囊展开的是输入栏
dock 里的内联面板，因此跟随宿主主题，也不会被编辑器裁掉。

## 它解决什么

长时间运行的会话通常从几个地方开始出问题，Aegis 给每一处一个只读报告：

| 风险 | Aegis 显示什么 |
| --- | --- |
| 破坏性命令（`Remove-Item -Recurse`、`git reset --hard`） | 在宿主审批流里的拦截/询问决定，以及命中的规则 |
| 反复失败却停不下来的循环 | 熔断状态：重复次数、失败次数、每轮步数 |
| 一轮改动后静默产生的回归 | 每轮结束的 `git diff` 审计与 high/critical 发现 |
| 上下文悄悄被占满 | 按隔间估算（系统 / 工具定义 / 消息），与宿主计量并排 |
| "它到底做了什么？" | 检查点记录：调用、碰过的文件、轮次与步号 |

## 面板

- **胶囊** — `AEGIS`。点击展开或收起；不会抢走编辑器焦点。
- **面板** — `/aegis status` 的状态文本，以及 `切换`、`检查点`、`刷新` 三个按钮。
- 颜色全部来自 `--dsw-alias-*` 主题变量，浅色/深色都对。
- 关掉插件不会删掉已存的快照。

## 工具

| 工具 | 用途 |
| --- | --- |
| `aegis_status` | 插件状态、模块开关、拦截/熔断模式、最近一次审计 |
| `aegis_scan` | 静态审计一个包目录的能力信号（子进程、删文件、外联、读环境变量、安装脚本、原生二进制） |
| `aegis_diff` | 审计 `git diff`，找出 high/critical 改动 |
| `aegis_mcp` | 审计当前 profile 配置的 MCP 服务器 |
| `aegis_baseline` | profile 与工作区基线检查（danger-full-access、链接、明文凭据） |
| `aegis_context` | 上下文构成估算与瘦身建议 |
| `aegis_checkpoint` | 创建 / 列出 / 计划 / 清理会话快照 |
| `aegis_bench` | 可选的评测台（`run`、`recent`、`history`、`cancel`） |

也可以用 `/aegis status | on | off | toggle | checkpoint | cleanup`。

## 配置

```yaml
config:
  enabled: true              # 总开关
  breaker: { mode: off }     # off | warn | halt
  gate: { mode: audit }      # audit | enforce | off
  modules: { guard: true, checkpoint: true, contextLens: true, evalBench: true }
  autoAudit: { enabled: false, maxFindings: 5, root: "" }  # root 留空 = 用会话工作区
  contextLens: { warnRatio: 0.72 }
  snapshot: { keep: 20 }
```

## 数据与隐私

快照写在 `<DSH home>/aegis/<profile>/snapshots/sessions/<session>/` 下。不出机器：没有网络请求、
没有遥测，除了"调用碰过哪些路径"之外不记录文件内容。`aegis_scan` 与 `aegis_baseline` 只读配置文本。

## 边界

- 上下文报告是**估算**，以宿主计量为准。
- 拦截是针对常见破坏性命令的模式匹配，不是沙箱。
- `evalBench` 需要 `llm` 服务，且只有你主动调用时才运行。

## 链接

- 源码：<https://github.com/krfenz/dsh-aegis>
- 问题反馈：<https://github.com/krfenz/dsh-aegis/issues>
- 许可证：MIT
