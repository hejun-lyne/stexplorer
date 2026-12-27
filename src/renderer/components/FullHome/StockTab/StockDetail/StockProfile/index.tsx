import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Spin } from 'antd';
import { ProfileOutlined, ReloadOutlined, RobotOutlined } from '@ant-design/icons';
import { Stock } from '@/types/stock';
import * as StockProfileService from '@/services/stockProfile';
import { parseMarkdown } from '@/services/kimiAnalysis';
import styles from './index.scss';

export interface StockProfileProps {
  stock: Stock.DetailItem;
  trends?: Stock.TrendItem[];
  klines?: Stock.KLineItem[];
  active: boolean;
}

type ProfileResult = StockProfileService.ProfileResult;

const StockProfile: React.FC<StockProfileProps> = ({ stock, trends, klines }) => {
  const [profile, setProfile] = useState<ProfileResult | null>(null);
  const [generating, setGenerating] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [error, setError] = useState('');

  const currentCodeRef = useRef('');
  const requestIdRef = useRef('');
  const pollTimerRef = useRef<any>(null);
  const generatingRef = useRef(false);
  const stockRef = useRef(stock);
  const trendsRef = useRef(trends);
  const klinesRef = useRef(klines);
  stockRef.current = stock;
  trendsRef.current = trends;
  klinesRef.current = klines;

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  // 切换标的：停轮询、重置状态、加载该标的的画像缓存
  useEffect(() => {
    if (stock?.code && stock.code !== currentCodeRef.current) {
      currentCodeRef.current = stock.code;
      requestIdRef.current = '';
      stopPolling();
      generatingRef.current = false;
      setGenerating(false);
      setStatusText('');
      setError('');
      setProfile(null);
      const code = stock.code;
      StockProfileService.loadProfileCache(code).then((p) => {
        if (p && currentCodeRef.current === code) {
          setProfile(p);
        }
      });
    }
  }, [stock?.code, stopPolling]);

  useEffect(() => () => stopPolling(), [stopPolling]);

  const generate = useCallback(async () => {
    const s = stockRef.current;
    if (!s?.code || generatingRef.current) return;
    generatingRef.current = true;
    setGenerating(true);
    setError('');
    setStatusText('正在采集本地数据快照（K线/资讯/题材/龙虎榜/资金流）...');
    try {
      const snapshot = await StockProfileService.gatherSnapshot(s, trendsRef.current, klinesRef.current);
      if (currentCodeRef.current !== s.code) return;
      setStatusText('正在提交画像请求...');
      const { requestId, error: reqError } = await StockProfileService.requestProfile(s, snapshot);
      if (!requestId) {
        setError(reqError || '提交画像请求失败');
        generatingRef.current = false;
        setGenerating(false);
        setStatusText('');
        return;
      }
      requestIdRef.current = requestId;
      const startedAt = Date.now();
      setStatusText('已提交，等待 TeleAgent 巡检任务取件（每 5 分钟一次，通常 5~7 分钟返回）...');

      const poll = async () => {
        if (requestIdRef.current !== requestId) return;
        if (Date.now() - startedAt > StockProfileService.POLL_TIMEOUT) {
          setError('等待超时：请确认 TeleAgent 桌面端正在运行，且「个股画像巡检」定时任务已启用（09:00–23:59 每 5 分钟巡检一次），然后重新生成。');
          generatingRef.current = false;
          setGenerating(false);
          setStatusText('');
          return;
        }
        try {
          const res = await StockProfileService.pollProfileResponse(requestId);
          if (requestIdRef.current !== requestId) return;
          if (res.status === 'done' && res.markdown) {
            const p: ProfileResult = {
              code: s.code,
              name: res.name || s.name,
              markdown: res.markdown,
              generatedAt: res.generatedAt || '',
              requestId,
            };
            setProfile(p);
            generatingRef.current = false;
            setGenerating(false);
            setStatusText('');
            StockProfileService.saveProfileCache(p);
            return;
          }
          if (res.status === 'error') {
            setError(res.error || '画像生成失败');
            generatingRef.current = false;
            setGenerating(false);
            setStatusText('');
            return;
          }
        } catch (e) {
          // 单次轮询失败不中断，继续下一轮
        }
        pollTimerRef.current = setTimeout(poll, StockProfileService.POLL_INTERVAL);
      };
      pollTimerRef.current = setTimeout(poll, StockProfileService.POLL_INTERVAL);
    } catch (e: any) {
      setError('生成画像失败：' + (e?.message || String(e)));
      generatingRef.current = false;
      setGenerating(false);
      setStatusText('');
    }
  }, [stopPolling]);

  const hasProfile = !!profile?.markdown;

  return (
    <div className={styles.container}>
      <div className={styles.toolbar}>
        <div className={styles.title}>
          <ProfileOutlined />
          <span>{stock?.name || ''} · 情绪画像</span>
        </div>
        {hasProfile && profile?.generatedAt && (
          <span className={styles.generatedAt}>生成于 {profile.generatedAt}</span>
        )}
        <Button
          size="small"
          type="primary"
          icon={generating ? <ReloadOutlined spin /> : <RobotOutlined />}
          loading={generating}
          onClick={generate}
          disabled={!stock?.code}
        >
          {hasProfile ? '重新生成' : '生成画像'}
        </Button>
      </div>

      {statusText && (
        <div className={styles.status}>
          <Spin size="small" />
          <span>{statusText}</span>
        </div>
      )}

      {error && (
        <Alert
          message={error}
          type="error"
          showIcon
          closable
          onClose={() => setError('')}
          style={{ margin: '8px 12px 0' }}
        />
      )}

      <div className={styles.content}>
        {hasProfile ? (
          <div
            className={styles.markdown}
            dangerouslySetInnerHTML={{ __html: parseMarkdown(profile!.markdown) }}
          />
        ) : (
          !generating && (
            <div className={styles.empty}>
              <ProfileOutlined className={styles.emptyIcon} />
              <div className={styles.emptyTitle}>TeleAgent 深度画像</div>
              <div className={styles.emptyDesc}>
                点击生成后，stexplorer 会把本股的数据快照（K线/资讯/题材/龙虎榜/资金流）写入桥接目录，
                由 TeleAgent 联网检索热点事件、题材热度与人气后生成画像卡。
                巡检任务每 5 分钟取件一次（09:00–23:59），通常 5~7 分钟返回。
                画像侧重热点事件、题材、人气与成交活跃度，基本面仅作排雷提示。
                需保持 TeleAgent 桌面端运行。
              </div>
              <Button type="primary" icon={<RobotOutlined />} onClick={generate} disabled={!stock?.code}>
                生成画像
              </Button>
            </div>
          )
        )}
      </div>
    </div>
  );
};

export default StockProfile;