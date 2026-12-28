import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { agyWindows } from "./fixtures/agyWindows";
import {
  agentFile, attachInPty, call, coordinator, daemonPids, holderPids, inside, LONG, mode, noticed, ok, pastes, personCli, rig, runsLine, screen, sessions, sleep, tool, typed, until,
  useAgentRig, USER_CLIS, userCli, useTermRig, VERIFIED,
} from "./termRig";
import { replaceFile } from "./support/replaceFile";

/**
 * 우편 자동 깨우기(총괄 자동 수신 «2»·«8») — 진짜 CLI·바깥·holder·PTY와 가짜 도구로 여러 작업자의 한 바퀴와 붙이기 전후·Enter 직전의 경합을 본다.
 * 판정표의 세부는 termMailWake.test.ts, 도구·계보·구판 조합은 termWorker.integration.test.ts. 실제 모델의 턴 중 수신은 여기서 증명하지 않는다.
 */
useTermRig();
useAgentRig();

/** 알림이 «오지 않음»을 볼 때 기다리는 시간 — 오는 쪽은 상태 변화 뒤 곧바로다. */
const QUIET_MS = 700;
const NOTICE = /^\x1b\[200~\[Mail\] \d+ messages\. Run mail_exchange take [0-9a-f-]{36}\x1b\[201~\r?$/;
const notices = (session: string): string[] => pastes(session).filter((paste) => paste.includes("[Mail]"));
const done = (seq: number, attemptId: string, result = "끝") => ({ seq, type: "done", attemptId, outcome: "succeeded", result, evidence: "근거" });

interface Worker {
  name: string;
  instance: string;
  attemptId: string;
  taskId: string;
}

/**
 * 작업자 하나 — 결과나 질문을 내기 전까지 일하는 중이다(words = 가짜 도구의 낱말들). 말없이 쉬면 1.5초 뒤 «멈춘 작업자» 알림(termWorkerStops)이 총괄에게 더 와서,
 * PC 가 느리면 안내의 수와 순서가 달라진다. 쉬는 작업자가 필요한 장면만 "" 를 준다.
 */
async function hire(lead: string, name: string, extra: object = {}, words = "turn"): Promise<Worker> {
  mode(name, words);
  const taskId = randomUUID();
  const made = await call("lead", { op: "worker-start", parentInstance: lead, taskId, name, tool: "codex", brief: "일", ...extra });
  if (!made.ok) throw new Error(`${made.code} ${made.message}`);
  expect(made.data.dispatch).toMatchObject({ state: "submitted" });
  return { name, taskId, ...(extra as object), instance: made.data.instance as string, attemptId: made.data.attemptId as string };
}

/**
 * 도구로 글 하나 — 저장됐는지까지 본다. 여기와 {@link drain} 은 도구가 스스로 부른다: 입력칸에 치면 부를 때마다 CLI 를 두 번 띄워 긴 장면이 한도까지 가고,
 * 그 사이 붙은 안내에 섞여 자동 Enter 가 물러난다(사람 글로 보는 규칙).
 */
async function send(session: string, letter: object): Promise<{ mailId: string }> {
  const receipt = await tool(session, { action: "send", ...letter }, true);
  expect(receipt).toMatchObject({ status: "stored" });
  return receipt as { mailId: string };
}

/** 안내 하나를 끝까지 — 한 건씩 받고, 처리한 뒤(질문의 답은 확인보다 먼저 저장한다) 확인한다. 받은 순서대로의 우편. */
async function drain(session: string, noticeId: string, handle?: (mail: any) => Promise<unknown>): Promise<any[]> {
  const mails: any[] = [];
  for (;;) {
    const after = mails.at(-1)?.mailId as string | undefined;
    const taken = await tool(session, { action: "take", noticeId, ...(after ? { after } : {}) }, true);
    if (taken.status !== "mail") {
      expect(taken.status).toBe("done");
      return mails;
    }
    mails.push(taken.mail);
    await handle?.(taken.mail);
    expect(await tool(session, { action: "ack", receipt: taken.mail.receipt }, true)).toMatchObject({ status: "acked" });
  }
}

describe.runIf(VERIFIED)("우편 자동 깨우기 — agy(도구 없이 CLI 로 읽는다)", () => {
  /** 그 세션이 안내대로 CLI 로 한 건 읽고 확인한다. */
  const readOne = async (session: string): Promise<any> => {
    const mail = (await inside(session, ["term", "mail", "check"])).out.data;
    const acked = await inside(session, ["term", "mail", "ack", mail.receipt]);
    expect(acked.out?.data, JSON.stringify(acked)).toMatchObject({ status: "acked", remaining: 0 });
    return mail;
  };

  it("작업자 — 총괄의 글에 깨어나고, 읽고 확인하면 다음 글에 다시 깨어난다 · 작업 중이면 끝난 뒤에", async () => {
    const lead = await coordinator();
    const w = await hire(lead, "w", { tool: "agy" }, "");
    await send("lead", { seq: 1, type: "report", attemptId: w.attemptId, body: "표지-하나" });
    await noticed("w");
    expect(typed("w")).not.toContain("표지-하나");
    expect(await readOne("w")).toMatchObject({ data: { body: "표지-하나" } });
    mode("w", "turn");
    await send("lead", { seq: 2, type: "report", attemptId: w.attemptId, body: "표지-둘" });
    await noticed("w", 2);
    // 둘째 안내로 시작한 차례가 끝나지 않은 동안 온 글은 기다린다.
    await send("lead", { seq: 3, type: "report", attemptId: w.attemptId, body: "표지-셋" });
    await sleep(QUIET_MS);
    expect(notices("w")).toHaveLength(2);
    mode("w", "");
    await noticed("w", 3);
  }, LONG);

  it("소식 카드가 빈칸을 가려도 깨운다 — Esc 로 하나씩 치운 뒤 안내 한 번 · 권한·질문·신뢰·설문 창이나 도는 차례에는 카드가 함께 보여도 Esc 0", async () => {
    const lead = await coordinator();
    const w = await hire(lead, "w", { tool: "agy" }, "");
    await until(async () => (await screen("w")).join("\n").includes("? for shortcuts"), "w idle");
    const before = typed("w");
    const rule = "─".repeat(80);
    const lure = [" ┃ esc to dismiss", rule, ">", rule, "? for shortcuts"];
    const show = async (label: string, rows: string[]): Promise<void> => {
      replaceFile(agentFile("w", "window"), [...rows, `창-${label}`].join("\r\n"));
      await until(async () => (await screen("w")).join("\n").includes(`창-${label}`), `${label} window`);
    };
    let seq = 0;
    // 앱은 모두 «쉰다»고 알리고 있다 — 화면만으로도 누르지 않아야 한다.
    for (const [name, rows] of Object.entries(agyWindows(rule))) {
      await show(name, [...lure, ...rows]);
      seq += 1;
      await send("lead", { seq, type: "report", attemptId: w.attemptId, body: `표지-${name}` });
    }
    await sleep(QUIET_MS);
    expect(typed("w")).toBe(before);
    replaceFile(agentFile("w", "cards"), "2");
    rmSync(agentFile("w", "window"));
    await noticed("w");
    expect(typed("w").slice(before.length)).toMatch(new RegExp(`^\\x1b\\x1b\\x1b\\[200~\\[Mail\\] ${seq} messages \\(notice [0-9a-f-]{36}\\)\\. Run ainecto term mail check\\x1b\\[201~\\r$`));
    const log = readFileSync(join(rig.home, ".ainecto/term/holder.log"), "utf8");
    expect(log.match(/"event":"mail_card_dismiss"/g)).toHaveLength(2);

    // 도는 차례 — 카드가 떠도 끝날 때까지 두고, 끝나면 치우고 알린다.
    for (let left = seq; left > 0; left -= 1) await inside("w", ["term", "mail", "ack", (await inside("w", ["term", "mail", "check"])).out.data.receipt]);
    mode("w", "turn");
    await send("lead", { seq: seq + 1, type: "report", attemptId: w.attemptId, body: "표지-차례" });
    await noticed("w", 2);
    const during = typed("w");
    await until(async () => (await sessions()).some((row) => row.name === "w" && row.agentState === "working"), "w working");
    replaceFile(agentFile("w", "cards"), "1");
    await send("lead", { seq: seq + 2, type: "report", attemptId: w.attemptId, body: "표지-다음" });
    await sleep(QUIET_MS);
    expect(typed("w")).toBe(during);
    mode("w", "");
    await noticed("w", 3);
    expect(typed("w").slice(during.length)).toMatch(/^\x1b\x1b\[200~\[Mail\] 1 messages /);
  }, LONG * 2);

  it("총괄 — 작업자의 결과에 깨어난다", async () => {
    const lead = await coordinator("agy");
    const w = await hire(lead, "w");
    await send("w", done(1, w.attemptId, "표지-결과"));
    await noticed("lead");
    expect(await readOne("lead")).toMatchObject({ kind: "done", data: { result: "표지-결과" } });
  }, LONG);

  it.each(USER_CLIS)("총괄도 작업자도 agy — 사용자의 ainecto 가 %s 여도 `ainecto …` 로 줄여 친 우편이 양쪽에서 된다 · 작업자는 총괄의 원래 PATH 를 물려받는다", async (version) => {
    userCli(version);
    const lead = await coordinator("agy");
    const w = await hire(lead, "w", { tool: "agy" });
    const mail = async (session: string, line: string, stdin = ""): Promise<any> => {
      const { code, text } = await runsLine(session, `ainecto term mail ${line}`, stdin);
      expect({ session, line, code, text }).toMatchObject({ code: 0 });
      return JSON.parse(text);
    };
    const asked = await mail("w", `send --to ${lead} --seq 1 --type question --attempt ${w.attemptId} --stdin`, "표지-질문");
    await noticed("lead");
    const question = await mail("lead", "check");
    expect(question).toMatchObject({ kind: "question", mailId: asked.mailId, data: { body: "표지-질문" } });
    await mail("lead", `send --to ${w.instance} --seq 1 --type report --attempt ${w.attemptId} --reply-to ${asked.mailId} --stdin`, "표지-답");
    await mail("lead", `ack ${question.receipt}`);
    mode("w", "");
    await noticed("w");
    expect(await mail("w", "check")).toMatchObject({ data: { body: "표지-답" } });
    await mail("w", `send --to ${lead} --seq 2 --type done --attempt ${w.attemptId} --outcome succeeded --stdin`, JSON.stringify({ result: "표지-결과", evidence: "근거" }));
    await noticed("lead", 2);
    expect(await mail("lead", "check")).toMatchObject({ kind: "done", data: { result: "표지-결과" } });

    const paths = await Promise.all(["lead", "w"].map(async (session) => (await runsLine(session, 'echo "$PATH"')).text.trim().split(":")));
    expect(paths[1], "작업자의 PATH 도 앞자리는 하나").toEqual(paths[0]);
    expect(paths[0]!.slice(1).join(":")).toBe(rig.env.PATH);
  }, LONG * 2);
});

describe.runIf(VERIFIED)("우편 자동 깨우기 — 여러 작업자의 한 바퀴", () => {
  it("진행만으로는 0회 → 질문과 함께 한 묶음 · 사람 판단이 열린 동안 다른 일이 끝나고 · 무보고 종료는 --after 로 대체 · 안내에는 본문이 없다", async () => {
    const lead = await coordinator();
    mode("w5", "turn");   // 아래에서 --after 로 여는 다섯째도 일하는 중이다
    const [w1, w2, w3, w4] = [await hire(lead, "w1"), await hire(lead, "w2", { tool: "claude" }), await hire(lead, "w3"), await hire(lead, "w4")];
    await send("w1", { seq: 1, type: "report", attemptId: w1.attemptId, body: "표지-진행1" });
    await send("w2", { seq: 1, type: "report", attemptId: w2.attemptId, body: "표지-진행2" });
    await sleep(QUIET_MS);
    expect(notices("lead"), "진행만").toEqual([]);

    const asked = await send("w2", { seq: 2, type: "question", attemptId: w2.attemptId, body: "표지-질문" });
    const first = await drain("lead", await noticed("lead"), async (mail) => {
      if (mail.mailId === asked.mailId) await send("lead", { seq: 1, type: "report", attemptId: w2.attemptId, body: "표지-답", replyTo: asked.mailId });
    });
    expect(first.map((mail) => mail.data.body)).toEqual(["표지-진행1", "표지-진행2", "표지-질문"]);
    expect((await drain("w2", await noticed("w2"))).map((mail) => mail.data.body)).toEqual(["표지-답"]);

    // 사람 판단 — 읽고 확인해도 열린 채 남고, 다른 작업은 계속 끝난다.
    const decision = await send("w3", { seq: 1, type: "question", attemptId: w3.attemptId, body: "표지-배포할까요", needsUser: true });
    expect((await drain("lead", await noticed("lead", 2))).map((mail) => mail.mailId)).toEqual([decision.mailId]);
    await send("w1", done(2, w1.attemptId, "표지-결과1"));
    expect(await drain("lead", await noticed("lead", 3))).toMatchObject([{ kind: "done", attemptId: w1.attemptId, data: { result: "표지-결과1" } }]);
    await ok("term", "kill", "w4");
    expect(await drain("lead", await noticed("lead", 4))).toMatchObject([{ source: "holder", reason: "missing-result", attemptId: w4.attemptId }]);
    const again = await call("lead", { op: "worker-start", parentInstance: lead, taskId: w4.taskId, name: "w5", tool: "codex", brief: "다시", after: w4.attemptId });
    expect(again).toMatchObject({ ok: true, data: { taskId: w4.taskId, dispatch: { state: "submitted" } } });
    const w5 = again.ok ? again.data.attemptId as string : "";
    expect(await tool("lead", { action: "status" }, true)).toMatchObject({ decisionCount: 1 });

    // 사람이 자기 터미널에서 닫으면 그 답이 작업자를 깨운다.
    expect(personCli(["term", "mail", "decide", "--to", lead, decision.mailId, "--stdin"], "표지-승인")).toMatchObject({ ok: true, data: { status: "answered" } });
    expect((await drain("w3", await noticed("w3"))).map((mail) => mail.data.body)).toEqual(["표지-승인"]);
    await send("w3", done(2, w3.attemptId, "표지-결과3"));
    await drain("lead", await noticed("lead", 5));
    await send("w5", done(1, w5, "표지-결과5"));
    await drain("lead", await noticed("lead", 6));
    await send("w2", done(3, w2.attemptId, "표지-결과2"));
    await drain("lead", await noticed("lead", 7));

    // 마지막 모은 보고 — 결과 넷이 원문 그대로 남아 있고, 확인한 뒤 다시 깨우지 않는다.
    const status = await tool("lead", { action: "status" }, true);
    expect(status).toMatchObject({ pending: 0, decisionCount: 0 });
    expect(status.tasks).toHaveLength(4);
    for (const [attemptId, result] of [[w1.attemptId, "표지-결과1"], [w2.attemptId, "표지-결과2"], [w3.attemptId, "표지-결과3"], [w5, "표지-결과5"]]) {
      expect(await tool("lead", { action: "status", attemptId }, true)).toMatchObject({ stage: "settled", data: { result } });
    }
    await sleep(QUIET_MS);
    for (const [session, count] of [["lead", 7], ["w2", 1], ["w3", 1]] as const) {
      expect(notices(session), session).toHaveLength(count);
      for (const notice of notices(session)) expect(notice).toMatch(NOTICE);
    }
  }, LONG * 2);

  it("총괄이 전하는 사용자의 답 — 도구와 CLI 로 한 번씩, 물은 작업자만 깨어나 온 길과 원문을 본다 · 빈 답·두 번째·작업자가 부름은 거절 · 데몬 기록에 글이 없다", async () => {
    const lead = await coordinator();
    const [w1, w2] = [await hire(lead, "w1"), await hire(lead, "w2", { tool: "claude" })];
    const first = await send("w1", { seq: 1, type: "question", attemptId: w1.attemptId, body: "표지-질문1", needsUser: true });
    await drain("lead", await noticed("lead"));
    const answer = { action: "relay", attemptId: w1.attemptId, replyTo: first.mailId, userAnswer: "표지-사용자말1" };
    expect(await tool("lead", { ...answer, userAnswer: " " }, true)).toContain("TERM_MAIL_EMPTY");
    expect(await tool("w1", answer, true)).toContain("TERM_MAIN_REQUIRED");
    expect(await tool("lead", answer, true)).toMatchObject({ status: "answered", mailId: first.mailId });
    expect(await tool("lead", answer, true)).toContain("TERM_MAIL_GONE");
    expect(await drain("w1", await noticed("w1"))).toMatchObject([{ kind: "report", source: "relayed-user-answer", from: lead, replyTo: first.mailId, data: { body: "표지-사용자말1" } }]);

    const second = await send("w2", { seq: 1, type: "question", attemptId: w2.attemptId, body: "표지-질문2", needsUser: true });
    await drain("lead", await noticed("lead", 2));
    expect(await inside("lead", ["term", "mail", "relay", "--attempt", w2.attemptId, "--reply-to", second.mailId, "--stdin"], "표지-사용자말2"))
      .toMatchObject({ code: 0, out: { ok: true, data: { status: "answered" } } });
    expect(await drain("w2", await noticed("w2"))).toMatchObject([{ source: "relayed-user-answer", data: { body: "표지-사용자말2" } }]);
    const third = await send("w2", { seq: 2, type: "question", attemptId: w2.attemptId, body: "표지-질문3", needsUser: true });
    await drain("lead", await noticed("lead", 3));
    expect(personCli(["term", "mail", "decide", "--to", lead, third.mailId, "--stdin"], "표지-직접")).toMatchObject({ ok: true });
    expect(await tool("lead", { action: "status", decisions: true }, true)).toMatchObject({ decisions: [],
      closed: [{ mailId: first.mailId, source: "relayed-user-answer" }, { mailId: second.mailId, source: "relayed-user-answer" }, { mailId: third.mailId, source: "owner" }] });

    for (const file of ["daemon.log", "holder.log"]) {
      const text = readFileSync(join(rig.home, ".ainecto/term", file), "utf8");
      expect(text, file).toContain('"op":"worker-relay"');
      expect(text, file).toContain('"op":"worker-decide"');
      expect(text, file).not.toContain("표지-");
    }
  }, LONG * 2);

  it("총괄이 전하는 사용자의 답 — 우편 도구가 없는 agy 총괄·agy 작업자도 CLI 만으로 같다", async () => {
    const lead = await coordinator("agy");
    const w1 = await hire(lead, "w1", { tool: "agy" });
    const asked = await inside("w1", ["term", "mail", "send", "--to", lead, "--seq", "1", "--type", "question", "--needs-user", "--attempt", w1.attemptId, "--stdin"], "빨강? 파랑?");
    expect(asked).toMatchObject({ code: 0, out: { data: { status: "stored" } } });
    const question = asked.out.data.mailId as string;
    expect(await inside("lead", ["term", "mail", "relay", "--attempt", w1.attemptId, "--reply-to", question, "--stdin"], "파랑으로 해줘")).toMatchObject({ code: 0,
      out: { data: { status: "answered", mailId: question } } });
    expect(await inside("w1", ["term", "mail", "check"])).toMatchObject({ code: 0,
      out: { data: { kind: "report", source: "relayed-user-answer", from: lead, replyTo: question, attemptId: w1.attemptId, data: { body: "파랑으로 해줘" } } } });
    expect(await inside("lead", ["term", "mail", "status", "--decisions"])).toMatchObject({ code: 0,
      out: { data: { decisions: [], closed: [{ mailId: question, status: "answered", source: "relayed-user-answer" }] } } });
  }, LONG * 2);

  it("같은 담당자에게 후속 네 번 — 완료마다 총괄 1회, 이어 맡길 때마다 새 시도의 첫 입력 1회(횟수 제한 없음)", async () => {
    const lead = await coordinator();
    // 확인(ack)한 뒤 저절로 닫히지 않게 — 닫기는 termAutoClose.integration.test.ts 가 본다.
    const w1 = await hire(lead, "w1", { keepOpen: true });
    let attemptId = w1.attemptId;
    for (let round = 1; round <= 5; round += 1) {
      await send("w1", done(round, attemptId, `${round}차`));
      expect(await drain("lead", await noticed("lead", round))).toMatchObject([{ attemptId, data: { result: `${round}차` } }]);
      if (round === 5) break;
      const next = await call("lead", { op: "worker-continue", taskId: w1.taskId, attemptId, brief: `${round}번째 후속` });
      expect(next).toMatchObject({ ok: true, data: { instance: w1.instance, dispatch: { state: "submitted" } } });
      attemptId = next.ok ? next.data.attemptId as string : "";
    }
    expect(pastes("w1")).toHaveLength(5);
    expect(notices("w1")).toEqual([]);
  }, LONG * 2);
});

describe.runIf(VERIFIED)("우편 자동 깨우기 — 붙이기 전의 경합", () => {
  it("쓰던 글(P0)은 그대로 두고 0회 — 비우면 1회 · 그 사이 사람이 닫은 질문은 빠진다", async () => {
    const lead = await coordinator();
    const w1 = await hire(lead, "w1");
    const before = typed("lead");
    await ok("term", "send", "lead", "--", "표지-쓰던 글");
    const closed = await send("w1", { seq: 1, type: "question", attemptId: w1.attemptId, body: "닫을 질문", needsUser: true });
    await sleep(QUIET_MS);
    expect(typed("lead").slice(before.length), "쓰던 글 말고 아무것도 들어가지 않는다").toBe("표지-쓰던 글");
    expect(personCli(["term", "mail", "decide", "--to", lead, closed.mailId, "--dismiss"])).toMatchObject({ ok: true, data: { status: "dismissed" } });
    await ok("term", "key", "lead", "ctrl-u");
    await sleep(QUIET_MS);
    expect(notices("lead"), "마지막 사유가 사라졌다").toEqual([]);

    await ok("term", "send", "lead", "--", "표지-또 쓰던 글");
    await send("w1", done(2, w1.attemptId));
    await sleep(QUIET_MS);
    expect(notices("lead")).toEqual([]);
    await ok("term", "key", "lead", "ctrl-u");
    await noticed("lead");
  }, LONG);

  it("사람이 빈칸에서 출력 없는 키만 누르고 떠나도(재검토 P1) 나중에 온 우편을 한 번 알린다", async () => {
    const lead = await coordinator();
    const w1 = await hire(lead, "w1");
    mode("lead", "quiet");
    await ok("term", "key", "lead", "ctrl-u");
    await send("w1", done(1, w1.attemptId));
    expect(await drain("lead", await noticed("lead"))).toMatchObject([{ kind: "done", attemptId: w1.attemptId }]);
  }, LONG);

  it("로컬 터미널이 붙어 있는 동안 0회 — 떼면 1회", async () => {
    const lead = await coordinator();
    const w1 = await hire(lead, "w1");
    const viewer = attachInPty("lead", 80, 24);
    await until(async () => (await sessions()).find((row) => row.name === "lead")?.clients === 1, "attached");
    await send("w1", done(1, w1.attemptId));
    await sleep(QUIET_MS);
    expect(notices("lead")).toEqual([]);
    viewer.pty.kill();
    await noticed("lead");
  }, LONG);

  it("같은 이름으로 다시 만든 세션은 앞 세션의 우편을 받지 않는다(P0) — 앞 작업자의 종료만 총괄에게", async () => {
    const lead = await coordinator();
    const w1 = await hire(lead, "w1");
    const asked = await send("w1", { seq: 1, type: "question", attemptId: w1.attemptId, body: "어디?" });
    await noticed("lead");
    await ok("term", "send", "w1", "--", "막는 초안");
    await send("lead", { seq: 1, type: "report", attemptId: w1.attemptId, body: "표지-앞 세션의 답", replyTo: asked.mailId });
    await ok("term", "kill", "w1");
    await ok("term", "new", "w1", "--no-rules", "--", "codex");
    await noticed("lead", 2);
    await sleep(QUIET_MS);
    expect(notices("w1")).toEqual([]);
    expect((await sessions() as unknown as { name: string; instance: string }[]).find((row) => row.name === "w1")!.instance).not.toBe(w1.instance);
    expect(await call("w1", { op: "mail-check" })).toMatchObject({ ok: true, data: { empty: true, remaining: 0 } });
  }, LONG);
});

describe.runIf(VERIFIED)("우편 자동 깨우기 — 붙인 뒤 Enter 직전의 경합", () => {
  const paste = (session: string): Promise<void> => until(() => notices(session).length === 1, `notice pasted in ${session}`);

  it("막는 창과 임대 단절 — Enter 를 미루고, 바깥이 다시 이으면 같은 줄에 Enter 한 번(다시 붙이지 않는다)", async () => {
    const lead = await coordinator();
    const w1 = await hire(lead, "w1");
    mode("lead", "ask");
    await send("w1", done(1, w1.attemptId));
    await paste("lead");
    const holder = holderPids();
    for (const pid of daemonPids()) process.kill(pid, "SIGKILL");
    await until(() => daemonPids().length === 0, "outer gone");
    mode("lead", "");   // 임대가 없는 동안 창이 닫힌다
    await sleep(QUIET_MS);
    expect(notices("lead")[0], "창이 풀려도 임대가 없으면 누르지 않는다").toMatch(/\x1b\[201~$/);
    await sessions();
    const noticeId = await noticed("lead");
    expect(holderPids()).toEqual(holder);
    expect(await drain("lead", noticeId)).toMatchObject([{ kind: "done", attemptId: w1.attemptId }]);
  }, LONG);

  it("사람이 덧붙이면 누르지 않는다(P0) — 사람이 비우면 새 안내 한 번", async () => {
    const lead = await coordinator();
    const w1 = await hire(lead, "w1");
    mode("lead", "ask");
    await send("w1", done(1, w1.attemptId));
    await paste("lead");
    // 창이 떠 있는 동안 사람 글이 닿은 것을 보고 나서 창을 닫는다 — 닫힌 뒤에 닿으면 안내의 Enter 가 먼저 나가는 것이 맞다(사람 글은 그 뒤의 빈칸에 남는다).
    await ok("term", "send", "lead", "--", " 표지-덧붙인 글");
    await until(() => typed("lead").endsWith("\x1b[201~ 표지-덧붙인 글"), "typed after the notice");
    mode("lead", "");
    await until(async () => (await sessions()).find((row) => row.name === "lead")?.agentState === "idle", "prompt closed");
    await sleep(QUIET_MS);
    expect(typed("lead").endsWith("\x1b[201~ 표지-덧붙인 글"), "Enter 0").toBe(true);
    await ok("term", "key", "lead", "ctrl-u");
    await until(() => notices("lead").length === 2, "noticed again");
    await until(() => notices("lead")[1]!.endsWith("\r"), "submitted");
    const [first, second] = notices("lead");
    expect(first!.endsWith("\r")).toBe(false);
    expect(second).not.toBe(first);
  }, LONG);

  it("도구가 붙인 줄을 늦게 그리는 사이 사람 글이 섞여도 멈추지 않는다 — Enter 까지 지나갔으면 그 우편을 읽을 수 있고, 사람이 지웠으면 새 안내가 온다", async () => {
    const lead = await coordinator();
    const [a, b] = [await hire(lead, "a"), await hire(lead, "b")];
    const { pid } = (await sessions()).find((session) => session.name === "lead")!;
    // 안내의 보류만 센다 — 멈춘 작업자 알림(worker_stop)에도 같은 이름의 상태가 있다.
    const held = (): number => readFileSync(join(rig.home, ".ainecto/term/holder.log"), "utf8").split("\n")
      .filter((line) => line.includes('"event":"mail_notice"') && line.includes('"state":"held"')).length;
    /** 바쁜 PC — 총괄의 도구가 아무것도 그리지 못하는 사이 완료가 오고(안내가 붙고) 사람이 친다. */
    const frozen = async (worker: Worker, person: () => Promise<unknown>): Promise<void> => {
      const before = held();
      process.kill(pid, "SIGSTOP");
      try {
        expect(await tool(worker.name, { action: "send", ...done(1, worker.attemptId) }, true)).toMatchObject({ status: "stored" });
        await until(() => held() > before, "notice typed but not drawn");
        await ok("term", "send", "lead", "--", "사람 글");
        await person();
      } finally {
        process.kill(pid, "SIGCONT");
      }
    };
    await frozen(a, () => ok("term", "key", "lead", "Enter"));
    const status = async () => (await tool("lead", { action: "status" }, true)).notices as { noticeId: string; state: string }[];
    await until(async () => (await status())[0]?.state === "unknown", "the notice is no longer held");
    const first = (await tool("lead", { action: "take", noticeId: (await status())[0]!.noticeId }, true)).mail;
    expect(first).toMatchObject({ kind: "done", attemptId: a.attemptId });
    expect(await tool("lead", { action: "ack", receipt: first.receipt }, true)).toMatchObject({ status: "acked" });

    await frozen(b, async () => undefined);
    await until(async () => (await screen("lead")).join("\n").includes("사람 글"), "drawn together");
    await ok("term", "send", "lead", "--", "\x15");   // Ctrl-U — Enter 없이 비운다
    expect((await tool("lead", { action: "take", noticeId: await noticed("lead") }, true)).mail).toMatchObject({ kind: "done", attemptId: b.attemptId });
  }, LONG * 2);

  it("Enter 뒤에도 남으면(제출 여부 모름) 다시 누르거나 지우지 않고 총괄에게 한 번 알린다", async () => {
    const lead = await coordinator();
    const w1 = await hire(lead, "w1");
    const asked = await send("w1", { seq: 1, type: "question", attemptId: w1.attemptId, body: "어디?" });
    // 총괄이 답을 저장하고 확인을 마칠 때까지 작업자의 안내를 초안으로 막아 둔다(총괄 칸에 치는 명령과 두 번째 안내가 겹치지 않게).
    await ok("term", "send", "w1", "--", "막는 초안");
    await drain("lead", await noticed("lead"), () => send("lead", { seq: 1, type: "report", attemptId: w1.attemptId, body: "docs", replyTo: asked.mailId }));
    mode("w1", "stuck");
    await ok("term", "key", "w1", "ctrl-u");
    const told = await drain("lead", await noticed("lead", 2));
    expect(told).toMatchObject([{ source: "holder", attemptId: w1.attemptId }]);
    await sleep(QUIET_MS);
    expect(notices("w1")).toHaveLength(1);
    expect(typed("w1").endsWith("\x1b[201~\r"), "Enter 한 번, 지우기 0").toBe(true);
    expect(notices("lead")).toHaveLength(2);
    const log = readFileSync(join(rig.home, ".ainecto/term/holder.log"), "utf8");
    expect(log).toContain("mail_notice_missed");
    expect(log, "로그에 본문 0").not.toContain("docs");
  }, LONG);
});
