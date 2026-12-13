/**
 * Tushare 数据源调用服务
 * 用于提供 tushare 数据接口的接入
 * 
 * Token 从系统设置中读取（setting.systemSetting.tushareTokenSetting）
 * 支持 6000 积分会员的绝大部分接口
 */

import dayjs from 'dayjs';
import NP from 'number-precision';
import * as Utils from '@/utils';
import * as TrainFilter from '@/utils/trainFilter';
import { KLineType, StockMarketType } from '@/utils/enums';
import { Stock } from '@/types/stock';
import * as Helpers from '../helpers';
import store from '@/store/configureStore';

const { execPyScript, getLocalStoragePath } = window.contextModules.electron;

// Python 脚本路径
const TUSHARE_SCRIPT = 'tushare_api.py';

/**
 * 训练模式下的时间过滤说明
 *
 * 1. 入参：以交易日为终点的接口，其日期参数收敛到当前训练日期，未传日期的补上训练日期
 *    （见 TRAIN_AS_OF_PARAM），保证 python 内部用于计算指标的时间序列不含训练日期之后的数据。
 * 2. 出参：返回的时间序列（K线、分时、资金流明细、按日期分组的数据）统一按训练日期截断。
 * 3. 板块 / 成分股：dc_index、dc_member、index_member_all 都能按交易日取历史数据，
 *    因此板块列表、板块成分股与日频行情同等处理（收敛并注入训练日期），不再整体豁免。
 * 4. 只有真正无法按历史日期查询的接口（实时行情、财报、资讯等）才进入 TRAIN_SKIP_METHODS，
 *    按原样返回；其中 get_sector_boards 无日期参数，由 python 侧按训练截止日取数。
 */

/** 训练模式下不做任何日期处理的快照 / 非时序接口 */
const TRAIN_SKIP_METHODS = [
  // 板块实时列表快照（无日期参数，python 侧内部按训练截止日取数）
  'get_sector_boards',
  // 实时行情快照
  'get_stock_realtime',
  'get_stocks_realtime_batch',
  'get_stock_trend',
  // 公司 / 资讯 / 财报（非行情时间序列）
  'get_stock_company_info',
  'get_stock_news',
  'get_research_reports',
  'get_stock_fundamental',
  'get_stock_finance_data',
  // 交易日历（需要完整日历，不能截断）
  'get_trade_dates',
];

/** 需要收敛的标量日期参数 */
const TRAIN_DATE_FIELDS = ['trade_date', 'date', 'end_date'];

/**
 * 方法 → 日期参数名映射
 * 训练模式下若调用方未传该参数，则注入当前训练日期，避免 python 侧默认取「最新交易日」
 */
const TRAIN_AS_OF_PARAM: Record<string, string> = {
  // 按日行情数据（历史交易日可查）
  get_up_down_ratio: 'date',
  get_market_activity_stats: 'date',
  get_limit_up_stocks: 'date',
  get_limit_down_stocks: 'date',
  get_daily_basic: 'date',
  get_top_list: 'date',
  get_top_inst: 'date',
  get_margin: 'date',
  get_margin_detail: 'date',
  get_block_trade: 'date',
  get_repurchase: 'date',
  get_stk_shock: 'date',
  get_stock_alerts: 'date',
  get_hk_hold: 'date',
  get_strong_stocks: 'date',
  get_strong_pool: 'date',
  get_board_stage: 'trade_date',
  get_strong_watchlist: 'dates',
  // 板块 / 成分股（dc_index / dc_member / index_member_all 均支持按交易日查历史）
  get_boards_by_date: 'date',
  get_boards_by_date_batch: 'dates',
  get_board_detail: 'date',
  get_board_stocks: 'date',
  get_industry_stocks: 'date',
  // 时间序列类
  get_kline_data: 'end_date',
  get_kline_data_batch: 'end_date',
  get_money_flow: 'trade_date',
  get_strong_stocks_batch: 'end_date',
  get_up_down_ratio_batch: 'dates',
  // 指标 / 选股类
  filter_industries: 'trade_date',
  get_industry_leaders: 'trade_date',
  risk_filter_stocks: 'trade_date',
  check_buy_signals: 'trade_date',
  select_stocks: 'trade_date',
  main_in_filter: 'trade_date',
  score_limit_up_stock: 'trade_date',
};

/** 日期统一成 YYYY-MM-DD，便于比较 */
function normalizeToDay(value: any): string {
  const v = String(value || '').trim();
  if (/^\d{8}$/.test(v)) {
    return `${v.substring(0, 4)}-${v.substring(4, 6)}-${v.substring(6, 8)}`;
  }
  return v.substring(0, 10).replace(/\//g, '-');
}

/** 收敛单个日期参数：晚于训练日期的截断为训练日期，并保持原有格式风格 */
function capDateValue(value: any, trainDate: string) {
  if (typeof value !== 'string' || !value) {
    return value;
  }
  if (normalizeToDay(value) > trainDate) {
    return value.includes('-') ? trainDate : trainDate.replace(/-/g, '');
  }
  return value;
}

/** 训练模式下收敛请求参数 */
function capTrainParams(method: string, params: Record<string, any>): Record<string, any> {
  const trainDate = TrainFilter.GetTrainToDate();
  if (!trainDate) {
    return params;
  }
  // 快照 / 非时序接口不做任何日期处理
  if (TRAIN_SKIP_METHODS.indexOf(method) >= 0) {
    return params;
  }
  let next = params;
  const assign = (key: string, value: any) => {
    if (next === params) {
      next = { ...params };
    }
    next[key] = value;
  };
  TRAIN_DATE_FIELDS.forEach((key) => {
    const capped = capDateValue(next[key], trainDate);
    if (capped !== next[key]) {
      assign(key, capped);
    }
  });
  if (Array.isArray(next.dates)) {
    const filtered = next.dates.filter((d: string) => !d || normalizeToDay(d) <= trainDate);
    if (filtered.length !== next.dates.length) {
      assign('dates', filtered);
    }
  }
  if (Array.isArray(next.requests)) {
    assign(
      'requests',
      next.requests.map((r: any) => (r && r.date ? { ...r, date: capDateValue(r.date, trainDate) } : r))
    );
  }
  // 未传日期的方法注入训练日期
  const asOfKey = TRAIN_AS_OF_PARAM[method];
  if (asOfKey && !next[asOfKey]) {
    if (asOfKey === 'dates') {
      assign('dates', [trainDate.replace(/-/g, '')]);
    } else if (asOfKey !== 'requests') {
      assign(asOfKey, trainDate.replace(/-/g, ''));
    }
  }
  return next;
}

/** 按日期键裁剪对象（键可能形如 20240506 或 20240506_BK0428） */
function cutKeyedByDate(obj: Record<string, any>, trainDate: string, getDay: (key: string) => string) {
  let removed = false;
  const next: Record<string, any> = {};
  Object.keys(obj).forEach((key) => {
    const day = normalizeToDay(getDay(key));
    if (!day || day <= trainDate) {
      next[key] = obj[key];
    } else {
      removed = true;
    }
  });
  return removed ? next : obj;
}

/** 训练模式下裁剪返回的时间序列数据 */
function cutTrainResult(method: string, result: any): any {
  const trainDate = TrainFilter.GetTrainToDate();
  if (!trainDate || !result || typeof result !== 'object') {
    return result;
  }
  // 快照 / 非时序接口结果按原样返回
  if (TRAIN_SKIP_METHODS.indexOf(method) >= 0) {
    return result;
  }
  switch (method) {
    case 'get_kline_data':
      return TrainFilter.CutKlines(result as Stock.KLineItem[]);
    case 'get_kline_data_batch': {
      if (Array.isArray(result)) {
        return result;
      }
      let changed = false;
      const next: Record<string, any> = {};
      Object.keys(result).forEach((secid) => {
        const cuted = TrainFilter.CutKlines(result[secid]);
        if (cuted !== result[secid]) {
          changed = true;
        }
        next[secid] = cuted;
      });
      return changed ? next : result;
    }
    case 'get_stock_trend':
      return TrainFilter.CutTrends(result as Stock.TrendItem[]);
    case 'get_boards_by_date_batch':
    case 'get_up_down_ratio_batch':
      return cutKeyedByDate(result, trainDate, (key) => key);
    case 'get_board_stocks_batch':
      return cutKeyedByDate(result, trainDate, (key) => key.substring(0, 8));
    case 'get_strong_stocks_batch': {
      if (!result.dates) {
        return result;
      }
      const dates = cutKeyedByDate(result.dates, trainDate, (key) => key);
      return dates === result.dates ? result : { ...result, dates };
    }
    case 'get_strong_watchlist': {
      // 观察名单按请求日分桶，训练模式只保留训练日及之前的合并结果。
      if (!result.results) {
        return result;
      }
      return { ...result, results: cutKeyedByDate(result.results, trainDate, (key) => key) };
    }
    case 'get_money_flow': {
      const dates: string[] = result.detail_dates || [];
      if (!dates.length) {
        return result;
      }
      const keep: number[] = [];
      dates.forEach((d, i) => {
        if (normalizeToDay(d) <= trainDate) {
          keep.push(i);
        }
      });
      if (keep.length === dates.length) {
        return result;
      }
      const pick = (arr: any) => (Array.isArray(arr) ? keep.map((i) => arr[i]) : arr);
      return {
        ...result,
        detail_dates: pick(dates),
        detail_main: pick(result.detail_main),
        detail_retail: pick(result.detail_retail),
        detail_medium: pick(result.detail_medium),
        detail_amount: pick(result.detail_amount),
      };
    }
    default:
      return result;
  }
}

// 缓存本地存储路径，避免每次 IPC 调用
let cachedStoragePath: string | null = null;

async function getStoragePath(): Promise<string> {
  // 只缓存成功结果：失败时下次调用重新尝试，
  // 否则首次启动那一次拿不到路径会把 python 缓存目录落到默认路径（~/.stexplorer），造成前后两次取数缓存不一致
  if (cachedStoragePath) return cachedStoragePath;
  try {
    const result = await getLocalStoragePath();
    if (result?.success && result.path) {
      cachedStoragePath = result.path;
      return cachedStoragePath;
    }
  } catch (e) {
    console.error('[Tushare] 获取存储路径失败:', e);
  }
  return '';
}

// 日志辅助函数
function logError(error: any, method: string, extraInfo?: string) {
  if (error?.message?.includes('socket hang up') || error?.message?.includes('ECONNRESET')) {
    console.error(`[网络错误] Method: ${method}`, error);
  } else if (extraInfo) {
    console.log(extraInfo, error);
  } else {
    console.error(`[${method}]`, error);
  }
}

/**
 * 调用 Python tushare 脚本
 * @param method 方法名
 * @param params 参数对象
 * @returns Promise<any>
 */
/**
 * @param options.ignoreTrain 本次调用忽略训练过滤。
 *   只用于训练会话自身需要的「日历类」数据（如训练窗口的交易日列表）。
 *   注意：它必须「按调用」生效，不能用全局开关，否则并发的其它请求会被一起关掉过滤。
 */
async function callTushare(
  method: string,
  params: Record<string, any> = {},
  options?: { ignoreTrain?: boolean; silent?: boolean }
): Promise<any> {
  const silent = !!options?.silent;
  try {
    const token = store.getState().setting?.systemSetting?.tushareTokenSetting || '';
    // 详情页「忽略训练」：本次请求的单只股票命中登记时，同样绕过训练过滤
    const ignoreTrain = !!options?.ignoreTrain || TrainFilter.IsIgnoreTrain(TrainFilter.PickSingleSecid(params));
    // 训练模式：收敛日期入参，避免 python 使用训练日期之后的数据计算指标
    const trainParams = ignoreTrain ? params : capTrainParams(method, params);
    const args = [method, '--params', JSON.stringify(trainParams)];
    if (token) {
      args.push('--token', token);
    }
    const storagePath = await getStoragePath();
    if (storagePath) {
      args.push('--storage-path', storagePath);
    }
    // 训练模式：把当前训练日期作为全局数据截止日期传给 python 脚本，
    // 使所有「默认取当天」的接口以及 python 内部互相调用都以训练日期为终点
    // ignoreTrain 时不传训练日期，python 才会返回完整区间（例如训练窗口的交易日历）
    const asOfDate = ignoreTrain ? undefined : TrainFilter.GetTrainToDate();
    if (asOfDate) {
      args.push('--as-of-date', asOfDate);
    }
    const result = await execPyScript(TUSHARE_SCRIPT, args);
    // Python 脚本输出 JSON 字符串，每行可能包含 JSON 或 debug 信息
    // 从最后一行往前找第一个可解析的 JSON 行
    if (Array.isArray(result) && result.length > 0) {
      for (let i = result.length - 1; i >= 0; i--) {
        const line = (result[i] as string).trim();
        if (line.startsWith('{') || line.startsWith('[')) {
          // 训练模式：裁剪返回的时间序列数据（ignoreTrain 时保持原样）
          const parsed = ignoreTrain ? JSON.parse(line) : cutTrainResult(method, JSON.parse(line));
          // 结果为空 / 报错时，把 python 打印的诊断信息带到渲染进程控制台，便于直接定位原因
          const isEmptyResult = Array.isArray(parsed)
            ? parsed.length === 0
            : !!(parsed && typeof parsed === 'object' && parsed.error);
          if (isEmptyResult && !silent) {
            const diagnosis = (result as string[])
              .filter((l) => {
                const s = String(l || '').trim();
                if (!s) {
                  return false;
                }
                if (s.startsWith('{')) {
                  return false;
                }
                if (s.startsWith('[')) {
                  // 只有真正的 JSON 数组才过滤掉；python 的日志行（如 "[K线缓存更新] ..."）要保留
                  try {
                    JSON.parse(s);
                    return false;
                  } catch (e) {
                    return true;
                  }
                }
                return true;
              })
              .join(' | ')
              .slice(0, 600);
            console.warn(`[${method}] 返回空/报错，python 诊断：${diagnosis || '（无）'}`, JSON.stringify(parsed).slice(0, 200));
          }
          return parsed;
        }
      }
    }
    return result;
  } catch (error) {
    if (!silent) {
      logError(error, method);
    }
    throw error;
  }
}

// ==================== 交易日历 ====================

const TRADE_CALENDAR_TABLE = 'trade_calendar_tushare';

/**
 * 从 Tushare 获取指定年份交易日列表
 */
export async function GetTradeDatesFromTushare(year?: string): Promise<string[]> {
  try {
    const result = await callTushare('get_trade_dates', { 
      year: year ? parseInt(year) : new Date().getFullYear() 
    });
    if (result.error) {
      console.error('获取交易日历失败:', result.error);
      return [];
    }
    return result.dates || [];
  } catch (error) {
    console.error('GetTradeDatesFromTushare error:', error);
    return [];
  }
}

/**
 * 判断某天是否为交易日（带本地缓存）
 */
export async function IsTradeDay(date?: string): Promise<boolean> {
  const checkDate = date || dayjs().format('YYYY-MM-DD');
  const year = checkDate.substring(0, 4);
  const norm = (v: any) => String(v || '').replace(/-/g, '').substring(0, 8);
  const target = norm(checkDate);

  // 1. 先读本地缓存
  try {
    const cached = await window.contextModules.electron.sqliteRead(TRADE_CALENDAR_TABLE, year);
    if (cached?.success && cached.data?.data?.dates) {
      const dates: string[] = cached.data.data.dates;
      if (dates.some((d) => norm(d) === target)) {
        return true;
      }
      // 缓存里没有这一天：只有当缓存「已覆盖到该日期之后」才能断定它不是交易日；
      // 否则说明缓存的日历不完整（例如只存了近期一段），需要重新拉取整年
      const maxDate = dates.reduce((m, d) => {
        const n = norm(d);
        return n > m ? n : m;
      }, '');
      if (maxDate && maxDate >= target) {
        return false;
      }
    }
  } catch (e) {
    // 缓存不存在，继续往下
  }

  // 2. 缓存未命中 / 不完整，从 Tushare 拉取全年
  const dates = await GetTradeDatesFromTushare(year);
  if (dates.length === 0) {
    // 兜底：周一到周五为交易（简易判断）
    const weekday = dayjs(checkDate).day();
    return weekday !== 0 && weekday !== 6;
  }

  // 3. 写入本地缓存（有效期一年）
  try {
    await window.contextModules.electron.sqliteWrite(TRADE_CALENDAR_TABLE, {
      dates,
      year,
      syncedAt: dayjs().format('YYYY-MM-DD HH:mm:ss'),
    }, dayjs().format('YYYY-MM-DD HH:mm:ss'), year);
  } catch (e) {
    console.error('缓存交易日历失败:', e);
  }

  return dates.some((d) => norm(d) === target);
}

/**
 * 批量判断多个日期是否为交易日
 */
export async function FilterTradeDays(dates: string[]): Promise<string[]> {
  if (dates.length === 0) return [];
  
  // 按年份分组，减少缓存查询次数
  const yearMap: Record<string, string[]> = {};
  dates.forEach(d => {
    const year = d.substring(0, 4);
    if (!yearMap[year]) yearMap[year] = [];
    yearMap[year].push(d);
  });
  
  const tradeDays: string[] = [];
  for (const [year, yearDates] of Object.entries(yearMap)) {
    // 确保该年缓存存在
    const cached = await window.contextModules.electron.sqliteRead(TRADE_CALENDAR_TABLE, year);
    let validDates: string[] = [];
    
    if (cached?.success && cached.data?.data?.dates) {
      validDates = cached.data.data.dates;
    } else {
      validDates = await GetTradeDatesFromTushare(year);
      if (validDates.length > 0) {
        await window.contextModules.electron.sqliteWrite(TRADE_CALENDAR_TABLE, {
          dates: validDates,
          year,
        }, dayjs().format('YYYY-MM-DD HH:mm:ss'), year);
      }
    }
    
    yearDates.forEach(d => {
      if (validDates.includes(d)) tradeDays.push(d);
    });
  }
  
  return tradeDays;
}

// ==================== 搜索相关 ====================

export async function SearchFromTushare(keyword: string): Promise<any[]> {
  try {
    const result = await callTushare('search_stock', { keyword });
    if (result.error) {
      console.error('搜索失败:', result.error);
      return [];
    }
    
    // 转换为与原有接口兼容的格式
    return [{
      Type: StockMarketType.AB,
      Name: "A股",
      Count: result.length,
      Datas: result.map((item: any) => ({
        Code: item.Code,
        Name: item.Name,
        ID: item.Code,
        MktNum: item.Code?.startsWith('6') ? '1' : '0',
        SecurityType: '10',
        MarketType: item.Code?.startsWith('6') ? '_SH' : '_SZ',
        UnifiedCode: item.Code,
      }))
    }];
  } catch (error) {
    logError(error, 'SearchFromTushare', '搜索股票失败');
    return [];
  }
}

// ==================== 实时行情 ====================

export async function GetDetailFromTushare(secid: string): Promise<Stock.DetailItem | null> {
  try {
    const result = await callTushare('get_stock_realtime', { secid });
    if (result.error) {
      console.error('获取详情失败:', result.error);
      return null;
    }

    return {
      secid,
      code: result.code,
      name: result.name,
      zx: result.zx,
      zs: result.zs,
      zdf: result.zdf,
      zdd: result.zdd,
      cjl: result.cjl,
      cje: result.cje,
      zg: result.zg,
      zd: result.zd,
      jk: result.jk,
      lb: result.lb,
      hsl: result.hsl,
      lt: result.lt,
      bk: '',
      time: dayjs().format('MM-DD HH:mm'),
      // 买卖五档数据 tushare 可能无法提供，设置为 0
      b1: 0, b1p: 0, b2: 0, b2p: 0, b3: 0, b3p: 0, b4: 0, b4p: 0, b5: 0, b5p: 0,
      s1: 0, s1p: 0, s2: 0, s2p: 0, s3: 0, s3p: 0, s4: 0, s4p: 0, s5: 0, s5p: 0,
    } as Stock.DetailItem;
  } catch (error) {
    logError(error, 'GetDetailFromTushare', '获取股票详情失败');
    return null;
  }
}

/**
 * 批量获取股票详情（非交易时段用一次 tushare daily+daily_basic 全量请求，避免逐个调用）
 */
export async function GetDetailsFromTushareBatch(secids: string[]): Promise<(Stock.DetailItem | null)[]> {
  try {
    const result = await callTushare('get_stocks_realtime_batch', { secids });
    if (result.error) {
      console.error('批量获取详情失败:', result.error);
      return secids.map(() => null);
    }

    const data = result.data || {};
    return secids.map((secid) => {
      const item = data[secid];
      if (!item || item.error) return null;

      return {
        secid,
        code: item.code,
        name: item.name,
        zx: item.zx,
        zs: item.zs,
        zdf: item.zdf,
        zdd: item.zdd,
        cjl: item.cjl,
        cje: item.cje,
        zg: item.zg,
        zd: item.zd,
        jk: item.jk,
        lb: item.lb,
        hsl: item.hsl,
        lt: item.lt,
        bk: '',
        time: item.time || dayjs().format('MM-DD HH:mm'),
        b1: 0, b1p: 0, b2: 0, b2p: 0, b3: 0, b3p: 0, b4: 0, b4p: 0, b5: 0, b5p: 0,
        s1: 0, s1p: 0, s2: 0, s2p: 0, s3: 0, s3p: 0, s4: 0, s4p: 0, s5: 0, s5p: 0,
      } as Stock.DetailItem;
    });
  } catch (error) {
    logError(error, 'GetDetailsFromTushareBatch', '批量获取股票详情失败');
    return secids.map(() => null);
  }
}

// ==================== K 线数据 ====================
/**
 * 获取K线数据 - 使用 Tushare 数据源
 * 
 * 支持: 日K线、周K线、月K线
 * 复权: 支持前复权(qfq)、后复权(hfq)、不复权
 * 
 * 注意：缓存逻辑已迁移到 stock.ts 的 GetKFromDataSource
 */
export async function GetKFromTushare(
  secid: string,
  code: number,
  limit?: number,
  options?: { ignoreTrain?: boolean; endDate?: string }
): Promise<{ ks: Stock.KLineItem[], kt: number, source?: string, error?: string }> {
  const periodMap: Record<number, string> = {
    [KLineType.Day]: 'daily',
    [KLineType.Week]: 'weekly',
    [KLineType.Month]: 'monthly',
  };

  const period = periodMap[code] || 'daily';

  try {
    let klines: any[] = [];
    // endDate：显式指定数据截止日。训练模式下 python 侧未传 end_date 时会默认收敛到全局训练日，
    // 取「训练窗口交易日历」这类需要完整区间的数据时必须显式给出截止日（通常为真实今天）。
    const params: Record<string, any> = { secid, period, limit: limit || 0 };
    if (options?.endDate) {
      params.end_date = options.endDate;
    }
    const result = await callTushare('get_kline_data', params, options);

    if (result.error || !Array.isArray(result) || result.length === 0) {
      const reason = result.error || 'Empty data';
      console.error('获取K线失败:', reason, secid, period, limit);
      return { ks: [], kt: code, source: 'Tushare', error: String(reason) };
    }

    klines = result;

    // 限制数量
    if (limit && limit > 0 && klines.length > limit) {
      klines = klines.slice(-limit);
    }

    const ks = klines.map((item: any) => ({
      secid,
      type: code,
      date: item.date,
      kp: item.kp,
      sp: item.sp,
      zg: item.zg,
      zd: item.zd,
      cjl: item.cjl,
      cje: item.cje,
      zdf: item.zdf,
      zde: item.zde,
      hsl: item.hsl,
      chan: 0, // ChanType.Unknow
    } as Stock.KLineItem));

    return { ks, kt: code };
  } catch (error) {
    logError(error, 'GetKFromTushare', '获取K线数据失败');
    return { ks: [], kt: code, source: 'Tushare', error: String((error as any)?.message || error) };
  }
}

/**
 * 批量获取K线数据 - 使用 Tushare 数据源
 * 
 * @param secids secid 数组，如 ["1.600000", "0.000001"]
 * @param date 截止日期 (YYYY-MM-DD)，获取该日期之前的 K 线
 * @param limit 每个 secid 返回的最大条数
 * @param code K线周期类型，默认日K
 * @returns 按 secid 分组的结果对象
 */
export async function BatchGetKFromTushare(
  secids: string[],
  date: string,
  limit: number,
  code: number = KLineType.Day,
  options?: { ignoreTrain?: boolean }
): Promise<Record<string, Stock.KLineItem[]>> {
  const periodMap: Record<number, string> = {
    [KLineType.Day]: 'daily',
    [KLineType.Week]: 'weekly',
    [KLineType.Month]: 'monthly',
  };

  const period = periodMap[code] || 'daily';
  const endDate = date.replace(/-/g, '');

  try {
    const batchResult = await callTushare(
      'get_kline_data_batch',
      {
        secids,
        period,
        limit,
        end_date: endDate,
      },
      options
    );

    if (batchResult.error || typeof batchResult !== 'object') {
      console.error('批量获取K线失败:', batchResult.error || 'Invalid response');
      const emptyMap: Record<string, Stock.KLineItem[]> = {};
      secids.forEach((secid) => { emptyMap[secid] = []; });
      return emptyMap;
    }

    const map: Record<string, Stock.KLineItem[]> = {};
    for (const secid of secids) {
      const klines = batchResult[secid];
      if (!Array.isArray(klines) || klines.length === 0) {
        map[secid] = [];
        continue;
      }

      let sliced = klines;
      if (limit > 0 && sliced.length > limit) {
        sliced = sliced.slice(-limit);
      }

      map[secid] = sliced.map((item: any) => ({
        secid,
        type: code,
        date: item.date,
        kp: item.kp,
        sp: item.sp,
        zg: item.zg,
        zd: item.zd,
        cjl: item.cjl,
        cje: item.cje,
        zdf: item.zdf,
        zde: item.zde,
        hsl: item.hsl,
        chan: 0,
      } as Stock.KLineItem));
    }

    return map;
  } catch (error) {
    logError(error, 'BatchGetKFromTushare', '批量获取K线数据失败');
    const emptyMap: Record<string, Stock.KLineItem[]> = {};
    secids.forEach((secid) => { emptyMap[secid] = []; });
    return emptyMap;
  }
}

// ==================== 分时走势 ====================
/**
 * 获取分时走势数据 - 使用 Tushare 数据源
 * 
 * tushare 免费版无分时数据接口，使用新浪财经分时代用
 */
export async function GetTrendFromTushare(secid: string, silent = false): Promise<{ secid: string, trends: Stock.TrendItem[] }> {
  try {
    const result = await callTushare('get_stock_trend', { secid }, { silent });
    if (result.error) {
      if (!silent) {
        console.error('获取分时数据失败:', result.error);
      }
      return { secid, trends: [] };
    }
    
    const trends = mapTrendItems(result);

    return { secid, trends };
  } catch (error) {
    if (!silent) {
      logError(error, 'GetTrendFromTushare', '获取分时走势失败');
    }
    return { secid, trends: [] };
  }
}

/** 分时原始记录 → 统一结构（python 侧已抹平腾讯/东财的字段差异） */
function mapTrendItems(list: any[]): Stock.TrendItem[] {
  return (list || [])
    .map((item: any) => ({
      datetime: item.datetime,
      current: item.current,
      last: item.last,
      vol: item.vol,
      average: item.average || 0,
      up: item.up !== undefined ? item.up : (item.current >= item.last ? 1 : -1),
      holdPosition: item.holdPosition || 0,
      preClose: item.preClose,
    }))
    .filter((t: any) => t.current > 0);
}

/**
 * 获取指定交易日的「历史分时」——由 Tushare 1 分钟线合成
 *
 * 训练 / 回测模式下，训练日期当天的分时属于「当日数据」，实时接口取不到；
 * 原 opensourcecache 的历史分时源已不可用，改由 python 侧 stk_mins(1min) 生成
 * （本地分钟库 minute_parquet / daily.db 命中时直接复用，不再请求上游）。
 *
 * 返回的 datetime 统一转成 "HH:MM:SS"（与 requestDealDay 口径一致），
 * 调用方可以沿用原有的「按分钟合并 + 前缀交易日」处理逻辑。
 *
 * @param secid 标的ID，如 "1.600519"
 * @param date 交易日，YYYYMMDD 或 YYYY-MM-DD
 */
export async function GetHistTrendFromTushare(
  secid: string,
  date: string
): Promise<{ secid: string; trends: Stock.TrendItem[] }> {
  try {
    const result = await callTushare('get_stock_trend_by_date', {
      secid,
      trade_date: String(date).replace(/-/g, ''),
    });
    if (result?.error) {
      console.warn('[历史分时] tushare 1 分钟数据不可用:', secid, date, result.error);
      return { secid, trends: [] };
    }
    const trends = mapTrendItems(result).map((t) => ({
      ...t,
      // "YYYY-MM-DD HH:MM" → "HH:MM:SS"，与 requestDealDay 返回格式保持一致
      datetime: t.datetime.length >= 16 ? `${t.datetime.substring(11, 16)}:00` : t.datetime,
    }));
    return { secid, trends };
  } catch (error) {
    logError(error, 'GetHistTrendFromTushare', '获取历史分时失败');
    return { secid, trends: [] };
  }
}

/**
 * 批量获取分时（python 侧线程池并发，一次 IPC 取回整池）
 *
 * 常驻 python 服务是「一行一请求」串行处理的，逐只调用分时会退化成 N 次串行等待
 * （JS 侧的 concurrency 起不到作用），因此整池取数走这个批量入口。
 * 返回 { secid: trends }；取不到的 secid 不会出现在结果里（调用方自行逐只兜底）。
 */
export async function GetTrendsBatchFromTushare(secids: string[]): Promise<Record<string, Stock.TrendItem[]>> {
  const map: Record<string, Stock.TrendItem[]> = {};
  if (!secids || !secids.length) {
    return map;
  }
  try {
    const result = await callTushare('get_stock_trend_batch', { secids });
    if (result?.error) {
      console.error('批量获取分时失败:', result.error);
      return map;
    }
    Object.keys(result || {}).forEach((secid) => {
      const v = (result as any)[secid];
      if (!Array.isArray(v)) {
        return;
      }
      const trends = mapTrendItems(v);
      if (trends.length) {
        map[secid] = trends;
      }
    });
  } catch (error) {
    logError(error, 'GetTrendsBatchFromTushare', '批量获取分时失败');
  }
  return map;
}

/**
 * 批量获取「指定交易日」的历史分时（训练模式时间推进用）
 *
 * 时间推进时整页股票的 K线形态都要刷新，逐只取数会被常驻 python 服务串行化，
 * 因此走批量入口（python 侧线程池 + 本地分钟缓存）。
 *
 * 注意：返回的 datetime 保留完整日期（"YYYY-MM-DD HH:MM"），
 * 时间推进要按时刻截断、按日期合成当日K线，不能只留 "HH:MM:SS"。
 */
export async function GetHistTrendsBatchFromTushare(
  secids: string[],
  date: string
): Promise<Record<string, Stock.TrendItem[]>> {
  const map: Record<string, Stock.TrendItem[]> = {};
  if (!secids || !secids.length || !date) {
    return map;
  }
  try {
    const result = await callTushare('get_stock_trend_by_date_batch', {
      secids,
      trade_date: String(date).replace(/-/g, ''),
    });
    if (result?.error) {
      console.warn('[历史分时] 批量 1 分钟数据不可用:', date, result.error);
      return map;
    }
    Object.keys(result || {}).forEach((secid) => {
      const v = (result as any)[secid];
      if (!Array.isArray(v)) {
        return;
      }
      const trends = mapTrendItems(v);
      if (trends.length) {
        map[secid] = trends;
      }
    });
  } catch (error) {
    logError(error, 'GetHistTrendsBatchFromTushare', '批量获取历史分时失败');
  }
  return map;
}

// ==================== 板块数据 ====================

/**
 * 获取特定交易日全板块数据
 * @param bk_type 板块类型: "industry"(行业板块) 或 "concept"(概念板块)
 * @param date 交易日期(YYYYMMDD)，不传则默认最近交易日
 * @returns 板块列表，包含代码、名字、涨跌幅等
 */
export async function GetBoardsByDateFromTushare(bk_type: string = 'industry', date?: string): Promise<any> {
  try {
    const params: Record<string, any> = { bk_type };
    if (date) params.date = date;

    const result = await callTushare('get_boards_by_date', params);

    if (result.error) {
      console.error('获取特定交易日板块数据失败:', result.error);
      return {};
    }

    const arr = result.boards.map((item: any) => ({
      code: item.code,
      name: item.name,
      market: 90,
      secid: `90.${item.code}`,
      zx: item.zx || 0,
      zdf: item.zdf || 0,
      zdd: item.zdd || 0,
      hsl: item.hsl || 0,
      szs: item.szs || 0,
      xds: item.xds || 0,
      stockCount: item.stock_count || 0,
      lt: item.lt || 0,
      cje: item.cje || 0,
      cjl: item.cjl || 0,
      mainIn: item.main_in || 0,
      mainIn5d: item.main_in_5d || 0,
      date: result.date,
      source: item.source || 'dc',
    }));

    return { to: result.count || arr.length, arr, date: result.date };
  } catch (error) {
    logError(error, 'GetBoardsByDateFromTushare', '获取特定交易日板块数据失败');
    return {};
  }
}

/**
 * 获取板块指定交易日的成分股及涨幅（用于回测板块内排名）
 * @param secid 板块ID，如 "90.BK0428"
 * @param date 交易日期(YYYYMMDD)
 * @returns 成分股列表，含 secid 和 zf（涨跌幅%）
 */
export async function GetBoardStocksByDateFromTushare(
  secid: string, 
  date: string
): Promise<Array<{ secid: string; zf: number }>> {
  try {
    const result = await callTushare('get_board_stocks', { secid, date });
    
    if (result.error || !result.stocks) {
      console.error('获取板块成分股失败:', result.error);
      return [];
    }
    
    return result.stocks.map((s: any) => ({
      secid: s.secid,
      zf: s.zdf || 0,
    }));
  } catch (error) {
    logError(error, 'GetBoardStocksByDateFromTushare', '获取板块成分股失败');
    return [];
  }
}

/**
 * 批量获取多个交易日的全市场板块数据（industry + concept 合并）
 * @param dates 交易日期数组 (YYYYMMDD)
 * @param bk_type 板块类型，"industry"(行业板块) 或 "concept"(概念板块)。不传则默认合并
 * @returns 按日期分组的全市场板块数据
 */
export async function GetBoardsByDateBatchFromTushare(dates: string[], bk_type?: string): Promise<Record<string, Array<{ code: string; name: string; zf: number }>>> {
  try {
    const result = await callTushare('get_boards_by_date_batch', { dates, bk_type });

    if (result.error || typeof result !== 'object') {
      console.error('批量获取板块数据失败:', result.error || 'Invalid response');
      const emptyMap: Record<string, Array<{ code: string; name: string; zf: number }>> = {};
      dates.forEach((d) => { emptyMap[d] = []; });
      return emptyMap;
    }

    const map: Record<string, Array<{ code: string; name: string; zf: number }>> = {};
    for (const date of dates) {
      const dayData = result[date];
      if (dayData && Array.isArray(dayData.boards)) {
        map[date] = dayData.boards.map((item: any) => ({
          code: item.code,
          name: item.name,
          zf: item.zdf || 0,
        }));
      } else {
        map[date] = [];
      }
    }
    return map;
  } catch (error) {
    logError(error, 'GetBoardsByDateBatchFromTushare', '批量获取板块数据失败');
    const emptyMap: Record<string, Array<{ code: string; name: string; zf: number }>> = {};
    dates.forEach((d) => { emptyMap[d] = []; });
    return emptyMap;
  }
}

/** 板块主力净流入日序列（板块短线评分「资金」维度用） */
export interface BoardMoneyFlowSeries {
  dates: string[];
  main: number[];
}

/**
 * 批量获取板块主力净流入日序列
 *
 * 一次 IPC 取回整批板块的日序列（python 侧一条区间查询覆盖全部东财板块），
 * 避免逐只板块调用造成分钟级等待。同花顺板块没有历史序列接口，返回空对象。
 *
 * @param codes 板块代码数组（可带 90. 前缀 / .DC 后缀）
 * @param days 回看交易日数量
 * @param options.startDate / options.endDate 显式区间（训练周期预计算回看历史窗口时必须传）
 */
export async function GetBoardMoneyFlowHistoryFromTushare(
  codes: string[],
  days = 40,
  options?: { startDate?: string; endDate?: string; ignoreTrain?: boolean }
): Promise<Record<string, BoardMoneyFlowSeries>> {
  try {
    if (!codes || !codes.length) {
      return {};
    }
    const params: Record<string, any> = { codes, days };
    if (options?.startDate) {
      params.start_date = String(options.startDate).replace(/-/g, '');
    }
    if (options?.endDate) {
      params.end_date = String(options.endDate).replace(/-/g, '');
    }
    const result = await callTushare('get_board_money_flow_history', params, {
      ignoreTrain: options?.ignoreTrain,
    });
    if (!result || result.error || typeof result !== 'object') {
      console.warn('[板块资金流] 批量获取失败:', result?.error || 'Invalid response');
      return {};
    }
    return result as Record<string, BoardMoneyFlowSeries>;
  } catch (error) {
    logError(error, 'GetBoardMoneyFlowHistoryFromTushare', '批量获取板块资金流序列失败');
    return {};
  }
}

/**
 * 批量获取板块成分股，按 date+boardCode 去重内部查询
 * @param requests 请求数组，每个元素包含 { date, boardCode, boardName }
 * @returns 按 "date_boardCode" 分组的成分股列表
 */
export async function GetBoardStocksBatchFromTushare(
  requests: Array<{ date: string; boardCode: string | null; boardName: string }>
): Promise<Record<string, Array<{ secid: string; zf: number }>>> {
  try {
    // 将日期转为 YYYYMMDD
    const formattedReqs = requests.map((req) => ({
      date: req.date.replace(/-/g, ''),
      boardCode: req.boardCode,
      boardName: req.boardName,
    }));

    const result = await callTushare('get_board_stocks_batch', { requests: formattedReqs });

    if (result.error || typeof result !== 'object') {
      console.error('批量获取板块成分股失败:', result.error || 'Invalid response');
      const emptyMap: Record<string, Array<{ secid: string; zf: number }>> = {};
      requests.forEach((req) => { emptyMap[`${req.date}_${req.boardCode}`] = []; });
      return emptyMap;
    }

    const map: Record<string, Array<{ secid: string; zf: number }>> = {};
    for (const req of requests) {
      const rkey = `${req.date.replace(/-/g, '')}_${req.boardCode}`;
      const key = `${req.date}_${req.boardCode}`;
      const dayData = result[rkey];
      if (dayData && Array.isArray(dayData.stocks)) {
        map[key] = dayData.stocks.map((s: any) => ({
          secid: s.secid,
          zf: s.zdf || 0,
        }));
      } else {
        map[key] = [];
      }
    }
    return map;
  } catch (error) {
    logError(error, 'GetBoardStocksBatchFromTushare', '批量获取板块成分股失败');
    const emptyMap: Record<string, Array<{ secid: string; zf: number }>> = {};
    requests.forEach((req) => { emptyMap[`${req.date}_${req.boardCode}`] = []; });
    return emptyMap;
  }
}

export async function GetBanKuaisFromTushare(type: number, dataSource = 'dc'): Promise<any> {
  /**
   * 失败/无数据时的统一返回形状。
   *
   * 调用方（BKList / AllBankuais）直接读 `d.arr.length`，之前这里在出错时返回 `{}`，
   * 会抛 "Cannot read property 'length' of undefined"，把「取数失败」升级成整页崩溃。
   */
  const emptyResult = (error?: string) => ({ to: 0, arr: [] as any[], error });
  try {
    const bk_type = type === 0 ? 'industry' : 'concept';
    const result = await callTushare('get_sector_boards', { bk_type, data_source: dataSource });

    if (result?.error) {
      console.error('获取板块失败:', result.error);
      return emptyResult(String(result.error));
    }

    // 打印 debug 信息到 Electron 控制台
    if (result?.debug) {
      console.log('[Tushare dc_index debug]', result.debug);
    }

    const boards: any[] = Array.isArray(result?.boards) ? result.boards : [];
    const arr = boards.map((item: any) => ({
      code: item.code,
      name: item.name,
      market: 90,
      secid: `90.${item.code}`,
      // 修复后（从接口读取）
      zx: item.zx || 0,
      zdf: item.zdf || 0,
      zdd: item.zdd || 0,
      hsl: item.hsl || 0,
      szs: item.szs || 0,
      xds: item.xds || 0,
      stockCount: item.stock_count || 0,
      lt: item.lt || 0,
      cje: item.cje || 0,
      cjl: item.cjl || 0,
      mainIn: item.main_in || 0,
      mainIn5d: item.main_in_5d || 0,
    }));
    
    return { to: boards.length, arr };
  } catch (error) {
    logError(error, 'GetBanKuaisFromTushare', '获取板块数据失败');
    return emptyResult((error as any)?.message || '获取板块数据失败');
  }
}

/**
 * 获取单个板块详情（含指定交易日资金流入全板块排名）
 * @param secid 板块ID，如 "90.BK0428"
 * @param date 指定交易日(YYYYMMDD)，不传则默认今天
 * @returns 兼容 GetBanKuaisFromTushare 的单条格式，增加 mainInRank / mainInTotal
 */
export async function GetBoardDetailFromTushare(secid: string, date?: string): Promise<any> {
  try {
    const params: Record<string, any> = { secid };
    if (date) params.date = date;

    const result = await callTushare('get_board_detail', params);

    if (result.error) {
      console.error('获取板块详情失败:', result.error);
      return null;
    }

    // mainInRank 是绝对排名(如第3名)，mainInTotal 是总板块数(如100)
    // moneyInRankInAll 需要是排名比例(如 0.03 表示前3%)
    const rank = result.mainInRank || 0;
    const total = result.mainInTotal || 1;
    const moneyInRankInAll = total > 0 ? rank / total : 0;

    return {
      code: result.code,
      name: result.name,
      market: 90,
      secid: result.secid,
      zx: result.zx || 0,
      zdf: result.zdf || 0,
      zdd: result.zdd || 0,
      hsl: result.hsl || 0,
      szs: result.szs || 0,
      xds: result.xds || 0,
      lt: result.lt || 0,
      cje: result.cje || 0,
      cjl: result.cjl || 0,
      moneyIn: result.mainIn || 0,
      moneyIn5d: result.mainIn5d || 0,
      moneyIn10d: result.mainIn10d || 0,
      moneyInRankInAll,
      date: result.date,
      source: result.source,
    };
  } catch (error) {
    logError(error, 'GetBoardDetailFromTushare', '获取板块详情失败');
    return null;
  }
}

export interface BankuaiMatchResult {
  secid: string;
  type: 'industry' | 'concept';
}
/**
 * 根据板块名字反查板块代码（Tushare 数据源）
 * @param name 板块名称
 * @param fuzzy 是否启用模糊匹配（默认 true）
 * @returns 匹配板块的 secid 和类型（行业/概念），未找到返回 null
 */
/**
 * 板块列表（行业 + 概念）本地记忆缓存：
 * 按名称反查板块代码会先拉全量板块列表，短线评分等场景会对同一批板块名反复解析，
 * 每次都重新启动 python 进程开销很大，这里按 10 分钟记忆一次（只缓存非空结果）。
 */
let boardListMemo: { at: number; industry: Stock.BanKuaiItem[]; concept: Stock.BanKuaiItem[] } | null = null;
const BOARD_LIST_MEMO_TTL = 10 * 60 * 1000;

async function GetBoardListsMemo(): Promise<{ industry: Stock.BanKuaiItem[]; concept: Stock.BanKuaiItem[] }> {
  const now = Date.now();
  if (boardListMemo && now - boardListMemo.at < BOARD_LIST_MEMO_TTL) {
    return boardListMemo;
  }
  const [industryResult, gainianResult] = await Promise.all([
    GetBanKuaisFromTushare(0, 'dc'),
    GetBanKuaisFromTushare(1, 'dc'),
  ]);
  const memo = {
    at: now,
    industry: (industryResult?.arr || []) as Stock.BanKuaiItem[],
    concept: (gainianResult?.arr || []) as Stock.BanKuaiItem[],
  };
  if (memo.industry.length || memo.concept.length) {
    boardListMemo = memo;
  }
  return memo;
}

export async function GetBankuaiCodeByNameFromTushare(name: string, fuzzy = true): Promise<BankuaiMatchResult | null> {
  if (!name) {
    return null;
  }
  try {
    const { industry: industryBks, concept: conceptBks } = await GetBoardListsMemo();
    const trimmedName = name.trim();
    const findMatch = (list: Stock.BanKuaiItem[]): Stock.BanKuaiItem | undefined => {
      // 1. 精确匹配
      let match = list.find((bk) => bk.name === trimmedName);
      if (match) return match;
      // 2. 忽略大小写精确匹配
      match = list.find((bk) => bk.name.toLowerCase() === trimmedName.toLowerCase());
      if (match) return match;
      // 3. 模糊匹配（包含关系）
      if (fuzzy) {
        match = list.find((bk) => bk.name.includes(trimmedName));
        if (match) return match;
        match = list.find((bk) => trimmedName.includes(bk.name));
        if (match) return match;
      }
      return undefined;
    };
    // 优先在行业板块中查找
    let match = findMatch(industryBks);
    if (match) {
      return { secid: match.secid, type: 'industry' };
    }
    // 再在概念板块中查找
    match = findMatch(conceptBks);
    if (match) {
      return { secid: match.secid, type: 'concept' };
    }
    return null;
  } catch (error) {
    console.error('根据板块名字反查板块代码失败 (Tushare):', name, error);
    return null;
  }
}

// ==================== 板块成分股 ====================

export async function GetBankuaiStocksFromTushare(
  secid: string,
  date?: string,
  options?: { latestMembers?: boolean }
): Promise<any> {
  try {
    // 不传日期时 python 侧按「数据截止日」取（训练模式下即训练日）
    const params: Record<string, any> = { secid };
    if (date) {
      params.date = date;
    }
    // 行业板块没有历史成分数据：允许 python 退回最新交易日快照（行情仍按 date 取）
    if (options?.latestMembers) {
      params.latest_members = true;
    }
    const result = await callTushare('get_board_stocks', params);
    
    if (result.error) {
      console.error('获取板块成分股失败:', result.error);
      return { total: 0, stocks: [] };
    }
    
    return result;
  } catch (error) {
    logError(error, 'GetBankuaiStocksFromTushare', '获取板块成分股失败');
    return { total: 0, stocks: [] };
  }
}

// ==================== 涨停跌停数据 ====================

/** 交易所异动提醒（stk_alert） */
export interface StockAlertItem {
  ts_code: string;
  code: string;
  name: string;
  start_date: string;
  end_date: string;
  type: string;
}

/** 获取异动提醒列表：非训练取最新一批，训练模式由 callTushare 注入训练日 */
export async function GetStockAlertsFromTushare(date?: string): Promise<StockAlertItem[]> {
  try {
    const params: any = {};
    if (date) {
      params.date = date;
    }
    const result = await callTushare('get_stock_alerts', params, { silent: true });
    if (!Array.isArray(result)) {
      return [];
    }
    return result.map((item: any) => ({
      ts_code: String(item?.ts_code || ''),
      code: String(item?.code || String(item?.ts_code || '').split('.')[0]),
      name: String(item?.name || ''),
      start_date: String(item?.start_date || ''),
      end_date: String(item?.end_date || ''),
      type: String(item?.type || ''),
    }));
  } catch {
    // 异动提醒只是辅助提示，取数失败静默忽略，不阻塞面板
    return [];
  }
}

export async function GeZTStocksFromTushare(pageSize = 20, date?: string): Promise<any> {
  try {
    const params: any = {};
    if (date) params.date = date;
    
    const result = await callTushare('get_limit_up_stocks', params);
    if (result.error) {
      console.error('获取涨停股票失败:', result.error);
      return {};
    }
    
    const arr = result.slice(0, pageSize).map((item: any) => ({
      code: item.code,
      name: item.name,
      market: item.code?.startsWith('6') ? 1 : 0,
      secid: `${item.code?.startsWith('6') ? 1 : 0}.${item.code}`,
      zx: item.zx,
      zdf: item.zdf,
      lbc: item.lbc,
      fbt: item.fbt,
      lbt: item.lbt,
      zbc: item.zbc,
      fbf: item.fbf,
    }));
    
    return { to: result.length, arr };
  } catch (error) {
    logError(error, 'GeZTStocksFromTushare', '获取涨停股票失败');
    return {};
  }
}

export async function GeDTStocksFromTushare(pageSize = 20, date?: string): Promise<any> {
  try {
    const params: any = {};
    if (date) params.date = date;
    
    const result = await callTushare('get_limit_down_stocks', params);
    if (result.error) {
      console.error('获取跌停股票失败:', result.error);
      return {};
    }
    
    const arr = result.slice(0, pageSize).map((item: any) => ({
      code: item.code,
      name: item.name,
      market: item.code?.startsWith('6') ? 1 : 0,
      secid: `${item.code?.startsWith('6') ? 1 : 0}.${item.code}`,
      zx: item.zx,
      zdf: item.zdf,
      dtdays: item.dtdays,
    }));
    
    return { to: result.length, arr };
  } catch (error) {
    logError(error, 'GeDTStocksFromTushare', '获取跌停股票失败');
    return {};
  }
}

// ==================== 公司信息 ====================

export async function GetCompanyFromTushare(secid: string): Promise<Stock.Company> {
  try {
    const code = secid.split('.').pop() || secid;
    const result = await callTushare('get_stock_company_info', { code });
    
    if (result.error) {
      console.error('获取公司信息失败:', result.error);
      return {
        gsjs: '',
        sshy: '',
        dsz: '',
        zcdz: '',
        clrq: '',
        ssrq: '',
      };
    }
    
    return {
      gsjs: result.gsjs,
      sshy: result.sshy,
      dsz: result.dsz,
      zcdz: result.zcdz,
      clrq: result.clrq,
      ssrq: result.ssrq,
    };
  } catch (error) {
    logError(error, 'GetCompanyFromTushare', '获取公司信息失败');
    return {
      gsjs: '',
      sshy: '',
      dsz: '',
      zcdz: '',
      clrq: '',
      ssrq: '',
    };
  }
}

// ==================== 新闻研报 ====================

export async function GetNewsFromTushare(secid: string, pageIndex: number = 1, pageSize: number = 20): Promise<any[]> {
  try {
    const code = secid.split('.').pop() || secid;
    const result = await callTushare('get_stock_news', { code, page: pageIndex, page_size: pageSize });
    
    if (result.error) {
      console.error('获取新闻失败:', result.error);
      return [];
    }
    
    return result.map((item: any) => ({
      newsid: Utils.MakeHash(),
      title: item.title,
      url: '',
      time: item.time,
    }));
  } catch (error) {
    logError(error, 'GetNewsFromTushare', '获取新闻失败');
    return [];
  }
}

export async function GetResearchesFromTushare(secid: string, page: number = 1): Promise<any[]> {
  try {
    const code = secid.split('.').pop() || secid;
    const result = await callTushare('get_research_reports', { code });
    
    if (result.error) {
      console.error('获取研报失败:', result.error);
      return [];
    }
    
    return result.map((item: any) => ({
      title: item.title,
      source: item.source,
      author: item.author,
      publish_time: item.time,
      rating: item.rating,
    }));
  } catch (error) {
    logError(error, 'GetResearchesFromTushare', '获取研报失败');
    return [];
  }
}

// ==================== 资金流向 ====================

export async function GetMoneyFlowFromTushare(secid: string, days?: number): Promise<any> {
  try {
    const code = secid.split('.').pop() || secid;
    const params: Record<string, any> = { code };
    if (days) {
      params.days = days;
    }
    const result = await callTushare('get_money_flow', params);
    
    if (result.error) {
      console.error('获取资金流向失败:', result.error);
      return null;
    }
    
    // 多日模式返回完整数据
    if (days) {
      return {
        source: result.source,
        main_1d: result.main_1d,
        main_3d: result.main_3d,
        main_5d: result.main_5d,
        main_10d: result.main_10d,
        main_20d: result.main_20d,
        retail_1d: result.retail_1d,
        retail_3d: result.retail_3d,
        retail_5d: result.retail_5d,
        retail_10d: result.retail_10d,
        retail_20d: result.retail_20d,
        medium_1d: result.medium_1d,
        medium_3d: result.medium_3d,
        medium_5d: result.medium_5d,
        medium_10d: result.medium_10d,
        medium_20d: result.medium_20d,
        avg_cost_1d: result.avg_cost_1d,
        avg_cost_3d: result.avg_cost_3d,
        avg_cost_5d: result.avg_cost_5d,
        avg_cost_10d: result.avg_cost_10d,
        avg_cost_20d: result.avg_cost_20d,
        main_in: result.main_in,
        small_in: result.small_in,
        medium_in: result.medium_in,
        big_in: result.big_in,
        super_big_in: result.super_big_in,
        main_rate: result.main_rate,
        total_amount_20d: result.total_amount_20d,
        detail_dates: result.detail_dates,
        detail_main: result.detail_main,
        detail_retail: result.detail_retail,
        detail_medium: result.detail_medium,
      };
    }
    
    // 单日模式（向后兼容）
    return {
      main: result.main_in,
      small: result.small_in,
      medium: result.medium_in,
      big: result.big_in,
      superbig: result.super_big_in,
    };
  } catch (error) {
    logError(error, 'GetMoneyFlowFromTushare', '获取资金流向失败');
    return null;
  }
}

// ==================== 股票基础信息（上市日期） ====================

/**
 * 批量获取股票上市日期（YYYYMMDD）
 *
 * 训练 / 回测按历史交易日评分时用它可以先剔除「评分基准日尚未上市」的股票，
 * 避免对这些没有行情的股票反复取数（并刷出「数据源未返回 daily 数据」的日志）。
 * @param codes 6位股票代码数组
 * @returns { [代码]: 上市日期YYYYMMDD }，失败返回 {}
 */
export async function GetStockListDatesFromTushare(codes: string[]): Promise<Record<string, string>> {
  try {
    if (!codes || !codes.length) {
      return {};
    }
    const result = await callTushare('get_stock_list_dates', { codes });
    if (result && typeof result === 'object' && !result.error) {
      return result as Record<string, string>;
    }
    return {};
  } catch (error) {
    logError(error, 'GetStockListDatesFromTushare', '获取股票上市日期失败');
    return {};
  }
}

// ==================== 短线评分结果缓存（按个股的评分时间序列，存 meta.db/api_cache） ====================
// 评分被当作个股的一条时间序列（一只股票一条记录，值为 { 交易日: 评分行 }），
// 与 K线 / 资金流等时间序列同一层存储语义：一次批量读写整个股票池，按「评分基准日」取点。

/** 批量写入时的分组大小：命令行参数过长在 Windows/Linux 上会被截断，这里按 50 只一组写入 */
const SHORT_SCORE_CACHE_CHUNK = 50;

/**
 * 单次写入的 JSON 体积上限（字符数）
 *
 * 评分行带着中文描述（单行约 550 字节），一只股票一次可能带整段窗口的行，
 * 按「股票数」分组时单次参数很容易到几百 KB；而命令行参数受系统上限约束
 * （macOS ARG_MAX 约 1MB / Linux 单参数 128KB / Windows 命令行 32KB），
 * 超限会让 python 直接起不来（E2BIG），且旧实现会静默吞掉失败
 * → 表现为「预计算提示完成，点短线评分却依然很慢」。
 * 这里按实际 JSON 体积分组，保证每次参数都远低于上限。
 */
const SHORT_SCORE_WRITE_MAX_CHARS = 60000;

/** 评分序列缓存查询选项 */
export interface ScoreSeriesQueryOptions {
  ignoreTrain?: boolean;
  /**
   * 评分行结构版本（TS 侧 SCORE_ROW_VERSION）
   *
   * 必须与列表读取侧的版本判定一致：python 侧也按版本过滤后，预计算的「已覆盖」判断
   * 才不会把旧版本行当成有效数据而跳过重算（否则会出现「预计算秒完成、点短线评分依然很慢」）。
   */
  rowVersion?: number;
  /**
   * 只取这些交易日（YYYYMMDD / YYYY-MM-DD）的评分行；为空表示整条序列。
   *
   * 预计算会把整段训练窗口写进序列（股票数 × 交易日数），全量传回渲染进程可能要几十 MB、
   * 每次点击都传输会明显变慢，因此列表只按需取「当前评分基准日 + 近 N 日历史列」。
   */
  dates?: string[];
}

/**
 * 批量读取多只股票的「短线评分时间序列」
 *
 * 评分被当作个股的一条时间序列存储（一条序列含该股多个交易日的评分行），
 * 一次进程调用即可取回整个股票池的全部序列，避免逐只 / 逐日读写。
 * @param codes 6位股票代码数组
 * @param source K线数据源标识
 * @param options.rowVersion 评分行结构版本：只返回该版本的行
 * @returns { [股票代码]: { [交易日YYYYMMDD]: 评分行 } }，未命中的股票为 {}
 */
export async function GetShortTermScoreSeriesFromTushare(
  codes: string[],
  source?: string | number,
  options?: ScoreSeriesQueryOptions
): Promise<Record<string, Record<string, any>>> {
  try {
    if (!codes || !codes.length) {
      return {};
    }
    const result = await callTushare(
      'get_short_term_score_series_batch',
      { codes, source, version: options?.rowVersion, dates: options?.dates },
      { ignoreTrain: options?.ignoreTrain }
    );
    if (result && typeof result === 'object' && !result.error) {
      return result as Record<string, Record<string, any>>;
    }
    return {};
  } catch (error) {
    logError(error, 'GetShortTermScoreSeriesFromTushare', '读取短线评分序列失败');
    return {};
  }
}

/**
 * 批量写入多只股票的短线评分时间序列（按交易日合并，不影响其它交易日 / 其它股票）
 *
 * 写入失败会抛错（不再静默吞掉）：否则会出现「预计算提示完成、缓存里其实什么都没有」，
 * 之后每次点击短线评分都要重新取数计算。
 *
 * @param series { [股票代码]: { [交易日YYYYMMDD]: 评分行 } }
 * @param source K线数据源标识
 * @returns 实际写入的股票数
 */
export async function SaveShortTermScoreSeriesToTushare(
  series: Record<string, Record<string, any>>,
  source?: string | number
): Promise<number> {
  if (!series) {
    return 0;
  }
  const codes = Object.keys(series).filter((code) => Object.keys(series[code] || {}).length);
  if (!codes.length) {
    return 0;
  }
  // 按 JSON 体积分组（而不是按股票数）：控制单次参数体积，避免参数过大导致 python 启动失败
  const chunks = chunkScoreSeriesForWrite(series);

  let written = 0;
  for (const chunk of chunks) {
    const result = await callTushare('save_short_term_score_series_batch', { stocks: chunk, source });
    if (result && typeof result === 'object' && result.error) {
      throw new Error(`写入短线评分序列失败：${result.error}`);
    }
    written += Object.keys(chunk).length;
  }
  return written;
}

/**
 * 把评分序列按「JSON 体积 ≤ SHORT_SCORE_WRITE_MAX_CHARS」切分成多次写入的参数
 * （个股与板块评分序列共用，避免单次命令行参数过大导致 python 起不来）
 */
function chunkScoreSeriesForWrite(series: Record<string, Record<string, any>>): Record<string, Record<string, any>>[] {
  const chunks: Record<string, Record<string, any>>[] = [];
  Object.keys(series || {}).forEach((code) => {
    const days = series[code] || {};
    let part: Record<string, any> = {};
    let chars = 0;
    Object.keys(days).forEach((day) => {
      const size = JSON.stringify(days[day] || {}).length + 24; // 24 ≈ key/引号等固定开销
      if (chars > 0 && chars + size > SHORT_SCORE_WRITE_MAX_CHARS) {
        chunks.push({ [code]: part });
        part = {};
        chars = 0;
      }
      part[day] = days[day];
      chars += size;
    });
    if (chars > 0) {
      chunks.push({ [code]: part });
    }
  });
  return chunks;
}

/**
 * 检查多只股票的评分序列对指定交易日的覆盖情况（预计算增量补算用）
 * @param options.rowVersion 评分行结构版本：只统计该版本的行（与列表读取判定一致）
 * @returns { [交易日YYYYMMDD]: 该日仍缺失的股票数 }；失败返回 {}
 */
export async function GetShortTermScoreSeriesSummaryFromTushare(
  codes: string[],
  dates: string[],
  source?: string | number,
  options?: ScoreSeriesQueryOptions
): Promise<Record<string, number>> {
  try {
    if (!codes?.length || !dates?.length) {
      return {};
    }
    const result = await callTushare(
      'get_short_term_score_series_summary',
      { codes, dates, source, version: options?.rowVersion },
      { ignoreTrain: options?.ignoreTrain }
    );
    if (result && typeof result === 'object' && !result.error) {
      return result as Record<string, number>;
    }
    return {};
  } catch (error) {
    logError(error, 'GetShortTermScoreSeriesSummaryFromTushare', '读取短线评分序列覆盖情况失败');
    return {};
  }
}

/**
 * 批量删除多只股票评分序列中指定交易日的行（`dates` 为空表示清空整条序列）
 *
 * 用于「预计算训练评分」忽略缓存、整段窗口重算前先清掉窗口内的旧结果，
 * 避免残留行被覆盖判定当成「已覆盖」而跳过重算。
 * 这是缓存维护操作，按调用忽略训练过滤（否则窗口内晚于当前训练日的日期会被裁掉）。
 */
export async function ClearShortTermScoreSeriesFromTushare(
  codes: string[],
  dates: string[] | undefined,
  source?: string | number
): Promise<void> {
  try {
    if (!codes?.length) {
      return;
    }
    const dayKeys = (dates || []).map((d) => String(d).replace(/-/g, ''));
    for (let i = 0; i < codes.length; i += SHORT_SCORE_CACHE_CHUNK) {
      await callTushare(
        'clear_short_term_score_series_batch',
        { codes: codes.slice(i, i + SHORT_SCORE_CACHE_CHUNK), dates: dayKeys, source },
        { ignoreTrain: true }
      );
    }
  } catch (error) {
    logError(error, 'ClearShortTermScoreSeriesFromTushare', '清理短线评分序列失败');
  }
}

// ==================== 板块短线评分序列（按板块，存 meta.db/api_cache） ====================
// 与个股评分序列同样的存储语义，但 key 前缀独立（board_score_series_*），
// 板块评分行结构也不同，两边版本号各自独立、互不影响。

/**
 * 批量读取多个板块的「板块短线评分时间序列」
 * @param codes 板块代码数组（如 BK0428）
 * @param options.rowVersion 评分行结构版本：只返回该版本的行
 * @returns { [板块代码]: { [交易日YYYYMMDD]: 评分行 } }，未命中的板块为 {}
 */
export async function GetBoardScoreSeriesFromTushare(
  codes: string[],
  source?: string | number,
  options?: ScoreSeriesQueryOptions
): Promise<Record<string, Record<string, any>>> {
  try {
    if (!codes || !codes.length) {
      return {};
    }
    const result = await callTushare(
      'get_board_score_series_batch',
      { codes, source, version: options?.rowVersion, dates: options?.dates },
      { ignoreTrain: options?.ignoreTrain }
    );
    if (result && typeof result === 'object' && !result.error) {
      return result as Record<string, Record<string, any>>;
    }
    return {};
  } catch (error) {
    logError(error, 'GetBoardScoreSeriesFromTushare', '读取板块评分序列失败');
    return {};
  }
}

/**
 * 批量写入多个板块的板块短线评分时间序列（按交易日合并）
 *
 * 写入失败会抛错，避免「预计算提示完成、缓存里其实什么都没有」。
 * @returns 实际写入的板块数
 */
export async function SaveBoardScoreSeriesToTushare(
  series: Record<string, Record<string, any>>,
  source?: string | number
): Promise<number> {
  if (!series) {
    return 0;
  }
  const codes = Object.keys(series).filter((code) => Object.keys(series[code] || {}).length);
  if (!codes.length) {
    return 0;
  }
  const chunks = chunkScoreSeriesForWrite(series);
  let written = 0;
  for (const chunk of chunks) {
    const result = await callTushare('save_board_score_series_batch', { stocks: chunk, source });
    if (result && typeof result === 'object' && result.error) {
      throw new Error(`写入板块评分序列失败：${result.error}`);
    }
    written += Object.keys(chunk).length;
  }
  return written;
}

/**
 * 检查多个板块的评分序列对指定交易日的覆盖情况（预计算增量补算用）
 * @returns { [交易日YYYYMMDD]: 该日仍缺失的板块数 }
 */
export async function GetBoardScoreSeriesSummaryFromTushare(
  codes: string[],
  dates: string[],
  source?: string | number,
  options?: ScoreSeriesQueryOptions
): Promise<Record<string, number>> {
  try {
    if (!codes?.length || !dates?.length) {
      return {};
    }
    const result = await callTushare(
      'get_board_score_series_summary',
      { codes, dates, source, version: options?.rowVersion },
      { ignoreTrain: options?.ignoreTrain }
    );
    if (result && typeof result === 'object' && !result.error) {
      return result as Record<string, number>;
    }
    return {};
  } catch (error) {
    logError(error, 'GetBoardScoreSeriesSummaryFromTushare', '读取板块评分序列覆盖情况失败');
    return {};
  }
}

// ==================== 板块资金流向评分 ====================

export interface BoardMoneyFlowScoreDim {
  label: string;
  score: number;
  max: number;
}

export interface BoardMoneyFlowScoreResult {
  score: number;
  grade: string;
  advice: string;
  dims: {
    strength: BoardMoneyFlowScoreDim;
    divergence: BoardMoneyFlowScoreDim;
    trend: BoardMoneyFlowScoreDim;
    continuity: BoardMoneyFlowScoreDim;
    risk: BoardMoneyFlowScoreDim;
  };
  main_rate: number;
  main_20d: number;
  retail_20d: number;
  main_10d: number;
  main_5d: number;
  total_amount_20d: number;
}

export async function CalcBoardMoneyFlowScore(moneyFlow: Record<string, any>): Promise<BoardMoneyFlowScoreResult | null> {
  try {
    const result = await callTushare('calc_board_money_flow_score', { money_flow: moneyFlow });
    if (result.error) {
      console.error('[板块评分] 计算失败:', result.error);
      return null;
    }
    return result as BoardMoneyFlowScoreResult;
  } catch (error) {
    logError(error, 'CalcBoardMoneyFlowScore', '板块资金流向评分失败');
    return null;
  }
}

// ==================== 基本面数据 ====================

export async function GetFundamentalFromTushare(secid: string): Promise<any> {
  try {
    const code = secid.split('.').pop() || secid;
    const result = await callTushare('get_stock_fundamental', { code });
    
    if (result.error) {
      console.error('获取基本面数据失败:', result.error);
      return null;
    }
    
    return result;
  } catch (error) {
    logError(error, 'GetFundamentalFromTushare', '获取基本面数据失败');
    return null;
  }
}

// ==================== 财务数据 ====================

export async function GetFinanceDataFromTushare(secid: string): Promise<any> {
  try {
    const code = secid.split('.').pop() || secid;
    const result = await callTushare('get_stock_finance_data', { code });
    
    if (result.error) {
      console.error('获取财务数据失败:', result.error);
      return null;
    }
    
    return result;
  } catch (error) {
    logError(error, 'GetFinanceDataFromTushare', '获取财务数据失败');
    return null;
  }
}

// ==================== 强势股票 ====================

/**
 * 获取指定日期的强势股票（60日新高 或 涨停）
 * 优先读本地缓存，未命中则调用 Tushare 生成
 */
export async function GetStrongStocksFromTushare(date: string): Promise<any> {
  try {
    const queryDate = date.replace(/-/g, '');

    // 1. 先读本地缓存（QSList backup）
    try {
      const cached = await Helpers.Storage.ReadQSListBackup(queryDate);
      if (cached?.data?.stocks) {
        console.log(`[StrongStocks] 缓存命中: ${date}`);
        return cached.data;
      }
    } catch (e) {
      // 缓存不存在
    }

    // 2. 调用 Python 生成
    console.log(`[StrongStocks] 生成强势股票: ${date}`);
    const result = await callTushare('get_strong_stocks', { date: queryDate });

    if (result.error) {
      console.error('生成强势股票失败:', result.error);
      return { stocks: [], date: queryDate, count: 0 };
    }

    // 3. 写入本地缓存（QSList backup）
    try {
      await Helpers.Storage.WriteQSListBackup(queryDate, result);
      console.log(`[StrongStocks] 已缓存: ${date}, ${result.count} 只`);
    } catch (e) {
      console.error('缓存强势股票失败:', e);
    }

    return result;
  } catch (error) {
    logError(error, 'GetStrongStocksFromTushare', '获取强势股票失败');
    return { stocks: [], date: date.replace(/-/g, ''), count: 0 };
  }
}

/**
 * 精确重建指定交易日的强势股池（与东财强势股池同口径）
 *
 * 60日新高 ∪ 近 T 日涨停次数 ≥ minLimitTimes：
 * 涨停次数取自 limit_list_d 的 up_stat（"N/T"），需要 5000 积分；ST 不在涨跌停榜单里。
 * 结果由 python 侧写入 api_cache（key = strong_pool_{date}_{n}，历史数据 10 年 TTL）。
 *
 * @param options.ignoreTrain 忽略训练模式的日期截断（「重建历史」写库时用，与训练无关）
 */
export async function GetStrongPoolFromTushare(
  date: string,
  options?: { minLimitTimes?: number; force?: boolean; ignoreTrain?: boolean }
): Promise<{
  stocks: any[];
  date: string;
  count: number;
  multi_limit_count?: number;
  new_high_count?: number;
  min_limit_times?: number;
  /** limit_list_d=精确口径；limit_list=积分不足退化成「当日涨停」 */
  limit_source?: string;
  error?: string;
}> {
  const d = String(date || '').replace(/-/g, '');
  try {
    const result = await callTushare(
      'get_strong_pool',
      {
        date: d,
        min_limit_times: options?.minLimitTimes ?? 2,
        force: !!options?.force,
      },
      { ignoreTrain: !!options?.ignoreTrain }
    );
    if (result?.error) {
      console.error('[强势股池] Tushare 重建失败:', result.error);
      return { stocks: [], date: d, count: 0, error: String(result.error) };
    }
    return result;
  } catch (error) {
    logError(error, 'GetStrongPoolFromTushare', '重建强势股池失败');
    return { stocks: [], date: d, count: 0 };
  }
}

/** 独立观察名单中单只股票的半衰期权重与复盘标记 */
export interface StrongWatchlistMeta {
  /** 最近一次入池日是否为本次展示的基准交易日 */
  is_today: boolean;
  /** w = 0.5 ^ (Δt / 1.5)，Δt 按交易日计算 */
  weight: number;
  days_since_seen: number;
  last_seen_date: string;
  first_seen_date: string;
  snapshot_date: string;
  status: '当日强势' | '最近入池' | '观察中';
  source_table: string;
}

/** 观察名单合并行：保留强势股池 / 東财池原字段，另附 watchlist 元信息 */
export interface StrongWatchlistRecord {
  [key: string]: any;
  code: string;
  name: string;
  secid: string;
  watchlist: StrongWatchlistMeta;
}

export interface StrongWatchlistDayResult {
  trade_date: string;
  snapshot_date: string;
  source_key: string;
  summary: {
    n_records: number;
    n_today: number;
    n_watch: number;
    n_removed: number;
  };
  records: StrongWatchlistRecord[];
  warnings: string[];
}

export interface StrongWatchlistResponse {
  engine: string;
  version: string;
  half_life: number;
  remove_threshold: number;
  source_table: string;
  derived_db: string;
  min_limit_times: number;
  as_of_date: string | null;
  dates: string[];
  results: Record<string, StrongWatchlistDayResult>;
  warnings: string[];
  error?: string;
}

function emptyStrongWatchlistResponse(days: string[]): StrongWatchlistResponse {
  return {
    engine: 'strong_watchlist',
    version: '1.0',
    half_life: 1.5,
    remove_threshold: 0.05,
    source_table: 'derived_strong_watchlist',
    derived_db: '',
    min_limit_times: 2,
    as_of_date: null,
    dates: days,
    results: {},
    warnings: [],
  };
}

/**
 * 获取指定交易日的合并观察名单。
 * 后端维护独立派生表并按半衰期衰减，渲染层只消费结果，不把观察名单写回板块判定。
 */
export async function GetStrongWatchlistFromTushare(dates: string[]): Promise<StrongWatchlistResponse> {
  const days = dates.map((d) => String(d || '').replace(/-/g, '')).filter(Boolean).sort();
  const empty = emptyStrongWatchlistResponse(days);
  try {
    const result = await callTushare('get_strong_watchlist', { dates: days, min_limit_times: 2 });
    if (result?.error) {
      console.error('[观察名单] 派生表读取失败:', result.error);
      return { ...empty, error: String(result.error), warnings: result.warnings || [] };
    }
    return { ...empty, ...result, results: result?.results || {} } as StrongWatchlistResponse;
  } catch (error) {
    logError(error, 'GetStrongWatchlistFromTushare', '读取观察名单失败');
    return { ...empty, error: String(error) };
  }
}

/**
 * 板块效应启动判定：sector_engine 的输出 JSON，前端只消费、不重算任何判定。
 *
 * 依据《板块效应启动判定-最佳方案实现指令》：成分池只用当日快照、只对计数做
 * alpha=0.5 的 EMA、阈值全部为当日 110 行业横截面分位、资金项反向、
 * 分时特征不进质量分、严格 point-in-time。输出是滞后约 2 日的复盘标签与四态阶段，
 * 不含买点与收益预测。
 */
export interface BoardStageEffect {
  /** 当日快照成分数 / EMA 后的计数 / 单日增量 / 数量分位 */
  N_raw: number;
  N: number;
  dN: number;
  qN: number;
  /** EMA 口径下连续 N≥3 的天数 */
  run_len: number;
  /** 事件分解：只供复盘，不进主判定打分 */
  N_new: number;
  N_stay: number;
  N_exit: number;
  /** 行业全体近 20 日累计收益（百分点）及其当日分位 */
  r20: number;
  q_r20: number;
  /** 当日快照成分的真实日收益 / 广度 / 分歧 */
  basket_ret: number;
  basket_breadth: number;
  basket_disp: number;
  /** 涨停承接质量（按个股代码映射行业，不是按行业名连接） */
  zt_n: number;
  zb_n: number;
  zbl: number;
  q_zt: number;
  max_lb: number;
  multi_zt: number;
  fd_med: number;
  first_min: number;
  /** 封板质量分位：只在当日有涨停的行业之间计算，非活跃行业为 0.5 */
  q_zbl_in: number;
  q_fd_in: number;
  q_fmin_in: number;
  /** 主力资金：近 1 日 / 近 3 日净额（亿元）及反向使用的分位 */
  mf1: number;
  mf3: number;
  q_mf3: number;
}

export interface BoardStageRole {
  code: string;
  name: string;
  reason: string;
  limit_times?: number;
  zdf?: number;
  cje?: number;
  total_mv?: number | null;
  gain20?: number | null;
}

export interface BoardStageRoles {
  leader: BoardStageRole | null;
  middle: BoardStageRole | null;
  laggard: BoardStageRole | null;
}

/** 板块内角色：《板块内角色绑定-实现规格》第 3 节，三个角色强制互斥 */
export type StockRoleName = '龙头' | '中军' | '补涨';

/** 个股 6 位代码 -> 当日角色；只标注「该关注哪三只股票」，不产出买点或收益预测 */
export interface StockRoleBinding {
  role: StockRoleName;
  industry: string;
  trade_date: string;
  name: string;
  reason: string;
  /** 较上一交易日是否换人：角色平均连续 1.63 天，必须提示以免误认为是稳定标签 */
  changed: boolean;
  /** 中军 / 补涨任一候选为空时置 true */
  degraded: boolean;
  n_members: number;
  n_strong: number;
  /** 龙头：连板数 */
  limit_times?: number | null;
  /** 中军：总市值（万元） */
  total_mv?: number | null;
  /** 补涨：近 20 日前复权涨幅（%） */
  gain20?: number | null;
  zdf?: number | null;
}

/** 单个行业的角色产出元信息，对应规格第 2 节 flags */
export interface BoardRoleFlags {
  n_members: number;
  n_strong: number;
  degraded: boolean;
  mv_source: string | null;
  st_filtered: boolean;
  changed_vs_prev: { leader?: boolean; middle?: boolean; laggard?: boolean };
  /** 不满足门槛 / 日线不完整 / 互斥校验失败时不产出角色 */
  skipped?: string;
}

export interface BoardRoleSummary {
  n_industries: number;
  n_stocks: number;
  n_degraded: number;
}

/** 四态阶段（固定状态机，不随方案改变） */
export type BoardStageName = '冷' | '启动' | '延续' | '退潮';

export interface BoardStageItem {
  /** 判定基准交易日 YYYY-MM-DD */
  trade_date: string;
  /** 行业名（stock_basic.industry，与强势股池 hybk 同口径） */
  industry: string;
  /** 预热不足或外部数据缺失时为 false，此时 start 一律为 false */
  valid: boolean;
  /** 「启动」复盘标签，滞后约 2 日，不是买点 */
  start: boolean;
  stage: BoardStageName;
  is_review_label: boolean;
  effect: BoardStageEffect;
  /** 是否进入第一层板块效应候选池（观察分只在该池内部有区分度） */
  s2_candidate: boolean;
  /** 封板质量分 0~1，不含任何分时特征 */
  quality: number;
  /** 当日候选池 60 分位软阈值；无候选时为 null */
  quality_threshold: number | null;
  reason: string;
  warnings: string[];
  /** 首次分歧：实验观察标记，未单独验证，不进主判定 */
  first_divergence: boolean;
  first_divergence_experimental: boolean;
  roles: BoardStageRoles | null;
  /** 角色产出的门槛 / 降级 / 换人元信息；未产出角色时为 null 或带 skipped */
  role_flags: BoardRoleFlags | null;
}

export interface BoardStageResult {
  engine: string;
  version: string;
  trade_date: string;
  config: {
    ema_alpha: number;
    qN_min: number;
    qr20_max: number;
    run_len_min: number;
    quality_pct: number;
    cross_section_scope: string;
  };
  coverage: {
    industries: number;
    strong_pool_snapshot: boolean;
    limit_list: boolean;
    moneyflow: boolean;
    recommended_range: string[];
    warnings: string[];
  };
  summary: {
    n_records: number;
    n_start: number;
    n_effect: number;
    start_industries: string[];
    stage_counts: Record<string, number>;
  };
  /** 每个行业一行，共 110 行（有效交易日） */
  records: BoardStageItem[];
  /**
   * 个股 6 位代码 -> 行业，与判定内部用的 code2ind 完全同源。
   * 列表按它聚合「所属板块」列，才能保证启动行业一定能出现在列头与行里。
   */
  industry_by_code: Record<string, string>;
  /**
   * 个股 6 位代码 -> 当日板块内角色。
   * 与 roles 完全同源，列表按 6 位代码直接查表给每只股票打标签，渲染层不重算角色。
   */
  role_by_code: Record<string, StockRoleBinding>;
  role_summary: BoardRoleSummary;
  error?: string;
}

/** 取 T 日全部 110 行业的启动复盘标签与四态阶段 */
export async function GetBoardStageFromTushare(tradeDate: string): Promise<BoardStageResult> {
  const d = String(tradeDate || '').replace(/-/g, '');
  const empty: BoardStageResult = {
    engine: 'sector_engine',
    version: '1.0',
    trade_date: d,
    config: {
      ema_alpha: 0.5,
      qN_min: 0.8,
      qr20_max: 0.6,
      run_len_min: 3,
      quality_pct: 0.6,
      cross_section_scope: 'all',
    },
    coverage: {
      industries: 0,
      strong_pool_snapshot: false,
      limit_list: false,
      moneyflow: false,
      recommended_range: [],
      warnings: [],
    },
    summary: {
      n_records: 0,
      n_start: 0,
      n_effect: 0,
      start_industries: [],
      stage_counts: {},
    },
    records: [],
    industry_by_code: {},
    role_by_code: {},
    role_summary: { n_industries: 0, n_stocks: 0, n_degraded: 0 },
  };
  try {
    // 判定全部在只读的 sector_engine 里完成，渲染层不传池子、不重算阈值
    const result = await callTushare('get_board_stage', { trade_date: d, config: {} });
    if (result?.error) {
      console.error('[板块阶段] 判定失败:', result.error);
      return {
        ...empty,
        error: String(result.error),
        coverage: { ...empty.coverage, warnings: result.coverage?.warnings || [] },
      };
    }
    return { ...empty, ...result } as BoardStageResult;
  } catch (error) {
    logError(error, 'GetBoardStageFromTushare', '板块阶段判定失败');
    return { ...empty, error: String(error) };
  }
}

/** 情绪风向标候选（得分前 N，便于界面展示/复盘） */
export interface WindVaneCandidate {
  secid: string;
  code: string;
  name: string;
  score: number;
  limit_times?: number;
  zdf?: number;
}

/** 单日「市场情绪风向标」结果（由 python get_wind_vane 计算，只用 T 日收盘数据） */
export interface WindVaneResult {
  date: string;
  /** 正常 / 低可信度 / 无风向标 */
  level: string;
  secid?: string;
  code?: string;
  name?: string;
  score?: number;
  /** 情绪闸门原始读数：涨停/跌停/炸板家数、炸板率、最高连板 */
  gate?: {
    zt: number;
    dt: number;
    zb: number;
    zbl: number;
    height: number;
    min_limit_times?: number;
  };
  candidates?: WindVaneCandidate[];
  reason?: string;
  error?: string;
}

/**
 * 计算指定交易日的市场情绪风向标（重建强势股池时逐日调用）
 *
 * 口径：情绪闸门（涨停家数 / 炸板率 / 最高连板）→ 强势股池候选 →
 * 五维横截面分位打分（带动性 30 / 身位 25 / 抗分歧 20 / 共识 15 / 延续 10）。
 * 历史回填与训练模式无关，固定 ignoreTrain，落库后再按训练日读取。
 */
export async function GetWindVaneFromTushare(date: string, minLimitTimes = 2): Promise<WindVaneResult> {
  const d = String(date || '').replace(/-/g, '');
  try {
    const result = await callTushare(
      'get_wind_vane',
      { date: d, min_limit_times: minLimitTimes },
      { ignoreTrain: true }
    );
    if (!result || result.error) {
      return { date: d, level: '无风向标', reason: String(result?.error || '计算失败') };
    }
    return { ...result, date: String(result.date || d) };
  } catch (error) {
    logError(error, 'GetWindVaneFromTushare', '计算情绪风向标失败');
    return { date: d, level: '无风向标', reason: '计算失败' };
  }
}

/**
 * 批量生成指定时间段的每日强势股票（回测预生成用）
 * 返回按日期分组的对象
 */
export async function BatchGetStrongStocksFromTushare(startDate: string, endDate: string): Promise<Record<string, any>> {
  try {
    const start = startDate.replace(/-/g, '');
    const end = endDate.replace(/-/g, '');

    // 1. 逐日检查 QSList backup 缓存
    const allDates: string[] = [];
    let current = dayjs(startDate);
    const endDay = dayjs(endDate);
    while (!current.isAfter(endDay, 'day')) {
      allDates.push(current.format('YYYYMMDD'));
      current = current.add(1, 'day');
    }

    const cachedDates: Record<string, any> = {};
    const missingDates: string[] = [];

    for (const d of allDates) {
      try {
        const cached = await Helpers.Storage.ReadQSListBackup(d);
        if (cached?.data?.stocks) {
          cachedDates[d] = cached.data;
        } else {
          missingDates.push(d);
        }
      } catch (e) {
        missingDates.push(d);
      }
    }

    if (missingDates.length === 0) {
      console.log(`[StrongStocks] 批量缓存全部命中: ${startDate} ~ ${endDate}`);
      return cachedDates;
    }

    console.log(`[StrongStocks] 批量生成: ${startDate} ~ ${endDate}, 缺失 ${missingDates.length} 天`);
    const result = await callTushare('get_strong_stocks_batch', { start_date: start, end_date: end });

    if (result.error || !result.dates) {
      console.error('批量生成强势股票失败:', result.error);
      // 如果有部分缓存，返回部分缓存（降级）
      if (Object.keys(cachedDates).length > 0) {
        return cachedDates;
      }
      return {};
    }

    // 逐日写入 QSList backup 缓存
    const dates = Object.keys(result.dates);
    for (const d of dates) {
      try {
        await Helpers.Storage.WriteQSListBackup(d, result.dates[d]);
        cachedDates[d] = result.dates[d];
      } catch (e) {
        // 单条缓存失败继续
      }
    }

    console.log(`[StrongStocks] 批量完成: ${dates.length} 天`);
    return cachedDates;
  } catch (error) {
    logError(error, 'BatchGetStrongStocksFromTushare', '批量生成强势股票失败');
    return {};
  }
}

/**
 * 批量获取多个交易日的市场上涨占比数据
 * @param dates 交易日期数组 (YYYYMMDD)
 * @returns 按日期分组的市场情绪数据
 */
export async function GetUpRatioFromTushare(
  dates: string[],
  options?: { ignoreTrain?: boolean }
): Promise<Record<string, any>> {
  if (!dates || dates.length === 0) {
    return {};
  }

  try {
    const result = await callTushare('get_up_down_ratio_batch', { dates }, options);

    if (result.error || typeof result !== 'object') {
      console.error('批量获取涨跌比数据失败:', result.error || 'Invalid response');
      return {};
    }

    return result;
  } catch (error) {
    logError(error, 'GetUpDownRateFromTushare', '批量获取涨跌比数据失败');
    return {};
  }
}

/**
 * 获取按流通市值分档的市场成交活跃度统计（用于短线评分的量能横向对比）
 * @param date 交易日期 (YYYYMMDD 或 YYYY-MM-DD)，不传则默认最近交易日
 * @returns { date, tiers: { small/mid/large: { count, avg_amount, median_amount, avg_turnover } }, total_count }，失败返回 null
 */
export async function GetMarketActivityStatsFromTushare(date?: string): Promise<any> {
  try {
    const params: Record<string, any> = {};
    if (date) params.date = date;
    const result = await callTushare('get_market_activity_stats', params);
    if (result.error || typeof result !== 'object') {
      console.error('获取市值档成交统计失败:', result.error || 'Invalid response');
      return null;
    }
    return result;
  } catch (error) {
    logError(error, 'GetMarketActivityStatsFromTushare', '获取市值档成交统计失败');
    return null;
  }
}

/**
 * 批量获取多只个股的资金流向（一次 python 进程取回全部标的，训练周期预计算用）
 * @param codes 6位股票代码数组
 * @param days 返回最近 N 个交易日的资金流（不传则只返回当日）
 * @param options.ignoreTrain 忽略训练过滤（预计算整段训练窗口时按窗口末日取数）
 * @param options.tradeDate 截止交易日（ignoreTrain 时必传，否则默认取真实当天）
 * @returns { [股票代码]: 资金流向 }，失败返回 {}
 */
export async function BatchGetMoneyFlowFromTushare(
  codes: string[],
  days?: number,
  options?: { ignoreTrain?: boolean; tradeDate?: string }
): Promise<Record<string, any>> {
  try {
    if (!codes || codes.length === 0) {
      return {};
    }
    const params: Record<string, any> = { codes };
    if (days) {
      params.days = days;
    }
    if (options?.ignoreTrain && options?.tradeDate) {
      params.trade_date = options.tradeDate.replace(/-/g, '');
    }
    const result = await callTushare('get_money_flow_batch', params, { ignoreTrain: options?.ignoreTrain });
    if (result && typeof result === 'object' && !result.error) {
      return result as Record<string, any>;
    }
    return {};
  } catch (error) {
    logError(error, 'BatchGetMoneyFlowFromTushare', '批量获取资金流向失败');
    return {};
  }
}

/**
 * 批量获取多个交易日的市值档成交活跃度（一次 python 进程取回全部日期）
 * @param dates 交易日期数组（YYYYMMDD / YYYY-MM-DD）
 * @param options.ignoreTrain 忽略训练过滤（预计算整段训练窗口时用到）
 * @returns { [YYYYMMDD]: 市值档统计 }，失败返回 {}
 */
export async function GetMarketActivityStatsBatchFromTushare(
  dates: string[],
  options?: { ignoreTrain?: boolean }
): Promise<Record<string, any>> {
  try {
    if (!dates || dates.length === 0) {
      return {};
    }
    const result = await callTushare('get_market_activity_stats_batch', { dates }, options);
    if (result && typeof result === 'object' && !result.error) {
      return result as Record<string, any>;
    }
    return {};
  } catch (error) {
    logError(error, 'GetMarketActivityStatsBatchFromTushare', '批量获取市值档成交统计失败');
    return {};
  }
}
// ==================== 涨停股票评分 (LimitUpScorer) ====================

/**
 * LimitUpScorer 评分结果维度详情
 */
export interface LimitUpDimensionDetail {
  score: number;
  weight: number;
  weighted: number;
  detail: Record<string, any>;
}

/**
 * LimitUpScorer 单只股票评分结果
 */
export interface LimitUpScoreResult {
  secid: string;
  ts_code: string;
  trade_date: string;
  name: string;
  total_score: number;
  grade: string;
  recommendation: string;
  penalty: number;
  dimension_scores: {
    topic_heat?: LimitUpDimensionDetail;
    ma60_break?: LimitUpDimensionDetail;
    trend_stage?: LimitUpDimensionDetail;
    relative_strength?: LimitUpDimensionDetail;
    stock_character?: LimitUpDimensionDetail;
  };
  weights: Record<string, number>;
}

/**
 * 调用 LimitUpScorer 对单只涨停股票进行评分
 * @param secid 股票ID，如 "0.000001"
 * @param tradeDate 交易日期 (YYYY-MM-DD)
 * @returns 评分结果
 */
export async function ScoreLimitUpStock(secid: string, tradeDate: string): Promise<LimitUpScoreResult | null> {
  try {
    const result = await callTushare('score_limit_up_stock', {
      secid,
      trade_date: tradeDate.replace(/-/g, ''),
    });
    if (result.error) {
      console.error('涨停评分失败:', result.error);
      return null;
    }
    return result as LimitUpScoreResult;
  } catch (error) {
    logError(error, 'ScoreLimitUpStock', '涨停评分失败');
    return null;
  }
}

// ==================== 综合查询 ====================

export async function FromTushare(secid: string): Promise<any> {
  // 获取股票综合数据（趋势+详情）
  try {
    const [trendResult, detailResult] = await Promise.all([
      GetTrendFromTushare(secid),
      GetDetailFromTushare(secid),
    ]);
    
    if (!trendResult || !detailResult) {
      return null;
    }
    
    const result: any = {
      ...detailResult,
      trends: trendResult.trends,
    };

    if (!result.secid) {
      result.secid = secid;
    }

    return result;
  } catch (error) {
    logError(error, 'FromTushare', '获取股票综合数据失败');
    return null;
  }
}

// ==================== 选股模块配置类型 ====================

export interface IndustryFilterConfig {
  /** 资金流入计算天数，默认 5 */
  fund_flow_days?: number;
  /** 资金流入排名百分比(前30%)，默认 0.3 */
  fund_flow_rank_pct?: number;
  /** 最小5日涨幅(%)，默认 2.0 */
  min_return_5d?: number;
  /** 最小相对强弱，默认 1.1 */
  min_rs?: number;
  /** 是否要求均线多头排列，默认 true */
  require_ma_bull?: boolean;
}

export interface StockFilterConfig {
  /** 行业内选取龙头数量，默认 5 */
  leader_top_n?: number;
  /** 最小流通市值(亿)，默认 20 */
  min_circ_mv?: number;
  /** 最大流通市值(亿)，默认 800 */
  max_circ_mv?: number;
  /** 最小日均成交额(万)，默认 5000 */
  min_avg_amount?: number;
  /** 最小扣非净利润增速(%)，默认 -30 */
  min_profit_growth?: number;
  /** 距近期高点最大回撤(%)，默认 15 */
  max_decline_from_high?: number;
  /** 是否要求股价在年线上方，默认 false */
  require_above_ma250?: boolean;
}

export interface BuySignalConfig {
  /** 策略类型: breakout(突破)/callback(回调)/both，默认 breakout */
  strategy?: string;
  /** 突破时量比要求，默认 1.5 */
  breakout_volume_ratio?: number;
  /** 回调至哪条均线，默认 ma10 */
  callback_to_ma?: string;
  /** 最大回调深度(%)，默认 8 */
  max_callback_depth?: number;
}

// ==================== 主力建仓信号识别 ====================

/**
 * 对股票列表进行过滤
 *
 * 对传入的股票列表逐一检查：识别资金流向与价格走势的背离，找出主力在偷偷收集筹码、散户在恐慌割肉的标的
 * 核心公式：找"主力20日净流入 > 流通市值3% + 散户20日净流出 > 流通市值3% + 近5日有涨停或大涨 + 下跌时主力还在买"的股票。
 *
 * @param tradeDate 交易日期
 * @param stocks ts_code 数组，如 ["000001.SZ", "600000.SH"]
 * @param config 个股筛选配置
 * @returns { results: [{ts_code, passed, reason}], count, passed_count }
 */

/**
 * 主力建仓单只股票分析结果
 */
interface MainInStockResult {
  ts_code: string;
  name: string;
  score: number;
  grade: string;
  /** 基础过滤是否通过 */
  basic_passed: boolean;
  basic_reason: string;
  /** 建仓条件组通过情况 */
  condition_a: boolean; // 主力持续流入
  condition_b: boolean; // 散户持续流出
  condition_c: boolean; // 筹码向主力集中
  condition_d: boolean; // 价格位置合理
  condition_e: boolean; // 启动信号
  condition_f: boolean; // 洗盘特征
  condition_g: boolean; // 量价配合
  condition_h: boolean; // 散户行为验证
  /** 评分维度（优化版） */
  dim_main_depth: number;        // 主力建仓深度得分（20日，40分）
  dim_retail_panic: number;      // 散户割肉力度得分（20日，20分）
  dim_trend_verify: number;      // 近期趋势验证得分（10日，20分）
  dim_risk_warning: number;      // 短期风险预警得分（5日，20分，可为负）
  dim_bounce_quality: number;    // 低位反弹质量得分（10日，25分）
  /** 指标数据 */
  main_20d: number;        // 主力20日累计(元)
  retail_20d: number;      // 散户20日累计(元)
  main_10d: number;        // 主力10日累计(元)
  retail_10d: number;      // 散户10日累计(元)
  main_5d: number;         // 主力5日累计(元)
  retail_5d: number;       // 散户5日累计(元)
  circ_mv: number;         // 流通市值(元)
  current_price: number;   // 当前价
  max_5d_return: number;   // 近5日最大涨幅
  decline_main_in_days: number;  // 近10日下跌且主力流入日数
  cost_deviation: number;  // 成本偏离
  avg_price_10d: number;   // 近10日加权均价
  high_10d: number;        // 近10日最高价
  low_10d: number;         // 近10日最低价
  avg_amount_10d: number;  // 近10日日均成交额(元)
  max_decline_10d: number; // 近10日最大回撤
  chg_10d: number;         // 近10日涨幅(%)
  /** 买卖信号 */
  buy_signal: string | null;   // 'A' | 'B' | null
  buy_reason: string;          // 买入理由
  sell_signal: string | null;  // 'SELL' | null
  sell_reason: string;
  /** 操作建议 */
  advice_scene: string;     // 场景A-1/A-2/B-1/B-2/B-3/E/F/G-1/G-2/G-3/G-4
  advice_meaning: string;   // 含义说明
  advice_action: string;    // 操作建议
  stop_loss: number;        // 止损价
  target: number;           // 目标价
  position_advice: string;  // 仓位建议
  hold_period: string;      // 持有周期
  add_point: string;        // 加仓点
  breakout_confirm: string; // 突破确认
  /** 有效反弹检查 */
  bounce_valid: boolean;    // 是否有有效反弹
  bounce_reason: string;    // 反弹判断原因
  market_pattern: string;   // 形态识别：主升浪崩盘|反弹后回调|震荡筑底|下跌趋势|不明
  consolidation_score: number;  // 震荡筑底独立评分
  consolidation_metrics: Record<string, number>;  // 横盘指标：趋势强度/波动率/区间宽度
  is_pullback: boolean;     // 是否处于反弹后回调阶段
  /** 20日资金变盘：主力/散户20日累计线金叉死叉 */
  flow_cross_20d: string;      // '金叉' | '死叉' | ''（无交叉）
  flow_cross_20d_days: number; // 距今交易日数，0=当日，-1=无交叉
  flow_cross_20d_zone: string; // 交叉点位置：'之上' | '之下' | ''（无交叉）
}

export async function MainInFilterStocksFromTushare(
  _tradeDate: string,
  stocks: string[],
  config?: StockFilterConfig
): Promise<{ results: MainInStockResult[]; count: number; passed_count: number }> {
  try {
    const params: Record<string, any> = {
      trade_date: _tradeDate,
      stocks,
    };
    if (config?.max_decline_from_high) params.max_decline = config.max_decline_from_high;

    const result = await callTushare('main_in_filter', params);
    if (result.error) {
      console.error('[主力建仓] 服务端分析失败:', result.error);
      return { results: [], count: 0, passed_count: 0 };
    }
    return result as { results: MainInStockResult[]; count: number; passed_count: number };
  } catch (error) {
    logError(error, 'MainInFilterStocksFromTushare', '主力建仓分析失败');
    return { results: [], count: 0, passed_count: 0 };
  }
}

// ==================== 选股模块 - 步骤拆分接口 ====================

/**
 * 步骤1: 筛选值得投资的二级行业
 *
 * 基于趋势得分、资金流入、均线多头排列综合筛选，返回符合条件的行业列表。
 * 可独立调用，用于观察当前哪些行业处于强势状态。
 *
 * @param tradeDate 交易日期(YYYY-MM-DD 或 YYYYMMDD)
 * @param config 行业筛选配置
 * @returns { industries: [...], count: N, trade_date: "..." }
 */
export async function FilterIndustriesFromTushare(
  tradeDate: string,
  config?: IndustryFilterConfig,
  return_all?: boolean
): Promise<any> {
  try {
    const result = await callTushare('filter_industries', {
      trade_date: tradeDate.replace(/-/g, ''),
      ...config,
      return_all,
    });
    if (result.error) {
      console.error('行业筛选失败:', result.error);
      return { industries: [], count: 0 };
    }
    return result;
  } catch (error) {
    logError(error, 'FilterIndustriesFromTushare', '行业筛选失败');
    return { industries: [], count: 0 };
  }
}

/**
 * 步骤2: 识别某行业的龙头股票
 *
 * 对指定行业的所有成分股计算龙头得分（涨幅、资金流入、涨停次数、行业相关性），
 * 按得分降序返回前 N 只。可独立调用，用于观察某行业内的强势股。
 *
 * @param industryCode 行业指数代码，如 "801010.SI"（申万二级）
 * @param tradeDate 交易日期
 * @param topN 返回前 N 只龙头，默认 10
 * @returns { leaders: [...], count: N, industry_code: "..." }
 */
export async function GetIndustryLeadersFromTushare(
  industryCode: string,
  tradeDate: string,
  topN?: number
): Promise<any> {
  try {
    const result = await callTushare('get_industry_leaders', {
      industry_code: industryCode,
      trade_date: tradeDate.replace(/-/g, ''),
      top_n: topN || 10,
    });
    if (result.error) {
      console.error('行业龙头识别失败:', result.error);
      return { leaders: [], count: 0 };
    }
    return result;
  } catch (error) {
    logError(error, 'GetIndustryLeadersFromTushare', '行业龙头识别失败');
    return { leaders: [], count: 0 };
  }
}

/**
 * 步骤3: 对股票列表进行排雷过滤
 *
 * 对传入的股票列表逐一检查风险指标：流通市值、日均成交额、业绩增速、
 * 距高点回撤、年线位置。返回每只股票是否通过及未通过原因。
 * 可独立调用，用于对自选股或观察列表进行风险排查。
 *
 * @param tradeDate 交易日期
 * @param stocks ts_code 数组，如 ["000001.SZ", "600000.SH"]
 * @param config 个股筛选配置
 * @returns { results: [{ts_code, passed, reason}], count, passed_count }
 */
export async function RiskFilterStocksFromTushare(
  tradeDate: string,
  stocks: string[],
  config?: StockFilterConfig
): Promise<any> {
  try {
    const result = await callTushare('risk_filter_stocks', {
      trade_date: tradeDate.replace(/-/g, ''),
      stocks,
      ...config,
    });
    if (result.error) {
      console.error('排雷过滤失败:', result.error);
      return { results: [], count: 0, passed_count: 0 };
    }
    return result;
  } catch (error) {
    logError(error, 'RiskFilterStocksFromTushare', '排雷过滤失败');
    return { results: [], count: 0, passed_count: 0 };
  }
}

/**
 * 步骤4: 对股票列表检查买入信号
 *
 * 对传入的股票列表检查突破信号（放量突破近期高点）或回调信号（回调至均线附近）。
 * 返回每只股票是否有信号、信号类型及信号详情。
 * 可独立调用，用于对候选股票进行择时判断。
 *
 * @param tradeDate 交易日期
 * @param stocks ts_code 数组
 * @param config 买入信号配置
 * @returns { results: [{ts_code, has_signal, signal_type, signal_detail}], count, signal_count }
 */
export async function CheckBuySignalsFromTushare(
  tradeDate: string,
  stocks: string[],
  config?: BuySignalConfig
): Promise<any> {
  try {
    const result = await callTushare('check_buy_signals', {
      trade_date: tradeDate.replace(/-/g, ''),
      stocks,
      ...config,
    });
    if (result.error) {
      console.error('买入信号检查失败:', result.error);
      return { results: [], count: 0, signal_count: 0 };
    }
    return result;
  } catch (error) {
    logError(error, 'CheckBuySignalsFromTushare', '买入信号检查失败');
    return { results: [], count: 0, signal_count: 0 };
  }
}

/**
 * 完整选股流程: 行业筛选 -> 龙头识别 -> 排雷过滤 -> 择时信号
 *
 * 一键执行全部步骤，返回带 final_score 的最终候选列表。
 * 适合每日收盘后自动执行或手动一键选股。
 *
 * @param tradeDate 交易日期
 * @param industryConfig 行业筛选配置
 * @param stockConfig 个股筛选配置
 * @param buyConfig 买入信号配置
 * @param topIndustries 选取前 N 个行业，默认 5
 * @param topStocksPerIndustry 每个行业选取前 N 只，默认 3
 * @returns { results: [...], count: N, trade_date: "..." }
 */
export async function SelectStocksFromTushare(
  tradeDate: string,
  industryConfig?: IndustryFilterConfig,
  stockConfig?: StockFilterConfig,
  buyConfig?: BuySignalConfig,
  topIndustries?: number,
  topStocksPerIndustry?: number
): Promise<any> {
  try {
    const result = await callTushare('select_stocks', {
      trade_date: tradeDate.replace(/-/g, ''),
      industry_config: industryConfig || {},
      stock_config: stockConfig || {},
      buy_config: buyConfig || {},
      top_industries: topIndustries || 5,
      top_stocks_per_industry: topStocksPerIndustry || 3,
    });
    if (result.error) {
      console.error('选股失败:', result.error);
      return { results: [], count: 0 };
    }
    return result;
  } catch (error) {
    logError(error, 'SelectStocksFromTushare', '选股失败');
    return { results: [], count: 0 };
  }
}


// ==================== 申万行业成分股 ====================

/**
 * 获取申万二级行业成分股（支持 801010.SI 格式）
 * @param secid 申万行业代码，如 "801010.SI" 或 "90.801010"
 * @param date 查询日期(YYYYMMDD)，不传则默认最近交易日
 * @returns 兼容 GetBankuaiStocksFromTushare 的返回格式
 */
export async function GetIndustryStocksFromTushare(secid: string, date?: string): Promise<any> {
  try {
    const params: Record<string, any> = { secid };
    if (date) params.date = date;

    const result = await callTushare('get_industry_stocks', params);

    if (result.error) {
      console.error('获取申万行业成分股失败:', result.error);
      return { total: 0, stocks: [] };
    }

    return result;
  } catch (error) {
    logError(error, 'GetIndustryStocksFromTushare', '获取申万行业成分股失败');
    return { total: 0, stocks: [] };
  }
}

export interface BoardStrengthQueryItem {
  secid: string;
  code: string;
  name: string;
}

/** 板块强势度评分单次 IPC 的兜底超时（防止 python 常驻进程无响应时界面一直转圈） */
const SCORE_BOARD_STRENGTH_TIMEOUT_MS = 600000;

/**
 * 板块日K强势度评分 v1.1（BKList「交易模式」结果列表）
 *
 * 一次 IPC 完成：本地 qfq 成份股日线读取 + dc_member 成份股映射 + 全A等权基准中性化 + 双轨打分。
 * as_of 传训练日（不传时 python 侧用 --as-of-date 兜底），保证训练模式不读未来数据。
 */
export async function ScoreBoardStrengthFromTushare(
  boards: BoardStrengthQueryItem[],
  asOf?: string,
  window = 20
): Promise<{
  rows: any[];
  as_of: string;
  window: number;
  scored: number;
  skipped?: { secid: string; name: string; reason: string }[];
  error?: string;
}> {
  const params: Record<string, any> = { boards, window };
  if (asOf) {
    params.as_of = asOf;
  }
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`板块强势度评分超时（${SCORE_BOARD_STRENGTH_TIMEOUT_MS / 1000}s）`)),
      SCORE_BOARD_STRENGTH_TIMEOUT_MS
    );
  });
  try {
    const result = await Promise.race([callTushare('score_board_strength', params), timeout]);
    console.log(`[score_board_strength] IPC 完成，耗时 ${Date.now() - startedAt}ms`);
    return result;
  } catch (e) {
    console.error(`[score_board_strength] IPC 失败，耗时 ${Date.now() - startedAt}ms`, e);
    throw e;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
