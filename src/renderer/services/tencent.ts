/** 应用 secid（东财口径）→ 腾讯代码（sz000573 / sh600519 / hk00700 / usBABA） */
const secidToTencent = (secid: string): string => {
  const [m, code] = String(secid).split('.');
  const market = Number(m);
  if (!code) return '';
  if (market === 1) return `sh${code}`;
  if (market === 116) return `hk${code}`;
  if (market === 105 || market === 106 || market === 107) return `us${code}`;
  if (/^(4|8|92)/.test(code)) return `bj${code}`;
  return `sz${code}`;
};

export interface TencentOrderBook {
  zs: number;
  b1: number; b1p: number; b2: number; b2p: number; b3: number; b3p: number; b4: number; b4p: number; b5: number; b5p: number;
  s1: number; s1p: number; s2: number; s2p: number; s3: number; s3p: number; s4: number; s4p: number; s5: number; s5p: number;
}

const num = (v: string): number => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : (undefined as unknown as number);
};

/**
 * 腾讯实时五档盘口（与腾讯财经/WAP 页同源数据）。
 *
 * 接口 https://qt.gtimg.cn/q={code} 返回 GBK 文本、按 ~ 分隔，
 * 且带 access-control-allow-origin:*，可在渲染进程直接 fetch。
 * 字段下标：买1-5 价=9,11,13,15,17 / 量=10,12,14,16,18；
 *           卖1-5 价=19,21,23,25,27 / 量=20,22,24,26,28；昨收=4。
 * 量单位为手。Tushare 数据源不提供盘口（全0），用此接口补齐买卖五档。
 */
export async function GetTencentOrderBook(secid: string): Promise<TencentOrderBook | null> {
  const code = secidToTencent(secid);
  if (!code) return null;
  try {
    const res = await fetch(`https://qt.gtimg.cn/q=${code}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    const text = new TextDecoder('gbk').decode(buf);
    const m = text.match(/="([^"]*)"/);
    if (!m) return null;
    const f = m[1].split('~');
    if (f.length < 29) return null;
    return {
      zs: num(f[4]),
      b1p: num(f[9]), b1: num(f[10]),
      b2p: num(f[11]), b2: num(f[12]),
      b3p: num(f[13]), b3: num(f[14]),
      b4p: num(f[15]), b4: num(f[16]),
      b5p: num(f[17]), b5: num(f[18]),
      s1p: num(f[19]), s1: num(f[20]),
      s2p: num(f[21]), s2: num(f[22]),
      s3p: num(f[23]), s3: num(f[24]),
      s4p: num(f[25]), s4: num(f[26]),
      s5p: num(f[27]), s5: num(f[28]),
    };
  } catch (e) {
    return null;
  }
}
