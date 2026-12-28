#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Tushare Pro API 封装模块
支持 6000 积分会员的绝大部分接口

Token 通过 --token 参数传入，或在环境变量 TUSHARE_TOKEN 中设置
"""

import sys
import json
import argparse
import os
import time
import math
from typing import Optional, List, Dict, Any, Tuple
from dataclasses import dataclass
from datetime import datetime, timedelta, date

# 尝试导入 tushare
try:
    import tushare as ts
except ImportError:
    print(json.dumps({"error": "请先安装 tushare: pip install tushare"}, ensure_ascii=False))
    sys.exit(1)

# 尝试导入 pandas
try:
    import pandas as pd
except ImportError:
    pd = None

# 尝试导入 requests
try:
    import requests
except ImportError:
    requests = None

# 尝试导入 akshare（分时走势依赖）
try:
    import akshare as ak
except ImportError:
    ak = None


# ============ 全局 Pro API 实例 ============
_pro_api = None
# 当前 token（init_pro 时记录）：部分接口需要绕开 SDK 直连 REST，见 _tushare_http_df
_TOKEN = ''

# py_service 在每次调用前注入进度回调，用于把长任务的阶段进度实时推给渲染层
_PROGRESS_EMITTER = None


def _emit_progress(message: str, pct: Optional[int] = None):
    if _PROGRESS_EMITTER is None:
        return
    try:
        _PROGRESS_EMITTER(message, pct)
    except Exception:
        pass


def init_pro(token: Optional[str] = None):
    """初始化 tushare pro api"""
    global _pro_api, _TOKEN
    if token:
        try:
            ts.set_token(token)
            _pro_api = ts.pro_api(token)
            _TOKEN = token
            return _pro_api
        except Exception as e:
            sys.stderr.write(f"[DEBUG] init_pro failed: {e}\n")
            import traceback
            sys.stderr.write(traceback.format_exc())
            return None
    env_token = os.environ.get('TUSHARE_TOKEN', '')
    if env_token:
        try:
            ts.set_token(env_token)
            _pro_api = ts.pro_api(env_token)
            _TOKEN = env_token
            return _pro_api
        except Exception as e:
            sys.stderr.write(f"[DEBUG] init_pro(env) failed: {e}\n")
            import traceback
            sys.stderr.write(traceback.format_exc())
            return None
    return None


def get_pro():
    """获取 pro api 实例"""
    global _pro_api
    if _pro_api is None:
        raise RuntimeError("Tushare Pro 未初始化，请先设置 token")
    return _pro_api


# ============ 工具函数 ============

def convert_secid_to_ts_code(secid: str) -> str:
    """将 secid 转换为 tushare 的 ts_code 格式"""
    if "." in secid:
        mk, code = secid.split(".")
        # 东财概念指数/板块：market == 2，优先用 .CSI（中证指数），
        # 因为 index_daily 接口更通用；东财概念板块(.DC) 在 _get_board_kline 中单独处理
        if mk == "2":
            return f"{code}.CSI"
        if code.startswith(('8', '4', '920')):
            return f"{code}.BJ"
        if mk == "1" or code.startswith("6"):
            return f"{code}.SH"
        else:
            return f"{code}.SZ"
    else:
        if secid.startswith("6"):
            return f"{secid}.SH"
        else:
            return f"{secid}.SZ"

def convert_secid_to_tx_symbol(secid: str) -> str:
    """
    将 secid 转换为腾讯财经的 symbol 格式
    
    secid 格式: "0.000001" (深市) 或 "1.600000" (沪市)
    腾讯格式: "sz000001" 或 "sh600000"
    """
    if "." in secid:
        mk, code = secid.split(".")
        # mk: 0=深市, 1=沪市
        if mk == "1" or code.startswith("6"):
            return f"sh{code}"
        else:
            return f"sz{code}"
    else:
        # 纯代码，根据首位判断
        if secid.startswith("6"):
            return f"sh{secid}"
        else:
            return f"sz{secid}"


def convert_secid_to_pure_code(secid: str) -> str:
    """将 secid 转换为纯代码

    - '1.600000'    -> '600000'
    - '90.BK1643'   -> 'BK1643'
    - 'BK1643.DC'   -> 'BK1643'   （东财板块后缀）
    - 'BK1643.THS'  -> 'BK1643'   （同花顺板块后缀）
    """
    if not secid:
        return secid
    if "." in secid:
        parts = secid.split(".")
        # 板块后缀：取前一段，避免把 'BK1643.DC' 解析成 'DC'
        if len(parts) >= 2 and parts[-1].upper() in ("DC", "THS"):
            return parts[-2]
        return parts[-1]
    return secid


def is_board_code(secid: str) -> bool:
    """判断是否为板块代码（东财板块/概念指数，需走 dc_daily 接口）"""
    if secid.startswith("90."):
        return True
    code = convert_secid_to_pure_code(secid)
    # BKxxxx 和 88xxxx 板块代码
    if code.startswith("BK") or code.startswith("88"):
        return True
    # 东财概念指数：market == 2 且非传统指数代码（如 2.931068 消费龙头）
    if "." in secid:
        mk = secid.split(".")[0]
        if mk == "2":
            return True
    return False


def is_index_code(secid: str) -> bool:
    """判断是否为指数代码（上证指数、深证指数、创业板指、东财指数等）"""
    if "." in secid:
        mk, code = secid.split(".")
        # 深市指数：399xxx（如创业板指 399006，深证成指 399001）
        if code.startswith("399"):
            return True
        # 沪市指数：000xxx 系列且 market == 1（如上证指数 1.000001，中证500 1.000905）
        # 注意：000xxx 深市个股 market == 0（如平安银行 0.000001）
        if code.startswith("000") and mk == "1":
            return True
        # 东财指数：market == 2（如消费龙头 2.931068）
        if mk == "2":
            return True
        # 其他指数（国证、中证等）：market == 0/1 且以 9 开头的 6 位数字代码
        # 如 0.980017（国证芯片）、1.930606（中证创新药）等
        # A 股个股代码不以 9 开头，因此不会误判
        if mk in ("0", "1") and code.startswith("9") and len(code) == 6 and code.isdigit():
            return True
    return False


def _standardize_date(d: Any) -> str:
    """标准化日期格式为 YYYY-MM-DD"""
    if d is None or d == '':
        return ''
    if hasattr(d, 'strftime'):
        return d.strftime('%Y-%m-%d')
    if isinstance(d, date):
        return d.strftime('%Y-%m-%d')
    if isinstance(d, datetime):
        return d.strftime('%Y-%m-%d')
    s = str(d).strip()
    # YYYYMMDD
    if len(s) == 8 and s.isdigit():
        return f"{s[:4]}-{s[4:6]}-{s[6:]}"
    # YYYY-MM-DD, YYYY-M-D, YYYY/MM/DD 等变体
    import re
    m = re.match(r'(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})', s)
    if m:
        return f"{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    return s


def _parse_date_str(date_str: str) -> Optional[date]:
    """将日期字符串解析为 datetime.date 对象，解析失败返回 None"""
    if not date_str:
        return None
    standardized = _standardize_date(date_str)
    try:
        return datetime.strptime(standardized, '%Y-%m-%d').date()
    except ValueError:
        return None


def _cut_klines_by_end_date(klines: Any, end_date: Any) -> Any:
    """按截止日期裁剪 K 线序列

    训练模式（或调用方指定了 end_date）时，数据层不允许出现截止日期之后的数据。
    klines 元素需包含 date 字段；end_date 支持 YYYYMMDD / YYYY-MM-DD，为空表示不过滤。
    """
    if not isinstance(klines, list) or not klines or not end_date:
        return klines
    end_dt = _parse_date_str(end_date)
    if end_dt is None:
        return klines
    result = []
    for k in klines:
        d = _parse_date_str(k.get('date', '')) if isinstance(k, dict) else None
        if d is None or d <= end_dt:
            result.append(k)
    return result


# 全量复权因子的进程内记忆（key: ts_code），避免同一进程里反复拉取
_ADJ_FACTOR_MEMO: Dict[str, Any] = {}


def get_adj_factors_full(ts_code: str):
    """取某只股票的全量复权因子（升序 DataFrame），进程内记忆 + 磁盘缓存

    复权必须固定一个「全局基准」：前复权以最新交易日的因子为基准、后复权以最早因子为基准。
    若像以前那样用「本次请求区间最后一根」当基准，同一交易日在不同窗口
    （训练日逐日推进、limit 不同）会被算成不同价格，归档合并后就出现假跳空
    （价格与涨跌幅自相矛盾，K线/均线/RSI 全被污染）。
    """
    if ts_code in _ADJ_FACTOR_MEMO:
        return _ADJ_FACTOR_MEMO[ts_code]
    df = None
    try:
        cache_key = f"adj_factor_full_{ts_code}"
        cached = read_cache(cache_key, max_age_hours=24 * 7)
        if isinstance(cached, pd.DataFrame) and not cached.empty:
            df = cached
        else:
            df = get_pro().adj_factor(ts_code=ts_code)
            if df is not None and not df.empty:
                df = df.sort_values('trade_date', ascending=True).reset_index(drop=True)
                write_cache(cache_key, df)
    except Exception as e:
        print(f"[复权因子获取失败] {ts_code}: {e}")
        df = None
    _ADJ_FACTOR_MEMO[ts_code] = df if (df is not None and not df.empty) else None
    return _ADJ_FACTOR_MEMO[ts_code]


def qfq_price_scale(ts_code: str, day: str) -> float:
    """某交易日「不复权价 → 日K前复权口径」的缩放系数（基准与日K一致：最新复权因子）

    分钟线（stk_mins / 腾讯分时）是不复权原始成交价，日K是前复权（``adj_factor / 最新因子``）。
    除权之后回看除权之前的交易日，两者差一个固定系数（如 10 转 5 ≈ 1.5），不换算就会出现
    「分时重建的当日K / 分时昨收 / 涨跌幅」与日K完全对不上——同一天两个价格的问题。

    因子取不到时返回 1.0（保持原始价，不阻断取数）。
    """
    try:
        factors = get_adj_factors_full(ts_code)
        if factors is None or getattr(factors, 'empty', True):
            return 1.0
        key = str(day).replace('-', '')[:8]
        fmap = {
            str(k): float(v)
            for k, v in zip(factors['trade_date'].astype(str), factors['adj_factor'])
        }
        base = float(factors['adj_factor'].iloc[-1])
        f_day = fmap.get(key)
        if f_day is None:
            # 因子表缺该日（停牌 / 未更新）：与日K一致，取该日之前最近的因子；之前没有则取最早一个
            before = [k for k in fmap if k <= key]
            f_day = fmap[max(before)] if before else float(factors['adj_factor'].iloc[0])
        if base > 0 and f_day and f_day > 0:
            return f_day / base
    except Exception as e:
        print(f"[分钟线复权失败] {ts_code} {day}: {e}")
    return 1.0


def _scale_trends_to_qfq(trends, scale: float):
    """把分时价格按前复权系数缩放（成交量/涨跌方向不受影响）"""
    if not trends or not isinstance(trends, list) or abs(scale - 1.0) < 1e-9:
        return trends
    out = []
    for t in trends:
        if not isinstance(t, dict):
            out.append(t)
            continue
        item = dict(t)
        for field in ('current', 'last', 'average'):
            v = _to_float(item.get(field))
            if v:
                item[field] = round(v * scale, 3)
        out.append(item)
    return out


def _fold_auction_bar(trends):
    """统一集合竞价口径：把独立的 09:25 竞价 bar 并入 09:30。

    腾讯分钟/分笔源会输出独立的 09:25 竞价 bar（09:30 是首根连续竞价分钟），
    而东财 trends2 / Tushare 1分钟把竞价量并入 09:30。两类序列在前端拼接或
    分钟库混存时，竞价量会被计两次（分时合成的日K成交量偏大）。
    这里在源头统一成「无 09:25、竞价并入 09:30」，总量保持不变。
    """
    if not trends or not isinstance(trends, list):
        return trends
    idx25 = next(
        (i for i, t in enumerate(trends)
         if isinstance(t, dict) and str(t.get("datetime", ""))[-5:] == "09:25"),
        None,
    )
    if idx25 is None:
        return trends
    v25 = _to_float(trends[idx25].get("vol"))
    idx30 = next(
        (i for i, t in enumerate(trends)
         if isinstance(t, dict) and str(t.get("datetime", ""))[-5:] == "09:30"),
        None,
    )
    if idx30 is not None:
        if v25 > 0:
            trends[idx30]["vol"] = _to_float(trends[idx30].get("vol")) + v25
        return [t for i, t in enumerate(trends) if i != idx25]
    # 没有 09:30 bar（只有竞价等异常数据）：把 09:25 改标为 09:30，保持口径一致
    trends[idx25]["datetime"] = str(trends[idx25].get("datetime", ""))[:-5] + "09:30"
    return trends


def _to_float(val) -> float:
    try:
        if val is None:
            return 0
        f = float(val)
        return 0 if math.isnan(f) else f
    except (ValueError, TypeError):
        return 0


def _stocks_quotes_missing(stocks) -> bool:
    """成分股列表是否缺少行情（现价全 0）

    Tushare daily/daily_basic 盘中不出当日数据，按当天 trade_date 查询会拿到空表，
    组装出的成分股只有名字/代码、行情字段全是 0。这种数据不能写缓存（否则收盘后
    缓存命中，列表永远显示 0），已写入的旧缓存命中时也要视为无效重新拉取。
    """
    if not isinstance(stocks, list) or not stocks:
        return True
    for s in stocks:
        if not isinstance(s, dict):
            continue
        if _to_float(s.get("zx", 0)) > 0:
            return False
    return True


# 打包后用于确认渲染进程实际跑到的 python 版本（排查「前端代码更新了、python 没更新」）
BOARD_STOCKS_CODE_VERSION = "20261118-quote-fallback"


def _to_int(val) -> int:
    try:
        if val is None:
            return 0
        f = float(val)
        return 0 if math.isnan(f) else int(f)
    except (ValueError, TypeError):
        return 0


def df_to_records(df) -> List[Dict[str, Any]]:
    """将 DataFrame 转换为字典列表"""
    if df is None or df.empty:
        return []
    df = df.fillna('')
    records = []
    for _, row in df.iterrows():
        record = {}
        for col in df.columns:
            v = row.get(col)
            if hasattr(v, 'item'):
                v = v.item()
            record[col] = v
        records.append(record)
    return records


# ============ 本地存储层（stock_db：SQLite 热数据/元数据 + Parquet 归档）============
# 缓存已从「一 key 一个 JSON 文件」升级为数据库存储，统一由 stock_db 模块承载：
#   meta.db            SQLite：股票列表 / 交易日历 / 通用缓存(api_cache) / 更新日志 / K线元数据
#   daily.db           SQLite：日线、分钟线热数据
#   daily_parquet/     日线归档，按标的代码一文件（如 SH600519.parquet）
#   minute_parquet/    分钟线归档，按日期分区（date=YYYY-MM-DD/600519.parquet）
# 所有数据域统一为「缓存未命中 → 请求上游 → 落库」的流程。
from stock_db import (  # noqa: E402
    set_db_root as _db_set_root,
    read_cache as _db_read_cache,
    write_cache as _db_write_cache,
    delete_cache as _db_delete_cache,
    cache_updated_at as _db_cache_updated_at,
    log_update as _db_log_update,
    init_db as _db_init,
    read_kline as _db_read_kline,
    write_kline as _db_write_kline,
    kline_coverage as _db_kline_coverage,
    read_minute as _db_read_minute,
    write_minute as _db_write_minute,
    upsert_stock_basic as _db_upsert_stock_basic,
    load_stock_basic as _db_load_stock_basic,
    get_stock_basic_maps as _db_stock_basic_maps,
    stock_basic_count as _db_stock_basic_count,
    stock_basic_updated_at as _db_stock_basic_updated_at,
    upsert_trade_cal as _db_upsert_trade_cal,
    load_trade_cal as _db_load_trade_cal,
    load_trade_cal_range as _db_load_trade_cal_range,
    trade_cal_updated_at as _db_trade_cal_updated_at,
)

# 兼容旧变量：仅用于日志展示，实际数据目录为 <storage_path>/stock_db
_CACHE_DIR = os.path.join(os.path.expanduser("~"), ".stexplorer", "stock_db")


def set_cache_dir(storage_path: str):
    """设置本地数据根目录（数据统一落在 <storage_path>/stock_db 下，见目录结构约定）"""
    global _CACHE_DIR
    if storage_path:
        _CACHE_DIR = os.path.join(storage_path, "stock_db")
    _db_set_root(storage_path)
    _db_init()
    # 观察名单只记录派生库的存储根，不在这里建表或写 stock_db。
    try:
        import strong_watchlist
        strong_watchlist.set_cache_dir(storage_path)
    except Exception as e:
        print(f"[强势股观察名单] 记录存储路径失败：{e}")


def _cache_key(func_name: str, **kwargs) -> str:
    """生成缓存 key"""
    param_str = "_".join(f"{k}={v}" for k, v in sorted(kwargs.items()) if v is not None)
    return f"{func_name}_{param_str}" if param_str else func_name


def read_cache(cache_key: str, max_age_hours: int = 168) -> Optional[Any]:
    """读取缓存（meta.db/api_cache），max_age_hours 默认 7 天。

    未命中或超过 max_age_hours 返回 None，调用方据此请求上游并调用 write_cache 落库。
    返回 DataFrame 的语义与旧文件缓存完全一致。
    """
    return _db_read_cache(cache_key, max_age_hours)


def write_cache(cache_key: str, data: Any):
    """写入缓存（meta.db/api_cache）；DataFrame 自动打标记，读取时还原"""
    _db_write_cache(cache_key, data)


# ============ K 线存储（daily.db 热数据 + daily_parquet 归档）============

def _kline_kind(secid: str) -> str:
    """判断 K 线所属类别：stock / index / board"""
    if is_board_code(secid):
        return "board"
    if is_index_code(secid):
        return "index"
    return "stock"


def _get_expected_last_trade_date(period: str = "daily") -> str:
    """获取各周期K线数据期望包含的最新日期（用于缓存有效性判断）

    日线：最近一个交易日
    周线：最近一个交易周的起始（最近5个交易日中的第一个）
    月线：最近一个交易月的起始（最近22个交易日中的第一个）

    交易日历统一存放于 meta.db/trade_cal：本地已覆盖近期则直接使用，
    否则请求 Tushare trade_cal 并落库，后续调用即可命中，避免每次打接口。
    """
    try:
        today = _now_date()
        cal_start = (today - timedelta(days=90)).strftime('%Y-%m-%d')
        cal_end = today.strftime('%Y-%m-%d')

        # 1. 先查本地交易日历
        try:
            trade_dates = _db_load_trade_cal_range(cal_start, cal_end)
        except Exception:
            trade_dates = []

        # 2. 本地未覆盖到近期（最新交易日早于 10 天前）时，请求上游并落库
        stale_before = (today - timedelta(days=10)).strftime('%Y-%m-%d')
        if not trade_dates or trade_dates[-1] < stale_before:
            pro = get_pro()
            cal_df = pro.trade_cal(exchange='SSE', start_date=cal_start.replace('-', ''),
                                   end_date=cal_end.replace('-', ''), is_open='1')
            if cal_df is not None and not cal_df.empty:
                _db_upsert_trade_cal(cal_df['cal_date'].tolist(), 'SSE')
                trade_dates = _db_load_trade_cal_range(cal_start, cal_end)
                _db_log_update("trade_cal", f"{cal_start}~{cal_end}", "fetch_ok", len(trade_dates))

        if not trade_dates:
            return today.strftime('%Y-%m-%d')

        trade_dates = sorted(trade_dates)
        if period == 'daily':
            return trade_dates[-1]
        elif period == 'weekly':
            return trade_dates[-5] if len(trade_dates) >= 5 else trade_dates[0]
        elif period == 'monthly':
            return trade_dates[-22] if len(trade_dates) >= 22 else trade_dates[0]
        else:
            return trade_dates[-1]
    except Exception as e:
        print(f"[_get_expected_last_trade_date 失败] {period}: {e}")
        return _now('%Y-%m-%d')


# <= 目标日的最后一个交易日缓存（同一进程内按目标日记忆化，避免逐只股票重复请求交易日历）
_TRADE_DAY_LE_CACHE: Dict[str, Optional[str]] = {}


def _last_trade_date_on_or_before(target: str) -> Optional[str]:
    """返回 <= target 的最后一个交易日（YYYY-MM-DD），无法确定时返回 None。

    训练模式回看历史日期时，必须按「目标日」判断缓存是否覆盖：不能用「最近交易日」。
    本地交易日历（meta.db/trade_cal）缺失该区间时请求 Tushare trade_cal 并落库；
    结果按 target 记忆化，避免逐只股票重复打接口。
    """
    key = str(target or '').replace('/', '-')[:10]
    if not key:
        return None
    if key in _TRADE_DAY_LE_CACHE:
        return _TRADE_DAY_LE_CACHE[key]
    result: Optional[str] = None
    try:
        dt = _parse_date_str(key)
        if dt is not None:
            cal_start = (dt - timedelta(days=40)).strftime('%Y-%m-%d')
            cal_end = dt.strftime('%Y-%m-%d')
            try:
                days = _db_load_trade_cal_range(cal_start, cal_end)
            except Exception:
                days = []
            # 本地日历没有覆盖到目标日附近时，请求上游并落库
            if not days or days[-1] < (dt - timedelta(days=7)).strftime('%Y-%m-%d'):
                pro = get_pro()
                cal_df = pro.trade_cal(exchange='SSE', start_date=cal_start.replace('-', ''),
                                       end_date=cal_end.replace('-', ''), is_open='1')
                if cal_df is not None and not cal_df.empty:
                    cal_dates = pd.to_datetime(cal_df['cal_date']).dt.strftime('%Y-%m-%d').tolist()
                    _db_upsert_trade_cal(cal_dates, 'SSE')
                    days = _db_load_trade_cal_range(cal_start, cal_end)
            if days:
                result = sorted(days)[-1]
    except Exception as e:
        print(f"[_last_trade_date_on_or_before 失败] {target}: {e}")
        result = None
    _TRADE_DAY_LE_CACHE[key] = result
    return result


# ============ 训练模式：全局数据截止日期（as-of date）============
# 训练模式下，所有「以当天为默认终点」的取数与指标计算都以该日期为终点，
# 保证无论外部是否传日期参数、内部如何互相调用，都不会使用训练日期之后的数据。
# 未设置（None）时等同于真实当前时间。
_AS_OF_DATE: Optional[str] = None  # YYYYMMDD


def set_as_of_date(value: Any = None):
    """设置全局数据截止日期（训练日期），传空表示恢复真实当前时间"""
    global _AS_OF_DATE
    if value is None or value == "":
        _AS_OF_DATE = None
        return
    text = str(value).replace('-', '').replace('/', '').strip()
    _AS_OF_DATE = text[:8] if len(text) >= 8 and text[:8].isdigit() else None


def get_as_of_date() -> Optional[str]:
    """当前数据截止日期（YYYYMMDD），未设置返回 None"""
    return _AS_OF_DATE


def _now(fmt: str = '%Y%m%d') -> str:
    """当前数据截止时间（训练模式下为训练日期），按指定格式返回字符串"""
    if _AS_OF_DATE:
        try:
            return datetime.strptime(_AS_OF_DATE, '%Y%m%d').strftime(fmt)
        except ValueError:
            pass
    return datetime.now().strftime(fmt)


def _now_date() -> date:
    """当前数据截止日期（date 对象）"""
    if _AS_OF_DATE:
        try:
            return datetime.strptime(_AS_OF_DATE, '%Y%m%d').date()
        except ValueError:
            pass
    return datetime.now().date()


def _now_timestamp() -> float:
    """真实当前时间戳（仅用于防缓存参数等与数据窗口无关的场景）"""
    return datetime.now().timestamp()


def _real_today_str() -> str:
    """真实当天日期 YYYYMMDD（不受训练模式 as-of 影响）

    用于判断某个缓存条目是否属于「当日」数据：训练模式下 _now() 返回的是训练日期，
    而训练日期属于历史，其数据不再变化，可以长期复用缓存；只有真实当天（盘中数据仍在更新）
    才需要按短时效校验。
    """
    return datetime.now().strftime('%Y%m%d')


# 短线评分「时间序列」缓存 key 前缀（meta.db/api_cache）：一只股票一条记录，值为该股多个交易日的评分行
_SHORT_TERM_SCORE_SERIES_PREFIX = "short_term_score_series"


def _short_term_score_series_key(code: str, source: Any = None) -> str:
    """短线评分序列缓存 key：按个股一条（带数据源，避免切换K线数据源后复用旧源算出的分数）"""
    src = str(source) if source is not None else ""
    return f"{_SHORT_TERM_SCORE_SERIES_PREFIX}_{code}_{src}" if src else f"{_SHORT_TERM_SCORE_SERIES_PREFIX}_{code}"


# 板块短线评分「时间序列」缓存 key 前缀：一个板块一条记录，值为该板块多个交易日的评分行
# （与个股评分序列分开存，行结构不同、版本号独立）
_BOARD_SCORE_SERIES_PREFIX = "board_score_series"


def _board_score_series_key(code: str, source: Any = None) -> str:
    """板块短线评分序列缓存 key：按板块一条（带数据源，避免切换K线数据源后复用旧源算出的分数）"""
    src = str(source) if source is not None else ""
    return f"{_BOARD_SCORE_SERIES_PREFIX}_{code}_{src}" if src else f"{_BOARD_SCORE_SERIES_PREFIX}_{code}"


def cached_api_call(func_name: str, max_age_hours: int, api_func, **kwargs):
    """带缓存的 API 调用"""
    cache_key = _cache_key(func_name, **kwargs)
    cached = read_cache(cache_key, max_age_hours)
    if cached is not None:
        return cached
    result = api_func(**kwargs)
    if isinstance(result, dict) and result.get("error"):
        return result
    if result is not None and not (isinstance(result, pd.DataFrame) and result.empty):
        write_cache(cache_key, result)
    return result


def safe_api_call(func, *args, **kwargs):
    """安全调用 API，捕获异常"""
    try:
        return func(*args, **kwargs)
    except Exception as e:
        err_msg = str(e)
        if "权限" in err_msg or "积分" in err_msg or "permission" in err_msg.lower():
            return {"error": f"权限不足，请检查 Tushare 积分: {err_msg}"}
        return {"error": err_msg}


def _tushare_http_df(api_name: str, params: Optional[Dict[str, Any]] = None) -> Any:
    """绕开 SDK 直连 tushare REST（参数与 tushare.pro「数据工具」完全一致）

    为什么需要它：SDK 的 DataApi.query 会往 params 里塞一个额外的 ts_type_name，
    个别新接口（dc_index 等）会因此被服务端判为「参数不合法」，报
    「指定数据不存在，请确认参数！」——即使网页数据工具用同样的参数能正常取到数据。
    这里只发文档里声明的参数，走 https://api.tushare.pro。

    返回：pd.DataFrame（成功）/ {"error": "..."}（失败）
    """
    if requests is None:
        return {"error": "requests 未安装"}
    token = _TOKEN or os.environ.get("TUSHARE_TOKEN", "")
    if not token:
        return {"error": "Tushare token 未设置"}
    body = {
        "api_name": api_name,
        "token": token,
        "params": {k: v for k, v in (params or {}).items() if v not in (None, "")},
        "fields": "",
    }
    try:
        resp = requests.post("https://api.tushare.pro", json=body, timeout=20)
        result = resp.json()
        if result.get("code") != 0:
            return {"error": result.get("msg") or f"tushare code={result.get('code')}"}
        data = result.get("data") or {}
        items = data.get("items") or []
        fields = data.get("fields") or []
        if pd is None:
            return {"error": "pandas 未安装"}
        return pd.DataFrame(items, columns=fields)
    except Exception as e:
        return {"error": str(e)}


def dc_index_df(**params) -> Any:
    """dc_index 统一入口：先直连 REST（参数与网页数据工具一致），失败再退回 SDK

    所有取「东财板块快照」的地方都应该走这里，避免 SDK 附加参数 / 请求路径差异
    导致服务端回「指定数据不存在，请确认参数！」。
    """
    df = _tushare_http_df("dc_index", params)
    if not (isinstance(df, dict) and df.get("error")):
        return df
    http_error = str(df.get("error"))
    try:
        return get_pro().dc_index(**params)
    except Exception as e:
        # 两条链都失败时保留两个原因，方便判断是「参数/日期」还是「token/网络」
        return {"error": f"直连: {http_error} | SDK: {e}"}


def _get_stock_basic_maps() -> tuple[Dict[str, str], Dict[str, str]]:
    """获取股票基本信息映射（名称 + 行业）

    存储：meta.db/stock_basic（结构化元数据表）。
    流程：库存数据 7 天内视为新鲜直接返回；否则请求 Tushare stock_basic 并落库；
    请求失败时降级使用库内旧数据。
    """
    # 1. 命中本地元数据表（7 天内新鲜）
    try:
        if _db_stock_basic_count() > 0 and (time.time() - _db_stock_basic_updated_at()) <= 168 * 3600:
            name_map, industry_map = _db_stock_basic_maps()
            if name_map:
                return name_map, industry_map
    except Exception:
        pass

    # 2. 未命中/过期 → 请求上游并落库
    try:
        pro = get_pro()
        basic_df = pro.stock_basic(
            exchange='', list_status='L',
            fields='ts_code,symbol,name,area,industry,market,list_date',
        )
        if basic_df is not None and not basic_df.empty:
            records = df_to_records(basic_df)
            _db_upsert_stock_basic(records)
            _db_log_update("stock_basic", "all", "fetch_ok", len(records))
            name_map, industry_map = _db_stock_basic_maps()
            return name_map, industry_map
    except Exception as e:
        _db_log_update("stock_basic", "all", "error", 0, str(e))

    # 3. 降级：返回库内已有数据（可能为空）
    try:
        return _db_stock_basic_maps()
    except Exception:
        return {}, {}


# ============ 同花顺板块成分股辅助函数 ============

def _get_ths_cookie() -> str:
    """获取同花顺 cookie v_code（从 akshare 的 ths.js）"""
    try:
        from py_mini_racer import MiniRacer
        import os
        ths_js_paths = [
            os.path.expanduser("~/Library/Python/3.9/lib/python/site-packages/akshare/data/ths.js"),
            "/usr/local/lib/python3.9/site-packages/akshare/data/ths.js",
            "/usr/lib/python3.9/site-packages/akshare/data/ths.js",
        ]
        js_content = None
        for path in ths_js_paths:
            if os.path.exists(path):
                with open(path, "r", encoding="utf-8") as f:
                    js_content = f.read()
                break
        if not js_content:
            return ""
        js_code = MiniRacer()
        js_code.eval(js_content)
        return js_code.call("v")
    except Exception:
        return ""


def _get_board_stocks_from_ths(code: str) -> List[Dict[str, Any]]:
    """从同花顺网页获取板块成分股"""
    if requests is None:
        return []
    try:
        v_code = _get_ths_cookie()
        if not v_code:
            return []
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Cookie": f"v={v_code}",
        }
        if code.startswith("88"):
            url = f"https://q.10jqka.com.cn/thshy/detail/code/{code}/"
            headers["Referer"] = "https://q.10jqka.com.cn/thshy/"
        elif code.startswith("3"):
            url = f"https://q.10jqka.com.cn/gn/detail/code/{code}/"
            headers["Referer"] = "https://q.10jqka.com.cn/gn/"
        else:
            return []
        response = requests.get(url, headers=headers, timeout=30)
        response.raise_for_status()
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(response.text, "lxml")
        table = soup.find("table")
        if not table:
            return []
        stocks = []
        rows = table.find_all("tr")
        for row in rows[1:]:
            cols = row.find_all("td")
            if len(cols) < 5:
                continue
            stock_code = cols[1].text.strip()
            name = cols[2].text.strip()
            if not stock_code or not stock_code.isdigit():
                continue
            market = 1 if stock_code.startswith("6") else 0
            try:
                zx = float(cols[3].text.strip() or 0)
            except ValueError:
                zx = 0
            try:
                zdf = float(cols[4].text.strip().replace("%", "") or 0)
            except ValueError:
                zdf = 0
            stocks.append({
                "code": stock_code,
                "name": name,
                "secid": f"{market}.{stock_code}",
                "zx": zx,
                "zdf": zdf,
                "zdd": 0,
                "cjl": 0,
                "cje": 0,
                "zf": 0,
                "zg": 0,
                "zd": 0,
                "jk": 0,
                "zs": 0,
                "lb": 0,
                "hsl": 0,
                "syl": 0,
                "sjl": 0,
                "sz": 0,
                "lt": 0,
                "cm5": 0,
                "cd60": 0,
                "cy1": 0,
                "cs": 0,
            })
        return stocks
    except Exception as e:
        print(f"同花顺板块成分股获取失败: {code}, {e}")
        return []


def _cached_dc_member(pro, ts_code: str, trade_date: str) -> Any:
    """获取 dc_member，按板块一个文件缓存，trade_date 为 key

    缓存结构: {trade_date: [records], ...}

    dc_member 的日快照并不连续（例如 2025-01-02 不少板块没有记录），
    按 trade_date 单日查询会返回空表，进而让「板块股票」整片变空。
    单日为空时回退到「不晚于该日期的最近一份快照」：成分股口径仍停在训练日之前，
    不会引入未来数据。
    """
    cache_key = f"dc_member_{ts_code}"
    cached = read_cache(cache_key, max_age_hours=24 * 7)

    if isinstance(cached, dict) and trade_date in cached:
        records = cached[trade_date]
        if records:
            return pd.DataFrame(records)
        return pd.DataFrame()

    df = safe_api_call(pro.dc_member, ts_code=ts_code, trade_date=trade_date)
    if isinstance(df, dict) and df.get("error"):
        return df

    if df is None or (isinstance(df, pd.DataFrame) and df.empty):
        try:
            start_date = (datetime.strptime(trade_date, "%Y%m%d") - timedelta(days=45)).strftime("%Y%m%d")
            hist = safe_api_call(
                pro.query, "dc_member", ts_code=ts_code, start_date=start_date, end_date=trade_date
            )
            if isinstance(hist, dict) and hist.get("error"):
                print(f"[dc_member] {ts_code} {trade_date} 区间回退失败: {hist.get('error')}")
            elif isinstance(hist, pd.DataFrame) and not hist.empty:
                latest = str(hist["trade_date"].astype(str).max())
                df = hist[hist["trade_date"].astype(str) == latest].reset_index(drop=True)
                print(f"[dc_member] {ts_code} {trade_date} 无快照，回退到 {latest}（{len(df)} 只）")
        except Exception as e:
            print(f"[dc_member] {ts_code} {trade_date} 区间回退异常: {e}")

    if df is not None and isinstance(df, pd.DataFrame) and not df.empty:
        if not isinstance(cached, dict):
            cached = {}
        cached[trade_date] = df_to_records(df)
        write_cache(cache_key, cached)
    return df


def _get_limit_list_d_df(trade_date: str) -> Any:
    """当日涨跌停 / 炸板明细（limit_list_d，5000 积分），U/D/Z 全量，按日长期缓存

    返回列：ts_code, name, limit(U/D/Z), limit_times, up_stat, first_time,
    last_time, open_times, fd_amount, pct_chg, amount, float_mv。
    历史交易日的明细不会变化，命中缓存后不再请求上游。
    """
    d = str(trade_date or "").replace("-", "")
    cache_key = f"limit_list_d_all_{d}"
    cached = read_cache(cache_key, max_age_hours=8760 * 10)
    if isinstance(cached, list):
        return pd.DataFrame(cached)
    try:
        pro = get_pro()
        df = safe_api_call(pro.limit_list_d, trade_date=d)
        if isinstance(df, dict) and df.get("error"):
            print(f"[wind_vane] limit_list_d {d} 失败: {df.get('error')}")
            return pd.DataFrame()
        if df is None or (isinstance(df, pd.DataFrame) and df.empty):
            return pd.DataFrame()
        write_cache(cache_key, df_to_records(df))
        return df
    except Exception as e:
        print(f"[wind_vane] limit_list_d {d} 异常: {e}")
        return pd.DataFrame()


def _pct_ranks(values: List[float]) -> List[float]:
    """横截面分位（0~1，等价 pandas rank(pct=True)，并列取平均位次）"""
    n = len(values)
    if n <= 1:
        return [1.0] * n
    order = sorted(range(n), key=lambda i: values[i])
    out = [0.0] * n
    i = 0
    while i < n:
        j = i
        while j + 1 < n and values[order[j + 1]] == values[order[i]]:
            j += 1
        avg = (i + j) / 2.0 + 1
        for k in range(i, j + 1):
            out[order[k]] = avg / n
        i = j + 1
    return out


def _hhmmss_to_minutes(text: Any) -> int:
    """首封时间 HHMMSS / HH:MM:SS / 92500 → 距 09:30 的分钟数（越早越小）；无效返回 240（最晚）"""
    s = str(text or "").replace(":", "").strip()
    if not s.isdigit():
        return 240
    s = s.zfill(6)
    if len(s) != 6:
        return 240
    try:
        h, m = int(s[0:2]), int(s[2:4])
    except Exception:
        return 240
    return max(0, min(240, h * 60 + m - (9 * 60 + 30)))


# 申万成分股「按日期还原」的内存缓存：(index_code, date) -> records
_SW_MEMBER_CACHE: Dict[Tuple[str, str], List[Dict[str, Any]]] = {}
_SW_MEMBER_CACHE_MAX = 512


def _get_sw_members_at(pro, index_code: str, target_date: Optional[str] = None) -> pd.DataFrame:
    """获取申万行业在指定交易日的成分股（避免训练模式下的前视偏差）

    index_member 只返回「当前」成分股且不支持日期参数；index_member_all 返回每只
    成分股的 in_date/out_date，可据此还原历史某一交易日仍在行业内的成分。
    target_date 为空或等于真实今天时直接走 index_member（快照即当日，少的两次请求）。

    返回列与 index_member 对齐：index_code / con_code / con_name / in_date / out_date / is_new。
    取数失败时打印告警并返回空 DataFrame，调用方按「无成分股」处理。
    """
    date_str = (target_date or _now()).replace('-', '')

    if date_str >= _real_today_str():
        df = safe_api_call(pro.index_member, index_code=index_code)
        if isinstance(df, dict) and df.get("error"):
            print(f"[_get_sw_members_at] index_member {index_code} 失败: {df.get('error')}")
            return pd.DataFrame()
        if df is None or df.empty:
            return pd.DataFrame()
        return df[df['out_date'].isna() | (df['out_date'] == '')]

    cache_key = (index_code, date_str)
    cached = _SW_MEMBER_CACHE.get(cache_key)
    if cached is not None:
        return pd.DataFrame(cached)

    # 申万代码分级：85 开头为三级，一级代码以 0 结尾，其余按二级处理
    if index_code.startswith('85'):
        param_groups = [{'l3_code': index_code}]
    elif index_code.split('.')[0].endswith('0'):
        param_groups = [{'l1_code': index_code}, {'l2_code': index_code}]
    else:
        param_groups = [{'l2_code': index_code}, {'l1_code': index_code}]

    frames: List[pd.DataFrame] = []
    for params in param_groups:
        for is_new in ('Y', 'N'):
            df = safe_api_call(pro.index_member_all, is_new=is_new, **params)
            if isinstance(df, dict) and df.get("error"):
                print(f"[_get_sw_members_at] index_member_all {index_code} 失败: {df.get('error')}")
                return pd.DataFrame()
            if isinstance(df, pd.DataFrame) and not df.empty:
                frames.append(df)
        if frames:
            break

    if not frames:
        return pd.DataFrame()

    all_df = pd.concat(frames, ignore_index=True)
    if len(all_df) >= 2000:
        # index_member_all 单次最多返回 2000 行，超限时结果可能被截断
        print(f"[_get_sw_members_at] {index_code} 返回 {len(all_df)} 行，可能触发单次 2000 行上限")
    if 'ts_code' in all_df.columns and 'con_code' not in all_df.columns:
        all_df = all_df.rename(columns={'ts_code': 'con_code', 'name': 'con_name'})
    if 'con_code' not in all_df.columns:
        return pd.DataFrame()

    all_df['con_code'] = all_df['con_code'].astype(str)
    all_df = all_df.drop_duplicates(subset=['con_code'], keep='last')

    # 区间过滤：in_date <= target <= out_date（out_date 为空表示仍在成分内）
    in_date = all_df['in_date'].fillna('').astype(str).str.replace('-', '')
    out_date = all_df['out_date'].fillna('').astype(str).str.replace('-', '').replace('nan', '')
    mask = (in_date <= date_str) & ((out_date == '') | (out_date >= date_str))
    hist = all_df[mask]

    keep_cols = [c for c in ['index_code', 'con_code', 'con_name', 'in_date', 'out_date', 'is_new'] if c in hist.columns]
    records = df_to_records(hist[keep_cols])

    if len(_SW_MEMBER_CACHE) >= _SW_MEMBER_CACHE_MAX:
        # 简单淘汰最早写入的一项，避免常驻进程内存无限增长
        _SW_MEMBER_CACHE.pop(next(iter(_SW_MEMBER_CACHE)))
    _SW_MEMBER_CACHE[cache_key] = records
    print(f"[_get_sw_members_at] {index_code} @ {date_str}: 历史成分 {len(records)} 只")
    return pd.DataFrame(records)


# ============ API 封装类 ============

class TushareAPI:
    """Tushare Pro 接口封装类（6000 积分版）"""

    # ------------------ 交易日历 ------------------

    @staticmethod
    def get_trade_dates(year: Optional[int] = None) -> List[str]:
        try:
            today = _now_date()
            target_year = year if year is not None else today.year
            # 历史年份视为永久有效，当前年份 7 天内视为新鲜
            max_age = 8760 if target_year < today.year else 168

            # 1. 命中 meta.db/trade_cal（交易日历结构化表）
            dates: List[str] = []
            try:
                dates = sorted(_db_load_trade_cal(target_year) or [])
            except Exception:
                dates = []

            # 1.1 完整性校验：这张表是共用的，别的取数路径（如 _get_expected_last_trade_date
            #     只拉近 90 天窗口）也会往里写，所以「updated_at 很新」并不代表整年都缓存了。
            #     当前年份要求「年初 ~ 最近交易日」都有覆盖，否则当作未命中、重新拉整年。
            def _covers_year(ds: List[str]) -> bool:
                if not ds:
                    return False
                if target_year != today.year:
                    return True
                try:
                    if str(ds[0]) > f"{target_year}-02-01":
                        return False
                    if str(ds[-1]) < (today - timedelta(days=7)).strftime('%Y-%m-%d'):
                        return False
                except Exception:
                    return False
                return True

            if _covers_year(dates) and (
                target_year < today.year
                or (time.time() - _db_trade_cal_updated_at(target_year)) <= max_age * 3600
            ):
                return {"dates": dates}

            # 2. 未命中/不完整/过期 → 请求上游并落库
            try:
                pro = get_pro()
                start_date = f"{target_year}0101"
                end_date = f"{target_year}1231"
                df = pro.trade_cal(exchange='SSE', start_date=start_date, end_date=end_date, is_open='1')
                if df is None or df.empty:
                    _db_log_update("trade_cal", str(target_year), "fetch_empty", 0)
                    return {"dates": dates} if dates else []
                cal_dates = pd.to_datetime(df['cal_date']).dt.strftime('%Y-%m-%d').tolist()
                _db_upsert_trade_cal(cal_dates, 'SSE')
                _db_log_update("trade_cal", str(target_year), "fetch_ok", len(cal_dates))
                return {"dates": sorted(cal_dates)}
            except Exception as fetch_err:
                # 上游不可用时沿用本地已有日历（可能不完整），不要整体报错
                print(f"[get_trade_dates] {target_year} 交易日历拉取失败，沿用本地日历：{fetch_err}")
                if dates:
                    return {"dates": dates}
                return {"error": str(fetch_err)}
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 搜索 ------------------

    @staticmethod
    def search_stock(keyword: str) -> List[Dict[str, Any]]:
        try:
            pro = get_pro()
            df = pro.stock_basic(exchange='', list_status='L', fields='ts_code,symbol,name,area,industry,list_date')
            if df is None or df.empty:
                return []
            stocks = []
            for _, row in df.iterrows():
                name = row.get('name', '')
                symbol = row.get('symbol', '')
                if keyword in str(symbol) or keyword in str(name):
                    stocks.append({
                        "Code": str(symbol),
                        "Name": str(name),
                        "Type": str(row.get('area', '')),
                    })
            return stocks[:20]
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 实时行情（旧版免费接口）------------------

    @staticmethod
    def get_stock_realtime(secid: str) -> Dict[str, Any]:
        """获取实时行情（交易时段走腾讯财经，非交易时段回退 tushare daily+daily_basic）

        腾讯 qt.gtimg.cn 接口返回字段（~分隔）：
          1-名称, 2-代码, 3-最新价, 4-昨收, 5-今开, 6-成交量(手),
          31-涨跌额, 32-涨跌幅%, 33-最高, 34-最低,
          37-成交额(万), 38-换手率, 39-市盈率, 43-振幅,
          44-流通市值(亿), 45-总市值(亿), 46-市净率, 47-涨停价, 48-跌停价,
          49-量比, 50-委比

        返回字段补全：zx, zs, zdf, zdd, cjl, cje, zg, zd, jk, lb, hsl, syl, sjl, lt, zsz, zt, dt
        """
        # 板块代码仍走 Tushare dc_index（腾讯无 BKxxxx 体系）
        if is_board_code(secid):
            return TushareAPI._get_board_realtime(secid)

        # 1. 优先尝试腾讯财经接口（交易时段数据实时）
        tx_result = TushareAPI._get_realtime_from_tencent(secid)
        if tx_result and "error" not in tx_result:
            return tx_result

        # 2. 腾讯接口失败（非交易时段常见），回退到 tushare daily + daily_basic
        return TushareAPI._get_realtime_from_tushare_daily(secid)

    @staticmethod
    def _get_realtime_from_tencent(secid: str) -> Optional[Dict[str, Any]]:
        """从腾讯财经获取实时行情（仅交易时段有效）"""
        try:
            if requests is None:
                return None

            symbol = convert_secid_to_tx_symbol(secid)
            url = f"http://qt.gtimg.cn/q={symbol}"
            resp = requests.get(url, timeout=10)
            resp.encoding = "gbk"
            text = resp.text

            # 解析 v_sz000001="..."; 格式
            if "v_" not in text or '"' not in text:
                return None

            start = text.find('"') + 1
            end = text.rfind('"')
            data_str = text[start:end]
            parts = data_str.split("~")

            def _get(idx, default=""):
                return parts[idx] if idx < len(parts) else default

            name = _get(1, "")
            code = _get(2, "")
            price = _to_float(_get(3, 0))
            # 非交易时段，腾讯返回的 price 通常为 0 或等于昨收（不可靠）
            if price == 0:
                return None

            pre_close = _to_float(_get(4, 0))
            open_price = _to_float(_get(5, 0))
            # 成交量：手 → 股（与旧版 Tushare get_realtime_quotes 单位保持一致）
            volume = int(_to_float(_get(6, 0)) * 100)
            high = _to_float(_get(33, 0))
            low = _to_float(_get(34, 0))
            zdd = _to_float(_get(31, 0))
            zdf = _to_float(_get(32, 0))
            # 成交额：腾讯返回"万"，与旧版实时接口单位保持一致（万）
            amount_wan = _to_float(_get(37, 0))
            hsl = _to_float(_get(38, 0))
            syl = _to_float(_get(39, 0))
            zf = _to_float(_get(43, 0))
            # 市值：返回单位是"亿"
            lt = _to_float(_get(44, 0))
            zsz = _to_float(_get(45, 0))
            sjl = _to_float(_get(46, 0))
            zt_price = _to_float(_get(47, 0))
            dt_price = _to_float(_get(48, 0))
            # 量比在 49 位（部分个股可能缺失，容错处理）
            lb = _to_float(_get(49, 0)) if len(parts) > 49 else 0
            time_str = _get(30, "")

            return {
                "code": code,
                "name": name,
                "zx": price,
                "zs": pre_close,
                "zdf": round(zdf, 2),
                "zdd": round(zdd, 2),
                "cjl": volume,
                "cje": round(amount_wan, 2),   # 单位：万，与旧版保持一致
                "zg": high,
                "zd": low,
                "jk": open_price,
                "lb": lb,
                "hsl": hsl,
                "syl": syl,
                "sjl": sjl,
                "lt": lt,                       # 单位：亿
                "zsz": zsz,                     # 单位：亿
                "zf": zf,
                "zt": zt_price,
                "dt": dt_price,
                "time": time_str,
                "source": "tencent",
            }
        except Exception as e:
            print(f"[腾讯实时行情失败] {secid}: {e}")
            return None

    @staticmethod
    def _get_realtime_from_tushare_daily(secid: str) -> Dict[str, Any]:
        """从 tushare daily + daily_basic 获取最近交易日盘后数据（非交易时段回退方案）"""
        try:
            code = convert_secid_to_pure_code(secid)
            mk = "1" if (("." in secid and secid.split(".")[0] == "1") or code.startswith("6")) else "0"
            ts_code = f"{code}.{'SH' if mk == '1' else 'SZ'}"

            # 获取最近一个交易日
            latest_date = _get_expected_last_trade_date("daily")
            trade_date = latest_date.replace("-", "")

            pro = get_pro()

            # 获取日线行情（daily 接口）
            daily_df = safe_api_call(pro.daily, ts_code=ts_code, trade_date=trade_date)
            if isinstance(daily_df, dict) and daily_df.get("error"):
                return daily_df
            if daily_df is None or daily_df.empty:
                return {"error": f"No daily data for {ts_code} on {latest_date}"}

            row = daily_df.iloc[0]
            close = _to_float(row.get("close", 0))
            pre_close = _to_float(row.get("pre_close", 0))
            zdd = close - pre_close if pre_close > 0 else 0
            zdf = (zdd / pre_close * 100) if pre_close > 0 else 0

            result = {
                "code": code,
                "name": "",
                "zx": close,
                "zs": pre_close,
                "zdf": round(zdf, 2),
                "zdd": round(zdd, 2),
                "cjl": _to_int(row.get("vol", 0)),
                "cje": round(_to_float(row.get("amount", 0)) * 1000, 2),  # daily amount 单位千元→万
                "zg": _to_float(row.get("high", 0)),
                "zd": _to_float(row.get("low", 0)),
                "jk": _to_float(row.get("open", 0)),
                "lb": 0,           # 量比非交易时段无意义
                "hsl": 0,
                "syl": 0,
                "sjl": 0,
                "lt": 0,           # 流通市值（亿）
                "zsz": 0,          # 总市值（亿）
                "zf": _to_float(row.get("high", 0)) - _to_float(row.get("low", 0)) if pre_close > 0 else 0,
                "zt": 0,
                "dt": 0,
                "time": latest_date,
                "source": "tushare_daily",
            }

            # 补充 daily_basic 数据（换手率、市盈率、市净率、市值）
            try:
                basic_df = safe_api_call(pro.daily_basic, ts_code=ts_code, trade_date=trade_date)
                if basic_df is not None and not (isinstance(basic_df, dict) and basic_df.get("error")) and not basic_df.empty:
                    basic_row = basic_df.iloc[0]
                    result["hsl"] = _to_float(basic_row.get("turnover_rate", 0))
                    result["syl"] = _to_float(basic_row.get("pe_ttm", basic_row.get("pe", 0)))
                    result["sjl"] = _to_float(basic_row.get("pb", 0))
                    # daily_basic 的 total_mv/circ_mv 单位是"万元"，转为"亿"
                    result["zsz"] = round(_to_float(basic_row.get("total_mv", 0)) / 10000, 2)
                    result["lt"] = round(_to_float(basic_row.get("circ_mv", 0)) / 10000, 2)
            except Exception as e:
                print(f"[daily_basic 补充失败] {secid}: {e}")

            # 补充股票名称（从 stock_basic 映射）
            try:
                name_map, _ = _get_stock_basic_maps()
                result["name"] = name_map.get(ts_code, "")
            except Exception:
                pass

            return result
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_stocks_realtime_batch(secids: List[str]) -> Dict[str, Any]:
        """批量获取实时行情（交易时段走腾讯财经，非交易时段用 daily+daily_basic 全量一次获取）

        返回格式: {"data": {"secid": {...}, ...}, "errors": [...]}
        """
        result_data: Dict[str, Any] = {}
        failed_secids: List[str] = []
        errors: List[str] = []

        # 1. 先逐个尝试腾讯财经接口（交易时段有效）
        for secid in secids:
            if is_board_code(secid):
                board_result = TushareAPI._get_board_realtime(secid)
                if board_result and "error" not in board_result:
                    result_data[secid] = board_result
                else:
                    failed_secids.append(secid)
            else:
                tx_result = TushareAPI._get_realtime_from_tencent(secid)
                if tx_result and "error" not in tx_result:
                    result_data[secid] = tx_result
                else:
                    failed_secids.append(secid)

        # 2. 对腾讯失败的 secid，用 tushare daily+daily_basic 一次性批量获取
        if failed_secids:
            try:
                batch_results = TushareAPI._get_realtime_from_tushare_daily_batch(failed_secids)
                if isinstance(batch_results, dict) and batch_results.get("error"):
                    errors.append(f"daily batch failed: {batch_results['error']}")
                    for secid in failed_secids:
                        result_data[secid] = {"error": "no data"}
                else:
                    for secid in failed_secids:
                        if secid in batch_results:
                            result_data[secid] = batch_results[secid]
                        else:
                            result_data[secid] = {"error": "no data"}
            except Exception as e:
                errors.append(f"daily batch exception: {str(e)}")
                for secid in failed_secids:
                    result_data[secid] = {"error": str(e)}

        return {"data": result_data, "errors": errors}

    @staticmethod
    def _get_realtime_from_tushare_daily_batch(secids: List[str]) -> Dict[str, Any]:
        """一次请求 daily + daily_basic 全量数据，从中匹配需要的 secid"""
        try:
            pro = get_pro()
            latest_date = _get_expected_last_trade_date("daily")
            trade_date = latest_date.replace("-", "")

            # 1. 一次性获取全市场 daily 数据
            daily_df = safe_api_call(pro.daily, trade_date=trade_date)
            if isinstance(daily_df, dict) and daily_df.get("error"):
                return daily_df
            if daily_df is None or daily_df.empty:
                return {"error": f"No daily data on {latest_date}"}

            # 构建 ts_code -> row 的索引
            daily_map = {}
            for _, row in daily_df.iterrows():
                ts_code = str(row.get("ts_code", ""))
                daily_map[ts_code] = row

            # 2. 一次性获取全市场 daily_basic 数据（补充换手率/PE/PB/市值）
            basic_map = {}
            try:
                basic_df = safe_api_call(pro.daily_basic, trade_date=trade_date)
                if basic_df is not None and not (isinstance(basic_df, dict) and basic_df.get("error")) and not basic_df.empty:
                    for _, row in basic_df.iterrows():
                        ts_code = str(row.get("ts_code", ""))
                        basic_map[ts_code] = row
            except Exception as e:
                print(f"[daily_basic batch] 获取失败: {e}")

            # 3. 获取股票名称映射
            try:
                name_map, _ = _get_stock_basic_maps()
            except Exception:
                name_map = {}

            # 4. 为每个 secid 组装结果
            results: Dict[str, Any] = {}
            for secid in secids:
                code = convert_secid_to_pure_code(secid)
                ts_code = convert_secid_to_ts_code(secid)

                row = daily_map.get(ts_code)
                if row is None:
                    results[secid] = {"error": f"no daily data for {ts_code}"}
                    continue

                close = _to_float(row.get("close", 0))
                pre_close = _to_float(row.get("pre_close", 0))
                zdd = close - pre_close if pre_close > 0 else 0
                zdf = (zdd / pre_close * 100) if pre_close > 0 else 0

                result = {
                    "code": code,
                    "name": name_map.get(ts_code, ""),
                    "zx": close,
                    "zs": pre_close,
                    "zdf": round(zdf, 2),
                    "zdd": round(zdd, 2),
                    "cjl": _to_int(row.get("vol", 0)),
                    "cje": round(_to_float(row.get("amount", 0)) * 1000, 2),  # 千元→万
                    "zg": _to_float(row.get("high", 0)),
                    "zd": _to_float(row.get("low", 0)),
                    "jk": _to_float(row.get("open", 0)),
                    "lb": 0,
                    "hsl": 0,
                    "syl": 0,
                    "sjl": 0,
                    "lt": 0,
                    "zsz": 0,
                    "zf": _to_float(row.get("high", 0)) - _to_float(row.get("low", 0)) if pre_close > 0 else 0,
                    "zt": 0,
                    "dt": 0,
                    "time": latest_date,
                    "source": "tushare_daily_batch",
                }

                # 补充 daily_basic 数据
                basic_row = basic_map.get(ts_code)
                if basic_row is not None:
                    result["hsl"] = _to_float(basic_row.get("turnover_rate", 0))
                    result["syl"] = _to_float(basic_row.get("pe_ttm", basic_row.get("pe", 0)))
                    result["sjl"] = _to_float(basic_row.get("pb", 0))
                    result["zsz"] = round(_to_float(basic_row.get("total_mv", 0)) / 10000, 2)
                    result["lt"] = round(_to_float(basic_row.get("circ_mv", 0)) / 10000, 2)

                results[secid] = result

            return results
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def _get_board_realtime(secid: str, date: Optional[str] = None) -> Dict[str, Any]:
        """获取板块行情（dc_index，带缓存避免重复全量查询）

        date 为空或为真实当天时返回最新快照；传入历史交易日时按该日取数，
        避免训练模式下板块价格混入训练日期之后的数据。
        """
        try:
            code = convert_secid_to_pure_code(secid)
            ts_code = f"{code}.DC" if not code.endswith(".DC") else code
            pro = get_pro()

            target_date = (date or '').replace('-', '')
            is_history = bool(target_date) and target_date < _real_today_str()

            # 缓存 key：按板块代码隔离；历史日期数据不再变化，长期缓存
            if is_history:
                cache_key = f"dc_index_board_{ts_code}_{target_date}"
                max_age = 24 * 365 * 10
            else:
                cache_key = f"dc_index_board_{ts_code}"
                max_age = 1
            cached = read_cache(cache_key, max_age_hours=max_age)
            # 只有缓存有效且 zx 不为 0 才直接返回（zx==0 说明之前数据不完整，需要重新拉取补全）
            if cached is not None and cached.get("zx", 0) > 0:
                return cached

            # 先查行业板块，找不到再查概念板块
            board_row = None
            for idx_type in ["行业板块", "概念板块"]:
                if is_history:
                    df = dc_index_df(idx_type=idx_type, trade_date=target_date)
                else:
                    df = dc_index_df(idx_type=idx_type)
                if isinstance(df, dict) and df.get("error"):
                    continue
                if df is None or df.empty:
                    continue
                board_row = df[df['ts_code'] == ts_code]
                if not board_row.empty:
                    break

            if board_row is None or board_row.empty:
                return {"error": f"Board {ts_code} not found in dc_index"}

            row = board_row.iloc[0]
            close_p = _to_float(row.get('close', 0))
            pre_close = _to_float(row.get('pre_close', 0))
            volume = _to_int(row.get('volume', 0))
            amount = _to_float(row.get('amount', 0))
            high = _to_float(row.get('high', 0))
            low = _to_float(row.get('low', 0))
            open_p = _to_float(row.get('open', 0))
            turnover_rate = _to_float(row.get('turnover_rate', 0))
            float_mv = _to_float(row.get('float_mv', 0))
            total_mv = _to_float(row.get('total_mv', 0))

            # dc_index 可能缺少最新价（如部分概念板块），用 dc_daily 补全
            if close_p == 0:
                try:
                    # 历史日期按目标日补全，避免混入训练日期之后的板块行情
                    range_end = target_date if is_history else _now()
                    daily_df = safe_api_call(pro.dc_daily, ts_code=ts_code,
                                             start_date=(datetime.strptime(range_end, "%Y%m%d") - timedelta(days=10)).strftime("%Y%m%d"),
                                             end_date=range_end)
                    if isinstance(daily_df, pd.DataFrame) and not daily_df.empty:
                        daily_df = daily_df.sort_values('trade_date', ascending=False)
                        latest = daily_df.iloc[0]
                        close_p = _to_float(latest.get('close', 0))
                        pre_close = _to_float(latest.get('pre_close', 0)) or pre_close
                        volume = _to_int(latest.get('vol', 0)) or volume
                        amount = _to_float(latest.get('amount', 0)) or amount
                        high = _to_float(latest.get('high', 0)) or high
                        low = _to_float(latest.get('low', 0)) or low
                        open_p = _to_float(latest.get('open', 0)) or open_p
                        print(f"[_get_board_realtime] dc_daily 补全成功 for {ts_code}: close={close_p}")
                    else:
                        print(f"[_get_board_realtime] dc_daily 无数据 for {ts_code}: type={type(daily_df)}, "
                              f"empty={daily_df.empty if isinstance(daily_df, pd.DataFrame) else 'N/A'}")
                except Exception as e:
                    print(f"[_get_board_realtime] dc_daily 补全失败 for {ts_code}: {e}")

            # 更新 zdd/zdf（dc_daily 补全后 pre_close 可能也变了）
            zdd = close_p - pre_close if close_p > 0 and pre_close > 0 else 0
            zdf = (zdd / pre_close * 100) if pre_close > 0 else 0

            result = {
                "code": code,
                "name": str(row.get('name', '')),
                "zx": close_p,
                "zs": pre_close,
                "zdf": round(zdf, 2),
                "zdd": round(zdd, 2),
                "cjl": volume,
                "cje": round(amount, 2),
                "zg": high,
                "zd": low,
                "jk": open_p,
                "lb": 0,
                "hsl": turnover_rate,
                "syl": 0,
                "sjl": 0,
                "lt": float_mv,
                "zsz": total_mv,
            }

            # 只有 zx 有效时才缓存，避免缓存空价格数据
            if close_p > 0:
                write_cache(cache_key, result)
            return result
        except Exception as e:
            return {"error": str(e)}
    # ------------------ K 线数据（Pro 接口，支持复权）------------------

    @staticmethod
    def get_kline_data(secid: str, period: str = "daily", adjust: str = "qfq", limit: int = 0, end_date: Optional[str] = None) -> List[Dict[str, Any]]:
        """获取个股K线数据（Tushare pro_bar / daily / weekly / monthly）

        参数:
            secid: 标的ID，如 "1.600000"
            period: daily/weekly/monthly
            adjust: qfq-前复权, hfq-后复权, 空字符串-不复权
            limit: 限制返回条数，0 表示不限制，>0 表示返回最近 limit 条
            end_date: 截止日期(YYYY-MM-DD 或 YYYYMMDD)，不传则默认为今天

        注意：
        - Tushare daily/weekly/monthly 接口的 amount 单位是"千元"，需×1000 转为元
        - 返回数据按日期升序排列（最早日期在前），与东财接口保持一致
        - pro_bar 优先调用，失败则 fallback 到 daily + adj_factor 手动复权
        - 本地存储：个股 K 线落在 daily.db/daily_kline（热数据）+ daily_parquet/{代码}.parquet（归档），
              以 (kind, ts_code, period, adjust) 为维度，与 limit/end_date 无关；
              缓存有效性以「已覆盖的日期区间」判定，命中后按 limit/end_date 裁剪。
        """
        # 训练模式：未显式给出截止日期时，以全局数据截止日期（训练日期）为终点。
        # 否则会按真实“今天”取数，把训练日之后的行情返回给上层（上层再按训练日裁剪后就只剩空数组）
        if not end_date:
            as_of = get_as_of_date()
            if as_of:
                end_date = as_of

        end_date_std = _standardize_date(end_date) if end_date else ''
        end_date_fmt = end_date_std.replace('-', '') if end_date_std else _now()

        # 统一缓存维度，与 limit/end_date 无关
        cache_key = f"kline_{secid}_{period}_{adjust}"
        kind = _kline_kind(secid)
        ts_code = convert_secid_to_ts_code(secid)
        cached: Optional[List[Dict[str, Any]]] = None
        if kind == 'stock':
            # 个股走结构化存储（daily.db 热数据 + daily_parquet 归档）
            cached = _db_read_kline('stock', ts_code, period, adjust) or None
        else:
            # 指数/板块沿用通用缓存（同样落在 meta.db/api_cache）
            legacy = read_cache(cache_key, max_age_hours=168 * 4)
            cached = legacy if isinstance(legacy, list) else None

        def _is_cache_sufficient(cached_data: List[Dict]) -> bool:
            """检查缓存数据是否满足当前查询需求"""
            if not isinstance(cached_data, list) or not cached_data:
                return False
            last_date_str = cached_data[-1].get('date', '')
            last_date = _parse_date_str(last_date_str)
            first_date = _parse_date_str(cached_data[0].get('date', ''))
            if not last_date:
                return False
            # 检查缓存数据总长度是否满足 limit 要求（避免缓存数据量太少的情况）
            if limit > 0 and len(cached_data) < limit:
                return False
            # 检查截止日期是否满足
            if not end_date_std:
                # 未指定 end_date：检查是否包含最新交易日
                expected_last_str = _get_expected_last_trade_date(period)
                expected_last = _parse_date_str(expected_last_str)
                if expected_last is None or last_date < expected_last:
                    return False
            else:
                # 指定了 end_date：检查缓存是否真的覆盖到 end_date。
                # 关键：要看「<= end_date 的最后一条」是否到达「<= end_date 的最后一个交易日」，
                # 而不是整条缓存的最后日期——缓存里可能同时存在历史片段和后期的数据（中间断档），
                # 用整条缓存的最后日期判断会误判为「已覆盖」，裁剪后拿到的却是断档前的旧数据
                # （表现为列表里大量「数据未覆盖到基准日（最后一根 上一个训练日）」）。
                end_date_dt = _parse_date_str(end_date_std)
                if end_date_dt is None:
                    return False
                last_le = None
                for k in cached_data:
                    d = _parse_date_str(k.get('date', ''))
                    if d is not None and d <= end_date_dt and (last_le is None or d > last_le):
                        last_le = d
                if last_le is None:
                    return False
                expected_last = _last_trade_date_on_or_before(end_date_std) or end_date_std
                expected_dt = _parse_date_str(expected_last)
                if expected_dt is not None and last_le < expected_dt:
                    return False
                # 缓存起始日期晚于 end_date 时，缓存里根本没有这段历史（如训练模式回看更早的日期），
                # 必须重新按 end_date 取数，否则会把「裁剪后的空数组」当成有效结果返回
                if first_date and first_date > end_date_dt:
                    return False
            # 检查 limit 是否满足：按 end_date 裁剪后数据量需 >= limit
            if limit > 0:
                data = cached_data[:]
                if end_date_std:
                    end_date_dt = _parse_date_str(end_date_std)
                    if end_date_dt:
                        data = [k for k in data if _parse_date_str(k.get('date', '')) <= end_date_dt]
                if len(data) < limit:
                    return False
            return True

        def _slice_from_cache(cached_data: List[Dict]) -> List[Dict]:
            """从缓存数据中按 end_date 和 limit 裁剪"""
            data = cached_data[:]
            if end_date_std:
                end_date_dt = _parse_date_str(end_date_std)
                if end_date_dt:
                    # 保留 <= end_date 的数据
                    data = [k for k in data if _parse_date_str(k.get('date', '')) <= end_date_dt]
            if limit > 0 and len(data) > limit:
                data = data[-limit:]
            return data

        def _covers_end(data: List[Dict]) -> bool:
            """降级/兜底返回的数据是否覆盖到本次请求的截止日（最后一个交易日）。

            请求了 end_date（训练模式回看某交易日）时，如果缓存/结果只到「上一个训练日」，
            就绝不能把它当成该交易日的数据返回：否则上层会拿旧数据算出名不副实的分数，
            并在列表里显示成「数据未覆盖到基准日」。这里只判断覆盖度，不改变数据本身。
            """
            if not isinstance(data, list) or not data:
                return False
            if not end_date_std:
                return True
            end_date_dt = _parse_date_str(end_date_std)
            if end_date_dt is None:
                return True
            last_le = None
            for k in data:
                d = _parse_date_str(k.get('date', ''))
                if d is not None and d <= end_date_dt and (last_le is None or d > last_le):
                    last_le = d
            if last_le is None:
                return False
            expected_last = _last_trade_date_on_or_before(end_date_std) or end_date_std
            expected_dt = _parse_date_str(expected_last)
            return expected_dt is None or last_le >= expected_dt

        # 尝试命中缓存
        if _is_cache_sufficient(cached):
            need_str = end_date_std or _get_expected_last_trade_date(period)
            sliced = _slice_from_cache(cached)
            if sliced:
                print(f"[K线缓存命中] {secid} {period} 缓存覆盖到 {cached[-1].get('date')} >= 需求={need_str}")
                return sliced
            # 缓存判定命中但按 end_date 裁剪后为空：不能返回空数组（上层会误判成数据源无数据），
            # 继续走下面的重新取数流程
            print(f"[K线缓存裁剪后为空] {secid} {period} 需求={need_str} 缓存区间={cached[0].get('date')}~{cached[-1].get('date')}")
        elif isinstance(cached, list) and cached:
            print(f"[K线缓存过期/不足] {secid} {period} 缓存最后={cached[-1].get('date')} < 需求={end_date_std or _get_expected_last_trade_date(period)}")

        try:
            # 对于 market==2 的代码（东财概念板块/中证指数），优先尝试 _get_index_kline（index_daily + .CSI），
            # 因为中证指数如 931068.CSI 更常见；如果返回空则 fallback 到 _get_board_kline（dc_daily + .DC）
            is_market2 = "." in secid and secid.split(".")[0] == "2"
            code_pure = convert_secid_to_pure_code(secid)
            is_concept_board = code_pure.startswith("BK") or code_pure.startswith("88") or secid.startswith("90.")

            if is_market2 and not is_concept_board:
                # 先尝试中证指数（index_daily）
                result = TushareAPI._get_index_kline(secid, period, limit, end_date_fmt)
                if isinstance(result, list) and len(result) > 0:
                    return result
                if isinstance(result, dict) and result.get("error"):
                    # index_daily 失败，fallback 到 dc_daily
                    print(f"[market2 fallback] index_daily 失败 ({result.get('error')})，尝试 dc_daily")
                elif isinstance(result, list) and len(result) == 0:
                    print(f"[market2 fallback] index_daily 返回空，尝试 dc_daily")
                result = TushareAPI._get_board_kline(secid, period, end_date_fmt)
                return _cut_klines_by_end_date(result, end_date_fmt)

            if is_board_code(secid):
                # 必须把 end_date 透传下去：dc_daily 按 [target-2年, target] 查询，
                # 否则训练模式回看历史窗口时只能拿到最近两年、裁剪后为空
                result = TushareAPI._get_board_kline(secid, period, end_date_fmt)
                # 板块 K 线不走统一缓存；按 end_date 裁剪，避免训练模式下出现未来数据
                return _cut_klines_by_end_date(result, end_date_fmt)

            if is_index_code(secid):
                result = TushareAPI._get_index_kline(secid, period, limit, end_date_fmt)
                # 指数 K 线不走统一缓存
                return result

            code = convert_secid_to_pure_code(secid)
            ts_code = convert_secid_to_ts_code(secid)

            # 计算 start_date：基于 end_date_fmt 往前推足够大的范围
            # 缓存策略：尽可能多存数据，让后续不同 limit 的查询都能命中
            end_dt = datetime.strptime(end_date_fmt, "%Y%m%d")
            if limit > 0:
                if period == 'daily':
                    days_needed = limit * 2 + 60  # 2倍+60天缓冲，应对长假
                    start_date = (end_dt - timedelta(days=days_needed)).strftime("%Y%m%d")
                elif period == 'weekly':
                    weeks_needed = limit * 2 + 10  # 2倍+10周缓冲
                    start_date = (end_dt - timedelta(days=weeks_needed * 7)).strftime("%Y%m%d")
                elif period == 'monthly':
                    months_needed = limit * 2 + 6  # 2倍+6月缓冲
                    start_date = (end_dt - timedelta(days=months_needed * 30)).strftime("%Y%m%d")
                else:
                    start_date = (end_dt - timedelta(days=limit * 2 + 60)).strftime("%Y%m%d")
            else:
                start_date = (end_dt - timedelta(days=365 * 3)).strftime("%Y%m%d")  # 默认3年

            pro = get_pro()
            freq_map = {'daily': 'D', 'weekly': 'W', 'monthly': 'M'}
            freq = freq_map.get(period, 'D')

            # 1. 取原始行情（不复权）。复权统一在下面手动处理：
            #    pro_bar(adj='qfq') 的基准是「请求区间末日」，训练日逐日推进时同一交易日会被算成不同价格，
            #    落库合并后出现假跳空（本例 000927 在 2024-01-02→01-03 假跌 1.87%，真实是涨 1.49%）。
            df = None
            try:
                df = ts.pro_bar(ts_code=ts_code, freq=freq, adj=None, start_date=start_date, end_date=end_date_fmt)
            except Exception as e:
                print(f"[pro_bar 失败] {ts_code}: {e}")

            # 2. pro_bar 失败，fallback 到基础接口
            if df is None or df.empty:
                if period == 'daily':
                    df = pro.daily(ts_code=ts_code, start_date=start_date, end_date=end_date_fmt)
                elif period == 'weekly':
                    df = pro.weekly(ts_code=ts_code, start_date=start_date, end_date=end_date_fmt)
                elif period == 'monthly':
                    df = pro.monthly(ts_code=ts_code, start_date=start_date, end_date=end_date_fmt)
                else:
                    df = pro.daily(ts_code=ts_code, start_date=start_date, end_date=end_date_fmt)

            # 3. 手动复权：基准固定为该股「全量因子」的最新一根（前复权）/ 最早一根（后复权），
            #    与请求窗口无关，任何窗口取到的同一天价格都完全一致
            if adjust in ('qfq', 'hfq') and df is not None and not df.empty:
                try:
                    factors = get_adj_factors_full(ts_code)
                    if factors is not None and not factors.empty:
                        fmap = {
                            str(k): float(v)
                            for k, v in zip(factors['trade_date'].astype(str), factors['adj_factor'])
                        }
                        df['adj_factor'] = df['trade_date'].astype(str).map(fmap)
                        df['adj_factor'] = df['adj_factor'].ffill().bfill()
                        base_factor = (
                            float(factors['adj_factor'].iloc[-1])
                            if adjust == 'qfq'
                            else float(factors['adj_factor'].iloc[0])
                        )
                        if base_factor:
                            for col in ['open', 'high', 'low', 'close']:
                                df[col] = df[col] * df['adj_factor'] / base_factor
                    else:
                        # 因子取不到时退回旧口径（窗口内最后一根），至少保证不复权可读
                        print(f"[复权因子缺失，按窗口基准降级] {ts_code}")
                except Exception as e:
                    print(f"[手动复权失败] {ts_code}: {e}")

            # 限流 / 网络抖动导致的空结果：稍等后重试一次（tushare 的每分钟配额窗口很短）
            if df is None or df.empty:
                try:
                    import time as _time
                    _time.sleep(1.5)
                    print(f"[K线重试] {secid} {period} limit={limit} end_date={end_date_fmt}")
                    df = ts.pro_bar(ts_code=ts_code, freq=freq, adj=None, start_date=start_date, end_date=end_date_fmt)
                    if adjust in ('qfq', 'hfq') and df is not None and not df.empty:
                        factors = get_adj_factors_full(ts_code)
                        if factors is not None and not factors.empty:
                            fmap = {
                                str(k): float(v)
                                for k, v in zip(factors['trade_date'].astype(str), factors['adj_factor'])
                            }
                            df['adj_factor'] = df['trade_date'].astype(str).map(fmap)
                            df['adj_factor'] = df['adj_factor'].ffill().bfill()
                            base_factor = (
                                float(factors['adj_factor'].iloc[-1])
                                if adjust == 'qfq'
                                else float(factors['adj_factor'].iloc[0])
                            )
                            if base_factor:
                                for col in ['open', 'high', 'low', 'close']:
                                    df[col] = df[col] * df['adj_factor'] / base_factor
                except Exception as e:
                    print(f"[K线重试失败] {ts_code}: {e}")

            if df is None or df.empty:
                # 请求无数据时，如果有缓存则返回过期缓存（降级）；但只有该缓存覆盖到本次截止日时才算有效，
                # 否则会把「上一个训练日的旧数据」当成当日数据（列表上表现为「数据未覆盖到基准日」）。
                if isinstance(cached, list) and cached:
                    degraded = _slice_from_cache(cached)
                    if degraded and _covers_end(degraded):
                        print(f"[K线请求无数据，返回过期缓存] {secid} {period}")
                        return degraded
                    print(
                        f"[K线请求无数据，且缓存未覆盖 {end_date_fmt}] {secid} {period} "
                        f"缓存区间={cached[0].get('date')}~{cached[-1].get('date')}"
                    )
                    return {"error": f"No data available (上游无数据，本地缓存未覆盖 {end_date_fmt})"}
                return {"error": "No data available"}

            # Tushare 默认返回降序（最新日期在前），需转为升序（最早日期在前）
            df = df.sort_values('trade_date', ascending=True).reset_index(drop=True)

            # 补充换手率：merge daily_basic
            try:
                basic_df = pro.daily_basic(ts_code=ts_code, start_date=start_date, end_date=end_date_fmt)
                if basic_df is not None and not basic_df.empty:
                    basic_df = basic_df.sort_values('trade_date', ascending=True)
                    df = df.merge(basic_df[['trade_date', 'turnover_rate']], on='trade_date', how='left')
            except Exception as e:
                print(f"[daily_basic 失败] {ts_code}: {e}")

            klines = []
            for _, row in df.iterrows():
                date_val = row.get('trade_date', row.get('date', ''))
                date_str = _standardize_date(date_val)
                # Tushare amount 单位：千元 → 转为元（×1000）
                amount_yuan = _to_float(row.get('amount', 0)) * 1000
                klines.append({
                    "date": date_str,
                    "kp": _to_float(row.get('open', 0)),
                    "sp": _to_float(row.get('close', 0)),
                    "zg": _to_float(row.get('high', 0)),
                    "zd": _to_float(row.get('low', 0)),
                    "cjl": _to_int(row.get('vol', 0)),
                    "cje": round(amount_yuan, 2),
                    "zdf": _to_float(row.get('pct_chg', 0)),
                    "zde": _to_float(row.get('change', 0)),
                    "hsl": _to_float(row.get("turnover_rate", 0)),
                })

            # 合并新旧数据（扩大本地覆盖范围）
            merged = TushareAPI._merge_klines(cached if isinstance(cached, list) else [], klines)
            if merged:
                if kind == 'stock':
                    # 只落增量：daily.db 热表 upsert + daily_parquet 归档合并，读取时自动合并为全量
                    _db_write_kline('stock', ts_code, period, adjust, klines)
                    _db_log_update("kline", f"{ts_code} {period} {adjust}", "fetch_ok", len(klines))
                else:
                    write_cache(cache_key, merged)
                print(f"[K线缓存更新] {secid} {period} 合并后 {len(merged)} 条 ({merged[0].get('date')} ~ {merged[-1].get('date')})")

            # 从合并后的数据中按 limit/end_date 裁剪返回
            sliced = _slice_from_cache(merged if merged else klines)
            if sliced:
                return sliced
            # 裁剪后为空：把原因返回给上层，不能返回空数组
            print(f"[K线裁剪后为空] {secid} {period} end_date={end_date_fmt} 合并后 {len(merged)} 条")
            return {"error": f"No data available (接口返回区间内无 {end_date_fmt} 之前的数据)"}
        except Exception as e:
            # 请求失败时，如果有缓存则返回过期缓存（降级）；同样要求覆盖到本次截止日，避免拿旧数据冒充当日
            if isinstance(cached, list) and cached:
                degraded = _slice_from_cache(cached)
                if degraded and _covers_end(degraded):
                    print(f"[K线请求失败，返回过期缓存] {secid} {period}: {e}")
                    return degraded
                print(f"[K线请求失败，且缓存未覆盖 {end_date_fmt}] {secid} {period}: {e}")
                return {"error": f"{e} (本地缓存未覆盖 {end_date_fmt})"}
            return {"error": str(e)}

    @staticmethod
    def _merge_klines(old: List[Dict[str, Any]], new: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """合并新旧 K 线数据，按日期去重，升序排列"""
        if not old:
            return new
        if not new:
            return old
        date_map: Dict[str, Dict[str, Any]] = {}
        for k in old:
            d = k.get('date', '')
            if d:
                date_map[d] = k
        for k in new:
            d = k.get('date', '')
            if d:
                date_map[d] = k
        sorted_dates = sorted(date_map.keys())
        return [date_map[d] for d in sorted_dates]

    @staticmethod
    def get_kline_data_batch(secids: List[str], period: str = "daily", adjust: str = "qfq", limit: int = 0, end_date: Optional[str] = None) -> Dict[str, Any]:
        """批量获取K线，使用线程池并发，减少单只串行等待"""
        from concurrent.futures import ThreadPoolExecutor, as_completed
        import time
        
        results = {}
        t0 = time.time()
        
        def fetch_one(secid: str) -> tuple:
            return secid, TushareAPI.get_kline_data(secid, period, adjust, limit, end_date)
        
        # 并发数设为8，避免Tushare限流
        with ThreadPoolExecutor(max_workers=8) as executor:
            future_map = {executor.submit(fetch_one, sid): sid for sid in secids}
            for future in as_completed(future_map):
                sid, data = future.result()
                results[sid] = data
        
        print(f"[PerfPython] batch {len(secids)}只: {(time.time()-t0)*1000:.1f}ms")
        return results
    
    @staticmethod
    def _try_fetch_index_kline(pro, ts_code: str, period: str, start_date: str, end_date_fmt: str):
        """尝试用指定 ts_code 获取指数K线，返回 (df, None) 或 (None, error_dict)"""
        try:
            if period == 'daily':
                df = pro.index_daily(ts_code=ts_code, start_date=start_date, end_date=end_date_fmt)
            elif period == 'weekly':
                df = pro.index_weekly(ts_code=ts_code, start_date=start_date, end_date=end_date_fmt)
            elif period == 'monthly':
                df = pro.index_monthly(ts_code=ts_code, start_date=start_date, end_date=end_date_fmt)
            else:
                df = pro.index_daily(ts_code=ts_code, start_date=start_date, end_date=end_date_fmt)
            if df is not None and not df.empty:
                return df, None
            return None, None
        except Exception as e:
            return None, {"error": str(e)}

    @staticmethod
    def _get_index_kline(secid: str, period: str = "daily", limit: int = 0, end_date: Optional[str] = None) -> List[Dict[str, Any]]:
        """获取指数K线数据（index_daily/weekly/monthly）

        对于 market==1 且 code 以 000 或 9 开头的指数代码，
        无法从代码本身区分是上证指数(.SH)还是中证指数(.CSI)，
        因此先尝试 .CSI（中证指数），失败则 fallback 到 .SH（上证指数）。
        """
        try:
            ts_code = convert_secid_to_ts_code(secid)
            end_date_std = _standardize_date(end_date) if end_date else ''
            end_date_fmt = end_date_std.replace('-', '') if end_date_std else _now()

            end_dt = datetime.strptime(end_date_fmt, "%Y%m%d")
            if limit > 0:
                if period == 'daily':
                    days_needed = limit * 2 + 60
                    start_date = (end_dt - timedelta(days=days_needed)).strftime("%Y%m%d")
                elif period == 'weekly':
                    weeks_needed = limit * 2 + 10
                    start_date = (end_dt - timedelta(days=weeks_needed * 7)).strftime("%Y%m%d")
                elif period == 'monthly':
                    months_needed = limit * 2 + 6
                    start_date = (end_dt - timedelta(days=months_needed * 30)).strftime("%Y%m%d")
                else:
                    start_date = (end_dt - timedelta(days=limit * 2 + 60)).strftime("%Y%m%d")
            else:
                start_date = (end_dt - timedelta(days=365 * 3)).strftime("%Y%m%d")

            pro = get_pro()

            # 对于 market==1 的 000xxx/9xxxxx 指数，无法区分上证(.SH)还是中证(.CSI)
            # 先尝试 .CSI（中证指数），失败再 fallback 到 .SH
            df = None
            last_error = None
            if "." in secid:
                mk, code = secid.split(".")
                if mk == "1" and len(code) == 6 and code.isdigit() and (code.startswith("000") or code.startswith("9")):
                    csi_code = f"{code}.CSI"
                    df, err = TushareAPI._try_fetch_index_kline(pro, csi_code, period, start_date, end_date_fmt)
                    if df is not None:
                        print(f"[_get_index_kline] 使用 .CSI 成功: {csi_code}")
                    elif err:
                        print(f"[_get_index_kline] .CSI 失败 ({err.get('error')}), 尝试 .SH: {csi_code}")
                        last_error = err
                    else:
                        print(f"[_get_index_kline] .CSI 返回空, 尝试 .SH: {csi_code}")
                    if df is None:
                        # fallback 到 .SH
                        df, err2 = TushareAPI._try_fetch_index_kline(pro, ts_code, period, start_date, end_date_fmt)
                        if err2:
                            last_error = err2

            # 非 fallback 场景：直接使用 ts_code
            if df is None and last_error is None:
                df, last_error = TushareAPI._try_fetch_index_kline(pro, ts_code, period, start_date, end_date_fmt)

            if df is None or df.empty:
                return last_error or {"error": "No data available"}

            df = df.sort_values('trade_date', ascending=True).reset_index(drop=True)

            klines = []
            for _, row in df.iterrows():
                date_val = row.get('trade_date', '')
                date_str = _standardize_date(date_val)
                # index_daily amount 单位也是千元 → 转为元
                amount_yuan = _to_float(row.get('amount', 0)) * 1000
                klines.append({
                    "date": date_str,
                    "kp": _to_float(row.get('open', 0)),
                    "sp": _to_float(row.get('close', 0)),
                    "zg": _to_float(row.get('high', 0)),
                    "zd": _to_float(row.get('low', 0)),
                    "cjl": _to_int(row.get('vol', 0)),
                    "cje": round(amount_yuan, 2),
                    "zdf": _to_float(row.get('pct_chg', 0)),
                    "zde": _to_float(row.get('change', 0)),
                    "hsl": 0,  # 指数没有换手率
                })

            if limit > 0 and len(klines) > limit:
                klines = klines[-limit:]

            return klines
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def _get_board_kline(secid: str, period: str = "daily", end_date: Optional[str] = None) -> List[Dict[str, Any]]:
        """获取东财板块K线（dc_daily，6000积分）

        end_date：数据截止日（YYYYMMDD / YYYY-MM-DD）。不传则按「当前数据截止日」`_now()` 取。

        注意：训练模式回看历史窗口时必须传 end_date。dc_daily 只按 [target-2年, target] 查询，
        若终点始终用「今天」，取回的就是最近两年，再按训练日裁剪会得到空数组
        （表现为板块维度在整段训练窗口里都缺失）。

        缓存策略：参照 get_kline_data，缓存 key 与 trade_date 无关，
        按「是否覆盖 [target-2年, target] 所需区间」判断缓存有效性，新数据与缓存合并保留更长区间。
        """
        try:
            code = convert_secid_to_pure_code(secid)
            pro = get_pro()
            target_dt = _parse_date_str(str(end_date).replace('-', '')) if end_date else None
            if target_dt is None:
                target_dt = _now_date()
            today = target_dt.strftime('%Y-%m-%d')
            target_str = target_dt.strftime('%Y%m%d')
            # 用 trade_cal 获取「目标日或之前最近的交易日」，避免非交易日导致 dc_daily 返回空
            trade_date = target_str
            try:
                cal_df = pro.trade_cal(exchange='SSE', start_date=(target_dt - timedelta(days=30)).strftime('%Y%m%d'), end_date=target_str, is_open='1')
                if cal_df is not None and not cal_df.empty:
                    # trade_cal 默认返回降序，取最大值即目标日之前最近的交易日
                    trade_date = str(cal_df['cal_date'].max())
            except Exception:
                pass
            start_date = (target_dt - timedelta(days=730)).strftime("%Y%m%d")

            # dc_daily 需要 BKxxxx.DC 格式
            ts_code = f"{code}.DC" if not code.endswith(".DC") else code

            # 缓存 key 与 trade_date 无关，但有效性必须按区间校验：
            # 训练模式会回看更早的日期，如果缓存里只有近期数据却判定为「命中」，
            # 调用方按 end_date 截断后会得到空数组（表现为「板块K线数据不足」）。
            cache_key = f"board_kline_{ts_code}_{period}"
            expected_last_str = trade_date
            expected_last = _parse_date_str(expected_last_str)
            # 需要覆盖的历史长度：至少能支撑评分用的近 20 日均线（留足缓冲）
            need_start = _parse_date_str((target_dt - timedelta(days=120)).strftime('%Y%m%d'))

            # ---- 「板块在目标日还不存在」的负缓存 ----
            # 板块（BKxxxx.DC）的 dc_daily 数据有明确起点（板块成立 / 首条行情）。训练模式回看更早的
            # 交易日时（如 2024 年的训练日），无论重拉多少次都拿不到更早的数据，表现为每次调用都
            # 打印「板块K线缓存范围不足 ... 重新拉取」并白打一次接口。这里记住「已探测过的起点 +
            # 该板块已知最早行情日」，当需求起点更早且已被探测覆盖时，直接判定该板块当时不存在。
            probe_key = f"board_kline_probe_{ts_code}_{period}"
            probe = read_cache(probe_key, max_age_hours=168 * 12)  # 最长缓存 12 周
            if not isinstance(probe, dict):
                probe = {}
            known_earliest = _parse_date_str(str(probe.get('earliest', '') or ''))
            probed_start = _parse_date_str(str(probe.get('probed_start', '') or ''))
            board_absent_at_target = bool(
                known_earliest is not None
                and need_start is not None
                and known_earliest > need_start
                and (probed_start is None or probed_start <= need_start)
            )

            cached_df = read_cache(cache_key, max_age_hours=168 * 4)  # 最长缓存 4 周
            cache_valid = False
            if cached_df is not None and isinstance(cached_df, pd.DataFrame) and not cached_df.empty:
                cache_max_date_str = str(cached_df['trade_date'].max())
                cache_min_date_str = str(cached_df['trade_date'].min())
                cache_max_date = _parse_date_str(cache_max_date_str)
                cache_min_date = _parse_date_str(cache_min_date_str)
                if cache_max_date is not None and expected_last is not None:
                    covers_end = cache_max_date >= expected_last
                    # 起点缺口「不可能补齐」时按已覆盖处理，不再为它重拉
                    covers_start = board_absent_at_target or (
                        cache_min_date is not None and (need_start is None or cache_min_date <= need_start)
                    )
                    if covers_end and covers_start:
                        cache_valid = True
                        if board_absent_at_target:
                            print(
                                f"[板块K线] {ts_code} 已知最早行情={probe.get('earliest')}，"
                                f"需求起点={need_start} 更早（板块在目标日尚未成立），跳过重拉"
                            )
                        else:
                            print(f"[板块K线缓存命中] {ts_code} 缓存区间={cache_min_date_str}~{cache_max_date_str} 覆盖需求={expected_last_str}")
                    elif not covers_end:
                        print(f"[板块K线缓存过期] {ts_code} 缓存最新={cache_max_date_str} < 需求={expected_last_str}，重新拉取")
                    else:
                        print(f"[板块K线缓存范围不足] {ts_code} 缓存最早={cache_min_date_str} 晚于需求={need_start}，重新拉取")

            # 缓存可能是「多段拼接」的（每次各取 [target-2年, target]，不同时点取到的时间段并不连续）。
            # 只比较 min/max 会把有洞的缓存判成命中，裁剪后就只剩残缺的一段（表现为某些交易日板块维度缺失），
            # 因此还要检查「目标日附近」是否真的有K线；没有就重新拉取并把缺口合并进来。
            # 注：已知「板块在目标日尚未成立」时跳过该检查 —— 那时附近本来就不可能有K线，
            # 再判成「有洞」会退化成每次都重拉。
            if cache_valid and expected_last is not None and not board_absent_at_target:
                window_from = _parse_date_str((target_dt - timedelta(days=45)).strftime('%Y%m%d'))
                try:
                    hit_in_window = 0
                    for d in cached_df['trade_date'].astype(str).tolist():
                        dt = _parse_date_str(d)
                        if dt is not None and (window_from is None or dt >= window_from) and dt <= expected_last:
                            hit_in_window += 1
                    if hit_in_window == 0:
                        print(
                            f"[板块K线缓存有洞] {ts_code} 缓存 {cache_min_date_str}~{cache_max_date_str} "
                            f"未覆盖目标日附近（{window_from}~{expected_last_str}），重新拉取"
                        )
                        cache_valid = False
                except Exception:
                    pass

            if cache_valid:
                df = cached_df
            else:
                # 缓存无效，按目标窗口重新拉取（终点用目标交易日，而不是「今天」）
                df = safe_api_call(pro.dc_daily, ts_code=ts_code, start_date=start_date, end_date=trade_date)
                if isinstance(df, pd.DataFrame) and not df.empty:
                    # 与已有缓存合并（保留更长区间），避免训练模式回看时把近期缓存覆盖掉
                    if isinstance(cached_df, pd.DataFrame) and not cached_df.empty:
                        df = pd.concat([cached_df, df], ignore_index=True)
                        df = df.drop_duplicates(subset=['trade_date'], keep='last').sort_values('trade_date', ascending=True).reset_index(drop=True)
                    write_cache(cache_key, df)

            debug_info = {
                "ts_code": ts_code,
                "start_date": start_date,
                "end_date": today,
                "query_type": "range",
                "df_type": type(df).__name__,
                "expected_last": expected_last_str,
                "cache_hit": cache_valid,
            }
            if isinstance(df, pd.DataFrame):
                debug_info["df_shape"] = df.shape
                if not df.empty:
                    debug_info["date_range"] = [str(df['trade_date'].min()), str(df['trade_date'].max())]

            # 如果 range 查询返回空，尝试逐日查询目标日附近的最近5个交易日
            if df is None or (isinstance(df, pd.DataFrame) and df.empty):
                debug_info["range_empty"] = True
                range_dfs = []
                try:
                    cal_df = pro.trade_cal(exchange='SSE', start_date=(target_dt - timedelta(days=10)).strftime('%Y%m%d'), end_date=target_str, is_open='1')
                    if cal_df is not None and not cal_df.empty:
                        # trade_cal 默认返回降序，sorted 升序后取 [-5:] 才是最近5天
                        recent_dates = sorted(cal_df['cal_date'].astype(str).tolist())[-5:]
                        for td in recent_dates:
                            day_df = safe_api_call(pro.dc_daily, ts_code=ts_code, trade_date=td)
                            if isinstance(day_df, pd.DataFrame) and not day_df.empty:
                                range_dfs.append(day_df)
                        if range_dfs:
                            df = pd.concat(range_dfs, ignore_index=True)
                            debug_info["query_type"] = "daily_concat"
                            debug_info["concat_dates"] = recent_dates
                            debug_info["df_shape"] = df.shape
                            write_cache(cache_key, df)
                except Exception as e:
                    debug_info["daily_query_error"] = str(e)

            # 记录「该板块已知最早行情」+「本次探测到的起点」：下次回看同样（或更早）的历史时，
            # 可直接判定「板块当时尚未成立」并跳过重拉（见上面的负缓存说明）。
            # 只在接口正常返回（df 是 DataFrame，哪怕为空）时记录：接口异常/超时不能被当成
            # 「板块没有更早的数据」，否则会错误地长期跳过重拉。
            if isinstance(df, pd.DataFrame):
                try:
                    probe_min = ''
                    if not df.empty:
                        probe_min = str(df['trade_date'].min())
                    elif isinstance(cached_df, pd.DataFrame) and not cached_df.empty:
                        # 区间查询为空（该板块在探测区间内没有任何行情）：用缓存里的最早行情作为下界
                        probe_min = str(cached_df['trade_date'].min())
                    prev_earliest = str(probe.get('earliest', '') or '')
                    prev_probed = str(probe.get('probed_start', '') or '')
                    merged_earliest = min([x for x in (prev_earliest, probe_min) if x]) if (prev_earliest or probe_min) else ''
                    merged_probed = min([x for x in (prev_probed, start_date) if x]) if (prev_probed or start_date) else ''
                    if merged_earliest != prev_earliest or merged_probed != prev_probed:
                        write_cache(probe_key, {'earliest': merged_earliest, 'probed_start': merged_probed})
                except Exception:
                    pass

            if isinstance(df, dict) and df.get("error"):
                return {"error": df.get("error"), "debug": debug_info}
            if df is None or (isinstance(df, pd.DataFrame) and df.empty):
                return {"error": "No data available", "debug": debug_info}

            # 按日期升序排列
            df = df.sort_values('trade_date', ascending=True).reset_index(drop=True)

            # 补充换手率：merge daily_basic（板块代码可能不支持，忽略错误）
            try:
                basic_df = pro.daily_basic(ts_code=ts_code, start_date=start_date, end_date=trade_date)
                if basic_df is not None and not basic_df.empty:
                    df = df.merge(basic_df[['trade_date', 'turnover_rate']], on='trade_date', how='left')
            except Exception as e:
                print(f"[daily_basic 失败] {ts_code}: {e}")

            klines = []
            for _, row in df.iterrows():
                date_str = _standardize_date(row.get('trade_date', ''))
                klines.append({
                    "date": date_str,
                    "kp": _to_float(row.get('open', 0)),
                    "sp": _to_float(row.get('close', 0)),
                    "zg": _to_float(row.get('high', 0)),
                    "zd": _to_float(row.get('low', 0)),
                    "cjl": _to_int(row.get('vol', 0)),
                    "cje": round(_to_float(row.get('amount', 0)), 2),
                    "zdf": _to_float(row.get('pct_change', 0)),
                    "zde": _to_float(row.get('change', 0)),
                    "hsl": _to_float(row.get('turnover_rate', 0)),
                })
            print(f"[_get_board_kline debug] {debug_info}")
            return klines
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 分时走势（腾讯财经）------------------

    @staticmethod
    def _get_trend_from_tencent_minute(secid: str) -> List[Dict[str, Any]]:
        """
        从腾讯财经获取指数（个股亦可）分时数据 —— 替代原东财 push2his 接口。

        接口: https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=sh000001
        返回 data.<symbol>.data.data 为分钟字符串数组，每行形如:
            "HHMM 现价 累计成交量(手) 累计成交额(元)"
        对累计值做差分得到每分钟成交量，字段口径与个股分时保持一致。

        注意：腾讯不支持部分中证/国证指数代码（如 931068、930606），此时会返回空数据，
        调用方按「无分时」处理。
        """
        if requests is None:
            return {"error": "requests 未安装"}
        try:
            symbol = convert_secid_to_tx_symbol(secid)
            url = "https://web.ifzq.gtimg.cn/appstock/app/minute/query"
            resp = requests.get(
                url,
                params={"code": symbol},
                timeout=10,
                headers={"User-Agent": "Mozilla/5.0", "Referer": "https://gu.qq.com/"},
            )
            resp.encoding = "utf-8"
            node = ((resp.json().get("data") or {}).get(symbol)) or {}
            minute = node.get("data") or {}
            rows = minute.get("data") or []
            date_str = str(minute.get("date") or "")
            if len(date_str) == 8 and date_str.isdigit():
                day = f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:8]}"
            else:
                day = datetime.now().strftime("%Y-%m-%d")

            trends = []
            prev_cum_vol = 0
            prev_close = None
            for row in rows:
                parts = str(row).split()
                if len(parts) < 2 or len(parts[0]) < 4:
                    continue
                current = _to_float(parts[1])
                if current <= 0:
                    continue
                cum_vol = _to_int(parts[2]) if len(parts) > 2 else 0
                minute_vol = cum_vol - prev_cum_vol
                if minute_vol < 0:
                    minute_vol = 0
                prev_cum_vol = cum_vol
                # 均价：累计成交额 / (累计成交量×100)，与个股分时口径一致
                average = (cum_vol and _to_float(parts[3]) / (cum_vol * 100)) or current
                last = prev_close if prev_close is not None else current
                hhmm = parts[0]
                trends.append({
                    "datetime": f"{day} {hhmm[:2]}:{hhmm[2:4]}",
                    "current": current,
                    "last": last,
                    "vol": minute_vol,
                    "average": round(average, 2),
                    "up": 1 if current >= last else -1,
                })
                prev_close = current
            if not trends:
                return {"error": "No trend data available"}
            return _fold_auction_bar(trends)
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def _get_trend_from_eastmoney(secid: str) -> List[Dict[str, Any]]:
        """从东方财富获取指数/板块分时数据

        腾讯个股分时接口不支持板块（如 90.BK0428），东财 trends2 支持，
        返回格式与 _get_trend_from_tencent_minute 一致（datetime/current/last/vol/average/up）。
        """
        if requests is None:
            return {"error": "requests 未安装"}
        try:
            url = "http://push2his.eastmoney.com/api/qt/stock/trends2/get"
            params = {
                "secid": secid,
                "fields1": "f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13",
                "fields2": "f51,f52,f53,f54,f55,f56,f57,f58",
                "ndays": 1,
                "iscr": 0,
                "iscca": 0,
                "_": int(datetime.now().timestamp() * 1000),
            }
            resp = requests.get(url, params=params, timeout=10)
            resp.encoding = "utf-8"
            data = resp.json()
            if not data.get("data") or not data["data"].get("trends"):
                return {"error": "No trend data available"}

            trends = []
            for item in data["data"]["trends"]:
                parts = str(item).split(",")
                if len(parts) < 8:
                    continue
                current = _to_float(parts[2])
                if current <= 0:
                    continue
                last = _to_float(parts[1])
                trends.append({
                    "datetime": parts[0],
                    "current": current,
                    "last": last,
                    "vol": _to_int(parts[5]),
                    "average": _to_float(parts[7]),
                    "up": 1 if current >= last else -1,
                })
            return trends
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_stock_trend(secid: str) -> List[Dict[str, Any]]:
        """
        获取分时走势数据 - 使用腾讯财经数据源
        
        腾讯接口返回分笔成交数据，需按分钟聚合成与东财一致的分钟数据
        指数/板块代码（market==2 或 is_index_code 为 True）走腾讯分钟接口
        （原先的 push2his.eastmoney.com 已替换，见 _get_trend_from_tencent_minute）

        本地存储：个股分钟线归档至 minute_parquet/date=YYYY-MM-DD/{code}.parquet，
        并写入 daily.db/minute_kline 热表。当日收盘后再次请求会直接命中本地数据。
        """
        code = convert_secid_to_pure_code(secid)
        is_stock = not is_board_code(secid) and not is_index_code(secid)
        today = datetime.now().strftime('%Y-%m-%d')
        now_dt = datetime.now()

        # 1. 非交易时段（当日行情已走完）优先命中本地分钟库，避免重复请求
        # 完整性校验：盘中写入的半截分时（如只到 13:47）不能当完整日用，
        # 否则分时合成的当日K成交量/额会明显偏小；不完整时继续往下走实时接口补全。
        if is_stock and (now_dt.hour, now_dt.minute) >= (15, 5):
            try:
                saved = _db_read_minute(code, today)
                if saved and str(saved[-1].get("datetime", ""))[-5:] >= "15:00":
                    _db_log_update("minute", f"{code} {today}", "hit", len(saved))
                    return saved
            except Exception:
                pass

        # 板块（东财概念/行业，如 90.BK0428）：腾讯个股分时接口不支持，走东财 trends2
        # （板块K线由 dc_daily 提供、收盘后才有当日，盘中要靠这条分时补出「当日K线」）
        if is_board_code(secid):
            return TushareAPI._get_trend_from_eastmoney(secid)

        # 指数（上证指数 / 深证成指 / 创业板指、东财指数、中证/国证指数）：
        # 走腾讯分钟接口，不依赖 akshare，因此放在下面的 ak 检查之前
        if is_index_code(secid):
            return TushareAPI._get_trend_from_tencent_minute(secid)

        if ak is None:
            return {"error": "akshare 未安装，无法获取分时数据"}
        try:
            # 指数/板块代码，腾讯个股分笔接口不支持，改用腾讯分钟分时接口
            # market==2：东财概念指数/板块
            # market==1 + 指数代码：沪市/中证指数（如 1.000001 上证指数、1.000949 中证农业等）
            if "." in secid:
                mk = secid.split(".")[0]
                if mk == "2" or is_index_code(secid):
                    return TushareAPI._get_trend_from_tencent_minute(secid)

            symbol = convert_secid_to_tx_symbol(secid)

            # 个股优先走腾讯分钟接口：单只 1 次请求
            # （分笔接口要逐页把全天分笔拉完，实测 1.5s+/只；分钟接口 ~0.07s，数据同源）
            fast = TushareAPI._get_trend_from_tencent_minute(secid)
            if isinstance(fast, list) and fast:
                if is_stock:
                    TushareAPI._persist_trend(code, today, fast)
                return fast

            # 兜底：腾讯分笔按分钟聚合（分钟接口不可用 / 停牌时）
            df = ak.stock_zh_a_tick_tx_js(symbol=symbol)
            
            if df.empty:
                return {"error": "No trend data available"}
            
            today = datetime.now().strftime('%Y-%m-%d')
            
            # 按分钟聚合分笔数据
            minute_map = {}  # key: "HH:MM", value: {"prices": [], "vols": [], "last_price": 0}
            
            for _, row in df.iterrows():
                price = float(row.get("成交价格", 0) or 0)
                vol = int(row.get("成交量", 0) or 0)
                time_str = row.get("成交时间", "")
                
                if price <= 0 or vol <= 0:
                    continue
                
                # 提取分钟级时间 "HH:MM"
                minute_key = time_str[:5] if len(time_str) >= 5 else time_str
                
                if minute_key not in minute_map:
                    minute_map[minute_key] = {
                        "prices": [],
                        "vols": [],
                        "last_price": price,
                    }
                minute_map[minute_key]["prices"].append(price)
                minute_map[minute_key]["vols"].append(vol)
                minute_map[minute_key]["last_price"] = price
            
            # 按时间排序并生成分钟级趋势数据
            trends = []
            prev_minute_close = None
            total_money = 0
            total_vol = 0
            
            for minute_key in sorted(minute_map.keys()):
                data = minute_map[minute_key]
                prices = data["prices"]
                vols = data["vols"]
                current = data["last_price"]  # 该分钟最后一笔价格作为收盘价
                minute_vol = sum(vols)
                
                # 累计成交额和成交量，计算均价
                for p, v in zip(prices, vols):
                    total_money += p * v * 100
                total_vol += minute_vol
                average = total_money / (total_vol * 100) if total_vol > 0 else current
                
                # last: 上一分钟的收盘价
                last = prev_minute_close if prev_minute_close is not None else current
                up = 1 if current >= last else -1
                
                # datetime 格式与东财一致: "YYYY-MM-DD HH:MM"
                trends.append({
                    "datetime": f"{today} {minute_key}",
                    "current": current,
                    "last": last,
                    "vol": minute_vol,
                    "average": round(average, 2),
                    "up": up,
                })
                prev_minute_close = current

            # 统一集合竞价口径（09:25 并入 09:30），与腾讯分钟/东财/Tushare 一致
            trends = _fold_auction_bar(trends)

            # 落库：minute_parquet/date=YYYY-MM-DD/{code}.parquet + daily.db/minute_kline
            if is_stock and trends:
                TushareAPI._persist_trend(code, today, trends)
            return trends
        except Exception as e:
            try:
                # 指数代码走腾讯分钟分时接口（与个股同源）
                if "." in secid:
                    mk = secid.split(".")[0]
                    if mk == "2" or is_index_code(secid):
                        return TushareAPI._get_trend_from_tencent_minute(secid)
                # 个股：分笔接口异常时兜底用腾讯分钟分时（akshare 已移除 163 分笔接口）
                fallback = TushareAPI._get_trend_from_tencent_minute(secid)
                if is_stock and isinstance(fallback, list) and fallback:
                    TushareAPI._persist_trend(code, today, fallback)
                return fallback
            except:
                return {"error": str(e)}

    @staticmethod
    def get_stock_trend_batch(secids: List[str]) -> Dict[str, Any]:
        """批量获取分时数据（线程池并发，减少单只串行等待）

        常驻 python 服务是「一行一请求」串行处理的，逐只调用分时会退化成 N 次串行等待
        （一只 0.1~2s），因此批量入口统一走线程池。返回 {secid: [trend...] | {"error": ...}}。
        """
        from concurrent.futures import ThreadPoolExecutor, as_completed
        import time as _time

        results: Dict[str, Any] = {}
        if not secids:
            return results
        t0 = _time.time()

        # 分时是腾讯的 HTTP 请求，并发 8 足够快又不易触发限流
        with ThreadPoolExecutor(max_workers=8) as executor:
            future_map = {executor.submit(TushareAPI.get_stock_trend, sid): sid for sid in secids}
            for future in as_completed(future_map):
                sid = future_map[future]
                try:
                    results[sid] = future.result()
                except Exception as e:
                    results[sid] = {"error": str(e)}

        print(f"[PerfPython] trend batch {len(secids)}只: {(_time.time() - t0) * 1000:.1f}ms")
        return results

    @staticmethod
    def _persist_trend(code: str, trade_date: str, trends: List[Dict[str, Any]]) -> None:
        """把分钟分时数据写入本地分钟库（失败不影响主流程）"""
        try:
            rows = _db_write_minute(code, trade_date, trends)
            _db_log_update("minute", f"{code} {trade_date}", "fetch_ok", rows)
        except Exception:
            pass

    @staticmethod
    def _get_pre_close(secid: str, day: str) -> float:
        """取指定交易日的昨收价（不复权口径，与分钟线一致），取不到返回 0"""
        ts_code = convert_secid_to_ts_code(secid)
        day_norm = day.replace('-', '')
        # 1. tushare daily 的 pre_close 最准确（含除权除息日的参考价）
        try:
            pro = get_pro()
            df = safe_api_call(pro.daily, ts_code=ts_code, trade_date=day_norm)
            if isinstance(df, pd.DataFrame) and not df.empty:
                val = _to_float(df.iloc[0].get('pre_close'))
                if val > 0:
                    return val
        except Exception:
            pass
        # 2. 本地日K（不复权口径）取该日之前最后一根收盘价兜底
        try:
            rows = _db_read_kline('stock', ts_code, 'daily', '') or []
            prev = 0.0
            for rec in rows:
                d = str(rec.get('date', '')).replace('-', '')[:8]
                if d and d < day_norm:
                    prev = _to_float(rec.get('sp'))
            return prev
        except Exception:
            return 0.0

    @staticmethod
    def get_stock_trend_by_date(secid: str, trade_date: Optional[str] = None) -> List[Dict[str, Any]]:
        """获取「指定交易日」的历史分时（由 Tushare 1 分钟线合成）

        训练 / 回测模式下详情页要看训练日期当天的分时，原来的历史分时缓存源
        （opensourcecache.zealink.com/cache/dealday）已不可用，这里改用 tushare
        ``stk_mins(freq='1min')`` 合成，字段口径与 ``get_stock_trend`` 完全一致
        （datetime/current/last/vol/average/up），前端图表可直接使用。

        本地优先：命中 meta.db/api_cache(``trend_1min_v2_{code}_{day}``) 时不再请求上游
        （训练日反复切换不会重复取数）；取到后同时归档到 minute_kline / minute_parquet。

        口径：``vol`` 为「手」（与实时分时接口一致，分时图 tooltip 按「万手」展示），
        ``average`` 为当日累计成交均价（元）。

        价格口径：分钟线本身是不复权原始成交价，返回前统一按 ``qfq_price_scale`` 换算成
        与日K一致的前复权口径（缓存/分钟库仍存原始价，复权基准变化后不会失效）。

        参数:
            secid: 标的ID，如 "1.600519"
            trade_date: 交易日，YYYYMMDD 或 YYYY-MM-DD；不传时取数据截止日（训练日期）
        """
        day = _standardize_date(trade_date) if trade_date else _now('%Y-%m-%d')
        if not day or len(day) < 10:
            return {"error": "缺少交易日参数"}
        day = day[:10]
        if day > datetime.now().strftime('%Y-%m-%d'):
            return {"error": f"交易日 {day} 晚于当前日期"}
        if is_board_code(secid):
            return {"error": "板块暂无 1 分钟历史分时"}
        code = convert_secid_to_pure_code(secid)
        if not code:
            return {"error": "无效的标的代码"}

        today = datetime.now().strftime('%Y-%m-%d')
        # 分钟库按纯代码分区（minute_kline 主键 code+trade_date+trade_time），
        # 指数代码与个股会撞车（1.000001 上证指数 / 0.000001 平安银行），只有个股落库
        is_stock = not is_index_code(secid)
        ts_code = convert_secid_to_ts_code(secid)
        # 与日K对齐的复权系数：除权后回看除权前的交易日时 ≠ 1（如 10 转 5 ≈ 1.5）
        qfq_scale = qfq_price_scale(ts_code, day) if is_stock else 1.0

        # 1. 本地缓存（历史交易日的分钟数据不再变化，命中即复用）
        #
        # 键里带 v2：这个接口对外是「成交量=手 / 均价=元」的口径，而 minute_kline 里
        # 同时存在实时分时（手）和历史分时（旧版按股）两种行，直接读库会拿到 100 倍偏差的量；
        # 这里用独立版本化缓存保存归一化后的结果，不会与库里的旧行混淆。
        #
        # 缓存存的是「原始价」，复权系数每次读取时现算：后续再发生除权、复权基准变化时，
        # 照样能换算成当时正确的前复权价，不用重新请求上游。
        cache_key = f"trend_1min_v2_{code}_{day.replace('-', '')}"
        if is_stock and day < today:
            try:
                cached = read_cache(cache_key, max_age_hours=24 * 365 * 10)
                if isinstance(cached, list) and cached:
                    _db_log_update("minute", f"{code} {day}", "hit", len(cached))
                    return _scale_trends_to_qfq(cached, qfq_scale)
            except Exception:
                pass

        # 2. 请求 tushare 1 分钟线（需要分钟线权限）
        try:
            pro = get_pro()
        except Exception as e:
            return {"error": str(e)}
        df = safe_api_call(
            pro.stk_mins,
            ts_code=ts_code,
            freq='1min',
            start_date=f"{day} 09:00:00",
            end_date=f"{day} 15:30:00",
        )
        if isinstance(df, dict) and df.get("error"):
            return df
        if df is None or getattr(df, "empty", True):
            return {"error": f"{day} 无 1 分钟数据"}

        try:
            df = df.sort_values("trade_time")
        except Exception:
            pass

        # 均价 = 累计成交额 / 累计成交量。成交额单位（元 / 千元）随接口版本可能有差异，
        # 用「成交额/成交量」与收盘价的比值中位数校准一次，避免均价线整体偏移 100 / 1000 倍
        ratio_samples = []
        for _, row in df.iterrows():
            v, p, a = _to_float(row.get("vol")), _to_float(row.get("close")), _to_float(row.get("amount"))
            if v > 0 and p > 0 and a > 0:
                ratio_samples.append((a / v) / p)
                if len(ratio_samples) >= 20:
                    break
        amount_scale = 1.0
        # 成交量口径：tushare 分钟线 vol 是「股」，而实时分时接口 / 分时图统一按「手」展示
        # （tooltip 按 vol/1e4 显示「万手」），这里默认 /100 换算成手；
        # 若比值≈100（说明 vol 已经是手）则不换算
        vol_div = 100
        if ratio_samples:
            median = sorted(ratio_samples)[len(ratio_samples) // 2]
            if median > 0:
                amount_scale = 10 ** round(math.log10(median))
                if round(math.log10(median)) == 2:
                    vol_div = 1

        pre_close = TushareAPI._get_pre_close(secid, day)
        trends: List[Dict[str, Any]] = []
        cum_vol = 0.0
        cum_amount = 0.0
        last = pre_close
        for _, row in df.iterrows():
            trade_time = str(row.get("trade_time") or "")
            hhmm = trade_time[11:16] if len(trade_time) >= 16 else trade_time[:5]
            # 只保留连续竞价时段（09:30-11:30 / 13:00-15:00），剔除集合竞价与盘后
            if not (("09:30" <= hhmm <= "11:30") or ("13:00" <= hhmm <= "15:00")):
                continue
            current = _to_float(row.get("close"))
            if current <= 0:
                continue
            raw_vol = max(_to_int(row.get("vol")), 0)
            amount = max(_to_float(row.get("amount")), 0) / amount_scale
            cum_vol += raw_vol
            cum_amount += amount
            # 均价 = 累计成交额 / 累计成交量（分时图上的黄线）
            average = round(cum_amount / cum_vol, 3) if cum_vol > 0 else current
            prev = last if last and last > 0 else current
            trends.append({
                "datetime": f"{day} {hhmm}",
                "current": current,
                "last": prev,
                "vol": int(raw_vol / vol_div),  # 手
                "average": average,
                "up": 1 if current >= prev else -1,
            })
            last = current

        if not trends:
            return {"error": f"{day} 无有效 1 分钟数据"}

        # 3. 落本地缓存 + 归档到分钟库（统一存「原始价 / 手」，与实时分时口径一致；
        #    复权换算只在返回时做，避免分钟库与缓存被某个时间点的复权基准固化住）
        if is_stock:
            try:
                write_cache(cache_key, trends)
            except Exception:
                pass
            TushareAPI._persist_trend(code, day, trends)
        # 4. 返回前换算成与日K一致的前复权口径
        return _scale_trends_to_qfq(trends, qfq_scale)

    @staticmethod
    def get_stock_trend_by_date_batch(secids: List[str], trade_date: Optional[str] = None) -> Dict[str, Any]:
        """批量取「指定交易日」的历史分时（Tushare 1 分钟线）

        训练模式「时间推进」每推进一分钟就要刷新整页股票的 K线形态，逐只 IPC 会被常驻进程
        串行处理（一页 20 只 → 十几秒），这里一次调用在 python 侧并发取数；
        单只仍走 ``get_stock_trend_by_date`` 的本地缓存，重复推进不会重复请求上游。

        返回: {secid: [分时记录, ...]}，取不到的直接不出现在结果里（前端保持原值）
        """
        if not secids:
            return {}
        day = _standardize_date(trade_date) if trade_date else _now('%Y-%m-%d')
        if not day or len(day) < 10:
            return {"error": "缺少交易日参数"}
        day = day[:10]

        def one(secid: str):
            try:
                return secid, TushareAPI.get_stock_trend_by_date(secid, day)
            except Exception as e:  # 单只失败不影响整批
                return secid, {"error": str(e)}

        from concurrent.futures import ThreadPoolExecutor

        result: Dict[str, Any] = {}
        with ThreadPoolExecutor(max_workers=4) as executor:
            for secid, trends in executor.map(one, list(secids)):
                if isinstance(trends, list) and trends:
                    result[secid] = trends
        return result


    @staticmethod
    def get_sector_boards(bk_type: str = "industry", data_source: str = "dc") -> List[Dict[str, Any]]:
        """获取板块列表

        data_source: dc-东财数据, ths-同花顺数据

        东财(dc_index) 返回字段：ts_code, name, idx_type, trade_date, open, close, high, low,
        pre_close, avg_price, change, pct_change, volume, amount, total_mv, float_mv,
        turnover_rate, up_num, down_num, flat_num

        同花顺(moneyflow_ind_ths/moneyflow_cnt_ths) 返回字段：
        trade_date, ts_code, name/industry, lead_stock, close_price, pct_change,
        company_num, net_buy_amount, net_sell_amount, net_amount(亿元)

        补充资金流向：
        - 东财：moneyflow_ind_dc（行业）/ moneyflow_con_dc（概念）
        - 同花顺：moneyflow_ind_ths（行业）/ moneyflow_cnt_ths（概念）
        返回今日主力净流入(main_in) 和 最近5日主力净流入(main_in_5d)

        注意：东财数据源按数据截止日期（训练模式下为训练日期）取 dc_index，
        同花顺数据源只有实时快照，训练模式下无法回溯历史。
        """
        try:
            pro = get_pro()
            today = _now()
            as_of = get_as_of_date()

            # 最近交易日（本地交易日历，命中即秒回）：上游「当日」数据还没生成时用它兜底
            try:
                expected_last = _get_expected_last_trade_date("daily")
            except Exception:
                expected_last = ""
            prev_day = (_now_date() - timedelta(days=1)).strftime("%Y%m%d")

            if data_source == "ths":
                # ========== 同花顺数据源 ==========
                # 行业板块用 moneyflow_ind_ths，概念板块用 moneyflow_cnt_ths
                api = pro.moneyflow_ind_ths if bk_type == "industry" else pro.moneyflow_cnt_ths

                # 当日数据还没发布（盘中/节假日/接口抖动）时 tushare 会直接报
                # 「指定数据不存在，请确认参数！」，导致整个板块列表打不开。
                # 这里按 [数据截止日 → 最近交易日 → 前一日] 逐级回退，尽量给出最近一版快照。
                candidate_days: List[str] = []
                for d in (today, expected_last, prev_day):
                    d = str(d or "").replace("-", "")[:8]
                    if d and d not in candidate_days:
                        candidate_days.append(d)

                df = None
                last_error = ""
                for d in candidate_days:
                    df = safe_api_call(api, trade_date=d)
                    if isinstance(df, dict) and df.get("error"):
                        last_error = str(df.get("error"))
                        print(f"[get_sector_boards] 同花顺 {d} 取数失败：{last_error}，尝试回退")
                        df = None
                        continue
                    if df is None or (isinstance(df, pd.DataFrame) and df.empty):
                        print(f"[get_sector_boards] 同花顺 {d} 返回空，尝试回退")
                        df = None
                        continue
                    if d != today:
                        print(f"[get_sector_boards] 同花顺 {today} 无数据，已回退到 {d}")
                    break

                if df is None:
                    # 必须带上 boards 字段：前端按 { to, arr } 消费，缺字段会直接抛错
                    return {"error": last_error or "No data", "boards": []}

                boards = []
                for _, row in df.iterrows():
                    ts_code = str(row.get("ts_code", ""))
                    # 同花顺板块代码格式如 885748.TI，去掉 .TI 后缀
                    code = ts_code.replace(".TI", "").replace(".ti", "") if ".TI" in ts_code or ".ti" in ts_code else ts_code
                    name = str(row.get("name", row.get("industry", "")))
                    # net_amount 单位为亿元，转换为元
                    net_amount = _to_float(row.get("net_amount", 0))
                    # 安全处理：如果数值绝对值小于 1e6 且不为 0，视为亿元需要转换
                    # 否则保持原值（元）
                    if abs(net_amount) > 0 and abs(net_amount) < 1e6:
                        net_amount = net_amount * 1e8

                    boards.append({
                        "code": code,
                        "name": name,
                        "zx": _to_float(row.get("close", row.get("close_price", 0))),
                        "zdd": 0,
                        "zdf": _to_float(row.get("pct_change", 0)),
                        "hsl": 0,
                        "zsz": 0,
                        "lt": 0,
                        "cje": 0,
                        "cjl": 0,
                        "szs": 0,
                        "xds": 0,
                        # 同花顺 moneyflow_*_ths 的 company_num 即板块成份股数量
                        "stock_count": _to_int(row.get("company_num", 0)),
                        "main_in": net_amount,
                        "main_in_5d": 0,
                        "source": "ths",
                    })
                return {
                    "boards": boards,
                    "count": len(boards),
                }

            # ========== 东财数据源（默认） ==========
            idx_type = "行业板块" if bk_type == "industry" else "概念板块"
            snapshot_fallback = False

            def _dc_empty(x) -> bool:
                return (
                    x is None
                    or (isinstance(x, dict) and bool(x.get("error")))
                    or (isinstance(x, pd.DataFrame) and x.empty)
                )

            def _fetch_dc(trade_date: Optional[str] = None):
                """dc_index 取数：先直连 REST（与网页数据工具同参数），失败再退回 SDK

                1) 直连 REST：只发文档里的参数，不带 SDK 附加的 ts_type_name
                2) SDK：直连不可用（无 requests / 内网代理差异）时兜底；
                   注意 cached_api_call 内部不 catch 异常，这里统一收口成 error dict
                """
                http_params: Dict[str, Any] = {"idx_type": idx_type}
                if trade_date:
                    http_params["trade_date"] = trade_date
                try:
                    df_http = cached_api_call(
                        "dc_index_http",
                        24 * 365 * 10 if trade_date else 24,
                        lambda **kw: _tushare_http_df("dc_index", kw),
                        **http_params,
                    )
                except Exception as e:
                    df_http = {"error": str(e)}
                if not _dc_empty(df_http):
                    return df_http
                if isinstance(df_http, dict) and df_http.get("error"):
                    print(f"[get_sector_boards] dc_index 直连 REST 失败：{df_http.get('error')}，改走 SDK")

                try:
                    if trade_date:
                        sdk_df = cached_api_call("dc_index", 24 * 365 * 10, pro.dc_index,
                                                 idx_type=idx_type, trade_date=trade_date)
                    else:
                        sdk_df = cached_api_call("dc_index", 24, pro.dc_index, idx_type=idx_type)
                except Exception as e:
                    sdk_df = {"error": str(e)}
                if (
                    isinstance(sdk_df, dict) and sdk_df.get("error")
                    and isinstance(df_http, dict) and df_http.get("error")
                ):
                    # 两条链都失败时保留两个原因，方便判断是「参数/日期」还是「token/网络」
                    return {"error": f"直连: {df_http.get('error')} | SDK: {sdk_df.get('error')}"}
                return sdk_df

            if as_of and as_of < _real_today_str():
                # 训练模式：按训练日期取板块列表（dc_index 支持 trade_date）
                df = _fetch_dc(as_of)
                if isinstance(df, dict) and df.get("error"):
                    snapshot_fallback = True
                    print(f"[get_sector_boards] {as_of} 取板块失败（{df.get('error')}），降级为最新快照")
                    df = _fetch_dc()
                elif df is None or (isinstance(df, pd.DataFrame) and df.empty):
                    # 该日期无数据时降级为最新快照，并显式标记，避免静默混入未来数据
                    snapshot_fallback = True
                    print(f"[get_sector_boards] {as_of} 无板块数据，降级为最新快照")
                    df = _fetch_dc()
            else:
                df = _fetch_dc()

            # 快照默认按「今天」取，上游当日数据还没生成时会报「指定数据不存在，请确认参数！」，
            # 这里显式回退到最近交易日 / 前一交易日再试一次
            if _dc_empty(df):
                for d in (expected_last, prev_day):
                    d = str(d or "").replace("-", "")[:8]
                    if not d:
                        continue
                    print(f"[get_sector_boards] 东财板块快照无数据，回退到 {d} 重试")
                    df = _fetch_dc(d)
                    if not _dc_empty(df):
                        break

            if _dc_empty(df):
                # 兜底：不再猜具体日期，直接按区间查最近 30 天，取服务器实际有的最新一版。
                # 场景：本机日期比上游数据新（非交易日/当日数据未生成）时，逐日猜日期永远猜不中。
                window_start = (_now_date() - timedelta(days=30)).strftime("%Y%m%d")
                print(f"[get_sector_boards] 逐日回退均无数据，改用区间查询 {window_start}~{today} 兜底")
                range_params: Dict[str, Any] = {
                    "idx_type": idx_type,
                    "start_date": window_start,
                    "end_date": today,
                }
                try:
                    df = cached_api_call("dc_index_http", 6,
                                         lambda **kw: _tushare_http_df("dc_index", kw),
                                         **range_params)
                except Exception as e:
                    df = {"error": str(e)}
                if _dc_empty(df):
                    try:
                        df = cached_api_call("dc_index", 6, pro.dc_index, **range_params)
                    except Exception as e:
                        df = {"error": str(e)}
                if isinstance(df, pd.DataFrame) and not df.empty and "trade_date" in df.columns:
                    latest_day = str(df["trade_date"].astype(str).max())
                    df = df[df["trade_date"].astype(str) == latest_day]
                    print(f"[get_sector_boards] 区间查询兜底成功，使用 {latest_day} 的板块快照")

            if isinstance(df, dict) and df.get("error"):
                # 带上 boards 字段：前端按 { to, arr } 消费，缺字段会直接崩
                return {"error": str(df.get("error")), "boards": []}
            if df is None or (isinstance(df, pd.DataFrame) and df.empty):
                return {"error": "No data", "boards": []}

            # 去重：同一板块可能在接口返回中重复出现
            df = df.drop_duplicates(subset=['ts_code'], keep='first')

            # 获取资金流向数据（截止到数据截止日期）
            start_date = (_now_date() - timedelta(days=10)).strftime('%Y%m%d')

            # 行业板块用 moneyflow_ind_dc，概念板块用 moneyflow_con_dc
            if bk_type == "industry":
                flow_df = safe_api_call(pro.moneyflow_ind_dc, start_date=start_date, end_date=today)
            else:
                flow_df = safe_api_call(pro.moneyflow_con_dc, start_date=start_date, end_date=today)

            today_flow_map: Dict[str, float] = {}
            flow_5d_map: Dict[str, float] = {}

            if flow_df is not None and not (isinstance(flow_df, dict) and flow_df.get("error")) and not flow_df.empty:
                # 获取最近5个交易日的日期（降序）
                dates = sorted(flow_df['trade_date'].astype(str).unique(), reverse=True)[:5]
                for _, row in flow_df.iterrows():
                    ts_code = str(row.get("ts_code", ""))
                    date = str(row.get("trade_date", ""))
                    net_amount = _to_float(row.get("net_amount", 0))
                    if date == dates[0]:  # 最新日期（今日）
                        today_flow_map[ts_code] = net_amount
                    if date in dates:  # 最近5日累加
                        flow_5d_map[ts_code] = flow_5d_map.get(ts_code, 0) + net_amount

            boards = []
            for _, row in df.iterrows():
                ts_code = str(row.get("ts_code", ""))
                code = ts_code.replace(".DC", "") if ".DC" in ts_code else ts_code
                boards.append({
                    "code": code,
                    "name": str(row.get("name", "")),
                    "zx": _to_float(row.get("close", 0)),        # 收盘价作为最新价
                    "zdd": _to_float(row.get("change", 0)),       # 涨跌额
                    "zdf": _to_float(row.get("pct_change", 0)),     # 涨跌幅
                    "hsl": _to_float(row.get("turnover_rate", 0)), # 换手率
                    "zsz": _to_float(row.get("total_mv", 0)),     # 总市值
                    "lt": _to_float(row.get("float_mv", 0)),      # 流通市值
                    "cje": _to_float(row.get("amount", 0)),       # 成交额
                    "cjl": _to_int(row.get("volume", 0)),         # 成交量
                    "szs": _to_int(row.get("up_num", 0)),         # 上涨家数
                    "xds": _to_int(row.get("down_num", 0)),        # 下跌家数
                    # 成份股数量 = 上涨 + 下跌 + 平盘家数（dc_index 的三个家数字段）
                    "stock_count": (
                        _to_int(row.get("up_num", 0))
                        + _to_int(row.get("down_num", 0))
                        + _to_int(row.get("flat_num", 0))
                    ),
                    "main_in": today_flow_map.get(ts_code, 0),     # 今日主力净流入（元）
                    "main_in_5d": flow_5d_map.get(ts_code, 0),     # 5日主力净流入（元）
                    "source": "dc",
                })
            return {
                "boards": boards,
                "count": len(boards),
                "date": today,
                "snapshot_fallback": snapshot_fallback,
            }
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_boards_by_date(bk_type: str = "industry", date: Optional[str] = None) -> Dict[str, Any]:
        """获取特定交易日全板块数据

        Args:
            bk_type: 板块类型，"industry"(行业板块) 或 "concept"(概念板块)
            date: 交易日期(YYYYMMDD)，不传则默认最近交易日

        Returns:
            {
                "boards": [
                    {
                        "code": "BK0428",
                        "name": "电力行业",
                        "zx": 1234.56,      # 最新价（收盘价）
                        "zdf": 1.23,        # 涨跌幅%
                        "zdd": 15.0,        # 涨跌额
                        "hsl": 0.85,        # 换手率%
                        "szs": 45,          # 上涨家数
                        "xds": 12,          # 下跌家数
                        "cje": 1234567.8,   # 成交额
                        "cjl": 9876543,     # 成交量
                        "lt": 8900.5,       # 流通市值
                        "zsz": 12000.3,     # 总市值
                    }
                ],
                "count": 100,
                "date": "20240101"
            }
        """
        # 不传日期时默认数据截止日期（训练模式下为训练日期）
        target_date = (date or _now()).replace("-", "")
        cache_key = f"boards_by_date_{bk_type}_{target_date}"
        cached = read_cache(cache_key, max_age_hours=8760 * 10)  # 历史数据几乎不变，缓存10年

        # 检查缓存有效性
        if isinstance(cached, dict) and cached.get("boards"):
            cached_date = cached.get("date", "")
            if date:
                # 指定了历史日期，数据不变，直接返回缓存
                print(f"[板块缓存命中] {bk_type} date={target_date} (指定日期)")
                return cached
            else:
                # 未指定日期，检查缓存是否为最近交易日
                expected_last = _get_expected_last_trade_date("daily")
                if cached_date == expected_last.replace("-", ""):
                    print(f"[板块缓存命中] {bk_type} date={cached_date} (最新交易日)")
                    return cached
                print(f"[板块缓存过期] {bk_type} 缓存日期={cached_date} != 期望={expected_last.replace('-', '')}")

        try:
            pro = get_pro()
            idx_type = "行业板块" if bk_type == "industry" else "概念板块"

            # 1. 获取板块行情（dc_index 支持 trade_date 参数）
            df = dc_index_df(idx_type=idx_type, trade_date=target_date)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or (isinstance(df, pd.DataFrame) and df.empty):
                return {"error": f"No data available for date {target_date}"}

            # 去重
            df = df.drop_duplicates(subset=['ts_code'], keep='first')

            # 2. 获取资金流向数据作为补充
            start_date = (datetime.strptime(target_date, '%Y%m%d') - timedelta(days=10)).strftime('%Y%m%d')
            if bk_type == "industry":
                flow_df = safe_api_call(pro.moneyflow_ind_dc, start_date=start_date, end_date=target_date)
            else:
                flow_df = safe_api_call(pro.moneyflow_con_dc, start_date=start_date, end_date=target_date)

            today_flow_map: Dict[str, float] = {}
            flow_5d_map: Dict[str, float] = {}

            if flow_df is not None and not (isinstance(flow_df, dict) and flow_df.get("error")) and not flow_df.empty:
                dates = sorted(flow_df['trade_date'].astype(str).unique(), reverse=True)[:5]
                for _, row in flow_df.iterrows():
                    ts_code = str(row.get("ts_code", ""))
                    d = str(row.get("trade_date", ""))
                    net_amount = _to_float(row.get("net_amount", 0))
                    if d == dates[0]:
                        today_flow_map[ts_code] = net_amount
                    if d in dates:
                        flow_5d_map[ts_code] = flow_5d_map.get(ts_code, 0) + net_amount

            boards = []
            for _, row in df.iterrows():
                ts_code = str(row.get("ts_code", ""))
                code = ts_code.replace(".DC", "") if ".DC" in ts_code else ts_code
                boards.append({
                    "code": code,
                    "name": str(row.get("name", "")),
                    "zx": _to_float(row.get("close", 0)),
                    "zdd": _to_float(row.get("change", 0)),
                    "zdf": _to_float(row.get("pct_change", 0)),
                    "hsl": _to_float(row.get("turnover_rate", 0)),
                    "szs": _to_int(row.get("up_num", 0)),
                    "xds": _to_int(row.get("down_num", 0)),
                    "stock_count": (
                        _to_int(row.get("up_num", 0))
                        + _to_int(row.get("down_num", 0))
                        + _to_int(row.get("flat_num", 0))
                    ),
                    "cje": _to_float(row.get("amount", 0)),
                    "cjl": _to_int(row.get("volume", 0)),
                    "lt": _to_float(row.get("float_mv", 0)),
                    "zsz": _to_float(row.get("total_mv", 0)),
                    "main_in": today_flow_map.get(ts_code, 0),
                    "main_in_5d": flow_5d_map.get(ts_code, 0),
                    "source": "dc",
                })

            result = {
                "boards": boards,
                "count": len(boards),
                "date": target_date,
            }
            if isinstance(result, dict) and result.get("boards"):
                write_cache(cache_key, result)
            return result
        except Exception as e: 
            # 请求失败时，如果有缓存则返回过期缓存（降级）
            if isinstance(cached, dict) and cached.get("boards"):
                print(f"[板块请求失败，返回过期缓存] {bk_type} date={target_date}: {e}")
                return cached
            return {"error": str(e)}

    @staticmethod
    def get_board_detail(secid: str, date: Optional[str] = None) -> Dict[str, Any]:
        """获取单个板块详情（含指定交易日资金流入在全板块的排名 + 最近5日累计资金流入）

        Args:
            secid: 板块ID，如 "90.BK0428" 或 "90.885748"
            date: 指定交易日(YYYYMMDD)，默认今天

        Returns:
            兼容 GetBanKuaisFromTushare 的单条格式，增加 mainInRank / mainInTotal / mainIn / mainIn5d
        """
        try:
            code = convert_secid_to_pure_code(secid)
            is_dc = code.startswith("BK")
            data_source = "dc" if is_dc else "ths"
            # 不传日期时默认数据截止日期（训练模式下为训练日期）
            target_date = (date or _now()).replace("-", "")

            pro = get_pro()

            # ---------- 0. 获取最近10个交易日（含 target_date）----------
            trade_dates: List[str] = []
            try:
                cal_start = (datetime.strptime(target_date, '%Y%m%d') - timedelta(days=30)).strftime('%Y%m%d')
                cal_df = pro.trade_cal(exchange='SSE', start_date=cal_start, end_date=target_date, is_open='1')
                if cal_df is not None and not cal_df.empty:
                    trade_dates = sorted(cal_df['cal_date'].astype(str).tolist())[-10:]
            except Exception as e:
                print(f"[trade_cal 失败] {e}")

            # ---------- 1. 获取目标日期所有板块的资金流向（用于当日排名）----------
            all_boards: List[Dict[str, Any]] = []

            if data_source == "dc":
                # 东财：行业 + 概念
                flow_ind = safe_api_call(pro.moneyflow_ind_dc, trade_date=target_date)
                flow_con = safe_api_call(pro.moneyflow_con_dc, trade_date=target_date)

                if isinstance(flow_ind, pd.DataFrame) and not flow_ind.empty:
                    for _, row in flow_ind.iterrows():
                        ts_code = str(row.get("ts_code", ""))
                        net_amount = _to_float(row.get("net_amount", 0))
                        if abs(net_amount) > 0 and abs(net_amount) < 1e6:
                            net_amount = net_amount * 1e8
                        all_boards.append({
                            "code": ts_code.replace(".DC", ""),
                            "name": str(row.get("name", "")),
                            "main_in": net_amount,
                            "type": "industry",
                        })

                if isinstance(flow_con, pd.DataFrame) and not flow_con.empty:
                    for _, row in flow_con.iterrows():
                        ts_code = str(row.get("ts_code", ""))
                        net_amount = _to_float(row.get("net_amount", 0))
                        if abs(net_amount) > 0 and abs(net_amount) < 1e6:
                            net_amount = net_amount * 1e8
                        all_boards.append({
                            "code": ts_code.replace(".DC", ""),
                            "name": str(row.get("name", "")),
                            "main_in": net_amount,
                            "type": "concept",
                        })
            else:
                # 同花顺：行业 + 概念
                flow_ind = safe_api_call(pro.moneyflow_ind_ths, trade_date=target_date)
                flow_con = safe_api_call(pro.moneyflow_cnt_ths, trade_date=target_date)

                if isinstance(flow_ind, pd.DataFrame) and not flow_ind.empty:
                    for _, row in flow_ind.iterrows():
                        ts_code = str(row.get("ts_code", ""))
                        code_clean = ts_code.replace(".TI", "").replace(".ti", "")
                        net_amount = _to_float(row.get("net_amount", 0))
                        if abs(net_amount) > 0 and abs(net_amount) < 1e6:
                            net_amount = net_amount * 1e8
                        all_boards.append({
                            "code": code_clean,
                            "name": str(row.get("name", row.get("industry", ""))),
                            "main_in": net_amount,
                            "type": "industry",
                        })

                if isinstance(flow_con, pd.DataFrame) and not flow_con.empty:
                    for _, row in flow_con.iterrows():
                        ts_code = str(row.get("ts_code", ""))
                        code_clean = ts_code.replace(".TI", "").replace(".ti", "")
                        net_amount = _to_float(row.get("net_amount", 0))
                        if abs(net_amount) > 0 and abs(net_amount) < 1e6:
                            net_amount = net_amount * 1e8
                        all_boards.append({
                            "code": code_clean,
                            "name": str(row.get("name", row.get("industry", ""))),
                            "main_in": net_amount,
                            "type": "concept",
                        })

            if not all_boards:
                return {"error": f"No flow data available for date {target_date}"}

            # ---------- 2. 计算当日排名（按板块类型分别排序）----------
            # 先找到目标板块及其类型
            target = None
            for b in all_boards:
                if b["code"] == code:
                    target = b
                    break

            if target is None:
                return {"error": f"Board {secid} not found in flow data for date {target_date}"}

            # 只在同一类型的板块中计算排名（行业板块只在行业板块中排名，概念板块只在概念板块中排名）
            board_type = target.get("type", "")
            same_type_boards = [b for b in all_boards if b.get("type") == board_type]
            same_type_boards.sort(key=lambda x: x["main_in"], reverse=True)

            rank = 0
            total = len(same_type_boards)
            for i, b in enumerate(same_type_boards):
                if b["code"] == code:
                    rank = i + 1
                    break

            # ---------- 3. 计算最近5日/10日资金流入累计 ----------
            main_in_5d = 0.0
            main_in_10d = 0.0
            trade_dates_5d = trade_dates[-5:] if len(trade_dates) >= 5 else trade_dates

            if trade_dates and data_source == "dc":
                # 东财：范围查询，一次获取10天数据
                start_10d = trade_dates[0]
                end_10d = trade_dates[-1]
                flow_10d_ind = safe_api_call(pro.moneyflow_ind_dc, start_date=start_10d, end_date=end_10d)
                flow_10d_con = safe_api_call(pro.moneyflow_con_dc, start_date=start_10d, end_date=end_10d)

                for flow_df in [flow_10d_ind, flow_10d_con]:
                    if isinstance(flow_df, pd.DataFrame) and not flow_df.empty:
                        mask = flow_df['ts_code'].astype(str).str.replace(".DC", "", regex=False) == code
                        for _, row in flow_df[mask].iterrows():
                            net_amount = _to_float(row.get("net_amount", 0))
                            if abs(net_amount) > 0 and abs(net_amount) < 1e6:
                                net_amount = net_amount * 1e8
                            trade_date = str(row.get("trade_date", ""))
                            main_in_10d += net_amount
                            if trade_date in trade_dates_5d:
                                main_in_5d += net_amount

            elif trade_dates and data_source == "ths":
                # 同花顺：逐日查询（单日接口）
                for td in trade_dates:
                    for flow_func, is_industry in [(pro.moneyflow_ind_ths, True), (pro.moneyflow_cnt_ths, False)]:
                        flow_df = safe_api_call(flow_func, trade_date=td)
                        if isinstance(flow_df, pd.DataFrame) and not flow_df.empty:
                            mask = flow_df['ts_code'].astype(str).str.replace(".TI", "", regex=False).str.replace(".ti", "", regex=False) == code
                            for _, row in flow_df[mask].iterrows():
                                net_amount = _to_float(row.get("net_amount", 0))
                                if abs(net_amount) > 0 and abs(net_amount) < 1e6:
                                    net_amount = net_amount * 1e8
                                main_in_10d += net_amount
                                if td in trade_dates_5d:
                                    main_in_5d += net_amount

            # ---------- 4. 获取板块行情（按目标日期，复用 _get_board_realtime）----------
            realtime = TushareAPI._get_board_realtime(secid, target_date)
            if isinstance(realtime, dict) and realtime.get("error"):
                realtime = {}

            # ---------- 5. 组装返回（兼容 GetBanKuaisFromTushare 单条格式）----------
            return {
                "code": code,
                "name": realtime.get("name", target.get("name", "")),
                "market": 90,
                "secid": secid,
                "zx": realtime.get("zx", 0),
                "zdf": realtime.get("zdf", 0),
                "zdd": realtime.get("zdd", 0),
                "hsl": realtime.get("hsl", 0),
                "szs": realtime.get("szs", 0),
                "xds": realtime.get("xds", 0),
                "lt": realtime.get("lt", 0),
                "cje": realtime.get("cje", 0),
                "cjl": realtime.get("cjl", 0),
                "mainIn": target["main_in"],
                "mainIn5d": round(main_in_5d, 2),
                "mainIn10d": round(main_in_10d, 2),
                "mainInRank": rank,
                "mainInTotal": total,
                "date": target_date,
                "source": data_source,
            }

        except Exception as e:
            return {"error": str(e)}
        
    @staticmethod
    def get_board_stocks(
        secid: str, date: Optional[str] = None, latest_members: bool = False
    ) -> Dict[str, Any]:
        """获取板块成分股，支持东财和同花顺板块

        Args:
            secid: 板块ID，如 "90.BK0428"
            date: 指定查询日期(YYYYMMDD)，不传则默认最近交易日
            latest_members: 历史日期取不到成分时，是否退回「最新交易日快照」。
                行业板块的历史成分数据起点较晚（约 2025-05-30），训练模式需要它；
                只替换成分股名单，行情仍按 date/训练日取，不会带出未来价格。

        自动判断板块类型：
        - BK 开头 → 东财板块（dc_member + moneyflow_dc）
        - 88/3 开头 → 同花顺板块（网页抓取 + moneyflow_ths）

        返回字段补全：通过 daily + daily_basic 获取指定日期行情
        新增主力资金：main_in（当日）, main_in_5d（5日）

        缓存策略：
        - 缓存 key 统一为 board_stocks_{secid}，与 date 无关
        - 缓存中按日期存储多份数据 {date: {total, stocks}}
        - 查询时检查目标日期是否已有缓存，有则命中；无则请求后合并
        """
        code = convert_secid_to_pure_code(secid)
        # 不传日期时默认数据截止日期（训练模式下为训练日期）
        target_date = (date or _now()).replace("-", "")

        # 统一缓存 key，与 date 无关
        cache_key = f"board_stocks_{secid}"
        cached_all = read_cache(cache_key, max_age_hours=8760 * 10)  # 历史数据几乎不变，缓存10年
        if not isinstance(cached_all, dict):
            cached_all = {}

        # 检查目标日期是否已在缓存中
        is_ths_board = code.startswith("88") or code.startswith("3")
        cached_day = cached_all.get(target_date)
        if is_ths_board and target_date < _real_today_str():
            # 同花顺板块没有历史成分接口，历史日期下的缓存来自「当前快照」，不能复用
            cached_day = None
        if isinstance(cached_day, dict) and cached_day.get("stocks") and not _stocks_quotes_missing(cached_day.get("stocks")):
            if date:
                # 指定了历史日期，直接返回
                print(f"[板块成分股缓存命中] {secid} date={target_date} (指定日期)")
                return cached_day
            else:
                # 未指定日期，检查是否为最近交易日
                expected_last = _get_expected_last_trade_date("daily")
                if target_date == expected_last.replace("-", ""):
                    print(f"[板块成分股缓存命中] {secid} date={target_date} (最新交易日)")
                    return cached_day
                print(f"[板块成分股缓存过期] {secid} 缓存日期={target_date} != 期望={expected_last.replace('-', '')}")

        try:
            pro = get_pro()
            start_date_5d = (datetime.strptime(target_date, '%Y%m%d') - timedelta(days=10)).strftime('%Y%m%d')

            # 判断板块类型
            is_dc = code.startswith("BK")
            is_ths = code.startswith("88") or code.startswith("3")

            member_map: Dict[str, Dict[str, Any]] = {}  # member_ts -> info
            debug_info: Dict[str, Any] = {
                "secid": secid,
                "code": code,
                "is_dc": is_dc,
                "is_ths": is_ths,
                "query_date": target_date,
            }

            # 获取最近交易日（dc_member/daily 等接口要求 trade_date 必须是交易日）
            trade_date = target_date
            try:
                cal_df = pro.trade_cal(exchange='SSE', start_date=start_date_5d, end_date=target_date, is_open='1')
                if cal_df is not None and not cal_df.empty:
                    # trade_cal 默认返回降序，iloc[0] 才是最近交易日
                    trade_date = str(cal_df['cal_date'].iloc[0])
            except Exception as e:
                print(f"[trade_cal 失败] {e}")
            debug_info["trade_date"] = trade_date

            # ========== 获取成分股 ==========
            if is_ths:
                # 同花顺板块：网页抓取只有当前成分快照，无历史日期参数
                if target_date < _real_today_str():
                    debug_info["history_unsupported"] = True
                    print(f"[板块成分股] {code} 同花顺板块不支持历史成分，返回当前快照 query_date={target_date}")
                ths_stocks = _get_board_stocks_from_ths(code)
                for s in ths_stocks:
                    stock_code = s["code"]
                    market = 1 if stock_code.startswith("6") else 0
                    member_ts = f"{stock_code}.{'SH' if stock_code.startswith('6') else 'SZ'}"
                    member_map[member_ts] = {
                        "code": stock_code,
                        "name": s["name"],
                        "market": market,
                        "secid": s["secid"],
                    }
                debug_info["source"] = "ths_web"
                debug_info["ths_count"] = len(ths_stocks)
            else:
                # 东财板块：使用 dc_member
                ts_code = f"{code}.DC" if not code.endswith(".DC") else code
                debug_info["ts_code"] = ts_code

                # 先尝试带 trade_date 查询（按板块缓存，trade_date 为 key）
                df = _cached_dc_member(pro, ts_code, trade_date)
                debug_info["dc_member_type"] = type(df).__name__
                if isinstance(df, pd.DataFrame):
                    debug_info["dc_member_shape"] = df.shape
                    debug_info["dc_member_columns"] = df.columns.tolist() if not df.empty else []
                
                if isinstance(df, dict) and df.get("error"):
                    debug_info["dc_member_error"] = df.get("error")
                    return {"error": df.get("error"), "debug": debug_info}

                # 行业板块：东财 dc_member 的历史成分数据起点很晚（约 2025-05-30），
                # 训练日早于该日期时历史查询必然为空。调用方（行业板块）允许直接用
                # 「最新交易日快照」，这里只替换成分股名单；行情仍在下面按 target_date
                # 取，不会带出训练日之后的收盘价/涨跌幅。
                if (df is None or (isinstance(df, pd.DataFrame) and df.empty)) and latest_members:
                    end = _real_today_str()
                    start = (datetime.strptime(end, "%Y%m%d") - timedelta(days=30)).strftime("%Y%m%d")
                    hist = safe_api_call(
                        pro.query, "dc_member", ts_code=ts_code, start_date=start, end_date=end
                    )
                    if isinstance(hist, pd.DataFrame) and not hist.empty:
                        latest_date = str(hist["trade_date"].astype(str).max())
                        df = hist[hist["trade_date"].astype(str) == latest_date].reset_index(drop=True)
                        debug_info["member_fallback"] = "latest_snapshot"
                        debug_info["member_snapshot_date"] = latest_date
                        print(
                            f"[板块成分股] {secid} 训练日 {trade_date} 无历史成分，"
                            f"改用最新快照 {latest_date}（{len(df)} 只）"
                        )

                if df is None or (isinstance(df, pd.DataFrame) and df.empty):
                    # dc_member 可按 trade_date 查询历史成分，但数据起始于 2024-12-20；
                    # latest_members=True 时上面已退回最新快照，走到这里说明确实没有可用成分。
                    debug_info["dc_member_empty"] = True
                    debug_info["dc_member_limit_note"] = "dc_member history starts at 20241220"
                    if trade_date < "20241220":
                        debug_info["dc_member_before_start"] = True
                    # 尝试同花顺 fallback（如果代码看起来像同花顺）
                    if is_ths or code.startswith("88") or code.startswith("3"):
                        ths_stocks = _get_board_stocks_from_ths(code)
                        for s in ths_stocks:
                            stock_code = s["code"]
                            market = 1 if stock_code.startswith("6") else 0
                            member_ts = f"{stock_code}.{'SH' if stock_code.startswith('6') else 'SZ'}"
                            member_map[member_ts] = {
                                "code": stock_code,
                                "name": s["name"],
                                "market": market,
                                "secid": s["secid"],
                            }
                        debug_info["fallback"] = "ths_web"
                    if not member_map:
                        return {"total": 0, "stocks": [], "debug": debug_info, "code_version": BOARD_STOCKS_CODE_VERSION}
                elif df is not None and isinstance(df, pd.DataFrame) and not df.empty:
                    debug_info["dc_member_rows"] = len(df)
                    for _, row in df.iterrows():
                        con_code = str(row.get("con_code", ""))
                        stock_code = con_code.split(".")[0] if "." in con_code else con_code
                        if not stock_code:
                            continue
                        market = 1 if stock_code.startswith("6") else 0
                        member_ts = f"{stock_code}.{'SH' if stock_code.startswith('6') else 'SZ'}"
                        member_map[member_ts] = {
                            "code": stock_code,
                            "name": str(row.get("name", "")),
                            "market": market,
                            "secid": f"{market}.{stock_code}",
                        }
                    debug_info["member_count"] = len(member_map)

            if not member_map:
                return {"total": 0, "stocks": [], "debug": debug_info, "code_version": BOARD_STOCKS_CODE_VERSION}

            # ========== 批量获取全市场当日行情 ==========
            # Tushare daily/daily_basic 盘中不出当日数据：trade_date=今天会返回空表，
            # 组装出的成分股行情字段（现价/涨跌/换手/市值）全是 0。这里沿交易日历往前回退，
            # 取最近一个「有行情」的交易日（收盘口径）作为最新可用行情；发生回退时不写缓存，
            # 收盘后真实当日数据出来会重新拉取。
            market_data: Dict[str, Dict[str, Any]] = {}
            quote_date = trade_date
            fallback_used = False
            daily_df = None
            try:
                candidate_days = [trade_date]
                try:
                    cal_df = pro.trade_cal(
                        exchange='SSE',
                        start_date=(datetime.strptime(trade_date, '%Y%m%d') - timedelta(days=15)).strftime('%Y%m%d'),
                        end_date=trade_date,
                        is_open='1',
                    )
                    if cal_df is not None and not cal_df.empty:
                        # 降序：先试目标日，再逐个往前回退
                        candidate_days = sorted(cal_df['cal_date'].astype(str).tolist())[-6:][::-1]
                except Exception as e:
                    print(f"[行情回退交易日查询失败] {e}")
                for d in candidate_days:
                    try:
                        df = pro.daily(trade_date=d)
                    except Exception as e:
                        print(f"[daily {d} 查询失败] {e}")
                        continue
                    if df is not None and not df.empty:
                        quote_date = d
                        daily_df = df
                        fallback_used = quote_date != trade_date
                        break
                if daily_df is None:
                    # 目标日往前 6 个交易日都查不到（行情库整体落后于当前日期时）：
                    # 用一只样本股问 Tushare 真实的数据截止日，再按该日取全市场行情
                    try:
                        probe = pro.daily(ts_code='000001.SZ', limit=1)
                        if probe is not None and not probe.empty and 'trade_date' in probe.columns:
                            latest = str(probe['trade_date'].iloc[0]).replace('-', '')
                            if latest and latest not in candidate_days:
                                df = pro.daily(trade_date=latest)
                                if df is not None and not df.empty:
                                    quote_date = latest
                                    daily_df = df
                                    fallback_used = True
                                    debug_info["quote_from_probe"] = True
                    except Exception as e:
                        print(f"[行情截止日探测失败] {e}")
                if fallback_used:
                    print(f"[板块成分股] {secid} {trade_date} 无行情（盘中/未更新），行情回退到最近交易日 {quote_date}")
            except Exception as e:
                print(f"[daily 批量查询失败] {e}")
            debug_info["quote_date"] = quote_date
            debug_info["fallback_used"] = fallback_used

            if daily_df is not None and not daily_df.empty:
                for _, row in daily_df.iterrows():
                    tc = str(row.get("ts_code", ""))
                    if tc in member_map:
                        market_data[tc] = {
                            "zx": _to_float(row.get("close", 0)),
                            "zdf": _to_float(row.get("pct_chg", 0)),
                            "zdd": _to_float(row.get("change", 0)),
                            "zg": _to_float(row.get("high", 0)),
                            "zd": _to_float(row.get("low", 0)),
                            "jk": _to_float(row.get("open", 0)),
                            "zs": _to_float(row.get("pre_close", 0)),
                            "cjl": _to_int(row.get("vol", 0)),
                            "cje": round(_to_float(row.get("amount", 0)) * 1000, 2),
                        }
            else:
                # 网络 daily 拿不到目标日行情：与个股 K 线页同口径，改读本地 daily.db/daily_parquet。
                # 应用里其它页面显示当日行情正是走这条本地链路；板块列表不能只依赖网络接口。
                local_filled = 0
                local_date = ''
                for member_ts in member_map:
                    try:
                        ts_code = convert_secid_to_ts_code(member_map[member_ts]["secid"])
                        rows = _db_read_kline('stock', ts_code, 'daily', '', end=quote_date) or []
                        if not rows:
                            continue
                        row = rows[-1]  # 升序，最后一根即 <= quote_date 的最新交易日
                        zx = _to_float(row.get('sp', 0))
                        if zx <= 0:
                            continue
                        prev_zx = _to_float(rows[-2].get('sp', 0)) if len(rows) >= 2 else 0
                        zdf = _to_float(row.get('zdf', 0))
                        market_data[member_ts] = {
                            "zx": zx,
                            "zdf": zdf,
                            "zdd": _to_float(row.get('zde', 0)) or (zx - prev_zx),
                            "zg": _to_float(row.get('zg', 0)),
                            "zd": _to_float(row.get('zd', 0)),
                            "jk": _to_float(row.get('kp', 0)),
                            "zs": prev_zx if prev_zx > 0 else round(zx / (1 + zdf / 100), 2),
                            "hsl": _to_float(row.get('hsl', 0)),
                            "cjl": _to_int(row.get('cjl', 0)),
                            "cje": _to_float(row.get('cje', 0)),
                        }
                        local_filled += 1
                        local_date = str(row.get('date', ''))
                    except Exception as e:
                        print(f"[板块成分股] 本地行情兜底失败 {member_ts}: {e}")
                if local_filled:
                    print(f"[板块成分股] {secid} 网络日线为空，本地K线兜底 {local_filled} 只（最新 {local_date}）")
                debug_info["local_kline_filled"] = local_filled
                debug_info["local_kline_date"] = local_date

            # ========== 批量获取全市场当日基础指标 ==========
            # 与行情同一交易日，避免现价用 T1、换手/市值用 T2 的混搭口径
            try:
                basic_df = pro.daily_basic(trade_date=quote_date)
                if basic_df is not None and not basic_df.empty:
                    for _, row in basic_df.iterrows():
                        tc = str(row.get("ts_code", ""))
                        if tc in member_map and tc in market_data:
                            market_data[tc].update({
                                "hsl": _to_float(row.get("turnover_rate", 0)),
                                "syl": _to_float(row.get("pe_ttm", row.get("pe", 0))),
                                "sjl": _to_float(row.get("pb", 0)),
                                "sz": round(_to_float(row.get("total_mv", 0)) / 10000, 2),
                                "lt": round(_to_float(row.get("circ_mv", 0)) / 10000, 2),
                            })
            except Exception as e:
                print(f"[daily_basic 批量查询失败] {e}")

            # ========== 获取主力资金数据 ==========
            main_in_map: Dict[str, float] = {}
            main_in_5d_map: Dict[str, float] = {}

            if is_ths:
                # 同花顺：使用 moneyflow_ths（含当日和5日）
                try:
                    ths_mf = safe_api_call(pro.moneyflow_ths, trade_date=quote_date)
                    if ths_mf is not None and not (isinstance(ths_mf, dict) and ths_mf.get("error")) and not ths_mf.empty:
                        for _, row in ths_mf.iterrows():
                            tc = str(row.get("ts_code", ""))
                            if tc in member_map:
                                main_in_map[tc] = _to_float(row.get("net_amount", 0)) * 10000
                                main_in_5d_map[tc] = _to_float(row.get("net_d5_amount", 0)) * 10000
                except Exception as e:
                    print(f"[moneyflow_ths 查询失败] {e}")
            else:
                # 东财板块个股：用 moneyflow_dc（6000积分，每日盘后更新）
                # 先获取最近5个交易日
                trade_dates: List[str] = []
                try:
                    # 与行情同一交易日往前取 5 日：盘中当日资金接口也是空的，回退后才有值
                    cal_df = pro.trade_cal(exchange='SSE', start_date=start_date_5d, end_date=quote_date, is_open='1')
                    if cal_df is not None and not cal_df.empty:
                        trade_dates = sorted(cal_df['cal_date'].astype(str).tolist())[-5:]
                except Exception as e:
                    print(f"[trade_cal 查询失败] {e}")

                # 逐日查询 moneyflow_dc 全市场数据，累加成分股
                for td in trade_dates:
                    try:
                        dc_mf = safe_api_call(pro.moneyflow_dc, trade_date=td)
                        if dc_mf is not None and not (isinstance(dc_mf, dict) and dc_mf.get("error")) and not dc_mf.empty:
                            for _, row in dc_mf.iterrows():
                                tc = str(row.get("ts_code", ""))
                                if tc in member_map:
                                    # net_amount 单位：万元 → 元
                                    net_amount = _to_float(row.get("net_amount", 0)) * 10000
                                    # 最新日期记为当日
                                    if td == trade_dates[-1]:
                                        main_in_map[tc] = net_amount
                                    # 全部累加为5日
                                    main_in_5d_map[tc] = main_in_5d_map.get(tc, 0) + net_amount
                    except Exception as e:
                        print(f"[moneyflow_dc {td} 查询失败] {e}")

                # ========== 组装结果 ==========
                stocks = []
                for member_ts, info in member_map.items():
                    md = market_data.get(member_ts, {})
                    zx = md.get("zx", 0)
                    zs = md.get("zs", 0)
                    zf = round((md.get("zg", 0) - md.get("zd", 0)) / zs * 100, 2) if zs > 0 else 0
                    stocks.append({
                        "code": info["code"],
                        "name": info["name"],
                        "secid": info["secid"],
                        "zx": zx,
                        "zdf": md.get("zdf", 0),
                        "zdd": md.get("zdd", 0),
                        "cjl": md.get("cjl", 0),
                        "cje": md.get("cje", 0),
                        "zf": zf,
                        "zg": md.get("zg", 0),
                        "zd": md.get("zd", 0),
                        "jk": md.get("jk", 0),
                        "zs": zs,
                        "lb": 0,
                        "hsl": md.get("hsl", 0),
                        "syl": md.get("syl", 0),
                        "sjl": md.get("sjl", 0),
                        "sz": md.get("sz", 0),
                        "lt": md.get("lt", 0),
                        "main_in": main_in_map.get(member_ts, 0),
                        "main_in_5d": main_in_5d_map.get(member_ts, 0),
                        "cm5": 0,
                        "cd60": 0,
                        "cy1": 0,
                        "cs": 0,
                    })

                result = {
                    "total": len(stocks),
                    "stocks": stocks,
                    "date": target_date,
                    "code_version": BOARD_STOCKS_CODE_VERSION,
                    "trade_date": trade_date,
                    "quote_date": quote_date,
                    "fallback_used": fallback_used,
                    "debug": debug_info,
                }
                if is_ths and target_date < _real_today_str():
                    # 同花顺板块只有当前成分快照，不能把它落到历史日期缓存下
                    result["history_unsupported"] = True
                if (
                    isinstance(result, dict)
                    and result.get("stocks")
                    and not result.get("history_unsupported")
                    and not fallback_used
                    and not _stocks_quotes_missing(result.get("stocks"))
                ):
                    # 合并到统一缓存（按日期更新）；行情回退（盘中）或行情缺失的结果不入缓存，
                    # 否则收盘后缓存命中，列表会一直显示 0 或上一日的行情
                    cached_all[target_date] = result
                    write_cache(cache_key, cached_all)
                    print(f"[板块成分股缓存更新] {secid} 已缓存 {len(cached_all)} 个日期")
                return result
        except Exception as e:
            # 请求失败时，如果有缓存则返回过期缓存（降级）
            if isinstance(cached_day, dict) and cached_day.get("stocks"):
                print(f"[板块成分股请求失败，返回过期缓存] {secid} date={target_date}: {e}")
                return cached_day
            return {"error": str(e)}

    @staticmethod
    def get_boards_by_date_batch(dates: List[str], bk_type: Optional[str] = None) -> Dict[str, Any]:
        """批量获取多个交易日的全市场板块数据
        
        Args:
            dates: 交易日期数组 (YYYYMMDD)
            bk_type: 板块类型，"industry"(行业板块) 或 "concept"(概念板块)。
                    不传则默认合并 industry + concept
        """
        result = {}
        for date in dates:
            if bk_type:
                data = TushareAPI.get_boards_by_date(bk_type=bk_type, date=date)
                all_boards = []
                if isinstance(data, dict) and data.get("boards"):
                    all_boards.extend(data["boards"])
            else:
                industry = TushareAPI.get_boards_by_date(bk_type="industry", date=date)
                concept = TushareAPI.get_boards_by_date(bk_type="concept", date=date)
                all_boards = []
                if isinstance(industry, dict) and industry.get("boards"):
                    all_boards.extend(industry["boards"])
                if isinstance(concept, dict) and concept.get("boards"):
                    all_boards.extend(concept["boards"])
            result[date] = {"boards": all_boards, "count": len(all_boards), "date": date}
        return result

    @staticmethod
    def get_board_money_flow_history(
        codes: List[str],
        days: int = 40,
        start_date: Optional[str] = None,
        end_date: Optional[str] = None,
    ) -> Dict[str, Any]:
        """批量获取板块「主力净流入」日序列（板块短线评分用）

        Args:
            codes: 板块代码数组，可带 90. 前缀或 .DC 后缀，如 ["BK0428", "90.BK0474"]
            days: 回看交易日数量（含最新交易日）
            start_date / end_date: 显式指定区间（YYYYMMDD / YYYY-MM-DD）。训练周期预计算回看
                历史窗口时必须传（否则只能拿到「当前数据截止日」之前的序列）。

        Returns:
            { "BK0428": { "dates": ["20260101", ...], "main": [净流入(元), ...] } }
            dates 升序、与 main 一一对应。
            同花顺板块（88xxxx 等）只有单日接口，取历史序列成本过高，这里返回空
            （前端会把「资金」维度视为数据缺失，按剩余维度归一化评分）。
        """
        try:
            want = max(5, int(days or 40))
            pro = get_pro()

            # ---- 归一化代码：去掉 90. 前缀与 .DC/.TI 后缀 ----
            norm: Dict[str, str] = {}
            for c in codes or []:
                s = str(c or "").strip()
                if not s:
                    continue
                if s.startswith("90."):
                    s = s[3:]
                for suffix in (".DC", ".dc", ".TI", ".ti"):
                    if s.endswith(suffix):
                        s = s[: -len(suffix)]
                        break
                if s:
                    norm[s] = s
            if not norm:
                return {}
            norm_upper = {k.upper(): v for k, v in norm.items()}
            if not any(k.startswith("BK") for k in norm_upper):
                return {}

            # ---- 区间：自然日放宽，保证能覆盖 want 个交易日 ----
            end_dt = _parse_date_str(str(end_date).replace('-', '')) if end_date else None
            if end_dt is None:
                end_dt = _now_date()
            end_day = end_dt.strftime("%Y%m%d")
            start_override = _parse_date_str(str(start_date).replace('-', '')) if start_date else None
            if start_override is not None:
                start_day = start_override.strftime("%Y%m%d")
            else:
                start_day = (end_dt - timedelta(days=int(want * 1.8) + 15)).strftime("%Y%m%d")

            frames = [
                safe_api_call(pro.moneyflow_ind_dc, start_date=start_day, end_date=end_day),
                safe_api_call(pro.moneyflow_con_dc, start_date=start_day, end_date=end_day),
            ]

            series: Dict[str, Dict[str, float]] = {}
            for df in frames:
                if not isinstance(df, pd.DataFrame) or df.empty:
                    continue
                for _, row in df.iterrows():
                    ts_code = str(row.get("ts_code", ""))
                    pure = ts_code[:-3] if ts_code.upper().endswith(".DC") else ts_code
                    code = norm_upper.get(pure.upper())
                    if not code:
                        continue
                    d = str(row.get("trade_date", "")).replace("-", "")[:8]
                    if not d:
                        continue
                    net = _to_float(row.get("net_amount", 0))
                    # 与 get_board_detail / get_boards_by_date 口径一致：亿元量级时换算成元
                    if 0 < abs(net) < 1e6:
                        net = net * 1e8
                    series.setdefault(code, {})[d] = net

            result: Dict[str, Any] = {}
            for code, dated in series.items():
                dates = sorted(dated.keys())[-want:]
                result[code] = {"dates": dates, "main": [round(dated[d], 2) for d in dates]}
            return result
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_industry_stocks(secid: str, date: Optional[str] = None) -> Dict[str, Any]:
        """获取申万行业成分股（支持 801010.SI 或 90.801010 格式）

        成分股按目标交易日还原（index_member_all 的 in_date/out_date），并通过
        daily + daily_basic 补全该交易日行情，训练模式下不会混入训练日期之后的数据。
        返回格式与 get_board_stocks 兼容：{ total, stocks: [{ code, name, secid, zx, zdf, ... }] }
        """
        try:
            # 统一提取申万行业代码
            code = convert_secid_to_pure_code(secid)
            if '.' in code:
                code = code.split('.')[0]
            # 确保是 801 开头的申万行业代码
            if not code.startswith('801') or len(code) != 6:
                return {"error": f"Invalid SW industry code: {secid}"}

            ts_code = f"{code}.SI"
            # 不传日期时默认数据截止日期（训练模式下为训练日期）
            target_date = (date or _now()).replace("-", "")

            pro = get_pro()

            # 1. 获取目标交易日的成分股（历史日期按 in_date/out_date 还原）
            df = _get_sw_members_at(pro, ts_code, target_date)
            if df is None or df.empty:
                return {"total": 0, "stocks": [], "source": "sw_index_member"}

            # 2. 获取最近交易日
            trade_date = target_date
            try:
                cal_df = pro.trade_cal(exchange='SSE', start_date=(datetime.strptime(target_date, '%Y%m%d') - timedelta(days=10)).strftime('%Y%m%d'), end_date=target_date, is_open='1')
                if cal_df is not None and not cal_df.empty:
                    trade_date = str(cal_df['cal_date'].iloc[0])
            except Exception:
                pass

            # 3. 批量获取全市场当日行情
            market_data: Dict[str, Dict[str, Any]] = {}
            try:
                daily_df = pro.daily(trade_date=trade_date)
                if daily_df is not None and not daily_df.empty:
                    for _, row in daily_df.iterrows():
                        tc = str(row.get("ts_code", ""))
                        market_data[tc] = {
                            "zx": _to_float(row.get("close", 0)),
                            "zdf": _to_float(row.get("pct_chg", 0)),
                            "zdd": _to_float(row.get("change", 0)),
                            "zg": _to_float(row.get("high", 0)),
                            "zd": _to_float(row.get("low", 0)),
                            "jk": _to_float(row.get("open", 0)),
                            "zs": _to_float(row.get("pre_close", 0)),
                            "cjl": _to_int(row.get("vol", 0)),
                            "cje": round(_to_float(row.get("amount", 0)) * 1000, 2),
                        }
            except Exception as e:
                print(f"[daily 批量查询失败] {e}")

            # 4. 批量获取全市场当日基础指标
            try:
                basic_df = pro.daily_basic(trade_date=trade_date)
                if basic_df is not None and not basic_df.empty:
                    for _, row in basic_df.iterrows():
                        tc = str(row.get("ts_code", ""))
                        if tc in market_data:
                            market_data[tc].update({
                                "hsl": _to_float(row.get("turnover_rate", 0)),
                                "syl": _to_float(row.get("pe_ttm", row.get("pe", 0))),
                                "sjl": _to_float(row.get("pb", 0)),
                                "sz": round(_to_float(row.get("total_mv", 0)) / 10000, 2),
                                "lt": round(_to_float(row.get("circ_mv", 0)) / 10000, 2),
                            })
            except Exception as e:
                print(f"[daily_basic 批量查询失败] {e}")

            # 5. 组装结果
            stocks = []
            for _, row in df.iterrows():
                con_code = str(row.get("con_code", ""))
                stock_code = con_code.split(".")[0] if "." in con_code else con_code
                if not stock_code or not stock_code.isdigit():
                    continue
                market = 1 if stock_code.startswith("6") else 0
                secid_out = f"{market}.{stock_code}"
                member_ts = f"{stock_code}.{'SH' if stock_code.startswith('6') else 'SZ'}"
                md = market_data.get(member_ts, {})
                zx = md.get("zx", 0)
                zs = md.get("zs", 0)
                zf = round((md.get("zg", 0) - md.get("zd", 0)) / zs * 100, 2) if zs > 0 else 0
                stocks.append({
                    "code": stock_code,
                    "name": str(row.get("con_name", "")),
                    "secid": secid_out,
                    "zx": zx,
                    "zdf": md.get("zdf", 0),
                    "zdd": md.get("zdd", 0),
                    "cjl": md.get("cjl", 0),
                    "cje": md.get("cje", 0),
                    "zf": zf,
                    "zg": md.get("zg", 0),
                    "zd": md.get("zd", 0),
                    "jk": md.get("jk", 0),
                    "zs": zs,
                    "lb": 0,
                    "hsl": md.get("hsl", 0),
                    "syl": md.get("syl", 0),
                    "sjl": md.get("sjl", 0),
                    "sz": md.get("sz", 0),
                    "lt": md.get("lt", 0),
                    "main_in": 0,
                    "main_in_5d": 0,
                    "cm5": 0,
                    "cd60": 0,
                    "cy1": 0,
                    "cs": 0,
                })

            return {
                "total": len(stocks),
                "stocks": stocks,
                "date": target_date,
                "source": "sw_index_member",
                "industry_code": code,
            }
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_board_stocks_batch(requests: List[Dict[str, Any]]) -> Dict[str, Any]:
        """批量获取板块成分股，按 date+boardCode 去重内部查询"""
        seen = set()
        result = {}
        for req in requests:
            date = req.get("date")
            board_code = req.get("boardCode")
            board_name = req.get("boardName")
            key = f"{date}_{board_code}"
            if key in seen:
                continue
            seen.add(key)
            result[key] = TushareAPI.get_board_stocks(
                secid=f"90.{board_code}" if board_code else "",
                date=date
            )
        return result
    
    # ------------------ 行业-概念关联分析（Tushare Pro 原生接口）------------------

    @staticmethod
    def _get_concept_stocks_simple(concept_code: str, concept_source: str = "dc") -> List[str]:
        """轻量获取概念板块成分股代码列表（无行情，仅用于交集计算）"""
        try:
            pro = get_pro()
            if concept_source == "dc":
                # 东财概念：使用 dc_member（按板块缓存，trade_date 为 key）
                ts_code = f"{concept_code}.DC" if not concept_code.endswith(".DC") else concept_code
                # 按数据截止日期取成分股（训练模式下为训练日期）
                trade_date = _now()
                df = _cached_dc_member(pro, ts_code, trade_date)
                if isinstance(df, dict) and df.get("error"):
                    return []
                if df is None or (isinstance(df, pd.DataFrame) and df.empty):
                    return []
                stocks = []
                for _, row in df.iterrows():
                    con_code = str(row.get("con_code", ""))
                    stock_code = con_code.split(".")[0] if "." in con_code else con_code
                    if stock_code and stock_code.isdigit():
                        stocks.append(stock_code)
                return stocks
            else:
                # 同花顺概念：使用 ths_member（6000积分）
                # 统一编码格式为 885xxx.TI
                if not concept_code.endswith(".TI"):
                    ts_code = f"{concept_code}.TI"
                else:
                    ts_code = concept_code

                df = cached_api_call(f"ths_member_{ts_code}", 24, pro.ths_member,
                                      ts_code=ts_code)
                if isinstance(df, dict) and df.get("error"):
                    return []
                if df is None or (isinstance(df, pd.DataFrame) and df.empty):
                    return []
                stocks = []
                for _, row in df.iterrows():
                    con_code = str(row.get("con_code", ""))
                    stock_code = con_code.split(".")[0] if "." in con_code else con_code
                    if stock_code and stock_code.isdigit():
                        stocks.append(stock_code)
                return stocks
        except Exception as e:
            print(f"[_get_concept_stocks_simple] {concept_source} {concept_code} failed: {e}")
            return []


    @staticmethod
    def _get_all_concept_stocks_map(concept_source: str = "dc", max_concepts: int = 0) -> Dict[str, Dict[str, Any]]:
        """获取全量概念板块及其成分股代码映射（带 24h 缓存）"""
        cache_key = f"all_concept_stocks_map_{concept_source}_{max_concepts}"
        cached = read_cache(cache_key, max_age_hours=24)
        if cached is not None:
            return cached

        result = {}
        try:
            pro = get_pro()
            if concept_source == "dc":
                # 东财概念板块列表：dc_index
                df = dc_index_df(idx_type="概念板块")
                if isinstance(df, dict) and df.get("error"):
                    return result
                if df is None or df.empty:
                    return result

                df = df.drop_duplicates(subset=['ts_code'], keep='first')
                boards = []
                for _, row in df.iterrows():
                    ts_code = str(row.get("ts_code", ""))
                    name = str(row.get("name", ""))
                    code = ts_code.replace(".DC", "") if ".DC" in ts_code else ts_code
                    if code.startswith("BK"):
                        boards.append({"code": code, "name": name, "ts_code": ts_code})

                if max_concepts > 0:
                    boards = boards[:max_concepts]

                for board in boards:
                    stocks = TushareAPI._get_concept_stocks_simple(board["code"], "dc")
                    if stocks:
                        result[board["code"]] = {"name": board["name"], "stocks": stocks, "count": len(stocks)}

            else:
                # 同花顺概念板块列表：ths_index(type='N')
                df = safe_api_call(pro.ths_index, type='N')
                if isinstance(df, dict) and df.get("error"):
                    return result
                if df is None or df.empty:
                    return result

                boards = []
                for _, row in df.iterrows():
                    ts_code = str(row.get("ts_code", ""))
                    name = str(row.get("name", ""))
                    exchange = str(row.get("exchange", ""))
                    # 只取 A 股概念指数，且确保是 .TI 后缀
                    if exchange == "A" and ts_code.endswith(".TI"):
                        boards.append({"code": ts_code, "name": name, "ts_code": ts_code})

                if max_concepts > 0:
                    boards = boards[:max_concepts]

                for board in boards:
                    stocks = TushareAPI._get_concept_stocks_simple(board["code"], "ths")
                    if stocks:
                        result[board["code"]] = {"name": board["name"], "stocks": stocks, "count": len(stocks)}

        except Exception as e:
            print(f"[_get_all_concept_stocks_map] failed: {e}")

        write_cache(cache_key, result)
        return result


    @staticmethod
    def get_industry_related_concepts(industry_code: str, concept_source: str = "dc",
                                       top_n: int = 15, threshold: float = 0.15,
                                       max_concepts: int = 0) -> Dict[str, Any]:
        """
        根据行业板块代码，查找关联度最高的概念板块

        关联度计算：
        - ratio_in_concept: 概念成分股中属于该行业的比例（概念的行业纯度）
        - ratio_in_industry: 行业成分股中属于该概念的比例（行业的概念覆盖率）
        - score: 综合得分 = ratio_in_concept * 0.6 + ratio_in_industry * 0.4

        Args:
            industry_code: 行业板块代码
                - 东财行业: BKxxxx（如 BK0428 电力行业）
                - 同花顺行业: 88xxxx 网页端编码 或 885xxx.TI
            concept_source: 概念板块数据源，"dc"(东财) 或 "ths"(同花顺)
            top_n: 返回关联度最高的前 N 个概念
            threshold: 综合得分阈值，低于此值过滤
            max_concepts: 最多检查的概念板块数量，0 表示全部。
                         首次查询或盘中调用建议设置上限（如 100）避免超时。

        Returns:
            {
                "industry_code": "BK0428",
                "industry_name": "",
                "concept_source": "dc",
                "industry_stock_count": 89,
                "concept_checked": 342,
                "concepts": [
                    {
                        "concept_code": "BK1013",
                        "concept_name": "绿色电力",
                        "overlap_count": 45,
                        "concept_stock_count": 67,
                        "industry_stock_count": 89,
                        "ratio_in_concept": 0.6716,
                        "ratio_in_industry": 0.5056,
                        "score": 0.6052
                    }
                ]
            }
        """
        try:
            # 1. 获取行业板块成分股（复用已有接口）
            industry_data = TushareAPI.get_board_stocks(industry_code)
            if isinstance(industry_data, dict) and industry_data.get("error"):
                return industry_data

            industry_stocks = industry_data.get("stocks", [])
            if not industry_stocks:
                return {
                    "industry_code": industry_code,
                    "industry_name": "",
                    "concept_source": concept_source,
                    "industry_stock_count": 0,
                    "concepts": [],
                    "error": "行业板块无成分股或获取失败"
                }

            # 提取行业成分股纯代码集合
            industry_codes = set()
            for s in industry_stocks:
                c = s.get("code", "")
                if c and c.isdigit():
                    industry_codes.add(c)

            industry_count = len(industry_codes)
            if industry_count == 0:
                return {
                    "industry_code": industry_code,
                    "industry_name": "",
                    "concept_source": concept_source,
                    "industry_stock_count": 0,
                    "concepts": [],
                    "error": "行业板块成分股代码解析失败"
                }

            # 2. 获取全量概念板块成分股映射（带缓存）
            all_concepts = TushareAPI._get_all_concept_stocks_map(
                concept_source=concept_source,
                max_concepts=max_concepts
            )

            if not all_concepts:
                return {
                    "industry_code": industry_code,
                    "industry_name": "",
                    "concept_source": concept_source,
                    "industry_stock_count": industry_count,
                    "concepts": [],
                    "error": "概念板块数据获取失败"
                }

            # 3. 逐一遍历计算交集关联度
            results = []
            for concept_code, concept_info in all_concepts.items():
                concept_stocks = set(concept_info.get("stocks", []))
                concept_name = concept_info.get("name", "")
                concept_count = concept_info.get("count", 0)

                if concept_count < 3:  # 成分股太少，噪音大，跳过
                    continue

                overlap = industry_codes & concept_stocks
                overlap_count = len(overlap)

                if overlap_count == 0:
                    continue

                ratio_in_concept = overlap_count / concept_count if concept_count > 0 else 0
                ratio_in_industry = overlap_count / industry_count if industry_count > 0 else 0

                # 综合得分：偏向"概念的行业纯度"
                score = ratio_in_concept * 0.6 + ratio_in_industry * 0.4

                if score < threshold:
                    continue

                results.append({
                    "concept_code": concept_code,
                    "concept_name": concept_name,
                    "overlap_count": overlap_count,
                    "concept_stock_count": concept_count,
                    "industry_stock_count": industry_count,
                    "ratio_in_concept": round(ratio_in_concept, 4),
                    "ratio_in_industry": round(ratio_in_industry, 4),
                    "score": round(score, 4),
                })

            # 4. 按综合得分降序，取 top_n
            results.sort(key=lambda x: x["score"], reverse=True)
            if top_n > 0:
                results = results[:top_n]

            return {
                "industry_code": industry_code,
                "industry_name": "",
                "concept_source": concept_source,
                "industry_stock_count": industry_count,
                "concept_checked": len(all_concepts),
                "concepts": results,
            }

        except Exception as e:
            return {"error": str(e)}


    @staticmethod
    def build_concept_stock_cache(concept_source: str = "dc", max_concepts: int = 0) -> Dict[str, Any]:
        """
        预构建概念板块成分股缓存，用于加速后续 get_industry_related_concepts 查询。
        建议在每日收盘后或启动时调用一次。

        Args:
            concept_source: "dc" 或 "ths"
            max_concepts: 最多缓存的概念数量，0 表示全部。ths 建议先设 100 测试稳定性。

        Returns:
            {"status": "ok", "cached_count": 123, "concept_source": "dc"}
        """
        try:
            result = TushareAPI._get_all_concept_stocks_map(
                concept_source=concept_source,
                max_concepts=max_concepts
            )
            return {
                "status": "ok",
                "cached_count": len(result),
                "concept_source": concept_source,
                "max_concepts": max_concepts,
            }
        except Exception as e:
            return {"status": "error", "error": str(e)}

    # ------------------ 市场情绪指标（涨跌比）------------------

    @staticmethod
    def get_up_down_ratio(date: Optional[str] = None) -> Dict[str, Any]:
        """获取特定日期的市场涨跌比（市场情绪/风险偏好指标）

        通过全市场日线数据统计上涨/下跌/平盘家数，并计算涨跌停家数、成交额等。
        可用于判断当日市场整体风险偏好：涨跌比 > 2 为高风险偏好，< 0.5 为低风险偏好。

        支持磁盘缓存：所有日期的涨跌比数据合并缓存到一个文件（up_down_ratio_map.json），
        历史日期长期有效，当天数据缓存 1 小时。查询时优先命中缓存，未命中则请求后补充写入。

        Args:
            date: 交易日期(YYYYMMDD)，不传则默认最近交易日

        Returns:
            {
                "date": "20240101",
                "up_count": 3200,        # 上涨家数
                "down_count": 1500,      # 下跌家数
                "flat_count": 100,       # 平盘家数
                "total_count": 4800,     # 总交易家数
                "up_down_ratio": 2.13,   # 涨跌比 = up_count / down_count
                "up_in_total": 0.5,     # 上涨比例 = up_count / (up_count + down_count)
                "limit_up_count": 80,    # 涨停家数
                "limit_down_count": 5,   # 跌停家数
                "up_limit_ratio": 1.67,  # 涨跌停比 = limit_up_count / limit_down_count
                "total_amount": 123456789000.0,  # 全市场成交额（元）
                "avg_zdf": 0.85,         # 平均涨跌幅%
                "median_zdf": 0.62,      # 涨跌幅中位数%
                "up_5pct_count": 450,    # 涨幅>5%家数
                "down_5pct_count": 120,  # 跌幅>5%家数
                "strong_type": "high"    # 情绪判定: high(强)/neutral(中性)/low(弱)
            }
        """
        try:
            pro = get_pro()
            # 按日行情统计（涨跌比）属于日频数据，训练模式下仍按训练日期取数
            target_date = (date or _now()).replace("-", "")
            today_str = _now()
            cache_key = "up_down_ratio_map"

            # 读取统一缓存文件（历史日期长期有效，用大 max_age）
            cached = read_cache(cache_key, max_age_hours=8760)
            if not isinstance(cached, dict):
                cached = {}

            # 命中缓存检查
            if target_date in cached:
                # 历史日期直接命中；当天数据检查 1 小时时效
                if target_date != today_str:
                    print(f"[涨跌比缓存命中] {target_date}")
                    return cached[target_date]
                # 当天数据：检查本地缓存写入时间是否超过 1 小时
                written_at = _db_cache_updated_at(cache_key)
                if written_at and (time.time() - written_at) / 3600 <= 1:
                    print(f"[涨跌比缓存命中] {target_date}")
                    return cached[target_date]
                # 当天缓存过期，移除后重新请求
                cached.pop(target_date, None)

            # 1. 获取全市场日线
            daily_df = safe_api_call(pro.daily, trade_date=target_date)
            if isinstance(daily_df, dict) and daily_df.get("error"):
                return daily_df
            if daily_df is None or daily_df.empty:
                return {"error": f"No daily data available for date {target_date}"}

            # 2. 统计涨跌分布
            pct_chg = daily_df['pct_chg'].astype(float)
            up_count = int((pct_chg > 0).sum())
            down_count = int((pct_chg < 0).sum())
            flat_count = int((pct_chg == 0).sum())
            total_count = len(pct_chg)

            up_5pct = int((pct_chg >= 5).sum())
            down_5pct = int((pct_chg <= -5).sum())
            up_7pct = int((pct_chg >= 7).sum())
            down_7pct = int((pct_chg <= -7).sum())

            avg_zdf = round(pct_chg.mean(), 2)
            median_zdf = round(pct_chg.median(), 2)

            # 3. 全市场成交额（daily 接口 amount 单位：千元 → 元）
            total_amount = round(daily_df['amount'].astype(float).sum() * 1000, 2)

            # 4. 获取涨跌停数据
            limit_up_count = 0
            limit_down_count = 0
            try:
                limit_df = safe_api_call(pro.limit_list, trade_date=target_date)
                if isinstance(limit_df, pd.DataFrame) and not limit_df.empty:
                    limit_up_count = int((limit_df['limit'] == 'U').sum())
                    limit_down_count = int((limit_df['limit'] == 'D').sum())
            except Exception:
                pass

            # 5. 计算情绪判定
            up_down_ratio = round(up_count / down_count, 2) if down_count > 0 else 999.0
            limit_ratio = round(limit_up_count / limit_down_count, 2) if limit_down_count > 0 else 999.0

            if up_down_ratio >= 2 and limit_up_count >= 50:
                strong_type = "high"
            elif up_down_ratio <= 0.5 or limit_down_count >= 30:
                strong_type = "low"
            else:
                strong_type = "neutral"
            
            # 6. 计算上涨占比
            up_ratio = round(up_count / total_count, 2) if total_count > 0 else 999.0
            result = {
                "date": target_date,
                "up_count": up_count,
                "down_count": down_count,
                "flat_count": flat_count,
                "total_count": total_count,
                "up_down_ratio": up_down_ratio,
                "up_in_total": up_ratio,
                "limit_up_count": limit_up_count,
                "limit_down_count": limit_down_count,
                "up_limit_ratio": limit_ratio,
                "total_amount": total_amount,
                "avg_zdf": avg_zdf,
                "median_zdf": median_zdf,
                "up_5pct_count": up_5pct,
                "down_5pct_count": down_5pct,
                "up_7pct_count": up_7pct,
                "down_7pct_count": down_7pct,
                "strong_type": strong_type,
            }

            # 补充到统一缓存文件并写入
            cached[target_date] = result
            write_cache(cache_key, cached)
            print(f"[涨跌比缓存更新] {target_date}，当前共 {len(cached)} 个日期")
            return result
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_up_down_ratio_batch(dates: List[str]) -> Dict[str, Any]:
        """批量获取多个交易日的市场涨跌比数据

        Args:
            dates: 交易日期数组 (YYYYMMDD 或 YYYY-MM-DD)

        Returns:
            {
                "20240101": { up_count, down_count, ... },
                "20240102": { up_count, down_count, ... },
                ...
            }
        """
        result = {}
        for date in dates:
            key = date.replace("-", "")
            # 逐日取数全市场行情，批量回看时容易撞上限流/超时；
            # 失败必须重试，否则该日缺失会让评分里的大盘维度整段不可用（训练窗口内尤其明显）
            data: Any = None
            last_err = ""
            for attempt in range(3):
                try:
                    data = TushareAPI.get_up_down_ratio(date=date)
                except Exception as e:
                    data = {"error": str(e)}
                if isinstance(data, dict) and data.get("error"):
                    last_err = str(data.get("error"))
                    if attempt < 2:
                        time.sleep(1.5 * (attempt + 1))
                    continue
                last_err = ""
                break
            if last_err:
                print(f"[涨跌比重试后仍失败] {key}: {last_err}")
                result[key] = {"error": last_err}
            else:
                result[key] = data
        return result

    @staticmethod
    def get_market_activity_stats(date: Optional[str] = None) -> Dict[str, Any]:
        """获取按流通市值分档的市场成交活跃度统计

        用于短线评分中"量能活跃度"的横向对比：默认用个股换手率 / 同市值档平均换手率
        （成交额受股价高低与流通盘大小干扰，换手率在同市值档内才可比；换手率缺失时评分侧会回退成交额口径）。
        市值分档与主力建仓评分保持一致：小盘(<50亿)、中盘(50~200亿)、大盘(>200亿)。

        支持磁盘缓存（market_activity_stats_map.json）：历史日期长期有效，当天数据缓存 1 小时。

        Args:
            date: 交易日期(YYYYMMDD)，不传则默认最近交易日

        Returns:
            {
                "date": "20240101",
                "tiers": {
                    "small": {"count": 2000, "avg_amount": 150000000.0, "median_amount": 120000000.0, "avg_turnover": 2.5},
                    "mid":   {"count": 1500, "avg_amount": 400000000.0, "median_amount": 380000000.0, "avg_turnover": 1.8},
                    "large": {"count": 300,  "avg_amount": 1200000000.0, "median_amount": 900000000.0, "avg_turnover": 1.2}
                },
                "total_count": 3800
            }
        """
        try:
            pro = get_pro()
            # 按日行情统计（市值档成交活跃度）属于日频数据，训练模式下仍按训练日期取数
            target_date = (date or _now()).replace("-", "")
            today_str = _now()
            cache_key = "market_activity_stats_map"

            # 读取统一缓存文件（历史日期长期有效）
            cached = read_cache(cache_key, max_age_hours=8760)
            if not isinstance(cached, dict):
                cached = {}

            # 命中缓存检查
            if target_date in cached:
                if target_date != today_str:
                    print(f"[市值档成交统计缓存命中] {target_date}")
                    return cached[target_date]
                # 当天数据：检查本地缓存写入时间是否超过 1 小时
                written_at = _db_cache_updated_at(cache_key)
                if written_at and (time.time() - written_at) / 3600 <= 1:
                    print(f"[市值档成交统计缓存命中] {target_date}")
                    return cached[target_date]
                cached.pop(target_date, None)

            # 1. 获取全市场每日指标（流通市值、换手率在 daily_basic；成交额在 daily）
            daily_basic = safe_api_call(pro.daily_basic, trade_date=target_date)
            if isinstance(daily_basic, dict) and daily_basic.get("error"):
                return daily_basic
            if daily_basic is None or daily_basic.empty:
                return {"error": f"No daily_basic data available for date {target_date}"}
            daily = safe_api_call(pro.daily, trade_date=target_date)
            if isinstance(daily, dict) and daily.get("error"):
                return daily
            if daily is None or daily.empty:
                return {"error": f"No daily data available for date {target_date}"}

            # 2. 清洗数据（circ_mv 单位: 万元；amount 单位: 千元），按 ts_code 合并成交额
            df = daily_basic[['ts_code', 'circ_mv', 'turnover_rate']].merge(
                daily[['ts_code', 'amount']], on='ts_code', how='inner'
            )
            df[['circ_mv', 'amount', 'turnover_rate']] = df[['circ_mv', 'amount', 'turnover_rate']].apply(
                pd.to_numeric, errors='coerce'
            )
            df = df.dropna(subset=['circ_mv', 'amount'])
            if df.empty:
                return {"error": f"No valid circ_mv/amount data for date {target_date}"}

            circ_mv_yi = df['circ_mv'] / 10000.0  # 流通市值（亿元）
            amount_yuan = df['amount'] * 1000.0    # 成交额（元）

            # 3. 按市值分档统计
            tiers = {}
            buckets = [
                ("small", circ_mv_yi < 50),
                ("mid", (circ_mv_yi >= 50) & (circ_mv_yi < 200)),
                ("large", circ_mv_yi >= 200),
            ]
            for name, mask in buckets:
                sub_amount = amount_yuan[mask]
                sub_turnover = df['turnover_rate'][mask]
                tiers[name] = {
                    "count": int(mask.sum()),
                    "avg_amount": round(float(sub_amount.mean()), 2) if len(sub_amount) else 0.0,
                    "median_amount": round(float(sub_amount.median()), 2) if len(sub_amount) else 0.0,
                    "avg_turnover": round(float(sub_turnover.mean()), 4) if len(sub_turnover) else 0.0,
                }

            result = {
                "date": target_date,
                "tiers": tiers,
                "total_count": int(len(df)),
            }

            # 4. 补充缓存
            cached[target_date] = result
            write_cache(cache_key, cached)
            print(f"[市值档成交统计缓存更新] {target_date}，当前共 {len(cached)} 个日期")
            return result
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 选股模块 - 步骤拆分接口 ------------------

    @staticmethod
    def filter_industries(trade_date: str, fund_flow_days: int = 5,
                          fund_flow_rank_pct: float = 0.3, min_return_5d: float = 2.0,
                          min_rs: float = 1.1, require_ma_bull: bool = True,
                          return_all: bool = False) -> Dict[str, Any]:
        """步骤1: 筛选值得投资的二级行业

        当 return_all=True 时返回所有行业（不过滤），并标记 passed 字段
        返回可 JSON 序列化的行业列表（不含内部 DataFrame 对象）
        """
        try:
            selector = StockSelector()
            config = IndustryFilterConfig(
                fund_flow_days=fund_flow_days,
                fund_flow_rank_pct=fund_flow_rank_pct,
                min_return_5d=min_return_5d,
                min_rs=min_rs,
                require_ma_bull=require_ma_bull,
            )
            df = selector.filter_industries(trade_date, config, return_all=return_all)
            if df.empty:
                return {"industries": [], "count": 0, "trade_date": trade_date}

            # 去掉不可序列化的 kline DataFrame 列
            result_df = df.drop(columns=['kline'], errors='ignore')
            records = df_to_records(result_df)
            return {"industries": records, "count": len(records), "trade_date": trade_date, "return_all": return_all}
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_industry_leaders(industry_code: str, trade_date: str, top_n: int = 10) -> Dict[str, Any]:
        """步骤2: 识别某行业的龙头股票

        对指定行业的所有成分股计算龙头得分，按得分降序返回前N只
        """
        try:
            selector = StockSelector()

            # 获取行业K线（供相关性计算使用）
            end_dt = datetime.strptime(trade_date, "%Y%m%d")
            start_dt = end_dt - timedelta(days=120)
            start_date = start_dt.strftime("%Y%m%d")
            kline = selector.get_industry_kline(industry_code, start_date, trade_date)

            # 获取该交易日的成分股（避免训练模式下的前视偏差）
            members = _get_sw_members_at(selector.pro, industry_code, trade_date)
            if members is None or members.empty:
                return {"leaders": [], "count": 0, "industry_code": industry_code}

            stock_scores = []
            for code in members['con_code']:
                score_info = selector.calc_stock_leader_score(code, trade_date, kline)
                if score_info:
                    # 去掉不可序列化的 kline DataFrame
                    score_info.pop('kline', None)
                    stock_scores.append(score_info)

            if not stock_scores:
                return {"leaders": [], "count": 0, "industry_code": industry_code}

            stock_df = pd.DataFrame(stock_scores).sort_values('leader_score', ascending=False)
            stock_df = stock_df.head(top_n)
            records = df_to_records(stock_df)
            return {
                "leaders": records,
                "count": len(records),
                "industry_code": industry_code,
                "trade_date": trade_date,
            }
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def risk_filter_stocks(trade_date: str, stocks: List[str],
                           min_circ_mv: float = 20, max_circ_mv: float = 800,
                           min_avg_amount: float = 5000, min_profit_growth: float = -30,
                           max_decline_from_high: float = 15,
                           require_above_ma250: bool = False) -> Dict[str, Any]:
        """步骤3: 对股票列表进行排雷过滤

        Args:
            stocks: ts_code 列表，如 ["000001.SZ", "600000.SH"]
        Returns:
            {"results": [{ts_code, passed, reason}], passed_count, count}
        """
        try:
            selector = StockSelector()
            config = StockFilterConfig(
                min_circ_mv=min_circ_mv,
                max_circ_mv=max_circ_mv,
                min_avg_amount=min_avg_amount,
                min_profit_growth=min_profit_growth,
                max_decline_from_high=max_decline_from_high,
                require_above_ma250=require_above_ma250,
            )
            results = []
            for ts_code in stocks:
                passed, reason = selector.risk_filter(ts_code, trade_date, config)
                results.append({
                    "ts_code": ts_code,
                    "passed": passed,
                    "reason": reason,
                })
            return {
                "results": results,
                "count": len(results),
                "passed_count": sum(1 for r in results if r['passed']),
                "trade_date": trade_date,
            }
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def check_buy_signals(trade_date: str, stocks: List[str],
                          strategy: str = "breakout", breakout_volume_ratio: float = 1.5,
                          callback_to_ma: str = "ma10", max_callback_depth: float = 8) -> Dict[str, Any]:
        """步骤4: 对股票列表检查买入信号

        Args:
            stocks: ts_code 列表
        Returns:
            {"results": [{ts_code, has_signal, signal_type, signal_detail}], signal_count, count}
        """
        try:
            selector = StockSelector()
            config = BuySignalConfig(
                strategy=strategy,
                breakout_volume_ratio=breakout_volume_ratio,
                callback_to_ma=callback_to_ma,
                max_callback_depth=max_callback_depth,
            )
            results = []
            for ts_code in stocks:
                has_signal, signal_type, signal_detail = selector.check_buy_signal(
                    ts_code, trade_date, config
                )
                results.append({
                    "ts_code": ts_code,
                    "has_signal": has_signal,
                    "signal_type": signal_type,
                    "signal_detail": signal_detail,
                })
            return {
                "results": results,
                "count": len(results),
                "signal_count": sum(1 for r in results if r['has_signal']),
                "trade_date": trade_date,
            }
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 涨跌停数据 ------------------

    @staticmethod
    def get_stock_alerts(date: Optional[str] = None) -> List[Dict[str, Any]]:
        """获取交易所异动提醒列表（stk_alert）

        stk_alert 返回字段：ts_code, name, start_date, end_date, type
        date 为空时取最新一批；训练模式由前端显式传入训练日（YYYYMMDD / YYYY-MM-DD）。
        """
        try:
            pro = get_pro()
            params: Dict[str, Any] = {}
            target = str(date or "").strip()
            if target:
                params["trade_date"] = target.replace("-", "")
            df = safe_api_call(pro.stk_alert, **params)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return []
            alerts: List[Dict[str, Any]] = []
            for _, row in df.iterrows():
                ts_code = str(row.get("ts_code", ""))
                alerts.append({
                    "ts_code": ts_code,
                    "code": ts_code.split(".")[0],
                    "name": str(row.get("name", "")),
                    "start_date": str(row.get("start_date", "")),
                    "end_date": str(row.get("end_date", "")),
                    "type": str(row.get("type", "")),
                })
            return alerts
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_limit_up_stocks(date: Optional[str] = None) -> List[Dict[str, Any]]:
        """获取涨停股票列表（limit_list，2000积分）

        limit_list 返回字段：ts_code, name, close, pct_chg, amp, fc_ratio, fl_ratio, 
        fd_amount, first_time, last_time, open_times, strth, limit
        """
        try:
            pro = get_pro()
            if date is None:
                date = _now()
            else:
                date = date.replace("-", "")
            df = safe_api_call(pro.limit_list, trade_date=date)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            stocks = []
            for _, row in df.iterrows():
                if str(row.get('limit', '')) == 'U':
                    # first_time/last_time 格式为 HHMMSS，转换为 HH:MM:SS
                    ft = str(row.get("first_time", ""))
                    lt = str(row.get("last_time", ""))
                    fbt = f"{ft[:2]}:{ft[2:4]}:{ft[4:]}" if len(ft) == 6 else ft
                    lbt = f"{lt[:2]}:{lt[2:4]}:{lt[4:]}" if len(lt) == 6 else lt
                    stocks.append({
                        "code": str(row.get("ts_code", "")).split('.')[0],
                        "name": str(row.get("name", "")),
                        "zx": _to_float(row.get("close", 0)),
                        "zdf": _to_float(row.get("pct_chg", 0)),
                        "lbc": 0,  # limit_list 无连板数字段
                        "fbt": fbt,
                        "lbt": lbt,
                        "zbc": _to_int(row.get("open_times", 0)),
                        "fbf": _to_float(row.get("fd_amount", 0)),
                    })
            return stocks
        except Exception as e:
            return {"error": str(e)}


    @staticmethod
    def get_limit_down_stocks(date: Optional[str] = None) -> List[Dict[str, Any]]:
        """获取跌停股票列表（limit_list，2000积分）"""
        try:
            pro = get_pro()
            if date is None:
                date = _now()
            else:
                date = date.replace("-", "")
            df = safe_api_call(pro.limit_list, trade_date=date)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            stocks = []
            for _, row in df.iterrows():
                if str(row.get('limit', '')) == 'D':
                    stocks.append({
                        "code": str(row.get("ts_code", "")).split('.')[0],
                        "name": str(row.get("name", "")),
                        "zx": _to_float(row.get("close", 0)),
                        "zdf": _to_float(row.get("pct_chg", 0)),
                        "dtdays": 0,  # limit_list 无连续跌停字段
                    })
            return stocks
        except Exception as e:
            return {"error": str(e)}


    @staticmethod
    def get_stock_company_info(code: str) -> Dict[str, Any]:
        try:
            pro = get_pro()
            ts_code = f"{code}.SH" if code.startswith('6') else f"{code}.SZ"
            df = safe_api_call(pro.stock_company, ts_code=ts_code, fields='ts_code,exchange,chairman,manager,secretary,reg_capital,setup_date,province,city,introduction,website,email,office,employees,main_business,business_scope')
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                # fallback 到旧版 stock_basics
                try:
                    basics = ts.get_stock_basics()
                    if basics is not None and code in basics.index:
                        row = basics.loc[code]
                        return {
                            "gsjs": "",
                            "sshy": str(row.get("industry", "")),
                            "dsz": "",
                            "zcdz": "",
                            "clrq": str(row.get("timeToMarket", "")),
                            "ssrq": str(row.get("timeToMarket", "")),
                        }
                except Exception:
                    pass
                return {"error": "No data"}
            row = df.iloc[0]
            return {
                "gsjs": str(row.get("introduction", "")),
                "sshy": "",
                "dsz": str(row.get("chairman", "")),
                "zcdz": str(row.get("office", "")),
                "clrq": str(row.get("setup_date", "")),
                "ssrq": "",
            }
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 新闻 ------------------

    @staticmethod
    def get_stock_news(code: str, page: int = 1, page_size: int = 20) -> List[Dict[str, Any]]:
        try:
            pro = get_pro()
            ts_code = f"{code}.SH" if code.startswith('6') else f"{code}.SZ"
            # 使用 major_news 接口（需要单独权限，fallback 到空列表）
            try:
                df = safe_api_call(pro.major_news, ts_code=ts_code, start_date=(_now_date() - timedelta(days=30)).strftime('%Y%m%d'), end_date=_now())
                if isinstance(df, pd.DataFrame) and not df.empty:
                    records = df_to_records(df)
                    start = (page - 1) * page_size
                    end = start + page_size
                    return records[start:end]
            except Exception:
                pass
            return []
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 研报 ------------------

    @staticmethod
    def get_research_reports(code: str) -> List[Dict[str, Any]]:
        try:
            pro = get_pro()
            ts_code = f"{code}.SH" if code.startswith('6') else f"{code}.SZ"
            df = safe_api_call(pro.report_rc, ts_code=ts_code)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return []
            reports = []
            for _, row in df.iterrows():
                reports.append({
                    "title": str(row.get("report_title", "")),
                    "author": str(row.get("author_name", "")),
                    "source": str(row.get("org_name", "")),
                    "time": str(row.get("report_date", "")),
                    "rating": str(row.get("em_rating_name", "")),
                })
            return reports
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 资金流向 ------------------

    @staticmethod
    def _calc_money_flow_from_row_dc_ind(row) -> Dict[str, Any]:
        """从 moneyflow_ind_dc（东财板块）数据行计算资金流向，所有金额统一返回为元

        moneyflow_ind_dc 返回的字段已经是净额（元），与 moneyflow_dc 类似：
        - buy_sm_amount: 小单净额（散户）
        - buy_md_amount: 中单净额（中户）
        - buy_lg_amount: 大单净额
        - buy_elg_amount: 超大单净额
        - net_amount: 主力净额 = buy_lg_amount + buy_elg_amount
        - net_amount_rate: 主力净流入占比
        """
        small_in = _to_float(row.get("buy_sm_amount", 0))
        medium_in = _to_float(row.get("buy_md_amount", 0))
        big_in = _to_float(row.get("buy_lg_amount", 0))
        super_big_in = _to_float(row.get("buy_elg_amount", 0))
        # 主力净流入 = 大单净额 + 超大单净额
        main_in = big_in + super_big_in
        # 主力净流入占比：优先使用接口返回的 net_amount_rate
        main_rate = _to_float(row.get("net_amount_rate", 0))
        # 如果 net_amount_rate 为 0 但主力不为 0，用反推计算
        if main_rate == 0 and main_in != 0:
            net_amount = _to_float(row.get("net_amount", 0))
            if net_amount != 0:
                net_amount_rate = _to_float(row.get("net_amount_rate", 0))
                if net_amount_rate != 0:
                    total_trade = abs(net_amount / net_amount_rate * 100)
                    main_rate = round(main_in / total_trade * 100, 2) if total_trade > 0 else 0
        # 总成交额（所有分档金额绝对值之和，用于计算净流入率）
        total_amount = abs(small_in) + abs(medium_in) + abs(big_in) + abs(super_big_in)
        return {
            "main_in": round(main_in, 2),
            "small_in": round(small_in, 2),
            "medium_in": round(medium_in, 2),
            "big_in": round(big_in, 2),
            "super_big_in": round(super_big_in, 2),
            "main_rate": main_rate,
            "total_amount": round(total_amount, 2),
        }

    @staticmethod
    def _calc_money_flow_from_row_ts(row) -> Dict[str, Any]:
        """从 tushare 经典 moneyflow 数据行计算资金流向（有历史数据，训练模式回看历史日期时使用）

        moneyflow 返回的是「买入额 / 卖出额」（万元），需要买-卖得到净额，金额统一返回为元：
        - 散户(小单) = buy_sm_amount - sell_sm_amount
        - 中户(中单) = buy_md_amount - sell_md_amount
        - 大单      = buy_lg_amount - sell_lg_amount
        - 超大单    = buy_elg_amount - sell_elg_amount
        - 主力      = 大单 + 超大单
        """
        multiplier = 10000  # moneyflow 金额单位为万元
        buy_sm = _to_float(row.get("buy_sm_amount", 0))
        sell_sm = _to_float(row.get("sell_sm_amount", 0))
        buy_md = _to_float(row.get("buy_md_amount", 0))
        sell_md = _to_float(row.get("sell_md_amount", 0))
        buy_lg = _to_float(row.get("buy_lg_amount", 0))
        sell_lg = _to_float(row.get("sell_lg_amount", 0))
        buy_elg = _to_float(row.get("buy_elg_amount", 0))
        sell_elg = _to_float(row.get("sell_elg_amount", 0))
        small_in = (buy_sm - sell_sm) * multiplier
        medium_in = (buy_md - sell_md) * multiplier
        big_in = (buy_lg - sell_lg) * multiplier
        super_big_in = (buy_elg - sell_elg) * multiplier
        main_in = big_in + super_big_in
        total_amount = (buy_sm + sell_sm + buy_md + sell_md + buy_lg + sell_lg + buy_elg + sell_elg) * multiplier
        main_rate = round(main_in / total_amount * 100, 2) if total_amount > 0 else 0
        return {
            "main_in": round(main_in, 2),
            "small_in": round(small_in, 2),
            "medium_in": round(medium_in, 2),
            "big_in": round(big_in, 2),
            "super_big_in": round(super_big_in, 2),
            "main_rate": main_rate,
            "total_amount": round(total_amount, 2),
        }

    @staticmethod
    def _calc_money_flow_from_row_dc(row) -> Dict[str, Any]:
        """从 moneyflow_dc（东财个股）数据行计算资金流向，所有金额统一返回为元

        moneyflow_dc 返回的字段已经是净额（万元），不需要买入-卖出计算：
        - buy_sm_amount: 小单净额（散户）
        - buy_md_amount: 中单净额（中户）
        - buy_lg_amount: 大单净额
        - buy_elg_amount: 超大单净额
        - net_amount: 主力净额 = buy_lg_amount + buy_elg_amount
        - net_amount_rate: 主力净流入占比
        """
        multiplier = 10000  # moneyflow_dc 金额单位为万元
        small_in = _to_float(row.get("buy_sm_amount", 0)) * multiplier
        medium_in = _to_float(row.get("buy_md_amount", 0)) * multiplier
        big_in = _to_float(row.get("buy_lg_amount", 0)) * multiplier
        super_big_in = _to_float(row.get("buy_elg_amount", 0)) * multiplier
        # 主力净流入 = 大单净额 + 超大单净额
        main_in = big_in + super_big_in
        # 主力净流入占比：优先使用接口返回的 net_amount_rate
        main_rate = _to_float(row.get("net_amount_rate", 0))
        # 如果 net_amount_rate 为 0 但主力不为 0，用反推计算
        if main_rate == 0 and main_in != 0:
            net_amount = _to_float(row.get("net_amount", 0)) * multiplier
            if net_amount != 0:
                net_amount_rate = _to_float(row.get("net_amount_rate", 0))
                if net_amount_rate != 0:
                    total_trade = abs(net_amount / net_amount_rate * 100)
                    main_rate = round(main_in / total_trade * 100, 2) if total_trade > 0 else 0
        # 总成交额（所有分档金额绝对值之和，用于计算净流入率）
        total_amount = abs(small_in) + abs(medium_in) + abs(big_in) + abs(super_big_in)
        return {
            "main_in": round(main_in, 2),
            "small_in": round(small_in, 2),
            "medium_in": round(medium_in, 2),
            "big_in": round(big_in, 2),
            "super_big_in": round(super_big_in, 2),
            "main_rate": main_rate,
            "total_amount": round(total_amount, 2),
        }

    @staticmethod
    def _get_money_flow_single_day(pro, code: str, trade_date: str) -> Dict[str, Any]:
        """获取单日资金流向数据，所有金额统一返回为元"""
        if code.startswith("BK") or code.startswith("90."):
            # 板块资金流向：东财 moneyflow_ind_dc，金额单位已经是元
            ts_code = f"{code}.DC" if not code.endswith(".DC") else code
            df = safe_api_call(pro.moneyflow_ind_dc, ts_code=ts_code, trade_date=trade_date)
            if isinstance(df, dict) and df.get("error"):
                return None
            if df is None or df.empty:
                return None
            row = df.iloc[0]
            return TushareAPI._calc_money_flow_from_row_dc_ind(row)
        else:
            # 个股资金流向：东财 moneyflow_dc，字段为净额（万元），数据与东方财富APP一致
            ts_code = f"{code}.SH" if code.startswith('6') else f"{code}.SZ"
            df = safe_api_call(pro.moneyflow_dc, ts_code=ts_code, start_date=trade_date, end_date=trade_date)
            if isinstance(df, dict) and df.get("error"):
                return None
            if df is None or df.empty:
                return None
            row = df.iloc[0]
            return TushareAPI._calc_money_flow_from_row_dc(row)

    @staticmethod
    def get_money_flow(code: str, days: Optional[int] = None, trade_date: Optional[str] = None) -> Dict[str, Any]:
        """获取资金流向：
        - 个股用 moneyflow_dc（东财个股），字段为净额（万元），数据与东方财富APP一致
        - 板块用 moneyflow_ind_dc（东财板块），字段为买入/卖出金额（元）

        moneyflow_dc 返回字段（净额）：
        buy_sm_amount(小单净额), buy_md_amount(中单净额),
        buy_lg_amount(大单净额), buy_elg_amount(超大单净额),
        net_amount(主力净额), net_amount_rate(主力净流入占比)

        当 days 参数指定时，返回最近 N 个交易日的资金流向数据，按主力/散户分类汇总：
        - 主力 = 大单 + 超大单
        - 散户 = 小单
        返回字段包含：
        - main_1d / main_3d / main_5d / main_10d / main_20d: 各周期的主力净流入
        - retail_1d / retail_3d / retail_5d / retail_10d / retail_20d: 各周期的散户净流入
        - detail_dates: 每日明细的日期列表
        - detail_main: 每日主力净流入列表
        - detail_retail: 每日散户净流入列表

        trade_date 指定时（如训练模式），所有时间窗口以该交易日为终点，
        不会使用该日期之后的行情数据，保证指标不包含未来数据。
        """
        try:
            pro = get_pro()
            # 训练模式：以指定交易日为终点（支持 YYYYMMDD / YYYY-MM-DD）
            today = (trade_date or _now()).replace('-', '').replace('/', '')

            # 判断板块/个股
            is_board = code.startswith("BK") or code.startswith("90.")
            # 个股也用东财数据源（moneyflow_dc），与东方财富APP一致
            source = "dc"

            # 数据库缓存（meta.db/api_cache）：按「个股/板块 + 代码 + 周期 + 截止交易日」缓存。
            # 历史交易日的数据不会变化 → 长期复用；真实当天（盘中）资金流仍可能更新 → 1 小时时效。
            # 训练模式下 _now() 为训练日期，属于历史日期，因此训练日结果可长期复用。
            # v2：dc 覆盖不足时用经典 moneyflow 补早段（旧键里的结果可能只有近一年），
            # 换 key 让旧缓存自然失效，避免继续命中「早段没有资金流」的老结果
            cache_key = f"moneyflow_v2_{'ind' if is_board else 'stock'}_{code}_{days or 0}_{today}"
            cached = read_cache(cache_key, max_age_hours=8760)
            if isinstance(cached, dict) and not cached.get("error"):
                if today != _real_today_str():
                    print(f"[资金流缓存命中] {cache_key}")
                    return cached
                written_at = _db_cache_updated_at(cache_key)
                if written_at and (time.time() - written_at) / 3600 <= 1:
                    print(f"[资金流缓存命中] {cache_key}")
                    return cached

            if days:
                # days 是「交易日」口径，换算成请求的自然日区间要 ×1.5（250 交易日 ≈ 365 自然日），
                # 再多留 45 天缓冲。原写法直接按自然日回退 days+45 天，请求两年多的窗口时
                # 实际只拿到最近一年多，更早的交易日没有资金流 → 评分行 moneyScore = null。
                start_date = (
                    datetime.strptime(today, '%Y%m%d')
                    - timedelta(days=int(days * 1.5) + 45)
                ).strftime('%Y%m%d')

                rows_src: List[Tuple[Any, str]] = []
                if is_board:
                    ts_code = f"{code}.DC" if not code.endswith(".DC") else code
                    df = safe_api_call(pro.moneyflow_ind_dc, ts_code=ts_code, start_date=start_date, end_date=today)
                    if isinstance(df, dict) and df.get("error"):
                        return df
                    if df is None or df.empty:
                        return {"error": "No data"}
                    rows_src = [(row, "dc") for _, row in df.sort_values('trade_date').iterrows()]
                else:
                    ts_code = f"{code}.SH" if code.startswith('6') else f"{code}.SZ"
                    df = safe_api_call(pro.moneyflow_dc, ts_code=ts_code, start_date=start_date, end_date=today)
                    if isinstance(df, dict) and df.get("error"):
                        return df
                    dc_rows: List[Tuple[Any, str]] = []
                    if isinstance(df, pd.DataFrame) and not df.empty:
                        dc_rows = [(row, "dc") for _, row in df.sort_values('trade_date').iterrows()]

                    # 东财资金流（moneyflow_dc）只覆盖近期（约 360 个交易日），而回测/训练要回看一两年：
                    # 此时 dc 返回的是「非空但更短」的一段，旧逻辑只在返回空表时才回退，
                    # 导致更早的交易日整段没有资金流（评分行的 moneyScore = null，被 --complete-only 丢弃）。
                    # 这里改为：dc 的起点晚于请求起点时，用经典 moneyflow（历史完整）补齐早段。
                    earliest = ""
                    if dc_rows:
                        earliest = _standardize_date(dc_rows[0][0].get('trade_date', '')).replace('-', '')
                    gap_end = ""
                    if not earliest:
                        gap_end = today
                    elif earliest > start_date:
                        gap_end = (datetime.strptime(earliest, '%Y%m%d') - timedelta(days=1)).strftime('%Y%m%d')
                    # 缺口不足 10 个自然日（周末/长假）不值得多请求一次
                    if gap_end and (
                        not earliest
                        or (
                            datetime.strptime(gap_end, '%Y%m%d')
                            - datetime.strptime(start_date, '%Y%m%d')
                        ).days >= 10
                    ):
                        mf = safe_api_call(
                            pro.moneyflow, ts_code=ts_code, start_date=start_date, end_date=gap_end
                        )
                        if isinstance(mf, pd.DataFrame) and not mf.empty:
                            print(
                                f"[资金流] moneyflow_dc 起步 {earliest or '空'} 晚于请求 {start_date}，"
                                f"用 moneyflow 补齐 {start_date}~{gap_end}: {ts_code}"
                            )
                            rows_src = [(row, "ts") for _, row in mf.sort_values('trade_date').iterrows()]
                    rows_src += dc_rows
                    if not rows_src:
                        return {"error": "No data"}

                # 按交易日去重（同一天以先到的 ts 早段 / 后到的 dc 为准）、升序，取最近 days 条
                merged: Dict[str, Tuple[Any, str]] = {}
                for row, src in rows_src:
                    date_str = _standardize_date(row.get('trade_date', ''))
                    if date_str:
                        merged[date_str] = (row, src)
                if not merged:
                    return {"error": "No data"}
                dates_sorted = sorted(merged)[-days:]
                if len({src for _, src in merged.values()}) > 1:
                    source = "dc+ts"
                elif all(src == "ts" for _, src in merged.values()):
                    source = "ts"

                # 计算每日数据：早段（ts）用 _calc_money_flow_from_row_ts，近期（dc）用 dc 口径，
                # 板块用 _calc_money_flow_from_row_dc_ind
                daily_data = []
                for date_str in dates_sorted:
                    row, src = merged[date_str]
                    if src == "ts":
                        day_data = TushareAPI._calc_money_flow_from_row_ts(row)
                    elif is_board:
                        day_data = TushareAPI._calc_money_flow_from_row_dc_ind(row)
                    else:
                        day_data = TushareAPI._calc_money_flow_from_row_dc(row)
                    day_data["trade_date"] = date_str
                    daily_data.append(day_data)

                if not daily_data:
                    return {"error": "No data for any trading day"}

                # 获取每日收盘价（用于计算平均成本）
                close_prices = []
                if not is_board:
                    try:
                        first_date = daily_data[0]["trade_date"].replace('-', '')
                        last_date = daily_data[-1]["trade_date"].replace('-', '')
                        daily_df = safe_api_call(pro.daily, ts_code=ts_code, start_date=first_date, end_date=last_date)
                        if daily_df is not None and not daily_df.empty:
                            daily_df = daily_df.sort_values('trade_date', ascending=True).reset_index(drop=True)
                            price_map = {}
                            for _, row in daily_df.iterrows():
                                date_str_p = _standardize_date(row.get('trade_date', ''))
                                price_map[date_str_p] = _to_float(row.get('close', 0))
                            close_prices = [price_map.get(d.get("trade_date", ""), 0) for d in daily_data]
                    except Exception:
                        close_prices = [0] * len(daily_data)

                # 计算各周期的累计值（1日/3日/5日/10日/20日）
                def sum_period(data_list, n):
                    """取最近 n 天的累计，返回 (主力, 散户, 中户)"""
                    subset = data_list[-n:] if len(data_list) >= n else data_list
                    main_sum = sum(d.get("main_in", 0) for d in subset)
                    retail_sum = sum(d.get("small_in", 0) for d in subset)
                    medium_sum = sum(d.get("medium_in", 0) for d in subset)
                    return main_sum, retail_sum, medium_sum

                def avg_cost_period(n):
                    """取最近 n 天的平均收盘价"""
                    if not close_prices or n > len(close_prices):
                        return 0
                    subset = close_prices[-n:]
                    valid = [p for p in subset if p > 0]
                    return round(sum(valid) / len(valid), 2) if valid else 0

                main_1d, retail_1d, medium_1d = sum_period(daily_data, 1)
                main_3d, retail_3d, medium_3d = sum_period(daily_data, 3)
                main_5d, retail_5d, medium_5d = sum_period(daily_data, 5)
                main_10d, retail_10d, medium_10d = sum_period(daily_data, 10)
                main_20d, retail_20d, medium_20d = sum_period(daily_data, 20)

                # 最新一日的详细分档数据
                latest = daily_data[-1]

                result = {
                    "source": source,
                    # 各周期主力净流入
                    "main_1d": round(main_1d, 2),
                    "main_3d": round(main_3d, 2),
                    "main_5d": round(main_5d, 2),
                    "main_10d": round(main_10d, 2),
                    "main_20d": round(main_20d, 2),
                    # 各周期散户净流入
                    "retail_1d": round(retail_1d, 2),
                    "retail_3d": round(retail_3d, 2),
                    "retail_5d": round(retail_5d, 2),
                    "retail_10d": round(retail_10d, 2),
                    "retail_20d": round(retail_20d, 2),
                    # 各周期中户净流入
                    "medium_1d": round(medium_1d, 2),
                    "medium_3d": round(medium_3d, 2),
                    "medium_5d": round(medium_5d, 2),
                    "medium_10d": round(medium_10d, 2),
                    "medium_20d": round(medium_20d, 2),
                    # 各周期平均成本（收盘价均值）
                    "avg_cost_1d": avg_cost_period(1),
                    "avg_cost_3d": avg_cost_period(3),
                    "avg_cost_5d": avg_cost_period(5),
                    "avg_cost_10d": avg_cost_period(10),
                    "avg_cost_20d": avg_cost_period(20),
                    # 最新一日的分档数据
                    "main_in": latest.get("main_in", 0),
                    "small_in": latest.get("small_in", 0),
                    "medium_in": latest.get("medium_in", 0),
                    "big_in": latest.get("big_in", 0),
                    "super_big_in": latest.get("super_big_in", 0),
                    "main_rate": latest.get("main_rate", 0),
                    # 每日明细
                    "detail_dates": [d.get("trade_date", "") for d in daily_data],
                    "detail_main": [round(d.get("main_in", 0), 2) for d in daily_data],
                    "detail_retail": [round(d.get("small_in", 0), 2) for d in daily_data],
                    "detail_medium": [round(d.get("medium_in", 0), 2) for d in daily_data],
                    "detail_amount": [round(d.get("total_amount", 0), 2) for d in daily_data],
                    "total_amount_20d": round(sum(d.get("total_amount", 0) for d in daily_data), 2),
                }
                write_cache(cache_key, result)
                return result

            # 无 days 参数：保持向后兼容，只返回当日数据
            day_data = TushareAPI._get_money_flow_single_day(pro, code, today)
            if day_data is None:
                return {"error": "No data"}
            day_data["source"] = source
            write_cache(cache_key, day_data)
            return day_data

        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_money_flow_batch(codes: Optional[List[str]] = None, days: Optional[int] = None, trade_date: Optional[str] = None) -> Dict[str, Any]:
        """批量获取多只个股的资金流向（内部逐只复用 get_money_flow，命中各自的数据库缓存）

        返回 {股票代码: 资金流向}。训练周期预计算短线评分时使用：
        一次进程启动即可取回全部标的的资金流，避免为每只股票各启动一次 python 进程。
        """
        result: Dict[str, Any] = {}
        if not codes:
            return result
        from concurrent.futures import ThreadPoolExecutor, as_completed

        def fetch_one(code: str) -> Tuple[str, Any]:
            try:
                return code, TushareAPI.get_money_flow(code, days, trade_date)
            except Exception as e:  # pragma: no cover
                return code, {"error": str(e)}

        # 并发数控制在 6，避免触发 Tushare 限流
        with ThreadPoolExecutor(max_workers=6) as executor:
            future_map = {executor.submit(fetch_one, c): c for c in codes}
            for future in as_completed(future_map):
                code, data = future.result()
                result[code] = data
        print(f"[资金流批量] {len(codes)} 只完成")
        return result

    @staticmethod
    def get_market_activity_stats_batch(dates: Optional[List[str]] = None) -> Dict[str, Any]:
        """批量获取多个交易日的市值档成交活跃度（复用 get_market_activity_stats 及其按日期缓存）"""
        result: Dict[str, Any] = {}
        for d in (dates or []):
            key = str(d).replace('-', '').replace('/', '')
            try:
                result[key] = TushareAPI.get_market_activity_stats(key)
            except Exception as e:  # pragma: no cover
                result[key] = {"error": str(e)}
        print(f"[市值档统计批量] {len(result)} 天完成")
        return result

    # ------------------ 股票基础信息（上市日期）------------------

    @staticmethod
    def get_stock_list_dates(codes: Optional[List[str]] = None) -> Dict[str, Any]:
        """批量获取股票上市日期（YYYYMMDD）

        返回 {代码: 上市日期}；codes 传 6 位代码（如 001221）或 ts_code（001221.SZ）均可，
        不传则返回全部股票。

        数据取自 meta.db/stock_basic（与名称/行业同一份缓存：7 天内新鲜，过期自动向上游刷新）。
        训练 / 回测按「历史交易日」评分时，先用它剔除评分基准日尚未上市的股票，
        避免对这些没有行情的股票反复取数并刷出「数据源未返回 daily 数据」的错误日志。
        """
        try:
            # 复用名称/行业映射的取数逻辑，顺带保证 stock_basic 表是新鲜的
            _get_stock_basic_maps()
            rows = _db_load_stock_basic()
            want = {str(c).strip() for c in (codes or []) if str(c).strip()}
            result: Dict[str, Any] = {}
            for r in rows:
                symbol = str(r.get("symbol") or "").strip()
                ts_code = str(r.get("ts_code") or "").strip()
                list_date = str(r.get("list_date") or "").replace("-", "").replace("/", "").strip()
                if not list_date or len(list_date) < 8:
                    continue
                if want and symbol not in want and ts_code not in want:
                    continue
                if symbol:
                    result[symbol] = list_date
                if ts_code:
                    result[ts_code] = list_date
            print(f"[上市日期] 返回 {len(result)} 条（请求 {len(want) if want else '全部'}）")
            return result
        except Exception as e:
            print(f"[上市日期读取失败] {e}")
            return {}

    # ------------------ 短线评分「时间序列」缓存（按个股，一条序列含多个交易日）------------------

    @staticmethod
    def get_short_term_score_series_batch(
        codes: Optional[List[str]] = None,
        source: Any = None,
        version: Any = None,
        dates: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """批量读取多只股票的短线评分时间序列

        返回 {股票代码: {交易日(YYYYMMDD): 评分行}}，未命中的股票返回空字典。

        与「按交易日分桶」（一天一条、值含全市场）不同，这里按个股存储，评分像K线一样
        成为该股票的一条时间序列：预计算一次写入整段训练窗口，之后列表 / 详情页按
        「评分基准日」在序列里取点即可，读写次数从 O(交易日数) 降为 O(股票数/批次)。

        Args:
            version: 评分行结构版本（TS 侧 SCORE_ROW_VERSION）。传入时只返回该版本的行，
                与列表读取侧的版本判定保持一致。否则版本升级后，预计算的「已覆盖」判断
                会认为旧版本行仍然有效而跳过重算，列表侧却全部判为未命中并重新取数（表现为
                「预计算秒完成、点短线评分却依然很慢」）。
            dates: 只返回这些交易日的行（YYYYMMDD / YYYY-MM-DD）；为空表示整条序列。
                列表实际只用「当前评分基准日 + 近 N 日历史列」，整段训练窗口的序列
                可能有几十 MB（股票数 × 交易日数 × 单行），全量传回渲染进程本身就很慢，
                因此必须按需取点。
        """
        targets = {str(d).replace('-', '').replace('/', '') for d in (dates or []) if d}
        result: Dict[str, Any] = {}
        try:
            for c in codes or []:
                code = str(c)
                cached = read_cache(_short_term_score_series_key(code, source), max_age_hours=8760)
                rows = cached.get("rows") if isinstance(cached, dict) else None
                if isinstance(rows, dict) and targets:
                    rows = {
                        d: r
                        for d, r in rows.items()
                        if str(d).replace('-', '').replace('/', '') in targets
                    }
                if isinstance(rows, dict) and version is not None:
                    rows = {
                        d: r
                        for d, r in rows.items()
                        if isinstance(r, dict) and r.get("v") == version
                    }
                result[code] = rows if isinstance(rows, dict) else {}
            hit = sum(1 for v in result.values() if v)
            print(f"[短线评分序列读取] {len(result)} 只，命中 {hit} 只")
        except Exception as e:
            print(f"[短线评分序列读取失败] {e}")
        return result

    @staticmethod
    def save_short_term_score_series_batch(
        stocks: Optional[Dict[str, Any]] = None, source: Any = None
    ) -> Dict[str, Any]:
        """批量写入多只股票的短线评分时间序列（按交易日合并，不影响其它交易日 / 其它股票）

        Args:
            stocks: {股票代码: {交易日(YYYYMMDD / YYYY-MM-DD): 评分行}}
            source: K线数据源标识，参与缓存 key

        Returns:
            {股票代码: 该股序列累计天数}
        """
        out: Dict[str, Any] = {}
        try:
            for code, new_rows in (stocks or {}).items():
                if not isinstance(new_rows, dict) or not new_rows:
                    continue
                c = str(code)
                cache_key = _short_term_score_series_key(c, source)
                cached = read_cache(cache_key, max_age_hours=8760)
                rows = cached.get("rows") if isinstance(cached, dict) else None
                if not isinstance(rows, dict):
                    rows = {}
                for d, row in new_rows.items():
                    if not d:
                        continue
                    rows[str(d).replace('-', '').replace('/', '')] = row
                write_cache(
                    cache_key,
                    {"code": c, "source": str(source) if source is not None else None, "rows": rows},
                )
                out[c] = len(rows)
            print(f"[短线评分序列写入] {len(out)} 只")
        except Exception as e:
            print(f"[短线评分序列写入失败] {e}")
            return {"error": str(e)}
        return out

    @staticmethod
    def clear_short_term_score_series_batch(
        codes: Optional[List[str]] = None,
        dates: Optional[List[str]] = None,
        source: Any = None,
    ) -> Dict[str, Any]:
        """删除多只股票评分序列中指定交易日的行（dates 为空表示清空整条序列）。

        用途：「预计算训练评分」选择忽略缓存、整段窗口重算时，先把窗口内已有结果清掉，
        避免重算后仍残留旧版本 / 旧数据算出的评分行（这些行会被覆盖判定当成「已覆盖」，
        导致增量补算跳过、列表一直显示旧分数或「未覆盖」）。
        """
        out: Dict[str, Any] = {}
        try:
            targets = {
                str(d).replace('-', '').replace('/', '')
                for d in (dates or [])
                if d
            }
            for c in (codes or []):
                code = str(c)
                cache_key = _short_term_score_series_key(code, source)
                cached = read_cache(cache_key, max_age_hours=8760)
                rows = cached.get("rows") if isinstance(cached, dict) else None
                if not isinstance(rows, dict) or not rows:
                    continue
                if targets:
                    rows = {
                        d: r for d, r in rows.items()
                        if str(d).replace('-', '').replace('/', '') not in targets
                    }
                else:
                    rows = {}
                write_cache(
                    cache_key,
                    {"code": code, "source": str(source) if source is not None else None, "rows": rows},
                )
                out[code] = len(rows)
            print(f"[短线评分序列清理] {len(out)} 只（删除 {len(targets)} 个交易日）")
        except Exception as e:
            print(f"[短线评分序列清理失败] {e}")
            return {"error": str(e)}
        return out

    @staticmethod
    def get_short_term_score_series_summary(
        codes: Optional[List[str]] = None,
        dates: Optional[List[str]] = None,
        source: Any = None,
        version: Any = None,
    ) -> Dict[str, Any]:
        """检查多只股票的评分序列对指定交易日的覆盖情况

        返回 {交易日(YYYYMMDD): 该日仍缺失的股票数}，用于预计算只补算缺口。
        version（评分行结构版本）会一并传入序列读取：只统计版本一致的行，避免旧版本行
        让预计算误判「已覆盖」而跳过重算（列表侧按当前版本读取会全部未命中）。
        """
        series = TushareAPI.get_short_term_score_series_batch(codes, source, version, dates)
        result: Dict[str, Any] = {}
        code_list = [str(c) for c in (codes or [])]
        for d in dates or []:
            target = str(d).replace('-', '').replace('/', '')
            result[target] = sum(1 for c in code_list if target not in (series.get(c) or {}))
        return result

    # ------------------ 板块短线评分「时间序列」缓存（按板块，一条序列含多个交易日）------------------

    @staticmethod
    def get_board_score_series_batch(
        codes: Optional[List[str]] = None,
        source: Any = None,
        version: Any = None,
        dates: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """批量读取多个板块的短线评分时间序列

        返回 {板块代码: {交易日(YYYYMMDD): 评分行}}，未命中的板块返回空字典。
        与个股评分序列（short_term_score_series_*）分开存储，互不影响。

        Args:
            version: 评分行结构版本（TS 侧 BOARD_SCORE_ROW_VERSION）。传入时只返回该版本的行，
                避免评分口径调整后继续用旧行（否则预计算会误判「已覆盖」而跳过重算）。
            dates: 只返回这些交易日的行；为空表示整条序列。
        """
        targets = {str(d).replace('-', '').replace('/', '') for d in (dates or []) if d}
        result: Dict[str, Any] = {}
        try:
            for c in codes or []:
                code = str(c)
                cached = read_cache(_board_score_series_key(code, source), max_age_hours=8760)
                rows = cached.get("rows") if isinstance(cached, dict) else None
                if isinstance(rows, dict) and targets:
                    rows = {
                        d: r
                        for d, r in rows.items()
                        if str(d).replace('-', '').replace('/', '') in targets
                    }
                if isinstance(rows, dict) and version is not None:
                    rows = {
                        d: r
                        for d, r in rows.items()
                        if isinstance(r, dict) and r.get("v") == version
                    }
                result[code] = rows if isinstance(rows, dict) else {}
            hit = sum(1 for v in result.values() if v)
            print(f"[板块评分序列读取] {len(result)} 个，命中 {hit} 个")
        except Exception as e:
            print(f"[板块评分序列读取失败] {e}")
        return result

    @staticmethod
    def save_board_score_series_batch(
        stocks: Optional[Dict[str, Any]] = None, source: Any = None
    ) -> Dict[str, Any]:
        """批量写入多个板块的短线评分时间序列（按交易日合并，不影响其它交易日 / 其它板块）

        Args:
            stocks: {板块代码: {交易日(YYYYMMDD / YYYY-MM-DD): 评分行}}
            source: K线数据源标识，参与缓存 key

        Returns:
            {板块代码: 该板块序列累计天数}
        """
        out: Dict[str, Any] = {}
        try:
            for code, new_rows in (stocks or {}).items():
                if not isinstance(new_rows, dict) or not new_rows:
                    continue
                c = str(code)
                cache_key = _board_score_series_key(c, source)
                cached = read_cache(cache_key, max_age_hours=8760)
                rows = cached.get("rows") if isinstance(cached, dict) else None
                if not isinstance(rows, dict):
                    rows = {}
                for d, row in new_rows.items():
                    if not d:
                        continue
                    rows[str(d).replace('-', '').replace('/', '')] = row
                write_cache(
                    cache_key,
                    {"code": c, "source": str(source) if source is not None else None, "rows": rows},
                )
                out[c] = len(rows)
            print(f"[板块评分序列写入] {len(out)} 个")
        except Exception as e:
            print(f"[板块评分序列写入失败] {e}")
            return {"error": str(e)}
        return out

    @staticmethod
    def get_board_score_series_summary(
        codes: Optional[List[str]] = None,
        dates: Optional[List[str]] = None,
        source: Any = None,
        version: Any = None,
    ) -> Dict[str, Any]:
        """检查多个板块的评分序列对指定交易日的覆盖情况

        返回 {交易日(YYYYMMDD): 该日仍缺失的板块数}，用于训练周期预计算只补算缺口。
        """
        series = TushareAPI.get_board_score_series_batch(codes, source, version, dates)
        result: Dict[str, Any] = {}
        code_list = [str(c) for c in (codes or [])]
        for d in dates or []:
            target = str(d).replace('-', '').replace('/', '')
            result[target] = sum(1 for c in code_list if target not in (series.get(c) or {}))
        return result

    @staticmethod
    def calc_board_money_flow_score(money_flow: Dict[str, Any]) -> Dict[str, Any]:
        """板块资金流向评分模型

        针对板块的资金流向进行多维度评分，满分100分。

        评分维度：
        1. 主力资金强度(30分)：基于主力净流入率和绝对金额
        2. 主力/散户背离(25分)：主力流入同时散户流出的背离程度
        3. 资金趋势持续性(20分)：近期主力流入趋势加速情况
        4. 流入连续性(15分)：主力连续流入天数
        5. 短期风险预警(10分)：5日主力流出风险扣分

        Args:
            money_flow: get_money_flow() 返回的资金流向数据字典

        Returns:
            评分结果字典，包含总分、等级、各维度得分
        """
        if not money_flow or isinstance(money_flow, dict) and money_flow.get("error"):
            return {"score": 0, "grade": "D", "error": "数据不可用"}

        def _f(v):
            try:
                return float(v) if v is not None else 0.0
            except (ValueError, TypeError):
                return 0.0

        main_1d = _f(money_flow.get("main_1d", 0))
        main_3d = _f(money_flow.get("main_3d", 0))
        main_5d = _f(money_flow.get("main_5d", 0))
        main_10d = _f(money_flow.get("main_10d", 0))
        main_20d = _f(money_flow.get("main_20d", 0))
        retail_20d = _f(money_flow.get("retail_20d", 0))
        retail_10d = _f(money_flow.get("retail_10d", 0))
        retail_5d = _f(money_flow.get("retail_5d", 0))
        main_rate = _f(money_flow.get("main_rate", 0))
        total_amount_20d = _f(money_flow.get("total_amount_20d", 0))
        detail_main = money_flow.get("detail_main", [])
        detail_retail = money_flow.get("detail_retail", [])

        # ============ 维度1: 主力资金强度 (满分30) ============
        dim1_score = 0.0

        # 1a. 主力净流入率得分 (15分)
        if main_rate >= 10:
            dim1_score += 15
        elif main_rate >= 5:
            dim1_score += 12
        elif main_rate >= 2:
            dim1_score += 8
        elif main_rate >= 1:
            dim1_score += 4
        elif main_rate > 0:
            dim1_score += 2

        # 1b. 绝对金额得分 (15分)
        if main_20d >= 50e8:
            dim1_score += 15
        elif main_20d >= 10e8:
            dim1_score += 12
        elif main_20d >= 5e8:
            dim1_score += 8
        elif main_20d >= 1e8:
            dim1_score += 5
        elif main_20d > 0:
            dim1_score += 2

        # ============ 维度2: 主力/散户背离度 (满分25) ============
        dim2_score = 0.0

        # 2a. 20日背离程度 (15分)
        if main_20d > 0 and retail_20d < 0:
            divergence_ratio = abs(retail_20d) / main_20d if main_20d > 0 else 0
            if divergence_ratio >= 2:
                dim2_score += 15
            elif divergence_ratio >= 1:
                dim2_score += 12
            elif divergence_ratio >= 0.5:
                dim2_score += 8
            elif divergence_ratio > 0:
                dim2_score += 5
        elif main_20d > 0 and retail_20d > 0:
            dim2_score += 2  # 主力流入但散户未割肉

        # 2b. 10日背离天数 (10分)
        detail_main_10d = detail_main[-10:] if len(detail_main) >= 10 else detail_main
        detail_retail_10d = detail_retail[-10:] if len(detail_retail) >= 10 else detail_retail
        if detail_main_10d and detail_retail_10d:
            divergence_days = sum(
                1 for m, r in zip(detail_main_10d, detail_retail_10d)
                if _f(m) > 0 and _f(r) < 0
            )
            if divergence_days >= 7:
                dim2_score += 10
            elif divergence_days >= 5:
                dim2_score += 7
            elif divergence_days >= 3:
                dim2_score += 4
            elif divergence_days >= 1:
                dim2_score += 2

        # ============ 维度3: 资金趋势持续性 (满分20) ============
        dim3_score = 0.0

        # 3a. 10日 vs 20日趋势 (10分)
        if main_10d > main_20d * 0.5 and main_10d > 0 and main_20d > 0:
            dim3_score += 10
        elif main_10d > 0:
            dim3_score += 5

        # 3b. 5日加速 (5分)
        if main_5d > main_10d * 0.3 and main_5d > 0 and main_10d > 0:
            dim3_score += 5

        # 3c. 主力流入天数占比 (5分)
        if detail_main_10d:
            main_inflow_days = sum(1 for m in detail_main_10d if _f(m) > 0)
            if main_inflow_days >= 8:
                dim3_score += 5
            elif main_inflow_days >= 6:
                dim3_score += 3
            elif main_inflow_days >= 4:
                dim3_score += 1

        # ============ 维度4: 流入连续性 (满分15) ============
        dim4_score = 0.0
        if detail_main:
            consecutive = 0
            for m in reversed(detail_main):
                if _f(m) > 0:
                    consecutive += 1
                else:
                    break
            if consecutive >= 5:
                dim4_score = 15
            elif consecutive >= 3:
                dim4_score = 10
            elif consecutive >= 2:
                dim4_score = 6
            elif consecutive >= 1:
                dim4_score = 3

        # ============ 维度5: 短期风险预警 (满分10) ============
        dim5_score = 10.0  # 默认满分，按风险扣分

        # 5a. 5日主力流出风险
        if main_5d < 0:
            outflow_ratio = abs(main_5d) / abs(main_20d) if main_20d != 0 else 1
            if outflow_ratio > 0.5:
                dim5_score = 0   # 严重出货风险，扣光
            elif outflow_ratio > 0.3:
                dim5_score = 3   # 明显出货
            else:
                dim5_score = 6   # 轻度流出

        # 5b. 3日转弱
        if main_3d < 0 and main_1d < 0:
            dim5_score = max(0, dim5_score - 3)

        # ============ 汇总 ============
        total_score = round(dim1_score + dim2_score + dim3_score + dim4_score + dim5_score, 1)

        if total_score >= 75:
            grade = "A"
        elif total_score >= 55:
            grade = "B"
        elif total_score >= 35:
            grade = "C"
        else:
            grade = "D"

        # 生成操作建议
        if grade == "A":
            advice = "主力资金大幅流入，散户持续流出，资金面极强"
        elif grade == "B":
            advice = "主力资金流入明显，资金面偏多"
        elif grade == "C":
            advice = "主力资金流入一般，资金面中性"
        else:
            advice = "主力资金流出或流入不足，资金面偏弱"

        return {
            "score": total_score,
            "grade": grade,
            "advice": advice,
            "dims": {
                "strength": {"label": "主力资金强度", "score": dim1_score, "max": 30},
                "divergence": {"label": "主力/散户背离", "score": dim2_score, "max": 25},
                "trend": {"label": "资金趋势持续性", "score": dim3_score, "max": 20},
                "continuity": {"label": "流入连续性", "score": dim4_score, "max": 15},
                "risk": {"label": "短期风险预警", "score": dim5_score, "max": 10},
            },
            "main_rate": main_rate,
            "main_20d": main_20d,
            "retail_20d": retail_20d,
            "main_10d": main_10d,
            "main_5d": main_5d,
            "total_amount_20d": total_amount_20d,
        }

    @staticmethod
    def main_in_filter(trade_date: str, stocks: List[str],
                       max_decline: float = 30) -> Dict[str, Any]:
        """主力建仓信号识别（批量分析）
        
        对传入的股票列表逐一检查：识别资金流向与价格走势的背离，
        找出主力在偷偷收集筹码、散户在恐慌割肉的标的。
        
        Args:
            trade_date: 交易日期（YYYYMMDD）
            stocks: ts_code 数组，如 ["000001.SZ", "600000.SH"]
            max_decline: 最大回撤（%），默认30
        
        Returns:
            {"results": [...], "count": N, "passed_count": N}
        """
        max_decline_ratio = max_decline / 100.0

        results = []

        for ts_code in stocks:
            code = ts_code.split('.')[0]
            market = '1' if code.startswith('6') else '0'
            secid = f"{market}.{code}"

            try:
                # 并行获取资金流向(60日)、K线(10日)、实时详情
                try:
                    money_flow = TushareAPI.get_money_flow(code, days=30)
                except Exception:
                    money_flow = {"error": "获取资金流向异常"}

                try:
                    klines = TushareAPI.get_kline_data(secid, period="daily", limit=60)
                except Exception:
                    klines = []

                try:
                    detail = TushareAPI.get_stock_realtime(secid)
                except Exception:
                    detail = {"error": "获取详情异常"}

                name = detail.get("name", ts_code) if isinstance(detail, dict) else ts_code

                # 数据不足则跳过
                if isinstance(money_flow, dict) and money_flow.get("error"):
                    results.append(TushareAPI._make_main_in_empty(ts_code, name, f"资金流向数据缺失"))
                    continue
                if not isinstance(klines, list) or len(klines) < 10:
                    results.append(TushareAPI._make_main_in_empty(ts_code, name, f"K线数据不足({len(klines) if isinstance(klines, list) else 0}条)"))
                    continue

                # ============ 提取指标数据 ============
                # 流通市值(元)：detail 中 lt 单位为"亿"
                lt_yi = _to_float(detail.get("lt", 0)) if isinstance(detail, dict) else 0
                circ_mv = lt_yi * 1e8
                # 当前价
                current_price = _to_float(detail.get("zx", 0)) if isinstance(detail, dict) else 0
                if current_price == 0 and klines:
                    current_price = _to_float(klines[-1].get("sp", 0))

                # 资金流向
                main_10d = _to_float(money_flow.get("main_10d", 0)) if isinstance(money_flow, dict) else 0
                retail_10d = _to_float(money_flow.get("retail_10d", 0)) if isinstance(money_flow, dict) else 0
                main_5d = _to_float(money_flow.get("main_5d", 0)) if isinstance(money_flow, dict) else 0
                retail_5d = _to_float(money_flow.get("retail_5d", 0)) if isinstance(money_flow, dict) else 0
                main_20d = _to_float(money_flow.get("main_20d", 0)) if isinstance(money_flow, dict) else 0
                retail_20d = _to_float(money_flow.get("retail_20d", 0)) if isinstance(money_flow, dict) else 0
                medium_10d = _to_float(money_flow.get("medium_10d", 0)) if isinstance(money_flow, dict) else 0
                total_amount_20d = _to_float(money_flow.get("total_amount_20d", 0)) if isinstance(money_flow, dict) else 0
                detail_main = money_flow.get("detail_main", []) if isinstance(money_flow, dict) else []
                detail_retail = money_flow.get("detail_retail", []) if isinstance(money_flow, dict) else []

                # K线价格数据（全部，用于后续索引）
                prices = [_to_float(k.get("sp", 0)) for k in klines]

                # 近10日K线（变量名带 _10d 的指标统一使用最近10个交易日）
                klines_10d = klines[-10:] if len(klines) >= 10 else klines
                prices_10d = prices[-10:] if len(prices) >= 10 else prices
                high_10d = max(_to_float(k.get("zg", 0)) for k in klines_10d)
                low_10d = min(_to_float(k.get("zd", 0)) for k in klines_10d)
                cje_10d = [_to_float(k.get("cje", 0)) for k in klines_10d]
                avg_amount_10d = sum(cje_10d) / max(len(cje_10d), 1)
                max_decline_10d = TushareAPI._compute_max_decline(prices_10d)
                avg_price_10d = TushareAPI._compute_weighted_avg_price(klines_10d)

                # 近5日、近10日数据
                recent5 = klines[-5:] if len(klines) >= 5 else klines
                recent10 = klines[-10:] if len(klines) >= 10 else klines

                # 近5日最大涨幅
                max_5d_return = max(_to_float(k.get("zdf", 0)) for k in recent5)

                # 近10日涨幅（最近10个交易日收盘价累计涨跌幅）
                chg_10d = 0
                if recent10 and len(recent10) >= 2:
                    first_price = _to_float(recent10[0].get("sp", 0))
                    last_price = _to_float(recent10[-1].get("sp", 0))
                    if first_price > 0:
                        chg_10d = round((last_price - first_price) / first_price * 100, 2)

                # 近5日价格变化
                if len(prices) >= 5:
                    price_5d_ago = prices[-5]
                    price_5d_change = (current_price - price_5d_ago) / price_5d_ago if price_5d_ago > 0 else 0
                else:
                    price_5d_change = 0

                # 20日、60日高低点（用于前置过滤和震荡筑底判断）
                recent20 = klines[-20:] if len(klines) >= 20 else klines
                recent60 = klines[-60:] if len(klines) >= 60 else klines
                high_20d = max(_to_float(k.get("zg", 0)) for k in recent20) if recent20 else current_price
                low_20d = min(_to_float(k.get("zd", 0)) for k in recent20) if recent20 else current_price
                high_60d = max(_to_float(k.get("zg", 0)) for k in recent60) if recent60 else current_price

                # ============ 反弹相关指标 ============
                # 反弹高点：近10日最高收盘价所在K线的日内最高价(zg)
                # 反弹低点：该高点之前的日内最低价(zd)，即起涨点
                # 关键：必须先有低点再有高点（反弹），不能是持续下跌后的最后一天低点
                if prices_10d and len(prices_10d) >= 3:
                    peak_close = max(prices_10d)
                    peak_idx = prices_10d.index(peak_close)
                    if peak_idx > 0:
                        rebound_high = _to_float(klines_10d[peak_idx].get("zg", 0))
                        rebound_low = min(_to_float(k.get("zd", 0)) for k in klines_10d[:peak_idx])
                    else:
                        # 峰值在第一天 → 持续下跌/上涨，不是有效反弹
                        rebound_low = low_10d
                        rebound_high = current_price
                else:
                    rebound_low = low_10d
                    rebound_high = current_price
                # 近10日最大反弹幅度
                rebound_amplitude = (rebound_high - rebound_low) / rebound_low if rebound_low > 0 else 0
                # 回调幅度 = (反弹高点 - 当前价) / 反弹高点
                callback_depth = (rebound_high - current_price) / rebound_high if rebound_high > 0 else 0
                # 回调占比 = 回调幅度 / 反弹幅度
                callback_ratio = callback_depth / rebound_amplitude if rebound_amplitude > 0 else 0

                # 有效性反弹判断（用收盘价，避免脉冲误导）
                bounce_valid, bounce_reason, bounce_pct = TushareAPI.is_valid_bounce(klines, window=10)
                # 主力20日累计（用于震荡筑底判断）
                main_20d = sum(detail_main[-20:]) if detail_main else 0
                # 散户20日累计
                retail_20d = sum(detail_retail[-20:]) if detail_retail else 0
                # 20日资金变盘：主力/散户20日累计线金叉死叉识别
                flow_cross = TushareAPI._detect_flow_cross_20d(detail_main, detail_retail, window=20)
                flow_cross_20d = flow_cross.get("type", "")
                flow_cross_20d_days = flow_cross.get("days_ago", -1)
                flow_cross_20d_zone = flow_cross.get("zone", "")
                # 5日前收盘价
                price_5d_ago = prices[-5] if len(prices) >= 5 else 0
                # 近60日收盘价（用于形态识别判断低位）
                closes_60d = [_to_float(k.get("sp", 0)) for k in recent60] if recent60 else []
                # 成交量序列（用于缩量判断）
                volumes = [_to_float(k.get("cjl", 0)) for k in klines]

                # 近20日波动率（日涨跌幅标准差，用于震荡筑底判断）
                zdf_20d = [_to_float(k.get("zdf", 0)) / 100 for k in recent20] if recent20 else []
                if len(zdf_20d) >= 5:
                    mean_zdf = sum(zdf_20d) / len(zdf_20d)
                    volatility_20d = math.sqrt(sum((x - mean_zdf) ** 2 for x in zdf_20d) / len(zdf_20d))
                else:
                    volatility_20d = 0

                # ============ 形态识别 ============
                # 近10日涨跌幅最大/最小（小数）
                zdf_10d = [_to_float(k.get("zdf", 0)) / 100 for k in klines_10d]
                max_gain_10d = max(zdf_10d) if zdf_10d else 0
                max_decline_10d_pct = min(zdf_10d) if zdf_10d else 0  # 负值
                # 近3日涨跌幅（用于前置过滤崩盘识别）
                recent3 = klines[-3:] if len(klines) >= 3 else klines
                zdf_3d = [_to_float(k.get("zdf", 0)) / 100 for k in recent3]
                max_decline_3d_pct = min(zdf_3d) if zdf_3d else 0  # 负值
                # 根据板块确定近乎跌停阈值：主板10%涨跌幅限制，创业板/科创板20%
                # 688xxx 科创板(20%)，30xxxx 创业板(20%)，其他主板/中小板(10%)
                if code.startswith('688') or code.startswith('30'):
                    near_limit_down_threshold = -0.19  # 20%涨跌幅限制，接近跌停取-19%
                else:
                    near_limit_down_threshold = -0.09  # 10%涨跌幅限制，接近跌停取-9%

                # 近20日收盘价序列（用于形态判断的波动率和趋势）
                closes_20d = [_to_float(k.get("sp", 0)) for k in recent20] if recent20 else []
                if len(closes_20d) >= 5:
                    close_mean = sum(closes_20d) / len(closes_20d)
                    close_volatility_20d = math.sqrt(sum((c - close_mean) ** 2 for c in closes_20d) / len(closes_20d)) / close_mean if close_mean > 0 else 0
                    trend_20d = (closes_20d[-1] - closes_20d[0]) / closes_20d[0] if closes_20d[0] > 0 else 0
                else:
                    close_volatility_20d = 0
                    trend_20d = 0

                # ============ 形态识别（按优先级顺序，先排除最危险的） ============
                market_pattern = "不明"
                is_excluded = False

                # 1. 主升浪崩盘 → 直接排除
                if TushareAPI._is_crash_after_pump(closes_20d, detail_main):
                    market_pattern = "主升浪崩盘"
                    is_excluded = True

                # 2. 持续下跌趋势 → 直接排除
                if not is_excluded and TushareAPI._is_downtrend(closes_20d):
                    market_pattern = "下跌趋势"
                    is_excluded = True

                # 3. 下跌末期/寻底阶段 → 独立评分
                if not is_excluded and TushareAPI._is_bottoming(
                        closes_20d, current_price, volumes, detail_main):
                    market_pattern = "下跌末期"

                # 4. 震荡筑底
                elif not is_excluded and TushareAPI._is_consolidation_pattern(
                        closes_20d, closes_60d, current_price):
                    market_pattern = "震荡筑底"

                # 5. 反弹后回调
                elif not is_excluded and TushareAPI._is_pullback_pattern(
                        closes_20d, current_price, detail_main):
                    market_pattern = "反弹后回调"

                # 主升浪崩盘/下跌趋势 → 直接排除，返回0分
                if is_excluded:
                    results.append({
                        "ts_code": ts_code, "name": name,
                        "score": 0, "grade": "D",
                        "basic_passed": False, "basic_reason": f"形态排除: {market_pattern}",
                        "condition_a": False, "condition_b": False,
                        "condition_c": False, "condition_d": False,
                        "condition_e": False, "condition_f": False,
                        "condition_g": False, "condition_h": False,
                        "dim_main_depth": 0, "dim_retail_panic": 0,
                        "dim_trend_verify": 0, "dim_risk_warning": 0,
                        "dim_bounce_quality": 0,
                        "main_20d": main_20d, "retail_20d": retail_20d,
                        "main_10d": main_10d, "retail_10d": retail_10d, "main_5d": main_5d, "retail_5d": retail_5d,
                        "circ_mv": circ_mv, "total_amount_20d": total_amount_20d, "main_in_rate": 0,
                        "current_price": current_price,
                        "max_5d_return": max_5d_return, "decline_main_in_days": 0,
                        "cost_deviation": 0,
                        "avg_price_10d": avg_price_10d, "high_10d": high_10d, "low_10d": low_10d,
                        "avg_amount_10d": avg_amount_10d, "max_decline_10d": max_decline_10d,
                        "chg_10d": chg_10d,
                        "buy_signal": None, "buy_reason": "", "sell_signal": "SELL", "sell_reason": f"形态排除: {market_pattern}",
                        "advice_scene": "排除", "advice_meaning": f"处于{market_pattern}阶段，不符合建仓条件", "advice_action": "回避",
                        "stop_loss": 0, "target": 0,
                        "position_advice": "0", "hold_period": "观望", "add_point": "", "breakout_confirm": "",
                        "bounce_valid": bounce_valid, "bounce_reason": bounce_reason,
                        "market_pattern": market_pattern,
                        "consolidation_score": 0,
                        "consolidation_metrics": {},
                        "is_pullback": False,
                        "flow_cross_20d": flow_cross_20d, "flow_cross_20d_days": flow_cross_20d_days,
                        "flow_cross_20d_zone": flow_cross_20d_zone,
                    })
                    continue

                # ============ 前置过滤（基础硬性条件） ============
                pre_filter_fail_reasons = []
                if circ_mv < 10e8:
                    pre_filter_fail_reasons.append(f"流通市值{circ_mv / 1e8:.1f}亿 < 10亿（市值太小）")
                if avg_amount_10d < 0.3e8:
                    pre_filter_fail_reasons.append(f"日均成交额{avg_amount_10d / 1e4:.0f}万 < 3000万（流动性差）")
                if max_decline_3d_pct < near_limit_down_threshold:
                    pre_filter_fail_reasons.append(f"近3日最大跌幅{max_decline_3d_pct:.1%} < {near_limit_down_threshold:.0%}（近期有跌停）")

                if pre_filter_fail_reasons:
                    results.append({
                        "ts_code": ts_code, "name": name,
                        "score": 0, "grade": "D",
                        "basic_passed": False, "basic_reason": "前置过滤: " + "; ".join(pre_filter_fail_reasons),
                        "condition_a": False, "condition_b": False,
                        "condition_c": False, "condition_d": False,
                        "condition_e": False, "condition_f": False,
                        "condition_g": False, "condition_h": False,
                        "dim_main_depth": 0, "dim_retail_panic": 0,
                        "dim_trend_verify": 0, "dim_risk_warning": 0,
                        "dim_bounce_quality": 0,
                        "main_20d": main_20d, "retail_20d": retail_20d,
                        "main_10d": main_10d, "retail_10d": retail_10d, "main_5d": main_5d, "retail_5d": retail_5d,
                        "circ_mv": circ_mv, "total_amount_20d": total_amount_20d, "main_in_rate": 0,
                        "current_price": current_price,
                        "max_5d_return": max_5d_return, "decline_main_in_days": 0,
                        "cost_deviation": 0,
                        "avg_price_10d": avg_price_10d, "high_10d": high_10d, "low_10d": low_10d,
                        "avg_amount_10d": avg_amount_10d, "max_decline_10d": max_decline_10d,
                        "chg_10d": chg_10d,
                        "buy_signal": None, "buy_reason": "", "sell_signal": "SELL", "sell_reason": "前置过滤未通过",
                        "advice_scene": "前置过滤", "advice_meaning": "不满足主力建仓前置条件", "advice_action": "回避",
                        "stop_loss": 0, "target": 0,
                        "position_advice": "0", "hold_period": "观望", "add_point": "", "breakout_confirm": "",
                        "bounce_valid": bounce_valid, "bounce_reason": bounce_reason,
                        "market_pattern": market_pattern,
                        "consolidation_score": 0,
                        "consolidation_metrics": {},
                        "is_pullback": False,
                        "flow_cross_20d": flow_cross_20d, "flow_cross_20d_days": flow_cross_20d_days,
                        "flow_cross_20d_zone": flow_cross_20d_zone,
                    })
                    continue

                # 近10日下跌且主力流入日数
                decline_main_in_days = 0
                for i, k in enumerate(recent10):
                    zdf = _to_float(k.get("zdf", 0))
                    detail_idx = len(detail_main) - len(recent10) + i
                    main_in_val = detail_main[detail_idx] if 0 <= detail_idx < len(detail_main) else 0
                    if zdf < 0 and main_in_val > 0:
                        decline_main_in_days += 1

                # 成本偏离
                cost_deviation = (current_price - avg_price_10d) / avg_price_10d if avg_price_10d > 0 else 0

                # ============ 换手率数据预处理 ============
                # 通过 Tushare daily_basic 获取近10日数据，字段包含 turnover_rate（基于总股本）和 turnover_rate_f（基于自由流通股）
                # 建议用 turnover_rate_f，更能反映真实可交易筹码的活跃度
                start_date = (datetime.strptime(trade_date, '%Y%m%d') - timedelta(days=15)).strftime('%Y%m%d')
                avg_turnover_5d = 0.0
                try:
                    pro = get_pro()
                    df_daily_basic = safe_api_call(pro.daily_basic, ts_code=ts_code,
                                                   start_date=start_date, end_date=trade_date,
                                                   fields='ts_code,trade_date,turnover_rate,turnover_rate_f')
                    if isinstance(df_daily_basic, pd.DataFrame) and not df_daily_basic.empty:
                        # 计算 5日平均换手率（Tushare 返回的是百分比数值，如 2.5 表示 2.5%）
                        df_daily_basic = df_daily_basic.sort_values('trade_date')
                        avg_turnover_5d = df_daily_basic['turnover_rate_f'].tail(5).mean()
                except Exception:
                    avg_turnover_5d = 0.0

                # ============ 基础过滤 ============
                basic_fail_reasons = []

                # 换手率过滤：根据流通市值动态设置最低换手率阈值
                # 大盘（>500亿）: 0.5% — 大盘股天然换手低，阈值不宜过高
                # 中盘（50-500亿）: 1.0% — 大多数策略的舒适区
                # 小盘（<50亿）: 2.0% — 小盘股换手普遍高，低于2%说明极度冷门
                if circ_mv > 500e8:
                    min_turnover = 0.5
                elif circ_mv >= 50e8:
                    min_turnover = 1.0
                else:
                    min_turnover = 2.0

                if avg_turnover_5d > 0 and avg_turnover_5d < min_turnover:
                    basic_fail_reasons.append(f"5日平均换手率{avg_turnover_5d:.2f}% < {min_turnover:.1f}%（{('大盘' if circ_mv > 500e8 else '中盘' if circ_mv >= 50e8 else '小盘')}阈值）")

                # 最大回撤过滤（保留不变）
                if max_decline_10d > max_decline_ratio:
                    basic_fail_reasons.append(f"近10日最大回撤{max_decline_10d * 100:.1f}% > {max_decline:.0f}%")

                basic_passed = len(basic_fail_reasons) == 0

                # ============ 条件组检查 ============
                # A: 主力持续流入
                cond_a = main_5d > 0 and main_10d > 1e8
                # B: 散户持续流出
                cond_b = retail_5d < 0 and retail_10d < -5e7
                # C: 筹码向主力集中
                cond_c = (main_10d + medium_10d) > 0 and retail_10d < 0
                # D: 价格位置合理
                cond_d = current_price < high_10d * 0.95 and current_price > low_10d * 1.05
                # E: 启动信号
                cond_e = False
                for i, k in enumerate(recent5):
                    zdf = _to_float(k.get("zdf", 0))
                    detail_idx = len(detail_main) - len(recent5) + i
                    main_in_val = detail_main[detail_idx] if 0 <= detail_idx < len(detail_main) else 0
                    if zdf > 5 and main_in_val > 3e7:
                        cond_e = True
                        break
                # F: 洗盘特征
                cond_f = False
                for i, k in enumerate(recent5):
                    zdf = _to_float(k.get("zdf", 0))
                    detail_idx = len(detail_main) - len(recent5) + i
                    main_in_val = detail_main[detail_idx] if 0 <= detail_idx < len(detail_main) else 0
                    if zdf < -3 and main_in_val > 0:
                        cond_f = True
                        break
                # G: 量价配合
                up_hsls, down_hsls = [], []
                for k in recent5:
                    if _to_float(k.get("zdf", 0)) > 0:
                        up_hsls.append(_to_float(k.get("hsl", 0)))
                    elif _to_float(k.get("zdf", 0)) < 0:
                        down_hsls.append(_to_float(k.get("hsl", 0)))
                avg_up_hsl = sum(up_hsls) / len(up_hsls) if up_hsls else 0
                avg_down_hsl = sum(down_hsls) / len(down_hsls) if down_hsls else 0
                cond_g = avg_up_hsl > 0 and avg_down_hsl > 0 and avg_up_hsl > avg_down_hsl * 1.2
                # H: 散户行为验证
                retail_outflow_days = 0
                for i in range(len(recent5)):
                    detail_idx = len(detail_retail) - len(recent5) + i
                    retail_in_val = detail_retail[detail_idx] if 0 <= detail_idx < len(detail_retail) else 0
                    if retail_in_val < 0:
                        retail_outflow_days += 1
                cond_h = retail_outflow_days >= 3

                # ============ 评分模型（双轨制：绝对金额 + 净流入率） ============
                score = 0

                # 1. 主力建仓深度（20日，40分）——双轨制
                # 1A. 绝对金额（20分，按市值分档）
                dim_main_depth_abs = 0
                if circ_mv > 200e8:  # 大盘股
                    if main_20d > 10e8: score += 20; dim_main_depth_abs = 20
                    elif main_20d > 5e8: score += 15; dim_main_depth_abs = 15
                    elif main_20d > 1e8: score += 10; dim_main_depth_abs = 10
                    elif main_20d > 0: score += 5; dim_main_depth_abs = 5
                elif circ_mv > 50e8:  # 中盘股
                    if main_20d > 5e8: score += 20; dim_main_depth_abs = 20
                    elif main_20d > 2e8: score += 15; dim_main_depth_abs = 15
                    elif main_20d > 0.5e8: score += 10; dim_main_depth_abs = 10
                    elif main_20d > 0: score += 5; dim_main_depth_abs = 5
                else:  # 小盘股
                    if main_20d > 2e8: score += 20; dim_main_depth_abs = 20
                    elif main_20d > 1e8: score += 15; dim_main_depth_abs = 15
                    elif main_20d > 0.2e8: score += 10; dim_main_depth_abs = 10
                    elif main_20d > 0: score += 5; dim_main_depth_abs = 5

                # 1B. 主力净流入率（20分）
                main_in_rate = main_20d / total_amount_20d if total_amount_20d > 0 else 0
                dim_main_depth_rate = 0
                if main_in_rate > 0.05: score += 20; dim_main_depth_rate = 20
                elif main_in_rate > 0.03: score += 12; dim_main_depth_rate = 12
                elif main_in_rate > 0.01: score += 6; dim_main_depth_rate = 6
                elif main_in_rate > 0: score += 2; dim_main_depth_rate = 2

                dim_main_depth = dim_main_depth_abs + dim_main_depth_rate

                # 2. 散户割肉力度（20日，20分）——双轨制（只有散户净流出才给分）
                dim_retail_panic = 0
                if retail_20d < 0:
                    # 2A. 绝对金额（10分，按市值分档）
                    abs_retail = abs(retail_20d)
                    dim_retail_abs = 0
                    if circ_mv > 200e8:
                        if abs_retail > 5e8: score += 10; dim_retail_abs = 10
                        elif abs_retail > 3e8: score += 7; dim_retail_abs = 7
                        elif abs_retail > 1e8: score += 4; dim_retail_abs = 4
                    elif circ_mv > 50e8:
                        if abs_retail > 3e8: score += 10; dim_retail_abs = 10
                        elif abs_retail > 1e8: score += 7; dim_retail_abs = 7
                        elif abs_retail > 0.5e8: score += 4; dim_retail_abs = 4
                    else:
                        if abs_retail > 1e8: score += 10; dim_retail_abs = 10
                        elif abs_retail > 0.5e8: score += 7; dim_retail_abs = 7
                        elif abs_retail > 0.2e8: score += 4; dim_retail_abs = 4

                    # 2B. 散户净流出率（10分）
                    retail_out_rate = abs_retail / total_amount_20d if total_amount_20d > 0 else 0
                    dim_retail_rate = 0
                    if retail_out_rate > 0.05: score += 10; dim_retail_rate = 10
                    elif retail_out_rate > 0.03: score += 6; dim_retail_rate = 6
                    elif retail_out_rate > 0.01: score += 3; dim_retail_rate = 3

                    dim_retail_panic = dim_retail_abs + dim_retail_rate

                # 3. 近期趋势验证（10日，20分）
                dim_trend = 0
                if main_10d > main_20d * 0.5 and main_10d > 0:  # 近10日贡献了20日的一半以上
                    score += 20
                    dim_trend = 20
                elif main_10d > 0:
                    score += 10
                    dim_trend = 10

                # 4. 短期风险预警（5日，20分）
                dim_risk = 0
                # 危险信号：近5日突然大额流出（超过20日累计的30%）
                if main_5d < -abs(main_20d) * 0.3:
                    score -= 20
                    dim_risk = -20
                # 次危险：近5日流出
                elif main_5d < 0:
                    score -= 10
                    dim_risk = -10

                # ============ 主力回调吸筹（背离信号） ============
                if price_5d_change < -0.03 and main_5d > 0:
                    score += 12  # 最强背离：价格跌3%以上但主力仍在流入
                elif price_5d_change < 0 and main_5d > 0:
                    score += 8   # 一般背离：价格微跌主力流入
                elif main_5d > 0:
                    score += 5   # 同步流入
                else:
                    score -= 8   # 主力流出，扣分

                # ============ 散户回调行为（割肉信号） ============
                if retail_5d < 0:      # 回调时散户割肉 → 筹码给主力
                    score += 3
                elif retail_5d > 0:    # 回调时散户抄底 → 和主力抢筹，不是好事
                    score -= 2

                # ============ 低位反弹质量（25分） ============
                dim_bounce_quality = 0
                if bounce_valid:
                    # 有效反弹：按反弹幅度阶梯给分
                    if bounce_pct > 0.20:
                        score += 15; dim_bounce_quality = 15
                    elif bounce_pct > 0.15:
                        score += 12; dim_bounce_quality = 12
                    elif bounce_pct > 0.12:
                        score += 8; dim_bounce_quality = 8
                    else:
                        score += 4; dim_bounce_quality = 4

                    # 回调深度加分：反弹后充分回调是健康信号
                    if callback_ratio > 0.30:
                        score += 10; dim_bounce_quality += 10
                    elif callback_ratio > 0.15:
                        score += 6; dim_bounce_quality += 6
                    elif callback_ratio > 0:
                        score += 3; dim_bounce_quality += 3
                else:
                    # 非有效反弹：关注"低位横盘+主力吸筹"而非"反弹回调"
                    if ("震荡筑底" in bounce_reason or "下跌中继" in bounce_reason):
                        # 重新评估：是否处于低位横盘区间
                        in_range = (low_20d > 0 and high_20d > 0
                                    and current_price < high_20d * 0.85
                                    and current_price > low_20d * 1.05)
                        if in_range:
                            # 在低位区间内横盘，主力仍在吸筹 → 给横盘吸筹分替代反弹分
                            score += 15; dim_bounce_quality = 15

                score = max(0, score)

                # ============ 震荡筑底独立评分 ============
                is_consolidation, consol_range, consol_metrics = TushareAPI._is_consolidation(closes_20d)
                consolidation_score = 0
                if is_consolidation:
                    # 1. 低位确认（15分）
                    if high_60d > 0:
                        price_position = current_price / high_60d
                        if price_position < 0.75:
                            consolidation_score += 15
                        elif price_position < 0.85:
                            consolidation_score += 10
                        elif price_position < 0.95:
                            consolidation_score += 5

                    # 2. 横盘质量（20分）：用收盘价波动率
                    if close_volatility_20d < 0.03:
                        consolidation_score += 20
                    elif close_volatility_20d < 0.05:
                        consolidation_score += 15
                    elif close_volatility_20d < 0.08:
                        consolidation_score += 10

                    # 3. 主力吸筹（35分）
                    if main_20d > 0:
                        consolidation_score += 10
                    if main_10d > 0:
                        consolidation_score += 10
                    if main_5d > 0:
                        consolidation_score += 10
                    if main_5d > 0 and price_5d_change < 0:
                        consolidation_score += 5  # 逆势吸筹

                    # 4. 散户割肉（20分）
                    if retail_20d < 0:
                        consolidation_score += 20

                    # 5. 风险扣分（10分）
                    if max_decline_10d_pct < -0.05:
                        consolidation_score -= 10

                    consolidation_score = max(0, consolidation_score)
                    # 震荡筑底形态下，使用独立评分
                    score = consolidation_score

                # ============ 下跌末期：采用独立评分（覆盖常规评分） ============
                if market_pattern == "下跌末期":
                    score = TushareAPI._score_bottoming(closes_20d, current_price, volumes, detail_main)
                    # 下跌末期不计入常规维度，统一清零
                    dim_main_depth = 0
                    dim_retail_panic = 0
                    dim_trend = 0
                    dim_risk = 0
                    dim_bounce_quality = 0
                    # 防止被震荡筑底的建议误判
                    is_consolidation = False
                    consolidation_score = 0
                    consol_range = (0.0, 0.0)
                    consol_metrics = {}

                # 评级
                if score >= 80: grade = 'A'
                elif score >= 60: grade = 'B'
                elif score >= 40: grade = 'C'
                else: grade = 'D'

                # ============ 操作建议（场景判断） ============
                stop_loss = 0
                target = 0
                position_advice = ""
                hold_period = ""
                add_point = ""
                breakout_confirm = ""

                # 先判断是否处于"反弹后回调"阶段
                is_pullback, pullback_peak_idx, pullback_low_price, pullback_high_price = \
                    TushareAPI._is_pullback_phase(
                        closes_10d=prices_10d,
                        current_price=current_price,
                    )

                if is_pullback:
                    # ============ 回调阶段建议 ============
                    if (score >= 70 and callback_ratio < 0.50 and current_price > rebound_low * 1.02
                            and main_5d > 0 and price_5d_change < 0 and retail_5d < 0):
                        advice_scene = "A-1"
                        advice_meaning = "低位反弹后缩量回调，主力逆势吸筹，散户恐慌割肉"
                        advice_action = "积极介入"
                        stop_loss = rebound_low * 0.98
                        target = rebound_high * 1.10
                        position_advice = "60-80%"
                        hold_period = "5-10个交易日"

                    elif (score >= 60 and callback_ratio < 0.70 and current_price > rebound_low
                          and main_5d > 0 and price_5d_change < 0):
                        advice_scene = "A-2"
                        advice_meaning = "回调较深但主力未撤退，洗盘尾声即将二次拉升"
                        advice_action = "分批介入"
                        stop_loss = rebound_low * 0.95
                        target = rebound_high
                        position_advice = "40-60%"
                        hold_period = "5-10个交易日"

                    elif (score >= 50 and rebound_amplitude > 0.15 and current_price > rebound_low and main_5d > 0):
                        advice_scene = "B-1"
                        advice_meaning = "有反弹但主力吸筹力度偏弱"
                        advice_action = "关注，等缩量回调或主力加速流入"
                        stop_loss = rebound_low * 0.95
                        position_advice = "0"
                        hold_period = "观望"

                    elif (score >= 50 and rebound_amplitude > 0.15 and current_price > rebound_low):
                        advice_scene = "B-2"
                        advice_meaning = "反弹后主力未跟进，可能由散户或游资推动"
                        advice_action = "暂不介入，等主力流入确认"
                        stop_loss = rebound_low * 0.95
                        position_advice = "0"
                        hold_period = "观望"

                    elif (score >= 40 and current_price > rebound_low * 0.98 and current_price <= rebound_low * 1.02):
                        advice_scene = "B-3"
                        advice_meaning = "回调已接近反弹低点，若跌破则趋势破坏"
                        advice_action = "暂不介入，观察是否跌破低点"
                        stop_loss = rebound_low * 0.98
                        position_advice = "0"
                        hold_period = "观望"

                    elif current_price >= rebound_high * 0.95:
                        advice_scene = "E"
                        advice_meaning = "已接近反弹高点，不是回调阶段是反弹末期"
                        advice_action = "不追，等回调"
                        stop_loss = rebound_high * 0.95
                        position_advice = "0"
                        hold_period = "观望"

                    else:
                        advice_scene = "F"
                        advice_meaning = "处于反弹后回调阶段，但指标矛盾"
                        advice_action = "观望"
                        position_advice = "0"
                        hold_period = "观望"

                else:
                    # 不是回调阶段

                    # ============ 下跌末期/寻底阶段建议 ============
                    if market_pattern == "下跌末期":
                        # 找近20日低点作为止损参考
                        low_20d_close = min(closes_20d) if closes_20d else current_price
                        high_20d_close = max(closes_20d) if closes_20d else current_price

                        if score >= 30 and main_5d > 0:
                            advice_scene = "H-1"
                            advice_meaning = f"主力近5日开始流入，缩量寻底，可能接近底部"
                            advice_action = "试探建仓，小仓位"
                            stop_loss = low_20d_close * 0.95
                            target = (low_20d_close + high_20d_close) / 2
                            position_advice = "10-20%"
                            hold_period = "等待反弹确认"

                        elif score >= 20:
                            advice_scene = "H-2"
                            advice_meaning = f"仍在寻底，缩量但主力尚未明确流入"
                            advice_action = "观察，等主力流入信号"
                            stop_loss = low_20d_close * 0.95
                            position_advice = "0"
                            hold_period = "观望"

                        else:
                            advice_scene = "H-3"
                            advice_meaning = f"下跌途中，尚未出现寻底信号"
                            advice_action = "回避，等止跌+缩量信号"
                            position_advice = "0"
                            hold_period = "观望"

                    # ============ 震荡筑底建议 ============
                    elif is_consolidation:
                        consol_low, consol_high = consol_range
                        consolidation_center = (consol_low + consol_high) / 2
                        consolidation_width = consol_high - consol_low
                        current_position = (current_price - consol_low) / consolidation_width if consolidation_width > 0 else 0.5

                        if (score >= 70 and main_20d > 0 and main_10d > 0 and main_5d > 0
                                and retail_20d < 0 and current_position > 0.60):
                            advice_scene = "G-1"
                            advice_meaning = "低位横盘已久，主力吸筹充分，当前接近突破位"
                            advice_action = "积极介入，突破加仓"
                            stop_loss = consol_low * 0.98
                            target = consol_high * 1.15
                            breakout_confirm = f"放量突破{consol_high:.2f}"
                            position_advice = "50-70%"
                            hold_period = "10-20个交易日"

                        elif (score >= 60 and main_20d > 0 and main_10d > 0 and retail_20d < 0):
                            advice_scene = "G-2"
                            advice_meaning = f"低位横盘（{consol_low:.2f}-{consol_high:.2f}），主力在悄悄吸筹，当前位置{current_position * 100:.0f}%"
                            advice_action = "分批建仓，越跌越买"
                            stop_loss = consol_low * 0.95
                            target = consol_high * 1.10
                            add_point = f"跌至{consolidation_center:.2f}附近"
                            position_advice = "30-50%"
                            hold_period = "10-20个交易日"

                        elif (score >= 50 and main_20d > 0):
                            advice_scene = "G-3"
                            advice_meaning = f"有横盘迹象（{consol_low:.2f}-{consol_high:.2f}），但主力吸筹力度不够"
                            advice_action = "关注，等主力加速流入或放量突破"
                            stop_loss = consol_low * 0.95
                            target = consol_high
                            add_point = f"放量突破{consol_high:.2f}"
                            position_advice = "0-20%"
                            hold_period = "观望"

                        elif score >= 40:
                            advice_scene = "G-4"
                            advice_meaning = f"价格横盘（{consol_low:.2f}-{consol_high:.2f}）但主力未明显介入"
                            advice_action = "暂不介入，等主力信号"
                            add_point = "主力5日转正且放量"
                            position_advice = "0"
                            hold_period = "观望"

                        else:
                            advice_scene = "F"
                            advice_meaning = "横盘但指标不足"
                            advice_action = "观望"
                            position_advice = "0"
                            hold_period = "观望"

                    else:
                        # 既不是回调、也不是横盘、也不是下跌末期，信号不明
                        advice_scene = "F"
                        advice_meaning = "不处于回调或横盘阶段，无法判断"
                        advice_action = "观望"
                        position_advice = "0"
                        hold_period = "观望"

                # ============ 买卖信号判断 ============
                # 基于形态和评分生成买卖信号
                buy_signal = None
                buy_reason = ''
                sell_signal = None
                sell_reason = ''

                # ========== 形态A：反弹后回调 ==========
                if advice_scene in ('A-1', 'A-2'):
                    # 买入信号A（最强）：回调结束+主力加速流入
                    if advice_scene == 'A-1' and score >= 70:
                        # 检查是否回调结束：价格企稳+主力加速
                        price_stable = abs(price_5d_change) < 0.02  # 近5日波动<2%
                        main_accelerating = main_5d > main_10d * 0.6  # 5日占10日60%以上
                        if price_stable and main_accelerating:
                            buy_signal = 'A'
                            buy_reason = f'黄金买点：回调结束，主力5日流入{main_5d / 1e8:.2f}亿，价格企稳'
                        else:
                            buy_signal = 'B'
                            buy_reason = f'优质买点：回调中，主力持续流入'

                    # 买入信号B（稳健）：主力在回调中吸筹
                    elif advice_scene == 'A-2' and score >= 60:
                        buy_signal = 'B'
                        buy_reason = f'回调吸筹：主力5日流入{main_5d / 1e8:.2f}亿，散户割肉'

                    # 卖出信号：跌破反弹低点
                    if current_price < rebound_low * 0.98:
                        sell_signal = 'SELL'
                        sell_reason = f'跌破反弹低点{rebound_low:.2f}，趋势破坏'

                    # 卖出信号：反弹到目标位
                    if target > 0 and current_price >= target * 0.95:
                        sell_signal = 'SELL'
                        sell_reason = f'接近目标价{target:.2f}，已达目标区间'

                results.append({
                    "ts_code": ts_code,
                    "name": name,
                    "score": score,
                    "grade": grade,
                    "basic_passed": basic_passed,
                    "basic_reason": "通过" if basic_passed else "; ".join(basic_fail_reasons),
                    "condition_a": cond_a, "condition_b": cond_b,
                    "condition_c": cond_c, "condition_d": cond_d,
                    "condition_e": cond_e, "condition_f": cond_f,
                    "condition_g": cond_g, "condition_h": cond_h,
                    "dim_main_depth": dim_main_depth,
                    "dim_retail_panic": dim_retail_panic,
                    "dim_trend_verify": dim_trend,
                    "dim_risk_warning": dim_risk,
                    "dim_bounce_quality": dim_bounce_quality,
                    "main_20d": main_20d,
                    "retail_20d": retail_20d,
                    "main_10d": main_10d,
                    "retail_10d": retail_10d,
                    "main_5d": main_5d,
                    "retail_5d": retail_5d,
                    "circ_mv": circ_mv,
                    "total_amount_20d": total_amount_20d,
                    "main_in_rate": main_in_rate,
                    "current_price": current_price,
                    "max_5d_return": max_5d_return,
                    "decline_main_in_days": decline_main_in_days,
                    "cost_deviation": cost_deviation,
                    "avg_price_10d": avg_price_10d,
                    "high_10d": high_10d,
                    "low_10d": low_10d,
                    "avg_amount_10d": avg_amount_10d,
                    "max_decline_10d": max_decline_10d,
                    "chg_10d": chg_10d,
                    "buy_signal": buy_signal,
                    "buy_reason": buy_reason,
                    "sell_signal": sell_signal,
                    "sell_reason": sell_reason,
                    "advice_scene": advice_scene,
                    "advice_meaning": advice_meaning,
                    "advice_action": advice_action,
                    "stop_loss": round(stop_loss, 2),
                    "target": round(target, 2),
                    "position_advice": position_advice,
                    "hold_period": hold_period,
                    "add_point": add_point,
                    "breakout_confirm": breakout_confirm,
                    "bounce_valid": bounce_valid, "bounce_reason": bounce_reason,
                    "market_pattern": market_pattern,
                    "consolidation_score": consolidation_score if is_consolidation else 0,
                    "consolidation_metrics": consol_metrics if is_consolidation else {},
                    "is_pullback": is_pullback,
                    "flow_cross_20d": flow_cross_20d,
                    "flow_cross_20d_days": flow_cross_20d_days,
                    "flow_cross_20d_zone": flow_cross_20d_zone,
                })
            except Exception as e:
                import traceback
                sys.stderr.write(f"[主力建仓] 处理 {ts_code} 失败: {e}\n{traceback.format_exc()}\n")
                results.append(TushareAPI._make_main_in_empty(ts_code, ts_code, f"处理异常: {e}"))

        # 按评分降序排列
        results.sort(key=lambda x: x["score"], reverse=True)
        passed_count = sum(1 for r in results if r["basic_passed"] and r["buy_signal"] is not None)

        return {"results": results, "count": len(results), "passed_count": passed_count}

    @staticmethod
    def _detect_flow_cross_20d(detail_main: List[float], detail_retail: List[float],
                               window: int = 20) -> Dict[str, Any]:
        """20日资金变盘：识别主力20日累计线与散户20日累计线的金叉/死叉

        对应交易数据-资金流向趋势图中的 20日主力线 与 20日散户线：
        - 金叉：主力线自下而上穿越散户线（筹码由散户向主力转移的转折点）
        - 死叉：主力线自上而下穿越散户线

        Args:
            detail_main: 主力每日净流入序列（时间升序）
            detail_retail: 散户每日净流入序列（时间升序）
            window: 累计窗口，默认20日

        Returns:
            {
              "type": "金叉"/"死叉"/"",   # 最近一次变盘类型，空串=无交叉
              "days_ago": N,              # 距今交易日数，0=当日，-1=无交叉
              "zone": "之上"/"之下"/"",   # 交叉点位于0轴之上还是之下，空串=无交叉
              "main_line": float,         # 当前主力20日累计值
              "retail_line": float,       # 当前散户20日累计值
              "crosses": [...]            # 窗口内全部交叉点 [{"type", "days_ago", "zone", "value"}]
            }
        """
        empty = {"type": "", "days_ago": -1, "zone": "", "main_line": 0.0, "retail_line": 0.0, "crosses": []}
        try:
            if not detail_main or not detail_retail:
                return empty
            n = min(len(detail_main), len(detail_retail))
            if n < window + 1:
                return empty

            main_arr = detail_main[-n:]
            retail_arr = detail_retail[-n:]

            # 滚动 window 日累计线（仅从完整窗口开始计算）
            main_line = [sum(main_arr[i - window + 1: i + 1]) for i in range(window - 1, n)]
            retail_line = [sum(retail_arr[i - window + 1: i + 1]) for i in range(window - 1, n)]

            # 识别交叉点：diff 符号变化即为变盘
            crosses = []  # 按时间升序
            prev_diff = main_line[0] - retail_line[0]
            for j in range(1, len(main_line)):
                curr_diff = main_line[j] - retail_line[j]
                days_ago = len(main_line) - 1 - j
                cross_type = ""
                if prev_diff <= 0 < curr_diff:
                    cross_type = "金叉"
                elif prev_diff >= 0 > curr_diff:
                    cross_type = "死叉"
                if cross_type:
                    # 交叉点位置 = 两线相交处的值，用于区分0轴之上/之下
                    cross_value = (main_line[j] + retail_line[j]) / 2
                    crosses.append({
                        "type": cross_type,
                        "days_ago": days_ago,
                        "zone": "之上" if cross_value > 0 else "之下",
                        "value": round(cross_value, 2),
                    })
                prev_diff = curr_diff

            if not crosses:
                return {
                    "type": "", "days_ago": -1, "zone": "",
                    "main_line": main_line[-1], "retail_line": retail_line[-1],
                    "crosses": [],
                }

            latest = crosses[-1]  # 最近一次变盘
            return {
                "type": latest["type"],
                "days_ago": latest["days_ago"],
                "zone": latest.get("zone", ""),
                "main_line": main_line[-1],
                "retail_line": retail_line[-1],
                "crosses": crosses,
            }
        except Exception:
            return empty

    @staticmethod
    def _make_main_in_empty(ts_code: str, name: str, reason: str) -> Dict[str, Any]:
        return {
            "ts_code": ts_code, "name": name,
            "score": 0, "grade": "D",
            "basic_passed": False, "basic_reason": reason,
            "condition_a": False, "condition_b": False,
            "condition_c": False, "condition_d": False,
            "condition_e": False, "condition_f": False,
            "condition_g": False, "condition_h": False,
            "dim_main_depth": 0, "dim_retail_panic": 0,
            "dim_trend_verify": 0, "dim_risk_warning": 0,
            "dim_bounce_quality": 0,
            "main_20d": 0, "retail_20d": 0,
            "main_10d": 0, "retail_10d": 0, "main_5d": 0, "retail_5d": 0,
            "circ_mv": 0, "total_amount_20d": 0, "main_in_rate": 0,
            "current_price": 0,
            "max_5d_return": 0, "decline_main_in_days": 0,
            "cost_deviation": 0,
            "avg_price_10d": 0, "high_10d": 0, "low_10d": 0,
            "avg_amount_10d": 0, "max_decline_10d": 0,
            "chg_10d": 0,
            "buy_signal": None, "buy_reason": "", "sell_signal": None, "sell_reason": "",
            "advice_scene": "", "advice_meaning": "", "advice_action": "",
            "stop_loss": 0, "target": 0,
            "position_advice": "", "hold_period": "", "add_point": "", "breakout_confirm": "",
            "bounce_valid": False, "bounce_reason": "",
            "market_pattern": "不明",
            "consolidation_score": 0,
            "consolidation_metrics": {},
            "is_pullback": False,
            "flow_cross_20d": "", "flow_cross_20d_days": -1, "flow_cross_20d_zone": "",
        }

    @staticmethod
    def _compute_max_decline(prices: List[float]) -> float:
        if len(prices) < 2:
            return 0.0
        max_drawdown = 0.0
        peak = prices[0]
        for p in prices:
            if p > peak:
                peak = p
            dd = (peak - p) / peak if peak > 0 else 0
            if dd > max_drawdown:
                max_drawdown = dd
        return max_drawdown

    @staticmethod
    def _compute_weighted_avg_price(klines: List[Dict]) -> float:
        if not klines:
            return 0.0
        total_value = 0.0
        total_vol = 0.0
        for k in klines:
            vol = _to_float(k.get("cjl", 0))
            price = _to_float(k.get("sp", 0))
            total_value += price * vol
            total_vol += vol
        return total_value / total_vol if total_vol > 0 else 0.0

    @staticmethod
    def _check_wash_last3_days(recent5: List[Dict], detail_main: List[float]) -> bool:
        """检查最近3日是否有洗盘特征（下跌但主力在买）"""
        if len(recent5) < 3 or len(detail_main) < 3:
            return False
        last3 = recent5[-3:]
        for i, k in enumerate(last3):
            zdf = _to_float(k.get("zdf", 0))
            detail_idx = len(detail_main) - len(last3) + i
            main_in_val = detail_main[detail_idx] if 0 <= detail_idx < len(detail_main) else 0
            if zdf < -1 and main_in_val > 0:
                return True
        return False

    @staticmethod
    def _identify_pattern(max_gain_10d: float,
                          max_decline_10d: float,
                          closes_20d: List[float],
                          close_volatility_20d: float,
                          trend_20d: float,
                          current_price: float,
                          high_60d: float) -> str:
        """
        识别当前处于什么形态

        Returns:
            '主升浪崩盘' | '反弹后回调' | '震荡筑底' | '下跌趋势' | '不明'
        """
        # 1. 检查是否有"急涨+急跌"（主升浪崩盘）
        if max_gain_10d > 0.20 and max_decline_10d < -0.15:
            return '主升浪崩盘'

        # 2. 检查是否处于"反弹后的回调"
        if closes_20d and len(closes_20d) >= 10:
            closes_10d = closes_20d[-10:]
            high_close_10d = max(closes_10d)
            high_idx = closes_10d.index(high_close_10d)
            # 找高点之前的最低收盘价
            before_high_closes = closes_10d[:high_idx + 1]
            low_close_10d = min(before_high_closes) if before_high_closes else high_close_10d

            # 当前价在高点附近 → 不是回调
            if high_close_10d > 0 and current_price >= high_close_10d * 0.98:
                pass  # 不在回调，继续判断
            elif low_close_10d > 0 and current_price < low_close_10d * 0.98:
                pass  # 已跌破低点，不是回调
            else:
                # 在高点和低点之间，可能是回调
                if high_close_10d > 0:
                    callback_pct = (high_close_10d - current_price) / high_close_10d
                else:
                    callback_pct = 0
                if low_close_10d > 0:
                    bounce_pct_10d = (high_close_10d - low_close_10d) / low_close_10d
                else:
                    bounce_pct_10d = 0

                if bounce_pct_10d > 0.10 and callback_pct > 0.03:
                    return '反弹后回调'

        # 3. 检查是否"震荡筑底"：波动小、无趋势、相对60日高点低位
        if (close_volatility_20d < 0.08 and abs(trend_20d) < 0.10
                and high_60d > 0 and current_price < high_60d * 0.85):
            return '震荡筑底'

        # 4. 检查是否"下跌趋势"
        if trend_20d < -0.15:
            return '下跌趋势'

        return '不明'

    @staticmethod
    def _is_pullback_phase(closes_10d: List[float], current_price: float) -> Tuple[bool, int, float, float]:
        """
        判断是否处于"反弹后的回调"阶段。
        关键：必须先有低点，再有反弹高点，当前价回调到两者之间。

        Returns:
            (是否为反弹后回调, 反弹高点索引, 反弹低点收盘价, 反弹高点收盘价)
        """
        if not closes_10d or len(closes_10d) < 3:
            return (False, -1, 0, 0)

        # 找到最高收盘价及其位置
        high_val = max(closes_10d)
        high_idx = closes_10d.index(high_val)

        # 高点必须在中间或之后（不是第一天），否则是持续下跌/上涨，不是反弹
        if high_idx <= 0:
            return (False, -1, 0, 0)

        # 找到高点之前的低点（起涨点）
        low_val = min(closes_10d[:high_idx])

        if high_val <= 0 or low_val <= 0:
            return (False, -1, 0, 0)

        # 反弹幅度（低点→高点）
        bounce_amp = (high_val - low_val) / low_val
        # 回调幅度（高点→当前价）
        callback_pct = (high_val - current_price) / high_val

        # 必须满足：有反弹（>10%）、有回调（>3%）、未跌破起涨低点
        is_pullback = (bounce_amp > 0.10 and callback_pct > 0.03
                       and current_price > low_val * 0.98)

        return (is_pullback, high_idx, low_val, high_val)

    @staticmethod
    def _is_consolidation(closes_20d: List[float]) -> Tuple[bool, Tuple[float, float], Dict[str, float]]:
        """
        判定近20日是否处于横盘震荡状态
        使用线性回归斜率、收盘价波动率、区间宽度三个维度

        Args:
            closes_20d: 近20日收盘价列表

        Returns:
            (是否横盘, (横盘低点, 横盘高点), {'趋势强度': float, '波动率': float, '区间宽度': float})
        """
        n = len(closes_20d)
        if n < 5:
            return False, (0.0, 0.0), {'趋势强度': 0, '波动率': 0, '区间宽度': 0}

        mean_y = sum(closes_20d) / n
        if mean_y <= 0:
            return False, (0.0, 0.0), {'趋势强度': 0, '波动率': 0, '区间宽度': 0}

        # 1. 计算趋势（线性回归斜率）
        x = list(range(n))
        mean_x = sum(x) / n
        numerator = sum((x[i] - mean_x) * (closes_20d[i] - mean_y) for i in range(n))
        denominator = sum((x[i] - mean_x) ** 2 for i in range(n))
        slope = numerator / denominator if denominator != 0 else 0
        trend_strength = abs(slope) / mean_y  # 标准化：斜率/均值

        # 2. 计算波动率（标准差/均值）
        variance = sum((c - mean_y) ** 2 for c in closes_20d) / n
        std_dev = math.sqrt(variance)
        volatility = std_dev / mean_y

        # 3. 计算区间宽度
        range_width = (max(closes_20d) - min(closes_20d)) / mean_y

        # 横盘判定条件：
        # - 趋势弱：趋势强度 < 0.003（日均变化 < 0.3%）
        # - 波动适中：波动率 < 0.08（8%）
        # - 区间窄：区间宽度 < 0.15（15%）
        is_consol = (
            trend_strength < 0.003 and
            volatility < 0.08 and
            range_width < 0.15
        )

        consol_low = min(closes_20d)
        consol_high = max(closes_20d)

        return is_consol, (consol_low, consol_high), {
            '趋势强度': round(trend_strength, 6),
            '波动率': round(volatility, 4),
            '区间宽度': round(range_width, 4),
        }

    # ============ 优化后的形态识别（按优先级顺序） ============

    @staticmethod
    def _is_crash_after_pump(closes_20d: List[float], detail_main: List[float]) -> bool:
        """
        识别"主升浪崩盘"：急涨后急跌
        用20日累计涨跌幅 + 资金验证
        """
        if len(closes_20d) < 10:
            return False

        high_val = max(closes_20d)
        high_idx = closes_20d.index(high_val)

        if high_idx == 0:
            return False

        low_before = min(closes_20d[:high_idx])
        if low_before <= 0:
            return False

        # 累计涨跌幅
        cumulative_up = (high_val - low_before) / low_before
        lowest_after = min(closes_20d[high_idx:])
        cumulative_down = (lowest_after - high_val) / high_val

        # 价格条件：累计涨幅>10% 且 累计跌幅<-15%
        price_condition = cumulative_up > 0.10 and cumulative_down < -0.15

        # 资金验证
        if detail_main and len(detail_main) >= len(closes_20d):
            offset = len(detail_main) - len(closes_20d)
            pump_main = sum(detail_main[offset:offset + high_idx + 1])
            dump_main = sum(detail_main[offset + high_idx:])
            fund_condition = pump_main > 0 and dump_main < 0
            return price_condition and fund_condition

        return price_condition

    @staticmethod
    def _is_downtrend(closes_20d: List[float]) -> bool:
        """
        识别"持续下跌趋势"
        多时间窗口判断：5日、10日、20日都下跌
        """
        if len(closes_20d) < 10:
            return False

        closes_5d = closes_20d[-5:]
        closes_10d = closes_20d[-10:]

        trend_5d = (closes_5d[-1] - closes_5d[0]) / closes_5d[0] if closes_5d[0] > 0 else 0
        trend_10d = (closes_10d[-1] - closes_10d[0]) / closes_10d[0] if closes_10d[0] > 0 else 0
        trend_20d = (closes_20d[-1] - closes_20d[0]) / closes_20d[0] if closes_20d[0] > 0 else 0

        return trend_5d < -0.10 and trend_10d < -0.05 and trend_20d < -0.05

    @staticmethod
    def _is_bottoming(closes_20d: List[float], current_price: float,
                      volumes: List[float], detail_main: List[float]) -> bool:
        """
        识别"下跌末期/寻底阶段"
        特征：从高点跌幅>20% + 缩量 + 主力流出收窄
        """
        if len(closes_20d) < 10:
            return False

        # 1. 从高点跌幅>20%
        high_20d = max(closes_20d)
        decline_from_high = (current_price - high_20d) / high_20d if high_20d > 0 else 0
        if decline_from_high >= -0.20:
            return False

        # 2. 缩量条件：近5日 < 近10日 * 0.8
        shrink_condition = True
        if volumes and len(volumes) >= 10:
            vols_5d = volumes[-5:]
            vols_10d = volumes[-10:]
            avg_5d = sum(vols_5d) / len(vols_5d) if vols_5d else 0
            avg_10d = sum(vols_10d) / len(vols_10d) if vols_10d else 0
            shrink_condition = avg_5d < avg_10d * 0.8 if avg_10d > 0 else True

        # 3. 资金验证：主力流出收窄（近3日 > 近5日）
        fund_condition = True
        if detail_main and len(detail_main) >= 5:
            main_3d = sum(detail_main[-3:])
            main_5d_val = sum(detail_main[-5:])
            fund_condition = main_5d_val < 0 and main_3d > main_5d_val

        return shrink_condition and fund_condition

    @staticmethod
    def _is_consolidation_pattern(closes_20d: List[float], closes_60d: List[float],
                                   current_price: float) -> bool:
        """
        识别"震荡筑底"（形态识别用）
        只看近10日波动率 + 处于60日高位下方
        """
        if len(closes_20d) < 10 or len(closes_60d) < 10:
            return False

        closes_10d = closes_20d[-10:]
        mean_10d = sum(closes_10d) / len(closes_10d)
        if mean_10d <= 0:
            return False

        # 近10日波动率
        variance = sum((c - mean_10d) ** 2 for c in closes_10d) / len(closes_10d)
        std_10d = math.sqrt(variance)
        volatility_10d = std_10d / mean_10d

        # 近10日趋势
        trend_10d = (closes_10d[-1] - closes_10d[0]) / closes_10d[0] if closes_10d[0] > 0 else 0

        # 处于低位：相对60日高点 < 85%
        high_60d = max(closes_60d)
        is_low = current_price < high_60d * 0.85 if high_60d > 0 else False

        return volatility_10d < 0.06 and abs(trend_10d) < 0.05 and is_low

    @staticmethod
    def _is_pullback_pattern(closes_20d: List[float], current_price: float,
                              detail_main: List[float]) -> bool:
        """
        识别"反弹后回调"（理想形态）
        用近20日找反弹起点 + 资金验证回调期主力流入
        """
        if len(closes_20d) < 10:
            return False

        high_val = max(closes_20d)
        high_idx = closes_20d.index(high_val)

        if high_idx == 0:
            return False

        low_before = min(closes_20d[:high_idx])
        if low_before <= 0:
            return False

        # 反弹幅度和回调幅度
        bounce_amp = (high_val - low_before) / low_before
        callback_pct = (high_val - current_price) / high_val

        # 价格条件
        price_cond = 0.10 < bounce_amp < 0.30 and 0.03 < callback_pct < 0.15
        # 位置条件：低点上方2% ~ 高点下方2%
        position_cond = low_before * 1.02 < current_price < high_val * 0.98

        # 资金验证：回调期主力需流入
        fund_cond = True
        if detail_main and len(detail_main) >= len(closes_20d):
            offset = len(detail_main) - len(closes_20d)
            callback_main = sum(detail_main[offset + high_idx:])
            fund_cond = callback_main > 0

        return price_cond and position_cond and fund_cond

    @staticmethod
    def _score_bottoming(closes_20d: List[float], current_price: float,
                         volumes: List[float], detail_main: List[float]) -> int:
        """
        下跌末期/寻底阶段评分
        """
        score_val = 0

        # 跌幅越大，分数越低
        high_20d = max(closes_20d)
        decline = (current_price - high_20d) / high_20d if high_20d > 0 else 0
        if decline < -0.30:
            score_val -= 30
        elif decline < -0.20:
            score_val -= 20

        # 主力开始流入，加分
        if detail_main and len(detail_main) >= 3:
            main_1d = detail_main[-1]
            main_3d = sum(detail_main[-3:])
            if main_1d > 0 and main_3d > 0:
                score_val += 20
            elif main_1d > 0:
                score_val += 10

        # 缩量明显，加分
        if volumes and len(volumes) >= 10:
            vols_5d = volumes[-5:]
            vols_10d = volumes[-10:]
            avg_5d = sum(vols_5d) / len(vols_5d) if vols_5d else 0
            avg_10d = sum(vols_10d) / len(vols_10d) if vols_10d else 0
            if avg_10d > 0 and avg_5d < avg_10d * 0.6:
                score_val += 10

        return max(0, score_val)

    @staticmethod
    def is_valid_bounce(klines: List[Dict], window: int = 10) -> Tuple[bool, str, float]:
        """
        判定近window日是否有有效反弹
        核心：用收盘价而非日内价，避免脉冲误导

        Args:
            klines: K线数据列表，每条包含 sp(收盘)、kp(开盘)、zdf(涨跌幅)、date(日期)
            window: 近N个交易日窗口

        Returns:
            (是否有效反弹, 原因描述, 反弹幅度)
        """
        period = klines[-window:] if len(klines) >= window else klines
        if len(period) < 3:
            return False, "K线数据不足(需至少3条)", 0.0

        # 提取收盘价序列
        closes = [_to_float(k.get("sp", 0)) for k in period]
        opens = [_to_float(k.get("kp", 0)) for k in period]
        zdflist = [_to_float(k.get("zdf", 0)) for k in period]

        # 1. 找反弹低点（最低收盘价的位置）
        low_val = min(closes)
        low_idx = closes.index(low_val)

        # 2. 找反弹高点（在低点之后的最高收盘价）
        after_low_closes = closes[low_idx + 1:]
        if not after_low_closes:
            return False, "无低点后数据", 0.0

        high_val = max(after_low_closes)
        high_idx = closes.index(high_val, low_idx + 1)

        # 3. 反弹幅度（用收盘价）
        bounce_pct = (high_val - low_val) / low_val if low_val > 0 else 0

        # 窗口内整体价格波动范围（用于区分震荡筑底/下跌中继）
        window_min_close = min(closes)
        window_max_close = max(closes)
        window_range = (window_max_close - window_min_close) / window_min_close if window_min_close > 0 else 0

        # 4. 反弹持续性（从低点到高点的区间）
        bounce_slice = list(range(low_idx, high_idx + 1))
        yang_count = sum(1 for i in bounce_slice if closes[i] > opens[i])
        yang_ratio = yang_count / len(bounce_slice) if bounce_slice else 0
        max_daily_gain = max(zdflist[i] for i in bounce_slice) if bounce_slice else 0

        # 5. 反弹中收盘价是否创新低（低于低点收盘价的98%）
        for i in bounce_slice:
            if i > low_idx and closes[i] < low_val * 0.98:
                return False, "反弹中收盘价创新低", 0.0

        # 6. 综合判定
        if bounce_pct < 0.10:
            if window_range < 0.15:
                return False, f"震荡筑底(幅度{bounce_pct:.1%})", bounce_pct
            else:
                return False, f"下跌中继(幅度{bounce_pct:.1%})", bounce_pct
        if yang_count < 2:
            return False, f"阳线数不足({yang_count}根)", bounce_pct
        if yang_ratio < 0.50:
            return False, f"阳线占比不足({yang_ratio:.0%})", bounce_pct
        if max_daily_gain < 0.03:
            return False, f"无中阳线(最大涨幅{max_daily_gain:.1%})", bounce_pct

        return True, f"有效反弹(幅度{bounce_pct:.1%},阳线{yang_ratio:.0%})", bounce_pct

    @staticmethod
    def get_top_list(date: Optional[str] = None) -> List[Dict[str, Any]]:
        """龙虎榜每日明细（2000积分）"""
        try:
            pro = get_pro()
            if date is None:
                date = _now()
            else:
                date = date.replace("-", "")
            df = safe_api_call(pro.top_list, trade_date=date)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_top_inst(date: Optional[str] = None) -> List[Dict[str, Any]]:
        """龙虎榜机构交易明细（2000积分）"""
        try:
            pro = get_pro()
            if date is None:
                date = _now()
            else:
                date = date.replace("-", "")
            df = safe_api_call(pro.top_inst, trade_date=date)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 融资融券 ------------------

    @staticmethod
    def get_margin(date: Optional[str] = None) -> List[Dict[str, Any]]:
        """融资融券交易汇总（2000积分）"""
        try:
            pro = get_pro()
            if date is None:
                date = _now()
            else:
                date = date.replace("-", "")
            df = safe_api_call(pro.margin, trade_date=date)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_margin_detail(ts_code: str, date: Optional[str] = None) -> List[Dict[str, Any]]:
        """融资融券交易明细（2000积分）"""
        try:
            pro = get_pro()
            if date is None:
                date = _now()
            else:
                date = date.replace("-", "")
            df = safe_api_call(pro.margin_detail, ts_code=ts_code, trade_date=date)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 股东相关 ------------------

    @staticmethod
    def get_stk_holdernumber(ts_code: str) -> List[Dict[str, Any]]:
        """股东人数（2000积分）"""
        try:
            pro = get_pro()
            df = safe_api_call(pro.stk_holdernumber, ts_code=ts_code)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_stk_holdertrade(ts_code: str) -> List[Dict[str, Any]]:
        """股东增减持（2000积分）"""
        try:
            pro = get_pro()
            df = safe_api_call(pro.stk_holdertrade, ts_code=ts_code)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 大宗交易 / 限售解禁 / 回购 / 质押 ------------------

    @staticmethod
    def get_block_trade(date: Optional[str] = None) -> List[Dict[str, Any]]:
        """大宗交易（2000积分）"""
        try:
            pro = get_pro()
            if date is None:
                date = _now()
            else:
                date = date.replace("-", "")
            df = safe_api_call(pro.block_trade, trade_date=date)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_share_float(ts_code: str) -> List[Dict[str, Any]]:
        """限售股解禁（3000积分）"""
        try:
            pro = get_pro()
            df = safe_api_call(pro.share_float, ts_code=ts_code)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_repurchase(date: Optional[str] = None) -> List[Dict[str, Any]]:
        """股票回购（2000积分）"""
        try:
            pro = get_pro()
            if date is None:
                date = _now()
            else:
                date = date.replace("-", "")
            df = safe_api_call(pro.repurchase, ann_date=date)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_pledge_stat(ts_code: str) -> List[Dict[str, Any]]:
        """股权质押统计（2000积分）"""
        try:
            pro = get_pro()
            df = safe_api_call(pro.pledge_stat, ts_code=ts_code)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_pledge_detail(ts_code: str) -> List[Dict[str, Any]]:
        """股权质押明细（2000积分）"""
        try:
            pro = get_pro()
            df = safe_api_call(pro.pledge_detail, ts_code=ts_code)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 个股异常波动（6000积分）------------------

    @staticmethod
    def get_stk_shock(date: Optional[str] = None, ts_code: Optional[str] = None) -> List[Dict[str, Any]]:
        """个股异常波动（6000积分）"""
        try:
            pro = get_pro()
            kwargs = {}
            if date:
                kwargs['trade_date'] = date.replace("-", "")
            if ts_code:
                kwargs['ts_code'] = ts_code
            df = safe_api_call(pro.stk_shock, **kwargs)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 每日指标 ------------------

    @staticmethod
    def get_daily_basic(date: Optional[str] = None, ts_code: Optional[str] = None) -> List[Dict[str, Any]]:
        """每日指标数据（2000积分起）"""
        try:
            pro = get_pro()
            kwargs = {}
            if date:
                kwargs['trade_date'] = date.replace("-", "")
            if ts_code:
                kwargs['ts_code'] = ts_code
            df = safe_api_call(pro.daily_basic, **kwargs)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 基本面数据（财务指标）------------------

    @staticmethod
    def get_stock_fundamental(code: str) -> Dict[str, Any]:
        try:
            pro = get_pro()
            ts_code = f"{code}.SH" if code.startswith('6') else f"{code}.SZ"
            df = safe_api_call(pro.fina_indicator, ts_code=ts_code, limit=1)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            row = df.iloc[0]
            return {
                "code": code,
                "report_date": str(row.get("ann_date", "")),
                "roe": _to_float(row.get("roe", 0)),
                "roe_diluted": _to_float(row.get("roe_diluted", 0)),
                "net_profit": _to_float(row.get("profit_dedt", 0)),
                "net_profit_growth": _to_float(row.get("profit_dedt_yoy", 0)),
                "revenue": _to_float(row.get("revenue", 0)),
                "revenue_growth": _to_float(row.get("revenue_yoy", 0)),
                "gross_margin": _to_float(row.get("grossprofit_margin", 0)),
                "net_margin": _to_float(row.get("netprofit_margin", 0)),
                "eps": _to_float(row.get("eps", 0)),
                "bps": _to_float(row.get("bps", 0)),
                "debt_ratio": _to_float(row.get("debt_to_assets", 0)),
                "current_ratio": _to_float(row.get("current_ratio", 0)),
                "quick_ratio": _to_float(row.get("quick_ratio", 0)),
                "inventory_turnover": _to_float(row.get("inv_turn", 0)),
                "receivable_turnover": _to_float(row.get("ar_turn", 0)),
                "operating_cash_flow": _to_float(row.get("ocfps", 0)),
                "investing_cash_flow": 0,
                "financing_cash_flow": 0,
            }
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 财务数据（三大报表）------------------

    @staticmethod
    def get_stock_finance_data(code: str) -> Dict[str, Any]:
        try:
            pro = get_pro()
            ts_code = f"{code}.SH" if code.startswith('6') else f"{code}.SZ"

            # 资产负债表
            balance = {}
            try:
                balance_df = safe_api_call(pro.balancesheet, ts_code=ts_code, limit=1)
                if isinstance(balance_df, pd.DataFrame) and not balance_df.empty:
                    row = balance_df.iloc[0]
                    balance = {
                        "report_date": str(row.get("ann_date", "")),
                        "total_assets": _to_float(row.get("total_assets", 0)),
                        "total_liabilities": _to_float(row.get("total_liab", 0)),
                        "total_equity": _to_float(row.get("total_hldr_eqy_exc_min_int", 0)),
                        "monetary_funds": _to_float(row.get("money_cap", 0)),
                        "accounts_receivable": _to_float(row.get("accounts_receiv", 0)),
                        "inventory": _to_float(row.get("inventories", 0)),
                        "goodwill": _to_float(row.get("goodwill", 0)),
                    }
            except Exception:
                pass

            # 利润表
            profit = {}
            try:
                profit_df = safe_api_call(pro.income, ts_code=ts_code, limit=1)
                if isinstance(profit_df, pd.DataFrame) and not profit_df.empty:
                    row = profit_df.iloc[0]
                    profit = {
                        "report_date": str(row.get("ann_date", "")),
                        "total_revenue": _to_float(row.get("total_revenue", 0)),
                        "operating_revenue": _to_float(row.get("revenue", 0)),
                        "operating_cost": _to_float(row.get("oper_cost", 0)),
                        "operating_profit": _to_float(row.get("operate_profit", 0)),
                        "total_profit": _to_float(row.get("total_profit", 0)),
                        "net_profit": _to_float(row.get("n_income", 0)),
                        "rd_expense": 0,
                        "sales_expense": _to_float(row.get("sell_exp", 0)),
                        "management_expense": _to_float(row.get("admin_exp", 0)),
                        "financial_expense": _to_float(row.get("fin_exp", 0)),
                    }
            except Exception:
                pass

            # 现金流量表
            cash = {}
            try:
                cash_df = safe_api_call(pro.cashflow, ts_code=ts_code, limit=1)
                if isinstance(cash_df, pd.DataFrame) and not cash_df.empty:
                    row = cash_df.iloc[0]
                    cash = {
                        "report_date": str(row.get("ann_date", "")),
                        "net_operating_cash_flow": _to_float(row.get("n_cashflow_act", 0)),
                        "net_investing_cash_flow": _to_float(row.get("n_cashflow_inv_act", 0)),
                        "net_financing_cash_flow": _to_float(row.get("n_cash_flows_fnc_act", 0)),
                        "cash_equivalent_increase": _to_float(row.get("n_incr_cash_cash_equ", 0)),
                        "ending_cash": _to_float(row.get("c_cash_equ_end_period", 0)),
                    }
            except Exception:
                pass

            return {
                "code": code,
                "balance_sheet": balance,
                "profit_statement": profit,
                "cash_flow_statement": cash,
            }
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 业绩预告 / 快报 / 分红 ------------------

    @staticmethod
    def get_forecast(ts_code: str) -> List[Dict[str, Any]]:
        """业绩预告（2000积分）"""
        try:
            pro = get_pro()
            df = safe_api_call(pro.forecast, ts_code=ts_code)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_express(ts_code: str) -> List[Dict[str, Any]]:
        """业绩快报（2000积分）"""
        try:
            pro = get_pro()
            df = safe_api_call(pro.express, ts_code=ts_code)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_dividend(ts_code: str) -> List[Dict[str, Any]]:
        """分红送股（2000积分）"""
        try:
            pro = get_pro()
            df = safe_api_call(pro.dividend, ts_code=ts_code)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    # ------------------ IPO 新股 ------------------

    @staticmethod
    def get_new_share(start_date: Optional[str] = None, end_date: Optional[str] = None) -> List[Dict[str, Any]]:
        """IPO新股列表（120积分）"""
        try:
            pro = get_pro()
            kwargs = {}
            if start_date:
                kwargs['start_date'] = start_date.replace("-", "")
            if end_date:
                kwargs['end_date'] = end_date.replace("-", "")
            df = safe_api_call(pro.new_share, **kwargs)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}

    # ------------------ 沪深股通 ------------------

    @staticmethod
    def get_hk_hold(date: Optional[str] = None, ts_code: Optional[str] = None) -> List[Dict[str, Any]]:
        """沪深股通持股明细（2000积分起）"""
        try:
            pro = get_pro()
            kwargs = {}
            if date:
                kwargs['trade_date'] = date.replace("-", "")
            if ts_code:
                kwargs['ts_code'] = ts_code
            df = safe_api_call(pro.hk_hold, **kwargs)
            if isinstance(df, dict) and df.get("error"):
                return df
            if df is None or df.empty:
                return {"error": "No data available"}
            return df_to_records(df)
        except Exception as e:
            return {"error": str(e)}
        
    # ------------------ 强势股票（60日新高 + 涨停）------------------
    @staticmethod
    def get_strong_stocks(date: str) -> Dict[str, Any]:
        """获取指定日期的强势股票（60日新高 或 涨停）"""
        try:
            pro = get_pro()
            date_str = date.replace('-', '')

            # 1. 获取当日全市场日线
            today_df = safe_api_call(pro.daily, trade_date=date_str)
            if isinstance(today_df, dict) and today_df.get("error"):
                return today_df
            if today_df is None or today_df.empty:
                return {"error": "No daily data"}

            # 2. 获取涨停数据
            limit_df = safe_api_call(pro.limit_list, trade_date=date_str)
            limit_codes = set()
            if isinstance(limit_df, pd.DataFrame) and not limit_df.empty:
                limit_codes = set(limit_df[limit_df['limit'] == 'U']['ts_code'].tolist())

            # 2.5 获取当日市值数据（daily_basic：total_mv/circ_mv 单位万元）
            basic_df = safe_api_call(pro.daily_basic, trade_date=date_str)
            mv_map = {}
            if isinstance(basic_df, pd.DataFrame) and not basic_df.empty:
                for _, r in basic_df.iterrows():
                    mv_map[str(r['ts_code'])] = {
                        'total_mv': _to_float(r.get('total_mv', 0)) / 10000,   # 万元 → 亿
                        'circ_mv': _to_float(r.get('circ_mv', 0)) / 10000,     # 万元 → 亿
                    }

            # 3. 获取最近60个交易日
            start_60 = (datetime.strptime(date_str, '%Y%m%d') - timedelta(days=90)).strftime('%Y%m%d')
            cal_df = safe_api_call(pro.trade_cal, exchange='SSE', start_date=start_60, end_date=date_str, is_open='1')
            if isinstance(cal_df, dict) and cal_df.get("error"):
                trade_dates = []
            else:
                trade_dates = sorted(cal_df['cal_date'].astype(str).tolist())

            if len(trade_dates) < 2:
                return {"error": "Not enough trade dates"}

            today_idx = trade_dates.index(date_str) if date_str in trade_dates else len(trade_dates) - 1
            hist_dates = trade_dates[max(0, today_idx - 60):today_idx]

            # 4. 获取历史数据计算60日最高价
            hist_frames = []
            for hd in hist_dates:
                df = safe_api_call(pro.daily, trade_date=hd)
                if isinstance(df, pd.DataFrame) and not df.empty:
                    hist_frames.append(df)

            high_60 = {}
            if hist_frames:
                hist_df = pd.concat(hist_frames, ignore_index=True)
                high_60 = hist_df.groupby('ts_code')['high'].max().to_dict()

            # 5. 获取股票名称和行业（带缓存复用）
            name_map, industry_map = _get_stock_basic_maps()

            # 6. 筛选：涨停 或 60日新高
            stocks = []
            for _, row in today_df.iterrows():
                tc = str(row['ts_code'])
                code = tc.split('.')[0]
                market = '1' if code.startswith('6') else '0'
                secid = f"{market}.{code}"
                close = _to_float(row['close'])
                open = _to_float(row['open'])
                high = _to_float(row['high'])
                low = _to_float(row['low'])
                pre_close = _to_float(row['pre_close'])
                vol = _to_int(row['vol'])
                amount = _to_float(row['amount']) * 1000
                zdf = _to_float(row['pct_chg'])

                # 涨停判断
                is_limit = tc in limit_codes
                if not is_limit:
                    if code.startswith('30') or code.startswith('68') or code.startswith('8') or code.startswith('9'):
                        is_limit = zdf >= 19.9
                    else:
                        is_limit = zdf >= 9.9

                # 60日新高判断
                is_new_high = close >= high_60.get(tc, 0) * 0.999

                if is_limit or is_new_high:
                    stocks.append({
                        "secid": secid,
                        "code": code,
                        "name": name_map.get(tc, ''),
                        "zx": close,
                        "jk": open,
                        "zdf": zdf,
                        "zg": high,
                        "zd": low,
                        "cjl": vol,
                        "cje": round(amount, 2),
                        "strongType": "limit_up" if is_limit else "new_high_60",
                        "hybk": industry_map.get(tc, ''),
                        "ltsz": mv_map.get(tc, {}).get('circ_mv', 0),
                        "zsz": mv_map.get(tc, {}).get('total_mv', 0),
                    })

            return {
                "stocks": stocks,
                "date": date_str,
                "count": len(stocks),
                "limit_up_count": len([s for s in stocks if s['strongType'] == 'limit_up']),
                "new_high_count": len([s for s in stocks if s['strongType'] == 'new_high_60']),
            }
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_strong_pool(date: str, min_limit_times: int = 2, force: bool = False) -> Dict[str, Any]:
        """
        强势股池（与东财 quote.eastmoney.com/ztb/detail#type=qsgc 同口径）：
        「创下 60 日新高」∪「近期多次涨停」

        与 get_strong_stocks 的区别：涨停条件不看「当日是否涨停」，而是用 limit_list_d 的
        up_stat（N/T，即 T 个交易日内 N 次涨停）取 N >= min_limit_times，对应东财的「近期多次涨停」。
        limit_list_d 数据从 2020 年起、且不含 ST；取不到时退回旧接口 limit_list（只能识别当日涨停）。

        :param date: 交易日 YYYYMMDD / YYYY-MM-DD
        :param min_limit_times: 近 T 日至少几次涨停算「多次涨停」（默认 2）
        :param force: 忽略缓存强制重算（历史数据一般不需要）
        """
        try:
            pro = get_pro()
            d = str(date or '').replace('-', '')
            if len(d) != 8:
                return {"error": f"Invalid date: {date}"}
            min_times = max(1, int(min_limit_times or 2))
            cache_key = f"strong_pool_{d}_{min_times}"
            if not force:
                cached = read_cache(cache_key, max_age_hours=8760 * 10)  # 历史收盘数据几乎不变
                if cached is not None:
                    return cached

            # 1. 当日全市场日线（优先读批量缓存，与 get_strong_stocks_batch 共用）
            daily_key = f"daily_all_{d}"
            cached_daily = read_cache(daily_key, max_age_hours=8760)
            if cached_daily and isinstance(cached_daily, list):
                today_df = pd.DataFrame(cached_daily)
            else:
                today_df = safe_api_call(pro.daily, trade_date=d)
                if isinstance(today_df, dict) and today_df.get("error"):
                    return today_df
                if isinstance(today_df, pd.DataFrame) and not today_df.empty:
                    write_cache(daily_key, df_to_records(today_df))
            if today_df is None or today_df.empty:
                return {"error": "No daily data"}

            # 2. 涨停统计：limit_list_d.up_stat = "N/T"（T 日内 N 次涨停），N >= min_times 记为「多次涨停」
            limit_times_map: Dict[str, int] = {}
            multi_limit_codes = set()
            limit_source = 'limit_list_d'
            ldf = None
            try:
                ldf = safe_api_call(
                    pro.limit_list_d,
                    trade_date=d,
                    limit_type='U',
                    fields='ts_code,trade_date,name,up_stat,limit_times,limit',
                )
            except Exception as e:
                print(f"[get_strong_pool] limit_list_d 不可用，回退 limit_list: {e}")
                ldf = None
            if not isinstance(ldf, pd.DataFrame) or ldf.empty:
                # 旧接口没有 up_stat / limit_times：只能拿到当日涨停（等价于 N=1）
                limit_source = 'limit_list'
                ldf = safe_api_call(pro.limit_list, trade_date=d)
                if isinstance(ldf, pd.DataFrame) and not ldf.empty and 'limit' in ldf.columns:
                    ldf = ldf[ldf['limit'] == 'U']
            if isinstance(ldf, pd.DataFrame) and not ldf.empty:
                for _, r in ldf.iterrows():
                    tc = str(r.get('ts_code') or '')
                    if not tc:
                        continue
                    n = 0
                    up_stat = str(r.get('up_stat') or '')
                    if '/' in up_stat:
                        try:
                            n = int(float(up_stat.split('/')[0]))
                        except Exception:
                            n = 0
                    n = max(n, _to_int(r.get('limit_times', 0)) or 0)
                    limit_times_map[tc] = n
                    if n >= min_times:
                        multi_limit_codes.add(tc)

            # 3. 前 60 个交易日最高价（日线走同一份 daily_all 缓存）
            start_60 = (datetime.strptime(d, '%Y%m%d') - timedelta(days=90)).strftime('%Y%m%d')
            # 交易日历按「查询区间」缓存，批量重建时不必每天重复请求
            cal_key = f"trade_cal_{start_60}_{d}"
            cal_df = read_cache(cal_key, max_age_hours=8760)
            if cal_df is None:
                cal_df = safe_api_call(pro.trade_cal, exchange='SSE', start_date=start_60, end_date=d, is_open='1')
                if not (isinstance(cal_df, dict) and cal_df.get("error")) and cal_df is not None:
                    write_cache(cal_key, cal_df)
            if isinstance(cal_df, dict) and cal_df.get("error"):
                return cal_df
            trade_dates = sorted(cal_df['cal_date'].astype(str).tolist()) if cal_df is not None else []
            if len(trade_dates) < 2:
                return {"error": "Not enough trade dates"}
            today_idx = trade_dates.index(d) if d in trade_dates else len(trade_dates) - 1
            hist_dates = trade_dates[max(0, today_idx - 60):today_idx]

            hist_frames = []
            for hd in hist_dates:
                key = f"daily_all_{hd}"
                cached_hd = read_cache(key, max_age_hours=8760)
                if cached_hd and isinstance(cached_hd, list):
                    hist_frames.append(pd.DataFrame(cached_hd))
                    continue
                df = safe_api_call(pro.daily, trade_date=hd)
                if isinstance(df, pd.DataFrame) and not df.empty:
                    write_cache(key, df_to_records(df))
                    hist_frames.append(df)
            high_60 = {}
            if hist_frames:
                high_60 = pd.concat(hist_frames, ignore_index=True).groupby('ts_code')['high'].max().to_dict()

            # 4. 市值 / 名称 / 行业
            basic_df = safe_api_call(pro.daily_basic, trade_date=d)
            mv_map = {}
            if isinstance(basic_df, pd.DataFrame) and not basic_df.empty:
                for _, r in basic_df.iterrows():
                    mv_map[str(r['ts_code'])] = {
                        'total_mv': _to_float(r.get('total_mv', 0)) / 10000,   # 万元 → 亿
                        'circ_mv': _to_float(r.get('circ_mv', 0)) / 10000,
                        'turnover': _to_float(r.get('turnover_rate', 0)),
                    }
            name_map, industry_map = _get_stock_basic_maps()

            # 5. 合并两个条件
            stocks = []
            for _, row in today_df.iterrows():
                tc = str(row['ts_code'])
                code = tc.split('.')[0]
                zdf = _to_float(row['pct_chg'])
                close = _to_float(row['close'])
                is_multi_limit = tc in multi_limit_codes
                # 历史没取到时不要把所有股票都判成新高
                is_new_high = bool(high_60) and close >= high_60.get(tc, 0) * 0.999
                if not is_multi_limit and not is_new_high:
                    continue
                amount = _to_float(row['amount']) * 1000
                stocks.append({
                    "secid": f"{'1' if code.startswith('6') else '0'}.{code}",
                    "code": code,
                    "name": name_map.get(tc, str(row.get('name') or '')),
                    "zx": close,
                    "jk": _to_float(row['open']),
                    "zdf": zdf,
                    "zg": _to_float(row['high']),
                    "zd": _to_float(row['low']),
                    "cjl": _to_int(row['vol']),
                    "cje": round(amount, 2),
                    "hsl": mv_map.get(tc, {}).get('turnover', 0),
                    # 入选原因（东财口径）：multi_limit=近期多次涨停 / new_high_60=60日新高
                    "strongType": "multi_limit" if is_multi_limit else "new_high_60",
                    "limitTimes": limit_times_map.get(tc, 0),
                    "hybk": industry_map.get(tc, ''),
                    "ltsz": mv_map.get(tc, {}).get('circ_mv', 0),
                    "zsz": mv_map.get(tc, {}).get('total_mv', 0),
                })

            # 与东财池默认排序一致：按涨跌幅降序
            stocks.sort(key=lambda x: x['zdf'], reverse=True)
            result = {
                "stocks": stocks,
                "date": d,
                "count": len(stocks),
                "multi_limit_count": len([s for s in stocks if s['strongType'] == 'multi_limit']),
                "new_high_count": len([s for s in stocks if s['strongType'] == 'new_high_60']),
                "min_limit_times": min_times,
                "limit_source": limit_source,
            }
            write_cache(cache_key, result)
            print(f"[get_strong_pool] {d} 共 {result['count']} 只"
                  f"（多次涨停 {result['multi_limit_count']} / 60日新高 {result['new_high_count']}）")
            return result
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_wind_vane(date: Optional[str] = None, min_limit_times: int = 2) -> Dict[str, Any]:
        """从当日强势股池里挑一只「市场情绪风向标」（重建历史时逐日预计算）

        只用 T 日收盘可得的数据（无前视）：
        - 情绪闸门：涨停家数 / 炸板率 / 最高连板，冰点或退潮直接输出「无风向标」；
        - 候选：当日强势股池（60日新高 ∪ 近 T 日 ≥N 次涨停）；
        - 五维打分（横截面分位后加权）：带动性 30% / 身位 25% / 抗分歧 20% / 共识 15% / 延续 10%。

        :param date: 交易日 YYYYMMDD / YYYY-MM-DD
        :param min_limit_times: 强势股池「多次涨停」阈值（与 get_strong_pool 一致）
        """
        try:
            d = str(_standardize_date(date) if date else _now("%Y-%m-%d")).replace("-", "")[:8]
            min_times = max(1, int(min_limit_times or 2))
            ldf = _get_limit_list_d_df(d)
            gate = {"zt": 0, "dt": 0, "zb": 0, "zbl": 0.0, "height": 0, "min_limit_times": min_times}
            if ldf.empty:
                return {"date": d, "level": "无风向标", "gate": gate, "reason": "limit_list_d 无数据"}

            if "limit" not in ldf.columns:
                return {"date": d, "level": "无风向标", "gate": gate, "reason": "limit_list_d 缺少涨跌停类型"}
            limits = ldf["limit"].astype(str).str.upper()
            zt = int((limits == "U").sum())
            dt_count = int((limits == "D").sum())
            zb = int((limits == "Z").sum())
            zbl = round(zb / max(zt + zb, 1), 4)
            ups = ldf[limits == "U"]
            heights = [
                _to_int(v)
                for v in (ups["limit_times"].tolist() if "limit_times" in ups.columns else [])
                if pd.notna(v)
            ]
            height = int(max(heights) if heights else 0)
            gate.update({"zt": zt, "dt": dt_count, "zb": zb, "zbl": zbl, "height": height})

            pool = TushareAPI.get_strong_pool(d, min_times) or {}
            stocks = pool.get("stocks") or []
            if pool.get("error") or not stocks:
                return {"date": d, "level": "无风向标", "gate": gate, "reason": pool.get("error") or "当日无强势股"}

            # 情绪闸门：冰点 / 退潮期宁可不给锚
            if zt < 20 or height <= 2 or zbl > 0.5:
                level = "无风向标"
            elif zt < 50 or height <= 4:
                level = "低可信度"
            else:
                level = "正常"

            ld_map: Dict[str, Any] = {}
            for _, r in ldf.iterrows():
                ld_map[str(r.get("ts_code", "")).split(".")[0]] = r

            rows: List[Dict[str, Any]] = []
            for s in stocks:
                code = str(s.get("code") or "")
                lr = ld_map.get(code)
                ltsz = _to_float(s.get("ltsz"))  # 亿元
                fd_amount = _to_float(lr.get("fd_amount")) if lr is not None else 0.0  # 元
                up_stat = str(lr.get("up_stat") or "") if lr is not None else ""
                rows.append({
                    "secid": str(s.get("secid") or ""),
                    "code": code,
                    "name": str(s.get("name") or ""),
                    "hybk": str(s.get("hybk") or ""),
                    "zdf": _to_float(s.get("zdf")),
                    "amount": _to_float(s.get("cje")),
                    "limit_times": _to_int(lr.get("limit_times")) if lr is not None else _to_int(s.get("limitTimes")),
                    "n_up": _to_int(up_stat.split("/")[0]) if "/" in up_stat else 0,
                    "first_time": _hhmmss_to_minutes(lr.get("first_time")) if lr is not None else _hhmmss_to_minutes(""),
                    "open_times": _to_int(lr.get("open_times")) if lr is not None else 0,
                    # 封单额 / 流通市值：封板质量（越大越强，元 / 元）
                    "fd_ratio": (fd_amount / (ltsz * 1e8)) if (fd_amount > 0 and ltsz > 0) else 0.0,
                })

            # 带动性代理：相对同板块（池内）平均涨幅的超额收益
            by_bk: Dict[str, List[float]] = {}
            for r in rows:
                by_bk.setdefault(r["hybk"], []).append(r["zdf"])
            for r in rows:
                arr = by_bk.get(r["hybk"]) or []
                avg = sum(arr) / len(arr) if arr else r["zdf"]
                r["rel"] = r["zdf"] - avg

            lead = _pct_ranks([r["rel"] for r in rows])
            position = [
                0.6 * a + 0.4 * b
                for a, b in zip(
                    _pct_ranks([r["limit_times"] for r in rows]),
                    _pct_ranks([-r["first_time"] for r in rows]),
                )
            ]
            resist = [
                0.75 * a + 0.25 * b
                for a, b in zip(
                    _pct_ranks([r["fd_ratio"] for r in rows]),
                    _pct_ranks([-r["open_times"] for r in rows]),
                )
            ]
            consensus = _pct_ranks([r["amount"] for r in rows])
            streak = _pct_ranks([r["n_up"] for r in rows])
            for i, r in enumerate(rows):
                r["score"] = round(
                    0.30 * lead[i] + 0.25 * position[i] + 0.20 * resist[i] + 0.15 * consensus[i] + 0.10 * streak[i],
                    4,
                )
            rows.sort(key=lambda x: x["score"], reverse=True)

            result: Dict[str, Any] = {
                "date": d,
                "level": level,
                "gate": gate,
                "candidates": [
                    {
                        "secid": r["secid"],
                        "code": r["code"],
                        "name": r["name"],
                        "score": r["score"],
                        "limit_times": r["limit_times"],
                        "zdf": round(r["zdf"], 2),
                    }
                    for r in rows[:5]
                ],
            }
            if level == "无风向标":
                result["reason"] = "情绪冰点/退潮"
            else:
                top = rows[0]
                result.update({
                    "secid": top["secid"],
                    "code": top["code"],
                    "name": top["name"],
                    "score": top["score"],
                })
            return result
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_strong_stocks_batch(start_date: str, end_date: str) -> Dict[str, Any]:
        """批量生成指定时间段的每日强势股票（回测预生成用）"""
        try:
            pro = get_pro()
            start = start_date.replace('-', '')
            end = end_date.replace('-', '')

            # 检查批量缓存
            cache_key = f"strong_stocks_batch_{start}_{end}"
            cached = read_cache(cache_key, max_age_hours=24)
            if cached is not None:
                return cached

            # 获取交易日历
            cal_start = (datetime.strptime(start, '%Y%m%d') - timedelta(days=90)).strftime('%Y%m%d')
            cal_df = safe_api_call(pro.trade_cal, exchange='SSE', start_date=cal_start, end_date=end, is_open='1')
            if isinstance(cal_df, dict) and cal_df.get("error"):
                return cal_df
            all_trade_dates = sorted(cal_df['cal_date'].astype(str).tolist())

            target_dates = [d for d in all_trade_dates if start <= d <= end]
            if not target_dates:
                return {"error": "No trade dates in range"}

            # 需要的历史数据日期（含前60日）
            hist_start_idx = max(0, len(all_trade_dates) - len(target_dates) - 60)
            hist_dates = all_trade_dates[hist_start_idx:]

            print(f"[get_strong_stocks_batch] 获取 {len(hist_dates)} 个交易日全市场数据...")

            # 批量获取所有日期的 daily 数据（带缓存）
            daily_data = {}
            for td in hist_dates:
                cache_key_daily = f"daily_all_{td}"
                cached_daily = read_cache(cache_key_daily, max_age_hours=8760)
                if cached_daily and isinstance(cached_daily, list):
                    daily_data[td] = pd.DataFrame(cached_daily)
                else:
                    df = safe_api_call(pro.daily, trade_date=td)
                    if isinstance(df, pd.DataFrame) and not df.empty:
                        write_cache(cache_key_daily, df_to_records(df))
                        daily_data[td] = df

            # 获取涨停数据
            limit_data = {}
            for td in target_dates:
                cache_key_limit = f"limit_up_{td}"
                cached_limit = read_cache(cache_key_limit, max_age_hours=24)
                if cached_limit and isinstance(cached_limit, list):
                    limit_data[td] = set(pd.DataFrame(cached_limit)['ts_code'].tolist())
                else:
                    df = safe_api_call(pro.limit_list, trade_date=td)
                    if isinstance(df, pd.DataFrame) and not df.empty:
                        codes = set(df[df['limit'] == 'U']['ts_code'].tolist())
                        limit_data[td] = codes
                        write_cache(cache_key_limit, [{'ts_code': c} for c in codes])

            # 获取股票名称和行业（带缓存复用）
            name_map, industry_map = _get_stock_basic_maps()

            # 逐日计算60日新高并筛选
            result = {}
            for td in target_dates:
                idx = hist_dates.index(td)
                start_idx = max(0, idx - 60)
                past_dates = hist_dates[start_idx:idx]

                past_frames = [daily_data[d] for d in past_dates if d in daily_data]
                if not past_frames:
                    continue

                past_df = pd.concat(past_frames, ignore_index=True)
                high_60 = past_df.groupby('ts_code')['high'].max().to_dict()

                if td not in daily_data:
                    continue
                today_df = daily_data[td]

                stocks = []
                for _, row in today_df.iterrows():
                    tc = str(row['ts_code'])
                    code = tc.split('.')[0]
                    market = '1' if code.startswith('6') else '0'
                    secid = f"{market}.{code}"
                    close = _to_float(row['close'])
                    open = _to_float(row['open'])
                    high = _to_float(row['high'])
                    low = _to_float(row['low'])
                    pre_close = _to_float(row['pre_close'])
                    vol = _to_int(row['vol'])
                    amount = _to_float(row['amount']) * 1000
                    zdf = _to_float(row['pct_chg'])

                    is_limit = tc in limit_data.get(td, set())
                    if not is_limit:
                        if code.startswith('30') or code.startswith('68') or code.startswith('8') or code.startswith('9'):
                            is_limit = zdf >= 19.9
                        else:
                            is_limit = zdf >= 9.9

                    is_new_high = close >= high_60.get(tc, 0) * 0.999

                    if is_limit or is_new_high:
                        stocks.append({
                            "secid": secid,
                            "code": code,
                            "name": name_map.get(tc, ''),
                            "zx": close,
                            "jk": open,
                            "zdf": zdf,
                            "zg": high,
                            "zd": low,
                            "cjl": vol,
                            "cje": round(amount, 2),
                            "strongType": "limit_up" if is_limit else "new_high_60",
                            "hybk": industry_map.get(tc, ''),
                            "ltsz": 0,
                        })

                result[td] = {
                    "stocks": stocks,
                    "count": len(stocks),
                }

            final_result = {
                "dates": result,
                "start_date": start,
                "end_date": end,
            }

            write_cache(cache_key, final_result)
            print(f"[get_strong_stocks_batch] 完成: {len(target_dates)} 天, 共 {sum(len(v['stocks']) for v in result.values())} 只强势股票")
            return final_result
        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def get_board_stage(
        date: Optional[str] = None,
        min_limit_times: int = 2,
        pool_codes: Optional[List[str]] = None,
        config: Optional[Dict[str, Any]] = None,
        trade_date: Optional[str] = None,
    ) -> Dict[str, Any]:
        """板块效应启动判定：委托给只读的 sector_engine 模块。

        新引擎按《最佳方案实现指令》产出「每个交易日、每个行业」的启动复盘标签与四态阶段：
        成分池只用当日快照、只对计数做 EMA、阈值全部为当日横截面分位、资金项反向、
        分时特征不进质量分、严格 point-in-time。前端只消费输出 JSON，不重算任何判定。

        ``min_limit_times`` / ``pool_codes`` 是旧接口遗留参数：新引擎一律只读
        ``strong_pool_YYYYMMDD_2`` 当日快照，不接受界面注入的池子，避免破坏
        point-in-time 口径，保留参数只为兼容旧调用方。
        """
        try:
            import sector_engine

            # 训练模式：把数据截止日传给引擎，防止请求日期晚于训练日时读到未来数据
            as_of = get_as_of_date()
            sector_engine.set_as_of_date(as_of)
            target = trade_date or date
            if as_of and target and str(target).replace('-', '')[:8] > as_of:
                target = as_of
            result = sector_engine.SectorAPI.evaluate(trade_date=target, config=config or {})
            if not isinstance(result, dict):
                return {'error': '板块阶段引擎返回格式异常', 'records': []}
            return result
        except Exception as e:
            # 错误也用中文，并保留最小可渲染结构
            return {
                'engine': 'sector_engine',
                'version': '1.0',
                'trade_date': str(trade_date or date or ''),
                'error': str(e),
                'records': [],
                'coverage': {'industries': 0, 'warnings': ['板块阶段引擎加载失败：%s' % e]},
                'summary': {'n_records': 0, 'n_start': 0, 'start_industries': [], 'stage_counts': {}},
            }

    @staticmethod
    def score_board_strength(
        boards: Optional[List[Dict[str, Any]]] = None,
        as_of: Optional[str] = None,
        window: int = 20,
    ) -> Dict[str, Any]:
        """板块日K强势度评分 v1.1（BKList「交易模式」结果列表的数据源）。

        严格按《板块日K强势度评分_调整说明 v1.1》：
          - 成份股日线取本地 daily.db/daily_kline 的 qfq 数据，一次 SQL 读满 window+base_days 个交易日；
          - 成份股名单取 api_cache 的 dc_member_BKxxxx.DC（缺失时回退 board_stocks_90.BKxxxx 快照），
            只取不晚于 as_of 的最近一份，避免前视；科创板(688/689)与北交所(8/4/920/.BJ)不纳入；
          - 全 A 等权基准由纳入评分的成份股并集按日聚合，模型内部完成市场中性化与双轨输出；
          - as_of 默认取训练日（--as-of-date），训练模式下不会读到未来数据。

        返回 {rows: [每个板块的 40 余列明细], as_of, window, scored, skipped}。
        """
        try:
            import re
            import board_strength_model as BSM
            import stock_db

            day = str(as_of or get_as_of_date() or datetime.now().strftime('%Y%m%d')).replace('-', '')[:8]
            day_fmt = f'{day[:4]}-{day[4:6]}-{day[6:8]}'
            cfg = dict(BSM.CFG_SECTOR)
            cfg['window'] = max(5, min(60, int(window or 20)))
            needed = cfg['window'] + cfg['base_days'] + 5

            def _diag(msg: str):
                # 走 stderr，实时出现在主进程终端（stdout 被 py_service 缓冲到请求结束时）
                sys.stderr.write(f'[score_board_strength] {msg}\n')
                sys.stderr.flush()

            _diag(f'start window={cfg["window"]} boards={len(boards or [])} needed={needed}')
            _emit_progress(f'板块评分：准备 {len(boards or [])} 个板块', 5)

            conn = stock_db._conn(stock_db._DAILY_DB)

            def _recent(cache, cutoff):
                if not isinstance(cache, dict):
                    return None
                keys = sorted(
                    [k for k in cache if str(k).replace('-', '')[:8] <= cutoff], reverse=True
                )
                return cache[keys[0]] if keys else None

            def _ts_code(x: Dict[str, Any]) -> str:
                c = str(x.get('code') or '').strip()
                if not c:
                    return ''
                if c.startswith(('6', '9')):
                    return c + '.SH'
                if c.startswith(('8', '4', '920')):
                    return c + '.BJ'
                return c + '.SZ'

            def _is_excluded_stock(code: str) -> bool:
                """评分口径排除科创板(688/689)与北交所(8/4/920, .BJ)。"""
                c = str(code)
                pure = c.split('.')[0]
                return c.endswith('.BJ') or pure.startswith(('688', '689', '8', '4', '920'))

            _loaded_members: Dict[str, List[str]] = {}

            def _load_board_members(pure: str, secid: str = '') -> List[str]:
                """取不晚于 as_of 的成份股；本地缓存没有历史快照时主动走 Tushare 补齐。"""
                if pure in _loaded_members:
                    return _loaded_members[pure]
                cache_key = f'dc_member_{pure}.DC'
                recs = _recent(read_cache(cache_key, max_age_hours=None), day)
                codes = (
                    [str(r.get('con_code') or '') for r in recs if isinstance(r, dict)]
                    if isinstance(recs, list) else []
                )
                if not codes:
                    try:
                        fetched = _cached_dc_member(get_pro(), f'{pure}.DC', day)
                        if isinstance(fetched, pd.DataFrame) and not fetched.empty:
                            codes = [str(r.get('con_code') or '') for r in df_to_records(fetched)]
                            _diag(f'members auto-fetched {pure} @ {day}: {len(codes)}')
                    except Exception as e:
                        _diag(f'members auto-fetch failed {pure}: {e}')
                if not codes:
                    try:
                        end = _real_today_str()
                        start = (datetime.strptime(day, '%Y%m%d') - timedelta(days=400)).strftime('%Y%m%d')
                        hist = safe_api_call(
                            get_pro().query, 'dc_member',
                            ts_code=f'{pure}.DC', start_date=start, end_date=end,
                        )
                        if isinstance(hist, pd.DataFrame) and not hist.empty:
                            hist = hist.copy()
                            hist['_d'] = hist['trade_date'].astype(str)
                            earlier = hist[hist['_d'] <= day]
                            use = earlier if not earlier.empty else hist
                            snap = str(use['_d'].max())
                            codes = [
                                str(r.get('con_code') or '')
                                for r in df_to_records(use[use['_d'] == snap])
                            ]
                            _diag(f'members fallback snapshot {pure}: {snap} ({len(codes)}), as_of={day}')
                    except Exception as e:
                        _diag(f'members fallback failed {pure}: {e}')
                if not codes and secid:
                    snap = _recent(read_cache(f'board_stocks_{secid}', max_age_hours=None), day)
                    if isinstance(snap, dict):
                        codes = [_ts_code(x) for x in (snap.get('stocks') or []) if isinstance(x, dict)]
                result = sorted({c for c in codes if c and not _is_excluded_stock(c)})
                _loaded_members[pure] = result
                return result

            def _collect_member_codes() -> List[str]:
                """只取纳入评分的成份股代码并集，载入历史快照时并发拉取并上报进度。"""
                pairs = []
                for b in boards or []:
                    raw_code = str(b.get('code') or b.get('secid') or '')
                    m = re.search(r'BK\d+', raw_code)
                    pure = m.group(0) if m else ''
                    if pure:
                        pairs.append((pure, str(b.get('secid') or '')))
                codes = set()
                total = len(pairs)
                if not total:
                    return []
                try:
                    from concurrent.futures import ThreadPoolExecutor, as_completed
                    with ThreadPoolExecutor(max_workers=6) as ex:
                        futures = [ex.submit(_load_board_members, p, s) for p, s in pairs]
                        done = 0
                        for fut in as_completed(futures):
                            try:
                                codes.update(fut.result())
                            except Exception as e:
                                _diag(f'members load failed: {e}')
                            done += 1
                            if done % 10 == 0 or done == total:
                                pct = 10 + int(20 * done / total)
                                _emit_progress(f'板块评分：加载成份股快照 {done}/{total}', pct)
                except Exception as e:
                    _diag(f'members parallel load failed: {e}')
                    for p, s in pairs:
                        codes.update(_load_board_members(p, s))
                return sorted(codes)

            def _backfill_missing_qfq(member_codes: List[str]):
                """本地 qfq 日线缺股票/缺日期时，用 Tushare 全市场日线 + 复权因子批量补齐。

                仍然只用 Tushare 数据，但不再逐只调用个股接口：每个交易日只请求一次
                pro.daily(trade_date=...) 和 pro.adj_factor(trade_date=...)，按
                close * factor / base 手动算成前复权后批量写回。几千只股票也只需几十次 API。
                """
                if not member_codes:
                    return
                expected = _last_trade_date_on_or_before(day_fmt)
                if not expected:
                    return
                start = (datetime.strptime(expected, '%Y-%m-%d') - timedelta(days=needed * 2)).strftime('%Y-%m-%d')
                cal = sorted(
                    str(d) for d in _db_load_trade_cal_range(start, expected)
                    if str(d) <= expected
                )[-needed:]
                if not cal:
                    return
                _diag(f'qfq backfill: expected={expected} dates={len(cal)}')

                code_set = set(member_codes)
                q = ','.join('?' * len(member_codes))
                existing = {
                    (str(r[0]), str(r[1])) for r in conn.execute(
                        "SELECT ts_code, trade_date FROM daily_kline WHERE kind='stock' "
                        "AND period='daily' AND adjust='qfq' AND trade_date>=? "
                        "AND ts_code IN (" + q + ")",
                        [cal[0]] + member_codes,
                    ).fetchall()
                }
                missing_pairs = {
                    (c, d) for c in member_codes for d in cal if (c, d) not in existing
                }
                if not missing_pairs:
                    return
                stocks_to_write = {c for c, _ in missing_pairs}
                _diag(f'qfq backfill: missing pairs={len(missing_pairs)} stocks={len(stocks_to_write)}')

                raw_maps: Dict[str, Dict[str, Dict[str, Any]]] = {}
                factor_maps: Dict[str, Dict[str, float]] = {}
                for i, d in enumerate(cal):
                    compact = d.replace('-', '')
                    raw = safe_api_call(get_pro().daily, trade_date=compact)
                    fac = safe_api_call(get_pro().adj_factor, trade_date=compact)
                    raw_maps[d] = {
                        str(r.get('ts_code')): r for r in df_to_records(raw)
                        if str(r.get('ts_code')) in stocks_to_write
                    } if isinstance(raw, pd.DataFrame) and not raw.empty else {}
                    factor_maps[d] = {
                        str(r.get('ts_code')): float(r.get('adj_factor'))
                        for r in df_to_records(fac)
                        if str(r.get('ts_code')) in stocks_to_write
                        and r.get('adj_factor') is not None
                    } if isinstance(fac, pd.DataFrame) and not fac.empty else {}
                    _emit_progress(
                        f'板块评分：拉取 Tushare 日线/复权因子 {i + 1}/{len(cal)}',
                        31 + int(12 * (i + 1) / len(cal)),
                    )

                # 某些 Tushare 权限下 adj_factor 不支持按 trade_date 批量取，退化为按股票取（仍是 Tushare）
                if not any(factor_maps.values()):
                    _diag('adj_factor by trade_date unavailable, fallback to per-stock factors')
                    for code in stocks_to_write:
                        try:
                            full = get_adj_factors_full(code)
                            if not isinstance(full, pd.DataFrame) or full.empty:
                                continue
                            fmap = {
                                str(k).replace('-', ''): float(v)
                                for k, v in zip(full['trade_date'].astype(str), full['adj_factor'])
                            }
                            for d in cal:
                                v = fmap.get(d.replace('-', ''))
                                if v is not None:
                                    factor_maps[d][code] = v
                        except Exception:
                            continue

                # 每只股票用窗口内最近的有效因子作 base，整段统一缩放，避免新旧数据拼接处出现假跳空
                eff_factor: Dict[tuple, float] = {}
                base_by_code: Dict[str, float] = {}
                for code in stocks_to_write:
                    last = None
                    for d in cal:
                        f = factor_maps[d].get(code)
                        if f is not None:
                            last = f
                        if last is not None:
                            eff_factor[(code, d)] = last
                    if last is not None:
                        base_by_code[code] = last

                rows = []
                for code in sorted(stocks_to_write):
                    base = base_by_code.get(code)
                    if not base:
                        continue
                    for d in cal:
                        r = raw_maps[d].get(code)
                        f = eff_factor.get((code, d))
                        if not r or not f:
                            continue
                        try:
                            ratio = float(f) / float(base)
                            sp = float(r.get('close') or 0) * ratio
                            if sp <= 0:
                                continue
                            rows.append((
                                code, d,
                                float(r.get('open') or 0) * ratio, sp,
                                float(r.get('high') or 0) * ratio, float(r.get('low') or 0) * ratio,
                                float(r.get('vol') or 0),
                                float(r.get('amount') or 0) * 1000,
                                float(r.get('pct_chg') or 0),
                                float(r.get('change') or 0),
                                float(r.get('hsl') or 0),
                                time.time(),
                            ))
                        except Exception:
                            continue
                if rows:
                    conn.executemany(
                        "INSERT INTO daily_kline(kind, ts_code, period, adjust, trade_date, "
                        "kp, sp, zg, zd, cjl, cje, zdf, zde, hsl, updated_at) "
                        "VALUES('stock', ?, 'daily', 'qfq', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                        "ON CONFLICT(kind, ts_code, period, adjust, trade_date) DO UPDATE SET "
                        "kp=excluded.kp, sp=excluded.sp, zg=excluded.zg, zd=excluded.zd, "
                        "cjl=excluded.cjl, cje=excluded.cje, zdf=excluded.zdf, "
                        "zde=excluded.zde, hsl=excluded.hsl, updated_at=excluded.updated_at",
                        rows,
                    )
                    conn.commit()
                _diag(f'qfq backfill: wrote {len(rows)} rows')
                _emit_progress(f'板块评分：补齐完成（{len(rows)} 条日线）', 44)

            _diag('check qfq coverage')
            _emit_progress('板块评分：检查并补齐成份股日线', 30)
            _backfill_missing_qfq(_collect_member_codes())
            _emit_progress('板块评分：个股日线检查完成', 45)

            dates = [
                str(r[0]) for r in conn.execute(
                    "SELECT DISTINCT trade_date FROM daily_kline "
                    "WHERE kind='stock' AND period='daily' AND adjust='qfq' "
                    "AND trade_date <= ? ORDER BY trade_date DESC LIMIT ?",
                    (day_fmt, needed),
                ).fetchall()
            ]
            _diag(f'trade_dates={len(dates)}')
            if len(dates) < cfg['window'] + 10:
                return {'error': '本地 qfq 日线不足，无法计算板块强势度', 'rows': [],
                        'as_of': day, 'window': cfg['window'], 'scored': 0, 'skipped': []}
            start = dates[-1]
            raw = conn.execute(
                "SELECT ts_code, trade_date, kp, sp, zg, zd, cjl, cje FROM daily_kline "
                "WHERE kind='stock' AND period='daily' AND adjust='qfq' "
                "AND trade_date BETWEEN ? AND ?",
                (start, day_fmt),
            ).fetchall()
            _diag(f'raw klines={len(raw)} start={start}')
            if not raw:
                return {'error': '本地 qfq 日线为空', 'rows': [],
                        'as_of': day, 'window': cfg['window'], 'scored': 0, 'skipped': []}

            daily = pd.DataFrame(
                [dict(ts_code=r[0], trade_date=str(r[1]), open=r[2], close=r[3],
                      high=r[4], low=r[5], vol=r[6], amount=r[7]) for r in raw]
            )
            for c in ('open', 'close', 'high', 'low', 'vol', 'amount'):
                daily[c] = pd.to_numeric(daily[c], errors='coerce')
            daily = daily.dropna(subset=['close'])

            def _limit_pct(code: str) -> float:
                c = str(code)[:6]
                if c.startswith(('300', '301', '688', '689')):
                    return 0.20
                if c.startswith(('8', '4', '920')):
                    return 0.30
                return 0.10

            daily['limit_pct'] = daily['ts_code'].map(_limit_pct)

            sector_map: Dict[str, List[str]] = {}
            skipped: List[Dict[str, str]] = []
            board_names: Dict[str, str] = {}
            for b in boards or []:
                secid = str(b.get('secid') or '')
                raw_code = str(b.get('code') or secid)
                m = re.search(r'BK\d+', raw_code)
                pure = m.group(0) if m else ''
                if not secid or not pure:
                    continue
                board_names[secid] = str(b.get('name') or '')

                # 成份股快照缺失时由 _load_board_members 自动走 Tushare dc_member 补齐，
                # 历史日期也会取不晚于 as_of 的最近一份，避免前视。
                codes = _load_board_members(pure, secid)
                if len(codes) < cfg['min_members']:
                    reason = (
                        '缺少成份股名单：Tushare dc_member 未返回可用快照'
                        if not codes else
                        f'成份股仅 {len(codes)} 只，少于评分下限 {cfg["min_members"]} 只'
                    )
                    skipped.append({'secid': secid, 'name': str(b.get('name') or ''), 'reason': reason})
                    continue
                sector_map[secid] = codes

            _diag(f'sector_map={len(sector_map)} skipped={len(skipped)}')
            _emit_progress(f'板块评分：成份股就绪（{len(sector_map)} 个板块）', 55)
            if not sector_map:
                return {'error': '没有可用的板块成份股映射（请先点开一次板块成份股列表以建立缓存）',
                        'rows': [], 'as_of': day, 'window': cfg['window'],
                        'scored': 0, 'skipped': skipped}

            _diag('enter score_boards')
            _emit_progress('板块评分：计算 S1~S5 与修正项', 70)
            scores = BSM.score_boards(daily, sector_map, as_of=day, cfg=cfg)
            _diag(f'score_boards done scored={len(scores)}')
            _emit_progress('板块评分：汇总结果', 90)
            rows = []
            for secid, m in scores.items():
                r = dict(m)
                r['secid'] = secid
                rows.append(r)
            # 模型内部因本地日线不足跳过的板块也给出原因，避免「有成份股却没分数」时只有笼统提示
            for secid in sector_map:
                if secid not in scores:
                    skipped.append({'secid': secid, 'name': board_names.get(secid, ''),
                                    'reason': '本地成份股日线不足，模型未出分'})
            # JSON 不能表示 NaN/Infinity：渲染层 JSON.parse 会直接抛错，表现为一直转圈。
            # 这里把非有限数值清零，并在 stderr 打出字段名，便于定位真实数据里哪一个指标坏了。
            def _clean_row_values():
                for r in rows:
                    for k, v in list(r.items()):
                        if v is None or isinstance(v, bool):
                            continue
                        val = v
                        if hasattr(val, 'item'):
                            try:
                                val = val.item()
                            except Exception:
                                continue
                        if isinstance(val, (int, float)) and not math.isfinite(val):
                            _diag(f'non-finite field {k}={val} sector={r.get("secid")}')
                            r[k] = 0.0
                        elif val is not v:
                            r[k] = val

            _clean_row_values()
            rows.sort(key=lambda r: -(r.get('score_alpha') or 0))
            _emit_progress('板块评分：完成', 100)
            return {'rows': rows, 'as_of': day, 'window': cfg['window'],
                    'scored': len(rows), 'skipped': skipped, 'members': len(sector_map)}
        except Exception as e:
            return {'error': str(e), 'rows': [], 'as_of': str(as_of or ''),
                    'window': int(window or 20), 'scored': 0, 'skipped': []}

    # ------------------ 选股模块（整合 stock_selector.py）------------------

    @staticmethod
    def select_stocks(trade_date: str, industry_config: Optional[Dict[str, Any]] = None,
                      stock_config: Optional[Dict[str, Any]] = None,
                      buy_config: Optional[Dict[str, Any]] = None,
                      top_industries: int = 5, top_stocks_per_industry: int = 3) -> Dict[str, Any]:
        """A股行业-个股选股入口（整合 stock_selector 逻辑）

        流程: 行业趋势确认 -> 龙头识别 -> 排雷过滤 -> 择时信号

        Args:
            trade_date: 交易日期(YYYYMMDD)
            industry_config: 行业筛选配置 dict，可选字段见 IndustryFilterConfig
            stock_config: 个股筛选配置 dict，可选字段见 StockFilterConfig
            buy_config: 买入信号配置 dict，可选字段见 BuySignalConfig
            top_industries: 选取前N个行业
            top_stocks_per_industry: 每个行业选取前N只个股

        Returns:
            {"results": [...], "count": N, "trade_date": "..."}
        """
        try:
            selector = StockSelector()
            ind_cfg = IndustryFilterConfig(**(industry_config or {}))
            stock_cfg = StockFilterConfig(**(stock_config or {}))
            buy_cfg = BuySignalConfig(**(buy_config or {}))

            df = selector.select_stocks(
                trade_date=trade_date,
                industry_config=ind_cfg,
                stock_config=stock_cfg,
                buy_config=buy_cfg,
                top_industries=top_industries,
                top_stocks_per_industry=top_stocks_per_industry
            )

            if df.empty:
                return {"results": [], "count": 0, "trade_date": trade_date}

            # 转换为可 JSON 序列化的记录
            records = df_to_records(df)
            return {
                "results": records,
                "count": len(records),
                "trade_date": trade_date,
            }
        except Exception as e:
            return {"error": str(e)}




# ============ 选股模块配置类 ============

@dataclass
class IndustryFilterConfig:
    """行业筛选配置"""
    fund_flow_days: int = 5              # 资金流入计算天数
    fund_flow_rank_pct: float = 0.3      # 资金流入排名百分比(前30%)
    min_return_5d: float = 2.0           # 最小5日涨幅(%)
    min_rs: float = 1.1                  # 最小相对强弱
    require_ma_bull: bool = True         # 是否要求均线多头

@dataclass
class StockFilterConfig:
    """个股筛选配置"""
    leader_top_n: int = 5                # 行业内选取龙头数量
    min_circ_mv: float = 20              # 最小流通市值(亿)
    max_circ_mv: float = 800             # 最大流通市值(亿)
    min_avg_amount: float = 5000         # 最小日均成交额(万)
    min_profit_growth: float = -30       # 最小扣非净利润增速(%)
    max_decline_from_high: float = 15    # 距近期高点最大回撤(%)
    require_above_ma250: bool = False    # 是否要求股价在年线上方

@dataclass
class BuySignalConfig:
    """买入信号配置"""
    strategy: str = "breakout"           # breakout(突破)/callback(回调)/both
    breakout_volume_ratio: float = 1.5   # 突破时量比要求
    callback_to_ma: str = "ma10"         # 回调至哪条均线
    max_callback_depth: float = 8        # 最大回调深度(%)


class StockSelector:
    """
    A股行业-个股选股模块
    流程: 行业趋势确认 -> 龙头识别 -> 排雷过滤 -> 择时信号
    """

    def __init__(self):
        self.pro = get_pro()

    # ==================== 1. 行业筛选 ====================

    def get_l2_industries(self, src: str = 'SW2021', use_cache: bool = True) -> pd.DataFrame:
        """获取所有二级行业列表"""
        cache_key = f"l2_industries_{src}"
        if use_cache:
            cached = read_cache(cache_key, max_age_hours=168)
            if cached is not None and isinstance(cached, pd.DataFrame):
                return cached

        df = self.pro.index_classify(level='L2', src=src)
        if df is not None and not df.empty:
            write_cache(cache_key, df)
        return df

    def get_industry_kline(self, index_code: str, start_date: str, end_date: str) -> Optional[pd.DataFrame]:
        """获取申万行业指数K线 (sw_daily 接口，ID 327)

        sw_daily 返回字段: ts_code, trade_date, open, close, high, low, change, pct_change, vol, amount
        与 index_daily 字段基本一致，但 pct_chg 字段名为 pct_change
        """
        cache_key = f"industry_kline_{index_code}_{start_date}_{end_date}"
        cached = read_cache(cache_key, max_age_hours=168)
        if cached is not None and isinstance(cached, pd.DataFrame):
            return cached

        try:
            # 使用正确的接口名 sw_daily（申万行业指数日行情）
            df = safe_api_call(self.pro.sw_daily, ts_code=index_code, start_date=start_date, end_date=end_date)
            if isinstance(df, dict) and df.get("error"):
                print(f"[WARN] sw_daily 接口错误 {index_code}: {df.get('error')}")
                return None
            if df is not None and not df.empty:
                # 统一字段名：sw_daily 用 pct_change，统一为 pct_chg 以兼容后续计算
                if 'pct_change' in df.columns and 'pct_chg' not in df.columns:
                    df = df.rename(columns={'pct_change': 'pct_chg'})
                df = df.sort_values('trade_date').reset_index(drop=True)
                write_cache(cache_key, df)
                return df
        except Exception as e:
            print(f"[WARN] 获取行业K线失败 {index_code}: {e}")
        return None

    def calc_industry_fund_flow(self, industry_code: str, trade_date: str, days: int = 5) -> float:
        """计算行业N日资金净流入(通过成分股汇总)

        修复点：
        1. 使用 trade_cal 获取真实交易日，避免传入非交易日导致返回空
        2. 对 con_code 格式做容错（纯代码自动补 .SH/.SZ）
        3. 对 moneyflow 返回字段做容错（net_mf_amount 不存在时手动计算）
        4. 增加调试日志，方便排查
        """
        cache_key = f"industry_fund_flow_{industry_code}_{trade_date}_{days}"
        cached = read_cache(cache_key, max_age_hours=24)
        if cached is not None and isinstance(cached, (int, float)):
            return float(cached)

        # 获取该交易日的成分股（避免训练模式下的前视偏差）
        members = _get_sw_members_at(self.pro, industry_code, trade_date)
        if members is None or members.empty:
            print(f"[DEBUG fund_flow] {industry_code}: 无成分股")
            return 0.0

        # 使用 trade_cal 获取真实交易日范围
        pro = get_pro()
        try:
            end_dt = datetime.strptime(trade_date, "%Y%m%d")
            cal_start = (end_dt - timedelta(days=30)).strftime("%Y%m%d")
            cal_df = pro.trade_cal(exchange='SSE', start_date=cal_start, end_date=trade_date, is_open='1')
            if cal_df is not None and not cal_df.empty:
                trade_dates = sorted(cal_df['cal_date'].astype(str).tolist())
                if len(trade_dates) >= days:
                    start_date = trade_dates[-min(days*2, len(trade_dates))]
                    end_date = trade_dates[-1]
                else:
                    start_date = trade_dates[0] if trade_dates else (end_dt - timedelta(days=days*2)).strftime("%Y%m%d")
                    end_date = trade_dates[-1] if trade_dates else trade_date
            else:
                start_date = (end_dt - timedelta(days=days*2)).strftime("%Y%m%d")
                end_date = trade_date
        except Exception as e:
            print(f"[WARN fund_flow] trade_cal 失败: {e}")
            start_date = (datetime.strptime(trade_date, "%Y%m%d") - timedelta(days=days*2)).strftime("%Y%m%d")
            end_date = trade_date

        total_inflow = 0.0
        stock_codes = members['con_code'].tolist()
        success_count = 0
        fail_count = 0

        for code in stock_codes[:50]:
            # 确保 code 是 ts_code 格式（含 .SH/.SZ 后缀）
            ts_code = code
            if '.' not in code:
                ts_code = f"{code}.{'SH' if code.startswith('6') else 'SZ'}"

            try:
                df = self.pro.moneyflow(ts_code=ts_code, start_date=start_date, end_date=end_date)
                if df is None or df.empty:
                    fail_count += 1
                    continue

                # 取最近N个交易日
                df = df.sort_values('trade_date', ascending=False).head(days)

                # 字段名容错：优先 net_mf_amount，其次 net_amount，最后手动计算
                net_inflow = 0.0
                if 'net_mf_amount' in df.columns:
                    net_inflow = df['net_mf_amount'].sum()
                elif 'net_amount' in df.columns:
                    net_inflow = df['net_amount'].sum()
                else:
                    # 手动计算：大单+特大单净流入 = (buy_elg - sell_elg) + (buy_lg - sell_lg)
                    buy_elg = df['buy_elg_amount'].sum() if 'buy_elg_amount' in df.columns else 0
                    sell_elg = df['sell_elg_amount'].sum() if 'sell_elg_amount' in df.columns else 0
                    buy_lg = df['buy_lg_amount'].sum() if 'buy_lg_amount' in df.columns else 0
                    sell_lg = df['sell_lg_amount'].sum() if 'sell_lg_amount' in df.columns else 0
                    net_inflow = (buy_elg - sell_elg) + (buy_lg - sell_lg)

                total_inflow += float(net_inflow)
                success_count += 1

            except Exception as e:
                fail_count += 1
                if fail_count <= 3:  # 只打印前3个错误，避免日志刷屏
                    print(f"[WARN fund_flow] moneyflow 失败 {ts_code}: {e}")
                continue

        result = float(total_inflow)
        print(f"[DEBUG fund_flow] {industry_code}: {result/1e8:.4f}亿, 成功:{success_count}, 失败:{fail_count}, 日期:{start_date}~{end_date}")
        write_cache(cache_key, result)
        return result

    def calc_industry_trend_score(self, kline: pd.DataFrame) -> Dict:
        """计算行业趋势强度得分"""
        if kline is None or len(kline) < 60:
            print(f"[DEBUG calc_industry_trend_score] K线不足: {len(kline) if kline else 0} 条（需>=60）")
            return {"total": 0, "ret_5d": 0, "ret_20d": 0, "ma_bull": False, "rs": 0}

        df = kline.copy()
        df['ma5'] = df['close'].rolling(5).mean()
        df['ma10'] = df['close'].rolling(10).mean()
        df['ma20'] = df['close'].rolling(20).mean()
        df['ma60'] = df['close'].rolling(60).mean()

        latest = df.iloc[-1]
        prev_5 = df.iloc[-5] if len(df) >= 5 else df.iloc[0]
        prev_20 = df.iloc[-20] if len(df) >= 20 else df.iloc[0]

        # 5日涨幅
        ret_5d = (latest['close'] / prev_5['close'] - 1) * 100 if prev_5['close'] > 0 else 0
        # 20日涨幅
        ret_20d = (latest['close'] / prev_20['close'] - 1) * 100 if prev_20['close'] > 0 else 0

        # 均线多头排列
        ma_bull = (latest['ma5'] > latest['ma10'] > latest['ma20'] > latest['ma60'])

        # 相对强弱(与沪深300比较，简化版)
        rs = 1.0  # 实际使用需获取沪深300数据

        # 综合得分 (0-100)
        score = 0
        score += min(max(ret_5d * 3, 0), 30)      # 5日涨幅最多30分
        score += min(max(ret_20d * 1.5, 0), 20)   # 20日涨幅最多20分
        score += 25 if ma_bull else 0              # 均线多头25分
        score += 25 if ret_5d > 0 and ret_20d > 0 else 0  # 双正25分

        print(f"[DEBUG calc_industry_trend_score] close={latest['close']:.2f}, ma5={latest['ma5']:.2f}, ma10={latest['ma10']:.2f}, ma20={latest['ma20']:.2f}, ma60={latest['ma60']:.2f}, ma_bull={ma_bull}, ret_5d={ret_5d:.2f}, ret_20d={ret_20d:.2f}, score={score}")

        return {
            "total": score,
            "ret_5d": round(ret_5d, 2),
            "ret_20d": round(ret_20d, 2),
            "ma_bull": ma_bull,
            "rs": round(rs, 2)
        }

    def filter_industries(self, trade_date: str, config: IndustryFilterConfig = None, return_all: bool = False) -> pd.DataFrame:
        """
        筛选值得投资的二级行业
        当 return_all=True 时返回所有行业（不过滤），并增加 passed 字段标记是否通过条件
        """
        if config is None:
            config = IndustryFilterConfig()

        print(f"[DEBUG filter_industries] 开始筛选，trade_date={trade_date}, return_all={return_all}, config={config}")

        industries = self.get_l2_industries()
        if industries is None or industries.empty:
            print("[ERROR] 无法获取行业列表")
            return pd.DataFrame()

        print(f"[DEBUG filter_industries] 获取到 {len(industries)} 个二级行业")

        # 计算K线起始日期
        end_dt = datetime.strptime(trade_date, "%Y%m%d")
        start_dt = end_dt - timedelta(days=120)
        start_date = start_dt.strftime("%Y%m%d")
        print(f"[DEBUG filter_industries] K线查询范围: {start_date} ~ {trade_date}")

        results = []
        total = len(industries)
        kline_fail_count = 0

        for idx, (_, row) in enumerate(industries.iterrows()):
            code = row['index_code']
            name = row['industry_name']

            if idx % 10 == 0:
                print(f"[PROGRESS] 行业筛选 {idx}/{total}: {name}")

            # 获取行业K线
            kline = self.get_industry_kline(code, start_date, trade_date)
            if kline is None or len(kline) < 20:
                kline_fail_count += 1
                # 返回占位数据，确保列表完整
                results.append({
                    'industry_code': code,
                    'industry_name': name,
                    'trend_score': 0,
                    'ret_5d': 0,
                    'ret_20d': 0,
                    'ma_bull': False,
                    'fund_flow': 0,
                    'kline': None,
                    'calculated': False,
                })
                continue

            # 计算趋势得分
            trend = self.calc_industry_trend_score(kline)

            # 计算资金流入
            fund_flow = self.calc_industry_fund_flow(code, trade_date, config.fund_flow_days)

            results.append({
                'industry_code': code,
                'industry_name': name,
                'trend_score': trend['total'],
                'ret_5d': trend['ret_5d'],
                'ret_20d': trend['ret_20d'],
                'ma_bull': trend['ma_bull'],
                'fund_flow': round(fund_flow / 1e8, 2),  # 转为亿元
                'kline': kline if not return_all else None,  # return_all 时不保留 kline 减少序列化开销
                'calculated': True,
            })

        print(f"[DEBUG filter_industries] K线获取成功: {len([r for r in results if r['calculated']])}/{total}, 失败: {kline_fail_count}")

        df = pd.DataFrame(results)

        # 资金流入排名（只对计算成功的排名）
        df['fund_flow_rank'] = df[df['calculated']]['fund_flow'].rank(ascending=False, pct=True)
        df['fund_flow_rank'] = df['fund_flow_rank'].fillna(1.0)  # 未计算的排到最后

        # 计算是否通过过滤条件
        cond1 = df['trend_score'] >= 40
        cond2 = df['ret_5d'] >= config.min_return_5d
        cond3 = df['fund_flow_rank'] <= config.fund_flow_rank_pct
        cond4 = df['ma_bull'] if config.require_ma_bull else pd.Series([True] * len(df))
        df['passed'] = cond1 & cond2 & cond3 & cond4

        # 综合得分（对所有行业计算，未计算的为0）
        df['composite_score'] = (
            df['trend_score'] * 0.6 +
            (1 - df['fund_flow_rank']) * 40
        ).fillna(0)

        if return_all:
            # 不过滤，返回所有，按 composite_score 降序
            return df.sort_values('composite_score', ascending=False).reset_index(drop=True)

        # 过滤模式：只返回通过的
        filtered = df[df['passed']].copy()
        return filtered.sort_values('composite_score', ascending=False).reset_index(drop=True)

    # ==================== 2. 个股龙头识别 ====================

    def get_stock_kline(self, ts_code: str, start_date: str, end_date: str) -> Optional[pd.DataFrame]:
        """获取个股K线"""
        cache_key = f"stock_kline_{ts_code}_{start_date}_{end_date}"
        cached = read_cache(cache_key, max_age_hours=168)
        if cached is not None and isinstance(cached, pd.DataFrame):
            return cached

        try:
            df = self.pro.daily(ts_code=ts_code, start_date=start_date, end_date=end_date)
            if df is not None and not df.empty:
                df = df.sort_values('trade_date').reset_index(drop=True)
                write_cache(cache_key, df)
                return df
        except Exception as e:
            print(f"[WARN] 获取个股K线失败 {ts_code}: {e}")
        return None

    def get_stock_basic(self, ts_code: str, trade_date: str) -> Optional[pd.DataFrame]:
        """获取个股基本面数据"""
        try:
            return self.pro.daily_basic(ts_code=ts_code, trade_date=trade_date)
        except Exception:
            return None

    def get_stock_fina(self, ts_code: str, period: str = None) -> Optional[pd.DataFrame]:
        """获取个股财务指标"""
        try:
            if period:
                return self.pro.fina_indicator(ts_code=ts_code, period=period)
            else:
                return self.pro.fina_indicator(ts_code=ts_code)
        except Exception:
            return None

    def get_limit_list(self, ts_code: str, start_date: str, end_date: str) -> Optional[pd.DataFrame]:
        """获取个股涨停记录"""
        try:
            return self.pro.limit_list(ts_code=ts_code, start_date=start_date, end_date=end_date)
        except Exception:
            return None

    def calc_stock_leader_score(self, ts_code: str, trade_date: str, 
                                 industry_kline: pd.DataFrame = None) -> Optional[Dict]:
        """
        计算个股龙头得分
        """
        end_dt = datetime.strptime(trade_date, "%Y%m%d")
        start_dt = end_dt - timedelta(days=60)
        start_date = start_dt.strftime("%Y%m%d")

        # 获取个股K线
        kline = self.get_stock_kline(ts_code, start_date, trade_date)
        if kline is None or len(kline) < 20:
            return None

        latest = kline.iloc[-1]
        prev_5 = kline.iloc[-5] if len(kline) >= 5 else kline.iloc[0]
        prev_20 = kline.iloc[-20] if len(kline) >= 20 else kline.iloc[0]

        # 涨幅
        ret_5d = (latest['close'] / prev_5['close'] - 1) * 100 if prev_5['close'] > 0 else 0
        ret_20d = (latest['close'] / prev_20['close'] - 1) * 100 if prev_20['close'] > 0 else 0

        # 资金流入
        try:
            fund = self.pro.moneyflow(ts_code=ts_code, start_date=start_date, end_date=trade_date)
            net_inflow = fund['net_mf_amount'].sum() if fund is not None else 0
        except:
            net_inflow = 0

        # 涨停次数
        limit = self.get_limit_list(ts_code, start_date, trade_date)
        limit_count = len(limit) if limit is not None else 0

        # 基本面
        basic = self.get_stock_basic(ts_code, trade_date)
        circ_mv = basic['circ_mv'].iloc[0] if basic is not None else 0
        turnover = basic['turnover_rate'].iloc[0] if basic is not None else 0

        # 与行业相关性(简化)
        industry_corr = 0.5
        if industry_kline is not None and len(industry_kline) >= 20:
            stock_ret = kline['close'].pct_change().dropna().tail(20)
            ind_ret = industry_kline['close'].pct_change().dropna().tail(20)
            if len(stock_ret) == len(ind_ret) and len(stock_ret) > 5:
                industry_corr = stock_ret.corr(ind_ret)

        # 龙头得分 (0-100)
        score = 0
        score += min(max(ret_5d * 3, 0), 25)           # 5日涨幅 25分
        score += min(max(ret_20d * 1.5, 0), 15)        # 20日涨幅 15分
        score += min(max(math.log1p(abs(net_inflow/1e6)) * 5, 0), 20)  # 资金 20分
        score += limit_count * 5                         # 涨停 每次5分，最多20分
        score += min(max(turnover * 2, 0), 10)          # 换手率 10分
        score += max(industry_corr * 10, 0)              # 行业相关性 10分

        return {
            'ts_code': ts_code,
            'ret_5d': round(ret_5d, 2),
            'ret_20d': round(ret_20d, 2),
            'net_inflow': round(net_inflow / 1e6, 2),  # 百万元
            'limit_count': limit_count,
            'circ_mv': round(circ_mv, 2),
            'turnover': round(turnover, 2),
            'industry_corr': round(industry_corr, 2),
            'leader_score': round(score, 2),
            'kline': kline
        }

    # ==================== 3. 排雷过滤 ====================

    def risk_filter(self, ts_code: str, trade_date: str, 
                    config: StockFilterConfig = None) -> Tuple[bool, str]:
        """
        个股排雷检查
        返回: (是否通过, 原因)
        """
        if config is None:
            config = StockFilterConfig()

        end_dt = datetime.strptime(trade_date, "%Y%m%d")
        start_dt = end_dt - timedelta(days=60)
        start_date = start_dt.strftime("%Y%m%d")

        # 1. 获取K线
        kline = self.get_stock_kline(ts_code, start_date, trade_date)
        if kline is None or len(kline) < 20:
            return False, "K线数据不足"

        latest = kline.iloc[-1]

        # 2. 流通市值检查
        basic = self.get_stock_basic(ts_code, trade_date)
        if basic is not None:
            circ_mv = basic['circ_mv'].iloc[0]  # 亿元
            if circ_mv < config.min_circ_mv:
                return False, f"流通市值太小({circ_mv:.1f}亿)"
            if circ_mv > config.max_circ_mv:
                return False, f"流通市值太大({circ_mv:.1f}亿)"

        # 3. 流动性检查
        avg_amount = kline['amount'].mean()  # 万元
        if avg_amount < config.min_avg_amount:
            return False, f"流动性不足(日均成交{avg_amount:.0f}万)"

        # 4. 业绩检查
        fina = self.get_stock_fina(ts_code)
        if fina is not None and not fina.empty:
            profit_growth = fina['profit_dedt_yoy'].iloc[0]
            if pd.notna(profit_growth) and profit_growth < config.min_profit_growth:
                return False, f"业绩大幅下滑({profit_growth:.1f}%)"

        # 5. 距高点回撤检查
        recent_high = kline['high'].tail(20).max()
        decline_from_high = (recent_high - latest['close']) / recent_high * 100
        if decline_from_high > config.max_decline_from_high:
            return False, f"距高点回撤过大({decline_from_high:.1f}%)"

        # 6. 年线检查
        if config.require_above_ma250 and len(kline) >= 250:
            ma250 = kline['close'].rolling(250).mean().iloc[-1]
            if latest['close'] < ma250:
                return False, "股价低于年线"

        return True, "通过"

    # ==================== 4. 择时信号 ====================

    def check_buy_signal(self, ts_code: str, trade_date: str, 
                         config: BuySignalConfig = None) -> Tuple[bool, str, Dict]:
        """
        检查买入信号
        返回: (是否有信号, 信号类型, 信号详情)
        """
        if config is None:
            config = BuySignalConfig()

        end_dt = datetime.strptime(trade_date, "%Y%m%d")
        start_dt = end_dt - timedelta(days=30)
        start_date = start_dt.strftime("%Y%m%d")

        kline = self.get_stock_kline(ts_code, start_date, trade_date)
        if kline is None or len(kline) < 10:
            return False, "无数据", {}

        df = kline.copy()
        df['ma5'] = df['close'].rolling(5).mean()
        df['ma10'] = df['close'].rolling(10).mean()
        df['ma20'] = df['close'].rolling(20).mean()
        df['vol_ma5'] = df['vol'].rolling(5).mean()

        latest = df.iloc[-1]
        prev = df.iloc[-2] if len(df) >= 2 else latest

        signals = []

        # 突破信号
        if config.strategy in ["breakout", "both"]:
            # 近10日高点突破
            recent_high = df['high'].tail(10).max()
            if latest['close'] > prev['close'] and latest['close'] >= recent_high * 0.99:
                volume_ratio = latest['vol'] / latest['vol_ma5'] if latest['vol_ma5'] > 0 else 0
                if volume_ratio >= config.breakout_volume_ratio:
                    signals.append({
                        'type': 'breakout',
                        'price': latest['close'],
                        'volume_ratio': round(volume_ratio, 2),
                        'strength': '强' if volume_ratio > 2 else '中'
                    })

        # 回调信号
        if config.strategy in ["callback", "both"]:
            callback_ma = config.callback_to_ma
            ma_value = latest[callback_ma] if callback_ma in latest else latest['ma10']

            # 近期有上涨，然后回调到均线附近
            if len(df) >= 10:
                recent_peak = df['high'].tail(10).max()
                peak_idx = df['high'].tail(10).idxmax()
                peak_price = df.loc[peak_idx, 'high']

                callback_depth = (peak_price - latest['close']) / peak_price * 100

                if (0 < callback_depth <= config.max_callback_depth and 
                    latest['close'] >= ma_value * 0.98 and
                    latest['close'] <= ma_value * 1.02):
                    signals.append({
                        'type': 'callback',
                        'price': latest['close'],
                        'callback_depth': round(callback_depth, 2),
                        'ma': callback_ma,
                        'strength': '强' if callback_depth < 5 else '中'
                    })

        if signals:
            best = max(signals, key=lambda x: 3 if x['strength'] == '强' else 2 if x['strength'] == '中' else 1)
            return True, best['type'], best

        return False, "无信号", {}

    # ==================== 5. 主流程 ====================

    def select_stocks(self, trade_date: str, 
                      industry_config: IndustryFilterConfig = None,
                      stock_config: StockFilterConfig = None,
                      buy_config: BuySignalConfig = None,
                      top_industries: int = 5,
                      top_stocks_per_industry: int = 3) -> pd.DataFrame:
        """
        完整选股流程
        """
        if industry_config is None:
            industry_config = IndustryFilterConfig()
        if stock_config is None:
            stock_config = StockFilterConfig()
        if buy_config is None:
            buy_config = BuySignalConfig()

        print(f"\n{'='*60}")
        print(f"选股日期: {trade_date}")
        print(f"{'='*60}")

        # Step 1: 筛选行业
        print(f"\n[Step 1] 筛选二级行业...")
        industries = self.filter_industries(trade_date, industry_config)
        if industries.empty:
            print("[WARN] 没有符合条件的行业")
            return pd.DataFrame()

        industries = industries.head(top_industries)
        print(f"[OK] 筛选出 {len(industries)} 个行业:")
        for _, row in industries.iterrows():
            print(f"  - {row['industry_name']}: 趋势分={row['trend_score']}, 5日涨={row['ret_5d']}%, 资金={row['fund_flow']}亿")

        # Step 2-4: 行业内选龙头 -> 排雷 -> 择时
        all_results = []

        for _, ind in industries.iterrows():
            ind_code = ind['industry_code']
            ind_name = ind['industry_name']
            ind_kline = ind.get('kline')

            print(f"\n[Step 2] 行业 {ind_name} - 识别龙头...")

            # 获取该交易日的成分股（避免训练模式下的前视偏差）
            members = _get_sw_members_at(self.pro, ind_code, trade_date)
            if members is None or members.empty:
                continue

            stock_scores = []
            for code in members['con_code']:
                score_info = self.calc_stock_leader_score(code, trade_date, ind_kline)
                if score_info:
                    stock_scores.append(score_info)

            if not stock_scores:
                continue

            stock_df = pd.DataFrame(stock_scores).sort_values('leader_score', ascending=False)
            stock_df = stock_df.head(stock_config.leader_top_n * 2)  # 多取一些用于排雷

            print(f"[OK] 龙头候选: {len(stock_df)} 只")

            # Step 3: 排雷过滤
            print(f"[Step 3] 排雷过滤...")
            passed_stocks = []
            for _, stock in stock_df.iterrows():
                passed, reason = self.risk_filter(stock['ts_code'], trade_date, stock_config)
                if passed:
                    passed_stocks.append(stock)
                else:
                    print(f"  ✗ {stock['ts_code']}: {reason}")

            if not passed_stocks:
                print(f"[WARN] 行业 {ind_name} 无股票通过排雷")
                continue

            passed_df = pd.DataFrame(passed_stocks).head(top_stocks_per_industry)
            print(f"[OK] 通过排雷: {len(passed_df)} 只")

            # Step 4: 择时信号
            print(f"[Step 4] 检查买入信号...")
            for _, stock in passed_df.iterrows():
                has_signal, signal_type, signal_detail = self.check_buy_signal(
                    stock['ts_code'], trade_date, buy_config
                )

                all_results.append({
                    'industry_code': ind_code,
                    'industry_name': ind_name,
                    'ts_code': stock['ts_code'],
                    'industry_trend_score': ind['trend_score'],
                    'industry_ret_5d': ind['ret_5d'],
                    'leader_score': stock['leader_score'],
                    'stock_ret_5d': stock['ret_5d'],
                    'stock_ret_20d': stock['ret_20d'],
                    'circ_mv': stock['circ_mv'],
                    'limit_count': stock['limit_count'],
                    'has_buy_signal': has_signal,
                    'signal_type': signal_type,
                    'signal_detail': json.dumps(signal_detail, ensure_ascii=False),
                    'trade_date': trade_date
                })

                status = "✓" if has_signal else "○"
                print(f"  {status} {stock['ts_code']}: 龙头分={stock['leader_score']}, 信号={signal_type}")

        result_df = pd.DataFrame(all_results)
        if result_df.empty:
            print("\n[WARN] 未选出任何标的")
            return result_df

        # 综合排序：行业趋势分*0.3 + 龙头分*0.4 + 信号 bonus*0.3
        result_df['signal_bonus'] = result_df['has_buy_signal'].apply(lambda x: 20 if x else 0)
        result_df['final_score'] = (
            result_df['industry_trend_score'] * 0.3 +
            result_df['leader_score'] * 0.4 +
            result_df['signal_bonus'] * 0.3
        )

        result_df = result_df.sort_values('final_score', ascending=False).reset_index(drop=True)

        print(f"\n{'='*60}")
        print(f"选股完成，共 {len(result_df)} 只标的")
        print(f"{'='*60}")

        return result_df

    def save_results(self, df: pd.DataFrame, filename: str = None):
        """保存选股结果"""
        if filename is None:
            filename = f"stock_select_{datetime.now().strftime('%Y%m%d_%H%M%S')}.csv"

        filepath = os.path.join(self.cache_dir, filename)
        df.to_csv(filepath, index=False, encoding='utf-8-sig')
        print(f"[OK] 结果已保存: {filepath}")
        return filepath


# ============ JSON 编码器 ============

class DateTimeEncoder(json.JSONEncoder):
    def default(self, obj):
        if hasattr(obj, 'strftime'):
            return obj.strftime('%Y-%m-%d')
        if isinstance(obj, date):
            return obj.strftime('%Y-%m-%d')
        if isinstance(obj, datetime):
            return obj.strftime('%Y-%m-%d %H:%M:%S')
        if hasattr(obj, 'item'):
            return obj.item()
        return super().default(obj)


# ============ CLI 入口 ============

def main():
    # 当脚本作为 __main__ 运行时，直接通过 tushare_api 模块引用所有全局状态，
    # 避免 __main__ 和 tushare_api 两个命名空间不一致的问题。
    import tushare_api as _mod

    parser = argparse.ArgumentParser(description="Tushare Pro API CLI")
    parser.add_argument("method", help="方法名")
    parser.add_argument("--params", "-p", help="JSON格式的参数", default="{}")
    parser.add_argument("--token", "-t", help="Tushare Pro Token", default=None)
    parser.add_argument("--storage-path", "-s", help="本地存储根目录路径（用于缓存）", default=None)
    parser.add_argument("--as-of-date", "-d", dest="as_of_date", help="数据截止日期（训练模式），YYYY-MM-DD 或 YYYYMMDD", default=None)

    # 使用 parse_known_args：调用方（渲染进程）可能传入新版本参数，
    # 旧脚本不应因此直接报错退出
    args, _unknown_args = parser.parse_known_args()

    try:
        params = json.loads(args.params)
    except json.JSONDecodeError as e:
        print(json.dumps({"error": "Invalid JSON params"}, ensure_ascii=False))
        sys.exit(1)

    # 设置缓存目录（同样要覆盖方法实际使用的命名空间）
    if args.storage_path:
        set_cache_dir(args.storage_path)
        try:
            _mod.set_cache_dir(args.storage_path)
        except Exception:
            pass

    # 训练模式：设置全局数据截止日期
    # 注意：脚本以 __main__ 运行时，__main__ 与 tushare_api 是两个独立命名空间，
    # 类方法内部读取的是 __main__ 的全局变量，因此两个命名空间都要设置。
    set_as_of_date(args.as_of_date)
    try:
        _mod.set_as_of_date(args.as_of_date)
    except Exception:
        pass

    # 初始化：脚本以 __main__ 运行时，本文件中后段的 LimitUpScorer 代码会执行
    # `from tushare_api import (... TushareAPI, init_pro, get_pro, _pro_api ...)`，
    # 使 __main__ 下的 TushareAPI / init_pro / _pro_api 实际都指向 tushare_api 模块命名空间，
    # 方法内部读取的也是该命名空间的全局变量，因此 token 校验必须以 _mod 为准。
    init_pro(args.token)
    try:
        _mod.init_pro(args.token)
    except Exception:
        pass

    effective_pro = _mod._pro_api if _mod._pro_api is not None else _pro_api
    if effective_pro is None:
        message = json.dumps({"error": "Tushare Pro Token 未设置，请在设置中配置 token"}, ensure_ascii=False)
        # 同时写到 stderr，便于渲染进程把失败原因展示出来
        sys.stderr.write(message + "\n")
        print(message)
        sys.exit(1)

    api = TushareAPI()
    method = getattr(api, args.method, None)

    if method is None:
        print(json.dumps({"error": f"Method {args.method} not found"}, ensure_ascii=False))
        sys.exit(1)

    # 将所有调试 print 重定向到 stderr，避免污染 stdout 的 JSON 输出
    _real_stdout = sys.stdout
    sys.stdout = sys.stderr

    try:
        result = method(**params)
    except Exception as e:
        result = {"error": str(e)}
    finally:
        sys.stdout = _real_stdout

    # 只在恢复后的真实 stdout 输出最终 JSON
    print(json.dumps(result, ensure_ascii=False, cls=DateTimeEncoder))



# ============ 涨停股票评分系统 (LimitUpScorer) ============
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
涨停股票评分系统 (LimitUpScorer)
基于 tushare_api.py 已有接口实现

评分维度：
1. 题材热点热度（板块资金流入 + 涨跌比 + 涨停密度）
2. 60日均线突破质量（区分反弹/筑底/回踩三种类型）
3. 趋势阶段识别（起势/聚势/冲势/落势）
4. 同题材相对强度（首个涨停、连板数、封单比、涨幅排名）
5. 股性评价（连续阳线、涨停次数、阳阴线比、涨停次日表现）

使用方式：
    scorer = LimitUpScorer()
    result = scorer.score_limit_up_stock("0.000001", "20250627")
    print(f"总分: {result['total_score']}, 等级: {result['grade']}")
"""

import sys
import json
import math
from typing import Optional, List, Dict, Any, Tuple
from datetime import datetime, timedelta
from dataclasses import dataclass

# 复用 tushare_api 中的工具函数和缓存机制
from tushare_api import (
    init_pro, get_pro, _pro_api,
    _standardize_date, _parse_date_str, _to_float, _to_int,
    df_to_records, read_cache, write_cache, _cache_key,
    convert_secid_to_ts_code, convert_secid_to_pure_code,
    safe_api_call, cached_api_call,
    is_board_code, is_index_code,
    TushareAPI, _get_stock_basic_maps,
)

import pandas as pd
import numpy as np


# ============ 配置类 ============

@dataclass
class LimitUpScoreConfig:
    """涨停评分配置"""
    # 权重配置
    weight_topic_heat: float = 0.20      # 题材热度
    weight_ma60_break: float = 0.20      # 60日突破质量
    weight_trend_stage: float = 0.25     # 趋势阶段
    weight_relative_strength: float = 0.20  # 同题材强度
    weight_stock_character: float = 0.15    # 股性

    # 数据回溯天数
    lookback_days: int = 120             # 历史K线回溯天数
    character_lookback: int = 120        # 股性评价回溯天数

    # 阈值
    min_total_score: float = 55.0        # 最低参与分数
    s_grade_threshold: float = 85.0      # S级阈值
    a_grade_threshold: float = 70.0      # A级阈值
    b_grade_threshold: float = 55.0      # B级阈值
    c_grade_threshold: float = 40.0      # C级阈值


# ============ 涨停评分核心类 ============

class LimitUpScorer:
    """
    涨停股票综合评分系统

    使用方法:
        scorer = LimitUpScorer(config)
        result = scorer.score_limit_up_stock(secid, trade_date)
        # result 包含各维度得分、总分、等级、详细分析
    """

    def __init__(self, config: LimitUpScoreConfig = None):
        self.config = config or LimitUpScoreConfig()
        self.pro = get_pro()
        self.name_map, self.industry_map = _get_stock_basic_maps()

    # ==================== 缓存辅助 ====================

    def _get_kline_cached(self, secid: str, days: int = 120, end_date: Optional[str] = None) -> pd.DataFrame:
        """获取个股K线（带缓存，复用 tushare_api 的 get_kline_data）"""
        end_date_std = _standardize_date(end_date) if end_date else _now('%Y-%m-%d')
        cache_key = f"scorer_kline_{secid}_{days}_{end_date_std}"
        cached = read_cache(cache_key, max_age_hours=24)
        if cached is not None and isinstance(cached, pd.DataFrame):
            return cached

        # 调用已有接口
        klines = TushareAPI.get_kline_data(secid, period="daily", adjust="qfq", limit=days, end_date=end_date_std)
        if isinstance(klines, dict) and klines.get("error"):
            return pd.DataFrame()
        if not klines:
            return pd.DataFrame()

        df = pd.DataFrame(klines)
        if df.empty:
            return df

        # 统一字段名
        df = df.rename(columns={
            'date': 'trade_date',
            'kp': 'open',
            'sp': 'close',
            'zg': 'high',
            'zd': 'low',
            'cjl': 'vol',
            'cje': 'amount',
            'zdf': 'pct_chg',
            'zde': 'change',
        })
        df['trade_date'] = pd.to_datetime(df['trade_date'])
        df = df.sort_values('trade_date').reset_index(drop=True)

        write_cache(cache_key, df)
        return df

    def _get_limit_up_list(self, trade_date: str) -> pd.DataFrame:
        """获取当日涨停列表（带缓存）"""
        date_str = trade_date.replace("-", "")
        cache_key = f"limit_up_list_{date_str}"
        cached = read_cache(cache_key, max_age_hours=24)
        if cached is not None and isinstance(cached, pd.DataFrame):
            return cached

        df = safe_api_call(self.pro.limit_list, trade_date=date_str)
        if isinstance(df, dict) and df.get("error"):
            return pd.DataFrame()
        if df is None or df.empty:
            return pd.DataFrame()

        # 只保留涨停
        df = df[df['limit'] == 'U'].copy()
        write_cache(cache_key, df)
        return df

    def _get_daily_all(self, trade_date: str) -> pd.DataFrame:
        """获取当日全市场日线（带缓存）"""
        date_str = trade_date.replace("-", "")
        cache_key = f"daily_all_{date_str}"
        cached = read_cache(cache_key, max_age_hours=24)
        if cached is not None and isinstance(cached, pd.DataFrame):
            return cached

        df = safe_api_call(self.pro.daily, trade_date=date_str)
        if isinstance(df, dict) and df.get("error"):
            return pd.DataFrame()
        if df is None or df.empty:
            return pd.DataFrame()

        write_cache(cache_key, df)
        return df

    def _get_daily_basic_all(self, trade_date: str) -> pd.DataFrame:
        """获取当日全市场基础指标（带缓存）"""
        date_str = trade_date.replace("-", "")
        cache_key = f"daily_basic_all_{date_str}"
        cached = read_cache(cache_key, max_age_hours=24)
        if cached is not None and isinstance(cached, pd.DataFrame):
            return cached

        df = safe_api_call(self.pro.daily_basic, trade_date=date_str)
        if isinstance(df, dict) and df.get("error"):
            return pd.DataFrame()
        if df is None or df.empty:
            return pd.DataFrame()

        write_cache(cache_key, df)
        return df

    def _get_moneyflow(self, ts_code: str, start_date: str, end_date: str) -> pd.DataFrame:
        """获取个股资金流向（带缓存）"""
        cache_key = f"moneyflow_{ts_code}_{start_date}_{end_date}"
        cached = read_cache(cache_key, max_age_hours=24)
        if cached is not None and isinstance(cached, pd.DataFrame):
            return cached

        df = safe_api_call(self.pro.moneyflow, ts_code=ts_code, start_date=start_date, end_date=end_date)
        if isinstance(df, dict) and df.get("error"):
            return pd.DataFrame()
        if df is None or df.empty:
            return pd.DataFrame()

        write_cache(cache_key, df)
        return df

    # ==================== 1. 题材热点热度评分 ====================

    def _get_stock_concepts(self, ts_code: str) -> List[Dict[str, str]]:
        """
        获取股票所属概念板块列表
        返回: [{"code": "BKxxxx", "name": "概念名"}, ...]
        """
        cache_key = f"stock_concepts_{ts_code}"
        cached = read_cache(cache_key, max_age_hours=168)
        if cached is not None:
            return cached

        concepts = []
        try:
            # 方法1: 通过 ths_member 获取同花顺概念（需要 6000 积分）
            # ths_member 参数是概念代码，返回成分股。反向查找需要遍历所有概念，效率低。
            # 简化：使用 stock_basic 中的 industry 字段作为 fallback

            # 方法2: 使用已有的 dc_member 反向查找
            # 先获取所有概念板块列表，然后逐个检查
            concept_list = dc_index_df(idx_type="概念板块")
            if isinstance(concept_list, pd.DataFrame) and not concept_list.empty:
                # 去重
                concept_list = concept_list.drop_duplicates(subset=['ts_code'], keep='first')
                stock_code_pure = ts_code.split('.')[0]

                # 遍历前 50 个概念（避免超时）
                for _, row in concept_list.head(50).iterrows():
                    concept_ts = str(row.get('ts_code', ''))
                    concept_name = str(row.get('name', ''))
                    if not concept_ts:
                        continue

                    try:
                        # dc_member 查询该概念的成分股
                        member_df = safe_api_call(self.pro.dc_member, ts_code=concept_ts)
                        if isinstance(member_df, pd.DataFrame) and not member_df.empty:
                            member_codes = member_df['con_code'].astype(str).str.split('.').str[0].tolist()
                            if stock_code_pure in member_codes:
                                concepts.append({
                                    "code": concept_ts.replace('.DC', ''),
                                    "name": concept_name,
                                    "source": "dc",
                                })
                    except Exception:
                        continue

        except Exception as e:
            print(f"[_get_stock_concepts] 获取概念失败 {ts_code}: {e}")

        # Fallback: 使用 industry 字段
        if not concepts:
            industry = self.industry_map.get(ts_code, "")
            if industry:
                concepts.append({"code": "", "name": industry, "source": "industry"})

        write_cache(cache_key, concepts)
        return concepts

    def _get_concept_heat_score(self, concept_code: str, concept_name: str, trade_date: str) -> Tuple[float, Dict]:
        """
        计算单个概念板块的热度分
        返回: (热度分0-100, 详细数据)
        """
        date_str = trade_date.replace("-", "")

        try:
            # 获取概念板块当日行情（dc_index）
            concept_df = dc_index_df(idx_type="概念板块")
            if isinstance(concept_df, pd.DataFrame) and not concept_df.empty:
                concept_row = concept_df[concept_df['ts_code'] == f"{concept_code}.DC"]
                if not concept_row.empty:
                    row = concept_row.iloc[0]
                    pct_chg = _to_float(row.get('pct_change', 0))
                    up_num = _to_int(row.get('up_num', 0))
                    down_num = _to_int(row.get('down_num', 0))
                    total_mv = _to_float(row.get('total_mv', 0))

                    total_num = up_num + down_num
                    up_ratio = up_num / total_num if total_num > 0 else 0.5

                    # 1. 概念涨幅得分 (0-35)
                    pct_score = min(max(pct_chg * 3.5, 0), 35)

                    # 2. 涨跌比得分 (0-25)
                    ratio_score = min(up_ratio * 25, 25)

                    # 3. 涨停密度估算 (0-25)
                    # 通过 limit_list 统计该概念下涨停家数
                    limit_density_score = self._calc_concept_limit_density(concept_code, trade_date)

                    # 4. 市值活跃度 (0-15)
                    mv_score = min(total_mv / 1000, 15)  # 千亿市值概念得满分

                    total = pct_score + ratio_score + limit_density_score + mv_score

                    return min(total, 100), {
                        "concept_code": concept_code,
                        "concept_name": concept_name,
                        "pct_chg": pct_chg,
                        "up_num": up_num,
                        "down_num": down_num,
                        "up_ratio": round(up_ratio, 4),
                        "pct_score": round(pct_score, 2),
                        "ratio_score": round(ratio_score, 2),
                        "limit_density_score": round(limit_density_score, 2),
                        "mv_score": round(mv_score, 2),
                    }
        except Exception as e:
            print(f"[_get_concept_heat_score] 失败 {concept_code}: {e}")

        return 30.0, {"concept_code": concept_code, "reason": "概念数据获取失败"}

    def _calc_concept_limit_density(self, concept_code: str, trade_date: str) -> float:
        """计算概念板块涨停密度得分 (0-25)"""
        try:
            date_str = trade_date.replace("-", "")
            # 获取概念成分股
            member_df = safe_api_call(self.pro.dc_member, ts_code=f"{concept_code}.DC", trade_date=date_str)
            if isinstance(member_df, dict) and member_df.get("error"):
                return 0
            if member_df is None or (isinstance(member_df, pd.DataFrame) and member_df.empty):
                return 0

            member_codes = member_df['con_code'].astype(str).tolist()
            total_members = len(member_codes)
            if total_members == 0:
                return 0

            # 获取当日涨停列表
            limit_df = self._get_limit_up_list(trade_date)
            if limit_df is None or limit_df.empty:
                return 0

            limit_codes = limit_df['ts_code'].tolist()
            limit_in_concept = sum(1 for code in member_codes if code in limit_codes)

            density = limit_in_concept / total_members
            return min(density * 100, 25)  # 25%涨停率得满分

        except Exception:
            return 0

    def score_topic_heat(self, secid: str, trade_date: str) -> Tuple[float, Dict]:
        """
        维度1: 题材热点热度评分 (0-100)

        综合股票所属所有概念的热度，取最强概念的加权分
        """
        ts_code = convert_secid_to_ts_code(secid)

        # 获取股票所属概念
        concepts = self._get_stock_concepts(ts_code)
        if not concepts:
            return 30.0, {"reason": "无概念数据", "concepts": [], "heat_score": 30}

        concept_scores = []
        for concept in concepts[:5]:  # 最多取前5个概念
            code = concept.get("code", "")
            name = concept.get("name", "")
            if not code and name:  # fallback industry
                # 用 industry 名称匹配 dc_index
                try:
                    ind_df = dc_index_df(idx_type="行业板块")
                    if isinstance(ind_df, pd.DataFrame) and not ind_df.empty:
                        match = ind_df[ind_df['name'] == name]
                        if not match.empty:
                            code = str(match.iloc[0].get('ts_code', '')).replace('.DC', '')
                except Exception:
                    pass

            if code:
                score, detail = self._get_concept_heat_score(code, name, trade_date)
                concept_scores.append({"score": score, "detail": detail})

        if not concept_scores:
            return 30.0, {"reason": "概念热度计算失败", "concepts": concepts}

        # 取最强概念
        best = max(concept_scores, key=lambda x: x['score'])
        avg_score = sum(c['score'] for c in concept_scores) / len(concept_scores)

        # 最终热度分 = 最强概念 * 0.6 + 平均分 * 0.4
        final_score = best['score'] * 0.6 + avg_score * 0.4

        # 补充：个股资金流入得分
        fund_score = self._calc_individual_fund_flow_score(ts_code, trade_date)

        # 综合：概念热度 * 0.7 + 个股资金 * 0.3
        total = final_score * 0.7 + fund_score * 0.3

        return round(min(total, 100), 2), {
            "heat_score": round(final_score, 2),
            "fund_score": round(fund_score, 2),
            "best_concept": best['detail'],
            "concept_count": len(concept_scores),
            "concepts": [c['detail'] for c in concept_scores],
        }

    def _calc_individual_fund_flow_score(self, ts_code: str, trade_date: str) -> float:
        """计算个股资金流入得分 (0-100)"""
        try:
            end_dt = datetime.strptime(trade_date.replace("-", ""), "%Y%m%d")
            start_dt = end_dt - timedelta(days=10)
            start_date = start_dt.strftime("%Y%m%d")
            end_date = trade_date.replace("-", "")

            mf_df = self._get_moneyflow(ts_code, start_date, end_date)
            if mf_df is None or mf_df.empty:
                return 50.0

            net_inflow = mf_df['net_mf_amount'].sum() if 'net_mf_amount' in mf_df.columns else 0

            # 根据净流入绝对值评分
            if net_inflow > 2e8:
                return 90.0
            elif net_inflow > 1e8:
                return 80.0
            elif net_inflow > 5e7:
                return 70.0
            elif net_inflow > 0:
                return 55.0
            elif net_inflow > -5e7:
                return 40.0
            elif net_inflow > -1e8:
                return 25.0
            else:
                return 15.0

        except Exception:
            return 50.0

    # ==================== 2. 60日均线突破质量评分 ====================

    def score_ma60_break(self, secid: str, trade_date: str) -> Tuple[float, Dict]:
        """
        维度2: 60日均线突破质量评分 (0-100)

        突破类型:
        - pullback (上涨回踩突破): 85-100分，质量最高
        - consolidation (震荡筑底突破): 70-90分，需放量确认
        - rebound (下跌反弹突破): 30-60分，需底部结构验证
        - none (未突破/假突破): 0分
        """
        df = self._get_kline_cached(secid, days=self.config.lookback_days, end_date=trade_date)
        if df is None or len(df) < 60:
            return 0.0, {"type": "none", "reason": "K线数据不足"}

        # 计算MA60
        df['ma60'] = df['close'].rolling(60).mean()

        latest = df.iloc[-1]
        prev_5 = df.iloc[-6] if len(df) >= 6 else df.iloc[0]

        # 检查是否突破MA60（当前在上方，5天前在下方）
        is_above = latest['close'] > latest['ma60']
        was_below = prev_5['close'] < prev_5['ma60'] if not pd.isna(prev_5['ma60']) else False

        # 突破前走势特征
        pre_break = df.iloc[-65:-5] if len(df) >= 65 else df.iloc[:max(0, len(df)-5)]
        if len(pre_break) < 20:
            return 40.0, {"type": "rebound", "reason": "突破前数据不足，保守评分"}

        price_decline = (pre_break['close'].max() - pre_break['close'].min()) / pre_break['close'].max() if pre_break['close'].max() > 0 else 0
        ma60_slope = (latest['ma60'] - pre_break['ma60'].iloc[0]) / pre_break['ma60'].iloc[0] if pre_break['ma60'].iloc[0] > 0 else 0
        range_ratio = (pre_break['close'].max() - pre_break['close'].min()) / pre_break['close'].mean() if pre_break['close'].mean() > 0 else 0

        # 成交量确认
        recent_vol = df.iloc[-5:]['vol'].mean()
        pre_vol = df.iloc[-20:-5]['vol'].mean()
        volume_ratio = recent_vol / pre_vol if pre_vol > 0 else 1.0

        detail = {
            "price_decline": round(price_decline, 4),
            "ma60_slope": round(ma60_slope, 4),
            "range_ratio": round(range_ratio, 4),
            "volume_ratio": round(volume_ratio, 2),
            "is_above": is_above,
            "was_below": was_below,
            "latest_close": round(latest['close'], 2),
            "latest_ma60": round(latest['ma60'], 2) if not pd.isna(latest['ma60']) else None,
        }

        # === 类型判定 ===

        # 1. 下跌反弹突破
        if price_decline > 0.25 and ma60_slope < -0.05:
            bottom_structure = self._check_bottom_structure(pre_break)
            if bottom_structure:
                score = 55.0 + min(volume_ratio * 5, 5)
                detail["bottom_structure"] = True
                return score, {"type": "rebound", "reason": "下跌反弹突破，有底部结构", "quality": "medium-low", **detail}
            score = 35.0 + min(volume_ratio * 5, 5)
            return score, {"type": "rebound", "reason": "下跌反弹突破，无底部结构", "quality": "low", **detail}

        # 2. 震荡筑底突破
        if range_ratio < 0.15 and abs(ma60_slope) < 0.02:
            if volume_ratio >= 1.5:
                score = 85.0 + min((volume_ratio - 1.5) * 10, 5)
                return score, {"type": "consolidation", "reason": "横盘放量突破，质量很高", "quality": "high", **detail}
            score = 65.0 + min(volume_ratio * 5, 5)
            return score, {"type": "consolidation", "reason": "横盘突破，量能一般", "quality": "medium", **detail}

        # 3. 上涨回踩突破
        pre_high = pre_break['close'].max()
        current = latest['close']
        if pre_high > current * 1.05 and ma60_slope > 0.02:
            score = 90.0 + min(volume_ratio * 5, 5)
            return score, {"type": "pullback", "reason": "趋势中回踩MA60突破，质量最高", "quality": "highest", **detail}

        # 已经在MA60上方运行的情况
        if is_above and not was_below:
            # 检查是否近期回踩过MA60
            recent_20 = df.iloc[-20:]
            touched_ma60 = any(row['low'] <= row['ma60'] * 1.02 for _, row in recent_20.iterrows() if not pd.isna(row['ma60']))
            if touched_ma60:
                return 85.0, {"type": "pullback", "reason": "趋势中回踩MA60后再上涨", "quality": "high", **detail}
            return 70.0, {"type": "consolidation", "reason": "MA60上方运行，未明显回踩", "quality": "medium", **detail}

        # 默认：温和突破
        score = 60.0 + min(volume_ratio * 5, 10)
        return score, {"type": "consolidation", "reason": "温和突破MA60", "quality": "medium", **detail}

    def _check_bottom_structure(self, df: pd.DataFrame) -> bool:
        """简化底部结构检测（双底/头肩底）"""
        if len(df) < 40:
            return False

        lows = df['low'].values

        # 找局部低点
        local_lows = []
        for i in range(2, len(lows) - 2):
            if lows[i] < lows[i-1] and lows[i] < lows[i-2] and lows[i] < lows[i+1] and lows[i] < lows[i+2]:
                local_lows.append((i, lows[i]))

        if len(local_lows) < 2:
            return False

        # 双底检测
        for i in range(len(local_lows) - 1):
            for j in range(i + 1, min(i + 4, len(local_lows))):
                low1 = local_lows[i][1]
                low2 = local_lows[j][1]
                if abs(low1 - low2) / low1 < 0.05:
                    mid_idx = (local_lows[i][0] + local_lows[j][0]) // 2
                    mid_high = max(df['high'].iloc[local_lows[i][0]:local_lows[j][0]])
                    if mid_high > low1 * 1.08:
                        return True

        return False

    # ==================== 3. 趋势阶段识别评分 ====================

    def score_trend_stage(self, secid: str, trade_date: str) -> Tuple[float, Dict]:
        """
        维度3: 趋势阶段评分 (0-100)

        四阶段:
        - 起势: 90-100分（早期介入，盈亏比最优）
        - 聚势: 75-90分（次选，等待突破确认）
        - 冲势: 50-70分（追高风险增加）
        - 落势: 0-20分（回避）
        """
        df = self._get_kline_cached(secid, days=90, end_date=trade_date)
        if df is None or len(df) < 60:
            return 30.0, {"stage": "不明", "reason": "K线数据不足", "confidence": 0.3}

        # 计算多周期均线
        df['ma5'] = df['close'].rolling(5).mean()
        df['ma10'] = df['close'].rolling(10).mean()
        df['ma20'] = df['close'].rolling(20).mean()
        df['ma60'] = df['close'].rolling(60).mean()

        latest = df.iloc[-1]
        m5, m10, m20, m60 = latest['ma5'], latest['ma10'], latest['ma20'], latest['ma60']
        c = latest['close']

        # 均线排列
        bull_aligned = m5 > m10 > m20 > m60
        bear_aligned = m5 < m10 < m20 < m60
        mixed = not bull_aligned and not bear_aligned

        # 动量
        prev_20 = df.iloc[-20] if len(df) >= 20 else df.iloc[0]
        prev_60 = df.iloc[-60] if len(df) >= 60 else df.iloc[0]
        momentum_20 = (c - prev_20['close']) / prev_20['close'] if prev_20['close'] > 0 else 0
        momentum_60 = (c - prev_60['close']) / prev_60['close'] if prev_60['close'] > 0 else 0

        # 波动率
        volatility = df['close'].iloc[-20:].std() / df['close'].iloc[-20:].mean() if df['close'].iloc[-20:].mean() > 0 else 0

        # 成交量趋势
        vol_trend = df['vol'].iloc[-10:].mean() / df['vol'].iloc[-30:-10].mean() if df['vol'].iloc[-30:-10].mean() > 0 else 1.0

        # 偏离度
        deviation = (c - m5) / m5 if m5 > 0 else 0

        detail = {
            "bull_aligned": bull_aligned,
            "bear_aligned": bear_aligned,
            "momentum_20": round(momentum_20, 4),
            "momentum_60": round(momentum_60, 4),
            "volatility": round(volatility, 4),
            "vol_trend": round(vol_trend, 2),
            "deviation": round(deviation, 4),
        }

        # === 阶段判定 ===

        # 落势
        if bear_aligned or (not bull_aligned and momentum_20 < -0.03):
            return 10.0, {"stage": "落势", "reason": "空头排列或动量转负，回避", "confidence": 0.9, "score": 10, **detail}

        # 起势
        if mixed and m60 < m20 and momentum_20 > 0.05 and momentum_60 < 0.15 and vol_trend > 1.2:
            ma_cross_recent = m5 > m10 > m20
            if ma_cross_recent and momentum_20 < 0.15:
                score = 95.0 + min(vol_trend * 2, 5)
                return score, {"stage": "起势", "reason": "早期起势，均线刚多头排列，最佳介入点", "confidence": 0.85, "score": score, **detail}
            score = 85.0 + min(vol_trend * 2, 5)
            return score, {"stage": "起势", "reason": "起势阶段，已经开始上涨", "confidence": 0.75, "score": score, **detail}

        # 聚势
        if bull_aligned and 0.03 < momentum_20 < 0.15 and 1.0 < vol_trend < 1.5:
            recent_pullback = df['close'].iloc[-10:].max() > c * 1.03
            if recent_pullback:
                score = 85.0
                return score, {"stage": "聚势", "reason": "多头排列，洗盘后重新放量", "confidence": 0.75, "score": score, **detail}
            score = 78.0
            return score, {"stage": "聚势", "reason": "多头排列形成中，稳健上涨", "confidence": 0.7, "score": score, **detail}

        # 冲势
        if bull_aligned and momentum_20 > 0.15:
            if deviation > 0.08:
                score = max(50.0, 70.0 - (deviation - 0.08) * 200)
                return score, {"stage": "冲势", "reason": f"冲势阶段，偏离均线{deviation*100:.1f}%，追高风险", "confidence": 0.6, "score": score, **detail}
            score = 65.0
            return score, {"stage": "冲势", "reason": "冲势阶段，偏离度可控", "confidence": 0.65, "score": score, **detail}

        # 震荡不明
        if mixed and abs(momentum_20) < 0.03:
            return 40.0, {"stage": "不明", "reason": "震荡整理，方向不明", "confidence": 0.5, "score": 40, **detail}

        return 50.0, {"stage": "不明", "reason": "趋势特征不明显", "confidence": 0.5, "score": 50, **detail}

    # ==================== 4. 同题材相对强度评分 ====================

    def score_relative_strength(self, secid: str, trade_date: str) -> Tuple[float, Dict]:
        """
        维度4: 同题材相对强度评分 (0-100)

        核心逻辑: 只做题材最强
        - 首个涨停时间排名 (25分)
        - 连板数排名 (30分)
        - 封单金额/流通市值比 (15分)
        - 近5日涨幅排名 (10分)
        - 涨停强度 (20分)
        """
        ts_code = convert_secid_to_ts_code(secid)
        code_pure = convert_secid_to_pure_code(secid)
        date_str = trade_date.replace("-", "")

        # 获取当日涨停列表
        limit_df = self._get_limit_up_list(trade_date)
        if limit_df is None or limit_df.empty:
            return 50.0, {"reason": "无涨停数据"}

        # 获取股票所属概念，找到同题材涨停股
        concepts = self._get_stock_concepts(ts_code)
        topic_stocks = self._get_topic_limit_up_stocks(concepts, limit_df, trade_date)

        # 确保自己也在列表中
        if ts_code not in topic_stocks:
            topic_stocks.append(ts_code)

        detail = {"topic_stock_count": len(topic_stocks), "concepts_checked": len(concepts)}

        # 过滤出同题材涨停股数据
        limit_df_topic = limit_df[limit_df['ts_code'].isin(topic_stocks)].copy()
        if limit_df_topic.empty:
            return 50.0, {"reason": "同题材无涨停数据", **detail}

        # 1. 首个涨停时间排名 (25分)
        limit_df_topic['first_time_int'] = limit_df_topic['first_time'].astype(str).str.replace(":", "").astype(int, errors='ignore').fillna(999999)

        my_row = limit_df_topic[limit_df_topic['ts_code'] == ts_code]
        my_first_time = my_row['first_time_int'].iloc[0] if not my_row.empty else 999999
        all_first_times = sorted(limit_df_topic['first_time_int'].tolist())

        if my_first_time == min(all_first_times):
            first_score = 25.0
        else:
            try:
                rank = all_first_times.index(my_first_time)
                first_score = max(0, 25 - rank * 5)
            except ValueError:
                first_score = 5.0

        # 2. 连板数排名 (30分)
        end_dt = datetime.strptime(date_str, "%Y%m%d")
        start_dt = end_dt - timedelta(days=15)
        start_date = start_dt.strftime("%Y%m%d")

        my_boards = self._calc_consecutive_limit_up(ts_code, start_date, date_str)
        max_boards = 0
        all_boards = {}
        for stock in topic_stocks:
            boards = self._calc_consecutive_limit_up(stock, start_date, date_str)
            all_boards[stock] = boards
            max_boards = max(max_boards, boards)

        board_score = (my_boards / max_boards) * 30 if max_boards > 0 else 0
        board_score = min(board_score, 30)

        # 3. 封单金额/流通市值比 (15分)
        seal_ratio = 0
        if not my_row.empty:
            fd_amount = _to_float(my_row.iloc[0].get('fd_amount', 0))
            basic_df = self._get_daily_basic_all(trade_date)
            if basic_df is not None and not basic_df.empty:
                basic_row = basic_df[basic_df['ts_code'] == ts_code]
                if not basic_row.empty:
                    circ_mv = _to_float(basic_row.iloc[0].get('circ_mv', 0)) * 10000
                    if circ_mv > 0:
                        seal_ratio = fd_amount / circ_mv

        seal_score = min(seal_ratio * 1000, 15)

        # 4. 近5日涨幅排名 (10分)
        ret_5d = self._calc_return_n_days(ts_code, trade_date, 5)
        all_returns = []
        for stock in topic_stocks:
            r = self._calc_return_n_days(stock, trade_date, 5)
            all_returns.append(r)

        if all_returns:
            sorted_returns = sorted(all_returns, reverse=True)
            try:
                rank = sorted_returns.index(ret_5d)
                return_score = max(0, 10 - rank)
            except ValueError:
                return_score = 5
        else:
            return_score = 5

        # 5. 涨停强度 (20分)
        if not my_row.empty:
            strth = _to_float(my_row.iloc[0].get('strth', 0))
            strength_score = min(strth * 2, 20)
        else:
            strength_score = 10

        total_score = first_score + board_score + seal_score + return_score + strength_score

        detail.update({
            "first_score": round(first_score, 2),
            "board_score": round(board_score, 2),
            "my_boards": my_boards,
            "max_boards": max_boards,
            "seal_score": round(seal_score, 2),
            "seal_ratio": round(seal_ratio, 6),
            "return_score": round(return_score, 2),
            "ret_5d": round(ret_5d, 2),
            "strength_score": round(strength_score, 2),
        })

        return round(total_score, 2), detail

    def _get_topic_limit_up_stocks(self, concepts: List[Dict], limit_df: pd.DataFrame, trade_date: str) -> List[str]:
        """获取同题材下的其他涨停股票"""
        topic_stocks = []
        date_str = trade_date.replace("-", "")

        for concept in concepts[:3]:
            code = concept.get("code", "")
            if not code:
                continue
            try:
                member_df = safe_api_call(self.pro.dc_member, ts_code=f"{code}.DC", trade_date=date_str)
                if isinstance(member_df, pd.DataFrame) and not member_df.empty:
                    member_codes = member_df['con_code'].astype(str).tolist()
                    limit_codes = limit_df['ts_code'].tolist()
                    for member in member_codes:
                        if member in limit_codes and member not in topic_stocks:
                            topic_stocks.append(member)
            except Exception:
                continue

        return topic_stocks

    def _calc_consecutive_limit_up(self, ts_code: str, start_date: str, end_date: str) -> int:
        """计算连板数"""
        cache_key = f"consecutive_limit_up_{ts_code}_{start_date}_{end_date}"
        cached = read_cache(cache_key, max_age_hours=24)
        if cached is not None:
            return cached

        try:
            df = safe_api_call(self.pro.limit_list, ts_code=ts_code, start_date=start_date, end_date=end_date)
            if isinstance(df, dict) and df.get("error"):
                return 0
            if df is None or df.empty:
                return 0

            df = df[df['limit'] == 'U'].sort_values('trade_date', ascending=False)
            if df.empty:
                return 0

            dates = pd.to_datetime(df['trade_date']).tolist()
            if not dates:
                return 0

            consecutive = 1
            for i in range(1, len(dates)):
                if (dates[i-1] - dates[i]).days == 1:
                    consecutive += 1
                else:
                    break

            write_cache(cache_key, consecutive)
            return consecutive
        except Exception:
            return 0

    def _calc_return_n_days(self, ts_code: str, trade_date: str, n: int) -> float:
        """计算N日涨幅"""
        df = self._get_kline_cached(convert_secid_to_ts_code(ts_code), days=n+5, end_date=trade_date)
        if df is None or len(df) < n:
            return 0.0
        recent = df.tail(n)
        if len(recent) < 2:
            return 0.0
        return (recent.iloc[-1]['close'] / recent.iloc[0]['close'] - 1) * 100

    # ==================== 5. 股性评价评分 ====================

    def score_stock_character(self, secid: str, trade_date: str) -> Tuple[float, Dict]:
        """
        维度5: 股性评价评分 (0-100)

        子维度:
        - 连续阳线能力 (20分)
        - 涨停次数 (20分)
        - 阳阴线比 (15分)
        - 涨停次日表现 (25分) —— 最关键
        - 振幅与活跃度 (10分)
        - 历史连板能力 (10分)
        """
        ts_code = convert_secid_to_ts_code(secid)
        df = self._get_kline_cached(secid, days=self.config.character_lookback, end_date=trade_date)
        if df is None or len(df) < 20:
            return 40.0, {"reason": "K线数据不足", "sub_scores": {}}

        scores = {}

        # 1. 连续阳线能力 (20分)
        df['is_up'] = df['close'] > df['close'].shift(1)
        consecutive_ups = []
        current = 0
        for is_up in df['is_up']:
            if is_up:
                current += 1
            else:
                if current > 0:
                    consecutive_ups.append(current)
                current = 0
        if current > 0:
            consecutive_ups.append(current)

        max_consecutive = max(consecutive_ups) if consecutive_ups else 0
        avg_consecutive = np.mean(consecutive_ups) if consecutive_ups else 0
        scores['continuity'] = min(max_consecutive * 3 + avg_consecutive * 2, 20)

        # 2. 涨停次数 (20分)
        limit_up_times = self._count_limit_up_in_period(ts_code, trade_date, self.config.character_lookback)
        scores['limit_up_freq'] = min(limit_up_times * 2, 20)

        # 3. 阳阴线比 (15分)
        up_days = len(df[df['close'] > df['open']])
        down_days = len(df[df['close'] < df['open']])
        total_days = up_days + down_days
        if total_days > 0:
            ratio = up_days / total_days
            scores['ratio'] = (ratio - 0.5) * 30 + 7.5
            scores['ratio'] = max(0, min(scores['ratio'], 15))
        else:
            scores['ratio'] = 7.5

        # 4. 涨停次日表现 (25分) —— 最关键
        next_day_returns = self._get_limit_up_next_day_returns(ts_code, trade_date, self.config.character_lookback)
        if next_day_returns:
            avg_next = np.mean(next_day_returns)
            win_rate = len([r for r in next_day_returns if r > 0]) / len(next_day_returns)
            scores['next_day'] = min(max(avg_next * 100 + win_rate * 10, 0), 25)
        else:
            scores['next_day'] = 10

        # 5. 振幅与活跃度 (10分)
        df['amplitude'] = (df['high'] - df['low']) / df['low']
        avg_amplitude = df['amplitude'].mean()
        scores['activity'] = min(avg_amplitude * 100 * 2, 10)

        # 6. 历史连板能力 (10分)
        max_boards_history = self._get_max_consecutive_boards(ts_code, trade_date, self.config.character_lookback)
        scores['board_history'] = min(max_boards_history * 2.5, 10)

        total = sum(scores.values())

        detail = {
            "sub_scores": {k: round(v, 2) for k, v in scores.items()},
            "max_consecutive_up": max_consecutive,
            "avg_consecutive_up": round(avg_consecutive, 2),
            "limit_up_times": limit_up_times,
            "up_days": up_days,
            "down_days": down_days,
            "next_day_sample_count": len(next_day_returns),
            "avg_next_day_return": round(np.mean(next_day_returns) * 100, 2) if next_day_returns else None,
            "next_day_win_rate": round(len([r for r in next_day_returns if r > 0]) / len(next_day_returns) * 100, 2) if next_day_returns else None,
            "avg_amplitude": round(avg_amplitude * 100, 2),
            "max_boards_history": max_boards_history,
        }

        return round(total, 2), detail

    def _count_limit_up_in_period(self, ts_code: str, trade_date: str, days: int) -> int:
        """统计历史涨停次数"""
        end_dt = datetime.strptime(trade_date.replace("-", ""), "%Y%m%d")
        start_dt = end_dt - timedelta(days=days + 30)
        start_date = start_dt.strftime("%Y%m%d")
        end_date = trade_date.replace("-", "")

        cache_key = f"limit_up_count_{ts_code}_{start_date}_{end_date}"
        cached = read_cache(cache_key, max_age_hours=168)
        if cached is not None:
            return cached

        try:
            df = safe_api_call(self.pro.limit_list, ts_code=ts_code, start_date=start_date, end_date=end_date)
            if isinstance(df, dict) and df.get("error"):
                return 0
            if df is None or df.empty:
                return 0
            count = len(df[df['limit'] == 'U'])
            write_cache(cache_key, count)
            return count
        except Exception:
            return 0

    def _get_limit_up_next_day_returns(self, ts_code: str, trade_date: str, days: int) -> List[float]:
        """获取历史涨停次日收益率列表"""
        end_dt = datetime.strptime(trade_date.replace("-", ""), "%Y%m%d")
        start_dt = end_dt - timedelta(days=days + 30)
        start_date = start_dt.strftime("%Y%m%d")
        end_date = trade_date.replace("-", "")

        cache_key = f"next_day_returns_{ts_code}_{start_date}_{end_date}"
        cached = read_cache(cache_key, max_age_hours=168)
        if cached is not None:
            return cached

        returns = []
        try:
            limit_df = safe_api_call(self.pro.limit_list, ts_code=ts_code, start_date=start_date, end_date=end_date)
            if isinstance(limit_df, dict) and limit_df.get("error"):
                return []
            if limit_df is None or limit_df.empty:
                return []

            limit_df = limit_df[limit_df['limit'] == 'U'].sort_values('trade_date')

            kline = self._get_kline_cached(convert_secid_to_ts_code(ts_code), days=days+30, end_date=trade_date)
            if kline is None or kline.empty:
                return []

            kline['date_str'] = kline['trade_date'].dt.strftime('%Y%m%d')
            kline_dict = {row['date_str']: row for _, row in kline.iterrows()}

            for _, row in limit_df.iterrows():
                limit_date = str(row['trade_date'])
                next_date = self._get_next_trade_date(limit_date)
                if next_date and next_date in kline_dict and limit_date in kline_dict:
                    limit_close = kline_dict[limit_date]['close']
                    next_close = kline_dict[next_date]['close']
                    if limit_close > 0:
                        ret = (next_close - limit_close) / limit_close
                        returns.append(ret)

            write_cache(cache_key, returns)
            return returns
        except Exception:
            return []

    def _get_next_trade_date(self, date_str: str) -> Optional[str]:
        """获取下一个交易日（简化版：跳过周末）"""
        try:
            dt = datetime.strptime(date_str, "%Y%m%d")
            for i in range(1, 5):
                next_dt = dt + timedelta(days=i)
                if next_dt.weekday() < 5:
                    return next_dt.strftime("%Y%m%d")
            return None
        except Exception:
            return None

    def _get_max_consecutive_boards(self, ts_code: str, trade_date: str, days: int) -> int:
        """获取历史最大连板数"""
        end_dt = datetime.strptime(trade_date.replace("-", ""), "%Y%m%d")
        start_dt = end_dt - timedelta(days=days + 30)
        start_date = start_dt.strftime("%Y%m%d")
        end_date = trade_date.replace("-", "")

        cache_key = f"max_boards_{ts_code}_{start_date}_{end_date}"
        cached = read_cache(cache_key, max_age_hours=168)
        if cached is not None:
            return cached

        try:
            df = safe_api_call(self.pro.limit_list, ts_code=ts_code, start_date=start_date, end_date=end_date)
            if isinstance(df, dict) and df.get("error"):
                return 0
            if df is None or df.empty:
                return 0

            df = df[df['limit'] == 'U'].sort_values('trade_date')
            if df.empty:
                return 0

            dates = pd.to_datetime(df['trade_date']).tolist()
            max_consecutive = 1
            current = 1
            for i in range(1, len(dates)):
                if (dates[i] - dates[i-1]).days == 1:
                    current += 1
                    max_consecutive = max(max_consecutive, current)
                else:
                    current = 1

            write_cache(cache_key, max_consecutive)
            return max_consecutive
        except Exception:
            return 0

    # ==================== 综合评分 ====================

    def score_limit_up_stock(self, secid: str, trade_date: str) -> Dict[str, Any]:
        """
        对单只涨停股票进行综合评分

        Args:
            secid: 股票ID，如 "0.000001"
            trade_date: 交易日期，如 "2025-06-27"

        Returns:
            完整的评分结果字典
        """
        ts_code = convert_secid_to_ts_code(secid)
        name = self.name_map.get(ts_code, "")

        # 五个维度评分
        topic_score, topic_detail = self.score_topic_heat(secid, trade_date)
        ma60_score, ma60_detail = self.score_ma60_break(secid, trade_date)
        trend_score, trend_detail = self.score_trend_stage(secid, trade_date)
        rel_score, rel_detail = self.score_relative_strength(secid, trade_date)
        char_score, char_detail = self.score_stock_character(secid, trade_date)

        cfg = self.config

        # 一票否决项
        penalty = 1.0
        if trend_detail.get("stage") == "落势":
            penalty *= 0.3
        if ma60_detail.get("type") == "none":
            penalty *= 0.5

        # 加权总分
        total = (
            topic_score * cfg.weight_topic_heat +
            ma60_score * cfg.weight_ma60_break +
            trend_score * cfg.weight_trend_stage +
            rel_score * cfg.weight_relative_strength +
            char_score * cfg.weight_stock_character
        ) * penalty

        # 等级划分
        if total >= cfg.s_grade_threshold:
            grade = "S"
            recommendation = "重点参与，仓位可重"
        elif total >= cfg.a_grade_threshold:
            grade = "A"
            recommendation = "积极参与"
        elif total >= cfg.b_grade_threshold:
            grade = "B"
            recommendation = "谨慎参与，控制仓位"
        elif total >= cfg.c_grade_threshold:
            grade = "C"
            recommendation = "观望或极小仓位试错"
        else:
            grade = "D"
            recommendation = "回避"

        return {
            "secid": secid,
            "ts_code": ts_code,
            "trade_date": trade_date,
            "name": name,
            "total_score": round(total, 2),
            "grade": grade,
            "recommendation": recommendation,
            "penalty": round(penalty, 2),
            "dimension_scores": {
                "topic_heat": {
                    "score": topic_score,
                    "weight": cfg.weight_topic_heat,
                    "weighted": round(topic_score * cfg.weight_topic_heat, 2),
                    "detail": topic_detail,
                },
                "ma60_break": {
                    "score": ma60_score,
                    "weight": cfg.weight_ma60_break,
                    "weighted": round(ma60_score * cfg.weight_ma60_break, 2),
                    "detail": ma60_detail,
                },
                "trend_stage": {
                    "score": trend_score,
                    "weight": cfg.weight_trend_stage,
                    "weighted": round(trend_score * cfg.weight_trend_stage, 2),
                    "detail": trend_detail,
                },
                "relative_strength": {
                    "score": rel_score,
                    "weight": cfg.weight_relative_strength,
                    "weighted": round(rel_score * cfg.weight_relative_strength, 2),
                    "detail": rel_detail,
                },
                "stock_character": {
                    "score": char_score,
                    "weight": cfg.weight_stock_character,
                    "weighted": round(char_score * cfg.weight_stock_character, 2),
                    "detail": char_detail,
                },
            },
            "weights": {
                "topic_heat": cfg.weight_topic_heat,
                "ma60_break": cfg.weight_ma60_break,
                "trend_stage": cfg.weight_trend_stage,
                "relative_strength": cfg.weight_relative_strength,
                "stock_character": cfg.weight_stock_character,
            },
        }

    def batch_score_limit_up(self, trade_date: str, top_n: int = 50) -> Dict[str, Any]:
        """
        批量评分当日所有涨停股票

        Args:
            trade_date: 交易日期，如 "2025-06-27"
            top_n: 只返回前N名

        Returns:
            {"trade_date": "...", "total_count": N, "scored_count": N, "top_stocks": [...]}
        """
        date_str = trade_date.replace("-", "")
        limit_df = self._get_limit_up_list(trade_date)

        if limit_df is None or limit_df.empty:
            return {"trade_date": trade_date, "total_count": 0, "scored_count": 0, "top_stocks": []}

        results = []
        total = len(limit_df)

        for idx, (_, row) in enumerate(limit_df.iterrows()):
            ts_code = str(row.get('ts_code', ''))
            if not ts_code or '.' not in ts_code:
                continue

            code = ts_code.split('.')[0]
            market = '1' if code.startswith('6') else '0'
            secid = f"{market}.{code}"

            if idx % 10 == 0:
                print(f"[PROGRESS] 涨停评分 {idx}/{total}: {ts_code}")

            try:
                result = self.score_limit_up_stock(secid, trade_date)
                results.append(result)
            except Exception as e:
                print(f"[ERROR] 评分失败 {ts_code}: {e}")
                continue

        # 按总分降序
        results.sort(key=lambda x: x['total_score'], reverse=True)

        # 添加排名
        for i, r in enumerate(results):
            r['rank'] = i + 1

        return {
            "trade_date": trade_date,
            "total_count": total,
            "scored_count": len(results),
            "top_stocks": results[:top_n],
        }


# ============ 与 TushareAPI 的集成方法 ============

def register_limit_up_methods():
    """
    将涨停评分方法注册到 TushareAPI 类中
    在 tushare_api.py 末尾调用此方法即可
    """

    @staticmethod
    def score_limit_up_stock(secid: str, trade_date: str) -> Dict[str, Any]:
        """单只涨停股票评分"""
        scorer = LimitUpScorer()
        return scorer.score_limit_up_stock(secid, trade_date)

    @staticmethod
    def batch_score_limit_up(trade_date: str, top_n: int = 50) -> Dict[str, Any]:
        """批量评分当日涨停股票"""
        scorer = LimitUpScorer()
        return scorer.batch_score_limit_up(trade_date, top_n)

    TushareAPI.score_limit_up_stock = score_limit_up_stock
    TushareAPI.batch_score_limit_up = batch_score_limit_up


def register_strong_watchlist_method():
    """注册观察名单接口；它只服务列表展示，不改变板块效应启动判定的只读输入。"""
    @staticmethod
    def get_strong_watchlist(
        dates: Any = None,
        date: Any = None,
        min_limit_times: int = 2,
        force: bool = False,
    ) -> Dict[str, Any]:
        import strong_watchlist
        strong_watchlist.set_as_of_date(get_as_of_date())
        return strong_watchlist.StrongWatchlistAPI.evaluate(
            dates=dates,
            date=date,
            min_limit_times=min_limit_times,
            force=force,
        )

    TushareAPI.get_strong_watchlist = get_strong_watchlist


# 注册涨停评分方法与观察名单接口到 TushareAPI
# 必须在 if __name__ == "__main__" 之前调用，否则 CLI 模式下 main() 找不到方法
register_limit_up_methods()
register_strong_watchlist_method()

# ============ CLI 入口 ============
# 注意：register_limit_up_methods() 必须在 main() 之前执行，因此 CLI 入口放在文件末尾

if __name__ == "__main__":
    main()


