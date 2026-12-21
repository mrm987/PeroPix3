/** ★★생성 화면의 **검수** — 씬마다 카드 한 장으로 보며 통과 · 다시를 주는 보기 (사용자 결정 2026-12-14,
 *  시안 `docs/review-mode-mockup.html`). 화면은 `panels/ReviewGrid`, 판정은 `store/workspace` 의 `selection.judge` 다.
 *
 *  ★★**통과는 그림마다, 다시는 씬마다**다 (사용자 결정 2026-12-15, 시안 `docs/review-judge-mockup.html`). 카드에는 한 장만 보이는데 다시가
 *    그림에 붙어 있으면, 다른 그림을 보는 동안 그 씬을 다시 뽑는다는 것을 알 수 없었다. 한 씬에 통과한 그림은 여럿 둘 수 있다 (바리에이션).
 *  ★`new` 는 이미 그림이 있던 씬에 새로 들어와 아직 판정하지 않은 그림이다 (`workspace` 의 `landed`).
 *  ★검수에서 생성을 누르면 **다시인 씬과 빈 씬만** 씬당 장수만큼 뽑는다. 있던 그림 · 판정 · 코멘트는 그대로 두고
 *    새 그림은 뒤에 쌓인다 — 다시는 생성해도 풀리지 않는다 (사용자 지시 2026-12-14). */
import { useFloat } from "./floatWin";
import { noteAway } from "./reviewAway";
import { newestFirst, type Rec } from "./takes";
import { usePreviews, withPreviews } from "../store/previews";
import { useReview } from "../store/review";
import { allCells, allScenes, takesOfScene, useWs, type Judge, type SceneGroup, type Slot } from "../store/workspace";

type Group = Extract<SceneGroup, { kind: "sceneGroup" }>;

/** 씬 상태 — `empty` 그림 없음 · `un` 미판정 · `redo` 다시 · `ok` 통과 */
export type SceneState = "empty" | "un" | "redo" | "ok";

/** ★검수가 지금 켜져 있나 — 큰 그림이나 씬을 앱 밖 창으로 분리해 두면 꺼진다 (검수는 둘을 한 격자로 바꾸는 보기다) */
export const reviewOn = (): boolean => {
  const live = useFloat.getState().live;
  return !!useWs.getState().spec?.review && !live.preview && !live.scene;
};
export const useReviewOn = (): boolean => {
  const on = useWs((s) => !!s.spec?.review);
  const split = useFloat((s) => !!s.live.preview || !!s.live.scene);
  return on && !split;
};

/** 검수의 그림 차례 — ★**오래된 것이 앞**이다. 다시 생성한 그림이 뒤에 쌓인다 (씬 줄은 최신이 앞이다) */
export const oldestFirst = (a: Rec, b: Rec) => newestFirst(b, a);

/** 지금 워크스페이스의 그림 전부 (미저장 포함) */
export const allTakes = (): Rec[] => {
  const s = useWs.getState();
  return withPreviews(s.records, s.current, usePreviews.getState().items);
};

/** 씬 하나의 그림 — 검수 차례 */
export function reviewTakes(all: Rec[], group: Group, cell: Slot, cells = allCells(group)): Rec[] {
  return [...takesOfScene(all, group, cells, cell)].sort(oldestFirst);
}

/** 씬 상태. ★새로 들어온 그림을 아직 판정하지 않았으면 미판정, 씬이 다시면 다시, 통과한 그림이 있으면 통과다.
 *  예전부터 있던 판정 안 한 그림은 쓰지 않는 후보로 보고 넘어간다 (통과한 그림이 하나라도 있으면 통과) */
/** ★검수 격자에서 이 씬이 머리줄만 보이나. 손으로 접거나 편 것(`Slot.fold`)이 먼저고, 없으면 **통과 접기**가 정한다 —
 *  통과한 씬이 접히되 고른 씬은 펼친 채다 (누르자마자 카드가 줄면 보던 자리가 밀린다). 고치는 씬은 부르는 쪽이 뺀다 */
export function foldedOf(cell: Slot, state: SceneState, foldOk: boolean, focused: boolean): boolean {
  return cell.fold ?? (foldOk && state === "ok" && !focused);
}

/** 접기 버튼을 누른 후의 `Slot.fold` — 통과 접기가 정하는 것과 같아지면 손으로 정한 것을 지운다 (다시 통과 접기를 따른다) */
export function foldToggled(cell: Slot, state: SceneState, foldOk: boolean, focused: boolean): boolean | undefined {
  const next = !foldedOf(cell, state, foldOk, focused);
  return next === foldedOf({ ...cell, fold: undefined }, state, foldOk, focused) ? undefined : next;
}

export function stateOf(cell: Slot, files: string[], judgeOf: (f: string) => Judge | undefined): SceneState {
  if (!files.length) return "empty";
  const js = files.map(judgeOf);
  if (js.includes("new")) return "un";
  if (cell.redo) return "redo";
  if (js.includes("ok")) return "ok";
  return "un";
}

/** ★통과 — **그림 한 장**에 준다. 이미 통과면 푼다. 주면 그 씬은 정한 것이라 「다시」와 남은 「새로」가 함께 풀린다 */
export function passTake(groupId: string, cell: Slot, files: string[], file: string): void {
  const s = useWs.getState();
  const on = s.judgeOf(file) !== "ok";
  const patch: Record<string, Judge | null> = on ? Object.fromEntries(files.filter((f) => s.judgeOf(f) === "new").map((f) => [f, null])) : {};
  s.judgeScene(groupId, cell.id, { ...patch, [file]: on ? "ok" : null }, on ? false : !!cell.redo);
}

/** ★다시 — **씬**에 준다. 통과한 그림은 그대로 둔다 (한 장은 쓰고 더 뽑는 경우). 켜져 있으면 끈다.
 *  ★새로 들어온 그림이 있으면 끄지 않고 「새로」만 뗀다 — 새 그림도 마음에 안 들어서 또 누른 것이다 */
export function redoScene(groupId: string, cell: Slot, files: string[]): void {
  const s = useWs.getState();
  const fresh = files.filter((f) => s.judgeOf(f) === "new");
  s.judgeScene(groupId, cell.id, Object.fromEntries(fresh.map((f) => [f, null])), fresh.length > 0 || !cell.redo);
}

/** 「전체 통과」 · 「전체 다시」가 보는 씬 하나 — `shown` 은 카드에 보이는 그림 (대기 칸을 보이고 있으면 `null`) */
export type BulkScene = { cell: Slot; files: string[]; shown: string | null };

/** 「전체 통과」의 대상 — 그림이 있는 씬. 대상이 다 통과면 켜진 것이다 */
const passTargets = (list: BulkScene[]) => list.filter((x) => x.files.length);
export const allPassed = (list: BulkScene[], judgeOf: (f: string) => Judge | undefined): boolean => {
  const ts = passTargets(list);
  return ts.length > 0 && ts.every((x) => stateOf(x.cell, x.files, judgeOf) === "ok");
};

/** ★★전체 통과 — 통과가 아닌 씬마다 **보이는 그림**을 통과로 준다 (한 장씩 누른 것과 같다, `passTake`). 이미 통과인 씬은 그대로다.
 *  ★다 통과면 **전부 푼다** — 대상 씬의 통과를 모두 뗀다 (사용자 지시 2026-12-18: 한 번 더 누르면 전체 해제) */
export function passAll(groupId: string, list: BulkScene[]): void {
  const s = useWs.getState();
  const ts = passTargets(list);
  if (!ts.length) return;
  const patch: Record<string, Judge | null> = {};
  const redo: Record<string, boolean> = {};
  if (allPassed(ts, s.judgeOf)) {
    for (const x of ts) {
      for (const f of x.files) if (s.judgeOf(f) === "ok") patch[f] = null;
      redo[x.cell.id] = false;
    }
  } else {
    for (const x of ts) {
      if (stateOf(x.cell, x.files, s.judgeOf) === "ok") continue;
      for (const f of x.files) if (s.judgeOf(f) === "new") patch[f] = null;
      patch[x.shown ?? defaultShown(x.files, s.judgeOf)!] = "ok";
      redo[x.cell.id] = false;
    }
  }
  s.judgeScenes(groupId, patch, redo);
}

/** 「전체 다시」의 대상 — 그림이 있고 잠기지 않은 씬 (잠긴 씬은 생성에서 빠진다, `reviewPlan`). 대상이 다 다시면 켜진 것이다 */
const redoTargets = (list: BulkScene[]) => list.filter((x) => x.files.length && !x.cell.locked);
export const allRedo = (list: BulkScene[], judgeOf: (f: string) => Judge | undefined): boolean => {
  const ts = redoTargets(list);
  return ts.length > 0 && ts.every((x) => stateOf(x.cell, x.files, judgeOf) === "redo");
};

/** ★★전체 다시 — 씬마다 「다시」를 준다 (한 장씩 누른 것과 같다, `redoScene`: 통과한 그림은 두고 「새로」만 뗀다).
 *  ★다 다시면 **전부 푼다** (사용자 지시 2026-12-18) */
export function redoAll(groupId: string, list: BulkScene[]): void {
  const s = useWs.getState();
  const ts = redoTargets(list);
  if (!ts.length) return;
  const off = allRedo(ts, s.judgeOf);
  const patch: Record<string, Judge | null> = {};
  const redo: Record<string, boolean> = {};
  for (const x of ts) {
    if (!off) for (const f of x.files) if (s.judgeOf(f) === "new") patch[f] = null;
    redo[x.cell.id] = !off;
  }
  s.judgeScenes(groupId, patch, redo);
}

/** 카드에 처음 보일 그림 — 새로 들어온 첫 그림, 없으면 통과한 첫 그림, 그것도 없으면 첫 그림 */
export function defaultShown(files: string[], judgeOf: (f: string) => Judge | undefined): string | null {
  if (!files.length) return null;
  return files.find((f) => judgeOf(f) === "new") ?? files.find((f) => judgeOf(f) === "ok") ?? files[0];
}

/** ★★검수에서 생성할 씬 — 잠기지 않은 씬 중 **다시인 씬과 빈 씬**. 생성 버튼 · 장 수 · 요금이 전부 이것을 센다 */
export function reviewPlan(group: Group, all = allTakes()): { cells: Set<string>; redo: number; empty: number } {
  const cells = allCells(group);
  const out = new Set<string>();
  let redo = 0;
  let empty = 0;
  for (const { cell } of allScenes(group)) {
    if (cell.locked) continue;
    if (!takesOfScene(all, group, cells, cell).length) {
      empty++;
      out.add(cell.id);
    } else if (cell.redo) {
      redo++;
      out.add(cell.id);
    }
  }
  return { cells: out, redo, empty };
}

/** 검수 카드 사이 · 카드 폭의 하한 — 하한보다 좁으면 씬 이름이 버튼에 밀려 안 보인다 */
export const REVIEW_GAP = 10;
export const REVIEW_CARD_MIN = 220;

/** 격자 폭 `w` 에 카드(하한 `cardW`)가 몇 열 서나 — CSS `repeat(auto-fill, minmax(cardW, 1fr))` 와 같은 셈 */
export const reviewCols = (w: number, cardW: number): number => Math.max(1, Math.floor((w + REVIEW_GAP) / (cardW + REVIEW_GAP)));

/** 딱 `cols` 열이 서는 카드 폭 하한 — ★그 열 수가 나오는 범위의 **가운데**를 준다. 끝값을 주면 창이 1px 줄어도 열이 바뀐다 */
export const cardWOfCols = (w: number, cols: number): number => {
  const hi = (w + REVIEW_GAP) / cols - REVIEW_GAP;
  const lo = (w + REVIEW_GAP) / (cols + 1) - REVIEW_GAP;
  return Math.max(REVIEW_CARD_MIN, Math.floor((hi + lo) / 2));
};

/** 생성 푸터가 그리는 동안 판정이 바뀌면 다시 그리도록 구독한다 — 검수가 꺼져 있으면 `null` */
export function useReviewPlan(): ReturnType<typeof reviewPlan> | null {
  const on = useReviewOn();
  const group = useWs((s) => s.activeSceneGroup());
  const records = useWs((s) => s.records);
  const ws = useWs((s) => s.current);
  const previews = usePreviews((s) => s.items);
  if (!on || group?.kind !== "sceneGroup") return null;
  return reviewPlan(group, withPreviews(records, ws, previews));
}

/** 위 줄 탭 하나의 **통과한 그림** — 그 탭의 씬 그룹 전부에서, 씬 그룹 · 씬 차례대로, 씬 안에서는 검수 차례(오래된 것이 앞)로.
 *  ★씬 상태가 아니라 그림의 판정을 본다 — 다시인 씬에 남겨 둔 통과 그림도 쓰는 그림이다 (`redoScene` 의 ★).
 *  「자동검열」로 보내는 것이 이것이다 (`ReviewGrid` 의 필터 줄, 사용자 지시 2026-12-21) */
export function tabPassed(tabId: string, all: Rec[]): string[] {
  const s = useWs.getState();
  const out: string[] = [];
  for (const g of s.spec?.sceneGroups ?? []) {
    if (g.kind !== "sceneGroup" || g.tabId !== tabId) continue;
    const cells = allCells(g);
    for (const cell of cells) for (const r of reviewTakes(all, g, cell, cells)) if (s.judgeOf(r.file) === "ok") out.push(r.file);
  }
  return out;
}

/** 위 줄 탭 하나의 통과한 씬 수 / 씬 수 — 그 탭의 씬 그룹 전부를 센다 */
export function tabTally(tabId: string, all: Rec[]): { ok: number; n: number } {
  const s = useWs.getState();
  let ok = 0;
  let n = 0;
  for (const g of s.spec?.sceneGroups ?? []) {
    if (g.kind !== "sceneGroup" || g.tabId !== tabId) continue;
    const cells = allCells(g);
    for (const cell of cells) {
      n++;
      if (stateOf(cell, takesOfScene(all, g, cells, cell).map((r) => r.file), s.judgeOf) === "ok") ok++;
    }
  }
  return { ok, n };
}

/** ★★그 씬들에 생성을 넣었다 — 카드가 앞의 것을 잊어 새로 들어올 첫 그림을 보인다. 큐에 넣는 곳(`store/queue` 의 `enqueue`)
 *  한 곳에서 부른다. 생성 버튼 · 앱 안 조수 · 바깥 조수(MCP)가 모두 그곳을 지난다 (사용자 요청 2026-12-16: 바깥에서 뽑은 그림도
 *  생성 버튼으로 뽑은 것처럼). 보고 있지 않은 워크스페이스면 적어 두고 열 때 한다 (`lib/reviewAway`) */
export function queuedInto(ws: string, groupId: string | null, cells: string[]): void {
  if (!groupId || !cells.length) return;
  const s = useWs.getState();
  if (ws !== s.current) return noteAway(ws, { cells });
  const g = s.spec?.sceneGroups.find((x) => x.id === groupId);
  if (g?.kind === "sceneGroup") useReview.getState().forget(clearFresh(g, new Set(cells)));
}

/** ★생성을 넣은 씬들의 「새로」 표시를 뗀다 — 이번에 들어올 그림이 새로운 것이다 (시안의 `generate`). 돌려주는 것은 그 씬들의 id */
function clearFresh(group: Group, only: Set<string>): string[] {
  const s = useWs.getState();
  const all = allTakes();
  const cells = allCells(group);
  const live = cells.filter((c) => !c.locked && only.has(c.id));
  const files = live
    .flatMap((c) => takesOfScene(all, group, cells, c).map((r) => r.file))
    .filter((f) => s.judgeOf(f) === "new");
  if (files.length) s.clearNew(files);
  s.dropRedo(group.id, live.filter((c) => c.redo && !takesOfScene(all, group, cells, c).length).map((c) => c.id));
  return live.map((c) => c.id);
}
