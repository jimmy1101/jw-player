const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const LOCAL_CONFIG_PATH = path.join(__dirname, 'deploy.local.json');

function loadDeployConfig() {
  let fileCfg = {};
  if (fs.existsSync(LOCAL_CONFIG_PATH)) {
    fileCfg = JSON.parse(fs.readFileSync(LOCAL_CONFIG_PATH, 'utf8'));
  }
  return {
    host: process.env.DEPLOY_HOST || fileCfg.host || '',
    user: process.env.DEPLOY_USER || fileCfg.user || 'ubuntu',
    port: String(process.env.DEPLOY_PORT || fileCfg.port || '22'),
    auth: process.env.DEPLOY_AUTH || fileCfg.auth || 'password',
    domain: process.env.DEPLOY_DOMAIN || fileCfg.domain || '',
    sslCertName: process.env.SSL_CERT_NAME || fileCfg.sslCertName || '',
    httpsPort: String(process.env.HTTPS_PORT || fileCfg.httpsPort || '9443'),
    appPort: String(process.env.APP_PORT || fileCfg.appPort || '8082'),
  };
}

const skipTest = process.argv.includes('--skip-test');
const dryRun = process.argv.includes('--dry-run');
const tarFile = path.join(os.tmpdir(), `jw-player-deploy-${Date.now()}.tar.gz`);

function runStep(title, cmd, args, cwd = ROOT_DIR) {
  console.log(`\n>> ${title}`);
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`命令执行失败 (${cmd} exited with code ${res.status})`);
  }
}

function buildSshCommonArgs(cfg, isScp = false) {
  const args = [isScp ? '-P' : '-p', cfg.port];
  if (cfg.auth === 'password') {
    args.push('-o', 'PubkeyAuthentication=no');
  }
  return args;
}

function sanitizeShellToken(val) {
  return String(val || '').replace(/[^a-zA-Z0-9._-]/g, '');
}

function main() {
  const cfg = loadDeployConfig();
  if (!cfg.host && !dryRun) {
    throw new Error(
      '未配置服务器地址：请先复制 deploy/deploy.local.example.json 为 deploy/deploy.local.json 并填入服务器信息（或设置 DEPLOY_HOST 环境变量）'
    );
  }

  console.log('==============================================');
  console.log(`  jw-player 一键部署 -> ${cfg.user}@${cfg.host || '(未配置)'}:${cfg.port}`);
  console.log('==============================================');

  try {
    if (!skipTest) {
      runStep('[1/4] 运行本地单元测试与集成测试...', process.execPath, ['test/run-tests.js']);
    }

    runStep('[2/4] 打包项目源码 (排除 data / .git / test / 本地部署配置)...', 'tar', [
      '--exclude=.git',
      '--exclude=node_modules',
      '--exclude=data',
      '--exclude=test',
      '--exclude=deploy/deploy.local.json',
      '-czf',
      tarFile,
      '.',
    ]);

    const sizeKb = Math.round(fs.statSync(tarFile).size / 1024);
    console.log(`   打包完成: ${tarFile} (${sizeKb} KB)`);

    if (dryRun) {
      console.log('\n[dry-run] 已跳过远程 scp 与 ssh 执行。');
      return;
    }

    const remoteTarget = `${cfg.user}@${cfg.host}`;
    runStep(
      `[3/4] 上传代码包到 ${remoteTarget}:/tmp/jw-player.tar.gz（请输入服务器密码）...`,
      'scp',
      [...buildSshCommonArgs(cfg, true), tarFile, `${remoteTarget}:/tmp/jw-player.tar.gz`]
    );

    const envPrefix = [
      `DEPLOY_USER=${sanitizeShellToken(cfg.user)}`,
      `DEPLOY_DOMAIN=${sanitizeShellToken(cfg.domain)}`,
      `SSL_CERT_NAME=${sanitizeShellToken(cfg.sslCertName)}`,
      `HTTPS_PORT=${sanitizeShellToken(cfg.httpsPort)}`,
      `APP_PORT=${sanitizeShellToken(cfg.appPort)}`,
    ].join(' ');

    const remoteBootstrap =
      '(tar -xzOf /tmp/jw-player.tar.gz ./deploy/remote-setup.sh 2>/dev/null || tar -xzOf /tmp/jw-player.tar.gz deploy/remote-setup.sh) | tr -d "\\r" > /tmp/jw-remote-setup.sh && ' +
      `${envPrefix} sudo -E bash /tmp/jw-remote-setup.sh && ` +
      'rm -f /tmp/jw-remote-setup.sh';

    runStep(
      `[4/4] 在服务器执行解压、PM2 启动与 Nginx 加载（请输入服务器密码）...`,
      'ssh',
      ['-t', ...buildSshCommonArgs(cfg, false), remoteTarget, remoteBootstrap]
    );

    console.log('\n==============================================');
    console.log('  ✅ 部署完成！');
    if (cfg.domain) {
      const urlSuffix = cfg.httpsPort === '443' ? '' : `:${cfg.httpsPort}`;
      console.log(`  访问地址: https://${cfg.domain}${urlSuffix}/`);
    }
    console.log('==============================================');
  } finally {
    if (fs.existsSync(tarFile)) {
      fs.unlinkSync(tarFile);
    }
  }
}

try {
  main();
} catch (err) {
  console.error(`\n❌ 部署中止: ${err.message}`);
  process.exit(1);
}
