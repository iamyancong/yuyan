import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  buildCreateArtifactArchiveFromStagingCommand,
  cleanupExpiredRemoteDeployTempFiles,
  extractRemoteArchive,
  scanUploadableArtifact,
  stageArtifactForArchive,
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

  // 2. tar -tzf 包内容校验（暂存目录按顶层条目打包，归档内含子目录条目但不含根 ./ 条目）
  const inspectedFileEntries = inspectedArchiveEntries.filter((entry) => !entry.endsWith('/'));
  assert.ok(
    !inspectedArchiveEntries.some((entry) => entry === '' || entry === '.'),
    `压缩包绝不能包含根 ./ 目录条目：${inspectedArchiveEntries.join(', ')}`
  );
  assert.deepEqual(
    [...inspectedFileEntries].sort(),
    Object.keys(regularFiles).sort(),
    '压缩包文件条目必须与常规普通文件集合严格一致（不含 index.html、软链、受保护项）'
  );
  assert.ok(!inspectedFileEntries.includes('index.html'), 'index.html 不应进入压缩包');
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
  assert.equal(await fs.stat(`${localArchivePath}.stage`).catch(() => null), null, '本地暂存目录必须删除');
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

  // 本地临时文件与暂存目录必须清理
  assert.equal(await fs.stat(localArchivePath).catch(() => null), null);
  assert.equal(await fs.stat(`${localArchivePath}.stage`).catch(() => null), null);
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
  assert.equal(await fs.stat(`${localArchivePath}.stage`).catch(() => null), null, 'finally 必须删除本地暂存目录');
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

test('打包命令参数兼容性：buildCreateArtifactArchiveFromStagingCommand 仅使用 -czf 与 -C，不含任何 tar 可选参数或根条目', () => {
  const topLevelNames = [
    'assets',
    '-leading-dash.txt',
    '--double-dash.txt',
    "quote\"and'single.txt",
    'back\\slash.txt',
    ' leading-and-trailing ',
    '中文目录',
  ];
  const cmd = buildCreateArtifactArchiveFromStagingCommand(
    "/tmp/stage 'v2' dir",
    "/tmp/out archive '1'.tar.gz",
    topLevelNames
  );

  assert.ok(cmd.includes(' -czf '), `打包命令应包含 -czf：${cmd}`);
  assert.ok(cmd.includes(' -C '), `打包命令应包含 -C：${cmd}`);

  // 去掉 shellQuote 生成的单引号参数后，仅允许 tar、-czf、-C，绝不出现 -T/-X/--null/--exclude/--no-recursion/--files-from 等可选参数
  // POSIX 单引号内部反斜杠是普通字面字符，仅通过 '\'' 表示单引号
  const stripped = cmd.replace(/'(?:[^']|'\\'')*'/g, 'ARG').trim();
  const tokens = stripped.split(/\s+/).filter((token) => token !== 'ARG');
  assert.deepEqual(tokens, ['tar', '-czf', '-C'], `只允许跨平台选项 -czf/-C，实际：${tokens.join(' ')}`);
  for (const forbidden of ['-T', '-X', '--null', '--exclude', '--no-recursion', '--files-from']) {
    assert.ok(!tokens.includes(forbidden), `不得包含可选 tar 参数 ${forbidden}：${cmd}`);
  }
  assert.ok(!tokens.some((token) => token.startsWith('--')), `不得包含任何 GNU 长选项：${tokens.join(' ')}`);

  // 用真实 sh 解析该命令的 argv，确认所有特殊字符条目（含反斜杠、单双引号、首尾空白、- 开头、中文）均无损传递
  const argvProbe = cmd.replace(/^tar\b/, `node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' --`);
  const parsedArgv = JSON.parse(execFileSync('sh', ['-c', argvProbe], { encoding: 'utf8' }));
  assert.deepEqual(parsedArgv, [
    '-czf',
    "/tmp/out archive '1'.tar.gz",
    '-C',
    "/tmp/stage 'v2' dir",
    ...topLevelNames.map((name) => `./${name}`),
  ]);

  // 每个顶层条目均应带 ./ 前缀并经过 shellQuote 转义，避免 - 开头被误解析为选项
  for (const name of topLevelNames) {
    assert.ok(cmd.includes(shellQuote(`./${name}`)), `应包含转义后的顶层条目 ./${name}：${cmd}`);
  }
  assert.ok(!cmd.includes(shellQuote('.')), '绝不能打包 . 根目录');
  assert.ok(!cmd.includes(shellQuote('./')), '绝不能打包 ./ 根目录');

  // 边界校验：空列表或非法条目名必须抛错
  assert.throws(() => buildCreateArtifactArchiveFromStagingCommand('/tmp/s', '/tmp/a.tar.gz', []), /顶层条目为空/);
  assert.throws(() => buildCreateArtifactArchiveFromStagingCommand('/tmp/s', '/tmp/a.tar.gz', ['.']), /顶层条目名非法/);
  assert.throws(() => buildCreateArtifactArchiveFromStagingCommand('/tmp/s', '/tmp/a.tar.gz', ['..']), /顶层条目名非法/);
  assert.throws(() => buildCreateArtifactArchiveFromStagingCommand('/tmp/s', '/tmp/a.tar.gz', ['a/b']), /顶层条目名非法/);

  // 超过 200000 字符上限时抛出 ARCHIVE_ARGS_TOO_LARGE
  const hugeNames = Array.from({ length: 2500 }, (_, i) => `top-entry-${String(i).padStart(4, '0')}-${'x'.repeat(80)}.js`);
  assert.throws(
    () => buildCreateArtifactArchiveFromStagingCommand('/tmp/stage', '/tmp/out.tar.gz', hugeNames),
    (err) => err?.code === 'ARCHIVE_ARGS_TOO_LARGE'
  );
});

test('sftp 模式打包上传失败通用回退：本地 tar 报错与远端解压失败均回退逐文件上传，清理临时文件，回退失败不吞错，sudoTar 清晰标明失败阶段', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-tar-fallback-all-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const artifactDir = path.join(tmpRoot, 'dist');
  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'protected-sub'), { recursive: true });
  await fs.writeFile(path.join(artifactDir, 'assets', 'app.js'), 'console.log("fallback-ok");', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'index.html'), '<html>fallback-entry</html>', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'protected-sub', 'keep.js'), 'do-not-upload', 'utf8');

  // 场景 1：PATH 前置假 tar，输出 BusyBox 用法并以 1 退出 -> 回退逐文件上传
  const fakeBin = path.join(tmpRoot, 'fake-tar-bin');
  await fs.mkdir(fakeBin, { recursive: true });
  await fs.writeFile(
    path.join(fakeBin, 'tar'),
    `#!/bin/sh
echo "tar: unrecognized option: null" >&2
echo "BusyBox v1.35.0 (2022-01-17 19:57:02 CET) multi-call binary." >&2
echo "Usage: tar c|x|t [-ZzJjahmvokO] [-f TARFILE] [-C DIR] [-T FILE]" >&2
exit 1
`,
    { mode: 0o755 }
  );

  const localArchivePath1 = path.join(tmpRoot, 'local-fail.tar.gz');
  const logs1 = [];
  const mock1 = createMockConn();
  const origPath = process.env.PATH;
  let res1;
  try {
    process.env.PATH = `${fakeBin}:${origPath}`;
    res1 = await uploadFrontendArtifact(mock1.conn, artifactDir, '/www/app', {
      uploadMode: 'sftp',
      archivePath: localArchivePath1,
      releaseName: '20261210100001',
      protectedSubDirs: ['protected-sub'],
      deferRootFileNames: ['index.html'],
      log: (level, message, stage) => logs1.push({ level, message, stage }),
    });
  } finally {
    process.env.PATH = origPath;
  }

  assert.equal(res1.mode, 'sftpFallback');
  assert.equal(res1.archiveBytes, 0);
  assert.equal(res1.fileCount, 2);
  assert.equal(
    res1.totalBytes,
    Buffer.byteLength('console.log("fallback-ok");') + Buffer.byteLength('<html>fallback-entry</html>')
  );
  const warn1 = logs1.find((item) => item.level === 'warn' && item.stage === 'upload');
  assert.ok(warn1, '必须输出 stage=upload 的 warn 回退日志');
  assert.match(warn1.message, /打包上传失败，已回退逐文件上传/);
  assert.match(warn1.message, /tar: unrecognized option: null/);
  assert.match(warn1.message, /Usage: tar/);
  assert.deepEqual(
    mock1.fastPutCalls.map((c) => c.remotePath),
    ['/www/app/assets/app.js', '/www/app/index.html'],
    '回退逐文件上传必须排除受保护目录并将 index.html 放最后'
  );
  for (const tmpFile of [
    localArchivePath1,
    `${localArchivePath1}.stage`,
    `${localArchivePath1}.files.nul`,
    `${localArchivePath1}.dirs.nul`,
  ]) {
    assert.equal(await fs.stat(tmpFile).catch(() => null), null, `本地临时文件或暂存目录必须已清理：${tmpFile}`);
  }

  // 场景 2：本地打包正常、压缩包与清单已上传至远端 /tmp 后，远端解压失败 -> 清理远端临时文件后再回退逐文件上传
  const localArchivePath2 = path.join(tmpRoot, 'remote-fail.tar.gz');
  const logs2 = [];
  const timeline = [];
  const mock2 = createMockConn({
    onFastPut(localPath, remotePath, done) {
      timeline.push(`fastPut:${remotePath}`);
      done(null);
    },
    execResult(cmd) {
      if (cmd.startsWith('rm -f -- ')) {
        timeline.push(`rm:${cmd}`);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd.includes('tar --no-same-owner')) {
        timeline.push('extract-fail');
        return { code: 1, stdout: '', stderr: 'tar: invalid gzip magic\n' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  const res2 = await uploadFrontendArtifact(mock2.conn, artifactDir, '/www/app', {
    uploadMode: 'sftp',
    archivePath: localArchivePath2,
    releaseName: '20261210100002',
    protectedSubDirs: ['protected-sub'],
    deferRootFileNames: ['index.html'],
    log: (level, message, stage) => logs2.push({ level, message, stage }),
  });

  assert.equal(res2.mode, 'sftpFallback');
  assert.equal(res2.archiveBytes, 0);
  assert.equal(res2.fileCount, 2);
  const warn2 = logs2.find((item) => item.level === 'warn' && item.stage === 'upload');
  assert.ok(warn2 && warn2.message.includes('tar: invalid gzip magic'), 'warn 日志应包含远端 tar stderr');

  const tmpUploadedPaths = mock2.fastPutCalls
    .map((c) => c.remotePath)
    .filter((p) => p.startsWith('/tmp/yuyan-deploy-20261210100002-'));
  assert.equal(tmpUploadedPaths.length, 3, '应上传压缩包、文件清单、目录清单三个远端临时文件');
  const rmCmd = mock2.execCommands.find((cmd) => cmd.startsWith('rm -f -- '));
  assert.ok(rmCmd, '远端解压失败后必须执行 rm -f 清理远端临时文件');
  for (const remoteTmp of tmpUploadedPaths) {
    assert.ok(rmCmd.includes(shellQuote(remoteTmp)), `rm -f 必须覆盖远端临时文件：${remoteTmp}`);
  }
  const rmEventIdx = timeline.findIndex((item) => item.startsWith('rm:'));
  const firstFallbackPutIdx = timeline.indexOf('fastPut:/www/app/assets/app.js');
  const indexFallbackPutIdx = timeline.indexOf('fastPut:/www/app/index.html');
  assert.ok(rmEventIdx >= 0 && rmEventIdx < firstFallbackPutIdx, '远端临时文件清理必须在回退上传前完成');
  assert.ok(indexFallbackPutIdx > firstFallbackPutIdx, 'index.html 必须在回退上传中排在最后');
  assert.ok(
    !mock2.fastPutCalls.some((c) => c.remotePath.includes('protected-sub')),
    '受保护目录必须被排除'
  );
  for (const tmpFile of [
    localArchivePath2,
    `${localArchivePath2}.stage`,
    `${localArchivePath2}.files.nul`,
    `${localArchivePath2}.dirs.nul`,
  ]) {
    assert.equal(await fs.stat(tmpFile).catch(() => null), null, `本地临时文件或暂存目录必须已清理：${tmpFile}`);
  }

  // 场景 3：回退逐文件上传自身失败时，必须原样抛出回退错误（不得吞掉）
  const mockFallbackFail = createMockConn({
    onFastPut(_localPath, remotePath, done) {
      if (remotePath.startsWith('/www/app/')) {
        done(new Error('SFTP_FALLBACK_DISK_FULL'));
        return;
      }
      done(null);
    },
    execResult(cmd) {
      if (cmd.includes('tar --no-same-owner')) {
        return { code: 1, stdout: '', stderr: 'tar: broken archive' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await assert.rejects(
    () => uploadFrontendArtifact(mockFallbackFail.conn, artifactDir, '/www/app', {
      uploadMode: 'sftp',
      protectedSubDirs: ['protected-sub'],
      deferRootFileNames: ['index.html'],
    }),
    /SFTP_FALLBACK_DISK_FULL/
  );

  // 场景 4：sudoTar 模式无法逐文件回退，必须直接抛出并指明「本地打包」或「远端解压」阶段与 stderr
  try {
    process.env.PATH = `${fakeBin}:${origPath}`;
    await assert.rejects(
      () => uploadFrontendArtifact(createMockConn().conn, artifactDir, '/var/www/app', {
        uploadMode: 'sudoTar',
        protectedSubDirs: ['protected-sub'],
        deferRootFileNames: ['index.html'],
      }),
      /本地打包[\s\S]*tar: unrecognized option: null/
    );
  } finally {
    process.env.PATH = origPath;
  }

  const sudoExtractFailMock = createMockConn({
    execResult(cmd) {
      if (cmd.startsWith('sudo -n tar ')) {
        return { code: 2, stdout: '', stderr: 'tar: Cannot open: Permission denied\n' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await assert.rejects(
    () => uploadFrontendArtifact(sudoExtractFailMock.conn, artifactDir, '/var/www/app', {
      uploadMode: 'sudoTar',
      protectedSubDirs: ['protected-sub'],
      deferRootFileNames: ['index.html'],
    }),
    /远端解压[\s\S]*Permission denied/
  );
});

test('停止/取消/租约丢失错误不触发逐文件回退，必须原样抛出', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-no-fallback-stop-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const artifactDir = path.join(tmpRoot, 'dist');
  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(artifactDir, 'assets', 'app.js'), 'console.log(1);', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'index.html'), '<html>ok</html>', 'utf8');

  // 1. signal 在上传过程中 abort -> 原样抛出 AbortError / ERR_CANCELED，绝不回退
  const abortController = new AbortController();
  const abortLogs = [];
  const abortMock = createMockConn({
    onFastPut(_local, remotePath, done) {
      if (remotePath.endsWith('.tar.gz')) {
        queueMicrotask(() => abortController.abort());
        return;
      }
      done(null);
    },
  });
  await assert.rejects(
    () => uploadFrontendArtifact(abortMock.conn, artifactDir, '/www/app', {
      uploadMode: 'sftp',
      signal: abortController.signal,
      log: (level, message, stage) => abortLogs.push({ level, message, stage }),
    }),
    (err) => err?.name === 'AbortError' && err?.code === 'ERR_CANCELED'
  );
  assert.ok(!abortLogs.some((l) => l.message.includes('回退逐文件上传')), 'abort 不得触发回退日志');
  assert.ok(!abortMock.fastPutCalls.some((c) => c.remotePath.startsWith('/www/app/')), 'abort 不得触发逐文件上传');

  // 2. DeployStoppedError / DEPLOY_STOPPED -> 原样抛出，不回退
  const stoppedErr = Object.assign(new Error('用户已手动停止发布'), {
    name: 'DeployStoppedError',
    code: 'DEPLOY_STOPPED',
  });
  const stoppedLogs = [];
  const stoppedMock = createMockConn({
    onFastPut(_local, _remote, done) {
      done(stoppedErr);
    },
  });
  await assert.rejects(
    () => uploadFrontendArtifact(stoppedMock.conn, artifactDir, '/www/app', {
      uploadMode: 'sftp',
      log: (level, message, stage) => stoppedLogs.push({ level, message, stage }),
    }),
    (err) => err === stoppedErr
  );
  assert.ok(!stoppedLogs.some((l) => l.message.includes('回退逐文件上传')), 'DEPLOY_STOPPED 不得回退');

  // 3. ERR_CANCELED（即使未传 signal）-> 原样抛出，不回退
  const canceledErr = Object.assign(new Error('操作已取消'), { code: 'ERR_CANCELED' });
  const canceledLogs = [];
  const canceledMock = createMockConn({
    onFastPut(_local, _remote, done) {
      done(canceledErr);
    },
  });
  await assert.rejects(
    () => uploadFrontendArtifact(canceledMock.conn, artifactDir, '/www/app', {
      uploadMode: 'sftp',
      log: (level, message, stage) => canceledLogs.push({ level, message, stage }),
    }),
    (err) => err === canceledErr
  );
  assert.ok(!canceledLogs.some((l) => l.message.includes('回退逐文件上传')), 'ERR_CANCELED 不得回退');

  // 4. deploy_lease_lost（通过真实租约心跳失效触发）-> 原样抛出，不回退
  const lease = keepDeployLeaseAlive(() => ({ changes: 0 }), { expiresAt: Date.now() + 40 });
  const leaseLogs = [];
  const leaseMock = createMockConn({
    onFastPut(_local, remotePath, done) {
      if (remotePath.endsWith('.tar.gz')) {
        setTimeout(() => {
          try { lease.assertCurrent(); } catch {}
        }, 60);
        return;
      }
      done(null);
    },
  });
  try {
    await assert.rejects(
      () => lease.run(() => uploadFrontendArtifact(leaseMock.conn, artifactDir, '/www/app', {
        uploadMode: 'sftp',
        log: (level, message, stage) => leaseLogs.push({ level, message, stage }),
      })),
      (err) => err?.code === 'deploy_lease_lost'
    );
    assert.ok(!leaseLogs.some((l) => l.message.includes('回退逐文件上传')), 'deploy_lease_lost 不得回退');
    assert.ok(!leaseMock.fastPutCalls.some((c) => c.remotePath.startsWith('/www/app/')), 'deploy_lease_lost 不得触发逐文件上传');
  } finally {
    lease.stop();
  }
});

/**
 * 解析当前测试环境可用的 BusyBox 可执行文件路径（优先 YUYAN_TEST_BUSYBOX，其次 PATH）。
 * @returns {Promise<string>} BusyBox 绝对路径，未找到返回空字符串
 */
async function resolveTestBusyboxBin() {
  let busyboxBin = String(process.env.YUYAN_TEST_BUSYBOX || '').trim();
  if (busyboxBin) {
    const stat = await fs.stat(busyboxBin).catch(() => null);
    if (!stat?.isFile()) busyboxBin = '';
  }
  if (!busyboxBin) {
    const found = spawnSync('sh', ['-c', 'command -v busybox'], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) {
      busyboxBin = found.stdout.trim();
    }
  }
  return busyboxBin;
}

/**
 * 在临时目录中构建仅包含 BusyBox applet 软链的 bin 目录，便于前置到 PATH。
 * @param {string} rootDir - 临时根目录
 * @param {string} busyboxBin - BusyBox 可执行文件路径
 * @returns {Promise<string>} 临时 bin 目录路径
 */
async function createBusyboxBinDir(rootDir, busyboxBin) {
  const bbBinDir = path.join(rootDir, 'bb-bin');
  await fs.mkdir(bbBinDir, { recursive: true });
  for (const applet of ['tar', 'xargs', 'chmod', 'tr', 'mkdir', 'rm', 'gzip', 'gunzip']) {
    await fs.symlink(busyboxBin, path.join(bbBinDir, applet));
  }
  return bbBinDir;
}

test('含反斜杠、引号或首尾空白等特殊文件名可正常走暂存目录打包上传，换行/回车文件名仍报错中止', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-special-names-archive-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const specialFiles = {
    'assets/back\\slash.txt': 'backslash-ok',
    'quote"and\'single.txt': 'quotes-ok',
    ' leading-space.txt': 'lead-ok',
    'trailing-space.txt ': 'trail-ok',
    'dir"unsafe/sub.js': 'dir-quote-ok',
    'dir with space /nested\\item.js': 'dir-space-backslash-ok',
  };

  const runSpecialArchiveRound = async (label, binPrefix = '') => {
    const roundRoot = path.join(tmpRoot, label);
    const artifactDir = path.join(roundRoot, 'dist');
    const remoteDir = path.join(roundRoot, 'remote');
    const localArchivePath = path.join(roundRoot, 'special.tar.gz');

    await fs.mkdir(path.join(artifactDir, 'protected-sub'), { recursive: true });
    await fs.mkdir(remoteDir, { recursive: true });
    for (const [rel, content] of Object.entries(specialFiles)) {
      const abs = path.join(artifactDir, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf8');
      await fs.chmod(abs, 0o755);
    }
    await fs.writeFile(path.join(artifactDir, 'index.html'), `<html>${label}</html>`, 'utf8');
    await fs.writeFile(path.join(artifactDir, 'protected-sub', 'skip.js'), 'skip', 'utf8');

    const origPath = process.env.PATH || '';
    const runPath = binPrefix ? `${binPrefix}:${origPath}` : origPath;
    const runEnv = { ...process.env, PATH: runPath };
    const logs = [];
    const mock = createMockConn({
      executeRealSh: true,
      copyOnFastPut: true,
      shEnv: runEnv,
    });

    let res;
    try {
      process.env.PATH = runPath;
      res = await uploadFrontendArtifact(mock.conn, artifactDir, remoteDir, {
        uploadMode: 'sftp',
        archivePath: localArchivePath,
        releaseName: `202612101100${label.length}`,
        protectedSubDirs: ['protected-sub'],
        deferRootFileNames: ['index.html'],
        log: (level, message, stage) => logs.push({ level, message, stage }),
      });
    } finally {
      process.env.PATH = origPath;
    }

    assert.equal(res.mode, 'archive', `${label} 特殊文件名必须正常走打包上传而非回退，日志：${JSON.stringify(logs)}`);
    assert.equal(res.fileCount, Object.keys(specialFiles).length + 1);
    assert.ok(res.archiveBytes > 0);
    for (const [rel, expected] of Object.entries(specialFiles)) {
      const target = path.join(remoteDir, rel);
      assert.equal(await fs.readFile(target, 'utf8'), expected, `${label} 远端文件内容不匹配：${rel}`);
      assert.equal((await fs.lstat(target)).mode & 0o111, 0, `${label} 文件不应保留可执行位：${rel}`);
    }
    assert.equal(await fs.readFile(path.join(remoteDir, 'index.html'), 'utf8'), `<html>${label}</html>`);
    assert.equal(await fs.lstat(path.join(remoteDir, 'protected-sub')).catch(() => null), null);
    assert.equal(await fs.stat(`${localArchivePath}.stage`).catch(() => null), null, `${label} 暂存目录必须清理`);
    assert.equal(await fs.stat(localArchivePath).catch(() => null), null, `${label} 压缩包必须清理`);
  };

  // 1. 默认系统 tar 正常打包解压全部特殊文件名
  await runSpecialArchiveRound('system-tar');

  // 2. 若当前环境可用 BusyBox，同时验证真实 BusyBox 下特殊文件名全链路 mode === 'archive'
  const busyboxBin = await resolveTestBusyboxBin();
  if (busyboxBin) {
    const bbBinDir = await createBusyboxBinDir(path.join(tmpRoot, 'bb-special'), busyboxBin);
    await runSpecialArchiveRound('real-busybox', bbBinDir);
  }

  // 3. 换行/回车文件名仍保持原有 rejectNewlineNames 报错中止
  const newlineDir = path.join(tmpRoot, 'newline-dist');
  await fs.mkdir(newlineDir, { recursive: true });
  await fs.writeFile(path.join(newlineDir, 'bad\nfile.txt'), 'lf', 'utf8');
  await assert.rejects(
    () => uploadDirectoryAsArchive(createMockConn().conn, newlineDir, '/www/app', { useSudo: false }),
    /换行符或回车符/
  );
  const crDir = path.join(tmpRoot, 'cr-dist');
  await fs.mkdir(crDir, { recursive: true });
  await fs.writeFile(path.join(crDir, 'bad\rfile.txt'), 'cr', 'utf8');
  await assert.rejects(
    () => uploadDirectoryAsArchive(createMockConn().conn, crDir, '/www/app', { useSudo: false }),
    /换行符或回车符/
  );
});

test('stageArtifactForArchive 单测：硬链接成功、EXDEV 复制降级、0755 目录权限（含 umask 077）、深层目录、特殊文件名、排除软链/受保护目录/index.html 与旧暂存清理', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-stage-unit-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  // 1. 硬链接成功 + 排除软链、受保护目录与 index.html + 重复调用先清理旧 stagingDir
  const artifactDir = path.join(tmpRoot, 'dist');
  const stagingDir = path.join(tmpRoot, 'dist.stage');
  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'protected-sub'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, '-dash-dir'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'dir"quote'), { recursive: true });

  const expectedFiles = {
    'assets/app.js': 'console.log("link");',
    'assets/back\\slash.txt': 'bs-content',
    'quote"and\'single.txt': 'quote-content',
    '-leading-dash.txt': 'dash-content',
    '中文文件.txt': '中文内容',
    '-dash-dir/-sub.js': 'sub-dash',
    'dir"quote/nested space.css': 'body {}',
  };
  for (const [rel, content] of Object.entries(expectedFiles)) {
    const abs = path.join(artifactDir, rel);
    await fs.writeFile(abs, content, 'utf8');
    await fs.chmod(abs, 0o640);
    await fs.utimes(abs, new Date('2023-05-06T07:08:09Z'), new Date('2023-05-06T07:08:09Z'));
  }
  await fs.writeFile(path.join(artifactDir, 'index.html'), '<html>entry</html>', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'protected-sub', 'secret.js'), 'protected', 'utf8');
  await fs.symlink(path.join(artifactDir, 'assets', 'app.js'), path.join(artifactDir, 'symlink-file.js'));
  await fs.symlink(path.join(artifactDir, 'assets'), path.join(artifactDir, 'symlink-dir'));

  // 预先在 stagingDir 放入脏残留（普通文件、子目录、旧软链），验证调用前先清空
  await fs.mkdir(path.join(stagingDir, 'stale-dir'), { recursive: true });
  await fs.writeFile(path.join(stagingDir, 'stale-dir', 'old.txt'), 'old', 'utf8');
  await fs.symlink(path.join(artifactDir, 'index.html'), path.join(stagingDir, 'stale-link'));

  const scan = await scanUploadableArtifact(artifactDir, {
    excludeTopLevelNames: ['protected-sub'],
    deferRootFileNames: ['index.html'],
  });
  const linkLogs = [];
  const linkedRes = await stageArtifactForArchive(artifactDir, stagingDir, scan.archiveFiles, {
    log: (level, message, stage) => linkLogs.push({ level, message, stage }),
  });

  assert.equal(linkedRes.linked, Object.keys(expectedFiles).length);
  assert.equal(linkedRes.copied, 0);
  assert.equal(linkLogs.length, 0, '全部硬链接成功时不应输出复制降级日志');
  assert.deepEqual(
    linkedRes.topLevelNames,
    ['-dash-dir', '-leading-dash.txt', 'assets', 'dir"quote', 'quote"and\'single.txt', '中文文件.txt'].sort((a, b) => a.localeCompare(b))
  );
  assert.ok(!linkedRes.topLevelNames.includes('.'), 'topLevelNames 不得包含 .');
  assert.ok(!linkedRes.topLevelNames.includes('index.html'), 'index.html 不得进入暂存');
  assert.ok(!linkedRes.topLevelNames.includes('protected-sub'), '受保护顶层目录不得进入暂存');
  assert.ok(!linkedRes.topLevelNames.includes('symlink-file.js'), '文件软链不得进入暂存');
  assert.ok(!linkedRes.topLevelNames.includes('symlink-dir'), '目录软链不得进入暂存');
  assert.equal(await fs.lstat(path.join(stagingDir, 'stale-dir')).catch(() => null), null, '旧暂存子目录必须先清理');
  assert.equal(await fs.lstat(path.join(stagingDir, 'stale-link')).catch(() => null), null, '旧暂存软链必须先清理');
  assert.equal(await fs.lstat(path.join(stagingDir, 'index.html')).catch(() => null), null);
  assert.equal(await fs.lstat(path.join(stagingDir, 'protected-sub')).catch(() => null), null);
  assert.equal(await fs.lstat(path.join(stagingDir, 'symlink-file.js')).catch(() => null), null);
  assert.equal(await fs.lstat(path.join(stagingDir, 'symlink-dir')).catch(() => null), null);

  for (const rel of Object.keys(expectedFiles)) {
    const srcStat = await fs.lstat(path.join(artifactDir, rel));
    const destStat = await fs.lstat(path.join(stagingDir, rel));
    assert.equal(destStat.isSymbolicLink(), false, `暂存条目绝不能是软链：${rel}`);
    assert.equal(destStat.ino, srcStat.ino, `硬链接后 dest 与 src 必须共享 inode：${rel}`);
    assert.ok(destStat.nlink >= 2, `硬链接后 nlink 必须 >= 2：${rel}`);
  }

  // 即便直接向 stageArtifactForArchive 传入软链路径，也绝不在暂存区创建软链或跟随软链复制
  const directSymlinkStaging = path.join(tmpRoot, 'direct-symlink.stage');
  const directRes = await stageArtifactForArchive(artifactDir, directSymlinkStaging, [
    'assets/app.js',
    'symlink-file.js',
    'symlink-dir/app.js',
  ]);
  assert.equal(directRes.linked, 1);
  assert.deepEqual(directRes.topLevelNames, ['assets']);
  assert.equal(await fs.lstat(path.join(directSymlinkStaging, 'symlink-file.js')).catch(() => null), null);
  assert.equal(await fs.lstat(path.join(directSymlinkStaging, 'symlink-dir')).catch(() => null), null);

  // 2. 注入 linkFile 抛 EXDEV -> 降级 copyFile（内容、mode、mtime 一致，copied 计数与日志正确）
  const copyStagingDir = path.join(tmpRoot, 'copy.stage');
  const copyLogs = [];
  const copyRes = await stageArtifactForArchive(artifactDir, copyStagingDir, scan.archiveFiles, {
    linkFile: async () => {
      const err = new Error('cross-device link not permitted');
      err.code = 'EXDEV';
      throw err;
    },
    log: (level, message, stage) => copyLogs.push({ level, message, stage }),
  });

  assert.equal(copyRes.linked, 0);
  assert.equal(copyRes.copied, Object.keys(expectedFiles).length);
  assert.ok(
    copyLogs.some((item) => item.level === 'info' && item.message.includes(`暂存区无法硬链接（跨文件系统等），${copyRes.copied} 个文件已复制`)),
    `copied > 0 时应记录复制日志，实际：${JSON.stringify(copyLogs)}`
  );
  for (const [rel, expected] of Object.entries(expectedFiles)) {
    const srcStat = await fs.lstat(path.join(artifactDir, rel));
    const destPath = path.join(copyStagingDir, rel);
    const destStat = await fs.lstat(destPath);
    assert.equal(await fs.readFile(destPath, 'utf8'), expected);
    assert.notEqual(destStat.ino, srcStat.ino, `复制降级后应为独立 inode：${rel}`);
    assert.equal(destStat.mode & 0o777, srcStat.mode & 0o777, `复制降级应保留文件权限 mode：${rel}`);
    assert.ok(Math.abs(destStat.mtimeMs - srcStat.mtimeMs) < 1000, `复制降级应还原 mtime：${rel}`);
  }

  // 3. 临时将 process.umask 设为 0o077 + ≥20 层深层目录与长路径 -> 所有暂存目录权限均必须为 0o755
  const deepArtifactDir = path.join(tmpRoot, 'deep-dist');
  const deepStagingDir = path.join(tmpRoot, 'deep.stage');
  const deepSegments = Array.from({ length: 22 }, (_, i) => `level-${String(i + 1).padStart(2, '0')}-segment`);
  const deepRelPath = `${deepSegments.join('/')}/very-long-artifact-asset-name-for-depth-verification.js`;
  await fs.mkdir(path.dirname(path.join(deepArtifactDir, deepRelPath)), { recursive: true });
  await fs.writeFile(path.join(deepArtifactDir, deepRelPath), 'export const deep = true;', 'utf8');

  const prevUmask = process.umask(0o077);
  try {
    const deepRes = await stageArtifactForArchive(deepArtifactDir, deepStagingDir, [deepRelPath]);
    assert.equal(deepRes.linked, 1);
    assert.deepEqual(deepRes.topLevelNames, [deepSegments[0]]);

    assert.equal((await fs.stat(deepStagingDir)).mode & 0o777, 0o755, '暂存根目录在 umask 077 下仍必须为 0755');
    let cur = deepStagingDir;
    for (const seg of deepSegments) {
      cur = path.join(cur, seg);
      assert.equal((await fs.stat(cur)).mode & 0o777, 0o755, `深层目录 ${seg} 在 umask 077 下必须为 0755`);
    }
    assert.equal(await fs.readFile(path.join(deepStagingDir, deepRelPath), 'utf8'), 'export const deep = true;');
  } finally {
    process.umask(prevUmask);
  }
});

test('stageArtifactForArchive 异常边界：abort 信号抛停止错误、源文件 ENOENT 直接抛中文错误', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-stage-errors-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const artifactDir = path.join(tmpRoot, 'dist');
  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(artifactDir, 'assets', 'a.js'), 'a', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'assets', 'b.js'), 'b', 'utf8');

  // 1. 已中止的 signal 立即抛 DeployStoppedError
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => stageArtifactForArchive(artifactDir, path.join(tmpRoot, 's1'), ['assets/a.js'], { signal: preAborted.signal }),
    (err) => err?.name === 'DeployStoppedError' && err?.code === 'DEPLOY_STOPPED'
  );

  // 2. 暂存循环过程中触发 abort 抛 DeployStoppedError
  const midAbort = new AbortController();
  let calls = 0;
  await assert.rejects(
    () => stageArtifactForArchive(artifactDir, path.join(tmpRoot, 's2'), ['assets/a.js', 'assets/b.js'], {
      signal: midAbort.signal,
      linkFile: async (src, dest) => {
        calls += 1;
        await fs.link(src, dest);
        midAbort.abort();
      },
    }),
    (err) => err?.name === 'DeployStoppedError' && err?.code === 'DEPLOY_STOPPED'
  );
  assert.equal(calls, 1, 'abort 后应立即中断后续文件暂存');

  // 3. 源文件不存在（lstat ENOENT）直接抛带中文说明的错误
  await assert.rejects(
    () => stageArtifactForArchive(artifactDir, path.join(tmpRoot, 's3'), ['assets/missing.js']),
    (err) => err?.code === 'ENOENT' && /源文件不存在或已被删除/.test(err.message)
  );

  // 4. linkFile 竞态抛 ENOENT 时不得降级 copyFile，直接抛中文错误
  await assert.rejects(
    () => stageArtifactForArchive(artifactDir, path.join(tmpRoot, 's4'), ['assets/a.js'], {
      linkFile: async () => {
        const err = new Error('vanished');
        err.code = 'ENOENT';
        throw err;
      },
    }),
    (err) => err?.code === 'ENOENT' && /源文件不存在或已被删除/.test(err.message)
  );
});

test('暂存目录失败清理：tar 失败、abort 取消、上传失败三种场景均由 uploadDirectoryAsArchive 的 finally 删除 .stage', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-stage-finally-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const artifactDir = path.join(tmpRoot, 'dist');
  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(artifactDir, 'assets', 'app.js'), 'console.log("cleanup");', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'index.html'), '<html>cleanup</html>', 'utf8');

  // 场景 A：本地 tar 失败（PATH 前置失败 tar）
  const failTarBin = path.join(tmpRoot, 'fail-tar-bin');
  await fs.mkdir(failTarBin, { recursive: true });
  await fs.writeFile(
    path.join(failTarBin, 'tar'),
    '#!/bin/sh\necho "tar: simulated pack failure" >&2\nexit 2\n',
    { mode: 0o755 }
  );
  const archiveA = path.join(tmpRoot, 'fail-tar.tar.gz');
  const origPath = process.env.PATH || '';
  try {
    process.env.PATH = `${failTarBin}:${origPath}`;
    await assert.rejects(
      () => uploadDirectoryAsArchive(createMockConn().conn, artifactDir, '/www/app', {
        useSudo: false,
        archivePath: archiveA,
        releaseName: '20261210120001',
      }),
      /本地打包发布产物.*simulated pack failure/s
    );
  } finally {
    process.env.PATH = origPath;
  }
  assert.equal(await fs.stat(`${archiveA}.stage`).catch(() => null), null, 'tar 失败时 finally 必须删除 .stage');
  assert.equal(await fs.stat(archiveA).catch(() => null), null);

  // 场景 B：本地 tar 执行期间 abort 取消
  const slowTarBin = path.join(tmpRoot, 'slow-tar-bin');
  await fs.mkdir(slowTarBin, { recursive: true });
  await fs.writeFile(
    path.join(slowTarBin, 'tar'),
    '#!/bin/sh\nsleep 5\nexit 0\n',
    { mode: 0o755 }
  );
  const archiveB = path.join(tmpRoot, 'abort-tar.tar.gz');
  const abortController = new AbortController();
  const abortTimer = setTimeout(() => abortController.abort(), 80);
  try {
    process.env.PATH = `${slowTarBin}:${origPath}`;
    await assert.rejects(
      () => uploadDirectoryAsArchive(createMockConn().conn, artifactDir, '/www/app', {
        useSudo: false,
        archivePath: archiveB,
        releaseName: '20261210120002',
        signal: abortController.signal,
      }),
      (err) => err?.name === 'DeployStoppedError' && err?.code === 'DEPLOY_STOPPED'
    );
  } finally {
    clearTimeout(abortTimer);
    process.env.PATH = origPath;
  }
  assert.equal(await fs.stat(`${archiveB}.stage`).catch(() => null), null, 'abort 取消时 finally 必须删除 .stage');

  // 场景 C：压缩包上传（fastPut）失败
  const archiveC = path.join(tmpRoot, 'upload-fail.tar.gz');
  const uploadFailMock = createMockConn({
    onFastPut(_local, _remote, done) {
      done(new Error('SFTP_UPLOAD_BROKEN_PIPE'));
    },
  });
  await assert.rejects(
    () => uploadDirectoryAsArchive(uploadFailMock.conn, artifactDir, '/www/app', {
      useSudo: false,
      archivePath: archiveC,
      releaseName: '20261210120003',
    }),
    /SFTP_UPLOAD_BROKEN_PIPE/
  );
  assert.equal(await fs.stat(`${archiveC}.stage`).catch(() => null), null, '上传失败时 finally 必须删除 .stage');
  assert.equal(await fs.stat(archiveC).catch(() => null), null);
});

test('ARCHIVE_ARGS_TOO_LARGE 触发通用逐文件回退，且 3000 个嵌套文件暂存与打包命令长度在预算内', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-stage-scale-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  // 1. 3000 个嵌套文件（位于少量顶层目录下）：暂存全量硬链接成功，打包命令长度远低于 200000 预算
  const largeDir = path.join(tmpRoot, 'large-dist');
  const largeStagingDir = path.join(tmpRoot, 'large.stage');
  const subDirs = ['assets/js', 'assets/css', 'static/img'];
  for (const dir of subDirs) {
    await fs.mkdir(path.join(largeDir, dir), { recursive: true });
  }
  const totalFiles = 3000;
  await Promise.all(
    Array.from({ length: totalFiles }, (_, i) => {
      const dir = subDirs[i % subDirs.length];
      return fs.writeFile(path.join(largeDir, dir, `chunk-${String(i).padStart(4, '0')}.js`), `/*${i}*/`, 'utf8');
    })
  );

  const largeScan = await scanUploadableArtifact(largeDir);
  assert.equal(largeScan.archiveFiles.length, totalFiles);
  const largeStaged = await stageArtifactForArchive(largeDir, largeStagingDir, largeScan.archiveFiles);
  assert.equal(largeStaged.linked, totalFiles);
  assert.equal(largeStaged.copied, 0);
  assert.deepEqual(largeStaged.topLevelNames, ['assets', 'static']);
  const largeCmd = buildCreateArtifactArchiveFromStagingCommand(
    largeStagingDir,
    path.join(tmpRoot, 'large.tar.gz'),
    largeStaged.topLevelNames
  );
  assert.ok(largeCmd.length < 1000, `3000 个嵌套文件的顶层命令长度应远小于预算，实际：${largeCmd.length}`);

  // 2. 顶层条目过多导致命令超过 200000 字符 -> 抛 ARCHIVE_ARGS_TOO_LARGE，并由 uploadFrontendArtifact 回退逐文件上传
  const manyTopDir = path.join(tmpRoot, 'many-top-dist');
  await fs.mkdir(manyTopDir, { recursive: true });
  const topCount = 2200;
  const suffix = 'a'.repeat(80);
  await Promise.all(
    Array.from({ length: topCount }, (_, i) =>
      fs.writeFile(path.join(manyTopDir, `top-${String(i).padStart(4, '0')}-${suffix}.txt`), 'x', 'utf8')
    )
  );
  await fs.writeFile(path.join(manyTopDir, 'index.html'), '<html>many-top</html>', 'utf8');

  const manyTopArchive = path.join(tmpRoot, 'many-top.tar.gz');
  const directMock = createMockConn();
  await assert.rejects(
    () => uploadDirectoryAsArchive(directMock.conn, manyTopDir, '/www/many-top', {
      useSudo: false,
      archivePath: manyTopArchive,
      deferRootFileNames: ['index.html'],
    }),
    (err) => err?.code === 'ARCHIVE_ARGS_TOO_LARGE'
  );
  assert.equal(await fs.stat(`${manyTopArchive}.stage`).catch(() => null), null, 'ARGS_TOO_LARGE 抛错后 finally 必须清理 .stage');

  const fallbackLogs = [];
  const fallbackMock = createMockConn();
  const fallbackRes = await uploadFrontendArtifact(fallbackMock.conn, manyTopDir, '/www/many-top', {
    uploadMode: 'sftp',
    archivePath: manyTopArchive,
    deferRootFileNames: ['index.html'],
    log: (level, message, stage) => fallbackLogs.push({ level, message, stage }),
  });
  assert.equal(fallbackRes.mode, 'sftpFallback');
  assert.equal(fallbackRes.fileCount, topCount + 1);
  assert.equal(fallbackMock.fastPutCalls.at(-1)?.remotePath, '/www/many-top/index.html', '回退上传时 index.html 必须排在最后');
  assert.ok(
    fallbackLogs.some((item) => item.level === 'warn' && item.message.includes('打包上传失败，已回退逐文件上传') && item.message.includes('超过上限 200000')),
    `应记录 ARGS_TOO_LARGE 回退日志，实际：${JSON.stringify(fallbackLogs)}`
  );
  assert.equal(await fs.stat(`${manyTopArchive}.stage`).catch(() => null), null, '回退完成后暂存目录必须已清理');
});

test('PATH 前置假 tar 输出 BusyBox usage 并 exit 1 时回退 sftpFallback、WARN 含 stderr 且暂存目录已清理', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-fake-busybox-tar-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const artifactDir = path.join(tmpRoot, 'dist');
  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(artifactDir, 'assets', 'main.js'), 'console.log("fake-bb");', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'index.html'), '<html>fake-bb</html>', 'utf8');

  const fakeBin = path.join(tmpRoot, 'fake-bb-bin');
  await fs.mkdir(fakeBin, { recursive: true });
  await fs.writeFile(
    path.join(fakeBin, 'tar'),
    `#!/bin/sh
echo "BusyBox v1.37.0 (Ubuntu 1:1.37.0-7ubuntu1) multi-call binary." >&2
echo "Usage: tar c|x|t [-ZzJjahmvokO] [-f TARFILE] [-C DIR] [FILE]..." >&2
exit 1
`,
    { mode: 0o755 }
  );

  const localArchivePath = path.join(tmpRoot, 'fake-bb.tar.gz');
  const logs = [];
  const mock = createMockConn();
  const origPath = process.env.PATH || '';
  let res;
  try {
    process.env.PATH = `${fakeBin}:${origPath}`;
    res = await uploadFrontendArtifact(mock.conn, artifactDir, '/www/fake-bb', {
      uploadMode: 'sftp',
      archivePath: localArchivePath,
      releaseName: '20261210123000',
      deferRootFileNames: ['index.html'],
      log: (level, message, stage) => logs.push({ level, message, stage }),
    });
  } finally {
    process.env.PATH = origPath;
  }

  assert.equal(res.mode, 'sftpFallback');
  assert.equal(res.fileCount, 2);
  assert.equal(res.archiveBytes, 0);
  const warn = logs.find((item) => item.level === 'warn' && item.stage === 'upload');
  assert.ok(warn, '必须记录 stage=upload 的 warn 日志');
  assert.match(warn.message, /打包上传失败，已回退逐文件上传/);
  assert.match(warn.message, /BusyBox v1\.37\.0/);
  assert.match(warn.message, /Usage: tar c\|x\|t/);
  assert.deepEqual(
    mock.fastPutCalls.map((c) => c.remotePath),
    ['/www/fake-bb/assets/main.js', '/www/fake-bb/index.html']
  );
  for (const tmpPath of [
    localArchivePath,
    `${localArchivePath}.stage`,
    `${localArchivePath}.files.nul`,
    `${localArchivePath}.dirs.nul`,
  ]) {
    assert.equal(await fs.stat(tmpPath).catch(() => null), null, `本地临时文件或暂存目录必须已清理：${tmpPath}`);
  }
});

test('真实 BusyBox 集成：暂存目录顶层条目打包（不依赖 -T）+ tar -tzf + 远端真实 sh/BusyBox tar 解压全链路成功', async (t) => {
  // 优先读取 YUYAN_TEST_BUSYBOX，否则在 PATH 中查找 busybox；均不存在时跳过
  const busyboxBin = await resolveTestBusyboxBin();
  if (!busyboxBin) {
    t.skip('未找到 busybox 可执行文件（可设置 YUYAN_TEST_BUSYBOX 指定路径）');
    return;
  }

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-busybox-e2e-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  // 构建仅指向 BusyBox 的临时 bin 目录并置于 PATH 最前面
  const bbBinDir = await createBusyboxBinDir(tmpRoot, busyboxBin);

  const origPath = process.env.PATH || '';
  const bbPath = `${bbBinDir}:${origPath}`;
  const bbEnv = { ...process.env, PATH: bbPath };

  const artifactDir = path.join(tmpRoot, 'dist');
  const remoteDir = path.join(tmpRoot, 'remote-site');
  const localArchivePath = path.join(tmpRoot, 'busybox-bundle.tar.gz');

  await fs.mkdir(path.join(artifactDir, 'assets'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'empty-dir'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'nested', 'empty-sub'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, '-dash-dir'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'dir"quote'), { recursive: true });
  await fs.mkdir(path.join(artifactDir, 'protected-app'), { recursive: true });
  await fs.mkdir(remoteDir, { recursive: true });
  await fs.chmod(remoteDir, 0o750);

  const regularFiles = {
    'assets/app.js': 'console.log("busybox-ok");',
    'assets/space name.css': 'body { color: green; }',
    'assets/back\\slash.txt': 'busybox-backslash',
    'quote"and\'single.txt': 'busybox-quotes',
    ' leading-space.txt': 'busybox-leading-space',
    'trailing-space.txt ': 'busybox-trailing-space',
    'dir"quote/sub.js': 'busybox-dir-quote',
    '中文资源.txt': '雨燕 BusyBox 兼容',
    '-leading-dash.txt': 'dash-1',
    '--double-dash.txt': 'dash-2',
    '-dash-dir/-nested.js': 'nested-ok',
  };
  for (const [rel, content] of Object.entries(regularFiles)) {
    const abs = path.join(artifactDir, rel);
    await fs.writeFile(abs, content, 'utf8');
    await fs.chmod(abs, 0o755);
    await fs.utimes(abs, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
  }
  await fs.writeFile(path.join(artifactDir, 'index.html'), '<html>busybox-entry</html>', 'utf8');
  await fs.writeFile(path.join(artifactDir, 'protected-app', 'keep.js'), 'skip', 'utf8');
  await fs.symlink(path.join(artifactDir, 'assets/app.js'), path.join(artifactDir, 'link.js'));

  const archiveEntries = [];
  const eventOrder = [];
  const logs = [];

  const mock = createMockConn({
    executeRealSh: true,
    shEnv: bbEnv,
    onFastPut: async (localPath, remotePath, done) => {
      try {
        eventOrder.push(`fastPut:${remotePath}`);
        if (remotePath.endsWith('.tar.gz')) {
          // 直接用 BusyBox tar -tzf 校验包内容
          const out = execFileSync(path.join(bbBinDir, 'tar'), ['-tzf', localPath], {
            encoding: 'utf8',
            env: bbEnv,
          });
          archiveEntries.push(
            ...out.split(/\r?\n/).filter(Boolean).map((entry) => entry.replace(/^\.\//, ''))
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
  const rawExec = mock.conn.exec.bind(mock.conn);
  mock.conn.exec = (cmd, cb) => {
    if (cmd.includes('tar --no-same-owner')) {
      eventOrder.push('extract');
    }
    return rawExec(cmd, cb);
  };

  let res;
  try {
    process.env.PATH = bbPath;
    res = await uploadFrontendArtifact(mock.conn, artifactDir, remoteDir, {
      uploadMode: 'sftp',
      archivePath: localArchivePath,
      releaseName: '20261210101010',
      protectedSubDirs: ['protected-app'],
      deferRootFileNames: ['index.html'],
      log: (level, message, stage) => logs.push({ level, message, stage }),
    });
  } finally {
    process.env.PATH = origPath;
  }

  assert.equal(res.mode, 'archive', `真实 BusyBox 下必须直接打包成功而非回退，实际日志：${JSON.stringify(logs)}`);
  assert.equal(res.fileCount, Object.keys(regularFiles).length + 1);
  assert.ok(res.archiveBytes > 0);
  const archiveFileEntries = archiveEntries.filter((entry) => !entry.endsWith('/'));
  assert.ok(
    !archiveEntries.some((entry) => entry === '' || entry === '.'),
    `BusyBox 压缩包绝不能包含根 ./ 目录条目：${archiveEntries.join(', ')}`
  );
  assert.deepEqual(
    [...archiveFileEntries].sort(),
    Object.keys(regularFiles).sort(),
    'BusyBox tar -tzf 文件条目必须与常规文件严格一致'
  );
  assert.ok(!archiveFileEntries.includes('index.html'), 'index.html 不应进入压缩包');
  assert.ok(
    eventOrder.indexOf(`fastPut:${path.posix.join(remoteDir, 'index.html')}`) > eventOrder.indexOf('extract'),
    `index.html 必须在远端解压完成后最后上传，实际顺序：${eventOrder.join(' -> ')}`
  );
  assert.ok(
    logs.some((l) => l.level === 'warn' && l.message.includes('降级')),
    'BusyBox tar 不支持 --no-overwrite-dir 时应在远端脚本内部自动降级并记 warn 日志'
  );

  for (const [rel, expected] of Object.entries(regularFiles)) {
    const abs = path.join(remoteDir, rel);
    assert.equal(await fs.readFile(abs, 'utf8'), expected, `文件内容不匹配：${rel}`);
    const st = await fs.lstat(abs);
    assert.equal(st.mode & 0o111, 0, `BusyBox xargs -0 chmod =rw 后不应保留可执行位：${rel}`);
    assert.ok(st.mtime.getUTCFullYear() >= 2025, `BusyBox tar -m 不应还原 2020 年 mtime：${rel}`);
  }
  assert.equal(await fs.readFile(path.join(remoteDir, 'index.html'), 'utf8'), '<html>busybox-entry</html>');
  assert.equal((await fs.stat(path.join(remoteDir, 'empty-dir'))).isDirectory(), true);
  assert.equal((await fs.stat(path.join(remoteDir, 'nested', 'empty-sub'))).isDirectory(), true);
  assert.equal((await fs.stat(remoteDir)).mode & 0o777, 0o750, '压缩包不含根 ./ 条目，BusyBox 降级解压不得修改部署根目录权限');
  assert.equal(await fs.lstat(path.join(remoteDir, 'protected-app')).catch(() => null), null);
  assert.equal(await fs.lstat(path.join(remoteDir, 'link.js')).catch(() => null), null);

  for (const tmpFile of [
    localArchivePath,
    `${localArchivePath}.stage`,
    `${localArchivePath}.files.nul`,
    `${localArchivePath}.dirs.nul`,
  ]) {
    assert.equal(await fs.stat(tmpFile).catch(() => null), null, `本地临时文件或暂存目录必须清理：${tmpFile}`);
  }
  for (const call of mock.fastPutCalls) {
    if (call.remotePath.startsWith('/tmp/yuyan-deploy-')) {
      assert.equal(await fs.stat(call.remotePath).catch(() => null), null, `远端临时文件必须清理：${call.remotePath}`);
    }
  }

  // 额外直接验证 extractRemoteArchive 在真实 BusyBox 下独立工作（不使用 -T 构造测试包）
  const standaloneArchive = path.join(tmpRoot, 'standalone.tar.gz');
  const standaloneNul = path.join(tmpRoot, 'standalone-files.nul');
  const standaloneDst = path.join(tmpRoot, 'standalone-dst');
  await fs.writeFile(standaloneNul, './assets/app.js\0', 'utf8');
  execFileSync(path.join(bbBinDir, 'tar'), ['-czf', standaloneArchive, '-C', artifactDir, './assets/app.js'], {
    env: bbEnv,
  });

  const extractMock = createMockConn({ executeRealSh: true, shEnv: bbEnv });
  const extractLogs = [];
  await extractRemoteArchive(extractMock.conn, standaloneArchive, standaloneDst, {
    useSudo: false,
    remoteFileListPath: standaloneNul,
    log: (level, message, stage) => extractLogs.push({ level, message, stage }),
  });
  assert.equal(
    await fs.readFile(path.join(standaloneDst, 'assets/app.js'), 'utf8'),
    'console.log("busybox-ok");'
  );
  assert.equal((await fs.lstat(path.join(standaloneDst, 'assets/app.js'))).mode & 0o111, 0);
  assert.equal(await fs.stat(standaloneArchive).catch(() => null), null, 'extractRemoteArchive 应通过 trap 清理临时包');
});
