/**
 * lib/capture.mjs — 从手机上取一帧画面。
 *
 * 两条路，都**不在手机相册里留东西**：
 *
 *   stream  摄像头走 scrcpy 的 camera 源，直接编码成本地 mp4，再抽一帧。
 *           手机侧只有 scrcpy 的记忆流，没有文件、没有快门声、没有相册条目。
 *   screen  没有 ffmpeg 时的退路：让相机 App 打开预览，截屏，取整张画面。
 *           预览区在中间，四周是控件——能用，但不如 stream 干净。
 *
 * 所有外部程序都按参数传入（不在这里找路径），方便测试替换成假的。
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** 起一个子进程，收完 stdout/stderr 再回；超时就杀掉。 */
export function run(bin, args, { timeoutMs = 30_000, cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String(error?.message ?? error) });
      return;
    }

    const out = [];
    const err = [];
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已经退了 */
      }
      finish({ code: -2, stdout: Buffer.concat(out), stderr: `timeout after ${timeoutMs}ms` });
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => out.push(chunk));
    child.stderr?.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => finish({ code: -1, stdout: Buffer.alloc(0), stderr: String(error?.message ?? error) }));
    child.on('close', (code) => finish({ code: code ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') }));
  });
}

/** `adb devices` 里状态正好是 device 的序列号。unauthorized / offline 不算。 */
export function parseDevices(text) {
  const serials = [];
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^(\S+)\tdevice$/.exec(line.trim());
    if (match !== null) serials.push(match[1]);
  }
  return serials;
}

export async function listDevices(adb) {
  const result = await run(adb, ['devices'], { timeoutMs: 8_000 });
  if (result.code !== 0) {
    throw new Error(`adb 跑不起来（${result.stderr.trim().slice(0, 200)}）——装了吗？`);
  }
  return parseDevices(result.stdout.toString('utf8'));
}

/**
 * 从 `uiautomator dump` 的 XML 里找快门按钮的中心点。
 *
 * 为什么要算中心点：`input keyevent 27`（KEYCODE_CAMERA）在一加相机上完全没反应，
 * 只有点坐标才真的拍。找节点时先认 `shutter` 这个名字，再退到「包含 onclick 的
 * 大圆按钮」。找不到就返回 null。
 */
export function parseShutterBounds(xml) {
  const text = String(xml);
  const nodes = text.match(/<node\b[^>]*>/g) ?? [];
  const withBounds = (node) => {
    const bounds = /bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"/.exec(node);
    if (bounds === null) return null;
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
    if (x2 <= x1 || y2 <= y1) return null;
    return { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2), left: x1, top: y1, right: x2, bottom: y2 };
  };

  const named = nodes.find((node) => /(?:resource-id|content-desc|text)="[^"]*shutter/i.test(node));
  if (named !== undefined) return withBounds(named);

  const clickable = nodes.find((node) => /clickable="true"/.test(node) && /(?:resource-id|content-desc)="[^"]*(?:capture|take_?photo|shoot)/i.test(node));
  return clickable === undefined ? null : withBounds(clickable);
}

/** 把相机 App 拉到前台，等它真的出现快门按钮。返回是否成功。 */
export async function ensureCameraApp(adb, { device, tries = 3, waitMs = 900 } = {}) {
  const target = device === undefined ? [] : ['-s', device];
  await run(adb, [...target, 'shell', 'am', 'start', '-a', 'android.media.action.STILL_IMAGE_CAMERA'], { timeoutMs: 15_000 });

  const dump = '/sdcard/.dsh-phone-eye-ui.xml';
  for (let attempt = 0; attempt < tries; attempt += 1) {
    await sleep(waitMs);
    await run(adb, [...target, 'shell', 'uiautomator', 'dump', dump], { timeoutMs: 15_000 });
    const cat = await run(adb, [...target, 'shell', 'cat', dump], { timeoutMs: 15_000 });
    const xml = cat.stdout.toString('utf8');
    const ready = parseShutterBounds(xml) !== null;
    await run(adb, [...target, 'shell', 'rm', '-f', dump], { timeoutMs: 10_000 });
    if (ready) return true;
  }
  return false;
}

/** 截当前屏幕，返回 PNG 字节。不读也不写手机相册。 */
export async function screencap(adb, { device } = {}) {
  const target = device === undefined ? [] : ['-s', device];
  const result = await run(adb, [...target, 'exec-out', 'screencap', '-p'], { timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error(`截屏失败：${result.stderr.trim().slice(0, 200)}`);
  const bytes = result.stdout;
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) {
    throw new Error('截屏返回的不是 PNG（手机可能锁屏了）');
  }
  return bytes;
}

/**
 * 回桌面，把相机让出来。
 *
 * 为什么需要：相机是独占资源。上一次调用走 screen 路径会把相机 App 留在前台，
 * 下一次走 scrcpy 的 camera 源时相机打不开，scrcpy 会立刻退出，留下一个没有
 * moov atom 的碎 mp4——报错是 `moov atom not found`，但根因是相机被占着。
 */
export async function goHome(adb, { device, settleMs = 600 } = {}) {
  const target = device === undefined ? [] : ['-s', device];
  await run(adb, [...target, 'shell', 'am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME'], { timeoutMs: 10_000 });
  await sleep(settleMs);
}

/**
 * 用 scrcpy 的摄像头源录一小段，再用 ffmpeg 抽最后一帧。
 * 返回 JPEG 字节。失败会抛错——调用方决定要不要退回 screen 模式。
 */
export async function cameraStill({
  scrcpy,
  ffmpeg,
  device,
  cameraId = 'back',
  seconds = 2,
  width = 1280,
  dir,
}) {
  const clip = join(dir, 'clip.mp4');
  const still = join(dir, 'still.jpg');
  const id = cameraId === 'front' ? '1' : '0';
  const target = device === undefined ? [] : ['-s', device];

  const shot = await run(scrcpy, [
    ...target,
    '--video-source=camera',
    `--camera-id=${id}`,
    '--no-audio',
    '--no-window',
    `--max-size=${Math.max(width, 640)}`,
    '--max-fps=15',
    `--record=${clip}`,
    `--time-limit=${seconds}`,
  ], { timeoutMs: (seconds + 20) * 1_000 });

  if (!existsSync(clip)) {
    throw new Error(`scrcpy 没有录到东西（${shot.stderr.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 240)}）`);
  }

  const filter = `scale='min(${width},iw)':-2`;
  const attempts = [
    ['-y', '-loglevel', 'error', '-sseof', '-0.5', '-i', clip, '-vf', filter, '-frames:v', '1', '-q:v', '3', still],
    ['-y', '-loglevel', 'error', '-i', clip, '-vf', filter, '-frames:v', '1', '-q:v', '3', still],
  ];
  let last = null;
  for (const args of attempts) {
    last = await run(ffmpeg, args, { timeoutMs: 40_000 });
    if (last.code === 0 && existsSync(still)) return readFileSync(still);
  }
  const why = String(last?.stderr ?? '').trim();
  const scrcpyHint = /moov atom not found|Invalid data found/i.test(why)
    ? ' —— 这条通常意味着 scrcpy 没能打开相机就退出了（相机被别的 App 占用）。'
    : '';
  const runner = shot.stderr.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 200);
  throw new Error(`ffmpeg 抽帧失败：${why.slice(0, 240)}${scrcpyHint}${runner.length > 0 ? `（scrcpy: ${runner}）` : ''}`);
}

/** 读完就删：连目录一起。keep 时调用方负责先把文件挪出去。 */
export function cleanup(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 删不掉不算失败：临时目录系统会清 */
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
