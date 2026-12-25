import { describe, expect, it } from "vitest";
import { buildQuickKeyboard, QUICK_KEYBOARD_ROWS, rewriteQuickKeyboardPress } from "../src/quick-keyboard.js";

describe("quick keyboard", () => {
  it("rewrites a button label into its slash command with a bot_command entity", () => {
    const message: { text?: string; entities?: Array<{ type: string; offset: number; length: number }> } = {
      text: "⏹ 停止",
    };
    expect(rewriteQuickKeyboardPress(message)).toBe("stop");
    expect(message.text).toBe("/stop");
    expect(message.entities).toEqual([{ type: "bot_command", offset: 0, length: 5 }]);
  });

  it("leaves ordinary text alone", () => {
    const message = { text: "停止 the build please" };
    expect(rewriteQuickKeyboardPress(message)).toBeUndefined();
    expect(message.text).toBe("停止 the build please");
    expect(rewriteQuickKeyboardPress(undefined)).toBeUndefined();
  });

  it("builds a persistent, resized keyboard with every button", () => {
    const markup = buildQuickKeyboard().build();
    const labels = markup.flat().map((button) => (typeof button === "string" ? button : button.text));
    expect(labels).toEqual(QUICK_KEYBOARD_ROWS.flat().map((b) => b.label));
    const keyboard = buildQuickKeyboard();
    expect(keyboard.is_persistent).toBe(true);
    expect(keyboard.resize_keyboard).toBe(true);
  });
});
