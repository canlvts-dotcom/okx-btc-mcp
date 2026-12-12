// ============================================================================
// OKX BTC-USDT 现货交易 · 远程 Streamable HTTP MCP Server
// ----------------------------------------------------------------------------
// 安全模型：
//  1. OKX API Key / Secret / Passphrase 只存在于本服务的环境变量里，
//     绝不出现在聊天记录、代码或日志中。
//  2. Muse 只通过 HTTPS + Bearer Token（MCP_BEARER_TOKEN）调用本服务。
//  3. 默认开启欧易模拟盘（请求头 x-simulated-trading: 1）。
//     注意：模拟盘必须使用在 Demo Trading（模拟交易）模式下创建的 API Key，
//     实盘 Key 加模拟盘请求头会被欧易拒绝。
//  4. 服务端硬性限额（无法绕过）：
//     单笔买入 <= MAX_BUY_USDT（默认 100 USDT）
//     单笔卖出 <= MAX_SELL_BTC（默认 0.005 BTC）
//  5. Render 免费版重启会清空 data/auto-trade.json；AUTO_TRADE_CONFIG
//     环境变量（JSON 字符串）会在启动时自动恢复盯盘策略，已触发过的策略不会重复恢复。
// ============================================================================

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

// ---------------- 配置 ----------------
const PORT = Number(process.env.PORT || 3000);
const MCP_BEARER_TOKEN = (process.env.MCP_BEARER_TOKEN || "").trim();
const OKX_API_KEY = (process.env.OKX_API_KEY || "").trim();
const OKX_API_SECRET = (process.env.OKX_API_SECRET || "").trim();
const OKX_API_PASSPHRASE = (process.env.OKX_API_PASSPHRASE || "").trim();
const SIMULATED = String(process.env.OKX_SIMULATED_TRADING ?? "true").toLowerCase() !== "false";
const MAX_BUY_USDT = Number(process.env.MAX_BUY_USDT || 100);
const MAX_SELL_BTC = Number(process.env.MAX_SELL_BTC || 0.005);
const POLL_SECONDS = Math.max(5, Number(process.env.AUTO_TRADE_POLL_SECONDS || 10));

if (!MCP_BEARER_TOKEN) {
  console.error("[fatal] MCP_BEARER_TOKEN is not set. Refusing to start.");
  process.exit(1);
}

const OKX_BASE = "https://www.okx.com";
const INST_ID = "BTC-USDT";

// ---------------- 欧易 V5 REST 客户端 ----------------
function okxSign(timestamp, method, requestPath, body = "") {
  const prehash = timestamp + method.toUpperCase() + requestPath + body;
  return crypto.createHmac("sha256", OKX_API_SECRET).update(prehash).digest("base64");
}

async function okxRequest(method, requestPath, bodyObj = null, { auth = true } = {}) {
  const timestamp = new Date().toISOString();
  const body = bodyObj ? JSON.stringify(bodyObj) : "";
  const headers = { "Content-Type": "application/json" };
  if (auth) {
    if (!OKX_API_KEY || !OKX_API_SECRET || !OKX_API_PASSPHRASE) {
      throw new Error(
        "服务端未配置 OKX API 凭证（OKX_API_KEY / OKX_API_SECRET / OKX_API_PASSPHRASE），请在部署平台的环境变量中填写。"
      );
    }
    headers["OK-ACCESS-KEY"] = OKX_API_KEY;
    headers["OK-ACCESS-SIGN"] = okxSign(timestamp, method, requestPath, body);
    headers["OK-ACCESS-TIMESTAMP"] = timestamp;
    headers["OK-ACCESS-PASSPHRASE"] = OKX_API_PASSPHRASE;
    if (SIMULATED) headers["x-simulated-trading"] = "1";
  }
  const res = await fetch(OKX_BASE + requestPath, {
    method,
    headers,
    body: body ? body : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.code !== "0") {
    throw new Error(`欧易 API 错误 ${json.code ?? res.status}：${json.msg ?? JSON.stringify(json)}`);
  }
  return json.data;
}

async function getLastPrice() {
  const data = await okxRequest("GET", `/api/v5/market/ticker?instId=${INST_ID}`, null, { auth: false });
  return Number(data[0].last);
}

// ---------------- 服务端硬性限额 ----------------
function enforceBuyLimit(notionalUsdt) {
  if (!Number.isFinite(notionalUsdt) || notionalUsdt <= 0) throw new Error("买入金额无效。");
  if (notionalUsdt > MAX_BUY_USDT) {
    throw new Error(`单笔买入 ${notionalUsdt} USDT 超过服务端上限 ${MAX_BUY_USDT} USDT，已拒绝下单。`);
  }
}
function enforceSellLimit(btcAmount) {
  if (!Number.isFinite(btcAmount) || btcAmount <= 0) throw new Error("卖出数量无效。");
  if (btcAmount > MAX_SELL_BTC) {
    throw new Error(`单笔卖出 ${btcAmount} BTC 超过服务端上限 ${MAX_SELL_BTC} BTC，已拒绝下单。`);
  }
}

// ---------------- 下单 ----------------
async function placeSpotOrder({ side, orderType, usdtAmount, btcAmount, price }) {
  const body = { instId: INST_ID, tdMode: "cash", side, ordType: orderType };
  if (side === "buy" && orderType === "market") {
    enforceBuyLimit(usdtAmount);
    body.tgtCcy = "quote_ccy"; // 市价买入时 sz 按 USDT 计价
    body.sz = String(usdtAmount);
  } else if (side === "buy" && orderType === "limit") {
    enforceBuyLimit(btcAmount * price);
    body.sz = String(btcAmount);
    body.px = String(price);
  } else if (side === "sell") {
    enforceSellLimit(btcAmount);
    body.sz = String(btcAmount);
    if (orderType === "limit") body.px = String(price);
  }
  const data = await okxRequest("POST", "/api/v5/trade/order", body);
  return data[0];
}

async function placeTpSlOrder({
  algoType,
  side,
  sizeBtc,
  takeProfitPrice,
  takeProfitOrderPrice,
  stopLossPrice,
  stopLossOrderPrice,
}) {
  if (algoType === "oco" && !(takeProfitPrice && stopLossPrice)) {
    throw new Error("双向 OCO 需要同时设置止盈价和止损价。");
  }
  if (algoType === "conditional" && !(takeProfitPrice || stopLossPrice)) {
    throw new Error("条件单至少需要设置止盈价或止损价之一。");
  }
  if (side === "sell") enforceSellLimit(sizeBtc);
  if (side === "buy") {
    const ref = takeProfitPrice || stopLossPrice;
    if (ref) enforceBuyLimit(sizeBtc * ref);
  }
  // 欧易 /api/v5/trade/order-algo 的订单类型字段是 ordType，不是 algoOrdType：
  // ordType=conditional 是单向止盈/止损，ordType=oco 是止盈止损双向单（需同时给两个触发价）。
  // v1.1.0 之前这里传的是 ordType:"market" + algoOrdType:"conditional"，欧易不认，
  // 每次都报 51000 参数错误，导致自动买入后挂不上止盈止损。v1.2.0 按文档修正。
  // 官方示例：{"instId":"BTC-USDT","tdMode":"cross","side":"buy","ordType":"conditional",
  //   "sz":"2","tpTriggerPx":"15","tpOrdPx":"18"}（OKX API 文档 Place algo order）。
  const hasTp = !!takeProfitPrice;
  const hasSl = !!stopLossPrice;
  const ordType = hasTp && hasSl ? "oco" : "conditional";
  const body = {
    instId: INST_ID,
    tdMode: "cash",
    side,
    ordType,
    sz: String(sizeBtc),
  };
  if (takeProfitPrice) {
    body.tpTriggerPx = String(takeProfitPrice);
    body.tpOrdPx = takeProfitOrderPrice ? String(takeProfitOrderPrice) : "-1"; // -1 = 市价
  }
  if (stopLossPrice) {
    body.slTriggerPx = String(stopLossPrice);
    body.slOrdPx = stopLossOrderPrice ? String(stopLossOrderPrice) : "-1";
  }
  const data = await okxRequest("POST", "/api/v5/trade/order-algo", body);
  return data[0];
}

async function getOrderFillSize(ordId) {
  try {
    const data = await okxRequest("GET", `/api/v5/trade/order?instId=${INST_ID}&ordId=${ordId}`);
    return Number(data[0]?.fillSz || 0);
  } catch {
    return 0;
  }
}

// ---------------- 自动盯盘状态 ----------------
const STATE_FILE = path.join(process.cwd(), "data", "auto-trade.json");
const autoTrade = {
  enabled: false,
  config: null,
  lastPrice: null,
  lastCheckAt: null,
  lastTrigger: null,
  history: [],
};

function loadState() {
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    Object.assign(autoTrade, saved);
  } catch {
    // 首次启动没有状态文件是正常的
  }
}
function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(autoTrade, null, 2));
  } catch (e) {
    console.error("[auto-trade] 保存状态失败：", e.message);
  }
}
loadState();

// ---------------- 自动盯盘：启动时从环境变量恢复 ----------------
// Render 免费版重启会清空 data/auto-trade.json，导致盯盘策略丢失。
// AUTO_TRADE_CONFIG（JSON 字符串）是重启后自动恢复的兜底配置：
// 启动时如果没有保存的状态，就按它恢复并开启。已触发过的策略不会重复恢复：
// 恢复前会查最近已成交订单，如果已有同方向订单在触发价成交过，说明策略已执行过，跳过恢复。
// （成交记录查不到时按恢复处理，宁可多买一次低价，也不错过抄底机会；单笔限额仍会兜底。）
async function restoreAutoTradeFromEnv() {
  if (autoTrade.config) return; // 已有保存的状态（包括已触发过的），尊重它，不覆盖
  const raw = (process.env.AUTO_TRADE_CONFIG || "").trim();
  if (!raw) return;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("[auto-trade] AUTO_TRADE_CONFIG 不是合法 JSON，已忽略。");
    return;
  }
  const cfg = {
    triggerType: parsed.triggerType,
    triggerPrice: Number(parsed.triggerPrice),
    side: parsed.side,
    usdtAmount: parsed.usdtAmount !== undefined ? Number(parsed.usdtAmount) : undefined,
    btcAmount: parsed.btcAmount !== undefined ? Number(parsed.btcAmount) : undefined,
    once: parsed.once !== undefined ? !!parsed.once : true,
    takeProfitPrice: parsed.takeProfitPrice !== undefined ? Number(parsed.takeProfitPrice) : undefined,
    stopLossPrice: parsed.stopLossPrice !== undefined ? Number(parsed.stopLossPrice) : undefined,
    // v1.2.1：防重复检查只看 guardSince（毫秒时间戳或 ISO 时间）之后的成交。
    // 策略每次变更时把 guardSince 更新为变更时刻，之前的历史成交不算“已触发”。
    guardSince:
      parsed.guardSince !== undefined
        ? Number.isFinite(Number(parsed.guardSince))
          ? Number(parsed.guardSince)
          : Date.parse(parsed.guardSince)
        : undefined,
  };
  const bad = (v) => v === undefined || !Number.isFinite(v) || v <= 0;
  if (
    !["break_below", "break_above"].includes(cfg.triggerType) ||
    bad(cfg.triggerPrice) ||
    !["buy", "sell"].includes(cfg.side)
  ) {
    console.error("[auto-trade] AUTO_TRADE_CONFIG 缺少 triggerType / triggerPrice / side，已忽略。");
    return;
  }
  try {
    if (cfg.side === "buy") {
      if (bad(cfg.usdtAmount)) throw new Error("买入策略需要提供 usdtAmount。");
      enforceBuyLimit(cfg.usdtAmount);
    } else {
      if (bad(cfg.btcAmount)) throw new Error("卖出策略需要提供 btcAmount。");
      enforceSellLimit(cfg.btcAmount);
    }
    if (cfg.takeProfitPrice !== undefined && bad(cfg.takeProfitPrice)) {
      throw new Error("止盈价无效。");
    }
    if (cfg.stopLossPrice !== undefined && bad(cfg.stopLossPrice)) {
      throw new Error("止损价无效。");
    }
  } catch (e) {
    console.error("[auto-trade] AUTO_TRADE_CONFIG 校验失败，已忽略：", e.message);
    return;
  }
  // 防重复触发：查最近已成交订单
  // 注意：GET /api/v5/trade/orders-history 要求必传 instType（欧易文档：instType 为必填），
  // v1.1.0 没传 instType，查询失败后按 fail-open 逻辑仍恢复了旧配置，
  // 导致 2026-12-11 22:57 买入成交后重启又重装已触发过的 46000 配置、存在重复买入风险。
  // v1.2.0 补上 instType=SPOT，防重复检查才能真正生效。
  // v1.2.1：v1.2.0 的检查没有时间范围，最近 100 笔里只要有任何一笔历史买入
  // 低于触发价就误判“已触发”、永远不恢复（2026-12-12 日志实测）。
  // 现在只认 guardSince 之后（没填则最近 72 小时内）、且金额与策略接近的成交。
  try {
    const orders = await okxRequest(
      "GET",
      `/api/v5/trade/orders-history?instType=SPOT&instId=${INST_ID}&state=filled&limit=100`
    );
    const since =
      Number.isFinite(cfg.guardSince) && cfg.guardSince > 0
        ? cfg.guardSince
        : Date.now() - 72 * 60 * 60 * 1000;
    const matched = (orders || []).find((o) => {
      if (o.side !== cfg.side) return false;
      const avg = Number(o.avgPx);
      if (!Number.isFinite(avg) || avg <= 0) return false;
      const priceHit =
        cfg.triggerType === "break_below" ? avg <= cfg.triggerPrice : avg >= cfg.triggerPrice;
      if (!priceHit) return false;
      const fillAt = Number(o.fillTime || o.uTime || o.cTime);
      if (!Number.isFinite(fillAt) || fillAt < since) return false;
      // 金额接近才算本策略的成交（拿不到成交量时不按金额过滤）
      const fillSz = Number(o.accFillSz);
      if (Number.isFinite(fillSz) && fillSz > 0) {
        if (cfg.side === "buy" && cfg.usdtAmount) {
          const notional = avg * fillSz;
          if (Math.abs(notional - cfg.usdtAmount) > cfg.usdtAmount * 0.25) return false;
        }
        if (cfg.side === "sell" && cfg.btcAmount) {
          if (Math.abs(fillSz - cfg.btcAmount) > cfg.btcAmount * 0.25) return false;
        }
      }
      return true;
    });
    if (matched) {
      console.log(
        `[auto-trade] 检测到策略生效后已有成交达到触发价（ordId=${matched.ordId}，avgPx=${matched.avgPx}），不从环境变量恢复。`
      );
      return;
    }
  } catch (e) {
    console.error("[auto-trade] 恢复前检查成交记录失败，仍按环境变量恢复：", e.message);
  }
  autoTrade.config = cfg;
  autoTrade.enabled = true;
  saveState();
  console.log("[auto-trade] 已从环境变量 AUTO_TRADE_CONFIG 恢复盯盘策略。");
}
await restoreAutoTradeFromEnv();

let polling = false;
async function pollOnce() {
  if (polling) return;
  polling = true;
  try {
    const price = await getLastPrice();
    autoTrade.lastPrice = price;
    autoTrade.lastCheckAt = new Date().toISOString();
    const cfg = autoTrade.config;
    if (autoTrade.enabled && cfg) {
      const hit =
        (cfg.triggerType === "break_below" && price <= cfg.triggerPrice) ||
        (cfg.triggerType === "break_above" && price >= cfg.triggerPrice);
      if (hit) {
        const trigger = {
          at: autoTrade.lastCheckAt,
          price,
          triggerType: cfg.triggerType,
          triggerPrice: cfg.triggerPrice,
          side: cfg.side,
          result: null,
          tpSl: null,
        };
        try {
          let order;
          if (cfg.side === "buy") {
            order = await placeSpotOrder({ side: "buy", orderType: "market", usdtAmount: cfg.usdtAmount });
          } else {
            order = await placeSpotOrder({ side: "sell", orderType: "market", btcAmount: cfg.btcAmount });
          }
          trigger.result = { ok: true, ordId: order.ordId, state: order.state };
          // v1.2.0：下单成功后立即落盘（关闭 once 策略、记录触发、保存状态），
          // 再去挂止盈止损。此前是挂完止盈止损才落盘，期间一旦 Render 重启，
          // 状态文件丢失、环境变量又恢复旧配置，价格仍在触发价下方就会重复买入。
          autoTrade.lastTrigger = trigger;
          autoTrade.history.unshift(trigger);
          autoTrade.history = autoTrade.history.slice(0, 20);
          if (cfg.once !== false) autoTrade.enabled = false; // 单次触发后自动关闭
          saveState();
          // 可选：成交后自动挂止盈止损（方向与开仓相反）
          if (cfg.takeProfitPrice || cfg.stopLossPrice) {
            try {
              const fillSz =
                (await getOrderFillSize(order.ordId)) ||
                (cfg.side === "buy" ? cfg.usdtAmount / price : cfg.btcAmount);
              const opposite = cfg.side === "buy" ? "sell" : "buy";
              const algo = await placeTpSlOrder({
                algoType: "conditional",
                side: opposite,
                sizeBtc: fillSz,
                takeProfitPrice: cfg.takeProfitPrice,
                stopLossPrice: cfg.stopLossPrice,
              });
              trigger.tpSl = { ok: true, algoId: algo.algoId };
            } catch (e) {
              trigger.tpSl = { ok: false, error: e.message };
            }
          }
        } catch (e) {
          trigger.result = { ok: false, error: e.message };
          // 下单失败：同样记录并关闭单次策略，避免每 10 秒反复下单。
          // 成功路径已在下单后立即落盘，这里不再重复记录，避免 history 里出现两条。
          autoTrade.lastTrigger = trigger;
          autoTrade.history.unshift(trigger);
          autoTrade.history = autoTrade.history.slice(0, 20);
          if (cfg.once !== false) autoTrade.enabled = false;
          saveState();
        }
      }
    }
    saveState();
  } catch (e) {
    console.error("[auto-trade] 轮询失败：", e.message);
  } finally {
    polling = false;
  }
}
setInterval(pollOnce, POLL_SECONDS * 1000);

// ---------------- MCP Server ----------------
function createMcpServer() {
  const server = new McpServer({ name: "okx-btc-trader", version: "1.2.1" });

  const safe = (fn) => async (args) => {
    try {
      const data = await fn(args);
      return {
        content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
      };
    } catch (e) {
      return { content: [{ type: "text", text: `错误：${e.message}` }], isError: true };
    }
  };

  server.tool(
    "get_btc_price",
    "查询 BTC-USDT 现货实时行情（欧易公开接口，无需鉴权）",
    {},
    safe(async () => {
      const data = await okxRequest("GET", `/api/v5/market/ticker?instId=${INST_ID}`, null, { auth: false });
      const t = data[0];
      return {
        instId: t.instId,
        last: t.last,
        bid: t.bidPx,
        ask: t.askPx,
        open24h: t.open24h,
        high24h: t.high24h,
        low24h: t.low24h,
        vol24h: t.vol24h,
        ts: t.ts,
      };
    })
  );

  server.tool(
    "get_account_balance",
    "查询账户 BTC 与 USDT 可用余额（欧易现货账户）",
    {},
    safe(async () => {
      const data = await okxRequest("GET", "/api/v5/account/balance?ccy=BTC,USDT");
      return (data[0]?.details || []).map((d) => ({
        ccy: d.ccy,
        availBal: d.availBal,
        bal: d.bal,
        frozenBal: d.frozenBal,
      }));
    })
  );

  server.tool(
    "place_btc_order",
    "BTC-USDT 现货下单（市价/限价，买入/卖出）。服务端硬性限额：单笔买入 ≤ MAX_BUY_USDT，单笔卖出 ≤ MAX_SELL_BTC，超限直接拒绝。",
    {
      side: z.enum(["buy", "sell"]),
      orderType: z.enum(["market", "limit"]),
      usdtAmount: z.number().positive().optional(),
      btcAmount: z.number().positive().optional(),
      price: z.number().positive().optional(),
    },
    safe(async ({ side, orderType, usdtAmount, btcAmount, price }) => {
      if (side === "buy" && orderType === "market" && !usdtAmount) {
        throw new Error("市价买入需要提供 usdtAmount（USDT 金额）。");
      }
      if (side === "buy" && orderType === "limit" && !(btcAmount && price)) {
        throw new Error("限价买入需要提供 btcAmount 和 price。");
      }
      if (side === "sell" && !btcAmount) throw new Error("卖出需要提供 btcAmount（BTC 数量）。");
      if (side === "sell" && orderType === "limit" && !price) {
        throw new Error("限价卖出需要提供 price。");
      }
      return placeSpotOrder({ side, orderType, usdtAmount, btcAmount, price });
    })
  );

  server.tool(
    "place_btc_tp_sl_order",
    "BTC-USDT 现货止盈止损条件单。algoType=conditional 为单向条件单，algoType=oco 为双向单（需同时给止盈价和止损价）。触发后按市价成交（可另传委托价改为限价）。",
    {
      algoType: z.enum(["conditional", "oco"]),
      side: z.enum(["buy", "sell"]),
      sizeBtc: z.number().positive(),
      takeProfitPrice: z.number().positive().optional(),
      takeProfitOrderPrice: z.number().positive().optional(),
      stopLossPrice: z.number().positive().optional(),
      stopLossOrderPrice: z.number().positive().optional(),
    },
    safe(async (args) => placeTpSlOrder(args))
  );

  server.tool(
    "configure_auto_trade",
    "开启、关闭或修改服务端后台自动盯盘策略。触发后按市价执行一次（默认 once=true，触发后自动关闭），可附带自动挂止盈止损。triggerType：break_below 跌破触发 / break_above 突破触发。",
    {
      action: z.enum(["enable", "disable", "update"]),
      triggerType: z.enum(["break_below", "break_above"]).optional(),
      triggerPrice: z.number().positive().optional(),
      side: z.enum(["buy", "sell"]).optional(),
      usdtAmount: z.number().positive().optional(),
      btcAmount: z.number().positive().optional(),
      once: z.boolean().optional(),
      takeProfitPrice: z.number().positive().optional(),
      stopLossPrice: z.number().positive().optional(),
    },
    safe(async (args) => {
      if (args.action === "disable") {
        autoTrade.enabled = false;
        saveState();
        return { enabled: false, message: "自动盯盘已关闭。" };
      }
      const cfg = { ...(autoTrade.config || {}), ...args };
      delete cfg.action;
      if (!cfg.triggerType || !cfg.triggerPrice || !cfg.side) {
        throw new Error(
          "开启/修改策略需要提供 triggerType（break_below 跌破 / break_above 突破）、triggerPrice 和 side（buy/sell）。"
        );
      }
      if (cfg.side === "buy") {
        if (!cfg.usdtAmount) throw new Error("买入策略需要提供 usdtAmount。");
        enforceBuyLimit(cfg.usdtAmount);
      } else if (!cfg.btcAmount) {
        throw new Error("卖出策略需要提供 btcAmount。");
      } else {
        enforceSellLimit(cfg.btcAmount);
      }
      if (cfg.once === undefined) cfg.once = true;
      autoTrade.config = cfg;
      if (args.action === "enable") autoTrade.enabled = true;
      saveState();
      return {
        enabled: autoTrade.enabled,
        config: autoTrade.config,
        pollSeconds: POLL_SECONDS,
        message: autoTrade.enabled ? "自动盯盘已开启。" : "策略已保存（未开启）。",
      };
    })
  );

  server.tool(
    "get_auto_trade_status",
    "查看自动盯盘开关状态、最新监控价格和最近一次触发结果。",
    {},
    safe(async () => ({
      enabled: autoTrade.enabled,
      config: autoTrade.config,
      lastPrice: autoTrade.lastPrice,
      lastCheckAt: autoTrade.lastCheckAt,
      lastTrigger: autoTrade.lastTrigger,
      history: autoTrade.history,
      pollSeconds: POLL_SECONDS,
      simulated: SIMULATED,
      limits: { maxBuyUsdt: MAX_BUY_USDT, maxSellBtc: MAX_SELL_BTC },
    }))
  );

  return server;
}

// ---------------- HTTP 层 ----------------
const app = express();
app.use(express.json({ limit: "1mb" }));

function requireBearer(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(token);
  const b = Buffer.from(MCP_BEARER_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
}

app.get("/", (req, res) => {
  res.type("html").send(
    `<!doctype html><meta charset="utf-8"><title>OKX BTC Trader MCP</title>` +
      `<h1>OKX BTC Trader MCP Server</h1>` +
      `<p>模拟盘：${SIMULATED ? "开启" : "关闭（实盘！）"}</p>` +
      `<p>单笔买入上限：${MAX_BUY_USDT} USDT ｜ 单笔卖出上限：${MAX_SELL_BTC} BTC</p>` +
      `<p>自动盯盘：${autoTrade.enabled ? "开启" : "关闭"}</p>` +
      `<p>端点：POST /mcp（Streamable HTTP，Bearer 鉴权）</p>`
  );
});

app.get("/healthz", (req, res) =>
  res.json({ ok: true, simulated: SIMULATED, time: new Date().toISOString() })
);

app.post("/mcp", requireBearer, async (req, res) => {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => transport.close());
  try {
    const server = createMcpServer();
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("[mcp]", e);
    if (!res.headersSent) res.status(500).json({ error: String(e?.message || e) });
  }
});

app.get("/mcp", (req, res) =>
  res.status(405).json({ error: "请使用 POST /mcp（Streamable HTTP）。" })
);
app.delete("/mcp", (req, res) =>
  res.status(405).json({ error: "无状态模式：没有会话可删除。" })
);

app.listen(PORT, () => {
  console.log(
    `[okx-btc-mcp] listening on :${PORT} | simulated=${SIMULATED} | maxBuy=${MAX_BUY_USDT} USDT | maxSell=${MAX_SELL_BTC} BTC | poll=${POLL_SECONDS}s`
  );
});
