import { randomUUID } from "node:crypto";
// ★두 패키지는 webpack 으로 묶은 CJS 라 Node ESM 이 이름 있는 내보내기를 못 찾는다 — 기본 내보내기(module.exports)로 받는다.
import serializeAddon from "@xterm/addon-serialize";
import headless from "@xterm/headless";
import type { SerializeAddon } from "@xterm/addon-serialize";
import type { Terminal } from "@xterm/headless";
import type { IPty } from "node-pty";
import { defaultShellCommand, foregroundProcesses, planLaunch, type ForegroundProbe } from "../os/launch";
import { agentInputResult, evaluateAgentInput, foregroundOf, encodeAgentData, reporterInFront, type ReporterIdentity, type Sight } from "./agentPaste";
import { answerProblem, answerStep, type AnswerExpect } from "./askAnswer";
import { attachCodex } from "./codexAttach";
import { compute as builtInCompute, type ComputeModule, type ComputeView, type ScreenModes } from "./compute";
import { errorCode, inputCancelled, inputExpired, screenCheck, TermError } from "./errors";
import { InputQueue, type UserInput } from "./inputQueue";
import { pasteBytes } from "./keys";
import { DAEMON_RESPONSE_TIMEOUT_MS, INPUT_REFLECT_WAIT_MS } from "./limits";
import { Mailbox, type InsertResult } from "./mailbox";
import { mailView, type MailView } from "./mailView";
import { ProgramStatus, type AgentState } from "./programStatus";
import { isAskSight, type AskSight } from "./promptBox";
import type { SessionRole } from "./caller";
import type { SessionKind, SessionOwner, TermEvent } from "./protocol";
import { TERM_AGENT_TOOLS, type TermRulesInfo } from "./termRules";
import { QueryFilter, type BoundaryEvent } from "./queryFilter";
import { FULL_TERMINAL_RESET, trackScreenFlags, type PromptState, type ReadRange, type ScreenFlags, type StyledScreen } from "./screen";

/**
 * 세션 안 환경변수 — 에이전트가 «내가 누구인가»를 안다(설계 1-1 `identify` 행). 이름은 세션 수명 동안 바뀌지 않으므로
 * 자식이 받은 값이 끝까지 참이다(설계 v2 F4).
 */
export const SESSION_ENV = "AINECTO_TERM_SESSION";

export interface SessionSpec {
  name: string;
  cwd: string;
  /** 없으면 사용자 로그인 셸. */
  command: string[] | null;
  env: Record<string, string>;
  cols?: number;
  rows?: number;
  createdAt: string;
  /** 보이는 이름 — 데몬 이름은 그대로. */
  label?: string;
  /** 프로젝트 꼬리표(KAN-1238) — 세션 수명 동안 바뀌지 않는다. 매니페스트와 info() 가 이 값 하나를 내보낸다. */
  project?: string;
  /** 입력을 받지 않는 명령이면 "none"(launch.ts LaunchInput — 이 PC 연결 세션). 없으면 받는다. 옛 데몬·옛 파일은 이 칸 없이 그대로. */
  input?: "none";
  /** 만들 때 받은 종류(protocol SessionKind) — 수명 동안 그대로. 없이 만든 세션은 칸 없음. */
  kind?: SessionKind;
  /**
   * 실제 실행 배열(term 우편함 07 — 총괄 시작문을 붙인 도구 실행). 없으면 command. ★command(사용자가 준 원래 명령)는 그대로 둔다 —
   * 매니페스트·ls·끝 기록·restore 는 command 만 본다(시작문·임시 정의 경로가 영구 정보에 남지 않는다).
   */
  launch?: string[];
  /** 역할(07) — holder 가 만들 때 정한다. 없으면 plain. */
  role?: SessionRole;
  /** 붙인 시작문(07 «6.1» rules 칸) — 역할이 있는 생성에만. */
  rules?: TermRulesInfo;
}

/** 세션이 계산 모듈을 얻는 곳 — holder 가 자기 자리(computeSlot)를 넘긴다. */
export interface SessionCompute {
  /** 지금 모듈 — 계산할 때마다 부른다. */
  module(): ComputeModule;
  /** 요청이 아닌 곳(떼기·끝)에서 모듈이 던졌다 — 남긴다(돌려줄 요청이 없다). */
  failed(what: string, error: unknown): void;
}

/** holder 없이 쓰는 세션(시험) — 묶여 온 모듈 · 던지면 그대로 던진다. */
const BUILT_IN_COMPUTE: SessionCompute = {
  module: () => builtInCompute,
  failed: (_what, error) => {
    throw error;
  },
};

/** 사용자 입력의 출처 — holder 의 연결 하나 · «아직 그 연결의 임대 세대인가»(입력 실행자가 쓰기 직전에 본다) · 남은 응답 기한. */
export type InputOrigin = Pick<UserInput, "source" | "valid" | "remaining" | "checkNo">;

/** 세션 PTY 의 전경을 OS 에서 읽는 곳(launch.foregroundProcesses) — 시험은 가짜를 넘긴다. */
export type ForegroundReader = (ptyPid: number) => Promise<ForegroundProbe>;
const OS_FOREGROUND: ForegroundReader = (ptyPid) => foregroundProcesses(ptyPid, DAEMON_RESPONSE_TIMEOUT_MS);

/** 사람의 «지금 넣기» 한 번(term 우편함 05b) — 본 우편함 판·화면 확인 번호, 한 번만 쓰는 요청 id. */
export interface MailInsertRequest {
  revision: number;
  checkNo: number;
  opId: string;
}

/** 넣기 호출자의 실행권(05 우편·07 시도 가드) — check: 본문 직전(던지면 미실행) · written: 본문 진입 한 번 · enter: Enter 직전(던지면 partial). */
export interface AgentInputHold {
  check(): void;
  written(): void;
  enter?(): void;
}

/** 넣기 결과 — stale 은 요청이 낡음(판·번호가 다름·다른 요청이 넣는 중·이미 넣은 판본). code = 거절·실패 사유(TermError 코드 또는 claim 사유). */
export type MailInsertOutcome = { result: InsertResult | "stale"; code?: string };

/** 세션의 출력·이벤트를 받는 쪽(연결 하나). */
export interface SessionSink {
  send(event: TermEvent): void;
}

export interface SessionInfo {
  name: string;
  pid: number;
  cwd: string;
  command: string[] | null;
  createdAt: string;
  cols: number;
  rows: number;
  clients: number;
  /** 세션 인스턴스 id — 같은 이름으로 다시 만든 세션을 가른다(설계 terminal-e2e §13-1·§14-6 4). */
  instance: string;
  label?: string;
  project?: string;
  lastOutputAt?: string;
  kind?: SessionKind;
  /** 앱 상태(OSC 7501 보고만 — programStatus.ts). 보고가 없으면 "unknown". */
  agentState: AgentState;
  /** 묶인 세션의 소유자(05a) — 보여 줄지는 holder 가 연결의 범위로 정한다. */
  owner?: SessionOwner;
  /** 묶인 세션의 미확인 우편 수(05c) — 묶인 세션에만. 웹 목록의 «우편 N건 대기». */
  mailPending?: number;
  /** 역할(07) — main·sub·plain. 총괄·작업자 관계(parentInstance)는 holder 가 살아 있는 양 끝에만 덧붙인다. */
  role: SessionRole;
}

interface AttachState {
  /** 첫 화면을 보내기 전까지 모아 두는 출력. null 이면 바로 흘린다. */
  pending: string[] | null;
  cols: number;
  rows: number;
  /** 이 클라이언트에게 가는 출력에서 질의를 뺄지 — 주인이 아니면 뺀다(queryFilter.ts). */
  filter: QueryFilter;
}

/**
 * 세션 하나 = node-pty 프로세스 하나 + 헤드리스 화면 하나(설계 2-2·2-3).
 * 출력은 ① 헤드리스 화면 ② 붙은 클라이언트들로 나눠 흘린다.
 * ★앱의 터미널 질의(커서 위치 등)에 답하는 쪽은 하나다(리뷰 #81 T2): 출력을 흘리는 순간 주인(크기 주인)이 있으면
 *   그 터미널만 질의를 받아 답하고, 없으면 헤드리스 화면이 답해 PTY 로 돌려준다. 이 판정은 출력 덩어리마다 한 번 —
 *   헤드리스는 쓰기 순서대로 그리므로 덩어리마다 «헤드리스가 답하나»를 줄 세워 두고 그 덩어리를 그리는 동안 본다.
 * ★node-pty 는 스레드 안전하지 않다 — 데몬 메인 스레드에서만 다룬다.
 * ★화면 읽기·키 바이트 계산은 계산 모듈(compute.ts)이 한다 — holder 가 새 판 모듈로 갈아 끼우면 열린 이 세션도 다음 계산부터 그것을 쓴다(세션 유지 구조 3-2).
 *   부르는 곳은 {@link view} 를 넘기는 몇 줄뿐이고, 밀린 출력을 다 그린 뒤(settled) 같은 호출 안에서 PTY 에 쓴다(읽기와 쓰기 사이에 틈이 없다).
 */
export class TermSession {
  private readonly attached = new Map<SessionSink, AttachState>();
  /** watch 중인 쪽 → 다음 «바뀜» 알림을 보낼 차례인가. */
  private readonly watchers = new Map<SessionSink, boolean>();
  /** 크기를 정하는 쪽 — 마지막으로 붙거나 입력한 클라이언트(tmux `window-size latest`). */
  private sizeOwner: SessionSink | undefined;
  /**
   * 출력 흐름의 시퀀스 경계 — 붙은 클라이언트가 없어도 모든 출력을 따라간다. 새 attach 의 필터는 여기서 갈라
   * 시작한다(직렬화 화면은 파서의 반쪽 시퀀스를 담지 않는다 — 리뷰 #82 Q1).
   */
  private readonly boundary = new QueryFilter((event) => this.observeBoundary(event));
  /** 앱 상태 — 세션 경계가 끝낸 시퀀스만 본다. */
  private readonly status = new ProgramStatus();
  /**
   * 입력 실행자(inputQueue.ts) — send·key·attach raw·제출·에이전트 넣기의 PTY 쓰기 순서를 여기 한 곳이 정한다.
   * ★PTY 에 쓰는 곳은 {@link writePty} 하나 — 이 실행자와 터미널 응답(질의 답)만 부른다.
   */
  private readonly queue = new InputQueue({
    settled: () => this.settled(),
    checkChanged: () => {
      this.notifyWatchers();
      this.wake();
    },
    accepted: () => this.wake(),
  });
  /**
   * 보고한 도구의 신원(term 우편함 05b) — 루트 보고가 새로 시작될 때(보고 세대의 시작) 한 번 본 전경 그룹과 그 구성원. 같은 세대 안의 상태 변화(done 등)로는
   * 다시 정하지 않고, 루트 보고가 사라지면(clear·리셋·셸 프롬프트·상실) 비운다. 넣기는 그때의 우두머리가 지금도 같은 전경 그룹의 우두머리여야 하고, 보고 뒤에 들어왔을 수 있는 비우두머리 구성원이 없어야 한다.
   * 우편을 받는 세션만 본다.
   */
  private identity: Promise<ReporterIdentity> | undefined;
  /** 차단·상태 상실을 본 횟수 — 넣기가 확인을 시작한 때·본문을 쓴 때의 값과 다르면 그 사이 한 번이라도 봤다(지금 풀렸어도 거절). */
  private trouble = 0;
  /** 마지막으로 본 질문 창(0.21.3) — 상태 판본 + 고정 영역 지문. 루트 질문 보고 중이거나 직전까지 질문이었을 때만 판독한다. 없으면 undefined. */
  private askKey: string | undefined;
  /** 헤드리스 화면에 넣은 쓰기마다 «이 덩어리의 질의에 헤드리스가 답하나» — 맨 앞이 지금 그리는 덩어리다. */
  private readonly headlessAnswers: boolean[] = [];
  private exited = false;
  /** 작업자 첫 입력의 준비 대기(07a) — 상태 변화·입력 접수·붙음·잠금·끝에서 한 번씩 다시 본다. */
  private readonly wakers = new Set<() => void>();
  /** 보이는 이름 — label op 가 바꾼다. */
  label: string | undefined;
  /** 마지막 출력 시각(ISO) — 원격 웹 목록의 «마지막 활동». */
  private lastOutputAt: string | undefined;
  /**
   * 인스턴스 id — 데몬이 세션을 만들 때마다 새 무작위 값(설계 terminal-e2e §13-1). 이름이 같아도 다시 만든 세션은 다른 값이라,
   * 원격 명령은 이 값이 맞을 때만 이 세션에 적용된다(daemon.ts 의 이름 찾기 한 곳). 화면(read)도 이 객체에서 같이 낸다.
   */
  readonly instance = randomUUID();
  /**
   * 이 세션의 우편함(mailbox.ts) — 인스턴스와 함께 빈 채로 생기고 세션이 끝나면 닫힌다(holder 메모리만 · 설계 «2 위치와 수명»).
   * 제어용(PC 연결)·입력 없는 세션도 우편함은 있지만 수신은 열지 않는다.
   */
  readonly mailbox: Mailbox;
  /** 이 세션을 목록으로 받은 수신처(daemon listed-to) — 끝 기록에 옮긴다. 마지막으로 받은 곳 하나(두 계정에 번갈아 보였으면 나중 것). */
  listedTo: string | undefined;
  /**
   * 소유자(term 우편함 05a) — 웹 다리 범위의 생성이 등록 «전에» 한 번 적는다(holder.startSession). 없으면 일반 세션. 매니페스트에는 없다 —
   * restore 한 세션은 새 인스턴스의 일반 세션이다(설계 4.2).
   */
  owner: SessionOwner | undefined;
  /** 우편함의 보이는 상태가 바뀌었다(05c) — holder 가 목록 구독자에게 알린다(웹 건수). 화면 구독자는 이 세션이 따로 깨운다. */
  onMailChange: (() => void) | undefined;

  private constructor(
    readonly spec: SessionSpec,
    private readonly pty: IPty,
    private readonly screen: Terminal,
    private readonly serializer: SerializeAddon,
    private readonly flags: ScreenFlags,
    private readonly computing: SessionCompute,
    private readonly foreground: ForegroundReader,
  ) {
    this.mailbox = new Mailbox(this.instance, spec.kind !== "pc-bridge" && spec.input !== "none", () => {
      this.notifyWatchers();
      this.onMailChange?.();
    });
  }

  /** `computing` — 계산 모듈을 고르는 쪽(holder). 없으면 묶여 온 모듈. `foreground` — 전경을 읽는 곳(없으면 OS). */
  /** `beforeSpawn` — PTY 모듈을 불러온 뒤 띄우기 직전(07 «7.2» 2 — 이름·예약·총괄 생존·임대·기한 재확인). 던지면 띄우지 않는다. */
  static async start(spec: SessionSpec, onExit: (session: TermSession, exitCode: number, signal: number) => void,
    computing: SessionCompute = BUILT_IN_COMPUTE, foreground: ForegroundReader = OS_FOREGROUND, beforeSpawn?: () => void): Promise<TermSession> {
    const ptyModule = await loadNodePty();
    // ★원래 명령(spec.command)은 그대로 둔다 — 매니페스트·ls·runningPcs 판정이 그것을 본다. PTY 에는 실행 계획의 표현만 넘긴다.
    // Codex 대화형은 공용 데몬에 붙지 않게 띄운다(codexAttach.ts) — 도구 명령이 이 PTY 의 자손이어야 그 세션의 우편함이 열린다.
    const argv = await attachCodex(spec.launch ?? spec.command ?? defaultShellCommand(spec.env), spec.env);
    const plan = planLaunch(argv, spec.env, undefined, undefined, spec.input ?? "terminal");
    beforeSpawn?.();
    const pty = ptyModule.spawn(plan.pty.file, plan.pty.commandLine, {
      cwd: spec.cwd,
      env: { ...spec.env, [SESSION_ENV]: spec.name },
      ...(spec.cols && spec.rows ? { cols: spec.cols, rows: spec.rows } : {}),
    });
    const screen = new headless.Terminal({ cols: pty.cols, rows: pty.rows, allowProposedApi: true });
    const serializer = new serializeAddon.SerializeAddon();
    screen.loadAddon(serializer);
    const flags = trackScreenFlags(screen);
    const session = new TermSession(spec, pty, screen, serializer, flags, computing, foreground);
    session.label = spec.label;
    screen.onData((answer) => session.answerQuery(answer));
    pty.onData((data) => session.handleOutput(data));
    pty.onExit(({ exitCode, signal }) => {
      session.handleExit(exitCode, signal ?? 0);
      onExit(session, exitCode, signal ?? 0);
    });
    return session;
  }

  get name(): string {
    return this.spec.name;
  }

  /** 역할(07) — 만들 때 정한 값 · 없으면 plain. */
  get role(): SessionRole {
    return this.spec.role ?? "plain";
  }

  /** 아직 PTY 자식이 끝나지 않았다(끝 콜백 전). kill 을 받아도 끝날 때까지는 살아 있다. */
  get alive(): boolean {
    return !this.exited;
  }

  info(): SessionInfo {
    return {
      name: this.spec.name,
      pid: this.pty.pid,
      cwd: this.spec.cwd,
      command: this.spec.command,
      createdAt: this.spec.createdAt,
      cols: this.pty.cols,
      rows: this.pty.rows,
      clients: this.attached.size,
      instance: this.instance,
      ...(this.label !== undefined ? { label: this.label } : {}),
      ...(this.spec.project !== undefined ? { project: this.spec.project } : {}),
      ...(this.lastOutputAt !== undefined ? { lastOutputAt: this.lastOutputAt } : {}),
      ...(this.spec.kind !== undefined ? { kind: this.spec.kind } : {}),
      agentState: this.status.agentState(),
      ...(this.owner !== undefined ? { owner: this.owner, mailPending: this.mailbox.status().pending } : {}),
      role: this.role,
    };
  }

  /**
   * 웹 화면의 우편 칸(term 우편함 05c · 설계 «6.1») — 우편함 판·건수·맨 앞 건 + 화면 확인 잠금 + 마지막으로 아는 OSC 7501 집계. 표(opId)는 holder 가 붙인다.
   * ★넣기 직전 두 확인을 대신하지 않는다(그건 {@link submitAgentInput} 이 쓰기 직전에 다시 본다). 본문은 싣지 않는다.
   */
  mailView(): MailView {
    return mailView({ ...this.mailbox.snapshot(), locked: this.queue.screenCheck().needed, state: this.status.agentState(),
      rooted: this.status.rootState() !== "unknown", lost: this.status.lost() });
  }

  /** 지금까지 받은 출력을 모두 그린 뒤의 모드. */
  async modes(): Promise<ScreenModes> {
    await this.settled();
    return this.compute().modes(this.view());
  }

  /** 글 한 건 — 받은 순서대로, 화면을 다 그린 뒤 쓴다(입력 실행자). */
  send(text: string, paste: boolean, origin: InputOrigin): Promise<void> {
    return this.queue.submit({
      ...origin,
      bytes: Buffer.byteLength(text, "utf8"),
      settle: true,
      write: () => this.writePty(paste ? this.compute().paste(this.view(), text) : text),
    });
  }

  /** 키 하나 — 받은 순서대로, 화면을 다 그린 뒤 지금 모드의 바이트로 쓴다. */
  key(name: string, origin: InputOrigin): Promise<void> {
    return this.queue.submit({
      ...origin,
      bytes: Buffer.byteLength(name, "utf8"),
      settle: true,
      write: () => {
        const bytes = this.compute().key(this.view(), name);
        if (bytes === undefined) {
          throw new TermError("TERM_UNKNOWN_KEY", `Unknown key "${name}".`);
        }
        this.writePty(bytes);
      },
    });
  }

  /**
   * 웹 사용자 제출 한 건(term 우편함 03) — 조각마다 지금 모드의 붙여넣기 규칙을 적용해 한 번에 쓰고, 본문을 쓴 때부터 반영 대기 뒤 Enter 를 따로 쓴다.
   * 그 사이 다른 입력은 끼지 않는다(입력 실행자). 조각이 없으면 보고 없는 일반 화면 셸에만 Enter 한 번(0.21.1). ★로컬에 붙은 화면이 있으면 쓰기 전에 거절 · 어느 id 든 blocked 면
   * 지연 Enter 가 붙는 제출은 본문 전에 거절하고, 본문 뒤 Enter 직전에 다시 봐서 붙음·차단이면 Enter 를 쓰지 않는다(partial).
   * ★상태를 보고하는 앱이면 입력칸도 본다(입력 큐 설계 «4» 4·5) — 본문 전에는 빈칸이어야(직접 친 초안·판정 불가면 미실행), 본문 뒤에는 입력칸이
   * 그대로 판정돼야(대체 화면·대화상자 등 판정 불가면 partial). 붙여넣기 표시가 원문과 같은지는 보지 않는다. 보고 없는 셸은 보지 않는다.
   * ★질문 답(0.21.3) — 첫 쓰기 직전에 루트가 «선택 질문»으로 차단 중이면 이 제출은 끝까지 질문 답이다({@link answerSubmit}). 아니면 끝까지 일반 제출이다.
   */
  submit(parts: readonly string[], origin: InputOrigin): Promise<void> {
    const enter = (): void => this.writeEnter();
    const bytes = parts.reduce((sum, part) => sum + Buffer.byteLength(part, "utf8"), 0);
    if (parts.length === 0) {
      return this.queue.submit({ ...origin, bytes, settle: true, submit: true, check: () => this.emptySubmitReady(), write: enter });
    }
    /** 본문을 쓴 때의 상태 판본·화면 크기 — Enter 직전에 같아야 한다(그 사이 일시 차단·오류·앱 전환·셸 복귀·리셋·크기 변경이면 partial). */
    let written: string | undefined;
    const shape = (): string => `${this.status.revision()}|${this.pty.cols}x${this.pty.rows}`;
    const plain: UserInput["enter"] = {
      check: () => {
        this.submitReady(false);
        if (shape() !== written) {
          throw new TermError("TERM_SUBMIT_CHANGED", "the app state or screen changed after the text was typed");
        }
        if (this.status.reporting() && this.promptState() === "unknown") {
          throw new TermError("TERM_SUBMIT_CHANGED", "the app's input box is no longer on the screen after the text was typed");
        }
      },
      write: enter,
    };
    /** 첫 쓰기 직전에 정한다 — 이 제출이 질문 답인가(그 뒤로 바꾸지 않는다). */
    let answer: ReturnType<TermSession["answerSubmit"]> | undefined;
    let decided = false;
    return this.queue.submit({
      ...origin,
      bytes,
      settle: true,
      submit: true,
      // 질문 답의 전경 관찰 — 첫 검사 전(루트 질문 보고 중일 때만)과 ↓ 마다. 일반 제출은 관찰하지 않는다(지금과 같다).
      inspect: async () => {
        if (answer) await answer.look();
        else if (!decided && this.status.rootQuestion()) {
          answer = this.answerSubmit(parts, origin);
          await answer.look();
        }
      },
      check: (left) => {
        if (!decided) {
          decided = true;
          if (!this.status.rootQuestion()) answer = undefined;
          else if (!answer) throw new TermError("TERM_SUBMIT_UNVERIFIED", "The question on this session appeared while the input was waiting; answer it on the screen directly. Nothing was sent.");
        }
        if (answer) answer.check(left);
        else this.submitReady(true);
      },
      move: () => answer?.move(),
      write: () => {
        written = shape();
        if (answer) answer.write();
        else this.writePty(parts.map((part) => this.compute().paste(this.view(), part)).join(""));
      },
      enter: {
        inspect: async () => {
          if (answer) await answer.look();
        },
        check: () => (answer ? answer.enterCheck() : plain.check()),
        write: () => (answer ? answer.enter() : plain.write()),
      },
    });
  }

  /**
   * 질문 답 한 건(0.21.3 · 설계 _workspace/astra-dialog-answer-design.md «3»·«4») — 단일 질문·단일 선택 창의 직접 입력에 원문 한 줄을 붙이고 Enter 한 번.
   * 매 쓰기 직전: 붙음 없음 · 같은 루트 질문 보고(판본·상태 상실·차단 횟수 그대로) · 보고 세대의 그 Claude 가 전경 · 같은 계산 모듈·크기·붙여넣기 모드 ·
   * 같은 질문 창이 직전 쓰기의 기대대로. 웹이 본 화면 확인 번호가 있어야 한다(번호 일치는 입력 실행자가 본다). 첫 쓰기 전 거절은 미실행, ↓ 뒤는 partial(이동만),
   * 본문 뒤는 partial — 사유만 남기고 «아무것도 안 보냄»은 첫 쓰기 전에만 붙인다. Enter 를 쓰면 확인 번호를 올린다(낡은 두 번째 답을 막는다).
   */
  private answerSubmit(parts: readonly string[], origin: InputOrigin): {
    look(): Promise<void>; check(left: number): void; move(): (() => void) | undefined; write(): void; enterCheck(): void; enter(): void;
  } {
    const text = parts[0] ?? "";
    let identity: ReporterIdentity | undefined;
    let now: Sight | undefined;
    /** 첫 검사 때 고정한 것 — 질문 창 지문 · 상태 판본 · 차단 횟수 · 크기 · 계산 모듈. */
    let fixed: { form: string; revision: number; trouble: number; size: string; module: ComputeModule } | undefined;
    let expect: AnswerExpect | undefined;
    let planned: "down" | "paste" | "enter" | undefined;
    let next: AnswerExpect | undefined;
    /** 첫 키 전 거절은 미실행 코드(원격 다리의 not-sent 목록 안)와 «아무것도 안 보냄» · 그 뒤는 사유만(입력 실행자가 partial 로 감싼다). */
    const stop = (code: string, why: string): TermError => (fixed === undefined
      ? new TermError(code === "TERM_SUBMIT_CHANGED" ? "TERM_SUBMIT_UNVERIFIED" : code,
        `${why.charAt(0).toUpperCase()}${why.slice(1)}; answer the question on the screen directly. Nothing was sent.`)
      : new TermError(code, why));
    const verify = (): AskSight => {
      this.submitReady(false);
      if (fixed === undefined && origin.checkNo === undefined) throw stop("TERM_SUBMIT_BLOCKED", "this input did not say which screen it was typed on");
      if (parts.length !== 1) throw stop("TERM_SUBMIT_BLOCKED", "a question answer must be one line of text without images");
      if (!this.status.rootQuestion()) throw stop("TERM_SUBMIT_CHANGED", "the app is no longer waiting on one question");
      if (!now) throw stop("TERM_SUBMIT_UNVERIFIED", "the program in front was not checked");
      const front = reporterInFront({ identity, now, ...(this.spec.command === null ? { shellRoot: this.pty.pid } : {}),
        ...(this.spec.launch !== undefined ? { launchRoot: this.pty.pid } : {}), toolLeader: isClaude });
      if (!front.ok) throw stop("TERM_SUBMIT_UNVERIFIED", front.why);
      if (!isClaude(front.leader.exe)) throw stop("TERM_SUBMIT_BLOCKED", "only Claude questions can be answered from here");
      const module = this.compute();
      const sight = this.askSight();
      if (!sight) throw stop("TERM_SUBMIT_UNVERIFIED", "the question on the screen could not be read");
      if (!module.modes(this.view()).bracketedPaste) throw stop("TERM_SUBMIT_UNVERIFIED", "the app did not ask for pasted text");
      const size = `${this.pty.cols}x${this.pty.rows}`;
      if (fixed === undefined) {
        const problem = answerProblem(text, sight.room);
        if (problem !== undefined) throw stop("TERM_SUBMIT_BLOCKED", problem);
        return sight;
      }
      if (fixed.revision !== this.status.revision() || fixed.trouble !== this.trouble) throw stop("TERM_SUBMIT_CHANGED", "the app state changed while answering");
      if (fixed.size !== size || fixed.module !== module) throw stop("TERM_SUBMIT_CHANGED", "the screen changed while answering");
      return sight;
    };
    return {
      look: async () => {
        if (identity === undefined) identity = await this.identity;
        now = foregroundOf(await this.foreground(this.pty.pid), this.pty.pid);
      },
      check: (left) => {
        const first = fixed === undefined;
        const sight = verify();
        const step = answerStep(fixed?.form ?? sight.form, expect, sight, text);
        if (!step.ok) throw stop(step.code, step.why);
        if (first) {
          // ↓ 마다·붙인 뒤 반영 대기가 하나씩 — 남은 기한이 그 최소치에도 못 미치면 첫 키 전에 거절한다(기한은 늘리지 않는다).
          const waits = (step.next === "down" ? step.downs : 0) + 1;
          if (left < waits * INPUT_REFLECT_WAIT_MS) throw inputCancelled("too little of its response time is left to move to the answer and check it");
          fixed = { form: sight.form, revision: this.status.revision(), trouble: this.trouble, size: `${this.pty.cols}x${this.pty.rows}`, module: this.compute() };
        }
        if (step.next === "enter") throw stop("TERM_SUBMIT_UNVERIFIED", "the answer was already typed");
        planned = step.next;
        next = step.expect;
      },
      move: () => {
        if (planned !== "down") return undefined;
        return () => {
          expect = next;
          planned = undefined;
          this.writePty(this.compute().key(this.view(), "down")!);
        };
      },
      write: () => {
        if (planned !== "paste") throw new TermError("TERM_SUBMIT_UNVERIFIED", "the answer box was not ready");
        expect = next;
        planned = undefined;
        this.writePty(this.compute().paste(this.view(), text));
      },
      enterCheck: () => {
        const sight = verify();
        if (fixed === undefined) throw new TermError("TERM_SUBMIT_CHANGED", "the answer was not checked before Enter");
        const step = answerStep(fixed.form, expect, sight, text);
        if (!step.ok) throw stop(step.code, step.why);
        if (step.next !== "enter") throw stop("TERM_SUBMIT_CHANGED", "the typed answer is not on the screen");
      },
      enter: () => {
        this.writeEnter();
        this.queue.renewCheck();
      },
    };
  }

  /** 화면 확인 상태(term 우편함 03) — 웹 frame 에 실어 보낸다(웹은 키를 누른 순간 본 번호를 입력에 싣는다). */
  screenCheck(): { no: number; needed: boolean } {
    return this.queue.screenCheck();
  }

  /** 웹의 «확인 후 직접 입력» — 본 번호가 맞으면 화면 확인만 푼다(PTY 0바이트). 아니면 TERM_SCREEN_CHECK. */
  confirmCheck(seen: number): void {
    this.queue.confirmCheck(seen);
  }

  /**
   * 에이전트에 자료 한 줄(term 우편함 05b · 설계 05 «5.4» — 05 우편·07 첫 입력 공통). 같은 큐의 한 항목에서 감싼 본문을 bracketed paste 로 한 번 쓰고,
   * 반영 대기 뒤 Enter 를 따로 한 번 쓴다. 두 쓰기 직전마다 같은 두 확인(agentPaste.evaluateAgentInput) — 전경 관찰을 기다린 뒤 최신 상태로 동기 판정.
   * 본문 전 거절은 미실행(0바이트·새 잠금 없음), Enter 전 거절은 partial, 쓰기가 던지면 unknown — 둘 다 화면 확인 잠금(입력 실행자). 재시도·지우기는 없다.
   * `hold` — 호출자의 실행권: check 는 본문 직전에 던질 수 있고(대상이 사라짐), written 은 본문 쓰기에 들어서는 순간 한 번, enter 는 Enter 직전에 던질 수 있다(partial).
   */
  submitAgentInput(line: string, origin: InputOrigin, hold?: AgentInputHold): Promise<void> {
    const body = pasteBytes(line, true);
    /** 본문 직전에 읽은 보고 세대의 신원 — Enter 직전에도 이것과 비교한다(그 사이 다른 프로그램이 보고해도 바꾸지 않는다). */
    let identity: ReporterIdentity | undefined;
    let now: Sight | undefined;
    let since = this.trouble;
    const look = async (): Promise<void> => {
      now = foregroundOf(await this.foreground(this.pty.pid), this.pty.pid);
    };
    const verify = (): void => {
      if (!now) throw new TermError("TERM_AGENT_NOT_FRONT", "the program in front was not checked; nothing more was typed.");
      const verdict = evaluateAgentInput({ identity, now, ...(this.spec.command === null ? { shellRoot: this.pty.pid } : {}),
        ...(this.spec.launch !== undefined ? { launchRoot: this.pty.pid } : {}),
        state: this.status.agentState(), lost: this.status.lost(), troubled: this.trouble !== since, ended: this.exited });
      if (!verdict.ok) throw new TermError(verdict.code, `${verdict.why}; nothing more was typed.`);
    };
    return this.queue.submit({
      ...origin,
      bytes: Buffer.byteLength(body, "utf8"),
      settle: true,
      submit: true,
      inspect: async () => {
        since = this.trouble;
        identity = await this.identity;
        await look();
      },
      check: () => {
        hold?.check();
        verify();
      },
      write: () => {
        hold?.written();
        since = this.trouble;
        this.writePty(body);
      },
      enter: {
        inspect: look,
        check: () => {
          hold?.enter?.();
          verify();
        },
        write: () => this.writeEnter(),
      },
    });
  }

  /**
   * 작업자 첫 입력의 준비 대기(term 우편함 07a · 설계 07 «7.2» 3·4) — 도구의 첫 루트 상태 보고와 그때 본 신원을 사건(상태 변화·입력 접수·붙음·잠금·끝·취소)으로만
   * 기다린다. 폴링·별도 대기 상수 없음 — 남은 요청 기한(데몬 응답 기한 이하)이 지나면 미실행. 큐를 점유하지 않는다. 경합({@link contention})·취소면 쓰지 않고 거절한다.
   * 준비되면 그때의 화면 확인 번호와 입력 누계 — {@link submitWorkerInput} 에 그대로 넘긴다. 전경·대화상자 판정은 넣기 직전의 05 두 확인이 한다.
   */
  awaitAgentReady(remaining: number, signal: AbortSignal): Promise<{ checkNo: number; mark: number }> {
    const mark = this.queue.accepted();
    return new Promise((resolve, reject) => {
      let done = false;
      const refusal = (): TermError | undefined => (signal.aborted ? inputCancelled("its connection closed") : this.contention(mark, false));
      const finish = (error: TermError | undefined): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.wakers.delete(look);
        signal.removeEventListener("abort", look);
        if (error) reject(error);
        else resolve({ checkNo: this.queue.screenCheck().no, mark });
      };
      const look = (): void => {
        const refused = refusal();
        if (refused) return finish(refused);
        const identity = this.identity;
        if (identity) void identity.then(() => this.identity === identity && finish(refusal()));
      };
      const timer = setTimeout(() => finish(inputExpired()), Math.max(0, Math.min(remaining, DAEMON_RESPONSE_TIMEOUT_MS)));
      this.wakers.add(look);
      signal.addEventListener("abort", look);
      look();
    });
  }

  /**
   * 작업자 첫 입력 한 건(07a · 설계 07 «7.2» 5·«7.3») — 05 공통 넣기({@link submitAgentInput}) 그대로, 넣기 전과 본문 직전에 경합을 한 번 더 본다.
   * mark = 준비 대기가 돌려준 입력 누계. hold = 07 의 시도 가드(본문 직전 check · 본문 진입 written · Enter 직전 enter).
   */
  submitWorkerInput(line: string, origin: InputOrigin, mark: number, hold: AgentInputHold): Promise<void> {
    const refused = this.contention(mark, false);
    if (refused) return Promise.reject(refused);
    return this.submitAgentInput(line, origin, {
      ...hold,
      check: () => {
        const late = this.contention(mark, true);
        if (late) throw late;
        hold.check();
      },
    });
  }

  /**
   * 위임을 지금 쓰면 안 되는 경합(07 «7.2» 4) — 끝·붙은 로컬 터미널·화면 확인 잠금·mark 뒤에 받은 다른 입력·(own 이 아니면) 먼저 줄 선 입력. 없으면 undefined.
   * own = 이 넣기 한 건이 이미 줄에 섰다(누계 +1 은 자기 것).
   */
  private contention(mark: number, own: boolean): TermError | undefined {
    if (this.exited) return new TermError("TERM_SESSION_ENDED", "The session ended before the task was typed; nothing was sent.");
    if (this.attached.size > 0) {
      return new TermError("TERM_SUBMIT_ATTACHED", "This session is attached in a local terminal, so the task was not typed automatically. Nothing was sent.");
    }
    if (this.queue.screenCheck().needed) return screenCheck("an earlier submit may have left text on the screen");
    if (this.queue.accepted() !== mark + (own ? 1 : 0) || (!own && this.queue.busy())) return inputCancelled("another input reached this session first");
    return undefined;
  }

  /**
   * 사람의 «지금 넣기» 한 번(term 우편함 05b · 설계 05 «5.1·5.4») — 맨 앞 미확인 우편 한 건만. 판·화면 확인 번호가 지금과 다르거나 실행권을 못 받으면 stale(쓰기 0).
   * 넣기는 읽음을 바꾸지 않는다(수령표는 세션이 check·ack). 우편 본문·붙여넣기 바이트는 돌려주지 않는다.
   */
  async insertMail(request: MailInsertRequest, origin: Pick<UserInput, "source" | "valid" | "remaining">): Promise<MailInsertOutcome> {
    if (request.checkNo !== this.queue.screenCheck().no) return { result: "stale", code: "check" };
    const claimed = this.mailbox.claim(request.revision, request.opId);
    if (!claimed.ok) return { result: "stale", code: claimed.reason };
    const { mailId } = claimed;
    const outcome = await this.submitAgentInput(encodeAgentData(claimed.value), { ...origin, checkNo: request.checkNo }, {
      check: () => {
        if (!this.mailbox.holds(mailId, request.opId)) throw new TermError("TERM_MAIL_GONE", "the mail was read or dropped before it was typed; nothing was sent.");
      },
      written: () => this.mailbox.markWritten(mailId, request.opId),
    }).then(() => agentInputResult(undefined), (error: unknown) => agentInputResult(error));
    this.mailbox.finish(mailId, request.opId, outcome.result);
    return outcome;
  }

  /** 지금까지 받은 출력을 모두 그린 뒤의 글자. watch 중인 쪽이 읽으면 다음 알림을 다시 켠다. */
  async read(range: ReadRange, reader?: SessionSink): Promise<string[]> {
    if (reader && this.watchers.has(reader)) {
      this.watchers.set(reader, true);
    }
    await this.settled();
    return this.compute().read(this.view(), range);
  }

  /**
   * {@link read} 와 같은 줄에 글자 속성·커서까지(원격 웹 화면 — 색·흐림을 칠한다) + 그 순간의 모드·화면 확인 번호. ★셋을 한 번의 그리기 완료 시점에서
   * 함께 읽는다(0.21.3) — 화면과 번호 사이에 질문이 바뀌면 웹이 옛 화면에 새 번호를 달아 보낼 수 있었다.
   */
  async readStyled(range: ReadRange, reader?: SessionSink): Promise<{ screen: StyledScreen; modes: ScreenModes; check: { no: number; needed: boolean } }> {
    if (reader && this.watchers.has(reader)) {
      this.watchers.set(reader, true);
    }
    await this.settled();
    const module = this.compute();
    return { screen: module.readStyled(this.view(), range), modes: module.modes(this.view()), check: this.queue.screenCheck() };
  }

  /**
   * 붙는다 — ★첫 화면(직렬화)과 그 «뒤» 출력의 경계를 맞춘다: 붙는 순간부터 오는 출력은 모아 두고,
   * 그 앞까지 그린 화면을 직렬화해 보낸 다음 모은 출력을 흘린다(설계 2-3 «화면 세대 번호»와 같은 일).
   * 직렬화는 빈 쓰기의 콜백 안에서 한다 — xterm 은 쓰기 순서대로 그리고 각 쓰기 직후 콜백을 부른다.
   */
  attach(sink: SessionSink, cols: number, rows: number): void {
    const state: AttachState = { pending: [], cols, rows, filter: this.boundary.forkForNewReader() };
    this.attached.set(sink, state);
    this.wake();
    this.takeSize(sink, state);
    this.writeScreen("", false, () => {
      sink.send({ event: "screen", d: Buffer.from(this.serializer.serialize(), "utf8").toString("base64") });
      for (const data of state.pending ?? []) {
        sink.send({ event: "out", d: Buffer.from(data, "utf8").toString("base64") });
      }
      state.pending = null;
    });
  }

  /** 뗀다 — 사용자 터미널에 남은 모드를 되돌릴 글자를 돌려준다. */
  detach(sink: SessionSink): string {
    this.attached.delete(sink);
    if (this.sizeOwner === sink) {
      this.sizeOwner = undefined;
    }
    return this.resetSequence();
  }

  /**
   * 붙은 터미널의 날것 입력 — 받은 순서대로(앞선 건이 없으면 그 자리에서). 입력원은 그 연결. 한 조각이라도 못 쓰면(대기 상한·마감·무효)
   * 그 연결의 나머지 조각도 거절된다(holder 가 그 연결을 끊는다).
   */
  input(sink: SessionSink, bytes: Buffer, valid: () => boolean): Promise<void> {
    const state = this.attached.get(sink);
    if (!state) {
      return Promise.resolve();
    }
    if (this.sizeOwner !== sink) {
      this.takeSize(sink, state);
    }
    // ★바이트 그대로 — 덩어리마다 글자로 바꾸면 경계에 걸친 한글·이모지가 깨진다(리뷰 #81 T3).
    return this.queue.submit({ source: sink, valid, bytes: bytes.length, settle: false, local: true, write: () => this.writePty(bytes) });
  }

  resizeFrom(sink: SessionSink, cols: number, rows: number): void {
    const state = this.attached.get(sink);
    if (!state) {
      return;
    }
    state.cols = cols;
    state.rows = rows;
    if (this.sizeOwner === sink) {
      this.resize(cols, rows);
    }
  }

  /**
   * 붙지 않은 쪽(원격 웹 패널)이 크기를 정한다 — 크기 주인을 비운다. 붙은 터미널이 있으면 그 터미널의 다음 입력이 크기를 되찾는다
   * («따르는 크기» 그대로). 크기를 바꾸는 곳은 {@link resize} 하나.
   */
  resizeTo(cols: number, rows: number): void {
    this.sizeOwner = undefined;
    this.resize(cols, rows);
  }

  watch(sink: SessionSink): void {
    this.watchers.set(sink, true);
  }

  /** 연결이 끊겼다 — 붙음·watch 를 모두 지우고, 그 연결이 낸 미실행 입력을 거절한다. */
  forget(sink: SessionSink): void {
    this.queue.cancel(sink);
    this.attached.delete(sink);
    this.watchers.delete(sink);
    if (this.sizeOwner === sink) {
      this.sizeOwner = undefined;
    }
  }

  /** SIGHUP — tmux kill-session 과 같다. ★수락한 순간 입력과 우편함을 닫는다(끝 콜백을 기다리지 않는다). 끝나면 onExit 이 부른다. */
  kill(): void {
    this.queue.close();
    this.mailbox.close();
    if (!this.exited) {
      this.pty.kill();
    }
  }

  private takeSize(sink: SessionSink, state: AttachState): void {
    this.sizeOwner = sink;
    this.resize(state.cols, state.rows);
  }

  private resize(cols: number, rows: number): void {
    if (this.exited || (this.pty.cols === cols && this.pty.rows === rows)) {
      return;
    }
    this.pty.resize(cols, rows);
    this.screen.resize(cols, rows);
  }

  private handleOutput(data: string): void {
    this.lastOutputAt = new Date().toISOString();
    this.boundary.push(data, false);
    this.writeScreen(data, this.sizeOwner === undefined, () => {
      this.watchQuestion();
      this.notifyWatchers();
    });
    for (const [sink, state] of this.attached) {
      const text = state.filter.push(data, sink !== this.sizeOwner);
      if (text.length === 0) {
        continue;
      }
      if (state.pending) {
        state.pending.push(text);
      } else {
        sink.send({ event: "out", d: Buffer.from(text, "utf8").toString("base64") });
      }
    }
  }

  /**
   * 세션 경계가 끝낸 시퀀스 — 앱 상태 질의면 그 자리에서 한 번 답한다. 출력 덩어리를 헤드리스·붙은 화면에 흘리기 «전»에 동기로 불리므로
   * 같은 덩어리 뒤의 DA 질의에 대한 답(헤드리스·주인 화면)보다 먼저 PTY 에 들어간다.
   * 기록이 바뀌면(05b) 차단·상실을 센다. 루트 보고가 새로 시작되면 그때의 전경 그룹을 신원으로 한 번 보고, 루트 보고가 사라지면 신원을 비운다.
   */
  private observeBoundary(event: BoundaryEvent): void {
    const revision = this.status.revision();
    const hadRoot = this.status.rootState() !== "unknown";
    const reply = this.status.observe(event);
    if (reply !== undefined) {
      this.writePty(reply);
    }
    if (this.status.revision() === revision || !this.mailbox.accepting) return;
    const state = this.status.agentState();
    if (state === "blocked" || state === "error" || state === "unknown" || this.status.lost()) this.trouble += 1;
    if (this.status.rootState() === "unknown") {
      this.identity = undefined;
    } else if (!hadRoot) {
      const reportedAt = Date.now();
      this.identity = this.foreground(this.pty.pid).then((probe) => ({ reportedAt, sight: foregroundOf(probe, this.pty.pid) }),
        (error: unknown) => ({ reportedAt, sight: { ok: false as const, reason: errorCode(error) } }));
    }
    this.wake();
  }

  /** 헤드리스 화면의 질의 응답 — 지금 그리는 덩어리를 흘릴 때 주인이 없었으면 PTY 로 돌려준다. */
  private answerQuery(answer: string): void {
    if (this.headlessAnswers[0] === true) {
      this.writePty(answer);
    }
  }

  /** 지금 모드의 Enter 한 번(제출·에이전트 넣기의 둘째 쓰기). */
  private writeEnter(): void {
    this.writePty(this.compute().key(this.view(), "enter")!);
  }

  /** PTY 에 쓰는 곳은 여기 하나 — 입력 실행자와 터미널 응답만 부른다. */
  private writePty(data: string | Buffer): void {
    if (!this.exited) {
      this.pty.write(data);
    }
  }

  /** 웹 사용자 제출을 지금 써도 되나(입력 큐 설계 «4» 4) — 아니면 던진다. delayedEnter = 본문 뒤 Enter 가 붙는 제출. */
  private submitReady(delayedEnter: boolean): void {
    if (this.attached.size > 0) {
      throw new TermError("TERM_SUBMIT_ATTACHED", "This session is attached in a local terminal; type there directly. Nothing was sent.");
    }
    if (!delayedEnter) return;
    const state = this.status.agentState();
    if (state === "blocked") {
      throw new TermError("TERM_SUBMIT_BLOCKED", "The app on this session is waiting for an answer; answer it on the screen first. Nothing was sent.");
    }
    // ★처음부터 보고 없는 셸과 «보고하던 앱의 상태 상실»을 가른다 — 앞은 일반 제출 허용, 뒤와 오류는 직접 입력 안내(입력 큐 설계 «3.2»).
    if (state === "error") {
      throw new TermError("TERM_SUBMIT_APP_ERROR", "The app on this session reported an error; type on the screen directly. Nothing was sent.");
    }
    if (this.status.lost()) {
      throw new TermError("TERM_SUBMIT_UNVERIFIED", "The app state on this session could not be confirmed (it was reset); type on the screen directly. Nothing was sent.");
    }
    if (!this.status.reporting()) {
      // 보고 없는 대체 화면(질문·메뉴·판정 불명)도 본문 전에 닫는다 — 정상 셸(일반 화면)은 지금처럼 보낸다(0.21.3 · 설계 «3»).
      if (this.compute().modes(this.view()).altScreen && this.promptState() === "unknown") throw noInputBox();
      return;
    }
    const prompt = this.promptState();
    if (prompt === "draft") {
      throw new TermError("TERM_SUBMIT_DRAFT", "The app's input box already has text typed into it; finish or clear it on the screen first. Nothing was sent.");
    }
    if (prompt === "unknown") {
      throw noInputBox();
    }
  }

  /**
   * 빈 제출(Enter 한 번)을 지금 써도 되나(0.21.1 · 설계 «6» 4) — 상태를 보고하는 앱·상태를 잃은 앱·대체 화면에는 쓰지 않는다
   * (승인 메뉴에 Enter 가 들어가는 것을 막는다 — 사람이 화면을 보고 누르는 직접 키는 그대로). 보고 없는 일반 화면 셸만 기존대로 Enter 한 번.
   */
  private emptySubmitReady(): void {
    this.submitReady(false);
    if (this.status.reporting() || this.status.lost() || this.compute().modes(this.view()).altScreen) {
      throw noInputBox();
    }
  }

  /**
   * 단일 질문 창 관찰(0.21.3) — 상세 조회를 모르는 옛 계산 모듈(문자열만 돌려준다)·모양이 어긋난 답이면 undefined(질문 답을 열지 않는다).
   */
  private askSight(): AskSight | undefined {
    const module = this.compute();
    if (typeof module.inspectPrompt !== "function") return undefined;
    const seen: unknown = module.inspectPrompt(this.view(), "ask");
    return isAskSight(seen) ? seen : undefined;
  }

  /**
   * 질문 창이 나타나거나 바뀌거나 사라지면 화면 확인 번호를 올린다(0.21.3 · 설계 «3» — 웹이 본 질문과 답이 닿는 질문을 묶는다). 실제 그리기가 끝날 때마다
   * 부르고, 루트 질문 보고 중이거나 직전까지 질문이었을 때만 판독한다. 같은 질문 안의 ↓·편집은 지문이 같아 교체가 아니다. 잠금은 켜거나 풀지 않는다.
   */
  private watchQuestion(): void {
    const asking = this.status.rootQuestion();
    if (!asking && this.askKey === undefined) return;
    let sight: AskSight | undefined;
    try {
      sight = asking ? this.askSight() : undefined;
    } catch (error) {
      this.computing.failed("inspectPrompt", error);
    }
    const key = sight ? `${this.status.revision()}|${sight.form}` : asking ? "" : undefined;
    if (key === this.askKey) return;
    this.askKey = key;
    this.queue.renewCheck();
  }

  /** 입력칸 판정 — 새 판독(대체 화면의 Claude·Codex 입력란까지)이 없는 옛 계산 모듈이면 옛 판독(대체 화면은 판정 불가)으로 닫는다. */
  private promptState(): PromptState {
    const module = this.compute();
    return typeof module.inspectPrompt === "function" ? module.inspectPrompt(this.view()) : module.prompt(this.view());
  }

  /** 헤드리스 화면에 쓰는 곳은 여기 하나 — 덩어리마다 «헤드리스가 답하나»를 같은 순서로 줄 세운다. */
  private writeScreen(data: string, headlessAnswers: boolean, done?: () => void): void {
    this.headlessAnswers.push(headlessAnswers);
    this.screen.write(data, () => {
      this.headlessAnswers.shift();
      done?.();
    });
  }

  /** 준비 대기를 깨운다 — 각자 지금 상태를 다시 본다(끝나면 스스로 빠진다). */
  private wake(): void {
    for (const look of [...this.wakers]) look();
  }

  private notifyWatchers(): void {
    for (const [sink, armed] of this.watchers) {
      if (armed) {
        this.watchers.set(sink, false);
        sink.send({ event: "changed" });
      }
    }
  }

  private handleExit(exitCode: number, signal: number): void {
    this.exited = true;
    this.queue.close();
    this.mailbox.close();
    this.wake();
    const reset = Buffer.from(this.resetSequence(), "utf8").toString("base64");
    for (const sink of new Set([...this.attached.keys(), ...this.watchers.keys()])) {
      sink.send({ event: "exit", exitCode, signal, reset });
    }
    this.attached.clear();
    this.watchers.clear();
    this.screen.dispose();
  }

  /** 떼거나 끝날 때 되돌리는 글자 — 계산 모듈이 던지면(요청이 아니라 끝 처리라 오류를 돌려줄 곳이 없다) 남기고 모든 모드를 끄는 글자로. */
  private resetSequence(): string {
    try {
      return this.compute().reset(this.view());
    } catch (error) {
      this.computing.failed("reset", error);
      return FULL_TERMINAL_RESET;
    }
  }

  private compute(): ComputeModule {
    return this.computing.module();
  }

  private view(): ComputeView {
    return { terminal: this.screen, flags: this.flags };
  }

  /** 지금까지 받은 출력을 헤드리스 화면이 다 그릴 때까지 기다린다. */
  private settled(): Promise<void> {
    if (this.exited) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.writeScreen("", false, resolve));
  }
}

/**
 * node-pty 는 선택 의존성(optionalDependencies)이다 — 설치에 실패해도 setup·MCP 는 그대로 돌고,
 * term 을 쓸 때만 여기서 사람 말로 끊는다(설계 2-8 가안).
 */
async function loadNodePty(): Promise<typeof import("node-pty")> {
  try {
    return await import("node-pty");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TermError(
      "TERM_PTY_UNAVAILABLE",
      `ainecto term needs the optional package node-pty, which did not load on this machine (${reason}). `
        + "Reinstall the CLI (npm install -g ainecto) on macOS, Linux (glibc) or Windows (x64·arm64).",
    );
  }
}

/** 전경 우두머리의 실행 파일이 Claude 인가(macOS ps comm · Linux /proc exe 의 마지막 이름 — 기존 도구 이름 그대로). */
function isClaude(exe: string): boolean {
  return exe.slice(exe.lastIndexOf("/") + 1) === TERM_AGENT_TOOLS[0];
}

/** 입력칸을 확인하지 못한 웹 제출의 거절(본문 전 0바이트) — 빈 제출 거절도 같은 안내를 쓴다. */
function noInputBox(): TermError {
  return new TermError("TERM_SUBMIT_UNVERIFIED", "The app's input box could not be found on the screen; type on the screen directly. Nothing was sent.");
}
