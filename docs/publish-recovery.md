# 发布失败恢复（publish.yml）

> 背景：2026-12-11 npm 的 provenance 透明日志故障（`TLOG_CREATE_ENTRY_ERROR` 500），v0.8.64 手动重跑 5 次才发出去。
> 根因之一是 **npm provenance 不可幂等**（[npm/cli#10078](https://github.com/npm/cli/issues/10078)，仍 open）：
> Sigstore/Rekor 可能已提交 tlog entry，重试却拿到 409 "an equivalent entry already exists"，
> 而 sigstore 硬编码 `fetchOnConflict:false`，npm 无法复用已有 entry —— 唯一恢复路径是换版本号。

`publish.yml` 的 publish 步骤现在内置「重试 + 幂等 + 明确死因」，目标：**失败后重跑一次，要么发出去，要么明确告诉你为什么发不出去。**

## 行为约定

| 情况 | 行为 |
| --- | --- |
| 版本已在 registry（重跑已成功的发布 / 重新 dispatch 已发过的 tag） | 发布前 `npm view <pkg>@<version>` 命中 → 直接绿，跳过 publish |
| publish 报错但版本实际已发出去（响应丢失等） | 每次失败后复查 registry，查得到 → 绿 |
| `E403` / `EPUBLISHCONFLICT` "cannot publish over previously published version" | 视为成功（registry 边缘缓存可能让 `npm view` 短暂 404，冲突报错本身即权威证据） |
| 5xx / `TLOG_CREATE_ENTRY_ERROR` / 网络、超时类错误 | 退避重试：共 3 次尝试，间隔 15s、45s |
| 409 "an equivalent entry already exists"（tlog 冲突） | **立即红**，日志明确提示：该版本 tlog entry 已存在，同一版本号无法再带 provenance 发布，必须 bump 版本重新打 tag。不重试、不自动 bump |
| 其余错误（鉴权 403、4xx 等） | 立即红并附日志末尾 30 行，重跑前需人工处理 |

发布语义不变：仍是 OIDC Trusted Publishing（`id-token: write`）、`npm publish --provenance --access public`，tag push 触发路径不变。

## 恢复操作（tag 已推上去、发布红了）

1. 打开 Actions → `publish` → **Run workflow**。
2. 两种等价方式任选：
   - "Use workflow from" 直接选那个已有 tag（如 `v0.8.64`）；
   - 或选 `main`，在 **ref** 输入框填 `v0.8.64`。
3. 跑完看结果：
   - **绿**：已发布（或本来就已发布，幂等跳过）。按 AGENTS.md 的「成功征兆」三条验收。
   - **红且日志含 "tlog entry 已存在 / equivalent entry already exists"**：这个版本号救不回来了，
     bump `package.json` 版本 → 提交 → 打新 tag 推送（标准三步见 AGENTS.md）。
   - **红且是其它错误**：按日志末尾处理（常见：Trusted Publisher 配置不匹配 → 403，去 npmjs.com 重配）。

同一个发布目标 ref 有 concurrency 串行保护：手动 dispatch 指定 tag 与直接推该 tag 不会并发互踩。

## 本地 dry-run（不真发布）

publish 步骤的 bash 可用假 npm 桩本地演练；退避秒数支持环境变量覆盖：

```bash
PUBLISH_BACKOFF_SECONDS="0 0" bash publish-step.sh   # 脚本内 npm 换成 PATH 上的桩
```
