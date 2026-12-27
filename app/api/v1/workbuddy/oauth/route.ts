import { begin, checkOrigin } from "../../../../../lib/workbuddy/oauth";
import { openProject } from "../../../../../lib/store";
import { AutoError } from "../../../../../lib/workbuddy/official";

export const runtime = "nodejs";
export async function POST(req: Request) {
  try {
    checkOrigin(req.headers.get("host") || "", req.headers.get("origin") || "");
    if (
      req.headers.get("content-type") !== "application/x-www-form-urlencoded" ||
      Number(req.headers.get("content-length")) > 512
    )
      throw new AutoError("auth_required");
    const id = new URLSearchParams(await req.text()).get("id") ?? "";
    const data = await begin(await openProject("local"), id);
    return new Response(null, {
      status: 303,
      headers: {
        Location: data.url,
        "Set-Cookie": data.cookie,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch (e) {
    return new Response(e instanceof AutoError ? e.message : "无法发起授权，请检查配置。", {
      status: 400,
      headers: { "Content-Type": "text/plain;charset=UTF-8", "Cache-Control": "no-store" },
    });
  }
}

export function GET(req: Request) {
  return new Response(
    new URL(req.url).searchParams.get("result") === "success"
      ? "WorkBuddy 已授权。请关闭此页并在模型连接中刷新状态。"
      : "未能完成授权。请核对回调地址、账号与范围，重新发起授权。",
    {
      headers: {
        "Content-Type": "text/plain;charset=UTF-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}
