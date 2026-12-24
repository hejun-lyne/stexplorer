import React, { useCallback, useEffect, useState } from 'react';
import { Button, Spin, Tooltip } from 'antd';
import { ChromeOutlined, ReloadOutlined } from '@ant-design/icons';
import styles from './index.scss';

export interface TencentQuoteProps {
  secid: string;
  /** 页签是否处于可见状态（切走时保持挂载以保留页面进度） */
  active: boolean;
  /** 在外部浏览器打开当前页（复用 StockDetail 顶层的 openUrl） */
  openUrl?: (url: string) => void;
}

/**
 * 应用 secid（东财口径，如 0.000573 / 1.600519 / 116.00700 / 105.BABA）
 * 转腾讯财经代码（sz000573 / sh600519 / hk00700 / usBABA）。
 */
const secidToTencent = (secid: string): string => {
  const [m, code] = String(secid).split('.');
  const market = Number(m);
  if (!code) {
    return '';
  }
  if (market === 1) {
    return `sh${code}`; // 沪市（含科创板 688、上证指数 000xxx）
  }
  if (market === 116) {
    return `hk${code}`; // 港股
  }
  if (market === 105 || market === 106 || market === 107) {
    return `us${code}`; // 美股
  }
  // 深市；北交所（4/8/920 开头）走 bj
  if (/^(4|8|92)/.test(code)) {
    return `bj${code}`;
  }
  return `sz${code}`;
};

/**
 * 腾讯财经行情页：个股详情底部页签，内嵌腾讯个股页 https://gu.qq.com/{code}/gp。
 *
 * 用 iframe 而非 webview：本应用 Electron 版本的 webview 存在 guest 视口高度
 * 不同步的底层 bug（元素高度正确但 guest innerHeight 停在默认 150，页面内容只排
 * 一半、滚动条比例失真，reload 也无效）。iframe 的视口恒等于元素尺寸，
 * 高度/滚动天然正确，且腾讯页未设置 X-Frame-Options，允许内嵌。
 *
 * 尺寸：容器 flex 纵向（工具条 28px + iframe 宿主 flex:1），依托 StockDetail 已打通
 * 的 TabPane 高度链，随窗口/分割面板自动铺满。
 *
 * 说明：跨域 iframe 无法注入 CSS 隐藏腾讯门户导航，故页面带顶部导航/侧栏，
 * 但行情、分时图、盘口、成交明细完整且可滚动。
 */
const TencentQuote: React.FC<TencentQuoteProps> = React.memo(({ secid, openUrl }) => {
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const tencentCode = secidToTencent(secid);
  const url = tencentCode ? `https://gu.qq.com/${tencentCode}/gp` : '';

  const handleReload = useCallback(() => {
    setLoading(true);
    setFailed(false);
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    setLoading(true);
    setFailed(false);
  }, [secid]);

  return (
    <div className={styles.container}>
      <div className={styles.toolbar}>
        <Tooltip title="刷新行情页">
          <Button size="small" type="text" icon={<ReloadOutlined />} onClick={handleReload} />
        </Tooltip>
        {openUrl && url && (
          <Tooltip title="在浏览器中打开">
            <Button size="small" type="text" icon={<ChromeOutlined />} onClick={() => openUrl(url)} />
          </Tooltip>
        )}
        <span className={styles.hint}>腾讯财经行情页（{url || '无对应代码'}）</span>
      </div>
      {url && (
        <div style={{ flex: '1 1 auto', minHeight: 0, width: '100%', position: 'relative', background: '#fff' }}>
          <iframe
            key={`${secid}#${reloadNonce}`}
            src={url}
            title="腾讯财经行情"
            style={{ width: '100%', height: '100%', border: 0, display: 'block', background: '#fff' }}
            onLoad={() => {
              setLoading(false);
              setFailed(false);
            }}
            onError={() => {
              setLoading(false);
              setFailed(true);
            }}
          />
        </div>
      )}
      {(loading || failed || !url) && (
        <div className={styles.mask}>
          {failed ? (
            <>
              <span>页面加载失败（网络异常或站点无此标的）</span>
              <Button size="small" icon={<ReloadOutlined />} onClick={handleReload}>
                重试
              </Button>
            </>
          ) : (
            <Spin>
              <div style={{ padding: 40, minWidth: 180, textAlign: 'center', color: 'var(--secondary-text-color)' }}>
                腾讯行情页加载中…
              </div>
            </Spin>
          )}
        </div>
      )}
    </div>
  );
});

export default TencentQuote;
