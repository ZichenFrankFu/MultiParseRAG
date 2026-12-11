"use strict";
const $ = (selector) => document.querySelector(selector);
const paperCaseButton = $("#paper-case-button");
const paperDocumentButton = $("#paper-document-button");
const completedExampleId = "completed-example";
const examplesPath = "/static/examples/";
const state = {
  documents: [],
  completedExample: null,
  selectedId: null,
  file: null,
  status: null,
  context: null,
  queryDocumentId: null,
  timer: null,
  uploading: false,
  listRequest: null,
  documentRevision: 0,
  renderedDocument: null,
  pendingIndexes: new Set(),
};
const statuses = {
  queued: "排队中",
  parsing: "解析中",
  publishing: "发布图片",
  ready: "解析完成",
  failed: "处理失败",
};
const intentLabels = {
  lookup: "查找事实",
  summarize: "总结资料",
  compare: "对比资料",
  how_to: "查询步骤",
  small_talk: "闲聊",
};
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
    let detail;
    try {
      detail = (await response.json()).detail;
    } catch {
      detail = null;
    }
    const error = new Error(
      typeof detail === "string" ? detail : `请求失败（${response.status}）`,
    );
    error.status = response.status;
    throw error;
  }
  const result = await (options.asBlob ? response.blob() : response.json());
  if (key !== apiKey) throw new Error("访问密钥已切换，请重试。");
  return result;
}
function view(name) {
  for (const section of document.querySelectorAll(".page-view"))
    section.hidden = section.id !== `view-${name}`;
  for (const button of document.querySelectorAll("[data-view]")) {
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
  if (error) {
    $("#file-input").value = "";
    toast(error, true);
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
$("#upload-button").addEventListener("click", async () => {
  const file = state.file;
  if (!file || state.uploading) return;
  state.uploading = true;
  renderUpload();
  try {
    const metadata = JSON.parse($("#metadata-input").value);
    if (!metadata || Array.isArray(metadata) || typeof metadata !== "object")
      throw new Error("元数据需要填写 JSON 对象。");
    const form = new FormData();
    form.append("file", file);
    form.append("metadata", JSON.stringify(metadata));
    const doc = await api("/documents", { method: "POST", body: form });
    state.selectedId = doc.document_id;
    state.file = null;
    $("#file-input").value = "";
    recordDocument(doc);
    toast("已接收文档，正在处理。");
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.uploading = false;
    renderUpload();
  }
});
function taskRow(id) {
  const row = node("button", undefined, "document-row");
  row.type = "button";
  row.dataset.documentId = id;
  const info = node("div", undefined, "doc-info");
  info.append(node("strong"), node("small"), node("span", undefined, "badge"));
  row.append(info);
  row.addEventListener("click", (event) => {
    state.selectedId = id;
    renderDocuments();
    renderDetail();
    if (event.detail && window.matchMedia("(max-width: 760px)").matches)
      $("#task-detail").scrollIntoView({ block: "start" });
  });
  return row;
}

function renderDocuments() {
  const docs = state.documents;
  $("#stat-total").textContent = docs.length;
  $("#stat-ready").textContent = docs.filter(
    (d) => d.status === "ready",
  ).length;
  $("#stat-assets").textContent = docs.reduce(
    (sum, d) => sum + d.assets.length,
    0,
  );
  $("#stat-indexed").textContent = docs.filter(
    (d) => d.index_status === "indexed",
  ).length;
  const list = $("#document-list");
  const empty = $("#empty-catalog");
  const items = docs.map((doc) => ({
    id: doc.document_id,
    title: doc.filename,
    description: new Date(doc.created_at).toLocaleDateString("zh-CN"),
    status: doc.status,
    label: statuses[doc.status],
  }));
  if (state.completedExample) {
    items.unshift({
      id: completedExampleId,
      title: state.completedExample.title,
      description: "内置用例",
      status: "ready",
      label: "已完成",
    });
  }
  empty.hidden = items.length > 0 || !$("#catalog-error").hidden;
  const rows = new Map(
    [...list.querySelectorAll(".document-row")].map((row) => [row.dataset.documentId, row]),
  );
  const focused = document.activeElement?.dataset.documentId;
  let focusTarget;
  let next = empty.nextElementSibling;
  for (const item of items) {
    const row = rows.get(item.id) || taskRow(item.id);
    rows.delete(item.id);
    const selected = state.selectedId === item.id;
    row.classList.toggle("selected", selected);
    row.setAttribute("aria-pressed", String(selected));
    row.title = item.title;
    row.querySelector("strong").textContent = item.title;
    row.querySelector("small").textContent = item.description;
    const badge = row.querySelector(".badge");
    badge.className = `badge ${item.status}`;
    badge.textContent = item.label;
    if (row !== next) list.insertBefore(row, next);
    next = row.nextElementSibling;
    if (focused === item.id) focusTarget = row;
  }
  for (const stale of rows.values()) stale.remove();
  if (focusTarget && document.activeElement !== focusTarget)
    focusTarget.focus({ preventScroll: true });
}

function selectedDocument() {
  return state.documents.find((doc) => doc.document_id === state.selectedId);
}

function renderDetail() {
  const showingExample = state.completedExample && state.selectedId === completedExampleId;
  $("#completed-example").hidden = !showingExample;
  const doc = selectedDocument();
  $("#document-detail").hidden = !doc;
  $("#empty-detail").hidden = Boolean(showingExample || doc);
  if (!doc) return;
  const indexing = state.pendingIndexes.has(doc.document_id);
  $("#detail-title").textContent = doc.filename;
  $("#download-button").disabled = doc.status !== "ready";
  $("#retry-button").hidden = doc.status !== "failed";
  paperDocumentButton.hidden = doc.status !== "ready" || !isPaperCase(doc);
  $("#index-button").disabled =
    doc.status !== "ready" ||
    !state.status?.milvus_configured ||
    !state.status?.embedding_configured ||
    indexing ||
    ["uploading", "indexing", "indexed", "unknown"].includes(doc.index_status);
  $("#index-button").textContent =
    doc.index_status === "indexed"
      ? "索引已完成"
      : indexing || doc.index_status === "indexing"
        ? "索引处理中"
        : "提交索引";
  $("#index-refresh-button").hidden = doc.index_provider !== "milvus";
  const message = doc.error || doc.index_error;
  $("#detail-message").hidden = !message;
  $("#detail-message").textContent = message || "";
  const previous = state.renderedDocument;
  if (
    previous?.document_id === doc.document_id &&
    previous.updated_at === doc.updated_at &&
    previous.status === doc.status
  ) return;
  state.renderedDocument = doc;
  $("#markdown-preview").textContent = doc.markdown || statuses[doc.status];
  if ($("#document-manifest").open)
    $("#manifest-preview").textContent = JSON.stringify(doc, null, 2);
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
  for (const asset of doc.assets) {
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
    link.append(image, node("span", `${asset.original_path} ↗`));
    gallery.append(link);
  }
}
$("#document-manifest").addEventListener("toggle", (event) => {
  const doc = selectedDocument();
  if (event.target.open && doc)
    $("#manifest-preview").textContent = JSON.stringify(doc, null, 2);
});

function recordDocument(doc) {
  const index = state.documents.findIndex((item) => item.document_id === doc.document_id);
  if (index === -1) state.documents.unshift(doc);
  else state.documents[index] = doc;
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
    const data = await api("/documents", { signal: request.signal });
    if (state.listRequest !== request || revision !== state.documentRevision) return;
    state.documents = data.items;
    if (state.selectedId && state.selectedId !== completedExampleId && !selectedDocument())
      state.selectedId = state.completedExample ? completedExampleId : null;
    errorNote.hidden = true;
    $("#empty-catalog").textContent = "暂无文档";
    renderDocuments();
    renderDetail();
  } catch (error) {
    if (state.listRequest !== request || revision !== state.documentRevision) return;
    if (error.status === 401) {
      state.documents = [];
      if (state.selectedId !== completedExampleId) state.selectedId = null;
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
$("#download-button").addEventListener("click", async () => {
  const doc = selectedDocument();
  if (!doc || doc.status !== "ready") return;
  try {
    const blob = await api(`/documents/${doc.document_id}/markdown`, {
      asBlob: true,
    });
    const link = node("a");
    link.href = URL.createObjectURL(blob);
    link.download = doc.filename.replace(/\.pdf$/i, ".md");
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } catch (error) {
    toast(error.message, true);
  }
});
$("#index-button").addEventListener("click", async () => {
  const doc = selectedDocument();
  if (!doc || state.pendingIndexes.has(doc.document_id)) return;
  const datasets = state.status?.dataset_ids || [];
  const dataset = datasets.includes(doc.dataset_id)
    ? doc.dataset_id
    : $("#dataset-select").value || datasets[0];
  if (!dataset) return toast("请先配置 Milvus 知识库。", true);
  state.pendingIndexes.add(doc.document_id);
  renderDetail();
  try {
    const indexed = await api(`/documents/${doc.document_id}/index`, {
      method: "POST",
      body: JSON.stringify({ dataset_id: dataset }),
    });
    recordDocument(indexed);
    if (indexed.index_status === "indexed") toast("Milvus 索引已完成。");
    else if (indexed.index_error) toast(indexed.index_error, true);
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.pendingIndexes.delete(doc.document_id);
    renderDetail();
  }
});
$("#index-refresh-button").addEventListener("click", async () => {
  const doc = selectedDocument();
  if (!doc) return;
  try {
    recordDocument(await api(`/documents/${doc.document_id}/index/refresh`, {
      method: "POST",
    }));
  } catch (error) {
    toast(error.message, true);
  }
});
function isPaperCase(doc) {
  return doc.filename.toLowerCase() === paperCaseButton.dataset.filename;
}

function selectQueryDocument(doc) {
  state.queryDocumentId = doc?.document_id ?? null;
  $("#query-scope").hidden = !doc;
  $("#query-document").textContent = doc?.filename ?? "";
  if (doc?.dataset_id) $("#dataset-select").value = doc.dataset_id;
}

function openPaperCase(doc) {
  selectQueryDocument(doc);
  $("#query-input").value = paperCaseButton.dataset.intentQuery;
  $("#intent-select").value = "auto";
  view("retrieval");
  analyzeQuery(false);
}

function renderIntentSteps(output, result) {
  const steps = $("#intent-steps").content.cloneNode(true);
  const field = (key) => steps.querySelector(`[data-trace="${key}"]`);
  field("input").textContent = result.query;
  const prefix = field("prefix");
  prefix.textContent = result.removed_prefix ? `去掉「${result.removed_prefix.trim()}」` : "";
  prefix.hidden = !result.removed_prefix;
  field("normalized").textContent =
    result.normalized_query === result.query ? "沿用原问题" : result.normalized_query || "空文本";
  const label = intentLabels[result.intent] || result.intent;
  const intentResult = field("result");
  intentResult.textContent =
    result.mode === "auto" && result.intent === "lookup" ? `${label} · 默认` : label;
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
  $("#intent-mode").textContent = result.mode === "auto" ? "自动识别" : "手动指定";
  renderIntentSteps($("#intent-flow"), result);
  $("#intent-panel").hidden = false;
}

async function loadCompletedExample() {
  try {
    const response = await fetch(`${examplesPath}completed-demo.json`);
    if (!response.ok) throw new Error("演示记录请求失败");
    const example = await response.json();
    const parser = example.mineru;
    const storage = example.minio;
    $("#completed-title").textContent = example.title;
    $("#completed-pdf").href = examplesPath + example.pdf;
    $("#completed-parser").textContent =
      `${parser.pages} 页 · ${parser.mode.toUpperCase()} · ${parser.tier} · ${parser.version}`;
    $("#completed-markdown").textContent = parser.markdown;
    $("#completed-storage-status").textContent =
      `${storage.backend} · 上传成功 · 匿名读取 HTTP ${storage.read_status}`;
    $("#completed-image-link").href = examplesPath + storage.image;
    $("#completed-image").src = examplesPath + storage.image;
    $("#completed-bucket").textContent = storage.bucket;
    $("#completed-object-key").textContent = storage.object_key;
    renderIntentSteps($("#completed-intent-flow"), example.intent);
    state.completedExample = example;
    state.selectedId ??= completedExampleId;
    renderDocuments();
    renderDetail();
  } catch {
    toast("内置用例加载失败。", true);
  }
}

function renderContext(result) {
  state.context = result;
  $("#context-preview").textContent = result.context_text;
  $("#context-json").textContent = JSON.stringify(result, null, 2);
  $("#response-details").hidden = false;
  $("#copy-context").disabled = !result.context_text;
  $("#query-note").textContent = result.missing_information.join(" ");
  $("#query-note").hidden = !result.missing_information.length;
  $("#query-results").hidden = result.retrieval_query === null;
  for (const item of result.evidence) {
    const card = node("article", undefined, "evidence-card");
    card.append(
      node(
        "h3",
        `[${item.citation_id}] ${item.title} · 相关度 ${item.score.toFixed(3)}`,
      ),
      node("p", item.content),
    );
    $("#evidence-list").append(card);
  }
}

async function analyzeQuery(retrieve) {
  const query = $("#query-input").value.trim();
  if (!query) return toast("请输入检索问题。", true);
  const intent = $("#intent-select").value;
  const dataset = $("#dataset-select").value;
  const documentId = state.queryDocumentId;
  const topK = Number($("#top-k").value);
  const intentButton = $("#intent-button");
  const queryButton = $("#query-button");
  const intentNote = $("#intent-note");
  const queryNote = $("#query-note");
  const controls = [intentButton, queryButton, paperCaseButton, paperDocumentButton];
  for (const control of controls)
    control.disabled = true;
  (retrieve ? queryButton : intentButton).textContent =
    retrieve ? "正在检索…" : "正在识别…";
  state.context = null;
  $("#copy-context").disabled = true;
  $("#context-preview").hidden = true;
  $("#response-details").hidden = true;
  $("#evidence-list").replaceChildren();
  $("#intent-panel").hidden = true;
  $("#query-results").hidden = true;
  intentNote.hidden = true;
  queryNote.hidden = true;
  queryNote.className = "notice";
  let errorNote = intentNote;
  try {
    const preview = await api("/intent", {
      method: "POST",
      body: JSON.stringify({ query, intent }),
    });
    renderIntent(preview);
    if (!retrieve) return;
    errorNote = queryNote;
    const document = state.documents.find((doc) => doc.document_id === documentId);
    if (preview.retrieval_query !== null && documentId && document?.index_status !== "indexed")
      throw new Error("请先为这份论文提交索引。");
    const result = await api("/context", {
      method: "POST",
      body: JSON.stringify({
        query,
        intent,
        dataset_ids: dataset ? [dataset] : [],
        document_ids: documentId ? [documentId] : [],
        top_k: topK,
      }),
    });
    renderContext(result);
  } catch (error) {
    errorNote.className = "notice error";
    errorNote.textContent = error.message;
    errorNote.hidden = false;
    if (errorNote === queryNote) $("#query-results").hidden = false;
  } finally {
    for (const control of controls)
      control.disabled = false;
    intentButton.textContent = "识别意图";
    queryButton.textContent = "检索";
  }
}

$("#intent-button").addEventListener("click", () => analyzeQuery(false));
$("#query-button").addEventListener("click", () => analyzeQuery(true));
$("#clear-query-scope").addEventListener("click", () => selectQueryDocument(null));
paperCaseButton.addEventListener("click", () =>
  openPaperCase(state.documents.find((doc) => doc.status === "ready" && isPaperCase(doc))),
);
paperDocumentButton.addEventListener("click", () =>
  openPaperCase(state.documents.find((doc) => doc.document_id === state.selectedId)),
);

$("#copy-context").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(state.context.context_text);
    toast("上下文已复制。");
  } catch {
    const preview = $("#context-preview");
    preview.hidden = false;
    preview.focus();
    toast("请从上下文原文手动复制。", true);
  }
});

function showMineruExample(output, result) {
  output.append(
    node("p", `Markdown · ${result.tier}`, "example-caption"),
    node("pre", result.markdown, "code-panel"),
  );
}

async function showMinioExample(output, result) {
  const link = node("a", result.url, "example-url");
  link.href = result.url;
  link.setAttribute("aria-label", "打开 MinIO 图片");
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  const image = node("img", undefined, "example-image");
  image.alt = "MinIO 示例图表";
  const url = new URL(result.url);
  url.searchParams.set("example_test", Date.now());
  output.append(link, image);
  let timeout;
  try {
    image.src = url.href;
    await Promise.race([
      image.decode(),
      new Promise((_, reject) => {
        timeout = setTimeout(reject, 15000);
      }),
    ]);
  } catch {
    image.remove();
    throw new Error("MinIO 已上传图片。浏览器读取失败，请检查 MPR_MINIO_PUBLIC_BASE_URL。");
  } finally {
    clearTimeout(timeout);
  }
}

function showMilvusExample(output, result) {
  const vectors = new Map(result.records.map(({ title, vector }) => [title, vector]));
  const table = node("table", undefined, "example-table");
  const head = table.createTHead().insertRow();
  for (const label of ["召回片段", "样本向量", "相似度"]) {
    const header = node("th", label);
    header.scope = "col";
    head.append(header);
  }
  const body = table.createTBody();
  for (const { title, score } of result.hits) {
    const row = body.insertRow();
    row.insertCell().textContent = title;
    row.insertCell().textContent = JSON.stringify(vectors.get(title));
    row.insertCell().textContent = score.toFixed(3);
  }
  output.append(
    node("p", `查询向量 [${result.query_vector.join(", ")}]`, "example-caption"),
    table,
  );
}

function showEmbeddingExample(output, result) {
  output.append(
    node("p", result.text, "example-caption"),
    node("p", `${result.model} · ${result.dimension} 维 · 向量前几项`, "example-caption"),
    node("pre", JSON.stringify(result.vector_preview.map((value) => Number(value.toPrecision(4)))), "code-panel"),
  );
}

const serviceExamples = [
  {
    id: "mineru",
    name: "MinerU",
    input: ["示例 PDF ↗", examplesPath + "sample-report.pdf"],
    render: showMineruExample,
  },
  {
    id: "minio",
    name: "MinIO",
    input: ["示例 PNG ↗", examplesPath + "sample-chart.png"],
    render: showMinioExample,
  },
  {
    id: "milvus",
    name: "Milvus",
    render: showMilvusExample,
  },
  {
    id: "embeddings",
    name: "向量模型",
    render: showEmbeddingExample,
  },
];

function buildServiceCards() {
  const list = $("#service-list");
  const runAll = $("#run-all-examples");
  const buttons = [];
  for (const service of serviceExamples) {
    const card = node("article", undefined, "card service-card");
    card.dataset.service = service.id;
    const heading = node("div", undefined, "card-title");
    const badge = node("span", "未测试", "badge");
    badge.setAttribute("role", "status");
    heading.append(node("h3", service.name), badge);
    const config = node("p", "", "service-config");
    config.id = `service-${service.id}-config`;
    const actions = node("div", undefined, "service-actions");
    const button = node("button", "运行示例", "button secondary");
    button.type = "button";
    button.setAttribute("aria-label", `运行 ${service.name} 示例`);
    buttons.push(button);
    actions.append(button);
    if (service.input) {
      const link = node("a", service.input[0], "text-link");
      link.href = service.input[1];
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      actions.append(link);
    }
    const output = node("div", undefined, "service-result");
    output.hidden = true;
    const errorNote = node("p", "", "notice error");
    errorNote.hidden = true;
    errorNote.setAttribute("role", "alert");
    card.append(
      heading,
      config,
      actions,
      errorNote,
      output,
    );
    list.append(card);

    button.addEventListener("click", async () => {
      button.disabled = true;
      runAll.disabled = true;
      badge.className = "badge parsing";
      badge.textContent = "运行中";
      errorNote.hidden = true;
      output.hidden = true;
      output.replaceChildren();
      const started = performance.now();
      try {
        const result = await api(`/examples/${service.id}`, { method: "POST" });
        output.hidden = false;
        await service.render(output, result);
        badge.className = "badge ready";
        badge.textContent = `通过 · ${((performance.now() - started) / 1000).toFixed(1)} 秒`;
      } catch (error) {
        badge.className = "badge failed";
        badge.textContent = "失败";
        errorNote.textContent = error.message;
        errorNote.hidden = false;
      } finally {
        button.disabled = false;
        runAll.disabled = buttons.some((item) => item.disabled);
      }
    });
  }
  runAll.addEventListener("click", () => {
    for (const button of buttons) button.click();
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
    $("#service-mineru-config").textContent =
      status.mineru_configured
        ? `${status.mineru_mode.toUpperCase()} · ${status.mineru_target_version}`
        : "请配置 MPR_MINERU_COMMAND";
    $("#service-minio-config").textContent =
      status.storage_backend === "minio" ? "" : "文档图片存于本地";
    $("#service-milvus-config").textContent =
      status.milvus_configured
        ? status.dataset_ids.join("、")
        : "文档检索待配置知识库";
    $("#service-embeddings-config").textContent =
      status.embedding_configured ? "" : "请配置 MPR_EMBEDDING_MODEL";
    renderDetail();
  } catch (error) {
    if (key !== apiKey) return;
    state.status = null;
    renderDetail();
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
    state.renderedDocument = null;
    state.status = null;
    state.selectedId = state.completedExample ? completedExampleId : null;
    state.context = null;
    selectQueryDocument(null);
    $("#query-results").hidden = true;
    $("#copy-context").disabled = true;
    for (const id of ["#evidence-list", "#context-preview", "#context-json",
      "#markdown-preview", "#manifest-preview", "#asset-gallery"])
      $(id).replaceChildren();
    $("#empty-catalog").textContent = "正在读取文档…";
    renderDocuments();
    renderDetail();
  }
  try {
    sessionStorage.setItem("mpr-api-key", apiKey);
  } catch {
    // The current page already holds the key.
  }
  try {
    await Promise.all([loadStatus(), refresh(true)]);
  } finally {
    button.disabled = false;
  }
});
async function start() {
  buildServiceCards();
  await Promise.all([loadCompletedExample(), loadStatus(), refresh()]);
}
start();
setInterval(() => {
  if (
    !document.hidden &&
    state.documents.some((d) =>
      ["queued", "parsing", "publishing"].includes(d.status),
    )
  )
    refresh();
}, 2500);
