# Cloudflare Console v5.33

自托管的**多用户 · 多账户 Cloudflare 管理面板**：Docker 一键部署，零 npm 依赖，零前端构建。
专用界面覆盖高频场景（DNS / Workers / R2 对象 / 缓存与页面规则 / 防火墙 / 域名批量操作），
通用 API 控制台透传任意 `client/v4` 端点；另有**可检索可导出的审计日志**与**告警推送 + 历史时间线**。
授权粒度可细到**单个域名**，也可用通配模式 `*.example.com` 一次覆盖全部子域；
**加密备份**能把整套配置搬到另一台机器上原样恢复，**定时自动备份**则按周期把加密包推进 S3 兼容存储（手忘了它也不会忘）；
审计与告警历史都会**按大小自动轮转**，不会把数据卷撑爆。

![Docker](https://img.shields.io/badge/docker-ready-blue) ![Node](https://img.shields.io/badge/node-%E2%89%A518-green) ![License](https://img.shields.io/badge/license-MIT-lightgrey)

---

## 一、为什么造这个（开源项目调研）

| 项目 | 技术栈 | 覆盖范围 | 局限 / 借鉴 |
|---|---|---|---|
| [XimilalaXiang/cloudflare-manager](https://github.com/XimilalaXiang/cloudflare-manager) | Go + React 19 | DNS / Workers / Pages / KV / D1 / R2 / Email Routing | 功能较全，但需 npm+Go 双构建链；借鉴 **AES-256-GCM 存 Token + JWT 会话** |
| [neyou6657/cfmanager](https://github.com/neyou6657/cfmanager) | FastAPI + React + Go | Zone / DNS / Workers / Pages / KV / R2 | 三层技术栈，部署面偏重；借鉴多账户与配额视角 |
| [dajooo/cloudflare-cli](https://github.com/dajooo/cloudflare-cli) | Go CLI | Zone / DNS / Cache / SSL / R2 / D1 / KV | 仅终端；借鉴 **Token 最小权限清单** |
| [cloudflare/cf](https://github.com/cloudflare/cf)（官方） | TypeScript CLI | **全部 API（3000+ 操作）** | Agent 优先，无 GUI；借鉴「**生成式全覆盖 + 通用透传**」思路 |

**本项目的取舍**：不做 3000 个端点的界面，而是「**高频服务的专用 UI + 任意端点的透传控制台**」。同时用**零依赖**（仅 `node:` 内置模块）+ **零构建**（原生 JS SPA，前端是浏览器直接加载的 ES Module，不需要打包器）消除依赖链风险——`docker build` 不需要访问 npm registry。

## 二、功能

| 模块 | 能力 |
|---|---|
| 凭据管理 | 多凭据、Token AES-256-GCM 加密落盘（AAD 绑定记录 ID）、添加即验证、**自动解析并绑定真实 `account_id`**、多账户 Token 可切换目标账户、Token 轮换 |
| 两步验证 | 面板登录支持 **TOTP 两步验证**（RFC 6238，30 秒 / 6 位）与一次性恢复码：任何角色都可在设置页自助启用/确认/禁用（禁用需当前密码 + 动态码或未用恢复码），并可重新生成恢复码（当前密码 + 下一步动态码或未用恢复码确认，旧恢复码立即作废、新码一次性显示）；密钥用卷内 `encKey` 加密（AAD 绑定用户 id），恢复码只存 SHA-256 哈希、动态码按时间步防重放；登录需「密码 + 动态码或恢复码」（缺码只返回 `totpRequired` 不签发令牌，错码计入既有登录限流）；管理员可在用户表中重置他人两步验证（非本人会轮换会话）；旧 `users.json` 与加密备份兼容（备份随包带走 `encKey`，包内不含明文密钥/恢复码） |
| 仪表盘 | 账户概览、域名总数/状态/套餐分布、CF 账户 ID |
| 多账户总览 | **跨全部凭据聚合**：域名数与激活率、请求总量/独立访客/带宽/缓存命中率/拦截威胁、逐账户指标行与 Top 域名标签、一键切换凭据/直达 DNS；支持近 7/30 天切换，服务端并发汇总（限流 4 并发、结果缓存 5 分钟、单账户最多 20 个域名），单个域名失败不影响整体 |
| 域名 / DNS | **新建域名**（域名 + 可选「同时扫描导入现有 DNS 记录」，创建后提示去注册商改 NS）与**删除域名**（输入域名二次确认，仅管理员可执行）；域名分页 + 搜索；**多选批量操作**（清缓存 / SSL 模式 / 开发模式 / 强制 HTTPS / 安全级别，逐项返回结果，单个域名失败不影响整批）；DNS 记录增删改查（A/AAAA/CNAME/MX/TXT/NS/SRV/CAA/HTTPS/SVCB）、**按类型联动表单**（仅 A/AAAA/CNAME 可代理，MX/SRV 需优先级）、**BIND/CSV 批量导入导出**（相对名称自动补全、解析预览、逐条失败回显）；**多选批量删除**（走 `dns_records/batch`：一次请求、一条审计，未知 id 不计入删除数）；**按类型 / 名称筛选**（走服务端查询参数，不是过滤已加载的那 100 条）；**批量改 TTL**（走 `dns_records/batch` 的 `patches`，一次往返，只动 TTL 不动记录本身）；**分页**（每页 100 条，翻页保留筛选；只有一页时不渲染翻页按钮）；**DNSSEC 管理**（查看状态/算法/摘要/DS 记录，启用/禁用，写区域归 `dns`） |
| Workers | 脚本列表、源码查看（`/content` 端点，原文返回）、multipart 模块化部署、删除；**路由增删查**；**运行配置诊断**（绑定 KV/R2/D1/队列、Cron、兼容日期）；**定时触发器（Cron）可编辑**（每行一条、前端校验 5 段、清空即删除）；**明文变量编辑**（提交完整 bindings，资源绑定不丢失）与 **Secrets 增删**；**版本历史与回滚**（列出各版本、标出当前部署，一键把流量 100% 切回旧版本——CF 的回滚本质是新建一次指向旧版本的部署，当前版本仍留在历史里可再切回）；**资源绑定编辑**（KV/R2/D1 以及 **Service（Worker 服务）/ Queue（队列）** 绑定新增/移除，Service 目标取自 Worker 脚本列表、Queue 目标取自 `/queues`，提交完整 `bindings` 并保留其它绑定与 Secret） |
| KV | 命名空间增删、键列表游标分页、键值读取/写入/删除、**多选批量删除键**（CF 只有单条删除：并发 4 放在服务端做，一次请求一条审计，失败逐条回报）、**按前缀筛选**（服务端 `prefix` 参数）；**批量导出 / 导入**（NDJSON 流式下载；导入先 `dryRun` 预检再确认，逐条失败明细，同名 key 覆盖，服务端并发 4 写入以避开浏览器逐个请求与写限流） |
| R2 | 存储桶增删；**桶内对象浏览/上传/下载/删除**：目录式导航（CommonPrefixes）、游标翻页、多文件上传、**多选批量删除**（一次请求多个 key，逐条回报成功/失败，失败清单不丢）、**复制 / 移动**（服务端 CopyObject，对象不经过浏览器，移动 = 复制 + 删源，**目标同名时先确认覆盖**）、短时效票据下载，**超过 32 MB 自动改用 S3 分片上传**（8 MB/片，失败自动 abort）。<br>**生命周期规则**：按前缀设置到期删除、中止未完成分片，可启停/删除（CF 的 PUT 是整体替换，界面每次提交完整列表，不会把别的规则顶掉）；**自定义域**：绑定/启停/解绑，域名所属站点可自动识别（从长到短试后缀，匹配到你就有的那个站点），托管域 `*.r2.dev` 只读展示；**桶 CORS 策略**：按桶管理浏览器跨域规则（origins 支持 `*` 或 `scheme://host[:port]`、最多一个通配符且不含路径；methods 限 GET/PUT/POST/DELETE/HEAD；headers / exposeHeaders / maxAgeSeconds 0–86400），`PUT .../cors` 整体替换并保留规则 `id`、清空走 `DELETE`，前后端同源校验、写入落审计。<br>对象操作走 R2 的 S3 兼容接口，需另配 **Access Key / Secret**（与 API Token 不同），签名由**手写 SigV4** 完成，密钥加密落盘；生命周期与自定义域走普通 API Token，与 S3 凭据无关 |
| D1 | 数据库增删、在线 SQL 控制台 |
| Pages | 项目列表、部署历史；**新建项目 / 按分支触发部署 / 删除项目**；**部署生命周期**：查看部署详情与构建日志（阶段列表、构建配置、`history/logs`）、**回滚生产**到旧的成功生产部署（`confirmDanger`，标出当前生产）、**重试**失败/取消的部署、**删除**非最新分支的预览部署（生产与最新分支部署不显示删除）；**自定义域名**（绑定 / 状态与证书 / 重新校验 / 解绑，附 CNAME 指向提示）；**项目设置**（`GET`/`PATCH /pages/projects/:name`：生产分支、构建配置 `build_command`/`destination_dir`/`root_dir`/`build_caching` 合并提交保留其它字段、production/preview 环境变量明文/密钥增改删；密钥只写不回显、留空不修改、删除置 `null`，前后端同名校验）。不支持上传文件内容——Direct Upload 需要 BLAKE3 哈希与 multipart 资产上传，无法在本机离线验证，明确不做（Git 集成仍由 Cloudflare 侧仓库绑定） |
| 流量分析 | 近 7/30 天请求量、独立访客、缓存命中率、带宽、拦截威胁；每日柱状图 + 明细表（GraphQL Analytics） |
| Email 路由 | 启用 / **停用** Email Routing、目标地址管理（新增 / **删除** / 验证状态）、转发规则增删、**就地编辑**与**启停**（PUT 单条，保留优先级）、Catch-all 兜底规则 |
| 缓存 | 全量清除（输入域名二次确认）、按 URL / Tag 清除 |
| 缓存规则 | Cache Rules 图形化：表达式 + 缓存开关 + Edge/浏览器 TTL 模式与秒数；支持**就地编辑**（PATCH 单条规则，回填原值，不改变规则位置）、启停与删除（Rulesets API） |
| 页面规则 | Page Rules 兼容层：URL 通配匹配 + 7 类动作（强制 HTTPS / SSL 模式 / 缓存级别 / Edge 与浏览器 TTL / 转发 URL / 安全级别），按优先级排列、启停、删除；**就地编辑**（PUT 单条规则，保留原 priority 与启停状态——删除再新建会把规则顶到最前面，这正是需要编辑入口的原因）；明确提示其**优先级高于 Cache Rules** 且已被 Rules 取代 |
| 重定向 / 重写 | Rulesets 两个 phase：**动态重定向**（`http_request_dynamic_redirect`：表达式 + 状态码 301/302/307/308 + 目标 URL（仅接受 `http(s)://`）+ 是否保留查询串）与 **URL 重写**（`http_request_transform`：表达式 + 以 `/` 开头的静态重写路径）；列表、新增、**就地编辑**（PATCH 单条，顺序不变）、启停与删除（需确认）；无规则集时 `POST /rulesets` 创建入口规则集；Rulesets 写端点未登记写区域，仅管理员可操作（editor 置灰且服务端 403） |
| 转换规则（头修改） | Transform Rules 请求/响应头修改（`http_request_late_transform` 发往源站、`http_response_headers_transform` 返回访客）：每条规则 = 表达式（默认 `true`）+ 描述 + 多条 Header 修改行（名、操作 set/add/remove、静态值或 Cloudflare Rules 表达式）；列表 / 新增 / **就地编辑**（PATCH 单条，顺序与启停不变）/ 启停 / 删除（需确认），无规则集时 `POST /rulesets` 建入口；服务端与前端同源校验：Header 名 token 格式、禁止 `cf-`/`x-cf-`（仅请求可 remove `cf-connecting-ip`）、响应禁改 `server`/`eh-cache-tag`/`eh-cdn-cache-control`、`set-cookie` 只能 add、请求禁 set/add `cookie`/`x-forwarded-*`/`true-client-ip`/`x-real-ip`；写端点未登记写区域，仅管理员可用（editor 置灰且服务端 403），写操作落审计 |
| 源站规则（Origin Rules） | Rulesets `http_request_origin`（action `route`）：按表达式覆盖回源目标——源站主机与端口（`action_parameters.origin.{host,port?}`）、回源 Host 头（`host_header`）、SNI（`sni.value`），至少填一项；列表 / 新增 / 就地编辑（PATCH 单条，完整提交 `action_parameters` 以清掉被移除的覆盖项，保留顺序与启停）/ 启停 / 删除（需确认），无规则集时 `POST /rulesets` 建入口；服务端与前端同源校验主机名/IPv4 与端口 1–65535；保存后对匹配流量立即生效；写端点未登记写区域，管理员专属（editor 置灰且服务端 403），写操作落审计 |
| SSL / 设置 | SSL 模式（off/flexible/full/strict）、安全级别、Always Use HTTPS、自动 HTTPS 重写、开发模式；**TLS 扩展**（最低 TLS 版本 1.0–1.3、TLS 1.3 / 0-RTT、机会性加密）与 **HSTS**（enabled / max_age / include_subdomains / preload / nosniff 按嵌套对象保存；`editable:false` 的设置只读提示）；**常用设置扩展**：浏览器完整性检查 / Email 地址混淆 / 防盗链 / Brotli / HTTP/3 / WebSocket / IPv6 / Rocket Loader / WebP 开关，缓存级别与图片优化（Polish）选择，浏览器缓存 TTL 与质询放行时长数值项（范围校验；每项均按 `/settings` 的 `editable:false` 只读置灰，套餐受限设置由上游回显错误） |
| 防火墙 | **Rulesets 自定义规则**（替代已弃用的 firewall/rules）：查看/新增/**就地编辑**（PATCH 单条，顺序不变）/删除，命中顺序说明 |
| 速率限制 | **WAF 速率限制规则**（Rulesets `http_ratelimit` phase）：按来源 IP（`ip.src`）计数，配置表达式、动作（block / managed_challenge / js_challenge）、阈值（`requests_per_period`）、周期（10 秒–1 小时）与缓解时间（`mitigation_timeout`）；列表、新增、**就地编辑**（PATCH 单条，顺序不变）、启停与删除（需确认）；无规则集时自动创建 `http_ratelimit` 入口规则集；免费版通常仅支持 10 秒周期与 1 条规则，其余组合由上游按套餐校验并回显错误 |
| WAF 托管规则集 | **Rulesets `http_request_firewall_managed` phase**：读取账户级托管规则集目录（`GET /accounts/:cfAccount/rulesets`，过滤 `kind=managed`，如 Cloudflare Managed Ruleset / OWASP Core Ruleset）与当前域名已部署的 `execute` 规则；选择托管规则集 + 表达式（默认 `true`）+ 描述部署（无入口规则集时 `POST /rulesets` 创建并带首条规则），规则列表显示描述/托管规则集名称/表达式/状态，支持**就地编辑**（PATCH 仅更新表达式/描述，保留 `action_parameters` 的 id/version/overrides 与顺序）、启停（完整提交保留 `action_parameters`）与移除（需确认）；部署对匹配流量**立即生效**；Rulesets 写端点未登记写区域，仅管理员可操作 |
| API 控制台 | 透传任意端点，含请求历史、插入 Account/Zone ID、响应复制；令牌/成员管理端点默认拦截 |
| 用户与角色 | **多用户 + 细粒度授权**：`admin`（全部读写）、`editor`（**按区域可写**：DNS / 缓存与规则 / Workers / KV / R2 / D1 / Pages，未列出的操作一律拒绝）与 `viewer`（只读）；只读账号可按**凭据范围**（全部 / 指定若干条）与**域名范围**（全部 / 仅勾选的若干域名 / **通配模式** `*.example.com`）双重授权，各维度相互独立，id 白名单与通配模式取**并集**；列表、总览、代理、R2、分析均按范围过滤，越权访问返回 403；用户增删、改密、启停、角色升降；新用户首登强制改密；会话版本**按用户隔离**（改密/登出/禁用只影响本人）；始终至少保留一个启用的管理员 |
| 审计日志 | **服务端检索**：关键词（域名/路径/用户/桶名/IP）、动作、凭据、成功/失败、时间范围组合过滤 + 分页；动作分布下拉框；**导出 CSV**（UTF-8 BOM 便于 Excel 打开、公式注入防护）。**按大小自动轮转**（默认 8 MB × 保留 5 份），检索跨分片进行，页面显式标出「回溯 N 行 · 窗口起止日期」，被淘汰的更早记录不会再假装存在。每条记录另带 `p`/`h` 字段构成**防篡改哈希链**：改一行或删中间一行都会断链，`GET /api/audit/verify` 能定位到第几行（老记录标为 legacy，不冒充已验证）；**尾部截断与整份删除**由独立的链尾锚点 `data/audit-anchor.json`（应有多少条、尾哈希是什么）对账发现——哈希链本身只能发现"中间被改"，发现不了"后面被砍" |
| 告警 | 规则化 Webhook 推送：**证书即将到期**（天）、**流量突增**（当日 / 前 7 日均值倍数）、**5xx 错误率**（%）、**Worker 异常率**（%，按脚本分别统计；调用量低于 `ALERT_WORKER_MIN_REQUESTS` 的脚本不判定，避免「3 次错 2 次 = 66%」的噪声，也不需要 `Zone:Read` 权限——它查的是账户级数据集）。定时评估（默认 10 分钟）、按规则冷却（默认 30 分钟，投递失败不消耗冷却）、**投递失败自动重试**（默认 3 次，15s → 60s → 240s 退避，每次尝试都写入历史并标 `第 N 次重试`；队列在内存里，重启即清空）、可绑定全部或指定凭据；`X-CFConsole-Signature`（兼容旧接收方）与 `X-CFConsole-Signature-V2`（HKDF 派生独立密钥）双签名均可被接收方独立验真（见 §五「告警 Webhook 签名」）；「立即评估」与单条「测试」支持手动触发 |
| 告警历史 | **时间线留痕**：只在「命中且投递成功 / 投递失败 / 评估失败 / 无可用凭据」时记录（每轮都未命中的正常状态不写入，否则时间线会被噪声冲掉）。可按规则、结果筛选与分页，**导出 CSV**；规则删除后历史仍然保留——这正是留痕的意义。同样按大小轮转（默认 2 MB × 3 份） |
| 备份与恢复 | **加密迁移包**：一个文件带走全部用户、凭据（密文）、授权范围与告警规则。整包用操作方提供的口令加密（scrypt 派生 + AES-256-GCM，KDF 参数随包保存），**包内没有明文 Token**。恢复分三步：检查（只读校验口令与结构，展示「备份内 vs 当前实例」规模对照）→ 输入 `RESTORE` 确认 → 覆盖。覆盖前自动快照到 `data/pre-restore-*`（保留最近 3 份）；恢复后**轮换 jwtSecret 与所有会话版本**，旧会话立即失效 |
| 定时自动备份 | 把上面那个加密包**按周期推到 S3 兼容存储或 WebDAV**（S3 走手写 SigV4：R2 / AWS S3 / MinIO；WebDAV 走 PROPFIND/MKCOL/PUT/DELETE + Basic 认证：Nextcloud / NAS / mod_dav，前缀目录不存在会自动逐级创建）。两套配置同时保留，切目标不用重填；备份间隔、保留份数、对象前缀可配；每次上传后按份数**淘汰旧对象**（只删本前缀下形如 `cf-console-backup-*.cfbackup` 的对象，绝不碰别人的文件）。口令与 S3 Secret 都用主密钥加密后落盘（AAD 分别绑定 `autobackup:pass` / `autobackup:s3`），**接口只回「有没有配」与脱敏后的 Access Key，永不回显明文**；口令也可由 `AUTOBACKUP_PASSPHRASE` / `_FILE` / **`_CMD`（执行命令向 KMS 取）** **从容器外注入**——那样数据卷里没有口令，拷走整卷也解不开远端备份（此时界面口令框自动置灰）。「测试连接」只做一次只读列举；失败只记在 `lastRun` 与审计里，不影响主服务 |
| 健康检查 | **liveness 与 readiness 分开**：`/api/health` 只回答「进程还能不能处理请求」，**不落盘、毫秒级**（Docker HEALTHCHECK 用它）；`/api/ready` 才检查依赖（数据目录可写），真实落盘探测由后台每 60 秒跑一次，请求路径只读缓存，所以恒为毫秒级。语义混用的后果很具体：探活路径里写盘，在慢盘/带实时扫描的宿主机上单次要 2.5 秒，而 HEALTHCHECK 超时是 5 秒——容器会被周期性判成不健康 |
| 安全与运维 | 会话 12h + **改密/登出即全端失效**、scrypt 密码哈希与策略、登录双维度限流、操作审计日志、CSP/XFO 等安全响应头、容器非 root + 只读根文件系统、**Webhook 默认拒绝私网地址**（防 SSRF / DNS rebinding）、**进程级异常分级处置**（同步异常优雅退出、未处理的 Promise 拒绝只记录，不让一个请求的疏漏变成整站退出） |
| 可观测性 | `GET /api/metrics` 输出 Prometheus 文本格式：运行时长、请求总数与状态类分布、**最近 512 次请求的 p50/p95/p99**、就绪状态、凭据/用户/告警规则规模、自动备份上次成功时间。只暴露聚合值，不按域名或凭据打标签。默认仅管理员可读；设 `METRICS_TOKEN` 后可用 Bearer 匿名抓取。另有**写操作令牌桶限流**（`WRITE_RATE_PER_MIN`，按「IP + 用户」），补上登录之后唯一的节流空白 |

## 三、快速开始

```bash
cd cloudflare-console
cp .env.example .env
# 必填 ADMIN_PASSWORD（≥10 位，含字母与数字）
docker compose up -d --build
# 打开 http://127.0.0.1:8091
```

未在 `.env` 中设置 `ADMIN_PASSWORD` 时，compose 会**拒绝启动**；若直接 `docker run` 且未提供密码，应用会生成随机初始密码并**只打印一次**：

```bash
docker logs cloudflare-console | grep -A3 "初始管理员"
```

不使用 Docker：

```bash
node server/index.js      # 零依赖，无需 npm install
npm test                  # 955 项冒烟测试（内置 CF 桩、S3 桩与 Webhook 接收端，离线可跑；--grep <正则> 可聚焦断言）
npm run check             # 语法检查 + 运行时自检（入口可导入/随机端口、时钟注入）
npm run deploy:check      # 部署面自检（Dockerfile / compose / .env.example / README / 代码是否对齐）
```

### 搬到另一台机器（或灾难恢复）

数据卷里存的是**用 `config.json` 里 `encKey` 加密**的 Token，所以「只拷 accounts.json」是没用的。正确姿势：

```bash
# 1. 旧实例：设置 → 备份与恢复 → 填一个口令 → 下载 .cfbackup
# 2. 新实例：正常启动（可以先保持空数据），设置 → 备份与恢复 → 选文件 + 同一口令 → 检查 → 输入 RESTORE
```

恢复会**整包覆盖**用户、凭据、授权与告警规则，并轮换 `jwtSecret`：所有人都要用**备份时的那套账号密码**重新登录。
备份包用口令加密而不是依赖 `ENCRYPTION_KEY`，所以**换机器、换密钥环境变量都不影响**——但**口令丢了备份就作废**，服务端不保存也不可重置。

配了「自动备份」之后，恢复就更省事了：去对象存储把最新那份 `cf-console-backup-*.cfbackup` 下载下来，
用**自动备份时设的那个口令**在新实例上恢复即可（两条路径用的是同一种包格式）。

## 四、Token 权限建议

在 [dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens) 创建：

```
Zone    · Zone: Read / Edit              Zone    · Zone Settings: Read / Edit
Zone    · DNS: Edit                      Zone    · Zone WAF: Edit
Zone    · Cache Purge: Purge             Zone    · SSL and Certificates: Edit
Account · Workers Scripts: Edit          Account · Workers KV Storage: Edit
Account · Workers R2 Storage: Edit       Account · D1: Edit
Account · Cloudflare Pages: Edit         Account · Account Settings: Read（自动识别 Account ID）
```

## 五、架构

```
浏览器（public/ 原生 ES Module SPA，hash 路由，无构建、无打包器）
  ├─ js/shell.js  外壳：侧栏/顶栏布局 · 渲染世代号 · 重试绑定（core ← shell ← views ← app，单向）
  ├─ js/lib/     基础设施分模块：core-base（状态/API/格式化/Toast）· dialogs（弹窗/确认/域名选择）· audit-format（审计标签/摘要/分页）
  ├─ js/core.js  公共基础设施组装层（再导出 lib/* + 登录页/导航/下载等辅助）
  ├─ js/views/   按域页面模块：dashboard / accounts / dns / cache(+cache-page-rules) / tls / firewall(+firewall-rules / firewall-ratelimit / firewall-managed) / workers / kv / r2(+r2-dialogs) / zones / email / console / settings(+settings-users/settings-backup) / audit / alerts / d1 / pages(+pages-domains / pages-deployments / pages-settings) / rules(+rules-redirect / rules-rewrite) / transform(+transform-origin)
  ├─ app.js      入口模块（`<script type="module">`，156 行）：路由表与启动引导，按域 import 视图
  └─ js/dns-tools.js  BIND/CSV 解析（普通脚本挂到 window.DNSTools，同一份代码可被 Node 单测复用）
  │  Authorization: Bearer <HMAC 会话令牌>
  ▼
Node HTTP 服务（server/，仅 node: 内置模块）
  ├─ index.js   安全响应头 / 静态资源（ETag）/ 优雅退出
  ├─ router.js  API 入口：登录限流 · 首登强制改密 · 写操作节流 · 只读角色/写区域 · 细粒度凭据授权 → 按域注册表分发
  ├─ routes/    按域路由模块（public/session/users/accounts/audit-kv/backup/ops/r2/proxy + index.js 注册表；共享 http/r2-shared/helpers）
  ├─ store.js   持久化门面（原子写 + fsync + .bak 备份 + 损坏 fail-fast（0600）· 凭据范围与域名通配规则解析 · JSONL 轮转与跨分片检索 · 告警规则持久化）
  ├─ store/     分域模块：fsx（原子写/多文件事务）· config（装载/恢复/encKey）· zone-patterns · accounts · users · jsonl（轮转/哈希链/锚点）· audit · alerts · backup
  ├─ zoneaccess.js  域名授权统一判定（id 白名单 ∪ 通配模式）· id → 域名 反查缓存（fail-closed）
  ├─ zone-scan.js  受限账号域名列表翻页编排（首页探 total_pages，余页有界并行；页序/首错/上限语义不变）
  ├─ backup.js  加密备份包（口令 → scrypt → AES-256-GCM）· 恢复前校验、快照与会话轮换
  ├─ autobackup.js  定时把加密包推到 S3 兼容存储 · 按份数淘汰 · 口令与 Secret 二次加密落盘
  ├─ alerts.js  告警评估引擎（证书/流量/5xx）· 冷却窗口 · HMAC 签名 Webhook · SSRF 防护
  ├─ webdav.js  WebDAV 备份目标（PROPFIND/MKCOL/PUT/DELETE · Basic 认证 · 只读响应上限）
  ├─ logforward.js  审计/告警历史外发（NDJSON 一条一请求 · 内存 FIFO · 指数退避 · SSRF 防护 · HMAC 签名）
  ├─ pinned-post.js  出站共用「有界请求/响应」骨架 `boundedRequest`/`postBounded`（超时/错误/关闭 settle 兜底；告警与日志外发 8KB，WebDAV 保留 2MB/任意方法/私网差异）
  ├─ crypto.js  scrypt(N=2^16, 异步) · AES-256-GCM(AAD) · HKDF · HMAC
  ├─ cf.js      Cloudflare API 客户端（二进制安全、大小上限、头透传）
  └─ s3.js      R2 的 S3 客户端（手写 SigV4、ListObjectsV2 XML 解析、流式下载）
  │
  ├─ Authorization: Bearer <解密后的用户 Token>  ──▶ api.cloudflare.com/client/v4
  ├─ Authorization: AWS4-HMAC-SHA256 …          ──▶ <account_id>.r2.cloudflarestorage.com
  └─ POST + X-CFConsole-Signature(-V2) …        ──▶ 告警 Webhook（默认拒绝私网地址）
```

数据卷 `/app/data`：`config.json`（全局密钥、会话盐值）、`users.json`（用户、角色、口令哈希、各用户会话版本）、`accounts.json`（加密 Token、`cfAccountId`、加密的 R2 密钥）、`alerts.json`（告警规则与最近一次评估结果）、`autobackup.json`（自动备份的计划、对象前缀与**加密后的**口令 / S3 凭据、最近一次运行结果）、`.ready-probe`（就绪检查每 60 秒覆盖写一次的写入点，十几字节）、`audit.jsonl` + `audit.N.jsonl`（操作审计及轮转分片）、`alert-runs.jsonl` + `alert-runs.N.jsonl`（告警历史及分片）。每次写入状态文件都会把上一版留在同目录的 `.bak`；每次从备份恢复前还会把当时的 4 个状态文件（不存在的文件不会凭空创建，比如全新实例上还没有 `accounts.json`）复制到 `pre-restore-<时间戳>/`，只保留最近 3 份。

两个 JSONL 都是**追加型 + 按大小轮转**：`rename` 在同一分区内原子完成，不会出现半截文件；读取时按「当前文件 → 1 → 2 …」从新到旧拼接，遇到序号断档即停止探测。

### 前端为什么不打包

`public/` 是浏览器**直接加载**的 ES Module：`index.html` 用 `<script type="module" src="app.js">` 引入入口，入口再 import 各域视图与 `./js/core.js`（公共基础设施组装层）。没有 webpack / vite / babel，因此没有 `node_modules`、没有构建步骤、没有 source map 对齐问题——`docker build` 只复制文件。

代价与对应做法：

- **模块图不能成环**。`core.js` 里的弹窗和布局会用到"跳转到某个视图"，但路由在 `app.js` 里；直接反向 `import` 就成环（浏览器报 `Cannot access before initialization`）。解法是**回调注入**：`core.js` 暴露 `setNavigate(fn)`，入口在定义完 `render` 后注册进来，`core.js` 只持有一个初始为空的函数引用。
- **`node --check` 检查不了 import 解析**：它只做单文件语法检查，`import { toast } from './js/core.js'` 里名字写错照样"通过"，到浏览器里才白屏报 `does not provide an export named`。所以 `deploy:check` 里做了一层静态对账：把 `app.js` 的 import 列表和 `core.js` 的 `export {...}` 列表取出来比对，并检查 `core.js` 是否反向出现了视图函数名（成环的早期信号）。
- **不手写缓存戳**：`index.html` 不拼 `?v=N`，入口与子模块统一靠静态资源响应的 `Cache-Control: no-cache` 与含 `mtime` 的 `ETag`——浏览器每次都会回来要 304 或新字节，改前端不必手工递增版本号。
- **`type="module"` 自带 defer**，普通脚本（`js/dns-tools.js`）在它之前执行完毕，所以模块里可以直接用 `window.DNSTools`。


### 告警 Webhook 签名（V1 兼容 + V2 密钥域分离）

每次投递带两个 HMAC-SHA256 头，签的都是请求体原文（`JSON.stringify(event)`），格式 `sha256=<hex>`：

- `X-CFConsole-Signature`：旧头，密钥 = `config.json` 的 `jwtSecret`（与 JWT 会话共用同一把 key，保留至少一个 minor 周期以兼容既有接收方）。
- `X-CFConsole-Signature-V2`：新头，密钥 = `HKDF-SHA256(ikm=jwtSecret, salt=空, info="cf-console:webhook-signature:v2")` 的前 32 字节（独立派生，不再共享 JWT 签名密钥）。接收方可用同一派生公式独立验签：

```js
const key = Buffer.from(crypto.hkdfSync('sha256',
  Buffer.from(jwtSecret, 'utf8'), Buffer.alloc(0),
  Buffer.from('cf-console:webhook-signature:v2', 'utf8'), 32));
const expected = 'sha256=' + crypto.createHmac('sha256', key).update(rawBody).digest('hex');
```

迁移：接收方改验 `X-CFConsole-Signature-V2` 即可；确认全部切换后再择期移除旧头。注意**恢复备份会轮换 `jwtSecret`**，两套签名会同时变化——接收方应把 `jwtSecret`（或其派生密钥）与备份口令一并保管/轮换。

## 六、安全模型（请务必阅读）

**已实现**：Token 与 R2 密钥仅以密文落盘且不回传前端（AAD 分别绑定 `账户id` 与 `账户id:r2`，防止密文跨记录搬运）；会话令牌 HMAC 签名 + **按用户隔离的版本号**（改密/登出/禁用立即失效该用户全部会话，不影响他人）；登录限流（`(IP, 用户名)` 双维度锁定；全局闸门只作用于**失败响应**并按 `/24` 网段聚合，所以别人刷错口令不会把正确口令一起挡在门外；TTL 清理）；恒定时间密码校验（消除用户名枚举）；密码策略（长度/复杂度/弱口令/不得含用户名）；**只读角色在服务端强制拦截**所有非 GET 请求（前端置灰只是体验层）；**域名范围同样在服务端强制执行**——受限账户访问未授权域名的 `/zones/<id>/…` 一律 403，域名列表由服务端过滤并同步修正分页元数据，`/graphql` 透传对受限账户直接关闭（`zoneTag` 藏在请求体里无法静态校验）；通配模式以**域名**判定、id 白名单以 **id** 判定，两者取并集，且判定失败一律**拒绝**（fail-closed）；**备份包**用操作方口令重新包裹（scrypt 派生 + AES-256-GCM，AAD 绑定格式版本，KDF 参数钳制防内存放大），包内不含明文 Token；恢复必须**先校验后动盘**——口令、包结构、用户/凭据唯一性、至少一个启用管理员全部过关才写，覆盖前自动快照，恢复后**轮换 `jwtSecret` 且换掉每个用户的 `sessionVersion`**（否则恢复一份旧备份会让早就吊销的会话重新生效）；**自动备份**的口令与 S3 Secret 用主密钥**二次加密**后落盘（AAD 分别绑定 `autobackup:pass` / `autobackup:s3`，密文不能跨用途搬运），接口只回「是否已配置」与**脱敏**后的 Access Key，口令与 Secret 永不回显；口令可改为**容器外注入**（`AUTOBACKUP_PASSPHRASE` / `_FILE`），注入后数据卷里既无明文也无密文、界面口令框置灰、且注入值同样要过口令策略（不能借注入绕过弱口令检查）；上传走内存 Buffer、不落临时文件；淘汰只删本前缀下匹配 `cf-console-backup-*.cfbackup` 的对象（不给「误删同桶其他文件」留口子）；R2 下载使用**短时效、绑定单一对象**的 HMAC 票据，避免把会话令牌放进 URL；R2 端点强制 https 且禁止携带路径/凭据（`R2_ALLOW_INSECURE` 仅用于本地测试）；CSP + `X-Frame-Options: DENY`（防点击劫持）；危险操作服务端审计 + 前端输入式确认；令牌管理端点默认阻断；通用代理的路径**先归一化再判定**，且口径逐条写死：`%5C`/`%2e` 与任何位置出现的 `%25` 直接 400（`%25` 是二次解码入口，错误文案直接指向 wrangler）；**`%2F` 只在 KV 单键值段放行**（`/accounts/<a>/storage/kv/namespaces/<ns>/values/<key>`，CF 要求 key 整段 URL 编码，key 里带 `/` 是常态），其余路径段一律 400；编码分支解码后仍按**段**检查 `.`/`..`，未编码分支同样按段判定——所以 `values/config..bak`、`release..notes` 这类合法键名不再被误拒，而 `x%2F..%2Fuser%2Ftokens` 仍然 400；连续斜杠（`//`）直接 400（不归一化后放行）；安全判定与最终转发的必须是同一个路径；**新账号首登强制改密是服务端事实**：未改密时除 `GET /me`、`POST /password`、`POST /logout` 之外的 API 一律 `409 { code: "MUST_CHANGE_PASSWORD" }`，前端据此把用户钉在设置页（而不是只弹一句提示）；**Webhook 目标默认拒绝私网/回环地址，并在投递时钉住已校验的解析结果**（防 DNS rebinding 把校验与请求指向不同主机）；审计 CSV 做公式注入转义（`= + - @` 开头的内容加前缀）避免在 Excel 中被当作公式执行；容器非 root、`read_only`、`cap_drop: ALL`。

**已知边界**：

1. **数据卷泄露 ≈ Token 泄露**。若未显式设置 `ENCRYPTION_KEY`，密钥保存在同一数据卷的 `config.json` 中（0600）。若要抵御"整卷被拷走"，必须通过环境变量/密钥文件注入 `ENCRYPTION_KEY` 并将其与数据卷分离存放。
2. **默认只监听 `127.0.0.1`**。公网访问必须经反向代理并启用 TLS；明文 HTTP 会暴露登录密码与 Bearer 令牌。
3. **会话存于 localStorage**（因零构建、无同源 Cookie 依赖）。当前所有 `innerHTML` 拼接均经 `esc()` 转义且未发现注入点，但若与其他应用**混布在同一 Origin**，对端 XSS 可读取令牌。建议独立域名部署。
4. **域名范围是「路径级」守卫，不是 Token 级隔离**。受限账户的 `/zones/<zone_id>/…` 类端点、`GET /zones` 列表、`/api/analytics`、总览与批量操作都会按允许清单校验（列表还会同步修正 `result_info`，否则前端会以为还有下一页）；但**账户级资源**（R2 / Workers / KV / D1 / Pages / Email Routing）本来就不按域名划分，不受域名范围约束。另外，把域名放进**请求体**的端点（如 `/graphql` 的 `zoneTag`）无法在不解析语义的前提下静态校验，因此对受限账户**直接关闭** `/graphql` 透传——这也是为什么流量分析走 `/api/analytics/:accId` 而不是让前端直连 GraphQL。要做到密码学级别的隔离，请叠加使用「凭据范围」+ 在 Cloudflare 侧创建**只授权了目标域名的 Token**。
   通配模式的语义**与 DNS 一致**：`*.example.com` 命中 `a.example.com` 与 `a.b.example.com`，但**不命中** apex `example.com`（要覆盖 apex 就再填一条精确模式 `example.com`）；后缀必须带点，`notexample.com` 不会被 `*.example.com` 命中。通配判定需要把 zone id 反查成域名，结果缓存在内存（`ZONE_NAME_TTL_MS`，默认 10 分钟）；缓存冷且上游报错或无权限时**判为拒绝**，不会因为"暂时查不到"而放行。非法模式在服务端会被**静默丢弃**（不阻塞其他条目，也不会放大凭据范围）。
   只读账户被统一拦截所有非 GET 请求，其中「语义上是读」的两个例外已显式放行：`POST /api/analytics/:accId`（GraphQL 协议只接受 POST）与 `POST /api/r2/:id/ticket`（下载票据）；D1 的 SQL 查询（POST）会改数据，仍然禁用。
5. **R2 对象经本服务中转**：下载不暴露预签名 URL，代价是流量经过你的服务器（`/api/r2/...` 不计入 Cloudflare 出口流量，但会计入服务器带宽）。分片上传时每个分片在内存中缓冲（默认 32 MB），并发上传会叠加内存占用。
6. **告警是「轮询式」而非「实时」**：默认每 10 分钟看一次日粒度数据，因此告警延迟本身就有数分钟到数十分钟；数据来自 Cloudflare Analytics，免费套餐的日粒度接口有延迟属正常。Webhook 载荷会带上**域名/脚本名与请求量等业务数据**，请只指向可信接收端。投递失败会**在内存队列里有限次重试**（`ALERT_RETRY_MAX` 默认 3 次，退避 ×4，用尽即停并留痕）——它不是可靠队列：进程重启就丢，且重试用的是**首次评估时的那份载荷**（不重新取数，避免内容漂移）；冷却只在投递成功后才生效，所以最坏情况下一次真实故障会重试到用尽，而不是被冷却吃掉。Worker 异常率走账户级数据集，**每 10 分钟**看的是滚动 24 小时的调用/错误计数，因此它反映的是「近一天的错误占比」而不是「刚刚那几分钟」——分钟级定位请用 `wrangler tail`。
7. **日志只保留「最近一段」**：审计与告警历史按大小轮转，默认总量约 `8 MB × 6` 与 `2 MB × 4`，超出保留份数的更早记录会被直接删除（磁盘不会无限增长，代价是历史不完整）。检索还有单次回溯行数上限（审计默认 5 万行），页面会显示实际窗口的起止日期——**「没有匹配」不等于「没发生过」**。需要长期归档请在轮转之外另做采集（如定期导出 CSV）。
8. **备份包 ≈ 全部凭据**：包里带着 `encKey`（否则 Token 解不开），唯一防线就是那个**导出口令**——口令弱等于把 Token 拱手让人，请把包和口令分开保存。同理，`pre-restore-*` 快照与每次写盘产生的 `.bak` 会留下**旧凭据的密文**：删掉某条凭据不等于它的密文从磁盘消失，需要彻底清除时请手动删除这些目录与文件。备份**只含状态**（用户/凭据/授权/告警规则），不含审计与告警历史——那些是流水账，恢复它们没有意义，要归档请单独导出 CSV。
9. **自动备份的口令默认与主密钥同卷**：不注入 `AUTOBACKUP_PASSPHRASE(_FILE)` 时，口令被加密存在 `autobackup.json` 里，"有数据卷 + 有 `ENCRYPTION_KEY`"的人就能解开远端那些包——这是默认配置的定位（**防手滑、防机器挂掉**），不是防「服务器整机被拿下」。要抵御后者，把口令注入到容器外（见环境变量表）：这一步之后卷里既没有口令明文也没有密文，拷走整卷只能得到一堆解不开的包。另外请在对象存储侧把 Access Key 限制到**单个桶的读写**、并给桶配生命周期规则兜底：本服务只会删自己前缀下的备份对象，但如果有人把前缀改成 `""`，淘汰动作就会作用到桶内所有匹配命名的对象上。
   WebDAV 目标额外有一条：**只支持 Basic 认证**（明文凭据随每次请求发送），因此默认强制 https；`WEBDAV_ALLOW_INSECURE=1` 只应在完全可信的内网使用，否则等于把备份凭据交给链路上的任何人。
   `AUTOBACKUP_PASSPHRASE_CMD` 是**执行外部命令**：它以服务进程的权限、经 shell 运行，所以那条命令及其调用链必须可信、不被他人可写；脚本不要把口令打到 stderr（stderr 首行会进日志与错误信息）。它适合“口令只能由 KMS/密钥系统在运行时解出”的场景，但**没有在任何真实云 KMS 上验证过**——我们只验证了“执行命令、取第一行、过口令策略、用它加密并解开备份”这条链路，命令内部怎么跟 KMS 打交道属于你的部署责任。
   失败是**隔离**的：备份跑挂了只写 `lastRun` 与一条 `autobackup-run` 审计，不影响仪表盘、代理与告警；但也因此**没有重试队列**——下一次触发才会再试（间隔越短，故障窗口越小）。

10. **单进程假设**：状态（配置/凭据/用户/告警）是内存对象 + 全量落盘，**没有跨进程文件锁**。两个容器共享同一个数据卷会互相覆盖（表现为"改了又变回去"）。要扩容请在前面做水平扩展的反向代理分流到**同一实例**，或干脆不要多副本。
11. **哈希链只提供"可发现"，不提供"不可改"**：能改写数据卷的人可以整段重算链条。它的用途是让偷偷改一条变成必须伪造全部；要真正留证，得把链尾哈希抄到实例之外（备份对象名、外部日志、运维记录）。
12. **KV 的导出/导入按 UTF-8 文本处理**：值里的二进制字节（图片、压缩包）经过一趟 UTF-8 往返会被破坏，这类数据请用 `wrangler kv key` 或 S3 类工具搬运。导入单次上限 2000 条 / 8 MB，导出默认上限 2000 条（`?max=` 最大 10000），超出请分批。
15. **`editor` 是「按写区域授权」，不是「按资源细分」**：七块区域——DNS（记录与 DNSSEC）、缓存/缓存规则/页面规则、Workers（含回滚、域名级路由与 KV/R2/D1/Service/Queue 资源绑定编辑）、KV（命名空间/键值/导入）、R2（桶/对象/生命周期/自定义域/CORS）、D1（建库/删除/SQL）、Pages（建项目 / 触发部署 / 回滚 / 重试 / 删除部署 / 项目设置 / 删除项目）。区域由 `scope.writeAreas` 决定，**未登记的写端点一律拒绝**（新增功能不会因为忘了登记而自动对 editor 开放）；**新增区域的默认值是"不给"**——升级不会顺手放大既有账号的权限，必须由管理员显式勾选。它不能改用户、凭据、告警、备份，也不能改 **R2 的 S3 凭据**（那把密钥把数据指向哪个端点属于账户级信任，即便给了 r2 区域也仍然只有管理员能改）。界面上的置灰只是提示，真正的边界在服务端。界面侧的对应实现在 `public/js/write-guard.js`：一张「选择器 → 写区域」的规则表在每次渲染后统一下手，把当前角色改不了的控件置灰并把原因写进 `title`（写区域来自 `/me`，登录响应也带一份），所以 editor 不会再有"看得见、点了才 403"的按钮——但**置灰永远只是提示**，服务端仍逐请求判定。需要更细的隔离（比如「只能改某个域名的 DNS」）请叠加域名范围 —— 但注意**账户级资源本来就不受域名范围约束**（见边界 4）。
13. **R2 生命周期规则是「整体替换」，且界面只覆盖其中两种过渡**：CF 的 `PUT .../lifecycle` 用提交的数组替换全部规则，所以本面板每次都提交完整列表（删一条＝提交其余各条）；规则里我们只展开「到期删除」与「中止未完成分片」，`storageClassTransitions`（存储类转换）这类字段**原样保留、不展开编辑**——用别的工具设过的规则不会被这次保存清掉，但也没法在这里改。自定义域同理：域名所属站点自动识别失败时会要求手选，服务端不猜。这两块都走**普通 API Token**（需 `Workers R2 Storage: Edit`），与浏览对象用的 S3 凭据无关；它们属于**账户级资源**，因此不受域名范围约束（见边界 4）。**桶 CORS 策略**同理属于账户级配置：每条规则 `{allowed:{origins,methods,headers?}, exposeHeaders?, maxAgeSeconds?, id?}`，`PUT .../cors` 整表替换、每次提交完整 rules 并保留 id，清空走 `DELETE`；origins 仅接受 `*` 或 `scheme://host[:port]`（最多一个通配符、不含路径），methods 限 GET/PUT/POST/DELETE/HEAD，maxAgeSeconds 0–86400，服务端先校验再转发并落审计（`r2-cors-set` / `r2-cors-clear`）。
14. **日志外发是「尽力而为」，不是可靠投递**：队列在内存里（默认 500 条），端点故障时队头不丢、指数退避重试（1s → 30s；网络/408/425/429/5xx 最多再试 `LOG_FORWARD_RETRY_MAX` 次，其余 4xx 判为永久错误立即丢弃；用尽后整批丢弃并累计 `dropped`，不占住后续批次），队列满则丢最旧的并同样累计 `dropped`；进程重启队列即清空。它解决的是「日志随轮转被删掉」，不是「一条都不能少」——要后者请接真正的采集器（Fluent Bit / Vector），本服务只负责把 JSON 行推出去。配置只能在环境变量里改、改完要重启：把「审计日志被指向了哪里」做成界面上一个可点的按钮，等于给入侵者留了最后一个关灯动作。端点默认只允许 https 公网地址（与告警共用 `ALERT_ALLOW_HTTP` / `ALERT_ALLOW_PRIVATE` 两个放行开关），解析结果钉住后再连接以防 DNS rebinding。外发只发生在这台服务器→你指定的接收端，不经 Cloudflare。

### 验证到什么程度（以及怎么自己验）

仓库里 **955 条断言全部跑在本地桩上**（`scripts/smoke/` 下的 `cf-stub.mjs` / `s3-stub.mjs` / `webhook-receiver.mjs`；`scripts/cf-stub.mjs`、`scripts/s3-stub.mjs` 供 live:check/image-check 等复用），没有任何一条打过真实的 Cloudflare。这件事必须说清楚，因为它决定了这些绿灯能证明什么、不能证明什么：

- **能证明**：面板内部的一致性 —— 路由、鉴权、写区域、审计、错误处理、渲染、批量操作的失败语义，以及"面板发出的请求"与"桩理解的请求"完全对得上。
- **不能证明**：Cloudflare 真的按桩的方式回应。桩是按官方文档写的，凡是文档表述含糊的地方（字段名、可选值、错误码、`batch` 的载荷形状），桩里就包含了我的**推断**。2026-11 的"桩方法白名单"就是这类问题的实例：桩当时对任何 HTTP 方法都回 200，于是"用错方法"的 bug 在测试里等于成功。

因此提供了 `scripts/live-check.mjs`，用**你自己的 Token** 对真实账户跑一遍：

```bash
CF_LIVE_TOKEN=<Read 权限的 Token>  npm run live:check        # 只读：32 项协议形状检查
CF_LIVE_TOKEN=<Token 含 Edit> LIVE_WRITE=1 npm run live:check # 另跑写检查（创建并清理一条 TXT）
npm run live:check:dry                                        # 干跑：对着本地桩跑一遍，不需要令牌
```

写检查只做一件事：在第一个域名下创建 `_cfconsole-live-*` 的 TXT 记录 → 用 `dns_records/batch` 的 `patches` 改 TTL → 读回确认 → 删除。它覆盖的是两个功能（批量改 TTL / 批量删除）共用的**最值得验一次**的载荷形状；脚本在 `finally` 里删除记录，失败时会把记录名打出来让你手动清理。CI 里会拒绝运行（`CI=1` 直接退出码 2）。

目前**只有文档推断支撑、尚未在真实账户验证**的假设。第三列是 `live:check` 的覆盖程度：✔ 能直接判定、◐ 只能报告观察到的字段形状、— 尚未覆盖。

| 假设 | 用在哪 | `live:check` | 若推断错了会怎样 |
|---|---|---|---|
| `POST /zones/:z/dns_records/batch` 接受 `{deletes, patches}` | DNS 批量删除 / 批量改 TTL | ✔ 写检查实测 | 批量操作整体 400，单条增删仍可用 |
| `GET /dns_records` 的 `result_info` 含 `total_count` / `total_pages` | DNS 分页 | ✔ 只读 | 分页按钮不出现或页数显示为 1 |
| `GET /keys?prefix=` 为服务端前缀过滤 | KV 前缀筛选 | ✔ 只读（用真实键名与不可能命中的前缀各试一次） | 筛选无效，列表仍返回全部 |
| `PATCH /rulesets/:rs/rules/:id` 需要提交完整规则 | 缓存 / 防火墙规则编辑 | ◐ 校验规则的 `id/action/expression/enabled` 是否齐备 | 编辑后部分字段被清空（提交前已做整体替换，风险有限） |
| `PUT /pagerules/:id` 保留 priority | 页面规则编辑 | ◐ 校验每条是否带 `priority` | 规则可能被移动优先级（面板显式回传 priority 以降低风险） |
| `DELETE /accounts/:a/email/routing/addresses/:email` 允许用邮箱当 identifier | Email 目标地址删除 | ◐ 报告 API 提供的标识字段（`id`/`tag`/`email`） | 删除报 4xx，应改用 `tag` |
| `GET /zones/:z/dnssec` 返回 `status` 与摘要字段；启用/禁用接受 `PATCH {status:'active'\|'disabled'}` | DNS 页 DNSSEC 管理 | ◐ 只读校验 `status` 并统计摘要字段齐全度（写形态需可写令牌，未纳入写检查） | 读取失败卡片显示「无法读取 DNSSEC 状态」但不影响 DNS 记录；状态字段名不符会把开关判错 |
| `GET /zones/:z/settings` 含 `min_tls_version` / `tls_1_3` / `opportunistic_encryption` 与嵌套的 `security_header.strict_transport_security`；写入为 `PATCH /settings/:name {value}` | SSL/TLS 设置扩展 | ◐ 只读校验设置集合字段与 HSTS 嵌套对象形状（实际保存需 Zone Settings Edit，未纳入写检查） | 缺字段会退回表单默认值；HSTS 若被当成标量回写会被上游 4xx 拒绝并回显错误、不会假装成功 |
| `GET /zones/:z/settings` 另含 `browser_check`/`email_obfuscation`/`hotlink_protection`/`brotli`/`http3`/`websockets`/`ipv6`/`rocket_loader`/`webp`（on/off）、`cache_level`、`polish`、`browser_cache_ttl`、`challenge_ttl`（数字），每项带 `editable` 标记 | Zone 设置扩展 | ◐ 只读校验存在键的取值类型与枚举/数值范围（缺失键按套餐差异容忍，写入需 Zone Settings Edit，未纳入写检查） | 字段缺失会退回表单默认值/不显示该行；不可编辑项若上游未标记 `editable:false`，保存会被 4xx 拒绝并在界面回显；`rocket_loader`/`polish`/`webp` 等受套餐与区域限制 |
| `GET /zones/:z/rulesets/phases/http_ratelimit/entrypoint` 规则的 `ratelimit` 含 `characteristics`/`period`/`requests_per_period`（可选 `mitigation_timeout`），写入为 `PATCH/POST/DELETE /rulesets/:id/rules/:ruleId` 完整规则提交 | WAF 速率限制规则 | ◐ 只读校验入口规则集与首条规则的 `ratelimit` 字段形状（创建/删除需 WAF Edit 令牌，未纳入写检查） | 缺字段或字段名不符会退回默认值或导致保存被上游 4xx 拒绝（卡片回显错误、不假装成功）；周期/条数套餐限制以实际上游返回为准 |
| `GET /zones/:z/rulesets/phases/http_request_dynamic_redirect` 与 `http_request_transform` 的 entrypoint 规则动作分别为 `redirect`（`action_parameters.from_value.{status_code,target_url.value,preserve_query_string}`）与 `rewrite`（`action_parameters.uri.path.value`）；无规则集时 `POST /zones/:z/rulesets` 携带 `{phase, kind:'zone', rules}` 创建入口 | 重定向 / URL 重写规则 | ◐ 只读校验两 phase 入口规则集与规则字段形状（写入需 Zone Rulesets Edit，未纳入写检查） | 字段名不符会退回默认值或保存被上游 4xx 拒绝并回显错误；`from_value` 与 `uri.path` 是嵌套对象，写成标量会被拒 |
| `GET /zones/:z/rulesets/phases/http_request_late_transform` 与 `http_response_headers_transform` 的 entrypoint 规则 action 为 `rewrite`，`action_parameters.headers.<Name>` 为 `{operation:'set'|'add'|'remove', value?|expression?}`；无规则集时 `POST /zones/:z/rulesets` 携带 `{phase, kind:'zone', rules}` | Transform 请求/响应头修改 | ◐ 只读校验两 phase 入口规则集与 rules[].action_parameters.headers 形状（写入需 Zone Transform Rules Edit，未纳入写检查） | 字段名不符会导致保存被上游 4xx 拒或读取回填不全；`headers` 是对象映射，写成数组会被拒；禁止头名以实际规则引擎限制为准 |
| `GET /zones/:z/rulesets/phases/http_request_origin/entrypoint` 规则 action 为 `route`，`action_parameters` 含 `origin.{host,port?}` / `host_header` / `sni.{value}` 至少一项；无规则集时 `POST /zones/:z/rulesets` 携带 `{phase, kind:'zone', rules}` | Origin Rules 源站覆盖 | ◐ 只读校验入口规则集与 rules[].action_parameters 覆盖项形状（写入需 Zone Origin Rules Edit / Transform Rules Edit，未纳入写检查） | 字段名不符会保存被上游 4xx 拒或回填丢覆盖项；PATCH 不完整提交 `action_parameters` 会遗留旧覆盖项影响回源 |
| `GET /accounts/:cfAccount/rulesets` 的 `result` 为规则集数组（托管规则集 `kind:'managed'` 带 `id`/`name`）；zone `GET /zones/:z/rulesets/phases/http_request_firewall_managed/entrypoint` 的 `execute` 规则形如 `{action:'execute', action_parameters:{id: <32位hex>, version:'latest', overrides?}, expression, description, enabled}` | WAF 托管规则集 | ◐ 只读校验账户目录形状（managed 项 id/name）与 zone 托管入口 execute 规则字段（部署/启停/移除需 Zone WAF Edit，未纳入写检查） | 若接口不返回 `kind` 或字段名不符，目录会为空、规则名会退化为规则集 ID；`action_parameters` 是嵌套对象，PATCH 若丢字段会改变部署的规则版本/覆盖项 |
| `GET/PUT/DELETE /accounts/:a/r2/buckets/:b/cors` 的 `result.rules` 每项形如 `{allowed:{origins,methods,headers?}, exposeHeaders?, maxAgeSeconds?, id?}`，`PUT` 为整表替换、`DELETE` 清空 | R2 桶 CORS 策略 | ◐ 只读校验桶 CORS 返回形状（写入需 Workers R2 Storage Edit，未纳入写检查） | 字段名不符会读成空规则或保存被上游 4xx 拒并回显；`allowed` 是嵌套对象，写成标量会被拒；origins 带路径/多通配符会被上游拒绝 |
| `GET /accounts/:a/pages/projects/:p` 返回 `build_config` 与 `deployment_configs.{production,preview}.env_vars`（`{type:'plain_text'|'secret_text', value}`，密钥值返回脱敏占位）；`PATCH /accounts/:a/pages/projects/:p` 接受 `production_branch`、`build_config`、`deployment_configs.<env>.env_vars`（**按 key 逐项合并：仅提交改动的 key，删除把 key 置 `null`**，未提交的 key 保留） | Pages 项目设置 | ◐ 只读校验项目详情 `build_config`/`deployment_configs` 形状（写入需 Pages Edit，未纳入写检查） | `build_config` 以 GET 结果合并后完整提交，避免丢 `web_analytics_*` 等未知字段；若上游不是逐键合并而是整表替换 `env_vars`，只改一个变量会丢掉未提交的变量——界面因此只提交改动的 key、不回写 secret 占位符，并在此登记该假设；secret 值读取若未脱敏由界面按类型强制屏蔽（不回显、不写回） |
| `POST /accounts/:a/pages/projects/:p/deployments/:id/rollback` 仅允许回滚到之前成功的 production 部署；`POST .../deployments/:id/retry` 仅用于失败/取消的部署并新建同分支部署；`DELETE .../deployments/:id`（带 `?force=true`）对生产部署或分支最新部署返回 400；`GET .../deployments/:id` 返回阶段列表与 `build_config`，`GET .../deployments/:id/history/logs` 返回 `result.{data[{line,ts}], includes_container_logs, total}` | Pages 部署生命周期 | ◐ 只读校验部署列表（`id`/`environment`/`latest_stage.status`）与最新部署构建日志形状（写入需 Pages Edit，未纳入写检查） | 回滚/重试/删除可能被上游 4xx 拒绝并回显错误；日志字段名不符时显示"暂无构建日志"而不是崩溃；部署列表缺字段时当前生产标记退化为最新成功生产部署 |
| `GET /accounts/:a/queues` 返回数组（`queue_id` / `queue_name`）；`PUT /accounts/:a/workers/scripts/:name/settings {bindings}` 为整体替换，service 绑定形如 `{type:'service', name, service, environment:'production'}`、queue 绑定形如 `{type:'queue', name, queue_name}` | Workers Service / Queue 绑定 | — 需 Workers Scripts Edit 与 Queues Read 权限（未纳入 live 写检查，队列目录形状随 dry 桩验证） | 若队列列表字段名不符，Queue 目标下拉为空并提示读取失败，Service 目标来自既有 Worker 脚本列表；保存始终基于 GET 的完整 bindings 数组追加/移除，提交不完整会移除其它绑定（界面不会重建数组） |
| `PATCH /pages/projects/:p/domains/:domain` 触发重新校验 | Pages 自定义域 | — 需可写 Pages 的令牌与一个真实项目 | "重新校验"按钮无效，域仍由 CF 自动校验 |
| R2 `x-amz-copy-source` 接受 `/bucket/<key>` 路径 | 对象复制 / 移动 | — 需 R2 的 S3 凭据（与 API Token 不同） | 复制 502，源与目标都不动（移动的删除步骤不会执行） |

**Pages 的 Direct Upload（把构建产物直接上传成部署）没有实现**：官方流程要先取 `upload-token`，manifest 的哈希是 BLAKE3(base64(bytes)+扩展名) 前 32 位十六进制，文件再经 multipart 发往 `/pages/assets/upload`；零依赖、无构建的前端没有现成 BLAKE3，整条 multipart 链路也无法在本机与真实账户离线验证，宁可不提供也不给一个"看起来能用"的按钮。

### 反向代理示例（Caddy）

```caddyfile
console.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8091
}
```

### 反向代理示例（Nginx）

```nginx
location / {
    proxy_pass http://127.0.0.1:8091;
    proxy_set_header Host $host;
    # 覆盖而不是追加：$proxy_add_x_forwarded_for 会把客户端自带的 XFF 原样留在最左，
    # 而应用取的是「从右往左第 TRUST_PROXY_HOPS 跳」，所以这里只能写真实对端地址。
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

> **不要**写成 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`。
> 它把客户端自带的 `X-Forwarded-For` 保留在最左端，攻击者每换一个 IP 字符串就能同时
> 绕过写限流与登录失败锁定。应用侧已改为从右侧取值，但代理侧也不该把一个可伪造的链传进来。
> 写错这一行的后果很具体：`(IP, 用户名)` 的 5 次锁定按**伪造出来的 IP** 分桶，等于形同虚设。
> 应用为此额外加了一层**纯用户维度**（同一用户名 20 次失败 / 5 分钟，只作用于失败响应，
> 成功登录即清零），所以换 IP 也甩不掉它——但它只兜底，不能替代正确的代理配置。

同时设置 `TRUST_PROXY=1`（使限流按真实 IP 计数）、`TRUST_PROXY_HOPS=1`（代理层数，默认 1）、`REQUIRE_TLS=1`（应用层 308 兜底）。代理域名固定时建议再设 `PUBLIC_ORIGIN=https://console.example.com`：应用会直接用它拼 308 的 `Location`，不再读取请求里的 `Host`（`Host` 里带 `/`、`@` 之类字符时返回 421，而不是拼出一条指向别处的跳转）。

### 健康检查与就绪检查（别把两者搞混）

| 端点 | 语义 | 谁该用 | 会不会落盘 |
|---|---|---|---|
| `GET /api/health` | **liveness**：进程还能不能处理请求 | Docker `HEALTHCHECK`、进程守护 | 不会（`accessSync` 查权限位，0.04 ms） |
| `GET /api/ready` | **readiness**：现在能不能接流量 | 反向代理的主动健康检查、K8s `readinessProbe` | 不会（后台每 60 s 替它测一次真实写入） |
| `GET /api/ready?deep=1` | 立刻做一次真实落盘探测（**仅管理员会话生效**，匿名请求按缓存结果返回） | 人工排障 | 会（因此在慢盘上可能要 2 秒） |

为什么非要拆开：**liveness 一旦检查依赖，就会变成重启风暴的来源**——数据目录不可写时重启容器根本解决不了问题，只会让正在处理的请求全部中断。所以 `/api/health` 恒定返回 200，只把 `dataDir` 作为**字段**如实报告；判断"能不能干活"交给 `/api/ready`（数据目录不可用时它返回 503，配套的编排只会摘流量、不会杀进程）。

`/api/health` 的响应体：

```json
{ "ok": true, "dataDir": true, "version": 2, "uptimeSec": 133, "time": "2026-10-26T02:10:00.000Z" }
```

`/api/ready` 的响应体（失败时状态码 503，`dataDir.error` 给出原因，形如 `EACCES` / `ENOSPC`）：

```json
{ "ok": true,
  "dataDir": { "access": true, "writable": true, "mode": "cached", "error": null,
               "checkedAt": "2026-10-26T02:09:30.000Z" },
  "uptimeSec": 133, "time": "2026-10-26T02:10:00.000Z" }
```

Caddy 侧：

```caddyfile
console.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8091 {
        health_uri /api/ready      # readiness：数据目录挂了就摘流量
        health_interval 30s
        health_timeout 3s
    }
}
```

### 进程级异常：同一种"崩了"，要分两种处置

健康检查解决的是"容器什么时候该被摘流量/重启"，进程内的异常处理解决的是"什么时候值得重启"。两者判断错方向，后果一样：**该活的重启了，会变成重启循环**。

| 异常 | 能否安全恢复 | 处置 | 为什么 |
|---|---|---|---|
| `uncaughtException`（同步异常） | 不能 | 记录堆栈后**优雅退出**（等在途请求，最多 10 s） | 抛到顶层时栈已经断了、栈上的锁与临时状态无从回收，继续跑等于在不确定状态上做写操作 |
| `unhandledRejection`（未处理的 Promise 拒绝） | 能 | **只记录，不退出** | 绝大多数是某个请求的异步链漏了 `.catch`；那一个请求失败，其他请求和进程本身是好的 |

第二条尤其要注意**别留空**：Node 15+ 默认把未处理的拒绝升级为 `uncaughtException`（`--unhandled-rejections=throw`）。也就是说，缺这个 handler 时，"某个接口抛了一个没 catch 的错"会被放大成"整个服务退出"——容器重启后错误条件还在，就变成**可复现的重启循环**，而不是一条日志。本项目显式注册了该 handler（配合 `deploy:check` 的「进程级防护」检查，防止将来被误删）。

### 时间与时区：存 UTC，显示本地

**存储一律 UTC ISO**（`2026-11-01T14:03:00.000Z`）。理由很实际：容器默认时区就是 `UTC`、换机器/换宿主时区不该改变已落盘的数据含义、CSV 与 API 也需要一个无歧义的时间表示。

**显示一律按浏览器本地时区**，由前端在渲染时转换（`fmtTime`）。这里有个容易踩的坑：**不能让服务端格式化好再下发**——服务端在容器里跑，它的"本地时区"恰好就是 UTC，那样用户看到的时间会比自己的表慢 8 小时，而且会和「本地时间」的筛选框对不上（筛 11-01 却看到 10-31 的行）。所以：

- 列表里的时间（审计、告警历史、凭据添加时间、Worker 修改时间、R2 对象时间…）都走同一个 `fmtTime`，按浏览器时区呈现，页面上标注「时间为本地时区」
- 只有日期没有时刻的值（如 `2026-10-20`，属"日历日"而非"时刻"）**原样显示**——按 `Date` 解析会被当成 UTC 零点再平移，在 UTC+8 下变成前一天 08:00
- 审计/告警历史的日期筛选框是 `datetime-local`（本地时间），提交前转成 UTC ISO，服务端按 `Date.parse` 比较，边界不会错
- **CSV 例外**：导出文件离开浏览器后没人替它转时区，所以时间列保留 UTC 原文，并把列名写成 `ts_utc` 以免误读（v3.6 起；此前叫 `ts`）

### 数据文件损坏时会怎样

状态文件（`config.json` / `accounts.json` / `users.json` / `alerts.json` / `autobackup.json`）都是**原子写**：临时文件 → `fsync` → 备份旧版为 `.bak` → `rename`。所以"半截文件"很少见，但少见不等于不会发生——磁盘写满、`fsync` 之后掉电、容器被 `SIGKILL`、宿主机快照回滚，都能造出来。

一旦发生，处置分两级：

| 情形 | 行为 | 后果 |
|---|---|---|
| 主文件损坏，**`.bak` 可解析** | 损坏文件另存为 `.corrupt-<时间戳>`，读 `.bak` 继续启动，并用它重建主文件 | 服务可用，**丢掉最后一次写入**；启动日志、登录后的界面横幅、审计里的「数据文件损坏恢复」三处同时提示 |
| 主文件损坏，**`.bak` 也不可用** | 另存 `.corrupt-*`，打印可照做的恢复步骤后**退出** | 工具拒绝在状态不确定时继续写数据——**绝不重建配置**（那会让已存 Token 永久解不开，还可能把管理员口令重置成默认值） |

为什么第一级值得自动做：此前的行为是"一律拒绝启动"，症状是容器 **CrashLoopOff**——重启修不好一个损坏的文件，只会让编排层刷出一片失败记录，直到有人登进机器手改。每次写入前都已经留了 `.bak`，让它真的能救一次，比留一个只写不读的备份更合理。

恢复横幅可以手动关掉，但它对应的审计条目会一直留着（`recovered-from-backup`）——"丢了一次写入"这件事不该只活在容器日志里。

### 可观测性（`/api/metrics`）

健康检查回答"还活着吗"，指标回答"为什么慢"。`GET /api/metrics` 输出 Prometheus 文本格式（零依赖，不用装客户端库）：

```
cf_console_uptime_seconds 1337.4
cf_console_requests_total 20481
cf_console_responses_total{class="2xx"} 20110
cf_console_responses_total{class="4xx"} 371
cf_console_request_duration_ms{quantile="0.5"} 3.1
cf_console_request_duration_ms{quantile="0.95"} 42.8
cf_console_ready 1
cf_console_accounts 3
cf_console_users 2
cf_console_alert_rules_enabled 4
cf_console_autobackup_last_success_timestamp_seconds 1762300000
```

设计上的几个取舍：

- **只出聚合值**：不按域名/凭据/用户打标签。自托管场景里基数不大，但把业务标识塞进监控系统（以及远端 TSDB）没必要。
- **状态按类聚合**（`2xx`/`3xx`/`4xx`/`5xx`），逐状态码只会随版本增长。
- **耗时是最近 512 次请求的环形缓冲**，内存固定；分位数由它现算，不引入依赖。
- **默认只允许管理员会话读取**；要给 Prometheus 抓，设 `METRICS_TOKEN` 并用 `authorization: { credentials: <token> }`（或 `bearer_token_file`），这样抓取不会因为 12 小时会话过期而断。

```yaml
scrape_configs:
  - job_name: cloudflare-console
    static_configs: [{ targets: ['127.0.0.1:8091'] }]
    metrics_path: /api/metrics
    authorization: { type: Bearer, credentials_file: /etc/prom/token }
```

### 写操作限流

登录本来就有 IP+用户名双维度的失败限流，但**登录之后的写**（代理转发、批量操作、导出、R2 上传）此前没有节流——一个被盗会话或写错的脚本就能把上游配额打满、并让审计文件疯长。现在按「IP + 用户」加令牌桶：默认每分钟 120 次（`WRITE_RATE_PER_MIN`），超限返回 `429` 与 `Retry-After`。读请求不受影响。

### 审计日志的防篡改链

审计是明文 JSONL，能写数据卷的人可以改一行、删一行而不留痕迹。现在每条记录多两个字段：`p`（上一条的哈希）与 `h`（`sha256(p + '|' + 本条内容)`）。

- `GET /api/audit/verify` 逐分片重算，返回 `{ ok, shards: [{ file, entries, chained, legacy, brokenAt }], anchor: { expected, actual, tailProblem } }`
- 改一行 → `brokenAt` 指向那一行；删中间一行 → 链在删除点断开
- **删尾部 / 删整份**不会破坏剩下的记录，因此另有 `data/audit-anchor.json` 记录「应该有多少条、尾哈希是什么」，每追加一条更新一次；`entries` 少了对不上就是 `tailProblem: truncated`，整份没了是 `file-missing`
- 老记录（没有 `h`）计入 `legacy`，**不冒充已验证**，也不算失败
- 链是**按分片独立**的：轮转出来的旧分片保持原链条，不会因为切分而失效；轮转后锚点跟着新分片从 0 重新计
- 锚点与审计同卷，能一起改的人仍然能伪造——它把"删一行"抬价成"必须同时改两处"，定位不变

它做不到"密码学不可篡改"——对方能整段重算。它的价值是把"悄悄改一条"抬价成"必须伪造整段"；要真正留证，可把链尾哈希定期抄到别处（例如自动备份的对象名或运维记录里）。

## 七、环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` / `HOST` | `8080` / `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `./data` | 数据目录 |
| `ADMIN_USER` / `ADMIN_PASSWORD` | `admin` / 随机 | **仅首次初始化**创建管理员；之后账号由「设置 → 用户与角色」管理 |
| `ENCRYPTION_KEY` | 随机 | Token 与 R2 密钥的加密主密钥（建议 `openssl rand -hex 32`，与数据卷分离保存） |
| `JWT_SECRET` | 随机 | 会话签名与下载票据密钥 |
| `ALERT_RETRY_MAX` | `3` | 投递失败后的重试次数（0 关闭，上限 10）；队列仅在内存，重启清空 |
| `ALERT_RETRY_BASE_MS` | `15000` | 首次重试的退避时间，之后每级 ×4（上限 10 分钟） |
| `ALERT_WORKER_MIN_REQUESTS` | `20` | Worker 异常率告警的最小样本量：调用次数低于该值的脚本不参与判定（也避免「1 次调用 1 次错误 = 100%」的噪声） |
| `LOG_FORWARD_URL` | 空 | 日志外发端点（https）。留空则关闭；配置后审计与告警历史会实时推送过去 |
| `LOG_FORWARD_SECRET` | 空 | 设置后每个请求带 `X-CFConsole-Signature: sha256=<HMAC>`，接收方可验真；留空则不签名 |
| `LOG_FORWARD_KINDS` | `audit,alert` | 外发哪些流：`audit`（审计）/ `alert`（告警历史），逗号分隔 |
| `LOG_FORWARD_QUEUE_MAX` | `500` | 外发队列上限（5-100000）。端点故障时队列充当缓冲区，满了丢最旧的并计入 `dropped` |
| `LOG_FORWARD_BATCH` | `1` | 每次请求携带的事件条数（1-200）。`1` = 一条一请求；调大能显著降低请求数，代价是延迟（见下一项） |
| `LOG_FORWARD_FLUSH_MS` | `1000` | 攒批最长等待（100-60000 毫秒）。到点即使没攒满也发，避免最后几条一直滞留 |
| `LOG_FORWARD_RETRY_MAX` | `3` | 可重试错误（网络 / 408 / 425 / 429 / 5xx / 响应体超限）最多再重试的次数（1-20）；用尽后丢弃该批并累计 `dropped`（不再永久占住发送 worker）。其余 4xx 视为永久错误直接丢弃，不计重试 |
| `WRITE_RATE_PER_MIN` | `120` | 登录之后的写操作限流（次/分钟，双维令牌桶：「IP + 用户」与「用户」任一耗尽即 429） |
| `METRICS_TOKEN` | 空 | 设置后允许带该 Bearer token **匿名**抓取 `/api/metrics`；留空则只允许管理员会话 |
| `APP_ENV` | `production` | `production` 时隐藏「实现细节」类提示（容器命令、内部目录路径、环境变量名）；`preview` / `local` 则显示。清单见 [docs/HINTS.md](docs/HINTS.md) |
| `DEV_HINTS` | 空 | 显式覆盖 `APP_ENV` 的推断：`on` 强制显示、`off` 强制隐藏 |
| `TRUST_PROXY` | `0` | 置 `1` 时按 `X-Forwarded-For` 识别客户端 IP（从右往左取值，见下一项） |
| `TRUST_PROXY_HOPS` | `1` | 代理层数（1-8）：取 `X-Forwarded-For` **从右往左第 N 跳**。最左段由客户端决定，永远不可信 |
| `PUBLIC_ORIGIN` | 空 | 绝对来源（如 `https://console.example.com`）。设置后 `REQUIRE_TLS` 的 308 只用它拼 `Location`；未设置时先校验 `Host` 合法（否则回 421） |
| `REQUIRE_TLS` | `0` | 置 `1` 时对 `X-Forwarded-Proto: http` 返回 308 |
| `ALLOW_TOKEN_MGMT` | `0` | 置 `1` 才允许经代理调用 `/user/tokens`、账户成员等端点 |
| `SCRYPT_N` | `65536` | 密码哈希强度（测试可下调） |
| `SCRYPT_CONCURRENCY` | `2` | scrypt 异步并发上限（1-8，进程内闸门）。scrypt 与 dns.lookup 共用 libuv 线程池（默认 4 线程），并发过高会拖慢 DNS 解析等异步任务 |
| `SCRYPT_MAX_QUEUE` | `64` | scrypt 等待队列上限（0-10000；`0` 表示不允许排队）。未认证登录请求轮换用户名也会触发 scrypt，队列满时直接拒绝（不无限堆积）；超限请求登录返回 401 由调用方重试 |
| `OVERVIEW_TRAFFIC_ZONES` | `20` | 单账户参与流量汇总的最大域名数（1-100） |
| `ANALYTICS_TTL_MS` | `300000` | GraphQL 分析结果缓存时长，毫秒（1s-1h） |
| `OVERVIEW_CONCURRENCY` | `4` | 流量汇总并发数（1-10），过高可能触发 CF 限流 |
| `R2_MAX_UPLOAD_MB` | `64` | 单次直传上限（内存缓冲），1-512；超过 32 MB 的前端会自动改用分片 |
| `R2_MAX_PART_MB` | `32` | 单个分片的大小上限，1-512 |
| `KV_EXPORT_IDLE_MS` | `60000` | KV 导出的空闲超时（毫秒，1s-10min）：客户端只读一段就暂停且不关闭连接时，超过该时长即断开并落一条 `ok:false` 的 `kv-export` 审计。只在「一个 drain 事件都没有」时计时，正常慢速下载不受影响 |
| `KV_EXPORT_TOTAL_MS` | `600000` | KV 导出的总时长上限（毫秒，2s-1h）。慢而持续的客户端每次 drain 都会重置空闲计时，这一道是总量兜底：超时即中断并写 `kv-export` 审计（含已导出条数） |
| `R2_ALLOW_INSECURE` | `0` | 仅测试：允许 R2 端点使用 `http://` |
| `WEBDAV_ALLOW_INSECURE` | `0` | 置 `1` 才允许自动备份写 `http://` 的 WebDAV 地址（默认强制 https；备份包含全部凭据，明文传输等于泄密） |
| `ALERT_INTERVAL_MS` | `600000` | 告警评估间隔，毫秒（30s-24h） |
| `ALERT_MAX_ZONES` | `30` | 单账户单次评估的最大域名数（1-200），控制 CF API 调用量 |
| `ALERT_CONCURRENCY` | `4` | 单账户域名级评估的有界并发数（1-8）。默认 `4` 并发请求域名级数据（已先以 `1` 全量验证与旧串行等价）；设为 `1` 可回退为串行，调得更高时需同时关注 CF API 限流 |
| `ALERT_ALLOW_PRIVATE` | `0` | 置 `1` 才允许 Webhook 指向私网/回环地址（默认拒绝，防 SSRF） |
| `ALERT_ALLOW_HTTP` | `0` | 置 `1` 才允许 `http://` 的 Webhook（默认强制 https） |
| `ZONE_NAME_TTL_MS` | `600000` | 域名授权判定用的 id → 域名 反查缓存时长，毫秒（1min-24h）；调短更实时但会增加 CF API 调用 |
| `ZONE_NAME_NEG_TTL_MS` | `30000` | 未知/查不到域名的**否定结果**缓存时长，毫秒（1s-5min）。防止循环随机 zone id 让每个请求都触发一次上游反查 |
| `ZONE_LOOKUP_PER_MIN` | `60` | 每个凭据每分钟最多发起的 `id → 域名` 上游反查次数（1-10000）。超出后直接拒绝（fail-closed，不发上游请求） |
| `AUDIT_MAX_MB` | `8` | 单个审计文件的大小上限（MB，可为小数），超出即轮转；`0` 表示不轮转 |
| `AUDIT_ANCHOR_FLUSH_MS` | `500` | 审计链尾锚点 `audit-anchor.json` 的落盘间隔（毫秒，0-5000）。每条审计都写一次会把吞吐压到 40 条/秒（Windows 上每次 rename 都过杀软）；节流后约 210 条/秒。`0` = 每条立即落盘。锚点暂时落后不会造成假阳性（verify 只对"实际少于锚点"告警），代价是掉电时最后若干条不落在锚点里 |
| `AUDIT_KEEP` | `5` | 保留的审计分片数（1-20），审计总量约为 `AUDIT_MAX_MB × (AUDIT_KEEP + 1)` |
| `AUDIT_MAX_READ` | `50000` | 单次审计检索最多回溯的行数（100-500000），超出时页面标注窗口范围 |
| `ALERT_HISTORY_MAX_MB` | `2` | 告警历史分片大小上限（MB），`0` 表示不轮转 |
| `ALERT_HISTORY_KEEP` | `3` | 保留的告警历史分片数（1-10） |
| `ALERT_HISTORY_MAX_READ` | `20000` | 告警历史单次检索最多回溯的行数（100-200000），超出时页面标注窗口范围 |
| `CF_API_HOST` / `CF_API_PORT` / `CF_API_PROTO` | 官方 | **仅供测试**：指向本地桩服务 |
| `CF_API_BASE` | `/client/v4` | API 路径前缀；只有把请求导向自建网关/代理时才需要改 |
| `CF_MAX_BYTES` | `33554432`（32 MB） | 单次上游响应体上限（1 MB–1 GB，非法值回退默认）。**别写成 `32MB`**——那样解析不出数字，旧版本会静默失去上限保护 |
| `AUTOBACKUP_PASSPHRASE` | 空 | **自动备份口令（推荐用下一项代替）**。设置后口令不再存进数据卷，`docker inspect` 里能看到的只是这一个值 |
| `AUTOBACKUP_PASSPHRASE_FILE` | 空 | 从只读文件读口令，配合 Docker secrets / K8s Secret 挂载使用；与上一项同时存在时**本项优先** |
| `AUTOBACKUP_PASSPHRASE_CMD` | 空 | 用一条**命令**取口令（推荐给禁止在环境/文件里存口令的部署）：命令经 shell 执行，取 stdout 第一行，30 秒超时，结果在进程内缓存（换命令要重启）。与 `AUTOBACKUP_PASSPHRASE(_FILE)` **只能设一个**。本服务不实现各家 KMS 的签名协议——口令怎么解由这条命令负责（`aws kms decrypt … | jq -r .Plaintext`、`vault kv get -field=…` 等） |

自动备份口令默认由主密钥加密后存进 `data/autobackup.json`，这意味着"整卷 + 主密钥"同时泄露就能解开已推到对象存储的全部备份。设置上面任一项后，卷里没有口令，**拷走整卷也解不开远端备份**——这也是建议把它放在容器外的唯一原因。两条注意：① 环境变量的值在 `docker inspect`、`/proc/<pid>/environ` 里可见，能挂 secret 文件就别用前一项；② 换口令后，用旧口令加密的历史备份**无法再恢复**。

Docker secrets 的写法（`docker compose` 里把 secret 挂到 `/run/secrets/autobackup_pass`，然后 `AUTOBACKUP_PASSPHRASE_FILE=/run/secrets/autobackup_pass`）：

```yaml
services:
  cloudflare-console:
    environment:
      - AUTOBACKUP_PASSPHRASE_FILE=/run/secrets/autobackup_pass
    secrets:
      - autobackup_pass

secrets:
  autobackup_pass:
    file: ./secrets/autobackup_pass.txt   # 内容就是那道口令，一行，0600
```

### 从 v5.25 升级到 v5.26（必读）

- **自动备份**：对象前缀不再允许为空。升级后若 `GET /api/autobackup` 的 `missing` 里出现「对象前缀」，说明自动备份不会启动——填一个前缀（如 `cf-console/`）再保存。旧版允许空串，那会让淘汰动作作用到整桶。
- **启动**：`config.json` 缺失且 `users.json` / `accounts.json` 仍在时，不再静默重建。会先用 `config.json.bak` 重建；`.bak` 不可用、或它的密钥解不开现有令牌 → **拒绝启动**并按提示恢复。若密钥由 `ENCRYPTION_KEY` 提供，会先校验该密钥能解开现有令牌再放行（这类部署不需要 `config.json` 也能启动）。
- **新增数据文件**：`data/audit-anchor.json`（审计链尾锚点）。不要单独删除它；与 `audit.jsonl` 一起备份。首次启动会按现有审计就地回填并打一行 `[store] 审计锚点缺失，已按现有 audit.jsonl 回填`。
- **新增环境变量**：`KV_EXPORT_IDLE_MS`（默认 60000）、`KV_EXPORT_TOTAL_MS`（默认 600000）、`AUDIT_ANCHOR_FLUSH_MS`（默认 500）。
- **模块 API**：`store.addUser` / `store.setUserPassword` 改为 `async`；外部脚本若直接 `require('./server/store')` 调用，需要 `await`。

### 从 v5.26 升级到 v5.27（行为变化）

- **日志外发不再无限重试**：网络错误 / 408 / 425 / 429 / 5xx 最多再试 `LOG_FORWARD_RETRY_MAX`（默认 3）次，用尽后丢弃该批并累计 `dropped`；其余 4xx（如 400/403/404）视为永久错误立即丢弃并释放 worker（`lastError` 写明原因）。旧版会对同一批无限重试，端点返回 4xx 时会卡住后续日志。
- **告警评估并发**：单账户域名级评估默认并发 `4`（`ALERT_CONCURRENCY`，范围 1-8）；设 `ALERT_CONCURRENCY=1` 可回退为逐域名串行。
- **新增环境变量**：`LOG_FORWARD_RETRY_MAX`（默认 3）、`ALERT_CONCURRENCY`（默认 4）、`SCRYPT_CONCURRENCY`（默认 2）。
- **版本号来源**：`/api/login` 与 `/api/me` 响应新增 `version` 字段（取自 `package.json`），界面页脚与设置页据此渲染；`/api/public-config` 仍只返回 `appEnv`/`hints` 两项，契约未变。

### 从 v5.27 升级到 v5.28（兼容增强）

- **Webhook 双签名**：投递请求新增 `X-CFConsole-Signature-V2`（密钥 = `HKDF-SHA256(jwtSecret, info="cf-console:webhook-signature:v2")` 派生，见 §五「告警 Webhook 签名」）；旧 `X-CFConsole-Signature`（`jwtSecret` 直接签名）原样保留，现有接收方无需改动。建议改为只验 V2，确认全部切换后再择期移除旧头。
- **内部重构（无行为变化）**：告警 Webhook 与日志外发共用的「POST + 有界响应」骨架抽为 `server/pinned-post.js`（仍为 8KB 响应体上限、超时/错误/关闭只结算一次）；`webdav.js` 当时按设计保持独立（v5.31 起也改用同一骨架的 `boundedRequest`，保留 2MB / 任意方法 / 私网差异）。
- **自动备份口令命令**：`AUTOBACKUP_PASSPHRASE_CMD` 超时由 10 秒放宽到 30 秒（外部 CLI 冷启动慢时不再被过早终止）；命令被超时/信号终止时错误文案显示「超时」而不是「执行失败（null）」。
- **测试**：新增 `scripts/pinned-post-test.mjs`（11 条）与 `X-CFConsole-Signature-V2` 验签断言；`ui-check.mjs` 中 R2 复制/移动与批量删除、Email 启停/地址删除、Pages 自定义域名的固定等待改为条件轮询（只改等待方式，不改断言）。

### 从 v5.28 升级到 v5.29（性能与解析修复）

- **受限账号域名列表并行翻页**：缓存未命中时先取首页拿到 `total_pages`，其余页按每批最多 4 页有界并行（最多仍扫 5 页/250 个域名，返回顺序、首个失败页优先与空页/上限提前终止语义均保持不变），首屏与授权变更后的等待由最多 5×RTT 降到约 2×RTT。
- **BIND 导入注释规则**：引号内的 `;` 与 `//` 现在保留为 TXT 内容（如 `"v=spf1 ~all; -all"`），只有引号外且前面有空白的 `;` / `//` 才当行尾注释剥离；此前引号内带空格分号的 TXT 会被截断。
- **审计日志中文动作名**：补齐 KV 导出/导入/批量删除、导出备份/恢复备份/恢复失败、修改自动备份/自动备份运行、R2 批量删除 9 个动作的中文名（此前显示英文动作名）。

### 从 v5.29 升级到 v5.30（性能）

- **审计日志查询结果缓存**：服务端 `queryAudit` 增加按「过滤条件（不含 limit/offset）」的短结果缓存（LRU 4 条）。同一筛选条件下的翻页与重复查询直接复用匹配结果，不再每次全量扫描最多 5 万行；追加审计、轮转与外部改写审计文件会让文件指纹（大小/mtime）变化并自动失效，不会读到陈旧数据。
- **测试夹具**：日志外发批量模式（section 40）的 A/B 段改为各自独立实例与只按满批触发的窗口，去掉对机器速度的依赖（断言未改）。

### 从 v5.32 升级到 v5.33（内部重构，无行为变化）

- **前端**：`zones` 页多选复用 `batch.js` 的 `bindSelection`；写区域勾选/编辑清单统一由 `write-guard.js` 的 `AREA_OPTIONS` 渲染；5 处原生 `prompt()`（重命名凭据 / Pages 部署分支 / 编辑 DNS 内容 / R2 复制移动目标 / Secret 名称）改为统一 `askText` 弹窗；7 个弹窗的遮罩/焦点陷阱/Esc/焦点归还收敛到 `mountModal`，`chooseCfAccount` 提为 `askCfAccount` 并补齐焦点陷阱、Esc 与遮罩关闭。
- **服务端**：overview / analytics / 告警的 GraphQL 日查询与错误校验抽到 `server/graphql.js`（响应文案与缓存错误语义不变）；环境变量数值解析统一为 `util.envNum`、配置取整钳制为 `util.clampInt`；`r2-shared` 复用 `listCustom` 与 `ticketSig`；`store/audit.js` 不再直接依赖 `logforward`，改由 `server/index.js` 注入 `store.setAuditSink(...)`（独立脚本 require store 不外发，HTTP 服务行为不变）；静态服务 `Cache-Control` 统一为 `no-cache`（非 HTML 原为 `no-cache, must-revalidate`，语义等价）、SPA 回退由 `statSync` 的 `ENOENT` 决定（省一次 `existsSync`）、`handleApi` 复用入口已解析的 URL。
- **兼容性**：API 契约、环境变量集合、数据格式与备份包格式均无变化；冒烟断言仍为 **850** 条；`deploy-check` 新增「审计外发经入口注入 sink」1 条（**40 通过 / 0 失败 / 3 跳过**）。
### 从 v5.31 升级到 v5.32（行为变化与新增变量）

- **审计归因**：所有写操作审计补 `user`（22 处路由写操作，另 2 处系统投递记为 `system`）；按用户过滤审计现在能命中这些动作。
- **用户管理**：创建用户显式传入非法 `role`（如 `Admin`）返回 400（不再静默变成 admin，缺省仍为 admin）；`PUT /api/users/:id` 单独 `{ all: false }` 现在真正收回全部凭据范围。
- **DNS 批量导入**：改走 `dns_records/batch` 的 `posts`（每批 ≤50 条），不再逐条 POST 撞写令牌桶（>120 条/分必失败）；失败明细保留。
- **上游分析错误**：GraphQL 返回错误/限流时总览与告警不再当成「0 流量/空序列」缓存 5 分钟；告警评估记为 `error`。
- **口令哈希 N**：登录/改密校验按用户记录里的 `passN` 派生；成功后若与当前 `SCRYPT_N` 不同会透明升级为新参数。
- **自动备份**：配置更新改为原子（校验失败不污染运行态）；保存配置不再导致定时器叠加；运行中改配置不影响在途任务。
- **日志外发**：发送前先出队批次，修复在途期间队列涨满时误删新日志的问题。
- **审计检索**：非法 `from`/`to` 返回 400；单条审计 >8KB 时重启后不再误报断链。
- **安全与并发**：IPv6 全局失败分桶按 `/64` 展开归一化；`scrypt` 等待队列设上限；域名反查增加否定缓存与每凭据预算；R2 批量删除并发 4；KV 导入/批量删除支持断连中止；备份检查的 counts 由服务端按 state 现算并转义；`ENCRYPTION_KEY` 恢复分支写回配置时使用环境密钥；`METRICS_TOKEN` 设置后管理员会话也可访问 `/api/metrics`。
- **新增环境变量**：`SCRYPT_MAX_QUEUE`（默认 64，0 表示不排队）、`ZONE_NAME_NEG_TTL_MS`（默认 30000）、`ZONE_LOOKUP_PER_MIN`（默认 60）。
- **测试**：冒烟断言 **850** 条（原 833，新增 17 条覆盖上述行为）；`ui-check.mjs` 增加 DNS 批量导入端到端检查。
### 从 v5.30 升级到 v5.31（结构重构，无行为变化）

- **持久化按域拆分**：`server/store.js` 由 1885 行收敛为 79 行门面（对外 63 个导出名不变），实现移入 `server/store/`（`fsx`/`config`/`zone-patterns`/`accounts`/`users`/`jsonl`/`audit`/`alerts`/`backup`）；`reloadState` 通过各模块缓存复位函数保持原有整卷恢复语义。
- **路由按域拆分**：`server/router.js` 由 2765 行收敛为 107 行入口（只保留公共端点调用、登录/首登改密/写限流/只读角色与写区域/凭据授权守卫、错误与慢请求日志），路由实现移入 `server/routes/*.js` 并由 `routes/index.js` 注册表按原 if 链顺序分发；`handleApi` 不再内联任何具体端点。
- **出站客户端收敛**：`server/webdav.js` 改用 `server/pinned-post.js` 的 `boundedRequest`（保留任意方法、按设计允许私网、2MB 响应体上限与原有错误映射；告警/日志外发继续经 `postBounded` 使用 8KB 上限）。
- **冒烟测试模块化**：`scripts/smoke.mjs` 由 6916 行收敛为 33 行入口；桩、共享夹具、按域回归模块位于 `scripts/smoke/`（19 个分域模块，单个 ≤500 行），原 833 条断言与输出格式不变；新增 `node scripts/smoke.mjs --grep <正则>` 按断言名过滤统计与退出码：因分域模块共享线性夹具状态，保留匹配模块之前的前置模块按序执行，只跳过最后一个可能含匹配断言的分域模块之后的尾部模块；无匹配立即退出 1（不启动夹具）。
- **兼容性**：无配置项、环境变量、API 契约、数据格式或备份包格式变化；各节点独立提交可逐项回退。验证：`npm run ci`（check / 833 条冒烟 / deploy:check / image:check / ui:ci）全绿。

## 八、测试

`npm test` 启动本地 Cloudflare API 桩、S3 兼容桩与 Webhook 接收端，覆盖 **955 项断言**（精确条数由 `npm test` 末尾输出）：安全响应头、**健康检查语义**（liveness 连探 30 次全 200、期间数据目录零新增文件、毫秒级回归防线、`readiness` 与 `?deep=1` 的落盘探测、探测只覆盖写 `.ready-probe`（约十几字节，长期保留、反复探测不会长大——它本就是"这个卷可写"的证据，删了反而少一个观测点）、**数据目录被删时 liveness 仍 200 而 readiness 503**）、**环境变量健壮性**（`CF_MAX_BYTES` 写成 `32MB` 不会退化成 NaN 让上限保护静默失效、过小抬到下限、超限截断）、登录/限流/非法 JSON、凭据解析 `cfAccountId`、密文落盘与权限、代理的查询透传 / 二进制完整性 / 上游错误透传 / 敏感端点拦截 / 路径穿越、GraphQL 分析查询与 zoneTag 校验、Worker 变量提交完整性（bindings 不被清空、含 Service / Queue 绑定时完整读回并保留原绑定）与 Secrets 增删、队列目录形状（`result[]` 含 `queue_id`/`queue_name`）、缓存规则的 action/action_parameters 透传、规则启停与删除、页面规则的 targets/actions 传递与启停、多账户总览聚合、跨账户流量汇总（总量/带宽/命中率/覆盖率与 Top 排序、二次调用命中缓存、`days` 越界钳制）、DNS 导入导出（BIND/CSV 解析、MX 优先级拆分、往返一致性）、**DNSSEC 管理**（初始状态可读、授予 `dns` 区域后启用并真实读回 `active`、未授权区域写入 403、禁用后读回 `disabled`）、**TLS 设置扩展**（设置集合含 `min_tls_version`/`tls_1_3`/`opportunistic_encryption` 与 HSTS 嵌套对象、HSTS 对象 PATCH 后按原形状读回、`min_tls_version` / `tls_1_3` 更新后集合读回新值、editor 改设置被 403 拒绝）、**Zone 设置扩展**（新开关初值形状、brotli/hotlink_protection/websockets PATCH 读回且不波及其它、cache_level/polish 选择读回、browser_cache_ttl/challenge_ttl 数值读回为 number）、**重定向 / URL 重写规则**（`http_request_dynamic_redirect` 读取 `redirect` + `from_value` 状态码/目标/保留查询串；PATCH 就地更新 `from_value` 整体替换且 id 不变；POST 新增追加末尾；启停读回 `enabled=false` 且 `action_parameters` 保留；DELETE 移除；`http_request_transform` 读取/更新 `rewrite` + `uri.path.value`；`POST /rulesets` 为 phase 创建入口规则集；写操作入审计）、**WAF 托管规则集**（账户目录返回 `kind=managed` 的 Cloudflare Managed / OWASP 规则集；zone 入口读取 `execute` 规则与 `action_parameters.id/version`；编辑 PATCH 保留 `action_parameters`；部署 OWASP execute 规则追加末尾；停用读回 `enabled=false` 且 `action_parameters` 不丢；移除只剩原规则；`POST /rulesets` 为 `http_request_firewall_managed` 创建入口并带首条 execute 规则；写操作入审计）、**R2 桶 CORS 策略**（读取已有规则；保存保留旧规则（PUT 整体替换）；origin 带路径/多个通配符、method 不在白名单、maxAgeSeconds 超 0–86400 均被服务端 400；清空后读回为空；editor 仅授予 `r2` 时可写、未授予或 viewer 均 403；写操作入审计 `r2-cors-set` / `r2-cors-clear`）、**Transform 请求/响应头修改**（读取请求头规则集与 `headers` 的 set/value；新增响应头规则保留多条 headers（set 静态值 + add 表达式）并追加末尾；PATCH 编辑保留 id 与 enabled=false，headers 支持 remove；Header 名含空格、响应 `cf-` 前缀、`set-cookie` 用 set、请求 `cookie` 用 set/add、headers 为空均 400；删除规则只剩原规则；无 rulesetId 时由 phase 创建入口规则集带首条规则；写操作入审计 set/update/del；editor 调专用写端点被 403）、**Origin Rules 源站覆盖**（读取 `route` + `origin.host/port`/`host_header`/`sni.value`；新增三项覆盖追加末尾；PATCH 保留 id 与 enabled=false 且 `action_parameters` 整体替换清掉被移除的 port/host_header/sni；端口越界/空覆盖/非法主机/空 SNI 均 400；删除只剩原规则；写操作入审计 set/update/del；editor 调专用写端点被 403）、**WAF 速率限制规则**（`http_ratelimit` 入口含 `ratelimit` 阈值/周期/缓解/特征；PATCH 就地更新顺序与 id 不变、POST 新增追加末尾、停用读回 `enabled=false` 且阈值字段保留、DELETE 移除；editor 写 Rulesets 被 403 fail-closed）、**Pages 部署生命周期**（部署夹具 3 条与当前生产 canonical；构建日志 `result.data[line/ts]` 与详情阶段/构建配置；回滚仅旧成功生产 200 并更新 canonical，当前生产/预览 400；重试仅失败部署新建同分支 queued 预览，成功部署 400；删除最新分支/生产 400、旧预览 200 并读回消失、再删 404；回滚/重试/删除入审计；editor 未授予 pages 回滚 403、授予后放行到上游 400）、**Pages 项目设置**（项目详情返回 `build_config` 与 `deployment_configs` 且 secret 脱敏不泄露真实值；非法变量名/空生产分支 400；保存生产分支、构建配置与环境变量增改删并读回（secret 仍脱敏且保留原 secret、`web_analytics_tag` 等字段保留）；逐键再 PATCH 只改一个明文变量不覆盖其它变量与 secret；PATCH 入审计；editor 未授予 pages 设置 403、授予后 200）、**面板两步验证（TOTP）**（RFC 6238 向量；viewer 可自助生成密钥/otpauth；用户列表不泄露密钥/恢复码字段；错误确认码拒绝；正确码启用并一次性返回 8 个恢复码；只给密码 401 `totpRequired` 不签发令牌；错误码 401；下一步动态码登录 200；同码重放被拒；恢复码用一次后复用被拒且剩余数 -1；禁用错密码拒绝；密码 + 未用恢复码禁用成功且仅凭密码可登录；禁用后可重新启用；非管理员重置 403；管理员重置后旧会话失效且单因子可登录）、**SigV4 对 AWS 官方测试向量逐字节一致**、R2 列表分页与 XML 实体反转义、上传体的 payload 哈希与签名差异、票据下载（越权对象与篡改均被拒）、**分片上传**（`?uploads` 子资源、分片 ETag、Complete 的 XML 结构与引号、分片按序合并、abort、ETag 注入被拒）、**多用户与细粒度授权**（角色提升/禁用后会话即时失效、viewer 的写操作与代理写入被 403、**按凭据范围过滤列表/总览/代理/R2**、空授权集合等于零可见、删除凭据会清理该凭据的域名反查缓存、审计仅管理员、不能删除或降级最后一个管理员）、**域名级授权**（`GET /zones` 按允许清单过滤并同步修正 `result_info`、未授权域名的 DNS/设置/缓存读写一律 403、已授权域名正常放行、R2 等账户级端点不受域名范围影响、受限账户的 `/graphql` 透传被关闭、总览的域名数按受限集合计算、只 patch 域名范围不会放大凭据范围、`zoneMode:'list'` 且清单为空时零可见）、**域名通配授权**（`*.example.com` 命中 `a.example.com` 与多级子域但不命中 apex、后缀必须带点、精确模式、非法模式被静默丢弃、`zoneMode:'all'` 不保留 pattern、冷缓存下按 id 反查后放行、列表只回命中项并修正分页、apex 403 而补上精确模式后 200、清空后 fail-closed 且缓存不产生残留授权、管理员不受影响）、**审计检索与导出**（动作/关键词/时间窗/成败过滤、offset 分页一致性、CSV 的 BOM 与表头与行数、公式注入与引号转义、viewer 导出被 403）、**域名批量操作**（全成功 / 部分失败逐项报错 / 取值白名单 / 空选择与非法 ID / 超过 100 个 / 非 POST / 写入审计）、**告警**（三种规则的命中判定、未知类型与阈值越界被拒、HMAC 签名可被外部独立验真、冷却窗口内不重复投递、测试忽略冷却、投递失败记为失败、默认配置下私网与 http 与含凭据的 Webhook 均被 400 拒绝）、**告警历史时间线**（命中/投递失败都留痕、未命中不写入、按规则与状态过滤、limit 收紧、CSV 的 BOM 与表头行数、规则删除后历史仍在、viewer 读与导出均 403）、**日志轮转**（小阈值实例下审计切出 `audit.1` / `audit.2` 分片且不产生超出保留份数的分片、跨分片检索的 `shards` 与淘汰行为、告警历史同样轮转）、**备份与恢复**（口令过短与纯数字被拒、只读账号不能导出、外层 JSON 与解密后的明文里都不含 Token、包里不带 `jwtSecret` 但带 `encKey`、包内统计与实例一致、错误口令无法检查/恢复、密文改一个字节即被拒、非本应用格式被拒、没有启用管理员的包在写盘前被拦住、错误口令不产生 `pre-restore` 快照、恢复后用户与凭据回来了、恢复后的密文仍解出**原来那个 Token**（走桩的上游 Authorization 逐字比对）、恢复后旧会话立即失效且可用备份时的密码重新登录、覆盖前快照目录生成、导出与恢复都写入审计；**并且真的起第二个实例**验证「搬机器」：两个实例原本的 `encKey` 不同、恢复后新实例改用备份里的 `encKey`、用恢复出的 Token 成功访问上游）、**定时自动备份**（默认未启用时能说清缺什么、配置不全时拒绝启用、间隔/保留份数/桶名/前缀越界与 `..` 逐项被拒、口令规则与手动导出同源、保存后 `ready` 且前缀自动补尾斜杠、Secret 只报告存在性而 Access Key 脱敏、测试连接走只读列举、立即备份真的把对象 PUT 进桶里且能用该口令解开、**包里没有明文 Token**、连跑三次后按 `retain` 淘汰最旧的一份且最新那份还在、启用后给出 `nextRunAt` 且**锚定在上次运行上**（重启不会把时钟清零，否则每天重启一次就永远等不到备份）、端点不可达时返回 502 但主服务仍然健康、配置与运行都写入审计、只读账号读写均被 403）、**自动备份口令的外部注入**（`AUTOBACKUP_PASSPHRASE` 注入后源标记为 env、界面不可改且改则 400、不用在界面设口令就能 ready、备份对象确实用注入值加密（换口令解不开）、**数据卷里既无口令明文也无密文**；`_FILE` 注入同样能备份且文件末尾换行被去掉；口令文件读不到时给出明确错误、不算 ready、备份返回 400、**主服务仍健康**；注入弱口令被拒而不是静默当没配）、会话吊销、审计写入、**数据文件损坏的两级处置**（有 `.bak` 时自动回滚且原口令仍可登录、主文件被重建为可解析 JSON、损坏副本保留、启动日志喊出恢复动作、审计留下 `recovered-from-backup`；没有 `.bak` 时 fail-fast、原损坏文件不被覆盖、错误信息给出可照做的步骤且**不会让人去复制一个不存在的文件**）、**提示语开关**（未设 `APP_ENV` 按生产处理、`preview`/`local` 打开、`DEV_HINTS=on` 能覆盖生产、`off` 能覆盖预览、非法取值回落到 `APP_ENV`、公开配置无需鉴权且只回 `appEnv`/`hints`）。、**审计查询性能与增量正确性**（5 万行下翻页显著快于首查、带筛选也走缓存、追加的记录立刻可见、毫秒级时间窗边界与 Date 比较等价）、**可观测性与限流**（指标需鉴权、只读账号 403、返回 Prometheus 文本且不含业务标识、计数会增长、`METRICS_TOKEN` 可匿名抓取且错误 token 被拒、写超限 429 带 `Retry-After`、读不受影响）、**审计防篡改链**（完整链通过、改一行/删一行被定位到行号、老记录标 legacy、只读账号 403）

冒烟测试入口 `scripts/smoke.mjs` 只负责参数解析与编排；桩、共享夹具与 19 个分域回归模块位于 `scripts/smoke/`（`sections/m01…m18`，含 `m16a`/`m16b`），单个文件 ≤500 行。`node scripts/smoke.mjs --grep <正则>` 按断言名过滤并跳过尾部无匹配模块（前置夹具仍按线性状态顺序执行，无匹配退出 1）。

另有 `scripts/ui-check.mjs`：用无头 Edge + CDP 完成登录后**逐个遍历 22 条路由**，断言每个视图都渲染出内容且无运行时异常（需本机有 Edge）。视图文字里还不许出现 `undefined` / `NaN` / `[object Object]`——模板访问不存在的字段、数字格式化失败只会把值**印在页面上**，既不会让 `innerHTML` 变短也不会抛异常，只看长度和"没报错"是抓不到的。`SEED_ACCOUNT=1` 会额外验证**这 22 条路由在「有数据」状态下的渲染**（逐条断言夹具数据真的出现在页面上，例如 `#/kv` 里的 `DEMO_KV`、`#/firewall` 里的规则描述；空态与有数据态走的是不同代码路径，此前只有空态被断言过）、总览流量指标、**R2 桶内对象列表**、**批量操作条**（勾选后出现、5 个动作齐备、表头全选同步）与**域名范围弹窗**（两个单选模式、"不限域名" 时勾选框与通配输入框都置灰、单选框控件尺寸未被通用 `input` 规则拉宽、保存后列回写为「N 个域名」且服务端只在原 scope 上增量合并、**通配模式**的非法值被前端拦住且弹窗不关、合法值保存后列回写为「N 个域名 + M 条通配」并保留已勾选的域名）；另外还会**把浏览器时区钉成 `Asia/Shanghai` 再验证时间列确实是本地时间**（最新一行与"现在"的偏差必须小于 10 分钟；若有人把 `fmtTime` 改回直接截取 UTC，这里会立刻差出 8 小时）、检查**告警历史卡片**（规则/结果两个筛选、导出按钮、无数据时给出解释性空态而不是一片空白）、**备份卡片**（恢复区默认隐藏、「覆盖恢复」默认禁用、输入 `RESTORE` 才解锁且大小写不敏感、输错立刻锁回去、两次口令不一致被前端拦住、真点一次导出后出现"已导出 N 个用户…"的成功提示）与**自动备份卡片**（状态区渲染出「状态/上次运行」、保存后切到「已配置但未启用」、**密钥与口令字段被清空且只用 placeholder 报「已保存」**、「测试连接」拿到桶与前缀、真的点「立即备份一次」并等到上传成功的对象键、勾选启用后状态区出现「下次运行」）。`SEED_ACCOUNT=1` 还会端到端跑一遍 **Worker 运行配置**（绑定真的显示出来、保存明文变量后**再从服务端读一次**确认 KV 绑定仍在；资源绑定编辑：类型下拉含 Service / Queue、目标分别列出 Worker 脚本与队列，新增 KV / Service / Queue 绑定保存后接口读回完整 `bindings` 与字段，再移除 KV 与 Queue 并保存后 Service 与原有绑定仍在）与 **DNS 页 DNSSEC**（启用/禁用确认弹窗、DS 展示、接口读回状态）、**TLS 设置页**（最低 TLS / TLS 1.3 / HSTS 保存后接口读回嵌套对象；扩展设置 brotli 开关、cache_level 选 aggressive、browser_cache_ttl / challenge_ttl 数值保存并接口读回；以及 editor 在 TLS 页的写守卫、数值按钮/输入与选择项置灰）、**R2 桶 CORS 策略**（弹窗读回已有规则、非法带路径 origin 被前端拦住、添加后服务端读回、删除后读回并保留原规则，以及 editor 在 R2 页的 CORS 按钮置灰）、**WAF 速率限制规则**（编辑回填、就地更新、新增、停用、删除并读回接口，以及 editor 在防火墙页的动态按钮置灰）、**WAF 托管规则集**（目录下拉含 Cloudflare Managed / OWASP、编辑回填且托管规则集选择锁定 → 保存读回 `action_parameters` 保留、选择 OWASP 部署新规则 → 停用 → 移除并读回接口，以及 editor 在防火墙页的托管部署/编辑/启停按钮置灰）、**重定向 / URL 重写规则（`#/rules`）**（重定向编辑回填 → 改状态码/目标 → 保存读回、非法 `ftp://` 目标被前端拦住、新增 → 停用 → 删除后接口读回；URL 重写编辑回填 → 改路径 → 保存读回，以及 editor 在规则页的静态/动态按钮均置灰）、**Transform 请求/响应头修改与 Origin Rules（`#/transform`）**（请求头规则编辑回填多条 Header 行 → 改值保存并读回；响应头新增规则用「+ 添加 Header 行」配 set 静态值 + add 表达式 → 停用 → 删除并读回接口；Origin 规则编辑回填全部覆盖项 → 保存只留 origin 并清掉 host_header/sni → 新增带 origin/port/host_header 规则 → 停用 → 删除读回；以及 editor 在转换页的写按钮、动态行移除与 Origin 按钮置灰）、**Pages 自定义域名与部署生命周期**（自定义域名：打开面板 → 添加 → 解绑并读回；部署：打开部署历史 → 标出当前生产 → 查看部署详情与构建日志并返回 → 重试失败预览新增 queued 部署 → 回滚旧生产（确认）后当前生产徽标切换 → 删除旧预览（确认）后读回消失；以及 editor 在 Pages 域名面板/部署面板的回滚、重试、删除按钮置灰、日志与刷新保持可点）、**Pages 项目设置**（打开设置回填生产分支/构建命令/明文变量 → 改构建命令与生产分支、改明文变量 → 新增 preview 明文变量与密钥变量 → 删除 preview 变量 → 保存（删除确认弹窗）后重新打开验证读回、secret 仅显示「已配置（留空不修改）」且页面不出现真实 secret；editor 在设置面板的保存 / 添加 / 删除置灰）、**两步验证（TOTP）**（设置页自助启用引导 → 显示 8 个恢复码 → 登出 → 登录页先提交密码后出现验证码输入 → 下一步动态码登录 → 设置页用恢复码禁用并校验 `/me`；测试中切回已改密的管理员账号执行）与**新建 / 删除域名**（弹窗打开、非法域名被前端拦住、提交后列表出现且总数 +1、删除需输入域名才解锁、删完回到 3 个）。`EXPECT_HINTS=on|off` 断言登录页提示是否按环境开关出现（配合 `APP_ENV`/`DEV_HINTS`）。`EXPECT_RECOVERY=1` 用于**目标是「从 `.bak` 恢复过」的实例**：断言恢复横幅出现、写明是哪个文件、点「知道了」能关掉。`SEED_VIEWER=1` 会以只读账户重新登录，验证置灰、只读徽标、隐藏用户管理**与管理员专属导航**（含自动备份卡片），以及**改自己密码仍然可用**：

```bash
npm run stub      # 18990
npm run stub:s3   # 18992
# 空态实例（不带 SEED_ACCOUNT 跑一遍，验证"没数据"时的空态与无泄漏）
R2_ALLOW_INSECURE=1 DATA_DIR=/tmp/cf-ui-empty CF_API_HOST=127.0.0.1 CF_API_PORT=18990 \
  CF_API_PROTO=http PORT=18991 ADMIN_PASSWORD=dom-test-pass-1 node server/index.js
APP_URL=http://127.0.0.1:18991/ ADMIN_PASSWORD=dom-test-pass-1 npm run ui
# 有数据实例（另起一个干净数据目录，验证夹具数据确实被渲染出来）
R2_ALLOW_INSECURE=1 DATA_DIR=/tmp/cf-ui-data CF_API_HOST=127.0.0.1 CF_API_PORT=18990 \
  CF_API_PROTO=http PORT=18993 ADMIN_PASSWORD=dom-test-pass-1 node server/index.js
SEED_ACCOUNT=1 SEED_VIEWER=1 APP_URL=http://127.0.0.1:18993/ \
  ADMIN_PASSWORD=dom-test-pass-1 npm run ui
DUMP_ROUTES=1 SEED_ACCOUNT=1 npm run ui   # 调试用：把每条路由的完整视图文字打出来
```

另有 `npm run deploy:check`（零依赖、不需要 Docker）：本项目的交付形态是 `docker compose up`，而「构建成功」和「容器能跑起来」是两件事，Dockerfile / compose / `.env.example` / README / 代码这五处在描述同一批事实，一旦漂移，症状就是"构建通过、容器反复重启"。这个脚本检查：

- **环境变量五处对齐**——代码实际读取的（含 `process.env.X`、`envInt('X')`、`numEnv('X')` 三种写法，少认一种就会漏）、README 的变量表、compose、`.env.example`；抓"代码读了但文档没写"「compose 里有代码不读的死配置」"两边清单不一致"
- **Dockerfile**——COPY 的源都存在、启动必需文件（`server/index.js` / `router.js` / `public/index.html` / `package.json`）确实会被 COPY 进镜像、`DATA_DIR` 与 compose 的卷挂载点一致、非 root 运行、`HEALTHCHECK` 打的端点真实存在、基础镜像 Node 版本满足 `engines`
- **容器加固**——`read_only` / `cap_drop: ALL` / `no-new-privileges` / `tmpfs /tmp` 齐全，`ADMIN_PASSWORD` 用了必填语法（不会用默认口令上线），端口默认只绑回环
- **写入面**——只读根文件系统下，任何**字面量**写盘路径都不该落在数据卷之外（路径来自变量的无法静态判定，脚本会明确标为「跳过」而不是假装通过）
- **进程级防护**——`uncaughtException` 有兜底、`unhandledRejection` 显式注册且**不会被升级成退出**（漏掉它，一次请求的疏漏就会变成重启循环，而且这种"删掉一行就静默退化"的改动最容易在整理代码时发生）
- **运行时**（加 `--base http://host:port` 时）——`/api/health` 真的回 200 且是毫秒级、`/api/ready` 回 200
- **版本号一致性**——`package.json` 的版本必须和前端页脚、设置页卡片、README 标题与路线图对得上；`index.html` 直接引用 `app.js`（无手写缓存戳，由 ETag/no-cache 负责更新）。版本号是用户报 bug 时唯一能提供的信息，四处漂移就等于永远对不上代码
- **前端模块边界**——`app.js` 从 `js/core.js` 导入的每个名字都必须真的被导出、`core.js` 不得反向引用视图层（`setView(` / `viewDashboard(` 这类），否则浏览器里就是一句 `does not provide an export named` 的白屏，而 `node --check` 单文件语法检查**看不见 import 解析失败**


```bash
npm run deploy:check                                  # 纯静态
npm run deploy:check -- --base http://127.0.0.1:8091   # 连带验证运行中的实例
```

要一次跑完全部检查（CI 用的就是它）：

```bash
npm run ci   # check → test → deploy:check → image:check → ui:ci
```

`.github/workflows/ci.yml` 把同样的事情拆成四个 job：① Linux 上跑 Node 18 / 22 工程矩阵的语法检查与接口断言；② Linux 上跑部署面自检与镜像布局验收；③ Linux 上真实 `docker build` 并按 Dockerfile 启动容器，检查非 root、`/api/health` 与 `/api/ready`；④ Windows 上跑界面检查（需要真实浏览器内核）。零依赖所以没有 `npm install` 步骤——构建不依赖 registry。

它的定位是**补齐"本机装不了 Docker"这段空白**；真实 `docker build` / 容器启动（alpine 的 musl、非 root、卷写入与健康就绪）由 CI 的 `docker` job 验证；`docker compose up` 的编排语义仍需部署方自测。

而 `npm run image:check` 把这段空白再补一块——它不只做静态检查，而是**按 Dockerfile 的 COPY 指令把运行时文件复制到一个空目录**（模拟镜像的 `/app`），然后在那棵目录树里**真的把服务跑起来**：

```
Dockerfile 的 COPY 逐条复制 → server / public / package.json
  ├─ 启动必需文件齐全？相对 require 都能解析？index.html 引用的 style.css、js/dns-tools.js、js/core.js 都在？
  ├─ 镜像里没有 scripts/ 与 data/？（.dockerignore 的生效面）
  └─ 从副本目录启动服务 → /api/health 毫秒级 → /api/ready 落盘探测写进"卷"
       → 首页与三个静态资源 200 → 登录 → 添加凭据（走桩）→ 总览聚合到域名 → 审计落到数据卷
```

为什么值得单独写一个脚本：`COPY` 漏文件的症状是"构建成功、容器起来后某个页面 404"，而本地 `npm test` 直接跑源码目录，**所有文件都在**，永远发现不了。把 COPY 清单当成唯一事实来源去复现，才可能在本机抓到。实践里它确实抓过：把 `COPY public ./public` 改成只复制 `index.html`，脚本立刻报出「启动必需文件齐全：`public/app.js`、`public/style.css`、`public/js/dns-tools.js`」并在运行期拿到三个 404。

```bash
npm run image:check            # 约 3 秒
npm run image:check -- --keep  # 保留临时目录，便于排障
```

## 九、后续规划

- 自动备份口令接外部 KMS（现在能注入环境变量/文件，但轮换仍需重启容器）

已完成：

- v2.3 缓存规则（Cache Rules）图形化
- v2.4 跨账户流量汇总——总览从「域名与状态清单」升级为多账户流量看板
- v2.5 页面规则兼容层 · R2 对象浏览/上传（手写 SigV4）· 多用户与只读角色
- v2.6 R2 分片上传（突破单文件体积上限）· 只读账号的按凭据细粒度授权
- v2.7 审计日志服务端检索与 CSV 导出 · 域名批量操作 · 告警规则与签名 Webhook
- v2.8 域名级授权——同一凭据下按域名白名单收敛可见范围（列表过滤 + 路径 403 + GraphQL 关闭）
- v2.9 告警历史时间线（只在值得回看的轮次留痕）· 审计与告警历史的按尺寸轮转 + 跨分片检索
- v3.0 域名通配授权——`*.example.com` 一次覆盖全部子域，与 id 白名单取并集；id → 域名 反查缓存 + fail-closed
- v3.1 加密备份与恢复——整包口令加密、恢复前校验与快照、恢复后轮换密钥与会话
- v3.2 定时自动备份——加密包按周期推进 S3 兼容存储（R2 / AWS S3 / MinIO），按份数淘汰、口令与 Secret 二次加密落盘
- v3.3 健康检查语义拆分（liveness 不再落盘：探活从 2271 ms / 偶发 503 变成 1 ms / 零失败）· `npm run deploy:check` 部署面自检 · `CF_MAX_BYTES` 一类数值环境变量的钳制（写错不再让护栏静默失效）
- v3.4 自动备份口令可容器外注入（`AUTOBACKUP_PASSPHRASE` / `_FILE`）——卷里不再有能解开远端备份的东西；注入值同样过口令策略，读不到或不合格时界面显式告警而不是静默当没配
- v3.5 进程级异常分级（`unhandledRejection` 只记录不退出，不再把一次异步疏漏放大成整站退出）· UI 检查补上 **20 条路由「有数据」状态的渲染断言**与 `undefined`/`NaN` 泄漏检测（此前只有空态被断言过，而两者走的是不同代码路径）
- v3.6 时间显示按浏览器本地时区（存储仍是 UTC，容器里不会再"慢 8 小时"、也不再和本地时间的筛选框自相矛盾）· CSV 时间列改名 `ts_utc` 以示无歧义 · 补 `LICENSE`
- v3.7 `npm run image:check`——按 Dockerfile 的 COPY 把运行时文件复制到空目录，在那棵目录树里真的跑起来（本机无 Docker 也能验证"镜像里不缺文件"）· `deploy:check` 增加版本号一致性（package.json / 页脚 / README 四处）
- v3.8 数据文件损坏时**分级恢复**：有 `.bak` 就自动回滚（服务不再重启循环），并在启动日志 / 界面横幅 / 审计三处同时留痕；没有 `.bak` 仍然 fail-fast，但错误信息给出可照做的恢复步骤
- v3.9 界面提示语按环境分级（`APP_ENV` / `DEV_HINTS`，默认 production 隐藏容器命令、内部路径、环境变量名，清单见 [docs/HINTS.md](docs/HINTS.md)）· 修复登录页不居中（`.login-wrap` 在 flex 容器里退化成窄条）
- v4.0 工程化与可观测性：审计查询从「每次全表重扫」改为**解析缓存 + 增量读取**（5 万行翻页 169 ms → **6 ms**）· `GET /api/metrics`（Prometheus 文本）· 写操作令牌桶限流 · 审计**防篡改哈希链**与校验端点 · `npm run ci` 与 GitHub Actions · 手机断点（390 px 无整页横向滚动）
- v4.1 面板补上「新建 / 删除域名」——此前只能列出与改设置，加不了也删不掉；删除要求输入域名二次确认，只读角色在服务端被拒；同时把仓库桩改成有状态的（创建后列表真的会变）
- v4.2 Worker 定时触发器可编辑（此前只读）；并修掉一个**会丢数据**的 bug——运行配置读的是 CF 信封的上一层（`settingsRes.bindings` 恒为 undefined），于是绑定永远显示为空，而「保存明文变量」提交的正是空数组，一次改值就会把 KV/R2/D1 绑定清空
- v4.3 KV 批量导出 / 导入（服务端流式 NDJSON；导入带 dryRun 预检、坏行明细与并发写入）
- v4.4 告警投递失败自动重试（有限次 + 指数退避 + 历史标注 `第 N 次重试`；用尽即停）
- v4.5 前端拆模块（4760 行的 `public/app.js` → `public/js/core.js` 775 行基础设施 + 入口模块 4279 行视图与路由，仍是原生 ES Module、零构建）；`deploy:check` 增加模块边界静态对账——**导入的名字必须真的被导出**、`core.js` 不得反向依赖视图层（模块图无环）
- v5.0 前端按域拆模块（`app.js` 4639 → 3348 行，新增 `js/shell.js` 外壳层与 `js/views/*.js`；deploy-check 对**全部 6 个模块 / 116 个导入符号**做静态对账，并新增「按 ES Module 解析」检查——`node --check` 对带 import 的 .js 会按 CJS 放过，曾因此让一个缺 `else` 的三元白屏通过检查）· Workers **版本历史与回滚** · 日志外发**批量模式**（`sent` 记事件数、`batches` 记请求数）· 新增 **editor 角色**（按区域可写，默认拒绝未登记端点）
- v5.1 前端把剩下的四个域（域名 / Workers / KV / R2）也拆成 `js/views/*.js`（`app.js` 3348 → **1914 行**，10 个模块 / 161 个导入符号静态对账）· **editor 的界面级置灰**：`js/write-guard.js` 用一张「选择器 → 写区域」规则表在渲染后统一置灰，按钮从"点了才 403"变成"看得见、点不动、悬停能读到原因"；域名级 Worker 路由（`/zones/:id/workers/routes`）归入 workers 写区域，只给 Workers 权限的 editor 终于能管路由
- v5.2 写区域从三块扩到六块（新增 **KV / R2 / D1**）：服务端白名单与端点映射、设置页勾选框、守卫表三处同步，并由 `deploy:check` 做**三处一致性对账**（漏一处不会报错，只会"勾了不生效"）；R2 生命周期/自定义域改按区域判定（不再硬编码 isAdmin），**S3 凭据仍只有管理员**；新增区域的默认值刻意保持"不给"，升级不放大既有授权；API 控制台对非管理员加了"写请求按区域判定"的页内说明
- v5.3 前端拆分收尾：`app.js` 1891 → **149 行**，只剩路由与启动引导；新增 `views/{dashboard,accounts,dns,cache,tls-firewall,devtools,console,email}.js`（按域分组，缓存三页与服务端的 cache 区域一一对应），全仓 **19 个前端模块 / 266 个导入符号**静态对账 · DNS 导入导出依赖的 `js/dns-tools.js` 是普通 `<script>`，补了「加载顺序」静态检查与「解析预览」运行时断言——它在拆模块后是唯一的隐式全局依赖
- v5.4 Pages 从"只能看部署历史"变成可操作：**新建项目 / 按分支触发一次部署 / 删除项目**（面板侧先挡一次项目名，避免把 `invalid project name` 这种上游报错直接甩给用户），并新增第七块写区域 `pages`（默认仍不给，需管理员勾选）；三处区域定义 + 守卫表由 `deploy:check` 对账，测试覆盖"创建→列表变化→重复 409→非法名 400→生产/预览两种部署→读回历史→删除后历史 404"
- v5.5 R2 对象**多选批量删除**：面板加勾选（全选/取消）+ 一次请求处理多个 key，服务端逐条删除、逐条回报（部分失败不回滚、失败清单带原因且不会因刷新而消失），单次上限 200 个、key 与桶名沿用同一套校验，整批只落一条审计
- v5.6 DNS 记录**多选批量删除**（走 Cloudflare 的 `dns_records/batch`：一次请求、一条审计；未知 id 不报错但也不计入删除数，前端按上游返回的实际条数提示）；桩的 DNS 记录改为状态化，测试覆盖"删除后重新读取确实少了那几条"
- v5.7 KV 键**多选批量删除**：CF 没有批量删键的端点，因此并发（4）与审计都放在服务端（`/api/kv/:acc/:ns/delete-batch`，单次上限 200）；同时把「多选 + 全选 + 计数 + 批量条」抽成 `js/batch.js`，R2 对象 / DNS 记录 / KV 键三处共用一套交互，删掉了两份重复实现
- v5.8 缓存规则与页面规则支持**就地编辑**（此前只能删了重建：页面规则新建会插到 priority 1，等于一改就换了匹配顺序）：缓存规则走 `PATCH /rulesets/:rs/rules/:id` 提交完整规则并保留启停状态，页面规则走 `PUT /pagerules/:id` 并保留 priority/status；桩的规则集与页面规则改为状态化，测试断言「编辑后 id/条数/顺序不变、字段真的变了」
- v5.9 防火墙规则也支持**就地编辑**（与缓存规则同一类缺陷：此前只能删了重建，而规则按顺序求值，重建就换到了队尾）；桩把规则改为**按 ruleset id 存储**，并加了一条「编辑防火墙规则不影响缓存规则集」的跨规则集隔离断言
- v5.10 列表筛选：DNS 记录支持**按类型 / 名称**（服务端 `type`/`name`，名称精确匹配、大小写不敏感）、KV 键支持**按前缀**（服务端 `prefix`）；两者都不在前端"过滤已加载的 100 条"——那会让人误以为总共只有这么多条
- v5.11 DNS 支持**批量改 TTL**（复用多选 + 同一个 `dns_records/batch` 端点的 `patches`：一次往返、只改 TTL，类型/名称/内容/id 都不动，未知 id 不计入结果）；顺带修掉 smoke 里 liveness 基线快照与启动探针文件之间的竞态（服务启动会异步留一个 `.ready-probe`，落在快照之后就误报"liveness 落盘"）
- v5.12 Email 路由补齐写能力：**停用**（确认后移除 MX）与转发规则**就地编辑**（此前只能删了重建，而规则按 priority 匹配，重建就换到了队尾）。同时把桩的 Email 部分改成状态化（规则 / 兜底 / 目标地址），此前它只回一个固定配置对象——**email 页的规则列表其实从未被验证过**，现在有 13 条断言覆盖
- v5.13 Pages 自定义域名：项目行新增「域名」面板（列表 + 绑定 + 重新校验 + 解绑），桩状态化并覆盖 409/400/404 三种边界；面板是独立渲染的，因此显式补了一次写守卫（否则 editor 会看到可点按钮、点了才 403）
- v5.14 DNS 记录**分页**：此前只拉第一页 100 条却在标题写"共 N 条"，第 101 条之后在界面上根本不存在（导入几十条后最容易撞上）。现在按 `page`/`per_page` 取数，标题给"共 N 条（第 x/y 页）"，翻页与筛选互相保留；桩补齐分页语义（页间不重叠、越界返回空、per_page 上限 1000）
- v5.15 R2 对象**复制 / 移动**：新增 `POST /r2/:acc/object/copy`（`from`/`to`/`move`），走 S3 CopyObject（`x-amz-copy-source` 参与签名），移动 = 复制 + 删源；桩补 CopyObject。开发中这里抓到一个真 bug：调用 `deleteObject` 时把键传成了 `from` 而不是 `key`，于是 DELETE 落到**桶**上（S3 语义里那是删桶）——被"移动后源消失"的断言拦住
- v5.16 测试桩的**方法白名单**：实测 11 个端点里有 9 个对任何 HTTP 方法都回 200（`PUT /dns_records`、`DELETE /kv/namespaces` 之类），等于给"面板用错方法"这类 bug 发了通行证（v5.15 的"删桶"bug 就是这么躲过前几轮的）。现在集中声明方法白名单，错误方法返回 405 + CF 风格错误码 1040，并有正对照断言（正确方法仍 200、未知路径仍 404）确保白名单不会把一切都拦掉
- v5.17 Email 路由收尾：目标地址**删除**（确认框里点明"仍转发到它的规则会失效"）与转发规则**启停**（PUT 整条，保留 priority）；桩按方法白名单补齐 addresses 的 `GET/POST` 与 `GET/DELETE`
- v5.18 **真实验证入口**：`npm run live:check` 用你自己的 Token 对真实账户跑 13 项只读检查，`LIVE_WRITE=1` 再加一条可回滚的 TXT 记录（创建 → batch patches 改 TTL → 读回 → 删除）；`npm run live:check:dry` 对着本地桩干跑，无需令牌。README 新增「验证到什么程度」一节，列出 **8 项只有文档推断支撑**的假设及各自失效后果，并说明 Direct Upload 为何没有实现。干跑当场抓出两处桩的问题：单条 DNS 记录缺 GET（回 405）、方法白名单未按"首匹配胜出"短路（把 `/dns_records/batch` 也拦了）
- v5.19 两件收尾：① R2 复制/移动到**已存在的键**时先弹覆盖确认（S3 语义是静默覆盖，之前会悄悄丢掉原内容；只查当前页已加载的对象，所以文案写的是"当前列表中"）；② 移动端 390px 的检查从"空态页面"扩到**带数据的 6 个页面 + 批量操作条**——README 里那条"无整页横向滚动"的承诺，之前在最容易破的地方（表格、批量条）根本没被检查过。实测通过（批量条 4 个控件全部可见，右边界 367 < 390）
- v5.20 `live:check` 从 13 项扩到 15 项，把「尚未验证的假设」表里能只读判定的条目都接上了：KV `prefix` 语义（用真实键名与不可能命中的前缀各试一次）、缓存规则与页面规则的**字段形状**（编辑要回传整条，字段名对不上就会丢字段）、Email 地址的标识字段（面板用 `email` 当 identifier，若 API 提供 `tag` 应改用它）。表中新增覆盖程度列（✔ / ◐ / —），没说成"已验证"的就不算已验证
- v5.21 `live:check` 再加 4 项读接口**形状**检查（R2 桶列表与生命周期、Pages 项目、Workers 脚本、D1 数据库）：形状不对时列表会静默渲染成空，比报错更难发现。这一条已经有用：R2 桶列表是 `result.buckets` 嵌套、其余端点是 `result` 直接为数组，检查里显式区分了这两种形状
- v5.23 安全加固 + 可靠性 + 一致性（不是重构）：**通用代理路径先归一化再判定**——会改变路径结构的百分号编码（`%2F`、`%2e`、`%5C`、`%25`）直接 400，`..` 路径段一律拒绝，判定与转发的必须是同一个路径；**登录闸门移到口令校验之后**并按 `/24` 网段聚合，正确口令不再被别人的失败次数连坐，`(IP, 用户名)` 锁定保留；**首登强制改密从"提示"变成服务端 409 闸门**（只放行 `/me`、`/password`、`/logout`），前端把未改密用户钉在设置页；写盘改为 tmp + fsync 后依次 rename、任一失败用**操作前快照**回滚（不再出现"新密钥 + 旧密文"）；三处手写 HTTP 客户端补响应体超限兜底、告警/日志外发/自动备份的互斥锁加 10 分钟租约；角色更新真正接受 `editor` 且非法角色显式 400；前端修掉「切换到此凭据」必抛 `ReferenceError`、域名下拉超过 50 个时静默改到别的域名、页面规则编辑丢掉其余动作、「降为只读」文案与实际角色不一致（改为三选一 + 二次确认）；版本号 `5.23.0`
- v5.22 镜像验收从 23 项扩到 30 项：前端资源**逐个**请求（清单取自源码树，23 个 js/css/html）、SIGTERM 重启后旧会话/凭据/审计仍在（等价于重启与升级后的持久性）、整轮不往 `/app` 写一个字节（对应 compose 的 `read_only`）、Dockerfile 与 compose 声明的 42 个环境变量都能在代码里找到读取点（防"名字打错、静默失效"）。写前端资源检查时先用变异测试（只 COPY index.html 与 style.css）验证它真能报错——第一版从副本枚举清单，变异后仍然全绿，已修正为从源码取清单
- v5.25 第 3 轮复核整改（不含重构）：**KV 导出在客户端中途断开时不再挂起、不再绕过审计**——`waitDrain` 入口对已销毁/已结束的响应直接短接，`res.write()` 返回 `false` 后复判 `res.destroyed`/`res.writableEnded` 并按「客户端已断开」退出循环，handler 一定走到 `finally` 写 `kv-export` 审计（此前 2MB 处断开 10/10 永不返回、审计 0 条）；smoke 新增 §57：5 轮断连各落一条 `ok:false` 且写明「客户端已断开」，外加一次完整导出 `ok:true` 的对照；**`deploy:check` 的前端模块图环检测覆盖副作用导入** `import './x.js'`（此前用它造环仍然 33 通过，属门禁盲区）；R2-4 的两条断言从「不是 400」收紧为「等于 404」；版本号 `5.25.0`
- v5.33 D12 积压清理（无行为变化）：zones 复用 bindSelection · 写区域 AREA_OPTIONS 单一来源 · prompt()→askText ×5 · 弹窗样板收敛 mountModal + askCfAccount 焦点陷阱/Esc · GraphQL 助手 `server/graphql.js` · envNum/clampInt 收口 · r2-shared 复用 listCustom/ticketSig · store→logforward 入口注入解耦 · 静态服务去重 syscall/URL 复用
- v5.32 独立复审整改：审计归因补全 · DNS 批量导入走 batch · 用户角色/范围边界修正 · IPv6 分桶与 scrypt 队列上限 · 域名反查否定缓存/预算 · 自动备份原子更新与调度世代号 · 日志外发在途批次修复 · 上游分析错误不缓存 · passN 校验与透明升级 · 备份计数防注入 · R2/KV 批量并发与断连中止 · 前端导航去双渲染 · 死代码与未用导入清理
- v5.31 结构重构与可测性（无行为变化）：`store.js` 拆 9 个模块（门面 79 行，导出 63 名不变）· `router.js` 路由按域迁 `server/routes/*` + 注册表（入口 107 行）· `webdav.js` 收敛到共享有界请求骨架 · `smoke.mjs` 拆入口 33 行 + 19 个分域模块（833 条断言不变）并支持 `--grep` 断言过滤（静态定位最后匹配模块、跳过尾部模块；无匹配退出 1）
- v5.30 审计查询短结果缓存（按过滤条件复用匹配结果，审计文件指纹失效、LRU 4 条；翻页/重复查询不再全扫 5 万行）· section 40 日志外发批量测试夹具实例分离稳定化（断言未改）
- v5.29 受限账号域名列表首页后余页有界并行（抽 `server/zone-scan.js` + 16 条单测；页序/首错/上限语义不变）· `parseBind` 注释剥离改引号感知（TXT 引号内 `;`/`//` 不再被截断，+2 条断言）· 审计动作中文词表补齐 9 项（KV/备份/自动备份/R2 批量）
- v5.28 Webhook 签名密钥域分离（双发）：新增 `X-CFConsole-Signature-V2`（HKDF-SHA256 派生独立密钥，旧 `X-CFConsole-Signature` 保留至少一个 minor 周期，README 给出验签片段与迁移步骤）· 告警 Webhook 与日志外发共用的有界 POST 骨架抽为 `server/pinned-post.js`（+11 条定向单测，webdav 保持独立）· UI 检查关键等待条件轮询化（R2 复制/移动与批量删除、Email 启停/地址删除、Pages 域名），断言文本未改 · `AUTOBACKUP_PASSPHRASE_CMD` 超时 10s→30s，信号/超时终止的错误文案不再出现「（null）」
- v5.27 代码审计整治（不含大重构，可逐项回退）：日志外发永久错误改为丢弃并计入 `dropped`（`LOG_FORWARD_RETRY_MAX` 控制可重试上限，不再卡死 worker）· 告警域名级评估有界并发（`ALERT_CONCURRENCY` 默认 4，设 1 回退串行，保序且不吞异常）· 备份加密/解密改异步 scrypt 并加 `SCRYPT_CONCURRENCY` 闸门、恢复互斥（并发恢复 409）与导出体积上限 · R2 下载与静态文件改 `stream.pipeline` 释放上游连接 · 登出清理本地 `cf_*` 残留、控制台历史按用户分键、Token/Secret 改掩码弹窗 · 域名范围弹窗超 10 个凭据时明示并按需懒加载 · 版本号单一来源（`/api/login`、`/api/me` 下发 `package.json` 版本）· 通用代理路径安全策略抽为 `server/path-policy.js` 纯函数 + 62 条枚举单测 · `npm run check` 遍历 `server/ public/ scripts/` 全部 JS、`server/util.js` 统一公共助手
- v5.26 评审整改（两批，不含重构）：**启动路径不再因单个文件缺失而静默换钥匙**——`config.json` 缺失时先用 `.bak`，并**用它解一条真密文**证明与 `accounts.json` 同代，解不开就拒启（钥匙由 `ENCRYPTION_KEY` 提供时按其是否可用决定放行）· **审计链尾部截断 / 整份删除可发现**——新增 `data/audit-anchor.json` 记「应有多少条 + 尾哈希」，`verify` 增加 `anchor` 字段（`truncated` / `file-missing` / `tail-mismatch`）· **自动备份空前缀 400 拒绝**：淘汰前再判一次并只删本前缀下的对象 · **KV 导出两道时限**：`KV_EXPORT_IDLE_MS`（半开连接）与 `KV_EXPORT_TOTAL_MS`（慢而持续的客户端）· **建用户 / 改密改用异步 scrypt**，不再让全进程停摆 0.3 秒（重名检查在 await 后补一次）· 回滚自身失败时清理残留 `.tmp`（内含上一版明文元数据）· `docs/HINTS.md` 的 H1–H5 位置列改指拆分后的真实文件 · 补 `deploy-check` 要求的环境变量声明与 §40/§57 两处测试夹具的时序耦合（断言文本未改）
- v5.24 复核整改（不含重构）：**修掉「管理员首登强制改密」造成的错误屏**——未改密时设置页只渲染「修改管理密码」与「会话」，其余管理员区块不再发请求（此前是 4 个红框 + 8 条重复 toast），改密成功后用 `rerender()` 重跑视图，用户表/审计/备份/顶栏凭据与横幅一次性自愈，同文案 toast 1.5 秒内去重；**三处互斥锁带持有者令牌并改用单调时钟**（`hrtime.bigint`），被接管的旧任务结束时不再清掉新持有者的锁，租约时长改为 `max(30min, 3×间隔)`（自动备份另加 2 小时上限）；**KV 键名不再被误伤**——`..` 改按段判定、`%25` 仍拒绝但给出可执行的替代方案；**受限域名列表加 30 秒缓存**（键含规范化 query 与授权签名，上限 500 条）并把 `scan_capped` 接到界面上（顶部提示 + 「未在已扫描范围内找到」空态）；登录限流补纯用户维度（20 次/5 分钟，只作用于失败响应，成功即清零）；KV 导出背压改为手写监听器并显式 `off`（不再泄漏 `MaxListenersExceededWarning`）；回滚失败时文案不再出现「已回滚到操作前状态」，改为「磁盘可能处于混合状态 + 用 pre-restore-<tag> 还原」；`.bak` 同步失败留日志、tmp 写失败不再残留；域名取不回来时的错误框给出「去域名页重新选择」的链接，总览「管理」换账户时同步清 `zoneId`；弹窗加最小焦点陷阱；版本号 `5.24.0`
- v4.10 备份口令可由**外部命令**提供（`AUTOBACKUP_PASSPHRASE_CMD`，异步解析、10 秒超时、策略校验、与其他来源互斥）：把“怎么向 KMS 取密钥”留给操作方的脚本，本服务只负责执行与校验，不假装实现各家 KMS 协议
- v4.9 自动备份目标支持 **WebDAV**（Nextcloud / NAS / mod_dav）：只做备份需要的四个动作，Basic 认证、默认强制 https、前缀目录自动 MKCOL；保留份数按文件名时间序淘汰；切目标不清空另一套配置
- v4.8 日志外发：审计与告警历史实时推送到外部接收端（NDJSON 一条一请求、内存 FIFO + 指数退避 + 丢弃计数、可选 HMAC 签名、SSRF 防护与地址钉住）；设置页显示投递/失败/丢弃与最近错误，配置只走环境变量
- v4.7 告警新增 **Worker 异常率**——此前只能看域名侧的 5xx，Workers 抛错完全没人知道；这一项走账户级数据集 `workersInvocationsAdaptive`（按脚本统计、按异常率排序、样本量低于阈值不判定），且不依赖 `Zone:Read`（最小权限 Token 只给 Workers 也能用）；告警历史的「对象」列随之为域名/脚本通用
- v4.6 R2 桶级配置补齐：**生命周期规则**（按前缀到期删除 / 中止未完成分片，可启停；服务端校验 `maxAge` 与过渡动作，避免存进一条永远不生效的规则）与**自定义域**（绑定/启停/解绑，自动识别域名所属站点，托管域只读展示）——两者都落审计，且都在"整体替换"语义下验证过「加一条不会顶掉另一条」

## License

MIT
