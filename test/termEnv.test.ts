import { stringEnv } from "../src/adapters/cli/termCommand";

/**
 * W13 — `term new`·restore·PC 연결이 새 세션에 넘기는 환경. Agent(Claude Code·Codex) 안에서 부르면 그 Agent 세션에 딸린 표지가
 * 새 세션에 물려 새 claude 가 «Transcript saving is off» 가 됐다(11-27 실측 — env -i 로 피함). 세션에 딸린 이름만 빼고 나머지는 그대로.
 */
describe("stringEnv — 새 세션이 받을 환경", () => {
  it("부모 Agent 세션의 표지(CLAUDE_CODE_SESSION_ID·CODEX_THREAD_ID 등)는 빼고 · 계정·설정·사용자 값(CLAUDE_CONFIG_DIR·OPENAI_API_KEY·PATH)과 문자열 아닌 값 규칙은 그대로", () => {
    const env = stringEnv({
      PATH: "/usr/bin",
      HOME: "/h",
      CLAUDE_CONFIG_DIR: "/h/.claude-x",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "s",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_CHILD_SESSION: "1",
      CLAUDE_CODE_CHILD_NOTES_DIR: "/n",
      CLAUDE_CODE_MESSAGING_SOCKET: "/m",
      CLAUDE_CODE_MESSAGING_TOKEN: "t",
      CLAUDE_CODE_SESSION_ATTENDED: "1",
      CLAUDE_CODE_EXECPATH: "/x",
      CLAUDE_PID: "1",
      CLAUDE_EFFORT: "high",
      CODEX_CI: "1",
      CODEX_SESSION_ID: "c",
      CODEX_THREAD_ID: "th",
      CODEX_TOOL_CALL_ID: "tc",
      CODEX_VERSION: "0",
      CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS: "1",
      OPENAI_API_KEY: "k",
      UNDEFINED_ONE: undefined,
    });
    expect(Object.keys(env).sort()).toEqual([
      "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CONFIG_DIR", "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS", "HOME", "OPENAI_API_KEY", "PATH",
    ]);
  });
});
