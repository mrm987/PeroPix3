import { create } from "zustand";

/** 검수 화면의 보기 상태 (`panels/ReviewGrid`) — 저장하지 않는다. 판정 · 코멘트는 워크스페이스에 산다 (`lib/review`).
 *  ★고른 씬과 라이트박스에 띄운 그림은 `sceneFocus` 다 — 일반으로 돌아가도 같은 씬 · 같은 그림을 보고 있다. */
type S = {
  /** 씬 id → 카드에 보이는 그림. 없거나 사라진 그림이면 `defaultShown` */
  shown: Record<string, string>;
  /** 라이트박스가 열렸나 (띄운 그림은 `sceneFocus.file`) */
  lb: boolean;
  /** 프롬프트를 고치는 씬 — 그 카드는 그림 · 버튼을 빼고 카드 전체를 프롬프트 칸으로 쓴다 */
  editing: string | null;
  /** 고치기 전 카드 높이 — 고치는 동안 같은 높이를 지킨다 */
  editH: number;
  /** 방금 추가한 씬 — 뜨자마자 입력칸을 연다 */
  typing: string | null;
  /** 프롬프트를 다 펼친 씬 */
  more: Record<string, boolean>;
  /** 씬 카드 필터 — 그 씬 그룹에서 고른 씬 카드 (없으면 전체) */
  filter: { group: string; card: string } | null;
  /** 미판정 찾기의 강조 — 바뀔 때마다 한 번 */
  ping: number;
  setShown: (cell: string, file: string | null) => void;
  /** 그 씬들이 카드에 보일 그림을 잊는다 — 생성을 넣으면 새로 들어올 첫 그림이 보이게 (`defaultShown`) */
  forget: (cells: Iterable<string>) => void;
  setLb: (v: boolean) => void;
  edit: (cell: string | null, h?: number, typing?: boolean) => void;
  setMore: (cell: string, v: boolean) => void;
  setFilter: (f: { group: string; card: string } | null) => void;
  bump: () => void;
};

export const useReview = create<S>((set, get) => ({
  shown: {},
  lb: false,
  editing: null,
  editH: 0,
  typing: null,
  more: {},
  filter: null,
  ping: 0,
  setShown: (cell, file) => {
    const { [cell]: _old, ...rest } = get().shown;
    set({ shown: file ? { ...rest, [cell]: file } : rest });
  },
  forget: (cells) => {
    const shown = { ...get().shown };
    for (const c of cells) delete shown[c];
    set({ shown });
  },
  setLb: (v) => set({ lb: v }),
  edit: (cell, h = 0, typing = false) => set({ editing: cell, editH: cell ? h : 0, typing: cell && typing ? cell : null }),
  setMore: (cell, v) => set({ more: { ...get().more, [cell]: v } }),
  setFilter: (f) => set({ filter: f }),
  bump: () => set({ ping: get().ping + 1 }),
}));
