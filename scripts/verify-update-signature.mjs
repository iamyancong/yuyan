#!/usr/bin/env node
/**
 * scripts/verify-update-signature.mjs
 *
 * 使用 Node 22 原生 node:crypto (Ed25519 + BLAKE2b-512) 校验 Tauri Updater Minisign 签名，
 * 替代 `cargo run --example verify_update_signature`（避免在 CI 中触发 Debug Profile 编译浪费 10–137s）。
 *
 * 兼容 Minisign 预哈希算法 ("ED" / BLAKE2b-512) 与传统算法 ("Ed" / 纯 Ed25519)，
 * 同时强制校验公钥 Key ID、主签名以及 trusted comment 的全局签名。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Ed25519 公钥的固定 SPKI DER 头部（12 字节，OID 1.3.101.112）。 */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * 若文本未以 Minisign 明文头开头，则先做一次 Base64 解码（适配 Tauri .sig 与 pubkey 编码格式）。
 * @param {string} raw 原始配置或文件内容
 * @param {string} label 错误提示名称
 * @returns {string} 解码后的 UTF-8 Minisign 文本
 */
export function decodeMinisignEnvelope(raw, label) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error(`${label}为空`);
  }
  if (trimmed.startsWith('untrusted comment:')) {
    return trimmed;
  }
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
  if (!decoded.startsWith('untrusted comment:')) {
    throw new Error(`${label}格式无效：缺少 untrusted comment 头`);
  }
  return decoded;
}

/**
 * 解析 Minisign 公钥文本，提取 8 字节 Key ID 与 Node crypto KeyObject。
 * @param {string} rawPublicKey tauri.conf.json 中的 pubkey 字符串或原始 .pub 文本
 * @returns {{ keyId: Buffer; publicKey: crypto.KeyObject; rawKey: Buffer }}
 */
export function parseMinisignPublicKey(rawPublicKey) {
  const text = decodeMinisignEnvelope(rawPublicKey, 'Updater 公钥');
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) {
    throw new Error('Updater 公钥缺少主体数据行');
  }
  const keyBytes = Buffer.from(lines[1], 'base64');
  if (keyBytes.length !== 42) {
    throw new Error(`Updater 公钥字节长度无效: ${keyBytes.length}（预期 42）`);
  }
  const algorithm = keyBytes.subarray(0, 2).toString('ascii');
  if (algorithm !== 'Ed') {
    throw new Error(`不支持的 Updater 公钥算法标识: ${algorithm}`);
  }
  const keyId = keyBytes.subarray(2, 10);
  const rawKey = keyBytes.subarray(10, 42);
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
    format: 'der',
    type: 'spki',
  });
  return { keyId, publicKey, rawKey };
}

/**
 * 解析 Minisign 签名文件文本（支持 Tauri 生成的 Base64 封装 .sig）。
 * @param {string} rawSignature .sig 文件原始内容
 * @returns {{ algorithm: 'Ed' | 'ED'; keyId: Buffer; signature: Buffer; trustedComment: string; globalSignature: Buffer }}
 */
export function parseMinisignSignature(rawSignature) {
  const text = decodeMinisignEnvelope(rawSignature, 'Updater 签名');
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\r$/, '')).filter((line) => line.length > 0);
  if (lines.length < 4) {
    throw new Error(`Updater 签名行数不足: ${lines.length}（预期 4 行）`);
  }
  const sigBytes = Buffer.from(lines[1].trim(), 'base64');
  if (sigBytes.length !== 74) {
    throw new Error(`Updater 签名字节长度无效: ${sigBytes.length}（预期 74）`);
  }
  const algorithm = sigBytes.subarray(0, 2).toString('ascii');
  if (algorithm !== 'Ed' && algorithm !== 'ED') {
    throw new Error(`不支持的 Minisign 签名算法标识: ${algorithm}`);
  }
  if (!lines[2].startsWith('trusted comment:')) {
    throw new Error('Updater 签名缺少 trusted comment 行');
  }
  const trustedComment = lines[2].replace(/^trusted comment:\s?/, '');
  const globalSignature = Buffer.from(lines[3].trim(), 'base64');
  if (globalSignature.length !== 64) {
    throw new Error(`Updater 全局签名字节长度无效: ${globalSignature.length}（预期 64）`);
  }

  return {
    algorithm,
    keyId: sigBytes.subarray(2, 10),
    signature: sigBytes.subarray(10, 74),
    trustedComment,
    globalSignature,
  };
}

/**
 * 流式计算文件的 BLAKE2b-512 摘要，避免大安装包占用过多内存。
 * @param {string} filePath 产物路径
 * @returns {Promise<Buffer>}
 */
function hashFileBlake2b512(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('blake2b512');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest()));
  });
}

/**
 * 从 src-tauri/tauri.conf.json 读取内置 Updater 公钥。
 * @param {string} [tauriConfigPath]
 * @returns {string}
 */
export function readConfiguredPublicKey(
  tauriConfigPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src-tauri/tauri.conf.json'),
) {
  const config = JSON.parse(fs.readFileSync(tauriConfigPath, 'utf8'));
  const pubkey = config?.plugins?.updater?.pubkey;
  if (typeof pubkey !== 'string' || !pubkey.trim()) {
    throw new Error(`Tauri 配置缺少 plugins.updater.pubkey: ${tauriConfigPath}`);
  }
  return pubkey.trim();
}

/**
 * 使用配置公钥校验更新产物与 .sig 签名文件。
 * @param {{ artifactPath: string; signaturePath: string; publicKeyText?: string; tauriConfigPath?: string }} options
 * @returns {Promise<{ algorithm: string; keyIdHex: string }>}
 */
export async function verifyUpdateSignature({
  artifactPath,
  signaturePath,
  publicKeyText,
  tauriConfigPath,
}) {
  if (!artifactPath || !fs.existsSync(artifactPath)) {
    throw new Error(`更新产物不存在: ${artifactPath}`);
  }
  if (!signaturePath || !fs.existsSync(signaturePath)) {
    throw new Error(`更新签名文件不存在: ${signaturePath}`);
  }

  const configuredPubKey = publicKeyText ?? readConfiguredPublicKey(tauriConfigPath);
  const { keyId: pubKeyId, publicKey } = parseMinisignPublicKey(configuredPubKey);
  const rawSignature = fs.readFileSync(signaturePath, 'utf8');
  const parsedSig = parseMinisignSignature(rawSignature);

  if (!parsedSig.keyId.equals(pubKeyId)) {
    throw new Error(
      `Updater 公钥 Key ID 不匹配：签名为 ${parsedSig.keyId.toString('hex')}，配置公钥为 ${pubKeyId.toString('hex')}`,
    );
  }

  const payload = parsedSig.algorithm === 'ED'
    ? await hashFileBlake2b512(artifactPath)
    : fs.readFileSync(artifactPath);

  const primaryValid = crypto.verify(null, payload, publicKey, parsedSig.signature);
  if (!primaryValid) {
    throw new Error('Updater 私钥与客户端公钥不匹配或产物内容被篡改（主签名校验失败）');
  }

  const globalData = Buffer.concat([
    parsedSig.signature,
    Buffer.from(parsedSig.trustedComment, 'utf8'),
  ]);
  const globalValid = crypto.verify(null, globalData, publicKey, parsedSig.globalSignature);
  if (!globalValid) {
    throw new Error('Updater 签名 trusted comment 完整性校验失败（全局签名无效）');
  }

  return {
    algorithm: parsedSig.algorithm,
    keyIdHex: pubKeyId.toString('hex'),
  };
}

/** CLI 入口。 */
async function main() {
  const [artifactPath, signaturePath] = process.argv.slice(2);
  if (!artifactPath || !signaturePath) {
    throw new Error('用法: node scripts/verify-update-signature.mjs <artifact-path> <signature-path>');
  }
  const result = await verifyUpdateSignature({
    artifactPath: path.resolve(artifactPath),
    signaturePath: path.resolve(signaturePath),
  });
  console.log(
    `✅ Updater signature matches configured public key (alg=${result.algorithm}, keyId=${result.keyIdHex})`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`❌ [verify-update-signature] ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
