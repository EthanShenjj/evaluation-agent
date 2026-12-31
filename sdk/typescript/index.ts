import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

export type Kind = "agent" | "llm" | "tool" | "retriever" | "chain" | "other";
export type Options = {
  agent?: string;
  version?: string;
  environment?: string;
  endpoint?: string;
  space?: string;
  captureIO?: boolean;
  strict?: boolean;
  timeoutMs?: number;
  onError?: (error: unknown) => void;
};
export type Metrics = { tokens?: number; cost?: number; attributes?: Record<string, unknown> };
export type Span = Metrics & {
  name: string;
  kind: Kind;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTime: number;
  endTime: number;
  status: "ok" | "error";
  error?: string;
  input?: unknown;
  output?: unknown;
  agent?: string;
  version?: string;
  environment?: string;
};

function clean(value: unknown) {
  const seen = new WeakSet<object>();
  return JSON.parse(
    JSON.stringify(value, (key, v) => {
      if (/password|api[_-]?key|authorization|cookie|secret|access[_-]?token|^token$/i.test(key))
        return "[redacted]";
      if (typeof v === "bigint") return String(v);
      if (typeof v === "string") return v.slice(0, 32000);
      if (v && typeof v === "object") {
        if (seen.has(v)) return "[repeated]";
        seen.add(v);
      }
      return v;
    }),
  );
}

export class Client {
  private readonly active = new AsyncLocalStorage<Span>();
  private readonly url: URL;
  constructor(private readonly options: Options = {}) {
    const url = new URL(options.endpoint ?? process.env.EVALKIT_URL ?? "http://127.0.0.1:3000");
    const space = options.space ?? process.env.EVALKIT_SPACE ?? "local";
    if (
      url.protocol !== "http:" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      !/^(?:local|demo|p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.test(space)
    )
      throw Error("Expected local EvalKit HTTP origin and a valid project key");
    this.url = new URL("/api/traces?space=" + space, url);
  }
  async send(spans: Span[]): Promise<{ accepted: number; duplicates: number; traceIds: string[] }> {
    const result = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ spans }),
      redirect: "error",
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
    });
    const data = await result.json();
    if (!result.ok) throw Error(data.error ?? String(result.status));
    return data;
  }
  async span<T>(
    name: string,
    kind: Kind,
    input: unknown,
    fn: (metrics: Metrics) => T | Promise<T>,
  ): Promise<T> {
    const parent = this.active.getStore(),
      o = this.options;
    const span: Span = {
      agent: o.agent ?? process.env.EVALKIT_AGENT ?? "node",
      version: o.version ?? process.env.EVALKIT_VERSION ?? "v1",
      environment: o.environment ?? process.env.EVALKIT_ENV ?? "test",
      name,
      kind,
      traceId: parent?.traceId ?? process.env.EVALKIT_TRACE_ID ?? randomBytes(16).toString("hex"),
      parentSpanId: parent?.spanId ?? process.env.EVALKIT_PARENT_SPAN_ID,
      spanId: randomBytes(8).toString("hex"),
      startTime: Date.now(),
      endTime: 0,
      status: "ok",
    };
    if (o.captureIO !== false) span.input = input;
    try {
      const result = await this.active.run(span, () => fn(span));
      if (o.captureIO !== false) span.output = result;
      return result;
    } catch (error) {
      span.status = "error";
      span.error = error instanceof Error ? error.name : "Error";
      throw error;
    } finally {
      span.endTime = Math.max(span.startTime, Date.now());
      try {
        await this.send([clean(span)]);
      } catch (error) {
        if (o.strict && span.status !== "error") throw error;
        if (o.onError) o.onError(error);
        else console.warn("EvalKit span delivery failed");
      }
    }
  }
  observe<A extends unknown[], T>(name: string, kind: Kind, fn: (...args: A) => T | Promise<T>) {
    const client = this;
    return function (this: unknown, ...args: A) {
      return client.span(name, kind, args.length === 1 ? args[0] : args, () =>
        fn.apply(this, args),
      );
    };
  }
}
