import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { AutoError, type Dispatch, scopes } from "./official";
export const callbackPath = "/api/v1/workbuddy/oauth/callback";
export function options() {
  const env = process.env;
  const id = env.WORKBUDDY_CLIENT_ID?.trim() || "",
    secret = env.WORKBUDDY_CLIENT_SECRET || "";
  const redirect = env.WORKBUDDY_REDIRECT_URI || "";
  let valid = false;
  try {
    const u = new URL(redirect);
    valid =
      u.pathname === callbackPath &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      u.href === redirect &&
      (u.protocol === "https:" ||
        (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)));
  } catch {}
  const mock = env.EVALKIT_WB_TEST_ORIGIN;
  const simulated =
    !!mock &&
    /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(mock) &&
    id === "evalkit-test-only" &&
    secret === "fixture" &&
    /^evalkit-(?:browser|live|storage)-/.test(basename(env.EVAL_DATA_DIR || ""));
  const daily = Number(env.WORKBUDDY_DAILY_TASKS || 20);
  const reason =
    !id || !secret
      ? "尚未配置服务端应用凭据"
      : !valid
        ? "请配置已登记的完整回调地址"
        : (mock && !simulated) || (!simulated && id === "evalkit-test-only")
          ? "测试服务须使用隔离项目与固定测试凭据"
          : !Number.isSafeInteger(daily) || daily < 1 || daily > 1000
            ? "每日任务预算无效"
            : undefined;
  return {
    id,
    secret,
    redirect,
    reason,
    valid,
    daily,
    simulated,
    base: (simulated ? mock : "https://www.workbuddy.cn") + "/openapi/v2",
    oauth: env.EVALKIT_WORKBUDDY !== "off" && env.EVALKIT_WB_OAUTH === "on",
    cloud: env.EVALKIT_WB_CLOUD === "on",
    desktop: env.EVALKIT_WB_DESKTOP === "on",
    schedule: env.EVALKIT_WB_SCHEDULE === "on",
    pkce: env.WORKBUDDY_PKCE === "S256",
    hosts: (env.WORKBUDDY_ACP_HOSTS || "acp.workbuddy.cn")
      .toLowerCase()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    media: (env.WORKBUDDY_MEDIA_HOSTS || "")
      .toLowerCase()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
export function active(target?: Dispatch) {
  const c = options();
  if (c.reason || !c.oauth || (target && !(target === "cloud_acp" ? c.cloud : c.desktop)))
    throw new AutoError("disabled");
  return c;
}
export function diagnostics() {
  const c = options();
  return {
    application: !!c.id,
    secretConfigured: !!c.secret,
    callbackValid: c.valid,
    storageConfig: existsSync(
      join(/* turbopackIgnore: true */ process.cwd(), ".evalkit", "config.json"),
    ),
    oauth: c.oauth,
    cloud: c.cloud,
    desktop: c.desktop,
    schedule: c.schedule,
    simulated: c.simulated,
    requiredScopes: scopes,
    daily: c.daily,
    ready: !c.reason && c.oauth,
    reason: c.reason || (!c.oauth ? "授权开关关闭" : undefined),
  };
}
