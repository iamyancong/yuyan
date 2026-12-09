#!/usr/bin/env node
/**
 * scripts/verify-packaged-mcp.mjs
 *
 * 零外部依赖的 MCP Sidecar 安装包冒烟校验脚本：
 * 通过标准 MCP stdio JSON-RPC 2.0 协议完成 initialize -> notifications/initialized -> tools/list，
 * 校验安装包内嵌的 Node 二进制与 mcp/dist/index.js 无需根 node_modules 即可在 Windows/macOS 正常启动。
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';

const SMOKE_TIMEOUT_MS = 15_000;

/** 强制清理子进程（兼顾 Windows 与 Unix）。 */
function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // 忽略已退出错误
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略已退出错误
      }
    }
  }, 1500);
  timer.unref?.();
}

/** 启动安装包内嵌 MCP Sidecar，通过原生 JSON-RPC stdio 校验初始化与工具列表。 */
async function main() {
  const [rawNodePath, rawMcpEntryPath] = process.argv.slice(2);
  if (!rawNodePath || !rawMcpEntryPath) {
    throw new Error('用法: node scripts/verify-packaged-mcp.mjs <node-path> <mcp-entry-path>');
  }

  const nodePath = path.resolve(rawNodePath);
  const mcpEntryPath = path.resolve(rawMcpEntryPath);

  const child = spawn(nodePath, [mcpEntryPath, '--client', 'generic'], {
    cwd: path.dirname(mcpEntryPath),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf = `${stderrBuf}${chunk}`.slice(-8_000);
  });

  const pending = new Map();
  const sendMessage = (payload) => {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const request = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP 请求 ${method} 超时 (${SMOKE_TIMEOUT_MS}ms)\nstderr:\n${stderrBuf}`));
    }, SMOKE_TIMEOUT_MS);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    sendMessage({ jsonrpc: '2.0', id, method, params });
  });

  const rejectAll = (error) => {
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.reject(error);
    }
  };

  child.on('error', (error) => rejectAll(new Error(`启动 MCP Sidecar 失败: ${error.message}`)));
  child.on('exit', (code, signal) => {
    if (pending.size > 0) {
      rejectAll(new Error(`MCP Sidecar 提前退出 (code=${code}, signal=${signal})\nstderr:\n${stderrBuf}`));
    }
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      rejectAll(new Error(`MCP stdout 输出了非 JSON-RPC 脏内容: ${line.slice(0, 200)}`));
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) {
        entry.reject(new Error(`MCP 返回错误 (${message.error.code}): ${message.error.message}`));
      } else {
        entry.resolve(message.result);
      }
    }
  });

  try {
    const initResult = await request(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'yuyan-packaged-mcp-smoke', version: '1.0.0' },
    });
    if (!initResult?.serverInfo?.name) {
      throw new Error('MCP initialize 响应缺少 serverInfo');
    }

    sendMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const listResult = await request(2, 'tools/list', {});
    if (!Array.isArray(listResult?.tools) || listResult.tools.length === 0) {
      throw new Error('安装包 MCP Sidecar 未返回工具列表');
    }
    console.log(
      `✅ 安装包 MCP Sidecar 冒烟通过 (${initResult.serverInfo.name})，工具数=${listResult.tools.length}`,
    );
  } finally {
    rl.close();
    child.stdin.end();
    stopChild(child);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
