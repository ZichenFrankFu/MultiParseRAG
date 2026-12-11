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
  loading: false,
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
let apiKey = sessionStorage.getItem("mpr-api-key") || "";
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
  const headers = new Headers(options.headers || {});
  if (apiKey) headers.set("X-API-Key", apiKey);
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
    throw new Error(
      typeof detail === "string" ? detail : `请求失败（${response.status}）`,
    );
  }
  return options.asBlob ? response.blob() : response.json();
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
function selectFile(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".pdf"))
    return toast("请选择 PDF 文件。", true);
  if (file.size > (state.status?.max_upload_mb || 25) * 1024 * 1024)
    return toast("文件超过上传大小限制。", true);
  state.file = file;
  $("#selected-file").hidden = false;
  $("#selected-file").textContent =
    `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB`;
  $("#upload-button").disabled = false;
}
$("#file-input").addEventListener("change", (event) =>
  selectFile(event.target.files[0]),
);
for (const eventName of ["dragover", "dragleave", "drop"])
  $("#dropzone").addEventListener(eventName, (event) => {
    event.preventDefault();
    $("#dropzone").classList.toggle("dragover", eventName === "dragover");
    if (eventName === "drop") selectFile(event.dataTransfer.files[0]);
  });
$("#upload-button").addEventListener("click", async () => {
  if (!state.file) return;
  const button = $("#upload-button");
  button.disabled = true;
  button.textContent = "正在上传…";
  try {
    const metadata = JSON.parse($("#metadata-input").value);
    if (!metadata || Array.isArray(metadata) || typeof metadata !== "object")
      throw new Error("元数据需要填写 JSON 对象。");
    const form = new FormData();
    form.append("file", state.file);
    form.append("metadata", JSON.stringify(metadata));
    const doc = await api("/documents", { method: "POST", body: form });
    state.selectedId = doc.document_id;
    state.file = null;
    $("#file-input").value = "";
    $("#selected-file").hidden = true;
    toast("已接收文档，正在处理。");
    await refresh();
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = !state.file;
    button.textContent = "上传并解析";
  }
});
function taskRow(id, title, description, label, status) {
  const selected = state.selectedId === id;
  const row = node("button", undefined, `document-row${selected ? " selected" : ""}`);
  row.setAttribute("aria-pressed", selected);
  const info = node("div", undefined, "doc-info");
  info.append(node("strong", title), node("small", description));
  row.append(info, node("span", label, `badge ${status}`));
  row.addEventListener("click", () => {
    state.selectedId = id;
    renderDocuments();
    renderDetail();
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
  list.replaceChildren();
  if (state.completedExample) {
    list.append(taskRow(
      completedExampleId, state.completedExample.title, "内置用例", "已完成", "ready",
    ));
  } else if (!docs.length) {
    list.append(node("p", "暂无文档", "empty-state"));
  }
  for (const doc of docs) {
    list.append(taskRow(
      doc.document_id,
      doc.filename,
      new Date(doc.created_at).toLocaleDateString("zh-CN"),
      statuses[doc.status],
      doc.status,
    ));
  }
}
function renderDetail() {
  $("#completed-example").hidden =
    !state.completedExample || state.selectedId !== completedExampleId;
  const doc = state.documents.find((d) => d.document_id === state.selectedId);
  $("#document-detail").hidden = !doc;
  if (!doc) return;
  $("#detail-title").textContent = doc.filename;
  $("#markdown-preview").textContent =
    doc.markdown || statuses[doc.status];
  $("#manifest-preview").textContent = JSON.stringify(doc, null, 2);
  $("#download-button").disabled = doc.status !== "ready";
  $("#retry-button").hidden = doc.status !== "failed";
  paperDocumentButton.hidden = doc.status !== "ready" || !isPaperCase(doc);
  $("#index-button").disabled =
    doc.status !== "ready" ||
    !state.status?.milvus_configured ||
    !state.status?.embedding_configured ||
    ["uploading", "indexing", "indexed", "unknown"].includes(doc.index_status);
  $("#index-button").textContent =
    doc.index_status === "indexed"
      ? "索引已完成"
      : doc.index_status === "indexing"
        ? "索引处理中"
        : "提交索引";
  $("#index-refresh-button").hidden = doc.index_provider !== "milvus";
  const message = doc.error || doc.index_error;
  $("#detail-message").hidden = !message;
  $("#detail-message").textContent = message || "";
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
async function refresh(showError = true) {
  if (state.loading) return;
  state.loading = true;
  try {
    const data = await api("/documents");
    state.documents = data.items;
    renderDocuments();
    renderDetail();
  } catch (error) {
    if (showError) toast(error.message, true);
  } finally {
    state.loading = false;
  }
}
$("#refresh-button").addEventListener("click", () => refresh());
$("#retry-button").addEventListener("click", async () => {
  try {
    await api(`/documents/${state.selectedId}/retry`, { method: "POST" });
    await refresh();
  } catch (error) {
    toast(error.message, true);
  }
});
$("#download-button").addEventListener("click", async () => {
  try {
    const blob = await api(`/documents/${state.selectedId}/markdown`, {
      asBlob: true,
    });
    const link = node("a");
    link.href = URL.createObjectURL(blob);
    link.download = state.documents
      .find((d) => d.document_id === state.selectedId)
      .filename.replace(/\.pdf$/i, ".md");
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } catch (error) {
    toast(error.message, true);
  }
});
$("#index-button").addEventListener("click", async () => {
  const doc = state.documents.find((d) => d.document_id === state.selectedId);
  if (!doc) return;
  const datasets = state.status?.dataset_ids || [];
  const dataset = datasets.includes(doc.dataset_id)
    ? doc.dataset_id
    : $("#dataset-select").value || datasets[0];
  if (!dataset) return toast("请先配置 Milvus 知识库。", true);
  const button = $("#index-button");
  button.disabled = true;
  try {
    await api(`/documents/${doc.document_id}/index`, {
      method: "POST",
      body: JSON.stringify({ dataset_id: dataset }),
    });
    toast("Milvus 索引已完成。");
  } catch (error) {
    toast(error.message, true);
  } finally {
    await refresh();
  }
});
$("#index-refresh-button").addEventListener("click", async () => {
  try {
    await api(`/documents/${state.selectedId}/index/refresh`, {
      method: "POST",
    });
    await refresh();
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
  try {
    state.status = await api("/status");
    const status = state.status;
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
  } catch (error) {
    state.status = null;
    renderDetail();
    toast(error.message, true);
    $("#auth-settings").open = true;
    if (!state.completedExample) view("settings");
  }
}
$("#save-key").addEventListener("click", async () => {
  apiKey = $("#api-key").value.trim();
  sessionStorage.setItem("mpr-api-key", apiKey);
  await loadStatus();
  await refresh();
});
async function start() {
  buildServiceCards();
  await loadCompletedExample();
  await loadStatus();
  await refresh(false);
}
start();
setInterval(() => {
  if (
    !document.hidden &&
    state.documents.some((d) =>
      ["queued", "parsing", "publishing"].includes(d.status),
    )
  )
    refresh(false);
}, 2500);
