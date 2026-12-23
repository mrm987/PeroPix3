"""생성 큐 + WebSocket 브로드캐스트 — v2 `backend.py:2296-2430, 4592-4681` 이식.

★**동시성을 1보다 크게 바꾸지 말 것.** 진행률 회계(completed/total), 취소 플래그,
  "지금 생성 중인 칸은 하나"라는 프런트 규칙이 전부 직렬 실행을 전제한다. NAI 429 도 늘어난다.
  ★NAI 계정은 하나다 (NovelAI 약관: 한 사람이 한 계정만 구독한다. 사용자 결정 2026-12-23) — 그래서
    계정마다 따로 도는 줄도 없다.

★여기 든 방어 셋은 전부 **실사용 사고를 겪고** 들어간 것이다 (docs/v2-port-plan.md):

  1. `_unregister` 의 **identity 확인** — 재연결로 새 소켓이 슬롯을 차지한 뒤 구 소켓
     핸들러가 무조건 지우면, 새 연결이 브로드캐스트 명단에서 빠져 이후 아무것도 못 받는다.
  2. `broadcast` 의 **스냅샷 순회** — await 중 다른 코루틴이 연결·해제로 dict 를 바꾸면
     RuntimeError 로 브로드캐스트가 통째로 죽어 image/job_done 이 누락된다.
  3. `add_completed_image` 가 **사본을 저장** — 저장 뒤에 progress 등을 덧붙이므로,
     원본을 그대로 넣으면 복원분에 그때그때의 진행률이 섞여 들어간다.
"""
from __future__ import annotations

import asyncio
import uuid
from collections import deque
from datetime import datetime
from typing import Any

#: 재연결·새로고침 복원 상한. v2 와 같은 값.
RECENT_LIMIT = 500
#: CLI 한 턴이 흘리는 줄 수 상한. 실측 2026-08-15: 도구를 16번 쓴 턴이 33줄이었다
RECENT_CLI_LIMIT = 2000
#: 결과를 들고 있는 잡 수 상한 (`GenerationQueue.outcomes`). 오래된 것부터 버린다
OUTCOME_LIMIT = 200
#: 방송 종류 → 잡이 끝난 모양
_ENDS = {"job_done": "done", "job_cancelled": "cancelled", "job_error": "error"}


class GenerationQueue:
    def __init__(self) -> None:
        self.queue: deque[dict] = deque()
        self.current_job: dict | None = None
        #: ★★**지금 만들고 있는 씬** (`{workspace, scene_group_id, cell_id}`) — 화면의 「생성 중」 표시가 이것을 본다.
        #:  예전에는 화면이 **자기 대기 목록의 첫 칸**을 「생성 중」으로 찍었는데, 배치가 겹치면
        #:  그 순서가 실제 진행과 어긋나 **엉뚱한 칸에 「생성 중」이 뜨고 그림은 「대기 중」 칸에
        #:  나타났다** (사용자 실측 2026-08-25). 무엇을 만드는지는 **여기가 정본**이다.
        self.current_cell: dict | None = None
        self.current_job_id: str | None = None
        self.cancel_current = False
        self.is_processing = False
        self.completed_images = 0
        self.total_images = 0

        #: client_id → WebSocket
        self.clients: dict[str, Any] = {}

        #: 재연결 동기화용. seq 는 1부터 증가한다.
        self.recent_images: list[dict] = []
        self.image_sequence = 0

        #: ★CLI 조수가 흘리는 것도 **번호를 달아 남긴다** (2026-08-15).
        #  예전에는 그냥 쏘고 말아서, 소켓이 잠깐만 끊겨도 그 사이 줄이 영영 사라졌다.
        #  하필 끝을 알리는 `exit` 이 사라지면 화면은 「일하는 중…」에서 영원히 멈춘다 —
        #  일은 다 끝났는데도. 실제로 그렇게 카드가 만들어진 줄 모르고 기다린 적이 있다.
        #  ★버퍼는 **한 턴 것만** 담는다 (`start_cli_run` 이 비운다). 지난 턴을 남기면
        #    재연결한 화면에 옛 대화의 줄이 되살아난다.
        self.cli_run: str = ""
        self.cli_events: list[dict] = []
        self.cli_sequence = 0

        #: ★잡마다 **무엇이 나왔나**. 바깥 조수가 `generate_images` 로 넣은 잡의 결과를 `get_images` 로 받아 간다
        #  (`agent.Tools._get_images`, 사용자 지시 2026-11-29). 자리는 넣는 순간 만든다. 묻는 쪽이
        #  잡 id 를 받기 전에 그림이 먼저 나와도 빠지지 않게 하려는 것이다. 채우는 것은 방송이다 (`_note`).
        #  `total` 은 그 잡이 만들 장 수다 (남은 장을 세는 데 쓴다).
        self.outcomes: dict[str, dict] = {}

    # ── 큐 ──
    def add_job(self, request: Any, count: int) -> str:
        job_id = str(uuid.uuid4())[:8]
        # ★넣은 시각 — 검수가 「그 씬에 이미 있던 그림」과 「이번에 뽑은 그림」을 이것으로 가른다 (`store/workspace.ts` 의 `landed`).
        #   그림 기록의 `ts` 와 같은 모양이다 (문자열로 견준다)
        self.queue.append({"id": job_id, "request": request, "count": count,
                           "at": datetime.now().isoformat(timespec="seconds")})
        self.total_images += count
        self.outcomes[job_id] = {"images": [], "errors": [], "end": None, "total": count, "ev": asyncio.Event()}
        while len(self.outcomes) > OUTCOME_LIMIT:
            self.outcomes.pop(next(iter(self.outcomes)))
        return job_id

    def get_next_job(self) -> dict | None:
        return self.queue.popleft() if self.queue else None

    def clear_queue(self) -> tuple[int, int]:
        """대기 큐만 비운다 — **현재 작업은 유지한다.**"""
        jobs = len(self.queue)
        images = sum(j["count"] for j in self.queue)
        self.queue.clear()
        return jobs, images

    def cancel_current_job(self) -> None:
        self.cancel_current = True

    def cancel_all(self) -> tuple[int, int, bool]:
        """★**취소는 하나다** — 대기 중인 것을 전부 걷어낸다 (사용자 결정 2026-08-18).

        NAI 는 요청이 나간 한 장을 중간에 못 끊는다. 그러니 멈출 수 있는 것은
        「아직 안 보낸 것」뿐이고, 그것은 두 군데에 나뉘어 있다:

          1. 대기 잡 (`self.queue`) — 아직 시작도 안 한 배치
          2. **돌고 있는 잡의 남은 장** — v3 는 배치 전체를 잡 **하나**로 넣으므로
             잡이 시작되면 1번은 비어 있다. 여기를 안 건드리면 아무것도 안 멈춘다

        돌려주는 셋째 값(`running`)은 **지금 NAI 로 나간 한 장이 아직 오는 중인가**다.
        화면은 그것으로 대기 칸을 몇 개 남길지 정한다.
        """
        jobs, images = self.clear_queue()
        running = self.is_processing
        if running:
            self.cancel_current_job()
        return jobs, images, running

    def _note(self, d: dict) -> None:
        """방송 하나를 그 잡의 결과에 옮겨 적는다. ★잡의 모든 소식이 `broadcast` 를 지나므로 여기 한 곳이다."""
        kind = d.get("type")
        if kind == "queue_cancelled":
            # ★시작도 안 한 잡은 취소로 걷히면 끝 소식이 안 온다. 큐에도 없고 돌고 있지도 않으면 끝난 것이다
            live = {j["id"] for j in self.all_jobs()}
            for jid, o in self.outcomes.items():
                if o["end"] is None and jid not in live:
                    o["end"] = "cancelled"
                    o["ev"].set()
            return
        o = self.outcomes.get(str(d.get("job_id") or ""))
        if o is None:
            return
        if kind == "image":
            o["images"].append({k: d.get(k) for k in ("file", "seed", "cell", "cell_id", "workspace")})
        elif kind == "image_error":
            o["errors"].append({"cell": d.get("cell"), "error": str(d.get("error") or "")[:500]})
        elif kind in _ENDS:
            if kind == "job_error":
                o["errors"].append({"cell": None, "error": str(d.get("error") or "")[:500]})
            o["end"] = _ENDS[kind]
            o["ev"].set()

    async def wait_job(self, job_id: str, timeout: float) -> dict | None:
        """그 잡이 끝나기를 기다린다. 시간이 다 돼도 **그때까지 나온 것**을 돌려준다 (그때 `end` 는 None 이다)."""
        o = self.outcomes.get(job_id)
        if o is None:
            return None
        try:
            await asyncio.wait_for(o["ev"].wait(), timeout)
        except asyncio.TimeoutError:
            pass
        return o

    def all_jobs(self) -> list[dict]:
        """대기 중인 잡과 **지금 도는 잡** 전부."""
        out: list[dict] = list(self.queue)
        if self.current_job:
            out.append(self.current_job)
        return out

    def get_status(self) -> dict:
        return {
            "queue_length": len(self.queue),
            "current_job_id": self.current_job_id,
            "is_processing": self.is_processing,
            "queued_jobs": [{"id": j["id"], "count": j["count"]} for j in self.queue],
            "completed_images": self.completed_images,
            "total_images": self.total_images,
            "image_sequence": self.image_sequence,
            "cli_run": self.cli_run,
            "cli_sequence": self.cli_sequence,
        }

    # ── 복원 ──
    def add_completed_image(self, image_data: dict) -> None:
        """완료된 그림을 기록한다. seq 를 **원본에도** 부여하고 **사본을** 보관한다."""
        self.image_sequence += 1
        image_data["seq"] = self.image_sequence
        self.recent_images.append(dict(image_data))
        if len(self.recent_images) > RECENT_LIMIT:
            self.recent_images.pop(0)

    def get_images_since(self, last_seq: int) -> list[dict]:
        return [i for i in self.recent_images if i.get("seq", 0) > last_seq]

    # ── CLI 조수 스트림 복원 ──
    def start_cli_run(self, run_id: str) -> None:
        """새 턴이 시작됐다 — 버퍼를 비우고 번호를 1부터 다시 센다."""
        self.cli_run = run_id
        self.cli_events = []
        self.cli_sequence = 0

    def add_cli_event(self, agent: str, event: dict) -> dict:
        """번호를 붙여 남기고, **내보낼 메시지를 돌려준다** (그림 쪽과 같은 요령)."""
        self.cli_sequence += 1
        msg = {"type": "cli", "run": self.cli_run, "seq": self.cli_sequence,
               "agent": agent, "event": event}
        self.cli_events.append(msg)
        if len(self.cli_events) > RECENT_CLI_LIMIT:
            self.cli_events.pop(0)
        return msg

    def get_cli_since(self, run_id: str, last_seq: int) -> list[dict]:
        """★**같은 턴일 때만** 돌려준다. 화면이 모르는 턴의 줄을 밀어 넣으면
        엉뚱한 대화에 남의 줄이 붙는다."""
        if not run_id or run_id != self.cli_run:
            return []
        return [e for e in self.cli_events if e.get("seq", 0) > last_seq]

    # ── 소켓 ──
    def _unregister(self, client_id: str, ws: Any) -> None:
        """★이 슬롯이 **아직 이 소켓을 가리킬 때만** 해제한다 (위 주석 1번)."""
        if self.clients.get(client_id) is ws:
            self.clients.pop(client_id, None)

    async def broadcast(self, data: dict) -> None:
        """★**스냅샷을 순회한다** (위 주석 2번)."""
        self._note(data)
        dead: list[tuple[str, Any]] = []
        for client_id, ws in list(self.clients.items()):
            try:
                await ws.send_json(data)
            except Exception:
                dead.append((client_id, ws))
        for client_id, ws in dead:
            self._unregister(client_id, ws)

    def progress(self) -> dict:
        return {
            "completed": self.completed_images,
            "total": self.total_images,
            "queue_length": len(self.queue),
            # ★없으면 `None` — 화면은 그때만 옛 방식(맨 앞 대기 칸)으로 물러선다
            "current_cell": self.current_cell,
        }


def generating_targets(q: GenerationQueue) -> set[tuple[str, str]]:
    """지금 **큐에 있거나 만들고 있는** (워크스페이스, 씬 그룹 id) 들.

    ★★**큐는 넣을 때의 값을 그대로 들고 간다** — 워크스페이스·탭 이름·세트 이름·id 가 요청에
      박혀 있다 (`store/gen.ts` 의 `generateAll`). 그래서 생성 중에 그 탭·세트를 옮기면 도착한
      그림이 **옛 자리로** 저장된다: 같은 워크스페이스면 옛 탭 폴더에, 워크스페이스를 건너간
      경우에는 **떠나온 워크스페이스**에 기록까지 남아 앱 어디에도 안 뜬다.
    ★★그래서 **옮기기를 거절한다** (사용자 결정 2026-08-28). 큐를 취소해서 풀 수 있는 문제가
      아니다 — *"nai api는 요청 보낸 거 취소 안 됨"* (사용자). 이미 나간 한 장은 어차피 온다.
      끝난 뒤에 옮기면 된다.
    ★대기 중인 잡과 **지금 도는 잡**을 함께 본다 (`run_loop` 가 `current_job` 을 든다)."""
    jobs = list(q.queue)
    if q.current_job:
        jobs.append(q.current_job)
    out: set[tuple[str, str]] = set()
    for j in jobs:
        qb = j.get("request")
        base = getattr(qb, "base", None)
        if base is None:
            continue
        ws = str(getattr(base, "workspace", "") or "")
        gids = {getattr(base, "scene_group_id", None)}
        for it in (getattr(qb, "items", None) or []):
            if isinstance(it, dict) and it.get("scene_group_id"):
                gids.add(it["scene_group_id"])
        for g in gids:
            if ws and g:
                out.add((ws, str(g)))
    return out


async def _run_one(q: GenerationQueue, process_job) -> None:
    """잡 하나를 끝까지 돌린다. ★이것이 동시에 둘 돌면 안 된다 (`run_loop` 가 기다렸다 부른다)."""
    job = q.get_next_job()
    if not job:
        return
    q.is_processing = True
    q.current_job = job
    q.current_job_id = job["id"]
    q.cancel_current = False
    try:
        await process_job(job)
    except Exception as e:  # 한 잡이 죽어도 루프는 계속 돈다
        print(f"[queue] job {job['id']} 실패: {e}")
        # ★남은 장은 안 나온다 — 총량을 완료에 맞춰 화면의 「돌고 있음」이 영영 안 남게 한다 (진행률도 실어 준다)
        q.total_images = q.completed_images
        # ★알리기 전에 비운다 — 그 뒤로는 방송이 없어 화면이 이 씬을 계속 「생성 중」으로 본다 (`server._process_job` 의 `job_done` ★★주)
        q.current_cell = None
        await q.broadcast({"type": "job_error", "job_id": job["id"], "error": str(e), "progress": q.progress()})
    q.is_processing = False
    q.current_job = None
    q.current_cell = None
    q.current_job_id = None
    q.cancel_current = False


async def run_loop(q: GenerationQueue, process_job) -> None:
    """큐 처리 루프. ★한 번에 **하나만** 돈다."""
    while True:
        if not q.is_processing and q.queue:
            await _run_one(q, process_job)
        await asyncio.sleep(0.1)
