/**
 * lib/bins.mjs — 找 adb / scrcpy / ffmpeg 在哪。
 *
 * 为什么要找而不是写死：winget 装出来的目录名带一长串发布者后缀，
 * 而且每台机器不一样。这里按"环境变量 → 插件自己的 bin → winget 包目录 → PATH"找，
 * 找到的绝对路径缓存在模块里，一次工具调用只扫一次盘。
 *
 * 都没找到就返回裸名字，交给宿主进程的 PATH —— 让调用方自己能报出
 * "没装这个工具"，而不是在这里抛一个看不懂的 ENOENT。
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const WINGET_REL = ['Microsoft', 'WinGet', 'Packages'];

/** 插件自己的二进制目录：`%LOCALAPPDATA%\dsh-phone-eye\bin`。比 winget 更先看。 */
export function localBinDir(env = process.env) {
  if (env.LOCALAPPDATA === undefined) return null;
  return join(env.LOCALAPPDATA, 'dsh-phone-eye', 'bin');
}

/** winget 包目录里按前缀匹配子目录（`Google.PlatformTools_*` 这种）。 */
function matchDirs(root, prefix) {
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
      .map((entry) => join(root, entry.name));
  } catch {
    return [];
  }
}

function firstExisting(paths) {
  for (const path of paths) if (path && existsSync(path)) return path;
  return null;
}

/** `LOCALAPPDATA/Microsoft/WinGet/Packages` —— 没有就返回 null。 */
export function wingetRoot(env = process.env) {
  if (env.LOCALAPPDATA === undefined) return null;
  return join(env.LOCALAPPDATA, ...WINGET_REL);
}

/**
 * 在 winget 包目录下找 <pkgPrefix>_（任意后缀）/ <subGlob> / <exe>。
 * subGlob 支持一层 `*`（scrcpy 的 `scrcpy-win64-v5.0.1`、ffmpeg 的 `ffmpeg-7.1-full_build`）。
 */
export function findInWinget(exeName, pkgPrefix, subGlob, env = process.env) {
  const root = wingetRoot(env);
  if (root === null) return null;
  const candidates = [];
  for (const pkg of matchDirs(root, pkgPrefix)) {
    const [sub, ...rest] = subGlob.split('/');
    const dirs = sub === '*'
      ? matchDirs(pkg, '')
      : [join(pkg, sub)];
    for (const dir of dirs) candidates.push(join(dir, ...rest, exeName));
  }
  return firstExisting(candidates);
}

const SPECS = {
  adb: { pkg: 'Google.PlatformTools_', sub: 'platform-tools' },
  scrcpy: { pkg: 'Genymobile.scrcpy_', sub: '*/' },
  ffmpeg: { pkg: 'Gyan.FFmpeg_', sub: '*/bin' },
};

/**
 * 解析三个外部程序：`{ adb, scrcpy, ffmpeg }`，值是绝对路径或裸名字。
 * `env.DSH_PHONE_ADB` / `DSH_PHONE_SCRCPY` / `DSH_PHONE_FFMPEG` 可以覆盖。
 */
export function resolveBinaries(env = process.env) {
  const out = {};
  const local = localBinDir(env);
  for (const [name, spec] of Object.entries(SPECS)) {
    const override = env[`DSH_PHONE_${name.toUpperCase()}`];
    if (override !== undefined && override.length > 0 && existsSync(override)) {
      out[name] = override;
      continue;
    }
    const beside = local === null ? null : join(local, `${name}.exe`);
    if (beside !== null && existsSync(beside)) {
      out[name] = beside;
      continue;
    }
    out[name] = findInWinget(`${name}.exe`, spec.pkg, spec.sub, env) ?? name;
  }
  return out;
}

/** 模块级缓存：一次插件加载只扫一次盘。 */
let cached = null;

export function binariesCached(env = process.env) {
  if (cached === null) cached = resolveBinaries(env);
  return cached;
}

/** 测试用：清掉缓存。 */
export function resetBinaryCache() {
  cached = null;
}
