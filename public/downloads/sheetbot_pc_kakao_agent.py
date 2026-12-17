#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SheetBot & 파투(FileToSheet) 내 PC 카카오톡 원격 발송 + 열린 대화창 실시간 자동 기록 브리지 (v2.5)
- 기능 1 (원격 무포커스 자동 발송 + 파일 발송 + 내 PC 로컬 파일 원격 검색): 외출 중 스마트폰 [시트봇 앱 ➔ AI 비서 카드]에서
  "내 PC에서 OO 파일 찾아서 OO 카톡으로 보내줘" 요청 시 PC 로컬 파일을 검색하고 텍스트·파일을 자동 전송합니다.
- 기능 2 (열린 대화창 실시간 대화 시트·파투 자동 기록 - kakao_native):
  스마트폰 알림이 울리지 않는 'PC 카카오톡 열린 대화창의 실시간 대화(상대방 수신 + 내가 PC 키보드로 직접 타이핑한 발신)'와
  삭제된 메시지(MARK_DELETED)를 로컬 DB(.edb / -wal) 메모리 읽기 전용 방식으로 감지하여 자동 적재합니다.
- 기능 3 (사진·파일 원본 증빙 자동 수집 + 청크 분할 업로드):
  700KB 이하는 multipart 단일 요청(413 시 자동 청크 폴백), 700KB 초과~20MB는 450KB 단위 3단계 청크 업로드(init→chunk→commit)와
  로컬 '카카오톡 받은 파일' 2시간 지속 감시를 결합하여 구글 드라이브·구글 시트·파투에 무손실 자동 저장합니다.
- 기능 4 (무중단 자동 업데이트 - v2.5):
  기동 시 및 1시간마다 서버의 최신 버전을 확인하고, 문법 검증 통과 시 자동 교체 후 재시작합니다.
"""
from __future__ import annotations

AGENT_VERSION = "3.2.0"

import base64
import contextlib
import ctypes
import ctypes.wintypes as W
import dataclasses
import datetime as dt
import glob
import hashlib
import hmac as _hmac
import io
import json
import mimetypes
import os
import re
import shutil
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass, field, replace
from functools import lru_cache
from pathlib import Path

# 콘솔 한글 깨짐 방지
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

# cryptography 모듈 자동 확인 및 최초 1회 자동 설치 (kakao_native 로컬 DB 메모리 복호화용)
HAS_CRYPTOGRAPHY = False
try:
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    HAS_CRYPTOGRAPHY = True
except ImportError:
    try:
        print("📦 [최초 1회] PC 카톡 열린 대화창 실시간 기록(kakao_native)을 위해 cryptography 모듈을 자동 설치합니다...")
        subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "cryptography"], check=False, timeout=60)
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
        HAS_CRYPTOGRAPHY = True
        print("✅ cryptography 모듈 준비 완료!")
    except Exception as _crypto_err:
        print(f"⚠️ cryptography 자동 설치 생략 ({_crypto_err}) — 원격 발송 기능은 정상 작동합니다.")

# Pillow 모듈 자동 확인 (이미지 자동 리사이즈·압축으로 업로드 용량 80~90% 절감용)
HAS_PILLOW = False
try:
    from PIL import Image as _PILImage, ImageOps as _PILImageOps
    HAS_PILLOW = True
except ImportError:
    try:
        print("📦 [최초 1회] 카톡 이미지 자동 압축(용량 80~90% 절감)을 위해 Pillow 모듈을 자동 설치합니다...")
        subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "Pillow"], check=False, timeout=60)
        from PIL import Image as _PILImage, ImageOps as _PILImageOps
        HAS_PILLOW = True
        print("✅ Pillow 이미지 압축 엔진 준비 완료!")
    except Exception as _pil_err:
        print(f"⚠️ Pillow 자동 설치 생략 ({_pil_err}) — 이미지 압축 없이 원본 업로드 모드로 작동합니다.")

# ============================================================================
# 0-B. 카카오톡 미디어 업로드 경량화·필터링·압축·예산 정책 (v3.1.0)
# ============================================================================
DEFAULT_MEDIA_POLICY: dict = {
    "mediaMaxMb": 10,                  # 파일당 최대 용량 상한 (기존 20MB → 10MB)
    "mediaSkipVideo": True,            # 동영상(.mp4 등) 업로드 제외
    "mediaSkipGif": True,              # GIF 짤방/애니메이션 업로드 제외
    "mediaMinImageKb": 15,             # 15KB 미만 소형 이미지(스티커/이모티콘) 제외
    "mediaImageResize": True,          # 고해상도 이미지 자동 리사이즈·압축
    "mediaImageMaxDim": 1600,          # 리사이즈 시 장변 최대 픽셀
    "mediaImageQuality": 80,           # JPEG/WebP 압축 품질 (1~95)
    "mediaImageFormat": "jpeg",        # "jpeg" 또는 "webp"
    "mediaImageCompressMinKb": 120,    # 120KB 초과 이미지부터 압축 적용
    "mediaDualUpload": False,          # False: 파투 1회 단일 바이너리 전송 (이중 업로드 제거)
    "mediaSyncSheetbotLinkOnly": True, # 파투 저장 성공 시 시트봇에는 바이너리 없이 링크/메타만 전송
    "mediaExcludeRooms": [],           # 첨부파일 업로드를 제외할 채팅방 이름/키워드 목록
    "mediaIncludeRooms": [],           # 비어있지 않으면 이 목록에 일치하는 방만 첨부 업로드
    "mediaSkipGroupChats": False,      # True 시 단체방(MultiChat) 첨부파일 업로드 제외
    "mediaAllowedExts": [],            # 비어있지 않으면 지정 확장자만 업로드 (예: [".pdf", ".xlsx", ".jpg"])
    "mediaMaxPerCycle": 5,             # 1회 워커 주기당 최대 처리 파일 수
    "mediaUploadDelaySec": 1.2,        # 파일 간 업로드 대기 간격(초)
    "mediaMaxHourlyMb": 100,           # 시간당 최대 업로드 전송량 상한(MB)
    "mediaMaxDailyMb": 500,            # 일일 최대 업로드 전송량 상한(MB)
    "openchatAutoLinkEnabled": True,   # 1:1 오픈채팅(OpenDirectChat) 1회용 OTP 연동 및 회원별 시트 자동 라우팅
    "openchatTargetLinkIds": [],       # 비어있으면 모든 1:1 오픈채팅 대상, 지정 시 해당 linkId 방만 처리
    "openchatReplyMinGapSec": 1.2,     # 오픈채팅 자동 회신 건당 최소 안전 간격(초, 카카오 도배 제재 방지)
}

_VIDEO_EXTS = {".mp4", ".mov", ".avi", ".mkv", ".wmv", ".webm", ".m4v", ".flv", ".3gp"}
_BLOCKED_SYSTEM_EXTS = {
    ".exe", ".msi", ".dmg", ".pkg", ".apk", ".ipa", ".iso",
    ".dll", ".sys", ".bat", ".cmd", ".ps1", ".tmp", ".crdownload", ".part",
}
_COMPRESSIBLE_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def load_media_policy() -> dict:
    """config.json에서 사용자 미디어 정책을 읽어 기본값과 병합합니다."""
    policy = dict(DEFAULT_MEDIA_POLICY)
    try:
        cfg = load_saved_config()
        for k in DEFAULT_MEDIA_POLICY:
            if k in cfg and cfg[k] is not None:
                policy[k] = cfg[k]
    except Exception:
        pass
    # 안전 범위 보정
    policy["mediaMaxMb"] = max(1, min(20, int(policy.get("mediaMaxMb") or 10)))
    policy["mediaMinImageKb"] = max(0, int(policy.get("mediaMinImageKb") or 15))
    policy["mediaImageMaxDim"] = max(640, min(4096, int(policy.get("mediaImageMaxDim") or 1600)))
    policy["mediaImageQuality"] = max(40, min(95, int(policy.get("mediaImageQuality") or 80)))
    policy["mediaImageCompressMinKb"] = max(20, int(policy.get("mediaImageCompressMinKb") or 120))
    policy["mediaMaxPerCycle"] = max(1, min(20, int(policy.get("mediaMaxPerCycle") or 5)))
    policy["mediaUploadDelaySec"] = max(0.0, min(30.0, float(policy.get("mediaUploadDelaySec") or 1.2)))
    policy["mediaMaxHourlyMb"] = max(10, int(policy.get("mediaMaxHourlyMb") or 100))
    policy["mediaMaxDailyMb"] = max(20, int(policy.get("mediaMaxDailyMb") or 500))
    return policy


def check_media_extension_allowed(file_name: str, policy: dict) -> tuple[bool, str]:
    """파일 확장자가 업로드 정책상 허용되는지 검사합니다."""
    ext = os.path.splitext((file_name or "").strip())[1].lower()
    if ext in _BLOCKED_SYSTEM_EXTS:
        return False, f"시스템/실행/임시 파일({ext}) 제외"
    if policy.get("mediaSkipVideo", True) and ext in _VIDEO_EXTS:
        return False, f"동영상({ext}) 제외 정책"
    if policy.get("mediaSkipGif", True) and ext == ".gif":
        return False, "GIF 짤방 제외 정책"
    allowed = policy.get("mediaAllowedExts") or []
    if isinstance(allowed, list) and len(allowed) > 0:
        norm_allowed = {
            (str(a).strip().lower() if str(a).strip().startswith(".") else "." + str(a).strip().lower())
            for a in allowed
            if str(a).strip()
        }
        if norm_allowed and ext not in norm_allowed:
            return False, f"허용 확장자 외({ext or '없음'}) 제외"
    return True, ""


def check_room_allowed_for_media(room_name: str, policy: dict, room_type: str = "") -> tuple[bool, str]:
    """채팅방 필터(단체방 제외 / 제외방 목록 / 허용방 목록)를 검사합니다."""
    if policy.get("mediaSkipGroupChats") and room_type in ("MultiChat", "OpenMultiChat"):
        return False, "단체방 첨부 제외 정책"
    rlow = (room_name or "").strip().lower()
    excludes = policy.get("mediaExcludeRooms") or []
    if isinstance(excludes, list):
        for kw in excludes:
            k = str(kw or "").strip().lower()
            if k and k in rlow:
                return False, f"제외 채팅방 필터('{kw}')"
    includes = policy.get("mediaIncludeRooms") or []
    if isinstance(includes, list) and len(includes) > 0:
        matched = any(str(kw or "").strip().lower() in rlow for kw in includes if str(kw or "").strip())
        if not matched:
            return False, "허용 채팅방 목록 미일치"
    return True, ""


def optimize_image_bytes(
    data: bytes,
    file_name: str,
    mime_type: str,
    policy: dict,
) -> tuple[bytes, str, str, str]:
    """
    고해상도 이미지를 장변 max_dim(기본 1600px) 이하로 리사이즈하고 JPEG/WebP로 압축해
    업로드 용량을 80~90% 절감합니다. 원본보다 작아진 경우에만 교체합니다.
    """
    if not HAS_PILLOW or not policy.get("mediaImageResize", True):
        return data, file_name, mime_type, ""
    ext = os.path.splitext((file_name or "").strip())[1].lower()
    if ext not in _COMPRESSIBLE_IMAGE_EXTS:
        return data, file_name, mime_type, ""
    min_bytes = int(policy.get("mediaImageCompressMinKb", 120)) * 1024
    if len(data) < min_bytes:
        return data, file_name, mime_type, ""

    try:
        orig_len = len(data)
        with _PILImage.open(io.BytesIO(data)) as img:
            img = _PILImageOps.exif_transpose(img)
            max_dim = int(policy.get("mediaImageMaxDim", 1600))
            w, h = img.size
            if max(w, h) > max_dim:
                resample = getattr(getattr(_PILImage, "Resampling", _PILImage), "LANCZOS", 1)
                img.thumbnail((max_dim, max_dim), resample)

            target_fmt = str(policy.get("mediaImageFormat", "jpeg")).strip().lower()
            quality = int(policy.get("mediaImageQuality", 80))
            out_buf = io.BytesIO()

            if target_fmt == "webp":
                if img.mode not in ("RGB", "RGBA"):
                    img = img.convert("RGB")
                img.save(out_buf, format="WEBP", quality=quality, method=4)
                new_ext, new_mime = ".webp", "image/webp"
            else:
                if img.mode in ("RGBA", "LA", "P"):
                    bg = _PILImage.new("RGB", img.size, (255, 255, 255))
                    rgba = img.convert("RGBA")
                    bg.paste(rgba, mask=rgba.split()[-1])
                    img = bg
                elif img.mode != "RGB":
                    img = img.convert("RGB")
                img.save(out_buf, format="JPEG", quality=quality, optimize=True)
                new_ext, new_mime = ".jpg", "image/jpeg"

            compressed = out_buf.getvalue()
            if compressed and len(compressed) < int(orig_len * 0.92):
                stem = os.path.splitext(file_name)[0]
                new_name = f"{stem}{new_ext}"
                saved_pct = (1.0 - len(compressed) / orig_len) * 100.0
                note = f"{orig_len // 1024}KB→{len(compressed) // 1024}KB (-{saved_pct:.0f}%)"
                return compressed, new_name, new_mime, note
    except Exception:
        pass
    return data, file_name, mime_type, ""

# ============================================================================
# 1. Win32 PC 카카오톡 무포커스 제어 엔진 (Puro-33/kakao-autoreply-win 기반)
# ============================================================================
KAKAO_EXE = "kakaotalk.exe"
MAIN_TITLES = ("카카오톡", "KakaoTalk")
MAIN_CLASS = "EVA_Window_Dblclk"
CHAT_WINDOW_CLASSES = ("EVA_Window_Dblclk", "#32770")
INPUT_CLASSES = ("RICHEDIT50W", "RichEdit20W")
SEARCH_EDIT_CLASS = "Edit"
SEARCH_CHAIN = ("EVA_ChildWindow", "EVA_Window", "EVA_Window", SEARCH_EDIT_CLASS)

_good_edit_index: int | None = None

WM_SETTEXT = 0x000C
WM_GETTEXT = 0x000D
WM_GETTEXTLENGTH = 0x000E
WM_CLOSE = 0x0010
WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
VK_RETURN = 0x0D
SMTO_ABORTIFHUNG = 0x0002
ENTER_DOWN_LPARAM = 0x001C0001
ENTER_UP_LPARAM = 0xC01C0001
MSG_TIMEOUT_MS = 2000
EM_SETSEL, EM_REPLACESEL = 0x00B1, 0x00C2
SEND_BTN_FROM_RIGHT = 36
SEND_BTN_FROM_BOTTOM = 23
PLACEHOLDERS = ("Enter a message", "메시지 입력", "메시지를 입력하세요")
WM_MOUSEMOVE, WM_LBUTTONDOWN, WM_LBUTTONUP, MK_LBUTTON = 0x0200, 0x0201, 0x0202, 0x0001
WM_SYSCOMMAND = 0x0112
SC_MINIMIZE = 0xF020
SC_RESTORE = 0xF120
SWP_NOZORDER = 0x0004
SWP_SHOWWINDOW = 0x0040
WM_PASTE = 0x0302
GA_ROOT = 2
CF_UNICODETEXT = 13
CF_HDROP = 15
GHND = 0x0042
VK_CONTROL = 0x11
VK_MENU = 0x12
VK_1 = 0x31
VK_F = 0x46
VK_T = 0x54
VK_V = 0x56
INPUT_KEYBOARD = 1
KEYEVENTF_KEYUP = 0x0002
SW_SHOW = 5
SW_RESTORE = 9

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

LRESULT = W.LPARAM
ULONG_PTR = ctypes.c_size_t
EnumProc = ctypes.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)


class DROPFILES(ctypes.Structure):
    _fields_ = [
        ("pFiles", W.DWORD),
        ("pt", W.POINT),
        ("fNC", W.BOOL),
        ("fWide", W.BOOL),
    ]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", W.LONG),
        ("dy", W.LONG),
        ("mouseData", W.DWORD),
        ("dwFlags", W.DWORD),
        ("time", W.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", W.WORD),
        ("wScan", W.WORD),
        ("dwFlags", W.DWORD),
        ("time", W.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", W.DWORD),
        ("wParamL", W.WORD),
        ("wParamH", W.WORD),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [
        ("mi", MOUSEINPUT),
        ("ki", KEYBDINPUT),
        ("hi", HARDWAREINPUT),
    ]


class INPUT(ctypes.Structure):
    _anonymous_ = ("u",)
    _fields_ = [
        ("type", W.DWORD),
        ("u", _INPUT_UNION),
    ]


user32.EnumWindows.argtypes = [EnumProc, W.LPARAM]
user32.EnumChildWindows.argtypes = [W.HWND, EnumProc, W.LPARAM]
user32.GetClassNameW.argtypes = [W.HWND, W.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.argtypes = [W.HWND, W.LPWSTR, ctypes.c_int]
user32.GetWindowTextLengthW.argtypes = [W.HWND]
user32.IsWindowVisible.argtypes = [W.HWND]
user32.IsWindow.argtypes = [W.HWND]
user32.IsIconic.argtypes = [W.HWND]
user32.ShowWindow.argtypes = [W.HWND, ctypes.c_int]
user32.GetForegroundWindow.restype = W.HWND
user32.SetForegroundWindow.argtypes = [W.HWND]
user32.BringWindowToTop.argtypes = [W.HWND]
user32.AttachThreadInput.argtypes = [W.DWORD, W.DWORD, W.BOOL]
user32.AttachThreadInput.restype = W.BOOL
user32.IsHungAppWindow.argtypes = [W.HWND]
user32.GetWindowThreadProcessId.argtypes = [W.HWND, ctypes.POINTER(W.DWORD)]
user32.GetWindowThreadProcessId.restype = W.DWORD
user32.FindWindowExW.argtypes = [W.HWND, W.HWND, W.LPCWSTR, W.LPCWSTR]
user32.FindWindowExW.restype = W.HWND
user32.GetParent.argtypes = [W.HWND]
user32.GetParent.restype = W.HWND
user32.PostMessageW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]
user32.SendMessageTimeoutW.argtypes = [
    W.HWND, W.UINT, W.WPARAM, W.LPARAM, W.UINT, W.UINT, ctypes.POINTER(ULONG_PTR)
]
user32.SendMessageTimeoutW.restype = LRESULT
user32.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
user32.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
user32.GetDpiForWindow.argtypes = [W.HWND]
user32.GetDpiForWindow.restype = W.UINT
user32.GetClientRect.argtypes = [W.HWND, ctypes.POINTER(W.RECT)]
user32.GetWindowRect.argtypes = [W.HWND, ctypes.POINTER(W.RECT)]
user32.SetWindowPos.argtypes = [W.HWND, W.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, W.UINT]
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetSystemMetrics.restype = ctypes.c_int
user32.GetAncestor.argtypes = [W.HWND, W.UINT]
user32.GetAncestor.restype = W.HWND
user32.OpenClipboard.argtypes = [W.HWND]
user32.OpenClipboard.restype = W.BOOL
user32.CloseClipboard.argtypes = []
user32.CloseClipboard.restype = W.BOOL
user32.EmptyClipboard.argtypes = []
user32.EmptyClipboard.restype = W.BOOL
user32.IsClipboardFormatAvailable.argtypes = [W.UINT]
user32.IsClipboardFormatAvailable.restype = W.BOOL
user32.GetClipboardData.argtypes = [W.UINT]
user32.GetClipboardData.restype = W.HANDLE
user32.SetClipboardData.argtypes = [W.UINT, W.HANDLE]
user32.SetClipboardData.restype = W.HANDLE
user32.SendInput.argtypes = [W.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
user32.SendInput.restype = W.UINT
user32.MapVirtualKeyW.argtypes = [W.UINT, W.UINT]
user32.MapVirtualKeyW.restype = W.UINT
user32.SetFocus.argtypes = [W.HWND]
user32.SetFocus.restype = W.HWND
kernel32.OpenProcess.argtypes = [W.DWORD, W.BOOL, W.DWORD]
kernel32.OpenProcess.restype = W.HANDLE
kernel32.QueryFullProcessImageNameW.argtypes = [W.HANDLE, W.DWORD, W.LPWSTR, ctypes.POINTER(W.DWORD)]
kernel32.CloseHandle.argtypes = [W.HANDLE]
kernel32.GlobalAlloc.argtypes = [W.UINT, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = W.HGLOBAL
kernel32.GlobalLock.argtypes = [W.HGLOBAL]
kernel32.GlobalLock.restype = ctypes.c_void_p
kernel32.GlobalUnlock.argtypes = [W.HGLOBAL]
kernel32.GlobalUnlock.restype = W.BOOL
kernel32.GlobalFree.argtypes = [W.HGLOBAL]
kernel32.GlobalFree.restype = W.HGLOBAL
kernel32.GetCurrentThreadId.argtypes = []
kernel32.GetCurrentThreadId.restype = W.DWORD

_LOCK = threading.Lock()
_exe_cache: dict[int, str] = {}


class KakaoWindowError(RuntimeError):
    pass


def class_name(hwnd: int) -> str:
    buf = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(hwnd, buf, 256)
    return buf.value


def window_title(hwnd: int) -> str:
    n = user32.GetWindowTextLengthW(hwnd)
    buf = ctypes.create_unicode_buffer(n + 1)
    user32.GetWindowTextW(hwnd, buf, n + 1)
    return buf.value


def window_pid(hwnd: int) -> int:
    pid = W.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return pid.value


def process_exe(pid: int) -> str:
    if pid in _exe_cache:
        return _exe_cache[pid]
    name = ""
    h = kernel32.OpenProcess(0x1000, False, pid)
    if h:
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = W.DWORD(1024)
            if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                name = os.path.basename(buf.value).lower()
        finally:
            kernel32.CloseHandle(h)
    if name:
        _exe_cache[pid] = name
    return name


def top_windows() -> list[int]:
    out: list[int] = []

    def cb(h, _):
        try:
            if process_exe(window_pid(h)) == KAKAO_EXE:
                out.append(h)
        except BaseException:
            return False
        return True

    user32.EnumWindows(EnumProc(cb), 0)
    return out


def descendants(hwnd: int) -> list[int]:
    out: list[int] = []

    def cb(h, _):
        try:
            out.append(h)
        except BaseException:
            return False
        return True

    user32.EnumChildWindows(hwnd, EnumProc(cb), 0)
    return out


def _smto(hwnd: int, msg: int, wparam: int, lparam: int) -> int:
    res = ULONG_PTR(0)
    ok = user32.SendMessageTimeoutW(hwnd, msg, wparam, lparam, SMTO_ABORTIFHUNG, MSG_TIMEOUT_MS, ctypes.byref(res))
    if not ok:
        raise KakaoWindowError(f"Win32 메시지 0x{msg:04X} 시간초과/실패")
    return res.value


def get_text(hwnd: int) -> str:
    n = _smto(hwnd, WM_GETTEXTLENGTH, 0, 0)
    buf = ctypes.create_unicode_buffer(n + 2)
    _smto(hwnd, WM_GETTEXT, n + 2, ctypes.addressof(buf))
    return buf.value


def set_text(hwnd: int, text: str) -> bool:
    buf = ctypes.create_unicode_buffer(text)
    return bool(_smto(hwnd, WM_SETTEXT, 0, ctypes.addressof(buf)))


def is_empty_input(text: str) -> bool:
    return not (text or "").strip() or (text or "").strip() in PLACEHOLDERS


def type_text(hwnd: int, text: str) -> None:
    _smto(hwnd, EM_SETSEL, 0, 0xFFFFFFFF)
    buf = ctypes.create_unicode_buffer(text)
    _smto(hwnd, EM_REPLACESEL, 1, ctypes.addressof(buf))


def press_enter(hwnd: int) -> None:
    if not user32.PostMessageW(hwnd, WM_KEYDOWN, VK_RETURN, ENTER_DOWN_LPARAM):
        raise KakaoWindowError("Enter KEYDOWN 실패")
    if not user32.PostMessageW(hwnd, WM_KEYUP, VK_RETURN, ENTER_UP_LPARAM):
        raise KakaoWindowError("Enter KEYUP 실패")


def click_send(chat_hwnd: int) -> None:
    if user32.IsIconic(chat_hwnd):
        user32.ShowWindow(chat_hwnd, 4)
        time.sleep(0.25)
    rc = W.RECT()
    old = user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
    try:
        user32.GetClientRect(chat_hwnd, ctypes.byref(rc))
        dpi = user32.GetDpiForWindow(chat_hwnd) or 96
        s = dpi / 96.0
        x, y = rc.right - round(SEND_BTN_FROM_RIGHT * s), rc.bottom - round(SEND_BTN_FROM_BOTTOM * s)
        lp = ((y & 0xFFFF) << 16) | (x & 0xFFFF)
        for msg, wp in ((WM_MOUSEMOVE, 0), (WM_LBUTTONDOWN, MK_LBUTTON), (WM_LBUTTONUP, 0)):
            user32.PostMessageW(chat_hwnd, msg, wp, lp)
            time.sleep(0.05)
    finally:
        if old:
            user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(old))


def normalize_text(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\r\n")


def _same(a: str, b: str) -> bool:
    return a.replace("\r\n", "\n").replace("\r", "\n") == b.replace("\r\n", "\n").replace("\r", "\n")


def _wait(pred, timeout: float, interval: float = 0.005):
    end = time.perf_counter() + timeout
    while True:
        v = pred()
        if v or time.perf_counter() >= end:
            return v
        time.sleep(interval)


def input_controls(chat_hwnd: int) -> list[int]:
    return [h for h in descendants(chat_hwnd) if class_name(h) in INPUT_CLASSES and user32.IsWindowVisible(h)]


def list_chat_windows() -> list[dict]:
    out = []
    for h in top_windows():
        if not user32.IsWindowVisible(h) or class_name(h) not in CHAT_WINDOW_CLASSES:
            continue
        title = window_title(h)
        if not title or title in MAIN_TITLES:
            continue
        inputs = input_controls(h)
        if inputs:
            out.append({"hwnd": h, "title": title})
    return out


def find_chat_window(room_name: str) -> int | None:
    want = room_name.strip()
    for w in list_chat_windows():
        if w["title"].strip() == want:
            return w["hwnd"]
    for w in list_chat_windows():
        if want and want in w["title"].strip():
            return w["hwnd"]
    return None


def find_main_window() -> int | None:
    for h in top_windows():
        if class_name(h) == MAIN_CLASS and window_title(h) in MAIN_TITLES:
            return h
    return None


def check_kakao_ready() -> tuple[bool, str]:
    main = find_main_window()
    if not main:
        return False, "PC 카카오톡이 실행되어 있지 않거나 로그인 전입니다."
    edits = [h for h in descendants(main) if class_name(h) == SEARCH_EDIT_CLASS]
    if not edits:
        return False, "PC 카카오톡 잠금모드 상태이거나 채팅 탭 검색창을 찾을 수 없습니다."
    return True, f"정상 (열린 대화방 {len(list_chat_windows())}개)"


def _tuck_away(chat_hwnd: int, fg_before, main_hwnd, settle: float = 0.25) -> None:
    # SW_SHOWMINNOACTIVE(7) 반복 호출은 카카오톡 커스텀 프레임 창의 작업표시줄 복원 상태를
    # 망가뜨릴 수 있으므로, Windows 표준 SC_MINIMIZE를 1회만 보내고 이전 포그라운드 창을 복원한다.
    if not user32.IsIconic(chat_hwnd):
        user32.PostMessageW(chat_hwnd, WM_SYSCOMMAND, SC_MINIMIZE, 0)
    if settle > 0:
        time.sleep(min(settle, 0.2))
    f = user32.GetForegroundWindow()
    if fg_before and fg_before not in (chat_hwnd, main_hwnd) and f != fg_before:
        try:
            user32.SetForegroundWindow(fg_before)
        except Exception:
            pass


def open_chat(room_name: str, timeout: float = 3.0, search_settle: float = 0.4, background: bool = True) -> dict:
    global _good_edit_index
    hwnd = find_chat_window(room_name)
    if hwnd:
        return {"ok": True, "hwnd": hwnd, "already_open": True}
    main = find_main_window()
    if not main:
        return {"ok": False, "error": "내 PC에서 실행 중인 카카오톡 메인 창을 찾지 못했습니다(로그인 필요)."}
    edits = [h for h in descendants(main) if class_name(h) == SEARCH_EDIT_CLASS]
    if not edits:
        return {"ok": False, "error": "PC 카카오톡이 잠금모드 상태입니다. 잠금을 해제해 주세요."}

    before = {w["hwnd"] for w in list_chat_windows()}
    fg_before = user32.GetForegroundWindow()
    hwnd = None
    main_restored = None

    for attempt in (1, 2, 3):
        if attempt == 2:
            if user32.IsIconic(main):
                user32.ShowWindow(main, 4)
                main_restored = "minimized"
                time.sleep(0.4)
            elif not user32.IsWindowVisible(main):
                user32.ShowWindow(main, 8)
                main_restored = "hidden"
                time.sleep(0.4)
            else:
                continue
        elif attempt == 3:
            # 대화방을 나간 친구 / 첫 대화 상대: 메인 창을 친구 탭(Ctrl+1)으로 전환 후 검색(Ctrl+F) 폴백
            try:
                if user32.IsIconic(main):
                    user32.ShowWindow(main, SW_RESTORE)
                    main_restored = main_restored or "minimized"
                    time.sleep(0.25)
                elif not user32.IsWindowVisible(main):
                    user32.ShowWindow(main, SW_SHOW)
                    main_restored = main_restored or "hidden"
                    time.sleep(0.25)
                _force_foreground(main, timeout=0.8)
                time.sleep(0.12)
                _send_key_combo([VK_CONTROL, VK_1])
                time.sleep(0.25)
                _send_key_combo([VK_CONTROL, VK_F])
                time.sleep(0.25)
                refreshed_edits = [h for h in descendants(main) if class_name(h) == SEARCH_EDIT_CLASS]
                if refreshed_edits:
                    edits = refreshed_edits
            except Exception:
                break
        order = list(enumerate(edits))
        if _good_edit_index is not None and _good_edit_index < len(order):
            order.insert(0, order.pop(_good_edit_index))
        for i, edit in order:
            try:
                set_text(edit, room_name)
            except KakaoWindowError:
                continue
            time.sleep(search_settle)
            press_enter(edit)
            hwnd = _wait(lambda: find_chat_window(room_name), max(1.0, timeout / len(edits)), 0.005)
            if hwnd and background:
                _tuck_away(hwnd, fg_before, main)
            try:
                set_text(edit, "")
            except KakaoWindowError:
                pass
            if hwnd:
                _good_edit_index = i
                break
        if hwnd:
            break

    new_other = [w for w in list_chat_windows() if w["hwnd"] not in before and w["hwnd"] != hwnd]
    if hwnd:
        if main_restored == "minimized":
            user32.PostMessageW(main, WM_SYSCOMMAND, SC_MINIMIZE, 0)
        elif main_restored == "hidden":
            user32.ShowWindow(main, 0)
        if background:
            _tuck_away(hwnd, fg_before, main, settle=0.0)
        return {"ok": True, "hwnd": hwnd, "already_open": False}
    for w in new_other:
        user32.PostMessageW(w["hwnd"], WM_CLOSE, 0, 0)
    return {"ok": False, "error": f"PC 카카오톡에서 '{room_name}' 대화방을 찾지 못했습니다."}


def send_kakao_message(room_name: str, text: str) -> dict:
    if not text or not text.strip():
        return {"ok": False, "error": "전송할 메시지 본문이 비어 있습니다."}
    with _LOCK:
        o = open_chat(room_name, background=True)
        if not o.get("ok"):
            return {"ok": False, "error": o.get("error", "대화방 열기 실패")}
        hwnd = o["hwnd"]
        if user32.IsHungAppWindow(hwnd):
            return {"ok": False, "error": "PC 카카오톡 창이 응답하지 않습니다."}
        inputs = input_controls(hwnd)
        if len(inputs) != 1:
            return {"ok": False, "error": f"입력칸 식별 불가(감지된 입력칸 {len(inputs)}개)"}
        inp = inputs[0]
        draft = get_text(inp)
        if is_empty_input(draft):
            draft = ""
        if draft:
            return {
                "ok": False,
                "draft_present": True,
                "error": f"PC 카카오톡 '{room_name}' 입력창에 작성 중인 초안이 있어 덮어쓰지 않고 보호했습니다.",
            }
        body = normalize_text(text)
        try:
            type_text(inp, body)
        except KakaoWindowError as e:
            return {"ok": False, "error": f"텍스트 입력 실패: {e}"}
        got = get_text(inp)
        if not _same(got, body):
            set_text(inp, "")
            return {"ok": False, "error": "입력창 텍스트 검증 불일치로 전송을 중단했습니다."}
        try:
            press_enter(inp)
            if _wait(lambda: is_empty_input(get_text(inp)), 0.7):
                return {"ok": True, "confirmed": True, "already_open": o.get("already_open", False)}
        except KakaoWindowError:
            pass
        time.sleep(0.25)
        chat_hwnd = user32.GetAncestor(inp, GA_ROOT) or inp
        click_send(chat_hwnd)
        confirmed = bool(_wait(lambda: is_empty_input(get_text(inp)), 1.0))
        return {"ok": True, "confirmed": confirmed, "already_open": o.get("already_open", False)}


def _open_clipboard_retry(retries: int = 8, delay: float = 0.05) -> bool:
    for _ in range(retries):
        if user32.OpenClipboard(None):
            return True
        time.sleep(delay)
    return False


def _backup_clipboard_text() -> str | None:
    if not _open_clipboard_retry():
        return None
    try:
        if not user32.IsClipboardFormatAvailable(CF_UNICODETEXT):
            return None
        h = user32.GetClipboardData(CF_UNICODETEXT)
        if not h:
            return None
        ptr = kernel32.GlobalLock(h)
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            kernel32.GlobalUnlock(h)
    except Exception:
        return None
    finally:
        user32.CloseClipboard()


def _restore_clipboard_text(text: str | None) -> None:
    if text is None:
        return
    raw = (text + "\x00").encode("utf-16-le")
    h = kernel32.GlobalAlloc(GHND, len(raw))
    if not h:
        return
    ptr = kernel32.GlobalLock(h)
    if not ptr:
        kernel32.GlobalFree(h)
        return
    try:
        ctypes.memmove(ptr, raw, len(raw))
    finally:
        kernel32.GlobalUnlock(h)
    if not _open_clipboard_retry():
        kernel32.GlobalFree(h)
        return
    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_UNICODETEXT, h):
            kernel32.GlobalFree(h)
    finally:
        user32.CloseClipboard()


def _set_clipboard_files(abs_paths: list[str]) -> None:
    # CF_HDROP: DROPFILES(20바이트) + UTF-16LE 널 종료 경로 목록 + 최종 널 종료(2바이트)
    df = DROPFILES()
    df.pFiles = ctypes.sizeof(DROPFILES)
    df.fWide = 1
    payload = bytes(df) + ("\x00".join(abs_paths) + "\x00\x00").encode("utf-16-le")

    h = kernel32.GlobalAlloc(GHND, len(payload))
    if not h:
        raise KakaoWindowError("클립보드 메모리 할당 실패")
    ptr = kernel32.GlobalLock(h)
    if not ptr:
        kernel32.GlobalFree(h)
        raise KakaoWindowError("클립보드 메모리 잠금 실패")
    try:
        ctypes.memmove(ptr, payload, len(payload))
    finally:
        kernel32.GlobalUnlock(h)

    if not _open_clipboard_retry():
        kernel32.GlobalFree(h)
        raise KakaoWindowError("Windows 클립보드를 열 수 없습니다(다른 프로그램 점유 중).")
    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_HDROP, h):
            kernel32.GlobalFree(h)
            raise KakaoWindowError("클립보드에 파일 목록(CF_HDROP) 설정 실패")
    finally:
        user32.CloseClipboard()


def _send_key_combo(vks: list[int], step_delay: float = 0.035) -> None:
    # 키 누름(정순) + 키 뗌(역순)을 ScanCode와 짧은 간격으로 개별 SendInput 전송
    # (단일 배치 0ms 전송 시 카카오톡의 GetAsyncKeyState가 Ctrl 조합을 놓치는 문제 방지)
    def _send_one(vk: int, key_up: bool) -> None:
        inp = INPUT()
        inp.type = INPUT_KEYBOARD
        inp.ki.wVk = vk
        inp.ki.wScan = user32.MapVirtualKeyW(vk, 0)
        inp.ki.dwFlags = KEYEVENTF_KEYUP if key_up else 0
        sent = user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))
        if sent != 1:
            raise KakaoWindowError(f"키 입력(SendInput) 전송 실패 (vk=0x{vk:02X})")

    for vk in vks:
        _send_one(vk, False)
        if step_delay > 0:
            time.sleep(step_delay)
    for vk in reversed(vks):
        _send_one(vk, True)
        if step_delay > 0:
            time.sleep(step_delay)


def _ensure_window_on_screen(hwnd: int) -> None:
    """카카오톡 대화창이 최소화 꼬임이나 화면 밖 좌표(-32000 등)에 갇혀 클릭해도 안 보일 때 주 모니터 안으로 안전 복원합니다."""
    try:
        if user32.IsIconic(hwnd):
            user32.SendMessageTimeoutW(hwnd, WM_SYSCOMMAND, SC_RESTORE, 0, SMTO_ABORTIFHUNG, 1000, ctypes.byref(ULONG_PTR(0)))
            user32.ShowWindow(hwnd, SW_RESTORE)
            time.sleep(0.1)
        elif not user32.IsWindowVisible(hwnd):
            user32.ShowWindow(hwnd, SW_SHOW)
            time.sleep(0.08)

        rc = W.RECT()
        if user32.GetWindowRect(hwnd, ctypes.byref(rc)):
            w = rc.right - rc.left
            h = rc.bottom - rc.top
            scr_w = user32.GetSystemMetrics(0) or 1920
            scr_h = user32.GetSystemMetrics(1) or 1080
            # 화면 밖(예: -32000)이거나 크기가 비정상이면 주 모니터 안전 좌표(120, 120)로 복귀
            if rc.left < -100 or rc.top < -100 or rc.left > scr_w - 80 or rc.top > scr_h - 80 or w < 200 or h < 200:
                new_w = max(420, min(w if w >= 200 else 460, scr_w - 200))
                new_h = max(580, min(h if h >= 200 else 680, scr_h - 180))
                user32.SetWindowPos(hwnd, 0, 120, 120, new_w, new_h, SWP_NOZORDER | SWP_SHOWWINDOW)
    except Exception:
        pass


def _force_foreground(hwnd: int, timeout: float = 1.0) -> bool:
    _ensure_window_on_screen(hwnd)

    end = time.perf_counter() + timeout
    attempt = 0
    while time.perf_counter() < end:
        if user32.GetForegroundWindow() == hwnd:
            return True
        fg = user32.GetForegroundWindow()
        cur_tid = kernel32.GetCurrentThreadId()
        fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
        tgt_tid = user32.GetWindowThreadProcessId(hwnd, None)
        attached_fg = False
        attached_tgt = False
        try:
            if attempt >= 1:
                # Windows 포그라운드 전환 제한 해제용 Alt 키 신호
                try:
                    _send_key_combo([VK_MENU])
                except KakaoWindowError:
                    pass
            if fg_tid and fg_tid != cur_tid:
                attached_fg = bool(user32.AttachThreadInput(cur_tid, fg_tid, True))
            if tgt_tid and tgt_tid != cur_tid and tgt_tid != fg_tid:
                attached_tgt = bool(user32.AttachThreadInput(cur_tid, tgt_tid, True))
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
        finally:
            if attached_tgt:
                user32.AttachThreadInput(cur_tid, tgt_tid, False)
            if attached_fg:
                user32.AttachThreadInput(cur_tid, fg_tid, False)
        if user32.GetForegroundWindow() == hwnd:
            return True
        attempt += 1
        time.sleep(0.08)
    return user32.GetForegroundWindow() == hwnd


def _focus_chat_input(chat_hwnd: int) -> int | None:
    inputs = input_controls(chat_hwnd)
    if not inputs:
        return None
    inp = inputs[0]
    cur_tid = kernel32.GetCurrentThreadId()
    tgt_tid = user32.GetWindowThreadProcessId(inp, None)
    attached = False
    try:
        if tgt_tid and tgt_tid != cur_tid:
            attached = bool(user32.AttachThreadInput(cur_tid, tgt_tid, True))
        user32.SetFocus(inp)
    finally:
        if attached:
            user32.AttachThreadInput(cur_tid, tgt_tid, False)
    # 입력칸 내부 클릭 메시지로 커서 포커스 보강
    lp = (10 << 16) | 10
    user32.PostMessageW(inp, WM_LBUTTONDOWN, MK_LBUTTON, lp)
    user32.PostMessageW(inp, WM_LBUTTONUP, 0, lp)
    return inp


def _find_file_dialog_edit(dlg_hwnd: int) -> int | None:
    # Windows 표준 파일 열기 다이얼로그(#32770)의 파일 이름 Edit 컨트롤 탐색
    edits = [h for h in descendants(dlg_hwnd) if class_name(h) == "Edit" and user32.IsWindowVisible(h)]
    for h in edits:
        parent = user32.GetParent(h)
        if parent and class_name(parent) in ("ComboBox", "ComboBoxEx32"):
            return h
    return edits[-1] if edits else None


def _send_single_file_via_ctrl_t(chat_hwnd: int, abs_path: str, before_wins: set[int], timeout: float = 3.0) -> tuple[bool, str]:
    """PC 카카오톡 공식 단축키(Ctrl+T)로 파일 열기 다이얼로그를 열어 파일을 전송합니다."""
    _force_foreground(chat_hwnd, timeout=1.0)
    time.sleep(0.12)
    _focus_chat_input(chat_hwnd)
    time.sleep(0.1)
    _send_key_combo([VK_CONTROL, VK_T])

    def _find_dialog():
        for h in top_windows():
            if h not in before_wins and h != chat_hwnd and user32.IsWindowVisible(h):
                return h
        return None

    dlg = _wait(_find_dialog, timeout, 0.05)
    if not dlg:
        return False, "Ctrl+T 파일 선택 창이 열리지 않았습니다."

    time.sleep(0.2)
    edit = _wait(lambda: _find_file_dialog_edit(dlg), 1.5, 0.05)
    if not edit:
        user32.PostMessageW(dlg, WM_CLOSE, 0, 0)
        return False, "파일 선택 창의 경로 입력칸을 찾지 못했습니다."

    try:
        set_text(edit, abs_path)
    except KakaoWindowError as e:
        user32.PostMessageW(dlg, WM_CLOSE, 0, 0)
        return False, f"파일 경로 입력 실패: {e}"

    time.sleep(0.15)
    _force_foreground(dlg, timeout=0.6)
    time.sleep(0.08)
    _send_key_combo([VK_RETURN])

    def _dlg_closed():
        return (not user32.IsWindow(dlg)) or (not user32.IsWindowVisible(dlg))

    if not _wait(_dlg_closed, 2.5, 0.05):
        try:
            press_enter(edit)
        except KakaoWindowError:
            pass
        if not _wait(_dlg_closed, 2.0, 0.05):
            user32.PostMessageW(dlg, WM_CLOSE, 0, 0)
            return False, "파일 선택 창에서 파일 열기 확정에 실패했습니다."

    # 파일 선택 직후 카카오톡 전송 확인 팝업이 추가로 뜨는 경우 자동 확정
    confirm_popup = _wait(
        lambda: next(
            (h for h in top_windows() if h not in before_wins and h != chat_hwnd and h != dlg and user32.IsWindowVisible(h)),
            None,
        ),
        1.2,
        0.05,
    )
    if confirm_popup:
        time.sleep(0.2)
        _force_foreground(confirm_popup, timeout=0.6)
        time.sleep(0.08)
        _send_key_combo([VK_RETURN])
        _wait(lambda: (not user32.IsWindow(confirm_popup)) or (not user32.IsWindowVisible(confirm_popup)), 2.5, 0.05)

    return True, "ok"


def send_kakao_file(
    room_name: str,
    file_paths: str | list[str],
    caption: str = "",
    popup_timeout: float = 4.0,
    keep_open: bool = False,
) -> dict:
    """PC 카카오톡 대화방에 로컬 파일(단일/복수)을 클립보드 붙여넣기(CF_HDROP) 방식으로 전송합니다."""
    if isinstance(file_paths, (str, Path)):
        raw_list = [str(file_paths)]
    else:
        raw_list = [str(p) for p in (file_paths or []) if str(p).strip()]

    if not raw_list:
        return {"ok": False, "error": "전송할 파일 경로가 비어 있습니다."}

    abs_paths: list[str] = []
    for p in raw_list:
        ap = os.path.abspath(os.path.expanduser(p.strip()))
        if not os.path.isfile(ap):
            return {"ok": False, "error": f"파일을 찾을 수 없습니다: {ap}"}
        abs_paths.append(ap)

    with _LOCK:
        o = open_chat(room_name, background=False)
        if not o.get("ok"):
            return {"ok": False, "error": o.get("error", "대화방 열기 실패")}
        hwnd = o["hwnd"]
        if user32.IsHungAppWindow(hwnd):
            return {"ok": False, "error": "PC 카카오톡 창이 응답하지 않습니다."}

        fg_before = user32.GetForegroundWindow()
        main_hwnd = find_main_window()
        before_wins = set(top_windows())
        saved_clip = _backup_clipboard_text()
        confirmed = False
        popup_hwnd = None

        try:
            _set_clipboard_files(abs_paths)
            fg_ok = _force_foreground(hwnd, timeout=1.2)
            time.sleep(0.15)
            inp_hwnd = _focus_chat_input(hwnd)
            time.sleep(0.15)

            # 대화방에 Ctrl+V로 파일 붙여넣기
            _send_key_combo([VK_CONTROL, VK_V])

            # 카카오톡 파일/사진 전송 확인 팝업 창 대기
            def _find_popup():
                for h in top_windows():
                    if h not in before_wins and h != hwnd and user32.IsWindowVisible(h):
                        return h
                return None

            popup_hwnd = _wait(_find_popup, min(2.0, popup_timeout), 0.05)
            if not popup_hwnd and inp_hwnd:
                # 2차 시도: WM_PASTE 직접 전송
                user32.PostMessageW(inp_hwnd, WM_PASTE, 0, 0)
                popup_hwnd = _wait(_find_popup, 0.8, 0.05)

            if popup_hwnd:
                time.sleep(0.25)
                _force_foreground(popup_hwnd, timeout=0.8)
                time.sleep(0.1)
                _send_key_combo([VK_RETURN])

                def _popup_closed():
                    return (not user32.IsWindow(popup_hwnd)) or (not user32.IsWindowVisible(popup_hwnd))

                confirmed = bool(_wait(_popup_closed, 3.0, 0.05))
                if not confirmed:
                    try:
                        press_enter(popup_hwnd)
                    except KakaoWindowError:
                        pass
                    time.sleep(0.1)
                    _send_key_combo([VK_RETURN])
                    confirmed = bool(_wait(_popup_closed, 2.0, 0.05))

                if not confirmed:
                    return {
                        "ok": False,
                        "error": "전송 확인 팝업에서 전송 완료(창 닫힘)를 확인하지 못했습니다.",
                    }
            else:
                # 3차 자동 폴백: PC 카카오톡 공식 파일 전송 단축키(Ctrl+T) 사용
                for ap in abs_paths:
                    cur_before = set(top_windows())
                    ok_t, err_t = _send_single_file_via_ctrl_t(hwnd, ap, cur_before, timeout=3.0)
                    if not ok_t:
                        fg_now = user32.GetForegroundWindow()
                        after_wins = [
                            {"title": window_title(h), "class": class_name(h), "visible": bool(user32.IsWindowVisible(h))}
                            for h in top_windows()
                            if h not in before_wins
                        ]
                        return {
                            "ok": False,
                            "error": f"클립보드 붙여넣기 및 Ctrl+T 파일 전송 모두 실패: {err_t}",
                            "debug": {
                                "fg_ok": fg_ok,
                                "fg_is_chat": fg_now == hwnd,
                                "fg_title": window_title(fg_now) if fg_now else "",
                                "chat_title": window_title(hwnd),
                                "has_input": bool(inp_hwnd),
                                "new_kakao_windows": after_wins,
                            },
                        }
                    time.sleep(0.3)
                confirmed = True
        except KakaoWindowError as e:
            return {"ok": False, "error": str(e)}
        finally:
            _restore_clipboard_text(saved_clip)
            # 파일 업로드는 비동기로 진행되므로 대화방을 WM_CLOSE로 닫으면
            # "전송 중인 파일이 있습니다. 창을 닫으면 전송이 취소됩니다." 경고가 뜬다.
            # 또한 강제 최소화 루프(_tuck_away)는 작업표시줄 활성화 문제를 유발하므로,
            # 대화방은 닫지 않고 그대로 둔 채 이전 작업 창(fg_before)으로 포커스만 복원한다.
            if not keep_open and fg_before and fg_before not in (hwnd, main_hwnd):
                try:
                    user32.SetForegroundWindow(fg_before)
                except Exception:
                    pass

    caption_res = None
    if caption and caption.strip():
        time.sleep(0.35)
        caption_res = send_kakao_message(room_name, caption)

    res = {
        "ok": True,
        "confirmed": confirmed,
        "file_count": len(abs_paths),
        "files": [os.path.basename(p) for p in abs_paths],
        "already_open": o.get("already_open", False),
    }
    if caption_res is not None:
        res["caption_ok"] = bool(caption_res.get("ok"))
        if not caption_res.get("ok"):
            res["caption_error"] = caption_res.get("error", "")
    return res


def _download_job_files(file_urls: list[str], fallback_name: str = "", ssl_ctx=None) -> tuple[str, list[str]]:
    """원격 발송 job의 파일 URL 목록을 임시 폴더로 다운로드합니다."""
    tmp_dir = tempfile.mkdtemp(prefix="sheetbot_kakao_send_")
    downloaded: list[str] = []
    for idx, url in enumerate(file_urls):
        parsed = urllib.parse.urlparse(url)
        raw_name = os.path.basename(urllib.parse.unquote(parsed.path or ""))
        if not raw_name and idx == 0 and fallback_name:
            raw_name = fallback_name
        if not raw_name:
            raw_name = f"attachment_{idx + 1}"
        # Windows 금지 문자 제거
        safe_name = re.sub(r'[<>:"/\\|?*]', "_", raw_name).strip() or f"attachment_{idx + 1}"
        dest = os.path.join(tmp_dir, safe_name)
        if os.path.exists(dest):
            stem, ext = os.path.splitext(safe_name)
            dest = os.path.join(tmp_dir, f"{stem}_{idx + 1}{ext}")
        req = urllib.request.Request(url, headers={"User-Agent": "SheetBot-PC-Kakao-Agent/2.3"})
        with urllib.request.urlopen(req, timeout=30, context=ssl_ctx) as resp:
            with open(dest, "wb") as f:
                shutil.copyfileobj(resp, f)
        downloaded.append(dest)
    return tmp_dir, downloaded


_SKIP_SEARCH_DIRS = {
    "node_modules", ".git", ".next", ".venv", "venv", "__pycache__",
    "$recycle.bin", "system volume information", "appdata", ".cache",
}


def search_local_files(
    keywords: str | list[str],
    folder_hint: str = "",
    max_results: int = 15,
    max_depth: int = 6,
) -> list[dict]:
    """내 PC의 주요 사용자 폴더(Desktop/OneDrive/Documents/Downloads/Pictures 등)에서 파일을 고속 검색합니다."""
    if isinstance(keywords, str):
        raw_kws = [keywords]
    else:
        raw_kws = [str(k or "").strip() for k in (keywords or []) if str(k or "").strip()]
    if not raw_kws:
        return []

    # 전체 키워드 + 공백/하이픈/언더바 분리 토큰 생성
    primary_kws = [k.lower() for k in raw_kws]
    tokens: list[str] = []
    for k in primary_kws:
        for tok in re.split(r"[\s\-_.,/\\]+", k):
            t = tok.strip()
            if len(t) >= 2 and t not in tokens:
                tokens.append(t)
    if not tokens:
        tokens = primary_kws

    home = os.path.expanduser("~")
    candidate_roots = [
        os.path.join(home, "OneDrive", "Desktop"),
        os.path.join(home, "Desktop"),
        os.path.join(home, "OneDrive", "Documents"),
        os.path.join(home, "Documents"),
        os.path.join(home, "Downloads"),
        os.path.join(home, "OneDrive", "Pictures"),
        os.path.join(home, "Pictures"),
    ]
    roots: list[str] = []
    seen_real: set[str] = set()
    for r in candidate_roots:
        if os.path.isdir(r):
            rp = os.path.normcase(os.path.realpath(r))
            if rp not in seen_real:
                seen_real.add(rp)
                roots.append(r)

    folder_hint_low = (folder_hint or "").strip().lower()
    scored: list[tuple[float, float, dict]] = []
    start_t = time.perf_counter()

    for root in roots:
        if time.perf_counter() - start_t > 4.0:
            break
        base_depth = root.rstrip("\\/").count(os.sep)
        for dirpath, dirnames, filenames in os.walk(root):
            if time.perf_counter() - start_t > 4.0:
                break
            cur_depth = dirpath.rstrip("\\/").count(os.sep) - base_depth
            if cur_depth >= max_depth:
                dirnames[:] = []
            else:
                dirnames[:] = [
                    d for d in dirnames
                    if d.lower() not in _SKIP_SEARCH_DIRS and not d.startswith(".")
                ]

            dir_low = dirpath.lower()
            dir_bonus = 15.0 if (folder_hint_low and folder_hint_low in dir_low) else 0.0

            for fn in filenames:
                fn_low = fn.lower()
                score = 0.0
                for pk in primary_kws:
                    if fn_low == pk:
                        score += 120.0
                    elif pk in fn_low:
                        score += 80.0
                if score == 0.0:
                    hit_tokens = sum(1 for t in tokens if t in fn_low)
                    if hit_tokens == 0:
                        continue
                    # 토큰 일치율 점수
                    score += (hit_tokens / max(1, len(tokens))) * 60.0 + hit_tokens * 8.0
                    if hit_tokens == len(tokens):
                        score += 20.0
                score += dir_bonus
                full_path = os.path.join(dirpath, fn)
                try:
                    st = os.stat(full_path)
                    mtime = float(st.st_mtime)
                    size = int(st.st_size)
                except OSError:
                    continue
                scored.append((
                    score,
                    mtime,
                    {
                        "path": full_path,
                        "name": fn,
                        "parentDir": os.path.basename(dirpath) or dirpath,
                        "relDir": os.path.relpath(dirpath, home),
                        "size": size,
                        "mtime": dt.datetime.fromtimestamp(mtime, KST).strftime("%Y-%m-%d %H:%M"),
                        "score": round(score, 1),
                    },
                ))

    scored.sort(key=lambda x: (x[0], x[1]), reverse=True)
    return [item for _, _, item in scored[:max_results]]


# ============================================================================
# 1-B. Phase A 원격 PC 액션 (PC_HEALTH / SAVE_LOCAL_FILE / PRINT_FILE / READ_KAKAO_ROOM)
# ============================================================================
def _allowed_sandbox_roots() -> list[str]:
    home = os.path.expanduser("~")
    cands = [
        os.path.join(home, "Documents"),
        os.path.join(home, "OneDrive", "Documents"),
        os.path.join(home, "Desktop"),
        os.path.join(home, "OneDrive", "Desktop"),
        os.path.join(home, "Downloads"),
    ]
    out: list[str] = []
    for c in cands:
        out.append(os.path.normcase(os.path.abspath(c)))
    return out


def _is_within_sandbox(target_path: str) -> bool:
    norm = os.path.normcase(os.path.abspath(target_path))
    for root in _allowed_sandbox_roots():
        if norm == root or norm.startswith(root + os.sep):
            return True
    return False


def _sanitize_rel_path(rel_dir: str) -> str:
    parts = []
    for seg in re.split(r"[\\/]+", str(rel_dir or "")):
        s = re.sub(r'[<>:"|?*]', "_", seg).strip().strip(".")
        if s and s not in (".", ".."):
            parts.append(s[:60])
    return os.path.join(*parts) if parts else ""


def _list_windows_printers() -> tuple[list[str], str]:
    printers: list[str] = []
    default_printer = ""
    if sys.platform != "win32":
        return printers, default_printer
    try:
        ps_cmd = (
            "Get-CimInstance Win32_Printer | "
            "Select-Object Name, Default | ConvertTo-Json -Compress"
        )
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            capture_output=True,
            text=True,
            timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
        )
        if proc.returncode == 0 and proc.stdout.strip():
            parsed = json.loads(proc.stdout.strip())
            items = parsed if isinstance(parsed, list) else [parsed]
            for it in items:
                nm = str(it.get("Name") or "").strip()
                if nm:
                    printers.append(nm)
                    if it.get("Default"):
                        default_printer = nm
    except Exception:
        pass
    return printers, default_printer


def execute_pc_health(watcher=None, rooms_count: int = 0) -> dict:
    """PC 상태·디스크·프린터·카톡 준비상태·브리지 버전 진단 정보 반환"""
    ready, detail = check_kakao_ready()
    home = os.path.expanduser("~")
    disk_info = {}
    try:
        usage = shutil.disk_usage(home)
        total_gb = round(usage.total / (1024 ** 3), 1)
        free_gb = round(usage.free / (1024 ** 3), 1)
        used_pct = round(((usage.total - usage.free) / max(1, usage.total)) * 100, 1)
        disk_info = {"totalGb": total_gb, "freeGb": free_gb, "usedPercent": used_pct}
    except Exception:
        pass

    printers, default_printer = _list_windows_printers()
    open_rooms = [w["title"] for w in list_chat_windows()]
    return {
        "version": AGENT_VERSION,
        "pcName": socket.gethostname() or "Windows-PC",
        "pythonVersion": sys.version.split()[0],
        "kakaoReady": ready,
        "kakaoDetail": detail,
        "openRoomsCount": len(open_rooms),
        "openRooms": open_rooms[:15],
        "syncedRoomsCount": rooms_count,
        "disk": disk_info,
        "defaultPrinter": default_printer,
        "printers": printers[:15],
        "checkedAt": dt.datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S"),
    }


def execute_save_local_file(payload: dict, ssl_ctx=None) -> dict:
    """원격 파일 URL 또는 인라인 본문을 사용자 허용 폴더(기본: 문서\\파투보관함)에 안전 저장"""
    home = os.path.expanduser("~")
    base_root_key = str(payload.get("baseRoot") or "documents").lower().strip()
    if base_root_key == "desktop":
        base_dir = os.path.join(home, "OneDrive", "Desktop") if os.path.isdir(os.path.join(home, "OneDrive", "Desktop")) else os.path.join(home, "Desktop")
    elif base_root_key == "downloads":
        base_dir = os.path.join(home, "Downloads")
    else:
        docs_dir = os.path.join(home, "OneDrive", "Documents") if os.path.isdir(os.path.join(home, "OneDrive", "Documents")) else os.path.join(home, "Documents")
        base_dir = os.path.join(docs_dir, "파투보관함")

    sub_folder = _sanitize_rel_path(str(payload.get("subFolder") or ""))
    target_dir = os.path.join(base_dir, sub_folder) if sub_folder else base_dir
    if not _is_within_sandbox(target_dir):
        return {"ok": False, "error": "허용된 사용자 폴더 범위 밖의 경로는 차단됩니다."}

    raw_name = str(payload.get("fileName") or "").strip()
    file_url = str(payload.get("fileUrl") or "").strip()
    content_b64 = str(payload.get("contentBase64") or "").strip()
    content_text = payload.get("contentText")

    if not raw_name and file_url:
        raw_name = os.path.basename(urllib.parse.unquote(urllib.parse.urlparse(file_url).path or ""))
    safe_name = re.sub(r'[<>:"/\\|?*]', "_", raw_name).strip() or f"filetosheet_{int(time.time())}.dat"

    data_bytes: bytes | None = None
    if file_url:
        req = urllib.request.Request(file_url, headers={"User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}"})
        with urllib.request.urlopen(req, timeout=30, context=ssl_ctx) as resp:
            data_bytes = resp.read()
    elif content_b64:
        data_bytes = base64.b64decode(content_b64)
    elif content_text is not None:
        data_bytes = str(content_text).encode("utf-8")

    if data_bytes is None:
        return {"ok": False, "error": "저장할 파일 URL 또는 본문이 없습니다."}

    os.makedirs(target_dir, exist_ok=True)
    dest = os.path.join(target_dir, safe_name)
    # 기존 파일 덮어쓰기 방지: 중복 시 _1, _2 자동 부여
    if os.path.exists(dest):
        stem, ext = os.path.splitext(safe_name)
        idx = 1
        while os.path.exists(dest) and idx < 1000:
            dest = os.path.join(target_dir, f"{stem}_{idx}{ext}")
            idx += 1

    with open(dest, "wb") as f:
        f.write(data_bytes)

    return {
        "ok": True,
        "savedPath": dest,
        "relPath": os.path.relpath(dest, home),
        "fileName": os.path.basename(dest),
        "size": len(data_bytes),
    }


def execute_print_file(payload: dict, ssl_ctx=None) -> dict:
    """원격 파일 URL, HTML 전표, 또는 허용 폴더 내 로컬 파일을 PC 기본/지정 프린터로 인쇄"""
    if sys.platform != "win32":
        return {"ok": False, "error": "Windows PC에서만 프린터 출력을 지원합니다."}

    printer_name = str(payload.get("printerName") or "").strip()
    file_url = str(payload.get("fileUrl") or "").strip()
    html_content = str(payload.get("htmlContent") or "").strip()
    local_path = str(payload.get("filePath") or "").strip()
    file_name = re.sub(r'[<>:"/\\|?*]', "_", str(payload.get("fileName") or "print_slip")).strip() or "print_slip"

    tmp_dir = None
    target_path = ""
    try:
        if local_path:
            ap = os.path.abspath(os.path.expanduser(local_path))
            if not _is_within_sandbox(ap) or not os.path.isfile(ap):
                return {"ok": False, "error": f"인쇄할 파일을 찾을 수 없거나 허용 폴더 밖입니다: {local_path}"}
            target_path = ap
        elif file_url:
            tmp_dir, downloaded = _download_job_files([file_url], fallback_name=file_name, ssl_ctx=ssl_ctx)
            if not downloaded:
                return {"ok": False, "error": "인쇄할 원격 파일 다운로드 실패"}
            target_path = downloaded[0]
        elif html_content:
            tmp_dir = tempfile.mkdtemp(prefix="fts_print_")
            ext = ".html" if not file_name.lower().endswith((".html", ".htm")) else ""
            target_path = os.path.join(tmp_dir, f"{file_name}{ext}")
            with open(target_path, "w", encoding="utf-8") as f:
                f.write(html_content)
        else:
            return {"ok": False, "error": "인쇄할 파일(fileUrl / htmlContent / filePath)이 없습니다."}

        # HTML 파일은 Edge/Chrome headless로 PDF 변환 후 인쇄 시도 (실패 시 기본 Print verb 폴백)
        print_target = target_path
        if target_path.lower().endswith((".html", ".htm")):
            pdf_out = os.path.splitext(target_path)[0] + ".pdf"
            for browser_exe in (
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            ):
                if os.path.isfile(browser_exe):
                    try:
                        subprocess.run(
                            [
                                browser_exe,
                                "--headless",
                                "--disable-gpu",
                                f"--print-to-pdf={pdf_out}",
                                f"file:///{target_path.replace(os.sep, '/')}",
                            ],
                            timeout=15,
                            capture_output=True,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
                        )
                        if os.path.isfile(pdf_out) and os.path.getsize(pdf_out) > 100:
                            print_target = pdf_out
                            break
                    except Exception:
                        pass

        # PowerShell Start-Process -Verb Print / PrintTo 실행
        if printer_name:
            ps_script = (
                f"Start-Process -FilePath '{print_target.replace(chr(39), chr(39)*2)}' "
                f"-Verb PrintTo -ArgumentList '\"{printer_name}\"' -WindowStyle Hidden"
            )
        else:
            ps_script = (
                f"Start-Process -FilePath '{print_target.replace(chr(39), chr(39)*2)}' "
                f"-Verb Print -WindowStyle Hidden"
            )
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps_script],
            capture_output=True,
            text=True,
            timeout=15,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
        )
        if proc.returncode != 0:
            err_msg = (proc.stderr or proc.stdout or "프린터 스풀러 호출 실패").strip()[:200]
            return {"ok": False, "error": err_msg}

        # 스풀러가 파일을 읽을 시간을 잠깐 확보
        if tmp_dir:
            time.sleep(2.5)
        return {
            "ok": True,
            "printedFile": os.path.basename(print_target),
            "printerName": printer_name or "기본 프린터",
        }
    except Exception as e:
        return {"ok": False, "error": f"인쇄 실행 오류: {e}"}
    finally:
        if tmp_dir:
            shutil.rmtree(tmp_dir, ignore_errors=True)


def execute_read_kakao_room(watcher, room_name: str, limit: int = 40) -> dict:
    """내 PC 카카오톡 로컬 DB(kakao_native)에서 특정 대화방의 최근 대화 내역을 읽어 반환"""
    want = str(room_name or "").strip()
    if not want:
        return {"ok": False, "error": "조회할 대화방 이름이 비어 있습니다.", "messages": []}

    if watcher is None or not watcher._ensure_initialized() or watcher.acct is None:
        return {
            "ok": False,
            "error": "PC 카카오톡 로컬 DB 리더가 아직 초기화되지 않았습니다(PC 카톡 로그인 및 cryptography 필요).",
            "messages": [],
        }

    acct = watcher.acct
    target_room = None
    want_low = want.lower()
    for r in acct.rooms:
        nm = str(r.get("name") or r.get("title") or "").strip()
        if nm.lower() == want_low:
            target_room = r
            break
    if not target_room:
        for r in acct.rooms:
            nm = str(r.get("name") or r.get("title") or "").strip()
            if want_low in nm.lower() or nm.lower() in want_low:
                target_room = r
                break

    if not target_room:
        return {"ok": False, "error": f"PC 카카오톡 DB에서 '{want}' 대화방을 찾지 못했습니다.", "messages": []}

    cid = target_room["id"]
    if not acct.readable(cid):
        acct.scan_rooms([cid], hex_only=True)
    if not acct.readable(cid):
        return {
            "ok": False,
            "roomName": target_room.get("name") or want,
            "error": f"'{target_room.get('name') or want}' 대화방이 현재 PC 카카오톡에서 열려 있지 않아 복호화 키를 읽을 수 없습니다. (대화방을 한 번 열어두면 즉시 조회 가능합니다.)",
            "messages": [],
        }

    rows = acct.read_recent(cid, max(5, min(int(limit or 40), 80)))
    messages: list[dict] = []
    for r in rows:
        ev = watcher._format_message_row(r, target_room)
        if ev:
            messages.append({
                "time": ev.get("sentAtStr") or "",
                "sender": ev.get("senderName") or "",
                "mine": bool(ev.get("mine")),
                "message": ev.get("message") or "",
            })

    return {
        "ok": True,
        "roomName": target_room.get("name") or want,
        "roomType": TYPE_KO.get(str(target_room.get("type") or ""), str(target_room.get("type") or "")),
        "count": len(messages),
        "messages": messages,
    }


# ============================================================================
# 1-C. Phase B 원격 PC 액션 (EXCEL_APPEND / READ_LOCAL_DOC / ZIP_AND_SEND / CONVERT_TO_PDF / WATCH_FOLDER)
# ============================================================================
def _read_xlsx_without_openpyxl(xlsx_path: str, max_rows: int = 60) -> tuple[list[str], list[list[str]]]:
    """openpyxl이 없어도 표준 zipfile + XML만으로 .xlsx 첫 시트 내용을 읽어내는 무의존 폴백"""
    with zipfile.ZipFile(xlsx_path, "r") as zf:
        names = zf.namelist()
        shared: list[str] = []
        if "xl/sharedStrings.xml" in names:
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root.iter():
                if si.tag.endswith("}si") or si.tag == "si":
                    txt = "".join(t.text or "" for t in si.iter() if t.tag.endswith("}t") or t.tag == "t")
                    shared.append(txt)
        sheet_files = sorted(n for n in names if re.match(r"xl/worksheets/sheet\d+\.xml$", n))
        if not sheet_files:
            return [], []
        sroot = ET.fromstring(zf.read(sheet_files[0]))
        rows_out: list[list[str]] = []
        for row_el in sroot.iter():
            if not (row_el.tag.endswith("}row") or row_el.tag == "row"):
                continue
            vals: list[str] = []
            for c in row_el:
                if not (c.tag.endswith("}c") or c.tag == "c"):
                    continue
                ctype = c.attrib.get("t", "")
                v_el = next((ch for ch in c if ch.tag.endswith("}v") or ch.tag == "v"), None)
                if ctype == "inlineStr":
                    val = "".join(t.text or "" for t in c.iter() if t.tag.endswith("}t") or t.tag == "t")
                elif v_el is not None and v_el.text is not None:
                    if ctype == "s":
                        idx = int(v_el.text)
                        val = shared[idx] if 0 <= idx < len(shared) else v_el.text
                    else:
                        val = v_el.text
                else:
                    val = ""
                vals.append(str(val).strip())
            if any(vals):
                rows_out.append(vals)
            if len(rows_out) >= max_rows:
                break
        return [os.path.basename(f) for f in sheet_files], rows_out


def execute_read_local_doc(payload: dict) -> dict:
    """허용 폴더 내 로컬 엑셀(.xlsx/.csv) 또는 텍스트 문서 내용을 추출해 AI 질의용으로 반환"""
    raw_path = str(payload.get("filePath") or "").strip()
    keyword = str(payload.get("keyword") or "").strip()
    max_rows = max(10, min(int(payload.get("maxRows") or 60), 150))

    target_path = ""
    if raw_path:
        ap = os.path.abspath(os.path.expanduser(raw_path))
        if _is_within_sandbox(ap) and os.path.isfile(ap):
            target_path = ap
    if not target_path and keyword:
        hits = search_local_files([keyword], folder_hint=str(payload.get("folderHint") or ""), max_results=5)
        for h in hits:
            if _is_within_sandbox(h["path"]) and os.path.isfile(h["path"]):
                target_path = h["path"]
                break

    if not target_path:
        return {"ok": False, "error": f"허용된 PC 폴더에서 '{keyword or raw_path}' 문서를 찾지 못했습니다."}

    ext = os.path.splitext(target_path)[1].lower()
    home = os.path.expanduser("~")
    rel_path = os.path.relpath(target_path, home)
    try:
        if ext == ".xlsx":
            rows_str: list[str] = []
            sheet_names: list[str] = []
            try:
                import openpyxl  # type: ignore
                wb = openpyxl.load_workbook(target_path, read_only=True, data_only=True)
                sheet_names = list(wb.sheetnames)
                ws = wb[sheet_names[0]]
                for idx, r in enumerate(ws.iter_rows(values_only=True)):
                    if idx >= max_rows:
                        break
                    cells = [str(c if c is not None else "").strip() for c in r]
                    if any(cells):
                        rows_str.append(" | ".join(cells))
                wb.close()
            except ImportError:
                sheet_names, parsed_rows = _read_xlsx_without_openpyxl(target_path, max_rows=max_rows)
                rows_str = [" | ".join(r) for r in parsed_rows]
            content = "\n".join(rows_str)[:8000]
            return {
                "ok": True,
                "fileName": os.path.basename(target_path),
                "relPath": rel_path,
                "sheets": sheet_names,
                "rowCount": len(rows_str),
                "content": content,
            }
        elif ext in (".csv", ".txt", ".md", ".json", ".log"):
            raw = Path(target_path).read_bytes()
            text = ""
            for enc in ("utf-8-sig", "utf-8", "cp949", "euc-kr"):
                try:
                    text = raw.decode(enc)
                    break
                except UnicodeDecodeError:
                    continue
            if not text:
                text = raw.decode("utf-8", errors="replace")
            lines = text.splitlines()[:max_rows]
            return {
                "ok": True,
                "fileName": os.path.basename(target_path),
                "relPath": rel_path,
                "rowCount": len(lines),
                "content": "\n".join(lines)[:8000],
            }
        else:
            return {
                "ok": False,
                "error": f"현재 원격 내용 조회는 .xlsx, .csv, .txt, .md, .json 형식을 지원합니다(대상: {ext}).",
            }
    except Exception as e:
        return {"ok": False, "error": f"문서 읽기 오류: {e}"}


def execute_excel_append(payload: dict) -> dict:
    """파투 시트 행 데이터를 사내 로컬 .xlsx 또는 .csv 파일 맨 아래 행으로 안전하게 추가"""
    import csv

    raw_path = str(payload.get("filePath") or "").strip()
    sheet_name = str(payload.get("sheetName") or "").strip()
    row_data = payload.get("rowData") if isinstance(payload.get("rowData"), dict) else {}
    if not row_data:
        return {"ok": False, "error": "추가할 행 데이터(rowData)가 비어 있습니다."}

    home = os.path.expanduser("~")
    if not raw_path:
        docs_dir = os.path.join(home, "OneDrive", "Documents") if os.path.isdir(os.path.join(home, "OneDrive", "Documents")) else os.path.join(home, "Documents")
        raw_path = os.path.join(docs_dir, "파투보관함", "파투_자동연동장부.csv")

    target_path = os.path.abspath(os.path.expanduser(raw_path))
    if not _is_within_sandbox(target_path):
        return {"ok": False, "error": "허용된 사용자 폴더 범위 밖의 엑셀 경로는 차단됩니다."}

    os.makedirs(os.path.dirname(target_path), exist_ok=True)
    ext = os.path.splitext(target_path)[1].lower()
    clean_row = {str(k): str(v if v is not None else "") for k, v in row_data.items() if not str(k).startswith("_")}

    try:
        if ext == ".csv":
            exists = os.path.isfile(target_path) and os.path.getsize(target_path) > 0
            headers: list[str] = list(clean_row.keys())
            existing_rows: list[list[str]] = []
            header_expanded = False
            if exists:
                with open(target_path, "r", encoding="utf-8-sig", newline="") as rf:
                    reader = csv.reader(rf)
                    first = next(reader, None)
                    if first:
                        headers = [h.strip() for h in first if h.strip()]
                        orig_len = len(headers)
                        for k in clean_row.keys():
                            if k not in headers:
                                headers.append(k)
                        if len(headers) > orig_len:
                            header_expanded = True
                            existing_rows = list(reader)
            if header_expanded:
                with open(target_path, "w", encoding="utf-8-sig", newline="") as wf:
                    writer = csv.writer(wf)
                    writer.writerow(headers)
                    for r in existing_rows:
                        writer.writerow(r + [""] * max(0, len(headers) - len(r)))
                    writer.writerow([clean_row.get(h, "") for h in headers])
            else:
                with open(target_path, "a", encoding="utf-8-sig", newline="") as wf:
                    writer = csv.writer(wf)
                    if not exists:
                        writer.writerow(headers)
                    writer.writerow([clean_row.get(h, "") for h in headers])
            return {"ok": True, "filePath": target_path, "relPath": os.path.relpath(target_path, home), "format": "csv"}

        if ext == ".xlsx":
            try:
                import openpyxl  # type: ignore
            except ImportError:
                subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "openpyxl"], check=False, timeout=60)
                import openpyxl  # type: ignore

            if os.path.isfile(target_path):
                wb = openpyxl.load_workbook(target_path)
                ws = wb[sheet_name] if (sheet_name and sheet_name in wb.sheetnames) else wb.active
                existing_headers = [str(c.value or "").strip() for c in ws[1]] if ws.max_row >= 1 else []
                if not any(existing_headers):
                    existing_headers = list(clean_row.keys())
                    ws.append(existing_headers)
                else:
                    for k in clean_row.keys():
                        if k not in existing_headers:
                            existing_headers.append(k)
                            ws.cell(row=1, column=len(existing_headers), value=k)
                ws.append([clean_row.get(h, "") for h in existing_headers])
            else:
                wb = openpyxl.Workbook()
                ws = wb.active
                if sheet_name:
                    ws.title = sheet_name[:31]
                headers = list(clean_row.keys())
                ws.append(headers)
                ws.append([clean_row.get(h, "") for h in headers])
            wb.save(target_path)
            wb.close()
            return {"ok": True, "filePath": target_path, "relPath": os.path.relpath(target_path, home), "format": "xlsx"}

        return {"ok": False, "error": f"지원하지 않는 장부 형식입니다({ext}). .xlsx 또는 .csv를 지정해 주세요."}
    except Exception as e:
        return {"ok": False, "error": f"로컬 엑셀 행 추가 오류: {e}"}


def execute_convert_to_pdf(payload: dict) -> dict:
    """로컬 .xlsx / .docx / .html 파일을 PDF로 변환하고, roomName 지정 시 카톡으로 즉시 발송"""
    raw_path = str(payload.get("filePath") or "").strip()
    keyword = str(payload.get("keyword") or "").strip()
    room_name = str(payload.get("roomName") or "").strip()
    message = str(payload.get("message") or "").strip()

    target_path = ""
    if raw_path:
        ap = os.path.abspath(os.path.expanduser(raw_path))
        if _is_within_sandbox(ap) and os.path.isfile(ap):
            target_path = ap
    if not target_path and keyword:
        hits = search_local_files([keyword], max_results=5)
        for h in hits:
            if _is_within_sandbox(h["path"]) and os.path.isfile(h["path"]):
                target_path = h["path"]
                break
    if not target_path:
        return {"ok": False, "error": f"PDF로 변환할 파일을 찾지 못했습니다: {keyword or raw_path}"}

    ext = os.path.splitext(target_path)[1].lower()
    stem = os.path.splitext(os.path.basename(target_path))[0]
    tmp_dir = tempfile.mkdtemp(prefix="fts_pdf_")
    pdf_path = os.path.join(tmp_dir, f"{stem}.pdf")

    try:
        if ext == ".pdf":
            pdf_path = target_path
        elif ext in (".html", ".htm"):
            converted = False
            for browser_exe in (
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            ):
                if os.path.isfile(browser_exe):
                    subprocess.run(
                        [browser_exe, "--headless", "--disable-gpu", f"--print-to-pdf={pdf_path}", f"file:///{target_path.replace(os.sep, '/')}"],
                        timeout=20,
                        capture_output=True,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
                    )
                    if os.path.isfile(pdf_path) and os.path.getsize(pdf_path) > 100:
                        converted = True
                        break
            if not converted:
                return {"ok": False, "error": "HTML→PDF 변환용 Edge/Chrome을 찾지 못했습니다."}
        elif ext in (".xlsx", ".xls", ".docx", ".doc") and sys.platform == "win32":
            esc_in = target_path.replace("'", "''")
            esc_out = pdf_path.replace("'", "''")
            if ext in (".xlsx", ".xls"):
                ps = (
                    f"$app = New-Object -ComObject Excel.Application; $app.Visible = $false; $app.DisplayAlerts = $false; "
                    f"try {{ $wb = $app.Workbooks.Open('{esc_in}', 0, $true); $wb.ExportAsFixedFormat(0, '{esc_out}'); $wb.Close($false) }} "
                    f"finally {{ $app.Quit() }}"
                )
            else:
                ps = (
                    f"$app = New-Object -ComObject Word.Application; $app.Visible = $false; "
                    f"try {{ $doc = $app.Documents.Open('{esc_in}', $false, $true); $doc.ExportAsFixedFormat('{esc_out}', 17); $doc.Close($false) }} "
                    f"finally {{ $app.Quit() }}"
                )
            proc = subprocess.run(
                ["powershell", "-NoProfile", "-Command", ps],
                capture_output=True,
                text=True,
                timeout=35,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
            )
            if not os.path.isfile(pdf_path) or os.path.getsize(pdf_path) < 100:
                return {"ok": False, "error": f"Office PDF 변환 실패(Excel/Word 설치 필요): {(proc.stderr or '')[:160]}"}
        else:
            return {"ok": False, "error": f"PDF 변환을 지원하지 않는 파일 형식입니다: {ext}"}

        if room_name:
            send_res = send_kakao_file(room_name, [pdf_path], caption=message or f"{os.path.basename(pdf_path)} PDF 변환 파일 전달드립니다.")
            return {
                "ok": bool(send_res.get("ok")),
                "pdfName": os.path.basename(pdf_path),
                "sentToRoom": room_name,
                "error": send_res.get("error", ""),
            }

        # roomName 미지정 시 원본과 같은 폴더에 저장
        saved_dest = os.path.join(os.path.dirname(target_path), f"{stem}.pdf")
        if saved_dest != pdf_path:
            shutil.copy2(pdf_path, saved_dest)
        return {"ok": True, "pdfName": os.path.basename(saved_dest), "savedPath": saved_dest}
    except Exception as e:
        return {"ok": False, "error": f"PDF 변환 오류: {e}"}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def execute_zip_and_send(payload: dict) -> dict:
    """복수 로컬 파일을 ZIP으로 압축해 지정 카카오톡 대화방으로 발송"""
    room_name = str(payload.get("roomName") or "").strip()
    message = str(payload.get("message") or "").strip()
    zip_name = re.sub(r'[<>:"/\\|?*]', "_", str(payload.get("zipName") or "파투_증빙모음")).strip() or "파투_증빙모음"
    if not zip_name.lower().endswith(".zip"):
        zip_name += ".zip"

    paths: list[str] = []
    for p in (payload.get("filePaths") or []):
        ap = os.path.abspath(os.path.expanduser(str(p).strip()))
        if _is_within_sandbox(ap) and os.path.isfile(ap) and ap not in paths:
            paths.append(ap)

    if not paths and payload.get("searchKeywords"):
        hits = search_local_files(payload.get("searchKeywords"), folder_hint=str(payload.get("folderHint") or ""), max_results=int(payload.get("maxFiles") or 10))
        for h in hits:
            if _is_within_sandbox(h["path"]) and os.path.isfile(h["path"]) and h["path"] not in paths:
                paths.append(h["path"])

    if not paths:
        return {"ok": False, "error": "압축할 파일을 허용 폴더에서 찾지 못했습니다."}
    if not room_name:
        return {"ok": False, "error": "압축 파일을 보낼 카톡 대화방 이름이 필요합니다."}

    tmp_dir = tempfile.mkdtemp(prefix="fts_zip_")
    zip_path = os.path.join(tmp_dir, zip_name)
    try:
        used_names: set[str] = set()
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for p in paths[:20]:
                bn = os.path.basename(p)
                arc = bn
                idx = 1
                while arc in used_names:
                    stem, ext = os.path.splitext(bn)
                    arc = f"{stem}_{idx}{ext}"
                    idx += 1
                used_names.add(arc)
                zf.write(p, arcname=arc)
        send_res = send_kakao_file(
            room_name,
            [zip_path],
            caption=message or f"{zip_name} ({len(used_names)}개 파일 압축) 전달드립니다.",
        )
        return {
            "ok": bool(send_res.get("ok")),
            "zipName": zip_name,
            "fileCount": len(used_names),
            "files": sorted(used_names),
            "sentToRoom": room_name,
            "error": send_res.get("error", ""),
        }
    except Exception as e:
        return {"ok": False, "error": f"ZIP 압축 발송 오류: {e}"}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


WATCH_ALLOWED_EXTS = {".pdf", ".jpg", ".jpeg", ".png", ".xlsx", ".xls", ".csv", ".docx", ".txt", ".hwp"}


class LocalFolderAutoUploader:
    """지정된 로컬 스캔/드롭 폴더를 감시하여 새 파일을 파투(FileToSheet)로 자동 업로드합니다."""

    def __init__(self, fts_server_url: str, phone: str, pc_name: str, ssl_ctx):
        self.fts_server_url = fts_server_url.rstrip("/")
        self.phone = phone
        self.pc_name = pc_name
        self.ssl_ctx = ssl_ctx
        self.state_path = app_home() / "watch_folder_seen.json"
        self.seen: dict[str, str] = self._load_seen()
        self.folders: list[str] = self._load_watch_folders()

    def _load_seen(self) -> dict[str, str]:
        try:
            if self.state_path.exists():
                data = json.loads(self.state_path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return {str(k): str(v) for k, v in data.items()}
        except Exception:
            pass
        return {}

    def _save_seen(self) -> None:
        try:
            self.state_path.write_text(json.dumps(self.seen, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass

    def _load_watch_folders(self) -> list[str]:
        cfg = load_saved_config()
        raw = cfg.get("watchFolders")
        out: list[str] = []
        if isinstance(raw, list):
            for p in raw:
                ap = os.path.abspath(os.path.expanduser(str(p).strip()))
                if _is_within_sandbox(ap) and ap not in out:
                    out.append(ap)
        return out

    def manage(self, payload: dict) -> dict:
        op = str(payload.get("op") or "list").lower().strip()
        raw_folder = str(payload.get("folderPath") or "").strip()
        cfg = load_saved_config()

        if op == "add" and raw_folder:
            ap = os.path.abspath(os.path.expanduser(raw_folder))
            if not _is_within_sandbox(ap):
                return {"ok": False, "error": "허용된 사용자 폴더 범위(문서/바탕화면/다운로드)만 감시 등록할 수 있습니다."}
            os.makedirs(ap, exist_ok=True)
            if ap not in self.folders:
                self.folders.append(ap)
                cfg["watchFolders"] = self.folders
                save_config(cfg)
            return {"ok": True, "op": "add", "folders": list(self.folders)}

        if op == "remove" and raw_folder:
            ap = os.path.abspath(os.path.expanduser(raw_folder))
            self.folders = [f for f in self.folders if os.path.normcase(f) != os.path.normcase(ap)]
            cfg["watchFolders"] = self.folders
            save_config(cfg)
            return {"ok": True, "op": "remove", "folders": list(self.folders)}

        return {"ok": True, "op": "list", "folders": list(self.folders)}

    def _upload_file_to_fts(self, file_path: Path) -> bool:
        if not self.phone or not self.fts_server_url:
            return False
        try:
            policy = load_media_policy()
            max_bytes = int(policy["mediaMaxMb"]) * 1024 * 1024
            ok_ext, _ = check_media_extension_allowed(file_path.name, policy)
            if not ok_ext:
                return False
            data = file_path.read_bytes()
            if not data:
                return False
            mime = mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
            data, upload_name, mime, _note = optimize_image_bytes(data, file_path.name, mime, policy)
            if len(data) > max_bytes:
                return False
            pairing_code = compute_fts_pairing_code(self.phone)
            file_hash = hashlib.sha256(data).hexdigest()
            endpoint = f"{self.fts_server_url}/api/staging/kakao-media"

            # 사전 해시 중복 확인 (이미 존재 시 바이너리 전송 생략)
            try:
                chk_body = json.dumps({
                    "action": "check_hash",
                    "phoneNumber": self.phone,
                    "pairingCode": pairing_code,
                    "fileHash": file_hash,
                    "bindIfFound": True,
                    "fileName": upload_name,
                    "roomName": f"PC폴더감시({file_path.parent.name})",
                    "senderName": self.pc_name,
                    "messageType": "파일",
                    "direction": "수신",
                    "sentAtStr": dt.datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S"),
                    "pcName": self.pc_name,
                }).encode("utf-8")
                chk_req = urllib.request.Request(
                    endpoint,
                    data=chk_body,
                    method="POST",
                    headers={
                        "Content-Type": "application/json; charset=utf-8",
                        "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                    },
                )
                with urllib.request.urlopen(chk_req, timeout=15, context=self.ssl_ctx) as chk_resp:
                    chk_res = json.loads(chk_resp.read().decode("utf-8", errors="replace"))
                    if chk_res.get("success") and chk_res.get("exists"):
                        return True
            except Exception:
                pass

            boundary = f"----FtsWatch{uuid.uuid4().hex[:12]}"
            parts: list[bytes] = []
            fields = {
                "phoneNumber": self.phone,
                "pairingCode": pairing_code,
                "roomName": f"PC폴더감시({file_path.parent.name})",
                "senderName": self.pc_name,
                "messageType": "파일",
                "direction": "수신",
                "sentAtStr": dt.datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S"),
                "pcName": self.pc_name,
            }
            for k, v in fields.items():
                parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode("utf-8"))
            parts.append(
                f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{upload_name}"\r\nContent-Type: {mime}\r\n\r\n'.encode("utf-8")
                + data + b"\r\n"
            )
            parts.append(f"--{boundary}--\r\n".encode("utf-8"))
            body = b"".join(parts)
            req = urllib.request.Request(
                endpoint,
                data=body,
                method="POST",
                headers={
                    "Content-Type": f"multipart/form-data; boundary={boundary}",
                    "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                },
            )
            with urllib.request.urlopen(req, timeout=25, context=self.ssl_ctx) as resp:
                return 200 <= resp.status < 300
        except Exception:
            return False

    def scan_once(self) -> None:
        if not self.folders:
            return
        policy = load_media_policy()
        max_per_cycle = int(policy.get("mediaMaxPerCycle", 5))
        delay_sec = float(policy.get("mediaUploadDelaySec", 1.2))
        now = time.time()
        uploaded_this_cycle = 0
        dirty = False
        for folder in list(self.folders):
            if not os.path.isdir(folder):
                continue
            try:
                for entry in os.scandir(folder):
                    if uploaded_this_cycle >= max_per_cycle:
                        break
                    if not entry.is_file():
                        continue
                    p = Path(entry.path)
                    if p.suffix.lower() not in WATCH_ALLOWED_EXTS:
                        continue
                    st = entry.stat()
                    sig = f"{st.st_size}:{int(st.st_mtime)}"
                    key = os.path.normcase(str(p))
                    if self.seen.get(key) == sig:
                        continue
                    # 최초 등록 시 폴더에 이미 쌓여 있던 오래된 파일(10분 이전)은 일괄 업로드하지 않고 기준점으로만 기록
                    if key not in self.seen and (now - st.st_mtime) > 600:
                        self.seen[key] = sig
                        dirty = True
                        continue
                    if self._upload_file_to_fts(p):
                        self.seen[key] = sig
                        dirty = True
                        uploaded_this_cycle += 1
                        ts = time.strftime("%H:%M:%S")
                        print(f"[{ts}] 📂 [폴더감시→파투적재] {p.name} 업로드 완료!")
                        if delay_sec > 0:
                            time.sleep(delay_sec)
            except Exception:
                continue
        if dirty:
            self._save_seen()

    def start_background_thread(self) -> None:
        def _loop():
            while True:
                try:
                    self.scan_once()
                except Exception:
                    pass
                time.sleep(5.0)

        t = threading.Thread(target=_loop, daemon=True)
        t.start()


# ============================================================================
# 1-D. Phase C 원격 PC 액션 (BATCH_KAKAO_SEND / SCHEDULED_KAKAO / EXPORT_TO_ERP_DIR)
# ============================================================================
def execute_batch_kakao_send(payload: dict, ssl_ctx=None) -> dict:
    """다수 거래처 카톡방에 안전 간격(기본 4.5초)으로 문자·파일을 순차 일괄 발송합니다."""
    items = payload.get("items")
    if not isinstance(items, list) or not items:
        return {"ok": False, "error": "일괄 발송할 항목(items)이 비어 있습니다."}
    if len(items) > 30:
        items = items[:30]

    interval_sec = max(2.5, min(float(payload.get("intervalSec") or 4.5), 15.0))
    results: list[dict] = []
    sent_count = 0
    failed_count = 0

    for idx, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        room = str(item.get("roomName") or "").strip()
        msg = str(item.get("message") or "").strip()
        f_paths = [str(p).strip() for p in (item.get("filePaths") or []) if str(p).strip()]
        f_urls = [str(u).strip() for u in (item.get("fileUrls") or []) if str(u).strip()]
        f_name = str(item.get("fileName") or "").strip()

        if not room:
            failed_count += 1
            results.append({"roomName": "", "ok": False, "error": "대화방 이름 누락"})
            continue

        tmp_dir = None
        try:
            local_files = [os.path.abspath(os.path.expanduser(p)) for p in f_paths if _is_within_sandbox(p) and os.path.isfile(os.path.abspath(os.path.expanduser(p)))]
            if f_urls:
                tmp_dir, downloaded = _download_job_files(f_urls, fallback_name=f_name, ssl_ctx=ssl_ctx)
                local_files.extend(downloaded)
            if local_files:
                r = send_kakao_file(room, local_files, caption=msg)
            else:
                r = send_kakao_message(room, msg)
            if r.get("ok"):
                sent_count += 1
                results.append({"roomName": room, "ok": True})
            else:
                failed_count += 1
                results.append({"roomName": room, "ok": False, "error": str(r.get("error") or "전송 실패")})
        except Exception as e:
            failed_count += 1
            results.append({"roomName": room, "ok": False, "error": str(e)})
        finally:
            if tmp_dir:
                shutil.rmtree(tmp_dir, ignore_errors=True)

        if idx < len(items) - 1:
            time.sleep(interval_sec)

    return {
        "ok": sent_count > 0 and failed_count == 0,
        "partialOk": sent_count > 0,
        "total": len(results),
        "sentCount": sent_count,
        "failedCount": failed_count,
        "results": results,
    }


def _parse_kst_datetime(raw: str) -> dt.datetime | None:
    s = str(raw or "").strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M"):
        try:
            return dt.datetime.strptime(s[:19], fmt).replace(tzinfo=KST)
        except ValueError:
            continue
    return None


class LocalKakaoScheduler:
    """PC 로컬 영구 저장 기반 카카오톡 예약 발송 스케줄러 (재부팅/업데이트 후에도 유지)"""

    def __init__(self, ssl_ctx):
        self.ssl_ctx = ssl_ctx
        self.store_path = app_home() / "scheduled_kakao_jobs.json"
        self._lock = threading.Lock()
        self.jobs: list[dict] = self._load()

    def _load(self) -> list[dict]:
        try:
            if self.store_path.exists():
                data = json.loads(self.store_path.read_text(encoding="utf-8"))
                if isinstance(data, list):
                    return data
        except Exception:
            pass
        return []

    def _save(self) -> None:
        try:
            # 최근 100건만 유지
            self.store_path.write_text(
                json.dumps(self.jobs[-100:], ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        except Exception:
            pass

    def pending_count(self) -> int:
        with self._lock:
            return sum(1 for j in self.jobs if j.get("status") == "PENDING")

    def manage(self, payload: dict) -> dict:
        op = str(payload.get("op") or "list").lower().strip()
        with self._lock:
            if op == "add":
                room = str(payload.get("roomName") or "").strip()
                msg = str(payload.get("message") or "").strip()
                run_at_raw = str(payload.get("runAtKst") or payload.get("runAtIso") or "").strip()
                run_dt = _parse_kst_datetime(run_at_raw)
                if not room:
                    return {"ok": False, "error": "예약 발송할 대화방 이름이 필요합니다."}
                if not run_dt:
                    return {"ok": False, "error": f"예약 시각 형식(YYYY-MM-DD HH:MM)이 올바르지 않습니다: {run_at_raw}"}
                f_paths = [
                    os.path.abspath(os.path.expanduser(str(p).strip()))
                    for p in (payload.get("filePaths") or [])
                    if str(p).strip() and _is_within_sandbox(os.path.abspath(os.path.expanduser(str(p).strip())))
                ]
                f_urls = [str(u).strip() for u in (payload.get("fileUrls") or []) if str(u).strip()]
                if not msg and not f_paths and not f_urls:
                    return {"ok": False, "error": "예약 발송할 메시지 또는 파일이 필요합니다."}
                sched_id = f"sch_{int(time.time())}_{uuid.uuid4().hex[:6]}"
                entry = {
                    "scheduleId": sched_id,
                    "roomName": room,
                    "message": msg,
                    "filePaths": f_paths,
                    "fileUrls": f_urls,
                    "fileName": str(payload.get("fileName") or "").strip(),
                    "runAtKst": run_dt.strftime("%Y-%m-%d %H:%M:%S"),
                    "runAtTs": int(run_dt.timestamp()),
                    "status": "PENDING",
                    "createdAt": dt.datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S"),
                }
                self.jobs.append(entry)
                self._save()
                return {"ok": True, "op": "add", "job": entry, "pendingCount": sum(1 for j in self.jobs if j.get("status") == "PENDING")}

            if op == "cancel":
                target_id = str(payload.get("scheduleId") or "").strip()
                target_room = str(payload.get("roomName") or "").strip().lower()
                cancelled = 0
                for j in self.jobs:
                    if j.get("status") != "PENDING":
                        continue
                    if (target_id and j.get("scheduleId") == target_id) or (
                        not target_id and target_room and target_room in str(j.get("roomName") or "").lower()
                    ):
                        j["status"] = "CANCELLED"
                        cancelled += 1
                self._save()
                return {"ok": True, "op": "cancel", "cancelledCount": cancelled}

            pending = [j for j in self.jobs if j.get("status") == "PENDING"]
            pending.sort(key=lambda x: x.get("runAtTs", 0))
            return {"ok": True, "op": "list", "jobs": pending, "pendingCount": len(pending)}

    def tick_once(self) -> None:
        now_ts = int(time.time())
        due_jobs: list[dict] = []
        with self._lock:
            for j in self.jobs:
                if j.get("status") == "PENDING" and int(j.get("runAtTs") or 0) <= now_ts:
                    j["status"] = "RUNNING"
                    due_jobs.append(j)
            if due_jobs:
                self._save()

        for j in due_jobs:
            room = str(j.get("roomName") or "")
            msg = str(j.get("message") or "")
            f_paths = [p for p in (j.get("filePaths") or []) if os.path.isfile(p)]
            f_urls = list(j.get("fileUrls") or [])
            tmp_dir = None
            ok = False
            err = ""
            try:
                local_files = list(f_paths)
                if f_urls:
                    tmp_dir, downloaded = _download_job_files(f_urls, fallback_name=str(j.get("fileName") or ""), ssl_ctx=self.ssl_ctx)
                    local_files.extend(downloaded)
                res = send_kakao_file(room, local_files, caption=msg) if local_files else send_kakao_message(room, msg)
                ok = bool(res.get("ok"))
                err = str(res.get("error") or "")
            except Exception as e:
                ok = False
                err = str(e)
            finally:
                if tmp_dir:
                    shutil.rmtree(tmp_dir, ignore_errors=True)

            with self._lock:
                j["status"] = "SENT" if ok else "FAILED"
                j["executedAt"] = dt.datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S")
                if err:
                    j["error"] = err
                self._save()
            ts = time.strftime("%H:%M:%S")
            print(f"[{ts}] ⏰ [예약카톡 {'성공' if ok else '실패'}] [{room}] {msg[:30]} {err}")

    def start_background_thread(self) -> None:
        def _loop():
            while True:
                try:
                    self.tick_once()
                except Exception:
                    pass
                time.sleep(10.0)

        t = threading.Thread(target=_loop, daemon=True)
        t.start()


def execute_export_to_erp_dir(payload: dict, ssl_ctx=None) -> dict:
    """더존 SmartA / 위하고 / 이카운트 등 ERP 업로드용 파일을 PC 지정 폴더에 자동 배치합니다."""
    import csv

    erp_type = _sanitize_rel_path(str(payload.get("erpType") or "더존_SmartA")) or "더존_SmartA"
    custom_dir = str(payload.get("targetDir") or "").strip()
    open_folder = bool(payload.get("openFolder", False))

    home = os.path.expanduser("~")
    if custom_dir:
        target_dir = os.path.abspath(os.path.expanduser(custom_dir))
    else:
        docs_dir = os.path.join(home, "OneDrive", "Documents") if os.path.isdir(os.path.join(home, "OneDrive", "Documents")) else os.path.join(home, "Documents")
        target_dir = os.path.join(docs_dir, "파투_ERP업로드", erp_type)

    if not _is_within_sandbox(target_dir):
        return {"ok": False, "error": "허용된 사용자 폴더 범위 밖의 ERP 경로는 차단됩니다."}

    os.makedirs(target_dir, exist_ok=True)
    raw_name = str(payload.get("fileName") or "").strip()
    file_url = str(payload.get("fileUrl") or "").strip()
    content_b64 = str(payload.get("contentBase64") or "").strip()
    rows = payload.get("rows")

    today_tag = dt.datetime.now(KST).strftime("%Y%m%d_%H%M")
    safe_name = re.sub(r'[<>:"/\\|?*]', "_", raw_name).strip() or f"{erp_type}_전표_{today_tag}.csv"

    dest = os.path.join(target_dir, safe_name)
    if os.path.exists(dest):
        stem, ext = os.path.splitext(safe_name)
        idx = 1
        while os.path.exists(dest) and idx < 1000:
            dest = os.path.join(target_dir, f"{stem}_{idx}{ext}")
            idx += 1

    try:
        if file_url:
            req = urllib.request.Request(file_url, headers={"User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}"})
            with urllib.request.urlopen(req, timeout=30, context=ssl_ctx) as resp:
                data = resp.read()
            Path(dest).write_bytes(data)
        elif content_b64:
            Path(dest).write_bytes(base64.b64decode(content_b64))
        elif isinstance(rows, list) and rows:
            headers: list[str] = []
            for r in rows:
                if isinstance(r, dict):
                    for k in r.keys():
                        ks = str(k)
                        if not ks.startswith("_") and ks not in headers:
                            headers.append(ks)
            if not dest.lower().endswith(".csv"):
                dest = os.path.splitext(dest)[0] + ".csv"
            with open(dest, "w", encoding="utf-8-sig", newline="") as wf:
                writer = csv.writer(wf)
                writer.writerow(headers)
                for r in rows:
                    if isinstance(r, dict):
                        writer.writerow([str(r.get(h, "") if r.get(h) is not None else "") for h in headers])
        else:
            return {"ok": False, "error": "ERP 폴더에 배치할 파일(fileUrl / contentBase64 / rows)이 없습니다."}

        if open_folder and sys.platform == "win32":
            try:
                os.startfile(target_dir)
            except Exception:
                pass

        return {
            "ok": True,
            "erpType": erp_type,
            "savedPath": dest,
            "relPath": os.path.relpath(dest, home),
            "fileName": os.path.basename(dest),
            "size": os.path.getsize(dest),
        }
    except Exception as e:
        return {"ok": False, "error": f"ERP 폴더 배치 실패: {e}"}


# ============================================================================
# 2. kakao_native 로컬 암호화 DB(.edb / -wal) 메모리 읽기 전용 감시 엔진
# ============================================================================
DPAPI_ENTROPY = b"kakao-autoreply-win/keycache/v1"
SQLITE_MAGIC = b"SQLite format 3\x00"
PAGE_SIZES = (512, 1024, 2048, 4096, 8192, 16384, 32768, 65536)
WAL_MAGICS = (0x377F0682, 0x377F0683)

PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_VM_READ = 0x0010
MEM_COMMIT = 0x1000
MEM_PRIVATE = 0x20000
PAGE_GUARD = 0x100
_READABLE = {0x02, 0x04, 0x08, 0x20, 0x40, 0x80}
TH32CS_SNAPPROCESS = 0x00000002
_HEX64 = re.compile(rb"(?<![0-9A-Fa-f])[0-9A-Fa-f]{64}(?![0-9A-Fa-f])")

USER_ROOT = os.path.join(os.environ.get("LOCALAPPDATA", ""), "Kakao", "KakaoTalk", "users")
KST = dt.timezone(dt.timedelta(hours=9))
TYPE_KO = {
    "DirectChat": "갠톡",
    "MultiChat": "단톡",
    "OM": "오픈채팅",
    "OD": "1:1 오픈채팅",
    "MemoChat": "나와의 채팅",
    "PlusChat": "채널",
}
MARK = {
    2: "[사진]", 27: "[사진 묶음]", 3: "[동영상]", 5: "[음성]",
    12: "[이모티콘]", 20: "[이모티콘]", 25: "[이모티콘]",
    16: "[위치]", 17: "[연락처]", 18: "[파일]", 51: "[통화]",
    14: "[투표]", 24: "[공지]", 73: "[알림]",
}
ROOMLIST_DB = "chat_data\\chatListInfo.edb"
USER_DB = "TalkUserDB.edb"


def dpapi_call(data: bytes, unprotect: bool) -> bytes | None:
    if sys.platform != "win32":
        return None

    class BLOB(ctypes.Structure):
        _fields_ = [("cbData", W.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    def mk_blob(b: bytes) -> BLOB:
        buf = ctypes.create_string_buffer(b, len(b))
        return BLOB(len(b), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))

    src, ent, out = mk_blob(data), mk_blob(DPAPI_ENTROPY), BLOB()
    crypt32 = ctypes.windll.crypt32
    fn = crypt32.CryptUnprotectData if unprotect else crypt32.CryptProtectData
    if not fn(ctypes.byref(src), None, ctypes.byref(ent), None, None, 0, ctypes.byref(out)):
        return None
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(out.pbData)


@dataclass(frozen=True)
class SqlCipher4Params:
    page_size: int = 4096
    kdf_iter: int = 256000
    fast_kdf_iter: int = 2
    hmac_salt_mask: int = 0x3A
    iv_size: int = 16
    hmac_size: int = 64
    salt_size: int = 16
    aes_key_bits: int = 256
    use_hmac: bool = True
    use_salt: bool = True
    reserve: int | None = None

    def __post_init__(self):
        minimum = 16 + (64 if self.use_hmac else 0)
        if self.reserve is None:
            object.__setattr__(self, "reserve", minimum)

    @property
    def key_size(self) -> int:
        return self.aes_key_bits // 8

    @property
    def first_page_offset(self) -> int:
        return 16 if self.use_salt else 0


SQLCIPHER4_DEFAULTS = SqlCipher4Params()
DEVICE_AES128_DEFAULTS = SqlCipher4Params(aes_key_bits=128, use_hmac=False, use_salt=False, reserve=16)
FORMAT_PRESETS = {"sqlcipher4": SQLCIPHER4_DEFAULTS, "device-aes128": DEVICE_AES128_DEFAULTS}


def derive_hmac_key(enc_key: bytes, salt: bytes, params: SqlCipher4Params = SQLCIPHER4_DEFAULTS) -> bytes:
    hmac_salt = bytes(b ^ params.hmac_salt_mask for b in salt)
    return hashlib.pbkdf2_hmac("sha512", enc_key, hmac_salt, params.fast_kdf_iter, dklen=params.key_size)


def _page_hmac(hmac_key: bytes, ciphertext: bytes, iv: bytes, page_no: int) -> bytes:
    return _hmac.new(hmac_key, ciphertext + iv + page_no.to_bytes(4, "little"), hashlib.sha512).digest()


def _split_page(page: bytes, page_no: int, params: SqlCipher4Params):
    body_off = params.first_page_offset if page_no == 1 else 0
    ct_end = params.page_size - params.reserve
    mac_size = params.hmac_size if params.use_hmac else 0
    return (
        page[body_off:ct_end],
        page[ct_end : ct_end + 16],
        page[ct_end + 16 : ct_end + 16 + mac_size],
        body_off,
    )


def _decrypt_page(page: bytes, page_no: int, enc_key: bytes, hmac_key: bytes, params: SqlCipher4Params, check_hmac: bool) -> bytes:
    ciphertext, iv, stored_hmac, body_off = _split_page(page, page_no, params)
    if params.use_hmac and check_hmac:
        calc = _page_hmac(hmac_key, ciphertext, iv, page_no)
        if not _hmac.compare_digest(calc, stored_hmac):
            raise ValueError(f"page {page_no}: HMAC mismatch")
    dec = Cipher(algorithms.AES(enc_key), modes.CBC(iv)).decryptor()
    plain = dec.update(ciphertext) + dec.finalize()
    if body_off:
        plain = SQLITE_MAGIC + plain
    return plain + b"\x00" * params.reserve


def valid_sqlite_header(page: bytes, params: SqlCipher4Params) -> bool:
    if len(page) < 100 or page[:16] != SQLITE_MAGIC:
        return False
    size = int.from_bytes(page[16:18], "big")
    size = 65536 if size == 1 else size
    return (
        size == params.page_size
        and page[18] in (1, 2)
        and page[19] in (1, 2)
        and page[20] == params.reserve
        and page[21:24] == b"\x40\x20\x20"
        and int.from_bytes(page[44:48], "big") in (1, 2, 3, 4)
        and int.from_bytes(page[56:60], "big") in (1, 2, 3)
        and page[72:92] == b"\x00" * 20
    )


def verify_raw_key(first_page: bytes, enc_key: bytes, params: SqlCipher4Params = SQLCIPHER4_DEFAULTS) -> bool:
    if len(enc_key) != params.key_size or len(first_page) != params.page_size:
        return False
    if params.use_hmac:
        salt = first_page[:16] if params.use_salt else b""
        hk = derive_hmac_key(enc_key, salt, params)
        ciphertext, iv, mac, _ = _split_page(first_page, 1, params)
        return _hmac.compare_digest(_page_hmac(hk, ciphertext, iv, 1), mac)
    plain = _decrypt_page(first_page, 1, enc_key, b"", params, False)
    return valid_sqlite_header(plain, params)


def decrypt_database(encrypted: bytes, enc_key: bytes, params: SqlCipher4Params = SQLCIPHER4_DEFAULTS, check_hmac: bool = True) -> bytes:
    if not encrypted or len(encrypted) % params.page_size:
        raise ValueError("invalid encrypted page size")
    salt = encrypted[:16] if params.use_salt else b""
    hk = derive_hmac_key(enc_key, salt, params) if params.use_hmac else b""
    out = bytearray()
    for index in range(len(encrypted) // params.page_size):
        page = encrypted[index * params.page_size : (index + 1) * params.page_size]
        plain = _decrypt_page(page, index + 1, enc_key, hk, params, check_hmac)
        if index == 0 and not params.use_hmac and not valid_sqlite_header(plain, params):
            raise ValueError("header mismatch")
        out.extend(plain)
    return bytes(out)


def apply_wal(plain_db: bytes, encrypted_db: bytes, wal: bytes, enc_key: bytes, params: SqlCipher4Params = SQLCIPHER4_DEFAULTS) -> tuple[bytes, int]:
    if len(wal) < 32 or int.from_bytes(wal[:4], "big") not in WAL_MAGICS:
        return plain_db, 0
    ps = int.from_bytes(wal[8:12], "big")
    if ps != params.page_size:
        return plain_db, 0
    salts = wal[16:24]
    salt = encrypted_db[:16] if params.use_salt else b""
    hk = derive_hmac_key(enc_key, salt, params) if params.use_hmac else b""
    pages: dict[int, bytes] = {}
    pending: dict[int, bytes] = {}
    db_pages = len(plain_db) // ps
    applied = 0
    off = 32
    while off + 24 + ps <= len(wal):
        fh = wal[off : off + 24]
        if fh[8:16] != salts:
            break
        pgno = int.from_bytes(fh[:4], "big")
        commit = int.from_bytes(fh[4:8], "big")
        try:
            pending[pgno] = _decrypt_page(wal[off + 24 : off + 24 + ps], pgno, enc_key, hk, params, True)
        except ValueError:
            break
        off += 24 + ps
        if commit:
            pages.update(pending)
            applied += len(pending)
            pending = {}
            db_pages = commit
    if not pages:
        return plain_db, 0
    out = bytearray(plain_db[: db_pages * ps].ljust(db_pages * ps, b"\x00"))
    for pgno, data in pages.items():
        if pgno <= db_pages:
            out[(pgno - 1) * ps : pgno * ps] = data
    return bytes(out), applied


class MEMORY_BASIC_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BaseAddress", ctypes.c_void_p),
        ("AllocationBase", ctypes.c_void_p),
        ("AllocationProtect", W.DWORD),
        ("__align", W.DWORD),
        ("RegionSize", ctypes.c_size_t),
        ("State", W.DWORD),
        ("Protect", W.DWORD),
        ("Type", W.DWORD),
    ]


class PROCESSENTRY32(ctypes.Structure):
    _fields_ = [
        ("dwSize", W.DWORD),
        ("cntUsage", W.DWORD),
        ("th32ProcessID", W.DWORD),
        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
        ("th32ModuleID", W.DWORD),
        ("cntThreads", W.DWORD),
        ("th32ParentProcessID", W.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", W.DWORD),
        ("szExeFile", ctypes.c_char * 260),
    ]


def find_kakaotalk_pids() -> list[int]:
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == -1:
        return []
    pids: list[int] = []
    try:
        entry = PROCESSENTRY32()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32)
        if not kernel32.Process32First(snap, ctypes.byref(entry)):
            return pids
        while True:
            name = entry.szExeFile.decode("ascii", "ignore")
            if name.lower() == "kakaotalk.exe":
                pids.append(entry.th32ProcessID)
            if not kernel32.Process32Next(snap, ctypes.byref(entry)):
                break
    finally:
        kernel32.CloseHandle(snap)
    return pids


def _open_process_readonly(pid: int):
    h = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not h:
        raise ctypes.WinError(ctypes.get_last_error())
    return h


def _iter_regions(h):
    addr = 0
    mbi = MEMORY_BASIC_INFORMATION()
    size = ctypes.sizeof(mbi)
    max_addr = 0x7FFFFFFF0000
    while addr < max_addr:
        res = kernel32.VirtualQueryEx(h, ctypes.c_void_p(addr), ctypes.byref(mbi), size)
        if not res:
            break
        region = int(mbi.RegionSize)
        if region <= 0:
            break
        base = int(mbi.BaseAddress or 0)
        protect = int(mbi.Protect)
        low = protect & 0xFF
        if int(mbi.State) == MEM_COMMIT and int(mbi.Type) == MEM_PRIVATE and not (protect & PAGE_GUARD) and low in _READABLE:
            yield base, region
        addr = base + region


def _read_region(h, base: int, size: int, chunk: int = 4 * 1024 * 1024) -> bytes:
    out = bytearray()
    buf = ctypes.create_string_buffer(chunk)
    read = ctypes.c_size_t(0)
    off = 0
    while off < size:
        n = min(chunk, size - off)
        ok = kernel32.ReadProcessMemory(h, ctypes.c_void_p(base + off), buf, n, ctypes.byref(read))
        if ok and read.value:
            out += buf.raw[: read.value]
        off += n
    return bytes(out)


def _hex_candidates(blob: bytes):
    seen: set[bytes] = set()
    for m in _HEX64.finditer(blob):
        try:
            key = bytes.fromhex(m.group().decode("ascii"))
        except ValueError:
            continue
        if key not in seen:
            seen.add(key)
            yield key


@lru_cache(maxsize=32)
def _candidate_formats(params: SqlCipher4Params) -> tuple[SqlCipher4Params, ...]:
    candidates = [params]
    for preset in FORMAT_PRESETS.values():
        if params.page_size - preset.reserve < 480:
            continue
        candidate = replace(preset, page_size=params.page_size)
        if candidate not in candidates:
            candidates.append(candidate)
    return tuple(candidates)


def _matching_format(first_page_bytes: bytes, key: bytes, params: SqlCipher4Params) -> SqlCipher4Params | None:
    for candidate in _candidate_formats(params):
        if len(key) == candidate.key_size and verify_raw_key(first_page_bytes, key, candidate):
            return candidate
    return None


def _raw_candidates(blob: bytes, seen: set[bytes] | None = None, sizes: tuple[int, ...] = (32, 16), min_distinct: int = 1, step: int = 1):
    if seen is None:
        seen = set()
    smallest = min(sizes)
    thr = {size: (size * 5 // 8 if min_distinct == 0 else min(min_distinct, size * 5 // 8)) for size in sizes}
    for i in range(0, max(0, len(blob) - smallest + 1), step):
        for size in sizes:
            if i + size > len(blob):
                continue
            window = blob[i : i + size]
            if window.count(0) > 4 or len(set(window)) < thr[size]:
                continue
            if window in seen:
                continue
            seen.add(window)
            yield window


class _HeaderPrefilter:
    TARGET = {0: 0x10, 1: 0x00, 5: 0x40, 6: 0x20, 7: 0x20}

    def __init__(self, want: dict[str, bytes], params: SqlCipher4Params = SQLCIPHER4_DEFAULTS):
        self._cipher = lambda k: Cipher(algorithms.AES(k), modes.ECB()).decryptor()
        ct_end = params.page_size - params.reserve
        target = dict(self.TARGET)
        target[4] = params.reserve
        blocks, self.expect = [], []
        for fp in want.values():
            if len(fp) < params.page_size:
                continue
            ct, iv = fp[16:32], fp[ct_end : ct_end + 16]
            blocks.append(ct)
            self.expect.append(tuple((j, iv[j] ^ t) for j, t in sorted(target.items())))
        self.blob = b"".join(blocks)
        self.n = len(want)

    def stale(self, want: dict) -> bool:
        return len(want) != self.n

    def hit(self, key: bytes) -> bool:
        if not self.blob:
            return False
        d = self._cipher(key).update(self.blob)
        for i, exp in enumerate(self.expect):
            o = 16 * i
            if all(d[o + j] == v for j, v in exp):
                return True
        return False


def app_home() -> Path:
    base = os.environ.get("KAKAO_AUTOREPLY_HOME") or os.path.join(os.environ.get("LOCALAPPDATA", "."), "kakao-autoreply-win")
    p = Path(base)
    p.mkdir(parents=True, exist_ok=True)
    return p


def _int(v, d: int = 0) -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        return d


def format_kst_ts(t: int) -> str:
    try:
        return dt.datetime.fromtimestamp(int(t), KST).strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return dt.datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S")


def find_account_dir(user_root: str = USER_ROOT) -> str | None:
    for pat in (os.path.join(user_root, "*", "appstate.dat"), os.path.join(user_root, "*", "chat_data", "chatListInfo.edb")):
        hits = sorted(glob.glob(pat), key=os.path.getmtime, reverse=True)
        if hits:
            return os.path.dirname(hits[0]) if pat.endswith("appstate.dat") else os.path.dirname(os.path.dirname(hits[0]))
    return None


def first_page(path: str, size: int = 4096) -> bytes:
    with open(path, "rb") as f:
        return f.read(size)


class MemoryKeys:
    def __init__(self, acc: str, log=print, cache_path: Path | None = None):
        self.acc = acc
        self.log = log
        self.cache_path = cache_path or (app_home() / "keys.dpapi")
        self.keys: dict[str, tuple[bytes, SqlCipher4Params]] = {}
        self.hot: set[int] = set()
        self._load()

    def _load(self) -> None:
        try:
            blob = self.cache_path.read_bytes()
        except OSError:
            return
        raw = dpapi_call(blob, True)
        if not raw:
            return
        try:
            for rel, v in json.loads(raw.decode("utf-8")).items():
                self.keys[rel] = (bytes.fromhex(v["k"]), SqlCipher4Params(**v["p"]))
        except Exception:
            self.keys = {}

    def _save(self) -> None:
        data = {rel: {"k": k.hex(), "p": dataclasses.asdict(p)} for rel, (k, p) in self.keys.items()}
        blob = dpapi_call(json.dumps(data).encode("utf-8"), False)
        if blob:
            tmp = self.cache_path.with_suffix(".tmp")
            tmp.write_bytes(blob)
            os.replace(tmp, self.cache_path)

    def key_for(self, relpath: str):
        return self.keys.get(relpath)

    def scan(self, relpaths: list[str], deep: bool = False, hex_only: bool = False) -> int:
        want: dict[str, bytes] = {}
        for rel in relpaths:
            if rel in self.keys:
                continue
            try:
                want[rel] = first_page(os.path.join(self.acc, rel))
            except OSError:
                continue
        if not want:
            return 0
        pids = find_kakaotalk_pids()
        if not pids:
            return 0
        found = 0

        def accept(key: bytes) -> bool:
            nonlocal found
            for rel, fp in list(want.items()):
                matched = _matching_format(fp, key, SQLCIPHER4_DEFAULTS)
                if matched is not None:
                    self.keys[rel] = (key, matched)
                    del want[rel]
                    found += 1
            return not want

        passes: list[tuple[str, int | None]] = [("hex", None)]
        if not hex_only:
            passes.append(("raw8", 8))
        if deep and not hex_only:
            passes.append(("raw1", 1))
        for _label, step in passes:
            if not want:
                break
            seen: set[bytes] = set()
            pre = _HeaderPrefilter(want) if step else None
            for pid in pids:
                try:
                    h = _open_process_readonly(pid)
                except OSError:
                    continue
                try:
                    regions = sorted(_iter_regions(h), key=lambda r: r[0] not in self.hot)
                    for base, size in regions:
                        blob = _read_region(h, base, size)
                        if not blob:
                            continue
                        before = found
                        if step is None:
                            for key in _hex_candidates(blob):
                                if key not in seen:
                                    seen.add(key)
                                    if accept(key):
                                        break
                        else:
                            sizes = (32, 16) if step == 1 else (32,)
                            for key in _raw_candidates(blob, set(), sizes=sizes, min_distinct=20, step=step):
                                if (len(key) != 32 or pre.hit(key)) and accept(key):
                                    break
                                if pre.stale(want):
                                    pre = _HeaderPrefilter(want)
                        if found > before:
                            self.hot.add(base)
                        if not want:
                            break
                finally:
                    kernel32.CloseHandle(h)
                if not want:
                    break
        if found:
            self._save()
        return found


@contextlib.contextmanager
def open_decrypted(enc_path: str, key: bytes, params: SqlCipher4Params):
    with open(enc_path, "rb") as f:
        enc = f.read()
    plain = decrypt_database(enc, key, params)
    try:
        with open(enc_path + "-wal", "rb") as wf:
            wal = wf.read()
    except OSError:
        wal = b""
    if len(wal) > 32:
        plain, _n = apply_wal(plain, enc, wal, key, params)
    conn, tmp = _connect_plain(plain)
    try:
        yield conn
    finally:
        conn.close()
        for p in ((tmp, tmp + "-wal", tmp + "-shm") if tmp else ()):
            try:
                os.unlink(p)
            except OSError:
                pass


def _connect_plain(plain: bytes) -> tuple[sqlite3.Connection, str]:
    try:
        img = bytearray(plain)
        if len(img) > 20 and (img[18] == 2 or img[19] == 2):
            img[18] = img[19] = 1
        conn = sqlite3.connect(":memory:")
        try:
            conn.deserialize(bytes(img))
            conn.execute("SELECT count(*) FROM sqlite_master").fetchone()
        except Exception:
            conn.close()
            raise
        conn.row_factory = sqlite3.Row
        return conn, ""
    except Exception:
        pass
    fd, tmp = tempfile.mkstemp(suffix=".db", prefix="kknat_")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(plain)
        conn = sqlite3.connect(f"file:{tmp}?mode=ro", uri=True)
    except Exception:
        for p in (tmp, tmp + "-wal", tmp + "-shm"):
            try:
                os.unlink(p)
            except OSError:
                pass
        raise
    conn.row_factory = sqlite3.Row
    return conn, tmp


def _rows(conn: sqlite3.Connection | None, sql: str, bind=()) -> list[sqlite3.Row]:
    if conn is None:
        return []
    try:
        return list(conn.execute(sql, bind))
    except sqlite3.DatabaseError:
        return []


class KakaoAccountReader:
    def __init__(self, log=print):
        self.log = log
        self.acc = find_account_dir()
        if not self.acc:
            raise RuntimeError("PC 카카오톡 로컬 계정 폴더를 찾지 못했습니다.")
        self.keys = MemoryKeys(self.acc, log)
        self.names: dict[str, str] = {}
        self.my_id = ""
        self.rooms: list[dict] = []
        self.keys.scan([ROOMLIST_DB, USER_DB], hex_only=True)
        if not self.keys.key_for(ROOMLIST_DB):
            self.keys.scan([ROOMLIST_DB])
        self._load_users()
        self._load_rooms()

    def chat_relpath(self, chat_id: str) -> str:
        return f"chat_data\\chatLogs_{chat_id}.edb"

    @contextlib.contextmanager
    def db(self, relpath: str):
        path = os.path.join(self.acc, relpath)
        got = self.keys.key_for(relpath)
        if got is None or not os.path.exists(path):
            yield None
            return
        key, params = got
        try:
            with open_decrypted(path, key, params) as conn:
                yield conn
        except Exception:
            yield None

    def query(self, relpath: str, sql: str, bind=()) -> list[sqlite3.Row]:
        with self.db(relpath) as conn:
            return _rows(conn, sql, bind)

    def scan_rooms(self, chat_ids: list[str] | None = None, hex_only: bool = True) -> int:
        if chat_ids is not None:
            ids = chat_ids
        else:
            # PC 카카오톡에서 현재 실제로 열려 있어 WAL 파일(.edb-wal)이 존재하는 활성 대화방만 스캔 (닫힌 방은 메모리에 키가 없으므로 스캔 제외)
            wal_rooms: list[tuple[float, str]] = []
            for r in self.rooms:
                if r["type"] == "PlusChat":
                    continue
                cid = r["id"]
                if self.readable(cid):
                    continue
                rel = self.chat_relpath(cid)
                wal_path = os.path.join(self.acc, rel) + "-wal"
                try:
                    if os.path.exists(wal_path) and os.path.getsize(wal_path) > 0:
                        wal_rooms.append((os.path.getmtime(wal_path), cid))
                except OSError:
                    continue
            wal_rooms.sort(reverse=True)
            ids = [cid for _, cid in wal_rooms]
            if not ids:
                return 0
        return self.keys.scan([self.chat_relpath(c) for c in ids], hex_only=hex_only)

    def readable(self, chat_id: str) -> bool:
        return self.keys.key_for(self.chat_relpath(chat_id)) is not None

    def _load_users(self) -> None:
        for r in self.query(USER_DB, "SELECT userId, nickName, friendNickName FROM talkUser"):
            nm = (r["friendNickName"] or r["nickName"] or "").strip()
            if nm:
                self.names[str(r["userId"])] = nm

    def _load_rooms(self) -> None:
        with self.db(ROOMLIST_DB) as conn:
            if conn is None:
                raise RuntimeError("방 목록 DB(chatListInfo.edb) 키를 아직 읽지 못했습니다.")
            members: dict[str, list[str]] = {}
            for r in _rows(conn, "SELECT chatId, userId FROM chatMembers WHERE isActive=1"):
                members.setdefault(str(r["chatId"]), []).append(str(r["userId"]))
            freq: dict[str, int] = {}
            for ms in members.values():
                for u in ms:
                    freq[u] = freq.get(u, 0) + 1
            self.my_id = max(freq, key=freq.get) if freq else ""
            lst = _rows(
                conn,
                "SELECT chatId, type, useCustomChatRoomTitle, chatRoomTitle, directChatMemberId, "
                "activeMembersCount, lastUpdatedAt, lastLogId, linkId FROM chatRoomList",
            )
        self.rooms = []
        for r in lst:
            cid, typ = str(r["chatId"]), str(r["type"] or "")
            ms = [m for m in members.get(cid, []) if m != self.my_id]
            self.rooms.append({
                "id": cid,
                "type": typ,
                "link_id": str(r["linkId"] or ""),
                "name": self.room_name(r, typ, ms),
                "title": (r["chatRoomTitle"] or "").strip(),
                "members": ms,
                "member_count": _int(r["activeMembersCount"], len(ms) + 1),
                "last": _int(r["lastUpdatedAt"]),
                "last_log_id": _int(r["lastLogId"]),
            })
        self.rooms.sort(key=lambda x: x["last"], reverse=True)

    def room_name(self, r, typ: str, members: list[str]) -> str:
        if typ == "MemoChat":
            return "나와의 채팅"
        title = (r["chatRoomTitle"] or "").strip()
        if _int(r["useCustomChatRoomTitle"]) and title:
            return title
        if typ in ("DirectChat", "PlusChat"):
            other = str(r["directChatMemberId"] or (members[0] if members else ""))
            return self.names.get(other) or title or f"{TYPE_KO.get(typ, typ)} {str(r['chatId'])[-4:]}"
        if title:
            return title
        known = [self.names.get(m) for m in members[:5] if self.names.get(m)]
        if known:
            return ", ".join(known[:4]) + (f" 외 {len(members) - 4}명" if len(members) > 4 else "")
        return f"{TYPE_KO.get(typ, typ or '방')} {str(r['chatId'])[-4:]}"

    def signature(self, chat_id: str) -> tuple:
        path = os.path.join(self.acc, self.chat_relpath(chat_id))
        out = []
        for p in (path, path + "-wal"):
            try:
                st = os.stat(p)
                out.append((st.st_mtime_ns, st.st_size))
            except OSError:
                out.append(None)
        return tuple(out)

    def read_since(self, chat_id: str, since_logid: int = 0) -> list[sqlite3.Row] | None:
        sql = "SELECT logId, authorId, type, message, attachement, sendAt FROM chatLogs WHERE logId > ? ORDER BY logId ASC"
        with self.db(self.chat_relpath(chat_id)) as conn:
            if conn is None:
                return None
            try:
                return list(conn.execute(sql, (since_logid,)))
            except sqlite3.DatabaseError:
                return None

    def read_recent(self, chat_id: str, limit: int = 120) -> list[sqlite3.Row] | None:
        sql = "SELECT logId, authorId, type, message, attachement, sendAt FROM chatLogs ORDER BY logId DESC LIMIT ?"
        with self.db(self.chat_relpath(chat_id)) as conn:
            if conn is None:
                return None
            try:
                return list(conn.execute(sql, (limit,)))
            except sqlite3.DatabaseError:
                return None

    def max_log_id(self, chat_id: str) -> int | None:
        with self.db(self.chat_relpath(chat_id)) as conn:
            if conn is None:
                return None
            try:
                row = conn.execute("SELECT COALESCE(MAX(logId), 0) FROM chatLogs").fetchone()
                return _int(row[0]) if row else 0
            except sqlite3.DatabaseError:
                return None


def compute_fts_pairing_code(clean_phone: str) -> str:
    if not clean_phone:
        return ""
    seed = f"sheetbot-kakao-bridge:{clean_phone}@fts.local".encode("utf-8")
    return hashlib.sha256(seed).hexdigest().upper()[:6]


class KakaoNativeLiveWatcher:
    """
    1단계 중복 방어(Watermark 선점) + 열린 대화창 실시간 대화(수신 + 내 PC 직접 발신) + 삭제 감지 + 사진/파일 통합 20MB 청크 업로드 워커
    - 브리지 시작 시점 이전에 쌓인 과거 대화는 MAX(logId) 기준점으로만 기록하고 절대 전송하지 않습니다.
    - 사진·파일은 파투(/api/staging/kakao-media)와 시트봇(/api/user/messages/kakao/attachment) 양쪽에 20MB 자동 청크 분할 업로드합니다.
    """

    def __init__(self, server_url: str, fts_server_url: str, email: str, phone: str, code: str, pc_name: str, ssl_ctx):
        self.server_url = server_url.rstrip("/")
        self.fts_server_url = (fts_server_url or "").rstrip("/")
        self.email = email
        self.phone = phone
        self.code = code or compute_fts_pairing_code(phone)
        self.pc_name = pc_name
        self.ssl_ctx = ssl_ctx
        self.cursor_path = app_home() / "sync_cursor.json"
        self.bridge_start_ts = int(time.time())
        self.acct: KakaoAccountReader | None = None
        self.last_by_room: dict[str, int] = self._load_cursor()
        self._seen_sig: dict[str, tuple] = {}
        self._mtimes: dict[str, float] = {}
        self._last_rescan = 0.0
        # 삭제 감지용 최근 메시지 추적 스냅샷 (방별 최대 100건)
        self._tracked_messages: dict[str, dict[int, dict]] = {}
        self._reported_deleted: set[tuple[str, int]] = set()
        self._last_del_sig: dict[str, tuple] = {}
        self._last_delete_check = 0.0
        # 하이브리드 첨부 파일 자동 수집 큐 (1차 URL 다운로드 + 2차 로컬 '카카오톡 받은 파일' 폴더 감시)
        self._att_lock = threading.Lock()
        self._attachment_queue: list[dict] = []
        self._pending_local_files: list[dict] = []
        self._uploaded_att_keys: set[str] = set()
        self._seen_local_files: dict[str, tuple[int, int]] = {}
        self._last_local_scan = 0.0
        # v3.1.0: 미디어 경량화 정책 + SHA-256 영속 해시 캐시 + 시간당/일일 전송량 예산 추적
        self.media_policy: dict = load_media_policy()
        self._last_policy_reload: float = time.time()
        self.hash_cache_path = app_home() / "uploaded_media_hashes.json"
        self._uploaded_hashes: dict[str, dict] = self._load_hash_cache()
        self._upload_history: list[tuple[float, int]] = []
        self._last_budget_warn_ts: float = 0.0
        # v3.2.0: 오픈채팅 자동 회신 전용 직렬 발송 큐 (동시 다수 응답 시 속도 제한·스팸 방지)
        self._openchat_reply_lock = threading.Lock()
        self._openchat_reply_queue: list[tuple[str, str, str]] = []
        self._openchat_reply_worker_started: bool = False

    def _get_media_policy(self) -> dict:
        now = time.time()
        if now - self._last_policy_reload >= 30.0:
            self.media_policy = load_media_policy()
            self._last_policy_reload = now
        return self.media_policy

    def _load_hash_cache(self) -> dict[str, dict]:
        try:
            if self.hash_cache_path.exists():
                data = json.loads(self.hash_cache_path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return data
        except Exception:
            pass
        return {}

    def _save_hash_cache(self) -> None:
        try:
            if len(self._uploaded_hashes) > 5000:
                items = sorted(
                    self._uploaded_hashes.items(),
                    key=lambda kv: float((kv[1] or {}).get("ts") or 0),
                )[-5000:]
                self._uploaded_hashes = dict(items)
            self.hash_cache_path.write_text(
                json.dumps(self._uploaded_hashes, ensure_ascii=False),
                encoding="utf-8",
            )
        except Exception:
            pass

    def _check_upload_budget(self, next_bytes: int, policy: dict) -> tuple[bool, str]:
        now = time.time()
        cutoff_day = now - 86400
        cutoff_hour = now - 3600
        self._upload_history = [(ts, sz) for ts, sz in self._upload_history if ts >= cutoff_day]
        day_bytes = sum(sz for _, sz in self._upload_history)
        hour_bytes = sum(sz for ts, sz in self._upload_history if ts >= cutoff_hour)
        max_hour = int(policy.get("mediaMaxHourlyMb", 100)) * 1024 * 1024
        max_day = int(policy.get("mediaMaxDailyMb", 500)) * 1024 * 1024
        if hour_bytes + next_bytes > max_hour:
            return False, f"시간당 전송량 상한({policy.get('mediaMaxHourlyMb', 100)}MB) 도달"
        if day_bytes + next_bytes > max_day:
            return False, f"일일 전송량 상한({policy.get('mediaMaxDailyMb', 500)}MB) 도달"
        return True, ""

    def _record_upload_bytes(self, nbytes: int) -> None:
        if nbytes > 0:
            self._upload_history.append((time.time(), nbytes))

    def _load_cursor(self) -> dict[str, int]:
        try:
            if self.cursor_path.exists():
                data = json.loads(self.cursor_path.read_text(encoding="utf-8"))
                return {str(k): _int(v) for k, v in (data.get("last_by_room") or {}).items()}
        except Exception:
            pass
        return {}

    def _save_cursor(self) -> None:
        try:
            payload = {"last_by_room": self.last_by_room, "updated_at": int(time.time())}
            self.cursor_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass

    def _ensure_initialized(self) -> bool:
        if self.acct is not None:
            return True
        if not HAS_CRYPTOGRAPHY or not find_kakaotalk_pids():
            return False
        try:
            self.acct = KakaoAccountReader()
            self.acct.scan_rooms()
            readable_count = 0
            for room in self.acct.rooms:
                cid = room["id"]
                if not self.acct.readable(cid):
                    continue
                readable_count += 1
                mx = self.acct.max_log_id(cid)
                if mx is not None:
                    self.last_by_room[cid] = max(self.last_by_room.get(cid, 0), mx)
                self._seen_sig[cid] = (self.acct.signature(cid), self.last_by_room.get(cid, 0))
                self._seed_tracked_recent(cid, room, limit=30)
            self._save_cursor()
            ts = time.strftime("%H:%M:%S")
            print(
                f"[{ts}] 🔍 [열린 대화창 실시간 기록 가동] 감지 가능한 대화방 {readable_count}개 기준점(Watermark) 설정 완료 (과거 대화 중복 0%)"
            )
            return True
        except Exception:
            self.acct = None
            return False

    def _rescan_changed_rooms(self) -> None:
        if not self.acct or time.time() - self._last_rescan < 6.0:
            return
        self._last_rescan = time.time()
        changed_unkeyed = []
        for room in self.acct.rooms:
            cid = room["id"]
            if room["type"] == "PlusChat" or self.acct.readable(cid):
                continue
            path = os.path.join(self.acct.acc, self.acct.chat_relpath(cid))
            try:
                m = max(os.path.getmtime(p) for p in (path, path + "-wal") if os.path.exists(p))
            except ValueError:
                continue
            if self._mtimes.get(cid) != m:
                self._mtimes[cid] = m
                changed_unkeyed.append(cid)
        if changed_unkeyed:
            try:
                self.acct.scan_rooms(changed_unkeyed)
            except Exception:
                pass

    def _format_message_row(self, r: sqlite3.Row, room: dict) -> dict | None:
        assert self.acct is not None
        typ = _int(r["type"], 1)
        msg = (r["message"] or "").strip()
        if typ == 0 or typ >= 16384:
            return None
        if typ in (1, 26):
            body = msg
        elif typ in MARK:
            body = MARK[typ]
            if typ == 18:
                try:
                    body = f"[파일: {json.loads(r['attachement'] or '{}').get('name') or ''}]"
                except Exception:
                    pass
            elif typ in (12, 20, 25) and msg:
                body += " " + msg
        else:
            body = msg or f"[기타 {typ}]"
        if not body:
            return None
        uid = str(r["authorId"])
        mine = uid == self.acct.my_id
        who = "나" if mine else (self.acct.names.get(uid) or room["name"] or f"사용자{uid[-4:]}")
        send_at = _int(r["sendAt"])
        return {
            "logId": _int(r["logId"]),
            "roomName": room["name"],
            "senderName": re.sub(r"[\r\n]+", " ", who).strip(),
            "message": body,
            "mine": mine,
            "sentAt": send_at,
            "sentAtStr": format_kst_ts(send_at),
        }

    def _track_message(self, cid: str, ev: dict, orig_type: int) -> None:
        lid = _int(ev.get("logId"))
        if lid <= 0:
            return
        bucket = self._tracked_messages.setdefault(cid, {})
        bucket[lid] = {
            "logId": lid,
            "roomName": ev.get("roomName") or "",
            "senderName": ev.get("senderName") or "",
            "message": ev.get("message") or "",
            "origType": orig_type,
            "sentAtStr": ev.get("sentAtStr") or "",
        }
        # 방당 최근 100건만 메모리 유지
        if len(bucket) > 100:
            for old_lid in sorted(bucket.keys())[:-100]:
                bucket.pop(old_lid, None)

    def _seed_tracked_recent(self, cid: str, room: dict, limit: int = 30) -> None:
        if not self.acct:
            return
        rows = self.acct.read_recent(cid, limit=limit)
        if not rows:
            return
        for r in reversed(rows):
            ev = self._format_message_row(r, room)
            if ev:
                self._track_message(cid, ev, _int(r["type"], 1))
        self._last_del_sig[cid] = self.acct.signature(cid)

    @staticmethod
    def _is_deleted_message_row(r: sqlite3.Row, tracked: dict) -> bool:
        typ = _int(r["type"], 1)
        msg = (r["message"] or "").strip()
        # 카카오톡 '모두에게서 삭제' 시 삭제 비트마스크(>=16384) 또는 type==0 적용
        if typ == 0 or typ >= 16384:
            return True
        # 본문이 삭제 안내 문구로 치환된 경우 (원본이 해당 문구가 아니었을 때만)
        deleted_phrases = ("삭제된 메시지입니다.", "삭제된 메시지입니다", "This message was deleted.")
        if msg in deleted_phrases and (tracked.get("message") or "").strip() not in deleted_phrases:
            return True
        return False

    def _detect_and_sync_deletions(self) -> None:
        if not self.acct:
            return
        now = time.time()
        if now - self._last_delete_check < 10.0:
            return
        self._last_delete_check = now

        deleted_events: list[dict] = []
        now_kst = dt.datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S")

        for room in self.acct.rooms:
            cid = room["id"]
            tracked_map = self._tracked_messages.get(cid)
            if not tracked_map or room["type"] == "PlusChat" or not self.acct.readable(cid):
                continue

            sig = self.acct.signature(cid)
            if self._last_del_sig.get(cid) == sig:
                continue

            # 활성 방에서 정상적으로 최근 120건을 읽은 경우에만 삭제 판정 (방 닫힘/키 해제 오탐 원천 방지)
            recent_rows = self.acct.read_recent(cid, limit=120)
            if not recent_rows:
                continue
            self._last_del_sig[cid] = sig

            rows_by_id = {_int(r["logId"]): r for r in recent_rows}
            min_fetched_lid = min(rows_by_id.keys())
            expired_lids: list[int] = []

            for lid, info in list(tracked_map.items()):
                if (cid, lid) in self._reported_deleted:
                    expired_lids.append(lid)
                    continue

                if lid in rows_by_id:
                    if self._is_deleted_message_row(rows_by_id[lid], info):
                        deleted_events.append({
                            "cid": cid,
                            "logId": lid,
                            "roomName": info["roomName"],
                            "senderName": info["senderName"],
                            "message": info["message"],
                            "deleteType": "ALL",
                            "deletedAtStr": now_kst,
                        })
                        expired_lids.append(lid)
                else:
                    if lid < min_fetched_lid:
                        # 최근 120건 윈도우 밖으로 밀려난 정상 오래된 메시지 -> 추적 종료
                        expired_lids.append(lid)
                    else:
                        # 최신 윈도우 내부에서 행 자체가 소실됨 -> 나에게만 삭제(로컬 삭제) 판정
                        deleted_events.append({
                            "cid": cid,
                            "logId": lid,
                            "roomName": info["roomName"],
                            "senderName": info["senderName"],
                            "message": info["message"],
                            "deleteType": "LOCAL",
                            "deletedAtStr": now_kst,
                        })
                        expired_lids.append(lid)

            for lid in expired_lids:
                tracked_map.pop(lid, None)

        if not deleted_events:
            return

        payload = json.dumps({
            "action": "MARK_DELETED",
            "email": self.email,
            "phone": self.phone,
            "code": self.code,
            "pcName": self.pc_name,
            "deletedMessages": [
                {
                    "logId": ev["logId"],
                    "roomName": ev["roomName"],
                    "senderName": ev["senderName"],
                    "message": ev["message"],
                    "deleteType": ev["deleteType"],
                    "deletedAtStr": ev["deletedAtStr"],
                }
                for ev in deleted_events
            ],
        }).encode("utf-8")

        res_data = None
        for attempt in range(4):
            try:
                req = urllib.request.Request(
                    f"{self.server_url}/api/user/messages/kakao/pc-agent",
                    data=payload,
                    method="POST",
                    headers={
                        "Content-Type": "application/json; charset=utf-8",
                        "User-Agent": "SheetBot-PC-Kakao-Agent/2.0",
                        "Cookie": "__egdesk_tunnel_ctx=mcp-server-fxkud1:SheetBot",
                    },
                )
                with urllib.request.urlopen(req, timeout=10, context=self.ssl_ctx) as resp:
                    res_data = json.loads(resp.read().decode("utf-8", errors="replace"))
                    break
            except Exception:
                if attempt < 3:
                    time.sleep(0.5 * (attempt + 1))

        if res_data is not None:
            for ev in deleted_events:
                self._reported_deleted.add((ev["cid"], ev["logId"]))
            updated = res_data.get("updatedCount", 0)
            ts = time.strftime("%H:%M:%S")
            for ev in deleted_events:
                scope_tag = "모두에게 삭제" if ev["deleteType"] == "ALL" else "대화창 삭제"
                print(
                    f"[{ts}] 🗑️ [{scope_tag} 감지] [{ev['roomName']}] {ev['senderName']}: {ev['message'][:35]} "
                    f"(시트 원본 보존 · '삭제됨' 표시: {updated}건)"
                )

    # ------------------------------------------------------------------
    # 하이브리드 첨부 파일 자동 저장 (이미지 압축 + 필터링 + 해시 중복 차단 + 단일 전송)
    # ------------------------------------------------------------------
    MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024  # 기본 10MB 상한 (config.json mediaMaxMb로 조정 가능)
    CHUNKED_ATTACHMENT_THRESHOLD_BYTES = 700 * 1024  # 700KB 초과 시 자동 청크 업로드
    ATTACHMENT_CHUNK_RAW_BYTES = 450 * 1024  # 450KB 원본 (Base64 약 600KB)

    def _max_attachment_bytes(self) -> int:
        policy = self._get_media_policy()
        return int(policy.get("mediaMaxMb", 10)) * 1024 * 1024

    @staticmethod
    def _build_multipart_form_data(
        fields: dict[str, str],
        file_field: str,
        filename: str,
        content_type: str,
        file_bytes: bytes,
    ) -> tuple[bytes, str]:
        boundary = f"----SheetBotKakaoAtt{uuid.uuid4().hex}"
        chunks: list[bytes] = []
        for k, v in fields.items():
            chunks.append(f"--{boundary}\r\n".encode("utf-8"))
            chunks.append(f'Content-Disposition: form-data; name="{k}"\r\n\r\n'.encode("utf-8"))
            chunks.append(f"{v}\r\n".encode("utf-8"))

        safe_name = filename.replace('"', "_").replace("\r", "").replace("\n", "")
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(
            f'Content-Disposition: form-data; name="{file_field}"; filename="{safe_name}"\r\n'.encode("utf-8")
        )
        chunks.append(f"Content-Type: {content_type}\r\n\r\n".encode("utf-8"))
        chunks.append(file_bytes)
        chunks.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
        return b"".join(chunks), f"multipart/form-data; boundary={boundary}"

    @staticmethod
    def _normalize_kakao_filename(name: str) -> str:
        """카톡 중복 다운로드 접미사('파일 (1).pdf' -> '파일.pdf')를 제거해 매칭용 이름을 정규화합니다."""
        base, ext = os.path.splitext((name or "").strip())
        base = re.sub(r"\s*\(\d+\)$", "", base).strip()
        return (base + ext).lower()

    @staticmethod
    def _kakao_download_dirs() -> list[Path]:
        home = Path.home()
        candidates = [
            home / "Documents" / "카카오톡 받은 파일",
            home / "OneDrive" / "Documents" / "카카오톡 받은 파일",
            home / "OneDrive" / "문서" / "카카오톡 받은 파일",
            home / "문서" / "카카오톡 받은 파일",
            home / "Downloads" / "카카오톡 받은 파일",
        ]
        out: list[Path] = []
        seen: set[str] = set()
        for p in candidates:
            try:
                if p.exists() and p.is_dir():
                    rp = str(p.resolve()).lower()
                    if rp not in seen:
                        seen.add(rp)
                        out.append(p)
            except Exception:
                pass
        return out

    def _enqueue_attachment_if_any(self, r: sqlite3.Row, ev: dict, room_type: str = "", target_phone: str = "") -> None:
        typ = _int(r["type"], 1)
        if typ not in (2, 3, 5, 18, 27):
            return
        policy = self._get_media_policy()

        # 1. 채팅방 필터 사전 체크
        room_ok, room_reason = check_room_allowed_for_media(ev.get("roomName") or "", policy, room_type=room_type)
        if not room_ok:
            return

        # 2. 동영상 메시지 타입 사전 제외
        if typ == 3 and policy.get("mediaSkipVideo", True):
            ts = time.strftime("%H:%M:%S")
            print(f"[{ts}] ⏭️ [첨부 스킵] [{ev['roomName']}] 동영상 제외 정책으로 업로드 생략")
            return

        try:
            att = json.loads(r["attachement"] or "{}")
            if not isinstance(att, dict):
                att = {}
        except Exception:
            att = {}

        # URL 후보 추출 (단일 url / originalUrl / imageUrls 등)
        urls: list[str] = []
        for k in ("url", "originalUrl", "orgUrl", "path", "fileUrl"):
            v = att.get(k)
            if isinstance(v, str) and v.startswith(("http://", "https://")) and v not in urls:
                urls.append(v)
        for k in ("imageUrls", "urls", "orgUrls"):
            arr = att.get(k)
            if isinstance(arr, list):
                for item in arr:
                    if isinstance(item, str) and item.startswith(("http://", "https://")) and item not in urls:
                        urls.append(item)
        urls = urls[:5]

        raw_name = str(att.get("name") or att.get("fileName") or "").strip()
        if not raw_name:
            default_ext = {2: ".jpg", 27: ".jpg", 3: ".mp4", 5: ".m4a", 18: ".bin"}.get(typ, ".bin")
            if urls:
                parsed_path = urllib.parse.urlparse(urls[0]).path
                _, url_ext = os.path.splitext(parsed_path)
                if url_ext and len(url_ext) <= 6:
                    default_ext = url_ext
            raw_name = f"kakao_{ev['logId']}{default_ext}"

        # 3. 확장자 블랙리스트/화이트리스트 사전 체크
        ext_ok, ext_reason = check_media_extension_allowed(raw_name, policy)
        if not ext_ok:
            ts = time.strftime("%H:%M:%S")
            print(f"[{ts}] ⏭️ [첨부 스킵] [{ev['roomName']}] {raw_name} ({ext_reason})")
            return

        # 4. 크기 사전 체크 (압축 가능한 이미지는 원본 20MB까지 받아 압축 후 10MB 기준 재검증)
        size = _int(att.get("size") or att.get("s"), 0)
        ext_low = os.path.splitext(raw_name)[1].lower()
        pre_limit = 20 * 1024 * 1024 if (ext_low in _COMPRESSIBLE_IMAGE_EXTS and HAS_PILLOW and policy.get("mediaImageResize", True)) else self._max_attachment_bytes()
        if size > pre_limit:
            ts = time.strftime("%H:%M:%S")
            print(f"[{ts}] ⚠️ [첨부 스킵] [{ev['roomName']}] {raw_name} (용량 초과: {size // (1024*1024)}MB > {pre_limit // (1024*1024)}MB)")
            return
        min_img_bytes = int(policy.get("mediaMinImageKb", 15)) * 1024
        if size > 0 and ext_low in _COMPRESSIBLE_IMAGE_EXTS and size < min_img_bytes:
            return

        msg_type_label = {2: "사진", 27: "사진 묶음", 3: "동영상", 5: "음성", 18: "파일"}.get(typ, "파일")
        job = {
            "logId": ev["logId"],
            "roomName": ev["roomName"],
            "senderName": ev["senderName"],
            "direction": "발신" if ev.get("mine") else "수신",
            "sentAtStr": ev.get("sentAtStr") or "",
            "messageType": msg_type_label,
            "fileName": raw_name,
            "urls": urls,
            "msgType": typ,
            "createdAt": time.time(),
            "targetPhone": target_phone or "",
        }
        with self._att_lock:
            self._attachment_queue.append(job)
            # 폭주 시 큐 상한 100건 보호
            if len(self._attachment_queue) > 100:
                self._attachment_queue = self._attachment_queue[-100:]

    def _post_json_attachment(self, endpoint: str, payload_obj: dict, timeout: int = 30) -> dict:
        data = json.dumps(payload_obj).encode("utf-8")
        last_err: Exception | None = None
        for attempt in range(2):
            try:
                req = urllib.request.Request(
                    endpoint,
                    data=data,
                    method="POST",
                    headers={
                        "Content-Type": "application/json; charset=utf-8",
                        "User-Agent": "SheetBot-PC-Kakao-Agent/2.2",
                        "Cookie": "__egdesk_tunnel_ctx=mcp-server-fxkud1:SheetBot",
                    },
                )
                with urllib.request.urlopen(req, timeout=timeout, context=self.ssl_ctx) as resp:
                    return json.loads(resp.read().decode("utf-8", errors="replace"))
            except Exception as err:
                last_err = err
                if attempt == 0:
                    time.sleep(0.5)
        raise last_err or RuntimeError("chunked attachment request failed")

    def _upload_attachment_chunked(
        self,
        endpoint: str,
        fields: dict[str, str],
        file_name: str,
        mime_type: str,
        data: bytes,
    ) -> dict:
        # 1단계: init
        init_res = self._post_json_attachment(
            endpoint,
            {
                "action": "init",
                **fields,
                "fileName": file_name,
                "mimeType": mime_type,
                "totalSize": len(data),
            },
            timeout=20,
        )
        upload_id = init_res.get("uploadId")
        if not (init_res.get("ok") or init_res.get("success")) or not upload_id:
            raise RuntimeError(init_res.get("error") or "chunked attachment init failed")

        # 2단계: 450KB 원본(Base64 ~600KB) 단위 순차 청크 전송
        offset = 0
        total_len = len(data)
        while offset < total_len:
            chunk = data[offset : offset + self.ATTACHMENT_CHUNK_RAW_BYTES]
            chunk_b64 = base64.b64encode(chunk).decode("ascii")
            chunk_res = self._post_json_attachment(
                endpoint,
                {
                    "action": "chunk",
                    "uploadId": upload_id,
                    "email": fields.get("email", ""),
                    "phone": fields.get("phone", ""),
                    "code": fields.get("code", ""),
                    "chunkBase64": chunk_b64,
                },
                timeout=30,
            )
            if not (chunk_res.get("ok") or chunk_res.get("success")):
                raise RuntimeError(chunk_res.get("error") or "chunked attachment append failed")
            offset += len(chunk)

        # 3단계: commit
        return self._post_json_attachment(
            endpoint,
            {
                "action": "commit",
                "uploadId": upload_id,
                "email": fields.get("email", ""),
                "phone": fields.get("phone", ""),
                "code": fields.get("code", ""),
            },
            timeout=60,
        )

    def _check_fts_hash_and_bind(
        self,
        *,
        file_hash: str,
        log_id: int,
        room_name: str,
        sender_name: str,
        file_name: str,
        sent_at_str: str = "",
        message_type: str = "파일",
        direction: str = "수신",
        media_index: int = 1,
        media_total: int = 1,
        target_phone: str = "",
    ) -> dict | None:
        """서버 /api/staging/kakao-media에 SHA-256 해시를 사전 질의해 기존 파일이 있으면 0바이트로 즉시 바인딩합니다."""
        effective_phone = (target_phone or self.phone or "").strip()
        if not effective_phone or not self.fts_server_url or not file_hash:
            return None
        endpoint = f"{self.fts_server_url}/api/staging/kakao-media"
        payload = {
            "action": "check_hash",
            "phoneNumber": effective_phone,
            "pairingCode": compute_fts_pairing_code(effective_phone),
            "fileHash": file_hash,
            "bindIfFound": True,
            "roomName": room_name,
            "senderName": sender_name,
            "direction": direction,
            "sentAtStr": sent_at_str,
            "messageType": message_type,
            "logId": str(log_id),
            "pcName": self.pc_name,
            "mediaIndex": str(media_index),
            "mediaTotal": str(media_total),
            "fileName": file_name,
        }
        try:
            req = urllib.request.Request(
                endpoint,
                data=json.dumps(payload).encode("utf-8"),
                method="POST",
                headers={
                    "Content-Type": "application/json; charset=utf-8",
                    "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                },
            )
            with urllib.request.urlopen(req, timeout=15, context=self.ssl_ctx) as resp:
                res = json.loads(resp.read().decode("utf-8", errors="replace"))
                if res.get("success") and res.get("exists"):
                    return res
        except Exception:
            pass
        return None

    def _upload_to_fts_kakao_media(
        self,
        *,
        log_id: int,
        room_name: str,
        sender_name: str,
        file_name: str,
        data: bytes,
        mime_type: str,
        sent_at_str: str = "",
        message_type: str = "파일",
        direction: str = "수신",
        media_index: int = 1,
        media_total: int = 1,
        compress_note: str = "",
        target_phone: str = "",
    ) -> tuple[bool, dict]:
        """파투(FileToSheet) /api/staging/kakao-media 자동 청크 분할 업로드"""
        max_bytes = self._max_attachment_bytes()
        effective_phone = (target_phone or self.phone or "").strip()
        if not effective_phone or not self.fts_server_url or not data or len(data) > max_bytes:
            return False, {}
        pairing_code = compute_fts_pairing_code(effective_phone)
        endpoint = f"{self.fts_server_url}/api/staging/kakao-media"
        common_fields = {
            "phoneNumber": effective_phone,
            "pairingCode": pairing_code,
            "roomName": room_name,
            "senderName": sender_name,
            "direction": direction,
            "sentAtStr": sent_at_str,
            "messageType": message_type,
            "logId": str(log_id),
            "pcName": self.pc_name,
            "mediaIndex": str(media_index),
            "mediaTotal": str(media_total),
        }

        def _post_fts_json(payload_obj: dict, timeout: int = 30) -> dict:
            raw_bytes = json.dumps(payload_obj).encode("utf-8")
            last_err: Exception | None = None
            for attempt in range(2):
                try:
                    req = urllib.request.Request(
                        endpoint,
                        data=raw_bytes,
                        method="POST",
                        headers={
                            "Content-Type": "application/json; charset=utf-8",
                            "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                        },
                    )
                    with urllib.request.urlopen(req, timeout=timeout, context=self.ssl_ctx) as resp:
                        return json.loads(resp.read().decode("utf-8", errors="replace"))
                except Exception as err:
                    last_err = err
                    if attempt == 0:
                        time.sleep(0.5)
            raise last_err or RuntimeError("fts chunked upload failed")

        def _upload_fts_chunked() -> dict:
            init_res = _post_fts_json(
                {
                    "action": "init",
                    **common_fields,
                    "fileName": file_name,
                    "mimeType": mime_type or "application/octet-stream",
                    "totalSize": len(data),
                },
                timeout=20,
            )
            if init_res.get("skipped"):
                return init_res
            upload_id = init_res.get("uploadId")
            if not init_res.get("success") or not upload_id:
                raise RuntimeError(init_res.get("error") or "fts init failed")

            offset = 0
            while offset < len(data):
                chunk = data[offset : offset + self.ATTACHMENT_CHUNK_RAW_BYTES]
                chunk_res = _post_fts_json(
                    {
                        "action": "chunk",
                        "uploadId": upload_id,
                        "phoneNumber": effective_phone,
                        "pairingCode": pairing_code,
                        "chunkBase64": base64.b64encode(chunk).decode("ascii"),
                    },
                    timeout=30,
                )
                if not chunk_res.get("success"):
                    raise RuntimeError(chunk_res.get("error") or "fts chunk failed")
                offset += len(chunk)

            return _post_fts_json(
                {
                    "action": "commit",
                    "uploadId": upload_id,
                    "phoneNumber": effective_phone,
                    "pairingCode": pairing_code,
                },
                timeout=60,
            )

        use_chunked = len(data) > self.CHUNKED_ATTACHMENT_THRESHOLD_BYTES
        try:
            if use_chunked:
                res = _upload_fts_chunked()
            else:
                try:
                    body_bytes, ct_header = self._build_multipart_form_data(
                        fields=common_fields,
                        file_field="file",
                        filename=file_name,
                        content_type=mime_type or "application/octet-stream",
                        file_bytes=data,
                    )
                    req = urllib.request.Request(
                        endpoint,
                        data=body_bytes,
                        method="POST",
                        headers={
                            "Content-Type": ct_header,
                            "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                        },
                    )
                    with urllib.request.urlopen(req, timeout=30, context=self.ssl_ctx) as resp:
                        res = json.loads(resp.read().decode("utf-8", errors="replace"))
                except urllib.error.HTTPError as http_err:
                    if http_err.code == 413:
                        use_chunked = True
                        res = _upload_fts_chunked()
                    else:
                        raise
            if res and res.get("success"):
                ts = time.strftime("%H:%M:%S")
                if res.get("skipped"):
                    print(f"[{ts}] ⏭️ [파투 정책 스킵] [{room_name}] {file_name} ({res.get('reason', '')})")
                    return True, res
                mode_tag = "청크분할" if use_chunked else "단일"
                extra = f", 압축 {compress_note}" if compress_note else ""
                dedup_tag = ", 해시재사용" if res.get("deduplicatedStorage") else ""
                print(
                    f"[{ts}] 📎 [파투 저장({mode_tag}{dedup_tag})] [{room_name}] {file_name} "
                    f"(파일ID: #{res.get('fileId')}, 처리: {res.get('action')}{extra})"
                )
                return True, res
        except Exception as fts_err:
            ts = time.strftime("%H:%M:%S")
            print(f"[{ts}] ⚠️ [파투 원본 저장 경고] [{room_name}] {file_name}: {fts_err}")
        return False, {}

    def _sync_sheetbot_link_only(
        self,
        *,
        common_fields: dict[str, str],
        file_url: str,
        file_id: int | str | None,
        file_hash: str,
        file_size: int,
    ) -> bool:
        """이중 업로드 방지를 위해 파투 저장 성공 시 시트봇에는 바이너리 없이 파일 링크·메타만 경량 전송합니다."""
        if not self.server_url or not file_url:
            return False
        abs_url = file_url if file_url.startswith(("http://", "https://")) else f"{self.fts_server_url}{file_url}"
        endpoint = f"{self.server_url}/api/user/messages/kakao/attachment"
        payload = {
            "action": "link_only",
            "skipBinary": True,
            **common_fields,
            "externalFileUrl": abs_url,
            "ftsFileId": str(file_id or ""),
            "fileHash": file_hash,
            "fileSize": file_size,
        }
        try:
            res = self._post_json_attachment(endpoint, payload, timeout=15)
            return bool(res.get("ok") or res.get("success") or res.get("skipped"))
        except Exception:
            # 구버전 시트봇 서버가 link_only를 미지원하더라도 파투에 원본이 안전 저장되었으므로 무시
            return False

    def _upload_attachment_bytes(
        self,
        *,
        log_id: int,
        room_name: str,
        sender_name: str,
        file_name: str,
        data: bytes,
        mime_type: str,
        source: str,
        sent_at_str: str = "",
        message_type: str = "파일",
        direction: str = "수신",
        media_index: int = 1,
        media_total: int = 1,
        target_phone: str = "",
    ) -> bool:
        if not data:
            return False
        policy = self._get_media_policy()

        # 1. 확장자 및 최소 이미지 크기(15KB 미만 짤방/이모티콘) 사전 차단
        ext_ok, ext_reason = check_media_extension_allowed(file_name, policy)
        if not ext_ok:
            ts = time.strftime("%H:%M:%S")
            print(f"[{ts}] ⏭️ [첨부 스킵] [{room_name}] {file_name} ({ext_reason})")
            return True
        ext_low = os.path.splitext(file_name)[1].lower()
        min_img_bytes = int(policy.get("mediaMinImageKb", 15)) * 1024
        if ext_low in _COMPRESSIBLE_IMAGE_EXTS and len(data) < min_img_bytes:
            return True

        # 2. 고해상도 이미지 자동 리사이즈·압축 (장변 1600px, JPEG/WebP 품질 80% → 80~90% 절감)
        data, file_name, mime_type, compress_note = optimize_image_bytes(
            data, file_name, mime_type or "application/octet-stream", policy
        )

        # 3. 압축 후 최종 용량 상한(기본 10MB) 검증
        max_bytes = self._max_attachment_bytes()
        if len(data) > max_bytes:
            ts = time.strftime("%H:%M:%S")
            print(
                f"[{ts}] ⚠️ [첨부 스킵] [{room_name}] {file_name} "
                f"(상한 {max_bytes // (1024*1024)}MB 초과: {len(data) / (1024*1024):.1f}MB)"
            )
            return True

        # 4. SHA-256 해시 계산 및 메모리 중복 차단
        file_hash = hashlib.sha256(data).hexdigest()
        dedupe_key = f"{log_id}:{file_hash}"
        if dedupe_key in self._uploaded_att_keys:
            return True

        # 5. 서버 SHA-256 해시 사전 조회 (이미 서버에 존재하면 바이너리 0바이트 전송으로 즉시 행 바인딩!)
        hash_hit = self._check_fts_hash_and_bind(
            file_hash=file_hash,
            log_id=log_id,
            room_name=room_name,
            sender_name=sender_name,
            file_name=file_name,
            sent_at_str=sent_at_str,
            message_type=message_type,
            direction=direction,
            media_index=media_index,
            media_total=media_total,
            target_phone=target_phone,
        )
        if hash_hit and hash_hit.get("exists"):
            ts = time.strftime("%H:%M:%S")
            print(
                f"[{ts}] ♻️ [중복 해시 0B 바인딩] [{room_name}] {file_name} "
                f"(기존 파일ID #{hash_hit.get('fileId')} 재사용 — 바이너리 전송 생략)"
            )
            self._uploaded_att_keys.add(dedupe_key)
            self._uploaded_hashes[file_hash] = {
                "fileId": hash_hit.get("fileId"),
                "fileUrl": hash_hit.get("fileUrl"),
                "fileName": file_name,
                "ts": time.time(),
            }
            self._save_hash_cache()
            return True

        # 6. 시간당/일일 전송량 예산 체크 (폭주·1.6GB 대량 전송 원천 차단)
        budget_ok, budget_reason = self._check_upload_budget(len(data), policy)
        if not budget_ok:
            now = time.time()
            if now - self._last_budget_warn_ts >= 60.0:
                self._last_budget_warn_ts = now
                ts = time.strftime("%H:%M:%S")
                print(f"[{ts}] 🛑 [업로드 속도/예산 보호] {budget_reason} — 신규 바이너리 업로드를 일시 보류합니다.")
            return False

        # 7. 파투(FileToSheet) 1회 단일 업로드 (원본 증빙 + AI 요약)
        fts_ok, fts_res = self._upload_to_fts_kakao_media(
            log_id=log_id,
            room_name=room_name,
            sender_name=sender_name,
            file_name=file_name,
            data=data,
            mime_type=mime_type,
            sent_at_str=sent_at_str,
            message_type=message_type,
            direction=direction,
            media_index=media_index,
            media_total=media_total,
            compress_note=compress_note,
            target_phone=target_phone,
        )
        if fts_ok and not fts_res.get("skipped") and not fts_res.get("deduplicatedStorage"):
            self._record_upload_bytes(len(data))

        common_fields = {
            "email": self.email,
            "phone": self.phone,
            "code": self.code,
            "pcName": self.pc_name,
            "logId": str(log_id),
            "roomName": room_name,
            "senderName": sender_name,
            "sentAtStr": sent_at_str,
            "messageType": message_type,
            "mediaIndex": str(media_index),
            "mediaTotal": str(media_total),
            "fileName": file_name,
            "mimeType": mime_type or "application/octet-stream",
            "source": source,
            "skipFtsSync": "1" if fts_ok else "0",
        }

        # 8. 파투·시트봇 이중 바이너리 업로드 제거 (기본: 파투 성공 시 시트봇엔 링크/메타만 경량 동기화)
        dual_upload = bool(policy.get("mediaDualUpload", False))
        sb_ok = False
        if fts_ok and not dual_upload:
            if policy.get("mediaSyncSheetbotLinkOnly", True) and fts_res.get("fileUrl"):
                sb_ok = self._sync_sheetbot_link_only(
                    common_fields=common_fields,
                    file_url=str(fts_res.get("fileUrl") or ""),
                    file_id=fts_res.get("fileId"),
                    file_hash=file_hash,
                    file_size=len(data),
                )
        else:
            # 이중 업로드가 명시적으로 켜져 있거나 파투 업로드 실패 시에만 시트봇 바이너리 폴백 전송
            endpoint = f"{self.server_url}/api/user/messages/kakao/attachment"
            use_chunked = len(data) > self.CHUNKED_ATTACHMENT_THRESHOLD_BYTES
            for attempt in range(3):
                try:
                    if use_chunked:
                        res = self._upload_attachment_chunked(
                            endpoint, common_fields, file_name, mime_type or "application/octet-stream", data
                        )
                    else:
                        try:
                            body_bytes, ct_header = self._build_multipart_form_data(
                                fields=common_fields,
                                file_field="file",
                                filename=file_name,
                                content_type=mime_type or "application/octet-stream",
                                file_bytes=data,
                            )
                            req = urllib.request.Request(
                                endpoint,
                                data=body_bytes,
                                method="POST",
                                headers={
                                    "Content-Type": ct_header,
                                    "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                                    "Cookie": "__egdesk_tunnel_ctx=mcp-server-fxkud1:SheetBot",
                                },
                            )
                            with urllib.request.urlopen(req, timeout=30, context=self.ssl_ctx) as resp:
                                res = json.loads(resp.read().decode("utf-8", errors="replace"))
                        except urllib.error.HTTPError as http_err:
                            if http_err.code == 413:
                                use_chunked = True
                                res = self._upload_attachment_chunked(
                                    endpoint, common_fields, file_name, mime_type or "application/octet-stream", data
                                )
                            else:
                                raise

                    if res.get("ok") or res.get("success"):
                        sb_ok = True
                        self._record_upload_bytes(len(data))
                        ts = time.strftime("%H:%M:%S")
                        src_tag = "URL 자동저장" if source == "URL_DOWNLOAD" else "로컬폴더 자동저장"
                        mode_tag = "청크분할" if use_chunked else "단일"
                        print(
                            f"[{ts}] 📎 [시트봇 {src_tag}({mode_tag})] [{room_name}] {file_name} -> 구글 드라이브 & 시트 링크 기록 완료"
                        )
                        break
                    if res.get("skipped"):
                        sb_ok = True
                        break
                except Exception:
                    if attempt < 2:
                        time.sleep(1.0 * (attempt + 1))

        if fts_ok or sb_ok:
            self._uploaded_att_keys.add(dedupe_key)
            self._uploaded_hashes[file_hash] = {
                "fileId": fts_res.get("fileId"),
                "fileUrl": fts_res.get("fileUrl"),
                "fileName": file_name,
                "ts": time.time(),
            }
            self._save_hash_cache()
            return True
        return False

    def _download_url_bytes(self, url: str, allow_compress_headroom: bool = False) -> tuple[bytes | None, str]:
        try:
            dl_limit = 20 * 1024 * 1024 if allow_compress_headroom else self._max_attachment_bytes()
            req = urllib.request.Request(
                url,
                headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) KakaoTalk"},
            )
            with urllib.request.urlopen(req, timeout=15, context=self.ssl_ctx) as resp:
                ctype = (resp.headers.get("Content-Type") or "application/octet-stream").split(";")[0].strip().lower()
                if ctype.startswith("text/html") or ctype.startswith("video/") or ctype == "image/gif":
                    return None, ctype
                clen = _int(resp.headers.get("Content-Length"), 0)
                if clen > dl_limit:
                    return None, ctype
                chunks: list[bytes] = []
                total = 0
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > dl_limit:
                        return None, ctype
                    chunks.append(chunk)
                data = b"".join(chunks)
                return (data if data else None), ctype
        except Exception:
            return None, "application/octet-stream"

    def _process_attachment_queue_once(self) -> None:
        policy = self._get_media_policy()
        max_per_cycle = int(policy.get("mediaMaxPerCycle", 5))
        delay_sec = float(policy.get("mediaUploadDelaySec", 1.2))

        with self._att_lock:
            jobs = list(self._attachment_queue[:max_per_cycle])
            del self._attachment_queue[:max_per_cycle]

        for job in jobs:
            uploaded_any = False
            urls = job.get("urls") or []
            base_name = job["fileName"]
            total_urls = max(1, len(urls))
            ext_low = os.path.splitext(base_name)[1].lower()
            can_compress = ext_low in _COMPRESSIBLE_IMAGE_EXTS and HAS_PILLOW and policy.get("mediaImageResize", True)

            # 1차 시도: attachement URL 직접 다운로드
            for idx, u in enumerate(urls):
                data, ctype = self._download_url_bytes(u, allow_compress_headroom=can_compress)
                if not data:
                    continue
                fname = base_name
                if len(urls) > 1:
                    stem, ext = os.path.splitext(base_name)
                    fname = f"{stem}_{idx + 1}{ext}"
                guessed_mime = mimetypes.guess_type(fname)[0] or ctype
                if self._upload_attachment_bytes(
                    log_id=job["logId"],
                    room_name=job["roomName"],
                    sender_name=job["senderName"],
                    file_name=fname,
                    data=data,
                    mime_type=guessed_mime,
                    source="URL_DOWNLOAD",
                    sent_at_str=job.get("sentAtStr") or "",
                    message_type=job.get("messageType") or "파일",
                    direction=job.get("direction") or "수신",
                    media_index=idx + 1,
                    media_total=total_urls,
                    target_phone=job.get("targetPhone") or "",
                ):
                    uploaded_any = True
                if delay_sec > 0:
                    time.sleep(delay_sec)

            # 2차 보완: URL이 없거나 다운로드 실패한 파일(type==18 등)은 로컬 '카카오톡 받은 파일' 폴더 감시 대기열로 이관
            if not uploaded_any:
                with self._att_lock:
                    self._pending_local_files.append(job)
                    # 최대 50건, 최근 2시간 이내 항목만 유지
                    cutoff = time.time() - 7200
                    self._pending_local_files = [
                        x for x in self._pending_local_files[-50:] if x.get("createdAt", 0) >= cutoff
                    ]
                ts = time.strftime("%H:%M:%S")
                print(
                    f"[{ts}] 📎 [로컬 저장 대기] [{job['roomName']}] {base_name} "
                    f"(PC 카톡에서 파일을 클릭해 저장하면 자동으로 구글 드라이브에 업로드됩니다)"
                )

    def _scan_kakao_download_folder_once(self) -> None:
        now = time.time()
        if now - self._last_local_scan < 5.0:
            return
        self._last_local_scan = now

        with self._att_lock:
            if not self._pending_local_files:
                return
            cutoff = now - 7200
            self._pending_local_files = [x for x in self._pending_local_files if x.get("createdAt", 0) >= cutoff]
            pending_snapshot = list(self._pending_local_files)

        if not pending_snapshot:
            return

        dirs = self._kakao_download_dirs()
        if not dirs:
            return

        matched_log_ids: set[int] = set()
        for d in dirs:
            try:
                entries = list(d.iterdir())
            except Exception:
                continue
            for p in entries:
                if not p.is_file():
                    continue
                try:
                    st = p.stat()
                except OSError:
                    continue
                # 쓰기 완료된 1초 이상 경과 + 상한 이하 파일만 대상 (압축 가능 이미지는 20MB까지 허용 후 리사이즈)
                ext_low = p.suffix.lower()
                local_limit = 20 * 1024 * 1024 if (ext_low in _COMPRESSIBLE_IMAGE_EXTS and HAS_PILLOW) else self._max_attachment_bytes()
                if st.st_size <= 0 or st.st_size > local_limit:
                    continue
                if now - st.st_mtime < 1.0:
                    continue
                sig = (st.st_mtime_ns, st.st_size)
                key_path = str(p)
                if self._seen_local_files.get(key_path) == sig:
                    continue

                norm_local = self._normalize_kakao_filename(p.name)
                matched_job = None
                for job in reversed(pending_snapshot):
                    if job["logId"] in matched_log_ids:
                        continue
                    # 메시지가 감지된 시점 전후(최대 30초 이전~이후)에 저장된 파일 매칭
                    if st.st_mtime < job.get("createdAt", 0) - 30:
                        continue
                    if self._normalize_kakao_filename(job["fileName"]) == norm_local:
                        matched_job = job
                        break

                if not matched_job:
                    continue

                try:
                    data = p.read_bytes()
                except Exception:
                    continue

                guessed_mime = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
                ok = self._upload_attachment_bytes(
                    log_id=matched_job["logId"],
                    room_name=matched_job["roomName"],
                    sender_name=matched_job["senderName"],
                    file_name=matched_job["fileName"],
                    data=data,
                    mime_type=guessed_mime,
                    source="LOCAL_FOLDER",
                    sent_at_str=matched_job.get("sentAtStr") or "",
                    message_type=matched_job.get("messageType") or "파일",
                    direction=matched_job.get("direction") or "수신",
                    media_index=1,
                    media_total=1,
                    target_phone=matched_job.get("targetPhone") or "",
                )
                if ok:
                    self._seen_local_files[key_path] = sig
                    matched_log_ids.add(matched_job["logId"])

        if matched_log_ids:
            with self._att_lock:
                self._pending_local_files = [
                    x for x in self._pending_local_files if x["logId"] not in matched_log_ids
                ]

    def _start_attachment_worker_thread(self) -> None:
        def _att_loop():
            while True:
                try:
                    self._process_attachment_queue_once()
                    self._scan_kakao_download_folder_once()
                except Exception:
                    pass
                time.sleep(2.0)

        t = threading.Thread(target=_att_loop, daemon=True)
        t.start()

    def poll_and_sync(self) -> None:
        if not self._ensure_initialized() or self.acct is None:
            return
        self._rescan_changed_rooms()
        new_events: list[dict] = []
        pending_att_rows: list[tuple[sqlite3.Row, dict, str]] = []
        cursor_dirty = False

        for room in self.acct.rooms:
            cid = room["id"]
            if room["type"] == "PlusChat" or not self.acct.readable(cid):
                continue
            is_first_unlock = cid not in self.last_by_room
            last_lid = self.last_by_room.get(cid, 0)
            sig = self.acct.signature(cid)
            if self._seen_sig.get(cid) == (sig, last_lid):
                continue

            rows = self.acct.read_since(cid, last_lid)
            if rows is None:
                continue
            if not rows:
                self._seen_sig[cid] = (sig, last_lid)
                continue

            for r in rows:
                lid = _int(r["logId"])
                send_at = _int(r["sendAt"])
                if lid > self.last_by_room.get(cid, 0):
                    self.last_by_room[cid] = lid
                    cursor_dirty = True
                # 브리지 기동 이전에 작성된 과거 메시지는 새로 열린 방이라도 절대 전송하지 않음 (1단계 중복 차단)
                if is_first_unlock and send_at < self.bridge_start_ts - 5:
                    continue
                ev = self._format_message_row(r, room)
                if ev:
                    new_events.append(ev)
                    self._track_message(cid, ev, _int(r["type"], 1))
                    pending_att_rows.append((r, ev, room))

            self._seen_sig[cid] = (sig, self.last_by_room.get(cid, 0))

        if cursor_dirty:
            self._save_cursor()

        # 삭제된 대화/첨부파일 감지 및 시트 '삭제됨' 표시 동기화 (10초 주기, DB 변경 시에만 조회)
        try:
            self._detect_and_sync_deletions()
        except Exception:
            pass

        if not new_events:
            return

        payload = json.dumps({
            "action": "SYNC_MESSAGES",
            "email": self.email,
            "phone": self.phone,
            "code": self.code,
            "pcName": self.pc_name,
            "messages": new_events,
        }).encode("utf-8")

        res_data = None
        for attempt in range(4):
            try:
                req = urllib.request.Request(
                    f"{self.server_url}/api/user/messages/kakao/pc-agent",
                    data=payload,
                    method="POST",
                    headers={
                        "Content-Type": "application/json; charset=utf-8",
                        "User-Agent": "SheetBot-PC-Kakao-Agent/2.0",
                        "Cookie": "__egdesk_tunnel_ctx=mcp-server-fxkud1:SheetBot",
                    },
                )
                with urllib.request.urlopen(req, timeout=10, context=self.ssl_ctx) as resp:
                    res_data = json.loads(resp.read().decode("utf-8", errors="replace"))
                    break
            except Exception:
                if attempt < 3:
                    time.sleep(0.5 * (attempt + 1))
                else:
                    raise

        if res_data is not None:
            synced = res_data.get("syncedCount", 0)
            dedup = res_data.get("deduplicatedCount", 0)
            ts = time.strftime("%H:%M:%S")
            for ev in new_events:
                dir_tag = "📤 내 PC 직접발신" if ev["mine"] else "📩 열린창 수신"
                print(
                    f"[{ts}] 💬 [{dir_tag}] [{ev['roomName']}] {ev['senderName']}: {ev['message'][:35]} "
                    f"(파투적재: {synced}건, 중복스킵: {dedup}건)"
                )

        # 메시지 행이 시트에 먼저 적재된 뒤 첨부 파일 업로드 워커로 전달 (I열 파일링크 100% 매칭)
        # 1:1 오픈채팅(OpenDirectChat)은 파투 전용 오픈채팅 연동 API로 라우팅하여
        # 미연동 시 1회용 OTP 링크를 자동 회신하고, 연동 완료 시 회원 본인 시트로 적재합니다.
        for r, ev, room_obj in pending_att_rows:
            r_type = str(room_obj.get("type") or "")
            target_phone = ""
            if r_type == "OpenDirectChat" and not ev.get("mine"):
                handled, member_phone = self._handle_openchat_ingest(ev, room_obj)
                if handled:
                    if not member_phone:
                        # 미연동 오픈채팅방 첨부파일은 연동 완료 전까지 방장 시트 혼입 방지
                        continue
                    target_phone = member_phone
            self._enqueue_attachment_if_any(r, ev, room_type=r_type, target_phone=target_phone)

    def _ensure_openchat_reply_worker(self) -> None:
        with self._openchat_reply_lock:
            if self._openchat_reply_worker_started:
                return
            self._openchat_reply_worker_started = True

        def _worker():
            last_sent_ts = 0.0
            while True:
                item = None
                with self._openchat_reply_lock:
                    if self._openchat_reply_queue:
                        item = self._openchat_reply_queue.pop(0)
                if not item:
                    time.sleep(0.25)
                    continue

                room_name, reply_msg, label = item
                policy = self._get_media_policy()
                min_gap = max(0.5, float(policy.get("openchatReplyMinGapSec", 1.2) or 1.2))
                elapsed = time.time() - last_sent_ts
                if elapsed < min_gap:
                    time.sleep(min_gap - elapsed)

                try:
                    send_res = send_kakao_message(room_name, reply_msg)
                    last_sent_ts = time.time()
                    if send_res.get("ok"):
                        print(f"[{time.strftime('%H:%M:%S')}] 💬 [오픈채팅 {label} 완료] [{room_name}]")
                    else:
                        print(f"[{time.strftime('%H:%M:%S')}] ⚠️ [오픈채팅 {label} 실패] [{room_name}] {send_res.get('error')}")
                except Exception as send_err:
                    last_sent_ts = time.time()
                    print(f"[{time.strftime('%H:%M:%S')}] ⚠️ [오픈채팅 {label} 예외] [{room_name}] {send_err}")

        threading.Thread(target=_worker, daemon=True).start()

    def _enqueue_openchat_reply(self, room_name: str, reply_msg: str, label: str = "자동 회신") -> None:
        rname = str(room_name or "").strip()
        msg = str(reply_msg or "").strip()
        if not rname or not msg:
            return
        self._ensure_openchat_reply_worker()
        with self._openchat_reply_lock:
            # 직전 동일 방·동일 메시지 중복 큐잉 방지
            if any(q[0] == rname and q[1] == msg for q in self._openchat_reply_queue[-10:]):
                return
            self._openchat_reply_queue.append((rname, msg, label))
            if len(self._openchat_reply_queue) > 80:
                self._openchat_reply_queue = self._openchat_reply_queue[-80:]

    def _handle_openchat_ingest(self, ev: dict, room: dict) -> tuple[bool, str]:
        """1:1 오픈채팅 수신 메시지를 파투 /api/kakao/openchat/ingest로 전달합니다."""
        policy = self._get_media_policy()
        if not policy.get("openchatAutoLinkEnabled", True):
            return False, ""
        if not self.phone or not self.fts_server_url:
            return False, ""

        link_id = str(room.get("link_id") or "").strip()
        target_link_ids = policy.get("openchatTargetLinkIds") or []
        if isinstance(target_link_ids, list) and len(target_link_ids) > 0:
            allowed_ids = {str(x).strip() for x in target_link_ids if str(x).strip()}
            if allowed_ids and link_id not in allowed_ids:
                return False, ""

        endpoint = f"{self.fts_server_url}/api/kakao/openchat/ingest"
        payload = json.dumps({
            "hostPhone": self.phone,
            "pairingCode": compute_fts_pairing_code(self.phone),
            "chatId": str(room.get("id") or ""),
            "openLinkId": link_id,
            "roomType": str(room.get("type") or "OpenDirectChat"),
            "roomName": ev.get("roomName") or "",
            "senderName": ev.get("senderName") or "",
            "message": ev.get("message") or "",
            "sentAtStr": ev.get("sentAtStr") or "",
            "logId": str(ev.get("logId") or ""),
        }).encode("utf-8")

        try:
            req = urllib.request.Request(
                endpoint,
                data=payload,
                method="POST",
                headers={
                    "Content-Type": "application/json; charset=utf-8",
                    "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                },
            )
            with urllib.request.urlopen(req, timeout=15, context=self.ssl_ctx) as resp:
                res = json.loads(resp.read().decode("utf-8", errors="replace"))
        except Exception as err:
            ts = time.strftime("%H:%M:%S")
            print(f"[{ts}] ⚠️ [오픈채팅 연동 API 오류] [{ev.get('roomName')}] {err}")
            return False, ""

        if not res or not res.get("success"):
            return False, ""

        ts = time.strftime("%H:%M:%S")
        if res.get("linked"):
            member_phone = str(res.get("memberPhone") or "").strip()
            if res.get("shouldReply") and res.get("replyMessage"):
                self._enqueue_openchat_reply(
                    str(ev.get("roomName") or ""),
                    str(res.get("replyMessage") or ""),
                    label="AI/명령어 자동 회신",
                )
            if res.get("isCommand"):
                return True, ""
            print(
                f"[{ts}] 🔗 [오픈채팅 회원 시트 적재] [{ev.get('roomName')}] "
                f"-> 회원({member_phone[-4:]}) '{res.get('sheetName') or '카카오톡대화대장'}' 반영"
            )
            return True, member_phone

        if res.get("shouldReply") and res.get("replyMessage"):
            self._enqueue_openchat_reply(
                str(ev.get("roomName") or ""),
                str(res.get("replyMessage") or ""),
                label="1회용 연동/안내 회신",
            )
        return True, ""

    def start_background_thread(self) -> None:
        self._start_attachment_worker_thread()

        def _loop():
            while True:
                try:
                    self.poll_and_sync()
                except Exception:
                    pass
                time.sleep(2.0)

        t = threading.Thread(target=_loop, daemon=True)
        t.start()


# ============================================================================
# 3. SheetBot / FileToSheet(파투) 클라우드 서버 아웃바운드 릴레이 루프
# ============================================================================
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
LOCAL_CONFIG_PATH = os.path.join(SCRIPT_DIR, "config.json")
HOME_CONFIG_PATH = os.path.join(os.path.expanduser("~"), ".sheetbot_kakao_bridge.json")
DEFAULT_SERVER_URL = "https://sheetbot.cloud"
DEFAULT_FTS_SERVER_URL = "https://file2sheet.cloud"
AUTO_UPDATE_INTERVAL_SEC = 3600  # 1시간 주기 자동 업데이트 확인


def _parse_version(ver_str: str) -> tuple[int, ...]:
    nums = re.findall(r"\d+", str(ver_str or ""))
    return tuple(int(n) for n in nums[:4]) if nums else (0,)


def _extract_remote_version(source_text: str) -> str:
    m = re.search(r'^AGENT_VERSION\s*=\s*["\']([^"\']+)["\']', source_text, re.MULTILINE)
    if m:
        return m.group(1).strip()
    m2 = re.search(r"\(v(\d+(?:\.\d+)+)\)", source_text)
    return m2.group(1).strip() if m2 else "0.0.0"


def check_and_apply_self_update(
    fts_server_url: str,
    server_url: str,
    ssl_ctx=None,
) -> bool:
    """
    서버에서 최신 sheetbot_pc_kakao_agent.py를 확인해 상위 버전일 때만
    문법 검증(compile) 후 원자적 교체(os.replace)하고 무중단 재시작합니다.
    """
    if os.environ.get("SHEETBOT_DISABLE_AUTO_UPDATE") == "1" or "--no-update" in sys.argv[1:]:
        return False

    current_path = os.path.abspath(__file__)
    if not os.path.isfile(current_path):
        return False

    local_ver = _parse_version(AGENT_VERSION)
    candidate_urls = []
    for base in (fts_server_url, server_url):
        b = (base or "").strip().rstrip("/")
        if b:
            u = f"{b}/downloads/sheetbot_pc_kakao_agent.py"
            if u not in candidate_urls:
                candidate_urls.append(u)

    remote_text = ""
    remote_ver_str = ""
    for url in candidate_urls:
        try:
            req = urllib.request.Request(
                url,
                method="GET",
                headers={
                    "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                    "Cache-Control": "no-cache",
                },
            )
            with urllib.request.urlopen(req, timeout=10, context=ssl_ctx) as resp:
                raw = resp.read()
            if not raw or len(raw) < 20_000:
                continue
            text = raw.decode("utf-8")
            # HTML 오류 페이지 오감지 차단
            if "def run_bridge_loop" not in text or "AGENT_VERSION" not in text:
                continue
            ver_str = _extract_remote_version(text)
            if _parse_version(ver_str) > local_ver:
                remote_text = text
                remote_ver_str = ver_str
                break
            # 서버가 동일하거나 하위 버전이면 즉시 종료 (다운그레이드 방지)
            return False
        except Exception:
            continue

    if not remote_text or not remote_ver_str:
        return False

    # Python 구문 무결성 검증 통과 시에만 교체 진행
    try:
        compile(remote_text, current_path, "exec")
    except SyntaxError as syn_err:
        ts = time.strftime("%H:%M:%S")
        print(f"[{ts}] ⚠️ 자동 업데이트 구문 검증 실패로 건너뜁니다: {syn_err}")
        return False

    tmp_path = f"{current_path}.update_tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="") as f:
            f.write(remote_text)
        os.replace(tmp_path, current_path)
    except Exception as io_err:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        ts = time.strftime("%H:%M:%S")
        print(f"[{ts}] ⚠️ 자동 업데이트 파일 교체 실패(기존 v{AGENT_VERSION} 유지): {io_err}")
        return False

    ts = time.strftime("%H:%M:%S")
    print(f"[{ts}] 🔄 새 버전(v{AGENT_VERSION} ➔ v{remote_ver_str}) 자동 업데이트 완료! 브리지를 재시작합니다...")
    sys.stdout.flush()

    new_env = os.environ.copy()
    new_env["_SHEETBOT_JUST_UPDATED"] = "1"
    try:
        # Windows 백그라운드(VBS/pythonw)와 콘솔 모두 안전하게 새 프로세스 기동
        creation_flags = 0
        if sys.platform == "win32" and (not sys.stdout or not sys.stdout.isatty()):
            creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        subprocess.Popen(
            [sys.executable, current_path, *sys.argv[1:]],
            cwd=os.path.dirname(current_path) or None,
            env=new_env,
            creationflags=creation_flags,
        )
        os._exit(0)
    except Exception:
        os.execve(sys.executable, [sys.executable, current_path, *sys.argv[1:]], new_env)
    return True


def load_saved_config() -> dict:
    merged: dict = {}
    for p in (HOME_CONFIG_PATH, LOCAL_CONFIG_PATH):
        try:
            if os.path.exists(p):
                with open(p, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if isinstance(data, dict):
                        merged.update({k: v for k, v in data.items() if v})
        except Exception:
            pass
    return merged


def save_config(cfg: dict) -> None:
    for p in (LOCAL_CONFIG_PATH, HOME_CONFIG_PATH):
        try:
            with open(p, "w", encoding="utf-8") as f:
                json.dump(cfg, f, ensure_ascii=False, indent=2)
        except Exception:
            pass


def resolve_agent_settings() -> tuple[str, str, str, str, str]:
    cfg = load_saved_config()
    server_url = os.environ.get("SHEETBOT_SERVER_URL") or cfg.get("sheetbotServerUrl") or cfg.get("serverUrl") or DEFAULT_SERVER_URL
    fts_server_url = os.environ.get("FTS_SERVER_URL") or cfg.get("ftsServerUrl") or DEFAULT_FTS_SERVER_URL
    email = (os.environ.get("SHEETBOT_USER_EMAIL") or cfg.get("userEmail") or "").strip()
    phone = (os.environ.get("SHEETBOT_USER_PHONE") or cfg.get("phoneNumber") or "").strip()
    code = (os.environ.get("SHEETBOT_PAIRING_CODE") or cfg.get("pairingCode") or "").strip()

    args = sys.argv[1:]
    for i, a in enumerate(args):
        if a in ("--email", "-e") and i + 1 < len(args):
            email = args[i + 1].strip()
        elif a in ("--phone", "-p") and i + 1 < len(args):
            phone = args[i + 1].strip()
        elif a in ("--code", "-c") and i + 1 < len(args):
            code = args[i + 1].strip()
        elif a in ("--server", "-s") and i + 1 < len(args):
            server_url = args[i + 1].strip().rstrip("/")
        elif a in ("--fts-server",) and i + 1 < len(args):
            fts_server_url = args[i + 1].strip().rstrip("/")

    # SB- 접두어 자동 정규화
    if code:
        code = code.upper().replace("SB-", "").strip()

    # 전화번호 숫자 정규화 및 이메일이 비어 있을 때 자동 생성
    clean_phone = "".join(ch for ch in str(phone) if ch.isdigit())
    if not clean_phone and email:
        m = re.match(r"^([0-9]{9,12})@", email)
        if m:
            clean_phone = m.group(1)

    if not email and clean_phone and len(clean_phone) >= 9 and clean_phone.startswith("01"):
        email = f"{clean_phone}@fts.local"

    if not email and not code:
        print("=" * 68)
        print("  💛 [SheetBot / 파투(FileToSheet)] 내 PC 카카오톡 원격 자동 발송 브리지 설정")
        print("=" * 68)
        print("시트봇/파투 모바일 앱에 연동된 [파투 휴대폰 번호], [구글 이메일], 또는 [6자리 연결 코드]를 입력하세요.")
        user_input = input("👉 휴대폰 번호(010-XXXX-XXXX) 또는 이메일 입력: ").strip()
        digits_only = "".join(ch for ch in user_input if ch.isdigit())
        if "@" in user_input:
            email = user_input.lower()
        elif len(digits_only) >= 9 and digits_only.startswith("01"):
            clean_phone = digits_only
            email = f"{digits_only}@fts.local"
        else:
            code = user_input.upper().replace("SB-", "").strip()

    if not code and clean_phone:
        code = compute_fts_pairing_code(clean_phone)

    merged_cfg = dict(cfg)
    merged_cfg.update({
        "serverUrl": server_url,
        "ftsServerUrl": fts_server_url,
        "userEmail": email,
        "phoneNumber": clean_phone,
        "pairingCode": code,
    })
    save_config(merged_cfg)
    return server_url.rstrip("/"), fts_server_url.rstrip("/"), email, clean_phone, code


def run_bridge_loop():
    server_url, fts_server_url, email, phone, code = resolve_agent_settings()
    pc_name = socket.gethostname() or "Windows-PC"
    ssl_ctx = ssl.create_default_context()

    print("\n" + "=" * 68)
    print(f"  🚀 [SheetBot & 파투 내 PC 카톡 브리지 v{AGENT_VERSION}] 실시간 연결 시작!")
    print(f"  • 연결 서버   : {server_url} (파투 미디어: {fts_server_url})")
    print(f"  • 연동 계정   : {email or phone or code}")
    print(f"  • 내 PC 이름  : {pc_name}")
    print("=" * 68)

    # 기동 시 최신 버전 자동 업데이트 확인 (방금 업데이트 후 재시작한 경우는 1회 생략)
    if os.environ.pop("_SHEETBOT_JUST_UPDATED", "") != "1":
        check_and_apply_self_update(fts_server_url, server_url, ssl_ctx=ssl_ctx)
    last_update_check_ts = time.time()

    ready, detail = check_kakao_ready()
    status_icon = "🟢 준비 완료" if ready else "🟡 대기 중 (PC 카카오톡 로그인/잠금해제 필요)"
    print(f"  • PC 카카오톡 : {status_icon} — {detail}")
    _mp = load_media_policy()
    _img_tag = f"장변 {_mp['mediaImageMaxDim']}px {_mp['mediaImageFormat'].upper()}({_mp['mediaImageQuality']}%)" if (HAS_PILLOW and _mp["mediaImageResize"]) else "원본"
    _dual_tag = "양쪽 이중전송" if _mp["mediaDualUpload"] else "파투 단일전송(시트봇 링크동기화)"
    print("  • 기능 1: 스마트폰 [AI 비서 카드]에서 [내 PC 카톡 자동 발송] 시 무포커스 자동 전송")
    print("  • 기능 2: PC 카톡 열린 대화창의 실시간 대화·삭제 감지 자동 기록")
    print(f"  • 기능 3: 경량 미디어 업로드 (상한 {_mp['mediaMaxMb']}MB · 이미지 {_img_tag} · 동영상/GIF/15KB미만 제외 · 해시중복 0B · {_dual_tag})")
    print(f"  • 폭주 방어: 주기당 최대 {_mp['mediaMaxPerCycle']}건({_mp['mediaUploadDelaySec']}초 간격) · 시간당 {_mp['mediaMaxHourlyMb']}MB / 일일 {_mp['mediaMaxDailyMb']}MB 상한\n")

    # 열린 대화창 실시간 감시 백그라운드 스레드 기동 (kakao_native)
    watcher = KakaoNativeLiveWatcher(server_url, fts_server_url, email, phone, code, pc_name, ssl_ctx)
    watcher.start_background_thread()

    # 지정 스캔/드롭 폴더 감시 → 파투 자동 업로드 백그라운드 스레드 기동 (v2.9)
    folder_uploader = LocalFolderAutoUploader(fts_server_url, phone, pc_name, ssl_ctx)
    folder_uploader.start_background_thread()

    # 로컬 카카오톡 예약 발송 스케줄러 백그라운드 스레드 기동 (v3.0)
    kakao_scheduler = LocalKakaoScheduler(ssl_ctx)
    kakao_scheduler.start_background_thread()

    def _collect_pc_rooms(limit: int = 200) -> list[dict]:
        seen: set[str] = set()
        out: list[dict] = []
        # 1) 현재 열린 PC 카톡 대화창 우선
        for w in list_chat_windows():
            nm = str(w.get("title") or "").strip()
            if nm and nm not in seen:
                seen.add(nm)
                out.append({"name": nm, "type": "열린방", "isOpen": True})
        # 2) kakao_native 로컬 DB 전체 대화방 목록 (최근 대화순)
        try:
            acct = watcher.acct
            if acct and getattr(acct, "rooms", None):
                sorted_rooms = sorted(
                    acct.rooms,
                    key=lambda r: int(r.get("lastUpdatedAt") or r.get("lastLogId") or 0),
                    reverse=True,
                )
                for r in sorted_rooms:
                    if r.get("type") == "PlusChat":
                        continue
                    nm = str(r.get("name") or r.get("title") or "").strip()
                    if not nm or nm in seen:
                        continue
                    seen.add(nm)
                    out.append({
                        "name": nm,
                        "type": TYPE_KO.get(str(r.get("type") or ""), str(r.get("type") or "")),
                        "isOpen": False,
                    })
                    if len(out) >= limit:
                        break
            # 3) 대화방을 나간 친구 / 첫 대화 상대를 위해 친구 목록(TalkUserDB.edb)도 포함
            if acct and getattr(acct, "names", None) and len(out) < limit:
                for _uid, friend_name in acct.names.items():
                    nm = str(friend_name or "").strip()
                    if not nm or nm in seen:
                        continue
                    seen.add(nm)
                    out.append({"name": nm, "type": "친구", "isOpen": False})
                    if len(out) >= limit:
                        break
        except Exception:
            pass
        return out[:limit]

    last_ready_state = None
    consecutive_errors = 0
    last_rooms_sync_ts = 0.0
    last_rooms_sig = ""

    while True:
        try:
            ready, detail = check_kakao_ready()
            if ready != last_ready_state:
                ts = time.strftime("%H:%M:%S")
                if ready:
                    print(f"[{ts}] 🟢 PC 카카오톡 연결 감지됨 ({detail})")
                else:
                    print(f"[{ts}] ⚠️ PC 카카오톡 상태 알림: {detail}")
                last_ready_state = ready

            query = urllib.parse.urlencode({
                "email": email,
                "phone": phone,
                "code": code,
                "pcName": pc_name,
                "kakaoReady": "1" if ready else "0",
                "kakaoDetail": detail,
                "waitMs": "0",
            })
            poll_url = f"{server_url}/api/user/messages/kakao/pc-agent?{query}"
            req = urllib.request.Request(
                poll_url,
                method="GET",
                headers={
                    "User-Agent": "SheetBot-PC-Kakao-Agent/2.0",
                    "Cookie": "__egdesk_tunnel_ctx=mcp-server-fxkud1:SheetBot",
                },
            )

            with urllib.request.urlopen(req, timeout=10, context=ssl_ctx) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                data = json.loads(raw)

            if consecutive_errors >= 5:
                ts = time.strftime("%H:%M:%S")
                print(f"[{ts}] 🟢 서버 연결이 정상 복구되었습니다.")
            consecutive_errors = 0
            job = data.get("job")
            if not job:
                # 5분 주기 또는 대화방 목록 변경 시 PC 카톡방 목록을 서버에 경량 동기화 (AI 의미 매칭용)
                if ready and (time.time() - last_rooms_sync_ts >= 300.0 or not last_rooms_sig):
                    try:
                        pc_rooms = _collect_pc_rooms(200)
                        sig = hashlib.md5(json.dumps(pc_rooms, ensure_ascii=False).encode("utf-8")).hexdigest()
                        if pc_rooms and sig != last_rooms_sig:
                            sync_payload = json.dumps({
                                "action": "SYNC_ROOMS",
                                "email": email,
                                "phone": phone,
                                "code": code,
                                "pcName": pc_name,
                                "rooms": pc_rooms,
                            }).encode("utf-8")
                            sreq = urllib.request.Request(
                                f"{server_url}/api/user/messages/kakao/pc-agent",
                                data=sync_payload,
                                method="POST",
                                headers={
                                    "Content-Type": "application/json; charset=utf-8",
                                    "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                                    "Cookie": "__egdesk_tunnel_ctx=mcp-server-fxkud1:SheetBot",
                                },
                            )
                            with urllib.request.urlopen(sreq, timeout=8, context=ssl_ctx) as _:
                                pass
                            last_rooms_sig = sig
                        last_rooms_sync_ts = time.time()
                    except Exception:
                        last_rooms_sync_ts = time.time()
                if time.time() - last_update_check_ts >= AUTO_UPDATE_INTERVAL_SEC:
                    last_update_check_ts = time.time()
                    check_and_apply_self_update(fts_server_url, server_url, ssl_ctx=ssl_ctx)
                time.sleep(1.2)
                continue

            job_id = job.get("jobId", "")
            job_type = str(job.get("jobType") or "SEND").upper()

            if job_type == "SEARCH_LOCAL_FILES":
                search_kws = job.get("searchKeywords") or []
                folder_hint = str(job.get("folderHint") or "")
                ts = time.strftime("%H:%M:%S")
                print(f"[{ts}] 🔍 내 PC 로컬 파일 검색 요청 ➔ 키워드: {search_kws}")
                try:
                    matched_files = search_local_files(search_kws, folder_hint=folder_hint, max_results=15)
                    pc_rooms_now = _collect_pc_rooms(200)
                    print(f"[{ts}] ✅ 로컬 파일 검색 완료: {len(matched_files)}건 (카톡방 {len(pc_rooms_now)}개 동시 전달)")
                    report_payload = json.dumps({
                        "jobId": job_id,
                        "email": email,
                        "phone": phone,
                        "code": code,
                        "pcName": pc_name,
                        "ok": True,
                        "matchedFiles": matched_files,
                        "rooms": pc_rooms_now,
                    }).encode("utf-8")
                except Exception as s_err:
                    print(f"[{ts}] ❌ 로컬 파일 검색 실패: {s_err}")
                    report_payload = json.dumps({
                        "jobId": job_id,
                        "email": email,
                        "phone": phone,
                        "code": code,
                        "pcName": pc_name,
                        "ok": False,
                        "matchedFiles": [],
                        "error": str(s_err),
                    }).encode("utf-8")

                for _rep_try in range(4):
                    try:
                        report_req = urllib.request.Request(
                            f"{server_url}/api/user/messages/kakao/pc-agent",
                            data=report_payload,
                            method="POST",
                            headers={
                                "Content-Type": "application/json; charset=utf-8",
                                "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                                "Cookie": "__egdesk_tunnel_ctx=mcp-server-fxkud1:SheetBot",
                            },
                        )
                        with urllib.request.urlopen(report_req, timeout=10, context=ssl_ctx) as _:
                            break
                    except Exception:
                        time.sleep(0.5)
                continue

            if job_type in (
                "PC_HEALTH",
                "SAVE_LOCAL_FILE",
                "PRINT_FILE",
                "READ_KAKAO_ROOM",
                "EXCEL_APPEND",
                "READ_LOCAL_DOC",
                "ZIP_AND_SEND",
                "CONVERT_TO_PDF",
                "WATCH_FOLDER",
                "BATCH_KAKAO_SEND",
                "SCHEDULED_KAKAO",
                "EXPORT_TO_ERP_DIR",
            ):
                action_payload = job.get("actionPayload") if isinstance(job.get("actionPayload"), dict) else {}
                ts = time.strftime("%H:%M:%S")
                print(f"[{ts}] ⚙️ 원격 PC 액션 수신 ➔ {job_type}")
                res_data: dict = {}
                act_ok = False
                act_err = ""
                try:
                    if job_type == "PC_HEALTH":
                        res_data = execute_pc_health(watcher, rooms_count=len(_collect_pc_rooms(200)))
                        res_data["watchFolders"] = list(folder_uploader.folders)
                        res_data["pendingScheduledCount"] = kakao_scheduler.pending_count()
                        act_ok = True
                    elif job_type == "SAVE_LOCAL_FILE":
                        res_data = execute_save_local_file(action_payload, ssl_ctx=ssl_ctx)
                        act_ok = bool(res_data.get("ok"))
                        act_err = str(res_data.get("error") or "")
                    elif job_type == "PRINT_FILE":
                        res_data = execute_print_file(action_payload, ssl_ctx=ssl_ctx)
                        act_ok = bool(res_data.get("ok"))
                        act_err = str(res_data.get("error") or "")
                    elif job_type == "READ_KAKAO_ROOM":
                        res_data = execute_read_kakao_room(
                            watcher,
                            room_name=str(action_payload.get("roomName") or job.get("roomName") or ""),
                            limit=int(action_payload.get("limit") or 40),
                        )
                        act_ok = bool(res_data.get("ok"))
                        act_err = str(res_data.get("error") or "")
                    elif job_type == "EXCEL_APPEND":
                        res_data = execute_excel_append(action_payload)
                        act_ok = bool(res_data.get("ok"))
                        act_err = str(res_data.get("error") or "")
                    elif job_type == "READ_LOCAL_DOC":
                        res_data = execute_read_local_doc(action_payload)
                        act_ok = bool(res_data.get("ok"))
                        act_err = str(res_data.get("error") or "")
                    elif job_type == "ZIP_AND_SEND":
                        res_data = execute_zip_and_send(action_payload)
                        act_ok = bool(res_data.get("ok"))
                        act_err = str(res_data.get("error") or "")
                    elif job_type == "CONVERT_TO_PDF":
                        res_data = execute_convert_to_pdf(action_payload)
                        act_ok = bool(res_data.get("ok"))
                        act_err = str(res_data.get("error") or "")
                    elif job_type == "WATCH_FOLDER":
                        res_data = folder_uploader.manage(action_payload)
                        act_ok = bool(res_data.get("ok"))
                        act_err = str(res_data.get("error") or "")
                    elif job_type == "BATCH_KAKAO_SEND":
                        res_data = execute_batch_kakao_send(action_payload, ssl_ctx=ssl_ctx)
                        act_ok = bool(res_data.get("ok") or res_data.get("partialOk"))
                        act_err = str(res_data.get("error") or "")
                    elif job_type == "SCHEDULED_KAKAO":
                        res_data = kakao_scheduler.manage(action_payload)
                        act_ok = bool(res_data.get("ok"))
                        act_err = str(res_data.get("error") or "")
                    elif job_type == "EXPORT_TO_ERP_DIR":
                        res_data = execute_export_to_erp_dir(action_payload, ssl_ctx=ssl_ctx)
                        act_ok = bool(res_data.get("ok"))
                        act_err = str(res_data.get("error") or "")
                except Exception as act_ex:
                    act_ok = False
                    act_err = str(act_ex)

                if act_ok:
                    print(f"[{ts}] ✅ 원격 PC 액션 [{job_type}] 완료!")
                else:
                    print(f"[{ts}] ❌ 원격 PC 액션 [{job_type}] 실패: {act_err}")

                report_payload = json.dumps({
                    "jobId": job_id,
                    "email": email,
                    "phone": phone,
                    "code": code,
                    "pcName": pc_name,
                    "ok": act_ok,
                    "resultData": res_data,
                    "error": act_err,
                }).encode("utf-8")

                for _rep_try in range(4):
                    try:
                        report_req = urllib.request.Request(
                            f"{server_url}/api/user/messages/kakao/pc-agent",
                            data=report_payload,
                            method="POST",
                            headers={
                                "Content-Type": "application/json; charset=utf-8",
                                "User-Agent": f"SheetBot-PC-Kakao-Agent/{AGENT_VERSION}",
                                "Cookie": "__egdesk_tunnel_ctx=mcp-server-fxkud1:SheetBot",
                            },
                        )
                        with urllib.request.urlopen(report_req, timeout=10, context=ssl_ctx) as _:
                            break
                    except Exception:
                        time.sleep(0.5)
                continue

            room_name = job.get("roomName", "")
            message = job.get("message", "")
            # 원격 job의 파일 발송 필드(filePaths / filePath / fileUrls / fileUrl) 지원
            raw_file_paths = job.get("filePaths") or ([] if not job.get("filePath") else [job.get("filePath")])
            raw_file_urls = job.get("fileUrls") or ([] if not job.get("fileUrl") else [job.get("fileUrl")])
            if isinstance(raw_file_paths, str):
                raw_file_paths = [raw_file_paths]
            if isinstance(raw_file_urls, str):
                raw_file_urls = [raw_file_urls]
            raw_file_paths = [str(p).strip() for p in raw_file_paths if str(p).strip()]
            raw_file_urls = [str(u).strip() for u in raw_file_urls if str(u).strip()]

            ts = time.strftime("%H:%M:%S")
            if raw_file_paths or raw_file_urls:
                total_files = len(raw_file_paths) + len(raw_file_urls)
                print(f"[{ts}] 📎 파일 발송 요청 수신 ➔ 대화방: [{room_name}] | 파일 {total_files}개")
                tmp_dir = None
                try:
                    local_files = list(raw_file_paths)
                    if raw_file_urls:
                        tmp_dir, downloaded = _download_job_files(
                            raw_file_urls,
                            fallback_name=str(job.get("fileName") or ""),
                            ssl_ctx=ssl_ctx,
                        )
                        local_files.extend(downloaded)
                    send_res = send_kakao_file(room_name, local_files, caption=message)
                except Exception as dl_err:
                    send_res = {"ok": False, "error": f"원격 파일 준비 실패: {dl_err}"}
                finally:
                    if tmp_dir:
                        shutil.rmtree(tmp_dir, ignore_errors=True)
                if send_res.get("ok"):
                    print(f"[{ts}] ✅ [{room_name}] 파일 카톡 전송 성공! ({send_res.get('file_count', 0)}개)")
                else:
                    print(f"[{ts}] ❌ [{room_name}] 파일 전송 실패: {send_res.get('error')}")
            else:
                print(f"[{ts}] 📩 발송 요청 수신 ➔ 대화방: [{room_name}] | 내용: {message[:40]}...")
                send_res = send_kakao_message(room_name, message)
                if send_res.get("ok"):
                    print(f"[{ts}] ✅ [{room_name}] 무포커스 카톡 전송 성공! (입력창 비워짐 확인: {send_res.get('confirmed')})")
                else:
                    print(f"[{ts}] ❌ [{room_name}] 전송 실패: {send_res.get('error')}")

            report_payload = json.dumps({
                "jobId": job_id,
                "email": email,
                "phone": phone,
                "code": code,
                "pcName": pc_name,
                "ok": bool(send_res.get("ok")),
                "confirmed": bool(send_res.get("confirmed")),
                "alreadyOpen": bool(send_res.get("already_open")),
                "draftPresent": bool(send_res.get("draft_present")),
                "error": send_res.get("error", ""),
            }).encode("utf-8")

            for _rep_try in range(4):
                try:
                    report_req = urllib.request.Request(
                        f"{server_url}/api/user/messages/kakao/pc-agent",
                        data=report_payload,
                        method="POST",
                        headers={
                            "Content-Type": "application/json; charset=utf-8",
                            "User-Agent": "SheetBot-PC-Kakao-Agent/2.0",
                            "Cookie": "__egdesk_tunnel_ctx=mcp-server-fxkud1:SheetBot",
                        },
                    )
                    with urllib.request.urlopen(report_req, timeout=10, context=ssl_ctx) as _:
                        break
                except Exception:
                    time.sleep(0.5)

        except KeyboardInterrupt:
            print("\n👋 사용자에 의해 시트봇 내 PC 카톡 브리지가 종료되었습니다.")
            break
        except urllib.error.HTTPError as e:
            err_body = ""
            try:
                err_body = e.read().decode("utf-8", errors="replace").strip()[:160]
            except Exception:
                pass
            consecutive_errors += 1
            # Render/Cloudflare 터널 프록시의 간헐적 빈 400 응답(Content-Length: 0)은 콘솔을 어지럽히지 않고 1초 뒤 조용히 재시도
            if e.code == 400 and not err_body and consecutive_errors < 5:
                time.sleep(1.0)
                continue
            wait_sec = min(10, 2 * consecutive_errors)
            ts = time.strftime("%H:%M:%S")
            detail_msg = f"HTTP {e.code} {e.reason}" + (f" - {err_body}" if err_body else "")
            print(f"[{ts}] 🔄 서버 재연결 대기 중 ({wait_sec}초)... ({detail_msg})")
            time.sleep(wait_sec)
        except Exception as e:
            consecutive_errors += 1
            if consecutive_errors < 3:
                time.sleep(1.0)
                continue
            wait_sec = min(10, 2 * consecutive_errors)
            ts = time.strftime("%H:%M:%S")
            print(f"[{ts}] 🔄 서버 재연결 대기 중 ({wait_sec}초)... ({e})")
            time.sleep(wait_sec)


def _handle_cli_command(argv: list[str]) -> bool:
    """단발성 CLI 발송/상태확인 명령을 처리합니다. 처리했으면 True를 반환합니다."""
    if not argv:
        return False

    if "--check" in argv:
        ready, detail = check_kakao_ready()
        rooms = [w["title"] for w in list_chat_windows()]
        print(json.dumps({"ready": ready, "detail": detail, "openRooms": rooms}, ensure_ascii=False, indent=2))
        sys.exit(0 if ready else 1)

    if "--fix-windows" in argv:
        fixed = []
        for w in list_chat_windows():
            _ensure_window_on_screen(w["hwnd"])
            fixed.append(w["title"])
        print(json.dumps({"ok": True, "fixedCount": len(fixed), "rooms": fixed}, ensure_ascii=False, indent=2))
        sys.exit(0)

    if "--read-doc" in argv:
        idx = argv.index("--read-doc")
        kw = argv[idx + 1] if idx + 1 < len(argv) else ""
        res = execute_read_local_doc({"keyword": kw})
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)

    if "--health" in argv:
        info = execute_pc_health()
        print(json.dumps({"ok": True, **info}, ensure_ascii=False, indent=2))
        sys.exit(0)

    if "--search-file" in argv:
        idx = argv.index("--search-file")
        kws = [a for a in argv[idx + 1 :] if not a.startswith("--")]
        if not kws:
            print("사용법: python sheetbot_pc_kakao_agent.py --search-file <키워드1> [키워드2 ...]", file=sys.stderr)
            sys.exit(2)
        hits = search_local_files(kws)
        print(json.dumps({"ok": True, "count": len(hits), "files": hits}, ensure_ascii=False, indent=2))
        sys.exit(0)

    if "--send-message" in argv:
        idx = argv.index("--send-message")
        if idx + 2 >= len(argv):
            print("사용법: python sheetbot_pc_kakao_agent.py --send-message <대화방명> <메시지>", file=sys.stderr)
            sys.exit(2)
        room = argv[idx + 1]
        msg = argv[idx + 2]
        res = send_kakao_message(room, msg)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)

    if "--send-file" in argv:
        idx = argv.index("--send-file")
        rest = argv[idx + 1 :]
        if len(rest) < 2:
            print(
                "사용법: python sheetbot_pc_kakao_agent.py --send-file <대화방명> <파일경로1> [파일경로2 ...] [--message <동반 메시지>]",
                file=sys.stderr,
            )
            sys.exit(2)
        room = rest[0]
        files: list[str] = []
        caption = ""
        keep_open = False
        i = 1
        while i < len(rest):
            if rest[i] in ("--message", "-m") and i + 1 < len(rest):
                caption = rest[i + 1]
                i += 2
            elif rest[i] == "--keep-open":
                keep_open = True
                i += 1
            else:
                files.append(rest[i])
                i += 1
        res = send_kakao_file(room, files, caption=caption, keep_open=keep_open)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)

    return False


if __name__ == "__main__":
    _handle_cli_command(sys.argv[1:])
    run_bridge_loop()
