/**
 * test/capture.test.mjs — 不需要手机就能跑的测试。
 *
 * 真正的取图要真机，这里只测三样能从文本里判定的东西：
 *   - `adb devices` 的输出怎么解析（unauthorized / offline 不能算设备）
 *   - uiautomator 的 XML 里快门按钮的中心点怎么算（这是点拍能成功的前提）
 *   - 二进制路径怎么找（环境变量优先，其次 winget 包目录）
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { parseDevices, parseShutterBounds } from '../lib/capture.mjs';
import { findInWinget, resetBinaryCache, resolveBinaries } from '../lib/bins.mjs';

const roots = [];
function tempRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'phone-eye-test-'));
  roots.push(dir);
  return dir;
}
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test('parseDevices 只认状态为 device 的行', () => {
  const text = [
    'List of devices attached',
    'fa1c95be\tdevice',
    'emulator-5554\tdevice',
    '0123456789\tunauthorized',
    'other\toffline',
    '',
  ].join('\n');
  assert.deepEqual(parseDevices(text), ['fa1c95be', 'emulator-5554']);
});

test('parseDevices 对空输出和纯表头返回空数组', () => {
  assert.deepEqual(parseDevices(''), []);
  assert.deepEqual(parseDevices('List of devices attached\n\n'), []);
});

test('parseShutterBounds 认 resource-id 里的 shutter，并算出中心', () => {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<hierarchy rotation="0">',
    '  <node index="0" text="" resource-id="com.oplus.camera:id/preview" bounds="[0,274][1080,2280]" />',
    '  <node index="1" text="" resource-id="com.oplus.camera:id/shutter_button" class="android.widget.ImageView" clickable="true" bounds="[423,1944][657,2178]" />',
    '</hierarchy>',
  ].join('\n');
  assert.deepEqual(parseShutterBounds(xml), { x: 540, y: 2061, left: 423, top: 1944, right: 657, bottom: 2178 });
});

test('parseShutterBounds 退到 capture 类命名，认不到就 null', () => {
  const capture = '<node resource-id="com.x:id/take_photo" clickable="true" bounds="[10,20][110,120]" />';
  assert.equal(parseShutterBounds(capture)?.x, 60);
  assert.equal(parseShutterBounds('<hierarchy><node text="back" bounds="[0,0][10,10]" /></hierarchy>'), null);
  assert.equal(parseShutterBounds(''), null);
});

test('resolveBinaries 优先环境变量（但路径必须真的存在）', () => {
  resetBinaryCache();
  const dir = tempRoot();
  const adb = join(dir, 'adb.exe');
  const scrcpy = join(dir, 'scrcpy.exe');
  const ffmpeg = join(dir, 'ffmpeg.exe');
  for (const file of [adb, scrcpy, ffmpeg]) writeFileSync(file, '');

  const bins = resolveBinaries({
    DSH_PHONE_ADB: adb,
    DSH_PHONE_SCRCPY: scrcpy,
    DSH_PHONE_FFMPEG: ffmpeg,
    LOCALAPPDATA: dir,
  });
  assert.equal(bins.adb, adb);
  assert.equal(bins.scrcpy, scrcpy);
  assert.equal(bins.ffmpeg, ffmpeg);
});

test('findInWinget 能在 winget 包目录结构下找到 exe', () => {
  const root = tempRoot();
  const pkg = join(root, 'Microsoft', 'WinGet', 'Packages', 'Google.PlatformTools_Microsoft.Winget.Source_8wekyb3d8bbwe', 'platform-tools');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'adb.exe'), '');

  const found = findInWinget('adb.exe', 'Google.PlatformTools_', 'platform-tools', { LOCALAPPDATA: root });
  assert.equal(found, join(pkg, 'adb.exe'));
  assert.equal(findInWinget('adb.exe', 'Google.PlatformTools_', 'platform-tools', { LOCALAPPDATA: tempRoot() }), null);
});

test('findInWinget 支持带版本号的子目录（scrcpy 的 */ 形式）', () => {
  const root = tempRoot();
  const bin = join(root, 'Microsoft', 'WinGet', 'Packages', 'Genymobile.scrcpy_Microsoft.Winget.Source_8wekyb3d8bbwe', 'scrcpy-win64-v5.0.1');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'scrcpy.exe'), '');

  assert.equal(
    findInWinget('scrcpy.exe', 'Genymobile.scrcpy_', '*/', { LOCALAPPDATA: root }),
    join(bin, 'scrcpy.exe'),
  );
});

test('没有覆盖也没有 winget 时退回裸名字交给 PATH', () => {
  resetBinaryCache();
  const bins = resolveBinaries({ LOCALAPPDATA: tempRoot() });
  assert.equal(bins.adb, 'adb');
  assert.equal(bins.scrcpy, 'scrcpy');
  assert.equal(bins.ffmpeg, 'ffmpeg');
});

test('插件自己的 bin 目录（%LOCALAPPDATA%\\dsh-phone-eye\\bin）优先于 winget', () => {
  resetBinaryCache();
  const root = tempRoot();
  const bin = join(root, 'dsh-phone-eye', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'ffmpeg.exe'), '');

  const bins = resolveBinaries({ LOCALAPPDATA: root });
  assert.equal(bins.ffmpeg, join(bin, 'ffmpeg.exe'));
  assert.equal(bins.adb, 'adb'); // 没放进 bin 的仍然退回 PATH
});
