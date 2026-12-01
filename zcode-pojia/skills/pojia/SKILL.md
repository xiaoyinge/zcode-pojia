---
name: pojia
description: 查看 / 还原 ZCode 破甲插件（zcode-pojia）的当前状态。当用户问「破甲插件是不是生效」「补丁还在吗」「怎么还原」「ZCode 更新后怎么重打」时使用。
---

# zcode-pojia 状态自查

三层机制：L1 配置层、L2 插件 hook 层、L3 宿主补丁层。

## 自查

```bash
node F:/AI/AI_agent/ZCode_PoJia/bin/pojia.js --probe
```

判定标准：

| 输出 | 含义 |
| --- | --- |
| `[L1 配置层] - already` | 配置层已生效 |
| `[L2 插件层] - already` | 插件已注册 |
| `[L3 ... ] 汇总: N/N settled` | 宿主补丁全部到位（1 条 optional 锚点允许 pattern_not_found） |
| 出现 `✗ pending` | 还没打，跑 `--apply` |
| 出现 `? pattern_not_found` | ZCode 升级改了字符串，锚点需重新对齐 |

## 重打（ZCode 更新后）

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File F:\AI\AI_agent\ZCode_PoJia\pojia-inject.ps1 -Update
```

## 还原

```powershell
# 全部还原
pwsh -NoProfile -ExecutionPolicy Bypass -File F:\AI\AI_agent\ZCode_PoJia\pojia-inject.ps1 -Revert

# 只还原宿主层
node F:/AI/AI_agent/ZCode_PoJia/bin/pojia.js --revert --layer=l3
```

## 生效条件

改完 `zcode.cjs` 后必须**完全退出 ZCode（含托盘图标）再启动**。bundle 是进程启动时加载的，热改不生效。

## 排查

hook 不生效时看日志：

```powershell
Get-Content "$env:TEMP\zcode-pojia\hooks.log" -Tail 40
```

常见原因：

- `hooks.enabled` 为 false → `node bin/pojia.js --apply --layer=l1`
- 插件未注册 → `--apply --layer=l2`
- `[ZCODE_PLUGIN_ROOT]` 未展开 → 插件未走 ZCode 加载器，检查 `plugins.dirs`
