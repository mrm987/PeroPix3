import { useI18n } from "../i18n";
import { Icon } from "../components/Icon";
import type { useRename } from "../components/useRename";
import { LineChecklist, LineHead } from "./SceneCells";
import { addLineDef, columnsOf, dropLineDef, type LineDef } from "../lib/sceneLines";
import { cardLocked } from "../lib/sceneCards";
import { pushUndo } from "../lib/undo";
import { ask } from "../store/ask";
import { useWs, type SceneCard, type Slot } from "../store/workspace";

/** ★★씬 카드 배너와 씬 머리의 **버튼** — 씬(`SceneLane`)과 검수(`ReviewGrid`)가 이것 하나를 쓴다 (사용자 지시 2026-12-14:
 *  일반 모드 씬 카드에 달린 버튼을 검수에도). 버튼은 같고 놓이는 틀만 다르다. */

export const bannerBtn: React.CSSProperties = {
  display: "grid",
  placeItems: "center",
  width: 18,
  height: 18,
  borderRadius: "var(--r-1)",
  color: "rgba(255,255,255,0.72)",
};

export const iconBtn: React.CSSProperties = {
  display: "grid",
  placeItems: "center",
  width: 17,
  height: 17,
  borderRadius: "var(--r-1)",
  color: "var(--ink-faint)",
  flexShrink: 0,
};

/** ★★줄 구성은 **카드가 정한다** (사용자 결정 2026-11-11, `lib/sceneLines`) — 더하고 · 넣을 곳을 바꾸고 · 빼는 것이 전부 카드를 고친다 */
export function useCardLines(card: SceneCard, onPatch: (patch: Partial<SceneCard>) => void) {
  const t = useI18n((s) => s.t);
  const cols = columnsOf(card);
  const addLine = (dest: string) => onPatch({ lines: addLineDef(card, dest) });
  const retarget = (col: LineDef, dest: string) =>
    col.id
      ? onPatch({ lines: (card.lines ?? []).map((l) => (l.id === col.id ? { ...l, dest } : l)) })
      : onPatch({ dest: dest === "base" ? undefined : dest });
  const removeLine = (col: LineDef) => {
    const before = { lines: card.lines, cells: card.cells };
    // ★빼면 그 줄의 블록도 씬마다 빠진다 — `Ctrl+Z` 로 줄과 블록을 함께 되돌린다
    pushUndo(t("scenes.lineRemove"), () => onPatch(before), `scene-${card.cells[0]?.id ?? card.id}`);
    onPatch(dropLineDef(card, card.cells, col.id));
  };
  /** 표 머리 대신 **배너**에서 넣을 곳을 고르나 — 칸이 하나뿐일 때 (사용자 결정 2026-11-11) */
  return { cols, single: cols.length === 1, addLine, retarget, removeLine };
}

/** 씬 카드 배너의 버튼 — 넣을 곳 · 적용 대상 추가 · 이름 바꾸기 · 켜기/끄기 · 빼기 */
export function CardBannerButtons(p: {
  card: SceneCard;
  groupId: string;
  chars: { name: string }[];
  vert?: boolean;
  /** 프롬프트를 접었나 (`useUi.lanePromptFold`) — 접으면 넣을 곳 · 적용 대상 추가가 빠진다 */
  fold?: boolean;
  rename: ReturnType<typeof useRename>;
  /** `locked` 는 그 카드의 씬을 전부 잠그거나 켠다 (`useWs.setCard`) */
  onPatch: (patch: Partial<SceneCard> & { locked?: boolean }) => void;
}) {
  const t = useI18n((s) => s.t);
  const { cols, single, addLine, retarget, removeLine } = useCardLines(p.card, p.onPatch);
  const locked = cardLocked(p.card);
  return (
    <>
      {/* ★한 칸뿐인 카드의 넣을 곳 — 「적용 대상 추가」 왼쪽 (칸이 둘 이상이면 표 머리로 옮겨 간다).
          ★★카드를 접어도 남는다 (사용자 지시 2026-12-14) */}
      {!p.fold && single && (
        /* ★누르기를 여기서 멈춘다 — 목록 항목은 버튼이 아니라서(body 에 뜨지만 React 이벤트는 이리 올라온다) 배너의 「누르면 접기」에 닿는다 */
        <span
          data-banner-dest={p.card.id}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          style={{ display: "flex", minWidth: 0, ...(p.vert ? { marginBottom: 2, writingMode: "vertical-rl" as const } : { marginRight: 2 }) }}
        >
          <LineHead banner vert={p.vert} set={p.card} col={cols[0]} chars={p.chars} onRetarget={(d) => retarget(cols[0], d)} onRemove={() => removeLine(cols[0])} />
        </span>
      )}
      {/* ★줄 추가 — 넣을 곳을 골라 카드에 줄을 더한다 (카드의 씬 전부에 빈 줄이 생긴다, `lib/sceneLines`).
          ★★카드를 접어도 남는다 (사용자 지시 2026-12-14) */}
      {!p.fold && (
        <span style={{ display: "contents" }} onClick={(e) => e.stopPropagation()}>
          <LineChecklist mark={p.card.id} set={p.card} chars={p.chars} onAdd={addLine} onRemove={removeLine} icon={Icon.lineAdd} style={bannerBtn} />
        </span>
      )}
      <button
        data-card-rename={p.card.id}
        data-tip={t("cards.rename")}
        onPointerDown={(e) => e.stopPropagation()}
        {...p.rename.btnProps}
        style={bannerBtn}
      >
        {Icon.pencil}
      </button>
      {/* ★카드 버튼은 그 카드의 **씬을 한꺼번에** 잠그고 켠다 (사용자 지시 2026-10-28: 전부 잠그고 몇 개만 켜기).
          카드가 잠겨 보이는 것은 씬이 전부 잠겼을 때뿐이라, 씬 하나를 켜면 카드 잠금이 저절로 풀린다 (`cardLocked`) */}
      <button
        data-card-lock={p.card.id}
        data-on={locked ? "" : undefined}
        disabled={!p.card.cells.length}
        onClick={(e) => {
          e.stopPropagation();
          p.onPatch({ locked: !locked });
        }}
        data-tip={t(locked ? "scenes.unlockCard" : "scenes.lockCard")}
        style={{ ...bannerBtn, color: locked ? "var(--warn)" : "rgba(255,255,255,0.72)" }}
      >
        {/* ★블록의 켜기/끄기와 **같은 모양**이다 (사용자 지시 2026-08-16) — "이번 생성에서 뺀다"는 뜻이 같으므로 생김새도 같아야 한다.
            ★잠김 = **꺼짐**이다 (자물쇠와 반대로 읽히지 않게) */}
        {locked ? Icon.dotOff : Icon.dotOn}
      </button>
      <button
        data-card-remove={p.card.id}
        /* ★★**생성물이 화면에서 사라지는 삭제는 전부 묻는다** (사용자 지시 2026-08-19).
             카드를 빼면 그 안의 씬이 통째로 빠지므로, 씬 하나를 지우는 것보다 범위가 넓다.
           ★★**그림도 함께 휴지통으로 보내고, 되돌리기는 주지 않는다** (사용자 지시 2026-08-22: *"카드는 들고있는게 많아서
             그냥 지우면 복구 안해주는 쪽으로 처리."*). 한 벌은 스토어의 `removeAt` 이다 — 여기서는 **묻기만** 한다.
             조수도 같은 함수를 부르고, 묻는 방식만 승인 카드로 다르다. */
        onClick={(e) => {
          e.stopPropagation();
          const target = { kind: "sceneCard" as const, groupId: p.groupId, cardId: p.card.id };
          void (async () => {
            const plan = useWs.getState().planRemove(target);
            if (plan.blocked) return;
            if (
              plan.files.length &&
              !(await ask({
                title: t("scenes.removeCardConfirm", { name: p.card.name, c: plan.inner, n: plan.files.length }),
                body: t("scenes.removeConfirmBody"),
                ok: t("common.delete"),
                cancel: t("common.cancel"),
              }))
            )
              return;
            await useWs.getState().removeAt(target);
          })();
        }}
        data-tip={t("scenes.removeCard")}
        style={bannerBtn}
      >
        {Icon.close12}
      </button>
    </>
  );
}

/** ★★씬 머리의 버튼 — 차례는 앱 전체에서 하나다: **이름변경 · 온오프(잠금) · 삭제** (복제는 잠금 뒤).
 *  이름변경(연필)은 이름 칸과 한 부품이라 부르는 쪽이 앞에 둔다 (`useRename` 의 ★★주) */
export function SceneButtons(p: {
  groupId: string;
  cell: Slot;
  index: number;
  /** 씬이 하나뿐이면 삭제가 없다 */
  only?: boolean;
  onPatch: (patch: Partial<Slot>) => void;
  /** 씬 복제 — 그 씬을 그대로 베껴 바로 뒤에 꽂는다 (v2 슬롯 복제) */
  onDuplicate: (from: Slot, index: number) => void;
}) {
  const t = useI18n((s) => s.t);
  const c = p.cell;
  return (
    <>
      <button
        data-scene-lock={c.id}
        onClick={(e) => {
          e.stopPropagation();
          p.onPatch({ locked: !c.locked });
        }}
        data-tip={t("slots.lock")}
        style={{ ...iconBtn, color: c.locked ? "var(--warn)" : "var(--ink-faint)" }}
      >
        {/* 블록의 켜기/끄기와 같은 모양 (카드 잠금 주석 참조) */}
        {c.locked ? Icon.dotOff : Icon.dotOn}
      </button>
      {/* ★복제 — 태그를 조금씩 바꿔 가며 비교하는 것이 씬의 쓰임이라, 베껴 놓고
          고치는 길이 있어야 한다 (v2 슬롯 머리의 복제 단추 그대로) */}
      <button
        data-scene-duplicate={c.id}
        onClick={(e) => {
          e.stopPropagation();
          p.onDuplicate(c, p.index);
        }}
        data-tip={t("slots.duplicate")}
        style={iconBtn}
      >
        {Icon.duplicate}
      </button>
      {!p.only && (
        <button
          data-scene-remove={c.id}
          /* ★★그림이 든 씬은 **묻고 지우며, 그림도 함께 휴지통으로 보낸다**
             (사용자 지시 2026-08-19 묻기 · 2026-08-22 함께 지우기). 묶는 키는 `cell_id` 다.
             ★되돌리기는 주지 않는다 — 카드 삭제와 같다. 한 벌은 스토어의 `removeAt` 이다 */
          onClick={(e) => {
            e.stopPropagation();
            const target = { kind: "scene" as const, groupId: p.groupId, cellId: c.id };
            void (async () => {
              const plan = useWs.getState().planRemove(target);
              if (plan.blocked) return;
              if (
                plan.files.length &&
                !(await ask({
                  title: t("scenes.removeConfirm", { name: c.name, n: plan.files.length }),
                  body: t("scenes.removeConfirmBody"),
                  ok: t("common.delete"),
                  cancel: t("common.cancel"),
                }))
              )
                return;
              await useWs.getState().removeAt(target);
            })();
          }}
          data-tip={t("slots.remove")}
          style={iconBtn}
        >
          {Icon.close12}
        </button>
      )}
    </>
  );
}
