import { ingestFeedback } from "../../../../lib/feedback";

export function POST(req: Request) {
  return ingestFeedback(req);
}
