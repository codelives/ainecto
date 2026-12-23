import { MAIL_TOOL } from "./mailLaunch";
import type { InputSight } from "./screen";

/**
 * 자동 안내 한 줄(총괄 자동 수신 설계 «2») — 입력칸에는 건수와 안내 번호, 읽는 법만 넣는다. 이름·본문·경로·수령표는 넣지 않는다.
 * 붙이기 → Enter 보류 또는 실행 → 제출 확인을 가르는 판정(순수 함수). 실제 쓰기는 TermSession.typeNotice·pressNotice 두 곳.
 */
export interface Pointer {
  line: string;
  noticeId: string;
  /** 붙인 순간까지 이 세션에 쓴 Enter 수 — 그대로면 아직 아무도 제출하지 않았다. */
  enters: number;
  /** 붙인 줄이 입력칸에 보인 적이 있다(다른 글과 섞였어도) — 그 전에는 «안 보임»을 지워짐으로 보지 않는다(앱이 늦게 그릴 수 있다). */
  shown: boolean;
  /** 붙인 순간까지 이 세션이 받은 다른 입력(자동 안내 밖)의 누계 — 늘었으면 사람이 손댔다. 그 안내에는 다시는 Enter 를 누르지 않는다. */
  others: number;
  /** 앱이 도로 내놓은 입력 뒤에 붙였다(끼어들기) — 그 글 뒤에 안내가 온전하면 «안내만»과 같이 본다. */
  tail?: true;
}

/** cli = 우편 도구가 없는 세션(agy) — 번호를 받는 명령이 없어 안내 번호는 표시로만 싣는다. */
export function mailPointer(count: number, noticeId: string, cli = false): Pointer {
  return { line: cli ? `[Mail] ${count} messages (notice ${noticeId}). Run ainecto term mail check` : `[Mail] ${count} messages. Run ${MAIL_TOOL} take ${noticeId}`, noticeId, enters: 0, shown: false, others: 0 };
}

/** 넣기 결과 — not-sent: 0바이트 · held: 붙였고 Enter 는 아직 · submitted: Enter 뒤 입력칸을 떠남 · leftover: Enter 뒤에도 남음 · unknown: 확인 불가. */
export type NoticeOutcome = { state: "not-sent" | "held" | "submitted" | "leftover" | "unknown"; code?: string };

/** 안내를 쓰는 쪽의 실행권 — 던지면 그 쓰기를 하지 않는다. typed·pressing 은 쓰기에 들어서는 순간 한 번(시도 사실을 먼저 적는다). */
export interface NoticeHold {
  check(): void;
  typed(): void;
  pressing(): void;
}

/** 입력칸 속 안내 — alone: 안내만 온전히(tail 이면 앱이 내놓은 글 뒤에), 커서가 끝 · changed: 안내에 다른 글이 섞였거나 커서가 옮겨 감 · absent: 안내가 없음 · unreadable: 칸을 알아보지 못함. */
export type PointerSight = "alone" | "changed" | "absent" | "unreadable";

export function pointerSight(sight: InputSight | undefined, pointer: Pointer): PointerSight {
  if (!sight) return "unreadable";
  if (sight.end && wrapped(sight.text.split("\n"), pointer.line, 0)) return "alone";
  if (pointer.tail && sight.end && sight.text.replace(/\s+/g, "").endsWith(pointer.line.replace(/\s+/g, ""))) return "alone";
  if (sight.bare) return "unreadable";
  return sight.text.replace(/\s+/g, "").includes(pointer.noticeId) ? "changed" : "absent";
}

/**
 * 칸의 줄들이 원문 한 줄을 화면 폭에서 접은 것인가 — 접힌 자리(줄 사이)만 너그럽게 본다: 그 자리의 공백 한 칸은 보이지 않을 수 있다.
 * 그 밖의 공백·글자는 원문과 똑같아야 한다(덧붙인 공백도 «다른 글»이다). 순수 함수.
 */
function wrapped(rows: readonly string[], line: string, at: number): boolean {
  const [row, ...rest] = rows;
  if (row === undefined || !line.startsWith(row, at)) return false;
  const next = at + row.length;
  if (rest.length === 0) return next === line.length;
  return wrapped(rest, line, next) || (line[next] === " " && wrapped(rest, line, next + 1));
}

/**
 * 보류한 안내의 다음 — press: 아직 누르지 않은 Enter 만 · release: 제출되지 않고 지워진 것이 확실(다시 후보) · unknown: 사라졌지만 누가 제출했을 수 있음 · wait: 그대로.
 * touched(붙인 뒤 다른 입력이 들어옴)면 누르지 않는다 — 화면 반영이 늦을 수 있어 칸이 원문과 같아 보여도 사람 글이 섞였을 수 있다. 보류로 남는다.
 */
export function heldStep(seen: PointerSight, pointer: Pointer, enters: number, touched: boolean): "press" | "release" | "unknown" | "wait" {
  if (seen === "alone") return touched ? "wait" : "press";
  if (seen !== "absent") return "wait";
  // 본 적이 없어도 그 뒤 Enter 가 나갔으면 더 기다리지 않는다 — 도구가 늦게 그려 사람 글·Enter 와 한꺼번에 지나갔으면 다시는 보이지 않는다(그 세션의 안내가 모두 막힌다).
  if (enters !== pointer.enters) return "unknown";
  return pointer.shown ? "release" : "wait";
}
