// This script is embedded only when the map is served on loopback.
const local = DATA.local;
const ui = id => document.getElementById(id);
const scopeLabel = scope => scope === "user" ? "User default" : "Project · " + local.project;
const errorText = error => error instanceof TypeError ? "Cannot reach the local editor. Reopen the effort map." : error.message;
async function edit(action, fields) {
  const response = await fetch("/edit", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, source: DATA.scope, revision: local.revision, rows: state.map(line), ...fields })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "The editor could not complete that change.");
  return result;
}

for (const scope of Object.keys(local.targets)) {
  ui("save-scope").append(el("option", { value: scope, text: scope === "user" ? "User" : "Project · " + local.project }));
  ui("destination").append(el("option", { value: scope, text: scopeLabel(scope) }));
}
ui("save-scope").value = DATA.scope;
ui("copy").hidden = ui("review").hidden = true;
ui("manage").hidden = ui("apply-map").hidden = false;
if (local.active === "project") {
  const other = DATA.scope === "user" ? "project" : "user";
  ui("switch-map").hidden = false;
  ui("switch-map").href = "/?sheet=" + other;
  ui("switch-map").textContent = "View " + scopeLabel(other);
}
function notice(text) {
  ui("status").textContent = text;
  setTimeout(() => { if (ui("status").textContent === text) ui("status").textContent = ""; }, 4800);
}
try {
  const savedNotice = sessionStorage.getItem("applied");
  if (savedNotice) {
    sessionStorage.removeItem("applied");
    notice(savedNotice);
  }
} catch {}

function refreshPresets(presets, selected) {
  DATA.presets = presets;
  renderPresets();
  const index = presets.findIndex(p => presetLabel(p) === selected);
  ui("preset").value = index < 0 ? "" : String(index);
  if (index < 0) ui("preset-note").textContent = "";
}
let deleting;
let overwriting;
let loadedPreset;
ui("preset").addEventListener("change", () => { loadedPreset = DATA.presets[ui("preset").value]; });
ui("reset").addEventListener("click", () => { loadedPreset = null; });

function confirmOverwrite(p) {
  overwriting = p;
  ui("overwrite-detail").textContent = "Replace " + presetLabel(p) + " with the current map? Your active defaults will stay unchanged.";
  ui("confirm-overwrite").showModal();
}
function showLibrary() {
  const list = ui("preset-list");
  list.textContent = "";
  const scopes = Object.keys(local.targets);
  if (ui("save-scope").value === "project") scopes.reverse();
  for (const scope of scopes) {
    const presets = DATA.presets.filter(p => p.scope === scope);
    if (!presets.length) continue;
    list.append(el("h3", { text: scope === "user" ? "User presets" : "Project presets · " + local.project }));
    for (const p of presets) {
      const overwrite = el("button", { class: "overwrite", text: "Overwrite", "aria-label": "Overwrite " + presetLabel(p) });
      overwrite.onclick = () => confirmOverwrite(p);
      const item = el("div", { class: "preset-item" }, [el("span", { text: p.name }), overwrite]);
      if (scope === "user") {
        const remove = el("button", { text: "Delete", "aria-label": "Delete user/" + p.name });
        remove.onclick = () => {
          deleting = p;
          ui("delete-detail").textContent = "Remove user/" + p.name + " from all projects? Your active maps will stay unchanged.";
          ui("confirm-delete").showModal();
        };
        item.append(remove);
      }
      list.append(item);
    }
  }
  if (!list.childElementCount) list.textContent = "No presets yet.";
  list.scrollTop = 0;
}
function saveTarget() {
  const name = ui("preset-name").value.trim();
  const scope = ui("save-scope").value;
  return DATA.presets.find(p => p.scope === scope && p.name === name);
}
const saveButton = ui("save-preset").querySelector("button");
function updateSaveButton() {
  saveButton.textContent = saveTarget() ? "Overwrite…" : "Save";
}
ui("preset-name").oninput = updateSaveButton;
ui("save-scope").onchange = () => { updateSaveButton(); showLibrary(); };
ui("manage").onclick = () => {
  ui("library-status").textContent = "";
  ui("preset-name").value = loadedPreset?.name ?? "";
  ui("save-scope").value = loadedPreset?.scope ?? DATA.scope;
  updateSaveButton();
  showLibrary();
  ui("library").showModal();
  ui("preset-name").select();
};
ui("save-preset").onsubmit = event => {
  event.preventDefault();
  const target = saveTarget();
  if (target) confirmOverwrite(target);
  else savePreset({ name: ui("preset-name").value.trim(), scope: ui("save-scope").value });
};
ui("overwrite-preset").onclick = () => savePreset(overwriting);
async function savePreset({ name, scope, revision }) {
  saveButton.disabled = ui("overwrite-preset").disabled = true;
  try {
    const result = await edit(revision ? "overwrite" : "save", { name, scope, presetRevision: revision });
    const label = scope + "/" + name;
    refreshPresets(result.presets, label);
    loadedPreset = result.presets[ui("preset").value];
    ui("preset-note").textContent = "";
    ui("confirm-overwrite").close();
    ui("library").close();
    notice("Saved " + label + ".");
  } catch (error) {
    ui("confirm-overwrite").close();
    ui("library-status").textContent = errorText(error);
  } finally { saveButton.disabled = ui("overwrite-preset").disabled = false; }
}
ui("delete-preset").onclick = async () => {
  const { name, revision } = deleting;
  const selected = DATA.presets[ui("preset").value];
  ui("delete-preset").disabled = true;
  try {
    const result = await edit("delete", { scope: "user", name, revision });
    refreshPresets(result.presets, selected && presetLabel(selected));
    if (loadedPreset && presetLabel(loadedPreset) === presetLabel(deleting)) {
      loadedPreset = null;
      ui("preset-name").value = "";
    }
    updateSaveButton();
    showLibrary();
    ui("library-status").textContent = "Deleted user/" + name + ".";
  } catch (error) { ui("library-status").textContent = errorText(error); }
  finally {
    ui("delete-preset").disabled = false;
    ui("confirm-delete").close();
  }
};

function compareFiles(files) {
  const host = ui("comparison");
  host.textContent = "";
  const groups = new Map();
  for (const file of files) {
    const key = JSON.stringify(file.changes);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  for (const group of groups.values()) {
    const paths = group.map(f => el("li", { text: (f.create ? "Create " : "Update ") + f.path }));
    const details = group.length === 1 ? el("p", { text: paths[0].textContent }) : el("details", {}, [
      el("summary", { text: "Same changes in " + group.length + " files" }),
      el("ul", {}, paths)
    ]);
    const table = ui("preview").querySelector("table").cloneNode(true);
    const body = table.querySelector("tbody");
    body.removeAttribute("id");
    body.textContent = "";
    for (const change of group[0].changes) {
      body.append(el("tr", {}, [el("th", { scope: "row", text: change.role }),
        el("td", { text: change.from.split(", ").join("\n") }), el("td", { text: change.to.split(", ").join("\n") })]));
    }
    host.append(details, table);
  }
  if (!files.length) host.textContent = "This map already matches the destination.";
}
let reviewId = 0;
let reviewed;
async function reviewMap() {
  const id = ++reviewId;
  const scope = ui("destination").value;
  const button = ui("apply-now");
  reviewed = null;
  button.disabled = true;
  button.textContent = scope === "user" ? "Set user default" : "Set project map";
  ui("apply-status").textContent = "";
  ui("comparison").textContent = "Checking changes…";
  ui("backup-note").textContent = "";
  ui("destination-note").textContent = scope === "user"
    ? "Sync the shared map and configured harness sheets. Projects with their own map keep using it."
    : "Use this map for pstack roles in " + local.project + ". It takes precedence over the user default.";
  try {
    const result = await edit("preview", { scope });
    if (id !== reviewId) return;
    compareFiles(result.files);
    if (result.files.some(f => !f.create)) ui("backup-note").textContent = "Changed files get a .bak copy.";
    reviewed = result.review;
    button.disabled = result.files.length === 0;
  } catch (error) {
    if (id !== reviewId) return;
    ui("comparison").textContent = "";
    ui("apply-status").textContent = errorText(error);
  }
}
ui("apply-map").onclick = () => {
  ui("destination").value = DATA.scope;
  ui("apply-dialog").showModal();
  reviewMap();
};
ui("destination").onchange = reviewMap;
ui("apply-now").onclick = async () => {
  if (!reviewed) return;
  const scope = ui("destination").value;
  ui("apply-now").disabled = ui("destination").disabled = true;
  try {
    const result = await edit("apply", { scope, review: reviewed });
    try {
      localStorage.removeItem(STORE);
      sessionStorage.setItem("applied", scopeLabel(scope) + " saved in " + result.count + (result.count === 1 ? " file." : " files."));
    } catch {}
    location.assign("/?sheet=" + scope);
  } catch (error) {
    ui("apply-status").textContent = errorText(error);
    ui("destination").disabled = false;
  }
};
