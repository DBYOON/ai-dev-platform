import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";

export type Packet = {
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message?: string };
};
type Pending = {
  method: string;
  ok: (data: any) => void;
  fail: (err: Error) => void;
  timer: NodeJS.Timeout;
};

// 한 프로세스당 한 연결. stdout은 JSONL 전용이며 원문과 stderr는 저장하지 않는다.
export class Transport {
  private child: ReturnType<typeof spawn>;
  private serial = 0;
  private pending = new Map<number, Pending>();
  private closed = false;
  onMessage: (msg: Packet) => void = () => {};
  onFailure: (err: Error) => void = () => {};

  constructor(cwd: string) {
    const env = { ...process.env };
    for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"])
      delete env[key];
    this.child = spawn(
      "codex",
      [
        "app-server",
        "--listen",
        "stdio://",
        "-c",
        'sandbox_mode="read-only"',
        "-c",
        'approval_policy="on-request"',
        "-c",
        'web_search="disabled"',
        "-c",
        "features.hooks=false",
      ],
      { cwd, env, stdio: ["pipe", "pipe", "ignore"] },
    );
    this.child.on("error", () =>
      this.abort(new Error("App Server could not start")),
    );
    this.child.stdin!.on("error", () => this.abort(new Error("stdin closed")));
    this.child.on("close", () => this.abort(new Error("App Server exited")));
    createInterface({ input: this.child.stdout!, crlfDelay: Infinity }).on(
      "line",
      (line) => {
        if (this.closed) return;
        try {
          const msg: Packet = JSON.parse(line);
          // 서버에서 보낸 승인 요청의 ID가 클라이언트 요청 ID와 같을 수 있다.
          if (msg.method) {
            this.onMessage(msg);
            return;
          }
          if (typeof msg.id !== "number") return;
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error)
            p.fail(
              new Error(
                p.method +
                  " RPC " +
                  msg.error.code +
                  ": " +
                  safeReason(msg.error.message),
              ),
            );
          else p.ok(msg.result);
        } catch {
          this.abort(new Error("Invalid protocol message"));
        }
      },
    );
  }
  private abort(err: Error) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.fail(err);
    }
    this.pending.clear();
    this.onFailure(err);
  }
  send(msg: Packet) {
    if (this.closed) throw new Error("Connection closed");
    this.child.stdin!.write(JSON.stringify(msg) + "\n");
  }
  async rpc(method: string, params: object): Promise<any> {
    if (this.closed) throw new Error("Connection closed");
    const id = ++this.serial;
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(new Error(method + " timed out. Do not replay automatically."));
      }, 30000);
      this.pending.set(id, { ok, fail, timer, method });
      this.send({ id, method, params });
    });
  }
  async initialize() {
    await this.rpc("initialize", {
      clientInfo: {
        name: "ai_dashboard_poc",
        title: "AI Dashboard PoC",
        version: "0.1.0",
      },
    });
    this.send({ method: "initialized", params: {} });
  }
  async close() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const done = once(this.child, "close");
    this.abort(new Error("Client stopped"));
    this.child.stdin!.end();
    const timer = setTimeout(() => this.child.kill("SIGTERM"), 4000);
    try {
      await done;
    } finally {
      clearTimeout(timer);
    }
  }
}

// 입력 원문이나 계정 정보가 포함될 수 있는 상세 데이터는 로깅하지 않는다.
export function safeReason(raw = "") {
  const reason = raw.trim();
  // 검증한 진단 문구만 노출한다. 임의의 서버 오류에는 사용자 데이터가 섞일 수 있다.
  return reason === "no active turn to interrupt"
    ? reason
    : "[detail suppressed]";
}
