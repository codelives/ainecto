import { isLaunchValue, MODE_MINE, type AgentActual, type AgentActualReader, type AgentLaunchAdapter, type AgentMode, type AgentModel,
  type AgentOptions } from "./agentLaunchModel";
import { stoppedOptions, superviseChild } from "./agentLaunchRun";
import { fullAccessMode, webModeArgs } from "./webLaunch";

/**
 * Antigravity(agy) 기본 Agent 어댑터(KAN-2042 순서 1). 조회 = `agy models`(stdout 에 «ID\t표시명» 줄 · 진행 안내는 stderr — 설계 2.3).
 * `--json` 은 이 판에 없다(실측 1.6.0 exit 1). `agy usage` 는 앞세우지 않는다(설계 5.2).
 */

/**
 * 권한 — 인자는 웹 총괄과 같은 표({@link webModeArgs})에서. ★auto(`--mode auto`)는 OS·계정 정책·보호 환경 검증 전이라 넣지 않는다(설계 4.1).
 * «모두 허용»은 Ryan 12-23 결정으로 넣었다 — 이 판의 도움말에 있을 때만 알린다(helpDeclares).
 */
const FULL_ACCESS = fullAccessMode("agy");
const AGY_MODES: readonly AgentMode[] = [
  ...[MODE_MINE, "plan", "acceptEdits"].map((id) => ({ id, args: webModeArgs("agy", id) })),
  { id: FULL_ACCESS, args: webModeArgs("agy", FULL_ACCESS), danger: true },
];

interface Row {
  id: string;
  label: string;
}

/** 변형 판정 — ID 끝 «-단계» 와 표시명 끝 «(단계)» 가 같은 낱말(대소문자·공백 무시)일 때만. 단계 낱말 목록을 두지 않는다. */
function variantOf(row: Row): { key: string; base: string; effort: string } | undefined {
  const id = /^(.+)-([A-Za-z0-9]+)$/.exec(row.id);
  const label = /^(.*\S)\s*\(([^()]+)\)$/.exec(row.label);
  if (!id || !label) return undefined;
  const effort = id[2]!.toLowerCase();
  if (label[2]!.replace(/\s+/g, "").toLowerCase() !== effort) return undefined;
  return { key: `${id[1]}\u0000${label[1]}`, base: label[1]!, effort };
}

/**
 * `agy models` stdout 줄 → 후보(순수). ID·표시명 양쪽에서 단계·계열이 명확한 변형이 둘 이상인 계열만 한 모델로 묶는다 —
 * 그 모델엔 단계 없는 행이 없다(단계 선택 필수). 변형 하나뿐이거나 애매한 행은 원본 행 그대로(단계 든 표시명 한 줄).
 * ★ID 를 잘라 가상의 기본 모델을 만들거나 접미사를 조립하지 않는다 — 실행값은 늘 원본 ID 하나이고, `--effort` 를 덧붙이지 않는다.
 * 묶음의 화면 키는 첫 변형의 원본 ID. 순서는 원래 순서(묶음은 첫 변형 자리). 같은 ID 재등장은 버린다.
 */
export function agyOptionsFrom(lines: readonly string[]): AgentOptions {
  const rows: Row[] = [];
  for (const line of lines) {
    const [rawId = "", ...rest] = line.split("\t");
    const id = rawId.trim();
    if (!isLaunchValue(id) || rows.some((row) => row.id === id)) continue;
    rows.push({ id, label: rest.join("\t").trim() || id });
  }
  const variants = rows.map(variantOf);
  const members = new Map<string, number>();
  for (const variant of variants) if (variant) members.set(variant.key, (members.get(variant.key) ?? 0) + 1);
  const models: AgentModel[] = [];
  const grouped = new Map<string, AgentModel>();
  rows.forEach((row, index) => {
    const variant = variants[index];
    if (!variant || (members.get(variant.key) ?? 0) < 2) {
      models.push({ id: row.id, label: row.label, choices: [{ args: ["--model", row.id] }] });
      return;
    }
    const choice = { effort: variant.effort, args: ["--model", row.id] };
    const group = grouped.get(variant.key);
    if (group) {
      (group.choices as Array<typeof choice>).push(choice);
      return;
    }
    const model: AgentModel = { id: row.id, label: variant.base, choices: [choice] };
    grouped.set(variant.key, model);
    models.push(model);
  });
  // 계정을 알려 주는 빠른 조회가 없다 — 지금 계정으로 다시 조회한 목록 전체를 비교값으로 쓴다(계정이 바뀌어도 만들 때의 계정 목록에 있어야 띄운다).
  return models.length === 0 ? { state: "unsupported", modes: AGY_MODES, reason: "noModels" }
    : { state: "ready", modes: AGY_MODES, models, basis: JSON.stringify(rows) };
}

/** 표시명 대조 — 대소문자·공백 차이만 무시. */
const sameLabel = (a: string, b: string) => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * 첫 입력 전 판독(순수) — TUI 상태줄 «<모드> · <계열 표시명> · <단계>»(실측 1.6.0: 기본 «auto · Gemini 4 Hydrogen · high» ·
 * `--model …-low --mode plan` 이면 «plan · Gemini 4 Hydrogen · low» · 폴더 신뢰 대화상자 뒤에도 같은 줄). 총괄 정의(`--agent N`)로 띄우면
 * «<모드> · N (<계열 표시명> · <단계>)  /agents»(실측 1.6.1 — 한 줄에 다 들어가지 않으면 줄째 숨긴다. holder 가 확인 동안 N 만큼 넓힌다). 모드 낱말은 권한 args 의 값과,
 * 계열·단계는 이번 조회 후보(묶음 표시명 + 그 단계 · 또는 «계열 (단계)» 원본 행)와 잇는다. 후보에 없으면 그 칸은 비운다.
 */
export const agyReadActual: AgentActualReader = ([line = ""], { modes, models }) => {
  const status = /^(\S+) · \S+ \((.+) · (\S+)\)(?:\s+\/agents)?$/.exec(line) ?? /^(\S+) · (.+?) · (\S+)$/.exec(line);
  if (!status) return undefined;
  const [, modeWord, family, effortWord] = status as unknown as [string, string, string, string];
  const effort = effortWord.toLowerCase();
  const actual: AgentActual = {};
  const mode = modes.find((candidate) => candidate.args.length > 0 && candidate.args[candidate.args.length - 1] === modeWord);
  if (mode) actual.mode = mode.id;
  const grouped = models.filter((model) => sameLabel(model.label, family) && model.choices.some((choice) => choice.effort === effort));
  const raw = models.filter((model) => sameLabel(model.label, `${family} (${effortWord})`));
  if (grouped.length === 1) Object.assign(actual, { model: grouped[0]!.id, effort });
  else if (grouped.length === 0 && raw.length === 1) actual.model = raw[0]!.id;
  return actual;
};

export const agyLaunchAdapter: AgentLaunchAdapter = {
  agent: "antigravity",
  modes: AGY_MODES,
  async query(program, run) {
    const result = await superviseChild(run, program.path, ["models"], (io) => {
      const lines: string[] = [];
      io.endInput();
      return {
        line: (line) => lines.push(line),
        done: io.exited.then((exit): AgentOptions => {
          if (exit.spawnError) return { state: "failed", reason: `spawn:${exit.spawnError}` };
          if (exit.code !== 0) return { state: "failed", reason: `exit:${exit.code ?? exit.signal}` };
          return agyOptionsFrom(lines);
        }),
      };
    });
    return result.ok ? result.value : stoppedOptions(result.stopped);
  },
  readActual: agyReadActual,
  reads: ["mode", "model", "effort"],
  // `--dangerously-skip-permissions` 는 확인 창만 건너뛴다(agy changelog 1.3.2) — 상태줄의 모드 낱말은 그와 상관없는 실행 모드다.
  undrawn: [FULL_ACCESS],
  readsBeforeTrust: true,
};
