import type { AskSight } from "./promptBox";
import { isSavedImageName } from "./remoteImage";

/**
 * 웹 입력창으로 Claude 단일 질문에 답하기(0.21.3 · 설계 _workspace/astra-dialog-answer-design.md «3» · 12-19 실측 Claude 2.1.353) — 순수 함수만.
 * 한 번의 보내기 = 같은 질문에서 ↓ 한 번마다 다음 보기 확인 → 직접 입력의 빈 편집 확인 → 붙여넣기 한 번 → 원문 전체와 끝 커서 확인 → Enter 한 번.
 * 번호키·Tab·↑·중간 Enter·Space·클릭은 쓰지 않는다. 실제 쓰기·전경 확인·잠금은 TermSession.submit 과 입력 실행자가 한다.
 */

/** 직전 쓰기 뒤 화면에 있어야 할 초점 — 처음(아무것도 안 씀)은 undefined. */
export type AnswerExpect = { at: "option"; item: number } | { at: "blank" } | { at: "typed"; text: string };

/** 다음 쓰기 — 거절이면 code(첫 쓰기 전 기준의 미실행 코드)와 사유. */
export type AnswerStep =
  | { ok: true; next: "down"; expect: AnswerExpect; downs: number }
  | { ok: true; next: "paste"; expect: AnswerExpect }
  | { ok: true; next: "enter" }
  | { ok: false; code: string; why: string };

/**
 * 지금 관찰에서 다음 쓰기 하나. form = 첫 관찰의 고정 영역(같은 질문이어야) · expect = 직전 쓰기가 만든 기대 초점(처음은 undefined).
 * ★기대와 조금이라도 다르면(무반영·두 칸 이동·되돌아감·다른 창·초안) 멈춘다. downs = 남은 ↓ 횟수(이번 것 포함 — 기한 확인용).
 */
export function answerStep(form: string, expect: AnswerExpect | undefined, sight: AskSight, text: string): AnswerStep {
  if (sight.form !== form) return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: "the question on the screen changed" };
  const { focus } = sight;
  if (expect === undefined) {
    if (sight.draft || focus.at === "typed") return { ok: false, code: "TERM_SUBMIT_DRAFT", why: "the question's answer box already has text typed into it" };
  } else if (!sameFocus(expect, sight)) {
    return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: "the question did not move to where it was expected" };
  }
  if (focus.at === "option") {
    if (focus.item >= sight.other) return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: "the question's selection is not on an option" };
    const item = focus.item + 1;
    return { ok: true, next: "down", expect: item === sight.other ? { at: "blank" } : { at: "option", item }, downs: sight.other - focus.item };
  }
  if (focus.at === "blank") return { ok: true, next: "paste", expect: { at: "typed", text } };
  return { ok: true, next: "enter" };
}

/** 기대한 초점과 지금 관찰이 정확히 같은가 — 이동 중에는 직접 입력이 비어 있어야, 붙인 뒤에는 원문 전체와 끝 커서. */
function sameFocus(expect: AnswerExpect, sight: AskSight): boolean {
  const { focus } = sight;
  if (expect.at === "option") return focus.at === "option" && focus.item === expect.item && !sight.draft;
  if (expect.at === "blank") return focus.at === "blank" && !sight.draft;
  return focus.at === "typed" && focus.text === expect.text && focus.end;
}

/**
 * 질문 답으로 붙일 수 없는 글이면 그 사유(이동 전에 거절한다). 한 조각의 비지 않은 한 줄만 — 앞뒤 공백·공백뿐·제어 문자(CR/LF·ESC·DEL·C1)·방향 제어,
 * 이미지·파일 경로로 읽힐 수 있는 한 낱말, 폭을 미리 알 수 없는 글자(인쇄 가능한 ASCII 와 한글 음절만 받는다), 한 행에 원문과 끝 커서가 들어가지 않는 길이.
 * room = 직접 입력 행에서 답이 한 줄로 들어가는 칸 수(판독기가 화면에서 정한다 — AskSight.room).
 */
export function answerProblem(text: string, room: number): string | undefined {
  if (text.trim() === "") return "the answer is empty";
  if (text !== text.trim()) return "the answer starts or ends with a space";
  if (/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(text)) return "the answer has control characters or line breaks";
  if (/^(~|\.{1,2})?\/\S*$/.test(text) || isSavedImageName(text.slice(text.lastIndexOf("/") + 1))) return "the answer looks like a file or image path";
  let width = 0;
  for (const char of text) {
    if (/^[\u0020-\u007e]$/.test(char)) width += 1;
    else if (/^[\uac00-\ud7a3]$/.test(char)) width += 2;
    else return "the answer has characters whose width on the screen cannot be checked";
  }
  return width <= room ? undefined : "the answer is too long to fit on one line of the question";
}
