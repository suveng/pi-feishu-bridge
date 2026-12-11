# 会议机器人（/meeting）Phase-0 能力核验报告

> 候选 ⑦（owner 已批准）。核验时间 2026-12-11。依据：open.feishu.cn 官方文档 +
> `@larksuiteoapi/node-sdk@1.74.0` 类型 + 一次**只读**实测探针（GET，无入会/发消息写操作）。
> 结论先行：**入会/离会/会中消息处于「灰度/内测」**，本租户当前**未开通 vc 权限**
> （实测 99991672，属普通缺权限，尚未到灰度白名单层）。事件订阅与 realtime WS
> **对新接入不可用**，MVP 一律走「主动入会 + 接口轮询」，不建在订阅/WS 上。

## 一、判定表（verdict table）

| 能力 / API | 鉴权 | 所需 scope | 应用类型 | 开放状态 | 实测/文档证据 | MVP 取舍 |
|---|---|---|---|---|---|---|
| 加入会议 `POST /vc/v1/bots/join` | **TAT**（指南 §6.3 明确入离会用应用身份） | `vc:meeting.bot.join:write`（加入、离开会议） | 仅自建 | **灰度/内测**；会议侧需主持人开「AI 总结」+「允许智能体加入会议」；客户端 ≥7.68 | SDK 注「目前智能体入离会能力灰度中」；lark-cli skill「内测中，仅少数用户可用」，`20017/ErrNotInGray`=未进灰度 | 实现，但**能力门 fail-closed**：缺权限→去授权卡；灰度/会议侧未开→申请指引卡 |
| 离开会议 `POST /vc/v1/bots/leave` | **TAT** | `vc:meeting.bot.join:write` | 仅自建 | 同上灰度 | 错误码 121103/121108/121110 | 实现，同上 fail-closed |
| 发送会中消息 `POST /vc/v1/bots/message` | **TAT**（bot 须已在会） | `vc:meeting.message:write`（发送会中消息和表情） | 仅自建 | 随入会灰度；bot 不在会→失败 | 文档「智能体需已加入目标会议」；lark-cli scope 表 | 实现，同上 fail-closed |
| 会议事件列表 `GET /vc/v1/bots/events` | TAT（bot 在会）或 UAT（用户在会） | TAT:`vc:meeting.bot.join:write` / UAT:`vc:meeting.meetingevent:read`（任一） | 自建+商店 | 可用（轮询）；**事件订阅已暂缓对三方增量开放** | 指南「vc.bot.meeting_invited/ended/activity_v1 已暂缓对三方增量接入开放」；错误码 120002/120004 | 实现（轮询，page_token 游标） |
| 用户活跃会议 `GET /vc/v1/bots/user_active_meeting` | TAT（必传 user_id）或 UAT | 同上二者任一 | 自建+商店 | 可用；会议侧未开→121009 | **实测 TAT→99991672**（缺 `vc:meeting.meetingevent:read`/`vc:meeting.bot.join:write`），端点可达 | 实现；缺权限时 /status 回落 bot 本地状态 |
| 实时 WS 地址 `GET /vc/v1/bots/realtime_endpoint` | — | — | — | **文档页 404（文档不存在）**，未公开 | SDK 有 `realtimeEndpoint`，但 open.feishu.cn 对应文档页返回「文档不存在」 | **不建在其上**（未公开/灰度） |
| 事件订阅 `vc.bot.meeting_invited_v1` 等 | — | `vc:meeting.bot.join:write` | 仅自建 | **已暂缓对三方增量接入开放**（存量不受影响） | 指南 §1.2 + 邀请事件文档「灰度开放阶段…联系技术支持」 | **不实现订阅**；MVP 用主动入会+轮询 |

### 实测探针（只读，无写操作）
- 应用 `cli_ab8bc8a91e785bb6`（vkk 工作区实例），TAT 调 `vc.bot.userActiveMeeting`：
  返回 **`code=99991672` Access denied**，msg 点名缺
  `[vc:meeting.meetingevent:read, vc:meeting.bot.join:write]`，并给出开通深链：
  `https://open.feishu.cn/app/cli_ab8bc8a91e785bb6/auth?q=vc:meeting.meetingevent:read,vc:meeting.bot.join:write&op_from=openapi&token_type=tenant`
- 判读：端点可达、走到权限校验层 → **当前阻塞是「普通缺 scope」，不是灰度白名单（20017）**。
  开通 scope 后是否仍被灰度拦（20017/ErrNotInGray）需开通后复测；故 MVP 对两类错误分别给指引。

## 二、申请开通指引（exact links）

1. **开通应用身份权限**（开发者后台 → 开发配置 → 权限管理 → 开通权限，搜「加入、离开会议」切到**应用身份**）：
   - `vc:meeting.bot.join:write`（入离会 + 应用身份查活跃会议/事件）
   - `vc:meeting.message:write`（会中发消息/表情）
   - 去授权深链（本应用）：`https://open.feishu.cn/app/cli_ab8bc8a91e785bb6/auth?q=vc:meeting.bot.join:write&token_type=tenant`
   - 通用深链格式：`https://open.feishu.cn/app/{appId}/auth?q={scope}&type=scope&token_type=tenant`
   - 权限变更后**创建并发布新版本**才生效；数据范围选「按条件筛选：会议的归属者 包含 与应用的可用范围一致」。
2. **灰度/内测白名单**（若开通 scope 后仍 `20017/ErrNotInGray` 或「该智能体暂时无法加入会议」）：
   - 早鸟群（lark-cli 官方指引）：`https://go.larkoffice.com/join-chat/2f4nb0e1-fe00-4f67-bed7-25beaf533fbd`
   - 或联系飞书技术支持：`https://applink.feishu.cn/TLJpeNdW`
3. **会议侧开关**（每场会议，主持人操作）：开启 **AI 总结** → **安全** → 勾选 **允许智能体加入会议**；客户端 ≥7.68。
   - 对应错误码：join 121016 / leave 121108 / events 120002 / active 121009。

### 文档链接
- 智能体入会使用指南：https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/bot/user-guide/agent-meeting-user-guide
- 加入会议：https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/bot/join
- 离开会议：https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/bot/leave
- 发送会中消息：https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/bot/message
- 获取会议事件列表：https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/bot/events
- 获取用户活跃会议列表：https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/bot/user_active_meeting
- lark-vc-agent skill（内测/早鸟群指引）：https://github.com/larksuite/cli/blob/HEAD/skills/lark-vc-agent/SKILL.md

## 三、会议纪要 / 录制订阅路径（仅记录，不实现）

- **录制**：`vc.meetingRecording.start/stop/setPermission/get`（开始/停止/授权/获取录制文件）；
  事件订阅 `vc.recording.subscription/unsubscription`（`event_type`：`vc.meeting.recording_started_v1` /
  `vc.meeting.recording_ended_v1` / `vc.meeting.recording_ready_v1`）。
  文档：https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/meeting-recording/get 、
  https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/recording/subscription
- **纪要（三合一 note）**：`vc.note.subscription/unsubscription`（订阅纪要变更事件）、`vc.note.get`、
  `vc.note.unifiedNoteTranscript`（原始转写）。
  文档：https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/note/subscription
- 这些订阅同样受「事件订阅暂缓对三方增量开放」影响；后续若接入，优先轮询 `vc.note.get` / `meetingRecording.get`。

## 四、GATE 结论

- **不建在不可用能力上**：事件订阅（对新接入暂缓）、realtime WS（文档未公开）→ MVP 不用。
- **join/leave/say/events/active**：文档+SDK 齐备、端点可达，但需 owner 先开通 scope（可能再进灰度白名单）。
  MVP 实现完整命令面 + 状态落盘 + 卡片，**所有 vc 调用能力门 fail-closed**：
  缺权限→去授权深链卡；灰度/会议侧未开→申请指引卡；绝不假装成功、不静默重试。
- 在 owner 完成开通前，/meeting 各命令回「能力未开通」指引卡（这本身即「能用的部分」）；
  开通后同一套命令即可真实入会/旁听/发言。