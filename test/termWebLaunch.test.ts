import { fullAccessMode, webCommand, webModeArgs, webModeIds, webOptionsProblem, WEB_COMMAND_MAX_CHARS } from "../src/core/term/webLaunch";

/**
 * 웹 표준 선택 → 원래 명령(총괄 웹·resume «2.1» 표 · 결재 1). ★이 표는 front terminalSessionOptions 의 계약 시험과 같은 예시다 — 한쪽만 바꾸지 않는다.
 */
const CONTRACT: [tool: "claude" | "agy", options: Parameters<typeof webCommand>[1], argv: string[]][] = [
  ["claude", { mode: "mine" }, ["claude"]],
  ["claude", { mode: "manual" }, ["claude", "--permission-mode", "manual"]],
  ["claude", { mode: "plan" }, ["claude", "--permission-mode", "plan"]],
  ["claude", { mode: "acceptEdits" }, ["claude", "--permission-mode", "acceptEdits"]],
  ["claude", { mode: "auto" }, ["claude", "--permission-mode", "auto"]],
  ["claude", { mode: "bypassPermissions", model: "claude-opus-5-5", effort: "xhigh" },
    ["claude", "--permission-mode", "bypassPermissions", "--model", "claude-opus-5-5", "--effort", "xhigh"]],
  ["agy", { mode: "mine" }, ["agy"]],
  ["agy", { mode: "plan" }, ["agy", "--mode", "plan"]],
  ["agy", { mode: "acceptEdits", effort: "low" }, ["agy", "--mode", "accept-edits", "--effort", "low"]],
  ["agy", { mode: "auto", model: "us.anthropic/claude[1m]@v:2" }, ["agy", "--mode", "auto", "--model", "us.anthropic/claude[1m]@v:2"]],
  ["agy", { mode: "bypassPermissions", effort: "high" }, ["agy", "--dangerously-skip-permissions", "--effort", "high"]],
];

describe("webLaunch — 웹 선택의 검증과 원래 명령", () => {
  it("계약 표 — mode·model·effort 순서 그대로의 argv", () => {
    for (const [tool, options, argv] of CONTRACT) {
      expect({ tool, options, problem: webOptionsProblem(tool, options), argv: webCommand(tool, options) }).toEqual({ tool, options, problem: undefined, argv });
    }
  });

  it("«모두 허용» — 도구마다 하나 · 작업 세션(term new --permission)이 고를 수 있는 이름은 웹의 방식 이름 그대로", () => {
    expect((["claude", "codex", "agy"] as const).map((tool) => webModeArgs(tool, fullAccessMode(tool)))).toEqual([
      ["--permission-mode", "bypassPermissions"], ["--dangerously-bypass-approvals-and-sandbox"], ["--dangerously-skip-permissions"]]);
    expect(webModeIds("claude")).toEqual(["mine", "manual", "plan", "acceptEdits", "auto", "bypassPermissions"]);
    expect(webModeIds("codex")).toEqual(["mine", "readOnly", "workspace", "network", "approveForMe", "fullAccess"]);
    expect(webModeIds("agy")).toEqual(["mine", "plan", "acceptEdits", "auto", "bypassPermissions"]);
    for (const tool of ["claude", "codex", "agy"] as const) expect(webModeArgs(tool, "mine")).toEqual([]);
  });

  it("거절 — 도구에 없는 mode·모델 문법·추론 수준·2,000자 초과", () => {
    for (const [tool, options] of [
      ["agy", { mode: "manual" }],
      ["agy", { mode: "fullAccess" }],
      ["claude", { mode: "default" }],
      ["claude", { mode: "toString" }],
      ["claude", { mode: "mine", model: "" }],
      ["claude", { mode: "mine", model: "-x" }],
      ["claude", { mode: "mine", model: "a b" }],
      ["claude", { mode: "mine", model: "a'b" }],
      ["claude", { mode: "mine", model: "모델" }],
      ["claude", { mode: "mine", effort: "minimal" as never }],
      ["claude", { mode: "mine", model: "m".repeat(WEB_COMMAND_MAX_CHARS) }],
    ] as const) {
      expect({ tool, options, problem: typeof webOptionsProblem(tool, options) }).toEqual({ tool, options, problem: "string" });
    }
  });
});
