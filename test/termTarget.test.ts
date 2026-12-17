import { pickTarget } from "../src/core/term/target";
import type { ListedSession } from "../src/core/term/protocol";

/** `<uuid|이름>` 풀기(세션 유지 구조 원칙 2 · G7) — uuid 면 그것, 이름이면 정확히 하나일 때만. */
const row = (name: string, instance?: string, label?: string): ListedSession =>
  ({ name, pid: 1, clients: 0, cols: 80, rows: 24, cwd: "/", command: null, agentState: "unknown", ...(instance !== undefined ? { instance } : {}), ...(label !== undefined ? { label } : {}) });
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

describe("pickTarget", () => {
  it("uuid 가 맞으면 그 세션(이름이 무엇이든) · 이름이 하나면 그 세션의 uuid 를 싣는다 · 옛 데몬(인스턴스 없음)은 이름만", () => {
    expect(pickTarget([row("a", A), row("b", B)], B)).toEqual({ name: "b", instance: B });
    expect(pickTarget([row("a", A), row("b", B)], "a")).toEqual({ name: "a", instance: A });
    expect(pickTarget([row(A, B), row("x", A)], A)).toEqual({ name: "x", instance: A });   // uuid 가 먼저
    expect(pickTarget([row("old")], "old")).toEqual({ name: "old" });
  });

  it("이름이 여럿이면 «uuid 로 지정» · 없으면 «세션 없음»", () => {
    expect(() => pickTarget([row("a", A), row("a", B)], "a")).toThrow(expect.objectContaining({ code: "TERM_AMBIGUOUS_NAME" }));
    expect(() => pickTarget([row("a", A)], "z")).toThrow(expect.objectContaining({ code: "TERM_NO_SESSION" }));
  });

  it("W03 — 앱에서 바꾼 이름(label)으로도 찾는다 · 데몬 이름은 그대로 싣는다 · 이름·label 을 합쳐 둘 이상이면 «uuid 로 지정»", () => {
    expect(pickTarget([row("dev", A, "api 서버"), row("b", B)], "api 서버")).toEqual({ name: "dev", instance: A });
    expect(pickTarget([row("dev", A, "dev")], "dev")).toEqual({ name: "dev", instance: A });   // 이름 = label 인 한 세션
    expect(() => pickTarget([row("dev", A), row("x", B, "dev")], "dev")).toThrow(expect.objectContaining({ code: "TERM_AMBIGUOUS_NAME" }));
    expect(() => pickTarget([row("a", A, "web"), row("b", B, "web")], "web")).toThrow(expect.objectContaining({ code: "TERM_AMBIGUOUS_NAME" }));
  });

  it("W03 r1 P0-1 — uuid 모양 참조는 label 로 넘어가지 않는다: 끝난 A 의 uuid 를 label 로 단 B 를 겨누지 않고 «세션 없음» · 데몬 이름 호환은 그대로", () => {
    expect(() => pickTarget([row("b", B, A)], A)).toThrow(expect.objectContaining({ code: "TERM_NO_SESSION" }));
    expect(pickTarget([row("a", A), row("b", B, A)], A)).toEqual({ name: "a", instance: A });   // 살아 있으면 uuid 가 먼저
    expect(pickTarget([row(A, B)], A)).toEqual({ name: A, instance: B });   // uuid 모양의 데몬 이름(옛 구조)은 그대로 찾는다
  });

  it("BL-G-5 W03 r2 P1-2 — 대문자를 섞은 uuid 모양도 label 로 넘어가지 않는다: A 의 uuid 를 대문자로 쓴 참조가 그 문자열을 label 로 단 B 를 겨누지 않는다", () => {
    const upperA = A.toUpperCase();
    const mixedA = "00000000-0000-4000-8000-00000000000A";
    expect(() => pickTarget([row("a", A), row("b", B, upperA)], upperA)).toThrow(expect.objectContaining({ code: "TERM_NO_SESSION" }));
    expect(() => pickTarget([row("b", B, mixedA)], mixedA)).toThrow(expect.objectContaining({ code: "TERM_NO_SESSION" }));
    expect(pickTarget([row(upperA, B)], upperA)).toEqual({ name: upperA, instance: B });   // 데몬 이름은 대문자 모양이어도 그대로 찾는다
  });
});
