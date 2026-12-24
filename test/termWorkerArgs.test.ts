import { Writable } from "node:stream";
import { executeTermCommand } from "../src/adapters/cli/termCommand";
import { newCommandKind, parseMailCommand, permissionNote, splitArgs } from "../src/adapters/cli/termWorkerArgs";
import { TermError } from "../src/core/term/errors";
import { renderTermRules, TERM_RULES_VERSION } from "../src/core/term/termRules";

/** 07 CLI 계약(term 우편함 07c · 설계 «3.1~3.3») — 엄격한 파싱(중복·값 누락·허용 밖 옵션·우편 명령의 -- 뒤 자료 거절). 데몬 없음. */
const M = "515b0d28-c37b-4719-b5ff-58b37ec42b6f";
const T = "55309d5a-e24c-4f99-b012-521f252dccde";
const A = "fc2482af-932b-491e-9952-11ea63906744";
const NEW_FLAGS = { cwd: "string", project: "string", "no-rules": "boolean", parent: "string", task: "string", after: "string", "keep-open": "boolean", worktree: "boolean",
  "base-branch": "string", model: "string", effort: "string", permission: "string" } as const;
const kind = (argv: string[]) => newCommandKind(splitArgs(argv, NEW_FLAGS));
const code = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof TermError ? error.code : String(error);
  }
  return "no error";
};

describe("term new — 일반·표준 총괄·작업자 분기", () => {
  it("표준 도구 한 단어만 총괄 후보 · --no-rules·자유 인자·셸은 일반(원본 그대로)", () => {
    expect(kind(["lead", "--", "agy"])).toEqual({ kind: "plain", command: ["agy"], tool: "agy" });
    expect(kind(["lead", "--no-rules", "--", "claude"])).toEqual({ kind: "plain", command: ["claude"] });
    expect(kind(["lead", "--no-rules", "--", "codex", "resume", A])).toEqual({ kind: "plain", command: ["codex", "resume", A] });
    expect(kind(["lead", "--", "/usr/local/bin/codex"])).toEqual({ kind: "plain", command: ["/usr/local/bin/codex"] });
    expect(kind(["lead"])).toEqual({ kind: "plain", command: null });
  });

  it("지정 Claude 재개(총괄 웹·resume «4.1» 4) — 정확히 claude --resume <소문자 전체 UUID> 만 · 아는 옵션만 쓴 도구 명령은 우편 준비를 붙일 일반 세션 · 나머지 모양은 원래 명령 그대로", () => {
    expect(kind(["lead", "--", "claude", "--resume", A])).toEqual({ kind: "plain", command: ["claude", "--resume", A], tool: "claude", resume: A });
    expect(kind(["lead", "--cwd", "/x", "--project", T, "--", "claude", "--resume", A]))
      .toEqual({ kind: "plain", command: ["claude", "--resume", A], tool: "claude", resume: A });
    for (const command of [["claude", "--resume"], ["claude", "-r", A], ["claude", "--continue"], ["claude", "--resume", A, "--model", "opus"], ["codex", "resume", A],
      ["codex", "resume", "--sandbox", "workspace-write", "--ask-for-approval", "on-request", A], ["agy", "--resume", A]]) {
      expect(kind(["lead", "--", ...command])).toEqual({ kind: "plain", command, tool: command[0], options: command.slice(1) });
    }
    for (const command of [
      ["claude", "--resume", A.toUpperCase()],
      ["claude", "--resume", ` ${A}`],
      ["claude", "--resume", A.slice(0, 8)],
      ["claude", `--resume=${A}`],
      ["claude", "--resume", A, "--system-prompt-snapshot", "off"],
      ["/usr/local/bin/claude", "--resume", A],
      ["codex", "exec", "일"],
      ["claude", "이거 고쳐 줘"],
    ]) {
      expect(kind(["lead", "--", ...command])).toEqual({ kind: "plain", command });
    }
    // --no-rules 는 구분자 앞에서 재개도 원래 명령 그대로.
    expect(kind(["lead", "--no-rules", "--", "claude", "--resume", A])).toEqual({ kind: "plain", command: ["claude", "--resume", A] });
  });

  it("--parent·--task·--after 중 하나라도 있으면 작업자 — 전체 UUID(대문자는 소문자로)·도구 한 단어 필수", () => {
    expect(kind(["audit", "--parent", M.toUpperCase(), "--task", T, "--", "codex"])).toEqual({ kind: "worker", parent: M, task: T, tool: "codex" });
    expect(kind(["audit", "--parent", M, "--task", T, "--after", A, "--", "agy"])).toEqual({ kind: "worker", parent: M, task: T, after: A, tool: "agy" });
    expect(kind(["audit", "--parent", M, "--task", T, "--keep-open", "--", "codex"])).toEqual({ kind: "worker", parent: M, task: T, keepOpen: true, tool: "codex" });
    expect(kind(["audit", "--parent", M, "--task", T, "--model", "gpt-6.2-sol", "--effort", "high", "--", "codex"]))
      .toEqual({ kind: "worker", parent: M, task: T, model: "gpt-6.2-sol", effort: "high", tool: "codex" });
    // 권한 — 웹의 방식 이름 그대로. 적지 않으면 칸이 없다(기본은 newWorker 가 «모두 허용»으로 정한다).
    expect(kind(["audit", "--parent", M, "--task", T, "--permission", "mine", "--", "agy"])).toEqual({ kind: "worker", parent: M, task: T, permission: "mine", tool: "agy" });
    expect(kind(["audit", "--parent", M, "--task", T, "--permission", "readOnly", "--", "codex"])).toMatchObject({ permission: "readOnly" });
    // 새 작업 폴더의 작업자는 저절로 닫지 않는다.
    expect(kind(["audit", "--parent", M, "--task", T, "--worktree", "--", "codex"])).toEqual({ kind: "worker", parent: M, task: T, keepOpen: true, worktree: {}, tool: "codex" });
    expect(kind(["audit", "--parent", M, "--task", T, "--worktree", "--base-branch", "main", "--", "codex"])).toMatchObject({ worktree: { base: "main" } });
  });

  it("바란 권한과 다르게 열렸으면 까닭을 한 줄로 — 옛 서비스 · 옵션을 모르는 agy · 같으면 아무 말도 하지 않는다", () => {
    expect(permissionNote("codex", "fullAccess", "fullAccess")).toBe("");
    expect(permissionNote("codex", "mine", undefined)).toBe("");
    expect(permissionNote("codex", "fullAccess", undefined)).toMatch(/^\nStarted with codex's own permission settings, not full access: the running term service is older\./);
    expect(permissionNote("agy", "bypassPermissions", "mine")).toMatch(/not full access: this agy does not list --dangerously-skip-permissions in its help\.$/);
  });

  it("작업자 거절 — 부모·작업 누락·짧은 UUID·도구 밖·추가 인자·--no-rules·중복 옵션", () => {
    for (const argv of [
      ["audit", "--task", T, "--", "codex"],
      ["audit", "--parent", M, "--", "codex"],
      ["audit", "--after", A, "--", "codex"],
      ["audit", "--keep-open", "--", "codex"],
      ["audit", "--model", "m", "--", "codex"],
      ["audit", "--parent", M, "--task", T, "--effort", "high", "--", "codex"],
      ["audit", "--worktree", "--", "codex"],
      ["audit", "--permission", "mine", "--", "codex"],
      ["audit", "--parent", M, "--task", T, "--permission", "bypassPermissions", "--", "codex"],
      ["audit", "--parent", M, "--task", T, "--permission", "toString", "--", "claude"],
      ["audit", "--parent", M, "--task", T, "--permission", "mine", "--permission", "plan", "--", "claude"],
      ["audit", "--parent", M, "--task", T, "--base-branch", "main", "--", "codex"],
      ["audit", "--parent", M.slice(0, 8), "--task", T, "--", "codex"],
      ["audit", "--parent", M, "--task", T, "--", "bash"],
      ["audit", "--parent", M, "--task", T, "--", "claude", "--dangerously-skip-permissions"],
      ["audit", "--parent", M, "--task", T, "--", "claude", "--resume", A],
      ["audit", "--parent", M, "--task", T, "--"],
      ["audit", "--parent", M, "--task", T],
      ["audit", "--parent", M, "--task", T, "--no-rules", "--", "codex"],
      ["audit", "--parent", M, "--parent", M, "--task", T, "--", "codex"],
    ]) {
      expect({ argv, code: code(() => kind(argv)) }).toEqual({ argv, code: "TERM_USAGE" });
    }
  });
});

describe("term mail — 동작별 허용 옵션", () => {
  const MAIL_FLAGS = { to: "string", seq: "count", type: "string", "reply-to": "string", stdin: "boolean", "needs-user": "boolean", attempt: "string",
    outcome: "string", decisions: "boolean", owner: "string", dismiss: "boolean", decision: "string", task: "string", version: "count", interrupt: "boolean", peer: "boolean" } as const;
  const mail = (argv: string[]) => parseMailCommand(splitArgs(argv, MAIL_FLAGS));

  it("04 그대로 — status·check·ack·send report|question", () => {
    expect(mail(["status"])).toEqual({ op: "mail-status" });
    expect(mail(["check"])).toEqual({ op: "mail-check" });
    expect(mail(["ack", "r1"])).toEqual({ op: "mail-ack", receipt: "r1" });
    expect(mail(["send", "--to", M, "--seq", "1", "--type", "report", "--reply-to", A, "--stdin"])).toEqual({ op: "mail-send", to: M, seq: 1, type: "report", replyTo: A });
    expect(mail(["send", "--to", M, "--seq", "2", "--type", "question", "--stdin"])).toEqual({ op: "mail-send", to: M, seq: 2, type: "question" });
  });

  it("07 송신 — 결정 질문(--needs-user --attempt)·결과(done --attempt --outcome)는 전용 op", () => {
    expect(mail(["send", "--to", M, "--seq", "3", "--type", "question", "--needs-user", "--attempt", A, "--stdin"]))
      .toEqual({ op: "worker-question", to: M, seq: 3, attemptId: A });
    expect(mail(["send", "--to", M, "--seq", "4", "--type", "done", "--attempt", A, "--outcome", "succeeded", "--stdin"]))
      .toEqual({ op: "worker-done", to: M, seq: 4, attemptId: A, outcome: "succeeded" });
  });

  it("시도 지정 일반 글(총괄 자동 수신) — 답·지시·진행·질문은 mail-flow", () => {
    expect(mail(["send", "--to", M, "--seq", "5", "--type", "report", "--attempt", A, "--reply-to", T, "--stdin"]))
      .toEqual({ op: "mail-flow", to: M, seq: 5, type: "report", attemptId: A, replyTo: T });
    expect(mail(["send", "--to", M, "--seq", "6", "--type", "question", "--attempt", A, "--stdin"]))
      .toEqual({ op: "mail-flow", to: M, seq: 6, type: "question", attemptId: A });
  });

  it("두 세션 연결 — pair·unpair 는 두 이름, pairs 는 인자 없음 · 연결한 상대에게 보내는 글은 --peer 로 밝힌다", () => {
    expect(mail(["pair", "Claude-Dev", "TESTER"])).toEqual({ op: "mail-pair", action: "pair", sessions: ["Claude-Dev", "TESTER"] });
    expect(mail(["unpair", M, "TESTER"])).toEqual({ op: "mail-pair", action: "unpair", sessions: [M, "TESTER"] });
    expect(mail(["pairs"])).toEqual({ op: "mail-pair", action: "list" });
    const send = ["send", "--to", M, "--seq", "1", "--stdin"];
    expect(mail([...send, "--peer", "--type", "question"])).toEqual({ op: "mail-peer", to: M, seq: 1, type: "question" });
    expect(mail([...send, "--peer", "--type", "report", "--reply-to", A, "--needs-user"])).toEqual({ op: "mail-peer", to: M, seq: 1, type: "report", replyTo: A, needsUser: true });
    // 종류와 답할 질문은 적은 그대로 넘긴다 — 짐작해 바꾸지 않고 우편 도구와 같은 파서가 거절한다.
    expect(mail([...send, "--peer", "--type", "question", "--reply-to", A])).toEqual({ op: "mail-peer", to: M, seq: 1, type: "question", replyTo: A });
    for (const wrong of [["pair", "a"], ["pair", "a", "b", "c"], ["pairs", "a"], ["pair", "a", "b", "--stdin"], [...send, "--type", "report", "--needs-user"],
      [...send, "--type", "report", "--reply-to", A, "--needs-user"], [...send, "--peer"], [...send, "--peer", "--type", "report", "--attempt", A],
      [...send, "--peer", "--type", "report", "--interrupt"]]) {
      expect(() => mail(wrong), wrong.join(" ")).toThrowError(expect.objectContaining({ code: "TERM_USAGE" }));
    }
  });

  it("끼어들기(--interrupt) — 시도에 보내는 report 에만 · 그 밖은 사용법 오류", () => {
    const send = (...rest: string[]) => ["send", "--to", M, "--seq", "7", "--stdin", ...rest];
    expect(mail(send("--type", "report", "--attempt", A, "--interrupt"))).toEqual({ op: "mail-flow", to: M, seq: 7, type: "report", attemptId: A, interrupt: true });
    for (const rest of [["--type", "report"], ["--type", "question", "--attempt", A], ["--type", "question", "--needs-user", "--attempt", A],
      ["--type", "done", "--attempt", A, "--outcome", "succeeded"]]) {
      expect(() => mail(send(...rest, "--interrupt")), rest.join(" ")).toThrow(/Usage/);
    }
  });

  it("07 조회·결정·재개·재전달", () => {
    expect(mail(["status", "--attempt", A])).toEqual({ op: "worker-status", query: { kind: "attempt", attemptId: A } });
    expect(mail(["status", "--decisions"])).toEqual({ op: "worker-status", query: { kind: "decisions" } });
    expect(mail(["status", "--owner", M])).toEqual({ op: "worker-status", query: { kind: "summary", ownerMain: M } });
    expect(mail(["status", "--owner", M, "--decisions"])).toEqual({ op: "worker-status", query: { kind: "decisions", ownerMain: M } });
    expect(mail(["decide", "--to", M, A, "--stdin"])).toEqual({ op: "worker-decide", parentInstance: M, mailId: A, action: "answer" });
    expect(mail(["decide", "--to", M, A, "--dismiss"])).toEqual({ op: "worker-decide", parentInstance: M, mailId: A, action: "dismiss" });
    expect(mail(["relay", "--attempt", A, "--reply-to", T, "--stdin"])).toEqual({ op: "worker-relay", attemptId: A, replyTo: T });
    expect(mail(["continue", "--task", T, "--attempt", A, "--stdin"])).toEqual({ op: "worker-continue", taskId: T, attemptId: A });
    expect(mail(["dispatch", "--attempt", A, "--version", "3"])).toEqual({ op: "worker-dispatch", attemptId: A, version: 3 });
  });

  it("거절 — 허용 밖 옵션·조합 오류·중복·추가 위치 인자·-- 뒤 자료·--from", () => {
    for (const argv of [
      ["check", "--attempt", A],
      ["status", "--attempt", A, "--decisions"],
      ["send", "--to", M, "--seq", "1", "--type", "report", "--needs-user", "--attempt", A, "--stdin"],
      ["send", "--to", M, "--seq", "1", "--type", "question", "--needs-user", "--stdin"],
      ["send", "--to", M, "--seq", "1", "--type", "question", "--needs-user", "--attempt", A, "--reply-to", A, "--stdin"],
      ["send", "--to", M, "--seq", "1", "--type", "report", "--attempt", "x", "--stdin"],
      ["send", "--to", M, "--seq", "1", "--type", "done", "--attempt", A, "--stdin"],
      ["send", "--to", M, "--seq", "1", "--type", "done", "--attempt", A, "--outcome", "ok", "--stdin"],
      ["send", "--to", M, "--seq", "1", "--type", "done", "--attempt", A, "--outcome", "failed", "--reply-to", A, "--stdin"],
      ["send", "--to", M, "--seq", "1", "--type", "report"],
      ["send", "--to", M, "--to", M, "--seq", "1", "--type", "report", "--stdin"],
      ["send", "--to", M, "--seq", "1", "--type", "report", "--stdin", "--", "x"],
      ["decide", "--to", M, A, "--stdin", "--dismiss"],
      ["decide", "--to", M, A],
      ["decide", "--to", M, "--dismiss"],
      ["relay", "--attempt", A, "--reply-to", T],
      ["relay", "--attempt", A, "--stdin"],
      ["relay", "--to", M, "--attempt", A, "--reply-to", T, "--stdin"],
      ["review", "--attempt", A],
      ["continue", "--task", T, "--attempt", A],
      ["dispatch", "--attempt", A],
      ["ack", "r1", "r2"],
    ]) {
      expect({ argv, code: code(() => mail(argv)) }).toEqual({ argv, code: "TERM_USAGE" });
    }
    expect(code(() => mail(["status", "--from", M]))).toBe("TERM_USAGE");
  });
});

describe("term rules show — 데몬 없이 같은 원문", () => {
  const run = async (argv: string[], json: boolean): Promise<string> => {
    let out = "";
    const stdout = new Writable({ write: (chunk, _encoding, done) => {
      out += String(chunk);
      done();
    } }) as unknown as NodeJS.WriteStream;
    await executeTermCommand({ argv, json, io: { stdout, stderr: stdout, stdin: process.stdin } });
    return out;
  };

  it("--role main|sub 는 고정 원문 · --json 은 역할·판본·본문", async () => {
    expect(await run(["rules", "show", "--role", "main"], false)).toBe(`${renderTermRules("main")}\n`);
    expect(await run(["rules", "show", "--role", "sub"], false)).toBe(`${renderTermRules("sub")}\n`);
    expect(JSON.parse(await run(["rules", "show", "--role", "sub"], true))).toMatchObject({ ok: true,
      data: { role: "sub", version: TERM_RULES_VERSION, rules: renderTermRules("sub") } });
    await expect(run(["rules", "show", "--role", "boss"], false)).rejects.toMatchObject({ code: "TERM_USAGE" });
  });
});

describe("도움말 — 07 명령과 제약(07d)", () => {
  it("총괄·작업자·rules show·우편 07 동작·사람 전용·Windows 제약을 싣는다", async () => {
    const { TERM_HELP_LINES } = await import("../src/adapters/cli/termCommand");
    const help = TERM_HELP_LINES.join("\n");
    for (const part of ["--no-rules", "term new <name> --parent <coordinatorUUID> --task <taskUUID>", "term rules show --role main|sub",
      "--type done --attempt <attemptUUID> --outcome succeeded|failed", "--needs-user --attempt <attemptUUID>", "term mail status [--attempt <attemptUUID> | --decisions]",
      "term mail decide --to <coordinatorUUID> <questionUUID> --stdin|--dismiss",
      "term mail continue --task <taskUUID> --attempt <attemptUUID> --stdin", "term mail dispatch --attempt <attemptUUID> --version N", "Windows",
      "--worktree [--base-branch REF]", ".worktreeinclude", "--permission mine", "term worktree rm <folder>"]) {
      expect({ part, found: help.includes(part) }).toEqual({ part, found: true });
    }
    expect(help).not.toContain("mail review");
  });
});
