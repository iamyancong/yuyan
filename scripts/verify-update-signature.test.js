import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  parseMinisignPublicKey,
  readConfiguredPublicKey,
  verifyUpdateSignature,
} from './verify-update-signature.mjs';

/**
 * 构造符合 Minisign 规范的测试密钥对与 Tauri Base64 封装公钥/签名。
 * @param {Buffer} data 待签名数据
 * @param {'ED' | 'Ed'} algorithm Minisign 算法标识
 */
function createMinisignFixture(data, algorithm = 'ED') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const rawPubKey = spki.subarray(spki.length - 32);
  const keyId = crypto.randomBytes(8);

  const pubBody = Buffer.concat([Buffer.from('Ed', 'ascii'), keyId, rawPubKey]).toString('base64');
  const pubText = `untrusted comment: minisign public key: ${keyId.toString('hex').toUpperCase()}\n${pubBody}\n`;
  const encodedPubKey = Buffer.from(pubText, 'utf8').toString('base64');

  const payload = algorithm === 'ED'
    ? crypto.createHash('blake2b512').update(data).digest()
    : data;
  const sig = crypto.sign(null, payload, privateKey);
  const trustedComment = 'timestamp:1765000000\tfile:yuyan.app.tar.gz';
  const globalSig = crypto.sign(
    null,
    Buffer.concat([sig, Buffer.from(trustedComment, 'utf8')]),
    privateKey,
  );
  const sigBody = Buffer.concat([Buffer.from(algorithm, 'ascii'), keyId, sig]).toString('base64');
  const sigText = [
    'untrusted comment: signature from tauri secret key',
    sigBody,
    `trusted comment: ${trustedComment}`,
    globalSig.toString('base64'),
  ].join('\n');
  const encodedSig = Buffer.from(`${sigText}\n`, 'utf8').toString('base64');

  return { encodedPubKey, encodedSig, keyIdHex: keyId.toString('hex') };
}

test('可正常解析仓库 src-tauri/tauri.conf.json 中的真实 Updater 公钥', () => {
  const pubkey = readConfiguredPublicKey();
  const parsed = parseMinisignPublicKey(pubkey);
  assert.equal(parsed.keyId.length, 8);
  assert.equal(parsed.rawKey.length, 32);
});

test('预哈希 Minisign (ED / BLAKE2b-512) 签名校验通过', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyan-sig-ed-prehash-'));
  try {
    const payload = Buffer.from('yuyan-tauri-updater-artifact-content-v1.3.32');
    const fixture = createMinisignFixture(payload, 'ED');
    const artifactPath = path.join(dir, 'bundle.tar.gz');
    const signaturePath = `${artifactPath}.sig`;
    fs.writeFileSync(artifactPath, payload);
    fs.writeFileSync(signaturePath, fixture.encodedSig);

    const res = await verifyUpdateSignature({
      artifactPath,
      signaturePath,
      publicKeyText: fixture.encodedPubKey,
    });
    assert.equal(res.algorithm, 'ED');
    assert.equal(res.keyIdHex, fixture.keyIdHex);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('传统 Minisign (Ed) 签名校验通过', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyan-sig-ed-legacy-'));
  try {
    const payload = Buffer.from('legacy-minisign-payload');
    const fixture = createMinisignFixture(payload, 'Ed');
    const artifactPath = path.join(dir, 'setup.exe');
    const signaturePath = `${artifactPath}.sig`;
    fs.writeFileSync(artifactPath, payload);
    fs.writeFileSync(signaturePath, fixture.encodedSig);

    const res = await verifyUpdateSignature({
      artifactPath,
      signaturePath,
      publicKeyText: fixture.encodedPubKey,
    });
    assert.equal(res.algorithm, 'Ed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('产物内容被篡改或公钥不匹配时严格拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyan-sig-tamper-'));
  try {
    const payload = Buffer.from('original-binary');
    const fixture = createMinisignFixture(payload, 'ED');
    const otherFixture = createMinisignFixture(payload, 'ED');
    const artifactPath = path.join(dir, 'bundle.tar.gz');
    const signaturePath = `${artifactPath}.sig`;
    fs.writeFileSync(artifactPath, Buffer.from('tampered-binary'));
    fs.writeFileSync(signaturePath, fixture.encodedSig);

    await assert.rejects(
      () => verifyUpdateSignature({
        artifactPath,
        signaturePath,
        publicKeyText: fixture.encodedPubKey,
      }),
      /主签名校验失败/,
    );

    fs.writeFileSync(artifactPath, payload);
    await assert.rejects(
      () => verifyUpdateSignature({
        artifactPath,
        signaturePath,
        publicKeyText: otherFixture.encodedPubKey,
      }),
      /Key ID 不匹配/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
