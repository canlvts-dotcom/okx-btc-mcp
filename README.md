# OKX BTC Trader MCP Server — 部署指南

远程 Streamable HTTP MCP 服务：Muse 通过 `POST https://你的域名/mcp` + Bearer Token 调用，
服务端再用你自己的 OKX API Key 做 HMAC-SHA256 签名去调欧易 V5 接口。
默认模拟盘（`x-simulated-trading: 1`），服务端硬性限额：单笔买入 ≤ 100 USDT、单笔卖出 ≤ 0.005 BTC。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `package.json` | 依赖：express、@modelcontextprotocol/sdk、zod |
| `server.mjs` | 全部逻辑：6 个 MCP 工具 + 自动盯盘后台轮询 + Bearer 鉴权 |
| `.env.example` | 环境变量模板（照着填，不要把填好的文件传到 GitHub） |
| `.gitignore` | 防止把 `node_modules`、`.env`、`data/` 传上去 |

## 1. 上传到 GitHub

1. 在 GitHub 新建一个仓库（名字随意，如 `okx-btc-mcp`），不用勾选 README。
2. 把本文件夹里的文件传上去（网页端 Add file → Upload files 即可）。
3. 千万不要上传填好密钥的 `.env`，只传 `.env.example`。

## 2. 部署到 Render（免费）

1. 打开 [render.com](https://render.com) 注册登录 → New → Web Service。
2. 选择刚才的 GitHub 仓库。
3. 按下面填写：
   - **Build Command**：`npm install`
   - **Start Command**：`npm start`
   - **Instance Type**：Free
4. 在 **Environment** 里逐项添加环境变量（见下方清单），点 Deploy。
5. 部署成功后会得到一个地址，如 `https://okx-btc-mcp.onrender.com`。
   MCP 地址就是：`https://okx-btc-mcp.onrender.com/mcp`
6. 在浏览器打开 `https://okx-btc-mcp.onrender.com/healthz`，看到 `{"ok":true,...}` 就是跑起来了。

> 注意：Render 免费版长时间没人访问会休眠，休眠期间自动盯盘轮询会暂停；
> 需要 24 小时盯盘要升级付费实例，或改用 Railway / 一台常开的 VPS。

## 3. 部署到 Railway（备选）

1. 打开 [railway.com](https://railway.com) → New Project → Deploy from GitHub repo，选仓库。
2. 在 Variables 里添加同样的环境变量，Railway 会自动分配一个 `https://xxx.up.railway.app` 域名。
3. MCP 地址：`https://xxx.up.railway.app/mcp`。

## 4. 临时测试：Cloudflare Tunnel（不用部署）

只想先验证能不能通时可以在自己电脑上跑：

```bash
npm install
MCP_BEARER_TOKEN=你的token node server.mjs
```

再开一个终端：

```bash
cloudflared tunnel --url http://localhost:3000
```

会得到一个 `https://xxx.trycloudflare.com` 临时地址，MCP 地址就是 `https://xxx.trycloudflare.com/mcp`。
临时地址重启就变，仅适合测试，不适合长期盯盘。

## 环境变量清单

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `MCP_BEARER_TOKEN` | 是 | Muse 调这个服务用的口令（随机生成的那串，见聊天记录最后） |
| `OKX_API_KEY` | 是 | 欧易 API Key（只填在平台后台，不发聊天框） |
| `OKX_API_SECRET` | 是 | 欧易 Secret Key |
| `OKX_API_PASSPHRASE` | 是 | 创建 API 时设的密码短语 |
| `OKX_SIMULATED_TRADING` | 否 | `true` = 模拟盘（默认），`false` = 实盘 |
| `MAX_BUY_USDT` | 否 | 单笔买入上限，默认 `100` |
| `MAX_SELL_BTC` | 否 | 单笔卖出上限，默认 `0.005` |
| `AUTO_TRADE_POLL_SECONDS` | 否 | 盯盘轮询间隔（秒），默认 `10`，最小 `5` |
| `PORT` | 否 | Render / Railway 会自动注入，不用填 |

## 重要提醒

- **模拟盘必须用 Demo Trading 模式下创建的 API Key**：在欧易 App 里先切换到模拟交易再创建 API，否则模拟盘请求头会被拒绝。
- API 权限只开**读取**和**交易**，绝不开**提现**。
- `MCP_BEARER_TOKEN` 和欧易密钥一样是密码，泄露了就换一串。
- 6 个工具：`get_btc_price`、`get_account_balance`、`place_btc_order`、`place_btc_tp_sl_order`、`configure_auto_trade`、`get_auto_trade_status`。

## 测试连通性

```bash
# 健康检查（不需要 Token）
curl https://你的域名/healthz

# MCP 初始化（需要 Token）
curl -X POST https://你的域名/mcp \
  -H "Authorization: Bearer 你的MCP_BEARER_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0"}}}'
```
