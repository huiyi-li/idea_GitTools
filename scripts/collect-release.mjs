import { access, copyFile, mkdir, readFile, rename, writeFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { portableZip } from './portable-zip.mjs';
import { updateManifest } from './update-manifest.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configuration = JSON.parse(await readFile(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
const target = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(root, 'src-tauri', process.env.CARGO_TARGET_DIR || 'target');
const output = join(root, 'release');
const packagerDir = join(target, 'release/packager');

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function findPackagerArtifact(matcher) {
  if (!(await exists(packagerDir))) return null;
  const entries = await readdir(packagerDir);
  const match = entries.find(matcher);
  return match ? join(packagerDir, match) : null;
}

try {
  const nsisSource =
    (await findPackagerArtifact(
      (name) => name.includes(`_${configuration.version}_`) && name.toLowerCase().endsWith('-setup.exe'),
    )) ||
    join(target, `release/bundle/nsis/${configuration.productName}_${configuration.version}_x64-setup.exe`);
  const msiSource =
    (await findPackagerArtifact(
      (name) => name.includes(`_${configuration.version}_`) && name.toLowerCase().endsWith('.msi'),
    )) ||
    join(target, `release/bundle/msi/${configuration.productName}_${configuration.version}_x64_en-US.msi`);

  const files = [
    [join(target, 'release/ideagittool-desktop.exe'), 'IdeaGitTool.exe'],
    [join(root, 'LICENSE'), 'LICENSE'],
    [join(root, 'NOTICE'), 'NOTICE'],
    [join(root, 'licenses/UPSTREAM_LICENSE.txt'), 'licenses/UPSTREAM_LICENSE.txt'],
  ];

  if (await exists(nsisSource)) {
    files.push([nsisSource, 'IdeaGitTool-setup.exe']);
    if (await exists(`${nsisSource}.sig`)) {
      files.push([`${nsisSource}.sig`, 'IdeaGitTool-setup.exe.sig']);
    }
  }
  if (await exists(msiSource)) {
    files.push([msiSource, 'IdeaGitTool.msi']);
    if (await exists(`${msiSource}.sig`)) {
      files.push([`${msiSource}.sig`, 'IdeaGitTool.msi.sig']);
    }
  }

  // Check the whole build before updating the user-facing launch directory.
  for (const [source] of files) await access(source);
  const contents = await Promise.all(files.map(async ([source, name]) => ({ name, data: await readFile(source) })));
  const zipName = `${configuration.productName}_${configuration.version}_windows-x64.zip`;
  const zip = portableZip(
    contents.filter(
      (item) =>
        !item.name.startsWith('IdeaGitTool-setup.exe') &&
        !item.name.startsWith('IdeaGitTool.msi'),
    ),
  );

  await mkdir(output, { recursive: true });
  for (const [source, name] of files) {
    await mkdir(dirname(join(output, name)), { recursive: true });
    await copyFile(source, join(output, name));
  }
  await writeFile(join(output, `${zipName}.tmp`), zip);
  await rename(join(output, `${zipName}.tmp`), join(output, zipName));

  const sigEntry = contents.find((item) => item.name === 'IdeaGitTool-setup.exe.sig');
  const manifestEntries = [
    ...contents.filter((item) => item.name.endsWith('.exe') || item.name.endsWith('.msi') || item.name.endsWith('.sig')),
    { name: zipName, data: zip },
  ];

  if (sigEntry) {
    const signature = sigEntry.data.toString('utf8');
    const latest = updateManifest({
      version: configuration.version,
      signature,
      tag: process.env.RELEASE_TAG || configuration.version,
      notes: process.env.RELEASE_NOTES_FILE ? await readFile(resolve(process.env.RELEASE_NOTES_FILE), 'utf8') : '',
    });
    const latestJson = JSON.stringify(latest, null, 2) + '\n';
    await writeFile(join(output, 'latest.json'), latestJson);
    manifestEntries.push({ name: 'latest.json', data: Buffer.from(latestJson) });
  }

  const manifest = {
    version: configuration.version,
    builtAt: new Date().toISOString(),
    files: manifestEntries.map(({ name, data }) => ({
      name,
      bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
    })),
  };
  await writeFile(join(output, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  // Preserve previous portable packages in an archive, keeping current launch files obvious.
  for (const name of await readdir(output)) {
    if (name.startsWith(`${configuration.productName}_`) && name.endsWith('_windows-x64.zip') && name !== zipName) {
      await mkdir(join(output, 'archive'), { recursive: true });
      await rename(join(output, name), join(output, 'archive', name));
    }
  }
  console.log(`程序与安装包已整理到 ${output}`);
  if (files.some(([, name]) => name === 'IdeaGitTool.msi')) {
    console.log(`MSI 安装包：${join(output, 'IdeaGitTool.msi')}`);
  }
  if (files.some(([, name]) => name === 'IdeaGitTool-setup.exe')) {
    console.log(`EXE 安装包：${join(output, 'IdeaGitTool-setup.exe')}`);
  }
  console.log(`便携可执行文件：${join(output, 'IdeaGitTool.exe')}`);
} catch (error) {
  console.error(`整理 release 目录失败。请确认打包已成功，并关闭该目录中正在运行的程序。\n${error.message}`);
  process.exitCode = 1;
}
