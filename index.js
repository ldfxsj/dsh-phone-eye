/**
 * index.js — dsh-phone-eye 的宿主入口。
 *
 * 一个工具：`phone_shot`。手机插着数据线、开了 USB 调试，就能抓一帧现实画面。
 *
 * 三条硬约束（都是刻意的）：
 *  1. **手机上不留文件**：摄像头走 scrcpy 的 memory stream，不进相册、不响快门。
 *     退路是截相机预览，也不写手机存储。
 *  2. **本地读完即删**：只有 `keep:true` 时才留一份在 `~/.dsh/phone-eye/kept/`。
 *  3. **抓不到就报错，不返回一张空图**：没连手机、没授权、相机被占用，都直接抛。
 */
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { binariesCached } from './lib/bins.mjs';
import { cameraStill, cleanup, ensureCameraApp, goHome, listDevices, run, screencap, sleep } from './lib/capture.mjs';

export const name = 'dsh-phone-eye';
export const inject = ['tools', 'attachments'];

const DEFAULTS = Object.freeze({ enabled: true, keepDir: '', width: 1280, seconds: 2, camera: 'back' });

const pad = (n) => String(n).padStart(2, '0');
const stamp = (date = new Date()) =>
  `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
const humanTime = (date = new Date()) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;

let Schema = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  Schema = mod?.default ?? null;
} catch {
  Schema = null;
}

export const Config = Schema
  ? Schema.object({
      enabled: Schema.boolean().default(true).description('关掉后工具仍注册，但调用直接报错（方便临时停用）。'),
      keepDir: Schema.string().default('').description('keep:true 时留图的目录，空 = ~/.dsh/phone-eye/kept。'),
      width: Schema.number().default(1280).description('交出去那一帧的最大宽度（像素），越小越省 token。'),
      seconds: Schema.number().default(2).description('摄像头流录多久再抽帧；太短会抽到暗帧。'),
      camera: Schema.string().default('back').description('默认用哪颗摄像头：back / front。'),
    })
  : undefined;

function readConfig(config) {
  const raw = config ?? {};
  const width = Number(raw.width);
  const seconds = Number(raw.seconds);
  return {
    enabled: raw.enabled !== false,
    keepDir: typeof raw.keepDir === 'string' && raw.keepDir.trim().length > 0 ? raw.keepDir.trim() : '',
    width: Number.isFinite(width) && width >= 320 ? Math.min(Math.round(width), 4096) : DEFAULTS.width,
    seconds: Number.isFinite(seconds) && seconds >= 1 ? Math.min(Math.round(seconds), 6) : DEFAULTS.seconds,
    camera: raw.camera === 'front' ? 'front' : DEFAULTS.camera,
  };
}

async function deviceName(adb, serial) {
  const result = await run(adb, ['-s', serial, 'shell', 'getprop', 'ro.product.model'], { timeoutMs: 6_000 });
  const model = result.stdout.toString('utf8').trim();
  return model.length > 0 ? model : serial;
}

export function apply(ctx, config) {
  const cfg = readConfig(config);
  const keepDir = cfg.keepDir.length > 0 ? cfg.keepDir : join(homedir(), '.dsh', 'phone-eye', 'kept');

  return ctx.tools.register({
    name: 'phone_shot',
    description:
      'Take one still photo from a USB-connected Android phone camera and look at it: use this when the answer ' +
      'depends on something physical in front of the phone (a device, a screen, a whiteboard, handwriting, ' +
      'a 3D print, a part on the desk) that has no software interface. The frame is captured as a memory ' +
      'stream, so nothing is written to the phone gallery and no shutter sound plays; the local temp copy is ' +
      'deleted right after reading unless keep is true. The phone must be connected over USB with USB ' +
      'debugging authorized. Prefer this over asking the user to describe the object; do not call it while the ' +
      'phone is locked, and expect a few seconds per shot.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        note: {
          type: 'string',
          description: 'What this shot is for, in the user\'s words ("看清键盘布局"). Echoed back in the result text.',
        },
        keep: {
          type: 'boolean',
          description: 'Keep a local copy under ~/.dsh/phone-eye/kept/ instead of deleting it. Only set this when ' +
            'the user explicitly asked to keep the photo.',
        },
        camera: {
          type: 'string',
          enum: ['back', 'front'],
          description: 'Which camera to shoot with. Default back.',
        },
        width: {
          type: 'integer',
          description: 'Max width in pixels of the delivered frame (default 1280). Lower it for rough context, ' +
            'raise it for small text.',
        },
        seconds: {
          type: 'integer',
          description: 'How long to capture the camera stream before extracting a frame (default 2).',
        },
      },
    },
    output: {
      // 用最小的 object 形状：这个宿主对 output.schema 的方言校验很严（string 上不许挂
      // required、items.type 不收 'json'），而工具值本身在 render 里已经逐字段读过了。
      schema: { type: 'object' },
      render(_args, value) {
        return [
          ...value.images.map((attachment) => ({ type: 'image', attachment })),
          { type: 'text', text: value.text },
        ];
      },
    },
    timeoutMs: 120_000,
    isConcurrencySafe() {
      return false;
    },
    async execute(args = {}) {
      if (!cfg.enabled) throw new Error('phone_shot 被配置关掉了（Config.enabled = false）。');

      const bins = binariesCached();
      let devices;
      try {
        devices = await listDevices(bins.adb);
      } catch (error) {
        throw new Error(`${error.message}\n装 adb 的办法：winget install Google.PlatformTools`);
      }
      if (devices.length === 0) {
        throw new Error(
          '没有看到手机。检查三件事：① 数据线能传数据（不是纯充电线）；② 手机「开发者选项 → USB 调试」已打开；' +
            '③ 下拉通知栏把 USB 用途设成「传输文件」，并在弹窗里点过「允许 USB 调试」。',
        );
      }

      const serial = devices[0];
      const camera = args.camera === 'front' ? 'front' : cfg.camera;
      const width = Number.isInteger(args.width) && args.width >= 320 ? Math.min(args.width, 4096) : cfg.width;
      const seconds = Number.isInteger(args.seconds) && args.seconds >= 1 ? Math.min(args.seconds, 6) : cfg.seconds;
      const streaming = bins.scrcpy !== 'scrcpy' && bins.ffmpeg !== 'ffmpeg';

      const dir = join(tmpdir(), `dsh-phone-eye-${stamp()}-${process.pid}`);
      mkdirSync(dir, { recursive: true });

      try {
        let mode;
        let bytes;
        let ext;

        if (streaming) {
          // 相机是独占的：上一次调用可能把相机 App 留在前台，先回桌面把它让出来。
          await goHome(bins.adb, { device: serial });
          bytes = await cameraStill({ scrcpy: bins.scrcpy, ffmpeg: bins.ffmpeg, device: serial, cameraId: camera, seconds, width, dir });
          mode = `scrcpy ${camera} camera`;
          ext = 'jpg';
        } else {
          const ready = await ensureCameraApp(bins.adb, { device: serial });
          if (!ready) throw new Error('相机 App 没打开（可能被别的程序占用，或者手机锁屏了）。');
          // 快门按钮一出现就截屏会截到还没曝光的黑帧：预览先要跑几帧。
          await sleep(1_200);
          bytes = await screencap(bins.adb, { device: serial });
          mode = 'camera preview screenshot（scrcpy / ffmpeg 未安装）';
          ext = 'png';
        }

        // 统一落一份到临时目录：keep 时从这里拷走，不 keep 时随目录一起删。
        const local = join(dir, `frame.${ext}`);
        writeFileSync(local, bytes);

        const mediaType = ext === 'jpg' ? 'image/jpeg' : 'image/png';
        const attachment = await ctx.attachments.saveImage({
          data: bytes,
          mediaType,
          name: `phone-eye-${stamp()}.${ext}`,
        });

        const model = await deviceName(bins.adb, serial);
        const lines = [`${model} · ${humanTime()} · ${mode} · ${Math.round(bytes.length / 1024)} KB`];
        if (typeof args.note === 'string' && args.note.trim().length > 0) lines.push(`用途：${args.note.trim()}`);

        if (args.keep === true) {
          mkdirSync(keepDir, { recursive: true });
          const target = join(keepDir, `phone-${stamp()}.${ext}`);
          copyFileSync(local, target);
          lines.push(`已保留本地副本：${target}`);
        } else {
          lines.push(streaming ? '手机侧没有留下文件；本机临时文件已删除。' : '手机相册没有新增条目；本机临时文件已删除。');
        }

        return { images: [attachment], text: lines.join('\n') };
      } finally {
        cleanup(dir);
      }
    },
  });
}
