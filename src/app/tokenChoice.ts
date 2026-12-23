import { t } from "../i18n";
import { api } from "../lib/backend";
import { askPick } from "../store/ask";
import { useHealth } from "../store/health";
import { useSub } from "../store/sub";
import { toast } from "../store/toast";

type Choice = { id: string; name: string; tier: number | null; anlas: number | null };

/** NAI 공홈의 등급 이름 (`tier.tablet` · `tier.scroll` · `tier.opus`, 공홈 번들 2026-12-18) */
const TIER: Record<number, string> = { 1: "Tablet", 2: "Scroll", 3: "Opus" };

/** 다중 계정 시절(3.8.9 전)에 등록한 NAI 토큰 중 **남길 하나를 고른다** (사용자 지시 2026-12-23).
 *  ★NovelAI 약관이 한 사람에게 한 계정만 허락해서 다중 계정을 걷었다. 고르기 전까지는 첫 계정을 쓴다
 *    (`backend/secretstore.py` 의 `settle_accounts`). 「나중에」를 누르면 다음 실행에서 다시 묻는다.
 *  ★어느 계정인지 이름만으로는 모를 수 있어서 등급과 Anlas 를 함께 보인다. */
export async function chooseToken(): Promise<void> {
  const { items } = await api<{ items: Choice[] }>("/api/token/choices");
  if (items.length < 2) return;
  const line = (c: Choice) =>
    c.tier == null
      ? t("settings.tokenChoiceFailed", { name: c.name })
      : t("settings.tokenChoiceLine", {
          name: c.name,
          tier: TIER[c.tier] ?? t("settings.tokenChoiceNoSub"),
          anlas: (c.anlas ?? 0).toLocaleString(),
        });
  const id = await askPick({
    title: t("settings.tokenChoice"),
    body: `${t("settings.tokenChoiceBody")}\n\n${items.map(line).join("\n")}`,
    options: items.map((c) => ({ key: c.id, label: c.name })),
    cancel: t("settings.tokenChoiceLater"),
  });
  if (!id) return;
  const r = await api<{ hasToken: boolean }>("/api/token/keep", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  });
  useHealth.getState().setHasToken(r.hasToken);
  toast(t("settings.tokenKept", { name: items.find((c) => c.id === id)?.name ?? id }));
  // ★고른 계정의 잔액으로 바꾼다. 부팅 때는 첫 계정의 것을 읽었다
  void useSub.getState().load().catch(() => {});
}
