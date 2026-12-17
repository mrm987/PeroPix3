import { useI18n } from "../i18n";
import { COLOR_HEX } from "../lib/blocks";
import type { MetaPart } from "../lib/metaBlocks";

/** 메타데이터의 프롬프트 한 칸 — 블록 단위로 가를 수 있으면 블록마다 이름과 글을 나눠 보이고, 아니면 글 한 덩어리다
 *  (사용자 지시 2026-12-17: 메타데이터에도 블록 구분이 보이게).
 *
 *  ★★메타데이터를 보여 주는 자리가 셋이라 여기 하나로 뒀다: 갤러리의 그림 정보(`GalleryMeta`) · 프롬프트 보기
 *    (`ImageActions` 의 `PromptView`) · EXIF 리더. 셋이 따로 그리면 같은 그림이 자리마다 다르게 갈린다.
 *  ★가르는 것은 `lib/metaBlocks` 다. 못 가르면(구조가 없는 그림 · 맞지 않는 그림) 지금처럼 한 덩어리다.
 *  ★글꼴·크기·색은 **담는 쪽**을 따른다 (자리마다 틀이 다르다). 이름 줄만 여기서 정한다.
 *  ★`pre` 안에도 들어가므로 `span` 으로만 짓는다. */
export function MetaText({ text, parts }: { text: string; parts?: MetaPart[] }) {
  const t = useI18n((s) => s.t);
  if (!parts?.length) return <>{text}</>;
  return (
    <span data-meta-parts style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)" }}>
      {parts.map((p, i) => (
        <span key={i} data-meta-part={p.scene ? "scene" : "block"} style={{ display: "block" }}>
          {(p.label || p.scene) && (
            <span
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                marginBottom: 1,
                fontFamily: "var(--font-sans)",
                fontSize: "var(--text-2xs)",
                color: "var(--ink-faint)",
              }}
            >
              {p.color && (
                <span style={{ width: 6, height: 6, flexShrink: 0, borderRadius: "50%", background: COLOR_HEX[p.color] }} />
              )}
              {p.scene ? t("gallery.metaScene", { name: p.label }) : p.label}
            </span>
          )}
          <span style={{ display: "block" }}>{p.text}</span>
        </span>
      ))}
    </span>
  );
}
