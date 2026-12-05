import assert from "node:assert/strict";
import test from "node:test";
import { FEISHU_SYSTEM_PROMPT_APPEND } from "../src/adapters/pi/feishu-system-prompt.ts";

// 桥接只把 feishu_ask（以及 ctx.ui.select / input / confirm）渲染成飞书卡片；
// 自绘对话框的问卷扩展走 ctx.ui.custom()，桥接里是 no-op，提示词不能推荐它们。
test("feishu system prompt points at feishu_ask, not at a tool it cannot render", () => {
  assert.match(FEISHU_SYSTEM_PROMPT_APPEND, /call `feishu_ask`/);
  assert.match(FEISHU_SYSTEM_PROMPT_APPEND, /Prefer `feishu_ask` even when another question tool is available/);
  assert.doesNotMatch(FEISHU_SYSTEM_PROMPT_APPEND, /call `ask_user_question` if it is available/);
  assert.doesNotMatch(FEISHU_SYSTEM_PROMPT_APPEND, /both render clickable Feishu card buttons/);
});

test("feishu system prompt keeps the reply rules", () => {
  assert.match(FEISHU_SYSTEM_PROMPT_APPEND, /Keep answers concise/);
  assert.match(FEISHU_SYSTEM_PROMPT_APPEND, /Do not use markdown tables/);
  assert.match(FEISHU_SYSTEM_PROMPT_APPEND, /!\[caption\]\(\/absolute\/path\/to\/file\.png\)/);
  assert.match(FEISHU_SYSTEM_PROMPT_APPEND, /Never type options as plain text/);
  assert.match(FEISHU_SYSTEM_PROMPT_APPEND, /ctx\.ui\.select \/ input \/ confirm/);
});
