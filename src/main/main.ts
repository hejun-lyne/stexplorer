/**
 * This module executes inside of electron's main process. You can start
 * electron renderer process from here and communicate with the other processes
 * through IPC.
 *
 * When running `yarn build` or `yarn build:main`, this file is compiled to
 * `./src/main.prod.js` using webpack. This gives us some performance wins.
 */

import { app, globalShortcut, ipcMain, nativeTheme, dialog } from 'electron';
import { get } from 'https';
import { get as httpGet } from 'http';
import got from 'got';
import { DownloadManager, DownloadStartOptions } from './downloadManager';
import windowStateKeeper from 'electron-window-state';
import contextMenu from 'electron-context-menu';
import { appIcon, generateWalletIcon } from './icon';
import { createTray } from './tray';
import { createMenubar, buildContextMenu } from './menubar';
import { lockSingleInstance, checkEnvTool, getAssetPath } from './util';
import { createMainWindow, creatWorkerWindow } from './window';
import log from 'electron-log';
import * as fs from 'fs';
import path from 'path';
import { exec, execFileSync, spawn } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { Worker } from 'worker_threads';
import { resolve } from 'path';
// PythonShell 已替换为 child_process.spawn，避免 mode:'text' 的 eval 行为
// import ElectronStore from 'electron-store';
import * as ts from 'typescript';
import { PromiseWorker } from './promiseWorker';
import * as localFileStorage from './localFileStorage';
import * as cacheStore from './cacheStore';
import * as userStore from './userStore';
import { pythonService, PERSISTENT_SCRIPTS, resolvePythonScriptDir, buildPythonEnv } from './pythonServer';
import os from 'os';

let willQuitApp = false;

// ===== NodeWorkerPool：基于 worker_threads 的并行计算池 =====
class NodeWorkerPool {
  private workers: Worker[] = [];
  private workerTaskMap = new Map<Worker, number>(); // 记录每个 worker 当前执行的 taskId
  private queue: Array<{
    id: number;
    method: string;
    args?: any[];
    resolve: (value: any) => void;
    reject: (reason?: any) => void;
  }> = [];
  private busy = new Set<Worker>();
  private taskId = 0;
  private pending = new Map<number, any>();
  private onLog: (text: string) => void;
  private onProgress: (progress: string) => void;
  private workerPath: string;
  private execArgv: string[];

  constructor(
    workerCount: number,
    workerPath: string,
    onLog: (text: string) => void,
    onProgress: (progress: string) => void
  ) {
    this.workerPath = workerPath;
    this.onLog = onLog;
    this.onProgress = onProgress;

    // 开发/生产环境的 worker 入口都是 webpack 打包出的 .js，无需额外的执行参数
    this.execArgv = [];

    for (let i = 0; i < workerCount; i++) {
      this.spawnWorker(i);
    }
  }

  private spawnWorker(index: number): Worker {
    console.log(`[NodeWorkerPool] 启动 Worker ${index + 1}/${this.workerPath}`);
    const worker = new Worker(this.workerPath, {
      workerData: { workerId: index },
      execArgv: this.execArgv,
    });

    worker.on('message', (payload) => {
      const { taskId, result, error } = payload;

      const task = this.pending.get(taskId);
      if (!task) {
        console.log(`[NodeWorkerPool] 未找到Task ${taskId}`);
        return;
      }

      this.pending.delete(taskId);
      this.busy.delete(worker);
      this.workerTaskMap.delete(worker);
      console.log(`[NodeWorkerPool] Task ${taskId} 完成，Worker释放 (busy: ${this.busy.size}/${this.workers.length})`);

      if (error) {
        console.error(`[NodeWorkerPool] Task ${taskId} 失败:`, error.message);
        task.reject(new Error(error.message || 'Worker execution failed'));
      } else {
        console.log(`[NodeWorkerPool] Task ${taskId} 成功返回`);
        task.resolve(result);
      }
      this.processQueue();
    });

    worker.on('error', (err) => {
      console.error('[NodeWorkerPool] Worker error:', err);
      this.handleWorkerDeath(worker, err.message);
    });

    worker.on('exit', (code) => {
      if (code !== 0) {
        console.error(`[NodeWorkerPool] Worker stopped with exit code ${code}`);
        this.handleWorkerDeath(worker, `Worker exited with code ${code}`);
      }
    });

    this.workers.push(worker);
    return worker;
  }

  private handleWorkerDeath(worker: Worker, reason: string) {
    // 清理死亡 worker
    this.workers = this.workers.filter(w => w !== worker);
    this.busy.delete(worker);

    // reject 该 worker 上正在执行的 task
    const taskId = this.workerTaskMap.get(worker);
    if (taskId !== undefined) {
      this.workerTaskMap.delete(worker);
      const task = this.pending.get(taskId);
      if (task) {
        this.pending.delete(taskId);
        console.error(`[NodeWorkerPool] Task ${taskId} 因 Worker 死亡而被取消: ${reason}`);
        task.reject(new Error(`Worker died: ${reason}`));
      }
    }

    // 自动重启 worker（只要还有任务在排队或 pending 中）
    const hasPendingWork = this.queue.length > 0 || this.pending.size > 0;
    if (hasPendingWork) {
      console.log('[NodeWorkerPool] 自动重启 Worker...');
      setTimeout(() => this.spawnWorker(this.workers.length), 100);
    }
  }

  execute(method: string, args?: any[]): Promise<any> {
    return new Promise((resolve, reject) => {
      this.taskId++;
      const id = this.taskId;
      const task = { id, method, args, resolve, reject };
      this.pending.set(id, task);
      this.queue.push(task);
      console.log(`[NodeWorkerPool] Task ${id} (${method}) 入队，队列长度: ${this.queue.length}`);
      this.processQueue();
    });
  }

  private processQueue() {
    while (this.queue.length > 0) {
      const worker = this.workers.find(w => !this.busy.has(w));
      if (!worker) {
        console.log(`[NodeWorkerPool] 无空闲Worker，队列剩余: ${this.queue.length}`);
        break;
      }

      const task = this.queue.shift()!;
      this.busy.add(worker);
      this.workerTaskMap.set(worker, task.id);
      console.log(`[NodeWorkerPool] Task ${task.id} (${task.method}) 分发给Worker (busy: ${this.busy.size}/${this.workers.length})`);

      try {
        worker.postMessage({ taskId: task.id, method: task.method, args: task.args });
      } catch (e) {
        console.error(`[NodeWorkerPool] Task ${task.id} 发送失败:`, e);
        this.busy.delete(worker);
        this.workerTaskMap.delete(worker);
        this.queue.unshift(task);
        break;
      }
    }
  }

  destroy() {
    this.workers.forEach(w => {
      try { w.terminate(); } catch {}
    });
  }
}

// ===== 辅助函数：健壮地解析 Kimi API 错误 =====
function parseKimiError(e: any): string {
  // 1. 优先尝试解析 response body（JSON 或纯文本）
  const body = e.response?.body;
  let msg = '';

  if (body) {
    if (typeof body === 'string' && body.trim()) {
      try {
        const parsed = JSON.parse(body);
        msg = parsed.error?.message || parsed.message || body.trim();
      } catch {
        msg = body.trim();
      }
    } else if (typeof body === 'object') {
      msg = body.error?.message || body.message || JSON.stringify(body);
    }
  }

  // 2. got 特定的传输层错误（比 HTTP 状态码更具体）
  if (!msg && e.message && e.message !== 'undefined' && e.message !== '') {
    msg = e.message;
  }

  // 3. 网络错误码
  if (!msg && e.code) {
    msg = `网络错误: ${e.code}`;
  }

  // 4. HTTP 状态码（仅当非 2xx 时才作为错误信息）
  if (!msg) {
    const statusCode = e.response?.statusCode || e.statusCode;
    if (statusCode && (statusCode < 200 || statusCode >= 300)) {
      const statusMessage = e.response?.statusMessage || e.statusMessage;
      msg = `HTTP ${statusCode}${statusMessage ? ` ${statusMessage}` : ''}`;
    }
  }

  // 5. 最后的兜底
  if (!msg) {
    msg = '请求失败（服务端返回异常空响应）';
  }

  console.error('[Kimi API Full Error]', {
    message: e.message,
    code: e.code,
    statusCode: e.response?.statusCode,
    statusMessage: e.response?.statusMessage,
    body: e.response?.body,
    stack: e.stack?.split('\n').slice(0, 3),
  });

  return msg;
}

// ===== 判断错误是否值得重试 =====
function shouldRetryKimi(error: any): boolean {
  const status = error.response?.statusCode;
  const code = error.code;
  const message = (error.message || '').toLowerCase();

  // 绝不重试
  if (status === 401) return false;
  if (status === 400) return false;
  if (status === 413) return false;
  if (message.includes('invalid api key')) return false;

  // 可以重试
  if ([408, 429, 500, 502, 503, 504, 529].includes(status)) return true;
  if (['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED'].includes(code)) return true;
  if (message.includes('overloaded')) return true;
  if (message.includes('too many requests')) return true;

  return false;
}

// ===== 计算退避时间 =====
function getRetryDelay(error: any, attemptCount: number): number {
  const status = error.response?.statusCode;
  const message = (error.message || '').toLowerCase();

  // 过载错误：指数退避 + 随机抖动
  if (status === 503 || status === 529 || message.includes('overloaded')) {
    const base = 6000;
    const jitter = Math.floor(Math.random() * 4000);
    return base * attemptCount + jitter;
  }

  // 限流
  if (status === 429 || message.includes('too many requests')) {
    return 5000;
  }

  // 其他
  return attemptCount * 3000;
}

function getOptimalWorkerCount(): number {
  const cpus = os.cpus();
  const totalCores = cpus.length; // 逻辑核心数（含超线程）
  
  // 策略：逻辑核心数 - 1（留一个给主进程和 UI），至少 4 个
  const count = Math.max(4, totalCores - 1);
  
  // 根据可用内存做保护：每个 Worker 约 50MB，总内存不超过 50%
  const freeMemMB = os.freemem() / 1024 / 1024;
  const memLimited = Math.floor(freeMemMB / 80);
  
  return Math.min(count, memLimited, 16); // 软上限 16，避免极端情况
}

/**
 * 单次 spawn 运行 python 脚本（非常驻路径：低频脚本或常驻进程不可用时的兜底）
 * 返回 stdout 行数组（去除空行），与旧实现保持一致
 */
function runPythonScriptOnce(fileName: string, params: string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const pythonPath =
      process.env.PYTHON_PATH || (process.platform === 'win32' ? 'python' : '/usr/bin/python3');
    const scriptPath = resolvePythonScriptDir();
    const scriptFullPath = path.join(scriptPath, fileName);

    console.log(`Running Python script (single): ${fileName}`);
    console.log(`Script full path: ${scriptFullPath}`);

    const child = spawn(pythonPath, ['-u', scriptFullPath, ...params], {
      cwd: scriptPath,
      env: buildPythonEnv(),
    });

    // 管道数据按任意字节边界分块：逐块 toString() 会把跨块的多字节 UTF-8
    // 字符（如中文）拆成 U+FFFD 乱码，这里用 StringDecoder 缓存不完整字节序列，
    // 待数据到齐后再完整解码（与 pythonServer.ts 的修复保持一致）。
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutText = '';
    let stderrText = '';

    child.stdout.on('data', (data: Buffer) => {
      stdoutText += stdoutDecoder.write(data);
    });

    child.stderr.on('data', (data: Buffer) => {
      stderrText += stderrDecoder.write(data);
    });

    child.on('close', (code: number | null) => {
      // 进程结束时冲刷 decoder 中残留的字节，避免尾部数据丢失
      stdoutText += stdoutDecoder.end();
      stderrText += stderrDecoder.end();
      if (code !== 0) {
        console.error('Python script error: exit code', code);
        if (stderrText) {
          console.error('Python stderr output:', stderrText);
        }
        if (stdoutText) {
          console.error('Python stdout output:', stdoutText);
        }
        const detail = `${stderrText ? ': ' + stderrText.trim() : ''}${stdoutText.trim() ? '\n' + stdoutText.trim() : ''}`;
        reject(new Error(`process exited with code ${code}${detail}`));
        return;
      }
      console.log(`${fileName} finished.`);
      const lines = stdoutText.split('\n').filter((l: string) => l.trim());
      resolve(lines);
    });

    child.on('error', (err: Error) => {
      console.error('Failed to start Python process:', err);
      reject(err);
    });
  });
}

async function init() {
  console.log('当前工作目录：' + app.getAppPath());
  lockSingleInstance();
  Object.assign(console, log.functions);
  contextMenu();

  await app.whenReady();
  await checkEnvTool();
  
  // 注册全局快捷键打开/关闭开发者工具
  globalShortcut.register('F12', () => {
    const focusedWindow = require('electron').BrowserWindow.getFocusedWindow();
    if (focusedWindow) {
      if (focusedWindow.webContents.isDevToolsOpened()) {
        focusedWindow.webContents.closeDevTools();
      } else {
        focusedWindow.webContents.openDevTools({ mode: 'undocked' });
      }
    }
  });
  globalShortcut.register('Alt+Command+I', () => {
    const focusedWindow = require('electron').BrowserWindow.getFocusedWindow();
    if (focusedWindow) {
      if (focusedWindow.webContents.isDevToolsOpened()) {
        focusedWindow.webContents.closeDevTools();
      } else {
        focusedWindow.webContents.openDevTools({ mode: 'undocked' });
      }
    }
  });
  log.info('DevTools shortcuts registered: F12, Cmd+Option+I');
  
  const mainWindow = full();

  if (process.platform === 'darwin') {
    app.dock.hide();
  }
  // ===== 创建基于 worker_threads 的并行计算池 =====
  const os = require('os');
  const workerCount = getOptimalWorkerCount();

  const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;
  let workerPath: string;
  if (isDev) {
    // worker_threads 只接受 .js/.mjs/.cjs 入口，且 worker 依赖中含纯 ESM 包，
    // 开发环境同样使用 webpack 打包出的 worker（yarn build:worker:dev 生成）
    workerPath = path.join(__dirname, '../../build/dev/backtest.worker.js');
  } else {
    // 生产环境下，asar 归档中的文件无法被 worker_threads 直接加载
    // 需要指向 app.asar.unpacked 中的实际文件路径
    const unpackedPath = path.join(process.resourcesPath, 'app.asar.unpacked', 'dist', 'main', 'backtest.worker.js');
    const asarPath = path.join(__dirname, 'backtest.worker.js');
    workerPath = fs.existsSync(unpackedPath) ? unpackedPath : asarPath;
  }

  console.log(`[Main] 启动 ${workerCount} 个 worker_threads (path: ${workerPath})`);

  const workerPool = new NodeWorkerPool(
    workerCount,
    workerPath,
    (text) => mainWindow.webContents.send('on-console-log', text),
    (progress) => {} // 不再全局广播进度，避免干扰其他页面；各页面通过各自的 onProgress 回调更新
  );

  console.log(`[Main] 所有 ${workerCount} 个Worker线程已就绪，开始暴露接口`);

  // 暴露并行Worker接口给Renderer（回测专用）
  ipcMain.handle('worker-pool-execute', async (_event, method: string, args: any[]) => {
    return workerPool.execute(method, args);
  });

  // [优化] 暴露 Worker 池信息，供 Renderer 动态调整并发
  ipcMain.handle('get-worker-info', () => {
    return { workerCount, workerPath };
  });

  // ===== 恢复单 Worker 窗口，兼容 makeWorkerExec 调用 =====
  const legacyWorkerWindow = creatWorkerWindow(false);
  await new Promise<void>((resolve) => {
    if (!legacyWorkerWindow.webContents.isLoadingMainFrame()) {
      resolve();
      return;
    }
    legacyWorkerWindow.webContents.on('did-finish-load', () => resolve());
  });
  new PromiseWorker(
    legacyWorkerWindow,
    (error, text) => mainWindow.webContents.send('on-console-log', text),
    (error, progress) => {} // 进度由各页面自行处理
  );
  console.log('[Main] 旧版 Worker 窗口已就绪，兼容 makeWorkerExec');

  const mb = mini();
  ipcMain.handle('show-current-window', () => {
    mainWindow.show();
    mb.hideWindow();
  });

  mainWindow.on('close', function(e) {
    if (!willQuitApp) {
      e.preventDefault();
      mainWindow.hide();
      mainWindow.setSkipTaskbar(true);
    }
  });
  app.on('before-quit', function () {
    willQuitApp = true;
    // 回收常驻 python 子进程
    pythonService.dispose();
  });
  app.on('window-all-closed', () => {
    console.log('[Main] App closing, local file storage is safe');
    if (process.platform !== 'darwin') {
      app.quit()
    }
  });

  app.on('browser-window-focus', function (event, window) {
    globalShortcut.register('CommandOrControl+W', () => {
      window.webContents.send('close-current-tab');
    });
    if (app.isPackaged) {
      globalShortcut.register('CommandOrControl+Shift+R', () => {
        console.log('CommandOrControl+Shift+R is pressed: Shortcut Disabled');
      });
      globalShortcut.register('CommandOrControl+R', () => {
        console.log('CommandOrControl+R is pressed: Shortcut Disabled');
      });
      globalShortcut.register('F5', () => {
        console.log('F5 is pressed: Shortcut Disabled');
      });
    }
  });
  app.on('browser-window-blur', function (event, window) {
    globalShortcut.unregister('CommandOrControl+W');
    if (app.isPackaged) {
      globalShortcut.unregister('CommandOrControl+R');
      globalShortcut.unregister('F5');
      globalShortcut.unregister('CommandOrControl+Shift+R');
    }
  });

  // ipcMain 主进程相关监听
  ipcMain.handle('show-message-box', async (event, config) => {
    return dialog.showMessageBox(config);
  });
  ipcMain.handle('show-save-dialog', async (event, config) => {
    return dialog.showSaveDialog(config);
  });
  ipcMain.handle('show-open-dialog', async (event, config) => {
    return dialog.showOpenDialog(config);
  });
  ipcMain.handle('get-should-use-dark-colors', (event, config) => {
    return nativeTheme.shouldUseDarkColors;
  });
  ipcMain.handle('set-native-theme-source', (event, config) => {
    nativeTheme.themeSource = config;
  });
  ipcMain.handle('set-login-item-settings', (event, config) => {
    app.setLoginItemSettings(config);
  });
  ipcMain.handle('save-string-silently', async (event, config) => {
    const path = config.filePath || `${app.getAppPath()}/${config.fileName}`;
    fs.writeFileSync(path, config.content);
    return path;
  });
  ipcMain.handle('save-tmpstring-silently', async (event, config) => {
    const path = `${app.getPath('temp')}/${config.fileName}`;
    fs.writeFileSync(path, config.content);
    return path;
  });
  ipcMain.handle('compile-ts-source', async (event, config) => {
    const result = ts.transpileModule(config.source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    });
    return result;
  });
  ipcMain.handle('download-video', async (event, { url, savePath }: { url: string; savePath: string }) => {
    return new Promise((resolve, reject) => {
      const file = fs.createWriteStream(savePath);
      const client = url.startsWith('https') ? get : httpGet;
      client(url, (response) => {
        if (response.statusCode !== 200) {
          reject(new Error(`Status Code: ${response.statusCode}`));
          return;
        }
        response.pipe(file);
        file.on('finish', () => {
          file.close();
          resolve(savePath);
        });
      }).on('error', (err) => {
        fs.unlink(savePath, () => {});
        reject(err);
      });
      file.on('error', (err) => {
        fs.unlink(savePath, () => {});
        reject(err);
      });
    });
  });

  // 高级视频下载（断点续传：m3u8 分片缓存续传 + 单文件 Range 续传）
  const downloadManager = new DownloadManager();
  ipcMain.handle('download-video-advanced', async (event, { url, savePath, isM3U8 }: { url: string; savePath: string; isM3U8?: boolean }) => {
    const taskId = `${url}_${Date.now()}`;
    const sendProgress = (progress: number) => {
      event.sender.send('download-video-progress', { url, progress });
    };
    try {
      await downloadManager.start({ taskId, url, savePath, isM3U8 }, sendProgress);
      return savePath;
    } catch (e: any) {
      if (e?.code === 'PAUSED') {
        throw new Error('下载未完成');
      }
      sendProgress(0);
      throw e;
    }
  });

  // 断点续传下载管理接口（支持暂停/继续/取消，任务可跨重启恢复）
  ipcMain.handle('download-start', (event, opts: DownloadStartOptions) => {
    const { taskId, url } = opts;
    const sendProgress = (progress: number) => {
      event.sender.send('download-video-progress', { taskId, url, progress });
    };
    return downloadManager.start(opts, sendProgress);
  });
  ipcMain.handle('download-pause', (_event, { taskId }: { taskId: string }) => {
    downloadManager.pause(taskId);
    return true;
  });
  ipcMain.handle('download-cancel', (_event, { taskId }: { taskId: string }) => {
    downloadManager.cancel(taskId);
    return true;
  });
  ipcMain.handle('download-remove', (_event, { taskId }: { taskId: string }) => {
    downloadManager.remove(taskId);
    return true;
  });
  ipcMain.handle('download-list', () => downloadManager.getAll());

  // blob: 视频下载 —— 渲染进程在 webview 页面内 fetch 出 blob 数据，分块以 base64 回传，主进程写入文件
  ipcMain.handle('blob-download-chunk', async (event, { savePath, data, append }: { savePath: string; data: string; append?: boolean }) => {
    const buf: Uint8Array = new Uint8Array(Buffer.from(data, 'base64'));
    if (append) {
      await fs.promises.appendFile(savePath, buf);
    } else {
      await fs.promises.writeFile(savePath, buf);
    }
    return true;
  });

  // ===== Kimi AI 分析 IPC 处理程序（支持流式响应）=====
  ipcMain.handle('kimi-analyze-stock', async (event, { apiKey, prompt, sessionId }: { apiKey: string; prompt: string; sessionId?: string }) => {
    try {
      const trimmedKey = (apiKey || '').trim();
      if (!trimmedKey) {
        return { error: 'API Key 未配置' };
      }
      if (!trimmedKey.startsWith('sk-')) {
        return { error: 'API Key 格式不正确，应以 sk- 开头' };
      }

      const stream = got.stream.post('https://api.moonshot.cn/v1/chat/completions', {
        headers: {
          Authorization: `Bearer ${trimmedKey}`,
          Accept: 'text/event-stream',
        },
        json: {
          model: 'kimi-k2.6',
          messages: [
            { role: 'system', content: '你是一位专业的股票分析师，擅长基本面分析、技术面分析、资金面分析和风险评估。请基于提供的数据给出客观、专业的分析意见。' },
            { role: 'user', content: prompt },
          ],
          temperature: 1,
          stream: true,
        },
        timeout: { 
          request: 120000,
          connect: 10000,
        },
        retry: {
          limit: 2,
          methods: ['POST'],
          statusCodes: [408, 413, 429, 500, 502, 503, 504, 529],
          errorCodes: ['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED'],
          calculateDelay: ({ attemptCount, error }: any) => {
            if (!shouldRetryKimi(error)) return 0;
            return getRetryDelay(error, attemptCount);
          },
        },
        hooks: {
          beforeRetry: [
            (options: any, error: any, retryCount: any) => {
              const msg = parseKimiError(error);
              console.warn(`[Kimi] 流式第 ${retryCount} 次重试，原因: ${msg}`);
            },
          ],
        },
      });

      const destroyOnDisconnect = () => {
        console.log('[Kimi] Renderer disconnected, aborting stream to save tokens');
        stream.destroy();
      };
      event.sender.on('destroyed', destroyOnDisconnect);

      return new Promise<{ content?: string; error?: string }>((resolve) => {
        let buffer = '';
        let fullContent = '';
        let hasReceivedData = false;

        stream.on('data', (chunk: Buffer) => {
          hasReceivedData = true;
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const dataStr = trimmed.slice(5).trim();
            if (dataStr === '[DONE]') continue;
            try {
              const data = JSON.parse(dataStr);
              const delta = data.choices?.[0]?.delta;
              if (delta?.content) {
                fullContent += delta.content;
                event.sender.send('kimi-analysis-chunk', { content: fullContent, sessionId });
              }
            } catch {
              // 忽略解析失败的行
            }
          }
        });

        stream.on('end', () => {
          event.sender.off('destroyed', destroyOnDisconnect);
          if (!hasReceivedData && !fullContent) {
            resolve({ error: 'Kimi API 错误: 服务端未返回任何数据（可能是限流或模型过载）' });
            return;
          }
          resolve({ content: fullContent });
        });

        stream.on('error', (e: any) => {
          event.sender.off('destroyed', destroyOnDisconnect);
          // 关键修复：如果已有数据，直接返回，不报错
          if (hasReceivedData && fullContent) {
            console.warn('[Kimi] 流式传输超时，但已有部分数据，返回已生成内容');
            resolve({ content: fullContent });
            return;
          }
          
          const msg = parseKimiError(e);
          resolve({ error: `Kimi API 错误: ${msg}` });
        });
      });
    } catch (e: any) {
      console.error('Kimi API error:', e);
      const msg = parseKimiError(e);
      return { error: `Kimi API 错误: ${msg}` };
    }
  });

  // ===== Kimi AI Tools 调用（支持 function calling + 过载降级）=====
  const pendingToolRequests = new Map<string, { resolve: (value: any) => void; reject: (reason?: any) => void }>();

  ipcMain.handle('kimi-analyze-with-tools', async (event, { apiKey, messages, tools, sessionId }: { apiKey: string; messages: any[]; tools?: any[]; sessionId?: string }) => {
    try {
      const trimmedKey = (apiKey || '').trim();
      if (!trimmedKey) {
        return { error: 'API Key 未配置' };
      }
      if (!trimmedKey.startsWith('sk-')) {
        return { error: 'API Key 格式不正确，应以 sk- 开头' };
      }

      // ===== 第一步：非流式调用，带重试保护 =====
      let firstData: any;
      let firstAttempts = 0;
      const maxFirstAttempts = 3;

      while (firstAttempts < maxFirstAttempts) {
        try {
          const firstResponse = await got.post('https://api.moonshot.cn/v1/chat/completions', {
            headers: {
              Authorization: `Bearer ${trimmedKey}`,
              'Content-Type': 'application/json',
            },
            json: {
              model: 'kimi-k2.6',
              messages,
              tools: tools || [],
              temperature: 1,
              stream: false,
            },
            timeout: { 
              request: 300000,
              connect: 10000,
            },
            retry: {
              limit: 2,
              methods: ['POST'],
              statusCodes: [408, 413, 429, 500, 502, 503, 504, 529],
              errorCodes: ['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED'],
              calculateDelay: ({ attemptCount, error }: any) => {
                if (!shouldRetryKimi(error)) return 0;
                return getRetryDelay(error, attemptCount);
              },
            },
            hooks: {
              beforeRetry: [
                (options: any, error: any, retryCount: any) => {
                  const msg = parseKimiError(error);
                  console.warn(`[Kimi] 第一步第 ${retryCount} 次重试，原因: ${msg}`);
                },
              ],
            },
          });
          firstData = JSON.parse(firstResponse.body);
          break; // 成功跳出循环
        } catch (e: any) {
          firstAttempts++;
          const msg = parseKimiError(e);
          const isOverloaded = msg.toLowerCase().includes('overloaded');

          if (firstAttempts >= maxFirstAttempts || !shouldRetryKimi(e)) {
            return { error: `Kimi API 错误(第一步): ${msg}` };
          }

          // 过载时通知用户
          if (isOverloaded) {
            event.sender.send('kimi-analysis-chunk', { 
              content: `⏳ 服务繁忙，正在自动重试（第 ${firstAttempts} 次）...`,
              sessionId,
            });
          }

          const delay = getRetryDelay(e, firstAttempts);
          await new Promise(r => setTimeout(r, delay));
        }
      }

      const firstChoice = firstData?.choices?.[0];

      if (firstChoice?.finish_reason === 'tool_calls' && firstChoice?.message?.tool_calls?.length > 0) {
        const requestId = Date.now().toString() + Math.random().toString(36).slice(2);

        event.sender.send('kimi-tool-request', {
          requestId,
          sessionId,
          toolCalls: firstChoice.message.tool_calls,
        });

        const toolResults = await new Promise<any[]>((resolve, reject) => {
          pendingToolRequests.set(requestId, { resolve, reject });
          setTimeout(() => {
            if (pendingToolRequests.has(requestId)) {
              pendingToolRequests.delete(requestId);
              reject(new Error('工具调用超时'));
            }
          }, 30000);
        });

        const newMessages = [
          ...messages,
          firstChoice.message,
          ...toolResults,
        ];

        // ===== 第二步：流式调用，支持过载降级 =====
        const runStreamStep = (): Promise<{ content?: string; error?: string }> => {
          return new Promise((resolve) => {
            const stream = got.stream.post('https://api.moonshot.cn/v1/chat/completions', {
              headers: {
                Authorization: `Bearer ${trimmedKey}`,
                Accept: 'text/event-stream',
              },
              json: {
                model: 'kimi-k2.6',
                messages: newMessages,
                temperature: 1,
                stream: true,
              },
              timeout: { 
                request: 300000,
                connect: 10000,
              },
              retry: {
                limit: 2,
                methods: ['POST'],
                statusCodes: [408, 413, 429, 500, 502, 503, 504, 529],
                errorCodes: ['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED'],
                calculateDelay: ({ attemptCount, error }: any) => {
                  if (!shouldRetryKimi(error)) return 0;
                  return getRetryDelay(error, attemptCount);
                },
              },
              hooks: {
                beforeRetry: [
                  (options: any, error: any, retryCount: any) => {
                    const msg = parseKimiError(error);
                    console.warn(`[Kimi] 第二步流式第 ${retryCount} 次重试，原因: ${msg}`);
                    event.sender.send('kimi-analysis-chunk', { 
                      content: `⏳ 服务繁忙，正在自动重试（第 ${retryCount} 次）...`,
                      sessionId,
                    });
                  },
                ],
              },
            });

            const destroyOnDisconnect = () => {
              console.log('[Kimi] Renderer disconnected (step 2), aborting stream');
              stream.destroy();
            };
            event.sender.on('destroyed', destroyOnDisconnect);

            let buffer = '';
            let fullContent = '';
            let hasReceivedData = false;

            stream.on('data', (chunk: Buffer) => {
              hasReceivedData = true;
              buffer += chunk.toString();
              const lines = buffer.split('\n');
              buffer = lines.pop() || '';

              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const dataStr = trimmed.slice(5).trim();
                if (dataStr === '[DONE]') continue;
                try {
                  const data = JSON.parse(dataStr);
                  const delta = data.choices?.[0]?.delta;
                  if (delta?.content) {
                    fullContent += delta.content;
                    event.sender.send('kimi-analysis-chunk', { content: fullContent, sessionId });
                  }
                } catch {
                  // 忽略
                }
              }
            });

            stream.on('end', () => {
              event.sender.off('destroyed', destroyOnDisconnect);
              if (!hasReceivedData && !fullContent) {
                resolve({ error: 'Kimi API 错误: 第二步服务端未返回数据' });
                return;
              }
              resolve({ content: fullContent });
            });

            stream.on('error', (e: any) => {
              event.sender.off('destroyed', destroyOnDisconnect);
              const msg = parseKimiError(e);
              
              // 关键修复：超时/断流但已有数据时，返回已有内容
              const isTimeout = e.code === 'ETIMEDOUT' || msg.includes('Timeout');
              if ((isTimeout || e.code === 'ECONNRESET') && hasReceivedData && fullContent) {
                console.warn(`[Kimi] 第二步流中断（${e.code || 'timeout'}），返回已生成的 ${fullContent.length} 字`);
                resolve({ content: fullContent });
                return;
              }
              
              // 如果是过载错误且没有收到任何数据，标记为可降级
              const isOverloaded = msg.toLowerCase().includes('overloaded') || 
                                   e.response?.statusCode === 503 || 
                                   e.response?.statusCode === 529;
              if (isOverloaded && !hasReceivedData) {
                resolve({ error: `OVERLOADED:${msg}` });
                return;
              }
              
              resolve({ error: `Kimi API 错误(第二步): ${msg}` });
            });
          });
        };

        // 先尝试流式
        let result = await runStreamStep();

        // 如果流式因过载失败，降级为非流式
        if (result.error?.startsWith('OVERLOADED:')) {
          console.warn('[Kimi] 流式过载，降级为非流式请求');
          event.sender.send('kimi-analysis-chunk', { content: '⏳ 服务繁忙，切换至稳定模式，请稍候...', sessionId });
          
          try {
            const fallbackResponse = await got.post('https://api.moonshot.cn/v1/chat/completions', {
              headers: {
                Authorization: `Bearer ${trimmedKey}`,
                'Content-Type': 'application/json',
              },
              json: {
                model: 'kimi-k2.6',
                messages: newMessages,
                temperature: 1,
                stream: false,
              },
              timeout: { request: 120000, connect: 10000 },
              retry: {
                limit: 2,
                methods: ['POST'],
                statusCodes: [408, 413, 429, 500, 502, 503, 504, 529],
                errorCodes: ['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED'],
                calculateDelay: ({ attemptCount, error }: any) => {
                  if (!shouldRetryKimi(error)) return 0;
                  return getRetryDelay(error, attemptCount);
                },
              },
            });
            
            const fallbackData = JSON.parse(fallbackResponse.body);
            const content = fallbackData.choices?.[0]?.message?.content || '';
            result = { content };
          } catch (e: any) {
            const msg = parseKimiError(e);
            result = { error: `Kimi API 错误(第二步降级): ${msg}` };
          }
        }

        return result;
      }

      // 无需 tool_calls，直接返回文本
      const content = firstChoice?.message?.content || '';
      return { content };
    } catch (e: any) {
      const msg = parseKimiError(e);
      return { error: `Kimi API 错误: ${msg}` };
    }
  });

  ipcMain.handle('kimi-tool-response', async (_event, { requestId, results }: { requestId: string; results: any[] }) => {
    const pending = pendingToolRequests.get(requestId);
    if (pending) {
      pending.resolve(results);
      pendingToolRequests.delete(requestId);
      return { success: true };
    }
    return { success: false, error: '未找到对应的工具请求' };
  });

  // ===== 本地文件存储 IPC 处理程序 =====
  ipcMain.handle('local-storage-init', () => {
    try {
      localFileStorage.initLocalFileStorage();
      return { success: true };
    } catch (error: any) {
      console.error('[Main] Error initializing local file storage:', error);
      return { success: false, error: error.message };
    }
  });
  
  ipcMain.handle('local-storage-read', (event, { table, id }) => {
    try {
      const result = localFileStorage.readLocalData(table, id);
      return { success: true, data: result };
    } catch (error: any) {
      console.error('[Main] Error reading from local storage:', error);
      return { success: false, error: error.message };
    }
  });
  
  ipcMain.handle('local-storage-write', (event, { table, data, lastModified, id }) => {
    try {
      localFileStorage.writeLocalData(table, data, lastModified, id);
      return { success: true };
    } catch (error: any) {
      console.error('[Main] Error writing to local storage:', error);
      return { success: false, error: error.message };
    }
  });
  
  ipcMain.handle('local-storage-delete', (event, { table, id }) => {
    try {
      localFileStorage.deleteLocalData(table, id);
      return { success: true };
    } catch (error: any) {
      console.error('[Main] Error deleting from local storage:', error);
      return { success: false, error: error.message };
    }
  });
  
  ipcMain.handle('local-storage-stats', () => {
    try {
      const stats = localFileStorage.getLocalStorageStats();
      return { success: true, stats };
    } catch (error: any) {
      console.error('[Main] Error getting local storage stats:', error);
      return { success: false, error: error.message };
    }
  });
  
  ipcMain.handle('local-storage-backup', (event, { backupPath }) => {
    try {
      localFileStorage.backupLocalStorage(backupPath);
      return { success: true };
    } catch (error: any) {
      console.error('[Main] Error backing up local storage:', error);
      return { success: false, error: error.message };
    }
  });
  
  // 保留 SQLite IPC 处理程序以保持向后兼容
  ipcMain.handle('sqlite-init', () => {
    try {
      localFileStorage.initLocalFileStorage();
      return { success: true };
    } catch (error: any) {
      console.error('[Main] Error initializing storage:', error);
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('sqlite-read', async (event, { table, id }) => {
    try {
      // 用户数据（收藏/配置/训练/买卖记录…）走独立用户库；
      // 股票缓存走 stock_db；其余（notes/strategies…）仍走文件。
      if (userStore.isUserDbTable(table)) {
        const result = await userStore.readLocalData(table, id);
        return { success: true, data: result };
      }
      if (cacheStore.isDbBackedTable(table)) {
        const result = await cacheStore.readLocalData(table, id);
        return { success: true, data: result };
      }
      const result = localFileStorage.readLocalData(table, id);
      return { success: true, data: result };
    } catch (error: any) {
      console.error('[Main] Error reading from storage:', error);
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('sqlite-write', async (event, { table, data, lastModified, id }) => {
    try {
      if (userStore.isUserDbTable(table)) {
        await userStore.writeLocalData(table, data, lastModified, id);
        return { success: true };
      }
      if (cacheStore.isDbBackedTable(table)) {
        await cacheStore.writeLocalData(table, data, lastModified, id);
        return { success: true };
      }
      localFileStorage.writeLocalData(table, data, lastModified, id);
      return { success: true };
    } catch (error: any) {
      console.error('[Main] Error writing to storage:', error);
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('sqlite-delete', async (event, { table, id }) => {
    try {
      if (userStore.isUserDbTable(table)) {
        await userStore.deleteLocalData(table, id);
        return { success: true };
      }
      if (cacheStore.isDbBackedTable(table)) {
        await cacheStore.deleteLocalData(table, id);
        return { success: true };
      }
      localFileStorage.deleteLocalData(table, id);
      return { success: true };
    } catch (error: any) {
      console.error('[Main] Error deleting from storage:', error);
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('sqlite-stats', () => {
    try {
      const stats = localFileStorage.getLocalStorageStats();
      return { success: true, stats };
    } catch (error: any) {
      console.error('[Main] Error getting storage stats:', error);
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('sqlite-backup', (event, { backupPath }) => {
    try {
      localFileStorage.backupLocalStorage(backupPath);
      return { success: true };
    } catch (error: any) {
      console.error('[Main] Error backing up storage:', error);
      return { success: false, error: error.message };
    }
  });
  
  ipcMain.handle('get-local-storage-path', () => {
    try {
      const storagePath = localFileStorage.getStoragePath();
      return { success: true, path: storagePath };
    } catch (error: any) {
      console.error('[Main] Error getting storage path:', error);
      return { success: false, error: error.message };
    }
  });
  
  // ===== 股票画像：TeleAgent 文件桥接 =====
  // 桥接目录 <storage>/agent_bridge/{requests,responses,done}
  // stexplorer 写 requests/{requestId}.json（含数据快照）后立即派发 TeleAgent 任务（按需触发），
  // 另有交易时段低频 cron 兜底；TeleAgent 生成画像后写 responses/{requestId}.json
  // 并把请求移入 done/，渲染进程轮询 responses。
  const getAgentBridgeDir = () => path.join(localFileStorage.getStoragePath(), 'agent_bridge');
  const isValidBridgeId = (id: string) => typeof id === 'string' && /^[A-Za-z0-9_.-]+$/.test(id);

  // 按需触发：读取 agent_bridge/config.json 里的 jobId/cliPath/nodeDir，spawn CLI 立即派发任务。
  // 注意：
  // 1) GUI 应用 PATH 精简（不含 node），CLI 是 bash 包装脚本内部 exec node，
  //    必须把 cfg.nodeDir 拼进 PATH 并设 OPENCODE_NODE_PATH，否则静默失败；
  // 2) 调度 daemon 的 API 令牌由 TeleAgent 运行时注入到进程环境（不落盘，重启会变），
  //    因此从调度 daemon 进程的 env 动态读取 SCHEDULER_API_TOKEN / state 文件，
  //    取不到则跳过本次触发，由低频兜底巡检接管。
  const resolveSchedulerEnv = (): { token?: string; stateFile?: string } => {
    try {
      const out = execFileSync('ps', ['eww', '-ax'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      const line = out.split('\n').find((l) => l.includes('scheduler/index.cjs') && l.includes(' daemon'));
      if (!line) return {};
      const token = line.match(/SCHEDULER_API_TOKEN=([^\s]+)/)?.[1];
      const stateFile = line.match(/SCHEDULER_DAEMON_STATE_FILE=([^\s]+)/)?.[1];
      return { token, stateFile };
    } catch (e) {
      return {};
    }
  };

  let lastProfileDispatchAt = 0;
  const triggerProfileTask = () => {
    try {
      const now = Date.now();
      if (now - lastProfileDispatchAt < 5000) return; // 5秒防抖，避免连点重复派发
      const configFile = path.join(getAgentBridgeDir(), 'config.json');
      if (!fs.existsSync(configFile)) return;
      const cfg = JSON.parse(fs.readFileSync(configFile, 'utf-8'));
      if (!cfg?.jobId || !cfg?.cliPath || !fs.existsSync(cfg.cliPath)) return;
      lastProfileDispatchAt = now;
      const env = { ...process.env };
      if (cfg.nodeDir) {
        env.PATH = `${cfg.nodeDir}:${process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'}`;
        env.OPENCODE_NODE_PATH = path.dirname(cfg.nodeDir); // .../runtimes/node，内部含 bin/node
      }
      if (!env.SCHEDULER_API_TOKEN) {
        const sched = resolveSchedulerEnv();
        if (sched.token) env.SCHEDULER_API_TOKEN = sched.token;
        if (sched.stateFile && !env.SCHEDULER_DAEMON_STATE_FILE) env.SCHEDULER_DAEMON_STATE_FILE = sched.stateFile;
      }
      // CLI 输出追加到 dispatch.log 便于排查（子进程直接写文件，不经 JS 消费，规避分块解码乱码）
      let outFd: number | null = null;
      try {
        outFd = fs.openSync(path.join(getAgentBridgeDir(), 'dispatch.log'), 'a');
        fs.writeSync(outFd, `\n[${new Date().toISOString()}] dispatch ${cfg.jobId} token=${env.SCHEDULER_API_TOKEN ? 'yes' : 'no'}\n`);
      } catch (e) {
        outFd = null;
      }
      if (!env.SCHEDULER_API_TOKEN) {
        console.warn('[Main] profile task dispatch skipped: 无法获取 TeleAgent 调度令牌');
        if (outFd !== null) { try { fs.closeSync(outFd); } catch (e) { /* ignore */ } }
        return;
      }
      const child = spawn(cfg.cliPath, ['run', cfg.jobId], {
        detached: true,
        env,
        stdio: ['ignore', outFd ?? 'ignore', outFd ?? 'ignore'],
      });
      child.on('error', (e) => console.error('[Main] profile task dispatch error:', e.message));
      child.on('exit', (code, signal) => console.log(`[Main] profile task dispatch exit: code=${code} signal=${signal}`));
      child.unref();
      if (outFd !== null) {
        try { fs.closeSync(outFd); } catch (e) { /* ignore */ }
      }
      console.log('[Main] profile task dispatch triggered:', cfg.jobId);
    } catch (e: any) {
      console.error('[Main] triggerProfileTask failed:', e?.message);
    }
  };

  ipcMain.handle('stock-profile-request', async (_event, { requestId, code, secid, name, snapshot }) => {
    try {
      if (!isValidBridgeId(requestId)) {
        return { success: false, error: '非法 requestId' };
      }
      const bridgeDir = getAgentBridgeDir();
      for (const sub of ['requests', 'responses', 'done']) {
        fs.mkdirSync(path.join(bridgeDir, sub), { recursive: true });
      }
      const payload = {
        task: 'stock-profile',
        requestId,
        code,
        secid,
        name,
        requestedAt: new Date().toISOString(),
        snapshot,
      };
      fs.writeFileSync(path.join(bridgeDir, 'requests', `${requestId}.json`), JSON.stringify(payload, null, 2), 'utf-8');
      console.log('[Main] stock-profile request written:', requestId);
      triggerProfileTask();
      return { success: true, requestId, bridgeDir };
    } catch (error: any) {
      console.error('[Main] stock-profile-request error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('stock-profile-response', async (_event, { requestId }) => {
    try {
      if (!isValidBridgeId(requestId)) {
        return { status: 'error', error: '非法 requestId' };
      }
      const file = path.join(getAgentBridgeDir(), 'responses', `${requestId}.json`);
      if (!fs.existsSync(file)) {
        return { status: 'pending' };
      }
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      return { status: 'done', ...parsed };
    } catch (error: any) {
      // 响应文件可能正在写入（读到半截 JSON），按 pending 处理下轮重试
      return { status: 'pending' };
    }
  });

  ipcMain.handle('stock-profile-bridge-info', async () => {
    try {
      const bridgeDir = getAgentBridgeDir();
      const requestsDir = path.join(bridgeDir, 'requests');
      const pending = fs.existsSync(requestsDir)
        ? fs.readdirSync(requestsDir).filter((f) => f.endsWith('.json')).length
        : 0;
      return { success: true, bridgeDir, pending };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('set-local-storage-path', (event, { dirPath }) => {
    try {
      const result = localFileStorage.setCustomStoragePath(dirPath || null);
      if (result) {
        const newPath = localFileStorage.getStoragePath();
        return { success: true, path: newPath };
      }
      return { success: false, error: '设置存储路径失败' };
    } catch (error: any) {
      console.error('[Main] Error setting storage path:', error);
      return { success: false, error: error.message };
    }
  });
  
  ipcMain.handle('get-local-storage-files', () => {
    try {
      const files = localFileStorage.getLocalStorageFiles();
      return { success: true, files };
    } catch (error: any) {
      console.error('[Main] Error getting storage files:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('local-storage-export', () => {
    try {
      const data = localFileStorage.exportLocalData();
      return { success: true, data };
    } catch (error: any) {
      console.error('[Main] Error exporting local storage:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('local-storage-import', (event, { data }) => {
    try {
      const result = localFileStorage.importLocalData(data);
      return { success: result };
    } catch (error: any) {
      console.error('[Main] Error importing local storage:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('local-storage-export-to-file', async (event, { filePath }) => {
    try {
      const result = localFileStorage.exportLocalDataToZip(filePath);
      return { success: result };
    } catch (error: any) {
      console.error('[Main] Error exporting local storage to zip:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('local-storage-import-from-file', async (event, { filePath }) => {
    try {
      const result = localFileStorage.importLocalDataFromZip(filePath);
      return { success: result };
    } catch (error: any) {
      console.error('[Main] Error importing local storage from zip:', error);
      return { success: false, error: error.message };
    }
  });

  // QSList / 强势股池每日备份：统一存 stock_db（api_cache），不再一天一个 JSON 文件
  ipcMain.handle('qslist-backup-read', async (event, { date }) => {
    try {
      const result = await cacheStore.readLocalData('qslist_backup', date);
      return { success: true, data: result };
    } catch (error: any) {
      console.error('[Main] Error reading QSList backup:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('qslist-backup-write', async (event, { date, data }) => {
    try {
      const result = await cacheStore.writeLocalData('qslist_backup', data, new Date().toISOString(), date);
      return { success: result };
    } catch (error: any) {
      console.error('[Main] Error writing QSList backup:', error);
      return { success: false, error: error.message };
    }
  });

  // 用户库里的 localStorage 镜像（复盘 / 盘前笔记等同步读数据）
  ipcMain.handle('user-data-ls-read', async (event, { key }) => {
    try {
      return { success: true, data: await userStore.readLocalStorageMirror(key) };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('user-data-ls-write', async (event, { key, value }) => {
    try {
      return { success: true, data: await userStore.writeLocalStorageMirror(key, value) };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  });

  // 用户数据迁移：stock_db/api_cache 的 local: 用户 key → 独立用户库
  ipcMain.handle('user-data-migrate', async () => {
    try {
      const result = await userStore.migrateFromStockDb();
      return { success: true, data: result };
    } catch (error: any) {
      console.error('[Main] Error migrating user data:', error);
      return { success: false, error: error.message };
    }
  });

  // 缓存统一落到 stock_db 数据库（meta.db/api_cache），由常驻 python 进程读写
  ipcMain.handle('backtest-cache-read', async (event, { key }) => {
    try {
      const result = await cacheStore.readCache(key);
      return { success: true, data: result };
    } catch (error: any) {
      console.error('[Main] Error reading backtest cache:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('backtest-cache-write', async (event, { key, data }) => {
    try {
      const result = await cacheStore.writeCache(key, data);
      return { success: result };
    } catch (error: any) {
      console.error('[Main] Error writing backtest cache:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('qslist-backup-list', async () => {
    try {
      // 数据库里的 key 形如 local:backups/qslist/20261106；同时兼容尚未迁移的旧 JSON 文件
      const prefix = 'local:backups/qslist/';
      const keys = await cacheStore.listCacheKeys(prefix);
      const dbDates = keys.map((k) => k.substring(prefix.length)).filter((d) => /^\d{8}$/.test(d));
      const fileDates = localFileStorage.listQSListBackups();
      const dates = Array.from(new Set([...dbDates, ...fileDates])).sort();
      return { success: true, dates };
    } catch (error: any) {
      console.error('[Main] Error listing QSList backups:', error);
      return { success: false, error: error.message };
    }
  });
  
  ipcMain.handle('run-python-script', async (event, config) => {
    const fileName = config?.fileName;
    const params: string[] = Array.isArray(config?.params) ? config.params : [];

    // 常驻进程：tushare/akshare 这类高频、重依赖脚本只启动一次，
    // 避免训练模式「下一天」多路取数时反复 spawn 进程 + 重复 import。
    if (PERSISTENT_SCRIPTS.has(fileName)) {
      try {
        return await pythonService.run(fileName, params);
      } catch (error) {
        console.error('[Main] 常驻 python 调用失败，回退到单次 spawn:', error);
      }
    }

    return runPythonScriptOnce(fileName, params);
  });
  ipcMain.handle('app-quit', (event, config) => {
    app.quit();
  });
}

function full() {
  const mainWindowState = windowStateKeeper({ defaultWidth: 1000, defaultHeight: 600 });
  const mainWindow = createMainWindow(mainWindowState, true);
  mainWindow.webContents.on('did-frame-finish-load', () => {
    mainWindow.webContents.once('devtools-opened', () => {
      mainWindow.webContents.focus();
    });
  });
  mainWindowState.manage(mainWindow);
  app.on('web-contents-created', (e, contents) => {
    if (contents.getType() == 'webview') {
      contextMenu({
        window: contents,
        prepend: (defaultActions, parameters, browserWindow) => [
          {
            label: '添加笔记 “{selection}”',
            visible: parameters.selectionText.trim().length > 0,
            click: () => {
              mainWindow.webContents.send('add-note', { url: parameters.pageURL, text: parameters.selectionText });
            },
          },
          {
            label: '添加标的 “{selection}”',
            visible: parameters.selectionText.trim().length > 0 && parameters.selectionText.trim().length < 5,
            click: () => {
              mainWindow.webContents.send('add-stock', { text: parameters.selectionText });
            },
          },
        ],
      });
      contents.on('new-window', (e, url) => {
        e.preventDefault();
      });
    }
  });
  return mainWindow;
}

function worker() {
  const workerWindow = creatWorkerWindow(false);
  workerWindow.webContents.on('did-frame-finish-load', () => {
    workerWindow.webContents.once('devtools-opened', () => {
      workerWindow.webContents.focus();
    });
  });
  
  workerWindow.on('focus', () => {
    globalShortcut.register('F12', () => {
      if (workerWindow.webContents.isDevToolsOpened()) {
        workerWindow.webContents.closeDevTools();
      } else {
        workerWindow.webContents.openDevTools({ mode: 'undocked' });
      }
    });
  });
  workerWindow.on('blur', () => {
    globalShortcut.unregister('F12');
  });

  return workerWindow;
}

function mini() {
  const tray = createTray();
  const mb = createMenubar({ tray });
  let contextMenu = buildContextMenu({ mb });
  mb.app.commandLine.appendSwitch('disable-backgrounding-occluded-windows', 'true');

  ipcMain.handle('set-tray-content', (event, config) => {
    tray.setTitle(config);
  });
  ipcMain.handle('update-tray-context-menu-wallets', (event, config) => {
    const menus = config.map((item: any) => ({
      ...item,
      icon: generateWalletIcon(item.iconIndex),
      click: () => mb.window?.webContents.send('change-current-wallet-code', item.id),
    }));
    contextMenu = buildContextMenu({ mb });
  });
  mb.on('after-create-window', () => {
    tray.on('right-click', () => {
      mb.tray.popUpContextMenu(contextMenu);
    });
    nativeTheme.on('updated', () => {
      mb.window?.webContents.send('nativeTheme-updated', {
        darkMode: nativeTheme.shouldUseDarkColors,
      });
    });
    mb.window!.on('close', (e) => {
      if (!willQuitApp) {
        e.preventDefault();
        mb.hideWindow();
      }
    });
  });
  mb.on('ready', () => {
    mb.window?.setVisibleOnAllWorkspaces(true);
  });
  return mb;
}

init().catch(console.log);