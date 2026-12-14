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
