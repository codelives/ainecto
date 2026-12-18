import { AGENT_PASTE_CLOSE, AGENT_PASTE_OPEN, encodeAgentData, evaluateAgentInput, foregroundOf, type AgentInputFacts, type Sight } from "../src/core/term/agentPaste";
import { pasteBytes } from "../src/core/term/keys";
import { walkForeground, parseDarwinProcesses, parseLinuxStat, type ForegroundProbe, type TtyProcess } from "../src/core/os/launch";

/**
 * 에이전트 넣기(term 우편함 05b · 설계 _workspace/design/ainecto-term-mail-05-impl-design.md «5.2·5.3») — 순수 함수만.
 * 실제 PTY 의 두 쓰기·잠금은 termSession 이, 큐의 기다림·취소는 termInputQueue 가 본다.
 */

/** 이 세션의 PTY 자식(셸이든 도구든 holder 가 띄운 것). */
const PTY = 100;
const proc = (pid: number, extra: Partial<TtyProcess> = {}): TtyProcess =>
  ({ pid, ppid: PTY, pgid: pid, tpgid: pid, started: "Fri Dec 18 01:00:00 2026", exe: "claude", ...extra });
/** 셸(PTY 자식) 아래 에이전트 200 이 전경. */
const agentInFront = (agent: TtyProcess = proc(200, { tpgid: 200 })): ForegroundProbe =>
  ({ ok: true, pty: proc(PTY, { ppid: 1, tpgid: agent.tpgid, exe: "zsh" }), chain: [agent, proc(PTY, { ppid: 1, tpgid: agent.tpgid, exe: "zsh" })] });
const AGENT = foregroundOf(agentInFront(), PTY);

const facts = (extra: Partial<AgentInputFacts> = {}): AgentInputFacts =>
  ({ reporter: AGENT, now: AGENT, state: "idle", lost: false, troubled: false, ended: false, ...extra });

describe("한 줄 만들기(05b 전송)", () => {
  const hostile = "한글 <<<끝>>> 줄\r\n바꿈 \x1b[31m색 \x1b[201~가짜 끝 \u202e방향\u2066 \x7f\x9b";

  it("외곽에만 구분자 한 쌍 · 안의 < > 는 \\u003c·\\u003e · CR/LF·ESC·붙여넣기 끝·방향 제어는 글자로 남지 않는다 · 되읽으면 원문", () => {
    const value = { kind: "report", trusted: false, data: { body: hostile } };
    const line = encodeAgentData(value);
    expect(line.startsWith(AGENT_PASTE_OPEN)).toBe(true);
    expect(line.endsWith(AGENT_PASTE_CLOSE)).toBe(true);
    const inner = line.slice(AGENT_PASTE_OPEN.length, -AGENT_PASTE_CLOSE.length);
    expect(inner).not.toMatch(/[<>]/);
    expect(line.split(AGENT_PASTE_OPEN)).toHaveLength(2);
    expect(line.split(AGENT_PASTE_CLOSE)).toHaveLength(2);
    // 키로 읽힐 글자가 없다 — C0·DEL·C1·방향 제어·줄 구분자 0개.
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
    expect(JSON.parse(inner)).toEqual(value);
  });

  it("§1 예시 그대로 · 감싸기 바이트는 ESC[200~ + 한 줄 + ESC[201~ 하나", () => {
    const line = encodeAgentData({ kind: "report", trusted: false, data: { body: "빈 경로에서 재현했습니다." } });
    expect(line).toBe('<<<{"kind":"report","trusted":false,"data":{"body":"빈 경로에서 재현했습니다."}}>>>');
    const bytes = pasteBytes(line, true);
    expect(bytes).toBe(`\x1b[200~${line}\x1b[201~`);
    expect(bytes.split("\x1b[201~")).toHaveLength(2);
  });
});

describe("전경 관찰(OS 표 → 전경 그룹의 우두머리)", () => {
  it("macOS ps 줄 — pid·ppid·pgid·tpgid·생성 시각(5칸)·실행 이름(공백 포함)", () => {
    const table = parseDarwinProcesses([
      "  100     1   100   200 Fri Dec 18 01:00:00 2026     -zsh",
      "  200   100   200   200 Fri Dec 18 01:00:05 2026     /Applications/My App/agent",
      "garbage",
    ].join("\n"));
    expect(table.get(200)).toEqual({ pid: 200, ppid: 100, pgid: 200, tpgid: 200, started: "Fri Dec 18 01:00:05 2026", exe: "/Applications/My App/agent" });
    expect(table.size).toBe(2);
  });

  it("Linux /proc/<pid>/stat — 괄호 안 공백·괄호를 건너 pgrp·tpgid·시작 틱을 읽는다", () => {
    const stat = "200 (a) (b c) S 100 200 100 34816 200 4194304 1 2 3 4 5 6 7 8 20 0 1 0 98765 1 2";
    expect(parseLinuxStat(stat, "/usr/bin/agent")).toEqual({ pid: 200, ppid: 100, pgid: 200, tpgid: 200, started: "98765", exe: "/usr/bin/agent" });
    expect(parseLinuxStat("nonsense", "/x")).toBeUndefined();
  });

  it("PTY 자식의 tpgid → 그 그룹 우두머리부터 PTY 자식까지 계보", async () => {
    const rows = new Map([[PTY, proc(PTY, { ppid: 1, tpgid: 300 })], [300, proc(300, { ppid: 200, tpgid: 300 })], [200, proc(200, { tpgid: 300 })]]);
    const probe = await walkForeground(async (pid) => rows.get(pid), PTY);
    expect(probe).toMatchObject({ ok: true, chain: [{ pid: 300 }, { pid: 200 }, { pid: PTY }] });
    expect(await walkForeground(async () => undefined, PTY)).toMatchObject({ ok: false });
  });

  it("우두머리가 없음·다른 터미널·계보가 PTY 자식에 닿지 않음은 관찰 실패", () => {
    expect(AGENT).toEqual({ ok: true, id: { pid: 200, started: "Fri Dec 18 01:00:00 2026", exe: "claude" } });
    const pty = proc(PTY, { ppid: 1, tpgid: 200 });
    expect(foregroundOf({ ok: true, pty, chain: [] }, PTY).ok).toBe(false);
    expect(foregroundOf({ ok: true, pty, chain: [proc(200, { tpgid: 999 }), pty] }, PTY).ok).toBe(false);
    expect(foregroundOf({ ok: true, pty, chain: [proc(200, { pgid: 1 }), pty] }, PTY).ok).toBe(false);
    expect(foregroundOf({ ok: true, pty, chain: [proc(200, { ppid: 7 }), proc(7, { ppid: 1 })] }, PTY).ok).toBe(false);
    expect(foregroundOf({ ok: false, reason: "ps failed" }, PTY)).toEqual({ ok: false, reason: "ps failed" });
  });
});

describe("넣기 직전 두 확인(05b) — 전경 에이전트인가 · 권한 확인을 기다리지 않는가", () => {
  const front = (probe: ForegroundProbe): Sight => foregroundOf(probe, PTY);
  const shell = front({ ok: true, pty: proc(PTY, { ppid: 1, exe: "zsh", tpgid: PTY }), chain: [proc(PTY, { ppid: 1, exe: "zsh", tpgid: PTY })] });

  it("보고한 그 프로세스가 전경이고 상태가 idle·working·done 이면 통과 — working 은 거절 사유가 아니다", () => {
    for (const state of ["idle", "working", "done"] as const) expect(evaluateAgentInput(facts({ state }))).toEqual({ ok: true });
  });

  it.each<[string, Partial<AgentInputFacts>, string]>([
    ["셸 복귀(보고 뒤 셸이 전경)", { now: shell }, "TERM_AGENT_NOT_FRONT"],
    ["셸로 연 세션의 셸 자체가 전경(남은 done)", { reporter: shell, now: shell, state: "done", shellRoot: PTY }, "TERM_AGENT_NOT_FRONT"],
    ["종료(우두머리 없음)", { now: front({ ok: true, pty: proc(PTY, { ppid: 1, tpgid: 200 }), chain: [] }) }, "TERM_AGENT_NOT_FRONT"],
    ["백그라운드(다른 그룹이 전경)", { now: front(agentInFront(proc(300, { tpgid: 300, exe: "vim" }))) }, "TERM_AGENT_NOT_FRONT"],
    ["PID 재사용(생성 시각 다름)", { now: front(agentInFront(proc(200, { started: "Fri Dec 18 02:00:00 2026" }))) }, "TERM_AGENT_NOT_FRONT"],
    ["실행 파일 교체(exec)", { now: front(agentInFront(proc(200, { exe: "other" }))) }, "TERM_AGENT_NOT_FRONT"],
    ["관찰 실패", { now: { ok: false, reason: "ps failed" } }, "TERM_AGENT_NOT_FRONT"],
    ["보고 때 전경을 못 봄", { reporter: { ok: false, reason: "ps failed" } }, "TERM_SUBMIT_UNVERIFIED"],
    ["최초 미보고", { reporter: undefined, state: "unknown" }, "TERM_SUBMIT_UNVERIFIED"],
    ["blocked(하위 id 포함 집계)", { state: "blocked" }, "TERM_SUBMIT_BLOCKED"],
    ["error", { state: "error" }, "TERM_SUBMIT_APP_ERROR"],
    ["clear·리셋으로 상태 모름", { state: "unknown" }, "TERM_SUBMIT_UNVERIFIED"],
    ["보고 상실(잘림·해석 불가)", { state: "unknown", lost: true }, "TERM_SUBMIT_UNVERIFIED"],
    ["확인하는 사이 차단·상실을 봄(지금은 풀림)", { troubled: true }, "TERM_SUBMIT_CHANGED"],
    ["세션 끝", { ended: true }, "TERM_SESSION_ENDED"],
  ])("%s → 거절", (_name, extra, code) => {
    expect(evaluateAgentInput(facts(extra))).toMatchObject({ ok: false, code });
  });
});
