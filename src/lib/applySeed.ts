import { t } from "../i18n";
import { useGen } from "../store/gen";
import { toast } from "../store/toast";
import { copyText } from "./floatWin";

/** 그림의 시드를 **지금 시드로 넣고 복사한다** (사용자 지시 2026-08-21).
 *  그림 아래 버튼 줄(`ImageActions`)과 검수 카드(`ReviewGrid`)가 함께 쓴다.
 *  ★시드 규칙(고정/랜덤)은 건드리지 않는다. 사용자가 고른 것이다. */
export function applySeed(seed: number) {
  useGen.getState().set("seed", seed);
  void copyText(String(seed));
  toast(t("act.seedApplied", { n: seed }));
}
