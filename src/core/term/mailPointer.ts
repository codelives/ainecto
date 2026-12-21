import { MAIL_TOOL } from "./mailLaunch";
import type { InputSight } from "./screen";

/**
 * 자동 안내 한 줄(총괄 자동 수신 설계 «2») — 입력칸에는 건수와 안내 번호만 넣는다. 이름·본문·경로·수령표는 넣지 않는다.
 * 붙이기 → Enter 보류 또는 실행 → 제출 확인을 가르는 판정(순수 함수). 실제 쓰기는 TermSession.typeNotice·pressNotice 두 곳.
 */
export interface Pointer {
  line: string;
  noticeId: string;
  /** 붙인 순간까지 이 세션에 쓴 Enter 수 — 그대로면 아직 아무도 제출하지 않았다. */
  enters: number;
  /** 붙인 줄이 입력칸에 온전히 보인 적이 있다 — 그 전에는 «안 보임»을 지워짐으로 보지 않는다(앱이 늦게 그릴 수 있다). */
  shown: boolean;
}

export function mailPointer(count: number, noticeId: string): Pointer {
  return { line: `[Mail] ${count} messages. Run ${MAIL_TOOL} take ${noticeId}`, noticeId, enters: 0, shown: false };
}

/** 넣기 결과 — not-sent: 0바이트 · held: 붙였고 Enter 는 아직 · submitted: Enter 뒤 입력칸을 떠남 · leftover: Enter 뒤에도 남음 · unknown: 확인 불가. */
export type NoticeOutcome = { state: "not-sent" | "held" | "submitted" | "leftover" | "unknown"; code?: string };

/** 안내를 쓰는 쪽의 실행권 — 던지면 그 쓰기를 하지 않는다. typed·pressing 은 쓰기에 들어서는 순간 한 번(시도 사실을 먼저 적는다). */
export interface NoticeHold {
  check(): void;
  typed(): void;
  pressing(): void;
}

/** 입력칸 속 안내 — alone: 안내만 온전히, 커서가 끝 · changed: 안내에 다른 글이 섞였거나 커서가 옮겨 감 · absent: 안내가 없음 · unreadable: 칸을 알아보지 못함. */
export type PointerSight = "alone" | "changed" | "absent" | "unreadable";

export function pointerSight(sight: InputSight | undefined, pointer: Pointer): PointerSight {
  if (!sight) return "unreadable";
  // 폭에 따라 줄이 바뀐 자리는 공백으로 보일 수도, 없어질 수도 있다 — 공백을 빼고 견준다.
  const text = sight.text.replace(/\s+/g, "");
  if (sight.end && text === pointer.line.replace(/\s+/g, "")) return "alone";
  return text.includes(pointer.noticeId) ? "changed" : "absent";
}

/**
 * 보류한 안내의 다음 — press: 아직 누르지 않은 Enter 만 · release: 제출되지 않고 지워진 것이 확실(다시 후보) · unknown: 사라졌지만 누가 제출했을 수 있음 · wait: 그대로.
 */
export function heldStep(seen: PointerSight, pointer: Pointer, enters: number): "press" | "release" | "unknown" | "wait" {
  if (seen === "alone") return "press";
  if (seen !== "absent" || !pointer.shown) return "wait";
  return enters === pointer.enters ? "release" : "unknown";
}
