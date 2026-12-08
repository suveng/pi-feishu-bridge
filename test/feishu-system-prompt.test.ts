/**
 * 飞书 system prompt 追加段的契约测试。
 *
 * 这里钉的是**行为**，不是某一版文案：
 * - 提问场景先点名 feishu_ask（它一定渲染得出来）；
 * - 别的提问工具失败（no_custom_ui / 用户没看到题）时要立刻改用 feishu_ask，而不是静默死掉；
 * - 走 ctx.ui.select / input / confirm 的扩展对话框确实能渲染成卡片，这条要保留；
 * - 回归断言：不要再出现「所有提问工具都能渲染成飞书卡片」这种已被证伪的说法。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { FEISHU_SYSTEM_PROMPT_APPEND } from "../src/adapters/pi/feishu-system-prompt.ts";
import { createFeishuUiContext } from "../src/adapters/pi/feishu-ui-context.ts";

const PROMPT = FEISHU_SYSTEM_PROMPT_APPEND;

test("提问场景先点名 feishu_ask，再谈别的提问工具", () => {
  const firstAsk = PROMPT.indexOf("feishu_ask");
  assert.ok(firstAsk >= 0, "必须点名 feishu_ask，否则模型会退回「回复 1A 2A」");
  assert.match(PROMPT, /call `feishu_ask`/);

  const otherTool = PROMPT.search(/another question tool|ctx\.ui\.select/);
  if (otherTool >= 0) {
    assert.ok(firstAsk < otherTool, "feishu_ask 必须先于其它提问工具被提及");
  }
});

test("别的提问工具失败时要求改用 feishu_ask（自愈，而不是全局禁用）", () => {
  assert.match(PROMPT, /Prefer `feishu_ask` for questions/);
  assert.match(PROMPT, /no_custom_ui|no_ui/, "必须点出失败信号，模型才知道何时兜底");
  assert.match(PROMPT, /re-ask the same question immediately with `feishu_ask`/);
});

test("保留「走 ctx.ui.select / input / confirm 的扩展对话框会渲染成卡片」", () => {
  assert.match(PROMPT, /ctx\.ui\.select \/ input \/ confirm/);
  assert.match(PROMPT, /rendered as a Feishu card automatically/);
});

test("回归：不再声称所有提问工具都渲染成飞书卡片", () => {
  assert.doesNotMatch(PROMPT, /both render clickable Feishu card buttons/);
  assert.doesNotMatch(PROMPT, /call `ask_user_question` if it is available/);
});

test("保留原有的回复规则", () => {
  assert.match(PROMPT, /Keep answers concise/);
  assert.match(PROMPT, /Do not use markdown tables/);
  assert.match(PROMPT, /!\[caption\]\(\/absolute\/path\/to\/file\.png\)/);
  assert.match(PROMPT, /Never type options as plain text/);
});

// 上面 prompt 里写「自绘对话框渲染不出来」的依据：桥接的 uiContext 把 custom 做成 no-op，
// 返回值是 undefined —— 走 ctx.ui.custom() 的问卷工具（如 @hank-warren/pi-ask-user-question）
// 收到 undefined 后自己会报 no_custom_ui，用户一张卡片都收不到。这条锁住该契约。
test("bridge uiContext.custom() 恒为 undefined（自绘对话框工具的静默死点）", async () => {
  const ui = createFeishuUiContext({
    sessionKey: "group:test",
    askUser: async () => {
      throw new Error("custom() 不应该走卡片；若走到说明契约变了，提示词结论需重写");
    },
    pushUiNotify: () => {},
  });
  const rendered = await ui.custom(() => undefined as never);
  assert.equal(rendered, undefined);
});
