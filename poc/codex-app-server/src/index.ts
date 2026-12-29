import { probe, thread } from "./probe.ts";
import { Transport } from "./transport.ts";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const mode = process.argv[2] ?? "check";
if (mode === "approve" && process.argv[3] !== "--allow-one-test-file")
  throw new Error("Explicit one-file consent required");
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ai-dashboard-poc-")));
execFileSync("git", ["init", "-q", "-b", "main", cwd]);

let saved: { threadId: string; turnId: string } | undefined;
console.log({ fixture: cwd });
const server = new Transport(cwd);
try {
  await server.initialize();
  console.log("initialize OK");
  const { account } = await server.rpc("account/read", { refreshToken: false });
  console.log({ auth: account?.type, plan: account?.planType });
  if (account?.type !== "chatgpt") throw new Error("ChatGPT login required");
  const { rateLimits: r } = await server.rpc("account/rateLimits/read", {});
  console.log({
    primary: r?.primary,
    secondary: r?.secondary,
    spendControlReached: r?.spendControlReached,
    reached: r?.rateLimitReachedType,
    hasCredits: r?.credits?.hasCredits,
  });
  if (["live", "interrupt", "deny", "approve"].includes(process.argv[2])) {
    if (
      !r?.primary ||
      r.primary.usedPercent >= 100 ||
      r.secondary?.usedPercent >= 100 ||
      r.spendControlReached ||
      r.rateLimitReachedType
    )
      throw new Error("Usage verification required");
    saved = await probe(server, cwd, process.argv[2]);
  }
} finally {
  await server.close();
}
if (saved) {
  // 새 프로세스에서 이전 대화와 첫 번째 Turn 식별자를 대조한다.
  const next = new Transport(cwd);
  try {
    await next.initialize();
    const resumed = await thread(next, cwd, saved.threadId);
    const priorTurnFound = resumed.turns.some(
      (t: any) => t.id === saved!.turnId,
    );
    console.log({ sameThread: true, priorTurnFound });
    if (!priorTurnFound) throw new Error("Prior turn not found");
  } finally {
    await next.close();
  }
}
