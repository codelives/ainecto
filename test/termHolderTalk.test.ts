import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agyMainReady, delegationRefusal, HOLDER_TALK, holderCaps, keepOpenRoute, OUTER_TALK, outdatedHolder, outerWorkerMarks, relays, supportsInterrupt, supportsRulesIntent, supportsWorkerV1, supportsPairs, supportsWorkerV2, type HolderCaps,
  type OuterCaps } from "../src/core/term/holderTalk";
import { parseClientMessage } from "../src/core/term/protocol";

/**
 * holder 말은 «추가만»(세션 유지 구조 설계 3-1) — 열린 세션을 쥔 holder 는 판이 바뀌어도 그대로라, 바깥이 보낼 수 있는 op·칸이
 * 사라지거나 뜻이 바뀌면 «바깥이 holder 와 말을 못 한다»가 생긴다. 기준 파일은 덧붙이기만 한다(구현자가 갈아끼우지 않는다).
 */
const baseline = (JSON.parse(readFileSync(join(__dirname, "fixtures/holder-talk.baseline.json"), "utf8")) as { talk: Record<string, string[]> }).talk;

/** op 마다 모든 칸을 채운 요청 한 줄 — 선 위 모양(protocol.ts)이 그 칸을 읽는지 본다. */
const SAMPLE: Record<string, unknown> = {
  nonce: "n", outer: "00000000-0000-4000-8000-000000000001", version: "0.16.7", pid: 4242, name: "a", cwd: "/", command: ["sh"], env: {}, cols: 80, rows: 24,
  project: "00000000-0000-4000-8000-000000000002", input: "none", kind: "user", instances: ["i"], to: "00000000-0000-4000-8000-000000000004", text: "x", paste: true,
  instance: "i", key: "Enter", scrollback: true, lines: 3, styles: true, holder: "00000000-0000-4000-8000-000000000003", label: "L", d: "eA==", deadline: 1_900_000_000_000, file: "/opt/ainecto/dist/term/compute.js",
  seq: 1, type: "report", body: "b", replyTo: "00000000-0000-4000-8000-000000000005", receipt: "r", parts: ["설명", "/tmp/a.png"], check: 1, caller: [{ pid: 4242, started: "Thu Dec 17 06:00:00 2026" }],
  owner: { endpoint: "https://ainecto.test", userId: "u", subject: "person", pcId: "p" }, linkId: "l", token: "t",
  channel: "c", action: "drop", opId: "o", revision: 3, droppableCount: 2,
  tool: "claude", brief: "b", parentInstance: "00000000-0000-4000-8000-000000000006", taskId: "00000000-0000-4000-8000-000000000007",
  attemptId: "00000000-0000-4000-8000-000000000008", after: "00000000-0000-4000-8000-000000000009", mailId: "00000000-0000-4000-8000-00000000000a",
  query: { kind: "summary" }, outcome: "succeeded",
  agent: "codex", mode: "mine", createId: "00000000-0000-4000-8000-00000000000d", main: true, keepOpen: true, model: "m", effort: "low", branch: "작업", userAnswer: "응", permission: "plan",
};

/** 공통 SAMPLE 로 나타낼 수 없는 칸 — op 별 유효 예시(설계 07 «9.1»). 사람 전용 op 의 owner 는 바깥이 붙이는 소유자 확인 결과다. */
const OWNER_PROOF = { principal: "501", pid: 4243, started: "Thu Dec 17 06:00:01 2026", terminal: "ttys003" };
const SAMPLE_BY_OP: Record<string, Record<string, unknown>> = {
  "rules-new": { intent: { kind: "resume", id: "00000000-0000-4000-8000-00000000000b" } },
  "worker-dispatch": { version: 3 },
  reopen: { request: "00000000-0000-4000-8000-00000000000f" },
  "notify-set": { filter: { projects: ["00000000-0000-4000-8000-000000000002"] }, ownAgent: "tester" },
  "notify-put": { subscription: "00000000-0000-4000-8000-00000000000e", change: { kind: "page", expected: null, cursor: "c", items: [] },
    names: { "00000000-0000-4000-8000-000000000002": "n" } },
  "worker-status": { owner: OWNER_PROOF },
  "worker-decide": { owner: OWNER_PROOF, action: { kind: "dismiss" } },
  "mail-flow": { action: { kind: "letter", to: "00000000-0000-4000-8000-000000000004", seq: 1, type: "report", attemptId: "00000000-0000-4000-8000-000000000008", body: "b" }, interrupt: true },
  "mail-pair": { action: { kind: "pair", a: "00000000-0000-4000-8000-000000000004", b: "00000000-0000-4000-8000-000000000006" }, web: true, owner: OWNER_PROOF },
  "agent-create": { selection: { context: "00000000-0000-4000-8000-00000000000c", model: "m", effort: "low" } },
};

describe("holder 말 — 기준 파일보다 줄지 않는다", () => {
  it("기준의 op·칸이 모두 지금 말에 있다(지움·이름 바꿈 0)", () => {
    const missing = Object.entries(baseline).flatMap(([op, fields]) =>
      HOLDER_TALK[op] === undefined ? [op] : fields.filter((field) => !HOLDER_TALK[op]!.includes(field)).map((field) => `${op}.${field}`));
    expect(missing).toEqual([]);
  });

  it("0.23.0 이 폐기한 op 는 사람 검토 하나 — holder 는 광고하지 않고(기준에서 뺀 것도 이것뿐), 바깥만 0.22.0 holder 로 중계하려 읽는다(가 P0-4)", () => {
    expect(HOLDER_TALK["worker-review"]).toBeUndefined();
    expect(baseline["worker-review"]).toBeUndefined();
    expect(OUTER_TALK["worker-review"]).toEqual(["holder", "attemptId", "decision", "caller", "owner", "deadline"]);
    expect(parseClientMessage(JSON.stringify({ op: "worker-review", id: "r", holder: SAMPLE.holder, attemptId: SAMPLE.attemptId, decision: "accept" })))
      .toMatchObject({ op: "worker-review", decision: "accept" });
  });

  it("지금 말의 op 마다 모든 칸을 실은 줄을 선 위 모양이 읽는다(표와 파서가 어긋나지 않는다)", () => {
    for (const [op, fields] of Object.entries(HOLDER_TALK)) {
      const line = JSON.stringify({ op, ...(op === "in" || op === "resize" ? {} : { id: "r" }), ...Object.fromEntries(fields.map((field) => [field, SAMPLE_BY_OP[op]?.[field] ?? SAMPLE[field]])) });
      const parsed = parseClientMessage(line) as unknown as Record<string, unknown>;
      expect({ op, fields: fields.filter((field) => parsed[field] === undefined) }).toEqual({ op, fields: [] });
    }
  });
});

describe("07 작업자 기능 판정 — 바깥 표지와 실제 holder 말이 모두 있어야(설계 07 «4.1»)", () => {
  const full: OuterCaps = { outer: "o", version: "0.21.0", holder: "h", holderVersion: "0.21.0", holderPid: 1,
    talk: HOLDER_TALK as Record<string, string[]>, outerTalk: HOLDER_TALK as Record<string, string[]>, workerV2: true };
  const without = (op: string, field?: string): Record<string, string[]> => {
    const talk = Object.fromEntries(Object.entries(HOLDER_TALK).map(([key, fields]) => [key, [...fields]]));
    if (field === undefined) delete talk[op];
    else talk[op] = talk[op]!.filter((item) => item !== field);
    return talk;
  };

  it("두 세션 연결 — 양쪽 말에 mail-pair 가 있어야 하고, 없어도 07 위임은 그대로다", () => {
    expect(supportsPairs(full)).toBe(true);
    for (const old of [{ ...full, talk: without("mail-pair") }, { ...full, outerTalk: without("mail-pair") }, { ...full, talk: without("rules-new", "intent") }]) {
      expect([supportsPairs(old), supportsWorkerV2(old)]).toEqual([false, true]);
    }
  });

  it("workerV2 표지 + 03·04·07 필수 op·칸이 모두 있으면 지원", () => {
    expect(supportsWorkerV2(full)).toBe(true);
  });

  it("바깥 표지 없음(구 바깥)·바깥 말 없음·holder 의 필수 칸 하나라도 없음이면 미지원", () => {
    expect(supportsWorkerV2({ ...full, workerV2: undefined })).toBe(false);
    expect(supportsWorkerV2({ ...full, outerTalk: undefined })).toBe(false);
    for (const [op, field] of [["worker-start", undefined], ["worker-done", "outcome"], ["submit", "check"], ["unlock", "check"], ["send", "check"],
      ["mail-send", "caller"], ["worker-decide", "owner"], ["rules-new", "tool"], ["mail-flow", undefined]] as const) {
      expect({ op, field, ok: supportsWorkerV2({ ...full, talk: without(op, field) }) }).toEqual({ op, field, ok: false });
    }
  });

  it("agy 총괄은 선택 표시 agyMainV1 까지 — 다른 도구·작업자 판정에는 섞지 않는다", () => {
    expect(agyMainReady(full)).toBe(false);
    expect(agyMainReady({ ...full, agyMainV1: true })).toBe(true);
    expect(agyMainReady({ ...full, agyMainV1: true, workerV2: undefined })).toBe(false);
    expect(supportsWorkerV2({ ...full, agyMainV1: undefined })).toBe(true);
  });

  it("바깥의 표지(07d) — 실제 holder 말이 완전할 때만 workerV2, agyMainV1 은 holder 가 선언했을 때만 덧붙인다(구 holder 는 둘 다 없음)", () => {
    const holder: HolderCaps = { holder: "h", pid: 1, version: "0.21.0", talk: HOLDER_TALK as Record<string, string[]>, lease: null, workerV2: true };
    expect(outerWorkerMarks(holder)).toEqual({ workerV2: true });
    // ★새 종결 계약을 선언하지 않은 holder 는 workerV2 0 — 0.22.0 말(사람 검토 있음·mail-flow 없음)이면 구판 표지 workerV1 만(가 P0-4).
    expect(outerWorkerMarks({ ...holder, workerV2: undefined, agyMainV1: true })).toEqual({});
    const { "mail-flow": _flow, ...v022 } = OUTER_TALK as Record<string, string[]>;
    const legacy: HolderCaps = { ...holder, version: "0.22.0", workerV2: undefined, talk: v022 };
    expect(outerWorkerMarks({ ...legacy, agyMainV1: true })).toEqual({ workerV1: true });
    expect(outerWorkerMarks({ ...legacy, talk: { ...v022, "worker-review": ["holder", "attemptId"] } })).toEqual({});
    const mixed = { ...full, talk: v022, outerTalk: OUTER_TALK as Record<string, string[]>, workerV2: undefined, workerV1: true as const };
    expect({ v1: supportsWorkerV1(mixed), v2: supportsWorkerV2(mixed) }).toEqual({ v1: true, v2: false });
    expect(supportsWorkerV1({ ...mixed, outerTalk: HOLDER_TALK as Record<string, string[]> }), "검토를 중계하지 못하는 바깥").toBe(false);
    expect(holderCaps({ ...holder, workerV2: undefined, workerV1: true })?.workerV2).toBeUndefined();
    expect(outerWorkerMarks({ ...holder, agyMainV1: true })).toEqual({ workerV2: true, agyMainV1: true });
    for (const [op, field] of [["worker-decide", undefined], ["mail-check", "caller"], ["submit", "check"], ["rules-new", "deadline"]] as const) {
      expect({ op, field, marks: outerWorkerMarks({ ...holder, agyMainV1: true, talk: without(op, field) }) }).toEqual({ op, field, marks: {} });
    }
    // holder 의 caps 답이 선언을 싣고 읽힌다 — 틀린 값은 버린다.
    expect(holderCaps({ ...holder, agyMainV1: true })?.agyMainV1).toBe(true);
    expect(holderCaps({ ...holder, agyMainV1: "yes" })?.agyMainV1).toBeUndefined();
    expect(supportsWorkerV2({ ...full, ...outerWorkerMarks(holder) })).toBe(true);
  });

  it("worker-start 의 뒤에 더한 칸(keepOpen·model·effort·branch·permission) · keep-open — 모르는 holder·바깥에서도 07 위임은 그대로 켜진다", () => {
    for (const side of ["talk", "outerTalk"] as const) {
      const { "keep-open": _op, ...rest } = without("worker-start");
      const old = { ...rest, "worker-start": HOLDER_TALK["worker-start"]!.filter((field) => !["keepOpen", "model", "effort", "branch", "permission"].includes(field)) };
      expect({ side, worker: supportsWorkerV2({ ...full, [side]: old }) }).toEqual({ side, worker: true });
    }
    expect(supportsWorkerV2({ ...full, talk: without("worker-start", "after") })).toBe(false);
  });

  it("worker-relay(총괄이 전하는 사용자의 답) — 양쪽이 알아야 보낸다 · 모르는 holder·바깥에서도 07 위임은 그대로 켜진다", () => {
    expect(relays(full, "worker-relay")).toBe(true);
    for (const side of ["talk", "outerTalk"] as const) {
      const caps = { ...full, [side]: without("worker-relay") };
      expect({ side, worker: supportsWorkerV2(caps), relay: relays(caps, "worker-relay") }).toEqual({ side, worker: true, relay: false });
    }
  });

  it("남기기의 길(검토 P0-4) — 둘 다 알면 보낸다 · 스스로 닫지 않는 옛 holder 면 필요 없다 · holder 는 닫는데 바깥이 칸이나 op 를 모르면 막는다", () => {
    expect(keepOpenRoute(full)).toBe("send");
    for (const old of [without("worker-start", "keepOpen"), without("keep-open")]) {
      expect(keepOpenRoute({ ...full, talk: old })).toBe("needless");
      expect(keepOpenRoute({ ...full, talk: old, outerTalk: old })).toBe("needless");
      expect(keepOpenRoute({ ...full, outerTalk: old })).toBe("blocked");
    }
    expect(keepOpenRoute({ ...full, outerTalk: undefined })).toBe("blocked");
  });

  it("mail-flow.interrupt(끼어들기) — 양쪽 말에 있어야 보낸다 · 한쪽에서 빠져도 07 위임은 그대로", () => {
    expect(supportsInterrupt(full)).toBe(true);
    for (const side of ["talk", "outerTalk"] as const) {
      const caps = { ...full, [side]: without("mail-flow", "interrupt") };
      expect({ side, worker: supportsWorkerV2(caps), interrupt: supportsInterrupt(caps) }).toEqual({ side, worker: true, interrupt: false });
    }
    expect(outerWorkerMarks({ holder: "h", pid: 1, version: "0.24.0", talk: without("mail-flow", "interrupt"), lease: null, workerV2: true })).toEqual({ workerV2: true });
    expect(supportsInterrupt({ ...full, workerV2: undefined })).toBe(false);
  });

  it("rules-new.intent(총괄 웹·resume «5.1») — 양쪽 말에 있어야 새 요청 · ★한쪽에서 intent 만 빠지면 07·workerV2 은 그대로", () => {
    expect(supportsRulesIntent(full)).toBe(true);
    for (const side of ["talk", "outerTalk"] as const) {
      const caps = { ...full, [side]: without("rules-new", "intent") };
      expect({ side, worker: supportsWorkerV2(caps), intent: supportsRulesIntent(caps) }).toEqual({ side, worker: true, intent: false });
    }
    const holder: HolderCaps = { holder: "h", pid: 1, version: "0.21.6", talk: without("rules-new", "intent"), lease: null, workerV2: true };
    expect(outerWorkerMarks(holder)).toEqual({ workerV2: true });
    expect(supportsRulesIntent({ ...full, workerV2: undefined })).toBe(false);
    expect(supportsRulesIntent({ ...full, outerTalk: undefined })).toBe(false);
  });
});

describe("옛 holder 세대 — 한 판정·한 문구", () => {
  const talk = Object.fromEntries(Object.entries(HOLDER_TALK).map(([op, fields]) => [op, [...fields]]));
  const { "worker-start": _start, ...older } = talk;
  const caps = (holderTalk: Record<string, string[]>): OuterCaps => ({ outer: "o", version: "0.21.0", holder: "h", holderVersion: "0.20.0", holderPid: 1, talk: holderTalk });

  it("이 CLI 가 아는 op 를 holder 가 모르면 그 판 · 다 알면 없음 · 거절 문구는 세대 안내(아니면 기존 문구)", () => {
    expect(outdatedHolder(caps(older), "0.20.0")).toEqual({ holderVersion: "0.20.0" });
    expect(outdatedHolder(caps(talk), "0.20.0")).toBeUndefined();
    expect(delegationRefusal(caps(older), "was started", "0.20.0")).toMatch(/older AiNecto terminal service \(0\.20\.0\).*Restart all sessions.*Nothing was started\.$/);
    expect(delegationRefusal(caps(talk), "was started", "0.20.0")).toBe("The running term daemon or holder does not support coordinator delegation yet; nothing was started.");
    expect(delegationRefusal(undefined, "was started", "0.20.0")).toContain("does not support coordinator delegation yet");
  });

  it("말은 같아도 holder 판 < CLI 판이면 이전 세대(holder 갈기와 같은 기준) · 같은/높은 판·판 모름(dev)은 아님 · 바깥 판(version)은 보지 않는다", () => {
    expect(outdatedHolder(caps(talk), "0.20.1")).toEqual({ holderVersion: "0.20.0" });
    expect(outdatedHolder(caps(talk), "0.20.1-dev+abc1234")).toEqual({ holderVersion: "0.20.0" });   // 다리가 넘기는 판 표시
    expect(outdatedHolder(caps(talk), "0.19.9")).toBeUndefined();
    expect(outdatedHolder(caps(talk), "dev")).toBeUndefined();
    expect(outdatedHolder({ ...caps(talk), holderVersion: "0.21.0" }, "0.21.0")).toBeUndefined();   // 바깥(0.21.0)·holder 같은 판
    expect(delegationRefusal(caps(talk), "was started", "0.20.1")).toMatch(/older AiNecto terminal service \(0\.20\.0\).*Nothing was started\.$/);
  });
});
