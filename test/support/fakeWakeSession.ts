import { randomUUID } from "node:crypto";
import type { MailSkip } from "../../src/core/term/mailLaunch";
import { Mailbox } from "../../src/core/term/mailbox";
import type { NoticeHold, NoticeOutcome, Pointer, PointerSight } from "../../src/core/term/mailPointer";
import type { TurnSight } from "../../src/core/term/programStatus";
import type { SessionOwner } from "../../src/core/term/protocol";

/** 우편 깨우기 시험의 가짜 세션 — 진짜 우편함에, 가짜는 PTY 쪽(입력칸)뿐이고 붙인 줄과 Enter 를 센다. */
export const SERVER = "ainecto_mail_0a1b2c3d";
export type FakeMail = { server: string } | { cli: true } | { skip: MailSkip };
export const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** 입력칸 하나를 가진 가짜 세션 — 칸의 글·Enter 수·막힘을 시험이 바꾼다. */
export class FakeSession {
  readonly instance = randomUUID();
  readonly mailbox: Mailbox;
  readonly pasted: string[] = [];
  box = "";
  enters = 0;
  /** 0: 정상 · held: 붙인 뒤 Enter 를 막는다 · stuck: Enter 뒤에도 줄이 남는다 · refuse: 쓰기 전에 거절. */
  mode: "" | "held" | "stuck" | "refuse" = "";
  open = true;
  alive = true;
  owner: SessionOwner | undefined;
  changes = 0;
  /** 붙이기 직전에 끼워 넣을 일 · Enter 와 확인 사이에 끼워 넣을 일. */
  beforeType: () => void = () => undefined;
  afterType: () => void = () => undefined;
  afterEnter: () => void = () => undefined;
  onWake: () => void = () => undefined;
  readonly spec: { cwd: string; env: Record<string, string>; mail: FakeMail; command: string[]; project?: string };
  label: string | undefined;

  constructor(readonly name: string, readonly role: "main" | "sub" | "plain", mail: FakeMail = { server: SERVER }, tool = "claude") {
    this.spec = { cwd: "/w", env: {}, mail, command: [tool] };
    this.mailbox = new Mailbox(this.instance, true, () => this.onWake());
  }

  info = () => ({ pid: 1, kind: "user" });
  notifyWatchers = (): void => undefined;
  noticeOpen = (): boolean => this.open;
  noticeReady = (): boolean => this.open && this.box === "" && this.cards === 0;
  /** agy 의 소식 카드 수 · 누른 Esc · 누르기 직전에 끼워 넣을 일. */
  cards = 0;
  escapes = 0;
  beforeEscape: () => void = () => undefined;
  cardWaiting = (): boolean => this.open && this.box === "" && this.cards > 0;
  async dismissCard(_origin: unknown, check: () => void): Promise<void> {
    await tick();
    this.beforeEscape();
    check();
    this.escapes += 1;
    this.cards -= 1;
    this.changes += 1;
    this.onWake();
  }
  noticeMark = (): string => String(this.changes);
  enterCount = (): number => this.enters;
  others = (): number => 0;
  /** 붙인 뒤 사람이 손댔다 — 시험이 바꾼다. */
  touched = false;
  noticeTouched = (): boolean => this.touched;
  pointerSight(pointer: Pointer): PointerSight {
    const alone = this.box === pointer.line || (pointer.tail === true && this.box.endsWith(pointer.line));
    const seen = alone ? "alone" : this.box.includes(pointer.noticeId) ? "changed" : "absent";
    if (seen !== "absent") pointer.shown = true;
    return seen;
  }

  async typeNotice(pointer: Pointer, _origin: unknown, hold: NoticeHold, returned?: number): Promise<NoticeOutcome> {
    if (returned !== undefined) pointer.tail = true;
    await tick();
    this.beforeType();
    if (this.mode === "refuse") return { state: "not-sent", code: "TERM_AGENT_NOT_FRONT" };
    try {
      hold.check();
    } catch (error) {
      return { state: "not-sent", code: (error as { code: string }).code };
    }
    hold.typed();
    pointer.enters = this.enters;
    this.pasted.push(pointer.line);
    this.box += pointer.line;
    this.afterType();
    await tick();
    if (this.mode === "held") {
      this.pointerSight(pointer);
      return { state: "held", code: "TERM_SUBMIT_PARTIAL" };
    }
    return this.enter(pointer, hold);
  }

  async pressNotice(pointer: Pointer, _origin: unknown, hold: NoticeHold): Promise<NoticeOutcome> {
    await tick();
    return this.enter(pointer, hold);
  }

  private async enter(pointer: Pointer, hold: NoticeHold): Promise<NoticeOutcome> {
    try {
      hold.check();
    } catch (error) {
      // 진짜 세션처럼 — 붙인 줄은 두고 Enter 만 미룬다(TermSession.noticeOutcome).
      return { state: "held", code: (error as { code: string }).code };
    }
    hold.pressing();
    this.enters += 1;
    if (this.mode !== "stuck") this.box = "";
    this.afterEnter();
    await tick();
    return { state: this.pointerSight(pointer) === "absent" ? "submitted" : "leftover" };
  }

  // 끼어들기 — turn: 도는 차례가 있나 · 멈춤 키를 받은 앱이 하는 일은 시험이 바꾼다(기본: 바로 끝난다).
  turn = false;
  stops = 0;
  returned = false;
  onStop: () => void = () => this.end();
  end(): void {
    this.turn = false;
    this.changes += 1;
    this.onWake();
  }
  turnEnded = (): boolean => this.alive && !this.turn;
  stopRefusal = (): string | undefined => (!this.turn ? "the worker is not in the middle of a turn" : this.noticeReady() ? undefined : "the worker is waiting on a prompt");
  async stopTurn(_origin: unknown, check: () => void): Promise<void> {
    await tick();
    check();
    this.stops += 1;
    this.onStop();
  }
  inputReturned = (): boolean => this.returned && !this.turn;

  // 멈춘 작업자 알리기 — 시험이 상태를 보고하기 전에는 모름이라 아무것도 알리지 않는다.
  sight: TurnSight = "unknown";
  turnSight = (): TurnSight => this.sight;
  to(...sights: TurnSight[]): void {
    for (const sight of sights) {
      this.sight = sight;
      this.onWake();
    }
  }
  busyBehind = async (): Promise<boolean> => false;
  read = async (): Promise<string[]> => [];

  // 첫 과제(07) — 준비·제출이 바로 끝난다.
  awaitAgentReady = async () => ({ mark: 0 });
  submitWorkerInput = async (): Promise<void> => undefined;
}
