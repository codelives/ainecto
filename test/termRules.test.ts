import { AGENT_PASTE_CLOSE, AGENT_PASTE_OPEN } from "../src/core/term/agentPaste";
import { INPUT_QUEUE_MAX_BYTES, MAIL_MAX_BYTES } from "../src/core/term/limits";
import { buildWorkerInput, planMainLaunch, planWorkerLaunch, renderTermRules, TERM_AGENT_TOOLS, TERM_RULES_VERSION, toolInFront, toolOfExe } from "../src/core/term/termRules";

/** 시작문·작업자 첫 입력(term 우편함 07a · 설계 07 «6.3·6.4»·«10.1 시작문»). */
const ASSIGNMENT = {
  parentInstance: "515b0d28-c37b-4719-b5ff-58b37ec42b6f",
  taskId: "55309d5a-e24c-4f99-b012-521f252dccde",
  attemptId: "fc2482af-932b-491e-9952-11ea63906744",
};
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** 조립한 한 줄 → 규칙·되읽은 자료. */
function split(line: string): { rules: string; data: unknown } {
  const at = line.indexOf(` ${AGENT_PASTE_OPEN}`);
  expect(line.endsWith(AGENT_PASTE_CLOSE)).toBe(true);
  return { rules: line.slice(0, at), data: JSON.parse(line.slice(at + 1 + AGENT_PASTE_OPEN.length, -AGENT_PASTE_CLOSE.length)) };
}

describe("termRules — 시작문 한 벌(07a)", () => {
  it("판본 1 · 도구 셋 · 역할별 영어 원문에 실제 주소·업무가 없고 작업자 원문은 물리적 개행이 없다", () => {
    expect(TERM_RULES_VERSION).toBe(1);
    expect(TERM_AGENT_TOOLS).toEqual(["claude", "codex", "agy"]);
    const sub = renderTermRules("sub");
    const main = renderTermRules("main");
    expect(sub.startsWith("You are a worker.")).toBe(true);
    expect(sub.endsWith("Assignment JSON follows.")).toBe(true);
    expect(sub).not.toMatch(/[\r\n]/);
    expect(main.startsWith("Coordinate in the user's language.")).toBe(true);
    expect(main.split("\n\n")).toHaveLength(7);
    for (const text of [sub, main]) {
      expect(text).not.toMatch(UUID);
      expect(text).toMatch(/^[\x20-\x7e\n]+$/);
    }
  });
});

describe("buildWorkerInput — 규칙과 과제를 한 줄로(07a)", () => {
  it("작업자 원문 + 공백 하나 + 구분자로 감싼 과제 봉투 · 되읽으면 원문", () => {
    const brief = "빈 경로 오류를 재현하고 원인과 근거를 보고한다.";
    const line = buildWorkerInput(ASSIGNMENT, brief);
    const { rules, data } = split(line);
    expect(rules).toBe(renderTermRules("sub"));
    expect(data).toEqual({ ...ASSIGNMENT, task: brief });
    expect(Object.keys(data as object)).toEqual(["parentInstance", "taskId", "attemptId", "task"]);
  });

  it("과제의 CR/LF·탭·ESC·DEL·C1·방향 제어·붙여넣기 끝·가짜 구분자는 이스케이프돼 날 바이트로 남지 않는다", () => {
    const brief = "줄1\r\n줄2\t\x1b[31m색\x1b[201~끝\x7f\x85\u202e방향\u2028 <<<가짜>>>";
    const line = buildWorkerInput(ASSIGNMENT, brief);
    expect(line).not.toMatch(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
    expect(line.split(AGENT_PASTE_OPEN)).toHaveLength(2);
    expect(line.split(AGENT_PASTE_CLOSE)).toHaveLength(2);
    expect(split(line).data).toEqual({ ...ASSIGNMENT, task: brief });
  });

  it("과제 원문은 MAIL_MAX_BYTES 까지(UTF-8 바이트) · 넘으면 TERM_MAIL_TOO_LARGE · 한 줄은 입력 큐 상한 안", () => {
    const fits = "가".repeat(Math.floor(MAIL_MAX_BYTES / 3)) + "a".repeat(MAIL_MAX_BYTES % 3);
    expect(Buffer.byteLength(fits, "utf8")).toBe(MAIL_MAX_BYTES);
    const line = buildWorkerInput(ASSIGNMENT, fits);
    expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(INPUT_QUEUE_MAX_BYTES);
    expect(() => buildWorkerInput(ASSIGNMENT, `${fits}a`)).toThrow(expect.objectContaining({ code: "TERM_MAIL_TOO_LARGE" }));
    // 이스케이프로 가장 크게 불어나는 과제도 한 줄 상한 안이다(제어 글자 6배).
    expect(Buffer.byteLength(buildWorkerInput(ASSIGNMENT, "\x01".repeat(MAIL_MAX_BYTES)), "utf8")).toBeLessThanOrEqual(INPUT_QUEUE_MAX_BYTES);
  });

  it("빈 과제·공백뿐인 과제는 TERM_MAIL_EMPTY · 짝 없는 서로게이트(잘못된 UTF-8)는 TERM_BAD_REQUEST", () => {
    for (const brief of ["", " ", "\r\n\t 　"]) {
      expect(() => buildWorkerInput(ASSIGNMENT, brief), JSON.stringify(brief)).toThrow(expect.objectContaining({ code: "TERM_MAIL_EMPTY" }));
    }
    for (const brief of ["앞\ud800뒤", "\udc00", "끝\ud83d"]) {
      expect(() => buildWorkerInput(ASSIGNMENT, brief), JSON.stringify(brief)).toThrow(expect.objectContaining({ code: "TERM_BAD_REQUEST" }));
    }
    expect(split(buildWorkerInput(ASSIGNMENT, "이모지 😀")).data).toMatchObject({ task: "이모지 😀" });
  });
});

describe("termRules — 역할별 실행 계획(07c · 설계 «6.1»)", () => {
  const verified = { outside: true };

  it("총괄: Claude 는 시스템 문구 추가 · agy 는 임시 정의 폴더와 이름", () => {
    const main = renderTermRules("main");
    expect(planMainLaunch("claude", verified)).toEqual({ argv: ["claude", "--append-system-prompt", main],
      rules: { role: "main", channel: "system", version: TERM_RULES_VERSION, applied: true } });
    const agy = { dir: "/tmp/ainecto-main-x", name: "ainecto-main-0f088a0f-44e8-4ded-9287-39c063c919be" };
    expect(planMainLaunch("agy", { ...verified, agy }).argv).toEqual(["agy", "--add-dir", agy.dir, "--agent", agy.name]);
  });

  it("생략: 관리 PTY 안은 unverified, Codex 는 사용자 값을 띄우지 않고는 확인할 수 없어 늘 unverified, agy 정의 없음은 unsupported — 원래 도구 한 단어", () => {
    const plain = (reason: string) => ({ role: "plain", applied: false, reason });
    expect(planMainLaunch("claude", { outside: false })).toEqual({ argv: ["claude"], rules: plain("unverified") });
    expect(planMainLaunch("codex", verified)).toEqual({ argv: ["codex"], rules: plain("unverified") });
    expect(planMainLaunch("agy", verified)).toEqual({ argv: ["agy"], rules: plain("unsupported") });
  });

  it("작업자: 세 도구 모두 원래 도구 한 단어 · 첫 입력 통로", () => {
    for (const tool of TERM_AGENT_TOOLS) {
      expect(planWorkerLaunch(tool)).toEqual({ argv: [tool], rules: { role: "sub", channel: "first-input", version: TERM_RULES_VERSION } });
    }
  });
});

describe("지금 앞에 도는 프로그램의 도구(웹 목록 아이콘 — Ryan 12-19)", () => {
  const id = (pid: number, exe: string) => ({ pid, started: "Sat Dec 19 00:00:00 2026", startedBy: 0, exe });

  it("실행 파일의 마지막 이름이 세 도구 이름 그대로일 때만 그 도구 · 그 밖(셸·node·버전 파일·대소문자 다름)은 없음", () => {
    expect(toolOfExe("/Users/u/.local/bin/claude")).toBe("claude");
    expect(toolOfExe("claude")).toBe("claude");
    expect(toolOfExe("/opt/homebrew/bin/codex")).toBe("codex");
    expect(toolOfExe("agy")).toBe("agy");
    for (const exe of ["/bin/zsh", "-zsh", "node", "/Users/u/.local/share/claude/versions/2.1.353", "Claude", "claude-code", "", "/claude/x"]) {
      expect(toolOfExe(exe), exe).toBeUndefined();
    }
  });

  it("전경 그룹 우두머리로만 본다 — 우두머리가 도구면 그 도구 · 셸·다른 프로그램·우두머리 없음·못 봄은 null(터미널) · 도구의 자식만 도구 이름이어도 null", () => {
    expect(toolInFront({ ok: true, group: { group: 10, members: [id(10, "/Users/u/.local/bin/claude"), id(11, "caffeinate")] } })).toBe("claude");
    expect(toolInFront({ ok: true, group: { group: 10, members: [id(10, "codex")] } })).toBe("codex");
    expect(toolInFront({ ok: true, group: { group: 10, members: [id(10, "/bin/zsh")] } })).toBeNull();
    expect(toolInFront({ ok: true, group: { group: 10, members: [id(10, "/bin/sh"), id(11, "claude")] } })).toBeNull();
    expect(toolInFront({ ok: true, group: { group: 10, members: [id(11, "claude")] } })).toBeNull();
    expect(toolInFront({ ok: false, reason: "ps failed" })).toBeNull();
  });
});
