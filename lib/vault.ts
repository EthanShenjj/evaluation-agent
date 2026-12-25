import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Connection } from "./engine";

// Bind each credential to its immutable project connection. Only the server imports this module.
function master(dir: string, create: boolean) {
  const file = join(dir, ".master");
  if (create && !existsSync(file))
    writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
  return readFileSync(file);
}
const path = (dir: string, c: Connection) => join(dir, c.id + ".secret");
const context = (c: Connection) => Buffer.from(JSON.stringify([c.id, c.protocol, c.url, c.model]));
export function setSecret(dir: string, c: Connection, key: string) {
  const file = path(dir, c);
  if (!key) {
    if (existsSync(file)) unlinkSync(file);
    return;
  }
  writeFileSync(file + ".tmp", seal(dir, context(c), key), { mode: 0o600 });
  renameSync(file + ".tmp", file);
}
export function seal(dir: string, binding: Buffer, key: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", master(dir, true), iv);
  cipher.setAAD(binding);
  const body = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}
export function unseal(dir: string, binding: Buffer, data: Buffer) {
  const decipher = createDecipheriv("aes-256-gcm", master(dir, false), data.subarray(0, 12));
  decipher.setAAD(binding);
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}
export function getSecret(dir: string, c: Connection) {
  if (!c.hasKey) return "";
  try {
    const data = readFileSync(path(dir, c));
    return unseal(dir, context(c), data);
  } catch {
    throw Error("无法读取 API Key，请在模型连接中重新配置");
  }
}
