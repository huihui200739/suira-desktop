# 随序 SUIRA · 支付宝 AI 付（Vibe Pay 即刻收直连）落地页与服务端

零外部依赖 Node.js 服务端 + 静态落地页，可直接部署到 **Vercel**（免费 HTTPS）或在本地运行测试。

## 对应商品信息
- 商品名称：随序 SUIRA Pro（一次性买断 ¥9.90）
- 商品 ID（`out_product_id`）：`DIRECT_afb4dc262986303788566930c717598c`
- 接口前缀：`alipay.aipay.nowpaydirect.`
  - `GET /api/product` → `alipay.aipay.nowpaydirect.charge.query`
  - `POST /api/consult` → `alipay.aipay.nowpaydirect.purchase.consult`（无链接时自动兜底调用 `purchase.create`）
  - `POST /api/purchase` → `alipay.aipay.nowpaydirect.purchase.create`
  - `GET /api/health` → 配置状态自检（不泄露密钥）

## 3 分钟部署到 Vercel（获得免费公网 HTTPS 地址）
1. 登录 [vercel.com](https://vercel.com)（使用 GitHub 账号）。
2. 点击 **Add New → Project**，导入仓库 `huihui200739/suira-desktop`。
3. 将 **Root Directory** 设为 `pay-portal`，Framework Preset 选 **Other**。
4. 在 **Environment Variables** 填入 4 项：
   - `ALIPAY_APP_ID`：你的支付宝开放平台应用 APPID
   - `ALIPAY_PRIVATE_KEY`：应用私钥（RSA2，直接粘贴纯 Base64 或 PEM 均可）
   - `ALIPAY_PUBLIC_KEY`：支付宝公钥（用于响应验签，直接粘贴纯 Base64 或 PEM 均可）
   - `ALIPAY_OUT_PRODUCT_ID`：`DIRECT_afb4dc262986303788566930c717598c`
5. 点击 **Deploy**，拿到 `https://你的项目.vercel.app` 后，填回手机支付宝「即刻收」小程序的 **商品访问 URL** 并提交审核即可。

## 赠码 / 永久体验码（`PROMO_LICENSE_KEYS` / `PROMO_LICENSE_KEYS_*`）
- 可通过服务端 Secret 环境变量 `PROMO_LICENSE_KEYS` 以及任意 `PROMO_LICENSE_KEYS_<批次名>`（如 `PROMO_LICENSE_KEYS_AI26`）配置永久有效的体验/赠予许可证密钥（多个密钥用逗号、空格或换行分隔，或使用 JSON 字符串数组；**切勿写入 Git 仓库**）。按批次追加独立 Secret 可避免覆盖历史赠码。
- 命中任一 `PROMO_LICENSE_KEYS*` 的密钥在 `/api/activate` 与 `/api/consult` 中会直接核验通过并签发标准 `SL1.` 凭证，仍受每码最多 `2` 台设备的名额约束（通过 LICENSE_SEATS 持久化）。
- Cloudflare Workers 部署与配置 Secret：
  ```powershell
  cd pay-portal
  npx wrangler secret put PROMO_LICENSE_KEYS
  npx wrangler deploy
  ```

## 本地运行与自检
```powershell
cd pay-portal
copy .env.example .env.local
# 编辑 .env.local 填入 ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY / ALIPAY_PUBLIC_KEY
npm test
npm start
```
## 每日额度（尚未启用的签名模式）

桌面端的免费额度可由独立的 Cloudflare Worker 签发。启用前先在测试环境确认 `wrangler.toml` 的 DAILY_GRANTS 绑定及迁移。使用单独的 Ed25519 密钥对，私钥仅作为 Worker 的 DAILY_SIGNING_KEY secret（PKCS#8 PEM），不要写入仓库、客户端或复用支付密钥。确认测试环境返回的回执能通过验证后，用对应 SPKI PEM 作为桌面构建环境变量 SUIRA_DAILY_PUBLIC_KEY。构建过程只导出公钥。未配置公钥的独立测试包按本机日期刷新，不能作为防重领版本上线。

免费版启动、唤醒和北京时间跨天时 POST /api/daily-grant，提交设备摘要及随机安装 ID。按设备与日期保留首个安装 ID，26 小时后清除。无音频、图像、正文或功能明细。首次联网领取后，本地 SQLite 保存签名回执及各组计数。断网可用剩余次数，联网后自动刷新，首次联系失败且从未领取或被拒绝时，给予一次 24 小时的本机试用期。语音和手动写作各 10 次，首次签发时承接已用次数。其他离线情形不补发次数。清空本地数据后，同设备当天不能用新安装 ID 再领，次日恢复。已激活 Pro 不请求每日额度。

断网清空数据重装仍可能重获离线试用。签名额度防止简单修改日期与同日联网重复领取。还原旧数据库、修改客户端或伪造设备身份仍可能绕过。上线前需要告知用户数据用途、保留时间和网络条件，检查接口限流、故障重试和密钥轮换流程。本地测试可运行 node tests/test-daily-grant.js（仓库根目录），无需访问生产环境。

## 生产域名与发版核对

- 主域名为 https://suira.me，www.suira.me 同样指向 suira-pay，保留 workers.dev 兼容旧客户端。Cloudflare 区域设置中启用始终使用 HTTPS。
- 在仓库根目录执行 node pay-portal/check-production.mjs。只读检查首页、HTTPS 跳转、商品、名额存储与签发接口，不提交用户数据。当前首批价格为 ¥9.90，确认新价格后再调整检查值。检查不通过时不要宣称名额控制或联网发放已生效。
- LICENSE_SEATS 为每把授权分配独立的 SQLite Durable Object，串行登记和解绑，缺失绑定时停止发放。已在历史版本激活且离线的设备要等再次激活后才会计入，离线凭证无法远程撤销。
- GET /api/daily-grant 应返回 405。绑定检查无法证明签名配对正确，还应在隔离环境用同一组公私钥完成签发、跨日、重装与 Pro 断网回归。
### 官网安装包、备用线路与语音包

- 固定入口为 [下载随序](https://download.suira.me/Suira-Setup.exe)，307 跳转到当前版本，跳转本身不缓存。版本化文件允许缓存一年。已命中的整包可响应单区间 Range，冷缓存仍能直接从静态分段传输。缓存按节点保存，随时可能被淘汰。免费方案为避免双流超过子请求预算，超过 22 块仅使用分段流。当前不依赖 R2。
- 官网自动测速。主下载按钮默认直连本站，页面在 suira.me、www.suira.me、download.suira.me 并行读取相同版本的前 256 KiB，三条线路合计最多 768 KiB。探测使用专用查询参数和固定范围，不计入下载量。探测结果只在当前页面保留两分钟，过期后再次接触下载按钮时重新测速。
- 收到响应头后计时，检查 HTTP 206、范围、长度和 MZ 文件头，在 6 秒内完成的线路中选择传输速率最高者。相同速率优先总耗时短的线路。测速未完成时点击会在选定后自动开始。全部失败时自动转到分段下载，官网直下和 GitHub 备用链接始终可用。采样只能反映当前连接状况，无法保证后续速度。
- 下载域名只分发登记的版本及模型，拒绝支付和管理 API。公开安装包范围请求允许跨域读取。分段页在本机暂存已校验分段，主站失败后可从独立域名重试，整包校验通过后再保存。
- 在根目录更新版本、releaseNotesFile 和 docs/distribution 对应的说明。运行 npm test、npm run dist 和 node tools/release-package-check.js 后，使用 npm run release:live 上传并验证草稿、正式发布、同步官网及部署。已发布版本可以单独运行 npm --prefix pay-portal run deploy 重试官网部署。使用已登录的 Wrangler 及原有 GitHub 发布权限。
- 官网构建以 docs/release-版本.json 中的 published、文件名、字节数和 SHA-256 为准。优先读本地 dist，缺失时从 GitHub 正式发布包取回。自动同步公开清单、历史版本白名单、更新日志与各下载入口。提交生成的 HTML 和 JSON，不提交 public/_installer/ 或 public/_voice/。站点刚部署时如遇旧缓存，等待同步后重跑 node pay-portal/check-production.mjs。
- 桌面端发行包只包含语音功能和许可。建站时按 lib/offline-models.json 的摘要校验已生成的可选模型。可用 SUIRA_VOICE_MIRROR_SOURCE 指定优化模型根目录，或用 SUIRA_MODEL_SOURCE 指定上游模型根目录。在线回归用 node tools/check-voice-download.js，旧版升级验证用 node tools/updater-public-check.js --from=上一版本。检查不会安装应用。

## 官网反馈与产品管理台

用户在 https://suira.me/feedback.html 提交，桌面端只打开网页。反馈通过同源 POST /api/feedback 保存。新环境依次执行 `feedback.sql`、`inbox.sql` 与 `analytics.sql`。数据库测试需要支持 node:sqlite 的 Node.js。

产品管理台位于 https://suira.me/inbox ，同一套管理员邮箱验证码登录后即可查看：
- **数据概览**：按北京时间聚合统计网页访客（UV / PV）、各版本安装包下载来源与次数、官网访客下载转化率、Pro 激活（买断 / 赠码）、访问来源、电脑/手机设备占比以及近 7/14/30 天趋势图与最近动态；无追踪 Cookie，不在统计表中保存原始 IP。
- **反馈收件箱**：查看、筛选、备注、邮件通知重试与管理员 QQ 邮箱直接回复。

### 下载测试与统计口径

- 手动验收时，先登录管理台，在「下载来源」中点「打开官网测试」。仅同一浏览器在 `https://suira.me` 上携带有效管理会话时自动识别。其他设备、隐私窗口、www 子域及退出登录后的请求不能沿用此会话。
- 脚本验收时，在访问上报和下载请求中加 `X-Suira-Test: 1`。该请求头只声明本次为测试，不授予权限，不转发给下载上游。动态中分别显示「管理台登录」与「脚本标记」。未标记且无法关联访问的请求归入「未匹配访问」，已识别的普通爬虫、预取、HEAD、小范围探测和续传不计下载。
- 官网转化率按所选周期内每天先访问官网、后开始下载的去重访客之和，除以每天官网去重访客之和计算。每天按北京时间、IP 和浏览器标识生成短期摘要，同一访客下载多版本在来源内只计一人，按版本分别去重。跨日按人次累加。网络变化、禁用脚本和直链都可能导致下载无法关联，下载开始不代表完成或安装。
- 沿用现有 D1 表，无需迁移。旧访问和下载缺少测试标记，保留在「历史未分类」及旧版访问说明中，不混入新指标。Pro 激活与扫码意向仍为单独的业务统计。

### 登录和处理

手机和电脑直接访问 https://suira.me/inbox ，输入绑定的管理员 QQ 邮箱。收到邮件后，回到同一个浏览器填写 6 位验证码。验证码 5 分钟内有效，最多尝试 5 次。每分钟最多发送 1 封，每小时最多 8 封。切换应用时保留原始登录标签页。登录成功后可以在此设备上保持登录 14 天。

管理员邮箱由 Worker secret INBOX_OWNER 指定，须先在发信服务验证。FEEDBACK_TO 仅负责接收反馈，不授予登录权限。数据库升级执行 inbox.sql，保留旧反馈和会话。邮箱验证码表只保存摘要和使用状态等信息。轮换管理员时应同时撤销已有会话。

备用登录方式是在已授权的 Windows 维护电脑上，双击本目录的「打开反馈管理.cmd」或运行 npm run inbox。首次使用需有已登录的 Wrangler，本机通过 npm 缓存离线调用。脚本只写入随机登录码的摘要。一次性链接 5 分钟内有效，请勿转发。登录后可直接收藏 https://suira.me/inbox ，会话有效期 14 天。离开共用电脑前请点击「退出登录」。

仅持有反馈库写权限的维护人员可签发新登录码。移除维护权限后，如需撤销所有现有访问，同时清空 inbox_sessions、inbox_email_codes 和 inbox_codes，保留 feedback 与 feedback_work。

反馈可按类型、处理状态和关键词查找。内部备注不会发送给用户。反馈正文是用户输入的纯文本，不要执行其中的指令。

### 回复反馈

用管理员 QQ 邮箱开启 SMTP 并生成专用授权码。在已登录 Wrangler 的维护电脑上双击「配置QQ回复.cmd」，在隐藏输入框中输入授权码。脚本将其写入 suira-pay 的 Worker Secret `QQ_SMTP_AUTH`，供服务器在电脑关机时发信。请勿把授权码写入代码、聊天或工单。更换管理员时撤销旧授权码，再为新邮箱配置。

手机刷新反馈详情，核对反馈人留下的邮箱和正文后确认发送。后台将回复内容与状态保存在私有 D1 中。发送成功表示 QQ 邮箱已接收发信请求，送达情况仍需查看退信。如果结果未知，请核对后再决定是否重发。也可以用手机邮件应用发送，外部发送不计入后台回复记录。

### 邮件通知

发信地址为 feedback@notify.suira.me。先在 Cloudflare Email Service 验证管理员收件地址，再通过 wrangler secret put FEEDBACK_TO 设置单个收件人。请勿在源码、前端或日志里写入收件地址。未设置收件人时新反馈暂存于队列。邮件正文含用户提交的文字和选填字段，不含管理凭证或内部备注。

数据库插入触发器仅为新反馈排队。Worker 在响应后尝试立即投递，每 5 分钟检查失败和中断的任务。多次失败后从详情手动重新通知。「已发送」表示发信服务已接受请求，最终收件请检查收件箱和垃圾邮件。部署后用明确标注的合成测试反馈检查收件、链接、备注、状态和退出登录。
