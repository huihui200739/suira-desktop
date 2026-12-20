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

## 赠码 / 永久体验码（`PROMO_LICENSE_KEYS`）
- 可通过服务端 Secret 环境变量 `PROMO_LICENSE_KEYS` 配置永久有效的体验/赠予许可证密钥（多个密钥用逗号、空格或换行分隔，或使用 JSON 字符串数组；**切勿写入 Git 仓库**）。
- 命中 `PROMO_LICENSE_KEYS` 的密钥在 `/api/activate` 与 `/api/consult` 中会直接核验通过并签发标准 `SL1.` 凭证，仍受每码最多 `2` 台设备的名额约束（配置 `SUIRA_LICENSES` KV 时跨实例持久化）。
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

免费版启动、唤醒和北京时间跨天时 POST /api/daily-grant，提交设备摘要及随机安装 ID。按设备与日期保留首个安装 ID，26 小时后清除。无音频、图像、正文或功能明细。首次联网领取后，本地 SQLite 保存签名回执及各组计数。断网可用剩余次数，联网后自动刷新，无可用签名时禁止重新发放。清空本地数据后，同设备当天不能用新安装 ID 再领，次日恢复。已激活 Pro 不请求每日额度。

本方案只防日常改时和清空重装。还原旧数据库、修改客户端或伪造设备身份仍可能绕过。上线前需要告知用户数据用途、保留时间和网络条件，检查接口限流、故障重试和密钥轮换流程。本地测试可运行 node tests/test-daily-grant.js（仓库根目录），无需访问生产环境。
