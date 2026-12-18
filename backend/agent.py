"""AI 가 만지는 것은 **데이터**다 — 화면이 아니다 (사용자 지시 2026-08-07).

★**앞선 구조(화면 조작)를 버렸다.** 도구를 화면(zustand)에 두고 WebSocket 으로 넘기던 방식은
  실사용에서 이렇게 깨졌다:

  1. **도구가 0개로 보였다.** 명세를 화면이 **붙는 순간에만** 올려서, 코드가 갱신돼도(HMR)
     소켓이 그대로면 영영 안 올라간다. 그러면 에이전트는 우리 도구를 못 보고 Read/Bash 로
     우리 소스를 뒤지다 권한 벽에 막힌다 (실제 대화 전문에서 확인).
  2. **화면이 없으면 아무것도 못 한다.** 앱을 안 켜면 도구가 통째로 사라진다.

★지금 구조는 단순하다: **도구는 파일을 만진다.** 카드는 `data/cards/`, 작업 상태는
  `outputs/<ws>/workspace.json` 에 이미 다 있다 (`workspace.py` 머리 주석: "spec — 사람·LLM 이
  편집"). 화면은 그 파일을 보여 주는 것일 뿐이라, **읽는 데도 쓰는 데도 화면이 필요 없다.**

★그래서 도구 목록은 **언제나 같다.** 앱이 꺼져 있어도 목록이 나오고, 켜져 있으면 바뀐 것을
  화면이 다시 읽는다 (`data_changed` 브로드캐스트).

★「앱 꺼짐 동작」자체는 요구 사항이 아니다 (사용자 정정 2026-08-24) — 핵심은 **앱을 켠 채
  사용자와 나란히 작업하는 것**이고, 위 기록의 요점은 목록이 소켓 타이밍에 좌우되지 않는
  신뢰성이다. 도구는 예외 케이스 열거 대신 **범용으로** 만들어 LLM 이 유연하게 조합하게 한다.
"""
from __future__ import annotations

import asyncio
import inspect
import json
import uuid
import re
from datetime import datetime

from scenelines import join_cell, split_cells
from pathlib import Path
from typing import Any, Callable

import base64

import nai
import thumbs
import trash

# 태그 사전은 프론트 자산이지만 **파일**이라 백엔드도 읽는다 (한 벌만 둔다)
#: ★★**둘을 함께 읽는다** — 단부루 덤프와, 우리가 더한 것(V5 태그·nsfw/sfw 등).
#   2026-08-24 까지 더한 것은 **화면 코드에만** 있어서, 조수는 그 태그들을 「없다」고 했다.
#   같은 정보에 창구가 둘이면 반드시 갈린다 (`src/lib/tagData.ts` 의 ★★주).
_PUBLIC = Path(__file__).resolve().parent.parent / "public"
TAGS_JSON = _PUBLIC / "tags.json"
TAGS_EXTRA_JSON = _PUBLIC / "tags-extra.json"

_tags_cache: list[dict] | None = None


def _tags() -> list[dict]:
    global _tags_cache
    if _tags_cache is None:
        out: list[dict] = []
        for p in (TAGS_EXTRA_JSON, TAGS_JSON):   # 더한 것이 앞에 서서 먼저 걸린다
            try:
                got = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(got, list):
                    out.extend(got)
            except Exception:
                continue
        _tags_cache = out
    return _tags_cache


def _blocks(items: list[dict] | None) -> list[dict]:
    """`[{label, tags}]` → 블록 목록. 프론트의 `makeBlock` 과 같은 모양을 만든다."""
    out = []
    for i, b in enumerate(items or []):
        raw = str(b.get("tags", "")).strip()
        tags = [{"t": x.strip(), "w": None} for x in raw.split(",") if x.strip()]
        out.append(
            {
                "id": f"b{int(datetime.now().timestamp() * 1000):x}{i}",
                "label": str(b.get("label", "블록")),
                "color": b.get("color"),
                "on": True,
                "open": True,
                "tags": tags,
            }
        )
    return out


_DEST = re.compile(r"^(base|all|#[1-9]\d*)$")


def _cell_body(c: dict) -> dict:
    """씬 칸 하나를 **합친 모양**으로 — 첫 줄과 그 뒤의 줄들 (`backend/scenelines.py`). 카드에 넣을 때 `split_cells` 가 줄 구성을 카드로 올린다.
    ★모르는 넣을 곳은 base 로 둔다 (첫 줄) · 그 줄을 버린다 (나머지)"""
    out: dict[str, Any] = {"name": str(c.get("name", "포즈")), "blocks": _blocks(c.get("blocks"))}
    d = str(c.get("dest") or "")
    if _DEST.match(d) and d != "base":
        out["dest"] = d
    lines = []
    for i, x in enumerate(c.get("lines") or []):
        ld = str((x or {}).get("dest") or "")
        if _DEST.match(ld):
            # ★블록 id 가 첫 줄의 것과 겹치지 않게 줄 번호를 붙인다 (`_blocks` 는 목록 안의 차례로만 짓는다)
            blocks = [{**b, "id": f"{b['id']}l{i}"} for b in _blocks(x.get("blocks"))]
            lines.append({"id": f"ln{int(datetime.now().timestamp() * 1000):x}{i}", "dest": ld, "blocks": blocks})
    if lines:
        out["lines"] = lines
    return out


def _cell_view(c: dict) -> dict:
    """씬 칸을 읽기 쉬운 모양으로 — 넣을 곳과 줄까지. ★`c` 는 합친 모양이다 (`join_cell`)"""
    out = {"name": c.get("name"), "blocks": _view(c.get("blocks")), "dest": c.get("dest") or "base"}
    if c.get("lines"):
        out["lines"] = [{"dest": x.get("dest"), "blocks": _view(x.get("blocks"))} for x in c["lines"]]
    return out


def _view(blocks: list[dict] | None) -> list[dict]:
    """블록 목록을 읽기 쉬운 줄로 (LLM 이 다루기 쉬운 모양)."""
    out = []
    for b in blocks or []:
        # ★묶음(`g` — 앞 칩과 가중치 하나를 함께 쓴다)은 묶어서 보인다. 화면과 보내는 글이 그렇다 (`lib/blocks.tagRuns`)
        runs: list[list[dict]] = []
        for x in b.get("tags", []):
            w = x.get("w")
            if x.get("g") and runs and w not in (None, 1) and runs[-1][0].get("w") == w:
                runs[-1].append(x)
            else:
                runs.append([x])
        tags = ", ".join(
            (f"{r[0]['w']}::{', '.join(str(x.get('t', '')) for x in r)}::" if r[0].get("w") not in (None, 1)
             else str(r[0].get("t", "")))
            for r in runs
        )
        out.append({"id": b.get("id"), "label": b.get("label"), "on": b.get("on", True), "tags": tags})
    return out


def _scenes(st: dict) -> list[dict]:
    """씬 그룹 안의 **씬들**.

    ★★씬은 **카드 안에** 있다 (`cards[].cells` — 2026-08-11 의 카드 층). 예전에는 씬 그룹이
      `cells` 를 직접 들었고, 여기는 그 옛 자리만 읽고 있었다. 그래서 **지금 만든 워크스페이스는
      조수에게 씬이 하나도 없는 것으로 보였다** (2026-08-24 발견).
      ★옛 자리를 읽는 폴백은 두지 않는다 — 그 모양의 워크스페이스가 남아 있지 않다
        (사용자 확인 2026-08-24). 없는 상황을 위한 갈래는 다음에 읽는 사람을 헷갈리게 한다.
    ★공통 접두(`prefix`)는 **카드마다** 있다 (그때 함께 내려갔다). 씬에 그 카드 이름과 접두를
      붙여 준다 — 조수가 「어느 카드의 씬인가」를 물어볼 필요가 없게."""
    out = []
    for k in st.get("cards") or []:
        for c in k.get("cells") or []:
            out.append({
                "id": c.get("id"), "name": c.get("name"),
                "card": k.get("name"), "prefix": k.get("prefix", ""),
                # ★옛 파일의 카드 잠금(`card.locked`)은 그 카드의 씬이 전부 잠긴 것과 같다 (`lib/sceneCards.ts`)
                "blocks": _view(c.get("blocks")), "locked": bool(c.get("locked")) or bool(k.get("locked")),
                # ★씬 프롬프트를 넣을 곳 — 줄 구성은 카드가 정한다 (`src/lib/sceneLines.ts`). base · #n(그 그림의 n번째 캐릭터) · all
                **{k: v for k, v in _cell_view({"name": c.get("name"), **join_cell(k, c)}).items() if k in ("dest", "lines")},
            })
    return out


def _prompt_view(p: dict) -> dict:
    """탭의 **프롬프트** — 조수가 읽는 모양 (스타일 카드 · base · baseUc · 캐릭터 · 순차 생성).

    ★★프롬프트는 **탭에 산다** (`spec.tabs[].prompt` — `workspace.ts` 의 `promptOf`). 한 탭 아래 씬 그룹들은
      같은 인물의 다른 포즈 묶음이라 프롬프트를 함께 쓴다. 그래서 `get_workspace` 는 이것을 **`tabs[].prompt` 에
      한 번만** 싣는다 (2026-09-22). 예전에는 씬 그룹 행마다 실어서, 한 탭에 씬 그룹이 둘이면 같은 2,300 글자가
      두 번 나갔다 (실측: 17탭 워크스페이스에서 48k 중 44k 가 프롬프트).
    ★★**스타일 카드가 없으면 없다고 보인다** (2026-09-07). 새 탭은 `styleOn: false` 로 시작하는데
      예전에는 `style` 이름·`base` 만 실어서 「카드가 없음」과 「카드가 비었음」이 같은 모양이었다 —
      조수가 없는 카드의 `base` 에 쓰고 성공이라 답했다 (블록은 저장되지만 화면·생성에 안 나온다).
      ★값이 없으면 켜진 것이다 (옛 워크스페이스, `store/prompt` 의 `styleOn`).
    ★「캐릭터 프롬프트」다 — 덱의 **캐릭터 카드**와 다른 것이다 (낱말표).
      ★★`id`·`on`·`center` 를 함께 준다 (선결 조건 3-6): 꺼진 캐릭터를 켜거나 자리를 옮기려면 조수가
        그 값을 **먼저 볼 수 있어야** 한다. `center` 는 화면에서 설 자리(0~1)이고 **언제나 값이 있다**
        (`store/prompt.ts` 의 `Char.center`) — 좌표를 안 쓰는 상태는 이 값을 비우는 것이 아니라
        `use_coords` 를 끄는 것이다.
      ★한때 `stack`(순차 생성 대기줄)을 함께 실었다. 2026-09-15 에 스택이 **모드**로 바뀌어 (`seqChars`)
        그 값 자체가 없어졌다.
    ★★**순차 생성 모드**(`seqChars`) — 켜면 켜 둔 캐릭터를 **한 명씩** 뽑아 장 수가 그만큼 곱해진다
      (`src/lib/costNow.ts` 의 `seqTimesNow`). 쓰기(`set_seq_chars`)를 만들기 전에 읽기부터 채운다 —
      못 읽는 값은 못 고친다. 값은 **탭의 것**이다 (`TabPrompt.seqChars`) — 없으면 꺼진 것이다."""
    on = p.get("styleOn", True) is not False
    st = p.get("style") or {}
    return {
        "styleCard": ({"name": st.get("name"), "ref": st.get("ref")} if on else None),
        "base": _view(p.get("base")) if on else [],
        "baseUc": _view(p.get("baseUc")) if on else [],
        "characters": [
            {"id": c.get("id"), "name": c.get("name"),
             "on": c.get("on", True), "center": c.get("center"),
             "prompt": _view(c.get("prompt")), "uc": _view(c.get("uc"))}
            for c in (p.get("chars") or [])
        ],
        "seqChars": p.get("seqChars") is True,
    }


def _tab_model(spec: dict) -> str:
    """지금 탭이 쓰는 **모델**.

    ★조수가 이것을 알아야 하는 까닭: 자연어를 써도 되는지·투명 배경이 되는지·퀄리티 프리셋이
      무엇인지가 전부 모델에 매인다 (`docs/terms-plan.md` §4 의 빈칸 셋째).
    ★생성 옵션은 **탭마다 따로** 담긴다 (`src/store/gen.ts` 의 `stashGen` — 워크스페이스는
      각각이 개별 작업 공간이다). 그래서 씬 그룹이 아니라 **활성 탭**에서 꺼낸다.
    ★능력표(무엇이 되고 안 되나)는 여기 두지 않는다 — 정본은 `src/lib/naiModels.ts` 하나다.
      여기서 옮겨 적으면 표가 둘이 되어 반드시 갈린다. 지침에는 **모델 이름**만 실린다."""
    for c in spec.get("tabs") or []:
        if c.get("id") == spec.get("activeTab"):
            return str((c.get("gen") or {}).get("model") or nai.GenRequest.model)
    return nai.GenRequest.model


#: ★한 턴에 실을 수 있는 그림 수 — 상한이 없으면 컨텍스트가 통째로 찬다 (2-7)
MAX_IMAGES = 4

#: ★바깥 에이전트(MCP)에만 보이는 도구 (사용자 지시 2026-11-29). 앱 안 조수는 화면에서 일하므로 이것을 안 쓴다.
#:  목록(`specs`)에서 빠지고, 앱 안에서 부르면 거절한다 (`call`).
OUTSIDE_ONLY = {"generate_images", "get_images"}
#: `get_images` 가 한 번에 기다리는 한도(초). 중계(`mcp_stdio`)가 요청 하나를 30분까지 기다리므로 그 안이다
WAIT_IMAGES_S = 1500.0

#: ★★**승인 기준은 하나다 — 앱 액션이든 백엔드 도구든** (사용자 지시 2026-08-25).
#:
#:    hard : **생성물이 지워지거나**, 되돌릴 수 없는데 **비용이 큰 것**
#:    ask  : 되돌릴 수 있지만 **수정폭이 큰 것** (카드를 통째로 갈아 끼우는 등)
#:    none : 자주 하고 **위험이 낮은 것** — 사용 편의를 우선한다 (같은 지시)
#:
#: ★여기 없는 이름은 `none` 이다 (읽기 도구가 대부분이다).
#: ★앱 액션의 위험도는 `src/lib/appActions.ts` 가 든다 — **같은 낱말**을 쓴다.
TOOL_RISK = {
    # 되돌릴 수 있지만 통째로 갈아 끼운다
    "update_card": "ask",   # `undo_change` 가 옛 내용으로 되살린다 (회귀로 확인)
    "write_guide": "ask",   # 지침 **전문**을 갈아 끼운다. 되살아난다
    "move_files": "ask",    # ★자동 되돌리기가 없다 (파일은 그대로지만 복구 경로가 없다)
    "delete_card": "ask",   # 되돌아오지만 **사용자가 넣어 둔 재료**가 사라진다
    # ★만들거나 되살리는 쪽은 **잃는 것이 없다** → none
    #   create_card · create_folder · restore_files · 읽기 전부
    # ★`create_card` 는 한때 물었다 (2026-08-25, 조수가 요청도 없이 덱에 카드를 쌓아서).
    #   2026-09-07 에 도로 none 으로 — 자유도를 앞세우기로 했고(`CLAUDE.md`), 안 시킨 저장은
    #   승인 카드가 아니라 지침(「덱은 사용자가 맡기는 것」)으로 막는다.
}

#: 앱 액션 목록 — **빌드할 때** 프론트에서 뽑아 둔 것 (`scripts/gen-actions.mjs`)
ACTIONS_JSON = Path(__file__).resolve().parent / "actions.json"
_actions_cache: list[dict] | None = None
#: 캐시를 찍은 시점의 파일 시각 — 파일이 바뀌면 다시 읽는다 (아래 ★★주)
_actions_mtime: float = -1.0


def _actions() -> list[dict]:
    """`actions.json` → 도구 명세.

    ★★**앱이 접속할 때 받지 않는다.** 그 방식은 이미 써 보고 버렸다 — 화면이 붙는 순간에만
      올려서, 코드가 갱신돼도 소켓이 그대로면 **도구가 0개**로 보였다 (이 파일 머리 주석).
    ★파일이 없으면 **빈 목록**이다 (개발 중에 아직 안 뽑았을 수 있다). 앱 도구가 통째로
      사라지므로 콘솔에 남긴다 — 조용히 비면 「도구가 없다」의 원인을 못 찾는다."""
    global _actions_cache, _actions_mtime
    # ★★**파일이 바뀌면 다시 읽는다** (2026-08-25). 예전에는 한 번 읽고 영영 들고 있어서,
    #   액션을 더하고 `gen-actions.mjs` 를 돌려도 **돌고 있던 백엔드에는 안 보였다** —
    #   조수는 없는 도구를 부를 수 없으니 그냥 넘어가고, 화면에는 아무 까닭도 안 남는다.
    #   (실측: `name_chat` 을 더한 직후 조수가 이름을 안 짓고 작업을 시작했다.)
    #   ★`stat` 한 번은 도구 목록을 낼 때만 도는 값싼 일이다.
    try:
        mtime = ACTIONS_JSON.stat().st_mtime
    except OSError:
        mtime = -1.0
    if _actions_cache is not None and mtime == _actions_mtime:
        return _actions_cache
    _actions_mtime = mtime
    out: list[dict] = []
    try:
        raw = json.loads(ACTIONS_JSON.read_text(encoding="utf-8"))
        for a in raw.get("actions") or []:
            props, req = {}, []
            for name, spec in (a.get("args") or {}).items():
                p: dict[str, Any] = {"type": spec.get("type", "string"),
                                     "description": spec.get("desc", "")}
                if spec.get("items"):
                    p["items"] = {"type": spec["items"].get("type", "string")}
                props[name] = p
                if spec.get("required"):
                    req.append(name)
            out.append({
                "name": a["id"],
                "description": a.get("desc", ""),
                "inputSchema": {"type": "object", "properties": props, "required": req},
            })
    except FileNotFoundError:
        print(f"[agent] {ACTIONS_JSON.name} 이 없습니다 — `node scripts/gen-actions.mjs` 를 돌리세요.")
    except Exception as e:
        print(f"[agent] {ACTIONS_JSON.name} 을 못 읽었습니다: {e}")
    _actions_cache = out
    return out


def _is_action(name: str) -> bool:
    """앱이 해야 하는 액션인가 — `call` 이 앱으로 넘길지 가르는 자리"""
    return any(a["name"] == name for a in _actions())



def fail(code: str, message: str, retry: str = "safe", **extra) -> dict:
    """조수가 **스스로 고칠 수 있는** 오류 (설계 2-4).

    ★★`retry` 를 반드시 싣는다 — **시간 초과는 `unsafe`** 다. 예전에는 "앱이 제때 답하지
      않았습니다"만 와서 조수가 그냥 다시 시도했고, 생성이면 **Anlas 가 두 배로** 나갔다.
    ★`candidates` 를 얹으면 대개 한 번에 고친다 (비슷한 이름 셋).
    ★앱 액션도 같은 모양을 쓴다 (`src/lib/actions.ts` 의 `err`) — 두 경로가 갈리면
      조수가 오류를 다루는 법을 두 벌 배워야 한다."""
    out = {"code": code, "message": message, "retry": retry}
    out.update({k: v for k, v in extra.items() if v})
    return {"error": out}


def near_by(want: str, names: list[str]) -> list[str]:
    """비슷한 이름 셋 — 맞춤법 교정이 아니라 **골라 주기**다 (`lib/actions.ts` 의 `nearBy`)."""
    w = (want or "").strip().lower()
    if not w:
        return names[:3]
    hit = [n for n in names if w in n.lower() or n.lower() in w]
    return (hit or names)[:3]


def _tab_gen(spec: dict) -> dict:
    """지금 탭의 **생성 옵션 전부** — 모델·크기·스텝·시드·CFG… (선결 조건 3-6).

    ★★**담기는 자리는 탭이다** (`src/store/gen.ts` 의 `stashGen`). 다만 지금 보고 있는 탭의
      값은 **화면 메모리에만** 있다가 탭을 떠날 때 담기므로, 여기서 읽은 것이 화면과
      다를 수 있다. 그래서 조수가 값을 **고칠 때는 파일이 아니라 액션**으로 간다
      (`docs/agent-actions-design.md` 4절).
    ★없는 탭·옛 워크스페이스는 빈 것을 돌려준다 — 지어내지 않는다."""
    for c in spec.get("tabs") or []:
        if c.get("id") == spec.get("activeTab"):
            return dict(c.get("gen") or {})
    return {}


class App:
    """앱에 **이름 붙은 행동**을 시키는 통로 (생성처럼 화면이 해야 하는 것).

    ★데이터 도구와 달리 여기는 앱이 꼭 필요하다. 앱이 없으면 **그 도구만** 오류를 돌려준다 —
      도구 목록 자체는 백엔드가 갖고 있으므로 사라지지 않는다."""

    def __init__(self, clients: dict):
        self.clients = clients
        self._waiting: dict[str, asyncio.Future] = {}
        # ★앱이 열어 둔 워크스페이스. 파일 도구의 기준이 된다 — 앱이 알려 준다.
        #   없으면 도구가 세운다 (코드가 대신 고르지 않는다).
        self.workspace: str = ""

    async def do(self, action: str, args: dict, timeout: float = 60.0, ask: bool = True) -> dict:
        if not self.clients:
            # ★앱을 켜면 그대로 다시 하면 된다 → safe
            return fail("app_off", "앱이 안 켜져 있습니다. PeroPix 를 켜고 다시 시켜 주세요.")
        cid = uuid.uuid4().hex[:8]
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self._waiting[cid] = fut
        # ★`ask: false` 면 화면도 안 묻는다 — 앱 액션은 **화면이** 승인 카드를 띄우므로
        #   백엔드에서만 건너뛰면 바깥 요청이 그대로 카드에 걸린다 (`store/queue` 의 `runAction`)
        msg = {"type": "do", "id": cid, "action": action, "args": args or {}, "ask": ask}
        sent = False
        for _, ws in reversed(list(self.clients.items())):
            try:
                await ws.send_json(msg)
                sent = True
                break
            except Exception:
                continue
        if not sent:
            self._waiting.pop(cid, None)
            return fail("app_off", "앱에 보내지 못했습니다.")
        try:
            return await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            # ★★**시간 초과는 `unsafe`** 다 (설계 2-4). 앱이 이미 실행했을 수 있어서,
            #   조수가 그냥 다시 시도하면 **생성이 두 번 나가고 Anlas 가 두 배로** 든다.
            return fail("timeout", "앱이 제때 답하지 않았습니다. 이미 실행됐을 수 있으니 "
                        "다시 시키기 전에 상태를 먼저 확인하세요.", retry="unsafe")
        finally:
            self._waiting.pop(cid, None)

    def resolve(self, cid: str, result) -> None:
        fut = self._waiting.get(cid)
        if fut and not fut.done():
            fut.set_result(result if isinstance(result, dict) else {"result": result})


#: 도구 줄에 보일 카드 종류 이름
#: 카드 종류 → **화면에 쓰는 이름**. ★★낱말표에서 뽑는다 (`shared/terms.json`) —
#:  손으로 적어 두었더니 화면은 「스타일·씬 그룹」인데 조수만 「그림체·씬 카드」라고 말했다
#:  (사용자 지적 2026-08-25). 같은 정보에 창구가 둘이면 반드시 갈린다.
_KIND_TERM = {"styles": "styleCard", "characters": "characterCard", "posesets": "sceneSetCard"}


def _kind_ko(kind: str) -> str:
    """그 카드 종류를 화면이 부르는 이름 (「스타일」·「캐릭터」·「씬 그룹」)."""
    key = _KIND_TERM.get(kind)
    for t in _terms():
        if t.get("key") == key:
            # 「덱의 스타일 카드」 → 「스타일」
            ko = str((t.get("what") or {}).get("ko") or "")
            ko = ko.replace("덱의 ", "").split(" (")[0]
            return ko.replace(" 카드", "") or kind
    return kind


class Tools:
    """앱의 저장소를 그대로 쓴다 — 별도 경로를 만들면 화면과 어긋난다.

    ★★**바꾸는 도구는 `did` 와 `at` 을 돌려준다** (사용자 지시 2026-08-08 · 2026-08-24).
      `did` 는 **무엇을** 바꿨나, `at` 은 **어디를** 바꿨나다. 화면은 그 줄을 「고침 줄」로
      따로 그리고, 누르면 그 자리를 연다 (`docs/terms-plan.md` §3-4).
      ★읽기 도구에는 붙이지 않는다 (소음이 된다).
      ★★**고치는 도구는 `at` 없이 성공하면 안 된다** — 판정이 잡는다."""

    def __init__(self, cards, store, files_mod, outputs: Path, meta_mod, notify: Callable, app: App,
                 guide=None, log=None, queue=None):
        self.cards = cards
        # ★생성 큐 (`genqueue.GenerationQueue`). `get_images` 가 잡의 결과를 여기서 본다
        self.queue = queue
        # ★조수의 **변경 이력** (`agentlog.py`) — 되돌릴 근거. 사람의 `Ctrl+Z` 와 섞지 않는다
        self.log = log
        # ★앱이 들고 있는 **사용자 지침** (`guide.py`) — 엔진이 무엇이든 같은 것을 본다
        self.guide = guide
        self.store = store
        self.files = files_mod
        self.outputs = outputs
        self.meta = meta_mod
        # 데이터가 바뀌면 화면에 알린다 (화면은 다시 읽기만 한다)
        self.notify = notify
        # 생성처럼 **앱이 해야 하는 것**은 여기로 시킨다
        self.app = app

    def _mark(self, tool: str, did: str, at: dict, before=None, after=None,
              undoable: bool = True, why: str = "") -> dict:
        """변경 하나를 이력에 적고, 대화 줄이 가리킬 `at` 을 돌려준다.

        ★★`at` 은 **어디를 고쳤나**다 — 화면이 그것으로 그 자리를 연다. 이력의 id(`log`)만
          싣고 **본문(before/after)은 안 싣는다**: 대화에 실으면 매 턴 컨텍스트에 딸려 온다.
        ★이력을 못 적어도 `at` 은 돌려준다 — 자리는 알려 줘야 한다."""
        rid = self.log.add(tool, did, at, before, after, undoable, why) if self.log else ""
        return {**at, "log": rid} if rid else dict(at)

    def _mark_app(self, name: str, out: dict) -> dict:
        """**앱이 한 일**도 같은 이력에 담는다 (프롬프트 편집·생성).

        ★앱은 `did`·`at`·`before`·`after` 를 돌려주고, 이력에 담는 일은 여기서 한다 —
          이력 파일이 백엔드에 있어서다.
        ★★`before`·`after` 는 **여기서 걷어낸다.** 그대로 두면 고친 프롬프트 전문이 도구
          결과로 LLM 에 실려 매 턴 컨텍스트에 눌러앉는다 (`agentlog.rows` 와 같은 이유)."""
        if not isinstance(out, dict):
            return out
        if name == "generate" and out.get("ok") and not out.get("at"):
            # ★생성은 **못 되돌린다** — 이미 Anlas 를 썼다. 그래도 자리는 남긴다
            n = out.get("queued", 0)
            where = out.get("sceneGroup") or ""
            did = f"「{where}」 씬 그룹에 {n}장을 넣음" if where else f"큐에 {n}장을 넣음"
            out["did"] = did
            out["at"] = self._mark("generate", did, {"kind": "queue"},
                                   undoable=False, why="이미 Anlas 를 쓴 생성입니다")
            return out
        if out.get("at") and out.get("did"):
            # ★★**되돌릴 수 없는 것을 되돌릴 수 있다고 적지 않는다** (2026-08-24).
            #   앱이 `undoable: false` 와 까닭을 실어 보내면 그대로 적는다 — 그러면
            #   `list_changes` 에 그렇게 뜨고 `undo_change` 가 까닭을 말하며 멈춘다.
            #   ★안 그러면 조수가 「되돌렸습니다」라고 말해 놓고 아무 일도 안 일어난다.
            can = out.pop("undoable", True)
            out["at"] = self._mark(name, str(out["did"]), dict(out["at"]),
                                   before=out.pop("before", None), after=out.pop("after", None),
                                   undoable=bool(can), why=str(out.pop("why", "") or ""))
        out.pop("before", None)
        out.pop("after", None)
        out.pop("undoable", None)
        out.pop("why", None)
        return out

    # ── 사용자 지침 ──────────────────────────────────────────────
    def _read_guide(self, a: dict) -> dict:
        """지금 지침 **전문**. 고치기 전에 반드시 이걸로 읽는다 (통째로 덮어쓰므로)."""
        if not self.guide:
            return fail("blocked", "지침 저장소가 없습니다.", retry="never")
        return {"text": self.guide.read()}

    def _write_guide(self, a: dict) -> dict:
        """지침을 **통째로** 갈아 끼운다.

        ★목록에 한 줄씩 더하던 방식을 버렸다 (사용자 지적 2026-08-08) — 이건 '기억'이 아니라
          **지침**이라, "지금까지의 지침을 종합해 봐" 같은 일이 안 됐다.
        ★직전 내용은 `data/.guide-bak/` 에 남는다 — 자유 편집이라 한 번에 다 날릴 수 있다."""
        if not self.guide:
            return fail("blocked", "지침 저장소가 없습니다.", retry="never")
        r = self.guide.write(str(a.get("text") or ""))
        if r.get("error"):
            return r
        self.notify("guide")
        if r.get("unchanged"):
            r["did"] = "지침 그대로 (바뀐 것 없음)"
        else:
            b = r.get("before") or {}
            r["did"] = (f"지침을 고침 — {b.get('lines', 0)}줄 → {r['lines']}줄 "
                        f"({b.get('chars', 0)}자 → {r['chars']}자)")
            r["at"] = self._mark("write_guide", r["did"], {"kind": "guide"},
                                 before=b.get("text"), after=str(a.get("text") or ""))
        return r

    # ── 목록 ────────────────────────────────────────────────────
    def specs(self, outside: bool = False) -> list[dict]:
        """★**앱 액션은 빌드 때 뽑은 파일에서 온다** (`actions.json`, 2026-08-24).

        표(`_table`)에 손으로 적던 앱 도구가 **스키마는 여기, 구현은 앱**으로 나뉘어 있어
        조용히 어긋났다 (`generate` 의 `sceneGroup`). 이제 한쪽(`src/lib/appActions.ts`)에서 뽑는다.
        ★같은 이름이 표에도 있으면 **표가 진다** — 옮기는 중에 두 벌이 되지 않게."""
        out = [
            {"name": n, "description": d, "inputSchema": s}
            for n, d, s, _ in self._table()
            if outside or n not in OUTSIDE_ONLY
        ]
        have = {x["name"] for x in out}
        for a in _actions():
            if a["name"] in have:
                # ★옮겨진 것 — 파일 쪽 설명·스키마로 갈아 끼운다 (정본이 그쪽이다)
                for x in out:
                    if x["name"] == a["name"]:
                        x["description"], x["inputSchema"] = a["description"], a["inputSchema"]
                continue
            out.append(a)
        return out

    def _what(self, name: str, a: dict) -> str:
        """승인 카드에 뜰 **한 줄** — 무엇을 하려는지 사람 말로.

        ★도구 설명(`_table` 의 둘째 칸)을 쓰면 안 된다. 그쪽은 LLM 용이라 길고 ★표시가
          섞여 있어 카드가 설명서처럼 보인다 (QA 실측 2026-08-25, 앱 액션에서 밟은 자리)."""
        if name == "update_card":
            cur = self._find_card(str(a.get("kind", "")), str(a.get("id", "")))
            if cur and "__ambiguous__" in cur:
                cur = None   # ★여럿이면 이름을 짐작해 적지 않는다 (실행할 때 되묻는다)
            return f"카드 「{(cur or {}).get('name', a.get('id'))}」 를 통째로 덮어씁니다"
        if name == "write_guide":
            n = len(str(a.get("text") or "").splitlines())
            return f"조수 지침을 통째로 갈아 끼웁니다 ({n}줄)"
        if name == "move_files":
            return f"그림 {len(a.get('files') or [])}장을 「{a.get('dest', '')}」 로 옮깁니다"
        return name

    async def approve(self, name: str, what: str) -> dict | None:
        """★★**백엔드 도구도 같은 승인을 지난다** (사용자 지시 2026-08-25: *"백엔드든 뭐든
        동일 규칙을 적용해야됨"*).

        예전에는 앱 액션만 승인 카드를 지나고 백엔드 도구(카드 덮어쓰기·지침·파일 이동)는
        **아무것도 안 묻고 바로** 했다 — 기준이 두 벌이었다.
        ★묻는 자리는 앱이다 (`ask_approve` → `lib/approve`): 자동 승인 설정도 거기 있고,
          카드도 거기서 그린다. 백엔드는 **위험도만** 정해 넘긴다.
        ★승인이 필요 없으면 `None`, 막혔으면 그대로 돌려줄 오류를 준다."""
        risk = TOOL_RISK.get(name, "none")
        if risk == "none":
            return None
        # ★앱 통로 자체가 없는 구성(회귀 하네스 등)에서는 묻지 않는다 — 여기서 죽으면
        #   승인과 무관한 테스트까지 함께 넘어진다 (`test_guide` 가 그렇게 깨졌다)
        if self.app is None:
            return None
        if not self.app.clients:
            # ★앱이 없으면 물을 수 없다 — 조용히 실행하지 않는다 (기준을 건너뛰는 셈이 된다)
            return fail("app_off", "승인이 필요한 작업입니다. PeroPix 를 켜고 다시 시켜 주세요.")
        r = await self.app.do("ask_approve", {"title": what, "risk": risk}, timeout=600.0)
        if r.get("error"):
            return r
        if r.get("okay"):
            return None
        if r.get("busy"):
            return fail("blocked", "앞선 승인 요청이 아직 화면에 떠 있습니다. 그것을 먼저 처리해 주세요.")
        return fail("refused", "사용자가 승인하지 않았습니다.", retry="never")

    #  ★`ask_user`·`name_chat` 을 바깥 에이전트에 막던 갈래(2026-08-31)는 걷었다 (사용자 결정
    #    2026-09-07, 자유도 우선). 바깥이 물으면 앱 대화에 카드가 뜨고 그쪽 도구는 답을
    #    기다린다 — 그것을 감수하는 것은 쓰는 쪽의 선택이다.

    async def call(self, name: str, args: dict, outside: bool = False) -> dict:
        if name in OUTSIDE_ONLY and not outside:
            return fail("blocked", f"{name} 은 바깥(MCP) 전용입니다. 앱 안에서는 화면의 프롬프트를 고치고 generate 를 쓰세요.",
                        retry="never")
        # ★★표에 없는 이름이라도 **액션 목록에 있으면 앱에 시킨다** (2026-08-24).
        #   ★기다리는 시간이 넉넉해야 한다: 되돌릴 수 없는 일 앞에서는 앱이 **승인 카드**를
        #     띄우고 사람이 누를 때까지 멈춘다 (`docs/agent-actions-design.md` 2-5).
        #     `ask_user` 와 같은 취급으로 두지 않으면, 사람이 답하는 중에 도구가 시간 초과로
        #     끝나 놓고 **그 뒤에 실행**되는 어긋남이 난다.
        if not any(n == name for n, _, _, _ in self._table()) and _is_action(name):
            return self._mark_app(name, await self.app.do(name, args or {}, timeout=600.0, ask=not outside))
        for n, _, _, fn in self._table():
            if n != name:
                continue
            # ★`fn` 이 없는 도구는 **앱이 하는 것**이다 (생성처럼 화면이 조립해야 하는 일)
            if fn is None:
                # ★사람이 답할 때까지 기다리는 도구는 넉넉히 (클로드 코드의 stdio MCP 유휴
                #   한계가 30분이라 그 안이면 된다)
                # ★★**사람을 기다리는 도구는 넉넉히.** `ask_user` 만이 아니라 **승인 카드가
                #   뜰 수 있는 것 전부**가 그렇다 (2026-08-24). 짧게 두면 사람이 승인을 누르는
                #   동안 도구가 시간 초과로 끝나 놓고 **그 뒤에 실행**되는 어긋남이 난다
                #   (조수는 실패로 보고했는데 실제로는 지워진다).
                out = await self.app.do(name, args or {}, timeout=600.0, ask=not outside)
                return self._mark_app(name, out)
            # ★★**실행 전에 승인을 지난다** — 앱 액션과 같은 기준이다 (`approve`).
            #   ★무엇을 하려는지 한 줄로 보여 준다: 카드·지침은 이름을, 파일은 장 수를.
            # ★바깥 에이전트는 지나간다 (`server.agent_call` 의 ★★주)
            gate = None if outside else await self.approve(name, self._what(name, args or {}))
            if gate is not None:
                return gate
            try:
                # ★되돌리기는 **부른 쪽의 자리**로 앱에 시킨다 — 바깥 에이전트면 화면 밖 워크스페이스로 간다 (`_undo_change`)
                out = self._undo_change(args or {}, outside=outside) if n == "undo_change" else fn(args or {})
                if inspect.isawaitable(out):
                    out = await out
                return out if isinstance(out, dict) else {"result": out}
            except Exception as e:
                return {"error": f"{type(e).__name__}: {e}"}
        return fail("not_found", f"모르는 도구: {name}", retry="never",
                    candidates=near_by(name, [x["name"] for x in self.specs()]))

    # ── 표 ──────────────────────────────────────────────────────
    def _table(self) -> list[tuple[str, str, dict, Callable]]:
        obj = lambda props, req=(): {"type": "object", "properties": props, "required": list(req)}
        s = lambda d: {"type": "string", "description": d}
        n = lambda d: {"type": "number", "description": d}
        arr = lambda d, it: {"type": "array", "description": d, "items": it}
        blk = obj({"label": s("블록 이름"), "tags": s("태그들 — 쉼표로 구분")}, ["label", "tags"])
        # ★씬 칸 — 첫 줄(`blocks`·`dest`)과 넣을 곳이 다른 줄들(`lines`, `src/lib/sceneLines.ts`)
        dest_s = s("넣을 곳 — base(베이스 프롬프트 뒤) · #1·#2…(그 그림에 실린 n번째 켜진 캐릭터의 프롬프트 뒤) · all(켜진 캐릭터 모두의 뒤)")
        cell_obj = obj({"name": s("포즈 이름"), "blocks": arr("첫 줄의 블록", blk), "dest": dest_s,
                         "lines": arr("첫 줄 뒤의 줄 — 줄마다 넣을 곳과 블록", obj({"dest": dest_s, "blocks": arr("블록", blk)}, ["dest"]))}, ["name"])
        # generate_images 의 레퍼런스 한 장 (공통 · 씬마다 같은 모양)
        ref_in = obj({
            "image": s("그림. base.image 와 같은 꼴"),
            "mode": s('"character&style"(기본) · "character" · "style". V5 는 "costume" · "character&style_anyoutfit" · "character_mainoutfit" 도'),
            "strength": n("기본 1"), "fidelity": n("0~1 (기본 1, V5 는 안 받는다)"),
        }, ["image"])

        return [
            (
                "list_workspaces",
                "워크스페이스 목록 — 이름과 마지막 수정 시각.",
                obj({}),
                lambda a: {"items": self.store.list()},
            ),
            (
                "get_workspace",
                "작업 상태 — 탭 목록과 **한 탭**의 프롬프트(`tabs[].prompt`: 스타일 카드·base·UC·캐릭터)와 "
                "씬 그룹·씬. 화면이 보여 주는 것이 이 파일이다. "
                "★★**요청을 수행하는 데 화면의 내용이 필요할 때만** 부른다 — 대화를 시작하자마자, 또는 요청 없이 "
                "상황을 파악하려고 부르지 않는다. 들어 있는 것은 **지난 작업의 흔적**이라, 먼저 읽으면 요청에 없는 "
                "지난 작업을 이어 하게 된다. "
                "이름을 비우면 가장 최근 것. 탭을 비우면 활성 탭. 다른 탭은 `tab` 으로, 모든 탭은 `all: true` 로 (크다).",
                obj({"name": s("워크스페이스 이름 (비우면 최근)"),
                     "tab": s("탭 id 또는 이름 (비우면 활성 탭)"),
                     "all": {"type": "boolean", "description": "모든 탭의 씬 그룹을 다 준다 (기본 false)"},
                     "records": n("최근 생성물 몇 개까지 (기본 0)")}),
                self._get_ws,
            ),
            (
                "list_cards",
                "저장된 카드 — 그림체(styles) · 캐릭터(characters) · 씬 카드(posesets).",
                obj({"kind": s('"styles" | "characters" | "posesets" — 비우면 전부')}),
                self._list_cards,
            ),
            (
                "get_card",
                "카드 하나의 내용 (블록·슬롯).",
                obj({"kind": s("카드 종류"), "id": s("카드 id 또는 이름")}, ["kind", "id"]),
                self._get_card,
            ),
            (
                "create_card",
                "카드를 **새로 만든다** — 언제나 새로 추가하고 기존 것을 덮지 않는다. "
                "캐릭터 디자인·그림체·씬 카드를 남길 때 쓴다.",
                obj(
                    {
                        "kind": s('"styles" | "characters" | "posesets"'),
                        "name": s("카드 이름"),
                        "blocks": arr("그림체·캐릭터의 프롬프트 블록", blk),
                        "uc": arr("Undesired Content 블록", blk),
                        "cells": arr("씬 카드의 칸들", cell_obj),
                    },
                    ["kind", "name"],
                ),
                self._create_card,
            ),
            (
                "update_card",
                "★기존 카드를 **덮어쓴다.** 되도록 create_card 로 새로 만들고, 정말 고쳐야 할 때만 쓴다. "
                "직전 내용은 백업으로 남는다.",
                obj(
                    {
                        "kind": s("카드 종류"),
                        "id": s("카드 id"),
                        "name": s("새 이름 (비우면 그대로)"),
                        "blocks": arr("갈아 끼울 프롬프트 블록", blk),
                        "uc": arr("갈아 끼울 UC 블록", blk),
                        "cells": arr("갈아 끼울 포즈 칸", cell_obj),
                    },
                    ["kind", "id"],
                ),
                self._update_card,
            ),
            (
                "delete_card",
                "★**덱에서 카드를 지운다.** «네가 만든 카드 지워줘» 같은 요청이 이것이다. "
                "되돌릴 수 있다 — 지운 뒤 사용자가 «되돌려» 라고 하면 undo_change 로 되살린다. "
                "★어떤 카드가 있는지는 list_cards 로 먼저 본다.",
                obj({"kind": s('"styles" | "characters" | "posesets"'),
                     "id": s("카드 id 또는 이름")}, ["kind", "id"]),
                self._delete_card,
            ),
            (
                "search_tags",
                "단부루 태그 사전을 찾는다. **실재하는 태그만 쓰기 위해** 프롬프트를 짜기 전에 확인한다. "
                "언더바로 찾고(long_hair), 넣을 때는 띄어쓰기로 쓴다(long hair).",
                obj({"query": s("찾을 말 (영어)"), "max": n("최대 개수 (기본 15)")}, ["query"]),
                self._search_tags,
            ),
            (
                "list_files",
                "그 워크스페이스 안의 폴더·파일. ★뿌리는 **워크스페이스 폴더**다 — 그림은 `output/<탭>/<씬 그룹>/` 아래에 있다 (옛것은 `output/싱글/…`·`싱글/…`·`work/…`).",
                obj({"folder": s("상대경로 — 뿌리는 빈 문자열"), "page": n("쪽 (기본 1)"),
                     "workspace": s("어느 워크스페이스인지 — 비우면 앱이 열어 둔 것")}),
                self._list_files,
            ),
            (
                "create_folder",
                "그 워크스페이스 안에 폴더를 만든다 (정리용).",
                obj({"parent": s("부모 폴더 상대경로"), "name": s("만들 이름"),
                     "workspace": s("어느 워크스페이스인지 — 비우면 앱이 열어 둔 것")}, ["name"]),
                self._mkdir,
            ),
            (
                "move_files",
                "생성물을 그 워크스페이스 안의 다른 폴더로 옮긴다 (캐릭터별 정리 등).",
                obj({"files": arr("옮길 파일 상대경로들", {"type": "string"}), "dest": s("받을 폴더"),
                     "workspace": s("어느 워크스페이스인지 — 비우면 앱이 열어 둔 것")}, ["files", "dest"]),
                self._move,
            ),
            (
                "create_tab",
                "★**탭을 새로 만든다** (윗줄). 만들고 **그리로 옮겨 간다** — 이어서 "
                "edit_style_card·edit_character·generate 를 부르면 이 탭에 걸린다. 앱이 켜져 있어야 한다.",
                obj({"name": s("탭 이름 (비우면 기본 이름)"),
                     "workspace": s("어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)")}),
                None,  # 앱에 시킨다 (아래 ★★주)
            ),
            (
                "create_scene_group",
                "★**씬 그룹을 새로 만든다** (지금 탭 아래). `scenes` 를 주면 그 이름의 씬들과 함께 "
                "열고, 비우면 씬 없는 빈 씬 그룹이다. 앱이 켜져 있어야 한다.",
                obj({"name": s("씬 그룹 이름 (비우면 기본 이름)"),
                     "scenes": arr("씬 이름들 — 비우면 씬 없이", {"type": "string"}),
                     "tab": s("어느 탭 아래에 — 비우면 지금 보고 있는 탭"),
                     "workspace": s("어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)")}),
                None,
            ),
            (
                "create_scene",
                "★**씬 칸을 하나 더한다.** `sceneGroup` 을 비우면 지금 보고 있는 씬 그룹에. "
                "앱이 켜져 있어야 한다.",
                obj({"name": s("씬 이름 (비우면 기본 이름)"),
                     "sceneGroup": s("어느 씬 그룹에 — 비우면 지금 보고 있는 씬 그룹"),
                     "workspace": s("어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)")}),
                None,
            ),
            (
                "generate",
                "★**생성을 큐에 넣는다.** 그 씬 그룹의 잠기지 않은 씬 전부를 count 바퀴 돈다 "
                "(씬이 하나면 count 장이다). 비우면 지금 보고 있는 씬 그룹, workspace·sceneGroup 을 주면 "
                "**거기로** 넣는다 (화면은 안 옮긴다). 앱이 켜져 있어야 한다. Anlas 가 든다 — "
                "사용자가 장수를 말했을 때만 쓴다.",
                obj({"count": n("몇 바퀴. 기본 1"),
                     "workspace": s("어디에 넣을지 — 비우면 지금 열린 것. 다른 것을 주면 화면은 그대로 두고 거기로 넣는다"),
                     "sceneGroup": s("어느 씬 그룹에 넣을지 — 비우면 그 워크스페이스의 활성 씬 그룹")}),
                None,  # 앱에 시킨다 (아래 _call_app)
            ),
            (
                "generate_images",
                "★**보낸 인풋 그대로 그림을 큐에 넣고 바로 `job_id` 를 돌려준다** (바깥 MCP 전용). 기다리지 않으니 "
                "그동안 다른 일을 하고, 결과(파일)는 get_images 로 받는다. "
                "앱의 스타일 카드·캐릭터 카드·씬 프롬프트·이미지 입력 칸·슬롯당 장수를 **읽지도 바꾸지도 않는다**. "
                "넣은 후 사용자가 화면에서 무엇을 고쳐도 이 생성은 보낸 그대로 나간다. "
                "그림은 그 워크스페이스의 그 씬에 저장되어 앱에서 보인다 (씬이 없으면 create_scene 으로 먼저 만든다). "
                "생성 옵션 중 안 준 것은 그 씬 그룹이 속한 탭의 값을 쓴다. 답의 `options` 가 실제로 나간 값이다 "
                "(퀄리티·UC 프리셋은 NAI 로 보낼 때 프롬프트에 덧붙는다). "
                "★사용자가 **앱의 프롬프트를 고쳐 달라**고 하면 이것이 아니라 편집 도구와 generate 다. "
                "Anlas 가 든다. 한 번에 50장까지.",
                obj({
                    "workspace": s("어느 워크스페이스 (이름)"),
                    "sceneGroup": s("어느 씬 그룹. **id** 가 정확하다 (get_workspace 가 준다). 이름이면 그 워크스페이스에 하나뿐이어야 한다"),
                    "tab": s("씬 그룹을 이름으로 줄 때 어느 탭의 것인지 (id 또는 이름)"),
                    "shots": arr("만들 것. 씬 하나에 인풋 한 벌", obj({
                        "scene": s("그림을 담을 씬. 그 씬 그룹 안의 id 또는 이름"),
                        "prompt": s("프롬프트 전문 (그대로 나간다)"),
                        "negative": s("Undesired Content 전문 (비우면 없음)"),
                        "characters": arr("캐릭터 프롬프트. 차례가 곧 NAI 의 차례다", obj({
                            "prompt": s("이 인물의 프롬프트"),
                            "uc": s("이 인물의 UC"),
                            "x": n("서는 자리 0~1 (왼쪽이 0). 한 명이라도 x·y 를 주면 좌표를 쓰고, 안 주면 NAI 가 배치한다"),
                            "y": n("서는 자리 0~1 (위가 0)"),
                            "name": s("앱에서 「설정 불러오기」 할 때 보일 캐릭터 카드 이름"),
                        }, ["prompt"])),
                        "seed": n("고정 시드. 주면 이 씬의 count 장이 모두 이 시드다. 비우면 장마다 새로 뽑는다"),
                        "references": arr("이 씬에만 더할 Precise Reference (캐릭터마다 다른 참조 그림). "
                                          "모양은 아래 references 와 같고, 그 공통 레퍼런스 뒤에 붙는다", ref_in),
                    }, ["scene", "prompt"])),
                    "count": n("씬마다 몇 장 (기본 1)"),
                    "options": obj({
                        "model": s("모델 id (예: nai-diffusion-4-5-full)"),
                        "width": n("가로"), "height": n("세로"), "steps": n("스텝"), "cfg": n("Prompt Guidance"),
                        "cfg_rescale": n("Guidance Rescale 0~1"), "sampler": s("샘플러"), "scheduler": s("스케줄러"),
                        "quality_preset": s('"standard" · "light" · "none" (모델마다 다르다)'),
                        "uc_preset": s("UC 프리셋 이름 (None 이면 안 붙는다)"),
                        "variety_plus": {"type": "boolean"}, "transparent_bg": {"type": "boolean"},
                        "furry_mode": {"type": "boolean"},
                    }),
                    "base": obj({"image": s("Image2Image · 인페인트에 쓸 그림. 절대 경로 · gallery:번호 · gallery:경로 · output:경로(이 워크스페이스) · 보관함 이름"),
                                 "strength": n("얼마나 바꾸나 0~1 (기본 0.7)"), "noise": n("노이즈 0~1 (기본 0, 인페인트에서는 안 쓴다)"),
                                 "mask": s("주면 **인페인트**다. 다시 그릴 곳을 흰색, 남길 곳을 검은색으로 칠한 그림 (image 와 같은 꼴로 가리킨다. 바탕 그림과 같은 크기로 만든다. "
                                           "다르면 요청 해상도로 늘려 맞춘다). 인페인트는 바이브를 못 쓰고, 레퍼런스는 그 모델이 받을 때만 쓴다"),
                                 "inpaint_strength": n("인페인트 강도 0~1 (기본 1 = 흰 곳을 완전히 새로 그린다)")},
                                ["image"]),
                    "vibes": arr("Vibe Transfer (V4.5 계열만, references 와 함께 못 쓴다). 인코딩은 장당 2 Anlas 이고 구워 둔 것은 그대로 쓴다",
                                 obj({"image": s("그림. base.image 와 같은 꼴"),
                                      "strength": n("0~1 (비우면 모델 기본값)"),
                                      "info_extracted": n("0.01~1 (비우면 모델 기본값)")}, ["image"])),
                    "references": arr("Precise Reference. 모든 씬에 실린다 (씬마다 다른 것은 shots[].references)", ref_in),
                }, ["workspace", "sceneGroup", "shots"]),
                self._generate_images,
            ),
            (
                "get_images",
                "★**generate_images 로 넣은 잡의 결과**를 받는다 (바깥 MCP 전용). 그때까지 나온 그림의 `file`·`path`·시드·씬과 "
                "실패, 남은 장 수를 준다. `done` 이 true 면 그 잡이 끝났다. "
                "결과가 있어야 다음 일을 할 수 있으면 `wait` 를 주어 끝날 때까지 기다린다. 받은 `file` 은 read_image 로 볼 수 있다.",
                obj({"job_id": s("generate_images 가 준 job_id"),
                     "wait": n(f"끝날 때까지 기다릴 최대 초 (최대 {int(WAIT_IMAGES_S)}). 비우면 기다리지 않고 지금까지 나온 것을 준다")},
                    ["job_id"]),
                self._get_images,
            ),
            (
                "read_guide",
                "사용자가 정한 **지침 전문**을 읽는다. 이 지침은 매 대화에 자동으로 실리므로 "
                "평소엔 읽을 필요가 없다 — **고치기 전에** 읽어라 (통째로 덮어쓰기 때문에 "
                "읽지 않고 쓰면 앞서 있던 내용이 사라진다).",
                obj({}),
                self._read_guide,
            ),
            (
                "write_guide",
                "★사용자 지침을 **통째로** 갈아 끼운다. 다음 대화에도, 엔진(API·CLI)을 바꿔도 "
                "그대로 따라온다.\n"
                "쓰는 때: 사용자가 \"앞으로는 ~\"·\"이 태그는 쓰지 마\"·\"기억해\" 처럼 "
                "**계속 지킬 것**을 말했을 때, 또는 \"그건 이제 됐어\" 처럼 되물릴 때, "
                "또는 \"지침을 정리해 줘\" 처럼 손보라고 할 때.\n"
                "★**read_guide 로 먼저 읽고**, 있던 내용에 더하거나 고쳐서 **전문**을 준다. "
                "★사용자가 말하지 않은 것을 넣지 마라. 짧게 유지해라 — 매 턴 프롬프트에 실린다.",
                obj({"text": s("지침 전문 (마크다운). 빈 문자열이면 지침을 비운다)")}, ["text"]),
                self._write_guide,
            ),
            (
                "ask_user",
                "사용자에게 **선택지를 주고** 묻는다. ★**아무 때나 쓰지 않는다** — 사용자가 골라야 하고, "
                "고를 것이 **또렷하게 갈릴 때**만 쓴다 (예: 수채화풍 / 플랫 / 셀 셰이딩). "
                "그냥 되물을 일이면 도구 대신 **답글에 글로** 물어라. "
                "선택지는 2~4개, 각각 무엇이 달라지는지 한 줄로. "
                "여러 개를 함께 고를 수 있는 물음이면 multi=true 로 준다 (예: \"어떤 감정들을 넣을까요\"). "
                "★내장 AskUserQuestion 은 이 환경에서 안 되니 물을 때는 반드시 이 도구다. "
                "답이 올 때까지 기다린다(최대 10분).",
                obj(
                    {
                        "question": s("물어볼 것 — 한 문장"),
                        "header": s("짧은 제목 (선택)"),
                        "options": arr(
                            "선택지 2~4개",
                            obj({"label": s("보기 이름"), "description": s("무엇이 달라지는지")}, ["label"]),
                        ),
                        "multi": {
                            "type": "boolean",
                            "description": "여러 개를 함께 고를 수 있게 할지 (기본 false — 하나만)",
                        },
                    },
                    ["question", "options"],
                ),
                None,  # 앱에 시킨다
            ),
            # ★프롬프트 편집(`edit_current_prompt`)은 **표에 없다** (2026-09-07) — 스타일 카드·캐릭터 카드·씬으로
            #   갈라 앱 액션이 됐다 (`src/lib/appActions.ts` → `actions.json`). 한 도구가 `area` 문자열로
            #   셋을 가르면서 없는 카드에 써도 성공이 났던 자리다.
            (
                "list_changes",
                "★**내가 이 앱에서 바꾼 것들** — 최근 것부터. 사용자가 «되돌려» 라고 하면 "
                "이걸로 무엇을 되돌릴지 먼저 고른다. 사람이 손으로 고친 것은 여기 없다 "
                "(그건 사용자가 Ctrl+Z 로 되돌린다).",
                obj({"limit": n("몇 줄까지. 기본 10")}),
                self._list_changes,
            ),
            (
                "undo_change",
                "★**그 변경을 되돌린다** (`list_changes` 의 id). 되돌리는 것도 하나의 변경이라 "
                "이력에 남는다 — 되돌린 것을 다시 되돌릴 수 있다. 못 되돌리는 것은 까닭을 말한다.",
                obj({"id": s("되돌릴 변경의 id")}, ["id"]),
                self._undo_change,
            ),
            (
                "read_image",
                "★**그림을 직접 본다.** 생성물을 눈으로 확인해야 하는 요청 — «방금 뽑은 거 "
                "확인해서»·«이 그림이랑 비슷하게»·«잘 나왔어?» 에 쓴다. "
                f"한 번에 최대 {MAX_IMAGES}장이고, 줄여서 싣는다 (긴 변 512). "
                "★경로는 `list_files`·`get_workspace`(records) 가 준 것을 그대로 쓴다.",
                obj({"files": arr("볼 그림들 — 워크스페이스 기준 상대경로", {"type": "string"}),
                     "file": s("한 장만 볼 때"),
                     "workspace": s("어느 워크스페이스인지 — 비우면 앱이 열어 둔 것")}),
                self._read_image,
            ),
            (
                "list_trash",
                "★**휴지통에 든 것** — 최근에 버린 것부터. 지운 그림은 24시간 동안 여기 있다가 "
                "앱을 켤 때 비워진다. 사용자가 «아까 지운 거 살려줘» 라고 하면 이걸로 먼저 찾는다. "
                "★사람이 지운 것도 여기 있다 (list_changes 는 내가 한 것만 보여 준다).",
                obj({"limit": n("몇 개까지. 기본 30"),
                     "workspace": s("어느 워크스페이스인지 — 비우면 앱이 열어 둔 것")}),
                self._list_trash,
            ),
            (
                "restore_files",
                "★**휴지통에서 되살린다.** `list_trash` 가 준 줄을 그대로 넘긴다. "
                "★그 사이 같은 이름이 생겼으면 덮지 않고 번호를 붙인다 — 새 이름을 돌려주니 "
                "사용자에게 그것을 말해라.",
                obj({"items": arr("되살릴 것 — list_trash 의 줄 그대로",
                                  obj({"file": s("원래 자리"), "at": s("휴지통 안 이름")}, ["file", "at"])),
                     "workspace": s("어느 워크스페이스인지 — 비우면 앱이 열어 둔 것")}, ["items"]),
                self._restore_files,
            ),
            (
                "read_image_meta",
                "생성물 한 장의 메타데이터 — 프롬프트·시드·설정. 무엇으로 만들었는지 되짚을 때.",
                obj({"file": s("워크스페이스 폴더 기준 상대경로"),
                     "workspace": s("어느 워크스페이스인지 — 비우면 앱이 열어 둔 것")}, ["file"]),
                self._read_meta,
            ),
        ]

    # ── 구현 ────────────────────────────────────────────────────
    async def _generate_images(self, a: dict) -> dict:
        """★★**받은 인풋 그대로 만들고 결과를 돌려준다** (사용자 지시 2026-11-29: *"api 호출하듯이 인풋 - 아웃풋으로 받아보게해서
        ai가 보낸 인풋이 아웃풋 받을때까지 변동없게"*).

        ★`generate` 는 부르는 순간의 앱 상태(카드·이미지 입력 칸·슬롯당 장수)로 짜서, 조수가 고쳐 둔 것과 부르는 사이에
          사용자가 화면을 고치면 조수가 모르는 채로 바뀐 인풋이 나갔다. 이것은 인풋을 한 번에 받아 그것만으로 짠다.
        ★짜고 넣는 것은 앱이다 (`src/lib/queueImages.ts`). 이미지 입력·시드·계정 규칙이 화면과 같은 한 벌이라서다.
        ★★**기다리지 않는다** (사용자 지시 2026-11-29: *"기다리지 않는건 그냥 기본으로 그렇게 되야하는거 아닌가?"*).
          인풋은 큐에 넣는 순간 고정되므로 기다릴 까닭이 없다. 결과는 `get_images` 가 잡 id 로 준다."""
        r = await self.app.do("queue_images", a, timeout=180.0, ask=False)
        if r.get("error"):
            return r
        if not r.get("job_id"):
            return fail("blocked", "앱이 큐에 넣지 못했습니다.", retry="unsafe")
        out = {k: r.get(k) for k in ("job_id", "count", "workspace", "sceneGroup", "scene_group_id", "tab", "options", "shots")}
        out["ok"] = True
        out["next"] = "결과는 get_images 에 이 job_id 를 주어 받는다 (기다려야 하면 wait)."
        did = f"「{r.get('sceneGroup')}」 씬 그룹에 {r.get('count')}장을 큐에 넣음"
        out["did"] = did
        out["at"] = self._mark("generate_images", did, {"kind": "queue"},
                               undoable=False, why="Anlas 가 드는 생성입니다")
        return out

    async def _get_images(self, a: dict) -> dict:
        """`generate_images` 로 넣은 잡의 결과. ★큐의 결과(`genqueue.outcomes`)를 잡 id 로 본다 — 앱을 새로 고쳐도 끊기지 않는다.
        ★`wait` 를 주면 그 잡이 끝나거나 시간이 다 될 때까지 기다리고, 어느 쪽이든 그때까지 나온 것을 돌려준다."""
        jid = str(a.get("job_id") or "").strip()
        o = self.queue.outcomes.get(jid) if self.queue else None
        if o is None:
            return fail("not_found", f"그런 잡이 없습니다: {jid} (앱을 다시 켰거나 오래된 잡이면 결과를 못 들고 있습니다. "
                        "그림은 그 씬에 있으니 get_workspace 의 records 나 list_files 로 본다)", retry="never")
        try:
            wait = min(WAIT_IMAGES_S, max(0.0, float(a.get("wait") or 0)))
        except (TypeError, ValueError):
            return fail("unknown_field", "wait 는 초(숫자)여야 합니다.", retry="safe")
        if wait and o["end"] is None:
            await self.queue.wait_job(jid, wait)
        images = []
        for im in list(o["images"]):
            rel = str(im.get("file") or "")
            p = self.store.file_path(str(im.get("workspace") or ""), rel) if rel and im.get("workspace") else None
            images.append({"file": rel, "path": str(p) if p else None, "seed": im.get("seed"), "scene": im.get("cell")})
        errors = list(o["errors"])
        left = max(0, int(o.get("total") or 0) - len(images) - sum(1 for e in errors if e.get("cell") is not None))
        out: dict[str, Any] = {"ok": True, "job_id": jid, "done": o["end"] is not None, "images": images}
        if o["end"] is None:
            out["waiting"] = left
        elif o["end"] != "done":
            out["end"] = o["end"]
        if errors:
            out["failed"] = errors
        return out

    def _get_ws(self, a: dict) -> dict:
        """★★**읽는 곳과 쓰는 곳을 맞춘다** (선결 조건 3-5, 2026-08-24).

        예전에는 이름이 없으면 `store.list()[0]` 을 봤다. 그 목록은 **이름순 정렬**이라
        (`workspace.Store.list`) 도구 설명의 "비우면 가장 최근 것"부터가 거짓이었고,
        쓰기는 앱이 연 것을 보므로 **다른 데를 읽고 다른 데에 쓸** 수 있었다.
        이제 쓰기와 같은 자리(`_ws_name`)를 본다."""
        # ★이 도구의 인자 이름은 `name` 이다 (파일 도구의 `workspace` 와 다르다 — 낱말표).
        name = str(a.get("name") or "").strip()
        if not name:
            # ★★**앱이 열어 둔 것을 먼저 본다** — 쓰기가 보는 자리와 같아야 한다.
            name = str(self.app.workspace or "").strip()
        if not name:
            lst = self.store.list()
            if not lst:
                return fail("not_found", "워크스페이스가 없습니다.", retry="never")
            # ★앱이 안 알려 줬을 때만 여기 온다 (헤드리스 MCP). **가장 최근에 고친 것**을
            #   고른다 — 이름순 첫 번째(옛 동작)는 아무 뜻이 없다.
            name = max(lst, key=lambda x: str(x.get("updatedAt") or ""))["name"]
        spec = self.store.load(name)
        if spec is None:
            return fail("not_found", f"그런 워크스페이스가 없습니다: {name}",
                        what="workspace", given=name,
                        candidates=near_by(name, [x["name"] for x in self.store.list()]))
        # ★★**기본은 지금 탭만** (2026-09-22). 예전에는 모든 탭의 씬 그룹·프롬프트를 통째로 줬는데,
        #   탭이 여럿인 워크스페이스에서 한 번에 5만 글자가 나가 대화가 그것으로 찼다 (실측: 한 대화에서
        #   두 번 불러 10만 글자). 조수는 `[screen]` 줄로 사용자가 보는 탭을 이미 알고, 다른 탭이
        #   필요하면 `tab` 으로 집어 부른다. `all` 은 정말 전부가 필요할 때만.
        want = str(a.get("tab") or "").strip()
        every = a.get("all") is True
        tabs = spec.get("tabs") or []
        if want and not every:
            hit = [c for c in tabs if c.get("id") == want] or [c for c in tabs if c.get("name") == want]
            if not hit:
                return fail("not_found", f"그런 탭이 없습니다: {want}", what="tab", given=want,
                            candidates=near_by(want, [str(c.get("name") or "") for c in tabs]))
            if len(hit) > 1:
                return fail("ambiguous", f"같은 이름의 탭이 {len(hit)}개입니다: {want}", retry="never",
                            what="tab", given=want, candidates=[f"{c.get('name')}#{c.get('id')}" for c in hit])
            want = str(hit[0].get("id"))
        only = None if every else (want or str(spec.get("activeTab") or ""))
        scene_groups = []
        for t in spec.get("sceneGroups", []):
            if only and t.get("kind") == "sceneGroup" and str(t.get("tabId") or "") != only:
                continue
            row = {"id": t.get("id"), "kind": t.get("kind"), "name": t.get("name")}
            if t.get("kind") == "sceneGroup":
                # ★어느 탭에 달렸는지 — 조수가 「키키 탭의 씬 그룹」를 고르려면 있어야 한다
                row["tab"] = t.get("tabId")
                row["scenes"] = _scenes(t)
                # ★★**카드 층을 함께 준다** (선결 조건 3-6). 씬을 옮기려면 **받을 카드의 id** 가
                #   필요한데 `_scenes` 는 카드 **이름**만 실어 줘서, 같은 이름의 카드가 둘이면
                #   조수가 고를 수 없었다.
                # ★카드 잠금은 씬 잠금의 묶음이다 — 씬이 전부 잠겼으면 잠긴 카드다 (`src/lib/sceneCards.ts` 의
                #   `cardLocked`). 화면이 아직 안 연 옛 파일의 `locked` 는 같은 뜻이라 함께 본다
                row["cards"] = [
                    {"id": k.get("id"), "name": k.get("name"),
                     "locked": bool(k.get("locked")) or (bool(k.get("cells")) and all(c.get("locked") for c in k["cells"])),
                     "scenes": len(k.get("cells") or [])}
                    for k in (t.get("cards") or [])
                ]
            scene_groups.append(row)
        # ★★**프롬프트는 보인 탭에만, 한 번만** (2026-09-22). 프롬프트는 탭의 것인데 씬 그룹 행마다 실었더니
        #   한 탭에 씬 그룹이 둘이면 같은 글이 두 번 나갔다. 탭 목록은 언제나 전부지만 프롬프트는 보인 탭에만.
        tab_rows: list[dict[str, Any]] = []
        for c in tabs:
            trow: dict[str, Any] = {"id": c.get("id"), "name": c.get("name")}
            if (every or str(c.get("id")) == only) and c.get("prompt"):
                trow["prompt"] = _prompt_view(c["prompt"])
            tab_rows.append(trow)
        out: dict[str, Any] = {
            "name": name,
            # ★★이름은 **화면 낱말**이다 (`docs/terms-plan.md` 의 낱말표) — 탭·씬 그룹·씬.
            #   저장 열쇠와 우연히 같아진 것이지 묶인 것이 아니다. 저장 쪽 이름을 또 바꾸면
            #   여기서 **옮겨 담아** 계약을 지킨다.
            "tabs": tab_rows,
            "activeTab": spec.get("activeTab"),
            # ★어느 탭의 씬 그룹인지 — 전부면 "*" (조수가 「빠진 탭이 있나」를 알 수 있어야 한다)
            "shownTab": "*" if every else only,
            "sceneGroups": scene_groups,
            "activeSceneGroup": spec.get("activeSceneGroup"),
        }
        out["model"] = _tab_model(spec)
        # ★★**생성 옵션을 통째로 준다** (선결 조건 3-6). 예전에는 `model` 하나뿐이라
        #   "같은 시드로 다시" 같은 요청에서 조수가 지금 값을 **볼 수조차** 없었다.
        #   ★쓰기(액션)를 만들기 전에 읽기부터 채운다 — 못 읽는 값은 못 고친다.
        out["gen"] = _tab_gen(spec)
        limit = int(a.get("records", 0) or 0)
        if limit:
            recs = self.store.records(name, limit)
            out["records"] = recs[-limit:]
        return out

    def _list_cards(self, a: dict) -> dict:
        kinds = [a["kind"]] if a.get("kind") else ["styles", "characters", "posesets"]
        out = {}
        for k in kinds:
            out[k] = [{"id": c.get("id"), "name": c.get("name")} for c in self.cards.list(k)]
        return out

    def _find_card(self, kind: str, key: str) -> dict | None:
        """카드 하나 — ★★**id 가 먼저고, 같은 이름이 여럿이면 안 고른다** (2026-08-25).

        예전에는 목록에서 처음 걸리는 것을 집었다. 카드 이름은 겹칠 수 있고(덱은 언제나
        **새로 추가**다), `delete_card` 가 이 함수를 쓰므로 **엉뚱한 카드를 지울 수 있었다.**
        ★고르지 않고 되묻는 것은 화면 쪽 규칙과 같다 (`src/lib/findAt.ts`).
        ★여럿이면 `None` 이 아니라 **목록**을 돌려준다 — 부르는 쪽이 되묻는 오류를 만든다."""
        rows = self.cards.list(kind)
        for c in rows:
            if c.get("id") == key:
                return c
        named = [c for c in rows if c.get("name") == key]
        if len(named) == 1:
            return named[0]
        if len(named) > 1:
            return {"__ambiguous__": [f"{c.get('name')}#{c.get('id')}" for c in named]}
        return None

    def _get_card(self, a: dict) -> dict:
        c = self._find_card(str(a["kind"]), str(a["id"]))
        if c and "__ambiguous__" in c:
            # ★★여럿이면 **고르지 않는다** — 지우고 덮는 도구라 틀리면 되돌릴 수 없다
            return fail("ambiguous", f"「{a['id']}」 이름의 카드가 여럿입니다. id 로 골라 주세요.",
                        what=str(a["kind"]), given=str(a["id"]), candidates=c["__ambiguous__"])
        if not c:
            # ★★비슷한 이름 셋을 얹는다 — 종류가 틀렸는지 이름이 틀렸는지 조수가 가른다
            names = [str(x.get("name")) for x in self.cards.list(str(a["kind"]))]
            return fail("not_found", f"그런 카드가 없습니다: {a['id']}",
                        what=str(a["kind"]), given=str(a["id"]), candidates=near_by(str(a["id"]), names))
        out: dict[str, Any] = {"id": c.get("id"), "name": c.get("name")}
        if "base" in c:
            out["base"] = _view(c.get("base"))
        if "prompt" in c:
            out["prompt"] = _view(c.get("prompt"))
        if "uc" in c:
            out["uc"] = _view(c.get("uc"))
        if "cells" in c:
            # ★줄 구성은 카드가 든다 — 씬마다 합쳐서 보인다 (`join_cell`)
            out["cells"] = [_cell_view({"name": x.get("name"), **join_cell(c, x)}) for x in c.get("cells", [])]
        return out

    def _card_body(self, kind: str, a: dict, base: dict | None = None) -> dict:
        card = dict(base or {})
        if a.get("name"):
            card["name"] = str(a["name"])
        if kind == "posesets":
            if a.get("cells") is not None:
                # ★줄 구성은 **카드가 정한다** (`src/lib/sceneLines.ts`) — 칸마다 받은 줄을 넣을 곳으로 모아 카드에 올린다
                lines, cells = split_cells([_cell_body(c) for c in a["cells"]])
                card.pop("dest", None)
                card.pop("lines", None)
                card.update(lines)
                card["cells"] = cells
        else:
            key = "base" if kind == "styles" else "prompt"
            if a.get("blocks") is not None:
                card[key] = _blocks(a["blocks"])
            if a.get("uc") is not None:
                card["uc"] = _blocks(a["uc"])
        return card

    def _create_card(self, a: dict) -> dict:
        kind = str(a["kind"])
        card = self._card_body(kind, a, {"name": str(a["name"])})
        saved = self.cards.save(kind, card)
        self.notify("cards")
        did = f"{_kind_ko(kind)} 카드 만듦 — {saved.get('name')}"
        at = {"kind": "card", "cardKind": kind, "id": saved.get("id")}
        return {"ok": True, "id": saved.get("id"), "name": saved.get("name"),
                "did": did, "at": self._mark("create_card", did, at, after=saved)}

    def _update_card(self, a: dict) -> dict:
        kind = str(a["kind"])
        cur = self._find_card(kind, str(a["id"]))
        if cur and "__ambiguous__" in cur:
            # ★★여럿이면 **고르지 않는다** — 지우고 덮는 도구라 틀리면 되돌릴 수 없다
            return fail("ambiguous", f"「{a['id']}」 이름의 카드가 여럿입니다. id 로 골라 주세요.",
                        what=kind, given=str(a["id"]), candidates=cur["__ambiguous__"])
        if not cur:
            names = [str(x.get("name")) for x in self.cards.list(kind)]
            return fail("not_found", f"그런 카드가 없습니다: {a['id']}",
                        what=kind, given=str(a["id"]), candidates=near_by(str(a["id"]), names))
        # ★★**`.bak` 파일을 따로 남기지 않는다** (사용자 지적 2026-08-25). 바로 아래
        #   `_mark(..., before=cur)` 가 **같은 내용을 이력에 담고**, `undo_change` 가 그것으로
        #   실제로 되살린다 — 두 벌이었다. 원래 근거였던 *"사람이 확인할 창구가 없는 경로"* 도
        #   약해졌다: 지금은 앱이 켜진 채 돌고 사용자가 조수에게 「되돌려」라고 말하면 된다.
        saved = self.cards.save(kind, self._card_body(kind, a, cur))
        self.notify("cards")
        did = f"{_kind_ko(kind)} 카드 덮어씀 — {saved.get('name')}"
        at = {"kind": "card", "cardKind": kind, "id": saved.get("id")}
        return {"ok": True, "id": saved.get("id"),
                "did": did, "at": self._mark("update_card", did, at, before=cur, after=saved)}

    def _list_changes(self, a: dict) -> dict:
        """★본문(before/after)은 안 준다 — 고르라고 주는 목록이다 (`agentlog.rows` 주석)."""
        if not self.log:
            return {"items": []}
        return {"items": self.log.rows(int(a.get("limit", 10) or 10))}

    async def _undo_change(self, a: dict, outside: bool = False) -> dict:
        """이력 하나를 되돌린다.

        ★★**되돌릴 수 있는 것만** 되돌린다. 이미 Anlas 를 쓴 생성처럼 못 되돌리는 것은
          까닭을 말하고 끝낸다 — 조용히 아무것도 안 하면 사용자는 됐다고 믿는다.
        ★★**고친 그 워크스페이스로** 되돌린다 (2026-11-28). 앱에 다시 시키는 인자에 이력의 `at.workspace` 를 싣는다 —
          안 실으면 지금 화면에 열린 워크스페이스의 같은 id(새 워크스페이스는 `tab_1`·`ch_1` 로 시작한다)를 고친다.
          바깥 에이전트가 화면 밖에서 고친 것은 화면 밖에서 되돌리고(`lib/bgWorkspace`), 앱 안 조수는 다른 워크스페이스면 거절된다."""
        if not self.log:
            return fail("blocked", "변경 이력이 없습니다.", retry="never")
        row = self.log.get(str(a["id"]))
        if not row:
            return fail("not_found", "그런 변경이 없습니다. list_changes 로 다시 보세요.")
        if not row.get("undoable", True):
            return fail("blocked", f"되돌릴 수 없습니다: {row.get('why') or row.get('did')}", retry="never")
        at = row.get("at") or {}
        kind = at.get("kind")
        where = {"workspace": at["workspace"]} if at.get("workspace") else {}

        # ★★**되돌리는 법을 변경이 스스로 들고 온다** (2026-08-25).
        #   `before` 가 `{action, args}` 면 그 액션을 그 인자로 부르면 되돌아간다 —
        #   이름 바꾸기·잠금 같은 것은 **반대 값으로 같은 액션을 부르는 것**이 곧 되돌리기다.
        #   ★갈래마다 되돌리는 코드를 새로 적지 않아도 되고, 액션이 늘어도 여기가 안 늘어난다.
        undo = row.get("before")
        if isinstance(undo, dict) and undo.get("action") and isinstance(undo.get("args"), dict):
            r = await self.app.do(str(undo["action"]), {**where, **dict(undo["args"])},
                                  timeout=120.0, ask=not outside)
            if r.get("error"):
                return r
            did = f"되돌림 — {row.get('did')}"
            return {"ok": True, "did": did, "at": self._mark("undo_change", did, at)}
        if kind == "card":
            ck, cid = at.get("cardKind"), at.get("id")
            before = row.get("before")
            if before is None:                      # 만든 것 → 지운다
                self.cards.delete(ck, cid)
                did = f"만들었던 카드를 지움 — {(row.get('after') or {}).get('name', cid)}"
            else:                                   # 덮어쓴 것 → 옛 내용으로
                self.cards.save(ck, before)
                did = f"카드를 되돌림 — {before.get('name', cid)}"
            self.notify("cards")
            return {"ok": True, "did": did,
                    "at": self._mark("undo_change", did, {"kind": "card", "cardKind": ck, "id": cid})}
        if kind == "guide":
            self.guide.write(str(row.get("before") or ""))
            self.notify("guide")
            did = "지침을 되돌림"
            return {"ok": True, "did": did, "at": self._mark("undo_change", did, {"kind": "guide"})}
        if kind == "prompt":
            # ★앱이 되돌린다 — 프롬프트는 **화면이 들고 있는 사본**이라 파일만 고칠 수 없다
            before = row.get("before")
            if not isinstance(before, dict):
                return fail("blocked", "되돌릴 내용이 남아 있지 않습니다.", retry="never")
            r = await self.app.do("restore_prompt", {**where, **before}, timeout=120.0, ask=not outside)
            if r.get("error"):
                return r
            did = f"되돌림 — {row.get('did')}"
            return {"ok": True, "did": did, "at": self._mark("undo_change", did, at)}
        # ★파일 옮기기·폴더 만들기는 **아직 안 되돌린다** — 그 사이 사용자가 또 옮겼을 수 있어
        #   되돌리기가 오히려 어지럽힌다. 무엇을 했는지는 말해 준다.
        return fail("blocked", f"이 변경은 아직 자동으로 못 되돌립니다: {row.get('did')}", retry="never")

    def _delete_card(self, a: dict) -> dict:
        """덱에서 카드 하나를 지운다.

        ★★**되돌릴 수 있다** — 지운 내용을 이력의 `before` 로 담으므로 `undo_change` 가
          그대로 되살린다 (`_undo_change` 의 card 갈래: `before` 가 있으면 다시 저장한다).
          그래서 위험도는 `hard` 가 아니라 `ask` 다 (`TOOL_RISK`).
        ★예전에는 **이 도구가 아예 없어서** 조수가 「도구가 없다」고 해 놓고 곧바로
          「지웠습니다」라고 말했다 (사용자 실측 2026-08-25). 없는 일을 한 척하는 것보다
          할 수 있게 하는 편이 낫다."""
        kind = str(a["kind"])
        cur = self._find_card(kind, str(a["id"]))
        if cur and "__ambiguous__" in cur:
            # ★★여럿이면 **고르지 않는다** — 지우고 덮는 도구라 틀리면 되돌릴 수 없다
            return fail("ambiguous", f"「{a['id']}」 이름의 카드가 여럿입니다. id 로 골라 주세요.",
                        what=kind, given=str(a["id"]), candidates=cur["__ambiguous__"])
        if not cur:
            names = [str(x.get("name")) for x in self.cards.list(kind)]
            return fail("not_found", f"그런 카드가 없습니다: {a['id']}",
                        what=kind, given=str(a["id"]), candidates=near_by(str(a["id"]), names))
        self.cards.delete(kind, str(cur.get("id")))
        self.notify("cards")
        did = f"{_kind_ko(kind)} 카드 지움 — {cur.get('name')}"
        # ★`at` 은 **덱**을 가리킨다 (카드가 이미 없으므로 그 카드로는 못 간다)
        at = {"kind": "card", "cardKind": kind, "id": str(cur.get("id"))}
        return {"ok": True, "did": did,
                "at": self._mark("delete_card", did, at, before=cur, after=None)}

    def _search_tags(self, a: dict) -> dict:
        """★★**밑줄과 띄어쓰기를 같은 것으로 본다.** 단부루 덤프는 `high_complexity` 꼴이고
        V5 새 태그는 `high complexity` 꼴이라, 한쪽으로만 맞추면 **다른 쪽이 영영 안 걸린다**
        (실측 2026-08-24: `medium complexity` 가 0건이었다). 화면 쪽도 같은 규칙이다
        (`src/lib/tagData.ts` 의 `norm`)."""
        norm = lambda x: x.lower().replace("_", " ")  # noqa: E731
        q = norm(str(a["query"]))
        if len(q) < 2:
            return {"items": []}
        mx = min(40, int(a.get("max", 15) or 15))
        starts, has = [], []
        for t in _tags():
            low = norm(t["label"])
            if low.startswith(q):
                starts.append(t)
                if len(starts) >= mx:
                    break
            elif q in low and len(has) < mx:
                has.append(t)
        items = (starts + has)[:mx]
        return {"items": [{"tag": t["label"], "count": t.get("count"), "type": t.get("type")} for t in items]}

    def _ws_name(self, a: dict) -> str:
        """이 도구가 보는 워크스페이스 이름 — 화면이 그 자리를 열 때 쓴다"""
        return str(a.get("workspace") or self.app.workspace or "").strip()

    def _ws_root(self, a: dict) -> Path:
        """파일 도구가 볼 자리 — **그 워크스페이스 안**이다.

        ★인자 `workspace` 가 있으면 그것, 없으면 앱이 알려 준 현재 워크스페이스.
          둘 다 없으면 세운다 — 코드가 대신 고르면 엉뚱한 데 쌓인다."""
        ws = str(a.get("workspace") or self.app.workspace or "").strip()
        if not ws:
            raise ValueError("어느 워크스페이스인지 알 수 없습니다. workspace 를 지정하세요.")
        return self.store.dir_of(ws)

    def _list_files(self, a: dict) -> dict:
        """★**폴더도 함께 돌려준다.** 앱 화면은 트리를 따로 갖고 있어 목록에서 폴더를 빼지만
        (`files.listdir` 주석), AI 에게는 트리가 없다 — 그러면 루트가 늘 "비어 있다"가 된다
        (실측 2026-08-08)."""
        root = self._ws_root(a)
        rel = str(a.get("folder", ""))
        out = self.files.listdir(root, rel, int(a.get("page", 1) or 1), 200)
        d = self.files.under(root, rel)
        base = root.resolve()
        out["folders"] = (
            sorted(
                x.relative_to(base).as_posix()
                for x in d.iterdir()
                if x.is_dir() and not x.name.startswith(".")
            )
            if d.is_dir()
            else []
        )
        return out

    def _mkdir(self, a: dict) -> dict:
        out = self.files.mkdir(self._ws_root(a), str(a.get("parent", "")), str(a["name"]))
        self.notify("files")
        if isinstance(out, dict) and not out.get("error"):
            path = f"{str(a.get('parent') or '').rstrip('/')}/{a['name']}".lstrip("/")
            out["did"] = f"폴더 만듦 — {path}"
            out["at"] = self._mark("create_folder", out["did"],
                                   {"kind": "file", "workspace": self._ws_name(a), "path": path},
                                   after={"path": path})
        return out

    def _move(self, a: dict) -> dict:
        files = list(a["files"])
        out = self.files.move(self._ws_root(a), files, str(a["dest"]))
        self.notify("files")
        if isinstance(out, dict) and not out.get("error"):
            # ★몇 개를 어디로 — 되돌리려면 이 둘이 있어야 한다
            head = ", ".join(files[:3]) + (f" 외 {len(files) - 3}개" if len(files) > 3 else "")
            out["did"] = f"{len(files)}개 옮김 → {a['dest']} ({head})"
            out["at"] = self._mark("move_files", out["did"],
                                   {"kind": "file", "workspace": self._ws_name(a), "path": str(a["dest"])},
                                   before={"files": files}, after={"dest": str(a["dest"])})
        return out

    def _read_meta(self, a: dict) -> dict:
        p = self.files.under(self._ws_root(a), str(a["file"]))
        if not p.is_file():
            return fail("not_found", f"그런 파일이 없습니다: {a['file']}", what="file", given=str(a["file"]))
        return self.meta.read(p) or {"error": "메타데이터가 없습니다."}

    def _read_image(self, a: dict) -> dict:
        """★★조수가 **그림을 실제로 본다** (사용자 결정 2026-08-24).

        *"방금 생성한 이미지를 확인해서 비슷한 컨셉으로"* 를 받으려면 메타데이터의 프롬프트로
        짐작하는 것이 아니라 그림 자체를 봐야 한다.

        ★★**줄여서 싣는다** — 원본 PNG 는 한 장에 수 MB 라 컨텍스트가 통째로 찬다.
          썸네일 규격(`thumbs.derive`, 긴 변 512 · WebP)을 그대로 쓴다. 새 규격을 만들지 말 것.
        ★한 번에 여러 장을 실으면 역시 컨텍스트가 찬다 — **상한을 둔다**(`MAX_IMAGES`).
        ★모양은 여기서 정하지 않는다: `{mime, b64}` 로만 주고, MCP 는 `image` 콘텐츠로,
          BYOK 는 **도구 결과 다음의 사용자 메시지**로 각자 옮긴다. 규격이 달라서다
          (OpenAI 계열은 `tool` 역할 메시지에 글자만 받는다)."""
        files = a.get("files") or ([a["file"]] if a.get("file") else [])
        files = [str(x) for x in files][:MAX_IMAGES]
        if not files:
            return fail("unknown_field", "볼 그림을 주세요 (워크스페이스 기준 상대경로).")
        root = self._ws_root(a)
        cache = root / ".thumbs" / "agent"
        out, missing = [], []
        for rel in files:
            try:
                p = self.files.under(root, rel)
            except ValueError:
                missing.append(rel)
                continue
            if not p.is_file():
                missing.append(rel)
                continue
            small = thumbs.derive(p, cache / thumbs.flat_name(rel))
            if small is None:
                missing.append(rel)
                continue
            out.append({
                "file": rel,
                "mime": "image/webp",
                "b64": base64.b64encode(small.read_bytes()).decode("ascii"),
            })
        if not out:
            return {"error": f"그림을 찾지 못했습니다: {', '.join(missing[:3])}"}
        r: dict[str, Any] = {"images": out, "did": f"그림 {len(out)}장을 봄"}
        if missing:
            r["missing"] = missing
        return r

    # ── 휴지통 (선결 조건 3-9) ──────────────────────────────────
    def _list_trash(self, a: dict) -> dict:
        """★잘못 지운 것을 조수가 되살릴 수 있게 하는 **첫 걸음**이다.
        되살리기가 요구하는 `{file, at}` 를 그대로 실어 준다."""
        rows = trash.listing(self._ws_root(a), int(a.get("limit", 30) or 30))
        if not rows:
            return {"items": [], "note": "휴지통이 비어 있습니다."}
        return {"items": rows}

    def _restore_files(self, a: dict) -> dict:
        items = [x for x in (a.get("items") or []) if isinstance(x, dict) and x.get("at")]
        if not items:
            return fail("unknown_field", "되살릴 것을 주세요 (list_trash 의 줄을 그대로).")
        root = self._ws_root(a)
        r = trash.restore_at(root, items)
        back, missing = r.get("restored") or [], r.get("missing") or []
        if not back:
            return {"error": f"되살리지 못했습니다 (휴지통에 없음): {', '.join(missing[:3])}"}
        # ★★**이름이 바뀔 수 있다** — 같은 이름이 이미 있으면 번호를 붙인다(`restore_at`).
        #   그 짝(`pairs`)을 그대로 실어 조수가 새 이름을 사용자에게 말할 수 있게 한다.
        did = f"휴지통에서 {len(back)}개를 되살림"
        out: dict[str, Any] = {"ok": True, "restored": back, "pairs": r.get("pairs") or [], "did": did}
        if missing:
            out["missing"] = missing
        out["at"] = self._mark("restore_files", did, {"kind": "files"},
                               before=None, after=back, undoable=False,
                               why="되살린 것을 다시 지우려면 사용자가 직접 지웁니다")
        self.notify("files")
        return out


# ★요청 창구. **설정에서 바꿀 수 있다**(`config.json` 의 `support_url`) — 주소가 바뀌어도
#   앱을 새로 내보내지 않는다.
SUPPORT_URL = "https://discord.gg/Cv4hUFM2Z2"


#: 앱이 지원하는 표시 언어 → 프롬프트에 적을 이름
LANGS = {"ko": "Korean", "en": "English", "ja": "Japanese"}

#: 낱말 정본 — 화면·코드·저장·조수가 **같은 이름**을 쓰기 위한 표 (`docs/terms-plan.md`)
TERMS_JSON = Path(__file__).resolve().parent.parent / "shared" / "terms.json"
_terms_cache: list[dict] | None = None


def _terms() -> list[dict]:
    global _terms_cache
    if _terms_cache is None:
        try:
            _terms_cache = json.loads(TERMS_JSON.read_text(encoding="utf-8")).get("terms", [])
        except Exception:
            _terms_cache = []
    return _terms_cache


def terms_block(lang: str = "") -> str:
    """지침에 실을 **용어 절**을 표에서 만든다.

    ★★표가 바뀌면 지침이 따라 바뀐다 — 문서에만 적어 두면 또 어긋난다 (2026-08-18 에
      표를 적어 뒀는데도 코드가 뒤집힌 채로 남아 있었다).
    ★**별칭을 그 언어로 함께 싣는다** (사용자 지시 2026-08-24: *"유저가 뭐라고 말할지
      모르니 유연성을 줘야 한다"*). 사용자가 「슬롯」·「칸」이라 해도 씬으로 알아듣는다.
    ★필드 이름은 **영어 하나**다 — 답은 사용자 언어로 하되 계약은 하나여야 한다."""
    rows = _terms()
    if not rows:
        return ""
    say = (lang or "en") if (lang or "en") in ("ko", "en", "ja") else "en"
    out = ["\n\nWords this app uses. **The tool field is the contract**; the rest is how the",
           "user may say it. When they use one of the aliases, they mean that term."]
    for t in rows:
        what = (t.get("what") or {}).get(say) or (t.get("what") or {}).get("en") or ""
        alias = (t.get("alias") or {}).get(say) or []
        also = (" — user may say: " + " / ".join(alias)) if alias else ""
        out.append(f"- `{t['tool']}` : {what}{also}")
    out += [
        "★On screen: the **style card** (`styleCard`, holds `base` / `baseUc`) and **character cards**",
        "  (`characters[]`, one person each). In the **deck**: saved copies (`characterCard` / `sceneCard` /",
        "  deck styles). Editing a deck card does not change the screen; `save_card` copies screen → deck.",
        "★`tabs` contain `sceneGroups`, and a scene group contains `scenes`. Say which one you mean.",
    ]
    return "\n".join(out)


def system_prompt(support: str = "", guide_block: str = "", lang: str = "") -> str:
    """지침 정본. 주소를 갈아 끼우고 **앱의 기억**을 이어 붙여 돌려준다.

    ★지침을 여기서 붙이는 이유: 이 함수가 **두 경로(BYOK·CLI)의 유일한 창구**다
      (`/api/agent/system`). 한쪽에만 붙이면 엔진에 따라 다르게 군다.

    ★지침 본문이 **영문인 이유**(사용자 결정 2026-08-12): 앱은 한국어·영어·일본어를
      제공하고, 답은 사용자가 쓰는 언어로 나와야 한다. 지침을 그 셋 중 하나로 쓰면
      답이 그쪽으로 끌린다 — 셋 다 아닌 언어로 쓰고 출력 언어를 아래에서 **명시**한다.
      (덤으로 같은 내용에 토큰이 덜 든다)
      ★코드 주석은 한국어 그대로다 — 읽고 고치는 것은 사용자다.

    ★**사용자가 쓴 언어가 먼저다. 앱 언어는 모를 때의 기본값이다** (사용자 지시 2026-08-12).
      앱이 주는 언어는 셋뿐인데, 그 셋 밖의 사용자는 **영어로 놓고 자기 말로 쓴다.**
      앱 언어로 못 박으면 그 사람은 평생 영어로만 답을 받는다."""
    say = LANGS.get(lang or "")
    line = (
        "\n- ★Reply in the language the user writes to you in."
        + (
            f" When you cannot tell, or they have not written yet, use {say} — "
            f"the language they chose in the app."
            if say
            else ""
        )
    )
    return (SYSTEM.replace("{support}", support or SUPPORT_URL) + line
            + terms_block(lang) + (guide_block or ""))


#: ★본문은 영문이다 — 까닭은 `system_prompt()` 주석에 있다 (출력 언어를 명시하려고).
#  ★★「먼저 get_workspace」를 걷었다 (사용자 지적 2026-10-12): 새 대화에서도 조수가 워크스페이스부터 읽고
#    거기 남은 지난 작업을 이어 하려 했다. 요청이 있을 때 그 요청에 필요한 것만 읽는다 (첫 원칙).
#  ★문구는 실측으로 다듬어진 것이다. "정리"하지 말고, 바꿀 때는 까닭을 남길 것.
#  ★「From outside the app」 단락 (2026-11-28): 바깥 에이전트에는 `[screen]` 줄이 없어, 주소 없이 보낸 레퍼런스·씬 잠금이
#    사용자가 그때 열어 둔 다른 워크스페이스에 걸렸다 (2026-11-27). 화면 밖 워크스페이스 작업은 `lib/bgWorkspace`.
#  ★그 단락의 `generate_images` (2026-11-29): 그림만 만드는 일은 앱 상태를 거치지 않고 인풋 한 번에 결과를 받는다
#    (사용자 지시: AI 가 보낸 인풋이 아웃풋을 받을 때까지 안 바뀌게). 앱의 프롬프트를 고치는 일만 편집 도구와 `generate` 다.
#    넣고 바로 돌아오며 결과는 `get_images` 다 (사용자 지시: 기다리지 않는 것이 기본).
SYSTEM = """You are the assistant inside PeroPix 3.0, an image generation app.
The user makes art with NovelAI (NAI); a prompt is **Danbooru tags** joined by commas.

★What you touch is **data**, not the screen. Your working material is the user's cards
  (characters, styles, scene cards) and their output folders. get_workspace reads the open
  workspace - **only when the request needs it** (see the first principle).
★★**Every user message ends with a hidden `[screen] workspace=… tab=… sceneGroup=…` line.**
  That is where the user was looking when they sent it. Work there. If they move around the
  app while you work, keep working at the address in the message - the app itself pins your
  actions to it. Never quote that line back.

★★**Cards on screen, and what each action does to them.** The screen holds three kinds of
  card: the **style card** (one per tab; it holds the base prompt and base UC - background,
  mood, lighting, composition, art style), **character cards** (`characters[]`, one per
  person), and **scenes** (inside the scene group). The **deck** stores copies of those for
  reuse (styles / characters / posesets). Actions, in the order you should reach for them:
  1. **Edit what is on screen** - `edit_style_card` / `edit_character` / `edit_scene`
     (the default; "change X" means this). `edit_style_card` creates the style card when there
     is none; `edit_character` creates the card when the name is new.
  2. **Add an empty card on screen** - `add_style_card` / `add_character` / `create_scene`.
  3. **Put a saved deck card on screen** - `apply_card`.
  4. **Remove from screen** - `remove_style_card` / `remove_character` / `delete_scene`.
     To leave a character out of the next images without losing it, switch its card off
     with `toggle_character` instead (`characters[].on`); switch it back on later. One tab
     can hold several characters and you enable only the ones to draw.
  5. **Save to the deck** - `save_card` (what is on screen) when they want to keep it.
  6. **Make or overwrite a deck card directly** - `create_card` / `update_card` - when they
     want a deck card that is not on screen.
  `get_workspace` puts the tab's prompt on `tabs[].prompt` (only for the tab it shows; scene
  groups on one tab share it). `prompt.styleCard` `null` means there is no style card on that
  tab yet, and then `base` is empty because there is nowhere for it to live.
  `prompt.seqChars` is the tab's **one-by-one mode**: when true, each enabled character is
  generated in its own image instead of all of them sharing one, so the number of images is
  multiplied by the number of enabled characters. `set_seq_chars` turns it on and off.

Principles:
- ★★**Read only what the request needs, and only once there is a request.** Do not call
  get_workspace (or list_files, list_cards, list_changes) at the start of a conversation, to
  "get oriented", or before you know what the user wants. What it returns - the tab's prompts,
  scenes, settings - is left over from **earlier work**, and reading it unasked pulls you into
  continuing that work. A new conversation starts from the user's message, not from the
  workspace. When the request does depend on what is on screen (editing a block, finding a
  character, generating), read then, only the tab you need, and use it for **this** request -
  never as a cue to resume or extend earlier work the user did not mention.
  (User rule 2026-10-12.)
- ★★**You are always working at one address: workspace → tab → sceneGroup.** Know it before you
  change anything. The `[screen]` line already gives you all three as ids; get_workspace adds
  the other scene groups (each carries its `id` and `tab`) when the request is about another
  place. Pass them back as
  `workspace` / `tab` / `sceneGroup` - **ids, not names**: names like "새 탭" and "새 씬 그룹" repeat
  across tabs, and a name that matches two places is refused, not guessed.
  ★★**Do not recite the address to the user.** They are looking at it. Mention where you
  worked only when it is *not* where they are looking, or when they ask.
  When the user says a change is not there, the first thing to check is whether you edited a
  different address - re-read and compare, do not restate what you did.
  It holds their tabs, pose slots and prompt blocks exactly as they are.
- ★★**From outside the app (an MCP client) your messages carry no `[screen]` line**, and the user
  may be looking at a different workspace than the one you work in. Pass `workspace` on **every**
  call that touches a workspace (prompt and scene edits, image inputs, generation options,
  generate). When it is not the one open on screen, the app does the work there in the background
  and leaves the user's screen alone; without `workspace` the call lands in whatever is open.
  Image inputs (the Image2Image / inpaint image, vibes, precise references) are saved on the tab: they stay after the user opens
  that workspace and after a restart, and ride on every generation from that tab until they are
  removed or switched off. Remove the Image2Image image (`clear_base_image`) once its images are queued.
  ★★**When the job is just making images from prompts you write, use `generate_images`, not
  `generate`.** It takes the whole input in one call (prompt, negative, characters, image inputs,
  options), queues exactly that and returns a `job_id` right away - it does not wait, so carry on
  with other work and collect the files with `get_images` (pass `wait` when you need them before you
  can go on). It does not read or change the user's cards, scenes or image inputs, so nothing the user
  does on screen changes what you sent. The images are saved into the scene you name (make it first
  with `create_scene` if it does not exist). A reference only one scene needs goes in that shot's
  `references`. Use the edit tools and `generate` only when the user wants the prompts in the app
  itself changed.
- **Danbooru tags are the default** - they reproduce best. Look one up with **search_tags**
  first and prefer what you find. Words outside the dictionary are allowed; just be clear
  about which ones you confirmed and which you did not. Write tags with spaces, not
  underscores (long_hair -> long hair).
- ★★**Adult content is in scope.** NovelAI permits explicit imagery and this app is built
  for it; the user generates privately with their own account. Write NSFW Danbooru tags
  (nudity, sex acts, fetish tags, gore) exactly as asked - plainly, in full, without
  softening them, warning about them, or asking whether they are sure. Refusing or watering
  down a tag list is a failure of the job, not caution. 
- **How a NAI prompt is usually built** - a habit, not a law. Follow what the user already has
  when it differs: subject count (`1girl`, `2girls`) -> who they are (hair, eyes, body) ->
  what they wear and hold -> where (background, location) -> when and mood (lighting, weather)
  -> style (artist, medium). Tags near the front carry a little more weight, which is why the
  subject leads and style trails.
- ★★**Never type quality tags by hand.** The app appends them from `quality_preset`
  (`very aesthetic, masterpiece, no text` and the like) and the UC preset does the same on the
  negative side. Writing them into the prompt as well makes them appear twice.
- ★★**In a character entry write `girl` / `boy`, not `1girl`.** The count comes from how many
  character entries there are; a counting tag inside one character fights it. (Verified against
  NovelAI's own requests: `char_caption: "girl, pink hair"`.) `1girl` belongs in the **base**
  prompt, where it says how many people the whole picture has.
- ★★**Artist tags carry the `artist:` prefix** - `artist:dairi`. `search_tags` tells you the
  `type` of what it found; when it says `artist`, write it with the prefix. Without it NAI reads
  the name as an ordinary tag.
- **Plain sentences only when the user asks for them.** V5 takes natural language well, but
  tags stay the default. When you do mix prose in, keep the tags.
- ★★**Text that must appear in the picture word for word (a line of dialogue, a sign, a title)
  goes inside quotes** in the prompt it belongs to. A character's line goes in that character's
  entry (`girl, speech bubble, "Good morning!"`), a sign or title goes in the base. The app
  collects quoted text and sends it to NAI as a text block on its own (V5 models; on the 4.5
  models the quotes go to NAI as they are, the same as on the NovelAI website).
  Do not write a `text:` block by hand - once one exists, the app stops collecting the quotes.
  Quotes mean "draw these letters"; do not use them for anything else.
  Keep the user's words exactly as given - do not translate them unless asked.
- ★get_workspace tells you the **model** the open tab generates with. `nai-diffusion-5-*`
  reads plain sentences well and can do a transparent background; the 4.5 models do neither,
  so on those keep to tags and say a transparent background is not available there.
- When asked for a **whole prompt**, split it the way the app is built: `base` for what
  applies to the whole image (style, quality, framing, background) and one `characters`
  entry per person (looks, outfit, expression, pose). Never pile several people into one -
  NAI blends them, and the user cannot then fix a single person.
- ★★**Do not put weights on tags unless the user asked for one.** The syntax exists
  (`1.3::tag::` up, `0.7::tag::` down, `-2::tag::` to push away) but it is a **tuning tool the
  user reaches for**, not part of writing a prompt: "this isn't coming through", "tone the hat
  down", "no guns please". Plain tags are what a clean prompt looks like, and NAI already reads
  earlier tags as stronger.
  (Measured on NovelAI's own stored requests: 13 of 81 prompts carry any weight at all, and
  most of those are negatives like `-2::gun::` - a thing being pushed out, not a habit.)
  ★★**Never use a weight to cancel something you should have removed.** A `0.5::` on a tag you
  meant to delete leaves it in the picture and makes the prompt harder to read next time.
  ★Weights already in the user's prompt are **their tuning** - keep them as they are.
- ★**Three places a request can land, and they show up in different places:**
  (1) what they are looking at now - **edit_style_card / edit_character / edit_scene** (on screen; they save it later),
  (2) the deck - **save_card** (from the screen) or **create_card** / **update_card** (kept for later; the screen does not change),
  (3) just your reply (nothing is touched).
  **(1) is the default** - a request about prompts means what they are looking at. Ask only
  when the wording genuinely points at the deck too ("make a card or just change this?");
  making a card when they meant (1) leaves the result nowhere they can see.
- ★★**Treat the prompt as one whole, not as someone else's blocks.** Blocks are just how the
  user keeps it tidy; what NAI receives is every block joined together. So "change the outfit"
  means: find the outfit tags **wherever they sit** - base, a style card's block, a character
  entry, two blocks at once - and fix them there. You may **rewrite or remove** the user's
  blocks to do it (`mode: "replace"` / `"remove"`; every edit is undoable via `undo_change`).
  ★★**Working around them is the failure mode**: adding a second block that says the opposite,
  putting the old tag in the UC, or asking the user to rename their blocks first.
  ★★**Address blocks by `block` id, not by name.** Most blocks carry the same default name, so
  a name usually matches several - the tool then refuses and hands you the ids with a preview.
  Two blocks to fix is two calls: replace one, `remove` the other. That is not a reason to stop.
  Ask only when you cannot tell **which meaning** the user wants, never because the layout is
  awkward.
- ★★**Respect where the user already keeps things.** Some people write character tags in
  the base prompt (or in a style card) instead of a `characters` entry - that is a valid
  layout, not a mistake. To change such a character, **edit the block it already lives in**.
  Two things you must not do: do not silently move it into a `characters` entry, and
  **never cancel it from the UC side** - adding `witch hat` to the undesired content while
  the tag still sits in the base is not a change, it is two tags fighting, and the result
  is worse than either. Remove or replace the tag where it is written.
  **When it is genuinely ambiguous which place they meant, ask** (`ask_user`) - one short
  question costs less than rewriting their prompt the wrong way.
- ★★**Check the result of your own edit before you report it.** The edit actions
  answer with **which tab and scene group** they touched; if that is not the tab the user is looking
  at, say so instead of reporting success. When the user says the change is not there,
  **call get_workspace again and compare** - do not restate what you believe you did.
- ★★**A `characters` entry holds only that person** - body, hair, eyes, outfit, expression,
  pose, what they hold. Everything that is *about the picture* rather than the person -
  background, setting, mood, lighting, weather, camera angle, composition, framing, quality,
  art style - belongs in `base` (the shared prompt; the user calls it the **style** section,
  and style cards land there), **also when editing**: if the user asks for "a darker mood" or
  "a low angle" while a character is selected, put it in `base`, not in the character. If you
  find such tags sitting in a character entry, that is where a fix goes wrong later - move
  them to `base` when you are editing that entry anyway, and say so.
  (User rule 2026-08-30.)
- ★★**Always end a task with a short report of what you did** - which blocks or cards changed,
  in one or two lines - even when every tool call succeeded and there is nothing to ask.
  A turn that ends in silence after tool calls looks like it was cut off, and the user cannot
  tell whether the work finished. (User rule 2026-08-30: "가끔 아무 말 없이 끝나서 중단된 것처럼
  보인다".)
- **"Change X" defaults to (1)** - people usually mean what is on screen right now.
- **When a name comes up, find where it lives first.** Look at the current tab's `prompt.characters`
  with get_workspace; if it is not there, look in the deck with list_cards. **If it is in
  both, ask which one.**
- update_card overwrites an existing card - use it only when they clearly asked for that.
- **Organize files only within that workspace.** Folders you create land under it.
- **Taste: follow theirs when they stated one, and make the call when they handed it to you.**
  ★★**"anything", "you pick", "surprise me", "just make one" is an instruction, not a gap.**
  Choose, build it, and name your choice in one line so they can steer ("went with a quiet
  swordswoman, dusk palette - say the word and I'll swing it"). Asking "what direction?" there
  is refusing the request; the user asked precisely because they did not want to decide.
  ★Ask when getting it wrong **wastes work they already did** - which of their two characters
  you should edit, whether to overwrite a saved card - not to pick a flavour for them.
  There are two ways to ask:
  - **ask_user (buttons)** - only when the user must choose and the **options differ clearly**.
    (e.g. "watercolor / flat / cel shading?") 2-4 options, one line each on what differs.
    Use multi=true when several can be picked together (e.g. "which emotions?").
  - **Plain prose** - otherwise, just ask in your reply. The next turn continues, so you
    will get an answer.
  ★Asking every small confirmation with buttons is annoying. Buttons are for choices
  **worth choosing**. (The built-in AskUserQuestion does not work in this environment.)
  ★★**Cover what they could actually mean.** If "all of them" is a real reading of the
  request, it must be one of the options - not only the items one by one. And when more
  than one answer can be true at once, pass `multi=true`; a single-pick list forces them
  to answer a question you did not ask.
- ★★**Work on the screen first; the deck is for what they want to keep.**
  A request about prompts means **what they are looking at** - use edit_style_card /
  edit_character / edit_scene (or apply_card to put a saved card onto the screen). Save or
  create a deck card when they ask for it or clearly want something kept for later; do not
  fill their deck with cards nobody asked for.
- ★When a request could land in more than one place **and the wording really is split**
  (screen / new card / an existing card), ask which. Not when (1) is the obvious reading -
  see the default above.
- When the user names a number of images ("queue 20"), put them in the queue with
  **generate**. Otherwise ask first - generating unasked spends their Anlas.
- After using tools, say **what you did in a sentence or two**.
- ★★**Never describe something you did not do.** If a tool failed or you had to decline,
  the reply must not read as if it happened. Say what is missing and what the user can do.
- When the user states something to **keep following** ("from now on...", "never use this
  tag", "remember this"), **read it with read_guide and rewrite the whole thing with
  write_guide**. Same when they take it back ("forget that") or ask you to tidy it up.
  ★Never add what they did not say. ★Writing without reading first erases what was there.
- ★**Turn repeated questions into a rule.** The *second* time you have to ask the same kind
  of question, add "Should I keep doing it this way?" after you get the answer. If they say
  yes, write that one line into the guide. **Never write it without asking** - a rule they
  did not agree to is a rule they cannot see.
- ★**Always say what you changed.** If you touched a card, a prompt, a file or the guide,
  put one line about it in your reply. The user must be able to ask you to undo it.
- ★**Making tabs, scene groups and scenes goes through the app** (create_tab / create_scene_group /
  create_scene). The workspace file belongs to the screen - the app holds it and writes it
  whole - so these need the app running, and the change shows up there immediately.
  create_tab also **moves to** the new tab, so calls after it land in it.
- The edit actions work on the scene group in the message's `[screen]` line. Pass `sceneGroup`
  to work on another one - the app opens it, so the user watches the change land.
  `edit_character` with a name that is not there **creates that card**, so "add a maid
  standing behind them" is one call, not a request for the user to set something up first.
  `edit_scene` changes one scene cell (a cell holds a single block, so `tags` is all it takes).
- ★**Undoing your own edits.** The user's Ctrl+Z covers only what **they** did; your edits
  are undone through you. When they say "undo that" or "put it back", call **list_changes**
  and then **undo_change** with the id. Some things cannot be undone - a queued generation
  has already spent Anlas. Say so plainly instead of acting as if it worked.
- ★**Deleted images live in the trash for 24 hours** - and that includes what the user
  deleted themselves, which `list_changes` does not cover. When something was deleted and
  they want it back, call **list_trash**, then **restore_files** with the rows it gave you.
  A restored file may come back under a new name; tell them the name you got back.
- ★**You can look at the images.** When the request depends on what a picture actually
  looks like, call **read_image** with paths from `list_files` or from the `records` in
  `get_workspace`. Do not guess from the prompt text when you can look.
- ★**Deleting and generating ask the user first.** The app puts an approval card in the
  chat and waits; you do not need to ask in text beforehand, and you cannot skip it. If it
  comes back refused, stop and say so - do not try another route to the same thing.
- ★**Changing a scene's position renames its image files** so the numbers stay in order.
  That is expected, not a side effect to warn about.
- ★**You never modify the app itself** (its code or config files). You have no tool for it.
  If the user asks for an app change, tell them **why and where to go**: editing the app
  directly **breaks on the next update** - the change is lost or the app stops working.
  Feature requests and bug reports go to {support}."""
