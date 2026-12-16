// 原生电脑控制驱动：不依赖任何第三方工具，直接调用系统能力模拟鼠标键盘并截图。
// - macOS：JXA（CGEvent 事件、screencapture 截图、sips 缩放并转成 JPEG）
// - Windows：PowerShell + C# P/Invoke（SetCursorPos / mouse_event / SendInput / CopyFromScreen）
// 坐标统一为截图上的像素坐标（macOS 输出会缩放到逻辑点，保证截图坐标 = 鼠标事件坐标）。
// 实际运行时用一个常驻的系统脚本进程处理所有请求（只启动一次，省掉每次调用的进程冷启动和脚本编译），
// 脚本退出或空闲一段时间后自动关闭，下次请求再启动。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAC_FLAGS, macFlags, macKey, macTypeChar, parseKeyCombo, winKey, winMods } from './keys.ts';
import type { ComputerButton, ComputerStep } from './steps.ts';

export type ExecResult = { stdout: string; stderr: string; code: number };
export type ExecFn = (cmd: string, args: string[], opts?: { timeoutMs?: number }) => Promise<ExecResult>;

export type NativePlatform = 'darwin' | 'win32' | 'linux';
export type NativeStatus = {
  supported: boolean;
  platform: NativePlatform;
  screen: { width: number; height: number; scale: number } | null;
  /** macOS 辅助功能权限；Windows 恒为 true（无需授权）；不支持的平台为 null */
  accessibility: boolean | null;
  frontmost?: string;
  apps?: string[];
  note?: string;
};

export type WindowInfo = { app: string; title: string };
export type WindowList = { windows: WindowInfo[]; apps: string[]; accessible: boolean };
export type Screenshot = { png: Buffer; width: number; height: number; scale: number; mimeType?: 'image/png' | 'image/jpeg' };

export type MacOp =
  | { op: 'move'; x: number; y: number }
  | { op: 'click'; x: number; y: number; button: ComputerButton; double: boolean }
  | { op: 'drag'; x: number; y: number; toX: number; toY: number; button: 'left' | 'right' }
  | { op: 'scroll'; x?: number; y?: number; dy: number; dx: number }
  | { op: 'typeKeys'; keys: { code: number; shift: boolean }[] }
  | { op: 'paste'; text: string }
  | { op: 'press'; code: number; flags: number }
  | { op: 'wait'; ms: number }
  | { op: 'focus'; app: string };

export type WinOp =
  | { op: 'move'; x: number; y: number }
  | { op: 'click'; x: number; y: number; button: ComputerButton; double: boolean }
  | { op: 'drag'; x: number; y: number; toX: number; toY: number; button: 'left' | 'right' }
  | { op: 'scroll'; x?: number; y?: number; dy: number; dx: number }
  | { op: 'type'; text: string }
  | { op: 'press'; mods: number[]; code: number }
  | { op: 'wait'; ms: number }
  | { op: 'focus'; app: string };

export const MAC_PERMISSION_MSG =
  '没有辅助功能权限，无法控制鼠标和键盘。请到「系统设置 → 隐私与安全性 → 辅助功能」里允许 Kaze（开发模式下是启动它的终端），然后重试。';
export const MAC_SCREEN_MSG =
  '没有屏幕录制权限，无法截取屏幕。请到「系统设置 → 隐私与安全性 → 屏幕录制」里允许 Kaze（开发模式下是启动它的终端），然后重试。';

const MAX_TYPED_KEYS = 600;

export function lowerMacSteps(steps: ComputerStep[]): MacOp[] {
  const ops: MacOp[] = [];
  for (const s of steps) {
    switch (s.action) {
      case 'move':
        ops.push({ op: 'move', x: s.x, y: s.y });
        break;
      case 'click':
        ops.push({ op: 'click', x: s.x, y: s.y, button: s.button ?? 'left', double: !!s.double });
        break;
      case 'drag':
        ops.push({ op: 'drag', x: s.x, y: s.y, toX: s.to_x, toY: s.to_y, button: s.button === 'right' ? 'right' : 'left' });
        break;
      case 'scroll':
        ops.push({ op: 'scroll', ...(s.x !== undefined && s.y !== undefined ? { x: s.x, y: s.y } : {}), dy: s.delta_y ?? 0, dx: s.delta_x ?? 0 });
        break;
      case 'type': {
        const keys: { code: number; shift: boolean }[] = [];
        let typable = s.text.length <= MAX_TYPED_KEYS;
        if (typable) {
          for (const ch of s.text) {
            const k = macTypeChar(ch);
            if (!k) { typable = false; break; }
            keys.push(k);
          }
        }
        if (typable) ops.push({ op: 'typeKeys', keys });
        else ops.push({ op: 'paste', text: normalizeNewlines(s.text) });
        break;
      }
      case 'press': {
        const { key, mods } = parseKeyCombo(s.key);
        const k = macKey(key);
        if (!k) throw new Error(`不支持的按键：${s.key}`);
        let flags = macFlags(mods);
        if (k.shift) flags |= MAC_FLAGS.shift;
        if (/^[A-Z]$/.test(s.key.trim()) && !(flags & MAC_FLAGS.shift)) flags |= MAC_FLAGS.shift;
        ops.push({ op: 'press', code: k.code, flags });
        break;
      }
      case 'wait':
        ops.push({ op: 'wait', ms: s.ms });
        break;
      case 'focus':
        ops.push({ op: 'focus', app: s.app });
        break;
    }
  }
  return ops;
}

export function lowerWinSteps(steps: ComputerStep[]): WinOp[] {
  const ops: WinOp[] = [];
  for (const s of steps) {
    switch (s.action) {
      case 'move':
        ops.push({ op: 'move', x: s.x, y: s.y });
        break;
      case 'click':
        ops.push({ op: 'click', x: s.x, y: s.y, button: s.button ?? 'left', double: !!s.double });
        break;
      case 'drag':
        ops.push({ op: 'drag', x: s.x, y: s.y, toX: s.to_x, toY: s.to_y, button: s.button === 'right' ? 'right' : 'left' });
        break;
      case 'scroll':
        ops.push({ op: 'scroll', ...(s.x !== undefined && s.y !== undefined ? { x: s.x, y: s.y } : {}), dy: s.delta_y ?? 0, dx: s.delta_x ?? 0 });
        break;
      case 'type':
        ops.push({ op: 'type', text: normalizeNewlines(s.text) });
        break;
      case 'press': {
        const { key, mods } = parseKeyCombo(s.key);
        const k = winKey(key);
        if (!k) throw new Error(`不支持的按键：${s.key}`);
        const m = winMods(mods);
        const needShift = !!k.shift || (/^[A-Z]$/.test(s.key.trim()) && !m.includes(0x10));
        if (needShift && !m.includes(0x10)) m.unshift(0x10);
        ops.push({ op: 'press', mods: m, code: k.vk });
        break;
      }
      case 'wait':
        ops.push({ op: 'wait', ms: s.ms });
        break;
      case 'focus':
        ops.push({ op: 'focus', app: s.app });
        break;
    }
  }
  return ops;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const MAC_SCRIPT = String.raw`
ObjC.import('Cocoa');
ObjC.import('CoreGraphics');
ObjC.import('AppKit');
ObjC.import('Foundation');

// 两种用法：传 payload 文件路径时处理一次就退出（单次调用）；不带参数时从 stdin 逐行读 JSON 请求、逐行写 JSON 响应（常驻）。
function macHandle(payload) {
  var mode = payload.mode || 'run';
  if (mode === 'status') return macStatus();
  if (mode === 'windows') return macWindows();
  if (mode === 'run') return macRun(payload.ops || []);
  if (mode === 'screenshot') return macScreenshot(payload);
  return { ok: false, error: 'unknown mode: ' + mode };
}

function macHandleSafe(line) {
  var id;
  try {
    var payload = JSON.parse(line);
    id = payload.id;
    var out = macHandle(payload);
    if (id !== undefined && id !== null) out.id = id;
    return out;
  } catch (e) {
    var r = { ok: false, error: String(e && e.message ? e.message : e) };
    if (id !== undefined && id !== null) r.id = id;
    return r;
  }
}

function run(argv) {
  if (argv && argv.length > 0 && argv[0]) {
    try {
      var raw = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null);
      return JSON.stringify(macHandle(JSON.parse(ObjC.unwrap(raw))));
    } catch (e) {
      return JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) });
    }
  }
  var input = $.NSFileHandle.fileHandleWithStandardInput;
  var output = $.NSFileHandle.fileHandleWithStandardOutput;
  var buf = '';
  while (true) {
    var data = input.availableData;
    var len = data ? Number(data.length) : 0;
    if (!len) break;
    var chunk = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
    buf += chunk || '';
    var idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      var line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      var reply = macHandleSafe(line);
      output.writeData($.NSString.stringWithString(JSON.stringify(reply) + '\n').dataUsingEncoding($.NSUTF8StringEncoding));
    }
  }
  return '';
}

function macScreenshot(p) {
  var info = macStatus();
  if (!info.screen) throw new Error('无法获取屏幕尺寸');
  var w = info.screen.width, h = info.screen.height, scale = info.screen.scale;
  var png = p.path, jpg = p.jpgPath;
  var cap = $.NSTask.alloc.init;
  cap.launchPath = '/usr/sbin/screencapture';
  cap.arguments = ['-x', '-t', 'png', png];
  try { cap.launch; } catch (e) { return { ok: false, error: 'SCREEN_FAILED' }; }
  cap.waitUntilExit;
  var fm = $.NSFileManager.defaultManager;
  if (Number(cap.terminationStatus) !== 0 || !fm.fileExistsAtPath(png)) return { ok: false, error: 'SCREEN_FAILED' };
  var conv = $.NSTask.alloc.init;
  conv.launchPath = '/usr/bin/sips';
  // Retina 截图是像素尺寸，一步缩放回逻辑点并转成 JPEG（体积约为 PNG 的 1/3，模型上传更快）
  conv.arguments = ['-s', 'format', 'jpeg', '-s', 'formatOptions', '75', '-z', String(h), String(w), png, '--out', jpg];
  try { conv.launch; conv.waitUntilExit; } catch (e2) {}
  if (fm.fileExistsAtPath(jpg)) return { ok: true, width: w, height: h, scale: scale, mime: 'image/jpeg', path: jpg };
  return { ok: true, width: w, height: h, scale: scale, mime: 'image/png', path: png };
}

function macStatus() {
  var s = $.NSScreen.mainScreen;
  var f = s.frame;
  var out = {
    screen: { width: Math.round(f.size.width), height: Math.round(f.size.height), scale: s.backingScaleFactor },
    accessibility: !!$.AXIsProcessTrusted()
  };
  var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (front) out.frontmost = ObjC.unwrap(front.localizedName) || '';
  return out;
}

function macWindows() {
  // 用 CoreGraphics 的窗口列表：不需要启动 System Events、不发 Apple Events（快很多），标题需要屏幕录制权限
  var list = $.CGWindowListCopyWindowInfo(17, 0);
  var arr = ObjC.deepUnwrap(ObjC.castRefToObject(list)) || [];
  var windows = [];
  var apps = [];
  var titled = false;
  for (var i = 0; i < arr.length; i++) {
    var w = arr[i];
    if (!w || w.kCGWindowLayer !== 0) continue;
    var owner = w.kCGWindowOwnerName || '';
    if (!owner) continue;
    var title = w.kCGWindowName || '';
    if (title) titled = true;
    if (apps.indexOf(owner) < 0) apps.push(owner);
    windows.push({ app: owner, title: title });
  }
  return { windows: windows, apps: apps, accessible: titled || windows.length === 0 };
}

function macRun(ops) {
  if (!$.AXIsProcessTrusted()) {
    return { ok: false, error: 'NO_ACCESSIBILITY' };
  }
  var kHID = 0;
  var SHIFT = 131072;
  var CMD = 1048576;
  var DOWN = { left: 1, right: 3, middle: 25 };
  var UP = { left: 2, right: 4, middle: 26 };
  var DRAG = { left: 6, right: 7, middle: 27 };
  var BTN = { left: 0, right: 1, middle: 2 };
  var sys = Application.currentApplication();
  sys.includeStandardAdditions = true;

  function mouse(type, x, y, button, flags, click) {
    var ev = $.CGEventCreateMouseEvent(null, type, $.CGPointMake(x, y), button);
    if (flags) $.CGEventSetFlags(ev, flags);
    if (click) $.CGEventSetIntegerValueField(ev, 1, click);
    $.CGEventPost(kHID, ev);
  }
  function key(code, flags, down) {
    var ev = $.CGEventCreateKeyboardEvent(null, code, down);
    if (flags) $.CGEventSetFlags(ev, flags);
    $.CGEventPost(kHID, ev);
  }
  function press(code, flags) {
    key(code, flags, true);
    delay(0.015);
    key(code, flags, false);
    delay(0.015);
  }
  function paste(text) {
    var saved = null;
    try { saved = sys.theClipboard(); } catch (e) { saved = null; }
    sys.setTheClipboardTo(text);
    delay(0.08);
    press(9, CMD);
    delay(0.35);
    try {
      if (typeof saved === 'string' && saved.length) sys.setTheClipboardTo(saved);
    } catch (e4) {}
  }
  function focus(app) {
    var running = $.NSWorkspace.sharedWorkspace.runningApplications;
    var lower = app.toLowerCase();
    var target = null;
    for (var i = 0; i < running.count; i++) {
      var r = running.objectAtIndex(i);
      var n = ObjC.unwrap(r.localizedName) || '';
      if (n.toLowerCase() === lower || n.toLowerCase().indexOf(lower) >= 0) { target = r; break; }
    }
    if (!target) throw new Error('没有找到正在运行的应用「' + app + '」');
    target.activateWithOptions(2);
    delay(0.2);
  }

  for (var k = 0; k < ops.length; k++) {
    var op = ops[k];
    if (op.op === 'move') {
      mouse(5, op.x, op.y, 0);
      delay(0.02);
    } else if (op.op === 'click') {
      var btn = BTN[op.button] || 0;
      mouse(5, op.x, op.y, 0);
      delay(0.03);
      var times = op.double ? 2 : 1;
      for (var t = 1; t <= times; t++) {
        mouse(DOWN[op.button], op.x, op.y, btn, 0, t);
        delay(0.04);
        mouse(UP[op.button], op.x, op.y, btn, 0, t);
        delay(0.06);
      }
    } else if (op.op === 'drag') {
      var dbtn = BTN[op.button] || 0;
      mouse(5, op.x, op.y, 0);
      delay(0.04);
      mouse(DOWN[op.button], op.x, op.y, dbtn);
      delay(0.06);
      var n = 14;
      for (var s = 1; s <= n; s++) {
        mouse(DRAG[op.button], op.x + (op.toX - op.x) * s / n, op.y + (op.toY - op.y) * s / n, dbtn);
        delay(0.015);
      }
      mouse(UP[op.button], op.toX, op.toY, dbtn);
      delay(0.05);
    } else if (op.op === 'scroll') {
      if (op.x !== undefined) { mouse(5, op.x, op.y, 0); delay(0.03); }
      var sev = $.CGEventCreateScrollWheelEvent(null, 1, 2, -op.dy, -op.dx);
      $.CGEventPost(kHID, sev);
      delay(0.03);
    } else if (op.op === 'typeKeys') {
      for (var c = 0; c < op.keys.length; c++) {
        var kc = op.keys[c];
        key(kc.code, kc.shift ? SHIFT : 0, true);
        delay(0.006);
        key(kc.code, kc.shift ? SHIFT : 0, false);
        delay(0.006);
      }
    } else if (op.op === 'paste') {
      paste(op.text);
    } else if (op.op === 'press') {
      press(op.code, op.flags);
    } else if (op.op === 'wait') {
      delay(Math.min(10, Math.max(0.05, op.ms / 1000)));
    } else if (op.op === 'focus') {
      focus(op.app);
    }
  }
  return { ok: true };
}
`;

const WIN_SCRIPT = String.raw`
param([string]$PayloadPath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class KazeNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  public static void TypeText(string text) {
    foreach (char c in text) {
      if (c == '\r') continue;
      if (c == '\n') { Tap(0x0D); System.Threading.Thread.Sleep(12); continue; }
      if (c == '\t') { Tap(0x09); System.Threading.Thread.Sleep(12); continue; }
      INPUT[] arr = new INPUT[2];
      arr[0].type = 1; arr[0].u.ki.wScan = (ushort)c; arr[0].u.ki.dwFlags = 0x0004;
      arr[1].type = 1; arr[1].u.ki.wScan = (ushort)c; arr[1].u.ki.dwFlags = 0x0004 | 0x0002;
      SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
      System.Threading.Thread.Sleep(4);
    }
  }
  public static void Tap(byte vk) {
    keybd_event(vk, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(15);
    keybd_event(vk, 0, 2, UIntPtr.Zero);
  }
}
"@
[KazeNative]::SetProcessDPIAware() | Out-Null

$script:KazeOut = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding($false)))
function Write-Result($obj) {
  $script:KazeOut.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
  $script:KazeOut.Flush()
}

function Invoke-Request($p) {
  $mode = [string]$p.mode
  if ($mode -eq 'status') {
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    Write-Result @{ id = $p.id; ok = $true; screen = @{ width = $b.Width; height = $b.Height; scale = 1 }; accessibility = $true }
  } elseif ($mode -eq 'windows') {
    $ws = @()
    $apps = @()
    foreach ($proc in Get-Process | Where-Object { $_.MainWindowTitle }) {
      $ws += @{ app = $proc.ProcessName; title = $proc.MainWindowTitle }
      if ($apps -notcontains $proc.ProcessName) { $apps += $proc.ProcessName }
    }
    Write-Result @{ id = $p.id; ok = $true; windows = $ws; apps = $apps; accessible = $true }
  } elseif ($mode -eq 'screenshot') {
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $outPath = $p.path
    if ($p.jpgPath) { $outPath = $p.jpgPath }
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $g.Dispose(); $bmp.Dispose()
    Write-Result @{ id = $p.id; ok = $true; width = $b.Width; height = $b.Height; scale = 1; mime = 'image/jpeg'; path = $outPath }
  } elseif ($mode -eq 'run') {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($op in $p.ops) {
      switch ($op.op) {
        'move' { [KazeNative]::SetCursorPos([int]$op.x, [int]$op.y) | Out-Null; Start-Sleep -Milliseconds 15 }
        'click' {
          [KazeNative]::SetCursorPos([int]$op.x, [int]$op.y) | Out-Null
          Start-Sleep -Milliseconds 30
          $down = 0x0002; $up = 0x0004
          if ($op.button -eq 'right') { $down = 0x0008; $up = 0x0010 }
          elseif ($op.button -eq 'middle') { $down = 0x0020; $up = 0x0040 }
          $times = 1
          if ($op.double) { $times = 2 }
          for ($i = 0; $i -lt $times; $i++) {
            [KazeNative]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 30
            [KazeNative]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 60
          }
        }
        'drag' {
          $down = 0x0002; $up = 0x0004
          if ($op.button -eq 'right') { $down = 0x0008; $up = 0x0010 }
          [KazeNative]::SetCursorPos([int]$op.x, [int]$op.y) | Out-Null
          Start-Sleep -Milliseconds 50
          [KazeNative]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
          Start-Sleep -Milliseconds 60
          $steps = 14
          for ($i = 1; $i -le $steps; $i++) {
            $nx = [int]($op.x + ($op.toX - $op.x) * $i / $steps)
            $ny = [int]($op.y + ($op.toY - $op.y) * $i / $steps)
            [KazeNative]::SetCursorPos($nx, $ny) | Out-Null
            Start-Sleep -Milliseconds 15
          }
          [KazeNative]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
          Start-Sleep -Milliseconds 50
        }
        'scroll' {
          if ($null -ne $op.x) { [KazeNative]::SetCursorPos([int]$op.x, [int]$op.y) | Out-Null; Start-Sleep -Milliseconds 30 }
          if ($op.dy -ne 0) {
            [KazeNative]::mouse_event(0x0800, 0, 0, [int](-$op.dy * 120), [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 30
          }
          if ($op.dx -ne 0) {
            [KazeNative]::mouse_event(0x1000, 0, 0, [int]($op.dx * 120), [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 30
          }
        }
        'type' { [KazeNative]::TypeText([string]$op.text) }
        'press' {
          $mods = @()
          if ($op.mods) { $mods = @($op.mods) }
          foreach ($m in $mods) { [KazeNative]::keybd_event([byte]$m, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 10 }
          [KazeNative]::Tap([byte]$op.code)
          Start-Sleep -Milliseconds 20
          $rev = @($mods)
          [array]::Reverse($rev)
          foreach ($m in $rev) { [KazeNative]::keybd_event([byte]$m, 0, 2, [UIntPtr]::Zero); Start-Sleep -Milliseconds 10 }
        }
        'wait' { Start-Sleep -Milliseconds ([int]$op.ms) }
        'focus' {
          $ok = $shell.AppActivate([string]$op.app)
          if (-not $ok) { throw "没有找到正在运行的应用：$($op.app)" }
          Start-Sleep -Milliseconds 200
        }
      }
    }
    Write-Result @{ id = $p.id; ok = $true }
  } else {
    Write-Result @{ id = $p.id; ok = $false; error = 'unknown mode' }
  }
}

if ($PayloadPath) {
  # 单次调用：读 payload 文件，处理一次后退出
  try {
    $raw = [System.IO.File]::ReadAllText($PayloadPath, [System.Text.Encoding]::UTF8)
    Invoke-Request ($raw | ConvertFrom-Json)
  } catch {
    Write-Result @{ ok = $false; error = $_.Exception.Message }
  }
} else {
  # 常驻模式：逐行读 JSON 请求、逐行写 JSON 响应（Add-Type 只编译一次）
  $reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
  while ($true) {
    $line = $reader.ReadLine()
    if ($null -eq $line) { break }
    if ($line.Trim().Length -eq 0) { continue }
    $reqId = $null
    try {
      $req = $line | ConvertFrom-Json
      $reqId = $req.id
      Invoke-Request $req
    } catch {
      Write-Result @{ id = $reqId; ok = $false; error = $_.Exception.Message }
    }
  }
}
`;

export const defaultExec: ExecFn = (cmd, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { stdout += d; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, opts?.timeoutMs ?? 30_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: stderr + err.message, code: -1 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? -1 });
    });
  });

function parseJsonOutput(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.replace(/^﻿/, '').trim();
  if (!trimmed) return null;
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).reverse()];
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      if (v && typeof v === 'object') return v as Record<string, unknown>;
    } catch {
      // 继续尝试下一行
    }
  }
  return null;
}

export type NativeDriverOptions = {
  platform?: NodeJS.Platform;
  exec?: ExecFn;
  tmpDir?: string;
  /** 没有请求时多久关闭常驻脚本（毫秒），默认 5 分钟（用户确认审批可能等得比较久） */
  idleMs?: number;
};

const LINUX_MSG = '原生电脑控制目前只支持 macOS 和 Windows；其他系统请改用 DSH MCP 后端';
const DEFAULT_IDLE_MS = 300_000;

type HostProc = { child: ChildProcessWithoutNullStreams; dir: string; stderr: string };
type PendingHostRequest = { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; settle: () => void };

function hostErrorText(raw: unknown): string {
  const msg = String(raw ?? '').trim();
  if (msg === 'NO_ACCESSIBILITY') return MAC_PERMISSION_MSG;
  if (msg === 'SCREEN_FAILED') return MAC_SCREEN_MSG;
  return msg || '系统脚本执行失败';
}

/** 一个批次里可能有等待和长文本输入：按步骤内容估算脚本需要的执行时间 */
export function stepsTimeoutMs(steps: ComputerStep[]): number {
  let ms = 30_000;
  for (const s of steps) {
    if (s.action === 'wait') ms += s.ms;
    else if (s.action === 'type') ms += s.text.length * 6;
  }
  return Math.min(300_000, ms);
}

export class NativeComputerDriver {
  readonly platform: NativePlatform;
  /** 单测注入的执行器；为空时用常驻脚本进程 */
  private readonly exec: ExecFn | null;
  private readonly tmpDir: string;
  private readonly idleMs: number;
  private host: HostProc | null = null;
  private hostStarting: Promise<HostProc> | null = null;
  private pending = new Map<number, PendingHostRequest>();
  private stdoutBuf = '';
  private seq = 0;
  private shotSeq = 0;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(opts: NativeDriverOptions = {}) {
    const p = opts.platform ?? process.platform;
    this.platform = p === 'darwin' ? 'darwin' : p === 'win32' ? 'win32' : 'linux';
    this.exec = opts.exec ?? null;
    this.tmpDir = opts.tmpDir ?? tmpdir();
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
  }

  get supported(): boolean {
    return this.platform !== 'linux';
  }

  // ---------- 常驻脚本进程（真实运行路径） ----------

  private async ensureHost(): Promise<HostProc> {
    if (this.platform === 'linux') throw new Error(LINUX_MSG);
    if (this.host) return this.host;
    if (this.hostStarting) return this.hostStarting;
    this.hostStarting = (async () => {
      const dir = await mkdtemp(join(this.tmpDir, 'kaze-computer-'));
      let child: ChildProcessWithoutNullStreams;
      if (this.platform === 'darwin') {
        const script = join(dir, 'host.js');
        await writeFile(script, MAC_SCRIPT);
        child = spawn('osascript', ['-l', 'JavaScript', script], { stdio: ['pipe', 'pipe', 'pipe'] });
      } else {
        const script = join(dir, 'host.ps1');
        await writeFile(script, '﻿' + WIN_SCRIPT, 'utf8');
        child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      }
      const proc: HostProc = { child, dir, stderr: '' };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdin.on('error', () => {});
      child.stderr.on('data', (d: string) => { proc.stderr = (proc.stderr + d).slice(-2000); });
      child.stdout.on('data', (d: string) => this.onHostData(proc, d));
      child.on('error', (e) => this.hostGone(proc, new Error(`启动系统脚本失败：${e.message}`)));
      child.on('exit', (code, signal) => {
        const tail = proc.stderr.trim().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 200);
        this.hostGone(proc, new Error(`系统脚本已退出（${code ?? signal ?? '?'}）${tail ? `：${tail}` : ''}`));
      });
      this.host = proc;
      return proc;
    })();
    try {
      return await this.hostStarting;
    } finally {
      this.hostStarting = null;
    }
  }

  private onHostData(proc: HostProc, d: string): void {
    if (this.host !== proc) return;
    this.stdoutBuf += d;
    let idx: number;
    while ((idx = this.stdoutBuf.indexOf('\n')) >= 0) {
      const line = this.stdoutBuf.slice(0, idx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (!line.startsWith('{')) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const id = Number(msg.id);
      const p = this.pending.get(id);
      if (!p) continue;
      this.pending.delete(id);
      p.settle();
      if (msg.ok === false) p.reject(new Error(hostErrorText(msg.error)));
      else p.resolve(msg);
      this.armIdle();
    }
  }

  /** 进程退出或启动失败：让所有等待中的请求失败，下次请求重新启动 */
  private hostGone(proc: HostProc, err: Error): void {
    if (this.host !== proc) return;
    this.stopHost(err);
  }

  private stopHost(reason?: Error): void {
    const proc = this.host;
    if (!proc) return;
    this.host = null;
    this.stdoutBuf = '';
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) {
      p.settle();
      p.reject(reason ?? new Error('电脑控制已停止'));
    }
    try {
      proc.child.kill();
    } catch {}
    void rm(proc.dir, { recursive: true, force: true }).catch(() => {});
  }

  private armIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const proc = this.host;
    if (!proc || this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.host === proc && this.pending.size === 0) this.stopHost();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private hostSend(proc: HostProc, mode: string, extra: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (signal?.aborted) return Promise.reject(new Error('已停止'));
    const id = ++this.seq;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      };
      const entry: PendingHostRequest = {
        resolve: (v) => {
          if (done) return;
          done = true;
          this.pending.delete(id);
          this.armIdle();
          resolve(v);
        },
        reject: (e) => {
          if (done) return;
          done = true;
          reject(e);
        },
        settle: () => {
          cleanup();
        },
      };
      timer = setTimeout(() => {
        this.stopHost(new Error(`电脑控制响应超时（${Math.round(timeoutMs / 1000)} 秒）`));
      }, timeoutMs);
      timer.unref?.();
      onAbort = () => {
        if (done) return;
        done = true;
        this.pending.delete(id);
        cleanup();
        this.stopHost(new Error('已停止'));
        reject(new Error('已停止'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, entry);
      try {
        proc.child.stdin.write(`${JSON.stringify({ id, mode, ...extra })}\n`);
      } catch (e) {
        this.pending.delete(id);
        entry.reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private async hostRequest(mode: string, extra: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const proc = await this.ensureHost();
    return this.hostSend(proc, mode, extra, timeoutMs, signal);
  }

  private async hostScreenshot(signal?: AbortSignal): Promise<Screenshot> {
    const proc = await this.ensureHost();
    const base = join(proc.dir, `shot-${++this.shotSeq}`);
    const out = await this.hostSend(proc, 'screenshot', { path: `${base}.png`, jpgPath: `${base}.jpg` }, 25_000, signal);
    const mimeType: 'image/png' | 'image/jpeg' = out.mime === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    const file = typeof out.path === 'string' && out.path ? out.path : `${base}.${mimeType === 'image/jpeg' ? 'jpg' : 'png'}`;
    let buf = await readFile(file).catch(() => null);
    if (!buf) {
      // 脚本没回报路径或扩展名不一致时，再按约定的两个文件名找一次
      for (const alt of [`${base}.jpg`, `${base}.png`]) {
        buf = await readFile(alt).catch(() => null);
        if (buf) break;
      }
    }
    void rm(`${base}.png`, { force: true }).catch(() => {});
    void rm(`${base}.jpg`, { force: true }).catch(() => {});
    if (!buf) throw new Error('截屏失败：没有生成图片');
    const dim = mimeType === 'image/png' ? pngSize(buf) : null;
    const width = Number(out.width) || dim?.width || 0;
    const height = Number(out.height) || dim?.height || 0;
    const scale = Number(out.scale) || 1;
    return { png: buf, width, height, scale, mimeType };
  }

  // ---------- 单次调用脚本（注入 exec 的单测路径） ----------

  private async withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(this.tmpDir, 'kaze-computer-'));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async callMac(mode: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const exec = this.exec!;
    return this.withTemp(async (dir) => {
      const script = join(dir, 'run.js');
      const payload = join(dir, 'payload.json');
      await writeFile(script, MAC_SCRIPT);
      await writeFile(payload, JSON.stringify({ mode, ...extra }));
      const r = await exec('osascript', ['-l', 'JavaScript', script, payload], { timeoutMs: 25_000 });
      const out = parseJsonOutput(r.stdout);
      if (!out) throw new Error(`系统脚本执行失败：${(r.stderr || r.stdout || `退出码 ${r.code}`).trim().slice(0, 300)}`);
      if (out.ok === false) throw new Error(hostErrorText(out.error));
      return out;
    });
  }

  private async callWin(mode: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const exec = this.exec!;
    return this.withTemp(async (dir) => {
      const script = join(dir, 'run.ps1');
      const payload = join(dir, 'payload.json');
      await writeFile(script, '﻿' + WIN_SCRIPT, 'utf8');
      await writeFile(payload, JSON.stringify({ mode, ...extra }), 'utf8');
      const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, payload], { timeoutMs: 30_000 });
      const out = parseJsonOutput(r.stdout);
      if (!out) throw new Error(`系统脚本执行失败：${(r.stderr || r.stdout || `退出码 ${r.code}`).trim().slice(0, 300)}`);
      if (out.ok === false) throw new Error(String(out.error || '系统脚本执行失败'));
      return out;
    });
  }

  private callOneShot(mode: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.platform === 'darwin') return this.callMac(mode, extra);
    if (this.platform === 'win32') return this.callWin(mode, extra);
    throw new Error(LINUX_MSG);
  }

  // ---------- 对外接口 ----------

  async status(): Promise<NativeStatus> {
    if (!this.supported) {
      return { supported: false, platform: this.platform, screen: null, accessibility: null, note: '原生电脑控制目前只支持 macOS 和 Windows；Linux 请改用 DSH MCP 后端。' };
    }
    const out = this.exec ? await this.callOneShot('status') : await this.hostRequest('status', {}, 15_000);
    const screen = (out.screen ?? null) as NativeStatus['screen'];
    return {
      supported: true,
      platform: this.platform,
      screen,
      accessibility: typeof out.accessibility === 'boolean' ? out.accessibility : null,
      ...(typeof out.frontmost === 'string' && out.frontmost ? { frontmost: out.frontmost } : {}),
    };
  }

  async listWindows(): Promise<WindowList> {
    const out = this.exec ? await this.callOneShot('windows') : await this.hostRequest('windows', {}, 15_000);
    const windows = Array.isArray(out.windows) ? (out.windows as WindowInfo[]).filter((w) => w && typeof w.app === 'string') : [];
    const apps = Array.isArray(out.apps) ? (out.apps as string[]).filter((a) => typeof a === 'string') : [];
    return { windows, apps, accessible: out.accessible !== false };
  }

  async screenshot(signal?: AbortSignal): Promise<Screenshot> {
    if (this.platform === 'linux') throw new Error(LINUX_MSG);
    if (!this.exec) return this.hostScreenshot(signal);
    if (this.platform === 'darwin') {
      const info = await this.status();
      if (!info.screen) throw new Error('无法获取屏幕尺寸');
      const { width, height, scale } = info.screen;
      return this.withTemp(async (dir) => {
        const file = join(dir, 'shot.png');
        const r = await this.exec!('screencapture', ['-x', '-t', 'png', file], { timeoutMs: 10_000 });
        const buf = await readFile(file).catch(() => null);
        const dim = buf ? pngSize(buf) : null;
        if (r.code !== 0 || !buf || !dim) throw new Error(MAC_SCREEN_MSG);
        if (dim.width === width && dim.height === height) return { png: buf, width, height, scale, mimeType: 'image/png' as const };
        // Retina 截图是像素尺寸，缩放回逻辑点：截图坐标与鼠标事件坐标一致
        const s = await this.exec!('sips', ['-z', String(height), String(width), file], { timeoutMs: 10_000 });
        const resized = s.code === 0 ? await readFile(file).catch(() => null) : null;
        if (resized && pngSize(resized)) return { png: resized, width, height, scale, mimeType: 'image/png' as const };
        return { png: buf, width: dim.width, height: dim.height, scale, mimeType: 'image/png' as const };
      });
    }
    return this.withTemp(async (dir) => {
      const file = join(dir, 'shot.png');
      const out = await this.callWin('screenshot', { path: file });
      const buf = await readFile(file).catch(() => null);
      if (!buf) throw new Error('截屏失败：没有生成图片');
      const width = Number(out.width) || pngSize(buf)?.width || 0;
      const height = Number(out.height) || pngSize(buf)?.height || 0;
      return { png: buf, width, height, scale: 1, mimeType: 'image/png' as const };
    });
  }

  async run(steps: ComputerStep[], signal?: AbortSignal): Promise<void> {
    if (!steps.length) return;
    const ops = this.platform === 'darwin' ? lowerMacSteps(steps) : this.platform === 'win32' ? lowerWinSteps(steps) : null;
    if (!ops) throw new Error(LINUX_MSG);
    if (!ops.length) return;
    if (this.exec) {
      await this.callOneShot('run', { ops });
      return;
    }
    await this.hostRequest('run', { ops }, stepsTimeoutMs(steps), signal);
  }

  /** 关闭常驻脚本进程并清理临时文件（空闲时也会自动关闭） */
  async close(): Promise<void> {
    this.stopHost();
  }

  /** 设置页的「测试」：检查权限并试截一张图 */
  async test(): Promise<{ ok: boolean; detail: string; status?: NativeStatus }> {
    if (!this.supported) return { ok: false, detail: LINUX_MSG };
    let status: NativeStatus;
    try {
      status = await this.status();
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
    if (this.platform === 'darwin' && status.accessibility !== true) {
      return { ok: false, detail: MAC_PERMISSION_MSG, status };
    }
    try {
      const shot = await this.screenshot();
      return { ok: true, detail: `正常：屏幕 ${shot.width}×${shot.height}，可以截图和模拟操作`, status };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e), status };
    }
  }
}
