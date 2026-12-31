import { traceRequest } from "../../../lib/trace-http";
export function POST(req: Request) {
  return traceRequest(req, true);
}
