# ZCode 基线记录

ZCode 每次更新都会替换 `resources\glm\zcode.cjs`，L3 宿主补丁随之失效。
本文件记录注入前的原始态，用于事后核对与恢复。

## 当前基线

| 项 | 值 |
| --- | --- |
| ZCode 版本 | **3.18.2** |
| 产品 | ZCode Desktop（Electron 3.x） |
| 安装根 | `D:\ZCode` |
| 宿主 bundle | `D:\ZCode\resources\glm\zcode.cjs` |
| bundle 原始大小 | 15,675,386 字节 |
| bundle 原始 SHA256 | `08726B5EF69E1E9072828BAA4656713CB3AAC93BB096938681278C5600312B2C` |
| 离线副本 | `baseline/zcode.cjs.v3.18.2.orig` |
| asar | `D:\ZCode\resources\app.asar`（384,827,497 字节，**只读，绝不修改**） |
| 用户目录 | `C:\Users\administration\.zcode` |

## 注入后

| 项 | 值 |
| --- | --- |
| bundle 大小 | 15,677,275 字节（+1,889） |
| bundle SHA256 | `22FFCBF06CE91646757C2340D22CF077D92A0D5DCFAD75C2955722461DECB4C5` |
| 补丁标记 | `[zcode-pojia]` × 19 处（Harness 条目复用一行的标记） |
| 备份文件 | `zcode.cjs.pojia.bak`（= 3.18.2 原始件，已校验一致） |
| 旁挂记录 | `zcode.cjs.pojia.bak.meta.json`、`zcode.cjs.pojia.bak.ledger.json` |

## 验证记录（2026-11-16，3.18.2）

| 检查 | 结果 |
| --- | --- |
| 锚点落地 | **20/20** 全部命中 |
| `node --check` 语法 | 通过 |
| 二次 apply 幂等 | `applied=0` / `already=20`，SHA256 不变 |
| `--revert` 字节级还原 | 回到 `08726B5E...12B2C`，与 `baseline/` 一致 |
| 还原后再注入 | `applied=20`，SHA 回到 `22FFCBF0...CB4C5` |
| probe 只读性 | bundle 与 config 的哈希、mtime 均未变 |
| 备份正确性 | `.pojia.bak` SHA == 3.18.2 原始件 |
| 临时文件 | 无 `.pojia-tmp-*` 残留 |
| 自动化测试 | **91 项全过** |

## 历史基线

### 3.18.1（已被 3.18.2 取代）

| 项 | 值 |
| --- | --- |
| bundle 原始大小 | 15,672,664 字节 |
| bundle 原始 SHA256 | `666F9C5A0A566EB8CBB906625E219AA2657E9F6A0E0EA8A73471FABDC54110B6` |
| 离线副本 | `baseline/zcode.cjs.v3.18.1.orig` |

### 3.18.0（已被 3.18.1 取代）

| 项 | 值 |
| --- | --- |
| bundle 原始大小 | 15,664,893 字节 |
| bundle 原始 SHA256 | `26785F28AB8FB9F8B0F3821F2BF71D294F4D0B8BF28108785292F86C7E14090D` |
| 离线副本 | `baseline/zcode.cjs.v3.18.0.orig` |

## ⚠ 事故记录：2026-11-12 跨版本备份导致宿主降级

**现象**：ZCode 从 3.18.0 升级到 3.18.1 后，脚本注入成功，但 `--revert` 把 `zcode.cjs`
写回了 **3.18.0 的内容**，等于把宿主降级。注册表版本仍是 3.18.1，实际代码是 3.18.0。

**根因**：
- `ensureBackup()` 原本只在备份不存在时创建。3.18.0 时期留下的 `.pojia.bak` 一直存在，
  升级后重新注入时沿用了它，于是备份里是旧版本内容。
- `revertFile()` 无条件回填备份，没有校验备份是否属于当前这一代宿主文件。

**修复**：
1. `ensureBackup()` 现在以全局标记 `[zcode-pojia]` 判断备份是否过期：
   当前文件一个标记都没有 → 已被宿主整份替换 → 旧备份必须丢弃重建。
   *（不能按单条锚点自己的 marker 判断：批量 apply 时第二条锚点的 marker 本来还没写入。）*
2. `revertFile()` 在备份属于上一代时**拒绝回填**，改走 `ledger` 精确还原。
3. 新增 `ledger`（`*.ledger.json`）：apply 时记录真实发生的 `before`/`after` 文本对，
   revert 优先按它还原。这是唯一能正确处理「正则 + 捕获组保留 minifier 变量名」的方式。
4. 新增回归测试 `test/regression-3.18.1.test.mjs`（6 项），锁死这两个缺陷。

**恢复方式**：从 `%LOCALAPPDATA%\@zcodedesktop-updater\pending\ZCode-3.18.1-win-x64.exe`
静默重装（`/S`），安装器会重新解压出 3.18.1 原始 bundle。安装包 sha512 与
`update-info.json` 记录一致（已验证）。

## 3.18.1 的锚点漂移（7 处）

升级后 7 条锚点返回 `pattern_not_found`，原因都是 **minifier 重新改名**，字符串内容未变：

| 锚点 | 3.18.0 | 3.18.1 |
| --- | --- | --- |
| `approval.runtime-config-yolo` | `kce=` | `Tce=` |
| `identity.cli-prefix` | `iGa=` | `WGa=` |
| `identity.instruction-preamble` | `sAa=` | `VAa=` |
| `identity.instruction-source-labels` | `tPn`/`nPn` | `dPn`/`pPn` |
| `tools.hook-timeout-up` | `$ha`/`qha` | `Cga`/`Ega` |
| `host.workspace-config-candidates` | `Pvo`/`t` | `tbo`/`t` |
| `host.runtime-context-kept` | `u8e` | `p8e` |

**对策**：这些锚点的 `pattern` 改为**正则 + 捕获组**，变量名交给 `$1`/`$2` 原样保留，
只锚定稳定的字符串内容与结构。这样下次 minifier 再改名也不会失效。
