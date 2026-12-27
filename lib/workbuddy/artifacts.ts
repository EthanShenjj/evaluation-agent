import { spawn } from "node:child_process";
import { join } from "node:path";
import { digest, storage, type Project } from "../storage";
import { ToolError, enabled } from "./devices";
import type { FileProof, ToolRequest } from "./contracts";
export function orders(variant: "a" | "b" = "a") {
  const lines =
    variant === "a"
      ? ["A,paid,1250", "A,cancelled,900", "B,paid,300", "A,paid,50"]
      : ["C,paid,199", "B,paid,800", "B,refunded,500", "C,paid,29", "A,paid,1"];
  return ["region,status,amount_cents", ...lines].join("\n");
}
function expected(variant: "a" | "b") {
  const groups = new Map<string, [string, number, number]>();
  for (const row of orders(variant).split("\n").slice(1)) {
    const [k, status, amount] = row.split(",");
    if (status !== "paid") continue;
    const g = groups.get(k) ?? [k, 0, 0];
    g[1]++;
    g[2] += Number(amount);
    groups.set(k, g);
  }
  return Array.from(groups.values()).sort((a, b) => a[0].localeCompare(b[0]));
}
let reading = false;
export async function verifyFile(bytes: Buffer, variant: "a" | "b" = "a"): Promise<FileProof> {
  if (bytes.length > 5242880) throw new ToolError(413);
  const base = { verifier: 1 as const, size: bytes.length, sha256: digest(bytes) };
  const bad = {
    ...base,
    valid: false,
    rows: 0,
    amount: 0,
    reason: "工作簿格式、表头或单元格不符合要求",
  };
  if (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) return bad;
  if (reading) throw new ToolError(429);
  reading = true;
  try {
    const rows = await new Promise<[string, number, number][] | null>((resolve, reject) => {
      const path = join(
        /* turbopackIgnore: true */ process.cwd(),
        "scripts/workbuddy/verify-file.cjs",
      );
      const child = spawn(process.execPath, ["--max-old-space-size=96", path], {
        env: { NODE_ENV: "production" },
        timeout: 8000,
        killSignal: "SIGKILL",
        stdio: ["pipe", "pipe", "ignore"],
      });
      let text = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        text += chunk.toString();
        if (text.length > 2000000) child.kill("SIGKILL");
      });
      child.on("error", () => reject(new ToolError(503)));
      child.stdin.on("error", () => {});
      child.on("close", (code) => {
        if (code !== 0) return reject(new ToolError(503));
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new ToolError(503));
        }
      });
      child.stdin.end(bytes);
    });
    if (!rows) return bad;
    const wanted = expected(variant);
    const mismatch = rows.findIndex((row, i) => JSON.stringify(row) !== JSON.stringify(wanted[i]));
    const amount = rows.reduce((s, r) => s + r[2], 0);
    if (!Number.isSafeInteger(amount)) return bad;
    const reason =
      rows.length !== wanted.length
        ? "数据行数不符，应有 " + wanted.length + " 行"
        : mismatch < 0
          ? ""
          : "第 " +
            (mismatch + 2) +
            " 行应为 " +
            wanted[mismatch].join(" / ") +
            "，读到 " +
            rows[mismatch].join(" / ");
    return { ...base, valid: !reason, rows: rows.length, amount, reason };
  } finally {
    reading = false;
  }
}
export async function checkUpload(
  p: Project,
  q: Extract<ToolRequest, { type: "artifact" }>,
  token: string,
  bytes: Buffer,
) {
  if (!enabled()) throw new ToolError(403);
  // Authorize before starting a reader. Recheck the lease inside toolCall when committing.
  const row = (
    await storage().db.query(
      `SELECT a.task->'env'->>'variant' AS variant
 FROM ek_workbuddy_attempts a JOIN ek_workbuddy_devices d USING(space,connection_id,generation)
 WHERE a.space=$1 AND a.connection_id=$2 AND d.token_hash=$3 AND a.ref=$4 AND a.lease=$5 AND a.deadline>$6
 AND a.state IN ('executing','needs_input') AND a.task->'env'->>'template'='orders'`,
      [p.id, q.connectionId, digest(token), q.ref, q.lease, Date.now()],
    )
  ).rows[0];
  if (!row) throw new ToolError(403);
  return verifyFile(bytes, row.variant ?? "a");
}
