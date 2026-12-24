import { randomUUID } from "node:crypto";
// ★두 패키지는 webpack 으로 묶은 CJS 라 Node ESM 이 이름 있는 내보내기를 못 찾는다 — 기본 내보내기(module.exports)로 받는다.
import serializeAddon from "@xterm/addon-serialize";
import headless from "@xterm/headless";
import type { SerializeAddon } from "@xterm/addon-serialize";
import type { Terminal } from "@xterm/headless";
import type { IPty } from "node-pty";
import { defaultShellCommand, foregroundProcesses, openFiles, planLaunch, type ForegroundProbe } from "../os/launch";
import { conversationOf } from "./agyConversation";
import { agentInputResult, commandsRunning, evaluateAgentInput, foregroundOf, encodeAgentData, reporterInFront, type ReporterIdentity, type Sight } from "./agentPaste";
import { answerProblem, answerStep, type AnswerExpect, type AnswerStep } from "./askAnswer";
import { compute as builtInCompute, type ComputeModule, type ComputeView, type ScreenModes } from "./compute";
import { errorCode, inputCancelled, inputExpired, TermError } from "./errors";
import { InputQueue, type UserInput } from "./inputQueue";
import { carriesText, pasteBytes } from "./keys";
import { AGY_CARD_DISMISS_MAX, DAEMON_RESPONSE_TIMEOUT_MS, INPUT_REFLECT_WAIT_MS } from "./limits";
import { Mailbox, type InsertResult } from "./mailbox";
import type { MailSetup } from "./mailLaunch";
import { pointerSight, type NoticeHold, type NoticeOutcome, type Pointer, type PointerSight } from "./mailPointer";
import { mailView, type MailView } from "./mailView";
import { ProgramStatus, type AgentState, type TurnSight } from "./programStatus";
import { backgroundShown, isAskSight, type AskSight } from "./promptBox";
import type { SessionRole } from "./caller";
import type { SessionKind, SessionOwner, TermEvent } from "./protocol";
import { toolInFront, toolOfExe, type TermAgentTool, type TermRulesInfo } from "./termRules";
import { QueryFilter, type BoundaryEvent } from "./queryFilter";
import { FULL_TERMINAL_RESET, isInputSight, isStatusSight, trackScreenFlags, type InputSight, type ReadRange, type ScreenFlags, type StyledScreen } from "./screen";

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
  /** 우편 도구 준비(총괄 자동 수신) — 역할이 있는 생성에만. */
  mail?: MailSetup;
  /** 이 세션의 PATH 맨 앞에 둘 폴더(mailBin.ts). ★env 에는 넣지 않는다 — 작업자가 총괄의 env 를 물려받는다. */
  bin?: string;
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
export type InputOrigin = Pick<UserInput, "source" | "valid" | "remaining">;

/** 세션 PTY 의 전경을 OS 에서 읽는 곳(launch.foregroundProcesses) — 시험은 가짜를 넘긴다. */
export type ForegroundReader = (ptyPid: number) => Promise<ForegroundProbe>;
const OS_FOREGROUND: ForegroundReader = (ptyPid) => foregroundProcesses(ptyPid, DAEMON_RESPONSE_TIMEOUT_MS);

/** 사람의 «지금 넣기» 한 번(term 우편함 05b) — 본 우편함 판, 한 번만 쓰는 요청 id. */
export interface MailInsertRequest {
  revision: number;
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
    accepted: () => this.wake(),
    idle: () => this.onWake?.(),
  });
  /**
   * 보고한 도구의 신원(term 우편함 05b) — 루트 보고가 새로 시작될 때(보고 세대의 시작) 한 번 본 전경 그룹과 그 구성원. 같은 세대 안의 상태 변화(done 등)로는
   * 다시 정하지 않고, 루트 보고가 사라지면(clear·리셋·셸 프롬프트·상실) 비운다. 넣기는 그때의 우두머리가 지금도 같은 전경 그룹의 우두머리여야 하고, 보고 뒤에 들어왔을 수 있는 비우두머리 구성원이 없어야 한다.
   * 우편을 받는 세션만 본다.
   */
  private identity: Promise<ReporterIdentity> | undefined;
  /** 차단·상태 상실을 본 횟수 — 넣기가 확인을 시작한 때·본문을 쓴 때의 값과 다르면 그 사이 한 번이라도 봤다(지금 풀렸어도 거절). */
  private trouble = 0;
  /** Enter·줄바꿈이 든 쓰기의 누계({@link enterCount}). */
  private enters = 0;
  /** 그린 출력 덩어리의 누계 · 자동 안내가 줄에 세운 건수({@link noticeMark}). */
  private drawn = 0;
  private notices = 0;
  /** 과제(07 넣기)가 줄에 세운 건수 — 사람의 입력이 아니다({@link handled}). */
  private tasks = 0;
  /**
   * 지금 차례가 쉬던 상태에서 시작된 순간의 입력 누계(끼어들기) — 지금 누계와 같으면 이 차례에 줄 선 다른 입력이 없다. 우리가 누른 멈춤 키도 누계에 드니
   * 한 차례에 두 번 누를 수 없다. 권한 창에 답하고 이어진 차례는 다시 세지 않는다(그 답이 이미 누계를 올렸다).
   */
  private turnInputs = -1;
  /** 이 세션에 과제(07 넣기)를 한 번이라도 쓰기 시작했다 — 그 뒤의 과제는 살아 있는 작업자의 후속이라 빈칸에만 넣는다. */
  private tasked = false;
  /** 마지막 입력 쓰기 때의 {@link drawn} — 그 뒤에 그린 출력이 없으면 그 입력이 아직 화면에 없을 수 있다({@link blankInput}). */
  private typedAt = -1;
  /** 그 뒤에 그린 출력이 아직 없는 입력 쓰기에 글이 들었나({@link carriesText}) — 글 없는 키뿐이면 앱이 아무것도 그리지 않는 것이 정상일 수 있다. */
  private textPending = false;
  /** Esc 로 치운 소식 카드의 수와, 마지막 그 Esc 를 쓴 때의 {@link drawn}({@link cardWaiting}). */
  private cards = 0;
  private cardAt = -1;
  /** 헤드리스 화면에 넣은 쓰기마다 «이 덩어리의 질의에 헤드리스가 답하나» — 맨 앞이 지금 그리는 덩어리다. */
  private readonly headlessAnswers: boolean[] = [];
  private exited = false;
  /** 작업자 첫 입력의 준비 대기(07a) — 상태 변화·입력 접수·붙음·끝에서 한 번씩 다시 본다. */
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
  /** 앱 상태(집계 — {@link SessionInfo.agentState})가 바뀌었다 — holder 가 목록 구독자에게 알린다(웹 목록의 상태 표시). */
  onStateChange: (() => void) | undefined;
  /** 끝난 작업자를 저절로 닫지 않는다(`term new --keep-open` · `term keep-open`) — 후속 일을 받아도 그대로다. */
  keepOpen = false;
  /** 자동 안내를 다시 볼 까닭이 생겼다(우편·화면·상태·입력·붙음·크기) — holder 가 mailWake·autoClose 에 잇는다. */
  onWake: (() => void) | undefined;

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
      this.onWake?.();
    });
  }

  /** `computing` — 계산 모듈을 고르는 쪽(holder). 없으면 묶여 온 모듈. `foreground` — 전경을 읽는 곳(없으면 OS). */
  /** `beforeSpawn` — PTY 모듈을 불러온 뒤 띄우기 직전(07 «7.2» 2 — 이름·예약·총괄 생존·임대·기한 재확인). 던지면 띄우지 않는다. */
  static async start(spec: SessionSpec, onExit: (session: TermSession, exitCode: number, signal: number) => void,
    computing: SessionCompute = BUILT_IN_COMPUTE, foreground: ForegroundReader = OS_FOREGROUND, beforeSpawn?: () => void): Promise<TermSession> {
    const ptyModule = await loadNodePty();
    // ★원래 명령(spec.command)은 그대로 둔다 — 매니페스트·ls·runningPcs 판정이 그것을 본다. PTY 에는 실행 계획의 표현만 넘긴다.
    const plan = planLaunch(spec.launch ?? spec.command ?? defaultShellCommand(spec.env), spec.env, undefined, undefined, spec.input ?? "terminal");
    beforeSpawn?.();
    // 환경은 요청한 쪽의 것이다(웹 = `pc run` 이 켜질 때의 것 · `term new`·`restore` = 명령을 친 셸 · 작업 세션 = 총괄의 것). 거기가 `TERM=dumb` 이면
    // 화면이 있는 이 세션까지 물려받아 Codex 가 «계속할까요?»를 묻고 멈춘다 — 비었거나 dumb 일 때만 이 화면(xterm)의 이름을 준다. 맞는 값과 실행
    // 명령에 적은 TERM 은 그대로 · 입력을 받지 않는 관리 명령도 그대로 · Windows 의 node-pty 는 이 이름을 환경에 넣지 않는다(지금 동작 그대로).
    const unnamed = spec.input !== "none" && (!spec.env.TERM || spec.env.TERM === "dumb");
    const pty = ptyModule.spawn(plan.pty.file, plan.pty.commandLine, {
      cwd: spec.cwd,
      env: { ...spec.env, ...(spec.bin !== undefined ? { PATH: [spec.bin, spec.env.PATH].filter(Boolean).join(":") } : {}), [SESSION_ENV]: spec.name },
      ...(spec.cols && spec.rows ? { cols: spec.cols, rows: spec.rows } : {}),
      ...(unnamed ? { name: "xterm-256color" } : {}),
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

  /** 지금 앞에 도는 프로그램의 도구(웹 세션 목록 아이콘 — termRules.toolInFront) — 끝난 세션·못 본 전경·셸·그 밖의 프로그램은 null(터미널). */
  async frontTool(): Promise<TermAgentTool | null> {
    if (this.exited) return null;
    return toolInFront(foregroundOf(await this.foreground(this.pty.pid), this.pty.pid));
  }

  /**
   * 웹 화면의 우편 칸(term 우편함 05c · 설계 «6.1») — 우편함 판·건수·맨 앞 건 + 마지막으로 아는 OSC 7501 집계. 표(opId)는 holder 가 붙인다.
   * ★넣기 직전 두 확인을 대신하지 않는다(그건 {@link submitAgentInput} 이 쓰기 직전에 다시 본다). 본문은 싣지 않는다.
   */
  mailView(): MailView {
    return mailView({ ...this.mailbox.snapshot(), state: this.status.agentState(),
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
   * 그 사이 다른 입력은 끼지 않는다(입력 실행자). 조각이 없으면 Enter 한 번. ★로컬에 붙은 화면이 있으면 쓰기 전에 거절한다.
   * ★화면 판독·앱 상태로는 거절하지 않는다(0.21.5 · Ryan 12-19 «입력 엄청 막는 기능 제거해줘») — 입력란을 못 읽어도·앱이 답을 기다려도·초안이 있어도 본문+Enter.
   * ★질문 답(0.21.3) — 첫 쓰기 직전에 루트가 «선택 질문»으로 차단 중이고 그 창을 알아보면 이 제출은 끝까지 질문 답이다({@link answerSubmit}). 못 알아보면 일반 제출이다.
   */
  submit(parts: readonly string[], origin: InputOrigin): Promise<void> {
    const enter = (): void => this.writeEnter();
    const bytes = parts.reduce((sum, part) => sum + Buffer.byteLength(part, "utf8"), 0);
    if (parts.length === 0) {
      return this.queue.submit({ ...origin, bytes, settle: true, submit: true, check: () => this.submitReady(), write: enter });
    }
    /** 첫 쓰기 직전에 정한다 — 이 제출이 질문 답인가(그 뒤로 바꾸지 않는다). 후보는 루트 질문 보고 중일 때만 만들고 전경을 본다. */
    let answer: ReturnType<TermSession["answerSubmit"]> | undefined;
    let decided = false;
    return this.queue.submit({
      ...origin,
      bytes,
      settle: true,
      submit: true,
      inspect: async () => {
        if (!decided && answer === undefined && this.status.rootQuestion()) answer = this.answerSubmit(parts);
        if (answer) await answer.look();
      },
      check: (left) => {
        this.submitReady();
        if (!decided) {
          decided = true;
          if (answer && !answer.start(left)) answer = undefined;
          return;
        }
        answer?.check();
      },
      move: () => answer?.move(),
      write: () => {
        if (answer) answer.write();
        else this.writePty(parts.map((part) => this.compute().paste(this.view(), part)).join(""));
      },
      enter: {
        inspect: async () => {
          if (answer) await answer.look();
        },
        check: () => {
          this.submitReady();
          answer?.enterCheck();
        },
        write: enter,
      },
    });
  }

  /**
   * 질문 답 한 건(0.21.3 · 설계 _workspace/astra-dialog-answer-design.md «3»·«4») — 단일 질문·단일 선택 창의 직접 입력에 원문 한 줄을 붙이고 Enter 한 번.
   * start = 첫 쓰기 직전 — 답할 수 있으면(같은 루트 질문 보고 · 보고 세대의 그 Claude 가 전경 · 질문 창을 알아봄 · 붙여넣기 모드 · 한 줄에 드는 글 · 첫 걸음이
   * 이동이나 붙이기) 질문 창 지문·상태 판본·차단 횟수·크기·계산 모듈을 고정하고 true, 아니면 false(일반 제출로 간다 — 거절하지 않는다).
   * check·enterCheck = ↓ 뒤·Enter 직전 — 고정한 것과 기대한 초점이 그대로여야 한다(아니면 사유를 던지고 입력 실행자가 partial 로 감싼다).
   */
  private answerSubmit(parts: readonly string[]): {
    look(): Promise<void>; start(left: number): boolean; check(): void; move(): (() => void) | undefined; write(): void; enterCheck(): void;
  } {
    const text = parts[0] ?? "";
    let identity: ReporterIdentity | undefined;
    let now: Sight | undefined;
    /** 첫 검사 때 고정한 것 — 질문 창 지문 · 상태 판본 · 차단 횟수 · 크기 · 계산 모듈. */
    let fixed: { form: string; revision: number; trouble: number; size: string; module: ComputeModule } | undefined;
    let expect: AnswerExpect | undefined;
    let planned: "down" | "paste" | undefined;
    let next: AnswerExpect | undefined;
    const size = (): string => `${this.pty.cols}x${this.pty.rows}`;
    /** 지금 질문 창 관찰 — 같은 루트 질문 · 그 Claude 가 전경 · 창을 알아봄 · 붙여넣기 모드가 아니면 그 사유. */
    const sightOf = (): AskSight | string => {
      if (!this.status.rootQuestion()) return "the app is no longer waiting on one question";
      if (!now) return "the program in front was not checked";
      const front = reporterInFront({ identity, now, ...(this.spec.command === null ? { shellRoot: this.pty.pid } : {}),
        ...(this.spec.launch !== undefined ? { launchRoot: this.pty.pid } : {}), toolLeader: isClaude });
      if (!front.ok) return front.why;
      if (!isClaude(front.leader.exe)) return "the program in front is not Claude";
      const sight = this.askSight();
      if (!sight) return "the question on the screen could not be read";
      if (!this.compute().modes(this.view()).bracketedPaste) return "the app did not ask for pasted text";
      return sight;
    };
    /** ↓ 뒤·Enter 직전 — 고정한 것이 그대로인 관찰의 다음 걸음. 어긋나면 던진다. */
    const step = (): Extract<AnswerStep, { ok: true }> => {
      const sight = sightOf();
      if (typeof sight === "string") throw new TermError("TERM_SUBMIT_CHANGED", sight);
      if (fixed!.revision !== this.status.revision() || fixed!.trouble !== this.trouble) throw new TermError("TERM_SUBMIT_CHANGED", "the app state changed while answering");
      if (fixed!.size !== size() || fixed!.module !== this.compute()) throw new TermError("TERM_SUBMIT_CHANGED", "the screen changed while answering");
      const result = answerStep(fixed!.form, expect, sight, text);
      if (!result.ok) throw new TermError("TERM_SUBMIT_CHANGED", result.why);
      return result;
    };
    const plan = (result: Extract<AnswerStep, { ok: true }>): void => {
      if (result.next === "enter") throw new TermError("TERM_SUBMIT_CHANGED", "the answer was already typed");
      planned = result.next;
      next = result.expect;
    };
    return {
      look: async () => {
        if (identity === undefined) identity = await this.identity;
        now = foregroundOf(await this.foreground(this.pty.pid), this.pty.pid);
      },
      start: (left) => {
        if (parts.length !== 1) return false;
        const sight = sightOf();
        if (typeof sight === "string" || answerProblem(text, sight.room) !== undefined) return false;
        const first = answerStep(sight.form, undefined, sight, text);
        if (!first.ok || first.next === "enter") return false;
        // ↓ 마다·붙인 뒤 반영 대기가 하나씩 — 남은 기한이 그 최소치에도 못 미치면 첫 키 전에 거절한다(기한은 늘리지 않는다).
        const waits = (first.next === "down" ? first.downs : 0) + 1;
        if (left < waits * INPUT_REFLECT_WAIT_MS) throw inputCancelled("too little of its response time is left to move to the answer and check it");
        fixed = { form: sight.form, revision: this.status.revision(), trouble: this.trouble, size: size(), module: this.compute() };
        plan(first);
        return true;
      },
      check: () => plan(step()),
      move: () => {
        if (planned !== "down") return undefined;
        return () => {
          expect = next;
          planned = undefined;
          this.writePty(this.compute().key(this.view(), "down")!);
        };
      },
      write: () => {
        if (planned !== "paste") throw new TermError("TERM_SUBMIT_CHANGED", "the answer box was not ready");
        expect = next;
        planned = undefined;
        this.writePty(this.compute().paste(this.view(), text));
      },
      enterCheck: () => {
        if (step().next !== "enter") throw new TermError("TERM_SUBMIT_CHANGED", "the typed answer is not on the screen");
      },
    };
  }

  /**
   * 에이전트에 자료 한 줄(term 우편함 05b · 설계 05 «5.4» — 05 우편·07 첫 입력 공통). 같은 큐의 한 항목에서 감싼 본문을 bracketed paste 로 한 번 쓰고,
   * 반영 대기 뒤 Enter 를 따로 한 번 쓴다. 두 쓰기 직전마다 같은 두 확인(agentPaste.evaluateAgentInput) — 전경 관찰을 기다린 뒤 최신 상태로 동기 판정.
   * 본문 전 거절은 미실행(0바이트), Enter 전 거절은 partial, 쓰기가 던지면 unknown — 그 한 건의 결과일 뿐 세션을 잠그지 않는다. 재시도·지우기는 없다.
   * `hold` — 호출자의 실행권: check 는 본문 직전에 던질 수 있고(대상이 사라짐), written 은 본문 쓰기에 들어서는 순간 한 번, enter 는 Enter 직전에 던질 수 있다(partial).
   */
  submitAgentInput(line: string, origin: InputOrigin, hold?: AgentInputHold): Promise<void> {
    const body = pasteBytes(line, true);
    const front = this.agentFront();
    return this.queue.submit({
      ...origin,
      bytes: Buffer.byteLength(body, "utf8"),
      settle: true,
      submit: true,
      inspect: front.pin,
      check: () => {
        hold?.check();
        front.verify();
      },
      write: () => {
        hold?.written();
        front.mark();
        this.writePty(body);
      },
      enter: {
        inspect: front.look,
        check: () => {
          hold?.enter?.();
          front.verify();
        },
        write: () => this.writeEnter(),
      },
    });
  }

  /**
   * 넣기 한 건의 두 확인(05 «5.2» — 전경의 그 에이전트 · 차단 없음). pin = 보고 세대의 신원과 전경을 읽는다(본문 직전), look = 전경만 다시 읽는다 — 그 사이
   * 다른 프로그램이 보고해도 신원은 바꾸지 않는다. mark = 지금부터의 차단·상실을 센다. verify = 최신 상태로 동기 판정(아니면 던진다).
   */
  private agentFront(): { pin(): Promise<void>; look(): Promise<void>; mark(): void; verify(): void } {
    let identity: ReporterIdentity | undefined;
    let now: Sight | undefined;
    let since = this.trouble;
    const look = async (): Promise<void> => {
      now = foregroundOf(await this.foreground(this.pty.pid), this.pty.pid);
    };
    return {
      look,
      pin: async () => {
        since = this.trouble;
        identity = await this.identity;
        await look();
      },
      mark: () => {
        since = this.trouble;
      },
      verify: () => {
        if (!now) throw new TermError("TERM_AGENT_NOT_FRONT", "the program in front was not checked; nothing more was typed.");
        const verdict = evaluateAgentInput({ identity, now, ...(this.spec.command === null ? { shellRoot: this.pty.pid } : {}),
          ...(this.spec.launch !== undefined ? { launchRoot: this.pty.pid } : {}),
          state: this.status.agentState(), lost: this.status.lost(), troubled: this.trouble !== since, ended: this.exited });
        if (!verdict.ok) throw new TermError(verdict.code, `${verdict.why}; nothing more was typed.`);
      },
    };
  }

  /**
   * 자동 안내 한 줄(총괄 자동 수신 설계 «2») — 빈 입력칸에만 bracketed paste 로 한 번 붙이고, 반영 대기 뒤 그 줄만 온전히 있으면 Enter 한 번.
   * 그 사이 다른 입력·붙은 터미널·차단·판독 불가면 Enter 를 미루고(held) 큐를 놓는다 — 이어 누르는 것은 {@link pressNotice}. 지우거나 다시 붙이지 않는다.
   * returned(끼어들기) = 멈추기 전의 다른 입력 누계 — 빈칸 대신 앱이 도로 내놓은 입력({@link inputReturned}) 뒤에 붙인다: 맡긴 일을 잃지 않고, 옛 일이 시작되기 전에 새 우편이 읽힌다.
   */
  async typeNotice(pointer: Pointer, origin: InputOrigin, hold: NoticeHold, returned?: number): Promise<NoticeOutcome> {
    if (returned !== undefined) pointer.tail = true;
    const body = pasteBytes(returned === undefined ? pointer.line : ` ${pointer.line}`, true);
    const front = this.agentFront();
    const before = this.queue.accepted();
    const written = this.queue.submit({
      ...origin,
      bytes: Buffer.byteLength(body, "utf8"),
      settle: true,
      submit: true,
      inspect: front.pin,
      check: () => {
        hold.check();
        const refused = this.noticeRefusal(mark);
        if (refused) throw refused;
        if (!(returned === undefined ? this.blankInput() : this.inputReturned(returned))) throw new TermError("TERM_SUBMIT_CHANGED", "the input box is not empty or could not be read; nothing was typed.");
        front.verify();
      },
      write: () => {
        hold.typed();
        front.mark();
        pointer.enters = this.enters;
        pointer.others = this.others();
        this.writePty(body);
      },
      enter: { inspect: front.look, ...this.noticeEnter(pointer, front.verify, hold, () => mark) },
    });
    this.notices += this.queue.accepted() - before;
    // 이 한 건이 줄에 선 뒤의 누계 — 검사 때 이보다 크면 뒤에 사람 입력이 기다린다(양보한다).
    const mark = this.queue.accepted();
    return await this.noticeOutcome(written, pointer, "not-sent");
  }

  /** 보류한 안내의 Enter 한 번 — 같은 검사(다른 입력 없음·붙은 터미널 없음·전경·차단·안내만 온전히)를 다시 거친다. 못 누르면 계속 held. */
  async pressNotice(pointer: Pointer, origin: InputOrigin, hold: NoticeHold): Promise<NoticeOutcome> {
    const front = this.agentFront();
    const before = this.queue.accepted();
    const written = this.queue.submit({ ...origin, bytes: 1, settle: true, submit: true, reflect: true, inspect: front.pin,
      ...this.noticeEnter(pointer, front.verify, hold, () => mark) });
    this.notices += this.queue.accepted() - before;
    const mark = this.queue.accepted();
    return await this.noticeOutcome(written, pointer, "held");
  }

  /** 안내의 Enter — 두 길(바로 · 보류 뒤)이 같은 검사와 쓰기를 쓴다. */
  private noticeEnter(pointer: Pointer, verify: () => void, hold: NoticeHold, mark: () => number): { check(): void; write(): void } {
    return {
      check: () => {
        const refused = this.noticeRefusal(mark());
        if (refused) throw refused;
        hold.check();
        if (this.noticeTouched(pointer)) throw new TermError("TERM_SUBMIT_CHANGED", "other input reached the box after the notice; it is left for them");
        if (this.pointerSight(pointer) !== "alone") throw new TermError("TERM_SUBMIT_CHANGED", "the notice is not alone in the input box");
        verify();
      },
      write: () => {
        hold.pressing();
        this.writeEnter();
      },
    };
  }

  /** 쓰기의 끝 → 안내의 상태. Enter 까지 썼으면 반영을 기다려 입력칸을 떠났는지 본다(한 번 더 기다린 뒤에도 남으면 제출 누락). */
  private async noticeOutcome(written: Promise<void>, pointer: Pointer, unsent: "not-sent" | "held"): Promise<NoticeOutcome> {
    const { result, code } = await written.then(() => agentInputResult(undefined), agentInputResult);
    if (result !== "submitted") return { state: result === "partial" ? "held" : result === "not-sent" ? unsent : "unknown", ...(code !== undefined ? { code } : {}) };
    let seen: PointerSight = "unreadable";
    for (let look = 0; look < 2 && seen !== "absent" && !this.exited; look += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, INPUT_REFLECT_WAIT_MS));
      await this.settled();
      seen = this.pointerSight(pointer);
    }
    return { state: seen === "absent" ? "submitted" : seen === "unreadable" ? "unknown" : "leftover" };
  }

  /** 지금 입력칸 속의 그 안내 — 보였으면 그 사실을 기억한다. */
  pointerSight(pointer: Pointer): PointerSight {
    const seen = pointerSight(this.inputSight(), pointer);
    if (seen === "alone" || seen === "changed") pointer.shown = true;
    return seen;
  }

  /** 이 세션에 쓴 Enter·줄바꿈의 누계 — 보류한 안내가 사라졌을 때 누가 제출했을 수 있는지 가른다. */
  enterCount(): number {
    return this.enters;
  }

  /** 그 안내를 붙인 뒤 다른 입력(웹·로컬·다른 넣기 — 공백·커서 이동·지우기 포함)이 하나라도 들어왔다 — 그 안내에는 자동 Enter 를 다시 누르지 않는다. */
  noticeTouched(pointer: Pointer): boolean {
    return this.others() > pointer.others;
  }

  /** 받은 입력 중 자동 안내가 아닌 것의 누계. */
  others(): number {
    return this.queue.accepted() - this.notices;
  }

  /** 사람이 넣은 입력의 누계(저절로 닫기) — 받은 입력 중 자동 안내도 과제도 아닌 것 모두. 무엇인지 가리지 않는다(붙은 터미널의 자동 응답·웹의 휠도 센다). */
  handled(): number {
    return this.others() - this.tasks;
  }

  /**
   * 끼어들기 — 지금 차례에 멈추는 키를 눌러도 되나. 안 되면 그 까닭(누르지 않는다). 자동 안내와 같은 빈칸·붙은 터미널·줄 선 입력·차단 확인({@link noticeReady})에
   * 더해 앱이 스스로 «일하는 중»이고 이 차례에 다른 입력이 없었어야 한다. own = 줄에 선 우리 멈춤 키 자신의 수.
   */
  stopRefusal(own = 0): string | undefined {
    if (this.exited) return "the worker session ended";
    const state = this.status.agentState();
    if (state === "idle" || state === "done") return "the worker is not in the middle of a turn";
    if (!this.noticeReady()) return "the worker is waiting on a prompt, is being typed into, or its screen or state could not be read";
    if (this.queue.accepted() - own !== this.turnInputs) return "this turn was already stopped once or received other input";
    return undefined;
  }

  /**
   * 끼어들기 — 멈추는 키(Esc) 한 번. 쓰기 직전에 전경·상태·빈칸을 다시 보고, 어긋나면 0바이트로 거절한다. ★Claude·Codex 모두 Esc 한 번이 그 차례만 멈춘다
   * (12-23 실측 2.1.356·0.178.0 — 프로그램은 끝나지 않는다). check 는 부르는 쪽의 실행권(던지면 누르지 않는다).
   */
  stopTurn(origin: InputOrigin, check: () => void): Promise<void> {
    return this.pressEscape(origin, () => {
      const refused = this.stopRefusal(1);
      if (refused) throw new TermError("TERM_SUBMIT_CHANGED", refused);
      check();
    });
  }

  /**
   * 우편을 막는 소식 카드 하나를 지금 치워도 되나(agy · 오르카 antigravity-mail-announcement-dismiss) — 앱이 쉬고 · 빈칸 바로 위에 카드만 있고 · 붙은 터미널도 줄 선 입력도 없고 ·
   * 앞 Esc 뒤에 앱이 다시 그렸고 · 세션마다 정한 횟수 안이다. 묻는 창·도는 차례·쓰던 글이면 화면 판독이 card 라고 하지 않는다.
   */
  cardWaiting(): boolean {
    return this.cards < AGY_CARD_DISMISS_MAX && this.drawn > this.cardAt && this.cardShown();
  }

  /** 소식 카드에 Esc 한 번 — 쓰기 직전에 전경·상태·화면을 다시 보고, 어긋나면 0바이트로 거절한다. check 는 부르는 쪽의 실행권(던지면 누르지 않는다). */
  dismissCard(origin: InputOrigin, check: () => void): Promise<void> {
    return this.pressEscape(origin, () => {
      if (!this.cardWaiting()) throw new TermError("TERM_SUBMIT_CHANGED", "the notice card is no longer the only thing on the screen; nothing was pressed");
      check();
    }, () => {
      this.cards += 1;
      this.cardAt = this.drawn;
    });
  }

  /** 자동으로 누르는 Esc 한 번 — check 가 던지거나 전경이 그 앱이 아니면 쓰지 않는다. pressing 은 쓰기에 들어서는 순간 한 번. */
  private pressEscape(origin: InputOrigin, check: () => void, pressing: () => void = () => undefined): Promise<void> {
    const front = this.agentFront();
    const before = this.queue.accepted();
    const written = this.queue.submit({ ...origin, bytes: 1, settle: true, submit: true, reflect: true,
      inspect: async () => {
        await front.pin();
        // 전경을 보는 사이 온 출력까지 그린 화면으로 판정한다 — 막 뜬 창에 Esc(거절)를 보내지 않게.
        await this.settled();
      },
      check: () => {
        check();
        front.verify();
      },
      write: () => {
        pressing();
        this.writePty(this.compute().key(this.view(), "escape")!);
      },
    });
    // 우리 키다 — 사람 입력({@link others})으로 세지 않는다.
    this.notices += this.queue.accepted() - before;
    return written;
  }

  /**
   * 멈춘 앱이 방금 낸 입력을 입력칸에 도로 내놓았나 — Claude 는 답을 내기 전에 멈추면 그렇게 한다(12-23 실측). others = 멈추기 전의 다른 입력 누계:
   * 그때 빈칸을 확인했고 그 뒤 다른 입력이 없었으니 칸의 글은 앱이 되돌린 것뿐이다.
   */
  inputReturned(others: number): boolean {
    return this.noticeOpen() && this.turnEnded() && this.others() === others && this.inputSight()?.state === "draft";
  }

  /** 앱이 자기 턴을 끝냈나 — 묻는 중이거나 상태를 모르면 거짓. 뒤에서 도는 하위 작업은 보지 않는다. */
  turnEnded(): boolean {
    const state = this.status.agentState();
    return !this.exited && (state === "idle" || state === "done") && !this.status.lost();
  }

  /** 지금 차례의 모양(workerStops) — 끝난 세션이면 상태 모름. */
  turnSight(): TurnSight {
    return this.exited ? "unknown" : this.status.turnSight();
  }

  /**
   * 차례를 끝냈지만 뒤에서 도는 일이 보이나(workerStops) — 앱은 명령을 남긴 채 done 을 보고할 수 있다(Codex). ★{@link quietMark}·{@link commandsDone} 과 반대로 모르면 거짓이다:
   * 잘못 닫는 것은 해롭지만, 멈춤을 숨기느니 한 번 더 알리는 편이 낫다. 화면은 agy 의 작업 목록만 본다 — Claude 는 도는 동안 스스로 working 이고(실측 2.1.356),
   * Codex 의 하위 에이전트 흔적은 끝난 뒤에도 남아 도는 증거가 아니다.
   */
  async busyBehind(): Promise<boolean> {
    await this.settled();
    if (this.exited) return false;
    const below: unknown = this.compute().inspectPrompt?.(this.view(), "status");
    if (isStatusSight(below) && below.tool === "agy" && backgroundShown(below)) return true;
    const probe = await this.foreground(this.pty.pid);
    return probe.ok && commandsRunning(probe, this.pty.pid);
  }

  /**
   * 저절로 닫아도 될 만큼 조용하면 그때의 판, 아니면 undefined(autoClose) — 앱과 그 하위(서브에이전트)가 모두 쉬고 · 빈 입력칸이 확인되고 · 그 아래에 뒤에서 도는 일이
   * 보이지 않고 · 기다리는 입력이 없고 · 붙은 터미널도 화면을 보는 쪽(웹·`term wait`)도 없다. 판이 달라졌으면 그 사이 상태나 입력이 움직였다.
   * agy 의 빈칸 위에 소식 카드가 떠 있어도 조용한 것이다(닫을 때는 아무 키도 쓰지 않는다).
   */
  quietMark(): string | undefined {
    if (!this.status.atRest() || this.watchers.size > 0 || !(this.noticeReady() || this.cardShown())) return undefined;
    const below: unknown = this.compute().inspectPrompt?.(this.view(), "status");
    return isStatusSight(below) && !backgroundShown(below) ? `${this.status.revision()}:${this.trouble}:${this.queue.accepted()}` : undefined;
  }

  /**
   * 뒤에서 도는 명령이 없다고 확인되나(저절로 닫기) — 앱은 명령을 남긴 채 done 을 보고할 수 있다(Codex). 공용 백그라운드 서버에 붙는 실행은 명령이 이 세션의
   * 자손이 아니라 모른다 — Codex 는 우편 도구를 붙일 때 `--no-daemon`, agy 는 CLI 로 깨울 때 `--no-server` 로 떼어 놓는다(mailLaunch). agy 가 명령을 어떤 프로세스로
   * 띄우는지는 실물로 보지 못해, 자손이나 이 터미널에 남은 프로세스가 하나라도 있으면 도는 것으로 본다.
   */
  async commandsDone(): Promise<boolean> {
    const { command, mail } = this.spec;
    if (command?.[0] !== "claude" && !(mail && !("skip" in mail))) return false;
    return !commandsRunning(await this.foreground(this.pty.pid), this.pty.pid, command?.[0] === "agy");
  }

  /** 이 세션의 agy 가 지금 앞에 띄운 대화의 번호 — 못 보거나 하나로 정해지지 않으면 undefined(던지지 않는다). */
  async agyConversation(): Promise<string | undefined> {
    return conversationOf(await openFiles(this.pty.pid, DAEMON_RESPONSE_TIMEOUT_MS) ?? []);
  }

  /** 자동 안내를 지금 붙여도 될 만한가 — {@link noticeOpen} 에 더해 이 도구의 빈 입력칸이 확인된다. */
  noticeReady(): boolean {
    return this.noticeOpen() && this.blankInput();
  }

  /**
   * 이 도구의 입력칸이 비었다고 확인되나 — 친 글이 있으면 그 쓰기 뒤에 그린 출력이 있어야 한다. 앱이 친 글을 늦게 그리면 화면의 빈칸은 증거가 아니다
   * (그 사이엔 붙이지 않고, 앱이 다시 그리면 그때 다시 본다). 글 없는 키(Ctrl+U·화살표·Esc)뿐이면 출력이 없어도 빈칸이다 — 앱이 다시 그리지 않아 밤새
   * 막히지 않게. 쓰기 직전 판정은 입력 실행자의 반영 대기(마지막 쓰기 + INPUT_REFLECT_WAIT_MS) 뒤라, 남는 틈은 그보다 늦게 그리는 이전 입력 불러오기(↑)·자동 채움(Tab)뿐이다.
   */
  private blankInput(): boolean {
    return this.settledSight()?.state === "blank";
  }

  /** 쉬는 agy 의 빈칸 바로 위에 소식 카드가 떠 있나. */
  private cardShown(): boolean {
    return this.noticeOpen() && this.turnEnded() && this.settledSight()?.state === "card";
  }

  /** 입력칸 — 친 글이 아직 그려지지 않았을 수 있으면 undefined. */
  private settledSight(): InputSight | undefined {
    return this.drawn > this.typedAt || !this.textPending ? this.inputSight() : undefined;
  }

  /**
   * 자동 안내의 Enter 까지 갈 만한가(줄에 서기 전의 값싼 확인 — 전경은 쓰기 직전에 본다). 끝나지 않았고 · 로컬 터미널이 붙어 있지 않고 · 기다리는 입력이 없고 ·
   * 상태가 대기·작업 중·끝냄이다.
   */
  noticeOpen(): boolean {
    const state = this.status.agentState();
    return !this.exited && this.attached.size === 0 && !this.queue.busy() && (state === "idle" || state === "working" || state === "done") && !this.status.lost();
  }

  /**
   * 입력 조건의 판 — 쓰기 직전에 거절된 뒤 이 값이 그대로면 다시 시도하지 않는다(전경 조회를 되풀이하지 않게). 자동 안내 자신의 건은 뺀다.
   * 작업 중에는 출력이 끊임없이 이어지므로 화면 변화를 세지 않는다 — 턴이 끝나면 상태가 바뀐다.
   */
  noticeMark(): string {
    return [this.status.revision(), this.trouble, this.queue.accepted() - this.notices, this.attached.size, this.pty.cols, this.pty.rows,
      this.status.agentState() === "working" ? "" : this.drawn].join(":");
  }

  /** 자동 안내를 쓰면 안 되는 경합 — 끝·붙은 로컬 터미널·뒤에 온 다른 입력. */
  private noticeRefusal(mark: number): TermError | undefined {
    if (this.exited) return new TermError("TERM_SESSION_ENDED", "the session ended");
    if (this.attached.size > 0) return new TermError("TERM_SUBMIT_ATTACHED", "this session is attached in a local terminal");
    if (this.queue.accepted() !== mark) return inputCancelled("another input reached this session");
    return undefined;
  }

  /** 이 세션이 띄운 도구의 입력칸(붙여넣기 모드일 때만) — 다른 도구의 칸·판정 불가·관찰을 모르는 옛 계산 모듈이면 undefined. */
  private inputSight(): InputSight | undefined {
    const module = this.compute();
    if (typeof module.inspectPrompt !== "function" || !module.modes(this.view()).bracketedPaste) return undefined;
    const seen: unknown = module.inspectPrompt(this.view(), "input");
    return isInputSight(seen) && seen.tool === this.spec.command?.[0] ? seen : undefined;
  }

  /**
   * 작업자 첫 입력의 준비 대기(term 우편함 07a · 설계 07 «7.2» 3·4) — 도구의 첫 루트 상태 보고와 그때 본 신원을 사건(상태 변화·입력 접수·붙음·끝·취소)으로만
   * 기다린다. 폴링·별도 대기 상수 없음 — 남은 요청 기한(데몬 응답 기한 이하)이 지나면 미실행. 큐를 점유하지 않는다. 경합({@link contention})·취소면 쓰지 않고 거절한다.
   * ★막 띄운 작업자(과제를 아직 안 받음)가 막혔다고 알리면 풀릴 때까지 같은 기한 안에서 기다린다 — agy 는 켜질 때마다 로그인을 확인하는 2~3초를 blocked 로 알린다
   * (실물 12-23). 신뢰·승인 창처럼 풀리지 않으면 막혔다는 까닭으로 미실행이다. 과제를 받은 뒤의 막힘은 일하다 묻는 것이라 기다리지 않는다.
   * 준비되면 그때의 입력 누계 — {@link submitWorkerInput} 에 그대로 넘긴다. 전경·대화상자 판정은 넣기 직전의 05 두 확인이 한다.
   */
  awaitAgentReady(remaining: number, signal: AbortSignal): Promise<{ mark: number }> {
    const mark = this.queue.accepted();
    const blocked = (): boolean => !this.tasked && this.status.agentState() === "blocked";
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
        else resolve({ mark });
      };
      const look = (): void => {
        const refused = refusal();
        if (refused) return finish(refused);
        const identity = this.identity;
        if (identity) void identity.then(() => this.identity === identity && !blocked() && finish(refusal()));
      };
      const timer = setTimeout(() => finish(blocked() ? new TermError("TERM_SUBMIT_BLOCKED", "the app is still waiting for an answer on its screen; nothing was sent.")
        : inputExpired()), Math.max(0, Math.min(remaining, DAEMON_RESPONSE_TIMEOUT_MS)));
      this.wakers.add(look);
      signal.addEventListener("abort", look);
      look();
    });
  }

  /**
   * 작업자 첫 입력 한 건(07a · 설계 07 «7.2» 5·«7.3») — 05 공통 넣기({@link submitAgentInput}) 그대로, 넣기 전과 본문 직전에 경합을 한 번 더 본다.
   * mark = 준비 대기가 돌려준 입력 누계. hold = 07 의 시도 가드(본문 직전 check · 본문 진입 written · Enter 직전 enter).
   * ★이미 과제를 받은 세션(살아 있는 작업자의 후속)이면 자동 안내와 같은 빈칸 확인({@link blankInput})을 본문 직전에 거친다 — 아니면 0바이트 not-sent
   * (쓰던 글과 함께 제출하지 않는다 · 가 P0-3). 막 띄운 작업자의 첫 과제는 그대로다.
   */
  submitWorkerInput(line: string, origin: InputOrigin, mark: number, hold: AgentInputHold): Promise<void> {
    const refused = this.contention(mark, false);
    if (refused) return Promise.reject(refused);
    const follow = this.tasked;
    const before = this.queue.accepted();
    const written = this.submitAgentInput(line, origin, {
      ...hold,
      check: () => {
        const late = this.contention(mark, true);
        if (late) throw late;
        if (follow && !this.blankInput()) throw new TermError("TERM_SUBMIT_CHANGED", "the worker's input box is not empty or could not be read; nothing was sent.");
        hold.check();
      },
      written: () => {
        this.tasked = true;
        hold.written();
      },
    });
    this.tasks += this.queue.accepted() - before;
    return written;
  }

  /**
   * 위임을 지금 쓰면 안 되는 경합(07 «7.2» 4) — 끝·붙은 로컬 터미널·mark 뒤에 받은 다른 입력·(own 이 아니면) 먼저 줄 선 입력. 없으면 undefined.
   * own = 이 넣기 한 건이 이미 줄에 섰다(누계 +1 은 자기 것).
   */
  private contention(mark: number, own: boolean): TermError | undefined {
    if (this.exited) return new TermError("TERM_SESSION_ENDED", "The session ended before the task was typed; nothing was sent.");
    if (this.attached.size > 0) {
      return new TermError("TERM_SUBMIT_ATTACHED", "This session is attached in a local terminal, so the task was not typed automatically. Nothing was sent.");
    }
    if (this.queue.accepted() !== mark + (own ? 1 : 0) || (!own && this.queue.busy())) return inputCancelled("another input reached this session first");
    return undefined;
  }

  /**
   * 사람의 «지금 넣기» 한 번(term 우편함 05b · 설계 05 «5.1·5.4») — 맨 앞 미확인 우편 한 건만. 판이 지금과 다르거나 실행권을 못 받으면 stale(쓰기 0).
   * 넣기는 읽음을 바꾸지 않는다(수령표는 세션이 check·ack). 우편 본문·붙여넣기 바이트는 돌려주지 않는다.
   */
  async insertMail(request: MailInsertRequest, origin: Pick<UserInput, "source" | "valid" | "remaining">): Promise<MailInsertOutcome> {
    const claimed = this.mailbox.claim(request.revision, request.opId);
    if (!claimed.ok) return { result: "stale", code: claimed.reason };
    const { mailId } = claimed;
    const outcome = await this.submitAgentInput(encodeAgentData(claimed.value), origin, {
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
    await this.drained(reader);
    return this.compute().read(this.view(), range);
  }

  private async drained(reader?: SessionSink): Promise<void> {
    if (reader && this.watchers.has(reader)) {
      this.watchers.set(reader, true);
    }
    await this.settled();
  }

  /** 이 세션이 띄운 도구의 «지금 입력칸에 딸린» 상태줄(KAN-2042) — 읽는 규칙은 {@link read} 와 같다. 입력칸이 안 보이거나 다른 도구의 칸이면 undefined. */
  async readStatus(reader?: SessionSink): Promise<string[] | undefined> {
    await this.drained(reader);
    const seen: unknown = this.compute().inspectPrompt?.(this.view(), "status");
    return isStatusSight(seen) && seen.tool === this.spec.command?.[0] ? seen.lines : undefined;
  }

  /**
   * {@link read} 와 같은 줄에 글자 속성·커서까지(원격 웹 화면 — 색·흐림을 칠한다) + 그 순간의 모드. ★둘을 한 번의 그리기 완료 시점에서 함께 읽는다.
   */
  async readStyled(range: ReadRange, reader?: SessionSink): Promise<{ screen: StyledScreen; modes: ScreenModes }> {
    await this.drained(reader);
    const module = this.compute();
    return { screen: module.readStyled(this.view(), range), modes: module.modes(this.view()) };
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
    this.onWake?.();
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
    return this.queue.submit({ source: sink, valid, bytes: bytes.length, settle: false, write: () => this.writePty(bytes) });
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
    this.onWake?.();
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
    this.onWake?.();
  }

  private handleOutput(data: string): void {
    this.lastOutputAt = new Date().toISOString();
    this.boundary.push(data, false);
    this.writeScreen(data, this.sizeOwner === undefined, () => {
      this.drawn += 1;
      this.notifyWatchers();
      this.onWake?.();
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
    const root = this.status.rootState();
    const hadRoot = root !== "unknown";
    const before = this.status.agentState();
    const reply = this.status.observe(event);
    if (reply !== undefined) {
      this.writePty(reply, false);
    }
    const state = this.status.agentState();
    if (state !== before) this.onStateChange?.();
    if ((root === "idle" || root === "done") && this.status.rootState() === "working") this.turnInputs = this.queue.accepted();
    if (this.status.revision() === revision || !this.mailbox.accepting) return;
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
      this.writePty(answer, false);
    }
  }

  /** 지금 모드의 Enter 한 번(제출·에이전트 넣기의 둘째 쓰기). */
  private writeEnter(): void {
    this.writePty(this.compute().key(this.view(), "enter")!);
  }

  /** PTY 에 쓰는 곳은 여기 하나 — 입력 실행자와 터미널 응답(input=false: 앱의 질의에 대한 답 — 입력칸을 바꾸지 않는다)만 부른다. */
  private writePty(data: string | Buffer, input = true): void {
    if (data.includes("\r") || data.includes("\n")) this.enters += 1;
    if (input) {
      this.textPending = carriesText(data) || (this.textPending && this.drawn === this.typedAt);
      this.typedAt = this.drawn;
    }
    if (!this.exited) {
      this.pty.write(data);
    }
  }

  /** 웹 사용자 제출을 지금 써도 되나 — 로컬 터미널에 붙어 있으면 던진다(화면·앱 상태는 보지 않는다 — 0.21.5). */
  private submitReady(): void {
    if (this.attached.size > 0) {
      throw new TermError("TERM_SUBMIT_ATTACHED", "This session is attached in a local terminal; type there directly. Nothing was sent.");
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
    this.onWake?.();
  }

  /** 화면을 보는 쪽에 «바뀜»을 알린다 — 출력·우편과 우편 도구의 준비(봉인 화면의 진행 칸)가 바뀔 때. */
  notifyWatchers(): void {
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

/** 전경 우두머리의 실행 파일이 Claude 인가(도구 판정 한 곳 — termRules.toolOfExe). */
function isClaude(exe: string): boolean {
  return toolOfExe(exe) === "claude";
}
