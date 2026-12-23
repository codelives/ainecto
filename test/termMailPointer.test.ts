import { describe, expect, it } from "vitest";
import { heldStep, mailPointer, pointerSight } from "../src/core/term/mailPointer";
import type { InputSight } from "../src/core/term/screen";

/** 자동 안내 한 줄의 판정(총괄 자동 수신 설계 «2») — 붙이기 → Enter 보류 → 제출 확인. */
const ID = "0f088a0f-44e8-4ded-9287-39c063c919be";
const LINE = `[Mail] 3 messages. Run mail_exchange take ${ID}`;
const box = (text: string, end = true): InputSight => ({ kind: "input", tool: "claude", state: text === "" ? "blank" : "draft", text, end });

describe("자동 안내 한 줄", () => {
  it("건수와 안내 번호만 싣는다", () => {
    expect(mailPointer(3, ID)).toEqual({ line: LINE, noticeId: ID, enters: 0, shown: false, others: 0 });
  });

  it("입력칸 속 안내 — 접힌 자리의 공백은 무시하고, 덧붙인 글·옮긴 커서는 changed · 없으면 absent · 못 읽으면 unreadable", () => {
    const pointer = mailPointer(3, ID);
    expect(pointerSight(box(LINE), pointer)).toBe("alone");
    expect(pointerSight(box(LINE.replace(" take ", " take\n")), pointer)).toBe("alone");
    expect(pointerSight(box(LINE.replace("39c063", "39c\n063")), pointer)).toBe("alone");
    expect(pointerSight(box(`${LINE} 덧붙임`), pointer)).toBe("changed");
    expect(pointerSight(box(LINE, false), pointer)).toBe("changed");
    // 접힌 자리 밖의 공백은 사람이 넣은 글이다(가 P0-2 — 공백을 모두 지우고 견주면 같아 보였다).
    expect(pointerSight(box(` ${LINE}`), pointer)).toBe("changed");
    expect(pointerSight(box(`${LINE} `), pointer)).toBe("changed");
    expect(pointerSight(box(LINE.replace(" take ", "  take ")), pointer)).toBe("changed");
    expect(pointerSight(box(LINE.replace(" take ", " take \n ")), pointer)).toBe("changed");
    expect(pointerSight(box(""), pointer)).toBe("absent");
    expect(pointerSight(box("다른 글"), pointer)).toBe("absent");
    expect(pointerSight(undefined, pointer)).toBe("unreadable");
  });

  it("앱이 도로 내놓은 글 뒤에 붙인 안내(끼어들기 tail) — 그 글 뒤에 온전하고 커서가 끝일 때만 alone · tail 이 아니면 changed", () => {
    const pointer = { ...mailPointer(3, ID), tail: true as const };
    expect(pointerSight(box(`맡긴 일\n두 줄 ${LINE.replace(" take ", " take\n")}`), pointer)).toBe("alone");
    expect(pointerSight(box(`맡긴 일 ${LINE} 덧붙임`), pointer)).toBe("changed");
    expect(pointerSight(box(`맡긴 일 ${LINE}`, false), pointer)).toBe("changed");
    expect(pointerSight(box("맡긴 일"), pointer)).toBe("absent");
    expect(pointerSight(box(`맡긴 일 ${LINE}`), mailPointer(3, ID))).toBe("changed");
  });

  it("보류의 다음 — 온전할 때만 누르고, 본 적 있는 줄이 사라졌을 때만 정리한다(그 사이 Enter 가 있었으면 제출 여부를 모른다)", () => {
    const pointer = { ...mailPointer(3, ID), enters: 5 };
    expect(heldStep("alone", pointer, 5, false)).toBe("press");
    expect(heldStep("absent", pointer, 5, false), "아직 그려지지 않았을 수 있다").toBe("wait");
    const seen = { ...pointer, shown: true };
    expect(heldStep("absent", seen, 5, false)).toBe("release");
    expect(heldStep("absent", seen, 6, false)).toBe("unknown");
    expect(heldStep("absent", pointer, 6, true), "온전히 그려지기 전에 사람 글과 Enter 가 함께 지나갔다 — 기다리면 영영 끝나지 않는다").toBe("unknown");
    for (const sight of ["changed", "unreadable"] as const) expect(heldStep(sight, seen, 6, false)).toBe("wait");
  });

  it("붙인 뒤 다른 입력이 들어왔으면(가 P0-1) 칸이 원문과 같아 보여도 누르지 않고 보류로 둔다", () => {
    const seen = { ...mailPointer(3, ID), enters: 5, shown: true };
    expect(heldStep("alone", seen, 5, true)).toBe("wait");
    expect(heldStep("changed", seen, 5, true)).toBe("wait");
  });
});
