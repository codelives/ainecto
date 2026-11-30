import { createInterface } from "node:readline";
import type { GeneratedToolDefinition } from "../../core/catalog/types";
import { CliCommandError } from "./errors";

export interface ConfirmationIO {
  stdin: NodeJS.ReadStream;
  stderr: NodeJS.WriteStream;
}

export async function confirmDestructiveCommand(options: {
  tool: GeneratedToolDefinition;
  yes: boolean;
  json: boolean;
  io: ConfirmationIO;
}): Promise<void> {
  if (!options.tool.destructive) {
    return;
  }
  if (options.yes) {
    return;
  }
  if (options.json) {
    throw new CliCommandError("CONFIRMATION_REQUIRED", `Destructive command ${options.tool.commandPath.join(" ")} requires --yes in --json mode.`, {
      mcpName: options.tool.mcpName,
    });
  }

  const answer = await promptLine(options.io, `Run destructive command ${options.tool.commandPath.join(" ")}? Type "yes" to continue: `);
  if (answer.trim().toLowerCase() !== "yes") {
    throw new CliCommandError("CONFIRMATION_DECLINED", "Destructive command was not confirmed.", {
      mcpName: options.tool.mcpName,
    });
  }
}

/** 한 줄 묻고 한 줄 받는다(stderr 에 묻는다 — stdout 은 결과 전용). 입력이 끝났거나 signal 이 멈추면 빈 줄. */
export async function promptLine(io: ConfirmationIO, message: string, signal?: AbortSignal): Promise<string> {
  return (await promptAnswer(io, message, signal)).line;
}

/**
 * {@link promptLine} 과 같되 그 줄이 Enter 로 끝났는지(`entered`)도 준다. 입력이 끝났거나 signal 이 멈추면 빈 줄 · entered=false.
 * readline 은 Enter 없이 입력이 끝나면(EOF — 글자 뒤 Ctrl-D) 남은 조각을 끝날 때 한 줄로 낸다 — 그 순간에는 입력이 이미 끝나 있다.
 */
export async function promptAnswer(io: ConfirmationIO, message: string, signal?: AbortSignal): Promise<{ line: string; entered: boolean }> {
  if (signal?.aborted) return { line: "", entered: false };
  io.stderr.write(message);
  const rl = createInterface({ input: io.stdin, terminal: false });
  const close = (): void => rl.close();
  const ended: boolean[] = [];
  const mark = (): void => {
    ended.push(io.stdin.readableEnded);
  };
  rl.on("line", mark);
  signal?.addEventListener("abort", close, { once: true });
  try {
    for await (const line of rl) {
      return { line, entered: ended[0] === false };
    }
    return { line: "", entered: false };
  } finally {
    signal?.removeEventListener("abort", close);
    rl.off("line", mark);
    rl.close();
  }
}
