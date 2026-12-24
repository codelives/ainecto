import { isEndedRecord, isInputRequest, isWorkerRequest, LineDecoder, listedSessions, parseClientMessage, sameOwner, stampDeadline, TermProtocolError } from "../src/core/term/protocol";
import { listing, uploadSessions } from "../src/core/term/remoteSessions";

describe("term line protocol", () => {
  it("splits lines across chunks without breaking a multi-byte character", () => {
    const decoder = new LineDecoder();
    const bytes = Buffer.from('{"op":"ls","id":"한"}\n{"op":"ls"', "utf8");
    const cut = bytes.indexOf(Buffer.from("한")) + 1;
    expect(decoder.push(bytes.subarray(0, cut))).toEqual([]);
    expect(decoder.push(bytes.subarray(cut))).toEqual(['{"op":"ls","id":"한"}']);
    expect(decoder.push(Buffer.from(',"id":"2"}\n'))).toEqual(['{"op":"ls","id":"2"}']);
  });

  it("rejects requests without an id and unknown ops", () => {
    expect(() => parseClientMessage('{"op":"ls"}')).toThrow(TermProtocolError);
    expect(() => parseClientMessage('{"op":"rename","id":"1"}')).toThrow(/Unknown op/);
    expect(parseClientMessage('{"op":"in","d":"aGk="}')).toEqual({ op: "in", d: "aGk=" });
  });

  it("new 의 project — 있으면 소문자 UUID 만 · 없으면 칸 없음(옛 클라이언트 그대로)", () => {
    const base = { op: "new", id: "1", name: "s", cwd: "/tmp", command: null, env: {} };
    const project = "0b9a8c7d-1111-4222-8333-444455556666";
    expect(parseClientMessage(JSON.stringify({ ...base, project }))).toMatchObject({ op: "new", project });
    expect(parseClientMessage(JSON.stringify(base))).not.toHaveProperty("project");
    for (const bad of [project.toUpperCase(), "", "../x", 3]) {
      expect(() => parseClientMessage(JSON.stringify({ ...base, project: bad }))).toThrow(TermProtocolError);
    }
  });

  it("new 의 input — \"none\" 만 싣는다 · 없으면 칸 없음(입력 받음 — 옛 클라이언트 그대로)", () => {
    const base = { op: "new", id: "1", name: "s", cwd: "/tmp", command: null, env: {} };
    expect(parseClientMessage(JSON.stringify({ ...base, input: "none" }))).toMatchObject({ op: "new", input: "none" });
    expect(parseClientMessage(JSON.stringify(base))).not.toHaveProperty("input");
    for (const bad of ["terminal", "", true, 0]) {
      expect(() => parseClientMessage(JSON.stringify({ ...base, input: bad }))).toThrow(TermProtocolError);
    }
  });

  it("세션을 겨누는 op 의 instance(§14-6 4 · 세션 유지 구조 G7 — read·attach·watch 도) — 있으면 빈 글이 아닌 문자열 · 없으면 칸 없음(로컬 term 그대로)", () => {
    for (const body of [
      { op: "read", id: "1", name: "s", scrollback: false },
      { op: "attach", id: "1", name: "s", cols: 80, rows: 24 },
      { op: "watch", id: "1", name: "s" },
      { op: "send", id: "1", name: "s", text: "x", paste: false },
      { op: "key", id: "1", name: "s", key: "enter" },
      { op: "kill", id: "1", name: "s" },
      { op: "label", id: "1", name: "s", label: "L" },
      { op: "set-size", id: "1", name: "s", cols: 80, rows: 24 },
    ]) {
      expect(parseClientMessage(JSON.stringify({ ...body, instance: "i-1" }))).toMatchObject({ ...body, instance: "i-1" });
      expect(parseClientMessage(JSON.stringify(body))).not.toHaveProperty("instance");
      for (const bad of ["", 3, null]) {
        expect(() => parseClientMessage(JSON.stringify({ ...body, instance: bad }))).toThrow(TermProtocolError);
      }
    }
  });

  it("ls 의 agentState(term 우편함 01) — 아는 값은 그대로, 구 holder(칸 없음)·모르는 값은 «상태 모름» · 원격 목록에는 서버가 안다고 알렸을 때만 싣는다(sessionStateV1)", () => {
    const row = { name: "s", pid: 1, cwd: "/tmp", cols: 80, rows: 24, clients: 0, command: null, instance: "i-1", kind: "user" };
    const states = ["working", "blocked", "done", "idle", "error", "unknown"] as const;
    for (const agentState of states) {
      expect(listedSessions({ sessions: [{ ...row, agentState }] })[0]?.agentState).toBe(agentState);
    }
    expect(listedSessions({ sessions: [row] })[0]?.agentState).toBe("unknown");
    for (const bad of ["sleeping", "", 3, null, "clear"]) {
      expect(listedSessions({ sessions: [{ ...row, agentState: bad }] })[0]?.agentState, JSON.stringify(bad)).toBe("unknown");
    }
    const wire = listing(listedSessions({ sessions: [{ ...row, agentState: "blocked" }] }), undefined, undefined).sessions;
    expect(uploadSessions(wire, false, true, true)).toEqual([{ name: "s", cols: 80, rows: 24, instance: "i-1", kind: "user" }]);
    expect(uploadSessions(wire, false, true, true, true)).toEqual([{ name: "s", cols: 80, rows: 24, instance: "i-1", kind: "user", agentState: "blocked" }]);
  });

  it("ls 의 parentInstance(웹 목록 들여쓰기) — UUID 만 그대로, 틀린 값은 그 칸만 빼고 줄은 남긴다", () => {
    const main = "0b6f1d1e-2c3a-4f5b-8a90-0123456789ab";
    const row = { name: "s", pid: 1, cwd: "/tmp", cols: 80, rows: 24, clients: 0, command: null, instance: "i-1", kind: "user" };
    expect(listedSessions({ sessions: [{ ...row, parentInstance: main }] })[0]?.parentInstance).toBe(main);
    for (const bad of [main.toUpperCase(), "i-1", "", 3, null, {}]) {
      const [listed] = listedSessions({ sessions: [{ ...row, parentInstance: bad }] });
      expect(listed, JSON.stringify(bad)).toMatchObject({ name: "s", instance: "i-1" });
      expect(listed, JSON.stringify(bad)).not.toHaveProperty("parentInstance");
    }
  });

  it("ls 의 tool(웹 목록 아이콘) — 세 도구는 그대로 · null·모르는 값은 null(터미널) · 칸 없음(이 칸 전 holder)은 칸 없음 그대로", () => {
    const row = { name: "s", pid: 1, cwd: "/tmp", cols: 80, rows: 24, clients: 0, command: null, instance: "i-1", kind: "user" };
    for (const tool of ["claude", "codex", "agy"] as const) {
      expect(listedSessions({ sessions: [{ ...row, tool }] })[0]?.tool).toBe(tool);
    }
    for (const bad of [null, "zsh", "", 3, "Claude"]) {
      expect(listedSessions({ sessions: [{ ...row, tool: bad }] })[0]?.tool, JSON.stringify(bad)).toBeNull();
    }
    expect(listedSessions({ sessions: [row] })[0]).not.toHaveProperty("tool");
  });

  it("submit(term 우편함 03) — 조각은 글 배열(빈 배열 = Enter 한 번) · 글이 아닌 조각은 거절 · 응답 기한을 단다", () => {
    expect(parseClientMessage('{"op":"submit","id":"1","name":"s","parts":["설명","/tmp/a.png"],"instance":"i-1","deadline":5}'))
      .toEqual({ id: "1", op: "submit", name: "s", parts: ["설명", "/tmp/a.png"], instance: "i-1", deadline: 5 });
    expect(parseClientMessage('{"op":"submit","id":"1","name":"s","parts":[]}')).toEqual({ id: "1", op: "submit", name: "s", parts: [] });
    expect(() => parseClientMessage('{"op":"submit","id":"1","name":"s","parts":[1]}')).toThrow(TermProtocolError);
    expect(() => parseClientMessage('{"op":"submit","id":"1","name":"s"}')).toThrow(TermProtocolError);
    expect(stampDeadline({ op: "submit", name: "s", parts: [] }, 9)).toEqual({ op: "submit", name: "s", parts: [], deadline: 9 });
  });

  it("소유자(term 우편함 05a) — remote-link 는 정해진 네 칸(subject 는 person 또는 소문자 UUID) · join 두 가지 · 끝 기록의 owner 도 같은 모양", () => {
    const owner = { endpoint: "https://ainecto.test", userId: "u", subject: "person", pcId: "p" };
    expect(parseClientMessage(JSON.stringify({ op: "remote-link", id: "1", owner, linkId: "l" }))).toEqual({ op: "remote-link", id: "1", owner, linkId: "l" });
    const agent = { ...owner, subject: "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b" };
    expect(parseClientMessage(JSON.stringify({ op: "remote-link", id: "1", owner: agent, linkId: "l" }))).toMatchObject({ owner: agent });
    for (const bad of [{ ...owner, subject: "Person" }, { ...owner, subject: agent.subject.toUpperCase() }, { ...owner, userId: "" }, { ...owner, extra: 1 },
      { endpoint: owner.endpoint, userId: "u", subject: "person" }, null, "person"]) {
      expect(() => parseClientMessage(JSON.stringify({ op: "remote-link", id: "1", owner: bad, linkId: "l" }))).toThrow(TermProtocolError);
    }
    expect(() => parseClientMessage(JSON.stringify({ op: "remote-link", id: "1", owner, linkId: "" }))).toThrow(TermProtocolError);
    expect(parseClientMessage('{"op":"remote-join","id":"1","token":"t"}')).toEqual({ op: "remote-join", id: "1", token: "t" });
    expect(() => parseClientMessage('{"op":"remote-join","id":"1","token":""}')).toThrow(TermProtocolError);
    expect(parseClientMessage('{"op":"local-join","id":"1"}')).toEqual({ op: "local-join", id: "1" });
    // 바깥이 덮어쓰는 호출자 계보 — remote-link 에도 같은 칸
    expect(parseClientMessage(JSON.stringify({ op: "remote-link", id: "1", owner, linkId: "l", caller: [{ pid: 1, started: "s" }] })))
      .toMatchObject({ caller: [{ pid: 1, started: "s" }] });

    const record = { instance: "i", name: "w", command: null, endedAt: "2026-12-18T00:00:00Z", reason: "killed" };
    expect(isEndedRecord({ ...record, owner })).toBe(true);
    expect(isEndedRecord({ ...record, owner: { ...owner, subject: "" } })).toBe(false);
    expect(sameOwner(owner, { ...owner })).toBe(true);
    for (const key of ["endpoint", "userId", "subject", "pcId"] as const) expect(sameOwner(owner, { ...owner, [key]: "x" })).toBe(false);
  });
});

describe("07 작업자 요청 — 판별 유니온 · 모르는 칸·틀린 UUID·도구 밖 단어는 효과 전 거절(설계 07 «4.2»)", () => {
  const H = "0f088a0f-44e8-4ded-9287-39c063c919be";
  const M = "515b0d28-c37b-4719-b5ff-58b37ec42b6f";
  const T = "55309d5a-e24c-4f99-b012-521f252dccde";
  const A = "fc2482af-932b-491e-9952-11ea63906744";
  const start = { op: "worker-start", id: "1", holder: H, parentInstance: M, taskId: T, name: "audit", tool: "agy", brief: "빈 경로", deadline: 1_900_000_000_000 };
  const parse = (value: Record<string, unknown>) => parseClientMessage(JSON.stringify(value));

  it("worker-start — 필수 칸·선택 칸(cwd·project·after·크기·caller)을 읽는다", () => {
    expect(parse(start)).toEqual(start);
    const caller = [{ pid: 301, started: "10422" }];
    expect(parse({ ...start, cwd: "/work", after: A, cols: 80, rows: 24, caller })).toMatchObject({ cwd: "/work", after: A, cols: 80, rows: 24, caller });
    expect(parse({ ...start, cwd: "/work", branch: "작업" })).toMatchObject({ cwd: "/work", branch: "작업" });
    expect(() => parse({ ...start, branch: "작업" }), "새 폴더(cwd) 없는 가지").toThrow(TermProtocolError);
    // 권한 — 그 도구의 방식 이름만.
    expect(parse({ ...start, permission: "bypassPermissions" })).toMatchObject({ tool: "agy", permission: "bypassPermissions" });
    expect(parse({ ...start, tool: "codex", permission: "fullAccess" })).toMatchObject({ permission: "fullAccess" });
    for (const permission of ["fullAccess", "manual", "", "toString", 1]) expect(() => parse({ ...start, permission }), String(permission)).toThrow(TermProtocolError);
  });

  it("worker-start — 모르는 칸(check·parts·command·env·role)·도구 밖·대문자 UUID·빈 과제는 거절", () => {
    for (const extra of [{ check: 1 }, { parts: ["x"] }, { command: ["sh"] }, { env: {} }, { role: "main" }, { owner: {} }]) {
      expect(() => parse({ ...start, ...extra })).toThrow(TermProtocolError);
    }
    for (const bad of [{ tool: "bash" }, { tool: "claude --yolo" }, { parentInstance: M.toUpperCase() }, { taskId: "x" }, { name: "" }]) {
      expect(() => parse({ ...start, ...bad })).toThrow(TermProtocolError);
    }
    const { holder: _holder, ...noHolder } = start;
    expect(() => parse(noHolder)).toThrow(TermProtocolError);
  });

  it("rules-new·continue·dispatch·status·question·done·decide 의 모양", () => {
    expect(parse({ op: "rules-new", id: "2", holder: H, name: "lead", cwd: "/w", tool: "codex", env: { A: "1" } })).toMatchObject({ op: "rules-new", tool: "codex" });
    expect(parse({ op: "worker-continue", id: "3", holder: H, taskId: T, attemptId: A, brief: "다음" })).toMatchObject({ op: "worker-continue", attemptId: A });
    expect(parse({ op: "worker-dispatch", id: "4", holder: H, attemptId: A, version: 3 })).toMatchObject({ version: 3 });
    expect(() => parse({ op: "worker-dispatch", id: "4", holder: H, attemptId: A, version: 0 })).toThrow(TermProtocolError);
    for (const query of [{ kind: "summary" }, { kind: "decisions" }, { kind: "attempt", attemptId: A }, { kind: "summary", ownerMain: M }]) {
      expect(parse({ op: "worker-status", id: "5", holder: H, query })).toMatchObject({ query });
    }
    for (const query of [{ kind: "attempt" }, { kind: "all" }, { kind: "summary", extra: 1 }]) {
      expect(() => parse({ op: "worker-status", id: "5", holder: H, query })).toThrow(TermProtocolError);
    }
    expect(parse({ op: "worker-question", id: "6", holder: H, to: M, seq: 1, attemptId: A, body: "?" })).toMatchObject({ op: "worker-question", seq: 1 });
    expect(parse({ op: "worker-done", id: "7", holder: H, to: M, seq: 2, attemptId: A, outcome: "failed", body: "{}" })).toMatchObject({ outcome: "failed" });
    expect(() => parse({ op: "worker-done", id: "7", holder: H, to: M, seq: 2, attemptId: A, outcome: "ok", body: "{}" })).toThrow(TermProtocolError);
    const owner = { principal: "501", pid: 9, started: "s", terminal: "ttys003" };
    expect(parse({ op: "worker-decide", id: "8", holder: H, parentInstance: M, mailId: A, action: { kind: "answer", body: "예" }, owner }))
      .toMatchObject({ action: { kind: "answer", body: "예" }, owner });
    expect(() => parse({ op: "worker-decide", id: "8", holder: H, parentInstance: M, mailId: A, action: { kind: "answer" } })).toThrow(TermProtocolError);
    expect(() => parse({ op: "worker-decide", id: "8", holder: H, parentInstance: M, mailId: A, action: { kind: "dismiss" }, owner: { principal: "501" } })).toThrow(TermProtocolError);
    const relay = { op: "worker-relay", id: "8", holder: H, attemptId: A, replyTo: M, userAnswer: "응" };
    expect(parse(relay)).toEqual(relay);
    for (const bad of [{ userAnswer: undefined }, { replyTo: "x" }, { attemptId: undefined }, { body: "내 생각" }, { owner }]) {
      expect(() => parse({ ...relay, ...bad }), JSON.stringify(bad)).toThrow(TermProtocolError);
    }
    // 사람 검토는 0.22.0 holder 로의 중계 모양만(가 P0-4) — 틀린 결정은 거절.
    expect(parse({ op: "worker-review", id: "9", holder: H, attemptId: A, decision: "accept" })).toMatchObject({ op: "worker-review", decision: "accept" });
    expect(() => parse({ op: "worker-review", id: "9", holder: H, attemptId: A, decision: "later" })).toThrow(TermProtocolError);
  });

  it("rules-new.intent(총괄 웹·resume «4.1»·«5.1») — 없으면 07 그대로 · resume 은 claude + 소문자 전체 UUID · web 은 claude·agy 와 그 도구의 옵션만", () => {
    const base = { op: "rules-new", id: "2", holder: H, name: "lead", cwd: "/w", tool: "claude", env: {} };
    expect(parse(base)).not.toHaveProperty("intent");
    expect(parse({ ...base, intent: { kind: "resume", id: A } })).toMatchObject({ intent: { kind: "resume", id: A } });
    expect(parse({ ...base, intent: { kind: "web", mode: "manual", effort: "high" } })).toMatchObject({ intent: { kind: "web", mode: "manual", effort: "high" } });
    expect(parse({ ...base, tool: "agy", intent: { kind: "web", mode: "acceptEdits", model: "gemini-3.1-pro" } }))
      .toMatchObject({ tool: "agy", intent: { kind: "web", mode: "acceptEdits", model: "gemini-3.1-pro" } });
    expect(parse({ ...base, tool: "codex", intent: { kind: "plain", args: ["resume", A] } })).toMatchObject({ tool: "codex", intent: { kind: "plain", args: ["resume", A] } });
    for (const [tool, intent] of [
      ["codex", { kind: "plain", args: ["exec", "일"] }],
      ["claude", { kind: "plain", args: ["resume", A] }],
      ["claude", { kind: "plain", args: "--continue" }],
      ["claude", { kind: "plain" }],
      ["claude", { kind: "plain", args: [], command: "claude" }],
      ["claude", { kind: "resume", id: A.toUpperCase() }],
      ["claude", { kind: "resume", id: A.slice(0, 8) }],
      ["claude", { kind: "resume", id: A, extra: 1 }],
      ["claude", { kind: "resume" }],
      ["agy", { kind: "resume", id: A }],
      ["codex", { kind: "resume", id: A }],
      ["codex", { kind: "web", mode: "mine" }],
      ["agy", { kind: "web", mode: "manual" }],
      ["agy", { kind: "web", mode: "fullAccess" }],
      ["claude", { kind: "web" }],
      ["claude", { kind: "web", mode: "mine", effort: "huge" }],
      ["claude", { kind: "web", mode: "mine", model: "" }],
      ["claude", { kind: "web", mode: "mine", model: "-x" }],
      ["claude", { kind: "web", mode: "mine", model: "opus 4" }],
      ["claude", { kind: "web", mode: "mine", model: "opus\n" }],
      ["claude", { kind: "web", mode: "mine", model: "x".repeat(2000) }],
      ["claude", { kind: "web", mode: "mine", command: "claude" }],
      ["claude", { kind: "web", mode: "mine", argv: ["claude"] }],
      ["claude", { kind: "web", mode: { nested: "claude" } }],
      ["claude", { kind: "continue" }],
      ["claude", "resume"],
      ["claude", null],
    ] as const) {
      expect({ tool, intent, thrown: (() => { try { parse({ ...base, tool, intent }); return false; } catch (error) { return error instanceof TermProtocolError; } })() })
        .toEqual({ tool, intent, thrown: true });
    }
  });

  it("07 기한 대상은 03 입력 라우팅과 따로 — 작업자 요청에도 기한을 찍지만 입력 요청은 아니다", () => {
    const request = { op: "worker-dispatch" as const, holder: H, attemptId: A, version: 1 };
    expect(isWorkerRequest(request)).toBe(true);
    expect(isInputRequest(request)).toBe(false);
    expect(stampDeadline(request, 42)).toEqual({ ...request, deadline: 42 });
    expect(isWorkerRequest({ op: "mail-status" })).toBe(false);
  });
});
