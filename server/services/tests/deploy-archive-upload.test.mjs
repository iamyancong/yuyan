import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  cleanupExpiredRemoteDeployTempFiles,
  extractRemoteArchive,
  uploadDirectoryAsArchive,
  uploadFrontendArtifact,
} from '../deploy-service.mjs';
import { shellQuote, uploadFile } from '../ssh-service.mjs';
import { keepDeployLeaseAlive } from '../deploy-lease-heartbeat.mjs';

/**
 * 构造支持本地真实临时目录与可观测命令/SFTP 回调的模拟 SSH 连接。
 * @param {Object} [options={}] - 行为定制
 * @returns {Object} 连接与记录句柄
 */
function createMockConn(options = {}) {
  const execCommands = [];
  const fastPutCalls = [];
  let sftpEndCount = 0;

  const conn = {
    exec(cmd, callback) {
      execCommands.push(cmd);
      if (typeof options.onExec === 'function') {
        options.onExec(cmd, callback);
        return;
      }

      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      stream.close = () => {};
      stream.destroy = () => {};
      callback(null, stream);

      if (options.executeRealSh) {
        const child = spawn('sh', ['-c', cmd], {
          env: options.shEnv || process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout.on('data', (chunk) => stream.emit('data', chunk));
        child.stderr.on('data', (chunk) => stream.stderr.emit('data', chunk));
        child.on('close', (code) => {
          stream.emit('close', code ?? 0);
        });
        return;
      }

      queueMicrotask(() => {
        const res = typeof options.execResult === 'function'
          ? options.execResult(cmd, execCommands.length)
          : { code: 0, stdout: '', stderr: '' };
        if (res.stdout) stream.emit('data', Buffer.from(res.stdout));
        if (res.stderr) stream.stderr.emit('data', Buffer.from(res.stderr));
        stream.emit('close', res.code ?? 0);
      });
    },
    sftp(callback) {
      const sftp = {
        async fastPut(localPath, remotePath, done) {
          fastPutCalls.push({ localPath, remotePath });
          if (typeof options.onFastPut === 'function') {
            options.onFastPut(localPath, remotePath, done, sftp);
            return;
          }
          try {
            if (options.copyOnFastPut) {
              await fs.mkdir(path.dirname(remotePath), { recursive: true });
              await fs.copyFile(localPath, remotePath);
            }
            done(null);
          } catch (err) {
            done(err);
          }
        },
        end() {
          sftpEndCount += 1;
          options.onSftpEnd?.();
        },
      };
      callback(null, sftp);
    },
  };

  return {
    conn,
    execCommands,
    fastPutCalls,
    get sftpEndCount() { return sftpEndCount; },
  };
}

/**
 * 在独立子进程中执行集成测试脚本（隔离 SQLite、DEPLOY_DATA_DIR 与测试钩子）。
 * @param {string} root - 临时目录
 * @param {string} source - ESM 脚本源码
 * @returns {Object} 脚本最后一行输出的 JSON 结果
 */
function runIsolatedNodeScript(root, source) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DEPLOY_DATA_DIR: root,
      DEPLOY_DB_PATH: path.join(root, 'deploy.sqlite'),
      DEPLOY_SECRET_KEY: 'test-secret-archive-upload',
      YUYAN_ALLOW_TEST_HOOKS: '1',
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const lastLine = result.stdout.trim().split('\n').filter(Boolean).at(-1);
  return lastLine ? JSON.parse(lastLine) : null;
}

test('非 sudo 打包清单与真实 tar/sh 解压：排除软链与受保护目录、建空目录、特殊文件名、index.html 最后直传且权限/mtime 与 fastPut 一致', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-archive-e2e-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const artifactDir = path.join(tmpRoot, 'dist');
  // 故意在部署目录路径里包含空格与单引号，验证 shellQuote 安全转义
  const remoteDir = path.join(tmpRoot, "remote 'app' root");
  const localArchivePath = path.join(tmpRoot, 'local-bundle.tar.gz');

  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'empty-dir'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'nested', 'empty-sub'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, '-dash-dir'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'protected-app'), { recursive: true });
  await fs.mkdir(remoteDir, { recursive: true });
  await fs.chmod(remoteDir, 0o750);

  const regularFiles = {
    'assets/app.js': 'console.log("app");',
    'assets/space name.css': 'body { color: red; }',
    '中文文件.txt': '你好雨燕',
    'quote"and\'single.txt': 'quotes-ok',
    '-leading-dash.txt': 'single-dash',
    '--double-dash.txt': 'double-dash',
    '-dash-dir/-nested.js': 'nested-dash',
  };
  for (const [rel, content] of Object.entries(regularFiles)) {
    const abs = path.join(artifactDir, rel);
    await fs.writeFile(abs, content, 'utf8');
    // 故意赋 0755 和历史 mtime，验证远端 -m 与 chmod =rw 生效
    await fs.chmod(abs, 0o755);
    await fs.utimes(abs, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
  }

  // 根入口文件（应排除在压缩包之外，并在解压完成后最后上传）
  await fs.writeFile(path.join(artifactDir, 'index.html'), '<html>entry-v1</html>', 'utf8');
  // 受保护顶层目录与文件（应被跳过）
  await fs.writeFile(path.join(artifactDir, 'protected-app', 'sub.js'), 'do not upload', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'protected.txt'), 'do not upload', 'utf8');
  // 符号链接（文件软链 + 目录软链均应排除）
  await fs.symlink(path.join(artifactDir, 'assets/app.js'), path.join(artifactDir, 'symlink-file.js'));
  await fs.symlink(path.join(artifactDir, 'assets'), path.join(artifactDir, 'symlink-dir'));

  const inspectedArchiveEntries = [];
  const eventOrder = [];
  const logs = [];

  const mock = createMockConn({
    executeRealSh: true,
    onFastPut: async (localPath, remotePath, done) => {
      try {
        eventOrder.push(`fastPut:${remotePath}`);
        // 在压缩包被远端解压删除前，直接用本机 tar -tzf 验证包内条目
        if (remotePath.endsWith('.tar.gz')) {
          const out = execFileSync('tar', ['-tzf', localPath], { encoding: 'utf8' });
          inspectedArchiveEntries.push(
            ...out.split(/\r?\n/).filter(Boolean).map((item) => item.replace(/^\.\//, ''))
          );
        }
        await fs.mkdir(path.dirname(remotePath), { recursive: true });
        await fs.copyFile(localPath, remotePath);
        done(null);
      } catch (err) {
        done(err);
      }
    },
  });

  // 额外记录解压命令触发时序，确认 index.html 在解压之后上传
  const rawExec = mock.conn.exec.bind(mock.conn);
  mock.conn.exec = (cmd, cb) => {
    if (cmd.includes('tar --no-same-owner')) {
      eventOrder.push('extract');
    }
    return rawExec(cmd, cb);
  };

  const result = await uploadDirectoryAsArchive(mock.conn, artifactDir, remoteDir, {
    useSudo: false,
    archivePath: localArchivePath,
    releaseName: '20261209170000',
    protectedSubDirs: ['protected-app', 'protected.txt'],
    deferRootFileNames: ['index.html'],
    log: (level, message, stage) => logs.push({ level, message, stage }),
  });

  // 1. 返回统计校验
  assert.equal(result.fileCount, Object.keys(regularFiles).length + 1);
  assert.ok(result.totalBytes > 0);
  assert.ok(result.archiveBytes > 0);

  // 2. tar -tzf 包内容校验
  assert.deepEqual(
    [...inspectedArchiveEntries].sort(),
    Object.keys(regularFiles).sort(),
    '压缩包条目必须与常规普通文件集合严格一致（不含 index.html、软链、受保护项）'
  );
  assert.ok(!inspectedArchiveEntries.includes('index.html'), 'index.html 不应进入压缩包');
  assert.ok(!inspectedArchiveEntries.some((e) => e.includes('symlink')), '符号链接必须排除');
  assert.ok(!inspectedArchiveEntries.some((e) => e.includes('protected')), '受保护顶层项必须排除');

  // 3. 顺序校验：index.html 必须最后直传至最终路径
  const extractPos = eventOrder.indexOf('extract');
  const indexUploadPos = eventOrder.indexOf(`fastPut:${path.posix.join(remoteDir, 'index.html')}`);
  assert.ok(extractPos >= 0 && indexUploadPos > extractPos, `index.html 必须在解压完成后上传，实际顺序：${eventOrder.join(' -> ')}`);

  // 4. 远端命令安全与格式校验
  const extractCmd = mock.execCommands.find((cmd) => cmd.includes('tar --no-same-owner'));
  assert.ok(extractCmd, '必须执行远端解压命令');
  assert.ok(!/\bsudo\b/.test(extractCmd), '非 sudo 路径严禁包含 sudo');
  assert.ok(extractCmd.includes('--no-same-owner'), '应包含 --no-same-owner');
  assert.ok(extractCmd.includes('--no-overwrite-dir'), '应包含 --no-overwrite-dir');
  assert.ok(extractCmd.includes(' -m '), '应包含 -m');
  assert.ok(extractCmd.includes('xargs -0 mkdir -p --'), '应包含 xargs -0 mkdir -p --');
  assert.ok(extractCmd.includes('xargs -0 chmod =rw --'), '应包含 xargs -0 chmod =rw --');
  assert.ok(extractCmd.includes('trap cleanup EXIT HUP INT TERM'), '应包含 trap 清理');
  assert.ok(extractCmd.includes(shellQuote(remoteDir)), '部署根目录路径必须经过 shellQuote 转义');

  // 5. 真实解压结果落盘校验
  for (const [rel, expected] of Object.entries(regularFiles)) {
    const targetPath = path.join(remoteDir, rel);
    const content = await fs.readFile(targetPath, 'utf8');
    assert.equal(content, expected, `文件内容不匹配：${rel}`);
    const st = await fs.lstat(targetPath);
    assert.equal(st.mode & 0o111, 0, `文件不应保留可执行位（受 chmod =rw 与 umask 约束）：${rel}`);
    assert.ok(st.mtime.getUTCFullYear() >= 2025, `文件 mtime 不应被还原为 2020 年（-m）：${rel}`);
  }
  assert.equal(await fs.readFile(path.join(remoteDir, 'index.html'), 'utf8'), '<html>entry-v1</html>');
  assert.equal((await fs.stat(path.join(remoteDir, 'empty-dir'))).isDirectory(), true, '顶层空目录必须被创建');
  assert.equal((await fs.stat(path.join(remoteDir, 'nested', 'empty-sub'))).isDirectory(), true, '嵌套空目录必须被创建');
  assert.equal((await fs.stat(remoteDir)).mode & 0o777, 0o750, '--no-overwrite-dir 必须保留部署根目录原有权限');
  assert.equal(await fs.lstat(path.join(remoteDir, 'symlink-file.js')).catch(() => null), null);
  assert.equal(await fs.lstat(path.join(remoteDir, 'symlink-dir')).catch(() => null), null);
  assert.equal(await fs.lstat(path.join(remoteDir, 'protected-app')).catch(() => null), null);

  // 6. 本地与远端临时文件全部清理
  assert.equal(await fs.stat(localArchivePath).catch(() => null), null, '本地临时包必须删除');
  assert.equal(await fs.stat(`${localArchivePath}.files.nul`).catch(() => null), null, '本地文件清单必须删除');
  assert.equal(await fs.stat(`${localArchivePath}.dirs.nul`).catch(() => null), null, '本地目录清单必须删除');
  for (const call of mock.fastPutCalls) {
    if (call.remotePath.startsWith('/tmp/yuyan-deploy-')) {
      assert.equal(await fs.stat(call.remotePath).catch(() => null), null, `远端临时文件必须清理：${call.remotePath}`);
    }
  }
});

test('打包清单：文件名含换行符或回车符时直接报错中止，不静默丢弃', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-archive-newline-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const dirLf = path.join(tmpRoot, 'lf');
  await fs.mkdir(dirLf, { recursive: true });
  await fs.writeFile(path.join(dirLf, 'bad\nname.txt'), 'oops', 'utf8');

  const dirCr = path.join(tmpRoot, 'cr');
  await fs.mkdir(dirCr, { recursive: true });
  await fs.writeFile(path.join(dirCr, 'bad\rname.txt'), 'oops', 'utf8');

  const dirWithNewlineFolder = path.join(tmpRoot, 'bad-folder');
  await fs.mkdir(path.join(dirWithNewlineFolder, 'dir\nname'), { recursive: true });

  const mock = createMockConn();
  await assert.rejects(
    () => uploadDirectoryAsArchive(mock.conn, dirLf, '/www/app', { useSudo: false }),
    /换行符或回车符/
  );
  await assert.rejects(
    () => uploadDirectoryAsArchive(mock.conn, dirCr, '/www/app', { useSudo: false }),
    /换行符或回车符/
  );
  await assert.rejects(
    () => uploadDirectoryAsArchive(mock.conn, dirWithNewlineFolder, '/www/app', { useSudo: false }),
    /换行符或回车符/
  );
  assert.equal(mock.fastPutCalls.length, 0, '非法文件名中止时不得触发任何上传');
  assert.equal(mock.execCommands.length, 0, '非法文件名中止时不得执行远端命令');
});

test('sudo 分支兼容性：保留原 sudo -n tar --no-same-owner 与 sudo -n cp 发布 index.html 及 tmp 清理', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-archive-sudo-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const artifactDir = path.join(tmpRoot, 'dist');
  const localArchivePath = path.join(tmpRoot, 'sudo-bundle.tar.gz');
  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(artifactDir, 'assets', 'app.js'), 'console.log("sudo");', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'index.html'), '<html>sudo</html>', 'utf8');

  const mock = createMockConn();
  const res = await uploadDirectoryAsArchive(mock.conn, artifactDir, '/var/www/app', {
    useSudo: true,
    archivePath: localArchivePath,
    releaseName: '20261209170500',
    deferRootFileNames: ['index.html'],
  });

  assert.equal(res.fileCount, 2);
  assert.ok(res.totalBytes > 0);
  assert.ok(res.archiveBytes > 0);
  assert.ok(
    mock.execCommands.some((cmd) => cmd.startsWith('sudo -n tar --no-same-owner -xzf ') && cmd.includes(shellQuote('/var/www/app'))),
    'sudo 分支必须保持原有 sudo -n tar --no-same-owner 命令'
  );
  assert.ok(
    mock.execCommands.some((cmd) => cmd.startsWith('sudo -n cp ') && cmd.includes(shellQuote('/var/www/app/index.html'))),
    'sudo 分支必须保持原有 sudo -n cp 发布 deferRoot 文件'
  );
  assert.ok(
    mock.execCommands.some((cmd) => cmd.startsWith('rm -f -- ')),
    'sudo 分支必须在 finally 清理远端临时文件'
  );
  assert.equal(await fs.stat(localArchivePath).catch(() => null), null, 'sudo 分支必须清理本地临时包');
});

test('远端 tar 不支持扩展选项时在脚本内部降级重试并记 warn 日志，非 sudo 解压失败不再二次 execSsh', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-tar-fallback-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  // 场景 A：真实 sh 执行 + 伪装精简版 tar（不支持 --no-overwrite-dir 但支持 -m -xzf），单次 execSsh 脚本内完成降级
  const fakeBin = path.join(tmpRoot, 'bin');
  const dst = path.join(tmpRoot, 'dst');
  const archive = path.join(tmpRoot, 'yuyan-deploy-fake.tar.gz');
  const fileList = path.join(tmpRoot, 'yuyan-deploy-fake-files.nul');
  await fs.mkdir(fakeBin, { recursive: true });
  await fs.mkdir(dst, { recursive: true });
  await fs.writeFile(archive, 'dummy');
  await fs.writeFile(fileList, '');
  await fs.writeFile(
    path.join(fakeBin, 'tar'),
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--no-overwrite-dir" ]; then
    echo "tar: unrecognized option '--no-overwrite-dir'" >&2
    exit 64
  fi
done
exit 0
`,
    { mode: 0o755 }
  );

  const realLogs = [];
  const mockReal = createMockConn({
    executeRealSh: true,
    shEnv: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` },
  });
  await extractRemoteArchive(mockReal.conn, archive, dst, {
    useSudo: false,
    remoteFileListPath: fileList,
    log: (level, message) => realLogs.push({ level, message }),
  });
  assert.equal(mockReal.execCommands.length, 1, '真实 sh 脚本内单次 execSsh 即可完成降级重试');
  assert.ok(realLogs.some((item) => item.level === 'warn' && item.message.includes('降级')));
  assert.equal(await fs.stat(archive).catch(() => null), null, 'trap 应删除压缩包');

  // 场景 B：非 sudo 解压失败时直接抛错（含退出码与 stderr），绝不发起第二次解压 execSsh
  let execCount = 0;
  const mockFail = createMockConn({
    execResult() {
      execCount += 1;
      return { code: 64, stdout: '', stderr: "tar: unrecognized option '--no-overwrite-dir'\n" };
    },
  });
  await assert.rejects(
    () => extractRemoteArchive(mockFail.conn, '/tmp/yuyan-deploy-1.tar.gz', '/www/app', {
      useSudo: false,
      remoteDirListPath: '/tmp/yuyan-deploy-1-dirs.nul',
      remoteFileListPath: '/tmp/yuyan-deploy-1-files.nul',
    }),
    /解压发布产物执行失败，退出码 64[\s\S]*unrecognized option/
  );
  assert.equal(execCount, 1, '非 sudo 解压失败后不得再发起第二次解压 execSsh');
});

test('失败清理：远端解压失败时抛错，且远端 rm tmp 与本地临时文件删除都被执行', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-archive-fail-cleanup-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const artifactDir = path.join(tmpRoot, 'dist');
  const localArchivePath = path.join(tmpRoot, 'bundle.tar.gz');
  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(artifactDir, 'assets', 'main.js'), 'console.log(1);', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'index.html'), '<html>ok</html>', 'utf8');

  const mock = createMockConn({
    execResult(cmd) {
      if (cmd.includes('tar --no-same-owner')) {
        return { code: 2, stdout: '', stderr: 'tar: No space left on device' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  await assert.rejects(
    () => uploadDirectoryAsArchive(mock.conn, artifactDir, '/www/app', {
      useSudo: false,
      archivePath: localArchivePath,
      releaseName: '20261209170100',
    }),
    /解压发布产物执行失败.*No space left on device/s
  );

  // 本地临时文件必须清理
  assert.equal(await fs.stat(localArchivePath).catch(() => null), null);
  assert.equal(await fs.stat(`${localArchivePath}.files.nul`).catch(() => null), null);
  assert.equal(await fs.stat(`${localArchivePath}.dirs.nul`).catch(() => null), null);

  // 远端 finally rm 命令必须清理本次全部 /tmp/yuyan-deploy-* 文件
  const rmCmd = mock.execCommands.find((cmd) => cmd.startsWith('rm -f -- '));
  assert.ok(rmCmd, 'finally 必须触发远端 rm -f 清理');
  for (const call of mock.fastPutCalls) {
    assert.ok(call.remotePath.startsWith('/tmp/yuyan-deploy-20261209170100-'));
    assert.ok(rmCmd.includes(shellQuote(call.remotePath)), `远端 rm 应包含 ${call.remotePath}`);
  }
});

test('取消与租约：uploadFile 在 fastPut 过程中 abort / 租约失效时中止传输、移除监听器无泄漏', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-upload-cancel-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));
  const localFile = path.join(tmpRoot, 'big.tar.gz');
  await fs.writeFile(localFile, 'payload', 'utf8');

  // 包装 signal 计数监听器的添加与移除，验证零泄漏
  const wrapTrackedSignal = (controller) => {
    let activeListeners = 0;
    const rawAdd = controller.signal.addEventListener.bind(controller.signal);
    const rawRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = (type, fn, opts) => {
      if (type === 'abort') activeListeners += 1;
      const wrapped = (...args) => {
        if (opts && opts.once && type === 'abort') activeListeners -= 1;
        return fn(...args);
      };
      fn.__trackedWrapper = wrapped;
      return rawAdd(type, wrapped, opts);
    };
    controller.signal.removeEventListener = (type, fn, opts) => {
      if (type === 'abort' && fn?.__trackedWrapper) {
        activeListeners = Math.max(0, activeListeners - 1);
        return rawRemove(type, fn.__trackedWrapper, opts);
      }
      return rawRemove(type, fn, opts);
    };
    return { get activeListeners() { return activeListeners; } };
  };

  // 1. 正常完成后监听器必须彻底移除
  const okController = new AbortController();
  const okTracker = wrapTrackedSignal(okController);
  const okMock = createMockConn();
  await uploadFile(okMock.conn, localFile, '/tmp/yuyan-deploy-ok.tar.gz', {
    signal: okController.signal,
    ensureDir: false,
  });
  assert.equal(okTracker.activeListeners, 0, 'uploadFile 正常完成后不得残留 abort 监听器');

  // 2. fastPut 进行中触发 abort：拒绝 AbortError(ERR_CANCELED)、调用 sftp.end()、无监听器泄漏
  const abortController = new AbortController();
  const abortTracker = wrapTrackedSignal(abortController);
  let fastPutStarted = false;
  const abortMock = createMockConn({
    onFastPut(_local, _remote, _done) {
      fastPutStarted = true;
      // 模拟长耗时上传：不立即调用 done，等待 abort 触发 sftp.end()
    },
  });
  const uploadPromise = uploadFile(abortMock.conn, localFile, '/tmp/yuyan-deploy-abort.tar.gz', {
    signal: abortController.signal,
    ensureDir: false,
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(fastPutStarted, true);
  abortController.abort();
  await assert.rejects(
    uploadPromise,
    (err) => err?.name === 'AbortError' && err?.code === 'ERR_CANCELED'
  );
  assert.equal(abortMock.sftpEndCount, 1, 'abort 时必须调用 sftp.end() 中止 fastPut');
  assert.equal(abortTracker.activeListeners, 0, 'abort 后不得残留监听器');

  // 3. uploadDirectoryAsArchive 上传过程中 abort：拒绝、中止 fastPut、finally 清理本地与远端临时文件
  const artifactDir = path.join(tmpRoot, 'dist');
  const localArchivePath = path.join(tmpRoot, 'cancel-bundle.tar.gz');
  await fs.mkdir(artifactDir, { recursive: true });
  await fs.writeFile(path.join(artifactDir, 'app.js'), 'console.log("big")', 'utf8');

  const dirAbortController = new AbortController();
  const dirAbortTracker = wrapTrackedSignal(dirAbortController);
  const dirMock = createMockConn({
    onFastPut(_local, _remote, _done) {
      queueMicrotask(() => dirAbortController.abort());
    },
  });
  await assert.rejects(
    () => uploadDirectoryAsArchive(dirMock.conn, artifactDir, '/www/app', {
      useSudo: false,
      archivePath: localArchivePath,
      releaseName: '20261209170200',
      signal: dirAbortController.signal,
    }),
    (err) => err?.name === 'AbortError' && err?.code === 'ERR_CANCELED'
  );
  assert.ok(dirMock.sftpEndCount >= 1, '取消上传必须中止 fastPut');
  assert.equal(dirAbortTracker.activeListeners, 0, '取消后不得泄漏监听器');
  assert.equal(await fs.stat(localArchivePath).catch(() => null), null, 'finally 必须删除本地临时包');
  assert.equal(await fs.stat(`${localArchivePath}.files.nul`).catch(() => null), null, 'finally 必须删除本地清单');
  assert.ok(dirMock.execCommands.some((cmd) => cmd.startsWith('rm -f -- ')), 'finally 必须清理远端临时文件');

  // 4. 租约丢失时中止 fastPut 并以 deploy_lease_lost 拒绝
  const lease = keepDeployLeaseAlive(() => ({ changes: 0 }), { expiresAt: Date.now() + 50 });
  const leaseMock = createMockConn({
    onFastPut(_local, _remote, _done) {
      setTimeout(() => {
        try { lease.assertCurrent(); } catch {}
      }, 70);
    },
  });
  try {
    await assert.rejects(
      () => lease.run(() => uploadFile(leaseMock.conn, localFile, '/tmp/yuyan-deploy-lease.tar.gz', { ensureDir: false })),
      (err) => err?.code === 'deploy_lease_lost'
    );
    assert.equal(leaseMock.sftpEndCount, 1, '租约失效时必须调用 sftp.end()');
  } finally {
    lease.stop();
  }
});

test('空产物与仅含 deferRoot 产物：不调用打包和压缩包上传，仅创建目录并照常发布 deferRoot 文件', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-archive-empty-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  // 1. 纯空产物（仅包含空目录、软链、受保护目录）
  const emptyDir = path.join(tmpRoot, 'empty-dist');
  const remoteEmptyDir = path.join(tmpRoot, 'remote-empty');
  await fs.mkdir(path.join(emptyDir, 'empty-sub', 'deep'), { recursive: true });
  await fs.mkdir(path.join(emptyDir, 'protected-sub'), { recursive: true });
  await fs.writeFile(path.join(emptyDir, 'protected-sub', 'keep.js'), 'keep', 'utf8');
  await fs.symlink(path.join(emptyDir, 'protected-sub', 'keep.js'), path.join(emptyDir, 'dangling-link.js'));

  const emptyArchivePath = path.join(tmpRoot, 'should-not-exist.tar.gz');
  let sftpOpened = false;
  const emptyMock = createMockConn({ executeRealSh: true });
  emptyMock.conn.sftp = () => {
    sftpOpened = true;
    throw new Error('空产物不应开启 SFTP 上传');
  };

  const emptyRes = await uploadDirectoryAsArchive(emptyMock.conn, emptyDir, remoteEmptyDir, {
    useSudo: false,
    archivePath: emptyArchivePath,
    protectedSubDirs: ['protected-sub'],
    deferRootFileNames: ['index.html'],
  });
  assert.deepEqual(emptyRes, { fileCount: 0, totalBytes: 0, archiveBytes: 0 });
  assert.equal(sftpOpened, false, '空产物不得调用 SFTP 上传');
  assert.equal(await fs.stat(emptyArchivePath).catch(() => null), null, '空产物不得生成本地压缩包');
  assert.ok(!emptyMock.execCommands.some((cmd) => cmd.includes('tar ')), '空产物不得调用远端 tar');
  assert.equal((await fs.stat(path.join(remoteEmptyDir, 'empty-sub', 'deep'))).isDirectory(), true, '空目录必须创建');

  // 2. 仅含 deferRoot 文件（index.html）+ 空目录：不打包不上传 tar.gz，只建目录并直传 index.html
  const onlyIndexDir = path.join(tmpRoot, 'only-index');
  const remoteOnlyIndexDir = path.join(tmpRoot, 'remote-only-index');
  await fs.mkdir(path.join(onlyIndexDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(onlyIndexDir, 'index.html'), '<html>only-index</html>', 'utf8');

  const onlyIndexArchivePath = path.join(tmpRoot, 'only-index-not-created.tar.gz');
  const onlyIndexMock = createMockConn({ executeRealSh: true, copyOnFastPut: true });
  const onlyIndexRes = await uploadDirectoryAsArchive(onlyIndexMock.conn, onlyIndexDir, remoteOnlyIndexDir, {
    useSudo: false,
    archivePath: onlyIndexArchivePath,
    deferRootFileNames: ['index.html'],
  });
  assert.equal(onlyIndexRes.fileCount, 1);
  assert.equal(onlyIndexRes.archiveBytes, 0);
  assert.equal(await fs.stat(onlyIndexArchivePath).catch(() => null), null, '无普通归档文件时不得打包');
  assert.equal(onlyIndexMock.fastPutCalls.length, 1);
  assert.equal(onlyIndexMock.fastPutCalls[0].remotePath, path.posix.join(remoteOnlyIndexDir, 'index.html'));
  assert.equal(await fs.readFile(path.join(remoteOnlyIndexDir, 'index.html'), 'utf8'), '<html>only-index</html>');
  assert.equal((await fs.stat(path.join(remoteOnlyIndexDir, 'assets'))).isDirectory(), true);
});

test('远端缺少 tar 时自动回退到原 uploadDirectory 逐文件上传并记录 warn 日志', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-tar-missing-fallback-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const artifactDir = path.join(tmpRoot, 'dist');
  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'protected-sub'), { recursive: true });
  await fs.writeFile(path.join(artifactDir, 'assets', 'app.js'), 'console.log(123);', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'index.html'), '<html>fallback</html>', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'protected-sub', 'skip.js'), 'skip', 'utf8');

  const logs = [];
  const mock = createMockConn({
    execResult(cmd) {
      if (cmd.includes('command -v tar')) {
        return { code: 1, stdout: '', stderr: 'tar: not found' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  const res = await uploadFrontendArtifact(mock.conn, artifactDir, '/www/app', {
    uploadMode: 'sftp',
    protectedSubDirs: ['protected-sub'],
    deferRootFileNames: ['index.html'],
    log: (level, message, stage) => logs.push({ level, message, stage }),
  });

  assert.equal(res.mode, 'sftpFallback');
  assert.equal(res.fileCount, 2);
  assert.equal(res.archiveBytes, 0);
  assert.equal(res.totalBytes, Buffer.byteLength('console.log(123);') + Buffer.byteLength('<html>fallback</html>'));
  assert.ok(
    logs.some((item) => item.level === 'warn' && item.message.includes('远端缺少 tar，回退逐文件上传')),
    '必须输出回退逐文件上传的 warn 日志'
  );
  assert.deepEqual(
    mock.fastPutCalls.map((c) => c.remotePath),
    ['/www/app/assets/app.js', '/www/app/index.html'],
    '逐文件回退应排除受保护目录并将 index.html 放最后上传'
  );
});

test('过期 /tmp/yuyan-deploy-* 清理：使用当前 SSH 用户与 +120 分钟过滤且绝不抛错', async () => {
  const mock = createMockConn({
    execResult() {
      return { code: 1, stdout: '', stderr: 'find warning' };
    },
  });
  await assert.doesNotReject(() => cleanupExpiredRemoteDeployTempFiles(mock.conn));
  assert.equal(mock.execCommands.length, 1);
  assert.equal(
    mock.execCommands[0],
    `find /tmp -maxdepth 1 -type f -name 'yuyan-deploy-*' -user "$(id -un)" -mmin +120 -exec rm -f {} +`
  );
});

test('端到端埋点与取消恢复：extractor → executePreparedPromotion → deployTarget 完整总览 + 上传中取消走失败前总览与暂存还原', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-metrics-e2e-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedNodeScript(root, `
    import fs from 'node:fs/promises';
    import { createReadStream } from 'node:fs';
    import path from 'node:path';
    import { execFileSync } from 'node:child_process';
    const store = await import('./server/services/deploy-store.mjs');
    const pStore = await import('./server/services/deploy-pipeline-store.mjs');
    const promotion = await import('./server/services/deploy-promotion-service.mjs');
    const service = await import('./server/services/deploy-service.mjs');
    const { __setTestHooks, __resetTestHooks } = await import('./server/services/test-hooks.mjs');
    const { runRequestContext } = await import('./server/services/request-context.mjs');

    const ctx = { accountId: 'a1', userId: 'u1', deviceId: 'd1', teamId: 'team-m', role: 'admin', client: 'desktop' };
    const tmpBase = process.env.DEPLOY_DATA_DIR;

    // 准备源端真实 tar.gz，用于测试 extractRemoteArtifactFromSource 全链路真实打包/下载/本地校验解压埋点
    const sourceDist = path.join(tmpBase, 'source-dist');
    await fs.mkdir(path.join(sourceDist, 'assets'), { recursive: true });
    await fs.writeFile(path.join(sourceDist, 'index.html'), '<html>sit-v1</html>', 'utf8');
    await fs.writeFile(path.join(sourceDist, 'assets', 'chunk.js'), 'console.log("sit");', 'utf8');
    const sourceArchive = path.join(tmpBase, 'source-packed.tar.gz');
    execFileSync('tar', ['-czf', sourceArchive, '-C', sourceDist, 'index.html', 'assets/chunk.js']);

    const executedCmds = [];
    const makeMockConn = ({ abortOnUploadController = null, missingTar = false } = {}) => ({
      exec(cmd, cb) {
        executedCmds.push(cmd);
        const handlers = {};
        const stdoutHandlers = [];
        const stream = {
          on(ev, fn) {
            if (ev === 'close') handlers.close = fn;
            if (ev === 'data') stdoutHandlers.push(fn);
            return stream;
          },
          stderr: { on() { return stream.stderr; } },
          close() {},
          destroy() {},
        };
        cb(null, stream);
        queueMicrotask(() => {
          let stdout = '';
          let code = 0;
          if (missingTar && cmd.includes('command -v tar')) {
            code = 1;
          } else if (cmd.includes('===REAL_ROOT===')) {
            stdout = [
              '===EXISTS===1',
              '===REAL_ROOT===',
              '/www/uat/portal',
              '===ENTRIES===',
              'index.html\\0assets\\0',
              '===END_ENTRIES===',
              '===MANIFEST===',
              'index.html\\nassets/chunk.js',
            ].join('\\n');
          } else if (cmd.includes('PRESENT=')) {
            stdout = 'PRESENT=2 MISSING=0\\n';
          } else if (cmd.includes('__YUYAN_LOCK_ACQUIRED__')) {
            stdout = '__YUYAN_LOCK_ACQUIRED__';
          } else if (cmd.includes('__YUYAN_ACCESS__')) {
            stdout = '__YUYAN_ACCESS__=writable';
          } else if (cmd.includes('__YUYAN_EXTERNAL_PROBE__')) {
            stdout = 'WRITABLE=0';
          } else if (cmd.includes('nginx -t')) {
            stdout = 'nginx: configuration file ok\\n';
          } else if (cmd.includes('nginx -s reload')) {
            stdout = 'reload ok\\n';
          } else if (cmd.includes('min_keep') || cmd.includes('SURVIVING')) {
            code = 1;
          }
          if (stdout) stdoutHandlers.forEach((fn) => fn(Buffer.from(stdout)));
          handlers.close?.(code);
        });
      },
      sftp(cb) {
        cb(null, {
          createWriteStream() {
            const evs = {};
            return {
              once(k, fn) { evs[k] = fn; return this; },
              on(k, fn) { evs[k] = fn; return this; },
              write() { return true; },
              end() { queueMicrotask(() => evs.close?.()); },
            };
          },
          createReadStream() {
            return createReadStream(sourceArchive);
          },
          fastPut(_local, remote, done) {
            if (abortOnUploadController && remote.endsWith('.tar.gz')) {
              queueMicrotask(() => abortOnUploadController.abort());
              return;
            }
            done(null);
          },
          end() {},
        });
      },
    });

    const result = await runRequestContext(ctx, async () => {
      const sSit = await store.createServer({ name: 'SIT', host: '10.9.0.1', port: 22, username: 'ops', authType: 'password', secret: 'p' });
      const sUat = await store.createServer({ name: 'UAT', host: '10.9.0.2', port: 22, username: 'ops', authType: 'password', secret: 'p' });
      const iSit = await store.createNginxInstance(sSit.id, { name: 'sit-ngx', instanceType: 'external', defaultDeployRoot: '/www/sit', defaultNginxConfPath: '/etc/nginx/sit.conf' });
      const iUat = await store.createNginxInstance(sUat.id, { name: 'uat-ngx', instanceType: 'external', defaultDeployRoot: '/www/uat', defaultNginxConfPath: '/etc/nginx/uat.conf' });

      const tSit = await store.createTarget({
        projectId: 91, projectName: 'metrics-app', projectPath: 'fe/metrics-app', repositoryUrl: 'https://git.local/fe/metrics-app.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal', nginxConfPath: '/etc/nginx/sit.conf', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
        enableNginxTest: true, enableNginxReload: true,
      });
      const tUat = await store.createTarget({
        projectId: 91, projectName: 'metrics-app', projectPath: 'fe/metrics-app', repositoryUrl: 'https://git.local/fe/metrics-app.git',
        defaultBranch: 'uat', envName: 'UAT', applicationKind: 'main', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal', nginxConfPath: '/etc/nginx/uat.conf', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
        uploadStrategy: 'cleanReplace', enableNginxTest: true, enableNginxReload: true,
      });

      const sitRec = await store.createRecord({
        targetId: tSit.id, projectId: 91, projectName: 'metrics-app', envName: 'SIT', branch: 'dev',
        commitSha: '1111222233334444', commitMessage: 'feat: metrics', status: 'success',
      });

      const pipeline = await pStore.createPipeline({
        name: 'SIT→UAT-metrics',
        stages: [
          { envLabel: 'SIT', serverId: sSit.id, anchorTargetId: tSit.id },
          { envLabel: 'UAT', serverId: sUat.id, anchorTargetId: tUat.id, syncMode: 'artifactSync' },
        ],
      });

      // 1. 成功全链路（不 mock extractRemoteArtifact，真实运行 extractor + executePreparedPromotion + deployTarget）
      const successLogs = [];
      __setTestHooks({
        withSsh: async (_server, task) => task(makeMockConn()),
      });
      const prepared = await promotion.preparePromotionExecution(pipeline.id, {
        sourceTargetId: tSit.id,
        toStageId: pipeline.stages[1].id,
        expectedSourceRecordId: sitRec.id,
        operator: 'tester',
      });
      const rec = await promotion.executePreparedPromotion(
        prepared,
        { operator: 'tester', cleanReplaceConfirmed: true },
        {
          stage() {},
          log(level, message, stage) { successLogs.push({ level, message, stage }); },
          result() {},
          error() {},
        }
      );

      // 2. 失败/取消路径：上传中 abort signal -> 触发失败前总览 + 暂存还原
      const cancelLogs = [];
      const cancelController = new AbortController();
      const cmdsBeforeCancel = executedCmds.length;
      __setTestHooks({
        skipBuild: true,
        prepareArtifacts: async ({ repoDir }) => {
          const distDir = path.join(repoDir, 'dist');
          await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
          await fs.writeFile(path.join(distDir, 'index.html'), '<html>v2</html>', 'utf8');
          await fs.writeFile(path.join(distDir, 'assets', 'app.js'), 'console.log(2);', 'utf8');
        },
        withSsh: async (_server, task) => task(makeMockConn({ abortOnUploadController: cancelController })),
      });

      let cancelErrorCode = '';
      try {
        await service.deployTarget(
          tUat.id,
          { branch: 'uat', operator: 'tester', signal: cancelController.signal, cleanReplaceConfirmed: true },
          {
            stage() {},
            log(level, message, stage) { cancelLogs.push({ level, message, stage }); },
            result() {},
            error() {},
          }
        );
      } catch (err) {
        cancelErrorCode = err?.code || err?.name || 'unknown';
      }

      // 3. 远端无 tar 回退逐文件上传路径也必须有上传耗时埋点与总览
      const fallbackLogs = [];
      __setTestHooks({
        skipBuild: true,
        prepareArtifacts: async ({ repoDir }) => {
          const distDir = path.join(repoDir, 'dist');
          await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
          await fs.writeFile(path.join(distDir, 'index.html'), '<html>v3-fallback</html>', 'utf8');
          await fs.writeFile(path.join(distDir, 'assets', 'app.js'), 'console.log(3);', 'utf8');
        },
        withSsh: async (_server, task) => task(makeMockConn({ missingTar: true })),
      });
      const fallbackRec = await service.deployTarget(
        tUat.id,
        { branch: 'uat', operator: 'tester', cleanReplaceConfirmed: true },
        {
          stage() {},
          log(level, message, stage) { fallbackLogs.push({ level, message, stage }); },
          result() {},
          error() {},
        }
      );

      __resetTestHooks();
      return {
        status: rec.status,
        fallbackStatus: fallbackRec.status,
        successMessages: successLogs.map((l) => l.message),
        cancelMessages: cancelLogs.map((l) => l.message),
        fallbackMessages: fallbackLogs.map((l) => l.message),
        cancelErrorCode,
        hadTempCleanupCmd: executedCmds.some((c) => c.includes("find /tmp -maxdepth 1 -type f -name 'yuyan-deploy-*'")),
        hadRestoreAfterCancel: executedCmds.slice(cmdsBeforeCancel).some((c) => c.includes('# yuyan:restore-from-staging')),
      };
    });

    console.log(JSON.stringify(result));
  `);

  assert.equal(out.status, 'success');
  assert.equal(out.fallbackStatus, 'success');
  assert.equal(out.hadTempCleanupCmd, true, '拿锁后应触发过期 /tmp/yuyan-deploy-* 清理');

  // 成功路径：所有阶段埋点 + 原有日志行 + 总览齐全
  assert.ok(out.successMessages.some((m) => m.includes('[耗时] 提取打包：')));
  assert.ok(out.successMessages.some((m) => m.includes('[耗时] 中转下载：')));
  assert.ok(out.successMessages.some((m) => m.includes('[耗时] 本地解压：')));
  assert.ok(out.successMessages.some((m) => m.includes('[耗时] 备份：')));
  assert.ok(out.successMessages.some((m) => m.includes('[耗时] 上传：') && m.includes('压缩包 ')));
  assert.ok(out.successMessages.some((m) => m.includes('产物上传完成，共 2 个文件')), '原有上传完成日志必须保留');
  assert.ok(out.successMessages.some((m) => m.includes('[耗时] Nginx 校验：')));
  assert.ok(out.successMessages.some((m) => m.includes('[耗时] Reload：')));

  const summary = out.successMessages.find((m) => m.startsWith('[耗时总览]'));
  assert.ok(summary, '成功路径必须输出 [耗时总览]');
  for (const label of ['提取打包', '中转下载', '本地解压', '备份', '上传', 'Nginx 校验', 'Reload', '合计', '全程']) {
    assert.ok(summary.includes(label), `总览缺少阶段「${label}」：${summary}`);
  }

  // 回退路径：记录缺少 tar 告警 + 上传耗时埋点 + 总览
  assert.ok(out.fallbackMessages.some((m) => m.includes('远端缺少 tar，回退逐文件上传')));
  assert.ok(out.fallbackMessages.some((m) => m.includes('[耗时] 上传：') && m.includes('2 个文件')));
  assert.ok(out.fallbackMessages.some((m) => m.startsWith('[耗时总览]')));

  // 取消/失败路径：必须输出失败前总览，并走现有暂存区还原
  assert.equal(out.cancelErrorCode, 'ERR_CANCELED');
  assert.ok(
    out.cancelMessages.some((m) => m.startsWith('[耗时总览（失败前）]')),
    `取消/失败路径必须输出失败前总览，实际日志：${out.cancelMessages.join('\n')}`
  );
  assert.equal(out.hadRestoreAfterCancel, true, '上传中取消必须继续走现有暂存区还原逻辑');
});
