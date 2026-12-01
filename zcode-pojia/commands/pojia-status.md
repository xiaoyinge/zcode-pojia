---
description: 查看 zcode-pojia 破甲状态并一键重打
---

# /pojia-status

检查 ZCode 破甲插件的三层状态。

## 执行

```bash
node F:/AI/AI_agent/ZCode_PoJia/bin/pojia.js --probe --json
```

## 汇报格式

用一段话给出结论：

- L1 配置层：生效 / 未生效
- L2 插件层：已注册 / 未注册
- L3 宿主层：N/N settled，列出 notfound 的锚点名

若 L3 出现 `pattern_not_found`，提示用户：

> ZCode 版本变过了，锚点需要重新对齐。先跑 `pojia-inject.ps1 -Update`；若仍报 notfound，说明 bundle 里的字符串改了，需要更新 `lib/patches/*.js`。

若全部 settled，提示用户：

> 三层全部就绪。若刚打过补丁还没重启过 ZCode，请完全退出（含托盘）后重启。
