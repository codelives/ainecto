import { randomUUID } from "node:crypto";
import { mainCaller, workerCaller, type LineageEntry, type RoleFacts } from "./caller";
import { inputCancelled, inputExpired, TermError } from "./errors";
import { parseResultBody, type Notice, type ResultSource } from "./mailbox";
import type { OwnerProof, TermWorkerRequestBody, WorkerQuery } from "./protocol";
import type { InputOrigin, TermSession } from "./session";
import { assertSessionName } from "./sessionName";
import { buildWorkerInput, checkWorkerBrief, planWorkerLaunch, type TermAgentTool, type TermRulesInfo } from "./termRules";
import { dispatchAttempt, type AttemptStore } from "./workerDispatch";
import {
  assignTask, canReport, continueTask, observeWorkerExit, orphanTask, reduceAttempt, releaseTask, reserveTask,
  type Attempt, type Refusal, type TaskSlot, type Verdict,
} from "./workerAttempt";

/**
 * holder 의 07 장부(term 우편함 07c · 설계 «5.1»·«7»·«8») — 작업 슬롯(작업당 담당 하나)·시도 원본·작업자 수명·총괄 우편함의 결과 참조.
 * 전이 계산은 workerAttempt(순수), 첫 제출은 workerDispatch 한 곳, 우편은 Mailbox 다. 여기는 요청마다 실제 호출자를 판정하고
 * 마지막 await 뒤 한 동기 구간에서 표를 바꾼다. 메모리만 — 매니페스트·끝 기록·로그에 과제·결과·시도를 남기지 않는다(holder 가 바뀌면 사라진다).
 */

/** holder 가 장부에 주는 것 — 세션 표·호출자 판정·이름 확보·작업자 띄우기·소유자 확인. */
export interface DeskHost {
  /** 지금 표에 등록된 살아 있는 세션(kill 을 받았으면 없음). */
  live(instance: string): TermSession | undefined;
  /** 우편 호출자 판정(holder.mailCaller) — 바깥이 잰 계보로 가장 가까운 관리 PTY. */
  caller(lineage: LineageEntry[] | undefined): Promise<TermSession>;
  /** 세션 표·만드는 중·매니페스트의 복원 대기 이름인가. */
  nameTaken(name: string): boolean;
  /** 이름을 동기로 확보·해제한다(검사는 nameTaken 으로 먼저). */
  claimName(name: string): void;
  releaseName(name: string): void;
  /** 확보한 이름으로 작업자를 띄워 표에 등록한다(매니페스트에는 넣지 않는다). beforeSpawn 은 PTY 모듈을 불러온 뒤 띄우기 직전. */
  spawnWorker(main: TermSession, spec: { name: string; cwd: string; tool: TermAgentTool; launch: string[]; rules: TermRulesInfo; project?: string;
    cols?: number; rows?: number }, beforeSpawn: () => void): Promise<TermSession>;
  /** 만들었으나 배정하지 못한 작업자를 끝낸다(holder 의 kill 과 같은 길 — 끝 기록·표·매니페스트). */
  discard(worker: TermSession): void;
  /** 사람 전용 op 의 소유자 확인(설계 «5.1» 4) — 아니면 TERM_OWNER_REQUIRED 로 던진다. */
  owner(proof: OwnerProof | undefined, caller: LineageEntry[] | undefined): Promise<void>;
  /** 장부 변화(관계 생김·끝)를 목록 구독자에게. */
  changed(): void;
}

/** 요청 한 건의 맥락 — 연결·임대 세대·응답 기한은 holder 가 정한다. */
export interface DeskContext {
  requestId: string;
  caller?: LineageEntry[];
  owner?: OwnerProof;
  deadline: number;
  /** 요청 연결이 끊기면 abort — 본문 전이면 미실행. */
  signal: AbortSignal;
  /** 넣기 출처(연결·임대 세대·남은 기한 · checkNo). valid() 가 거짓이면 임대가 바뀌었다. */
  origin(checkNo?: number): InputOrigin;
}

type Worker = Extract<TermWorkerRequestBody, { op: "worker-start" }>;

function refused(verdict: Refusal): TermError {
  return new TermError(verdict.code, verdict.why);
}

function take<T>(verdict: Verdict<T>): T {
  if (!verdict.ok) throw refused(verdict);
  return verdict.value;
}

export class WorkerDesk {
  /** 작업 UUID → 예약·담당·고아(작업당 하나 · 같은 holder 의 한 OS 주체). */
  private readonly tasks = new Map<string, TaskSlot>();
  /** 시도 원본 — 총괄이 살아 있는 동안만(총괄이 끝나면 지운다). */
  private readonly attempts = new Map<string, Attempt>();
  /** 띄운 작업자 — 실제 끝 콜백까지(kill 을 받아 표에서 빠져도 stopping 으로 남는다). */
  private readonly workers = new Map<string, TermSession>();

  constructor(private readonly host: DeskHost) {}

  /** 총괄 우편함에 결과 참조 묻는 곳을 단다(보류 결과 승격·읽음 알림). */
  adoptMain(main: TermSession): void {
    main.mailbox.results = this.resultSource(main.instance);
  }

  /** 목록 줄에 덧붙일 관계 — 살아 있는 총괄의 현재 작업자 줄에만 parentInstance. */
  listing(session: TermSession): { parentInstance?: string } {
    const attempt = this.currentOf(session.instance);
    return attempt && this.host.live(attempt.parentInstance) ? { parentInstance: attempt.parentInstance } : {};
  }

  /** 작업자 생성 + 첫 제출(설계 «7.2») — 예약·등록·준비·제출을 한 요청으로. 프로세스를 만든 뒤의 전달 실패는 시도 기록으로 돌려준다. */
  async start(request: Worker, context: DeskContext): Promise<Record<string, unknown>> {
    assertSessionName(request.name);
    checkWorkerBrief(request.brief);
    const main = await this.host.caller(context.caller);
    this.assertMain(main, request.parentInstance);
    this.assertCurrent(context);
    const attemptId = randomUUID();
    // 첫 입력 한 줄의 크기·모양은 프로세스를 만들기 «전에» 확정한다(UUID 길이는 고정이라 지금 값으로 잰다).
    buildWorkerInput({ parentInstance: request.parentInstance, taskId: request.taskId, attemptId }, request.brief);
    const previous = request.after === undefined ? undefined : this.attempts.get(request.after);
    // ★이름과 작업을 한 동기 구간에서 함께 선점한다(설계 «7.2» 1).
    const reserved = take(reserveTask(this.tasks.get(request.taskId), { requestId: context.requestId, parentInstance: request.parentInstance,
      ...(request.after !== undefined ? { after: request.after } : {}) },
    { nameTaken: this.host.nameTaken(request.name), ...(previous ? { previous, previousExited: !this.workers.has(previous.workerInstance) } : {}) }));
    this.tasks.set(request.taskId, reserved);
    this.host.claimName(request.name);
    const plan = planWorkerLaunch(request.tool);
    let worker: TermSession;
    try {
      worker = await this.host.spawnWorker(main, { name: request.name, cwd: request.cwd ?? main.spec.cwd, tool: request.tool, launch: plan.argv, rules: plan.rules,
        ...(request.project !== undefined ? { project: request.project } : {}), ...(request.cols !== undefined ? { cols: request.cols } : {}),
        ...(request.rows !== undefined ? { rows: request.rows } : {}) }, () => {
        // ★띄우기 직전 — 예약·총괄 생존·임대·기한을 다시 본다.
        if (this.tasks.get(request.taskId) !== reserved) throw new TermError("TERM_ATTEMPT_STALE", "The task reservation is gone; no worker was started.");
        this.assertMain(main, request.parentInstance);
        this.assertCurrent(context);
      });
    } catch (error) {
      this.restore(request.taskId, context.requestId);
      throw error;
    } finally {
      this.host.releaseName(request.name);
    }
    this.workers.set(worker.instance, worker);
    const assigned = assignTask(this.tasks.get(request.taskId), context.requestId, { taskId: request.taskId, attemptId,
      parentInstance: request.parentInstance, workerInstance: worker.instance, tool: request.tool }, request.brief, worker.screenCheck().no);
    if (!assigned.ok) {
      this.host.discard(worker);
      throw refused(assigned);
    }
    if (reserved.kind === "starting" && reserved.previous !== undefined) this.attempts.delete(reserved.previous);
    this.tasks.set(request.taskId, assigned.value.slot);
    this.attempts.set(attemptId, assigned.value.attempt);
    this.host.changed();
    return this.dispatched(await this.dispatch(attemptId, worker, main, context), worker);
  }

  /** 살아 있는 담당자에게 재개(설계 «3.3») — rework 검토를 받은 현재 시도에서 같은 작업자로 새 시도 하나와 첫 제출 한 건. */
  async continueTask(request: Extract<TermWorkerRequestBody, { op: "worker-continue" }>, context: DeskContext): Promise<Record<string, unknown>> {
    checkWorkerBrief(request.brief);
    const main = await this.host.caller(context.caller);
    const previous = this.attempts.get(request.attemptId);
    if (!previous || previous.taskId !== request.taskId) throw new TermError("TERM_ATTEMPT_STALE", "That is not an attempt of this task; check ainecto term mail status.");
    this.assertMain(main, previous.parentInstance);
    this.assertCurrent(context);
    const worker = this.host.live(previous.workerInstance);
    const attemptId = randomUUID();
    buildWorkerInput({ parentInstance: previous.parentInstance, taskId: previous.taskId, attemptId }, request.brief);
    const check = worker?.screenCheck();
    const next = take(continueTask(this.tasks.get(request.taskId), previous, { parentInstance: main.instance, attemptId, brief: request.brief,
      seen: check?.no ?? 0, workerAlive: worker !== undefined, locked: check?.needed ?? false }));
    this.tasks.set(request.taskId, next.slot);
    this.attempts.set(attemptId, next.attempt);
    // 요약으로 줄인 직전 시도는 지운다 — 아직 읽지 않은 참조가 있으면 근거를 위해 남긴다.
    if ("summary" in previous) this.attempts.delete(previous.attemptId);
    const done = await this.dispatch(attemptId, worker!, main, context);
    return { ...this.dispatched(done, worker!), previousAttemptId: previous.attemptId };
  }

  /** notSent(0바이트 미실행)만 같은 시도·판본에서 명시적 재전달(설계 «3.3»·«7.3»). */
  async redispatch(request: Extract<TermWorkerRequestBody, { op: "worker-dispatch" }>, context: DeskContext): Promise<Record<string, unknown>> {
    const main = await this.host.caller(context.caller);
    const attempt = this.attempts.get(request.attemptId);
    if (!attempt) throw new TermError("TERM_ATTEMPT_STALE", "No such attempt; check ainecto term mail status.");
    this.assertMain(main, attempt.parentInstance);
    this.assertCurrent(context);
    const worker = this.host.live(attempt.workerInstance);
    if (!worker || this.currentOf(worker.instance)?.attemptId !== attempt.attemptId) {
      throw new TermError("TERM_ATTEMPT_STALE", "The worker of this attempt has ended or moved on; nothing was sent.");
    }
    this.attempts.set(attempt.attemptId, take(reduceAttempt(attempt, { kind: "redispatch", version: request.version, seen: worker.screenCheck().no })));
    return this.dispatched(await this.dispatch(attempt.attemptId, worker, main, context), worker);
  }

  /** 조회(설계 «3.2»·«3.3») — 자기 세션(총괄·작업자·일반) 또는 사람의 --owner 조회. 과제 원문·수령표는 주지 않는다. */
  async status(request: { query: WorkerQuery }, context: DeskContext): Promise<unknown> {
    const { query } = request;
    if (query.ownerMain !== undefined) {
      await this.host.owner(context.owner, context.caller);
      const main = this.host.live(query.ownerMain);
      if (!main || main.role !== "main") throw new TermError("TERM_MAIN_REQUIRED", `No live coordinator session has the address ${query.ownerMain}.`);
      if (query.kind === "decisions") return { decisions: main.mailbox.decisions() };
      if (query.kind === "attempt") return this.attemptView(this.ownAttempt(query.attemptId, main.instance));
      return { address: main.instance, name: main.name, role: "main", ...this.counts(main) };
    }
    const session = await this.host.caller(context.caller);
    const base = { ...session.mailbox.status(), name: session.name, role: session.role, ...(session.spec.rules ? { rules: session.spec.rules } : {}) };
    if (session.role === "main") {
      if (query.kind === "decisions") return { decisions: session.mailbox.decisions() };
      if (query.kind === "attempt") return this.attemptView(this.ownAttempt(query.attemptId, session.instance));
      return { ...base, ...this.counts(session) };
    }
    const current = session.role === "sub" ? this.currentOf(session.instance) : undefined;
    if (query.kind === "decisions") throw new TermError("TERM_MAIN_REQUIRED", "Only a coordinator session has decisions.");
    if (query.kind === "attempt") {
      if (!current || current.attemptId !== query.attemptId) throw new TermError("TERM_ATTEMPT_STALE", "A worker can only see its current attempt.");
      return this.attemptView(current);
    }
    return { ...base, decisionCount: 0, deferredCount: 0, ...(current ? {
      ...(this.host.live(current.parentInstance) ? { parentInstance: current.parentInstance } : {}),
      taskId: current.taskId, attemptId: current.attemptId, tool: current.tool, stage: current.stage, dispatch: this.dispatchView(current, session),
    } : {}) };
  }

  /** 작업자의 사람 결정 질문(--needs-user) — 현재 총괄에게, 현재 시도로. 송신 번호는 04 와 한 순서. */
  async question(request: Extract<TermWorkerRequestBody, { op: "worker-question" }>, context: DeskContext): Promise<unknown> {
    const sender = await this.host.caller(context.caller);
    const attempt = this.attempts.get(request.attemptId);
    const recipient = this.host.live(request.to);
    return sender.mailbox.send(recipient?.mailbox, { to: request.to, seq: request.seq, type: "question", needsUser: true, taskId: attempt?.taskId ?? "",
      attemptId: request.attemptId, body: request.body }, () => this.assertReporter(sender, attempt, request.to));
  }

  /** 작업자 결과(done) — 시도 확정(running → review)과 결과 참조 배정을 같은 동기 구간에서(설계 «8.1» 4). */
  async done(request: Extract<TermWorkerRequestBody, { op: "worker-done" }>, context: DeskContext): Promise<unknown> {
    const sender = await this.host.caller(context.caller);
    const attempt = this.attempts.get(request.attemptId);
    const recipient = this.host.live(request.to);
    return sender.mailbox.send(recipient?.mailbox, { to: request.to, seq: request.seq, type: "done", taskId: attempt?.taskId ?? "",
      attemptId: request.attemptId, outcome: request.outcome, body: request.body }, (notice) => {
      const current = this.assertReporter(sender, attempt, request.to);
      if (!notice) throw new TermError("TERM_INTERNAL", "The result was not prepared; nothing was stored.");
      const finding = { kind: "done" as const, outcome: request.outcome, data: parseResultBody(request.body) };
      this.attempts.set(current.attemptId, take(reduceAttempt(current, { kind: "result", finding, notice, screenClear: !sender.screenCheck().needed })));
    });
  }

  /** 사람의 결정(설계 «8.2») — 답(작업자 수신함에 저장)과 질문 닫기를 함께, 또는 답 없이 닫기. 시도가 끝났거나 작업자가 없으면 닫기만. */
  async decide(request: Extract<TermWorkerRequestBody, { op: "worker-decide" }>, context: DeskContext): Promise<unknown> {
    await this.host.owner(context.owner, context.caller);
    const main = this.host.live(request.parentInstance);
    if (!main || main.role !== "main") throw new TermError("TERM_MAIN_REQUIRED", `No live coordinator session has the address ${request.parentInstance}.`);
    const question = main.mailbox.decisions().find((item) => item.mailId === request.mailId);
    if (!question) throw new TermError("TERM_MAIL_GONE", `No open decision has the id ${request.mailId}; nothing was changed.`);
    if (request.action.kind === "answer") {
      const attempt = this.attempts.get(question.attemptId);
      if (!attempt || attempt.stage !== "running" || this.currentOf(attempt.workerInstance)?.attemptId !== attempt.attemptId) {
        throw new TermError("TERM_ATTEMPT_STALE", "That attempt has ended; close the question with --dismiss instead.");
      }
    }
    return main.mailbox.resolveDecision(request.mailId, request.action, this.host.live(question.from)?.mailbox, question.attemptId);
  }

  /** 사람 검토(설계 «8.2») — 열린 결정이 남으면 보류 · accept 는 근거 있는 succeeded 만 · 먼저 확정한 한 건만. 검토가 다음 실행을 만들지 않는다. */
  async review(request: Extract<TermWorkerRequestBody, { op: "worker-review" }>, context: DeskContext): Promise<unknown> {
    await this.host.owner(context.owner, context.caller);
    const attempt = this.attempts.get(request.attemptId);
    const main = attempt && this.host.live(attempt.parentInstance);
    if (!attempt || !main) throw new TermError("TERM_ATTEMPT_STALE", "No such attempt under a live coordinator; nothing was changed.");
    const openDecisions = main.mailbox.decisions().filter((item) => item.attemptId === attempt.attemptId).length;
    this.attempts.set(attempt.attemptId, take(reduceAttempt(attempt, { kind: "review", decision: request.decision, openDecisions })));
    return { attemptId: attempt.attemptId, decision: request.decision, stage: "reviewed" };
  }

  /**
   * 세션의 실제 끝(설계 «7.4») — holder.sessionEnded 의 current 검사 «앞에서» 인스턴스별로 부른다. 작업자: 보고 전이면 review + unconfirmed 한 건
   * (holder 출처 report)·고아 슬롯 제거. 총괄: 시도·예약을 지우고 살아 있는 작업자의 담당만 고아로 남긴다(승격·후임 연결 없음). 던지지 않는다.
   */
  ended(session: TermSession): void {
    const instance = session.instance;
    this.workers.delete(instance);
    for (const attempt of [...this.attempts.values()]) {
      if (attempt.workerInstance !== instance || attempt.stage !== "running") continue;
      const main = this.host.live(attempt.parentInstance);
      if (!main) continue;
      try {
        main.mailbox.deliverResult({ from: instance, taskId: attempt.taskId, attemptId: attempt.attemptId, finding: { kind: "unconfirmed", reason: "missing-result" } },
          (notice: Notice) => {
            const next = observeWorkerExit(attempt, instance, notice);
            if (next) this.attempts.set(attempt.attemptId, next);
          });
      } catch {
        // 총괄 우편함이 이미 닫혔다(총괄도 끝나는 중) — 그 총괄의 시도는 곧 지워진다.
      }
    }
    for (const [taskId, slot] of [...this.tasks]) {
      if (slot.kind === "orphan" && slot.workerInstance === instance) this.tasks.delete(taskId);
    }
    if (session.role === "main") this.closeMain(instance);
    this.host.changed();
  }

  private closeMain(main: string): void {
    for (const [taskId, slot] of [...this.tasks]) {
      const attempt = slot.kind === "assigned" ? this.attempts.get(slot.attemptId) : undefined;
      const mine = slot.kind === "starting" ? slot.parentInstance === main : attempt?.parentInstance === main;
      if (!mine) continue;
      const next = orphanTask(slot, attempt, attempt !== undefined && this.workers.has(attempt.workerInstance));
      if (next) this.tasks.set(taskId, next);
      else this.tasks.delete(taskId);
    }
    for (const [attemptId, attempt] of [...this.attempts]) {
      if (attempt.parentInstance === main) this.attempts.delete(attemptId);
    }
  }

  /** 첫 제출 한 건 — 가드는 같은 시도·총괄 생존·임대를 본문 직전과 Enter 직전에 다시 본다. */
  private dispatch(attemptId: string, worker: TermSession, main: TermSession, context: DeskContext): Promise<Attempt> {
    const store: AttemptStore = { get: () => this.attempts.get(attemptId), set: (next) => this.attempts.set(attemptId, next) };
    return dispatchAttempt({ session: worker, store, deadline: context.deadline, origin: (checkNo) => context.origin(checkNo), signal: context.signal,
      guard: () => {
        this.assertMain(main, store.get()?.parentInstance ?? "");
        if (!context.origin().valid()) throw inputCancelled("the term daemon that sent it was replaced");
      } });
  }

  /** 생성·재개·재전달의 답 — 작업자 주소·시도·판본·전달 상태(과제 원문 없음). */
  private dispatched(attempt: Attempt, worker: TermSession): Record<string, unknown> {
    return { name: worker.name, instance: worker.instance, parentInstance: attempt.parentInstance, taskId: attempt.taskId, attemptId: attempt.attemptId,
      tool: attempt.tool, stage: attempt.stage, version: attempt.version, dispatch: this.dispatchView(attempt, this.host.live(worker.instance)),
      rules: planWorkerLaunch(attempt.tool).rules };
  }

  private dispatchView(attempt: Attempt, worker: TermSession | undefined): Record<string, unknown> {
    const { dispatch } = attempt;
    return { state: dispatch.state, ...("code" in dispatch && dispatch.code !== undefined ? { code: dispatch.code } : {}),
      ...(worker ? { check: worker.screenCheck() } : {}) };
  }

  /** 시도 한 건의 근거·검토·반영 상태(설계 «3.2» status --attempt) — 수령표·과제 원문은 없다. */
  private attemptView(attempt: Attempt): Record<string, unknown> {
    const worker = this.host.live(attempt.workerInstance);
    return {
      taskId: attempt.taskId, attemptId: attempt.attemptId, workerInstance: attempt.workerInstance, tool: attempt.tool, stage: attempt.stage,
      version: attempt.version, workerState: this.workerState(attempt.workerInstance), dispatch: this.dispatchView(attempt, worker),
      ...("decision" in attempt ? { decision: attempt.decision } : {}),
      ...("summary" in attempt ? { summary: attempt.summary } : {}),
      ...("finding" in attempt ? { delivery: attempt.notice.delivery, ...(attempt.finding.kind === "done"
        ? { outcome: attempt.finding.outcome, data: attempt.finding.data } : { reason: attempt.finding.reason }) } : {}),
    };
  }

  /** 총괄 요약의 수 — 열린 결정·보류 결과와 담당자별 작업. */
  private counts(main: TermSession): Record<string, unknown> {
    const mine = [...this.attempts.values()].filter((attempt) => attempt.parentInstance === main.instance);
    const deferred = mine.filter((attempt) => "notice" in attempt && attempt.notice.delivery === "deferred").map((attempt) => attempt.attemptId);
    const tasks = [...this.tasks].flatMap(([taskId, slot]) => {
      if (slot.kind === "starting") return slot.parentInstance === main.instance ? [{ taskId, stage: "starting" }] : [];
      const attempt = slot.kind === "assigned" ? this.attempts.get(slot.attemptId) : undefined;
      if (!attempt || attempt.parentInstance !== main.instance) return [];
      return [{ taskId, attemptId: attempt.attemptId, workerInstance: attempt.workerInstance, tool: attempt.tool, stage: attempt.stage, version: attempt.version,
        workerState: this.workerState(attempt.workerInstance), dispatch: this.dispatchView(attempt, this.host.live(attempt.workerInstance)),
        ...("decision" in attempt ? { decision: attempt.decision } : {}) }];
    });
    return { decisionCount: main.mailbox.decisions().length, deferredCount: deferred.length, tasks, deferredAttemptIds: deferred };
  }

  private workerState(instance: string): "live" | "stopping" | "exited" {
    if (this.host.live(instance)) return "live";
    return this.workers.has(instance) ? "stopping" : "exited";
  }

  /** 그 작업자의 현재 시도 — 그 작업의 슬롯이 이 시도를 가리킬 때만. */
  private currentOf(workerInstance: string): Attempt | undefined {
    for (const [taskId, slot] of this.tasks) {
      if (slot.kind !== "assigned") continue;
      const attempt = this.attempts.get(slot.attemptId);
      if (attempt?.workerInstance === workerInstance && attempt.taskId === taskId) return attempt;
    }
    return undefined;
  }

  private ownAttempt(attemptId: string, main: string): Attempt {
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.parentInstance !== main) throw new TermError("TERM_ATTEMPT_STALE", "No such attempt of this coordinator.");
    return attempt;
  }

  /** 작업자 전용 보고를 지금 받나 — 그 시도의 현재 작업자·현재 총괄에게·전달 상태(설계 «8.1» 3). 받으면 그 시도. */
  private assertReporter(sender: TermSession, attempt: Attempt | undefined, to: string): Attempt {
    // 작업자가 아니면 시도가 있든 없든 같은 답 — 시도 번호를 더듬어 볼 수 없게 역할을 먼저 본다.
    if (sender.role !== "sub") throw new TermError("TERM_MAIL_WORKER_ONLY", "Only a worker session can send this; nothing was stored.");
    if (!attempt || this.currentOf(attempt.workerInstance)?.attemptId !== attempt.attemptId) {
      throw new TermError("TERM_ATTEMPT_STALE", "That is not the current attempt; check ainecto term mail status.");
    }
    const role = workerCaller(this.facts(sender), attempt.workerInstance);
    if (role) throw role;
    if (to !== attempt.parentInstance) throw new TermError("TERM_MAIL_WORKER_ONLY", "Questions for a person and results go to the coordinator of this attempt.");
    const refusal = canReport(attempt, sender.instance, !sender.screenCheck().needed);
    if (refusal) throw refused(refusal);
    return attempt;
  }

  private assertMain(main: TermSession, parentInstance: string): void {
    const refusal = mainCaller(this.facts(main), parentInstance);
    if (refusal) throw refusal;
  }

  /** 임대·기한이 그대로인가 — 마지막 await 뒤에 본다. */
  private assertCurrent(context: DeskContext): void {
    if (Date.now() >= context.deadline) throw inputExpired();
    if (!context.origin().valid()) throw inputCancelled("the term daemon that sent it was replaced");
  }

  private facts(session: TermSession): RoleFacts {
    const kind = session.info().kind;
    return { instance: session.instance, role: session.role, ...(kind !== undefined ? { kind } : {}), accepting: session.mailbox.status().accepting,
      alive: session.alive && this.host.live(session.instance) === session };
  }

  /** 예약 실패 — 자기 예약만 풀고 대체였으면 직전 담당을 되돌린다. */
  private restore(taskId: string, requestId: string): void {
    const back = releaseTask(this.tasks.get(taskId), requestId);
    if (back) this.tasks.set(taskId, back);
    else this.tasks.delete(taskId);
  }

  private resultSource(main: string): ResultSource {
    const update = (mailId: string, delivery: "queued" | "cleared"): void => {
      for (const attempt of this.attempts.values()) {
        if (attempt.parentInstance !== main || !("notice" in attempt) || attempt.notice.mailId !== mailId) continue;
        const next = reduceAttempt(attempt, { kind: "notice", delivery });
        if (next.ok) this.attempts.set(attempt.attemptId, next.value);
        return;
      }
    };
    return {
      deferred: () => [...this.attempts.values()].flatMap((attempt) => attempt.parentInstance === main && "finding" in attempt && attempt.notice.delivery === "deferred"
        ? [{ notice: attempt.notice, ref: { from: attempt.workerInstance, taskId: attempt.taskId, attemptId: attempt.attemptId, finding: attempt.finding } }] : []),
      promoted: (mailId) => update(mailId, "queued"),
      cleared: (mailId) => update(mailId, "cleared"),
    };
  }
}
