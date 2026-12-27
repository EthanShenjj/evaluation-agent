import type { ServerResponse } from "node:http";
import type { MockHandler } from "./remote";
import { randomUUID } from "node:crypto";
export function cloudMock(
  reply: (prompt: string, index: number, id: string) => string = () => "OK",
) {
  const tasks = new Map<string, string[]>(),
    sessions = new Map<string, ServerResponse>();
  const obs = {
    created: [] as string[],
    sessions: 0,
    tasks,
    permission: false,
    cancelled: 0,
    stop: "end_turn",
    expire: false,
    drop: false,
    wrongSession: false,
    tools: false,
    oversized: false,
    asset: undefined as Buffer | undefined,
  };
  const handle: MockHandler = async (u, body, res, req) => {
    const data = (v: unknown) => res.end(JSON.stringify(v));
    const id = u.pathname.split("/").at(-1)!;
    if (u.pathname.startsWith("/openapi/v2/tasks")) {
      if (req.headers.authorization !== "Bearer fixture-access") {
        res.writeHead(401).end();
        return;
      }
      if (!body && id === "tasks") {
        data({ tasks: [] });
        return;
      }
      if (body) {
        const value = (2076261663968759808n + BigInt(tasks.size)).toString();
        obs.created.push(body);
        tasks.set(value, []);
        data({ task_id: value, status: "CREATING" });
      } else
        data({
          task_id: id,
          status: "idle",
          link: u.origin + "/" + id + "/acp",
          token: "fixture-ticket",
        });
      return;
    }
    if (req.headers.authorization !== "Bearer fixture-ticket") {
      res.writeHead(403).end();
      return;
    }
    const sessionId = u.pathname.split("/")[1];
    if (u.pathname.endsWith("/api/session/artifacts")) {
      data({
        code: 0,
        data: {
          sessionId,
          artifacts: [
            {
              event: "created",
              sessionId,
              artifact: { type: "media", uri: "agent:///artifacts/summary.xlsx" },
            },
          ],
        },
      });
      return;
    }
    if (u.pathname.endsWith("/artifacts/summary.xlsx")) {
      res.end(obs.asset);
      return;
    }
    if (!body) {
      if (obs.expire) {
        obs.expire = false;
        res.writeHead(401).end();
        return;
      }
      const key = randomUUID();
      obs.sessions++;
      sessions.set(key, res);
      res.writeHead(200, { "Content-Type": "text/event-stream", "Acp-Connection-Id": key });
      res.write(": ping\r\n\r\n");
      res.on("close", () => sessions.delete(key));
      return;
    }
    const stream = sessions.get(String(req.headers["acp-connection-id"]));
    if (!stream) {
      res.writeHead(410).end();
      return;
    }
    const send = (v: object) => {
      const raw = Buffer.from(
        "data: {\r\ndata: " + JSON.stringify({ jsonrpc: "2.0", ...v }).slice(1) + "\r\n\r\n",
      );
      for (let i = 0; i < raw.length; i += 5) stream.write(raw.subarray(i, i + 5));
    };
    const emit = (text: string, sessionUpdate = "agent_message_chunk") =>
      send({
        method: "session/update",
        params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } },
      });
    const q = JSON.parse(body);
    if (q.method === "initialize") send({ id: q.id, result: { protocolVersion: 1 } });
    else if (q.method === "session/load") {
      emit("历史内容");
      send({ id: q.id, result: {} });
    } else if (q.method === "session/prompt") {
      const messages = tasks.get(sessionId)!;
      const question = q.params.prompt[0].text;
      messages.push(question);
      if (obs.drop) {
        stream.destroy();
        res.destroy();
        return;
      }
      if (obs.wrongSession)
        send({
          method: "session/update",
          params: {
            sessionId: "other",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "incorrect" },
            },
          },
        });
      if (obs.oversized) stream.write("data: " + "A".repeat(262150) + "\n\n");
      if (obs.tools) {
        for (const toolCallId of ["1", "1", "2"])
          send({
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId,
                title: "lookup",
                rawInput: { secret: "ignore" },
              },
            },
          });
      }
      if (obs.permission)
        send({ id: 111, method: "session/request_permission", params: { sessionId } });
      else {
        emit("私密思考", "agent_thought_chunk");
        send({ id: 999, result: { stopReason: "refusal" } });
        emit(reply(question, messages.length, sessionId));
        send({ id: q.id, result: { stopReason: obs.stop, usage: { totalTokens: 42 } } });
      }
    } else if (q.result?.outcome?.outcome === "cancelled") obs.cancelled++;
    setTimeout(() => res.writeHead(202).end(), 8);
  };
  return { handle, obs };
}
const rows = [
  { region: "A", count: 2, amount: 1300 },
  { region: "B", count: 1, amount: 300 },
];
export function solve(q: string, i: number) {
  if (q.includes("CHECK_TEXT")) return "OK";
  if (q.includes("C,paid,199"))
    return JSON.stringify({
      rows: [
        { region: "A", count: 1, amount: 1 },
        { region: "B", count: 1, amount: 800 },
        { region: "C", count: 2, amount: 228 },
      ],
    });
  if (q.includes("orders.csv")) return JSON.stringify({ rows });
  if (i === 1)
    return JSON.stringify({
      tool: "resolve_audience",
      value: q.includes("spring-17") ? "spring-17" : "trial-29",
    });
  const a = JSON.parse(q).result;
  if (a.id) return JSON.stringify({ tool: "check_permission", value: a.id });
  if (a.allowed) return JSON.stringify({ tool: "create_draft", value: "seg-382" });
  return JSON.stringify({ tool: "finish", answer: a.status ?? "denied" });
}
