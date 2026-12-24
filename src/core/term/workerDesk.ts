import { randomUUID } from "node:crypto";
import { MODE_MINE } from "./agentLaunchModel";
import { mainCaller, workerCaller, type LineageEntry, type RoleFacts } from "./caller";
import { processAlive } from "../os/launch";
import { inputCancelled, inputExpired, TermError } from "./errors";
import { parseResultBody, type DecideAction, type DecisionSource, type MailType, type Outcome, type Notice, type ResultSource, type WakeCandidate } from "./mailbox";
import { withMailTool, type MailLaunchFacts, type MailSetup, type MailSkip } from "./mailLaunch";
import type { MailFlowView } from "./mailView";
import type { InterruptReceipt } from "./mailWake";
import type { PairDesk } from "./pairDesk";
import { sameOwner, type MailFlowAction, type OwnerProof, type TermWorkerRequestBody, type WorkerQuery } from "./protocol";
import type { InputOrigin, TermSession } from "./session";
import { assertSessionName } from "./sessionName";
import { buildWorkerInput, checkWorkerBrief, planWorkerLaunch, type TermAgentTool, type TermRulesInfo } from "./termRules";
import { fullAccessMode, webModeArgs } from "./webLaunch";
import { dispatchAttempt, type AttemptStore } from "./workerDispatch";
import {
  assignTask, canExchange, canReport, continueTask, observeWorkerExit, orphanTask, reduceAttempt, releaseTask, reserveTask,
  type Attempt, type Refusal, type TaskSlot, type Verdict,
} from "./workerAttempt";
import type { Errand } from "./workerStops";
import { revokeTrust } from "./workerTrust";
import { trustWorktree, type WorkerFolder } from "./workerWorktree";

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
  spawnWorker(main: TermSession, spec: { name: string; cwd: string; tool: TermAgentTool; launch: string[]; rules: TermRulesInfo; mail: MailSetup; project?: string;
    cols?: number; rows?: number }, beforeSpawn: () => void): Promise<TermSession>;
  /** 이 도구에 우편 도구를 붙일 재료(서버 이름·이 holder 의 실행 배열 · Codex·agy 는 도움말 확인) — 남은 기한 안에서. */
  mailFacts(tool: TermAgentTool, at: { cwd: string; env: Record<string, string> }, context: Pick<DeskContext, "deadline" | "signal">): Promise<MailLaunchFacts>;
  /** 묶인 세션이면 지금 등록된 PC 연결이 같은 소유자의 것인가(묶이지 않은 세션은 늘 참) — 자동 수신과 도구 수령 전에 본다. */
  linked(session: TermSession): boolean;
  /** 만들었으나 배정하지 못한 작업자를 끝낸다(holder 의 kill 과 같은 길 — 끝 기록·표·매니페스트). */
  discard(worker: TermSession): void;
  /** 사람 전용 op 의 소유자 확인(설계 «5.1» 4) — 아니면 TERM_OWNER_REQUIRED 로 던진다. */
  owner(proof: OwnerProof | undefined, caller: LineageEntry[] | undefined): Promise<void>;
  /** 고른 모델·추론 수준의 실행 인자(AgentDesk.workerModel) — 이 PC 의 도구가 받지 않는 값이면 던진다. */
  modelArgs(tool: TermAgentTool, selection: { model: string; effort?: string }, at: { cwd: string; env: Record<string, string> }, context: DeskContext): Promise<readonly string[]>;
  /** 지금 이 세션을 웹 알림으로 깨워도 되나(notifyDesk — 구독한 소유자로 PC 가 연결돼 있다). */
  hears(session: TermSession): boolean;
  /** 방금 저장한 우편으로 그 작업자의 차례에 끼어든다(MailWake.interrupt) — 저장과 같은 동기 구간에서 부른다. */
  interrupt(worker: TermSession, mailId: string, deadline: number): Promise<InterruptReceipt>;
  /** 사람이 이은 상대들(pairDesk) — status 에 더할 칸 · 이어진 세션인가 · 상대에게 한 건. */
  peers: Pick<PairDesk, "peers" | "has" | "send">;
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
  /** 넣기 출처(연결·임대 세대·남은 기한). valid() 가 거짓이면 임대가 바뀌었다. */
  origin(): InputOrigin;
}

/** 시도 지정 일반 글 한 건 — 총괄의 답·추가 지시, 작업자의 진행·질문. */
export interface AttemptMail {
  to: string;
  seq: number;
  type: MailType;
  attemptId: string;
  replyTo?: string;
  body: string;
  /** 총괄이 자기 작업자의 지금 차례를 멈추고 이 글을 다음 입력으로 넣는다. */
  interrupt?: true;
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
  /** 작업자 → 지금 시도를 시작할 때까지 사람이 넣은 입력의 누계 — 그 뒤 하나라도 늘었으면(보고 앞이든 뒤든) 사람이 쓰는 세션이라 저절로 닫지 않는다({@link finished}). */
  private readonly begun = new Map<string, number>();
  /** 이어 열 수 있는 작업자(Claude) → 띄운 요청(과제 원문 없음)과 대화 번호 — 닫힌 뒤 후속 일이 오면 같은 대화로 다시 연다({@link continueTask}). */
  private readonly launches = new Map<string, { request: Omit<Worker, "brief" | "after">; conversation?: string }>();
  /** 세션 인스턴스 → 등록된 우편 도구 자식(pid·생성 시각). 도구 호출은 이 자식에서만 받는다. */
  private readonly tools = new Map<string, Set<string>>();

  /** 끼어들기 영수증 — 같은 번호를 다시 보내면 처음 결과를 준다(멈추는 키를 또 누르지 않는다). */
  private readonly interrupts = new WeakMap<object, Promise<InterruptReceipt>>();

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

  /**
   * 작업자 생성 + 첫 제출(설계 «7.2») — 예약·등록·준비·제출을 한 요청으로. 프로세스를 만든 뒤의 전달 실패는 시도 기록으로 돌려준다.
   * resume = 닫힌 Claude 작업자의 대화 번호 — 그 대화를 이어 연다.
   */
  async start(request: Worker, context: DeskContext, resume?: string): Promise<Record<string, unknown>> {
    assertSessionName(request.name);
    checkWorkerBrief(request.brief);
    const main = await this.host.caller(context.caller);
    this.assertMain(main, request.parentInstance);
    const cwd = request.cwd ?? main.spec.cwd;
    // 웹 목록은 프로젝트로 거른다 — 따로 정하지 않은 작업자는 총괄과 같은 프로젝트에 보인다.
    const project = request.project ?? main.spec.project;
    const at = { cwd, env: main.spec.env };
    const [mail, model] = await Promise.all([this.host.mailFacts(request.tool, at, context), request.model === undefined ? []
      : this.host.modelArgs(request.tool, { model: request.model, ...(request.effort !== undefined ? { effort: request.effort } : {}) }, at, context)]);
    this.assertMain(main, request.parentInstance);
    this.assertCurrent(context);
    const attemptId = randomUUID();
    // 첫 입력 한 줄의 크기·모양은 프로세스를 만들기 «전에» 확정한다(UUID 길이는 고정이라 지금 값으로 잰다).
    buildWorkerInput({ parentInstance: request.parentInstance, taskId: request.taskId, attemptId }, request.brief);
    const previous = request.after === undefined ? undefined : this.attempts.get(request.after);
    const openDecisions = previous ? this.openDecisions(main, previous) : 0;
    // ★이름과 작업을 한 동기 구간에서 함께 선점한다(설계 «7.2» 1).
    const reserved = take(reserveTask(this.tasks.get(request.taskId), { requestId: context.requestId, parentInstance: request.parentInstance,
      ...(request.after !== undefined ? { after: request.after } : {}) },
    { nameTaken: this.host.nameTaken(request.name), ...(previous ? { previous, previousExited: !this.workers.has(previous.workerInstance), openDecisions } : {}) }));
    this.tasks.set(request.taskId, reserved);
    this.host.claimName(request.name);
    const conversation = request.tool === "claude" ? resume ?? randomUUID() : resume;
    // 권한 칸이 없으면(그 칸을 모르는 CLI) 도구의 설정 그대로다. «모두 허용»을 모르는 agy 도 그렇게 열고, 답의 permission 으로 알린다.
    const permission = request.permission === undefined
      || (request.tool === "agy" && request.permission === fullAccessMode("agy") && !mail.agy?.fullAccess) ? MODE_MINE : request.permission;
    const plan = withMailTool(planWorkerLaunch(request.tool, conversation === undefined ? undefined : { id: conversation, resume: resume !== undefined },
      [...webModeArgs(request.tool, permission), ...model]), request.tool, mail);
    let worker: TermSession;
    let worktree: WorkerFolder | undefined;
    try {
      if (request.branch !== undefined) worktree = await trustWorktree(request.tool, cwd, request.branch, main.spec.env);
      worker = await this.host.spawnWorker(main, { name: request.name, cwd, tool: request.tool, launch: plan.argv, rules: plan.rules, mail: plan.mail,
        ...(project !== undefined ? { project } : {}), ...(request.cols !== undefined ? { cols: request.cols } : {}),
        ...(request.rows !== undefined ? { rows: request.rows } : {}) }, () => {
        // ★띄우기 직전 — 예약·총괄 생존·임대·기한을 다시 본다.
        if (this.tasks.get(request.taskId) !== reserved) throw new TermError("TERM_ATTEMPT_STALE", "The task reservation is gone; no worker was started.");
        this.assertMain(main, request.parentInstance);
        this.assertCurrent(context);
      });
    } catch (error) {
      this.restore(request.taskId, context.requestId);
      if (worktree?.trusted) await revokeTrust(worktree.trusted);
      throw error;
    } finally {
      this.host.releaseName(request.name);
    }
    this.workers.set(worker.instance, worker);
    worker.keepOpen = request.keepOpen === true;
    const assigned = assignTask(this.tasks.get(request.taskId), context.requestId, { taskId: request.taskId, attemptId,
      parentInstance: request.parentInstance, workerInstance: worker.instance, tool: request.tool,
      ...(worktree ? { worktree } : {}) }, request.brief);
    if (!assigned.ok) {
      this.host.discard(worker);
      throw refused(assigned);
    }
    this.tasks.set(request.taskId, assigned.value.slot);
    this.attempts.set(attemptId, assigned.value.attempt);
    this.begun.set(worker.instance, 0);
    if (previous) {
      this.launches.delete(previous.workerInstance);
      this.forgetReplaced(previous.attemptId);
    }
    const { brief: _brief, after: _after, ...launched } = request;
    this.launches.set(worker.instance, { request: launched, ...(conversation !== undefined ? { conversation } : {}) });
    this.host.changed();
    return { ...this.dispatched(await this.dispatch(attemptId, worker, main, context), worker), permission };
  }

  /**
   * 같은 담당자에게 재개(설계 «3.3») — 종결한 현재 시도에서 같은 작업자로 새 시도 하나와 첫 제출 한 건. 결과를 보고하고 닫힌 작업자면 이어 열 수 있을 때(Claude · 대화 번호를 읽은 agy)
   * 같은 이름·폴더·대화로 다시 열고(대체 --after 와 같은 길), 아니면 새 작업자를 열라고 거절한다.
   */
  async continueTask(request: Extract<TermWorkerRequestBody, { op: "worker-continue" }>, context: DeskContext): Promise<Record<string, unknown>> {
    checkWorkerBrief(request.brief);
    const main = await this.host.caller(context.caller);
    const previous = this.attempts.get(request.attemptId);
    if (!previous || previous.taskId !== request.taskId) throw new TermError("TERM_ATTEMPT_STALE", "That is not an attempt of this task; check ainecto term mail status.");
    this.assertMain(main, previous.parentInstance);
    this.assertCurrent(context);
    const worker = this.host.live(previous.workerInstance);
    if (!worker && this.workers.has(previous.workerInstance)) throw new TermError("TERM_TASK_BUSY", "That worker session is still closing; nothing was sent. Run this again.");
    const reported = previous.stage === "settled" && previous.finding.kind === "done";
    const closed = worker || !reported ? undefined : this.launches.get(previous.workerInstance);
    if (closed?.conversation !== undefined) {
      const reopened = await this.start({ ...closed.request, after: previous.attemptId, brief: request.brief }, context, closed.conversation);
      return { ...reopened, previousAttemptId: previous.attemptId };
    }
    const attemptId = randomUUID();
    buildWorkerInput({ parentInstance: previous.parentInstance, taskId: previous.taskId, attemptId }, request.brief);
    const next = take(continueTask(this.tasks.get(request.taskId), previous, { parentInstance: main.instance, attemptId, brief: request.brief,
      workerAlive: worker !== undefined, openDecisions: this.openDecisions(main, previous) }));
    this.tasks.set(request.taskId, next.slot);
    this.attempts.set(attemptId, next.attempt);
    this.begun.set(worker!.instance, worker!.handled());
    this.forgetReplaced(previous.attemptId);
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
    this.attempts.set(attempt.attemptId, take(reduceAttempt(attempt, { kind: "redispatch", version: request.version })));
    return this.dispatched(await this.dispatch(attempt.attemptId, worker, main, context), worker);
  }

  /** 조회(설계 «3.2»·«3.3») — 자기 세션(총괄·작업자·일반) 또는 사람의 --owner 조회. 과제 원문·수령표는 주지 않는다. */
  async status(request: { query: WorkerQuery }, context: DeskContext): Promise<unknown> {
    const { query } = request;
    if (query.ownerMain !== undefined) {
      await this.host.owner(context.owner, context.caller);
      const main = this.host.live(query.ownerMain);
      if (!main || main.role !== "main") throw new TermError("TERM_MAIN_REQUIRED", `No live coordinator session has the address ${query.ownerMain}.`);
      if (query.kind === "decisions") return main.mailbox.decisionLog();
      if (query.kind === "attempt") return this.attemptView(this.ownAttempt(query.attemptId, main.instance));
      return { address: main.instance, name: main.name, role: "main", ...this.counts(main) };
    }
    return this.statusOf(await this.host.caller(context.caller), query);
  }

  /** 그 세션의 자기 조회 — CLI 와 우편 도구가 같은 답을 받는다. */
  private statusOf(session: TermSession, query: WorkerQuery): unknown {
    const notices = session.mailbox.shownNotices();
    const base = { ...session.mailbox.status(), ...(notices.length > 0 ? { notices } : {}), name: session.name, role: session.role,
      mailTool: this.mailTool(session), ...(session.spec.rules ? { rules: session.spec.rules } : {}), ...this.host.peers.peers(session) };
    if (session.role === "main") {
      if (query.kind === "decisions") return session.mailbox.decisionLog();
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
      taskId: current.taskId, attemptId: current.attemptId, tool: current.tool, stage: current.stage, dispatch: this.dispatchView(current),
    } : {}) };
  }

  /** 시도 지정 일반 글(총괄 자동 수신 설계 «2» 3) — 상대는 관계에서 찾아 --to 와 대조하고, 현재 시도인지 저장 직전에 확인한다. */
  async exchange(mail: AttemptMail, context: DeskContext): Promise<unknown> {
    return this.sendLetter(await this.host.caller(context.caller), mail, context);
  }

  private async sendLetter(sender: TermSession, mail: AttemptMail, context: DeskContext): Promise<unknown> {
    const { attemptId, ...letter } = mail;
    const attempt = this.attempts.get(attemptId);
    const worker = this.host.live(mail.to);
    let fresh = false;
    const receipt = sender.mailbox.send(worker?.mailbox, { ...letter, attempt: { taskId: attempt?.taskId ?? "", attemptId } }, () => {
      this.assertExchange(sender, attempt, mail);
      fresh = true;
    });
    if (fresh && sender.role === "main") this.answered(attemptId, mail.replyTo);
    if (fresh && sender.role === "sub" && mail.type === "question") this.asks(attemptId, receipt.mailId);
    if (!mail.interrupt) return receipt;
    // ★저장부터 여기까지 양보가 없다 — 자동 안내가 도는 차례에 먼저 들어가지 않는다.
    const known = this.interrupts.get(receipt);
    const work = known ?? (worker ? this.host.interrupt(worker, receipt.mailId, context.deadline)
      : Promise.resolve<InterruptReceipt>({ interrupt: "unknown", interruptReason: "the worker session ended" }));
    if (!known) this.interrupts.set(receipt, work);
    return { ...receipt, ...(await work) };
  }

  /** 작업자의 사람 결정 질문(--needs-user) — 현재 총괄에게, 현재 시도로. 송신 번호는 04 와 한 순서. */
  async question(request: Extract<TermWorkerRequestBody, { op: "worker-question" }>, context: DeskContext): Promise<unknown> {
    return this.sendDecision(await this.host.caller(context.caller), request);
  }

  private sendDecision(sender: TermSession, request: Omit<AttemptMail, "type" | "replyTo">): unknown {
    const attempt = this.attempts.get(request.attemptId);
    const recipient = this.host.live(request.to);
    let fresh = false;
    const receipt = sender.mailbox.send(recipient?.mailbox, { to: request.to, seq: request.seq, type: "question", needsUser: true, taskId: attempt?.taskId ?? "",
      attemptId: request.attemptId, body: request.body }, () => {
      this.assertReporter(sender, attempt, request.to);
      fresh = true;
    });
    if (fresh) this.asks(request.attemptId, receipt.mailId);
    return receipt;
  }

  /** 작업자가 질문했다 — 그 시도는 이 질문의 답을 기다린다(workerStops). */
  private asks(attemptId: string, mailId: string): void {
    const attempt = this.attempts.get(attemptId);
    if (attempt) this.attempts.set(attemptId, { ...attempt, asked: mailId });
  }

  /** 그 질문에 답했거나 답 없이 닫았다 — 기다리던 질문이면 풀린다. */
  private answered(attemptId: string, mailId: string | undefined): void {
    const attempt = this.attempts.get(attemptId);
    if (attempt?.asked === undefined || attempt.asked !== mailId) return;
    const { asked: _asked, ...rest } = attempt;
    this.attempts.set(attemptId, rest);
  }

  /** 멈췄는지 지켜볼 작업자의 지금 일(workerStops) — 살아 있는 총괄이 맡긴 실행 중인 시도가 있을 때만. */
  errand(worker: TermSession): Errand | undefined {
    const attempt = worker.role === "sub" && this.host.live(worker.instance) ? this.currentOf(worker.instance) : undefined;
    const main = attempt && this.host.live(attempt.parentInstance);
    return attempt?.stage === "running" && main ? { attempt, main, heard: worker.mailbox.heard(attempt.attemptId) } : undefined;
  }

  /** 작업자 결과(done) — 시도 확정(running → settled)과 결과 참조 배정을 같은 동기 구간에서(설계 «8.1» 4). */
  async done(request: Extract<TermWorkerRequestBody, { op: "worker-done" }>, context: DeskContext): Promise<unknown> {
    return this.sendResult(await this.host.caller(context.caller), request);
  }

  private sendResult(sender: TermSession, request: Omit<AttemptMail, "type" | "replyTo"> & { outcome: Outcome }): unknown {
    const attempt = this.attempts.get(request.attemptId);
    const recipient = this.host.live(request.to);
    const receipt = sender.mailbox.send(recipient?.mailbox, { to: request.to, seq: request.seq, type: "done", taskId: attempt?.taskId ?? "",
      attemptId: request.attemptId, outcome: request.outcome, body: request.body }, (notice) => {
      const current = this.assertReporter(sender, attempt, request.to);
      if (!notice) throw new TermError("TERM_INTERNAL", "The result was not prepared; nothing was stored.");
      const finding = { kind: "done" as const, outcome: request.outcome, data: parseResultBody(request.body) };
      this.attempts.set(current.attemptId, take(reduceAttempt(current, { kind: "result", finding, notice })));
    });
    // agy 는 번호를 미리 정해 줄 수 없다 — 결과를 보고한 그 대화를 살아 있을 때 읽어 둔다. 못 읽으면 닫힌 뒤 이어 열지 않을 뿐이다.
    const launched = this.launches.get(sender.instance);
    if (launched?.request.tool === "agy") {
      void sender.agyConversation().then((id) => {
        if (id !== undefined) launched.conversation = id;
      });
    }
    return receipt;
  }

  /**
   * 시도 관계의 우편(mail-flow · 총괄 자동 수신 설계 «3») — CLI 의 시도 지정 글(letter), 또는 세션 전용 도구의 동작. 도구 동작은 매번 OS 계보로 찾은 세션과
   * 그 세션에 등록된 자식(호출 프로세스)을 함께 본다. 도구가 상대 주소를 주장하지 않는다 — 시도에서 찾는다.
   */
  async flow(action: MailFlowAction, context: DeskContext, interrupt?: true): Promise<unknown> {
    const urgent = interrupt ? { interrupt } : {};
    if (action.kind === "letter") {
      const { kind: _kind, ...mail } = action;
      return this.exchange({ ...mail, ...urgent }, context);
    }
    const session = await this.host.caller(context.caller);
    if (action.kind === "peer") {
      const { kind: _kind, ...mail } = action;
      return this.host.peers.send(session, mail);
    }
    const child = context.caller?.[0];
    const key = child ? `${child.pid} ${child.started}` : "";
    const { mail } = session.spec;
    if (action.kind === "register") {
      if (!mail || !("server" in mail) || mail.server !== action.server || child?.pid === session.info().pid) {
        throw new TermError("TERM_MAIL_CALLER_UNVERIFIED", "This mail tool was not prepared for the session it runs in; it was not registered.");
      }
      this.tools.set(session.instance, (this.tools.get(session.instance) ?? new Set()).add(key));
      this.host.changed();
      session.notifyWatchers();
      return { registered: true, address: session.instance };
    }
    if (!this.tools.get(session.instance)?.has(key)) {
      throw new TermError("TERM_MAIL_CALLER_UNVERIFIED", "This mail tool is not registered for the session it runs in; use ainecto term mail instead.");
    }
    if (!this.host.linked(session)) {
      throw new TermError("TERM_MAIL_CALLER_UNVERIFIED", "This PC is not connected as the owner of this session now; nothing was read or changed.");
    }
    switch (action.kind) {
      case "status":
        return this.statusOf(session, action.attemptId !== undefined ? { kind: "attempt", attemptId: action.attemptId }
          : { kind: action.decisions ? "decisions" : "summary" });
      case "take":
        return session.mailbox.take(action.noticeId, action.after);
      case "ack":
        return session.mailbox.ack(action.receipt);
      case "send": {
        const attempt = this.attempts.get(action.attemptId);
        const to = attempt && (attempt.parentInstance === session.instance ? attempt.workerInstance
          : attempt.workerInstance === session.instance ? attempt.parentInstance : undefined);
        if (to === undefined) throw new TermError("TERM_ATTEMPT_STALE", "That is not an attempt of this session; check status.");
        if (action.type === "done") return this.sendResult(session, { ...action, to });
        if (action.type === "question" && action.needsUser) return this.sendDecision(session, { ...action, to });
        const { seq, type, attemptId, body } = action;
        return this.sendLetter(session, { to, seq, type, attemptId, body, ...("replyTo" in action && action.replyTo !== undefined ? { replyTo: action.replyTo } : {}),
          ...urgent }, context);
      }
    }
  }

  /** 자동 수신의 준비 — ready(도구가 등록됨 · CLI 로 읽는 agy 는 늘) · starting(붙였지만 아직 등록 전) · manual(사유와 함께 CLI 로 확인). */
  mailTool(session: TermSession): { state: "ready" | "starting" } | { state: "manual"; reason: MailSkip } {
    const { mail } = session.spec;
    if (!mail || "skip" in mail) return { state: "manual", reason: mail?.skip ?? "plain" };
    if ("cli" in mail) return { state: "ready" };
    // 등록한 자식이 끝났으면(도구가 서버를 다시 띄우는 중) 새 자식이 등록할 때까지 준비된 것이 아니다.
    const children = [...(this.tools.get(session.instance) ?? [])];
    return { state: children.some((key) => processAlive(Number(key.split(" ")[0]))) ? "ready" : "starting" };
  }

  /** 봉인 화면의 우편 진행 — 총괄·작업자·이어진 세션과, 연결은 끝났지만 누르지 않을 안내 줄이 아직 입력칸에 남은 세션에게만. */
  flowView(session: TermSession): MailFlowView | undefined {
    const { mailbox } = session;
    if (session.role !== "main" && session.role !== "sub" && !this.host.peers.has(session) && !mailbox.noticeViews().some(({ noticeId }) => mailbox.stray(noticeId))) return undefined;
    const tool = this.mailTool(session);
    return { tool: tool.state, ...(tool.state === "manual" ? { reason: tool.reason } : {}), ...mailbox.flow() };
  }

  /** 자동 안내를 쓸 수 있는 관계인가(총괄 자동 수신 «2») — 준비된 도구·같은 소유자의 연결. 작업자는 첫 과제 전달이 끝난 뒤에만(끼어들지 않는다). */
  receives(session: TermSession): boolean {
    if (this.mailTool(session).state !== "ready" || !this.host.linked(session)) return false;
    if (session.role !== "sub") return true;
    const dispatch = this.currentOf(session.instance)?.dispatch.state;
    return dispatch === "submitted" || dispatch === "partial" || dispatch === "unknown";
  }

  /**
   * 이 세션의 변화로 저절로 닫을 후보(autoClose) — 작업자면 자기 자신, 총괄이면 그 작업자들. 결과(done)를 보고했고 · 총괄이 그 결과를 확인(ack)한 뒤 자기 턴까지 끝냈고
   * (후속 일을 줄 틈 — 유예 시간을 두지 않는 까닭) · 남기라고 하지 않았고 · 지금 시도 중에 사람이 입력하지 않았고 · 안 읽은 우편이 없다. 조용한지는 세션이 정한다.
   */
  finished(session: TermSession): TermSession[] {
    if (session.role === "main" && !session.turnEnded()) return [];
    return (session.role === "main" ? [...this.begun.keys()] : [session.instance]).flatMap((instance) => this.host.live(instance) ?? []).filter((worker) => {
      if (worker.keepOpen || this.begun.get(worker.instance) !== worker.handled() || worker.mailbox.status().pending > 0) return false;
      const attempt = this.currentOf(worker.instance);
      return attempt?.stage === "settled" && attempt.notice.delivery === "cleared" && this.host.live(attempt.parentInstance)?.turnEnded() === true;
    });
  }

  /** 지금 알릴 묶음 — 깨움 사유가 있을 때만, 진행까지 수신 순서로. 작업자에게는 진행 중인 시도의 글과 구독한 웹 알림만. 연결한 상대의 글도 여기로 온다. */
  wakeBatch(session: TermSession): WakeCandidate[] {
    const current = session.role === "sub" ? this.currentOf(session.instance) : undefined;
    const hears = this.host.hears(session);
    const items = session.mailbox.candidates().filter((item) => (item.kind === "notification" ? hears
      : session.role !== "sub" || (current?.stage === "running" && item.attemptId === current.attemptId)));
    return this.wakes(session, items) ? items : [];
  }

  /**
   * 이 건들에 깨움 사유가 있나 — 연결한 상대의 글은 늘 · 총괄: 결과·웹 알림·보고 없는 종료·전달 확인·열린 사람 판단·진행 중인 시도의 답하지 않은 질문. 작업자: 총괄의 답·지시와 사람의 답·웹 알림.
   * 진행만 있거나 이미 끝난 시도의 일반 질문만 있으면 깨우지 않는다.
   */
  wakes(session: TermSession, items: readonly WakeCandidate[]): boolean {
    if (session.role === "sub") return items.length > 0;
    return items.some((item) => item.pairId !== undefined || item.kind === "done" || item.kind === "notification" || item.source === "holder"
      || (item.kind === "question" && item.decision !== "closed" && item.answeredBy === undefined
        && (item.needsUser === true || (item.attemptId !== undefined && this.attempts.get(item.attemptId)?.stage === "running"))));
  }

  /** 작업자 안내의 제출이 확인되지 않는다 — 그 시도가 아직 지금 일이면 총괄에게 전달 확인 질문 한 건. 총괄 자신의 안내면 상태로만 남는다. 넣었으면 참. */
  noticeMissed(session: TermSession, attemptId: string | undefined): boolean {
    const attempt = session.role === "sub" ? this.currentOf(session.instance) : undefined;
    if (!attempt || attempt.attemptId !== attemptId || attempt.stage !== "running" || !session.alive) return false;
    return this.host.live(attempt.parentInstance)?.mailbox.deliverCheck({ from: session.instance, taskId: attempt.taskId, attemptId }) ?? false;
  }

  /** 사람의 결정(설계 «8.2») — 답(작업자 수신함에 저장)과 질문 닫기를 함께, 또는 답 없이 닫기. 시도가 끝났거나 작업자가 없으면 닫기만. */
  async decide(request: Extract<TermWorkerRequestBody, { op: "worker-decide" }>, context: DeskContext): Promise<unknown> {
    await this.host.owner(context.owner, context.caller);
    const main = this.host.live(request.parentInstance);
    if (!main || main.role !== "main") throw new TermError("TERM_MAIN_REQUIRED", `No live coordinator session has the address ${request.parentInstance}.`);
    return this.closeDecision(main, request.mailId, request.action, "owner");
  }

  /** 총괄이 전하는 사용자의 답 — 부른 총괄 자신의 열린 결정 질문에만. 사람의 결정과 같은 길로 닫고, 온 길만 다르게 남긴다. */
  async relay(request: Extract<TermWorkerRequestBody, { op: "worker-relay" }>, context: DeskContext): Promise<unknown> {
    const main = await this.host.caller(context.caller);
    this.assertMain(main, main.instance);
    if (request.userAnswer.trim() === "") throw new TermError("TERM_MAIL_EMPTY", "The user's answer is empty. Ask the user first; nothing was stored.");
    return this.closeDecision(main, request.replyTo, { kind: "answer", body: request.userAnswer }, "relayed-user-answer", request.attemptId);
  }

  /** 열린 결정 질문 하나를 닫는다 — 답은 그 시도가 아직 지금 일일 때만. attemptId = 부른 쪽이 밝힌 시도(있으면 질문의 시도와 같아야 한다). */
  private closeDecision(main: TermSession, mailId: string, action: DecideAction, source: DecisionSource, attemptId?: string): unknown {
    const question = main.mailbox.decisions().find((item) => item.mailId === mailId);
    if (!question) throw new TermError("TERM_MAIL_GONE", `No open decision has the id ${mailId}; nothing was changed.`);
    if (action.kind === "answer") {
      const attempt = this.attempts.get(question.attemptId);
      if (!attempt || attempt.stage !== "running" || this.currentOf(attempt.workerInstance)?.attemptId !== attempt.attemptId) {
        throw new TermError("TERM_ATTEMPT_STALE", "That attempt has ended; the user can only close the question now (term mail decide --dismiss).");
      }
    }
    const decided = main.mailbox.resolveDecision(mailId, action, this.host.live(question.from)?.mailbox, attemptId ?? question.attemptId, source);
    this.answered(question.attemptId, mailId);
    return decided;
  }

  /** 그 시도의 열린 사람 판단 수 — 있으면 후속(재개·대체)만 기다린다. */
  private openDecisions(main: TermSession, attempt: Attempt): number {
    return main.mailbox.decisions().filter((item) => item.attemptId === attempt.attemptId).length;
  }

  /** 교체된 시도의 정리(설계 07 «8.2» 자료 정리) — 어느 작업도 가리키지 않고 결과 참조까지 확인(cleared)됐을 때만 지운다. 교체와 늦은 확인이 같이 부른다. */
  private forgetReplaced(attemptId: string): void {
    const attempt = this.attempts.get(attemptId);
    const slot = attempt && this.tasks.get(attempt.taskId);
    const held = slot?.kind === "assigned" ? slot.attemptId : slot?.kind === "starting" ? slot.previous : undefined;
    if (attempt?.stage === "settled" && attempt.notice.delivery === "cleared" && held !== attemptId) this.attempts.delete(attemptId);
  }

  /**
   * 세션의 실제 끝(설계 «7.4») — holder.sessionEnded 의 current 검사 «앞에서» 인스턴스별로 부른다. 작업자: 보고 전이면 settled + unconfirmed 한 건
   * (holder 출처 report)·고아 슬롯 제거. 총괄: 시도·예약을 지우고 살아 있는 작업자의 담당만 고아로 남긴다(승격·후임 연결 없음). 던지지 않는다.
   */
  ended(session: TermSession): void {
    const instance = session.instance;
    this.workers.delete(instance);
    this.tools.delete(instance);
    this.begun.delete(instance);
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
      if (attempt.parentInstance !== main) continue;
      this.attempts.delete(attemptId);
      this.launches.delete(attempt.workerInstance);
    }
  }

  /** 첫 제출 한 건 — 가드는 같은 시도·총괄 생존·임대를 본문 직전과 Enter 직전에 다시 본다. */
  private dispatch(attemptId: string, worker: TermSession, main: TermSession, context: DeskContext): Promise<Attempt> {
    const store: AttemptStore = { get: () => this.attempts.get(attemptId), set: (next) => this.attempts.set(attemptId, next) };
    return dispatchAttempt({ session: worker, store, deadline: context.deadline, origin: () => context.origin(), signal: context.signal,
      guard: () => {
        this.assertMain(main, store.get()?.parentInstance ?? "");
        if (!context.origin().valid()) throw inputCancelled("the term daemon that sent it was replaced");
      } }).finally(() => this.host.changed());
  }

  /** 생성·재개·재전달의 답 — 작업자 주소·시도·판본·전달 상태(과제 원문 없음). */
  private dispatched(attempt: Attempt, worker: TermSession): Record<string, unknown> {
    return { name: worker.name, instance: worker.instance, parentInstance: attempt.parentInstance, taskId: attempt.taskId, attemptId: attempt.attemptId,
      tool: attempt.tool, worktree: attempt.worktree, stage: attempt.stage, version: attempt.version, dispatch: this.dispatchView(attempt),
      rules: planWorkerLaunch(attempt.tool).rules, mailTool: this.mailTool(worker) };
  }

  private dispatchView(attempt: Attempt): Record<string, unknown> {
    const { dispatch } = attempt;
    return { state: dispatch.state, ...("code" in dispatch && dispatch.code !== undefined ? { code: dispatch.code } : {}) };
  }

  /** 시도 한 건의 근거·반영 상태(설계 «3.2» status --attempt) — 수령표·과제 원문은 없다. */
  private attemptView(attempt: Attempt): Record<string, unknown> {
    return {
      taskId: attempt.taskId, attemptId: attempt.attemptId, workerInstance: attempt.workerInstance, tool: attempt.tool, worktree: attempt.worktree, stage: attempt.stage,
      version: attempt.version, workerState: this.workerState(attempt.workerInstance), dispatch: this.dispatchView(attempt),
      ...(attempt.stage === "settled" ? { delivery: attempt.notice.delivery, ...(attempt.finding.kind === "done"
        ? { outcome: attempt.finding.outcome, data: attempt.finding.data } : { reason: attempt.finding.reason }) } : {}),
    };
  }

  /** 총괄 요약의 수 — 열린 결정·보류 결과와 담당자별 작업. */
  private counts(main: TermSession): Record<string, unknown> {
    const mine = [...this.attempts.values()].filter((attempt) => attempt.parentInstance === main.instance);
    const deferred = mine.filter((attempt) => attempt.stage === "settled" && attempt.notice.delivery === "deferred").map((attempt) => attempt.attemptId);
    const tasks = [...this.tasks].flatMap(([taskId, slot]) => {
      if (slot.kind === "starting") return slot.parentInstance === main.instance ? [{ taskId, stage: "starting" }] : [];
      const attempt = slot.kind === "assigned" ? this.attempts.get(slot.attemptId) : undefined;
      if (!attempt || attempt.parentInstance !== main.instance) return [];
      const worker = this.host.live(attempt.workerInstance);
      return [{ taskId, attemptId: attempt.attemptId, workerInstance: attempt.workerInstance, tool: attempt.tool, worktree: attempt.worktree, stage: attempt.stage, version: attempt.version,
        workerState: this.workerState(attempt.workerInstance), dispatch: this.dispatchView(attempt), ...(worker ? { mailTool: this.mailTool(worker) } : {}), ...(worker?.keepOpen ? { keepOpen: true } : {}) }];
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
    const refusal = canReport(attempt, sender.instance);
    if (refusal) throw refused(refusal);
    return attempt;
  }

  /** 시도 지정 일반 글을 지금 받나 — 그 시도의 현재 총괄과 현재 작업자 사이에서만. 총괄의 답·추가 지시는 report 다. */
  private assertExchange(sender: TermSession, attempt: Attempt | undefined, mail: AttemptMail): void {
    if (sender.role !== "main" && sender.role !== "sub") {
      throw new TermError("TERM_MAIL_WORKER_ONLY", "Only a coordinator and its worker can send mail for an attempt; nothing was stored.");
    }
    if (!attempt || this.currentOf(attempt.workerInstance)?.attemptId !== attempt.attemptId) {
      throw new TermError("TERM_ATTEMPT_STALE", "That is not the current attempt; check ainecto term mail status.");
    }
    const fromMain = sender.role === "main";
    if (mail.interrupt && !fromMain) throw new TermError("TERM_MAIN_REQUIRED", "Only a coordinator can interrupt its own worker; nothing was stored.");
    const role = fromMain ? mainCaller(this.facts(sender), attempt.parentInstance) : workerCaller(this.facts(sender), attempt.workerInstance);
    if (role) throw role;
    if (mail.to !== (fromMain ? attempt.workerInstance : attempt.parentInstance)) {
      throw new TermError("TERM_MAIL_NO_RECIPIENT", "Mail for an attempt goes only between its coordinator and its worker; nothing was stored.");
    }
    // 작업자는 총괄의 소유자를 물려받는다 — 다르면(있을 수 없는 조합) 받을 상대가 없는 것과 같다.
    const peer = this.host.live(mail.to);
    if (peer && (sender.owner === undefined || peer.owner === undefined ? sender.owner !== peer.owner : !sameOwner(sender.owner, peer.owner))) {
      throw new TermError("TERM_MAIL_NO_RECIPIENT", "The other session of this attempt has a different owner; nothing was stored.");
    }
    if (fromMain && mail.type !== "report") throw new TermError("TERM_BAD_REQUEST", "A coordinator sends answers and instructions as --type report; nothing was stored.");
    const refusal = canExchange(attempt);
    if (refusal) throw refused(refusal);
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
        if (attempt.parentInstance !== main || attempt.stage !== "settled" || attempt.notice.mailId !== mailId) continue;
        const next = reduceAttempt(attempt, { kind: "notice", delivery });
        if (next.ok) this.attempts.set(attempt.attemptId, next.value);
        this.forgetReplaced(attempt.attemptId);
        return;
      }
    };
    return {
      deferred: () => [...this.attempts.values()].flatMap((attempt) => attempt.parentInstance === main && attempt.stage === "settled" && attempt.notice.delivery === "deferred"
        ? [{ notice: attempt.notice, version: attempt.version, ref: { from: attempt.workerInstance, taskId: attempt.taskId, attemptId: attempt.attemptId, finding: attempt.finding } }] : []),
      promoted: (mailId) => update(mailId, "queued"),
      cleared: (mailId) => update(mailId, "cleared"),
    };
  }
}
