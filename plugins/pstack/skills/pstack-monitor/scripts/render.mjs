import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const template = read("../template.html");
// The page runs the same frame code as the server.
const frameCode =
  "const { frameAt, gateClock } = (() => {\n" +
  read("frame.mjs").replace(/^export /gm, "") +
  "return { frameAt, gateClock };\n})();";

export function renderWorkgraphHtml(
  snapshot,
  { liveMode = false, shareWarning = true } = {},
) {
  const data = liveMode ? snapshot : { ...snapshot, runs: [snapshot.run] };
  const json = JSON.stringify({ ...data, liveMode, shareWarning }).replace(
    /[<>&\u2028\u2029]|\/(?=\/)/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  return template
    .replace(/<!--live-->([\s\S]*?)<!--\/live-->/g, (_, block) =>
      liveMode ? block : "",
    )
    .replace("__CONNECT__", liveMode ? "'self'" : "'none'")
    .replace("/*__FRAME__*/", () => frameCode)
    .replace("/*__SNAPSHOT__*/", () => json);
}
