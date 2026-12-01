/**
 * dsh-desktop-notify —— 宿主半：窗口前置 + 任务栏状态点
 *
 * 渲染进程做不到「把窗口提到前台」和「在任务栏图标上画点」：
 *  - 桌面端 preload 没有 focus/restore 或任务栏 overlay API；
 *  - Electron 收到 Windows toast 点击时只派发页面里的 JS click，自己从不 focus 窗口；
 *  - window.focus() 受 Blink 的 transient user activation 门控，不可靠；
 *  - 任务栏覆盖图标需要 ITaskbarList3.SetOverlayIcon，只能从宿主这一侧做
 *    （宿主进程是 Electron 主进程的直接子进程，用 ppid 就能找到主窗口句柄）。
 *
 * 为什么要常驻 PowerShell worker：Add-Type 每次编译 C# 约 6 秒，点击后等 6 秒不可接受。
 * 启动时编译一次并预生成三个状态点 HICON，之后每条指令只是往 stdin 写一行（毫秒级）。
 * 空闲 10 分钟自动退出释放内存；**只要状态点还亮着就不退出**，否则 HICON 随进程结束
 * 会被销毁、任务栏上的点会消失。
 *
 * 整个机制都是尽力而为：PowerShell 不存在 / 被策略拦住 / 窗口已关，都只记一条日志。
 *
 * 实现参考了 MIT 许可的开源项目 railgun20001/dsh-session-status-hub 的 lib/raise-window.js
 * （同样的 P/Invoke 组合与 worker 协议），按其许可保留出处。
 *
 * @module dsh-desktop-notify/raise-window
 */

import { spawn as nodeSpawn } from 'node:child_process'

/** 默认 PowerShell 可执行文件（Windows PowerShell 5.1，每台 Windows 都有）。 */
export const DEFAULT_POWERSHELL = 'powershell.exe'

/** worker 空闲多久自动退出（毫秒）。 */
export const DEFAULT_IDLE_SHUTDOWN_MS = 10 * 60 * 1000

/** 任务栏状态点的全部合法取值；`none` 表示清除。 */
export const OVERLAY_STATES = Object.freeze(['red', 'alert', 'green', 'none'])

/**
 * 判断一个值是否是合法的任务栏状态。
 * @param {unknown} value 待判断值。
 * @returns {boolean} 是否合法。
 */
export function isOverlayState(value) {
  return typeof value === 'string' && OVERLAY_STATES.includes(value)
}

/**
 * worker 脚本体。用 -EncodedCommand 投递（base64 的 UTF-16LE），不落临时文件、
 * 不需要 -ExecutionPolicy Bypass，stdin 也不会被脚本解析占用。
 *
 * 指令协议（一行一条）：
 *   - `raise:<pid>`             ：把该进程的主窗口提到前台
 *   - `overlay:<state>:<pid>`   ：设置 / 清除该进程窗口的任务栏状态点
 *   - `watch:<pid>`             ：开前台看门狗，之后每秒回一行 `FOCUS:<进程号>`（0 关闭）
 *   - `ping`                    ：空转（用于确认 worker 活着）
 */
export const WORKER_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090")]
public class DshTaskbarListCoClass { }

[ComImport, Guid("ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDshTaskbarList3 {
  [PreserveSig] int HrInit();
  [PreserveSig] int AddTab(IntPtr hwnd);
  [PreserveSig] int DeleteTab(IntPtr hwnd);
  [PreserveSig] int ActivateTab(IntPtr hwnd);
  [PreserveSig] int SetActiveAlt(IntPtr hwnd);
  [PreserveSig] int MarkFullscreenWindow(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] bool fFullscreen);
  [PreserveSig] int SetProgressValue(IntPtr hwnd, ulong ullCompleted, ulong ullTotal);
  [PreserveSig] int SetProgressState(IntPtr hwnd, int tbpFlags);
  [PreserveSig] int RegisterTab(IntPtr hwndTab, IntPtr hwndMDI);
  [PreserveSig] int UnregisterTab(IntPtr hwndTab);
  [PreserveSig] int SetTabOrder(IntPtr hwndTab, IntPtr hwndInsertBefore);
  [PreserveSig] int SetTabActive(IntPtr hwndTab, IntPtr hwndMDI, uint dwReserved);
  [PreserveSig] int ThumbBarAddButtons(IntPtr hwnd, uint cButtons, IntPtr pButtons);
  [PreserveSig] int ThumbBarUpdateButtons(IntPtr hwnd, uint cButtons, IntPtr pButtons);
  [PreserveSig] int ThumbBarSetImageList(IntPtr hwnd, IntPtr himl);
  [PreserveSig] int SetOverlayIcon(IntPtr hwnd, IntPtr hIcon, [MarshalAs(UnmanagedType.LPWStr)] string pszDescription);
  [PreserveSig] int SetThumbnailTooltip(IntPtr hwnd, [MarshalAs(UnmanagedType.LPWStr)] string pszTip);
  [PreserveSig] int SetThumbnailClip(IntPtr hwnd, IntPtr prcClip);
}

public class DshWinRaise {
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  private static IntPtr found;
  private static uint wanted;

  // 找出属于该进程的一个顶层窗口：优先可见的，其次隐藏的（窗口被收进托盘时也拿得到）。
  public static IntPtr Find(uint pid) {
    wanted = pid;
    found = IntPtr.Zero;
    EnumWindows(new EnumWindowsProc(Visit), IntPtr.Zero);
    return found;
  }

  private static bool Visit(IntPtr hWnd, IntPtr lParam) {
    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    if (pid != wanted) return true;
    if (GetWindow(hWnd, 4) != IntPtr.Zero) return true;   // GW_OWNER：跳过工具窗口
    if (GetWindowTextLength(hWnd) == 0) return true;      // 无标题的多半是隐藏辅助窗口
    if (IsWindowVisible(hWnd)) { found = hWnd; return false; }
    if (found == IntPtr.Zero) found = hWnd;
    return true;
  }

  // 当前前台窗口属于哪个进程；0 表示此刻没有前台窗口。
  // 「用户就在窗口里」必须由宿主自己判断：客户端半的 ack 请求一旦断掉，
  // 只靠页面发来的 visible/focus 上报，任务栏徽标就永远清不掉。
  public static int ForegroundPid() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return 0;
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return (int)pid;
  }

  // 把该进程的窗口提到前台；成功与否都返回，绝不抛。
  //
  // 调用顺序是实测出来的关键：AttachThreadInput 必须**先**执行，之后
  // ShowWindow / BringWindowToTop / SetForegroundWindow 才越过 Windows 前台锁。
  //
  // 窗口状态必须保留：ShowWindow(SW_RESTORE) 对**最大化**窗口的语义是「恢复成原始大小」，
  // 所以只在最小化时用 SW_RESTORE；最大化用 SW_SHOWMAXIMIZED；隐藏才 SW_SHOW。
  public static bool Raise(uint pid) {
    IntPtr target = Find(pid);
    if (target == IntPtr.Zero) return false;

    IntPtr fore = GetForegroundWindow();
    uint dummy;
    uint foreThread = GetWindowThreadProcessId(fore, out dummy);
    uint thisThread = GetCurrentThreadId();
    AttachThreadInput(thisThread, foreThread, true);
    if (IsIconic(target)) ShowWindow(target, 9);              // SW_RESTORE：仅最小化时还原
    else if (IsZoomed(target)) ShowWindow(target, 3);         // SW_SHOWMAXIMIZED：保持最大化
    else if (!IsWindowVisible(target)) ShowWindow(target, 5); // SW_SHOW：托盘隐藏时显示
    BringWindowToTop(target);
    bool ok = SetForegroundWindow(target);
    AttachThreadInput(thisThread, foreThread, false);
    return ok;
  }

  // 设置 / 清除任务栏覆盖图标（状态点）。hicon 为 IntPtr.Zero 表示清除。
  // 跨进程调用是可行的：ITaskbarList3 以 HWND 为目标，由 Explorer 侧绘制。
  public static bool SetOverlay(uint pid, IntPtr hicon, string description) {
    IntPtr target = Find(pid);
    if (target == IntPtr.Zero) return false;
    try {
      IDshTaskbarList3 list = (IDshTaskbarList3)new DshTaskbarListCoClass();
      if (list.HrInit() != 0) return false;
      return list.SetOverlayIcon(target, hicon, description ?? "") == 0;
    } catch {
      return false;
    }
  }
}
'@

# 预生成三个状态点图标。它们是 HICON 句柄，必须一直活到 worker 退出；
# 因此放在 script 作用域里，而不是每次命令创建后丢掉。
Add-Type -AssemblyName System.Drawing
# 64x64 画布 + GDI+ 抗锯齿：任务栏会把整张图缩到约 17px，源图够大才有干净边缘。
# 造型 = Codex 式数字徽标：实心圆盘（竖向微渐变 + 深色描边 + 顶部高光）+ 白色粗体数字。
# label：数字（1..9）或 '9+'；'!' 表示出错；'check' 画对勾。scale 用于「呼吸」脉冲帧。
# alert = 「有决定等你」：Codex 那种黑底白字徽标；red/green 仍用彩色底。
# edge 是描边 ARGB 四段；黑底在深色图标上靠浅色描边立住。
$script:palette = @{
  red   = @{ top = '#FF6B6B'; bottom = '#D92D20'; edge = '52,0,0,0'; glow = 80 }
  alert = @{ top = '#43434B'; bottom = '#0E0E11'; edge = '86,255,255,255'; glow = 42 }
  green = @{ top = '#5BE38A'; bottom = '#12995A'; edge = '52,0,0,0'; glow = 80 }
}
$script:iconCache = @{}

function New-DshBadgeIcon([string]$state, [string]$label, [double]$scale) {
  $key = "$state|$label|$scale"
  if ($script:iconCache.ContainsKey($key)) { return $script:iconCache[$key] }
  $pair = $script:palette[$state]
  $diameter = 54.0 * $scale
  $offset = (64.0 - $diameter) / 2.0
  $bmp = New-Object System.Drawing.Bitmap 64, 64
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $rect = New-Object System.Drawing.RectangleF $offset, $offset, $diameter, $diameter
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddEllipse($rect)
  $top = [System.Drawing.ColorTranslator]::FromHtml($pair.top)
  $bottom = [System.Drawing.ColorTranslator]::FromHtml($pair.bottom)
  $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, $top, $bottom, ([System.Drawing.Drawing2D.LinearGradientMode]::Vertical)
  $g.FillPath($brush, $path)
  $edgeParts = $pair.edge.Split(',')
  $edgeColor = [System.Drawing.Color]::FromArgb([int]$edgeParts[0], [int]$edgeParts[1], [int]$edgeParts[2], [int]$edgeParts[3])
  $edge = New-Object System.Drawing.Pen $edgeColor, ([float](1.6 * $scale))
  $g.DrawEllipse($edge, $rect)
  $glow = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb([int]$pair.glow, 255, 255, 255))
  $g.FillEllipse($glow, [float]($offset + 12 * $scale), [float]($offset + 7 * $scale), [float](30 * $scale), [float](18 * $scale))
  $center = 32.0
  if ($label -eq 'check') {
    $checkPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), ([float](6.5 * $scale))
    $checkPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $checkPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $checkPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $pts = [System.Drawing.PointF[]]@(
      (New-Object System.Drawing.PointF ([float]($center - 13 * $scale)), ([float]($center + 1 * $scale))),
      (New-Object System.Drawing.PointF ([float]($center - 4 * $scale)), ([float]($center + 10 * $scale))),
      (New-Object System.Drawing.PointF ([float]($center + 13 * $scale)), ([float]($center - 9 * $scale)))
    )
    $g.DrawLines($checkPen, $pts)
    $checkPen.Dispose()
  } elseif ($label -ne '') {
    $size = 36.0
    if ($label.Length -gt 1) { $size = 26.0 }
    $font = New-Object System.Drawing.Font 'Segoe UI', ([float]($size * $scale)), ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
    $fmt = New-Object System.Drawing.StringFormat
    $fmt.Alignment = [System.Drawing.StringAlignment]::Center
    $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
    $ink = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
    $box = New-Object System.Drawing.RectangleF 0, -2, 64, 64
    $g.DrawString($label, $font, $ink, $box, $fmt)
    $font.Dispose()
    $ink.Dispose()
  }
  $g.Dispose()
  $brush.Dispose()
  $edge.Dispose()
  $glow.Dispose()
  $icon = $bmp.GetHicon()
  $script:iconCache[$key] = $icon
  return $icon
}

# Add-Type 失败在 SilentlyContinue 下是「非终止错误」——脚本会继续往下跑，
# 于是表面上 READY 了、实际所有 Win32 调用都会静默失败。这里必须显式验一次类型。
if (-not ('DshWinRaise' -as [type])) {
  [Console]::Out.WriteLine('FAILED:add-type')
  [Console]::Out.Flush()
  exit 1
}

[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
# 前台看门狗：收到 watch:<pid> 后每秒报一行 FOCUS:<前台进程号>，宿主据此判断
# 「用户是不是已经回到窗口前」。读 stdin 改成带超时的异步读，才能腾出时间轮询。
$script:watchPid = 0
$script:pendingRead = $null
while ($true) {
  if ($null -eq $script:pendingRead) {
    $script:pendingRead = [Console]::In.ReadLineAsync()
  }
  $waitMs = 1000
  if ($script:watchPid -le 0) { $waitMs = 60000 }
  $gotLine = $false
  try { $gotLine = $script:pendingRead.Wait($waitMs) } catch { $gotLine = $true }
  if (-not $gotLine) {
    if ($script:watchPid -gt 0) {
      [Console]::Out.WriteLine('FOCUS:' + [DshWinRaise]::ForegroundPid())
      [Console]::Out.Flush()
    }
    continue
  }
  $line = $script:pendingRead.Result
  $script:pendingRead = $null
  if ($null -eq $line) { break }
  if ($line -match '^overlay:([a-z]+):([^:]*):([01]):([0-9]+)$') {
    $state = $Matches[1]
    $label = $Matches[2]
    $pulse = $Matches[3]
    $target = [uint32]$Matches[4]
    $ok = $false
    if ($state -eq 'none' -or -not $script:palette.ContainsKey($state)) {
      $ok = [DshWinRaise]::SetOverlay($target, [IntPtr]::Zero, '')
    } else {
      if ($pulse -eq '1') {
        # 呼吸一下：先放大再回落，让"刚有动静"这件事在余光里也能看见。
        foreach ($scale in @(0.55, 0.72, 0.9, 1.12, 1.0)) {
          $frame = New-DshBadgeIcon $state $label ([double]$scale)
          [void][DshWinRaise]::SetOverlay($target, $frame, "DeepSeek Harness $state")
          Start-Sleep -Milliseconds 55
        }
      }
      $icon = New-DshBadgeIcon $state $label 1.0
      $ok = [DshWinRaise]::SetOverlay($target, $icon, "DeepSeek Harness $state")
    }
    [Console]::Out.WriteLine('OVERLAY:' + $state + ':' + $ok)
    [Console]::Out.Flush()
    continue
  }
  if ($line -match '^overlay:(red|alert|green|none):([0-9]+)$') {
    $state = $Matches[1]
    $target = [uint32]$Matches[2]
    $ok = $false
    if ($state -eq 'none') {
      $ok = [DshWinRaise]::SetOverlay($target, [IntPtr]::Zero, '')
    } else {
      $ok = [DshWinRaise]::SetOverlay($target, (New-DshBadgeIcon $state '' 1.0), "DeepSeek Harness $state")
    }
    [Console]::Out.WriteLine('OVERLAY:' + $state + ':' + $ok)
    [Console]::Out.Flush()
    continue
  }
  if ($line -match '^raise:([0-9]+)$') {
    $ok = [DshWinRaise]::Raise([uint32]$Matches[1])
    [Console]::Out.WriteLine("RAISE:$ok")
    [Console]::Out.Flush()
    continue
  }
  if ($line -eq 'ping') {
    [Console]::Out.WriteLine('PONG')
    [Console]::Out.Flush()
    continue
  }
  if ($line -match '^watch:([0-9]+)$') {
    $script:watchPid = [int]$Matches[1]
    [Console]::Out.WriteLine('WATCH:' + $script:watchPid)
    # 立刻回一帧前台进程，别让第一秒的空窗影响「回到窗口」的判断。
    if ($script:watchPid -gt 0) {
      [Console]::Out.WriteLine('FOCUS:' + [DshWinRaise]::ForegroundPid())
    }
    [Console]::Out.Flush()
  }
}
`

/** 去掉缩进与空行，给 -EncodedCommand 留出命令行长度余量。 */
function compactWorkerScript(source) {
  return source
    .split(/\r?\n/)
    .map((line) => line.replace(/^[ \t]+/, ''))
    .filter((line) => line.trim() !== '')
    .join('\n')
}

/**
 * 创建窗口前置 / 任务栏状态器。
 *
 * @param {object} [options] 注入点（单测靠它替换 spawn）。
 * @param {typeof nodeSpawn} [options.spawn] 进程创建函数。
 * @param {string} [options.powershellPath] PowerShell 可执行文件路径。
 * @param {number} [options.idleShutdownMs] 空闲多久自动退出 worker；0 表示不自动退出。
 * @param {(message: string, error?: unknown) => void} [options.onWarn] 告警回调。
 * @returns {{
 *   raise: (pid: number) => boolean,
 *   warmup: () => boolean,
 *   overlay: (state: string, pid: number) => boolean,
 *   watch: (pid: number) => boolean,
 *   onFocus: (listener: (pid: number) => void) => () => void,
 *   foregroundPid: () => (number|null),
 *   shutdown: () => void,
 *   dispose: () => void,
 *   isRunning: () => boolean,
 *   isReady: () => boolean,
 *   overlayState: () => string,
 * }} 前置 / 状态器接口。
 */
export function createWindowRaiser(options = {}) {
  const {
    spawn = nodeSpawn,
    powershellPath = DEFAULT_POWERSHELL,
    idleShutdownMs = DEFAULT_IDLE_SHUTDOWN_MS,
    onWarn = () => {},
  } = options

  // Windows 的 CreateProcess 命令行上限是 32767 字符；脚本源码经 UTF-16LE→Base64
  // 会膨胀到约 2.67 倍（12.3k → 32.8k），正好越界，worker 会「无声」启动失败。
  // 去掉缩进和空行后压到 ~11.5k（Base64 ~30.8k），留出余量。
  const encoded = Buffer.from(compactWorkerScript(WORKER_SCRIPT), 'utf16le').toString('base64')
  let child = null
  let idleTimer = null
  let ready = false
  let disposed = false
  let failedOnce = false
  /** 最近一次启动 worker 的失败原因（PowerShell 起不来时 /ping 里能直接看到）。 */
  let lastStartError = ''
  /** 当前任务栏状态；`none` 表示没有状态点。 */
  let currentOverlay = 'none'
  /** 正在盯的前台进程号；0 表示看门狗没开。 */
  let watchedPid = 0
  /** worker 最近一次报上来的前台进程号（诊断用）。 */
  let foregroundPid = null
  /** 收到过多少条 `FOCUS:` 上报（诊断用）。 */
  let focusTicks = 0
  /** worker stderr 最近一段（诊断用）。 */
  let lastStderr = ''
  /** 前台进程变化的订阅者。 */
  const focusListeners = new Set()
  /** stdout 行缓冲（PowerShell 一次 write 可能不是一整行）。 */
  let stdoutBuffer = ''
  /** 最近一条 worker 回复，便于诊断。 */
  let lastReply = ''
  /** 等某条回复的等待者。 */
  const waiters = []

  /** 收一行 worker 输出。 */
  const consumeLine = (line) => {
    if (line === '') return
    if (line.startsWith('FOCUS:')) {
      const pid = Number.parseInt(line.slice(6), 10)
      if (Number.isInteger(pid) && pid >= 0) {
        focusTicks += 1
        foregroundPid = pid
        for (const listener of focusListeners) {
          try {
            listener(pid)
          } catch (error) {
            onWarn('[desktop-notify] 前台回调出错', error)
          }
        }
      }
      return
    }
    lastReply = line
    if (line === 'READY') {
      ready = true
      return
    }
    if (line.startsWith('FAILED')) {
      ready = false
      if (!failedOnce) {
        failedOnce = true
        onWarn(`[desktop-notify] PowerShell worker 初始化失败：${line}`)
      }
      return
    }
    for (const waiter of waiters.slice()) {
      if (!waiter.pattern.test(line)) continue
      const index = waiters.indexOf(waiter)
      if (index >= 0) waiters.splice(index, 1)
      waiter.resolve(line)
    }
  }

  /** 起 worker（幂等）。 */
  const start = () => {
    if (disposed || child !== null) return child !== null
    lastStartError = ''
    try {
      child = spawn(powershellPath, [
        '-NoProfile',
        '-NonInteractive',
        '-NoLogo',
        '-WindowStyle', 'Hidden',
        '-EncodedCommand', encoded,
      ], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      child = null
      lastStartError = String(error)
      if (!failedOnce) {
        failedOnce = true
        onWarn('[desktop-notify] 无法启动 PowerShell，点击通知将只打开页面、不前置窗口', error)
      }
      return false
    }

    child.on?.('error', (error) => {
      lastStartError = String(error)
      if (!failedOnce) {
        failedOnce = true
        onWarn('[desktop-notify] PowerShell worker 启动失败', error)
      }
      child = null
      ready = false
    })
    child.on?.('exit', () => {
      child = null
      ready = false
    })
    // 把 PowerShell 的报错留下来，FOCUS 这类静默失败才有迹可循。
    child.stderr?.on?.('data', (chunk) => {
      lastStderr = (lastStderr + String(chunk)).slice(-4096)
    })
    // READY 打印后就说明 C# 编译完了；之后每条指令都是毫秒级。
    child.stdout?.on?.('data', (chunk) => {
      stdoutBuffer += String(chunk)
      let index = stdoutBuffer.indexOf('\n')
      while (index >= 0) {
        const line = stdoutBuffer.slice(0, index).replace(/\r$/, '').trim()
        stdoutBuffer = stdoutBuffer.slice(index + 1)
        consumeLine(line)
        index = stdoutBuffer.indexOf('\n')
      }
    })
    return true
  }

  /** 空闲到点就退出，别让一个 PowerShell 常驻占内存；状态点亮着或看门狗开着时不退出。 */
  const armIdleTimer = () => {
    if (idleShutdownMs <= 0) return
    if (currentOverlay !== 'none') return
    if (watchedPid > 0) return
    if (idleTimer !== null) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      idleTimer = null
      shutdown()
    }, idleShutdownMs)
  }

  /** 关掉 worker（幂等）。 */
  const shutdown = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    const running = child
    child = null
    ready = false
    if (running === null) return
    try {
      running.stdin?.end?.()
    } catch {
      /* 已经关了 */
    }
    try {
      running.kill?.()
    } catch {
      /* 已经退了 */
    }
  }

  /** 写一行指令；失败只告警一次。 */
  const write = (line) => {
    if (disposed) return false
    if (!start()) return false
    try {
      child.stdin?.write?.(`${line}\n`)
    } catch (error) {
      if (!failedOnce) {
        failedOnce = true
        onWarn('[desktop-notify] 向 PowerShell worker 写入失败', error)
      }
      return false
    }
    return true
  }

  return {
    /**
     * 把某个进程的主窗口提到前台（尽力而为）。
     * @param {number} processId 目标进程（桌面端就是宿主进程的父进程）。
     * @returns {boolean} 指令是否已交给 worker。
     */
    raise(processId) {
      if (!Number.isInteger(processId) || processId <= 0) return false
      const ok = write(`raise:${processId}`)
      if (ok) armIdleTimer()
      return ok
    },

    /** 预热：提前付掉 Add-Type 的编译时间，别让第一次点击等 6 秒。 */
    warmup() {
      if (disposed) return false
      const started = start()
      if (started) armIdleTimer()
      return started
    },

    /**
     * 打开 / 关闭前台看门狗：worker 每秒报一次 `FOCUS:<前台进程号>`。
     * @param {number} processId 只关心等于它的前台进程；传 0 关闭。
     * @returns {boolean} 指令是否已交给 worker。
     */
    watch(processId) {
      const pid = Number.isInteger(processId) && processId > 0 ? processId : 0
      if (pid === 0) {
        watchedPid = 0
        if (child !== null) write('watch:0')
        armIdleTimer()
        return true
      }
      if (disposed) return false
      if (!start()) return false
      watchedPid = pid
      if (idleTimer !== null) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      return write(`watch:${pid}`)
    },

    /**
     * 订阅「前台窗口现在属于哪个进程」。
     * @param {(pid: number) => void} listener 回调。
     * @returns {() => void} 退订。
     */
    onFocus(listener) {
      if (typeof listener !== 'function') return () => {}
      focusListeners.add(listener)
      return () => {
        focusListeners.delete(listener)
      }
    },

    /** @returns {number|null} 最近一次上报的前台进程号（诊断用）。 */
    foregroundPid: () => foregroundPid,

    /** @returns {number} 收到过多少条 FOCUS 上报（诊断用）。 */
    focusTicks: () => focusTicks,

    /** @returns {string} worker stderr 最近一段（诊断用）。 */
    lastStderr: () => lastStderr,

    /** @returns {string} 最近一次启动 worker 的失败原因（诊断用）。 */
    startError: () => lastStartError,

    /**
     * 设置 / 清除任务栏状态点。
     * @param {string} state `red` | `alert` | `green` | `none`。
     * @param {number} processId 目标进程（桌面端就是宿主进程的父进程）。
     * @returns {boolean} 指令是否已交给 worker。
     */
    overlay(state, processId, label = '', pulse = false) {
      if (!isOverlayState(state)) return false
      if (!Number.isInteger(processId) || processId <= 0) return false
      const ok = write(`overlay:${state}:${label}:${pulse ? '1' : '0'}:${processId}`)
      if (!ok) return false
      currentOverlay = state
      if (state === 'none') armIdleTimer()
      else if (idleTimer !== null) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      return true
    },

    shutdown,

    /** @returns {string} 最近一条 worker 输出（诊断用）。 */
    lastReply: () => lastReply,

    /**
     * 等 worker 回一条匹配 pattern 的输出。
     * @param {RegExp} pattern 期望的回复。
     * @param {number} [timeoutMs] 超时（毫秒）。
     * @returns {Promise<string|null>} 匹配到的行，或 null。
     */
    waitFor(pattern, timeoutMs = 1500) {
      if (disposed) return Promise.resolve(null)
      return new Promise((resolve) => {
        let settled = false
        const wrapped = (line) => finish(line)
        const timer = setTimeout(() => finish(null), timeoutMs)
        const finish = (value) => {
          if (settled) return
          settled = true
          const index = waiters.findIndex((item) => item.resolve === wrapped)
          if (index >= 0) waiters.splice(index, 1)
          clearTimeout(timer)
          resolve(value)
        }
        waiters.push({ pattern, resolve: wrapped })
      })
    },

    /** 卸载：清掉状态点、关 worker 并拒绝后续调用。 */
    dispose() {
      watchedPid = 0
      focusListeners.clear()
      if (currentOverlay !== 'none' && child !== null) {
        const target = resolveTargetProcessId()
        if (target !== undefined) {
          try {
            child.stdin?.write?.(`overlay:none:${target}\n`)
          } catch {
            /* 尽力而为 */
          }
        }
      }
      disposed = true
      shutdown()
    },

    /** @returns {boolean} worker 是否在跑。 */
    isRunning: () => child !== null,
    /** @returns {boolean} worker 是否已经编译完成、可以秒回。 */
    isReady: () => ready,
    /** @returns {string} 当前任务栏状态。 */
    overlayState: () => currentOverlay,
  }
}

/**
 * 解析「要操作窗口的进程号」。
 *
 * 宿主进程是 Electron 主进程的直接子进程，因此默认目标就是父进程。
 * @param {object} [proc] 类似 process 的对象。
 * @returns {number|undefined} 目标进程号。
 */
export function resolveTargetProcessId(proc = globalThis.process) {
  const ppid = proc?.ppid
  return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined
}
