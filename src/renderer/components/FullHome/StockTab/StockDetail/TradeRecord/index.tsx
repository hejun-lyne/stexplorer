import React, { useEffect, useState } from 'react';
import * as Services from '@/services';
import * as Utils from '@/utils';
import { useRequest } from 'ahooks';
import styles from './index.scss';
import classnames from 'classnames';
import { List } from 'antd';
import * as CONST from '@/constants';
import { useUSWorkDayTimeToDo, useWorkDayTimeToDo } from '@/utils/hooks';
import { Stock } from '@/types/stock';
import { useDispatch, useSelector } from 'react-redux';
import * as Helpers from '@/helpers';
import { StockMarketType } from '@/utils/enums';
import { StoreState } from '@/reducers/types';

export interface TradeRecordProps {
  active: boolean;
  showSeats: boolean;
  stock: Stock.DetailItem | Record<string, any>;
}

const TradeRecord: React.FC<TradeRecordProps> = React.memo(({ active, showSeats, stock }) => {
  const stocks = useSelector((store: StoreState) => store.stock.stocksMapping[stock.secid]);
  const { ontrain } = useSelector((store: StoreState) => store.setting.systemSetting);
  const [detail, setDetail] = useState(stock || stocks?.detail || {});
  // 腾讯五档盘口：Tushare 数据源不提供买卖档（全0），用腾讯行情接口补齐（与WAP页同源）。
  // 训练模式下不拉实时盘口，避免未来数据。
  const [book, setBook] = useState<Record<string, any>>({});
  useEffect(() => {
    if (ontrain || !active || !stock.secid) {
      return undefined;
    }
    let stopped = false;
    const load = async () => {
      const b = await Services.Tencent.GetTencentOrderBook(stock.secid);
      if (!stopped && b) setBook(b);
    };
    load();
    const t = window.setInterval(load, 5000);
    return () => {
      stopped = true;
      window.clearInterval(t);
    };
  }, [stock.secid, ontrain, active]);
  const view = { ...detail, ...book } as Stock.DetailItem;
  const [noMore, setNoMore] = useState(false);
  const [trades, setTrades] = useState<Stock.TradeItem[]>([]);
  const dispatch = useDispatch();
  const mergeTrades = (values: Stock.TradeItem[], refresh: boolean) => {
    // 合并数据
    if (!trades || !trades.length) {
      setTrades(values.reverse());
    } else {
      const vals = values.reverse();
      let toIndex = -1;
      let fromIndex = -1;
      for (let i = 0; i < vals.length; i++) {
        const v = vals[i];
        if (toIndex === -1) {
          if (trades.find((t) => t.time === v.time)) {
            toIndex = i;
            if (refresh) {
              break;
            }
          }
          continue;
        }
        if (fromIndex == -1 && !trades.find((t) => t.time === v.time)) {
          fromIndex = i;
          break;
        }
      }
      const temps = vals.slice(0, toIndex).concat(trades);
      if (refresh) {
        setTrades(temps);
      } else {
        if (fromIndex == -1) {
          setNoMore(true);
        } else {
          setTrades(temps.concat(vals.slice(fromIndex)));
        }
      }
    }
  };
  const { kLineApiSourceSetting } = useSelector((state: StoreState) => state.setting.systemSetting);
  const { run: runGetStockDetail } = useRequest(() => Helpers.Stock.GetStockDetail(kLineApiSourceSetting, stock.secid), {
    throwOnError: true,
    manual: true,
    onSuccess: (d) => {
      if (d) {
        setDetail(d);
      }
    },
    pollingWhenHidden: false,
    cacheKey: `GetStockDetail/${stock.secid}`,
  })
  const { run: runGetStockTradesFromEastmoney } = useRequest(Services.Stock.GetStockTradesFromEastmoney, {
    throwOnError: true,
    manual: true,
    onSuccess: (values) => mergeTrades(values, true),
    pollingWhenHidden: false,
    cacheKey: `GetStockTradesFromEastmoney/${stock.secid}`,
  });

  const stype = Helpers.Stock.GetStockType(detail.secid);
  const isUSStock = stype === StockMarketType.US || stype === StockMarketType.USZindex;
  const callback = () => {
    runGetStockDetail();
    runGetStockTradesFromEastmoney(detail.secid, 14);
  };
  const delay = active ? CONST.DEFAULT.STOCK_TREND_DELAY : null;

  // 两个 Hook 都调用，但根据股票类型只启用其中一个
  // useWorkDayTimeToDo(isUSStock ? () => {} : callback, isUSStock ? null : delay);
  // useUSWorkDayTimeToDo(isUSStock ? callback : () => {}, isUSStock ? delay : null);

  useEffect(() => {
    runGetStockTradesFromEastmoney(detail.secid, 14);
  }, []);

  const loadMore = () => {
    if (detail.secid) {
      runGetStockTradesFromEastmoney(detail.secid, trades.length + 30);
    }
  };
  const seatsClassNames = (p: number) => classnames(styles.seats, Utils.GetValueColor(p - view.zs).textClass);
  return (
    <div className={styles.container}>
      {showSeats && (
        <>
          <div className={styles.sells}>
            <div className={seatsClassNames(view.s5p)}>
              <span className={styles.a}>卖5</span>
              <span className={styles.b}>{typeof view.s5p == 'number' ? view.s5p.toFixed(2) : '--'}</span>
              <span className={styles.c}>{view.s5}</span>
            </div>
            <div className={seatsClassNames(view.s4p)}>
              <span className={styles.a}>卖4</span>
              <span className={styles.b}>{typeof view.s4p == 'number' ? view.s4p.toFixed(2) : '--'}</span>
              <span className={styles.c}>{view.s4}</span>
            </div>
            <div className={seatsClassNames(view.s3p)}>
              <span className={styles.a}>卖3</span>
              <span className={styles.b}>{typeof view.s3p == 'number' ? view.s3p.toFixed(2) : '--'}</span>
              <span className={styles.c}>{view.s3}</span>
            </div>
            <div className={seatsClassNames(view.s2p)}>
              <span className={styles.a}>卖2</span>
              <span className={styles.b}>{typeof view.s2p == 'number' ? view.s2p.toFixed(2) : '--'}</span>
              <span className={styles.c}>{view.s2}</span>
            </div>
            <div className={seatsClassNames(view.s1p)}>
              <span className={styles.a}>卖1</span>
              <span className={styles.b}>{typeof view.s1p == 'number' ? view.s1p.toFixed(2) : '--'}</span>
              <span className={styles.c}>{view.s1}</span>
            </div>
          </div>
          <div className={styles.seperator}></div>
          <div className={styles.buys}>
            <div className={seatsClassNames(view.b1p)}>
              <span className={styles.a}>买1</span>
              <span className={styles.b}>{typeof view.b1p == 'number' ? view.b1p.toFixed(2) : '--'}</span>
              <span className={styles.c}>{view.b1}</span>
            </div>
            <div className={seatsClassNames(view.b2p)}>
              <span className={styles.a}>买2</span>
              <span className={styles.b}>{typeof view.b2p == 'number' ? view.b2p.toFixed(2) : '--'}</span>
              <span className={styles.c}>{view.b2}</span>
            </div>
            <div className={seatsClassNames(view.b3p)}>
              <span className={styles.a}>买3</span>
              <span className={styles.b}>{typeof view.b3p == 'number' ? view.b3p.toFixed(2) : ''}</span>
              <span className={styles.c}>{view.b3}</span>
            </div>
            <div className={seatsClassNames(view.b4p)}>
              <span className={styles.a}>买4</span>
              <span className={styles.b}>{typeof view.b4p == 'number' ? view.b4p.toFixed(2) : '--'}</span>
              <span className={styles.c}>{view.b4}</span>
            </div>
            <div className={seatsClassNames(view.b5p)}>
              <span className={styles.a}>买5</span>
              <span className={styles.b}>{typeof view.b5p == 'number' ? view.b5p.toFixed(2) : '--'}</span>
              <span className={styles.c}>{view.b5}</span>
            </div>
          </div>
          <div className={styles.seperator}></div>
        </>
      )}
      <div className={styles.trades}>
        <List
          size="small"
          bordered={false}
          split={false}
          dataSource={trades}
          renderItem={(item, i) => (
            <List.Item key={i} style={{ padding: 0 }}>
              <div className={styles.row}>
                <span className={classnames(styles.b, Utils.GetValueColor(item.up).textClass)}>{item.time}</span>
                <span className={classnames(styles.b, Utils.GetValueColor(item.up).textClass)}>{item.price.toFixed(2)}</span>
                <span className={classnames(styles.c, Utils.GetValueColor(item.up).textClass)}>{item.vol}</span>
              </div>
            </List.Item>
          )}
        >
          {!noMore && (
            <div className={styles.loadmore} onClick={loadMore}>
              <span>加载更多</span>
            </div>
          )}
        </List>
      </div>
    </div>
  );
});
export default TradeRecord;
