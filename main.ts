// Cross-symbol risk-adjusted momentum rotation bot for hourly Solana bars.
import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

type Order = BuyInput | SellInput;

// === 核心策略参数（针对 1H K线、72小时实盘赛窗及高手续费环境校准） ===
const EMA_FAST_PERIOD = 8; // 短期趋势响应，与基线周期对齐但仅作辅助确认
const EMA_SLOW_PERIOD = 24; // 1日趋势分界，过滤日内噪音与震荡磨损
const EMA_TREND_PERIOD = 36; // 1.5日中期趋势锚，避免逆大势接飞刀
const ATR_PERIOD = 14; // 波动率尺度，用于风险调整动量、仓位缩放与动态止损
const RSI_PERIOD = 14; // 过滤极端超买追高（如 Meme 币脉冲顶）
const MAX_HISTORY = 40; // 保留足够历史收盘价计算 6/18/36h 多周期动量

const LOOKBACK_SHORT = 6; // 6h 动量：快速捕捉 72h 窗口内新启动领涨币
const LOOKBACK_MID = 18; // 18h 动量：确认日内延续性
const LOOKBACK_LONG = 36; // 36h 动量：锚定跨日相对强弱

const MIN_WARMUP_BARS = 36; // 指标与长周期动量完全就绪的最少K线数
const TARGET_MAX_POSITIONS = 3; // 最多集中持有3只领涨标的，兼顾分散与跑赢等权基线
const ENTRY_SCORE_NORMAL = 1.15; // 正常市场宽度下的风险调整动量入场门槛
const ENTRY_SCORE_WEAK = 1.8; // 市场宽度偏弱时提高门槛，优先空仓防守
const ROTATION_MARGIN = 1.25; // 换仓滞后缓冲：新标的须大幅领先才换仓，防止手续费磨损
const MIN_HOLD_BARS = 6; // 非止损情况下的最短持有6小时，抑制高频来回打脸

const STOP_ATR_MULT = 2.6; // 初始硬止损：2.6倍ATR
const HARD_STOP_PCT = 0.055; // 单仓最大硬止损上限 5.5%，防止 Meme 币极端针刺
const TRAIL_ATR_BASE = 2.8; // 常规追踪止盈回撤幅度
const TRAIL_ATR_TIGHT = 2.0; // 浮盈 >= 5% 后收紧追踪止盈，锁定 72h 窗口利润
const PROFIT_TIGHTEN_PCT = 0.05;
const REF_ATR_PCT = 0.022; // 参考小时波动率 2.2%，用于反波动率仓位归一化

const BPS_NUM = Number(BPS);
const BPS_BIGINT = BigInt(BPS);

interface SymbolTracker {
  symbol: string;
  barsSeen: number;
  closes: number[];
  emaFast: number;
  emaSlow: number;
  emaTrend: number;
  atr: number;
  avgGain: number;
  avgLoss: number;
  prevClose: number;
  lastClose: number;
  lastOpen: number;
  lastHigh: number;
  // 持仓生命周期状态（独立于币种小数精度，按成交K线价格跟踪）
  entryPrice: number;
  peakPrice: number;
  holdBars: number;
  cooldownBars: number;
}

interface ScoredCandidate {
  symbol: string;
  score: number;
  rawMom: number;
  r6: number;
  atrPct: number;
  rsi: number;
  eligible: boolean;
}

const trackers = new Map<string, SymbolTracker>();

/** 严格字典序比较（不依赖系统 Locale，确保跨环境字节级确定性） */
function compareSymbols(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function getOrCreateTracker(symbol: string): SymbolTracker {
  let t = trackers.get(symbol);
  if (!t) {
    t = {
      symbol,
      barsSeen: 0,
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      emaTrend: 0,
      atr: 0,
      avgGain: 0,
      avgLoss: 0,
      prevClose: 0,
      lastClose: 0,
      lastOpen: 0,
      lastHigh: 0,
      entryPrice: 0,
      peakPrice: 0,
      holdBars: 0,
      cooldownBars: 0,
    };
    trackers.set(symbol, t);
  }
  return t;
}

function updateTracker(t: SymbolTracker, bar: Bar): void {
  const o = Number(bar.o);
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  if (
    !Number.isFinite(o) ||
    !Number.isFinite(h) ||
    !Number.isFinite(l) ||
    !Number.isFinite(c) ||
    c <= 0
  ) {
    return;
  }

  t.barsSeen += 1;
  t.lastOpen = o;
  t.lastHigh = h;
  t.lastClose = c;
  t.closes.push(c);
  if (t.closes.length > MAX_HISTORY) {
    t.closes.shift();
  }

  if (t.barsSeen === 1) {
    t.emaFast = c;
    t.emaSlow = c;
    t.emaTrend = c;
    t.atr = Math.max(h - l, c * 0.01);
    t.avgGain = 0;
    t.avgLoss = 0;
    t.prevClose = c;
    return;
  }

  const alphaFast = 2 / (EMA_FAST_PERIOD + 1);
  const alphaSlow = 2 / (EMA_SLOW_PERIOD + 1);
  const alphaTrend = 2 / (EMA_TREND_PERIOD + 1);
  t.emaFast = alphaFast * c + (1 - alphaFast) * t.emaFast;
  t.emaSlow = alphaSlow * c + (1 - alphaSlow) * t.emaSlow;
  t.emaTrend = alphaTrend * c + (1 - alphaTrend) * t.emaTrend;

  const tr = Math.max(h - l, Math.abs(h - t.prevClose), Math.abs(l - t.prevClose));
  t.atr = (t.atr * (ATR_PERIOD - 1) + tr) / ATR_PERIOD;

  const delta = c - t.prevClose;
  const gain = delta > 0 ? delta : 0;
  const loss = delta < 0 ? -delta : 0;
  t.avgGain = (t.avgGain * (RSI_PERIOD - 1) + gain) / RSI_PERIOD;
  t.avgLoss = (t.avgLoss * (RSI_PERIOD - 1) + loss) / RSI_PERIOD;
  t.prevClose = c;
}

function getRsi(t: SymbolTracker): number {
  if (t.avgLoss <= 1e-12) {
    return t.avgGain <= 1e-12 ? 50 : 100;
  }
  const rs = t.avgGain / t.avgLoss;
  return 100 - 100 / (1 + rs);
}

function getReturn(closes: number[], lookback: number): number {
  if (closes.length <= lookback) return 0;
  const past = closes[closes.length - 1 - lookback];
  const curr = closes[closes.length - 1];
  return past > 0 ? curr / past - 1 : 0;
}

function evaluateCandidate(
  t: SymbolTracker,
  roundTripCost: number,
  weakMarket: boolean
): ScoredCandidate {
  const c = t.lastClose;
  const atrPct = Math.max(t.atr / c, 0.006);
  const r6 = getReturn(t.closes, LOOKBACK_SHORT);
  const r18 = getReturn(t.closes, LOOKBACK_MID);
  const r36 = getReturn(t.closes, LOOKBACK_LONG);
  const rawMom = 0.45 * r6 + 0.35 * r18 + 0.2 * r36;
  const rsi = getRsi(t);

  const riskAdjMom = rawMom / atrPct;
  const emaSpread = t.emaSlow > 0 ? (t.emaFast - t.emaSlow) / t.emaSlow : 0;
  const overextPenalty = rsi > 76 ? (rsi - 76) * 0.08 : 0;
  const score = riskAdjMom + 1.5 * (emaSpread / atrPct) - overextPenalty;

  const scoreHurdle = weakMarket ? ENTRY_SCORE_WEAK : ENTRY_SCORE_NORMAL;
  const eligible =
    t.barsSeen >= MIN_WARMUP_BARS &&
    t.cooldownBars === 0 &&
    c > t.emaSlow &&
    c > t.emaTrend &&
    t.emaFast > t.emaSlow &&
    r6 > roundTripCost * 2.5 &&
    rawMom > roundTripCost * 3.0 &&
    rsi >= 48 &&
    rsi <= 78 &&
    score >= scoreHurdle;

  return { symbol: t.symbol, score, rawMom, r6, atrPct, rsi, eligible };
}

function syncPositionLifecycles(
  state: BarsState,
  symbols: string[],
  batchMap: Map<string, Bar>
): void {
  for (const sym of symbols) {
    const t = getOrCreateTracker(sym);
    const pos = state.positions.get(sym);
    const isHeld = pos !== undefined && pos.qty > 0n;
    const hasBar = batchMap.has(sym);

    if (isHeld) {
      if (t.holdBars === 0) {
        // 首次检测到成交：以当根K线开盘价近似成交价，避免不同币种数量精度差异
        t.holdBars = 1;
        t.entryPrice = t.lastOpen > 0 ? t.lastOpen : t.lastClose;
        t.peakPrice = Math.max(t.entryPrice, t.lastHigh, t.lastClose);
      } else {
        t.holdBars += 1;
        if (hasBar) {
          t.peakPrice = Math.max(t.peakPrice, t.lastHigh, t.lastClose);
        }
      }
    } else {
      if (t.holdBars > 0) {
        t.holdBars = 0;
        t.entryPrice = 0;
        t.peakPrice = 0;
      }
      if (t.cooldownBars > 0) {
        t.cooldownBars -= 1;
      }
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: { bars: Bar[] }): Order[] {
    // 1. 喂入K线数据更新指标（预热期同样必须执行）
    const batchMap = new Map<string, Bar>();
    for (const bar of batch.bars) {
      batchMap.set(bar.symbol, bar);
      updateTracker(getOrCreateTracker(bar.symbol), bar);
    }

    const symbols = state.hello.symbols.map((s) => s.symbol).sort(compareSymbols);
    syncPositionLifecycles(state, symbols, batchMap);

    if (state.warmingUp || state.equity <= 0n) {
      return [];
    }

    // 2. 谨慎转换 caps / fees 类型，避免 bigint 与 number 混算
    const maxOpen = Math.max(1, Math.floor(Number(state.hello.caps.max_open_positions)));
    const maxOrders = Math.max(0, Math.floor(Number(state.hello.caps.max_orders_per_bar)));
    const maxWeightBps = Math.max(0, Math.floor(Number(state.hello.caps.max_weight_bps)));
    const feeBps = Math.max(0, Number(state.hello.fees.fee_bps));
    const slippageBps = Math.max(0, Number(state.hello.fees.slippage_bps));
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    if (maxOrders === 0 || maxWeightBps === 0) {
      return [];
    }

    const roundTripCost = (2 * (feeBps + slippageBps)) / BPS_NUM;
    const maxSlippageBps = Math.min(300, Math.max(50, Math.ceil(slippageBps * 2 + 25)));

    // 3. 计算市场宽度（处于 24h EMA 之上的标的占比），熊市主动收缩仓位
    let validCount = 0;
    let bullishCount = 0;
    for (const sym of symbols) {
      const t = trackers.get(sym);
      if (t && t.barsSeen >= MIN_WARMUP_BARS && t.lastClose > 0) {
        validCount += 1;
        if (t.lastClose > t.emaSlow) bullishCount += 1;
      }
    }
    const breadth = validCount > 0 ? bullishCount / validCount : 0;
    const weakMarket = breadth < 0.28;
    const targetSlots = Math.min(
      maxOpen,
      breadth < 0.45 ? 2 : TARGET_MAX_POSITIONS
    );

    // 4. 跨品种打分并确定性排序（分数高优先，同分按品种名字母序）
    const scoredMap = new Map<string, ScoredCandidate>();
    const ranked: ScoredCandidate[] = [];
    for (const sym of symbols) {
      const t = trackers.get(sym);
      if (!t || !batchMap.has(sym) || state.close(sym) === null) continue;
      const cand = evaluateCandidate(t, roundTripCost, weakMarket);
      scoredMap.set(sym, cand);
      ranked.push(cand);
    }
    ranked.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : compareSymbols(a.symbol, b.symbol)
    );

    // 5. 卖出阶段：止损 / 追踪止盈 / 趋势破坏
    const sells: SellInput[] = [];
    const sellingSet = new Set<string>();
    const keptHeld: ScoredCandidate[] = [];
    let totalOpenPositions = 0;

    for (const sym of symbols) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty <= 0n) continue;
      totalOpenPositions += 1;

      const t = trackers.get(sym);
      const cand = scoredMap.get(sym);
      if (!t || !cand || !batchMap.has(sym)) continue;

      const c = t.lastClose;
      const gainPct = t.entryPrice > 0 ? (c - t.entryPrice) / t.entryPrice : 0;
      const hardStopPrice = Math.max(
        t.entryPrice - STOP_ATR_MULT * t.atr,
        t.entryPrice * (1 - HARD_STOP_PCT)
      );
      const trailMult =
        gainPct >= PROFIT_TIGHTEN_PCT ? TRAIL_ATR_TIGHT : TRAIL_ATR_BASE;
      const trailStopPrice = t.peakPrice - trailMult * t.atr;

      const hitHardStop = t.entryPrice > 0 && c <= hardStopPrice;
      const hitTrailStop = t.peakPrice > 0 && c <= trailStopPrice;
      const deepTrendBreak = c < t.emaTrend * 0.985;
      const softTrendBreak =
        t.holdBars >= MIN_HOLD_BARS && c < t.emaSlow && cand.rawMom < 0;

      if (hitHardStop || hitTrailStop || deepTrendBreak || softTrendBreak) {
        if (sells.length < maxOrders) {
          sells.push({
            side: 'sell',
            symbol: sym,
            qty: pos.qty,
            max_slippage_bps: maxSlippageBps,
          });
          sellingSet.add(sym);
          t.cooldownBars = hitHardStop ? 6 : hitTrailStop || deepTrendBreak ? 4 : 3;
        }
      } else {
        keptHeld.push(cand);
      }
    }

    // 6. 跨品种强弱轮动：仅当新龙头显著跑赢最弱持仓且满最短持有期才换仓
    const buyCandidates = ranked.filter(
      (c) => c.eligible && !state.positions.has(c.symbol) && !sellingSet.has(c.symbol)
    );
    let projectedOpen = totalOpenPositions - sellingSet.size;

    if (
      projectedOpen >= targetSlots &&
      keptHeld.length > 0 &&
      buyCandidates.length > 0 &&
      sells.length + 2 <= maxOrders
    ) {
      keptHeld.sort((a, b) =>
        a.score !== b.score ? a.score - b.score : compareSymbols(a.symbol, b.symbol)
      );
      const weakest = keptHeld[0];
      const strongestNew = buyCandidates[0];
      const weakTracker = trackers.get(weakest.symbol);
      const weakPos = state.positions.get(weakest.symbol);

      if (
        weakTracker &&
        weakPos &&
        weakPos.qty > 0n &&
        weakTracker.holdBars >= MIN_HOLD_BARS &&
        strongestNew.score > weakest.score + ROTATION_MARGIN
      ) {
        sells.push({
          side: 'sell',
          symbol: weakest.symbol,
          qty: weakPos.qty,
          max_slippage_bps: maxSlippageBps,
        });
        sellingSet.add(weakest.symbol);
        weakTracker.cooldownBars = 3;
        projectedOpen -= 1;
      }
    }

    // 7. 估算卖单成交后的可用现金（保守折价 200bps 覆盖开盘跳空与费率）
    const sellProceedsBps = BigInt(
      Math.max(9000, Math.floor(BPS_NUM - feeBps - slippageBps - 200))
    );
    let availableCash = state.cash;
    for (const s of sells) {
      const estVal = state.value(s.symbol, s.qty);
      availableCash += (estVal * sellProceedsBps) / BPS_BIGINT;
    }

    // 8. 买入阶段：按反波动率定仓，严格遵守单仓上限、最小下单额与可用现金
    const buys: BuyInput[] = [];
    const safeMaxWeightBps = Math.floor(maxWeightBps * 0.97);
    const baseSlotWeightBps = Math.floor(BPS_NUM / Math.max(1, targetSlots));
    const buyCostBufferBps = BigInt(Math.ceil(feeBps + slippageBps + 100));

    for (const cand of buyCandidates) {
      if (projectedOpen >= targetSlots) break;
      if (sells.length + buys.length >= maxOrders) break;
      if (availableCash < minNotional) break;

      const volScale = Math.min(1.35, Math.max(0.55, REF_ATR_PCT / cand.atrPct));
      const targetWeightBps = Math.min(
        safeMaxWeightBps,
        Math.floor(baseSlotWeightBps * volScale)
      );
      if (targetWeightBps <= 0) continue;

      let notional = (state.equity * BigInt(targetWeightBps)) / BPS_BIGINT;
      const maxCashSpend =
        (availableCash * (BPS_BIGINT - buyCostBufferBps)) / BPS_BIGINT;
      if (notional > maxCashSpend) {
        notional = maxCashSpend;
      }
      if (notional < minNotional || notional <= 0n) continue;

      buys.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: notional,
        max_slippage_bps: maxSlippageBps,
      });
      availableCash -= notional;
      projectedOpen += 1;
    }

    // 严格保证卖单在前、买单在后
    return [...sells, ...buys];
  },
});