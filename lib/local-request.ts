export function local(req: Request) {
  const host = req.headers.get("host") ?? "";
  const origin = req.headers.get("origin");
  return (
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) &&
    (!origin || origin === "http://" + host || origin === "https://" + host) &&
    !["cross-site", "same-site"].includes(req.headers.get("sec-fetch-site") ?? "")
  );
}
