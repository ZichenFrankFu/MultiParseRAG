"use strict";
const $ = (selector) => document.querySelector(selector);
const state = {
  documents: [],
  selectedId: null,
  file: null,
  status: null,
  context: null,
  timer: null,
  uploading: false,
  listRequest: null,
  detailRequest: null,
  documentRevision: 0,
  activeDocument: null,
  renderedDocument: null,
  stage: "upload",
  parserOutput: null,
  chunkOutput: null,
  chunkOffset: 0,
  renderedChunks: null,
  department: null,
  documentType: null,
  categorySignature: "",
  pendingIndexes: new Set(),
  pendingDeletes: new Set(),
  labDocumentId: "",
  labScopeKey: "",
  labRunning: false,
};
const statuses = {
  queued: "排队中",
  parsing: "解析中",
  publishing: "发布中",
  ready: "待索引",
  failed: "处理失败",
  deleting: "删除中",
};
const intentLabels = {
  lookup: "查找事实",
  summarize: "总结资料",
  compare: "对比资料",
  how_to: "查询步骤",
  small_talk: "闲聊",
};
const providerLabels = { rules: "本地规则", openai: "OpenAI", deepseek: "DeepSeek" };
let apiKey = "";
try {
  apiKey = sessionStorage.getItem("mpr-api-key") || "";
} catch {
  // The key can still be used for this page when session storage is disabled.
}
$("#api-key").value = apiKey;
function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}
function toast(message, error = false) {
  const target = $("#toast");
  target.textContent = message;
  target.className = `toast${error ? " error" : ""}`;
  target.hidden = false;
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    target.hidden = true;
  }, 6000);
}
async function api(path, options = {}) {
  const key = apiKey;
  const headers = new Headers(options.headers || {});
  if (key) headers.set("X-API-Key", key);
  if (typeof options.body === "string")
    headers.set("Content-Type", "application/json");
  const response = await fetch(`/api/v1${path}`, { ...options, headers });
  if (!response.ok) {
    let payload;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const detail = payload?.detail;
    const error = new Error(
      typeof detail === "string" ? detail : `请求失败（${response.status}）`,
    );
    error.status = response.status;
    error.intentTrace = payload?.intent_trace;
    throw error;
  }
  const result = response.status === 204 ? null : await (
    options.asBlob ? response.blob() : options.asText ? response.text() : response.json()
  );
  if (key !== apiKey) throw new Error("访问密钥已切换，请重试。");
  return result;
}
function view(name) {
  for (const section of document.querySelectorAll(".page-view"))
    section.hidden = section.id !== `view-${name}`;
  for (const button of document.querySelectorAll(".nav-item[data-view]")) {
    const active = button.dataset.view === name;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
}
for (const button of document.querySelectorAll("[data-view]"))
  button.addEventListener("click", () => view(button.dataset.view));
function renderUpload() {
  const button = $("#upload-button");
  const file = state.file;
  button.disabled = state.uploading || !file;
  button.textContent = state.uploading ? "正在上传…" : "上传并解析";
  $("#file-input").disabled = state.uploading;
  $("#close-upload").disabled = state.uploading;
  $(".upload-metadata").disabled = state.uploading;
  $("#dropzone").setAttribute("aria-disabled", String(state.uploading));
  $("#selected-file").hidden = !file;
  $("#selected-file").textContent =
    file ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB` : "";
}

function selectFile(file) {
  if (!file || state.uploading) return;
  let error = "";
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    error = "请选择 PDF 文件。";
  } else if (file.size > (state.status?.max_upload_mb || 25) * 1024 * 1024) {
    error = "文件超过上传大小限制。";
  }
  state.file = error ? null : file;
  const note = $("#upload-error");
  note.textContent = error;
  note.hidden = !error;
  if (error) {
    $("#file-input").value = "";
  }
  renderUpload();
}
$("#file-input").addEventListener("change", (event) =>
  selectFile(event.target.files[0]),
);
for (const eventName of ["dragover", "dragleave", "drop"])
  $("#dropzone").addEventListener(eventName, (event) => {
    event.preventDefault();
    if (state.uploading) return;
    $("#dropzone").classList.toggle("dragover", eventName === "dragover");
    if (eventName === "drop") selectFile(event.dataTransfer.files[0]);
  });
const uploadForm = $("#upload-form");
const uploadDialog = $("#upload-dialog");
const taskDialog = $("#task-dialog");

$("#new-task").addEventListener("click", () => {
  uploadForm.reset();
  $("#upload-error").hidden = true;
  $("#custom-metadata").replaceChildren();
  $("#add-metadata").disabled = false;
  uploadForm.elements.department.value = state.department || "";
  uploadForm.elements.document_type.value = state.documentType || "";
  state.file = null;
  renderUpload();
  uploadDialog.showModal();
});
$("#close-upload").addEventListener("click", () => uploadDialog.close());
uploadDialog.addEventListener("cancel", (event) => {
  if (state.uploading) event.preventDefault();
});
$("#add-metadata").addEventListener("click", () => {
  const container = $("#custom-metadata");
  const row = node("div", undefined, "custom-field");
  const key = node("input");
  key.setAttribute("aria-label", "自定义字段名称");
  key.placeholder = "名称";
  key.maxLength = 64;
  const value = node("input");
  value.setAttribute("aria-label", "自定义字段值");
  value.placeholder = "值";
  value.maxLength = 2000;
  const remove = node("button", "×", "icon-button");
  remove.type = "button";
  remove.setAttribute("aria-label", "移除此字段");
  remove.addEventListener("click", () => {
    row.remove();
    $("#add-metadata").disabled = false;
  });
  row.append(key, value, remove);
  container.append(row);
  $("#add-metadata").disabled = container.childElementCount >= 16;
  key.focus();
});
uploadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = state.file;
  if (!file || state.uploading) return;
  const form = new FormData(uploadForm);
  form.append("file", file);
  for (const row of $("#custom-metadata").children) {
    const [key, value] = [...row.querySelectorAll("input")].map((input) => input.value.trim());
    if (key || value) {
      form.append("metadata_key", key);
      form.append("metadata_value", value);
    }
  }
  const note = $("#upload-error");
  note.hidden = true;
  state.uploading = true;
  renderUpload();
  try {
    const doc = await api("/documents", { method: "POST", body: form });
    if (state.department !== null && state.department !== (doc.metadata.department || "")) {
      state.department = null;
      state.documentType = null;
    } else if (state.documentType !== null && state.documentType !== (doc.metadata.type || "")) {
      state.documentType = null;
    }
    $("#task-search").value = "";
    $("#task-status").value = "all";
    recordDocument(doc);
    uploadDialog.close();
    openTask(doc.document_id, doc);
  } catch (error) {
    note.textContent = error.message;
    note.hidden = false;
  } finally {
    state.uploading = false;
    renderUpload();
  }
});

const departmentLabel = (name) => name || "未分部门";
const typeLabel = (name) => name || "未分类型";

function renderCategories() {
  const groups = new Map();
  const types = new Set();
  for (const task of state.documents) {
    if (!groups.has(task.department)) groups.set(task.department, { count: 0, types: new Map() });
    const group = groups.get(task.department);
    group.count++;
    group.types.set(task.document_type, (group.types.get(task.document_type) || 0) + 1);
    if (task.document_type) types.add(task.document_type);
  }
  if (state.department !== null && !groups.has(state.department)) {
    state.department = null;
    state.documentType = null;
  } else if (state.documentType !== null && !groups.get(state.department)?.types.has(state.documentType)) {
    state.documentType = null;
  }
  const entries = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, "zh-CN"));
  const signature = JSON.stringify([state.department, state.documentType,
    entries.map(([name, group]) => [name, [...group.types]])]);
  if (signature === state.categorySignature) return;
  state.categorySignature = signature;

  const groupButton = (department, type, label, count, nested = false) => {
    const button = node("button", undefined, nested ? "category-button nested" : "category-button");
    button.type = "button";
    const selected = state.department === department && state.documentType === type;
    button.setAttribute("aria-pressed", String(selected));
    button.append(node("span", label), node("span", count, "count"));
    button.addEventListener("click", (event) => {
      state.department = department;
      state.documentType = type;
      renderDocuments();
      if (!event.detail) $('#category-list button[aria-pressed="true"]')?.focus();
    });
    return button;
  };
  const list = $("#category-list");
  const buttons = [groupButton(null, null, "全部文件", state.documents.length)];
  for (const [name, group] of entries) {
    buttons.push(groupButton(name, null, departmentLabel(name), group.count));
    const children = node("div", undefined, "category-types");
    for (const [type, count] of [...group.types].sort(([a], [b]) => a.localeCompare(b, "zh-CN"))) {
      children.append(groupButton(name, type, typeLabel(type), count, true));
    }
    buttons.push(children);
  }
  list.replaceChildren(...buttons);
  $("#department-names").replaceChildren(...entries.filter(([name]) => name).map(([name]) => new Option(name, name)));
  $("#type-names").replaceChildren(...[...types].map((name) => new Option(name, name)));
}

function taskState(task) {
  if (task.delete_error) return ["failed", "删除待重试"];
  if (task.status !== "ready") return [task.status, statuses[task.status]];
  if (task.index_status === "indexing" || state.pendingIndexes.has(task.document_id))
    return ["parsing", "索引中"];
  if (task.index_status === "indexed") return ["indexed", "已索引"];
  if (task.index_status === "failed") return ["failed", "索引失败"];
  return ["ready", "待索引"];
}

function progressFor(task, status) {
  const done = task.index_status === "indexed" ? 4 : task.status === "ready" ? 3 :
    task.status === "publishing" || task.parsed ? 2 : 1;
  const current = ["上传", "解析", "发布", "索引"][done];
  const text = task.status === "deleting" ? "清理任务" :
    !current ? "索引完成" : status === "failed" ? `${current}失败` :
      status === "queued" || status === "ready" ? `待${current}` : `${current}中`;
  return { done, text };
}

function taskRow(id) {
  const row = node("button", undefined, "document-row");
  row.type = "button";
  row.dataset.documentId = id;
  const info = node("div", undefined, "doc-info");
  info.append(node("strong"), node("small"));
  const progress = node("div", undefined, "task-progress");
  const track = node("span", undefined, "progress-track");
  track.setAttribute("aria-hidden", "true");
  for (let step = 0; step < 4; step++) track.append(node("i"));
  progress.append(track, node("small"));
  const status = node("div", undefined, "task-status");
  status.append(node("span", undefined, "badge"));
  row.append(info, progress, status, node("time"));
  row.addEventListener("click", () => openTask(id));
  return row;
}

function renderDocuments() {
  renderCategories();
  const term = $("#task-search").value.trim().toLocaleLowerCase();
  const statusFilter = $("#task-status").value;
  const docs = state.documents.filter((task) => {
    if (state.department !== null && task.department !== state.department) return false;
    if (state.documentType !== null && task.document_type !== state.documentType) return false;
    if (term && ![task.title, task.filename, task.department, task.document_type]
      .some((value) => value.toLocaleLowerCase().includes(term))) return false;
    const [status] = taskState(task);
    if (statusFilter === "active") return ["queued", "parsing", "publishing", "deleting"].includes(status);
    return statusFilter === "all" || statusFilter === status;
  });
  $("#document-list-title").textContent = state.department === null ? "全部文件" :
    [departmentLabel(state.department), ...(state.documentType === null ? [] : [typeLabel(state.documentType)])].join(" / ");
  $("#task-count").textContent = `${docs.length} 项`;
  const list = $("#document-list");
  const empty = $("#empty-catalog");
  empty.hidden = docs.length > 0 || !$("#catalog-error").hidden;
  if (state.documents.length) empty.textContent = "没有符合筛选条件的任务。";
  const rows = new Map(
    [...list.querySelectorAll(".document-row")].map((row) => [row.dataset.documentId, row]),
  );
  const focused = document.activeElement?.dataset.documentId;
  let focusTarget;
  let next = list.firstElementChild;
  for (const task of docs) {
    const id = task.document_id;
    const row = rows.get(id) || taskRow(id);
    rows.delete(id);
    const [status, label] = taskState(task);
    row.title = task.filename;
    row.querySelector("strong").textContent = task.title || task.filename;
    const category = state.department === null
      ? [departmentLabel(task.department), typeLabel(task.document_type)].join(" / ")
      : state.documentType === null ? typeLabel(task.document_type) : "";
    row.querySelector(".doc-info small").textContent = [
      ...(task.title && task.title !== task.filename ? [task.filename] : []),
      category,
    ].filter(Boolean).join(" · ");
    const progress = progressFor(task, status);
    row.querySelector(".task-progress small").textContent = progress.text;
    for (const [step, mark] of [...row.querySelector(".progress-track").children].entries()) {
      mark.className = step < progress.done ? "done" :
        step === progress.done && status === "failed" ? "failed" :
          step === progress.done && ["parsing", "publishing"].includes(status) ? "working" : "";
    }
    const badge = row.querySelector(".badge");
    badge.className = `badge ${status}`;
    badge.textContent = label;
    const date = row.querySelector("time");
    date.dateTime = task.created_at;
    date.textContent = new Date(task.created_at).toLocaleDateString("zh-CN");
    if (row !== next) list.insertBefore(row, next);
    next = row.nextElementSibling;
    if (focused === id) focusTarget = row;
  }
  for (const stale of rows.values()) stale.remove();
  if (focusTarget && document.activeElement !== focusTarget)
    focusTarget.focus({ preventScroll: true });
  renderLabScope();
}

function selectedDocument() {
  return state.activeDocument;
}

function openTask(id, doc = null) {
  state.detailRequest?.controller.abort();
  state.detailRequest = null;
  state.selectedId = id;
  state.activeDocument = doc;
  state.parserOutput = null;
  state.chunkOutput = null;
  state.chunkOffset = 0;
  $("#empty-detail").textContent = "正在读取任务…";
  selectStage("upload");
  if (!taskDialog.open) taskDialog.showModal();
  if (!doc) loadDocument();
}

async function loadDocument(force = false) {
  const id = state.selectedId;
  if (!id || (state.detailRequest && !force)) return;
  state.detailRequest?.controller.abort();
  const controller = new AbortController();
  const request = { controller };
  state.detailRequest = request;
  try {
    const doc = await api(`/documents/${id}`, { signal: controller.signal });
    if (state.detailRequest === request && state.selectedId === id) {
      state.activeDocument = doc;
      renderDetail();
    }
  } catch (error) {
    if (state.detailRequest === request && state.selectedId === id) {
      $("#empty-detail").textContent = error.message;
      if (error.status === 404) state.activeDocument = null;
      renderDetail();
    }
  } finally {
    if (state.detailRequest === request) state.detailRequest = null;
  }
}

$("#close-detail").addEventListener("click", () => taskDialog.close());
taskDialog.addEventListener("close", () => {
  state.detailRequest?.controller.abort();
  state.detailRequest = null;
  state.selectedId = null;
  state.activeDocument = null;
  state.parserOutput = null;
  state.chunkOutput = null;
  renderDetail();
});
$("#task-search").addEventListener("input", renderDocuments);
$("#task-status").addEventListener("change", renderDocuments);

const stageTabs = [...document.querySelectorAll("#workflow-progress [role=tab]")];
const chunkPageSize = 8;

function selectStage(stage) {
  state.stage = stage;
  if (stage === "parse" && state.parserOutput?.error) state.parserOutput = null;
  if (stage === "index" && state.chunkOutput?.error) state.chunkOutput = null;
  for (const tab of stageTabs) {
    const selected = tab.dataset.stage === stage;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    document.getElementById(tab.getAttribute("aria-controls")).hidden = !selected;
  }
  renderDetail();
}
for (const [index, tab] of stageTabs.entries()) {
  tab.addEventListener("click", () => selectStage(tab.dataset.stage));
  tab.addEventListener("keydown", (event) => {
    const positions = {
      ArrowRight: (index + 1) % stageTabs.length,
      ArrowLeft: (index + stageTabs.length - 1) % stageTabs.length,
      Home: 0,
      End: stageTabs.length - 1,
    };
    const next = positions[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectStage(stageTabs[next].dataset.stage);
    stageTabs[next].focus();
  });
}

function stageNote(id, message, error = false) {
  const note = $(id);
  note.textContent = message;
  note.hidden = !message;
  note.classList.toggle("error", error);
}

async function loadStageOutput(field, key, path, options) {
  const request = { key };
  state[field] = request;
  try {
    request.value = await api(path, options);
  } catch (error) {
    request.error = error.message;
  }
  if (state[field] === request) renderDetail();
}

function renderParserOutput(doc) {
  const available = Boolean(doc.parser.name) && doc.status !== "deleting";
  $("#download-parser").hidden = !available;
  if (available && !state.parserOutput)
    loadStageOutput("parserOutput", doc.document_id, `/documents/${doc.document_id}/parser-markdown`, { asText: true });
  const output = available ? state.parserOutput : null;
  const text = output?.value;
  const preview = $("#parser-preview");
  preview.hidden = text === undefined;
  if (text !== undefined && preview.textContent !== text) preview.textContent = text;
  stageNote("#parser-note", !available ? "解析完成后可查看原始 Markdown。" :
    output?.error || (text === undefined ? "正在读取解析结果…" : ""), Boolean(output?.error));
}

function renderChunkOutput(doc) {
  const available = doc.status === "ready" && (
    doc.index_status === "indexed" || (doc.index_status === "indexing" && doc.index_details)
  );
  const index = doc.index_details;
  const key = JSON.stringify([doc.document_id, index, state.chunkOffset]);
  if (available && state.chunkOutput?.key !== key) {
    loadStageOutput("chunkOutput", key,
      `/documents/${doc.document_id}/index/chunks?offset=${state.chunkOffset}&limit=${chunkPageSize}`);
  }
  const output = available ? state.chunkOutput : null;
  const values = output?.value;
  const message = !available ? "建立索引后可查看片段。" :
    output?.error || (values === undefined ? "正在读取索引片段…" : "");
  stageNote("#index-output-note", message, Boolean(output?.error));
  $("#chunk-pagination").hidden = !values || values.chunk_count <= chunkPageSize;
  if (state.renderedChunks === values) return;
  state.renderedChunks = values;
  const list = $("#index-chunk-list");
  list.replaceChildren();
  if (!values) return;
  for (const chunk of values.chunks) {
    const row = node("details", undefined, "chunk-output");
    row.append(
      node("summary", `片段 ${chunk.number} · ${Array.from(chunk.content).length} 字符`),
      node("code", chunk.chunk_id, "chunk-id"),
      node("pre", chunk.content, "code-panel"),
    );
    row.open = chunk.number === values.offset + 1;
    list.append(row);
  }
  $("#chunks-range").textContent = `${values.offset + 1}–${values.offset + values.chunks.length} / ${values.chunk_count}`;
  $("#chunks-prev").disabled = values.offset === 0;
  $("#chunks-next").disabled = values.offset + values.chunks.length >= values.chunk_count;
}
$("#chunks-prev").addEventListener("click", () => {
  state.chunkOffset = Math.max(0, state.chunkOffset - chunkPageSize);
  renderDetail();
});
$("#chunks-next").addEventListener("click", () => {
  state.chunkOffset += chunkPageSize;
  renderDetail();
});

function renderWorkflow(doc, indexing) {
  const parsingDone = Boolean(doc.parser.name);
  const error = doc.status === "failed";
  const stages = [
    ["ready", "已接收"],
    parsingDone ? ["ready", "已解析"] : error ? ["failed", "失败"] :
      doc.status === "parsing" ? ["parsing", "处理中"] : ["idle", "待解析"],
    doc.markdown_object ? ["ready", "Markdown + " + doc.assets.length + " 张图"] :
      doc.status === "ready" ? ["ready", doc.storage_backend === "minio" ? "已发布图片" : "本地输出"] :
      error && parsingDone ? ["failed", "失败"] :
      doc.status === "publishing" ? ["parsing", "发布中"] : ["idle", "待发布"],
    indexing ? ["parsing", "建立中"] : doc.index_status === "indexed" ? ["ready", "已建立"] :
      doc.index_status === "failed" ? ["failed", "失败"] : ["idle", "待索引"],
  ];
  for (const [index, item] of [...$("#workflow-progress").children].entries()) {
    item.dataset.status = stages[index][0];
    item.querySelector("span").textContent = stages[index][1];
  }
  $("#workflow-progress li:nth-child(3) strong").textContent =
    (doc.storage_backend || state.status?.storage_backend) === "local" ? "本地发布" : "MinIO 发布";
}

function renderIndexControls(doc, indexing) {
  const datasets = state.status?.dataset_ids || [];
  const select = $("#document-dataset");
  const current = doc.dataset_id || select.value;
  select.replaceChildren(...datasets.map((id) => new Option(id, id)));
  if (!datasets.length) select.add(new Option("请配置检索数据集", ""));
  if (doc.dataset_id && !datasets.includes(doc.dataset_id)) select.add(new Option(doc.dataset_id, doc.dataset_id));
  if (current) select.value = current;
  const allowed = datasets.includes(select.value);
  select.disabled = Boolean(doc.dataset_id) || indexing || !datasets.length;
  const button = $("#index-button");
  button.disabled = indexing || !allowed;
  button.textContent = indexing ? "建立中…" : doc.index_status === "indexed" ? "复验索引" : "建立索引";
  const info = doc.index_details;
  $("#index-details").textContent = info
    ? `${info.chunk_count} 个片段 · 上限 ${info.chunk_size} 字符 · ${info.embedding_model} · ${info.embedding_dimension} 维`
    : "";
}

function renderDetail() {
  const doc = selectedDocument();
  $("#document-detail").hidden = !doc;
  $("#empty-detail").hidden = Boolean(doc);
  if (!doc) {
    $("#detail-title").textContent = "任务详情";
    $("#detail-category").textContent = "";
    state.renderedDocument = null;
    return;
  }
  const indexing = doc.index_status === "indexing" || state.pendingIndexes.has(doc.document_id);
  const ready = doc.status === "ready";
  const deleting = doc.status === "deleting";
  const previous = state.renderedDocument;
  if (previous?.index_details?.chunk_size !== doc.index_details?.chunk_size) {
    state.chunkOffset = 0;
    state.chunkOutput = null;
  }
  const busy = ["parsing", "publishing"].includes(doc.status) || indexing || state.pendingDeletes.has(doc.document_id);
  renderWorkflow(doc, indexing);
  renderIndexControls(doc, indexing);
  if (state.stage === "parse") renderParserOutput(doc);
  if (state.stage === "index") renderChunkOutput(doc);
  $("#detail-title").textContent = doc.filename;
  const { department, type } = doc.metadata;
  $("#detail-category").textContent = `${departmentLabel(typeof department === "string" ? department.trim() : "")} / ${typeLabel(typeof type === "string" ? type.trim() : "")}`;
  $("#download-button").hidden = !ready;
  $("#edit-classification").disabled = deleting || state.pendingDeletes.has(doc.document_id);
  $("#delete-task").disabled = busy;
  $("#delete-task").textContent = deleting ? "重试删除" : "删除任务";
  $("#retry-button").hidden = doc.status !== "failed";
  $("#document-index-controls").hidden = !ready;
  $("#download-source").disabled = deleting;
  $("#published-output").hidden = !ready;
  const message = deleting ? doc.delete_error || "正在清理任务文件和索引。" : doc.error || doc.index_error;
  $("#detail-message").hidden = !message;
  $("#detail-message").classList.toggle("error", Boolean(doc.delete_error || !deleting));
  $("#detail-message").textContent = message || "";
  if (
    previous?.document_id === doc.document_id &&
    previous.updated_at === doc.updated_at &&
    previous.status === doc.status
  ) return;
  state.renderedDocument = doc;
  const details = $("#source-details");
  details.replaceChildren(
    node("dt", "文件名"), node("dd", doc.filename),
    node("dt", "上传时间"), node("dd", new Date(doc.created_at).toLocaleString("zh-CN")),
  );
  if (doc.source_size_bytes !== null && doc.source_size_bytes !== undefined)
    details.append(node("dt", "大小"), node("dd", `${(doc.source_size_bytes / 1024).toFixed(1)} KiB`));
  details.append(node("dt", "SHA-256"), node("dd", doc.source_sha256, "chunk-id"));
  const label = { title: "标题", author: "作者", source: "来源", tags: "标签", description: "备注" };
  const metadata = $("#detail-metadata");
  metadata.replaceChildren();
  for (const [key, value] of Object.entries(doc.metadata)) {
    if (key === "department" || key === "type") continue;
    const display = Array.isArray(value) ? value.join("、") :
      typeof value === "object" && value !== null ? Object.entries(value).map(([k, v]) => `${k} · ${v}`).join("、") : String(value ?? "");
    metadata.append(node("dt", Object.hasOwn(label, key) ? label[key] : key), node("dd", display));
  }
  $("#task-metadata").hidden = !metadata.childElementCount;
  const link = $("#published-markdown-link");
  if (link.dataset.documentId !== doc.document_id) {
    link.hidden = true;
    link.removeAttribute("href");
    $("#published-markdown-expiry").hidden = true;
  }
  $("#publication-actions").hidden = !doc.markdown_object;
  stageNote("#publication-note", !ready ? "发布完成后可查看 Markdown 和图片链接。" : "");
  const methods = { auto: "自动", txt: "文本", ocr: "OCR" };
  $("#parser-details").textContent = [
    doc.parser.name, doc.parser.target_version, doc.parser.mode?.toUpperCase(),
    doc.parser.backend ?? doc.parser.tier,
    methods[doc.parser.method], doc.parser.language,
  ].filter(Boolean).join(" · ");
  $("#published-preview").textContent = ready ? doc.markdown : "";
  $("#asset-count").textContent = `(${doc.assets.length})`;
  const gallery = $("#asset-gallery");
  gallery.replaceChildren();
  if (!doc.assets.length)
    gallery.append(
      node(
        "p",
        doc.status === "ready" ? "此文档未提取到图片。" : "等待图片提取。",
        "privacy-note",
      ),
    );
  for (const [index, asset] of doc.assets.entries()) {
    const link = node("a");
    link.href = asset.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const image = node("img");
    image.src = asset.url;
    image.alt = asset.original_path;
    image.loading = "lazy";
    image.addEventListener("error", () => {
      link.append(node("span", "图片加载失败，请检查公开域名。"));
    });
    const label = asset.kind === "table" ? `表格原图 · 第 ${asset.page_number} 页 ↗` : `打开图片 ${index + 1} ↗`;
    link.append(image, node("span", label));
    gallery.append(link);
  }
}
function recordDocument(doc) {
  const value = (key) => typeof doc.metadata[key] === "string" ? doc.metadata[key].trim() : "";
  const task = {
    document_id: doc.document_id, filename: doc.filename, title: value("title"),
    department: value("department"), document_type: value("type"),
    status: doc.status, index_status: doc.index_status, parsed: Boolean(doc.parser.name),
    delete_error: doc.delete_error, created_at: doc.created_at, updated_at: doc.updated_at,
    dataset_id: doc.dataset_id, index_chunk_size: doc.index_chunk_size,
    indexed_chunk_size: doc.index_details?.chunk_size ?? (doc.index_status === "indexed" ? 1200 : null),
    chunk_count: doc.index_details?.chunk_count, last_query_at: doc.last_query?.finished_at,
  };
  const index = state.documents.findIndex((item) => item.document_id === doc.document_id);
  if (index === -1) state.documents.unshift(task);
  else state.documents[index] = task;
  if (state.selectedId === doc.document_id) {
    state.detailRequest?.controller.abort();
    state.detailRequest = null;
    state.activeDocument = doc;
  }
  state.documentRevision += 1;
  renderDocuments();
  renderDetail();
}

async function refresh(replace = false) {
  if (state.listRequest && !replace) return;
  const previous = state.listRequest;
  const request = new AbortController();
  const revision = state.documentRevision;
  state.listRequest = request;
  previous?.abort();
  const timeout = setTimeout(() => request.abort(), 30000);
  const errorNote = $("#catalog-error");
  $("#refresh-button").disabled = true;
  try {
    const data = await api("/tasks", { signal: request.signal });
    if (state.listRequest !== request || revision !== state.documentRevision) return;
    state.documents = data.items;
    if (state.selectedId) {
      const task = data.items.find((item) => item.document_id === state.selectedId);
      if (!task) taskDialog.close();
      else if (task.updated_at !== selectedDocument()?.updated_at) loadDocument();
    }
    errorNote.hidden = true;
    $("#empty-catalog").textContent = "暂无任务。";
    renderDocuments();
    renderDetail();
  } catch (error) {
    if (state.listRequest !== request || revision !== state.documentRevision) return;
    if (error.status === 401) {
      state.documents = [];
      if (taskDialog.open) taskDialog.close();
      state.selectedId = null;
      $("#empty-catalog").textContent = "等待填写访问密钥";
      errorNote.hidden = true;
    } else {
      errorNote.textContent =
        error.name === "AbortError" ? "读取文档列表超时，请刷新重试。" : error.message;
      errorNote.hidden = false;
    }
    renderDocuments();
    renderDetail();
  } finally {
    clearTimeout(timeout);
    if (state.listRequest === request) {
      state.listRequest = null;
      $("#refresh-button").disabled = false;
    }
  }
}
$("#refresh-button").addEventListener("click", () => refresh());

const classificationDialog = $("#classification-dialog");
const classificationForm = $("#classification-form");
$("#edit-classification").addEventListener("click", () => {
  const doc = selectedDocument();
  if (!doc) return;
  const current = state.documents.find((task) => task.document_id === doc.document_id);
  classificationForm.elements.department.value = current?.department || "";
  classificationForm.elements.document_type.value = current?.document_type || "";
  $("#classification-error").hidden = true;
  classificationDialog.showModal();
});
$("#cancel-classification").addEventListener("click", () => classificationDialog.close());
classificationForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = state.selectedId;
  const submit = classificationForm.querySelector('button[type="submit"]');
  if (!id || submit.disabled) return;
  const note = $("#classification-error");
  submit.disabled = true;
  note.hidden = true;
  try {
    const doc = await api(`/documents/${id}/classification`, {
      method: "PATCH", body: JSON.stringify(Object.fromEntries(new FormData(classificationForm))),
    });
    recordDocument(doc);
    if (classificationDialog.open) classificationDialog.close();
  } catch (error) {
    note.textContent = error.message;
    note.hidden = false;
  } finally {
    submit.disabled = false;
  }
});

const deleteDialog = $("#delete-dialog");
$("#delete-task").addEventListener("click", () => {
  const doc = selectedDocument();
  if (!doc) return;
  $("#delete-target").textContent = doc.filename;
  deleteDialog.showModal();
});
$("#cancel-delete").addEventListener("click", () => deleteDialog.close());
deleteDialog.addEventListener("cancel", (event) => {
  if ($("#confirm-delete").disabled) event.preventDefault();
});
$("#confirm-delete").addEventListener("click", async () => {
  const id = state.selectedId;
  if (!id || state.pendingDeletes.has(id)) return;
  state.pendingDeletes.add(id);
  $("#confirm-delete").disabled = true;
  $("#cancel-delete").disabled = true;
  $("#confirm-delete").textContent = "正在删除…";
  try {
    await api(`/documents/${id}`, { method: "DELETE" });
    state.documents = state.documents.filter((task) => task.document_id !== id);
    state.documentRevision++;
    deleteDialog.close();
    taskDialog.close();
    $("#empty-catalog").textContent = "暂无任务。";
    renderDocuments();
    $("#new-task").focus();
    toast("任务已删除。");
  } catch (error) {
    deleteDialog.close();
    toast(error.message, true);
    await refresh(true);
  } finally {
    state.pendingDeletes.delete(id);
    $("#confirm-delete").disabled = false;
    $("#cancel-delete").disabled = false;
    $("#confirm-delete").textContent = "删除任务";
    renderDetail();
  }
});

$("#retry-button").addEventListener("click", async () => {
  const doc = selectedDocument();
  if (!doc || doc.status !== "failed") return;
  const button = $("#retry-button");
  button.disabled = true;
  try {
    recordDocument(await api(`/documents/${doc.document_id}/retry`, { method: "POST" }));
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
});
for (const [selector, artifact, extension] of [
  ["#download-source", "source", null],
  ["#download-parser", "parser-archive", "-mineru.zip"],
  ["#download-button", "markdown", ".md"],
]) {
  $(selector).addEventListener("click", async () => {
    const doc = selectedDocument();
    if (!doc) return;
    const button = $(selector);
    button.disabled = true;
    try {
      const blob = await api(`/documents/${doc.document_id}/${artifact}`, { asBlob: true });
      const url = URL.createObjectURL(blob);
      const link = node("a");
      link.href = url;
      link.download = extension === null ? doc.filename : doc.filename.replace(/\.pdf$/i, extension);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      toast(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
}
$("#published-markdown-button").addEventListener("click", async () => {
  const doc = selectedDocument();
  const button = $("#published-markdown-button");
  if (!doc?.markdown_object) return;
  button.disabled = true;
  try {
    const result = await api(`/documents/${doc.document_id}/published-markdown`);
    if (state.selectedId !== doc.document_id) return;
    const link = $("#published-markdown-link");
    link.href = result.url;
    link.dataset.documentId = doc.document_id;
    link.hidden = false;
    $("#published-markdown-expiry").textContent = `${result.expires_in / 60} 分钟有效`;
    $("#published-markdown-expiry").hidden = false;
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
});
async function indexDocument(doc, dataset, chunkSize, verify = false) {
  if (!dataset) throw new Error("请在「连接与配置」准备 Milvus 和向量模型。");
  state.pendingIndexes.add(doc.document_id);
  renderDocuments();
  renderDetail();
  try {
    const indexed = await api(`/documents/${doc.document_id}/index${verify ? "/refresh" : ""}`, {
      method: "POST",
      body: verify ? undefined : JSON.stringify({ dataset_id: dataset, chunk_size: chunkSize }),
    });
    recordDocument(indexed);
    return indexed;
  } finally {
    state.pendingIndexes.delete(doc.document_id);
    renderDocuments();
    renderDetail();
  }
}
$("#index-button").addEventListener("click", async () => {
  const doc = selectedDocument();
  if (!doc) return;
  try {
    await indexDocument(doc, doc.dataset_id || $("#document-dataset").value, null, doc.index_status === "indexed");
  } catch (error) {
    refresh();
    toast(error.message, true);
  }
});

function renderIntentSteps(output, result) {
  const steps = $("#intent-steps").content.cloneNode(true);
  const field = (key) => steps.querySelector(`[data-trace="${key}"]`);
  field("input").textContent = result.query;
  const modeled = result.analysis_source === "model";
  const manual = result.mode === "manual";
  field("preparation-heading").textContent = modeled ? "分析模型" : "预处理";
  field("decision-heading").textContent = modeled ? "意图分类" : manual ? "指定意图" : "规则判定";
  const prefix = field("prefix");
  prefix.textContent = result.removed_prefix ? `去掉「${result.removed_prefix.trim()}」` : "";
  prefix.hidden = !result.removed_prefix;
  field("normalized").textContent = modeled ? `${providerLabels[result.model_provider]} · ${result.model_name}` :
    result.normalized_query === result.query ? "沿用原问题" : result.normalized_query || "空文本";
  const fallback = field("fallback");
  fallback.textContent = result.fallback_reason ? `${result.fallback_reason} 已使用本地规则。` : "";
  fallback.hidden = !result.fallback_reason;
  const label = intentLabels[result.intent] || result.intent;
  const intentResult = field("result");
  intentResult.textContent =
    !modeled && !manual && result.intent === "lookup" ? `${label} · 默认` : label;
  intentResult.hidden = result.rule_checks.some((check) => check.match !== null);
  const checks = steps.querySelector(".intent-checks");
  checks.hidden = !result.rule_checks.length;
  for (const check of result.rule_checks) {
    const row = node("li", undefined, check.match === null ? "" : "matched");
    row.append(
      node("span", intentLabels[check.intent]),
      node("span", check.match === null ? "未命中" : `命中「${check.match}」`),
    );
    checks.append(row);
  }
  field("query").textContent =
    { skip: "跳过文档检索", keep: "沿用原问题", rewrite: result.retrieval_query }[
      result.retrieval_action
    ];
  const action = field("action");
  action.hidden = !result.removed_instruction;
  action.textContent = result.removed_instruction ? `去掉「${result.removed_instruction.trim()}」` : "";
  output.replaceChildren(steps);
}

function renderIntent(result) {
  $("#intent-mode").textContent = result.mode === "manual" ? "手动指定" :
    result.analysis_source === "model" ? "模型分析" : "本地规则";
  renderIntentSteps($("#intent-flow"), result);
  $("#intent-panel").hidden = false;
}

function renderEvidence(container, result) {
  container.replaceChildren();
  for (const item of result.evidence) {
    const card = node("article", undefined, "evidence-card");
    card.append(
      node(
        "h3",
        `[${item.citation_id}] ${item.title} · 相关度 ${item.score.toFixed(3)}${item.chunk_size ? ` · 分块 ${item.chunk_size} 字符` : ""}`,
      ),
      node("p", item.content),
    );
    container.append(card);
  }
}

function renderContext(result, finishedAt = null) {
  state.context = result;
  renderIntent(result.intent_trace);
  $("#context-preview").textContent = result.augmented_prompt;
  $("#context-preview").hidden = false;
  $("#context-title").hidden = false;
  $("#context-json").textContent = JSON.stringify(result, null, 2);
  $("#response-details").hidden = false;
  $("#copy-context").disabled = !result.augmented_prompt;
  stageNote("#query-note", result.missing_information.join(" ") ||
    (result.retrieval_query === null ? "本次意图跳过检索。" : ""));
  const filters = result.applied_filters;
  const parts = [];
  if (finishedAt) parts.push(new Date(finishedAt).toLocaleString("zh-CN"));
  if (filters.top_k !== undefined) parts.push(`Top K ${filters.top_k}`);
  if (filters.similarity_threshold !== undefined) parts.push(`最低相似度 ${filters.similarity_threshold}`);
  if (filters.max_context_chars !== undefined) parts.push(`上下文上限 ${filters.max_context_chars} 字符`);
  $("#context-settings").textContent = parts.join(" · ");
  $("#context-settings").hidden = !parts.length;
  $("#query-results").hidden = false;
  renderEvidence($("#evidence-list"), result);
}

function clearLabResults() {
  state.context = null;
  $("#copy-context").disabled = true;
  $("#context-settings").hidden = true;
  $("#context-title").hidden = true;
  $("#context-preview").hidden = true;
  $("#response-details").hidden = true;
  $("#evidence-list").replaceChildren();
  $("#intent-panel").hidden = true;
  $("#query-results").hidden = true;
  $("#intent-note").hidden = true;
  $("#query-note").hidden = true;
}

function labDocument() {
  return state.documents.find((doc) => doc.document_id === $("#query-document-select").value);
}

function labDataset(doc) {
  const datasets = state.status?.dataset_ids || [];
  const value = doc.dataset_id || $("#dataset-select").value || datasets[0];
  return datasets.includes(value) ? value : "";
}

function renderLabScope() {
  const dataset = $("#dataset-select").value;
  const select = $("#query-document-select");
  const documents = state.documents.filter((doc) => doc.status === "ready" &&
    (!dataset || !doc.dataset_id || doc.dataset_id === dataset));
  const key = JSON.stringify(documents.map(({ document_id, title, filename }) => [document_id, title, filename]));
  if (state.labScopeKey !== key) {
    const current = select.value;
    state.labScopeKey = key;
    select.replaceChildren(
      new Option("全部已索引文件", ""),
      ...documents.map((doc) => new Option(doc.title ? `${doc.title} · ${doc.filename}` : doc.filename, doc.document_id)),
    );
    select.value = documents.some((doc) => doc.document_id === current) ? current : "";
  }
  const doc = labDocument();
  const size = $("#lab-chunk-size");
  if (state.labDocumentId !== select.value) {
    state.labDocumentId = select.value;
    size.value = doc?.indexed_chunk_size ?? doc?.index_chunk_size ?? size.defaultValue;
    clearLabResults();
  }
  const indexing = doc && (doc.index_status === "indexing" || state.pendingIndexes.has(doc.document_id));
  const target = doc ? labDataset(doc) : "";
  const indexed = doc?.indexed_chunk_size;
  size.disabled = !doc || Boolean(indexing) || state.labRunning;
  const build = $("#lab-build-index");
  build.disabled = !target || state.pendingIndexes.size > 0 || Boolean(indexing) || state.labRunning;
  build.textContent = indexing ? "建立中…" : indexed ? "应用分块并重建" : "建立索引";
  $("#lab-index-state").textContent = !doc ? "选择文件后可设置分块大小。" :
    !target ? "请配置可用的检索数据集。" :
      indexing ? `${target} · 正在建立索引` :
        indexed ? `${target} · 上限 ${indexed} 字符${doc.chunk_count === null || doc.chunk_count === undefined ? "" : ` · ${doc.chunk_count} 个片段`}` :
          `${target} · 待索引`;
  const last = $("#last-query-button");
  last.hidden = !doc?.last_query_at;
  for (const control of [last, select, $("#dataset-select"), $("#intent-select"), $("#intent-button"), $("#query-button")])
    control.disabled = state.labRunning;
}

$("#dataset-select").addEventListener("change", () => {
  clearLabResults();
  renderLabScope();
});
$("#query-document-select").addEventListener("change", renderLabScope);
$("#lab-build-index").addEventListener("click", async () => {
  const doc = labDocument();
  const size = $("#lab-chunk-size");
  if (!doc || !size.reportValidity()) return;
  $("#intent-note").hidden = true;
  try {
    await indexDocument(doc, labDataset(doc), size.valueAsNumber);
    stageNote("#intent-note", "分块索引已就绪。");
  } catch (error) {
    stageNote("#intent-note", error.message, true);
    refresh();
  }
});

async function runLab(action, run) {
  if (state.labRunning) return;
  state.labRunning = true;
  renderLabScope();
  clearLabResults();
  const label = action.button.textContent;
  action.button.textContent = action.runningText;
  try {
    await run();
  } catch (error) {
    if (error.intentTrace) renderIntent(error.intentTrace);
    stageNote("#intent-note", error.message, true);
  } finally {
    action.button.textContent = label;
    state.labRunning = false;
    renderLabScope();
  }
}

async function analyzeQuery(retrieve) {
  const query = $("#query-input").value.trim();
  if (!query) {
    stageNote("#intent-note", "请输入检索问题。", true);
    $("#query-input").focus();
    return;
  }
  const intent = $("#intent-select").value;
  const doc = labDocument();
  const scoped = doc && intent !== "small_talk";
  if (retrieve && scoped && !doc.indexed_chunk_size) {
    stageNote("#intent-note", "请先为所选文件建立索引。", true);
    return;
  }
  if (retrieve && scoped && doc.indexed_chunk_size !== $("#lab-chunk-size").valueAsNumber) {
    stageNote("#intent-note", "请先应用分块参数并重建索引。", true);
    return;
  }
  const body = { query, intent };
  if (retrieve) {
    body.top_k = $("#top-k").valueAsNumber;
    body.similarity_threshold = $("#similarity-threshold").valueAsNumber;
    body.max_context_chars = $("#max-context-chars").valueAsNumber;
  }
  const dataset = $("#dataset-select").value;
  await runLab({
    button: $(retrieve ? "#query-button" : "#intent-button"),
    runningText: retrieve ? "正在检索…" : "正在识别…",
  }, async () => {
    const post = (path, data) => api(path, { method: "POST", body: JSON.stringify(data) });
    if (!retrieve) {
      renderIntent(await post("/intent", body));
    } else if (scoped) {
      const completed = await post(`/documents/${doc.document_id}/query`, body);
      doc.last_query_at = completed.finished_at;
      renderContext(completed.result);
      refresh(true);
    } else {
      renderContext(await post("/context", { ...body, dataset_ids: dataset ? [dataset] : [] }));
    }
  });
}

$("#intent-button").addEventListener("click", () => analyzeQuery(false));
$("#query-form").addEventListener("submit", (event) => {
  event.preventDefault();
  analyzeQuery(true);
});
$("#last-query-button").addEventListener("click", () => {
  const doc = labDocument();
  if (!doc) return;
  runLab({ button: $("#last-query-button"), runningText: "正在读取…" }, async () => {
    const completed = await api(`/documents/${doc.document_id}/query`);
    renderContext(completed.result, completed.finished_at);
  });
});
async function copyPrompt(prompt, preview) {
  try {
    await navigator.clipboard.writeText(prompt);
    toast("已复制提示词。");
  } catch {
    preview.focus();
    toast("请选中提示词后复制。", true);
  }
}
$("#copy-context").addEventListener("click", () => {
  if (state.context?.augmented_prompt)
    copyPrompt(state.context.augmented_prompt, $("#context-preview"));
});

const serviceConfigs = [
  {
    id: "mineru",
    name: "MinerU",
    summary: (cfg) => cfg.mineru_mode === "cli" ? `${cfg.mineru_protocol === "3.1" ? cfg.mineru_version : "4.1"} · CLI` : cfg.mineru_base_url,
    fields: [
      ["mineru_version", "安装版本（3.1.x）", "text", "managed"],
      ["mineru_mode", "连接方式", [["http", "HTTP API"], ["cli", "CLI"]]],
      ["mineru_protocol", "接口协议", ["3.1", "4.1"]],
      ["mineru_base_url", "API 地址"],
      ["mineru_command", "CLI 路径"],
      ["mineru_tier", "4.1 解析档位", ["flash", "basic", "standard", "advanced"]],
      ["mineru_api_key", "访问密钥", "password"],
      ["mineru_parse_method", "PDF 处理模式", [["auto", "自动识别"], ["txt", "提取文字"], ["ocr", "强制 OCR"]], true],
      ["mineru_language", "OCR 语言", [
        ["ch", "简体中文"], ["ch_server", "简体中文（服务端）"], ["ch_lite", "简体中文（轻量）"],
        ["en", "英语"], ["chinese_cht", "繁体中文"], ["japan", "日语"], ["korean", "韩语"],
        ["latin", "拉丁字母"], ["arabic", "阿拉伯语"], ["cyrillic", "西里尔字母"], ["east_slavic", "东斯拉夫语"],
        ["ta", "泰米尔语"], ["te", "泰卢固语"], ["ka", "卡纳达语"], ["th", "泰语"],
        ["el", "希腊语"], ["devanagari", "天城文"],
      ], true],
      ["parse_timeout_seconds", "超时（秒）", "number", true],
    ],
  },
  {
    id: "minio",
    name: "MinIO",
    summary: (cfg) => cfg.storage_backend === "minio" ? cfg.minio_endpoint : "本地存储",
    fields: [
      ["minio_version", "安装版本（RELEASE 标签）", "text", "managed"],
      ["storage_backend", "文档存储", ["minio", "local"]],
      ["minio_endpoint", "S3 地址（主机:端口）"],
      ["minio_secure", "S3 协议", [false, true]],
      ["minio_access_key", "Access Key", "password"],
      ["minio_secret_key", "Secret Key", "password"],
      ["minio_bucket", "图片桶"],
      ["minio_public_base_url", "浏览器图片桶 URL"],
      ["minio_markdown_bucket", "私有 Markdown 桶"],
      ["minio_region", "S3 区域"],
    ],
  },
  {
    id: "milvus",
    name: "Milvus",
    summary: (cfg) => cfg.milvus_uri,
    fields: [
      ["milvus_version", "安装版本（v2.6.x）", "text", "managed"],
      ["milvus_uri", "服务地址"],
      ["milvus_token", "访问令牌", "password"],
      ["milvus_collection", "集合", "text", true],
      ["milvus_dataset_ids", "检索数据集 ID（逗号分隔）", "text", true],
    ],
  },
  {
    id: "embeddings",
    name: "向量模型",
    summary: (cfg) => `${cfg.embedding_model || "待设置模型"} · ${cfg.embedding_base_url}`,
    fields: [
      ["ollama_version", "Ollama 安装版本", "text", "managed"],
      ["ollama_model", "本机模型", "text", "managed"],
      ["ollama_dimension", "本机向量维度", "number", "managed"],
      ["embedding_base_url", "OpenAI 兼容地址（含 /v1）"],
      ["embedding_model", "模型名称"],
      ["embedding_dimension", "向量维度", "number"],
      ["embedding_api_key", "访问密钥", "password"],
    ],
  },
];

const serviceCards = new Map();
let connections;
let savingServices = false;
let testingIntent = false;

function connectionNotice(message, error = false) {
  const note = $("#connection-notice");
  note.textContent = message;
  note.className = `notice${error ? " error" : ""}`;
  note.hidden = !message;
}

function syncServiceButtons() {
  const testing = [...serviceCards.values()].some((card) => card.testing);
  const busy = savingServices || testing || testingIntent;
  $("#prepare-all-services").disabled = busy;
  $("#prepare-local-services").disabled = busy;
  $("#save-intent-settings").disabled = busy;
  $("#test-intent-settings").disabled = busy;
  for (const card of serviceCards.values()) {
    card.save.disabled = busy;
    card.button.disabled = savingServices || testingIntent || card.testing;
  }
}

function configureCard(service, fields, mode, settings) {
  const managed = mode.value === "managed";
  const alreadyManaged = settings?.effective.managed.includes(service.id);
  const values = managed && alreadyManaged ? settings?.effective : settings?.options;
  if (values) {
    for (const [name, field] of fields) {
      field.value = field.type === "password" ? "" : values[name] ?? "";
      if (name === "milvus_collection" && managed && settings.milvus_collection_automatic) field.value = "";
    }
  }
  const protocol = managed ? "3.1" : fields.get("mineru_protocol")?.value;
  const mineruMode = fields.get("mineru_mode")?.value;
  for (const [name, , , availability] of service.fields) {
    const field = fields.get(name);
    field.disabled = (managed && !availability) || (!managed && availability === "managed") ||
      (name === "mineru_tier" && protocol !== "4.1") ||
      (["mineru_parse_method", "mineru_language"].includes(name) && protocol !== "3.1") ||
      (["mineru_base_url", "mineru_api_key"].includes(name) && mineruMode === "cli") ||
      (name === "mineru_command" && mineruMode !== "cli");
    field.parentElement.hidden = field.disabled;
  }
}

function updateIntentFields() {
  const provider = $("#intent-provider").value;
  const hosted = provider !== "rules";
  $("#intent-model-label").hidden = !hosted;
  $("#intent-api-key-label").hidden = !hosted;
  const model = $("#intent-model");
  model.required = hosted;
  model.disabled = !hosted;
  model.value = connections?.options[`${provider}_model`] ?? "";
  $("#intent-api-key").value = "";
  $("#test-intent-settings").hidden = !hosted || provider !== connections?.effective.intent_provider;
}

function renderIntentConfiguration() {
  const provider = connections?.effective.intent_provider || "rules";
  $("#intent-settings-form").hidden = !connections?.editable;
  $("#intent-provider").value = provider;
  $("#intent-provider-status").textContent = provider === "rules" ? providerLabels.rules :
    `${providerLabels[provider]} · ${connections.effective[`${provider}_model`]}`;
  $("#intent-service-note").hidden = true;
  updateIntentFields();
}

$("#intent-provider").addEventListener("change", updateIntentFields);
$("#intent-settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!connections?.editable || savingServices || testingIntent) return;
  const provider = $("#intent-provider").value;
  const changes = { intent_provider: provider };
  if (provider !== "rules") {
    changes[`${provider}_model`] = $("#intent-model").value.trim();
    const key = $("#intent-api-key").value.trim();
    if (key) changes[`${provider}_api_key`] = key;
  }
  await saveServices(changes);
});
$("#test-intent-settings").addEventListener("click", async () => {
  if (!connections?.editable || testingIntent) return;
  testingIntent = true;
  syncServiceButtons();
  const note = $("#intent-service-note");
  note.hidden = false;
  note.className = "notice";
  note.textContent = "正在验证模型…";
  try {
    const result = await api("/intent/check", { method: "POST" });
    note.textContent = `${result.model_name} 已返回意图 · ${intentLabels[result.intent]}`;
  } catch (error) {
    note.className = "notice error";
    note.textContent = error.message;
  } finally {
    testingIntent = false;
    syncServiceButtons();
  }
});

function renderServiceState(card, state) {
  const status = state?.status || "idle";
  card.badge.className = `badge ${status === "working" ? "parsing" : status}`;
  card.badge.textContent = {
    idle: "待启动或检查", working: "准备中", ready: "已就绪", failed: "失败",
  }[status];
  card.note.textContent = state?.detail || "";
  card.note.className = status === "failed" ? "notice error" : "service-config service-note";
  card.note.hidden = !card.note.textContent;
}

async function saveServices(changes) {
  savingServices = true;
  syncServiceButtons();
  try {
    connections = await api("/services", { method: "PUT", body: JSON.stringify(changes) });
    renderServiceConfiguration();
    await loadStatus();
    connectionNotice("服务配置已保存。");
    return true;
  } catch (error) {
    connectionNotice(error.message, true);
    return false;
  } finally {
    savingServices = false;
    syncServiceButtons();
  }
}

function renderServiceConfiguration() {
  const managedServices = connections?.effective.managed ?? [];
  $("#prepare-local-services").hidden =
    !connections?.editable || managedServices.length === serviceConfigs.length;
  const runtime = $("#runtime-location");
  runtime.hidden = !managedServices.length;
  runtime.textContent = managedServices.length ? `组件目录 ${connections.runtime_dir}` : "";
  for (const card of serviceCards.values()) {
    const { service, config, details, mode, fields } = card;
    details.hidden = !connections?.editable;
    if (!connections) {
      config.textContent = "";
      continue;
    }
    const managed = managedServices.includes(service.id);
    mode.value = managed ? "managed" : "external";
    const values = connections.effective;
    const version = { minio: values.minio_version, milvus: values.milvus_version, embeddings: values.ollama_version }[service.id];
    config.textContent = [managed ? "本机托管" : "已有配置", managed ? version : "", service.summary(values)].filter(Boolean).join(" · ");
    configureCard(service, fields, mode, connections);
    renderServiceState(card, connections.services[service.id]);
  }
  renderIntentConfiguration();
}

async function loadServiceConfiguration() {
  try {
    connections = await api("/services", { signal: AbortSignal.timeout(10000) });
    connectionNotice("");
  } catch (error) {
    connections = undefined;
    connectionNotice(error.message, true);
  }
  renderServiceConfiguration();
}

async function refreshServiceProgress() {
  try {
    const { services } = await api("/services", { signal: AbortSignal.timeout(5000) });
    for (const [id, card] of serviceCards) {
      if (!card.testing || services[id]?.status === "working")
        renderServiceState(card, services[id]);
    }
  } catch {
    // The test request reports errors separately.
  }
}

function buildServiceCards() {
  const list = $("#service-list");
  const runAll = $("#prepare-all-services");
  for (const service of serviceConfigs) {
    const card = node("article", undefined, "card service-card");
    card.dataset.service = service.id;
    const heading = node("div", undefined, "card-title");
    const badge = node("span", "待启动或检查", "badge");
    badge.setAttribute("role", "status");
    heading.append(node("h3", service.name), badge);
    const config = node("p", "", "service-config");
    config.id = `service-${service.id}-config`;
    const actions = node("div", undefined, "service-actions");
    const button = node("button", "准备并检查", "button secondary");
    button.type = "button";
    button.setAttribute("aria-label", `准备并检查 ${service.name}`);
    actions.append(button);
    const note = node("p", "", "service-config service-note");
    note.hidden = true;
    note.setAttribute("aria-live", "polite");
    const details = node("details", undefined, "service-settings");
    details.hidden = true;
    details.append(node("summary", "配置"));
    const form = node("form", undefined, "service-form");
    const modeLabel = node("label", "服务来源");
    const mode = node("select");
    mode.add(new Option("本机托管", "managed"));
    mode.add(new Option("已有服务", "external"));
    modeLabel.append(mode);
    form.append(modeLabel);
    const fields = new Map();
    for (const [name, title, type = "text"] of service.fields) {
      const label = node("label", title);
      const field = node(Array.isArray(type) ? "select" : "input");
      if (Array.isArray(type)) {
        for (const value of type) {
          const [id, label] = Array.isArray(value) ? value : [value, typeof value === "boolean" ? (value ? "HTTPS" : "HTTP") : value];
          field.add(new Option(label, id));
        }
      } else {
        field.type = type;
        if (type === "password") {
          field.placeholder = "留空保留已保存值";
          field.autocomplete = "new-password";
        }
        if (type === "number") {
          field.min = name === "parse_timeout_seconds" ? 5 : 2;
          field.max = name === "parse_timeout_seconds" ? 7200 : 32768;
          field.required = true;
        }
        if (name === "milvus_collection") field.placeholder = "留空使用默认集合";
      }
      fields.set(name, field);
      label.append(field);
      form.append(label);
    }
    const save = node("button", "保存配置", "button secondary");
    save.type = "submit";
    form.append(save);
    details.append(form);
    card.append(heading, config, actions, note, details);
    list.append(card);
    const controls = { service, config, button, badge, note, save, details, fields, mode, testing: false };
    serviceCards.set(service.id, controls);
    mode.addEventListener("change", () => configureCard(service, fields, mode, connections));
    fields.get("mineru_protocol")?.addEventListener("change", () => configureCard(service, fields, mode));
    fields.get("mineru_mode")?.addEventListener("change", () => configureCard(service, fields, mode));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (savingServices || !connections?.editable) return;
      const managed = new Set(connections.effective.managed);
      if (mode.value === "managed") managed.add(service.id);
      else managed.delete(service.id);
      const changes = { managed: [...managed] };
      for (const [name, field] of fields) {
        if (field.disabled || (field.type === "password" && !field.value)) continue;
        changes[name] = field.type === "number" ? Number(field.value) :
          name === "minio_secure" ? field.value === "true" : field.value.trim();
      }
      saveServices(changes);
    });

    button.addEventListener("click", async () => {
      controls.testing = true;
      syncServiceButtons();
      renderServiceState(controls, { status: "working", detail: "正在准备服务" });
      try {
        const result = await api(`/services/${service.id}/prepare`, { method: "POST" });
        renderServiceState(controls, result);
      } catch (error) {
        renderServiceState(controls, { status: "failed", detail: error.message });
      } finally {
        controls.testing = false;
        syncServiceButtons();
      }
    });
  }
  runAll.addEventListener("click", () => {
    for (const { button } of serviceCards.values()) button.click();
  });
  $("#prepare-local-services").addEventListener("click", async () => {
    if (await saveServices({ managed: serviceConfigs.map(({ id }) => id) })) {
      runAll.click();
    }
  });
}

async function loadStatus() {
  const key = apiKey;
  try {
    const status = await api("/status", { signal: AbortSignal.timeout(15000) });
    if (key !== apiKey) return;
    state.status = status;
    $("#workspace-notice").hidden = true;
    $("#upload-limit").textContent = `${status.max_upload_mb} MB 上限`;
    const select = $("#dataset-select");
    const lastDataset = select.value;
    select.replaceChildren(new Option("全部", ""));
    for (const id of status.dataset_ids) select.add(new Option(id, id));
    select.value = status.dataset_ids.includes(lastDataset) ? lastDataset : "";
    renderDetail();
    renderLabScope();
  } catch (error) {
    if (key !== apiKey) return;
    state.status = null;
    renderDetail();
    renderLabScope();
    const needsKey = error.status === 401;
    $("#workspace-message").textContent = needsKey
      ? "填写访问密钥后可上传文档和运行检索。"
      : error.name === "TimeoutError"
        ? "读取工作台配置超时，请检查服务连接。"
        : error.message;
    $("#open-access-settings").hidden = !needsKey;
    $("#workspace-notice").hidden = false;
  }
}
$("#open-access-settings").addEventListener("click", () => {
  view("settings");
  $("#auth-settings").open = true;
  $("#api-key").focus();
});
$("#save-key").addEventListener("click", async () => {
  const button = $("#save-key");
  button.disabled = true;
  const nextKey = $("#api-key").value.trim();
  if (apiKey !== nextKey) {
    apiKey = nextKey;
    state.documentRevision += 1;
    state.documents = [];
    if (taskDialog.open) taskDialog.close();
    state.activeDocument = null;
    state.renderedDocument = null;
    state.parserOutput = null;
    state.chunkOutput = null;
    state.status = null;
    state.selectedId = null;
    clearLabResults();
    for (const id of ["#evidence-list", "#context-preview", "#context-json",
      "#parser-preview", "#published-preview", "#index-chunk-list", "#asset-gallery"])
      $(id).replaceChildren();
    $("#empty-catalog").textContent = "正在读取任务…";
    renderDocuments();
    renderDetail();
  }
  try {
    sessionStorage.setItem("mpr-api-key", apiKey);
  } catch {
    // The current page already holds the key.
  }
  try {
    await Promise.all([loadStatus(), loadServiceConfiguration(), refresh(true)]);
  } finally {
    button.disabled = false;
  }
});
async function start() {
  buildServiceCards();
  await Promise.all([loadStatus(), loadServiceConfiguration(), refresh()]);
}
start();
setInterval(() => {
  if (document.hidden) return;
  if (!$("#view-settings").hidden && connections) refreshServiceProgress();
  if (
    state.pendingDeletes.size || state.pendingIndexes.size || state.documents.some((d) =>
      ["queued", "parsing", "publishing"].includes(d.status) || d.index_status === "indexing",
    )
  )
    refresh();
}, 2500);
