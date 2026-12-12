import { access, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tauriDir = join(root, 'src-tauri');
const packagerConfig = join(tauriDir, 'Packager.toml');
const localKey = process.env.IDEAGITTOOL_SIGNING_KEY_PATH || join(homedir(), '.tauri/IdeaGitTool/updater.key');

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const isWinNpm = process.platform === 'win32' && (command === 'npm' || command === 'npx');
    const finalCommand = isWinNpm ? (process.env.ComSpec || 'cmd.exe') : command;
    const finalArgs = isWinNpm ? ['/d', '/s', '/c', `${command} ${args.join(' ')}`] : args;
    const child = spawn(finalCommand, finalArgs, {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
      ...options,
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} ${args.join(' ')} exited with code ${code ?? 1}`));
    });
  });
}

async function resolveSigningEnv(baseEnv) {
  const env = { ...baseEnv };
  if (env.TAURI_SIGNING_PRIVATE_KEY) {
    env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= '';
    return env;
  }
  if (env.CARGO_PACKAGER_SIGN_PRIVATE_KEY) {
    env.TAURI_SIGNING_PRIVATE_KEY = env.CARGO_PACKAGER_SIGN_PRIVATE_KEY;
    env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= env.CARGO_PACKAGER_SIGN_PRIVATE_KEY_PASSWORD ?? '';
    return env;
  }
  try {
    await access(localKey);
    const privateKey = await readFile(localKey, 'utf8');
    const publicKey = (await readFile(`${localKey}.pub`, 'utf8')).trim();
    const config = JSON.parse(await readFile(join(tauriDir, 'tauri.conf.json'), 'utf8'));
    if (publicKey !== config.plugins?.updater?.pubkey) {
      throw new Error('本地签名公钥与应用配置不匹配');
    }
    env.TAURI_SIGNING_PRIVATE_KEY = privateKey;
    env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= '';
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    console.log('未检测到更新签名密钥，将以无签名模式打包 MSI 与 EXE 安装包。');
  }
  return env;
}

try {
  const extraArgs = process.argv.slice(2);
  const env = await resolveSigningEnv(process.env);
  const targetDir = env.CARGO_TARGET_DIR ? resolve(tauriDir, env.CARGO_TARGET_DIR) : join(tauriDir, 'target');
  const binariesDir = join(targetDir, 'release');
  const outDir = join(binariesDir, 'packager');

  try {
    await run('cargo', ['packager', '--version'], { stdio: 'ignore' });
  } catch {
    throw new Error('未检测到 cargo-packager，请先执行：cargo install cargo-packager --locked');
  }

  console.log('1/3 构建前端资源...');
  await run('npm', ['run', 'build'], { env });
  await access(join(root, 'dist', 'index.html'));

  console.log('2/3 编译 Rust Release 二进制（启用 custom-protocol 嵌入静态资源）...');
  await run(
    'cargo',
    [
      'build',
      '--release',
      '--features',
      'custom-protocol',
      '--manifest-path',
      join(tauriDir, 'Cargo.toml'),
    ],
    { env },
  );

  console.log('3/3 使用 cargo-packager 一键打包 MSI 和 EXE 安装包...');
  const hasFormatsArg = extraArgs.some((arg) => arg === '-f' || arg === '--formats' || arg.startsWith('--formats='));
  const packagerArgs = [
    'packager',
    '--config',
    packagerConfig,
    '--binaries-dir',
    binariesDir,
    '--out-dir',
    outDir,
    ...(hasFormatsArg ? [] : ['--formats', 'wix,nsis']),
    ...extraArgs,
  ];
  const packagerEnv = { ...env };
  delete packagerEnv.CARGO_PACKAGER_SIGN_PRIVATE_KEY;
  delete packagerEnv.CARGO_PACKAGER_SIGN_PRIVATE_KEY_PASSWORD;
  await run('cargo', packagerArgs, { cwd: tauriDir, env: packagerEnv });

  if (env.TAURI_SIGNING_PRIVATE_KEY) {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const entries = await readdir(outDir);
    const signTargets = entries.filter(
      (name) =>
        name.includes(`_${pkg.version}_`) &&
        (name.toLowerCase().endsWith('-setup.exe') || name.toLowerCase().endsWith('.msi')),
    );
    if (!signTargets.length) {
      throw new Error(`未在 ${outDir} 找到待签名的安装包`);
    }
    console.log('4/4 使用 Tauri Signer 生成更新签名...');
    for (const fileName of signTargets) {
      await run('npx', ['tauri', 'signer', 'sign', '--app-version', pkg.version, fileName], {
        cwd: outDir,
        env,
      });
    }
  }
} catch (error) {
  console.error(`打包失败：${error.message}`);
  process.exitCode = 1;
}
