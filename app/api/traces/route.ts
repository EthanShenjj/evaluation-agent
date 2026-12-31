import { traceRequest } from "../../../lib/trace-http";
export function POST(req: Request) {
  return traceRequest(req);
}
export function GET(req: Request) {
  return traceRequest(req);
}
