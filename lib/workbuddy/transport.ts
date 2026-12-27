import { request as https } from "node:https";
import { request as http } from "node:http";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { IncomingMessage } from "node:http";
import ipaddr from "ipaddr.js";
import { active } from "./config";
import { AutoError } from "./official";

type Destination = "api" | "acp" | "media";
export function checkedUrl(raw: string, kind: Destination) {
  const config = active();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AutoError("route_unknown");
  }
  const test = config.simulated && u.origin === new URL(config.base).origin;
  const hosts =
    kind === "api" ? ["www.workbuddy.cn"] : kind === "acp" ? config.hosts : config.media;
  const allowed = hosts.some((host) => {
    if (host === u.hostname) return true;
    if (kind !== "acp" || !/^\*\.[a-z0-9-]+\.agentos-run\.net$/.test(host)) return false;
    const suffix = host.slice(1);
    return u.hostname.endsWith(suffix) && /^[a-z0-9-]+$/.test(u.hostname.slice(0, -suffix.length));
  });
  if (
    u.username ||
    u.password ||
    u.hash ||
    raw.length > 8192 ||
    (config.simulated
      ? !test
      : u.protocol !== "https:" || !!u.port || !!isIP(u.hostname) || !allowed) ||
    (kind === "api" && !u.href.startsWith(config.base + "/"))
  )
    throw new AutoError("route_unknown");
  return u;
}
type Opt = {
  kind?: Destination;
  body?: string;
  bearer?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  sse?: boolean;
  timeout?: number;
};
export async function exchange(url: string, opt: Opt = {}): Promise<IncomingMessage> {
  const kind = opt.kind ?? "api",
    u = checkedUrl(url, kind);
  if (kind === "media" && opt.bearer) throw new AutoError("route_unknown");
  const mocked = active().simulated;
  const addresses = await lookup(u.hostname, { all: true }).catch(() => []);
  if (
    !addresses.length ||
    (!mocked && addresses.some((a) => ipaddr.process(a.address).range() !== "unicast"))
  )
    throw new AutoError("route_unknown");
  const addr = addresses[0];
  const signal = AbortSignal.any([
    AbortSignal.timeout(opt.timeout ?? 15000),
    ...(opt.signal ? [opt.signal] : []),
  ]);
  return new Promise((resolve, reject) => {
    const headers = {
      Accept: opt.sse ? "text/event-stream" : "application/json",
      ...(opt.bearer ? { Authorization: "Bearer " + opt.bearer } : {}),
      ...(opt.body != null
        ? {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(opt.body)),
          }
        : {}),
      ...opt.headers,
    };
    const req = (mocked ? http : https)(
      u,
      {
        headers,
        method: opt.body == null ? "GET" : "POST",
        signal,
        agent: false,
        family: addr.family,
        lookup: (_host, _opts, cb) => cb(null, addr.address, addr.family),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (
          status < 200 ||
          status > 299 ||
          (opt.sse && !/^text\/event-stream\b/i.test(res.headers["content-type"] || ""))
        ) {
          res.destroy();
          const seconds = Number(res.headers["retry-after"]);
          const err = new AutoError(
            status === 401
              ? "auth_required"
              : status === 403
                ? "scope_missing"
                : status === 429
                  ? "quota_exhausted"
                  : "provider_failed",
            status,
          );
          if (Number.isFinite(seconds) && seconds > 0) err.retryAfter = seconds * 1000;
          reject(err);
        } else resolve(res);
      },
    );
    req.on("error", () => reject(new AutoError(signal.aborted ? "timeout" : "provider_failed")));
    req.end(opt.body);
  });
}
export async function collect(res: IncomingMessage, max = 1048576) {
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of res) {
      size += chunk.length;
      if (size > max) throw new AutoError("evidence_gap");
      parts.push(chunk);
    }
    return Buffer.concat(parts);
  } catch {
    throw new AutoError("evidence_gap");
  }
}
export async function json(url: string, opt: Opt = {}): Promise<unknown> {
  const bytes = await collect(await exchange(url, opt));
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new AutoError("evidence_gap");
  }
}
// Only side-effect-free GETs may use this helper.
export async function readOnly<T>(read: () => Promise<T>, signal?: AbortSignal) {
  for (let n = 0; ; n++) {
    signal?.throwIfAborted();
    try {
      return await read();
    } catch (e) {
      if (
        n >= 3 ||
        !(e instanceof AutoError) ||
        !["timeout", "provider_failed", "quota_exhausted"].includes(e.code) ||
        (e.status && e.status !== 429 && e.status < 500) ||
        (e.retryAfter ?? 0) > 30000
      )
        throw e;
      await sleep(Math.max(e.retryAfter ?? 0, 1000 * 2 ** n) + Math.random() * 250, undefined, {
        signal,
      });
    }
  }
}
