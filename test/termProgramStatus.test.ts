import { TERM_STRING_HOLD_MAX_CHARS } from "../src/core/term/limits";
import { ProgramStatus } from "../src/core/term/programStatus";
import { QueryFilter, type BoundaryEvent } from "../src/core/term/queryFilter";

/** 세션 경계와 같은 배선 — 출력을 덩어리로 넣고, holder 가 PTY 에 돌려줄 답을 모은다(session.ts handleOutput 과 같은 순서). */
function boundary(): { push(chunk: string): void; replies: string[]; status: ProgramStatus } {
  const status = new ProgramStatus();
  const replies: string[] = [];
  const filter = new QueryFilter((event: BoundaryEvent) => {
    const reply = status.observe(event);
    if (reply !== undefined) {
      replies.push(reply);
    }
  });
  return { push: (chunk) => void filter.push(chunk, false), replies, status };
}

const report = (body: string, end = "\x07"): string => `\x1b]7501;${body}${end}`;

describe("term program status (OSC 7501)", () => {
  it("상태 — 보고가 없으면 «상태 모름», 루트 보고는 그 상태", () => {
    const wire = boundary();
    expect(wire.status.agentState()).toBe("unknown");
    for (const state of ["idle", "working", "done", "error"] as const) {
      wire.push(report(`state=${state}:app=claude`));
      expect(wire.status.agentState()).toBe(state);
    }
  });

  it("쉬는 중(저절로 닫기) — 루트와 하위가 모두 idle·done 일 때만 · 보고 없음·하위 작업 중·차단·오류·상실이면 아니다", () => {
    const rest = (...reports: string[]): boolean => {
      const wire = boundary();
      for (const text of reports) wire.push(text);
      return wire.status.atRest();
    };
    expect(rest()).toBe(false);
    expect(rest(report("state=idle:id=sub"))).toBe(false);
    for (const state of ["idle", "done"]) expect(rest(report(`state=${state}`)), state).toBe(true);
    for (const state of ["working", "blocked", "error"]) {
      expect(rest(report(`state=${state}`)), state).toBe(false);
      expect(rest(report("state=done"), report(`state=${state}:id=a/b`)), `하위 ${state}`).toBe(false);
    }
    expect(rest(report("state=done"), report("state=working:id=a"), report("state=done:id=a"))).toBe(true);
    expect(rest(report("state=done"), "\x1bc")).toBe(false);
  });

  it("쉬는 중 — 상태 기록을 한 번이라도 잃었으면 루트가 다시 done 이어도 아니다(검토 P0-2) · 앱이 전부 지우거나 셸로 돌아온 뒤의 보고만 다시 믿는다", () => {
    const records = Array.from({ length: 257 }, (_, index) => report(`state=done:id=s${index}`)).join("");
    for (const [what, lose] of [["잘린 보고", `\x1b]7501;state=blocked:id=a:msg=${"A".repeat(TERM_STRING_HOLD_MAX_CHARS)}\x07`], ["해석 못 한 보고", report("state=waiting:id=a")],
      ["화면 초기화", "\x1bc"], ["기록 수 초과", records]] as const) {
      const wire = boundary();
      for (const text of [report("state=working"), report("state=working:id=a"), lose, report("state=done")]) wire.push(text);
      expect(wire.status.agentState(), what).toBe("done");
      expect(wire.status.lost(), what).toBe(false);
      expect(wire.status.atRest(), what).toBe(false);
      wire.push(report("state=clear"));
      wire.push(report("state=done"));
      expect(wire.status.atRest(), `${what} 뒤 전부 지움`).toBe(true);
    }
    // 첫 보고부터 잘렸다 — 그것이 어느 하위의 무엇이었는지 모른다. 보고가 없던 때의 화면 초기화는 잃은 것이 없다.
    const first = boundary();
    for (const text of [report("state=waiting:id=a"), report("state=done")]) first.push(text);
    expect(first.status.atRest()).toBe(false);
    const fresh = boundary();
    for (const text of ["\x1bc", report("state=done")]) fresh.push(text);
    expect(fresh.status.atRest()).toBe(true);
  });

  it("상태 — 하위 blocked 는 루트 idle 이 덮지 않고, clear 로 그 하위가 지워진 뒤에야 루트로 돌아간다", () => {
    const wire = boundary();
    wire.push(report("state=blocked:kind=question:id=startup/update"));
    wire.push(report("state=idle"));
    expect(wire.status.agentState()).toBe("blocked");
    wire.push(report("state=idle:id=startup/update"));
    expect(wire.status.agentState()).toBe("idle");
    wire.push(report("state=blocked:kind=permission:id=startup/update/inner"));
    expect(wire.status.agentState()).toBe("blocked");
    // clear 는 그 id 와 아래를 모두 지운다.
    wire.push(report("state=clear:id=startup"));
    expect(wire.status.agentState()).toBe("idle");
    // id 없는 clear 는 전부 — 루트도 없으니 상태 모름.
    wire.push(report("state=clear"));
    expect(wire.status.agentState()).toBe("unknown");
  });

  it("상태 — BEL·ST·C1 ST 종결과 어디서 잘린 덩어리든 같은 결과", () => {
    const whole = `${report("state=working", "\x1b\\")}글${report("state=blocked:id=a", "\x9c")}`;
    for (let cut = 0; cut <= whole.length; cut += 1) {
      const wire = boundary();
      wire.push(whole.slice(0, cut));
      wire.push(whole.slice(cut));
      expect(wire.status.agentState(), `cut ${cut}`).toBe("blocked");
    }
  });

  it("질의 — 분할돼 와도 답은 한 번, 질의의 종결 글자를 따른다", () => {
    for (const [query, answer] of [["\x1b]7501;?\x07", "\x1b]7501;?\x07"], ["\x1b]7501;?\x1b\\", "\x1b]7501;?\x1b\\"], ["\x9d7501;?\x9c", "\x1b]7501;?\x1b\\"]]) {
      const stream = `a${query}\x1b[c`;
      for (let cut = 0; cut <= stream.length; cut += 1) {
        const wire = boundary();
        wire.push(stream.slice(0, cut));
        wire.push(stream.slice(cut));
        expect(wire.replies, `${JSON.stringify(query)} cut ${cut}`).toEqual([answer]);
      }
    }
  });

  it("질의 — CAN 으로 취소된 질의·다른 OSC·보고에는 답하지 않는다", () => {
    const wire = boundary();
    wire.push("\x1b]7501;?\x18\x1b]11;?\x07\x1b]0;제목\x07");
    wire.push(report("state=idle"));
    expect(wire.replies).toEqual([]);
  });

  it("상태 모름 — 해석하지 못한 보고(모르는 state·잘못된 id·base64·제어 문자·상한 초과)는 이전 증거를 버린다", () => {
    const control = Buffer.from("a\x1bb", "utf8").toString("base64");
    const bad = [
      "state=sleeping",
      "app=claude",
      "state=idle:id=a//b",
      `state=idle:id=${"x".repeat(33)}`,
      `state=idle:id=${Array.from({ length: 9 }, () => "a").join("/")}`,
      "state=idle:msg=not.base64",
      `state=idle:msg=${control}`,
      `state=idle:msg=${Buffer.from("x".repeat(2049)).toString("base64")}`,
    ];
    for (const body of bad) {
      const wire = boundary();
      wire.push(report("state=blocked:id=a"));
      wire.push(report(body));
      expect(wire.status.agentState(), body).toBe("unknown");
    }
  });

  it("상태 — 잘못된 짝 하나는 건너뛰고(명세) 같은 열쇠는 마지막 값", () => {
    const wire = boundary();
    wire.push(report("state=working:BAD=1:junk:state=done"));
    expect(wire.status.agentState()).toBe("done");
  });

  it("상태 모름 — 화면 초기화(RIS)·셸 프롬프트(OSC 133 A)·상한을 넘어 잘린 보고", () => {
    for (const reset of ["\x1bc", "\x1b]133;A\x07", "\x1b]133;A;cl=m\x1b\\", report(`state=idle:msg=${"A".repeat(4096)}`)]) {
      const wire = boundary();
      wire.push(report("state=working"));
      wire.push(reset);
      expect(wire.status.agentState(), JSON.stringify(reset.slice(0, 12))).toBe("unknown");
    }
  });

  it("상태 — RIS 아닌 ESC 시퀀스·OSC 133 의 다른 표지는 증거를 두고 간다", () => {
    const wire = boundary();
    wire.push(report("state=working"));
    wire.push("\x1b7\x1b8\x1b]133;C\x07\x1b(B");
    expect(wire.status.agentState()).toBe("working");
  });
});

describe("term program status — 상한을 넘어 잘린 보고", () => {
  it("세션 경계 필터가 잘라 흘린 7501 보고는 상태 모름", async () => {
    const { TERM_STRING_HOLD_MAX_CHARS } = await import("../src/core/term/limits");
    const wire = boundary();
    wire.push(report("state=working"));
    wire.push(report(`state=idle:msg=${"A".repeat(TERM_STRING_HOLD_MAX_CHARS)}`));
    expect(wire.status.agentState()).toBe("unknown");
  });

  it("사용자 제출(term 우편함 03) — 판본은 상태가 실제로 바뀔 때마다 오른다(같은 보고 반복은 아님 · blocked→idle 은 두 번) · 셸 프롬프트는 «지원 앱 아님»으로 · 리셋·잘림·해석 불가는 «지원하던 앱의 상태 상실»", () => {
    const wire = boundary();
    expect(wire.status.revision()).toBe(0);
    expect(wire.status.lost()).toBe(false);
    wire.push(report("state=idle"));
    const idle = wire.status.revision();
    wire.push(report("state=idle"));
    expect(wire.status.revision(), "같은 보고 반복").toBe(idle);
    wire.push(report("state=blocked:id=a"));
    wire.push(report("state=clear:id=a"));
    expect(wire.status.revision()).toBe(idle + 2);
    expect(wire.status.agentState()).toBe("idle");
    wire.push("\x1bc");
    expect(wire.status.lost(), "리셋 — 지원하던 앱의 상태를 잃음").toBe(true);
    expect(wire.status.revision()).toBe(idle + 3);
    wire.push(report("state=idle"));
    expect(wire.status.lost()).toBe(false);
    wire.push("\x1b]133;A\x07");
    expect(wire.status.lost(), "셸로 돌아옴 — 상태 없는 셸(상실 아님)").toBe(false);
    expect(wire.status.agentState()).toBe("unknown");
    expect(wire.status.revision()).toBe(idle + 5);
    wire.push(report("state=working"));
    wire.push(report("state=bogus"));
    expect(wire.status.lost(), "해석 불가 보고").toBe(true);
    expect(new ProgramStatus().lost(), "처음부터 보고 없는 셸").toBe(false);
  });

  it("질문 답 후보(0.21.3) — 루트의 blocked + kind=question 한 번만 · 하위 질문·하위 차단/오류 동반·다른 종류·kind 누락/중복·상실·clear·셸 복귀는 아니다", () => {
    const wire = boundary();
    wire.push(report("state=blocked:app=claude-code:kind=question:msg=UGljaw"));
    expect(wire.status.rootQuestion()).toBe(true);
    expect(wire.status.agentState(), "집계는 그대로 blocked").toBe("blocked");
    for (const body of ["state=blocked:kind=permission", "state=blocked", "state=blocked:kind=question:kind=question", "state=blocked:kind=Question",
      "state=working:kind=question"]) {
      const other = boundary();
      other.push(report(body));
      expect(other.status.rootQuestion(), body).toBe(false);
    }
    // 루트 idle + 하위 질문 · 루트 질문 + 하위 blocked/error.
    const child = boundary();
    child.push(report("state=idle"));
    child.push(report("state=blocked:kind=question:id=sub"));
    expect(child.status.rootQuestion()).toBe(false);
    for (const state of ["blocked:kind=permission", "error"]) {
      const both = boundary();
      both.push(report("state=blocked:kind=question"));
      both.push(report(`state=${state}:id=sub`));
      expect(both.status.rootQuestion(), state).toBe(false);
    }
    const idleChild = boundary();
    idleChild.push(report("state=blocked:kind=question"));
    idleChild.push(report("state=working:id=sub"));
    expect(idleChild.status.rootQuestion(), "하위 working 은 막지 않는다").toBe(true);
    // 잘림·리셋·clear·셸 프롬프트는 질문을 버린다.
    for (const end of ["\x1b]7501;state=blocked:kind=question:msg=" + "A".repeat(5000) + "\x07", "\x1bc", report("state=clear"), "\x1b]133;A\x07"]) {
      const gone = boundary();
      gone.push(report("state=blocked:kind=question"));
      gone.push(end);
      expect(gone.status.rootQuestion()).toBe(false);
    }
  });

  it("질문 판본(0.21.3) — 같은 blocked 안의 질문 → 권한 → 질문 전환도 판본이 오른다 · 같은 보고 되풀이는 그대로", () => {
    const wire = boundary();
    wire.push(report("state=blocked:kind=question"));
    const first = wire.status.revision();
    wire.push(report("state=blocked:kind=question:msg=QQ"));
    expect(wire.status.revision()).toBe(first);
    wire.push(report("state=blocked:kind=permission"));
    expect(wire.status.revision()).toBe(first + 1);
    expect(wire.status.rootQuestion()).toBe(false);
    wire.push(report("state=blocked:kind=question"));
    expect(wire.status.revision()).toBe(first + 2);
    expect(wire.status.rootQuestion()).toBe(true);
  });

  it("차례의 모양(멈춘 작업자) — 하위가 일하면 일하는 중 · 어느 id 든 차단이면 창 · 차단이 모두 로그인 확인이면 sign-in · 잃은 하위가 있을 수 있어도 쉰다", () => {
    const sight = (...reports: string[]): string => {
      const wire = boundary();
      for (const text of reports) wire.push(text);
      return wire.status.turnSight();
    };
    expect(sight()).toBe("unknown");
    expect(sight(report("state=done"))).toBe("rest");
    expect(sight(report("state=done"), report("state=working:id=a"))).toBe("working");
    expect(sight(report("state=done"), report("state=error:id=a"))).toBe("rest");
    expect(sight(report("state=error"), report("state=working:id=a"))).toBe("error");
    expect(sight(report("state=working"), report("state=blocked:kind=permission:id=a"))).toBe("blocked");
    expect(sight(report("state=blocked:kind=auth"))).toBe("sign-in");
    expect(sight(report("state=blocked:kind=auth"), report("state=blocked:kind=permission:id=a"))).toBe("blocked");
    for (const body of ["state=blocked:kind=permission", "state=blocked", "state=blocked:kind=auth:kind=auth"]) expect(sight(report(body)), body).toBe("blocked");
    expect(sight(report("state=blocked:kind=auth"), report("state=blocked:kind=permission"))).toBe("blocked");
    expect(sight(report("state=blocked:kind=auth"), report("state=idle"))).toBe("rest");
    expect(sight(report("state=working"), "\x1bc")).toBe("unknown");
    expect(sight(report("state=working"), "\x1bc", report("state=done"))).toBe("rest");
    const wire = boundary();
    wire.push(report("state=blocked:kind=auth"));
    const first = wire.status.revision();
    wire.push(report("state=blocked:kind=permission"));
    expect(wire.status.revision(), "로그인 확인 → 권한도 판본이 오른다").toBe(first + 1);
  });
});
