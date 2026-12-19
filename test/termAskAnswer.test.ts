import { answerProblem, answerStep } from "../src/core/term/askAnswer";
import type { AskSight } from "../src/core/term/promptBox";

/** 질문 답의 다음 쓰기(0.21.3 · 설계 _workspace/astra-dialog-answer-design.md «3»·«6») — 순수 함수. 보기 3개 + 직접 입력(4번) 창. */
const FORM = "form-a";
const at = (focus: AskSight["focus"], draft = focus.at === "typed", form = FORM): AskSight => ({ kind: "ask", form, other: 4, focus, draft, room: 70 });

describe("질문 답 — 다음 쓰기(answerStep)", () => {
  it("첫째·중간·이미 빈 직접 입력에서 시작 — ↓ 는 남은 칸 수만큼, 빈 편집이면 붙여넣기, 원문 전체와 끝 커서면 Enter", () => {
    expect(answerStep(FORM, undefined, at({ at: "option", item: 1 }), "1")).toEqual({ ok: true, next: "down", expect: { at: "option", item: 2 }, downs: 3 });
    expect(answerStep(FORM, undefined, at({ at: "option", item: 3 }), "1")).toEqual({ ok: true, next: "down", expect: { at: "blank" }, downs: 1 });
    expect(answerStep(FORM, undefined, at({ at: "blank" }), "1")).toEqual({ ok: true, next: "paste", expect: { at: "typed", text: "1" } });
    // 한 번에 하나씩 — 기대대로 옮겨 갔으면 다음 키.
    expect(answerStep(FORM, { at: "option", item: 2 }, at({ at: "option", item: 2 }), "1")).toMatchObject({ ok: true, next: "down" });
    expect(answerStep(FORM, { at: "blank" }, at({ at: "blank" }), "1")).toMatchObject({ ok: true, next: "paste" });
    expect(answerStep(FORM, { at: "typed", text: "수정요청" }, at({ at: "typed", text: "수정요청", end: true }), "수정요청")).toEqual({ ok: true, next: "enter" });
  });

  it("무반영·두 칸 이동·되돌아감·다른 질문·기존 초안·같은 길이 다른 글·한 글자 누락/중복·끝이 아닌 커서는 멈춘다", () => {
    const stopped = (step: ReturnType<typeof answerStep>): string => (step.ok ? "went on" : step.code);
    expect(stopped(answerStep(FORM, { at: "option", item: 2 }, at({ at: "option", item: 1 }), "1")), "무반영").toBe("TERM_SUBMIT_UNVERIFIED");
    expect(stopped(answerStep(FORM, { at: "option", item: 2 }, at({ at: "option", item: 3 }), "1")), "두 칸").toBe("TERM_SUBMIT_UNVERIFIED");
    expect(stopped(answerStep(FORM, { at: "option", item: 3 }, at({ at: "option", item: 2 }), "1")), "되돌아감").toBe("TERM_SUBMIT_UNVERIFIED");
    expect(stopped(answerStep(FORM, { at: "blank" }, at({ at: "option", item: 1 }), "1")), "처음으로 돌아감").toBe("TERM_SUBMIT_UNVERIFIED");
    expect(stopped(answerStep(FORM, { at: "option", item: 2 }, at({ at: "option", item: 2 }, false, "form-b"), "1")), "다른 질문").toBe("TERM_SUBMIT_UNVERIFIED");
    expect(stopped(answerStep(FORM, undefined, at({ at: "option", item: 1 }, true), "1")), "초안(보기 선택 중)").toBe("TERM_SUBMIT_DRAFT");
    expect(stopped(answerStep(FORM, undefined, at({ at: "typed", text: "draft", end: true }), "1")), "초안(편집 중)").toBe("TERM_SUBMIT_DRAFT");
    expect(stopped(answerStep(FORM, { at: "option", item: 2 }, at({ at: "option", item: 2 }, true), "1")), "이동 중 초안").toBe("TERM_SUBMIT_UNVERIFIED");
    for (const [shown, end] of [["2", true], ["수정요", true], ["수정요청청", true], ["수정요청", false], ["다른요청", true]] as const) {
      expect(stopped(answerStep(FORM, { at: "typed", text: "수정요청" }, at({ at: "typed", text: shown, end }), "수정요청")), `${shown}/${end}`)
        .toBe("TERM_SUBMIT_UNVERIFIED");
    }
    expect(stopped(answerStep(FORM, { at: "typed", text: "1" }, at({ at: "blank" }), "1")), "붙인 글이 안 보임").toBe("TERM_SUBMIT_UNVERIFIED");
  });
});

describe("질문 답 — 보낼 수 있는 글(answerProblem)", () => {
  it("숫자 한 글자·한글(폭 2)·마침표와 공백이 든 한 줄은 받는다", () => {
    expect(answerProblem("1", 70)).toBeUndefined();
    expect(answerProblem("수정요청", 70)).toBeUndefined();
    expect(answerProblem("2. 먼저 설명", 70)).toBeUndefined();
  });

  it("빈 글·공백뿐·앞뒤 공백·줄바꿈·ESC·DEL·C1·방향 제어·붙여넣기 끝·경로·저장 이미지 이름·폭을 모르는 글자(결합 문자·이모지·한자)·한 행 초과는 거절", () => {
    for (const text of ["", "   ", " 1", "1 ", "a\nb", "a\rb", "a\x1b[201~b", "a\x7fb", "a\u0085b", "a\u202eb", "/tmp/a.png", "~/x", "./run.sh",
      "00000000-0000-4000-8000-000000000000.png", "e\u0301", "좋아요👍", "漢字", "가".repeat(36), "z".repeat(71)]) {
      expect(answerProblem(text, 70), JSON.stringify(text)).toBeDefined();
    }
    // 12-19 실측 — 80폭에서 70칸(영문 70자 · 한글 35자)까지 한 줄.
    expect(answerProblem("가".repeat(35), 70)).toBeUndefined();
    expect(answerProblem("z".repeat(70), 70)).toBeUndefined();
  });
});
