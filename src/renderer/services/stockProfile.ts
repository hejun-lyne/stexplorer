/**
 * 股票画像服务（TeleAgent 文件桥接）
 *
 * 机制：点击生成 → 采集本地数据快照（复用 Kimi 分析的工具执行器）→
 * 主进程写 <storage>/agent_bridge/requests/{requestId}.json →
 * TeleAgent「个股画像巡检」定时任务（09:00–23:59 每 5 分钟）取件，
 * 联网检索事件/题材/人气后生成画像 markdown →
 * 写 responses/{requestId}.json → 渲染进程每 3 秒轮询 → 展示并按股票缓存。
 */
import { Stock } from '@/types/stock';
import * as KimiAnalysisService from '@/services/kimiAnalysis';
import dayjs from 'dayjs';

export interface ProfileResult {
  code: string;
  name: string;
  markdown: string;
  generatedAt: string;
  requestId?: string;
}

export const PROFILE_TABLE = 'stock_profile';
export const POLL_INTERVAL = 3000;
// 最长等待：取件最长 5 分钟 + 生成 1~3 分钟，留足余量避免误报超时
export const POLL_TIMEOUT = 12 * 60 * 1000;

const ipc = () => window.contextModules.electron.ipcRenderer;

// ===== 缓存（按股票分文件：<storage>/stock_profile_{code}.json）=====
export async function loadProfileCache(code: string): Promise<ProfileResult | null> {
  try {
    const result = await window.contextModules.electron.sqliteRead(PROFILE_TABLE, code);
    if (result?.success && result.data?.data?.markdown) {
      return result.data.data as ProfileResult;
    }
  } catch (e) {
    console.error('加载画像缓存失败:', e);
  }
  return null;
}

export async function saveProfileCache(profile: ProfileResult): Promise<void> {
  if (!profile?.code || !profile.markdown) return;
  try {
    await window.contextModules.electron.sqliteWrite(
      PROFILE_TABLE,
      profile,
      dayjs().format('YYYY-MM-DD HH:mm:ss'),
      profile.code
    );
  } catch (e) {
    console.error('保存画像缓存失败:', e);
  }
}

// ===== 数据快照采集（复用 Kimi 分析工具执行器，保证与现有数据链路一致）=====
export async function gatherSnapshot(
  stock: Stock.DetailItem,
  trends?: Stock.TrendItem[],
  klines?: Stock.KLineItem[]
): Promise<string> {
  const baseInfo = KimiAnalysisService.buildBaseInfo(stock);
  const toolCalls = [
    { id: 'kline', function: { name: 'get_kline', arguments: JSON.stringify({ secid: stock.secid, count: 60 }) } },
    { id: 'news', function: { name: 'get_news', arguments: JSON.stringify({ secid: stock.secid }) } },
    { id: 'themes', function: { name: 'get_themes', arguments: JSON.stringify({ code: stock.code }) } },
    { id: 'lhb', function: { name: 'get_longhubang', arguments: JSON.stringify({ code: stock.code }) } },
    { id: 'moneyflow', function: { name: 'get_moneyflow', arguments: JSON.stringify({ secid: stock.secid }) } },
    { id: 'fundamental', function: { name: 'get_fundamental', arguments: JSON.stringify({ secid: stock.secid }) } },
  ];
  const results = await KimiAnalysisService.executeTools(toolCalls, 'deep', stock, trends, klines);
  return [baseInfo, ...results.map((r) => r.content)].filter(Boolean).join('\n\n');
}

// ===== 桥接请求 / 响应 =====
export async function requestProfile(
  stock: Stock.DetailItem,
  snapshot: string
): Promise<{ requestId?: string; bridgeDir?: string; error?: string }> {
  const requestId = `${stock.code}_${Date.now()}`;
  const res = await ipc().invoke('stock-profile-request', {
    requestId,
    code: stock.code,
    secid: stock.secid,
    name: stock.name,
    snapshot,
  });
  if (res?.success) {
    return { requestId, bridgeDir: res.bridgeDir };
  }
  return { error: res?.error || '写入画像请求失败' };
}

export interface ProfileResponse {
  status: 'pending' | 'done' | 'error';
  markdown?: string;
  generatedAt?: string;
  name?: string;
  code?: string;
  error?: string;
}

export async function pollProfileResponse(requestId: string): Promise<ProfileResponse> {
  return ipc().invoke('stock-profile-response', { requestId });
}

export async function getBridgeInfo(): Promise<{ bridgeDir?: string; pending?: number }> {
  const res = await ipc().invoke('stock-profile-bridge-info');
  return res?.success ? { bridgeDir: res.bridgeDir, pending: res.pending } : {};
}