import {
  authCookie,
  checkOrigin,
  complete,
  cookieName,
} from "../../../../../../lib/workbuddy/oauth";
import { project } from "../../../../../../lib/storage";
import { NextRequest } from "next/server";
export const runtime = "nodejs";
export async function GET(req: NextRequest) {
  let result = "failed";
  try {
    checkOrigin(req.headers.get("host") || "");
    await complete(
      project("local"),
      req.nextUrl.searchParams,
      req.cookies.get(cookieName)?.value || "",
    );
    result = "success";
  } catch {
    /* Never return provider payloads or OAuth parameters. */
  }
  return new Response(null, {
    status: 303,
    headers: {
      "Set-Cookie": authCookie(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      Location: "/api/v1/workbuddy/oauth?result=" + result,
    },
  });
}
