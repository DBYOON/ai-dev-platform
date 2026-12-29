import { test } from "node:test";
import assert from "node:assert/strict";
import { runTurn, deny, validatePolicy } from "../src/probe.ts";
import { matchesFixture } from "../src/approval.ts";
import { safeReason, type Packet } from "../src/transport.ts";

const cwd = "/virtual-poc-test";
const change = {
  path: cwd + "/approved.txt",
  kind: { type: "add" },
  diff: "POC_OK\n",
};
const request: Packet = {
  id: 1,
  method: "item/fileChange/requestApproval",
  params: { threadId: "a", turnId: "t", itemId: "i" },
};
function proposal(changes: unknown[] = [change]): Packet {
  return {
    method: "item/started",
    params: {
      threadId: "a",
      turnId: "t",
      item: { id: "i", type: "fileChange", changes },
    },
  };
}

// 실제 계정이나 파일 변경 없이 메서드 순서와 승인 응답을 관찰한다.
class Fake {
  onMessage: (p: Packet) => void = () => {};
  onFailure: (e: Error) => void = () => {};
  replies: Packet[] = [];
  calls: string[] = [];
  before = () => {};
  autoFinish = true;
  send(p: Packet) {
    this.replies.push(p);
  }
  event(stage: string, status = "inProgress", threadId = "a", id = "t") {
    this.onMessage({
      method: "turn/" + stage,
      params: { threadId, turn: { id, status } },
    });
  }
  async rpc(method: string, params: object) {
    this.calls.push(method);
    if (method === "turn/start") {
      this.before();
      return { turn: { id: "t", status: "inProgress" } };
    }
    assert.deepEqual(params, { threadId: "a", turnId: "t" });
    if (this.autoFinish) this.event("completed", "interrupted");
    return {};
  }
}

test("RPC 응답이 먼저 와도 시작 알림 전에는 중단하지 않는다", async () => {
  const c = new Fake();
  const run = runTurn(c, "a", "test", true, 500);
  await Promise.resolve();
  c.event("started", "inProgress", "other");
  c.event("started", "inProgress", "a", "stale");
  c.event("completed", "completed", "a", "stale");
  assert.deepEqual(c.calls, ["turn/start"]);
  c.event("started");
  assert.equal((await run).status, "interrupted");
  assert.deepEqual(c.calls, ["turn/start", "turn/interrupt"]);
});
test("시작 이벤트가 먼저 오고 중복돼도 한 번만 중단한다", async () => {
  const c = new Fake();
  c.before = () => {
    c.event("started");
    c.event("started");
  };
  const r = await runTurn(c, "a", "test", true, 500);
  assert.equal(r.status, "interrupted");
  assert.deepEqual(c.calls, ["turn/start", "turn/interrupt"]);
});
test("먼저 완료된 Turn에는 중단 요청을 보내지 않는다", async () => {
  const c = new Fake();
  c.before = () => {
    c.event("started");
    c.event("completed", "completed");
  };
  assert.equal((await runTurn(c, "a", "test", true, 500)).status, "completed");
  assert.deepEqual(c.calls, ["turn/start"]);
});
test("중단 요청 성공만으로 중단 완료로 처리하지 않는다", async () => {
  const c = new Fake();
  c.autoFinish = false;
  c.before = () => c.event("started");
  await assert.rejects(runTurn(c, "a", "test", true, 30), /timeout/);
  assert.deepEqual(c.calls, ["turn/start", "turn/interrupt"]);
});
test("연결 단절 시 재실행 금지", async () => {
  const c = new Fake();
  c.before = () => c.onFailure(new Error("closed"));
  await assert.rejects(runTurn(c, "a", "test", true, 500), /closed/);
  assert.equal(c.calls.length, 1);
});
test("단일 파일 승인, 같은 요청 중복 무시, 추가 승인 거부", async () => {
  const c = new Fake();
  const run = runTurn(c, "a", "test", false, 500, cwd);
  await Promise.resolve();
  c.onMessage(proposal());
  c.onMessage(request);
  c.onMessage(request);
  c.onMessage({ ...request, id: 2 });
  c.event("completed", "completed");
  await run;
  assert.deepEqual(
    c.replies.map((p) => p.result.decision),
    ["accept", "decline"],
  );
});
test("알려진 파일 변경도 승인 플래그가 없으면 거부", async () => {
  const c = new Fake();
  const run = runTurn(c, "a", "test", false, 500);
  await Promise.resolve();
  c.onMessage(proposal());
  c.onMessage(request);
  c.event("completed", "completed");
  await run;
  assert.equal(c.replies[0].result.decision, "decline");
});
test("경로·내용·파일 개수·삭제·권한 확대·다른 Turn 차단", () => {
  for (const changes of [
    [{ ...change, path: "/other/approved.txt" }],
    [{ ...change, diff: "OTHER" }],
    [change, change],
    [{ ...change, kind: { type: "delete" } }],
    [],
  ]) {
    assert.equal(
      matchesFixture(cwd, "a", "t", request, [proposal(changes)]),
      false,
    );
  }
  for (const extra of [
    { grantRoot: cwd },
    { threadId: "other" },
    { turnId: "stale" },
    { itemId: "wrong" },
  ])
    assert.equal(
      matchesFixture(
        cwd,
        "a",
        "t",
        { ...request, params: { ...request.params, ...extra } },
        [proposal()],
      ),
      false,
    );
});
test("명령과 권한 요청에는 추가 권한을 부여하지 않는다", () => {
  assert.deepEqual(deny("item/permissions/requestApproval"), {
    permissions: {},
    scope: "turn",
  });
  assert.deepEqual(deny("item/commandExecution/requestApproval"), {
    decision: "decline",
  });
  assert.equal(deny("unknown"), null);
});
test("작업 경로와 샌드박스가 달라지면 중단", () => {
  const p = {
    cwd,
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    modelProvider: "openai",
    sandbox: { type: "readOnly", networkAccess: false },
  };
  assert.ok(validatePolicy(p, cwd));
  assert.ok(!validatePolicy(p, "/other"));
  assert.ok(
    !validatePolicy(
      { ...p, sandbox: { ...p.sandbox, networkAccess: true } },
      cwd,
    ),
  );
});
test("진단에 원문 출력 제한", () => {
  assert.equal(
    safeReason("no active turn to interrupt"),
    "no active turn to interrupt",
  );
  assert.ok(
    !safeReason("Authorization: Bearer secret-value").includes("secret-value"),
  );
});

test("같은 대화의 첫 요청 완료 후 두 번째 요청만 중단한다", async () => {
  const c = new Fake();
  c.before = () => {
    c.event("started", "inProgress", "a", "first");
    c.event("completed", "completed", "a", "first");
  };
  const base = c.rpc.bind(c);
  let count = 0;
  c.rpc = async (method, params) => {
    if (method === "turn/start" && ++count === 1) {
      c.calls.push(method);
      c.before();
      return { turn: { id: "first", status: "inProgress" } };
    }
    return base(method, params);
  };
  const first = await runTurn(c, "a", "first", false, 500);
  assert.equal(first.id, "first");
  c.before = () => c.event("completed", "completed", "a", "first");
  const second = runTurn(c, "a", "second", true, 500);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(c.calls, ["turn/start", "turn/start"]);
  c.event("started");
  assert.equal((await second).status, "interrupted");
  assert.equal(c.calls.filter((m) => m === "turn/interrupt").length, 1);
});
