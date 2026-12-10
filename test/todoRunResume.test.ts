import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentLogRecord } from "../src/core/agent/log";
import type { AgentReply } from "../src/core/agent/reply";
import { AgentRunLog } from "../src/core/agent/runs";
import { resumeTodo, runTodo, type AgentTodo } from "../src/core/agent/todoRun";
import { AgentToolError, type AgentTools } from "../src/core/agent/tools";
import { DaemonLog } from "../src/core/term/daemonLog";

const CARD = "5295f2c5814e4f7589a12992776cd30d";

/** 서버 카드 한 장(kanban_list_cards · kanban_card_action 의 모양). */
function cardDetail(card: Record<string, unknown>) {
  return { card: { uuid: CARD, key: "KAN-381", title: "확인", status: "IN_PROGRESS", assignmentState: "ACCEPTED", blocked: false,
    archived: false, ...card }, work: { workId: "w1" } };
}

/** 진짜 runs.json(임시 폴더) + 진짜 로그 — 서버 도구만 대본으로. */
async function world(answer: (tool: string, args: Record<string, unknown>) => Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "todo-run-"));
  const log = new DaemonLog<AgentLogRecord>(join(dir, "agent.log"), join(dir, "agent.log.1"));
  const runs = new AgentRunLog(join(dir, "runs.json"), log);
  await runs.load();
  await runs.started(CARD, "w1", "codex");
  const calls: string[] = [];
  const tools: AgentTools = {
    call: async (tool, args) => {
      calls.push(tool);
      return answer(tool, args);
    },
    list: async () => [],
  };
  const deps = {
    tools, log, textMaxCharacters: 4000, signal: new AbortController().signal,
    runs: { started: (c: string, w?: string) => runs.started(c, w, "codex"), finished: (c: string) => runs.finished(c) },
    runAgent: async (): Promise<AgentReply> => ({ status: "DONE", reply: "끝", documentUuids: [] }),
  };
  const left = () => (JSON.parse(readFileSync(join(dir, "runs.json"), "utf8")) as { runs: Array<{ cardUuid: string }> }).runs
    .map((r) => r.cardUuid);
  const results = () => readFileSync(join(dir, "agent.log"), "utf8").trim().split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "todo_run_result");
  return { deps, calls, left, results };
}

const resume: AgentTodo = resumeTodo({ cardUuid: CARD, workId: "w1" });

describe("다시 켜서 잇기(runs.json) — 서버가 끝낸 실행은 남기지 않는다", () => {
  it("보관된 카드는 잇지 않고 줄을 지운다", async () => {
    const w = await world((tool) => {
      if (tool === "kanban_list_cards") return { cards: [cardDetail({ archived: true })] };
      throw new Error(`unexpected ${tool}`);
    });
    await expect(runTodo(w.deps, resume)).resolves.toBe("not_runnable");
    expect(w.calls).toEqual(["kanban_list_cards"]);
    expect(w.left()).toEqual([]);
  });

  it("★서버 거절(재시도 불가 — AUTO_RUN_NOT_FOUND)로 끝나면 줄을 지우고 결과 줄에 남긴다", async () => {
    const w = await world((tool) => {
      if (tool === "kanban_list_cards") return { cards: [cardDetail({})] };
      if (tool === "send_auto_run_message") {
        throw new AgentToolError("AUTO_RUN_NOT_FOUND: no auto-run conversation", tool, "AUTO_RUN_NOT_FOUND", false);
      }
      throw new Error(`unexpected ${tool}`);
    });
    await expect(runTodo(w.deps, resume)).rejects.toThrow("AUTO_RUN_NOT_FOUND");
    expect(w.left()).toEqual([]);
    expect(w.results().at(-1)).toMatchObject({ code: "AUTO_RUN_NOT_FOUND", runDropped: true });
  });

  it("네트워크·5xx(재시도할 만함)로 끊기면 줄을 남겨 다음에 잇는다", async () => {
    const w = await world((tool) => {
      if (tool === "kanban_list_cards") return { cards: [cardDetail({})] };
      throw new AgentToolError("fetch failed", tool, undefined, true);
    });
    await expect(runTodo(w.deps, resume)).rejects.toThrow("fetch failed");
    expect(w.left()).toEqual([CARD]);
    expect(w.results().at(-1)).not.toHaveProperty("runDropped");
  });
});

describe("자동 실행 실패 — 원인 코드를 실행 대화 글에 싣는다(Ryan 12-10 실패 사유)", () => {
  const failing = (w: Awaited<ReturnType<typeof world>>) => {
    w.deps.runAgent = async (): Promise<AgentReply> =>
      ({ status: "FAILED", errorCode: "AGENT_LOGIN_REQUIRED", reply: "Codex 로그인이 필요해요(로그인이 풀렸거나 만료됨).\nNot signed in", documentUuids: [] });
  };
  const posts = (sent: Array<Record<string, unknown>>) => sent.filter((a) => String(a.body).startsWith("Codex 로그인"));

  it("실패 답은 errorCode 와 함께 · 성공 답과 여는 글은 칸 없이(비교)", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const w = await world((tool, args) => {
      if (tool === "kanban_list_cards") return { cards: [cardDetail({})] };
      if (tool === "send_auto_run_message") { sent.push(args); return { conversationUuid: "c1" }; }
      return {};
    });
    failing(w);
    await expect(runTodo(w.deps, resume)).resolves.toBe("agent_failed");
    expect(posts(sent)).toEqual([expect.objectContaining({ errorCode: "AGENT_LOGIN_REQUIRED" })]);
    expect(sent.filter((a) => !String(a.body).startsWith("Codex 로그인")).every((a) => !("errorCode" in a))).toBe(true);
  });

  it("옛 서버가 errorCode 칸을 모르면 칸 없이 한 번 더 — 실패 글은 남는다 · 다른 거절은 그대로 던진다", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const w = await world((tool, args) => {
      if (tool === "kanban_list_cards") return { cards: [cardDetail({})] };
      if (tool === "send_auto_run_message") {
        if ("errorCode" in args) throw new AgentToolError("Unknown field 'errorCode' in arguments (allowed: body, cardUuid)", tool, undefined, false);
        sent.push(args);
        return { conversationUuid: "c1" };
      }
      return {};
    });
    failing(w);
    await expect(runTodo(w.deps, resume)).resolves.toBe("agent_failed");
    expect(posts(sent)).toHaveLength(1);
    expect(posts(sent)[0]).not.toHaveProperty("errorCode");

    const other = await world((tool, args) => {
      if (tool === "kanban_list_cards") return { cards: [cardDetail({})] };
      if (tool === "send_auto_run_message" && "errorCode" in args) {
        throw new AgentToolError("AUTO_RUN_NOT_FOUND: no auto-run conversation", tool, "AUTO_RUN_NOT_FOUND", false);
      }
      return { conversationUuid: "c1" };
    });
    failing(other);
    await expect(runTodo(other.deps, resume)).rejects.toThrow("AUTO_RUN_NOT_FOUND");
  });
});
