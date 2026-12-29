import type { Packet } from "./transport.ts";
import { join } from "node:path";
import { lstatSync } from "node:fs";

// 테스트 전용. 일치하지 않는 요청은 runTurn의 기본 거부 경로로 보낸다.
export function matchesFixture(
  cwd: string,
  threadId: string,
  turnId: string,
  request: Packet,
  events: Packet[],
) {
  const p = request.params;
  if (
    !turnId ||
    !p?.itemId ||
    request.method !== "item/fileChange/requestApproval" ||
    p.threadId !== threadId ||
    p.turnId !== turnId ||
    p.grantRoot != null
  )
    return false;
  const started = events.filter(
    (e) =>
      e.method === "item/started" &&
      e.params.threadId === threadId &&
      e.params.turnId === turnId &&
      e.params.item?.id === p.itemId,
  );
  if (
    started.length !== 1 ||
    events.some(
      (e) => e.method === "item/completed" && e.params.item?.id === p.itemId,
    )
  )
    return false;
  const item = started[0].params.item;
  if (item.type !== "fileChange" || item.changes?.length !== 1) return false;
  const change = item.changes[0];
  const path = join(cwd, "approved.txt");
  return (
    change.kind?.type === "add" &&
    change.path === path &&
    (change.diff === "POC_OK" || change.diff === "POC_OK\n") &&
    !lstatSync(path, { throwIfNoEntry: false })
  );
}
