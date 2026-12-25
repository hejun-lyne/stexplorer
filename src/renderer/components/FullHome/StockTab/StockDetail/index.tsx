import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Badge, Row, Tabs } from 'antd';
import * as Helpers from '@/helpers';
import SplitPane from 'react-split-pane';
import RealTime from './RealTime';
import BanKuai from './BanKuai';
import PriceTrend from './PriceTrend';
import TradeRecord from './TradeRecord';
import styles from './index.scss';
import { useDispatch, useSelector } from 'react-redux';
import { StoreState } from '@/reducers/types';
import { Stock } from '@/types/stock';
import { useRequest } from 'ahooks';
import * as Services from '@/services';
import StockNews from './MustRead/News';
import KeyFinance from './MustRead/KeyFinance';
import CoreTheme from './MustRead/CoreTheme';
import CoreTrade from './MustRead/CoreTrade';
import HolderNum from './MustRead/HolderNum';
import BigEvent from './MustRead/BigEvent';
import { addStockAction, deleteStockAction, syncStockStrategyAction } from '@/actions/stock';
import SStrategy from './SStrategy';
import { StrategyType } from '@/utils/enums';
import BriefStatics from './MustRead/BriefStatics';
import StockOverview from './MustRead/Overview';
import StockResearches from './MustRead/Researches';
import MatchList from './MustRead/Matches';
import TrackingNote from './MustRead/TrackingNote';
import Similarity from './MustRead/Similarity';
import PeriodMark from './MustRead/PeriodMark';
import Guba from './MustRead/GuBa';
import TencentQuote from './MustRead/TencentQuote';
import KimiAnalysis from './KimiAnalysis';
import StockProfile from './StockProfile';
import Holdings from './Holdings';
import * as Utils from '@/utils';
import * as TrainFilter from '@/utils/trainFilter';
import BacktestAnalysis from './BacktestAnalysis';
import TrainBar from './TrainBar';

export interface StockDetailProps {
  secid: string;
  active: boolean;
  name: string;
  firstQSAppear?: string;
  backtestDate?: string;
  onChangeUpdate: (tid: string, change: number) => void;
  onOpenStock: (secid: string, name: string, firstQSAppear?: string, change?: number, backtestDate?: string) => void;
  onOpenUrl: (url: string) => void;
}

const StockDetail: React.FC<StockDetailProps> = ({ secid, active, name, firstQSAppear, backtestDate, onChangeUpdate, onOpenStock, onOpenUrl }) => {
  const config = useSelector((store: StoreState) => store.stock.stockConfigsMapping[secid]);
  const stock = useSelector((store: StoreState) => store.stock.stocksMapping[secid]);
  const [tDetail, setDetails] = useState<Stock.DetailItem>({ secid, code:Helpers.Stock.GetStockCode(secid), name, market:Helpers.Stock.GetStockType(secid) } as Stock.DetailItem);
  const [stype, setSType] = useState<StrategyType>(config ? config.strategy || StrategyType.None : StrategyType.None);
  const [klines, setKLines] = useState<Stock.KLineItem[] | null>(null);
  const [trends, setTrends] = useState<Stock.TrendItem[]>([]);
  const { kLineApiSourceSetting, ontrain } = useSelector((state: StoreState) => state.setting.systemSetting);
  /**
   * 忽略训练：只对当前标的生效。
   * 打开后按 secid 登记到 TrainFilter，取数（K线/分时/资金流）与写入 store 前的
   * 训练截断都会跳过，展示与更新走真实最新数据；其它标的仍严格受训练日期约束。
   */
  const [ignoreTrain, setIgnoreTrain] = useState(false);
  const { run: runGetDetail } = useRequest(() => Helpers.Stock.GetStockDetail(kLineApiSourceSetting, secid), {
    throwOnError: true,
    manual: true,
    onSuccess: (d) => (d ? setDetails(d) : undefined),
    // 忽略训练时用独立缓存键，避免命中训练日期下取到的 as-of 详情
    cacheKey: `GetStockDetail/${secid}${ignoreTrain ? '/ignore' : ''}`,
  });
  const updateTrendData = useCallback((t: Stock.TrendItem[]) => {
    setTrends(t);
  }, []);

  // 用布尔值做依赖：config 对象每次 store 更新都会换新引用，直接依赖会让 SSE 订阅反复重建
  const hasConfig = !!config;
  // 推送回调里读最新行情用 ref：tDetail 变化时不能重建订阅，否则会形成
  // 「订阅 → 推送 → setDetails → effect 重跑 → 重订阅 → 又推送」的死循环（UI 卡死）
  const tDetailRef = useRef(tDetail);
  tDetailRef.current = tDetail;

  useEffect(() => {
    if (!tDetailRef.current.zx || !tDetailRef.current.name) {
      runGetDetail();
    }
    if (!hasConfig) {
      const handlePushDetail = (data: any) => {
        // 闭包不再捕获 tDetail，改读 ref，避免订阅随行情更新重建
        const tDetail = tDetailRef.current;
        if (data) {
          let changed = false;
          if (!isNaN(data.zx) && tDetail.zx != data.zx) {
            tDetail.zx = data.zx;
            changed = true;
          }
          if (!isNaN(data.zdf) && tDetail.zx != data.zx) {
            tDetail.zdf = data.zdf;
            changed = true;
          }
          if (!isNaN(data.zdd) && tDetail.zdd != data.zdd) {
            tDetail.zdd = data.zdd;
            changed = true;
          }
          if (!isNaN(data.hsl) && tDetail.hsl != data.hsl) {
            tDetail.hsl = data.hsl;
            changed = true;
          }
          if (!isNaN(data.zss) && tDetail.zss != data.zss) {
            tDetail.zss = data.zss;
            changed = true;
          }
          if (!isNaN(data.np) && tDetail.np != data.np) {
            tDetail.np = data.np;
            changed = true;
          }
          if (!isNaN(data.wp) && tDetail.wp != data.wp) {
            tDetail.wp = data.wp;
            changed = true;
          }
          if (!isNaN(data.jj) && tDetail.jj != data.jj) {
            tDetail.jj = data.jj;
            changed = true;
          }
          if (changed) {
            setDetails({ ...tDetail });
          }
          onChangeUpdate(secid, tDetail.zdf);
        }
      };
      Helpers.Stock.AppendStockDetailPush(secid, handlePushDetail);
      return () => {
        Helpers.Stock.RemoveStockDetailPush(secid, handlePushDetail);
      };
    }
  }, [secid, hasConfig]);

  // 「忽略训练」开关：只在本页签可见时登记，避免影响其它标的与后台取数
  // 必须用 layoutEffect：子组件（RealTime / PriceTrend）的取数都在 passive effect 里，
  // 父组件的 passive effect 反而更晚执行，会造成这一帧仍按训练口径取数
  useLayoutEffect(() => {
    TrainFilter.SetIgnoreTrain(secid, ignoreTrain && active);
  }, [secid, ignoreTrain, active]);

  // 卸载 / 切换标的时注销（依赖变化时不能在这里清，否则会把上面刚登记的开关抹掉）
  useEffect(() => {
    const registeredSecid = secid;
    return () => TrainFilter.SetIgnoreTrain(registeredSecid, false);
  }, [secid]);

  // 开关切换后重新取一次详情（打开取真实最新，关闭回到训练日口径）；首帧不重复请求
  const ignoreTrainInitRef = useRef(ignoreTrain);
  useEffect(() => {
    if (ignoreTrainInitRef.current === ignoreTrain) {
      return;
    }
    ignoreTrainInitRef.current = ignoreTrain;
    runGetDetail();
  }, [ignoreTrain, runGetDetail]);

  const dispatch = useDispatch();
  const addStock = useCallback(() => {
    dispatch(addStockAction(tDetail, Helpers.Stock.GetStockType(secid)));
  }, [secid, tDetail]);
  const removeStock = useCallback(() => {
    if (config) {
      dispatch(deleteStockAction(secid));
    }
  }, [secid]);
  // const updateSType = useCallback(
  //   (st: StrategyType) => {
  //     setSType(st);
  //     if (config) {
  //       dispatch(syncStockStrategyAction(secid, st));
  //     }
  //   },
  //   [secid, config]
  // );
  const contentRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState<number>(0);
  const [chartHeight, setChartHeight] = useState<number>(0);
  const rightRef = useRef<HTMLDivElement>(null);

  const updateKlines = useCallback((ks) => {
    setKLines(ks);
  }, []);
  const [timelineDate, setTimelineDate] = useState<string | undefined>();
  const [initWidth, setInitWidth] = useState(500);
  useEffect(() => {
    if (initWidth === 500 && rightRef.current) {
      setInitWidth(rightRef.current.offsetWidth);
    }
  }, [initWidth]);
  const nDetails = stock?.detail ? { ...stock.detail, secid: stock.detail.secid || secid } : tDetail;
  const [noteChanged, setNoteChanged] = useState<boolean|undefined>(false);
  const [activePeriod, setActivePeriond] = useState<Stock.PeriodMarkItem | null>(null);
  return (
    // 训练条会换行、高度自适应：外层纵向 flex，内容区撑满剩余高度（不再按固定条高算高度）
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ flex: '0 0 auto' }}>
        <TrainBar
          secid={secid}
          removeStock={removeStock}
          addStock={addStock}
          showTrade={true}
          ignoreTrain={ignoreTrain}
          onIgnoreTrainChange={setIgnoreTrain}
        />
      </div>
      <Row
        className={styles.container}
        ref={contentRef}
        style={{ flex: '1 1 auto', minHeight: 0, height: 'auto' }}
      >
        {nDetails && (
          <SplitPane
            split="vertical"
            minSize={180}
            style={{ position: 'inherit' }}
            pane2Style={{
              height: '100%',
            }}
            onChange={(size) => {
              if (contentRef.current) {
                setChartWidth(contentRef.current.offsetWidth - size);
              }
            }}
          >
            <div className={styles.left}>
              <RealTime stock={nDetails} ignoreTrain={ignoreTrain} klines={klines || undefined} />
              <BanKuai secid={nDetails.secid} active={active} openBankuai={onOpenStock} />
              <TradeRecord showSeats={true} stock={nDetails} active={active} />
            </div>
            <div className={styles.right} ref={rightRef}>
              <SplitPane
                split="horizontal"
                primary="second"
                minSize={360}
                style={{ position: 'inherit' }}
                pane1Style={{
                  height: chartHeight,
                }}
                onChange={(size) => {
                  if (rightRef.current) {
                    setChartHeight(rightRef.current.offsetHeight - size);
                  }
                }}
              >
                <PriceTrend
                  secid={secid}
                  active={active}
                  zs={nDetails.zs}
                  trainMode={ontrain}
                  ignoreTrain={ignoreTrain}
                  activePeriod={activePeriod}
                  backtestDate={backtestDate}
                  firstQSAppear={firstQSAppear}
                  onTimelineDate={timelineDate}
                  updateKLineData={updateKlines}
                  updateTrendData={updateTrendData}
                />
                <Tabs defaultActiveKey={'news'} className={styles.rightTab} style={{ width: initWidth }}>
                  {/* <Tabs defaultActiveKey={'news'} className={styles.rightTab} style={{ width: initWidth }}> */}
                  {/* <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>交易策略</span>} key={'strategy'}>
                    <SStrategy
                      stype={stype}
                      detail={sDetail || tDetail}
                      trainMode={trainMode}
                      toDate={toDate}
                      onTimelineClicked={setTimelineDate}
                    />
                  </Tabs.TabPane> */}
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>画像</span>} key={'profile'}>
                    <StockProfile stock={nDetails} trends={trends} klines={klines || undefined} active={active} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>Kimi 分析</span>} key={'kimi'}>
                    <KimiAnalysis stock={nDetails} trends={trends} klines={klines || undefined} active={active} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<>
                    <span style={{ padding: '0 20px' }}>跟踪笔记</span>
                    {noteChanged && <Badge status="warning" offset={[0, 0]} />}
                  </>} key={'matches'}>
                    <TrackingNote secid={secid} active={active} onNoteUpdated={setNoteChanged} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>回测分析</span>} key={'backtest'}>
                    <BacktestAnalysis secid={secid} klines={klines || undefined} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>交易记录</span>} key={'holdings'}>
                    <Holdings secid={secid} onOpenStock={onOpenStock} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>交易数据</span>} key={'coretrade'}>
                    <CoreTrade code={nDetails.code} klines={klines || undefined} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>腾讯财经</span>} key={'tencent'}>
                    <TencentQuote secid={secid} active={active} openUrl={onOpenUrl} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>股吧评论</span>} key={'guba'}>
                    <Guba secid={secid} active={active} openUrl={onOpenUrl} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>最新资讯</span>} key={'news'}>
                    <StockNews secid={secid} active={active} openUrl={onOpenUrl} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>公司概况</span>} key={'overview'}>
                    <StockOverview code={nDetails.code} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>最新指标</span>} key={'indicators'}>
                    <BriefStatics code={nDetails.code} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>重大事件</span>} key={'event'}>
                    <BigEvent code={nDetails.code} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>核心题材</span>} key={'theme'}>
                    <CoreTheme code={nDetails.code} secid={secid} active={active} onOpenStock={onOpenStock} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>财务数据</span>} key={'finance'}>
                    <KeyFinance code={nDetails.code} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>机构研报</span>} key={'researches'}>
                    <StockResearches secid={secid} active={active} openUrl={onOpenUrl} />
                  </Tabs.TabPane>
                  <Tabs.TabPane tab={<span style={{ padding: '0 20px' }}>股东变化</span>} key={'holder'}>
                    <HolderNum code={nDetails.code} />
                  </Tabs.TabPane>
                </Tabs>
              </SplitPane>
            </div>
          </SplitPane>
        )}
      </Row>
    </div>
  );
};

export default StockDetail;
