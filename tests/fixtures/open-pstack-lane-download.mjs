import { appendFileSync, readFileSync } from "node:fs";

globalThis.fetch = async (url) => {
  const { LANE_FIXTURE_REQUESTS, LANE_FIXTURE_URL, LANE_FIXTURE_INSTALLER } = process.env;
  if (LANE_FIXTURE_REQUESTS) appendFileSync(LANE_FIXTURE_REQUESTS, `${url}\n`);
  if (!LANE_FIXTURE_INSTALLER || url !== LANE_FIXTURE_URL) return new Response(null, { status: 404 });
  return new Response(readFileSync(LANE_FIXTURE_INSTALLER));
};
