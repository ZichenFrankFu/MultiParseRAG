# v0.0.1 验证记录

## 分阶段产物与检索实验室

- 在仅访问本机服务的 Chromium 中上传了 PyTorch 论文的一页，逐项打开了源 PDF、MinerU 3.1.15 的原始 Markdown 和 ZIP、发布后的 Markdown 和图片，以及分页索引片段。发布链接由 S3 兼容测试服务提供。任务详情、标签键盘导航和检索实验室在 320–1440 px 宽度下通过检查。
- 用实际的 Milvus Standalone 2.6.14 和 Ollama 0.40.22 / `bge-m3` 将同一文件从 1200 字符重建为 600 字符分块。检索使用 Top K 2、最低相似度 0.11 和 730 字符预算，证据来自生效的 600 字符分块。重新打开检索实验室后，按文件读取了之前的提示词。
- 用实际 Milvus 将已加载集合的 `content` 字段从 4800 字节扩展到 16000 字节，并写入了超过 4800 字节的片段。73 项自动化测试覆盖了旧索引兼容、重建回退、参数透传和产物读取。Windows Docker Desktop 仍待实机复验。

## 知识库、组件迁移与意图分析 API

- 将已安装的 MinerU 3.1.15 环境和模型缓存迁到 `components/`。在原环境中更新 PDFText 与 PDFium 兼容版本后，使用缓存离线完成 PyTorch 论文单页的文本模式解析。复验再次准备 MinerU 时复用了该安装。
- Chromium 验证了手动上传到 `paper / AI`、分开填写元数据、查看阶段进度、修改分类和重启后读取查询记录。在 320–1440 px 宽度下检查了任务界面。
- 用实际的 Milvus Standalone 2.6.14 和 Ollama 0.40.22 / `bge-m3` 召回 5 个证据片段，并验证删除任务时清理对应向量和本地文件。图片、签名 Markdown 和删除对象使用 MinIO SDK 与 S3 兼容测试服务验证。
- 70 项自动化测试及 Ruff、OpenAPI、JavaScript 和 Compose 参数检查通过。OpenAI 和 DeepSeek 的请求、密钥隐藏及规则回退通过模拟 HTTP 响应验证。Windows Docker Desktop 的镜像导入和已配置账户的商业 API 调用待部署环境复验。

## MinerU 3.1 与项目内运行目录

- 安装并调用了实际的 MinerU 3.1.15 CPU `pipeline`。Chromium 上传一页包含表格和插图的论文 PDF，验证了 Markdown、三张图片、签名链接、问题输入、实际检索证据和最终提示词。重启后读取了同一份查询记录。
- 用同一适配器逐页解析了 12 页原论文。MinerU 完成全部页面，输出 Markdown 与 5 个图片文件。
- Milvus Standalone 2.6.14 和 Ollama 0.40.22 / `bge-m3` 使用实际服务。MinIO 连接、匿名图片与私有 Markdown 通过 S3 兼容测试服务验证。
- 61 项自动化测试覆盖了旧配置迁移、按需准备、归档导入和缺失时重建。Ruff、OpenAPI、JavaScript 与 Compose 配置检查通过。Windows Docker Desktop 的启动和镜像导入仍需实机复验。

## 原论文工作流与本机服务

- 用上传的 12 页 PyTorch 原论文验证按需安装和调用 MinerU 4.1.7。Markdown 保留第 6.3 节和表 1，输出包含 3 张插图与第 8 页的表格原图。Flash 的多层表头存在错位，表格原图可用于逐列核对。
- 用实际的 Milvus Standalone 2.6.14 和 Ollama 0.40.22 / `bge-m3` 写入 43 个片段。实际表 1 证据为 `[E2]`，余弦相关度约为 0.643。持久化的提示词包含用户原问题及证据中的四组吞吐量。
- 使用 MinIO SDK 和 S3 兼容测试服务验证图片的匿名读取及私有 Markdown 的签名读取。验收环境限制了原版 MinIO Server 的网络初始化。四个连接示例均返回 HTTP 200，其中 MinIO 使用该 S3 测试服务。
- 在 Chromium 从上传原论文开始运行检索，验证了四张图、限时 Markdown 链接、意图步骤和带表 1 的提示词。重启应用后复查了已完成任务。320–1440 px 的工作台布局通过横向溢出检查。
- 59 项自动化测试通过，并检查 Compose 配置、Ruff、OpenAPI 及 JavaScript 语法。Windows Docker Desktop 的自动启动路径待实机复验。

## 工作台界面修复

- Chromium 中模拟 36 份文档和解析轮询。1440×900 视口内，所选任务详情从距顶部约 2741 像素调整到 145 像素。轮询保留了文档列表的滚动位置与键盘焦点，三页在 320–1440px 宽度下没有横向溢出。
- 模拟了上传期间再次拖入文件、旧列表响应晚于新上传结果、下载期间切换文档和配置接口等待。验证了上传锁定、任务保留、下载文件名和访问密钥入口。
- 真实 MinerU CLI 验证了从界面上传 PDF、解析及下载 Markdown，并复验了意图识别和连接页面。54 项自动化测试通过，涵盖页面与静态资源版本匹配。

## 旧版内置示例

- 以 PyTorch 论文表 1 的数据制作一页示例 PDF，使用实际的 MinerU 4.1.7 CLI（flash）解析并提取图表。用 MinIO SDK 将图表发布到 S3 测试服务，通过匿名 GET 验证了图片内容。用项目的意图规则记录了原问题、命中规则和检索词。
- 将 PDF、图表及三步结果随应用打包。在未启动外部服务、未填写访问密钥的环境中，验证了首页的已完成用例及图片链接。Chromium 检查了宽窄屏布局、上传后的任务切换和检索实验室的意图展示。53 项自动化测试通过。

## PyTorch 论文用例

- 用实际的 MinerU 4.1.7 CLI（flash）解析了 12 页的 `pytorch_neurips19.pdf`。Markdown 包含标题、第 6.3 节和表 1，并保留了两组模型吞吐量的数值。Flash 对表 1 的多层表头有错位。工作台发布了 Markdown 引用的 3 张图片，逐张验证匿名 GET。
- 用论文查询验收 `/intent` 的前缀处理、依序匹配和检索词改写，确认实际检索使用相同的查询。索引与文档限定检索使用 Milvus Lite 和测试嵌入服务，验收环境展开了 Lite 不支持的筛选模板。生产适配器沿用 Milvus Standalone 的筛选接口。
- Chromium 验证了论文详情入口、识别步骤、限定论文检索、检索失败和连接示例，检查了 1440px、860px、620px 和 390px 布局。52 项自动化测试通过。

## 连接示例与意图可视化

- 51 项自动化测试通过，并检查 Ruff、OpenAPI、JavaScript 语法和锁定依赖。构建的 Python wheel 包含示例 PDF 和 PNG。
- 通过应用接口运行真实 MinerU 4.1.7 CLI（flash），从内置 PDF 中取得 Markdown。使用 Milvus Lite 验证写入、余弦相似度召回和临时集合清理，首条结果的相似度约为 0.994。
- 使用 S3 测试服务验证 MinIO SDK 上传与浏览器匿名读取，使用测试嵌入服务验证向量响应。当前环境未能启动独立 MinIO Server，新入口的独立 MinIO 实机复验待完成。
- 在 Chromium 的 1440px、860px 和 390px 下验证布局、独立示例、批量示例、图片加载失败后重试、五种意图、手动指定，以及检索报错时保留意图结果。

## User Intent 与 Milvus 验证

- 使用 Milvus Standalone `2.6.14` 和 PyMilvus 验证建立索引、余弦相似度检索、知识库和文档过滤、相似度阈值、证据引用及图片关联。重启应用后仍可检索已写入的向量。集合卸载后，索引、状态检查和检索均可自动重新加载集合。
- 使用合成 MinerU ZIP 和确定性的 OpenAI 兼容嵌入测试服务验证 FastAPI 链路。模拟第二批嵌入失败，确认未完成的索引不会出现在证据中，重试后分块无重复。`scripts/smoke_live.py` 也通过了带 API 鉴权的真实 HTTP 调用和匿名图片读取检查。
- 用旧版 SQLite 记录验证保留 Markdown 后可重建 Milvus 索引，旧文档 ID 仍能用于过滤。
- 工作台在 Chromium 的 1440px 和 390px 宽度下，通过模拟 API 验证索引操作、自动和手动意图、证据展示及闲聊状态。
- 嵌入模型在实际资料上的召回效果需用部署的模型验收，可运行下方真实服务脚本。

## 基础版本的验证记录

- 34 项自动化测试通过；GitHub Actions 的 Python 3.11、3.12、3.13 矩阵均通过，包括 Ruff、OpenAPI 一致性、依赖导出一致性和 JavaScript 语法检查。
- MinerU **4.1.7 / flash**：使用包含正文与插图的自制 PDF，分别验证 CLI 和 HTTP file-parse-server 的真实解析。
- 完整本地链路：上传 PDF → 异步解析 → Markdown 图片 URL 替换 → 匿名 HTTP GET 图片 → Markdown 下载。
- 浏览器：桌面 1440px 和手机 390px，导航与无横向溢出；真实上传、图片加载、下载及未配置 RAGFlow 的提示；无 JavaScript 页面错误。
- MinIO：官方固定版本安装包 SHA256 校验、Docker 镜像构建、Compose 启动、图片桶初始化均通过。GitHub Actions 使用真实 MinIO 完成图片上传，并从容器外对公开 URL 进行匿名 GET，确认返回 `image/png` 与有效图片内容。
- [完整 CI 验证记录](https://github.com/ZichenFrankFu/MultiParseRAG/actions/runs/42936461261)：Python 矩阵与容器任务全部成功。

## 仍需部署环境验收

- MinerU `basic/standard/advanced` 和复杂扫描资料尚未进行质量验收。

## 复验命令

```bash
uv sync --locked --group dev
uv run ruff check .
uv run ruff format --check src tests scripts
uv run pytest -q
uv run python scripts/export_schema.py --check
node --check src/multiparserag/static/app.js
uv run python scripts/smoke_live.py your-image-document.pdf --require-images
```

配置 Milvus 和向量模型后运行完整链路验收。

```bash
uv run python scripts/smoke_live.py your-image-document.pdf --require-images --dataset-id your-dataset-id --query "文档中的一个可核实问题"
```

测试样本为开发时自制资料；仓库未包含用户文档、凭证或运行数据库。
