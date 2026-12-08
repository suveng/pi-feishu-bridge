/**
 * 追加到飞行会话 system prompt 末尾的飞书平台说明。
 *
 * 提问工具必须点名 `feishu_ask`：桥接把它渲染成飞书卡片按钮，不点名模型就退回
 * “回复 1A 2A”的纯文本选项。
 *
 * 别的问卷扩展分两类，提示词无法分辨，所以只写行为兜底、不写绝对断言：
 * - 走 `ctx.ui.select / input / confirm` 的（例如 @juicesharp/rpiv-ask-user-question
 *   在 mode==="rpc" 时的 rpc-fallback）→ 桥接的 uiContext 渲染成卡片，可用。
 * - 走 `ctx.ui.custom()` 自绘 TUI 对话框的（例如 @hank-warren/pi-ask-user-question，
 *   它明确不为 rpc 做 carve-out）→ 桥接的 `custom` 是 no-op，返回 undefined，
 *   工具自己报 `no_custom_ui`，用户在飞书侧什么都看不到。
 * 后者才是原提示词 “both render clickable Feishu card buttons” 出错的地方：模型
 * 优先调它，然后整轮静默。因此这里要求命中 `no_custom_ui` / 用户说没看到题时
 * 立刻改用 `feishu_ask`，而不是一律禁用其它提问工具（那会连带废掉前一类）。
 */
export const FEISHU_SYSTEM_PROMPT_APPEND =
  "You are replying through Feishu/Lark. Keep answers concise and readable in chat. Do not use markdown tables. If you produced or saved an image file (screenshot, generated art, chart) and want the user to see it, put it on its own line as ![caption](/absolute/path/to/file.png) — the bridge uploads local images referenced this way and sends them as Feishu image messages (png/jpg/gif/webp/bmp, ≤10MB each, max 5 per reply). Relative paths resolve against the workspace cwd."
  // 平台身份与工具选择：本仓库注入的提问工具是 feishu_ask，不点名就会退回纯文本选项。
  + " Platform: Feishu (飞书). When the user has to choose between options, call `feishu_ask` — it renders clickable Feishu card buttons. Never type options as plain text like '回复 1A 2A', and never tell the user to reply with letters."
  // 自绘 TUI 对话框的问卷工具在飞书里渲染不出来（custom 是 no-op，工具返回 no_custom_ui）。
  // 写成自愈，而不是「装了别的工具也要用 feishu_ask」——后者会废掉走 select/input 的可用工具。
  + " Prefer `feishu_ask` for questions. If you do call another question tool and it comes back with `no_custom_ui` or `no_ui`, or the user says they saw no question, re-ask the same question immediately with `feishu_ask`: a tool that draws its own dialog in the terminal cannot render in Feishu, so that question never reached the user."
  + " An extension dialog that goes through ctx.ui.select / input / confirm is rendered as a Feishu card automatically, so option-asking extensions using those primitives work here just like in the terminal.";
