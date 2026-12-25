import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

/**
 * "🆕 新会话" flow: pick 嘉立创EDA工程 or a plain session.
 *
 * EDA flow per Telegram context:
 *   awaiting_prompt -> user sends the (editable) prompt
 *   collecting      -> user uploads reference images / unfinished project files
 *   start button    -> a fresh Claude session in the EDA projects folder gets
 *                      the prompt plus the uploaded file list
 */

export const EDA_DEFAULT_PROMPT =
  "用嘉立创eda专业版无头模式，完成原理图和pcb的绘制。原理图用嘉立创默认模版，封装用立创商城的常用封装，确保库存充足。完成pcb工程后，检查drc和dfm，确保无警告无错误。";

export const NEW_PROJECT_CALLBACK = /^np:(eda|plain|go|cancel)$/;

export function defaultEdaProjectsDir(): string {
  return path.join(os.homedir(), "Documents", "LCEDA-Pro", "projects");
}

export interface EdaUpload {
  originalName: string;
  localPath: string;
  sizeBytes: number;
}

export interface EdaDraft {
  id: string;
  stage: "awaiting_prompt" | "collecting";
  prompt: string;
  uploads: EdaUpload[];
  createdAt: number;
}

export function newEdaDraft(): EdaDraft {
  return {
    id: randomUUID().slice(0, 12),
    stage: "awaiting_prompt",
    prompt: "",
    uploads: [],
    createdAt: Date.now(),
  };
}

/** The "fill input box" button inserts "@bot <prompt>"; drop that tag. */
export function stripLeadingBotTag(text: string, botUsername: string | undefined): string {
  const trimmed = text.trim();
  if (!botUsername) {
    return trimmed;
  }
  const tag = `@${botUsername}`;
  return trimmed.toLowerCase().startsWith(tag.toLowerCase()) ? trimmed.slice(tag.length).trim() : trimmed;
}

/** Keeps Chinese and other Unicode names readable; removes path separators and control chars. */
export function safeUploadName(name: string, index: number): string {
  const base = path.basename(name.replace(/\\/g, "/"));
  const cleaned = base.replace(/[\u0000-\u001f/:]/g, "_").replace(/^\.+/, "").trim();
  const prefix = String(index).padStart(2, "0");
  return `${prefix}-${cleaned || "file"}`;
}

export function edaInboxDir(stateWorkspace: string, draftId: string): string {
  return path.join(stateWorkspace, ".telecode", "inbox", `eda-${draftId}`);
}

export function buildEdaPrompt(draft: EdaDraft, projectsDir: string): string {
  const lines = [
    draft.prompt.trim() || EDA_DEFAULT_PROMPT,
    "",
    `工作目录：${projectsDir}`,
    "请先根据电路功能，在工作目录下新建一个以电路功能命名的项目文件夹（例如“汽车尾灯控制电路”），本次工程的所有文件都放在这个文件夹里，不要改动其他已有项目。",
  ];
  if (draft.uploads.length > 0) {
    lines.push(
      "",
      "用户上传了以下参考文件（已保存在本机）。请先逐个查看：参考图用来理解需求；如果是未完成的工程，把它复制到新项目文件夹里，在其基础上继续完成。",
    );
    for (const upload of draft.uploads) {
      lines.push(`- ${upload.originalName} → ${upload.localPath}`);
    }
  }
  return lines.join("\n");
}

export function describeDraft(draft: EdaDraft): string {
  const count = draft.uploads.length;
  const files = count === 0
    ? "还没有上传文件。"
    : `已收到 ${count} 个文件：${draft.uploads.map((upload) => upload.originalName).join("、")}`;
  return [
    "✅ 已收到提示词。",
    files,
    "现在可以继续上传参考图或未完成的工程文件（可多个），也可以再发文字补充要求。",
    "全部发完后点 ▶️ 开始工作。",
  ].join("\n");
}
