import { z } from "zod";
import { randomBytes, randomUUID, createHash, createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdirSync } from "node:fs";
import { seal, unseal } from "../vault";
import { digest, storage, transaction, type Project } from "../storage";
import { active, options, callbackPath } from "./config";
import { AutoError, scopes, officialConnection, type Dispatch } from "./official";
import { json } from "./transport";

export const cookieName = "ek_wb_auth";
const key = (p: Project, id: string) => Buffer.from(JSON.stringify(["wb-oauth-v2", p.id, id]));
const random = () => randomBytes(32).toString("base64url");
export function appKey() {
  const c = options();
  return digest(JSON.stringify([c.id, c.base, c.redirect, c.pkce]));
}
export function profileKey() {
  const c = options();
  return digest(JSON.stringify([appKey(), c.hosts, c.media, 2]));
}
export async function connection(p: Project, id: string) {
  if (p.space !== "local" || !z.uuid().safeParse(id).success) throw new AutoError("disabled");
  const row = (
    await storage().db.query(
      "SELECT value FROM ek_assets WHERE space=$1 AND kind='connections' AND id=$2",
      [p.id, id],
    )
  ).rows[0];
  const c = officialConnection.safeParse(
    row?.value && {
      protocol: row.value.protocol,
      name: row.value.name,
      model: row.value.model,
      dispatch: row.value.dispatch,
      desktopVersion: row.value.desktopVersion,
      version: row.value.version,
    },
  );
  if (!c.success) throw new AutoError("inactive");
  return { ...c.data, id };
}
export function checkOrigin(host: string, origin?: string) {
  const expected = new URL(active().redirect);
  if (host !== expected.host || (origin !== undefined && origin !== expected.origin))
    throw new AutoError("route_unknown");
}
export async function begin(p: Project, id: string) {
  const c = active(),
    target = (await connection(p, id)).dispatch;
  const state = random(),
    browser = random(),
    nonce = random(),
    params = new URLSearchParams({
      response_type: "code",
      client_id: c.id,
      redirect_uri: c.redirect,
      scope: scopes[target].join(" "),
      state,
    });
  if (c.pkce) {
    params.set("code_challenge_method", "S256");
    params.set("code_challenge", createHash("sha256").update(verifier(nonce)).digest("base64url"));
  }
  await storage().db.query(
    `INSERT INTO ek_wb_oauth_states(space,id,state_hash,browser_hash,config,nonce,expires)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(space,id) DO UPDATE SET consuming=false,state_hash=$3,browser_hash=$4,config=$5,nonce=$6,expires=$7`,
    [p.id, id, digest(state), digest(browser), appKey(), nonce, Date.now() + 300000],
  );
  return { url: c.base + "/authorize?" + params, cookie: authCookie(browser) };
}
export function authCookie(browser = "") {
  return (
    cookieName +
    "=" +
    browser +
    "; Path=" +
    callbackPath +
    "; Max-Age=" +
    (browser ? "300" : "0") +
    "; HttpOnly; SameSite=Lax" +
    (options().redirect.startsWith("https:") ? "; Secure" : "")
  );
}
function verifier(nonce: string) {
  return createHmac("sha256", active().secret).update(nonce).digest("base64url");
}
const ticket = z
  .string()
  .min(1)
  .max(16384)
  .regex(/^[\x21-\x7e]+$/);
const tokenSchema = z.object({
  access_token: ticket,
  refresh_token: ticket.optional(),
  expires_in: z.int().positive().max(31536000),
  token_type: z.string().regex(/^Bearer$/i),
  scope: z.string().optional(),
  open_id: z.string().min(1).max(512).optional(),
});
async function issue(data: Record<string, string>) {
  const c = active();
  const raw = await json(c.base + "/token", {
    body: new URLSearchParams({ ...data, client_id: c.id, client_secret: c.secret }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  const result = tokenSchema.safeParse(raw);
  if (!result.success) throw new AutoError("auth_required");
  return result.data;
}
function protect(p: Project, id: string, access: string, refresh?: string) {
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  return seal(p.dir, key(p, id), JSON.stringify({ access, refresh }));
}
function checkScopes(target: Dispatch, actual: string[]) {
  if (scopes[target].some((s) => !actual.includes(s))) throw new AutoError("scope_missing");
}
export async function complete(p: Project, q: URLSearchParams, browser: string) {
  const state = q.get("state");
  if (p.space !== "local" || !state || !browser || q.getAll("state").length !== 1)
    throw new AutoError("auth_required");
  const row = (
    await storage().db.query(
      `UPDATE ek_wb_oauth_states SET consuming=true WHERE NOT consuming AND space=$1 AND state_hash=$2 AND browser_hash=$3 AND config=$4 AND expires>$5 RETURNING id,nonce`,
      [p.id, digest(state), digest(browser), appKey(), Date.now()],
    )
  ).rows[0];
  const code = q.get("code");
  if (!row || q.has("error") || !code || code.length > 4096 || q.getAll("code").length !== 1)
    throw new AutoError("auth_required");
  const id: string = row.id,
    target = (await connection(p, id)).dispatch,
    c = active();
  const token = await issue({
    grant_type: "authorization_code",
    code,
    redirect_uri: c.redirect,
    ...(c.pkce ? { code_verifier: verifier(row.nonce) } : {}),
  });
  if (!token.open_id || !token.scope) throw new AutoError("auth_required");
  const actual = token.scope.split(/\s+/);
  checkScopes(target, actual);
  const account = digest(c.id + "|" + token.open_id);
  const saved = await storage().db.query(
    `WITH consumed AS (DELETE FROM ek_wb_oauth_states WHERE space=$1 AND id=$2 AND state_hash=$8 AND consuming AND expires>$9 RETURNING id)
 INSERT INTO ek_wb_grants(space,id,account,config,generation,revision,scopes,expires,secret)
 SELECT $1,$2,$3,$4,1,1,$5,$6,$7 FROM consumed WHERE true ON CONFLICT(space,id) DO UPDATE SET generation=ek_wb_grants.generation+1,revision=ek_wb_grants.revision+1,
 config=$4,scopes=$5,expires=$6,secret=$7,refresh_owner=NULL,refresh_until=NULL,failures=0
 WHERE ek_wb_grants.account=$3 RETURNING generation`,
    [
      p.id,
      id,
      account,
      appKey(),
      actual,
      Date.now() + token.expires_in * 1000,
      protect(p, id, token.access_token, token.refresh_token),
      digest(state),
      Date.now(),
    ],
  );
  if (!saved.rowCount) throw new AutoError("inactive");
  return id;
}
export async function disconnect(p: Project, id: string) {
  await connection(p, id);
  await transaction(async (db) => {
    await db.query("DELETE FROM ek_wb_oauth_states WHERE space=$1 AND id=$2", [p.id, id]);
    await db.query(
      "UPDATE ek_wb_grants SET generation=generation+1,secret=NULL,expires=0,scopes='{}',refresh_owner=NULL WHERE space=$1 AND id=$2",
      [p.id, id],
    );
  });
}
export type GrantRef = { id: string; generation: number; dispatch: Dispatch };
export async function credential(
  p: Project,
  g: GrantRef,
  failedRevision?: number,
): Promise<{ access: string; revision: number }> {
  const { id, generation, dispatch } = g;
  const args = [p.id, id, generation, appKey()];
  for (let i = 0; i < 100; i++) {
    active(dispatch);
    const row = (
      await storage().db.query(
        "SELECT revision,account,secret,expires,scopes FROM ek_wb_grants WHERE space=$1 AND id=$2 AND generation=$3 AND config=$4 AND secret IS NOT NULL",
        args,
      )
    ).rows[0];
    if (!row) throw new AutoError("auth_required");
    checkScopes(dispatch, row.scopes);
    let stored: { access: string; refresh?: string };
    try {
      stored = JSON.parse(unseal(p.dir, key(p, id), row.secret));
    } catch {
      throw new AutoError("auth_required");
    }
    if (Number(row.expires) > Date.now() + 30000 && row.revision !== failedRevision)
      return { access: stored.access, revision: row.revision };
    const owner = randomUUID();
    const lock = await storage().db.query(
      `UPDATE ek_wb_grants SET refresh_owner=$6,refresh_until=$7 WHERE space=$1 AND id=$2 AND generation=$3 AND config=$4 AND revision=$5 AND (refresh_owner IS NULL OR refresh_until<$8)`,
      [...args, row.revision, owner, Date.now() + 30000, Date.now()],
    );
    if (!lock.rowCount) {
      await sleep(180);
      continue;
    }
    try {
      if (!stored.refresh) throw new AutoError("auth_required");
      const fresh = await issue({ grant_type: "refresh_token", refresh_token: stored.refresh });
      const actual = fresh.scope === undefined ? row.scopes : fresh.scope.split(/\s+/);
      checkScopes(dispatch, actual);
      if (fresh.open_id && digest(active().id + "|" + fresh.open_id) !== row.account)
        throw new AutoError("inactive");
      const saved = await storage().db.query(
        `UPDATE ek_wb_grants SET revision=revision+1,secret=$6,scopes=$7,expires=$8,refresh_owner=NULL
 WHERE space=$1 AND id=$2 AND generation=$3 AND config=$4 AND refresh_owner=$5`,
        [
          ...args,
          owner,
          protect(p, id, fresh.access_token, fresh.refresh_token ?? stored.refresh),
          actual,
          Date.now() + fresh.expires_in * 1000,
        ],
      );
      if (!saved.rowCount) throw new AutoError("inactive");
      return { access: fresh.access_token, revision: row.revision + 1 };
    } catch (e) {
      // A lost rotation response may have consumed the old refresh token. Require fresh consent.
      await storage().db.query(
        "UPDATE ek_wb_grants SET secret=NULL,generation=generation+1,refresh_owner=NULL WHERE space=$1 AND id=$2 AND generation=$3 AND config=$4 AND refresh_owner=$5",
        [...args, owner],
      );
      throw new AutoError(
        e instanceof AutoError && e.code === "scope_missing" ? "scope_missing" : "auth_required",
      );
    }
  }
  throw new AutoError("timeout");
}
