import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import type { TestContext } from "node:test";
import { cleanupFixture } from "../../cleanup";
import { project } from "../../../lib/storage";
import { mutate } from "../../../lib/store";
import { begin, complete } from "../../../lib/workbuddy/oauth";
import { scopes, type Dispatch } from "../../../lib/workbuddy/official";
import sample from "./openapi/contracts.json";

export type MockHandler = (
  url: URL,
  body: string,
  res: ServerResponse,
  req: IncomingMessage,
) => void | Promise<void>;
export async function mockServer() {
  const state = {
    refresh: 0,
    exchanges: 0,
    scope: sample.grant.scope,
    // Account locks span projects. Keep the identity stable within this server only.
    who: "fixture-" + randomUUID(),
    onApi: undefined as MockHandler | undefined,
    rotating: false,
    delay: 0,
  };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const b of req) body += b;
    const u = new URL(req.url!, "http://" + req.headers.host);
    res.setHeader("Content-Type", "application/json");
    if (u.pathname === "/openapi/v2/authorize") {
      const redirect = new URL(u.searchParams.get("redirect_uri")!);
      if (redirect.hostname !== "127.0.0.1") return res.writeHead(400).end();
      state.scope = u.searchParams.get("scope")!;
      redirect.searchParams.set("code", "test-code");
      redirect.searchParams.set("state", u.searchParams.get("state")!);
      return res.writeHead(302, { Location: redirect.href }).end();
    }
    if (u.pathname === "/openapi/v2/token") {
      const form = new URLSearchParams(body),
        refresh = form.get("grant_type") === "refresh_token";
      if (form.get("client_secret") !== "fixture") return res.writeHead(400).end();
      if (refresh) state.refresh++;
      else state.exchanges++;
      if (state.delay) await new Promise((r) => setTimeout(r, state.delay));
      return res.end(
        JSON.stringify(
          refresh
            ? { ...sample.refresh, ...(state.rotating ? { scope: "invalid" } : {}) }
            : { ...sample.grant, open_id: state.who, scope: state.scope },
        ),
      );
    }
    if (state.onApi) return state.onApi(u, body, res, req);
    return res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error();
  return { server, state, origin: "http://127.0.0.1:" + addr.port };
}
export function envFor(origin: string, port = 45555) {
  return {
    EVALKIT_WORKBUDDY: "on",
    EVALKIT_WB_OAUTH: "on",
    EVALKIT_WB_DESKTOP: "on",
    EVALKIT_WB_CLOUD: "on",
    EVALKIT_WB_SCHEDULE: "on",
    EVALKIT_WB_TEST_ORIGIN: origin,
    WORKBUDDY_CLIENT_ID: "evalkit-test-only",
    WORKBUDDY_CLIENT_SECRET: "fixture",
    WORKBUDDY_REDIRECT_URI: "http://127.0.0.1:" + port + "/api/v1/workbuddy/oauth/callback",
    WORKBUDDY_DAILY_TASKS: "20",
  };
}
export async function setup(t: TestContext, dispatch: Dispatch = "cloud_acp") {
  const { server, state, origin } = await mockServer(),
    dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  Object.assign(process.env, envFor(origin), { EVAL_DATA_DIR: dir });
  const p = project("local");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  const save = async (type: string, data: unknown) => (await mutate("local", { type, data })).id!;
  const id = await save("connection", {
    protocol: "workbuddy",
    dispatch,
    version: 2,
    name: "wb",
    model: "test",
    ...(dispatch === "desktop_openapi" ? { desktopVersion: "test" } : {}),
  });
  state.scope = scopes[dispatch].join(" ");
  const consent = async () => {
    const info = await begin(p, id);
    const q = new URL(info.url).searchParams;
    q.set("code", randomUUID());
    return { q, cookie: info.cookie.split(";")[0].slice("ek_wb_auth=".length) };
  };
  async function authorize() {
    const { q, cookie } = await consent();
    return complete(p, q, cookie);
  }
  return { p, save, id, origin, state, consent, authorize };
}
