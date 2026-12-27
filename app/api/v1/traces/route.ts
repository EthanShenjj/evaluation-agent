import { ingest } from "../../../../lib/ingest";

export function POST(req: Request) {
  return ingest(req, false);
}
