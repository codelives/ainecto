import { InputQueue, type SystemInput } from "../src/core/term/inputQueue";
import { DAEMON_RESPONSE_TIMEOUT_MS, INPUT_QUEUE_MAX_BYTES, INPUT_QUEUE_MAX_ITEMS, INPUT_REFLECT_WAIT_MS } from "../src/core/term/limits";

/**
 * 세션 입력 실행자(term 우편함 02) — 설계 «11 시험 상황표»의 ‘직접 입력’·‘초안’·‘경합’ 줄을 사용자 경로와 가짜 시스템 항목으로.
 * 화면 반영(settled)은 시험이 손으로 풀고, 반영 대기는 가짜 시계로 넘긴다.
 */
function rig() {
  const writes: string[] = [];
  const waiting: (() => void)[] = [];
  const queue = new InputQueue({
    settled: () => new Promise<void>((resolve) => waiting.push(resolve)),
    failed: (_what, error) => {
      throw error;
    },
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
  const system = (text: string, ready: () => boolean = () => true): SystemInput & { checks: number } => {
    const item = {
      checks: 0,
      ready: () => {
        item.checks += 1;
        return ready();
      },
      write: () => writes.push(`[sys:${text}]`),
    };
    return item;
  };
  /** 앞서 끝난 새 루트 턴 — 직접 입력 보호를 푼다. */
  const turn = () => {
    queue.observe("working");
    queue.observe("done");
  };
  return { queue, writes, settle, user, system, turn };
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

  it("직접 입력 보호 — 쓰기 뒤 새 루트 working→done 전에는 시스템을 준비하지 않고, 진행 중이던 작업의 끝으로는 풀지 않는다", async () => {
    const { queue, writes, settle, user, system } = rig();
    queue.observe("working");
    void user("draft");
    const item = system("mail");
    queue.offer(item);
    queue.observe("done"); // 쓰기 전부터 하던 작업의 끝 — 새 턴이 아니다.
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS * 2);
    await settle();
    expect(item.checks).toBe(0);
    expect(writes).toEqual(["draft"]);

    queue.observe("working");
    queue.observe("idle");
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await settle();
    expect(writes).toEqual(["draft", "[sys:mail]"]);
  });

  it("초안 — 입력칸이 빈칸이 아니면 쓰지 않고, 같은 상태에서 다시 검사하지 않는다", async () => {
    const { queue, writes, settle, system } = rig();
    const item = system("mail", () => false);
    queue.offer(item);
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS * 10);
    await settle();
    expect(writes).toEqual([]);
    expect(item.checks).toBe(1);
  });

  it("경합 — 준비 중 사용자 키가 오면 준비를 취소하고 사람 입력을 먼저 쓴다(그 뒤엔 새 턴까지 보류)", async () => {
    const { queue, writes, settle, user, system, turn } = rig();
    queue.offer(system("mail"));
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS - 1);
    void user("k", false);
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS * 2);
    await settle();
    expect(writes).toEqual(["k"]);

    turn();
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    await settle();
    expect(writes).toEqual(["k", "[sys:mail]"]);
  });

  it("경합 — 크기 변경(invalidate)·중간 차단은 준비를 취소하고 처음부터 300ms 를 다시 기다린다", async () => {
    const { queue, writes, settle, system } = rig();
    queue.offer(system("mail"));
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS - 1);
    queue.invalidate();
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS - 1);
    await settle();
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(writes).toEqual(["[sys:mail]"]);
  });

  it("경합 — 준비 중 새 우편이 오면 묶음을 바꿔 다시 준비하고 최신 한 건만 한 번 쓴다", async () => {
    const { queue, writes, settle, system } = rig();
    queue.offer(system("2건"));
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS - 1);
    queue.offer(system("3건"));
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS * 3);
    await settle();
    expect(writes).toEqual(["[sys:3건]"]);
  });

  it("경합 — 사용자 글과 Enter 가 따로 와도(구 웹 이미지 제출) 그 사이에 시스템 표시가 들어가지 않는다", async () => {
    const { queue, writes, settle, user, system, turn } = rig();
    turn();
    void user("본문");
    queue.offer(system("mail"));
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS);
    void user("enter");
    await settle();
    await vi.advanceTimersByTimeAsync(INPUT_REFLECT_WAIT_MS * 2);
    await settle();
    expect(writes).toEqual(["본문", "enter"]);
  });

  it("세션 끝 — 대기 중 입력은 쓰지 않고 거절, 시스템 항목도 버린다", async () => {
    const { queue, writes, settle, user, system } = rig();
    const pending = user("late");
    queue.offer(system("mail"));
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
