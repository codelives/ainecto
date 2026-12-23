import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import headless from "@xterm/headless";
import { describe, expect, it } from "vitest";
import { agyInput } from "../src/core/term/agyPrompt";
import { compute } from "../src/core/term/compute";
import { backgroundShown } from "../src/core/term/promptBox";
import { isInputSight, isStatusSight, styledScreen, trackScreenFlags } from "../src/core/term/screen";
import { agyWindow, agyWindows } from "./fixtures/agyWindows";

/** agy 입력란 판독(총괄 자동 수신 설계 «4») — Orca 고정 화면 15개(MIT · THIRD_PARTY_NOTICES.md)를 120×40 에 끝까지 재생한 마지막 화면. */
const FIXTURES = join(__dirname, "fixtures/agy");
const DIM = "\x1b[2m";
const OFF = "\x1b[0m";
const RULE = "─".repeat(120);

async function look(output: string, cols = 120, rows = 40): Promise<{ sight: ReturnType<typeof agyInput>; general: string; input: unknown; below: unknown }> {
  const terminal = new headless.Terminal({ cols, rows, allowProposedApi: true });
  const flags = trackScreenFlags(terminal);
  await new Promise<void>((resolve) => terminal.write(output, resolve));
  const view = { terminal, flags };
  const sight = agyInput(styledScreen(terminal.buffer.active, rows, { scrollback: false }, flags.cursorVisible));
  const result = { sight, general: compute.inspectPrompt!(view), input: compute.inspectPrompt!(view, "input"), below: compute.inspectPrompt!(view, "status") };
  terminal.dispose();
  return result;
}

/** 합성 화면 — 위 선 · 칸 · 아래 선 · 하단, 커서는 칸 첫 줄의 col. */
const box = (body: string[], footer: string[], col = 2, above: string[] = ["  answer", ""], start = ""): string =>
  `${start}${[...above, RULE, ...body, RULE, ...footer].join("\r\n")}\x1b[${above.length + 2};${col + 1}H`;

describe("agy 입력란 — 고정 화면 15개", () => {
  const EXPECTED: Record<string, string> = {
    "antigravity-1-2-14-busy-streaming.txt": "blank working",
    "antigravity-1-2-14-turn-ended.txt": "blank idle",
    "antigravity-1-4-11-busy-with-background-task.txt": "blank working",
    "antigravity-1-4-11-draft-with-background-task.txt": "draft unsent draft",
    "antigravity-1-4-11-ready-background-task.txt": "blank idle",
    "antigravity-1-4-11-ready-two-background-tasks.txt": "blank idle",
    "antigravity-busy-mid-turn.txt": "blank working",
    "antigravity-busy-turn-ended.txt": "blank idle",
    "antigravity-dialog-command-palette.txt": "unknown",
    "antigravity-dialog-dismissed.txt": "unknown",
    "antigravity-dialog-model-picker.txt": "unknown",
    "antigravity-dialog-trust-workspace.txt": "unknown",
    "antigravity-plan-hint-as-draft-127.txt": "draft Plan mode: research & plan only (shift+tab to cycle)",
    "antigravity-ready-account-info-hidden.txt": "unknown",
    "antigravity-ready-api-key-gemini-model.txt": "unknown",
  };

  it("대기·작업 중·초안·판정 불가 — 커서가 칸 밖(끝난 녹화·선택 창)이면 판정 불가 · 기존 판독의 결과는 그대로", async () => {
    const files = readdirSync(FIXTURES).filter((file) => file.endsWith(".txt")).sort();
    expect(files).toEqual(Object.keys(EXPECTED).sort());
    const seen: Record<string, string> = {};
    for (const file of files) {
      const { sight, general, input } = await look(readFileSync(join(FIXTURES, file), "utf8"));
      seen[file] = !sight ? "unknown" : sight.state === "blank" ? `blank ${sight.turn}` : `draft ${sight.text}`;
      expect({ file, general, input }).toEqual({ file, general: "unknown", input: sight ?? "unknown" });
    }
    expect(seen).toEqual(EXPECTED);
  });
});

describe("agy 입력란 — 합성 화면", () => {
  const HINT = "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";
  const PLAN = "Plan mode: research & plan only (shift+tab to cycle)";
  const GRAY = "\x1b[90m";
  const IDLE = ["? for shortcuts                                      auto · Gemini Helium · high"];

  it("모드 안내 — 색과 상관없이 정해진 글 그대로이고 커서가 `>` 에 있으면 빈칸(회색 = 실측 1.6.2) · 접힌 줄과 줄임표까지", async () => {
    for (const color of [GRAY, DIM, ""]) {
      expect((await look(box([`> ${color}${HINT}${OFF}`], IDLE))).sight, JSON.stringify(color)).toMatchObject({ state: "blank", text: "", turn: "idle" });
    }
    const blanks = [["> Auto mode: edits & safe commands", "  auto-approved (shift+tab to cycle)"], ["> Plan mode:", "research & plan", "only (shift+tab to", "cycle)"],
      ["> Auto mode: edits & safe comm", "ands auto-approved (shift+tab to cycle)"], ["> Auto mode: edits & safe..."], ["> Plan mode..."]];
    for (const body of blanks) expect((await look(box(body, IDLE))).sight, body.join("|")).toMatchObject({ state: "blank", text: "" });
  });

  it("쓰던 글은 초안 — 붙여넣은 글이 안내와 똑같아도 커서가 글 끝이면 초안(접혀도) · 안내에 덧붙인 글 · 안내처럼 시작하는 짧은 글 · 안내가 아닌 흐린 글", async () => {
    const drafts: Array<[string[], number]> = [[[`> ${HINT}`], HINT.length + 2], [[`> ${GRAY}${HINT}${OFF}`], 9], [[`> ${HINT} please`], 2], [[`> ${HINT}`, "  please"], 2],
      [["> plan..."], 2], [["> Plan mode"], 2], [[`> ${DIM}something else${OFF}`], 2], [["> Plan mode: research & plan only", "> (shift+tab to cycle)"], 2],
      [["> Plan", "mode:", "research &", "plan only", "(shift+tab", "to cycle)"], 2], [["> Plan mode: research & plan only", "", "(shift+tab to cycle)"], 2]];
    for (const [body, col] of drafts) expect((await look(box(body, IDLE, col))).sight, body.join("|")).toMatchObject({ state: "draft" });
    // 접힌 안내와 똑같은 글을 붙여넣은 칸 — 커서는 둘째 줄 끝에 있다.
    const pasted = box(["> Plan mode: research & plan only", "  (shift+tab to cycle)"], IDLE);
    expect((await look(`${pasted}\x1b[5;23H`)).sight).toMatchObject({ state: "draft", text: `${PLAN.slice(0, 31)}\n${PLAN.slice(32)}`, end: true });
  });

  const CARD = [" ┃ Auto is now the default agent mode", " ┃ Press Shift+Tab to switch agent modes, or change Agent Mode in /config.", " ┃ esc to dismiss"];
  const idle = [`> ${GRAY}${HINT}${OFF}`];

  it("소식 카드(실측 1.6.2) — 쉬는 빈칸 바로 위에 있으면 card · 겹친 카드·테두리·`press enter/esc`·뒤에서 도는 작업 목록도", async () => {
    const tray = ["● [14:12:56] npm run dev running", RULE, ...IDLE];
    const cards: Array<[string[], string[], string[]]> = [[CARD, idle, IDLE], [["", ...CARD, ""], [">"], IDLE], [[...CARD, ...CARD], idle, IDLE], [["│ Press enter/esc to dismiss │", "╰──────────╯"], idle, IDLE],
      [CARD, idle, tray]];
    for (const [above, body, footer] of cards) {
      const { sight, input } = await look(box(body, footer, 2, above));
      expect(sight, above.join("|")).toMatchObject({ kind: "input", tool: "agy", state: "card", text: "" });
      expect(input).toEqual(sight);
      expect(isInputSight(sight)).toBe(true);
    }
  });

  it("card 가 아니다(Esc 를 부르지 않는다) — 도는 차례 · 쓰던 글 · 옮긴 커서 · 신뢰·로그인·선택 창이 함께 보임 · 모르는 하단 · 카드가 칸 바로 위가 아님 · 본문의 같은 말", async () => {
    const not: Array<[string, string[], string[], string[], number?]> = [
      ["도는 차례", CARD, idle, ["esc to cancel                    auto · Model · high"]], ["쓰던 글", CARD, ["> hello"], IDLE], ["안내와 같은 글을 쳤다", CARD, [`> ${HINT}`], IDLE, HINT.length + 2],
      ["옮긴 커서", CARD, idle, IDLE, 5], ["신뢰", ["Do you trust the contents of this project?", ...CARD], idle, IDLE], ["로그인", ["⣷  Signing in...", ...CARD], idle, IDLE],
      ["선택", CARD, idle, [...IDLE, "  ↑/↓ Navigate · enter Select"]], ["질문의 화살표", CARD, idle, [...IDLE, "  ↑/↓ Navigate · tab Amend"]], ["돌림표", CARD, idle, [...IDLE, "⠋ Thinking..."]],
      ["모르는 하단", CARD, idle, ["custom status"]], ["하단 없음", CARD, idle, []], ["아래에 다른 글", [...CARD, "● Ran (ls)"], idle, IDLE], ["본문의 말", ["Press esc to dismiss the dialog, then retry."], idle, IDLE]];
    for (const [name, above, body, footer, col] of not) {
      const state = (await look(box(body, footer, col ?? 2, above))).sight?.state;
      expect(["card", "blank"], name).not.toContain(state);
    }
  });

  it("이어진 줄·공백·한글은 초안 · 대체 화면도 같은 판독", async () => {
    expect((await look(box(["> ", "  second"], ["? for shortcuts"]))).sight).toMatchObject({ state: "draft", text: "\nsecond" });
    expect((await look(box([">  "], ["? for shortcuts"], 3))).sight).toMatchObject({ state: "draft" });
    expect((await look(box(["> 한글"], ["? for shortcuts"], 6))).sight).toMatchObject({ state: "draft", text: "한글", end: true });
    expect((await look(box(["> "], ["esc to cancel"], 2, ["x"], "\x1b[?1049h"))).input).toMatchObject({ state: "blank", turn: "working" });
  });

  it("뒤에서 도는 일(저절로 닫기) — 작업 목록(넷을 넘어 접힌 것까지)이나 남은 `esc to cancel` 이면 보인다 · 상태줄은 그대로 첫 줄", async () => {
    const fixture = async (name: string) => (await look(readFileSync(join(FIXTURES, `antigravity-${name}.txt`), "utf8"))).below;
    const shown = (below: unknown): boolean => {
      if (!isStatusSight(below)) throw new Error("no status line");
      return backgroundShown(below);
    };
    expect(shown(await fixture("1-2-14-turn-ended"))).toBe(false);
    for (const name of ["1-4-11-ready-background-task", "1-4-11-ready-two-background-tasks", "1-2-14-busy-streaming"]) expect(shown(await fixture(name)), name).toBe(true);
    const status = "? for shortcuts                    auto · Model · high";
    const tray = ["↑ 2 more", "● [14:12:56] sleep 900 running", "● Agent(self: look) Generating", "↓ 1 more", RULE];
    const many = await look(box([">"], [...tray, status]));
    expect(many.sight).toMatchObject({ state: "blank", turn: "idle" });
    expect(many.below).toEqual({ kind: "status", tool: "agy", lines: ["auto · Model · high", ...tray.slice(0, 4)] });
    expect(shown(many.below)).toBe(true);
    expect((await look(box([">"], [status]))).below).toEqual({ kind: "status", tool: "agy", lines: ["auto · Model · high"] });
  });

  it("권한·질문·신뢰·설문 창 — 커서가 화면 어디에 있어도 빈칸이 아니다 · 작업 중인 입력란은 빈칸이다(같은 `esc to cancel`)", async () => {
    for (const [name, rows] of Object.entries(agyWindows(RULE))) {
      const lines = agyWindow(RULE, rows);
      for (let row = 1; row <= lines.length; row += 1) {
        for (const col of [1, 3]) {
          const { sight } = await look(`${lines.join("\r\n")}\x1b[${row};${col}H`);
          expect(sight?.state, `${name} ${row}:${col}`).not.toBe("blank");
        }
      }
    }
    // 창 위나 창의 글 속에 카드와 쉬는 칸이 통째로 들어 있어도(명령 글로 꾸민 것까지) 어느 커서에서도 card·blank 가 아니다.
    const lure = [" ┃ esc to dismiss", RULE, ">", RULE, "? for shortcuts"];
    for (const name of ["permission", "spoofed", "question", "trust"]) {
      const rows = agyWindows(RULE)[name]!;
      for (const lines of [[...lure, ...rows], [...rows.slice(0, 3), ...lure, ...rows.slice(3)]]) {
        for (let row = 1; row <= lines.length; row += 1) {
          const { sight } = await look(`${lines.join("\r\n")}\x1b[${row};3H`);
          expect([undefined, "draft"], `${name} ${row}`).toContain(sight?.state);
        }
      }
    }
    const busy = await look(box([">"], ["esc to cancel                    auto · Model · high"], 2, agyWindow(RULE, ["⠋ Thinking..."])));
    expect(busy.input).toMatchObject({ kind: "input", tool: "agy", state: "blank", turn: "working" });
  });

  it("쓰지 않는다 — 신뢰·로그인·선택 창이 보임 · 하단 안내 없음·모르는 하단 · 숨은 커서", async () => {
    for (const above of ["Do you trust the contents of this project?", "⣷  Signing in...", "  ↑/↓ Navigate · enter Select · tab Complete"]) {
      expect((await look(box(["> "], ["? for shortcuts"], 2, [above, ""]))).sight, above).toBeUndefined();
    }
    for (const footer of [[], ["custom status"], ["● sleep 1 running", "? for shortcuts"]]) {
      expect((await look(box(["> "], footer))).sight, footer.join()).toMatchObject({ state: "draft", text: "" });
    }
    expect((await look(`${box(["> "], ["? for shortcuts"])}\x1b[?25l`)).sight).toBeUndefined();
  });
});
