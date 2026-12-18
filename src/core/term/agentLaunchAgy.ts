import { isLaunchValue, MODE_MINE, type AgentLaunchAdapter, type AgentMode, type AgentModel, type AgentOptions } from "./agentLaunchModel";
import { stoppedOptions, superviseChild } from "./agentLaunchRun";

/**
 * Antigravity(agy) 기본 Agent 어댑터(KAN-2042 순서 1). 조회 = `agy models`(stdout 에 «ID\t표시명» 줄 · 진행 안내는 stderr — 설계 2.3).
 * `--json` 은 이 판에 없다(실측 1.6.0 exit 1). `agy usage` 는 앞세우지 않는다(설계 5.2).
 */

/**
 * 권한 — 웹이 쓰던 결재 목록을 PC 로 옮긴 것. ★auto(`--mode auto`)는 OS·계정 정책·보호 환경 검증 전이라 넣지 않는다(설계 4.1).
 * 도움말의 위험 우회 옵션은 권한으로 추가하지 않는다.
 */
const AGY_MODES: readonly AgentMode[] = [
  { id: MODE_MINE, args: [] },
  { id: "plan", args: ["--mode", "plan"] },
  { id: "acceptEdits", args: ["--mode", "accept-edits"] },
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
  return models.length === 0 ? { state: "unsupported", modes: AGY_MODES, reason: "noModels" } : { state: "ready", modes: AGY_MODES, models };
}

export const agyLaunchAdapter: AgentLaunchAdapter = {
  agent: "antigravity",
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
  // 첫 입력 전 같은 PTY 에서 원본 변형(High/Low)과 실행 모드를 읽는 수단이 아직 입증되지 않았다(설계 7절).
  readActual: null,
};
