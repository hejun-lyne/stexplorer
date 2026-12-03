import React, { useMemo } from 'react';
import { Row, Col, DatePicker, Select, Button, Tag, InputNumber, Checkbox, Input, message } from 'antd';
import styles from '../index.scss';
import * as Services from '@/services';
import * as CONST from '@/constants';
import * as Utils from '@/utils';
import * as Helpers from '@/helpers';
import { useState, useEffect } from 'react';
import { Stock } from '@/types/stock';
import { StoreState } from '@/reducers/types';
import { useRequest, useThrottleFn } from 'ahooks';
import { useCallback } from 'react';
import { useWorkDayTimeToDo } from '@/utils/hooks';
import moment from 'moment';
import { CaretDownOutlined, CaretRightOutlined, CaretUpOutlined, SlidersOutlined, UnorderedListOutlined } from '@ant-design/icons';
import STMonitor from '../STMonitor';
import { batch, useSelector } from 'react-redux';
import CheckableTag from 'antd/lib/tag/CheckableTag';
import { FavoriteKeyOfMode } from '@/helpers/setting';
import ScoreStockPanel from '../STList/ScoreStockPanel';

export interface ZTListProps {
  industries: Stock.BanKuaiItem[];
  onOpenStock: (secid: string, name: string) => void;
  active: boolean;
  /** 在 StockTab 内打开网页标签页（个股面板「交易」按钮用） */
  onOpenUrl?: (url: string) => void;
}

const ZTList: React.FC<ZTListProps> = ({ industries, onOpenStock, active, onOpenUrl }) => {
  const [date, setDate] = useState(moment(new Date()).format('YYYYMMDD'));
  const [dates, setDates] = useState([moment(new Date()).format('YYYYMMDD')]);
  const [pageSize, setPageSize] = useState(100);
  const [noMore, setNoMore] = useState(false);
  const [stocks, setStocks] = useState<Stock.ZTItem[]>([]);
  const [hybks, setHybks] = useState<Record<string, number>>({});
  const [sBks, setSBks] = useState<string[]>([]);
  const [filterIndustry, setFilterIndustry] = useState<string>('');
  const [sortTypes, setSortTypes] = useState<Record<string, number>>({}); // 1: 升序, 2: 降序
  const [techFilterLoading, setTechFilterLoading] = useState(false);
  const [maResults, setMaResults] = useState<Record<string, { ma20: boolean; ma40: boolean; ma60: boolean }>>({});
  const [rsiResults, setRsiResults] = useState<Record<string, { rsi6: number; isOversold: boolean }>>({});
  const [techPending, setTechPending] = useState<Record<string, boolean>>({});
  const [maThreshold, setMaThreshold] = useState<number>(5);
  const [filterMA20, setFilterMA20] = useState(false);
  const [filterMA40, setFilterMA40] = useState(false);
  const [filterMA60, setFilterMA60] = useState(false);
  const [filterRSI, setFilterRSI] = useState(false);
  const [techProgress, setTechProgress] = useState(0);
  /** 右侧个股面板当前展示的股票代码（点列表名字切换；空 = 默认展示列表第一只） */
  const [panelCode, setPanelCode] = useState('');
  /** 盘前分析按当前查询日期存一条，与 STList 共用同一份笔记 */
  const preopenDate = moment(date, 'YYYYMMDD').format('YYYY-MM-DD');
  const [preopenText, setPreopenText] = useState('');
  const [preopenSavedText, setPreopenSavedText] = useState('');
  const [preopenSavedAt, setPreopenSavedAt] = useState('');
  const [preopenOpen, setPreopenOpen] = useState(true);
  const isPausedRef = React.useRef(false);
  const currentIndexRef = React.useRef(0);

  useEffect(() => {
    const note = Helpers.TrainPreopen.ReadPreopenNote(preopenDate);
    setPreopenText(note?.text || '');
    setPreopenSavedText(note?.text || '');
    setPreopenSavedAt(note?.updatedAt || '');
  }, [preopenDate]);

  const savePreopen = useCallback(() => {
    const note = Helpers.TrainPreopen.WritePreopenNote(preopenDate, preopenText);
    setPreopenSavedText(note?.text || '');
    setPreopenSavedAt(note?.updatedAt || '');
    message.success(note ? '盘前分析已保存，可在「训练记录 · 盘前分析」查看' : '盘前分析已清空');
  }, [preopenDate, preopenText]);

  const { run: runGetStocks } = useRequest(Services.Stock.GeZTStocks, {
    throwOnError: true,
    manual: true,
    onSuccess: (data) => {
      if (data.arr) {
        const nm = data.to == data.arr.length;
        const idx = dates.indexOf(date);
        if (nm) {
          if (idx == dates.length - 1) {
            // 已经是最后了
            setNoMore(nm);
          } else {
            // 继续下一个
            setDate(dates[idx + 1]);
          }
        }

        // 合并数据
        let sts = data.arr;
        if (idx != 0) {
          sts = ([] as Stock.ZTItem[]).concat(stocks);
          const secids = sts.map((s) => s.secid);
          data.arr.forEach((s) => {
            const idx = secids.indexOf(s.secid);
            if (idx != -1) {
              // 替换
              sts.splice(idx, 1, s);
            } else {
              sts.push(s);
            }
          });
        }
        const bks = {} as Record<string, number>;
        sts.forEach((s) => {
          if (bks[s.hybk]) {
            bks[s.hybk] = bks[s.hybk] + 1;
          } else {
            bks[s.hybk] = 1;
          }
        });
        const nsBks = sBks.filter((s) => Object.keys(bks).indexOf(s) != -1);
        batch(() => {
          setHybks({ ...bks });
          setSBks(nsBks);
          setStocks(sts);
        });
      }
    },
  });
  const { run: mayGetStocks } = useThrottleFn(
    (ps: number, da: string) => {
      runGetStocks(ps, da);
    },
    {
      wait: 2000,
    }
  );
  const loadMore = useCallback(() => {
    const ps = pageSize + 20;
    setPageSize(ps);
    mayGetStocks(ps, date);
  }, [pageSize, date]);

  const onChangeDate = useCallback(
    (d: moment.Moment | null, isStart = true) => {
      if (!d) {
        return;
      }
      const nd = d.format('YYYYMMDD');
      if (dates.length) {
        if (isStart) {
          const ed = dates[dates.length - 1];
          if (nd > ed) {
            setDates([nd]);
            return;
          }
          const newDates = [nd];
          const edm = moment(ed, 'YYYYMMDD');
          let i = 1;
          while (true) {
            const next = d.add(i++, 'days');
            if (next.isBefore(edm)) {
              newDates.push(next.format('YYYYMMDD'));
            } else {
              break;
            }
          }
          setDates(newDates);
        } else {
          const sd = dates[0];
          if (nd < sd) {
            setDates([nd]);
            return;
          }
          const newDates = [sd];
          const sdm = moment(sd, 'YYYYMMDD');
          let i = 1;
          while (true) {
            const next = sdm.add(i++, 'days');
            if (next.isBefore(d)) {
              newDates.push(next.format('YYYYMMDD'));
            } else {
              break;
            }
          }
          newDates.push(nd);
          setDates(newDates);
        }
      } else {
        setDates([nd]);
      }
    },
    [dates]
  );

  const startQuery = useCallback(() => {
    if (dates.length) {
      currentIndexRef.current = 0;
      setTechProgress(0);
      batch(() => {
        setNoMore(false);
        setDate(dates[0]);
        setPageSize(60);
        setMaResults({});
        setRsiResults({});
        setTechPending({});
        setFilterMA20(false);
        setFilterMA40(false);
        setFilterMA60(false);
        setFilterRSI(false);
        mayGetStocks(60, dates[0]);
      });
    }
  }, [dates]);

  const [kview, setKView] = useState(false);

  const toggleBK = useCallback(
    (c, b) => {
      const idx = sBks.indexOf(b);
      if (idx != -1) {
        sBks.splice(idx, 1);
      } else {
        sBks.push(b);
      }
      setSBks([...sBks]);
    },
    [sBks]
  );

  const prevDate = useCallback(() => {
    setDates([moment(dates[0], 'YYYYMMDD').add(-1, 'd').format('YYYYMMDD')]);
  }, [dates]);
  const nextDate = useCallback(() => {
    setDates([moment(dates[0], 'YYYYMMDD').add(1, 'd').format('YYYYMMDD')]);
  }, [dates]);

  const onCalcTechIndicators = useCallback(async () => {
    if (techFilterLoading) {
      isPausedRef.current = true;
      return;
    }
    if (stocks.length === 0) return;
    const secids = stocks.map((s) => s.secid);

    if (currentIndexRef.current === 0 || currentIndexRef.current >= secids.length) {
      setMaResults({});
      setRsiResults({});
      currentIndexRef.current = 0;
    }

    isPausedRef.current = false;
    setTechFilterLoading(true);
    setTechProgress(Math.round((currentIndexRef.current / secids.length) * 100));

    const pendingInit: Record<string, boolean> = {};
    for (let j = currentIndexRef.current; j < secids.length; j++) {
      pendingInit[secids[j]] = true;
    }
    setTechPending(pendingInit);

    const batchSize = 5;
    for (let i = currentIndexRef.current; i < secids.length; i += batchSize) {
      const batch = secids.slice(i, i + batchSize);
      const batchResults = await Promise.all(
        batch.map(async (secid) => {
          const res = await Helpers.Stock.CheckStockMAAndRSI(secid, maThreshold / 100, 30);
          console.log('MA+RSI check', secid, res);
          return { secid, res };
        })
      );
      setMaResults((prev) => {
        const next = { ...prev };
        setRsiResults((rPrev) => {
          const rNext = { ...rPrev };
          setTechPending((pPrev) => {
            const pNext = { ...pPrev };
            batchResults.forEach(({ secid, res }) => {
              delete pNext[secid];
              if (res) {
                next[secid] = { ma20: res.ma20, ma40: res.ma40, ma60: res.ma60 };
                rNext[secid] = { rsi6: res.rsi6, isOversold: res.isOversold };
              } else {
                next[secid] = { ma20: false, ma40: false, ma60: false };
                rNext[secid] = { rsi6: 0, isOversold: false };
              }
            });
            return pNext;
          });
          return rNext;
        });
        return next;
      });
      currentIndexRef.current = i + batch.length;
      setTechProgress(Math.round((currentIndexRef.current / secids.length) * 100));

      if (isPausedRef.current) {
        break;
      }
    }

    if (!isPausedRef.current) {
      currentIndexRef.current = 0;
      setTechProgress(100);
    }
    setTechFilterLoading(false);
    if (!isPausedRef.current) {
      setTechPending({});
    }
  }, [stocks, maThreshold, techFilterLoading]);

  const toggleSort = useCallback((key: string) => {
    setSortTypes((prev) => {
      const current = prev[key] || 0;
      const next = current === 0 ? 2 : current === 2 ? 1 : 0;
      return next === 0 ? {} : { [key]: next };
    });
  }, []);

  const renderSortBtn = (key: string) => (
    <Button
      size="small"
      type="text"
      icon={sortTypes[key] === 1 ? <CaretUpOutlined /> : sortTypes[key] === 2 ? <CaretDownOutlined /> : <CaretRightOutlined />}
      className={styles.sortbtn}
      onClick={() => toggleSort(key)}
    />
  );

  const displayStocks = useMemo(() => {
    const list = stocks
      .filter((s) => (filterIndustry == '' ? true : filterIndustry.indexOf(s.hybk) != -1))
      .filter((s) => (sBks.length == 0 ? true : sBks.indexOf(s.hybk) != -1))
      .filter((s) => {
        if (!filterMA20 && !filterMA40 && !filterMA60 && !filterRSI) return true;
        if (filterMA20 && maResults[s.secid] && !maResults[s.secid].ma20) return false;
        if (filterMA40 && maResults[s.secid] && !maResults[s.secid].ma40) return false;
        if (filterMA60 && maResults[s.secid] && !maResults[s.secid].ma60) return false;
        if (filterRSI && rsiResults[s.secid] && !rsiResults[s.secid].isOversold) return false;
        return true;
      });
    const keys = Object.keys(sortTypes);
    if (keys.length !== 1) return list;
    const key = keys[0];
    const type = sortTypes[key];
    const getValue = (s: Stock.ZTItem) => {
      switch (key) {
        case 'hybk':
          return s.hybk;
        case 'fbbl':
          return s.ltsz ? s.fbf / s.ltsz : 0;
        case 'lbc':
          return s.lbc;
        case 'ltsz':
          return s.ltsz;
        case 'fbf':
          return s.fbf;
        default:
          return 0;
      }
    };
    return [...list].sort((a, b) => {
      const left = getValue(a);
      const right = getValue(b);
      const diff =
        typeof left === 'string' && typeof right === 'string'
          ? left.localeCompare(right, 'zh-CN')
          : (left as number) - (right as number);
      return type === 1 ? diff : -diff;
    });
  }, [stocks, filterIndustry, sBks, filterMA20, filterMA40, filterMA60, filterRSI, maResults, rsiResults, sortTypes]);

  const favoriteCodes = useSelector((state: StoreState) => {
    const s = state.setting.systemSetting;
    return s[FavoriteKeyOfMode(s)];
  });
  const { stockConfigsMapping } = useSelector((state: StoreState) => state.stock);

  const panelRow = useMemo(() => {
    if (!displayStocks.length) return null;
    return displayStocks.find((s) => s.code === panelCode) || displayStocks[0];
  }, [displayStocks, panelCode]);
  const panelStockCode = panelRow ? panelRow.code : '';
  const panelStockSecid = panelRow ? panelRow.secid : '';

  const panelFavoriteStocks = useMemo(() => {
    const nameOf = (code: string) => {
      const secid = `${code.startsWith('6') ? '1' : '0'}.${code}`;
      return displayStocks.find((s) => s.code === code)?.name || stockConfigsMapping?.[secid]?.name || '';
    };
    return (favoriteCodes || [])
      .map((c) => String(c || '').split('.')[0].trim())
      .filter(Boolean)
      .map((code) => ({ code, name: nameOf(code) || code }));
  }, [favoriteCodes, displayStocks, stockConfigsMapping]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div className={styles.header}>
        <Select value={filterIndustry} onSelect={setFilterIndustry} style={{ width: 120 }}>
          <Select.Option value="">所有板块</Select.Option>
          {industries.map((i) => (
            <Select.Option value={i.name} key={i.code}>
              {i.name}
            </Select.Option>
          ))}
        </Select>
        &nbsp;
        <DatePicker onChange={onChangeDate} value={moment(dates[0], 'YYYYMMDD')} style={{ marginRight: 10 }} />
        <DatePicker
          onChange={(d) => onChangeDate(d, false)}
          value={moment(dates[dates.length - 1], 'YYYYMMDD')}
          style={{ marginRight: 10 }}
        />
        <Button type="primary" onClick={prevDate}>
          前一天
        </Button>
        &nbsp;
        <Button type="primary" onClick={nextDate}>
          后一天
        </Button>
        &nbsp;
        <Button
          icon={kview ? <UnorderedListOutlined /> : <SlidersOutlined />}
          type="text"
          onClick={() => setKView(!kview)}
          className={styles.toggleK}
        />
        <Button type="primary" onClick={startQuery}>
          查询
        </Button>
        &nbsp;
        <Button
          size="small"
          onClick={onCalcTechIndicators}
          loading={techFilterLoading && techProgress === 0}
        >
          {techFilterLoading ? `分析中 ${techProgress}%` : '技术指标'}
        </Button>
        <InputNumber
          size="small"
          min={0.1}
          max={50}
          step={0.1}
          value={maThreshold}
          onChange={(v) => setMaThreshold(v || 5)}
          formatter={(value) => `${value}%`}
          parser={(value) => parseFloat(value?.replace('%', '') || '5')}
          style={{ width: 60, marginLeft: 4 }}
        />
      </div>
      {Object.keys(hybks).length > 1 && (
        <div className={styles.tagbar}>
          {Object.keys(hybks)
            .sort((a, b) => hybks[b] - hybks[a])
            .map((b) => (
              <CheckableTag
                className="edit-tag"
                key={b}
                checked={sBks.indexOf(b) > -1}
                onChange={(c) => toggleBK(c, b)}
                style={{ marginTop: 5 }}
              >
                <span>
                  {b}({hybks[b]})
                </span>
              </CheckableTag>
            ))}
        </div>
      )}
      {kview ? (
        <STMonitor
          details={stocks.filter((s) => (sBks.length == 0 ? true : sBks.indexOf(s.hybk) != -1)) as Stock.DetailItem[]}
          active={active}
          noMore={noMore}
          onLoadMore={loadMore}
          onOpenStock={onOpenStock}
        />
      ) : (
        <div style={{ display: 'flex', flex: '1 1 0%', minHeight: 0, overflow: 'hidden' }}>
          <div
            style={{
              flex: panelRow && panelStockSecid ? '1 1 50%' : '1 1 100%',
              minWidth: 0,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <Row className={styles.header}>
              <Col span={2}>名字</Col>
              <Col span={2}>板块{renderSortBtn('hybk')}</Col>
              <Col span={2}>最新价</Col>
              <Col span={2}>涨跌幅</Col>
              <Col span={2}>换手率</Col>
              <Col span={2}>首封时间</Col>
              <Col span={2}>最后封板</Col>
              <Col span={2}>流通市值{renderSortBtn('ltsz')}</Col>
              <Col span={2}>封板资金{renderSortBtn('fbf')}</Col>
              <Col span={1}>资金比例{renderSortBtn('fbbl')}</Col>
              <Col span={1}>炸板</Col>
              <Col span={1}>连板{renderSortBtn('lbc')}</Col>
              <Col span={1}>连板统计</Col>
              <Col span={1}><Checkbox checked={filterMA20} onChange={(e) => setFilterMA20(e.target.checked)} style={{ color: '#fff' }}>MA20</Checkbox></Col>
              <Col span={1}><Checkbox checked={filterMA40} onChange={(e) => setFilterMA40(e.target.checked)} style={{ color: '#fff' }}>MA40</Checkbox></Col>
              <Col span={1}><Checkbox checked={filterMA60} onChange={(e) => setFilterMA60(e.target.checked)} style={{ color: '#fff' }}>MA60</Checkbox></Col>
              <Col span={1}><Checkbox checked={filterRSI} onChange={(e) => setFilterRSI(e.target.checked)} style={{ color: '#fff' }}>RSI6</Checkbox></Col>
            </Row>
            <div className={styles.table} style={{ height: 'auto', flex: '1 1 0%', minHeight: 0 }}>
              {displayStocks.map((s) => (
                <Row key={s.code} className={styles.row}>
                  <Col
                    span={2}
                    style={{ cursor: 'pointer', boxShadow: panelStockCode === s.code ? 'inset 2px 0 0 #1890ff' : undefined }}
                    onClick={() => {
                      setPanelCode(s.code);
                      onOpenStock(s.secid, s.name);
                    }}
                  >
                    {s.name}
                  </Col>
                  <Col span={2}>{s.hybk}</Col>
                  <Col span={2} className={Utils.GetValueColor(s.zdf).textClass}>
                    {(s.zx / 1000).toFixed(2)}
                  </Col>
                  <Col span={2} className={Utils.GetValueColor(s.zdf).textClass}>
                    {s.zdf.toFixed(2) + '%'}
                  </Col>
                  <Col span={2}>{(s.hsl / 100).toFixed(2) + '%'}</Col>
                  <Col span={2}>{s.fbt}</Col>
                  <Col span={2} className={Utils.GetValueColor(12 - parseInt(s.lbt.substring(0, 2))).textClass}>
                    {s.lbt}
                  </Col>
                  <Col span={2}>{(s.ltsz / 100000000).toFixed(2) + '亿'}</Col>
                  <Col span={2}>
                    {s.fbf > 100000000
                      ? (s.fbf / 100000000).toFixed(2) + '亿'
                      : s.fbf > 10000000
                        ? (s.fbf / 10000000).toFixed(2) + '千万'
                        : (s.fbf / 10000).toFixed(2) + '万'}
                  </Col>
                  <Col span={1}>{((s.fbf / s.ltsz) * 100).toFixed(2) + '%'}</Col>
                  <Col span={1}>{s.zbc}</Col>
                  <Col span={1}>{s.lbc}</Col>
                  <Col span={1}>{s.zttj.days + '天' + s.zttj.ct + '板'}</Col>
                  <Col span={1}>{techPending[s.secid] ? '分析中' : maResults[s.secid] ? (maResults[s.secid].ma20 ? '✓' : '✗') : ''}</Col>
                  <Col span={1}>{techPending[s.secid] ? '分析中' : maResults[s.secid] ? (maResults[s.secid].ma40 ? '✓' : '✗') : ''}</Col>
                  <Col span={1}>{techPending[s.secid] ? '分析中' : maResults[s.secid] ? (maResults[s.secid].ma60 ? '✓' : '✗') : ''}</Col>
                  <Col span={1}>{techPending[s.secid] ? '分析中' : rsiResults[s.secid] ? (rsiResults[s.secid].isOversold ? '✓' : '✗') : ''}</Col>
                </Row>
              ))}
              {!noMore && (
                <div className={styles.loadmore} onClick={loadMore}>
                  <span>加载更多</span>
                </div>
              )}
            </div>
            {/* 盘前分析：按当前查询日期保存，与 STList 共用同一份笔记，展示在「训练记录 · 盘前分析」 */}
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
                    ? `已保存${preopenSavedAt ? ` ${moment(preopenSavedAt).format('MM-DD HH:mm')}` : ''}`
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
                  style={{ fontSize: 12, marginTop: 4, width: '100%', boxSizing: 'border-box', resize: 'none' }}
                />
              )}
            </div>
          </div>
          {panelRow && panelStockSecid ? (
            <ScoreStockPanel
              code={panelStockCode}
              secid={panelStockSecid}
              name={panelRow.name}
              onOpenStock={onOpenStock}
              onOpenUrl={onOpenUrl}
              favoriteStocks={panelFavoriteStocks}
            />
          ) : null}
        </div>
      )}
    </div>
  );
};

export default ZTList;
