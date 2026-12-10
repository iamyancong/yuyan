/**
 * SSH / SFTP 操作服务
 * @description 封装独立服务器的远程命令、文件读写和目录上传
 */

import fs from 'node:fs/promises';
import { randomInt } from 'node:crypto';
import path from 'node:path';
import { Client } from 'ssh2';
import { getDeployLeaseGuard, getDeployLeaseSignal } from './deploy-lease-heartbeat.mjs';
import {
  describeSshFailure,
  formatHostKeyFingerprint,
  normalizeHostKeyFingerprint,
  toSshConnectionError,
} from './ssh-errors.mjs';

/**
 * Shell 参数安全转义
 * @param {string} value - 原始值
 * @returns {string} 转义后的 shell 参数
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * 拼接远程路径
 * @param {...string} parts - 路径片段
 * @returns {string} POSIX 路径
 */
function remoteJoin(...parts) {
  return path.posix.join(...parts.map((item) => String(item || '')));
}

/** SSH 连接生命周期钩子，由存储层注册，用于记录 / 自动更新主机指纹与回写连接状态。 */
let sshConnectionHooks = {};

/**
 * 注册 SSH 连接钩子。
 * @param {{onHostKeyFirstSeen?: Function, onHostKeyChanged?: Function, onConnectionResult?: Function}} hooks - 钩子
 */
export function setSshConnectionHooks(hooks = {}) {
  sshConnectionHooks = { ...hooks };
}

/**
 * 安全执行连接钩子，钩子异常不影响 SSH 主流程。
 * @param {string} name - 钩子名
 * @param {...*} args - 参数
 * @returns {Promise<*>} 钩子返回值
 */
async function runSshConnectionHook(name, ...args) {
  const hook = sshConnectionHooks[name];
  if (typeof hook !== 'function') return undefined;
  try {
    return await hook(...args);
  } catch {
    return undefined;
  }
}

/**
 * 创建 SSH 连接配置
 * @param {Object} server - 服务器配置
 * @param {{actualFingerprint?: string}} verifyState - 记录本次连接看到的主机指纹
 * @returns {Object} ssh2 连接配置
 */
export function createConnectConfig(server, verifyState = {}) {
  const config = {
    host: String(server.host || '').trim(),
    port: Number(server.port || 22),
    username: String(server.username || '').trim(),
    readyTimeout: 15000,
    // 发布在等待同服务器目录锁时会空闲持有连接（#61），保活避免被防火墙/NAT 断开
    keepaliveInterval: 15000,
    keepaliveCountMax: 4,
  };

  if (server.authType === 'privateKey') {
    config.privateKey = server.credential?.privateKey || '';
    if (server.credential?.passphrase) config.passphrase = server.credential.passphrase;
  } else {
    config.password = server.credential?.password || '';
    // 只开 keyboard-interactive 的服务器（PasswordAuthentication no）需要用同一密码回答提示。
    config.tryKeyboard = true;
  }

  // 只记录指纹、不拦截：主机密钥变化后只要能登录就照常执行，登录成功后自动更新指纹（#47 改判）。
  config.hostVerifier = (key) => {
    verifyState.actualFingerprint = formatHostKeyFingerprint(key);
    return true;
  };

  return config;
}

/**
 * 用保存的密码回答 keyboard-interactive 的全部提示。
 * @param {Object} server - 服务器配置
 * @returns {(name: string, instructions: string, lang: string, prompts: Array, finish: Function) => void} 事件处理器
 */
export function createKeyboardInteractiveHandler(server) {
  const password = server.credential?.password || '';
  return (_name, _instructions, _lang, prompts, finish) => {
    finish((Array.isArray(prompts) ? prompts : []).map(() => password));
  };
}

/**
 * 创建 SSH 连接
 * @param {Object} server - 服务器配置
 * @param {{persist?: boolean, createClient?: () => Client}} options - 连接选项；persist=false 时不记录指纹、不回写状态
 * @returns {Promise<Client>} SSH 客户端
 */
export function connectSsh(server, options = {}) {
  const verifyState = {};
  const persist = options.persist !== false && Boolean(server?.id);
  return new Promise((resolve, reject) => {
    const conn = options.createClient ? options.createClient() : new Client();
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(toSshConnectionError(error, server));
    };
    conn
      .on('ready', () => {
        if (settled) return;
        settled = true;
        conn.hostKeyFingerprint = verifyState.actualFingerprint || '';
        resolve(conn);
      })
      .on('error', fail)
      .on('close', () => fail(new Error('SSH 连接在登录完成前被服务器关闭')));
    if (server.authType !== 'privateKey') conn.on('keyboard-interactive', createKeyboardInteractiveHandler(server));
    try {
      conn.connect(createConnectConfig(server, verifyState));
    } catch (error) {
      fail(error);
    }
  }).then(
    async (conn) => {
      if (persist && conn.hostKeyFingerprint) {
        const storedFingerprint = normalizeHostKeyFingerprint(server.hostKeySha256);
        if (!storedFingerprint) {
          await runSshConnectionHook('onHostKeyFirstSeen', server, conn.hostKeyFingerprint);
        } else if (storedFingerprint !== conn.hostKeyFingerprint) {
          // 已登录成功：服务器重装或换了密钥，自动更新指纹并留审计，不打断当前操作。
          await runSshConnectionHook('onHostKeyChanged', server, storedFingerprint, conn.hostKeyFingerprint);
        }
        server.hostKeySha256 = conn.hostKeyFingerprint;
      }
      if (persist) {
        await runSshConnectionHook('onConnectionResult', server, { ok: true });
      }
      return conn;
    },
    async (error) => {
      if (persist) await runSshConnectionHook('onConnectionResult', server, { ok: false, error });
      throw error;
    },
  );
}

/**
 * 使用 SSH 连接执行任务
 * @param {Object} server - 服务器配置
 * @param {(conn: Client) => Promise<*>} task - 任务函数
 * @param {{persist?: boolean, createClient?: () => Client}} options - 连接选项
 * @returns {Promise<*>} 任务结果
 */
export async function withSsh(server, task, options = {}) {
  const lease = getDeployLeaseGuard();
  const leaseSignal = lease?.signal;
  const conn = await connectSsh(server, options);
  const closeOnLeaseLoss = () => {
    try {
      if (typeof conn.destroy === 'function') conn.destroy();
      else conn.end();
    } catch {}
  };
  try {
    leaseSignal?.addEventListener('abort', closeOnLeaseLoss, { once: true });
    lease?.assertCurrent();
    const result = await task(conn);
    lease?.assertCurrent();
    return result;
  } finally {
    leaseSignal?.removeEventListener('abort', closeOnLeaseLoss);
    conn.end();
  }
}

/** 连接探测输出标记。 */
const PROBE_READY_MARKER = 'yuyan-ops-ready';

/**
 * 探测服务器 SSH 登录（保存前校验与「检测连接」共用）。
 * @param {Object} server - 服务器配置（可以是尚未保存的表单）
 * @param {{useSudo?: boolean, checkLogin?: boolean, persist?: boolean, createClient?: () => Client}} options - 探测选项
 * @returns {Promise<{account: string, output: string, hostKeySha256: string, sudo: {checked: boolean, ok: boolean, message: string}}>} 探测结果
 */
export async function probeServerConnection(server, options = {}) {
  return withSsh(server, async (conn) => {
    const result = await execSsh(conn, `echo ${PROBE_READY_MARKER} && whoami`, { label: '连接测试', timeoutMs: 15_000 });
    const output = String(result.stdout || '').trim();
    const account = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && line !== PROBE_READY_MARKER).pop() || '';
    const sudo = { checked: false, ok: true, message: '' };
    if (options.useSudo) {
      sudo.checked = true;
      const sudoResult = await execSsh(conn, 'sudo -n true', { label: 'sudo 检查', allowFailure: true, timeoutMs: 10_000 });
      sudo.ok = sudoResult.code === 0;
      if (!sudo.ok) {
        sudo.message = describeSshFailure('sudo_unavailable', { serverName: server.name, host: server.host }).message;
        sudo.detail = String(sudoResult.stderr || sudoResult.stdout || '').trim().slice(0, 300);
      }
    }
    return { account, output, hostKeySha256: conn.hostKeyFingerprint || '', sudo };
  }, { persist: options.persist ?? false, createClient: options.createClient });
}

/**
 * 执行远程命令
 * @param {Client} conn - SSH 客户端
 * @param {string} command - 命令
 * @param {Object} options - 选项
 * @returns {Promise<{stdout: string, stderr: string, code: number}>} 执行结果
 */
export function execSsh(conn, command, options = {}) {
  return new Promise((resolve, reject) => {
    const lease = getDeployLeaseGuard();
    const leaseSignal = lease?.signal;
    const signal = leaseSignal && options.signal ? AbortSignal.any([leaseSignal, options.signal]) : leaseSignal || options.signal;
    /** 创建与 Web AbortSignal 语义一致的取消错误。 */
    const createAbortError = () => {
      const error = new Error(`${options.label || '远程命令'}已取消`);
      error.name = 'AbortError';
      error.code = 'ERR_CANCELED';
      return error;
    };

    if (signal?.aborted) {
      reject(leaseSignal?.reason || createAbortError());
      return;
    }

    conn.exec(command, (error, stream) => {
      if (error) {
        reject(error);
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      const timeoutMs = Math.max(0, Number(options.timeoutMs || 0));
      const maxOutputBytes = Math.max(0, Number(options.maxOutputBytes || 0));
      let outputBytes = 0;
      let timeout = null;

      /** 清理外部取消监听。 */
      const clearAbortListener = () => {
        signal?.removeEventListener('abort', handleAbort);
      };

      /** 清理远程命令定时器。 */
      const clearCommandTimeout = () => {
        if (timeout) clearTimeout(timeout);
        timeout = null;
      };

      /** 主动关闭已超时或输出过大的 SSH channel。 */
      const closeStream = () => {
        try {
          if (typeof stream.close === 'function') stream.close();
          else stream.destroy?.();
        } catch {
          stream.destroy?.();
        }
      };

      /**
       * 按远程命令退出码结束 Promise。
       * @param {number} code - 退出码
       */
      const finishWithCode = (code) => {
        if (settled) return;
        try { lease?.assertCurrent(); } catch (error) { finishWithError(error); return; }
        if (settled) return;
        settled = true;
        clearCommandTimeout();
        clearAbortListener();
        const result = { stdout, stderr, code: Number(code || 0) };
        if (result.code === 0 || options.allowFailure) {
          resolve(result);
          return;
        }
        reject(new Error(`${options.label || command} 执行失败，退出码 ${result.code}\n${stderr || stdout}`));
      };

      /**
       * 按错误结束 Promise。
       * @param {Error} streamError - SSH 流错误
       */
      const finishWithError = (streamError) => {
        if (settled) return;
        settled = true;
        clearCommandTimeout();
        clearAbortListener();
        reject(streamError);
      };

      /** 收到外部取消信号后关闭 SSH channel。 */
      function handleAbort() {
        finishWithError(leaseSignal?.reason || createAbortError());
        closeStream();
      }

      /** 收集远程输出并执行大小门禁。 */
      const appendOutput = (target, chunk) => {
        if (settled) return target;
        const text = chunk.toString();
        outputBytes += Buffer.byteLength(text);
        if (maxOutputBytes && outputBytes > maxOutputBytes) {
          finishWithError(new Error(`${options.label || '远程命令'}输出超过 ${maxOutputBytes} 字节限制`));
          closeStream();
          return target;
        }
        return target + text;
      };

      if (timeoutMs) {
        timeout = setTimeout(() => {
          finishWithError(new Error(`${options.label || '远程命令'}执行超时（${timeoutMs}ms）`));
          closeStream();
        }, timeoutMs);
      }

      signal?.addEventListener('abort', handleAbort, { once: true });
      if (signal?.aborted) {
        handleAbort();
        return;
      }

      stream
        .on('error', (error) => {
          finishWithError(error);
        })
        .on('exit', (code) => {
          setTimeout(() => finishWithCode(code), 0);
        })
        .on('close', (code) => {
          finishWithCode(code);
        })
        .on('data', (chunk) => {
          const previousLength = stdout.length;
          stdout = appendOutput(stdout, chunk);
          if (stdout.length > previousLength) options.onStdout?.(stdout.slice(previousLength));
        });

      stream.stderr.on('data', (chunk) => {
        const previousLength = stderr.length;
        stderr = appendOutput(stderr, chunk);
        if (stderr.length > previousLength) options.onStderr?.(stderr.slice(previousLength));
      });
    });
  });
}

/**
 * 流式执行远程命令并把 stdout 原样写入输出流。
 * @param {Client} conn - SSH 客户端
 * @param {string} command - 远程命令
 * @param {import('node:stream').Writable} output - 输出流
 * @param {Object} options - 选项
 * @returns {Promise<{stderr: string, code: number}>} 执行结果
 */
export function streamSshCommand(conn, command, output, options = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderr = '';
    let idleTimer = null;
    let abortTimer = null;
    let activeStream = null;
    let exitCode = null;

    /** 清理空闲超时定时器。 */
    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    /** 清理外部中断检查定时器。 */
    const clearAbortTimer = () => {
      if (abortTimer) {
        clearInterval(abortTimer);
        abortTimer = null;
      }
    };

    /** 启动外部中断检查。 */
    const startAbortTimer = () => {
      if (abortTimer || typeof options.isAborted !== 'function') return;
      abortTimer = setInterval(() => {
        if (!options.isAborted()) return;
        const error = new Error(options.abortMessage || `${options.label || command} 已取消`);
        activeStream?.destroy?.();
        output.destroy?.();
        finish(error);
      }, 1000);
    };

    /** 重置 SSH 输出空闲超时。 */
    const resetIdleTimer = () => {
      clearIdleTimer();
      const timeoutMs = Number(options.idleTimeoutMs || 0);
      if (!timeoutMs || settled) return;
      idleTimer = setTimeout(() => {
        const error = new Error(
          options.idleTimeoutMessage || `${options.label || command} 超过 ${Math.ceil(timeoutMs / 1000)} 秒没有输出，已中断`
        );
        activeStream?.destroy?.();
        output.destroy?.();
        finish(error);
      }, timeoutMs);
    };

    /**
     * 安全结束当前 Promise。
     * @param {Error|null} error - 错误对象
     * @param {{stderr: string, code: number}=} result - 成功结果
     */
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearIdleTimer();
      clearAbortTimer();
      output.off?.('error', onOutputError);
      if (error) {
        reject(error);
        return;
      }
      resolve(result);
    };

    /** 输出流错误处理。 */
    const onOutputError = (error) => {
      activeStream?.destroy?.();
      finish(error);
    };

    /**
     * 根据远程退出码结束流式命令。
     * @param {number} code - 退出码
     */
    const finishWithCode = (code) => {
      const result = { stderr, code: Number(code || 0) };
      if (result.code === 0 || options.allowFailure) {
        finish(null, result);
        return;
      }
      finish(new Error(`${options.label || command} 执行失败，退出码 ${result.code}\n${stderr}`));
    };

    output.on?.('error', onOutputError);
    conn.exec(command, (error, stream) => {
      if (error) {
        finish(error);
        return;
      }
      activeStream = stream;
      resetIdleTimer();
      startAbortTimer();

      stream.pipe(output, { end: false });

      if (options.onStdout) {
        stream.on('data', (chunk) => {
          options.onStdout?.(chunk);
          resetIdleTimer();
        });
      } else {
        stream.on('data', () => {
          resetIdleTimer();
        });
      }

      stream
        .on('exit', (code) => {
          exitCode = code;
        })
        .on('close', (code) => {
          stream.resume(); // 确保因背压被 pause 的流在关闭时能完全排空并发出所有剩余数据
          finishWithCode(exitCode ?? code);
        });

      stream.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        stderr += text;
        resetIdleTimer();
        options.onStderr?.(text);
      });
    });
  });
}

/**
 * 获取 SFTP 实例
 * @param {Client} conn - SSH 客户端
 * @returns {Promise<Object>} SFTP 实例
 */
export function getSftp(conn) {
  return new Promise((resolve, reject) => {
    getDeployLeaseSignal();
    conn.sftp((error, sftp) => {
      if (error) reject(error);
      else resolve(sftp);
    });
  });
}

/** 服务器根目录中不应作为独立应用候选的静态资源目录。 */
const REMOTE_STATIC_ASSET_DIRS = new Set(['assets', 'css', 'fonts', 'img', 'images', 'js', 'static', 'theme']);

/**
 * 为单次 SFTP 操作添加超时。
 * @param {Promise<*>} promise - 原始异步操作
 * @param {number} timeoutMs - 超时时间
 * @param {string} label - 操作描述
 * @returns {Promise<*>} 带超时的异步结果
 */
function withSftpTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}超时`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * 读取远程目录条目。
 * @param {Object} sftp - SFTP 实例
 * @param {string} dirPath - 目录路径
 * @param {number} timeoutMs - 超时时间
 * @returns {Promise<Object[]>} 目录条目
 */
function readRemoteDirectory(sftp, dirPath, timeoutMs) {
  return withSftpTimeout(
    new Promise((resolve, reject) => {
      sftp.readdir(dirPath, (error, entries) => {
        if (error) reject(error);
        else resolve(Array.isArray(entries) ? entries : []);
      });
    }),
    timeoutMs,
    `读取远程目录 ${dirPath}`
  );
}

/**
 * 判断远程文件是否存在且为普通文件。
 * @param {Object} sftp - SFTP 实例
 * @param {string} filePath - 文件路径
 * @param {number} timeoutMs - 超时时间
 * @returns {Promise<boolean>} 是否为普通文件
 */
async function isRemoteFile(sftp, filePath, timeoutMs) {
  try {
    const attrs = await withSftpTimeout(
      new Promise((resolve, reject) => {
        sftp.stat(filePath, (error, result) => {
          if (error) reject(error);
          else resolve(result);
        });
      }),
      timeoutMs,
      `检查远程文件 ${filePath}`
    );
    return Boolean(attrs?.isFile?.());
  } catch (error) {
    if ([2, 'ENOENT'].includes(error?.code)) return false;
    throw error;
  }
}

/**
 * 解析单次 POSIX Shell 目录扫描输出，生成与应用目录结构一致的结果。
 * @param {string} stdout - Shell 标准输出
 * @param {string} rootPath - 服务器部署根目录
 * @param {number} limit - 最多返回的目录数量
 * @returns {{rootHasIndex: boolean, directories: Array<{name: string, path: string}>, truncated: boolean}} 扫描结果
 */
function parseRemoteAppDirectoriesExecOutput(stdout, rootPath, limit) {
  let rootHasIndex = false;
  const names = [];
  const lines = String(stdout || '').split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine) continue;
    if (rawLine === 'ROOT_INDEX') {
      rootHasIndex = true;
      continue;
    }
    if (!rawLine.startsWith('DIR\t')) continue;
    const name = rawLine.slice(4).trim();
    if (!name || name.startsWith('.') || name === '.yuyan-backups') continue;
    if (REMOTE_STATIC_ASSET_DIRS.has(name.toLowerCase())) continue;
    names.push(name);
  }
  names.sort((left, right) => left.localeCompare(right, 'zh-CN'));
  const truncated = names.length > limit;
  const directories = names.slice(0, limit).map((name) => ({
    name,
    path: remoteJoin(rootPath, name),
  }));
  return { rootHasIndex, directories, truncated };
}

/**
 * 扫描部署根目录中的直属前端应用目录。
 * @description 优先使用单条只读 POSIX Shell 命令一次往返完成检测（避免 SFTP 逐目录 stat N 次往返），
 * 仅在连接不支持 exec 或命令受限时回退 SFTP 并发探测。
 * @param {Client} conn - SSH 客户端
 * @param {string} rootPath - 服务器部署根目录
 * @param {{limit?: number, timeoutMs?: number, concurrency?: number}} options - 扫描选项
 * @returns {Promise<{rootHasIndex: boolean, directories: Array<{name: string, path: string}>, truncated: boolean}>} 应用目录
 */
export async function listRemoteApplicationDirectories(conn, rootPath, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit || 200), 1), 200);
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs || 8_000), 1_000), 30_000);
  const concurrency = Math.min(Math.max(Number(options.concurrency || 8), 1), 16);

  if (typeof conn?.exec === 'function') {
    const script = [
      'root="$1";',
      '[ -d "$root" ] && [ -r "$root" ] || exit 2;',
      '[ -f "$root/index.html" ] && printf \'ROOT_INDEX\\n\';',
      'for entry in "$root"/*; do',
      '  [ -d "$entry" ] || continue;',
      '  [ -f "$entry/index.html" ] && printf \'DIR\\t%s\\n\' "${entry##*/}";',
      'done',
    ].join(' ');
    try {
      const result = await execSsh(conn, `sh -c ${shellQuote(script)} sh ${shellQuote(rootPath)}`, {
        label: `扫描远程应用目录 ${rootPath}`,
        timeoutMs,
        allowFailure: true,
      });
      if (result.code === 0) {
        return parseRemoteAppDirectoriesExecOutput(result.stdout, rootPath, limit);
      }
    } catch {
      // exec 不可用或超时时静默回退 SFTP 探测，保持兼容
    }
  }

  const sftp = await withSftpTimeout(getSftp(conn), timeoutMs, '创建 SFTP 会话');
  const [rootHasIndex, entries] = await Promise.all([
    isRemoteFile(sftp, remoteJoin(rootPath, 'index.html'), timeoutMs),
    readRemoteDirectory(sftp, rootPath, timeoutMs),
  ]);
  const candidates = entries
    .filter((entry) => {
      const name = String(entry?.filename || '').trim();
      if (!name || name.startsWith('.') || name === '.yuyan-backups') return false;
      if (REMOTE_STATIC_ASSET_DIRS.has(name.toLowerCase())) return false;
      return Boolean(entry?.attrs?.isDirectory?.());
    })
    .sort((left, right) => String(left.filename).localeCompare(String(right.filename), 'zh-CN'));
  const directories = [];
  let truncated = false;

  for (let index = 0; index < candidates.length && !truncated; index += concurrency) {
    const chunk = candidates.slice(index, index + concurrency);
    const matches = await Promise.all(
      chunk.map(async (entry) => {
        const name = String(entry.filename);
        const appPath = remoteJoin(rootPath, name);
        return (await isRemoteFile(sftp, remoteJoin(appPath, 'index.html'), timeoutMs)) ? { name, path: appPath } : null;
      })
    );
    for (const match of matches.filter(Boolean)) {
      if (directories.length >= limit) {
        truncated = true;
        break;
      }
      directories.push(match);
    }
  }

  return { rootHasIndex, directories, truncated };
}

/**
 * 读取远程文本文件
 * @param {Client} conn - SSH 客户端
 * @param {Object} server - 服务器配置
 * @param {string} filePath - 文件路径
 * @returns {Promise<string>} 文件内容
 */
export async function readRemoteText(conn, server, filePath) {
  const prefix = server.useSudo ? 'sudo -n ' : '';
  const result = await execSsh(conn, `${prefix}cat ${shellQuote(filePath)}`, { label: `读取 ${filePath}` });
  return result.stdout;
}

/**
 * 规范化文本换行符为 LF 以便内容比较。
 * @param {string} text - 输入文本
 * @returns {string} 统一 LF 后的文本
 */
function normalizeLineEndings(text) {
  return String(text || '').replace(/\r\n/g, '\n');
}

/**
 * 构建按保留数量清理远程文件的 Shell 命令。
 * @param {Object} options - 清理选项
 * @param {string} options.dir - 目标目录
 * @param {string} options.prefix - 字面量文件名前缀
 * @param {number} [options.keep=10] - 保留数量（默认 10）
 * @param {boolean} [options.useSudo=false] - 是否使用 sudo
 * @param {boolean} [options.timestampSuffixOnly=false] - 只清理平台的 14 位旧时间戳和 23 位新编号备份
 * @returns {string} 远程执行的 shell 命令
 */
export function buildPruneByCountCommand({ dir, prefix, keep = 10, useSudo = false, timestampSuffixOnly = false }) {
  const parsedKeep = Number(keep);
  const keepCount = Number.isInteger(parsedKeep) && parsedKeep >= 1 ? parsedKeep : 10;
  const suffixGuard = timestampSuffixOnly
    ? 'suffix="${name#"$prefix"}"; case "$suffix" in (*[!0-9]*|"") continue;; esac; case "${#suffix}" in (14|23) ;; (*) continue;; esac;'
    : '';
  const script = [
    'if [ -d "$1" ]; then',
    'dir="$1"; prefix="$2"; keep="$3";',
    '[ "$keep" -gt 0 ] 2>/dev/null || keep=10;',
    'old_files=$(export LC_ALL=C; ls -1A "$dir" 2>/dev/null | while IFS= read -r name || [ -n "$name" ]; do',
    'case "$name" in ("$prefix"*)',
    `${suffixGuard}`,
    'if [ -f "$dir/$name" ] && [ ! -L "$dir/$name" ]; then printf \'%s\\n\' "$name"; fi;;',
    'esac; done | sort -r | tail -n "+$((keep + 1))");',
    'if [ -n "$old_files" ]; then printf \'%s\\n\' "$old_files" | while IFS= read -r file || [ -n "$file" ]; do',
    '[ -n "$file" ] && rm -f "$dir/$file"; done; fi;',
    'fi',
  ].join(' ');
  const sudoPrefix = useSudo ? 'sudo -n ' : '';
  return `${sudoPrefix}sh -c ${shellQuote(script)} sh ${shellQuote(dir)} ${shellQuote(prefix)} ${shellQuote(keepCount)}`;
}

/**
 * 清理远程指定目录中符合前缀且超出保留数量的普通文件。
 * @param {Client} conn - SSH 客户端
 * @param {Object} options - 选项（参数同 buildPruneByCountCommand）
 * @returns {Promise<Object>} 执行结果
 */
export async function pruneRemoteByCount(conn, options) {
  const command = buildPruneByCountCommand(options);
  return execSsh(conn, command, {
    label: `清理 ${options.dir} 中 ${options.prefix}* 备份文件`,
    allowFailure: true,
  });
}

/**
 * 解析 Nginx 配置文件备份保留数量。
 * @param {number|string} [customKeep] - 自定义保留数量
 * @returns {number} 保留数量（默认 10）
 */
export function resolveNginxConfigBackupKeep(customKeep) {
  if (customKeep !== undefined && customKeep !== null) {
    const parsedCustom = Number(customKeep);
    if (Number.isInteger(parsedCustom) && parsedCustom >= 1) return parsedCustom;
  }
  const envRaw = Number(process.env.NGINX_CONFIG_BACKUP_KEEP);
  if (Number.isInteger(envRaw) && envRaw >= 1) return envRaw;
  return 10;
}

/**
 * 写入远程文本文件并在写入前备份
 * @param {Client} conn - SSH 客户端
 * @param {Object} server - 服务器配置
 * @param {string} filePath - 文件路径
 * @param {string} content - 文件内容
 * @returns {Promise<{backupPath: string, skipped: boolean, existed: boolean}>} 备份信息、是否跳过、写入前原文件是否存在
 */
export async function writeRemoteTextWithBackup(conn, server, filePath, content) {
  const useSudo = Boolean(server?.useSudo);
  const sudo = useSudo ? 'sudo -n ' : '';

  // 1. 写入前读取远程原文件并区分三种状态：0 -> 存在并读取成功；44 -> 不存在；其他非 0 -> 存在但读不到
  const probeScript = 'if [ -e "$1" ]; then cat -- "$1"; else exit 44; fi';
  const probeCmd = `${sudo}sh -c ${shellQuote(probeScript)} sh ${shellQuote(filePath)}`;
  const readResult = await execSsh(conn, probeCmd, {
    label: `检查 ${filePath}`,
    allowFailure: true,
  });

  let shouldBackup = false;
  if (readResult.code === 0) {
    if (normalizeLineEndings(readResult.stdout) === normalizeLineEndings(content)) {
      return { backupPath: '', skipped: true, existed: true };
    }
    shouldBackup = true;
  } else if (readResult.code === 44) {
    // 退出码 44：原文件不存在，不备份
    shouldBackup = false;
  } else {
    // 其他非 0 退出码：视为原文件存在但由于权限等原因读不到，不 skip，照常尝试备份
    shouldBackup = true;
  }

  // 2. 保留历史时间戳前缀，增加毫秒和随机后缀，避免短时间内连续保存覆盖备份。
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '') + String(randomInt(1_000_000)).padStart(6, '0');
  const backupCandidate = `${filePath}.bak.${timestamp}`;
  let backupPath = '';

  if (shouldBackup) {
    const backupResult = await execSsh(conn, `${sudo}cp ${shellQuote(filePath)} ${shellQuote(backupCandidate)}`, {
      label: `备份 ${filePath}`,
      allowFailure: true,
    });
    if (backupResult.code === 0) {
      backupPath = backupCandidate;
    } else {
      throw Object.assign(new Error(`无法备份原 Nginx 配置：${backupResult.stderr || backupResult.stdout || `退出码 ${backupResult.code}`}`), {
        code: 'NGINX_CONFIG_BACKUP_FAILED',
      });
    }
  }

  // 3. 写入：sftp 写 /tmp/yuyan-nginx-conf-*.tmp → (sudo -n) cp 到目标，finally 里单独 rm -f
  const tempPath = `/tmp/yuyan-nginx-conf-${timestamp}-${Math.random().toString(16).slice(2)}.tmp`;
  try {
    const sftp = await getSftp(conn);
    getDeployLeaseSignal();
    await new Promise((resolve, reject) => {
      sftp.writeFile(tempPath, content, 'utf8', (error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    try {
      await execSsh(conn, `${sudo}cp ${shellQuote(tempPath)} ${shellQuote(filePath)}`, {
        label: `写入 ${filePath}`,
      });
    } catch (error) {
      const recover = backupPath
        ? `${sudo}cp ${shellQuote(backupPath)} ${shellQuote(filePath)}`
        : `${sudo}rm -f ${shellQuote(filePath)}`;
      try {
        await execSsh(conn, recover, { label: `恢复 ${filePath}` });
      } catch (recoveryError) {
        const backupHint = backupPath ? `，原文件备份位于 ${backupPath}` : '';
        throw Object.assign(new Error(`${error.message}；文件恢复失败${backupHint}：${recoveryError.message}`, { cause: error }), {
          code: 'NGINX_CONFIG_RECOVERY_FAILED',
        });
      }
      throw error;
    }
  } finally {
    await execSsh(conn, `rm -f ${shellQuote(tempPath)}`, {
      label: `清理临时配置 ${tempPath}`,
      allowFailure: true,
    }).catch(() => {});
  }

  // 4. 写入成功后清理：每个文件只保留最近 N 份平台备份（默认 10 份）；外部命名的 .bak.xxx 不计数、不删除
  try {
    const keep = resolveNginxConfigBackupKeep();
    const pruneResult = await pruneRemoteByCount(conn, {
      dir: path.posix.dirname(filePath),
      prefix: `${path.posix.basename(filePath)}.bak.`,
      keep,
      useSudo,
      timestampSuffixOnly: true,
    });
    if (pruneResult && pruneResult.code !== 0) {
      console.warn(`[writeRemoteTextWithBackup] 清理旧备份文件告警: ${pruneResult.stderr || pruneResult.stdout || `退出码 ${pruneResult.code}`}`);
    }
  } catch (pruneError) {
    console.warn(`[writeRemoteTextWithBackup] 清理旧备份文件异常:`, pruneError);
  }

  return { backupPath, skipped: false, existed: shouldBackup };
}

/**
 * 创建远程目录
 * @param {Client} conn - SSH 客户端
 * @param {string} dirPath - 目录路径
 * @param {{ signal?: AbortSignal }} [options={}] - 选项
 * @returns {Promise<void>}
 */
export async function ensureRemoteDir(conn, dirPath, options = {}) {
  await execSsh(conn, `mkdir -p ${shellQuote(dirPath)}`, {
    label: `创建目录 ${dirPath}`,
    signal: options.signal,
  });
}

/**
 * 创建与 Web AbortSignal 语义一致的取消错误。
 * @param {string} label - 操作描述
 * @returns {Error} 带 AbortError/ERR_CANCELED 标记的错误对象
 */
function createSftpAbortError(label) {
  const error = new Error(`${label || 'SFTP 传输'}已取消`);
  error.name = 'AbortError';
  error.code = 'ERR_CANCELED';
  return error;
}

/**
 * 安全关闭 SFTP 子系统通道，避免泄漏 SSH 会话通道或阻塞中止。
 * @param {Object} sftp - SFTP 实例
 */
function closeSftpChannel(sftp) {
  try {
    if (typeof sftp?.end === 'function') sftp.end();
    else if (typeof sftp?.destroy === 'function') sftp.destroy();
  } catch {}
}

/**
 * 使用支持取消信号和部署租约守卫的方式执行 sftp.fastPut。
 * @param {Object} sftp - SFTP 实例
 * @param {string} localPath - 本地文件路径
 * @param {string} remotePath - 远程文件路径
 * @param {{ signal?: AbortSignal, label?: string, onAbort?: () => void }} [options={}] - 选项
 * @returns {Promise<void>}
 */
function runSftpFastPut(sftp, localPath, remotePath, options = {}) {
  const lease = getDeployLeaseGuard();
  const leaseSignal = lease?.signal;
  const userSignal = options?.signal || null;
  const label = options?.label || `上传文件 ${remotePath}`;

  const getAbortReason = () => {
    if (leaseSignal?.aborted) return leaseSignal.reason || createSftpAbortError(label);
    return createSftpAbortError(label);
  };

  if (leaseSignal?.aborted || userSignal?.aborted) {
    return Promise.reject(getAbortReason());
  }

  return new Promise((resolve, reject) => {
    let settled = false;

    /** 移除租约与外部取消监听，防止内存和监听器泄漏。 */
    const cleanupListeners = () => {
      leaseSignal?.removeEventListener('abort', handleAbort);
      userSignal?.removeEventListener('abort', handleAbort);
    };

    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(error);
    };

    const finishResolve = () => {
      if (settled) return;
      try {
        lease?.assertCurrent();
      } catch (error) {
        finishReject(error);
        return;
      }
      if (userSignal?.aborted) {
        finishReject(createSftpAbortError(label));
        return;
      }
      settled = true;
      cleanupListeners();
      resolve();
    };

    function handleAbort() {
      const reason = getAbortReason();
      if (typeof options?.onAbort === 'function') {
        try { options.onAbort(); } catch {}
      } else {
        closeSftpChannel(sftp);
      }
      finishReject(reason);
    }

    leaseSignal?.addEventListener('abort', handleAbort, { once: true });
    userSignal?.addEventListener('abort', handleAbort, { once: true });

    if (leaseSignal?.aborted || userSignal?.aborted) {
      handleAbort();
      return;
    }

    try {
      sftp.fastPut(localPath, remotePath, (error) => {
        if (error) {
          if (leaseSignal?.aborted || userSignal?.aborted) {
            finishReject(getAbortReason());
            return;
          }
          finishReject(error);
          return;
        }
        finishResolve();
      });
    } catch (error) {
      finishReject(error);
    }
  });
}

/**
 * 上传目录到远程服务器
 * @param {Client} conn - SSH 客户端
 * @param {string} localDir - 本地目录
 * @param {string} remoteDir - 远程目录
 * @param {(info: { localPath: string, remotePath: string, size?: number }) => void} onFile - 文件上传回调
 * @param {Object} options - 上传选项
 * @param {string[]} options.excludeTopLevelNames - 跳过上传的顶层目录或文件名
 * @param {string[]} options.deferRootFileNames - 延后上传的根目录文件名
 * @param {AbortSignal} [options.signal] - 取消信号
 * @returns {Promise<void>}
 */
export async function uploadDirectory(conn, localDir, remoteDir, onFile, options = {}) {
  const signal = options.signal || null;
  const lease = getDeployLeaseGuard();
  if (lease?.signal?.aborted) throw lease.signal.reason || createSftpAbortError('上传目录');
  if (signal?.aborted) throw createSftpAbortError('上传目录');

  const sftp = await getSftp(conn);
  let sftpClosed = false;
  const closeSftpOnce = () => {
    if (sftpClosed) return;
    sftpClosed = true;
    closeSftpChannel(sftp);
  };

  try {
    await ensureRemoteDir(conn, remoteDir, { signal });
    const excludeTopLevelNames = new Set((options.excludeTopLevelNames || []).map((name) => String(name || '').trim()).filter(Boolean));
    const deferRootFileNames = new Set((options.deferRootFileNames || []).map((name) => String(name || '').trim()).filter(Boolean));

    const walk = async (currentLocal, currentRemote) => {
      await ensureRemoteDir(conn, currentRemote, { signal });
      const sourceEntries = await fs.readdir(currentLocal, { withFileTypes: true });
      const entries = currentLocal === localDir
        ? orderUploadEntries(sourceEntries, deferRootFileNames)
        : sourceEntries;
      for (const entry of entries) {
        if (currentLocal === localDir && excludeTopLevelNames.has(entry.name)) continue;
        const localPath = path.join(currentLocal, entry.name);
        const remotePath = remoteJoin(currentRemote, entry.name);
        if (entry.isDirectory()) {
          await walk(localPath, remotePath);
          continue;
        }
        if (!entry.isFile()) continue;
        const fileStat = await fs.lstat(localPath).catch(() => null);
        await runSftpFastPut(sftp, localPath, remotePath, {
          signal,
          label: `上传文件 ${remotePath}`,
          onAbort: closeSftpOnce,
        });
        onFile?.({ localPath, remotePath, size: fileStat?.size });
      }
    };

    await walk(localDir, remoteDir);
  } finally {
    closeSftpOnce();
  }
}

/**
 * 将需要延后发布的根目录入口文件排到最后。
 * @param {import('node:fs').Dirent[]} entries - 当前目录条目
 * @param {Set<string>} deferFileNames - 需要延后的文件名
 * @returns {import('node:fs').Dirent[]} 排序后的目录条目
 */
export function orderUploadEntries(entries, deferFileNames = new Set()) {
  const deferred = [];
  const regular = [];
  entries.forEach((entry) => {
    if (entry.isFile() && deferFileNames.has(entry.name)) deferred.push(entry);
    else regular.push(entry);
  });
  return [...regular, ...deferred];
}

/**
 * 上传单个文件到远程服务器。
 * @param {Client} conn - SSH 客户端
 * @param {string} localPath - 本地文件路径
 * @param {string} remotePath - 远程文件路径
 * @param {{ signal?: AbortSignal, ensureDir?: boolean, label?: string }} [options={}] - 上传选项
 * @returns {Promise<void>}
 */
export async function uploadFile(conn, localPath, remotePath, options = {}) {
  const signal = options?.signal || null;
  const label = options?.label || `上传文件 ${remotePath}`;
  const lease = getDeployLeaseGuard();
  if (lease?.signal?.aborted) {
    throw lease.signal.reason || createSftpAbortError(label);
  }
  if (signal?.aborted) {
    throw createSftpAbortError(label);
  }

  if (options?.ensureDir !== false) {
    await ensureRemoteDir(conn, path.posix.dirname(remotePath), { signal });
  }

  const sftp = await getSftp(conn);
  let sftpClosed = false;
  const closeSftpOnce = () => {
    if (sftpClosed) return;
    sftpClosed = true;
    closeSftpChannel(sftp);
  };

  try {
    await runSftpFastPut(sftp, localPath, remotePath, {
      signal,
      label,
      onAbort: closeSftpOnce,
    });
  } finally {
    closeSftpOnce();
  }
}
