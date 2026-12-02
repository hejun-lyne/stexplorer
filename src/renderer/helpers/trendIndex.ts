import { Stock } from '@/types/stock';

/**
 * 分时图叠加对比指数（详情页 PriceTrend、单股模式 ScoreStockPanel 共用）
 *
 * 指数分时的点位数量级与个股价格完全不同，不能直接和价格线画在同一坐标轴，
 * 需要先「归一化」到个股价格刻度（见 buildTrendIndexOverlay）。
 */

/** 叠加对比指数分时的线色（与价格红绿、均价蓝区分开） */
export const INDEX_TREND_LINE_COLOR = '#8b5cf6';
/** 叠加对比指数分时的 series 名 */
export const INDEX_TREND_SERIES_NAME = '指数';

/** 叠加的对比指数（原始分时 + 显示名） */
export interface TrendIndexInput {
  name: string;
  trends: Stock.TrendItem[];
}

export interface TrendIndexOverlay {
  /** 归一化到股票价格刻度的叠加线数据（与股票分时同一分钟轴） */
  values: (number | null)[];
  /** 指数原始点位（tooltip 用），缺分钟为 null */
  raws: (number | null)[];
  /** 指数分时起点的点位，归一化基准 */
  first: number;
  /** 归一化基准价（股票分时首根价格，即开盘价） */
  base: number;
}

/** 取分时时间里的 HH:mm（兼容 "YYYY-MM-DD HH:mm" 与 "HH:mm:ss"） */
export function trendClockOf(datetime?: string) {
  const matched = String(datetime || '').match(/(\d{2}):(\d{2})/);
  return matched ? `${matched[1]}:${matched[2]}` : '';
}

/**
 * 把指数分时归一化到股票的价格刻度并按股票分时的分钟对齐
 *
 * 归一化口径：股票分时起点（开盘价）↔ 指数分时起点（首个有效点位），即
 *   归一化值 = 股票开盘价 × 指数现价 / 指数开盘点位
 * 这样两条分时线从同一价格起步，之后按相对开盘的涨跌幅对照。
 *
 * @param stockTrends 股票分时（图的 x 轴，决定点数与顺序）
 * @param indexTrends 指数分时（原始点位）
 * @param zs 股票昨收（保留参数兼容调用方；仅在分时首价无效时兜底）
 */
export function buildTrendIndexOverlay(
  stockTrends: Stock.TrendItem[],
  indexTrends: Stock.TrendItem[],
  zs: number
): TrendIndexOverlay | null {
  if (!stockTrends.length || !indexTrends.length) {
    return null;
  }
  // 股票分时首根有效价 = 开盘价（分时起点），与指数起点对齐
  const stockFirst = stockTrends.find((t) => Number(t.current) > 0);
  const base = Number(stockFirst?.current) || (zs > 0 ? zs : 0);
  if (!(base > 0)) {
    return null;
  }
  const indexMap = new Map<string, number>();
  indexTrends.forEach((t) => {
    const clock = trendClockOf(t.datetime);
    const current = Number(t.current);
    if (clock && current > 0) {
      indexMap.set(clock, current);
    }
  });
  // 指数起点取「股票首点同一分钟」的点位；该分钟指数缺数据时退回指数首根有效点位。
  // 这样 normalized(股票首点) = 股票开盘价，两条线严格同点起步，不会在下一分钟跳变。
  const stockFirstClock = trendClockOf(stockFirst?.datetime);
  const first = (stockFirstClock ? indexMap.get(stockFirstClock) : undefined) || indexMap.values().next().value || 0;
  if (!(first > 0)) {
    return null;
  }
  const values: (number | null)[] = [];
  const raws: (number | null)[] = [];
  let lastValue: number | null = base;
  stockTrends.forEach((t) => {
    const current = indexMap.get(trendClockOf(t.datetime));
    if (current) {
      lastValue = Number(((base * current) / first).toFixed(3));
      values.push(lastValue);
      raws.push(current);
    } else {
      // 指数该分钟无数据（停牌 / 无成交）时沿用上一分钟，避免叠加线断开
      values.push(lastValue);
      raws.push(null);
    }
  });
  return { values, raws, first, base };
}

/**
 * 叠加指数的摘要文字：末个点位 + 相对首个点位的涨跌幅
 *
 * 与叠加线的归一化口径一致（涨跌幅相对指数当天首个分钟），用于图表的文字提示。
 */
export function GetTrendIndexBrief(
  name: string,
  indexTrends: Stock.TrendItem[] | undefined
): { name: string; last: number; zdf: number } | null {
  const valid = (indexTrends || []).filter((t) => Number(t.current) > 0);
  if (!valid.length) {
    return null;
  }
  const first = Number(valid[0].current);
  const last = Number(valid[valid.length - 1].current);
  return { name, last, zdf: first > 0 ? (last / first - 1) * 100 : 0 };
}
