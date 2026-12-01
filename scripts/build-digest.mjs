// Build the compact EPG digest that Orbit's /api/epg serves.
//
// WHY THIS EXISTS: Orbit used to fetch the ~10MB gzipped XMLTV guide and
// stream-parse it inside a Cloudflare Pages Function on every cache miss. That
// parse measures ~34 SECONDS on a fast laptop; Cloudflare's free Workers give
// about 10ms of CPU (30s even on paid), so it never completed — /api/epg just
// returned 503 "error code 1102: Worker exceeded resource limits".
//
// GitHub Actions has no such limit, so the parse happens here instead and the
// result is published as a release asset. The Worker then only fetches a small
// JSON file and hands it back — no parsing, no CPU problem.
//
// Output: digest.json — ~1.25MB (~200KB over the wire once compressed) holding
// roughly 700 channels / 21k programmes, each just { t, s, e }.
//
// Runs hourly: the digest covers now-3h .. now+16h, so it has to be rebuilt
// often enough that the window still surrounds the viewer's "now". Daily would
// leave it hours behind and useless.

import { writeFileSync } from "node:fs";
import { epgDigest } from "./epg-core.mjs";

const t0 = Date.now();
const { status, data } = await epgDigest();

// Fail loudly rather than publishing an empty digest OVER a good one — a bad
// upstream day would otherwise wipe the guide for everyone until the next run.
if (status !== 200 || !data?.channels?.length) {
  console.error(`digest build FAILED (status ${status}) — refusing to publish`);
  process.exit(1);
}

const json = JSON.stringify(data);
writeFileSync("digest.json", json);

const programmes = data.channels.reduce((n, c) => n + c.progs.length, 0);
console.log(
  `digest.json written: ${data.channels.length} channels, ${programmes} programmes, ` +
    `${(json.length / 1048576).toFixed(2)} MB, built in ${((Date.now() - t0) / 1000).toFixed(1)}s`
);

// A plausible guide has thousands of programmes. Far fewer means an upstream
// served a stub, and publishing it would look like "EPG is broken" to users.
if (programmes < 2000) {
  console.error(`only ${programmes} programmes — treating as a bad upstream, refusing to publish`);
  process.exit(1);
}
