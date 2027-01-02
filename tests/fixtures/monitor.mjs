// What the monitor's two test files share: runs to record, and a small
// stand-in for a browser that runs the page's own script. It parses the page's
// HTML, so a test finds the same elements that a reader does.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";

export const time = (minute) => new Date(Date.UTC(2026, 10, 5, 12, minute)).toISOString();

export const recorder = ({ startRun, record }) => ({
  fresh(t, overrides = {}) {
    const cwd = mkdtempSync(join(tmpdir(), "monitor-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    return startRun({ runsDir: join(cwd, "runs"), worktree: cwd, runId: "live", repo: "demo/atlas",
      rootAgentId: "root", workflowTag: "tackle", ...overrides });
  },
  // One lane's issues, and its PRs as [number, issue or "landing", opened, merged, closed, timeline].
  tackleRun(ctx, lane, issues, prs, fields = {}) {
    const branch = "tackle/" + lane + "/base";
    record("tackle.run", { repo: "demo/atlas", baseBranch: "main", runBranch: branch, startedAt: time(0), updatedAt: time(0),
      issues: issues.map((number) => ({ number, title: "Issue " + number })), ...fields }, ctx);
    for (const [prNum, issueNum, opened, merged, closed, extra = []] of prs) {
      const link = issueNum === "landing" ? { kind: "landing", branch } : { kind: "issue", issueNum };
      record("pr.linked", { prNum, writerAgentId: ctx.agentId, ts: time(opened), ...link }, ctx);
      record("pr.outcome", { prNum, title: "PR " + prNum, openedAt: time(opened),
        ...(merged && { state: "MERGED", mergedAt: time(merged) }), ...(closed && { state: "CLOSED", closedAt: time(closed) }),
        timeline: [{ kind: "opened", ts: time(opened), baseBranch: link.branch ? "main" : branch }, ...extra] }, ctx);
    }
  },
});

const voidTag = /^(?:meta|input|br)$/;

class Element {
  childNodes = [];
  attributes = {};
  dataset = {};
  className = "";
  value = "";
  hidden = false;
  checked = false;
  disabled = false;
  parentNode = null;
  offsetWidth = 200;
  offsetHeight = 120;
  namespaceURI = "svg";
  constructor(tag, page) {
    this.tagName = tag.toUpperCase();
    this.page = page;
    this.clientWidth = page.width;
    this.style = { setProperty: (name, value) => { this.style[name] = value; } };
    const classes = () => this.className.split(" ").filter(Boolean);
    this.classList = {
      contains: (name) => classes().includes(name),
      toggle: (name, on = !classes().includes(name)) => {
        this.className = [...classes().filter((other) => other !== name), ...(on ? [name] : [])].join(" ");
      },
    };
  }
  get scrollLeft() { return this.scrolled ?? 0; }
  set scrollLeft(left) {
    const widest = Math.max(...this.children.map((node) => parseFloat(node.style.width) || 0));
    this.scrolled = Math.max(0, Math.min(left, widest - this.clientWidth));
  }
  get children() { return this.childNodes.filter((node) => node instanceof Element); }
  get lastElementChild() { return this.children.at(-1); }
  get textContent() { return this.childNodes.map((node) => node.textContent ?? node).join(""); }
  set textContent(text) { this.replaceChildren(String(text)); }
  // What a reader sees, with one space between the parts.
  get text() {
    return this.childNodes.map((node) => node.text ?? node).join(" ").replace(/\s+/g, " ").trim();
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node instanceof Element) {
        node.remove();
        node.parentNode = this;
      }
      this.childNodes.push(node instanceof Element ? node : String(node));
    }
  }
  remove() {
    if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((node) => node !== this);
    this.parentNode = null;
  }
  replaceChildren(...nodes) {
    for (const node of this.children) node.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  contains(other) {
    for (let node = other; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === "class") this.className = String(value);
    if (/^(?:id|value|type)$/.test(name)) this[name] = String(value);
    if (/^(?:hidden|checked|disabled|open)$/.test(name)) this[name] = true;
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  matches(selector) {
    return selector.split(",").some((part) => {
      const [, tag, name, , banned] = /^\s*(\w*)(?:\.([\w-]+))?(:not\(\[type=(\w+)\]\))?\s*$/.exec(part);
      return (!tag || tag.toUpperCase() === this.tagName) && (!name || this.classList.contains(name)) &&
        (!banned || this.type !== banned);
    });
  }
  closest(selector) { return this.matches(selector) ? this : (this.parentNode?.closest?.(selector) ?? null); }
  querySelectorAll(selector) {
    return this.children.flatMap((node) => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]);
  }
  focus() { this.page.document.activeElement = this; }
  click() { this.onclick?.({ target: this }); }
  scrollIntoView() { this.page.scrolledTo = this.id; }
  addEventListener() {}
  getContext() { return this.page.canvas; }
  createTHead() { return this.grow("thead"); }
  createTBody() { return this.grow("tbody"); }
  insertRow() { return this.grow("tr"); }
  insertCell() { return this.grow("td"); }
  grow(tag) {
    const node = new Element(tag, this.page);
    this.append(node);
    return node;
  }
}

function parse(html, page) {
  const body = new Element("body", page);
  let open = body;
  const tags = /<!--[\s\S]*?-->|<(\/?)([\w-]+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/?)>|[^<]+/g;
  for (const [text, closing, tag, attributes, selfClosing] of html.matchAll(tags)) {
    if (text.startsWith("<!--")) continue;
    if (!tag) {
      if (text.trim()) open.append(text.replace(/\s+/g, " "));
      continue;
    }
    if (closing) {
      open = open.parentNode;
      continue;
    }
    const node = new Element(tag, page);
    for (const [, name, value = ""] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) node.setAttribute(name, value);
    open.append(node);
    if (!selfClosing && !voidTag.test(tag)) open = node;
  }
  return body;
}

// `snapshot` gives the page its data, now and after every refresh. Time stands
// still until `advance` moves it.
export function openMonitorPage(html, {
  snapshot,
  now = Date.now(),
  width = 960,
  canvas = {},
  reducedMotion = false,
  storage = new Map(),
} = {}) {
  const page = { width, storage, now, requests: [], drawings: 0, stream: {}, location: { search: "" }, scrolledTo: null };
  page.canvas = new Proxy(canvas, {
    get: (own, key) => {
      if (key === "clearRect") page.drawings++;
      return own[key] ?? (key === "measureText" ? (text) => ({ width: text.length * 6 }) : () => {});
    },
    set: (own, key, value) => { own[key] = value; return true; },
  });
  const [, script] = html.match(/<script>([\s\S]*?)<\/script>/);
  const [, data] = html.match(/<script id="snapshot"[^>]*>([\s\S]*?)<\/script>/);
  const body = parse(html.slice(html.indexOf("<main>"), html.indexOf("<script")), page);
  const everything = [body, ...body.querySelectorAll("")];
  const find = (id) => everything.find((node) => node.id === id) ?? null;
  const handlers = {};
  const create = (tag) => new Element(tag, page);
  page.document = {
    body, activeElement: body, hidden: false, documentElement: create("html"),
    getElementById: (id) => (id === "snapshot" ? { textContent: data } : find(id)),
    createElement: create, createElementNS: (_, tag) => create(tag),
    addEventListener: (type, handler) => { handlers[type] = handler; },
  };
  let tick, painting;
  const observer = class { observe() {} };
  new Script(script).runInNewContext({
    document: page.document, location: page.location, devicePixelRatio: 1, URLSearchParams, console,
    window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async (text) => { page.copied = text; } } },
    performance: { now: () => page.now },
    Date: class extends Date {
      constructor(...parts) { super(...(parts.length ? parts : [page.now])); }
      static now() { return page.now; }
    },
    Option: function (text, value, _, selected) {
      const node = create("option");
      node.append(text);
      return Object.assign(node, { value, selected });
    },
    ResizeObserver: observer, MutationObserver: observer,
    matchMedia: () => ({ matches: reducedMotion, addEventListener() {} }),
    getComputedStyle: (node) => ({ color: node.style.color, colorScheme: page.document.documentElement.dataset.theme ?? "light" }),
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    EventSource: function () { return page.stream; },
    fetch: async (url) => {
      page.requests.push(url);
      return { ok: true, json: async () => JSON.parse(JSON.stringify(snapshot(url))) };
    },
    setInterval: (handler) => { tick = handler; },
    requestAnimationFrame: (handler) => { painting = handler; },
  });
  return Object.assign(page, {
    get: (id) => find(id) ?? (() => { throw new Error("The page has no element " + id); })(),
    press: (key, target = body) => handlers.keydown({ key, code: key === " " ? "Space" : key, target, preventDefault() {} }),
    // Runs the page's timer once, then paints once.
    advance(ms) {
      page.now += ms;
      tick();
      const paint = painting;
      painting = null;
      paint?.(page.now);
    },
  });
}
