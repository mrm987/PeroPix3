/** **조수가 앱에 시킬 수 있는 일** — 여기가 정의되는 유일한 자리 (2026-08-24).
 *
 *  ★★한 액션의 이름·설명·**인자 형식**·위험도·실행이 **한 덩이**로 붙어 있다. 예전에는
 *    스키마가 백엔드(`agent.py` 의 `_table`)에, 구현이 앱(`queue.ts` 의 `runAction`)에
 *    나뉘어 있어 조용히 어긋났다 — `generate` 스키마의 `set` 을 앱이 안 읽어서 **오류 없이
 *    엉뚱한 씬 그룹에 생성되고 Anlas 가 나갔다** (적대 검토 2026-08-24).
 *
 *  ★목록은 빌드할 때 뽑아 백엔드에 넣는다 (`scripts/gen-actions.mjs`) — 앱이 접속할 때
 *    올려 보내면 소켓 타이밍에 걸려 **도구가 0개**로 보인다 (`backend/agent.py` 머리).
 *
 *  ★★**위험도(`confirm`)를 반드시 적는다.** 자동 승인이 이 값을 본다 (`lib/approve`):
 *      none — 물을 것이 없다 (읽기·값 편집)
 *      ask  — 되돌릴 수 있다 (휴지통 24시간)
 *      hard — **되돌릴 수 없다** — 카드·씬 삭제와 **Anlas 가 나가는 생성**
 *    ★생성은 고정이 아니다: 돈이 나가느냐로 그때 정한다 (사용자 결정 2026-08-24).
 */

import { defineAction, err, nearBy, type ActionResult } from "./actions.ts";
import { useWs, type DelTarget, type SceneGroup } from "../store/workspace";
import { findSetAt, findTab, tabOf, whereOf } from "./findAt.ts";
import { useCensor } from "../store/censor";
import { useQueue } from "../store/queue";
import { useUi } from "../store/ui";
import { canEnableChar, charLimit, setSeqCharsCapped, useGen } from "../store/gen";
import { useLlm } from "../store/llm";
import { usePrompt } from "../store/prompt";
import { MAX_VIBES, useImageInput, type RefMode } from "../store/imageInput";
import { costNow, countNow } from "./costNow.ts";
import { cardLocked } from "./sceneCards.ts";
import { t } from "../i18n";
import { addComicBackground, addComicPage, editComicCut, readComic } from "../editor/comicAgent";

/* ── 삭제 ──────────────────────────────────────────────────────
   ★한 벌은 스토어에 있다 (`removeAt`) — 여기서는 **찾아 주고 말로 옮길** 뿐이다.
   사람이 버튼을 눌렀을 때와 **같은 함수**를 부른다 (선결 조건 3-1). */

/** 씬 그룹을 찾는다 — ★★규칙은 `lib/findAt` **하나**다 (2026-08-25).
 *
 *  예전에는 여기서 `find(x => x.id === key || x.name === key)` 로 **처음 걸리는 것**을 집었다.
 *  「새 씬 그룹」 같은 기본 이름은 탭마다 있으므로 **다른 탭의 씬 그룹을 지우고** 성공이라 답할 수
 *  있었다 (이 함수를 `delete_scene_group`·`delete_scene`·`move_scene`·`apply` 가 함께 쓴다).
 *  ★못 찾거나 여럿이면 그대로 오류로 바꿔 낸다 — 고르는 것은 코드가 할 일이 아니다. */
function findSet(key: string, tab = "") {
  const r = findSetAt(key, tab);
  if ("hit" in r) return { hit: r.hit as SceneGroup, miss: null };
  return { hit: undefined, miss: err(r.miss.code, r.miss.message, { given: key, candidates: r.miss.candidates }) };
}

const BLOCK_WHY: Record<string, string> = {
  last_set: "그 탭의 마지막 씬 그룹이라 닫을 수 없습니다 (탭에 씬 그룹이 없어집니다).",
  last_tab: "마지막 탭이라 지울 수 없습니다.",
  not_found: "그런 것이 없습니다.",
};

/** 삭제 액션 넷을 같은 모양으로 만든다 — 대상을 고르는 법만 다르다 */
async function doRemove(target: DelTarget): Promise<ActionResult> {
  const r = await useWs.getState().removeAt(target);
  if (!r.ok)
    return err(r.blocked === "not_found" ? "not_found" : "blocked", BLOCK_WHY[r.blocked], {
      retry: "never",
    });
  const p = r.plan;
  const files = p.files.length ? ` (그림 ${p.files.length}장도 휴지통으로)` : "";
  /* ★★**되돌릴 수 없다고 이력에 적는다** (2026-08-24). 삭제는 그 자리의 되돌리기를 빼므로
     되돌리기 로그를 비우므로 `undo_change` 로는 못 돌아온다 — 그렇게 적어 두지 않으면
     조수가 「되돌렸습니다」라고 말해 놓고 아무 일도 안 일어난다.
     ★그림만은 휴지통에서 꺼낼 수 있다 (24시간) — 그 방법을 까닭에 적어 조수가 안내하게 한다. */
  return {
    ok: true,
    did: `${p.name} 을(를) 지움${files}`,
    at: { kind: "prompt" },
    undoable: false,
    why: p.files.length
      ? "지운 것은 되돌리기로 못 돌아옵니다. 그림은 list_trash·restore_files 로 24시간 안에 꺼낼 수 있습니다."
      : "지운 것은 되돌리기로 못 돌아옵니다.",
  };
}

/** 지우는 것이 무엇인가 — 이름 앞에 붙여 「씬 그룹 「A」」 처럼 읽히게 한다 */
const KIND_WORD: Record<string, string> = {
  tab: "탭 ",
  sceneGroup: "씬 그룹 ",
  sceneCard: "씬 카드 ",
  scene: "씬 ",
};

/** 승인 카드에 띄울 문구 — **무엇이 사라지는지 미리 세어** 보여 준다 */
function previewRemove(target: DelTarget): string {
  const p = useWs.getState().planRemove(target);
  if (p.blocked) return BLOCK_WHY[p.blocked];
  /* ★★**어느 탭인지 함께 적는다** (사용자 승인 2026-08-25). 이름만 적으면 다른 탭의 같은
     이름을 지우려는 것도 **똑같은 카드**로 보인다 — 그러면 승인 절차가 방어가 되지 않는다.
     ★자리를 말로 옮기는 것은 `lib/findAt` 의 `whereOf` 하나다. */
  /* ★★**담긴 자리**를 적는다 — 대상 자신이 아니다 (사용자 지적 2026-08-31: 「…「A」 안의
     「A」」 로 이름이 두 번 나왔다). 씬 그룹은 탭 안에, 씬·씬 카드는 씬 그룹 안에 있다.
     ★무엇을 지우는지도 말로 밝힌다 — 이름만 있으면 그것이 탭인지 씬인지 알 수 없다. */
  const at =
    target.kind === "sceneGroup" ? tabOf(target.id)
    : target.kind === "scene" || target.kind === "sceneCard" ? whereOf(target.groupId)
    : "";
  const head = `${KIND_WORD[target.kind] ?? ""}「${p.name}」`;
  const bits = [at ? `${at} 안의 ${head}` : head];
  if (p.inner) bits.push(`안에 든 ${p.inner}개`);
  if (p.files.length) bits.push(`그림 ${p.files.length}장 (휴지통으로)`);
  return bits.join(" · ") + " 가 사라집니다. 되돌리기로는 못 돌아옵니다.";
}

defineAction({
  id: "delete_scene_group",
  title: "씬 그룹을 지웁니다",
  desc: "★**씬 그룹을 닫는다** — 그 안의 씬과 **그림도 함께 휴지통으로** 간다. "
    + "그 탭의 마지막 씬 그룹은 못 닫는다 (탭이 빈다).",
  args: {
    sceneGroup: { type: "string", desc: "씬 그룹 **id** (이름은 탭마다 겹친다)", required: true },
    tab: { type: "string", desc: "어느 탭의 씬 그룹인지 — 이름으로 줄 때 함께 주면 정확하다" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "hard",
  preview: (a) => {
    const { hit } = findSet(String(a.sceneGroup ?? ""));
    return hit ? previewRemove({ kind: "sceneGroup", id: hit.id }) : "그런 씬 그룹이 없습니다.";
  },
  run: async (a) => {
    const { hit, miss } = findSet(String(a.sceneGroup ?? ""), String(a.tab ?? ""));
    if (!hit) return miss!;
    return doRemove({ kind: "sceneGroup", id: hit.id });
  },
});

defineAction({
  id: "delete_scene",
  title: "씬을 지웁니다",
  desc: "★**씬 칸을 지운다** — 그 씬의 **그림도 함께 휴지통으로** 간다. "
    + "`sceneGroup` 을 비우면 지금 보고 있는 씬 그룹에서 찾는다.",
  args: {
    scene: { type: "string", desc: "씬 이름 또는 id", required: true },
    sceneGroup: { type: "string", desc: "어느 씬 그룹에서 — 비우면 지금 보고 있는 씬 그룹 (**id** 가 정확하다)" },
    tab: { type: "string", desc: "어느 탭의 씬 그룹인지 — 씬 그룹을 이름으로 줄 때 함께 준다" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "hard",
  preview: (a) => {
    const f = pickScene(a);
    return "error" in f ? f.error.message : previewRemove(f.target);
  },
  run: async (a) => {
    const f = pickScene(a);
    return "error" in f ? f : doRemove(f.target);
  },
});

/** 씬을 고른다 — 씬 그룹을 안 주면 지금 보고 있는 것에서 */
function pickScene(a: Record<string, any>): { target: DelTarget } | ReturnType<typeof err> {
  const ws = useWs.getState();
  const want = String(a.sceneGroup ?? "").trim();
  const found = want ? findSet(want, String(a.tab ?? "")) : { hit: ws.activeSceneGroup(), miss: null };
  const set = found.hit;
  if (!set || set.kind !== "sceneGroup")
    return found.miss ?? err("not_found", "열려 있는 씬 그룹이 없습니다.", { retry: "never" });
  const key = String(a.scene ?? "").trim();
  const cells = set.cards.flatMap((k) => k.cells);
  const cell = cells.find((c) => c.id === key || c.name === key);
  if (!cell)
    return err("not_found", `그런 씬이 없습니다: ${key}`, {
      what: "scene", given: key, candidates: nearBy(key, cells.map((c) => c.name)),
    });
  return { target: { kind: "scene", groupId: set.id, cellId: cell.id } };
}

/* ── 큐 ─────────────────────────────────────────────────────── */

defineAction({
  id: "cancel_queue",
  title: "생성 큐를 비웁니다",
  desc: "★**생성 큐를 비운다** — 아직 시작 안 한 것이 취소된다. 이미 나간 장은 못 되돌린다 "
    + "(Anlas 가 이미 나갔다). 사용자가 «그만»·«취소» 라고 하면 쓴다.",
  // ★none 으로 내렸다 (사용자 결정 2026-08-25): 아직 안 만든 것을 안 만드는 일이다 — 잃는 것이 없고 자주 한다
  confirm: "none",
  preview: () => {
    const q = useQueue.getState();
    const left = Math.max(0, q.progress.total - q.progress.completed);
    return left ? `대기 중인 ${left}장을 취소합니다.` : "취소할 것이 없습니다.";
  },
  run: async () => {
    const q = useQueue.getState();
    const left = Math.max(0, q.progress.total - q.progress.completed);
    if (!left) return { ok: true, did: "큐가 이미 비어 있음" };
    await q.cancelAll();
    return { ok: true, did: `큐 취소 (대기 ${left}장)`, at: { kind: "queue" } };
  },
});

/* ── 검열 ────────────────────────────────────────────────────── */

defineAction({
  id: "censor_add",
  desc: "자동검열 화면에 **그림을 넣는다**. 경로는 `list_files` 가 준 것을 그대로 쓴다.",
  args: {
    files: { type: "array", items: { type: "string" }, desc: "워크스페이스 기준 상대경로", required: true },
  },
  confirm: "none",
  run: async (a) => {
    const files = (a.files ?? []).map((x: unknown) => String(x)).filter(Boolean);
    if (!files.length) return err("not_found", "넣을 그림을 주세요.");
    const ws = useWs.getState().current;
    if (!ws) return err("no_workspace", "열려 있는 워크스페이스가 없습니다.", { retry: "never" });
    /* ★★**경로 기준이 둘이라 여기서 옮긴다** (선결 조건 3-7, 2026-08-24).
       조수의 파일 도구는 **워크스페이스 폴더** 기준인데(`agent._ws_root`), 검열이 받는
       `rel` 은 **아웃풋 루트** 기준이다(`server._censor_open` 의 `files.under(WS_ROOT, rel)`).
       `list_files` 결과를 그대로 넣으면 「그림을 찾지 못했습니다」가 난다.
       ★기준을 아웃풋 루트로 통일하고, 어긋나는 쪽(조수)이 **경계에서** 워크스페이스 이름을
         앞에 붙인다 — 검열 화면·드롭이 쓰는 값을 건드리지 않는 쪽이 안전하다. */
    const rels = files.map((f: string) => `${ws}/${f.replace(/^\/+/, "")}`);
    await useCensor.getState().addImages(
      rels.map((rel: string) => ({ name: rel.split("/").pop() ?? rel, rel })),
    );
    return { ok: true, did: `검열에 ${files.length}장 넣음`, at: { kind: "censor" } };
  },
});

defineAction({
  id: "censor_clear",
  title: "검열 목록을 비웁니다",
  desc: "자동검열 목록을 **비운다** (원본 파일은 그대로다).",
  // ★none 으로 내렸다 (사용자 결정 2026-08-25): 목록만 비운다 — **원본 파일은 그대로**다
  confirm: "none",
  preview: () => `목록의 ${useCensor.getState().images.length}장을 뺍니다 (원본은 그대로).`,
  run: async () => {
    const n = useCensor.getState().images.length;
    useCensor.getState().clearImages();
    return { ok: true, did: `검열 목록 비움 (${n}장)`, at: { kind: "censor" } };
  },
});

defineAction({
  id: "censor_run",
  title: "자동검열을 돌립니다",
  desc: "★자동검열을 **돌린다** (목록에 든 그림 전부를 훑어 가릴 곳을 찾는다). "
    + "결과 저장은 사용자가 화면에서 따로 누른다.",
  // ★none 으로 내렸다 (사용자 결정 2026-08-25): 훑기만 한다 — 저장은 사용자가 따로 누른다
  confirm: "none",
  preview: () => `${useCensor.getState().images.length}장을 훑습니다.`,
  run: async () => {
    const c = useCensor.getState();
    if (!c.images.length) return err("not_found", "검열 목록이 비어 있습니다. 먼저 그림을 넣어 주세요.");
    await c.scanAll();
    return { ok: true, did: `검열 ${c.images.length}장 훑음`, at: { kind: "censor" } };
  },
});


/* ── 대화 이름 ────────────────────────────────────────────────
   ★★**지금 대화하는 조수가 짓는다** (사용자 지시 2026-08-25: *"이름짓기를 왜 API 키로
     호출함? 지금 대화하는 ai가 지어야지"*). 한때 이름 하나를 위해 BYOK 로 따로 한 번 더
     불렀는데, CLI 로 도는 사용자에게는 **대화하는 쪽과 다른 모델**이 이름을 지었다.
   ★★**호출을 더 늘리지 않는다** (사용자 지시: *"그냥 처음에 그걸 먼저 하고 작업 시작하라고
     하면 되는 거 아님?"*). 첫 턴의 지침에 한 줄을 얹어, 도구 하나를 먼저 부르게 한다. */

defineAction({
  id: "name_chat",
  title: "이 대화에 이름을 붙입니다",
  desc: "★**이 대화의 이름**을 정한다. 이름이 없는 새 대화라면 **다른 일보다 먼저** 부른다. "
    + "무엇에 관한 대화인지를 짧게 적는다 (20자 안팎, 따옴표·마침표 없이). "
    + "사용자가 쓴 언어로 적는다.",
  args: { title: { type: "string", desc: "짧은 제목", required: true } },
  // ★값 하나를 적는 일이고 사용자가 언제든 새 대화를 열 수 있다 — 물을 것이 없다
  confirm: "none",
  run: async (a) => {
    const name = String(a.title ?? "").trim().replace(/^["'「]|["'」]$/g, "").slice(0, 40);
    if (!name) return err("unknown_field", "제목이 비어 있습니다.", { given: String(a.title) });
    useLlm.getState().setTitle(name);
    return { ok: true, did: `대화 이름을 «${name}» 으로 정함` };
  },
});

/* ── 화면 설정 ────────────────────────────────────────────────
   ★★`슬롯당 장수` 가 여기 있어야 하는 까닭: 한 바퀴가 만드는 장 수를 이 값이 정하는데
     (`queued = 씬수 × count × perSlot`), 조수가 읽지도 바꾸지도 못해 *"10종 만들어줘"* 에서
     **장수를 보장할 수 없었다** (시뮬레이션 구멍 B). */

defineAction({
  id: "set_per_slot",
  desc: "★**슬롯당 몇 장**을 뽑을지 정한다. 한 바퀴가 만드는 장 수 = 잠기지 않은 씬 × 이 값. "
    + "«씬마다 3장씩» 같은 요청이 이것이다.",
  args: {
    n: { type: "number", desc: "1 이상", required: true },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const n = Math.max(1, Math.round(Number(a.n) || 0));
    if (!n) return err("unknown_field", "1 이상의 수를 주세요.", { given: String(a.n) });
    useUi.getState().setPerSlot(n);
    return { ok: true, did: `슬롯당 ${n}장으로 바꿈`, at: { kind: "queue" } };
  },
});

/* ── 순차 생성 모드 ──────────────────────────────────────────
   ★★바로 위 `슬롯당 장수`와 **같은 이유로** 조수가 쥐어야 하는 값이다: 한 바퀴가 만드는 장 수에
     켜진 캐릭터 수가 곱해지므로 (`lib/costNow` 의 `seqTimesNow`), 못 읽고 못 바꾸면
     «세 명 각각 뽑아 줘» 를 사용자가 손으로 켜야 한다.
   ★★값은 **탭의 것**이라 주소를 받는다 — `openAddress` 가 필요하면 탭을 옮겨 준다.
     읽는 자리는 `get_workspace` 의 `prompt.seqChars` 다 (`backend/agent.py`) — 못 읽는 값은 못 고친다. */

defineAction({
  id: "set_seq_chars",
  desc: "★**순차 생성 모드를 켜고 끈다** — 켜면 켜 둔 캐릭터를 한 장에 모으지 않고 **한 명씩** "
    + "차례로 뽑는다. «인물마다 따로 뽑아 줘»·«한 장에 다 넣지 말고 하나씩» 이 이것이다. "
    + "★장 수가 **켜진 캐릭터 수만큼 곱해진다**. 한 장에 한 명이라 모델의 캐릭터 수 상한도 안 걸린다. "
    + "지금 값은 `get_workspace` 의 `prompt.seqChars` 다. 끄면 예전처럼 한 장에 모인다. "
    + "끌 때 모델 상한을 넘게 켜져 있으면 뒤에서부터 끄고 그 수를 알린다.",
  args: {
    on: { type: "boolean", desc: "켤지(true) 끌지(false)", required: true },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
    tab: { type: "string", desc: "어느 탭 — id 가 정확하다 (이름도 받는다). 비우면 말을 건 때의 탭" },
    sceneGroup: { type: "string", desc: "어느 씬 그룹 — **id 로** 줘라 (이름은 탭마다 겹친다). 비우면 말을 건 때의 씬 그룹" },
  },
  confirm: "none",
  run: async (a) => {
    if (typeof a.on !== "boolean")
      return err("unknown_field", "on 은 true 또는 false 여야 합니다.", { given: String(a.on), retry: "safe" });
    const { openAddress } = await import("./promptEdit.ts");
    const o = openAddress(a);
    if ("error" in o) return o;
    const was = usePrompt.getState().seqChars;
    const cut = setSeqCharsCapped(a.on);
    const n = usePrompt.getState().chars.filter((c) => c.on).length;
    return {
      ok: true,
      did: a.on
        ? `${o.where}의 순차 생성을 켬 — 켜 둔 캐릭터 ${n}명을 한 명씩 뽑는다`
        : `${o.where}의 순차 생성을 끔 — 캐릭터를 한 장에 모은다`
          + (cut ? ` · 상한 ${charLimit()}명을 넘어 뒤의 캐릭터 ${cut}명을 끔` : ""),
      at: {
        kind: "prompt",
        workspace: useWs.getState().current ?? undefined,
        tab: useWs.getState().spec?.activeTab,
        sceneGroup: o.set.id,
      },
      before: { action: "set_seq_chars", args: { on: was } },
    };
  },
});

/* ── 생성 옵션 ────────────────────────────────────────────────
   ★값 하나하나에 액션을 만들지 않는다 — **범용 창구 하나**다 (목표 ①: 예외를 열거하면
     반드시 빠뜨린다). 대신 **허용 목록**으로 아무 이름이나 들어오는 것을 막는다. */

/** 조수가 정해도 되는 생성 옵션 — 여기 없는 이름은 거절한다.
 *  ★막는 것: 저장 포맷·품질처럼 **파일이 달라지는 값**과, 화면이 따로 관리하는 것.
 *  ★바깥 조수의 `generate_images` 도 이 목록으로 받는다 (`lib/queueImages`, 시드만 빼고) */
export const GEN_FIELDS: Record<string, "number" | "string" | "boolean"> = {
  width: "number", height: "number", steps: "number", cfg: "number",
  seed: "number", cfg_rescale: "number",
  model: "string", sampler: "string", scheduler: "string",
  quality_preset: "string", uc_preset: "string",
  variety_plus: "boolean", transparent_bg: "boolean", furry_mode: "boolean",
};

defineAction({
  id: "set_gen_option",
  desc: "★**생성 옵션을 고친다** — 모델·크기·스텝·CFG·시드·샘플러 등. "
    + "«시드 고정해서 다시»·«스텝 28로» 같은 요청이 이것이다. "
    + "지금 값은 `get_workspace` 의 `gen` 에 있다. 한 번에 여러 개를 줘도 된다.",
  args: {
    options: { type: "object", desc: "고칠 값들 — 예: {\"steps\": 28, \"seed\": 12345}", required: true },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const o = (a.options ?? {}) as Record<string, unknown>;
    const bad = Object.keys(o).filter((k) => !GEN_FIELDS[k]);
    if (bad.length)
      return err("unknown_field", `고칠 수 없는 값입니다: ${bad.join(", ")}`, {
        candidates: nearBy(bad[0], Object.keys(GEN_FIELDS)), retry: "safe",
      });
    const g = useGen.getState();
    const done: string[] = [];
    /* ★★**옛 값을 함께 들고 나간다** (사용자 지시 2026-08-31). 예전에는 안 적어서
       `undo_change` 가 「아직 자동으로 못 되돌립니다」로 거절했다 — 조수가 스텝을 바꿔 놓고
       되돌려 달라고 하면 손으로 고쳐야 했다.
       ★되돌리는 법은 **같은 액션을 옛 값으로 부르는 것**이다 (`agent._undo_change` 의 ★★주) —
       갈래마다 되돌리는 코드를 새로 적지 않는다. */
    const was: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      const want = GEN_FIELDS[k];
      const val = want === "number" ? Number(v) : want === "boolean" ? !!v : String(v);
      if (want === "number" && !Number.isFinite(val as number))
        return err("unknown_field", `${k} 는 숫자여야 합니다.`, { given: String(v) });
      was[k] = (g.params as Record<string, unknown>)[k];
      g.set(k as never, val as never);
      done.push(`${k}=${val}`);
    }
    if (!done.length) return err("unknown_field", "고칠 값을 주세요.");
    return { ok: true, did: `생성 옵션 고침 — ${done.join(", ")}`, at: { kind: "queue" },
      before: { action: "set_gen_option", args: { options: was } } };
  },
});

/* ── 생성 ─────────────────────────────────────────────────────
   ★★위험도가 **고정이 아니다** — Anlas 가 나가느냐로 그때 정한다 (사용자 결정 2026-08-24).
     Opus 무료 범위 안이면 자동 승인으로 통과시킨다. 판정은 `lib/anlas.ts` 의 계산을
     그대로 쓴다 (`costNow`) — 새 규칙을 만들면 두 벌이 되어 반드시 갈린다. */

defineAction({
  id: "generate",
  title: "그림을 생성합니다",
  desc: "★**생성을 큐에 넣는다.** 그 씬 그룹의 잠기지 않은 씬 전부를 `count` 바퀴 돈다 "
    + "(씬이 하나면 count 장). 비우면 지금 보고 있는 씬 그룹. "
    + "★**기다릴 필요가 없다** — 큐는 넣는 순간의 프롬프트를 담으므로, 이어서 프롬프트를 "
    + "고치고 또 넣어도 앞 배치는 그대로다. Anlas 가 들 수 있다.",
  args: {
    count: { type: "number", desc: "몇 바퀴. 기본 1" },
    workspace: { type: "string", desc: "어디에 넣을지 — 비우면 지금 열린 것. 다른 것을 주면 화면은 그대로 두고 거기로 넣는다" },
    sceneGroup: { type: "string", desc: "어느 씬 그룹에 — 비우면 활성 씬 그룹" },
  },
  // ★★돈이 나가면 되돌릴 수 없다 — 그때만 `hard`
  confirm: (a) => (costNow(Math.max(1, Number(a.count) || 1)).total > 0 ? "hard" : "ask"),
  preview: (a) => {
    const rounds = Math.max(1, Number(a.count) || 1);
    const c = costNow(rounds);
    const n = countNow(rounds);
    return c.total > 0
      ? `${n}장을 만듭니다. **Anlas ${c.total}** 가 나갑니다 (되돌릴 수 없습니다).`
      : `${n}장을 만듭니다 (Opus 무료 범위 — Anlas 는 안 나갑니다).`;
  },
  // ★실행은 기존 경로를 그대로 부른다 (`queue.ts` 의 `runAction`) — 프롬프트 조립·시드
  //   규칙이 전부 거기 있어서 여기 옮기면 두 벌이 된다.
  run: async (a) => {
    const { runLegacyAction } = await import("../store/queue");
    const out = await runLegacyAction("generate", a);
    if (out && typeof out === "object" && "error" in out)
      return err("blocked", String((out as { error: unknown }).error), { retry: "never" });
    return { ...(out as object), ok: true, did: String((out as { did?: string }).did ?? t("ai.queued")) } as ActionResult;
  },
});

/* ── 씬 자리 옮기기 ────────────────────────────────────────────
   ★★*"미소 씬이랑 슬픔 씬 위치를 바꿔줘"* 가 이것이다 (사용자 시나리오 2026-08-24).
     자리를 옮기면 **파일 이름의 씬 번호도 따라간다** (`renumberSet`) — 사람이 끌어다
     놓았을 때와 **같은 경로**라 조수가 시켜도 자동으로 맞는다. */

defineAction({
  id: "move_scene",
  desc: "★**씬 자리를 옮긴다.** «미소를 맨 앞으로»·«미소와 슬픔 자리를 바꿔줘» 가 이것이다. "
    + "자리가 바뀌면 **그림 파일 이름의 씬 번호도 따라간다.** "
    + "`before` 를 주면 그 씬 앞으로, 비우면 맨 뒤로 간다.",
  args: {
    scene: { type: "string", desc: "옮길 씬 이름 또는 id", required: true },
    before: { type: "string", desc: "이 씬 **앞**에 놓는다 — 비우면 맨 뒤" },
    sceneGroup: { type: "string", desc: "어느 씬 그룹에서 — 비우면 지금 보고 있는 씬 그룹" },
    tab: { type: "string", desc: "어느 탭의 씬 그룹인지 — 씬 그룹을 이름으로 줄 때 함께 준다" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const ws = useWs.getState();
    const want = String(a.sceneGroup ?? "").trim();
    const found = want ? findSet(want, String(a.tab ?? "")) : { hit: ws.activeSceneGroup(), miss: null };
    const set = found.hit;
    if (!set || set.kind !== "sceneGroup")
      return found.miss ?? err("not_found", "열려 있는 씬 그룹이 없습니다.", { retry: "never" });

    /* ★씬은 **카드 안에** 있다. 옮길 자리는 「받는 카드 + 그 카드 안의 틈 번호」로 준다
       (`moveScene` 의 규약) — 그래서 `before` 가 어느 카드의 몇 번째인지 먼저 찾는다. */
    const key = String(a.scene ?? "").trim();
    const named = set.cards.flatMap((k) => k.cells.map((c) => ({ card: k, cell: c })));
    const mine = named.find((x) => x.cell.id === key || x.cell.name === key);
    if (!mine)
      return err("not_found", `그런 씬이 없습니다: ${key}`, {
        what: "scene", given: key, candidates: nearBy(key, named.map((x) => x.cell.name)),
      });

    const beforeKey = String(a.before ?? "").trim();
    let toCard = mine.card.id;
    let toIndex = -1; // 맨 뒤
    if (beforeKey) {
      const target = named.find((x) => x.cell.id === beforeKey || x.cell.name === beforeKey);
      if (!target)
        return err("not_found", `그런 씬이 없습니다: ${beforeKey}`, {
          what: "scene", given: beforeKey, candidates: nearBy(beforeKey, named.map((x) => x.cell.name)),
        });
      if (target.cell.id === mine.cell.id) return { ok: true, did: "이미 그 자리입니다" };
      toCard = target.card.id;
      toIndex = target.card.cells.findIndex((c) => c.id === target.cell.id);
    }

    ws.moveScene(set.id, mine.cell.id, toCard, toIndex);
    const where = beforeKey ? `「${beforeKey}」 앞으로` : "맨 뒤로";
    return {
      ok: true,
      did: `씬 「${mine.cell.name}」 을 ${where} 옮김 (파일 번호도 함께 갱신)`,
      at: { kind: "prompt" },
    };
  },
});

/* ── 시나리오에서 드러난 빈자리 ────────────────────────────────
   ★2026-08-24 시뮬레이션에서 실제 요청 넷을 도구 호출로 밟아 보고 찾은 것들이다.
     *"키키의 감정별 이미지 10종"* 이 **남의 탭 밑에** 씬 그룹을 만들던 자리(A),
     저장해 둔 그림체를 못 꽂던 자리(C), 새 워크스페이스를 못 만들던 자리(F). */

defineAction({
  id: "switch_tab",
  desc: "★**그 탭으로 옮겨 간다** (윗줄). 이어서 만드는 씬 그룹·씬과 생성이 **그 탭에** 걸린다. "
    + "«키키 탭에서 작업하자» 처럼 대상이 정해진 요청에서 먼저 부른다.",
  args: {
    tab: { type: "string", desc: "탭 이름 또는 id", required: true },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const ws = useWs.getState();
    const key = String(a.tab ?? "").trim();
    /* ★규칙은 `lib/findAt` 하나다 — 「새 탭」 같은 기본 이름이 겹치면 되묻는다 */
    const found = findTab(key);
    if ("miss" in found)
      return err(found.miss.code, found.miss.message, { what: "tab", given: key, candidates: found.miss.candidates });
    const hit = found.hit;
    if (ws.spec?.activeTab === hit.id) return { ok: true, did: `이미 「${hit.name}」 탭입니다` };
    ws.switchTab(hit.id);
    return {
      ok: true, tab: hit.name, tab_id: hit.id, did: `탭 「${hit.name}」 으로 옮김`,
      at: { kind: "prompt", workspace: ws.current ?? undefined, tab: hit.id },
    };
  },
});

defineAction({
  id: "apply_card",
  desc: "★**저장해 둔 카드를 지금 자리에 꽂는다** — 그림체(styles) · 캐릭터(characters) · "
    + "씬 카드(posesets). «저장해 둔 수채화풍으로»·«키키 카드 올려줘» 가 이것이다. "
    + "카드 목록은 `list_cards` 로 본다.",
  args: {
    kind: { type: "string", desc: '"styles" | "characters" | "posesets"', required: true },
    card: { type: "string", desc: "카드 이름 또는 id", required: true },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const kind = String(a.kind ?? "").trim();
    if (!["styles", "characters", "posesets"].includes(kind))
      return err("unknown_field", `카드 종류가 아닙니다: ${kind}`, {
        candidates: ["styles", "characters", "posesets"],
      });
    const { useCards } = await import("../store/cards");
    const list = (useCards.getState()[kind as "styles" | "characters" | "posesets"] ?? []) as
      { id: string; name: string }[];
    const key = String(a.card ?? "").trim();
    /* ★★**id 가 먼저고, 같은 이름이 여럿이면 안 고른다** (2026-08-25). 덱은 언제나
       **새로 추가**라 같은 이름이 쌓인다 — 처음 걸리는 것을 집으면 엉뚱한 그림체가 얹힌다.
       백엔드의 카드 찾기(`agent.py` 의 `_find_card`)와 같은 규칙이다. */
    const same = list.filter((c) => c.name === key);
    if (!list.some((c) => c.id === key) && same.length > 1)
      return err("ambiguous", `「${key}」 이름의 카드가 여럿입니다. id 로 골라 주세요.`, {
        what: kind, given: key, candidates: same.map((c) => `${c.name}#${c.id}`),
      });
    const hit = list.find((c: { id: string; name: string }) => c.id === key) ?? same[0];
    if (!hit)
      return err("not_found", `그런 카드가 없습니다: ${key}`, {
        what: kind, given: key,
        candidates: nearBy(key, list.map((c: { name: string }) => c.name)),
      });
    /* ★★**꽂는 길은 사람이 끌어다 놓을 때와 같은 것**이어야 한다 (선결 조건 3-1 과 같은 원칙).
       카드마다 앉는 자리가 다르다 — 그림체는 베이스 프롬프트, 캐릭터는 인물 칸,
       씬 카드는 씬 그룹 위의 씬 카드다. 그 규칙은 덱 쪽이 갖고 있으므로 그것을 부른다. */
    const { applyCard } = await import("./applyCard");
    const r = applyCard(kind as never, hit as never);
    if (r.error) return err("blocked", r.error, { retry: "never" });
    return {
      ok: true, did: r.did ?? `${hit.name} 을(를) 꽂음`,
      at: { kind: "prompt", workspace: useWs.getState().current ?? undefined },
    };
  },
});

/* ── 캐릭터 칸 — 지우기·스택 (사용자 지적 2026-08-30) ─────────────────────────────
   ★★**지우는 도구가 없어서** 조수가 「캐릭터 다섯을 하나로」를 받으면 넷을 **빈 칸으로 비우고**
     남은 하나에 적었다 — 칸은 그대로 다섯이었다. 블록 `remove` 가 생기기 전과 같은 우회다
     (`store/queue` 의 ★★주). 스택도 화면에서는 끌어다 놓으면 되는데 조수에게는 길이 없었다. */

/** 캐릭터 칸 하나를 고른다 — id 가 먼저, 이름은 하나에만 걸릴 때 */
function pickChar(key: string): { hit: { id: string; name: string } } | ReturnType<typeof err> {
  const chars = usePrompt.getState().chars;
  const byId = chars.find((c) => c.id === key);
  if (byId) return { hit: byId };
  const same = chars.filter((c) => c.name === key);
  if (same.length > 1)
    return err("ambiguous", `「${key}」 이름의 캐릭터 칸이 ${same.length}개입니다. id 로 골라 주세요.`, {
      what: "character", given: key, candidates: same.map((c) => `${c.id}: ${c.name}`),
    });
  if (!same.length)
    return err("not_found", `그런 캐릭터 칸이 없습니다: ${key}`, {
      what: "character", given: key, candidates: nearBy(key, chars.map((c) => c.name)),
    });
  return { hit: same[0] };
}

defineAction({
  id: "remove_character",
  title: "캐릭터 칸을 지웁니다",
  desc: "★**캐릭터 칸(`characters` 항목)을 지운다** — 칸을 비우는 것이 아니라 **없앤다.** "
    + "«캐릭터를 하나로 줄여»·«두 번째 인물 빼» 가 이것이다. 남길 인물을 고치는 것과 나머지를 "
    + "지우는 것은 **다른 두 일**이다: 빈 칸을 남겨 두지 말고 이것으로 지워라. "
    + "★id 는 `get_workspace` 의 `characters[].id` 다. 이름은 하나에만 걸릴 때 받는다.",
  args: {
    character: { type: "string", desc: "캐릭터 칸 — **id** (이름도 받지만 겹치면 거절한다)", required: true },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "ask",
  preview: (a) => {
    const f = pickChar(String(a.character ?? "").trim());
    return "error" in f ? f.error.message : `캐릭터 칸 「${f.hit.name}」 이 사라집니다 (프롬프트·UC·스택 포함).`;
  },
  run: async (a) => {
    const f = pickChar(String(a.character ?? "").trim());
    if ("error" in f) return f;
    usePrompt.getState().removeChar(f.hit.id);
    return {
      ok: true, did: `캐릭터 칸 「${f.hit.name}」 을 지움`,
      at: { kind: "prompt", workspace: useWs.getState().current ?? undefined },
      undoable: false,
      why: "지운 캐릭터 칸은 되돌리기로 못 돌아옵니다. 필요하면 카드에서 다시 꽂습니다 (apply_card).",
    };
  },
});

/* ★화면의 카드 스위치와 같다 (유저 제보 2026-12-14). 없을 때는 한 탭에 여럿을 두고 한 명씩 뽑으려면
   지우고(`remove_character`) 다시 꽂아야(`apply_card`) 했다. 상한 판정은 화면과 같은 `canEnableChar` 다. */
defineAction({
  id: "toggle_character",
  title: "캐릭터 카드를 켜고 끕니다",
  desc: "★**캐릭터 카드를 지우지 않고 켜고 끈다** — 화면의 카드 스위치와 같다. 꺼 두면 그 인물이 생성에 안 실리고, "
    + "켜면 적어 둔 그대로 돌아온다. «한 탭에 여럿을 두고 한 명씩 뽑아» 는 지우고 다시 꽂지 말고 이것으로 켤 인물만 켠다. "
    + "★지금 값은 `get_workspace` 의 `characters[].on` 이다. 한 장에 실을 수 있는 인물 수를 넘겨 켜면 거절된다 "
    + "(순차 생성 `set_seq_chars` 가 켜져 있으면 한 장에 한 명이라 상한이 없다).",
  args: {
    character: { type: "string", desc: "캐릭터 카드 — **id** (이름도 받지만 겹치면 거절한다)", required: true },
    on: { type: "boolean", desc: "켤지(true) 끌지(false)", required: true },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
    tab: { type: "string", desc: "어느 탭 — id 가 정확하다 (이름도 받는다). 비우면 말을 건 때의 탭" },
    sceneGroup: { type: "string", desc: "어느 씬 그룹 — **id 로** 줘라 (이름은 탭마다 겹친다). 비우면 말을 건 때의 씬 그룹" },
  },
  confirm: "none",
  run: async (a) => {
    if (typeof a.on !== "boolean")
      return err("unknown_field", "on 은 true 또는 false 여야 합니다.", { given: String(a.on), retry: "safe" });
    const { openAddress } = await import("./promptEdit.ts");
    const o = openAddress(a);
    if ("error" in o) return o;
    const f = pickChar(String(a.character ?? "").trim());
    if ("error" in f) return f;
    const was = usePrompt.getState().chars.find((c) => c.id === f.hit.id)?.on === true;
    if (a.on && !was && !canEnableChar())
      return err("blocked", `지금 모델은 한 장에 캐릭터를 ${charLimit()}명까지 받습니다. 다른 캐릭터를 먼저 끄거나 순차 생성(set_seq_chars)을 켜세요.`, { retry: "never" });
    if (a.on !== was) usePrompt.getState().toggleChar(f.hit.id);
    const n = usePrompt.getState().chars.filter((c) => c.on).length;
    return {
      ok: true, character: f.hit.id,
      did: `${o.where}의 캐릭터 카드 「${f.hit.name}」 을 ${a.on ? "켬" : "끔"} — 켜진 캐릭터 ${n}명`,
      at: promptAt(o.set, f.hit.name),
      before: { action: "toggle_character", args: { character: f.hit.id, on: was, sceneGroup: o.set.id } },
    };
  },
});

defineAction({
  id: "delete_scene_card",
  title: "씬 카드를 지웁니다",
  desc: "★**씬 카드(씬 칸 묶음)를 통째로 지운다** — 그 안의 씬과 **그림도 함께 휴지통으로** 간다. "
    + "씬 하나만 지우는 것은 `delete_scene` 이다. 카드 id 는 `get_workspace` 의 `cards[].id` 다.",
  args: {
    card: { type: "string", desc: "씬 카드 — **id** (이름은 겹칠 수 있다)", required: true },
    sceneGroup: { type: "string", desc: "어느 씬 그룹에서 — 비우면 지금 보고 있는 씬 그룹 (**id** 가 정확하다)" },
    tab: { type: "string", desc: "어느 탭의 씬 그룹인지 — 씬 그룹을 이름으로 줄 때 함께 준다" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "hard",
  preview: (a) => {
    const f = pickSceneCard(a);
    return "error" in f ? f.error.message : previewRemove(f.target);
  },
  run: async (a) => {
    const f = pickSceneCard(a);
    return "error" in f ? f : doRemove(f.target);
  },
});

/** 씬 카드를 고른다 — 씬 그룹을 안 주면 지금 보고 있는 것에서 */
function pickSceneCard(a: Record<string, any>): { target: DelTarget } | ReturnType<typeof err> {
  const ws = useWs.getState();
  const want = String(a.sceneGroup ?? "").trim();
  const found = want ? findSet(want, String(a.tab ?? "")) : { hit: ws.activeSceneGroup(), miss: null };
  const set = found.hit;
  if (!set || set.kind !== "sceneGroup")
    return found.miss ?? err("not_found", "열려 있는 씬 그룹이 없습니다.", { retry: "never" });
  const key = String(a.card ?? "").trim();
  const byId = set.cards.find((k) => k.id === key);
  const same = set.cards.filter((k) => k.name === key);
  if (!byId && same.length > 1)
    return err("ambiguous", `「${key}」 이름의 씬 카드가 ${same.length}개입니다. id 로 골라 주세요.`, {
      what: "sceneCard", given: key, candidates: same.map((k) => `${k.id}: ${k.name} (씬 ${k.cells.length})`),
    });
  const card = byId ?? same[0];
  if (!card)
    return err("not_found", `그런 씬 카드가 없습니다: ${key}`, {
      what: "sceneCard", given: key, candidates: nearBy(key, set.cards.map((k) => k.name)),
    });
  return { target: { kind: "sceneCard", groupId: set.id, cardId: card.id } };
}

defineAction({
  id: "create_workspace",
  title: "새 워크스페이스를 만듭니다",
  desc: "★**새 워크스페이스를 만들고 그리로 옮겨 간다.** 워크스페이스는 최상위 작업 공간이라 "
    + "생성 옵션·바이브가 넘어가지 않는다 — «새 작업 시작하자» 같은 요청에서 쓴다.",
  args: { name: { type: "string", desc: "워크스페이스 이름", required: true } },
  // ★none 으로 내렸다 (사용자 결정 2026-08-25): 만들기만 한다 — 잃는 것이 없다
  confirm: "none",
  preview: (a) => `새 워크스페이스 「${String(a.name ?? "").trim()}」 을 만들고 그리로 옮겨 갑니다.`,
  run: async (a) => {
    const name = String(a.name ?? "").trim();
    if (!name) return err("unknown_field", "이름을 주세요.");
    const ws = useWs.getState();
    await ws.create(name);
    /* ★★**이름은 앱이 정한다** — 같은 이름이 있으면 `create` 가 번호를 붙인다
       (`store/workspace` 의 `create`). 여기서 미리 막지 않는 이유: 막는 규칙이 두 곳에
       생기고, 실제로 만들어진 이름은 저쪽만 안다. **만든 뒤에 물어본다.** */
    const made = useWs.getState().current;
    return { ok: true, workspace: made, did: `워크스페이스 「${made}」 을 만들고 옮겨 감`,
      at: { kind: "prompt", workspace: made ?? undefined } };
  },
});

/* ── 값 편집의 범용 창구 (`apply`) ────────────────────────────
   ★★**액션을 수십 개로 늘어놓지 않는다** (사용자 목표 ①, 2026-08-24). 이름 바꾸기·잠금 같은
     단순한 값에 액션을 하나씩 만들면 **예외 케이스를 코드로 열거하는 방식**이 되어 반드시
     빠뜨리는 것이 생긴다. 창구 하나가 **허용 목록 안에서** 넓게 받는다.
   ★그래도 자유형은 아니다: 무엇(`what`)·어느 것(`id`)·어떤 값(`set`)의 세 칸이 형식으로
     서 있고, 값 이름은 아래 표 밖으로 못 나간다 — 1판의 자유형 `patch` 가 조수의 오타를
     그대로 저장하던 문제를 여기서 막는다.
   ★★블록·프롬프트 편집은 **여기 없다** (설계 2-3). 블록에는 "사용자가 직접 친 글을 그대로
     NAI 에 보낸다"는 규칙이 있어서(`lib/blocks.ts` 의 `src`), 일반 편집으로 태그만 갈아
     끼우면 **같은 시드에서 다른 그림이 나온다.** `edit_style_card`·`edit_character` 가 그 규칙을 지킨다. */

/** 무엇에 · 어떤 값을 걸 수 있나. ★여기 없는 이름은 **거절한다** (조용히 버리지 않는다) */
const APPLY: Record<string, { fields: Record<string, "string" | "boolean">; label: string }> = {
  tab: { label: "탭", fields: { name: "string" } },
  sceneGroup: { label: "씬 그룹", fields: { name: "string" } },
  scene: { label: "씬", fields: { name: "string", locked: "boolean" } },
  sceneCard: { label: "씬 카드", fields: { name: "string", locked: "boolean", folded: "boolean" } },
};

/** ★★**되돌리는 법을 변경이 스스로 들고 온다** (2026-08-25).
 *
 *  이름 바꾸기·잠금 같은 것은 **반대 값으로 같은 액션을 부르는 것**이 곧 되돌리기다.
 *  그래서 `before` 에 「어떤 액션을 어떤 인자로」를 담아 보내면, 백엔드가 그것을 그대로
 *  다시 불러 준다 (`agent.py` 의 `_undo_change`) — 갈래마다 되돌리는 코드를 새로 적지 않는다.
 *  ★`id` 는 **반드시 id** 로 담는다: 이름으로 담으면 이름을 바꾼 뒤에 못 찾는다. */
const undoApply = (what: string, id: string, was: Record<string, unknown>) => ({
  action: "apply",
  args: { what, id, patch: was },
});

defineAction({
  id: "apply",
  desc: "★**이름·잠금 같은 단순한 값을 고친다.** «씬 그룹 이름을 표정으로»·«미소 씬 잠가줘» 가 "
    + "이것이다. `what` 은 tab·sceneGroup·scene·sceneCard 중 하나이고, `patch` 에 고칠 값을 준다. "
    + "고칠 수 있는 값 — tab·sceneGroup: name / scene: name·locked / sceneCard: name·locked·folded. "
    + "sceneCard 의 locked 는 그 카드의 씬을 전부 잠그거나 전부 켠다 (카드 잠금이 따로 있지 않다). "
    + "★프롬프트·블록은 여기가 아니라 `edit_style_card`·`edit_character`·`edit_scene` 으로 고친다.",
  args: {
    what: { type: "string", desc: '"tab" | "sceneGroup" | "scene" | "sceneCard"', required: true },
    id: { type: "string", desc: "그것의 이름 또는 id", required: true },
    patch: { type: "object", desc: '고칠 값 — 예: {"name": "표정"} · {"locked": true}', required: true },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const what = String(a.what ?? "").trim();
    const spec = APPLY[what];
    if (!spec)
      return err("unknown_field", `그런 대상이 없습니다: ${what}`, {
        candidates: Object.keys(APPLY), retry: "safe",
      });
    const patch = (a.patch ?? {}) as Record<string, unknown>;
    const bad = Object.keys(patch).filter((k) => !spec.fields[k]);
    if (bad.length)
      return err("unknown_field", `${spec.label}에 고칠 수 없는 값입니다: ${bad.join(", ")}`, {
        candidates: Object.keys(spec.fields), retry: "safe",
      });
    if (!Object.keys(patch).length) return err("unknown_field", "고칠 값을 주세요.");
    for (const [k, v] of Object.entries(patch)) {
      if (spec.fields[k] === "string" && !String(v ?? "").trim())
        return err("unknown_field", `${k} 가 비어 있습니다.`, { retry: "safe" });
    }

    const ws = useWs.getState();
    const key = String(a.id ?? "").trim();
    const done = Object.entries(patch).map(([k, v]) => `${k}=${v}`).join(", ");

    if (what === "tab") {
      const found = findTab(key);
      if ("miss" in found)
        return err(found.miss.code, found.miss.message, { what: "tab", given: key, candidates: found.miss.candidates });
      const hit = found.hit;
      const wasTab = { name: hit.name };
      // ★이름을 바꾸면 그림이 새 이름의 폴더로 옮겨진다 — 생성 중이면 거절된다 (`renamePlace`)
      const why = await ws.renameTab(hit.id, String(patch.name));
      if (why) return err("blocked", why, { retry: "never" });
      return { ok: true, did: `탭 「${hit.name}」 → ${done}`,
        at: { kind: "prompt", workspace: ws.current ?? undefined, tab: hit.id },
        before: undoApply("tab", hit.id, wasTab) };
    }

    /* ★`what` 은 낱말표의 `sceneGroup` 이다 — 옛 이름 `set` 으로 비교하고 있어 씬 그룹 이름
       바꾸기가 씬 갈래로 떨어져 「그런 씬이 없습니다」가 났다 (2026-09-07 발견). */
    if (what === "sceneGroup") {
      const { hit, miss } = findSet(key, String(a.tab ?? ""));
      if (!hit) return miss!;
      const wasSet = { name: hit.name };
      const why = await ws.renameSceneGroup(hit.id, String(patch.name));
      if (why) return err("blocked", why, { retry: "never" });
      return { ok: true, did: `씬 그룹 「${hit.name}」 → ${done}`,
        at: { kind: "prompt", workspace: ws.current ?? undefined, sceneGroup: hit.id },
        before: undoApply("sceneGroup", hit.id, wasSet) };
    }

    /* 씬·씬카드 — ★둘 다 **씬 그룹 안**에 산다 (`sceneGroups[].cards[].cells`). 지금 보고 있는
       씬 그룹에서 찾는다: 다른 씬 그룹의 것을 고치려면 먼저 그 씬 그룹을 연다 (`switch_tab`·생성). */
    const cur = ws.activeSceneGroup();
    if (cur?.kind !== "sceneGroup") return err("no_workspace", "열려 있는 씬 그룹이 없습니다.", { retry: "never" });

    if (what === "sceneCard") {
      const card = cur.cards.find((k) => k.id === key || k.name === key);
      if (!card)
        return err("not_found", `그런 씬 카드가 없습니다: ${key}`, {
          what: "sceneCard", given: key, candidates: nearBy(key, cur.cards.map((k) => k.name)),
        });
      // ★카드 잠금은 씬 잠금의 묶음이다 — 옛 값도 씬에서 센다 (`cardLocked`)
      const wasCard = Object.fromEntries(
        Object.keys(patch).map((k) => [k, k === "locked" ? cardLocked(card) : (card as Record<string, unknown>)[k]]),
      );
      ws.setCard(cur.id, card.id, patch as never);
      return { ok: true, did: `씬 카드 「${card.name}」 → ${done}`,
        at: { kind: "prompt", workspace: ws.current ?? undefined, sceneGroup: cur.id },
        before: undoApply("sceneCard", card.id, wasCard) };
    }

    const cells = cur.cards.flatMap((k) => k.cells);
    const cell = cells.find((c) => c.id === key || c.name === key);
    if (!cell)
      return err("not_found", `그런 씬이 없습니다: ${key}`, {
        what: "scene", given: key, candidates: nearBy(key, cells.map((c) => c.name)),
      });
    /* ★씬은 카드 안에 있어 전용 setter 가 없다 — 카드를 통째로 갈아 끼운다. */
    /* ★옛 값을 먼저 뜬다 — 고친 뒤에는 무엇이었는지 알 길이 없다 */
    const wasCell = Object.fromEntries(
      Object.keys(patch).map((k) => [k, (cell as Record<string, unknown>)[k]]),
    );
    ws.patchSceneGroup(cur.id, {
      cards: cur.cards.map((k) => ({
        ...k,
        cells: k.cells.map((c) => (c.id === cell.id ? { ...c, ...patch } : c)),
      })),
    } as never);
    /* ★★이름이 바뀌면 **파일 이름도 따라간다**: 파일 앞 조각이 `<번호>_<씬 이름>` 이라
       이름만 바꾸면 옛 이름이 파일에 그대로 남는다. */
    if (patch.name) void ws.renumberSet(cur.id);
    return {
      ok: true,
      did: `씬 「${cell.name}」 → ${done}` + (patch.name ? " (파일 이름도 함께 갱신)" : ""),
      at: { kind: "prompt", workspace: ws.current ?? undefined, sceneGroup: cur.id, scene: cell.id },
      before: undoApply("scene", cell.id, wasCell),
    };
  },
});

/* ── 화면 카드 — 스타일 카드·캐릭터 카드·씬, 종류마다 따로 (사용자 지시 2026-09-07) ─────────
   ★★*"카드 생성·수정·덱에 저장 모든 액션은 개별로 만들어. 카드라는 시스템으로 묶어놨는데
     그걸 구조적으로 활용을 못하고 있는 듯."* 한 도구(`edit_current_prompt`)가 `area` 문자열로
     셋을 갈랐고, **없는 카드에 써도 성공**이 났다 — 새 탭은 스타일 카드 없이 시작하는데
     (`workspace.freshPrompt` 의 `styleOn: false`) 그 상태에서 `base` 에 쓰면 블록은 저장되고
     화면에도 생성에도 안 나왔다 (`prompt.compiled` 가 `styleOn` 을 본다). 조수는 `ok` 를 받고
     「추가했습니다」라 답했다. 빈 카드를 세우는 창구는 아예 없었다.
   ★화면 카드는 셋이다 — 스타일 카드(베이스 프롬프트·UC 를 담는 그릇, 탭당 하나) ·
     캐릭터 카드(N) · 씬(씬 그룹 안). 덱은 그 저장본이라 `apply_card`·`save_card` 는 `kind` 로 받는다.
   ★★**스타일 카드가 없으면 만들고 쓴다** (사용자 결정 2026-09-07, 1안) — 캐릭터의
     「없는 이름은 칸을 만든다」와 같은 모양이다. 결과 문장에 만든 사실을 적는다.
   ★규칙(주소·블록 지목·보낸 시점의 화면)은 `lib/promptEdit` 하나다. */

const promptAt = (set: { id: string }, area: string, label?: string) => ({
  kind: "prompt" as const,
  workspace: useWs.getState().current ?? undefined,
  tab: useWs.getState().spec?.activeTab,
  sceneGroup: set.id,
  area,
  ...(label ? { label } : {}),
});

/* ★인자는 **리터럴로만** 적는다 — `scripts/gen-actions.mjs` 가 소스를 읽어 뜨므로 스프레드는 안 보인다.
   주소 셋(workspace·tab·sceneGroup)과 블록 넷(label·tags·mode·block)이 액션마다 되풀이되는 까닭이다. */

defineAction({
  id: "add_style_card",
  title: "스타일 카드를 만듭니다",
  desc: "★**빈 스타일 카드를 화면에 세운다** — 베이스 프롬프트·UC 를 담는 그릇이다 (탭당 하나). "
    + "«스타일 카드 추가해»·«베이스 프롬프트 카드 만들어» 가 이것이다. 이미 있으면 거절한다 "
    + "(내용은 `edit_style_card` 로 고친다). 덱에는 아무것도 안 남는다.",
  args: {
    name: { type: "string", desc: "카드 이름 (비우면 기본 이름)" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
    tab: { type: "string", desc: "어느 탭 — id 가 정확하다 (이름도 받는다). 비우면 말을 건 때의 탭" },
    sceneGroup: { type: "string", desc: "어느 씬 그룹 — **id 로** 줘라 (이름은 탭마다 겹친다). 비우면 말을 건 때의 씬 그룹" },
  },
  confirm: "none",
  run: async (a) => {
    const { openAddress } = await import("./promptEdit.ts");
    const o = openAddress(a);
    if ("error" in o) return o;
    const p = usePrompt.getState();
    if (p.styleOn)
      return err("blocked", `이미 스타일 카드 「${p.style.name}」 가 있습니다. 내용은 edit_style_card 로 고칩니다.`, { retry: "never" });
    p.setStyleOn(true);
    const name = String(a.name ?? "").trim();
    if (name) {
      const s = usePrompt.getState().style;
      usePrompt.getState().setStyle({ ref: null, name, color: s.color });
    }
    const made = usePrompt.getState().style.name;
    return {
      ok: true, did: `${o.where}에 스타일 카드 「${made}」 를 만듦`, at: promptAt(o.set, "base"),
      before: { sceneGroup: o.set.id, styleOff: true },
    };
  },
});

defineAction({
  id: "remove_style_card",
  title: "스타일 카드를 뺍니다",
  desc: "★**스타일 카드를 화면에서 뺀다** — 베이스 프롬프트·UC 가 함께 빠져 생성에 안 나간다. "
    + "블록 하나를 지우는 것은 `edit_style_card` 의 mode=\"remove\" 다. 되돌릴 수 있다.",
  args: {
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
    tab: { type: "string", desc: "어느 탭 — id 가 정확하다 (이름도 받는다). 비우면 말을 건 때의 탭" },
    sceneGroup: { type: "string", desc: "어느 씬 그룹 — **id 로** 줘라 (이름은 탭마다 겹친다). 비우면 말을 건 때의 씬 그룹" },
  },
  confirm: "ask",
  preview: () => `스타일 카드 「${usePrompt.getState().style.name}」 와 그 안의 베이스 프롬프트·UC 가 화면에서 빠집니다 (되돌릴 수 있습니다).`,
  run: async (a) => {
    const { openAddress } = await import("./promptEdit.ts");
    const o = openAddress(a);
    if ("error" in o) return o;
    const p = usePrompt.getState();
    if (!p.styleOn) return err("not_found", "스타일 카드가 없습니다.", { retry: "never" });
    const was = { name: p.style.name, ref: p.style.ref, thumb: p.style.thumb, base: p.base, baseUc: p.baseUc };
    p.setStyleOn(false);
    return {
      ok: true, did: `${o.where}의 스타일 카드 「${was.name}」 를 뺌`, at: promptAt(o.set, "base"),
      before: { sceneGroup: o.set.id, styleCard: was },
    };
  },
});

defineAction({
  id: "edit_style_card",
  title: "스타일 카드를 고칩니다",
  desc: "★**스타일 카드(베이스 프롬프트·UC)의 블록을 고친다** — 그림체·배경·분위기·구도처럼 "
    + "그림 전체에 걸리는 것. «그림체를 더 플랫하게»·«배경을 밤으로» 가 이것이다. "
    + "★스타일 카드가 없으면 **만들고 쓴다** — 답에 그렇게 적힌다. 덱의 카드에는 안 닿는다. "
    + "★답에는 어느 탭의 어느 씬 그룹을 고쳤는지가 적혀 있다 — 사용자가 보는 자리와 다르면 성공이라 말하지 말고 알려라.",
  args: {
    part: { type: "string", desc: '"prompt"(기본, 베이스 프롬프트) · "uc"(베이스 UC)' },
    label: { type: "string", desc: "블록 이름 (예: 그림체). 새 블록을 붙일 때 그 이름이 된다", required: true },
    tags: { type: "string", desc: "태그들 — 쉼표로 구분", required: true },
    mode: { type: "string", desc: '"add"(기본, 뒤에 새 블록으로 붙임) · "replace"(지목한 블록의 태그를 갈아 끼움) · "remove"(그 블록을 걷어냄 — 되돌릴 수 있다)' },
    block: { type: "string", desc: "어느 블록을 — **블록 id** (`get_workspace` 가 블록마다 준다). ★블록 이름은 대개 다 같으므로 id 가 정본이다. 이름이 여럿에 걸리면 고르지 않고 되묻는다" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
    tab: { type: "string", desc: "어느 탭 — id 가 정확하다 (이름도 받는다). 비우면 말을 건 때의 탭" },
    sceneGroup: { type: "string", desc: "어느 씬 그룹 — **id 로** 줘라 (이름은 탭마다 겹친다). 비우면 말을 건 때의 씬 그룹" },
  },
  confirm: "none",
  run: async (a) => {
    const { openAddress, readEdit, applyEdit, editVerb } = await import("./promptEdit.ts");
    const { dropUndoZone } = await import("./undo");
    const o = openAddress(a);
    if ("error" in o) return o;
    const area = String(a.part ?? "prompt") === "uc" ? "baseUc" : "base";
    const e = readEdit(a);
    let p = usePrompt.getState();
    const created = !p.styleOn;
    if (created) {
      p.setStyleOn(true);
      p = usePrompt.getState();
    }
    const before = p[area];
    const r = applyEdit(before, e);
    if ("error" in r) return r;
    p.update(area, () => r.next);
    dropUndoZone(area === "base" ? "base-p" : "base-uc");
    const what = area === "base" ? "베이스 프롬프트" : "베이스 UC";
    return {
      ok: true, area, label: e.label, at: promptAt(o.set, area, e.label),
      did: created
        ? `${o.where}에 스타일 카드 「${p.style.name}」 를 만들고 ${what}에 「${e.label}」 을 ${editVerb(e)}`
        : `${o.where}의 ${what}에 「${e.label}」 을 ${editVerb(e)}`,
      before: created ? { sceneGroup: o.set.id, styleOff: true } : { sceneGroup: o.set.id, area, blocks: before },
      after: { sceneGroup: o.set.id, area, blocks: usePrompt.getState()[area] },
    };
  },
});

/** 자리가 없어 꺼진 채로 만든 캐릭터를 조수에게 알리는 꼬리말 — 켜려면 다른 캐릭터를 끄거나 순차 생성을 켜야 한다 */
const offNote = (on: boolean) =>
  on ? "" : ` — 지금 모델은 한 장에 ${charLimit()}명까지라 꺼진 채로 만듦 (켜려면 다른 캐릭터를 끄거나 순차 생성을 켠다)`;

defineAction({
  id: "add_character",
  title: "캐릭터 카드를 만듭니다",
  desc: "★**빈 캐릭터 카드를 화면에 하나 더한다** (`characters` 항목). «캐릭터 칸 하나 더»·"
    + "«빈 캐릭터 카드 추가» 가 이것이다. 내용까지 한 번에 넣으려면 `edit_character` 에 새 이름을 주면 된다 "
    + "(없는 이름은 만들면서 쓴다). 덱의 카드를 꽂는 것은 `apply_card` 다.",
  args: {
    name: { type: "string", desc: "캐릭터 이름 (비우면 「캐릭터 N」)" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
    tab: { type: "string", desc: "어느 탭 — id 가 정확하다 (이름도 받는다). 비우면 말을 건 때의 탭" },
    sceneGroup: { type: "string", desc: "어느 씬 그룹 — **id 로** 줘라 (이름은 탭마다 겹친다). 비우면 말을 건 때의 씬 그룹" },
  },
  confirm: "none",
  run: async (a) => {
    const { openAddress } = await import("./promptEdit.ts");
    const o = openAddress(a);
    if ("error" in o) return o;
    const name = String(a.name ?? "").trim();
    // ★자리가 없으면 **꺼진 채로** 만든다 (카드 꽂기 · 「+ 캐릭터」와 같다)
    const id = usePrompt.getState().addChar({ ...(name ? { name } : {}), on: canEnableChar() });
    const ch = usePrompt.getState().chars.find((c) => c.id === id);
    if (!ch) return err("blocked", "캐릭터 카드를 만들지 못했습니다.", { retry: "never" });
    return {
      ok: true, character: ch.id, did: `${o.where}에 캐릭터 카드 「${ch.name}」 를 만듦${offNote(ch.on)}`,
      at: promptAt(o.set, ch.name),
      before: { sceneGroup: o.set.id, created: ch.id },
    };
  },
});

defineAction({
  id: "edit_character",
  title: "캐릭터 카드를 고칩니다",
  desc: "★**캐릭터 카드(`characters` 항목)의 블록을 고친다** — 그 인물의 몸·머리·눈·의상·표정·포즈. "
    + "«키키 의상 바꿔 줘» 가 이것이다. ★`character` 는 id 가 정확하다 (`get_workspace` 의 "
    + "`characters[].id`). **없는 이름을 주면 그 카드를 만들면서 쓴다** — «뒤에 메이드 하나 세워» 는 한 번의 호출이다. "
    + "그림 전체에 걸리는 것(배경·조명·구도·그림체)은 여기가 아니라 `edit_style_card` 다.",
  args: {
    character: { type: "string", desc: "캐릭터 카드 — id 또는 이름 (없는 이름이면 새로 만든다)", required: true },
    part: { type: "string", desc: '"prompt"(기본) · "uc"(그 캐릭터의 UC)' },
    label: { type: "string", desc: "블록 이름 (예: 그림체). 새 블록을 붙일 때 그 이름이 된다", required: true },
    tags: { type: "string", desc: "태그들 — 쉼표로 구분", required: true },
    mode: { type: "string", desc: '"add"(기본, 뒤에 새 블록으로 붙임) · "replace"(지목한 블록의 태그를 갈아 끼움) · "remove"(그 블록을 걷어냄 — 되돌릴 수 있다)' },
    block: { type: "string", desc: "어느 블록을 — **블록 id** (`get_workspace` 가 블록마다 준다). ★블록 이름은 대개 다 같으므로 id 가 정본이다. 이름이 여럿에 걸리면 고르지 않고 되묻는다" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
    tab: { type: "string", desc: "어느 탭 — id 가 정확하다 (이름도 받는다). 비우면 말을 건 때의 탭" },
    sceneGroup: { type: "string", desc: "어느 씬 그룹 — **id 로** 줘라 (이름은 탭마다 겹친다). 비우면 말을 건 때의 씬 그룹" },
  },
  confirm: "none",
  run: async (a) => {
    const { openAddress, readEdit, applyEdit, editVerb, findChar } = await import("./promptEdit.ts");
    const { dropUndoZone } = await import("./undo");
    const o = openAddress(a);
    if ("error" in o) return o;
    const key = String(a.character ?? "").trim();
    if (!key) return err("unknown_field", "character 를 주세요.");
    const f = findChar(key);
    if ("error" in f) return f;
    let created = "";
    let id: string;
    if ("none" in f) {
      created = usePrompt.getState().addChar({ name: key, on: canEnableChar() });
      id = created;
    } else id = f.hit.id;
    const field = String(a.part ?? "prompt") === "uc" ? ("uc" as const) : ("prompt" as const);
    const e = readEdit(a);
    const ch = usePrompt.getState().chars.find((c) => c.id === id);
    if (!ch) return err("blocked", `캐릭터 카드를 만들지 못했습니다: ${key}`, { retry: "never" });
    const before = ch[field];
    const r = applyEdit(before, e);
    if ("error" in r) return r;
    usePrompt.getState().updateChar(ch.id, field, () => r.next);
    dropUndoZone(`${ch.id}-${field === "uc" ? "uc" : "p"}`);
    const what = field === "uc" ? `${ch.name} UC` : ch.name;
    return {
      ok: true, character: ch.id, label: e.label, at: promptAt(o.set, ch.name, e.label),
      did: created
        ? `${o.where}에 캐릭터 카드 「${ch.name}」 를 만들고 「${e.label}」 을 ${editVerb(e)}${offNote(ch.on)}`
        : `${o.where}의 ${what}에 「${e.label}」 을 ${editVerb(e)}`,
      before: created
        ? { sceneGroup: o.set.id, created }
        : { sceneGroup: o.set.id, area: ch.id, part: field, blocks: before },
      after: { sceneGroup: o.set.id, area: ch.id, part: field, blocks: usePrompt.getState().chars.find((c) => c.id === ch.id)?.[field] ?? [] },
    };
  },
});

defineAction({
  id: "edit_scene",
  title: "씬을 고칩니다",
  desc: "★**씬 하나를 고친다** — 첫 줄의 태그(`tags`)와 줄마다의 태그(`lines`). "
    + "«미소 씬을 윙크로» 는 `tags` 만 준다. "
    + "★줄 구성은 **카드가 정한다** — 카드의 씬 전부가 같은 줄(넣을 곳)을 갖고, 씬은 줄마다 태그만 든다 (`get_workspace` 의 씬 `dest`·`lines`). "
    + "넣을 곳: `base`(베이스 프롬프트 뒤) · `#1`·`#2`…(탭의 켜진 캐릭터 중 n번째의 프롬프트 뒤. 순차 생성이면 그 캐릭터의 그림에만) · `all`(켜진 캐릭터 모두의 뒤). "
    + "«씬마다 캐릭터 1(여성)과 캐릭터 2(남성)의 행동을 따로» 면 `tags` 에 장면 전체를, "
    + "`lines: [{dest: \"#1\", tags: \"…\"}, {dest: \"#2\", tags: \"…\"}]` 로 사람마다 준다. "
    + "그 넣을 곳의 줄이 카드에 없으면 **카드에 줄이 생긴다** (같은 카드의 다른 씬에는 빈 줄로). "
    + "가리킨 캐릭터가 그 그림에 없으면 첫 줄은 base 로 떨어지고 나머지 줄은 안 들어간다. "
    + "주지 않은 것은 그대로다. 씬을 더하는 것은 `create_scene`, 이름·잠금은 `apply` 다.",
  args: {
    scene: { type: "string", desc: "씬 이름 또는 id", required: true },
    tags: { type: "string", desc: "첫 줄의 태그들 — 쉼표로 구분 (통째로 갈아 끼운다). 비우면 그대로" },
    lines: { type: "array", items: { type: "object" }, desc: "줄마다의 태그 — {dest, tags} 의 목록. 준 줄만 갈아 끼우고 나머지 줄은 그대로다. 비우면 그대로" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
    tab: { type: "string", desc: "어느 탭 — id 가 정확하다 (이름도 받는다). 비우면 말을 건 때의 탭" },
    sceneGroup: { type: "string", desc: "어느 씬 그룹 — **id 로** 줘라 (이름은 탭마다 겹친다). 비우면 말을 건 때의 씬 그룹" },
  },
  confirm: "none",
  run: async (a) => {
    const { openAddress } = await import("./promptEdit.ts");
    const { slotBlocksOf, makeBlock, parseSegs } = await import("./blocks.ts");
    const { addLineDef, columnsOf, lineZone } = await import("./sceneLines.ts");
    const { dropUndoZone } = await import("./undo");
    const o = openAddress(a);
    if ("error" in o) return o;
    const set = useWs.getState().activeSceneGroup();
    if (set?.kind !== "sceneGroup") return err("no_workspace", "열려 있는 씬 그룹이 없습니다.", { retry: "never" });
    const key = String(a.scene ?? "").trim();
    const cells = set.cards.flatMap((k) => k.cells);
    const hit = cells.find((c) => c.id === key) ?? cells.find((c) => c.name === key);
    if (!hit)
      return err("not_found", `그런 씬이 없습니다: ${key}`, { what: "scene", given: key, candidates: nearBy(key, cells.map((c) => c.name)) });
    const card = set.cards.find((k) => k.cells.some((c) => c.id === hit.id))!;
    // ★넣을 곳은 셋뿐이다 (`lib/sceneLines`) — 모르는 값은 고르지 않고 돌려보낸다
    const DESTS = ["base", "#1", "#2", "all"];
    const okDest = (d: string) => /^(base|all|#[1-9]\d*)$/.test(d);
    let lines: { dest: string; tags: string }[] | null = null;
    if (a.lines != null) {
      if (!Array.isArray(a.lines)) return err("unknown_field", "lines 는 {dest, tags} 의 목록이어야 합니다.", { what: "lines" });
      lines = (a.lines as Record<string, unknown>[]).map((l) => ({ dest: String(l?.dest ?? "").trim(), tags: String(l?.tags ?? "") }));
      const bad = lines.find((l) => !okDest(l.dest));
      if (bad) return err("unknown_field", `줄의 넣을 곳이 아닙니다: ${bad.dest || "(비었음)"}`, { what: "lines[].dest", given: bad.dest, candidates: DESTS });
    }
    if (a.tags == null && lines === null)
      return err("unknown_field", "고칠 것이 없습니다 — tags · lines 중 하나는 주세요.", { what: "edit_scene" });
    const was = hit.blocks ?? [];
    const cur = was[0] ?? makeBlock("", [], { open: true, tags: [] });
    const toBlocks = (tags: string) => slotBlocksOf(makeBlock("", [], { open: true, tags: parseSegs(tags) }));
    let lineDefs = card.lines;
    let blocks = a.tags != null ? slotBlocksOf({ ...cur, tags: parseSegs(String(a.tags)) }) : hit.blocks;
    const lb = { ...(hit.lineBlocks ?? {}) };
    const touched = new Set<string>([""]);
    for (const l of lines ?? []) {
      // ★그 넣을 곳의 줄이 없으면 카드에 더한다 — 줄 구성은 카드의 것이다
      let col = columnsOf({ dest: card.dest, lines: lineDefs }).find((c) => c.dest === l.dest);
      if (!col) {
        lineDefs = addLineDef({ lines: lineDefs }, l.dest);
        col = lineDefs[lineDefs.length - 1];
      }
      touched.add(col.id);
      if (col.id) lb[col.id] = toBlocks(l.tags);
      else blocks = toBlocks(l.tags);
    }
    const next = { ...hit, blocks, lineBlocks: Object.keys(lb).length ? lb : undefined };
    useWs.getState().patchSceneGroup(set.id, {
      cards: set.cards.map((k) =>
        k.id === card.id ? { ...k, lines: lineDefs, cells: k.cells.map((c) => (c.id === hit.id ? next : c)) } : k,
      ),
    } as never);
    for (const id of touched) dropUndoZone(lineZone(`scene-${hit.id}`, id));
    return {
      ok: true, scene: hit.name, did: `${o.where}의 씬 「${hit.name}」 을 고침`,
      at: { ...promptAt(set, "scene", hit.name), scene: hit.id },
      // ★되돌리기는 카드의 줄 구성까지 그때 모양으로 (`restore_prompt` 의 씬 갈래). 없던 값은 null 로 적는다 — JSON 은 undefined 를 버린다
      before: {
        sceneGroup: set.id, scene: hit.id, blocks: was, lineBlocks: hit.lineBlocks ?? null,
        cardLines: { card: card.id, lines: card.lines ?? null },
      },
      after: { sceneGroup: set.id, scene: hit.id, lines: columnsOf({ dest: card.dest, lines: lineDefs }).map((l) => l.dest) },
    };
  },
});

defineAction({
  id: "save_card",
  title: "화면의 카드를 덱에 저장합니다",
  desc: "★**화면에 있는 카드를 덱에 새로 저장한다** — 스타일 카드(styles) · 캐릭터 카드(characters) · "
    + "씬 카드(posesets). 배너를 덱에 끌어다 놓는 것과 같다 (그림·생성 옵션까지 함께). "
    + "언제나 **새로 추가**이고 화면은 안 바뀐다. ★사용자가 «저장»·«덱에 넣어» 라고 말했을 때만 쓴다 — "
    + "화면을 고치는 것이 기본이고, 저장은 사용자의 일이다.",
  args: {
    kind: { type: "string", desc: '"styles" | "characters" | "posesets"', required: true },
    source: { type: "string", desc: "무엇을 — styles 는 비움(스타일 카드는 하나) · characters 는 캐릭터 카드 id · posesets 는 씬 카드 id (`get_workspace` 의 `cards[].id`)" },
    name: { type: "string", desc: "덱에 저장될 이름 (비우면 화면의 이름)" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "ask",
  preview: (a) => `「${String(a.name ?? "").trim() || "화면의 이름"}」 으로 덱(${String(a.kind ?? "")})에 새 카드를 저장합니다.`,
  run: async (a) => {
    const kind = String(a.kind ?? "").trim();
    if (!["styles", "characters", "posesets"].includes(kind))
      return err("unknown_field", `카드 종류가 아닙니다: ${kind}`, { candidates: ["styles", "characters", "posesets"] });
    const { saveCardWithThumb } = await import("../cards/saveCard");
    const { kindColor } = await import("../cards/kindColor");
    const { pickStyleOpts } = await import("./styleOpts.ts");
    const { findChar } = await import("./promptEdit.ts");
    const name = String(a.name ?? "").trim();
    const src = String(a.source ?? "").trim();
    const p = usePrompt.getState();
    let saved: { id: string; name: string };
    if (kind === "styles") {
      if (!p.styleOn) return err("not_found", "화면에 스타일 카드가 없습니다.", { retry: "never" });
      saved = await saveCardWithThumb("styles", {
        name: name || p.style.name, color: kindColor("styles"), base: p.base, uc: p.baseUc,
        opts: pickStyleOpts(useGen.getState().params), folder: "",
      }, p.style.thumb);
    } else if (kind === "characters") {
      if (!src) return err("unknown_field", "source 에 캐릭터 카드 id 를 주세요.", { candidates: p.chars.map((c) => `${c.id}: ${c.name}`) });
      const f = findChar(src);
      if ("error" in f) return f;
      if ("none" in f) return err("not_found", `그런 캐릭터 카드가 없습니다: ${src}`, { candidates: p.chars.map((c) => `${c.id}: ${c.name}`) });
      const ch = p.chars.find((c) => c.id === f.hit.id)!;
      saved = await saveCardWithThumb("characters", {
        name: name || ch.name, color: kindColor("characters"), prompt: ch.prompt, uc: ch.uc, folder: "",
      }, ch.thumb);
    } else {
      const set = useWs.getState().activeSceneGroup();
      if (set?.kind !== "sceneGroup") return err("no_workspace", "열려 있는 씬 그룹이 없습니다.", { retry: "never" });
      const card = src ? set.cards.find((k) => k.id === src) : set.cards.length === 1 ? set.cards[0] : undefined;
      if (!card)
        return err(src ? "not_found" : "ambiguous", src ? `그런 씬 카드가 없습니다: ${src}` : "씬 카드가 여럿입니다. source 에 id 를 주세요.", {
          candidates: set.cards.map((k) => `${k.id}: ${k.name}`),
        });
      saved = await saveCardWithThumb("posesets", {
        name: name || card.name, color: kindColor("posesets"),
        dest: card.dest, lines: card.lines,
        cells: card.cells.map((c) => ({ name: c.name, blocks: c.blocks, lineBlocks: c.lineBlocks })), folder: "",
      }, null);
    }
    return {
      ok: true, id: saved.id, name: saved.name,
      did: `덱(${kind})에 「${saved.name}」 을 새로 저장함`,
      at: { kind: "card", cardKind: kind, id: saved.id },
      after: { id: saved.id, name: saved.name },
    };
  },
});

/* ── 이미지 입력 (베이스 그림 · 바이브 · 정밀 레퍼런스) ─────────────────────
   ★사용자 지시 2026-09-21: *"mcp에 베이스 이미지, 레퍼런스, 바이브 등을 직접 넣고 빼는 기능."*
   ★★그림을 가리키는 말은 **`lib/findImage` 하나**가 푼다 — 절대 경로(아무 폴더나)·`gallery:번호`·
     `gallery:경로`·`output:경로`·보관함 이름. 못 찾거나 여럿이면 거기서 오류가 난다.
   ★★**이 도구들은 안 묻는다** (`confirm: "none"`, 사용자 결정 2026-09-21) — 넣고 빼는 것 자체는
     돈이 안 나가고 되돌릴 수 있다. 실제 지출은 생성 단계가 이미 묻는다.
   ★★**지금 탭 것**이다 (2026-09-21: 이미지 입력은 탭마다 따로다, `store/tabInputs`). 앱을 다시 켜도 그 탭에 남는다. */

/** 지금 걸려 있는 것 한 눈 — 넣고 빼는 도구가 답에 함께 싣는다 (조수가 다음 수를 고를 근거) */
function imageInputs() {
  const s = useImageInput.getState();
  return {
    base: s.baseImage ? { name: s.baseName, mode: s.baseMode, strength: s.baseStrength, noise: s.baseNoise } : null,
    vibeOn: s.vibeOn,
    vibes: s.vibes.map((v, i) => ({ index: i + 1, name: v.name, on: v.on !== false,
                                    strength: v.strength, info_extracted: v.info_extracted, cached: !!v.encoded })),
    refOn: s.refOn,
    references: s.refs.map((r, i) => ({ index: i + 1, name: r.name, on: r.on !== false,
                                        mode: r.mode, strength: r.strength, fidelity: r.fidelity })),
  };
}

/** 화면과 같은 이름 (공홈 용어, 사용자 지시 2026-12-16) */
const INPUT_NAME = { vibe: "Vibe Transfer", reference: "Precise Reference" };

/** `which` 로 한 장을 집는다 — **번호(1부터)나 이름**. 못 찾거나 여럿이면 오류다 */
function pickInput(kind: "vibe" | "reference", which: string) {
  const s = useImageInput.getState();
  const list: { name: string }[] = kind === "vibe" ? s.vibes : s.refs;
  const names = list.map((x, i) => `${i + 1}: ${x.name}`);
  const want = String(which ?? "").trim();
  if (!list.length) return { at: -1, miss: err("not_found", `${INPUT_NAME[kind]} 에 걸린 그림이 없습니다.`, { retry: "never" }) };
  if (/^\d+$/.test(want)) {
    const at = Number(want) - 1;
    if (at < 0 || at >= list.length)
      return { at: -1, miss: err("not_found", `${list.length}장뿐입니다 (${want}번은 없습니다).`, { given: want, candidates: names, retry: "never" }) };
    return { at, miss: null };
  }
  const low = want.toLowerCase();
  const hit = list.map((x, i) => ({ x, i })).filter((e) => e.x.name.toLowerCase().includes(low));
  if (hit.length === 1) return { at: hit[0].i, miss: null };
  if (hit.length > 1)
    return { at: -1, miss: err("ambiguous", `「${want}」 에 여럿이 걸립니다. 번호로 집어 주세요.`, { given: want, candidates: names, retry: "never" }) };
  return { at: -1, miss: err("not_found", `그런 것이 없습니다: ${want}`, { given: want, candidates: names, retry: "never" }) };
}

defineAction({
  id: "set_base_image",
  title: "Image2Image 그림을 겁니다",
  desc: "★**Image2Image·인페인트에 쓸 그림을 건다** — «이 그림을 바탕으로»·«이어 그려» 가 이것이다. "
    + "★`image` 로 그림을 가리킨다: 절대 경로(`D:\\사진\\a.png` — **아무 폴더나 된다**) · "
    + "`gallery:1`(보관함에서 최신이 1번) · `gallery:작가/abc.png` · `output:output/탭/씬/001.png` · 보관함 파일 이름. "
    + "★건 뒤에는 **해상도가 그 그림에 맞춰진다** (공홈과 같다). "
    + "★★이것만으로는 그림이 안 나온다 — 실제 생성은 `generate` 다.",
  args: {
    image: { type: "string", desc: "어느 그림 — 절대 경로 · gallery:번호 · gallery:경로 · output:경로 · 보관함 이름", required: true },
    mode: { type: "string", desc: '"img2img"(기본) · "inpaint"(마스크는 사용자가 칠한다)' },
    strength: { type: "number", desc: "얼마나 바꾸나 0~1 (기본 0.7). 낮을수록 원본에 가깝다" },
    noise: { type: "number", desc: "노이즈 0~1 (기본 0)" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const { findImage } = await import("./findImage.ts");
    const got = await findImage(String(a.image ?? ""));
    if ("error" in got) return got;
    const { fitSizeToBase } = await import("../store/gen");
    const s = useImageInput.getState();
    s.setBase(got.data, got.name);
    const mode = String(a.mode ?? "") === "inpaint" ? "inpaint" : "img2img";
    const patch: Record<string, unknown> = { baseMode: mode };
    if (typeof a.strength === "number") patch.baseStrength = Math.min(1, Math.max(0, a.strength));
    if (typeof a.noise === "number") patch.baseNoise = Math.min(1, Math.max(0, a.noise));
    s.patchBase(patch as never);
    // ★해상도를 그림에 맞춘다 — 사람이 넣었을 때와 **같은 길**이다 (`panels/ImageActions`)
    await fitSizeToBase(got.data);
    return {
      ok: true, did: `${mode === "inpaint" ? "인페인트" : "Image2Image"} 에 「${got.name}」 을 검`,
      at: { kind: "imageInput", what: "base" }, image: got.from, inputs: imageInputs(),
      before: { what: "base", had: false },
    };
  },
});

defineAction({
  id: "clear_base_image",
  title: "Image2Image 그림을 뺍니다",
  desc: "★**Image2Image·인페인트에 걸어 둔 그림을 뺀다** — 마스크·Focused 사각형도 함께 빠진다. "
    + "«이어 그리기 그만»·«그림 빼고 처음부터» 가 이것이다.",
  args: {
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async () => {
    const s = useImageInput.getState();
    if (!s.baseImage) return { ok: true, did: "Image2Image 에 걸린 그림이 없었음", inputs: imageInputs() };
    const name = s.baseName;
    const where = s.baseMode === "inpaint" ? "인페인트" : "Image2Image";
    s.clearBase();
    return { ok: true, did: `${where} 에서 「${name}」 을 뺌`, at: { kind: "imageInput", what: "base" },
             inputs: imageInputs() };
  },
});

defineAction({
  id: "add_vibe",
  title: "Vibe Transfer 그림을 더합니다",
  desc: "★**Vibe Transfer 에 그림을 한 장 더한다** — «이 그림 분위기로»·«이 느낌 가져와» 가 이것이다. "
    + "★`image` 를 가리키는 법은 `set_base_image` 와 같다. "
    + "★★**인코딩은 Anlas 가 든다** (장당 2). 전에 구운 것이 있으면 그대로 쓴다 — 답의 `cached` 가 그것이다. "
    + "★넣으면 Vibe 묶음이 켜진다 (Precise Reference 와는 동시에 못 쓴다 — NAI 제약).",
  args: {
    image: { type: "string", desc: "어느 그림 — `set_base_image` 와 같은 꼴", required: true },
    strength: { type: "number", desc: "Reference Strength 0~1 (비우면 모델 기본값)" },
    info_extracted: { type: "number", desc: "Information Extracted 0.01~1 (비우면 모델 기본값). ★바꾸면 인코딩을 다시 굽는다(유료)" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const { findImage } = await import("./findImage.ts");
    const got = await findImage(String(a.image ?? ""));
    if ("error" in got) return got;
    const s = useImageInput.getState();
    if (s.vibes.length >= MAX_VIBES)
      return err("blocked", `바이브는 ${MAX_VIBES}장까지입니다.`, { retry: "never" });
    s.addVibe(got.data, got.name);
    const at = useImageInput.getState().vibes.length - 1;
    const patch: Record<string, unknown> = {};
    if (typeof a.strength === "number") patch.strength = Math.min(1, Math.max(0, a.strength));
    if (typeof a.info_extracted === "number") patch.info_extracted = Math.min(1, Math.max(0.01, a.info_extracted));
    if (Object.keys(patch).length) s.patchVibe(at, patch as never);
    s.setVibeOn(true);
    // ★구워 둔 인코딩이 있으면 그대로 쓴다 — 돈이 안 나간다
    await useImageInput.getState().syncVibeCache();
    return {
      ok: true, did: `Vibe Transfer 에 「${got.name}」 을 더함`, index: at + 1, image: got.from,
      at: { kind: "imageInput", what: "vibe" }, inputs: imageInputs(),
      before: { what: "vibe", added: at + 1 },
    };
  },
});

defineAction({
  id: "add_reference",
  title: "Precise Reference 그림을 더합니다",
  desc: "★**Precise Reference 에 그림을 한 장 더한다** — 인물·그림체를 그대로 옮길 때 쓴다. "
    + "★`image` 를 가리키는 법은 `set_base_image` 와 같다. "
    + "★넣으면 레퍼런스 묶음이 켜진다 (바이브와는 동시에 못 쓴다 — NAI 제약).",
  args: {
    image: { type: "string", desc: "어느 그림 — `set_base_image` 와 같은 꼴", required: true },
    mode: {
      type: "string",
      desc: '"character&style"(기본) · "character" · "style". V5 는 더 있다: "costume"(의상만) · '
        + '"character&style_anyoutfit"(의상은 따르지 않음) · "character_mainoutfit"(의상까지 따름)',
    },
    strength: { type: "number", desc: "Reference Strength (기본 1. V4.5 는 1 까지, V5 는 5 까지가 보통이다)" },
    fidelity: { type: "number", desc: "Fidelity 0~1 (기본 1). V5 는 받지 않는다" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const { findImage } = await import("./findImage.ts");
    const got = await findImage(String(a.image ?? ""));
    if ("error" in got) return got;
    const modes: RefMode[] = ["character&style", "character&style_anyoutfit", "character", "character_mainoutfit", "style", "costume"];
    const mode = modes.includes(String(a.mode ?? "") as RefMode) ? (String(a.mode) as RefMode) : "character&style";
    const s = useImageInput.getState();
    s.addRefOn({
      image: got.data,
      name: got.name,
      mode,
      strength: typeof a.strength === "number" ? a.strength : 1,
      fidelity: typeof a.fidelity === "number" ? Math.min(1, Math.max(0, a.fidelity)) : 1,
    });
    const at = useImageInput.getState().refs.length;
    return {
      ok: true, did: `Precise Reference 에 「${got.name}」 을 더함 (${mode})`, index: at, image: got.from,
      at: { kind: "imageInput", what: "reference" }, inputs: imageInputs(),
      before: { what: "reference", added: at },
    };
  },
});

defineAction({
  id: "remove_image_input",
  title: "Vibe Transfer·Precise Reference 그림을 뺍니다",
  desc: "★**걸어 둔 바이브나 정밀 레퍼런스를 한 장 뺀다.** Image2Image 그림은 `clear_base_image` 다. "
    + "★`which` 는 **번호(1부터)나 이름**이다 — 무엇이 걸려 있는지는 `list_image_inputs` 로 본다.",
  args: {
    kind: { type: "string", desc: '"vibe" · "reference"', required: true },
    which: { type: "string", desc: "몇 번째(1부터) 또는 이름", required: true },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const kind = String(a.kind ?? "") === "reference" ? "reference" : "vibe";
    const p = pickInput(kind, String(a.which ?? ""));
    if (p.miss) return p.miss;
    const s = useImageInput.getState();
    const name = kind === "vibe" ? s.vibes[p.at].name : s.refs[p.at].name;
    if (kind === "vibe") s.removeVibe(p.at);
    else s.removeRef(p.at);
    return {
      ok: true, did: `${INPUT_NAME[kind]} 에서 「${name}」 을 뺌`,
      at: { kind: "imageInput", what: kind }, inputs: imageInputs(),
    };
  },
});

defineAction({
  id: "toggle_image_input",
  title: "Vibe Transfer·Precise Reference 그림을 켜고 끕니다",
  desc: "★**걸어 둔 채로 이 한 장만 켜고 끈다** (사용자 지시 2026-09-21: 프롬프트 블록처럼). "
    + "빼지 않고 잠시 빼 보고 싶을 때 쓴다 — 꺼 두면 생성에 안 실리고 요금에서도 빠진다. "
    + "★묶음 전체를 끄는 것이 아니다. `which` 는 번호(1부터)나 이름이다.",
  args: {
    kind: { type: "string", desc: '"vibe" · "reference"', required: true },
    which: { type: "string", desc: "몇 번째(1부터) 또는 이름", required: true },
    on: { type: "boolean", desc: "켤까(true) 끌까(false). 비우면 뒤집는다" },
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async (a) => {
    const kind = String(a.kind ?? "") === "reference" ? "reference" : "vibe";
    const p = pickInput(kind, String(a.which ?? ""));
    if (p.miss) return p.miss;
    const s = useImageInput.getState();
    const item = kind === "vibe" ? s.vibes[p.at] : s.refs[p.at];
    const next = typeof a.on === "boolean" ? a.on : item.on === false;
    if (kind === "vibe") s.patchVibe(p.at, { on: next });
    else s.patchRef(p.at, { on: next });
    return {
      ok: true, did: `${INPUT_NAME[kind]} 「${item.name}」 을 ${next ? "켬" : "끔"}`,
      at: { kind: "imageInput", what: kind }, inputs: imageInputs(),
      before: { what: kind, index: p.at + 1, on: item.on !== false },
    };
  },
});

defineAction({
  id: "list_image_inputs",
  title: "걸려 있는 그림 입력을 봅니다",
  desc: "★**지금 탭에 걸려 있는 Image2Image 그림·Vibe Transfer·Precise Reference**를 목록으로 준다. "
    + "빼거나 켜고 끄기 전에 이것으로 번호를 확인한다. "
    + "★이미지 입력은 **탭마다 따로**다 — 여기 나오는 것은 지금 보고 있는 탭 것이다.",
  args: {
    workspace: { type: "string", desc: "어느 워크스페이스 — 비우면 지금 열린 것. 바깥(MCP)에서 다른 것을 주면 화면은 그대로 두고 거기서 한다 (앱 안 조수는 거절된다)" },
  },
  confirm: "none",
  run: async () => {
    const v = imageInputs();
    const n = (v.base ? 1 : 0) + v.vibes.length + v.references.length;
    return { ok: true, did: n ? `걸려 있는 그림 입력 ${n}개` : "걸려 있는 그림 입력이 없음", inputs: v };
  },
});

/* ── 만화 캔버스 (AI 콘티, 설계 `docs/comic-editor-design.md` 10번) ──────────────────
   ★실행은 `editor/comicAgent` 가 한다.
   ★공통의 화풍 · 외형은 **고치는 액션이 없다** (설계 10-3). 배경만 더할 수 있다.
   ★되돌리기는 이미지 편집의 Ctrl+Z 다 — 조수의 `undo_change` 로는 못 돌린다 (그렇게 적어 돌려준다). */

defineAction({
  id: "read_comic",
  gate: "comic",
  title: "만화 캔버스를 읽습니다",
  desc: "★**이미지 편집의 만화 캔버스**를 읽는다 — 공통(화풍 · 캐릭터 외형 · 배경), 페이지마다 컷(상자 · 장면 요약 · 배경 · 컷 태그 · 캐릭터 칸 · 든 그림 수)과 말풍선. "
    + "★결과의 `guide` 가 만화 콘티를 짜는 규칙이다 — add_comic_page 전에 반드시 읽고 따른다. "
    + "AI 콘티가 도는 중이면 그 캔버스, 아니면 지금 보고 있는 만화 캔버스를 읽는다.",
  args: {},
  confirm: "none",
  run: async () => readComic(),
});

defineAction({
  id: "add_comic_page",
  gate: "comic",
  title: "만화 페이지를 깝니다",
  desc: "★**만화 캔버스의 마지막 페이지 뒤에 페이지 한 장을 깐다** (마지막 페이지가 비어 있으면 거기에). 컷 나누기 · 장면 요약 · 배경 · 컷 태그 · 캐릭터 칸 · 말풍선을 한 번에. "
    + "cuts 는 읽는 차례대로 `{box:[x,y,w,h], summary, background, tags, cast:[{who, tags, x, y}]}` — box 는 페이지 기본 틀 안의 비율, "
    + "who 는 read_comic 의 캐릭터 이름 · \"narration\" · \"bubble\", tags 는 그 컷에서만 붙는 태그(외형은 넣지 않는다), x·y 는 컷 안 비율. "
    + "bubbles 는 `{cut(1부터), kind: speech|thought|shout|whisper|narration, text, x, y, tail:{x,y}}` (편집기가 얹는 말풍선). "
    + "layout 을 주면 box 대신 템플릿 배치를 쓴다. 공통에 없는 배경은 new_backgrounds `[{name, tags}]` 로 함께 더한다. "
    + "★먼저 read_comic 의 guide 를 따른다. 그림은 만들지 않는다 (생성은 사용자가 한다).",
  args: {
    cuts: { type: "array", items: { type: "object" }, desc: "컷 — 읽는 차례대로 {box, summary, background, tags, cast}", required: true },
    bubbles: { type: "array", items: { type: "object" }, desc: "말풍선 — {cut, kind, text, x, y, tail}. 대사를 편집기 말풍선으로 넣을 때만" },
    layout: { type: "string", desc: "템플릿 배치 이름 (single · two-rows · three-rows · four-grid · four-rows · hero-top · hero-bottom · six-grid · two-cols · tall-left · tall-right). 주면 box 대신 이 배치" },
    new_backgrounds: { type: "array", items: { type: "object" }, desc: "공통에 더할 배경 — {name, tags}" },
  },
  confirm: "none",
  run: async (a) => addComicPage(a),
});

defineAction({
  id: "edit_comic_cut",
  gate: "comic",
  title: "만화 컷을 고칩니다",
  desc: "★**만화 캔버스의 컷 하나를 고친다** — 장면 요약 · 배경 · 컷 태그 · 캐릭터 칸 (주는 것만 바뀐다). page · cut 은 1부터 (컷은 그 페이지의 읽는 차례). "
    + "cast 를 주면 그 컷의 캐릭터 칸을 통째로 갈아 끼운다 ({who, tags, x, y}). 화풍과 캐릭터 외형은 고치지 않는다.",
  args: {
    page: { type: "number", desc: "페이지 번호 (1부터)", required: true },
    cut: { type: "number", desc: "컷 번호 (그 페이지의 읽는 차례, 1부터)", required: true },
    summary: { type: "string", desc: "장면 요약 (한국어 한 문장)" },
    background: { type: "string", desc: "공통의 배경 이름 · 빈 값이면 배경 없음" },
    tags: { type: "string", desc: "컷 태그 — 구도 · 소품 · 날씨 (쉼표로)" },
    cast: { type: "array", items: { type: "object" }, desc: "캐릭터 칸 전부 — {who, tags, x, y}" },
  },
  confirm: "none",
  run: async (a) => editComicCut(a),
});

defineAction({
  id: "add_comic_background",
  gate: "comic",
  title: "만화 배경을 더합니다",
  desc: "★**만화 캔버스의 공통에 배경 하나를 더한다** — 이야기에 필요한 장소가 공통에 없을 때만. name 은 한국어 이름, tags 는 장소 · 시간 · 조명 · 날씨 태그. "
    + "이미 있는 이름이면 거절한다 (그 이름을 그대로 쓴다).",
  args: {
    name: { type: "string", desc: "배경 이름 (한국어)", required: true },
    tags: { type: "string", desc: "장소 · 시간 · 조명 · 날씨 태그 (쉼표로)", required: true },
  },
  confirm: "none",
  run: async (a) => addComicBackground(a),
});
