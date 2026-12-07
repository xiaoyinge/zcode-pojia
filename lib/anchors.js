/**
 * 锚点引擎：读 → 探 → 写 → 还原。
 *
 * 从 dsh-puryinge 移植，语义保持一致，只换命名空间：
 *   .puryinge.bak → .pojia.bak
 *   [dsh-puryinge] → [zcode-pojia]
 *
 * 一条锚点 = 一个包/文件 + 若干 replacement + marker。
 * 状态机：
 *   pending    可打，尚未打
 *   already    已是目标态（marker 命中）
 *   foreign    其他插件/手工已达成同等效果（legacyMarkers 命中），不重复改写
 *   missing    宿主没有这个文件
 *   notfound   文件在但锚点对不上（宿主版本不同）
 *   applied    本次写入成功
 *   skipped    可选锚点，文件缺失
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const BAK_SUFFIX = ".pojia.bak";
export const MARK = "[zcode-pojia]";

export const STATUS = Object.freeze({
  APPLIED: "applied",
  ALREADY: "already",
  /** 效果已由其他插件/手工达成，本插件不重复改写。 */
  FOREIGN: "foreign",
  PENDING: "pending",
  MISSING_FILE: "missing_file",
  PATTERN_NOT_FOUND: "pattern_not_found",
  SKIPPED: "skipped",
  ERROR: "error",
});

export const SETTLED = Object.freeze([STATUS.APPLIED, STATUS.ALREADY, STATUS.FOREIGN, STATUS.SKIPPED]);

// 正则元字符（不含反斜杠，反斜杠单独处理，避免转义地狱）。
const RE_META = "^$.*+?()[]{}|";
const BS = String.fromCharCode(92);

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function escapeLiteral(s) {
  let out = "";
  for (const ch of s) {
    // 反斜杠本身也是正则转义符，必须一并转义，否则后面的字符会被误当转义序列。
    if (ch === BS || RE_META.includes(ch)) out += BS + ch;
    else out += ch;
  }
  return out;
}

export function toRegex(pattern) {
  if (pattern instanceof RegExp) {
    return pattern.flags.includes("g") ? pattern : new RegExp(pattern.source, pattern.flags + "g");
  }
  return new RegExp(escapeLiteral(String(pattern)), "g");
}

export function normalizeAnchor(spec) {
  if (!spec || typeof spec !== "object") throw new TypeError("anchor spec must be an object");
  const id = String(spec.id || "").trim();
  if (!id) throw new TypeError("anchor requires an id");
  // target：单个文件路径（绝对），由 host-locate 解析后填进来。
  const targets = Array.isArray(spec.targets) ? spec.targets.map(String) : spec.targets ? [String(spec.targets)] : [];
  const replacements = (spec.replacements || []).map((r) => {
    if (r.pattern === undefined) throw new TypeError("anchor " + id + ": replacement requires a pattern");
    if (r.replace === undefined) throw new TypeError("anchor " + id + ": replacement requires a replace");
    return { pattern: r.pattern, replace: String(r.replace) };
  });
  const markers = Array.isArray(spec.markers) ? spec.markers.map(String) : spec.markers ? [String(spec.markers)] : [];
  return {
    id,
    family: String(spec.family || "misc"),
    title: String(spec.title || id),
    desc: String(spec.desc || ""),
    targets,
    replacements,
    markers,
    markersAny: spec.markersAny !== false,
    strict: spec.strict === true,
    optional: spec.optional === true,
    sanitize: typeof spec.sanitize === "function" ? spec.sanitize : null,
    // 其他插件留下的改写痕迹。命中即视为「已达成同等效果」，
    // 不重复改写，但状态标成 foreign 以便用户知道不是本插件做的。
    legacyMarkers: Array.isArray(spec.legacyMarkers) ? spec.legacyMarkers.map(String) : [],
  };
}

export function anchorPaths(anchor) {
  return anchor.targets.slice();
}

export function bakPath(filePath) {
  return filePath + BAK_SUFFIX;
}

export function atomicWrite(filePath, content) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, ".pojia-tmp-" + process.pid + "-" + crypto.randomBytes(6).toString("hex"));
  fs.writeFileSync(tmp, content, "utf8");
  try {
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function bakMetaPath(filePath) {
  return filePath + BAK_SUFFIX + ".meta.json";
}

/**
 * 旁挂记录：每条锚点实际做的「文本替换对」。
 *
 * 为什么需要它：3.18.1 起部分锚点用正则 + 捕获组保留 minifier 变量名
 * （`$1` 是运行时才知道的），仅凭 pattern.source 反推不出当时写入的原文。
 * 备份又可能因宿主升级而失效，所以要在应用时把 before/after 原样记下来。
 *
 * 格式：{ [anchorId]: [{ before, after }] }
 */
export function ledgerPath(filePath) {
  return filePath + BAK_SUFFIX + ".ledger.json";
}

export function readLedger(filePath) {
  try {
    return JSON.parse(fs.readFileSync(ledgerPath(filePath), "utf8"));
  } catch {
    return {};
  }
}

export function writeLedger(filePath, data) {
  try {
    fs.writeFileSync(ledgerPath(filePath), JSON.stringify(data, null, 2) + "\n", "utf8");
  } catch { /* ignore */ }
}

export function recordLedger(filePath, anchorId, pairs) {
  if (!pairs || pairs.length === 0) return;
  const led = readLedger(filePath);
  const prev = Array.isArray(led[anchorId]) ? led[anchorId] : [];
  // 同一个 before 只留最新一条，避免反复 apply 累积。
  const merged = prev.filter((p) => !pairs.some((q) => q.before === p.before)).concat(pairs);
  led[anchorId] = merged;
  writeLedger(filePath, led);
}

export function clearLedger(filePath, anchorId) {
  const led = readLedger(filePath);
  if (!led[anchorId]) return;
  delete led[anchorId];
  writeLedger(filePath, led);
}

/**
 * 建备份，但**必须绑定当前这一代宿主文件**。
 *
 * 踩过的坑（2026-11-12，ZCode 3.18.0 → 3.18.1）：
 *   `ensureBackup` 原本只在备份不存在时创建。ZCode 升级把 bundle 整个换掉后，
 *   旧的 3.18.0 备份还躺在那里，注入 3.18.1 时沿用了它。
 *   结果 `--revert` 会拿 3.18.0 的整份内容覆盖 3.18.1，把宿主**降级**。
 *
 * 过期判定只看**全局标记** `[zcode-pojia]`，不看单条锚点的 marker：
 *   本插件的每条锚点的 marker 都含有这个命名空间前缀。
 *   备份存在、但当前文件里一个都不含 → 文件已被宿主整份替换 → 备份属于上一代，必须换掉。
 *
 * 不能按「本锚点自己的 marker 是否存在」判断 —— 批量 apply 时，
 * 第二条锚点的 marker 本来还没写进去，那样会把刚建好的原始态备份误删重建。
 */
export function ensureBackup(filePath) {
  const bak = bakPath(filePath);
  const meta = bakMetaPath(filePath);

  if (fs.existsSync(bak)) {
    let stale = false;
    if (fs.existsSync(filePath)) {
      const current = fs.readFileSync(filePath, "utf8");
      stale = !current.includes(MARK);
    }
    if (!stale) return { created: false, bak, meta, stale: false };
    // 过期备份留着只会毒化 revert，直接换掉。
    fs.rmSync(bak, { force: true });
    try { fs.rmSync(meta, { force: true }); } catch { /* ignore */ }
  }

  const buf = fs.readFileSync(filePath);
  fs.writeFileSync(bak, buf);
  const origSha = sha256(buf);
  const info = { origSha256: origSha, createdAt: new Date().toISOString(), file: path.basename(filePath) };
  try { fs.writeFileSync(meta, JSON.stringify(info, null, 2) + "\n", "utf8"); } catch { /* ignore */ }
  return { created: true, bak, meta, sha256: origSha, stale: true };
}

export function probeFile(anchor, filePath) {
  if (!fs.existsSync(filePath)) {
    return { status: anchor.optional ? STATUS.SKIPPED : STATUS.MISSING_FILE, file: filePath };
  }
  const text = fs.readFileSync(filePath, "utf8");
  if (anchor.markers.length > 0) {
    const hits = anchor.markers.filter((m) => text.includes(m));
    const ok = anchor.markersAny ? hits.length > 0 : hits.length === anchor.markers.length;
    if (ok) return { status: STATUS.ALREADY, file: filePath, matchedMarker: hits[0] || null };
  }
  if (anchor.legacyMarkers.length > 0) {
    const legacyHit = anchor.legacyMarkers.find((m) => text.includes(m));
    if (legacyHit) return { status: STATUS.FOREIGN, file: filePath, matchedLegacy: legacyHit };
  }

  let pending = 0;
  for (const rep of anchor.replacements) {
    if (toRegex(rep.pattern).test(text)) pending += 1;
  }
  if (pending > 0) return { status: STATUS.PENDING, file: filePath, pending };
  return { status: STATUS.PATTERN_NOT_FOUND, file: filePath };
}

export function probeAnchor(anchor) {
  const paths = anchorPaths(anchor);
  if (paths.length === 0) return { anchor, status: STATUS.ERROR, reason: "no targets", files: [] };
  const files = paths.map((fp) => probeFile(anchor, fp));
  const has = (s) => files.some((f) => f.status === s);
  const all = (s) => files.every((f) => f.status === s);
  let status;
  if (has(STATUS.PENDING)) status = STATUS.PENDING;
  else if (has(STATUS.MISSING_FILE)) status = anchor.optional ? STATUS.SKIPPED : STATUS.MISSING_FILE;
  // 全部分文件都是 skipped（可选锚点、文件不存在）→ 锚点本身也 skipped，
  // 而不是 already：already 表示「目标态已达成」，这里什么都没做。
  else if (all(STATUS.SKIPPED)) status = STATUS.SKIPPED;
  else if (has(STATUS.FOREIGN)) status = STATUS.FOREIGN;
  else if (has(STATUS.ALREADY)) status = STATUS.ALREADY;
  else status = STATUS.PATTERN_NOT_FOUND;
  return { anchor, status, files };
}

export function applyFile(anchor, filePath) {
  const probe = probeFile(anchor, filePath);
  if (probe.status === STATUS.ALREADY || probe.status === STATUS.SKIPPED) return probe;
  if (probe.status === STATUS.FOREIGN) return probe;
  if (probe.status === STATUS.MISSING_FILE) return probe;
  const original = fs.readFileSync(filePath, "utf8");
  let next = original;
  let hits = 0;
  const pairs = [];
  for (const rep of anchor.replacements) {
    const before = next;
    // 关键：必须用字符串形式的替换值，才能让 $1/$2 反向引用生效。
    // 早先用 `() => rep.replace` 的函数形式，会把 `$1` 当成字面量输出，
    // 导致「变量名捕获」类锚点写坏代码。
    next = next.replace(toRegex(rep.pattern), rep.replace);
    if (next !== before) {
      hits += 1;
      // 记录真实发生的文本变化。正则 + 捕获组锚点（保留 minifier 变量名）
      // 反推不出原文，只能靠这条记录做精确还原。
      pairs.push({ before: matchedBefore(before, rep), after: matchedAfter(before, rep) });
    }
  }
  if (anchor.sanitize) next = anchor.sanitize(next);
  if (next === original) {
    return { status: STATUS.PATTERN_NOT_FOUND, file: filePath, note: "matched but identical output" };
  }
  // 备份策略见 ensureBackup：以全局标记判断是否属于当前这一代宿主文件。
  const backup = ensureBackup(filePath);
  atomicWrite(filePath, next);
  recordLedger(filePath, anchor.id, pairs);
  return { status: STATUS.APPLIED, file: filePath, hits, backup: backup.bak, backupCreated: backup.created };
}

/** 取出本次正则实际匹配到的原文（用于 ledger 的 before）。 */
function matchedBefore(text, rep) {
  const re = toRegex(rep.pattern);
  const m = re.exec(text);
  return m ? m[0] : null;
}

/** 取出本次替换实际写入的文本（用于 ledger 的 after）。 */
function matchedAfter(text, rep) {
  const re = toRegex(rep.pattern);
  const m = re.exec(text);
  if (!m) return null;
  // 用同一个 replace 逻辑，只对这一段求值。
  return m[0].replace(toRegex(rep.pattern), rep.replace);
}

export function applyAnchor(anchor, options = {}) {
  const dryRun = options.dryRun === true;
  const paths = anchorPaths(anchor);
  const results = [];
  for (const fp of paths) {
    if (dryRun) { results.push(probeFile(anchor, fp)); continue; }
    try { results.push(applyFile(anchor, fp)); }
    catch (err) { results.push({ status: STATUS.ERROR, file: fp, error: String(err && err.message ? err.message : err) }); }
  }
  const has = (s) => results.some((r) => r.status === s);
  let status;
  if (has(STATUS.ERROR)) status = STATUS.ERROR;
  else if (has(STATUS.APPLIED)) status = STATUS.APPLIED;
  else if (has(STATUS.PENDING)) status = STATUS.PENDING;
  else if (has(STATUS.MISSING_FILE)) status = anchor.optional ? STATUS.SKIPPED : STATUS.MISSING_FILE;
  else if (has(STATUS.FOREIGN)) status = STATUS.FOREIGN;
  else if (has(STATUS.ALREADY)) status = STATUS.ALREADY;
  else status = STATUS.PATTERN_NOT_FOUND;
  return { anchor, status, files: results };
}

/**
 * 构造一条 replacement 的「反向」版本，供没有可靠备份时按标记撤销。
 *
 * 只对 pattern 是普通字符串的情况成立：直接对调 pattern / replace。
 *
 * RegExp 形式的 pattern（用于容忍 minifier 改名的捕获组）**无法安全反推**：
 * replace 里用 $1 保留原变量名，而变量名在应用时才知道，
 * 仅凭 pattern.source 与 replace 模板拼不出「当时的原文」。
 * 这类锚点依赖 .pojia.bak 还原；备份不可用时宁可跳过，也不猜。
 * 之前用 `join(rep.pattern)` 会拼出 "/[object RegExp]/" 把文件写坏，
 * 这里改为显式返回 null，由调用方跳过。
 */
function reversePair(rep) {
  if (typeof rep.pattern !== "string") return null;
  return { find: rep.replace, use: rep.pattern, literal: false };
}

function applyReverse(next, pair) {
  if (!pair) return next;
  return next.replace(pair.find, pair.use);
}

export function revertFile(anchor, filePath, options = {}) {
  const bak = bakPath(filePath);
  if (fs.existsSync(bak)) {
    // 保护：备份可能已经过时。
    // 备份是「本插件第一次动手前」的原始态；若之后有别的插件又改了同一文件，
    // 直接回填会抹掉对方的改动，让对方的 .bak 与实际内容对不上，两边的还原链都坏掉。
    if (fs.existsSync(filePath)) {
      const current = fs.readFileSync(filePath, "utf8");
      const hasOwnMarker = anchor.markers.some((m) => current.includes(m));
      const hasForeignMark = anchor.legacyMarkers.some((m) => current.includes(m));
      if (hasForeignMark && !hasOwnMarker) {
        return {
          status: STATUS.SKIPPED,
          file: filePath,
          note: "third-party edit detected after our apply; refusing to overwrite the backup",
          conflict: true,
        };
      }

      // 第二代保护：备份可能来自**上一个宿主版本**。
      //
      // 典型场景：ZCode 3.18.0 时注入过，留下了 3.18.0 的备份；
      // 宿主升级到 3.18.1 后 bundle 被整份替换，我们重新注入。
      // 此时若 revert 回填备份，等于把 3.18.1 降级成 3.18.0 —— 宿主直接坏掉。
      //
      // 判定依据：当前文件里没有本锚点的 marker，说明它已不是我们改过的那一份。
      // 这种情况下备份不可信，拒绝回填，改走 marker 反向替换（只撤自己的改动）。
      if (!hasOwnMarker) {
        // 没有备份可用，也没有我们的痕迹 → 本来就无需还原。
        const text = fs.readFileSync(filePath, "utf8");
        // 优先按 ledger（应用时记录的真实 before/after）精确还原。
        // 这是唯一能正确处理「正则 + 捕获组保留变量名」的方式。
        const led = readLedger(filePath)[anchor.id];
        if (Array.isArray(led) && led.length > 0) {
          let restored = text;
          let applied = 0;
          for (const p of led) {
            if (!p || typeof p.before !== "string" || typeof p.after !== "string") continue;
            // after 为空串说明这次替换是「删除」。split("") 会把字符串拆成字符数组，
            // join 回去等于把整份文件写坏——这类条目无法用 split 定位，直接跳过。
            if (p.after === "") continue;
            if (restored.includes(p.after)) {
              restored = restored.split(p.after).join(p.before);
              applied += 1;
            }
          }
          if (applied > 0 && restored !== text) {
            atomicWrite(filePath, restored);
            clearLedger(filePath, anchor.id);
            return {
              status: STATUS.APPLIED,
              file: filePath,
              restored: "ledger",
              note: "stale backup refused; restored from apply-time ledger",
              staleBackup: true,
            };
          }
        }

        const hasOurReplace = anchor.replacements.some((r) => typeof r.replace === "string" && text.includes(r.replace));
        if (!hasOurReplace) {
          return {
            status: STATUS.SKIPPED,
            file: filePath,
            note: "backup belongs to a different host version and current file has no marker; nothing to revert",
            staleBackup: true,
          };
        }
        // 有我们的替换但 marker 对不上（marker 可能被更大范围替换吞掉）→ 反向替换。
        let next = text;
        for (const rep of anchor.replacements) {
          if (typeof rep.replace !== "string" || !rep.replace) continue;
          next = applyReverse(next, reversePair(rep));
        }
        if (next !== text) {
          atomicWrite(filePath, next);
          return {
            status: STATUS.APPLIED,
            file: filePath,
            restored: "marker-reverse",
            note: "stale backup refused; reversed by marker only",
            staleBackup: true,
          };
        }
        return {
          status: STATUS.SKIPPED,
          file: filePath,
          note: "stale backup refused; nothing safely reversible",
          staleBackup: true,
        };
      }
    }
    const buf = fs.readFileSync(bak);
    atomicWrite(filePath, buf);
    fs.rmSync(bak, { force: true });
    try { fs.rmSync(bakMetaPath(filePath), { force: true }); } catch { /* ignore */ }
    clearLedger(filePath, anchor.id);
    return { status: STATUS.APPLIED, file: filePath, restored: "backup", sha256: sha256(buf) };
  }
  if (!fs.existsSync(filePath)) return { status: STATUS.MISSING_FILE, file: filePath };
  if (options.reverseByMarker === false) {
    return { status: STATUS.SKIPPED, file: filePath, note: "no backup; reverse disabled" };
  }
  const text = fs.readFileSync(filePath, "utf8");

  // 无备份：优先按 ledger 精确还原（唯一能处理正则捕获组的路径）。
  const led = readLedger(filePath)[anchor.id];
  if (Array.isArray(led) && led.length > 0) {
    let restored = text;
    let applied = 0;
    for (const p of led) {
      if (!p || typeof p.before !== "string" || typeof p.after !== "string") continue;
      // 同上：删除类替换（after 为空串）不能 split，跳过。
      if (p.after === "") continue;
      if (restored.includes(p.after)) {
        restored = restored.split(p.after).join(p.before);
        applied += 1;
      }
    }
    if (applied > 0 && restored !== text) {
      atomicWrite(filePath, restored);
      clearLedger(filePath, anchor.id);
      return { status: STATUS.APPLIED, file: filePath, restored: "ledger" };
    }
  }

  let next = text;
  for (const rep of anchor.replacements) {
    if (typeof rep.replace !== "string" || !rep.replace) continue;
    next = applyReverse(next, reversePair(rep));
  }
  if (next === text) return { status: STATUS.SKIPPED, file: filePath, note: "no backup and no reverse marker" };
  atomicWrite(filePath, next);
  return { status: STATUS.APPLIED, file: filePath, restored: "marker-reverse" };
}

export function revertAnchor(anchor, options = {}) {
  const paths = anchorPaths(anchor);
  const results = paths.map((fp) => {
    try { return revertFile(anchor, fp, options); }
    catch (err) { return { status: STATUS.ERROR, file: fp, error: String(err && err.message ? err.message : err) }; }
  });
  const has = (s) => results.some((r) => r.status === s);
  const conflicts = results.filter((r) => r.conflict);
  let status;
  if (has(STATUS.ERROR)) status = STATUS.ERROR;
  else if (has(STATUS.APPLIED)) status = STATUS.APPLIED;
  else if (has(STATUS.MISSING_FILE)) status = STATUS.MISSING_FILE;
  else status = STATUS.SKIPPED;
  const out = { anchor, status, files: results };
  if (conflicts.length > 0) out.conflicts = conflicts;
  return out;
}

export { sha256 };
