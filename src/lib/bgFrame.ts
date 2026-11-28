/** **숨은 창의 안쪽** — 보고 있지 않은 워크스페이스를 열어 바깥 에이전트의 액션을 한다 (`lib/bgWorkspace` 의 머리).
 *
 *  ★화면은 그리지 않는다 (`main.tsx` 가 `App` 대신 이것을 부른다). 스토어와 액션은 화면 창과 같은 코드다.
 *  ★★화면 창에 새지 않게 막는 것이 넷이다:
 *    · localStorage 에 쓰지 않는다 — 같은 오리진이라 저장소를 함께 쓴다. 쓰면 사용자의 열린 워크스페이스 목록 ·
 *      마지막에 보던 워크스페이스 · 생성 옵션 · 슬롯당 장수가 숨은 창의 값으로 바뀐다
 *    · 확인 창은 뜰 곳이 없다 — 묻는 것은 취소로 답한다 (안 그러면 그 액션이 영영 안 끝난다)
 *    · 큐는 화면 창의 것으로 넘긴다 — 소켓·대기 칸·차선이 거기 있다
 *    · AI 파일 도구의 기준 워크스페이스를 알리지 않는다 (`store/workspace` 의 `open`)
 */
import { api } from "./backend";
import { runAction, useQueue, type Pending, type QueueProgress } from "../store/queue";
import { dedupeByFile, scheduleSave, useWs, type Rec } from "../store/workspace";
import { setPromptSaver } from "../store/prompt";
import { useGen } from "../store/gen";
import { useAsk } from "../store/ask";
import { useCards } from "../store/cards";
import { useWildcards } from "../store/wildcards";
import { useAccounts } from "../store/accounts";
import { err } from "./actions.ts";
import type { BgApi, BgHost } from "./bgWorkspace";

/** 다른 창에서 온 값은 이 창의 객체로 다시 만든다 */
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** 숨은 창이 놓친 것을 다시 읽는다 — 화면 창에는 소켓이 알려 주지만 여기는 소켓이 없다.
 *  ★그림 기록: 그 사이 생성된 그림이 빠져 있으면 씬을 지울 때 그 그림이 휴지통으로 안 간다.
 *  ★큐: 이 워크스페이스의 대기 칸을 화면 창에서 받아 온다 — 생성 중인 탭·씬 그룹의 이름 바꾸기를 거절하는 판정이 본다.
 *  ★덱 · 와일드카드 · 계정: 사용자가 화면에서 고쳤을 수 있다. */
async function refresh(host: BgHost) {
  const name = useWs.getState().current;
  const q = clone(host.queueNow()) as { pending: Pending[]; progress: QueueProgress };
  useQueue.setState({ pending: q.pending.filter((p) => p.workspace === name), progress: q.progress });
  const [r] = await Promise.all([
    api<{ records: Rec[] }>(`/api/workspaces/${encodeURIComponent(name)}`).catch(() => null),
    useCards.getState().load().catch(() => {}),
    useWildcards.getState().load().catch(() => {}),
    useAccounts.getState().load().catch(() => {}),
  ]);
  if (r && useWs.getState().current === name) useWs.setState({ records: dedupeByFile(r.records ?? []) });
}

export async function startBg(): Promise<void> {
  const noop = () => {};
  Storage.prototype.setItem = noop;
  Storage.prototype.removeItem = noop;
  Storage.prototype.clear = noop;
  useAsk.setState({ push: (r) => r.resolve(false) });

  const host = (window.parent as unknown as { __peropixBg?: BgHost }).__peropixBg;
  if (!host) return;
  useQueue.setState({ enqueue: (base, items, count) => host.enqueue(base, items, count) });

  await useGen.getState().init();
  // ★프롬프트 편집이 워크스페이스 저장을 예약하게 한다 — 화면 창의 부팅과 같은 연결이다 (`App.tsx`)
  setPromptSaver(() => {
    scheduleSave();
    return () => {};
  });
  await Promise.all([
    useCards.getState().load().catch(() => {}),
    useWildcards.getState().load().catch(() => {}),
    useAccounts.getState().load().catch(() => {}),
  ]);

  const api0: BgApi = {
    async open(name) {
      await useWs.getState().open(name);
      return useWs.getState().current;
    },
    async run(action, args) {
      await refresh(host);
      // ★생성이 큐에 못 들어가면 생성 푸터에만 남는다 (`useGen.error`) — 여기는 그 푸터가 없으니 답으로 돌려준다
      useGen.setState({ error: "" });
      const out = await runAction(action, clone(args), false);
      const why = useGen.getState().error;
      if (action === "generate" && why && !("error" in out))
        return err("blocked", `큐에 넣지 못했습니다: ${why}`, { retry: "never" }) as unknown as Record<string, unknown>;
      /* ★고친 것을 **곧바로** 파일에 쓴다. 등록된 액션은 이미 썼지만(`store/queue` 의 `flushSpec`) 옛 분기
           (`restore_prompt`·`create_tab`…)는 400ms 디바운스에 맡긴다 — 그 사이 `get_workspace` 가 파일을 읽으면 옛 값을 본다.
           화면 창에서는 화면이 보여 주지만 여기는 파일만이 남이 볼 수 있는 자리다. */
      if (!("error" in out)) await useWs.getState().save().catch(() => {});
      return out;
    },
    async close() {
      await useWs.getState().save();
      useWs.getState().close();
    },
  };
  host.ready(api0);
}
