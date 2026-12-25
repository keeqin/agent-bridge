import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  type Collection,
  type Attachment,
  type Guild,
  type GuildTextBasedChannel,
  type Message,
  type MessageCreateOptions,
} from "discord.js";

import { collectArtifactReport, formatArtifactSummary } from "./artifacts.js";
import { stageFile, type StagedFile } from "./attachments.js";
import type { ProgressDelivery, ToolVerbosity } from "./config.js";

// Discord rejects messages over 2000 characters.
const DISCORD_MESSAGE_LIMIT = 1990;
// Upload limit for bots in servers without boosts; larger outputs are reported, not sent.
const DISCORD_UPLOAD_LIMIT = 10 * 1024 * 1024;
const DISCORD_FILES_PER_MESSAGE = 10;
// Discord caps a select menu at 25 options and a row at 5 buttons.
export const SELECT_MENU_LIMIT = 25;
const BUTTONS_PER_ROW = 5;
// Live progress message: how many lines it keeps and how often it is edited.
const PROGRESS_LINES = 12;
const PROGRESS_EDIT_INTERVAL_MS = 1500;

export const NEW_PROJECT_BUTTON_ID = "telecode:new-project";
export const BROWSE_SELECT_ID = "telecode:browse-open";
export const BROWSE_UP_ID = "telecode:browse-up";
export const BROWSE_PREV_ID = "telecode:browse-prev";
export const BROWSE_NEXT_ID = "telecode:browse-next";
export const BROWSE_PICK_ID = "telecode:browse-pick";
export const BROWSE_TYPE_ID = "telecode:browse-type";
export const BROWSE_NEW_FOLDER_ID = "telecode:browse-new-folder";
/** Buttons that run a command: `${COMMAND_PREFIX}${command}`. */
export const COMMAND_PREFIX = "telecode:cmd:";

/**
 * Where a command or turn came from: a user's message, or a button press that
 * stands in for one (its reply goes to the channel).
 */
export interface ReplyTarget {
  channelId: string;
  channel: GuildTextBasedChannel;
  guild: Guild;
  attachments: Collection<string, Attachment>;
  reply(options: string | MessageCreateOptions): Promise<Message>;
}

const commandButton = (command: string, label: string, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(`${COMMAND_PREFIX}${command}`).setLabel(label).setStyle(style);

/** The Telegram quick keyboard as buttons, shown under the latest reply. */
export function controlRows() {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      commandButton("new", "🆕 新会话"),
      commandButton("retry", "🔁 重试"),
      commandButton("sessions", "📋 会话列表"),
      commandButton("status", "ℹ️ 状态"),
      commandButton("model", "🧠 模型"),
    ),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      commandButton("claude", "🟠 Claude"),
      commandButton("codex", "🟢 Codex"),
      commandButton("settings", "⚙️ 设置"),
      commandButton("help", "❓ 帮助"),
    ),
  ];
}

/** The less frequent commands, behind ⚙️ 设置. */
export function settingsRows() {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      commandButton("effort", "🎚 推理强度"),
      commandButton("backend", "🔧 后端"),
      commandButton("verbosity", "📣 进度显示"),
      commandButton("profile", "🛡 启动配置"),
      commandButton("mcp", "🔌 MCP"),
    ),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      commandButton("fork", "🍴 分叉会话"),
      commandButton("handback", "💻 终端接手"),
      commandButton("history", "📜 历史"),
      commandButton("last", "↩️ 上条回复"),
      commandButton("projects", "📁 项目列表"),
    ),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      commandButton("clear", "🧹 清空会话", ButtonStyle.Danger),
    ),
  ];
}

export function stopRow() {
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(commandButton("stop", "⏹ 停止", ButtonStyle.Danger))];
}

export function panelMessage() {
  return {
    content: "Create a channel for a project folder:",
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(NEW_PROJECT_BUTTON_ID).setLabel("📁 New project").setStyle(ButtonStyle.Primary),
      ),
    ],
  };
}

/** The folder browser behind the New project button; `browser.page` is clamped in place. */
export function renderFolderBrowser(browser: { dir: string; page: number }, boundFolders: Set<string>) {
  const folders = listSubfolders(browser.dir);
  const pageCount = Math.max(1, Math.ceil(folders.length / SELECT_MENU_LIMIT));
  browser.page = Math.min(Math.max(browser.page, 0), pageCount - 1);
  const start = browser.page * SELECT_MENU_LIMIT;
  const components: Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> = [];
  const pageFolders = folders.slice(start, start + SELECT_MENU_LIMIT);
  if (pageFolders.length > 0) {
    components.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(BROWSE_SELECT_ID)
          .setPlaceholder("Open a subfolder…")
          .addOptions(
            pageFolders.map((name, index) => ({
              label: `📁 ${name}`.slice(0, 100),
              // The index, not the name: option values are capped at 100 characters.
              value: String(start + index),
              description: boundFolders.has(path.join(browser.dir, name)) ? "Already has a channel" : undefined,
            })),
          ),
      ),
    );
  }
  components.push(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(BROWSE_PICK_ID).setLabel("✅ Create here").setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(BROWSE_UP_ID)
        .setLabel("⬆️ Up")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(path.dirname(browser.dir) === browser.dir),
      new ButtonBuilder()
        .setCustomId(BROWSE_PREV_ID)
        .setLabel("◀")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(browser.page === 0),
      new ButtonBuilder()
        .setCustomId(BROWSE_NEXT_ID)
        .setLabel("▶")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(browser.page >= pageCount - 1),
    ),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(BROWSE_NEW_FOLDER_ID).setLabel("➕ New folder").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(BROWSE_TYPE_ID).setLabel("⌨️ Type a path").setStyle(ButtonStyle.Secondary),
    ),
  );
  const pageNote = pageCount > 1 ? ` (page ${browser.page + 1}/${pageCount})` : "";
  return {
    content:
      `📁 \`${browser.dir}\`${pageNote}\n` +
      (folders.length > 0 ? "Open a subfolder from the list, or " : "No subfolders here. ") +
      "press **Create here** to make a channel for this folder, or **New folder** to make a subfolder and its channel.",
    components,
  };
}

/** Rows of buttons whose ids are `${prefix}${value}`; the current value is highlighted. */
export function choiceButtons(prefix: string, values: string[], current?: string) {
  const rows: Array<ActionRowBuilder<ButtonBuilder>> = [];
  for (let i = 0; i < values.length && rows.length < 5; i += BUTTONS_PER_ROW) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        values.slice(i, i + BUTTONS_PER_ROW).map((value) =>
          new ButtonBuilder()
            .setCustomId(`${prefix}${value}`.slice(0, 100))
            .setLabel(value === current ? `✓ ${value}` : value)
            .setStyle(value === current ? ButtonStyle.Primary : ButtonStyle.Secondary),
        ),
      ),
    );
  }
  return rows;
}

/** One select menu; options are capped at Discord's 25. */
export function choiceMenu(
  customId: string,
  placeholder: string,
  options: Array<{ label: string; value: string; description?: string }>,
) {
  return [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(customId)
        .setPlaceholder(placeholder)
        .addOptions(
          options.slice(0, SELECT_MENU_LIMIT).map((option) => ({
            label: option.label.slice(0, 100) || option.value.slice(0, 100),
            value: option.value.slice(0, 100),
            description: option.description?.slice(0, 100) || undefined,
          })),
        ),
    ),
  ];
}

export interface TurnProgress {
  /** Text the agent said between tool calls. */
  narration(text: string): Promise<void>;
  /** A tool call or status line; errors show even in quiet modes. */
  tool(line: string, isError: boolean): Promise<void>;
  finish(): Promise<void>;
}

/**
 * Progress for one turn, per the channel's !verbosity:
 * messages = post narration (and tool lines when TOOL_VERBOSITY=all),
 * edit = one message that is edited with the latest lines, none = nothing.
 */
export function createProgress(msg: ReplyTarget, mode: ProgressDelivery, toolVerbosity: ToolVerbosity): TurnProgress {
  const channel = msg.channel;
  const send = async (text: string) => {
    if ("send" in channel) {
      for (const chunk of splitDiscordMessage(text)) {
        await channel.send(chunk);
      }
    }
  };
  const showTool = (isError: boolean) =>
    toolVerbosity === "all" || (isError && toolVerbosity === "errors-only");

  if (mode === "none") {
    return { narration: async () => {}, tool: async () => {}, finish: async () => {} };
  }
  if (mode === "messages") {
    return {
      narration: (text) => send(text),
      tool: async (line, isError) => {
        if (showTool(isError)) {
          await send(line);
        }
      },
      finish: async () => {},
    };
  }

  const lines: string[] = [];
  let status: Message | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let chain: Promise<void> = Promise.resolve();
  const flush = async () => {
    const content = `⏳ Working…\n${lines.join("\n")}`.slice(0, DISCORD_MESSAGE_LIMIT);
    if (!status && "send" in channel) {
      status = await channel.send(content);
    } else {
      await status?.edit(content);
    }
  };
  const add = (line: string) => {
    lines.push(line.replace(/\s+/g, " ").slice(0, 160));
    lines.splice(0, Math.max(0, lines.length - PROGRESS_LINES));
    timer ??= setTimeout(() => {
      timer = undefined;
      chain = chain.then(flush).catch(() => {});
    }, PROGRESS_EDIT_INTERVAL_MS);
  };
  return {
    narration: async (text) => add(`💬 ${text}`),
    tool: async (line, isError) => {
      if (toolVerbosity !== "none" || isError) {
        add(line);
      }
    },
    finish: async () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      await chain;
      if (status) {
        await status.edit(`✅ Done\n${lines.join("\n")}`.slice(0, DISCORD_MESSAGE_LIMIT)).catch(() => {});
      }
    },
  };
}

/** Make a new folder directly inside parent; the name must be a single plain folder name. */
export function createSubfolder(parent: string, rawName: string): string {
  const name = rawName.trim();
  if (!name || name === "." || name === ".." || name.startsWith(".") || /[\\/:\0]/.test(name)) {
    throw new Error("Use a plain folder name: no slashes, colons, or leading dot.");
  }
  const target = path.join(parent, name);
  if (existsSync(target)) {
    throw new Error(`\`${name}\` already exists here; pick it from the list instead.`);
  }
  mkdirSync(target);
  return target;
}

/** Visible subfolders of dir, sorted; an unreadable folder lists as empty. */
export function listSubfolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

/** Resolve a user-typed folder (absolute, ~/..., or relative to the projects dir) and require that it exists. */
export function resolveProjectPath(raw: string, projectsDir: string, command: string): string {
  const trimmed = raw.trim().replace(/^`+|`+$/g, "");
  if (!trimmed) {
    throw new Error(`Give a folder path, e.g. \`!${command} ~/code/my-app\`.`);
  }
  const expanded = trimmed.replace(/^~(?=$|\/)/, homedir());
  const resolved = path.resolve(projectsDir, expanded);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new Error(`Folder not found: ${resolved}`);
  }
  return resolved;
}

export function channelNameForWorkspace(workspace: string): string {
  const name = path
    .basename(workspace)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  return name || "project";
}

/** Single-quote a path for a POSIX shell command line. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function formatAge(date: Date | number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - new Date(date).getTime()) / 60000));
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** Split text into Discord-sized messages, reopening a ``` code block that a split cuts through. */
export function splitDiscordMessage(text: string, limit = DISCORD_MESSAGE_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text;
  let openFence = "";
  while (rest.length > 0) {
    const room = limit - openFence.length - 4; // leave space to close a fence
    let cut = rest.length <= room ? rest.length : rest.lastIndexOf("\n", room);
    if (cut <= 0) {
      cut = Math.min(room, rest.length);
    }
    let chunk = openFence + rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n/, "");
    const fences = chunk.match(/^```.*$/gm) ?? [];
    const insideFence = fences.length % 2 === 1;
    openFence = insideFence ? `${fences[fences.length - 1]}\n` : "";
    if (insideFence && rest.length > 0) {
      chunk += "\n```";
    }
    chunks.push(chunk);
  }
  return chunks;
}

/** Download a message's attachments into the project's inbox; any one over the size limit fails the turn. */
export async function stageAttachments(msg: ReplyTarget, workspace: string, turnId: string, maxFileSize: number): Promise<StagedFile[]> {
  const staged: StagedFile[] = [];
  for (const attachment of msg.attachments.values()) {
    if (attachment.size > maxFileSize) {
      throw new Error(
        `${attachment.name} is too large (${Math.round(attachment.size / 1024 / 1024)} MB, max ${Math.round(maxFileSize / 1024 / 1024)} MB)`,
      );
    }
    const response = await fetch(attachment.url);
    if (!response.ok) {
      throw new Error(`Failed to download ${attachment.name}: HTTP ${response.status}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    staged.push(
      await stageFile(buffer, attachment.name, attachment.contentType ?? "application/octet-stream", {
        workspace,
        turnId,
        maxFileSize,
      }),
    );
  }
  return staged;
}

/** Upload whatever the agent wrote to the turn's output folder. */
export async function sendOutputFiles(msg: ReplyTarget, outDir: string): Promise<void> {
  const { artifacts, skippedCount } = await collectArtifactReport(outDir, DISCORD_UPLOAD_LIMIT);
  if (!("send" in msg.channel)) {
    return;
  }
  let failedCount = 0;
  for (let i = 0; i < artifacts.length; i += DISCORD_FILES_PER_MESSAGE) {
    const batch = artifacts.slice(i, i + DISCORD_FILES_PER_MESSAGE);
    try {
      await msg.channel.send({ files: batch.map((file) => ({ attachment: file.localPath, name: file.name })) });
    } catch (error) {
      failedCount += batch.length;
      console.error("Discord: failed to upload output files", error);
    }
  }
  if (skippedCount + failedCount > 0) {
    await msg.channel.send(formatArtifactSummary(artifacts, skippedCount + failedCount));
  }
}

/** Reply with text split into as many messages as Discord needs; components go on the last one. */
export async function sendChunks(
  msg: ReplyTarget,
  text: string,
  components?: MessageCreateOptions["components"],
): Promise<Message | undefined> {
  const chunks = splitDiscordMessage(text);
  let last: Message | undefined;
  for (const [index, chunk] of chunks.entries()) {
    const options = index === chunks.length - 1 && components ? { content: chunk, components } : chunk;
    last = index === 0 ? await msg.reply(options) : await msg.channel.send(options);
  }
  return last;
}
