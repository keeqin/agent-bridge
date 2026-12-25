import { describe, expect, it } from "vitest";
import { explicitClaudeModel } from "../src/providers/claude-adapter.js";

describe("explicitClaudeModel", () => {
  it("returns undefined so Claude Code uses its own default model", () => {
    expect(explicitClaudeModel(undefined)).toBeUndefined();
    expect(explicitClaudeModel("")).toBeUndefined();
    expect(explicitClaudeModel("default")).toBeUndefined();
    expect(explicitClaudeModel(" Default ")).toBeUndefined();
  });

  it("keeps an explicitly chosen model", () => {
    expect(explicitClaudeModel("opus")).toBe("opus");
    expect(explicitClaudeModel(" claude-sonnet-5-5 ")).toBe("claude-sonnet-5-5");
  });
});
