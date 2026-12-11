"use strict";
const $ = (selector) => document.querySelector(selector);
const state = {
  documents: [],
  selectedId: null,
  file: null,
  status: null,
  context: null,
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
  for (const button of document.querySelectorAll("[data-view]"))
    button.classList.toggle("active", button.dataset.view === name);
  $("#breadcrumb").textContent = {
    documents: "文档工作台",
    retrieval: "检索实验室",
    settings: "连接与配置",
  }[name];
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
    button.textContent = "上传并解析 →";
  }
});
function renderDocuments() {
  const docs = state.documents;
  $("#stat-total").textContent = docs.length;
  $("#nav-count").textContent = docs.length;
  $("#list-count").textContent = docs.length;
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
  if (!docs.length) return;
  list.replaceChildren();
  for (const doc of docs) {
    const row = node(
      "button",
      undefined,
      `document-row${state.selectedId === doc.document_id ? " selected" : ""}`,
    );
    row.append(node("span", "PDF", "doc-icon"));
    const info = node("div", undefined, "doc-info");
    info.append(
      node("strong", doc.filename),
      node(
        "small",
        `${new Date(doc.created_at).toLocaleString("zh-CN")} · ${doc.assets.length} 张图片`,
      ),
    );
    row.append(info, node("span", statuses[doc.status], `badge ${doc.status}`));
    row.addEventListener("click", () => {
      state.selectedId = doc.document_id;
      renderDocuments();
      renderDetail();
    });
    list.append(row);
  }
}
function renderDetail() {
  const doc = state.documents.find((d) => d.document_id === state.selectedId);
  $("#document-detail").hidden = !doc;
  if (!doc) return;
  $("#detail-title").textContent = doc.filename;
  $("#markdown-preview").textContent =
    doc.markdown || "文档解析完成后，Markdown 将显示在这里。";
  $("#manifest-preview").textContent = JSON.stringify(doc, null, 2);
  $("#download-button").disabled = doc.status !== "ready";
  $("#retry-button").hidden = doc.status !== "failed";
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
const intentSamples = document.querySelectorAll("[data-intent-query]");

function renderIntent(result, mode) {
  $("#intent-input").textContent = result.query;
  $("#intent-mode").textContent = mode === "auto" ? "规则自动识别" : "手动指定";
  $("#intent-mode").hidden = false;
  $("#intent-result").textContent = intentLabels[result.intent] || result.intent;
  $("#intent-code").textContent = result.intent;
  $("#intent-retrieval-query").textContent =
    result.retrieval_query ?? "跳过文档检索";
  $("#intent-retrieval-action").textContent =
    result.retrieval_query === null
      ? "闲聊"
      : result.retrieval_query === result.query
        ? "沿用原问题"
        : "提取主题作为检索词";
  $("#intent-note").hidden = true;
  $("#intent-flow").hidden = false;
}

function renderContext(result) {
  state.context = result;
  $("#context-preview").hidden = !result.context_text;
  $("#context-preview").textContent = result.context_text;
  $("#context-json").textContent = JSON.stringify(result, null, 2);
  $("#response-details").hidden = false;
  $("#copy-context").disabled = !result.context_text;
  $("#query-note").textContent =
    result.missing_information.join(" ") ||
    (result.intent === "small_talk"
      ? "本次请求已跳过文档检索。"
      : `找到 ${result.evidence.length} 条证据。`);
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
  const topK = Number($("#top-k").value);
  const intentButton = $("#intent-button");
  const queryButton = $("#query-button");
  const intentNote = $("#intent-note");
  const queryNote = $("#query-note");
  for (const control of [intentButton, queryButton, ...intentSamples])
    control.disabled = true;
  (retrieve ? queryButton : intentButton).textContent =
    retrieve ? "正在检索…" : "正在识别…";
  state.context = null;
  $("#copy-context").disabled = true;
  $("#context-preview").hidden = true;
  $("#response-details").hidden = true;
  $("#evidence-list").replaceChildren();
  $("#intent-flow").hidden = true;
  $("#intent-mode").hidden = true;
  intentNote.hidden = false;
  intentNote.className = "notice";
  intentNote.textContent = "正在识别用户意图…";
  queryNote.className = "notice";
  queryNote.textContent = retrieve ? "正在处理查询…" : "运行检索后显示证据。";
  let errorNote = intentNote;
  try {
    const preview = await api("/intent", {
      method: "POST",
      body: JSON.stringify({ query, intent }),
    });
    renderIntent(preview, intent);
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
    renderIntent(result, intent);
    renderContext(result);
  } catch (error) {
    errorNote.className = "notice error";
    errorNote.textContent = error.message;
    if (errorNote === intentNote) queryNote.textContent = "等待意图识别。";
  } finally {
    for (const control of [intentButton, queryButton, ...intentSamples])
      control.disabled = false;
    intentButton.textContent = "识别意图";
    queryButton.textContent = "检索上下文 →";
  }
}

$("#intent-button").addEventListener("click", () => analyzeQuery(false));
$("#query-button").addEventListener("click", () => analyzeQuery(true));
for (const sample of intentSamples) {
  sample.addEventListener("click", () => {
    $("#query-input").value = sample.dataset.intentQuery;
    $("#intent-select").value = "auto";
    analyzeQuery(false);
  });
}

$("#copy-context").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(state.context.context_text);
    toast("上下文已复制。");
  } catch {
    toast("浏览器未开放剪贴板权限，请选择上下文复制。", true);
  }
});

function showMineruExample(output, result) {
  output.append(
    node("p", `Markdown 输出 · ${result.mode.toUpperCase()} · ${result.tier}`, "example-caption"),
    node("pre", result.markdown, "code-panel"),
  );
}

async function showMinioExample(output, result) {
  const link = node("a", "打开 MinIO 图片 ↗", "text-link");
  link.href = result.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  const image = node("img", undefined, "example-image");
  image.alt = "MinIO 示例图表";
  const url = new URL(result.url);
  url.searchParams.set("example_test", Date.now());
  output.append(link, node("p", result.url, "example-url"), image);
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
    summary: "解析内置 PDF，显示返回的 Markdown。",
    input: ["查看输入 PDF ↗", "/static/examples/sample-report.pdf"],
    render: showMineruExample,
  },
  {
    id: "minio",
    name: "MinIO",
    summary: "上传示例 PNG，从公开链接加载图片。",
    input: ["查看输入 PNG ↗", "/static/examples/sample-chart.png"],
    render: showMinioExample,
  },
  {
    id: "milvus",
    name: "Milvus",
    summary: "写入三条示例向量，检查召回顺序与余弦相似度。",
    render: showMilvusExample,
  },
  {
    id: "embeddings",
    name: "向量模型",
    summary: "将示例句子转成向量，检查返回的维度。",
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
      node("p", service.summary, "service-summary"),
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
    $("#upload-limit").textContent = `单个文件最大 ${status.max_upload_mb} MB`;
    $("#storage-label").textContent =
      status.storage_backend === "minio"
        ? "MinIO 公开图片链接"
        : "本地 HTTP 图片链接";
    const select = $("#dataset-select");
    select.replaceChildren(new Option("使用配置的知识库", ""));
    for (const id of status.dataset_ids) select.add(new Option(id, id));
    $("#service-mineru-config").textContent =
      status.mineru_configured
        ? `${status.mineru_mode.toUpperCase()} · 目标版本 ${status.mineru_target_version}`
        : "请配置 MPR_MINERU_COMMAND";
    $("#service-minio-config").textContent =
      status.storage_backend === "minio" ? "文档图片使用 MinIO" : "文档图片使用本地存储";
    $("#service-milvus-config").textContent =
      status.milvus_configured
        ? `文档知识库 ${status.dataset_ids.join("、")}`
        : "文档检索待配置知识库";
    $("#service-embeddings-config").textContent =
      status.embedding_configured ? "已填写模型配置" : "请配置 MPR_EMBEDDING_MODEL";
  } catch (error) {
    toast(error.message, true);
    view("settings");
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
