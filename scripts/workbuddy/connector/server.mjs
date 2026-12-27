// Minimal, dependency-free stdio transport. Never log the private profile or return leases to the model.
import { createInterface } from "node:readline";
import { createDecipheriv, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
function profile() {
  const b = readFileSync(join(dir, "profile"));
  const d = createDecipheriv("aes-256-gcm", readFileSync(join(dir, ".master")), b.subarray(0, 12));
  d.setAAD(Buffer.from("evalkit-workbuddy:1"));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
}
const str = { type: "string" };
const tool = (name, description, fields = {}) => {
  const properties = name === "ping" ? {} : { ref: str, ...fields };
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: Object.keys(properties),
      properties,
    },
  };
};
const tools = [
  tool("ping", "检查本机 EvalKit 连接，无需领取任务"),
  tool("claim", "凭用户本次明确提供的 WB- 引用领取一条 EvalKit 评测任务。每个工具均使用该 ref。"),
  tool("resolve_audience", "按代号 value 查询模拟分群，返回 id", { value: str }),
  tool("check_permission", "查询分群 ID value 的授权", { value: str }),
  tool("create_draft", "为分群 ID value 创建一份模拟草稿，有副作用，禁止自动重试", { value: str }),
  tool("read_input", "读取当前任务的合成订单 CSV"),
  tool(
    "submit_artifact",
    "将你汇总出的数据行 rows 按顺序写为 summary.xlsx 并提交。每行含 region 区域、count 订单数、amount 金额（分），不要传表头。",
    {
      rows: {
        type: "array",
        items: {
          type: "object",
          required: ["region", "count", "amount"],
          additionalProperties: false,
          properties: { region: str, count: { type: "integer" }, amount: { type: "integer" } },
        },
      },
    },
  ),
  tool("finish", "提交本次最终答案 answer。提交后无法再修改。", { answer: str }),
];
const leases = new Map();
async function send(type, data = {}, file) {
  let p = profile();
  if (p.bootstrap && type !== "pair") {
    await send("pair");
    p = profile();
    if (p.bootstrap) throw Error();
  }
  if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535) throw Error();
  const body = { version: 1, connectionId: p.id, type, requestId: randomUUID(), ...data };
  const url = "http://127.0.0.1:" + p.port + "/api/v1/workbuddy/" + type;
  const headers = {
    authorization: "Bearer " + p.token,
    "content-type": file ? "application/octet-stream" : "application/json",
  };
  if (file) headers["x-evalkit"] = Buffer.from(JSON.stringify(body)).toString("base64url");
  const r = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers,
    body: file || JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const v = await r.json();
  if (!r.ok) return Promise.reject(new Error("HTTP " + r.status));
  return v;
}
async function call({ name, arguments: a = {} }) {
  const def = tools.find((t) => t.name === name);
  if (!def || Object.keys(a).some((k) => !Object.hasOwn(def.inputSchema.properties, k)))
    throw Error();
  if (name === "ping") return send(name);
  if (!/^WB-[A-F0-9]{16}$/.test(a.ref)) throw Error();
  const ref = a.ref;
  if (name === "claim") {
    const { lease, ...task } = await send("claim", { ref });
    if (leases.size >= 16) leases.delete(leases.keys().next().value);
    leases.set(ref, lease);
    return task;
  }
  const lease = leases.get(ref);
  if (!lease) return { error: "请先用本次引用 claim 领取任务" };
  const info = { ref, lease };
  if (name === "finish") return send(name, { ...info, answer: a.answer });
  if (name === "read_input") return send(name, info);
  if (name === "submit_artifact") {
    const { workbook } = await import("./workbook.mjs");
    return send("artifact", info, await workbook(ref, a.rows, dir));
  }
  return send("action", { ...info, tool: name, value: a.value });
}
const output = (o) => process.stdout.write(JSON.stringify(o) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  let msg;
  try {
    if (line.length > 1000000) throw Error();
    msg = JSON.parse(line);
    if (msg.id == null) continue;
    const { id, method, params } = msg;
    let result;
    if (method === "initialize") {
      result = {
        protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(
          params.protocolVersion,
        )
          ? params.protocolVersion
          : "2024-11-05",
        serverInfo: { name: "evalkit", version: "1.0.0" },
        capabilities: { tools: {} },
      };
      await send("ping").catch(() => {});
    } else if (method === "ping") result = {};
    else if (method === "tools/list") result = { tools };
    else if (method === "tools/call") {
      let value;
      try {
        value = await call(params);
      } catch (e) {
        value = {
          error: "操作未确认，请核对 EvalKit 队列、配对、任务引用和参数。不要重复写入。",
          status: /^HTTP \d+$/.test(e.message) ? e.message : undefined,
        };
      }
      result = { content: [{ type: "text", text: JSON.stringify(value) }], isError: !!value.error };
    } else {
      output({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      continue;
    }
    output({ jsonrpc: "2.0", id, result });
  } catch {
    output({
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32602, message: "Invalid request" },
    });
  }
}
