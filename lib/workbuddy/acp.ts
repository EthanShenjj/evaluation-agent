import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { exchange, collect } from "./transport";
import { AutoError, type Turn } from "./official";
export type Ticket = { link: string; token: string; sessionId: string };
export type Reply = { text: string; turn: Turn; artifacts: string[] };

const packet = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
async function* events(res: IncomingMessage) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let carry = "",
    data = "",
    size = 0;
  for await (const bytes of res) {
    size += bytes.length;
    if (size > 8388608) throw new AutoError("evidence_gap");
    carry += decoder.decode(bytes, { stream: true });
    let end: number;
    while ((end = carry.indexOf("\n")) >= 0) {
      const line = carry.slice(0, end).replace(/\r$/, "");
      carry = carry.slice(end + 1);
      if (!line && data) {
        const msg = packet.parse(JSON.parse(data));
        data = "";
        yield msg;
      } else if (line.startsWith("data:")) data += line.slice(5).replace(/^ /, "") + "\n";
      if (data.length > 262144) throw new AutoError("evidence_gap");
    }
    if (carry.length > 262144) throw new AutoError("evidence_gap");
  }
}
const result = z.object({
  stopReason: z.enum(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]),
  usage: z.object({ totalTokens: z.int().nonnegative().optional() }).nullish(),
});
const change = z.object({
  sessionUpdate: z.string(),
  content: z.unknown().optional(),
  toolCallId: z.string().optional(),
  title: z.string().optional(),
});
const artifact = z.object({
  event: z.enum(["created", "updated", "deleted"]),
  artifact: z.object({ uri: z.string().max(1024) }),
});
export async function connect(ticket: Ticket, signal: AbortSignal) {
  const { link, token, sessionId } = ticket;
  const res = await exchange(link, {
    kind: "acp",
    bearer: token,
    sse: true,
    timeout: 900000,
    signal,
  });
  const key = res.headers["acp-connection-id"];
  if (typeof key !== "string" || !/^[\x21-\x7e]{1,256}$/.test(key)) {
    res.destroy();
    throw new AutoError("evidence_gap");
  }
  const post = async (payload: object) => {
    await collect(
      await exchange(link, {
        kind: "acp",
        bearer: token,
        signal,
        headers: { "Acp-Connection-Id": key },
        body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
      }),
      65536,
    );
  };
  let current:
    | { id: number; method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }
    | undefined;
  let closed: AutoError | undefined,
    counter = 0,
    text = "";
  const names = new Map<string, string>(),
    files = new Set<string>();
  const fail = (e: AutoError) => {
    closed = e;
    current?.reject(e);
    res.destroy();
  };
  const loop = async () => {
    try {
      for await (const msg of events(res)) {
        if (msg.method) {
          const p = msg.params ?? {};
          if (p.sessionId !== undefined && p.sessionId !== sessionId)
            throw new AutoError("evidence_gap");
          if (msg.id !== undefined) {
            // Never grant a tool request or answer an interactive question.
            if (msg.method === "session/request_permission")
              await post({ id: msg.id, result: { outcome: { outcome: "cancelled" } } }).catch(
                () => {},
              );
            else
              await post({ id: msg.id, error: { code: -32601, message: "Unsupported" } }).catch(
                () => {},
              );
            await post({ method: "session/cancel", params: { sessionId } }).catch(() => {});
            throw new AutoError("needs_input");
          }
          if (current?.method !== "session/prompt") continue; // ignore load replay
          if (msg.method === "session/update") {
            if (p.sessionId !== sessionId) throw new AutoError("evidence_gap");
            const u = change.parse(p.update);
            if (u.sessionUpdate === "agent_message_chunk") {
              const block = z
                .object({ type: z.string(), text: z.string().optional() })
                .parse(u.content);
              if (block.type === "text" && block.text) text += block.text;
              if (text.length > 32000) throw new AutoError("evidence_gap");
            }
            if (["tool_call", "tool_call_update"].includes(u.sessionUpdate) && u.toolCallId) {
              if (names.size > 60) throw new AutoError("evidence_gap");
              if (u.title || !names.has(u.toolCallId))
                names.set(
                  u.toolCallId,
                  u.title && /^[\p{Letter}0-9_.-]{1,48}$/u.test(u.title) ? u.title : "tool",
                );
            }
          } else if (msg.method === "_codebuddy.ai/artifact" && p.sessionId === sessionId) {
            const a = artifact.parse(p);
            if (a.event === "deleted") files.delete(a.artifact.uri);
            else files.add(a.artifact.uri);
            if (files.size > 100) throw new AutoError("evidence_gap");
          }
        } else if (current && current.id === msg.id) {
          const done = current;
          current = undefined;
          if (msg.error != null) done.reject(new AutoError("provider_failed"));
          else done.resolve(msg.result);
        }
      }
      fail(new AutoError("provider_failed"));
    } catch (e) {
      fail(e instanceof AutoError ? e : new AutoError("evidence_gap"));
    }
  };
  void loop();
  async function rpc(method: string, params: object) {
    if (closed) throw closed;
    if (current) throw new AutoError("interrupted");
    const id = ++counter;
    const reply = new Promise<unknown>((resolve, reject) => {
      current = { id, method, resolve, reject };
    });
    const timer = setTimeout(
      () => fail(new AutoError("timeout")),
      method === "session/prompt" ? 180000 : 20000,
    );
    try {
      // Install the receiver before POST. SSE can deliver the result before the HTTP acknowledgement.
      const [value] = await Promise.all([reply, post({ id, method, params })]);
      return value;
    } finally {
      clearTimeout(timer);
      current = undefined;
    }
  }
  try {
    z.object({ protocolVersion: z.literal(1) }).parse(
      await rpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }),
    );
    z.object({}).parse(await rpc("session/load", { sessionId, cwd: "/workspace", mcpServers: [] }));
  } catch (e) {
    res.destroy();
    throw e;
  }
  return {
    close: () => res.destroy(),
    async prompt(question: string, round: number): Promise<Reply> {
      const start = Date.now();
      text = "";
      names.clear();
      const r = result.parse(
        await rpc("session/prompt", { sessionId, prompt: [{ type: "text", text: question }] }),
      );
      if (
        text.includes(token) ||
        text.includes(link) ||
        /https?:\/\/[^\s]*\?[^\s]+/i.test(text) ||
        Array.from(names.values()).includes(token)
      )
        text = "";
      return {
        text: text.trim(),
        artifacts: [...files],
        turn: {
          round,
          stop: r.stopReason,
          ms: Date.now() - start,
          tokens: r.usage?.totalTokens,
          tools: [...names.values()],
        },
      };
    },
  };
}
