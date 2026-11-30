import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { promptLine } from "../src/adapters/cli/destructiveConfirmation";
import { keepAnswer } from "../src/adapters/cli/pcCommand";

/**
 * 첫 전환 «Keep your open terminal sessions? [Y/n]» 답 판정(첫 전환 리뷰 r1 P0) — 세션을 닫는 것은 Enter 로 끝난 n·no 뿐.
 * 모르는 답은 한 번 다시 묻고 그래도 모르면 유지 · Enter 없이 끝난 입력(EOF)은 유지.
 */
const QUESTION = "Keep your open terminal sessions? [Y/n]: ";
const AGAIN = "Please answer y (keep your sessions) or n (switch and close them).";

function harness() {
  const stdin = new PassThrough();
  let err = "";
  const notes: string[] = [];
  const io = {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stderr: { write: (text: string) => { err += text; return true; } } as unknown as NodeJS.WriteStream,
  };
  /** 질문이 n 번 보일 때까지. */
  const asked = async (nth: number): Promise<void> => {
    for (let waited = 0; err.split(QUESTION).length - 1 < nth; waited += 5) {
      if (waited > 5_000) throw new Error(`question ×${nth} not seen\n${err}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return { io, stdin, notes, note: (line: string) => { notes.push(line); }, asked };
}

/** 입력 `raw` 를 한 번에 주고 입력을 끝낸다. */
async function answer(raw: string) {
  const { io, stdin, notes, note, asked } = harness();
  const decided = keepAnswer(io, note);
  await asked(1);
  stdin.end(raw);
  return { decided: await decided, notes };
}

describe("첫 전환 «유지할까요?» 답", () => {
  it.each(["n\n", "no\n", "N\n", "NO\n", " n \n", "n\r\n"])("Enter 로 끝난 %j 는 전환", async (raw) => {
    expect(await answer(raw)).toEqual({ decided: "switch", notes: [] });
  });

  it.each(["\n", "y\n", "Y\n", "yes\n", "YES\n", "  \n", ""])("%j 는 유지(빈 답·y·yes·바로 EOF)", async (raw) => {
    expect(await answer(raw)).toEqual({ decided: "keep", notes: [] });
  });

  it.each(["n", "no", "x"])("Enter 없이 끝난 %j(EOF)는 유지 — 다시 묻지 않는다", async (raw) => {
    expect(await answer(raw)).toEqual({ decided: "keep", notes: [] });
  });

  it.each(["yse\n", "x\n"])("모르는 답 %j 는 한 번 다시 묻고 · 입력이 끝나면 유지", async (raw) => {
    expect(await answer(raw)).toEqual({ decided: "keep", notes: [AGAIN] });
  });

  it("모르는 답 뒤 다시 물어 n 이면 전환 · 또 모르면 유지(더 묻지 않는다)", async () => {
    const switched = harness();
    const first = keepAnswer(switched.io, switched.note);
    await switched.asked(1);
    switched.stdin.write("x\n");
    await switched.asked(2);
    switched.stdin.write("n\n");
    expect(await first).toBe("switch");
    expect(switched.notes).toEqual([AGAIN]);

    const unknown = harness();
    const second = keepAnswer(unknown.io, unknown.note);
    await unknown.asked(1);
    unknown.stdin.write("x\n");
    await unknown.asked(2);
    unknown.stdin.write("nope\n");
    expect(await second).toBe("keep");
    expect(unknown.notes).toEqual([AGAIN]);
  });
});

describe("promptLine — 다른 질문이 받는 줄은 그대로", () => {
  it.each([["y\n", "y"], ["n", "n"], ["", ""], ["abc\r\n", "abc"]])("%j → %j", async (raw, line) => {
    const stdin = new PassThrough();
    const got = promptLine({ stdin: stdin as unknown as NodeJS.ReadStream, stderr: { write: () => true } as unknown as NodeJS.WriteStream }, "? ");
    stdin.end(raw);
    expect(await got).toBe(line);
  });
});
