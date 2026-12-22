import headless from "@xterm/headless";
import { compute } from "../src/core/term/compute";
import { backgroundShown } from "../src/core/term/promptBox";
import { isInputSight, isStatusSight, trackScreenFlags } from "../src/core/term/screen";
import {
  AUTO_MODE, CLAUDE_PROMPT, CODEX_BLANK, DESIGNATED, SUGGESTION, WORKING_MODE, WORKING_PROMPT, claudeDone, claudeIdle, claudeRule, claudeWorking,
  CODEX_NO_WARNINGS_1222, CODEX_PERSISTENT_1222, codexIdle, codexPersistent, codexRule, codexShortcuts, codexMax, codexUltra, MEASURED_1222, NO_STATUS_1222, NOTICE_ID, paint, PROBED, SPACED_TITLE_1222, teamRule, teammatesRule,
  THEME_HINTS_1222, type Shot,
} from "./fixtures/fullScreenPrompts";
import { mailPointer, pointerSight } from "../src/core/term/mailPointer";
import { ASK_PROBED, askShot, type AskShot } from "./fixtures/askPrompts";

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

  it("작업 중 팀원 안내 화면(105×90 · 회색 화살표 · 작업 목록)은 빈칸 · 회색 제안(/compact)도 커서가 시작점이면 빈칸(12-22 F1)", async () => {
    expect(await inspect(105, 90, claudeWorking())).toBe("blank");
    expect(await inspect(105, 90, claudeWorking(`${WORKING_PROMPT}${SUGGESTION}`))).toBe("blank");
    expect(await inspect(105, 90, claudeDone(`${CLAUDE_PROMPT}${SUGGESTION}`))).toBe("blank");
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
    // 모르는 모드 · 모드 줄 뒤 다른 줄 · 선택(역상)된 작업.
    expect(await claude(claudeIdle("⏵⏵ accept edits on (shift+tab to cycle)"))).toBe("unknown");
    expect(await claude(paint(80, 24, { 18: claudeRule(80), 19: CLAUDE_PROMPT, 20: claudeRule(80), 21: "status", 22: AUTO_MODE, 23: "Press ? for help" },
      [19, 2]))).toBe("unknown");
    expect(await inspect(105, 90, paint(105, 90, { 82: claudeRule(105), 83: CLAUDE_PROMPT, 84: claudeRule(105), 85: "status", 86: WORKING_MODE,
      88: "  ⏺ main", 89: "  \x1b[7m◯ worker-0\x1b[0m" }, [83, 2]))).toBe("unknown");
    // Codex 하단 끝이 단축키 줄이 아니다.
    expect(await inspect(80, 24, paint(80, 24, { 19: codexRule(80), 20: CODEX_BLANK, 21: codexRule(80), 22: codexShortcuts(80, 2), 23: "  model" }, [20, 2])))
      .toBe("unknown");
    // 숨은 커서 · 커서가 상자 밖.
    expect(await claude(`${claudeIdle(AUTO_MODE)}\x1b[?25l`)).toBe("unknown");
    expect(await claude(`${claudeIdle(AUTO_MODE)}\x1b[1;1H`)).toBe("unknown");
  });

  it("12-18 탐침 실측 — 모드 줄 끝 공백·Codex 단수 경고는 빈칸 · 글이 든 뒤 하단(Codex 단축키 사라짐)은 초안 · Claude `@`·`/` 완성 목록과 Codex 완성 목록은 판정 불가", async () => {
    for (const shot of PROBED) {
      expect(await inspect(shot.cols, shot.rows, shot.output), shot.name).toBe(shot.expected);
    }
  });

  it("12-22 실측 — 추천 문구·첫 안내·제목이 든 윗선은 빈칸 · 친 글은 커서가 맨 앞이어도 초안 · 이전 입력·짧은 제목 선은 판정 불가 · 초안에 붙여 넣은 화면은 초안", async () => {
    const seen: Record<string, string> = {};
    for (const shot of MEASURED_1222) seen[shot.name] = await inspect(shot.cols, shot.rows, shot.output);
    expect(seen).toEqual(Object.fromEntries(MEASURED_1222.map((shot) => [shot.name, shot.expected])));
  });

  it("12-22 실측 — 상태 줄이 없거나 빈 화면도 입력칸으로 읽는다(Claude 테마별 · Codex 끔) · 친 글은 초안 · 목록·도움말·승인·모르는 모드는 판정 불가", async () => {
    const seen: Record<string, string> = {};
    for (const shot of [...NO_STATUS_1222, ...THEME_HINTS_1222]) seen[shot.name] = await inspect(shot.cols, shot.rows, shot.output);
    expect(seen).toEqual(Object.fromEntries([...NO_STATUS_1222, ...THEME_HINTS_1222].map((shot) => [shot.name, shot.expected])));
    // 하단까지 온전한 가장 짧은 화면 — 아래 선 바로 밑이 모드 줄.
    expect(await claude(paint(80, 24, { 20: claudeRule(80), 21: CLAUDE_PROMPT, 22: claudeRule(80), 23: AUTO_MODE }, [21, 2]))).toBe("blank");
  });

  it("12-22 실측 — 일반 화면의 제목이 든 윗선은 낱말 사이가 기본 글자여도 경계 · 끝까지 닿지 않거나 다른 색 글자가 섞이면 판정 불가 · 이전 입력·붙여 넣은 선은 그대로 막힘", async () => {
    const seen: Record<string, string> = {};
    for (const shot of SPACED_TITLE_1222) seen[shot.name] = await inspect(shot.cols, shot.rows, shot.output);
    expect(seen).toEqual(Object.fromEntries(SPACED_TITLE_1222.map((shot) => [shot.name, shot.expected])));
  });

  it("12-19 실측(Claude 2.1.353) 모드 줄 8종 · 모르는 항목도 빈칸(앞부분만 본다) · 모드 없음·모르는 모드·모드만 홀로·순환 안내 뒤 다른 글은 판정 불가", async () => {
    for (const mode of [
      "⏵⏵ auto mode on (shift+tab to cycle)",
      "⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt",
      "⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
      "⏵⏵ auto mode on · 1 shell · ↓ to manage",
      "⏵⏵ auto mode on · 1 shell · esc to interrupt · ↓ to manage",
      "⏵⏵ auto mode on · 2 shells · ↓ to manage",
      "⏵⏵ auto mode on · 2 shells · esc to interrupt · ↓ to manage",
      "⏵⏵ auto mode on · 3 background tasks · ↓ to manage",
      "⏵⏵ auto mode on · 9 widgets",
      "⏵⏵ bypass permissions on (shift+tab to cycle) · 9 widgets",
    ]) {
      expect(await claude(claudeIdle(mode)), mode).toBe("blank");
    }
    expect(await inspect(151, 90, paint(151, 90, { 85: claudeRule(151), 86: CLAUDE_PROMPT, 87: claudeRule(151), 88: "  model-x · 0% · /work",
      89: "  ⏵⏵ auto mode on · 2 shells · ↓ to manage" }, [86, 2]))).toBe("blank");
    for (const mode of ["? for shortcuts", "⏵⏵ accept edits on · 1 shell", "⏵⏵ auto mode on", "⏵⏵ auto mode on (shift+tab to cycle)x",
      "⏵⏵ auto mode on 1 shell", "⏵⏵ auto mode onward · 1 shell"]) {
      expect(await claude(claudeIdle(mode)), mode).toBe("unknown");
    }
  });

  it("뒤에서 도는 일(저절로 닫기 · 검토 P0-1) — 입력칸은 빈칸이어도 Claude 의 «N …» 항목·작업 목록, Codex 의 하위 에이전트 흔적(80칸에서 접힌 것까지)은 보인다", async () => {
    const shown = async (cols: number, rows: number, output: string): Promise<boolean> => {
      const terminal = new headless.Terminal({ cols, rows, allowProposedApi: true });
      const flags = trackScreenFlags(terminal);
      await new Promise<void>((resolve) => terminal.write(output, resolve));
      const view = { terminal, flags };
      expect(compute.inspectPrompt!(view)).toBe("blank");
      const below: unknown = compute.inspectPrompt!(view, "status");
      terminal.dispose();
      if (!isStatusSight(below)) throw new Error("no status line");
      return backgroundShown(below);
    };
    for (const [mode, expected] of [["⏵⏵ auto mode on (shift+tab to cycle)", false], ["⏵⏵ auto mode on (shift+tab to cycle) · ← for agents", false],
      ["⏵⏵ auto mode on (shift+tab to cycle) · /tasks to see subagents", false], ["⏸ manual mode on", false],
      ["⏵⏵ auto mode on · 1 shell · ↓ to manage", true], ["⏵⏵ auto mode on · 3 background tasks · ↓ to manage", true], ["⏸ manual mode on · 2 shells", true]] as const) {
      expect(await shown(80, 24, claudeIdle(mode)), mode).toBe(expected);
    }
    expect(await shown(105, 90, claudeWorking()), "작업 목록").toBe(true);
    // 12-23 실측(Claude 2.1.356) — 하위 에이전트가 돌면 모드 줄에 수가 없고 아래 목록만 있다.
    expect(await shown(80, 24, paint(80, 24, { 17: claudeRule(80), 18: CLAUDE_PROMPT, 19: claudeRule(80), 20: "  /work · 10%", 21: "  ⏵⏵ auto mode on (shift+tab to cycle) · ↓ to manage",
      22: "  ⏺ main", 23: "  ◯ general-purpose  Rivers essay, no tools                3s · ↑ 35.5k tokens" }, [18, 2]))).toBe(true);
    // 12-23 실측(Codex 0.178.0) — 하위 에이전트를 띄운 적 있으면 상태 줄 끝에 «Main [default]».
    expect(await shown(80, 24, codexIdle(80, 24, 19, ["  GPT low · /work · Start background sleep session"], 1))).toBe(false);
    expect(await shown(110, 24, codexIdle(110, 24, 19, ["  GPT low · /work · Spawn river essay sub-agent · Main [default]"], 1))).toBe(true);
    expect(await shown(80, 24, codexIdle(80, 24, 18, ["  GPT-6.2-Sol low · ~/project/workspace/codelive · Spawn river essay agent ·", "  Main [default]"], 1))).toBe(true);
  });

  it("12-19 실측 기본 권한 모드(manual) — 홀로·뒤 항목 있음은 빈칸 · 글이 들면 초안 · 순환 안내 없는 다른 모드 홀로와 plan·accept edits 는 판정 불가", async () => {
    for (const mode of ["⏸ manual mode on", "⏸ manual mode on · ← for agents", "⏸ manual mode on · 1 shell · ↓ to manage"]) {
      expect(await claude(claudeIdle(mode)), mode).toBe("blank");
      expect(await claude(claudeIdle(mode, {}, `${CLAUDE_PROMPT}BODY`, 6)), mode).toBe("draft");
    }
    expect(await inspect(151, 90, paint(151, 90, { 85: claudeRule(151), 86: CLAUDE_PROMPT, 87: claudeRule(151), 88: "  model-x · 0% · /work",
      89: "  ⏸ manual mode on" }, [86, 2]))).toBe("blank");
    for (const mode of ["⏵⏵ bypass permissions on", "⏸ plan mode on (shift+tab to cycle)", "⏵⏵ accept edits on (shift+tab to cycle)", "⏸ manual mode onward",
      "⏸ manual mode on ·"]) {
      expect(await claude(claudeIdle(mode)), mode).toBe("unknown");
    }
  });

  it("P0 — Claude 완성 목록(`@` 항목 · `/` 선택 행)이 입력란 위에 뜨면 하단이 정상이어도 판정 불가(고치기 전 초안 = 본문 뒤 Enter 허용)", async () => {
    const mention = { 16: "    + alpha.txt", 17: "    + beta.md", 18: "    * sample-agent (agent)        Synthetic description" };
    const slash = { 17: "  ❯ /sample-skill                   Synthetic description", 18: "    /other-skill                    Another description" };
    expect(await claude(claudeIdle(AUTO_MODE, mention, `${CLAUDE_PROMPT}@`, 3))).toBe("unknown");
    expect(await claude(claudeIdle(AUTO_MODE, slash, `${CLAUDE_PROMPT}/`, 3))).toBe("unknown");
    // 대화에 «+»로 시작하는 줄이 있어도 입력란과 빈 줄로 떨어져 있으면 목록이 아니다.
    expect(await claude(claudeIdle(AUTO_MODE, { 10: "    + added line in history" }, `${CLAUDE_PROMPT}BODY`, 6))).toBe("draft");
  });

  it("일반 화면은 옛 판독 규칙 그대로(새 판독 = 옛 판독)", async () => {
    const rule = "─".repeat(40);
    for (const [output, expected] of [
      [`${rule}\r\n❯ \r\n${rule}\x1b[2;3H`, "blank"],
      [`${rule}\r\n❯ hello\r\n${rule}\x1b[2;8H`, "draft"],
      ["hello", "unknown"],
    ] as const) {
      expect(await judge(40, 10, output)).toEqual({ inspect: expected, prompt: expected });
    }
  });
});

describe("단일 질문 창 판독(0.21.3 · FORMS.claude.askOne · 12-19 실측)", () => {
  /** 상세 조회(ask) — 질문 관찰이면 지문을 뺀 초점·번호·초안, 아니면 일반 판정 문자열. 지문은 따로 돌려준다. */
  async function ask(cols: number, rows: number, output: string): Promise<{ general: string; seen: unknown; form?: string }> {
    const terminal = new headless.Terminal({ cols, rows, allowProposedApi: true });
    const flags = trackScreenFlags(terminal);
    await new Promise<void>((resolve) => terminal.write(output, resolve));
    const view = { terminal, flags };
    const general = compute.inspectPrompt!(view);
    const result = compute.inspectPrompt!(view, "ask");
    terminal.dispose();
    if (typeof result === "string") return { general, seen: result };
    const { form, ...rest } = result;
    return { general, seen: rest, form };
  }
  const expectedOf = (shot: AskShot): unknown => {
    if (shot.expected === "unknown") return "unknown";
    const other = shot.name.startsWith("B") ? 5 : 3;
    const room = shot.cols - 10;
    if (shot.expected === "draft") return expect.objectContaining({ kind: "ask", other, draft: true, room });
    return { kind: "ask", other, focus: shot.expected, draft: shot.expected.at === "typed", room };
  };

  it("실측 22장 — 일반 판정은 모두 판정 불가(지금과 같다) · 상세 조회는 보기 순번·빈 편집·글 있는 편집·초안을 정확히 · 거절 대조 6장은 판정 불가", async () => {
    for (const shot of ASK_PROBED) {
      const { general, seen } = await ask(shot.cols, shot.rows, shot.output);
      expect(general, shot.name).toBe("unknown");
      expect(seen, shot.name).toEqual(expectedOf(shot));
    }
  });

  it("같은 질문의 ↓·편집은 지문이 같고, 다른 질문은 지문이 다르다", async () => {
    const forms = async (prefix: string): Promise<Set<string | undefined>> => new Set(await Promise.all(ASK_PROBED.filter((shot) => shot.name.startsWith(prefix)
      && typeof shot.expected === "object").map(async (shot) => (await ask(shot.cols, shot.rows, shot.output)).form)));
    const [a, b, c] = [await forms("A "), await forms("B "), await forms("C ")];
    for (const set of [a, b, c]) expect(set.size).toBe(1);
    expect(new Set([...a, ...b, ...c]).size).toBe(3);
  });

  it("가짜·변형 — 안내·머리·번호·선택 표시·빈 줄·커서·자리 안내 속성·체크박스·창 밖 메뉴·남은 입력란·역상이 하나라도 어긋나면 판정 불가", async () => {
    const base = askShot("A 80x24 first option");
    const blank = askShot("A answer box blank");
    const seen = async (output: string): Promise<unknown> => (await ask(80, 24, output)).seen;
    expect(await seen(base.output)).toMatchObject({ kind: "ask" });
    const variants: [string, string][] = [
      ["안내 문구 변형", base.output.replace("enter to select", "Enter to select")],
      ["여러 질문 탭 머리", base.output.replace("Ask\x1b[0m\x1b[38;2;95;95;95m · \x1b[0mPick", "Ask\x1b[0m  Pick   Tone   Submit")],
      ["번호 건너뜀", base.output.replace("2.\x1b[0m Beta", "4.\x1b[0m Beta")],
      ["선택 표시 둘", base.output.replace("    \x1b[38;2;95;95;95m2.", "  ❯ \x1b[38;2;95;95;95m2.")],
      ["체크박스 보기", base.output.replace("2.\x1b[0m Beta", "2.\x1b[0m [ ] Beta")],
      ["창 위 승인 선택 행", base.output.replace("⏺ Synthetic history line.", "❯ 1. Yes")],
      ["창 위 취소 안내", base.output.replace("⏺ Synthetic history line.", "Esc to cancel")],
      ["창 위 남은 입력란", base.output.replace("⏺ Synthetic history line.", "❯\u00a0")],
      ["보기 행 역상", base.output.replace("Beta", "\x1b[7mBeta\x1b[0m")],
      ["보기 선택인데 커서가 보임", base.output.replace("\x1b[?25l", "")],
      ["빈 편집인데 커서가 시작점이 아님", blank.output.replace("\x1b[22;8H", "\x1b[22;9H")],
      ["안내 위 빈 줄에 글(잘린 창)", `${base.output}\x1b[23;1H  +2 more options\x1b[?25l`],
    ];
    for (const [name, output] of variants) {
      expect(output !== base.output && output !== blank.output, `${name} — 변형이 들어갔다`).toBe(true);
      expect(await seen(output), name).toBe("unknown");
    }
    // 자리 안내가 번호와 다른 속성(기본 글자)이면 사용자가 친 글 — 초안.
    expect(await seen(base.output.replace("3. Type something else\x1b[0m", "3.\x1b[0m Type something else"))).toMatchObject({ kind: "ask", draft: true });
  });
});

describe("입력칸 관찰(총괄 자동 수신 «2») — 도구·빈칸·칸의 글·커서", () => {
  const POINTER = "[Mail] 3 messages. Run mail_exchange take 0f088a0f-44e8-4ded-9287-39c063c919be";
  const sight = async (cols: number, rows: number, output: string): Promise<unknown> => {
    const terminal = new headless.Terminal({ cols, rows, allowProposedApi: true });
    const flags = trackScreenFlags(terminal);
    await new Promise<void>((resolve) => terminal.write(output, resolve));
    const seen = compute.inspectPrompt!({ terminal, flags }, "input");
    terminal.dispose();
    return seen;
  };
  /** 일반 화면의 칸 — 커서는 body 의 [줄, 칸]. */
  const plain = (body: string[], cursor: [number, number]): string =>
    `${"─".repeat(60)}\r\n${body.join("\r\n")}\r\n${"─".repeat(60)}\r\n  status\x1b[${cursor[0] + 2};${cursor[1] + 1}H`;

  it("전체 화면 — 대기·작업 중의 빈칸은 도구까지, 초안은 글까지 · 판정 불가는 그대로", async () => {
    expect(await sight(80, 24, claudeIdle(AUTO_MODE))).toEqual({ kind: "input", tool: "claude", state: "blank", text: "", end: true });
    expect(await sight(105, 90, claudeWorking())).toMatchObject({ tool: "claude", state: "blank" });
    expect(await sight(80, 24, codexIdle(80, 24, 19, ["  model-y high · /work"], 2))).toMatchObject({ tool: "codex", state: "blank" });
    // 권한을 확인하는 실행의 세 줄 상태줄(KAN-2042) — 입력칸 판독은 그대로다.
    const permissions = ["  model-y high · Read Only · Ask for approval · /work/projects/", "  00000000-0000-0000-0000-000000000000/sessions/", "  00000000-0000-0000-0000-000000000000"];
    expect(await sight(80, 24, codexIdle(80, 24, 17, permissions, 2))).toMatchObject({ tool: "codex", state: "blank" });
    expect(await sight(80, 24, codexIdle(80, 24, 17, permissions, 2, {}, "› 한글 초안", 11))).toMatchObject({ tool: "codex", state: "draft", text: "한글 초안" });
    expect(await sight(80, 24, claudeIdle(AUTO_MODE, {}, `${CLAUDE_PROMPT}한글 초안`, 11))).toMatchObject({ state: "draft", text: "한글 초안", end: true });
    expect(await sight(80, 24, claudeIdle(AUTO_MODE, { 5: "❯ 1. Yes" }))).toBe("unknown");
  });

  it("12-22 실측 Codex 경고 0개 — 빈 하단·남은 문맥뿐인 하단은 붙인 안내만 온전히 있을 때 알아본다 · 목록·다른 글·옮긴 커서는 판독 불가 · 일반 판정은 그대로", async () => {
    const pointer = mailPointer(3, NOTICE_ID);
    const seen: Record<string, unknown> = {};
    for (const shot of CODEX_NO_WARNINGS_1222) {
      const look = await sight(shot.cols, shot.rows, shot.output);
      seen[shot.name] = [await inspect(shot.cols, shot.rows, shot.output), pointerSight(isInputSight(look) ? look : undefined, pointer)];
    }
    expect(seen).toEqual(Object.fromEntries(CODEX_NO_WARNINGS_1222.map((shot) => [shot.name, [shot.expected, shot.sight]])));
  });

  it.each([["max", codexMax], ["ultra", codexUltra]] as const)("12-22 실측 Codex 추론 단계 %s — 화살표의 색·글자가 달라도 모든 고정본의 판정과 붙인 안내 판독이 다른 단계와 같다(빈칸·초안·목록·승인 창)", async (_, tier) => {
    const pointer = mailPointer(3, NOTICE_ID);
    const look = async (shot: Shot, output: string): Promise<unknown[]> => {
      const seen = await sight(shot.cols, shot.rows, output);
      return [await inspect(shot.cols, shot.rows, output), pointerSight(isInputSight(seen) ? seen : undefined, pointer), seen];
    };
    const shots = [...DESIGNATED, ...PROBED, ...NO_STATUS_1222, ...CODEX_NO_WARNINGS_1222].filter((shot) => tier(shot.output) !== shot.output);
    expect(shots.length).toBeGreaterThan(90);
    for (const shot of shots) expect(await look(shot, tier(shot.output)), shot.name).toEqual(await look(shot, shot.output));
    const drawn = (prompt: string, col = 2, history: Record<number, string> = {}) => inspect(80, 24, tier(codexIdle(80, 24, 19, ["  model"], 2, history, prompt, col)));
    expect(await drawn(CODEX_BLANK)).toBe("blank");
    // 안내 문구와 같은 글을 사람이 쳤거나(흐리지 않다) · 커서가 옮겨 갔으면 빈칸이 아니다.
    expect(await drawn("\x1b[1m›\x1b[0m Ask Codex to do anything")).toBe("draft");
    expect(await drawn(CODEX_BLANK, 6)).toBe("draft");
    expect(await drawn(CODEX_BLANK, 2, { 12: "› 1. Yes, proceed (y)", 13: "  2. No (esc)" })).toBe("unknown");
    expect(await drawn(CODEX_BLANK, 2, { 15: "Press enter to confirm or esc to cancel" })).toBe("unknown");
  });

  it("색 있는 Codex 화살표 — 테마·터미널 색에 따라 값이 달라도 굵은 화살표와 흐린 안내면 빈칸 · 굵지 않거나 흐린 화살표, 본문에 그린 같은 줄, 색 있는 선택 행은 빈칸이 아니다", async () => {
    const placeholder = "\x1b[2mAsk Codex to do anything\x1b[0m";
    const box = (sgr: string, mark = "›", rest = placeholder, history: Record<number, string> = {}, col = 2) =>
      inspect(80, 24, codexIdle(80, 24, 19, ["  model"], 2, history, `\x1b[${sgr}m${mark}\x1b[0m ${rest}`, col));
    // max 의 어두운·밝은 테마 · 256색 · 16색, Luna reserve 의 노랑(모든 단계) — Codex 0.178.0 소스의 화살표 색 전부.
    for (const color of ["38;2;255;178;66", "38;2;176;98;0", "38;5;215", "33", "38;2;246;197;67"]) {
      expect(await box(`1;${color}`), color).toBe("blank");
      expect(await box(`1;${color}`, "›", "hello", {}, 7), color).toBe("draft");
      expect(await box(`1;${color}`, "›", "Ask Codex to do anything"), color).toBe("draft");
      expect(await box(`1;${color}`, "›", "1. x", {}, 6), color).toBe("unknown");
      for (const not of [color, `2;${color}`, `1;2;${color}`, `1;7;${color}`, `1;48;5;238;${color}`]) expect(await box(not), not).not.toBe("blank");
      // 본문에 찍힌 같은 줄은 입력칸이 아니다 — 판정은 커서가 있는 칸만 본다.
      const body = { 9: codexRule(80), 10: `\x1b[1;${color}m›\x1b[0m ${placeholder}`, 11: codexRule(80) };
      expect(await box(`1;${color}`, "›", "draft words", body, 13), color).toBe("draft");
      expect(await box(`1;${color}`, "›", placeholder, { 12: `\x1b[1;${color}m› 1. Yes, proceed (y)\x1b[0m` }), color).toBe("unknown");
    }
    // 메뉴 표지는 `»` 도 본다(예방 — 지금 Codex 의 목록·승인 창은 모두 `›` 다).
    expect(await box("1", "›", placeholder, { 12: "» 1. Yes, proceed (y)" })).toBe("unknown");
  });

  it("12-22 실측 Codex 추론 단계 persistent — `∞ Persistent` 가 붙은 빈칸·초안·안내를 다른 단계처럼 읽는다 · 시간이 붙은 표시(턴이 도는 중)는 빈칸에서만 받아, 도는 중에 붙인 안내에는 엔터가 가지 않는다", async () => {
    const pointer = mailPointer(3, NOTICE_ID);
    const look = async (shot: Shot): Promise<unknown[]> => {
      const seen = await sight(shot.cols, shot.rows, shot.output);
      return [await inspect(shot.cols, shot.rows, shot.output), pointerSight(isInputSight(seen) ? seen : undefined, pointer)];
    };
    const seen: Record<string, unknown> = {};
    for (const shot of CODEX_PERSISTENT_1222) seen[shot.name] = await look(shot);
    expect(seen).toEqual(Object.fromEntries(CODEX_PERSISTENT_1222.map((shot) => [shot.name, [shot.expected, shot.sight]])));
  });

  it("Codex persistent 표시 — 마지막 줄 오른쪽 맨 앞의 두 모양만 받는다 · 컨펌 밖 문구·다른 시간 모양·다른 자리·본문에 찍힌 같은 줄은 빈칸을 열지 않는다", async () => {
    const state = async (options: Parameters<typeof codexPersistent>[3]) => { const shot = codexPersistent("", "blank", "absent", options); return await inspect(shot.cols, shot.rows, shot.output); };
    expect(await state({})).toBe("blank");
    for (const mark of ["∞ Sleeping", "Pursuing goal", "Pursuing goal (3m 05s)", "Goal paused (/goal resume)", "∞ persistent", "∞ Persistently", "Persistent", "∞ Persistent ()", "∞ Persistent (soon)",
      "∞ Persistent (01s)", "∞ Persistent (60s)", "∞ Persistent (1m)", "∞ Persistent (1m 5s)", "∞ Persistent (0m 05s)", "∞ Persistent (60m 00s)", "∞ Persistent (1h 00s)", "∞ Persistent (0h 01m 00s)",
      "∞ Persistent (1h 60m 00s)", "∞ Persistent (1d 00h 00m 00s)", "∞ Persistent (5s) (5s)", "∞ Persistent · ∞ Persistent", "IDE context · ∞ Persistent", "∞ Persistent · IDE context"]) {
      expect(await state({ mark }), mark).toBe("unknown");
      expect(await state({ mark, left: false, text: "hello" }), mark).toBe("unknown");
    }
    const [warned, left] = ["⚠ 2 warnings · f2 to view", "  ← for agents · ? for shortcuts"];
    // 다른 자리 — 경고 뒤 · 왼쪽 안내 앞 · «줄에 세우기» 안내 옆(시작 중에 글을 침) · 답을 받아쓰는 중 · 상태 줄(마지막 줄은 모르는 글).
    for (const last of [`${left}   ${warned} · ∞ Persistent`, `  ∞ Persistent · ← for agents · ? for shortcuts   ${warned}`, `  tab to queue message   ∞ Persistent · ${warned}`, "  ← for agents   ∞ Persistent · ⚠ 2 · f2",
      `  ← for agents · esc to interrupt   ∞ Persistent (5s) · ${warned}`, "  esc to interrupt   ∞ Persistent (5s)"]) {
      expect(await state({ last }), last).toBe("unknown");
      expect(await state({ last, text: "hello" }), last).toBe("unknown");
    }
    expect(await state({ status: ["  ∞ Persistent · ⚠ 2 warnings · f2 to view"], last: "  another item" })).toBe("unknown");
    // 본문에 찍힌 같은 줄 — 판정은 마지막 줄만 본다.
    const body = [codexRule(100), CODEX_BLANK, codexRule(100), "  model-y persistent · /work", `${left}   ∞ Persistent · ${warned}`, ""];
    expect(await state({ above: body, left: false, text: "draft words" })).toBe("draft");
    expect(await state({ above: body, mark: "∞ Sleeping" })).toBe("unknown");
    expect(await state({ mark: "\x1b[7m∞ Persistent\x1b[0m" })).toBe("unknown");
  });

  it("일반 화면 — 줄바꿈된 안내의 글과 끝 커서 · 뒤에 공백·빈 줄을 더하거나 커서를 옮기면 끝이 아니다", async () => {
    const [first, uuid] = [POINTER.slice(0, 41), POINTER.slice(42)];
    const wrapped = [`❯ ${first}`, `  ${uuid}`];
    expect(await sight(60, 12, plain(wrapped, [1, 38]))).toEqual({ kind: "input", tool: "claude", state: "draft", text: `${first}\n${uuid}`, end: true });
    expect(await sight(60, 12, plain(wrapped, [1, 39]))).toMatchObject({ end: false });
    expect(await sight(60, 12, plain(wrapped, [0, 5]))).toMatchObject({ end: false });
    expect(await sight(60, 12, plain([...wrapped, ""], [2, 2]))).toMatchObject({ end: false });
    expect(await sight(60, 12, plain([`› ${first}`, `  ${uuid} 덧붙임`], [1, 45]))).toMatchObject({ tool: "codex", text: `${first}\n${uuid} 덧붙임` });
  });
});
