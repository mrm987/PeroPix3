/** **지금 누르면 얼마인가** — 화면 상태에서 Anlas 값을 낸다 (2026-08-24).
 *
 *  ★★**창구를 하나로 두려고 뽑았다.** 이 조립(모델·나가는 크기·Opus 잔량·바이브·참조·
 *    인페인트 강도)은 `GenerateFooter` 안에만 있었는데, **조수의 승인 카드도 같은 값**이
 *    필요해졌다 (자동 승인이 「Anlas 가 나가는가」로 갈린다 — 사용자 결정 2026-08-24).
 *    베껴 두면 푸터에 보이는 값과 승인 카드에 뜨는 값이 조용히 갈린다.
 *
 *  ★산식 자체는 여기 없다 — 그것은 `lib/anlas.ts` 하나다. 여기는 **어느 값을 넘기는지**만 안다.
 *  ★훅이 아니라 함수다: 화면은 그리는 중에, 액션은 아무 때나 부른다.
 */

import { anlasCost, type Cost } from "./anlas.ts";
import { sentModel } from "./naiModels.ts";
import { useGen } from "../store/gen";
import { useImageInput } from "../store/imageInput";
import { useSub } from "../store/sub";
import { allScenes, useWs } from "../store/workspace";
import { useUi } from "../store/ui";
import { usePrompt } from "../store/prompt";
import { reviewOn, reviewPlan } from "./review";

/** 지금 세트에서 **한 바퀴에 나가는 장 수** — 잠긴 씬은 빠진다.
 *
 *  ★★세는 규칙이 `gen.ts generateAll` 과 **같아야** 한다 (`!cell.locked`). 카드 잠금은 씬 잠금의 묶음이라
 *    따로 보지 않는다 (`lib/sceneCards` 의 `cardLocked`). */
export function slotsNow(): number {
  const tab = useWs.getState().activeSceneGroup();
  if (tab?.kind !== "sceneGroup") return 1;
  // ★검수에서는 다시인 그림이 있는 씬과 빈 씬만 뽑는다 (`gen.ts generateAll` 과 같은 `reviewPlan`)
  if (reviewOn()) return reviewPlan(tab).cells.size;
  return allScenes(tab).filter((x) => !x.cell.locked).length;
}

/** ★★**순차 생성 모드면 켜 둔 인물 수만큼 장이 는다** (2026-09-15). 그 모드는 인물을 한 장에
 *  모으지 않고 **한 명씩** 뽑는다 (`store/gen` 의 `parties`). 꺼져 있거나 켜진 인물이 없으면 1 이다. */
export const seqTimesNow = (): number => {
  const p = usePrompt.getState();
  return p.seqChars ? Math.max(1, p.chars.filter((c) => c.on).length) : 1;
};

/** 한 바퀴가 실제로 만드는 장 수 = 잠기지 않은 씬 × 슬롯당 장수 × (순차 모드면) 인물 수.
 *  ★★`perSlot` 을 빼먹으면 조수가 "10장"이라고 해 놓고 30장이 나간다 (시뮬레이션 구멍 B).
 *  ★★세는 자리는 **여기 하나**다 — 푸터도 조수도 이것을 부른다. 화면이 따로 곱하면
 *    「예상 > 실제」가 조용히 생긴다 (카드 잠금에서 한 번 밟은 자리다). */
export const countNow = (rounds = 1): number =>
  slotsNow() * useUi.getState().perSlot * seqTimesNow() * Math.max(1, rounds);

/** 지금 설정으로 `rounds` 바퀴 돌 때의 값. ★`free` 가 참이면 **돈이 안 나간다**. */
export function costNow(rounds = 1): Cost {
  const params = useGen.getState().params;
  const img = useImageInput.getState();
  // ★지금 워크스페이스의 **계정** 것이다 — 계정마다 티어·Opus 잔량이 다르다 (`store/sub`)
  const sub = useSub.getState().current();
  const ride = img.riding();
  // ★해상도 칸이 아니라 **나가는 크기**로 센다 (Focused 인페인트는 서버가 1MP 로 키운다)
  const size = img.costSize();
  const usage = (sub?.tier ?? 0) >= 3 ? (sub?.usage ?? null) : null;
  return anlasCost({
    // ★레퍼런스가 실리면 Medium 은 High 로 나간다 (`sentModel`)
    model: sentModel(params.model, ride.refs.length),
    width: size.width,
    height: size.height,
    steps: params.steps,
    opus: (sub?.tier ?? 0) >= 3,
    opusExhausted: !!usage?.isNegative,
    // ★★거르는 규칙은 **`riding` 하나**다 (모델 능력 · 묶음 스위치 · 낱장 스위치).
    //   여기서 다시 적으면 화면의 요금과 실제로 나가는 것이 갈린다
    uncachedVibes: ride.vibes.filter((v) => !v.encoded).length,
    activeVibes: ride.vibes.length,
    refCount: ride.refs.length,
    inpaint: img.costInpaint(),
    strength: img.costStrength(),
    count: countNow(rounds),
  });
}
