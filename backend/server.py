"""PeroPix 3.0 백엔드.

v2.x 의 backend.py 에서 NAI·검열·인프라 계열을 옮겨오는 자리다.
4단계: 워크스페이스 + 저장 (spec/records 분리, work/ · output/).
"""
from __future__ import annotations

import argparse
import asyncio
import binascii
import contextlib
import base64
import hashlib
import io
import json
import math
import os
import shutil
import threading
import time
import traceback
import uuid
from datetime import datetime
from pathlib import Path

# ★★**제 옆의 모듈을 스스로 찾게 한다** (포터블 실측 2026-08-26).
#   임베드 파이썬(`python/python.exe`)은 `._pth` 가 sys.path 를 통째로 정하고, 그때는
#   **스크립트가 있는 폴더가 안 들어간다** — 평범한 파이썬과 다른 점이라 `import censor`
#   에서 곧장 죽었다 (포터블 첫 실행에서 잡았다). 한 줄로 어느 파이썬으로 켜든 같게 만든다.
import sys

if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

# ★★**배포판은 이 파일이 `__main__` 으로 돌고 있다** (`python server.py`, `src-tauri/src/backend.rs`).
#   그 상태에서 플러그인이 `import server` 를 하면 파이썬이 `sys.modules` 에서 그 이름을 못 찾아
#   **이 파일을 통째로 한 번 더 실행한다.** 큐도 계정도 저장소도 별개인 백엔드 사본이 생기고,
#   그 사본의 큐에는 `run_loop` 가 없어 거기 들어간 잡은 **오류 한 줄 없이 영영 안 나온다**
#   (만화 제작기 실측 2026-09-20: 생성이 통째로 죽었다).
# ★개발에서는 `uvicorn.run("server:app")` 이라 이름이 이미 `server` 여서 이 일이 안 일어난다.
#   **배포판에서만 나는 결함**이라 개발 트리에서는 영원히 안 보인다.
# ★별명은 **플러그인을 읽기 훨씬 전에** 걸어 둔다. `load_all` 은 이 파일 끝에서 돌고,
#   그보다 늦게 걸면 그 사이에 들어오는 import 가 그대로 사본을 만든다.
if __name__ == "__main__":
    sys.modules["server"] = sys.modules["__main__"]

import anyio.from_thread
from fastapi import File, Request, UploadFile, FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from PIL import Image
from pydantic import BaseModel

import censor
import files
import tagger
import comicfonts
import tagindex
import imgutil
import keep
import genqueue
import cliagent
import agentsession
import secretstore
import accounts as accounts_mod
import llm as llm_mod
import agent as agent_mod
from agent import App, Tools
from chats import Chats
import meta
import guide as guide_mod
import tools as tools_mod  # ★별칭 필수 — 아래에서 `tools` 라는 이름을 Tools 인스턴스가 가져간다
import translate as translate_mod
import recordsdb
import trash
import agentlog
import migrate_terms
import migrate_thumbs
import plugins as plugins_mod
import winaccept
import nai
import update as update_mod
import vibe as vibe_mod
from cards import KINDS, Cards
from blocklib import BlockLib
from wildcards import Wildcards
import thumbs
from thumbs import Pins
from workspace import HEAVY_KEYS, SpecCorrupt, SpecMismatch, Store, rev_of, safe_name

# MCP 설정에 적어 줄 **지금 이 서버의 포트** (--port 로 바뀐다)
# ★리로드 모드에서는 워커가 `main()` 을 안 거치고 모듈만 다시 읽는다 — 포트를 환경에서 받는다
CURRENT_PORT = int(os.environ.get("PEROPIX_BACKEND_PORT") or 8770)
def _app_dir() -> Path:
    """앱의 **뿌리** — 사용자 것(`workspaces`·`gallery`·`logs`·`data`)이 사는 자리.

    ★★배포판은 앱 것을 `app/` 안에 모아 둔다 (사용자 지시 2026-08-27: *"유저가 접근하는
      폴더는 한정적인데 너무 다 나와 있는 느낌"*). 그래서 이 파일은 `app/backend/server.py`
      에 있고, 뿌리는 **한 단계 더 위**다. 저장소에서 돌릴 때는 `backend/server.py` 라
      두 단계면 된다 — 폴더 이름으로 가른다.
    ★껍데기도 같은 규칙을 쓴다 (`src-tauri/src/backend.rs` 의 `inner`). 두 곳이 어긋나면
      앱과 백엔드가 서로 다른 창고를 본다."""
    # ★★`resolve()` 를 쓰지 않는다 (2026-09-07). QA 뿌리(`PeroPix3-qaroot`)는 `backend/` 가 개발 트리를
    #   가리키는 **정션**이라 resolve 가 그것을 따라가 뿌리를 개발 트리로 잡았다 — 껍데기가 아는 자리와
    #   달라져 화면의 「내 백엔드인가」 대조(`lib/sameApp`)가 실패하고 QA 인스턴스가 「백엔드 실패」로 죽었다.
    #   `abspath` 는 `..` 만 접고 링크는 안 따라간다 — 껍데기가 준 자리 그대로다.
    here = Path(os.path.abspath(__file__)).parent.parent
    return here.parent if here.name == "app" else here


#: ★★**맥은 데이터가 앱 밖에 산다** (`~/Library/Application Support/PeroPix`, 사용자 결정 2026-10-22).
#  앱이 서명된 `.app` 이라 그 안에 쓰면 서명이 깨지고, 맥이 앱을 옮겨 실행하면 그 자리는 읽기 전용이다.
#  자리는 껍데기가 넘겨준다 (`src-tauri/src/backend.rs` 의 맥 `root`). 안 넘겨받았으면 위의 규칙 그대로다.
DATA_OUTSIDE = bool(os.environ.get("PEROPIX_DATA_DIR"))
APP_DIR = Path(os.environ["PEROPIX_DATA_DIR"]) if DATA_OUTSIDE else _app_dir()
#: **앱 것이 사는 자리** — 배포판은 `app/`, 맥은 `.app/Contents/Resources`, 저장소에서는 뿌리와 같다.
#  ★`version.json`·`models/` 처럼 **갈아 끼워지는 것**이 여기 있다 (`censor.MODEL_DIR` 도 같다).
INNER_DIR = Path(__file__).resolve().parent.parent
# ★앱 자리가 읽기 전용이면 **나중에 받는 모델**은 데이터 자리에 둔다 — 업데이트로 `.app` 을 바꿔도 남는다
if DATA_OUTSIDE:
    tagger.MODEL_DIR = APP_DIR / "models" / "tagger"
# ★★**버전은 파일이 정본이다** (`version.json`, 사용자 결정 2026-08-26). 포터블을 묶을 때
#   `scripts/portable.ps1` 이 `tauri.conf.json` 의 버전을 그대로 적어 넣는다 — 업데이트가
#   「지금 무엇을 쓰고 있나」를 이걸로 안다. 소스의 상수는 **개발 중에만** 쓰는 기본값이다.
#   ★손으로 고치지 말 것: 묶을 때마다 덮어써진다.
def _app_version() -> str:
    try:
        # ★`utf-8-sig` — 윈도우 파워셸이 쓰면 BOM 이 붙는다. 그대로 `utf-8` 로 읽으면
        #   json 이 첫 글자에서 걸려 **조용히 개발용 기본값으로 떨어졌다** (실측 2026-08-26).
        return str(json.loads((INNER_DIR / "version.json").read_text("utf-8-sig"))["version"])
    except Exception:
        return "3.0.0-dev"


APP_VERSION = _app_version()


def say(level: str, where: str, msg: str) -> None:
    """로그 한 줄. ★★**적는 자리는 stdout 하나뿐이다** — 껍데기가 그것을 `logs/peropix.log`
    로 흘린다 (`src-tauri/src/backend.rs` 의 `open_log`). 여기서 파일을 열지 않는다.

    ★시각을 앞에 붙인다: 제보를 받았을 때 「언제 그랬나」가 없으면 앞뒤를 못 맞춘다.
      uvicorn 의 기본 형식에는 시각이 없어서, 우리 줄에는 우리가 붙인다.
    """
    print(f"{time.strftime('%H:%M:%S')} {level.upper():5} [{where}] {msg}", flush=True)


say("info", "start", f"PeroPix {APP_VERSION} · {time.strftime('%Y-%m-%d %H:%M:%S')}")
DATA_DIR = APP_DIR / "data"
WS_ROOT = APP_DIR / "workspaces"
# ★옛 이름(`outputs/`)에서 한 번 옮긴다 — 안에 든 것은 생성물이 아니라 **워크스페이스**다
#   (사용자 결정 2026-08-08). tid 해시에 최상위 이름이 안 들어가므로 커버는 안 깨진다.
_OLD_ROOT = APP_DIR / "outputs"
if _OLD_ROOT.exists() and not WS_ROOT.exists():
    # ★실패해도 앱은 떠야 한다 — 폴더를 누가 붙들고 있으면(탐색기·백신·다른 인스턴스)
    #   rename 은 그냥 거부된다. 그때는 **옛 자리로 계속 돈다**. 다음에 다시 시도한다.
    try:
        _OLD_ROOT.rename(WS_ROOT)
        print(f"[워크스페이스] {_OLD_ROOT.name}/ -> {WS_ROOT.name}/ 로 옮김")
    except OSError as e:
        WS_ROOT = _OLD_ROOT
        print(f"[워크스페이스] 옮기지 못했습니다 ({e}). 이번에는 {_OLD_ROOT.name}/ 로 돕니다.")
CONFIG_PATH = DATA_DIR / "config.json"

DATA_DIR.mkdir(parents=True, exist_ok=True)
comicfonts.init(DATA_DIR)
store = Store(WS_ROOT)
# ★카드는 워크스페이스 밖에 있다 — 어느 워크스페이스에서 만들어도 전부에서 보인다
cards = Cards(DATA_DIR / "cards")
# ★블록 저장소도 카드와 같은 자리다 — 공용이고 워크스페이스를 안 가린다
blocklib = BlockLib(DATA_DIR / "blocks.json")
# ★와일드카드 정의 문서도 같은 자리다. 어느 워크스페이스에서 생성하든 같은 풀을 뽑는다
wildcards = Wildcards(DATA_DIR / "wildcards.txt")
# ★꽂은 그림의 **유일한** 창고. 배너·카드 앞면·덱 커버가 전부 여기를 tid 로 가리킨다
pins = Pins(DATA_DIR / "thumbs")
# ★AI 대화 — 카드와 같은 **공용** 저장소 (워크스페이스를 넘나들며 시킬 수 있다)
# ★AI 대화는 **앱 전체에 하나**다 (사용자 결정 2026-08-08 — 갈랐다가 되돌렸다, chats.py 머리 주석).
#   대신 대화마다 "어디서 시작했는지"를 적어 목록에서 출처가 보인다.
chats = Chats(DATA_DIR / "chats")
# ★Vibe 인코딩 캐시 — **Anlas 가 걸린 자리**다 (vibe.py 머리 주석). 지우면 다시 지불한다.
vibes = vibe_mod.VibeCache(DATA_DIR / "vibe-cache")
# ★앱이 들고 있는 사용자 지침 — 엔진이 무엇이든 **같은 문서**를 본다 (guide.py 머리 주석)
GUIDE = guide_mod.Guide(DATA_DIR / "guide.md")

def _tidy_ws_root() -> None:
    """`workspaces/` 에는 **워크스페이스만** 둔다 (사용자 지시 2026-08-08).

    ★옛 자리에서 한 번 옮긴다: 휴지통은 이름에 워크스페이스가 이미 들어 있어 그대로 옮기고,
      파생 썸네일 캐시는 **다시 구우면 되는 것**이라 지운다. 대화(`data/chats`)는 워크스페이스를
      알 수 없어 옮기지 않는다 — 사용자 결정으로 버린다.
    ★**한 항목이 실패해도 앱은 뜬다.** 폴더를 누가 붙들고 있으면 rename 이 그냥 거부된다 —
      그때는 남겨 두고 다음 부팅에 다시 시도한다 (실측 2026-08-08: WinError 5).
    """
    import shutil as _sh

    old_trash = WS_ROOT / ".trash"
    if old_trash.is_dir():
        # ★★**지운 워크스페이스는 여기 그대로 둔다** (사용자 지적 2026-09-15: *"삭제해도 trash로
        #   워크스페이스가 가지 않음 · 워크스페이스는 그자리에 있고 그 안에 트래시 폴더가 생김 ·
        #   다음에 켰을때 폴더가 남아있으니까 워크스페이스가 복구되잖아"*).
        #
        #   이 이전은 2026-08-08 에 「휴지통을 워크스페이스 안으로」 옮기려고 쓴 것인데, 열흘 뒤
        #   2026-08-18 에 **워크스페이스 삭제**가 같은 자리(`workspaces/.trash/<이름>`)를 쓰기
        #   시작했다. 이름 모양이 똑같아서 이전이 둘을 구별하지 못했고, 지운 워크스페이스를
        #   **앱을 켤 때마다 `workspaces/<이름>/.trash/` 로 도로 끄집어냈다** — 폴더가 되살아나고
        #   내용은 자기 휴지통 속에 파묻혔다. `workspaces/.trash` 에 지운 **그림만** 남아 있던
        #   까닭이 이것이다 (그림은 파일이라 이 고리를 타지 않는다).
        #   (실측 2026-09-15: 워크스페이스 8개를 지운 뒤 로그에 `[휴지통] 1 을 워크스페이스 안으로
        #    옮김`, `workspaces/.trash` 의 폴더는 0개, 껍데기 6개가 한 시각에 되살아나 있었다.)
        #
        #   ★가려내는 법: 옛 자리의 한 칸 아래는 **묶음 폴더뿐**이었다 (`20260818_101500` 꼴).
        #     지운 워크스페이스에는 `workspace.json`·`output` 같은 것이 들어 있다. 그리고 장부에
        #     적힌 이름은 지금 코드가 일부러 담은 것이므로 무조건 둔다.
        trashed_names = {str(r.get("at") or "") for r in trash.read_index(old_trash)}
        for ws_dir in list(old_trash.iterdir()):
            # ★★묶음 폴더(`20260818_101500`)는 **지금 쓰는 휴지통**이다 — 파일 관리와
            #   워크스페이스 삭제가 여기에 담는다 (2026-08-18). 옛 자리는 한 칸 아래가
            #   워크스페이스 이름이었으므로, 묶음 이름이면 건너뛴다. 안 건너뛰면
            #   `workspaces/20260818_101500/` 이라는 없는 워크스페이스가 생긴다.
            if not ws_dir.is_dir() or trash.STAMP.match(ws_dir.name):
                continue
            if ws_dir.name in trashed_names:
                continue                      # 장부에 적힌 것 = 지운 워크스페이스
            kids = list(ws_dir.iterdir())
            if not kids or not all(k.is_dir() and trash.STAMP.match(k.name) for k in kids):
                continue                      # 옛 자리 모양이 아니다 — 손대지 않는다
            dst = WS_ROOT / ws_dir.name / ".trash"
            try:
                dst.parent.mkdir(parents=True, exist_ok=True)
                if dst.exists():
                    for batch in list(ws_dir.iterdir()):
                        target = dst / batch.name
                        if not target.exists():
                            _sh.move(str(batch), str(target))
                else:
                    _sh.move(str(ws_dir), str(dst))
                print(f"[휴지통] {ws_dir.name} 을 워크스페이스 안으로 옮김")
            except OSError as e:
                print(f"[휴지통] {ws_dir.name} 을 못 옮겼습니다 ({e}) — 다음에 다시 시도합니다")
        with contextlib.suppress(OSError):
            old_trash.rmdir()

    old_thumbs = WS_ROOT / ".thumbs"
    if old_thumbs.is_dir():
        _sh.rmtree(old_thumbs, ignore_errors=True)  # 파생 캐시 — 다시 구워진다
        if not old_thumbs.exists():
            print("[썸네일 캐시] 최상위 .thumbs 를 비움 (워크스페이스 안에서 다시 구워짐)")

    # ★대화는 다시 전역이다 — 잠깐 워크스페이스 안에 뒀던 것을 되가져온다 (출처를 적어서)
    home = DATA_DIR / "chats"
    for ws_dir in list(WS_ROOT.iterdir()) if WS_ROOT.is_dir() else []:
        moved_from = ws_dir / "chats"
        if not moved_from.is_dir():
            continue
        home.mkdir(parents=True, exist_ok=True)
        for f in list(moved_from.glob("*.json")):
            try:
                d = json.loads(f.read_text(encoding="utf-8"))
                d["workspace"] = d.get("workspace") or ws_dir.name
                (home / f.name).write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
                f.unlink()
            except Exception as e:
                print(f"[AI 대화] {f.name} 을 못 옮겼습니다 ({e})")
        with contextlib.suppress(OSError):
            moved_from.rmdir()
        print(f"[AI 대화] {ws_dir.name} 의 대화를 공용으로 되돌림")


_tidy_ws_root()


#: ★★**임포트만으로 사용자 데이터를 고치지 않게 하는 스위치** (실사고 2026-08-28).
#   아래 이전들은 모듈을 **임포트하는 것만으로** 돈다 — 그런데 판정 하나가(`test_workspace`)
#   서버를 임포트해서, 판정을 돌린 것만으로 **실제 워크스페이스 전량에 이전이 돌았다.**
#   판정은 이 값을 켜고 임포트한다 (`PEROPIX_SKIP_MIGRATIONS=1`).
_SKIP_MIGRATIONS = bool(os.environ.get("PEROPIX_SKIP_MIGRATIONS"))

# ★★**낱말 이전이 먼저다** (2026-08-24). 아래 이전들은 spec 을 열어 고치는데, 그것들이
#   새 열쇠(`tabs`=탭 · `sets`=세트)를 전제하기 때문이다. 순서를 바꾸면 옛 모양 위에
#   새 규칙을 얹게 된다 (`migrate_terms.py` 머리 주석).
for _line in (migrate_terms.run(WS_ROOT) if not _SKIP_MIGRATIONS else []):
    print(_line)

for _line in (migrate_thumbs.run(cards, store, pins) if not _SKIP_MIGRATIONS else []):
    print(f"[썸네일 이전] {_line}")

# ★휴지통은 **켤 때** 비운다 (종료 때가 아니라 — 강제 종료에서는 안 돈다, trash.py 머리 주석)
# ★★뿌리가 넷이다 (2026-08-18, D7): 워크스페이스(+`workspaces/` 자체) · 보관함 ·
#   바이브 캐시 · 카드 · 대화. 한 곳만 비우면 나머지 휴지통이 영영 쌓인다.
#   ★워크스페이스 휴지통은 여기가 아니라 `_records_phase` 가 비운다 — 비운 그림의 기록을 함께 빼려면
#     기록이 새 모양(`records.db`)으로 옮겨진 뒤여야 한다.
for _root in ((DATA_DIR / "cards", DATA_DIR / "chats", DATA_DIR / "vibe-cache", DATA_DIR / "editor") if not _SKIP_MIGRATIONS else ()):
    for _batch in trash.sweep_at(_root):
        print(f"[휴지통 비움] {_root.name}/{_batch}")


#: ★★부팅 때 기록을 옮기는 동안의 상태 (사용자 결정 2026-09-30). `/api/health` 가 화면에 알려 준다.
#:  `busy` 동안은 `RecordsGate` 가 상태 확인 말고는 전부 막는다. `done`·`total` 은 바이트,
#:  `ws`·`wsTotal` 은 몇 번째 워크스페이스인지, `failed` 는 옮기지 못한 워크스페이스 이름이다.
_RECORDS: dict = {"busy": False, "stage": "records", "done": 0, "total": 0, "ws": 0, "wsTotal": 0,
                  "failed": [], "layoutFailed": []}


def _carry_outside(fn) -> None:
    """그림이 옮겨졌을 때 **워크스페이스 밖**의 경로를 따라 보낸다 (`Store.carry_outside`, 2026-10-01).
    `fn("<ws>/<옛 상대경로>") → "<ws>/<새 상대경로>" | None`.
    ★보관함 출처 표 · 파일 관리 휴지통 장부(`workspaces/.trash`, 열쇠가 같은 모양이다).
    ★편집 캔버스는 여기 없다 — 화면이 들고 있다가 통째로 다시 쓰므로 화면이 고친다
      (`store/workspace.ts` 의 `carryEditor`). 부팅 이전만 화면이 뜨기 전이라 `_carry_editor` 가 파일을 고친다."""
    keep.carry_sources(KEEP_DIR, fn)
    trash.remap_index(trash.trash_root(WS_ROOT), fn)


store.carry_outside = _carry_outside


def _carry_editor(fn) -> int:
    """편집 캔버스 상태(`data/editor/state.json`)의 원본 경로·컷 후보를 따라 보낸다 — **부팅 이전에서만** 부른다
    (`_carry_outside` 의 ★주). 고치기 전에 한 번 베낀다. 고친 수를 준다."""
    p = EDIT_DIR / "state.json"
    if not p.is_file():
        return 0
    st = json.loads(p.read_text("utf-8"))
    n = 0
    for d in st.get("docs") or []:
        src = d.get("src") if isinstance(d, dict) else None
        if isinstance(src, dict) and src.get("rel"):
            new = fn(str(src["rel"]))
            if new:
                src["rel"] = new
                n += 1
        for layer in (d.get("layers") or []) if isinstance(d, dict) else []:
            gen = ((layer or {}).get("panel") or {}).get("gen") if isinstance(layer, dict) else None
            for tk in (gen or {}).get("takes") or []:
                if isinstance(tk, dict) and tk.get("ws") and tk.get("file"):
                    new = fn(f"{tk['ws']}/{tk['file']}")
                    if new:
                        tk["ws"], _, tk["file"] = new.partition("/")
                        n += 1
    if n:
        b = p.with_name(p.name + ".bak-layout")
        if not b.exists():
            shutil.copy2(p, b)
        tmp = p.with_name(p.name + ".tmp")
        tmp.write_text(json.dumps(st, ensure_ascii=False), "utf-8")
        tmp.replace(p)
    return n


def _records_todo() -> list[tuple[str, int]]:
    """옮길 옛 기록이 남은 워크스페이스와 그 바이트 수. ★싸다 — 파일 크기를 보고 색인만 바이트로 훑는다
    (`Store.records_todo`, 그림 10만 장의 색인도 수십 ms). 그래서 서버가 뜨는 자리에서 **먼저** 센다."""
    todo: list[tuple[str, int]] = []
    for d in sorted(WS_ROOT.iterdir()) if WS_ROOT.is_dir() else []:
        if not d.is_dir() or d.name.startswith("."):
            continue
        try:
            n = store.records_todo(d.name)
        except Exception as e:
            # ★화면에도 알린다 — 로그에만 남기면 그 워크스페이스는 옮겨지지 않은 채 아무 말이 없다
            _RECORDS["failed"].append(d.name)
            say("error", "records", f"{d.name}: 옛 기록을 살피지 못했습니다 ({e!r})")
            continue
        if n:
            todo.append((d.name, n))
    return todo


def _layout_todo() -> list[str]:
    """옛 배치(`output/멀티/…`)가 남은 워크스페이스 (`Store.layout_todo`). ★싸다 — 폴더 두셋을 본다.
    옮길 것이 없는 워크스페이스에는 그 자리에서 새 배치 표식만 세운다."""
    out: list[str] = []
    for d in sorted(WS_ROOT.iterdir()) if WS_ROOT.is_dir() else []:
        if not d.is_dir() or d.name.startswith("."):
            continue
        try:
            if store.layout_todo(d.name):
                out.append(d.name)
        except Exception as e:
            _RECORDS["layoutFailed"].append(d.name)
            say("error", "layout", f"{d.name}: 저장 폴더를 살피지 못했습니다 ({e!r})")
    return out


def _records_phase(todo: list[tuple[str, int]], layout: list[str] | None = None) -> None:
    """옛 기록(곁파일 `records-env.jsonl` · 쪼개기 전 색인 · 열쇠 없는 줄)을 워크스페이스마다
    `records.db` 로 옮기고, 워크스페이스 휴지통을 비우며 비운 그림의 기록을 뺀다.

    ★★**옮길 것이 있을 때만 앱을 막는다** (사용자 결정 2026-09-30). 옮기는 동안 탭을 다른 워크스페이스로
      옮기거나 워크스페이스를 지우면 기록이 엇갈리고, 조수·플러그인도 같은 API 로 들어온다. 그래서 화면만이
      아니라 백엔드가 막는다 (`RecordsGate`). 문을 닫는 것은 부르는 쪽이다 (startup).
      ★옮길 것이 없는데도 막았더니 개발 리로드 때마다 그 틈에 누른 생성이 503 으로 거절됐다 (사용자 제보
        2026-09-30: *"2장 생성했는데 다 씬에 뜨지 않음"*). 휴지통 비우기는 막지 않고 뒤에서 돈다 —
        기록 DB 는 연결을 그때그때 열고 닫으므로 함께 써도 된다.
    ★★**요청을 받기 전이 아니라 받기 시작한 뒤에** 돈다. 화면은 백엔드를 15초만 기다리는데
      (`App.tsx`), 5GB 곁파일은 옮기는 데 49초가 든다 (실측). 백엔드는 곧바로 떠서 상태 확인에 답하고,
      화면은 진행을 보이며 기다린다.
    ★한 워크스페이스가 실패해도 앱은 뜬다 — 옛 파일이 그대로 남아 다음 부팅에 다시 시도한다.
      실패한 이름은 화면이 알린다 (`failed`)."""
    try:
        _RECORDS.update(total=sum(n for _, n in todo), wsTotal=len(todo))

        def tick(n: int) -> None:
            _RECORDS["done"] += n

        for i, (ws, n) in enumerate(todo):
            _RECORDS["ws"] = i + 1
            start, t0 = _RECORDS["done"], time.time()
            try:
                r = store.migrate_records(ws, tick)
                say("info", "records", f"{ws}: 기록 {r['moved']}장을 records.db 로 옮김 · 못 읽은 줄 {r['unread']}"
                    f" · {time.time() - t0:.1f}초")
            # ★`OSError` 만 잡으면 `MemoryError` 같은 것이 이 단계를 통째로 죽인다.
            #   `repr` 로 찍는다 — `MemoryError` 는 `str` 이 비어 「실패 ()」만 남았다 (사용자 제보 2026-09-30)
            except Exception as e:
                _RECORDS["failed"].append(ws)
                say("error", "records", f"{ws}: 기록을 옮기지 못했습니다 ({e!r}) — 다음 실행에서 다시 합니다")
                print(traceback.format_exc(), flush=True)
            _RECORDS["done"] = start + n
        # ★★저장 폴더 이전은 기록 이전 **다음**이다 (사용자 결정 2026-10-01) — 색인을 새 모양으로 고친 뒤에
        #   경로를 바꾼다. 휴지통 비우기보다는 **앞**이다: 비운 그림의 기록을 빼는 `forget` 이 새 경로로 맞아야 한다.
        if layout:
            _RECORDS.update(stage="layout", done=0, total=len(layout), ws=0, wsTotal=len(layout))
            for i, ws in enumerate(layout):
                _RECORDS["ws"] = i + 1
                t0 = time.time()
                try:
                    r = store.migrate_layout(ws)
                    ed = _carry_editor(r["fn"])
                    say("info", "layout", f"{ws}: 저장 폴더를 output/<탭>/ 으로 옮김 · {r['moved']}개 · 이름 바뀜 "
                        f"{r['renamed']} · 색인 {r['rows']}줄 · 편집 캔버스 {ed} · {time.time() - t0:.1f}초")
                except Exception as e:
                    _RECORDS["layoutFailed"].append(ws)
                    say("error", "layout", f"{ws}: 저장 폴더를 옮기지 못했습니다 ({e!r}) — 다음 실행에서 다시 합니다")
                    print(traceback.format_exc(), flush=True)
                _RECORDS["done"] = i + 1
        for b in trash.sweep(WS_ROOT, forget=store.forget):
            print(f"[휴지통 비움] {b}")
        for d in sorted(WS_ROOT.iterdir()) if WS_ROOT.is_dir() else []:
            if not d.is_dir() or d.name.startswith("."):
                continue
            try:
                store.sweep_inputs(d.name)
            except Exception as e:
                say("error", "inputs", f"{d.name}: 안 쓰는 이미지 입력을 빼지 못했습니다 ({e!r})")
        # ★옛 보관이 설정을 잃은 WebP 그림을 원본으로 되돌린다 (`keep.restore_webp`, 2026-11-29).
        #   저장 폴더 이전 **다음**이다 — 출처 표의 열쇠가 새 경로로 옮겨진 뒤에 원본을 찾는다.
        try:
            back = keep.restore_webp(KEEP_DIR, lambda k: store.file_path(*k.split("/", 1)) if "/" in k else None)
            if back:
                say("info", "keep", f"설정이 빠진 보관 그림 {len(back)}장을 원본 WebP 로 되돌림")
        except Exception as e:
            say("error", "keep", f"보관 그림을 되돌리지 못했습니다 ({e!r})")
            print(traceback.format_exc(), flush=True)
    except Exception as e:
        say("error", "records", f"기록 정리가 멈췄습니다 ({e!r})")
        print(traceback.format_exc(), flush=True)
    finally:
        _RECORDS["busy"] = False

app = FastAPI(title="PeroPix Backend", version=APP_VERSION)


@app.middleware("http")
async def _log_errors(request, call_next):
    """터진 것을 **전부 적는다** (사용자 지시 2026-08-27: *"오류 같은 게 생기면 상세 로그를
    남기게 해 놔. 그럼 유저 제보받기 편함"*).

    ★★**무엇을 하다 터졌는지**가 함께 있어야 쓸모가 있다 — 자취만 있으면 어느 창구에서
      난 것인지 되짚어야 한다. 그래서 길과 자취를 한 자리에 적는다.
    ★★**열쇠는 지운다.** 주소 앞머리가 `/k/<이번 실행의 열쇠>` 라, 길을 그대로 적으면
      로그에 열쇠가 남는다. 제보로 오가는 파일이라 더욱 안 된다.
    ★삼키지 않는다 — 적기만 하고 그대로 올려보낸다. 화면이 받던 오류는 그대로 받는다.
    ★400·404 같은 것은 여기 안 걸린다 (예외가 아니라 답이다). 그것까지 적으면 시끄럽다."""
    try:
        return await call_next(request)
    except Exception as e:
        path = request.url.path
        if KEY_PREFIX and path.startswith(KEY_PREFIX):
            path = path[len(KEY_PREFIX):]
        say("error", "api", f"{request.method} {path} → {type(e).__name__}: {e}")
        print(traceback.format_exc(), flush=True)
        raise

#: 이번 실행의 열쇠 — 껍데기가 만들어 넣어 준다 (`src-tauri/src/backend.rs` 의 `backend_key`).
#  ★비어 있으면 문을 안 잠근다: 백엔드를 손으로 띄우는 개발·시험 때가 그렇다.
APP_KEY = os.environ.get("PEROPIX_KEY", "").strip()
#: 잠겼을 때 모든 주소 앞에 붙는 머리. 화면은 `backend_url` 에서 이 값을 통째로 받는다.
KEY_PREFIX = f"/k/{APP_KEY}" if APP_KEY else ""
#: 열쇠 없이 여는 단 하나의 자리 — 플러그인 공통 자산 (`KeyGate` 의 ★★주 참조)
SHARED_OPEN = "/plug/_app/"


class KeyGate:
    """열쇠가 맞는 주소만 안으로 들여보낸다 (2026-08-26, 첫 공개 배포 점검).

    ★★**왜 필요한가.** 이 서버는 `127.0.0.1` 에만 붙지만 **브라우저는 로컬 주소로도
      요청을 보낸다.** 포트가 8770 으로 거의 고정이라, 앱을 켜 둔 채 아무 사이트나 열려
      있으면 그 사이트가 우리 API 를 그대로 부를 수 있었다 (실측 2026-08-26:
      `Origin: https://evil.example` 로 프리플라이트를 던지니 `allow-origin: *` 이 왔다).
      그 API 에는 **임의의 실행 파일을 띄우는 길**(`/api/cli/run` 의 `exe`), 생성(돈),
      워크스페이스 버리기, 폴더 경로 흘리기가 다 들어 있다.
    ★★**왜 헤더가 아니라 주소인가.** `<img src=…>` 와 웹소켓은 헤더를 못 싣는다. 주소
      앞머리로 하면 화면이 만드는 모든 주소가 한 번에 덮인다 (전부 `backend_url` 에 경로를
      이어 붙여 만든다).
    ★★**HTTP 미들웨어가 아니라 ASGI 층**이다 — `@app.middleware("http")` 는 웹소켓을
      안 지나간다. 소켓이야말로 진행 상황·생성 결과가 흐르는 통로라 빠지면 안 된다.
    ★맞히려는 쪽이 얻는 것은 403 뿐이다. 몇 번째 글자가 맞았는지 같은 실마리를 안 준다.
    ★★**열쇠는 둘이다** (사용자 결정 2026-08-31). 화면이 쓰는 것은 **실행마다 바뀌고**,
      바깥 에이전트(MCP)가 쓰는 것은 **고정**이다 — 안 그러면 앱을 켤 때마다 설정을 다시
      붙여 넣어야 해서 아무도 안 쓴다. 고정 열쇠를 파일에 두어도 **웹페이지에 대한 방어는
      그대로다**: 웹페이지는 파일을 못 읽는다. 그 파일을 읽을 수 있는 프로그램이라면
      이미 토큰·워크스페이스를 통째로 읽을 수 있어 열쇠 하나가 더할 위험이 없다.
    ★고정 열쇠는 **쓸 때 처음 만든다** (`mcp_key`) — MCP 를 안 쓰는 사용자에게는 아예 없다.
    """

    def __init__(self, app_, prefix: str, extra=None):
        self.app = app_
        self.prefix = prefix
        #: 더 받아 줄 열쇠를 **그때그때 묻는다** — MCP 열쇠는 나중에 생길 수 있다
        self.extra = extra or (lambda: [])

    def _prefixes(self) -> list[str]:
        return [p for p in [self.prefix, *self.extra()] if p]

    async def __call__(self, scope, receive, send):
        if not self.prefix or scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)

        path = scope.get("path", "")
        # ★★**공통 자산은 열쇠 없이 연다** (사용자 결정 2026-09-12). 플러그인 화면이 `/plug/_app/base.css`
        #   로 적는 것은 누가 봐도 자연스러운 표기인데, 배포본에서는 열쇠 앞머리를 건너뛰어 403 이 되고
        #   **스타일이 통째로 안 실린다** — 개발 중에는 문이 안 잠겨 있어 제작자가 밟기 전에는 모른다.
        #   ★여는 것은 우리가 플러그인에게 주려고 만든 **정적 파일**뿐이다 (base.css·peropix.js·글꼴).
        #     비밀이 없고 저장소에도 공개되어 있으며, `peropix.js` 는 부모 창에 postMessage 를 보낼 뿐
        #     백엔드를 부르지 않는다. 플러그인 자기 파일(`/plug/<id>/…`)과 모든 API 는 그대로 잠긴다 —
        #     열쇠가 막으려던 것(웹페이지가 127.0.0.1 을 두드려 앱을 조작하는 것)은 그대로다.
        if scope["type"] == "http" and path.startswith(SHARED_OPEN):
            return await self.app(scope, receive, send)
        for i, pref in enumerate(self._prefixes()):
            if path == pref or path.startswith(pref + "/"):
                rest = path[len(pref):] or "/"
                # ★★**어느 열쇠로 들어왔는지 남긴다** (사용자 결정 2026-08-31). 화면 열쇠(첫째)는
                #   **이 앱의 조수**이고, 더 받아 준 열쇠는 **바깥 에이전트**(MCP)다. 규칙이
                #   갈리므로 여기서 한 번 표시해 둔다 — 뒤에서는 다시 알아낼 방법이 없다.
                state = {**(scope.get("state") or {}), "outside": i > 0}
                scope = {**scope, "path": rest, "raw_path": rest.encode(), "state": state}
                return await self.app(scope, receive, send)

        if scope["type"] == "websocket":
            # ★받기 전에 닫는다 — 핸드셰이크를 마치면 그때부터 방송이 흘러간다
            return await send({"type": "websocket.close", "code": 1008})
        await send({"type": "http.response.start", "status": 403,
                    "headers": [(b"content-type", b"text/plain; charset=utf-8")]})
        await send({"type": "http.response.body", "body": "PeroPix: 열쇠가 없습니다".encode()})


class RecordsGate:
    """부팅 때 기록을 옮기는 동안(`_records_phase`) **상태 확인 말고는 전부 막는다** (사용자 결정 2026-09-30).

    ★화면만 막으면 조수(바깥 에이전트의 MCP)·플러그인이 같은 API 로 들어와 탭을 옮기거나
      워크스페이스를 지울 수 있다. 그래서 백엔드가 막는다.
    ★ASGI 층이다 — 웹소켓도 막는다 (`KeyGate` 의 ★★주와 같은 이유).
    ★열쇠 문(`KeyGate`) **안쪽**에 선다: 앞머리가 벗겨진 경로를 보고, 열쇠 없는 요청은 여기까지 안 온다.
    ★CORS **안쪽**에 선다: 막은 답에도 CORS 머리가 붙어 화면이 503 을 그대로 읽는다."""

    #: 막는 동안에도 여는 자리 — 화면이 진행을 묻는 곳과, 부팅 중에 터진 것을 적는 곳
    OPEN = ("/api/health", "/api/log")

    def __init__(self, app_):
        self.app = app_

    async def __call__(self, scope, receive, send):
        if (not _RECORDS["busy"] or scope["type"] not in ("http", "websocket")
                or scope.get("path") in self.OPEN):
            return await self.app(scope, receive, send)
        if scope["type"] == "websocket":
            return await send({"type": "websocket.close", "code": 1013})   # 1013 = 잠시 뒤 다시
        await send({"type": "http.response.start", "status": 503,
                    "headers": [(b"content-type", b"application/json; charset=utf-8")]})
        await send({"type": "http.response.body",
                    "body": json.dumps({"detail": "기록과 저장 폴더를 정리하는 중입니다. 잠시 뒤 다시 시도하세요."},
                                       ensure_ascii=False).encode("utf-8")})


# ★먼저 붙인 것이 안쪽이다 — 순서가 `RecordsGate` 머리 주석의 두 ★ 그대로다
app.add_middleware(RecordsGate)
# Tauri 는 tauri://localhost 오리진, 개발 중에는 Vite 가 localhost:1420.
# ★오리진은 열어 두되 **문은 위의 열쇠가 잠근다** — 오리진 목록만으로는 프리플라이트를
#   안 타는 요청이 새고, 열쇠는 웹페이지가 알 길이 없어 원리적으로 막힌다.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(KeyGate, prefix=KEY_PREFIX, extra=lambda: mcp_prefixes())


# ── 설정 ──────────────────────────────────────────────────────────
def load_config() -> dict:
    if CONFIG_PATH.exists():
        try:
            return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def save_config(cfg: dict) -> None:
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")


CONFIG = load_config()

# ★비밀은 **다른 파일**에 산다 (사용자 지시 2026-08-08). 설정 파일은 아무 때나 보여줄 수 있어야
#   하고, 키는 그럴 수 없다. 옛 설정에 섞여 있던 것은 부팅 때 한 번 옮겨 온다.
SECRETS = secretstore.Secrets(DATA_DIR / "secrets.json")
if SECRETS.adopt(CONFIG):
    save_config(CONFIG)
# ★NAI 계정은 **여럿**이다 (사용자 결정 2026-09-02) — 옛 `nai_token` 하나는 첫 계정으로 옮겨진다
ACCOUNTS = accounts_mod.Accounts(SECRETS)


def nai_token(account: str | None = None) -> str:
    """그 계정의 토큰. ★없거나 지워진 계정이면 첫 계정 — 요청을 거절하면 옛 워크스페이스가 통째로 멈춘다."""
    return ACCOUNTS.token_of(account)


def llm_settings(provider: str = "") -> dict:
    """설정(공급자·모델) + 비밀(키). ★합치는 것은 **부를 때뿐**이다.

    ★키도 모델도 **공급자마다 따로** 산다 — 공급자를 바꿨다고 앞서 넣은 키가 날아가면
      쓰기 어렵다 (화면의 초록 점이 공급자별로 켜지는 것도 이것 때문)."""
    llm = CONFIG.get("llm") or {}
    pid = provider or llm_mod.provider_of(llm)
    return {
        "provider": pid,
        "model": (llm.get("models") or {}).get(pid, ""),
        "effort": (llm.get("efforts") or {}).get(pid, ""),
        "key": SECRETS.get(f"llm_key_{pid}"),
        # 로컬 서버 주소 (공급자 `local` 만 쓴다, `llm.local_base`)
        "localUrl": llm.get("localUrl") or "",
    }


def _migrate_llm() -> None:
    """옛 설정 모양(공급자 하나 · 모델 하나 · 키 하나)을 새 모양으로 한 번 옮긴다.

    ★`openai` 는 예전에 **"OpenAI 호환"** 이라는 뜻이었고 기본 주소가 OpenRouter 였다.
      그대로 두면 OpenAI 로 잘못 붙는다 — 주소를 보고 어느 쪽이었는지 가른다."""
    llm = dict(CONFIG.get("llm") or {})
    if not llm or "models" in llm:
        return
    pid = llm.get("provider") or ""
    if pid == "openai":
        pid = "openai" if "api.openai.com" in (llm.get("baseUrl") or "").lower() else "openrouter"
    if pid not in llm_mod.PROVIDERS:
        pid = llm_mod.DEFAULT_PROVIDER
    CONFIG["llm"] = {"provider": pid, "models": {pid: llm["model"]} if llm.get("model") else {}}
    old_key = SECRETS.get("llm_key")
    if old_key:
        SECRETS.set(f"llm_key_{pid}", old_key)
        SECRETS.set("llm_key", "")
    save_config(CONFIG)


_migrate_llm()


# ── 모델 ──────────────────────────────────────────────────────────
class AccountBody(BaseModel):
    """계정 추가·수정. 둘 다 비어도 되는 것은 수정 때 한쪽만 고치기 때문이다."""

    token: str = ""
    name: str = ""


class RestoreBody(BaseModel):
    """「되돌리기」 — 지울 때 받은 `trashed` 를 그대로 되돌려준다 (trash.py 머리 주석).

    ★모든 되살리기 창구가 **같은 모양**을 쓴다. 창구마다 다른 몸통을 만들면 화면 쪽에서
      "이 화면은 뭘 보내야 하지"가 되살아난다."""

    entries: list[dict] = []
    #: 갤러리 전용 — 지울 때 함께 걷어낸 별표·출처를 되살린다 (`keep.restore`)
    starred: list[str] = []
    sources: dict[str, str] = {}
    #: 바이브 캐시 전용 — 걷어낸 캐시 키 (`vibe.restore`)
    keys: list[str] = []


class GenBody(BaseModel):
    #: ★★**중간 그림을 흘려 볼까** (사용자 지시 2026-08-26, 기본 켬). NAI 가 생성 중에
    #   주는 프레임을 그대로 앱에 넘긴다 (`nai.generate_streaming`). 꺼도 결과는 같다 —
    #   **보는 방식**만 달라진다. 화면이 옵션으로 켜고 끈다.
    stream: bool = True
    #: ★★**어느 NAI 계정으로** (사용자 결정 2026-09-02). 워크스페이스가 고른 것을 화면이 싣는다
    #   (`spec.account`). 없거나 지워졌으면 첫 계정이다 (`accounts.resolve`). 큐는 이 값으로 차선을 가른다.
    account: str | None = None
    # 어디에 저장할지
    workspace: str = "새 작업"
    # ★세트 이름 — 저장 경로 한 칸이 된다 (`docs/terms-plan.md` 의 낱말표)
    #   ★기본값은 **빈 문자열**이다. 예전에는 `"싱글"` 이라, 이름을 안 실어 보내면 그 이름의
    #     폴더가 생겼다 — 싱글 갈래는 없어졌다 (`workspace.out_dir` 의 ★★주).
    scene_group: str = ""
    cell: str | None = None
    # ★슬롯 번호(1부터). 파일 이름 앞에 붙어 **탐색기에서 슬롯 순서**를 만든다
    cell_no: int | None = None
    # 탭 이름 — 저장 경로 한 칸이 된다 (`output/<탭>/<세트>/`)
    tab: str | None = None
    # 이 그림이 **어느 그림에서 나왔나** (강화·업스케일·인페인트의 원본 파일).
    # ★**묶는 데 쓰지 않는다.** 결과는 언제나 **각각 별개의 그림**으로 보인다
    #   (사용자 결정 2026-08-13 — v2 의 버전 스택 `1/n` 은 작업할 때 오히려 불편하다).
    #   여기 남기는 것은 출처 기록뿐이다. 화면에서 이 값으로 묶는 코드를 만들지 말 것.
    enhance_of: str | None = None
    # ★강화의 **원본 파일 경로**. 주면 서버가 그 파일을 읽어 베이스 이미지로 쓴다 —
    #   화면이 4.6MB base64 를 실어 보내지 않아도 되고, 배치로 여러 장을 돌릴 수 있다.
    enhance_from: str | None = None
    # ★강화할 그림의 **바이트**(base64) — 파일이 없는 그림(저장하지 않은 그림)일 때 `enhance_from` 대신 싣는다
    #   (사용자 지시 2026-09-30: *"공홈은 저장 안 해도 인핸스·업스케일·i2i 전부 쓸 수 있다"*).
    enhance_b64: str | None = None
    # 1.0 이면 그대로, 1.5 면 그 배로 키워서 (64 배수로 맞춘다)
    enhance_scale: float = 1.0
    # ★타일 인페인트(Focused) — 원본 좌표계의 **크롭 사각형**. 있으면 그 자리만 잘라 보낸다.
    #   자를 그림은 `base_image` 다 — **파일 경로를 받지 않는다** (사용자 지적 2026-08-20:
    #   갤러리·드롭 그림에는 워크스페이스 경로가 없어 기능이 통째로 막혀 있었다).
    inpaint_rect: dict | None = None
    # ★화면이 결과를 묶는 **진짜 키**. 폴더는 사람이 읽을 수 있게 이름을 그대로 쓰지만,
    #   이름은 바뀌므로 이름으로 묶으면 이름을 고치는 순간 결과가 화면에서 사라진다.
    #   (옛 레코드에는 없다 — 클라이언트가 id 우선·이름 폴백으로 읽는다)
    #   ★★이름은 **`scene_group_id`** 다 — 그림이 쌓이는 자리는 **세트**이기 때문이다 (낱말표).
    #     2026-08-24 개명 때 여기만 옛 이름(`tab_id`)으로 남아, 화면이 보내는 `scene_group_id` 를
    #     받을 자리가 없어 **생성이 통째로 죽었다** (`'GenBody' object has no attribute 'scene_group_id'`).
    #     아래 `tab` 은 **탭 이름**이라 다른 것이다 — 둘을 다시 뒤섞지 말 것.
    scene_group_id: str | None = None
    cell_id: str | None = None
    #: ★★**그 그림을 뽑을 때의 화면 구조** — 「새 탭으로 복제」가 이것으로 환경을 되살린다.
    #:  스타일 카드·베이스/네거티브 블록·캐릭터 카드·그 씬의 블록·카드 공통 접두·씬 목적지.
    #:  ★PNG 메타데이터에는 **합쳐진 문자열**만 남아 구조를 못 되살린다. 그래서 여기 남긴다 —
    #:   나중에 그 탭을 고치거나 지워도 복제는 그때 환경 그대로 나온다 (사용자 지시 2026-08-19).
    #:  ★그림 바이트는 안 들어간다 (구조뿐이라 작다). 서버는 **들고만 있고 해석하지 않는다.**
    env: dict | None = None
    # 프롬프트는 블록 에디터가 컴파일해 넣는다
    prompt: str = ""
    negative_prompt: str = ""
    # ★캐릭터 프롬프트 — `{prompt, uc, center:{x,y}, use_coord}`.
    #   ★예전에는 화면이 계산해 놓고 **보내지 않았고**, 여기에 받을 자리도 없어서
    #     `characterPrompts` 가 늘 비어 나갔다. 이 앱의 핵심 기능이 통째로 안 걸려 있었다.
    characters: list[dict] = []
    # ★vibe 강도 정규화 — 공홈 기본 켜짐. 사용자 토글이라 하드코딩하지 않는다
    normalize_reference_strength: bool = True
    model: str = "nai-diffusion-5-full"
    width: int = 832
    height: int = 1216
    steps: int = 28
    cfg: float = 5.0
    sampler: str = "k_euler_ancestral"
    scheduler: str = "karras"
    seed: int = -1
    cfg_rescale: float = 0.0
    uc_preset: str = "Heavy"
    #: 퀄리티 프리셋 id — "standard" / "light"(V5·custom) / "none"
    quality_preset: str = "standard"
    #: ★옛 필드. 백엔드가 큐를 들고 있어 **판올림 전에 담긴 작업**이 이 모양으로 남아
    #:  있을 수 있다. 새 필드가 없을 때만 옮겨 준다.
    quality_tags: bool | None = None
    variety_plus: bool = False
    #: 투명 배경 (V5 전용). 지원 안 하는 모델에서는 `nai.build_payload` 가 무시한다
    transparent_bg: bool = False
    #: 투명 배경의 알파 모드 — True=Straight / False=Premultiplied (공홈 기본값 Straight)
    straight_alpha: bool = True
    furry_mode: bool = False
    # 저장 옵션 (v2 Save Options)
    #: png | webp — ★**둘뿐**이다 (사용자 결정 2026-08-23). WebP 는 무손실로 쓴다
    save_format: str = "png"
    #: ★옛 설정 호환으로 남긴다. 지금 내는 둘은 품질 값을 안 쓴다 (PNG · 무손실 WebP)
    jpg_quality: int = 95
    strip_metadata: bool = False
    #: 끄면 **파일로 안 남기고 미리보기만** 돌려준다 (v2 `auto_save`)
    auto_save: bool = True
    #: 켜면 파일 이름 앞의 씬 번호를 뺀다 (v2 `exclude_slot_number`)
    exclude_slot_number: bool = False
    # ── 이미지 입력 (5단계) ──
    vibe_transfer: list[dict] = []
    precise_references: list[dict] = []
    base_image: str = ""
    base_mode: str = "img2img"
    base_strength: float = 0.7
    # ★인페인트 슬라이더는 별개다 (기본 1) — `nai.GenRequest.base_inpaint_strength` 주석
    base_inpaint_strength: float = 1.0
    base_noise: float = 0.0
    base_mask: str = ""


class VibeCheckBody(BaseModel):
    """이미 구워 둔 인코딩이 있는지 묻는다. `items` 는 `{image, info_extracted}` 목록."""

    model: str = "nai-diffusion-5-full"
    items: list[dict] = []
    #: 탭에서 다시 읽은 그림(`@<id>`)을 찾을 워크스페이스
    workspace: str | None = None


class SpecBody(BaseModel):
    spec: dict


class CardBody(BaseModel):
    card: dict


class CardOrderBody(BaseModel):
    ids: list[str]


class BlockItemBody(BaseModel):
    item: dict


class BlockOrderBody(BaseModel):
    ids: list[str]


class WildcardBody(BaseModel):
    """와일드카드 정의 문서 전문 (`#이름` 절 + 한 줄 한 후보)"""

    content: str


class PinBody(BaseModel):
    """어느 생성물을 고정 썸네일로 굳힐지. 파일이면 **바이트를 올리지 않는다** — 서버가 원본에서 굽는다."""

    workspace: str
    file: str | None = None
    #: ★파일이 없는 그림(저장하지 않은 그림)의 base64 — 그때만 싣는다 (사용자 지시 2026-09-30: 저장하지 않고 되는 기능은 다 켠다)
    data: str | None = None


class ThumbBody(BaseModel):
    """이미 굳힌 고정 썸네일(tid)을 어디에 어떻게 걸지."""

    tid: str
    view: dict | None = None


# ★썸네일 주소는 **내용이 바뀌면 주소도 바뀐다** (tid 는 원본+mtime+크기에서 나온다).
#   그래서 마음 놓고 오래 캐시해도 된다 — "위치는 그대로 두고 그림만 갈아 끼웠더니
#   옛 그림이 계속 보인다"는 실사용 결함(2026-08-02)이 구조적으로 불가능하다.
IMMUTABLE_IMG = {"Cache-Control": "public, max-age=31536000, immutable"}
# ★★파일 관리 주소(`/api/files/img` · `/api/files/thumb`)는 **언제나 다시 묻는다** (디스코드 제보 2026-12-02).
#   검열 · 일괄변환의 「덮어쓰기」가 같은 경로에 새 그림을 쓰는데, 캐시 헤더가 없으면 웹뷰가 Last-Modified 로
#   신선도를 짐작한다 (며칠 된 그림이면 몇 시간). 그동안 덮어쓰기 전 그림이 그대로 나왔다.
REVALIDATE_IMG = {"Cache-Control": "no-cache"}


# ── 기본 ──────────────────────────────────────────────────────────
class LogLine(BaseModel):
    line: str
    #: `error` · `warn` · `info` — 앞에 붙는 딱지일 뿐, 거르지는 않는다
    level: str = "info"


@app.post("/api/log")
async def log_line(b: LogLine):
    """화면에서 일어난 일을 로그에 적는 자리 (2026-08-27).

    ★왜 백엔드로 보내나 — 배포판에는 개발자 도구가 없어 `console` 이 아무 데도 안 남는다.
      쓰는 사람이 오류를 겪어도 우리에게 보낼 것이 없었다.
    ★★**파일을 직접 안 쓴다.** 찍기만 하면 껍데기가 그것을 `logs/peropix.log` 로 흘린다
      (`src-tauri/src/backend.rs` 의 `open_log`). 로그 자리를 아는 곳이 둘이면 어긋난다.
    ★실패해도 앱은 그대로 간다 — 화면 쪽에서 삼킨다."""
    say(b.level, "ui", b.line[:2000])
    return {"ok": True}


@app.get("/api/health")
async def health():
    # ★버전·요청 창구도 여기서 준다 — 화면에 박아 두면 두 곳이 어긋난다 (감사 C5).
    return {"ok": True, "version": APP_VERSION, "hasToken": bool(nai_token()),
            "support": CONFIG.get("support_url") or agent_mod.SUPPORT_URL,
            # ★★**내가 서 있는 자리**를 알려 준다 (사용자 지시 2026-08-26, 포터블 준비).
            #   포터블은 여러 벌을 다른 폴더에 두고 함께 쓰므로, 화면이 «지금 붙은 백엔드가
            #   내 것인가»를 물을 수 있어야 한다 — 아니면 창은 이쪽인데 데이터는 저쪽이
            #   되고, 그게 조용히 일어난다 (실측 2026-08-08 의 포트 다툼).
            "root": str(APP_DIR), "port": CURRENT_PORT,
            "hasLlm": bool(llm_settings().get("key")),
            # ★부팅 때 기록을 옮기는 중이면 화면은 이것을 보며 기다린다 (`_records_phase`)
            "records": {**_RECORDS, "failed": list(_RECORDS["failed"]),
                        "layoutFailed": list(_RECORDS["layoutFailed"])}}


# ── 자동 업데이트 ──────────────────────────────────────────────────
# ★★**받아 두는 것까지가 여기 일이다** (`backend/update.py` 머리 주석). 돌고 있는 exe 는
#   덮어쓸 수 없어서, 실제 교체와 재시작은 껍데기(Rust)가 백엔드를 내리고 나서 한다.
@app.get("/api/update/check")
async def update_check():
    """새 판이 있나. ★조용히 실패한다 — 부팅 때 한 번 도는 것이라 시끄러우면 안 된다."""
    return await update_mod.check(APP_VERSION)


#: 지금 받고 있는 일. ★**하나뿐이다** — 취소가 무엇을 끊을지 알아야 하고, 둘이 겹치면
#  나중 것이 앞의 것이 받아 둔 `.update/` 를 지우고 시작한다 (`update.stage` 첫 줄).
_UPDATE_TASK: asyncio.Task | None = None


@app.post("/api/update/stage")
async def update_stage():
    """새 판을 받아 `.update/new/` 에 쌓아 둔다. ★앱 파일은 아직 안 건드린다.

    ★★**따로 떼어 돌린다** (사용자 지적 2026-08-26: *"취소 버튼이 없음. 무조건 끝까지
      받아야함"*). 예전에는 요청 안에서 그대로 기다렸는데, 그러면 **끊을 손잡이가 없다.**
      일감으로 만들어 두면 `/api/update/cancel` 이 그것을 끊는다.
    ★답은 예전과 같다 — 끝까지 기다렸다가 결과를 돌려준다. 화면은 소켓으로 진행을 본다."""
    global _UPDATE_TASK
    if _UPDATE_TASK and not _UPDATE_TASK.done():
        return {"ok": False, "error": "이미 받는 중입니다"}

    async def prog(done: int, total: int) -> None:
        await Q.broadcast({"type": "update_progress", "done": done, "total": total})

    async def unpack() -> None:
        """다 받았고 이제 푼다 — ★화면의 「받는 중」이 「설치 중」으로 넘어가는 지점이다."""
        await Q.broadcast({"type": "update_unpack"})

    _UPDATE_TASK = asyncio.create_task(update_mod.stage(APP_DIR, APP_VERSION, prog, unpack))
    try:
        got = await _UPDATE_TASK
    except asyncio.CancelledError:
        # ★받다 만 것을 치운다 — 다음에 받을 때 `.update/` 가 어중간하면 안 된다
        update_mod.clear(APP_DIR)
        got = {"ok": False, "cancelled": True, "error": "취소했습니다"}
    except Exception as e:
        # ★★**끝났다는 소식은 무슨 일이 있어도 나간다** (2026-08-27). 예전에는 취소만 받아서,
        #   푸는 중에 무엇이 깨지면 예외가 그대로 올라가고 **아래 방송을 건너뛰었다** —
        #   화면은 「받는 중」에서 영영 멈춘다. 실패도 소식이다.
        traceback.print_exc()
        update_mod.clear(APP_DIR)
        got = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    finally:
        _UPDATE_TASK = None
    await Q.broadcast({"type": "update_staged", **got})
    return got


@app.post("/api/update/cancel")
async def update_cancel():
    """받는 중인 것을 끊는다 (사용자 지적 2026-08-26).

    ★끊긴 뒤의 치우기는 **받던 쪽**이 한다 (`update_stage` 의 `except`) — 치우는 자리가
      둘이면 서로 남의 파일을 지운다."""
    if _UPDATE_TASK and not _UPDATE_TASK.done():
        _UPDATE_TASK.cancel()
        return {"ok": True}
    return {"ok": False, "error": "받는 중인 것이 없습니다"}


async def _check_nai_token(token: str) -> str:
    """토큰을 **검사한다** (backend.py:4470-4500 이식). 돌려주는 것은 경고 문구다.

    형태를 먼저 보고, 그 다음 NAI 에 물어본다 — ★**401 일 때만 막는다.** 그 밖의 응답·타임아웃·
    네트워크 오류는 토큰이 틀렸다는 증거가 아니라서, 저장하고 경고만 남긴다
    (NAI 쪽 일시적 400 으로 멀쩡한 토큰이 등록조차 안 되던 문제)."""
    if any(c.isspace() for c in token):
        raise HTTPException(400, "토큰에 공백이 섞여 있습니다. 공백 없이 토큰만 붙여 넣으세요.")
    try:
        token.encode("ascii")
    except UnicodeEncodeError:
        raise HTTPException(400, "토큰에 쓸 수 없는 문자가 있습니다. 다시 복사해 주세요.")
    if not token.startswith("pst-"):
        raise HTTPException(400, "Persistent API Token 이 아닙니다. pst- 로 시작하는 값을 넣어 주세요.")

    import httpx

    try:
        async with httpx.AsyncClient(timeout=15) as client:
            r = await client.get(
                "https://image.novelai.net/user/subscription",
                headers={"Authorization": f"Bearer {token}"},
            )
        if r.status_code == 401:
            raise HTTPException(400, "토큰이 만료됐거나 유효하지 않습니다. 새로 발급해 주세요.")
        if r.status_code != 200:
            return f"저장했지만 NAI 확인은 못 했습니다 (응답 {r.status_code}). 생성이 되면 문제없습니다."
    except HTTPException:
        raise
    except Exception as e:
        return f"저장했지만 NAI 확인은 못 했습니다 ({type(e).__name__}). 인터넷 연결을 확인해 주세요."
    return ""


# ── NAI 계정 (여럿) ────────────────────────────────────────────────
# ★옛 `/api/token`(토큰 하나) 은 걷었다 (2026-09-02). 창구는 계정 목록 하나다 — 토큰 값은 어느 응답에도 안 실린다.
@app.get("/api/accounts")
async def list_accounts():
    return {"items": ACCOUNTS.public(), "default": ACCOUNTS.default_id()}


@app.post("/api/accounts")
async def add_account(body: AccountBody):
    """계정 추가. ★이름을 안 주면 자동 번호(「API n」)다 — 사용자가 나중에 고친다 (사용자 결정 2026-09-02)."""
    token = (body.token or "").strip()
    if not token:
        raise HTTPException(400, "토큰을 넣어 주세요.")
    warning = await _check_nai_token(token)
    acc = ACCOUNTS.add(token, body.name)
    return {"ok": True, **acc, "warning": warning, "hasToken": bool(nai_token())}


@app.put("/api/accounts/{account_id}")
async def update_account(account_id: str, body: AccountBody):
    """이름 바꾸기·토큰 갈아 끼우기 — 준 것만 고친다. id 는 그대로라 워크스페이스의 선택이 안 끊긴다."""
    token = (body.token or "").strip()
    warning = await _check_nai_token(token) if token else ""
    acc = ACCOUNTS.update(account_id, token=token or None, name=body.name or None)
    if not acc:
        raise HTTPException(404, "그 계정이 없습니다.")
    # ★개명이면 도는 차선의 이름도 따라간다 — 큐 표시가 옛 이름으로 남지 않게
    if account_id in Q.lanes:
        Q.lanes[account_id].name = acc["name"]
    return {"ok": True, **acc, "warning": warning}


@app.delete("/api/accounts/{account_id}")
async def delete_account(account_id: str):
    """★★**그 계정의 차선을 먼저 끊는다** (점검 2026-09-02). 토큰은 잡이 아니라 서버가 그때그때 계정에서 꺼내므로,
    안 끊으면 남은 장이 **첫 계정의 토큰으로** 조용히 나간다 — 남의 Anlas 로 만드는 셈이다. 이미 NAI 로
    나간 한 장은 못 끊으니 그것만 온다 (`cancel_queue` 와 같은 규칙)."""
    if not ACCOUNTS.remove(account_id):
        raise HTTPException(404, "그 계정이 없습니다.")
    jobs, images, running = await _cancel_lanes(account_id)
    return {"ok": True, "hasToken": bool(nai_token()), "cleared_jobs": jobs, "cleared_images": images, "running": running}


# ── 에이전트 다리 (바깥에서 앱 도구를 부른다) ─────────────────────
class AgentCall(BaseModel):
    name: str
    input: dict = {}


# ── MCP (바깥 에이전트가 앱을 몬다) ──────────────────────────────
#: 고정 열쇠가 사는 자리 — 비밀 파일이다 (`secrets.json`, 신고용 `config.json` 과 가른다)
MCP_SECRET = "mcp_key"


def mcp_prefixes() -> list[str]:
    """KeyGate 가 **더 받아 줄** 앞머리. ★없으면 빈 목록 — 만들지 않는다.
    문을 안 잠근 개발 모드(`KEY_PREFIX` 가 빈 문자열)에서는 애초에 KeyGate 가 지나간다."""
    k = SECRETS.get(MCP_SECRET)
    return [f"/k/{k}"] if k else []


#: 지금 실행의 주소가 적히는 자리 — MCP 서버가 이걸 읽는다
MCP_ENDPOINT = DATA_DIR / "mcp-endpoint.json"


def write_mcp_endpoint() -> None:
    """**포트는 켤 때마다 바뀔 수 있다** — 8770 이 차 있으면 빈 번호로 밀린다 (실측: 설치본이
    8770 을 쥐고 있어 개발판이 51676 으로 떴다). 그래서 바깥 도구의 설정에 포트를 적어 두면
    다음 실행에서 안 붙는다.

    ★그래서 **주소를 파일에 적고** MCP 서버가 그것을 읽는다. 파일 자리는 안 바뀌므로 사용자가
      한 번 붙여 넣은 설정은 계속 맞는다 — 켤 때마다 이 파일만 새로 쓰인다.
    ★열쇠가 없으면 안 쓴다 — MCP 를 안 쓰는 사용자에게 파일을 만들지 않는다."""
    # ★★**판정이 앱을 띄울 때는 쓰지 않는다** (실측 2026-08-31). 테스트가 FastAPI 앱을
    #   세우면 startup 이 그대로 돌아, **돌고 있는 앱의 주소 파일을 8770 으로 덮었다**
    #   (모듈 기본값). 그때부터 바깥 에이전트는 엉뚱한 곳에 붙는다.
    #   ★표식은 `main()` 이 넣는다 — 리로드 워커도 환경을 물려받으므로 함께 지난다.
    if not os.environ.get("PEROPIX_SERVING"):
        return
    k = SECRETS.get(MCP_SECRET)
    if not k:
        return
    try:
        # ★★**문이 안 잠겨 있으면 열쇠를 적지 않는다** (실측 2026-08-31). 개발 모드에서는
        #   껍데기가 열쇠를 안 만들어 `KEY_PREFIX` 가 비고, KeyGate 가 통째로 지나간다 —
        #   그런데 주소에 `/k/…` 를 붙이면 **그런 라우트가 없어 404** 가 온다. 실제로 밟았다.
        MCP_ENDPOINT.write_text(
            json.dumps({"port": CURRENT_PORT, "key": k if KEY_PREFIX else ""}, ensure_ascii=False),
            encoding="utf-8")
    except OSError as e:
        say("error", "mcp", f"주소 파일을 못 썼습니다: {e}")


def mcp_key() -> str:
    """MCP 용 고정 열쇠 — **처음 물을 때 만든다.**

    ★화면 열쇠(`APP_KEY`)와 달리 실행마다 바뀌지 않는다. 바깥 에이전트의 설정 파일에
      한 번 적어 두고 계속 쓰는 것이라, 켤 때마다 바뀌면 쓸 수가 없다."""
    k = SECRETS.get(MCP_SECRET)
    if not k:
        k = uuid.uuid4().hex + uuid.uuid4().hex[:16]
        SECRETS.set(MCP_SECRET, k)
        write_mcp_endpoint()   # ★막 만들었으니 지금 주소도 함께 남긴다
    return k


@app.get("/api/mcp/config")
async def mcp_config():
    """붙여 넣을 수 있는 **완성된 MCP 설정**을 준다 (사용자 결정 2026-08-31).

    ★경로를 화면이 짐작하지 않는다 — 파이썬도 스크립트도 **지금 이 프로세스가 아는 것**이
      정확하다 (배포판은 동봉 파이썬, 저장소는 PATH 의 파이썬).
    ★열쇠는 여기서 처음 만들어진다 — 이 창구를 안 부르면 열쇠도 없다."""
    # ★★경로는 **슬래시로** 적는다 (사용자 지적 2026-08-31: *"`\\` 가 두 번 적힌다"*).
    #   JSON 은 역슬래시를 두 번 써야 하나가 되는데, 읽는 사람도 옮기는 에이전트도 헷갈린다.
    #   윈도우는 슬래시 경로로도 프로세스를 띄운다 (실측: 파워셸·Node 둘 다 정상).
    script = (Path(__file__).resolve().parent / "mcp_stdio.py").as_posix()
    exe = Path(sys.executable).as_posix()
    # ★★**주소를 싣지 않는다** — 포트가 실행마다 바뀔 수 있어 적어 두면 다음에 안 붙는다.
    #   MCP 서버가 앱이 남긴 주소 파일을 읽는다 (`write_mcp_endpoint`). 그래서 설정에 남는 것은
    #   **안 바뀌는 것**(경로)뿐이고, 한 번 붙여 넣으면 계속 맞는다.
    #   ★열쇠는 여기서 만들어진다 — 만들면서 지금 주소도 파일에 남는다.
    mcp_key()
    server = {"type": "stdio", "command": exe, "args": [script]}
    # ★★**등록 명령어를 짓지 않는다** (사용자 지시 2026-08-31). 도구마다 방법이 다르고
    #   (클로드 코드·코덱스·데스크톱…) 셸마다 따옴표 규칙도 달라서, 맞히려 들면 한 도구에만
    #   맞고 나머지는 깨진다 — 실제로 `claude mcp add-json` 한 줄을 만들어 봤더니 윈도우
    #   파워셸이 JSON 안의 겹따옴표를 뭉개 `Invalid configuration` 이 났다.
    #   대신 **설정만** 주고, 「이 양식대로 연동해 줘」라는 말을 화면이 앞에 붙여 사용자가
    #   쓰는 에이전트에게 건넨다. 등록 방법은 그 에이전트가 제 도구에 맞게 고른다.
    # ★★**요청문은 언제나 영어다** (사용자 지시 2026-08-31). 이 글을 읽는 것은 사람이 아니라
    #   **에이전트**라 앱의 표시 언어를 따라갈 이유가 없다 — 도구 설정에서 가장 널리 통하는
    #   말이 영어다. 그래서 i18n 이 아니라 **여기**서 만든다 (화면 문구와 성격이 다르다).
    conf = json.dumps({"mcpServers": {"peropix": server}}, ensure_ascii=False, indent=2)
    ask = ("Please register the MCP server below, using whatever setup method your tool supports "
           "(config file or CLI). It connects to PeroPix, a desktop app that must be running.")
    return {"name": "peropix", "server": server, "json": conf, "ask": ask,
            "text": f"{ask}\n\n{conf}"}


@app.get("/api/agent/system")
async def agent_system(lang: str = ""):
    """★두 경로(BYOK·CLI)가 **같은 지침**을 쓴다 — 두 벌로 두면 곧 어긋난다.

    ★`lang` 은 앱의 표시 언어다 — 답도 그 언어로 나와야 한다 (사용자 지시 2026-08-12).
      안 주면 사용자 말을 따라간다."""
    return {"system": agent_mod.system_prompt(CONFIG.get("support_url", ""), GUIDE.block(), lang)}


class WsNowBody(BaseModel):
    name: str = ""


@app.post("/api/agent/workspace")
async def set_agent_workspace(body: WsNowBody):
    """앱이 **지금 연 워크스페이스**를 알려 준다 — 파일 도구의 기준이 된다.

    ★없으면 도구가 오류로 세운다(코드가 대신 고르지 않는다). 바깥(MCP)에서 부를 때는
    도구 인자로 지정하면 된다."""
    app_cmd.workspace = (body.name or "").strip()
    return {"ok": True, "workspace": app_cmd.workspace}


def _outside(request: Request) -> bool:
    """바깥 에이전트(MCP)에서 온 요청인가.
    ★표식이 먼저다. 개발 모드에서는 문을 안 잠가 열쇠로 못 가른다 (`mcp_stdio` 의 ★★주).
      잠긴 배포판에서는 둘 다 맞는다: MCP 열쇠로 들어오고 표식도 달고 온다."""
    return (request.headers.get("x-peropix-outside") == "1"
            or bool((request.scope.get("state") or {}).get("outside")))


@app.get("/api/agent/tools")
async def agent_tools(request: Request):
    """★**언제나 같은 목록**이다. 화면이 붙어 있든 말든 상관없다 —
    앞선 구조는 화면이 올려 준 것에 기대서, 화면이 안 붙으면 도구가 0개가 됐다.
    ★바깥 에이전트에만 보이는 도구가 있다 (`agent.OUTSIDE_ONLY`)."""
    return {"tools": tools.specs(outside=_outside(request)), "ready": True}


@app.post("/api/agent/call")
async def agent_call(body: AgentCall, request: Request):
    """★★**바깥 에이전트는 앱의 대화에 관여하지 않는다** (사용자 결정 2026-08-31).

    MCP 로 붙은 도구는 **그쪽 클라이언트가 이미 묻는다** — 클로드 코드·코덱스 모두 도구를
    부르기 전에 사용자에게 확인한다. 우리가 또 물으면 두 번 묻는 셈이고, 그 창을 안 보고
    있으면 카드가 600초를 붙들기만 한다. 기록도 그쪽 앱에 남으므로 여기 남길 이유가 없다.
    ★**앱 안의 조수는 그대로 묻는다.** 그쪽은 우리가 `--allowedTools mcp__peropix__*` 로
      클라이언트 승인을 꺼 두므로(`cliagent.argv`), 우리 카드가 유일한 방어선이다."""
    return await tools.call(body.name, body.input, outside=_outside(request))


# ── 로컬 에이전트 CLI ─────────────────────────────────────────────
class CliRun(BaseModel):
    prompt: str
    system: str = ""
    exe: str = ""
    #: 어느 CLI 인가 (`cliagent.KNOWN` 의 id). ★비면 실행 파일 이름으로 짐작한다
    agent: str = ""
    #: 어느 대화인가 (화면의 대화 id) — ★세션을 고르는 열쇠다
    chat: str = ""
    # ★저쪽이 들고 있는 대화 id — 있으면 이어 붙인다 (없으면 새 대화)
    resume: str = ""
    #: 비우면 CLI 기본값. 별칭('sonnet'·'opus')도 전체 이름도 받는다
    model: str = ""
    #: 추론 강도 — 비우면 CLI 기본값
    effort: str = ""
    #: ★앱 밖 도구(파일·셸·웹) 허용 — 설정 「앱 밖 도구 허용」 (사용자 결정 2026-09-07, 기본 켬)
    open: bool = True


@app.get("/api/cli/detect")
async def cli_detect():
    """PATH + 툴체인 폴더 스캔. **공짜다** — 켤 때마다 불러도 된다.
    ★클로드 코드는 처음 한 번 모델 목록을 저쪽에 묻는다(2~3초, 모델은 안 부른다 — `cliagent.claude_models`).
      그 사이 다른 요청이 막히지 않게 스레드에서 돈다."""
    items = await asyncio.to_thread(cliagent.detect)
    return {"items": items, "busy": bool(_sess and _sess.busy)}


@app.get("/api/cli/session/{sid}")
async def cli_session(sid: str, agent: str = "claude-code"):
    """그 대화를 저쪽이 아직 갖고 있나 — **열 때 미리** 물어 안내하려고 있다.
    ★사용자가 말을 걸어 실패를 겪고 나서 알게 되지 않도록 (사용자 지시 2026-08-12).
    ★두는 자리가 CLI 마다 다르다 — 어느 쪽 번호인지 함께 받는다."""
    return {"exists": cliagent.session_exists(sid, agent)}


#: 지금 살아 있는 조수 한 명 (`agentsession` 머리 주석 — 한 번에 하나다)
_sess: agentsession.Session | None = None


async def _session_for(agent: str, exe: str, backend: str, chat: str,
                       resume: str) -> agentsession.Session:
    """지금 세션을 그대로 쓰거나, 다른 대화·다른 CLI 면 갈아 세운다.

    ★★고르는 열쇠는 **대화 id** 다. 예전에 "이어붙임 번호가 비었으면 아무거나 쓴다"로
      뒀더니, 「새 대화」를 눌러도 (번호가 비어 있으니) 앞 대화의 세션을 그대로 물려받아
      **옛 이야기가 이어졌다.** 번호는 앱을 껐다 켠 뒤 저쪽 대화를 되찾는 데만 쓴다."""
    global _sess
    ok = (
        _sess is not None
        and _sess.kind == agent
        and _sess.exe == exe
        and _sess.chat == chat
    )
    if ok:
        assert _sess is not None
        return _sess
    if _sess is not None:
        # ★★돌던 세션을 닫으면 화면이 「일하는 중」에 갇힌다 — 끝을 알리고 닫는다
        if _sess.busy:
            await Q.broadcast(Q.add_cli_event(_sess.kind, {"type": "turn_end", "code": 0}))
        await _sess.close()

    async def emit(ev: dict):
        # ★화면으로 그대로 흘린다 — 도구 줄·글자를 그리는 것은 화면 몫이다.
        #   ★어느 CLI 인지 함께 실어야 화면이 어느 모양으로 읽을지 안다 (모양이 서로 다르다).
        #   ★★번호를 붙여 **남기고** 내보낸다. 소켓이 잠깐 끊겨도 되받을 수 있어야 한다
        #     (`genqueue` 머리 주석 — 안 그러면 「일하는 중…」에서 영원히 멈춘다).
        # ★그림 데이터는 떼고 보낸다 — 화면은 도구 결과의 글만 쓴다 (`agentsession.drop_images`)
        await Q.broadcast(Q.add_cli_event(agent, agentsession.drop_images(ev)))

    # ★워크스페이스가 아니라 **앱 안의 빈 폴더**(`data/agent/`)에서 돌린다
    _sess = agentsession.make(agent, exe, cliagent.work_dir(DATA_DIR), backend, emit)
    _sess.chat = chat
    _sess.session_id = resume
    return _sess


@app.post("/api/cli/run")
async def cli_run(body: CliRun, port: int = 0):
    """말을 건다 — **놀고 있으면 새 턴, 도는 중이면 그 턴에 끼워 넣는다.**

    ★예전에는 도는 중이면 409 로 돌려보냈다. 이제는 창구가 하나다 (사용자 지시 2026-08-15)."""
    exe = body.exe or (cliagent.find(["claude"]) or "")
    if not exe:
        raise HTTPException(400, "CLI 를 못 찾았습니다. 설치하고 다시 스캔해 주세요.")
    agent = body.agent or cliagent.agent_of(exe)
    # ★열쇠 앞머리를 함께 넘긴다 — 조수의 MCP 창구도 같은 문으로 들어온다
    #   (`backend/mcp_stdio.py` 의 `PEROPIX_BACKEND`). 안 붙이면 조수가 403 만 받는다.
    backend = f"http://127.0.0.1:{port or CURRENT_PORT}{KEY_PREFIX}"
    system = body.system or agent_mod.system_prompt(CONFIG.get("support_url", ""), GUIDE.block())
    s = await _session_for(agent, exe, backend, body.chat, body.resume)
    s.model, s.effort, s.open = body.model, body.effort, body.open

    # 도는 중이면 끼워 넣어 본다 — 되면 새 턴을 열지 않는다
    if s.busy:
        try:
            if await s.steer(body.prompt):
                return {"ok": True, "mode": "steer", "agent": agent, "session": s.session_id}
        except Exception as e:
            traceback.print_exc()
            raise HTTPException(500, f"{type(e).__name__}: {e}") from e
        # 못 끼워 넣는 CLI — 부른 쪽이 줄을 세운다
        return {"ok": True, "mode": "busy", "agent": agent, "session": s.session_id}

    # ★이 턴의 번호 — 끊겼다 붙은 화면이 "내가 시킨 그 턴"의 놓친 줄만 되받게 한다
    run_id = str(uuid.uuid4())[:8]
    Q.start_cli_run(run_id)

    async def go():
        try:
            await s.start_turn(body.prompt, system)
        except Exception as e:
            # ★**종류를 반드시 붙인다** — `str(e)` 가 빈 예외가 있다 (실측 2026-08-12:
            #   리로드 모드의 `NotImplementedError`). 그때 화면에는 까닭 없이 「코드 -1」만
            #   남아서, 고칠 실마리가 하나도 없었다. 로그에도 통째로 남긴다.
            traceback.print_exc()
            why = str(e).strip()
            s.busy = False
            await Q.broadcast(Q.add_cli_event(agent, {
                "type": "error",
                "text": f"{type(e).__name__}: {why}" if why else type(e).__name__,
            }))
            await Q.broadcast(Q.add_cli_event(agent, {"type": "turn_end", "code": -1}))

    asyncio.create_task(go())
    return {"ok": True, "mode": "start", "exe": exe, "agent": agent, "run": run_id}


@app.post("/api/cli/stop")
async def cli_stop():
    """★**그 턴만 멈춘다** — 대화는 살아 있다 (사용자 지시 2026-08-15).
    예전에는 프로세스를 죽여서 이어 붙일 자리까지 함께 날아갔다.

    ★**돌던 게 있었는지 돌려준다.** 없으면 `turn_end` 도 안 오는데, 화면이 그것을 기다리며
      「일하는 중」에 갇힌다 (화면과 서버가 어긋난 경우)."""
    running = _sess is not None and _sess.busy
    if running:
        assert _sess is not None
        await _sess.interrupt()
    return {"ok": True, "stopped": running}


# ── LLM (BYOK) ────────────────────────────────────────────────────
# ★키는 여기서만 산다. 설정 조회는 `hasKey` 만 돌려주고 키 자체는 절대 안 나간다.
class LlmConfigBody(BaseModel):
    provider: str = ""
    model: str = ""
    #: 추론 강도. `None` 이면 그대로 두고, 빈 문자열이면 **끈다**(모델 기본값)
    effort: str | None = None
    # 빈 문자열이면 **그대로 둔다** (설정 화면이 키를 다시 안 보내도 지워지지 않게)
    key: str | None = None
    #: 로컬 서버 주소. `None` 이면 그대로, 빈 문자열이면 기본값으로 되돌린다
    localUrl: str | None = None


class LlmChatBody(BaseModel):
    system: str = ""
    messages: list[dict]
    tools: list[dict] | None = None
    #: ★기본은 **안 보냄**이다 (llm.chat 주석). 상한을 걸면 thinking 모델이 추론에
    #  다 쓰고 본문이 0자로 잘린다 — 실측으로 밟았다.
    maxTokens: int | None = None


def _llm_view() -> dict:
    v = llm_mod.config_view(
        {"llm": CONFIG.get("llm") or {}}, lambda pid: SECRETS.has(f"llm_key_{pid}")
    )
    # ★요청 창구 주소는 **한 곳뿐**이다 (`agent.SUPPORT_URL`, `config.json` 의 `support_url` 로
    #   바꾼다). 화면에 따로 박으면 주소가 바뀔 때 두 곳을 고쳐야 한다.
    v["support"] = CONFIG.get("support_url") or agent_mod.SUPPORT_URL
    return v


# ── 사용자 지침 ────────────────────────────────────────────────────
# ★AI 도 사람도 **같은 문서**를 통째로 읽고 쓴다 (guide.py 머리 주석).
class GuideBody(BaseModel):
    text: str


@app.get("/api/guide")
async def guide_get():
    return {"text": GUIDE.read(), "max": guide_mod.MAX_CHARS}


@app.put("/api/guide")
async def guide_put(body: GuideBody):
    r = GUIDE.write(body.text)
    if r.get("error"):
        raise HTTPException(400, r["error"])
    return r


@app.get("/api/llm/config")
async def llm_config():
    return _llm_view()


@app.post("/api/llm/config")
async def set_llm_config(body: LlmConfigBody):
    cur = dict(CONFIG.get("llm") or {})
    cur.pop("key", None)  # ★설정 파일에는 키가 **없다** - 비밀 파일로 간다
    pid = body.provider or llm_mod.provider_of(cur)
    # ★닫아 둔 공급자(`local`, `llm.LOCAL_READY`)도 여기서 막힌다
    if not llm_mod.exposed(pid):
        raise HTTPException(400, f"모르는 공급자: {pid}")
    cur["provider"] = pid
    models = dict(cur.get("models") or {})
    if body.model.strip():
        models[pid] = body.model.strip()
    cur["models"] = models
    if body.effort is not None:
        efforts = dict(cur.get("efforts") or {})
        efforts[pid] = body.effort.strip()
        cur["efforts"] = efforts
    if body.localUrl is not None:
        cur["localUrl"] = body.localUrl.strip()
    CONFIG["llm"] = cur
    save_config(CONFIG)
    if body.key is not None and body.key.strip():
        SECRETS.set(f"llm_key_{pid}", body.key)
    if body.key == "":
        SECRETS.set(f"llm_key_{pid}", "")  # 빈 문자열을 **명시적으로** 보내면 지운다
    return _llm_view()


@app.get("/api/llm/models")
async def llm_models(provider: str = ""):
    """★공급자에게 물어본 목록. 코드에 박아 두지 않는다 — 목록은 썩는다.

    ★오픈라우터는 **추천 목록만** 준다 (사용자 결정 2026-08-08) — 명세를 아는 모델만 고르게 한다."""
    return await llm_mod.models(llm_settings(provider))


@app.post("/api/llm/verify")
async def verify_llm(provider: str = ""):
    """★키가 실제로 도는지 눌러서 확인한다 (사용자가 누를 때만 — 공짜가 아니다)."""
    return await llm_mod.verify(llm_settings(provider))


class ChatBody(BaseModel):
    wire: list
    title: str = ""
    session: str = ""
    #: 어디서 시작했는지 — 목록 라벨용. 첫 저장 때만 박힌다 (chats.py)
    workspace: str = ""


@app.get("/api/chats")
async def list_chats():
    return {"items": chats.list()}


@app.get("/api/chats/{cid}")
async def get_chat(cid: str):
    d = chats.get(cid)
    if d is None:
        raise HTTPException(404, "그런 대화가 없습니다.")
    return d


@app.put("/api/chats/{cid}")
async def put_chat(cid: str, body: ChatBody):
    try:
        return chats.put(cid, body.wire, body.title, body.session, body.workspace)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.delete("/api/chats/{cid}")
async def delete_chat(cid: str):
    """★휴지통을 거친다 — `trashed` 를 화면이 들고 있다가 「되돌리기」로 넘긴다 (D7)."""
    try:
        r = chats.delete(cid)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True, **r}


@app.post("/api/chats/restore")
async def restore_chat(body: RestoreBody):
    return chats.restore(body.entries)


@app.post("/api/llm/chat")
async def llm_chat(body: LlmChatBody):
    return await llm_mod.chat(
        llm_settings(), body.system, body.messages, body.tools, body.maxTokens
    )


@app.get("/api/subscription")
async def subscription(account: str | None = None):
    """★계정별이다 (`?account=`) — 잔액·Opus 잔량은 계정마다 다르다. 없으면 첫 계정."""
    import httpx

    token = nai_token(account)
    if not token:
        raise HTTPException(400, "NAI 토큰이 설정되지 않았습니다.")
    async with httpx.AsyncClient(timeout=20) as client:
        r = await client.get(
            "https://image.novelai.net/user/subscription",
            headers={"Authorization": f"Bearer {token}"},
        )
    if r.status_code != 200:
        raise HTTPException(r.status_code, r.text[:300])
    d = r.json()
    ts = d.get("trainingStepsLeft", {})
    # ★★Opus 무료 생성 **잔량** (2026-08-21 신설). V5 부터 Opus 무료가 유한해졌다 —
    #   바닥나면(`isNegative`) 무료가 꺼지고 정상 과금된다.
    #     percent               남은 비율 0~100
    #     timeUntilNextPercent  1% 회복까지 남은 **초**
    #     isNegative            빚진 상태 (다 쓰고 더 쓴 만큼)
    #   ★그대로 넘긴다 — 뜻을 정하는 계산은 `src/lib/opusUsage.ts` 한 곳이다.
    u = d.get("usage")
    return {
        "tier": d.get("tier"),
        "anlas": ts.get("fixedTrainingStepsLeft", 0) + ts.get("purchasedTrainingSteps", 0),
        "usage": u if isinstance(u, dict) else None,
    }


# ── 워크스페이스 ──────────────────────────────────────────────────
@app.get("/api/workspaces")
async def list_workspaces():
    return {"items": store.list()}


#: 목록에서 빼는 무거운 항목 — 화면은 목록에서 이것들을 안 읽는다.
#: ★2026-08-22 부터 이 값들은 애초에 색인에 없다 (`workspace.ENV_NAME`). 여기는 **안전망**으로
#:   남긴다 — 쪼개기 전에 적힌 줄이나 옛 백업을 되돌린 파일이 섞여도 화면으로 새지 않는다.
#: ★목록은 `workspace.HEAVY_KEYS` 하나다 — 두 벌로 두면 새 키가 한쪽에만 들어간다
HEAVY_REC = HEAVY_KEYS


def _light(rec: dict) -> dict:
    return {k: v for k, v in rec.items() if k not in HEAVY_REC}


@app.exception_handler(SpecCorrupt)
async def spec_corrupt(_req, e: SpecCorrupt):
    """★★잡지 않으면 500 이 CORS 바깥으로 빠져 화면에는 `Failed to fetch` 만 닿는다 (제보 2026-11-04 의 로그).
    ★화면은 `GET /api/workspaces/{ws}` 의 **422** 를 이것으로 읽는다 (본문을 안 받는 창구라 다른 422 가 안 난다,
      `store/workspace.ts` 의 `open`)."""
    return JSONResponse({"detail": str(e)}, status_code=422)


#: ★★**이벤트 루프에서 하면 안 되는 일** (사용자 지적 2026-08-28: *"앱이 멈춘 것처럼"*).
#  이 서버는 한 프로세스라, `async def` 안에서 **기다리거나 큰 파일을 읽으면 그동안 아무 요청도
#  못 받는다** — 썸네일도 웹소켓도 **다른 워크스페이스에서 돌고 있는 생성**도 함께 선다.
#  다음 둘은 반드시 스레드로 보낸다 (`asyncio.to_thread`):
#    · 워크스페이스 **잠금을 기다리는 것** (`Store.save` — 옮기기가 1~2초 쥐고 있을 수 있다)
#    · **파일을 통째로 읽고 쓰는 것** (색인 `records` · 그림 10만 장에 24MB)
#    · 디스크를 읽는 것 (`heavy_of` — 색인을 훑고 `records.db` 에서 한 장을 꺼낸다)
#  ★동기(`def`) 핸들러는 FastAPI 가 알아서 스레드로 돌린다 (썸네일이 그래서 멀쩡했다).
#    `async def` 로 적은 것만 이 규칙에 걸린다.
@app.get("/api/workspaces/{ws}")
async def get_workspace(ws: str):
    spec = await asyncio.to_thread(store.load, ws)
    # ★★무거운 것은 목록에서 뺀다 — `resolved`(그때 나간 페이로드, 바이브·베이스 그림의
    #   base64 가 들어 있다)와 `env`(화면 구조 스냅샷)다. **둘 다 화면이 목록에서 안 읽는다.**
    #   필요할 때 한 장씩 `/api/workspaces/{ws}/env` 로 가져간다.
    # ★파일이 없는 줄은 뺀다 (`Store.live_records` 의 ★★주) — 지운 그림의 목록을 따로 두지 않는다
    return Response(await asyncio.to_thread(_workspace_body, ws, spec), media_type="application/json")


def _workspace_body(ws: str, spec: dict | None) -> bytes:
    """`get_workspace` 의 답을 **글로까지** 만든다. ★스레드에서 부른다.

    ★★dict 를 그대로 돌려주면 FastAPI 가 값을 하나하나 다시 훑어(`jsonable_encoder`) 글로 바꾸는데, 그 일이
      **이벤트 루프 위에서** 돈다 (사용자 지적 2026-12-11: 그림이 많은 워크스페이스에서 켤 때 느리다).
      실측: 그림 1.9만 장에 0.6초 — 그동안 썸네일도 못 받았다. 기록은 JSON 파일에서 읽은 것이라 다시 훑을 것이 없다.
    ★한 줄씩 글로 바꾼다 — 통째로 바꾸면 그동안 GIL 을 쥐고 있어 스레드로 옮긴 보람이 없다."""
    enc = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode
    rows = ",".join(enc(_light(r)) for r in store.live_records(ws))
    # ★사본으로 되살렸으면 그 사본의 시각(`recovered`) — 화면이 알린다
    return f'{{"spec":{enc(spec)},"records":[{rows}],"recovered":{enc(store.take_recovered(ws))}}}'.encode("utf-8")


@app.put("/api/workspaces/{ws}")
async def put_workspace(ws: str, body: SpecBody):
    """★다른 워크스페이스의 spec 이면 **409** — 파일은 그대로다 (`Store.save` 의 ★★주). 화면은 409 를
    받으면 지금 워크스페이스를 서버에서 다시 읽는다 (`store/workspace.ts` 의 `save`)."""
    try:
        # ★잠금을 **스레드에서** 기다린다 (위 ★★주) — 여기서 기다리면 서버가 통째로 선다
        return {"spec": await asyncio.to_thread(store.save, ws, body.spec)}
    except SpecMismatch as e:
        raise HTTPException(409, str(e))


@app.get("/api/workspaces/{ws}/rebuild")
async def rebuild_preview(ws: str):
    """깨진 `workspace.json` 을 그림 기록으로 다시 만들면 무엇이 돌아오나 — 안내 창이 쓴다 (파일은 안 건드린다)."""
    return await asyncio.to_thread(store.rebuild_preview, ws)


@app.post("/api/workspaces/{ws}/rebuild")
async def rebuild_workspace(ws: str):
    """★깨진 파일에만 먹는다. 읽히는 파일이면 400 이고 그대로 둔다 (`Store.rebuild`)."""
    try:
        return await asyncio.to_thread(store.rebuild, ws)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/workspaces/{ws}/rename")
async def rename_workspace(ws: str, body: dict):
    new = safe_name(str(body.get("name", "")).strip())
    if not new:
        raise HTTPException(400, "이름이 비어 있습니다.")
    return {"name": store.rename(ws, new)}


@app.delete("/api/workspaces/{ws}")
async def delete_workspace(ws: str):
    """★워크스페이스도 휴지통을 거친다 (D7). 예전에는 `rmtree` 라 되돌릴 길이 없었다."""
    return {"ok": True, **store.delete(ws)}


@app.post("/api/workspaces/restore")
async def restore_workspace(body: RestoreBody):
    """★`/api/workspaces/{ws}/restore` 와 다르다 — 저쪽은 그 워크스페이스 **안의 그림**,
    이쪽은 **워크스페이스 자체**를 되살린다."""
    return store.restore_ws(body.entries)


class CopyBody(BaseModel):
    """「새 탭으로 복제」 — 그림 **한 장**이 앉을 자리를 화면이 정해서 보낸다.
    ★씬 값(`cell`·`cell_id`·`cell_no`)을 비우지 말 것 — 없으면 파일 이름 앞의 씬 번호가
      빠져서, 그 세트 안에서 어느 씬 것인지 파일만 보고는 알 수 없다."""

    file: str
    scene_group: str
    scene_group_id: str | None = None
    cell: str | None = None
    cell_id: str | None = None
    cell_no: int | None = None
    tab: str | None = None
    exclude_slot_number: bool = False
    #: ★원본이 **보관함**에 있다 (갤러리에서 복제). 그때는 워크스페이스에 레코드가 없어
    #  시드도 화면이 메타데이터에서 읽어 실어 준다.
    from_keep: bool = False
    seed: int | None = None


@app.get("/api/workspaces/{ws}/env")
async def gallery_env(ws: str, file: str):
    """그 그림을 뽑을 때의 **화면 구조**. 「새 탭으로 복제」가 이것으로 환경을 되살린다.

    ★없을 수 있다 — 이 기능이 생기기 전(2026-08-19)에 만든 그림은 안 남겼다.
      그때는 화면이 **그 그림이 나온 탭**에서 가져간다 (`cloneToNewTab` 의 폴백)."""
    # ★무거운 것은 `records.db` 에 있다 (`recordsdb` 머리 주석). 디스크를 읽으므로 스레드로 (위 ★★주)
    return {"env": (await asyncio.to_thread(store.heavy_of, ws, file)).get("env")}


@app.get("/api/workspaces/{ws}/base")
async def gallery_base(ws: str, file: str):
    """그 그림을 뽑을 때의 **이미지 입력** — 베이스 이미지(i2i·인페인트)와 Precise Reference (`_inputs_of`).

    ★★그림에는 안 남는다 — NAI 가 돌려주는 PNG 의 Comment 에 베이스 그림은 없다.
      우리는 보낸 페이로드를 통째로 기록해 두므로(`resolved`) 거기서 꺼낸다
      (사용자 지시 2026-08-22: 「설정 불러오기」가 되살리게 해 달라).
    ★**전처리된 그림**이다 — 해상도에 맞춰 리샘플·레터박스된 것이지 원본 파일이 아니다.
      그대로 다시 뽑으면 같은 결과가 나오고, 그게 이 기능의 목적이다.
    ★따로 낸 까닭: base64 라 무겁다. 「설정 불러오기」를 누를 때만 한 번 가져간다 —
      `/meta` 나 `/env` 에 얹으면 목록을 훑을 때마다 딸려 온다.
    ★강도·노이즈는 페이로드의 **본이름 그대로** 읽는다 (`strength`·`noise`).
      인페인트는 마스크가 함께 있어야 그 모드로 돌아간다."""
    return _inputs_of(await asyncio.to_thread(store.heavy_of, ws, file))


def _inputs_of(heavy: dict) -> dict:
    """그림 한 장의 이미지 입력. 베이스가 없으면 `image` 가 빈 값이다.
    ★저장된 그림(기록)과 미저장 그림(`_PREVIEW_INPUTS`)이 **같은 모양**을 낸다 — 「설정 불러오기」는 하나다."""
    out: dict = {"image": ""}
    par = (heavy.get("resolved") or {}).get("parameters") or {}
    img = par.get("image")
    if isinstance(img, str) and img:
        mask = par.get("mask")
        mask = mask if isinstance(mask, str) else ""
        out = {"image": img, "mask": mask, "mode": "inpaint" if mask else "img2img"}
        # ★★슬라이더가 **둘**이다 (`nai.py` 의 인페인트 절): `strength` 는 img2img 슬라이더,
        #   `inpaintImg2ImgStrength` 는 인페인트 슬라이더. 한 값으로 합치지 말 것.
        #   ★인페인트는 `noise` 를 0 으로 눌러 보내므로 그 값을 되살려도 화면 값이 안 어긋난다.
        for key, name in (("strength", "strength"), ("noise", "noise"),
                          ("inpaintImg2ImgStrength", "inpaint_strength")):
            v = par.get(key)
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                out[name] = float(v)
    # ★★Precise Reference 는 **키가 있을 때만** 낸다 (사용자 지시 2026-11-29). 페이로드에서는 그림을 빼고 적으므로
    #   (`recordsdb.UNRECORDED`) 화면이 보낸 것을 따로 남긴다 (`_generate_one` 의 `refs_rec`).
    #   ★이 기능 전에 만든 그림에는 키가 없다. 그때 화면은 레퍼런스를 그대로 둔다 (빈 목록이면 비운다)
    refs = heavy.get("precise_references")
    if isinstance(refs, list):
        out["references"] = refs
    return out


class InputBody(BaseModel):
    #: 이미지 입력의 원본 (base64, 접두어 없음)
    image: str


@app.put("/api/workspaces/{ws}/inputs/{rid}")
async def put_input(ws: str, rid: str, body: InputBody):
    """탭에 건 이미지 입력 하나를 둔다 (`Store.keep_input`). 값(갈래 · 세기)은 탭이 든다 — 화면의 자동 저장이 적는다."""
    try:
        await asyncio.to_thread(store.keep_input, ws, rid, body.image)
    except ValueError as e:
        raise HTTPException(404, str(e))
    return {"ok": True}


@app.get("/api/workspaces/{ws}/inputs/{rid}")
async def get_input(ws: str, rid: str):
    """탭에 건 이미지 입력. ★id 는 그림마다 새로 짓고 내용이 안 바뀌므로 브라우저가 오래 들고 있어도 된다."""
    image = await asyncio.to_thread(store.input_image, ws, rid)
    if not image:
        raise HTTPException(404, "그림이 없습니다")
    return Response(base64.b64decode(image), media_type="image/png",
                    headers={"Cache-Control": "public, max-age=31536000, immutable"})


def _fill_inputs(body: GenBody) -> None:
    """★★탭에 남아 있던 이미지 입력은 그림 대신 **`@<id>`** 로 온다 (`src/store/tabInputs.ts`). 여기서 그림으로 바꾼다.
    ★못 찾으면 멈춘다 — 빼고 보내면 그 그림이 안 실린 결과가 말없이 나온다."""
    def fill(image, what: str):
        if not isinstance(image, str) or not image.startswith("@"):
            return image
        got = store.input_image(body.workspace, image[1:])
        if not got:
            raise HTTPException(404, f"걸어 둔 그림을 찾지 못했습니다. 빼고 다시 넣어 주세요: {what}")
        return got

    body.base_image = fill(body.base_image, "Image2Image")
    body.base_mask = fill(body.base_mask, "마스크")
    for key in ("vibe_transfer", "precise_references"):
        setattr(body, key, [{k: fill(v, str(it.get("name") or "")) if k in ("image", "encoded") else v for k, v in it.items()}
                            for it in getattr(body, key)])


@app.post("/api/workspaces/{ws}/copy")
async def copy_to_tab(ws: str, body: CopyBody):
    """그림 한 장을 **탭 하나에** 복사한다 (원본은 그대로).

    ★원본은 이 워크스페이스의 그림이거나 **보관함 그림**이다(`from_keep`) — 갤러리의
      「새 탭으로 복제」도 그림이 슬롯에 앉아야 하므로 같은 자리를 쓴다."""
    try:
        src = keep.safe_folder(KEEP_DIR, body.file) if body.from_keep else None
        # ★★**그때 화면 구조를 물려받는다** (업스케일과 같은 이유 — `upscale` 의 `env` 주석).
        #   없으면 복제본에서 「설정 불러오기」를 할 때 캐릭터 카드가 `#1`·`#2` 로 되살아난다.
        #   보관함 그림은 출처 워크스페이스의 기록에서 찾는다 (`keep.origin_of`, 모르면 없다).
        origin = keep.origin_of(KEEP_DIR, body.file) if body.from_keep else {"workspace": ws, "file": body.file}
        env = ((await asyncio.to_thread(store.heavy_of, origin["workspace"], origin["file"])).get("env")
               if origin else None)
        return store.copy_to_scene_group(ws, body.file, body.scene_group, body.scene_group_id, body.cell,
                                 body.cell_id, body.cell_no, body.tab,
                                 body.exclude_slot_number, src, body.seed, env)
    except ValueError as e:
        raise HTTPException(404, str(e))


def _refuse_if_generating(ws: str, group_ids: set[str],
                          why: str = "생성 중인 씬이 있습니다. 끝난 뒤에 옮겨 주세요.") -> None:
    """그 세트들 중 하나라도 생성 중이면 거절한다 (`generating_targets` 의 ★★주)."""
    busy = {g for (w, g) in genqueue.generating_targets(Q) if w == ws and g in group_ids}
    if busy:
        raise HTTPException(409, why)


class MoveTabBody(BaseModel):
    to: str
    #: 마지막 탭을 옮길 때 그 자리에 세울 **빈 탭의 모양** (이름·씬 그룹 이름·빈 프롬프트) — 화면이 준다
    fill: dict | None = None


@app.post("/api/workspaces/{ws}/tabs/{tab_id}/move")
async def move_tab(ws: str, tab_id: str, body: MoveTabBody):
    """탭을 **다른 워크스페이스로** 옮긴다 (`Store.move_tab`). 파일을 옮기므로 스레드로 보낸다."""
    # ★생성 중인 씬이 그 탭에 있으면 옮기지 않는다 (`generating_targets` 의 ★★주)
    spec = store.load(ws) or {}
    _refuse_if_generating(ws, {str(g.get("id")) for g in (spec.get("sceneGroups") or [])
                               if g.get("tabId") == tab_id})
    try:
        return await asyncio.to_thread(store.move_tab, ws, tab_id, body.to, body.fill)
    except ValueError as e:
        raise HTTPException(400, str(e))


class MoveGroupBody(BaseModel):
    to_tab: str
    #: 그 탭의 마지막 세트를 옮길 때 세울 **빈 세트의 이름** — 화면이 준다
    fill: dict | None = None


@app.post("/api/workspaces/{ws}/scene-groups/{group_id}/move")
async def move_scene_group_api(ws: str, group_id: str, body: MoveGroupBody):
    """씬 그룹을 **같은 워크스페이스의 다른 탭으로** (`Store.move_scene_group`). 파일을 옮기므로 스레드로."""
    _refuse_if_generating(ws, {group_id})   # ★생성 중이면 거절 (`generating_targets` 의 ★★주)
    try:
        return await asyncio.to_thread(store.move_scene_group, ws, group_id, body.to_tab, body.fill)
    except ValueError as e:
        raise HTTPException(400, str(e))


class RenamePlaceBody(BaseModel):
    name: str


async def _rename_place(ws: str, kind: str, place_id: str, group_ids: set[str], name: str):
    """탭·씬 그룹 이름 바꾸기 (`Store.rename_place`). 그림을 새 이름의 폴더로 옮기므로 스레드로.
    ★생성 중이면 거절한다 — 큐는 넣을 때의 이름을 들고 가서, 도착한 그림이 옛 폴더로 간다
      (`generating_targets` 의 ★★주)."""
    _refuse_if_generating(ws, group_ids, "생성 중인 씬이 있습니다. 끝난 뒤에 이름을 바꿔 주세요.")
    return await asyncio.to_thread(store.rename_place, ws, kind, place_id, name)


@app.post("/api/workspaces/{ws}/tabs/{tab_id}/rename")
async def rename_tab_api(ws: str, tab_id: str, body: RenamePlaceBody):
    spec = store.load(ws) or {}
    groups = {str(g.get("id")) for g in (spec.get("sceneGroups") or []) if g.get("tabId") == tab_id}
    try:
        return await _rename_place(ws, "tab", tab_id, groups, body.name)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/workspaces/{ws}/scene-groups/{group_id}/rename")
async def rename_scene_group_api(ws: str, group_id: str, body: RenamePlaceBody):
    try:
        return await _rename_place(ws, "sceneGroup", group_id, {group_id}, body.name)
    except ValueError as e:
        raise HTTPException(400, str(e))


class TrashBody(BaseModel):
    files: list[str] = []
    entries: list[dict] = []


@app.post("/api/workspaces/{ws}/trash")
async def trash_files(ws: str, body: TrashBody):
    """지우기 = 휴지통으로 **이동**. 되돌릴 수 있게 자리를 돌려준다 (trash.py 머리 주석)."""
    return trash.send(store, ws, body.files)


@app.post("/api/workspaces/{ws}/restore")
async def restore_files(ws: str, body: TrashBody):
    return trash.restore(store, ws, body.entries)




class RenumberBody(BaseModel):
    """씬 자리가 바뀌었을 때 **바뀐 뒤의** 번호·이름 (선결 조건 3-8).

    ★누가 어느 씬인지는 화면이 안다(`cell_id` 로 묶는다) — 서버는 **이름 규칙**만 안다."""

    items: list[dict] = []


@app.post("/api/workspaces/{ws}/renumber")
async def renumber_files(ws: str, body: RenumberBody):
    """씬 순서가 바뀌면 **파일 이름의 씬 번호도 따라간다** (사용자 지시 2026-08-24).

    ★조수가 시켰든 사람이 끌어다 놓았든 **같은 경로**를 지난다 — 화면의 `moveScene` 이 부른다.

    ★★**딴 실에서 돈다** (실측 2026-08-27). 파일을 옮기고 색인을 다시 쓰는 통짜 작업이라
      `async` 안에서 그대로 부르면 **이벤트 루프가 그동안 멈춘다** — 이미 뜬 그림은 멀쩡한데
      새로 받아야 하는 것(큰 그림·아직 안 뜬 썸네일)만 몇 초 동안 안 나오고, 끝나는 순간
      한꺼번에 뜬다. 사용자가 본 「5초 뒤 화면이 한 번 깜빡」이 그것이다."""
    # ★걸린 시간을 남긴다 — 「느리다」는 제보가 오면 여기 숫자부터 본다
    t0 = time.perf_counter()
    got = await asyncio.to_thread(store.renumber, ws, body.items)
    say("info", "renumber", f"{len(got.get('pairs') or [])}장 · {time.perf_counter() - t0:.2f}초")
    return got


# ── 썸네일 ────────────────────────────────────────────────────────

@app.get("/api/thumb/{ws}/{rel:path}")
def get_derived_thumb(ws: str, rel: str):
    """생성물의 **파생 썸네일** — 히스토리 줄·셀 그리드가 쓴다 (원본은 /api/file).

    ★같은 경로에는 늘 같은 그림이다 (생성이 매번 새 파일명을 쓴다). 원본이 바뀌면
      mtime 비교로 다시 굽는다."""
    p = store.thumb_path(ws, rel)
    if not p:
        raise HTTPException(404, "not found")
    return FileResponse(p, media_type="image/webp", headers=IMMUTABLE_IMG)


@app.post("/api/pin")
async def pin_thumb(body: PinBody):
    """생성물을 **고정 썸네일**로 굳힌다 — 배너·카드 앞면·덱 커버가 이 tid 를 함께 쓴다.

    ★바이트를 주고받지 않는다. 예전엔 브라우저가 캔버스로 줄여 base64 로 올렸는데,
      같은 주소를 평범한 <img> 로 먼저 띄운 적이 있으면 CORS 헤더 없는 캐시 항목이
      재사용돼 **조용히 실패**했다 (실사용: "적용을 눌러도 반응이 없다").
      서버가 원본에서 직접 구우면 그 경로 자체가 없다."""
    if body.data:
        try:
            tid = pins.pin_bytes(base64.b64decode(body.data, validate=True))
        except (binascii.Error, ValueError):
            raise HTTPException(400, "그림 데이터를 읽지 못했습니다.")
        if not tid:
            raise HTTPException(500, "썸네일을 만들지 못했습니다.")
        return {"tid": tid}
    src = store.file_path(body.workspace, body.file) if body.file else None
    if not src:
        raise HTTPException(404, "원본을 찾을 수 없습니다.")
    tid = pins.pin(src, f"{body.workspace}/{body.file}")
    if not tid:
        raise HTTPException(500, "썸네일을 만들지 못했습니다.")
    return {"tid": tid}


@app.get("/api/pin/{tid}")
async def get_pinned_thumb(tid: str):
    p = pins.path(tid)
    if not p:
        raise HTTPException(404, "not found")
    return FileResponse(p, media_type="image/webp", headers=IMMUTABLE_IMG)


# ── 카드 (공용) ───────────────────────────────────────────────────
@app.get("/api/cards")
async def list_cards():
    return cards.list_all()


@app.put("/api/cards/{kind}")
async def put_card(kind: str, body: CardBody):
    if kind not in KINDS:
        raise HTTPException(400, f"알 수 없는 카드 종류: {kind}")
    try:
        return {"card": cards.save(kind, body.card)}
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.delete("/api/cards/{kind}/{cid}")
async def delete_card(kind: str, cid: str):
    if kind not in KINDS:
        raise HTTPException(400, f"알 수 없는 카드 종류: {kind}")
    try:
        r = cards.delete(kind, cid)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True, **r}


@app.post("/api/cards/restore")
async def restore_card(body: RestoreBody):
    return cards.restore(body.entries)


@app.post("/api/cards/order/{kind}")
async def set_card_order(kind: str, body: CardOrderBody):
    """덱에서 끌어서 정한 차례 — 그 종류의 카드 id 전부를 차례대로 받는다."""
    if kind not in KINDS:
        raise HTTPException(400, f"알 수 없는 카드 종류: {kind}")
    cards.set_order(kind, body.ids)
    return {"ok": True}


@app.post("/api/cards/thumb/{kind}/{cid}")
async def set_card_thumb(kind: str, cid: str, body: ThumbBody):
    """카드 앞면 — 이미 굳힌 tid 를 걸기만 한다 (바이트는 /api/pin 이 만든다)."""
    if kind not in KINDS:
        raise HTTPException(400, f"알 수 없는 카드 종류: {kind}")
    if not pins.path(body.tid):
        raise HTTPException(404, f"고정 썸네일이 없습니다: {body.tid}")
    try:
        return {"card": cards.set_thumb(kind, cid, body.tid, body.view)}
    except ValueError as e:
        raise HTTPException(400, str(e))


# ── 블록 저장소 (공용) ────────────────────────────────────────────
@app.get("/api/blocks")
async def list_blocks():
    return {"items": blocklib.list()}


@app.put("/api/blocks")
async def put_block(body: BlockItemBody):
    return {"item": blocklib.save(body.item)}


@app.delete("/api/blocks/{bid}")
async def delete_block(bid: str):
    blocklib.delete(bid)
    return {"ok": True}


@app.post("/api/blocks/order")
async def reorder_blocks(body: BlockOrderBody):
    return {"items": blocklib.reorder(body.ids)}


# ── 와일드카드 정의 문서 (공용) ───────────────────────────────────
# ★서버는 **글을 나르기만 한다.** 문법을 아는 곳은 `src/lib/wildcards.ts` 하나다
#   (`backend/wildcards.py` 머리 주석).
@app.get("/api/wildcards")
async def get_wildcards():
    return {"content": wildcards.read()}


@app.post("/api/wildcards")
async def save_wildcards(body: WildcardBody):
    wildcards.write(body.content)
    return {"ok": True}


# ── 생성 ──────────────────────────────────────────────────────────
def _quality_preset_of(body: GenBody) -> str:
    """퀄리티 프리셋 id — ★**옛 켬/끔 필드도 받아 준다.**

    큐는 백엔드가 들고 있어서, 판올림 전에 담긴 작업이 `quality_tags` 만 들고 남아 있을 수
    있다 (`store/queue.ts`). 새 필드가 없을 때만 옮긴다."""
    if body.quality_preset:
        return body.quality_preset
    if body.quality_tags is None:
        return "standard"
    return "standard" if body.quality_tags else "none"


def _req_of(body: GenBody) -> nai.GenRequest:
    return nai.GenRequest(
        prompt=body.prompt,
        negative_prompt=body.negative_prompt,
        model=body.model,
        width=body.width,
        height=body.height,
        steps=body.steps,
        cfg=body.cfg,
        sampler=body.sampler,
        scheduler=body.scheduler,
        seed=body.seed,
        cfg_rescale=body.cfg_rescale,
        uc_preset=body.uc_preset,
        quality_preset=_quality_preset_of(body),
        variety_plus=body.variety_plus,
        transparent_bg=body.transparent_bg,
        straight_alpha=body.straight_alpha,
        furry_mode=body.furry_mode,
        # ★기본 좌표는 화면 한가운데다 (공홈 `{x:0.5, y:0.5}`). 격자를 쓰면 화면이 실어 보낸다
        characters=[
            nai.CharPrompt(
                prompt=str(c.get("prompt", "")),
                uc=str(c.get("uc", "")),
                center=c.get("center") or {"x": 0.5, "y": 0.5},
                use_coord=bool(c.get("use_coord")),
            )
            for c in (body.characters or [])
        ],
        normalize_reference_strength=body.normalize_reference_strength,
        vibe_transfer=body.vibe_transfer,
        precise_references=body.precise_references,
        base_image=body.base_image,
        base_mode=body.base_mode,
        base_strength=body.base_strength,
        base_inpaint_strength=body.base_inpaint_strength,
        base_noise=body.base_noise,
        base_mask=body.base_mask,
    )


async def _generate_one(body: GenBody) -> dict:
    """한 장을 만들어 저장하고 records 에 남긴다.

    ★★부르는 곳은 **큐 하나뿐**이다 (`_process_job`). 큐를 안 거치는 `/api/generate` 와
      그것을 부르던 `gen.generate` 는 2026-08-24 에 걷었다 — **아무도 안 부른 지 오래였고**,
      「강화·인핸스가 여기로 온다」는 주석만 남아 사실과 어긋나 있었다 (강화도 큐를 쓴다).
      한 장을 만들 일이 다시 생기면 항목 하나짜리 큐로 넣는다: 그래야 취소·진행률·재연결
      복원이 그대로 따라온다."""
    await asyncio.to_thread(_fill_inputs, body)
    req = _req_of(body)
    # ★강화 — 원본 파일을 읽어 베이스 이미지로 쓴다 (화면이 그림을 실어 보내지 않는다).
    #   ★여기서는 **목표 크기만 잡는다.** 그림을 그 크기로 리샘플하는 것은 조립부가 한다
    #     (`imgutil.preprocess_base_image` — 공통 전송 구간이 모든 베이스 이미지에 건다).
    #     한쪽에서만 하면 두 번 리샘플되거나(화질 손실) 아예 안 된다.
    #   ★목표 크기 = `align64(floor(원본 × 배율))`. 정렬은 가까운 쪽 반올림이다
    #     (1216×832 ×1.5 는 1824×1248 이 아니라 **1856×1280**).
    #   ★고치는 대상은 `body` 가 아니라 **`req`** 다 — `req` 는 이미 만들어졌으므로 `body` 를
    #     고쳐 봐야 페이로드에 안 들어간다. 예전에 그래서 **강화가 조용히 txt2img 로 나갔다.**
    if body.enhance_from or body.enhance_b64:
        if body.enhance_from:
            src = store.file_path(body.workspace, body.enhance_from)
            if not src:
                raise HTTPException(404, "강화할 그림을 찾지 못했습니다")
            raw = src.read_bytes()
        else:
            raw = base64.b64decode(body.enhance_b64)
        with Image.open(io.BytesIO(raw)) as _im:
            w, h = _im.size
        sc = max(1.0, float(body.enhance_scale or 1.0))
        req.base_image = base64.b64encode(raw).decode()
        req.base_mode = "img2img"
        req.base_mask = ""
        req.enhance = True
        req.width = nai.align64(math.floor(w * sc))
        req.height = nai.align64(math.floor(h * sc))

    # ★타일 인페인트 — **잘라낸 조각만** 보내고 결과를 원본 자리에 되붙인다.
    #   정본은 `docs/naia-bgcomp-survey.md` 5절. 없던 것은 「원본 해상도를 지킨 채 일부만
    #   고치는 것」이다: 지금 경로는 원본 전체를 보내고 NAI 가 요청 크기로 **줄여서** 그려
    #   2048×3072 짜리 그림을 고치면 832×1216 축소본이 결과가 된다 (같은 문서 4절).
    #   ★사각형이 없으면 **지금 동작 그대로** 간다 — 옛 세션의 「부분 수정」이 안 바뀐다.
    tile_src: Image.Image | None = None
    tile_rect: tuple[int, int, int, int] | None = None
    if body.inpaint_rect and req.base_image:
        # ★★**화면이 보낸 그림에서 자른다** (사용자 지적 2026-08-20: *"드롭했으면 경로가
        #   확실한 거 아니야? 갤러리는 더 확실하고"*). 예전에는 워크스페이스 파일을 다시
        #   열어 잘랐고, 그래서 **갤러리·드롭으로 넣은 그림에는 기능이 아예 없었다.**
        #   베이스 이미지는 어차피 매 요청에 실려 오므로(`base_image`) 파일을 열 이유가 없다 —
        #   보내는 양도 그대로고, 경로가 없는 그림도 똑같이 된다.
        with Image.open(io.BytesIO(base64.b64decode(req.base_image))) as _b:
            _b.load()
            tile_src = _b.copy()
        x, y, w, h = imgutil.fit_tile_rect(body.inpaint_rect, *tile_src.size)
        if not req.base_mask:
            raise HTTPException(400, "마스크가 없습니다 — 고칠 자리를 칠해 주세요")
        # ★마스크는 **원본 크기**로 받아 여기서 자른다. 자르는 주체가 둘이면 사각형이
        #   어긋났을 때 어디서 틀렸는지 알 수 없다 (조사 문서 5-1절)
        with Image.open(io.BytesIO(base64.b64decode(req.base_mask))) as _m:
            _m.load()
            mask_full = _m.convert("L")
        if mask_full.size != tile_src.size:
            mask_full = mask_full.resize(tile_src.size, Image.NEAREST)
        mask_tile = imgutil.crop_to_base64(mask_full, x, y, w, h)
        if not imgutil.mask_has_white(mask_tile):
            # ★익스텐션은 사각형 밖에 칠한 마스크를 조용히 버린다. 우리는 세운다
            raise HTTPException(400, "사각형 안에 칠한 곳이 없습니다 — 사각형을 옮기거나 더 칠해 주세요")
        req.base_image = imgutil.crop_to_base64(tile_src, x, y, w, h)
        req.base_mask = mask_tile
        req.base_mode = "inpaint"
        # ★조각을 **1MP 로 키워** 보낸다 (공홈 Focused Inpainting 과 같다). 조각 크기 그대로
        #   보내면 작은 그림이 되어 세밀함이 원본만 못하다. 키워 보내야 그 자리가 촘촘해진다.
        #   되붙일 때 원래 크기로 되돌린다 (`paste_tile` 의 w·h).
        req.width, req.height = imgutil.fit_to_1mp(w, h)
        tile_rect = (x, y, w, h)

    # ★vibe 인코딩은 **조립 전에** 한다 — 유료 호출이라 캐시 판정이 여기서 끝나야 한다
    token = nai_token(body.account)
    await nai.encode_vibes(req, token, vibes)
    payload = nai.build_payload(req)
    if body.stream:
        # ★★**중간 그림을 흘린다** — 그리는 동안 보여 주면 기다림이 짧게 느껴지고, 잘못 가고
        #   있으면 일찍 끊을 수 있다. 앞 몇 스텝은 `nai` 가 건너뛴다 (잡음이라 오해를 부른다).
        # ★칸을 지목해 보낸다 — 어느 대기 칸 위에 그릴지는 그 열쇠로 정해진다
        #
        # ★★**받는 자리와 보내는 자리를 끊었다** (사용자 지적 2026-08-26: *"공홈은 비교적
        #   균등한 속도로 변하는데 이 앱은 강약이 있다 — 중간에 멈춰 있다가 갑자기 확 오른다"*).
        #   예전에는 프레임을 받은 그 자리에서 브로드캐스트를 **기다렸다.** 한 장을 부풀려
        #   내보내는 데 드는 시간만큼 NAI 스트림을 안 읽으니, 읽기가 밀렸다가 몰려 들어와
        #   화면이 끊겼다 이었다 했다. 이제 받는 쪽은 **최신 한 장만 놓고** 곧장 돌아가고,
        #   내보내는 것은 딸린 일꾼(`_pump`)이 제 속도로 한다.
        # ★밀리면 **가운데를 버린다** — 늦은 프레임을 굳이 다 보내면 완성본 뒤에까지 밀린다.
        #   버려도 되는 그림이라 그래도 된다 (영상이 프레임을 떨구는 것과 같다).
        latest: list[tuple[bytes, int] | None] = [None]
        woke = asyncio.Event()
        closed = False

        async def _pump() -> None:
            while True:
                await woke.wait()
                woke.clear()
                item, latest[0] = latest[0], None
                if item is None:
                    if closed:
                        return
                    continue
                img, step = item
                try:
                    # ★줄이는 것도 여기서 한다 — 받는 쪽은 아무것도 안 기다려야 한다
                    small = await asyncio.to_thread(imgutil.preview_jpeg, img)
                except Exception as e:
                    print(f"[스트림] 중간 그림을 줄이지 못했습니다 (건너뜀): {e}")
                    continue
                await Q.broadcast({
                    "type": "image_step",
                    "workspace": body.workspace,
                    "scene_group_id": body.scene_group_id, "cell_id": body.cell_id,
                    "step": step,
                    # ★프레임은 그림 **바이트**다 (zip 이 아니다) — 화면이 바로 걸 수 있게 보낸다
                    "mime": "image/jpeg",
                    "b64": base64.b64encode(small).decode("ascii"),
                })

        async def _step(img: bytes, step: int) -> None:
            latest[0] = (img, step)
            woke.set()

        pump = asyncio.create_task(_pump())
        try:
            png, seed = await nai.generate_streaming(payload, token, _step)
        finally:
            closed = True
            woke.set()
            try:
                await asyncio.wait_for(pump, timeout=5)
            except Exception:
                pump.cancel()
    else:
        png, seed = await nai.generate_with_payload(payload, token)

    # ★인페인트 결과를 **보낸 원본 위에 소프트 마스크로 되붙인다** (7절).
    #   NAI 결과는 마스크 밖도 미세하게 달라져서, 그대로 저장하면 고치지 않은 자리가 바뀐다.
    #   ★합성 실패로 생성을 버리지 않는다 — 그때는 NAI 결과를 그대로 쓰고 콘솔에만 남긴다.
    if payload["action"] == "infill" and req.base_mask:
        try:
            png = imgutil.composite_inpaint(png, payload["parameters"]["image"], req.base_mask)
        except Exception as e:
            print(f"[인페인트] 합성하지 못했습니다 ({e}) — NAI 결과를 그대로 씁니다")

    # ★타일을 원본 자리에 되붙인다 — 합성(위)은 **타일 안에서** 이미 끝났다.
    #   합성한 타일을 붙이므로 타일 테두리에도 원본이 그대로 남아 솔기가 없다
    #   (사용자 결정 2026-08-13: 타일 통째 덮어쓰기가 아니라 소프트 마스크 합성).
    if tile_src is not None and tile_rect is not None:
        try:
            x, y, w, h = tile_rect
            png = imgutil.paste_tile(tile_src, png, x, y, w, h)
            # ★타일 경로에서 `width`·`height` 는 요청 크기가 아니라 **최종 저장 크기**다
            #   (요청 크기는 사각형에서 나온다). 기본값이 원본 크기라 대개 아무 일도 없고,
            #   화면에서 값을 바꿨을 때만 마지막에 한 번 줄이거나 키운다.
            if body.width and body.height and (body.width, body.height) != tile_src.size:
                png = imgutil.resize_png(png, body.width, body.height)
        finally:
            tile_src.close()

    # 저장 자리·이름은 `store.store_output` 하나가 정한다 (그 메서드 주석)
    # ★옛 워크스페이스가 `jpg` 를 들고 있으면 **PNG 로 떨어뜨린다** — 조용히 투명을
    #   잃는 형식으로 저장하지 않는다 (사용자 결정 2026-08-23)
    fmt = body.save_format.lower()
    if fmt not in ("png", "webp"):
        fmt = "png"

    # ★NAI 응답 PNG 에는 원본 tEXt 청크(Source 등)가 들어 있다. 포맷을 바꾸거나 메타데이터를
    #   다시 쓸 때 **그 청크를 넘겨줘야** NAI 공홈이 자기 이미지로 인식한다 (meta.write 참조).
    with Image.open(io.BytesIO(png)) as _im:
        original_chunks = dict(_im.info)

    if body.strip_metadata:
        # ★tEXt 만 지우면 안 된다 — NAI 는 알파 LSB 로 한 벌 더 심는다 (meta.strip)
        data = meta.strip(png, fmt, body.jpg_quality)
    elif fmt == "png":
        data = png  # NAI 원본 그대로가 가장 정확하다 (다시 인코딩하지 않는다)
    else:
        data = meta.write(png, meta.read_raw(png), fmt, body.jpg_quality, original_chunks)

    # ★★**이 그림을 뽑은 화면 구조**는 여기서 한 번 정한다 — 저장하든 미리보기로 돌려주든 같아야 한다.
    #   화면이 실어 준 것이 없고 강화라면(`enhance_from`) **원본의 것을 물려받는다**: 강화는 새 그림이
    #   아니라 그 그림의 다음 판이라 뽑은 구조가 같고, `EnhanceDialog` 는 원본 메타데이터로 페이로드를
    #   짜므로 구조를 실어 주지 않는다.
    #   ★없으면 그 그림에서 「설정 불러오기」를 눌렀을 때 캐릭터 카드가 통째로 사라지고
    #     `#1`·`#2` 로 다시 만들어진다 (사용자 지적 2026-08-24) — 카드는 PNG 에 안 남는다.
    shot_env = body.env or (
        (await asyncio.to_thread(store.heavy_of, body.workspace, body.enhance_from)).get("env")
        if body.enhance_from else None
    )

    # ★★이 그림에 넣은 Precise Reference — **화면이 보낸 그대로** 남긴다 (`workspace.HEAVY_KEYS` 의 ★주).
    #   페이로드의 것(`director_reference_images`)은 모델에 맞춰 다듬은 그림이고 갈래가 글로 들어 있어 화면으로 못 되돌린다
    refs_rec = [{k: r[k] for k in ("image", "name", "mode", "strength", "fidelity") if k in r}
                for r in body.precise_references if isinstance(r, dict)]

    # ★자동 저장을 끄면 **파일도 기록도 안 남긴다** — 미리보기로만 돌려준다 (v2 `auto_save`).
    #   골라서 저장하고 싶을 때 쓰는 것이라, 여기서 남기면 그 뜻이 사라진다.
    if not body.auto_save:
        # ★이름을 짓는 데 필요한 것을 **함께** 돌려준다 (`char`·`cell_no`·`exclude_slot_number`).
        #   나중에 「파일로 저장」을 누를 때 화면이 그때 상태로 다시 만들면, 그 사이 씬 이름을
        #   고쳤을 때 번호열이 갈린다 (`file_lead` 는 이름마다 따로 센다).
        return {"ok": True, "file": None, "b64": base64.b64encode(data).decode(),
                # ★미저장도 **서버 시각**으로 준다 — 저장된 것과 같은 자로 줄에 서야 한다
                "ts": datetime.now().isoformat(timespec="seconds"),
                "fmt": fmt, "seed": seed, "bytes": len(data),
                "scene_group": body.scene_group, "cell": body.cell,
                "scene_group_id": body.scene_group_id, "cell_id": body.cell_id,
                "cell_no": body.cell_no, "tab": body.tab,
                "exclude_slot_number": body.exclude_slot_number,
                "enhance_of": body.enhance_of,
                # ★★**화면 구조도 함께 되돌려 준다** (사용자 지적 2026-08-24). 미저장 그림을
                #   나중에 「파일로 저장」하면 그 레코드에 `env` 가 없어서, 그 그림에서
                #   「설정 불러오기」를 눌러도 카드가 안 살아났다.
                #   ★저장할 때 화면의 것을 새로 담으면 안 된다 — 그 사이 프롬프트를 고쳤으면
                #     **다른 그림의 구조**가 붙는다. 그래서 뽑을 때 것을 왕복시킨다
                #     (구조뿐이라 작다. `resolved` 는 base64 가 들어 있어 여전히 안 보낸다).
                "env": shot_env,
                # ★★이미지 입력(베이스 · 마스크 · 레퍼런스)은 **열쇠만** 준다 (`_PREVIEW_INPUTS`). 그림이 들어 있어 크다
                "inputs_key": _keep_inputs(recordsdb.recorded(payload), refs_rec),
                "workspace": body.workspace}

    # ★씬 번호는 탐색기에서 순서를 만들고, **씬 이름**은 그 파일이 무엇인지 알려 준다
    #   (v2 `번호_이름_0000001.png`). 「씬 번호 빼기」는 v2 와 같이 **번호만** 뺀다 —
    #   규칙과 근거는 `workspace.file_lead` 주석 (사용자 결정 2026-08-18, v2-port-audit D3).
    rel = store.store_output(body.workspace, body.scene_group, body.cell, body.cell_no, body.tab,
                             body.exclude_slot_number, fmt, data)

    # ★★시각은 **여기서 한 번** 찍고 화면에도 그대로 보낸다 (사용자 지적 2026-08-19).
    #   화면이 자기 시계로 찍던 때는 `toISOString()`(UTC) 과 여기 지역시각이 섞여서,
    #   방금 만든 그림이 **문자열 비교로 더 옛것**이 되어 줄 오른쪽으로 밀렸다.
    ts = datetime.now().isoformat(timespec="seconds")
    # ★records 는 append-only. resolved 에 그 시점의 요청을 남겨
    #   나중에 spec 이 바뀌어도 재현·비교가 가능하게 한다. 레퍼런스 그림만 뺀다 (`recordsdb.UNRECORDED`).
    store.append_record(
        body.workspace,
        {
            "ts": ts,
            "file": rel,
            "scene_group": body.scene_group,
            "cell": body.cell,
            "scene_group_id": body.scene_group_id,
            "cell_id": body.cell_id,
            "enhance_of": body.enhance_of,
            "seed": seed,
            "resolved": recordsdb.recorded(payload),
            # ★위에서 한 번 정한 것을 쓴다 (`shot_env` 의 ★주) — 미저장으로 돌려준 것과 같아야 한다
            "env": shot_env,
            "precise_references": refs_rec,
        },
    )
    return {"ok": True, "file": rel, "seed": seed, "bytes": len(data), "ts": ts,
            "scene_group": body.scene_group, "cell": body.cell,
            "scene_group_id": body.scene_group_id, "cell_id": body.cell_id,
            "enhance_of": body.enhance_of,
            "workspace": body.workspace}


class UpscaleBody(BaseModel):
    """이미 만든 그림 한 장을 4배로 키운다. 파일이면 **경로만** 싣는다 (바이트는 서버가 읽는다)."""

    workspace: str
    file: str | None = None
    #: ★파일이 없는 그림(저장하지 않은 그림)의 바이트 — 주면 결과도 **파일로 안 남기고** 돌려준다
    #:  (사용자 지시 2026-09-30: 저장 버튼을 누른 것이 아니면 어디서도 저장하지 않는다)
    b64: str | None = None
    #: 버전 뿌리 — 없으면 이 파일이 뿌리다 (강화와 같은 자리를 쓴다)
    enhance_of: str | None = None
    #: 어느 NAI 계정으로 (`GenBody.account` 와 같다)
    account: str | None = None
    #: 저장 형식 — 앱 설정 하나를 따른다 (`useUi.saveFormat`, 사용자 지시 2026-11-29). png | webp
    save_format: str = "png"


@app.post("/api/upscale")
async def upscale_image(body: UpscaleBody):
    """업스케일 (`/ai/upscale`).

    ★결과는 **원본 옆에 새 파일**이고, 강화와 같은 방식으로 **그 그림의 버전**이 된다
      (`enhance_of` = 뿌리). 원본을 갈아 끼우지 않는다.
    ★생성 파이프라인을 타지 않는다 — 프롬프트도 시드도 없는 별개 호출이다.
    ★★2026-08-21 재배포로 **배율을 우리가 못 정한다** — 서버가 정한다 (`nai.upscale`).
      「4배」라는 말을 화면·문구에 새로 박지 말 것."""
    src = store.file_path(body.workspace, body.file) if body.file else None
    if body.b64:
        raw = base64.b64decode(body.b64)
    elif src and src.exists():
        raw = src.read_bytes()
    else:
        raise HTTPException(404, "업스케일할 그림을 찾지 못했습니다")
    with Image.open(io.BytesIO(raw)) as im:
        w, h = im.size
    # ★공홈도 이 한계에서 버튼을 막는다. 보내 봐야 거절이라 여기서 끊는다
    if w * h > nai.UPSCALE_MAX_PX:
        raise HTTPException(400, f"3MP 보다 큰 그림은 업스케일할 수 없습니다 ({w}x{h})")

    try:
        png = await nai.upscale(base64.b64encode(raw).decode(), w, h, nai_token(body.account))
    except RuntimeError as e:
        raise HTTPException(502, str(e))
    # ★★**저장 형식은 생성과 같다** (사용자 지시 2026-11-29: 업스케일도 설정을 따르게). 예전에는 언제나 PNG 였다.
    #   WebP 로 바꿀 때는 생성과 같이 무손실이고, 그림에 든 메타데이터와 NAI 청크를 옮겨 준다 (`_generate_one`).
    #   ★메타데이터가 없는 그림은 빈 메타데이터를 새로 박지 않고 형식만 바꾼다
    fmt = "webp" if body.save_format.lower() == "webp" else "png"
    if fmt == "webp":
        with Image.open(io.BytesIO(png)) as _im:
            chunks = dict(_im.info)
        got = meta.read_raw(png)
        if got:
            png = meta.write(png, got, "WEBP", 95, chunks)
        else:
            with Image.open(io.BytesIO(png)) as _im:
                buf = io.BytesIO()
                _im.save(buf, format="WEBP", lossless=True)
                png = buf.getvalue()
    if body.b64:
        # ★저장하지 않은 그림의 결과는 **미리보기로** 돌려준다 — 화면이 원본 곁(같은 씬)에 미저장으로 얹는다
        return {"ok": True, "file": None, "b64": base64.b64encode(png).decode(), "fmt": fmt,
                "size": [w * 4, h * 4], "workspace": body.workspace,
                "ts": datetime.now().isoformat(timespec="seconds")}

    # 원본과 **같은 폴더**에 남긴다 — 버전이라 자리가 갈리면 찾기 어렵다.
    # ★접두를 따로 둔다(`up_001.png`) — 세트 탭의 셀 번호(`003-002.png`)와 섞이면
    #   폴더만 보고는 무엇이 무엇인지 알 수 없다. 구분자는 옛 `_` 그대로다 (`SEQ_SEP` 는 씬 그림의 것).
    path = store.next_name(src.parent, "up", fmt, sep="_")
    path.write_bytes(png)
    rel = store.rel(body.workspace, path)

    # ★색인은 통째로 읽는다 — 무거운 것을 따로 뺀 뒤로 줄당 211B 라 싸다
    rec = next(
        (r for r in await asyncio.to_thread(store.records, body.workspace) if r.get("file") == body.file),
        None,
    )
    new_rec = {
        "ts": datetime.now().isoformat(timespec="seconds"),
        "file": rel,
        "scene_group": (rec or {}).get("scene_group", ""),
        "cell": (rec or {}).get("cell"),
        "scene_group_id": (rec or {}).get("scene_group_id"),
        "cell_id": (rec or {}).get("cell_id"),
        # ★뿌리를 그대로 물려받는다 — 업스케일한 것을 또 키워도 스택이 평평해야 한다
        "enhance_of": body.enhance_of or (rec or {}).get("enhance_of") or body.file,
        "seed": (rec or {}).get("seed", 0),
        # ★★**그때 화면 구조도 물려받는다** (사용자 지적 2026-08-24: 「설정 불러오기」를 하면
        #   캐릭터 카드의 이름·썸네일이 없고 `#1`·`#2` 로만 나온다).
        #   원장은 `env` 하나뿐이라, 여기 없으면 화면은 PNG 메타데이터로 떨어지고
        #   메타데이터에는 **합쳐진 문자열**만 있어 카드가 통째로 사라진다.
        #   업스케일은 프롬프트를 새로 만들지 않으므로 **원본의 것이 곧 이 그림의 것**이다.
        "env": (await asyncio.to_thread(store.heavy_of, body.workspace, body.file)).get("env"),
        "op": "upscale",
    }
    store.append_record(body.workspace, new_rec)
    # ★레코드를 통째로 돌려준다 — 화면이 목록을 다시 읽지 않고 한 줄만 얹으면 된다.
    #   ★단 **무거운 것은 빼고** 준다 (`_light` 와 같은 규칙): 화면은 목록에서 `env` 를 읽지 않고,
    #     필요할 때 `/env` 로 한 장씩 가져간다.
    return {"ok": True, "file": rel, "from": body.file, "size": [w * 4, h * 4],
            "workspace": body.workspace,
            "record": {k: v for k, v in new_rec.items() if k not in HEAVY_REC}}


class SavePreviewBody(BaseModel):
    """미저장 그림(자동 저장 끔)을 **파일로 남긴다** — v2 `/api/save-preview` 이식.

    ★바이트는 화면이 들고 있다가 되돌려 준다 (v2 도 같다). 서버의 사본(`_PREVIEWS`)은 F5 로
      화면을 새로 읽을 때 돌려주는 용도일 뿐이고, 저장은 언제나 화면이 보낸 바이트로 한다."""

    workspace: str
    #: 이미 **최종 포맷으로 인코딩된** 바이트다 (`_generate_one` 이 변환까지 마치고 넘겼다)
    b64: str
    fmt: str = "png"
    scene_group: str = ""
    scene_group_id: str | None = None
    cell: str | None = None
    cell_id: str | None = None
    cell_no: int | None = None
    tab: str | None = None
    exclude_slot_number: bool = False
    enhance_of: str | None = None
    seed: int = 0
    #: ★뽑을 때의 화면 구조 — 생성 응답으로 나갔던 것이 그대로 돌아온다 (`_generate_one` 의 ★주).
    #:  저장 시점의 화면에서 새로 짜면 그 사이 프롬프트를 고쳤을 때 다른 그림의 구조가 붙는다.
    env: dict | None = None
    #: ★뽑을 때의 이미지 입력을 찾는 열쇠 (`_PREVIEW_INPUTS`). 생성 응답으로 나갔던 것이 돌아온다
    inputs_key: str | None = None
    #: ★★뽑은 시각 (미리보기의 `ts`). 레코드에 이것을 남긴다. 저장한 시각을 쓰면 저장한 그림이 그 씬의
    #:  그림 차례에서 맨 뒤로 간다 (사용자 지시 2026-12-14). 없거나 못 읽으면 지금 시각이다
    ts: str | None = None


def _taken_at(ts: str | None) -> str:
    """미리보기가 들고 온 뽑은 시각을 레코드 모양(`초까지`)으로. 없거나 못 읽으면 지금."""
    if ts:
        try:
            return datetime.fromisoformat(ts).replace(tzinfo=None).isoformat(timespec="seconds")
        except ValueError:
            pass
    return datetime.now().isoformat(timespec="seconds")


@app.post("/api/save-preview")
async def save_preview(body: SavePreviewBody):
    """미저장 그림 한 장을 자리에 앉힌다.

    ★★**이름은 보통 생성과 같은 규칙**이다 (`store.store_output` 하나를 쓴다). 따로 지으면
      같은 폴더 안에서 번호열이 어긋난다.
    ★**다시 인코딩하지 않는다.** 넘어온 바이트는 생성 때 `save_format`·품질까지 적용해
      만든 것이라(`_generate_one`), 여기서 또 만지면 화질이 한 번 더 깎인다.
      (v2 는 원본을 들고 있다가 저장 때 변환했다 — 우리는 그 단계가 이미 끝나 있다.)
    ★★`resolved`(그때 나간 페이로드)와 Precise Reference 는 **서버 메모리의 것**을 남긴다 (`_PREVIEW_INPUTS`).
      화면까지 왕복시키기에는 크다 (베이스 · 레퍼런스 그림). 이것이 있어야 저장한 후에도 「설정 불러오기」가
      베이스 · 마스크 · 레퍼런스를 되살린다 (사용자 지시 2026-11-29)."""
    try:
        data = base64.b64decode(body.b64)
    except Exception:
        raise HTTPException(400, "미리보기 데이터를 읽지 못했습니다")
    if not data:
        raise HTTPException(400, "미리보기 데이터가 비어 있습니다")

    # ★같은 규칙이다 — 내는 형식은 PNG·WebP 둘뿐 (`GenBody.save_format` 의 ★주)
    fmt = body.fmt.lower()
    if fmt not in ("png", "webp"):
        fmt = "png"

    rel = store.store_output(body.workspace, body.scene_group, body.cell, body.cell_no, body.tab,
                             body.exclude_slot_number, fmt, data)
    inputs = _PREVIEW_INPUTS.get(body.inputs_key or "") or {}
    rec = {
        "ts": _taken_at(body.ts),
        "file": rel,
        "scene_group": body.scene_group,
        "cell": body.cell,
        "scene_group_id": body.scene_group_id,
        "cell_id": body.cell_id,
        "enhance_of": body.enhance_of,
        "seed": body.seed,
        # ★뽑을 때의 화면 구조 (위 `env` 의 ★주) — 이것이 있어야 「설정 불러오기」가 카드를 되살린다
        "env": body.env,
        # ★없으면(열쇠가 없거나 앱을 다시 켰으면) 안 적힌다. `append_record` 는 None 을 건너뛴다
        "resolved": inputs.get("resolved"),
        "precise_references": inputs.get("precise_references"),
    }
    store.append_record(body.workspace, rec)
    # ★레코드를 통째로 돌려준다 — 화면이 목록을 다시 읽지 않고 한 줄만 얹으면 된다 (업스케일과 같다).
    #   ★무거운 것은 빼고 준다 (업스케일과 같은 규칙) — 목록은 `env` 를 읽지 않는다.
    return {"ok": True, "file": rel, "record": {k: v for k, v in rec.items() if k not in HEAVY_REC}}


# ── 미저장 그림의 사본 (F5 새로고침용) ─────────────────────────────
#: ★화면 스토어(`src/store/previews.ts`)를 그대로 비춘다 (사용자 결정 2026-11-12). 화면을 새로 읽어도
#:  이 프로세스는 살아 있어 돌려줄 수 있고, 앱을 끄면 함께 사라진다. **디스크에는 안 쓴다** — 자동 저장을 끈 뜻이다.
#: ★상한이 없다 — 화면 쪽 목록에도 없고, 사용자가 지우거나 저장하면 양쪽에서 함께 빠진다.
_PREVIEWS: dict[str, dict] = {}


#: ★★미저장 그림의 **이미지 입력** — 뽑을 때 나간 페이로드(`resolved`)와 Precise Reference (사용자 지시 2026-11-29).
#:  「설정 불러오기」가 베이스 · 마스크 · 레퍼런스를 되살리고(`/api/previews/inputs`), 「파일로 저장」이 기록에 그대로
#:  남긴다 (자동 저장한 그림과 같은 모양). 화면에는 열쇠(`inputs_key`)만 간다.
#: ★디스크에는 안 쓴다 (`_PREVIEWS` 와 같은 결정). 앱을 끄면 함께 사라진다.
#: ★지우지 않는다. 미리보기를 지워도 `Ctrl+Z` 로 돌아온다. 그림은 내용이 같으면 한 벌만 두므로(`_PREVIEW_BLOBS`)
#:  한 장마다 느는 것은 프롬프트 같은 작은 값뿐이다.
_PREVIEW_INPUTS: dict[str, dict] = {}
_PREVIEW_BLOBS: dict[str, str] = {}


def _shared(v):
    """큰 문자열(그림)은 내용이 같으면 이미 든 것을 쓴다 (`recordsdb.BIG` 과 같은 기준)."""
    if isinstance(v, str):
        if len(v) <= recordsdb.BIG:
            return v
        return _PREVIEW_BLOBS.setdefault(hashlib.sha1(v.encode("utf-8")).hexdigest(), v)
    if isinstance(v, dict):
        return {k: _shared(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_shared(x) for x in v]
    return v


def _keep_inputs(resolved: dict, refs: list[dict]) -> str:
    key = uuid.uuid4().hex
    _PREVIEW_INPUTS[key] = {"resolved": _shared(resolved), "precise_references": _shared(refs)}
    return key


@app.get("/api/previews/inputs")
async def preview_inputs(key: str):
    """미저장 그림의 이미지 입력. 저장된 그림의 `/api/workspaces/{ws}/base` 와 같은 모양이다 (`_inputs_of`)."""
    got = _PREVIEW_INPUTS.get(key)
    if got is None:
        raise HTTPException(404, "그 미저장 그림의 이미지 입력이 없습니다")
    return _inputs_of(got)


class PreviewSyncBody(BaseModel):
    #: 새로 생기거나 바뀐 것. 그림이 그대로면 `preview`(바이트)가 빠진 채 온다
    put: list[dict] = []
    drop: list[str] = []


@app.get("/api/previews")
async def previews_list():
    return {"items": list(_PREVIEWS.values())}


@app.post("/api/previews/sync")
async def previews_sync(body: PreviewSyncBody):
    for f in body.drop:
        _PREVIEWS.pop(f, None)
    for it in body.put:
        f = it.get("file")
        if not isinstance(f, str):
            continue
        if "preview" not in it:
            old = _PREVIEWS.get(f)
            if old is None:
                continue
            it = {**it, "preview": old["preview"]}
        _PREVIEWS[f] = it
    return {"ok": True, "n": len(_PREVIEWS)}


# ── 큐 + WebSocket ────────────────────────────────────────────────
# ★v2 backend.py:2296-2430, 4592-4681 이식. 동시성 1 고정 (genqueue.py 주석 참조).
Q = genqueue.GenerationQueue()
# ★바깥(클로드 코드 CLI 등)이 앱을 만지는 통로. 도구는 화면에 있다 (agent.py).
#   큐의 클라이언트 표를 그대로 쓰므로 **Q 가 만들어진 뒤**에 세운다
# ★도구는 **파일을 만진다** — 화면이 꺼져 있어도 목록이 나오고 실행된다 (agent.py 머리 주석).
#   데이터가 바뀌면 화면에 알리기만 한다 (화면은 다시 읽는다).
def _notify(what: str) -> None:
    asyncio.create_task(Q.broadcast({"type": "data_changed", "what": what}))


def _announce_rewrite(paths: list[Path]) -> None:
    """★★덮어쓰기로 **워크스페이스 그림의 내용이 바뀌었다**. 열린 화면이 그 그림의 주소를 바꾸게 알린다
    (디스코드 제보 2026-12-02 후속). 씬의 작은 그림은 주소가 같으면 1년짜리 캐시(`IMMUTABLE_IMG`)를 그대로 쓴다.
    ★판(`rev`)은 `workspace.rev_of` 하나로 낸다. 다시 열 때 `Store.live_records` 가 같은 값을 준다.
    ★동기 핸들러(스레드)에서도 부른다. 알리지 못해도 저장은 끝났으므로 넘어간다."""
    root = WS_ROOT.resolve()
    out = []
    for p in paths:
        try:
            rel = p.resolve().relative_to(root)
            rev = rev_of(p.stat())
        except (ValueError, OSError):
            continue                       # 워크스페이스 밖(떨군 그림 · 고른 폴더)은 씬에 없다
        if len(rel.parts) > 1:
            out.append({"ws": rel.parts[0], "file": "/".join(rel.parts[1:]), "rev": rev})
    if not out:
        return
    msg = {"type": "data_changed", "what": "rewritten", "files": out}
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        try:
            anyio.from_thread.run(Q.broadcast, msg)
        except Exception:
            pass
        return
    asyncio.create_task(Q.broadcast(msg))


app_cmd = App(Q.clients)
# ★★이 이름이 위의 `import tools` 를 **가린다.** 그래서 모듈 쪽은 `tools_mod` 로 부른다.
#   섞이면 `AttributeError` 로 **요청 때** 터진다 — 임포트 시점에는 조용하다.
#   실측 2026-08-18: 이름 변환·EXIF·검열 드롭 썸네일·떨군 파일 읽기 넷이 **첫 커밋부터** 500 이었다.
#   모듈 함수를 직접 부르는 테스트는 이걸 못 잡는다 (`test_tools.py`). HTTP 로 뚫는 판정이 필요하다.
# ★조수의 변경 이력 — 사람의 `Ctrl+Z` 와 **따로** 굴러간다 (`agentlog.py` 머리 주석)
AGENT_LOG = agentlog.AgentLog(DATA_DIR)
tools = Tools(cards, store, files, WS_ROOT, meta, _notify, app_cmd, GUIDE, AGENT_LOG, queue=Q)


class QueueBody(BaseModel):
    """여러 장을 큐에 넣는다. `items` 가 비면 `base` 하나를 `count` 번 만든다."""

    base: GenBody
    #: 셀마다 다른 프롬프트를 줄 때 (세트 탭 전체 생성)
    items: list[dict] = []
    #: 항목당 반복 횟수
    count: int = 1


async def _process_job(job: dict) -> None:
    qb: QueueBody = job["request"]
    job_id = job["id"]
    # ★★**이 잡의 차선** — 진행률·취소·「지금 만드는 씬」은 차선 것이다 (계정마다 나란히 돈다).
    #   방송에는 `account` 를 실어 화면이 어느 줄인지 안다. `progress` 는 합계 + 차선별이다 (`Q.progress`).
    lane: genqueue.Lane = job["lane"]
    acc = lane.id
    await Q.broadcast({"type": "job_start", "job_id": job_id, "count": job["count"], "account": acc,
                       "progress": Q.progress()})

    units = qb.items or [{}]
    # ★**한 바퀴씩 돈다** (사용자 지시 2026-08-11): 씬이 여럿이면 위에서부터 한 장씩 만들고,
    #   다 돌면 다시 첫 씬으로 가서 두 번째 장을 만든다. 예전에는 한 씬을 다 만들고 다음으로
    #   넘어가서, 여러 장을 걸어 두면 **마지막 씬은 한참 뒤에야 첫 장이 나왔다.**
    #   한 바퀴가 끝날 때마다 전체를 견줄 수 있어야 중간에 멈추고 고칠지 판단이 선다.
    for _ in range(max(1, qb.count)):
        for unit in units:
            if lane.cancel_current:
                # ★취소는 **다음 장부터** 먹는다 — 이미 NAI 에 돈을 낸 장은 버리지 않는다
                left = lane.total_images - lane.completed_images
                lane.total_images = lane.completed_images
                # ★끝을 알리기 **전에** 「지금 만드는 씬」을 비운다 (아래 `job_done` 의 ★★주와 같다)
                lane.current_cell = None
                await Q.broadcast({"type": "job_cancelled", "job_id": job_id, "account": acc,
                                   "cancelled_images": left, "progress": Q.progress()})
                return
            # ★단위(셀)마다 다른 값만 base 위에 덮는다 — 나머지 설정은 공유한다
            one = qb.base.model_copy(update={k: v for k, v in unit.items() if v is not None})
            # ★★**지금 만드는 씬을 알린다** (사용자 실측 2026-08-25). 화면이 자기 대기 목록의
            #   맨 앞을 「생성 중」으로 찍고 있었는데, 배치가 겹치면 그 순서가 실제와 어긋나
            #   **엉뚱한 칸에 「생성 중」이 뜨고 그림은 「대기 중」 칸에 나타났다.**
            # ★워크스페이스도 싣는다 (사용자 실측 2026-09-02: 복제한 워크스페이스는 씬 그룹 id 가 같아서,
            #   한쪽에서 생성하면 다른 쪽에도 「생성 중」이 떴다). 화면은 제 워크스페이스 것만 본다
            lane.current_cell = {"workspace": one.workspace, "scene_group_id": one.scene_group_id, "cell_id": one.cell_id}
            await Q.broadcast({"type": "job_progress", "job_id": job_id, "account": acc, "progress": Q.progress()})
            try:
                # ★토큰은 **차선의 계정**으로 — 요청이 든 값이 아니라 차선이 정본이다 (같은 값이지만 한 곳만 읽는다)
                r = await _generate_one(one.model_copy(update={"account": acc}))
            except Exception as e:
                print(f"[queue] 생성 실패 (job {job_id}, cell={one.cell}): {e}")
                # ★★실패도 **한 장으로 센다** (v2 `backend.py:3178` 의 "에러도 완료로 카운트").
                #   안 세면 `completed < total` 이 영원히 유지돼 큐 줄과 「생성 중」이
                #   안 사라진다 (감사 2026-08-16).
                lane.completed_images += 1
                await Q.broadcast({"type": "image_error", "job_id": job_id, "account": acc, "error": str(e),
                                   "cell": one.cell, "progress": Q.progress()})
                continue
            lane.completed_images += 1
            # ★★자동 저장을 껐으면 **파일이 없다**. 그때는 기록으로 남기는 `image` 가 아니라
            #   미리보기로 보낸다 — 안 가리면 화면이 `file: null` 로 레코드를 만들어
            #   씬 칸에 깨진 칸이 생긴다 (감사 2026-08-16). 되돌려 볼 버퍼에도 안 쌓는다
            #   (몇 MB 짜리 base64 라 500장 버퍼를 금세 채운다).
            if not r.get("file"):
                await Q.broadcast({"type": "image_preview", "job_id": job_id, "account": acc, "queued_at": job["at"], **r,
                                   "progress": Q.progress()})
                continue
            msg = {"type": "image", "job_id": job_id, "account": acc, "queued_at": job["at"], **r}
            # ★★**썸네일을 미리 구워 둔다** (사용자 지적 2026-08-26: *"생성 완료 알림이 오고
            #   1초 정도 지나야 이미지가 뜸"*). 화면이 쓰는 것은 원본이 아니라 파생 썸네일인데
            #   (`/api/thumb`), 그것이 **첫 요청 때** 구워졌다 — 열고·디코드하고·LANCZOS 로
            #   줄이고·webp 로 다시 쓰는 값을 **알림을 본 뒤에** 치르는 셈이었다.
            #   ★알림보다 **먼저** 굽는다: 「완료」가 곧 「띄울 수 있다」가 된다.
            #   ★굽다 실패해도 그냥 넘어간다 — 요청 때 다시 구우면 되고(예전 경로 그대로),
            #     여기서 막으면 그림 자체를 못 받는다.
            try:
                await asyncio.to_thread(store.thumb_path, r.get("workspace", ""), r["file"])
            except Exception as e:
                print(f"[queue] 썸네일 미리 굽기 실패 (무시): {e}")
            # ★seq 를 먼저 부여하고(사본 저장), 그 뒤에 progress 를 덧붙인다.
            #   순서를 바꾸면 복원분에 그때그때의 진행률이 섞여 들어간다.
            Q.add_completed_image(msg)
            msg["progress"] = Q.progress()
            await Q.broadcast(msg)

    # ★★**끝을 알리기 전에 「지금 만드는 씬」을 비운다** (디스코드 제보 2026-10-23: 생성이 끝났는데도 씬 그룹 이름을
    #   바꾸면 「생성 중인 씬이 있습니다」로 막혔다). 비우는 것은 `genqueue._run_one` 도 하지만 그것은 이 방송 **뒤**이고
    #   그 뒤로는 방송이 없다. 화면은 이 방송의 진행률을 마지막으로 들고 있어서, 마지막 장의 씬 그룹을 계속
    #   「생성 중」으로 보고 이름 바꾸기·옮기기를 거절했다 (`store/workspace.ts` 의 `generating`).
    lane.current_cell = None
    await Q.broadcast({"type": "job_done", "job_id": job_id, "account": acc, "progress": Q.progress()})
    # ★★차선의 큐가 비면 진행률 회계를 0 으로 되돌린다 (v2 `backend.py:3209-3211` 이식).
    #   안 되돌리면 completed/total 이 앱을 켠 뒤로 계속 쌓여서, 다음 배치가 "0/2" 가 아니라
    #   "8/10" 으로 보이고 진행바가 처음부터 80% 에서 시작한다.
    #   ★알림을 보낸 **뒤에** 되돌린다 — 순서를 바꾸면 끝난 배치의 장 수가 0 으로 나간다.
    #   ★`recent_images`·`image_sequence` 는 그대로 둔다 (새로고침 복원의 근거다).
    #   ★차선마다 따로다 — 다른 계정이 아직 돌고 있어도 이쪽 회계는 여기서 끝난다.
    if not lane.queue:
        lane.completed_images = 0
        lane.total_images = 0


@app.on_event("startup")
async def _start_queue():
    app.state.queue_task = asyncio.create_task(genqueue.run_loop(Q, _process_job))
    # ★★**주소는 여기서 남긴다** (실측 2026-08-31). `main()` 에만 두면 개발 리로드 모드에서
    #   워커가 그 경로를 안 지나 **파일이 옛 주소로 남는다** — 실제로 시험 서버가 적어 둔 포트가
    #   그대로 남아 개발판에 못 붙었다. 서버가 뜨는 자리는 어느 모드든 반드시 지난다.
    write_mcp_endpoint()
    # ★검열 모델을 뒤에서 미리 올린다 (`censor.warm` 의 ★★주). 데몬 스레드 — 끝나기 전에 서버가 내려가도 붙잡지 않는다
    #   ★**잠깐 뒤에** 올린다 — 바로 올리면 첫 워크스페이스를 여는 일과 겹쳐 그쪽이 늦어진다
    #     (실측 2026-12-11, 그림 1.9만 장: 0.27초 → 0.52초). 그 사이에 검열로 들어가면 그 요청이 직접 올린다
    warm = threading.Timer(5, censor.warm)
    warm.daemon = True
    warm.start()
    # ★★기록 옮기기는 **서버가 뜨는 자리**에서 건다 (`_records_phase`). 임포트 때 걸면 개발 리로드 모드의
    #   부모 프로세스와 워커가 둘 다 돌리고, 판정이 서버를 임포트하기만 해도 돈다.
    #   ★★**진짜로 서비스할 때만** 건다 (`PEROPIX_SERVING`, `main()` 이 켠다). 판정이 `TestClient` 로
    #     서버를 열어도 startup 은 돈다 — 그것만으로 개발 트리의 워크스페이스가 옮겨졌다 (2026-09-30).
    #   ★★**옮길 것이 있을 때만** 문을 닫는다 (`_records_phase` 의 ★★주). 세는 것은 싸서 여기서 한다.
    #   ★문을 먼저 닫고 스레드를 띄운다 — 거꾸로 하면 그 사이에 요청이 들어온다.
    #   ★데몬 스레드: 옮기는 도중에 앱을 꺼도 된다 (`Store.migrate_records` 의 ★「중간에 끊겨도」).
    if os.environ.get("PEROPIX_SERVING") and not _SKIP_MIGRATIONS:
        todo = _records_todo()
        layout = _layout_todo()
        if todo or layout:
            _RECORDS["busy"] = True
        threading.Thread(target=_records_phase, args=(todo, layout), name="records", daemon=True).start()


@app.on_event("shutdown")
async def _stop_queue():
    t = getattr(app.state, "queue_task", None)
    if t:
        t.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await t


def _place_error(base: GenBody, items: list[dict]) -> str | None:
    """그림이 앉을 자리(워크스페이스 · 탭 · 씬 그룹 · 씬)가 그 워크스페이스에 **있나**. 없으면 그 까닭을 돌려준다.

    ★★없는 자리로 생성하면 폴더와 기록은 생기는데 **앱 어디에도 안 보인다** (사용자 제보 2026-11-29: 바깥 스크립트가
      이 창구를 직접 불러 없는 탭 이름을 줬더니 `output/<그 탭>/` 이 생겼고, 사용자는 그 존재를 알 수 없었다).
      Anlas 를 쓴 그림이 사용자 모르게 쌓이므로 받지 않는다. 자리는 앱이 만든다 (화면의 + · 조수의 create_tab ·
      create_scene_group · create_scene). 데스크 지침 「정확성 규칙」(못 찾으면 오류)과 같은 규칙이다.
    ★설정은 파일에서 읽는다. 화면은 넣기 직전에 밀린 저장을 흘려보낸다 (`store/queue` 의 `enqueue`) — 방금 만든 탭도 보인다.
    ★만화 캔버스(`comic_…`)는 씬 그룹이 아니라 캔버스가 보여 주는 자리라 건너뛴다 (`editor/cutGen`).
    ★설정을 못 읽거나 옛 구조(씬 그룹 목록이 없음)면 건너뛴다 — 비교할 것이 없는데 막으면 생성이 통째로 죽는다."""
    try:
        spec = store.load(base.workspace)
    except Exception:
        return None
    if spec is None:
        return f"그런 워크스페이스가 없습니다: {base.workspace}"
    groups = spec.get("sceneGroups")
    if not isinstance(groups, list):
        return None
    tabs = [t for t in (spec.get("tabs") or []) if isinstance(t, dict)]
    tab_names = [str(t.get("name") or "") for t in tabs]
    tab_of = {t.get("id"): str(t.get("name") or "") for t in tabs}
    how = "탭 · 씬 그룹 · 씬은 앱에서 먼저 만든다 (조수는 create_tab · create_scene_group · create_scene)."
    seen: set[tuple] = set()
    for unit in (items or [{}]):
        tab = unit.get("tab", base.tab)
        sg_id = unit.get("scene_group_id", base.scene_group_id)
        sg_name = unit.get("scene_group", base.scene_group)
        cell_id = unit.get("cell_id", base.cell_id)
        key = (tab, sg_id, sg_name, cell_id)
        if key in seen:
            continue
        seen.add(key)
        if sg_id and str(sg_id).startswith("comic_"):
            continue
        if tab and tabs and tab not in tab_names:
            return f"그런 탭이 없습니다: {tab} (이 워크스페이스의 탭: {', '.join(tab_names)}). 앱에 안 보이는 자리라 받지 않습니다. {how}"
        g = None
        if sg_id:
            g = next((x for x in groups if isinstance(x, dict) and x.get("id") == sg_id), None)
            if g is None:
                return f"그런 씬 그룹이 없습니다: {sg_id}. 앱에 안 보이는 자리라 받지 않습니다. {how}"
        elif sg_name:
            g = next((x for x in groups if isinstance(x, dict) and x.get("name") == sg_name
                      and (not tab or not tabs or tab_of.get(x.get("tabId") or spec.get("activeTab")) == tab)), None)
            if g is None:
                return f"그런 씬 그룹이 없습니다: {sg_name}. 앱에 안 보이는 자리라 받지 않습니다. {how}"
        if g is None:
            continue
        own = tab_of.get(g.get("tabId") or spec.get("activeTab"))
        if tab and tabs and own is not None and own != tab:
            return f"씬 그룹 「{g.get('name')}」 은 탭 「{own}」 에 있습니다 (받은 탭: {tab})."
        if cell_id:
            cells = {c.get("id") for k in (g.get("cards") or []) if isinstance(k, dict)
                     for c in (k.get("cells") or []) if isinstance(c, dict)}
            if cell_id not in cells:
                return f"씬 그룹 「{g.get('name')}」 에 그런 씬이 없습니다: {cell_id}. 앱에 안 보이는 자리라 받지 않습니다. {how}"
    return None


@app.post("/api/generate/queue")
async def generate_queue(body: QueueBody):
    # ★자리가 없으면 받지 않는다 — 넣고 나서 실패하면 그 전에 대기 칸이 서고, 바깥 스크립트는 까닭을 못 받는다 (`_place_error`)
    why = await asyncio.to_thread(_place_error, body.base, body.items)
    if why:
        raise HTTPException(400, why)
    n = max(1, len(body.items or [{}])) * max(1, body.count)
    # ★★차선은 **넣는 순간의 계정**으로 정해진다 (사용자 결정 2026-09-02, 1안). 없거나 지워진 계정은
    #   첫 계정이다. 이 뒤로 워크스페이스의 계정을 바꿔도 이 잡은 이 차선에 남는다.
    acc = ACCOUNTS.resolve(body.base.account)
    job_id = Q.add_job(body, n, acc, ACCOUNTS.name_of(acc))
    await Q.broadcast({"type": "queued", "job_id": job_id, "count": n, "account": acc, "progress": Q.progress()})
    return {"ok": True, "job_id": job_id, "count": n, "account": acc}


@app.post("/api/cancel-queue")
async def cancel_queue(account: str | None = None):
    """★**취소 창구는 이것 하나다** (사용자 결정 2026-08-18). `?account=` 를 주면 **그 차선만**,
    없으면 전부다 (계정별 취소 — 사용자 결정 2026-09-02, 1안).

    지금 NAI 로 나간 한 장은 그대로 두고(원자적 API 라 못 끊는다) **나머지를 전부** 뺀다.
    예전에는 창구가 둘이었는데(`cancel-current`·`clear-queue`) 어느 쪽도 혼자서는
    배치를 못 멈췄다 — v3 는 배치 전체가 잡 하나라, 잡이 시작되면 대기 큐가 비어 있어
    「큐 비우기」가 지울 것이 없었다 (감사 D5).
    """
    jobs, images, running = await _cancel_lanes(account)
    return {"ok": True, "cleared_jobs": jobs, "cleared_images": images, "running": running}


async def _cancel_lanes(account: str | None) -> tuple[int, int, bool]:
    """차선 하나(`account`)를, 없으면 전부 끊고 화면에 알린다 — 취소 창구와 계정 삭제가 함께 쓴다."""
    lanes = [Q.lanes[account]] if account and account in Q.lanes else ([] if account else list(Q.lanes.values()))
    jobs = images = 0
    running = False
    for ln in lanes:
        j, i, r = ln.cancel_all()
        # ★걷어낸 대기 장 수만큼 총량을 줄인다 — 차선마다 자기 것만
        ln.total_images = max(ln.completed_images, ln.total_images - i)
        jobs += j
        images += i
        running = running or r
    if not lanes:
        return jobs, images, running
    await Q.broadcast({"type": "queue_cancelled", "cleared_jobs": jobs,
                       "cleared_images": images, "account": account or None,
                       # ★아직 올 것이 몇 장인가 — 화면은 이 수만큼만 대기 칸을 남긴다.
                       #   돌고 있으면 in-flight 한 장, 아니면 하나도 없다
                       "remaining": 1 if running else 0,
                       "progress": Q.progress()})
    return jobs, images, running


@app.get("/api/vibe-cache")
async def vibe_cache_list():
    """구워 둔 vibe 목록 (뷰어용). ★vibe 데이터 자체는 안 내보낸다 — 크고 화면에 쓸 일이 없다."""
    return {"items": vibes.entries()}


@app.post("/api/vibe-cache/restore")
async def vibe_cache_restore(body: RestoreBody):
    """지운 캐시를 되살린다 — ★캐시 키까지 되돌려야 다음 생성이 다시 굽지 않는다 (유료)."""
    return vibes.restore(body.entries, body.keys)


@app.post("/api/vibe-cache/check")
async def vibe_cache_check(body: VibeCheckBody):
    """이 그림들이 **이미 구워져 있나** (v2 backend.py:4653-4685 의 판정 그대로).

    ★화면의 「구워 둠」 배지와 비용(인코딩 개당 2 Anlas)이 여기에 걸려 있다. v2 는 비용
      창구가 이 판정을 겸했는데, 3.0 은 비용을 화면이 계산하므로(의도된 차이) **캐시 여부만**
      돌려준다.
    ★**판정을 화면에 옮겨 적지 말 것.** 키 산식(`cache_key`)도 재사용 판정(`reuse_ok`)도
      여기 하나뿐이다 — 두 벌이 되면 화면은 공짜라고 하는데 실제로는 돈이 나간다.
      그래서 화면은 **인코딩을 들고 있는지 여부와 그 모델·info 만** 보내고(`has_encoded`),
      큰 인코딩 자체는 올리지 않는다.

    돌려주는 것: `keep` 이면 화면이 든 인코딩을 그대로 쓴다. 아니면 `encoded` 가 디스크
    캐시에서 찾은 것이고(없으면 null), 그때 화면은 자기 것을 버린다."""
    out: list[dict] = []
    v4 = "diffusion-4" in body.model
    for it in body.items or []:
        img = str(it.get("image") or "")
        if img.startswith("@"):
            img = await asyncio.to_thread(store.input_image, body.workspace or "", img[1:])
        info = float(it.get("info_extracted", 1.0) or 1.0)
        probe: dict = {
            "encoded": "y" if it.get("has_encoded") else "",
            "encoded_model": it.get("encoded_model") or "",
        }
        if it.get("encoded_info_extracted") is not None:
            probe["encoded_info_extracted"] = float(it["encoded_info_extracted"])
        if vibe_mod.reuse_ok(probe, body.model, info):
            out.append({"keep": True, "encoded": None})
            continue
        enc = None
        if v4 and img:
            try:
                key = vibe_mod.cache_key(imgutil.ensure_png_base64(img), body.model, info)
                enc = vibes.get(key)
            except Exception:
                enc = None
        out.append({
            "keep": False,
            "encoded": enc,
            "encoded_model": body.model if enc else None,
            "encoded_info_extracted": info if enc else None,
        })
    return {"items": out}


@app.get("/api/vibe-cache/{name}/data")
async def vibe_cache_detail(name: str):
    """캐시 한 항목을 **그림과 인코딩까지** (v2 `/api/vibe-cache/{filename}`).

    ★그림이 없으면 꺼내 쓸 수 없다 — 생성 때 재인코딩이 빈 그림을 열다 500 으로 죽는다."""
    d = vibes.detail(name)
    if d is None:
        raise HTTPException(404, "없는 캐시 항목")
    return d


@app.delete("/api/vibe-cache/{name}")
async def vibe_cache_delete(name: str):
    """캐시 한 장을 **휴지통으로** (v2 backend.py:4321-, D7).

    ★여기는 Anlas 가 든 자리라 되돌리기가 가장 중요하다 — 캐시 키까지 함께 돌려준다."""
    r = vibes.delete(name)
    if not r:
        raise HTTPException(404, "없는 캐시 항목")
    return r


@app.get("/api/vibe-cache/{name}")
async def vibe_cache_thumb(name: str):
    """캐시 PNG 한 장 (썸네일). 경로 탈출을 막는다."""
    f = vibes.path_of(name)
    if f is None:
        raise HTTPException(404, "없는 캐시 항목")
    return FileResponse(f, media_type="image/png")


@app.get("/api/queue")
async def queue_status():
    return Q.get_status()


@app.websocket("/ws")
async def ws_endpoint(websocket: WebSocket, clientId: str | None = None):
    client_id = clientId or str(uuid.uuid4())[:8]
    await websocket.accept()

    # 같은 id 로 다시 붙으면 옛 소켓을 닫고 자리를 넘겨받는다
    old = Q.clients.get(client_id)
    if old:
        with contextlib.suppress(Exception):
            await old.close()
    Q.clients[client_id] = websocket

    await websocket.send_json({"type": "connected", "client_id": client_id, "status": Q.get_status()})
    try:
        while True:
            data = await websocket.receive_json()
            if data.get("type") == "sync":
                last = int(data.get("last_seq", 0) or 0)
                await websocket.send_json({
                    "type": "sync",
                    "images": Q.get_images_since(last),
                    # ★끊긴 사이 흘러간 CLI 줄도 돌려준다. **자기 턴 것만** 온다
                    "cli": Q.get_cli_since(str(data.get("cli_run") or ""),
                                           int(data.get("cli_seq", 0) or 0)),
                    "status": Q.get_status(),
                })
            elif data.get("type") == "ping":
                await websocket.send_json({"type": "pong"})
            # 앱이 시킨 일을 마치고 돌려준 결과 (생성 큐 등)
            elif data.get("type") == "done":
                app_cmd.resolve(data.get("id", ""), data.get("result"))

    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        # ★자기 소켓일 때만 해제 (genqueue._unregister 주석 참조)
        Q._unregister(client_id, websocket)


@app.api_route("/api/file/{ws}/{rel:path}", methods=["GET", "HEAD"])
async def get_file(ws: str, rel: str):
    """★HEAD 도 받는다 — 화면이 깨진 그림을 보고 **정말 없는지** 몸체 없이 묻는 창구다
    (`store/workspace.forgetMissing`). FastAPI 의 `@app.get` 은 HEAD 를 안 붙여 405 가 났다 (실측 2026-09-06)."""
    p = store.file_path(ws, rel)
    if not p:
        raise HTTPException(404, "not found")
    return FileResponse(p, media_type="image/png")


# ── 워크스페이스 그림의 메타데이터 ────────────────────────────
# ★훑고 옮기고 지우는 창구는 여기 없다 — 보관함은 `/api/keep/*`, 아웃풋 트리는
#   `/api/files/*` 다. 옛 `/api/gallery/{ws}/folders|images|move|delete` 는 갤러리가
#   보관함으로 옮겨 가며 남은 자국이라 걷어냈다 (`docs/v2-port-audit.md` F절).


def _sent_from_record(ws: str, file: str) -> dict:
    """그 그림을 뽑을 때 **실제로 보낸 값** — `records.jsonl` 의 `resolved` 에서 찾는다.

    ★★NAI 는 `ucPreset`·`qualityToggle` 을 **null 로 비워** 돌려준다. 그래서 프리셋이
      무엇이었는지는 그림만 봐서는 알 수 없고, 지금까지는 네거티브 앞에서 본문을 떼어내
      **짐작**했다 — 사용자 UC 가 마침 Heavy 본문으로 시작하면 안 쓴 프리셋이 Heavy 로 읽혔고,
      본문을 손대 놓았으면 언제나 None 이 됐다 (사용자 지적 2026-08-21).
    ★우리 워크스페이스 그림은 보낸 페이로드를 통째로 기록해 두므로 짐작할 이유가 없다.
      밖에서 가져온 그림에는 기록이 없어 그림에 남은 `tag_hint_*` 를 보고, 없으면 짐작한다
      (`meta.normalize`)."""
    # ★무거운 것은 `records.db` 에 있다 (`recordsdb` 머리 주석)
    return _sent_of(store.heavy_of(ws, file))


def _sent_of(heavy: dict) -> dict:
    """기록 한 장(`store.heavy_of`)에서 보낸 값을 꺼낸다 — `_sent_from_record` 의 본문"""
    res = heavy.get("resolved") or {}
    par = res.get("parameters") or {}
    out: dict = {}
    m = res.get("model")
    if isinstance(m, str):
        out["model"] = nai.base_model(m)
        # ★프리셋 **이름**은 모델마다 다른 목록에서 나온다 — 그 그림의 모델로 푼다
        pid = par.get("ucPresetId")
        if isinstance(pid, str):
            out["uc_preset"] = nai.uc_preset_name(out["model"], pid)
    q = par.get("qualityPresetId")
    if isinstance(q, str):
        out["quality_preset"] = q
    if "tag_hint_transparent_background" in par:
        out["transparent_bg"] = bool(par.get("tag_hint_transparent_background"))
    return out


def _model_from_record(ws: str, file: str) -> str:
    """그 그림을 뽑을 때 쓴 **모델 id** — `records.jsonl` 의 `resolved.model` 에서 찾는다.

    ★★**NAI 는 모델 id 를 그림에 안 남긴다.** 응답 PNG 의 Comment 에는
      `request_type:"PromptGenerateRequest"` 와 (V5 부터) `model_name:"NovelAI Diffusion V5"`
      만 있고 `model` 키가 없다 — `model_name` 도 Full/Curated 를 못 가른다.
      그래서 「설정 불러오기」가 모델만 못 되살리고 있었다 (2026-08-21 사용자 지적).
    ★우리는 보낸 페이로드를 통째로 기록해 두므로 **우리 워크스페이스 그림은** 되살릴 수 있다.
      밖에서 가져온 그림은 `Source` 끝의 모델 해시로 정한다 (공홈과 같다, `nai.model_from_source`).
    ★인페인트 결과는 `model` 이 인페인팅 id 라 원본으로 되돌려 준다 (`nai.base_model`)."""
    # ★무거운 것은 `records.db` 에 있다 (`recordsdb` 머리 주석)
    m = (store.heavy_of(ws, file).get("resolved") or {}).get("model")
    return nai.base_model(m) if isinstance(m, str) else ""


def _with_env(m: dict, env) -> dict:
    """메타데이터에 **그 그림을 뽑을 때의 화면 구조**(`env`)를 얹는다 — 화면이 프롬프트를 블록 단위로 가르는 데 쓴다
    (`src/lib/metaBlocks`, 사용자 지시 2026-12-17). ★블록 나눔은 그림 파일에 없고 기록에만 있다.
    ★없으면 안 얹는다 — 화면은 그때 지금처럼 한 덩어리로 보인다."""
    if isinstance(env, dict):
        m["env"] = env
    return m


def _env_at(path: Path) -> dict | None:
    """파일 자리로 그 그림의 구조를 찾는다 — 워크스페이스 안이면 그 기록, 보관함이면 출처의 기록 (`keep.origin_of`).
    ★EXIF 리더처럼 **경로만 오는 자리**가 쓴다. 밖의 그림이면 `None`. ★디스크를 읽는다 — 스레드에서 부른다."""
    try:
        p = path.resolve()
        for root in (WS_ROOT, KEEP_DIR):
            base = root.resolve()
            if not p.is_relative_to(base):
                continue
            rel = p.relative_to(base).as_posix()
            if root == KEEP_DIR:
                o = keep.origin_of(KEEP_DIR, rel)
                return store.heavy_of(o["workspace"], o["file"]).get("env") if o else None
            ws, _, file = rel.partition("/")
            return store.heavy_of(ws, file).get("env") if file else None
    except Exception:
        return None
    return None


def _gallery_meta_read(ws: str, file: str, p: Path):
    """`gallery_meta` 의 몸통 — 기록과 그림을 읽는다. ★스레드에서만 부른다."""
    heavy = store.heavy_of(ws, file)
    # ★★프리셋은 **기록이 정본**이다 (그림에는 null 로 비워져 온다, `_sent_from_record`).
    sent = _sent_of(heavy)
    m = meta.read(p, sent)
    # ★그림에 모델 id 가 없을 때만 기록에서 채운다 — 그림이 언제나 정본이다
    if m is not None and not m.get("nai_model") and sent.get("model"):
        m["nai_model"] = sent["model"]
    if m is not None:
        _with_env(m, heavy.get("env"))
    return m


@app.get("/api/gallery/{ws}/meta")
async def gallery_meta(ws: str, file: str):
    """고른 **한 장**의 메타데이터. 목록에서는 안 읽는다 (수백 장이면 그것만으로 몇 초다)."""
    p = store.file_path(ws, file)
    if not p:
        raise HTTPException(404, "not found")
    # ★기록 읽기와 그림 메타 읽기가 함께 있다 — 루프에서 하면 서버가 선다
    #   (위 「이벤트 루프에서 하면 안 되는 일」 ★★주)
    return {"file": file, "meta": await asyncio.to_thread(_gallery_meta_read, ws, file, p)}


KEEP_DIR = APP_DIR / "gallery"
KEEP_DIR.mkdir(parents=True, exist_ok=True)
# ★보관함의 휴지통도 **켤 때** 비운다 (위 부팅 절과 같은 규칙, D7)
for _batch in trash.sweep_at(KEEP_DIR):
    print(f"[휴지통 비움] gallery/{_batch}")


class KeepSave(BaseModel):
    workspace: str
    file: str
    folder: str = ""


class KeepFiles(BaseModel):
    files: list[str] = []
    dest: str = ""


class KeepName(BaseModel):
    """폴더 만들기·지우기·탐색기로 열기 — 이름 하나만 받는다."""

    name: str = ""


class KeepFolderMove(BaseModel):
    """폴더 옮기기 — 어느 폴더(`name`)를 어느 폴더 아래(`dest`, 비면 뿌리)로"""

    name: str = ""
    dest: str = ""


class KeepFolderRename(BaseModel):
    """폴더 이름 바꾸기 — 어느 폴더(`name`)를 무슨 이름(`new`)으로. 부모는 그대로다"""

    name: str = ""
    new: str = ""


class KeepRename(BaseModel):
    file: str
    name: str


class KeepPath(BaseModel):
    """탐색기로 열 자리. ★키 이름을 `/api/files/reveal` 과 **맞춰 둔다** — 화면의
    같은 버튼(`ImageActions`)이 뿌리만 바꿔 두 창구를 그대로 쓴다."""

    path: str = ""


class KeepStar(BaseModel):
    files: list[str]
    on: bool


# ★워크스페이스에 매여 있던 옛 별표를 보관함으로 데려온다 (2026-08-18).
#   갤러리는 워크스페이스를 넘는 화면인데 별표만 `spec.selection.starred` 에 쌓여서,
#   작업을 바꾸면 같은 그림의 별표가 달라졌다. 켤 때 한 번 옮기고 원래 자리에서 뺀다 —
#   **날리지 않는다.** 보관함에 실제로 있는 경로만 옮기므로 워크스페이스 그림의 별표는
#   그대로 남는다 (이름 공간이 다르다).
def _adopt_keep_stars() -> None:
    for _info in store.list():
        _ws = _info["name"]
        _spec = store.load(_ws)
        if not _spec:
            continue
        _mine = (_spec.get("selection") or {}).get("starred") or []
        if not _mine:
            continue
        _took = keep.adopt_stars(KEEP_DIR, _mine)
        if not _took:
            continue
        _spec["selection"]["starred"] = [f for f in _mine if f not in set(_took)]
        store.save(_ws, _spec)
        print(f"[갤러리 별표] {_ws} 에 있던 {len(_took)}개를 보관함으로 옮김")


try:
    _adopt_keep_stars()
except Exception as _e:  # 이전이 실패해도 앱은 떠야 한다
    print(f"[갤러리 별표] 옮기지 못했습니다 (무시하고 계속): {_e!r}")


@app.get("/api/keep/folders")
async def keep_folders():
    return {"folders": keep.folders(KEEP_DIR)}


@app.post("/api/keep/folder")
async def keep_make_folder(body: KeepName):
    try:
        return keep.make_folder(KEEP_DIR, body.name)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/keep/folder/move")
async def keep_move_folder(body: KeepFolderMove):
    """폴더를 다른 폴더 아래로 (`keep.move_folder` 주석)."""
    try:
        return keep.move_folder(KEEP_DIR, body.name, body.dest)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/keep/folder/rename")
async def keep_rename_folder(body: KeepFolderRename):
    """폴더 이름 바꾸기 (`keep.rename_folder` 주석)."""
    try:
        return keep.rename_folder(KEEP_DIR, body.name, body.new)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/keep/folder/delete")
async def keep_drop_folder(body: KeepName):
    """★빈 폴더만 지운다 (keep.drop_folder 주석)."""
    try:
        return keep.drop_folder(KEEP_DIR, body.name)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/keep/path")
async def keep_abs_path(body: KeepPath):
    """보관함 그림의 **절대 경로** — 갤러리의 「일괄 변환으로 보내기」가 쓴다 (사용자 지시 2026-09-07).
    ★보관함은 아웃풋 루트 밖이라 변환 도구의 `rel` 로는 못 가리킨다. 절대 경로(`path`)로 싣는다 —
      밖에서 끌어다 놓은 그림과 같은 경로다 (`tools._read`)."""
    try:
        p = keep.safe_folder(KEEP_DIR, body.path)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not p.is_file():
        raise HTTPException(404, "그림을 찾지 못했습니다")
    return {"path": str(p)}


@app.post("/api/keep/reveal")
async def keep_reveal(body: KeepPath):
    """탐색기에서 연다 — ★파일이면 고른 채로 (files.reveal 을 보관함 뿌리로 쓴다)."""
    try:
        # ★스레드에서 — 블로킹 호출이라 그대로 부르면 이벤트 루프가 멈춘다 (`files_reveal` 주석)
        await asyncio.to_thread(files.reveal, KEEP_DIR, body.path)
        return {"ok": True}
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.get("/api/keep/stars")
async def keep_stars():
    return {"starred": keep.stars(KEEP_DIR)}


@app.post("/api/keep/star")
async def keep_star(body: KeepStar):
    return {"starred": keep.set_star(KEEP_DIR, body.files, body.on)}


# ★한 쪽에 몇 장인가 — v2 는 50 이었다. 60 은 3열·4열 어느 쪽에도 딱 떨어진다
PAGE = 60


@app.get("/api/keep/images")
async def keep_images(folder: str = "", page: int = 1, limit: int = PAGE):
    try:
        return keep.images(KEEP_DIR, folder, page, limit)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/keep/save")
def keep_save(body: KeepSave):
    """작업 폴더의 그림을 보관함으로 **복사**한다 (원본은 그대로).

    ★★`def` 다 (`async def` 아님) — 보관할 때 **썸네일을 미리 굽는다**(`keep.bake_thumb`).
      LANCZOS 축소는 CPU 일이라 async 안에서 하면 굽는 동안 **서버 전체가 멈춘다**
      (썸네일 엔드포인트가 `def` 인 것과 같은 까닭). FastAPI 는 `def` 를 스레드풀로 돌린다.

    ★이미 보관돼 있으면 **무른다** (`removed: true`). 같은 그림에 보관을 두 번 누르면
      사본이 둘 생기던 것을 고친 것이다 (keep.save 주석).
    ★★`toggle: false` 면 무르지 않는다 — **끌어다 놓기**가 쓴다 (놓았는데 사라지면 안 된다)."""
    src = store.file_path(body.workspace, body.file)
    if not src:
        raise HTTPException(404, "그림을 찾지 못했습니다")
    try:
        return keep.save(
            KEEP_DIR, src, body.folder, f"{body.workspace}/{body.file}"
        )
    except ValueError as e:
        raise HTTPException(400, str(e))


class KeepImport(BaseModel):
    """밖에서 떨군 그림을 보관함에 들인다 (사용자 지시 2026-08-25).

    ★`data` 는 **base64 원본 바이트**다 — 화면이 읽은 그대로다. 다시 인코딩하지 않는
      까닭은 PNG 에 박힌 NAI 메타데이터를 살리기 위해서다 (`keep.import_bytes` 주석)."""
    data: str
    name: str = "image.png"
    folder: str = ""


@app.post("/api/keep/import")
def keep_import(body: KeepImport):
    """밖에서 온 그림을 보관함에 들인다.
    ★`def` 인 까닭은 위 `keep_save` 와 같다 — 여기서도 썸네일을 미리 굽는다."""
    import base64

    try:
        raw = base64.b64decode(body.data, validate=True)
    except Exception:
        raise HTTPException(400, "그림 데이터를 읽지 못했습니다.")
    if not raw:
        raise HTTPException(400, "그림 데이터가 비어 있습니다.")
    return keep.import_bytes(KEEP_DIR, raw, body.name, body.folder)


@app.post("/api/keep/rename")
async def keep_rename(body: KeepRename):
    try:
        return keep.rename(KEEP_DIR, body.file, body.name)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/keep/delete")
async def keep_delete(body: KeepFiles):
    """★보관함의 삭제도 휴지통을 거친다 (D7) — 별표·출처까지 되돌릴 수 있게 함께 돌려준다."""
    return keep.delete(KEEP_DIR, body.files)


@app.post("/api/keep/restore")
async def keep_restore(body: RestoreBody):
    return keep.restore(KEEP_DIR, body.entries, body.starred, body.sources)


@app.post("/api/keep/move")
async def keep_move(body: KeepFiles):
    return keep.move(KEEP_DIR, body.files, body.dest)


@app.get("/api/keep/thumb/{rel:path}")
def keep_thumb(rel: str):
    """보관함 격자용 **썸네일** (긴 변 512 WebP).

    ★격자에 원본 PNG 를 걸면 수백 장이 뜨는 화면이 그것만으로 무너진다 — 파일 관리·
      캔버스가 이미 쓰던 층을 갤러리도 쓴다 (`docs/v2-port-audit.md` A3, v2 는 512 JPEG
      를 구워 캐시했다: `backend.py:3926-3960`).
    ★캐시는 보관함 안 `.thumbs/` 에 둔다. 점으로 시작하는 것은 목록에서 통째로 빠지므로
      (`keep._visible`) 캐시 webp 가 보관한 그림인 척 뜨지 않는다.
    ★`def` 로 둔다 (`async def` 아님) — LANCZOS 축소는 CPU 일이라 async 안에서 하면
      그동안 서버 전체가 멈춘다. FastAPI 는 `def` 를 스레드풀로 돌린다."""
    try:
        p = keep.safe_folder(KEEP_DIR, rel)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not p.is_file():
        raise HTTPException(404, "not found")
    # ★여기는 `immutable` 을 안 붙인다 — 보관함은 이름을 바꿀 수 있어서 같은 주소가
    #   다른 그림을 가리킬 수 있다 (생성물은 매번 새 파일명이라 붙여도 됐다).
    # ★캐시 자리는 `keep.thumb_path` 하나가 정한다 — 보관할 때 미리 굽는 쪽(`keep.bake_thumb`)과
    #   같은 이름이어야 한다. 여기서 따로 셈하면 캐시가 두 벌이 된다.
    t = thumbs.derive(p, keep.thumb_path(KEEP_DIR, rel))
    return FileResponse(t or p)


@app.get("/api/keep/file/{rel:path}")
async def keep_file(rel: str):
    from fastapi.responses import FileResponse

    p = keep.safe_folder(KEEP_DIR, rel)
    if not p.is_file():
        raise HTTPException(404, "not found")
    return FileResponse(p)


@app.get("/api/keep/meta")
async def keep_meta(file: str):
    p = keep.safe_folder(KEEP_DIR, file)
    if not p.is_file():
        raise HTTPException(404, "not found")

    def read():
        m = meta.read(p) or {}
        # ★구조는 **출처**의 기록에 있다 (`_env_at`) — 메타데이터가 없는 그림에는 얹지 않는다
        return _with_env(m, _env_at(p)) if m else m

    return {"meta": await asyncio.to_thread(read)}


@app.get("/api/keep/origin")
async def keep_origin(file: str):
    """이 보관 그림이 **어디서 왔나** — 갤러리의 「새 탭으로 복제」가 그때 구조를 찾는 실마리
    (`keep.origin_of` 주석). 모르면 `null`."""
    return {"origin": keep.origin_of(KEEP_DIR, file)}


# ── 보조 도구 ─────────────────────────────────────────────────
# ★셋은 **보는 대상이 다르다**: 갤러리=골라 둔 것 · 파일 관리=아웃풋 폴더 그대로 ·
#   EXIF/변환=밖에서 온 것까지. 그래서 경로 기준도 다르다 (files.py 머리 주석).


class ToolItem(BaseModel):
    """손볼 그림 하나. 셋 중 하나로 온다 — 절대 경로·아웃풋 상대 경로·base64."""

    name: str = ""
    path: str | None = None
    rel: str | None = None
    data: str | None = None
    #: ★`/api/tools/meta` 에서만 뜻이 있다 — 켜면 **원본 바이트**(base64)와 바이브 인코딩까지
    #  함께 준다. 드롭 가져오기가 켠다 (`tools.read_meta` 의 ★주). EXIF 리더는 안 켠다.
    full: bool = False


class ToolConvert(BaseModel):
    items: list[ToolItem] = []
    fmt: str = "png"
    quality: int = 95
    strip_metadata: bool = False
    prefix: str | None = None
    start: int = 1
    pad: int = 3
    dest: str = ""
    open_folder: bool = False
    #: 저장 자리 — `overwrite` · `sub` · `folder` (`tools.MODES`)
    mode: str = "sub"


@app.post("/api/tools/convert")
async def tools_convert(body: ToolConvert):
    """변환·일괄 이름 바꾸기.

    ★★`mode` 가 `overwrite` 일 때만 원본이 자리를 내준다 — 그때도 **지우지 않고
      휴지통으로** 보낸다 (`tools.convert` 의 ★주). 나머지 둘은 새 파일만 만든다."""
    if not body.items:
        raise HTTPException(400, "그림이 없습니다")
    try:
        out = tools_mod.convert(
            WS_ROOT,
            [i.model_dump() for i in body.items],
            body.fmt,
            body.quality,
            body.strip_metadata,
            body.prefix,
            body.start,
            body.pad,
            body.dest,
            body.open_folder,
            body.mode,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    _announce_rewrite([Path(r["dir"]) / r["saved"] for r in out["results"] if r.get("replaced")])
    return out


class ToolDest(BaseModel):
    items: list[ToolItem] = []
    mode: str = "sub"
    dest: str = ""


@app.post("/api/tools/convert-dest")
async def tools_convert_dest(body: ToolDest):
    """지금 옵션으로 결과가 쓰일 폴더 — 화면의 「저장될 위치」 (사용자 지시 2026-09-07).
    ★변환과 **같은 함수**(`tools.dest_dir`)라 보여 준 자리와 실제 자리가 같다. 만들지는 않는다."""
    d = tools_mod.dest_dir(WS_ROOT, [i.model_dump() for i in body.items], body.mode, body.dest)
    return {"dir": str(d) if d is not None else None}


class ToolProbe(BaseModel):
    items: list[ToolItem] = []


@app.post("/api/tools/probe")
async def tools_probe(body: ToolProbe):
    """변환 목록의 썸네일·크기 — ★**서버가 줄여서 준다.** 앱에는 경로만 오므로
    화면이 그 파일을 가리킬 주소가 없다 (`tools.probe` 주석)."""
    return tools_mod.probe(WS_ROOT, [i.model_dump() for i in body.items])


class PickDir(BaseModel):
    """폴더 찾기 창을 띄울 때 **맨 앞에 세울 자리** (첫 그림이 있는 폴더)"""

    start: str = ""


@app.post("/api/files/pick-dir")
def files_pick_dir(body: PickDir):
    """윈도우 **폴더 찾기** 창 (`files.pick_dir` 의 ★주).

    ★`def` 다 (async 아님) — 창이 닫힐 때까지 기다리는 호출이라 스레드풀에서 돌아야
      그동안 서버가 다른 요청을 받는다.
    ★취소하면 `dir: null` — 그때는 부르는 쪽이 아무것도 안 바꾼다.
    ★★**못 띄운 것은 취소가 아니다** — 까닭을 실어 거절한다 (`files.pick_dir` 의 ★★주).
      둘을 `null` 하나로 뭉뚱그리는 바람에, 창이 아예 안 뜨는 동안 화면이 아무 말도 못 했다."""
    try:
        return {"dir": files.pick_dir(body.start)}
    except OSError as e:
        raise HTTPException(500, str(e))


@app.post("/api/tools/read")
async def tools_read(body: ToolItem):
    """앱 창에 떨군 파일 하나를 통째로 (`tools.read_dropped` 주석).
    ★저장하지 않는다. 읽어서 돌려주고 끝이다."""
    try:
        return tools_mod.read_dropped(WS_ROOT, body.model_dump())
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e)) from e


@app.post("/api/tools/meta")
async def tools_meta(body: ToolItem):
    """★**밖에서 가져온 그림**도 읽는다. 저장하지 않는다 — 읽고 버린다.
    ★앱이 만든 그림(워크스페이스·보관함)이면 구조도 얹는다 (`_env_at`) — 밖의 그림이면 메타데이터뿐이다."""
    it = body.model_dump()
    try:
        m = tools_mod.read_meta(WS_ROOT, it)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))
    src = tools_mod._src_of(WS_ROOT, it)
    if src is not None and m.get("kind"):
        _with_env(m, await asyncio.to_thread(_env_at, src))
    return {"meta": m}


@app.post("/api/tools/meta-upload")
async def tools_meta_upload(file: UploadFile = File(...)):
    """경로를 모르는 곳(브라우저)에서 떨군 그림 — 바이트를 그대로 받는다."""
    data = await file.read()
    env: dict = {}
    return {"meta": meta.normalize(meta.read_raw(data, into=env), None, env.get("Source", "")) or {}}


# ── 검열 ──────────────────────────────────────────────────────
# ★모델은 **앱에 들어 있다** (models/censor/*.onnx). 받아 오는 경로가 없다 — censor.py 머리 주석.


class CensorSource(BaseModel):
    """검열할 그림 하나. 도구와 같은 세 갈래로 받는다 (밖에서 떨군 것도 된다)."""

    workspace: str | None = None
    file: str | None = None     # 워크스페이스 안 상대 경로
    rel: str | None = None      # 아웃풋 루트 기준
    path: str | None = None     # 절대 경로 (창에 떨군 파일)
    data: str | None = None     # base64


class CensorDetect(CensorSource):
    model: str | None = None
    targets: list[str] | None = None
    label_conf: dict[str, float] = {}
    default_conf: float = 0.25
    return_all: bool = False


class CensorApply(CensorSource):
    """가린 그림을 **화면이 구워서** 올린다.

    ★★가리는 일은 화면이 한다 (`src/lib/censorRender.ts`). 서버는 **받은 바이트를 적을
      뿐**이고, 어떻게 가릴지를 정하는 값(방식·부드럽게·모자이크…)은 여기 오지 않는다.
      까닭은 `backend/censor.py` 끝의 ★★주에 있다 — 렌더러를 두 벌 두지 않기 위해서다."""

    #: 화면이 원본 크기로 구운 PNG (data URL 이거나 맨 base64)
    image: str = ""
    suffix: str = "_censored"
    # ★결과를 둘 폴더 (아웃풋 루트 기준). 비면 원본 옆에 둔다. v2 의 `censored` 폴더 자리다
    dest: str | None = None
    #: 저장 자리 — **일괄변환과 같은 세 갈래**다 (`tools.MODES`, 사용자 지시 2026-09-04).
    #  `overwrite` 원본 자리에 (옛 파일은 휴지통) · `sub` 첫 그림 아래 `output/` · `folder` 고른 폴더.
    #  ★`sub`·`folder` 의 실제 폴더는 화면이 `dest` 로 준다 — 어느 것이 「첫 그림」인지는
    #    한 장씩 오는 이 창구가 알 수 없기 때문이다 (일괄변환은 목록을 통째로 받는다).
    mode: str = ""
    # 밖에서 떨군 그림에는 원본 경로가 없다. 저장할 이름을 화면이 준다
    name: str | None = None


class CensorImage(CensorSource):
    """원본을 **그대로** 돌려준다 (밖에서 떨군 그림은 화면에 주소가 없다).

    ★가리지 않는다. 화면이 이것을 캔버스에 깔고 그 위에 직접 그린다."""

    max_side: int = 0


def _censor_open(b: CensorSource):
    """세 갈래 중 하나로 그림을 연다. 함께 **원본 자리**도 돌려준다 (저장할 곳을 알기 위해)."""
    if b.workspace and b.file:
        p = store.file_path(b.workspace, b.file)
        if not p:
            raise HTTPException(404, "그림을 찾지 못했습니다")
        return Image.open(p), p
    if b.rel:
        try:
            p = files.under(WS_ROOT, b.rel)
        except ValueError as e:
            raise HTTPException(400, str(e))
        if not p.is_file():
            raise HTTPException(404, "그림을 찾지 못했습니다")
        return Image.open(p), p
    if b.path:
        p = Path(b.path)
        if not p.is_file():
            raise HTTPException(404, "그림을 찾지 못했습니다")
        return Image.open(p), p
    if b.data:
        raw = b.data.split(",", 1)[-1]
        return Image.open(io.BytesIO(base64.b64decode(raw))), None
    raise HTTPException(400, "그림이 없습니다")


# ── 태거 (WD eva02) — 그림에서 재현 태그를 뽑는다 (사용자 승인 2026-08-29) ──
class TaggerRun(CensorSource):
    """★검열과 같은 세 갈래다 — 보조도구의 Tagger 탭은 **밖에서 떨군 그림**도 받는다
    (사용자 지시 2026-08-29: *"아무 이미지나 태거 돌리게"*)."""


@app.get("/api/tagger/status")
async def tagger_status():
    """모델이 있나 · 내려받는 중인가 (진행 바이트 포함)."""
    return tagger.status()


@app.post("/api/tagger/cancel")
async def tagger_cancel():
    """받던 것을 그만둔다 (사용자 지시 2026-08-29)."""
    return tagger.cancel_download()


@app.post("/api/tagger/download")
async def tagger_download():
    """모델 내려받기 시작 (백그라운드) — 진행은 status 를 폴링한다."""
    return tagger.start_download()


# ── 만화 글꼴 — 처음 쓸 때 받는다 (설계 `docs/comic-editor-design.md` 9-3, `comicfonts.py`) ──

@app.get("/api/comic-fonts")
async def comic_fonts_status():
    """받아 둔 판·글꼴 목록 · 받는 중인가 (진행 바이트 포함)"""
    return comicfonts.status()


@app.post("/api/comic-fonts/ensure")
async def comic_fonts_ensure():
    """없거나 판이 올랐으면 백그라운드로 받는다 — 만화 페이지 캔버스가 있을 때 화면이 부른다"""
    return comicfonts.ensure()


@app.get("/api/comic-fonts/file/{rel:path}")
async def comic_fonts_file(rel: str):
    p = comicfonts.file_path(rel)
    if p is None:
        raise HTTPException(404, "없는 글꼴입니다")
    kind = {".otf": "font/otf", ".ttf": "font/ttf", ".woff2": "font/woff2", ".woff": "font/woff"}.get(p.suffix.lower(), "application/octet-stream")
    return FileResponse(p, media_type=kind, headers={"Cache-Control": "max-age=86400"})


@app.post("/api/tagger/run")
def tagger_run(body: TaggerRun):
    """태그 뽑기. ★`def` 다 — ONNX 추론이 수 초를 쥔다 (censor 와 같은 규칙).

    `preview` 도 함께 준다 — 밖에서 떨군 그림은 화면에 가리킬 주소가 없다 (EXIF 리더와 같다)."""
    img, _ = _censor_open(body)
    try:
        out = tagger.run(img)
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    out["preview"] = tools_mod.thumb_image(img, tools_mod.PREVIEW_MAX)
    return out


# ── 번역 (v2 번역 모드 이식, 사용자 지시 2026-08-29) — 화면이 못 나가니 여기서 대신 부른다 ──
class TranslateReq(BaseModel):
    text: str
    sl: str = "en"
    tl: str = "ko"


@app.post("/api/translate")
async def translate_text(body: TranslateReq):
    """태그 하나를 번역한다. ★실패는 502 로 말한다 — 원문을 돌려주면 「안 되는데 조용하다」가 된다."""
    try:
        return {"text": await translate_mod.translate(body.text, body.sl, body.tl)}
    except Exception as e:  # noqa: BLE001 — 바깥 서비스라 무엇이 올지 모른다
        raise HTTPException(502, f"번역 실패: {e}")


@app.get("/api/censor/models")
def censor_models():
    """번들된 모델 목록. ★`def` 다 — 클래스 이름을 읽으려면 세션을 만들어야 해서(첫 호출 ~1초, 디스크가
    차가우면 더), `async` 로 두면 그동안 서버 전체가 멈춘다 (`censor.warm` 의 ★★주).
    ★못 연 모델은 `error` 를 들고 간다 — 로그에도 남긴다 (제보를 받았을 때 볼 자리)."""
    models = censor.models()
    for m in models:
        if m["error"]:
            say("warn", "censor", f"{m['file']} 을 못 열었습니다: {m['error']}")
    return {"models": models}


@app.post("/api/censor/detect")
def censor_detect(body: CensorDetect):
    """가릴 곳 찾기. ★그림을 **고치지 않는다** — 좌표만 돌려준다.

    ★`def` 다 (async 아님). ONNX 추론은 장당 0.4초(XL 은 4초)를 CPU 로 쥔다. async 로 두면
      「전체 검열」이 도는 동안 서버 전체가 멈춘다."""
    im, _ = _censor_open(body)
    try:
        dets = censor.detect(
            im, body.model, body.targets, body.label_conf, body.default_conf, body.return_all
        )
    except FileNotFoundError as e:
        raise HTTPException(503, str(e))
    return {"detections": dets, "width": im.width, "height": im.height}


@app.post("/api/censor/image")
def censor_image(body: CensorImage):
    """원본 한 장을 화면에 넘긴다 (떨군 그림·워크스페이스 밖의 그림용).

    ★아웃풋 안의 그림은 이 경로로 안 온다 — 화면이 `/api/file` 주소를 바로 가리킨다."""
    im, _ = _censor_open(body)
    w, h = im.width, im.height
    out = im
    if body.max_side and max(w, h) > body.max_side:
        r = body.max_side / max(w, h)
        out = im.resize((max(1, int(w * r)), max(1, int(h * r))), Image.LANCZOS)
    buf = io.BytesIO()
    # ★알파를 남긴다 (`tools.thumb_image` 의 ★★주) — 떼면 투명 경계가 색 노이즈로 덮인다
    tools_mod.keep_alpha(out).save(buf, format="WEBP", quality=92)
    return {
        "image": "data:image/webp;base64," + base64.b64encode(buf.getvalue()).decode(),
        "width": w,
        "height": h,
    }


def _censor_pack(rendered: bytes, src: Path | None) -> tuple[bytes, str, str]:
    """화면이 구운 PNG 를 **저장할 형식으로 다시 압축한다** → (바이트, 형식, 확장자).

    ★★사용자 지적 2026-09-06: *"검열 완료된 이미지의 용량이 너무 큰데"*. 캔버스 `toBlob` 의 PNG 는 **RGBA
      4채널에 빠른 압축**이라 같은 그림을 RGB 로 다시 압축한 것보다 1.8배쯤 크다 (합성 832×1216 실측:
      4.08MB → 2.33MB, 픽셀은 그대로). 덮개는 원본 위에 합성된 것이라 알파가 전부 255 다 — 떼어도 잃는 것이
      없다. 알파가 하나라도 255 가 아니면(투명 원본) 그대로 둔다.
    ★원본이 JPEG 면 JPEG 품질 95 로 (v2 `renderCensoredImageOnCanvas` 와 같다 — jpg 원본을 PNG 로 내면
      용량이 몇 배로 분다). WebP 원본은 WebP(무손실, `meta.write` 규칙). 그 밖은 PNG."""
    img = Image.open(io.BytesIO(rendered))
    if img.mode == "RGBA" and img.getchannel("A").getextrema()[0] == 255:
        img = img.convert("RGB")
    elif img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGB")
    ext = (src.suffix.lower() if src else "") or ".png"
    if ext in (".jpg", ".jpeg"):
        fmt, ext = "JPEG", ".jpg"
        if img.mode == "RGBA":
            img = img.convert("RGB")
    elif ext == ".webp":
        fmt = "WEBP"
    else:
        fmt, ext = "PNG", ".png"
    out = io.BytesIO()
    if fmt == "JPEG":
        img.save(out, format="JPEG", quality=95)
    elif fmt == "WEBP":
        img.save(out, format="WEBP", lossless=True)
    else:
        img.save(out, format="PNG")
    return out.getvalue(), fmt, ext


@app.post("/api/censor/apply")
def censor_apply(body: CensorApply):
    """가린 그림을 저장한다. 자리는 `mode` 가 정한다 (일괄변환과 같은 세 갈래).

    ★★**덮어쓰기가 생겼다** (사용자 지시 2026-09-04: *"저장 방식을 파일 일괄변환이랑 동일한
      선택지를 고를 수 있게"*). 여기 있던 *"덮어쓰기 경로를 만들지 말 것 — 생성물은 Anlas 가
      든 원본이다"* 는 그 지시로 걷혔다. 대신 **지우지 않는다** — 옛 파일은 휴지통으로 가고
      (`tools.retire`), 물러날 자리가 없으면 덮어쓰기를 **하지 않고 세운다.**
    ★박스가 **0개여도 저장한다.** 일괄 저장에서 "찾은 게 없는 장"이 결과 폴더에서 빠지면
      그 폴더가 원본 묶음의 대역이 되지 못한다 (v2 `completeCensoring` 도 그대로 넘긴다).
    ★★**픽셀은 화면이 그려 보낸다.** 여기서 다시 그리지 않는다 (`CensorApply` 의 ★★주)."""
    # ★★연 그림은 **바로 닫는다.** 자리(`src`)만 쓰는데 열어 둔 채로 두면 윈도우가 파일을
    #   잡고 있어 **덮어쓰기가 휴지통으로 못 옮긴다** (실측 2026-09-04: WinError 32).
    _probe, src = _censor_open(body)
    _probe.close()
    raw_img = body.image.split(",", 1)[-1] if body.image else ""
    if not raw_img:
        raise HTTPException(400, "그린 그림이 없습니다")
    try:
        rendered = base64.b64decode(raw_img)
    except (binascii.Error, ValueError) as e:
        raise HTTPException(400, f"그림을 못 읽었습니다: {e}")
    # ★알파를 떼고 원본 형식으로 다시 압축한다 — 아래 어느 갈래도 브라우저 PNG 를 그대로 쓰지 않는다
    try:
        packed, fmt, ext = _censor_pack(rendered, src)
    except Exception as e:
        raise HTTPException(400, f"그림을 못 읽었습니다: {e}")

    # 어디에 둘까. 폴더를 골랐으면 거기, 아니면 원본 옆
    stem = Path(body.name).stem if body.name else (src.stem if src else "censored")
    folder = src.parent if src else WS_ROOT.resolve()
    # ★★**덮어쓰기** — 원본 자리에 같은 이름으로 선다 (꼬리표를 안 붙인다). 옛 파일은
    #   지우지 않고 휴지통으로 간다 (`tools._retire` 와 같은 규칙: 뿌리 안이면 앱 휴지통,
    #   밖이면 OS 휴지통). 물러날 자리가 없으면 **덮어쓰지 않고 세운다.**
    if body.mode == "overwrite":
        if src is None:
            raise HTTPException(400, "원본 자리를 모르는 그림은 덮어쓸 수 없습니다. 저장 폴더를 정해 주세요.")
        dst = src.parent / f"{src.stem}{ext}"
        # ★생성 설정은 **물러나기 전에** 읽어 둔다 (휴지통으로 간 뒤에는 못 읽는다)
        try:
            old_bytes = src.read_bytes()
            # ★★`with` 로 **반드시 닫는다** — 안 닫으면 윈도우가 파일을 잡고 있어 휴지통으로
            #   못 옮긴다 (실측 2026-09-04: WinError 32 로 덮어쓰기가 통째로 실패했다)
            with Image.open(io.BytesIO(old_bytes)) as _im:
                keep_meta = (meta.read_raw(old_bytes), dict(_im.info))
        except Exception:
            keep_meta = None
        gone = [q for q in {src, dst} if q.exists()]
        if gone and not tools_mod.retire(WS_ROOT, gone):
            raise HTTPException(400, "옛 파일을 휴지통으로 못 보내 덮어쓰기를 멈췄습니다.")
        try:
            if keep_meta is None:
                raise ValueError("옮길 설정이 없다")
            dst.write_bytes(meta.write(packed, keep_meta[0], fmt, 95, keep_meta[1]))
        except Exception:
            dst.write_bytes(packed)
        _announce_rewrite([dst])
        root = WS_ROOT.resolve()
        rel = dst.relative_to(root) if str(dst).startswith(str(root)) else dst
        return {"file": str(rel).replace("\\", "/"), "name": dst.name}
    if body.dest is not None:
        # ★★**절대 경로면 그대로 쓴다** (일괄변환 `tools.convert` 와 같은 규칙). 「저장 폴더 지정」은 윈도우
        #   폴더 찾기로 고른 절대 경로이고, 밖에서 가져온 그림의 `output/` 하위도 절대 경로다 — 루트 안만
        #   받던 때는 그 둘이 전부 400 이었다 (사용자 제보 2026-09-06: "검열 완료를 누르면 아무 파일도
        #   안 뜨고 어디에도 저장 안 됨"). 상대 경로는 예전대로 아웃풋 루트 아래.
        p = Path(body.dest)
        if p.is_absolute():
            folder = p
        else:
            try:
                folder = files.under(WS_ROOT, body.dest)
            except ValueError as e:
                raise HTTPException(400, str(e))
        folder.mkdir(parents=True, exist_ok=True)
    if src is None and not body.name:
        # 갈 곳도 이름도 없다. 옛 계약대로 바이트로 돌려준다
        return {"image": "data:image/png;base64," + base64.b64encode(packed).decode()}

    dst = folder / f"{stem}{body.suffix}{ext}"
    n = 2
    while dst.exists():
        dst = folder / f"{stem}{body.suffix}_{n}{ext}"
        n += 1
    # ★생성 설정을 데려간다 — 검열본에서도 재생성할 수 있어야 한다
    try:
        if src is None:
            raise ValueError("원본 파일이 없다")
        raw = meta.read_raw(src.read_bytes())
        dst.write_bytes(meta.write(packed, raw, fmt, 95, dict(Image.open(src).info)))
    except Exception:
        dst.write_bytes(packed)
    root = WS_ROOT.resolve()
    rel = dst.relative_to(root) if str(dst).startswith(str(root)) else dst
    return {"file": str(rel).replace("\\", "/"), "name": dst.name}


# ── 이미지 편집 — 합성한 그림을 저장한다 (사용자 지시 2026-09-22) ──────────────
class EditSave(BaseModel):
    """이미지 편집 모드가 **합성해 구운** 그림을 저장한다. ★서버는 받은 바이트를 적을 뿐이다 (검열과 같다:
    레이어·변형·보정은 전부 화면이 하고, 여기에는 결과 픽셀만 온다).

    ★★**메타데이터를 남기지 않는다** (사용자 결정 2026-09-22). 편집본은 생성물이 아니라 재현할 설정이 없고,
      원본 레이어의 알파에 심긴 스텔스 비트가 합성에 그대로 실려 올 수 있으므로 `meta.strip` 으로 **언제나**
      민다 (tEXt·EXIF·알파 LSB). 브라우저 PNG 에 tEXt 가 없다고 건너뛰지 말 것.
    ★형식은 **PNG·WebP(무손실) 둘뿐**이다 — 생성 옵션의 저장 형식과 같다 (`OptionsPanel`). 품질 칸은 없다.
    ★자리는 일괄 변환·검열과 같은 세 갈래다 (`tools.MODES`). `sub`·`folder` 의 실제 폴더는 화면이 `dest` 로
      준다 (검열 `CensorApply` 와 같은 이유: 어느 것이 「첫 그림」인지는 한 장씩 오는 창구가 모른다)."""

    #: 화면이 문서 크기로 구운 PNG (data URL 이거나 맨 base64, RGBA)
    image: str = ""
    #: 원본 파일 이름 — 줄기를 따서 `<줄기>_edit.png` 로 짓는다. 없으면 `edit`
    name: str = ""
    fmt: str = "png"
    mode: str = "sub"
    dest: str | None = None
    #: 원본 자리 — 덮어쓰기가 물러나게 할 파일 (아웃풋 루트 기준 `rel` 이거나 절대 경로 `path`)
    rel: str | None = None
    path: str | None = None
    suffix: str = "_edit"


def _edit_src(b: EditSave) -> Path | None:
    """원본 자리 (있으면). ★루트 밖은 `rel` 로 못 가리킨다 (`files.under` 가 막는다)."""
    if b.rel:
        try:
            p = files.under(WS_ROOT, b.rel)
        except ValueError as e:
            raise HTTPException(400, str(e))
        return p if p.is_file() else None
    if b.path:
        p = Path(b.path)
        return p if p.is_file() else None
    return None


def _edit_out(dst: Path) -> dict:
    """저장한 자리를 화면 계약대로 — 루트 안이면 아웃풋 루트 기준 상대 경로, 밖이면 절대 경로 (검열과 같다)"""
    root = WS_ROOT.resolve()
    rel = dst.relative_to(root) if str(dst).startswith(str(root)) else dst
    return {"file": str(rel).replace("\\", "/"), "name": dst.name}


@app.post("/api/edit/save")
def edit_save(body: EditSave):
    """편집 결과를 적는다. ★★픽셀은 화면이 그려 보낸다 — 여기서 다시 그리지 않는다.

    · overwrite  원본 자리에 같은 줄기로. 옛 파일은 지우지 않고 휴지통으로 (`tools.retire`: 루트 안은 앱 휴지통,
                 밖은 OS 휴지통). 물러날 자리가 없으면 **덮어쓰지 않고 세운다.**
    · sub·folder 화면이 준 폴더(`dest`)에 `<줄기>_edit.<ext>` 로. 겹치면 `_2`·`_3` 을 붙인다 (덮지 않는다)."""
    raw = body.image.split(",", 1)[-1] if body.image else ""
    if not raw:
        raise HTTPException(400, "저장할 그림이 없습니다")
    try:
        rendered = base64.b64decode(raw)
    except (binascii.Error, ValueError) as e:
        raise HTTPException(400, f"그림을 못 읽었습니다: {e}")
    fmt = "WEBP" if str(body.fmt).lower() == "webp" else "PNG"
    ext = ".webp" if fmt == "WEBP" else ".png"
    try:
        packed = meta.strip(rendered, fmt)
    except Exception as e:
        raise HTTPException(400, f"그림을 못 읽었습니다: {e}")
    if body.mode not in tools_mod.MODES:
        raise HTTPException(400, f"모르는 저장 방식입니다: {body.mode}")
    src = _edit_src(body)
    stem = Path(body.name).stem if body.name else (src.stem if src else "edit")

    if body.mode == "overwrite":
        if src is None:
            raise HTTPException(400, "원본 자리를 모르는 그림은 덮어쓸 수 없습니다. 저장 폴더를 정해 주세요.")
        dst = src.parent / f"{src.stem}{ext}"
        gone = [q for q in {src, dst} if q.exists()]
        if gone and not tools_mod.retire(WS_ROOT, gone):
            raise HTTPException(400, "옛 파일을 휴지통으로 못 보내 덮어쓰기를 멈췄습니다.")
        dst.write_bytes(packed)
        _announce_rewrite([dst])
        return _edit_out(dst)

    if not body.dest:
        raise HTTPException(400, "저장할 폴더를 골라 주세요.")
    p = Path(body.dest)
    if p.is_absolute():
        folder = p
    else:
        try:
            folder = files.under(WS_ROOT, body.dest)
        except ValueError as e:
            raise HTTPException(400, str(e))
    folder.mkdir(parents=True, exist_ok=True)
    dst = folder / f"{stem}{body.suffix}{ext}"
    n = 2
    while dst.exists():
        dst = folder / f"{stem}{body.suffix}_{n}{ext}"
        n += 1
    dst.write_bytes(packed)
    return _edit_out(dst)


class EditPages(BaseModel):
    """만화 페이지 여러 장을 **한 번에** 내보낸다 (설계 11번). 화면이 캔버스마다 구운 PNG 를 이름 차례대로 보낸다.
    ★메타데이터는 한 장 저장과 같은 이유로 언제나 민다. ★덮어쓰지 않는다 — 이름이 겹치면 묶음 이름에 `_2`·`_3` 을 붙인다."""

    images: list[str] = []
    #: 묶음 이름 — 낱장은 `<이름>_01.png` …, ZIP·PDF 는 `<이름>.zip` · `<이름>.pdf`
    base: str = "page"
    #: png · webp · zip(안은 PNG) · pdf
    fmt: str = "png"
    dest: str = ""


def _edit_folder(dest: str) -> Path:
    """저장 폴더 — 절대 경로면 그대로, 아니면 아웃풋 루트 안 (한 장 저장과 같은 규칙)"""
    if not dest:
        raise HTTPException(400, "저장할 폴더를 골라 주세요.")
    p = Path(dest)
    if p.is_absolute():
        folder = p
    else:
        try:
            folder = files.under(WS_ROOT, dest)
        except ValueError as e:
            raise HTTPException(400, str(e))
    folder.mkdir(parents=True, exist_ok=True)
    return folder


@app.post("/api/edit/export-pages")
def edit_export_pages(body: EditPages):
    if not body.images:
        raise HTTPException(400, "내보낼 페이지가 없습니다")
    fmt = str(body.fmt).lower()
    if fmt not in ("png", "webp", "zip", "pdf"):
        raise HTTPException(400, f"모르는 형식입니다: {body.fmt}")
    base = safe_name(Path(body.base or "page").stem) or "page"
    folder = _edit_folder(body.dest)
    pages: list[bytes] = []
    for i, img in enumerate(body.images):
        raw = img.split(",", 1)[-1]
        try:
            pages.append(base64.b64decode(raw))
        except (binascii.Error, ValueError) as e:
            raise HTTPException(400, f"{i + 1}쪽 그림을 못 읽었습니다: {e}")
    n = len(pages)
    width = max(2, len(str(n)))
    names = lambda stem, ext: [f"{stem}_{str(k + 1).zfill(width)}{ext}" for k in range(n)]  # noqa: E731
    # 묶음 이름 — 하나라도 겹치면 통째로 다음 번호로 (덮어쓰지 않는다, 낱장 사이에 옛 파일이 끼지 않게)
    def free(check) -> str:
        stem, k = base, 2
        while check(stem):
            stem = f"{base}_{k}"
            k += 1
        return stem

    try:
        if fmt in ("png", "webp"):
            kind = "WEBP" if fmt == "webp" else "PNG"
            ext = "." + fmt
            stem = free(lambda st: any((folder / nm).exists() for nm in names(st, ext)))
            out = []
            for data, nm in zip(pages, names(stem, ext)):
                (folder / nm).write_bytes(meta.strip(data, kind))
                out.append(folder / nm)
        elif fmt == "zip":
            import zipfile

            stem = free(lambda st: (folder / f"{st}.zip").exists())
            dst = folder / f"{stem}.zip"
            with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
                for data, nm in zip(pages, names(stem, ".png")):
                    z.writestr(nm, meta.strip(data, "PNG"))
            out = [dst]
        else:
            stem = free(lambda st: (folder / f"{st}.pdf").exists())
            dst = folder / f"{stem}.pdf"
            ims = []
            for data in pages:
                im = Image.open(io.BytesIO(data))
                # PDF 에는 알파가 없다 — 흰 종이 위에 얹는다
                bg = Image.new("RGB", im.size, (255, 255, 255))
                bg.paste(im.convert("RGBA"), mask=im.convert("RGBA").split()[-1])
                ims.append(bg)
            ims[0].save(dst, "PDF", save_all=True, append_images=ims[1:], resolution=200.0)
            out = [dst]
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"내보내지 못했습니다: {e}")
    return {"files": [_edit_out(q)["file"] for q in out], "dir": str(folder)}


# ── 만화 효과음 — 사용자가 더한 문구 (설계 7번: 앱 번들 문구 모음 + `data/` 아래 내 문구) ──
SFX_PHRASES = DATA_DIR / "sfx-phrases.json"


class SfxPhrases(BaseModel):
    items: list[dict] = []


@app.get("/api/edit/sfx-phrases")
def sfx_phrases():
    if not SFX_PHRASES.is_file():
        return {"items": []}
    try:
        return {"items": json.loads(SFX_PHRASES.read_text("utf-8")).get("items", [])}
    except Exception as e:  # noqa: BLE001
        print(f"[효과음 문구] 못 읽음: {e}")
        return {"items": []}


@app.put("/api/edit/sfx-phrases")
def sfx_phrases_put(body: SfxPhrases):
    items = [{"text": str(x.get("text", ""))[:60]} for x in body.items if str(x.get("text", "")).strip()][:500]
    tmp = SFX_PHRASES.with_suffix(".tmp")
    tmp.write_text(json.dumps({"items": items}, ensure_ascii=False, indent=2), "utf-8")
    tmp.replace(SFX_PHRASES)
    return {"items": items}


# ── 이미지 편집 — 열어 둔 캔버스를 재실행 뒤에도 남긴다 (사용자 지시 2026-09-22) ──
# 화면(`src/editor/persist.ts`)이 레이어 픽셀을 PNG 한 장씩 `data/editor/<캔버스>/<키>.png` 로 올리고, 나머지(이름·크기·
# 레이어 메타·원본 자리·고른 것)를 `state.json` 으로 통째로 적는다. ★서버는 셈을 안 한다 — 받은 것을 적고, 안 쓰는 것을 치울 뿐이다.
EDIT_DIR = DATA_DIR / "editor"


def _edit_id(s: str) -> str:
    """캔버스·픽셀 키 — 글자·숫자·`_`·`-` 만 (경로로 새어 나가지 못하게)"""
    s = str(s or "")
    if not s or len(s) > 64 or not all(ch.isalnum() or ch in "_-" for ch in s):
        raise HTTPException(400, f"잘못된 id 입니다: {s[:40]}")
    return s


class EditState(BaseModel):
    docs: list[dict] = []
    cur: str | None = None
    #: 캔버스마다 **지금 쓰는 픽셀 키** (현재 레이어 + 이력) — 없는 것은 치운다
    keep: dict[str, list[str]] = {}


@app.get("/api/edit/state")
def edit_state():
    p = EDIT_DIR / "state.json"
    if not p.is_file():
        return {"docs": [], "cur": None}
    try:
        got = json.loads(p.read_text("utf-8"))
        return {"docs": got.get("docs", []), "cur": got.get("cur")}
    except Exception as e:
        print(f"[편집 상태] 못 읽음: {e}")
        return {"docs": [], "cur": None}


@app.put("/api/edit/state")
def edit_state_put(body: EditState):
    """상태를 통째로 적는다. ★닫힌 캔버스의 픽셀 폴더는 **휴지통으로** (24시간 뒤 비운다 — 부팅 비우기 목록에 있다).
    열린 캔버스에서 이력 밖으로 밀린 픽셀은 그냥 지운다 — 사용자 파일이 아니라 작업 사본이고, 화면에도 더는 없다."""
    EDIT_DIR.mkdir(parents=True, exist_ok=True)
    ids = {_edit_id(d.get("id", "")) for d in body.docs}
    gone = [q.name for q in EDIT_DIR.iterdir() if q.is_dir() and q.name != trash.TRASH and q.name not in ids]
    if gone:
        trash.send_at(EDIT_DIR, gone)
    for did in ids:
        d = EDIT_DIR / did
        if not d.is_dir():
            continue
        keep = set(body.keep.get(did, []))
        for f in d.glob("*.png"):
            if f.stem not in keep:
                f.unlink(missing_ok=True)
    tmp = EDIT_DIR / "state.json.tmp"
    tmp.write_text(json.dumps({"docs": body.docs, "cur": body.cur}, ensure_ascii=False), "utf-8")
    tmp.replace(EDIT_DIR / "state.json")
    return {"ok": True}


@app.put("/api/edit/px/{doc}/{key}")
async def edit_px_put(doc: str, key: str, request: Request):
    d = EDIT_DIR / _edit_id(doc)
    d.mkdir(parents=True, exist_ok=True)
    data = await request.body()
    if not data:
        raise HTTPException(400, "빈 그림입니다")
    (d / f"{_edit_id(key)}.png").write_bytes(data)
    return {"ok": True}


@app.get("/api/edit/px/{doc}/{key}")
def edit_px(doc: str, key: str):
    p = EDIT_DIR / _edit_id(doc) / f"{_edit_id(key)}.png"
    if not p.is_file():
        raise HTTPException(404, "없는 그림입니다")
    return FileResponse(p, media_type="image/png", headers={"Cache-Control": "no-store"})


# ── 파일 관리 (아웃풋 폴더 트리) ────────────────────────────────


class FilesMove(BaseModel):
    files: list[str] = []
    dest: str = ""


class FilesName(BaseModel):
    path: str = ""
    name: str = ""


# ── 태그 색인 (backend/tagindex.py) — 보관함의 긍정 프롬프트 원문 ────────────────
# ★뿌리는 **보관함 하나**다. 예전에는 아웃풋 루트를 훑는 `/api/tags/*` 도 있었는데, 그것을
#   쓰던 생성 화면 옆 태그 서랍이 미완성인 채 잠겨 있다가 걷혔다 (사용자 지시 2026-09-21).
@app.get("/api/keep/tags/status")
async def keep_tags_status():
    return tagindex.status(KEEP_DIR)


@app.post("/api/keep/tags/index")
async def keep_tags_index():
    """보관함을 훑어 곁파일을 갱신한다 — 백그라운드. 진행은 `/api/keep/tags/status`."""
    return tagindex.start(KEEP_DIR)


@app.get("/api/keep/tags/data")
async def keep_tags_data():
    """곁파일 통째 — 태그 집계는 화면이 한다 (`tagindex` 머리 ★★주). 몇 MB 라 딴 실에서 읽는다."""
    return await asyncio.to_thread(tagindex.load, KEEP_DIR)


@app.get("/api/files/tree")
async def files_tree():
    return files.tree(WS_ROOT)


@app.get("/api/files/list")
async def files_list(folder: str = "", page: int = 1, limit: int = PAGE):
    try:
        return files.listdir(WS_ROOT, folder, page, limit)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/files/mkdir")
async def files_mkdir(body: FilesName):
    try:
        return files.mkdir(WS_ROOT, body.path, body.name)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/files/rename")
async def files_rename(body: FilesName):
    try:
        return files.rename(WS_ROOT, body.path, body.name)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/files/move")
async def files_move(body: FilesMove):
    try:
        return files.move(WS_ROOT, body.files, body.dest)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/files/delete")
async def files_delete(body: FilesMove):
    """★파일도 **폴더도** 휴지통을 거친다 (D7). 예전에는 폴더면 `rmtree` 였다."""
    try:
        return files.delete(WS_ROOT, body.files)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/files/restore")
async def files_restore(body: RestoreBody):
    try:
        return files.restore(WS_ROOT, body.entries)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/log/reveal")
async def log_reveal():
    """로그 파일을 탐색기에서 **고른 채로** 연다 (사용자 지시 2026-08-27, 제보용).

    ★자리를 화면에 적어 주지 않고 여기서 연다 — 경로를 읽어 손으로 찾아 들어가게 하면
      제보가 거기서 끊긴다.
    ★스레드에서 돈다 (`files_reveal` 의 ★★주와 같은 까닭)."""
    try:
        d = APP_DIR / "logs"
        d.mkdir(parents=True, exist_ok=True)  # ★손으로 띄운 백엔드에는 아직 없을 수 있다
        await asyncio.to_thread(files.reveal, d, "peropix.log")
        return {"ok": True}
    except Exception as e:
        say("error", "api", f"로그 열기 실패: {type(e).__name__}: {e}")
        raise HTTPException(500, str(e))


class OpenDir(BaseModel):
    path: str = ""


@app.post("/api/files/open-dir")
async def files_open_dir(body: OpenDir):
    """**절대 경로 폴더**를 탐색기로 연다 — 검열의 「폴더 열기」가 저장 자리(고른 폴더·밖에서 가져온 그림의
    `output/`)를 열 때. `files.reveal` 은 아웃풋 루트 안만 열어서 그 자리를 못 열었다.
    ★있는 폴더만, 절대 경로만 연다 (파일이나 상대 경로는 400). `files.open_dir` 의 주석이 말하는 「사용자가
      준 경로」란 자유 입력을 뜻한다 — 여기 오는 것은 OS 폴더 찾기로 고른 자리와 그림이 있는 폴더뿐이다."""
    p = Path(body.path)
    if not body.path or not p.is_absolute():
        raise HTTPException(400, "열 수 있는 폴더가 아닙니다")
    # ★★없는 자리면 **있는 데까지** 올라가 연다 (`files.reveal` 과 같은 규칙. 사용자 지적 2026-09-06:
    #   검열 후 탭에서 파일을 지운 뒤 「폴더 열기」가 400 이었다 — 표시된 경로가 사라졌어도 그 위는 열 수 있다)
    while not p.is_dir() and p.parent != p:
        p = p.parent
    if not p.is_dir():
        raise HTTPException(400, "열 수 있는 폴더가 아닙니다")
    await asyncio.to_thread(files.open_dir, p)
    return {"ok": True}


@app.post("/api/files/reveal")
async def files_reveal(body: FilesName):
    """탐색기에서 연다 — ★파일이면 고른 채로.

    ★★**스레드에서 돈다** (사용자 지적 2026-08-19: 누르면 앱 전체가 느려졌다).
      탐색기를 띄우는 것은 블로킹 호출이라, `async` 안에서 그대로 부르면 그동안
      **이벤트 루프가 통째로 멈춘다** — 생성 스트림도 진행률도 같이 멈춘다."""
    try:
        await asyncio.to_thread(files.reveal, WS_ROOT, body.path)
        return {"ok": True}
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.get("/api/files/img/{rel:path}")
async def files_img(rel: str):
    try:
        p = files.under(WS_ROOT, rel)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not p.is_file():
        raise HTTPException(404, "not found")
    return FileResponse(p, headers=REVALIDATE_IMG)


@app.get("/api/files/thumb/{rel:path}")
def files_thumb(rel: str):
    """파일 관리용 썸네일. ★캐시는 **그 워크스페이스 안**에 둔다 (사용자 지시 2026-08-08) —
    `workspaces/` 최상위에는 워크스페이스만 있어야 한다. rel 의 첫 칸이 워크스페이스다."""
    try:
        p = files.under(WS_ROOT, rel)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not p.is_file():
        raise HTTPException(404, "not found")
    head = rel.replace("\\", "/").split("/", 1)[0]
    t = thumbs.derive(p, WS_ROOT / head / ".thumbs" / thumbs.flat_name(rel))
    return FileResponse(t or p, headers=REVALIDATE_IMG)


# ── 플러그인 (`docs/plugin-design.md`) ─────────────────────────────
#: 사용자가 플러그인을 넣는 자리 — 앱 뿌리(사용자 영역)라 업데이트가 `app/` 을 갈아 끼워도 남는다
PLUGINS_DIR = APP_DIR / "plugins"
#: 플러그인이 함께 쓰는 자산 (`plug-app/` → `/plug/_app/`). ★**앱 것이다** — 앱 판과 짝이 맞아야 하고
#  인터넷 없이도 있어야 해서 앱과 함께 배포한다. 플러그인 코드는 앱에 담지 않는다 (사용자 결정 2026-09-10).
PLUG_APP_DIR = INNER_DIR / "plug-app"
#: 원격 목록 주소 — 설정 `plugin_registry` 로 바꾼다. 못 받으면 관리 화면이 그 까닭을 보여 준다
PLUGIN_REGISTRY = "https://raw.githubusercontent.com/mrm987/peropix-plugins/main/index.json"
# ★플러그인 파이썬이 앱 액션을 시키는 창구 — import 되기 **전에** 채운다
plugins_mod.host.tools = tools
plugins_mod.host.app_dir = APP_DIR
# ★★라우트를 다 만든 **뒤에** 붙인다 — 플러그인이 `/plug/<id>/…` 를 얻고, 앱 창구는 그대로다.
#   같은 프로세스라 KeyGate 도 그대로 지난다 (화면은 `/k/<열쇠>/plug/…` 로 부른다).
#: 꺼 둔 플러그인 id — 폴더는 그대로, 켤 때 붙이지 않는다 (관리 탭의 켜기/끄기, 사용자 지시 2026-09-08)
# ★★플러그인이 함께 쓰는 자산 — `/plug/_app/base.css`(앱과 같은 모양) · `/plug/_app/peropix.js`(앱 창구).
#   플러그인 페이지와 **같은 오리진**이라 한 줄 링크로 쓴다. `_` 로 시작해 플러그인 id 와 겹치지 않는다 (ID_RE).
plugins_mod.mount_shared(app, PLUG_APP_DIR)
PLUGINS = plugins_mod.load_all(app, PLUGINS_DIR, set(CONFIG.get("plugins_disabled") or []))


@app.get("/api/plugins")
async def plugins_list():
    """설치된 플러그인 — 캔버스 주소·확장 JS·기여 지점·못 읽은 까닭·켜짐. 화면의 플러그인 모드가 읽는다."""
    return {"dir": str(PLUGINS_DIR), "items": [p.info() for p in PLUGINS]}


class PluginEnabled(BaseModel):
    enabled: bool


@app.post("/api/plugins/{pid}/enabled")
async def plugins_set_enabled(pid: str, body: PluginEnabled):
    """켜기/끄기 — 설정에 적고 목록의 표시만 바꾼다. 실제로 붙이고 떼는 것은 다음에 켤 때다 (설치·삭제와 같다)."""
    if not plugins_mod.ID_RE.match(pid):
        raise HTTPException(400, "잘못된 id")
    off = [x for x in (CONFIG.get("plugins_disabled") or []) if x != pid]
    if not body.enabled:
        off.append(pid)
    CONFIG["plugins_disabled"] = off
    save_config(CONFIG)
    for p in PLUGINS:
        if p.id == pid:
            p.enabled = body.enabled
    return {"ok": True, "id": pid, "enabled": body.enabled}


@app.get("/api/plugins/registry")
async def plugins_registry():
    """받을 수 있는 것 — 번들(공식) + 원격 목록. `installed` 는 지금 `plugins/` 에 있는 판."""
    return await plugins_mod.registry(PLUGINS_DIR, str(CONFIG.get("plugin_registry") or PLUGIN_REGISTRY))


class PluginInstall(BaseModel):
    #: 번들·원격 목록의 id, 또는
    id: str = ""
    #: zip 주소 (직접 넣은 것)
    zip: str = ""
    sha256: str = ""


@app.post("/api/plugins/install")
async def plugins_install(body: PluginInstall):
    """★사용자가 누를 때만 돈다. 파일만 놓는다 — 붙는 것은 다음에 켤 때다 (답의 `restart`)."""
    r = await plugins_mod.install(PLUGINS_DIR, sys.executable, id=body.id.strip(), zip=body.zip.strip(),
                                  sha256=body.sha256.strip(), url=str(CONFIG.get("plugin_registry") or PLUGIN_REGISTRY))
    if not r.get("ok"):
        raise HTTPException(400, r.get("error", "설치 실패") + (f"\n{r['pip'][-600:]}" if r.get("pip") else ""))
    return r


@app.delete("/api/plugins/{pid}")
async def plugins_remove(pid: str):
    r = plugins_mod.remove(PLUGINS_DIR, pid)
    if not r.get("ok"):
        raise HTTPException(400, r.get("error", "삭제 실패"))
    return r


#: 실제로 잡을 포트를 껍데기에 알리는 줄의 머리. `src-tauri/src/backend.rs` 의 `PORT_MARK` 와 같아야 한다
PORT_MARK = "[backend] port = "


def pick_port(want: int, fallback: bool) -> int:
    """이번에 잡을 포트를 **여기서** 고른다 (사용자 제보 2026-09-29: 개발본이 「백엔드가 안 떴다」로 멈춤).

    ★★껍데기가 고르면 두 앱이 몇 초 차이로 켜질 때 둘 다 8770 을 고른다. 껍데기는 비어 있는지만 보고
      곧바로 놓는데, 파이썬이 실제로 잡는 것은 모듈을 다 읽은 뒤(수 초 뒤)라서 그 사이에 먼저 켠 쪽의
      파이썬이 잡는다 (실측: 설치본을 켜고 7초 뒤 켠 개발본이 WinError 10013 으로 멈췄다).
      여기서 고르면 고르는 것과 잡는 것 사이는 uvicorn 이 뜨는 잠깐뿐이다.
    ★기본 옵션 그대로 bind 해 본다. 남이 듣고 있으면 10048 로 막히고, 닫힌 연결(TIME_WAIT)은
      막지 않는다 (둘 다 실측).
    ★`fallback` 이 없으면 `want` 를 그대로 돌려준다. 못 잡으면 uvicorn 이 눈에 보이게 실패한다
      (QA 가 정해 둔 8771 · 판정이 띄운 서버가 그렇다)."""
    import socket

    for p in ((want, 0) if fallback else (want,)):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind(("127.0.0.1", p))
            return s.getsockname()[1]
        except OSError:
            continue
        finally:
            s.close()
    return want


def watch_parent() -> None:
    """껍데기가 죽으면 따라 내려간다 — ★맥에는 윈도우의 Job Object 가 없다 (`backend.rs` 의 `adopt_into_job`).

    ★부모가 사라지면 `getppid()` 가 다른 값(보통 1)으로 바뀐다. 2초마다 본다."""
    ppid = os.getppid()

    def loop() -> None:
        while True:
            time.sleep(2)
            if os.getppid() != ppid:
                os._exit(0)

    threading.Thread(target=loop, daemon=True, name="parent-watch").start()


def main():
    import uvicorn

    global CURRENT_PORT
    if sys.platform != "win32" and os.environ.get("PEROPIX_KEY"):
        watch_parent()  # ★껍데기가 띄웠을 때만 (열쇠는 껍데기만 넣는다)

    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8770)
    # ★껍데기가 넣는다. `--port` 가 차 있으면 빈 포트로 옮겨 간다 (`pick_port`)
    ap.add_argument("--port-fallback", action="store_true")
    args = ap.parse_args()
    CURRENT_PORT = pick_port(args.port, args.port_fallback)
    # ★★껍데기가 이 줄을 기다렸다가 화면에 주소를 알려 준다. 파이프라서 바로 흘려 보내야 한다
    print(f"{PORT_MARK}{CURRENT_PORT}", flush=True)
    # ★**여기부터가 진짜 서비스다** — 주소 파일은 이 표식이 있을 때만 쓰인다 (위 ★★주).
    #   리로드 워커는 환경을 물려받으므로 그쪽에서도 켜져 있다.
    os.environ["PEROPIX_SERVING"] = "1"
    # ★개발 중에는 **파이썬을 고치면 알아서 다시 뜬다** (사용자 지시 2026-08-08).
    #   예전엔 사이드카가 앱과 함께만 떠서, 백엔드를 고치면 앱을 통째로 재실행해야 했다.
    #   ★보는 곳은 `backend/` 와 `plugins/` 뿐이다 — 작업 폴더를 보게 두면 그림이 한 장 생길
    #     때마다 서버가 다시 뜬다. 감시는 `*.py` 만 보므로 색인·`_data` 는 건드려도 안 뜬다.
    #   ★★플러그인을 넣은 까닭 (사용자 지시 2026-09-12): 플러그인의 `engine.py`·`server.py` 를 고쳐도
    #     백엔드가 옛 판을 물고 있어, 화면만 새로 읽으면 **서버가 내려주는 값이 옛것 그대로**였다
    #     (굴리기의 신체·복장 스위치가 꺼진 채 눌러도 안 바뀌었다 — 슬롯 응답에 구역이 없었다).
    #   ★켜지는 것은 `PEROPIX_DEV_RELOAD` 가 있을 때뿐이다 (dev.bat · qa\host.cmd 가 넣는다).
    if os.environ.get("PEROPIX_DEV_RELOAD"):
        here = str(Path(__file__).resolve().parent)
        watch = [here]
        if PLUGINS_DIR.is_dir():
            watch.append(str(PLUGINS_DIR))
            # ★★**정션으로 붙인 플러그인은 실제 자리도 넣는다** (2026-09-12 실측: watchfiles 1.1.1 은
            #   링크 너머의 변경을 못 본다 — 링크를 지나는 경로로 건드려도 이벤트가 없고, 실제 폴더는 잡힌다).
            #   개발 중에는 `plugins/<id>` 를 제작자 저장소로 잇는 일이 흔하므로, 이게 없으면 감시가 절반만 돈다.
            for sub in PLUGINS_DIR.iterdir():
                if not sub.is_dir():
                    continue
                real = sub.resolve()
                if real != sub.absolute() and real.is_dir():
                    watch.append(str(real))
        os.environ["PEROPIX_BACKEND_PORT"] = str(CURRENT_PORT)  # 워커가 읽는다
        print(f"[backend] dev reload on - watching {' · '.join(watch)}")
        uvicorn.run("server:app", host="127.0.0.1", port=CURRENT_PORT, log_level="info",
                    reload=True, reload_dirs=watch, app_dir=here)
    else:
        # ★★접근 로그는 끈다 — 주소 앞머리에 **이번 실행의 열쇠**가 들어 있어 매 요청마다
        #   로그에 남고(제보로 오가는 파일이다), 썸네일 요청까지 전부 찍혀 정작 봐야 할
        #   오류가 묻힌다. 의미 있는 일은 우리가 `say()` 로 적는다.
        # ★★윈도우의 Proactor 루프는 끊긴 연결 하나에 듣기를 통째로 멈춘다 (`winaccept` 머리 주석)
        winaccept.install()
        uvicorn.run(app, host="127.0.0.1", port=CURRENT_PORT, log_level="info", access_log=False)


if __name__ == "__main__":
    main()
