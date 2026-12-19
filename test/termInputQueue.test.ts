import { InputQueue } from "../src/core/term/inputQueue";
import { DAEMON_RESPONSE_TIMEOUT_MS, INPUT_QUEUE_MAX_BYTES, INPUT_QUEUE_MAX_ITEMS, INPUT_REFLECT_WAIT_MS } from "../src/core/term/limits";

/**
 * 세션 입력 실행자(term 우편함 02) — 설계 «11 시험 상황표»의 ‘직접 입력’·‘경합’ 줄을 사용자 경로로.
 * 화면 반영(settled)은 시험이 손으로 풀고, 반영 대기는 가짜 시계로 넘긴다.
 */
function rig() {
  const writes: string[] = [];
  const waiting: (() => void)[] = [];
  const queue = new InputQueue({
    settled: () => new Promise<void>((resolve) => waiting.push(resolve)),
  });
  /** 밀린 settled 를 모두 풀고 이어지는 마이크로태스크까지 돈다. */
  const settle = async () => {
    for (let round = 0; round < 200; round += 1) {
      for (const resolve of waiting.splice(0)) resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
  };
  /** 입력원 하나(연결) — 시험마다 따로 만들지 않으면 모두 이것. */
  const anyone = {};
  const user = (text: string, settleFirst = true, source: object = anyone, valid: () => boolean = () => true) =>
    queue.submit({ bytes: Buffer.byteLength(text), settle: settleFirst, source, valid, write: () => writes.push(text) });
  return { queue, writes, settle, user };
}

describe("term input queue (우편함 02)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("직접 입력 — raw 키는 비어 있으면 그 자리에서 쓰고, 앞선 키 이름 뒤에서는 도착 순서대로 한 조각씩 쓴다", async () => {
    const { writes, settle, user } = rig();
    void user("a", false);
    expect(writes).toEqual(["a"]);

    const named = user("enter");
    void user("한", false);
    void user("글", false);
    expect(writes).toEqual(["a"]);
    await settle();
    await named;
    expect(writes).toEqual(["a", "enter", "한", "글"]);
  });

  it("용량 — 실행 중인 한 건 뒤 대기 64건 또는 256KiB 를 넘는 새 입력은 쓰기 전에 거절하고 앞선 입력은 그대로 쓴다", async () => {
    const { writes, settle, user } = rig();
    const accepted: Promise<void>[] = [user("running")];
    for (let index = 0; index < INPUT_QUEUE_MAX_ITEMS; index += 1) accepted.push(user(`k${index}`));
    await expect(user("over")).rejects.toMatchObject({ code: "TERM_INPUT_QUEUE_FULL" });
    await settle();
    await Promise.all(accepted);
    expect(writes).toHaveLength(INPUT_QUEUE_MAX_ITEMS + 1);
    expect(writes).not.toContain("over");

    const big = rig();
    const first = [big.user("running"), big.user("x".repeat(INPUT_QUEUE_MAX_BYTES))];
    await expect(big.user("y")).rejects.toMatchObject({ code: "TERM_INPUT_QUEUE_FULL" });
    await big.settle();
    await Promise.all(first);
    expect(big.writes).toHaveLength(2);
  });

  it("세션 끝 — 대기 중 입력은 쓰지 않고 거절한다", async () => {
    const { queue, writes, settle, user } = rig();
    const pending = user("late");
    const queued = user("queued", false);
    queue.close();
    await expect(queued).rejects.toMatchObject({ code: "TERM_SESSION_ENDED" });
    await expect(user("after")).rejects.toMatchObject({ code: "TERM_SESSION_ENDED" });
    await settle();
    await expect(pending).rejects.toMatchObject({ code: "TERM_SESSION_ENDED" });
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS * 2);
    expect(writes).toEqual([]);
  });
  it("attach 과부하(P0-2) — 붙은 연결의 날것 한 조각이 거절되면 그 입력원을 닫는다: 앞서 줄 선 미실행분·뒤 조각(Enter)을 쓰지 않는다", async () => {
    const { writes, settle, user } = rig();
    const attach = {};
    const running = user("A");
    const big = user("x".repeat(INPUT_QUEUE_MAX_BYTES - 1), false, attach);
    await expect(user("XY", false, attach)).rejects.toMatchObject({ code: "TERM_INPUT_QUEUE_FULL" });
    const enter = user("\r", false, attach);
    await expect(enter).rejects.toBeDefined();
    await expect(big).rejects.toBeDefined();
    const other = user("B", false);
    await settle();
    await running;
    await other;
    expect(writes).toEqual(["A", "B"]);
  });

  it("연결 끊김(P0-3) — cancel(입력원)은 그 입력원의 미실행분만, 화면을 기다리던 건까지 바로 거절하고 다른 입력원은 그대로 쓴다", async () => {
    const { queue, writes, settle, user } = rig();
    const gone = {};
    const waiting = user("one", true, gone);
    const raw = user("k", false, gone);
    const kept = user("two");
    let refused = false;
    waiting.catch(() => { refused = true; });
    queue.cancel(gone);
    await Promise.resolve();
    expect(refused).toBe(true);
    await expect(waiting).rejects.toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    await expect(raw).rejects.toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    await settle();
    await kept;
    expect(writes).toEqual(["two"]);
  });

  it("임대 교체(P0-3) — 쓰기 직전에 입력원이 더는 유효하지 않으면(임대 세대가 바뀜) 쓰지 않고 거절한다", async () => {
    const { writes, settle, user } = rig();
    let leased = true;
    const old = user("one", true, {}, () => leased);
    leased = false;
    await settle();
    await expect(old).rejects.toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    expect(writes).toEqual([]);
  });

  it("기한(P0-3) — 데몬 응답 기한을 넘긴 미시작 입력은 앞 건이 풀려도 뒤늦게 쓰지 않는다", async () => {
    const { writes, settle, user } = rig();
    const first = user("one");
    const second = user("two");
    await vi.advanceTimersByTimeAsync(DAEMON_RESPONSE_TIMEOUT_MS + 1);
    await settle();
    await expect(first).rejects.toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    await expect(second).rejects.toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    expect(writes).toEqual([]);
  });

  it("기한(P0-3 재확인) — 보낸 쪽 기한이 이미 지난 입력은 받지 않고, 남은 시간만 단조 시계로 재서 넘기면 쓰지 않는다", async () => {
    const { queue, writes, settle } = rig();
    const submit = (text: string, remaining: number) =>
      queue.submit({ bytes: 1, settle: true, source: {}, valid: () => true, remaining, write: () => writes.push(text) });
    await expect(submit("late", 0)).rejects.toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    const short = submit("short", 100);
    await vi.advanceTimersByTimeAsync(101);
    await settle();
    await expect(short).rejects.toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    expect(writes).toEqual([]);
  });

  it("세션 끝(P0-3) — close 는 화면을 기다리던 건도 기다리지 않고 바로 거절한다", async () => {
    const { queue, writes, settle, user } = rig();
    const waiting = user("one");
    let refused = false;
    waiting.catch(() => { refused = true; });
    queue.close();
    await Promise.resolve();
    expect(refused).toBe(true);
    await settle();
    await expect(waiting).rejects.toMatchObject({ code: "TERM_SESSION_ENDED" });
    expect(writes).toEqual([]);
  });
});

/**
 * 웹 사용자 제출(term 우편함 03) — 설계 «11 시험 상황표»의 ‘사용자 제출’·‘미확정’ 줄. 본문 → 반영 대기 → 다시 다 그린 뒤 Enter 가 한 건이다.
 */
describe("term input queue — 사용자 제출 한 건(우편함 03)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 제출 한 건 — 본문·Enter 를 writes 에 남긴다. check·enterCheck 가 던지면 그 단계에서 멈춘다. */
  function submitOf(r: ReturnType<typeof rig>, body: string, options: { source?: object; check?: () => void; enterCheck?: () => void } = {}) {
    return r.queue.submit({
      bytes: Buffer.byteLength(body), settle: true, source: options.source ?? {}, valid: () => true,
      ...(options.check ? { check: options.check } : {}),
      write: () => r.writes.push(body),
      enter: { check: options.enterCheck ?? (() => undefined), write: () => r.writes.push("⏎") },
    });
  }

  it("사용자 제출 — 본문과 Enter 사이에 다른 탭의 빠른 키(날것·키 이름)가 와도 Enter 뒤에 쓴다 · Enter 는 본문을 쓴 때부터 반영 대기 뒤", async () => {
    const r = rig();
    const other = {};
    const done = submitOf(r, "설명 /tmp/a.png 질문");
    await r.settle();
    expect(r.writes).toEqual(["설명 /tmp/a.png 질문"]);
    const raw = r.user("x", false, other);
    const named = r.user("up", true, other);
    await r.settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS - 1);
    await r.settle();
    expect(r.writes).toEqual(["설명 /tmp/a.png 질문"]);
    await vi.advanceTimersByTimeAsync(1);
    await r.settle();
    await done;
    await raw;
    await named;
    expect(r.writes).toEqual(["설명 /tmp/a.png 질문", "⏎", "x", "up"]);
  });

  it("미확정 — 본문 뒤 세션이 끝나면 TERM_SUBMIT_PARTIAL(Enter 0) · 본문 뒤 차단이 보이면 TERM_SUBMIT_PARTIAL 이고 ★기다리던 다른 탭의 입력은 미실행 거절(화면 확인)", async () => {
    const ended = rig();
    const cut = submitOf(ended, "본문");
    await ended.settle();
    ended.queue.close();
    await expect(cut).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS * 2);
    await ended.settle();
    expect(ended.writes).toEqual(["본문"]);

    const blocked = rig();
    const asked = submitOf(blocked, "본문", { enterCheck: () => { throw new Error("blocked"); } });
    const next = blocked.user("⏎(B)", true, {});
    const raw = blocked.user("k", false, {});
    await blocked.settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await blocked.settle();
    await expect(asked).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
    await expect(next).rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    await expect(raw).rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    expect(blocked.writes, "남은 글을 다른 탭의 Enter 가 제출하지 않는다").toEqual(["본문"]);
    expect(blocked.queue.screenCheck()).toEqual({ no: 1, needed: true });
  });

  it("미확정 — Enter 쓰기가 던지면 TERM_SUBMIT_UNKNOWN 이고 기다리던 Enter 도 쓰지 않는다(CR 두 번 0)", async () => {
    const r = rig();
    const done = r.queue.submit({
      bytes: 1, settle: true, source: {}, valid: () => true,
      write: () => r.writes.push("본문"),
      enter: { check: () => undefined, write: () => { r.writes.push("⏎"); throw new Error("EIO"); } },
    });
    const waiting = r.user("⏎(B)", true, {});
    await r.settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await r.settle();
    await expect(done).rejects.toMatchObject({ code: "TERM_SUBMIT_UNKNOWN" });
    await expect(waiting).rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    expect(r.writes).toEqual(["본문", "⏎"]);
  });

  it("화면 확인 — 확인 전에는 새 입력(키·글·제출·번호 맞음)도 쓰지 않는다 · 로컬 터미널 입력은 풀고 쓴다(번호가 또 바뀐다) · 옛 번호를 단 늦은 키는 풀린 뒤에도 거절 · 번호 없는 입력은 풀린 뒤 그대로", async () => {
    const r = rig();
    const asked = submitOf(r, "본문", { enterCheck: () => { throw new Error("blocked"); } });
    await r.settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await r.settle();
    await expect(asked).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
    const seen = r.queue.screenCheck().no;
    await expect(r.user("x", true, {})).rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    await expect(r.queue.submit({ bytes: 1, settle: true, source: {}, valid: () => true, checkNo: seen, write: () => r.writes.push("y") }))
      .rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    await expect(submitOf(r, "또")).rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    const local = {};
    await r.queue.submit({ bytes: 1, settle: false, source: local, valid: () => true, local: true, write: () => r.writes.push("z") });
    expect(r.queue.screenCheck()).toEqual({ no: seen + 1, needed: false });
    await expect(r.queue.submit({ bytes: 1, settle: true, source: {}, valid: () => true, checkNo: seen - 1, write: () => r.writes.push("late") }),
      "확인 전에 누른 늦은 키").rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    await expect(r.queue.submit({ bytes: 1, settle: true, source: {}, valid: () => true, checkNo: 0, write: () => r.writes.push("old-web") }),
      "번호 없는 구형 원격 입력(다리가 0 으로 싣는다) — 번호가 바뀐 인스턴스에서는 거절(재확인 P0-2)").rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    const now = r.queue.submit({ bytes: 1, settle: true, source: {}, valid: () => true, checkNo: seen + 1, write: () => r.writes.push("now") });
    const plain = r.user("plain", true, {});
    await r.settle();
    await now;
    await plain;
    expect(r.writes).toEqual(["본문", "z", "now", "plain"]);
  });

  it("재확인 P0-1 — 웹의 «확인 후 직접 입력»: 잠금 중이고 번호가 맞을 때만 번호를 올리고 풀린다(쓰기 0 · 기다리던 키 재생 없음) · 틀린 번호·잠금 아님은 거절", async () => {
    const r = rig();
    const asked = submitOf(r, "본문", { enterCheck: () => { throw new Error("blocked"); } });
    await r.settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await r.settle();
    await expect(asked).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
    const { no } = r.queue.screenCheck();
    expect(() => r.queue.confirmCheck(no - 1)).toThrow(expect.objectContaining({ code: "TERM_SCREEN_CHECK" }));
    expect(r.queue.screenCheck()).toEqual({ no, needed: true });
    r.queue.confirmCheck(no);
    expect(r.queue.screenCheck()).toEqual({ no: no + 1, needed: false });
    expect(() => r.queue.confirmCheck(no + 1), "잠금이 아니면 거절").toThrow(expect.objectContaining({ code: "TERM_SCREEN_CHECK" }));
    await r.settle();
    expect(r.writes, "풀기는 아무것도 쓰지 않는다").toEqual(["본문"]);
    const next = r.queue.submit({ bytes: 1, settle: true, source: {}, valid: () => true, checkNo: no + 1, write: () => r.writes.push("k") });
    await r.settle();
    await next;
    expect(r.writes).toEqual(["본문", "k"]);
  });

  it("재확인 P0-3 — 빈 제출(Enter 한 번)도 쓰기가 던지면 TERM_SUBMIT_UNKNOWN 이고 화면 확인으로 잠근다(기다리던 Enter 미실행)", async () => {
    const r = rig();
    const done = r.queue.submit({ bytes: 0, settle: true, source: {}, valid: () => true, submit: true,
      write: () => { r.writes.push("⏎"); throw new Error("EIO"); } });
    const waiting = r.user("⏎(B)", true, {});
    await r.settle();
    await expect(done).rejects.toMatchObject({ code: "TERM_SUBMIT_UNKNOWN" });
    await expect(waiting).rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    expect(r.writes).toEqual(["⏎"]);
    expect(r.queue.screenCheck()).toEqual({ no: 1, needed: true });
  });

  it("재확인 P0-4 — 본문이 있는 제출은 직전 사용자 쓰기의 반영 대기가 끝난 뒤에 검사·본문을 쓴다(방금 친 직접 키가 화면에 오기 전에 빈칸으로 보지 않는다)", async () => {
    const r = rig();
    void r.user("k", false);
    const checkedAt: number[] = [];
    const done = submitOf(r, "본문", { check: () => { checkedAt.push(performance.now()); } });
    const typedAt = performance.now();
    await r.settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS - 1);
    await r.settle();
    expect(r.writes, "반영 대기 중에는 검사·본문 없음").toEqual(["k"]);
    expect(checkedAt).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await r.settle();
    expect(r.writes).toEqual(["k", "본문"]);
    expect(checkedAt[0]! - typedAt).toBeGreaterThanOrEqual(INPUT_REFLECT_WAIT_MS);
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await r.settle();
    await done;
  });

  it("미확정 — 본문 쓰기가 던지면 TERM_SUBMIT_UNKNOWN(이미 들어갔을 수 있다 · Enter 0 · 다시 쓰지 않음)", async () => {
    const r = rig();
    const done = r.queue.submit({
      bytes: 1, settle: true, source: {}, valid: () => true,
      write: () => { throw new Error("EIO"); },
      enter: { check: () => undefined, write: () => r.writes.push("⏎") },
    });
    await r.settle();
    await expect(done).rejects.toMatchObject({ code: "TERM_SUBMIT_UNKNOWN" });
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS * 2);
    await r.settle();
    expect(r.writes).toEqual([]);
  });

  it("사용자 제출 — 쓰기 전 검사가 거절하면 아무것도 쓰지 않고 그 오류(미실행 확정) · 본문을 쓴 뒤 보낸 연결이 끊겨도 Enter 까지 끝낸다", async () => {
    const refused = rig();
    const attached = submitOf(refused, "본문", { check: () => { throw Object.assign(new Error("attached"), { code: "TERM_SUBMIT_ATTACHED" }); } });
    await refused.settle();
    await expect(attached).rejects.toMatchObject({ code: "TERM_SUBMIT_ATTACHED" });
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS * 2);
    expect(refused.writes).toEqual([]);

    const r = rig();
    const link = {};
    const done = submitOf(r, "본문", { source: link });
    await r.settle();
    r.queue.cancel(link);
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await r.settle();
    await done;
    expect(r.writes).toEqual(["본문", "⏎"]);
  });
});

/**
 * 에이전트 넣기 한 건(term 우편함 05b · 설계 05 «5.4 실행자 접점») — 두 쓰기 직전의 비동기 관찰(inspect)을 큐가 같은 항목을 쥔 채 기다린다.
 * 관찰이 끝나면 다음 양보 없이 check → write. 관찰 실패는 본문 전이면 미실행(0바이트·새 잠금 없음), 본문 뒤면 partial(Enter 0·잠금).
 */
describe("term input queue — 에이전트 넣기 한 건(우편함 05b)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 손으로 푸는 관찰 — resolve/reject 를 시험이 쥔다. */
  function gate() {
    const calls: { resolve: () => void; reject: (error: unknown) => void }[] = [];
    const inspect = () => new Promise<void>((resolve, reject) => calls.push({ resolve, reject }));
    return { calls, inspect };
  }

  function agentOf(r: ReturnType<typeof rig>, body: string, body$: ReturnType<typeof gate>, enter$: ReturnType<typeof gate>, checks: string[] = []) {
    return r.queue.submit({
      bytes: Buffer.byteLength(body), settle: true, submit: true, source: {}, valid: () => true,
      inspect: body$.inspect,
      check: () => checks.push("body"),
      write: () => r.writes.push(body),
      enter: { inspect: enter$.inspect, check: () => checks.push("enter"), write: () => r.writes.push("⏎") },
    });
  }

  it("관찰을 기다리는 동안 항목을 쥔다 — 그 사이 온 날것 키는 Enter 뒤 · 관찰이 끝나면 곧바로 check → write · 본문·Enter 각 한 번", async () => {
    const r = rig();
    const [body$, enter$] = [gate(), gate()];
    const checks: string[] = [];
    const done = agentOf(r, "<<<{}>>>", body$, enter$, checks);
    await r.settle();
    expect(body$.calls).toHaveLength(1);
    const raw = r.user("x", false, {});
    await r.settle();
    expect(r.writes).toEqual([]);
    body$.calls[0]!.resolve();
    await r.settle();
    expect(checks).toEqual(["body"]);
    expect(r.writes).toEqual(["<<<{}>>>"]);
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await r.settle();
    expect(enter$.calls).toHaveLength(1);
    expect(r.writes, "Enter 관찰 전에는 Enter 0").toEqual(["<<<{}>>>"]);
    enter$.calls[0]!.resolve();
    await r.settle();
    await done;
    await raw;
    expect(checks).toEqual(["body", "enter"]);
    expect(r.writes).toEqual(["<<<{}>>>", "⏎", "x"]);
  });

  it("본문 전 관찰 실패 → 미실행(0바이트) · 새 잠금 없음 · 뒤의 입력은 그대로", async () => {
    const r = rig();
    const [body$, enter$] = [gate(), gate()];
    const done = agentOf(r, "본문", body$, enter$);
    const next = r.user("k", true, {});
    await r.settle();
    body$.calls[0]!.reject(new Error("not in front"));
    await expect(done).rejects.toThrow("not in front");
    await r.settle();
    await next;
    expect(r.writes).toEqual(["k"]);
    expect(r.queue.screenCheck()).toEqual({ no: 0, needed: false });
  });

  it("Enter 전 관찰 실패 → TERM_SUBMIT_PARTIAL(Enter 0) · 화면 확인 잠금 · 기다리던 입력은 미실행 거절", async () => {
    const r = rig();
    const [body$, enter$] = [gate(), gate()];
    const done = agentOf(r, "본문", body$, enter$);
    await r.settle();
    body$.calls[0]!.resolve();
    await r.settle();
    const waiting = r.user("⏎(B)", true, {});
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await r.settle();
    enter$.calls[0]!.reject(new Error("shell in front"));
    await expect(done).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
    await expect(waiting).rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    expect(r.writes).toEqual(["본문"]);
    expect(r.queue.screenCheck()).toEqual({ no: 1, needed: true });
  });

  it("관찰 중 세션 끝 — 본문 전이면 TERM_SESSION_ENDED(0바이트) · 본문 뒤면 TERM_SUBMIT_PARTIAL · 늦게 풀린 관찰은 아무것도 쓰지 않는다", async () => {
    const before = rig();
    const [b1, e1] = [gate(), gate()];
    const cut = agentOf(before, "본문", b1, e1);
    await before.settle();
    before.queue.close();
    b1.calls[0]!.resolve();
    await before.settle();
    await expect(cut).rejects.toMatchObject({ code: "TERM_SESSION_ENDED" });
    expect(before.writes).toEqual([]);

    const after = rig();
    const [b2, e2] = [gate(), gate()];
    const half = agentOf(after, "본문", b2, e2);
    await after.settle();
    b2.calls[0]!.resolve();
    await after.settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await after.settle();
    after.queue.close();
    e2.calls[0]!.resolve();
    await after.settle();
    await expect(half).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
    expect(after.writes).toEqual(["본문"]);
  });

  it("관찰 중 보낸 연결이 끊김 — 본문 전이면 미실행 · 본문 뒤면 끝까지(받은 한 건은 원래 인스턴스에서)", async () => {
    const r = rig();
    const source = {};
    const [body$, enter$] = [gate(), gate()];
    const done = r.queue.submit({
      bytes: 1, settle: true, submit: true, source, valid: () => true, inspect: body$.inspect, write: () => r.writes.push("본문"),
      enter: { inspect: enter$.inspect, check: () => undefined, write: () => r.writes.push("⏎") },
    });
    await r.settle();
    r.queue.cancel(source);
    body$.calls[0]!.resolve();
    await r.settle();
    await expect(done).rejects.toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    expect(r.writes).toEqual([]);
  });

  describe("질문 답의 이동 단계(0.21.3)", () => {
    /** ↓ moves 번 → 본문 → Enter. failAt = 그 번째 검사(1부터 · 첫 검사 = 이동 전)에서 거절. inspectFailAt = 그 번째 이동 뒤 관찰 실패. */
    function answer(r: ReturnType<typeof rig>, moves: number, options: { failAt?: number; inspectFailAt?: number; moveThrows?: boolean; remaining?: number;
      source?: object; lefts?: number[] } = {}) {
      let checks = 0;
      let moved = 0;
      let looks = 0;
      return r.queue.submit({
        bytes: 1, settle: true, submit: true, source: options.source ?? {}, valid: () => true, checkNo: 0,
        ...(options.remaining !== undefined ? { remaining: options.remaining } : {}),
        inspect: async () => {
          looks += 1;
          if (looks - 1 === options.inspectFailAt) throw new Error("front changed");
        },
        check: (left) => {
          checks += 1;
          options.lefts?.push(left);
          if (checks === options.failAt) throw new Error("did not move as expected");
        },
        move: () => (moved < moves ? () => {
          moved += 1;
          r.writes.push("↓");
          if (options.moveThrows) throw new Error("EIO");
        } : undefined),
        write: () => r.writes.push("답"),
        enter: { check: () => undefined, write: () => r.writes.push("⏎") },
      });
    }
    const step = async (r: ReturnType<typeof rig>) => {
      await r.settle();
      await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
      await r.settle();
    };

    it("성공 — ↓ 한 번마다 반영 대기 뒤 다시 관찰·검사 · 본문 한 번 · Enter 한 번 · 그 사이 온 키는 Enter 뒤 · 검사는 남은 기한을 받는다", async () => {
      const r = rig();
      const lefts: number[] = [];
      const done = answer(r, 2, { lefts });
      await r.settle();
      expect(r.writes).toEqual(["↓"]);
      const raw = r.user("x", false, {});
      await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS - 1);
      await r.settle();
      expect(r.writes, "반영 대기 전에는 다음 키를 쓰지 않는다").toEqual(["↓"]);
      await vi.advanceTimersByTimeAsync(1);
      await r.settle();
      expect(r.writes).toEqual(["↓", "↓"]);
      await step(r);
      expect(r.writes).toEqual(["↓", "↓", "답"]);
      await step(r);
      await done;
      await raw;
      expect(r.writes).toEqual(["↓", "↓", "답", "⏎", "x"]);
      expect(lefts).toHaveLength(3);
      expect(lefts[0]!).toBeGreaterThan(lefts[2]!);
      expect(r.queue.screenCheck()).toEqual({ no: 0, needed: false });
    });

    it("첫 검사 거절은 미실행(0바이트 · 잠금 없음) · 이동 뒤 검사 거절·관찰 실패는 partial(이동만 — 글·Enter 0) 이고 잠근다", async () => {
      const first = rig();
      await Promise.all([expect(answer(first, 2, { failAt: 1 })).rejects.toThrow("did not move as expected"), first.settle()]);
      expect(first.writes).toEqual([]);
      expect(first.queue.screenCheck().needed).toBe(false);

      for (const options of [{ failAt: 2 }, { inspectFailAt: 1 }]) {
        const r = rig();
        const done = answer(r, 2, options);
        const waiting = r.user("⏎(B)", true, {});
        await step(r);
        await expect(done).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL", message: expect.stringContaining("the text and Enter were not sent") });
        await expect(waiting).rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
        expect(r.writes, JSON.stringify(options)).toEqual(["↓"]);
        expect(r.queue.screenCheck(), JSON.stringify(options)).toEqual({ no: 1, needed: true });
      }
    });

    it("이동 쓰기가 던지면 unknown 잠금 · 이동 중 세션 끝·보낸 연결 끊김·기한 지남은 새 본문 없이 partial(이동만)", async () => {
      const thrown = rig();
      const failed = answer(thrown, 1, { moveThrows: true });
      await thrown.settle();
      await expect(failed).rejects.toMatchObject({ code: "TERM_SUBMIT_UNKNOWN" });
      expect(thrown.queue.screenCheck().needed).toBe(true);

      const ended = rig();
      const cut = answer(ended, 2);
      await ended.settle();
      ended.queue.close();
      await expect(cut).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL", message: expect.stringContaining("the text and Enter were not sent") });
      await step(ended);
      expect(ended.writes).toEqual(["↓"]);

      const source = {};
      const gone = rig();
      const lost = answer(gone, 2, { source });
      await gone.settle();
      gone.queue.cancel(source);
      await expect(lost).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
      expect(gone.queue.screenCheck().needed).toBe(true);
      await step(gone);
      expect(gone.writes).toEqual(["↓"]);

      const late = rig();
      const expired = answer(late, 2, { remaining: INPUT_REFLECT_WAIT_MS / 2 });
      await step(late);
      await expect(expired).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
      expect(late.writes).toEqual(["↓"]);
    });

    it("확인 번호(renewCheck) — 잠그지 않고 번호만 올린다 · 이동 중 번호가 바뀌면 다음 단계에서 partial(이동만)", async () => {
      const r = rig();
      const done = answer(r, 2);
      await r.settle();
      r.queue.renewCheck();
      expect(r.queue.screenCheck()).toEqual({ no: 1, needed: false });
      await step(r);
      await expect(done).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
      expect(r.writes).toEqual(["↓"]);
    });
  });
});
