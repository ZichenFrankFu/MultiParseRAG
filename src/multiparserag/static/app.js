"use strict";
const $ = (selector) => document.querySelector(selector);
const paperSha256 = "992171580c25f561f9d75960c296d3639af617a6a9aeb2251ead45e70bdea275";
const paperQuery = "请帮我对比一下：PyTorch 与 TensorFlow 在论文表 1（Table 1）中的 ResNet-50 和 MobileNet 训练吞吐量。";
const examplesPath = "/static/examples/";
const state = {
  documents: [],
  selectedId: null,
  file: null,
  status: null,
  context: null,
  timer: null,
  uploading: false,
  listRequest: null,
  documentRevision: 0,
  renderedDocument: null,
  pendingIndexes: new Set(),
  pendingQueries: new Set(),
  queryDrafts: new Map(),
  queryErrors: new Map(),
};
const statuses = {
  queued: "排队中",
  parsing: "解析中",
  publishing: "发布中",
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
$("#choose-paper").addEventListener("click", () => $("#file-input").click());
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
  const list = $("#document-list");
  const empty = $("#empty-catalog");
  const items = docs.map((doc) => ({
    id: doc.document_id,
    title: doc.filename,
    description: isPaperCase(doc) ? "PyTorch 原论文" : new Date(doc.created_at).toLocaleDateString("zh-CN"),
    status: doc.status,
    label: workflowComplete(doc)
      ? "已完成"
      : doc.index_status === "indexed" ? "已索引" : statuses[doc.status],
  }));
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

function isPaperCase(doc) {
  return doc?.source_sha256 === paperSha256;
}

function workflowComplete(doc) {
  return Boolean(doc.last_query?.result.evidence.length && (!isPaperCase(doc) || doc.markdown_object));
}

function renderWorkflow(doc, indexing, querying) {
  const parsingDone = Boolean(doc.parser.name);
  const error = doc.status === "failed";
  const stages = [
    ["ready", "已接收"],
    parsingDone ? ["ready", "已解析"] : error ? ["failed", "失败"] :
      doc.status === "parsing" ? ["parsing", "处理中"] : ["idle", "待解析"],
    doc.markdown_object ? ["ready", "Markdown + " + doc.assets.length + " 张图"] :
      doc.status === "ready" ? ["idle", doc.storage_backend === "minio" ? "已发布图片" : "本地输出"] :
      error && parsingDone ? ["failed", "失败"] :
      doc.status === "publishing" ? ["parsing", "发布中"] : ["idle", "待发布"],
    indexing ? ["parsing", "建立中"] : doc.index_status === "indexed" ? ["ready", "已建立"] :
      doc.index_status === "failed" ? ["failed", "失败"] : ["idle", "待索引"],
    querying ? ["parsing", "检索中"] : doc.last_query?.result.evidence.length ? ["ready", "已生成提示词"] :
      doc.last_query ? ["idle", "无检索证据"] : ["idle", "待检索"],
  ];
  for (const [index, item] of [...$("#workflow-progress").children].entries()) {
    item.dataset.status = stages[index][0];
    item.querySelector("span").textContent = stages[index][1];
  }
}

function renderIndexControls(doc, indexing, querying) {
  const datasets = state.status?.dataset_ids || [];
  const select = $("#document-dataset");
  const current = doc.dataset_id || select.value;
  select.replaceChildren(...datasets.map((id) => new Option(id, id)));
  if (!datasets.length) select.add(new Option("请配置知识库", ""));
  if (datasets.includes(current)) select.value = current;
  select.disabled = Boolean(doc.dataset_id) || indexing || querying || !datasets.length;
  const button = $("#index-button");
  button.disabled = indexing || querying || !datasets.length;
  button.textContent = indexing ? "建立中…" : doc.index_status === "indexed" ? "复验索引" : "建立索引";
  const info = doc.index_details;
  $("#index-details").textContent = info
    ? `${info.chunk_count} 个片段 · ${info.embedding_model} · ${info.embedding_dimension} 维`
    : "";
}

function renderDetail() {
  const doc = selectedDocument();
  $("#document-detail").hidden = !doc;
  $("#empty-detail").hidden = Boolean(doc);
  if (!doc) {
    state.renderedDocument = null;
    return;
  }
  const indexing = state.pendingIndexes.has(doc.document_id);
  const querying = state.pendingQueries.has(doc.document_id);
  const ready = doc.status === "ready";
  renderWorkflow(doc, indexing, querying && !indexing);
  renderIndexControls(doc, indexing, querying);
  $("#detail-title").textContent = doc.filename;
  $("#download-button").hidden = !ready;
  $("#retry-button").hidden = doc.status !== "failed";
  $("#document-outputs").hidden = !ready;
  $("#document-rag").hidden = !ready;
  $("#paper-document-button").hidden = !isPaperCase(doc);
  $("#paper-document-button").disabled = querying;
  $("#document-query").disabled = querying;
  $("#run-document-query").disabled = indexing || querying;
  $("#run-document-query").textContent = querying ? "正在运行…" : "运行检索";
  const queryError = state.queryErrors.get(doc.document_id);
  $("#document-query-error").textContent = queryError || "";
  $("#document-query-error").hidden = !queryError;
  const message = doc.error || doc.index_error;
  $("#detail-message").hidden = !message;
  $("#detail-message").classList.toggle("error", Boolean(message));
  $("#detail-message").textContent = message || "";
  const previous = state.renderedDocument;
  if (
    previous?.document_id === doc.document_id &&
    previous.updated_at === doc.updated_at &&
    previous.status === doc.status
  ) return;
  state.renderedDocument = doc;
  if (previous?.document_id !== doc.document_id) {
    $("#document-query").value = state.queryDrafts.get(doc.document_id) ?? doc.last_query?.result.query ?? "";
  }
  const link = $("#published-markdown-link");
  if (link.dataset.documentId !== doc.document_id) {
    link.hidden = true;
    link.removeAttribute("href");
    $("#published-markdown-expiry").hidden = true;
  }
  $("#publication-actions").hidden = !doc.markdown_object;
  $("#publication-note").hidden = Boolean(doc.markdown_object);
  $("#publication-note").textContent = doc.storage_backend === "local"
    ? "当前使用本地文件存储。"
    : "为已有 MinIO 配置 Markdown 桶可生成文本链接。";
  $("#parser-details").textContent = [
    doc.parser.name, doc.parser.target_version, doc.parser.mode?.toUpperCase(), doc.parser.tier,
  ].filter(Boolean).join(" · ");
  $("#markdown-preview").textContent = doc.markdown || statuses[doc.status];
  if ($("#document-manifest").open)
    renderManifest(doc);
  renderDocumentResult(doc.last_query?.result);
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
function renderManifest(doc) {
  const { filename, source_sha256, parser, markdown_object, assets, index_details } = doc;
  $("#manifest-preview").textContent = JSON.stringify(
    { filename, source_sha256, parser, markdown_object, assets, index_details }, null, 2,
  );
}
$("#document-manifest").addEventListener("toggle", (event) => {
  const doc = selectedDocument();
  if (event.target.open && doc) renderManifest(doc);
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
    if (!selectedDocument()) {
      const paper = data.items.find((doc) => isPaperCase(doc) && workflowComplete(doc));
      state.selectedId = paper?.document_id ?? data.items[0]?.document_id ?? null;
    }
    errorNote.hidden = true;
    $("#empty-catalog").textContent = "暂无文档";
    renderDocuments();
    renderDetail();
  } catch (error) {
    if (state.listRequest !== request || revision !== state.documentRevision) return;
    if (error.status === 401) {
      state.documents = [];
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
async function indexDocument(doc) {
  const dataset = doc.dataset_id || $("#document-dataset").value;
  if (!dataset) throw new Error("请在「连接与配置」准备 Milvus 和向量模型。");
  state.pendingIndexes.add(doc.document_id);
  renderDetail();
  try {
    const indexed = await api(`/documents/${doc.document_id}/index`, {
      method: "POST",
      body: JSON.stringify({ dataset_id: dataset }),
    });
    recordDocument(indexed);
    return indexed;
  } finally {
    state.pendingIndexes.delete(doc.document_id);
    renderDetail();
  }
}
$("#index-button").addEventListener("click", async () => {
  const doc = selectedDocument();
  if (!doc) return;
  try {
    await indexDocument(doc);
  } catch (error) {
    refresh();
    toast(error.message, true);
  }
});
$("#document-query").addEventListener("input", (event) =>
  state.queryDrafts.set(state.selectedId, event.target.value),
);
$("#paper-document-button").addEventListener("click", () => {
  state.queryDrafts.set(state.selectedId, paperQuery);
  $("#document-query").value = paperQuery;
  $("#document-query").focus();
});
$("#run-document-query").addEventListener("click", async () => {
  const doc = selectedDocument();
  const query = $("#document-query").value.trim();
  if (!doc) return;
  const id = doc.document_id;
  if (!query) {
    state.queryErrors.set(id, "请输入测试问题。");
    renderDetail();
    return;
  }
  state.pendingQueries.add(id);
  state.queryErrors.delete(id);
  try {
    const indexed = await indexDocument(doc);
    const completed = await api(`/documents/${id}/query`, {
      method: "POST",
      body: JSON.stringify({ query }),
    });
    recordDocument({ ...indexed, last_query: completed, updated_at: completed.finished_at });
  } catch (error) {
    state.queryErrors.set(id, error.message);
    refresh();
  } finally {
    state.pendingQueries.delete(id);
    renderDetail();
  }
});
$("#copy-document-prompt").addEventListener("click", () => {
  const prompt = selectedDocument()?.last_query?.result.augmented_prompt;
  if (prompt) copyPrompt(prompt, $("#document-prompt"));
});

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

function renderEvidence(container, result) {
  container.replaceChildren();
  for (const item of result.evidence) {
    const card = node("article", undefined, "evidence-card");
    card.append(
      node(
        "h3",
        `[${item.citation_id}] ${item.title} · 相关度 ${item.score.toFixed(3)}`,
      ),
      node("p", item.content),
    );
    container.append(card);
  }
}

function renderDocumentResult(result) {
  $("#document-query-result").hidden = !result;
  if (!result) return;
  renderIntentSteps($("#document-intent-flow"), result.intent_trace);
  renderEvidence($("#document-evidence"), result);
  const note = $("#document-query-note");
  note.textContent = result.missing_information.join(" ") ||
    (result.retrieval_query === null ? "本次意图跳过检索。" : "");
  note.hidden = !note.textContent;
  $("#document-prompt").textContent = result.augmented_prompt;
}

function renderContext(result) {
  state.context = result;
  renderIntent(result.intent_trace);
  $("#context-preview").textContent = result.augmented_prompt;
  $("#context-preview").hidden = false;
  $("#context-json").textContent = JSON.stringify(result, null, 2);
  $("#response-details").hidden = false;
  $("#copy-context").disabled = !result.augmented_prompt;
  $("#query-note").textContent = result.missing_information.join(" ");
  $("#query-note").hidden = !result.missing_information.length;
  $("#query-results").hidden = false;
  renderEvidence($("#evidence-list"), result);
}

async function analyzeQuery(retrieve) {
  const query = $("#query-input").value.trim();
  if (!query) return toast("请输入检索问题。", true);
  const intent = $("#intent-select").value;
  const dataset = $("#dataset-select").value;
  const topK = Number($("#top-k").value);
  const intentButton = $("#intent-button");
  const queryButton = $("#query-button");
  const intentNote = $("#intent-note");
  const queryNote = $("#query-note");
  const controls = [intentButton, queryButton];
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
    const result = await api("/context", {
      method: "POST",
      body: JSON.stringify({
        query,
        intent,
        dataset_ids: dataset ? [dataset] : [],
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
    summary: (cfg) => cfg.mineru_mode === "cli" ? `CLI · ${cfg.mineru_tier}` : cfg.mineru_base_url,
    fields: [
      ["mineru_mode", "连接方式", ["http", "cli"]],
      ["mineru_base_url", "file-parse-server 地址"],
      ["mineru_tier", "解析档位", ["flash", "basic", "standard", "advanced"]],
      ["mineru_api_key", "访问密钥", "password"],
    ],
    render: showMineruExample,
  },
  {
    id: "minio",
    name: "MinIO",
    input: ["示例 PNG ↗", examplesPath + "sample-chart.png"],
    summary: (cfg) => cfg.storage_backend === "minio" ? cfg.minio_endpoint : "文档使用本地存储",
    fields: [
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
    render: showMinioExample,
  },
  {
    id: "milvus",
    name: "Milvus",
    summary: (cfg) => cfg.milvus_uri,
    fields: [
      ["milvus_uri", "服务地址"],
      ["milvus_token", "访问令牌", "password"],
      ["milvus_collection", "集合", "text", true],
      ["milvus_dataset_ids", "知识库 ID（逗号分隔）", "text", true],
    ],
    render: showMilvusExample,
  },
  {
    id: "embeddings",
    name: "向量模型",
    summary: (cfg) => `${cfg.embedding_model || "待设置模型"} · ${cfg.embedding_base_url}`,
    fields: [
      ["embedding_base_url", "OpenAI 兼容地址（含 /v1）"],
      ["embedding_model", "模型名称"],
      ["embedding_dimension", "向量维度", "number"],
      ["embedding_api_key", "访问密钥", "password"],
    ],
    render: showEmbeddingExample,
  },
];

const serviceCards = new Map();
let connections;
let savingServices = false;

function connectionNotice(message, error = false) {
  const note = $("#connection-notice");
  note.textContent = message;
  note.className = `notice${error ? " error" : ""}`;
  note.hidden = !message;
}

function syncServiceButtons() {
  const testing = [...serviceCards.values()].some((card) => card.testing);
  $("#run-all-examples").disabled = savingServices || testing;
  $("#prepare-local-services").disabled = savingServices || testing;
  for (const card of serviceCards.values()) {
    card.save.disabled = savingServices || testing;
    card.button.disabled = savingServices || card.testing;
  }
}

function configureCard(service, fields, mode, settings) {
  const managed = mode.value === "managed";
  for (const [name, label, type, local] of service.fields) {
    const field = fields.get(name);
    field.parentElement.hidden = managed && !local;
    field.disabled = managed && !local;
    if (settings) {
      const values = managed ? settings.effective : settings.options;
      field.value = type === "password" ? "" : values[name] ?? "";
    }
  }
}

async function saveServices(changes) {
  savingServices = true;
  syncServiceButtons();
  try {
    connections = await api("/services", { method: "PUT", body: JSON.stringify(changes) });
    for (const card of serviceCards.values()) {
      card.output.hidden = true;
      card.errorNote.hidden = true;
      card.badge.textContent = "未测试";
      card.badge.className = "badge";
    }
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
  $("#prepare-local-services").hidden = !connections?.editable;
  for (const { service, config, details, mode, fields } of serviceCards.values()) {
    details.hidden = !connections?.editable;
    if (!connections) {
      config.textContent = "";
      continue;
    }
    const managed = connections.effective.managed.includes(service.id);
    mode.value = managed ? "managed" : "external";
    config.textContent =
      `${managed ? "本机托管" : "已有配置"} · ${service.summary(connections.effective)}`;
    configureCard(service, fields, mode, connections);
  }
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
      if (card.testing && services[id]?.status === "working") {
        card.badge.textContent = services[id].detail;
      }
    }
  } catch {
    // The test request reports errors separately.
  }
}

function buildServiceCards() {
  const list = $("#service-list");
  const runAll = $("#run-all-examples");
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
    const button = node("button", "连接测试", "button secondary");
    button.type = "button";
    button.setAttribute("aria-label", `运行 ${service.name} 示例`);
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
          field.add(new Option(typeof value === "boolean" ? (value ? "HTTPS" : "HTTP") : value, value));
        }
      } else {
        field.type = type;
        if (type === "password") {
          field.placeholder = "留空保留已保存值";
          field.autocomplete = "new-password";
        }
        if (type === "number") {
          field.min = 2;
          field.max = 32768;
          field.required = true;
        }
      }
      fields.set(name, field);
      label.append(field);
      form.append(label);
    }
    const save = node("button", "保存配置", "button secondary");
    save.type = "submit";
    form.append(save);
    details.append(form);
    card.append(heading, config, actions, errorNote, details, output);
    list.append(card);
    const controls = { service, config, button, badge, errorNote, save, output, details, fields, mode, testing: false };
    serviceCards.set(service.id, controls);
    mode.addEventListener("change", () => configureCard(service, fields, mode, connections));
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
      badge.className = "badge parsing";
      badge.textContent = "正在准备";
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
        controls.testing = false;
        syncServiceButtons();
      }
    });
  }
  runAll.addEventListener("click", () => {
    for (const { button } of serviceCards.values()) button.click();
  });
  $("#prepare-local-services").addEventListener("click", async () => {
    if (await saveServices({ managed: serviceExamples.map(({ id }) => id) })) {
      connectionNotice("首次准备会下载组件和模型。");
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
    state.selectedId = null;
    state.context = null;
    state.queryDrafts.clear();
    state.queryErrors.clear();
    $("#document-query-result").hidden = true;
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
  if ([...serviceCards.values()].some((card) => card.testing)) refreshServiceProgress();
  if (
    state.documents.some((d) =>
      ["queued", "parsing", "publishing"].includes(d.status),
    )
  )
    refresh();
}, 2500);
