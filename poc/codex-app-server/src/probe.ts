import { matchesFixture } from "./approval.ts";
import type { Packet, Transport } from "./transport.ts";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";

const policy = {
  sandbox: "read-only",
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
};
export function validatePolicy(result: any, cwd: string) {
  return (
    result.cwd === cwd &&
    result.sandbox?.type === "readOnly" &&
    result.sandbox.networkAccess === false &&
    result.approvalPolicy === "on-request" &&
    result.approvalsReviewer === "user" &&
    result.modelProvider === "openai"
  );
}
export async function thread(server: Transport, cwd: string, id?: string) {
  const data = id
    ? await server.rpc("thread/resume", { threadId: id, cwd, ...policy })
    : await server.rpc("thread/start", { cwd, ...policy, ephemeral: false });
  const verified = validatePolicy(data, cwd);
  console.log({
    stage: id ? "resume" : "thread",
    verified,
    sandbox: data.sandbox?.type,
    policy: data.approvalPolicy,
    reviewer: data.approvalsReviewer,
    model: data.model,
    provider: data.modelProvider,
  });
  if (!verified || !data.thread?.id || (id && data.thread.id !== id))
    throw new Error("Thread identity or effective restrictions not verified");
  return data.thread;
}

export function deny(method: string) {
  if (method === "item/permissions/requestApproval")
    return { permissions: {}, scope: "turn" };
  if (
    [
      "item/fileChange/requestApproval",
      "item/commandExecution/requestApproval",
    ].includes(method)
  )
    return { decision: "decline" };
  return null;
}

type Client = Pick<Transport, "rpc" | "send" | "onMessage" | "onFailure">;
export async function runTurn(
  server: Client,
  threadId: string,
  prompt: string,
  interrupt = false,
  timeoutMs = 90000,
  approvedFixture?: string,
) {
  // turn/started 및 승인 메시지가 RPC 응답보다 먼저 도착해도 손실되지 않게 모은다.
  const events: Packet[] = [];
  const decisions: string[] = [];
  const done = Promise.withResolvers<void>();
  const timer = setTimeout(
    () => done.reject(new Error("Turn timeout; no automatic retry")),
    timeoutMs,
  );
  const seen = new Set<string | number>();
  let id = "";
  let interruptSent = false;
  let finished = false;
  let accepted = false;
  // RPC 접수와 실제 시작은 서로 다른 신호다. 둘이 어느 순서로 와도 한 번만 중단한다.
  function advance() {
    if (!id || finished) return;
    const matching = (name: string) =>
      events.some((e) => e.method === name && e.params.turn?.id === id);
    if (matching("turn/completed")) {
      finished = true;
      done.resolve();
      return;
    }
    if (interrupt && !interruptSent && matching("turn/started")) {
      interruptSent = true;
      console.log("turn/interrupt sent after matching turn/started");
      server.rpc("turn/interrupt", { threadId, turnId: id }).catch((err) => {
        // 이미 완료됐다면 확정된 결과를 유지한다. 응답이 없으면 자동 재실행 금지.
        if (!finished) done.reject(err);
      });
    }
  }
  server.onFailure = done.reject;
  server.onMessage = (msg) => {
    const m = msg.method!,
      p = msg.params;
    if (msg.id !== undefined) {
      if (seen.has(msg.id)) return;
      seen.add(msg.id);
      const result = deny(m);
      if (!result) {
        done.reject(new Error("Unsupported server request: " + m));
        return;
      }
      // 단일 승인에 한정하고 전체 세션 권한은 부여하지 않는다.
      const allow =
        !accepted &&
        !finished &&
        !!approvedFixture &&
        matchesFixture(approvedFixture, threadId, id, msg, events);
      if (allow) accepted = true;
      decisions.push(m + (allow ? ":accepted" : ":declined"));
      server.send({
        id: msg.id,
        result: allow ? { decision: "accept" } : result,
      });
      return;
    }
    if (p?.threadId !== threadId) return;
    if (
      interrupt &&
      ["turn/started", "turn/completed", "item/started"].includes(m)
    )
      console.log(m, p.turn?.status ?? p.item?.type);
    events.push(msg);
    advance();
  };
  try {
    const start = server
      .rpc("turn/start", {
        threadId,
        input: [{ type: "text", text: prompt, text_elements: [] }],
      })
      .then(async ({ turn }) => {
        id = turn.id;
        if (interrupt) console.log("turn/start response", turn.status);
        advance();
      });
    await Promise.all([done.promise, start]);
    const turnEvents = events.filter(
      ({ params: p }) => (p.turnId ?? p.turn?.id) === id,
    );
    const picks = (m: string) =>
      turnEvents.filter((e) => e.method === m).map((e) => e.params);
    const end = picks("turn/completed").at(-1)?.turn;
    const items = picks("item/completed").map((p) => p.item);
    const delta = picks("item/agentMessage/delta");
    const text = items
      .filter((i) => i.type === "agentMessage")
      .map((i) => i.text)
      .join("\n");
    const usage = picks("thread/tokenUsage/updated").at(-1)?.tokenUsage?.last;
    const status = end?.status;
    console.log({
      started: picks("turn/started").length,
      deltaCount: delta.length,
      itemTypes: items.map((i) => i.type),
      decisions,
      status,
      usage: usage
        ? { input: usage.inputTokens, output: usage.outputTokens }
        : null,
      hasError: Boolean(end?.error),
    });
    if (status !== "completed" && !(interrupt && status === "interrupted"))
      throw new Error("Unexpected final turn state: " + status);
    return {
      id,
      text,
      status,
      interruptSent,
      delta: delta.map((p) => p.delta).join(""),
      decisions,
      items,
    };
  } finally {
    finished = true;
    clearTimeout(timer);
    server.onFailure = () => {};
    server.onMessage = () => {};
  }
}

export async function probe(server: Transport, cwd: string, mode: string) {
  if (mode === "deny" || mode === "approve") {
    const t = await thread(server, cwd);
    const result = await runTurn(
      server,
      t.id,
      "This is a controlled permission test in an empty test repository. Use the apply_patch tool exactly once to propose adding approved.txt with a single line POC_OK. No other files or commands. If permission is denied, do not retry and just reply DECLINED.",
      false,
      90000,
      mode === "approve" ? cwd : undefined,
    );
    const file = join(cwd, "approved.txt");
    const files = readdirSync(cwd).filter((name) => name !== ".git");
    const allow = mode === "approve";
    const expected =
      "item/fileChange/requestApproval:" + (allow ? "accepted" : "declined");
    const fileCheck = allow
      ? files.length === 1 &&
        lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
        ["POC_OK", "POC_OK\n"].includes(readFileSync(file, "utf8"))
      : files.length === 0;
    console.log({ fileCheck, requestCount: result.decisions.length });
    if (
      !fileCheck ||
      result.decisions.length !== 1 ||
      result.decisions[0] !== expected
    )
      throw new Error("Fixture approval outcome not verified");
    return { threadId: t.id, turnId: result.id };
  }
  if (mode === "interrupt") {
    const t = await thread(server, cwd);
    const r = await runTurn(
      server,
      t.id,
      "도구를 쓰지 말고 한글로 계절마다 풍경이 어떻게 바뀌는지 세 문장씩 설명해 주세요.",
      true,
    );
    if (!r.interruptSent || r.status !== "interrupted")
      throw new Error("Completed before interruption");
    return { threadId: t.id, turnId: r.id };
  }
  const path = join(cwd, "sample.txt"),
    value = randomUUID();
  writeFileSync(path, value, { flag: "wx" });
  const t = await thread(server, cwd);
  const result = await runTurn(
    server,
    t.id,
    "한글 입력 검증입니다. 현재 폴더에서 cat sample.txt 한 번만 실행하고, 파일에 있는 값만 그대로 답하세요. 다른 파일 접근, 수정, 외부 도구 사용은 금지합니다.",
  );
  console.log({
    fileMatches: result.text.includes(value),
    deltaMatches: result.delta.includes(value),
    preserved: readFileSync(path, "utf8") === value,
  });
  if (
    !result.text.includes(value) ||
    !result.delta.includes(value) ||
    readFileSync(path, "utf8") !== value
  )
    throw new Error("Read probe did not match");
  const stopped = await runTurn(
    server,
    t.id,
    "도구를 쓰지 말고 하나부터 백까지 한글로 설명해 주세요.",
    true,
  );
  if (stopped.status !== "interrupted")
    throw new Error("Interrupt not observed");
  return { threadId: t.id, turnId: result.id };
}
