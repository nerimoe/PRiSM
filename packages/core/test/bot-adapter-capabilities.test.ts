import { describe, expect, it } from "bun:test";
import {
  BOT_ADAPTER_CAPABILITIES,
  botAnnouncementTemplates,
  botReplyTemplateError,
  botReplyTemplates,
  botSceneButtonConfigError,
  botUsesMarkdownDefaults,
  defaultBotTemplateText,
  getBotAdapterCapabilities,
  getEffectiveBotAdapterCapabilities,
  renderBotButtonText,
  renderBotReplyTemplate,
  resolveBotAdapterId,
  botMessage,
  botMessageText,
} from "../src/index";

describe("bot-adapter-capabilities & markdown/granular templates", () => {
  it("declares Koishi without Markdown/buttons and QQ Official with Markdown & full button capabilities", () => {
    expect(BOT_ADAPTER_CAPABILITIES.koishi.supportsMarkdown).toBe(false);
    expect(BOT_ADAPTER_CAPABILITIES.koishi.buttons.supported).toBe(false);

    const qq = getBotAdapterCapabilities("qq_official");
    expect(qq.supportsMarkdown).toBe(true);
    expect(qq.buttons.supported).toBe(true);
    expect(qq.buttons.actionTypes).toEqual(["callback", "command", "input", "link"]);
    expect(qq.buttons.styles).toEqual(["gray", "blue", "danger", "primary_solid"]);
    expect(qq.buttons.supportsConfirmModal).toBe(true);
    expect(qq.buttons.supportsContextVariables).toBe(true);

    expect(resolveBotAdapterId({})).toBe("koishi");
    expect(resolveBotAdapterId({ qqOfficial: { appId: "123" } })).toBe("qq_official");
    expect(botUsesMarkdownDefaults({})).toBe(false);
    expect(botUsesMarkdownDefaults({ qqOfficial: { appId: "123", richMessages: true } })).toBe(true);
    expect(botUsesMarkdownDefaults({ qqOfficial: { appId: "123", richMessages: false } })).toBe(false);

    const qqPlain = getEffectiveBotAdapterCapabilities({ qqOfficial: { appId: "123", richMessages: false } });
    expect(qqPlain.id).toBe("qq_official");
    expect(qqPlain.supportsMarkdown).toBe(false);
    expect(qqPlain.buttons.supported).toBe(false);
  });

  it("provides both plain-text and Markdown defaults and allows Markdown syntax even on Koishi", () => {
    const wallet = botReplyTemplates.find((t) => t.key === "wallet.success")!;
    expect(defaultBotTemplateText(wallet, false)).not.toContain("###");
    expect(defaultBotTemplateText(wallet, true)).toContain("###");

    // Deliberate design: writing Markdown syntax (`#`, `**`, `> `) is valid regardless of adapter,
    // and Koishi renders it verbatim as plain text.
    const mdCustom = "### 我的余额\n> 可用：**{balance} {currency}**";
    expect(botReplyTemplateError("wallet.success", mdCustom)).toBeNull();
    const rendered = renderBotReplyTemplate(
      "wallet.success",
      { "wallet.success": mdCustom },
      botMessage("fallback"),
      { balance: "50", currency: "猫粮" },
    );
    expect(botMessageText(rendered)).toBe("### 我的余额\n> 可用：**50 猫粮**");

    // Disallowed chat element tags are still rejected.
    expect(botReplyTemplateError("bind.success", "<at id='all'/>")).not.toBeNull();
    // Safe QQ inline command tag is allowed.
    expect(botReplyTemplateError("bind.success", '已绑定 <qqbot-cmd-input text="/list" show="查看名单" />')).toBeNull();

    // Every announcement template has a Markdown default too.
    expect(botAnnouncementTemplates.every((t) => !!t.markdownText)).toBe(true);
  });

  it("supports both legacy {receipt}/{result} and granular variables + row sub-templates", () => {
    // Legacy shortcut still works
    expect(botReplyTemplateError("billing.success", "账单：\n{receipt}")).toBeNull();
    // Fully granular custom template without {receipt} also works
    expect(botReplyTemplateError("billing.success", "### {shop} 账单\n{items}\n总计：**{total} {currency}**")).toBeNull();
    // Missing all required billing variables is still rejected
    expect(botReplyTemplateError("billing.success", "已结账")).not.toBeNull();
    // Repeating row sub-templates are registered and customizable
    expect(botReplyTemplateError("billing.item", "• {plan} ({duration}) = {amount}{currency}")).toBeNull();
    expect(botReplyTemplateError("show.item", "[{status}] {device}{detail}")).toBeNull();
  });

  it("validates custom scene button configs and substitutes context variables", () => {
    expect(
      botSceneButtonConfigError({
        mode: "append",
        buttons: [
          {
            id: "b1",
            label: "查{player}",
            actionType: "callback",
            data: "/billing {playerId}",
            style: "blue",
            permission: "admin_only",
            confirm: { content: "确认查看 {player}？", confirmText: "查看", cancelText: "取消" },
            row: 0,
          },
        ],
      }),
    ).toBeNull();

    expect(
      botSceneButtonConfigError({
        mode: "replace",
        buttons: [{ id: "bad", label: "链接", actionType: "link", data: "http://insecure.example/{playerId}" }],
      }),
    ).not.toBeNull();
    expect(
      botSceneButtonConfigError({
        mode: "replace",
        buttons: [{ id: "long_label", label: "超过十个字的静态按钮文案", actionType: "callback", data: "/list" }],
      }),
    ).not.toBeNull();
    expect(
      botSceneButtonConfigError({
        mode: "replace",
        buttons: [
          {
            id: "long_confirm",
            label: "退场",
            actionType: "callback",
            data: "/logout",
            confirm: { content: "确认退场？", confirmText: "超过四个字" },
          },
        ],
      }),
    ).not.toBeNull();

    expect(
      botSceneButtonConfigError({
        mode: "replace",
        buttons: Array.from({ length: 6 }, (_, i) => ({
          id: `r0_${i}`,
          label: `按钮${i}`,
          actionType: "callback" as const,
          data: "/list",
          row: 0,
        })),
      }),
    ).toContain("最多配置 5 个按钮");

    expect(renderBotButtonText("/billing {playerId}", { playerId: "p_42" })).toBe("/billing p_42");
  });
});
