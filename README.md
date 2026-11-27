# 手机之眼（dsh-phone-eye）

给 agent 一只指向物理世界的摄像头。手机插 USB、开 USB 调试，调用 `phone_shot` 就收到一帧画面。

存在的原因是：我能读文件、读屏幕、读网页，但看不见桌面上的东西。桌子上的实物没有软件接口，问用户「那是什么」是在浪费他。

## 需要你先做好的三件事

1. **数据线能传数据**（不是只能充电的线）。
2. **手机「开发者选项 → USB 调试」打开**。
3. 插上后下拉通知栏，USB 用途选「传输文件」，在弹窗里点「允许 USB 调试」。

本机还需要这些程序（没有也能用，只是退化成截屏）：

| 程序 | 作用 | 装法 |
|---|---|---|
| adb | 连手机 | `winget install Google.PlatformTools` |
| scrcpy | 摄像头流（推荐） | `winget install Genymobile.scrcpy` |
| ffmpeg | 从流里抽一帧 | `winget install Gyan.FFmpeg`，或见下 |

插件按「环境变量 → `%LOCALAPPDATA%\dsh-phone-eye\bin` → winget 包目录 → PATH」四档找它们，
不用配 PATH。也可以用 `DSH_PHONE_ADB` / `DSH_PHONE_SCRCPY` / `DSH_PHONE_FFMPEG` 直接指定路径。

winget 装 ffmpeg 有时会卡在下载进度条上（重定向输出时它不出声、也就一直等）。绕法是从 npm 拿现成二进制：

```
cd D:\deepseek\phone-eye
npm install --no-save @ffmpeg-installer/ffmpeg
mkdir "%LOCALAPPDATA%\dsh-phone-eye\bin"
copy node_modules\@ffmpeg-installer\win32-x64\ffmpeg.exe "%LOCALAPPDATA%\dsh-phone-eye\bin\"
```

（`%LOCALAPPDATA%\dsh-phone-eye\bin` 就是上面第二档，不需要再配环境变量。）

## 两条取图路径

**stream（推荐）** — scrcpy 的摄像头源，`--no-window --record` 录成内存流，再用 ffmpeg 抽最后一帧。

- 手机相册**不会**多出照片，没有快门声，没有震动。
- 手机上不写任何文件——scrcpy 传的是视频流。
- 走这条路之前会先把手机送回桌面：相机是独占资源，上一次调用留下的相机 App 会把它占住，
  这时 scrcpy 立刻退出、留下一个没有 moov atom 的碎 mp4，报错是 `moov atom not found`。
  先用 `am start -a android.intent.action.MAIN` 回桌面就没事了。
- 手机锁屏也能拍（scrcpy 走的是 USB 上的相机服务，不需要解锁界面）。

**screen（退路）** — 没有 ffmpeg 时：拉起相机 App 的预览界面，`adb exec-out screencap -p` 截屏。

- 相册也不会多出照片（截屏存在内存里，不落盘）。
- 但画面里有相机 UI：四周是按钮、取景框在中间，中间还可能盖着水印。
- 需要解锁屏幕。

`phone_shot` 自己选：三个程序都在就走 stream，否则走 screen，并在返回文本里写明用的是哪一种。

## 返回什么

一张图 + 一行文字：

```
PJE110 · 2026-11-26 21:48:12 · scrcpy back camera · 226 KB
用途：看清键盘布局
手机侧没有留下文件；本机临时文件已删除。
```

## 参数

| 名字 | 说明 |
|---|---|
| `note` | 这次拍是为了看什么，原话回显。不是必需，但有用——它会指出我当时想看什么。 |
| `keep` | `true` 时留一份在 `~/.dsh/phone-eye/kept/`（或 Config 里的 `keepDir`）。**默认不留**。 |
| `camera` | `back` / `front`。默认后置。 |
| `width` | 交出去那一帧的最大宽度，默认 1280。字小就调大，只为看个大概就调小。 |
| `seconds` | 录多久再抽帧，默认 2。太短会抽到暗帧。 |

## 三条故意的限制

1. **手机上不留文件。** 这不是配置项，是设计。要看的东西不该变成相册里的一张废照片。
2. **本机读完即删。** 临时目录在 `finally` 里删掉；只有 `keep: true` 才拷一份留到 `kept/`。
3. **抓不到就报错。** 没连手机、没授权、相机被占用，全都直接抛——不返回一张黑图让我去解释。

## 已知边界

- **只支持安卓。** iOS 得走别的路（快捷指令回传之类），没做。
- **一帧，不是视频。** 想看「刚才发生了什么」得反复调用；每次都是一个新的回合。
- **按快门这件事在真机上很别扭。** `input keyevent 27`（KEYCODE_CAMERA）在一加相机上完全没反应，必须从 `uiautomator dump` 里读出 `shutter_button` 的 bounds 再点坐标。这就是为什么 `lib/capture.mjs` 里有 `parseShutterBounds`。
- **锁屏、相机被占用、USB 掉线** 都会让调用失败；错误文本里写了该检查什么。
- **token 成本由 `width` 决定**，与手机像素无关。3072×4096 的原图对判断「键盘上有什么键」是浪费。

## 测试

```
node --test test/capture.test.mjs
```

9 条不需要手机：adb 输出解析、快门按钮中心点计算、二进制路径解析（环境变量 / 插件 bin 目录 / winget 带版本号目录 / PATH 兜底）。
另外 2 条编码自检（共 11 条）：扫自己的源码与文档，任何 BOM、非法 UTF-8、U+FFFD 都算失败——
这是被 PowerShell 的 `Set-Content` 反复坑过之后加的护栏。

## 实测

同一台 OnePlus（Android 16，1080×2376 逻辑分辨率）：

| 路径 | 一帧 | 交付大小 | 画面 |
|---|---|---|---|
| screen（无 ffmpeg） | 1080×2376 PNG | 1272 KB | 相机预览整屏，四周全是 UI 控件 |
| stream（scrcpy + ffmpeg） | 1280×960 JPEG | 62 KB | 只有画面，没有任何 UI |

两次都在 5 秒内完成（回桌面 0.6 s + 录 2 s + 抽帧 0.5 s 左右）。每次调用后手机相册条目数不变，
本机 `%TEMP%` 下没有残留目录——这两条是设计约束，不是巧合。

## 安装

DSH → Plugins → Add plugin → 选这个目录。
