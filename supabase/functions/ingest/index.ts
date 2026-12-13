// Supabase Edge Function "ingest": runs one ingestion of every source and writes it to this
// project when an external scheduler (cron-job.org) calls it. See src/ingest/trigger.js for the
// request contract and README "Scheduled ingestion" for setup.
//
// ../_shared/exam-news is a generated copy of src/ (npm run edge:sync). Never edit the copy.
// Deploy with JWT verification off; the x-ingest-token header protects the function instead:
//   supabase functions deploy ingest --no-verify-jwt --project-ref <project-ref>
import { createIngestTrigger } from '../_shared/exam-news/ingest/trigger.js';
import { activeSources } from '../_shared/exam-news/sources.js';

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };

const handle = createIngestTrigger({
  sources: activeSources(Deno.env.toObject()),
  log: (entry: unknown) => console.log(JSON.stringify(entry)),
});

Deno.serve((request: Request) =>
  handle(request, Deno.env.toObject(), {
    waitUntil: (promise: Promise<unknown>) => EdgeRuntime.waitUntil(promise),
  })
);
