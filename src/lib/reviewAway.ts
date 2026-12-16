/** 보고 있지 않은 워크스페이스에서 생긴 일 — 검수 카드가 그 워크스페이스를 **열 때** 따라잡게 적어 둔다.
 *
 *  ★계기 (사용자 요청 2026-12-16): 바깥 조수(MCP)가 뽑은 그림이 검수 카드에 바로 보여야 한다. 바깥 조수는 화면에 안 열린
 *    워크스페이스에서도 일하는데, 「새로」 판정은 화면이 든 워크스페이스에만 적을 수 있다 (그림은 나중에 서버 목록으로 온다).
 *  ★localStorage 다 — 뽑아 두고 앱을 껐다가 다음에 열어도 새 그림이 먼저 보인다.
 *  ★여는 쪽은 `store/workspace` 의 `open`, 적는 쪽은 `store/queue` 다. */
const KEY = "peropix3-review-away";
/** 워크스페이스 하나가 들고 있는 그림 수의 상한 — 안 여는 워크스페이스의 것이 끝없이 쌓이지 않게 */
const MAX = 500;

export type Away = {
  /** 생성을 넣은 씬 — 카드가 고른 그림을 잊는다 */
  cells: string[];
  /** 들어온 그림과 그 생성을 넣은 시각 */
  files: { file: string; queued_at: string }[];
};

const read = (): Record<string, Away> => {
  try {
    return (JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {}) as Record<string, Away>;
  } catch {
    return {};
  }
};
const write = (all: Record<string, Away>) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* 저장소가 막혀 있으면 이번 것만 못 따라잡는다 */
  }
};

export function noteAway(ws: string, add: Partial<Away>): void {
  if (!ws) return;
  const all = read();
  const had = all[ws] ?? { cells: [], files: [] };
  all[ws] = {
    cells: [...new Set([...had.cells, ...(add.cells ?? [])])].slice(-MAX),
    files: [...had.files, ...(add.files ?? [])].slice(-MAX),
  };
  write(all);
}

/** 적어 둔 것을 꺼내고 지운다 */
export function takeAway(ws: string): Away | null {
  const all = read();
  const it = all[ws];
  if (!it) return null;
  delete all[ws];
  write(all);
  return it;
}
