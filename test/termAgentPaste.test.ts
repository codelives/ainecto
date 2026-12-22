import { AGENT_PASTE_CLOSE, AGENT_PASTE_OPEN, commandsRunning, encodeAgentData, evaluateAgentInput, foregroundOf, reporterInFront, type AgentInputFacts, type Sight } from "../src/core/term/agentPaste";
import { pasteBytes } from "../src/core/term/keys";
import { parseDarwinProcesses, parseLinuxStat, type ForegroundProbe, type TtyProcess } from "../src/core/os/launch";

/**
 * 에이전트 넣기(term 우편함 05b · 설계 _workspace/design/ainecto-term-mail-05-impl-design.md «5.2·5.3») — 순수 함수만.
 * 실제 PTY 의 두 쓰기·잠금은 termSession 이, 큐의 기다림·취소는 termInputQueue 가 본다.
 */

/** 이 세션의 PTY 자식(셸이든 도구든 holder 가 띄운 것). */
const PTY = 100;
const proc = (pid: number, extra: Partial<TtyProcess> = {}): TtyProcess =>
  ({ pid, ppid: PTY, pgid: pid, tpgid: 200, started: "Fri Dec 18 01:00:00 2026", startedBy: 0, exe: "claude", ...extra });
const shellRow = (tpgid = 200): TtyProcess => proc(PTY, { ppid: 1, tpgid, exe: "zsh" });
/** 셸(PTY 자식) 아래 전경 그룹 200 — 기본은 에이전트 200 하나. 구성원을 바꿔 상황을 만든다. */
const probeOf = (members: TtyProcess[] = [proc(200)], tpgid = 200): ForegroundProbe => ({ ok: true, rows: [shellRow(tpgid), ...members] });
const front = (probe: ForegroundProbe): Sight => foregroundOf(probe, PTY);
/** 루트 보고가 새로 시작된 시각 — 기본 구성원은 그보다 앞서 시작했다(startedBy 0). */
const REPORTED = 10_000;
const reportedBy = (sight: Sight): AgentInputFacts["identity"] => ({ reportedAt: REPORTED, sight });
const AGENT = front(probeOf());

const facts = (extra: Partial<AgentInputFacts> = {}): AgentInputFacts =>
  ({ identity: { reportedAt: REPORTED, sight: AGENT }, now: AGENT, state: "idle", lost: false, troubled: false, ended: false, ...extra });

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

describe("뒤에서 도는 명령(저절로 닫기 · 검토 P0-1)", () => {
  const T = 200;
  /** 12-23 실측 — 도구 200 이 PTY 자식. 우편 도구·caffeinate 는 도구의 그룹, Codex 의 MCP 서버·code-mode-host 는 자기 그룹이지만 모두 이 터미널에 남는다. */
  const resident = [proc(T, { ppid: 1, exe: "codex" }), proc(201, { ppid: T, pgid: T, exe: "node" }), proc(202, { ppid: T, exe: "node_repl" }), proc(203, { ppid: T, exe: "codex-code-mode-host" })];
  const running = (...more: TtyProcess[]): boolean => commandsRunning({ ok: true, rows: [...resident, ...more] }, T);

  it("늘 떠 있는 자식만 있으면 없다 · 이 터미널을 떠난 자손(새 세션 · 자기 PTY · 손자)이 있으면 돈다 · 남의 프로세스는 보지 않는다 · 못 보면 돈다고 본다", () => {
    expect(running()).toBe(false);
    expect(running(proc(300, { ppid: T, tpgid: 0, exe: "sleep" })), "새 세션").toBe(true);
    expect(running(proc(300, { ppid: T, tpgid: -1, exe: "sleep" })), "Linux 의 터미널 없음").toBe(true);
    expect(running(proc(300, { ppid: 203, tpgid: 300, exe: "zsh" })), "자기 PTY 의 손자").toBe(true);
    expect(running(proc(300, { ppid: 1, tpgid: 0, exe: "sleep" })), "이 세션의 자손이 아니다").toBe(false);
    // 명령을 어떻게 띄우는지 모르는 도구(agy) — 이 터미널에 남은 자손·고아도, 떠난 자손도 도는 것으로 본다.
    const agy = (...more: TtyProcess[]): boolean => commandsRunning({ ok: true, rows: [proc(T, { ppid: 1, exe: "agy" }), ...more] }, T, true);
    expect(agy()).toBe(false);
    expect(agy(proc(300, { ppid: T, pgid: T, exe: "sh" })), "같은 그룹의 자식").toBe(true);
    expect(agy(proc(300, { ppid: T, tpgid: 0, exe: "sleep" })), "새 세션").toBe(true);
    expect(agy(proc(300, { ppid: 1, tpgid: T, exe: "sleep" })), "이 터미널의 고아").toBe(true);
    expect(agy(proc(300, { ppid: 1, tpgid: 0, exe: "sleep" })), "남의 프로세스").toBe(false);
    expect(commandsRunning({ ok: false, reason: "ps failed" }, T)).toBe(true);
    expect(commandsRunning({ ok: true, rows: [] }, T)).toBe(true);
  });
});

describe("전경 관찰(OS 표 → 이 PTY 의 전경 그룹 구성원)", () => {
  it("macOS ps 줄 — pid·ppid·pgid·tpgid·생성 시각(5칸)·실행 이름(공백 포함)", () => {
    const table = parseDarwinProcesses([
      "  100     1   100   200 Fri Dec 18 01:00:00 2026     -zsh",
      "  200   100   200   200 Fri Dec 18 01:00:05 2026     /Applications/My App/agent",
      "garbage",
    ].join("\n"));
    expect(table.get(200)).toEqual({ pid: 200, ppid: 100, pgid: 200, tpgid: 200, started: "Fri Dec 18 01:00:05 2026",
      startedBy: Date.UTC(2026, 11, 18, 1, 0, 6), exe: "/Applications/My App/agent" });
    expect(table.size).toBe(2);
  });

  it("Linux /proc/<pid>/stat — 괄호 안 공백·괄호를 건너 pgrp·tpgid·시작 틱을 읽는다", () => {
    const stat = "200 (a) (b c) S 100 200 100 34816 200 4194304 1 2 3 4 5 6 7 8 20 0 1 0 98765 1 2";
    expect(parseLinuxStat(stat, "/usr/bin/agent")).toEqual({ pid: 200, ppid: 100, pgid: 200, tpgid: 200, started: "98765",
      startedBy: Number.POSITIVE_INFINITY, exe: "/usr/bin/agent" });
    // 부팅 1000초 + 98765틱/100 → 시작은 1987.65초 무렵 — 부팅 시각의 초 해상도까지 늦춰 상한 1988.66초.
    expect(parseLinuxStat(stat, "/x", { bootSeconds: 1000, ticksPerSecond: 100 })?.startedBy).toBe(1_988_660);
    expect(parseLinuxStat("nonsense", "/x")).toBeUndefined();
  });

  it("PTY 자식의 tpgid 그룹 구성원 전부(pid 순) — 포장 아래 자식까지", () => {
    const sight = front(probeOf([proc(201, { ppid: 200, pgid: 200, exe: "agent" }), proc(200, { exe: "sh" }), proc(300, { pgid: 300 })]));
    expect(sight).toEqual({ ok: true, group: { group: 200, members: [
      { pid: 200, started: "Fri Dec 18 01:00:00 2026", startedBy: 0, exe: "sh" }, { pid: 201, started: "Fri Dec 18 01:00:00 2026", startedBy: 0, exe: "agent" }] } });
  });

  it("구성원 없음·다른 터미널·실행 파일 못 읽음·계보가 PTY 자식에 닿지 않음·세션 프로세스 없음은 관찰 실패", () => {
    expect(front(probeOf([])).ok).toBe(false);
    expect(front(probeOf([proc(200, { tpgid: 999 })])).ok).toBe(false);
    expect(front(probeOf([proc(200, { exe: "" })])).ok).toBe(false);
    expect(front(probeOf([proc(200, { ppid: 7 }), proc(7, { ppid: 1, pgid: 7 })])).ok).toBe(false);
    expect(front({ ok: true, rows: [proc(200)] }).ok).toBe(false);
    expect(front({ ok: false, reason: "ps failed" })).toEqual({ ok: false, reason: "ps failed" });
  });
});

describe("넣기 직전 두 확인(05b) — 전경 에이전트인가 · 권한 확인을 기다리지 않는가", () => {
  const shellInFront = front(probeOf([], PTY));
  /** 포장(sh -c) 200 아래 에이전트 201 — 같은 그룹. */
  const wrapped = front(probeOf([proc(200, { exe: "sh" }), proc(201, { ppid: 200, pgid: 200, exe: "agent" })]));

  it("기록한 구성원이 모두 같은 전경 그룹에 있고 상태가 idle·working·done 이면 통과 — working 은 거절 사유가 아니다 · 늘어난 자식은 괜찮다", () => {
    for (const state of ["idle", "working", "done"] as const) expect(evaluateAgentInput(facts({ state }))).toEqual({ ok: true });
    expect(evaluateAgentInput(facts({ now: front(probeOf([proc(200), proc(202, { ppid: 200, pgid: 200, exe: "mcp" })])) }))).toEqual({ ok: true });
    expect(evaluateAgentInput(facts({ identity: reportedBy(wrapped), now: wrapped }))).toEqual({ ok: true });
    // 고정 때 잡힌 도구의 짧은 자식(Claude 의 ps · agy 의 scutil)이 끝난 것은 거절 사유가 아니다(실도구 측정 12-18).
    expect(evaluateAgentInput(facts({ identity: reportedBy(front(probeOf([proc(200), proc(204, { ppid: 200, pgid: 200, exe: "ps", startedBy: 10_500 })]))) })),
      "고정 때 있던 비우두머리가 사라짐").toEqual({ ok: true });
    expect(evaluateAgentInput(facts({ now: front(probeOf([proc(200, { startedBy: 10_900 })])), identity: reportedBy(front(probeOf([proc(200, { startedBy: 10_900 })]))) })),
      "직접 띄운 빠른 에이전트(우두머리)는 보고와 같은 초에 시작해도 된다").toEqual({ ok: true });
  });

  it.each<[string, Partial<AgentInputFacts>, string]>([
    ["셸 복귀(보고 뒤 셸이 전경)", { now: shellInFront }, "TERM_AGENT_NOT_FRONT"],
    ["셸로 연 세션의 셸이 든 그룹이 신원(남은 done)", { identity: reportedBy(shellInFront), now: shellInFront, state: "done", shellRoot: PTY }, "TERM_AGENT_NOT_FRONT"],
    ["셸로 연 세션 — 보고 때 셸이 전경이었다", { identity: reportedBy(front(probeOf([proc(PTY, { ppid: 1, pgid: 200, exe: "zsh" })]))), shellRoot: PTY }, "TERM_SUBMIT_UNVERIFIED"],
    ["포장 아래 보고한 에이전트가 끝나고 보고 뒤에 시작한 같은 그룹의 다른 프로그램(cat)", { identity: reportedBy(wrapped),
      now: front(probeOf([proc(200, { exe: "sh" }), proc(203, { ppid: 200, pgid: 200, exe: "cat", startedBy: 10_500 })])) }, "TERM_AGENT_NOT_FRONT"],
    ["고정 때 우두머리가 이미 없었다", { identity: reportedBy(front(probeOf([proc(201, { ppid: PTY, pgid: 200, exe: "agent" })]))),
      now: front(probeOf([proc(201, { ppid: PTY, pgid: 200, exe: "agent" })])) }, "TERM_SUBMIT_UNVERIFIED"],
    ["포장만 남은 그룹을 신원으로 본 뒤 보고 뒤에 시작한 cat 이 들어옴", { identity: reportedBy(front(probeOf([proc(200, { exe: "sh" })]))),
      now: front(probeOf([proc(200, { exe: "sh" }), proc(203, { ppid: 200, pgid: 200, exe: "cat", startedBy: 10_500 })])) }, "TERM_AGENT_NOT_FRONT"],
    ["보고와 같은 초(해상도 안 애매함)에 시작한 비우두머리 구성원 — 고정 때 이미 있었어도", { identity: reportedBy(front(probeOf([proc(200, { exe: "sh" }),
      proc(203, { ppid: 200, pgid: 200, exe: "cat", startedBy: 10_900 })]))),
      now: front(probeOf([proc(200, { exe: "sh" }), proc(203, { ppid: 200, pgid: 200, exe: "cat", startedBy: 10_900 })])) }, "TERM_AGENT_NOT_FRONT"],
    ["시작 시각을 모름(Linux 시계 못 읽음 → Infinity)", { now: front(probeOf([proc(200), proc(202, { ppid: 200, pgid: 200, startedBy: Number.POSITIVE_INFINITY })])) },
      "TERM_AGENT_NOT_FRONT"],
    ["종료(구성원 없음)", { now: front(probeOf([])) }, "TERM_AGENT_NOT_FRONT"],
    ["백그라운드(다른 그룹이 전경)", { now: front(probeOf([proc(300, { pgid: 300, tpgid: 300, exe: "vim" })], 300)) }, "TERM_AGENT_NOT_FRONT"],
    ["PID 재사용(생성 시각 다름)", { now: front(probeOf([proc(200, { started: "Fri Dec 18 02:00:00 2026" })])) }, "TERM_AGENT_NOT_FRONT"],
    ["실행 파일 교체(exec)", { now: front(probeOf([proc(200, { exe: "other" })])) }, "TERM_AGENT_NOT_FRONT"],
    ["관찰 실패", { now: { ok: false, reason: "ps failed" } }, "TERM_AGENT_NOT_FRONT"],
    ["보고 때 전경을 못 봄", { identity: reportedBy({ ok: false, reason: "ps failed" }) }, "TERM_SUBMIT_UNVERIFIED"],
    ["최초 미보고", { identity: undefined, state: "unknown" }, "TERM_SUBMIT_UNVERIFIED"],
    ["blocked(하위 id 포함 집계)", { state: "blocked" }, "TERM_SUBMIT_BLOCKED"],
    ["error", { state: "error" }, "TERM_SUBMIT_APP_ERROR"],
    ["clear·리셋으로 상태 모름", { state: "unknown" }, "TERM_SUBMIT_UNVERIFIED"],
    ["보고 상실(잘림·해석 불가)", { state: "unknown", lost: true }, "TERM_SUBMIT_UNVERIFIED"],
    ["확인하는 사이 차단·상실을 봄(지금은 풀림)", { troubled: true }, "TERM_SUBMIT_CHANGED"],
    ["세션 끝", { ended: true }, "TERM_SESSION_ENDED"],
  ])("%s → 거절", (_name, extra, code) => {
    expect(evaluateAgentInput(facts(extra))).toMatchObject({ ok: false, code });
  });

  /**
   * 0.21.0 실물 확인(12-18) — 실제 Claude 는 보고 뒤에도 자기 전경 그룹에 자식을 둔다(실측: `caffeinate -i -t 300` 이 claude 와 같은 pgid ·
   * 훅·상태줄 명령도 같은 그룹 후보). holder 가 도구를 셸·포장 없이 직접 실행한 세션(07 역할 생성 — launch)은 PTY 자식이 곧 도구라
   * 그 아래 늦게 든 구성원은 도구 자신의 자식이다 → 거절 사유가 아니다. 직접 실행이 아니면(사용자 세션 · sh -c 포장) 지금처럼 거절.
   */
  describe("holder 가 직접 실행한 도구(launchRoot)", () => {
    const tool = (extra: Partial<TtyProcess> = {}): TtyProcess => proc(PTY, { ppid: 1, pgid: PTY, tpgid: PTY, ...extra });
    const child = proc(301, { ppid: PTY, pgid: PTY, tpgid: PTY, exe: "caffeinate", startedBy: 10_500 });
    const direct = (rows: TtyProcess[]): Sight => front({ ok: true, rows });
    const identity = reportedBy(direct([tool()]));

    it("보고 뒤에 든 도구의 자식은 통과 · 직접 실행 표지가 없으면 지금처럼 거절", () => {
      expect(evaluateAgentInput(facts({ identity, now: direct([tool(), child]), launchRoot: PTY }))).toEqual({ ok: true });
      expect(evaluateAgentInput(facts({ identity, now: direct([tool(), child]) }))).toMatchObject({ ok: false, code: "TERM_AGENT_NOT_FRONT" });
    });

    it("직접 실행이어도 우두머리 바뀜(exec 교체)·다른 그룹·관찰 실패·차단은 그대로 거절", () => {
      expect(evaluateAgentInput(facts({ identity, now: direct([tool({ exe: "other" }), child]), launchRoot: PTY }))).toMatchObject({ code: "TERM_AGENT_NOT_FRONT" });
      expect(evaluateAgentInput(facts({ identity, now: direct([tool({ tpgid: 300 }), proc(300, { ppid: PTY, pgid: 300, tpgid: 300, exe: "vim" })]), launchRoot: PTY })))
        .toMatchObject({ code: "TERM_AGENT_NOT_FRONT" });
      expect(evaluateAgentInput(facts({ identity, now: { ok: false, reason: "ps failed" }, launchRoot: PTY }))).toMatchObject({ code: "TERM_AGENT_NOT_FRONT" });
      expect(evaluateAgentInput(facts({ identity, now: direct([tool(), child]), launchRoot: PTY, state: "blocked" }))).toMatchObject({ code: "TERM_SUBMIT_BLOCKED" });
    });
  });

  /**
   * 03 질문 답(0.21.3 · 12-19 실측) — 사용자 세션(`zsh -lc "… exec claude"`)의 Claude 는 우두머리가 claude 자신이고 보고 뒤 caffeinate·ps 를 자기 그룹에 둔다.
   * 우두머리 실행 파일이 그 도구면(toolLeader) 포장이 없으니 늦게 든 구성원은 그 도구의 자식이다. 우두머리가 포장(sh)이면 지금처럼 거절.
   */
  describe("우두머리가 그 도구 자신(toolLeader — 03 질문 답)", () => {
    const claude = (extra: Partial<TtyProcess> = {}): TtyProcess => proc(200, { exe: "/opt/bin/claude", ...extra });
    const child = proc(301, { ppid: 200, pgid: 200, exe: "caffeinate", startedBy: 10_500 });
    const isClaude = (exe: string): boolean => exe.endsWith("/claude");
    const identity = reportedBy(front(probeOf([claude()])));

    it("우두머리가 Claude 면 보고 뒤에 든 자식은 통과(그 우두머리를 돌려준다) · 표지가 없거나 우두머리가 포장이면 지금처럼 거절", () => {
      expect(reporterInFront({ identity, now: front(probeOf([claude(), child])), toolLeader: isClaude })).toMatchObject({ ok: true, leader: { pid: 200 } });
      expect(reporterInFront({ identity, now: front(probeOf([claude(), child])) })).toMatchObject({ ok: false, code: "TERM_AGENT_NOT_FRONT" });
      expect(reporterInFront({ identity: reportedBy(wrapped), toolLeader: isClaude,
        now: front(probeOf([proc(200, { exe: "sh" }), proc(203, { ppid: 200, pgid: 200, exe: "cat", startedBy: 10_500 })])) }))
        .toMatchObject({ ok: false, code: "TERM_AGENT_NOT_FRONT" });
      expect(reporterInFront({ identity, now: front(probeOf([claude({ started: "Fri Dec 18 02:00:00 2026" }), child])), toolLeader: isClaude }), "PID 재사용")
        .toMatchObject({ ok: false, code: "TERM_AGENT_NOT_FRONT" });
    });
  });
});
