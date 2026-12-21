import { describe, expect, it } from "vitest";
import { heldStep, mailPointer, pointerSight } from "../src/core/term/mailPointer";
import type { InputSight } from "../src/core/term/screen";

/** 자동 안내 한 줄의 판정(총괄 자동 수신 설계 «2») — 붙이기 → Enter 보류 → 제출 확인. */
const ID = "0f088a0f-44e8-4ded-9287-39c063c919be";
const LINE = `[Mail] 3 messages. Run mail_exchange take ${ID}`;
const box = (text: string, end = true): InputSight => ({ kind: "input", tool: "claude", state: text === "" ? "blank" : "draft", text, end });

describe("자동 안내 한 줄", () => {
  it("건수와 안내 번호만 싣는다", () => {
    expect(mailPointer(3, ID)).toEqual({ line: LINE, noticeId: ID, enters: 0, shown: false });
  });

  it("입력칸 속 안내 — 접힌 자리의 공백은 무시하고, 덧붙인 글·옮긴 커서는 changed · 없으면 absent · 못 읽으면 unreadable", () => {
    const pointer = mailPointer(3, ID);
    expect(pointerSight(box(LINE), pointer)).toBe("alone");
    expect(pointerSight(box(LINE.replace(" take ", " take\n")), pointer)).toBe("alone");
    expect(pointerSight(box(LINE.replace("39c063", "39c\n063")), pointer)).toBe("alone");
    expect(pointerSight(box(`${LINE} 덧붙임`), pointer)).toBe("changed");
    expect(pointerSight(box(LINE, false), pointer)).toBe("changed");
    expect(pointerSight(box(""), pointer)).toBe("absent");
    expect(pointerSight(box("다른 글"), pointer)).toBe("absent");
    expect(pointerSight(undefined, pointer)).toBe("unreadable");
  });

  it("보류의 다음 — 온전할 때만 누르고, 본 적 있는 줄이 사라졌을 때만 정리한다(그 사이 Enter 가 있었으면 제출 여부를 모른다)", () => {
    const pointer = { ...mailPointer(3, ID), enters: 5 };
    expect(heldStep("alone", pointer, 5)).toBe("press");
    expect(heldStep("absent", pointer, 5), "아직 그려지지 않았을 수 있다").toBe("wait");
    const seen = { ...pointer, shown: true };
    expect(heldStep("absent", seen, 5)).toBe("release");
    expect(heldStep("absent", seen, 6)).toBe("unknown");
    for (const sight of ["changed", "unreadable"] as const) expect(heldStep(sight, seen, 6)).toBe("wait");
  });
});
