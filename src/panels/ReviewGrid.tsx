import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t as tr, useI18n } from "../i18n";
import { Icon } from "../components/Icon";
import { DropLine } from "../components/DropLine";
import { useRename } from "../components/useRename";
import { DragGhost } from "../cards/DragGhost";
import { useDragSource, useDropZone } from "../cards/dragStore";
import { DropVeil } from "../cards/DropVeil";
import { applyCard } from "../lib/applyCard";
import { BANNER_BG, bannerEmptyFill } from "../cards/banner";
import { kindColor } from "../cards/kindColor";
import { TYPE } from "../styles/type";
import { useGen } from "../store/gen";
import { usePrompt } from "../store/prompt";
import { runningPendingId, stepKey, useQueue, type Pending } from "../store/queue";
import { LINE_H, isGenerateKey, useUi } from "../store/ui";
import { droppedOf, usePreviews, withPreviews, isPreviewFile } from "../store/previews";
import { useReview } from "../store/review";
import { useSceneFocus } from "../store/sceneFocus";
import { ask } from "../store/ask";
import { toast, useToast } from "../store/toast";
import { allCells, takesOfScene, useWs, type Judge, type Rec, type SceneCard, type Slot } from "../store/workspace";
import { observeSize, onEveryWindow, queryAnyWindow, useWin } from "../lib/floatWin";
import { useLaneReorder, type LaneDrop } from "../lib/useReorder";
import { columnsOf } from "../lib/sceneLines";
import { removeTakes, saveTake } from "../lib/sceneTakes";
import { clearUndo, undoLast } from "../lib/undo";
import { wheelIsOver } from "../lib/wheelAt";
import { applySeed } from "../lib/applySeed";
import { allPassed, allRedo, cardWOfCols, defaultShown, foldedOf, foldToggled, oldestFirst, passAll, passTake, redoAll, redoScene, REVIEW_CARD_MIN, REVIEW_GAP, reviewCols, stateOf, tabPassed, tabTally, useReviewOn, type BulkScene, type SceneState } from "../lib/review";
import { DestName, SceneCells } from "./SceneCells";
import { CardBannerButtons, iconBtn, SceneButtons } from "./SceneButtons";
import { sceneCardSave, takeSrc } from "./SceneLane";

/** ★★생성 화면의 **검수** — 씬 하나를 카드 한 장으로 보며 그림에 통과, 씬에 다시를 준다 (사용자 결정 2026-12-14,
 *  시안 `docs/review-mode-mockup.html`). 규칙은 `lib/review`, 보기 상태는 `store/review` 다.
 *
 *  ★씬 영역과 큰 그림 자리를 **통째로 바꾼다** (`Canvas` 의 `SceneStage`). 프롬프트 패널 · 생성 버튼 · 카드덱은 그대로다.
 *  ★고른 씬 · 라이트박스에 띄운 그림은 `sceneFocus` 다 — 일반으로 돌아가도 같은 씬을 보고 있다.
 *  ★카드에는 그림이 **한 장만** 보인다. 그림 위에서 휠을 돌리면 그 씬의 다른 그림으로 바뀐다 (사용자 지시 2026-12-14). */

/** `waits` 는 그 씬에 넣은 생성 중 · 대기 칸이다 (`store/queue` 의 `pending`, 넣은 차례) */
type Item = { card: SceneCard; cell: Slot; recs: Rec[]; files: string[]; waits: Pending[]; no: number; index: number };
type Sec = { card: SceneCard; items: Item[] };
type JudgeOf = (f: string) => Judge | undefined;
type LbProps = { dims: { w: number; h: number } | null; onRemove: () => void };

/** 카드 · 라이트박스 그림 판의 비율 — 생성 해상도를 따른다 (그림은 잘리지 않게 담는다) */
const ratioOf = (r: number) => Math.min(16 / 9, Math.max(9 / 16, r || 1));
const pad3 = (n: number) => String(n).padStart(3, "0");
/** 그림 위 검은 바탕(장수 표시 · 휴지통)의 글자색. 바탕이 테마와 상관없이 검어서 글자도 고정이다 */
const ON_IMG = "#ececf1";
const ON_IMG_SOFT = "rgba(236, 236, 241, 0.72)";

/** 만드는 중인 칸을 카드에 띄울 때 `shown` 에 담는 열쇠 — 그림 경로와 섞이지 않게 앞에 붙인다 */
const WAIT = "wait:";
type View = { file: string; wait?: undefined } | { file?: undefined; wait: Pending };
/** ★★카드에 보일 것 — 그림 한 장, 또는 그 씬의 생성 중 · 대기 칸 (일반 모드의 대기 칸과 같은 것).
 *  고른 것이 아직 있으면 그것. 없으면 대기 칸이 있고 **볼 그림이 없을 때**(빈 씬 · 전부 판정한 씬) 대기 칸(지금 그리는 칸이 먼저),
 *  아니면 `defaultShown`. 그래서 새 그림이 들어오면 바로 그 그림이 보이고, 남은 대기 칸은 여러 장 표시의 점으로 남는다.
 *  ★생성을 넣으면 그 씬들의 고른 것을 잊으므로(`useReview.forget`) 다시 · 빈 씬의 카드는 곧바로 대기 칸을 보인다 */
const viewOf = (it: Item, shown: Record<string, string>, judgeOf: JudgeOf, runId: string | null): View | null => {
  const s = shown[it.cell.id];
  if (s && it.files.includes(s)) return { file: s };
  const w = s?.startsWith(WAIT) ? it.waits.find((x) => WAIT + x.id === s) : undefined;
  if (w) return { wait: w };
  const d = defaultShown(it.files, judgeOf);
  if (it.waits.length && (!d || stateOf(it.cell, it.files, judgeOf) !== "un")) return { wait: it.waits.find((x) => x.id === runId) ?? it.waits[0] };
  return d ? { file: d } : null;
};
/** 카드에 보이는 그림 — 대기 칸을 보이고 있으면 `null` (판정 · 크게 보기 · 지우기는 그림에만 걸린다) */
const shownOf = (it: Item, shown: Record<string, string>, judgeOf: JudgeOf, runId: string | null): string | null =>
  viewOf(it, shown, judgeOf, runId)?.file ?? null;

/** ★같은 안내는 겹쳐 쌓지 않는다 — 끝에서 미판정 찾기를 거듭 눌러도 토스트가 하나다 (사용자 지시 2026-12-14) */
let lastNote: { text: string; id: number } | null = null;
function note(text: string) {
  if (lastNote?.text === text) useToast.getState().drop(lastNote.id);
  lastNote = { text, id: toast(text, "ok", undefined, 2400) };
}

/** 미판정 찾기의 강조 — ★번지지 않는 테두리와 옅은 덮개가 **한 번** 켜졌다 사라진다 (`globals.css` 의 `review-hit`) */
const flashTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
function flash(el: HTMLElement) {
  el.removeAttribute("data-review-ping");
  void el.offsetWidth;
  el.setAttribute("data-review-ping", "");
  const prev = flashTimers.get(el);
  if (prev) clearTimeout(prev);
  flashTimers.set(el, setTimeout(() => el.removeAttribute("data-review-ping"), 1250));
}

/** ★찾아간 카드를 가운데로 **빠르게 굴려 온다** — 즉시 옮기지 않는다 (사용자 지시 2026-12-14). 다 오면 `done` */
const glides = new WeakMap<HTMLElement, number>();
function glideTo(box: HTMLElement, el: HTMLElement, done: () => void) {
  const win = box.ownerDocument.defaultView ?? window;
  const r = el.getBoundingClientRect();
  const bb = box.getBoundingClientRect();
  const to = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, box.scrollTop + (r.top - bb.top) - (bb.height - r.height) / 2));
  const from = box.scrollTop;
  const dist = to - from;
  const prev = glides.get(box);
  if (prev) win.cancelAnimationFrame(prev);
  if (Math.abs(dist) < 2) return done();
  const dur = Math.min(320, 140 + Math.abs(dist) * 0.08);
  const t0 = win.performance.now();
  const step = (now: number) => {
    const k = Math.min(1, (now - t0) / dur);
    box.scrollTop = from + dist * (1 - Math.pow(1 - k, 3));
    if (k < 1) glides.set(box, win.requestAnimationFrame(step));
    else {
      glides.delete(box);
      done();
    }
  };
  glides.set(box, win.requestAnimationFrame(step));
}

/** 「일반 | 검수」 전환 — 큰 그림 자리의 왼쪽 위(`overlay`)와 검수의 필터 줄 맨 앞에 선다 */
export function ReviewSwitch({ overlay }: { overlay?: boolean }) {
  const t = useI18n((s) => s.t);
  const on = useWs((s) => !!s.spec?.review);
  const seg = (v: boolean, label: string) => (
    <button
      data-review-switch={v ? "review" : "normal"}
      data-on={on === v ? "" : undefined}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        if (on !== v) useWs.getState().setReview(v);
      }}
      style={{
        padding: "4px 11px",
        fontSize: "var(--text-xs)",
        whiteSpace: "nowrap",
        color: on === v ? "var(--accent-ink)" : "var(--ink-soft)",
        background: on === v ? "var(--accent-bg)" : "transparent",
        fontWeight: on === v ? "var(--w-semi)" : "var(--w-normal)",
      }}
    >
      {label}
    </button>
  );
  return (
    <div
      data-review-switcher
      style={{
        display: "flex",
        flex: "none",
        border: "1px solid var(--line)",
        borderRadius: 7,
        overflow: "hidden",
        background: "var(--panel)",
        ...(overlay ? { position: "absolute" as const, left: 10, top: 8, zIndex: 3 } : null),
      }}
    >
      {seg(false, t("review.normal"))}
      {seg(true, t("review.review"))}
    </div>
  );
}

/** 위 줄 탭 이름 옆의 통과 수 — 검수일 때만. 씬이 다 통과면 「전체 통과」 */
export function TabTally({ tabId }: { tabId: string }) {
  const t = useI18n((s) => s.t);
  const on = useReviewOn();
  const records = useWs((s) => s.records);
  const ws = useWs((s) => s.current);
  useWs((s) => s.spec);
  const previews = usePreviews((s) => s.items);
  if (!on) return null;
  const { ok, n } = tabTally(tabId, withPreviews(records, ws, previews));
  if (!n) return null;
  return (
    <small
      data-review-tally={ok === n ? "all" : ""}
      style={{ flexShrink: 0, fontSize: "var(--text-2xs)", fontWeight: "var(--w-normal)", color: ok === n ? "var(--ok)" : "var(--ink-faint)" }}
    >
      {ok === n ? t("review.allPicked") : `${ok}/${n}`}
    </small>
  );
}

/** 검수 화면 — 필터 줄 + 씬 카드마다 배너와 카드 격자 + 라이트박스.
 *  `actions` 는 라이트박스의 그림 아래 버튼 줄이다 (큰 그림 아래 줄과 같은 것, `Canvas` 의 `SceneActions`). */
export function ReviewGrid({ actions }: { actions: (lb: LbProps) => React.ReactNode }) {
  const t = useI18n((s) => s.t);
  const win = useWin();
  const ws = useWs((s) => s.current);
  const spec = useWs((s) => s.spec);
  const records = useWs((s) => s.records);
  const previews = usePreviews((s) => s.items);
  const base = useGen((g) => g.base);
  const ratio = ratioOf(useGen((g) => g.params.width / g.params.height));
  const charsAll = usePrompt((s) => s.chars);
  const chars = useMemo(() => charsAll.filter((c) => c.on), [charsAll]);
  const shown = useReview((s) => s.shown);
  const lb = useReview((s) => s.lb);
  const editing = useReview((s) => s.editing);
  const editH = useReview((s) => s.editH);
  const typing = useReview((s) => s.typing);
  const more = useReview((s) => s.more);
  const filter = useReview((s) => s.filter);
  const ping = useReview((s) => s.ping);
  const focusCell = useSceneFocus((s) => s.cell);
  const focusFile = useSceneFocus((s) => s.file);
  const judgeOf = useWs.getState().judgeOf;
  const pending = useQueue((q) => q.pending);
  /** 지금 그리고 있는 대기 칸 — ★규칙은 `store/queue.runningPendingId` 하나다 (씬 · 큰 그림과 같은 답). 구독해서 읽는다 */
  const runId = useQueue(() => runningPendingId(spec?.activeSceneGroup));

  const group = spec?.sceneGroups.find((x) => x.id === spec.activeSceneGroup);
  const g = group?.kind === "sceneGroup" ? group : null;
  const all = useMemo(() => withPreviews(records, ws, previews), [records, ws, previews]);
  /** 씬 카드 → 씬마다 그림(오래된 것이 앞). 번호는 탭 안에서 차례대로 (`SceneLane` 과 같다).
   *  ★대기 칸은 **이 워크스페이스에 넣은 것만** (`Pending.workspace` 의 ★주) */
  const secs: Sec[] = useMemo(() => {
    if (!g) return [];
    const cells = allCells(g);
    const mine = pending.filter((q) => q.groupId === g.id && q.workspace === ws);
    let no = 0;
    return g.cards.map((card) => ({
      card,
      items: card.cells.map((cell, index) => {
        const recs = [...takesOfScene(all, g, cells, cell)].sort(oldestFirst);
        const waits = mine.filter((q) => q.cellId === cell.id);
        return { card, cell, recs, files: recs.map((r) => r.file), waits, no: ++no, index };
      }),
    }));
  }, [g, all, pending, ws]);
  const items = useMemo(() => secs.flatMap((s) => s.items), [secs]);
  const st = (it: Item): SceneState => stateOf(it.cell, it.files, judgeOf);
  const shownFile = (it: Item) => shownOf(it, shown, judgeOf, runId);
  /** 씬 카드 필터 — 그 카드가 없어졌으면 전체 */
  const fcard = filter && g && filter.group === g.id && g.cards.some((k) => k.id === filter.card) ? filter.card : null;
  const vsecs = fcard ? secs.filter((s) => s.card.id === fcard) : secs;
  /** ★★통과 접기 — 통과한 씬은 머리줄만 남기고 접는다. 다시 뽑을 씬만 보려고 (사용자 지시 2026-12-18: 격자에서 빼지 말고 접은 것처럼).
   *  ★씬마다 손으로도 접고 편다 (`Slot.fold`, 그 씬의 접기 버튼). 판정은 `foldedOf` 하나다 (`Tile` 의 `collapsed`) */
  const foldOk = useUi((u) => u.reviewFoldOk);
  const hideOk = (it: Item) => it.cell.id !== focusCell && it.cell.id !== editing && foldedOf(it.cell, st(it), foldOk, false);
  /** 방향키 · 라이트박스가 넘기는 씬 — 보이는 씬 카드 중 접지 않은 것 (접힌 씬은 건너뛴다. 고른 씬은 접혀 있어도 자기 자리다) */
  const nav = vsecs.filter((s) => !s.card.folded).flatMap((s) => s.items.filter((it) => !hideOk(it)));
  const lbList = nav.flatMap((it) => it.files.map((f) => ({ it, f })));
  const unCount = items.filter((it) => st(it) === "un").length;
  const selIt = items.find((it) => it.cell.id === focusCell);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const lbWrapRef = useRef<HTMLDivElement>(null);
  const lastScroll = useRef(0);
  /** 격자의 안쪽 폭과 보이는 높이 — 카드 크기(열 수)와 그림 높이의 상한이 여기서 나온다 */
  const [area, setArea] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const m = () => setArea({ w: el.clientWidth - 24, h: el.clientHeight });
    m();
    const ro = observeSize(el, m);
    return () => ro.disconnect();
  }, []);
  /** ★★카드 크기 — 열 하나씩 바꾼다 (사용자 지시 2026-12-15). 카드가 남는 폭을 나눠 가져서, 폭을 조금씩 바꾸면 화면이 안 바뀌는 구간이 생긴다.
   *  ★그림은 씬 이름 줄과 통과/다시 버튼이 함께 보이는 높이까지만 커진다(`maxImgH`). 그보다 열을 줄여도 그림이 안 커지므로 거기서 멈춘다 */
  const cardW = useUi((u) => u.reviewCardW);
  const maxImgH = Math.max(320, area.h - 110);
  const cols = reviewCols(area.w, cardW);
  const maxCols = reviewCols(area.w, REVIEW_CARD_MIN);
  const minCols = Math.min(maxCols, reviewCols(area.w, maxImgH * ratio + 20));
  const canSize = (d: 1 | -1) => area.w > 0 && (d > 0 ? cols > minCols : cols < maxCols);
  /** 크기를 바꿔도 보던 카드가 제자리에 있게 — 바꾸기 전 그 카드의 가운데 높이를 적어 두고, 그려진 뒤에 맞춘다 */
  const keep = useRef<{ cell: string; y: number } | null>(null);
  const midOf = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return (r.top + r.bottom) / 2;
  };
  /** `at` 은 커서 아래의 카드다 (Ctrl+휠). 없으면 고른 씬이 보일 때 그 씬, 아니면 화면 가운데에 가장 가까운 카드 */
  const resize = (d: 1 | -1, at?: HTMLElement | null) => {
    const box = scrollRef.current;
    if (!box || !canSize(d)) return;
    const b = box.getBoundingClientRect();
    const seen = [...box.querySelectorAll<HTMLElement>("[data-review-card]")].filter((x) => {
      const r = x.getBoundingClientRect();
      return r.bottom > b.top && r.top < b.bottom;
    });
    const mid = (b.top + b.bottom) / 2;
    const el = at ?? seen.find((x) => x.dataset.reviewCard === focusCell) ?? seen.sort((x, y) => Math.abs(midOf(x) - mid) - Math.abs(midOf(y) - mid))[0];
    keep.current = el ? { cell: el.dataset.reviewCard!, y: midOf(el) } : null;
    useUi.getState().setReviewCardW(cardWOfCols(area.w, cols - d));
  };
  useLayoutEffect(() => {
    const k = keep.current;
    keep.current = null;
    const el = k && scrollRef.current?.querySelector<HTMLElement>(`[data-review-card="${CSS.escape(k.cell)}"]`);
    if (k && el) scrollRef.current!.scrollTop += midOf(el) - k.y;
  }, [cardW]);
  /** 방향키로 옮긴 씬 — 그려진 뒤에 보이게 굴린다 */
  const scrollReq = useRef<string | null>(null);

  const select = (it: Item, file?: string | null) => useSceneFocus.getState().focus(it.cell.id, file === undefined ? shownFile(it) : file);
  const show = (it: Item, file: string) => {
    useReview.getState().setShown(it.cell.id, file);
    useSceneFocus.getState().focus(it.cell.id, file);
  };
  /** ★★통과는 그 그림에, 다시는 씬에 준다 (`lib/review` 의 `passTake` · `redoScene`). 보던 그림이 그대로 보이고 그 씬이 골라진다 */
  const doPass = (it: Item, file: string) => {
    if (!g) return;
    passTake(g.id, it.cell, it.files, file);
    show(it, file);
  };
  const doRedo = (it: Item, file = shownFile(it)) => {
    if (!g || !it.files.length) return;
    redoScene(g.id, it.cell, it.files);
    if (file) show(it, file);
    else select(it, null);
  };
  const patchCell = (it: Item, patch: Partial<Slot>) => {
    if (!g) return;
    useWs.getState().setCard(g.id, it.card.id, { cells: it.card.cells.map((x) => (x.id === it.cell.id ? { ...x, ...patch } : x)) });
  };
  /** 카드의 여러 장 표시 위의 휠 — 그 씬의 그림을 돌아가며 바꾼다 (끝에서 처음으로). 대기 칸은 그림 뒤에 선다 (새 그림이 거기 쌓인다) */
  const cycle = (it: Item, d: 1 | -1) => {
    const keys = [...it.files, ...it.waits.map((w) => WAIT + w.id)];
    const v = viewOf(it, shown, judgeOf, runId);
    const k = Math.max(0, keys.indexOf(v?.file ?? (v?.wait ? WAIT + v.wait.id : "")));
    const next = keys[(k + d + keys.length) % keys.length];
    if (it.files.includes(next)) return show(it, next);
    useReview.getState().setShown(it.cell.id, next);
    useSceneFocus.getState().focus(it.cell.id, null);
  };
  /** 그림 한 장 지우기 — 휴지통으로 가고 `Ctrl+Z` 로 돌아온다 (`removeTakes`). 카드에는 옆 그림이 보인다 */
  const removeImg = (it: Item, file: string) => {
    const k = it.files.indexOf(file);
    const next = it.files[k + 1] ?? it.files[k - 1] ?? null;
    const f = useSceneFocus.getState();
    f.setPicked([]);
    f.focus(it.cell.id, file);
    // ★되돌리면 카드도 지운 그림을 다시 보인다 (`removeTakes` 의 ★★주)
    removeTakes({ onUndo: (back) => useReview.getState().setShown(it.cell.id, back) });
    useSceneFocus.getState().focus(it.cell.id, next);
    useReview.getState().setShown(it.cell.id, next);
  };
  /** 방향키 ← → — 보이는 씬 사이를 옮긴다 (끝에서 멈춘다) */
  const move = (d: 1 | -1): boolean => {
    if (!nav.length) return false;
    const p = nav.findIndex((it) => it.cell.id === focusCell);
    const q = p < 0 ? 0 : Math.max(0, Math.min(nav.length - 1, p + d));
    scrollReq.current = nav[q].cell.id;
    select(nav[q]);
    return true;
  };
  /** 라이트박스에서 넘기기 — 보이는 씬의 그림을 씬 차례대로, 끝에서 멈춘다. 넘겨 본 그림이 카드에도 남는다 */
  const step = (d: 1 | -1) => {
    const p = lbList.findIndex((x) => x.it.cell.id === focusCell && x.f === focusFile);
    if (p < 0) return;
    const q = Math.max(0, Math.min(lbList.length - 1, p + d));
    if (q !== p) show(lbList[q].it, lbList[q].f);
  };
  const openLb = (it: Item, file: string) => {
    show(it, file);
    useReview.getState().setLb(true);
  };
  const lbRemove = () => {
    if (!focusFile || !focusCell) return;
    const p = lbList.findIndex((x) => x.f === focusFile);
    const next = lbList[p + 1] ?? lbList[p - 1];
    const cell = focusCell;
    useSceneFocus.getState().setPicked([]);
    // ★되돌리면 라이트박스와 카드가 지운 그림을 다시 보인다 (`removeTakes` 의 ★★주)
    removeTakes({ onUndo: (back) => useReview.getState().setShown(cell, back) });
    if (next) show(next.it, next.f);
    else useReview.getState().setLb(false);
  };
  /** ★★미판정 찾기 — 돌아 나가지 않는다. 위로는 맨 위까지, 아래로는 맨 아래까지만 찾는다 (사용자 지시 2026-12-14).
   *  못 찾으면 버튼을 끄지 않고 지금 씬을 다시 강조하며 토스트로 알린다. 접은 씬 카드 안이면 펴고, 필터에 가려 있으면 필터를 푼다 */
  const jump = (d: 1 | -1) => {
    if (!g) return;
    const idx = items.findIndex((it) => it.cell.id === focusCell);
    const from = idx < 0 ? (d > 0 ? -1 : items.length) : idx;
    let found = -1;
    for (let i = from + d; i >= 0 && i < items.length; i += d)
      if (st(items[i]) === "un") {
        found = i;
        break;
      }
    if (found < 0) {
      note(!unCount ? t("review.noneAny") : d < 0 ? t("review.noneUp") : t("review.noneDown"));
      useReview.getState().bump();
      return;
    }
    const it = items[found];
    if (it.card.folded) useWs.getState().setCard(g.id, it.card.id, { folded: false });
    if (fcard && fcard !== it.card.id) useReview.getState().setFilter(null);
    select(it);
    useReview.getState().bump();
  };
  const addScene = (card: SceneCard, h: number) => {
    if (!g) return;
    const before = new Set(allCells(g).map((c) => c.id));
    useWs.getState().addSlot(g.id, { cardId: card.id });
    const g2 = useWs.getState().activeSceneGroup();
    const nu = g2?.kind === "sceneGroup" ? allCells(g2).find((c) => !before.has(c.id)) : undefined;
    if (!nu) return;
    useSceneFocus.getState().focus(nu.id, null);
    useReview.getState().edit(nu.id, h, true);
  };

  /** 키 · 휠 처리가 보는 지금 값 — 매달린 listener 는 한 번뿐이라 여기서 꺼내 쓴다 */
  const live = useRef({ lb, items, nav, selIt, focusFile, step, move, jump, cycle, doPass, doRedo, openLb, shownFile, lbRemove, resize });
  live.current = { lb, items, nav, selIt, focusFile, step, move, jump, cycle, doPass, doRedo, openLb, shownFile, lbRemove, resize };

  /* ★★탭을 옮기면 그 탭 몫으로 담고 돌아오면 되살린다 — 씬(`SceneLane`)과 같은 규칙이다. 검수에서는 씬이 안 떠 있어
       여기서 한다. ★처음 뜰 때는 놓지 않는다 (일반과 검수를 오가도 고른 씬이 남는다) */
  const focusKey = g ? `${ws}/${g.id}` : undefined;
  const lastKey = useRef(focusKey);
  useEffect(() => {
    if (lastKey.current === focusKey) return;
    const prev = lastKey.current;
    lastKey.current = focusKey;
    useSceneFocus.getState().switchTab(prev, focusKey);
    clearUndo();
    useReview.getState().edit(null);
    useReview.getState().setLb(false);
  }, [focusKey]);
  useEffect(() => {
    // ★여러 장 고르기는 씬의 것이다 — 남아 있으면 라이트박스의 삭제가 고른 것 전부를 지운다
    useSceneFocus.getState().setPicked([]);
    return () => {
      useReview.getState().setLb(false);
      useReview.getState().edit(null);
    };
  }, []);

  // 라이트박스에 띄운 그림이 없어졌으면 그 씬의 보이는 그림으로, 씬에 그림이 없으면 닫는다
  const lbIt = lb ? selIt : undefined;
  useEffect(() => {
    if (!lb) return;
    if (!lbIt || !lbIt.files.length) {
      useReview.getState().setLb(false);
      return;
    }
    // ★카드가 대기 칸을 보이고 있어도 라이트박스는 그림을 띄운다
    if (!focusFile || !lbIt.files.includes(focusFile))
      useSceneFocus.getState().focus(lbIt.cell.id, shownOf(lbIt, useReview.getState().shown, judgeOf, runId) ?? defaultShown(lbIt.files, judgeOf));
  }, [lb, lbIt, focusFile, judgeOf, runId]);

  // 방향키로 옮긴 씬을 보이게
  useLayoutEffect(() => {
    if (!scrollReq.current || scrollReq.current !== focusCell) return;
    scrollReq.current = null;
    scrollRef.current?.querySelector(`[data-review-card="${CSS.escape(focusCell)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [focusCell]);

  // 미판정 찾기의 강조 — 라이트박스면 큰 그림, 아니면 그 카드를 가운데로 굴려 온 뒤.
  // ★뜰 때 남아 있던 값으로는 안 한다 (일반에서 돌아올 때 번쩍이면 안 된다)
  const pingSeen = useRef(ping);
  useLayoutEffect(() => {
    if (ping === pingSeen.current) return;
    pingSeen.current = ping;
    if (useReview.getState().lb) {
      if (lbWrapRef.current) flash(lbWrapRef.current);
      return;
    }
    const box = scrollRef.current;
    const cell = useSceneFocus.getState().cell;
    const el = cell ? box?.querySelector<HTMLElement>(`[data-review-card="${CSS.escape(cell)}"]`) : null;
    if (box && el) glideTo(box, el, () => flash(el));
  }, [ping]);

  /* 키 — 1 통과 · 2 다시 · ← → 씬(라이트박스면 그림) · Enter 크게 보기 · Esc 닫기 · Del 라이트박스의 그림 지우기 · Ctrl+Z 되돌리기.
     ★씬이 안 떠 있으므로 `Ctrl+Z` 의 임자는 여기다 (`SceneLane` 의 ★★주: 두 곳에서 매달면 두 걸음이 되돌아간다) */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isGenerateKey(e)) return;
      const el = e.target as HTMLElement;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable) return;
      if (queryAnyWindow("[data-enhance], [data-settings], [data-ask], [data-prompt-view]")) return;
      const L = live.current;
      if ((e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z")) {
        const what = undoLast();
        if (what) {
          e.preventDefault();
          toast(tr("common.undone", { what }));
        }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (L.lb) {
        const it = L.selIt;
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
          e.preventDefault();
          L.step(e.key === "ArrowRight" ? 1 : -1);
        } else if ((e.key === "1" || e.key === "2") && it && L.focusFile) {
          e.preventDefault();
          if (e.key === "1") L.doPass(it, L.focusFile);
          else L.doRedo(it, L.focusFile);
        } else if (e.key === "Escape") {
          e.preventDefault();
          useReview.getState().setLb(false);
        } else if (e.key === "Delete" && L.focusFile) {
          // ★보고 있는 한 장을 휴지통으로 (아래 줄의 삭제 버튼과 같은 것, 사용자 지시 2026-12-14)
          e.preventDefault();
          L.lbRemove();
        }
        return;
      }
      if (e.key === "1" || e.key === "2") {
        const it = L.selIt;
        const f = it ? L.shownFile(it) : null;
        if (!it || !(e.key === "1" ? f : it.files.length)) return;
        e.preventDefault();
        if (e.key === "1") L.doPass(it, f!);
        else L.doRedo(it);
      } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        if (L.move(e.key === "ArrowRight" ? 1 : -1)) e.preventDefault();
      } else if (e.key === "Enter" && !e.isComposing) {
        if (el.tagName === "BUTTON") return;
        const it = L.selIt;
        const f = it ? L.shownFile(it) : null;
        if (!it || !f) return;
        e.preventDefault();
        L.openLb(it, f);
      }
    };
    return onEveryWindow("keydown", onKey);
  }, []);

  /* 휠 — 카드의 **여러 장 표시**(`1/3`) 위면 그 씬의 그림을 바꾸고, 라이트박스면 앞뒤 그림. Ctrl+휠은 카드 크기다.
     ★★그림 위의 휠은 격자를 굴린다 (사용자 지시 2026-12-16: 굴리려던 휠이 그림을 바꿨다).
     ★창에 매달고 커서 자리로 고른다 (휠 래칭, `lib/wheelAt`). 격자를 굴리던 중이면(150ms 안) 그림을 안 바꾼다 —
       굴리다가 그 표시가 커서 밑을 지날 때 바뀌면 안 된다 */
  useEffect(() => {
    /** Ctrl+휠이 모이는 양 — 트랙패드의 벌리기는 잘게 여러 번 온다. 한 칸 몫이 모이면 열 하나를 바꾼다 */
    let acc = 0;
    const onWheel = (e: WheelEvent) => {
      const L = live.current;
      if (L.lb) {
        if (e.ctrlKey || !wheelIsOver(stageRef.current, e)) return;
        e.preventDefault();
        L.step(e.deltaY > 0 ? 1 : -1);
        return;
      }
      const box = scrollRef.current;
      if (!box || !wheelIsOver(box, e)) return;
      if (e.ctrlKey || e.metaKey) {
        // ★웹뷰 자체가 커지지 않게
        e.preventDefault();
        acc = Math.sign(e.deltaY) === Math.sign(acc) ? acc + e.deltaY : e.deltaY;
        if (Math.abs(acc) < 40) return;
        L.resize(acc < 0 ? 1 : -1, box.ownerDocument.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-review-card]"));
        acc = 0;
        return;
      }
      if (e.deltaY === 0 || win.performance.now() - lastScroll.current < 150) return;
      const hit = box.ownerDocument.elementFromPoint(e.clientX, e.clientY);
      const at = hit?.closest<HTMLElement>("[data-review-takes]");
      const it = at && L.items.find((x) => x.cell.id === at.dataset.reviewTakes);
      if (!it) return;
      e.preventDefault();
      L.cycle(it, e.deltaY > 0 ? 1 : -1);
    };
    win.addEventListener("wheel", onWheel, { passive: false });
    return () => win.removeEventListener("wheel", onWheel);
  }, [win]);

  const lane = useLaneReorder({
    scrollRef,
    grid: true,
    onMoveScene: (cellId, cardId, index) => g && useWs.getState().moveScene(g.id, cellId, cardId, index),
    onMoveCard: (cardId, index) => g && useWs.getState().moveCard(g.id, cardId, index),
  });
  const dragCard = lane.drag?.kind === "card" && g ? g.cards.find((k) => k.id === lane.drag!.id) : null;
  const dragIt = lane.drag?.kind === "scene" ? items.find((it) => it.cell.id === lane.drag!.id) : null;

  const chip = (on: boolean): React.CSSProperties => ({
    flexShrink: 0,
    fontSize: "var(--text-xs)",
    padding: "3px 10px",
    borderRadius: 999,
    border: `1px solid ${on ? "var(--ink)" : "var(--line)"}`,
    background: on ? "var(--ink)" : "transparent",
    color: on ? "var(--bg)" : "var(--ink-soft)",
    whiteSpace: "nowrap",
  });
  const tabName = spec?.tabs?.find((x) => x.id === g?.tabId)?.name ?? "";
  /** 씬 카드 추가 — 위 필터 줄 끝과 목록 맨 아래 두 곳이 같은 것을 부른다. 거르고 있으면 새 카드가 안 보이므로 거르기를 푼다 */
  const addCard = () => {
    if (!g) return;
    useWs.getState().addCard(g.id);
    if (fcard) useReview.getState().setFilter(null);
  };
  /** 덱의 씬 세트 카드를 받는 자리 — 카드 목록 칸 전체다. 놓으면 맨 아래에 씬 카드가 붙는다 (일반 모드의 씬과 같다,
   *  `SceneLane` 의 `setDrop`. 사용자 지적 2026-12-14). 꽂는 규칙은 `lib/applyCard` 하나다 */
  const setDrop = useDropZone({
    id: "review-setzone",
    kind: "posesets",
    prio: 5,
    onDrop: (d) => {
      if (!d.card) return;
      applyCard("posesets", d.card as never);
      if (fcard) useReview.getState().setFilter(null);
    },
  });
  /** ★★미저장 중 통과한 그림 — 이 워크스페이스 전부다 (탭 · 씬 그룹을 가리지 않는다). 자동 저장을 끄고 검수할 때
   *  통과한 것만 한 번에 파일로 남긴다 (사용자 지시 2026-12-14). 저장 자리와 이름은 한 장씩 저장할 때와 같다 (`saveTake`) */
  const okPreviews = useMemo(() => previews.filter((x) => x.ws === ws && x.judge === "ok").map((x) => x.file), [previews, ws]);
  const [savingOk, setSavingOk] = useState(false);
  const saveOk = async () => {
    if (savingOk) return;
    setSavingOk(true);
    let n = 0;
    let err: unknown = null;
    // ★한 장씩 차례로 — 이름 번호(`next_name`)가 생성 순서대로 붙는다
    for (const f of okPreviews) {
      try {
        const saved = await saveTake(f);
        n++;
        // 카드가 보던 그림이 저장된 것으로 바뀌었다 — 경로가 바뀌므로 보던 그림을 옮겨 적는다
        for (const [cell, v] of Object.entries(useReview.getState().shown)) if (v === f) useReview.getState().setShown(cell, saved);
      } catch (e) {
        err ??= e;
      }
    }
    setSavingOk(false);
    if (n) toast(t("review.savedOk", { n }));
    if (err) toast(String(err), "warn");
  };

  /** ★★통과한 이미지만 남기고 지운다 — **보이는 씬 카드**의 씬이 대상이다 (거르고 있으면 그 카드만, 사용자 지시 2026-12-16).
   *  지우는 창구는 `removeTakes` 하나라 휴지통으로 가고 `Ctrl+Z` 한 번에 전부 돌아온다 */
  const restOf = (list: Item[]) => list.flatMap((it) => it.files.filter((f) => judgeOf(f) !== "ok"));
  const shownItems = vsecs.flatMap((s) => s.items);
  const rest = restOf(shownItems);
  const dropRest = async () => {
    if (!g || !rest.length) return;
    const keepN = shownItems.reduce((n, it) => n + it.files.length, 0) - rest.length;
    const bare = shownItems.filter((it) => it.files.length && !it.files.some((f) => judgeOf(f) === "ok")).length;
    const card = fcard && g.cards.find((k) => k.id === fcard);
    const yes = await ask({
      title: t("review.dropRestAsk", { n: rest.length }),
      body: [
        card ? t("review.dropRestCard", { name: card.name }) : t("review.dropRestGroup", { name: g.name }),
        keepN ? t("review.dropRestKeep", { n: keepN }) : "",
        bare ? t("review.dropRestNone", { n: bare }) : "",
        t("review.dropRestUndo"),
      ]
        .filter(Boolean)
        .join("\n"),
      ok: t("common.delete"),
      cancel: t("common.cancel"),
    });
    if (!yes) return;
    // ★묻는 동안 통과를 준 것은 남긴다 (바깥 에이전트가 판정할 수 있다)
    const gone = rest.filter((f) => judgeOf(f) !== "ok");
    const f = useSceneFocus.getState();
    const seen = { cell: f.cell, file: f.file };
    f.setPicked(gone);
    if (!removeTakes().length) return;
    // 보던 그림이 남았으면 그대로 본다 (`removeTakes` 는 지운 그림을 보고 있었다고 치고 옆으로 옮긴다)
    if (seen.file && !gone.includes(seen.file)) f.focus(seen.cell, seen.file);
    toast(t("review.droppedRest", { n: gone.length }));
  };

  /** ★★전체 통과 · 전체 다시 — 대상은 「통과 빼고 지우기」와 같이 **보이는 씬 카드**의 씬이다 (접힌 씬도 든다).
   *  다 그 상태면 버튼이 켜져 보이고, 누르면 전부 푼다 (사용자 지시 2026-12-18). 규칙은 `lib/review` 의 `passAll` · `redoAll` */
  const bulk: BulkScene[] = shownItems.map((it) => ({ cell: it.cell, files: it.files, shown: shownFile(it) }));
  const passedAll = allPassed(bulk, judgeOf);
  const redoneAll = allRedo(bulk, judgeOf);
  const canPass = bulk.some((x) => x.files.length);
  const canRedo = bulk.some((x) => x.files.length && !x.cell.locked);
  const okN = shownItems.filter((it) => st(it) === "ok").length;
  /** ★★자동검열로 보내기 — 대상은 다른 일괄 버튼과 달리 **이 탭의 씬 그룹 전부**의 통과한 그림이다 (사용자 지시 2026-12-21: 「현재 탭 전체」).
   *  보내는 방식은 큰 그림의 「자동검열로 보내기」와 같다 (`Canvas` 의 `onCensor`): 검열 목록에 더하고 「검열 전」 탭으로 데려간다 */
  const tabId = g?.tabId ?? spec?.activeTab;
  const passed = tabId ? tabPassed(tabId, all) : [];
  const toCensor = async () => {
    if (!ws || !passed.length) return;
    const { useCensor } = await import("../store/censor");
    await useCensor.getState().addImages(passed.map((f) => droppedOf(ws, f)));
    useCensor.getState().setTab("before");
    useUi.getState().setMode("censor");
  };
  /** 켜진 일괄 버튼 — 카드의 통과 · 다시 버튼이 켜진 모양과 같다 (`JudgeButtons`) */
  const bulkChip = (lit: boolean, col: string, can: boolean): React.CSSProperties => ({
    ...chip(false),
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    opacity: can ? 1 : 0.35,
    ...(lit ? { border: `1px solid ${col}`, background: `color-mix(in srgb, ${col} 22%, var(--bg))`, color: "var(--ink)" } : null),
  });

  return (
    <div data-review style={{ flex: 1, minHeight: 0, minWidth: 0, display: "flex", flexDirection: "column" }}>
      {/* 필터 줄 — 씬 카드로만 거른다 (판정 필터는 걷었다, 사용자 지시 2026-12-14).
          ★좁으면 오른쪽 버튼 묶음이 다음 줄로 내려간다. 한 줄에 우겨 넣으면 씬 카드 필터가 다 잘려 안 보였다 */}
      <div data-review-bar style={{ minHeight: 40, flexShrink: 0, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 5, rowGap: 6, padding: "6px 12px", borderBottom: "1px solid var(--line)" }}>
        <ReviewSwitch />
        <span style={{ width: 1, height: 16, background: "var(--line)", margin: "0 4px", flexShrink: 0 }} />
        <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0, overflow: "hidden" }}>
          <button data-review-filter="all" onClick={() => useReview.getState().setFilter(null)} style={chip(!fcard)}>
            {t("review.all")}
            <small style={{ marginLeft: 3, opacity: 0.7 }}>{items.length}</small>
          </button>
          {g?.cards.map((card) => (
            <button
              key={card.id}
              data-review-filter={card.id}
              onClick={() => useReview.getState().setFilter(fcard === card.id ? null : { group: g.id, card: card.id })}
              style={chip(fcard === card.id)}
            >
              {card.name}
              <small style={{ marginLeft: 3, opacity: 0.7 }}>{card.cells.length}</small>
            </button>
          ))}
          {g && (
            <button
              data-add-card
              data-tip={t("scenes.addCard")}
              onClick={addCard}
              style={{ ...chip(false), display: "grid", placeItems: "center", width: 26, height: 24, padding: 0, borderStyle: "dashed", color: "var(--ink-faint)" }}
            >
              {Icon.plus12}
            </button>
          )}
        </div>
        <div style={{ marginLeft: "auto", minWidth: 0, display: "flex", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: 4, rowGap: 6, fontSize: "var(--text-xs)", color: "var(--ink-dim)", whiteSpace: "nowrap" }}>
          {okPreviews.length > 0 && (
            <>
              <button
                data-review-save-ok
                disabled={savingOk}
                onClick={() => void saveOk()}
                style={{ ...chip(false), display: "inline-flex", alignItems: "center", gap: 5, color: "var(--warn)", border: "1px solid color-mix(in srgb, var(--warn) 55%, var(--line))" }}
              >
                {Icon.save12}
                {t("review.saveOk", { n: okPreviews.length })}
              </button>
              <span style={{ width: 1, height: 16, background: "var(--line)", margin: "0 6px", flexShrink: 0 }} />
            </>
          )}
          <button
            data-review-fold-ok
            data-on={foldOk ? "" : undefined}
            data-tip={t("review.foldOkHint")}
            onClick={() => useUi.getState().setReviewFoldOk(!foldOk)}
            style={{ ...chip(foldOk), display: "inline-flex", alignItems: "center", gap: 5 }}
          >
            {Icon.check13}
            {t("review.foldOk")}
            <small style={{ opacity: 0.7 }}>{okN}</small>
          </button>
          <span style={{ width: 1, height: 16, background: "var(--line)", margin: "0 6px", flexShrink: 0 }} />
          <button
            data-review-pass-all
            data-on={passedAll ? "" : undefined}
            data-tip={t(passedAll ? "review.passAllOff" : "review.passAllHint")}
            disabled={!canPass}
            onClick={() => g && passAll(g.id, bulk)}
            style={bulkChip(passedAll, "var(--ok)", canPass)}
          >
            {Icon.check13}
            {t("review.passAll")}
          </button>
          <button
            data-review-redo-all
            data-on={redoneAll ? "" : undefined}
            data-tip={t(redoneAll ? "review.redoAllOff" : "review.redoAllHint")}
            disabled={!canRedo}
            onClick={() => g && redoAll(g.id, bulk)}
            style={bulkChip(redoneAll, "var(--err)", canRedo)}
          >
            {Icon.retry13}
            {t("review.redoAll")}
          </button>
          <button
            data-review-drop-rest
            data-tip={t("review.dropRestHint", { n: rest.length })}
            disabled={!rest.length}
            onClick={() => void dropRest()}
            style={{ ...chip(false), display: "inline-flex", alignItems: "center", gap: 5, opacity: rest.length ? 1 : 0.35 }}
          >
            {Icon.trash}
            {t("review.dropRest")}
          </button>
          <button
            data-review-censor
            data-tip={t("review.toCensorHint")}
            disabled={!passed.length}
            onClick={() => void toCensor()}
            style={{ ...chip(false), display: "inline-flex", alignItems: "center", gap: 5, opacity: passed.length ? 1 : 0.35 }}
          >
            {Icon.check13}
            {t("review.toCensor")}
            <small style={{ opacity: 0.7 }}>{passed.length}</small>
          </button>
          <span style={{ width: 1, height: 16, background: "var(--line)", margin: "0 6px", flexShrink: 0 }} />
          <span>
            {t("review.unjudged")} <b style={{ color: "var(--ink)" }}>{unCount}</b>
          </span>
          <button data-review-jump="-1" data-tip={t("review.prevUn")} onClick={() => jump(-1)} style={{ ...iconBtn, width: 24, height: 24, color: "var(--ink-soft)" }}>
            {Icon.chevronUp12}
          </button>
          <button data-review-jump="1" data-tip={t("review.nextUn")} onClick={() => jump(1)} style={{ ...iconBtn, width: 24, height: 24, color: "var(--ink-soft)" }}>
            {Icon.chevronDown12}
          </button>
          <span style={{ width: 1, height: 16, background: "var(--line)", margin: "0 4px", flexShrink: 0 }} />
          {([-1, 1] as const).map((d) => (
            <button
              key={d}
              data-review-size={d}
              data-tip={t(d > 0 ? "scenes.viewIn" : "scenes.viewOut")}
              disabled={!canSize(d)}
              onClick={() => resize(d)}
              style={{ ...iconBtn, width: 24, height: 24, color: "var(--ink-soft)", opacity: canSize(d) ? 1 : 0.35 }}
            >
              {d > 0 ? Icon.plus12 : Icon.minus12}
            </button>
          ))}
        </div>
      </div>

      {/* ★씬 세트를 끌고 있으면 이 칸 전체가 어둠 위로 올라온다 (`DropVeil` 의 규칙 1, `SceneLane` 의 `boxRef` 와 같다) */}
      <div
        ref={setDrop.ref}
        data-set-drop={setDrop.over ? "over" : setDrop.active ? "on" : undefined}
        style={{ flex: 1, minHeight: 0, position: "relative", display: "flex", flexDirection: "column", ...(setDrop.active ? { zIndex: 31, background: "var(--bg)" } : {}) }}
      >
      <div
        ref={scrollRef}
        data-review-scroll
        onScroll={() => (lastScroll.current = win.performance.now())}
        style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "2px 12px 16px" }}
      >
        {g &&
          vsecs.map((sec) => {
            const ci = g.cards.indexOf(sec.card);
            return (
              <Fragment key={sec.card.id}>
                <DropLine on={lane.drop?.kind === "card" && lane.drop.index === ci} />
                <Section
                  sec={sec}
                  foldOk={foldOk}
                  groupId={g.id}
                  chars={chars}
                  ratio={ratio}
                  cardW={cardW}
                  maxImgH={maxImgH}
                  base={base}
                  ws={ws}
                  judgeOf={judgeOf}
                  shown={shown}
                  runId={runId}
                  focusCell={focusCell}
                  editing={editing}
                  editH={editH}
                  typing={typing}
                  more={more}
                  only={sec.card.cells.length === 1}
                  drop={lane.drop}
                  dragId={lane.drag?.id ?? null}
                  gripOf={lane.gripProps}
                  onSelect={(it) => select(it)}
                  onOpen={openLb}
                  onPass={doPass}
                  onRedo={doRedo}
                  onRemoveImg={removeImg}
                  onPatchCell={patchCell}
                  onAddScene={addScene}
                />
              </Fragment>
            );
          })}
        {g && !fcard && <DropLine on={lane.drop?.kind === "card" && lane.drop.index === g.cards.length} />}
        {/* 맨 아래에도 「씬 카드 추가」 — 일반 모드의 씬 목록 끝과 같은 모양이다 */}
        {g && (
          <div style={{ borderTop: "1px dashed var(--line)", marginTop: 10 }}>
            <button
              data-add-card="end"
              onClick={addCard}
              style={{ display: "inline-flex", alignItems: "center", gap: "var(--sp-2)", padding: "var(--sp-3) var(--sp-5)", color: "var(--ink-faint)", fontSize: "var(--text-2xs)" }}
            >
              {Icon.plus}
              {t("scenes.addCard")}
            </button>
          </div>
        )}
      </div>
      {setDrop.active && <DropVeil over={setDrop.over} label={t("scenes.addCard")} name="set" />}
      </div>

      {lane.ghost && (dragCard || dragIt) && (
        <DragGhost x={lane.ghost.x} y={lane.ghost.y}>
          {dragCard ? (
            <div style={{ position: "relative", width: 208, height: 30, borderRadius: 7, overflow: "hidden", background: BANNER_BG, border: "1px solid var(--line)" }}>
              <div style={{ position: "absolute", inset: 0, background: bannerEmptyFill(kindColor("posesets")) }} />
              <b style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "#fff", textShadow: "0 1px 2px rgba(0,0,0,0.75)", ...TYPE.cardName }}>
                {dragCard.name}
              </b>
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: "var(--sp-3)", maxWidth: 240, padding: "4px var(--sp-4) 4px 4px", borderRadius: "var(--r-2)", border: "1px solid var(--accent)", background: "var(--panel)" }}>
              <span style={{ flexShrink: 0, width: 34, height: 34, borderRadius: "var(--r-1)", overflow: "hidden", background: "var(--bg)", border: "1px solid var(--line)", display: "block" }}>
                {dragIt!.recs.length > 0 && (
                  <img src={takeSrc(dragIt!.recs[0], base, ws, true)} alt="" draggable={false} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                )}
              </span>
              <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--text-2xs)", color: "var(--ink)" }}>{dragIt!.cell.name}</span>
            </div>
          )}
        </DragGhost>
      )}

      {lb &&
        lbIt &&
        focusFile &&
        lbIt.files.includes(focusFile) &&
        createPortal(
          <Lightbox
            it={lbIt}
            file={focusFile}
            pos={lbList.findIndex((x) => x.f === focusFile) + 1}
            total={lbList.length}
            tabName={tabName}
            ratio={ratio}
            base={base}
            ws={ws}
            judgeOf={judgeOf}
            unCount={unCount}
            stageRef={stageRef}
            wrapRef={lbWrapRef}
            actions={actions}
            onClose={() => useReview.getState().setLb(false)}
            onStep={step}
            onPick={(f) => show(lbIt, f)}
            onPass={() => doPass(lbIt, focusFile)}
            onRedo={() => doRedo(lbIt, focusFile)}
            onJump={jump}
            onPatchCell={(patch) => patchCell(lbIt, patch)}
            onRemove={lbRemove}
          />,
          win.document.body,
        )}
    </div>
  );
}

type SecProps = {
  sec: Sec;
  /** 통과 접기 (`useUi.reviewFoldOk`) — 켜져 있으면 통과한 씬은 머리줄만 보인다 */
  foldOk: boolean;
  groupId: string;
  chars: { name: string }[];
  ratio: number;
  /** 카드 폭의 하한 (`useUi.reviewCardW`) 과 그림 높이의 상한 */
  cardW: number;
  maxImgH: number;
  base: string;
  ws: string;
  judgeOf: JudgeOf;
  shown: Record<string, string>;
  /** 지금 그리고 있는 대기 칸 (`runningPendingId`) */
  runId: string | null;
  focusCell: string;
  editing: string | null;
  editH: number;
  typing: string | null;
  more: Record<string, boolean>;
  only: boolean;
  drop: LaneDrop | null;
  dragId: string | null;
  gripOf: ReturnType<typeof useLaneReorder>["gripProps"];
  onSelect: (it: Item) => void;
  onOpen: (it: Item, file: string) => void;
  onPass: (it: Item, file: string) => void;
  onRedo: (it: Item) => void;
  onRemoveImg: (it: Item, file: string) => void;
  onPatchCell: (it: Item, patch: Partial<Slot>) => void;
  onAddScene: (card: SceneCard, h: number) => void;
};

/** 씬 카드 하나 — 배너(누르면 접기) + 카드 격자 + 「씬 추가」 카드 */
function Section(p: SecProps) {
  const t = useI18n((s) => s.t);
  const card = p.sec.card;
  const folded = !!card.folded;
  const onPatch = (patch: Partial<SceneCard> & { locked?: boolean }) => useWs.getState().setCard(p.groupId, card.id, patch);
  const rename = useRename(card.name, (v) => onPatch({ name: v }));
  const grip = p.gripOf("card", card.id);
  const startDrag = useDragSource();
  const picked = p.sec.items.filter((it) => stateOf(it.cell, it.files, p.judgeOf) === "ok").length;
  /** 접어 둔 카드도 생성은 돈다 — 배너에 생성 중 · 대기 수를 적는다 */
  const waiting = p.sec.items.reduce((n, it) => n + it.waits.length, 0);
  const running = p.sec.items.some((it) => it.waits.some((w) => w.id === p.runId));
  const sceneAt = p.drop?.kind === "scene" && p.drop.cardId === card.id ? p.drop.index : null;
  /** 「씬 추가」 카드의 높이 — 이 씬 카드에서 가장 낮은 카드와 같다 (사용자 지시 2026-12-14) */
  const gridRef = useRef<HTMLDivElement>(null);
  const [minH, setMinH] = useState(0);
  useLayoutEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const measure = () => {
      const tiles = [...el.querySelectorAll<HTMLElement>("[data-review-card]")].filter((x) => x.dataset.reviewCard !== p.editing);
      // ★접힌 씬(머리줄만)은 재지 않는다 — 다 접혔을 때만 그 높이에 맞춘다
      const open = tiles.filter((x) => x.dataset.reviewCollapsed === undefined);
      const hs = (open.length ? open : tiles).map((x) => x.offsetHeight);
      setMinH(hs.length ? Math.min(...hs) : 0);
    };
    measure();
    const ro = observeSize(el, measure);
    return () => ro.disconnect();
  }, [folded, p.sec.items.length, p.editing, p.cardW]);

  return (
    <div data-scene-card={card.id}>
      <div
        data-review-banner={card.id}
        /* ★배너를 누르면 접고, 끌면 덱에 씬 세트 카드로 저장한다 (일반 모드의 배너와 같다, 사용자 지적 2026-12-14).
             4px 문턱으로 가른다 (`useDragSource` 의 `onTap`). 손잡이는 차례 바꾸기다 */
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button, input, [data-card-grip], [data-banner-dest]")) return;
          startDrag(e, sceneCardSave(card), undefined, () => onPatch({ folded: !folded }));
        }}
        style={{
          position: "relative",
          height: 30,
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "0 6px 0 10px",
          margin: folded ? "10px 0 0" : "10px 0 8px",
          borderRadius: 7,
          border: "1px solid var(--line)",
          overflow: "hidden",
          background: BANNER_BG,
          cursor: "grab",
          userSelect: "none",
          opacity: p.dragId === card.id ? 0.4 : 1,
          // ★접힌 카드에 씬을 놓을 때 — 그 카드의 끝에 붙는다 (`useLaneReorder` 의 `index: -1`)
          outline: sceneAt !== null && sceneAt < 0 ? "2px solid var(--accent)" : undefined,
          outlineOffset: -2,
        }}
      >
        <div style={{ position: "absolute", inset: 0, pointerEvents: "none", background: bannerEmptyFill(kindColor("posesets")) }} />
        <div style={{ position: "absolute", inset: 0, pointerEvents: "none", background: "linear-gradient(180deg, rgba(0,0,0,0) 20%, rgba(0,0,0,0.5) 100%)" }} />
        <span data-card-grip={card.id} {...grip} style={{ ...grip.style, position: "relative", display: "grid", color: "rgba(255,255,255,0.78)", marginRight: -3 }}>
          {Icon.grip}
        </span>
        <div style={{ position: "relative", display: "flex", alignItems: "baseline", gap: 8, minWidth: 0, color: "#fff", textShadow: "0 1px 2px rgba(0,0,0,0.75)" }}>
          {!rename.editing ? (
            <b style={{ ...TYPE.cardName, whiteSpace: "nowrap", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{card.name}</b>
          ) : (
            <input
              data-card-name={card.id}
              {...rename.inputProps}
              style={{ width: 130, padding: "0 4px", background: "rgba(0,0,0,0.45)", border: "1px solid rgba(255,255,255,0.5)", borderRadius: "var(--r-1)", color: "#fff", ...TYPE.cardName }}
            />
          )}
          <small style={{ flexShrink: 0, fontSize: "var(--text-2xs)", fontWeight: "var(--w-normal)", color: "rgba(255,255,255,0.72)" }}>
            {t("review.picked", { a: picked, b: p.sec.items.length })}
          </small>
          {folded && waiting > 0 && (
            <small
              data-review-banner-wait={running ? "run" : "queued"}
              style={{ flexShrink: 0, alignSelf: "center", fontSize: "var(--text-2xs)", lineHeight: 1, padding: "3px 6px", borderRadius: 4, textShadow: "none", color: "#fff", background: running ? "var(--accent)" : "rgba(0,0,0,0.45)" }}
            >
              {running ? t("slots.running") : `${t("slots.queued")} ${waiting}`}
            </small>
          )}
        </div>
        <div style={{ position: "relative", marginLeft: "auto", flexShrink: 0, display: "flex", alignItems: "center", gap: 2 }}>
          <CardBannerButtons card={card} groupId={p.groupId} chars={p.chars} rename={rename} onPatch={onPatch} />
        </div>
      </div>
      {!folded && (
        <div ref={gridRef} style={{ display: "grid", gridTemplateColumns: `repeat(auto-fill, minmax(min(${p.cardW}px, 100%), 1fr))`, gap: REVIEW_GAP, alignItems: "start" }}>
          {p.sec.items.map((it, i) => (
            <Tile key={it.cell.id} {...p} it={it} dropBefore={sceneAt === i} />
          ))}
          <button
            data-add-scene={card.id}
            onClick={() => p.onAddScene(card, minH || 240)}
            style={{
              position: "relative",
              height: minH || 240,
              border: "1px dashed var(--line)",
              borderRadius: 9,
              display: "flex",
              // ★씬이 다 접혀 머리줄 높이로 낮아지면 가로로 눕힌다
              flexDirection: (minH || 240) < 80 ? "row" : "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              color: "var(--ink-faint)",
              fontSize: "var(--text-xs)",
            }}
          >
            {sceneAt !== null && sceneAt >= p.sec.items.length && <Mark />}
            {Icon.plus}
            {t("scenes.addScene")}
          </button>
        </div>
      )}
    </div>
  );
}

/** 카드 사이의 놓일 자리 — 카드 왼쪽에 세로 막대 (자리를 안 차지한다, `DropLine`) */
function Mark() {
  return (
    <div style={{ position: "absolute", left: -6, top: 0, bottom: 0, display: "flex", pointerEvents: "none" }}>
      <DropLine on vert />
    </div>
  );
}

/** 씬 카드 — 그림 한 장 · 시드 · 통과/다시 · 코멘트 · 씬 프롬프트.
 *  ★프롬프트를 누르면 그림 · 버튼을 빼고 카드 전체를 프롬프트 칸으로 쓴다 — 카드 높이는 그대로다 (사용자 지시 2026-12-14) */
function Tile(p: SecProps & { it: Item; dropBefore: boolean }) {
  const t = useI18n((s) => s.t);
  const win = useWin();
  const { it } = p;
  const c = it.cell;
  const view = viewOf(it, p.shown, p.judgeOf, p.runId);
  const file = view?.file ?? null;
  /** 보이는 것이 대기 칸이면 그것 — ★지금 그리는 칸이면(`run`) 일반 모드처럼 NAI 가 흘려 준 중간 그림을 깐다 */
  const wait = view?.wait ?? null;
  const run = !!wait && wait.id === p.runId;
  /** 대기 칸의 시드 — 서버가 뽑게 둔 것(-1)은 아직 모른다 */
  const waitSeed = wait?.seed !== undefined && wait.seed >= 0 ? wait.seed : undefined;
  const frame = useQueue((q) => (run ? (q.steps[stepKey(p.ws, c.id)] ?? "") : ""));
  /** 휠로 넘기는 칸 수와 지금 자리 — 그림 뒤에 대기 칸이 선다 */
  const slots = it.files.length + it.waits.length;
  const pos = file ? it.files.indexOf(file) : wait ? it.files.length + it.waits.indexOf(wait) : -1;
  const k = file ? it.files.indexOf(file) : -1;
  const rec = k >= 0 ? it.recs[k] : undefined;
  const js = it.files.map(p.judgeOf);
  const j = k >= 0 ? js[k] : undefined;
  const state = stateOf(c, it.files, p.judgeOf);
  const fresh = js.includes("new");
  const editing = p.editing === c.id;
  /** 머리줄만 보이는가 — 손으로 접은 것 · 통과 접기 (`foldedOf`). 프롬프트를 고치는 동안은 펼친다 */
  const collapsed = !editing && foldedOf(c, state, p.foldOk, p.focusCell === c.id);
  const more = !!p.more[c.id];
  const redo = redoOf(it);
  const rename = useRename(c.name, (v) => p.onPatchCell(it, { name: v }));
  const grip = p.gripOf("scene", c.id);
  const cols = columnsOf(it.card);
  const boxRef = useRef<HTMLDivElement>(null);

  /* ★안 보이는 카드는 그림을 안 부른다 — 격자가 굴러 다가오면 그때 (`SceneRow` 의 `near` 와 같은 방식) */
  const imgRef = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [imgW, setImgW] = useState(0);
  useLayoutEffect(() => {
    const el = imgRef.current;
    if (!el) return;
    const root = el.closest("[data-review-scroll]");
    const r = el.getBoundingClientRect();
    const box = root?.getBoundingClientRect();
    if (!box || (r.bottom > box.top - 300 && r.top < box.bottom + 300)) setNear(true);
    const Ctor = ((el.ownerDocument.defaultView ?? window) as unknown as { IntersectionObserver: typeof IntersectionObserver }).IntersectionObserver;
    const io = new Ctor(([e]) => e.isIntersecting && setNear(true), { root, rootMargin: "300px" });
    io.observe(el);
    setImgW(el.clientWidth);
    const ro = observeSize(el, () => setImgW(el.clientWidth));
    return () => {
      io.disconnect();
      ro.disconnect();
    };
  }, [editing, collapsed]);
  /** ★판의 긴 변이 썸네일(512)보다 크게 그려지면 원본을 쓴다 */
  const thumb = !imgW || Math.max(imgW, imgW / p.ratio) * win.devicePixelRatio <= 512;

  const border = fresh
    ? "var(--accent)"
    : state === "ok"
      ? "color-mix(in srgb, var(--ok) 65%, var(--line))"
      : state === "redo"
        ? "color-mix(in srgb, var(--err) 65%, var(--line))"
        : "var(--line)";
  /* 접힌 프롬프트 칸의 높이 — 넘치는 칩은 잘라 보인다(`+n`). 대상이 여럿이면 칸마다 칩 두 줄이 온전히 들어가는 일반 모드의 줄 높이다 */
  const clampHs = cols.map(() => (cols.length === 1 ? 71 : LINE_H));

  return (
    <div
      ref={boxRef}
      data-scene={c.id}
      data-review-card={c.id}
      data-review-state={state}
      data-review-collapsed={collapsed ? "" : undefined}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button, input, textarea, [data-scene-lines]")) return;
        p.onSelect(it);
      }}
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        background: "var(--panel)",
        border: `1px solid ${border}`,
        borderRadius: 9,
        cursor: editing ? "default" : "pointer",
        outline: p.focusCell === c.id ? "2px solid var(--accent)" : undefined,
        outlineOffset: 1,
        opacity: p.dragId === c.id ? 0.4 : c.locked ? 0.62 : 1,
        ...(editing ? { minHeight: p.editH } : null),
      }}
    >
      {p.dropBefore && <Mark />}
      <div
        data-review-head={redo ? "redo" : ""}
        style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 9px", minWidth: 0, borderRadius: collapsed ? 8 : "8px 8px 0 0", ...(redo ? { background: "color-mix(in srgb, var(--err) 26%, var(--panel))" } : null) }}
      >
        <span data-scene-grip={c.id} {...grip} onClick={(e) => e.stopPropagation()} style={{ ...grip.style, display: "grid", color: "var(--ink-faint)", marginRight: -2, flexShrink: 0 }}>
          {Icon.grip}
        </span>
        {/* ★씬마다 접고 펴기 (사용자 지시 2026-12-18) — 누르는 것은 고르기와 별개다 */}
        <button
          data-scene-fold={c.id}
          data-on={collapsed ? "" : undefined}
          data-tip={t(collapsed ? "review.unfoldScene" : "review.foldScene")}
          disabled={editing}
          onClick={(e) => {
            e.stopPropagation();
            p.onPatchCell(it, { fold: foldToggled(c, state, p.foldOk, p.focusCell === c.id) });
          }}
          style={{ display: "grid", placeItems: "center", width: 18, height: 20, flexShrink: 0, marginRight: -2, borderRadius: 4, color: "var(--ink-faint)" }}
        >
          {collapsed ? Icon.chevronRight12 : Icon.chevronDown12}
        </button>
        <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontWeight: "var(--w-bold)", fontSize: 11, lineHeight: 1, color: "var(--ink-soft)", background: "var(--bg)", border: "1px solid var(--line)", padding: "3px 5px", borderRadius: 5 }}>
          {pad3(it.no)}
        </span>
        {!rename.editing ? (
          <b data-scene-name={c.id} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--text-sm)" }}>
            {c.name}
          </b>
        ) : (
          <input
            data-scene-name-input={c.id}
            {...rename.inputProps}
            style={{ minWidth: 0, flex: 1, height: 22, padding: "0 5px", background: "var(--bg)", border: "1px solid var(--accent)", borderRadius: 4, fontSize: "var(--text-sm)", fontWeight: "var(--w-bold)" }}
          />
        )}
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 1, flexShrink: 0 }}>
          <button data-scene-rename={c.id} data-tip={t("cards.rename")} {...rename.btnProps} style={iconBtn}>
            {Icon.pencil}
          </button>
          <SceneButtons
            groupId={p.groupId}
            cell={c}
            index={it.index}
            only={p.only}
            onPatch={(patch) => p.onPatchCell(it, patch)}
            onDuplicate={(from, i) =>
              useWs.getState().addSlot(p.groupId, { cardId: it.card.id, after: i, from, name: t("slots.copyOf", { name: from.name }) })
            }
          />
        </div>
      </div>

      {!editing && !collapsed && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "0 9px", minWidth: 0 }}>
          <div
            ref={imgRef}
            data-review-img={file || wait ? c.id : undefined}
            onClick={(e) => {
              e.stopPropagation();
              if (file) p.onOpen(it, file);
              else p.onSelect(it);
            }}
            style={{ position: "relative", aspectRatio: String(p.ratio), width: "100%", maxWidth: p.maxImgH * p.ratio, alignSelf: "center", borderRadius: 5, overflow: "hidden", background: "var(--bg)", cursor: file ? "zoom-in" : "default" }}
          >
            {rec && near && (
              <img
                src={takeSrc(rec, p.base, p.ws, thumb)}
                alt=""
                draggable={false}
                onError={() => !isPreviewFile(rec.file) && void useWs.getState().forgetMissing(rec.file)}
                style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }}
              />
            )}
            {!file && !wait && (
              <span style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "var(--ink-faint)", fontSize: "var(--text-xs)" }}>{t("scenes.noneYet")}</span>
            )}
            {/* 생성 중 · 대기 칸 — 일반 모드의 대기 칸과 같은 모양이다 (`SceneRow` 의 `data-pending-cell`).
                ★중간 그림은 잘라 채우지 않는다 (비율이 깨진다) */}
            {wait && (
              <div
                data-review-wait={wait.id}
                data-run={run ? "" : undefined}
                style={{
                  position: "absolute",
                  inset: 0,
                  borderRadius: 5,
                  border: `2px dashed ${run ? "var(--accent)" : "var(--line)"}`,
                  display: "grid",
                  placeItems: "center",
                  backgroundColor: "var(--bg)",
                  backgroundImage: frame ? `url(${frame})` : "none",
                  backgroundSize: "contain",
                  backgroundRepeat: "no-repeat",
                  backgroundPosition: "center",
                  color: run ? (frame ? "#fff" : "var(--accent-ink)") : "var(--ink-faint)",
                  textShadow: frame ? "0 1px 3px rgba(0,0,0,0.8)" : undefined,
                  fontSize: "var(--text-xs)",
                  pointerEvents: "none",
                }}
              >
                {run ? t("slots.running") : t("slots.queued")}
              </div>
            )}
            <span style={{ position: "absolute", left: 7, top: 7, display: "flex", gap: 4, pointerEvents: "none" }}>
              {redo && !wait && <RedoTag />}
              {j === "new" && (
                <span style={{ padding: "4px 6px", borderRadius: 5, background: "var(--accent)", color: "#fff", fontSize: 10, lineHeight: 1, fontWeight: "var(--w-bold)", display: "grid", placeItems: "center" }}>
                  {t("review.fresh")}
                </span>
              )}
            </span>
            {j === "ok" && <PassMark size={22} at={7} />}
            {/* ★여기 위의 휠만 이미지를 바꾼다. 바깥 여백(7px)까지 받아서 작은 표시를 정확히 안 겨눠도 된다 */}
            {slots > 1 && (
              <span data-review-takes={c.id} data-tip={t("review.wheelTakes")} style={{ position: "absolute", left: 0, bottom: 0, padding: 7 }}>
              <span style={{ display: "flex", alignItems: "center", gap: 5, padding: "3px 7px", borderRadius: 5, background: "rgba(0,0,0,0.68)", color: ON_IMG, fontSize: "var(--text-2xs)" }}>
                <span style={{ display: "grid", color: ON_IMG_SOFT }}>{Icon.stack12}</span>
                {pos + 1}/{slots}
                {slots <= 12 && (
                  <>
                    {js.map((x, n) => (
                      <i
                        key={n}
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: "50%",
                          background: x === "ok" ? "var(--ok)" : "rgba(255,255,255,0.35)",
                          boxShadow: n === pos ? "0 0 0 1.5px #fff" : undefined,
                        }}
                      />
                    ))}
                    {/* 대기 칸은 속이 빈 점 · 지금 그리는 칸은 강조색 점 */}
                    {it.waits.map((w, n) => (
                      <i
                        key={w.id}
                        data-review-wait-dot={w.id === p.runId ? "run" : "queued"}
                        style={{
                          width: 6,
                          height: 6,
                          boxSizing: "border-box",
                          borderRadius: "50%",
                          border: `1.5px solid ${w.id === p.runId ? "var(--accent)" : "rgba(255,255,255,0.5)"}`,
                          background: w.id === p.runId ? "var(--accent)" : "transparent",
                          boxShadow: it.files.length + n === pos ? "0 0 0 1.5px #fff" : undefined,
                        }}
                      />
                    ))}
                  </>
                )}
              </span>
              </span>
            )}
            {file && (
              <button
                data-review-del={c.id}
                data-tip={isPreviewFile(file) ? tr("scenes.dropPreview") : tr("canvas.hideHint")}
                onClick={(e) => {
                  e.stopPropagation();
                  p.onRemoveImg(it, file);
                }}
                style={{ position: "absolute", right: 7, bottom: 7, width: 26, height: 24, display: "grid", placeItems: "center", borderRadius: 5, background: "rgba(0,0,0,0.68)", color: ON_IMG_SOFT }}
              >
                {Icon.trash}
              </button>
            )}
          </div>
          <ReviewSeed seed={rec?.seed ?? waitSeed} />
        </div>
      )}

      {!collapsed && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: editing ? "0 9px 9px" : "8px 9px 9px", minWidth: 0, ...(editing ? { flex: "1 0 auto" } : null) }}>
          {!editing && (
            <JudgeButtons pass={j === "ok"} redo={!!c.redo} noPass={!file} noRedo={!it.files.length} onPass={() => file && p.onPass(it, file)} onRedo={() => p.onRedo(it)} />
          )}
          {!editing && c.redo && it.files.length > 0 && <CommentInput cell={c} onPatch={(patch) => p.onPatchCell(it, patch)} />}
          <div
            onClick={(e) => {
              e.stopPropagation();
              p.onSelect(it);
            }}
            /* ★고치는 동안은 카드 높이를 다 쓰고, 글이 그보다 길면 **카드가 자란다.** 세로로 늘어놓으면(`column`) `SceneCells` 의 기본 크기가
               0 이라 카드가 안 자라고 칩이 카드 밖으로 나갔다 (게스트 실측 2026-12-16) */
            style={editing ? { flex: "1 0 auto", display: "flex", minWidth: 0 } : { minWidth: 0 }}
          >
            <SceneCells
              id={c.id}
              zone={`scene-${c.id}`}
              set={it.card}
              cell={c}
              onChange={(patch) => p.onPatchCell(it, patch)}
              vert
              heights={clampHs}
              heightOf={() => 0}
              grow={editing}
              expanded={editing || more}
              typingLine={p.typing === c.id ? "" : null}
              label={cols.length > 1 ? (col) => <LineLabel dest={col.dest} /> : undefined}
              list={{
                bg: "var(--panel)",
                onOpen: () => {
                  if (useReview.getState().editing !== c.id) useReview.getState().edit(c.id, boxRef.current?.offsetHeight ?? 0);
                },
                onMore: () => useReview.getState().setMore(c.id, true),
                onDone: () => {
                  if (useReview.getState().editing === c.id) useReview.getState().edit(null);
                },
              }}
            />
            {more && !editing && (
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  data-review-less={c.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    useReview.getState().setMore(c.id, false);
                  }}
                  style={{ padding: "1px 4px", borderRadius: 5, color: "var(--ink-faint)", fontSize: "var(--text-2xs)", fontFamily: "var(--font-mono)" }}
                >
                  {t("review.less")}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** 그림 아래의 시드 — 누르면 지금 시드로 넣고 복사한다 (그림 아래 버튼 줄의 시드와 같다, `applySeed`).
 *  ★모르는 시드(서버가 뽑을 대기 칸)는 자리만 잡고 안 보인다. 안 보이는 것은 눌리지도 않는다 */
function ReviewSeed({ seed }: { seed: number | undefined }) {
  const [hot, setHot] = useState(false);
  return (
    <button
      data-review-seed
      onClick={() => seed !== undefined && applySeed(seed)}
      onPointerEnter={() => setHot(true)}
      onPointerLeave={() => setHot(false)}
      style={{
        alignSelf: "flex-start",
        border: "none",
        background: "none",
        padding: 0,
        fontFamily: "var(--font-mono)",
        fontSize: 10,
        textAlign: "left",
        cursor: "pointer",
        textDecoration: hot ? "underline" : undefined,
        color: hot ? "var(--accent-ink)" : "var(--ink-faint)",
        visibility: seed !== undefined ? undefined : "hidden",
      }}
    >
      seed {seed ?? 0}
    </button>
  );
}

function LineLabel({ dest }: { dest: string }) {
  return (
    <span style={{ width: 54, flexShrink: 0, padding: "5px 2px", fontSize: "var(--text-2xs)", color: "var(--ink-faint)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
      <DestName dest={dest} />
    </span>
  );
}

/** ★★생성을 누르면 이 씬을 다시 뽑나 — 다시이고 잠기지 않은 씬이다 (`lib/review` 의 `reviewPlan` 과 같은 규칙) */
const redoOf = (it: Item) => !!it.cell.redo && !it.cell.locked && it.files.length > 0;

/** 다시 뽑는 씬의 표시 — ★보이는 그림의 판정이 아니라 **씬**의 것이다. 통과한 그림이 보이고 있으면 초록 표시만 남아서
 *  그 씬을 다시 뽑는다는 것을 알 수 없었다 (사용자 지적 2026-12-15) */
function RedoTag() {
  const t = useI18n((s) => s.t);
  return (
    <span
      data-review-redo
      style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 4, padding: "3px 7px 3px 5px", borderRadius: 5, background: "var(--err)", color: "#fff", fontSize: "var(--text-2xs)", lineHeight: 1.2, fontWeight: "var(--w-bold)", whiteSpace: "nowrap" }}
    >
      {Icon.retry13}
      {t("review.redo")}
    </span>
  );
}

/** 통과한 그림의 표시 — 그림 오른쪽 위, 초록 원의 체크 */
function PassMark({ size, at }: { size: number; at: number }) {
  return (
    <span
      data-review-mark="ok"
      style={{
        position: "absolute",
        right: at,
        top: at,
        width: size,
        height: size,
        borderRadius: "50%",
        display: "grid",
        placeItems: "center",
        color: "#fff",
        background: "var(--ok)",
        pointerEvents: "none",
      }}
    >
      {size >= 28 ? Icon.check16 : Icon.check13}
    </span>
  );
}

/** 통과 · 다시 — ★통과는 **보이는 그림**의 것이고 다시는 **씬**의 것이라, 어느 그림을 보고 있어도 다시는 같은 상태다 (사용자 결정 2026-12-15).
 *  그래서 둘이 함께 켜질 수 있다 (통과한 그림은 두고 더 뽑는 씬) */
function JudgeButtons(p: { pass: boolean; redo: boolean; noPass?: boolean; noRedo?: boolean; onPass: () => void; onRedo: () => void }) {
  const t = useI18n((s) => s.t);
  const btn = (v: "ok" | "redo", label: string, key: string, lit: boolean, disabled: boolean | undefined, run: () => void) => {
    const col = v === "ok" ? "var(--ok)" : "var(--err)";
    // ★아이콘은 필터 줄의 일괄 버튼과 같은 것이다 (사용자 지시 2026-12-21: 버튼 글을 줄이고 아이콘으로 잇는다)
    const icon = v === "ok" ? Icon.check13 : Icon.retry13;
    return (
      <button
        data-review-judge={v}
        data-on={lit ? "" : undefined}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          run();
        }}
        style={{
          flex: 1,
          height: 28,
          borderRadius: 7,
          border: `1px solid ${lit ? col : "var(--line)"}`,
          background: lit ? `color-mix(in srgb, ${col} 22%, var(--bg))` : "var(--bg)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          fontSize: "var(--text-xs)",
          whiteSpace: "nowrap",
          opacity: disabled ? 0.35 : 1,
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          {icon}
          {label}
        </span>
        <kbd style={{ fontSize: 10, lineHeight: 1, color: "var(--ink-faint)", border: "1px solid var(--line)", borderRadius: 4, padding: "2px 4px", fontFamily: "inherit" }}>{key}</kbd>
      </button>
    );
  };
  return (
    <div style={{ display: "flex", gap: 6 }}>
      {btn("ok", t("review.pick"), "1", p.pass, p.noPass, p.onPass)}
      {btn("redo", t("review.retry"), "2", p.redo && !p.noRedo, p.noRedo, p.onRedo)}
    </div>
  );
}

/** 코멘트 — ★씬마다 하나다 (사용자 지시 2026-12-14). 다시인 씬에서만 보이고, 다시를 꺼도 지우지 않는다 */
function CommentInput({ cell, onPatch }: { cell: Slot; onPatch: (patch: Partial<Slot>) => void }) {
  const t = useI18n((s) => s.t);
  const now = cell.comment ?? "";
  return (
    <input
      key={`${cell.id}:${now}`}
      data-review-comment={cell.id}
      defaultValue={now}
      placeholder={t("review.comment")}
      onClick={(e) => e.stopPropagation()}
      onBlur={(e) => {
        const v = e.currentTarget.value.trim();
        if (v !== now) onPatch({ comment: v || undefined });
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
        else if (e.key === "Escape") {
          e.currentTarget.value = now;
          e.currentTarget.blur();
        }
      }}
      style={{ width: "100%", height: 28, borderRadius: 7, background: "var(--bg)", border: "1px solid var(--line)", padding: "0 8px", fontSize: "var(--text-xs)" }}
    />
  );
}

/** 라이트박스 — 그림을 크게 보며 판정한다. 오른쪽 칸에 그 씬의 그림 · 씬 프롬프트 · 판정 · 코멘트 · 미판정 찾기 */
function Lightbox(p: {
  it: Item;
  file: string;
  pos: number;
  total: number;
  tabName: string;
  ratio: number;
  base: string;
  ws: string;
  judgeOf: JudgeOf;
  unCount: number;
  stageRef: React.RefObject<HTMLDivElement | null>;
  wrapRef: React.RefObject<HTMLDivElement | null>;
  actions: (lb: LbProps) => React.ReactNode;
  onClose: () => void;
  onStep: (d: 1 | -1) => void;
  onPick: (f: string) => void;
  onPass: () => void;
  onRedo: () => void;
  onJump: (d: 1 | -1) => void;
  onPatchCell: (patch: Partial<Slot>) => void;
  onRemove: () => void;
}) {
  const t = useI18n((s) => s.t);
  const { it, file } = p;
  const c = it.cell;
  const k = it.files.indexOf(file);
  const rec = it.recs[k];
  const j = p.judgeOf(file);
  const js = it.files.map(p.judgeOf);
  const cols = columnsOf(it.card);
  /** 그림 자리 크기와 그림의 원래 크기 — 판정 테두리가 그림에 딱 맞게 감싸도록 그림 크기를 직접 정한다 */
  const bgRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [nat, setNat] = useState<{ file: string; w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = bgRef.current;
    if (!el) return;
    const m = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    m();
    const ro = observeSize(el, m);
    return () => ro.disconnect();
  }, []);
  const d = nat && nat.file === file ? nat : null;
  const s = d && box.w && box.h ? Math.min(box.w / d.w, box.h / d.h) : 0;
  /** 오른쪽 칸 — 보는 그림의 작은 그림이 칸 밖에 있으면 보이는 데까지만 굴린다.
   * scrollIntoView 는 overflow hidden 인 조상까지 굴리므로 이 칸의 scrollTop 만 고친다 */
  const sideRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const side = sideRef.current;
    const th = side?.querySelector<HTMLElement>(`[data-review-lb-thumb="${k}"]`);
    if (!side || !th) return;
    const gap = 8;
    const top = th.getBoundingClientRect().top - side.getBoundingClientRect().top + side.scrollTop;
    const bottom = top + th.offsetHeight;
    if (top - gap < side.scrollTop) side.scrollTop = top - gap;
    else if (bottom + gap > side.scrollTop + side.clientHeight) side.scrollTop = bottom + gap - side.clientHeight;
  }, [file, k]);
  const ovb: React.CSSProperties = {
    position: "absolute",
    padding: "3px 10px",
    borderRadius: 5,
    background: "rgba(10,14,20,0.55)",
    border: "1px solid rgba(255,255,255,0.12)",
    color: "rgba(255,255,255,0.8)",
    fontSize: "var(--text-2xs)",
  };
  const nav = (dir: 1 | -1) => {
    const off = dir < 0 ? p.pos <= 1 : p.pos >= p.total;
    return (
      <button
        data-review-lb-step={dir}
        onClick={() => p.onStep(dir)}
        style={{
          position: "absolute",
          top: "50%",
          transform: "translateY(-50%)",
          [dir < 0 ? "left" : "right"]: 12,
          width: 36,
          height: 64,
          borderRadius: 7,
          display: "grid",
          placeItems: "center",
          color: "var(--ink-soft)",
          background: "rgba(255,255,255,0.05)",
          opacity: off ? 0.25 : 1,
          cursor: off ? "default" : "pointer",
        }}
      >
        {dir < 0 ? Icon.chevL : Icon.chevR}
      </button>
    );
  };

  return (
    <div
      data-review-lb
      style={{
        position: "fixed",
        top: 34,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 50,
        background: "rgba(8,10,14,0.96)",
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr) 300px",
      }}
    >
      <div
        ref={p.stageRef}
        data-review-lb-stage
        onClick={(e) => {
          const el = e.target as HTMLElement;
          if (el === e.currentTarget || el.hasAttribute("data-lb-bg")) p.onClose();
        }}
        style={{ position: "relative", display: "grid", gridTemplateRows: "minmax(0, 1fr) auto", gap: 10, padding: "48px 60px 26px", minHeight: 0, minWidth: 0 }}
      >
        <div ref={bgRef} data-lb-bg style={{ minHeight: 0, minWidth: 0, display: "grid", placeItems: "center" }}>
          <div
            ref={p.wrapRef}
            style={{ position: "relative", borderRadius: 4, ...(s ? { width: d!.w * s, height: d!.h * s } : { width: "100%", height: "100%" }) }}
          >
            {rec && (
              <img
                src={takeSrc(rec, p.base, p.ws, false)}
                alt=""
                draggable={false}
                onLoad={(e) => setNat({ file, w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                style={{ width: "100%", height: "100%", objectFit: "contain", display: "block", borderRadius: 4 }}
              />
            )}
            {j === "ok" && <PassMark size={30} at={12} />}
          </div>
        </div>
        <div data-review-lb-actions style={{ minWidth: 0 }}>
          {p.actions({ dims: d ? { w: d.w, h: d.h } : null, onRemove: p.onRemove })}
        </div>
        <button data-review-lb-close onClick={p.onClose} style={{ ...ovb, left: 16, top: 14, display: "flex", alignItems: "center", gap: 4 }}>
          {Icon.close12}
          {t("common.close")}
        </button>
        <span style={{ ...ovb, left: "50%", top: 14, transform: "translateX(-50%)", fontFamily: "var(--font-mono)", borderColor: "transparent", background: "rgba(10,14,20,0.62)", color: "#fff", whiteSpace: "nowrap" }}>
          {pad3(it.no)} {c.name} · {p.pos} / {p.total}
        </span>
        {nav(-1)}
        {nav(1)}
      </div>

      <div ref={sideRef} data-review-lb-side style={{ background: "var(--bg)", borderLeft: "1px solid var(--line)", padding: "16px 14px", display: "flex", flexDirection: "column", gap: 10, overflow: "auto", minHeight: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "var(--text-lg)", fontWeight: "var(--w-bold)", minWidth: 0 }}>
          <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1, color: "var(--ink-soft)", background: "var(--panel)", border: "1px solid var(--line)", padding: "4px 6px", borderRadius: 5 }}>
            {pad3(it.no)}
          </span>
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</span>
          {j === "ok" && (
            <span style={{ flexShrink: 0, fontSize: "var(--text-2xs)", fontWeight: "var(--w-semi)", padding: "2px 8px", borderRadius: 5, color: "#fff", background: "var(--ok)" }}>
              {t("review.pick")}
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "var(--text-xs)", color: "var(--ink-dim)" }}>
          <span style={{ minWidth: 0 }}>
            {p.tabName} · {it.card.name}
            {it.files.length > 1 ? ` · ${k + 1}/${it.files.length}` : ""}
          </span>
          {redoOf(it) && (
            <span style={{ marginLeft: "auto", flexShrink: 0 }}>
              <RedoTag />
            </span>
          )}
        </div>
        {it.files.length > 1 && (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {it.recs.map((r, n) => (
              <button
                key={r.file}
                data-review-lb-thumb={n}
                onClick={() => p.onPick(r.file)}
                style={{ position: "relative", width: 62, aspectRatio: String(p.ratio), borderRadius: 4, opacity: n === k ? 1 : 0.5, outline: `2px solid ${n === k ? "var(--ink)" : "transparent"}`, outlineOffset: 1, background: "var(--panel)" }}
              >
                <img src={takeSrc(r, p.base, p.ws, true)} alt="" draggable={false} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block", borderRadius: 4 }} />
                {js[n] === "ok" && (
                  <span style={{ position: "absolute", right: -4, top: -4, width: 13, height: 13, borderRadius: "50%", background: "var(--ok)" }} />
                )}
              </button>
            ))}
          </div>
        )}
        <div style={{ fontSize: "var(--text-2xs)", color: "var(--ink-faint)", marginBottom: -4 }}>{t("review.prompt")}</div>
        <div style={{ border: "1px solid var(--line)", borderRadius: 5, background: "var(--panel)" }}>
          <SceneCells
            id={`lb-${c.id}`}
            zone={`review-lb-${c.id}`}
            set={it.card}
            cell={c}
            onChange={p.onPatchCell}
            vert
            heightOf={() => 0}
            expanded
            label={cols.length > 1 ? (col) => <LineLabel dest={col.dest} /> : undefined}
            list={{ bg: "var(--panel)" }}
          />
        </div>
        <JudgeButtons pass={j === "ok"} redo={!!c.redo} onPass={p.onPass} onRedo={p.onRedo} />
        {c.redo && <CommentInput cell={c} onPatch={p.onPatchCell} />}
        {p.unCount > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button data-review-lb-jump="-1" onClick={() => p.onJump(-1)} style={lbJump}>
              {Icon.chevronUp12}
              {t("review.prev")}
            </button>
            <span style={{ fontSize: "var(--text-xs)", color: "var(--ink-dim)", whiteSpace: "nowrap" }}>
              {t("review.unjudged")}
              <b style={{ color: "var(--ink)", marginLeft: 3 }}>{p.unCount}</b>
            </span>
            <button data-review-lb-jump="1" onClick={() => p.onJump(1)} style={lbJump}>
              {t("review.next")}
              {Icon.chevronDown12}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

const lbJump: React.CSSProperties = {
  flex: 1,
  height: 30,
  borderRadius: 7,
  border: "1px solid var(--accent)",
  color: "var(--ink)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 4,
  fontSize: "var(--text-xs)",
};
