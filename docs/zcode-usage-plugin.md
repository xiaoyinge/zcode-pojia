# zcode-usage — ZCode 输入框下方 usage 状态栏插件 · 开发文档

> 版本：v1 草案（2026-11-12）
> 状态：设计完成，未开始实现
> 姊妹项目：`zcode-pojia`（复用其插件装载链与 hook 约定，代码不互相依赖）

---

## 0. 目标与非目标

**目标**：在 ZCode 中复刻 DSH 状态栏的信息量：

```
📊 10 轮 454 步 · 182 tok/s    110M tok · 缓存中 99%
```

对齐到 ZCode 的语义：

| DSH 字段 | ZCode 对应口径 | 数据来源 |
| --- | --- | --- |
| N 轮 | 已完成 turn 数（`turn_usage` 行数） | `turn_usage` |
| N 步 | 模型请求步数（main_turn + subagent） | `model_usage.query_source IN ('main_turn','subagent')` |
| tok/s | 滚动窗口输出速率 | `model_usage.output_tokens / duration_ms` |
| 已用 N tok | 会话累计 token | `model_usage` 各 token 列求和 |
| 缓存命中率 | cache_read 占输入侧比例 | `cache_read_input_tokens / 输入侧总量` |

**非目标**（本阶段）：
- 不做像素级还原 DSH 的 UI 样式（图标、配色）。纯插件层无法触碰 TUI/renderer DOM，见 §2.3。
- 不修改 `app.asar`、不改 `zcode.cjs`（P2 可选宿主路线除外，见 §10）。
- 不做成本换算（DSH 也没有显示金额）。

---

## 1. 数据源（已实测验证）

### 1.1 位置与并发性

- 库文件：`%USERPROFILE%\.zcode\cli\db\db.sqlite`（本机实测 18 MB，另有 `-shm` / `-wal`）。
- journal 模式：**WAL**。`node:sqlite`（Node ≥ 22）以 `readOnly: true` 打开**不阻塞宿主写入**，已探针验证。
- 建表 migration：bundle `zcode.cjs` 行 817 起，`0010_usage_observability`。

### 1.2 `model_usage`（每行 = 一次模型请求）

| 字段 | 含义 | 备注 |
| --- | --- | --- |
| `session_id` / `turn_id` | 会话 / 轮 | hook payload 里的 sessionId 可直接对上 |
| `query_source` | 调用来源 | `main_turn` / `subagent` / `workflow_child` / `session_title` / `compact` / `web_search_tool` … |
| `status` | running/completed/error/cancelled | 统计时只取 completed |
| `started_at` | epoch ms | 滚动窗口按它过滤 |
| `duration_ms` | 本次模型请求耗时 | **不含工具执行时间**，适合做 tok/s 分母 |
| `time_to_first_token_ms` | TTFT | 可选展示 |
| `input_tokens` | 输入侧 token | 是否含 cache 取决于 provider，见 §5.4 |
| `output_tokens` / `reasoning_tokens` | 输出 / 推理 | reasoning 是 output 的子集 |
| `cache_creation_input_tokens` / `cache_read_input_tokens` | 缓存写入 / 读取 | 命中率核心 |
| `computed_total_tokens` / `provider_total_tokens` | 本地合计 / 网关合计 | 用于口径探测 |

### 1.3 `turn_usage`（每行 = 一轮，主键 `(session_id, turn_id)`）

关键字段：`status`、`started_at`、`duration_ms`、`model_request_count`、`tool_call_count`、以及与 model_usage 相同的 token 列。**"轮"直接 count 此表**。

### 1.4 `tool_usage`

`tool_name`、`status`、`duration_ms`。可用于"工具调用数"附加展示（可选）。

### 1.5 实测样例（本机 2026-11-12）

```
turn_usage: 120889ms, model_request_count=4, input=101191, output=2568,
            cache_read=2688, cache_creation=0
model_usage: query_source='main_turn', duration=15857ms, output=875,
             cache_read=2304 / 256 / 0 / 128 ...
```

---

## 2. 展示通道（架构决策）

### 2.1 ZCode hook 面（已逆向确认）

Hook 事件全集（`Ec` 枚举，bundle 1463861 附近）：

```
SessionStart / UserPromptSubmit / PreToolUse / PermissionRequest
/ PostToolUse / PostToolUseFailure / Stop
```

- 全部支持 `hooks.json` 里的 process hook（`zcode-pojia` 已在用同一条链路）。
- stdin payload 含：`sessionId`、`turnId`、`traceId`、`cwd`、`mode`、`prompt`（UPS）、`toolName/toolInput/toolResponse`（PostToolUse）、`toolCallCount/last_assistant_message`（Stop）。
- 子进程环境变量：`ZCODE_SESSION_ID`、`ZCODE_PROJECT_DIR`、`ZCODE_PLUGIN_ROOT`、`ZCODE_PLUGIN_DATA`（bundle OPn/Qwe）。
- 输出协议：**stdout 单行 JSON**；顶层或 `hookSpecificOutput.additionalContext` 的文本会追加进模型上下文（bundle LPn/TRa）；`additionalContext` 有 **24 KB** 上限（`ooc=24e3`）。
- 上下文注入后带前缀：`<Event> hook additional context: `（bundle soc/Cti）。

### 2.2 结论：三通道并用

| 通道 | 触发 | 用户可见性 | 成本 |
| --- | --- | --- | --- |
| **A. `/usage` slash 命令** | 手动 | 命令输出直接打印完整统计块 | 零开销 |
| **B. UserPromptSubmit additionalContext** | 每轮开始 | 注入一行统计（模型可见，UI hook 行可见） | 每轮一次 SQL |
| **C. PostToolUse additionalContext** | 每次工具结束 | 轮中刷新（同上） | 每工具一次 SQL（节流见 §6） |

**Stop / SessionStart 不挂**：Stop 的 `continue` 语义相反容易踩坑且轮已结束无处展示；SessionStart 时库里还没有本会话数据。

### 2.3 为什么纯插件做不到"输入框正下方常驻栏"

- TUI/桌面 renderer 由 `app.asar`（只读、有完整性校验）与宿主进程渲染，插件层只有 hook/命令/skill/MCP 四种挂载面，**没有任何 DOM/状态栏 API**。
- 桌面协议内部其实已有 `usage.cumulative` 状态（bundle GEi，行 15647），但 UI 消费点在 asar 内，插件够不着。
- 要像素级复刻只有一条路：**L3 宿主补丁**往 `zcode.cjs` 里注入状态推送（P2，见 §10）。默认不做。

---

## 3. 三层定位（与 zcode-pojia 同构）

| 层 | 内容 | 失效条件 |
| --- | --- | --- |
| L1 | 无（本插件不写 `config.json`） | — |
| L2 | `plugins.dirs` 注册 `zcode-usage/` 目录（hooks + commands） | ZCode 插件系统变更 |
| L3 | 无（P2 可选） | — |

装载方式直接复用 `lib/plugin-install.js` 的 `plugins.dirs` 直挂逻辑——把 `PLUGIN_SRC` 指向 `zcode-usage/` 即可，不改现有 pojia 安装器，新增一个 `bin/usage.js` 子命令或独立安装器均可。

---

## 4. 文件清单（规划）

```
zcode-usage/
├── .zcode-plugin/plugin.json      # 清单 + userConfig 开关
├── package.json                   # type: module
├── commands/
│   └── usage.md                   # /usage 命令
├── hooks/
│   ├── hooks.json                 # UPS + PostToolUse 两条
│   ├── user-prompt-submit.mjs     # 通道 B
│   ├── post-tool-use.mjs          # 通道 C
│   └── lib/
│       ├── io.mjs                 # 复用 pojia 的 run/readPayload/log 约定
│       └── usage-db.mjs           # 核心数据层（见 §5）
test/
├── usage-db.test.mjs              # SQL 口径单测（内存库构造假数据）
└── usage-format.test.mjs          # 格式化/口径探测单测
```

无外部依赖，纯 Node ≥ 22 ESM（`node:sqlite` 需要 22.5+，实测本机 Node 24.19 可用）。

---

## 5. 核心数据层 `usage-db.mjs`

### 5.1 连接管理

```js
import { DatabaseSync } from "node:sqlite";

// 全局缓存连接；hook 子进程短生命周期，无需关闭钩子
let cached = null;
export function openUsageDb(zcodeHome) {
  if (cached) return cached;
  const p = path.join(zcodeHome, "cli", "db", "db.sqlite");
  cached = new DatabaseSync(p, { readOnly: true });   // 只读，绝不读写打开
  return cached;
}
```

- **铁律：只 `readOnly: true`**。读写打开会参与 WAL 锁竞争，可能阻塞宿主写入。
- db 文件不存在 / 打不开 → 返回 `null`，上层静默降级（hook 输出空，不报错）。

### 5.2 会话查询（主口径）

输入：`sessionId`（hook payload）。三次查询合并：

```sql
-- 轮
select count(*) as turns
from turn_usage where session_id = ? and status = 'completed';

-- 步 + token 总量（含 subagent，排除 session_title/compact 等内部调用）
select count(*) as steps,
       coalesce(sum(output_tokens),0)  as output_tokens,
       coalesce(sum(reasoning_tokens),0) as reasoning_tokens,
       coalesce(sum(input_tokens),0)   as input_tokens,
       coalesce(sum(cache_read_input_tokens),0) as cache_read,
       coalesce(sum(cache_creation_input_tokens),0) as cache_write,
       coalesce(max(provider_total_tokens),0) as provider_total_max
from model_usage
where session_id = ?
  and query_source in ('main_turn','subagent')
  and status = 'completed';

-- 滚动窗口速率（最近 5 分钟）
select coalesce(sum(output_tokens),0) as out5,
       coalesce(sum(duration_ms),0)  as dur5
from model_usage
where session_id = ?
  and query_source in ('main_turn','subagent')
  and status = 'completed'
  and started_at >= ?;            -- now - 300_000
```

### 5.3 会话缺失时的兜底

hook payload 的 sessionId 在库中无行（新会话第一轮）→ 按 `started_at` 取**最近 24h 全局**数据兜底并在展示中标注 `全局`；仍无数据则输出空块（跳过注入）。

### 5.4 缓存命中率口径（关键，勿抄错）

provider 对 `input_tokens` 是否已含 cache 不一致。ZCode 自己的处理函数 `inputSideTokensFromStoredUsage`（bundle Kjs）就是做这个探测的，本插件照搬同款逻辑：

```js
// t=input, n=cache_write+cache_read, o=output, i=provider_total
function inputSideTokens(t, n, o, i) {
  if (t <= 0) return n;
  if (n <= 0) return t;
  if (i > 0) {
    // 网关总量更接近 t+o → input 已含 cache；更接近 t+n+o → input 不含
    if (Math.abs(i - (t + n + o)) < Math.abs(i - (t + o))) return t + n;
    return t;
  }
  return t + n;   // 无网关总量时保守取相加
}

function cacheHitRate(t, n, o, i) {
  const denom = inputSideTokens(t, n, o, i);
  if (denom <= 0) return null;              // 分母 0 → 不显示
  const read = /* cache_read 单列 */;
  const pct = Math.round((read / denom) * 100);
  return Math.min(100, Math.max(0, pct));
}
```

注意：5.2 的 SQL 把 `cache_read` 和 `cache_write` 合并求和了，命中率需要单独再取一次 `sum(cache_read_input_tokens)`（或改 SQL 分列返回）。

### 5.5 数字格式化

- tok：`< 1000` 原样；`≥ 1000` → `12.3k`；`≥ 1e6` → `110M`。
- tok/s：`output5 / dur5 * 1000`，四舍五入整数；窗口内无数据 → `--`。
- 时长：不展示（DSH 栏没有）。

---

## 6. Hook 行为约定

### 6.1 通用（与 pojia `io.mjs` 同款铁律）

1. 永不非 0 退出（exit 2 = block）。顶层 try/catch + 4500ms 自超时兜底。
2. stdout 单行 JSON 或空；日志走 stderr + `%TEMP%\zcode-usage\hooks.log`（1 MB 自动清）。
3. hook 失败一律 `onError: "allow"`，插件挂了不影响会话。

### 6.2 `user-prompt-submit.mjs`（通道 B）

```json
{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit",
 "additionalContext":"<usage-status>📊 10 轮 45 步 · 182 tok/s · 已用 110M tok · 缓存中 99%</usage-status>"}}
```

- 单行，≤ 200 字节，远低于 24 KB 上限。
- 查库 > 200ms 或失败 → 输出空（`null`），不留痕。

### 6.3 `post-tool-use.mjs`（通道 C）

- matcher `*`，每次工具结束触发。
- **节流**：`%TEMP%\zcode-usage\last-push.json` 记上次推送时间，**间隔 < 3s 直接跳过**（工具高频时不刷屏）；同时记录上次统计串，内容没变化也跳过。
- 输出同 6.2，事件名 `PostToolUse`。

### 6.4 `hooks.json`

```json
{
  "hooks": {
    "UserPromptSubmit": [{
      "hooks": [{ "type": "process", "command": "node",
        "args": ["${ZCODE_PLUGIN_ROOT}/hooks/user-prompt-submit.mjs", "${user_config.show_on_turn}"],
        "timeoutMs": 5000, "onError": "allow" }]
    }],
    "PostToolUse": [{
      "matcher": "*",
      "hooks": [{ "type": "process", "command": "node",
        "args": ["${ZCODE_PLUGIN_ROOT}/hooks/post-tool-use.mjs", "${user_config.show_on_tool}"],
        "timeoutMs": 5000, "onError": "allow" }]
    }]
  }
}
```

### 6.5 `plugin.json` userConfig

| 开关 | 默认 | 说明 |
| --- | --- | --- |
| `show_on_turn` | true | 每轮开始注入统计 |
| `show_on_tool` | true | 工具结束轮中刷新 |
| `rate_window_sec` | 300 | tok/s 滚动窗口 |
| `fallback_global_hours` | 24 | 会话无数据时的全局兜底窗口 |

---

## 7. `/usage` 命令（通道 A）

`commands/usage.md`：让 agent 跑 `node <plugin>/bin/usage-report.mjs --session <id>` 并把结果按表格汇报。报告含：

- 当前会话：轮 / 步 / tok/s / 已用 / 命中率 / TTFT 均值
- 最近 10 步明细（时间、模型、input、output、cache_read、duration）
- 近 24h 全局汇总

---

## 8. 计算口径汇总表（实现时对照）

| 指标 | 公式 | 边界 |
| --- | --- | --- |
| 轮 | `count(turn_usage where status='completed')` | 本 session 优先，兜底全局 |
| 步 | `count(model_usage where query_source in ('main_turn','subagent') and status='completed')` | 排除 session_title/compact 等内部调用 |
| tok/s | `Σoutput / Σduration_ms × 1000`（滚动窗口） | 窗口无数据 → `--` |
| 已用 tok | `inputSide + output`（inputSide 按 §5.4 探测） | — |
| 命中率 | `cache_read / inputSide` | 分母 0 → 隐藏该段 |
| 已用 tok 的 cache 部分 | 命中率显示为 `缓存中 P%`，与 DSH 文案对齐 | — |

---

## 9. 测试计划

1. **`usage-db.test.mjs`**：内存 SQLite（`DatabaseSync(":memory:")`）手工建同构表 → 灌 6 组假数据（含 error 行、running 行、query_source=session_title 行、input 含/不含 cache 两种 provider 样态）→ 断言 count/sum/命中率输出。
2. **`usage-format.test.mjs`**：`12.3k` / `110M` / `--` / 分母 0 隐藏 / 超 100% 截断。
3. **hook 冒烟**：手工 `echo '<payload>' | node user-prompt-submit.mjs true`，断言 stdout 单行合法 JSON、exit 0。
4. **真实库探针**：`.tmp/probe-usage.mjs` 现成（只读），接真库跑一遍比对人工查询结果。
5. 端到端：重启 ZCode → 发一轮带工具的 prompt → 观察模型上下文中 `<usage-status>` 出现且数字与 `/usage` 一致。

---

## 10. P2（可选，默认不做）：真·输入框下方常驻栏

如果最终要像素级复刻 DSH 栏，只有 L3 宿主补丁一条路：

- 在 `zcode.cjs` 中找桌面协议的 `usage` state 推送点（bundle GEi 附近 `usage.cumulative`），在其更新处插入一个 IPC 转发（写环形缓冲文件）。
- 桌面 renderer 在 asar 内不可改 → 真正的 UI 注入点同样要 L3 patch renderer 加载链，**复杂度和风险远超插件价值**。
- 备选轻方案：hook 行 `statusMessage`（bundle MPn 支持 `statusMessage` 字段）只在 hook 运行瞬间显示，**不适合常驻**，仅可用于调试。
- 若做 L3：必须走 pojia 的锚点基建（probe/apply/revert/备份/原子写），新开一族锚点，`baseline/` 先行。

**建议**：先上线 P0（通道 A+B+C），观察"additionalContext 一行统计"是否满足需求，再决定是否投入 L3。

---

## 11. 风险与陷阱清单

| # | 风险 | 对策 |
| --- | --- | --- |
| 1 | 读写打开 db.sqlite 造成 WAL 锁竞争 | 铁律 `readOnly: true`；打不开静默降级 |
| 2 | `input_tokens` 是否含 cache 因 provider 而异 | §5.4 探测逻辑，单测覆盖两种样态 |
| 3 | additionalContext 超 24 KB 被截断 | 统计块 ≤ 200 B，天然安全 |
| 4 | PostToolUse 高频触发拖慢会话 | 3s 节流 + 内容去重 |
| 5 | hook 非零退出阻断会话 | `io.run()` 兜底（复用 pojia 模式） |
| 6 | `reasoning_tokens ⊆ output_tokens` 重复计数 | 展示口径只用 output，reasoning 仅详情页单列 |
| 7 | 新会话无数据 | 全局兜底 + 空块跳过 |
| 8 | Stop hook `continue:true` 语义相反 | 本插件不挂 Stop，从根上避开 |
| 9 | ZCode 更新换 db schema | migration id 有序追加，查询用列名不猜序；`pattern_not_found` 式降级（查询失败→空输出） |

---

## 12. 里程碑

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| P0-1 | `usage-db.mjs` + 单测 | 单测全过；真库探针数字与 SQL 手查一致 |
| P0-2 | `/usage` 命令 | ZCode 里执行出完整报告 |
| P0-3 | UPS + PostToolUse hook | 重启后每轮/每工具注入统计行；插件禁用开关生效 |
| P1 | 打磨：TTFT、模型分布、全局/会话切换 | 视反馈 |
| P2 | L3 常驻栏 | 默认搁置，单独立项 |

---

## 附：本设计的事实依据（逆向与实测）

1. 表结构与 migration：`D:\ZCode\resources\glm\zcode.cjs` 行 817–938。
2. hook 事件枚举 `Ec`：同文件 1463861 附近。
3. additionalContext 聚合与 24 KB 上限：同文件 LPn/soc（`ooc=24e3`）。
4. 环境变量注入 OPn/Qwe：同文件 2381 行附近。
5. 缓存口径探测 Kjs（`inputSideTokensFromStoredUsage`）：同文件 2033 行附近。
6. `node:sqlite` 只读并发探针：本机实测 2026-11-12，见 `.tmp/probe-usage.mjs` / `.tmp/probe-wal.mjs`。
