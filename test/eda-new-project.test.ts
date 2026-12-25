import { describe, expect, it } from "vitest";
import {
  buildEdaPrompt,
  EDA_DEFAULT_PROMPT,
  NEW_PROJECT_CALLBACK,
  newEdaDraft,
  safeUploadName,
  stripLeadingBotTag,
} from "../src/eda-new-project.js";

describe("EDA new project flow", () => {
  it("strips the @bot tag inserted by the fill-input button", () => {
    expect(stripLeadingBotTag("@exampleBot 画个电路", "exampleBot")).toBe("画个电路");
    expect(stripLeadingBotTag("@examplebot   画个电路 ", "exampleBot")).toBe("画个电路");
    expect(stripLeadingBotTag("画个电路", "exampleBot")).toBe("画个电路");
  });

  it("keeps Chinese file names but removes path parts", () => {
    expect(safeUploadName("汽车尾灯.eprj3", 1)).toBe("01-汽车尾灯.eprj3");
    expect(safeUploadName("../../etc/passwd", 2)).toBe("02-passwd");
    expect(safeUploadName("C:\\dir\\a:b.png", 3)).toBe("03-a_b.png");
    expect(safeUploadName("", 4)).toBe("04-file");
  });

  it("builds a prompt with the projects folder, naming rule and uploads", () => {
    const draft = newEdaDraft();
    draft.prompt = "做一个LED闪烁电路";
    draft.uploads.push({ originalName: "参考图1.jpg", localPath: "/tmp/x/01-参考图1.jpg", sizeBytes: 10 });
    const prompt = buildEdaPrompt(draft, "/Users/me/Documents/LCEDA-Pro/projects");
    expect(prompt.startsWith("做一个LED闪烁电路")).toBe(true);
    expect(prompt).toContain("工作目录：/Users/me/Documents/LCEDA-Pro/projects");
    expect(prompt).toContain("以电路功能命名的项目文件夹");
    expect(prompt).toContain("- 参考图1.jpg → /tmp/x/01-参考图1.jpg");
  });

  it("falls back to the default prompt and omits the upload section when empty", () => {
    const prompt = buildEdaPrompt(newEdaDraft(), "/p");
    expect(prompt.startsWith(EDA_DEFAULT_PROMPT)).toBe(true);
    expect(prompt).not.toContain("上传了以下参考文件");
  });

  it("fits Telegram's 256-char inline query limit and matches callbacks", () => {
    expect(EDA_DEFAULT_PROMPT.length).toBeLessThanOrEqual(256);
    expect(NEW_PROJECT_CALLBACK.test("np:eda")).toBe(true);
    expect(NEW_PROJECT_CALLBACK.test("np:other")).toBe(false);
  });
});
