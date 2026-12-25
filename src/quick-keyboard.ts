import { Keyboard } from "grammy";

/**
 * Persistent reply keyboard shown under the Telegram input box.
 * Each button sends its label as plain text; the bot maps the label back
 * to the slash command so it runs exactly like a typed command.
 */
export const QUICK_KEYBOARD_ROWS: ReadonlyArray<ReadonlyArray<{ label: string; command: string }>> = [
  [
    { label: "🆕 新会话", command: "newproject" },
    { label: "⏹ 停止", command: "stop" },
    { label: "🔁 重试", command: "retry" },
  ],
  [
    { label: "📋 会话列表", command: "sessions" },
    { label: "ℹ️ 状态", command: "session" },
    { label: "🧠 模型", command: "model" },
  ],
  [
    { label: "🟠 Claude", command: "claude" },
    { label: "🟢 Codex", command: "codex" },
    { label: "❓ 帮助", command: "help" },
  ],
];

const LABEL_TO_COMMAND = new Map(
  QUICK_KEYBOARD_ROWS.flat().map(({ label, command }) => [label, command] as const),
);

export function quickKeyboardCommand(text: string | undefined): string | undefined {
  return text === undefined ? undefined : LABEL_TO_COMMAND.get(text.trim());
}

export function buildQuickKeyboard(): Keyboard {
  const keyboard = new Keyboard();
  QUICK_KEYBOARD_ROWS.forEach((row, index) => {
    for (const { label } of row) {
      keyboard.text(label);
    }
    if (index < QUICK_KEYBOARD_ROWS.length - 1) {
      keyboard.row();
    }
  });
  return keyboard.resized().persistent().placeholder("输入任务，或点下方按钮");
}

type MutableTextMessage = {
  text?: string;
  entities?: Array<{ type: string; offset: number; length: number }>;
};

/**
 * Rewrites a quick-keyboard button press into the equivalent slash command
 * in place, so grammY's command handlers pick it up. Returns the command name.
 */
export function rewriteQuickKeyboardPress(message: MutableTextMessage | undefined): string | undefined {
  const command = quickKeyboardCommand(message?.text);
  if (!message || !command) {
    return undefined;
  }
  const text = `/${command}`;
  message.text = text;
  message.entities = [{ type: "bot_command", offset: 0, length: text.length }];
  return command;
}
