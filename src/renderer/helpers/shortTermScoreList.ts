import * as Services from '@/services';
import * as TrainFilter from '@/utils/trainFilter';
import { FundApiType, KLineType, SingleKLineShapeNames } from '@/utils/enums';
import { Stock } from '@/types/stock';
import * as Score from './shortTermScore';
import * as Tech from './tech';
import { BuildDailyKFromTrends } from './stock';
import dayjs from 'dayjs';

/**
 * 评分行结构版本：新增/变更展示字段或评分口径时递增。
 * `pickScoreRow` 只认版本一致的缓存行，旧版本行会被视为未命中并重新计算，
 * 避免新增字段（如K线形态、是否放量、当日分时补全标记）在旧缓存上永远显示为空，
 * 也避免评分口径调整（如资金维度窗口 20 日 → 5 日）后继续用旧口径的分数。
 */
export const SCORE_ROW_VERSION = 14;

/**
 * 短线评分统一使用的数据源（Tushare）
 *
 * 只有 Tushare 源提供批量接口（日K / 资金流 / 涨跌比 / 市值档），其它源只能逐只请求；
 * 评分序列又按 source 分键存储，所以列表与个股详情页必须共用这一常量，
 * 否则两边读写的不是同一份缓存（详情页会重复计算、历史列对不上）。
 */
export const SHORT_SCORE_SOURCE = FundApiType.Tushare;

/** 短线评分列表输入项 */
export interface ShortTermScoreItem {
  code: string; // 6位代码
  name?: string;
  circMv?: number; // 流通市值（元）
  hybk?: { code: string; name: string } | null; // 手动设置的板块（优先）
}

/** 短线评分列表行（用于 STList 展示） */
export interface ShortTermScoreRow {
  code: string;
  name: string;
  total: number | null; // 综合评分 0~100
  grade: string; // A/B/C/D
  advice: string; // 操作建议
  summary: string; // 综合评语
  stockScore: number | null; // 个股维度得分
  sectorScore: number | null; // 板块维度得分
  marketScore: number | null; // 大盘维度得分
  volumeScore: number | null; // 量能得分 /30
  rsiScore: number | null; // RSI得分 /40
  rsiPattern: string; // RSI命中情形
  sectorTrend: string; // 板块趋势描述
  /**
   * 本次评分「板块维度」请求使用的板块代码（如 BK0428）
   *
   * 仅用于缓存一致性：短线评分按所选板块取板块K线后，若序列里的旧行是用别的板块算的，
   * 该行会被判为未命中并重算（否则换了板块却一直命中旧缓存，板块分永远是旧口径）。
   * 空串 = 未指定板块（走东财所属板块兜底），此时不参与校验。
   */
  boardCode?: string;
  moneyScore: number | null; // 资金得分 /30
  moneyNote: string; // 资金形态说明
  /** 最新交易日单根K线形态名称（复用 helpers/tech 识别结果） */
  klineShape?: string;
  /** 最新交易日K线是否阴线（true=阴线，false=阳线；无数据时 undefined） */
  klineYin?: boolean;
  /** 最新交易日K线实体大小（实体 / 近期平均实体，1=平均；越大实体越大。用于列表排序） */
  klineSize?: number;
  /** 最新交易日K线上影线长度（上影 / 近期平均影线，1=平均。用于同形态内排序） */
  klineUpperShadow?: number;
  /** 最新交易日K线下影线长度（下影 / 近期平均影线，1=平均。用于同形态内排序） */
  klineLowerShadow?: number;
  /** 近 10 个交易日涨幅（%），按评分基准日前的日K计算，不引入未来数据 */
  chg10d?: number | null;
  /** 最新交易日是否放量 */
  volumeExpanded?: boolean;
  /** 行结构版本（用于淘汰旧缓存行，见 SCORE_ROW_VERSION） */
  v?: number;
  /**
   * 当日K线由分时数据合成（「当日评分」）：当日日K生成后，再点「当日评分」会用官方日K覆盖该行
   */
  intraday?: boolean;
  /** 数据未就绪（日K不足 / 未覆盖到评分基准日）：不写入缓存，下次运行会重新取数计算并更新缓存 */
  pending?: boolean;
  /** 评分基准日尚未上市：确定性结论，会写入缓存以避免反复取数 */
  notListed?: boolean;
  /** 上市日期（YYYYMMDD），notListed 时用于展示 */
  listDate?: string;
  error?: string; // 评分失败原因
}

/**
 * 由各维度评分结果生成列表行（STList 与个股详情页共用）
 * 这样「个股详情页执行短线评分」与「列表批量评分」写入数据库缓存的字段结构完全一致。
 */
export function buildShortTermScoreRow(params: {
  code: string;
  name?: string;
  overall: Score.ShortTermScoreResult;
  market: Score.MarketScoreResult;
  sector: Score.SectorScoreResult;
  stock: Score.StockScoreResult;
  volume: Score.VolumeScoreResult;
  rsi: Score.RsiScoreResult;
  money: Score.MoneyScoreResult;
  /** 最新交易日单根K线形态名称（复用 helpers/tech 识别） */
  klineShape?: string;
  /** 最新交易日K线是否阴线 */
  klineYin?: boolean;
  /** 最新交易日K线实体大小（实体 / 近期平均实体） */
  klineSize?: number;
  /** 最新交易日K线上影线长度（上影 / 近期平均影线） */
  klineUpperShadow?: number;
  /** 最新交易日K线下影线长度（下影 / 近期平均影线） */
  klineLowerShadow?: number;
  /** 近 10 个交易日涨幅（%） */
  chg10d?: number | null;
  /** 最新交易日是否放量 */
  volumeExpanded?: boolean;
  /** 当日K线由分时合成（「当日评分」） */
  intraday?: boolean;
  /** 评分失败原因（有值时该行不会写入缓存，便于下次重算） */
  error?: string;
  /** 板块维度「请求使用」的板块代码（缓存一致性校验用，见 boardCode 字段说明） */
  boardCode?: string;
}): ShortTermScoreRow {
  const {
    code,
    name,
    overall,
    market,
    sector,
    stock,
    volume,
    rsi,
    money,
    klineShape,
    klineYin,
    klineSize,
    klineUpperShadow,
    klineLowerShadow,
    chg10d,
    volumeExpanded,
    intraday,
    error,
    boardCode,
  } = params;
  const row: ShortTermScoreRow = {
    code,
    name: name || code,
    total: overall.total,
    grade: overall.grade,
    advice: overall.advice,
    summary: overall.summary,
    stockScore: stock.available ? stock.score : null,
    sectorScore: sector.available ? sector.score : null,
    marketScore: market.available ? market.score : null,
    volumeScore: volume.available ? volume.score : null,
    rsiScore: rsi.available ? rsi.score : null,
    rsiPattern: rsi.pattern,
    sectorTrend: sector.available ? sector.trendDesc : '',
    boardCode: boardCode || '',
    moneyScore: money.available ? money.score : null,
    moneyNote: money.note,
    klineShape: klineShape || '',
    klineYin,
    klineSize,
    klineUpperShadow,
    klineLowerShadow,
    chg10d: chg10d ?? null,
    volumeExpanded: !!volumeExpanded,
    intraday: !!intraday,
    v: SCORE_ROW_VERSION,
  };
  if (error) {
    row.error = error;
  }
  return row;
}

/** 空评分行（取数/计算失败时使用） */
export function emptyShortTermScoreRow(code: string, name?: string): ShortTermScoreRow {
  return {
    code,
    name: name || code,
    total: null,
    grade: '',
    advice: '',
    summary: '',
    stockScore: null,
    sectorScore: null,
    marketScore: null,
    volumeScore: null,
    rsiScore: null,
    rsiPattern: '',
    sectorTrend: '',
    moneyScore: null,
    moneyNote: '',
    klineShape: '',
    v: SCORE_ROW_VERSION,
  };
}

/** 放量判定阈值：最新交易日成交量 / 前 5 个交易日平均成交量 ≥ 该倍数视为放量 */
export const VOLUME_EXPAND_RATIO = 1.5;

/**
 * 最新交易日单根K线形态（复用 helpers/tech 的 DescribeKlines 识别结果）
 * @param klines 已按评分基准日截断的日K
 * @param expectDay 评分基准日：若提供，则要求最后一根K线的日期与之相同，
 *                  否则说明数据没到当天（停牌/取数失败回退到旧缓存），不做判定，避免把旧交易日的形态与阴阳当成当日的
 * @returns name=形态名称，yin=是否阴线（收发阴），size=实体大小（实体/近期平均实体），
 *          upperShadow/lowerShadow=上/下影线长度（影线/近期平均影线）；数据不足/未到当日/识别失败返回 null
 */
export function describeLatestKlineShape(
  klines: Stock.KLineItem[],
  expectDay?: string
): { name: string; yin: boolean; size: number; upperShadow: number; lowerShadow: number } | null {
  if (!klines || klines.length <= 40) {
    return null;
  }
  const last = klines[klines.length - 1];
  if (expectDay && toDay(last?.date) !== toDay(expectDay)) {
    return null;
  }
  try {
    Tech.DescribeKlines(klines, true);
    const desc = last?.describe;
    if (!desc) {
      return null;
    }
    return {
      name: SingleKLineShapeNames[desc.sshapeType] || '',
      yin: !!desc.yin,
      size: Number(desc.size) || 0,
      upperShadow: Number(desc.top) || 0,
      lowerShadow: Number(desc.down) || 0,
    };
  } catch {
    return null;
  }
}

/** 最新交易日是否放量：当日成交量 / 前 5 个交易日平均成交量 ≥ VOLUME_EXPAND_RATIO */
export function isLatestVolumeExpanded(klines: Stock.KLineItem[]): boolean {
  if (!klines || klines.length < 6) {
    return false;
  }
  const today = Number(klines[klines.length - 1]?.cjl) || 0;
  const prev5 = klines.slice(-6, -1).reduce((s, k) => s + (Number(k?.cjl) || 0), 0) / 5;
  if (prev5 <= 0) {
    return false;
  }
  return today / prev5 >= VOLUME_EXPAND_RATIO;
}

/** 近 N 个交易日涨幅（%）：用评分基准日（K线最后一根）收盘价对比 N 根之前的收盘价，不引入未来数据 */
export function calcRecentChangePct(klines: Stock.KLineItem[], days = 10): number | null {
  if (!klines || klines.length <= days) {
    return null;
  }
  const last = Number(klines[klines.length - 1]?.sp);
  const prev = Number(klines[klines.length - 1 - days]?.sp);
  if (!last || !prev) {
    return null;
  }
  return Number((((last - prev) / prev) * 100).toFixed(2));
}

/**
 * 「无有效数据」的占位评分行：分值记 0，并写明原因
 *
 * 这类结果（如日K不足、取数失败、数据未覆盖到评分基准日）标记为 `pending`：
 * 不写入评分序列缓存，下次运行会重新取数计算，取到数据后再正常写缓存。
 */
export function zeroShortTermScoreRow(code: string, name?: string, reason?: string): ShortTermScoreRow {
  const row = emptyShortTermScoreRow(code, name);
  row.total = 0;
  row.grade = 'D';
  row.error = reason || '无有效数据';
  row.pending = true;
  return row;
}

/**
 * 「日K未覆盖到评分基准日」的占位行：分值一律留空（列表显示 `--`）
 *
 * 场景：最新交易日（盘中，或收盘后数据源还没生成当日日K）拿不到当日K线。
 * 此时若照常用上一交易日的K线算分，会把昨天的分数当成今天的分数展示，
 * 所以这里不计算、不写缓存，只保留说明；需要用「当日评分」（分时补全当日K线）或等次日数据到位后重算。
 */
export function uncoveredShortTermScoreRow(code: string, name?: string, reason?: string): ShortTermScoreRow {
  const row = emptyShortTermScoreRow(code, name);
  row.pending = true;
  row.error = reason || '日K未覆盖到评分基准日（当日行情未生成）';
  return row;
}

/**
 * 「评分基准日尚未上市」的占位行：不计分、不取数
 *
 * 与「无有效数据」不同，这是确定性结论（上市日期不会再变），因此**会写入评分序列缓存**，
 * 这样后续再评分（含训练日推进后的重复点击）不会再对这只股票发起取数，
 * 也就不会再刷「数据源未返回 daily 数据」的错误日志。
 */
export function notListedShortTermScoreRow(
  code: string,
  name: string | undefined,
  listDate: string,
  scoreDayKey: string
): ShortTermScoreRow {
  const row = emptyShortTermScoreRow(code, name);
  const list = toDay(listDate);
  const day = toDay(scoreDayKey);
  row.notListed = true;
  row.listDate = listDate.replace(/-/g, '');
  row.error = `尚未上市（上市日 ${list || listDate}，晚于评分基准日 ${day || scoreDayKey}），已跳过`;
  return row;
}

/**
 * 判断某只股票在评分基准日是否已上市
 * @param listDate 上市日期（YYYYMMDD / YYYY-MM-DD），缺省或无效时返回 null（无法判断，按已上市处理）
 * @param scoreDayKey 评分基准日（YYYYMMDD）
 * @returns true=已上市；false=尚未上市；null=上市日期未知
 */
export function isListedOnDay(listDate: string | undefined | null, scoreDayKey: string): boolean | null {
  const list = String(listDate || '').replace(/-/g, '').replace(/\//g, '').substring(0, 8);
  const day = String(scoreDayKey || '').replace(/-/g, '').substring(0, 8);
  if (!list || list.length < 8 || !/^\d{8}$/.test(list) || !/^\d{8}$/.test(day)) {
    return null;
  }
  return list <= day;
}

/** 日期统一成 YYYY-MM-DD（兼容 YYYYMMDD / 带时间） */
const toDay = (v: any): string => {
  const s = String(v || '').trim();
  if (/^\d{8}$/.test(s)) {
    return `${s.substring(0, 4)}-${s.substring(4, 6)}-${s.substring(6, 8)}`;
  }
  return s.substring(0, 10).replace(/\//g, '-');
};

/** 按日期截断K线：保留 <= date 的最后 keep 根 */
function sliceKlines(ks: Stock.KLineItem[] | undefined, date: string, keep: number): Stock.KLineItem[] {
  // 取数失败时上游可能返回 {error} 之类的对象，必须挡住，否则会抛异常把整只股票打成 0 分
  if (!ks || !Array.isArray(ks) || !ks.length) {
    return [];
  }
  // 关键：date 有两种写法（YYYYMMDD / YYYY-MM-DD），必须先统一成 YYYY-MM-DD 再比较。
  // 否则 `'2026-10-08' <= '20261019'` 恒为真（'-' < '1'），等于不截断，
  // 导致「按历史交易日算分」时拿到的始终是最新K线（含未来数据）而误判为「未覆盖到该交易日」。
  const target = date ? toDay(date) : '';
  if (!target) {
    return ks.length > keep ? ks.slice(-keep) : ks;
  }
  const cut = ks.filter((k) => toDay(k.date) <= target);
  return cut.length > keep ? cut.slice(-keep) : cut;
}

/**
 * 按日期截断资金明细
 *
 * 评分必须严格基于「评分基准日」为止的数据。上游取数可能因训练过滤未生效/数据源缓存
 * 而返回更晚的数据（个股详情页使用的是已截断的同一份数据），这里统一再切一次，
 * 保证列表侧与详情页口径完全一致，且缓存键与数据基准日对应。
 */
function sliceMoneyTo(mf: any, date: string, keep: number): { detailMain: number[]; detailRetail: number[] } {
  const dates: string[] = Array.isArray(mf?.detail_dates) ? mf.detail_dates : [];
  const main: number[] = Array.isArray(mf?.detail_main) ? mf.detail_main : [];
  const retail: number[] = Array.isArray(mf?.detail_retail) ? mf.detail_retail : [];
  if (!main.length) {
    return { detailMain: [], detailRetail: [] };
  }
  // 同 sliceKlines：date 可能是 YYYYMMDD 或 YYYY-MM-DD，统一成 YYYY-MM-DD 再比较
  const target = date ? toDay(date) : '';
  const keepIdx: number[] = [];
  dates.forEach((d, i) => {
    if (!d || !target || toDay(d) <= target) {
      keepIdx.push(i);
    }
  });
  const tail = keepIdx.slice(-keep);
  return {
    detailMain: tail.map((i) => Number(main[i]) || 0),
    detailRetail: tail.map((i) => Number(retail[i]) || 0),
  };
}

/** 个股对应的大盘评分基准指数（沪市→上证指数，创业板→创业板指，其余→深证成指） */
export function indexSecidOfStock(code: string): string {
  return code.startsWith('6') ? '1.000001' : code.startsWith('3') ? '0.399006' : '0.399001';
}

/** 单只股票评分的完整结果（各维度明细，个股详情页展示用） */
export interface ShortTermScoreDetail {
  overall: Score.ShortTermScoreResult;
  market: Score.MarketScoreResult;
  sector: Score.SectorScoreResult;
  stock: Score.StockScoreResult;
  volume: Score.VolumeScoreResult;
  rsi: Score.RsiScoreResult;
  money: Score.MoneyScoreResult;
}

/**
 * 单只股票在「某个交易日」的短线评分（纯计算，不取数）：
 * 传入的 K线/资金明细必须已按该交易日截断。列表批量评分、训练周期预计算、个股详情页
 * 共用这一个函数，保证同一天的评分口径完全一致。
 *
 * 注意：大盘维度的对比基准用 `baselineKlines`（市值风格板块优先，缺失时由调用方回退所属指数）。
 */
export function computeShortTermScoreForDate(params: {
  code: string;
  name?: string;
  klines: Stock.KLineItem[];
  baselineKlines?: Stock.KLineItem[] | null;
  boardKlines: Stock.KLineItem[];
  boardName: string;
  /** 板块维度「请求使用」的板块代码（写进行里，切换板块后据此重算该日） */
  boardCode?: string;
  upRatioMap?: Score.UpRatioMap | null;
  marketStats?: Score.MarketActivityStats | null;
  circMv?: number;
  detailMain?: number[];
  detailRetail?: number[];
  /** 评分基准日（YYYY-MM-DD / YYYYMMDD）：用于校验K线是否真的到当日，未提供则不校验 */
  scoreDay?: string;
  /** 当日K线由分时合成（「当日评分」）：标记在行上，便于界面区分与后续官方数据覆盖 */
  intraday?: boolean;
}): { row: ShortTermScoreRow; detail: ShortTermScoreDetail | null } {
  const { code, name, klines, baselineKlines, boardKlines, boardName, boardCode, upRatioMap, marketStats, circMv, detailMain, detailRetail, scoreDay, intraday } = params;
  if (!klines || klines.length < 30) {
    // 无有效数据：按 0 分写入缓存（见 zeroShortTermScoreRow 说明）
    // 同样记下请求的板块代码，避免下一轮因板块不一致被反复重算
    const row = zeroShortTermScoreRow(code, name, `日K数据不足（${klines?.length || 0}条）`);
    row.boardCode = boardCode || '';
    return { row, detail: null };
  }
  // 日K未覆盖到评分基准日（最新交易日行情尚未生成 / 个股停牌 / 上游取数失败回退到旧缓存）：
  // 分值一律留空（列表显示 --），不能把上一交易日的分数当成当日分数。
  // 不写缓存，下次运行会重新取数计算，或用「当日评分」按当日分时补全后计算。
  const lastDay = toDay(klines[klines.length - 1]?.date);
  if (scoreDay && lastDay !== toDay(scoreDay)) {
    return {
      row: uncoveredShortTermScoreRow(
        code,
        name,
        `数据未覆盖到 ${toDay(scoreDay)}（最后一根 ${lastDay || '--'}）：当日日K还没生成，可用「当日评分」按分时补全`
      ),
      detail: null,
    };
  }
  const market = Score.scoreMarket(klines, baselineKlines || [], upRatioMap);
  const sector = Score.scoreSector(klines, boardKlines, boardName);
  const volume = Score.scoreStockVolume(klines, marketStats, circMv);
  const rsi = Score.scoreStockRsi(klines);
  const money = Score.scoreStockMoney(detailMain, detailRetail);
  const stock = Score.scoreStock(volume, rsi, money);
  const overall = Score.composeShortTermScore(market, sector, stock);
  const latestShape = describeLatestKlineShape(klines, scoreDay);
  const row = buildShortTermScoreRow({
    code,
    name,
    overall,
    market,
    sector,
    stock,
    volume,
    rsi,
    money,
    boardCode,
    klineShape: latestShape?.name || '',
    klineYin: latestShape?.yin,
    klineSize: latestShape?.size,
    klineUpperShadow: latestShape?.upperShadow,
    klineLowerShadow: latestShape?.lowerShadow,
    chg10d: calcRecentChangePct(klines, 10),
    volumeExpanded: isLatestVolumeExpanded(klines),
    intraday,
  });
  return {
    row,
    detail: { overall, market, sector, stock, volume, rsi, money },
  };
}

/** 市值风格板块（大盘评分的对比基准，与个股详情页口径一致） */
export const SIZE_BOARD_NAMES = ['微盘股', '小盘股', '中盘股', '大盘股'];

/** 板块数据与基准日的最大间隔（天）：超过则认为该板块在基准日附近无行情，换下一个候选 */
const BOARD_NEAR_DAYS = 15;
/** 板块候选数量上限（与个股详情页一致） */
const BOARD_CANDIDATE_LIMIT = 10;

/** 评分序列缓存：{ 股票代码: { 交易日YYYYMMDD: 评分行 } } */
export type ShortTermScoreSeries = Record<string, Record<string, ShortTermScoreRow>>;

/** 单只股票的板块选择结果（所属板块 + 市值风格板块） */
export interface BoardChoice {
  board: { code: string; name: string } | null;
  sizeBoard: { code: string; name: string } | null;
}

/** 个股评分输入（所有序列均已按评分基准日截断） */
export interface StockScoreInputs {
  klines: Stock.KLineItem[];
  /** 大盘维度对比基准：市值风格板块优先，缺失时回退所属指数 */
  baselineKlines: Stock.KLineItem[];
  baselineName: string;
  boardKlines: Stock.KLineItem[];
  boardName: string;
  /** 板块维度请求使用的板块代码（写进行里，供缓存一致性校验） */
  boardCode: string;
  upRatioMap?: Score.UpRatioMap | null;
  marketStats?: Score.MarketActivityStats | null;
  circMv?: number;
  detailMain?: number[];
  detailRetail?: number[];
}

/**
 * 评分共享上下文
 *
 * 「列表批量评分 / 训练周期预计算 / 个股详情页」三条路径共用同一个上下文与同一套取数逻辑，
 * 保证「同一基准日 + 同一数据源」算出的分数完全一致：
 * - 预计算：把批量取到的数据（个股K线 / 资金 / 板块K线 / 涨跌比 / 市值档统计）塞进 ctx，
 *   逐日只在内存中切片 + 纯函数评分；
 * - 单只评分（列表补算、详情页）：走同一批函数，缺什么取什么，并回填 ctx 供后续复用。
 */
export interface ScoreSharedContext {
  source: FundApiType;
  /** 指数日K（secid -> 日K；取数时未截断，使用时按基准日切片） */
  indexKlinesMap: Record<string, Stock.KLineItem[]>;
  /** 个股日K（secid -> 日K，同上） */
  stockKlinesMap: Record<string, Stock.KLineItem[]>;
  /** 已对某标的做过「日K未覆盖基准日」重试的标记（每次运行每只最多重试一次，避免预计算逐日重复请求） */
  stockRetryMap: Record<string, boolean>;
  /** 资金流（code -> moneyflow） */
  moneyFlowMap: Record<string, any>;
  /** 板块日K（板块代码 -> 日K） */
  boardKlinesMap: Record<string, Stock.KLineItem[]>;
  /** 涨跌比（YYYYMMDD -> 当日涨跌数据） */
  upRatioMap: Score.UpRatioMap | null;
  /** 市值档成交统计（YYYYMMDD -> stats） */
  marketStatsMap: Record<string, any>;
  /** 板块选择缓存（"代码|基准日" -> 选择结果） */
  boardChoiceMap: Record<string, BoardChoice>;
  /** 东财所属板块缓存（secid -> 板块列表） */
  bankuaiMap: Record<string, any[]>;
  /** 板块名称 -> 板块代码 解析缓存 */
  boardCodeMap: Record<string, string>;
  /** 板块「某基准日下最后一个有行情的日期」缓存（"板块代码|基准日" -> 日期） */
  boardLastDateMap: Record<string, string>;
  /** 板块日K「取数中」的 promise（并发补算同一板块时只真正取一次） */
  boardPromiseMap: Record<string, Promise<Stock.KLineItem[]>>;
  /** 板块「基准日附近是否有行情」的判定基准日（训练模式=训练日，预计算=窗口末日） */
  referenceDate?: string;
  /**
   * 板块日K取数条数（默认 60）
   *
   * 逐日回看较长窗口（如技术指标曲线要算最近 120 个交易日）时，
   * 60 根覆盖不到窗口最早那几天，板块维度会被误判为「板块当时没有行情」，
   * 因此这类场景把上限放大到「窗口天数 + 60」。
   */
  boardKlineLimit?: number;
}

export function createScoreContext(source: FundApiType, init?: Partial<ScoreSharedContext>): ScoreSharedContext {
  return {
    source,
    indexKlinesMap: {},
    stockKlinesMap: {},
    stockRetryMap: {},
    moneyFlowMap: {},
    boardKlinesMap: {},
    upRatioMap: null,
    marketStatsMap: {},
    boardChoiceMap: {},
    bankuaiMap: {},
    boardCodeMap: {},
    boardLastDateMap: {},
    boardPromiseMap: {},
    ...(init || {}),
  };
}

/** 三大指数 secid（大盘对比基准 + 涨跌比日期来源 + 交易日历来源） */
const INDEX_SECIDS = ['1.000001', '0.399001', '0.399006'];

/** 拉取日K：统一走数据源（探测板块真实历史时传 allowSynthesis:false，避免用成分股合成值参与评分） */
async function fetchDayKlines(
  source: FundApiType,
  secid: string,
  limit: number,
  options?: { allowSynthesis?: boolean; ignoreTrain?: boolean }
): Promise<Stock.KLineItem[]> {
  const r = await Services.Stock.GetKFromDataSource(source, secid, KLineType.Day, limit, options);
  return ((r?.ks as Stock.KLineItem[]) || []);
}

/** 判断日K是否覆盖到指定交易日（最后一根日期 >= 目标日） */
export function klinesCoverDay(ks: Stock.KLineItem[] | undefined, day: string): boolean {
  if (!ks || !ks.length || !day) {
    return false;
  }
  return toDay(ks[ks.length - 1]?.date) >= toDay(day);
}

/**
 * 评分基准日为止的交易日（升序，YYYYMMDD）
 *
 * 取指数日K的日期（训练模式下已被收敛到训练日）+ 基准日本身：
 * 盘中当日日K还没生成时，指数日K也可能还没到这一天，但「当日评分」的基准日就是当天，
 * 列表的「近 N 日评分」列要包含它（列内没有评分时显示 --）。
 */
function recentDaysOnOrBefore(ctx: ScoreSharedContext, scoreDayKey: string): string[] {
  if (!scoreDayKey) {
    return [];
  }
  const set = new Set<string>();
  Object.keys(ctx.indexKlinesMap).forEach((s) => {
    (ctx.indexKlinesMap[s] || []).forEach((k) => {
      const d = String(k?.date || '').replace(/-/g, '').substring(0, 8);
      if (d && d <= scoreDayKey) {
        set.add(d);
      }
    });
  });
  set.add(scoreDayKey);
  return [...set].sort();
}

/** 分时数据的最后一个交易日（YYYYMMDD）；无分时数据返回空串 */
function trendLastDay(trends: Stock.TrendItem[] | undefined | null): string {
  if (!trends || !trends.length) {
    return '';
  }
  const d = toDay(trends[trends.length - 1]?.datetime);
  return d ? d.replace(/-/g, '') : '';
}

/**
 * 用分时数据合成「基准日」的日K
 *
 * 分时数据必须属于基准日（否则返回 null，交给调用方按「无法补全」处理）；
 * 昨收取日K序列里最后一根（< 基准日）的收盘价 —— 涨跌幅/振幅都依赖昨收；
 * 流通股本有值时用于估算换手率（量能维度的横向对比优先用换手率）。
 */
export function buildTrendBar(params: {
  secid: string;
  trends: Stock.TrendItem[] | undefined | null;
  klines: Stock.KLineItem[] | undefined;
  dayKey: string;
  circMv?: number;
}): Stock.KLineItem | null {
  const { secid, trends, klines, dayKey, circMv } = params;
  if (!dayKey || trendLastDay(trends) !== dayKey) {
    return null;
  }
  const target = toDay(dayKey);
  const prev = (klines || []).filter((k) => toDay(k?.date) < target).pop();
  const prevClose = Number(prev?.sp) || 0;
  const floatShares = circMv && prevClose > 0 ? circMv / prevClose : undefined;
  return BuildDailyKFromTrends({
    secid,
    trends: (trends || []) as Stock.TrendItem[],
    date: target,
    prevClose,
    floatShares,
  });
}

/** 把合成的当日K并入日K序列：先去掉「基准日及之后」的旧K，再追加到末尾 */
export function mergeTrendBar(klines: Stock.KLineItem[] | undefined, bar: Stock.KLineItem): Stock.KLineItem[] {
  const day = toDay(bar.date);
  return [...(klines || []).filter((k) => toDay(k?.date) < day), bar];
}

/**
 * 取当日分时数据
 *
 * 分时统一走数据源自己的服务层接口：Tushare 源用 tushare.ts 的 `GetTrendFromTushare`
 * （python 侧 `get_stock_trend`：把分笔聚合成分钟数据并按日归档，收盘后直接命中本地分钟库），
 * 其余数据源沿用 stock.ts 的统一入口（内部按设置分发）。
 * 训练模式下统一按训练日期截断，只保留训练日及之前的分时。
 */
export async function fetchTrendsOfSource(source: FundApiType, secid: string): Promise<Stock.TrendItem[]> {
  try {
    if (source === FundApiType.Tushare) {
      const r = await Services.Tushare.GetTrendFromTushare(secid);
      return TrainFilter.CutTrends((r?.trends as Stock.TrendItem[]) || []);
    }
    const r = await Services.Stock.GetTrendFromEastmoney(secid);
    return (r?.trends as Stock.TrendItem[]) || [];
  } catch {
    return [];
  }
}

/** 公共上下文：三大指数日K（缺失的才取，已预取的部分保持不动） */
export async function ensureIndexKlines(
  ctx: ScoreSharedContext,
  limit = 60,
  /** 强制重取（已有的也覆盖）：训练日很久远时要按更长的窗口重取，才能覆盖到补算窗口 */
  force = false
): Promise<Record<string, Stock.KLineItem[]>> {
  // 已有但根数不够时也要重取：上次可能只按 120 天取的指数日K，
  // 放大评分窗口后若不复取，交易日列表（recentDaysOnOrBefore）会被旧数据截断
  const need = Math.max(20, Math.floor(Number(limit) || 60));
  const missing = force
    ? INDEX_SECIDS.slice()
    : INDEX_SECIDS.filter((s) => {
        const list = ctx.indexKlinesMap[s];
        return !list || !list.length || list.length < need;
      });
  if (!missing.length) {
    return ctx.indexKlinesMap;
  }
  await Promise.all(
    missing.map(async (s) => {
      try {
        ctx.indexKlinesMap[s] = await fetchDayKlines(ctx.source, s, limit);
      } catch {
        ctx.indexKlinesMap[s] = [];
      }
    })
  );
  return ctx.indexKlinesMap;
}

/** 公共上下文：近 N 日涨跌比（日期来自指数日K，预计算可整段预取后直接塞进 ctx） */
export async function ensureUpRatio(ctx: ScoreSharedContext): Promise<Score.UpRatioMap> {
  if (ctx.upRatioMap && Object.keys(ctx.upRatioMap).length) {
    return ctx.upRatioMap;
  }
  await ensureIndexKlines(ctx);
  const dates = new Set<string>();
  Object.keys(ctx.indexKlinesMap).forEach((s) => {
    // 覆盖指数日K的全部日期：评分窗口按 K 线长度放大后，早期交易日同样需要涨跌比，
    // 否则那几天的大盘维度会被误判缺失、评分偏低
    (ctx.indexKlinesMap[s] || []).forEach((k) => {
      const d = String(k?.date || '').replace(/-/g, '').substring(0, 8);
      if (d) {
        dates.add(d);
      }
    });
  });
  const list = [...dates];
  if (!list.length) {
    ctx.upRatioMap = {};
    return ctx.upRatioMap;
  }
  try {
    ctx.upRatioMap = (await Services.Tushare.GetUpRatioFromTushare(list)) || {};
  } catch {
    ctx.upRatioMap = {};
  }
  return ctx.upRatioMap;
}

/** 公共上下文：某交易日的市值档成交统计（量能横向对比） */
export async function ensureMarketStats(ctx: ScoreSharedContext, dayKey: string): Promise<any> {
  const key = (dayKey || '').replace(/-/g, '');
  if (!key) {
    return null;
  }
  if (ctx.marketStatsMap[key] !== undefined) {
    return ctx.marketStatsMap[key];
  }
  try {
    ctx.marketStatsMap[key] = await Services.Tushare.GetMarketActivityStatsFromTushare(key);
  } catch {
    ctx.marketStatsMap[key] = null;
  }
  return ctx.marketStatsMap[key];
}

/** 板块名称清洗（去掉名字里附带的 BK 代码） */
const cleanBoardName = (name: string) => String(name || '').replace(/[，,]\s*BK\d+\s*$/i, '').trim();

/**
 * 东财所属板块（按 secid 缓存，避免同一只股票在多个交易日里重复请求）
 *
 * 注意缓存判定用 `!== undefined` 而不是真值判断：取数失败 / 真的没有板块时会缓存空数组，
 * 若按真值判断，每只股票都会再打一次接口（训练回看历史日期时，同一批股票会重复请求同一个 secid）。
 */
async function getBankuais(ctx: ScoreSharedContext, secid: string): Promise<any[]> {
  if (ctx.bankuaiMap[secid] !== undefined) {
    return ctx.bankuaiMap[secid];
  }
  try {
    const list = (await Services.Stock.GetStockBankuaisFromEastmoney(secid)) || [];
    ctx.bankuaiMap[secid] = Array.isArray(list) ? list : [];
  } catch {
    ctx.bankuaiMap[secid] = [];
  }
  return ctx.bankuaiMap[secid];
}

/**
 * 板块日K（真实数据，不用成分股合成值；按板块代码缓存）
 *
 * 空结果同样要缓存（`!== undefined`）：回看历史日期时，很多板块在训练日还没成立，
 * 取数为空是确定性结论；若按真值判断，每只候选到该板块的股票都会重复请求一次
 * （python 侧还会打印「板块K线缓存范围不足」，看起来像在无意义的反复重试）。
 */
async function getBoardKlines(ctx: ScoreSharedContext, boardCode: string): Promise<Stock.KLineItem[]> {
  if (ctx.boardKlinesMap[boardCode] !== undefined) {
    return ctx.boardKlinesMap[boardCode];
  }
  // 并发补算时同一板块只真正取一次（几十只股票常属同一板块，否则会重复取数）
  const inflight = ctx.boardPromiseMap[boardCode];
  if (inflight) {
    return inflight;
  }
  const task = (async (): Promise<Stock.KLineItem[]> => {
    try {
      return await fetchDayKlines(ctx.source, `90.${boardCode}`, ctx.boardKlineLimit || 60, { allowSynthesis: false });
    } catch {
      return [];
    }
  })().then((ks) => {
    ctx.boardKlinesMap[boardCode] = ks;
    delete ctx.boardPromiseMap[boardCode];
    return ks;
  });
  ctx.boardPromiseMap[boardCode] = task;
  return task;
}

/** 板块名称 -> 代码（按名称缓存；解析不到时也缓存空串，避免同一名称反复解析） */
async function resolveBoardCode(ctx: ScoreSharedContext, name: string): Promise<string> {
  const key = cleanBoardName(name);
  if (!key) {
    return '';
  }
  if (ctx.boardCodeMap[key] !== undefined) {
    return ctx.boardCodeMap[key];
  }
  try {
    const code = await Services.Stock.ResolveBoardCodeByName(key, ctx.source);
    ctx.boardCodeMap[key] = code || '';
    return ctx.boardCodeMap[key];
  } catch {
    ctx.boardCodeMap[key] = '';
    return '';
  }
}

/** 板块在 <= date 的最后一个有行情的日期（按"板块代码|基准日"缓存，预计算逐日调用时才够快） */
function boardLastDateOnOrBefore(ctx: ScoreSharedContext, boardCode: string, ks: Stock.KLineItem[], date: string): string {
  const key = `${boardCode}|${date || ''}`;
  const cached = ctx.boardLastDateMap[key];
  if (cached !== undefined) {
    return cached;
  }
  let last = '';
  if (ks && ks.length) {
    const target = date ? toDay(date) : '';
    ks.forEach((k) => {
      const d = toDay(k?.date);
      if (!d) {
        return;
      }
      if (target && d > target) {
        return;
      }
      if (d > last) {
        last = d;
      }
    });
  }
  ctx.boardLastDateMap[key] = last;
  return last;
}

/**
 * 解析某只股票在「基准日」的板块选择：
 * 所属板块（手动设置优先，其次东财所属板块）+ 市值风格板块（大盘评分对比基准）。
 *
 * 与个股详情页口径完全一致：候选取前 10 个，逐个按名称解析代码，
 * 并取「基准日附近仍有真实行情」的第一个；板块自身数据缺失时该维度不参与评分。
 *
 * 训练回看历史日期时，候选板块里常有一批「当时还没成立」的新板块（取不到基准日之前的K线）：
 * 这类板块直接跳过、换下一个候选（不再对它反复重试），实在没有「附近有行情」的候选时，
 * 退而选「离基准日最近、且基准日之前行情足够算分」的那个。
 */
export async function resolveBoards(
  ctx: ScoreSharedContext,
  code: string,
  secid: string,
  hybk: { code: string; name: string } | null | undefined,
  referenceDate: string
): Promise<BoardChoice> {
  const cacheKey = `${code}|${referenceDate || ''}`;
  if (ctx.boardChoiceMap[cacheKey]) {
    return ctx.boardChoiceMap[cacheKey];
  }
  const choice: BoardChoice = { board: null, sizeBoard: null };
  try {
    const boards = await getBankuais(ctx, secid);
    const candidates: { code: string; name: string }[] = [];
    if (hybk) {
      candidates.push({ code: hybk.code, name: hybk.name });
    }
    boards.forEach((b: any) => {
      if (b && b.code && !candidates.some((c) => c.code === b.code)) {
        candidates.push({ code: b.code, name: b.name });
      }
    });

    /**
     * 候选板块里「最接近基准日、且基准日及之前确有行情」的那个
     *
     * 训练回看历史日期时，很多候选板块（尤其新建的概念板块）在训练日还不存在，
     * 这类板块取不到基准日之前的K线，用于评分只会让板块维度缺失；
     * 因此优先用「基准日附近有行情」的候选，其次退而用「有行情但离基准日较远」的候选，
     * 避免最后落到一个当时根本不存在的板块上。
     */
    let fallback: { code: string; name: string; last: string } | null = null;
    // 板块评分所需的最少K线根数：凑不够的话评分仍会判成「板块K线数据不足」，兜底也没意义
    const minBars = Score.SHORT_TERM_SCORE_CONFIG.sectorDays + 1;

    for (const c of candidates.slice(0, BOARD_CANDIDATE_LIMIT)) {
      const resolved = (await resolveBoardCode(ctx, c.name)) || c.code;
      const ks = await getBoardKlines(ctx, resolved);
      const last = boardLastDateOnOrBefore(ctx, resolved, ks, referenceDate);
      if (!last) {
        // 板块在基准日及之前没有任何行情（板块当时尚未成立）→ 换下一个候选
        continue;
      }
      const near =
        !referenceDate ||
        Math.abs((new Date(toDay(referenceDate)).getTime() - new Date(last).getTime()) / 86400000) <= BOARD_NEAR_DAYS;
      if (near) {
        choice.board = { code: resolved, name: cleanBoardName(c.name) || c.name };
        break;
      }
      const refDay = toDay(referenceDate);
      const barsBefore = refDay ? ks.filter((k) => k?.date && toDay(k.date) <= refDay).length : ks.length;
      if (barsBefore >= minBars && (!fallback || last > fallback.last)) {
        fallback = { code: resolved, name: cleanBoardName(c.name) || c.name, last };
      }
    }
    if (!choice.board && fallback) {
      // 没有「附近有行情」的候选时，用最接近基准日、至少要真实存在的那个板块
      choice.board = { code: fallback.code, name: fallback.name };
    }
    if (!choice.board) {
      if (hybk) {
        choice.board = { code: hybk.code, name: cleanBoardName(hybk.name) };
      } else if (boards.length) {
        choice.board = { code: boards[0].code, name: cleanBoardName(boards[0].name) };
      }
    }

    const size = boards.find((b: any) => SIZE_BOARD_NAMES.includes(b?.name));
    if (size) {
      const sizeCode = (await resolveBoardCode(ctx, size.name)) || size.code;
      choice.sizeBoard = { code: sizeCode, name: size.name };
    }
  } catch {
    // 板块解析失败时按维度缺失处理
  }
  ctx.boardChoiceMap[cacheKey] = choice;
  return choice;
}

/**
 * 准备某只股票在某个评分基准日的全部输入（列表 / 预计算 / 详情页共用）
 *
 * 所有序列都严格按 `scoreDay` 截断，保证「预计算第 D 天的结果」与「训练日推进到 D 时现算的结果」
 * 以及「个股详情页看到的结果」完全同源同口径。
 */
export async function buildStockScoreInputs(
  ctx: ScoreSharedContext,
  item: ShortTermScoreItem,
  scoreDay: string,
  options?: { moneyFlow?: any }
): Promise<StockScoreInputs> {
  const code = item.code;
  const secid = code.startsWith('6') ? `1.${code}` : `0.${code}`;

  // 个股日K（预计算走批量预取，单只评分现取并回填缓存）
  if (!ctx.stockKlinesMap[secid]) {
    ctx.stockKlinesMap[secid] = await fetchDayKlines(ctx.source, secid, 250);
  }
  // 日K未覆盖到评分基准日（多为上游取数失败时回退到旧缓存所致）→ 重试拉取一次，
  // 每次运行每只标的只重试一次，避免预计算里逐日重复请求。
  if (scoreDay && !klinesCoverDay(ctx.stockKlinesMap[secid], scoreDay) && !ctx.stockRetryMap[secid]) {
    ctx.stockRetryMap[secid] = true;
    try {
      const retried = await fetchDayKlines(ctx.source, secid, 250);
      if (klinesCoverDay(retried, scoreDay) || (retried?.length || 0) > (ctx.stockKlinesMap[secid]?.length || 0)) {
        ctx.stockKlinesMap[secid] = retried;
      }
    } catch {
      // 重试失败保持原数据，由上层按「未就绪」处理（不写缓存，下次再试）
    }
  }
  const klines = sliceKlines(ctx.stockKlinesMap[secid], scoreDay, 250);

  await ensureIndexKlines(ctx);
  const indexKlines = sliceKlines(ctx.indexKlinesMap[indexSecidOfStock(code)], scoreDay, 60);

  // 板块 + 市值风格板块（基准日附近仍有行情的优先）
  const referenceDate = ctx.referenceDate || scoreDay;
  const choice = await resolveBoards(ctx, code, secid, item.hybk || null, referenceDate);
  let boardKlines: Stock.KLineItem[] = [];
  let boardName = '';
  if (choice.board) {
    boardKlines = sliceKlines(await getBoardKlines(ctx, choice.board.code), scoreDay, 60);
    boardName = choice.board.name;
  }

  // 大盘对比基准：市值风格板块优先，无数据时回退所属指数
  let baselineKlines = indexKlines;
  let baselineName = code.startsWith('6') ? '上证指数' : code.startsWith('3') ? '创业板指' : '深证成指';
  if (choice.sizeBoard) {
    const ks = sliceKlines(await getBoardKlines(ctx, choice.sizeBoard.code), scoreDay, 60);
    if (ks.length) {
      baselineKlines = ks;
      baselineName = choice.sizeBoard.name;
    }
  }

  // 资金：60日主力/散户明细（详情页可传入已取好的同名数据）
  let detailMain: number[] | undefined;
  let detailRetail: number[] | undefined;
  try {
    let mf = options?.moneyFlow;
    if (!mf) {
      mf = ctx.moneyFlowMap[code];
    }
    if (!mf) {
      mf = await Services.Tushare.GetMoneyFlowFromTushare(code, 60);
      ctx.moneyFlowMap[code] = mf;
    }
    const sliced = sliceMoneyTo(mf, scoreDay, 60);
    detailMain = sliced.detailMain;
    detailRetail = sliced.detailRetail;
  } catch {
    // 资金获取失败时按维度缺失处理
  }

  const upRatioMap = await ensureUpRatio(ctx);
  const marketStats = await ensureMarketStats(ctx, scoreDay);

  return {
    klines,
    baselineKlines,
    baselineName,
    boardKlines,
    boardName,
    // 「请求使用」的板块代码（item.hybk 优先 = 列表所选板块 / 个股手动板块）：
    // 存进评分行后，切换板块时会因代码不一致被判为未命中并重算，避免一直命中旧板块的分数
    boardCode: item.hybk?.code || '',
    upRatioMap,
    marketStats,
    circMv: item.circMv,
    detailMain,
    detailRetail,
  };
}

/**
 * 评分基准日归位到「真实交易日」
 *
 * 训练模式下基准日直接取自训练日期，而训练日期可能落在非交易日（节假日/周末）。
 * 此时 K线/资金等数据实际只到「该日之前的最后一个交易日」，若仍按非交易日读写缓存，
 * 就会把上一交易日的结果写成该日评分，之后再读取就会拿到名不副实（已过期）的分数。
 * 这里用指数日K（取时不截断）把基准日归位到 <= 该日期的最后一个真实交易日。
 */
export async function resolveScoreDate(source: FundApiType, date: string, ctx?: ScoreSharedContext): Promise<string> {
  const canonical = toDay(date);
  try {
    let ks: Stock.KLineItem[] = [];
    if (ctx && ctx.indexKlinesMap['1.000001'] && ctx.indexKlinesMap['1.000001'].length) {
      ks = ctx.indexKlinesMap['1.000001'];
    } else {
      // 关键：这里必须让训练过滤生效（不能传 ignoreTrain）。
      // 训练过滤生效时取到的是「截止到训练日」的数据，训练日为非交易日（周末/节假日）时，
      // 最后一根就是上一个真实交易日；若传 ignoreTrain，拿到的是「真实今天」的最近 N 根，
      // 筛 `<= 训练日` 永远为空，归位就形同虚设（缓存 key 会写成非交易日 → 必然未命中）。
      ks = await fetchDayKlines(source, '1.000001', 30);
      if (ctx) {
        ctx.indexKlinesMap['1.000001'] = ks;
      }
    }
    const dates = [...new Set(ks.map((k) => toDay(k?.date)).filter(Boolean))].sort();
    const before = dates.filter((d) => d <= canonical);
    if (before.length) {
      const resolved = before[before.length - 1].replace(/-/g, '');
      if (resolved !== date.replace(/-/g, '')) {
        console.warn(`[短线评分] 基准日 ${canonical} 不是交易日（或当天无数据），按 ${resolved} 读写评分缓存`);
      }
      return resolved;
    }
  } catch {
    // 归位失败时沿用原日期
  }
  return date.replace(/-/g, '');
}

/**
 * 取某交易日之前的一个交易日（YYYYMMDD）；取不到返回空串
 *
 * 给「分时推进还没走完 15:00」的口径用：此时只能用上一交易日的日K算评分。
 * 优先用已有的指数日K（resolveScoreDate 通常会先把 30 根塞进 ctx），避免多打一次接口；
 * 指数取不到时退回交易日历，再不行由调用方保持原基准日。
 */
export async function resolvePrevTradeDay(source: FundApiType, dayKey: string, ctx?: ScoreSharedContext): Promise<string> {
  const canonical = toDay(dayKey);
  if (!canonical) {
    return '';
  }
  const before = (ks: Stock.KLineItem[] | undefined) =>
    [...new Set((ks || []).map((k) => toDay(k?.date)).filter(Boolean))]
      .sort()
      .filter((d) => d < canonical)
      .pop() || '';
  const cached = ctx?.indexKlinesMap['1.000001'];
  const fromCache = before(cached);
  if (fromCache) {
    return fromCache.replace(/-/g, '');
  }
  try {
    const ks = await fetchDayKlines(source, '1.000001', 30);
    if (ctx && !(ctx.indexKlinesMap['1.000001'] || []).length) {
      ctx.indexKlinesMap['1.000001'] = ks;
    }
    const fromIndex = before(ks);
    if (fromIndex) {
      return fromIndex.replace(/-/g, '');
    }
  } catch {
    // 指数取数失败时退回交易日历
  }
  try {
    const dates = await fetchTradeCalendar(source, canonical.substring(0, 4));
    const prev = dates.filter((d) => d < dayKey.replace(/-/g, '')).pop();
    if (prev) {
      return prev;
    }
  } catch {
    // 交易日历也取不到：交给调用方
  }
  return '';
}

/** 取某年交易日历（返回 YYYYMMDD 升序；取数失败返回空数组） */
async function fetchTradeCalendar(source: FundApiType, year: string): Promise<string[]> {
  try {
    const dates =
      source === FundApiType.Tushare
        ? await Services.Tushare.GetTradeDatesFromTushare(year)
        : await Services.Akshare.GetTradeDatesFromAkshare(year);
    return (dates || [])
      .map((d: any) => String(d || '').replace(/-/g, '').substring(0, 8))
      .filter((d: string) => /^\d{8}$/.test(d))
      .sort();
  } catch {
    return [];
  }
}

/**
 * 某天是否交易日：直接查交易日历（按数据源分发）
 *
 * 交易日历是「哪天是交易日」的权威来源，不需要为了这个判断去取指数行情。
 * 注意不能只看「日历里有没有这一天」：本地日历可能只存了近期一段（其它取数路径也会往这张表里写），
 * 那样会把正常交易日误判成非交易日。因此只有确认日历「已覆盖到该日期之后」时才敢返回 false，
 * 否则退回「周一~周五」的粗判断（宁可多算一次，也不要直接跳过）。
 */
export async function isTradeDayOn(source: FundApiType, dayKey: string): Promise<boolean> {
  const day = toDay(dayKey);
  if (!day) {
    return false;
  }
  const key = day.replace(/-/g, '');
  try {
    const dates = await fetchTradeCalendar(source, key.substring(0, 4));
    if (dates.length) {
      if (dates.includes(key)) {
        return true;
      }
      // 日历里没有这一天：只有它已覆盖到该日期之后，才能断定这不是交易日
      if (dates[dates.length - 1] >= key) {
        return false;
      }
      console.warn(
        `[当日评分] ${day} 超出本地交易日历覆盖范围（日历截止 ${dates[dates.length - 1]}），按工作日兜底判断`
      );
    }
  } catch {
    // 取数失败：走下面的兜底判断
  }
  const weekday = dayjs(day).day();
  return weekday !== 0 && weekday !== 6;
}

/**
 * 取最近 count 个交易日（YYYYMMDD，升序）
 *
 * 用于短线评分列表的「近 N 日评分」历史列：直接用交易日历（「哪天是交易日」的权威来源），
 * 不再取指数日K —— 指数取数失败时历史列会整体消失，而交易日历不依赖行情数据。
 * 训练模式下按训练日收敛，因此不会取到训练日之后的交易日。
 */
export async function resolveRecentTradingDays(source: FundApiType, count: number): Promise<string[]> {
  if (!count || count <= 0) {
    return [];
  }
  const cap = (TrainFilter.GetTrainToDate() || '').replace(/-/g, '') || dayjs().format('YYYYMMDD');
  const year = Number(cap.substring(0, 4));
  const set = new Set<string>();
  // 年初时当年交易日可能不足 count 个，往前再补一年
  for (const y of [year, year - 1, year - 2]) {
    const dates = await fetchTradeCalendar(source, String(y));
    dates.forEach((d) => {
      if (d <= cap) {
        set.add(d);
      }
    });
    if (set.size >= count) {
      break;
    }
  }
  return [...set].sort().slice(-count);
}

/**
 * 预热某只股票的板块信息：拉取所属板块、解析候选板块代码
 *
 * 预计算用它把「需要批量取K线的板块代码」一次性收集好（所属板块候选 + 市值风格板块），
 * 避免逐日逐只重复解析；实际选择哪个板块仍由 resolveBoards 按基准日决定。
 */
export async function primeBoards(ctx: ScoreSharedContext, item: ShortTermScoreItem): Promise<string[]> {
  const code = item.code;
  const secid = code.startsWith('6') ? `1.${code}` : `0.${code}`;
  const codes: string[] = [];
  try {
    const boards = await getBankuais(ctx, secid);
    const candidates: { code: string; name: string }[] = [];
    if (item.hybk) {
      candidates.push({ code: item.hybk.code, name: item.hybk.name });
    }
    boards.forEach((b: any) => {
      if (b && b.code && !candidates.some((c) => c.code === b.code)) {
        candidates.push({ code: b.code, name: b.name });
      }
    });
    for (const c of candidates.slice(0, BOARD_CANDIDATE_LIMIT)) {
      const resolved = (await resolveBoardCode(ctx, c.name)) || c.code;
      if (resolved) {
        codes.push(resolved);
      }
    }
    const size = boards.find((b: any) => SIZE_BOARD_NAMES.includes(b?.name));
    if (size) {
      const sizeCode = (await resolveBoardCode(ctx, size.name)) || size.code;
      if (sizeCode) {
        codes.push(sizeCode);
      }
    }
  } catch {
    // 板块解析失败时按维度缺失处理
  }
  return [...new Set(codes)];
}

/**
 * 读取评分序列（一次取回整个股票池的序列，{ 股票代码: { 交易日: 评分行 } }）
 *
 * @param options.dates 只取这些交易日的行（强烈建议传）：
 *   预计算会把整段训练窗口写进序列，全量传回渲染进程可能有几十 MB，
 *   而列表实际只用「当前基准日 + 近 N 日历史列」。
 */
export async function loadScoreSeries(
  codes: string[],
  source: FundApiType,
  options?: { ignoreTrain?: boolean; dates?: string[] }
): Promise<ShortTermScoreSeries> {
  if (!codes || !codes.length) {
    return {};
  }
  try {
    // 带上行结构版本：只认当前版本的行，与 pickScoreRow 的判定保持一致
    return (
      (await Services.Tushare.GetShortTermScoreSeriesFromTushare(codes, source, {
        ...options,
        rowVersion: SCORE_ROW_VERSION,
      })) || {}
    );
  } catch {
    return {};
  }
}

/**
 * 从序列中取「评分基准日」的评分行
 *
 * 只认基准日当天的结果：取更早的一天会把上一交易日的分数当成今天的分数（名不副实的旧分），
 * 因此未命中就返回 null，由调用方现算并写回序列。
 */
export function pickScoreRow(
  series: Record<string, any> | undefined,
  date: string
): { row: ShortTermScoreRow; date: string } | null {
  if (!series || !date) {
    return null;
  }
  const target = date.replace(/-/g, '');
  const key = Object.keys(series).find((k) => String(k).replace(/-/g, '') === target);
  if (!key || !series[key] || typeof series[key] !== 'object') {
    return null;
  }
  const row = series[key] as ShortTermScoreRow;
  // 只认当前结构版本的缓存行：旧版本行缺少新增字段，视为未命中并重算
  if ((row as any).v !== SCORE_ROW_VERSION) {
    return null;
  }
  return { row, date: target };
}

/**
 * 缓存行的「板块维度」是否与本次请求一致
 *
 * 短线评分是用「当前所选板块」的板块K线算板块分（20% 权重）的：换板块后必须重算，
 * 否则会一直命中旧板块算出来的分。判定规则：
 * - 行未上市跳过（notListed）→ 不受影响；
 * - 本次未指定板块（走东财所属板块兜底）→ 不校验，沿用旧行；
 * - 行里没记录板块代码（本版本之前写的旧行）→ 有指定板块时视为不一致，重算一次；
 * - 其余按代码严格比较。
 */
export function isScoreRowBoardMatched(
  row: ShortTermScoreRow | null | undefined,
  hybkCode?: string
): boolean {
  if (!row || row.notListed) {
    return true;
  }
  const want = String(hybkCode || '');
  if (!want) {
    return true;
  }
  return String(row.boardCode || '') === want;
}

/**
 * 读某只股票在「某个基准日」的缓存评分行（详情页/列表共用的唯一分数来源）
 *
 * 命中即返回该日缓存行，未命中返回 null（由调用方现算并回写序列）。
 * 有了它，「列表分」与「详情页分」读的是同一份数据，不会再出现两边不一致。
 */
export async function getCachedScoreRow(params: {
  code: string;
  source: FundApiType;
  /** 训练日期（YYYY-MM-DD / YYYYMMDD）；留空表示非训练模式（按行情最后交易日） */
  date?: string;
}): Promise<{ row: ShortTermScoreRow; day: string } | null> {
  const { code, source } = params;
  const trainDay = params.date ? toDay(params.date) : '';
  let dayKey = '';
  if (trainDay) {
    dayKey = await resolveScoreDate(source, trainDay.replace(/-/g, ''));
  } else {
    try {
      const ks = await fetchDayKlines(source, '1.000001', 30);
      const dates = [...new Set(ks.map((k) => toDay(k?.date)).filter(Boolean))].sort();
      dayKey = (dates[dates.length - 1] || '').replace(/-/g, '');
    } catch {
      dayKey = '';
    }
  }
  if (!dayKey) {
    return null;
  }
  // 只取该基准日一行，避免把整条序列传回渲染进程
  const series = await loadScoreSeries([code], source, { dates: [dayKey] });
  const hit = pickScoreRow(series[code], dayKey);
  return hit ? { row: { ...hit.row, code, name: hit.row.name || code }, day: hit.date } : null;
}

/**
 * 回写评分序列（按交易日合并到每只股票自己的序列里）
 *
 * 返回是否全部写入成功。失败时打日志（不再静默）：写入失败意味着本次评分没有落库，
 * 下次点击短线评分仍要重新取数计算（表现就是「预计算跑完了还是慢」）。
 */
export async function saveScoreSeries(series: ShortTermScoreSeries, source: FundApiType): Promise<boolean> {
  if (!series || !Object.keys(series).length) {
    return true;
  }
  try {
    await Services.Tushare.SaveShortTermScoreSeriesToTushare(series, source);
    return true;
  } catch (e: any) {
    console.error('[短线评分] 评分序列写入失败，本次结果未落库（下次点击需重新计算）:', e?.message || e);
    return false;
  }
}

interface ComputeOptions {
  source: FundApiType; // K线数据源
  concurrency?: number; // 并发数，默认3
  shouldStop?: () => boolean; // 返回 true 时暂停（当前股票完成后停止取新任务）
  onRow?: (row: ShortTermScoreRow, item: ShortTermScoreItem, done: number, total: number) => void;
  /** 历史列需要的交易日数量（仅「当日评分」使用：交易日历取最近 N 个交易日） */
  historyDays?: number;
  /**
   * 近 N 个交易日里有缺失的评分行时，顺带补算并写回序列（0 / 不传 = 不补）
   *
   * 列表的「近 N 日评分」历史列直接读评分序列，缺哪天就显示 `--`；
   * 打开这个选项后，执行一次短线评分会把最近 N 个交易日里缺的 (股票 × 交易日) 一并补齐。
   */
  backfillDays?: number;
  /** 补算进度回调（补算是「股票 × 交易日」维度，与当日出分的进度分开回报） */
  onBackfill?: (info: { done: number; total: number; day: string }) => void;
  /**
   * 不使用评分缓存（默认 false）
   *
   * 为 true 时基准日不再从评分序列里取点，全部股票重新取数计算（算完仍会回写序列，
   * 供历史列 / 其他入口使用）；历史补算只补缺的交易日，不会重复重算刚算完的基准日。
   */
  ignoreCache?: boolean;
  /**
   * 时间推进（训练模式）：只用「<= 该时刻」的分时合成当日K（HH:MM，如 "10:30"）
   *
   * 不传 = 用当日全部分时（收盘口径）。时间推进时 K线形态 / 量能 / RSI 都按盘中已发生的部分算。
   */
  cutoffTime?: string;
  /**
   * 强制用分时合成当日K（默认 false）
   *
   * 训练模式下官方日K本来就是「收盘后」的完整数据（对盘中时点属于未来数据），
   * 时间推进时必须按分时重建当日K，不能因为日K已覆盖当日就跳过。
   */
  forceIntraday?: boolean;
  /**
   * 复用的当日分时（secid -> 当日全部分时）
   *
   * 时间推进每分钟都要重算一遍，传入这份缓存后只做「按时间截断 + 重算形态」，
   * 不再重复取数；对象会被就地填充（调用方可长期持有）。
   */
  trendsMap?: Record<string, Stock.TrendItem[]>;
  /** 复用的个股日K（secid -> 日K），同上，避免时间推进时反复取数 */
  klinesMap?: Record<string, Stock.KLineItem[]>;
  /**
   * 评分基准日口径（默认 'trainDay'）
   *
   * - 'trainDay'：按训练日（基准日）当天的完整日K计算 —— 分时推进已走到 15:00 收盘后用这个；
   * - 'prevDay'：基准日取「上一交易日」，按上一交易日的日K计算 —— 分时推进还没开始 / 还没走完时用这个，
   *   否则会拿到训练日收盘（对盘中时点属于未来数据）的K线，评分与形态都会「预知」当天结果。
   *   结果的缓存键随基准日一起前移，写的是上一交易日那一行（与历史补算同口径）。
   */
  scoreDayMode?: 'trainDay' | 'prevDay';
}

/** 分时时间（HH:MM）：兼容 "YYYY-MM-DD HH:MM[:SS]" 与 "HH:MM[:SS]" */
export function trendClockOf(datetime?: string): string {
  const s = String(datetime || '');
  return s.length >= 16 ? s.substring(11, 16) : s.substring(0, 5);
}

/**
 * 批量计算股票短线评分（与个股详情页"短线评分"同源逻辑）：
 * 个股(量能20+资金60，RSI 仅展示不计入) 60% + 板块 20% + 大盘 20%，缺失维度按剩余权重归一化。
 *
 * 评分结果按「个股时间序列」缓存（一只股票一条序列，含多个交易日的评分行）：
 * - 训练模式下先按训练日（归位到真实交易日）在序列里取点，命中的直接出分、零取数；
 * - 未命中的才取数计算，算完合并回各自的序列，之后（含训练日推进后的回看）直接命中。
 *
 * 公共数据（指数K线 / 涨跌比 / 市值档统计）只准备一次，个股数据并发拉取并逐只回调，支持中途暂停。
 *
 * options.backfillDays > 0 时，当日出分结束后还会补算「最近 N 个交易日」里缺失的评分行
 * （列表「近 N 日评分」历史列的缺口），补算复用同一个 ctx，不会再重复取数。
 */
export interface ComputeRowsResult {
  rows: ShortTermScoreRow[];
  /** 评分基准日（YYYYMMDD）；未确定时为空串 */
  scoreDayKey: string;
  /** 评分基准日为止的交易日（YYYYMMDD，升序，含基准日），供列表「近 N 日评分」历史列使用 */
  recentDays: string[];
}

/** 每只股票评分所需的日K根数（与单只取数口径一致） */
const SCORE_KLINES_PER_STOCK = 250;

/** 资金流取数天数（与单只取数口径一致：60 日主力/散户明细） */
const MONEY_FLOW_DAYS = 60;

/**
 * 批量预取个股资金流（60 日主力/散户明细）
 *
 * 逐只调 GetMoneyFlowFromTushare 是 N 次串行 IPC（常驻 python 服务单线程处理），
 * 是列表评分里最耗时的一段；这里一次批量取回（python 侧 6 线程并发、命中各自缓存）。
 * 批量失败 / 个别股票失败的，仍由 buildStockScoreInputs 逐只兜底，不改变评分口径。
 */
async function prefetchMoneyFlow(ctx: ScoreSharedContext, codes: string[]): Promise<void> {
  const pending = Array.from(new Set((codes || []).filter((c) => c && !ctx.moneyFlowMap[c])));
  if (!pending.length) {
    return;
  }
  try {
    const map = await Services.Tushare.BatchGetMoneyFlowFromTushare(pending, MONEY_FLOW_DAYS);
    Object.keys(map || {}).forEach((code) => {
      const mf = map[code];
      // 批量接口对单只失败会返回 { error }：不能塞进 ctx，交给逐只兜底重试
      if (mf && !mf.error) {
        ctx.moneyFlowMap[code] = mf;
      }
    });
    console.log(`[短线评分] 批量资金流预取 ${pending.length} 只，命中 ${Object.keys(map || {}).length} 只`);
  } catch {
    // 批量失败时退回逐只取数，不影响主流程
  }
}

/** 每补算多少个交易日落盘一次（控制单次写入的 payload 大小） */
const BACKFILL_FLUSH_DAYS = 5;

/** 历史补算时「同一个交易日内」的并发股票数（取数都走 ctx 缓存/批量，4 路足够且不会压垮接口） */
const BACKFILL_CONCURRENCY = 4;

/**
 * 补算「近 N 个交易日」里缺失的 (股票 × 交易日) 评分行并写回评分序列
 *
 * 与常规评分共用同一个 ctx（日K / 资金 / 板块 / 指数 / 涨跌比 / 市值档统计都在里面缓存），
 * 所以对同一批股票只在内存里逐日切片重算，不会重复取数；已写库的行不会再算。
 */
async function backfillScores(params: {
  items: ShortTermScoreItem[];
  ctx: ScoreSharedContext;
  source: FundApiType;
  /** 需要覆盖的交易日（YYYYMMDD，升序，含基准日） */
  days: string[];
  shouldStop?: () => boolean;
  onProgress?: (info: { done: number; total: number; day: string }) => void;
}): Promise<{ filled: number; skipped: number; truncated: boolean }> {
  const { items, ctx, source, days, shouldStop, onProgress } = params;
  const targets = [...new Set(days)].filter(Boolean).sort();
  if (!targets.length || !items.length) {
    return { filled: 0, skipped: 0, truncated: false };
  }
  const codes = items.map((i) => i.code);
  // 先看这些交易日已经有哪些行（只认当前版本），缺的才补
  let existing: ShortTermScoreSeries = {};
  try {
    existing = await loadScoreSeries(codes, source, { dates: targets });
  } catch {
    existing = {};
  }
  const missing: { item: ShortTermScoreItem; dayKey: string }[] = [];
  items.forEach((item) => {
    targets.forEach((dayKey) => {
      const hit = pickScoreRow(existing[item.code], dayKey);
      // 命中但板块维度不一致（所选板块变了）→ 也算缺，按新板块重算并覆盖
      if (!hit || !isScoreRowBoardMatched(hit.row, item.hybk?.code)) {
        missing.push({ item, dayKey });
      }
    });
  });
  if (!missing.length) {
    console.log(`[短线评分] 近 ${targets.length} 个交易日的评分已完整，无需补算`);
    return { filled: 0, skipped: 0, truncated: false };
  }
  // 一次把窗口内缺的行全部补完（不再按条数截断）：
  // 「点一次短线评分，最近 N 个交易日的历史评分就是齐的」，不需要反复点击续补。
  // 取数/评分都在同一个 ctx 里做内存切片，写库按 BACKFILL_FLUSH_DAYS 分批，不会撑爆单次 payload。
  const work = missing;
  console.log(
    `[短线评分] 近 ${targets.length} 个交易日有 ${missing.length} 条评分缺失，开始补算`
  );

  // 「基准日尚未上市」的股票：在其上市前的交易日写一条跳过行（确定性结论，写库后不再重试）
  let listDates: Record<string, string> = {};
  try {
    listDates = await Services.Tushare.GetStockListDatesFromTushare([...new Set(work.map((w) => w.item.code))]);
  } catch {
    listDates = {};
  }

  // 补算用到的股票资金流一次批量取回（基准日那次批量可能没覆盖到这些股票）
  await prefetchMoneyFlow(ctx, [...new Set(work.map((w) => w.item.code))]);

  // ---- 公共数据：把补算区间需要的「涨跌比 / 市值档成交统计」一次性取回 ----
  // 大盘维度每天都要用「该日 + 前 marketDays 天」的涨跌比；ensureUpRatio 只覆盖最近 marketDays 天，
  // 补历史时要把更早的日期也补上，否则那些天的大盘维度会被当成数据缺失（补出来的分与当时算的不一致）。
  await ensureIndexKlines(ctx);
  const indexDays = [
    ...new Set(
      INDEX_SECIDS.flatMap((s) =>
        (ctx.indexKlinesMap[s] || []).map((k) => String(k?.date || '').replace(/-/g, '').substring(0, 8))
      )
    ),
  ]
    .filter(Boolean)
    .sort();
  const needRatioDays = new Set<string>();
  targets.forEach((d) => {
    indexDays
      .filter((x) => x <= d)
      .slice(-Score.SHORT_TERM_SCORE_CONFIG.marketDays)
      .forEach((x) => needRatioDays.add(x));
  });
  await ensureUpRatio(ctx);
  const missingRatioDays = [...needRatioDays].filter((d) => !ctx.upRatioMap || ctx.upRatioMap[d] === undefined);
  if (missingRatioDays.length) {
    try {
      const more = await Services.Tushare.GetUpRatioFromTushare(missingRatioDays);
      ctx.upRatioMap = { ...(ctx.upRatioMap || {}), ...(more || {}) };
    } catch {
      // 取不到时按维度缺失处理
    }
  }
  // 市值档成交统计：按日批量取（历史日期一般已有缓存），失败时仍由 ensureMarketStats 逐日兜底
  const missingStatDays = targets.filter((d) => ctx.marketStatsMap[d] === undefined);
  if (missingStatDays.length) {
    try {
      const stats = await Services.Tushare.GetMarketActivityStatsBatchFromTushare(missingStatDays);
      missingStatDays.forEach((d) => {
        ctx.marketStatsMap[d] = stats?.[d] ?? null;
      });
    } catch {
      // 忽略：ensureMarketStats 会逐日兜底
    }
  }

  // 按交易日分组（同一交易日的公共数据只取一次），逐日补算
  const byDay = new Map<string, ShortTermScoreItem[]>();
  work.forEach(({ item, dayKey }) => {
    const list = byDay.get(dayKey) || [];
    list.push(item);
    byDay.set(dayKey, list);
  });

  let filled = 0;
  let skipped = 0;
  let doneCount = 0;
  let buffer: ShortTermScoreSeries = {};
  let dayIndex = 0;
  for (const dayKey of [...byDay.keys()].sort()) {
    dayIndex += 1;
    if (shouldStop?.()) {
      break;
    }
    const day = `${dayKey.substring(0, 4)}-${dayKey.substring(4, 6)}-${dayKey.substring(6, 8)}`;
    const dayItems = byDay.get(dayKey) || [];
    // 同一天内按股票并发补算（纯内存切片 + 纯函数计算，取数走 ctx 缓存/批量）：
    // 原来 20 天 × N 只全部串行，是补算最慢的一段。
    let cursor = 0;
    const runOne = async () => {
      for (;;) {
        if (shouldStop?.()) {
          return;
        }
        const idx = cursor;
        cursor += 1;
        if (idx >= dayItems.length) {
          return;
        }
        const item = dayItems[idx];
        doneCount += 1;
        try {
          if (isListedOnDay(listDates[item.code], dayKey) === false) {
            buffer[item.code] = {
              ...(buffer[item.code] || {}),
              [dayKey]: notListedShortTermScoreRow(item.code, item.name, listDates[item.code] || '', dayKey),
            };
            skipped += 1;
          } else {
            const inputs = await buildStockScoreInputs(ctx, item, day);
            const { row } = computeShortTermScoreForDate({ code: item.code, name: item.name, scoreDay: day, ...inputs });
            if (row.pending) {
              // 该交易日停牌 / 日K未覆盖到该日：不写缓存，下次运行还会再试
              skipped += 1;
            } else {
              buffer[item.code] = { ...(buffer[item.code] || {}), [dayKey]: row };
              filled += 1;
            }
          }
        } catch {
          skipped += 1;
        }
        try {
          onProgress?.({ done: doneCount, total: work.length, day });
        } catch {
          // 回调异常不影响主流程
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(BACKFILL_CONCURRENCY, dayItems.length) }, runOne));
    if (dayIndex % BACKFILL_FLUSH_DAYS === 0 && Object.keys(buffer).length) {
      // eslint-disable-next-line no-await-in-loop
      await saveScoreSeries(buffer, source);
      buffer = {};
    }
    // 让出主线程，避免长时间阻塞 UI
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (Object.keys(buffer).length) {
    await saveScoreSeries(buffer, source);
  }
  console.log(`[短线评分] 历史补算完成：补入 ${filled} 条、数据未就绪跳过 ${skipped} 条`);
  return { filled, skipped, truncated: false };
}

export async function computeShortTermScoreRows(items: ShortTermScoreItem[], options: ComputeOptions): Promise<ComputeRowsResult> {
  const {
    source,
    concurrency = 3,
    shouldStop,
    onRow,
    backfillDays = 0,
    onBackfill,
    ignoreCache = false,
    scoreDayMode = 'trainDay',
  } = options;
  const results: ShortTermScoreRow[] = [];
  if (!items || items.length === 0) {
    return { rows: results, scoreDayKey: '', recentDays: [] };
  }

  /**
   * 股票清单快照（务必保留）
   *
   * 调用方（列表组件）会在 onRow 回调里从「传进来这个数组」中 splice 掉已完成的股票（支持暂停续跑），
   * 也就是说 items 会被边算边删。历史补算 / 未上市判断都需要完整的股票清单，
   * 所以一进来就留一份快照，之后所有批量遍历都走它 ——
   * 否则补算时 items 早已被删空，backfillScores 直接返回，表现为「历史列只有基准日，前面全是 --」。
   */
  const allItems = [...items];
  const total = allItems.length;
  let done = 0;
  /** 未命中序列、需要实际取数计算的股票 */
  const pending: ShortTermScoreItem[] = [...allItems];
  const ctx = createScoreContext(source);

  // ---- 评分基准日：训练模式用训练日（归位到真实交易日），非训练模式取行情最后交易日 ----
  const trainDateKey = (TrainFilter.GetTrainToDate() || '').replace(/-/g, '');
  let scoreDayKey = trainDateKey ? await resolveScoreDate(source, trainDateKey, ctx) : '';
  /**
   * 分时推进还没走完 15:00 时，基准日前移到上一交易日
   *
   * 训练日当天的完整日K是「收盘后」的数据，对盘中时点属于未来数据：只有推进到 15:00 收盘后执行，
   * 才允许用当天数据算分。归位后等于训练日本身（训练日是交易日）才前移；
   * 训练日落在非交易日时 resolveScoreDate 已经把基准日退到上一个交易日，不需要再退一天。
   */
  if (scoreDayMode === 'prevDay' && scoreDayKey && scoreDayKey === trainDateKey) {
    const prevDayKey = await resolvePrevTradeDay(source, scoreDayKey, ctx);
    if (prevDayKey) {
      console.log(
        `[短线评分] 分时推进未到 15:00 收盘：基准日 ${scoreDayKey} → 上一交易日 ${prevDayKey}（按上一交易日日K计算）`
      );
      scoreDayKey = prevDayKey;
    } else {
      console.warn(`[短线评分] 取不到 ${scoreDayKey} 的上一交易日，仍按当日口径计算（可能含当天收盘数据）`);
    }
  }

  const codes = allItems.map((i) => i.code);

  /**
   * 评分基准日为止的交易日（来自评分流程已取的指数日K，训练模式下已被收敛到训练日）。
   * 直接复用它作为列表历史列的交易日，避免再单独取一次数（单独取数失败会让历史列整体消失）。
   */
  const collectRecentDays = (): string[] => recentDaysOnOrBefore(ctx, scoreDayKey);

  /**
   * 当日出分结束后补齐「近 N 个交易日」的历史缺口（命中缓存提前返回时同样要补）
   *
   * 列表的历史列直接读评分序列，缺哪天就显示 --：命中缓存的日子本身不需要重算，
   * 但缺的日子必须补，否则「明明点了评分，历史列还是空的」。
   */
  const runBackfill = async (): Promise<void> => {
    if (!scoreDayKey || backfillDays <= 0) {
      return;
    }
    try {
      // 训练日可能离今天很远，而指数日K默认只取 30/60 根：覆盖不到「基准日往前 backfillDays」时
      // collectRecentDays() 只剩基准日一天，补算就只补一天（表现为「点了评分，历史列还是空的」）。
      // 这里按需强制重取一次指数日K，保证补算窗口（默认最近 20 个交易日）完整。
      if (collectRecentDays().length < backfillDays) {
        await ensureIndexKlines(ctx, Math.max(60, backfillDays + 20), true);
      }
      await backfillScores({
        // 用完整股票清单快照：items 已被 onRow 边算边删，用它补算会「无股可补」
        items: allItems,
        ctx,
        source,
        days: collectRecentDays().slice(-backfillDays),
        shouldStop,
        onProgress: onBackfill,
      });
    } catch (e: any) {
      console.warn('[短线评分] 历史补算失败（不影响当日出分）:', e?.message || e);
    }
  };

  /** 用评分序列填充（未命中的进入 pending） */
  const fillFromSeries = (series: ShortTermScoreSeries) => {
    pending.length = 0;
    // 必须遍历完整的股票清单快照：调用方（列表组件）会在 onRow 里从它传入的那个数组
    // （即 items 本身）中 splice 掉已完成的股票，边遍历边删会跳过后续元素，
    // 表现为「评分池 845 只、结果列表只有 423 只」。
    allItems.forEach((item) => {
      const hit = pickScoreRow(series[item.code], scoreDayKey);
      // 板块维度与本次请求不一致（换了所属板块）→ 当作未命中，按新板块重算
      if (hit?.row && typeof hit.row === 'object' && isScoreRowBoardMatched(hit.row, item.hybk?.code)) {
        // 名字以调用方股票池为准（缓存行可能只存了代码）
        const row = { ...hit.row, code: item.code, name: hit.row.name || item.name || item.code } as ShortTermScoreRow;
        results.push(row);
        done += 1;
        try {
          onRow?.(row, item, done, total);
        } catch {
          // 回调异常不影响主流程
        }
        return;
      }
      pending.push(item);
    });
  };

  // ---- 命中序列即出分：一次调用取回整个股票池的全部序列 ----
  // ignoreCache：不读缓存，整池重新取数计算（pending 保持为全部股票）
  if (scoreDayKey && !ignoreCache) {
    fillFromSeries(await loadScoreSeries(codes, source, { dates: [scoreDayKey] }));
    if (!pending.length) {
      console.log(`[短线评分] 基准日 ${scoreDayKey}：${total} 只全部命中评分序列缓存，无需取数`);
      await runBackfill();
      return { rows: results, scoreDayKey, recentDays: collectRecentDays() };
    }
    console.log(`[短线评分] 基准日 ${scoreDayKey}：序列命中 ${total - pending.length} 只，需现算 ${pending.length} 只`);
  } else if (ignoreCache) {
    console.log(`[短线评分] 已关闭评分缓存：${total} 只全部重新取数计算`);
  }

  // ---- 未命中：准备公共上下文（指数日K / 涨跌比）----
  await ensureIndexKlines(ctx);
  await ensureUpRatio(ctx);

  if (!scoreDayKey) {
    // 非训练模式：此时才拿到行情基准日（指数数据里的最后一个交易日）
    const dates = new Set<string>();
    Object.keys(ctx.indexKlinesMap).forEach((s) => {
      (ctx.indexKlinesMap[s] || []).forEach((k) => {
        const d = String(k?.date || '').replace(/-/g, '').substring(0, 8);
        if (d) {
          dates.add(d);
        }
      });
    });
    scoreDayKey = [...dates].sort().pop() || '';
    if (scoreDayKey && !ignoreCache) {
      fillFromSeries(await loadScoreSeries(codes, source, { dates: [scoreDayKey] }));
      if (!pending.length) {
        console.log(`[短线评分] 基准日 ${scoreDayKey}：${total} 只全部命中评分序列缓存，无需取数`);
        await runBackfill();
        return { rows: results, scoreDayKey, recentDays: collectRecentDays() };
      }
      console.log(`[短线评分] 基准日 ${scoreDayKey}：序列命中 ${total - pending.length} 只，需现算 ${pending.length} 只`);
    }
  }
  await ensureMarketStats(ctx, scoreDayKey);

  // ---- 评分基准日尚未上市的股票：直接跳过，不进入取数 ----
  // 这类股票在基准日根本没有行情，逐只取数只会拿到空数据并刷出
  //「数据源 Tushare 未返回 xxx 的 daily 数据」的日志；而且结论是确定的（上市日期不会再变），
  // 所以直接生成「跳过」行并写入评分序列缓存，后续点击不会再尝试取数。
  if (scoreDayKey && pending.length) {
    const listDates = await Services.Tushare.GetStockListDatesFromTushare(pending.map((i) => i.code));
    const notListed: ShortTermScoreItem[] = [];
    const keep: ShortTermScoreItem[] = [];
    pending.forEach((item) => {
      if (isListedOnDay(listDates[item.code], scoreDayKey) === false) {
        notListed.push(item);
      } else {
        keep.push(item);
      }
    });
    if (notListed.length) {
      notListed.forEach((item) => {
        const row = notListedShortTermScoreRow(item.code, item.name, listDates[item.code] || '', scoreDayKey);
        results.push(row);
        done += 1;
        try {
          onRow?.(row, item, done, total);
        } catch {
          // 回调异常不影响主流程
        }
      });
      pending.length = 0;
      pending.push(...keep);
      console.log(`[短线评分] 基准日 ${scoreDayKey}：${notListed.length} 只尚未上市，已跳过取数`);
    }
  }

  // ---- 批量回填个股日K（关键）----
  // 逐只打 Tushare 极易触发限流/配额，导致大量股票的取数返回空；此时数据层会退回到
  // 「上一个训练日」的旧缓存，列表上就表现为几乎全部「数据未覆盖到基准日」。
  // 这里先用批量接口把整池当日的日K一次拉全（python 侧线程池并发），显著降低限流；
  // 个股当日停牌/批量失败时，仍由 per-stock 取数逻辑兜底。
  if (scoreDayKey && pending.length && source === FundApiType.Tushare) {
    try {
      const secids = pending.map((i) => (i.code.startsWith('6') ? `1.${i.code}` : `0.${i.code}`));
      const batch = await Services.Tushare.BatchGetKFromTushare(secids, scoreDayKey, SCORE_KLINES_PER_STOCK, KLineType.Day);
      secids.forEach((secid) => {
        const ks = batch?.[secid];
        if (Array.isArray(ks) && ks.length) {
          ctx.stockKlinesMap[secid] = ks;
        }
      });
    } catch {
      // 批量取数失败时退回逐只取数，不影响主流程
    }
  }

  // ---- 批量回填个股资金流（关键，等价于把 N 次串行 IPC 压成 1 次）----
  if (pending.length) {
    await prefetchMoneyFlow(
      ctx,
      pending.map((i) => i.code)
    );
  }

  // 评分基准日（YYYY-MM-DD）：所有输入序列都按它截断，保证与个股详情页同口径
  const scoreDay = scoreDayKey ? `${scoreDayKey.substring(0, 4)}-${scoreDayKey.substring(4, 6)}-${scoreDayKey.substring(6, 8)}` : '';

  const processOne = async (item: ShortTermScoreItem): Promise<ShortTermScoreRow> => {
    try {
      const inputs = await buildStockScoreInputs(ctx, item, scoreDay);
      return computeShortTermScoreForDate({ code: item.code, name: item.name, scoreDay, ...inputs }).row;
    } catch (e: any) {
      // 取数异常同样按 0 分入缓存，避免每次点击都为同一只股票重复取数
      // （boardCode 一并写入，否则会因板块不一致被当成未命中、每次都重算）
      const row = zeroShortTermScoreRow(item.code, item.name, e?.message || '评分失败');
      row.boardCode = item.hybk?.code || '';
      return row;
    }
  };

  // 并发工作池：逐只回调，支持暂停
  const queue = [...pending];
  const worker = async () => {
    while (queue.length > 0) {
      if (shouldStop?.()) {
        return;
      }
      const item = queue.shift()!;
      const row = await processOne(item);
      results.push(row);
      done += 1;
      try {
        onRow?.(row, item, done, total);
      } catch {
        // 回调异常不影响主流程
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));

  // ---- 回写评分序列：按交易日合并到每只股票自己的序列 ----
  // 数据未就绪（pending：日K不足 / 未覆盖到基准日）的行不写缓存，下次运行会重新取数计算并更新缓存。
  if (scoreDayKey) {
    const series: ShortTermScoreSeries = {};
    let pendingCount = 0;
    results.forEach((r) => {
      if (r.pending) {
        pendingCount += 1;
        return;
      }
      series[r.code] = { [scoreDayKey]: r };
    });
    await saveScoreSeries(series, source);
    if (pendingCount) {
      console.log(`[短线评分] 其中 ${pendingCount} 只数据未就绪（日K不足/未覆盖基准日），本次不写缓存，下次重试`);
    }
  }

  // ---- 近 N 个交易日的历史评分补算 ----
  await runBackfill();
  return { rows: results, scoreDayKey, recentDays: collectRecentDays() };
}

/** 当日评分结果（在常规评分结果上追加补全统计） */
export interface ComputeTodayRowsResult extends ComputeRowsResult {
  /** 当日K线就绪、K线形态与 RSI 更新成功的股票数（当日K线由分时补全，或官方日K已就绪） */
  filled: number;
  /** 当日K线拿不到（分时不可用 / 形态识别失败 / 取数异常）的股票数 */
  skipped: number;
}

/**
 * 「当日评分」：只更新「只依赖K线」的部分 —— K线形态（含阴阳 / 是否放量）与 RSI 评分
 *
 * 背景：盘中（或收盘后数据源还没生成当日日K时）短线评分拿不到基准日的日K，列表当日列只显示 `--`。
 * 完整评分还要另外取指数分时 / 板块日K / 资金流 / 涨跌比 / 市值档统计，任何一处数据缺失都会连带影响分数；
 * 而 K线形态与 RSI 都只需要个股日K（或当日分时合成的日K），所以这里刻意只算这两项：
 * - 是否交易日直接查交易日历，不再用指数分时反推（避免指数取数失败把整条流程拖垮）；
 * - 官方日K已覆盖当日的股票不取分时，直接按官方K线计算；
 * - 否则取当日分时合成一根日K补在序列末尾再计算（停牌 / 取数失败则该行只保留说明）；
 * - 只填 `klineShape / klineYin / volumeExpanded / rsiScore / rsiPattern / intraday`，其余维度一律留空；
 * - 当日不给综合分（列表当日列显示 `--`），也不写入评分序列缓存（没有综合分可缓存）。
 */
export async function computeTodayScoreRows(
  items: ShortTermScoreItem[],
  options: ComputeOptions
): Promise<ComputeTodayRowsResult> {
  const {
    source,
    concurrency = 4,
    shouldStop,
    onRow,
    historyDays = 15,
    cutoffTime,
    forceIntraday = false,
    trendsMap,
    klinesMap,
  } = options;
  const results: ShortTermScoreRow[] = [];
  const total = items.length;
  let done = 0;
  let filled = 0;
  let skipped = 0;
  if (!items || !items.length) {
    return { rows: results, scoreDayKey: '', recentDays: [], filled, skipped };
  }

  // 当日评分固定针对「当前交易日」：训练模式跟随训练日，非训练模式取真实今天
  const trainDayKey = (TrainFilter.GetTrainToDate() || '').replace(/-/g, '');
  const dayKey = trainDayKey || dayjs().format('YYYYMMDD');
  const scoreDay = `${dayKey.substring(0, 4)}-${dayKey.substring(4, 6)}-${dayKey.substring(6, 8)}`;
  const recentDays = await resolveRecentTradingDays(source, historyDays);

  // 是否交易日：直接查交易日历
  if (!(await isTradeDayOn(source, dayKey))) {
    console.log(`[当日评分] ${scoreDay} 不是交易日，已跳过`);
    return { rows: results, scoreDayKey: dayKey, recentDays, filled, skipped };
  }

  const ctx = createScoreContext(source);
  // 时间推进场景由调用方持有跨轮次的日K缓存，直接挂到 ctx 上复用
  if (klinesMap) {
    ctx.stockKlinesMap = klinesMap;
  }

  // ---- 批量预取个股日K ----
  // 逐只打接口极易触发限流（「短线评分」同样先批量取一次），批量失败 / 个股停牌时仍由 processOne 逐只兜底。
  const secidOfItem = (code: string) => (code.startsWith('6') ? `1.${code}` : `0.${code}`);
  if (source === FundApiType.Tushare) {
    try {
      // 已有缓存的（时间推进复用）跳过，别每一分钟都把整页日K重取一遍
      const secids = items
        .map((i) => secidOfItem(i.code))
        .filter((secid) => !ctx.stockKlinesMap[secid] || !ctx.stockKlinesMap[secid].length);
      if (secids.length) {
        const batch = await Services.Tushare.BatchGetKFromTushare(secids, dayKey, SCORE_KLINES_PER_STOCK, KLineType.Day);
        secids.forEach((secid) => {
          const ks = batch?.[secid];
          if (Array.isArray(ks) && ks.length) {
            ctx.stockKlinesMap[secid] = ks;
          }
        });
      }
    } catch {
      // 批量取数失败时退回逐只取数，不影响主流程
    }
  }

  // ---- 批量预取当日分时：只取「日K还没覆盖到当日」的股票 ----
  // 逐只调用会被常驻 python 进程串行处理（JS 侧并发不起作用），一只 0.1~2s；
  // 这里一次 IPC 走批量入口（python 侧线程池并发），整体从「分钟级」压到「秒级」。
  // 时间推进时这层缓存由调用方持有（trendsMap），已取过的股票不会再请求。
  const trendMap: Record<string, Stock.TrendItem[]> = trendsMap || {};
  const needTrendSecids = items
    .map((i) => secidOfItem(i.code))
    .filter((secid) => {
      if (trendMap[secid]?.length) {
        return false;
      }
      return forceIntraday || !klinesCoverDay(ctx.stockKlinesMap[secid], dayKey);
    });
  if (source === FundApiType.Tushare && needTrendSecids.length) {
    try {
      // 训练模式：当日分时是历史数据，必须按训练日取 1 分钟线；
      // 实时批量分时接口给的是「真实今天」，训练回看时会串到别的交易日。
      const batchTrends = trainDayKey
        ? await Services.Tushare.GetHistTrendsBatchFromTushare(needTrendSecids, dayKey)
        : await Services.Tushare.GetTrendsBatchFromTushare(needTrendSecids);
      needTrendSecids.forEach((secid) => {
        const ts = batchTrends?.[secid];
        if (Array.isArray(ts) && ts.length) {
          trendMap[secid] = ts;
        }
      });
      console.log(`[当日评分] 批量分时预取 ${needTrendSecids.length} 只，命中 ${Object.keys(trendMap).length} 只`);
    } catch {
      // 批量分时失败时退回逐只取数，不影响主流程
    }
  }

  /** 当日行：只填「只依赖K线」的字段（K线形态 + RSI），综合分与其它维度一律留空（列表显示 --） */
  const klineOnlyRow = (
    item: ShortTermScoreItem,
    info?: {
      shape: { name: string; yin: boolean; size: number; upperShadow: number; lowerShadow: number } | null;
      intraday: boolean;
      volumeExpanded: boolean;
      rsi: Score.RsiScoreResult;
    },
    reason?: string
  ): ShortTermScoreRow => {
    const row = emptyShortTermScoreRow(item.code, item.name);
    row.intraday = !!info?.intraday;
    row.klineShape = info?.shape?.name || '';
    row.klineYin = info?.shape?.yin;
    row.klineSize = info?.shape?.size;
    row.klineUpperShadow = info?.shape?.upperShadow;
    row.klineLowerShadow = info?.shape?.lowerShadow;
    row.volumeExpanded = info?.volumeExpanded;
    if (info?.rsi) {
      // RSI 只依赖K线：当日K线（可能是分时补全的）就绪时同样可算可展示；数据不足时留空显示 --
      row.rsiScore = info.rsi.available ? info.rsi.score : null;
      row.rsiPattern = info.rsi.pattern;
    }
    if (reason) {
      row.error = reason;
      row.pending = true; // 没有当日数据可展示：标记未就绪，行内悬停可看原因
    }
    return row;
  };

  const processOne = async (item: ShortTermScoreItem): Promise<ShortTermScoreRow> => {
    const code = item.code;
    const secid = code.startsWith('6') ? `1.${code}` : `0.${code}`;
    try {
      let bars = ctx.stockKlinesMap[secid];
      if (!bars) {
        bars = await fetchDayKlines(ctx.source, secid, SCORE_KLINES_PER_STOCK);
        ctx.stockKlinesMap[secid] = bars;
      }
      let intraday = false;
      if (forceIntraday || !klinesCoverDay(bars, dayKey)) {
        // 官方日K还没到当日（或时间推进要求按盘中口径重建）：用当日分时合成一根日K补在末尾
        // （优先用批量预取 / 调用方持有的结果）
        const prefetched = trendMap[secid];
        const full = prefetched ? TrainFilter.CutTrends(prefetched) : await fetchTrendsOfSource(ctx.source, secid);
        // 时间推进：只保留 <= 当前时刻的分时，盘中形态/量能/RSI 才不会被收盘数据提前泄漏
        const trends = cutoffTime ? full.filter((t) => trendClockOf(t.datetime) <= cutoffTime) : full;
        const bar = buildTrendBar({ secid, trends, klines: bars, dayKey, circMv: item.circMv });
        if (!bar) {
          skipped += 1;
          return klineOnlyRow(
            item,
            undefined,
            cutoffTime ? `当日分时尚未到 ${cutoffTime}，无盘中K线` : `当日分时不可用，无法补全 ${scoreDay} 的K线`
          );
        }
        bars = mergeTrendBar(bars, bar);
        intraday = true;
      }
      // 复用完整评分同一套纯计算函数，保证「当日评分」与「短线评分」口径一致
      const shape = describeLatestKlineShape(bars, dayKey);
      const rsi = Score.scoreStockRsi(bars);
      if (!shape) {
        skipped += 1;
        return klineOnlyRow(
          item,
          { shape: null, intraday, volumeExpanded: false, rsi },
          `K线形态识别失败（日K ${bars.length} 条）`
        );
      }
      filled += 1;
      return klineOnlyRow(item, { shape, intraday, volumeExpanded: isLatestVolumeExpanded(bars), rsi });
    } catch (e: any) {
      skipped += 1;
      return klineOnlyRow(item, undefined, e?.message || '取数失败');
    }
  };

  // 并发工作池：逐只回调，支持暂停
  const queue = [...items];
  const worker = async () => {
    while (queue.length > 0) {
      if (shouldStop?.()) {
        return;
      }
      const item = queue.shift()!;
      const row = await processOne(item);
      results.push(row);
      done += 1;
      try {
        onRow?.(row, item, done, total);
      } catch {
        // 回调异常不影响主流程
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));

  console.log(
    `[当日评分] 交易日 ${scoreDay}：共 ${total} 只，更新K线形态/RSI ${filled} 只、未取到 ${skipped} 只`
  );
  return { rows: results, scoreDayKey: dayKey, recentDays, filled, skipped };
}

/**
 * 个股详情页「短线评分」入口：与列表 / 预计算共用同一套取数与评分逻辑
 *
 * 训练模式下按训练日（归位到真实交易日）取数，算完把该交易日的结果写回个股的评分序列，
 * 列表下次评分直接命中同一份数据 —— 详情页与列表的分数因此必然一致。
 */
export async function computeStockScoreForCode(params: {
  code: string;
  name?: string;
  source: FundApiType;
  /** 训练日期（YYYY-MM-DD / YYYYMMDD）；非训练模式留空，按数据里最后一个交易日 */
  date?: string;
  circMv?: number;
  /** 详情页已在「核心交易」取好的资金流向（含 60 日明细），传入可复用、避免重复取数 */
  moneyFlow?: { detail_main?: number[]; detail_retail?: number[]; detail_dates?: string[] } | null;
  /** 手动设置的活跃板块 */
  hybk?: { code: string; name: string } | null;
  ctx?: ScoreSharedContext;
}): Promise<{
  row: ShortTermScoreRow;
  detail: ShortTermScoreDetail | null;
  klines: Stock.KLineItem[];
  /** 数据截止日（个股日K最后一根） */
  lastDate: string;
  /** 评分基准日（YYYY-MM-DD） */
  scoreDay: string;
  /** 评分基准日（YYYYMMDD，缓存序列的 key） */
  scoreDayKey: string;
  boardName: string;
  baselineName: string;
} | null> {
  const { code, name, source, circMv, moneyFlow, hybk } = params;
  const ctx = params.ctx || createScoreContext(source);
  const trainDay = params.date ? toDay(params.date) : '';
  const scoreDayKey = trainDay ? await resolveScoreDate(source, trainDay, ctx) : '';
  const item: ShortTermScoreItem = { code, name, circMv, hybk: hybk || null };

  // 评分基准日尚未上市：直接返回「跳过」行，不做任何取数（避免刷「未返回 daily 数据」的日志），
  // 并把结论写回评分序列，列表侧之后也会直接命中、不再尝试。
  if (scoreDayKey) {
    const listDates = await Services.Tushare.GetStockListDatesFromTushare([code]);
    if (isListedOnDay(listDates[code], scoreDayKey) === false) {
      const row = notListedShortTermScoreRow(code, name, listDates[code] || '', scoreDayKey);
      const scoreDay = `${scoreDayKey.substring(0, 4)}-${scoreDayKey.substring(4, 6)}-${scoreDayKey.substring(6, 8)}`;
      await saveScoreSeries({ [code]: { [scoreDayKey]: row } }, source);
      console.warn(`[短线评分] ${code} ${row.error}`);
      return { row, detail: null, klines: [], lastDate: '', scoreDay, scoreDayKey, boardName: '', baselineName: '' };
    }
  }

  // 评分基准日统一成 YYYY-MM-DD 再进评分内核：与列表批量评分/预计算的口径一致
  // （YYYYMMDD 与 YYYY-MM-DD 混用会让「按日截断」的字符串比较失效，见 sliceKlines 注释）
  const scoreDay = scoreDayKey ? `${scoreDayKey.substring(0, 4)}-${scoreDayKey.substring(4, 6)}-${scoreDayKey.substring(6, 8)}` : '';
  const inputs = await buildStockScoreInputs(ctx, item, scoreDay, { moneyFlow });
  const { row, detail } = computeShortTermScoreForDate({ code, name, scoreDay, ...inputs });
  const lastDate = inputs.klines.length ? toDay(inputs.klines[inputs.klines.length - 1].date) : '';
  const dayKey = scoreDayKey || lastDate.replace(/-/g, '');

  // 把该交易日的结果写回这只股票的评分序列，供列表直接命中；
  // 数据未就绪（pending）时不写缓存，下次运行会重新取数计算。
  if (dayKey && !row.pending) {
    await saveScoreSeries({ [code]: { [dayKey]: row } }, source);
  }

  return {
    row,
    detail,
    klines: inputs.klines,
    lastDate,
    scoreDay,
    scoreDayKey: dayKey,
    boardName: inputs.boardName,
    baselineName: inputs.baselineName,
  };
}

/** 技术指标「短线评分」曲线默认天数（调用方不传 limit 时使用） */
export const SHORT_SCORE_CURVE_MAX_DAYS = 120;

/**
 * 短线评分曲线的硬上限（交易日数）
 *
 * 详情页会按当前 K 线长度传 limit（250 根日K ≈ 250 个交易日），这里只做防御，
 * 避免误传超大值把逐日现算拖死。
 */
export const SHORT_SCORE_CURVE_HARD_MAX_DAYS = 1200;

/** 短线评分曲线（技术指标用） */
export interface ShortTermScoreCurve {
  /** 评分基准日（YYYYMMDD）；未能确定时为空串 */
  scoreDayKey: string;
  /** 评分用的个股日K（升序，已截断到评分基准日）；回测按它对齐成交价 */
  klines: Stock.KLineItem[];
  /** YYYYMMDD -> 综合评分（0~100）；未上市 / 停牌 / 数据不足的交易日不会出现在这里 */
  scores: Record<string, number>;
  /** 未能算出分数的交易日数量 */
  skipped: number;
}

/**
 * 计算「最近 N 个交易日」的短线评分曲线（技术指标用）
 *
 * 与列表评分同一套取数与评分内核，但**不读写评分缓存**：每次选中该指标都现取数、逐日重算，
 * 避免指标曲线受历史缓存口径（旧版本、旧板块）影响。
 * 单只股票逐日只在内存里切片，取数全部走上下文缓存 + 批量接口；N 由调用方给
 * （详情页按当前 K 线长度传，默认 120，硬上限 SHORT_SCORE_CURVE_HARD_MAX_DAYS）。
 */
export async function computeShortTermScoreCurve(params: {
  code: string;
  name?: string;
  /** 手动设置的活跃板块（优先作为板块维度的所属板块） */
  hybk?: { code: string; name: string } | null;
  circMv?: number;
  /** 最多计算多少个交易日（默认 120，硬上限 SHORT_SCORE_CURVE_HARD_MAX_DAYS） */
  limit?: number;
  /**
   * 忽略训练模式：true 时按「最新交易日」算到底（回测用）
   *
   * 训练模式下评分基准日会被归位到训练日，回测窗口就停在训练日那天；
   * 回测面板需要覆盖训练日之后的数据时传 true。
   */
  ignoreTrain?: boolean;
  source?: FundApiType;
  shouldStop?: () => boolean;
  /**
   * 复用外部评分上下文（批量回测按板块逐只跑时传同一个 ctx）
   *
   * 不传 = 每次自建 ctx（个股详情页口径，公共数据每次都重新取）。
   * 传入后指数日K / 涨跌比 / 市值档 / 板块K线在整批股票间共享，
   * 避免 N 只股票各拉一遍（板块批量回测的主要耗时来源）。
   */
  ctx?: ScoreSharedContext;
  /** 是否强制重取指数日K（默认 true；传共享 ctx 时调用方一般传 false） */
  forceIndex?: boolean;
}): Promise<ShortTermScoreCurve> {
  const { code, name, hybk, circMv, shouldStop, ignoreTrain } = params;
  const source = params.source || SHORT_SCORE_SOURCE;
  const limit = Math.max(
    1,
    Math.min(
      SHORT_SCORE_CURVE_HARD_MAX_DAYS,
      Math.floor(Number(params.limit) || SHORT_SCORE_CURVE_MAX_DAYS)
    )
  );
  const empty: ShortTermScoreCurve = { scoreDayKey: '', klines: [], scores: {}, skipped: 0 };
  if (!/^\d{6}$/.test(String(code || ''))) {
    return empty;
  }

  // 板块日K按「窗口 + 60」取：窗口最早那几天也要能看到板块行情，否则板块维度会被误判为缺失
  const sharedCtx = params.ctx;
  const ctx = sharedCtx || createScoreContext(source, { boardKlineLimit: limit + 60 });
  try {
    // 指数日K同理：多 60 根用于「每天往前 60 根」的大盘对比
    // 共享 ctx 时由调用方先取一次，之后逐只复用，不再每只都强制重取
    await ensureIndexKlines(ctx, limit + 60, sharedCtx ? params.forceIndex === true : true);
  } catch {
    // 取不到时后续按维度缺失处理
  }

  // 评分基准日：训练模式跟随训练日（归位到真实交易日），否则取指数数据里的最后一个交易日
  // ignoreTrain=true（回测）时忽略训练日，直接算到最新交易日
  const trainKey = ignoreTrain ? '' : (TrainFilter.GetTrainToDate() || '').replace(/-/g, '');
  let scoreDayKey = '';
  if (trainKey) {
    try {
      scoreDayKey = await resolveScoreDate(source, trainKey, ctx);
    } catch {
      scoreDayKey = '';
    }
  }
  if (!scoreDayKey) {
    const dates = new Set<string>();
    Object.keys(ctx.indexKlinesMap).forEach((s) => {
      (ctx.indexKlinesMap[s] || []).forEach((k) => {
        const d = String(k?.date || '').replace(/-/g, '').substring(0, 8);
        if (d) {
          dates.add(d);
        }
      });
    });
    scoreDayKey = [...dates].sort().pop() || '';
  }
  if (!scoreDayKey) {
    return empty;
  }

  const days = recentDaysOnOrBefore(ctx, scoreDayKey).slice(-limit);
  if (!days.length) {
    return { ...empty, scoreDayKey };
  }

  const secid = code.startsWith('6') ? `1.${code}` : `0.${code}`;
  const item: ShortTermScoreItem = { code, name, circMv, hybk: hybk || null };

  // 个股日K：一次取够（曲线窗口 + 单日评分要用的 250 根），逐日只在内存里切片
  try {
    ctx.stockKlinesMap[secid] = await fetchDayKlines(source, secid, days.length + SCORE_KLINES_PER_STOCK);
  } catch {
    ctx.stockKlinesMap[secid] = [];
  }
  if (!ctx.stockKlinesMap[secid]?.length) {
    return { ...empty, scoreDayKey };
  }

  // 资金流：一次取够整个窗口（逐日按 60 日窗口切片），失败时按维度缺失处理
  try {
    const mf = await Services.Tushare.GetMoneyFlowFromTushare(code, Math.min(240, days.length + MONEY_FLOW_DAYS));
    // 只缓存成功结果：否则 buildStockScoreInputs 会在每个交易日各重试一次（120 次 IPC）
    if (mf) {
      ctx.moneyFlowMap[code] = mf;
    }
  } catch {
    // 忽略：资金维度缺失
  }

  // 涨跌比：ensureUpRatio 只覆盖最近 marketDays 天，窗口更早的日期要批量补齐
  try {
    await ensureUpRatio(ctx);
  } catch {
    // 忽略
  }
  const indexDays = [
    ...new Set(
      INDEX_SECIDS.flatMap((s) =>
        (ctx.indexKlinesMap[s] || []).map((k) => String(k?.date || '').replace(/-/g, '').substring(0, 8))
      )
    ),
  ]
    .filter(Boolean)
    .sort();
  const needRatioDays = new Set<string>();
  days.forEach((d) => {
    indexDays
      .filter((x) => x <= d)
      .slice(-Score.SHORT_TERM_SCORE_CONFIG.marketDays)
      .forEach((x) => needRatioDays.add(x));
  });
  const missingRatioDays = [...needRatioDays].filter((d) => !ctx.upRatioMap || ctx.upRatioMap[d] === undefined);
  if (missingRatioDays.length) {
    try {
      const more = await Services.Tushare.GetUpRatioFromTushare(missingRatioDays);
      ctx.upRatioMap = { ...(ctx.upRatioMap || {}), ...(more || {}) };
    } catch {
      // 忽略
    }
  }

  // 市值档成交统计：按日批量取（否则每天一次 IPC，120 天会明显卡顿）
  const missingStatDays = days.filter((d) => ctx.marketStatsMap[d] === undefined);
  if (missingStatDays.length) {
    try {
      const stats = await Services.Tushare.GetMarketActivityStatsBatchFromTushare(missingStatDays);
      missingStatDays.forEach((d) => {
        ctx.marketStatsMap[d] = stats?.[d] ?? null;
      });
    } catch {
      // 忽略：ensureMarketStats 会逐日兜底
    }
  }

  // 上市日期：上市前的交易日不给分（与列表「未上市」口径一致）
  let listDate = '';
  try {
    const listDates = await Services.Tushare.GetStockListDatesFromTushare([code]);
    listDate = String(listDates?.[code] || '');
  } catch {
    listDate = '';
  }

  const scores: Record<string, number> = {};
  let skipped = 0;
  for (const dayKey of days) {
    if (shouldStop?.()) {
      break;
    }
    if (isListedOnDay(listDate, dayKey) === false) {
      continue;
    }
    const day = `${dayKey.substring(0, 4)}-${dayKey.substring(4, 6)}-${dayKey.substring(6, 8)}`;
    try {
      const inputs = await buildStockScoreInputs(ctx, item, day);
      const { row } = computeShortTermScoreForDate({ code, name, scoreDay: day, ...inputs });
      if (row.total != null && !row.pending) {
        scores[dayKey] = Number(row.total);
      } else {
        skipped += 1;
      }
    } catch {
      skipped += 1;
    }
  }
  return { scoreDayKey, klines: ctx.stockKlinesMap[secid] || [], scores, skipped };
}
