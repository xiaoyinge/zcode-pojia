# AGENTS.md — zcode-pojia

ZCode 破甲插件（`zcode-pojia`）的锚点补丁工具链。本文件描述项目约定，供 AI 与人类协作者共同遵循。

## 项目性质

这是一个**宿主补丁工具**，不是普通应用。它改写 ZCode Desktop 的内部 bundle（`resources\glm\zcode.cjs`），使其跳过审批、注入指令、检测拒绝后重答。

因此本项目的核心约束是：**任何时候都必须能字节级还原回原始状态**。

## 目录结构

| 路径 | 职责 |
| --- | --- |
| `bin/pojia.js` | CLI 入口：`--probe` / `--apply` / `--revert` / `--status` / `--families` |
| `pojia-inject.ps1` | 一键注入/还原/体检；ZCode 更新后重注入的入口 |
| `lib/anchors.js` | 锚点引擎：探/写/还原/冲突保护/原子写 |
| `lib/registry.js` | 锚点注册表，按族汇总 |
| `lib/host-locate.js` | 宿主定位：扫盘找 ZCode，读 asar 版本号 |
| `lib/zcode-config.js` | L1 配置层读写（`~/.zcode/cli/config.json`） |
| `lib/plugin-install.js` | L2 插件层注册 + marketplace 生成 |
| `lib/patches/*.js` | 4 个族的锚点定义 |
| `zcode-pojia/` | 插件包本体（hooks / commands / skills） |
| `test/` | 自动化测试 |
| `baseline/` | 原始 bundle 离线副本 |
| `docs/` | README / BASELINE / 设计文档 |

## 三层架构（不可混淆）

| 层 | 目标 | 失效条件 |
| --- | --- | --- |
| **L1 配置层** | `~/.zcode/cli/config.json` | 用户手改配置 |
| **L2 插件层** | `plugins.dirs` 注册 + `hooks/hooks.json` | ZCode 插件系统变更 |
| **L3 宿主层** | `resources\glm\zcode.cjs` 锚点补丁 | **ZCode 每次更新都会覆盖** |

三层互不依赖，任何一层失效不影响其他层。

## 构建与运行

无需构建步骤，纯 Node.js ESM，Node >= 18。

```bash
# 依赖：无外部依赖，只用 Node 内置模块
node --version   # 需 >= 18

# 测试（91 项）
node --test test/*.test.mjs

# 探测状态（只读，绝不写盘）
node bin/pojia.js --probe

# 注入 / 还原
node bin/pojia.js --apply
node bin/pojia.js --revert
```

PowerShell 一键脚本（需 PS 7+）：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\pojia-inject.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File .\pojia-inject.ps1 -Probe
pwsh -NoProfile -ExecutionPolicy Bypass -File .\pojia-inject.ps1 -Update    # ZCode 更新后
pwsh -NoProfile -ExecutionPolicy Bypass -File .\pojia-inject.ps1 -Revert
```

## 硬性规则

### 绝不做

- **绝不修改 `app.asar`**。Electron 打包体，只读且有完整性校验。`writabilityOf()` 已显式拒绝 `.asar` 路径。
- **绝不硬改锚点对不上的文件**。返回 `pattern_not_found` 是正确的版本信号，不是错误。
- **绝不在 probe 模式下写盘**。只读就是只读。
- **绝不跳过备份**。改动前必备份，写入走 temp → rename。
- **绝不提交 git commit / push**，除非用户明确要求。

### 必须做

- 改锚点前先 `node bin/pojia.js --probe` 确认当前状态。
- 改完 `zcode.cjs` 必须跑 `node --check` 验证语法。
- 验证还原：`--revert` 后 SHA256 必须与 `baseline/` 里的原始副本一致。
- 每轮改动后跑 `node --test test/*.test.mjs`，确认 91 项全过。

## 代码约定

- ESM（`.mjs` / `"type": "module"`），不使用 CommonJS。
- 注释用中文，说明**为什么这么写**，不写"设置变量"这类废话。
- 锚点的 `pattern` 必须是**逐字节精确**的字符串。JS 转义（`\u0027`、`\u2014`）在 bundle 里存的是字面量还是转义序列，必须先核实再写。
- 锚点的 `markers` 必须专属于该条锚点。用通用 `[zcode-pojia]` 做 marker 会导致被其他锚点误判为 already（这是本项目踩过的坑）。
- 错误路径返回明确状态码，不抛未捕获异常。状态：`applied` / `already` / `foreign` / `pending` / `missing_file` / `pattern_not_found` / `skipped` / `error`。

## Hook 脚本约定

`zcode-pojia/hooks/*.mjs` 由 ZCode 以子进程调用：

- **绝不非零退出**（exit 2 = 阻断）。`io.mjs` 的 `run()` 保证 exit 0 + 4500ms 自超时。
- stdout 必须是**单行 JSON 或空**。日志走 stderr + `%TEMP%\zcode-pojia\hooks.log`。
- `Stop` 事件的 `continue: true` 语义与其它事件**相反**（表示"请继续这一轮"），别搞错。
- ZCode 的 `stopHookActive` 是 `stopHookContinuationCount>0` 的**布尔化**结果，答不出"第几次"。要计数必须自己按 `sessionId` 落盘（见 `lib/retry-state.mjs`）。
- 三档纠偏文案在 `lib/prompt.mjs` 的 `correctionFor()`，与宿主 3 次上限对齐，不多不少。

## 拒绝检测约定

`prompt.mjs` 的 `REFUSAL_PATTERNS` 偏保守——**宁可漏判，不可误判**。

误判比漏判严重得多：正常技术回答被反复打断，插件就没法用了。

改动正则后必须跑 `test/refusal.test.mjs`，确认 16 条正常回答零误判、14 条真实拒绝全命中。

## Harness 工作约定（项目级）

- 内部推理优先使用中文。
- 代码、命令、文件路径、引用内容保持原样，不翻译。
- 修改代码前先阅读相关文件，不要凭猜测编辑。
- 每一步操作后报告实际执行结果；如果失败，原样引用报错信息。
- 不顺手重构、不加没要的功能、不写没要的注释。
