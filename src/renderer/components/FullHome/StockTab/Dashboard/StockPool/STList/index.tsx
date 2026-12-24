import React, { useEffect } from 'react';
import {
  Button,
  List,
  Row,
  Col,
  Radio,
  Select,
  Checkbox,
  InputNumber,
  Input,
  Pagination,
  Modal,
  message,
  Dropdown,
  Tooltip,
  Tag,
  DatePicker,
  Progress,
} from 'antd';
import styles from '../index.scss';
import BoardStageMark from '../BoardStageMark';
import StockRoleTag, { BoardRoleChips, StrongStockTag } from '../StockRoleTag';
import * as Services from '@/services';
import * as CONST from '@/constants';
import * as Utils from '@/utils';
import * as Helpers from '@/helpers';
import * as TrainFilter from '@/utils/trainFilter';
import { useState } from 'react';
import { Stock } from '@/types/stock';
import { useRequest } from 'ahooks';
import { useCallback } from 'react';
import {
  GetIndustryStocksFromTushare,
  GetIndustryLeadersFromTushare,
  RiskFilterStocksFromTushare,
  CheckBuySignalsFromTushare,
  MainInFilterStocksFromTushare,
  BoardStageItem,
  StrongWatchlistMeta,
  StockRoleBinding,
} from '@/services/tushare';
import { useWorkDayTimeToDo } from '@/utils/hooks';
import { BKType, KFilterType, KFilterTypeNames, KLineType } from '@/utils/enums';
import classNames from 'classnames';
import { batch, useDispatch, useSelector } from 'react-redux';
import { StoreState } from '@/reducers/types';
import {
  CaretDownOutlined,
  CaretRightOutlined,
  CaretUpOutlined,
  FilterOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  StarFilled,
  StarOutlined,
  StepForwardOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import {
  computeShortTermScoreRows,
  computeTodayScoreRows,
  loadScoreSeries,
  resolveRecentTradingDays,
  SHORT_SCORE_SOURCE,
  ShortTermScoreItem,
  ShortTermScoreRow,
  ShortTermScoreSeries,
} from '@/helpers/shortTermScoreList';
import type { PreopenNote } from '@/helpers/trainPreopen';
import { precomputeShortTermScores } from '@/helpers/shortTermScorePrecompute';
import {
  computeBoardStrengthScores,
  BoardStrengthScore,
  BoardStrengthSummary,
} from '@/helpers/boardStrengthScore';
import {
  DEFAULT_SHORT_SCORE_SIGNAL_PARAMS,
  evaluateShortScoreSignal,
  ShortScoreBacktestParams,
  ShortScoreSignal,
} from '@/helpers/shortTermScoreBacktest';
import {
  compareKlineShape,
  KLINE_SHAPE_FILTER_OPTIONS,
  KLINE_SHAPE_SORT_KEY,
  normalizeKlineShape,
} from '@/helpers/klineShape';
import { RSI_SHAPE_FILTER_OPTIONS, normalizeRsiShape } from '@/helpers/rsiShape';
import { MA_BAND_OPTIONS, MaBand, parseMaBand } from '@/helpers/maBand';
import { filterThemeBoards } from '@/helpers/boardFilter';
import { saveTrainDayAction, setTrainTimeAction } from '@/actions/train';
import { toggleStockFavoriteAction } from '@/actions/setting';
import { FavoriteKeyOfMode, FavoriteTagsKeyOfMode } from '@/helpers/setting';
import { fillPendingBuyTradesAction } from '@/actions/stock';
import ScoreStockPanel from './ScoreStockPanel';

/** 收藏标签映射为空时的固定引用：避免 selector 每次返回新对象导致多余重渲染 */
const EMPTY_FAVORITE_TAGS: Record<string, string[]> = {};

/** 观察名单状态标记：当日强势、最近入池或仍在半衰期权重内的成员 */
const WatchlistTag: React.FC<{ meta?: StrongWatchlistMeta }> = ({ meta }) => {
  if (!meta) return null;
  const label = meta.status === '观察中' ? `观察 ${meta.days_since_seen}日` : meta.status;
  return (
    <Tooltip
      title={`观察名单：${meta.status}；权重 ${meta.weight.toFixed(3)}；Δt=${meta.days_since_seen} 个交易日；最近入池 ${meta.last_seen_date}；首次入池 ${meta.first_seen_date}；半衰期 1.5 日，权重低于 0.05 移出`}
    >
      <Tag
        color={meta.is_today ? 'red' : 'blue'}
        style={{ marginRight: 4, transform: 'scale(0.85)' }}
      >
        {label}
      </Tag>
    </Tooltip>
  );
};

/**
 * 收藏股的自定义标签：交易模式结果列表中单独成列展示
 *
 * 标签在右侧单股面板里打（只有已收藏的股票能打），列表行只做只读展示：
 * 最多显示 2 枚，其余折成 +N，悬停看全部标签。
 */
const FavoriteTagsTag: React.FC<{ tags?: string[] }> = ({ tags }) => {
  const list = Array.isArray(tags) ? tags.filter(Boolean) : [];
  if (!list.length) {
    return null;
  }
  const shown = list.slice(0, 2);
  return (
    <span
      title={list.join('、')}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 2,
        flex: '0 0 auto',
        minWidth: 0,
        overflow: 'hidden',
      }}
    >
      {shown.map((t) => (
        <Tag
          key={t}
          style={{ margin: 0, padding: '0 3px', fontSize: 10, lineHeight: '14px' }}
          onClick={(e) => e.stopPropagation()}
        >
          {t}
        </Tag>
      ))}
      {list.length > shown.length ? (
        <span style={{ fontSize: 10, color: 'var(--secondary-text-color)' }}>+{list.length - shown.length}</span>
      ) : null}
    </span>
  );
};

/**
 * 评分序列至少加载的交易日数量
 *
 * 列表不再渲染「近 N 日评分」历史列，这些评分只用于「N 天前的近 M 日」过滤窗口与「新出现」标记，
 * 所以这里只是加载天数下限（过滤窗口更宽时按窗口天数补，见 shortScoreHistoryDays）。
 */
const SHORT_SCORE_HISTORY_DAYS = 15;

/**
 * 执行「短线评分 / 预计算训练评分」时顺带补全的历史评分天数
 *
 * 点一次评分就把最近 20 个交易日的评分补齐（写回评分序列），过滤窗口用到的天数不再缺分；
 * 过滤窗口更宽时按窗口天数补（见 shortScoreHistoryDays）。
 */
const SHORT_SCORE_BACKFILL_DAYS = 20;

/** 均线过滤可选的均线周期（下拉多选；勾选多条时要求收盘价站上每一条） */
const MA_FILTER_OPTIONS = [5, 10, 20, 40, 60, 120];

/**
 * 训练模式「时间推进」的时间轴（09:25 ~ 11:30、13:00 ~ 15:00，每格一分钟）
 *
 * 与详情页 TrainBar 的分时推进共用同一份（见 utils/trainFilter），避免两边边界/步长不一致；
 * 「时间推进」按训练日内的时间走动，而不是按分时根数：倍速只影响真实耗时。
 */
const TRAIN_TIME_LIST = TrainFilter.TRAIN_TIME_LIST;
/** 时间轴默认位置：开盘第一分钟（09:25 集合竞价可手动回退查看） */
const TRAIN_TIME_DEFAULT_IDX = TrainFilter.TRAIN_TIME_DEFAULT_INDEX;
/** 时间推进倍速（1 = 按真实时间推进：1 个交易分钟 = 1 分钟真实时间） */
const TRAIN_TIME_SPEEDS = [1, 2, 5, 10, 20, 40, 60];
/** 一个交易分钟对应的真实毫秒 */
const TRAIN_MINUTE_MS = 60 * 1000;

/**
 * 「选择概念板块」下拉里的伪选项：只看题材
 *
 * 不是真实板块：选中后展开成「当前概念板块列表里所有题材板块」（规则见 helpers/boardFilter），
 * 股票列表 = 这些题材板块成分股去重合并的结果。
 * 伪选项本身不参与取数、不记入「股票→所属板块」映射，所以个股的板块维度评分仍落在真实板块上。
 */
const THEME_ONLY_SECID = '__THEME_ONLY__';

/**
 * 「选择概念板块」下拉里的伪选项：只看概念
 *
 * 只保留板块名称以「概念」结尾的板块（如「锂电池概念」「华为概念」），其余处理同上。
 */
const CONCEPT_ONLY_SECID = '__CONCEPT_ONLY__';

/**
 * 「选择概念板块」下拉里的伪选项：只看风格
 *
 * 只保留板块名称以「风格」结尾的板块，其余处理同上。
 */
const STYLE_ONLY_SECID = '__STYLE_ONLY__';

/** 是否为下拉里的伪选项（只看题材 / 只看概念 / 只看风格）：它们都要先展开成真实板块再取数 */
const isPseudoBoardSecid = (secid: string): boolean =>
  secid === THEME_ONLY_SECID || secid === CONCEPT_ONLY_SECID || secid === STYLE_ONLY_SECID;

/**
 * 「选择板块」下拉里的虚拟板块：强势股池
 *
 * 不是真实板块，也不会展开成一批板块：股票列表直接取「强势股池」
 * （60日新高 或 近期多次涨停，见 Helpers.Stock.LoadStrongPoolStocks）。
 * 因此它不参与板块成分股取数，也不进「股票→所属板块」映射（板块维度评分仍落在真实板块上）。
 */
const STRONG_POOL_SECID = '__STRONG_POOL__';

/** 自定义标签筛选：「无标签」伪值（与真实标签不冲突） */
const TAG_FILTER_NONE = '__no_custom_tag__';

/** 6 位代码 → 东财 secid（分时推送 / 缓存 key 通用） */
const codeToTrendSecid = (code: string): string => `${code.startsWith('6') ? '1' : '0'}.${code}`;

/** K线日期归一化为 YYYY-MM-DD（兼容 20261211 / 2026-12-11 / 2026/12/11） */
const normalizeKlineDay = (v: any): string => {
  const s = String(v || '').trim();
  if (/^\d{8}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  return s.slice(0, 10).replace(/\//g, '-');
};

/** 虚拟板块（强势股池）：直接取池子，不做板块成分股请求 */
const isStrongPoolSecid = (secid: string): boolean => secid === STRONG_POOL_SECID;

/**
 * 「选择板块」下拉里的虚拟板块：涨停股票
 *
 * 与「涨停股票」tab（ZTList）同源，直接取东财涨停池 getTopicZTPool。
 */
const ZT_POOL_SECID = '__ZT_POOL__';

/** 与 ZTList 相同的东财涨停池接口，一次取足够多的记录，避免虚拟板块只显示第一页 */
const ZT_POOL_PAGE_SIZE = 500;

const isZTPoolSecid = (secid: string): boolean => secid === ZT_POOL_SECID;

/** 虚拟板块（强势股 / 涨停股票）：都不属于真实板块指数，不做板块成分股请求 */
const isVirtualPoolSecid = (secid: string): boolean => isStrongPoolSecid(secid) || isZTPoolSecid(secid);

/**
 * 强势股池行 → 列表行
 *
 * 股票列表会直接 `.toFixed` 这些字段（zx / zdd / zdf / lt / hsl），所以必须给数字，
 * 池子里没有的（成交额、量比等）一律补 0，避免渲染时报错。
 * `lt` 的口径与 DetailItem 一致：流通市值（亿元）。
 */
const strongPoolToDetail = (s: Helpers.Stock.StrongPoolStock): Stock.DetailItem => {
  const zx = Number(s.zx) || 0;
  const zdf = Number(s.zdf) || 0;
  // 观察名单是展示派生信息，保留到列表行，不回写板块效应判定。
  const watchlist = (s as any).watchlist as StrongWatchlistMeta | undefined;
  // 涨跌额由涨跌幅反推（池子不直接给昨收）
  const preClose = zdf === -100 ? 0 : zx / (1 + zdf / 100);
  return {
    secid: s.secid,
    code: s.code,
    name: s.name,
    market: Number(String(s.secid).split('.')[0]) || 0,
    bk: '',
    zx,
    zdf,
    zdd: zx - preClose,
    hsl: Number(s.hsl) || 0,
    // 池子里的流通市值已经是亿元（与 DetailItem.lt 同口径）
    lt: Number(s.ltsz) || 0,
    sz: 0,
    cje: 0,
    cjl: 0,
    lb: 0,
    hybk: s.hybk ? { code: '', name: s.hybk } : undefined,
    ...(watchlist ? { watchlist } : {}),
  } as unknown as Stock.DetailItem;
};

/**
 * 涨停池行（ZTList 同源）→ 列表行
 *
 * ZTItem 的价格是 ×1000 的整数、市值是元；DetailItem 要求现价是元、市值单位是亿元。
 */
const ztPoolToDetail = (s: Stock.ZTItem): Stock.DetailItem => {
  const zx = Number(s.zx) / 1000 || 0;
  const zdf = Number(s.zdf) || 0;
  const preClose = zdf === -100 ? 0 : zx / (1 + zdf / 100);
  return {
    // 保留涨停池派生信息，列表/评分可按需读取；下面统一覆盖 DetailItem 通用字段
    ...(s as any),
    secid: s.secid,
    code: s.code,
    name: s.name,
    market: Number(s.market) || 0,
    bk: '',
    zx,
    zdf,
    zdd: zx - preClose,
    hsl: Number(s.hsl) || 0,
    lt: Number(s.ltsz) / 100000000 || 0,
    sz: Number(s.zsz) / 100000000 || 0,
    cje: 0,
    cjl: 0,
    lb: 0,
    hybk: s.hybk ? { code: '', name: s.hybk } : undefined,
  } as unknown as Stock.DetailItem;
};

const kFilterOptions = [
  { label: KFilterTypeNames[KFilterType.ZJZT], value: KFilterType.ZJZT },
  { label: KFilterTypeNames[KFilterType.FLYX], value: KFilterType.FLYX },
  { label: KFilterTypeNames[KFilterType.XYJC], value: KFilterType.XYJC },
  { label: KFilterTypeNames[KFilterType.TPHP], value: KFilterType.TPHP },
  { label: KFilterTypeNames[KFilterType.FQFB], value: KFilterType.FQFB },
  { label: KFilterTypeNames[KFilterType.FYZS], value: KFilterType.FYZS },
];

/**
 * 是否为「科创板 / 北交所」标的（按 6 位代码判断）
 * - 科创板：688xxx / 689xxx（沪市）
 * - 北交所：43xxxx / 83xxxx / 87xxxx / 88xxxx / 920xxx
 */
const isStarOrBseCode = (code: string): boolean => {
  const c = String(code || '').trim();
  if (!c) {
    return false;
  }
  return (
    c.startsWith('688') ||
    c.startsWith('689') ||
    c.startsWith('43') ||
    c.startsWith('83') ||
    c.startsWith('87') ||
    c.startsWith('88') ||
    c.startsWith('920')
  );
};

/** 从列表行里取 6 位股票代码（列表行可能是 code / ts_code / secid 三种形态） */
const codeOfListItem = (item: any): string => {
  if (!item) {
    return '';
  }
  if (item.code) {
    return String(item.code).split('.')[0];
  }
  if (item.ts_code) {
    return String(item.ts_code).split('.')[0];
  }
  if (item.secid) {
    return String(item.secid).split('.').pop() || '';
  }
  return '';
};

/** 取列表行的名称：各展示模式的字段可能叫 name / stockName */
const nameOfListItem = (item: any): string => {
  if (!item) {
    return '';
  }
  return String(item.name ?? item.stockName ?? '');
};

/** 「情绪风向标」标记：列表行名前面用一个金色小标签，悬停看当日闸门与得分 */
const WindVaneTag: React.FC<{ vane: Helpers.Stock.WindVaneResult }> = ({ vane }) => (
  <span
    title={
      `${vane.date} 情绪风向标 · ${vane.level}` +
      (typeof vane.score === 'number' ? ` · 得分 ${vane.score.toFixed(3)}` : '') +
      (vane.gate
        ? ` ｜ 涨停 ${vane.gate.zt} 家 / 炸板 ${vane.gate.zb} 家（${(vane.gate.zbl * 100).toFixed(1)}%）/ 最高 ${
            vane.gate.height
          } 板`
        : '')
    }
    style={{
      display: 'inline-block',
      flex: '0 0 auto',
      padding: '0 3px',
      marginRight: 3,
      borderRadius: 3,
      border: '1px solid #ffe7ba',
      background: '#fff7e6',
      color: '#ad6800',
      fontSize: 10,
      lineHeight: '14px',
      whiteSpace: 'nowrap',
      verticalAlign: 'middle',
    }}
  >
    风向标
  </span>
);

/** 每只股票「所属板块」只用前 3 个：列展示、表头统计、筛选统一这个口径（东财 slist 兜底时） */
const BOARD_COLUMN_LIMIT = 3;

/** 结果列表「强势度」列的排序键（与 generic 数值排序分开处理：空值始终沉底） */
const STRENGTH_SORT_KEY = 'strength';

/** 强势度等级配色（作用于绝对分等级，不作用于相对分） */
const STRENGTH_GRADE_COLOR: Record<string, string> = {
  A: '#52c41a', B: '#1890ff', C: '#faad14', D: '#8c8c8c', E: '#8c8c8c',
};

/** 「强势度」列悬停详情：分项、修正项、窗口、排除原因 */
function strengthTooltip(
  detail: BoardStrengthScore | null,
  summary: BoardStrengthSummary | null,
  loading: boolean
): string {
  if (!detail) return loading ? '板块成份股强势度计算中…' : '未计算：点「交易模式」按当前 fdays 窗口重算';
  const f = (v: number | null | undefined) => (v == null ? '--' : v.toFixed(1));
  const lines = [
    `相对分 ${f(detail.scoreRel)}（板块内横截面，排序用）｜绝对分 ${f(detail.scoreAbs)}｜等级 ${detail.grade}`,
    `窗口 ${detail.window} 个交易日（n=fdays，截至 ${summary?.asOf || '--'}），有效交易日 ${detail.validDays}/${detail.window}`,
    `分项：阳线主动性 ${f(detail.s1)}｜攻击持续性 ${f(detail.s2)}｜跳空缺口 ${f(detail.s3)}｜趋势斜率 ${f(detail.s4)}`,
    `突破加分 +${detail.bonus.toFixed(1)}｜位置/形态惩罚 -${detail.penalty.toFixed(1)}`,
    `区间涨幅 ${((detail.cumRet ?? 0) * 100).toFixed(1)}%｜趋势斜率收益 ${(detail.trendRet * 100).toFixed(1)}%｜R² ${detail.r2.toFixed(2)}`,
  ];
  if (detail.rank) lines.push(`板块内排名 ${detail.rank}/${summary?.n || 0}`);
  if (detail.excludedReason) lines.push(`未参与评分：${detail.excludedReason}`);
  if (detail.flags.length) lines.push(`标记：${detail.flags.join('、')}`);
  return lines.join('\n');
}

/**
 * 短线评分界面开关：评分本身已不再使用，界面上与之相关的控件先隐藏、实现全部保留，
 * 后续要恢复只改这一个开关即可。保留的是「当日形态」（K线形态 + RSI 识别）与交易观察
 * 所需的市值 / 板块阶段 / 板块内角色 / 观察权重。
 * 显式标注 boolean，避免 TS 把字面量折叠后把后面的分支判为不可达。
 */
const SHOW_SHORT_SCORE_UI: boolean = false;

/**
 * 表头板块筛选项的值前缀：行业口径用 `IND:行业名`，东财 slist 口径用 `BKxxxx`
 *
 * 两者刻意不共用前缀：短线评分结果有板块阶段判定数据后，筛选项会切成与判定同源的
 * 110 行业口径；用户上一次可能还留着 BK 代码的勾选，混在一起不会互相误命中。
 */
const INDUSTRY_BOARD_PREFIX = 'IND:';

/**
 * 列表「信号」列使用的策略参数
 *
 * 与离线脚本 backtest_short_score_jump.py 的默认口径保持一致：自低点抬升（近 10 日低点抬升 ≥20 分、
 * 地板 45 分、抬升起点 ≤40 分）、卖出 Δ≤-15、自高点回撤 ≥10 分止盈。
 * 买入同时认「单日跳升」（Δ≥20 分、评分≥启动地板 45、突变前 3 日 ≤40）：单日就大幅跳升的启动日
 * 累计抬升可能还没到 20，只认累计抬升会晚一天才出信号（见 evaluateShortScoreSignal）。
 */
const SHORT_SCORE_SIGNAL_PARAMS: ShortScoreBacktestParams = {
  ...DEFAULT_SHORT_SCORE_SIGNAL_PARAMS,
  // 与离线脚本默认参数对齐：riseMinScore 45 / lowBaseMax 40（脚本 --rise-min-score 45 / --low-base-max 40）
  riseMinScore: 45,
  lowBaseMax: 40,
};
/** 「所属板块」批量取数并发数（东财 slist 是逐只接口，控制并发避免被限流） */
const BANKUAI_FETCH_CONCURRENCY = 4;
/** 所属板块取数为空（多为并发被限流）时的重试次数 */
const BANKUAI_FETCH_RETRY = 2;
/** 所属板块重试间隔（毫秒） */
const BANKUAI_FETCH_RETRY_DELAY = 1500;
/** 所属板块重试用尽后的冷却时间（毫秒）：冷却期过了列表刷新才会再排一次，避免反复刷接口 */
const BANKUAI_FETCH_COOLDOWN = 5 * 60 * 1000;

/**
 * 所属板块内存缓存：6 位代码 -> 东财「所属板块」列表
 *
 * 接口本身有 7 天本地缓存（见 Services.Stock.GetStockBankuaisFromEastmoney），
 * 这里再挡一层，避免来回切列表/重新评分时反复发请求与反复读 IPC 缓存。
 */
const bankuaiMemoryCache = new Map<string, Stock.BanKuai[]>();

/**
 * 取一条列表行的「流通市值」（单位：亿元），用于市值区间筛选
 *
 * 两类行的口径不同：
 * - 短线评分行：circ_mv 是评分接口给的「元」；
 * - 板块成分股行：lt 按项目既有约定就是「亿元」（表格里的市值列也按亿展示）。
 * 兜底：数值 > 100 万时视为「元」自动换算成亿（东财/akshare 源会直接给元）。
 *
 * @returns 亿元；取不到市值时返回 undefined（调用方放行，避免整表被筛空）
 */
const marketCapYiOf = (item: any): number | undefined => {
  const circMv = Number(item?.circ_mv);
  if (Number.isFinite(circMv) && circMv > 0) {
    return circMv > 1e6 ? circMv / 1e8 : circMv;
  }
  const mv = Number(item?.lt ?? item?.sz);
  if (!Number.isFinite(mv) || mv <= 0) {
    return undefined;
  }
  return mv > 1e6 ? mv / 1e8 : mv;
};

/** 是否落在市值区间内（亿元）：没有市值数据的行放行，避免数据缺失时整表消失 */
const inMarketCapRange = (item: any, min: number, max: number): boolean => {
  const mv = marketCapYiOf(item);
  return mv === undefined || (mv >= min && mv <= max);
};

export interface STListProps {
  industries: Stock.BanKuaiItem[];
  gainians: Stock.BanKuaiItem[];
  bktype: BKType;
  secid: string;
  onChangeBK: (t: BKType, s: string) => void;
  onOpenStock: (secid: string, name: string) => void;
  /** 打开股票并直接切换到详情页（持仓弹窗里点击股票时用；列表行仍用 onOpenStock 后台开标签页） */
  onOpenStockFocus?: (secid: string, name: string) => void;
  /** 在 StockTab 内打开网页标签页（右侧面板的「交易」按钮用） */
  onOpenUrl?: (url: string) => void;
  active: boolean;
}

const STList: React.FC<STListProps> = ({
  industries,
  gainians,
  bktype,
  secid,
  onChangeBK,
  onOpenStock,
  onOpenStockFocus,
  onOpenUrl,
  active,
}) => {
  const [pageSize, setPageSize] = useState(20);
  const [currentPage, setCurrentPage] = useState(1);
  const [fdays, setFdays] = useState(8);
  const [filtering, setFiltering] = useState(false);
  const [ftypes, setFtypes] = useState<number[]>([]);
  const [filterSecids, setFilterSecids] = useState<string[]>([]);
  /** 均线过滤勾选的周期（空数组=不过滤）：要求收盘价站上勾选的每一条均线 */
  const [maPeriods, setMaPeriods] = useState<number[]>([]);
  /**
   * 均线区间（'5:20'，空串=不过滤）：要求收盘价在短均线之上、长均线之下
   *
   * 与「均线」多选是两条独立条件（同时设置时取交集）：均线多选是「站上全部」，
   * 区间是「夹在两条之间」，对应离线脚本的 --below-ma / --ma-band。
   */
  const [maBandSel, setMaBandSel] = useState('');
  const maBand = React.useMemo(() => parseMaBand(maBandSel), [maBandSel]);
  /** 是否启用了 K 线过滤（K线类型 / 均线 / 均线区间）：任一勾选时，列表才按过滤结果裁剪 */
  const klineFilterActive = ftypes.length > 0 || maPeriods.length > 0 || !!maBand;
  const [nameFilter, setNameFilter] = useState('');
  /** 排除科创板 + 北交所（默认勾选）：同时作用于列表展示与评分池（短线评分 / 训练周期预计算） */
  const [excludeStarBse, setExcludeStarBse] = useState(true);
  /** 市值区间筛选（默认 20~200 亿，可关闭）：与「排除科创板+北交所」一样，同时作用于列表展示与评分池 */
  const [marketCapFilterEnabled, setMarketCapFilterEnabled] = useState(true);
  const [marketCapMin, setMarketCapMin] = useState(20);
  const [marketCapMax, setMarketCapMax] = useState(200);
  /** 归一化后的市值区间（亿元）：最小值>最大值时自动对调 */
  const marketCapRange = React.useMemo(() => {
    const a = Number(marketCapMin);
    const b = Number(marketCapMax);
    const min = Number.isFinite(a) && a >= 0 ? a : 0;
    const max = Number.isFinite(b) && b > 0 ? b : Number.POSITIVE_INFINITY;
    return min <= max ? { min, max } : { min: max, max: min };
  }, [marketCapMin, marketCapMax]);
  const [sortTypes, setSortTypes] = useState<Record<string, number>>({});

  // 选股流程状态
  const [displayMode, setDisplayMode] = useState<'stocks' | 'leaders' | 'risk' | 'signals' | 'mainIn' | 'shortScore'>('stocks');
  /** 强势股池当日的「情绪风向标」（重建强势股池时算好并落库），用于列表标记 */
  const [windVane, setWindVane] = useState<Helpers.Stock.WindVaneResult | null>(null);

  // 龙头股识别
  const [leaderLoading, setLeaderLoading] = useState(false);
  const [leaderData, setLeaderData] = useState<any[]>([]);
  const [leaderDisplayCount, setLeaderDisplayCount] = useState(0);
  const [leaderProgress, setLeaderProgress] = useState(0);
  const isLeaderPausedRef = React.useRef(false);
  const leaderIndexRef = React.useRef(0);

  // 排雷过滤
  const [riskLoading, setRiskLoading] = useState(false);
  const [riskData, setRiskData] = useState<any[]>([]);
  const [riskDisplayCount, setRiskDisplayCount] = useState(0);
  const [riskProgress, setRiskProgress] = useState(0);
  const isRiskPausedRef = React.useRef(false);
  const riskIndexRef = React.useRef(0);

  // 择时信号
  const [signalLoading, setSignalLoading] = useState(false);
  const [signalData, setSignalData] = useState<any[]>([]);
  const [signalDisplayCount, setSignalDisplayCount] = useState(0);
  const [signalProgress, setSignalProgress] = useState(0);
  const isSignalPausedRef = React.useRef(false);
  const signalIndexRef = React.useRef(0);

  // 主力建仓过滤
  const [mainInLoading, setMainInLoading] = useState(false);
  const [mainInData, setMainInData] = useState<any[]>([]);
  const [mainInDisplayCount, setMainInDisplayCount] = useState(0);
  const [mainInProgress, setMainInProgress] = useState(0);
  const isMainInPausedRef = React.useRef(false);
  const mainInIndexRef = React.useRef(0);

  // 短线评分
  const [shortScoreLoading, setShortScoreLoading] = useState(false);
  // 短线评分「历史补全」：按用户选的区间，对当前股票列表逐日补算评分并写入缓存
  const [historyFillOpen, setHistoryFillOpen] = useState(false);
  const [historyFillRange, setHistoryFillRange] = useState<any>(null);
  const [historyFilling, setHistoryFilling] = useState(false);
  const [historyFillDone, setHistoryFillDone] = useState(0);
  const [historyFillTotal, setHistoryFillTotal] = useState(0);
  const [historyFillMsg, setHistoryFillMsg] = useState('');
  const [historyFillResult, setHistoryFillResult] = useState<any>(null);
  /**
   * 重算已有评分（覆盖旧缓存）
   *
   * 默认增量：只补缺失的「交易日 × 股票」。已有行即使是用旧数据/旧板块算的也会被跳过，
   * 于是缓存与「个股详情页曲线（现取数逐日重算，不读缓存）」可能对不上——图上 6-4 是 50.5，
   * 缓存里却还是 52.3。勾选后整段窗口全部重算并覆盖写入，回测读缓存即与详情页一致。
   */
  const [historyFillForce, setHistoryFillForce] = useState(false);
  const isHistoryFillPausedRef = React.useRef(false);
  const [shortScoreData, setShortScoreData] = useState<ShortTermScoreRow[]>([]);
  const [shortScoreProgress, setShortScoreProgress] = useState(0);
  const isShortScorePausedRef = React.useRef(false);
  const isShortScoreRunningRef = React.useRef(false);
  const shortScoreRemainingRef = React.useRef<ShortTermScoreItem[]>([]);
  const shortScoreTotalRef = React.useRef(0);
  const shortScoreCodesRef = React.useRef<string[]>([]);
  /**
   * 上一轮使用的评分基准日口径（空 = 还没跑过）
   *
   * 训练时间推进到 15:00 收盘会改变口径（未收盘按上一交易日、收盘按当日），
   * 口径变了就不能接着上一轮的剩余队列续跑，否则两套口径的行会混在同一张表里。
   */
  const shortScoreModeRef = React.useRef<'trainDay' | 'prevDay' | ''>('');
  // 评分序列：交易日列表 + 每只股票的每日评分（供过滤窗口 / 「新出现」标记使用，不渲染成历史列）
  const [shortScoreDays, setShortScoreDays] = useState<string[]>([]);
  const [shortScoreSeries, setShortScoreSeries] = useState<ShortTermScoreSeries>({});
  /**
   * 最近一次评分结果的「评分基准日」（YYYY-MM-DD）
   *
   * 用它在工具栏提示「当前看到的是哪一天算出来的分」（重算进行中为空）。
   * 训练日推进不会自动重算，所以推进后这里仍是上一次的基准日，直到用户手动点评分。
   */
  const [shortScoreDate, setShortScoreDate] = useState('');
  /**
   * 当前评分结果是「按哪个训练日」算出来的
   *
   * 训练日推进后不再自动重算：两者不一致时列表只保留收藏股票，
   * 点「短线评分」才会重新拉取板块股票、按新训练日重算。
   */
  const [shortScoreTrainDate, setShortScoreTrainDate] = useState('');
  /**
   * 本轮评分是否按「上一交易日日K」算出
   *
   * 训练模式下分时推进还没走到 15:00 收盘时只能用上一交易日的数据（当天的完整日K属于未来数据），
   * 工具栏据此提示「推进到收盘后重新执行才会用当天数据」。
   */
  const [shortScorePrevBase, setShortScorePrevBase] = useState(false);
  /**
   * 本行 `total` 对应的评分基准日（YYYYMMDD）
   *
   * 训练模式下「分时推进」没走完 15:00 时基准日是上一交易日，不再是历史列的最后一天，
   * 「信号」列要按这个日期把这行分数放进评分序列，否则会把昨天的分当成今天的分算信号。
   */
  const [shortScoreBaseDay, setShortScoreBaseDay] = useState('');
  /**
   * 板块效应启动判定结果：行业名 -> 「启动复盘标签 + 四态阶段 + 封板质量分」
   *
   * 只覆盖 110 个东财行业；在「所属板块」列头筛选与每行的板块名后显示。
   */
  const [boardStageMap, setBoardStageMap] = useState<Record<string, BoardStageItem>>({});
  /**
   * 个股 6 位代码 -> 行业（stock_basic.industry）
   *
   * 与后端板块效应判定内部用的映射完全同源。有它之后「所属板块」列按 110 行业口径聚合，
   * 不再只统计东财 slist 返回的前 3 个板块，判定为启动的行业才能在列头 / 行里出现。
   */
  const [stockIndustryMap, setStockIndustryMap] = useState<Record<string, string>>({});
  /** 个股 6 位代码 -> 当日板块内角色（龙头/中军/补涨），与后端角色判定完全同源 */
  const [roleByCode, setRoleByCode] = useState<Record<string, StockRoleBinding>>({});
  const [boardStageLoading, setBoardStageLoading] = useState(false);
  const [boardStageInfo, setBoardStageInfo] = useState('');
  /** 手动重新计算时的计数（数据缺失补拉后可重试） */
  const [boardStageNonce, setBoardStageNonce] = useState(0);
  /** 同一个「基准日 + 板块池」只判定一次，避免列表刷新反复打后端 */
  const boardStageRequestedRef = React.useRef('');
  /** 历史缺口补算进度：执行短线评分时顺带补齐近 N 个交易日缺的评分 */
  const [shortScoreBackfill, setShortScoreBackfill] = useState<{ done: number; total: number } | null>(null);
  /**
   * 板块成份股强势度（实现说明 v1.0）
   *
   * 点「交易模式」→ 重拉板块成份股 → 按「当前日期往前 fdays 个交易日」的窗口评分。
   * 结果按 6 位代码存，showList 里合并进结果行（不改动逐行推送的 shortScoreData），
   * 因此评分晚于结果行到达时也能补上「强势度」列，排序同样基于合并后的行。
   */
  const [strengthScores, setStrengthScores] = useState<Record<string, BoardStrengthScore>>({});
  const [strengthSummary, setStrengthSummary] = useState<BoardStrengthSummary | null>(null);
  const [strengthLoading, setStrengthLoading] = useState(false);
  /** 板块切换 / 重算时作废上一轮的异步结果 */
  const strengthRoundRef = React.useRef(0);
  // 过滤：仅保留「N 天前的近 M 个交易日出现过 ≥ 阈值分」的股票
  // （阈值分、天数都可填写，默认：3 天前 / 近 15 日 / ≥ 60 分）
  const [shortScoreFilterEnabled, setShortScoreFilterEnabled] = useState(false);
  const [shortScoreFilterScore, setShortScoreFilterScore] = useState(80);
  /** 过滤窗口的回溯起点：从「N 天前」开始往前数（即窗口不含最近 N 个交易日） */
  const [shortScoreFilterBeforeDays, setShortScoreFilterBeforeDays] = useState(0);
  /** 过滤窗口的长度：近 M 个交易日 */
  const [shortScoreFilterWindowDays, setShortScoreFilterWindowDays] = useState(20);
  // RSI 评分阈值过滤：仅显示 RSI 评分「大于」阈值的股票（RSI 满分 40）
  const [shortScoreRsiFilterEnabled, setShortScoreRsiFilterEnabled] = useState(false);
  const [shortScoreRsiFilterScore, setShortScoreRsiFilterScore] = useState(30);
  // 是否显示「评分基准日尚未上市」的股票：默认隐藏（训练回看历史日时，当前成分股里常含大量当时还没上市的新股，
  // 它们没有分数、又排在列表最前面，会把第一页占满）
  const [shortScoreShowNotListed, setShortScoreShowNotListed] = useState(false);
  // K线形态筛选：仅显示所选形态的股票（多选，空数组=不过滤；同一形态名不区分阴阳）
  const [shortScoreKlineShapes, setShortScoreKlineShapes] = useState<string[]>([]);
  // RSI形态筛选：仅显示所选形态的股票（多选，空数组=不过滤；按归一化后的形态 key 过滤）
  const [shortScoreRsiShapes, setShortScoreRsiShapes] = useState<string[]>([]);
  // 买入信号阈值过滤：仅保留「跳升买入」达标的股票（评分单日跳升 ≥ Δ 分 且 评分 ≥ 下限）。
  // 类似评分/RSI 阈值过滤；结果列表不再展示信号列，买入/卖出信号改在工具栏与右侧面板查看
  // （卖出侧为持仓股的 ATR 趋势信号）。
  const [shortScoreBuyFilterEnabled, setShortScoreBuyFilterEnabled] = useState(false);
  const [shortScoreBuyFilterDelta, setShortScoreBuyFilterDelta] = useState(SHORT_SCORE_SIGNAL_PARAMS.buyDelta);
  const [shortScoreBuyFilterScore, setShortScoreBuyFilterScore] = useState(SHORT_SCORE_SIGNAL_PARAMS.riseMinScore);
  /** 右侧面板当前展示的股票代码（点列表里的名字切换；空 = 默认展示列表第一只） */
  const [panelCode, setPanelCode] = useState('');
  // 板块筛选：仅显示属于所选板块的股票（多选，空数组=不过滤；值为板块代码 BKxxxx）
  const [shortScoreBoards, setShortScoreBoards] = useState<string[]>([]);
  // 自定义标签筛选：仅显示带有所选标签的股票（多选，空数组=不过滤；支持「无标签」）
  const [shortScoreTagFilter, setShortScoreTagFilter] = useState<string[]>([]);
  // 当日分时实时行情（涨幅 / 5分钟涨速），必须在 showList 之前声明，供行合并使用
  const [intradayQuoteByCode, setIntradayQuoteByCode] = useState<Record<string, Helpers.Stock.IntradayQuote>>({});
  // 批量行情推送（东财 ulist/sse）给出的官方涨幅 / 5分钟涨速：没有分时数据时也能显示实时值
  const [realtimeQuoteByCode, setRealtimeQuoteByCode] = useState<Record<string, Helpers.Stock.BatchStockQuote>>({});
  /**
   * 股票代码 -> 所属板块（东财 slist，与详情页 BanKuai 同源）
   *
   * 用于「所属板块」列与表头板块筛选：以前用的是「当前已选板块」的映射，
   * 只包含用户选中的板块，看不出股票真实的全量所属板块。
   */
  const [stockBankuaisMap, setStockBankuaisMap] = useState<Record<string, Stock.BanKuai[]>>({});
  /** 已发起过取数的股票代码（同一只不重复请求） */
  const bankuaisRequestedRef = React.useRef(new Set<string>());
  /** 待取所属板块的队列（放 ref 里，列表刷新不丢任务） */
  const bankuaiQueueRef = React.useRef<string[]>([]);
  /** 队列是否正在跑 */
  const bankuaiRunningRef = React.useRef(false);
  /** 已重试次数（股票代码 -> 次数），空结果重试用 */
  const bankuaiRetryRef = React.useRef<Record<string, number>>({});
  /** 重试用尽后的冷却到期时间（股票代码 -> 时间戳），避免对一直失败的股票反复刷接口 */
  const bankuaiCooldownRef = React.useRef<Record<string, number>>({});
  /** 冷却到期后自动重排的定时器句柄（0 = 没有） */
  const bankuaiCooldownTimerRef = React.useRef(0);
  /** 组件是否还在（卸载后不再 setState） */
  const bankuaiMountedRef = React.useRef(true);
  useEffect(() => {
    bankuaiMountedRef.current = true;
    return () => {
      bankuaiMountedRef.current = false;
      if (bankuaiCooldownTimerRef.current) {
        window.clearTimeout(bankuaiCooldownTimerRef.current);
        bankuaiCooldownTimerRef.current = 0;
      }
    };
  }, []);
  /**
   * 短线评分需要加载/补全的交易日数量
   *
   * 三者的最大值：
   * - SHORT_SCORE_HISTORY_DAYS：评分序列的加载天数下限；
   * - SHORT_SCORE_BACKFILL_DAYS：执行短线评分时顺带补全的历史评分天数（至少最近 20 个交易日）；
   * - 过滤窗口「N 天前的近 M 日」的最远回溯距离。
   * 这样点一次短线评分，过滤窗口与「新出现」标记用到的评分都会被补齐，不用再逐日手动补。
   */
  const shortScoreHistoryDays = React.useMemo(
    () =>
      Math.max(
        SHORT_SCORE_HISTORY_DAYS,
        SHORT_SCORE_BACKFILL_DAYS,
        Math.max(0, Number(shortScoreFilterBeforeDays) || 0) + Math.max(1, Number(shortScoreFilterWindowDays) || 0)
      ),
    [shortScoreFilterBeforeDays, shortScoreFilterWindowDays]
  );
  // 当日形态（用当日分时补全当日K线后重新评分）
  const [todayScoreLoading, setTodayScoreLoading] = useState(false);
  const [todayScoreProgress, setTodayScoreProgress] = useState(0);
  const isTodayScorePausedRef = React.useRef(false);
  const todayScoreRunningRef = React.useRef(false);
  const todayScoreDoneRef = React.useRef(0);
  // 多板块选择：短线评分可同时选择多个板块
  const [selectedSecids, setSelectedSecids] = useState<string[]>([]);
  const selectedSecidsRef = React.useRef<string[]>([]);
  selectedSecidsRef.current = selectedSecids;
  /** 已选板块的组合签名（排序后拼接）：作为「板块身份」，替代单板块的 secid */
  const boardsKey = React.useMemo(() => [...selectedSecids].sort().join(','), [selectedSecids]);
  const boardsKeyRef = React.useRef('');
  boardsKeyRef.current = boardsKey;
  /**
   * 「只看题材」实际对应的板块：当前概念板块列表中通过题材过滤的所有板块
   * （板块列表随 BKList 拉取，晚到时这里会从空变满，下面的 effectiveBoardsKey 会触发重新加载）
   */
  const themeBoardSecids = React.useMemo(
    () => (bktype === BKType.Gainian ? filterThemeBoards(gainians).map((b) => b.secid) : []),
    [bktype, gainians]
  );
  /** 「只看概念」实际对应的板块：当前概念板块列表里名称以「概念」结尾的板块 */
  const conceptBoardSecids = React.useMemo(
    () =>
      bktype === BKType.Gainian
        ? gainians.filter((b) => String(b?.name || '').trim().endsWith('概念')).map((b) => b.secid)
        : [],
    [bktype, gainians]
  );
  /** 「只看风格」实际对应的板块：当前概念板块列表里名称以「风格」结尾的板块 */
  const styleBoardSecids = React.useMemo(
    () =>
      bktype === BKType.Gainian
        ? gainians.filter((b) => String(b?.name || '').trim().endsWith('风格')).map((b) => b.secid)
        : [],
    [bktype, gainians]
  );
  /**
   * 真正参与取数/合并的板块列表：把伪选项（只看题材 / 只看概念）展开成对应的一批真实板块
   *
   * 取数、合并、boardStocks 就绪判断、板块维度评分都用它；`selectedSecids` 只负责下拉框的选中态。
   */
  const effectiveSecids = React.useMemo(() => {
    const out: string[] = [];
    selectedSecids.forEach((sid) => {
      const list =
        sid === THEME_ONLY_SECID
          ? themeBoardSecids
          : sid === CONCEPT_ONLY_SECID
            ? conceptBoardSecids
            : sid === STYLE_ONLY_SECID
              ? styleBoardSecids
              : [sid];
      list.forEach((x) => {
        if (x && out.indexOf(x) === -1) {
          out.push(x);
        }
      });
    });
    return out;
  }, [selectedSecids, themeBoardSecids, conceptBoardSecids, styleBoardSecids]);
  const effectiveSecidsRef = React.useRef<string[]>([]);
  effectiveSecidsRef.current = effectiveSecids;
  /** 只选中「强势股 / 涨停股票」虚拟板块时为 true：整池已有明确标签，不需要再逐只打强势标签 */
  const isVirtualPoolBoard = effectiveSecids.length > 0 && effectiveSecids.every(isVirtualPoolSecid);
  /** 只有当前在看「强势股」虚拟板块时才标记风向标（其它板块的成分股不适用） */
  const activeWindVane = React.useMemo(
    () => (effectiveSecids.indexOf(STRONG_POOL_SECID) >= 0 ? windVane : null),
    [effectiveSecids, windVane]
  );
  /** 展开后的板块组合签名：伪选项展开结果变化（如板块列表加载完成）时也要重新拉取成分股 */
  const effectiveBoardsKey = React.useMemo(() => [...effectiveSecids].sort().join(','), [effectiveSecids]);
  const effectiveBoardsKeyRef = React.useRef('');
  effectiveBoardsKeyRef.current = effectiveBoardsKey;
  // 已选板块组合变了：结果池整体换了，旧的表头板块筛选留着可能一条都不剩，直接清空
  const prevBoardsKeyForFilterRef = React.useRef(effectiveBoardsKey);
  useEffect(() => {
    if (prevBoardsKeyForFilterRef.current === effectiveBoardsKey) {
      return;
    }
    prevBoardsKeyForFilterRef.current = effectiveBoardsKey;
    setShortScoreBoards([]);
    setShortScoreTagFilter([]);
    setCurrentPage(1);
  }, [effectiveBoardsKey]);
  /** 每个板块的成分股缓存：secid -> stocks（多板块合并前各自独立保存） */
  const boardStocksCacheRef = React.useRef<Record<string, Stock.DetailItem[]>>({});
  /**
   * 最近一次「由板块成分股重建」出的合并列表快照
   *
   * 点「短线评分」会先强制重拉成分股，此时 stocks / stockBoardSecidsMap 还是上一次渲染的旧值
   * （评分函数的闭包也拿不到新 state），评分池必须按这份快照构建。
   */
  const boardSnapshotRef = React.useRef<{ stocks: Stock.DetailItem[]; membership: Record<string, string[]> }>({
    stocks: [],
    membership: {},
  });
  /**
   * 正在等待「重新拉取」返回的板块：secid -> true
   *
   * 不能用 useRequest 的 run 返回的 Promise 等待：同一个 hook 实例被多个板块共用，
   * 后一次 run 会让前一次的 Promise 永远不 resolve（内部按请求序号丢弃旧请求）。
   * 所以改在 onSuccess / onError 里打点。
   */
  const refreshingBoardsRef = React.useRef<Record<string, boolean>>({});
  /**
   * 「训练日无历史成分股」提示的去重 key（训练日 + 板块类型）
   *
   * 东财行业板块的历史成分数据起点较晚（约 2025-05-30），训练日早于该日期时
   * 所有行业板块都会返回空列表。这里每个训练日只提示一次，避免「只看题材」
   * 展开几十个板块时被 warning 刷屏。
   */
  const emptyBoardWarnKeyRef = React.useRef('');
  /** 每只股票所属的「已选板块」secid 列表（code -> secid[]），用于结果列表标记所属板块 */
  const [stockBoardSecidsMap, setStockBoardSecidsMap] = useState<Record<string, string[]>>({});
  /**
   * 已选板块 -> 评分用的「所属板块」（代码去掉市场前缀：90.BK0428 -> BK0428）
   *
   * 短线评分 / 预计算里「板块维度」占 20% 权重，板块K线必须取**当前选中的板块**：
   * 否则 resolveBoards 会退回东财返回的第一批所属板块（行业/风格板块），
   * 板块分就算到了与用户所选板块无关的地方。代码口径与 getBoardKlines 的 `90.${code}` 一致。
   */
  const selectedBoardMeta = React.useMemo(() => {
    const all = [...industries, ...gainians];
    const meta: Record<string, { code: string; name: string }> = {};
    // 用展开后的板块列表：伪选项「只看题材」不是真实板块，不能算出 code
    effectiveSecids.forEach((sid) => {
      // 虚拟板块（强势股 / 涨停股票）没有真实板块指数，不能拿去做「板块维度」评分
      if (isVirtualPoolSecid(sid)) {
        return;
      }
      const found = all.find((b) => b.secid === sid);
      const code = String(sid).includes('.') ? String(sid).split('.').pop() || '' : String(sid);
      if (code) {
        meta[sid] = { code, name: found?.name || code };
      }
    });
    return meta;
  }, [effectiveSecids, industries, gainians]);
  // 板块身份：评分结果与股票池都绑定「已选板块组合」，切换板块后必须整体重来
  /** 上一次评分结果所属的板块组合（用于判断能否沿用上一次的股票池） */
  const shortScorePoolRef = React.useRef('');
  /** 当前 stocks 列表属于哪个板块（板块切换后立刻点评分时，stocks 可能还是上一板块的列表） */
  const stocksBoardRef = React.useRef('');
  /** 评分结果列表的来源：'score'=短线评分，'today'=当日形态（切板块后按同样方式自动重算） */
  const shortScoreSourceRef = React.useRef<'score' | 'today'>('score');
  /** displayMode 的最新值（切换板块的 effect 里要读「切换前」的模式，避免闭包过期） */
  const displayModeRef = React.useRef(displayMode);
  displayModeRef.current = displayMode;
  /** 「启动中」锁：从进入评分函数到真正开跑之间（在等板块股票列表）不允许被重复触发 */
  const scoreStartingRef = React.useRef(false);

  // 训练周期评分预计算（仅训练模式）：把训练窗口内每个交易日 × 每只股票的评分预先算好并落库
  const [precomputing, setPrecomputing] = useState(false);
  const [precomputeDone, setPrecomputeDone] = useState(0);
  const [precomputeTotal, setPrecomputeTotal] = useState(0);
  const [precomputeMsg, setPrecomputeMsg] = useState('');
  const isPrecomputePausedRef = React.useRef(false);

  const {
    kLineApiSourceSetting,
    ontrain,
    trainDate,
    trainStartDate,
    trainEndDate,
    trainTime: settingTrainTime,
    initialCapital,
    commissionRate,
  } = useSelector((state: StoreState) => state.setting.systemSetting);
  const { stockConfigsMapping, tradings } = useSelector((state: StoreState) => state.stock);
  // 收藏的股票代码：训练 / 非训练模式各存一份，这里只取当前模式那份。
  // 下游的过滤放行、置顶排序、候选池补入、面板「已收藏」列表都随之隔离。
  const favoriteCodes = useSelector((state: StoreState) => {
    const s = state.setting.systemSetting;
    return s[FavoriteKeyOfMode(s)];
  });
  const favoriteSet = React.useMemo(() => new Set<string>(favoriteCodes || []), [favoriteCodes]);
  // 收藏股的自定义标签（6 位代码 -> 标签数组）：与收藏列表一样按训练 / 非训练模式隔离
  const favoriteTagsByCode = useSelector((state: StoreState) => {
    const s = state.setting.systemSetting;
    return s[FavoriteTagsKeyOfMode(s)] || EMPTY_FAVORITE_TAGS;
  });
  /** 自定义标签筛选下拉项：按当前模式收藏股上已打的标签聚合，按使用次数倒序 */
  const customTagFilterOptions = React.useMemo(() => {
    const counts = new Map<string, number>();
    Object.values(favoriteTagsByCode || {}).forEach((tags) => {
      (tags || []).forEach((tag) => counts.set(tag, (counts.get(tag) || 0) + 1));
    });
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag, count]) => ({ label: tag, value: tag, count }));
  }, [favoriteTagsByCode]);
  /** 「无标签」选项的计数：当前模式收藏了但没打任何标签的股票 */
  const customTagUntaggedCount = React.useMemo(
    () => Object.values(favoriteTagsByCode || {}).filter((tags) => !(tags || []).length).length,
    [favoriteTagsByCode]
  );
  const isFavorited = useCallback((item: any) => favoriteSet.has(codeOfListItem(item)), [favoriteSet]);
  // 训练工具栏维护的交易日列表 / 训练进度（训练模式下 STList 也要能按交易日推进）
  const { days: trainDays, progress: trainProgress } = useSelector((state: StoreState) => state.train);
  const dispatch = useDispatch();

  // ========== 训练日推进（训练模式下，短线评分结果列表里也能直接看当前交易日 / 下一天） ==========
  // 交易日列表优先用「按当前训练窗口现算」的结果（与训练工具栏同源：大盘日历、含训练日之后的交易日，
  // 因此能算出真正的「下一天」）；取不到时退回训练工具栏写入 store 的列表。
  const [trainWindowDays, setTrainWindowDays] = useState<string[]>([]);
  useEffect(() => {
    if (!ontrain || !trainStartDate || !trainEndDate) {
      setTrainWindowDays([]);
      return;
    }
    let mounted = true;
    Helpers.Stock.GetTrainTradingDays(trainProgress?.secid || '1.000001', trainStartDate, trainEndDate)
      .then((ds) => {
        if (mounted) {
          setTrainWindowDays(ds || []);
        }
      })
      .catch(() => {
        if (mounted) {
          setTrainWindowDays([]);
        }
      });
    return () => {
      mounted = false;
    };
  }, [ontrain, trainStartDate, trainEndDate, trainProgress?.secid]);

  const trainCalendarDays = trainWindowDays.length ? trainWindowDays : trainDays;
  const trainDayIdx = trainDate ? trainCalendarDays.indexOf(trainDate) : -1;
  const nextTrainDay =
    trainDayIdx >= 0 && trainDayIdx < trainCalendarDays.length - 1 ? trainCalendarDays[trainDayIdx + 1] : '';
  /** 上一个交易日：训练日不在列表里（trainDayIdx < 0）时为空 */
  const prevTrainDay = trainDayIdx > 0 ? trainCalendarDays[trainDayIdx - 1] : '';
  const trainFinished = trainCalendarDays.length > 0 && trainDayIdx >= trainCalendarDays.length - 1;
  /**
   * 板块成分股取数用的训练日（YYYYMMDD，非训练模式为空）
   *
   * 板块成分股与当日行情必须按训练日还原：不传日期时 python 侧用的是「数据截止日」，
   * 但成分股缓存按交易日分片，前端不显式带日期就可能一直复用同一份列表（切训练日不刷新）。
   */
  const trainDay = ontrain && trainDate ? String(trainDate).replace(/-/g, '') : '';

  // ========== 盘前分析（按交易日存一条，展示在「训练记录 · 盘前分析」） ==========
  /** 当前训练日 / 今天对应的日期：训练日优先，非训练模式用今天 */
  const todayPreopenDate = trainDay
    ? `${trainDay.substring(0, 4)}-${trainDay.substring(4, 6)}-${trainDay.substring(6, 8)}`
    : dayjs().format('YYYY-MM-DD');
  const [preopenDate, setPreopenDate] = useState(todayPreopenDate);
  const [preopenText, setPreopenText] = useState('');
  const [preopenSavedText, setPreopenSavedText] = useState('');
  const [preopenSavedAt, setPreopenSavedAt] = useState('');
  /** 左侧日期列表：已有记录 + 当前日期（未写记录也能选回来新建） */
  const [preopenNotes, setPreopenNotes] = useState<PreopenNote[]>([]);
  /** 输入区默认展开（列表下方整宽 footer，可收起给列表让出高度） */
  const [preopenOpen, setPreopenOpen] = useState(true);
  const refreshPreopenNotes = useCallback(() => {
    const notes = Helpers.TrainPreopen.ListPreopenNotes();
    const addIfMissing = (date: string) => {
      if (date && !notes.some((n) => n.date === date)) {
        notes.push({ date, text: '', updatedAt: '' });
      }
    };
    addIfMissing(todayPreopenDate);
    addIfMissing(preopenDate);
    notes.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    setPreopenNotes(notes);
  }, [todayPreopenDate, preopenDate]);
  // 训练日切换后回到该训练日，避免编辑内容写到上一个日期
  useEffect(() => {
    setPreopenDate(todayPreopenDate);
  }, [todayPreopenDate]);
  // 日期切换时载入当天的盘前分析（不同日期互不覆盖）
  useEffect(() => {
    const note = Helpers.TrainPreopen.ReadPreopenNote(preopenDate);
    setPreopenText(note?.text || '');
    setPreopenSavedText(note?.text || '');
    setPreopenSavedAt(note?.updatedAt || '');
  }, [preopenDate]);
  // 展开 / 回到结果模式时刷新日期列表：用户库回填可能晚于组件挂载
  useEffect(() => {
    if (displayMode === 'shortScore' && preopenOpen) {
      refreshPreopenNotes();
    }
  }, [displayMode, preopenOpen, refreshPreopenNotes]);
  const savePreopen = useCallback(() => {
    const note = Helpers.TrainPreopen.WritePreopenNote(preopenDate, preopenText);
    setPreopenSavedText(note?.text || '');
    setPreopenSavedAt(note?.updatedAt || '');
    refreshPreopenNotes();
    message.success(note ? '盘前分析已保存，可在「训练记录 · 盘前分析」查看' : '盘前分析已清空');
  }, [preopenDate, preopenText, refreshPreopenNotes]);

  // ========== 训练时间推进（09:25 ~ 15:00，跳过非交易时间） ==========
  // 时间轴按训练日内的「时刻」推进：列表的 K线形态、详情页的分时与日K都只展示到这个时刻为止。
  // 时刻本身存在系统设置里（trainTime），STList / 详情页 / 评分面板共用同一个训练时钟。
  const [timePlaying, setTimePlaying] = useState(false);
  const [timeSpeed, setTimeSpeed] = useState(TRAIN_TIME_SPEEDS[0]);
  /** 共享训练时钟 → 时间轴下标（时钟为空或非法时回到开盘默认位置） */
  const timeIdx = React.useMemo(() => {
    const idx = TRAIN_TIME_LIST.indexOf(settingTrainTime || '');
    return idx >= 0 ? idx : TRAIN_TIME_DEFAULT_IDX;
  }, [settingTrainTime]);
  /** 推进定时器里读最新下标用 ref，避免每次时钟变化都重建定时器 */
  const timeIdxRef = React.useRef(timeIdx);
  timeIdxRef.current = timeIdx;
  const trainTime = TRAIN_TIME_LIST[Math.min(Math.max(timeIdx, 0), TRAIN_TIME_LIST.length - 1)];
  /**
   * 分时推进是否已经开始（点过播放 / 倍速 / 完成）
   *
   * 未开始时列表不能拿训练日当天的收盘数据：评分按上一交易日日K算，K线形态也保持上一交易日的形态。
   */
  const timeStarted = timePlaying || timeIdx > TRAIN_TIME_DEFAULT_IDX;
  /** 分时推进是否已走到终末 15:00：只有这时执行短线评分才会用训练日当天（已收盘）的完整日K */
  const timeFinished = timeIdx >= TRAIN_TIME_LIST.length - 1;

  // 训练日推进 / 退出训练：时间轴回到开盘，避免停在上一日的 15:00
  useEffect(() => {
    setTimePlaying(false);
    dispatch(setTrainTimeAction(TRAIN_TIME_LIST[TRAIN_TIME_DEFAULT_IDX]));
  }, [trainDate, ontrain]);

  // 定时推进：1 倍速 = 1 个交易分钟对应 1 分钟真实时间
  useEffect(() => {
    if (!timePlaying || !ontrain) {
      return () => {};
    }
    const timer = window.setInterval(() => {
      const next = Math.min(timeIdxRef.current + 1, TRAIN_TIME_LIST.length - 1);
      dispatch(setTrainTimeAction(TRAIN_TIME_LIST[next]));
    }, Math.max(120, TRAIN_MINUTE_MS / timeSpeed));
    return () => window.clearInterval(timer);
  }, [timePlaying, timeSpeed, ontrain]);

  // 推进到收盘自动暂停
  useEffect(() => {
    if (timePlaying && timeIdx >= TRAIN_TIME_LIST.length - 1) {
      setTimePlaying(false);
    }
  }, [timePlaying, timeIdx]);

  /** 开始 / 暂停时间推进（已到收盘再点一次则回到开盘重新推进） */
  const toggleTimePlay = useCallback(() => {
    if (timeIdxRef.current >= TRAIN_TIME_LIST.length - 1) {
      dispatch(setTrainTimeAction(TRAIN_TIME_LIST[TRAIN_TIME_DEFAULT_IDX]));
    }
    setTimePlaying((p) => !p);
  }, []);

  /** 按指定倍速推进（点倍速即按该倍速开始播放） */
  const playTimeAtSpeed = useCallback((s: number) => {
    setTimeSpeed(s);
    if (timeIdxRef.current >= TRAIN_TIME_LIST.length - 1) {
      dispatch(setTrainTimeAction(TRAIN_TIME_LIST[TRAIN_TIME_DEFAULT_IDX]));
    }
    setTimePlaying(true);
  }, []);

  /** 完成：直接到收盘 15:00 */
  const finishTimePlay = useCallback(() => {
    setTimePlaying(false);
    dispatch(setTrainTimeAction(TRAIN_TIME_LIST[TRAIN_TIME_LIST.length - 1]));
  }, []);

  /**
   * 跳到指定训练日并落盘（「上一天」/「下一天」共用）
   *
   * 与训练工具栏一致：切换一个交易日就落盘一次「训练日 + 训练进度」，
   * 关闭/重启应用后会从这一天继续（见 saveTrainDayAction / restoreTrainCursorAction）；
   * 列表侧监听 trainDate 变化后会清空旧结果并按新训练日重算，因此往回切同样能核对历史数据。
   */
  const handleGotoTrainDay = useCallback(
    (targetDay: string) => {
      if (!targetDay) {
        return;
      }
      // 进度里还没有标的时（第一次从列表切换），用当前选中的板块补上，便于「继续上一次训练」时识别
      const progressSecid = trainProgress?.secid || effectiveSecids[0] || secid || '';
      const progressName =
        trainProgress?.name || [...industries, ...gainians].find((i) => i.secid === progressSecid)?.name || '';
      // 训练日与训练时钟必须同帧更新：分两次 dispatch 会让面板先渲染到「新训练日 + 旧推进时刻」，
      // 拿上一日的分时重建出一根错误的当日K（表现为日K先闪现当日K再消失）
      batch(() => {
        dispatch(setTrainTimeAction(TRAIN_TIME_LIST[TRAIN_TIME_DEFAULT_IDX]));
        dispatch(
          saveTrainDayAction({
            date: targetDay,
            secid: progressSecid,
            name: progressName,
            startDate: trainStartDate || trainProgress?.startDate || '',
            endDate: trainEndDate || trainProgress?.endDate || '',
            days: trainCalendarDays,
            initialCapital: Number(initialCapital) || trainProgress?.initialCapital || 0,
            commissionRate:
              commissionRate != null && Number.isFinite(Number(commissionRate))
                ? Number(commissionRate)
                : trainProgress?.commissionRate,
          })
        );
      });
      const idx = trainCalendarDays.indexOf(targetDay);
      message.success(
        `已保存训练进度：${targetDay}（${idx + 1}/${trainCalendarDays.length} 个交易日），下次启动从此日继续`
      );
    },
    [
      dispatch,
      trainProgress,
      trainStartDate,
      trainEndDate,
      trainCalendarDays,
      initialCapital,
      commissionRate,
      effectiveSecids,
      secid,
      industries,
      gainians,
    ]
  );

  const handleNextTrainDay = useCallback(() => {
    handleGotoTrainDay(nextTrainDay);
  }, [handleGotoTrainDay, nextTrainDay]);

  const handlePrevTrainDay = useCallback(() => {
    handleGotoTrainDay(prevTrainDay);
  }, [handleGotoTrainDay, prevTrainDay]);

  /**
   * 随机跳到训练窗口内的某个交易日（训练期内随机抽样）
   *
   * 与「上一天 / 下一天」同源：走 handleGotoTrainDay 落盘训练日与进度，
   * 列表随后按新训练日自动重算。窗口内只有当前一天时保持不动。
   */
  const handleRandomTrainDay = useCallback(() => {
    const candidates = trainCalendarDays.filter((d) => d !== trainDate);
    if (!candidates.length) {
      return;
    }
    handleGotoTrainDay(candidates[Math.floor(Math.random() * candidates.length)]);
  }, [trainCalendarDays, trainDate, handleGotoTrainDay]);

  // ========== 当前持仓（训练共享账户，仅训练模式） ==========
  // 持仓来自各标的的模拟买卖点（t='train'），与详情页训练工具栏用同一套回放口径，
  // 因此这里的持仓/可用资金与个股详情页看到的一致。
  const [holdingsOpen, setHoldingsOpen] = useState(false);
  const [holdingsLoading, setHoldingsLoading] = useState(false);
  const [holdingCloses, setHoldingCloses] = useState<Record<string, Record<string, number>>>({});

  const trainAccount = React.useMemo<Helpers.TrainAccount.TrainAccountResult>(() => {
    if (!ontrain) {
      return { cash: 0, realized: 0, positions: [] };
    }
    return Helpers.TrainAccount.ComputeTrainAccount({
      configs: Object.values(stockConfigsMapping || {}),
      startDate: trainStartDate || '',
      currentDay: trainDate || '',
      initialCapital: Number(initialCapital) || 0,
      commissionRate: commissionRate != null ? Number(commissionRate) : undefined,
    });
  }, [ontrain, stockConfigsMapping, trainStartDate, trainDate, initialCapital, commissionRate]);

  /** 持仓标的的 secid 列表（逗号拼接，作为取收盘价的依赖） */
  const holdingSecidsKey = React.useMemo(
    () => trainAccount.positions.map((p) => p.secid).join(','),
    [trainAccount]
  );

  // 打开持仓弹窗后按训练日取各标的的收盘价（数据层已按训练日期截断，不含未来数据）
  useEffect(() => {
    if (!holdingsOpen || !ontrain) {
      return;
    }
    const secids = holdingSecidsKey ? holdingSecidsKey.split(',') : [];
    if (!secids.length) {
      setHoldingCloses({});
      return;
    }
    let mounted = true;
    setHoldingsLoading(true);
    Promise.all(
      secids.map(async (sid) => {
        try {
          return [sid, await Helpers.Stock.GetTrainDayCloses(sid)] as [string, Record<string, number>];
        } catch {
          return [sid, {}] as [string, Record<string, number>];
        }
      })
    ).then((pairs) => {
      if (!mounted) {
        return;
      }
      const m: Record<string, Record<string, number>> = {};
      pairs.forEach(([sid, closes]) => {
        m[sid] = closes;
      });
      setHoldingCloses(m);
      setHoldingsLoading(false);
    });
    return () => {
      mounted = false;
    };
  }, [holdingsOpen, ontrain, holdingSecidsKey, trainDate]);

  /** 持仓明细行：训练日收盘价估值（当日停牌时退回最近一个交易日收盘价） */
  const holdingRows = React.useMemo(() => {
    const rows = trainAccount.positions.map((p) => {
      const { day, close } = Helpers.TrainAccount.LastCloseOnOrBefore(holdingCloses[p.secid], trainDate || '');
      const hasPrice = close > 0;
      const price = hasPrice ? close : p.costPrice;
      const marketValue = p.shares * price;
      const profit = hasPrice ? (price - p.costPrice) * p.shares : 0;
      const profitRatio = hasPrice && p.costPrice > 0 ? ((price - p.costPrice) / p.costPrice) * 100 : 0;
      return { ...p, close, closeDay: day, hasPrice, price, marketValue, profit, profitRatio };
    });
    rows.sort((a, b) => b.marketValue - a.marketValue);
    return rows;
  }, [trainAccount, holdingCloses, trainDate]);

  const holdingSummary = React.useMemo(() => {
    const marketValue = holdingRows.reduce((s, r) => s + r.marketValue, 0);
    const cost = holdingRows.reduce((s, r) => s + r.costAmount, 0);
    const profit = holdingRows.reduce((s, r) => s + r.profit, 0);
    return {
      marketValue,
      cost,
      profit,
      profitRatio: cost > 0 ? (profit / cost) * 100 : 0,
      totalAssets: trainAccount.cash + marketValue,
    };
  }, [holdingRows, trainAccount.cash]);

  /** 点击持仓行：关闭弹窗并打开对应股票详情（持仓入口是明确的「打开」动作，直接切到详情页） */
  const openHoldingStock = useCallback(
    (sid: string, name: string) => {
      setHoldingsOpen(false);
      (onOpenStockFocus || onOpenStock)(sid, name);
    },
    [onOpenStock, onOpenStockFocus]
  );

  const { run: runFilterStocks } = useRequest(Helpers.Stock.FilterMultiKlines, {
    throwOnError: true,
    manual: true,
    onSuccess: (data: any[]) => {
      batch(() => {
        setFiltering(false);
        setFilterSecids(data.filter(Utils.NotEmpty));
      });
    },
  });
  const [stocks, setStocks] = useState<Stock.DetailItem[]>([]);
  const { run: runGetStocks } = useRequest(Services.Stock.GetBankuaiStocksFromDataSource, {
    throwOnError: true,
    manual: true,
    onError: (e, params) => {
      const requestedSecid = String((params as any)?.[1] || '');
      if (requestedSecid) {
        delete refreshingBoardsRef.current[requestedSecid];
      }
      // 以前这里完全静默：切板块后整张表空、用户无从判断是没发请求还是取数失败
      console.error(
        `[板块成分股] 拉取失败：secid=${requestedSecid || '--'} source=${String((params as any)?.[0] || '--')} date=${String((params as any)?.[3] || '--')}`,
        e
      );
      message.error({
        content: `板块成分股拉取失败（${requestedSecid || '--'}）：${(e as any)?.message || String(e)}`,
        key: `board-stock-error-${requestedSecid}`,
        duration: 6,
      });
    },
    onSuccess: (data, params) => {
      const requestedSecid = String((params as any)?.[1] || '');
      if (!requestedSecid) {
        return;
      }
      // 该板块这一轮「重新拉取」已返回（失败时由 onError 打点）
      delete refreshingBoardsRef.current[requestedSecid];
      // 多板块：先把该板块的列表存入缓存（即便它已被取消勾选，也留作再次勾选时秒回）
      // 空结果不覆盖旧缓存：切训练日/接口偶发失败时，列表才不会突然变空、名称也才不会退化成代码
      const fetched = (data?.stocks || []) as Stock.DetailItem[];
      console.log(
        `[板块成分股] 返回：secid=${requestedSecid} date=${String((params as any)?.[3] || '--')} 共 ${fetched.length} 只` +
          (fetched.length ? `，样例行情 ${fetched[0].code} zx=${fetched[0].zx} zdf=${fetched[0].zdf} lt=${(fetched[0] as any).lt}` : '') +
          ` | py=${String((data as any)?.code_version || '--')} trade=${String((data as any)?.trade_date || '--')}` +
          ` quote=${String((data as any)?.quote_date || '--')} fallback=${String((data as any)?.fallback_used ?? '--')}`,
        (data as any)?.debug || ''
      );
      if (fetched.length) {
        boardStocksCacheRef.current[requestedSecid] = fetched;
      } else if (!boardStocksCacheRef.current[requestedSecid]) {
        boardStocksCacheRef.current[requestedSecid] = [];
        // 仍然取不到成分股时给出明确提示，否则用户只会看到一张空表，
        // 误以为是接口失败或前端卡住（行业板块已在上游自动改用最新快照）。
        if (ontrain && trainDay) {
          const warnKey = `${trainDay}_${bktype}`;
          if (emptyBoardWarnKeyRef.current !== warnKey) {
            emptyBoardWarnKeyRef.current = warnKey;
            console.warn(`[板块] 训练日 ${trainDay} 未取到成分股（首个板块：${requestedSecid}）`);
            message.warning({
              content:
                `训练日 ${trainDate} 没有取到板块成分股：该板块在训练日可能没有历史成分数据，或数据源返回为空。` +
                `行业板块会自动使用最新交易日的名单；概念板块可换个板块或稍后重试。`,
              duration: 8,
            });
          }
        }
      }
      // 板块成分股接口按「涨跌幅」排序并且只取前 N 条（东财源），
      // 返回条数小于真实成分股数时，股票列表与评分池都只是「涨幅靠前的子集」，会随行情漂移。
      const total = Number((data as any)?.total) || 0;
      const got = (data?.stocks || []).length;
      if (total && got && got < total) {
        console.warn(
          `[板块] ${requestedSecid} 成分股被截断：本次只取到 ${got}/${total} 只` +
            `（按涨跌幅排序取前 N），列表成员可能随行情变化`
        );
      }
      if (effectiveSecidsRef.current.indexOf(requestedSecid) === -1) {
        // 该板块已不在当前选择中：只缓存，不参与合并
        return;
      }
      rebuildStocksFromBoards();
      // K线过滤防抖：多板块逐个返回时只跑最后一次（见 scheduleKlineFilter）
      if (klineFilterActive) {
        scheduleKlineFilter();
      }
    },
  });

  /**
   * 当日强势股池（6 位代码 -> 入池原因）：给「非强势股板块」的成分股打「强势」标签
   *
   * 直接用 LoadStrongPoolStocks 的当日池子（与「强势股」虚拟板块同源），不合并观察名单：
   * 观察名单里的「观察中」并不是当日强势，只有真正在池子里的股票才应该被标注。
   * 独立于板块成分股取数，不写板块缓存、不弹空池警告、不动情绪风向标。
   */
  const [strongTagByCode, setStrongTagByCode] = useState<Record<string, string>>({});
  const strongTagDateRef = React.useRef('');
  const strongTagLoadedDateRef = React.useRef<string | null>(null);
  const { run: runLoadStrongTags } = useRequest(
    (d: string) =>
      Helpers.Stock.LoadStrongPoolStocks(d, { autoBackup: false, allowTushareFallback: false }),
    {
      throwOnError: true,
      manual: true,
      onSuccess: (list, params) => {
        // 训练日/日期已经切走：这一份属于上一日，丢弃
        if (String((params as any)?.[0] || '') !== strongTagDateRef.current) {
          return;
        }
        const byCode: Record<string, string> = {};
        ((list || []) as Helpers.Stock.StrongPoolStock[]).forEach((item) => {
          const code = codeOfListItem(item);
          if (code && byCode[code] === undefined) {
            byCode[code] = String(item?.reason || '');
          }
        });
        setStrongTagByCode(byCode);
      },
      onError: () => setStrongTagByCode({}),
    }
  );
  /** 同一交易日只加载一次；先看强势股板块再切到普通板块、或训练日变化时重新加载 */
  const strongTagDate = trainDay || dayjs().format('YYYYMMDD');
  useEffect(() => {
    if (isVirtualPoolBoard || strongTagLoadedDateRef.current === strongTagDate) {
      return;
    }
    strongTagLoadedDateRef.current = strongTagDate;
    strongTagDateRef.current = strongTagDate;
    setStrongTagByCode({});
    runLoadStrongTags(strongTagDate);
  }, [isVirtualPoolBoard, strongTagDate, runLoadStrongTags]);

  /**
   * 虚拟板块「强势股」的取数
   *
   * 池子按「交易日」整份返回：训练模式用训练日，非训练模式用当天。
   * 与板块成分股一致：空结果不覆盖旧缓存，返回后重建合并列表；训练日切走后丢弃上一日的返回。
   */
  const strongPoolDateRef = React.useRef('');
  const { run: runGetStrongPool } = useRequest(Helpers.Stock.LoadStrongPoolStocksWithVane, {
    throwOnError: true,
    manual: true,
    onError: () => {
      delete refreshingBoardsRef.current[STRONG_POOL_SECID];
    },
    onSuccess: (data, params) => {
      delete refreshingBoardsRef.current[STRONG_POOL_SECID];
      const requested = String((params as any)?.[0] || '');
      if (requested && requested !== strongPoolDateRef.current) {
        // 训练日/日期已经切走：这一份属于上一日，丢弃
        return;
      }
      // 当日情绪风向标（没重建过的日期为 null，列表就不标记）
      setWindVane(data?.windVane || null);
      const fetched = ((data?.stocks || []) as Helpers.Stock.StrongPoolStock[]).map(strongPoolToDetail);
      if (fetched.length) {
        boardStocksCacheRef.current[STRONG_POOL_SECID] = fetched;
      } else if (!boardStocksCacheRef.current[STRONG_POOL_SECID]) {
        boardStocksCacheRef.current[STRONG_POOL_SECID] = [];
        message.warning({
          content:
            `强势股池 ${requested || '当日'} 没有数据：东财强势股池只保留最近约 10 个交易日，` +
            `更早的日期需要用 Tushare 日线重建（当日涨停 ∪ 60日新高），请检查 Tushare 数据源后重试。`,
          duration: 8,
        });
      }
      if (effectiveSecidsRef.current.indexOf(STRONG_POOL_SECID) === -1) {
        return;
      }
      rebuildStocksFromBoards();
      if (klineFilterActive) {
        scheduleKlineFilter();
      }
    },
  });

  /**
   * 虚拟板块「涨停股票」的取数（与「涨停股票」tab / ZTList 同源）
   *
   * 按交易日整份拉取东财涨停池；训练模式用训练日，非训练模式用当天。
   */
  const ztPoolDateRef = React.useRef('');
  const { run: runGetZTPool } = useRequest(Services.Stock.GeZTStocks, {
    throwOnError: true,
    manual: true,
    onError: () => {
      delete refreshingBoardsRef.current[ZT_POOL_SECID];
    },
    onSuccess: (data, params) => {
      delete refreshingBoardsRef.current[ZT_POOL_SECID];
      const requested = String((params as any)?.[1] || '');
      if (requested && requested !== ztPoolDateRef.current) {
        // 训练日/日期已经切走：这一份属于上一日，丢弃
        return;
      }
      const fetched = (((data as any)?.arr || []) as Stock.ZTItem[]).map(ztPoolToDetail);
      if (fetched.length) {
        boardStocksCacheRef.current[ZT_POOL_SECID] = fetched;
      } else if (!boardStocksCacheRef.current[ZT_POOL_SECID]) {
        boardStocksCacheRef.current[ZT_POOL_SECID] = [];
        message.warning({
          content: `涨停股票池 ${requested || '当日'} 没有数据，请检查日期或稍后重试。`,
          duration: 5,
        });
      }
      if (effectiveSecidsRef.current.indexOf(ZT_POOL_SECID) === -1) {
        return;
      }
      rebuildStocksFromBoards();
      if (klineFilterActive) {
        scheduleKlineFilter();
      }
    },
  });

  /**
   * 「排除科创板+北交所」「市值区间」后的板块股票池
   *
   * 选股漏斗各步（龙头识别 / 排雷 / 择时 / 主力建仓）、K线过滤、列表展示与评分池
   * 统一以它为准：被筛掉的标的不进入后续分析请求，也不会出现在列表或评分结果里。
   */
  const poolStocks = React.useMemo(() => {
    let list = excludeStarBse ? stocks.filter((s) => !isStarOrBseCode(s.code)) : stocks;
    // 虚拟板块（强势股 / 涨停股票）以池子原样为准，不用默认市值区间再裁一遍
    if (marketCapFilterEnabled && !isVirtualPoolBoard) {
      list = list.filter((s) => inMarketCapRange(s, marketCapRange.min, marketCapRange.max));
    }
    return list;
  }, [stocks, excludeStarBse, marketCapFilterEnabled, marketCapRange, isVirtualPoolBoard]);

  /**
   * 股票代码 -> 流通市值（亿元）：短线评分结果列表「流通市值」列的数据源
   *
   * 评分结果行本身不带市值：`circMv` 只用于量能维度打分，不会写进结果行，
   * 所以这里从当前股票池快照（板块成分股 / 强势股池的 `lt`，单位亿元）按代码补齐，
   * 口径与工具栏「市值区间」筛选使用的 `marketCapYiOf` 完全一致。
   */
  const marketCapYiByCode = React.useMemo<Record<string, number | undefined>>(() => {
    const map: Record<string, number | undefined> = {};
    const put = (item: any) => {
      const code = codeOfListItem(item);
      if (!code || map[code] !== undefined) {
        return;
      }
      const yi = marketCapYiOf(item);
      // 池子里没有市值时会补 0，0 亿不是有效值，宁可显示 --
      if (yi !== undefined && yi > 0) {
        map[code] = yi;
      }
    };
    (poolStocks as any[]).forEach(put);
    (stocks as any[]).forEach(put);
    return map;
  }, [stocks, poolStocks]);

  /**
   * 收藏股流通市值兜底
   *
   * 收藏的股票可以不在当前板块列表里，上面的快照 map 取不到它们，
   * 结果列的市值就会是 "--"。这里按代码批量补一次详情接口的 lt（亿元）。
   */
  const [favoriteCapByCode, setFavoriteCapByCode] = useState<Record<string, number>>({});
  const favoriteCapRequestedRef = React.useRef<Set<string>>(new Set());
  const marketCapYiByCodeRef = React.useRef(marketCapYiByCode);
  marketCapYiByCodeRef.current = marketCapYiByCode;

  useEffect(() => {
    const missing = (favoriteCodes || [])
      .map((c) => String(c || '').trim())
      .filter(
        (c) => c && marketCapYiByCodeRef.current[c] === undefined && !favoriteCapRequestedRef.current.has(c)
      );
    if (!missing.length) {
      return () => {};
    }
    // 每只只请求一次：接口失败或没给市值时不要跟着实时刷新反复请求
    missing.forEach((c) => favoriteCapRequestedRef.current.add(c));
    let canceled = false;
    Services.Tushare.GetDetailsFromTushareBatch(
      missing.map((c) => (c.startsWith('6') ? `1.${c}` : `0.${c}`))
    )
      .then((details) => {
        if (canceled) {
          return;
        }
        const caps: Record<string, number> = {};
        (details || []).forEach((d, i) => {
          const yi = marketCapYiOf(d);
          if (yi !== undefined && yi > 0 && missing[i]) {
            caps[missing[i]] = yi;
          }
        });
        if (Object.keys(caps).length) {
          setFavoriteCapByCode((prev) => ({ ...prev, ...caps }));
        }
      })
      .catch((e: any) => {
        console.warn('[短线评分] 收藏股票流通市值补全失败:', e?.message || e);
      });
    return () => {
      canceled = true;
    };
  }, [favoriteCodes]);

  /** 股票代码 -> 观察名单权重标记：短线评分结果行按当前股票池快照补齐 */
  const watchlistMetaByCode = React.useMemo<Record<string, StrongWatchlistMeta>>(() => {
    const map: Record<string, StrongWatchlistMeta> = {};
    const put = (item: any) => {
      const meta = item?.watchlist as StrongWatchlistMeta | undefined;
      const code = codeOfListItem(item);
      if (meta && code && !map[code]) map[code] = meta;
    };
    (poolStocks as any[]).forEach(put);
    (stocks as any[]).forEach(put);
    return map;
  }, [stocks, poolStocks]);

  const { run: runGetIndustryStocks } = useRequest(GetIndustryStocksFromTushare, {
    throwOnError: true,
    manual: true,
    onError: (e, params) => {
      const requestedSecid = String((params as any)?.[0] || '');
      if (requestedSecid) {
        delete refreshingBoardsRef.current[requestedSecid];
      }
      console.error(`[板块成分股] 申万行业拉取失败：secid=${requestedSecid || '--'}`, e);
      message.error({
        content: `申万行业成分股拉取失败（${requestedSecid || '--'}）：${(e as any)?.message || String(e)}`,
        key: `board-stock-error-${requestedSecid}`,
        duration: 6,
      });
    },
    onSuccess: (data, params) => {
      const requestedSecid = String((params as any)?.[0] || '');
      if (!requestedSecid) {
        return;
      }
      // 该板块这一轮「重新拉取」已返回（失败时由 onError 打点）
      delete refreshingBoardsRef.current[requestedSecid];
      // 多板块：先把该板块的列表存入缓存（空结果不覆盖旧缓存，避免列表变空/名称退化成代码）
      const fetched = (data?.stocks || []) as Stock.DetailItem[];
      if (fetched.length) {
        boardStocksCacheRef.current[requestedSecid] = fetched;
      } else if (!boardStocksCacheRef.current[requestedSecid]) {
        boardStocksCacheRef.current[requestedSecid] = [];
      }
      if (effectiveSecidsRef.current.indexOf(requestedSecid) === -1) {
        return;
      }
      rebuildStocksFromBoards();
      if (klineFilterActive) {
        scheduleKlineFilter();
      }
    },
  });

  /**
   * 拉取指定板块的成分股（多板块时逐板块各发一次请求，避免节流把中间板块吞掉）
   *
   * 训练模式下强制走 Tushare 并带上训练日：只有它支持按交易日还原板块成分与当日行情
   * （东财/akshare 的成分股接口只有实时快照，切训练日会看到完全一样的列表）。
   */
  const loadBoardsStocks = useCallback(
    (secids: string[]) => {
      const source = ontrain ? SHORT_SCORE_SOURCE : kLineApiSourceSetting;
      const date = trainDay || undefined;
      /**
       * 成分股名单查不到时允许退回最新快照（行业 + 概念都开）
       *
       * 东财 dc_member 历史快照约从 2025-05-30 才开始；非训练模式按「今天」查时，
       * 当天的成分快照也可能还没生成（日志里表现为返回 0 只、板块一直空表）。
       * 退回只换名单，行情仍按目标交易日取（python 侧保证），不会带出未来价格。
       */
      const latestMembers = true;
      secids.forEach((s) => {
        if (!s) {
          return;
        }
        if (isZTPoolSecid(s)) {
          // 虚拟板块「涨停股票」：与 ZTList 同源，按交易日整份拉取东财涨停池
          const poolDate = date || dayjs().format('YYYYMMDD');
          ztPoolDateRef.current = poolDate;
          runGetZTPool(ZT_POOL_PAGE_SIZE, poolDate);
        } else if (isStrongPoolSecid(s)) {
          // 虚拟板块「强势股」：与「强势股票」tab 的默认查询同口径——
          // 显式日期（训练日 / 今天）、不读 QSList 备份、不自动回退到前一交易日或 Tushare 重建，
          // 否则这里会看到早上/昨天的池子，而 tab 页面刷新后是最新东财池。
          const poolDate = date || dayjs().format('YYYYMMDD');
          strongPoolDateRef.current = poolDate;
          const options = { autoBackup: false, allowTushareFallback: false };
          runGetStrongPool(poolDate, options);
        } else if (isSWIndustryCode(s)) {
          // 申万二级行业代码，使用 Tushare index_member 接口（支持按日期还原历史成分）
          runGetIndustryStocks(s, date);
        } else {
          // 东财/同花顺板块代码：Tushare 源按训练日取，其它源为实时快照
          runGetStocks(source, s, 200, date, { latestMembers });
        }
      });
    },
    [ontrain, trainDay, kLineApiSourceSetting, bktype, runGetIndustryStocks, runGetStocks, runGetStrongPool, runGetZTPool]
  );

  /**
   * 强制重新拉取「已选板块」的成分股，并等这一批请求全部返回
   *
   * 点「短线评分」时要用最新的成分股重算：只用缓存会漏掉新进榜的股票，
   * 也会把已经调出板块的股票继续算一遍。
   * 失败的板块保留原缓存（onSuccess 里「空结果不覆盖旧缓存」同样生效），不会把列表清空。
   *
   * @returns 是否在超时前全部返回（超时返回 false，调用方用现有缓存兜底）
   */
  const refreshBoardsStocks = useCallback(
    async (timeoutMs = 30000) => {
      const secids = effectiveSecidsRef.current.filter(Boolean);
      if (!secids.length) {
        return true;
      }
      const pending = refreshingBoardsRef.current;
      secids.forEach((s) => {
        pending[s] = true;
      });
      console.log(`[短线评分] 重新拉取板块成分股：${secids.join('、')}`);
      loadBoardsStocks(secids);
      const deadline = Date.now() + timeoutMs;
      while (secids.some((s) => pending[s]) && Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      const allDone = !secids.some((s) => pending[s]);
      secids.forEach((s) => {
        delete pending[s];
      });
      if (!allDone) {
        console.warn('[短线评分] 重新拉取成分股超时，本次评分沿用现有列表');
      }
      return allDone;
    },
    [loadBoardsStocks]
  );

  /**
   * 训练日切换 → 清空板块成分股缓存并按新训练日重拉
   *
   * 成分股缓存是按板块 secid 存的（不带日期），不清空会一直复用旧训练日那一份，
   * 表现为「切训练日后股票列表完全没变」。
   */
  const prevTrainDayForBoardsRef = React.useRef(trainDay);
  useEffect(() => {
    const prev = prevTrainDayForBoardsRef.current;
    prevTrainDayForBoardsRef.current = trainDay;
    if (prev === trainDay) {
      return;
    }
    boardStocksCacheRef.current = {};
    const secids = effectiveSecidsRef.current;
    if (!secids.length) {
      return;
    }
    console.log(`[板块] 训练日 ${prev || '--'} → ${trainDay || '--'}：重新拉取板块成分股`);
    loadBoardsStocks(secids);
  }, [trainDay, loadBoardsStocks]);

  /** 已选板块的成分股是否都已就绪（缓存里都有）；「只看题材」按展开后的板块逐个检查 */
  const boardsReady = useCallback(() => {
    const secids = effectiveSecidsRef.current;
    // 没选板块：没有要等的板块数据（交易模式仍能用收藏的股票跑评分/当日形态）
    if (!secids.length) {
      return true;
    }
    return secids.every((s) => boardStocksCacheRef.current[s] !== undefined);
  }, []);

  /** 用各板块缓存的成分股重建「合并股票列表」与「股票→所属板块」映射 */
  const rebuildStocksFromBoards = useCallback(() => {
    const secids = effectiveSecidsRef.current;
    const merged: Stock.DetailItem[] = [];
    const seen = new Set<string>();
    const membership: Record<string, string[]> = {};
    secids.forEach((secid) => {
      const list = boardStocksCacheRef.current[secid];
      if (!list) {
        return;
      }
      list.forEach((s) => {
        const code = s.code;
        if (!membership[code]) {
          membership[code] = [];
        }
        if (membership[code].indexOf(secid) === -1) {
          membership[code].push(secid);
        }
        if (!seen.has(code)) {
          seen.add(code);
          merged.push(s);
        }
      });
    });
    setStockBoardSecidsMap(membership);
    setStocks(merged);
    // 同步快照：重新拉取成分股后（state 还没刷新）就能按最新列表构建评分池
    boardSnapshotRef.current = { stocks: merged, membership };
    stocksBoardRef.current = boardsKeyRef.current;
    return merged;
  }, []);

  /** K线过滤的防抖定时器：多板块逐个返回时，只在「最后一次返回」后跑一次过滤 */
  const klineFilterTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * 触发一次 K线过滤（防抖 400ms）
   *
   * 多板块（尤其「只看题材」展开成几十个板块）逐个返回时，每返回一个就跑一次全量过滤会卡死；
   * 用防抖合并成一次，且定时器到点后用缓存重建最新合并结果，保证过滤的是完整股票池。
   */
  const scheduleKlineFilter = useCallback(() => {
    if (klineFilterTimerRef.current) {
      clearTimeout(klineFilterTimerRef.current);
    }
    klineFilterTimerRef.current = setTimeout(() => {
      klineFilterTimerRef.current = null;
      const list = rebuildStocksFromBoards();
      // 与 poolStocks 保持同一口径（排除科创/北交 + 市值区间；纯虚拟板块跳过市值过滤）
      const base = list.filter(
        (s) =>
          (!excludeStarBse || !isStarOrBseCode(s.code)) &&
          (!marketCapFilterEnabled || isVirtualPoolBoard || inMarketCapRange(s, marketCapRange.min, marketCapRange.max))
      );
      setFiltering(true);
      runFilterStocks(
        base.map((s) => s.secid),
        ftypes,
        fdays,
        maPeriods,
        maBand
      );
    }, 400);
  }, [
    rebuildStocksFromBoards,
    excludeStarBse,
    marketCapFilterEnabled,
    marketCapRange,
    isVirtualPoolBoard,
    ftypes,
    fdays,
    maPeriods,
    maBand,
    runFilterStocks,
  ]);

  useEffect(
    () => () => {
      if (klineFilterTimerRef.current) {
        clearTimeout(klineFilterTimerRef.current);
      }
    },
    []
  );

  useWorkDayTimeToDo(
    () => {
      const secids = effectiveSecidsRef.current;
      // 「只看题材 / 只看概念」会展开成几十个板块：定时刷新时只补拉还没缓存的，
      // 否则每 6 秒对几十个板块各发一次请求，接口会直接被限流
      // 虚拟板块（强势股 / 涨停股票）按交易日整份返回，不需要定时重拉（切训练日时由上面的 effect 整份刷新）
      const targets = (
        selectedSecidsRef.current.some(isPseudoBoardSecid)
          ? secids.filter((s) => boardStocksCacheRef.current[s] === undefined)
          : secids
      ).filter((s) => !isVirtualPoolSecid(s));
      loadBoardsStocks(targets);
    },
    active ? CONST.DEFAULT.STOCK_TREND_DELAY : null
  );
  const onPageChange = useCallback((page: number) => {
    setCurrentPage(page);
  }, []);

  // ========== 龙头股识别 ==========
  const handleFilterLeaders = useCallback(async () => {
    if (leaderLoading) {
      isLeaderPausedRef.current = true;
      return;
    }
    // 龙头识别按「单个板块」进行：多板块时取第一个真实板块（虚拟板块没有板块指数，跳过它）
    const primarySecid = effectiveSecidsRef.current.find((s) => !isVirtualPoolSecid(s)) || secid;
    if (!primarySecid || isVirtualPoolSecid(primarySecid)) {
      console.log('[龙头股] 请先选择一个真实板块/行业');
      message.warning('虚拟板块没有板块指数，「龙头识别」请同时选择一个真实板块');
      return;
    }

    if (leaderIndexRef.current === 0 || leaderIndexRef.current >= leaderData.length) {
      setLeaderData([]);
      setLeaderDisplayCount(0);
      leaderIndexRef.current = 0;
    }

    isLeaderPausedRef.current = false;
    setLeaderLoading(true);
    setLeaderProgress(0);
    setDisplayMode('leaders');
    setCurrentPage(1);

    try {
      const today = dayjs().format('YYYYMMDD');
      // 如果是申万行业代码，直接传入；否则需要查找映射（简化处理：先尝试直接传入）
      const industryCode = isSWIndustryCode(primarySecid) ? primarySecid.split('.').pop() || primarySecid : primarySecid;
      console.log(`[龙头股] 开始识别 ${industryCode} 的龙头...`);

      const result = await GetIndustryLeadersFromTushare(industryCode, today, 20);
      if (!result.leaders || result.leaders.length === 0) {
        console.log('[龙头股] 没有识别到龙头股票');
        setLeaderLoading(false);
        return;
      }

      // 排除科创板+北交所：后端返回的候选龙头里可能包含，这里统一过滤
      const allData = excludeStarBse
        ? result.leaders.filter((d: any) => !isStarOrBseCode(String(d?.ts_code || d?.code || '').split('.')[0]))
        : result.leaders;
      if (!allData.length) {
        console.log('[龙头股] 排除科创板/北交所后没有可显示的标的');
        return;
      }
      console.log(`[龙头股] 获取到 ${allData.length} 只候选龙头，开始显示...`);
      setLeaderData(allData);

      const batchSize = 2;
      const total = allData.length;
      for (let i = leaderIndexRef.current; i < total; i += batchSize) {
        if (isLeaderPausedRef.current) {
          leaderIndexRef.current = i;
          break;
        }
        const end = Math.min(i + batchSize, total);
        setLeaderDisplayCount(end);
        leaderIndexRef.current = end;
        setLeaderProgress(Math.round((end / total) * 100));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      if (!isLeaderPausedRef.current) {
        leaderIndexRef.current = 0;
        setLeaderProgress(100);
        console.log(`[龙头股] 完成，共 ${allData.length} 只候选龙头`);
      }
    } catch (e) {
      console.error('龙头股识别失败:', e);
    } finally {
      setLeaderLoading(false);
    }
  }, [leaderLoading, leaderData.length, secid, excludeStarBse]);

  // ========== 排雷过滤 ==========
  const handleRiskFilter = useCallback(async () => {
    if (riskLoading) {
      isRiskPausedRef.current = true;
      return;
    }
    // 获取当前显示的股票列表的 ts_code
    const currentStocks = displayMode === 'leaders'
      ? leaderData.slice(0, leaderDisplayCount).map((d: any) => d.ts_code)
      : poolStocks.map((s) => {
          const code = s.secid.split('.').pop() || s.secid;
          return code.startsWith('6') ? `${code}.SH` : `${code}.SZ`;
        });

    if (currentStocks.length === 0) {
      console.log('[排雷] 没有可排雷的股票');
      return;
    }

    if (riskIndexRef.current === 0 || riskIndexRef.current >= riskData.length) {
      setRiskData([]);
      setRiskDisplayCount(0);
      riskIndexRef.current = 0;
    }

    isRiskPausedRef.current = false;
    setRiskLoading(true);
    setRiskProgress(0);
    setDisplayMode('risk');
    setCurrentPage(1);

    try {
      const today = dayjs().format('YYYYMMDD');
      console.log(`[排雷] 开始对 ${currentStocks.length} 只股票排雷...`);

      const result = await RiskFilterStocksFromTushare(today, currentStocks, {
        min_circ_mv: 30,
        max_circ_mv: 600,
        max_decline_from_high: 12,
      });
      if (!result.results || result.results.length === 0) {
        console.log('[排雷] 排雷结果为空');
        setRiskLoading(false);
        return;
      }

      const allData = result.results;
      setRiskData(allData);

      const batchSize = 3;
      const total = allData.length;
      for (let i = riskIndexRef.current; i < total; i += batchSize) {
        if (isRiskPausedRef.current) {
          riskIndexRef.current = i;
          break;
        }
        const end = Math.min(i + batchSize, total);
        setRiskDisplayCount(end);
        riskIndexRef.current = end;
        setRiskProgress(Math.round((end / total) * 100));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      if (!isRiskPausedRef.current) {
        riskIndexRef.current = 0;
        setRiskProgress(100);
        console.log(`[排雷] 完成，通过: ${allData.filter((d: any) => d.passed).length}/${allData.length}`);
      }
    } catch (e) {
      console.error('排雷过滤失败:', e);
    } finally {
      setRiskLoading(false);
    }
  }, [riskLoading, riskData.length, displayMode, leaderData, leaderDisplayCount, poolStocks]);

  // ========== 择时信号 ==========
  const handleCheckSignals = useCallback(async () => {
    if (signalLoading) {
      isSignalPausedRef.current = true;
      return;
    }
    // 获取当前已通过排雷的股票，或当前显示的股票
    const currentStocks = displayMode === 'risk'
      ? riskData.filter((d: any) => d.passed).map((d: any) => d.ts_code)
      : displayMode === 'leaders'
        ? leaderData.slice(0, leaderDisplayCount).map((d: any) => d.ts_code)
        : poolStocks.map((s) => {
            const code = s.secid.split('.').pop() || s.secid;
            return code.startsWith('6') ? `${code}.SH` : `${code}.SZ`;
          });

    if (currentStocks.length === 0) {
      console.log('[择时] 没有可检查的股票');
      return;
    }

    if (signalIndexRef.current === 0 || signalIndexRef.current >= signalData.length) {
      setSignalData([]);
      setSignalDisplayCount(0);
      signalIndexRef.current = 0;
    }

    isSignalPausedRef.current = false;
    setSignalLoading(true);
    setSignalProgress(0);
    setDisplayMode('signals');
    setCurrentPage(1);

    try {
      const today = dayjs().format('YYYYMMDD');
      console.log(`[择时] 开始对 ${currentStocks.length} 只股票检查信号...`);

      const result = await CheckBuySignalsFromTushare(today, currentStocks, {
        strategy: 'both',
        breakout_volume_ratio: 1.5,
      });
      if (!result.results || result.results.length === 0) {
        console.log('[择时] 信号检查结果为空');
        setSignalLoading(false);
        return;
      }

      const allData = result.results;
      setSignalData(allData);

      const batchSize = 3;
      const total = allData.length;
      for (let i = signalIndexRef.current; i < total; i += batchSize) {
        if (isSignalPausedRef.current) {
          signalIndexRef.current = i;
          break;
        }
        const end = Math.min(i + batchSize, total);
        setSignalDisplayCount(end);
        signalIndexRef.current = end;
        setSignalProgress(Math.round((end / total) * 100));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      if (!isSignalPausedRef.current) {
        signalIndexRef.current = 0;
        setSignalProgress(100);
        console.log(`[择时] 完成，有信号: ${allData.filter((d: any) => d.has_signal).length}/${allData.length}`);
      }
    } catch (e) {
      console.error('择时信号检查失败:', e);
    } finally {
      setSignalLoading(false);
    }
  }, [signalLoading, signalData.length, displayMode, riskData, leaderData, leaderDisplayCount, poolStocks]);

  // ========== 主力建仓过滤 ==========
  const handleMainInFilter = useCallback(async () => {
    if (mainInLoading) {
      isMainInPausedRef.current = true;
      return;
    }
    // 获取当前显示的股票列表
    const currentStocks = displayMode === 'signals'
      ? signalData.filter((d: any) => d.has_signal).map((d: any) => d.ts_code)
      : displayMode === 'risk'
        ? riskData.filter((d: any) => d.passed).map((d: any) => d.ts_code)
        : displayMode === 'leaders'
          ? leaderData.slice(0, leaderDisplayCount).map((d: any) => d.ts_code)
          : poolStocks.map((s) => {
              const code = s.secid.split('.').pop() || s.secid;
              return code.startsWith('6') ? `${code}.SH` : `${code}.SZ`;
            });

    if (currentStocks.length === 0) {
      console.log('[主力建仓] 没有可分析的股票');
      return;
    }

    if (mainInIndexRef.current === 0 || mainInIndexRef.current >= mainInData.length) {
      setMainInData([]);
      setMainInDisplayCount(0);
      mainInIndexRef.current = 0;
    }

    isMainInPausedRef.current = false;
    setMainInLoading(true);
    setMainInProgress(0);
    setDisplayMode('mainIn');
    setCurrentPage(1);

    try {
      const today = dayjs().format('YYYYMMDD');
      console.log(`[主力建仓] 开始分析 ${currentStocks.length} 只股票...`);

      const result = await MainInFilterStocksFromTushare(today, currentStocks);
      if (!result.results || result.results.length === 0) {
        console.log('[主力建仓] 分析结果为空');
        setMainInLoading(false);
        return;
      }

      const allData = result.results;
      setMainInData(allData);

      const batchSize = 3;
      const total = allData.length;
      for (let i = mainInIndexRef.current; i < total; i += batchSize) {
        if (isMainInPausedRef.current) {
          mainInIndexRef.current = i;
          break;
        }
        const end = Math.min(i + batchSize, total);
        setMainInDisplayCount(end);
        mainInIndexRef.current = end;
        setMainInProgress(Math.round((end / total) * 100));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      if (!isMainInPausedRef.current) {
        mainInIndexRef.current = 0;
        setMainInProgress(100);
        const buyCount = allData.filter((d: any) => d.buy_signal).length;
        console.log(`[主力建仓] 完成，有买入信号: ${buyCount}/${allData.length}`);
      }
    } catch (e) {
      console.error('主力建仓分析失败:', e);
    } finally {
      setMainInLoading(false);
    }
  }, [mainInLoading, mainInData.length, displayMode, signalData, riskData, leaderData, leaderDisplayCount, poolStocks]);

  /**
   * 代码 → 名称（只增不减）
   *
   * 切训练日会清空板块成分股缓存并重新拉取，这期间（或新日期下接口返回空时）stocks 里可能查不到名字，
   * 若只依赖 stocks 取名，评分结果列表就会出现「名字变成代码」。这里把见过的名字都记下来兜底。
   */
  const stockNameCacheRef = React.useRef<Record<string, string>>({});
  useEffect(() => {
    const remember = (list: any[]) => {
      (list || []).forEach((s) => {
        const code = String(s?.code || '').trim();
        const name = String(s?.name || '').trim();
        if (code && name) {
          stockNameCacheRef.current[code] = name;
        }
      });
    };
    remember(stocks as any[]);
    remember(shortScoreData as any[]);
    remember(leaderData as any[]);
    remember(riskData as any[]);
    remember(signalData as any[]);
    remember(mainInData as any[]);
  }, [stocks, shortScoreData, leaderData, riskData, signalData, mainInData]);

  /**
   * 板块维度用的「所属板块」：优先用当前选中的板块
   *
   * 短线评分是对所选板块的成分股打分，板块K线必须取自所选板块（见 selectedBoardMeta）；
   * 多个板块同时选中时取该股票命中的第一个（按选择顺序），不在任何已选板块里时退回个股手动设置的板块，
   * 两者都没有才交给 resolveBoards 用东财所属板块兜底。
   *
   * @param membership 覆盖「股票→所属板块」映射：重新拉取成分股后要用最新快照里的映射
   */
  const lookupHybkOf = useCallback(
    (code: string, membership?: Record<string, string[]>) => {
      const secid = code.startsWith('6') ? `1.${code}` : `0.${code}`;
      const manual = stockConfigsMapping[secid]?.hybk || null;
      const boardSecids = (membership || boardSnapshotRef.current.membership)[code] || [];
      const hitSecid =
        effectiveSecidsRef.current.find((sid) => boardSecids.indexOf(sid) >= 0) || boardSecids[0] || '';
      const selected = hitSecid ? selectedBoardMeta[hitSecid] : null;
      return selected || manual;
    },
    [stockConfigsMapping, selectedBoardMeta]
  );

  // ========== 当前股票池（沿用选股漏斗：优先取上一步的有效结果） ==========
  // 短线评分与「训练周期评分预计算」共用，保证预计算覆盖的正是当前要评分的这批股票
  const collectCurrentItemsRaw = useCallback((options?: { ignoreReuse?: boolean }): ShortTermScoreItem[] => {
    const lookupName = (code: string) =>
      stocks.find((s) => s.code === code)?.name || stockNameCacheRef.current[code] || '';
    const lookupHybk = lookupHybkOf;
    if (displayMode === 'mainIn') {
      return mainInData.filter((d: any) => d.buy_signal).map((d: any) => {
        const code = d.ts_code.split('.')[0];
        return { code, name: d.name || lookupName(code), circMv: Number(d.circ_mv) || undefined, hybk: lookupHybk(code) };
      });
    }
    if (displayMode === 'signals') {
      return signalData.filter((d: any) => d.has_signal).map((d: any) => {
        const code = d.ts_code.split('.')[0];
        return { code, name: lookupName(code), hybk: lookupHybk(code) };
      });
    }
    if (displayMode === 'risk') {
      return riskData.filter((d: any) => d.passed).map((d: any) => {
        const code = d.ts_code.split('.')[0];
        return { code, name: lookupName(code), hybk: lookupHybk(code) };
      });
    }
    if (displayMode === 'leaders') {
      return leaderData.slice(0, leaderDisplayCount).map((d: any) => {
        const code = d.ts_code.split('.')[0];
        return { code, name: lookupName(code), hybk: lookupHybk(code) };
      });
    }
    if (
      !options?.ignoreReuse &&
      displayMode === 'shortScore' &&
      shortScoreCodesRef.current.length &&
      shortScorePoolRef.current === boardsKeyRef.current
    ) {
      // 评分结果展示中再次评分：沿用上一次的股票池（仅限同一组板块）。
      // （不这样做会退回「当前板块全部股票」，与「预计算训练评分」覆盖的股票池不一致，
      //   多出来的股票只能现算，表现为「预计算过了、再点短线评分仍然很慢」。）
      // 板块组合已经变化时必须放弃沿用：否则会把上一组板块的股票当成当前板块再评一遍。
      const stockByCode = new Map((stocks as any[]).map((x) => [x.code, x]));
      return shortScoreCodesRef.current
        .filter(
          (code) =>
            !marketCapFilterEnabled ||
            inMarketCapRange(stockByCode.get(code), marketCapRange.min, marketCapRange.max)
        )
        .map((code) => {
          const s = stockByCode.get(code) as any;
          return {
            code,
            name: s?.name || lookupName(code),
            circMv: s?.lt ? s.lt * 1e8 : undefined,
            hybk: lookupHybk(code),
          };
        });
    }
    const list = poolStocks.map((s) => ({
      code: s.code,
      name: s.name,
      circMv: (s as any).lt ? (s as any).lt * 1e8 : undefined,
      hybk: lookupHybk(s.code),
    }));
    // 未选板块（或板块列表尚未就绪）时股票池为空：交易模式仍要能对收藏的股票跑评分 / 当日形态。
    // 收藏股与板块成分股同一口径：忽略「排除科创板+北交所」「市值区间」过滤。
    if (!list.length) {
      return (favoriteCodes || []).map((c) => {
        const code = String(c || '').trim();
        return { code, name: stockNameCacheRef.current[code] || '', hybk: lookupHybk(code) };
      });
    }
    return list;
  }, [
    stocks,
    poolStocks,
    favoriteCodes,
    lookupHybkOf,
    displayMode,
    mainInData,
    signalData,
    riskData,
    leaderData,
    leaderDisplayCount,
    marketCapFilterEnabled,
    marketCapRange,
  ]);

  /**
   * 评分池：在「当前股票池」基础上按「排除科创板+北交所」「市值区间」过滤
   * （短线评分与训练周期预计算都用它，保证预计算覆盖的正是要评分的这批股票）
   */
  const collectCurrentItems = useCallback((options?: { ignoreReuse?: boolean }): ShortTermScoreItem[] => {
    const list = collectCurrentItemsRaw(options);
    if (!excludeStarBse) {
      return list;
    }
    return list.filter((i) => !isStarOrBseCode(i.code));
  }, [collectCurrentItemsRaw, excludeStarBse]);

  /**
   * 按「刚重新拉取的板块成分股快照」构建评分池（点「短线评分」用）
   *
   * 不能用 collectCurrentItems：它的闭包拿的是点击那一刻的 stocks，
   * 重新拉取后的新列表此时还没渲染进 state，按它取会评到旧列表。
   *
   * 另外把「已收藏」但不在新列表里的股票补进来一起重算：
   * 收藏的股票忽略市值/板块筛选，换板块或调出成分股后仍要参与评分。
   */
  const collectItemsFromBoardSnapshot = useCallback((): ShortTermScoreItem[] => {
    const { stocks: list, membership } = boardSnapshotRef.current;
    const items = new Map<string, ShortTermScoreItem>();
    const snapshot = list as any[];
    snapshot.forEach((s) => {
      const code = String(s?.code || '').trim();
      if (!code) {
        return;
      }
      // 收藏的股票忽略「排除科创板+北交所」「市值区间」，与列表展示口径一致
      if (!favoriteSet.has(code)) {
        if (excludeStarBse && isStarOrBseCode(code)) {
          return;
        }
        if (marketCapFilterEnabled && !inMarketCapRange(s, marketCapRange.min, marketCapRange.max)) {
          return;
        }
      }
      items.set(code, {
        code,
        name: s.name || stockNameCacheRef.current[code] || '',
        circMv: s.lt ? Number(s.lt) * 1e8 : undefined,
        hybk: lookupHybkOf(code, membership),
      });
    });
    // 已收藏但不在新列表里：照样加入评分池，执行重新计分
    favoriteSet.forEach((code) => {
      const c = String(code || '').trim();
      if (!c || items.has(c)) {
        return;
      }
      items.set(c, {
        code: c,
        name: stockNameCacheRef.current[c] || stocks.find((x) => x.code === c)?.name || '',
        hybk: lookupHybkOf(c, membership),
      });
    });
    return Array.from(items.values());
  }, [favoriteSet, excludeStarBse, marketCapFilterEnabled, marketCapRange, lookupHybkOf, stocks]);

  /**
   * 补全「已收藏但不在当前板块列表里」的股票名称
   *
   * 名称缓存只记录见过的列表：收藏的股票如果长期不在所选板块里（或换过板块），
   * 评分结果列表就只剩代码。这里用批量详情接口补一次名字，失败不影响评分。
   */
  const ensureFavoriteNames = useCallback(async () => {
    // 已经知道名字的（列表里有名字 / 名称缓存里记过）不再请求
    const named = new Set<string>();
    (boardSnapshotRef.current.stocks as any[]).forEach((s) => {
      const code = String(s?.code || '').trim();
      if (code && String(s?.name || '').trim()) {
        named.add(code);
      }
    });
    Object.keys(stockNameCacheRef.current).forEach((c) => {
      if (stockNameCacheRef.current[c]) {
        named.add(c);
      }
    });
    const missing = (favoriteCodes || [])
      .map((c) => String(c || '').trim())
      .filter((c) => c && !named.has(c));
    if (!missing.length) {
      return;
    }
    try {
      const details = await Services.Tushare.GetDetailsFromTushareBatch(
        missing.map((c) => (c.startsWith('6') ? `1.${c}` : `0.${c}`))
      );
      (details || []).forEach((d, i) => {
        const name = String(d?.name || '').trim();
        if (name && missing[i]) {
          stockNameCacheRef.current[missing[i]] = name;
        }
      });
      console.log(`[短线评分] 补全收藏股票名称 ${missing.length} 只`);
    } catch (e: any) {
      console.warn('[短线评分] 收藏股票名称补全失败:', e?.message || e);
    }
  }, [favoriteCodes]);

  /**
   * 等「已选板块」的股票列表全部加载完成
   *
   * 板块切换 / 增删板块后立刻点「交易模式 / 当日形态」时，部分板块的列表还在请求中，
   * 直接用它就会漏评或评出上一组板块的股票；这里等到全部就绪再开跑。
   * @returns 是否已就绪（超时返回 false，调用方提示用户稍后再试）
   */
  const waitBoardStocks = useCallback(async (timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    if (!boardsReady()) {
      console.log('[板块] 板块股票列表仍在加载，等就绪后再开始评分...');
    }
    while (!boardsReady() && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return boardsReady();
  }, [boardsReady]);

  // ========== 短线评分 ==========
  /**
   * 表头勾选过滤生效时的形态识别候选池（股票代码集合）
   *
   * 在 displayList 计算完之后赋值（见下方），评分流程通过 ref 读取：
   * 勾选K线形态 / RSI形态 / 买入信号 / 板块后，「交易模式 / 当日形态」只处理列表可见的股票。
   * null = 没有勾选过滤，沿用原来的全量池口径。
   */
  const scorePoolCodesRef = React.useRef<Set<string> | null>(null);

  /**
   * 执行短线评分
   *
   * @param candidateItems 可选：指定候选股票池。训练日推进自动更新时传入「当前结果列表」，
   *                       与「当日形态」的候选池保持一致；不传则取当前板块的全部股票。
   */
  const handleShortScore = useCallback(async (candidateItems?: ShortTermScoreItem[]) => {
    if (shortScoreLoading || scoreStartingRef.current) {
      isShortScorePausedRef.current = true;
      return;
    }
    // 没选板块也放行：交易模式始终显示收藏的股票（候选池=板块成分股+收藏股）；
    // 完全没得评（无板块且无收藏）才提示
    if (!selectedSecidsRef.current.length && !(favoriteCodes || []).length) {
      message.warning('请先选择板块，或先收藏股票');
      return;
    }
    /**
     * 评分基准日口径（训练模式）
     *
     * 训练日当天的完整日K是「收盘后」的数据，分时推进还没走完 15:00 时不能用：
     * - 未开始推进 / 推进中 → 'prevDay'：按上一交易日的日K算分（K线形态由时间推进单独更新）；
     * - 推进到 15:00 收盘 → 'trainDay'：按训练日当天数据算分。
     * 非训练模式没有「未来数据」问题，始终按行情最后交易日。
     */
    const scoreDayMode: 'trainDay' | 'prevDay' = ontrain && !timeFinished ? 'prevDay' : 'trainDay';
    const modeChanged = shortScoreModeRef.current !== scoreDayMode;
    shortScoreModeRef.current = scoreDayMode;
    const trainDateChanged = ontrain && !!trainDate && shortScoreTrainDate !== trainDate;
    if (trainDateChanged || modeChanged) {
      shortScoreRemainingRef.current = [];
      isShortScorePausedRef.current = false;
    }
    /**
     * 是否「全新一轮评分」
     *
     * - 传入 candidateItems（指定候选池）时沿用原逻辑，不重拉成分股；
     * - 暂停后再次点击是「继续剩余队列」，同样不重拉，否则会打乱暂停续跑；
     * - 训练日已经推进（上一轮是上一交易日算的）：**强制开新一轮**——丢掉旧队列，
     *   重新拉取板块成分股并按新训练日重算（训练日推进本身不再自动重算）；
     * - 评分口径变了（推进到 15:00 收盘 ↔ 未走完）：已有结果与剩余队列属于旧口径，
     *   两套口径的行混在一张表里没法看，同样强制开新一轮。
     */
    const startNewRound =
      (!candidateItems?.length && shortScoreRemainingRef.current.length === 0) || trainDateChanged || modeChanged;
    // 板块切换/增删后立刻点击：先等已选板块的股票列表到位，否则会漏评或评出上一组板块的股票。
    // 全新一轮评分则改为「强制重拉成分股」：按最新列表重算，时间点上的新进/调出股票都能反映出来。
    scoreStartingRef.current = true;
    // 重拉成分股要等网络：先置 loading，按钮上能看到「评分中」，避免点击后长时间没反应
    setShortScoreLoading(true);
    const refreshed = startNewRound ? await refreshBoardsStocks() : await waitBoardStocks();
    scoreStartingRef.current = false;
    // 重拉超时但缓存本来就是齐的：用现有列表兜底，不必中断评分
    if (!refreshed && !boardsReady()) {
      setShortScoreLoading(false);
      message.warning('板块的股票列表还在加载，请稍后再点评分');
      return;
    }
    // 板块成份股强势度：成份股列表就绪后，按「当前日期（训练模式为训练日）往前 fdays 个交易日」
    // 的窗口对整份成份股名单做横截面评分。与短线评分并行跑，结果回来后合并进结果行（见 showList），
    // 不阻塞主评分流程；暂停续跑不重算，板块切换/重算会作废上一轮的异步结果。
    if (startNewRound) {
      const strengthItems = collectItemsFromBoardSnapshot().map((i) => ({ code: i.code, name: i.name || '' }));
      const boardKey = boardsKeyRef.current;
      const round = ++strengthRoundRef.current;
      setStrengthScores({});
      setStrengthSummary(null);
      setStrengthLoading(true);
      void computeBoardStrengthScores(strengthItems, fdays, {
        shouldStop: () => round !== strengthRoundRef.current || boardKey !== boardsKeyRef.current,
        // 训练时钟未到 15:00：训练日当天的完整日K属于未来数据，基准日回退到上一交易日
        skipLastDay: ontrain && !timeFinished,
      })
        .then(({ scores, summary }) => {
          if (round !== strengthRoundRef.current || boardKey !== boardsKeyRef.current) return;
          setStrengthScores(scores);
          setStrengthSummary(summary);
        })
        .catch((e) => console.error('[强势度] 计算失败', e))
        .finally(() => {
          if (round === strengthRoundRef.current) setStrengthLoading(false);
        });
    }
    // 评分池：
    // - 传入 candidateItems（训练日推进自动更新）时用它，与「当日形态」的候选池一致；
    // - 全新一轮评分时按当前展示口径取池：
    //   · 股票列表 / 评分结果列表 → 用「刚重拉的板块成分股快照」（stocks state 还是旧列表，
    //     且已收藏但不在新列表里的股票要一并补进来重算）；
    //   · 龙头/排雷/择时/主力建仓等漏斗步骤 → 仍按该步骤的结果取池，不能退回整个板块；
    // - 暂停后继续：沿用剩余队列，不回退到板块全量股票。
    const useBoardPool =
      displayModeRef.current === 'stocks' || displayModeRef.current === 'shortScore';
    // 收藏的股票可能长期不在所选板块里：列表里没有它们的名字，先补一次名称，避免结果列表只剩代码
    if (startNewRound && useBoardPool) {
      await ensureFavoriteNames();
    }
    // 表头勾选过滤（K线形态 / RSI形态 / 买入信号 / 板块）生效时，只评列表可见的股票；收藏股照旧放行
    const favorites = new Set((favoriteCodes || []).map((c) => String(c || '')));
    const applyScorePool = (list: ShortTermScoreItem[]): ShortTermScoreItem[] => {
      const codes = scorePoolCodesRef.current;
      if (!codes) {
        return list;
      }
      const hit = list.filter((i) => codes.has(i.code) || favorites.has(i.code));
      console.log(`[短线评分] 表头勾选过滤生效，候选池 ${list.length} → ${hit.length} 只（含收藏放行）`);
      return hit;
    };
    const currentItems = candidateItems?.length
      ? candidateItems
      : startNewRound
        ? useBoardPool
          ? applyScorePool(collectItemsFromBoardSnapshot())
          : collectCurrentItems({ ignoreReuse: true })
        : [];
    // 训练日推进自动更新：强制开新一轮，不复用上一轮可能残留的暂停队列
    if (candidateItems?.length) {
      shortScoreRemainingRef.current = [];
    }

    // 暂停后恢复：继续处理剩余未评分项；全新开始：重置
    if (shortScoreRemainingRef.current.length === 0) {
      if (currentItems.length === 0) {
        console.log('[短线评分] 没有可评分的股票');
        setShortScoreLoading(false);
        if (displayModeRef.current === 'shortScore') {
          // 切板块后自动重算、而新板块没有可评分的股票：退回股票列表，别停在空的评分列表上
          setDisplayMode('stocks');
        }
        return;
      }
      setShortScoreData([]);
      setShortScoreDate('');
      // 这一轮结果属于当前训练日（非训练模式为空）：列表用它判断「评分是否已过期」
      setShortScoreTrainDate(ontrain ? trainDate : '');
      setShortScoreProgress(0);
      setShortScoreBackfill(null);
      shortScoreTotalRef.current = currentItems.length;
      shortScoreRemainingRef.current = [...currentItems];
      shortScoreCodesRef.current = currentItems.map((i) => i.code);
      // 记录这一轮结果属于哪组板块：切换板块后（onRow / 收尾里的判断）直接丢弃这一轮结果
      shortScorePoolRef.current = boardsKeyRef.current;
      shortScoreSourceRef.current = 'score';
      // 历史列：先取近 N 个交易日（口径与评分基准日一致），已有序列稍后一并刷新
      setShortScoreSeries({});
      try {
        setShortScoreDays(await resolveRecentTradingDays(SHORT_SCORE_SOURCE, shortScoreHistoryDays));
      } catch {
        setShortScoreDays([]);
      }
    }

    isShortScorePausedRef.current = false;
    isShortScoreRunningRef.current = true;
    setShortScoreLoading(true);
    setDisplayMode('shortScore');
    setCurrentPage(1);

    setShortScorePrevBase(scoreDayMode === 'prevDay');
    try {
      const computed = await computeShortTermScoreRows(shortScoreRemainingRef.current, {
        source: SHORT_SCORE_SOURCE,
        concurrency: 3,
        // 训练模式读评分序列缓存：预计算（或上一轮评分回写）已覆盖的基准日直接命中、无需逐只取数，
        // 未命中的缺口仍会现算并回写；非训练模式仍每次重算，保证「今天最新」的盘中口径。
        ignoreCache: !ontrain,
        scoreDayMode,
        shouldStop: () => isShortScorePausedRef.current,
        // 近 N 个交易日的历史列有缺口时顺带补算（列表缺哪天补哪天）
        backfillDays: shortScoreHistoryDays,
        onBackfill: ({ done: bdone, total: btotal }) => {
          if (shortScorePoolRef.current !== boardsKeyRef.current) {
            return;
          }
          setShortScoreBackfill({ done: bdone, total: btotal });
        },
        onRow: (row, item) => {
          // 从剩余队列中移除已完成的（支持暂停后恢复）
          const idx = shortScoreRemainingRef.current.findIndex((x) => x.code === item.code);
          if (idx >= 0) {
            shortScoreRemainingRef.current.splice(idx, 1);
          }
          if (shortScorePoolRef.current !== boardsKeyRef.current) {
            // 板块已切换：这一轮是上一组板块的结果，不再写入列表
            return;
          }
          setShortScoreData((prev) => [...prev, row]);
          setShortScoreProgress(Math.round(((shortScoreTotalRef.current - shortScoreRemainingRef.current.length) / shortScoreTotalRef.current) * 100));
        },
      });
      // 板块已切换时，历史列/序列属于上一组板块，不再回写
      const sameBoard = shortScorePoolRef.current === boardsKeyRef.current;
      // 记录本次结果的评分基准日：训练日推进不会自动重算，列表上要提示「这是哪天算的」
      if (sameBoard && computed.scoreDayKey) {
        const k = computed.scoreDayKey;
        setShortScoreDate(`${k.substring(0, 4)}-${k.substring(4, 6)}-${k.substring(6, 8)}`);
        // 这一行的 total 属于哪一天：分时推进没走完 15:00 时是上一交易日，不是历史列的最后一天
        setShortScoreBaseDay(k);
      }
      // 历史列交易日：优先用评分流程内部（已按训练日收敛）的交易日，避免单独取数失败导致历史列消失
      if (sameBoard && computed.recentDays.length) {
        setShortScoreDays(computed.recentDays.slice(-shortScoreHistoryDays));
      }
      // 计算完成（或暂停）后刷新评分序列，用于渲染「近 N 日评分」历史列与过滤窗口。
      // 只取历史列/过滤窗口需要的交易日：整套训练窗口的序列（股票数 × 交易日数）可能有几十 MB，
      // 全量传回渲染进程会明显拖慢点击。
      try {
        if (sameBoard) {
          const historyDays = (computed.recentDays.length ? computed.recentDays : shortScoreDays).slice(
            -shortScoreHistoryDays
          );
          setShortScoreSeries(
            await loadScoreSeries(shortScoreCodesRef.current, SHORT_SCORE_SOURCE, { dates: historyDays })
          );
        }
      } catch {
        // 读取失败不影响本次展示
      }
      if (!isShortScorePausedRef.current) {
        setShortScoreProgress(100);
        console.log(`[短线评分] 完成，共 ${shortScoreTotalRef.current} 只`);
      }
    } catch (e) {
      console.error('短线评分失败:', e);
    } finally {
      setShortScoreLoading(false);
      isShortScoreRunningRef.current = false;
    }
  }, [
    shortScoreLoading,
    collectCurrentItems,
    collectItemsFromBoardSnapshot,
    ensureFavoriteNames,
    shortScoreDays,
    shortScoreHistoryDays,
    fdays,
    refreshBoardsStocks,
    waitBoardStocks,
    boardsReady,
    ontrain,
    trainDate,
    shortScoreTrainDate,
    timeFinished,
    favoriteCodes,
  ]);

  // ========== 当日形态（只更新「只依赖K线」的 K线形态 + RSI） ==========
  // 盘中（或收盘后数据源还没生成当日日K）时，短线评分拿不到基准日的日K，当日列只显示 --。
  // 只针对「当前过滤结果的全部股票」（不分页；含表头勾选过滤——勾选形态/买入信号/板块后候选池随之收缩）逐只取当日分时合成一根当日K线，
  // 算「K线形态 / 阴阳 / 是否放量」与「RSI」，不跑完整评分流程（不取指数分时 / 板块 / 资金 / 涨跌比）；
  // 当前交易日的评分列显示 -- 。是否交易日直接查交易日历；当日日K生成后再点一次即可用官方口径覆盖。
  // 注意：这里刻意不用 useCallback —— 它要引用声明在后面的 visibleShowList，
  // 普通函数在「调用时」才求值，因此不会踩到 TDZ。
  const handleTodayScore = async () => {
    if (todayScoreLoading || scoreStartingRef.current) {
      // 再次点击视为暂停：当前股票算完后停止（已算完的结果保留在列表里）
      isTodayScorePausedRef.current = true;
      return;
    }
    // 没选板块也放行：对收藏的股票（交易模式评分结果）跑当日形态
    if (!selectedSecidsRef.current.length && !(favoriteCodes || []).length) {
      message.warning('请先选择板块，或先收藏股票');
      return;
    }
    // 板块切换/增删后立刻点击：先等已选板块的股票列表到位，否则会处理上一组板块的股票
    scoreStartingRef.current = true;
    const boardReady = await waitBoardStocks();
    scoreStartingRef.current = false;
    if (!boardReady) {
      message.warning('板块的股票列表还在加载，请稍后再试');
      return;
    }
    // 评分池永远取「整个板块池」（忽略沿用）：被展示类过滤（RSI评分过滤 / 短线评分过滤）裁剪过的池子
    // 一旦写进 shortScoreCodesRef，后续「短线评分」也会沿用被裁剪的池子，列表就永久缩窄、取消勾选也恢复不了。
    const baseItems = collectCurrentItems({ ignoreReuse: true });
    const currentItems = collectVisibleItems();
    if (currentItems.length === 0) {
      console.log('[当日形态] 当前列表没有可评分的股票');
      if (displayModeRef.current === 'shortScore') {
        // 切板块后自动重算、而新板块没有可评分的股票：退回股票列表
        setDisplayMode('stocks');
      }
      return;
    }
    console.log(`[当日形态] 处理当前过滤结果共 ${currentItems.length} 只（全部页）`);

    isTodayScorePausedRef.current = false;
    todayScoreRunningRef.current = true;
    todayScoreDoneRef.current = 0;
    setShortScoreProgress(0);
    setTodayScoreProgress(0);
    setShortScoreBackfill(null);
    setTodayScoreLoading(true);
    shortScoreTotalRef.current = currentItems.length;
    shortScoreRemainingRef.current = [];
    shortScoreCodesRef.current = baseItems.map((i) => i.code);
    // 记录这一轮结果属于哪组板块：切换板块后丢弃这一轮结果
    shortScorePoolRef.current = boardsKeyRef.current;
    shortScoreSourceRef.current = 'today';
    setShortScoreSeries({});
    // 当日形态同样属于「当前训练日」，避免刚算完就被判定为过期
    setShortScoreTrainDate(ontrain ? trainDate : '');
    setDisplayMode('shortScore');
    setCurrentPage(1);
    try {
      setShortScoreDays(await resolveRecentTradingDays(SHORT_SCORE_SOURCE, shortScoreHistoryDays));
    } catch {
      setShortScoreDays([]);
    }

    try {
      const computed = await computeTodayScoreRows(currentItems, {
        source: SHORT_SCORE_SOURCE,
        concurrency: 6,
        historyDays: shortScoreHistoryDays,
        shouldStop: () => isTodayScorePausedRef.current,
        onRow: (row) => {
          if (shortScorePoolRef.current !== boardsKeyRef.current) {
            // 板块已切换：这一轮是上一组板块的结果，不再写入列表
            return;
          }
          todayScoreDoneRef.current += 1;
          // 按股票「覆盖更新」而不是整体替换列表：只改本次处理到的股票，
          // 被展示类过滤挡住的股票保留原有行，取消勾选过滤后能立刻恢复完整列表。
          setShortScoreData((prev) => {
            const idx = prev.findIndex((r) => r.code === row.code);
            if (idx === -1) {
              return [...prev, row];
            }
            const next = prev.slice();
            next[idx] = row;
            return next;
          });
          setTodayScoreProgress(Math.round((todayScoreDoneRef.current / currentItems.length) * 100));
        },
      });
      // 板块已切换时，历史列/序列属于上一组板块，不再回写
      const sameBoard = shortScorePoolRef.current === boardsKeyRef.current;
      // 记录「当日形态」的基准日（训练模式跟随训练日，非训练模式为真实今天）
      if (sameBoard && computed.scoreDayKey) {
        const k = computed.scoreDayKey;
        setShortScoreDate(`${k.substring(0, 4)}-${k.substring(4, 6)}-${k.substring(6, 8)}`);
      }
      // 历史列交易日：用交易日历给出的最近交易日（含当日），保证当日列一定在
      if (sameBoard && computed.recentDays.length) {
        setShortScoreDays(computed.recentDays.slice(-shortScoreHistoryDays));
      }
      // 刷新历史列（读本地评分序列，不重新计算）；当日不出分，列内固定显示 --
      if (!sameBoard) {
        return;
      }
      try {
        const historyDays = (computed.recentDays.length ? computed.recentDays : shortScoreDays).slice(
          -shortScoreHistoryDays
        );
        const series = await loadScoreSeries(shortScoreCodesRef.current, SHORT_SCORE_SOURCE, { dates: historyDays });
        // 把「当前交易日」从展示序列里摘掉（库里可能还留着旧版本写入的当日分时评分），保证当日列显示 --
        const k = computed.scoreDayKey;
        if (k && k.length === 8) {
          const dashed = `${k.substring(0, 4)}-${k.substring(4, 6)}-${k.substring(6, 8)}`;
          Object.keys(series).forEach((c) => {
            const byDay = series[c];
            if (byDay) {
              delete byDay[k];
              delete byDay[dashed];
            }
          });
        }
        setShortScoreSeries(series);
      } catch {
        // 读取失败不影响本次展示
      }
      if (!isTodayScorePausedRef.current) {
        setTodayScoreProgress(100);
        console.log(
          `[当日形态] 完成，共 ${currentItems.length} 只（更新K线形态/RSI ${computed.filled} 只、未取到 ${computed.skipped} 只）`
        );
      }
    } catch (e) {
      console.error('当日形态失败:', e);
    } finally {
      setTodayScoreLoading(false);
      todayScoreRunningRef.current = false;
      todayScoreDoneRef.current = 0;
    }
  };
  // 每次渲染都更新：切板块自动重算时读它（函数内部用到 visibleShowList，必须取最新闭包）
  const handleTodayScoreRef = React.useRef<() => void>(() => {});
  handleTodayScoreRef.current = handleTodayScore;

  // ========== 训练周期评分预计算（仅训练模式） ==========
  // 把「当前股票池 × 整段训练窗口（trainStartDate ~ trainEndDate）」的短线评分一次性算完并落库，
  // 之后每推进一个训练日，执行短线评分都会直接命中数据库缓存，无需再等待取数计算。
  const handlePrecompute = useCallback(async (force = false) => {
    if (precomputing) {
      // 再次点击视为暂停：当前交易日算完后停止
      isPrecomputePausedRef.current = true;
      return;
    }
    if (!ontrain || (!trainDate && !trainEndDate)) {
      console.log('[预计算] 仅训练模式下可用');
      return;
    }
    // 板块切换后立刻点击：先等当前板块的股票列表到位，否则会预计算上一个板块的股票池
    if (!(await waitBoardStocks())) {
      message.warning('当前板块的股票列表还在加载，请稍后再试');
      return;
    }
    // 同「短线评分」：预计算也要覆盖当前完整板块池，不能沿用旧快照
    const items = collectCurrentItems({ ignoreReuse: true });
    if (!items.length) {
      console.log('[预计算] 没有可预计算的股票');
      return;
    }
    isPrecomputePausedRef.current = false;
    setPrecomputing(true);
    setPrecomputeDone(0);
    setPrecomputeTotal(0);
    setPrecomputeMsg('准备中...');
    try {
      const res = await precomputeShortTermScores({
        items,
        startDate: trainStartDate || '',
        // 整段训练窗口：只有推进到最后一天才会用到窗口末日，提前算好避免每天等待
        endDate: trainEndDate || trainDate,
        // 列表「近 N 日评分」历史列/过滤窗口按「基准日往前 N 个交易日」读取，
        // 训练日刚到窗口开头时会跨到 trainStartDate 之前 —— 一并覆盖，避免点「短线评分」时补算。
        historyDays: shortScoreHistoryDays,
        source: SHORT_SCORE_SOURCE,
        // 默认增量：只算「窗口内还没有评分（或板块/行版本不匹配）」的交易日，
        // 算过的直接复用（暂停后再次点击也只会补剩下的缺口）。
        // 只有按住 Shift 点击才整段强制重算（改了评分公式、需要刷新旧结果时用；改公式请务必 bump SCORE_ROW_VERSION）。
        ignoreCache: force,
        shouldStop: () => isPrecomputePausedRef.current,
        onProgress: (done, total, message) => {
          setPrecomputeDone(done);
          setPrecomputeTotal(total);
          setPrecomputeMsg(message);
        },
      });
      // 写后校验：真正需要关注的是「写入失败」与「校验调用失败」；
      // 个别股票在某天没有数据（停牌 / 日K不足 / 上市前）会按 (交易日 × 股票) 记为缺口，
      // 点「短线评分」时只会补算这些缺口，不影响整体速度，因此不按「异常」提示。
      const warnParts: string[] = [];
      if (res.writeErrors) {
        warnParts.push(`${res.writeErrors} 批写入失败`);
      }
      if (res.verifyFailed) {
        warnParts.push('覆盖校验调用失败');
      }
      const gapInfo = res.verifyFailed
        ? '；未能校验覆盖情况'
        : res.missingRows
          ? `；覆盖校验：${res.missingRows} 个「交易日×股票」未覆盖（涉及 ${res.missingDays.length} 天，多为停牌/日K不足，点「短线评分」只会补算这些）`
          : '；覆盖校验：整段窗口已全部覆盖，点「短线评分」直接命中缓存';
      const topInfo = res.topGapDays.length
        ? `；缺口最多：${res.topGapDays.map(([d, n]) => `${d}(${n}只)`).join('、')}`
        : '';
      console.log(
        `[预计算] 窗口共 ${res.totalDates} 个交易日：新算 ${res.dates} 个、复用缓存 ${res.reused} 个，` +
          `写入 ${res.rows} 条评分（其中 ${res.notListed} 条尚未上市已跳过取数、${res.skipped} 条数据未就绪未写入）` +
          gapInfo +
          topInfo +
          (warnParts.length ? `；异常：${warnParts.join('，')}` : '')
      );
      setPrecomputeMsg(
        isPrecomputePausedRef.current
          ? `已暂停：新算 ${res.dates} 个交易日`
          : warnParts.length
            ? `完成但有异常：${warnParts.join('，')}`
            : res.missingRows
              ? `完成：新算 ${res.dates} 个交易日；${res.missingRows} 条未覆盖（停牌/数据不足，点评分只补算这些）`
              : `完成：新算 ${res.dates} 个交易日，复用 ${res.reused} 个，共 ${res.rows} 条评分`
      );
    } catch (e) {
      console.error('训练周期评分预计算失败:', e);
      setPrecomputeMsg('预计算失败');
    } finally {
      setPrecomputing(false);
    }
  }, [
    precomputing,
    ontrain,
    trainDate,
    trainStartDate,
    trainEndDate,
    shortScoreHistoryDays,
    collectCurrentItems,
    waitBoardStocks,
  ]);

  // ========== 短线评分「历史补全」（任意区间补算，不只是最近 N 个交易日） ==========
  // 与「短线评分」共用同一个评分池与同一套评分实现（precomputeShortTermScores），
  // 区别只在于：这里按用户选择的起止日期整段补算，而不是只补最近 N 天，算完直接写进评分序列缓存。
  const openHistoryFill = useCallback(() => {
    // 默认：今年年初 ~ 昨天（补全后即可用离线脚本按 --version current 回测）
    setHistoryFillRange([dayjs().startOf('year'), dayjs().subtract(1, 'day')]);
    setHistoryFillResult(null);
    setHistoryFillDone(0);
    setHistoryFillTotal(0);
    setHistoryFillMsg('');
    setHistoryFillForce(false);
    isHistoryFillPausedRef.current = false;
    setHistoryFillOpen(true);
  }, []);

  /** 本次会补算的股票数（Modal 里展示，口径与「短线评分」一致） */
  const historyFillStockCount = React.useMemo(
    () => (historyFillOpen ? collectCurrentItems({ ignoreReuse: true }).length : 0),
    [historyFillOpen, collectCurrentItems]
  );

  const handleHistoryFill = useCallback(async () => {
    if (historyFilling) {
      // 再次点击 = 停止：当前交易日算完后结束（已算完的已落盘，重跑会自动增量续算）
      isHistoryFillPausedRef.current = true;
      setHistoryFillMsg('正在停止（当前交易日算完后结束）...');
      return;
    }
    const range = historyFillRange;
    if (!range || !range[0] || !range[1]) {
      message.warning('请选择要补全的时间区间');
      return;
    }
    // 板块刚切换就点：等股票列表到位，否则补的是上一组板块的股票
    if (!(await waitBoardStocks())) {
      message.warning('当前板块的股票列表还在加载，请稍后再试');
      return;
    }
    const items = collectCurrentItems({ ignoreReuse: true });
    if (!items.length) {
      message.warning('当前没有可补全的股票');
      return;
    }
    const startDate = range[0].format('YYYY-MM-DD');
    const endDate = range[1].format('YYYY-MM-DD');
    if (startDate > endDate) {
      message.warning('开始日期不能晚于结束日期');
      return;
    }
    isHistoryFillPausedRef.current = false;
    setHistoryFilling(true);
    setHistoryFillResult(null);
    setHistoryFillDone(0);
    setHistoryFillTotal(0);
    setHistoryFillMsg(`准备中...（${items.length} 只）`);
    try {
      const res = await precomputeShortTermScores({
        items,
        startDate,
        endDate,
        // 列表「近 N 日评分」历史列/过滤窗口要往前多覆盖，否则补完点评分还要再补一次
        historyDays: shortScoreHistoryDays,
        source: SHORT_SCORE_SOURCE,
        // 勾选「重算已有评分」时整段窗口重算并覆盖写入，让缓存与详情页现算口径一致
        ignoreCache: historyFillForce,
        shouldStop: () => isHistoryFillPausedRef.current,
        onProgress: (done, total, msg) => {
          setHistoryFillDone(done);
          setHistoryFillTotal(total);
          setHistoryFillMsg(msg);
        },
      });
      setHistoryFillResult(res);
      const head = isHistoryFillPausedRef.current ? '已停止' : '完成';
      setHistoryFillMsg(
        `${head}：新算 ${res.dates} 天 / 复用 ${res.reused} 天（共 ${res.totalDates} 天），写入 ${res.rows} 行` +
          (res.missingRows
            ? `；${res.missingRows} 个「交易日×股票」未覆盖（停牌/日K不足）`
            : '；整段窗口已全部覆盖')
      );
      if (!isHistoryFillPausedRef.current) {
        message.success(`历史补全完成：写入 ${res.rows} 行评分`);
      }
    } catch (e: any) {
      console.error('[历史补全] 失败:', e);
      setHistoryFillMsg(`失败：${e?.message || e}`);
      message.error('历史补全失败，详情见控制台');
    } finally {
      setHistoryFilling(false);
    }
  }, [historyFilling, historyFillRange, historyFillForce, waitBoardStocks, collectCurrentItems, shortScoreHistoryDays]);

  // 外部（板块列表 / 行业入口）指定了单个板块 → 同步为「单选」；多选由下拉框直接维护
  useEffect(() => {
    if (!secid) {
      return;
    }
    setSelectedSecids([secid]);
  }, [secid]);

  // 仅「数据源」变化时在这里清空旧结果：评分口径与缓存 key 都变了，继续展示旧数据源算的分会误导。
  // 训练日推进不在这里清空：训练日不等价于评分口径变化（当日是否收盘才决定用哪天日K），
  // 是否重算交给用户点「交易模式 / 当日形态」，避免推进一天就把整份结果列表重建。
  useEffect(() => {
    if (isShortScoreRunningRef.current || todayScoreRunningRef.current) {
      return;
    }
    setShortScoreData([]);
    setShortScoreDate('');
    setShortScoreProgress(0);
    setTodayScoreProgress(0);
    setShortScoreBackfill(null);
    shortScoreRemainingRef.current = [];
    setShortScoreSeries({});
    setShortScoreDays([]);
  }, [kLineApiSourceSetting]);

  // 板块选择变化（含增删板块）：列表展示、评分结果与选股漏斗结果都属于上一组板块，必须整体重置。
  // （从「板块列表/行业」进入新板块时 displayMode 可能停在 shortScore，
  //   而 collectCurrentItems 在 shortScore 模式下会沿用上一次的股票池 —— 就会把上一组板块的股票再评一遍。）
  // 若变化前正在看评分结果列表，则在新板块组合的股票列表就绪后自动按新组合重算一次，列表跟着板块走。
  useEffect(() => {
    const targetKey = boardsKey;
    // 展开后的真实板块（「只看题材」= 所有题材板块）：取数/合并/就绪判断都以它为准
    const targetSecids = effectiveSecidsRef.current;
    /** 变化前正在展示评分结果时，记录该列表是「短线评分」还是「当日形态」算出来的 */
    const rescoreMode = displayModeRef.current === 'shortScore' ? shortScoreSourceRef.current : '';
    setCurrentPage(1);
    if (!rescoreMode) {
      // 不在评分列表里：退回股票列表
      setDisplayMode('stocks');
    }
    // 正在跑的那一轮先停掉（结果不再写入列表，由下面的清理清空）
    isShortScorePausedRef.current = true;
    isTodayScorePausedRef.current = true;
    isLeaderPausedRef.current = true;
    isRiskPausedRef.current = true;
    isSignalPausedRef.current = true;
    isMainInPausedRef.current = true;
    setShortScoreData([]);
    setShortScoreDate('');
    setShortScoreProgress(0);
    setTodayScoreProgress(0);
    setShortScoreBackfill(null);
    shortScoreRemainingRef.current = [];
    shortScoreCodesRef.current = [];
    shortScorePoolRef.current = '';
    setShortScoreSeries({});
    setShortScoreDays([]);
    // 其余漏斗步骤的结果同样属于上一组板块（否则续跑会接着旧板块的进度往下显示）
    setLeaderData([]);
    setLeaderDisplayCount(0);
    setLeaderProgress(0);
    leaderIndexRef.current = 0;
    setRiskData([]);
    setRiskDisplayCount(0);
    setRiskProgress(0);
    riskIndexRef.current = 0;
    setSignalData([]);
    setSignalDisplayCount(0);
    setSignalProgress(0);
    signalIndexRef.current = 0;
    setMainInData([]);
    setMainInDisplayCount(0);
    setMainInProgress(0);
    mainInIndexRef.current = 0;

    // 清理已移除板块的成分股缓存，重建合并列表，并拉取尚未缓存的板块
    Object.keys(boardStocksCacheRef.current).forEach((k) => {
      if (targetSecids.indexOf(k) === -1) {
        delete boardStocksCacheRef.current[k];
      }
    });
    rebuildStocksFromBoards();
    /**
     * 需重新拉取的板块：
     * - 没有缓存（首次选中 / 上次取数失败）；
     * - 缓存是空数组：上一轮返回了空结果，之前把它当成「已加载」导致再次勾选永远空表；
     * - 缓存行情全 0：盘中 Tushare 无当日数据时落下的旧缓存，必须重拉才有最新行情。
     *
     * 空数组仍留在缓存里（让 boardsReady 不为死等），只是每次勾选都重试一次。
     */
    const needFetch = (s: string) => {
      // 虚拟板块盘中会进出，缓存只用于切换瞬间的兜底，每次勾选都重新取最新池子
      if (isVirtualPoolSecid(s)) {
        return true;
      }
      const cached = boardStocksCacheRef.current[s];
      if (!cached || !cached.length) {
        return true;
      }
      return cached.every((row: any) => !(Number(row?.zx) > 0));
    };
    const missing = targetSecids.filter(needFetch);
    console.log(
      `[板块] 切换：key=${targetKey || '--'} 目标板块=[${targetSecids.join('、')}] 需拉取=[${missing.join('、')}]`
    );
    if (missing.length) {
      loadBoardsStocks(missing);
    }
    if (!targetKey) {
      // 未选板块：清空合并列表与所属板块映射，并退回股票列表
      setStocks([]);
      setStockBoardSecidsMap({});
      boardSnapshotRef.current = { stocks: [], membership: {} };
      stocksBoardRef.current = '';
      setDisplayMode('stocks');
      return;
    }

    if (!rescoreMode) {
      return;
    }
    // 自动重算：等「上一轮收尾」+「新板块组合的股票列表就绪」后再触发一次
    // （评分函数内部还会再等一次板块就绪，这里主要是避免上一轮还没结束时被当成「暂停」而空跑）
    let canceled = false;
    const startedAt = Date.now();
    const trigger = () => {
      if (canceled || boardsKeyRef.current !== targetKey) {
        return;
      }
      const busy = isShortScoreRunningRef.current || todayScoreRunningRef.current || scoreStartingRef.current;
      if (busy || !boardsReady()) {
        if (Date.now() - startedAt < 15000) {
          setTimeout(trigger, 200);
        } else {
          // 等不到就退回股票列表，避免停在空的评分列表上
          setDisplayMode('stocks');
        }
        return;
      }
      console.log(`[短线评分] 板块变化 → 自动按新板块组合重算（${rescoreMode === 'today' ? '当日形态' : '短线评分'}）`);
      if (rescoreMode === 'today') {
        handleTodayScoreRef.current();
      } else {
        handleShortScoreRef.current();
      }
    };
    setTimeout(trigger, 0);
    return () => {
      canceled = true;
    };
    // 依赖只保留两个板块签名：其余为 ref / 稳定 useCallback，加入依赖会导致无关重跑。
    // effectiveBoardsKey 用于「只看题材」：概念板块列表晚到（题材板块从 0 变多）时也要重新拉取成分股。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardsKey, effectiveBoardsKey]);

  // 用 ref 持有最新的 handleShortScore：
  // 自动重算场景（切板块）要读最新闭包，又不希望把它写进依赖导致 effect 反复重跑。
  const handleShortScoreRef = React.useRef<(items?: ShortTermScoreItem[]) => void>(() => {});
  useEffect(() => {
    handleShortScoreRef.current = handleShortScore;
  }, [handleShortScore]);

  // 训练日推进后**不再**自动重算短线评分：
  // 评分口径依赖「当日是否已收盘」，由用户自己决定何时点「交易模式 / 当日形态」；
  // 自动重算会把整份结果列表按新训练日重建，容易在推进过程中被误触发（也浪费时间）。
  // 切板块后的自动重算仍保留（见上面的 boardsKey effect）。

  // 训练日推进后回填「涨停挂单」的待成交买入（按新训练日的开盘价成交）。
  // 不能只依赖右侧面板：面板可能没打开 / 结果列表正在重算 / 面板日K还没刷新，
  // 那样挂单会一直卡在「待成交」。
  const pendingBuyTrades = React.useMemo(() => (tradings || []).filter((t) => t.pending), [tradings]);
  const pendingBuyKey = React.useMemo(
    () => pendingBuyTrades.map((t) => `${t.id}:${t.secid}`).join(','),
    [pendingBuyTrades]
  );
  useEffect(() => {
    if (!ontrain || !trainDate || !pendingBuyKey) {
      return () => {};
    }
    const secids = Array.from(new Set(pendingBuyTrades.map((t) => t.secid).filter(Boolean)));
    if (!secids.length) {
      return () => {};
    }
    let canceled = false;
    (async () => {
      for (const secid of secids) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const r = await Services.Stock.GetKFromDataSource(SHORT_SCORE_SOURCE, secid, KLineType.Day, 120);
          if (canceled) {
            return;
          }
          if (r?.ks?.length) {
            dispatch(fillPendingBuyTradesAction(secid, r.ks as Stock.KLineItem[]));
          }
        } catch (e: any) {
          console.warn('[待成交] 回填买入委托取日K失败:', secid, e?.message || e);
        }
      }
    })();
    return () => {
      canceled = true;
    };
    // pendingBuyKey 覆盖「新增/取消挂单」，trainDate 覆盖训练日推进；pendingBuyTrades 由 key 代表
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ontrain, trainDate, pendingBuyKey, dispatch]);

  /** 立刻按「K线类型 + 均线 + 均线区间」跑一次过滤（三组勾选共用，任一变化都要重算） */
  const runKlineFilter = useCallback(
    (types: number[], periods: number[], band: MaBand | null) => {
      if ((!types.length && !periods.length && !band) || !poolStocks.length) {
        return;
      }
      setFiltering(true);
      runFilterStocks(
        poolStocks.map((s) => s.secid),
        types,
        fdays,
        periods,
        band
      );
    },
    [poolStocks, fdays, runFilterStocks]
  );

  const updateFtypes = useCallback(
    (ts: any[]) => {
      setFtypes(ts);
      setCurrentPage(1);
      runKlineFilter(ts, maPeriods, maBand);
    },
    [maPeriods, maBand, runKlineFilter]
  );

  /** 均线勾选变化：立刻重算过滤（取消全部条件时 filterStocks 会自动退回完整池子） */
  const updateMaPeriods = useCallback(
    (periods: number[]) => {
      setMaPeriods(periods);
      setCurrentPage(1);
      runKlineFilter(ftypes, periods, maBand);
    },
    [ftypes, maBand, runKlineFilter]
  );

  /** 均线区间变化：立刻重算过滤（空串=关闭该条件） */
  const updateMaBand = useCallback(
    (value: string) => {
      setMaBandSel(value);
      setCurrentPage(1);
      runKlineFilter(ftypes, maPeriods, parseMaBand(value));
    },
    [ftypes, maPeriods, runKlineFilter]
  );

  const filterStocks = React.useMemo(
    () => (klineFilterActive ? poolStocks.filter((s) => filterSecids.indexOf(s.secid) != -1) : poolStocks),
    [klineFilterActive, poolStocks, filterSecids]
  );

  // 格式化资金流向金额（元 -> 亿/万）
  /** 判断 secid 是否为申万二级行业代码 */
  const isSWIndustryCode = useCallback((s: string) => {
    const code = s.split('.').pop() || s;
    return code.startsWith('801') && code.length === 6;
  }, []);

  const formatMoneyFlow = (val: number) => {
    const v = Number(val) || 0;
    if (Math.abs(v) >= 1e8) {
      return (v / 1e8).toFixed(2) + '亿';
    }
    if (Math.abs(v) >= 1e4) {
      return (v / 1e4).toFixed(2) + '万';
    }
    return v.toFixed(0);
  };

  const sortItems = useCallback((items: Stock.DetailItem[], key: string, t: number) => {
    if (t == 0) {
      return items;
    }
    const arr = [...items];
    arr.sort((a, b) => {
      const left = Number((a as any)[key]) || 0;
      const right = Number((b as any)[key]) || 0;
      if (left === right) return 0;
      if (t == 1) {
        return left > right ? 1 : -1;
      } else {
        return left < right ? 1 : -1;
      }
    });
    return arr;
  }, []);

  const updateSortType = useCallback((key: string) => {
    setSortTypes((prev) => {
      const currentType = prev[key] || 0;
      // K线形态 / 强势度 / 涨幅类列：常用顺序是「高的在前」，第一次点击直接给降序（2），
      // 再点一次给升序（1），第三次取消；其余列沿用「升序 → 降序 → 取消」
      const preferDescFirst =
        key === KLINE_SHAPE_SORT_KEY ||
        key === STRENGTH_SORT_KEY ||
        key === 'zdf' ||
        key === 'cm5' ||
        key === 'chg10d';
      const nextType = preferDescFirst
        ? currentType === 0
          ? 2
          : currentType === 2
          ? 1
          : 0
        : currentType === 0
        ? 1
        : currentType === 1
        ? 2
        : 0;
      // 只保留当前点击列的排序状态，其他列重置
      if (nextType === 0) {
        return {};
      }
      return { [key]: nextType };
    });
  }, []);

  // 评分序列里可用的交易日（升序）：
  // 优先用评分流程返回的交易日（已按训练日收敛）；若为空则退回评分序列里已存在的交易日
  // （训练模式下以训练日为上限，避免读到预计算写入的未来交易日）。
  // 这些天用于计算「N 天前的近 M 日」过滤窗口与「新出现」标记。
  const shortScoreFilterDays = React.useMemo(() => {
    if (shortScoreDays.length) {
      return shortScoreDays;
    }
    const cap = ontrain && trainDate ? String(trainDate).replace(/-/g, '') : '';
    const set = new Set<string>();
    Object.values(shortScoreSeries || {}).forEach((m) => {
      Object.keys(m || {}).forEach((k) => {
        const d = String(k).replace(/-/g, '');
        if (d && (!cap || d <= cap)) {
          set.add(d);
        }
      });
    });
    return [...set].sort().slice(-shortScoreHistoryDays);
  }, [shortScoreDays, shortScoreSeries, ontrain, trainDate, shortScoreHistoryDays]);

  /**
   * 「N 天前的近 M 日」过滤窗口内的交易日
   *
   * 语义：从「N 天前」这个交易日开始往前数 M 个交易日（即窗口不含最近 N 个交易日）。
   * 交易日列表按升序排列，所以先切掉末尾的 N 天，再取剩余的末尾 M 天。
   */
  const shortScoreFilterWindowDayList = React.useMemo(() => {
    const beforeDays = Math.max(0, Math.floor(Number(shortScoreFilterBeforeDays) || 0));
    const windowDays = Math.max(1, Math.floor(Number(shortScoreFilterWindowDays) || 0));
    return shortScoreFilterDays.slice(0, Math.max(0, shortScoreFilterDays.length - beforeDays)).slice(-windowDays);
  }, [shortScoreFilterDays, shortScoreFilterBeforeDays, shortScoreFilterWindowDays]);

  /** 「新出现」标记的达标分：复用「N 天前的近 M 日出现过≥X 分」里的阈值分（默认 60） */
  const newEntryScore = Math.max(0, Number(shortScoreFilterScore) || 0);

  /**
   * 「新出现」的股票代码集合（相对上一交易日）
   *
   * 口径：基准日综合分 ≥ 达标分（newEntryScore），而上一交易日（shortScoreFilterDays 里基准日的前一个交易日）
   * 没有评分行、或综合分不足达标分 —— 即今天新达标 / 新进榜。
   * 上一交易日取不到（数据未加载、已是窗口第一天）时一律不标记，避免整表都标成「新」。
   * 当日形态后基准日综合分为空（不计算综合分），此时也不会误标。
   */
  const newEntryCodes = React.useMemo(() => {
    const codes = new Set<string>();
    if (displayMode !== 'shortScore' || !shortScoreData.length) {
      return codes;
    }
    const baseDay = shortScoreFilterDays.length ? shortScoreFilterDays[shortScoreFilterDays.length - 1] : '';
    const baseIdx = baseDay ? shortScoreFilterDays.indexOf(baseDay) : -1;
    const prevDay = baseIdx > 0 ? shortScoreFilterDays[baseIdx - 1] : '';
    if (!prevDay) {
      return codes;
    }
    // 安全阀：上一交易日一条评分行都读不到（序列未加载 / 行结构版本升级后旧数据被过滤）时不做判断，
    // 否则会把整表都标成「新」。
    const prevDayHasData = Object.keys(shortScoreSeries || {}).some((code) => !!shortScoreSeries[code]?.[prevDay]);
    if (!prevDayHasData) {
      return codes;
    }
    (shortScoreData as any[]).forEach((row: any) => {
      const cur = row.total;
      if (row.notListed || cur == null || cur < newEntryScore) {
        return;
      }
      const prevTotal = shortScoreSeries?.[row.code]?.[prevDay]?.total;
      if (prevTotal == null || prevTotal < newEntryScore) {
        codes.add(row.code);
      }
    });
    return codes;
  }, [displayMode, shortScoreData, shortScoreFilterDays, shortScoreSeries, newEntryScore]);

  /**
   * 「信号」列的判定：基准日 买入 / 卖出 / 观察
   *
   * 用 shortScoreSeries（近 N 个交易日的评分，已按训练日收敛）+ 本行基准日评分拼出序列，
   * 再套 evaluateShortScoreSignal（与回测同一套阈值，见 SHORT_SCORE_SIGNAL_PARAMS）。
   * 训练模式下序列只到训练日，推进训练日不会看到未来评分。
   *
   * 按需计算（只对当前页可见行调用）：评分过程中行是逐条追加的，
   * 若预先对整表建 Map，追加一行就要重算全表，几千行时会明显卡顿。
   */
  const signalOfShortScoreRow = React.useCallback(
    (row: any, override?: { buyDelta?: number; riseMinScore?: number }): ShortScoreSignal | null => {
      const code = codeOfListItem(row);
      const days = shortScoreFilterDays;
      if (!code || !days.length) {
        return null;
      }
      const byDay = shortScoreSeries?.[code] || {};
      // 基准日以列表上展示的评分为准：序列里这一行可能是旧值，或当日还没写回。
      // 本轮评分实际写入的基准日优先（分时推进没走完 15:00 时是上一交易日，可能不在历史列窗口里）
      const baseDay = shortScoreBaseDay || days[days.length - 1];
      const scores: Record<string, number> = {};
      days.forEach((d) => {
        // 基准日之后的评分属于未来数据（预计算可能已写入训练日），不参与信号判定
        if (!d || d > baseDay) {
          return;
        }
        const v = byDay?.[d]?.total;
        if (typeof v === 'number' && Number.isFinite(v)) {
          scores[d] = v;
        }
      });
      if (typeof row.total === 'number' && Number.isFinite(row.total)) {
        scores[baseDay] = row.total;
      }
      return evaluateShortScoreSignal({
        scores,
        params: override ? { ...SHORT_SCORE_SIGNAL_PARAMS, ...override } : SHORT_SCORE_SIGNAL_PARAMS,
      });
    },
    [shortScoreFilterDays, shortScoreSeries, shortScoreBaseDay]
  );

  /**
   * 评分是否「已过期」：训练日推进了，但结果还是上一交易日算出来的
   *
   * 训练日推进不再自动重算，过期期间列表只展示收藏股票（不展示上一日那批已经不成立的结果），
   * 点「短线评分」按新训练日重算后恢复完整列表。
   */
  const scoreStale = ontrain && !!trainDate && !!shortScoreTrainDate && shortScoreTrainDate !== trainDate;

  // 使用 useMemo 在 render 阶段计算 showList，避免 useLayoutEffect 中 setState 导致的无限循环
  const showList = React.useMemo(() => {
    if (displayMode === 'leaders') {
      let list = [...leaderData.slice(0, leaderDisplayCount)];
      const keys = Object.keys(sortTypes);
      if (keys.length === 1) {
        list.sort((a: any, b: any) => {
          const left = Number(a[keys[0]]) || 0;
          const right = Number(b[keys[0]]) || 0;
          const t = sortTypes[keys[0]];
          if (left === right) return 0;
          return t === 1 ? (left > right ? 1 : -1) : (left < right ? 1 : -1);
        });
      }
      return list as any;
    }

    if (displayMode === 'risk') {
      let list = [...riskData.slice(0, riskDisplayCount)];
      const keys = Object.keys(sortTypes);
      if (keys.length === 1) {
        list.sort((a: any, b: any) => {
          const left = Number(a[keys[0]]) || 0;
          const right = Number(b[keys[0]]) || 0;
          const t = sortTypes[keys[0]];
          if (left === right) return 0;
          return t === 1 ? (left > right ? 1 : -1) : (left < right ? 1 : -1);
        });
      }
      return list as any;
    }

    if (displayMode === 'signals') {
      let list = [...signalData.slice(0, signalDisplayCount)];
      const keys = Object.keys(sortTypes);
      if (keys.length === 1) {
        list.sort((a: any, b: any) => {
          const left = Number(a[keys[0]]) || 0;
          const right = Number(b[keys[0]]) || 0;
          const t = sortTypes[keys[0]];
          if (left === right) return 0;
          return t === 1 ? (left > right ? 1 : -1) : (left < right ? 1 : -1);
        });
      }
      return list as any;
    }

    if (displayMode === 'mainIn') {
      let list = [...mainInData.slice(0, mainInDisplayCount)];
      const keys = Object.keys(sortTypes);
      if (keys.length === 1) {
        list.sort((a: any, b: any) => {
          const left = Number(a[keys[0]]) || 0;
          const right = Number(b[keys[0]]) || 0;
          const t = sortTypes[keys[0]];
          if (left === right) return 0;
          return t === 1 ? (left > right ? 1 : -1) : (left < right ? 1 : -1);
        });
      }
      return list as any;
    }

    if (displayMode === 'shortScore') {
      // 强势度是点击「交易模式」后按板块成份股算出来的，可能晚于逐行推送的结果到达：
      // 在这里按代码合并，既能补齐后到的分数，又能让排序直接作用在合并后的行上
      // 涨幅 / 5分钟涨速取自当前板块股票池快照（东财 slist：f3 / f11），评分行本身不带这两个字段
      const quoteByCode = new Map((stocks as any[]).map((s) => [codeOfListItem(s), s]));
      let list: any[] = shortScoreData.map((row: any) => {
        const rowCode = codeOfListItem(row);
        const score = strengthScores[rowCode] || strengthScores[String(row?.code || '').trim()];
        const quote = quoteByCode.get(rowCode) || (row as any);
        // 优先级：批量行情推送（官方 f3/f11，一条连接覆盖整页）→ 当日分时自算 → 板块快照
        const live = intradayQuoteByCode[rowCode];
        const rt = realtimeQuoteByCode[rowCode];
        // 训练模式下板块快照不能用：Tushare 快照的 zdf 是「训练日全天收盘涨跌幅」（对盘中回放
        // 是未来数据），cm5 是数据源硬编码的 0；涨幅/涨速必须以「按推进时刻截断分时」算出的
        // 行内值为准（由时间推进的 computeTodayScoreRows 写入 row.zdf / row.cm5）。
        // rt / live 在训练模式下本来就不订阅，这里只是把快照从优先级里摘掉。
        const staleQuote = ontrain ? undefined : quote;
        return {
          ...row,
          zdf: rt?.zdf ?? live?.zdf ?? staleQuote?.zdf ?? row.zdf ?? null,
          cm5: rt?.cm5 ?? live?.cm5 ?? staleQuote?.cm5 ?? row.cm5 ?? null,
          cs: quote?.cs ?? row.cs ?? null,
          strength: score?.scoreRel ?? null,
          strengthAbs: score?.scoreAbs ?? null,
          strengthGrade: score?.grade || '',
          strengthDetail: score || null,
        };
      });
      // 训练日推进后评分已过期：只保留收藏股票，点了「短线评分」按新训练日重算后才恢复完整列表
      if (scoreStale) {
        list = list.filter((s: any) => isFavorited(s));
      }
      // 默认隐藏「评分基准日尚未上市」的股票（可用「显示未上市」开关恢复）
      // 注意：收藏的股票一律放行，忽略所有过滤条件（见 isFavorited）
      if (!shortScoreShowNotListed) {
        list = list.filter((s: any) => isFavorited(s) || !s.notListed);
      }
      // 过滤：N 天前的近 M 个交易日出现过 ≥ 阈值分
      // 窗口只落在「N 天前」及其之前（不含最近 N 个交易日）；窗口内无可用交易日时不过滤，避免误清空列表
      if (shortScoreFilterEnabled && shortScoreFilterWindowDayList.length) {
        const threshold = Number(shortScoreFilterScore);
        // 回溯 0 天时窗口含基准日当天，额外认「当日综合分」，避免序列里缺当日行时漏掉
        const includeTodayScore = Math.max(0, Math.floor(Number(shortScoreFilterBeforeDays) || 0)) === 0;
        list = list.filter((s: any) => {
          if (isFavorited(s)) {
            return true;
          }
          if (includeTodayScore && s.total != null && s.total >= threshold) {
            return true;
          }
          const series = shortScoreSeries?.[s.code];
          if (!series) {
            return false;
          }
          return shortScoreFilterWindowDayList.some((d) => {
            const v = series[d]?.total;
            return v != null && v >= threshold;
          });
        });
      }
      // RSI 评分阈值过滤：仅保留 RSI 评分「大于」阈值的股票
      if (shortScoreRsiFilterEnabled) {
        const rsiThreshold = Number(shortScoreRsiFilterScore);
        list = list.filter((s: any) => isFavorited(s) || (s.rsiScore != null && s.rsiScore > rsiThreshold));
      }
      // 注意：表头勾选过滤（K线形态 / RSI形态 / 买入信号 / 板块）不在这里做，统一放在 displayList 里：
      // 排序要在全量结果上做，勾选只裁剪可见行；形态识别候选池也直接取 displayList（勾选后会随之收缩）。
      const keys = Object.keys(sortTypes);
      if (keys.length === 1) {
        if (keys[0] === KLINE_SHAPE_SORT_KEY) {
          // K线形态排序：先阳线后阴线、同阴阳内按形态优先级、再按（下影-上影）、实体大小兜底，
          // 与板块评分列表共用同一套比较逻辑（helpers/klineShape）。降序=阳线在前、形态优先级高的在前。
          const t = sortTypes[KLINE_SHAPE_SORT_KEY];
          list.sort((a: any, b: any) => compareKlineShape(a, b, t));
        } else if (keys[0] === STRENGTH_SORT_KEY) {
          // 强势度排序：无分（未参与评分 / 被排除）始终沉底，不按 0 分混入有分的行
          const t = sortTypes[STRENGTH_SORT_KEY];
          list.sort((a: any, b: any) => {
            const left = a.strength;
            const right = b.strength;
            if (left == null && right == null) return 0;
            if (left == null) return 1;
            if (right == null) return -1;
            if (left === right) return 0;
            return t === 1 ? (left > right ? 1 : -1) : (left < right ? 1 : -1);
          });
        } else if (keys[0] === 'zdf' || keys[0] === 'cm5' || keys[0] === 'chg10d') {
          // 涨幅类：无值沉底，不让 -- 混进 0% 一起排
          const k = keys[0];
          const t = sortTypes[k];
          list.sort((a: any, b: any) => {
            const left = a[k];
            const right = b[k];
            if (left == null && right == null) return 0;
            if (left == null) return 1;
            if (right == null) return -1;
            const l = Number(left) || 0;
            const r = Number(right) || 0;
            if (l === r) return 0;
            return t === 1 ? (l > r ? 1 : -1) : (l < r ? 1 : -1);
          });
        } else {
          list.sort((a: any, b: any) => {
            const left = Number(a[keys[0]]) || 0;
            const right = Number(b[keys[0]]) || 0;
            if (left === right) return 0;
            const t = sortTypes[keys[0]];
            return t === 1 ? (left > right ? 1 : -1) : (left < right ? 1 : -1);
          });
        }
      }
      // 收藏的股票排到最前面（组内仍保持上面排好的顺序；sort 是稳定排序）
      list.sort((a: any, b: any) => Number(isFavorited(b)) - Number(isFavorited(a)));
      return list as any;
    }

    // 名字过滤统一在 visibleShowList 里做（对所有展示模式生效）
    // 股票列表同样合并实时行情：板块快照的涨幅/涨速只在拉成分股时更新一次，盘中会滞后
    let list: any[] = (filterStocks as any[]).map((s: any) => {
      const code = codeOfListItem(s);
      const rt = code ? realtimeQuoteByCode[code] : undefined;
      if (!rt || (rt.zdf == null && rt.cm5 == null && rt.zx == null && rt.zdd == null)) {
        return s;
      }
      return {
        ...s,
        zx: rt.zx ?? s.zx,
        zdd: rt.zdd ?? s.zdd,
        zdf: rt.zdf ?? s.zdf,
        cm5: rt.cm5 ?? s.cm5,
      };
    });
    const keys = Object.keys(sortTypes);
    if (keys.length === 1) {
      list = sortItems(list, keys[0], sortTypes[keys[0]]);
    }
    return list;
  }, [filterStocks, sortTypes, nameFilter, sortItems, displayMode, leaderData, leaderDisplayCount, riskData, riskDisplayCount, signalData, signalDisplayCount, mainInData, mainInDisplayCount, shortScoreData, shortScoreFilterEnabled, shortScoreFilterScore, shortScoreFilterBeforeDays, shortScoreFilterWindowDayList, shortScoreRsiFilterEnabled, shortScoreRsiFilterScore, shortScoreShowNotListed, shortScoreSeries, scoreStale, isFavorited, signalOfShortScoreRow, strengthScores, stocks, intradayQuoteByCode, realtimeQuoteByCode]);

  /**
   * 实际渲染的列表：按「排除科创板+北交所」「市值区间」和「名字过滤」过滤（对所有展示模式生效）
   * 分页 total 同样用它，保证页码与可见行数一致。
   */
  const visibleShowList = React.useMemo(() => {
    let list = showList as any[];
    // 收藏的股票忽略「排除科创板+北交所」「市值区间」过滤（名字搜索是查找行为，仍然生效）
    if (excludeStarBse) {
      list = list.filter((item: any) => isFavorited(item) || !isStarOrBseCode(codeOfListItem(item)));
    }
    // 纯虚拟板块按池子原样展示；收藏股仍忽略市值过滤
    if (marketCapFilterEnabled && !isVirtualPoolBoard) {
      list = list.filter(
        (item: any) => isFavorited(item) || inMarketCapRange(item, marketCapRange.min, marketCapRange.max)
      );
    }
    // 名字过滤：对所有展示模式（含短线评分结果列表）统一生效
    const kw = nameFilter.trim();
    if (kw) {
      list = list.filter((item: any) => nameOfListItem(item).includes(kw));
    }
    return list;
  }, [showList, excludeStarBse, marketCapFilterEnabled, marketCapRange, isVirtualPoolBoard, nameFilter, isFavorited]);

  /**
   * 单行是否命中「跳升买入」（按买入阈值过滤的当前阈值判定）
   *
   * 结果列表已不再展示信号列，这里只服务工具栏的「买入信号」阈值过滤；
   * 仍复用 signalOfShortScoreRow，保证过滤口径与评分历史判定一致。
   * 只在筛选生效时逐行计算（见 displayList），避免评分过程中每追加一行就重算全表。
   */
  const isJumpBuyRow = React.useCallback(
    (row: any): boolean => {
      const sig = signalOfShortScoreRow(row, {
        buyDelta: Number(shortScoreBuyFilterDelta) || 0,
        riseMinScore: Number(shortScoreBuyFilterScore) || 0,
      });
      return sig?.kind === '跳升买入';
    },
    [signalOfShortScoreRow, shortScoreBuyFilterDelta, shortScoreBuyFilterScore]
  );

  /**
   * 「K线形态 / RSI形态 / 买入信号 / 板块 / 自定义标签」表头勾选过滤（仅短线评分列表）
   *
   * 决定列表显示哪些行，**同时收缩形态识别候选池**：
   * 「交易模式 / 当日形态」只处理过滤后可见的股票（见下方 collectVisibleItems / todayScoreCount / scorePoolCodesRef）。
   * 多列同时勾选时按「与」关系叠加（与 Excel 多列筛选一致）。
   * 分页 total 也用它，保证页码与可见行数一致。
   */
  const headerFilter = React.useMemo(
    () => ({
      shapes: shortScoreKlineShapes.length ? new Set(shortScoreKlineShapes) : null,
      rsiShapes: shortScoreRsiShapes.length ? new Set(shortScoreRsiShapes) : null,
      // 买入信号阈值过滤：仅保留「跳升买入」达标的股票（评分单日跳升 ≥ Δ 分 且 评分 ≥ 下限）
      buy: shortScoreBuyFilterEnabled,
      // 板块筛选：股票所属板块与勾选板块有交集即显示，只看前 3 个（与列展示、表头统计同口径）
      boards: shortScoreBoards.length ? new Set(shortScoreBoards) : null,
      // 自定义标签筛选：命中任一所选标签即显示；同时勾选「无标签」时取并集
      tags: shortScoreTagFilter.length ? new Set(shortScoreTagFilter) : null,
    }),
    [shortScoreKlineShapes, shortScoreRsiShapes, shortScoreBuyFilterEnabled, shortScoreBoards, shortScoreTagFilter]
  );

  /** 是否有任一表头勾选过滤生效（决定是否要收缩评分池） */
  const headerFilterActive = !!(
    headerFilter.shapes ||
    headerFilter.rsiShapes ||
    headerFilter.buy ||
    headerFilter.boards ||
    headerFilter.tags
  );

  /** 单行是否被表头勾选过滤挡住（自定义标签对收藏股也生效；其它筛选下收藏股一律放行） */
  const isHiddenByHeaderFilter = React.useCallback(
    (row: any): boolean => {
      const tagSet = headerFilter.tags;
      if (tagSet) {
        const rowTags = favoriteTagsByCode[codeOfListItem(row)] || [];
        const wantsNone = tagSet.has(TAG_FILTER_NONE);
        const matched = rowTags.some((tag) => tagSet.has(tag)) || (wantsNone && rowTags.length === 0);
        if (!matched) {
          return true;
        }
      }
      if (isFavorited(row)) {
        return false;
      }
      if (headerFilter.shapes && !headerFilter.shapes.has(normalizeKlineShape(row.klineShape))) {
        return true;
      }
      if (headerFilter.rsiShapes && !headerFilter.rsiShapes.has(normalizeRsiShape(row.rsiPattern))) {
        return true;
      }
      if (headerFilter.buy && !isJumpBuyRow(row)) {
        return true;
      }
      const boardSet = headerFilter.boards;
      if (boardSet) {
        const code = codeOfListItem(row);
        // 行业口径（与板块效应判定同源）：每只股票只有一个行业，不再被「前 3 个板块」截断
        const industry = stockIndustryMap[code];
        if (industry && boardSet.has(`${INDUSTRY_BOARD_PREFIX}${industry}`)) {
          return false;
        }
        // 兼容此前勾选的东财板块代码（BKxxxx），不再限制前 3 个
        return !(stockBankuaisMap[code] || []).some((b) => boardSet.has(b.code));
      }
      return false;
    },
    [isFavorited, headerFilter, isJumpBuyRow, stockBankuaisMap, stockIndustryMap, favoriteTagsByCode]
  );

  const displayList = React.useMemo(() => {
    if (displayMode !== 'shortScore' || !headerFilterActive) {
      return visibleShowList as any[];
    }
    return (visibleShowList as any[]).filter((row: any) => !isHiddenByHeaderFilter(row));
  }, [visibleShowList, displayMode, headerFilterActive, isHiddenByHeaderFilter]);

  /** 非强势股板块时，给属于当日强势股池的股票行补一枚「强势」标签（不在池子里则组件自行返回 null） */
  const strongTagOf = (item: any) =>
    isVirtualPoolBoard ? null : <StrongStockTag reason={strongTagByCode[codeOfListItem(item)]} />;

  /** 形态识别候选池（股票代码集合）：勾选过滤生效时只评列表可见的股票；null = 不过滤，沿用全量口径 */
  const scorePoolCodes = React.useMemo<Set<string> | null>(() => {
    if (displayMode !== 'shortScore' || !headerFilterActive) {
      return null;
    }
    return new Set((displayList as any[]).map((row) => codeOfListItem(row)).filter(Boolean));
  }, [displayMode, headerFilterActive, displayList]);

  // 评分流程（可能在 click / 定时回调里执行）通过 ref 读取最新候选池，避免闭包拿到旧值
  scorePoolCodesRef.current = scorePoolCodes;

  /**
   * 表头 K线形态筛选项（带当前列表的股票数）：统计基于 visibleShowList，
   * 因此勾选后各项数量不会互相影响（保持 Excel 式筛选的稳定计数）。
   */
  const klineShapeFilterItems = React.useMemo(() => {
    const counts: Record<string, number> = {};
    (visibleShowList as any[]).forEach((row: any) => {
      const key = normalizeKlineShape(row.klineShape);
      counts[key] = (counts[key] || 0) + 1;
    });
    return KLINE_SHAPE_FILTER_OPTIONS.map((o) => ({ ...o, count: counts[o.value] || 0 }));
  }, [visibleShowList]);

  /**
   * 表头 RSI形态筛选项（带当前列表的股票数）：统计口径与 K线形态一致，
   * 基于 visibleShowList（不含其它列的表头勾选），勾选后各项数量保持稳定。
   */
  const rsiShapeFilterItems = React.useMemo(() => {
    const counts: Record<string, number> = {};
    (visibleShowList as any[]).forEach((row: any) => {
      const key = normalizeRsiShape(row.rsiPattern);
      counts[key] = (counts[key] || 0) + 1;
    });
    return RSI_SHAPE_FILTER_OPTIONS.map((o) => ({ ...o, count: counts[o.value] || 0 }));
  }, [visibleShowList]);

  /** 表头勾选后统一回到第 1 页 */
  const handleKlineShapeFilterChange = useCallback((next: string[]) => {
    setShortScoreKlineShapes(next);
    setCurrentPage(1);
  }, []);

  /** RSI形态勾选后统一回到第 1 页 */
  const handleRsiShapeFilterChange = useCallback((next: string[]) => {
    setShortScoreRsiShapes(next);
    setCurrentPage(1);
  }, []);

  /** 板块勾选后统一回到第 1 页 */
  const handleBoardFilterChange = useCallback((next: string[]) => {
    setShortScoreBoards(next);
    setCurrentPage(1);
  }, []);

  /** 自定义标签勾选后统一回到第 1 页 */
  const handleTagFilterChange = useCallback((next: string[]) => {
    setShortScoreTagFilter(next);
    setCurrentPage(1);
  }, []);

  /**
   * 列表诊断日志：点「短线评分」后仍找不到某只股票时，用它定位是哪一层把行过滤掉的
   * （评分池完整、结果行都在，但展示层又少了一半时，看这行日志即可）
   */
  useEffect(() => {
    if (displayMode !== 'shortScore' || shortScoreLoading || todayScoreLoading) {
      return;
    }
    const rows = shortScoreData as any[];
    const notListedRows = rows.filter((r) => r.notListed).length;
    const starBseRows = rows.filter((r) => isStarOrBseCode(codeOfListItem(r))).length;
    console.log(
      `[短线评分] 列表诊断：评分行 ${rows.length} 行（未上市 ${notListedRows}、科创/北交 ${starBseRows}），` +
        `当前展示 ${displayList.length} 行（形态过滤前 ${visibleShowList.length} 行）；排除科创北交=${excludeStarBse} 显示未上市=${shortScoreShowNotListed}` +
        ` 评分过滤=${shortScoreFilterEnabled} RSI过滤=${shortScoreRsiFilterEnabled}` +
        ` K线形态过滤=${shortScoreKlineShapes.length ? shortScoreKlineShapes.join('/') : '无'}` +
        ` RSI形态过滤=${shortScoreRsiShapes.length ? shortScoreRsiShapes.join('/') : '无'}` +
        ` 买入信号过滤=${shortScoreBuyFilterEnabled ? `Δ≥${shortScoreBuyFilterDelta}且评分≥${shortScoreBuyFilterScore}` : '无'}` +
        ` 板块过滤=${shortScoreBoards.length ? shortScoreBoards.join('/') : '无'}` +
        ` 标签过滤=${shortScoreTagFilter.length ? shortScoreTagFilter.join('/') : '无'}` +
        ` 均线=${maPeriods.length ? maPeriods.map((p) => `MA${p}`).join('/') : '无'}` +
        ` 区间=${maBandSel || '无'} 名字过滤="${nameFilter}"`
    );
  }, [
    displayMode,
    shortScoreData,
    displayList,
    visibleShowList,
    shortScoreKlineShapes,
    shortScoreRsiShapes,
    shortScoreBuyFilterEnabled,
    shortScoreBuyFilterDelta,
    shortScoreBuyFilterScore,
    shortScoreBoards,
    shortScoreTagFilter,
    shortScoreLoading,
    todayScoreLoading,
    excludeStarBse,
    shortScoreShowNotListed,
    shortScoreFilterEnabled,
    shortScoreRsiFilterEnabled,
    maPeriods,
    maBandSel,
    nameFilter,
  ]);

  /**
   * 「当日形态」的股票池：当前列表的「过滤结果」全部股票（**不分页**）
   *
   * 即用户在列表上筛出来的那批：排除科创板/北交所、名字过滤、K线过滤（ftypes）、
   * 各选股模式（龙头 / 排雷 / 择时 / 主力建仓）的结果集，以及「N 天前的近 M 日出现过 ≥ 阈值分」这类评分侧过滤，
   * 全部计入；只是不再无条件把整个板块跑一遍。
   * **表头勾选过滤（K线形态 / RSI形态 / 买入信号 / 板块）也计入**：它直接决定列表可见行，
   * 这里用 displayList 而不是 visibleShowList，勾选后候选池随可见行一起收缩。
   * 列表行可能是 code / ts_code / secid 三种形态，统一用 codeOfListItem 取回 6 位代码再与池子取交集。
   */
  const collectVisibleItems = useCallback((): ShortTermScoreItem[] => {
    const base = collectCurrentItems();
    const codes = new Set(
      (displayList as any[]).map((row) => codeOfListItem(row)).filter(Boolean)
    );
    return base.filter((i) => codes.has(i.code));
  }, [collectCurrentItems, displayList]);

  /** 当前可见的股票数：即「当日形态」实际会处理的数量（全部页，含表头勾选过滤），直接标在按钮上 */
  const todayScoreCount = displayList.length;

  /** 板块阶段判定是否给出了「个股 -> 行业」映射：有则整个「所属板块」列切到 110 行业口径 */
  const industryBoardScope = React.useMemo(() => Object.keys(stockIndustryMap).length > 0, [stockIndustryMap]);

  // 切到行业口径时清掉旧口径（东财 BK 代码）的勾选：下拉里已不再列出这些项，
  // 留着会变成一个「看不见但仍在生效」的隐藏过滤条件
  useEffect(() => {
    if (!industryBoardScope) {
      return;
    }
    setShortScoreBoards((prev) => {
      const next = prev.filter((v) => v.startsWith(INDUSTRY_BOARD_PREFIX));
      return next.length === prev.length ? prev : next;
    });
  }, [industryBoardScope]);

  /**
   * 表头板块筛选项（带当前列表的股票数）
   *
   * 统计口径同 K线形态 / RSI形态：基于 visibleShowList（不含其它列的表头勾选），
   * 勾选后各项数量保持稳定。
   *
   * 有板块阶段判定数据时按 **110 行业口径** 聚合（与判定的 `industry_by_code` 同源）：
   * 每只股票只归一个行业，不再像以前那样只取东财 slist 返回的前 3 个板块——
   * 那样会把判定为「启动」的行业漏掉（例如「专用机械」常常排在某只股票的第 5 个板块之后，
   * 甚至整个 slist 名称体系都与行业名不同）。
   * 判定还没回来 / 失败时回退到原来的东财 slist 前 3 个口径。
   *
   * 启动行业排在下拉最前，保证一打开就能看到。
   */
  const boardFilterItems = React.useMemo(() => {
    const counts: Record<string, { label: string; count: number }> = {};
    (visibleShowList as any[]).forEach((row: any) => {
      const code = codeOfListItem(row);
      if (industryBoardScope) {
        const industry = stockIndustryMap[code];
        if (!industry) {
          return;
        }
        const value = `${INDUSTRY_BOARD_PREFIX}${industry}`;
        if (!counts[value]) {
          counts[value] = { label: industry, count: 0 };
        }
        counts[value].count += 1;
        return;
      }
      (stockBankuaisMap[code] || []).slice(0, BOARD_COLUMN_LIMIT).forEach((b) => {
        if (!b?.code) {
          return;
        }
        if (!counts[b.code]) {
          counts[b.code] = { label: b.name, count: 0 };
        }
        counts[b.code].count += 1;
      });
    });
    return Object.keys(counts)
      .map((value) => ({ value, label: counts[value].label, count: counts[value].count }))
      .sort((a, b) => {
        const aStart = boardStageMap[a.label]?.start ? 1 : 0;
        const bStart = boardStageMap[b.label]?.start ? 1 : 0;
        return bStart - aStart || b.count - a.count || a.label.localeCompare(b.label);
      });
  }, [visibleShowList, stockBankuaisMap, stockIndustryMap, industryBoardScope, boardStageMap]);

  /**
   * 板块效应启动判定：短线评分跑完后按「评分基准日」取一次只读引擎的输出 JSON
   *
   * 判定全部在 sector_engine 完成（严格 point-in-time 的复盘标签与四态阶段），
   * 渲染层只消费结果：不传股票池、不重算任何阈值或阶段。
   */
  useEffect(() => {
    if (displayMode !== 'shortScore' || shortScoreLoading || todayScoreLoading || !shortScoreBaseDay || !shortScoreData.length) {
      return;
    }
    const day = String(shortScoreBaseDay).replace(/-/g, '');
    const key = `${day}|${boardsKey}|${boardStageNonce}`;
    if (boardStageRequestedRef.current === key) {
      return;
    }
    boardStageRequestedRef.current = key;
    let canceled = false;
    setBoardStageLoading(true);
    Services.Tushare.GetBoardStageFromTushare(day)
      .then((res) => {
        if (canceled) {
          return;
        }
        const map: Record<string, BoardStageItem> = {};
        (res.records || []).forEach((b) => {
          if (b?.industry) {
            map[b.industry] = b;
          }
        });
        setBoardStageMap(map);
        // 同一份个股行业映射：列头聚合 / 行展示都改用它，与后端判定口径一致
        setStockIndustryMap(res.industry_by_code || {});
        // 角色标签只消费后端按 6 位代码生成的反查表，渲染层不重算角色
        setRoleByCode(res.role_by_code || {});
        const stages = res.summary?.stage_counts || {};
        setBoardStageInfo(
          res.error
            ? `判定失败：${res.error}`
            : `${res.trade_date} · ${res.coverage?.industries || 0} 行业 · 板块效应候选 ${res.summary?.n_effect ?? 0} · 启动 ${res.summary?.n_start ?? 0} · 阶段 启动${stages['启动'] ?? 0}/延续${stages['延续'] ?? 0}/退潮${stages['退潮'] ?? 0}` +
                ` · 角色 ${res.role_summary?.n_industries ?? 0} 行业/${res.role_summary?.n_stocks ?? 0} 股` +
                (res.coverage?.warnings?.length
                  ? ` · 提示 ${res.coverage.warnings.length} 项：${res.coverage.warnings[0]}`
                  : '')
        );
      })
      .finally(() => {
        if (!canceled) {
          setBoardStageLoading(false);
        }
      });
    return () => {
      canceled = true;
    };
  }, [
    displayMode,
    shortScoreLoading,
    todayScoreLoading,
    shortScoreBaseDay,
    shortScoreData.length,
    boardsKey,
    boardStageNonce,
  ]);

  /** 取一只股票所属板块：ok=false 表示请求失败（可重试），空数组表示接口确实没给板块 */
  const fetchBankuaisOf = React.useCallback(
    async (code: string): Promise<{ code: string; list: Stock.BanKuai[]; ok: boolean }> => {
      const hit = bankuaiMemoryCache.get(code);
      if (hit) {
        return { code, list: hit, ok: true };
      }
      try {
        const secid = code.startsWith('6') ? `1.${code}` : `0.${code}`;
        const list = ((await Services.Stock.GetStockBankuaisFromEastmoney(secid)) || []) as Stock.BanKuai[];
        if (list.length) {
          bankuaiMemoryCache.set(code, list);
        }
        return { code, list, ok: true };
      } catch (e) {
        return { code, list: [], ok: false };
      }
    },
    []
  );

  /**
   * 取「所属板块」的队列泵（东财 slist，与详情页 BanKuai 同一接口）
   *
   * 队列放在 ref 里、泵本身不随列表刷新取消：列表每次重排 / 当日形态刷新都会让
   * `visibleShowList` 换新引用，之前把整轮循环写在 effect 里会被反复取消，
   * 被取消的股票又已经标记为「已请求」，结果就是大量股票一直显示 `--`。
   */
  const pumpBankuaiQueue = React.useCallback(async () => {
    if (bankuaiRunningRef.current) {
      return;
    }
    bankuaiRunningRef.current = true;
    let retryCodes: string[] = [];
    const failedCodes: string[] = [];
    let filledCount = 0;
    let emptyCount = 0;
    try {
      while (bankuaiQueueRef.current.length) {
        const batch = bankuaiQueueRef.current.splice(0, BANKUAI_FETCH_CONCURRENCY);
        /* eslint-disable no-await-in-loop */
        const results = await Promise.all(batch.map(fetchBankuaisOf));
        /* eslint-enable no-await-in-loop */
        if (!bankuaiMountedRef.current) {
          return;
        }
        setStockBankuaisMap((prev) => {
          const next = { ...prev };
          results.forEach(({ code, list }) => {
            next[code] = list;
          });
          return next;
        });
        // 空结果（多为逐只并发被限流）隔一会儿重试；重试上限后放开标记，列表刷新时会再排一次
        results.forEach(({ code, list, ok }) => {
          if (list.length) {
            filledCount += 1;
            delete bankuaiRetryRef.current[code];
            return;
          }
          emptyCount += 1;
          const tries = (bankuaiRetryRef.current[code] || 0) + 1;
          bankuaiRetryRef.current[code] = tries;
          if (tries <= BANKUAI_FETCH_RETRY) {
            retryCodes.push(code);
          } else {
            // 重试用尽：放开「已请求」标记，冷却一段时间后（列表刷新时）再排一次，
            // 不能把股票永久钉死在 `--` 上（详情页单独请求往往是能取到的）
            delete bankuaiRetryRef.current[code];
            bankuaisRequestedRef.current.delete(code);
            bankuaiCooldownRef.current[code] = Date.now() + BANKUAI_FETCH_COOLDOWN;
            if (!ok) {
              failedCodes.push(code);
            }
          }
        });
      }
    } finally {
      bankuaiRunningRef.current = false;
    }
    if (filledCount || emptyCount) {
      console.log(`[所属板块] 本轮取数完成：取到板块 ${filledCount} 只，无板块/未取到 ${emptyCount} 只`);
    }
    if (failedCodes.length) {
      console.warn(
        `[所属板块] ${failedCodes.length} 只取数失败（已重试 ${BANKUAI_FETCH_RETRY} 次），列表刷新后会重新尝试：` +
          failedCodes.slice(0, 10).join(',')
      );
    }
    if (retryCodes.length) {
      const codes = retryCodes;
      retryCodes = [];
      window.setTimeout(() => {
        // 去重：两次泵的定时重试可能撞在一起
        const pending = codes.filter((code) => bankuaiQueueRef.current.indexOf(code) < 0);
        if (!pending.length) {
          return;
        }
        bankuaiQueueRef.current.push(...pending);
        pumpBankuaiQueue();
      }, BANKUAI_FETCH_RETRY_DELAY);
    }
    // 还有冷却中的股票：冷却到期后自动再排一次，不用等用户操作列表
    const cooling = Object.keys(bankuaiCooldownRef.current).length;
    if (cooling && !bankuaiCooldownTimerRef.current) {
      bankuaiCooldownTimerRef.current = window.setTimeout(() => {
        bankuaiCooldownTimerRef.current = 0;
        if (!bankuaiMountedRef.current) {
          return;
        }
        const now = Date.now();
        const ready = Object.keys(bankuaiCooldownRef.current).filter((code) => {
          if ((bankuaiCooldownRef.current[code] || 0) > now || bankuaisRequestedRef.current.has(code)) {
            return false;
          }
          delete bankuaiCooldownRef.current[code];
          bankuaisRequestedRef.current.add(code);
          return true;
        });
        if (!ready.length) {
          return;
        }
        bankuaiQueueRef.current.push(...ready);
        pumpBankuaiQueue();
      }, BANKUAI_FETCH_COOLDOWN + 500);
    }
    // 泵结束时队列可能又被塞了新任务（上面重试入队 / effect 追加）
    if (bankuaiQueueRef.current.length) {
      pumpBankuaiQueue();
    }
  }, [fetchBankuaisOf]);

  /**
   * 把当前结果列表里还没取过所属板块的股票排进队列
   *
   * 按展示顺序排队（先出当前页）；已取过的（含内存缓存命中）不重复请求。
   */
  useEffect(() => {
    if (displayMode !== 'shortScore') {
      return;
    }
    const missing: string[] = [];
    const now = Date.now();
    (visibleShowList as any[]).forEach((row: any) => {
      const code = codeOfListItem(row);
      if (!code || bankuaisRequestedRef.current.has(code) || missing.indexOf(code) >= 0) {
        return;
      }
      // 上一次取数失败还在冷却期内的先跳过
      if ((bankuaiCooldownRef.current[code] || 0) > now) {
        return;
      }
      missing.push(code);
    });
    if (!missing.length) {
      return;
    }
    missing.forEach((code) => bankuaisRequestedRef.current.add(code));
    bankuaiQueueRef.current.push(...missing);
    pumpBankuaiQueue();
  }, [displayMode, visibleShowList, pumpBankuaiQueue]);

  /**
   * 右侧信息面板要展示的股票
   *
   * 优先用列表里点过的那只；没点过（或点过的那只已被过滤掉）时默认展示第一只，
   * 这样面板不会长时间空着。只有评分结果列表才展示面板。
   */
  const panelRow = React.useMemo(() => {
    if (displayMode !== 'shortScore') {
      return null;
    }
    const list = displayList as any[];
    if (!list.length) {
      return null;
    }
    return list.find((row) => codeOfListItem(row) === panelCode) || list[0];
  }, [displayMode, displayList, panelCode]);
  /** 面板股票的 6 位代码 / secid（行数据的 code 可能是 ts_code 形态，统一取一次） */
  const panelStockCode = panelRow ? codeOfListItem(panelRow) : '';
  const panelStockSecid = panelStockCode ? `${panelStockCode.startsWith('6') ? '1' : '0'}.${panelStockCode}` : '';

  /**
   * 面板「列表模式」要展示的已收藏股票（仅当前训练 / 非训练模式那份，按收藏顺序）
   *
   * 收藏只存 6 位代码，名称优先用名称缓存，其次当前板块列表/评分结果/自选股配置兜底，
   * 都取不到时先显示代码（面板内部仍能按代码取数）。
   */
  const panelFavoriteStocks = React.useMemo(() => {
    const nameOf = (code: string) =>
      stockNameCacheRef.current[code] ||
      String((stocks as any[]).find((s) => String(s?.code || '') === code)?.name || '') ||
      String((displayList as any[]).find((r) => codeOfListItem(r) === code)?.name || '') ||
      (stockConfigsMapping as any)[`${code.startsWith('6') ? '1' : '0'}.${code}`]?.name ||
      '';
    return (favoriteCodes || [])
      // 收藏理论上只存 6 位代码，这里再兜底一次 ts_code 形态（000001.SZ -> 000001）
      .map((c) => String(c || '').split('.')[0].trim())
      .filter(Boolean)
      .map((code) => ({ code, name: nameOf(code) || code }));
  }, [favoriteCodes, stocks, displayList, stockConfigsMapping]);

  // ========== 时间推进：联动刷新列表 K线形态 ==========
  /** 当页股票在训练日的全部分时缓存（secid -> 分时），整轮训练内复用，推进不重复取数 */
  const intradayTrendsRef = React.useRef<Record<string, Stock.TrendItem[]>>({});
  /** 当页股票的日K缓存（secid -> 日K），同上 */
  const intradayKlinesRef = React.useRef<Record<string, Stock.KLineItem[]>>({});
  /** 刷新序号：时间又往前走了就丢弃上一轮还没回来的结果，避免形态回退 */
  const intradaySeqRef = React.useRef(0);
  /** 依赖 ref 读最新的展示列表：写成依赖会在每次合并形态后触发自身重跑 */
  const displayListRef = React.useRef<any[]>([]);
  displayListRef.current = displayList as any[];

  /**
   * 非训练模式：当前页股票的实时分时行情（涨幅 / 5分钟涨速）
   *
   * 与训练推进链路分开：训练模式用 intradayTrendsRef 按 trainTime 截断计算，
   * 非训练模式用当日分时推送，交易时段每根分时到达都会刷新列表对应行。
   */
  // 换训练日 / 切换模式时清掉上一日的实时行情，避免串台
  useEffect(() => {
    setIntradayQuoteByCode({});
    setRealtimeQuoteByCode({});
  }, [ontrain, trainDate]);

  /** 是否处于交易时段（每分钟本地刷新一次，收盘断开行情推送、开盘自动重连） */
  const [quotePushSessionOn, setQuotePushSessionOn] = useState(() => Utils.JudgeWorkDayTime(new Date().getTime()));
  useEffect(() => {
    const timer = window.setInterval(() => {
      setQuotePushSessionOn(Utils.JudgeWorkDayTime(new Date().getTime()));
    }, 60000);
    return () => window.clearInterval(timer);
  }, []);

  /**
   * 批量行情推送（东财 ulist/sse）：一条连接给出整页股票的官方涨幅（f3）与 5 分钟涨跌幅（f11）
   *
   * 分时推送是每只一条连接、还要等分时数据到达，列表首次进入 / 翻页时可能长时间没有值；
   * 这里不依赖任何分时数据，交易时段内始终有实时涨幅与涨速可显示。
   */
  const realtimeQuoteSecidsKey = React.useMemo(() => {
    if (ontrain || (displayMode !== 'shortScore' && displayMode !== 'stocks')) {
      return '';
    }
    return (displayList as any[])
      .slice((currentPage - 1) * pageSize, currentPage * pageSize)
      .map((row) => codeOfListItem(row))
      .filter(Boolean)
      .map((code) => codeToTrendSecid(code))
      .join(',');
  }, [ontrain, displayMode, displayList, currentPage, pageSize]);

  useEffect(() => {
    if (!realtimeQuoteSecidsKey || !quotePushSessionOn) {
      return () => {};
    }
    const secids = realtimeQuoteSecidsKey.split(',').filter(Boolean);
    if (!secids.length) {
      return () => {};
    }
    const push = Helpers.Stock.BatchStockQuotePush(secids, (quotes) => {
      setRealtimeQuoteByCode((prev) => {
        let changed = false;
        const next = { ...prev };
        Object.keys(quotes).forEach((code) => {
          const old = prev[code];
          const q = quotes[code];
          if (old && old.zdf === q.zdf && old.cm5 === q.cm5) {
            return;
          }
          next[code] = q;
          changed = true;
        });
        return changed ? next : prev;
      });
    });
    return () => push.close();
  }, [realtimeQuoteSecidsKey, quotePushSessionOn]);

  /** 当前页股票代码串：代码不变时不重连 SSE（行情更新只改显示值） */
  const realtimeTrendCodesKey = React.useMemo(() => {
    if (ontrain || displayMode !== 'shortScore') {
      return '';
    }
    return (displayList as any[])
      .slice((currentPage - 1) * pageSize, currentPage * pageSize)
      .map((row) => codeOfListItem(row))
      .filter(Boolean)
      .join(',');
  }, [ontrain, displayMode, displayList, currentPage, pageSize]);

  useEffect(() => {
    if (!realtimeTrendCodesKey) {
      return () => {};
    }
    const pushes = realtimeTrendCodesKey
      .split(',')
      .filter(Boolean)
      .map((code) =>
        Helpers.Stock.SingleStockTrendPush(codeToTrendSecid(code), (trends, meta) => {
          // 涨幅基准是昨收（接口的 preClose），不是首根分时的价格
          const quote = Helpers.Stock.CalcIntradayQuote(trends, meta?.preClose);
          setIntradayQuoteByCode((prev) => {
            const old = prev[code];
            if (old && old.zdf === quote.zdf && old.cm5 === quote.cm5) {
              return prev;
            }
            return { ...prev, [code]: quote };
          });
        })
      );
    return () => pushes.forEach((p) => p.close());
  }, [realtimeTrendCodesKey]);

  useEffect(() => {
    if (!ontrain || !trainDate || displayMode !== 'shortScore') {
      return () => {};
    }
    // 整轮评分 / 当日形态进行中先不抢接口，等它收尾（依赖里的 loading 变化会重新触发）
    if (shortScoreLoading || todayScoreLoading || !shortScoreData.length) {
      return () => {};
    }
    // 评分已过期（训练日推进了还没重算）：不能把新训练日的盘中形态刷到旧评分行上
    if (scoreStale) {
      return () => {};
    }
    // 分时推进还没开始：K线形态保持评分基准日（上一交易日）的形态，不提前把当天数据刷上列表
    if (!timeStarted) {
      return () => {};
    }
    const rows = displayListRef.current.slice((currentPage - 1) * pageSize, currentPage * pageSize);
    const items: ShortTermScoreItem[] = rows
      .map((row: any) => ({ code: codeOfListItem(row), name: nameOfListItem(row) }))
      .filter((i) => !!i.code);
    if (!items.length) {
      return () => {};
    }
    const seq = intradaySeqRef.current + 1;
    intradaySeqRef.current = seq;
    let canceled = false;
    // 防抖：连续推进时只在停顿后再算，避免每一格都打一轮接口
    const timer = window.setTimeout(() => {
      computeTodayScoreRows(items, {
        source: SHORT_SCORE_SOURCE,
        concurrency: 3,
        // 只用到当前时刻为止的分时；且强制按分时重建当日K（官方日K是收盘口径，属于未来数据）
        cutoffTime: trainTime,
        forceIntraday: true,
        trendsMap: intradayTrendsRef.current,
        klinesMap: intradayKlinesRef.current,
        onRow: (row) => {
          if (canceled || seq !== intradaySeqRef.current || row.error) {
            return;
          }
          // 训练推进同样用「当前时刻为止」的分时算涨幅 / 涨速，不能把收盘数据提前带到盘中
          const trendSecid = codeToTrendSecid(row.code);
          // 昨收取「训练日之前最后一根日K」的收盘：分时首根只是当日首分钟价格，
          // 拿它当昨收会把涨幅算成相对开盘价（跌停股会显示成 -7.9% 之类的错值）
          const trainDayKey = normalizeKlineDay(trainDate);
          const prevBar = trainDayKey
            ? (intradayKlinesRef.current[trendSecid] || [])
                .filter((k) => normalizeKlineDay(k?.date) < trainDayKey)
                .pop()
            : undefined;
          const quote = Helpers.Stock.CalcIntradayQuote(
            TrainFilter.CutTrendsByClock(intradayTrendsRef.current[trendSecid] || [], trainTime || ''),
            Number(prevBar?.sp) || null
          );
          // 只覆盖「只依赖K线/分时」的展示字段，综合分/等级等整轮评分结果保持不动
          setShortScoreData((prev) =>
            prev.map((r) =>
              r.code === row.code
                ? {
                    ...r,
                    zdf: quote.zdf,
                    cm5: quote.cm5,
                    intraday: row.intraday,
                    klineShape: row.klineShape,
                    klineYin: row.klineYin,
                    klineSize: row.klineSize,
                    klineUpperShadow: row.klineUpperShadow,
                    klineLowerShadow: row.klineLowerShadow,
                    volumeExpanded: row.volumeExpanded,
                    rsiScore: row.rsiScore,
                    rsiPattern: row.rsiPattern,
                  }
                : r
            )
          );
        },
      }).catch(() => {
        // 取数失败保持原形态即可
      });
    }, 300);
    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
    // displayList / shortScoreData 故意不进依赖（由 ref 读取），否则合并形态会触发自身重跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ontrain, trainDate, displayMode, trainTime, timeIdx, timeStarted, currentPage, pageSize, shortScoreLoading, todayScoreLoading, shortScoreTrainDate, scoreStale]);

  // 换训练日 / 退出训练：清空分钟缓存，避免下一日复用上一日的数据
  useEffect(() => {
    intradayTrendsRef.current = {};
    intradayKlinesRef.current = {};
  }, [trainDate, ontrain]);

  /**
   * 交易模式「股票名称」表头里的板块筛选面板
   *
   * 板块列改为名称后的标签展示后，筛选入口仍保留在表头：
   * 勾选逻辑（shortScoreBoards / isHiddenByHeaderFilter / scorePoolCodes）完全不变。
   */
  const boardFilterOverlay = (
    <div className={styles.shapeFilterPanel} onClick={(e) => e.stopPropagation()}>
      {/* 板块阶段判定状态：「启动」需连续 3 日板块效应，是滞后 2 日的复盘标签 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '2px 4px 6px',
          fontSize: 10,
          color: 'var(--hint-color)',
        }}
        title="板块效应启动判定：成分池只用当日强势股快照、只对计数做 EMA、阈值全部为当日横截面分位、资金项反向、分时特征不进质量分。只用 110 个行业与 T 日及之前数据；启动标签连续 3 日确认，天然滞后 2 日，属复盘标签而非买点"
      >
        <span style={{ flex: '1 1 auto', minWidth: 0 }}>
          {boardStageLoading
            ? '板块阶段判定中…'
            : boardStageInfo || '板块阶段未判定（短线评分完成后自动计算）'}
        </span>
        <a onClick={() => setBoardStageNonce((n) => n + 1)}>
          <SyncOutlined spin={boardStageLoading} /> 重算
        </a>
      </div>
      {(() => {
        const stages = Object.values(boardStageMap)
          .filter((s) => s.start || s.s2_candidate)
          .sort((a, b) => Number(b.start) - Number(a.start) || b.quality - a.quality)
          .slice(0, 12);
        if (!stages.length) {
          return null;
        }
        return (
          <div
            style={{
              padding: '4px',
              marginBottom: 6,
              border: '1px solid var(--border-color)',
              borderRadius: 4,
              maxHeight: 180,
              overflowY: 'auto',
            }}
          >
            <div style={{ fontSize: 10, color: 'var(--hint-color)', marginBottom: 2 }}>
              当日板块效应候选（110 行业口径，启动优先）· 三角色只标注关注对象，不是买点
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
              {stages.map((s) => (
                <span
                  key={s.industry}
                  style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  {s.industry}
                  <BoardStageMark stage={s} compact />
                  <BoardRoleChips roles={s.roles} flags={s.role_flags} />
                </span>
              ))}
            </div>
          </div>
        );
      })()}
      <div style={{ padding: '0 4px 4px', fontSize: 10, color: 'var(--hint-color)' }}>
        {industryBoardScope
          ? '筛选项按 110 行业口径聚合（与板块效应判定同源），启动行业置顶'
          : '判定数据未就绪：暂按东财「所属板块」前 3 个聚合'}
      </div>
      <div className={styles.shapeFilterActions}>
        <Checkbox
          checked={boardFilterItems.length > 0 && shortScoreBoards.length === boardFilterItems.length}
          indeterminate={shortScoreBoards.length > 0 && shortScoreBoards.length < boardFilterItems.length}
          onChange={(e) =>
            handleBoardFilterChange(e.target.checked ? boardFilterItems.map((o) => o.value) : [])
          }
        >
          全选
        </Checkbox>
        <a onClick={() => handleBoardFilterChange([])}>清空</a>
      </div>
      <Checkbox.Group
        value={shortScoreBoards}
        onChange={(v) => handleBoardFilterChange((v as string[]) || [])}
        className={styles.shapeFilterList}
      >
        {boardFilterItems.map((o) => (
          <Checkbox
            key={o.value}
            value={o.value}
            disabled={!o.count && shortScoreBoards.indexOf(o.value) < 0}
          >
            {o.label}
            <span className={styles.shapeFilterCount}>({o.count})</span>
            {boardStageMap[o.label] ? <BoardStageMark stage={boardStageMap[o.label]} /> : null}
          </Checkbox>
        ))}
      </Checkbox.Group>
    </div>
  );

  /** 交易模式「自定义标签」表头筛选面板：多选，命中任一标签即显示；「无标签」取未打标签的股票 */
  const tagFilterOverlay = (
    <div className={styles.shapeFilterPanel} onClick={(e) => e.stopPropagation()}>
      <div className={styles.shapeFilterActions}>
        <Checkbox
          checked={
            customTagFilterOptions.length > 0 && shortScoreTagFilter.length === customTagFilterOptions.length + 1
          }
          indeterminate={shortScoreTagFilter.length > 0 && shortScoreTagFilter.length < customTagFilterOptions.length + 1}
          onChange={(e) =>
            handleTagFilterChange(
              e.target.checked
                ? [TAG_FILTER_NONE, ...customTagFilterOptions.map((o) => o.value)]
                : []
            )
          }
        >
          全选
        </Checkbox>
        <a onClick={() => handleTagFilterChange([])}>清空</a>
      </div>
      <Checkbox.Group
        value={shortScoreTagFilter}
        onChange={(v) => handleTagFilterChange((v as string[]) || [])}
        className={styles.shapeFilterList}
      >
        <Checkbox value={TAG_FILTER_NONE}>
          无标签
          <span className={styles.shapeFilterCount}>({customTagUntaggedCount})</span>
        </Checkbox>
        {customTagFilterOptions.map((o) => (
          <Checkbox key={o.value} value={o.value}>
            {o.label}
            <span className={styles.shapeFilterCount}>({o.count})</span>
          </Checkbox>
        ))}
      </Checkbox.Group>
    </div>
  );

  return (
    <>
      {/* 操作区占满整行；下方「评分结果列表 | 个股信息面板」平分宽度 */}
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div className={classNames(styles.header, styles.actbar)}>
        <div>
          <Select
            value={bktype}
            onSelect={(v) => {
              if (v === bktype) {
                return;
              }
              // 切换板块类型：清空已选板块（行业与概念板块不通用）
              setSelectedSecids([]);
              onChangeBK(v, '');
            }}
            style={{ marginRight: 10 }}
          >
            <Select.Option value={BKType.Industry}>行业板块</Select.Option>
            <Select.Option value={BKType.Gainian}>概念板块</Select.Option>
          </Select>
          <Select
            className={styles.boardSelect}
            mode="multiple"
            value={selectedSecids}
            onChange={(v) => setSelectedSecids(v as string[])}
            style={{ minWidth: 220, maxWidth: 460 }}
            placeholder={bktype === BKType.Industry ? '选择行业板块（可多选）' : '选择概念板块（可多选）'}
            showSearch
            optionFilterProp="children"
            maxTagCount="responsive"
            allowClear
          >
            <Select.Option value={STRONG_POOL_SECID} key={STRONG_POOL_SECID}>
              强势股（60日新高 / 多次涨停）
            </Select.Option>
            <Select.Option value={ZT_POOL_SECID} key={ZT_POOL_SECID}>
              涨停股票（ZTList）
            </Select.Option>
            {bktype === BKType.Gainian && (
              <Select.Option value={THEME_ONLY_SECID} key={THEME_ONLY_SECID}>
                只看题材
              </Select.Option>
            )}
            {bktype === BKType.Gainian && (
              <Select.Option value={CONCEPT_ONLY_SECID} key={CONCEPT_ONLY_SECID}>
                只看概念
              </Select.Option>
            )}
            {bktype === BKType.Gainian && (
              <Select.Option value={STYLE_ONLY_SECID} key={STYLE_ONLY_SECID}>
                只看风格
              </Select.Option>
            )}
            {(bktype === BKType.Industry ? industries : gainians).map((i) => (
              <Select.Option value={i.secid} key={i.code}>
                {i.name}
              </Select.Option>
            ))}
          </Select>
        </div>
        <div>
          <Input size="small" placeholder="名字过滤" value={nameFilter} onChange={(e) => setNameFilter(e.target.value)} style={{ width: 100, marginRight: 8 }} />
          <InputNumber step={1} onChange={setFdays} min={1} defaultValue={8} style={{ width: 60 }} />
          <span>天</span>&nbsp;
          <Checkbox.Group
            options={kFilterOptions}
            value={ftypes}
            onChange={updateFtypes}
          />
          <span
            style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 4 }}
            title="均线过滤：只保留收盘价站上所选全部均线的股票（多选取交集）"
          >
            <span style={{ fontSize: 12 }}>均线</span>
            <Select
              mode="multiple"
              allowClear
              size="small"
              placeholder="选择均线"
              value={maPeriods}
              onChange={(v) => updateMaPeriods((v as number[]).map((x) => Number(x)))}
              style={{ minWidth: 160, maxWidth: 260 }}
              options={MA_FILTER_OPTIONS.map((p) => ({ label: `MA${p}`, value: p }))}
              maxTagCount="responsive"
            />
          </span>
          <span
            style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 4 }}
            title="均线区间过滤：只保留收盘价在短均线之上、长均线之下的股票（价在两条均线之间，对应上升中继回调）。与左边的「均线」多选同时设置时取交集"
          >
            <span style={{ fontSize: 12 }}>区间</span>
            <Select
              size="small"
              allowClear
              placeholder="均线区间"
              value={maBandSel || undefined}
              onChange={(v) => updateMaBand((v as string) || '')}
              style={{ minWidth: 130 }}
              options={MA_BAND_OPTIONS.filter((o) => o.value)}
            />
          </span>
          <Checkbox
            checked={excludeStarBse}
            onChange={(e) => {
              setExcludeStarBse(e.target.checked);
              setCurrentPage(1);
            }}
            style={{ marginLeft: 8 }}
          >
            排除科创板+北交所
          </Checkbox>
          <span
            style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 4 }}
            title="按流通市值区间筛选（亿元）：同时作用于列表展示与候选池（交易模式 / 当日形态）"
          >
            <Checkbox
              checked={marketCapFilterEnabled}
              onChange={(e) => {
                setMarketCapFilterEnabled(e.target.checked);
                setCurrentPage(1);
              }}
            >
              市值
            </Checkbox>
            <InputNumber
              size="small"
              min={0}
              max={100000}
              step={10}
              value={marketCapMin}
              disabled={!marketCapFilterEnabled}
              onChange={(v) => {
                setMarketCapMin(typeof v === 'number' ? v : 20);
                setCurrentPage(1);
              }}
              style={{ width: 64 }}
              title="市值区间下限（亿元）"
            />
            <span>~</span>
            <InputNumber
              size="small"
              min={0}
              max={100000}
              step={10}
              value={marketCapMax}
              disabled={!marketCapFilterEnabled}
              onChange={(v) => {
                setMarketCapMax(typeof v === 'number' ? v : 200);
                setCurrentPage(1);
              }}
              style={{ width: 64 }}
              title="市值区间上限（亿元）"
            />
            <span>亿</span>
          </span>
          &nbsp;
          {filtering && <span>筛选中...</span>}
          <Button
            size="small"
            onClick={handleFilterLeaders}
            loading={leaderLoading && leaderProgress === 0}
            style={{ marginLeft: 4 }}
          >
            龙头识别
          </Button>
          <Button
            size="small"
            onClick={handleRiskFilter}
            loading={riskLoading && riskProgress === 0}
            style={{ marginLeft: 4 }}
          >
            排雷
          </Button>
          <Button
            size="small"
            onClick={handleCheckSignals}
            loading={signalLoading && signalProgress === 0}
            style={{ marginLeft: 4 }}
          >
            择时
          </Button>
          <Button
            size="small"
            onClick={handleMainInFilter}
            loading={mainInLoading && mainInProgress === 0}
            style={{ marginLeft: 4 }}
          >
            主力建仓
          </Button>
          <Button
            size="small"
            onClick={() => handleShortScore()}
            loading={shortScoreLoading}
            style={{ marginLeft: 4 }}
            title={`进入交易模式：按${
              !ontrain
                ? '行情最后一个交易日'
                : timeFinished
                  ? '训练日当天的完整日K'
                  : '上一交易日的日K（训练时间到 15:00 收盘后才用当天数据）'
            }加载列表，用于观察K线形态、RSI、市值、板块阶段与板块内角色；表头勾选过滤生效时只处理列表可见的股票`}
          >
            {shortScoreLoading
              ? shortScoreBackfill
                ? `历史数据补全 ${Math.round((shortScoreBackfill.done / Math.max(1, shortScoreBackfill.total)) * 100)}%`
                : `加载中 ${shortScoreProgress}%`
              : '交易模式'}
          </Button>
          {SHOW_SHORT_SCORE_UI && (
            <Button
              size="small"
              onClick={openHistoryFill}
              loading={historyFilling && historyFillTotal === 0}
              style={{ marginLeft: 4 }}
              title="按选择的时间区间，把当前股票列表的短线评分逐日补算进缓存（增量：已覆盖的交易日直接跳过，中断后再次点击可续算）"
            >
              {historyFilling
                ? historyFillTotal
                  ? `补全 ${historyFillDone}/${historyFillTotal}`
                  : '补全准备中...'
                : '短线评分（历史补全）'}
            </Button>
          )}
          <Button
            size="small"
            onClick={handleTodayScore}
            loading={todayScoreLoading}
            style={{ marginLeft: 4 }}
            title="当日形态识别：处理当前过滤结果的全部股票（不分页），更新只依赖K线的当日K线形态与 RSI（当日K线未生成时用分时补全）。表头勾选（K线形态 / RSI形态 / 板块）同样计入候选股票。这里不计算综合评分，也不产出买点"
          >
            {todayScoreLoading ? `当日形态中 ${todayScoreProgress}%` : `当日形态(${todayScoreCount})`}
          </Button>
          {SHOW_SHORT_SCORE_UI && displayMode === 'shortScore' && shortScoreDate && (
            <span
              style={{ marginLeft: 8, fontSize: 12, color: scoreStale ? '#faad14' : 'var(--secondary-text-color)' }}
              title="当前结果列表对应的数据基准日；训练日推进不会自动重算，点「交易模式」才会按新训练日更新"
            >
              基准日 {shortScoreDate}
              {scoreStale
                ? '（已过期，仅显示收藏股票，点「短线评分」重算）'
                : shortScorePrevBase
                  ? timeFinished
                    ? '（上一交易日口径，推进已到收盘，点「短线评分」可按当天数据重算）'
                    : '（上一交易日口径，训练时间走到 15:00 后再执行才用当天数据）'
                  : ''}
            </span>
          )}
          {SHOW_SHORT_SCORE_UI && displayMode === 'shortScore' && (
            <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Checkbox
                checked={shortScoreFilterEnabled}
                onChange={(e) => {
                  setShortScoreFilterEnabled(e.target.checked);
                  setCurrentPage(1);
                }}
              />
              <InputNumber
                size="small"
                min={0}
                max={250}
                value={shortScoreFilterBeforeDays}
                onChange={(v) => {
                  setShortScoreFilterBeforeDays(typeof v === 'number' ? v : 3);
                  setCurrentPage(1);
                }}
                style={{ width: 52 }}
                title="从多少个交易日前开始回溯（窗口不含最近这么多个交易日）"
              />
              <span>天前近</span>
              <InputNumber
                size="small"
                min={1}
                max={250}
                value={shortScoreFilterWindowDays}
                onChange={(v) => {
                  setShortScoreFilterWindowDays(typeof v === 'number' ? v : 15);
                  setCurrentPage(1);
                }}
                style={{ width: 52 }}
                title="过滤窗口长度（交易日数量）"
              />
              <span>日出现过≥</span>
              <InputNumber
                size="small"
                min={0}
                max={100}
                step={5}
                value={shortScoreFilterScore}
                onChange={(v) => {
                  setShortScoreFilterScore(typeof v === 'number' ? v : 60);
                  setCurrentPage(1);
                }}
                style={{ width: 56 }}
              />
              <span>分</span>
            </span>
          )}
          {SHOW_SHORT_SCORE_UI && displayMode === 'shortScore' && (
            <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Checkbox
                checked={shortScoreRsiFilterEnabled}
                onChange={(e) => {
                  setShortScoreRsiFilterEnabled(e.target.checked);
                  setCurrentPage(1);
                }}
              />
              <span>RSI评分&gt;</span>
              <InputNumber
                size="small"
                min={0}
                max={40}
                step={5}
                value={shortScoreRsiFilterScore}
                onChange={(v) => {
                  setShortScoreRsiFilterScore(typeof v === 'number' ? v : 30);
                  setCurrentPage(1);
                }}
                style={{ width: 56 }}
              />
              <span>分</span>
            </span>
          )}
          {SHOW_SHORT_SCORE_UI && displayMode === 'shortScore' && (
            <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Checkbox
                checked={shortScoreBuyFilterEnabled}
                onChange={(e) => {
                  setShortScoreBuyFilterEnabled(e.target.checked);
                  setCurrentPage(1);
                }}
                title="买入信号阈值过滤：仅保留「跳升买入」达标的股票（评分单日跳升 ≥ Δ 分 且 评分 ≥ 下限）。同时决定形态识别候选池：勾选后「交易模式 / 当日形态」只处理可见的股票。结果列表不再展示信号列：买入信号见右侧面板评分图，卖出侧为持仓股的 ATR 趋势信号提示"
              />
              <span>买入信号：单日跳升≥</span>
              <InputNumber
                size="small"
                min={1}
                max={100}
                step={5}
                value={shortScoreBuyFilterDelta}
                onChange={(v) => {
                  setShortScoreBuyFilterDelta(typeof v === 'number' ? v : SHORT_SCORE_SIGNAL_PARAMS.buyDelta);
                  setCurrentPage(1);
                }}
                style={{ width: 52 }}
                title="评分单日跳升阈值（分）"
              />
              <span>分 且 评分≥</span>
              <InputNumber
                size="small"
                min={0}
                max={100}
                step={5}
                value={shortScoreBuyFilterScore}
                onChange={(v) => {
                  setShortScoreBuyFilterScore(typeof v === 'number' ? v : SHORT_SCORE_SIGNAL_PARAMS.riseMinScore);
                  setCurrentPage(1);
                }}
                style={{ width: 52 }}
                title="买入评分下限（分）"
              />
              <span>分</span>
            </span>
          )}
          {SHOW_SHORT_SCORE_UI && displayMode === 'shortScore' && (
            <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Checkbox
                checked={shortScoreShowNotListed}
                onChange={(e) => {
                  setShortScoreShowNotListed(e.target.checked);
                  setCurrentPage(1);
                }}
                title="训练回看历史日时，当前成分股里包含当时还没上市的新股；默认隐藏它们，勾选后可查看"
              />
              <span>显示未上市</span>
            </span>
          )}
          {ontrain && (
            <span style={{ marginLeft: 4, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--secondary-text-color)' }}>训练日</span>
              <span style={{ fontSize: 12, fontWeight: 'bold' }}>{trainDate || '--'}</span>
              <Button
                size="small"
                disabled={!prevTrainDay || shortScoreLoading || todayScoreLoading}
                onClick={handlePrevTrainDay}
                title="回退到上一个交易日，并把训练日与训练进度落盘；列表会按该日重新计算，便于核对历史数据"
              >
                上一天
              </Button>
              <Button
                size="small"
                disabled={!nextTrainDay || shortScoreLoading || todayScoreLoading}
                onClick={handleNextTrainDay}
                title="推进到下一个交易日，并把训练日与训练进度落盘（下次启动从此日继续）"
              >
                下一天
              </Button>
              <Button
                size="small"
                disabled={trainCalendarDays.length <= 1 || shortScoreLoading || todayScoreLoading}
                onClick={handleRandomTrainDay}
                title="在训练周期内随机选择一个交易日（同样会落盘训练日与进度，并按该日重新计算列表）"
              >
                随机一天
              </Button>
              {trainFinished && (
                <span style={{ fontSize: 12, color: 'var(--secondary-text-color)' }}>（已到窗口最后一天）</span>
              )}
            </span>
          )}
          {ontrain && (
            <span style={{ marginLeft: 4, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--secondary-text-color)' }}>训练时间</span>
              <span style={{ fontSize: 12, fontWeight: 'bold', fontVariantNumeric: 'tabular-nums' }}>{trainTime}</span>
              <Tooltip title={timePlaying ? '暂停时间推进' : '开始推进时间（09:25 → 11:30 → 13:00 → 15:00）'}>
                <Button
                  size="small"
                  type={timePlaying ? 'primary' : 'text'}
                  icon={timePlaying ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
                  onClick={toggleTimePlay}
                />
              </Tooltip>
              {TRAIN_TIME_SPEEDS.map((s) => (
                <Tooltip key={`ts_${s}`} title={s === 1 ? '按真实时间推进（1分钟/分钟）' : `${s} 倍速推进`}>
                  <Button size="small" type={timeSpeed === s ? 'primary' : 'text'} onClick={() => playTimeAtSpeed(s)}>
                    {`X${s}`}
                  </Button>
                </Tooltip>
              ))}
              <Tooltip title="完成（直接到收盘 15:00，显示完整分时与日K）">
                <Button size="small" type="text" icon={<StepForwardOutlined />} onClick={finishTimePlay} />
              </Tooltip>
            </span>
          )}
          {ontrain && (
            <Button
              size="small"
              onClick={() => setHoldingsOpen(true)}
              style={{ marginLeft: 4 }}
              title="查看当前训练持仓（共享账户，按训练日收盘价估值），点击股票名称可打开对应详情"
            >
              {`当前持仓(${holdingRows.length})`}
            </Button>
          )}
          {SHOW_SHORT_SCORE_UI && ontrain && (
            <Button
              size="small"
              onClick={(e) => handlePrecompute(e.shiftKey || e.altKey)}
              loading={precomputing}
              style={{ marginLeft: 4 }}
              title="默认增量：只补窗口内还缺的交易日，已有的直接复用；按住 Shift 点击 = 整段强制重算"
            >
              {precomputing
                ? `预计算中 ${precomputeDone}/${precomputeTotal || '-'}`
                : '预计算训练评分'}
            </Button>
          )}
          {SHOW_SHORT_SCORE_UI && ontrain && precomputeMsg && (
            <span style={{ marginLeft: 6, fontSize: 12, color: 'var(--secondary-text-color)' }}>{precomputeMsg}</span>
          )}
          {displayMode !== 'stocks' && (
            <Button
              size="small"
              onClick={() => setDisplayMode('stocks')}
              style={{ marginLeft: 4 }}
            >
              返回股票
            </Button>
          )}
        </div>
      </div>
      {/* 列表与个股面板左右平分；没有面板时列表占满 */}
      <div style={{ display: 'flex', flex: '1 1 0%', minHeight: 0, overflow: 'hidden' }}>
        <div
          style={{
            flex: panelRow ? '1 1 50%' : '1 1 100%',
            minWidth: 0,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
      {displayMode === 'stocks' ? (
        <Row className={styles.header}>
          <Col span={4}>名字</Col>
          <Col span={3}>最新价</Col>
          <Col span={3}>涨跌额</Col>
          <Col span={3}>
            涨跌幅
            <Button size="small" type="text" icon={sortTypes.zdf == 1 ? <CaretUpOutlined /> : sortTypes.zdf == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('zdf')} />
          </Col>
          <Col span={3}>
            流通市值
            <Button size="small" type="text" icon={sortTypes.lt == 1 ? <CaretUpOutlined /> : sortTypes.lt == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('lt')} />
          </Col>
          <Col span={2}>
            换手率
            <Button size="small" type="text" icon={sortTypes.hsl == 1 ? <CaretUpOutlined /> : sortTypes.hsl == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('hsl')} />
          </Col>
          <Col span={2}>
            当日主力净流入
            <Button size="small" type="text" icon={sortTypes.main_in == 1 ? <CaretUpOutlined /> : sortTypes.main_in == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('main_in')} />
          </Col>
          <Col span={2}>
            5日主力净流入
            <Button size="small" type="text" icon={sortTypes.main_in_5d == 1 ? <CaretUpOutlined /> : sortTypes.main_in_5d == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('main_in_5d')} />
          </Col>
          <Col span={2}>
            <Tooltip title="独立派生表按交易日计算 w = 0.5^(Δt/1.5)，权重低于 0.05 的成员不再展示；当日强势股权重为 1.000">
              观察权重
            </Tooltip>
          </Col>
        </Row>
      ) : displayMode === 'leaders' ? (
        <Row className={styles.header}>
          <Col span={4}>股票代码</Col>
          <Col span={3}>
            龙头得分
            <Button size="small" type="text" icon={sortTypes.leader_score == 1 ? <CaretUpOutlined /> : sortTypes.leader_score == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('leader_score')} />
          </Col>
          <Col span={3}>
            5日涨幅
            <Button size="small" type="text" icon={sortTypes.ret_5d == 1 ? <CaretUpOutlined /> : sortTypes.ret_5d == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('ret_5d')} />
          </Col>
          <Col span={3}>
            20日涨幅
            <Button size="small" type="text" icon={sortTypes.ret_20d == 1 ? <CaretUpOutlined /> : sortTypes.ret_20d == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('ret_20d')} />
          </Col>
          <Col span={3}>
            资金流入(百万)
            <Button size="small" type="text" icon={sortTypes.net_inflow == 1 ? <CaretUpOutlined /> : sortTypes.net_inflow == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('net_inflow')} />
          </Col>
          <Col span={2}>涨停次数</Col>
          <Col span={3}>
            换手率
            <Button size="small" type="text" icon={sortTypes.turnover == 1 ? <CaretUpOutlined /> : sortTypes.turnover == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('turnover')} />
          </Col>
          <Col span={3}>
            行业相关性
            <Button size="small" type="text" icon={sortTypes.industry_corr == 1 ? <CaretUpOutlined /> : sortTypes.industry_corr == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('industry_corr')} />
          </Col>
        </Row>
      ) : displayMode === 'risk' ? (
        <Row className={styles.header}>
          <Col span={5}>股票代码</Col>
          <Col span={3}>状态</Col>
          <Col span={4}>未通过原因</Col>
          <Col span={4}>
            流通市值
            <Button size="small" type="text" icon={sortTypes.circ_mv == 1 ? <CaretUpOutlined /> : sortTypes.circ_mv == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('circ_mv')} />
          </Col>
          <Col span={4}>
            日均成交额
            <Button size="small" type="text" icon={sortTypes.avg_amount == 1 ? <CaretUpOutlined /> : sortTypes.avg_amount == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('avg_amount')} />
          </Col>
          <Col span={4}>
            距高点回撤
            <Button size="small" type="text" icon={sortTypes.decline_from_high == 1 ? <CaretUpOutlined /> : sortTypes.decline_from_high == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('decline_from_high')} />
          </Col>
        </Row>
      ) : displayMode === 'signals' ? (
        <Row className={styles.header}>
          <Col span={5}>股票代码</Col>
          <Col span={3}>状态</Col>
          <Col span={4}>信号类型</Col>
          <Col span={4}>信号强度</Col>
          <Col span={4}>
            量比
            <Button size="small" type="text" icon={sortTypes.volume_ratio == 1 ? <CaretUpOutlined /> : sortTypes.volume_ratio == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('volume_ratio')} />
          </Col>
          <Col span={4}>
            回调深度
            <Button size="small" type="text" icon={sortTypes.callback_depth == 1 ? <CaretUpOutlined /> : sortTypes.callback_depth == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('callback_depth')} />
          </Col>
        </Row>
      ) : displayMode === 'shortScore' ? (
        <Row className={styles.header}>
          <Col span={5}>
            <span
              className={styles.klineShapeHeader}
              title="板块列已移除；板块筛选入口保留在此处：点漏斗可按行业勾选过滤（Excel 式多选，同时决定列表显示与形态识别候选池）"
            >
              <span className={styles.klineShapeHeaderText}>股票名称</span>
              <Dropdown
                trigger={['click']}
                placement="bottomLeft"
                overlayClassName={(styles as any).shapeFilterOverlay}
                overlay={boardFilterOverlay}
              >
                <Button
                  size="small"
                  type="text"
                  icon={<FilterOutlined />}
                  className={classNames(styles.filterbtn, { [styles.filterbtnActive]: shortScoreBoards.length > 0 })}
                  title={
                    shortScoreBoards.length
                      ? `已按 ${shortScoreBoards.length} 个板块过滤（点击修改）；同时缩小「交易模式 / 当日形态」的候选股票`
                      : '按所属行业 / 板块勾选过滤（Excel 式多选，属于任一所选板块即显示）；同时决定列表显示与形态识别候选池'
                  }
                />
              </Dropdown>
            </span>
          </Col>
          <Col span={3}>
            <span
              className={styles.klineShapeHeader}
              title="右侧单股面板给收藏股打的自定义标签；点漏斗可按标签勾选过滤，命中任一即显示，也可筛选「无标签」"
            >
              <span className={styles.klineShapeHeaderText}>自定义标签</span>
              <Dropdown
                trigger={['click']}
                placement="bottomLeft"
                overlayClassName={(styles as any).shapeFilterOverlay}
                overlay={tagFilterOverlay}
              >
                <Button
                  size="small"
                  type="text"
                  icon={<FilterOutlined />}
                  className={classNames(styles.filterbtn, {
                    [styles.filterbtnActive]: shortScoreTagFilter.length > 0,
                  })}
                  title={
                    shortScoreTagFilter.length
                      ? `已按 ${shortScoreTagFilter.length} 个标签过滤（点击修改）`
                      : '按自定义标签勾选过滤（多选，命中任一即显示，支持「无标签」）'
                  }
                />
              </Dropdown>
            </span>
          </Col>
          <Col
            span={2}
            style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
            title="当日涨跌幅：由当日分时最新价相对昨收（首根分时 last）计算，交易时段实时刷新；点击表头排序"
          >
            涨幅
            <Button size="small" type="text" icon={sortTypes.zdf == 1 ? <CaretUpOutlined /> : sortTypes.zdf == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('zdf')} />
          </Col>
          <Col
            span={2}
            style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
            title="5分钟涨速：由当日分时最新价相对 5 分钟前分时点计算，交易时段实时刷新；点击表头排序"
          >
            5分钟涨速
            <Button size="small" type="text" icon={sortTypes.cm5 == 1 ? <CaretUpOutlined /> : sortTypes.cm5 == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('cm5')} />
          </Col>
          <Col
            span={2}
            style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
            title="近10个交易日涨幅（%）：按评分基准日前的日K计算，不引入未来数据；点击表头排序"
          >
            近10日涨幅
            <Button size="small" type="text" icon={sortTypes.chg10d == 1 ? <CaretUpOutlined /> : sortTypes.chg10d == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('chg10d')} />
          </Col>
          <Col
            span={2}
            style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
            title="流通市值（亿元）：取自当前板块股票池 / 强势股池快照；收藏但不在池子里的股票取详情接口，与工具栏「市值区间」筛选同一口径；结果行本身不带市值"
          >
            流通市值
          </Col>
          <Col
            span={2}
            style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
            title={`板块成份股强势度：以 ${strengthSummary?.asOf || '当前日期'} 为基准、往前 ${strengthSummary?.window || fdays} 个交易日为窗口（n=fdays），按阳线主动性/攻击持续性/跳空缺口/趋势斜率四类指标在板块成份股内做横截面百分位合成，再做位置透支、形态惩罚与突破加分；0~100，越高越强。${strengthLoading ? '正在计算…' : strengthSummary ? `本轮参与 ${strengthSummary.n} 只，绝对分中位数 ${strengthSummary.sectorMedian?.toFixed(1)}，强势占比 ${((strengthSummary.strongRatio ?? 0) * 100).toFixed(0)}%。` : ''}点击表头排序，悬停分数看分项`}
          >
            强势度
            <Button size="small" type="text" icon={sortTypes[STRENGTH_SORT_KEY] == 1 ? <CaretUpOutlined /> : sortTypes[STRENGTH_SORT_KEY] == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType(STRENGTH_SORT_KEY)} />
          </Col>
          <Col span={2} title="RSI 仅计算与展示，不计入个股综合分（用于形态识别，不用于择时）">
            RSI
            <Button size="small" type="text" icon={sortTypes.rsiScore == 1 ? <CaretUpOutlined /> : sortTypes.rsiScore == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('rsiScore')} />
          </Col>
          <Col span={2} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            <span
              className={styles.klineShapeHeader}
              title="RSI 评分逻辑识别出的「当日」形态：超买回踩企稳/回踩中、超卖反转、金叉、死叉、金叉在即、修复中、多头/空头排列、超买钝化。点漏斗可勾选形态过滤（Excel 式，同时决定列表显示与形态识别候选池：勾选后「交易模式 / 当日形态」只处理可见的股票）"
            >
              <span className={styles.klineShapeHeaderText}>RSI形态识别</span>
              <Dropdown
                trigger={['click']}
                placement="bottomLeft"
                overlayClassName={styles.shapeFilterOverlay}
                overlay={
                  <div className={styles.shapeFilterPanel} onClick={(e) => e.stopPropagation()}>
                    <div className={styles.shapeFilterActions}>
                      <Checkbox
                        checked={
                          RSI_SHAPE_FILTER_OPTIONS.length > 0 &&
                          shortScoreRsiShapes.length === RSI_SHAPE_FILTER_OPTIONS.length
                        }
                        indeterminate={
                          shortScoreRsiShapes.length > 0 &&
                          shortScoreRsiShapes.length < RSI_SHAPE_FILTER_OPTIONS.length
                        }
                        onChange={(e) =>
                          handleRsiShapeFilterChange(
                            e.target.checked ? RSI_SHAPE_FILTER_OPTIONS.map((o) => o.value) : []
                          )
                        }
                      >
                        全选
                      </Checkbox>
                      <a onClick={() => handleRsiShapeFilterChange([])}>清空</a>
                    </div>
                    <Checkbox.Group
                      value={shortScoreRsiShapes}
                      onChange={(v) => handleRsiShapeFilterChange((v as string[]) || [])}
                      className={styles.shapeFilterList}
                    >
                      {rsiShapeFilterItems.map((o) => (
                        <Checkbox
                          key={o.value || '__unrecognized__'}
                          value={o.value}
                          disabled={!o.count && shortScoreRsiShapes.indexOf(o.value) < 0}
                        >
                          {o.label}
                          <span className={styles.shapeFilterCount}>({o.count})</span>
                        </Checkbox>
                      ))}
                    </Checkbox.Group>
                  </div>
                }
              >
                <Button
                  size="small"
                  type="text"
                  icon={<FilterOutlined />}
                  className={classNames(styles.filterbtn, { [styles.filterbtnActive]: shortScoreRsiShapes.length > 0 })}
                  title={
                    shortScoreRsiShapes.length
                      ? `已按 ${shortScoreRsiShapes.length} 种RSI形态过滤（点击修改）；同时缩小「交易模式 / 当日形态」的候选股票`
                      : '按RSI形态勾选过滤（Excel 式多选）；同时决定列表显示与形态识别候选池：勾选后「交易模式 / 当日形态」只处理可见的股票'
                  }
                />
              </Dropdown>
            </span>
          </Col>
          <Col span={2} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            <span className={styles.klineShapeHeader} title="最新交易日的单根K线形态（复用技术形态识别：宝剑线/十字星/黄昏星/启明星/铁锤线/海绵宝宝…）。十字星=小实体且上下影线差不多长，上影线长于下影线=黄昏星，下影线长于上影线=启明星。点漏斗可勾选形态过滤（Excel 式，同时决定列表显示与形态识别候选池：勾选后「交易模式 / 当日形态」只处理可见的股票）。排序：先阳线后阴线；阳线按 铁锤线 > 倒宝剑线 > 十字星 > 黄昏星 > 启明星 > 螺旋桨 > 纺锤线 > 地线宝宝 > 中海绵宝宝 > 大海绵宝宝 > 天线宝宝 > 倒铁锤线 > 宝剑线，阴线按 倒宝剑线 > 十字星 > 黄昏星 > 启明星 > 铁锤线 > 螺旋桨 > 纺锤线 > 宝剑线 > 倒铁锤线 > 地线宝宝 > 天线宝宝 > 中海绵宝宝 > 大海绵宝宝；同一形态内再按（下影-上影）从小到大，仍相同按K线实体大小。">
              <span className={styles.klineShapeHeaderText}>K线形态</span>
              <Dropdown
                trigger={['click']}
                placement="bottomLeft"
                overlayClassName={styles.shapeFilterOverlay}
                overlay={
                  <div className={styles.shapeFilterPanel} onClick={(e) => e.stopPropagation()}>
                    <div className={styles.shapeFilterActions}>
                      <Checkbox
                        checked={
                          KLINE_SHAPE_FILTER_OPTIONS.length > 0 &&
                          shortScoreKlineShapes.length === KLINE_SHAPE_FILTER_OPTIONS.length
                        }
                        indeterminate={
                          shortScoreKlineShapes.length > 0 &&
                          shortScoreKlineShapes.length < KLINE_SHAPE_FILTER_OPTIONS.length
                        }
                        onChange={(e) =>
                          handleKlineShapeFilterChange(
                            e.target.checked ? KLINE_SHAPE_FILTER_OPTIONS.map((o) => o.value) : []
                          )
                        }
                      >
                        全选
                      </Checkbox>
                      <a onClick={() => handleKlineShapeFilterChange([])}>清空</a>
                    </div>
                    <Checkbox.Group
                      value={shortScoreKlineShapes}
                      onChange={(v) => handleKlineShapeFilterChange((v as string[]) || [])}
                      className={styles.shapeFilterList}
                    >
                      {klineShapeFilterItems.map((o) => (
                        <Checkbox
                          key={o.value || '__unrecognized__'}
                          value={o.value}
                          disabled={!o.count && shortScoreKlineShapes.indexOf(o.value) < 0}
                        >
                          {o.label}
                          <span className={styles.shapeFilterCount}>({o.count})</span>
                        </Checkbox>
                      ))}
                    </Checkbox.Group>
                  </div>
                }
              >
                <Button
                  size="small"
                  type="text"
                  icon={<FilterOutlined />}
                  className={classNames(styles.filterbtn, { [styles.filterbtnActive]: shortScoreKlineShapes.length > 0 })}
                  title={
                    shortScoreKlineShapes.length
                      ? `已按 ${shortScoreKlineShapes.length} 种K线形态过滤（点击修改）；同时缩小「交易模式 / 当日形态」的候选股票`
                      : '按K线形态勾选过滤（Excel 式多选，不区分阳线/阴线）；同时决定列表显示与形态识别候选池：勾选后「交易模式 / 当日形态」只处理可见的股票'
                  }
                />
              </Dropdown>
              <Button
                size="small"
                type="text"
                icon={
                  sortTypes[KLINE_SHAPE_SORT_KEY] == 1 ? (
                    <CaretUpOutlined />
                  ) : sortTypes[KLINE_SHAPE_SORT_KEY] == 2 ? (
                    <CaretDownOutlined />
                  ) : (
                    <CaretRightOutlined />
                  )
                }
                className={styles.sortbtn}
                onClick={() => updateSortType(KLINE_SHAPE_SORT_KEY)}
              />
            </span>
          </Col>
        </Row>
      ) : (
        <Row className={styles.header}>
          <Col span={2}>股票名称</Col>
          <Col span={2}>
            评分
            <Button size="small" type="text" icon={sortTypes.score == 1 ? <CaretUpOutlined /> : sortTypes.score == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('score')} />
          </Col>
          <Col span={2}>评级</Col>
          <Col span={2}>基础过滤</Col>
          <Col span={2}>
            流通市值
            <Button size="small" type="text" icon={sortTypes.circ_mv == 1 ? <CaretUpOutlined /> : sortTypes.circ_mv == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('circ_mv')} />
          </Col>
          <Col span={2}>
            近10日涨幅
            <Button size="small" type="text" icon={sortTypes.chg_10d == 1 ? <CaretUpOutlined /> : sortTypes.chg_10d == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('chg_10d')} />
          </Col>
          <Col span={3}>
            主力10日
            <Button size="small" type="text" icon={sortTypes.main_10d == 1 ? <CaretUpOutlined /> : sortTypes.main_10d == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('main_10d')} />
          </Col>
          <Col span={2}>
            散户10日
            <Button size="small" type="text" icon={sortTypes.retail_10d == 1 ? <CaretUpOutlined /> : sortTypes.retail_10d == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('retail_10d')} />
          </Col>
          <Col span={2}>
            场景
            <Button size="small" type="text" icon={sortTypes.score == 1 ? <CaretUpOutlined /> : sortTypes.score == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('score')} />
          </Col>
          <Col span={2} title="20日主力/散户累计线金叉死叉：轴上=交叉点位于0轴上方（净流入区间），轴下=0轴下方（净流出区间）">
            20日变盘
            <Button size="small" type="text" icon={sortTypes.flow_cross_20d_days == 1 ? <CaretUpOutlined /> : sortTypes.flow_cross_20d_days == 2 ? <CaretDownOutlined /> : <CaretRightOutlined />} className={styles.sortbtn} onClick={() => updateSortType('flow_cross_20d_days')} />
          </Col>
          <Col span={3}>操作建议</Col>
        </Row>
      )}
      {/* 表格高度严格取「列表列剩余空间」 */}
      <div
        className={styles.table}
        style={{ height: 'auto', flex: '1 1 0%', minHeight: 0, overflowY: 'auto' }}
      >
        {/* 分页条吸顶：放在表格可视区顶部并随滚动常驻，不依赖外层高度链，任何行数下都一定可见 */}
        <div
          style={{
            position: 'sticky',
            top: 0,
            zIndex: 2,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '2px 10px',
            borderBottom: '1px solid var(--border-color)',
            backgroundColor: 'var(--background-color)',
          }}
        >
          <span style={{ fontSize: 12, color: 'var(--secondary-text-color)' }}>
            共 {displayList.length} 条 · 第 {currentPage} 页
            {activeWindVane
              ? ` · 风向标 ${activeWindVane.secid ? `${activeWindVane.name || activeWindVane.code}（${activeWindVane.level}）` : '无'}`
              : ''}
          </span>
          <Pagination
            current={currentPage}
            pageSize={pageSize}
            total={displayList.length}
            onChange={onPageChange}
            showSizeChanger={false}
            size="small"
            style={{ margin: 0 }}
          />
        </div>
        {displayMode === 'stocks' ? (
          displayList.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((s) => (
            <Row key={s.code} className={styles.row}>
              <Col span={4} style={{ cursor: 'pointer' }} onClick={() => onOpenStock(s.secid, s.name)}>
                {activeWindVane && activeWindVane.code === codeOfListItem(s) && (
                  <WindVaneTag vane={activeWindVane} />
                )}
                <WatchlistTag meta={(s as any).watchlist || watchlistMetaByCode[codeOfListItem(s)]} />
                {strongTagOf(s)}
                {s.name}
                <FavoriteTagsTag tags={favoriteTagsByCode[codeOfListItem(s)]} />
              </Col>
              <Col span={3} className={Utils.GetValueColor(s.zdd).textClass}>
                {s.zx.toFixed(2)}
              </Col>
              <Col span={3} className={Utils.GetValueColor(s.zdd).textClass}>
                {(s.zdd).toFixed(2)}
              </Col>
              <Col span={3} className={Utils.GetValueColor(s.zdf).textClass}>
                {s.zdf.toFixed(2) + '%'}
              </Col>
              <Col span={3}>{(s.lt).toFixed(2) + '亿'}</Col>
              <Col span={2}>{(s.hsl).toFixed(2) + '%'}</Col>
              <Col span={2} className={Utils.GetValueColor((s as any).main_in).textClass}>
                {formatMoneyFlow((s as any).main_in)}
              </Col>
              <Col span={2} className={Utils.GetValueColor((s as any).main_in_5d).textClass}>
                {formatMoneyFlow((s as any).main_in_5d)}
              </Col>
              <Col span={2}>
                {(() => {
                  const watch = (s as any).watchlist || watchlistMetaByCode[codeOfListItem(s)];
                  return watch ? watch.weight.toFixed(3) : '--';
                })()}
              </Col>
            </Row>
          ))
        ) : displayMode === 'leaders' ? (
          displayList.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((s: any) => (
            <Row key={s.ts_code} className={styles.row}>
              <Col span={4}>
                {strongTagOf(s)}
                <span>{s.ts_code}</span>
              </Col>
              <Col span={3} className={s.leader_score >= 70 ? 'text-up' : s.leader_score >= 50 ? '' : 'text-down'}>
                {s.leader_score?.toFixed?.(1) ?? s.leader_score}
              </Col>
              <Col span={3} className={Utils.GetValueColor(s.ret_5d).textClass}>
                {s.ret_5d?.toFixed?.(2) ?? s.ret_5d}%
              </Col>
              <Col span={3} className={Utils.GetValueColor(s.ret_20d).textClass}>
                {s.ret_20d?.toFixed?.(2) ?? s.ret_20d}%
              </Col>
              <Col span={3} className={Utils.GetValueColor(s.net_inflow).textClass}>
                {s.net_inflow?.toFixed?.(2) ?? s.net_inflow}M
              </Col>
              <Col span={2}>
                {s.limit_count}
              </Col>
              <Col span={3}>
                {s.turnover?.toFixed?.(2) ?? s.turnover}%
              </Col>
              <Col span={3}>
                {s.industry_corr?.toFixed?.(2) ?? s.industry_corr}
              </Col>
            </Row>
          ))
        ) : displayMode === 'risk' ? (
          displayList.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((s: any) => {
            const isPassed = s.passed === true;
            return (
              <Row
                key={s.ts_code}
                className={styles.row}
                style={{
                  backgroundColor: isPassed ? 'rgba(82, 196, 26, 0.08)' : 'rgba(255, 77, 79, 0.08)',
                }}
              >
                <Col span={5}>
                  {strongTagOf(s)}
                  <span>{s.ts_code}</span>
                </Col>
                <Col span={3}>
                  {isPassed ? (
                    <span className="text-up">✓ 通过</span>
                  ) : (
                    <span className="text-down">✗ 未通过</span>
                  )}
                </Col>
                <Col span={4} style={{ color: isPassed ? '#52c41a' : '#ff4d4f', fontSize: 12 }}>
                  {s.reason}
                </Col>
                <Col span={4}>
                  {s.circ_mv?.toFixed?.(2) ?? s.circ_mv}亿
                </Col>
                <Col span={4}>
                  {s.avg_amount?.toFixed?.(0) ?? s.avg_amount}万
                </Col>
                <Col span={4} className={Utils.GetValueColor(-(s.decline_from_high || 0)).textClass}>
                  {s.decline_from_high?.toFixed?.(2) ?? s.decline_from_high}%
                </Col>
              </Row>
            );
          })
        ) : displayMode === 'signals' ? (
          displayList.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((s: any) => {
            const hasSignal = s.has_signal === true;
            return (
              <Row
                key={s.ts_code}
                className={styles.row}
                style={{
                  backgroundColor: hasSignal ? 'rgba(82, 196, 26, 0.08)' : undefined,
                }}
              >
                <Col span={5}>
                  {strongTagOf(s)}
                  <span>{s.ts_code}</span>
                </Col>
                <Col span={3}>
                  {hasSignal ? (
                    <span className="text-up">✓ 有信号</span>
                  ) : (
                    <span>○ 无信号</span>
                  )}
                </Col>
                <Col span={4}>
                  {s.signal_type === 'breakout' ? (
                    <span className="text-up">突破</span>
                  ) : s.signal_type === 'callback' ? (
                    <span style={{ color: '#faad14' }}>回调</span>
                  ) : (
                    <span style={{ color: 'var(--reverse-text-color)' }}>--</span>
                  )}
                </Col>
                <Col span={4}>
                  {s.signal_detail?.strength || '--'}
                </Col>
                <Col span={4}>
                  {s.signal_detail?.volume_ratio?.toFixed?.(2) ?? s.signal_detail?.volume_ratio ?? '--'}
                </Col>
                <Col span={4}>
                  {s.signal_detail?.callback_depth?.toFixed?.(2) ?? s.signal_detail?.callback_depth ?? '--'}%
                </Col>
              </Row>
            );
          })
        ) : displayMode === 'shortScore' ? (
          displayList.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((s: any) => {
            // 不用红色表示低分：只保留 A/B 的淡色底，去掉 D（低分）的红色底
            const rowBg =
              s.grade === 'A' ? 'rgba(82, 196, 26, 0.08)'
                : s.grade === 'B' ? 'rgba(24, 144, 255, 0.06)'
                  : undefined;
            // 右侧面板当前展示的这只：整行加一道左侧高亮，便于对照
            const isPanelActive = !!panelStockCode && panelStockCode === s.code;
            // 行名兜底：板块重拉/切训练日瞬间评分行的 name 可能为空，用记住的名字补上，不要显示成代码
            const rowName = s.name || stockNameCacheRef.current[s.code] || s.code;
            // 收藏统一按 6 位代码存取（行数据的 code 可能是 ts_code 形态）
            const rowCode = codeOfListItem(s);
            const rowFavorited = favoriteSet.has(rowCode);
            // 流通市值（亿元）：评分行不带市值，依次回退到当前股票池快照、收藏股详情补全
            const capYi = marketCapYiOf(s) ?? marketCapYiByCode[rowCode] ?? favoriteCapByCode[rowCode];
            return (
              <Row
                key={s.code}
                className={styles.row}
                style={{
                  backgroundColor: rowBg,
                  boxShadow: isPanelActive ? 'inset 2px 0 0 #1890ff' : undefined,
                }}
              >
                <Col span={5} style={{ cursor: 'pointer' }} onClick={() => setPanelCode(s.code)}>
                  <div
                    title={`${rowName}（点击在右侧面板查看核心题材与日K线）`}
                    style={{
                      color: '#1890ff',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 4,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                    }}
                  >
                    <span
                      onClick={(e) => {
                        // 不要触发外层的「右侧面板切换股票」
                        e.stopPropagation();
                        dispatch(toggleStockFavoriteAction(rowCode));
                      }}
                      title={
                        rowFavorited
                          ? `已收藏（${ontrain ? '训练模式' : '非训练模式'}专属）：忽略过滤条件始终显示；可在右侧单股面板代码后打标签，点击取消收藏`
                          : `收藏到${ontrain ? '训练模式' : '非训练模式'}：收藏后忽略评分/RSI/市值/形态等过滤条件，始终显示在结果列表；可在右侧单股面板代码后打标签，两种模式的收藏互不影响`
                      }
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        flex: '0 0 auto',
                        cursor: 'pointer',
                        color: rowFavorited ? '#faad14' : 'var(--reverse-text-color)',
                      }}
                    >
                      {rowFavorited ? <StarFilled /> : <StarOutlined />}
                    </span>
                    {activeWindVane && activeWindVane.code === rowCode && <WindVaneTag vane={activeWindVane} />}
                    <WatchlistTag meta={watchlistMetaByCode[rowCode]} />
                    <StockRoleTag role={roleByCode[rowCode]} />
                    {strongTagOf(s)}
                    <span style={{ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {rowName}
                    </span>
                    {newEntryCodes.has(s.code) && (
                      <span
                        className={styles.newEntryTag}
                        title={`新出现：基准日综合分 ≥ ${newEntryScore} 分，上一交易日不足该分或没有评分（对比交易日 ${shortScoreFilterDays[
                          shortScoreFilterDays.length - 2
                        ] || '--'}）`}
                      >
                        新
                      </span>
                    )}
                  </div>
                </Col>
                <Col
                  span={3}
                  style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  <FavoriteTagsTag tags={favoriteTagsByCode[rowCode]} />
                </Col>
                <Col
                  span={2}
                  style={{ fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                  title={s.zdf == null ? '未取到当日分时涨跌幅' : `当日分时涨跌幅 ${Number(s.zdf).toFixed(2)}%`}
                >
                  {s.zdf == null ? (
                    <span style={{ color: 'var(--reverse-text-color)' }}>--</span>
                  ) : (
                    <span className={Utils.GetValueColor(s.zdf).textClass}>
                      {`${Number(s.zdf) > 0 ? '+' : ''}${Number(s.zdf).toFixed(2)}%`}
                    </span>
                  )}
                </Col>
                <Col
                  span={2}
                  style={{ fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                  title={s.cm5 == null ? '未取到5分钟分时涨速' : `5分钟分时涨速 ${Number(s.cm5).toFixed(2)}%`}
                >
                  {s.cm5 == null ? (
                    <span style={{ color: 'var(--reverse-text-color)' }}>--</span>
                  ) : (
                    <span className={Utils.GetValueColor(s.cm5).textClass}>
                      {`${Number(s.cm5) > 0 ? '+' : ''}${Number(s.cm5).toFixed(2)}%`}
                    </span>
                  )}
                </Col>
                <Col
                  span={2}
                  style={{ fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                  title={s.chg10d == null ? '未取到近10日涨幅' : `近10个交易日涨幅 ${Number(s.chg10d).toFixed(2)}%`}
                >
                  {s.chg10d == null ? (
                    <span style={{ color: 'var(--reverse-text-color)' }}>--</span>
                  ) : (
                    <span className={Utils.GetValueColor(s.chg10d).textClass}>
                      {`${Number(s.chg10d) > 0 ? '+' : ''}${Number(s.chg10d).toFixed(2)}%`}
                    </span>
                  )}
                </Col>
                <Col
                  span={2}
                  style={{ fontSize: 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                  title={
                    capYi === undefined
                      ? '未取到流通市值'
                      : `流通市值 ${capYi.toFixed(2)} 亿元（与工具栏「市值区间」同口径）`
                  }
                >
                  {capYi === undefined ? (
                    <span style={{ color: 'var(--reverse-text-color)' }}>--</span>
                  ) : capYi >= 10000 ? (
                    `${(capYi / 10000).toFixed(2)}万亿`
                  ) : (
                    `${capYi >= 100 ? capYi.toFixed(0) : capYi.toFixed(1)}亿`
                  )}
                </Col>
                <Col
                  span={2}
                  style={{ fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                  title={strengthTooltip(s.strengthDetail, strengthSummary, strengthLoading)}
                >
                  {s.strength == null ? (
                    <span style={{ color: 'var(--reverse-text-color)' }}>{strengthLoading ? '…' : '--'}</span>
                  ) : (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                      <span style={{ color: STRENGTH_GRADE_COLOR[s.strengthGrade], fontWeight: 600 }}>
                        {s.strength.toFixed(1)}
                      </span>
                      <span style={{ fontSize: 10, color: 'var(--hint-color)' }}>{s.strengthGrade}</span>
                    </span>
                  )}
                </Col>
                <Col
                  span={2}
                  title={s.error || undefined}
                  style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  {/* RSI 列只展示 RSI 分值：数据未就绪的说明放到悬停提示，不再把「数据未覆盖到」占满 RSI 单元格 */}
                  <span style={{ fontSize: 12, color: s.pending ? '#faad14' : undefined }}>
                    {s.rsiScore == null ? '--' : `${s.rsiScore.toFixed(0)}/40`}
                  </span>
                </Col>
                <Col
                  span={2}
                  title={[s.rsiPattern, s.error].filter(Boolean).join('｜') || undefined}
                  style={{ fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  {/* RSI 形态：来自 RSI 评分逻辑的当日形态识别结果（超买回踩/金叉/死叉/多头排列…），空值显示占位 */}
                  {s.rsiPattern ? (
                    s.rsiPattern
                  ) : s.notListed ? (
                    <span style={{ color: 'var(--reverse-text-color)' }}>未上市</span>
                  ) : (
                    <span style={{ color: 'var(--reverse-text-color)' }}>--</span>
                  )}
                </Col>
                <Col span={2} style={{ fontSize: 12 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <span
                      style={{ flex: '1 1 auto', minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                      title={`最新交易日K线形态${s.klineShape ? `（${s.klineYin ? '阴线' : '阳线'}）` : ''}${
                        s.klineSize != null ? `｜实体 ${s.klineSize.toFixed(2)}倍平均` : ''
                      }${
                        s.klineUpperShadow != null && s.klineLowerShadow != null
                          ? `｜影线 上${s.klineUpperShadow.toFixed(2)}/下${s.klineLowerShadow.toFixed(2)}（差 ${(
                              s.klineLowerShadow - s.klineUpperShadow
                            ).toFixed(2)}）`
                          : ''
                      }${s.intraday ? '｜当日K线由分时补全' : ''}${s.error ? `｜${s.error}` : ''}`}
                    >
                      {s.klineShape ? (
                        <span className={Utils.GetValueColor(s.klineYin ? -1 : 1).textClass}>{s.klineShape}</span>
                      ) : s.notListed ? (
                        // 评分基准日尚未上市：不计分、不取数（悬停看上市日期）
                        <span style={{ color: 'var(--reverse-text-color)' }}>未上市</span>
                      ) : (
                        '--'
                      )}
                    </span>
                  </span>
                </Col>
              </Row>
            );
          })
        ) : (
          displayList.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((s: any) => {
            const sceneCode = s.advice_scene || '';
            const isActiveScene = /^A-/.test(sceneCode) || sceneCode === 'G-1';
            const isWatchScene = /^(B-|G-[23])/.test(sceneCode);
            const isWeakScene = /^(G-4|H-1)/.test(sceneCode);
            const isAvoidScene = /^(E|F|H-[23])/.test(sceneCode);
            const bgColor = isActiveScene
              ? 'rgba(82, 196, 26, 0.08)'
              : isWatchScene
                ? 'rgba(24, 144, 255, 0.06)'
                : isWeakScene
                  ? 'rgba(250, 173, 20, 0.06)'
                  : isAvoidScene
                    ? 'rgba(255, 77, 79, 0.06)'
                    : undefined;
            return (
              <Row
                key={s.ts_code}
                className={styles.row}
                style={{ backgroundColor: bgColor }}
              >
                <Col span={2} style={{ cursor: 'pointer' }} onClick={() => {
                  const code = s.ts_code.split('.').shift() || s.ts_code;
                  const secid = code.startsWith('6') ? `1.${code}` : `0.${code}`;
                  onOpenStock(secid, s.name || s.ts_code);
                }}>
                  {strongTagOf(s)}
                  <span style={{ color: '#1890ff' }}>{s.name || s.ts_code}</span>
                </Col>
                <Col span={2} className={Utils.GetValueColor(s.score - 50).textClass}>
                  {s.score}
                </Col>
                <Col span={2}>
                  <span style={{
                    color: s.grade === 'A' ? '#52c41a' : s.grade === 'B' ? '#1890ff' : s.grade === 'C' ? '#faad14' : '#ff4d4f',
                    fontWeight: 'bold',
                  }}>
                    {s.grade}
                  </span>
                </Col>
                <Col span={2}>
                  {s.basic_passed ? (
                    <span className="text-up">✓</span>
                  ) : (
                    <span className="text-down" title={s.basic_reason}>✗</span>
                  )}
                </Col>
                <Col span={2}>
                  {(Number(s.circ_mv) / 1e8).toFixed(1)}亿
                </Col>
                <Col span={2} className={Utils.GetValueColor(s.chg_10d).textClass}>
                  {s.chg_10d?.toFixed?.(2) ?? s.chg_10d}%
                </Col>
                <Col span={3} className={Utils.GetValueColor(s.main_10d).textClass}>
                  {formatMoneyFlow(s.main_10d)}
                </Col>
                <Col span={2} className={Utils.GetValueColor(-s.retail_10d).textClass}>
                  {formatMoneyFlow(s.retail_10d)}
                </Col>
                <Col span={2} title={s.advice_meaning}>
                  <span style={{
                    color: isActiveScene ? '#52c41a' : isWatchScene ? '#1890ff' : isWeakScene ? '#faad14' : isAvoidScene ? '#ff4d4f' : 'var(--reverse-text-color)',
                    fontWeight: isActiveScene ? 'bold' : 'normal',
                  }}>
                    {sceneCode || '--'}
                  </span>
                </Col>
                <Col span={2} title={s.flow_cross_20d
                  ? `20日资金${s.flow_cross_20d}（交叉点位于0轴${s.flow_cross_20d_zone}，即${s.flow_cross_20d_zone === '之上' ? '净流入' : '净流出'}区间）：主力20日累计线${s.flow_cross_20d === '金叉' ? '上穿' : '下穿'}散户20日累计线${s.flow_cross_20d_days >= 0 ? `，距今${s.flow_cross_20d_days}个交易日` : ''}`
                  : '近20日主力/散户累计线无交叉'}>
                  {s.flow_cross_20d ? (
                    <span style={{ whiteSpace: 'nowrap' }}>
                      {s.flow_cross_20d_zone && (
                        <span style={{
                          color: s.flow_cross_20d_zone === '之上' ? '#fa8c16' : 'var(--reverse-text-color)',
                          fontSize: 11,
                          marginRight: 1,
                        }}>
                          {s.flow_cross_20d_zone === '之上' ? '轴上' : '轴下'}
                        </span>
                      )}
                      <span style={{ color: s.flow_cross_20d === '金叉' ? '#52c41a' : '#ff4d4f', fontWeight: 'bold' }}>
                        {s.flow_cross_20d}
                      </span>
                      {s.flow_cross_20d_days >= 0 && (
                        <span style={{ color: 'var(--reverse-text-color)', fontSize: 11, marginLeft: 2 }}>
                          {s.flow_cross_20d_days}日
                        </span>
                      )}
                    </span>
                  ) : (
                    <span style={{ color: 'var(--reverse-text-color)' }}>--</span>
                  )}
                </Col>
                <Col span={3}>
                  {sceneCode ? (
                    <span title={`止损: ${s.stop_loss?.toFixed?.(2) ?? s.stop_loss ?? '--'} | 目标: ${s.target?.toFixed?.(2) ?? s.target ?? '--'} | ${s.hold_period || '--'}`}>
                      <span style={{ color: 'var(--main-text-color)' }}>{s.advice_action || '--'}</span>
                      {s.position_advice && <span style={{ color: 'var(--reverse-text-color)', marginLeft: 4, fontSize: 12 }}>({s.position_advice})</span>}
                    </span>
                  ) : (
                    <span style={{ color: 'var(--reverse-text-color)' }}>--</span>
                  )}
                </Col>
              </Row>
            );
          })
        )}
      </div>
        {/* 盘前分析：进入交易模式后出现（固定在左侧结果列表下方，不挤压右侧个股面板），保存后展示在「训练记录 · 盘前分析」 */}
        {displayMode === 'shortScore' && (
          <div
            style={{
              flex: '0 1 auto',
              minHeight: 0,
              maxHeight: '40vh',
              overflowY: 'auto',
              borderTop: '1px solid var(--border-color)',
              background: 'var(--background-color)',
              padding: '4px 10px 14px',
              boxSizing: 'border-box',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <a onClick={() => setPreopenOpen((v) => !v)} style={{ flex: '0 0 auto' }}>
                {preopenOpen ? '▾' : '▸'} 盘前分析（{preopenDate}）
              </a>
              <span style={{ color: 'var(--reverse-text-color)', fontSize: 11, flex: '0 0 auto' }}>
                {preopenSavedText
                  ? `已保存${preopenSavedAt ? ` ${dayjs(preopenSavedAt).format('MM-DD HH:mm')}` : ''}`
                  : '未填写'}
              </span>
              <span
                style={{
                  color: 'var(--reverse-text-color)',
                  fontSize: 11,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                保存后可在「训练记录 · 盘前分析」查看
              </span>
              <Button
                size="small"
                type="primary"
                style={{ marginLeft: 'auto', flex: '0 0 auto' }}
                disabled={preopenText === preopenSavedText}
                onClick={savePreopen}
              >
                保存
              </Button>
            </div>
            {preopenOpen && (
              <div style={{ display: 'flex', alignItems: 'stretch', gap: 8, marginTop: 4, minHeight: 0 }}>
                {/* 左侧：全部盘前分析日期，点选后内容同步到右侧输入框 */}
                <div
                  style={{
                    flex: '0 0 104px',
                    width: 104,
                    maxHeight: 168,
                    overflowY: 'auto',
                    border: '1px solid var(--border-color)',
                    borderRadius: 3,
                    boxSizing: 'border-box',
                  }}
                >
                  {preopenNotes.map((n) => {
                    const selected = n.date === preopenDate;
                    return (
                      <div
                        key={n.date}
                        onClick={() => setPreopenDate(n.date)}
                        title={n.text ? n.date : `${n.date}（未填写）`}
                        style={{
                          padding: '3px 6px',
                          fontSize: 11,
                          whiteSpace: 'nowrap',
                          cursor: 'pointer',
                          color: selected ? '#fff' : 'var(--reverse-text-color)',
                          background: selected ? '#1890ff' : 'transparent',
                        }}
                      >
                        {n.date}
                      </div>
                    );
                  })}
                </div>
                <Input.TextArea
                  value={preopenText}
                  onChange={(e) => setPreopenText(e.target.value)}
                  onBlur={() => {
                    if (preopenText !== preopenSavedText) {
                      savePreopen();
                    }
                  }}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault();
                      savePreopen();
                    }
                  }}
                  autoSize={{ minRows: 5, maxRows: 10 }}
                  placeholder="盘前分析：今日情绪判断、主线与分歧、重点标的与计划（Ctrl/⌘+Enter 或失焦保存）"
                  style={{
                    fontSize: 12,
                    flex: '1 1 auto',
                    minWidth: 0,
                    boxSizing: 'border-box',
                    resize: 'none',
                  }}
                />
              </div>
            )}
          </div>
        )}
        </div>
        {panelRow && panelStockSecid ? (
          <ScoreStockPanel
            code={panelStockCode}
            secid={panelStockSecid}
            name={nameOfListItem(panelRow)}
            trainDate={ontrain ? trainDate : ''}
            trainTime={ontrain ? trainTime : ''}
            trainTimeStarted={ontrain ? timeStarted : false}
            prevTradeDate={ontrain ? prevTrainDay : ''}
            onOpenStock={onOpenStock}
            onOpenUrl={onOpenUrl}
            favoriteStocks={panelFavoriteStocks}
          />
        ) : null}
        </div>
      </div>
      <Modal
        title={`当前持仓（训练日 ${trainDate || '--'}）`}
        visible={holdingsOpen}
        onCancel={() => setHoldingsOpen(false)}
        footer={null}
        width={880}
        destroyOnClose
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 16,
            fontSize: 12,
            padding: '2px 10px 10px',
            color: 'var(--hint-color)',
          }}
        >
          <span>
            可用资金：
            <span style={{ fontWeight: 'bold', color: 'var(--primary-text-color)' }}>{formatMoneyFlow(trainAccount.cash)}</span>
          </span>
          <span>
            持仓市值：
            <span style={{ fontWeight: 'bold', color: 'var(--primary-text-color)' }}>{formatMoneyFlow(holdingSummary.marketValue)}</span>
          </span>
          <span>
            总资产：
            <span style={{ fontWeight: 'bold', color: 'var(--primary-text-color)' }}>{formatMoneyFlow(holdingSummary.totalAssets)}</span>
          </span>
          <span>
            持仓盈亏：
            <span className={Utils.GetValueColor(holdingSummary.profit).textClass} style={{ fontWeight: 'bold' }}>
              {`${holdingSummary.profit >= 0 ? '+' : ''}${holdingSummary.profit.toFixed(2)}（${
                holdingSummary.profitRatio >= 0 ? '+' : ''
              }${holdingSummary.profitRatio.toFixed(2)}%）`}
            </span>
          </span>
          <span>
            已实现盈亏：
            <span className={Utils.GetValueColor(trainAccount.realized).textClass} style={{ fontWeight: 'bold' }}>
              {`${trainAccount.realized >= 0 ? '+' : ''}${trainAccount.realized.toFixed(2)}`}
            </span>
          </span>
          {holdingsLoading && <span>行情加载中...</span>}
        </div>
        <Row className={styles.rowheader}>
          <Col span={4}>股票名称</Col>
          <Col span={3}>持仓股数</Col>
          <Col span={3}>成本价</Col>
          <Col span={3}>现价</Col>
          <Col span={4}>浮动盈亏</Col>
          <Col span={3}>仓位占比</Col>
          <Col span={4}>最近买入</Col>
        </Row>
        <div style={{ maxHeight: 420, overflowY: 'auto' }}>
          {holdingRows.length === 0 && (
            <div className={styles.hint} style={{ padding: '20px', textAlign: 'center' }}>
              当前无持仓：在个股详情页用训练工具栏买入后，这里会显示持仓（训练账户为所有标的共享）
            </div>
          )}
          {holdingRows.map((r) => (
            <Row key={r.secid} className={styles.row}>
              <Col span={4} style={{ cursor: 'pointer' }} onClick={() => openHoldingStock(r.secid, r.name)}>
                <span style={{ color: '#1890ff' }}>{r.name || r.secid}</span>
              </Col>
              <Col span={3}>{r.shares}</Col>
              <Col span={3}>{r.costPrice.toFixed(2)}</Col>
              <Col span={3} title={r.closeDay && r.closeDay !== trainDate ? `按 ${r.closeDay} 收盘价估值（当日无行情）` : undefined}>
                {r.hasPrice ? r.close.toFixed(2) : '--'}
              </Col>
              <Col span={4} className={r.hasPrice ? Utils.GetValueColor(r.profit).textClass : undefined}>
                {r.hasPrice
                  ? `${r.profit >= 0 ? '+' : ''}${r.profit.toFixed(2)}（${r.profitRatio >= 0 ? '+' : ''}${r.profitRatio.toFixed(2)}%）`
                  : '--'}
              </Col>
              <Col span={3}>
                {holdingSummary.marketValue > 0
                  ? `${((r.marketValue / holdingSummary.marketValue) * 100).toFixed(2)}%`
                  : '--'}
              </Col>
              <Col span={4}>{r.lastBuyDate || '--'}</Col>
            </Row>
          ))}
          {holdingRows.length > 0 && (
            <Row className={styles.row} style={{ fontWeight: 'bold', borderTop: '1px solid var(--main-border-color)', marginTop: 10 }}>
              <Col span={4}>合计</Col>
              <Col span={3}>{holdingRows.reduce((s, r) => s + r.shares, 0)}</Col>
              <Col span={3}>--</Col>
              <Col span={3}>--</Col>
              <Col span={4} className={Utils.GetValueColor(holdingSummary.profit).textClass}>
                {`${holdingSummary.profit >= 0 ? '+' : ''}${holdingSummary.profit.toFixed(2)}（${
                  holdingSummary.profitRatio >= 0 ? '+' : ''
                }${holdingSummary.profitRatio.toFixed(2)}%）`}
              </Col>
              <Col span={3}>100.00%</Col>
              <Col span={4}>--</Col>
            </Row>
          )}
        </div>
        <div style={{ fontSize: 12, color: 'var(--hint-color)', padding: '8px 10px 0' }}>
          点击股票名称可打开对应详情；训练账户为所有标的共享（资金共用），持仓与个股详情页训练工具栏一致
        </div>
      </Modal>
      <Modal
        title="交易模式 · 历史数据补全"
        visible={historyFillOpen}
        footer={null}
        width={600}
        maskClosable={!historyFilling}
        onCancel={() => {
          if (historyFilling) {
            isHistoryFillPausedRef.current = true;
          }
          setHistoryFillOpen(false);
        }}
      >
        <div style={{ fontSize: 12, color: 'var(--secondary-text-color)', lineHeight: 1.7, marginBottom: 12 }}>
          对「当前股票列表」逐日补算短线评分并写入评分序列缓存，口径与「短线评分 / 个股详情页」完全一致。
          <br />
          默认只补缺失的「交易日 × 股票」，已覆盖的交易日自动跳过（旧行不会更新）；中断后再次点击可增量续算。
          <br />
          详情页走势是<b>逐日现算</b>（不读缓存），若界面数值与缓存不一致，请勾选下面的「重算已有评分」。
        </div>
        <Row gutter={8} align="middle" style={{ marginBottom: 10 }}>
          <Col span={5}>补全区间</Col>
          <Col span={19}>
            <DatePicker.RangePicker
              style={{ width: '100%' }}
              value={historyFillRange}
              onChange={(v: any) => setHistoryFillRange(v)}
              allowClear={false}
              disabled={historyFilling}
            />
          </Col>
        </Row>
        <Row gutter={8} align="middle" style={{ marginBottom: 10 }}>
          <Col span={5}>重算口径</Col>
          <Col span={19}>
            <Checkbox
              checked={historyFillForce}
              disabled={historyFilling}
              onChange={(e) => setHistoryFillForce(e.target.checked)}
            >
              重算已有评分（覆盖旧缓存行，与详情页现算口径对齐）
            </Checkbox>
          </Col>
        </Row>
        <div style={{ fontSize: 12, marginBottom: 8 }}>
          股票数量：<strong>{historyFillStockCount}</strong> 只
          <span style={{ color: 'var(--secondary-text-color)' }}>
            （当前列表口径，已排除科创板/北交所与市值过滤）
          </span>
        </div>
        <Progress
          percent={historyFillTotal ? Math.round((historyFillDone / historyFillTotal) * 100) : 0}
          status={historyFilling ? 'active' : 'normal'}
          format={() => (historyFillTotal ? `${historyFillDone}/${historyFillTotal} 天` : '—')}
        />
        <div style={{ fontSize: 12, color: 'var(--secondary-text-color)', minHeight: 20 }}>{historyFillMsg}</div>
        {historyFillResult ? (
          <div style={{ marginTop: 6, fontSize: 12, lineHeight: 1.8 }}>
            <div>
              新算 {historyFillResult.dates} 天 / 复用 {historyFillResult.reused} 天 / 窗口共{' '}
              {historyFillResult.totalDates} 天
            </div>
            <div>
              写入 {historyFillResult.rows} 行；未上市 {historyFillResult.notListed} 行；数据未就绪{' '}
              {historyFillResult.skipped} 行
              {historyFillResult.writeErrors ? `；写库失败 ${historyFillResult.writeErrors} 次（建议重跑）` : ''}
            </div>
            <div>
              覆盖校验：
              {historyFillResult.verifyFailed
                ? '调用失败，无法判断'
                : historyFillResult.missingRows
                  ? `${historyFillResult.missingRows} 行未覆盖（涉及 ${historyFillResult.missingDays.length} 天，多为停牌/日K不足）`
                  : '整段窗口已全部覆盖'}
            </div>
          </div>
        ) : null}
        <div style={{ marginTop: 14, textAlign: 'right' }}>
          <Button onClick={() => setHistoryFillOpen(false)} style={{ marginRight: 8 }}>
            关闭
          </Button>
          <Button type="primary" loading={historyFilling} onClick={() => void handleHistoryFill()}>
            {historyFilling ? '停止补全' : '开始补全'}
          </Button>
        </div>
      </Modal>
    </>
  );
};

export default STList;