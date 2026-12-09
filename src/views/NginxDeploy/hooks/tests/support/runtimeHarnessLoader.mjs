/**
 * 仅供测试：让 node --experimental-strip-types 能直接加载真实的 useTargetRuntime.ts。
 * - `@/api/deploy`、`@/api/agentStream`、`ant-design-vue/es/message`、`../constant`、`../utils` 指向测试桩；
 * - 无扩展名的相对导入补 `.ts`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const supportDir = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(supportDir, '../../../../../');
const stubs = new Map([
  ['@/api/deploy', 'deployApiStub.ts'],
  ['@/api/agentStream', 'agentStreamStub.ts'],
  ['ant-design-vue/es/message', 'messageStub.ts'],
]);

export async function resolve(specifier, context, nextResolve) {
  if (stubs.has(specifier)) return { url: pathToFileURL(path.join(supportDir, stubs.get(specifier))).href, shortCircuit: true };
  const parent = context.parentURL ? fileURLToPath(context.parentURL) : '';
  if (parent.includes(`${path.sep}NginxDeploy${path.sep}hooks${path.sep}`) && /^\.\.\/(constant|utils)$/.test(specifier)) {
    return { url: pathToFileURL(path.join(supportDir, 'nginxDeployStub.ts')).href, shortCircuit: true };
  }
  if (specifier.startsWith('@/')) {
    const base = path.join(srcDir, specifier.slice(2));
    const hit = ['.ts', '/index.ts'].map((ext) => base + ext).find((file) => fs.existsSync(file));
    if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
  }
  if (specifier.startsWith('.') && !path.extname(specifier) && parent) {
    const hit = `${path.resolve(path.dirname(parent), specifier)}.ts`;
    if (fs.existsSync(hit)) return { url: pathToFileURL(hit).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
