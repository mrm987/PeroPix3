"""비밀만 담는 곳 — `data/secrets.json` (사용자 지시 2026-08-08: "api 안전하게 로컬로 분리").

★**설정과 비밀을 한 파일에 두지 않는다.** 커밋·전송 경로는 이미 다 막혀 있지만
  (`data/` 는 gitignore, 창구는 `hasKey` 만 돌려준다), 문제를 신고하려고 `config.json` 을
  통째로 보내는 순간 키가 같이 나간다. **보여줄 수 있는 파일과 못 보여줄 파일을 가른다.**

담는 것은 둘뿐이다:

    llm_key     BYOK API 키 (앤트로픽 · OpenAI 호환/OpenRouter)
    nai_token   NovelAI 토큰

★환경변수(`NAI_TOKEN`)가 있으면 그쪽이 먼저다 — 파일에 안 적고 돌리는 길을 막지 않는다.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

from durable import write_synced

# config.json 에 섞여 있던 옛 자리 → 여기 이름
MOVED = {"nai_token": ("nai_token",), "llm_key": ("llm", "key")}


class Secrets:
    def __init__(self, path: Path):
        self.path = path
        self._d: dict = {}
        if path.exists():
            try:
                self._d = json.loads(path.read_text(encoding="utf-8")) or {}
            except Exception:
                self._d = {}

    def get(self, name: str) -> str:
        return str(self._d.get(name) or "")

    def set(self, name: str, value: str) -> None:
        value = (value or "").strip()
        if value:
            self._d[name] = value
        else:
            self._d.pop(name, None)
        self._save()

    def has(self, name: str) -> bool:
        return bool(self.get(name))

    def settle_accounts(self) -> int:
        """다중 NAI 계정 목록(`nai_accounts`, 3.8.9 전)을 토큰 하나로 정리한다. 돌려주는 값은 **사용자가 골라야 할** 계정 수다.

        ★NovelAI 약관이 한 사람에게 한 계정만 허락해서 다중 계정을 걷었다 (사용자 결정 2026-12-23).
        ★토큰이 하나뿐이면 그것을 남기고 목록을 지운다. 둘 이상이면 **사용자가 고른다** (`keep_account`,
          사용자 지시 2026-12-23). 고르기 전까지는 첫 계정을 쓰고 목록은 그대로 둔다.
        ★토큰 자리와 목록을 **한 번에 쓴다**. 쓰다 죽어도 옛 파일이 그대로 남는다 (`_save`)."""
        if self._d.get("nai_accounts") is None:
            return 0
        accs = self._accounts()
        if len(accs) >= 2:
            # ★이미 있는 토큰은 덮지 않는다. 고르기 전의 기본값만 채운다
            if not self.get("nai_token"):
                self._d["nai_token"] = accs[0]["token"]
                self._save()
            return len(accs)
        if accs:
            self._d["nai_token"] = accs[0]["token"]
        self._d.pop("nai_accounts", None)
        self._save()
        return 0

    def _accounts(self) -> list[dict]:
        lst = self._d.get("nai_accounts")
        out: list[dict] = []
        for a in lst if isinstance(lst, list) else []:
            tok = str(a.get("token") or "").strip() if isinstance(a, dict) else ""
            if tok:
                aid = str(a.get("id") or "")
                out.append({"id": aid, "name": str(a.get("name") or aid), "token": tok})
        return out

    def account_choices(self) -> list[dict]:
        """남길 것을 골라야 하는 계정들 (`[{id, name, token}]`). 고를 것이 없으면 빈 목록이다.
        ★토큰이 들어 있다. 서버 안에서만 쓰고 화면에는 이름만 보낸다."""
        accs = self._accounts() if self._d.get("nai_accounts") is not None else []
        return accs if len(accs) >= 2 else []

    def keep_account(self, account_id: str) -> bool:
        """고른 계정의 토큰만 남기고 나머지 토큰을 지운다. 그런 계정이 없으면 False."""
        for a in self.account_choices():
            if a["id"] == account_id:
                self._d["nai_token"] = a["token"]
                self._d.pop("nai_accounts", None)
                self._save()
                return True
        return False

    def set_nai_token(self, value: str) -> None:
        """설정에서 토큰을 넣거나 지운다. ★고르지 않은 계정 목록도 **같이 지운다**. 직접 넣은 토큰이 사용자가 고른 것이다."""
        value = (value or "").strip()
        if value:
            self._d["nai_token"] = value
        else:
            self._d.pop("nai_token", None)
        self._d.pop("nai_accounts", None)
        self._save()

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # ★임시 파일에 쓰고 바꿔치기한다 — 쓰다 죽어도 옛 파일이 남는다
        tmp = self.path.with_suffix(".tmp")
        write_synced(tmp, json.dumps(self._d, ensure_ascii=False, indent=2))
        os.replace(tmp, self.path)

    def adopt(self, cfg: dict) -> bool:
        """옛 `config.json` 에 섞여 있던 비밀을 **가져오고 거기서 지운다**.

        ★순서가 중요하다: 비밀 파일을 **먼저 쓰고** 나서 설정에서 지운다. 반대로 하면
          중간에 죽었을 때 키가 양쪽에서 사라진다. 돌려주는 값이 True 면 부른 쪽이
          `config.json` 을 다시 써야 한다."""
        moved = False
        for name, where in MOVED.items():
            node: object = cfg
            for k in where[:-1]:
                node = (node or {}).get(k) if isinstance(node, dict) else None
            if not isinstance(node, dict):
                continue
            val = node.get(where[-1])
            if not val:
                continue
            if not self.has(name):
                self.set(name, str(val))  # 먼저 옮겨 담고
            node.pop(where[-1], None)  # 그 다음에 설정에서 지운다
            moved = True
        return moved
