# Mac 版构建与验证

在仓库根目录运行。需要 Xcode 命令行工具、带 Tk 的 Python 3.10 或更高版本，以及 PyInstaller 和 pysmb。使用独立的输出目录可以保留已有的本地构建。

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install pyinstaller pysmb
HAP_ARCH=arm64 HAP_DIST=dist/arm64 PYTHON=python sh tools/build_mac.sh
```

Intel 与 Apple Silicon 通用版要求 Python、Tk 及所有原生依赖都包含两种架构。

```sh
HAP_ARCH=universal2 HAP_DIST=dist/universal2 PYTHON=python sh tools/build_mac.sh
```

构建脚本默认设置 `HAP_MIN_OS=11.0`，调用系统 AudioToolbox 和 Accelerate 编译 [频谱组件](../../../tools/mac/spectrum.c)，并在打包后运行自检。自检可能访问本地网络。未提供开发者签名身份时，构建用于本地测试，未经 Apple 公证。

## 回归检查

```sh
python -m pip install pytest
NO_PROXY=localhost,127.0.0.1 python -m pytest -q tests/
node --test tests/web_refresh.test.mjs
HAP_GUI_SMOKE=1 "dist/arm64/HAP Manager.app/Contents/MacOS/HAP Manager"
```

最后一行适用于上面的 arm64 示例。通用版请替换输出路径。Node.js 仅用于前端测试，推荐 22 或更高版本。

- 用模拟设备检查重复点击、切歌期间的延迟响应、队列版本冲突、取消扫描以及外置盘不可用。
- 在测试歌单上检查真实设备的排序和模式同步。更改队列后请在播放器端确认，遇到超时先回读设备。
- 上线前仍需在 macOS 11 实机复核启动、系统音频解码和 Safari 显示。构建最低版本字段仅表示兼容目标。

实际用法见[中文说明](../../../README.zh-CN.md)。原型及设计稿用于讨论布局，功能边界以当前实现为准。
