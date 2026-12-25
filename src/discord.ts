import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Collection,
  Events,
  GatewayIntentBits,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type Guild,
  type Message,
} from "discord.js";

import { ensureOutDir } from "./artifacts.js";
import { buildFileInstructions, cleanupInbox, outboxPath, outputFilesInstruction } from "./attachments.js";
import { listClaudeTranscriptSessions } from "./bot.js";
import {
  CLAUDE_PERMISSION_CALLBACK,
  PermissionPromptRegistry,
  formatPermissionOutcome,
  formatPermissionPrompt,
  permissionCallbackData,
} from "./claude-permission-prompt.js";
import { createCodexSession, type CodexSessionRuntime } from "./codex-backend.js";
import type { CodexPromptInput } from "./codex-session.js";
import { listModels as listCodexModels, listThreads, readThreadHistory } from "./codex-state.js";
import type { CodexBackend, ProgressDelivery, TeleCodeConfig } from "./config.js";
import {
  BROWSE_NEW_FOLDER_ID,
  BROWSE_NEXT_ID,
  BROWSE_PICK_ID,
  BROWSE_PREV_ID,
  BROWSE_SELECT_ID,
  BROWSE_TYPE_ID,
  BROWSE_UP_ID,
  COMMAND_PREFIX,
  NEW_PROJECT_BUTTON_ID,
  SELECT_MENU_LIMIT,
  channelNameForWorkspace,
  choiceButtons,
  choiceMenu,
  controlRows,
  createProgress,
  createSubfolder,
  formatAge,
  listSubfolders,
  panelMessage,
  renderFolderBrowser,
  resolveProjectPath,
  sendChunks,
  sendOutputFiles,
  settingsRows,
  shellQuote,
  stageAttachments,
  stopRow,
  type ReplyTarget,
} from "./discord-ui.js";
import { parseJsonFileText } from "./json.js";
import { ClaudeProviderAdapter } from "./providers/claude-adapter.js";
import type { AgentPermissionDecision, AgentPermissionRequest, AgentSessionDescriptor } from "./providers/types.js";
import { LEGACY_CODEX_REASONING_EFFORTS, isCodexReasoningEffort, type CodexReasoningEffort } from "./reasoning-effort.js";
import type { SessionRegistry } from "./session-registry.js";

const TYPING_REFRESH_MS = 8000;
const PERMISSION_TIMEOUT_MINUTES = 15;
const NEW_PROJECT_MODAL_ID = "telecode:new-project-modal";
const NEW_PROJECT_PATH_INPUT_ID = "path";
const NEW_FOLDER_MODAL_ID = "telecode:new-folder-modal";
const NEW_FOLDER_NAME_INPUT_ID = "name";
// Picker buttons and menus: `${SETTING_PREFIX}${kind}:${value}`, menus use the bare prefix + kind.
const SETTING_PREFIX = "telecode:set:";
const PANEL_CHANNEL_NAME = "projects";
const CLAUDE_MODEL_CHOICES = ["default", "best", "fable", "opus", "sonnet", "haiku"];
const VERBOSITY_CHOICES: ProgressDelivery[] = ["edit", "messages", "none"];

type DiscordProvider = "claude" | "codex";
type SettingKind = "model" | "effort" | "backend" | "verbosity" | "profile" | "mcp" | "session";

interface ChannelBinding {
  workspace: string;
  provider: DiscordProvider;
  claudeSessionId?: string;
  codexThreadId?: string;
  claudeModel?: string;
  claudeBackend?: "sdk" | "pty";
  codexModel?: string;
  codexEffort?: CodexReasoningEffort;
  codexBackend?: CodexBackend;
  launchProfileId?: string;
  verbosity?: ProgressDelivery;
}

interface DiscordState {
  version: 1;
  channels: Record<string, ChannelBinding>;
  /** The pinned New project message per server, reused across restarts. */
  panels: Record<string, { channelId: string; messageId: string }>;
}

/** In-memory per-channel turn state; it does not survive a restart. */
interface ChannelRuntime {
  busy: boolean;
  queue: Array<{ msg: ReplyTarget; text: string }>;
  lastPrompt?: string;
  lastAnswer?: string;
  /** The message currently carrying the control buttons; older ones lose theirs. */
  controls?: Message;
}

const HELP_TEXT = [
  "**TeleCode**：每个频道对应一个项目文件夹。在 #projects 点 📁 New project 新建项目。",
  "直接发消息（可带图片和文件）就是给 Claude / Codex 的任务；它工作时再发的消息会排队。",
  "最新回复下面的按钮：🆕 新会话 · 🔁 重试 · 📋 会话列表 · ℹ️ 状态 · 🧠 模型 · 🟠 Claude · 🟢 Codex · ⚙️ 设置",
  "⚙️ 设置里有：推理强度、后端、进度显示、启动配置、MCP、分叉、终端接手、历史、上条回复、项目列表、清空会话。",
  "运行中会出现 ⏹ 停止 按钮。Claude 的斜杠命令（如 `/compact`）可以直接发送。",
  "需要文字参数的命令仍可输入：`!steer <补充指令>`、`!bind <路径>`、`!project <路径>`、`!model <模型名>`。",
].join("\n");

export interface TeleCodeDiscord {
  stop(): Promise<void>;
}

export async function startDiscordBot(config: TeleCodeConfig, registry: SessionRegistry): Promise<TeleCodeDiscord> {
  if (!config.discordBotToken) {
    throw new Error("DISCORD_BOT_TOKEN is not set");
  }
  const statePath = path.join(config.workspace, ".telecode", "discord-channels.json");
  const state = loadState(statePath);
  const allowed = new Set(config.discordAllowedUserIds);
  // A separate adapter instance: the Telegram bot's sessions stay its own.
  const claude = config.enableClaudeProvider ? new ClaudeProviderAdapter(config) : undefined;
  const claudeSessions = new Map<string, AgentSessionDescriptor>();
  const codexSessions = new Map<string, CodexSessionRuntime>();
  const runtimes = new Map<string, ChannelRuntime>();
  const permissionPrompts = new PermissionPromptRegistry(PERMISSION_TIMEOUT_MINUTES * 60 * 1000);
  const defaultProvider: DiscordProvider = claude ? "claude" : "codex";
  const claudeTranscriptRoot = config.claudeStrictMcpConfig
    ? path.join(homedir(), ".claude", "projects")
    : path.join(config.claudeConfigDir, "projects");

  const save = () => saveState(statePath, state);
  const runtimeFor = (channelId: string): ChannelRuntime => {
    let runtime = runtimes.get(channelId);
    if (!runtime) {
      runtime = { busy: false, queue: [] };
      runtimes.set(channelId, runtime);
    }
    return runtime;
  };
  const requireIdle = (channelId: string) => {
    if (runtimeFor(channelId).busy) {
      throw new Error("A turn is running here. Send `!stop` first.");
    }
  };

  const disposeClaude = async (channelId: string) => {
    const descriptor = claudeSessions.get(channelId);
    claudeSessions.delete(channelId);
    if (descriptor) {
      await claude?.dispose(descriptor.id).catch(() => {});
    }
  };
  const disposeCodex = (channelId: string) => {
    codexSessions.get(channelId)?.dispose();
    codexSessions.delete(channelId);
  };
  const disposeChannelSessions = async (channelId: string) => {
    await disposeClaude(channelId);
    disposeCodex(channelId);
  };

  const bindChannel = async (channelId: string, workspace: string) => {
    await disposeChannelSessions(channelId);
    const previous = state.channels[channelId];
    // Settings carry over to the new folder; its conversations do not.
    state.channels[channelId] = {
      ...previous,
      workspace,
      provider: previous?.provider ?? defaultProvider,
      claudeSessionId: undefined,
      codexThreadId: undefined,
    };
    save();
  };

  /** Create and bind a channel for a folder, or return the one it already has. */
  const createProjectChannel = async (guild: Guild, parentId: string | null, workspace: string) => {
    const existingId = Object.keys(state.channels).find((id) => state.channels[id]!.workspace === workspace);
    if (existingId && guild.channels.cache.has(existingId)) {
      return `This project already has a channel: <#${existingId}>`;
    }
    const created = await guild.channels.create({
      name: channelNameForWorkspace(workspace),
      type: ChannelType.GuildText,
      parent: parentId ?? undefined,
      topic: workspace,
    });
    await bindChannel(created.id, workspace);
    runtimeFor(created.id).controls = await created.send({
      content: `已绑定 \`${workspace}\`（${state.channels[created.id]!.provider}）。直接发消息开始，或用下面的按钮。`,
      components: controlRows(),
    });
    return `Created <#${created.id}> for \`${workspace}\`.`;
  };

  // One folder browser per user; only allowed users reach it, so the map stays tiny.
  const browsers = new Map<string, { dir: string; page: number }>();
  const boundFolders = () => new Set(Object.values(state.channels).map((entry) => entry.workspace));

  /** Post (or refresh) the pinned New project message in each server's #projects channel. */
  const ensurePanel = async (guild: Guild) => {
    const saved = state.panels[guild.id];
    if (saved) {
      const channel = await guild.channels.fetch(saved.channelId).catch(() => null);
      const message = channel?.isTextBased() ? await channel.messages.fetch(saved.messageId).catch(() => null) : null;
      if (message) {
        await message.edit(panelMessage());
        return;
      }
    }
    const channel =
      guild.channels.cache.find((entry) => entry.type === ChannelType.GuildText && entry.name === PANEL_CHANNEL_NAME) ??
      (await guild.channels.create({
        name: PANEL_CHANNEL_NAME,
        type: ChannelType.GuildText,
        topic: "TeleCode: create a channel for a project folder",
      }));
    if (channel.type !== ChannelType.GuildText) {
      return;
    }
    const message = await channel.send(panelMessage());
    // Pinning needs the Pin/Manage Messages permission; the button works without it.
    await message.pin().catch(() => {});
    state.panels[guild.id] = { channelId: channel.id, messageId: message.id };
    save();
  };

  // ---- Agent sessions ----

  const claudeMetadata = (binding: ChannelBinding) => ({
    ...(binding.claudeModel ? { model: binding.claudeModel, requestedModel: binding.claudeModel } : {}),
    ...(binding.claudeBackend ? { backend: binding.claudeBackend } : {}),
  });

  const getClaudeSession = async (channelId: string, binding: ChannelBinding) => {
    if (!claude) {
      throw new Error("Claude provider is disabled. Set ENABLE_CLAUDE_PROVIDER=true or use !codex.");
    }
    const existing = claudeSessions.get(channelId);
    if (existing) {
      return existing;
    }
    const now = Date.now();
    const descriptor = binding.claudeSessionId
      ? await claude.resumeSession({
          id: `claude-${binding.claudeSessionId.slice(0, 12)}`,
          provider: "claude",
          workspace: binding.workspace,
          providerSessionId: binding.claudeSessionId,
          status: "idle",
          capabilities: claude.capabilities,
          createdAt: now,
          updatedAt: now,
          metadata: claudeMetadata(binding),
        })
      : await claude.createSession({
          workspace: binding.workspace,
          displayName: `Discord ${path.basename(binding.workspace)}`,
          metadata: claudeMetadata(binding),
        });
    claudeSessions.set(channelId, descriptor);
    return descriptor;
  };

  const getCodexSession = async (channelId: string, binding: ChannelBinding) => {
    let session = codexSessions.get(channelId);
    if (!session) {
      session = await createCodexSession(
        { ...config, codexBackend: binding.codexBackend ?? config.codexBackend },
        {
          workspace: binding.workspace,
          model: binding.codexModel ?? registry.getDefaultModel(),
          reasoningEffort: binding.codexEffort,
          launchProfileId: binding.launchProfileId,
          resumeThreadId: binding.codexThreadId,
        },
      );
      codexSessions.set(channelId, session);
    }
    return session;
  };

  const askPermission = (msg: ReplyTarget) => async (request: AgentPermissionRequest): Promise<AgentPermissionDecision> => {
    if (config.claudeAutoApprove) {
      return "allow";
    }
    const prompt = formatPermissionPrompt(request).plain.slice(0, 1800);
    let promptMessage: Message | undefined;
    return permissionPrompts.request(
      request,
      async (id) => {
        const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(permissionCallbackData("a", id)).setLabel("✅ Allow").setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(permissionCallbackData("d", id)).setLabel("❌ Deny").setStyle(ButtonStyle.Danger),
        );
        if (request.canAllowAlways) {
          buttons.addComponents(
            new ButtonBuilder().setCustomId(permissionCallbackData("s", id)).setLabel("♾ Always allow").setStyle(ButtonStyle.Secondary),
          );
        }
        if (!("send" in msg.channel)) {
          throw new Error("This channel cannot show a permission prompt");
        }
        promptMessage = await msg.channel.send({ content: prompt, components: [buttons] });
      },
      async (decision, reason) => {
        const outcome = formatPermissionOutcome(decision, reason, PERMISSION_TIMEOUT_MINUTES);
        await promptMessage?.edit({ content: `${prompt}\n\n${outcome}`, components: [] });
      },
    );
  };

  const runClaudeTurn = async (msg: ReplyTarget, binding: ChannelBinding, input: CodexPromptInput & object) => {
    const descriptor = await getClaudeSession(msg.channelId, binding);
    const progress = createProgress(msg, binding.verbosity ?? config.progressDelivery, config.toolVerbosity);
    // Each delta is a whole narration block: report the previous one when the next
    // arrives and keep the last one as the answer, so nothing is posted twice.
    let heldBlock = "";
    let finalText = "";
    let turnError: string | undefined;
    try {
      for await (const event of claude!.sendPrompt({
        sessionId: descriptor.id,
        jobId: randomUUID(),
        // Claude reads images and files itself from the staged paths in the text.
        input: { text: [input.text, input.stagedFileInstructions].filter(Boolean).join("\n\n") },
        onPermissionRequest: askPermission(msg),
      })) {
        switch (event.type) {
          case "assistant_text_delta":
            if (heldBlock.trim()) {
              await progress.narration(heldBlock);
            }
            heldBlock = event.text;
            break;
          case "assistant_message_complete":
            finalText = event.text;
            break;
          case "tool_started":
            await progress.tool(`🔧 ${event.toolName}${event.text ? `: ${event.text}` : ""}`, false);
            break;
          case "tool_failed":
            await progress.tool(`❌ ${event.toolName} failed${event.text ? `: ${event.text}` : ""}`, true);
            break;
          case "status_message":
            // Slash-command results (e.g. /model) arrive here, so they are always shown.
            if (event.text.trim()) {
              await sendChunks(msg, event.text.trim());
            }
            break;
          case "error":
            turnError ??= event.message;
            break;
        }
      }
    } finally {
      await progress.finish();
    }
    const refreshed = await claude!.getSessionInfo(descriptor.id);
    claudeSessions.set(msg.channelId, refreshed);
    if (refreshed.providerSessionId && refreshed.providerSessionId !== binding.claudeSessionId) {
      binding.claudeSessionId = refreshed.providerSessionId;
      save();
    }
    const answer = heldBlock.trim() || finalText.trim();
    if (turnError) {
      if (answer) {
        await sendChunks(msg, answer);
      }
      throw new Error(turnError);
    }
    return answer;
  };

  const runCodexTurn = async (msg: ReplyTarget, binding: ChannelBinding, input: CodexPromptInput & object) => {
    const session = await getCodexSession(msg.channelId, binding);
    const progress = createProgress(msg, binding.verbosity ?? config.progressDelivery, config.toolVerbosity);
    const toolNames = new Map<string, string>();
    let commentary = "";
    let finalAnswer = "";
    const pending: Array<Promise<void>> = [];
    try {
      await session.prompt(input, {
        onTextDelta: (delta, metadata) => {
          if (metadata?.phase === "final_answer" || metadata?.phase === "final") {
            finalAnswer += delta;
          } else {
            commentary += delta;
          }
        },
        onToolStart: (toolName, toolCallId) => {
          toolNames.set(toolCallId, toolName);
          if (commentary.trim()) {
            pending.push(progress.narration(commentary.trim()));
            commentary = "";
          }
          pending.push(progress.tool(`🔧 ${toolName}`, false));
        },
        onToolUpdate: () => {},
        onToolEnd: (toolCallId, isError) => {
          if (isError) {
            pending.push(progress.tool(`❌ ${toolNames.get(toolCallId) ?? "tool"} failed`, true));
          }
        },
        onAgentEnd: () => {},
      });
    } finally {
      await Promise.allSettled(pending);
      await progress.finish();
    }
    const threadId = session.getInfo().threadId;
    if (threadId && threadId !== binding.codexThreadId) {
      binding.codexThreadId = threadId;
      save();
    }
    return finalAnswer.trim() || commentary.trim();
  };

  /** Reply with the control buttons attached, taking them off the previous message. */
  const replyWithControls = async (msg: ReplyTarget, text: string) => {
    const runtime = runtimeFor(msg.channelId);
    const previous = runtime.controls;
    runtime.controls = await sendChunks(msg, text, controlRows());
    if (previous && previous.id !== runtime.controls?.id) {
      await previous.edit({ components: [] }).catch(() => {});
    }
  };

  /** Run one prompt in a channel, or queue it behind the running one. */
  const runTurn = async (msg: ReplyTarget, text: string): Promise<void> => {
    const channelId = msg.channelId;
    const binding = state.channels[channelId];
    if (!binding) {
      return;
    }
    const runtime = runtimeFor(channelId);
    if (runtime.busy) {
      runtime.queue.push({ msg, text });
      await msg.reply(`⏳ Queued (${runtime.queue.length} waiting). \`!stop\` cancels the turn and the queue.`);
      return;
    }
    runtime.busy = true;
    const channel = msg.channel;
    const typing = () => {
      if ("sendTyping" in channel) {
        void channel.sendTyping().catch(() => {});
      }
    };
    typing();
    const typingTimer = setInterval(typing, TYPING_REFRESH_MS);
    const working = await channel.send({ content: "⏳ 处理中…", components: stopRow() }).catch(() => undefined);
    const turnId = randomUUID().slice(0, 12);
    const outDir = outboxPath(binding.workspace, turnId);
    try {
      const staged = await stageAttachments(msg, binding.workspace, turnId, config.maxFileSize);
      const input: CodexPromptInput & object = {
        text: text || undefined,
        imagePaths: staged.filter((file) => file.mimeType.startsWith("image/")).map((file) => file.localPath),
      };
      // A bare slash command (e.g. /compact) must reach Claude unchanged.
      if (staged.length > 0 || !text.startsWith("/")) {
        await ensureOutDir(outDir);
        input.stagedFileInstructions = staged.length > 0
          ? buildFileInstructions(staged, outDir)
          : outputFilesInstruction(outDir);
      }
      if (text) {
        runtime.lastPrompt = text;
      }
      const answer = binding.provider === "claude"
        ? await runClaudeTurn(msg, binding, input)
        : await runCodexTurn(msg, binding, input);
      await working?.delete().catch(() => {});
      if (answer) {
        runtime.lastAnswer = answer;
        await replyWithControls(msg, answer);
      } else if (!text.startsWith("/")) {
        await replyWithControls(msg, "(no reply)");
      }
    } catch (error) {
      await working?.delete().catch(() => {});
      await replyWithControls(msg, `⚠️ ${error instanceof Error ? error.message : String(error)}`).catch(() => {});
    } finally {
      clearInterval(typingTimer);
      runtime.busy = false;
      await sendOutputFiles(msg, outDir).catch((error) => console.error("Discord: failed to send output files", error));
      await cleanupInbox(binding.workspace, turnId);
      const next = runtime.queue.shift();
      if (next) {
        void runTurn(next.msg, next.text);
      }
    }
  };

  // ---- Settings and sessions (shared by text commands and buttons) ----

  const listChannelSessions = (binding: ChannelBinding) => {
    if (binding.provider === "claude") {
      // Claude keeps a folder per working directory, named with every non-alphanumeric
      // character replaced by "-". Names can collide (e.g. Chinese folder names), so filter too.
      const projectDir = path.join(claudeTranscriptRoot, binding.workspace.replace(/[^a-zA-Z0-9]/g, "-"));
      return listClaudeTranscriptSessions(100, projectDir)
        .filter((session) => path.resolve(session.workspace) === binding.workspace)
        .map((session) => ({
          id: session.sessionId,
          title: session.title,
          updatedAt: session.updatedAt,
          current: session.sessionId === binding.claudeSessionId,
        }));
    }
    return listThreads(300)
      .filter((thread) => path.resolve(thread.cwd) === binding.workspace)
      .map((thread) => ({
        id: thread.id,
        title: thread.title || thread.firstUserMessage || thread.id,
        updatedAt: thread.updatedAt.getTime(),
        current: thread.id === binding.codexThreadId,
      }));
  };

  const codexModelsFor = (channelId: string) => codexSessions.get(channelId)?.listModels() ?? listCodexModels();

  const codexEffortsFor = (channelId: string, binding: ChannelBinding): CodexReasoningEffort[] => {
    const modelSlug = codexSessions.get(channelId)?.getInfo().model ?? binding.codexModel ?? registry.getDefaultModel();
    const model = codexModelsFor(channelId).find((candidate) => candidate.slug === modelSlug);
    return model?.supportedReasoningEfforts?.length ? [...model.supportedReasoningEfforts] : [...LEGACY_CODEX_REASONING_EFFORTS];
  };

  /** Apply one setting to a channel; returns the confirmation to show. */
  const applySetting = async (channelId: string, kind: SettingKind, rawValue: string): Promise<string> => {
    const value = rawValue.trim();
    if (kind === "mcp") {
      if (value !== "on" && value !== "off") {
        throw new Error("Use `!mcp on` or `!mcp off`.");
      }
      registry.setCodexMcpEnabled(value === "on");
      for (const session of codexSessions.values()) {
        if (!session.isProcessing()) {
          session.resetBackendClient?.();
        }
      }
      return `Codex MCP servers: ${value.toUpperCase()} (applies from each session's next turn).`;
    }
    const binding = state.channels[channelId];
    if (!binding) {
      throw new Error("This channel is not bound. Use `!bind <path>` or 📁 New project.");
    }
    const live = codexSessions.get(channelId);
    switch (kind) {
      case "verbosity":
        if (!VERBOSITY_CHOICES.includes(value as ProgressDelivery)) {
          throw new Error(`Verbosity is one of: ${VERBOSITY_CHOICES.join(", ")}.`);
        }
        binding.verbosity = value as ProgressDelivery;
        save();
        return `Progress for this channel: ${value}.`;
      case "model":
        requireIdle(channelId);
        if (binding.provider === "claude") {
          if (!/^[a-zA-Z0-9_.:\[\]-]+$/.test(value)) {
            throw new Error("Give a Claude model name, e.g. `!model sonnet`.");
          }
          binding.claudeModel = value === "default" ? undefined : value;
          save();
          // The next turn resumes the same conversation with the new model.
          await disposeClaude(channelId);
          return `Claude model: ${value}.`;
        } else {
          const models = codexModelsFor(channelId);
          const model = models.find((entry) => entry.slug === value)
            ?? models.find((entry) => entry.slug.toLowerCase() === value.toLowerCase() || entry.displayName.toLowerCase() === value.toLowerCase());
          if (!model) {
            throw new Error(`Unknown Codex model \`${value}\`. Send \`!model\` to pick one.`);
          }
          live?.setModel(model.slug);
          binding.codexModel = model.slug;
          save();
          return `Codex model: ${model.displayName} (${model.slug}).`;
        }
      case "effort": {
        if (binding.provider !== "codex") {
          throw new Error("Reasoning effort is only for Codex. Send `!codex` first.");
        }
        requireIdle(channelId);
        const efforts = codexEffortsFor(channelId, binding);
        if (!isCodexReasoningEffort(value) || !efforts.includes(value)) {
          throw new Error(`Effort is one of: ${efforts.join(", ")}.`);
        }
        live?.setReasoningEffort(value);
        binding.codexEffort = value;
        save();
        return `Codex reasoning effort: ${value}.`;
      }
      case "backend":
        requireIdle(channelId);
        if (binding.provider === "claude") {
          if (value !== "sdk" && value !== "pty") {
            throw new Error("Claude backend is `sdk` or `pty`.");
          }
          binding.claudeBackend = value;
          save();
          await disposeClaude(channelId);
          return `Claude backend: ${value} (the conversation continues).`;
        } else {
          const backend = value === "appserver" ? "app-server" : value;
          if (backend !== "sdk" && backend !== "app-server") {
            throw new Error("Codex backend is `sdk` or `app-server`.");
          }
          binding.codexBackend = backend;
          save();
          disposeCodex(channelId);
          return `Codex backend: ${backend} (the thread continues).`;
        }
      case "profile": {
        requireIdle(channelId);
        const profile = config.launchProfiles.find((entry) => entry.id === value);
        if (!profile) {
          throw new Error(`Launch profile is one of: ${config.launchProfiles.map((entry) => entry.id).join(", ")}.`);
        }
        live?.setLaunchProfile(profile.id);
        binding.launchProfileId = profile.id;
        save();
        return `Codex launch profile: ${profile.label} (${profile.sandboxMode} / ${profile.approvalPolicy}). Applies to new Codex threads (\`!new\`).`;
      }
      case "session":
        requireIdle(channelId);
        if (binding.provider === "claude") {
          binding.claudeSessionId = value;
          await disposeClaude(channelId);
        } else {
          binding.codexThreadId = value;
          disposeCodex(channelId);
        }
        save();
        return `Switched to ${binding.provider} session \`${value.slice(0, 8)}\`. The next message continues it.`;
    }
  };

  /** The picker a settings command shows when it has no argument. */
  const settingPicker = (channelId: string, kind: SettingKind) => {
    const binding = state.channels[channelId];
    if (kind === "mcp") {
      const current = registry.getCodexMcpEnabled() ? "on" : "off";
      return { content: `Codex MCP servers: **${current}**`, components: choiceButtons(`${SETTING_PREFIX}mcp:`, ["on", "off"], current) };
    }
    if (!binding) {
      return { content: "This channel is not bound. Use `!bind <path>` or 📁 New project.", components: [] };
    }
    switch (kind) {
      case "verbosity": {
        const current = binding.verbosity ?? config.progressDelivery;
        return {
          content: `Progress for this channel: **${current}**\nedit = one live message, messages = separate messages, none = only the answer.`,
          components: choiceButtons(`${SETTING_PREFIX}verbosity:`, VERBOSITY_CHOICES, current),
        };
      }
      case "model":
        if (binding.provider === "claude") {
          const current = binding.claudeModel ?? "default";
          return {
            content: `Claude model: **${current}**. Any model name also works: \`!model claude-sonnet-4-5\`.`,
            components: choiceButtons(`${SETTING_PREFIX}model:`, CLAUDE_MODEL_CHOICES, current),
          };
        } else {
          const current = codexSessions.get(channelId)?.getInfo().model ?? binding.codexModel ?? registry.getDefaultModel();
          return {
            content: `Codex model: **${current ?? "default"}**`,
            components: choiceMenu(
              `${SETTING_PREFIX}model`,
              "Pick a Codex model…",
              codexModelsFor(channelId).map((model) => ({
                label: model.slug === current ? `✓ ${model.displayName}` : model.displayName,
                value: model.slug,
                description: model.slug,
              })),
            ),
          };
        }
      case "effort": {
        if (binding.provider !== "codex") {
          return { content: "Reasoning effort is only for Codex. Send `!codex` first.", components: [] };
        }
        const current = binding.codexEffort ?? codexSessions.get(channelId)?.getInfo().reasoningEffort;
        return {
          content: `Codex reasoning effort: **${current ?? "default"}**`,
          components: choiceButtons(`${SETTING_PREFIX}effort:`, codexEffortsFor(channelId, binding), current),
        };
      }
      case "backend": {
        const claudeChoice = binding.provider === "claude";
        const current = claudeChoice
          ? binding.claudeBackend ?? config.claudeBackend
          : binding.codexBackend ?? config.codexBackend;
        return {
          content: `${claudeChoice ? "Claude" : "Codex"} backend: **${current}**`,
          components: choiceButtons(`${SETTING_PREFIX}backend:`, claudeChoice ? ["sdk", "pty"] : ["app-server", "sdk"], current),
        };
      }
      case "profile": {
        const current = binding.launchProfileId ?? config.defaultLaunchProfileId;
        return {
          content:
            `Codex launch profile: **${current}**\n` +
            config.launchProfiles.map((profile) => `\`${profile.id}\`: ${profile.label} (${profile.sandboxMode} / ${profile.approvalPolicy})`).join("\n"),
          components: choiceButtons(`${SETTING_PREFIX}profile:`, config.launchProfiles.map((profile) => profile.id), current),
        };
      }
      case "session": {
        const sessions = listChannelSessions(binding);
        if (sessions.length === 0) {
          return { content: `No earlier ${binding.provider} sessions for \`${binding.workspace}\`.`, components: [] };
        }
        const more = sessions.length > SELECT_MENU_LIMIT ? ` (latest ${SELECT_MENU_LIMIT} of ${sessions.length})` : "";
        return {
          content: `${binding.provider} sessions in \`${binding.workspace}\`${more}:`,
          components: choiceMenu(
            `${SETTING_PREFIX}session`,
            "Switch to a session…",
            sessions.map((session) => ({
              label: `${session.current ? "✓ " : ""}${session.title}`,
              value: session.id,
              description: `${formatAge(session.updatedAt)} · ${session.id.slice(0, 8)}`,
            })),
          ),
        };
      }
    }
  };

  // ---- Text commands ----

  const SETTING_COMMANDS: Record<string, SettingKind> = {
    model: "model",
    effort: "effort",
    backend: "backend",
    verbosity: "verbosity",
    profile: "profile",
    launch_profiles: "profile",
    mcp: "mcp",
    sessions: "session",
  };

  const handleCommand = async (msg: ReplyTarget, command: string, arg: string) => {
    const channelId = msg.channelId;
    const binding = state.channels[channelId];
    const runtime = runtimeFor(channelId);

    const settingKind = SETTING_COMMANDS[command];
    if (settingKind) {
      if (arg && settingKind !== "session") {
        await msg.reply(await applySetting(channelId, settingKind, arg));
      } else {
        await msg.reply(settingPicker(channelId, settingKind));
      }
      return;
    }

    switch (command) {
      case "help":
        await replyWithControls(msg, HELP_TEXT);
        return;
      case "settings":
        await msg.reply({ content: "⚙️ 设置", components: settingsRows() });
        return;
      case "panel":
        await msg.reply(panelMessage());
        return;
      case "projects": {
        const lines = Object.entries(state.channels).map(([id, entry]) => `<#${id}> → \`${entry.workspace}\` (${entry.provider})`);
        await sendChunks(msg, lines.length ? lines.join("\n") : "No channels are bound yet. Use 📁 New project in #projects.");
        return;
      }
      case "project": {
        const workspace = resolveProjectPath(arg, config.discordProjectsDir, command);
        if (!msg.guild) {
          return;
        }
        // Put the new channel in the same category; a thread's parent is a channel, not a category.
        const parent = msg.channel.type === ChannelType.GuildText ? msg.channel.parentId : null;
        await msg.reply(await createProjectChannel(msg.guild, parent, workspace));
        return;
      }
      case "bind": {
        const workspace = resolveProjectPath(arg, config.discordProjectsDir, command);
        requireIdle(channelId);
        await bindChannel(channelId, workspace);
        await msg.reply(`Bound this channel to \`${workspace}\` (${state.channels[channelId]!.provider}).`);
        return;
      }
      case "unbind":
        requireIdle(channelId);
        await disposeChannelSessions(channelId);
        delete state.channels[channelId];
        runtimes.delete(channelId);
        save();
        await msg.reply("This channel is no longer bound to a project.");
        return;
      case "status": {
        if (!binding) {
          await msg.reply("This channel is not bound. Use `!bind <path>` or 📁 New project.");
          return;
        }
        const claudeInfo = claudeSessions.get(channelId);
        const codexInfo = codexSessions.get(channelId)?.getInfo();
        const lines = [`Project: \`${binding.workspace}\``, `Agent: ${binding.provider}${runtime.busy ? " (working)" : ""}`];
        if (binding.provider === "claude") {
          lines.push(
            `Model: ${binding.claudeModel ?? config.claudeDefaultModel}`,
            `Backend: ${binding.claudeBackend ?? config.claudeBackend}`,
            `Session: ${claudeInfo?.providerSessionId ?? binding.claudeSessionId ?? "new"}`,
          );
        } else {
          lines.push(
            `Model: ${codexInfo?.model ?? binding.codexModel ?? registry.getDefaultModel() ?? "default"}`,
            `Effort: ${codexInfo?.reasoningEffort ?? binding.codexEffort ?? "default"}`,
            `Backend: ${binding.codexBackend ?? config.codexBackend}`,
            `Launch profile: ${binding.launchProfileId ?? config.defaultLaunchProfileId}`,
            `Thread: ${codexInfo?.threadId ?? binding.codexThreadId ?? "new"}`,
          );
        }
        lines.push(`Progress: ${binding.verbosity ?? config.progressDelivery}`);
        if (runtime.queue.length > 0) {
          lines.push(`Queued messages: ${runtime.queue.length}`);
        }
        await replyWithControls(msg, lines.join("\n"));
        return;
      }
    }

    if (!binding) {
      await msg.reply("This channel is not bound. Use `!bind <path>` or 📁 New project.");
      return;
    }
    switch (command) {
      case "claude":
      case "codex":
        if (command === "claude" && !claude) {
          await msg.reply("Claude provider is disabled (ENABLE_CLAUDE_PROVIDER=false).");
          return;
        }
        requireIdle(channelId);
        binding.provider = command;
        save();
        await msg.reply(`Agent for this channel: ${command}.`);
        return;
      case "new":
      case "clear":
        requireIdle(channelId);
        if (command === "clear") {
          await disposeChannelSessions(channelId);
          binding.claudeSessionId = undefined;
          binding.codexThreadId = undefined;
          runtimes.delete(channelId);
        } else if (binding.provider === "claude") {
          await disposeClaude(channelId);
          binding.claudeSessionId = undefined;
        } else {
          disposeCodex(channelId);
          binding.codexThreadId = undefined;
        }
        save();
        await msg.reply(
          command === "clear"
            ? "Cleared this channel's Claude and Codex conversations. Settings are kept."
            : `Started a fresh ${binding.provider} conversation.`,
        );
        return;
      case "stop":
      case "abort": {
        const dropped = runtime.queue.length;
        runtime.queue = [];
        if (!runtime.busy) {
          await msg.reply(dropped ? `Cleared ${dropped} queued message(s).` : "Nothing is running.");
          return;
        }
        const descriptor = claudeSessions.get(channelId);
        if (binding.provider === "claude" && descriptor) {
          await claude?.abort(descriptor.id);
        } else {
          await codexSessions.get(channelId)?.abort();
        }
        await msg.reply(`Stopping.${dropped ? ` Cleared ${dropped} queued message(s).` : ""}`);
        return;
      }
      case "steer": {
        if (!arg) {
          await msg.reply("Usage: `!steer <instruction>`");
          return;
        }
        if (!runtime.busy) {
          await msg.reply("Nothing is running, so this goes in as a new message.");
          await runTurn(msg, arg);
          return;
        }
        if (binding.provider === "claude") {
          const descriptor = claudeSessions.get(channelId);
          if (!descriptor || !claude?.streamInput) {
            throw new Error("This Claude session cannot be steered yet.");
          }
          await claude.streamInput(descriptor.id, { text: arg });
        } else {
          const session = codexSessions.get(channelId);
          if (!session?.steer) {
            throw new Error("Steering Codex needs the app-server backend (`!backend app-server`).");
          }
          await session.steer(arg);
        }
        await msg.reply("↪️ Steer sent.");
        return;
      }
      case "retry":
        if (!runtime.lastPrompt) {
          await msg.reply("Nothing to retry yet.");
          return;
        }
        await runTurn(msg, runtime.lastPrompt);
        return;
      case "last":
        await sendChunks(msg, runtime.lastAnswer ?? "No reply in this channel since the bot started.");
        return;
      case "fork": {
        requireIdle(channelId);
        if (binding.provider === "claude") {
          const descriptor = await getClaudeSession(channelId, binding);
          const forked = await claude!.forkSession(descriptor.id);
          // The source id stays saved until the fork's first turn reveals its own id,
          // so a restart before then resumes the source rather than losing context.
          claudeSessions.set(channelId, forked);
          await claude!.dispose(descriptor.id).catch(() => {});
        } else {
          const session = await getCodexSession(channelId, binding);
          if (!session.forkThread) {
            throw new Error("Forking Codex needs the app-server backend (`!backend app-server`).");
          }
          const info = await session.forkThread();
          binding.codexThreadId = info.threadId ?? binding.codexThreadId;
          save();
        }
        await msg.reply(`Forked the ${binding.provider} conversation. The next message continues in the fork.`);
        return;
      }
      case "handback": {
        const folder = shellQuote(binding.workspace);
        if (binding.provider === "claude") {
          const id = claudeSessions.get(channelId)?.providerSessionId ?? binding.claudeSessionId;
          await msg.reply(id ? `\`\`\`\ncd ${folder} && claude --resume ${id}\n\`\`\`` : "No Claude session here yet.");
        } else {
          const id = codexSessions.get(channelId)?.getInfo().threadId ?? binding.codexThreadId;
          await msg.reply(id ? `\`\`\`\ncd ${folder} && codex resume ${id}\n\`\`\`` : "No Codex thread here yet.");
        }
        return;
      }
      case "history": {
        if (binding.provider !== "codex") {
          await msg.reply("History is available for Codex. For Claude, use `!handback` to open the session in a terminal.");
          return;
        }
        const threadId = codexSessions.get(channelId)?.getInfo().threadId ?? binding.codexThreadId;
        const messages = threadId ? readThreadHistory(threadId, 8) : [];
        await sendChunks(
          msg,
          messages.length
            ? messages
              .map((entry) => `**${entry.role === "assistant" ? "Assistant" : "User"}:** ${entry.text.slice(0, 400)}`)
              .join("\n\n")
            : "No Codex history for this channel yet.",
        );
        return;
      }
      default:
        await msg.reply(`Unknown command \`!${command}\`. Send \`!help\`.`);
    }
  };

  // ---- Discord wiring ----

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  });

  client.on(Events.InteractionCreate, (interaction) => {
    if (
      !interaction.inCachedGuild() ||
      !(interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit())
    ) {
      return;
    }
    void (async () => {
      if (!allowed.has(interaction.user.id)) {
        await interaction.reply({ content: "You are not allowed to use this bot.", flags: MessageFlags.Ephemeral });
        return;
      }
      const userId = interaction.user.id;
      const channel = interaction.channel;
      const parent = channel?.type === ChannelType.GuildText ? channel.parentId : null;
      const browser = browsers.get(userId) ?? { dir: config.discordProjectsDir, page: 0 };
      browsers.set(userId, browser);
      const showBrowser = () => renderFolderBrowser(browser, boundFolders());

      // Control buttons run the same code as the typed `!` command.
      if (interaction.isButton() && interaction.customId.startsWith(COMMAND_PREFIX)) {
        if (!channel) {
          return;
        }
        await interaction.deferUpdate();
        const target: ReplyTarget = {
          channelId: interaction.channelId,
          channel,
          guild: interaction.guild,
          attachments: new Collection(),
          reply: (options) => channel.send(options),
        };
        await handleCommand(target, interaction.customId.slice(COMMAND_PREFIX.length), "").catch((error: unknown) =>
          channel.send(`⚠️ ${error instanceof Error ? error.message : String(error)}`),
        );
        return;
      }

      // Permission prompts and settings pickers.
      if (interaction.isButton() || interaction.isStringSelectMenu()) {
        const permission = CLAUDE_PERMISSION_CALLBACK.exec(interaction.customId);
        if (permission) {
          if (permissionPrompts.answer(permission[2]!, permission[1]!)) {
            await interaction.deferUpdate();
          } else {
            await interaction.reply({ content: "This request has already been answered or expired.", flags: MessageFlags.Ephemeral });
          }
          return;
        }
        if (interaction.customId.startsWith(SETTING_PREFIX)) {
          const rest = interaction.customId.slice(SETTING_PREFIX.length);
          const [kind, ...valueParts] = rest.split(":");
          const value = interaction.isStringSelectMenu() ? interaction.values[0] ?? "" : valueParts.join(":");
          // Ending a session can outlast Discord's 3-second reply window.
          await interaction.deferUpdate();
          const result = await applySetting(interaction.channelId, kind as SettingKind, value).catch(
            (error: unknown) => `⚠️ ${error instanceof Error ? error.message : String(error)}`,
          );
          await interaction.editReply({ content: result, components: [] });
          return;
        }
      }

      if (interaction.isButton()) {
        switch (interaction.customId) {
          case NEW_PROJECT_BUTTON_ID:
            browser.dir = config.discordProjectsDir;
            browser.page = 0;
            await interaction.reply({ ...showBrowser(), flags: MessageFlags.Ephemeral });
            return;
          case BROWSE_UP_ID:
            browser.dir = path.dirname(browser.dir);
            browser.page = 0;
            await interaction.update(showBrowser());
            return;
          case BROWSE_PREV_ID:
          case BROWSE_NEXT_ID:
            browser.page += interaction.customId === BROWSE_NEXT_ID ? 1 : -1;
            await interaction.update(showBrowser());
            return;
          case BROWSE_PICK_ID: {
            await interaction.deferUpdate();
            const result = await createProjectChannel(interaction.guild, parent, browser.dir).catch(
              (error: unknown) => `⚠️ ${error instanceof Error ? error.message : String(error)}`,
            );
            browsers.delete(userId);
            await interaction.editReply({ content: result, components: [] });
            return;
          }
          case BROWSE_TYPE_ID:
            await interaction.showModal(
              textModal(NEW_PROJECT_MODAL_ID, "New project", NEW_PROJECT_PATH_INPUT_ID, "Folder path", "~/code/my-app"),
            );
            return;
          case BROWSE_NEW_FOLDER_ID:
            await interaction.showModal(
              textModal(
                NEW_FOLDER_MODAL_ID,
                "New folder",
                NEW_FOLDER_NAME_INPUT_ID,
                `Name (created in ${path.basename(browser.dir) || browser.dir})`.slice(0, 45),
                "my-new-board",
              ),
            );
            return;
        }
        return;
      }
      if (interaction.isStringSelectMenu() && interaction.customId === BROWSE_SELECT_ID) {
        const name = listSubfolders(browser.dir)[Number(interaction.values[0])];
        if (name) {
          browser.dir = path.join(browser.dir, name);
          browser.page = 0;
        }
        await interaction.update(showBrowser());
        return;
      }
      if (interaction.isModalSubmit()) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          if (interaction.customId === NEW_FOLDER_MODAL_ID) {
            const workspace = createSubfolder(browser.dir, interaction.fields.getTextInputValue(NEW_FOLDER_NAME_INPUT_ID));
            browsers.delete(userId);
            await interaction.editReply(`📁 Created \`${workspace}\`.\n${await createProjectChannel(interaction.guild, parent, workspace)}`);
          } else if (interaction.customId === NEW_PROJECT_MODAL_ID) {
            const workspace = resolveProjectPath(
              interaction.fields.getTextInputValue(NEW_PROJECT_PATH_INPUT_ID),
              config.discordProjectsDir,
              "project",
            );
            await interaction.editReply(await createProjectChannel(interaction.guild, parent, workspace));
          }
        } catch (error) {
          await interaction.editReply(`⚠️ ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    })().catch((error) => console.error("Discord: interaction failed", error));
  });

  client.on(Events.MessageCreate, (msg) => {
    if (msg.author.bot || !msg.inGuild() || !allowed.has(msg.author.id)) {
      return;
    }
    const text = msg.content.trim();
    void (async () => {
      try {
        const command = /^!([a-z_]+)(?:\s+([\s\S]*))?$/i.exec(text);
        if (command) {
          await handleCommand(msg, command[1]!.toLowerCase(), (command[2] ?? "").trim());
          return;
        }
        if (!state.channels[msg.channelId] || (!text && msg.attachments.size === 0)) {
          return;
        }
        await runTurn(msg, text);
      } catch (error) {
        await msg.reply(`⚠️ ${error instanceof Error ? error.message : String(error)}`).catch(() => {});
      }
    })();
  });

  const ready = new Promise<void>((resolve) => client.once(Events.ClientReady, () => resolve()));
  await client.login(config.discordBotToken);
  await ready;
  for (const guild of client.guilds.cache.values()) {
    await ensurePanel(guild).catch((error: unknown) =>
      console.error(`Discord: could not set up #${PANEL_CHANNEL_NAME} in ${guild.name}:`, error),
    );
  }
  console.log(`Discord bot connected as ${client.user?.tag} (${Object.keys(state.channels).length} bound channel(s))`);

  return {
    async stop() {
      for (const channelId of [...claudeSessions.keys(), ...codexSessions.keys()]) {
        await disposeChannelSessions(channelId);
      }
      await client.destroy();
    },
  };
}

function textModal(modalId: string, title: string, inputId: string, label: string, placeholder: string) {
  return new ModalBuilder()
    .setCustomId(modalId)
    .setTitle(title)
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId(inputId)
          .setLabel(label)
          .setPlaceholder(placeholder)
          .setStyle(TextInputStyle.Short)
          .setMaxLength(300)
          .setRequired(true),
      ),
    );
}

function loadState(filePath: string): DiscordState {
  if (!existsSync(filePath)) {
    return { version: 1, channels: {}, panels: {} };
  }
  const parsed = parseJsonFileText<Partial<DiscordState>>(readFileSync(filePath, "utf8"));
  return { version: 1, channels: parsed.channels ?? {}, panels: parsed.panels ?? {} };
}

function saveState(filePath: string, state: DiscordState): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmpPath, filePath);
}
