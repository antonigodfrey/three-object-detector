"use strict";

const $ = id => document.getElementById(id);
const controls = $("detector"), picker = $("photo"), preview = $("result");
let models = [], photo = null, busy = false, imageTicket = 0;
let sourceType = "upload";
let supabaseClient = null;
let currentUser = null;
let currentRole = "user";
let lastDetectionId = null;
let historyRows = [];

let cameraStream = null;
let cameraRunning = false;
let cameraTimerId = null;
let cameraLoopId = null;
let cameraToken = 0;
let latestCameraBoxes = [];
let latestCameraMs = 0;
const frameCanvas = document.createElement("canvas");

const MODERATOR_ROLES = new Set(["admin", "moderator", "reviewer"]);
const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ALLOWED_EXTENSIONS = /\.(jpe?g|png|webp)$/i;

function isModeratorRole() {
  return MODERATOR_ROLES.has(String(currentRole || "").toLowerCase());
}

function isAdminRole() {
  return String(currentRole || "").toLowerCase() === "admin";
}

function setAuthStatusText(text) {
  const gateStatus = $("auth-status");
  const sessionStatus = $("session-status");
  if (gateStatus) gateStatus.textContent = text;
  if (sessionStatus) sessionStatus.textContent = text;
}

function setCameraLock() {
  const hasModels = models.length > 0;
  if ($("camera-start")) $("camera-start").disabled = !hasModels || cameraRunning;
  if ($("camera-stop")) $("camera-stop").hidden = !cameraRunning;
  if ($("camera-save")) $("camera-save").hidden = !cameraRunning;
}

function lock() {
  controls.disabled = busy || !models.length;
  picker.disabled = $("confidence").disabled = busy;
  $("detect").disabled = busy || !models.length || !photo;
  $("samples").querySelectorAll("button").forEach(button => button.disabled = busy);
  setCameraLock();
}

const palette = ["#ffb323","#35dca1","#6cc5ff","#e98cff","#ff8e79"];
function color(label) {
  const example = {person:0, door:1, stairs:2};
  const n = example[label] ?? Array.from(label).reduce((sum,c) => sum + c.codePointAt(0), 0) % palette.length;
  return palette[n];
}
function display(boxes) {
  $("list").replaceChildren();
  $("count").textContent = boxes.length + (boxes.length === 1 ? " object" : " objects");
  if (!photo) return;
  const ratio = Math.min(1, 1600 / Math.max(photo.naturalWidth, photo.naturalHeight));
  preview.width = Math.max(1, Math.round(photo.naturalWidth * ratio));
  preview.height = Math.max(1, Math.round(photo.naturalHeight * ratio));
  const ctx = preview.getContext("2d");
  ctx.drawImage(photo, 0, 0, preview.width, preview.height);
  const sx = preview.width / photo.naturalWidth, sy = preview.height / photo.naturalHeight;
  const font = Math.max(15, Math.round(Math.max(preview.width, preview.height) / 35));
  ctx.font = "bold " + font + "px sans-serif"; ctx.lineWidth = Math.max(3, font / 5);
  for (const box of boxes) {
    const ink = color(box.label);
    const percent = Math.round(box.score * 100) + "%";
    const text = box.label + " " + percent;
    const x = box.left * sx, y = box.top * sy;
    ctx.strokeStyle = ink;
    ctx.strokeRect(x, y, (box.right - box.left) * sx, (box.bottom - box.top) * sy);
    const textWidth = ctx.measureText(text).width + 10;
    const tx = Math.max(0, Math.min(x, preview.width - textWidth));
    const ty = Math.max(0, y - font - 7);
    ctx.fillStyle = ink; ctx.fillRect(tx, ty, textWidth, font + 6);
    ctx.fillStyle = "#132c25"; ctx.fillText(text, tx + 5, ty + font);
    const li = document.createElement("li"), dot = document.createElement("span");
    dot.className = "dot"; dot.style.backgroundColor = ink;
    li.append(dot, document.createTextNode(box.label));
    if (models.length > 1) {
      const from = document.createElement("span"); from.className = "model-name"; from.textContent = box.model; li.append(from);
    }
    const score = document.createElement("strong"); score.textContent = percent; li.append(score);
    $("list").append(li);
  }
}
function validateImageFile(file) {
  if (!file) return "No file selected. Choose a JPG, PNG, or WebP image.";
  if (file.size === 0) return "The selected file is empty. Choose a valid JPG, PNG, or WebP image.";
  const validMime = ALLOWED_MIME_TYPES.has(file.type);
  const validExt = ALLOWED_EXTENSIONS.test(file.name || "");
  if (!validMime && !validExt) {
    return "Unsupported file type. Choose a JPG, PNG, or WebP image.";
  }
  return null;
}
function promptSignIn(message) {
  $("status").textContent = message;
  const gate = $("auth-gate");
  const appShell = $("app-shell");
  if (gate && appShell && appShell.hidden) {
    gate.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  const emailInput = $("auth-email");
  if (emailInput) {
    emailInput.scrollIntoView({ behavior: "smooth", block: "nearest" });
    emailInput.focus();
  }
}
async function loadPhoto(url, description, isObjectURL = false) {
  if (cameraRunning) stopCamera();
  sourceType = "upload";
  const ticket = ++imageTicket;
  photo = null; preview.hidden = true; $("empty").hidden = false; display([]); lock();
  try {
    const next = new Image(); next.src = url; await next.decode();
    if (ticket !== imageTicket) return;
    photo = next; preview.hidden = false; $("empty").hidden = true;
    $("file-name").textContent = description; display([]);
    $("status").textContent = "Photo ready. Select Detect objects.";
  } catch {
    if (ticket === imageTicket) {
      $("status").textContent = "This image could not be opened. Choose a JPG, PNG or WebP.";
    }
  } finally {
    if (isObjectURL) URL.revokeObjectURL(url);
    lock();
  }
}
function resetResults() {
  if (photo) {display([]); $("status").textContent = "Select Detect objects to apply this setting.";}
}
function buildCounts(boxes) {
  const counts = {};
  for (const box of boxes) {
    const key = box.label || "unknown";
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}
function formatCountsSummary(boxes) {
  const entries = Object.entries(buildCounts(boxes));
  if (!entries.length) return "0 objects";
  return entries.map(([label, count]) => `${label}: ${count}`).join(", ");
}
function ensureUserManagementUI(anchor) {
  if (!anchor || $("user-mgmt-panel")) return;

  const mgmt = document.createElement("section");
  mgmt.id = "user-mgmt-panel";
  mgmt.hidden = true;
  mgmt.style.marginTop = "16px";

  const heading = document.createElement("h3");
  heading.textContent = "User Management (Admin)";

  const denialNote = document.createElement("p");
  denialNote.id = "user-mgmt-denied";
  denialNote.textContent = "Access denied: Administrator role required to manage accounts.";
  denialNote.hidden = true;

  const status = document.createElement("p");
  status.id = "user-mgmt-status";

  const actions = document.createElement("div");
  actions.style.display = "flex";
  actions.style.flexWrap = "wrap";
  actions.style.gap = "8px";

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.id = "user-mgmt-refresh";
  refreshBtn.textContent = "Refresh users";

  const denialTestBtn = document.createElement("button");
  denialTestBtn.type = "button";
  denialTestBtn.id = "user-mgmt-test-denial";
  denialTestBtn.textContent = "Test RLS denial";

  actions.append(refreshBtn, denialTestBtn);

  const table = document.createElement("table");
  table.id = "user-mgmt-table";
  table.style.width = "100%";
  table.style.borderCollapse = "collapse";
  table.style.marginTop = "8px";
  table.innerHTML = `
    <thead>
      <tr>
        <th style="text-align:left;border-bottom:1px solid #ccc;padding:6px;">Email</th>
        <th style="text-align:left;border-bottom:1px solid #ccc;padding:6px;">User ID</th>
        <th style="text-align:left;border-bottom:1px solid #ccc;padding:6px;">Role</th>
        <th style="text-align:left;border-bottom:1px solid #ccc;padding:6px;">Action</th>
      </tr>
    </thead>
    <tbody id="user-mgmt-tbody"></tbody>
  `;

  mgmt.append(heading, denialNote, status, actions, table);
  anchor.append(mgmt);
}
function ensureManagementUI() {
  const historyList = $("history-list");
  const anchor = historyList?.parentElement || $("app-shell") || document.querySelector("main") || document.body;

  if (anchor && !$("dashboard-panel")) {
    const dash = document.createElement("section");
    dash.id = "dashboard-panel";
    dash.style.margin = "16px 0";
    dash.innerHTML = `
      <h3>Dashboard Overview</h3>
      <p id="dash-models">Models: loading…</p>
      <p id="dash-stats">Sign in to view saved detection totals.</p>
    `;
    anchor.prepend(dash);
  }

  if (historyList && !$("history-tools")) {
    const bar = document.createElement("div");
    bar.id = "history-tools";
    bar.style.display = "flex";
    bar.style.flexWrap = "wrap";
    bar.style.gap = "8px";
    bar.style.margin = "8px 0";

    const sourceSelect = document.createElement("select");
    sourceSelect.id = "history-source-filter";
    for (const [val, label] of [
      ["", "All sources"],
      ["upload", "Upload"],
      ["camera", "Camera"],
      ["batch", "Batch"]
    ]) {
      sourceSelect.add(new Option(label, val));
    }

    const modelSelect = document.createElement("select");
    modelSelect.id = "history-model-filter";
    modelSelect.add(new Option("All detectors", ""));

    const jsonBtn = document.createElement("button");
    jsonBtn.type = "button";
    jsonBtn.id = "export-history-json";
    jsonBtn.textContent = "Export JSON";

    const csvBtn = document.createElement("button");
    csvBtn.type = "button";
    csvBtn.id = "export-history-csv";
    csvBtn.textContent = "Export CSV";

    bar.append(sourceSelect, modelSelect, jsonBtn, csvBtn);
    historyList.parentElement?.insertBefore(bar, historyList);
  }

  ensureUserManagementUI(anchor);

  if (anchor && !$("review-panel")) {
    const panel = document.createElement("section");
    panel.id = "review-panel";
    panel.hidden = true;
    panel.style.marginTop = "16px";

    const heading = document.createElement("h3");
    heading.textContent = "Feedback Review Queue";

    const status = document.createElement("p");
    status.id = "review-status";

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.id = "review-refresh";
    refreshBtn.textContent = "Refresh queue";

    const list = document.createElement("ul");
    list.id = "review-list";

    panel.append(heading, status, refreshBtn, list);
    anchor.append(panel);
  }
}
function renderDashboard() {
  const modelsEl = $("dash-models");
  const statsEl = $("dash-stats");
  if (modelsEl) {
    const names = models.length ? models.map(m => m.title || m.id).join(", ") : "None loaded";
    modelsEl.textContent = `Models (${models.length}): ${names}`;
  }
  if (!statsEl) return;
  if (!currentUser) {
    statsEl.textContent = "Sign in to view saved detection totals.";
    return;
  }
  const totalRuns = historyRows.length;
  let totalObjects = 0;
  let cameraRuns = 0;
  let uploadRuns = 0;
  for (const r of historyRows) {
    if (r.source_type === "camera") cameraRuns++;
    else uploadRuns++;
    for (const v of Object.values(r.counts || {})) totalObjects += Number(v) || 0;
  }
  const latest = historyRows[0]?.created_at ? new Date(historyRows[0].created_at).toLocaleString() : "None";
  statsEl.textContent =
    `Saved detections: ${totalRuns} · Total objects: ${totalObjects} · Camera: ${cameraRuns} · Upload/Batch: ${uploadRuns} · Latest: ${latest}`;
}
function syncModelFilterOptions() {
  const modelSelect = $("history-model-filter");
  if (!modelSelect) return;
  const previous = modelSelect.value;
  modelSelect.replaceChildren(new Option("All detectors", ""));
  const ids = new Set(models.map(m => m.id));
  for (const row of historyRows) {
    if (row.model_id) ids.add(row.model_id);
  }
  for (const id of ids) {
    const title = models.find(m => m.id === id)?.title || id;
    modelSelect.add(new Option(title, id));
  }
  if ([...modelSelect.options].some(o => o.value === previous)) {
    modelSelect.value = previous;
  }
}
function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function csvEscape(value) {
  const str = String(value ?? "");
  return `"${str.replaceAll('"', '""')}"`;
}
function getFilteredHistoryRows() {
  const sourceFilter = $("history-source-filter")?.value || "";
  const modelFilter = $("history-model-filter")?.value || "";
  return historyRows.filter(row => {
    if (sourceFilter && row.source_type !== sourceFilter) return false;
    if (modelFilter && row.model_id !== modelFilter) return false;
    return true;
  });
}
function renderHistory() {
  const list = $("history-list");
  if (!list) return;
  syncModelFilterOptions();
  renderDashboard();
  const rows = getFilteredHistoryRows();
  list.replaceChildren();
  if (!rows.length) {
    const li = document.createElement("li");
    li.textContent = "No matching detections.";
    list.append(li);
    return;
  }
  for (const row of rows) {
    const li = document.createElement("li");
    const summary = Object.entries(row.counts || {}).map(([k, v]) => `${k}: ${v}`).join(", ") || "0 objects";
    const text = document.createElement("span");
    text.textContent = `${row.model_id} · ${row.source_type} · ${Math.round(row.inference_ms)}ms · ${summary} `;

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.textContent = "Delete";
    delBtn.style.marginLeft = "8px";
    delBtn.addEventListener("click", () => deleteDetection(row.id));

    li.append(text, delBtn);
    list.append(li);
  }
}
async function deleteDetection(id) {
  if (!supabaseClient || !currentUser || !id) return;
  const { error } = await supabaseClient.from("detections").delete().eq("id", id);
  if (error) {
    $("status").textContent = "Delete failed: " + error.message;
    return;
  }
  if (lastDetectionId === id) lastDetectionId = null;
  await loadHistory();
}
async function loadProfileRole(userId) {
  if (!supabaseClient || !userId) return "user";
  const { data } = await supabaseClient
    .from("profiles")
    .select("role")
    .eq("id", userId)
    .maybeSingle();
  return data?.role || "user";
}
async function loadUsersList() {
  const tbody = $("user-mgmt-tbody");
  const status = $("user-mgmt-status");
  const denied = $("user-mgmt-denied");
  const table = $("user-mgmt-table");
  if (!supabaseClient || !currentUser || !tbody) return;

  if (!isAdminRole()) {
    if (denied) denied.hidden = false;
    if (table) table.hidden = true;
    if (status) status.textContent = `Signed in as ${currentRole}. Administrative actions are restricted.`;
    tbody.replaceChildren();
    return;
  }

  if (denied) denied.hidden = true;
  if (table) table.hidden = false;
  if (status) status.textContent = "Loading accounts…";

  const { data, error } = await supabaseClient
    .from("profiles")
    .select("id, email, role, created_at")
    .order("created_at", { ascending: false })
    .limit(100);

  tbody.replaceChildren();
  if (error) {
    if (status) status.textContent = "Access denied or error: " + error.message;
    return;
  }

  const rows = data || [];
  if (status) status.textContent = `${rows.length} account(s) loaded.`;

  for (const profile of rows) {
    const tr = document.createElement("tr");

    const emailTd = document.createElement("td");
    emailTd.style.padding = "6px";
    emailTd.textContent = profile.email || "(no email)";

    const idTd = document.createElement("td");
    idTd.style.padding = "6px";
    idTd.style.fontFamily = "monospace";
    idTd.textContent = profile.id;

    const roleTd = document.createElement("td");
    roleTd.style.padding = "6px";
    const roleSelect = document.createElement("select");
    roleSelect.append(new Option("user", "user"), new Option("admin", "admin"));
    roleSelect.value = profile.role === "admin" ? "admin" : "user";
    roleTd.append(roleSelect);

    const actionTd = document.createElement("td");
    actionTd.style.padding = "6px";
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.textContent = "Save role";
    saveBtn.addEventListener("click", async () => {
      const nextRole = roleSelect.value;
      const { error: updErr } = await supabaseClient
        .from("profiles")
        .update({ role: nextRole })
        .eq("id", profile.id);

      if (updErr) {
        if (status) status.textContent = "Role update denied: " + updErr.message;
        return;
      }
      if (profile.id === currentUser.id) {
        currentRole = nextRole;
        setAuthStatusText(`Signed in: ${currentUser.email} (${currentRole})`);
      }
      if (status) status.textContent = `Updated ${profile.email || profile.id} to ${nextRole}.`;
      await loadUsersList();
    });
    actionTd.append(saveBtn);

    tr.append(emailTd, idTd, roleTd, actionTd);
    tbody.append(tr);
  }
}
async function testRlsDenial() {
  const status = $("user-mgmt-status");
  if (!supabaseClient || !currentUser) return;
  const { data, error } = await supabaseClient
    .from("profiles")
    .update({ role: "admin" })
    .neq("id", currentUser.id)
    .select("id, role");

  if (error) {
    if (status) status.textContent = `RLS denial check: BLOCKED (${error.message})`;
    return;
  }
  const updatedCount = Array.isArray(data) ? data.length : 0;
  if (status) {
    status.textContent = isAdminRole()
      ? `RLS check (admin): allowed (${updatedCount} other profile(s) matched).`
      : `RLS denial check (user): 0 other profiles modified (${updatedCount} rows).`;
  }
}
function setAuthState(user) {
  currentUser = user;
  const signOutBtn = $("auth-signout");
  const panel = $("review-panel");
  const mgmt = $("user-mgmt-panel");
  const gate = $("auth-gate");
  const appShell = $("app-shell");

  if (!user) {
    if (cameraRunning) stopCamera();
    currentRole = "user";
    lastDetectionId = null;
    historyRows = [];
    if (gate) gate.hidden = false;
    if (appShell) appShell.hidden = true;
    setAuthStatusText("Signed out");
    if (signOutBtn) signOutBtn.hidden = true;
    if ($("feedback-form")) $("feedback-form").hidden = true;
    if ($("history-list")) $("history-list").replaceChildren();
    if (panel) panel.hidden = true;
    if (mgmt) mgmt.hidden = true;
    renderDashboard();
    return;
  }

  if (gate) gate.hidden = true;
  if (appShell) appShell.hidden = false;
  if (signOutBtn) signOutBtn.hidden = false;

  loadProfileRole(user.id).then(role => {
    currentRole = role;
    setAuthStatusText(`Signed in: ${user.email} (${role})`);
    if (panel) panel.hidden = !isModeratorRole();
    if (mgmt) mgmt.hidden = false;
    if (isModeratorRole()) loadFeedbackQueue();
    loadUsersList();
  });
  loadHistory();
}
async function initSupabase() {
  if (!globalThis.supabase) return;
  try {
    const res = await fetch("/api/config");
    if (!res.ok) return;
    const cfg = await res.json();
    if (!cfg.url || !cfg.publishableKey) return;
    supabaseClient = globalThis.supabase.createClient(cfg.url, cfg.publishableKey);
    const { data } = await supabaseClient.auth.getSession();
    setAuthState(data.session?.user ?? null);
    supabaseClient.auth.onAuthStateChange((_event, session) => {
      setAuthState(session?.user ?? null);
    });
  } catch (e) {
    console.error("Supabase init failed:", e);
  }
}
async function saveDetection(modelId, threshold, inferenceMs, boxes) {
  if (!supabaseClient || !currentUser) return null;
  const { data, error } = await supabaseClient
    .from("detections")
    .insert({
      user_id: currentUser.id,
      model_id: modelId,
      source_type: sourceType,
      threshold,
      inference_ms: inferenceMs,
      counts: buildCounts(boxes)
    })
    .select("id")
    .single();
  if (error) {
    $("status").textContent = "Detection shown, but save failed: " + error.message;
    return null;
  }
  lastDetectionId = data.id;
  if ($("feedback-form")) {
    $("feedback-form").hidden = false;
    $("feedback-status").textContent = "";
  }
  await loadHistory();
  return data.id;
}
async function loadHistory() {
  const list = $("history-list");
  if (!supabaseClient || !currentUser || !list) return;
  const { data, error } = await supabaseClient
    .from("detections")
    .select("id, model_id, source_type, threshold, inference_ms, counts, created_at")
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) {
    list.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "History error: " + error.message;
    list.append(li);
    return;
  }
  historyRows = data || [];
  renderHistory();
}
async function loadFeedbackQueue() {
  const list = $("review-list");
  const status = $("review-status");
  if (!supabaseClient || !currentUser || !isModeratorRole() || !list) return;
  if (status) status.textContent = "Loading feedback queue…";
  const { data, error } = await supabaseClient
    .from("feedback")
    .select("id, detection_id, user_id, issue_type, notes, created_at")
    .order("created_at", { ascending: false })
    .limit(50);
  list.replaceChildren();
  if (error) {
    if (status) status.textContent = "Queue error: " + error.message;
    return;
  }
  if (status) status.textContent = `${(data || []).length} feedback item(s).`;
  for (const item of data || []) {
    const li = document.createElement("li");
    li.textContent = `[${item.issue_type}] detection ${item.detection_id} — ${item.notes || "(no notes)"} `;

    const resolveBtn = document.createElement("button");
    resolveBtn.type = "button";
    resolveBtn.textContent = "Mark reviewed";
    resolveBtn.style.marginLeft = "8px";
    resolveBtn.addEventListener("click", async () => {
      const { error: delErr } = await supabaseClient.from("feedback").delete().eq("id", item.id);
      if (delErr) {
        if (status) status.textContent = "Could not update feedback: " + delErr.message;
        return;
      }
      await loadFeedbackQueue();
    });

    li.append(resolveBtn);
    list.append(li);
  }
}
function bindAuthAndFeedback() {
  ensureManagementUI();
  renderDashboard();

  const authForm = $("auth-form");
  if (authForm) {
    authForm.addEventListener("submit", async event => {
      event.preventDefault();
      if (!supabaseClient) return;
      const email = $("auth-email").value.trim();
      const password = $("auth-password").value;
      const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
      setAuthStatusText(error ? "Sign-in failed: " + error.message : "Signing in…");
    });
  }
  const signUpBtn = $("auth-signup");
  if (signUpBtn) {
    signUpBtn.addEventListener("click", async () => {
      if (!supabaseClient) return;
      const email = $("auth-email").value.trim();
      const password = $("auth-password").value;
      const { error } = await supabaseClient.auth.signUp({ email, password });
      setAuthStatusText(
        error
          ? "Sign-up failed: " + error.message
          : "Check your email to confirm, or sign in if confirmation is off."
      );
    });
  }
  const signOutBtn = $("auth-signout");
  if (signOutBtn) {
    signOutBtn.addEventListener("click", async () => {
      if (!supabaseClient) return;
      await supabaseClient.auth.signOut();
    });
  }
  const feedbackForm = $("feedback-form");
  if (feedbackForm) {
    feedbackForm.addEventListener("submit", async event => {
      event.preventDefault();
      if (!supabaseClient || !currentUser || !lastDetectionId) {
        promptSignIn("Sign in and run a detection first to submit feedback.");
        return;
      }
      const { error } = await supabaseClient.from("feedback").insert({
        detection_id: lastDetectionId,
        user_id: currentUser.id,
        issue_type: $("issue-type").value,
        notes: $("feedback-notes").value.trim()
      });
      $("feedback-status").textContent = error ? "Save failed: " + error.message : "Feedback saved.";
      if (!error) {
        $("feedback-notes").value = "";
        if (isModeratorRole()) await loadFeedbackQueue();
      }
    });
  }

  $("history-source-filter")?.addEventListener("change", renderHistory);
  $("history-model-filter")?.addEventListener("change", renderHistory);
  $("export-history-json")?.addEventListener("click", () => {
    const rows = getFilteredHistoryRows();
    downloadFile("detections.json", JSON.stringify(rows, null, 2), "application/json");
  });
  $("export-history-csv")?.addEventListener("click", () => {
    const rows = getFilteredHistoryRows();
    const header = ["id", "model_id", "source_type", "threshold", "inference_ms", "counts", "created_at"];
    const lines = [
      header.join(","),
      ...rows.map(r => [
        csvEscape(r.id),
        csvEscape(r.model_id),
        csvEscape(r.source_type),
        csvEscape(r.threshold),
        csvEscape(Math.round(r.inference_ms || 0)),
        csvEscape(JSON.stringify(r.counts || {})),
        csvEscape(r.created_at)
      ].join(","))
    ];
    downloadFile("detections.csv", lines.join("\n"), "text/csv;charset=utf-8");
  });
  $("user-mgmt-refresh")?.addEventListener("click", loadUsersList);
  $("user-mgmt-test-denial")?.addEventListener("click", testRlsDenial);
  $("review-refresh")?.addEventListener("click", loadFeedbackQueue);
}

function captureCameraImage(video) {
  return new Promise((resolve, reject) => {
    const w = video.videoWidth || 640;
    const h = video.videoHeight || 480;
    if (frameCanvas.width !== w || frameCanvas.height !== h) {
      frameCanvas.width = w;
      frameCanvas.height = h;
    }
    const ctx = frameCanvas.getContext("2d");
    ctx.drawImage(video, 0, 0, w, h);

    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode camera frame."));
    img.src = frameCanvas.toDataURL("image/jpeg", 0.85);
  });
}

function drawVideoFrameWithBoxes(video, boxes) {
  const ratio = Math.min(1, 1280 / Math.max(video.videoWidth || 1, video.videoHeight || 1));
  preview.width = Math.max(1, Math.round((video.videoWidth || 640) * ratio));
  preview.height = Math.max(1, Math.round((video.videoHeight || 480) * ratio));
  const ctx = preview.getContext("2d");
  ctx.drawImage(video, 0, 0, preview.width, preview.height);

  const sx = preview.width / (video.videoWidth || 1);
  const sy = preview.height / (video.videoHeight || 1);
  const font = Math.max(14, Math.round(Math.max(preview.width, preview.height) / 36));
  ctx.font = "bold " + font + "px sans-serif";
  ctx.lineWidth = Math.max(3, font / 5);

  $("list").replaceChildren();
  $("count").textContent = boxes.length + (boxes.length === 1 ? " object" : " objects");

  for (const box of boxes) {
    const ink = color(box.label);
    const percent = Math.round(box.score * 100) + "%";
    const text = box.label + " " + percent;
    const x = box.left * sx;
    const y = box.top * sy;
    ctx.strokeStyle = ink;
    ctx.strokeRect(x, y, (box.right - box.left) * sx, (box.bottom - box.top) * sy);

    const textWidth = ctx.measureText(text).width + 10;
    const tx = Math.max(0, Math.min(x, preview.width - textWidth));
    const ty = Math.max(0, y - font - 7);
    ctx.fillStyle = ink;
    ctx.fillRect(tx, ty, textWidth, font + 6);
    ctx.fillStyle = "#132c25";
    ctx.fillText(text, tx + 5, ty + font);

    const li = document.createElement("li");
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.style.backgroundColor = ink;
    const score = document.createElement("strong");
    score.textContent = percent;
    li.append(dot, document.createTextNode(box.label), score);
    $("list").append(li);
  }
}

async function startCamera() {
  if (cameraRunning || !models.length) return;
  const video = $("camera-video");
  if (!navigator.mediaDevices?.getUserMedia) {
    $("status").textContent = "Camera API is unavailable in this browser. Use HTTPS or upload an image.";
    return;
  }
  const token = ++cameraToken;
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false
    });
    if (token !== cameraToken) {
      cameraStream.getTracks().forEach(track => track.stop());
      cameraStream = null;
      return;
    }
    video.srcObject = cameraStream;
    await video.play();
    cameraRunning = true;
    sourceType = "camera";
    photo = null;
    $("empty").hidden = true;
    preview.hidden = false;
    lock();
    $("status").textContent = "Camera live. Detecting frames…";
    cameraLoopId = requestAnimationFrame(() => runCameraFrame(token));
  } catch (err) {
    stopCamera();
    const denied = err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError";
    $("status").textContent = denied
      ? "Camera permission was denied. Allow camera access in browser site settings to use live detection."
      : "Could not start camera: " + (err?.message || "unknown error");
  }
}

function stopCamera() {
  cameraToken++;
  cameraRunning = false;
  busy = false;
  if (cameraTimerId) {
    clearTimeout(cameraTimerId);
    cameraTimerId = null;
  }
  if (cameraLoopId) {
    cancelAnimationFrame(cameraLoopId);
    cameraLoopId = null;
  }
  if (cameraStream) {
    cameraStream.getTracks().forEach(track => track.stop());
    cameraStream = null;
  }
  const video = $("camera-video");
  if (video) {
    video.pause();
    video.srcObject = null;
  }
  lock();
  $("status").textContent = "Camera stopped.";
}

async function runCameraFrame(token) {
  if (!cameraRunning || token !== cameraToken) return;
  const video = $("camera-video");
  if (video.readyState >= 2 && !busy) {
    busy = true;
    const isBatch = controls.value === "*";
    const selection = isBatch ? models : models.filter(m => m.id === controls.value);
    const threshold = Number($("confidence").value) / 100;
    const t0 = performance.now();
    try {
      const frame = await captureCameraImage(video);
      const boxes = [];
      for (const model of selection) {
        const out = await Detector.run(frame, model, threshold);
        if (Array.isArray(out)) boxes.push(...out);
      }
      if (!cameraRunning || token !== cameraToken) return;
      boxes.sort((a, b) => b.score - a.score);
      latestCameraBoxes = boxes;
      latestCameraMs = performance.now() - t0;
      drawVideoFrameWithBoxes(video, boxes);
      const ms = Math.round(latestCameraMs);
      $("status").textContent = boxes.length
        ? `Live camera (${ms} ms) — ${formatCountsSummary(boxes)}.`
        : `Live camera (${ms} ms) — No objects met this threshold.`;
    } catch (err) {
      console.error("Camera inference error:", err);
      $("status").textContent = "Camera error: " + (err?.message || err) + " — Retry or upload an image.";
    } finally {
      busy = false;
    }
  }
  if (cameraRunning && token === cameraToken) {
    cameraTimerId = setTimeout(() => {
      if (cameraRunning && token === cameraToken) {
        cameraLoopId = requestAnimationFrame(() => runCameraFrame(token));
      }
    }, 350);
  }
}

function bindCameraControls() {
  $("camera-start")?.addEventListener("click", startCamera);
  $("camera-stop")?.addEventListener("click", stopCamera);
  $("camera-save")?.addEventListener("click", async () => {
    if (!currentUser) {
      promptSignIn("Sign in to save a camera snapshot.");
      return;
    }
    const isBatch = controls.value === "*";
    const modelId = isBatch ? "all-detectors" : controls.value;
    const threshold = Number($("confidence").value) / 100;
    sourceType = "camera";
    const savedId = await saveDetection(modelId, threshold, latestCameraMs, latestCameraBoxes);
    if (savedId) $("status").textContent = "Camera snapshot saved to history.";
  });
}

picker.addEventListener("change", () => {
  const file = picker.files[0];
  if (!file) return;
  const validationError = validateImageFile(file);
  if (validationError) {
    picker.value = "";
    $("status").textContent = validationError;
    return;
  }
  sourceType = "upload";
  loadPhoto(URL.createObjectURL(file), file.name, true);
});
controls.addEventListener("change", resetResults);
$("confidence").addEventListener("input", () => {
  $("threshold").textContent = $("confidence").value + "%";
  resetResults();
});
$("detect").addEventListener("click", async () => {
  if (busy || !photo) return;
  busy = true;
  lock();
  display([]);
  const isBatch = controls.value === "*";
  const selection = isBatch ? models : models.filter(m => m.id === controls.value);
  const threshold = Number($("confidence").value) / 100;
  const startedAt = performance.now();
  try {
    const boxes = [];
    for (const model of selection) {
      $("status").textContent = "Running " + model.title + "…";
      boxes.push(...await Detector.run(photo, model, threshold));
    }
    boxes.sort((a, b) => b.score - a.score);
    display(boxes);
    const inferenceMs = performance.now() - startedAt;
    const ms = Math.round(inferenceMs);
    const summary = formatCountsSummary(boxes);
    const savedId = await saveDetection(
      isBatch ? "all-detectors" : selection[0].id,
      threshold,
      inferenceMs,
      boxes
    );
    if (!boxes.length) {
      $("status").textContent = `No objects met this threshold (${ms} ms).`;
    } else if (savedId) {
      $("status").textContent = `Detection complete and saved (${ms} ms) — ${summary}.`;
    } else {
      $("status").textContent = `Detection complete (${ms} ms) — ${summary}. Sign in to save history.`;
    }
  } catch (e) {
    $("status").textContent = "Detection failed. Check the model file and runtime in Network. " + e.message;
  } finally {
    busy = false;
    lock();
  }
});

async function start() {
  bindAuthAndFeedback();
  bindCameraControls();
  await initSupabase();
  try {
    if (!globalThis.ort) throw new Error("Browser runtime missing from /vendor/.");
    ort.env.wasm.wasmPaths = "/vendor/";
    ort.env.wasm.numThreads = 1;
    const response = await fetch("/api/models");
    if (!response.ok) throw new Error("The model list could not be loaded.");
    models = await response.json();
    if (!Array.isArray(models) || !models.length) throw new Error("The model list is empty.");
    if (models.length > 1) controls.add(new Option("All listed detectors", "*"));
    for (const m of models) controls.add(new Option(m.title, m.id));
    syncModelFilterOptions();
    renderDashboard();
    $("status").textContent = "Choose a photo or try a sample.";
    const res = await fetch("/samples.json");
    if (res.ok) {
      for (const sample of await res.json()) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = sample.title;
        button.onclick = () => {
          sourceType = isBatchSample(sample) ? "batch" : "upload";
          picker.value = "";
          loadPhoto(sample.file, sample.description);
        };
        $("samples").append(button);
      }
    }
  } catch (e) {
    $("status").textContent = e.message;
  }
  lock();
}

function isBatchSample(sample) {
  return String(sample?.title || "").toLowerCase().includes("batch");
}

start();
