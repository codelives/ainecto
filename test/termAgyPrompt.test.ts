import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import headless from "@xterm/headless";
import { describe, expect, it } from "vitest";
import { agyInput } from "../src/core/term/agyPrompt";
import { compute } from "../src/core/term/compute";
import { styledScreen, trackScreenFlags } from "../src/core/term/screen";

/** agy 입력란 판독(총괄 자동 수신 설계 «4») — Orca 고정 화면 15개(MIT · THIRD_PARTY_NOTICES.md)를 120×40 에 끝까지 재생한 마지막 화면. */
const FIXTURES = join(__dirname, "fixtures/agy");
const DIM = "\x1b[2m";
const OFF = "\x1b[0m";
const RULE = "─".repeat(120);

async function look(output: string, cols = 120, rows = 40): Promise<{ sight: ReturnType<typeof agyInput>; general: string; input: unknown }> {
  const terminal = new headless.Terminal({ cols, rows, allowProposedApi: true });
  const flags = trackScreenFlags(terminal);
  await new Promise<void>((resolve) => terminal.write(output, resolve));
  const view = { terminal, flags };
  const sight = agyInput(styledScreen(terminal.buffer.active, rows, { scrollback: false }, flags.cursorVisible));
  const result = { sight, general: compute.inspectPrompt!(view), input: compute.inspectPrompt!(view, "input") };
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

  it("모드 안내는 흐린 글자이고 커서가 시작점일 때만 빈칸 — 같은 말을 직접 쓴 초안은 커서를 앞으로 옮겨도 초안", async () => {
    expect((await look(box([`> ${DIM}${HINT}${OFF}`], ["? for shortcuts"]))).sight).toMatchObject({ state: "blank", text: "" });
    expect((await look(box([`> ${HINT}`], ["? for shortcuts"]))).sight).toMatchObject({ state: "draft", text: HINT });
    expect((await look(box([`> ${DIM}${HINT}${OFF}`], ["? for shortcuts"], 9))).sight).toMatchObject({ state: "draft" });
    expect((await look(box([`> ${DIM}something else${OFF}`], ["? for shortcuts"]))).sight).toMatchObject({ state: "draft" });
  });

  it("이어진 줄·공백·한글은 초안 · 대체 화면도 같은 판독", async () => {
    expect((await look(box(["> ", "  second"], ["? for shortcuts"]))).sight).toMatchObject({ state: "draft", text: "\nsecond" });
    expect((await look(box([">  "], ["? for shortcuts"], 3))).sight).toMatchObject({ state: "draft" });
    expect((await look(box(["> 한글"], ["? for shortcuts"], 6))).sight).toMatchObject({ state: "draft", text: "한글", end: true });
    expect((await look(box(["> "], ["esc to cancel"], 2, ["x"], "\x1b[?1049h"))).input).toMatchObject({ state: "blank", turn: "working" });
  });

  it("쓰지 않는다 — 소식·신뢰·로그인·선택 창이 보임 · 하단 안내 없음·모르는 하단 · 숨은 커서", async () => {
    for (const above of ["┃ esc to dismiss", "Do you trust the contents of this project?", "⣷  Signing in...", "  ↑/↓ Navigate · enter Select · tab Complete"]) {
      expect((await look(box(["> "], ["? for shortcuts"], 2, [above, ""]))).sight, above).toBeUndefined();
    }
    for (const footer of [[], ["custom status"], ["● sleep 1 running", "? for shortcuts"]]) {
      expect((await look(box(["> "], footer))).sight, footer.join()).toMatchObject({ state: "draft", text: "" });
    }
    expect((await look(`${box(["> "], ["? for shortcuts"])}\x1b[?25l`)).sight).toBeUndefined();
  });
});
