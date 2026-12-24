import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { TermAccess, termRequest } from "../src/core/term/client";
import { accountKey } from "../src/core/pc/pcSettings";
import { termPaths } from "../src/core/term/paths";
import { createPcNotifier } from "../src/core/pc/pcNotify";
import { createRemoteHttp, linkOwner, openRemoteLog, pollItems, remoteStateOf, runRemoteBridge, submitOutcome, type BridgeDeps, type RemoteResult } from "../src/core/term/remote";
import { frameBudget, screenFrame } from "../src/core/term/remoteFrame";
import type { CellStyle } from "../src/core/term/screen";
import { CALL_TIMEOUT_MS, IMAGE_KEEP_MS, RETRY_MAX_MS, RETRY_MIN_MS, retryWait } from "../src/core/term/remoteLimits";
import { endedThatFit, listing, uploadSessions } from "../src/core/term/remoteSessions";
import { RemoteViewer } from "../src/core/term/remoteViewer";
import { FakeRemoteServer } from "./support/fakeRemoteServer";
import { pasteBytes } from "../src/core/term/keys";
import { AUTO_MODE, CLAUDE_PROMPT, claudeIdle } from "./fixtures/fullScreenPrompts";
import { FakeWeb, WebChannel, type Crud, type OpenedFrame } from "./support/fakeWeb";
import { loadPcKeys } from "../src/core/pc/pcKeys";
import type { RequestRelay } from "../src/core/pc/pcPairRelay";
import {
  assertCommitment,
  browserKeyIdOf,
  generateSigningJwk,
  importSigningKey,
  pairApproveInput,
  pairCodes,
  pairDoneInput,
  pairTranscript,
  publicJwkFromRaw,
  publicRawFromJwk,
  randomBytes,
  signBytes,
  verifyBytes,
} from "../src/core/term/e2e";
import { cli, daemonPids, holderPids, json, LONG, ok, pcBridgeSession, rig, ROOT, screen, sessions, sleep, startOuterAt, TSX, until, useTermRig } from "./termRig";

const PROJECT = "0b9a8c7d-1111-4222-8333-444455556666";
const USER_ID = "5b1f2c9e-0a7d-4e63-8f41-9c2d7b6a3e10";
const PC_ID = "6f2c1d3e-0000-4000-8000-000000000001";

describe("원격 다리 — 순수 함수", () => {
  it("화면 = 줄을 \\r\\n 으로 이은 평문 · 같은 줄이면 같은 hash · 상한을 넘으면 위 줄부터 덜어 낸다", () => {
    const a = screenFrame(["$ cat", "hi"], 1_000);
    expect(Buffer.from(a.d, "base64").toString("utf8")).toBe("$ cat\r\nhi");
    expect(screenFrame(["$ cat", "hi"], 1_000).hash).toBe(a.hash);
    expect(screenFrame(["$ cat", "hi!"], 1_000).hash).not.toBe(a.hash);
    const fit = screenFrame(["가".repeat(10), "b".repeat(10), "c".repeat(10)], 32);
    expect(fit.dropped).toBe(1);
    expect(screenFrame(["x"], 0).d).toBe("");
  });

  it("Ryan 11-25 색 싣기 — 속성 구간은 그 줄과 함께 덜어 내고 커서 줄 번호도 옮긴다 · 덜어 낸 줄의 커서는 없다 · 속성만 바뀌어도 hash 가 바뀐다", () => {
    const styles: CellStyle[] = [{ dim: true }];
    const attributes = { styles, runs: [[0, 1, 0], [], [0, 2, 0]], cursor: { row: 2, col: 1 } };
    const whole = screenFrame(["a", "b", "cc"], 1_000, attributes);
    expect(whole).toMatchObject({ runs: [[0, 1, 0], [], [0, 2, 0]], cursor: { row: 2, col: 1 }, dropped: 0 });
    expect(whole.hash).not.toBe(screenFrame(["a", "b", "cc"], 1_000).hash);
    expect(screenFrame(["a", "b", "cc"], 1_000, { ...attributes, cursor: { row: 2, col: 2 } }).hash).not.toBe(whole.hash);
    // 상한 — 글자(base64)와 구간 JSON 을 함께 센다: 위 한 줄을 덜면 구간도 한 줄 준다.
    const tight = screenFrame(["a", "b", "cc"], base64Size("b\r\ncc") + 10 + cursorSize() + "[],".length + "[0,2,0],".length, attributes);
    expect(tight).toMatchObject({ dropped: 1, runs: [[], [0, 2, 0]], cursor: { row: 1, col: 1 } });
    expect(screenFrame(["a", "b", "cc"], 1_000, { ...attributes, cursor: { row: 0, col: 0 } }).cursor).toEqual({ row: 0, col: 0 });
    const lost = screenFrame(["a", "b", "cc"], base64Size("b\r\ncc") + 10 + cursorSize() + 20, { ...attributes, cursor: { row: 0, col: 0 } });
    expect(lost.dropped).toBe(1);
    expect(lost).not.toHaveProperty("cursor");
    // 줄 수가 다른 구간(데몬이 어긴 모양)은 싣지 않는다.
    expect(screenFrame(["a"], 1_000, { styles, runs: [] })).not.toHaveProperty("runs");
  });

  it("봉인 frame 의 d 자리 = 상한 − 바깥 칸(번호는 가장 긴 값) − base64url − 태그 16 − 봉인 본문의 다른 칸 · 그 d 로 만든 본문은 상한 안", () => {
    const outer = { linkId: randomUUID(), channelId: randomUUID(), session: "main", cols: 120, rows: 40 };
    const sealed = { modes: { altScreen: false, appCursor: true, bracketedPaste: false }, instance: randomUUID() };
    const maxD = frameBudget(8_000, outer, sealed);
    const plain = JSON.stringify({ d: "A".repeat(maxD), ...sealed, executedThrough: 2 ** 32 - 1 });
    const c = Buffer.alloc(Buffer.byteLength(plain) + 16).toString("base64url");
    expect(Buffer.byteLength(JSON.stringify({ ...outer, n: 2 ** 32 - 1, c }))).toBeLessThanOrEqual(8_000);
    const overC = Buffer.alloc(Buffer.byteLength(plain) + 16 + 3).toString("base64url");
    expect(Buffer.byteLength(JSON.stringify({ ...outer, n: 2 ** 32 - 1, c: overC }))).toBeGreaterThan(8_000);
  });

  it("poll 항목(A1) — hello·cmd·watch·channel-closed 만 · 서버 순서 그대로 · 모양 틀린 cmd 는 채널을 알면 bad-cmd · 옛 평문 칸은 버린다", () => {
    expect(pollItems({ commands: [
      { type: "hello", channelId: "c1", hello: { channel: "t" } },
      { type: "cmd", channelId: "c1", n: 0, c: "AA", kind: "confirm" },
      { type: "watch", channels: [{ channelId: "c1", session: "a" }, { channelId: "", session: "b" }, { session: "x" }] },
      { type: "cmd", channelId: "c1", n: 1, kind: "input" },
      { type: "channel-closed", channelId: "c2" },
      { type: "input", session: "a", d: "aGk=" },
      { type: "create", requestId: "r1", name: "new", command: "npm test" },
      { type: "hello" },
    ] })).toEqual([
      { type: "hello", channelId: "c1", hello: { channel: "t" } },
      { type: "cmd", command: { channelId: "c1", n: 0, c: "AA", kind: "confirm" } },
      { type: "watch", channels: [{ channelId: "c1", session: "a" }] },
      { type: "bad-cmd", channelId: "c1", n: 1 },
      { type: "channel-closed", channelId: "c2" },
    ]);
    expect(pollItems({ state: "OPEN" })).toEqual([]);
    expect(remoteStateOf("off-by-web")).toBe("off-by-web");
    expect(remoteStateOf("later")).toBeUndefined();
  });

  it("올릴 목록 — PC 연결 세션(종류 pc-bridge)은 뺀다 · 남은 줄은 kind user · label·project·lastOutputAt·instance 는 있을 때만(옛 데몬은 instance 칸 없음)", () => {
    const instance = randomUUID();
    const pcRun = ["npx", "-y", "--package", "@ainecto/mcp@0.16.4", "ainecto", "pc", "run"];
    const got = listing([
      { name: "ainecto-pc", pid: 1, clients: 0, cols: 80, rows: 24, cwd: "/", command: pcRun, instance: randomUUID(), kind: "pc-bridge", agentState: "working" },
      { name: "api", pid: 2, clients: 0, cols: 100, rows: 30, cwd: "/", command: null, label: "백엔드", project: PROJECT,
        lastOutputAt: "2026-11-17T00:00:00Z", instance, agentState: "blocked" },
      { name: "web", pid: 3, clients: 1, cols: 80, rows: 24, cwd: "/", command: ["npm", "start"], agentState: "unknown" },
    ], undefined, "srv#u1");
    expect(got.sessions).toEqual([
      { name: "api", label: "백엔드", project: PROJECT, cols: 100, rows: 30, lastOutputAt: "2026-11-17T00:00:00Z", instance, kind: "user", agentState: "blocked" },
      { name: "web", cols: 80, rows: 24, kind: "user" },
    ]);
    expect(got.bridges).toEqual(["ainecto-pc"]);
    // 옛 데몬(ls 에 ended 칸 없음) — 올릴 끝 기록 0 · 지울 것도 모름(ended-ack·listed-to 를 보내지 않는다)
    expect(got.ended).toEqual([]);
    expect(got.drop).toEqual([]);
    expect(got.known).toBe(false);
  });

  it("세션 줄의 tool(sessionRowV1) — 세 도구만 줄에 · null 은 칸 없음 · 서버에 올릴 때는 rows 일 때만 남긴다 · 줄마다 칸이 있어야 tools(PC 연결 줄은 안 본다)", () => {
    const row = { pid: 1, clients: 0, cols: 80, rows: 24, cwd: "/", command: null, kind: "user" as const, agentState: "unknown" as const };
    const got = listing([{ ...row, name: "c", tool: "claude" }, { ...row, name: "t", tool: null },
      { ...row, name: "ainecto-pc", kind: "pc-bridge", command: ["ainecto", "pc", "run"] }], undefined, "srv#u1");
    expect(got.sessions).toEqual([{ name: "c", cols: 80, rows: 24, kind: "user", tool: "claude" }, { name: "t", cols: 80, rows: 24, kind: "user" }]);
    expect(got.tools).toBe(true);
    expect(uploadSessions(got.sessions, false, true)).toEqual(got.sessions);
    expect(uploadSessions(got.sessions, false)).toEqual([{ name: "c", cols: 80, rows: 24, kind: "user" }, { name: "t", cols: 80, rows: 24, kind: "user" }]);
    expect(listing([{ ...row, name: "c", tool: "claude" }, { ...row, name: "old" }], undefined, undefined).tools, "칸 없는 줄 = 이 칸 전 holder").toBe(false);
    expect(listing([], undefined, undefined).tools).toBe(true);
  });

  it("작업자의 총괄(sessionParentV1) — 서버가 알 때만 · 함께 올라가는 같은 소유 범위·프로젝트의 두 줄 사이에만 · 없는 총괄·자기 자신·PC 연결·범위나 프로젝트가 다른 총괄·값을 몰라 빠진 총괄은 칸만 뺀다", () => {
    const [main, sub] = [randomUUID(), randomUUID()];
    const owner = { endpoint: "https://ainecto.test", userId: "u1", subject: "person", pcId: "p" };
    const row = { pid: 1, clients: 0, cols: 80, rows: 24, cwd: "/", command: null, kind: "user" as const, agentState: "unknown" as const };
    const lead = { ...row, name: "lead", instance: main };
    const worker = { ...row, name: "worker", instance: sub, parentInstance: main };
    const parentOf = (rows: Parameters<typeof listing>[0], mail = false): unknown =>
      uploadSessions(listing(rows, undefined, undefined).sessions, mail, false, true).find((session) => session.name === "worker")?.parentInstance;
    expect(parentOf([lead, worker])).toBe(main);
    expect(uploadSessions(listing([lead, worker], undefined, undefined).sessions, false).some((session) => "parentInstance" in session), "구 서버").toBe(false);
    expect(parentOf([{ ...lead, project: "p1" }, { ...worker, project: "p1" }])).toBe(main);
    expect(parentOf([{ ...lead, owner, mailPending: 0 }, { ...worker, owner, mailPending: 0 }], true)).toBe(main);
    expect(parentOf([worker]), "없는 총괄").toBeUndefined();
    expect(parentOf([lead, { ...worker, parentInstance: sub }]), "자기 자신").toBeUndefined();
    expect(parentOf([{ ...lead, kind: "pc-bridge" }, worker]), "PC 연결").toBeUndefined();
    expect(parentOf([{ ...lead, project: "p1" }, worker]), "프로젝트 다름").toBeUndefined();
    expect(parentOf([{ ...lead, owner, mailPending: 0 }, worker], true), "소유 범위 다름").toBeUndefined();
    expect(parentOf([{ ...lead, owner }, { ...worker, owner, mailPending: 0 }], true), "우편 수를 몰라 빠진 총괄").toBeUndefined();
  });

  it("앱 상태(sessionStateV1) — 서버가 알 때만 줄에 상태 값 하나 · «상태 모름»은 칸 없음 · 다른 칸(tool)과 따로 거른다", () => {
    const row = { pid: 1, clients: 0, cols: 80, rows: 24, cwd: "/", command: null, kind: "user" as const };
    const got = listing([...(["idle", "working", "done", "blocked", "error", "unknown"] as const).map((agentState) => ({ ...row, name: agentState, agentState })),
      { ...row, name: "tool", agentState: "working", tool: "claude" }], undefined, "srv#u1").sessions;
    const states = (rows: ReturnType<typeof uploadSessions>) => Object.fromEntries(rows.map((session) => [session.name, session.agentState]));
    expect(states(uploadSessions(got, false, false, false, true)))
      .toEqual({ idle: "idle", working: "working", done: "done", blocked: "blocked", error: "error", unknown: undefined, tool: "working" });
    expect(uploadSessions(got, false, false, false, true).find((session) => session.name === "unknown")).not.toHaveProperty("agentState");
    expect(uploadSessions(got, false, false, false, true).some((session) => "tool" in session)).toBe(false);
    expect(uploadSessions(got, false, true).some((session) => "agentState" in session), "sessionStateV1 을 모르는 서버").toBe(false);
  });

  it("올릴 끝 기록 — 이 수신처가 목록으로 받은 user 것만 서버 모양으로(command·to 는 싣지 않음) · 다른 수신처 것은 싣지도 지우지도 않음 · PC 연결 세션·아무도 못 본 세션의 끝은 올리지 않고 지운다 · 수신처를 모르면 아무것도 안 다룬다", () => {
    const pcRun = ["npx", "-y", "--package", "@ainecto/mcp@0.16.3", "ainecto", "pc", "run"];
    const [a, b, c, d, e, f] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const book = [
      { instance: a, name: "api", command: null, endedAt: "2026-11-26T01:00:00.000Z", reason: "exited" as const, exitCode: 3, to: "srv#u1" },
      { instance: b, name: "ainecto-pc", kind: "pc-bridge" as const, command: pcRun, endedAt: "2026-11-26T01:00:01.000Z", reason: "killed" as const, to: "srv#u1" },
      { instance: c, name: "ainecto-pc", command: pcRun, endedAt: "2026-11-26T01:00:02.000Z", reason: "exited" as const, signal: "15" },
      { instance: d, name: "job", kind: "user" as const, command: ["node", "tasks.js", "pc", "run"], endedAt: "2026-11-26T01:00:03.000Z", reason: "killed" as const, to: "srv#u1" },
      { instance: e, name: "other", kind: "user" as const, command: null, endedAt: "2026-11-26T01:00:04.000Z", reason: "exited" as const, exitCode: 0, to: "srv#u2" },
      { instance: f, name: "never", kind: "user" as const, command: null, endedAt: "2026-11-26T01:00:05.000Z", reason: "exited" as const, exitCode: 0 },
    ];
    const got = listing([], book, "srv#u1");
    expect(got.ended).toEqual([
      { instance: a, name: "api", kind: "user", endedAt: "2026-11-26T01:00:00.000Z", reason: "exited", exitCode: 3 },
      { instance: d, name: "job", kind: "user", endedAt: "2026-11-26T01:00:03.000Z", reason: "killed" },
    ]);
    expect(got.drop).toEqual([b, c, f]);   // e(다른 수신처)는 없다
    expect(got.known).toBe(true);
    expect(listing([], book, "srv#u2").ended.map((r) => r.instance)).toEqual([e]);
    expect(listing([], book, undefined)).toMatchObject({ ended: [], drop: [] });
  });

  it("묶인 세션(term 우편함 05a) — holder 가 owner 를 붙인 줄·끝 기록만 bound:true · 묶인 끝 기록은 수신처(to) 없이도 올리고 지우지 않는다 · owner 는 싣지 않는다", () => {
    const owner = { endpoint: "https://ainecto.test", userId: "u1", subject: "person", pcId: "p" };
    const [w, x] = [randomUUID(), randomUUID()];
    const got = listing([
      { name: "w", pid: 1, clients: 0, cols: 80, rows: 24, cwd: "/", command: null, instance: w, kind: "user", agentState: "unknown", owner },
      { name: "a", pid: 2, clients: 0, cols: 80, rows: 24, cwd: "/", command: null, instance: x, kind: "user", agentState: "unknown" },
    ], [{ instance: w, name: "w", kind: "user", command: null, endedAt: "2026-12-18T00:00:00.000Z", reason: "killed", owner }], "srv#u1");
    expect(got.sessions).toEqual([
      { name: "w", cols: 80, rows: 24, instance: w, kind: "user", bound: true },
      { name: "a", cols: 80, rows: 24, instance: x, kind: "user" },
    ]);
    expect(got.ended).toEqual([{ instance: w, name: "w", kind: "user", endedAt: "2026-12-18T00:00:00.000Z", reason: "killed", bound: true }]);
    expect(got.drop).toEqual([]);
  });

  it("연결 주체(05a) — open 답 principal 이 기대(같은 인증의 identity_get_self)와 사용자·에이전트·PC 가 모두 같을 때만 소유자 · 하나라도 다르거나 없으면 묶지 않는다", () => {
    const expected = { endpoint: "https://ainecto.test", userId: "u1", callerAgentUuid: null };
    expect(linkOwner(expected, { userId: "u1", callerAgentUuid: null, pcId: PC_ID }, PC_ID))
      .toEqual({ endpoint: "https://ainecto.test", userId: "u1", subject: "person", pcId: PC_ID });
    const agent = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    expect(linkOwner({ ...expected, callerAgentUuid: agent }, { userId: "u1", callerAgentUuid: agent, pcId: PC_ID }, PC_ID)).toMatchObject({ subject: agent });
    for (const principal of [undefined, null, {}, { userId: "u2", callerAgentUuid: null, pcId: PC_ID }, { userId: "u1", callerAgentUuid: agent, pcId: PC_ID },
      { userId: "u1", callerAgentUuid: null, pcId: "other" }, { userId: "u1", pcId: PC_ID }, { userId: "u1", callerAgentUuid: "", pcId: PC_ID }]) {
      expect(linkOwner(expected, principal, PC_ID)).toBeUndefined();
    }
    expect(linkOwner({ ...expected, callerAgentUuid: agent }, { userId: "u1", callerAgentUuid: null, pcId: PC_ID }, PC_ID)).toBeUndefined();
    expect(linkOwner(undefined, { userId: "u1", callerAgentUuid: null, pcId: PC_ID }, PC_ID)).toBeUndefined();
  });

  it("본문 상한 안의 끝 기록 수 — 앞에서부터 들어가는 만큼 · 상한을 모르면 전부 · 하나도 안 들어가면 0", () => {
    const ended = Array.from({ length: 50 }, (_, i) => ({ instance: randomUUID(), name: `s${i}`, kind: "user" as const,
      endedAt: "2026-11-26T01:00:00.000Z", reason: "exited" as const, exitCode: 0 }));
    const body = { linkId: randomUUID(), sessions: [] };
    expect(endedThatFit(body, ended, undefined)).toBe(50);
    const count = endedThatFit(body, ended, 2000);
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(50);
    expect(Buffer.byteLength(JSON.stringify({ ...body, ended: ended.slice(0, count) }))).toBeLessThanOrEqual(2000);
    expect(Buffer.byteLength(JSON.stringify({ ...body, ended: ended.slice(0, count + 1) }))).toBeGreaterThan(2000);
    expect(endedThatFit(body, ended, 10)).toBe(0);
  });

  it("사용자 제출 결과(term 우편함 03) — 성공 written · holder 가 쓰기 전에 거절한 것은 not-sent · 본문 뒤 멈춤 partial · 썼는지 모름 unknown", () => {
    expect(submitOutcome(undefined)).toBe("written");
    for (const code of ["TERM_SUBMIT_ATTACHED", "TERM_SUBMIT_BLOCKED", "TERM_SUBMIT_UNSUPPORTED", "SESSION_REPLACED", "TERM_NO_SESSION",
      "TERM_INPUT_CANCELLED", "TERM_INPUT_QUEUE_FULL", "TERM_SESSION_ENDED", "REMOTE_OFF", "TERM_BAD_REQUEST", "TERM_SUBMIT_DRAFT",
      "TERM_SUBMIT_UNVERIFIED", "TERM_SCREEN_CHECK", "TERM_SUBMIT_EXPIRED"]) {
      expect(submitOutcome(code), code).toBe("not-sent");
    }
    expect(submitOutcome("TERM_SUBMIT_PARTIAL")).toBe("partial");
    for (const code of ["TERM_SUBMIT_UNKNOWN", "TERM_DAEMON_GONE", "TERM_DAEMON_NO_RESPONSE", "EIO", "TERM_DAEMON_RETRY"]) {
      expect(submitOutcome(code), code).toBe("unknown");
    }
  });

  it("다시 하기 간격 — C12 에서 두 배씩 C13 까지 · 흔들림 0~C12", () => {
    expect(retryWait(0, 0)).toBe(RETRY_MIN_MS);
    expect(retryWait(1, 0)).toBe(RETRY_MIN_MS * 2);
    expect(retryWait(30, 0)).toBe(RETRY_MAX_MS);
    expect(retryWait(30, 0.999)).toBeLessThan(RETRY_MAX_MS + RETRY_MIN_MS);
  });
});

describe("원격 다리 E2E — 실 데몬 + 서버 대역 + 시험 브라우저(진짜 암호)", () => {
  useTermRig();
  let fake: FakeRemoteServer;
  beforeEach(async () => {
    fake = new FakeRemoteServer();
    await fake.start();
  });
  afterEach(async () => {
    await fake.stop();
  });

  const keysPath = (): string => join(rig.home, ".ainecto", "pc-keys.json");
  const ids = () => ({ userId: USER_ID, pcId: PC_ID, keysPath: keysPath(), accountKey: accountKey(fake.endpoint, USER_ID) });
  const web = (options: { pin?: boolean; name?: string } = {}): Promise<FakeWeb> => FakeWeb.create(fake, ids(), options);

  function start(options: { remoteEnabled?: boolean; destination?: string; onAnswer?: BridgeDeps["onAnswer"]; trust?: boolean;
    pairRelay?: BridgeDeps["pairRelay"]; owner?: BridgeDeps["owner"] } = {})
    : { done: Promise<RemoteResult>; stop: AbortController; printed: string[]; notified: string[][] } {
    const paths = termPaths(rig.home);
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });   // 운영은 pcRemoteSetup 이 만든다
    const log = openRemoteLog(paths);
    const printed: string[] = [];
    /** 알림 도구에 넘긴 인자(macOS osascript 모양) — 실제 알림은 띄우지 않는다. */
    const notified: string[][] = [];
    const stop = new AbortController();
    const done = runRemoteBridge({
      paths,
      http: createRemoteHttp({
        endpoint: fake.endpoint,
        tokenProvider: { getAccessToken: async () => "t", refreshAfterUnauthorized: async () => "t" },
        log,
      }),
      log,
      pcId: PC_ID,
      hostName: "test-host",
      cliVersion: "dev",
      remoteEnabled: options.remoteEnabled ?? true,
      trust: options.trust === false ? undefined : { keysPath: keysPath(), accountKey: accountKey(fake.endpoint, USER_ID), userId: USER_ID.toUpperCase() },
      destination: options.destination ?? (options.trust === false ? undefined : accountKey(fake.endpoint, USER_ID)),
      notifier: createPcNotifier({ log, platform: "darwin", run: async (_file, args) => { notified.push(args); } }),
      sessionEnv: Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string")),
      appHome: join(rig.home, "app"),
      signal: stop.signal,
      print: (line) => printed.push(line),
      ...(options.onAnswer ? { onAnswer: options.onAnswer } : {}),
      ...(options.pairRelay ? { pairRelay: options.pairRelay } : {}),
      ...(options.owner ? { owner: options.owner } : {}),
    });
    return { done, stop, printed, notified };
  }

  function remoteLog(): Array<Record<string, unknown>> {
    return readFileSync(termPaths(rig.home).remoteLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  /** 요청 줄마다 같은 callId 의 응답 줄이 있다 · 명령 줄마다 결과 줄이 있다. */
  function expectLogPairs(): void {
    const records = remoteLog();
    const requests = records.filter((r) => r.event === "remote_call").map((r) => r.callId);
    const responses = new Set(records.filter((r) => r.event === "remote_call_response").map((r) => r.callId));
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.filter((id) => !responses.has(id))).toEqual([]);
    expect(records.filter((r) => r.event === "remote_command").length)
      .toBe(records.filter((r) => r.event === "remote_command_result").length);
  }

  /** 그 채널에서 그 세션의 화면이 조건을 만족할 때까지 — 그 화면. */
  async function frameWhere(channel: WebChannel, session: string, check: (frame: OpenedFrame) => boolean, what: string) {
    let found: Awaited<ReturnType<WebChannel["latest"]>>;
    await until(async () => {
      found = (await channel.frames()).filter((frame) => frame.session === session).find(check);
      return found !== undefined;
    }, what);
    return found!;
  }

  const lines = (text: string): string[] => text.split("\r\n");

  it("open 에 e2e:1 · 짝지은 브라우저 hello → welcome(서명 검증) → confirm 뒤 보는 세션만 봉인 화면 · 세션별 입력 · 선 위 본문에 표지 없음 · 멈춤 → close", async () => {
    await ok("term", "new", "a", "--", "cat");
    await ok("term", "new", "b", "--", "cat");
    await pcBridgeSession();   // PC 연결 세션(종류 pc-bridge — holder 는 종류 없는 요청을 user 로 적는다)
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    expect(fake.calls[0]?.body).toMatchObject({ pcId: PC_ID, hostName: "test-host", cliVersion: "dev", remoteEnabled: true, e2e: 1 });
    expect(fake.listedNames().sort()).toEqual(["a", "b"]);
    const channel = await browser.connect();
    channel.watch("a");
    const first = await frameWhere(channel, "a", () => true, "first frame of a");
    expect(first.executedThrough).toBe(0);
    const marker = `E2E-${randomUUID()}`;
    await channel.input("a", first.instance, `${marker}\r`);
    const shown = await frameWhere(channel, "a", (frame) => lines(frame.text).includes(marker), "a shows the marker");
    expect(shown.executedThrough).toBe(1);
    expect((await channel.frames()).every((frame) => frame.session === "a")).toBe(true);

    channel.watch("b");
    const b = await frameWhere(channel, "b", () => true, "first frame of b");
    await channel.input("b", b.instance, "hi-b\r");
    await frameWhere(channel, "b", (frame) => lines(frame.text).includes("hi-b"), "b shows hi-b");
    expect((await screen("a")).includes("hi-b")).toBe(false);

    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
    expect(fake.ops().at(-1)).toBe("close");
    expect(fake.calls.slice(1).every((call) => call.token === fake.linkToken)).toBe(true);
    expectLogPairs();
    // ★서버가 본 모든 본문(요청·응답)과 다리 로그에 표지가 원문으로도 base64 로도 없다(§11-8).
    for (const text of [fake.wireText(), readFileSync(termPaths(rig.home).remoteLog, "utf8")]) {
      expect(text).not.toContain(marker);
      expect(text).not.toContain(Buffer.from(marker).toString("base64").slice(0, 16));
      expect(text).not.toContain(Buffer.from(marker).toString("base64url").slice(0, 16));
    }
    expect(readFileSync(termPaths(rig.home).remoteLog, "utf8")).not.toContain(fake.linkToken);
  }, LONG);

  it("짝짓지 않은 브라우저·신뢰 없음 → welcome refuse PAIRING_REQUIRED · 채널 없음 · 그 채널 이름의 명령은 실행 안 함 · hello 마다 pc-keys 를 다시 읽는다", async () => {
    await ok("term", "new", "a", "--", "cat");
    const pinned = await web();
    const stranger = await web({ pin: false });
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    expect(await stranger.hello()).toMatchObject({ refused: "PAIRING_REQUIRED" });
    // 다리를 다시 띄우지 않고 짝지으면 다음 hello 부터 받는다(§6).
    await stranger.pin();
    const channel = await stranger.connect();
    channel.watch("a");
    await frameWhere(channel, "a", () => true, "frame after a later pairing");
    expect(await pinned.connect()).toBeInstanceOf(WebChannel);
    run.stop.abort();
    await run.done;
    expect(remoteLog().filter((r) => r.event === "remote_hello" && r.result === "refused")).toHaveLength(1);

    const noTrust = await web();
    const blind = start({ trust: false });
    await until(() => fake.ops().filter((op) => op === "open").length === 2, "second open");
    expect(await noTrust.hello()).toMatchObject({ refused: "PAIRING_REQUIRED" });
    blind.stop.abort();
    await blind.done;
  }, LONG);

  it("연결 주체(05a) — 옛 API(principal 없음)면 등록하지 않고 · 새 API 여도 PC 연결 세션 밖의 다리는 holder 가 등록을 거절 → 종전대로(목록·끝 기록에 bound 없음) · 사유는 remote.log 에", async () => {
    await ok("term", "new", "base", "--", "cat");
    const owners = (): Array<Record<string, unknown>> => existsSync(termPaths(rig.home).remoteLog) ? remoteLog().filter((r) => r.event === "remote_owner") : [];
    const old = start({ owner: { endpoint: fake.endpoint, userId: USER_ID, callerAgentUuid: null } });
    await until(() => owners().length === 1, "owner decision (old api)");
    expect(owners()[0]).toMatchObject({ linked: false, reason: "no principal" });
    old.stop.abort();
    await old.done;

    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    const run = start({ owner: { endpoint: fake.endpoint, userId: USER_ID, callerAgentUuid: null } });
    await until(() => owners().length === 2, "owner decision (new api)");
    expect(owners()[1]).toMatchObject({ linked: false, code: "TERM_BAD_REQUEST" });
    await until(() => fake.listedNames().includes("base"), "listed");
    await ok("term", "kill", "base");
    await until(() => fake.calls.some((call) => call.op === "sessions" && Array.isArray(call.body.ended)), "ended uploaded");
    expect(fake.calls.map((call) => call.raw).join("\n")).not.toContain('"bound"');
    run.stop.abort();
    await run.done;
   }, LONG);

  it("연결 주체(05a) — PC 연결 세션 안의 다리는 principal 이 기대와 같으면 등록 → 그 주체의 세션만 bound 로 올린다 · 같은 PC 가 계정 B 로 다시 붙으면 A 의 세션은 B 의 open·목록·끝 기록에 0건", async () => {
    const OTHER = "7c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    const inBridge = (script: string, args: string[]): Promise<void> =>
      pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures", script), ...args]);
    const bridgeGone = (): Promise<void> => until(async () => !(await sessions()).some((session) => session.name === "ainecto-pc"), "pc session gone");
    const owners = (): Array<Record<string, unknown>> => existsSync(termPaths(rig.home).remoteLog) ? remoteLog().filter((r) => r.event === "remote_owner") : [];
    await ok("term", "new", "a", "--", "cat");
    // A 의 웹 세션 — A 주체로 등록한 표로 만든다(웹 생성과 같은 holder 경로)
    const out = join(rig.home, "link.json");
    await inBridge("remoteLink.ts", [out, JSON.stringify({ endpoint: fake.endpoint, userId: USER_ID, subject: "person", pcId: PC_ID }), "pre"]);
    await until(() => existsSync(out), "linked");
    await bridgeGone();
    const { token } = JSON.parse(readFileSync(out, "utf8")) as { token: string };
    const env = Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
    const made = await termRequest(termPaths(rig.home), { op: "new", name: "w", cwd: rig.home, command: ["cat"], env, kind: "user" },
      { start: false, scope: { kind: "remote", token } });
    const w = String((made as { data: { instance: string } }).data.instance);

    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    await inBridge("bridgeAt.ts", [fake.endpoint, PC_ID, USER_ID, "null"]);
    await until(() => fake.listed.some((row) => row.name === "w" && row.bound === true), "w listed bound");
    expect(fake.calls.find((call) => call.op === "open")?.raw).not.toContain('"bound"');   // open 은 늘 옛 모양
    expect(fake.listed.find((row) => row.name === "a")).not.toHaveProperty("bound");
    expect(owners()).toEqual([expect.objectContaining({ linked: true, subject: "person" })]);
    await ok("term", "kill", "ainecto-pc");
    await bridgeGone();

    // 계정 전환 — 같은 PC 의 다리가 B 로 다시 붙는다
    fake.principal = { userId: OTHER, callerAgentUuid: null, pcId: PC_ID };
    const before = fake.calls.length;
    await inBridge("bridgeAt.ts", [fake.endpoint, PC_ID, OTHER, "null"]);
    await until(() => owners().length === 2, "B linked");
    expect(owners()[1]).toMatchObject({ linked: true });
    await ok("term", "kill", "w");
    await ok("term", "kill", "a");
    await until(() => fake.calls.slice(before).some((call) => call.op === "sessions" && JSON.stringify(call.body.ended ?? []).includes(`"name":"a"`)),
      "a ended uploaded to B");
    const toB = fake.calls.slice(before).map((call) => call.raw).join("\n");
    expect(toB).not.toContain(w);
    expect(toB).not.toContain('"bound"');
    // A 의 끝 기록은 책에 남는다(A 의 다리가 다시 붙으면 받는다)
    const book = await termRequest(termPaths(rig.home), { op: "ls" }, { start: false, scope: { kind: "local" } });
    expect(JSON.stringify((book as { data: unknown }).data)).toContain(w);
    await ok("term", "kill", "ainecto-pc");
   }, LONG);

  it("검토 P0-1 — A 범위로 물은 ls 답이 B 로 다시 연 뒤에 닿으면 버린다 · B 의 링크에는 A 의 묶인 줄이 0건 · 다음 견주기가 지금 범위로 다시 묻는다", async () => {
    const OTHER = "7c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    const gate = join(rig.home, "ls-gate");
    mkdirSync(gate);
    const inBridge = (script: string, args: string[]): Promise<void> =>
      pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures", script), ...args]);
    const bridgeGone = (): Promise<void> => until(async () => !(await sessions()).some((session) => session.name === "ainecto-pc"), "pc session gone");
    const owners = (): Array<Record<string, unknown>> => existsSync(termPaths(rig.home).remoteLog) ? remoteLog().filter((r) => r.event === "remote_owner") : [];
    await ok("term", "new", "a", "--", "cat");
    // A 의 웹 세션 — A 주체로 등록한 표로 만든다(웹 생성과 같은 holder 경로)
    const out = join(rig.home, "link.json");
    await inBridge("remoteLink.ts", [out, JSON.stringify({ endpoint: fake.endpoint, userId: USER_ID, subject: "person", pcId: PC_ID }), "pre"]);
    await until(() => existsSync(out), "linked");
    await bridgeGone();
    const { token } = JSON.parse(readFileSync(out, "utf8")) as { token: string };
    const env = Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
    const made = await termRequest(termPaths(rig.home), { op: "new", name: "w", cwd: rig.home, command: ["cat"], env, kind: "user" },
      { start: false, scope: { kind: "remote", token } });
    const w = String((made as { data: { instance: string } }).data.instance);

    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    await inBridge("bridgeLsGate.ts", [gate, fake.endpoint, PC_ID, USER_ID, "null"]);
    await until(() => fake.listed.some((row) => row.name === "w" && row.bound === true), "w listed bound to A");
    await until(() => owners().length === 1, "A linked");
    // poll 을 5xx 로 돌린다(다시 하기만 — 목록 견주기를 기다리지 않는다): 늦은 ls 가 poll 고리를 막지 않게.
    fake.pollError = { status: 503, code: "UNAVAILABLE" };
    await until(() => remoteLog().some((r) => r.event === "remote_call_response" && r.op === "poll" && r.status === 503), "poll failing");
    // A 범위의 목록 견주기 — 답을 붙잡는다(같은 PC 에서 A 의 ls 답이 늦다).
    writeFileSync(join(gate, "hold-ls"), "");
    await ok("term", "new", "x", "--", "cat");
    await until(() => existsSync(join(gate, "held-ls")), "A ls held");

    // 계정 B 로 — api 가 링크를 잊고(poll 404) 같은 PC 가 B 로 다시 연다
    fake.principal = { userId: OTHER, callerAgentUuid: null, pcId: PC_ID };
    const before = fake.calls.length;
    fake.restart();
    fake.pollError = undefined;
    await until(() => owners().length === 2, "B opened");
    const linkB = fake.linkId;
    // A 의 늦은 답이 이제 닿는다 — 그 뒤 poll 이 두 번 돌면(poll 고리가 그 견주기 뒤에 줄 선다) 늦은 견주기는 끝났다.
    const released = fake.calls.length;
    writeFileSync(join(gate, "release-ls"), "");
    await until(() => fake.calls.slice(released).filter((call) => call.op === "poll").length >= 2, "two polls after release");
    // 다음 견주기가 지금 범위로 다시 묻는다 — B 의 링크에 새 목록이 간다(A 의 묶인 줄 없이).
    await ok("term", "kill", "x");
    await until(() => fake.listedNames().join() === "a", "B list re-synced");
    expect(fake.linkId).toBe(linkB);
    const toB = fake.calls.slice(before).map((call) => call.raw).join("\n");
    expect(toB).not.toContain(w);
    expect(toB).not.toContain('"bound"');
    expect(remoteLog().filter((r) => r.event === "remote_list_stale")).toEqual([
      expect.objectContaining({ asked: expect.any(String), linkId: linkB })]);
    await ok("term", "kill", "w");
    await ok("term", "kill", "a");
    await ok("term", "kill", "ainecto-pc");
    await bridgeGone();
  }, LONG);

  it("웹 만들기(봉인 create — 폴더 없으면 <앱 홈>/sessions/<opId>) → 봉인 답 ok + 새 인스턴스 · 준 폴더 그대로 · 같은 이름이면 바깥 TERM_SESSION_EXISTS · 사유는 봉인 detail 에만", async () => {
    await ok("term", "new", "base", "--", "cat");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    const made = await channel.create({ name: "made", command: "echo made-$((1+2)); pwd; sleep 600" });
    await until(async () => (await channel.answer(made)) !== undefined, "answer");
    const answer = await channel.answer(made);
    expect(answer?.outer).toMatchObject({ ok: true, channelId: channel.id });
    expect(answer?.outer).not.toHaveProperty("code");
    expect(answer?.sealed).toMatchObject({ opId: made.opId, kind: "create", session: "made", ok: true });
    expect(typeof answer?.sealed.instance).toBe("string");
    await until(() => fake.listedNames().includes("made"), "made listed");
    const folder = join(rig.home, "app", "sessions", made.opId);
    expect(statSync(folder).isDirectory()).toBe(true);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect((await sessions()).find((s) => s.name === "made")?.cwd).toBe(folder);
    await ok("term", "wait", "made", "--match", "made-3", "--timeout", "10");
    await until(async () => (await screen("made")).join("").includes(`/sessions/${made.opId}`), "pwd is the session folder");

    const given = await channel.create({ name: "given", cwd: rig.home });
    await until(async () => (await channel.answer(given)) !== undefined, "given answer");
    expect((await channel.answer(given))?.sealed).toMatchObject({ ok: true });
    expect((await sessions()).find((s) => s.name === "given")?.cwd).toBe(rig.home);
    expect(existsSync(join(rig.home, "app", "sessions", given.opId))).toBe(false);

    const dup = await channel.create({ name: "made" });
    await until(async () => (await channel.answer(dup)) !== undefined, "dup answer");
    const refused = await channel.answer(dup);
    expect(refused?.outer).toMatchObject({ ok: false, code: "TERM_SESSION_EXISTS" });
    expect(String(refused?.sealed.detail)).toContain("TERM_SESSION_EXISTS");
    expect(existsSync(join(rig.home, "app", "sessions", dup.opId))).toBe(false);

    const badCwd = await channel.create({ name: "bad-cwd", cwd: join(rig.home, "no-such-dir") });
    await until(async () => (await channel.answer(badCwd)) !== undefined, "bad cwd answer");
    const bad = await channel.answer(badCwd);
    // ★바깥 코드는 허용 목록만(A7) — 경로가 든 사유는 봉인 답 안에만.
    expect(bad?.outer).toMatchObject({ ok: false, code: "TERM_FAILED" });
    expect(JSON.stringify(bad?.outer)).not.toContain("no-such-dir");
    expect(String(bad?.sealed.detail)).toContain("no-such-dir");
    expect(fake.wireText()).not.toContain("no-such-dir");
    expect(readFileSync(termPaths(rig.home).remoteLog, "utf8")).not.toContain("no-such-dir");
    // 답한 CRUD 는 ok 여부와 상관없이 실행 확인 지점을 올린다(A6).
    expect(remoteLog().filter((r) => r.event === "remote_command_result" && r.type === "create").map((r) => r.executedThrough)).toEqual([1, 2, 3, 4]);
    run.stop.abort();
    await run.done;
    // PC 알림(§11-7) — confirm 뒤 «연결» · 데몬이 만든 뒤 «명령»/«셸» · 거절된 만들기는 없음 · 글에 명령·폴더·키 id 없음 · 고정 스크립트 + 데이터 인자.
    const bodies = run.notified.map((args) => args.at(-1) ?? "");
    expect(run.notified.every((args) => args.slice(0, 6).join("|")
      === "-e|on run argv|-e|display notification (item 2 of argv) with title (item 1 of argv)|-e|end run" && args[6] === "AiNecto")).toBe(true);
    expect(bodies).toEqual([
      expect.stringMatching(/^Chrome · macOS opened a terminal connection to this PC — \d\d:\d\d\. Not you\? Run `ainecto remote off`\.$/),
      expect.stringContaining("started a command in a new terminal"),
      expect.stringContaining("started a new shell"),
    ]);
    for (const body of bodies) {
      for (const secret of ["made-", "echo", rig.home, made.opId, browser.browser.keyId]) expect(body).not.toContain(secret);
    }
    expect(remoteLog().filter((r) => r.event === "pc_notify").map((r) => r.kind)).toEqual(["session", "command", "shell"]);
    expect(remoteLog().filter((r) => r.event === "pc_notify_result").every((r) => r.ok === true)).toBe(true);
    expectLogPairs();
  }, LONG);

  it("웹 만들기 프로젝트 꼬리표 — <앱 홈>/projects/<uuid>/sessions/<opId> · 잘못된 꼬리표는 거절(TERM_BAD_REQUEST) · 선 위 projectUuid 와 봉인이 다르면 채널이 닫힌다", async () => {
    await ok("term", "new", "base", "--", "cat");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    const tagged = await channel.create({ name: "tagged", projectUuid: PROJECT, command: "sleep 600" });
    await until(async () => (await channel.answer(tagged)) !== undefined, "answer");
    expect((await channel.answer(tagged))?.sealed).toMatchObject({ ok: true });
    const folder = join(rig.home, "app", "projects", PROJECT, "sessions", tagged.opId);
    expect(statSync(folder).isDirectory()).toBe(true);
    expect((await sessions()).find((s) => s.name === "tagged")).toMatchObject({ cwd: folder, project: PROJECT });
    await until(() => fake.listed.some((s) => s.name === "tagged" && s.project === PROJECT), "project listed");

    const bad = await channel.create({ name: "bad", projectUuid: PROJECT.toUpperCase() });
    await until(async () => (await channel.answer(bad)) !== undefined, "bad answer");
    expect((await channel.answer(bad))?.outer).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    expect(readdirSync(join(rig.home, "app", "projects"))).toEqual([PROJECT]);

    // 서버가 선 위 projectUuid 를 지웠다 — AAD 가 달라 열리지 않는다.
    const opId = randomUUID();
    const sealed = await channel.channel.seal("create", { opId, name: "swapped", projectUuid: PROJECT }, { session: "swapped", opId },
      { aad: { session: "swapped", opId, projectUuid: PROJECT } });
    channel.push(sealed, randomUUID());
    await until(() => channel.closedReason() !== undefined, "channel closed");
    expect(channel.closedReason()).toBe("DECRYPT_FAILED");
    expect((await sessions()).map((s) => s.name).sort()).toEqual(["base", "tagged"]);
    run.stop.abort();
    await run.done;
    expect(remoteLog().filter((r) => r.event === "remote_create_project_dropped")).toEqual([]);
  }, LONG);

  it("웹 끝내기·이름 바꾸기(봉인, 인스턴스 실음) → 데몬 · 봉인 답 · 목록이 따라간다", async () => {
    await ok("term", "new", "a", "--", "cat");
    await ok("term", "new", "b", "--", "cat");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    channel.watch("a", "b");
    const a = await frameWhere(channel, "a", () => true, "frame a");
    const b = await frameWhere(channel, "b", () => true, "frame b");
    const renamed = await channel.label("a", a.instance, "백엔드 서버");
    await until(async () => (await channel.answer(renamed)) !== undefined, "label answer");
    expect((await channel.answer(renamed))?.sealed).toMatchObject({ ok: true, kind: "label", instance: a.instance });
    await until(() => fake.listed.some((s) => s.name === "a" && s.label === "백엔드 서버"), "label listed");
    const killed = await channel.kill("b", b.instance);
    await until(async () => (await channel.answer(killed)) !== undefined, "kill answer");
    expect((await channel.answer(killed))?.outer).toMatchObject({ ok: true });
    await until(() => !fake.listedNames().includes("b"), "b gone from the list");
    expect((await sessions()).map((s) => s.name)).toEqual(["a"]);
    run.stop.abort();
    await run.done;
  }, LONG);

  it("사용자 제출(term 우편함 03) — 서버가 open 답에 submitV1 을 알리고 holder 가 submit 을 알면 곧바로 sessions 에 submitV1 · 웹 제출 → 조각·Enter 한 건 · 봉인 답 written · 실행 확인 지점이 오른다 · 쓰기 전 거절은 not-sent 답(채널 그대로)", async () => {
    await ok("term", "new", "a", "--", "cat");
    fake.features = ["submitV1"];
    const browser = await web();
    const run = start();
    await until(() => fake.submitV1 === true, "submitV1 in sessions");
    expect(fake.calls.find((call) => call.op === "open")?.body).not.toHaveProperty("submitV1");
    const channel = await browser.connect();
    channel.watch("a");
    const first = await frameWhere(channel, "a", () => true, "frame a");
    const marker = `SUBMIT-${randomUUID().slice(0, 8)}`;
    const sent = await channel.submit("a", first.instance, ["say-", marker]);
    await until(async () => (await channel.answer(sent)) !== undefined, "submit answer");
    expect((await channel.answer(sent))?.outer).toMatchObject({ ok: true });
    expect((await channel.answer(sent))?.sealed).toEqual({ opId: sent.opId, kind: "submit", session: "a", ok: true, result: { outcome: "written" } });
    const shown = await frameWhere(channel, "a", (frame) => frame.executedThrough === 1, "executed through the submit");
    expect(lines(shown.text).filter((line) => line === `say-${marker}`)).toHaveLength(2);   // 터미널 메아리 + cat — Enter 한 번

    const stale = await channel.submit("a", randomUUID(), ["x"]);
    await until(async () => (await channel.answer(stale)) !== undefined, "stale answer");
    expect((await channel.answer(stale))?.sealed).toMatchObject({ kind: "submit", ok: false, result: { outcome: "not-sent" } });
    await frameWhere(channel, "a", (frame) => frame.executedThrough === 2, "executed through the refused submit");
    expect(channel.closedReason()).toBeUndefined();
    run.stop.abort();
    await run.done;
    expectLogPairs();
  }, LONG);

  it("답 기한(term 우편함 03 P0-3) · 확인 번호 없음(0.21.6) — 화면에 확인 칸 없음 · 옛 번호를 단 제출도 쓴다(written) · 서버 답 기한이 이미 지난 제출은 데몬에 넘기지 않는다(not-sent) · 채널은 그대로", async () => {
    await ok("term", "new", "a", "--", "cat");
    fake.features = ["submitV1"];
    const browser = await web();
    const run = start();
    await until(() => fake.submitV1 === true, "submitV1 in sessions");
    const channel = await browser.connect();
    channel.watch("a");
    const first = await frameWhere(channel, "a", () => true, "frame a");
    expect(first.check, "우편 칸이 없으면 확인 칸도 싣지 않는다").toBeUndefined();
    const stale = await channel.submit("a", first.instance, ["STALE"], { check: 7 });
    await until(async () => (await channel.answer(stale)) !== undefined, "stale answer");
    expect((await channel.answer(stale))?.sealed).toMatchObject({ kind: "submit", ok: true, result: { outcome: "written" } });
    const late = await channel.submit("a", first.instance, ["LATE"], { answerMs: 0 });
    await until(async () => (await channel.answer(late)) !== undefined, "late answer");
    expect((await channel.answer(late))?.sealed).toMatchObject({ kind: "submit", ok: false, result: { outcome: "not-sent" } });
    const shown = await frameWhere(channel, "a", (frame) => frame.executedThrough === 2 && lines(frame.text).some((line) => line.includes("STALE")),
      "executed through both");
    expect(lines(shown.text).some((line) => line.includes("LATE")), "기한이 지난 제출은 쓰지 않았다").toBe(false);
    expect(channel.closedReason()).toBeUndefined();
    run.stop.abort();
    await run.done;
  }, LONG);

  it("잠금 없음(0.21.6 · Ryan 12-20) — 본문 뒤 앱이 답을 기다려도 written(본문+Enter) · 새 채널 화면에 확인 칸 없음 · 옛 번호를 단 입력·번호 없는 입력 모두 쓴다 · 채널 그대로", async () => {
    const out = join(rig.home, "got-lock");
    const rule = "─".repeat(20);
    const script = ["stty raw -echo", `printf '\\033[2J\\033[H%s\\r\\n❯ \\r\\n%s\\033[2;3H\\033]7501;state=idle\\007' '${rule}' '${rule}'`,
      `head -c 4 > '${out}'`, "printf '\\033]7501;state=blocked:kind=question\\007'", `cat >> '${out}'`].join("; ");
    await ok("term", "new", "a", "--", "/bin/sh", "-c", script);
    fake.features = ["submitV1"];
    const browser = await web();
    const run = start();
    await until(() => fake.submitV1 === true, "submitV1 in sessions");
    const first = await browser.connect();
    first.watch("a");
    const seen = await frameWhere(first, "a", (frame) => lines(frame.text).some((line) => line.includes("❯")), "prompt frame");
    const submitted = await first.submit("a", seen.instance, ["abcd"], { check: 3 });
    await until(async () => (await first.answer(submitted)) !== undefined, "submit answer");
    expect((await first.answer(submitted))?.sealed).toMatchObject({ kind: "submit", ok: true, result: { outcome: "written" } });
    await until(() => readFileSync(out, "utf8") === "abcd\r", "body and one Enter");
    const tab = await browser.connect();
    tab.watch("a");
    const open = await frameWhere(tab, "a", () => true, "frame");
    expect(open.check).toBeUndefined();
    await tab.send("input", { session: "a", instance: open.instance, d: Buffer.from("z").toString("base64"), check: 9 }, { session: "a" });
    await until(() => readFileSync(out, "utf8") === "abcd\rz", "input with an old check number");
    await tab.input("a", open.instance, "y");
    await until(() => readFileSync(out, "utf8") === "abcd\rzy", "input without a check number");
    expect(first.closedReason()).toBeUndefined();
    expect(tab.closedReason()).toBeUndefined();
    run.stop.abort();
    await run.done;
  }, LONG);

  it("전체 화면 입력란(0.21.1 웹 보내기 03 · 0.21.5 거절 제거 — Ryan 12-19) — Claude 대체 화면의 빈 입력란이면 웹 제출 written(본문+Enter) · 빈 제출도 written(Enter 한 번) · 승인 메뉴가 보여도 화면 판독으로 거절하지 않고 written(본문+Enter)", async () => {
    const paste = pasteBytes("BODY", true);
    const screen = (name: string, text: string): string => {
      const path = join(rig.home, `${name}.screen`);
      writeFileSync(path, text);
      return path;
    };
    const idle = "printf '\\033]7501;state=idle\\007'";
    const outA = join(rig.home, "got-full");
    const outB = join(rig.home, "got-menu");
    const blank = screen("blank", claudeIdle(AUTO_MODE));
    const draft = screen("draft", claudeIdle(AUTO_MODE, {}, `${CLAUDE_PROMPT}BODY`, 6));
    const menu = screen("menu", claudeIdle(AUTO_MODE, { 14: "❯ 1. Yes", 15: "  2. No", 17: "Esc to cancel · Tab to amend" }));
    await ok("term", "new", "a", "--", "/bin/sh", "-c",
      `stty raw -echo; cat '${blank}'; ${idle}; head -c ${Buffer.byteLength(paste)} > '${outA}'; cat '${draft}'; cat >> '${outA}'`);
    await ok("term", "new", "b", "--", "/bin/sh", "-c", `stty raw -echo; cat '${menu}'; ${idle}; cat > '${outB}'`);
    fake.features = ["submitV1"];
    const browser = await web();
    const run = start();
    await until(() => fake.submitV1 === true, "submitV1 in sessions");
    const channel = await browser.connect();
    channel.watch("a", "b");
    const a = await frameWhere(channel, "a", (frame) => lines(frame.text).some((line) => line.includes("auto mode on")), "frame a");
    const b = await frameWhere(channel, "b", (frame) => lines(frame.text).some((line) => line.includes("auto mode on")), "frame b");
    const sent = await channel.submit("a", a.instance, ["BODY"]);
    await until(async () => (await channel.answer(sent)) !== undefined, "submit answer");
    expect((await channel.answer(sent))?.sealed).toMatchObject({ kind: "submit", ok: true, result: { outcome: "written" } });
    await until(() => readFileSync(outA, "utf8") === `${paste}\r`, "body and one Enter");
    const empty = await channel.submit("a", a.instance, []);
    await until(async () => (await channel.answer(empty)) !== undefined, "empty answer");
    expect((await channel.answer(empty))?.sealed).toMatchObject({ kind: "submit", ok: true, result: { outcome: "written" } });
    await until(() => readFileSync(outA, "utf8") === `${paste}\r\r`, "empty submit is one Enter");
    const onMenu = await channel.submit("b", b.instance, ["BODY"]);
    await until(async () => (await channel.answer(onMenu)) !== undefined, "menu answer");
    expect((await channel.answer(onMenu))?.sealed).toMatchObject({ kind: "submit", ok: true, result: { outcome: "written" } });
    await until(() => existsSync(outB) && readFileSync(outB, "utf8") === `${paste}\r`, "menu screen body and one Enter");
    await sleep(300);
    expect(readFileSync(outA, "utf8"), "빈 제출은 Enter 한 번").toBe(`${paste}\r\r`);
    expect(readFileSync(outB, "utf8"), "승인 메뉴 화면에도 본문+Enter 한 번").toBe(`${paste}\r`);
    expect(channel.closedReason()).toBeUndefined();
    run.stop.abort();
    await run.done;
  }, LONG);

  it("답 기한(재확인 P0-6) — poll 답이 늦게 닿아도 PC 는 poll 을 보낸 때부터 잰다 · 이미 지난 기한의 제출은 데몬에 넘기지 않는다(not-sent · 0바이트)", async () => {
    await ok("term", "new", "a", "--", "cat");
    fake.features = ["submitV1"];
    const browser = await web();
    const run = start();
    await until(() => fake.submitV1 === true, "submitV1 in sessions");
    const channel = await browser.connect();
    channel.watch("a");
    const first = await frameWhere(channel, "a", () => true, "frame a");
    fake.pollReplyDelayMs = 740;
    const late = await channel.submit("a", first.instance, ["LATE"], { answerMs: 453 });
    await until(async () => (await channel.answer(late)) !== undefined, "late answer");
    fake.pollReplyDelayMs = 0;
    expect((await channel.answer(late))?.sealed).toMatchObject({ kind: "submit", ok: false, result: { outcome: "not-sent" } });
    await sleep(500);
    const shown = await channel.latest("a");
    expect(lines(shown!.text).some((line) => line.includes("LATE")), "쓰지 않았다").toBe(false);
    run.stop.abort();
    await run.done;
  }, LONG);

  it("사용자 제출(term 우편함 03) — submitV1 을 알리지 않는 서버(구 API)에는 sessions 에 그 칸을 싣지 않는다", async () => {
    await ok("term", "new", "a", "--", "cat");
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    await ok("term", "new", "b", "--", "cat");
    await until(() => fake.listedNames().includes("b"), "b listed");
    expect(fake.calls.filter((call) => call.op === "sessions").every((call) => call.body.submitV1 === undefined)).toBe(true);
    run.stop.abort();
    await run.done;
  }, LONG);

  it("세션 줄의 tool(웹 목록 아이콘 — Ryan 12-19 «지금 앞에 도는 프로그램») — ls 는 전경 우두머리가 claude 인 줄만 tool claude · cat 은 null · sessionRowV1 을 알린 서버에만 사용 의사와 칸 · open 은 옛 모양 · 알리지 않은 서버(구 API)에는 둘 다 없다", async () => {
    // 이름만 claude 인 실행 파일(node 사본 — 시스템 바이너리 사본은 macOS 가 죽인다) — 판정은 실행 파일 이름 하나(termRules.toolOfExe)다.
    const bin = join(rig.home, "fake-tool");
    mkdirSync(bin, { recursive: true });
    copyFileSync(process.execPath, join(bin, "claude"), constants.COPYFILE_FICLONE);
    await ok("term", "new", "c", "--", join(bin, "claude"), "-e", "setInterval(() => {}, 1 << 30)");
    await ok("term", "new", "t", "--", "cat");
    const tools = async () => Object.fromEntries(((await json("term", "ls")).data as { sessions: Array<{ name: string; tool?: unknown }> }).sessions
      .map((s) => [s.name, s.tool]));
    await until(async () => (await tools()).c === "claude", "c shows claude in ls");
    expect((await tools()).t).toBeNull();

    let run = start();
    await until(() => fake.listedNames().includes("t"), "listed on an old server");
    await sleep(500);
    expect(fake.calls.filter((call) => call.op === "sessions" || call.op === "open").every((call) => call.body.sessionRowV1 === undefined
      && (call.body.sessions as Array<Record<string, unknown>>).every((row) => row.tool === undefined))).toBe(true);
    run.stop.abort();
    await run.done;

    fake.calls.length = 0;
    fake.features = ["sessionRowV1"];
    run = start();
    await until(() => fake.calls.some((call) => call.op === "sessions" && call.body.sessionRowV1 === true), "sessionRowV1 in sessions");
    expect(fake.calls.find((call) => call.op === "open")?.body.sessions).toEqual(expect.not.arrayContaining([expect.objectContaining({ tool: expect.anything() })]));
    const rows = Object.fromEntries(fake.listed.map((row) => [row.name, row]));
    expect(rows.c).toMatchObject({ tool: "claude" });
    expect(rows.t).not.toHaveProperty("tool");
    run.stop.abort();
    await run.done;
    expectLogPairs();
  }, LONG);

  it("앱 상태(웹 목록 상태 표시) — 모르는 서버(구 API)에는 칸 없음 · open 은 옛 모양 · sessionStateV1 을 알린 서버에는 바뀌는 대로 올라간다 · 앱이 쓴 글은 안 간다 · 몰린 변화는 묶는다", async () => {
    // 한 줄 받을 때마다 그 상태를 보고하는 앱(글 msg 도 함께 — 서버에 가면 안 된다).
    const secret = Buffer.from("approve Write: secret").toString("base64");
    await ok("term", "new", "a", "--", "/bin/sh", "-c", `while read s; do printf "\\033]7501;state=$s:msg=${secret}\\007"; done`);
    const report = (line: string) => termRequest(termPaths(rig.home), { op: "send", name: "a", text: `${line}\r`, paste: false }, { start: false });
    const listedState = () => fake.listed.find((row) => row.name === "a")?.agentState;
    await report("working");
    await until(async () => ((await json("term", "ls")).data as { sessions: Array<{ agentState?: string }> }).sessions[0]?.agentState === "working", "working in ls");

    let run = start();
    await until(() => fake.listedNames().includes("a"), "listed on an old server");
    await sleep(500);
    expect(fake.calls.flatMap((call) => (call.body.sessions ?? []) as object[]).every((row) => !("agentState" in row))).toBe(true);
    run.stop.abort();
    await run.done;

    fake.calls.length = 0;
    fake.features = ["sessionStateV1"];
    run = start();
    await until(() => listedState() === "working", "state in sessions");
    expect(fake.calls.find((call) => call.op === "open")?.body.sessions).toEqual([expect.not.objectContaining({ agentState: expect.anything() })]);
    for (const state of ["blocked", "done", "idle", "error"]) {
      await report(state);
      await until(() => listedState() === state, `${state} listed`);
    }
    await report("clear");
    await until(() => fake.listed.some((row) => row.name === "a" && !("agentState" in row)), "cleared");
    expect(JSON.stringify(fake.calls)).not.toContain(secret);

    // 한꺼번에 몰린 변화 200번 — 목록을 그만큼 묻지 않고 마지막 상태에 닿는다.
    const flips = "\\033]7501;state=working\\007\\033]7501;state=done\\007".repeat(100);
    await ok("term", "new", "burst", "--", "/bin/sh", "-c", `read go; printf "${flips}"; sleep 600`);
    await until(() => fake.listedNames().includes("burst"), "burst listed");
    const asked = () => readFileSync(termPaths(rig.home).log, "utf8").split("\n").filter((line) => line.includes('"op":"ls"')).length;
    const before = asked();
    await termRequest(termPaths(rig.home), { op: "send", name: "burst", text: "go\r", paste: false }, { start: false });
    await until(() => fake.listed.find((row) => row.name === "burst")?.agentState === "done", "burst settled");
    await sleep(500);
    expect(fake.listed.find((row) => row.name === "burst")?.agentState).toBe("done");
    expect(asked() - before).toBeLessThan(15);
    run.stop.abort();
    await run.done;
    expectLogPairs();
  }, LONG);

  it("r4 조건 4 — 같은 이름으로 다시 만든 세션: 올린 목록의 instance 가 새 값으로 바뀐다 · 옛 인스턴스의 입력은 데몬이 SESSION_REPLACED 로 거절 · 새 세션에 안 감 · 실행 확인 지점 그대로 · 채널 닫힘 · 옛 목록 인스턴스로 끝내기는 답 SESSION_REPLACED", async () => {
    await ok("term", "new", "a", "--", "cat");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const listedInstance = () => fake.listed.find((s) => s.name === "a")?.instance;
    const before = listedInstance();
    const channel = await browser.connect();
    const side = await browser.connect();
    channel.watch("a");
    const old = await frameWhere(channel, "a", () => true, "frame of the first a");
    expect(before, "목록의 인스턴스 = 화면과 같은 세션 객체의 값").toBe(old.instance);
    await ok("term", "kill", "a");
    await ok("term", "new", "a", "--", "cat");
    const replaced = (await sessions()).find((s) => s.name === "a");
    expect(replaced).toBeDefined();
    await until(() => listedInstance() !== undefined && listedInstance() !== before, "new instance listed");

    // 화면을 연 적 없는 곳(side)이 목록에서 본 옛 인스턴스로 끝내기 → 데몬이 적용하는 자리에서 거절.
    const killOld = await side.kill("a", before as string);
    await until(async () => (await side.answer(killOld)) !== undefined, "kill answer");
    expect((await side.answer(killOld))?.outer).toMatchObject({ ok: false, code: "SESSION_REPLACED" });
    expect((await sessions()).map((s) => s.name)).toEqual(["a"]);

    await channel.input("a", old.instance, "to-the-old-one\r");
    await until(() => channel.closedReason() !== undefined, "channel closed");
    expect(channel.closedReason()).toBe("SESSION_REPLACED");
    await sleep(300);
    expect((await screen("a")).join("\n")).not.toContain("to-the-old-one");
    expect((await channel.frames()).every((frame) => frame.executedThrough === 0)).toBe(true);
    expect(remoteLog().filter((r) => r.event === "remote_command_result" && r.type === "input")).toEqual([
      expect.objectContaining({ ok: false, code: "SESSION_REPLACED" })]);

    // 새 인스턴스로는 된다(새 채널 — 화면이 새 인스턴스를 알린다).
    const fresh = await browser.connect();
    fresh.watch("a");
    const now = await frameWhere(fresh, "a", () => true, "frame of the new a");
    expect(now.instance).not.toBe(old.instance);
    expect(now.instance, "새 목록의 인스턴스 = 새 화면의 값").toBe(listedInstance());
    await fresh.input("a", now.instance, "to-the-new-one\r");
    await frameWhere(fresh, "a", (frame) => lines(frame.text).includes("to-the-new-one"), "new a echoes");
    run.stop.abort();
    await run.done;
  }, LONG);

  it("r4 조건 1 — ②화면이 그대로인 정상 실행(에코 끈 셸)도 executedThrough 가 오른 봉인 프레임이 다시 온다 · ①마지막 입력의 poll 유실 → 실행 확인 지점은 그 앞에 머문다(자동 재생 없음) · 다음 번호는 결번으로 채널을 닫는다", async () => {
    await ok("term", "new", "quiet", "--", "/bin/sh", "-c", "stty -echo; echo ready; cat > /dev/null");
    await ok("term", "wait", "quiet", "--match", "ready", "--timeout", "10");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    channel.watch("quiet");
    const first = await frameWhere(channel, "quiet", () => true, "first frame");
    expect(first.executedThrough).toBe(0);
    await channel.input("quiet", first.instance, "silent\r");
    const second = await frameWhere(channel, "quiet", (frame) => frame.executedThrough === 1, "executedThrough 1");
    expect(second.text).toBe(first.text);
    await channel.key("quiet", first.instance, "enter");
    await frameWhere(channel, "quiet", (frame) => frame.executedThrough === 2, "executedThrough 2");

    // ①n=3 을 실은 poll 응답을 잃었다(다리는 받지 못함) — 다음 입력이 오기 전까지 3 은 확인되지 않는다.
    channel.channel.skip();
    channel.watch("quiet");   // 다른 이유로 화면이 다시 가도
    await sleep(1_500);
    expect(Math.max(...(await channel.frames()).map((frame) => frame.executedThrough))).toBe(2);
    expect(channel.closedReason()).toBeUndefined();
    await channel.input("quiet", first.instance, "after-gap\r");
    await until(() => channel.closedReason() !== undefined, "channel closed on the gap");
    expect(channel.closedReason()).toBe("CHANNEL_OUT_OF_ORDER");
    expect(remoteLog().filter((r) => r.event === "remote_command" && r.type === "input").map((r) => r.n)).toEqual([1]);
    run.stop.abort();
    await run.done;
  }, LONG);

  it("같은 번호·같은 암호문 재도착은 확인만(두 번 실행 안 함) · 되감기·복호 실패는 그 채널만 닫는다(다른 채널은 계속)", async () => {
    await ok("term", "new", "a", "--", "cat");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    const other = await browser.connect();
    channel.watch("a");
    other.watch("a");
    const frame = await frameWhere(channel, "a", () => true, "frame");
    const once = await channel.input("a", frame.instance, "once\r");
    await frameWhere(channel, "a", (f) => lines(f.text).includes("once"), "once shown");
    channel.push(once);
    await until(() => remoteLog().some((r) => r.event === "remote_command_skipped" && r.why === "duplicate"), "duplicate skipped");
    await sleep(300);
    expect((await screen("a")).filter((line) => line === "once")).toHaveLength(2);   // cat 의 에코 + 터미널 에코 = 한 번 실행
    // 되감기 — 이미 지난 번호에 다른 암호문.
    const rewound = await channel.channel.seal("key", { session: "a", instance: frame.instance, key: "enter" }, { session: "a" }, { n: 0 });
    channel.push(rewound);
    await until(() => channel.closedReason() !== undefined, "rewind closes");
    expect(channel.closedReason()).toBe("CHANNEL_OUT_OF_ORDER");
    // 다른 채널은 그대로 — 태그를 깨면 그 채널도 닫힌다.
    const otherFrame = await frameWhere(other, "a", () => true, "other frame");
    await other.input("a", otherFrame.instance, "still-on\r");
    await frameWhere(other, "a", (f) => lines(f.text).includes("still-on"), "other channel still works");
    const broken = await other.channel.seal("key", { session: "a", instance: otherFrame.instance, key: "enter" }, { session: "a" });
    // 태그의 마지막 바이트를 뒤집는다 — 고정한 글자로 바꾸면 우연히 원본과 같을 수 있다.
    const bytes = Buffer.from(broken.c, "base64url");
    bytes[bytes.length - 1]! ^= 0xff;
    const flipped = bytes.toString("base64url");
    expect(flipped).not.toBe(broken.c);
    other.push({ ...broken, c: flipped });
    await until(() => other.closedReason() !== undefined, "broken tag closes");
    expect(other.closedReason()).toBe("DECRYPT_FAILED");
    run.stop.abort();
    await run.done;
  }, LONG);

  it("끝난 세션 — 데몬이 그 세션을 모르면(웹에서 끝낸 직후의 읽기) 오류 줄이 아니라 «끝남» 한 줄 · 다리는 목록을 다시 본다", async () => {
    await ok("term", "new", "a", "--", "cat");
    const paths = termPaths(rig.home);
    const log = openRemoteLog(paths);
    let gone: string | undefined;
    const viewer = new RemoteViewer({
      paths, access: new TermAccess(), session: "gone-already", channelId: "c", log, size: { cols: 80, rows: 24 },
      http: createRemoteHttp({ endpoint: fake.endpoint, tokenProvider: { getAccessToken: async () => "t", refreshAfterUnauthorized: async () => "t" }, log }),
      link: () => ({ linkId: "l", generation: 1, frameMaxBytes: 65536 }),
      seal: async () => ({ n: 0, c: "AA" }),
      executedThrough: () => 0,
      onGone: (reason) => { gone = reason; },
      onRefused: () => undefined,
      onUnknownSession: () => undefined,
      onChannelEnded: () => undefined, mail: () => false,
    });
    await viewer.run();
    expect(gone).toContain("gone-already");
    expect(remoteLog().filter((r) => r.event === "remote_daemon_error")).toEqual([]);
    expect(remoteLog().filter((r) => r.event === "remote_session_ended")).toEqual([
      expect.objectContaining({ session: "gone-already", op: "watch", code: "TERM_NO_SESSION" }),
    ]);
  }, LONG);

  it("poll 응답의 cli 칸(npm 꼬리표)과 보는 세션 수를 pc run 에 넘긴다 · 칸이 없으면 undefined(옛 서버)", async () => {
    await ok("term", "new", "a", "--", "cat");
    const browser = await web();
    const answers: Array<Parameters<NonNullable<BridgeDeps["onAnswer"]>>[0]> = [];
    const run = start({ onAnswer: (a) => answers.push(a) });
    await until(() => answers.length > 0, "first answer");
    expect(answers.at(-1)).toEqual({ tags: undefined, watching: 0, remote: "on" });
    const channel = await browser.connect();
    fake.cli = { next: "0.14.0-next.11", latest: "0.13.1" };
    channel.watch("a");
    await until(() => answers.some((a) => a.tags?.next === "0.14.0-next.11" && a.watching === 1), "tags + watching 1");
    run.stop.abort();
    await run.done;
  }, LONG);

  it("키 이름 → 데몬 key(Ctrl-D 로 cat 이 끝남 → 목록에서 빠짐) · 크기 → set-size 와 frame 크기 · 화면 모드 표지 · 모르는 키는 그 명령만 실패(채널 그대로 · 실행 확인 지점은 넘긴다 · 뒤 명령은 쓴다 — 0.21.6)", async () => {
    await ok("term", "new", "cat", "--", "cat");
    await ok("term", "new", "app", "--", "/bin/sh", "-c", "printf '\\033[?1h'; echo app-mode; sleep 600");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    channel.watch("app", "cat");
    const app = await frameWhere(channel, "app", (frame) => frame.modes?.appCursor === true, "app frame with modes");
    const cat = await frameWhere(channel, "cat", () => true, "cat frame");
    await channel.resize("app", app.instance, 100, 30);
    await frameWhere(channel, "app", (frame) => frame.cols === 100 && frame.rows === 30, "frame at the new size");
    expect((await sessions()).find((s) => s.name === "app")).toMatchObject({ cols: 100, rows: 30 });
    await channel.key("cat", cat.instance, "ctrl-d");
    await until(async () => !(await sessions()).some((s) => s.name === "cat"), "cat ended");
    await until(() => !fake.listedNames().includes("cat"), "cat gone from the list");
    await channel.key("app", app.instance, "no-such-key");
    await until(() => remoteLog().some((r) => r.event === "remote_command_result" && r.code === "TERM_UNKNOWN_KEY"), "unknown key result");
    const failed = remoteLog().find((r) => r.event === "remote_command_result" && r.code === "TERM_UNKNOWN_KEY")!;
    expect(failed).toMatchObject({ ok: false, executedThrough: failed.n });
    await channel.resize("app", app.instance, 90, 28);
    await frameWhere(channel, "app", (frame) => frame.cols === 90 && frame.rows === 28 && frame.executedThrough > (failed.n as number), "next command after the failed key");
    expect(channel.closedReason(), "명령 하나의 실패로 채널을 닫지 않는다").toBeUndefined();
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("Ryan 11-25 색 싣기·스크롤 — 봉인 화면에 속성 표·줄마다 구간·커서 · modes.mouse · 웹 wheel-up 키 → 앱에 SGR 휠 보고", async () => {
    await ok("term", "new", "color", "--", "/bin/sh", "-c", "printf 'a \\033[2mhint\\033[0m'; sleep 600");
    const app = "import os,tty; tty.setraw(0); os.write(1, b'\\x1b[?1049h\\x1b[?1000h\\x1b[?1006hready\\r\\n');"
      + " got=b''\nwhile b'M' not in got: got += os.read(0, 64)\nos.write(1, repr(got).encode() + b'\\r\\n')\nimport time; time.sleep(600)";
    await ok("term", "new", "mouse", "--", "python3", "-c", app);
    await ok("term", "wait", "mouse", "--match", "ready", "--timeout", "10");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    channel.watch("color", "mouse");
    const color = await frameWhere(channel, "color", (frame) => frame.text.includes("hint"), "styled frame");
    const row = color.runs![lines(color.text).indexOf("a hint")]!;
    expect(row).toHaveLength(3);
    expect(lines(color.text).find((line) => line.includes("hint"))!.slice(row[0], row[1])).toBe("hint");
    expect(color.styles![row[2]!]).toEqual({ dim: true });
    expect(color.cursor).toEqual({ row: lines(color.text).indexOf("a hint"), col: 6 });
    expect(color.modes).toMatchObject({ mouse: false });
    const mouse = await frameWhere(channel, "mouse", (frame) => frame.modes?.mouse === true, "mouse frame");
    await channel.key("mouse", mouse.instance, "wheel-up");
    await frameWhere(channel, "mouse", (frame) => frame.text.includes("[<64;40;12M"), "app got the wheel report");
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("Ryan 12-20 실측 재현(0.21.6) — 보내기 하나가 실패해도(모르는 키·기한 지난 제출) 채널을 닫지 않는다 · 뒤의 wheel-up 7번·키·글이 모두 앱에 닿고 실행 확인 지점이 끝까지 오른다", async () => {
    const out = join(rig.home, "got-wheel");
    const app = "import os,tty; tty.setraw(0); os.write(1, b'\\x1b[?1049h\\x1b[?1000h\\x1b[?1006hready\\r\\n')\n"
      + `f=open('${out}','ab', buffering=0)\nwhile True: f.write(os.read(0, 1024))`;
    await ok("term", "new", "wheel", "--", "python3", "-c", app);
    await ok("term", "wait", "wheel", "--match", "ready", "--timeout", "10");
    fake.features = ["submitV1"];
    const browser = await web();
    const run = start();
    await until(() => fake.submitV1 === true, "submitV1 in sessions");
    const channel = await browser.connect();
    channel.watch("wheel");
    const shown = await frameWhere(channel, "wheel", (frame) => frame.modes?.mouse === true, "mouse frame");
    await channel.key("wheel", shown.instance, "no-such-key");
    const late = await channel.submit("wheel", shown.instance, ["LATE"], { answerMs: 0 });
    await until(async () => (await channel.answer(late)) !== undefined, "late answer");
    expect((await channel.answer(late))?.sealed).toMatchObject({ kind: "submit", ok: false, result: { outcome: "not-sent" } });
    let last = 0;
    for (let index = 0; index < 7; index += 1) last = (await channel.key("wheel", shown.instance, "wheel-up")).n;
    last = (await channel.key("wheel", shown.instance, "enter")).n;
    last = (await channel.input("wheel", shown.instance, "hi")).n;
    await frameWhere(channel, "wheel", (frame) => frame.executedThrough === last, "executed through the last input");
    const got = readFileSync(out, "latin1");
    expect(got.split("\x1b[<64;").length - 1, "wheel-up 7번").toBe(7);
    expect(got.endsWith("\rhi"), "키·글").toBe(true);
    expect(got, "기한 지난 제출은 쓰지 않았다").not.toContain("LATE");
    expect(remoteLog().filter((r) => r.event === "remote_command_result" && r.ok === false).map((r) => r.code)).toEqual(["TERM_UNKNOWN_KEY", "TERM_SUBMIT_EXPIRED"]);
    expect(channel.closedReason(), "명령 하나의 실패로 채널을 닫지 않는다").toBeUndefined();
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("Ryan 11-30 클릭 — 웹 클릭 이름(front 고정값) → 봉인 key → 바깥 → holder → 계산 → PTY → 마우스 켠 앱이 받은 바이트 · 리뷰 r1 반례(같은 문구·1016·빈 화면·폭 축소)는 다른 곳을 안 누르고 채널 그대로", async () => {
    // 앱: 전체 화면 + 마우스(1000) + SGR(1006). 받은 바이트는 화면이 아니라 파일에 한 줄씩(repr) — 화면은 시험이 정한 그대로 둔다.
    // 받은 글자 x = 아래에 두 줄 더 · p = 1016(픽셀) 켬 · q = 1016 끄고 1006 다시 · 화면 지움 · 커서 3행.
    const got = join(rig.home, "click-got.txt");
    const app = "import os,sys,tty\ntty.setraw(0)\nlog=open(sys.argv[1],'ab',0)\nw=lambda b: os.write(1,b)\n"
      + "w(b'\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h\\x1b[H' + 'ready\\r\\n가나 Jump to bottom\\r\\nOK\\r\\nitem B\\r\\nOK'.encode())\n"
      + "while True:\n  b=os.read(0,256)\n  log.write(repr(b).encode()+b'\\n')\n"
      + "  if b'x' in b: w(b'\\x1b[6;1Hitem C\\r\\nmore')\n"
      + "  if b'p' in b: w(b'\\x1b[?1016h\\x1b[7;1Hpixel')\n"
      + "  if b'q' in b: w(b'\\x1b[?1016l\\x1b[?1006h\\x1b[2J\\x1b[3;1H')\n";
    await ok("term", "new", "click", "--", "python3", "-c", app, got);
    await ok("term", "wait", "click", "--match", "item B", "--timeout", "10");
    const received = () => (existsSync(got) ? readFileSync(got, "utf8").split("\n").filter((line) => line !== "") : []);
    /** front terminalClick.ts clickKeyName 과 같은 규칙 — 받은 줄 목록의 index 줄 · 글 위치 → 이름(행 = index − top). */
    const webClick = (frame: OpenedFrame, index: number, offset: number) =>
      `click:${frame.view}:${index - frame.top!}:${offset}:${createHash("sha256").update(lines(frame.text)[index] ?? "", "utf8").digest("hex")}`;
    /** 아무것도 누르지 않았다 — 뒤에 보낸 표지 글자가 그 클릭 뒤 첫 입력(그사이 마우스 바이트가 없다). */
    const nothingThen = async (frame: OpenedFrame, marker: string) => {
      const before = received().length;
      await channel.input("click", frame.instance, marker);
      await until(() => received().length > before, `marker ${marker}`);
      expect(received().slice(before)).toEqual([`b'${marker}'`]);
    };
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    channel.watch("click");
    const shown = await frameWhere(channel, "click", (frame) => frame.text.includes("item B"), "click frame");
    expect(shown.modes).toMatchObject({ altScreen: true, mouse: true, click: true });
    expect(lines(shown.text)).toEqual(["ready", "가나 Jump to bottom", "OK", "item B", "OK"]);
    expect({ view: shown.view, top: shown.top }).toEqual({ view: "a80x24@0", top: 0 });
    // ★front terminalClick.test.ts 와 같은 고정값 — 1번 줄 «J»(글 위치 3).
    const JUMP_CLICK = "click:a80x24@0:1:3:ff8ff5d5610be6ad87cb581916fb254cb91d06da47af33d3ec1e6a07286497f1";
    expect(webClick(shown, 1, 3)).toBe(JUMP_CLICK);
    // 그사이 화면이 바뀐 클릭(다른 줄 글의 지문) — 아무것도 안 누르고(빈 바이트) 채널도 닫지 않는다.
    await channel.key("click", shown.instance, `click:a80x24@0:1:3:${"0".repeat(64)}`);
    await nothingThen(shown, "s");
    await channel.key("click", shown.instance, JUMP_CLICK);
    // 가(1·2칸) 나(3·4칸) 빈칸(5) J = 6번째 칸 · 2번째 줄 — 누름 M + 뗌 m.
    await until(() => received().length >= 2, "jump click");
    expect(received()[1]).toBe("b'\\x1b[<0;6;2M\\x1b[<0;6;2m'");
    // P0-1 — 위 «OK»(3행)를 누른 이름. 아래에 줄이 늘어도 3행을 누른다(5행의 같은 «OK» 가 아니다).
    const firstOk = webClick(shown, 2, 0);
    await channel.input("click", shown.instance, "x");
    await frameWhere(channel, "click", (frame) => frame.text.includes("more"), "more lines");
    await channel.key("click", shown.instance, firstOk);
    await until(() => received().length >= 4, "ok click");
    expect(received()[3]).toBe("b'\\x1b[<0;1;3M\\x1b[<0;1;3m'");
    // P0-6 — 1016(픽셀)을 켜면 click: false · 이름을 보내도 아무것도 안 누른다.
    await channel.input("click", shown.instance, "p");
    const pixel = await frameWhere(channel, "click", (frame) => frame.text.includes("pixel"), "pixel mode");
    expect(pixel.modes).toMatchObject({ mouse: true, click: false });
    await channel.key("click", pixel.instance, webClick(pixel, 2, 0));
    await nothingThen(pixel, "t");
    // P0-4 — 글자가 하나도 없는 화면(커서 3행) · 웹이 3행(index 2 = 커서 자리까지 덧댄 줄)을 누르면 3행.
    await channel.input("click", shown.instance, "q");
    const empty = await frameWhere(channel, "click", (frame) => frame.text === "" && frame.modes?.click === true, "empty screen");
    expect({ top: empty.top, cursor: empty.cursor?.row }).toEqual({ top: 0, cursor: 2 });
    await channel.key("click", empty.instance, webClick(empty, 2, 0));
    await until(() => received().length >= 8, "empty click");
    expect(received()[7]).toBe("b'\\x1b[<0;1;3M\\x1b[<0;1;3m'");
    // P0-3 — 폭을 줄인 뒤 옛 화면에서 만든 이름은 누르지 않는다.
    await channel.resize("click", empty.instance, 40, 24);
    await frameWhere(channel, "click", (frame) => frame.view === "a40x24@0", "narrow");
    await channel.key("click", empty.instance, webClick(empty, 2, 0));
    await nothingThen(empty, "u");
    expect(channel.closedReason()).toBeUndefined();
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("PC 설정 끔 → remoteEnabled=false·세션 0 으로 열고 hello 는 REMOTE_OFF 로 닫는다(이중 거절) · 다리는 계속", async () => {
    await ok("term", "new", "a", "--", "cat");
    const browser = await web();
    const run = start({ remoteEnabled: false });
    await until(() => fake.ops().includes("open"), "open");
    expect(fake.calls[0]?.body).toMatchObject({ remoteEnabled: false, sessions: [], e2e: 1 });
    expect(await browser.hello()).toMatchObject({ closed: "REMOTE_OFF" });
    expect(run.printed.join("\n")).toContain("Remote terminal: off on this PC");
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("웹 «원격 터미널 끊기»(remote=off-by-web) → 채널을 모두 REMOTE_OFF 로 닫음 · 화면 멈춤 · 안내 한 줄 · 링크는 남긴다(poll 계속)", async () => {
    await ok("term", "new", "a", "--", "cat");
    const browser = await web();
    const answers: Array<Parameters<NonNullable<BridgeDeps["onAnswer"]>>[0]> = [];
    const run = start({ onAnswer: (a) => answers.push(a) });
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    channel.watch("a");
    const frame = await frameWhere(channel, "a", () => true, "first frame");
    fake.webOff();
    await until(() => run.printed.some((line) => line.includes("turned off from the web")), "off notice");
    // W07 — pc run 의 자동 업데이트가 «웹에서 끔»을 보고 미룬다.
    await until(() => answers.at(-1)?.remote === "off-by-web", "answer carries off-by-web");
    await until(() => channel.closedReason() !== undefined, "closed");
    expect(channel.closedReason()).toBe("REMOTE_OFF");
    const framesAtOff = fake.frames.length;
    await channel.input("a", frame.instance, "late\r");
    await sleep(1_500);
    expect(fake.frames.length).toBe(framesAtOff);
    expect((await screen("a")).includes("late")).toBe(false);
    const polls = fake.ops().filter((op) => op === "poll").length;
    await until(() => fake.ops().filter((op) => op === "poll").length > polls, "still polling");
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("★W07 r1 P0-2 — 웹에서 끈 뒤 api 재시작(링크 잊음) → 원격을 끈 채 offByWeb 을 실어 다시 연다 · 서버도 off-by-web · 이 다리의 «웹에서 끔»이 덮이지 않는다", async () => {
    await ok("term", "new", "a", "--", "cat");
    const answers: Array<Parameters<NonNullable<BridgeDeps["onAnswer"]>>[0]> = [];
    const run = start({ onAnswer: (a) => answers.push(a) });
    await until(() => fake.ops().includes("open"), "open");
    fake.webOff();
    await until(() => answers.at(-1)?.remote === "off-by-web", "off-by-web");
    fake.restart();
    await until(() => fake.ops().filter((op) => op === "open").length === 2, "reopened");
    const polls = fake.ops().filter((op) => op === "poll").length;
    await until(() => fake.ops().filter((op) => op === "poll").length > polls + 1, "polls after reopen");
    const opens = fake.calls.filter((call) => call.op === "open").map((call) => call.body as Record<string, unknown>);
    expect(opens[0]).not.toHaveProperty("offByWeb");
    expect(opens[1]).toMatchObject({ remoteEnabled: false, sessions: [], offByWeb: true });
    expect(answers.map((a) => a.remote).slice(answers.findIndex((a) => a.remote === "off-by-web"))).not.toContain("off-by-pc");
    expect(answers.at(-1)?.remote).toBe("off-by-web");
    expect(remoteLog().filter((r) => r.event === "remote_state").map((r) => r.remote)).toEqual(["off-by-web"]);
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("W07 — 옛 서버(offByWeb 모름 · 400 INVALID)면 그 칸만 빼고 지금처럼 다시 연다(원격은 끈 채)", async () => {
    await ok("term", "new", "a", "--", "cat");
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    fake.webOff();
    await until(() => run.printed.some((line) => line.includes("turned off from the web")), "off notice");
    fake.refuseFields = ["offByWeb"];
    fake.restart();
    await until(() => fake.ops().filter((op) => op === "open").length === 3 && fake.ops().filter((op) => op === "poll").length > 2, "reopened without the field");
    const opens = fake.calls.filter((call) => call.op === "open").map((call) => call.body as Record<string, unknown>);
    expect(opens[1]).toMatchObject({ remoteEnabled: false, offByWeb: true });
    expect(opens[2]).toMatchObject({ remoteEnabled: false, images: true });
    expect(opens[2]).not.toHaveProperty("offByWeb");
    expect(remoteLog().filter((r) => r.event === "remote_open_without_devices").map((r) => r.reason)).toEqual(["server refused the offByWeb field"]);
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("웹이 채널을 닫으면(channel-closed) 화면을 멈추고 그 채널의 명령은 실행하지 않는다", async () => {
    await ok("term", "new", "a", "--", "cat");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    channel.watch("a");
    const frame = await frameWhere(channel, "a", () => true, "first frame");
    fake.webClose(channel.id);
    await until(() => remoteLog().some((r) => r.event === "remote_channel" && r.by === "web"), "closed by web");
    await channel.input("a", frame.instance, "after-close\r");
    await until(() => remoteLog().some((r) => r.event === "remote_command_skipped" && r.why === "unknown-channel"), "skipped");
    expect((await screen("a")).includes("after-close")).toBe(false);
    run.stop.abort();
    await run.done;
  }, LONG);

  it("같은 PC 의 다른 다리가 열면(CLOSED REPLACED) → 끝(0) · close 보내지 않음 · 다시 열지 않음", async () => {
    await ok("term", "new", "a", "--", "cat");
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    fake.replace();
    const result = await run.done;
    expect(result.exitCode).toBe(0);
    expect(result.reason).toContain("REPLACED");
    expect(fake.ops()).not.toContain("close");
    expect(fake.ops().filter((op) => op === "open")).toHaveLength(1);
  }, LONG);

  /** 데몬 끝 기록 책(ended.json) — 없으면 빈 목록. */
  const endedBook = (): Array<Record<string, unknown>> => {
    const path = termPaths(rig.home).ended;
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { ended: Array<Record<string, unknown>> }).ended : [];
  };
  const instanceOf = async (name: string): Promise<string> =>
    ((await json("term", "ls")).data as { sessions: Array<{ name: string; instance: string }> }).sessions.find((s) => s.name === name)!.instance;
  const endedSent = (): Array<Record<string, unknown>> => fake.calls.flatMap((call) =>
    Array.isArray(call.body.ended) ? (call.body.ended as Array<Record<string, unknown>>).map((item) => ({ op: call.op, ...item })) : []);

  it("장부 끝 기록 — 스스로 끝남(exit 3)·웹 밖 kill 을 목록이 같아도 sessions 에 싣는다 · 5xx 면 책 그대로 다시 · 2xx 뒤 ended-ack 로 책이 빈다 · command 는 올리지 않는다", async () => {
    await ok("term", "new", "keep", "--", "cat");
    await ok("term", "new", "gone", "--", "cat");
    const run = start();
    try {
      await until(() => fake.ops().includes("open"), "open");
      const gone = await instanceOf("gone");
      fake.sessionsError = { status: 503, code: "UNAVAILABLE" };
      await ok("term", "new", "x", "--", "/bin/sh", "-c", "sleep 2; exit 3");
      // 끝 기록은 그 세션을 목록으로 받은 수신처의 것 — x 가 먼저 목록(503 이어도 보내기 전에 표시)에 오른 뒤 끝난다
      await until(() => fake.calls.some((call) => call.op === "sessions"
        && (call.body.sessions as Array<{ name: string }>).some((item) => item.name === "x")), "x listed");
      // instance 는 끝 기록 책에서 — ls 보다 먼저 끝날 수 있다
      await until(() => endedBook().some((r) => r.name === "x"), "x ended into the book");
      const x = endedBook().find((r) => r.name === "x")!.instance;
      await ok("term", "kill", "gone");
      await until(() => endedSent().filter((r) => r.instance === gone).length >= 2, "kept resending while the server answers 503");
      expect(endedBook().map((r) => r.instance).sort()).toEqual([gone, x].sort());   // 2xx 전에는 지우지 않는다
      fake.sessionsError = undefined;
      await until(() => endedBook().length === 0, "acked after 2xx");
      const sent = endedSent();
      expect(sent.find((r) => r.instance === x)).toEqual({ op: "sessions", instance: x, name: "x", kind: "user", endedAt: expect.any(String), reason: "exited", exitCode: 3 });
      expect(sent.find((r) => r.instance === gone)).toEqual({ op: "sessions", instance: gone, name: "gone", kind: "user", endedAt: expect.any(String), reason: "killed" });
      expect(sent.every((r) => !("command" in r))).toBe(true);
      // 다 받은 뒤에는 목록이 같으면 다시 보내지 않는다
      const calls = fake.calls.filter((call) => call.op === "sessions").length;
      await sleep(2500);
      expect(fake.calls.filter((call) => call.op === "sessions").length).toBe(calls);
      expect(remoteLog().some((r) => r.event === "remote_ended_acked" && (r.acked as number) >= 1)).toBe(true);
    } finally {
      // 단언이 실패해도 다리를 멈춘다 — 안 그러면 지운 HOME 에 다음 시험 내내 poll 을 남긴다
      run.stop.abort();
      await run.done;
    }
    expectLogPairs();
  }, LONG);

  /** 다리를 띄워 첫 open 이 끝날 때까지 — 멈추는 것은 부르는 쪽(finally). */
  async function opened(options: Parameters<typeof start>[0] = {}) {
    const before = fake.calls.filter((call) => call.op === "open").length;
    const run = start(options);
    await until(() => fake.calls.filter((call) => call.op === "open").length > before, "open");
    return run;
  }
  const stopped = async (run: ReturnType<typeof start>) => {
    run.stop.abort();
    await run.done;
  };

  it("장부 끝 기록 — 다리가 없던 사이 끝난 세션은 그 수신처의 다음 open 에 실린다(원격을 끈 채여도 · 목록은 안 싣는다) · 201 뒤 책이 빈다 · PC 연결 세션의 끝과 아무 서버도 못 본 세션의 끝은 올리지 않고 지운다", async () => {
    await ok("term", "new", "keep", "--", "cat");
    await pcBridgeSession();
    await ok("term", "new", "done", "--", "cat");
    const pc = await instanceOf("ainecto-pc");
    const done = await instanceOf("done");
    const first = await opened();   // 이 수신처가 done 을 목록으로 받는다
    await stopped(first);
    await ok("term", "kill", "done");
    await ok("term", "kill", "ainecto-pc");
    await ok("term", "new", "unseen", "--", "/bin/sh", "-c", "exit 0");   // 다리가 없을 때 생겼다 끝남 — 아무 서버도 못 봤다
    await until(() => endedBook().length === 3, "three ends in the book");
    expect(endedBook().find((r) => r.instance === done)?.to).toBe(accountKey(fake.endpoint, USER_ID));
    const calls = fake.calls.length;
    const run = await opened({ remoteEnabled: false });
    try {
      expect(fake.calls[calls]?.body).toMatchObject({ remoteEnabled: false, sessions: [],
        ended: [{ instance: done, name: "done", kind: "user", endedAt: expect.any(String), reason: "killed" }] });
      expect(endedSent().some((r) => r.instance === pc || r.name === "unseen")).toBe(false);
      await until(() => endedBook().length === 0, "all three gone after 201");
    } finally {
      await stopped(run);
    }
  }, LONG);

  it("리뷰 0.16.6 P0-2 — 끝 기록은 그 세션을 목록으로 받은 수신처에만: A 가 받은 세션이 A 를 닫은 뒤 끝나면, 다른 계정 B 의 open 에는 싣지도 ACK 하지도 않고 책에 남는다 · A 가 다시 열면 A 로 간다", async () => {
    await ok("term", "new", "keep", "--", "cat");
    await ok("term", "new", "project-a", "--", "/bin/sh", "-c", "sleep 600");
    const a = await instanceOf("project-a");
    await stopped(await opened());   // A = 기본 수신처
    await ok("term", "kill", "project-a");
    await until(() => endedBook().some((r) => r.instance === a), "ended into the book");
    const calls = fake.calls.length;
    const other = accountKey(fake.endpoint, "7c2d0f1e-0000-4000-8000-0000000000b2");
    const b = await opened({ remoteEnabled: false, destination: other });
    try {
      await sleep(1500);   // poll 몇 번 — B 가 아무것도 싣지 않는다
      expect(fake.calls.slice(calls).some((call) => Array.isArray(call.body.ended)), "B 에 끝 기록 0").toBe(false);
      expect(endedBook().map((r) => r.instance), "책에 남는다").toEqual([a]);
    } finally {
      await stopped(b);
    }
    const again = fake.calls.length;
    const back = await opened({ remoteEnabled: false });
    try {
      expect(fake.calls[again]?.body.ended).toEqual([expect.objectContaining({ instance: a, name: "project-a", reason: "killed" })]);
      await until(() => endedBook().length === 0, "A acked");
    } finally {
      await stopped(back);
    }
  }, LONG);

  it("리뷰 0.16.6 P1-1 — 끝 기록이 본문 상한을 넘으면 413 의 maxBytes 로 나눠 보낸다: 첫 open 은 들어가는 만큼 · 원격 켜짐이면 이어서 sessions 로 · 받은 묶음만 ACK · 모든 본문이 상한 안", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const paths = termPaths(rig.home);
    const env = Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
    const names = Array.from({ length: 24 }, (_, i) => `bulk-${String(i).padStart(2, "0")}`);
    for (const name of names) await termRequest(paths, { op: "new", name, cwd: rig.home, command: ["cat"], env, kind: "user" }, { start: false });
    await stopped(await opened());   // 이 수신처가 24개를 목록으로 받는다
    for (const name of names) await termRequest(paths, { op: "kill", name }, { start: false });
    await until(() => endedBook().length === 24, "24 ends");
    fake.bodyMaxBytes = 2500;
    const calls = fake.calls.length;
    const run = await opened();
    try {
      await until(() => endedBook().length === 0, "all acked in pieces");
      const sent = fake.calls.slice(calls);
      const tooLarge = sent.filter((call) => Buffer.byteLength(call.raw, "utf8") > 2500);
      expect(tooLarge.map((call) => call.op), "상한을 넘은 것은 상한을 모르던 첫 open 하나").toEqual(["open"]);
      const carried = sent.filter((call) => Buffer.byteLength(call.raw, "utf8") <= 2500 && Array.isArray(call.body.ended));
      expect(carried.length, "여러 묶음").toBeGreaterThan(1);
      const instances = carried.flatMap((call) => (call.body.ended as Array<{ name: string }>).map((r) => r.name));
      expect([...new Set(instances)].sort()).toEqual(names);
      expect(remoteLog().some((r) => r.event === "remote_body_limit" && r.op === "open" && r.maxBytes === 2500)).toBe(true);
    } finally {
      await stopped(run);
    }
  }, LONG);

  it("U6 경우 1 — 바깥만 갈림(넘기기 0.16.7 → 0.16.8 · holder·PTY 그대로): 화면 루프는 지우지 않고 같은 채널·같은 uuid 로 다시 watch · 화면·입력이 이어진다", async () => {
    // 다리는 이 시험 프로세스 안에서 돈다 — 바깥은 진짜 CLI 로 띄우고 넘긴다(다리가 띄우면 vitest 를 띄운다).
    expect((await startOuterAt("0.16.7")).status).toBe("ready");
    await ok("term", "new", "a", "--", "cat");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    channel.watch("a");
    const first = await frameWhere(channel, "a", () => true, "first frame of a");
    const watching = () => remoteLog().filter((r) => r.event === "remote_watching").length;
    const before = watching();
    const holders = holderPids();
    const [oldOuter] = daemonPids();

    expect((await startOuterAt("0.16.8")).status).toBe("ready");
    await until(() => !daemonPids().includes(oldOuter as number), "old outer ended");
    await until(() => remoteLog().some((r) => r.event === "remote_viewer_reconnect" && r.channelId === channel.id && r.session === "a"), "viewer reconnects");
    expect(holderPids()).toEqual(holders);

    const marker = `AFTER-${randomUUID()}`;
    await channel.input("a", first.instance, `${marker}\r`);
    const shown = await frameWhere(channel, "a", (frame) => lines(frame.text).includes(marker), "a shows the marker after the handover");
    expect(shown.instance).toBe(first.instance);
    expect(channel.closedReason()).toBeUndefined();
    // ★화면 루프가 지워졌다가 poll 의 보기 목록으로 다시 만들어지지 않았다(그러면 remote_watching 이 다시 찍힌다).
    expect(watching()).toBe(before);
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("U6 규칙 2 — 답하는 데몬이 없으면(바깥·holder 둘 다 끝) «세션 0개»를 올리지 않는다 · 직전 목록 그대로", async () => {
    await ok("term", "new", "a", "--", "cat");
    const run = start();
    await until(() => fake.listedNames().includes("a"), "a listed");
    const uploads = () => fake.calls.filter((call) => call.op === "sessions" || call.op === "open");
    for (const pid of [...daemonPids(), ...holderPids()]) process.kill(pid, "SIGKILL");
    await until(() => daemonPids().length + holderPids().length === 0, "daemons gone");
    const polls = fake.ops().filter((op) => op === "poll").length;
    // poll 이 돌아올 때마다 목록을 견준다(붙잡기 1초) — 세 번 견줄 동안.
    await until(() => fake.ops().filter((op) => op === "poll").length >= polls + 3, "three more polls");
    expect(uploads().filter((call) => Array.isArray(call.body.sessions) && call.body.sessions.length === 0)).toEqual([]);
    expect(fake.listedNames()).toEqual(["a"]);
    run.stop.abort();
    await run.done;
  }, LONG);

  it("U6 규칙 3 — 웹 만들기의 결과를 모르면(데몬이 답하기 전에 끊음) 거절로 답하지 않는다 · 세션 폴더를 지우지 않는다 · 채널은 닫지 않고 실행 확인 지점을 넘긴다(0.21.6)", async () => {
    await ok("term", "new", "base", "--", "cat");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const channel = await browser.connect();
    // 공용 주소를 «요청을 읽고 답 없이 끊는» 상대로 바꾼다 — 보낸 요청의 결과를 모른다(TERM_DAEMON_GONE).
    const paths = termPaths(rig.home);
    const real = readlinkSync(paths.socket);
    const silent = createServer((socket) => socket.once("data", () => socket.destroy()));
    await new Promise<void>((resolve) => silent.listen(join(paths.dir, "silent.sock"), resolve));
    const point = (target: string): void => {
      symlinkSync(target, `${paths.socket}.t`);
      renameSync(`${paths.socket}.t`, paths.socket);
    };
    point("silent.sock");
    try {
      const made = await channel.create({ name: "made" });
      await until(() => remoteLog().some((r) => r.event === "remote_command_result" && r.type === "create"), "create result");
      const results = remoteLog().filter((r) => r.event === "remote_command_result" && r.type === "create");
      expect(results).toEqual([expect.objectContaining({ ok: false, code: "TERM_DAEMON_GONE", executedThrough: results[0]!.n })]);
      expect(await channel.answer(made), "결과를 모르면 답하지 않는다(웹은 답 기한으로 «결과 미확정»)").toBeUndefined();
      expect(channel.closedReason(), "명령 하나의 실패로 채널을 닫지 않는다").toBeUndefined();
      expect(existsSync(join(rig.home, "app", "sessions", made.opId))).toBe(true);
    } finally {
      point(real);
      await new Promise((resolve) => silent.close(resolve));
    }
    run.stop.abort();
    await run.done;
  }, LONG);

  it("PC 연결 세션 이름 — 웹이 그 이름으로 만들지 못한다(PC 연결이 못 뜨게 되므로) · 이름만 같은 사용자 셸(옛 줄·pc run 아님)은 목록에 오르고 입력도 간다", async () => {
    const browser = await web();
    await ok("term", "new", "base", "--", "cat");
    const run = start();
    try {
      await until(() => fake.ops().includes("open"), "open");
      const channel = await browser.connect();
      const taken = await channel.create({ name: "ainecto-pc" });
      await until(async () => (await channel.answer(taken)) !== undefined, "answer");
      expect((await channel.answer(taken))?.outer).toMatchObject({ ok: false, code: "TERM_NO_SESSION" });
      expect((await sessions()).some((s) => s.name === "ainecto-pc")).toBe(false);
      await ok("term", "new", "ainecto-pc", "--", "cat");
      await until(() => fake.listedNames().includes("ainecto-pc"), "a user shell named ainecto-pc is listed");
      channel.watch("ainecto-pc");
      const frame = await frameWhere(channel, "ainecto-pc", () => true, "frame");
      await channel.input("ainecto-pc", frame.instance, "typed-into-it\r");
      await frameWhere(channel, "ainecto-pc", (f) => lines(f.text).includes("typed-into-it"), "input reached it");
    } finally {
      run.stop.abort();
      await run.done;
    }
  }, LONG);

  it("api 재시작(poll 404 REMOTE_NOT_FOUND) → 같은 PC 로 다시 open(목록 포함) · 옛 채널은 버린다(새 hello 로만) · 새 채널 화면이 새 링크로", async () => {
    await ok("term", "new", "a", "--", "cat");
    const browser = await web();
    const run = start();
    await until(() => fake.ops().includes("open"), "open");
    const old = await browser.connect();
    old.watch("a");
    const frame = await frameWhere(old, "a", () => true, "first frame");
    const first = fake.linkId;
    fake.restart();
    await until(() => fake.ops().filter((op) => op === "open").length === 2, "reopened");
    expect(fake.linkId).not.toBe(first);
    expect(fake.listedNames()).toEqual(["a"]);
    await old.input("a", frame.instance, "on-the-old-channel\r");
    await until(() => remoteLog().some((r) => r.event === "remote_command_skipped" && r.why === "unknown-channel"), "old channel ignored");
    const channel = await browser.connect();
    channel.watch("a");
    const now = await frameWhere(channel, "a", () => true, "new channel frame");
    await channel.input("a", now.instance, "after\r");
    await frameWhere(channel, "a", (f) => lines(f.text).includes("after"), "frame on the new link");
    expect(fake.frames.filter((f) => f.channelId === channel.id).every((f) => f.linkId === fake.linkId)).toBe(true);
    expect(remoteLog().filter((r) => r.event === "remote_reopened")).toEqual([
      expect.objectContaining({ reason: "REMOTE_NOT_FOUND", previousLinkId: first, linkId: fake.linkId, channelsDropped: 1 })]);
    expect((await screen("a")).includes("on-the-old-channel")).toBe(false);
    run.stop.abort();
    await run.done;
    expectLogPairs();
  }, LONG);

  it("새 CLI 가 아직 옛 서버를 만나면(open 400 INVALID) — 능력 표시(images) 없이 한 번 더 · 그래도 거절이면 «서버가 아직 새 판이 아님» 사유로 끝(1)", async () => {
    fake.openError = { status: 400, code: "INVALID" };
    const run = start();
    const result = await run.done;
    expect(result.exitCode).toBe(1);
    expect(result.reason).toContain("not on the new version yet");
    expect(fake.ops()).toEqual(["open", "open"]);
    expect(fake.calls[1]?.body).not.toHaveProperty("images");
  }, LONG);

  it("새 CLI(devices:true)가 직전 서버(devices 는 알고 images 만 모름)를 만나면 — images 만 빼고 한 번 더 · devices 는 그대로(기기 관리 유지)", async () => {
    await ok("term", "new", "a", "--", "cat");
    fake.refuseFields = ["images"];
    const run = start({ pairRelay: () => { throw new Error("no pair relay in this test"); } });
    await until(() => fake.ops().filter((op) => op === "open").length === 2 && fake.ops().includes("poll"), "second open and poll");
    const opens = fake.calls.filter((call) => call.op === "open").map((call) => call.body as Record<string, unknown>);
    expect(opens).toHaveLength(2);
    expect(opens[0]).toMatchObject({ devices: true, images: true });
    expect(opens[1]).toMatchObject({ devices: true });
    expect(opens[1]).not.toHaveProperty("images");
    expect(remoteLog().filter((r) => r.event === "remote_open_without_devices").map((r) => r.reason))
      .toEqual(["server refused the images field"]);
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("새 CLI(devices:true)가 그 전 서버(devices·images 둘 다 모름)를 만나면 — images 빼고 · 그래도 거절이면 devices 도 빼고 · 기존 터미널은 열린다", async () => {
    await ok("term", "new", "a", "--", "cat");
    fake.refuseFields = ["devices", "images"];
    const run = start({ pairRelay: () => { throw new Error("no pair relay in this test"); } });
    await until(() => fake.ops().filter((op) => op === "open").length === 3 && fake.ops().includes("poll"), "third open and poll");
    const opens = fake.calls.filter((call) => call.op === "open").map((call) => call.body as Record<string, unknown>);
    expect(opens).toHaveLength(3);
    expect(opens[0]).toMatchObject({ devices: true, images: true });
    expect(opens[1]).toMatchObject({ devices: true });
    expect(opens[1]).not.toHaveProperty("images");
    expect(opens[2]).not.toHaveProperty("devices");
    expect(opens[2]).not.toHaveProperty("images");
    expect(remoteLog().filter((r) => r.event === "remote_open_without_devices").map((r) => r.reason))
      .toEqual(["server refused the images field", "server refused the devices field"]);
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  it("이미지 붙여넣기 표시(계약 §2) — 기기 관리가 없어도 open 에 images:true · 옛 서버(400 INVALID)면 images 를 빼고 한 번 더", async () => {
    fake.refuseFields = ["images"];
    const run = start({ trust: false });
    await until(() => fake.ops().filter((op) => op === "open").length === 2 && fake.ops().includes("poll"), "second open and poll");
    const opens = fake.calls.filter((call) => call.op === "open").map((call) => call.body as Record<string, unknown>);
    expect(opens[0]).toMatchObject({ images: true });
    expect(opens[0]).not.toHaveProperty("devices");
    expect(opens[1]).not.toHaveProperty("images");
    run.stop.abort();
    expect((await run.done).exitCode).toBe(0);
  }, LONG);

  describe("이미지 붙여넣기(계약 §1·§4) — 봉인 image → PC 에 저장 → 봉인 답 result.path", () => {
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);
    const images = (): string => termPaths(rig.home).images;

    async function sent(channel: WebChannel, crud: Crud): Promise<{ outer: Record<string, unknown>; sealed: Record<string, unknown> }> {
      await until(async () => (await channel.answer(crud)) !== undefined, "image answer");
      return (await channel.answer(crud))!;
    }

    it("저장 성공 — <opId>.png 0600 · 답 {kind:image, session, ok, result.path} · 로그는 bytes·mime 만(경로 없음) · 다리 시작 때 24시간 지난 파일 정리", async () => {
      mkdirSync(images(), { recursive: true, mode: 0o700 });
      const stalePath = join(images(), `${randomUUID()}.png`);
      writeFileSync(stalePath, PNG);
      const stale = new Date(Date.now() - IMAGE_KEEP_MS - 60_000);
      utimesSync(stalePath, stale, stale);
      await ok("term", "new", "a", "--", "cat");
      const browser = await web();
      const run = start();
      await until(() => fake.ops().includes("open"), "open");
      expect(existsSync(stalePath)).toBe(false);
      expect(remoteLog()).toContainEqual(expect.objectContaining({ event: "remote_images_pruned", removed: 1, failed: 0 }));
      const channel = await browser.connect();
      channel.watch("a");
      const { instance } = await frameWhere(channel, "a", () => true, "frame of a");
      const crud = await channel.image("a", instance, "image/png", PNG);
      const answered = await sent(channel, crud);
      const path = join(images(), `${crud.opId}.png`);
      expect(answered.outer).toMatchObject({ ok: true });
      expect(answered.sealed).toEqual({ opId: crud.opId, kind: "image", session: "a", ok: true, result: { path } });
      expect(readFileSync(path)).toEqual(PNG);
      if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(remoteLog()).toContainEqual(expect.objectContaining({ event: "remote_command", type: "image", session: "a", opId: crud.opId,
        bytes: PNG.length, mime: "image/png" }));
      expect(remoteLog()).toContainEqual(expect.objectContaining({ event: "remote_command_result", type: "image", ok: true }));
      expect(readFileSync(termPaths(rig.home).remoteLog, "utf8")).not.toContain(path);
      run.stop.abort();
      await run.done;
      expectLogPairs();
    }, LONG);

    it("이미지는 입력 줄 밖 번호(2^32−1) — 앞뒤 입력 n=1,2 는 그대로 실행 · 실행 확인 지점은 이미지로 오르지 않는다 · 재생은 로그 1줄 후 버림(답·파일 없음) · 채널은 계속", async () => {
      await ok("term", "new", "a", "--", "cat");
      const browser = await web();
      const run = start();
      await until(() => fake.ops().includes("open"), "open");
      const channel = await browser.connect();
      channel.watch("a");
      const { instance } = await frameWhere(channel, "a", () => true, "frame of a");
      await channel.input("a", instance, "one\r");
      await frameWhere(channel, "a", (frame) => frame.executedThrough === 1 && frame.text.includes("one"), "input 1 ran");
      const crud = await channel.image("a", instance, "image/png", PNG);
      expect(crud.sealed.n).toBe(2 ** 32 - 1);
      const answered = await sent(channel, crud);
      expect(answered.sealed).toEqual({ opId: crud.opId, kind: "image", session: "a", ok: true, result: { path: join(images(), `${crud.opId}.png`) } });
      const replay = randomUUID();
      channel.push(crud.sealed, replay);
      await until(() => remoteLog().some((r) => r.event === "remote_command_skipped" && r.why === "image-number" && r.n === 2 ** 32 - 1),
        "replayed image skipped");
      await channel.input("a", instance, "two\r");
      await frameWhere(channel, "a", (frame) => frame.executedThrough === 2 && frame.text.includes("two"), "input 2 ran");
      expect(fake.answerFor(replay)).toBeUndefined();
      expect(readdirSync(images())).toEqual([`${crud.opId}.png`]);
      expect(Math.max(...(await channel.frames()).map((frame) => frame.executedThrough))).toBe(2);
      const imageResult = remoteLog().find((r) => r.event === "remote_command_result" && r.type === "image");
      expect(imageResult).toMatchObject({ ok: true });
      expect(imageResult).not.toHaveProperty("executedThrough");
      expect(channel.closedReason()).toBeUndefined();
      run.stop.abort();
      await run.done;
      expectLogPairs();
    }, LONG);

    it.skipIf(process.platform === "win32")("다리 시작 때 정리도 저장과 같은 폴더 검사 — images 가 링크면 정리하지 않는다(링크 너머 파일 그대로 · 한 줄 남기고 다리는 연다)", async () => {
      const target = join(rig.home, "elsewhere");
      mkdirSync(target, { recursive: true });
      const victim = join(target, `${randomUUID()}.png`);
      writeFileSync(victim, PNG);
      const stale = new Date(Date.now() - IMAGE_KEEP_MS - 60_000);
      utimesSync(victim, stale, stale);
      mkdirSync(termPaths(rig.home).dir, { recursive: true, mode: 0o700 });
      symlinkSync(target, images());
      const run = start();
      await until(() => fake.ops().includes("poll"), "poll");
      expect(existsSync(victim)).toBe(true);
      expect(remoteLog()).toContainEqual(expect.objectContaining({ event: "remote_images_pruned", when: "start", removed: 0, failed: 1 }));
      run.stop.abort();
      expect((await run.done).exitCode).toBe(0);
    }, LONG);

    it("거절 답 — magic 틀림·mime 없음·d 형식 오류 TERM_BAD_REQUEST · 모르는 세션·instance 불일치·PC 연결 세션 TERM_NO_SESSION · 파일 없음 · 채널은 계속", async () => {
      await ok("term", "new", "a", "--", "cat");
      await pcBridgeSession();   // PC 연결 세션(종류 pc-bridge — 0.16.8 합본: holder 는 종류 없는 PC 연결을 거절)
      const browser = await web();
      const run = start();
      await until(() => fake.ops().includes("open"), "open");
      const channel = await browser.connect();
      channel.watch("a");
      const { instance } = await frameWhere(channel, "a", () => true, "frame of a");
      const cases: Array<[Crud, string]> = [
        [await channel.image("a", instance, "image/jpeg", PNG), "TERM_BAD_REQUEST"],
        [await channel.image("nope", instance, "image/png", PNG), "TERM_NO_SESSION"],
        [await channel.image("a", randomUUID(), "image/png", PNG), "TERM_NO_SESSION"],
        [await channel.image("ainecto-pc", instance, "image/png", PNG), "TERM_NO_SESSION"],
        // 봉인은 맞고 이미지 내용만 틀림 — 채널은 닫지 않고 그 요청만 거절(mime 없음 · d 가 base64 아님 · d 없음)
        [await channel.imageFields("a", instance, { d: PNG.toString("base64") }), "TERM_BAD_REQUEST"],
        [await channel.imageFields("a", instance, { mime: "image/png", d: "!!not base64!!" }), "TERM_BAD_REQUEST"],
        [await channel.imageFields("a", instance, { mime: "image/png" }), "TERM_BAD_REQUEST"],
      ];
      for (const [crud, code] of cases) {
        const answered = await sent(channel, crud);
        expect(answered.outer).toMatchObject({ ok: false, code });
        expect(answered.sealed).toMatchObject({ opId: crud.opId, kind: "image", ok: false, result: {} });
        expect(String(answered.sealed.detail)).toMatch(new RegExp(`^${code}: `));
      }
      expect(existsSync(images()) ? readdirSync(images()) : []).toEqual([]);
      expect(channel.closedReason()).toBeUndefined();
      run.stop.abort();
      await run.done;
      expectLogPairs();
    }, LONG);

    it("방금 끝난 세션 — 다리의 마지막 목록에 남아 있어도 저장 직전 데몬에 다시 물어 TERM_NO_SESSION(파일 없음)", async () => {
      await ok("term", "new", "a", "--", "cat");
      const browser = await web();
      const run = start();
      await until(() => fake.ops().includes("poll"), "poll");
      const channel = await browser.connect();
      channel.watch("a");
      const { instance } = await frameWhere(channel, "a", () => true, "frame of a");
      // 목록 올리기를 붙잡는다 — 그 뒤 목록 알림은 줄을 서서 다리의 마지막 목록이 «a 있음» 그대로 남는다
      fake.hangSessions = 1;
      const before = fake.ops().filter((op) => op === "sessions").length;
      await ok("term", "new", "b", "--", "cat");
      await until(() => fake.ops().filter((op) => op === "sessions").length > before, "held sessions upload");
      await ok("term", "kill", "a");
      const crud = await channel.image("a", instance, "image/png", PNG);
      const answered = await sent(channel, crud);
      expect(answered.outer).toMatchObject({ ok: false, code: "TERM_NO_SESSION" });
      expect(existsSync(images()) ? readdirSync(images()) : []).toEqual([]);
      run.stop.abort();
      await run.done;
    }, LONG);

    it("원격 꺼짐(웹 끊기) — 채널이 REMOTE_OFF 로 닫혀 그 뒤 image 는 실행하지 않는다(파일 없음)", async () => {
      await ok("term", "new", "a", "--", "cat");
      const browser = await web();
      const run = start();
      await until(() => fake.ops().includes("open"), "open");
      const channel = await browser.connect();
      channel.watch("a");
      const { instance } = await frameWhere(channel, "a", () => true, "frame of a");
      fake.webOff();
      await until(() => channel.closedReason() === "REMOTE_OFF", "channel closed by remote off");
      await channel.image("a", instance, "image/png", PNG);
      await until(() => remoteLog().some((r) => r.event === "remote_command_skipped" && r.why === "unknown-channel"), "image skipped");
      expect(existsSync(images()) ? readdirSync(images()) : []).toEqual([]);
      run.stop.abort();
      await run.done;
    }, LONG);
  });

  it("poll 기한 초과 → 기한 줄 남기고 같은 링크로 다시 poll · poll 401(로그인 거절) → 끝(1)", async () => {
    await ok("term", "new", "a", "--", "cat");
    fake.hangPolls = 1;
    const run = start();
    const deadline = Date.now() + 1_000 + CALL_TIMEOUT_MS + RETRY_MIN_MS * 2 + 5_000;
    while (fake.ops().filter((op) => op === "poll").length < 2) {
      if (Date.now() > deadline) throw new Error("no second poll");
      await sleep(100);
    }
    expect(remoteLog().some((r) => r.event === "remote_call_response" && r.op === "poll" && r.error === "TimeoutError")).toBe(true);
    fake.pollError = { status: 401, code: "UNAUTHORIZED" };
    const result = await run.done;
    expect(result.exitCode).toBe(1);
    expect(result.reason).toContain("401");
    expect(fake.ops().filter((op) => op === "open")).toHaveLength(1);
  }, LONG);

  /** device 명령 하나를 보내고 봉인 답의 본문을 기다린다. */
  async function ask(channel: WebChannel, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const crud = await channel.device(body);
    await until(async () => (await channel.answer(crud)) !== undefined, `device ${String(body.action)} answer`);
    const answered = await channel.answer(crud);
    expect(answered?.sealed).toMatchObject({ opId: crud.opId, kind: "device", ok: true });
    return answered!.sealed.result as Record<string, unknown>;
  }

  it("새 기기 허용(approve-new-device) — pair-request → B1 이 물어 같은 숫자 → B1 허용 + 새 기기 [같아요] 서명 → 핀 · 목록 · 지우기는 그 키 채널만 닫고 그 키의 hello 는 거절", async () => {
    await ok("term", "new", "a", "--", "cat");
    const b1 = await web({ name: "Chrome · macOS" });
    // 새 기기 N — 진짜 암호. 중계는 기억 안 대역(서버 pair 중계는 api 시험이 본다).
    const nKey = await generateSigningJwk();
    const nPub = publicRawFromJwk(nKey);
    const nB = randomBytes(32);
    const device: { commit?: Uint8Array; transcript?: Uint8Array; pcPub?: Uint8Array; clicked: boolean; doneVerified: boolean; aborts: string[] } = {
      clicked: false, doneVerified: false, aborts: [],
    };
    const relay: RequestRelay = {
      async refuse(reason) {
        device.aborts.push(`refused:${reason}`);
      },
      async offer(commit) {
        device.commit = commit;
        return { keyId: await browserKeyIdOf(nPub), publicRaw: nPub, nB, name: "Safari · iPhone", attemptId: "attempt-1" };
      },
      async reveal(pcPub, nP) {
        await assertCommitment(device.commit!, pcPub, nP);
        device.pcPub = pcPub;
        device.transcript = await pairTranscript({ userId: USER_ID, pcId: PC_ID, pcPublicRaw: pcPub, browserPublicRaw: nPub, nP, nB });
      },
      async deviceConsent() {
        await until(() => device.clicked, "device click");
        return await signBytes(await importSigningKey(nKey), pairApproveInput(device.transcript!));
      },
      async done(signature) {
        device.doneVerified = await verifyBytes(publicJwkFromRaw(device.pcPub!), signature, pairDoneInput(device.transcript!));
      },
      async abort(reason) {
        device.aborts.push(reason);
      },
    };
    const run = start({ pairRelay: () => relay });
    await until(() => fake.ops().includes("open"), "open");
    expect(fake.calls.find((call) => call.op === "open")?.body).toMatchObject({ devices: true });
    const channel = await b1.connect();
    expect(await ask(channel, { action: "pending" })).toEqual({ request: null });

    fake.push({ type: "pair-request", requestId: randomUUID() });
    let request: Record<string, unknown> | null = null;
    await until(async () => {
      request = (await ask(channel, { action: "pending" })).request as Record<string, unknown> | null;
      return request !== null;
    }, "pending request");
    const shown = request as unknown as { T: string; code: string; name: string };
    expect(shown.name).toBe("Safari · iPhone");
    expect(shown.code).toBe((await pairCodes(device.transcript!)).a);
    expect(await ask(channel, { action: "approve", T: shown.T, accept: true })).toEqual({ result: "recorded" });
    await sleep(200);
    const nKeyId = await browserKeyIdOf(nPub);
    // 새 기기가 [같아요]를 누르기 전엔 핀 0
    expect((await loadPcKeys(keysPath())).accounts[accountKey(fake.endpoint, USER_ID)]?.browsers.map((b) => b.keyId)).not.toContain(nKeyId);
    device.clicked = true;
    await until(() => device.doneVerified, "device got done");
    expect((await loadPcKeys(keysPath())).accounts[accountKey(fake.endpoint, USER_ID)]?.browsers.map((b) => b.keyId)).toContain(nKeyId);
    expect(device.aborts).toEqual([]);

    const listed = (await ask(channel, { action: "list" })).devices as Array<{ keyId: string; current: boolean }>;
    expect(listed.map((d) => d.keyId).sort()).toEqual([b1.browser.keyId, nKeyId].sort());
    expect(listed.find((d) => d.keyId === b1.browser.keyId)?.current).toBe(true);

    // 지우기 — 다른 브라우저 b2 의 채널만 닫히고 B1 은 계속 · b2 의 다음 hello 는 거절
    const b2 = await web({ name: "Firefox · Linux" });
    const other = await b2.connect();
    expect(await ask(channel, { action: "remove", keyId: b2.browser.keyId })).toEqual({ removed: true });
    await until(() => other.closedReason() === "PAIRING_REQUIRED", "b2 channel closed");
    expect(channel.closedReason()).toBeUndefined();
    expect(((await ask(channel, { action: "list" })).devices as Array<{ keyId: string }>).map((d) => d.keyId)).not.toContain(b2.browser.keyId);
    const again = await b2.hello();
    expect(again).toMatchObject({ refused: "PAIRING_REQUIRED" });
    run.stop.abort();
    await run.done;
    expectLogPairs();
  }, LONG);

  it("CLI — term remote 는 이제 PC 연결 안내(MOVED, 종료 1)", async () => {
    const run = await cli("term", "remote", "x");
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("ainecto remote on");
    expect(await ok("--help")).not.toContain("ainecto term remote");
    expect((await termRequest(termPaths(rig.home), { op: "ls" }, { start: false })).daemon).toBe(false);
  }, LONG);
});

function base64Size(text: string): number {
  return 4 * Math.ceil(Buffer.byteLength(text, "utf8") / 3);
}

function cursorSize(): number {
  return JSON.stringify({ cursor: { row: 2 ** 32 - 1, col: 2 ** 32 - 1 } }).length;
}
