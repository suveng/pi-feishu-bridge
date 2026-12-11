# /compact（飞书侧 Pi 原生压缩）与「自动压缩好像会失败」调查

日期：2026-12-11 ｜ 分支：`suveng/feat-feishu-compact` ｜ 关联实现：`src/feishu/message-commands.ts`、`src/adapters/pi/PiConversationRuntime.ts`、`src/feishu/compact-cards.ts`

## 一、实现口径（本 PR）

- `/compact [可选的压缩重点]` 走 **Pi 自己的 `AgentSession.compact(customInstructions?)`**（`/compact` 与 RPC 的官方手动入口），不是桥接自拼摘要+轮换。桥接扩展跑在 pi 进程内，`PiConversationRuntime` 持有活会话，直接调用即真实 pi 压缩。
- 门（fail-closed，与 /search、/meeting 同口径）：仅私聊；发送者身份缺失拒绝；会话 key 必须等于 `p2p:<发送者>`（owner 门，只压本人会话）。三门均有必红自检（拆门 → TC-COMPACT-03/04/05 变红，已逐一验证）。
- **在跑轮的处理：拒绝（busy），不静默打断。** 理由：pi 的 `compact()` 会先 `abort()` 当前 agent 操作且**永不续跑**被打断的轮次；桥接侧那张流式回复卡会失去答案，用户正在等的产出被静默丢掉。拒绝并指引「先 /stop 再 /compact」与既有 /resume、/thinking 的 busy 拒绝同口径，代价最小、最不意外。压缩请求还按会话队列串行（`previousTurn`），入队后复查 busy，绝不与 prompt 轮并发。
- 回执：成功卡带 `tokensBefore → estimatedTokensAfter`（与 /status 同口径缩写）+「完整历史保留、仅模型上下文变短」；失败卡带**具体原因**（provider 报错原样、版本不支持等）；busy/无会话/无可压缩回可读文本。空闲时先发「⏳ 正在压缩…」进度预告。
- 多会话隔离：只压 `conversationKey(msg)` 对应的那一个会话；压缩后更新会话文件 stat，避免下一条消息误判外部修改而热重载。

## 二、为什么自动压缩「好像会失败」——证据

### 证据 1：网关按**字节**限流，声明的 token 窗口根本挡不住（主因）

会话：`~/.pi/agent/sessions/--Users-suwenguang-doger-design--/2026-12-04T02-16-39-151Z_01a23ed6….jsonl`（cwd `/Users/suwenguang/doger/design`，模型 `devpilot/deepseek-v4-1-flash`，文件 13.4MB，含 **11 张 PNG**）。时间线（UTC）：

| 时刻 | 事件 |
|---|---|
| 06:09:11 | 最后一次成功响应，usage `totalTokens=95,949` |
| 06:09:37 / 06:09:50 | assistant `stopReason=error`：**`413 Payload is too large, the max ContentLength is 10485760.`** |
| 06:10:28 | pi 溢出恢复触发压缩：compaction 条目 `tokensBefore=97,105` |
| 06:11:05 / 06:11:11 | 压缩后 usage 降到 `49,535 / 49,651` |
| 06:11:14 | **再次 413**（同样报错）——压缩后仍超 10MB |

解读：
- `~/.pi/agent/models.json` 给 `deepseek-v4-1-flash` 声明 `contextWindow: 1,000,000`。阈值压缩条件是 `contextTokens > contextWindow − reserveTokens`（pi `compaction.js shouldCompact`，默认 reserve 16,384），即 **>983,616 tokens 才触发**。实际 ~96k tokens 就撞了网关 **10MB HTTP body 上限**——阈值压缩永远来不及 firing。
- pi 认得 413（`pi-ai/utils/overflow.js`：`/^413(?:\s|:|$)/` 视为溢出），所以溢出恢复压缩确实跑了（97,105 → ~49.5k tokens）。但**压缩按 token 切，网关按字节卡**：保留的近期窗口里的 base64 图片/大工具结果字节占比极高（每张图 ≤400KB → base64 ~533KB），token 砍半后 payload 仍 >10MB，于是重试再 413。这就是「压缩了也没用/好像会失败」的观感来源。

### 证据 2：压缩本身是一次 LLM 调用，provider 挂了就一起挂

2026-12-11 当天 `.orca-bots-gh` 多个会话（如 `2026-12-11T08-01-59-663Z_01a2641f….jsonl`）出现 3 次 `errorMessage: "Connection error.: read ECONNRESET"`（模型同为 `devpilot/deepseek-v4-1-flash`）。自动/手动压缩的总结请求走同一 provider， outage 期间必然失败——这不是压缩逻辑 bug，是上游不可用。本 PR 的失败卡会把这类报错原样 surfaced，不再裸一句「出错」。

### 证据 3：配置现状

- `~/.pi/agent/settings.json` **无 compaction 段** → 全默认：enabled、reserveTokens 16,384、keepRecentTokens 20,000（`DEFAULT_COMPACTION_SETTINGS` 已核对）。
- 澄清一个误传：旧调查会话里出现的 “maximum context length is 65536 tokens” 是**举例文本**（原文「比如…」），本机 sessions 里没有任何 errorMessage 真实含 65536；**不要**据此认定 provider 窗口是 65536。实测到的硬限制是网关 10MB body。

## 三、建议（均**未**擅自改动，供 owner 决策）

1. **修正声明窗口（user-wide `models.json`，需 owner 拍板）**：把 `devpilot/deepseek-v4-1-flash` 的 `"contextWindow": 1000000` 改为保守值（如 `131072`），让阈值压缩在文本型会话撞 10MB 之前先 firing。精确编辑即该字段一处。**局限**：字节型（多图）上下文在任何 token 阈值下都可能先撞 10MB，改窗口不是充分解。
2. **项目级 `compaction.modelOverrides`（本工作区 `.pi/settings.json`，不动全局）**：`modelOverrides` 只能调 `reserveTokens`/`keepRecentTokens`（已核对 `settings-manager.getCompactionTokenSetting`），**不能**改 contextWindow。调小 keepRecentTokens 能减少保留窗口里的图片/大结果，降低「压缩后仍 413」复发概率：
   ```json
   { "compaction": { "modelOverrides": { "devpilot/deepseek-v4-1-flash": { "keepRecentTokens": 8000 } } } }
   ```
   注意：窗口仍是 1M 时单独调大 reserveTokens 无意义（阈值仍远高于实际撞限点），须与第 1 条配合。
3. **结构性缺口（上游 pi）**：压缩按 token、网关按字节，二者不对齐。真正的解是 pi 侧字节感知压缩/图片裁剪（如压缩时丢弃旧图 base64）。建议给上游提 issue；本 PR 的手动 `/compact` 给了用户一个主动杠杆，但同样移不掉保留窗口里的图片——这是诚实的残余风险。

## 四、验证

- `npm run check`（tsc --noEmit）✅；`npm test` 948/948 ✅（含新增 test/compact.test.ts 19 例）。
- 必红自检：逐一拆掉私聊门/身份门/owner 门 → TC-COMPACT-03/04/05 各自变红，恢复后全绿。