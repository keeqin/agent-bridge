import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Message } from "discord.js";

import {
  channelNameForWorkspace,
  COMMAND_PREFIX,
  choiceButtons,
  controlRows,
  createProgress,
  settingsRows,
  stopRow,
  createSubfolder,
  shellQuote,
  listSubfolders,
  resolveProjectPath,
  splitDiscordMessage,
  stageAttachments,
} from "../src/discord-ui.js";

describe("splitDiscordMessage", () => {
  it("keeps short text in one message", () => {
    expect(splitDiscordMessage("hello")).toEqual(["hello"]);
  });

  it("splits on newlines within the limit", () => {
    const chunks = splitDiscordMessage("aaaa\nbbbb\ncccc", 12);
    expect(chunks.every((chunk) => chunk.length <= 12)).toBe(true);
    expect(chunks.join("\n")).toBe("aaaa\nbbbb\ncccc");
  });

  it("closes and reopens a code block cut by a split", () => {
    const text = ["```ts", ...Array.from({ length: 20 }, (_, i) => `line ${i}`), "```"].join("\n");
    const chunks = splitDiscordMessage(text, 60);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(60);
      expect((chunk.match(/^```/gm) ?? []).length % 2).toBe(0);
    }
    expect(chunks[1]!.startsWith("```ts\n")).toBe(true);
  });
});

describe("resolveProjectPath", () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "telecode-discord-"));
    mkdirSync(path.join(base, "my-app"));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("resolves relative to the projects dir", () => {
    expect(resolveProjectPath("my-app", base, "bind")).toBe(path.join(base, "my-app"));
    expect(resolveProjectPath("`my-app`", base, "bind")).toBe(path.join(base, "my-app"));
  });

  it("rejects missing folders and empty input", () => {
    expect(() => resolveProjectPath("nope", base, "bind")).toThrow(/Folder not found/);
    expect(() => resolveProjectPath("  ", base, "project")).toThrow("e.g. `!project ~/code/my-app`");
  });
});

describe("channelNameForWorkspace", () => {
  it("makes a Discord-friendly channel name", () => {
    expect(channelNameForWorkspace("/x/My App.v2")).toBe("my-app-v2");
    expect(channelNameForWorkspace("/x/项目 一")).toBe("项目-一");
  });
});

describe("stageAttachments", () => {
  let workspace: string;
  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "telecode-discord-stage-"));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(workspace, { recursive: true, force: true });
  });

  const fakeMessage = (attachments: Array<{ name: string; size: number; contentType: string | null }>) =>
    ({
      attachments: new Map(attachments.map((a, i) => [String(i), { ...a, url: `https://cdn.test/${a.name}` }])),
    }) as unknown as Message;

  it("downloads attachments into the turn inbox", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("hello")));
    const staged = await stageAttachments(
      fakeMessage([{ name: "my notes.txt", size: 5, contentType: null }]),
      workspace,
      "turn1",
      1024,
    );
    expect(staged).toHaveLength(1);
    expect(staged[0]!.safeName).toBe("my_notes.txt");
    expect(staged[0]!.mimeType).toBe("application/octet-stream");
    expect(readFileSync(staged[0]!.localPath, "utf8")).toBe("hello");
  });

  it("rejects an attachment over the size limit before downloading", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      stageAttachments(fakeMessage([{ name: "big.png", size: 4096, contentType: "image/png" }]), workspace, "turn2", 1024),
    ).rejects.toThrow(/too large/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("listSubfolders", () => {
  it("lists visible folders sorted, skipping files and dot-folders", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "telecode-discord-list-"));
    try {
      for (const name of ["zeta", "alpha", ".git"]) {
        mkdirSync(path.join(dir, name));
      }
      writeFileSync(path.join(dir, "notes.txt"), "x");
      expect(listSubfolders(dir)).toEqual(["alpha", "zeta"]);
      expect(listSubfolders(path.join(dir, "missing"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createSubfolder", () => {
  it("creates a plain folder and rejects unsafe or existing names", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "telecode-discord-mkdir-"));
    try {
      expect(createSubfolder(dir, " 新电路板 ")).toBe(path.join(dir, "新电路板"));
      expect(listSubfolders(dir)).toEqual(["新电路板"]);
      expect(() => createSubfolder(dir, "新电路板")).toThrow(/already exists/);
      for (const bad of ["", "..", ".hidden", "a/b", "a\\b", "a:b"]) {
        expect(() => createSubfolder(dir, bad)).toThrow(/plain folder name/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createProgress", () => {
  const fakeChannel = () => {
    const sent: string[] = [];
    const edits: string[] = [];
    const msg = {
      channel: {
        send: vi.fn(async (content: string) => {
          sent.push(content);
          return { edit: vi.fn(async (next: string) => void edits.push(next)) };
        }),
      },
    } as unknown as Message;
    return { msg, sent, edits };
  };

  it("messages mode posts narration, and tool lines only when tool verbosity allows", async () => {
    const { msg, sent } = fakeChannel();
    const progress = createProgress(msg, "messages", "errors-only");
    await progress.narration("Looking at the board");
    await progress.tool("🔧 Bash", false);
    await progress.tool("❌ Bash failed", true);
    await progress.finish();
    expect(sent).toEqual(["Looking at the board", "❌ Bash failed"]);
  });

  it("edit mode keeps one message and marks it done", async () => {
    vi.useFakeTimers();
    try {
      const { msg, sent, edits } = fakeChannel();
      const progress = createProgress(msg, "edit", "summary");
      await progress.tool("🔧 Read", false);
      await vi.advanceTimersByTimeAsync(2000);
      await progress.tool("🔧 Edit", false);
      await progress.finish();
      expect(sent).toEqual(["⏳ Working…\n🔧 Read"]);
      expect(edits.at(-1)).toBe("✅ Done\n🔧 Read\n🔧 Edit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("none mode sends nothing", async () => {
    const { msg, sent } = fakeChannel();
    const progress = createProgress(msg, "none", "all");
    await progress.narration("hi");
    await progress.tool("❌ x", true);
    await progress.finish();
    expect(sent).toEqual([]);
  });
});

describe("choiceButtons", () => {
  it("wraps at five per row and marks the current value", () => {
    const rows = choiceButtons("p:", ["a", "b", "c", "d", "e", "f"], "b").map((row) => row.toJSON());
    expect(rows).toHaveLength(2);
    expect(rows[0]!.components).toHaveLength(5);
    const labels = rows.flatMap((row) => row.components.map((button) => (button as { label?: string }).label));
    expect(labels).toContain("✓ b");
    expect((rows[1]!.components[0] as { custom_id?: string }).custom_id).toBe("p:f");
  });
});

describe("shellQuote", () => {
  it("quotes spaces and single quotes", () => {
    expect(shellQuote("/x/it's a dir")).toBe("'/x/it'\\''s a dir'");
  });
});

describe("control buttons", () => {
  it("fit Discord's row limits and all run commands", () => {
    const rows = [...controlRows(), ...settingsRows(), ...stopRow()].map((row) => row.toJSON());
    for (const row of rows) {
      expect(row.components.length).toBeLessThanOrEqual(5);
    }
    const ids = rows.flatMap((row) => row.components.map((button) => (button as { custom_id: string }).custom_id));
    expect(ids.every((id) => id.startsWith(COMMAND_PREFIX))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
