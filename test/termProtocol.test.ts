import { LineDecoder, listedSessions, parseClientMessage, stampDeadline, TermProtocolError } from "../src/core/term/protocol";
import { listing } from "../src/core/term/remoteSessions";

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

  it("ls 의 agentState(term 우편함 01) — 아는 값은 그대로, 구 holder(칸 없음)·모르는 값은 «상태 모름» · 원격 목록에는 싣지 않는다", () => {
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
    expect(wire).toEqual([{ name: "s", cols: 80, rows: 24, instance: "i-1", kind: "user" }]);
  });

  it("submit(term 우편함 03) — 조각은 글 배열(빈 배열 = Enter 한 번) · 글이 아닌 조각은 거절 · 응답 기한을 단다", () => {
    expect(parseClientMessage('{"op":"submit","id":"1","name":"s","parts":["설명","/tmp/a.png"],"instance":"i-1","deadline":5}'))
      .toEqual({ id: "1", op: "submit", name: "s", parts: ["설명", "/tmp/a.png"], instance: "i-1", deadline: 5 });
    expect(parseClientMessage('{"op":"submit","id":"1","name":"s","parts":[]}')).toEqual({ id: "1", op: "submit", name: "s", parts: [] });
    expect(() => parseClientMessage('{"op":"submit","id":"1","name":"s","parts":[1]}')).toThrow(TermProtocolError);
    expect(() => parseClientMessage('{"op":"submit","id":"1","name":"s"}')).toThrow(TermProtocolError);
    expect(stampDeadline({ op: "submit", name: "s", parts: [] }, 9)).toEqual({ op: "submit", name: "s", parts: [], deadline: 9 });
  });
});
