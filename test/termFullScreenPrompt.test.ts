import headless from "@xterm/headless";
import { compute } from "../src/core/term/compute";
import { trackScreenFlags } from "../src/core/term/screen";
import {
  AUTO_MODE, CLAUDE_PROMPT, CODEX_BLANK, DESIGNATED, SUGGESTION, WORKING_MODE, WORKING_PROMPT, claudeDone, claudeIdle, claudeRule, claudeWorking,
  codexIdle, codexRule, codexShortcuts, paint, teamRule, teammatesRule,
} from "./fixtures/fullScreenPrompts";

/** 고정본 한 장을 그려 새 판독(inspectPrompt)과 옛 판독(prompt)을 함께 돌려준다. */
async function judge(cols: number, rows: number, output: string): Promise<{ inspect: string; prompt: string }> {
  const terminal = new headless.Terminal({ cols, rows, allowProposedApi: true });
  const flags = trackScreenFlags(terminal);
  await new Promise<void>((resolve) => terminal.write(output, resolve));
  const view = { terminal, flags };
  const result = { inspect: compute.inspectPrompt!(view), prompt: compute.prompt(view) };
  terminal.dispose();
  return result;
}
const inspect = async (cols: number, rows: number, output: string): Promise<string> => (await judge(cols, rows, output)).inspect;
const claude = (output: string): Promise<string> => inspect(80, 24, output);

describe("전체 화면 입력란 판독(0.21.1 웹 보내기 03)", () => {
  it("지정 8장(Claude 자동 4·권한 우회 1·Codex 3)은 새 판독에서 빈칸 · 옛 판독은 그대로 판정 불가(옛 holder 호환)", async () => {
    for (const shot of DESIGNATED) {
      expect(await judge(shot.cols, shot.rows, shot.output), shot.name).toEqual({ inspect: "blank", prompt: "unknown" });
    }
  });

  it("작업 중 팀원 안내 화면(105×90 · 회색 화살표 · 작업 목록)은 빈칸 · 회색 제안(/compact)은 작업 중·완료 뒤 모두 빈칸이 아니다", async () => {
    expect(await inspect(105, 90, claudeWorking())).toBe("blank");
    expect(await inspect(105, 90, claudeWorking(`${WORKING_PROMPT}${SUGGESTION}`))).toBe("draft");
    expect(await inspect(105, 90, claudeDone(`${CLAUDE_PROMPT}${SUGGESTION}`))).toBe("draft");
    expect(await inspect(105, 90, claudeDone(CLAUDE_PROMPT))).toBe("blank");
  });

  it("초안 — 입력란에 글·커서 이동·여러 줄·다른 안내 문구·흐리지 않은 안내", async () => {
    expect(await claude(claudeIdle(AUTO_MODE, {}, `${CLAUDE_PROMPT}BODY`, 6))).toBe("draft");
    expect(await claude(claudeIdle(AUTO_MODE, {}, CLAUDE_PROMPT, 3))).toBe("draft");
    expect(await claude(claudeIdle(AUTO_MODE, {}, `${CLAUDE_PROMPT} `))).toBe("draft");
    expect(await claude(paint(80, 24, { 18: claudeRule(80), 19: `${CLAUDE_PROMPT}first`, 20: "  second", 21: claudeRule(80), 22: "status", 23: AUTO_MODE },
      [20, 8]))).toBe("draft");
    expect(await inspect(80, 24, codexIdle(80, 24, 19, ["  model"], 2, {}, "› BODY", 6))).toBe("draft");
    expect(await inspect(80, 24, codexIdle(80, 24, 19, ["  model"], 2, {}, "\x1b[1m›\x1b[0m \x1b[2mExplain this codebase\x1b[0m"))).toBe("draft");
    expect(await inspect(80, 24, codexIdle(80, 24, 19, ["  model"], 2, {}, "\x1b[1m›\x1b[0m Ask Codex to do anything"))).toBe("draft");
  });

  it("P0 — 승인·목록이 보이면 뒤에 정상 입력란·보이는 커서가 남아 있어도 판정 불가(Claude·Codex 공개 승인창 · 둘째 행 선택 · 확인 안내)", async () => {
    const claudeMenu = { 13: "Do you want to proceed?", 14: "❯ 1. Yes", 15: "  2. No", 17: "Esc to cancel · Tab to amend" };
    expect(await claude(claudeIdle(AUTO_MODE, claudeMenu))).toBe("unknown");
    expect(await claude(claudeIdle(AUTO_MODE, { 14: "  1. Yes", 15: "❯ 2. No" }))).toBe("unknown");
    expect(await claude(claudeIdle(AUTO_MODE, { 17: "Esc to cancel" }))).toBe("unknown");
    expect(await inspect(80, 24, codexIdle(80, 24, 19, ["  model"], 2, { 12: "› 1. Yes, proceed (y)", 13: "  2. No (esc)" }))).toBe("unknown");
    expect(await inspect(80, 24, codexIdle(80, 24, 19, ["  model"], 2, { 15: "Press enter to confirm or esc to cancel" }))).toBe("unknown");
  });

  it("가짜 입력란·하단 — 하단 없음·두 상자·팀원 안내 변형·Codex 의 팀원 장식·모르는 모드·하단 끝 다른 줄·선택된 작업·숨은 커서·커서가 상자 밖", async () => {
    // 대화에 화살표와 선을 복사했지만 하단 구조가 없다.
    expect(await claude(paint(80, 24, { 10: claudeRule(80), 11: CLAUDE_PROMPT, 12: claudeRule(80), 13: "after text" }, [11, 2]))).toBe("unknown");
    // 하단까지 두 상자.
    expect(await claude(paint(80, 24, { 17: claudeRule(80), 18: CLAUDE_PROMPT, 19: claudeRule(80), 20: claudeRule(80), 21: CLAUDE_PROMPT, 22: claudeRule(80),
      23: AUTO_MODE }, [18, 2]))).toBe("unknown");
    // 팀원 안내 — 오른쪽 선 0칸 · 문구 변형 · 명령 변형.
    expect(await inspect(105, 90, claudeWorking(WORKING_PROMPT, teammatesRule(57, 0)))).toBe("unknown");
    expect(await inspect(105, 90, claudeWorking(WORKING_PROMPT, teammatesRule(56, 1, " View teammate:  `tmux -L claude-swarm-00000 a` ")))).toBe("unknown");
    expect(await inspect(105, 90, claudeWorking(WORKING_PROMPT, teammatesRule(56, 1, " View teammates: `tmux -L claude-swarm-0000x a` ")))).toBe("unknown");
    // 팀원 안내 위 선이 화면 폭과 다르다.
    expect(await inspect(105, 90, claudeWorking(WORKING_PROMPT, teammatesRule(55, 1)))).toBe("unknown");
    // Codex 에 같은 장식.
    expect(await inspect(105, 30, paint(105, 30, { 25: teammatesRule(56, 1), 26: CODEX_BLANK, 27: codexRule(105), 28: "  model", 29: codexShortcuts(105, 2) },
      [26, 2]))).toBe("unknown");
    // 위아래 선 색이 다르다.
    expect(await claude(paint(80, 24, { 19: teamRule(80), 20: CLAUDE_PROMPT, 21: claudeRule(80), 22: "status", 23: AUTO_MODE }, [20, 2]))).toBe("unknown");
    // 모르는 모드 · 모드 줄 뒤 다른 줄 · 선택(역상)된 작업 · 상태 줄 없음.
    expect(await claude(claudeIdle("⏵⏵ accept edits on (shift+tab to cycle)"))).toBe("unknown");
    expect(await claude(paint(80, 24, { 18: claudeRule(80), 19: CLAUDE_PROMPT, 20: claudeRule(80), 21: "status", 22: AUTO_MODE, 23: "Press ? for help" },
      [19, 2]))).toBe("unknown");
    expect(await inspect(105, 90, paint(105, 90, { 82: claudeRule(105), 83: CLAUDE_PROMPT, 84: claudeRule(105), 85: "status", 86: WORKING_MODE,
      88: "  ⏺ main", 89: "  \x1b[7m◯ worker-0\x1b[0m" }, [83, 2]))).toBe("unknown");
    expect(await claude(paint(80, 24, { 20: claudeRule(80), 21: CLAUDE_PROMPT, 22: claudeRule(80), 23: AUTO_MODE }, [21, 2]))).toBe("unknown");
    // Codex 하단 끝이 단축키 줄이 아니다.
    expect(await inspect(80, 24, paint(80, 24, { 19: codexRule(80), 20: CODEX_BLANK, 21: codexRule(80), 22: codexShortcuts(80, 2), 23: "  model" }, [20, 2])))
      .toBe("unknown");
    // 숨은 커서 · 커서가 상자 밖.
    expect(await claude(`${claudeIdle(AUTO_MODE)}\x1b[?25l`)).toBe("unknown");
    expect(await claude(`${claudeIdle(AUTO_MODE)}\x1b[1;1H`)).toBe("unknown");
  });

  it("일반 화면은 옛 판독 규칙 그대로(새 판독 = 옛 판독)", async () => {
    const rule = "─".repeat(30);
    for (const [output, expected] of [
      [`${rule}\r\n❯ \r\n${rule}\x1b[2;3H`, "blank"],
      [`${rule}\r\n❯ hello\r\n${rule}\x1b[2;8H`, "draft"],
      ["hello", "unknown"],
    ] as const) {
      expect(await judge(40, 10, output)).toEqual({ inspect: expected, prompt: expected });
    }
  });
});
