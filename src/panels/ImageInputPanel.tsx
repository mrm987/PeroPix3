import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { Icon } from "../components/Icon";
import { Help } from "../components/Tip";
import { ValueBox } from "../components/ValueBox";
import {
  MAX_VIBES,
  fileToBase64,
  inputOn,
  pushVibe,
  useImageInput,
  type BaseMode,
  type ImageInputStore,
  type RefMode,
} from "../store/imageInput";
import { canFocus } from "../lib/focused";
import { fitSizeToBase, modelCaps, useGen } from "../store/gen";
import { inputSrc } from "../store/tabInputs";
import { flashStyle, useFlashAt } from "../store/ui";
import { toast } from "../store/toast";
import { NAI_VIBE_EXT, isNaiVibeFile, parseNaiVibeFile } from "../lib/naiVibeFile";
import { useTauriDrop } from "../lib/dropImages";
import { api } from "../lib/backend";
import { urlToBase64 } from "../lib/findImage";
import { imgUrl } from "../lib/imgUrl";
import { useDropZone, type DragImage } from "../cards/dragStore";
import { DropVeil } from "../cards/DropVeil";
import { VibeCache } from "./VibeCache";

/** 앱 창에 떨군 파일 하나를 서버가 읽어 준다 (`POST /api/tools/read`) */
const readDropped = (path: string) =>
  api<{ name: string; text?: string; data?: string }>("/api/tools/read", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: path.split(/[\\/]/).pop() || path, path }),
  });

/** 이미지 입력 — Vibe Transfer · Precise Reference · Image2Image.
 *  ★★화면의 이름은 **공홈 용어 그대로**다: 묶음 「Reference Images」, 칸 「Image2Image」·「Vibe Transfer」·「Precise Reference」
 *    (사용자 지시 2026-12-16: *"용어가 달라서 헷갈리네 베이스 이미지가 아니고 공홈 용어대로 바꿔"*). 주석의 「베이스 이미지」는 Image2Image·인페인트에 거는 그림이다.
 *
 *  ★v2 의 `Vibe / Character Ref` 절과 베이스 이미지 절을 옮긴 것이다
 *    (index.html:8998-9063 · 18362-18700). 값·범위·배타 규칙은 **원문 그대로**다. */
export function ImageInputPanel({
  store = useImageInput,
  model: own,
  refsOnly = false,
}: {
  /** 어느 한 벌을 보이나. 없으면 생성 모드 것. 만화 캔버스는 자기 것을 준다 (`editor/cutGen` 의 `useComicInput`) */
  store?: ImageInputStore;
  /** 그 한 벌이 따르는 모델. 없으면 생성 옵션의 모델 */
  model?: string;
  /** Vibe · Precise Reference 만 (만화 캔버스는 베이스 그림을 안 쓴다. 컷 인페인트가 그 자리다) */
  refsOnly?: boolean;
} = {}) {
  const t = useI18n((s) => s.t);
  const s = store();
  const genModel = useGen((g) => g.params.model);
  const model = own ?? genModel;
  const cap = modelCaps(model);
  const [cache, setCache] = useState(false);

  /** ★서버에 구워 둔 인코딩이 있으면 「구워 둠」이 뜨고 비용에서도 빠진다.
   *
   *  ★여기 두는 것이 맞다 — 이 절과 모델 고르기가 **같은 패널**에 있어서, 패널이 접혀 있는
   *    동안에는 물어볼 것이 바뀔 수도 없다 (패널은 접히면 언마운트된다).
   *  ★딸림값은 **바뀌면 다시 물어야 하는 것**만 적는다. `s.vibes` 자체를 넣으면 답을 받아
   *    `encoded` 를 채우는 순간 배열이 새로 만들어져 무한히 돌게 된다. */
  const vibeKey = s.vibes.map((v) => `${v.image.slice(0, 40)}:${v.image.length}:${v.info_extracted}`).join("|");
  useEffect(() => {
    void store.getState().syncVibeCache();
  }, [vibeKey, model, store]);

  /** 밖에서 가져온 바이브 파일 한 장 */
  const importVibeText = (text: string, name: string) => {
    try {
      const v = parseNaiVibeFile(text, name);
      if (!pushVibe(v, store)) {
        toast(t("imgIn.vibeFull", { n: MAX_VIBES }), "warn");
        return;
      }
      toast(v.encoded ? t("imgIn.vibeFileCached") : t("imgIn.vibeFileAdded"));
    } catch {
      toast(t("imgIn.vibeFileBad"), "warn");
    }
  };
  const importVibeFile = async (f: File) => importVibeText(await f.text(), f.name);
  /** ★앱 창에 떨군 것은 **경로**로 온다 — 서버가 읽어 준다 (`lib/dropImages.ts` 머리 주석).
   *  그림이면 그대로 바이브로, `.naiv4vibe` 면 안의 인코딩까지 들여온다. */
  const addDroppedPath = async (path: string) => {
    try {
      const r = await readDropped(path);
      if (r.text !== undefined) return importVibeText(r.text, r.name);
      if (r.data) s.addVibe(r.data, r.name);
    } catch {
      toast(t("imgIn.vibeFileBad"), "warn");
    }
  };
  /** 참조·베이스도 같은 경로로 받는다. 그림만 오므로 `data` 하나면 된다 */
  const addRefPath = async (path: string) => {
    const r = await readDropped(path).catch(() => null);
    if (!r?.data) {
      toast(t("imgIn.dropBad"), "warn");
      return;
    }
    s.addRef({
      image: r.data,
      name: r.name,
      mode: "character&style",
      strength: 1,
      fidelity: 1,
    });
  };
  const addBasePath = async (path: string) => {
    const r = await readDropped(path).catch(() => null);
    if (!r?.data) {
      toast(t("imgIn.dropBad"), "warn");
      return;
    }
    s.setBase(r.data, r.name);
    await fitSizeToBase(r.data);
  };
  /** 씬·큰 그림에서 끌어온 한 장의 바이트와 이름. 저장된 그림은 원본을 받아 오고,
   *  미저장은 끌 때 실어 온 data URL 이 곧 그림 전체다 (`SceneLane` 의 `takeSrc`) */
  const dragged = async (img: DragImage, unsaved: boolean) =>
    unsaved
      ? { data: img.url.split(",")[1] ?? "", name: t("scenes.unsaved") }
      : {
          data: await urlToBase64(imgUrl(useGen.getState().base, img.ws, img.file, img.v)),
          name: img.file.split("/").pop() || img.file,
        };
  const dropBase = async (img: DragImage, unsaved: boolean) => {
    try {
      const g = await dragged(img, unsaved);
      s.setBase(g.data, g.name);
      // ★해상도를 그림에 맞춘다. 밖에서 떨군 그림을 베이스로 걸 때와 같다 (`app/DropImport` 의 `asBase`)
      await fitSizeToBase(g.data);
    } catch (e) {
      toast(String(e), "warn");
    }
  };
  /** ★꺼 둔 섹션에 놓아도 켠다. 밖에서 떨군 그림을 레퍼런스로 넣을 때와 같다 (`app/DropImport` 의 `asRef`) */
  const dropRef = async (img: DragImage, unsaved: boolean) => {
    try {
      const g = await dragged(img, unsaved);
      s.setRefOn(true);
      s.addRef({ image: g.data, name: g.name, mode: "character&style", strength: 1, fidelity: 1 });
    } catch (e) {
      toast(String(e), "warn");
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-5)" }}>
      {/* ★★**그 모델이 지원하는 것만 보여 준다** (사용자 지시 2026-08-21).
          V5 는 Vibe Transfer 가 없다 (공홈 FAQ: "post-launch additions". Precise Reference 는 2026-11 에 들어왔다).
          담아 둔 그림은 **지우지 않는다** — 모델을 되돌리면 그대로 돌아온다. 보내는 쪽도
          같은 능력표로 막으므로(`backend/nai.py` `caps`) 숨은 값이 몰래 나가지 않는다. */}
      {cap.vibe && (
      <Section
        label={t("imgIn.vibe")}
        help={t("imgIn.vibeHint")}
        on={s.vibeOn}
        onToggle={s.setVibeOn}
        data-sec="vibe"
      >
        {/* ★공홈에도 같은 토글이 있다 (기본 켜짐). 켜져 있고 강도 합이 1을 넘으면 나눠서 보낸다 */}
        <Check
          label={t("imgIn.normalize")}
          data-tip={t("imgIn.normalizeHint")}
          checked={s.normalizeVibe}
          onChange={s.setNormalizeVibe}
          data-vibe-normalize={s.normalizeVibe ? "on" : "off"}
        />
        {s.vibes.map((v, i) => (
          <Card
            key={i}
            src={inputSrc(v.image)}
            name={v.name}
            badge={v.encoded ? t("imgIn.cached") : ""}
            on={v.on !== false}
            onToggle={() => s.patchVibe(i, { on: v.on === false })}
            onRemove={() => s.removeVibe(i)}
            data-vibe={i}
          >
            <Slide
              label={t("imgIn.refStrength")}
              value={v.strength}
              min={0}
              max={1}
              step={0.05}
              onChange={(x) => s.patchVibe(i, { strength: x })}
            />
            {/* ★정보 추출은 인코딩 캐시의 **키**다 — 바꾸면 다시 굽는다(유료). 그래서 눈에 보이게 둔다 */}
            <Slide
              label={t("imgIn.info")}
              value={v.info_extracted}
              min={0.01}
              max={1}
              step={0.01}
              onChange={(x) => s.patchVibe(i, { info_extracted: x })}
            />
          </Card>
        ))}
        <div style={{ display: "flex", gap: "var(--sp-2)" }}>
          {/* ★NAI 가 내보낸 `.naiv4vibe` 도 받는다 — 안에 구워 둔 인코딩이 들어 있어
              그대로 쓰면 Anlas 가 안 나간다 (v2 index.html:22758-22830) */}
          <Pick
            label={t("imgIn.vibeAdd")}
            disabled={s.vibes.length >= MAX_VIBES}
            accept={`image/*,${NAI_VIBE_EXT}`}
            takes={(f) => f.type.startsWith("image/") || isNaiVibeFile(f.name)}
            dropExt={/\.(png|jpe?g|webp|naiv4vibe)$/i}
            data-add="vibe"
            onFile={async (f) => {
              if (isNaiVibeFile(f.name)) return importVibeFile(f);
              s.addVibe(await fileToBase64(f), f.name);
            }}
            onPath={addDroppedPath}
          />
          {/* ★구워 둔 것에서 꺼내 쓰면 **돈이 안 나간다** (인코딩은 바이브당 2 Anlas) */}
          <button
            data-vibe-cache-open
            onClick={() => setCache(true)}
            data-tip={t("imgIn.cacheTitle")}
            style={{ ...box, flexShrink: 0, color: "var(--ink-soft)" }}
          >
            {Icon.duplicate}
          </button>
        </div>
      </Section>
      )}

      {cap.char_ref && (
      <DropSlot id="ref" label={t("imgIn.dropRef")} onImage={dropRef}>
      <Section label={t("imgIn.ref")} help={t("imgIn.refHint")} on={s.refOn} onToggle={s.setRefOn} data-sec="ref" flashKey="ref">
        {/* ★켜 둔 것이 안 나가는 까닭은 **지금 상태**라 적어 둔다 (공홈도 같은 두 줄을 띄운다).
            인페인트에 레퍼런스를 못 받는 모델(V5) · Outfit 을 못 받는 모델(V4.5) */}
        {s.refOn && s.refs.some(inputOn) && s.refsMasked() && (
          <span data-ref-masked style={note}>{t("imgIn.refMasked")}</span>
        )}
        {!s.refCaps().outfit_refs && s.refs.some((r) => inputOn(r) && r.mode === "costume") && (
          <span data-ref-outfit-skip style={note}>{t("imgIn.refOutfitSkip")}</span>
        )}
        {s.refs.map((r, i) => {
          // ★드롭다운에는 **갈래**가 보인다. 「Prefer same outfit」 이 만드는 두 값은 그 갈래로 보인다 (공홈과 같다)
          const kind = r.mode === "character&style_anyoutfit" ? "character&style" : r.mode === "character_mainoutfit" ? "character" : r.mode;
          return (
          <Card
            key={i}
            src={inputSrc(r.image)}
            name={r.name}
            on={r.on !== false}
            onToggle={() => s.patchRef(i, { on: r.on === false })}
            onRemove={() => s.removeRef(i)}
            data-ref={i}
          >
            <select
              value={kind}
              data-ref-mode={i}
              onChange={(e) => s.patchRef(i, { mode: e.target.value as RefMode })}
              style={box}
            >
              <option value="character&style">{t("imgIn.modeCharStyle")}</option>
              <option value="character">{t("imgIn.modeChar")}</option>
              <option value="style">{t("imgIn.modeStyle")}</option>
              {/* ★Outfit 은 받는 모델에서만 고른다. 고른 채 모델을 바꿨으면 그 값이 보이게 남긴다 (위에서 빠진다고 알린다) */}
              {(cap.outfit_refs || r.mode === "costume") && <option value="costume">{t("imgIn.modeCostume")}</option>}
            </select>
            {/* ★켜면 Character & Style 은 기본 갈래, Character 는 `character_mainoutfit` 이다 (공홈 그대로) */}
            {cap.outfit_refs && (kind === "character&style" || kind === "character") && (
              <Check
                label={t("imgIn.sameOutfit")}
                checked={r.mode === "character&style" || r.mode === "character_mainoutfit"}
                onChange={(v) =>
                  s.patchRef(i, {
                    mode: kind === "character&style"
                      ? (v ? "character&style" : "character&style_anyoutfit")
                      : (v ? "character_mainoutfit" : "character"),
                  })
                }
                data-ref-outfit={i}
              />
            )}
            {/* ★값을 누르면 직접 입력이 된다. 슬라이더 끝은 모델이 정하고(V4.5 1 · V5 5) **넘겨 넣을 수 있다**
                (v2 `.clickable-value`, index.html:18833-18866). 그쪽도 슬라이더만 클램프하고
                실제 값은 그대로 두었다. ★끝이 1 보다 크면 가운데가 1 이다 (공홈 `midpoint: 1`) */}
            <Slide
              label={t("imgIn.refStrength")}
              value={r.strength}
              min={0}
              max={cap.char_ref_strength_max}
              mid={cap.char_ref_strength_max > 1 ? 1 : undefined}
              step={0.05}
              editable
              onChange={(x) => s.patchRef(i, { strength: x })}
              data-ref-strength={i}
            />
            {/* ★Fidelity 를 못 받는 모델(V5)은 칸을 안 낸다. 서버가 1 로 보낸다 */}
            {cap.char_ref_fidelity && (
            <Slide
              label={t("imgIn.fidelity")}
              value={r.fidelity}
              min={0}
              max={1}
              step={0.05}
              editable
              onChange={(x) => s.patchRef(i, { fidelity: x })}
            />
            )}
          </Card>
          );
        })}
        <Pick
          label={t("imgIn.refAdd")}
          data-add="ref"
          onFile={async (f) => {
            // ★원본 그대로 넣는다. 모델에 맞게 다듬는 것은 서버다 (`PreciseRef.image`)
            s.addRef({
              image: await fileToBase64(f),
              name: f.name,
              mode: "character&style",
              strength: 1,
              fidelity: 1,
            });
          }}
          onPath={addRefPath}
        />
      </Section>
      </DropSlot>
      )}

      {!refsOnly && (
      <DropSlot id="base" label={t("imgIn.dropBase")} onImage={dropBase}>
      <Section label={t("imgIn.i2i")} data-sec="base" flashKey="base">
        {s.baseImage ? (
          <Card
            src={inputSrc(s.baseImage)}
            name={s.baseName}
            mask={s.baseMode === "inpaint" ? s.baseMask : ""}
            onRemove={s.clearBase}
            data-base
          >
            <div style={{ display: "flex", gap: "var(--sp-2)" }}>
              {(["img2img", "inpaint"] as BaseMode[]).map((m) => (
                <button
                  key={m}
                  data-base-mode={m}
                  onClick={() => s.patchBase({ baseMode: m })}
                  style={{
                    ...box,
                    flex: 1,
                    background: s.baseMode === m ? "var(--accent)" : "var(--panel)",
                    color: s.baseMode === m ? "var(--accent-on)" : "var(--ink-soft)",
                  }}
                >
                  {t(m === "img2img" ? "imgIn.i2i" : "imgIn.inpaint")}
                </button>
              ))}
            </div>
            {/* ★강도는 **모드마다 다른 값**이다 (v2 `currentBaseStrength`, index.html:23348).
                기본값도 다르고(0.7 / 1) 나가는 필드도 다르다 — 하나로 합치면 모드를 오갈 때
                값이 서로 샌다. 인페인트 쪽은 1 이 「마스크 영역 완전 재생성」이라 1 까지 간다. */}
            {s.baseMode === "inpaint" ? (
              <Slide
                label={t("imgIn.strength")}
                value={s.baseInpaintStrength}
                min={0.01}
                max={1}
                step={0.01}
                onChange={(x) => s.patchBase({ baseInpaintStrength: x })}
                data-base-strength="inpaint"
                help={t("imgIn.inpaintStrengthHint")}
              />
            ) : (
              // ★범위는 v2 그대로다 (`baseImageStrength`, index.html:9249 · 0~1 step .05).
              //   사용자 결정 2026-08-18: 조용히 바뀌어 있던 것을 되돌린다.
              <Slide
                label={t("imgIn.strength")}
                value={s.baseStrength}
                min={0}
                max={1}
                step={0.05}
                onChange={(x) => s.patchBase({ baseStrength: x })}
                data-base-strength="img2img"
              />
            )}
            {/* ★노이즈는 i2i 에만 붙는다 — 인페인트에는 NAI 가 안 받는다 (nai.py) */}
            {s.baseMode === "img2img" && (
              // ★step 도 v2 그대로 .05 다 (`baseImageNoise`, index.html:9253)
              <Slide
                label={t("imgIn.noise")}
                value={s.baseNoise}
                min={0}
                max={1}
                step={0.05}
                onChange={(x) => s.patchBase({ baseNoise: x })}
              />
            )}
            {s.baseMode === "inpaint" && (
              <>
                {/* ★칠하기는 **가운데 화면**에서 한다 (모달이 아니다). 그동안 왼쪽 아래
                    생성 버튼이 「인페인트」가 된다 */}
                <button
                  data-mask-open
                  onClick={() => s.startEdit()}
                  style={{
                    ...box,
                    width: "100%",
                    background: s.editing ? "var(--accent)" : "var(--panel)",
                    color: s.editing ? "var(--accent-on)" : "var(--ink-soft)",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--sp-2)" }}>
                    {Icon.brush}
                    {t("imgIn.mask")}
                  </span>
                </button>
                <FocusedToggle />
              </>
            )}
          </Card>
        ) : (
          <>
            {/* ★「그림을 놓거나 골라…」 같은 안내는 없다 — 쓰는 사람이 아는 것이다
                (사용자 지시 2026-08-19) */}
            <Pick
              label={t("imgIn.basePick")}
              data-add="base"
              onFile={async (f) => {
                const b64 = await fileToBase64(f);
                s.setBase(b64, f.name);
                await fitSizeToBase(b64);
              }}
              onPath={addBasePath}
            />
          </>
        )}
      </Section>
      </DropSlot>
      )}

      {cache && <VibeCache store={store} onClose={() => setCache(false)} />}
    </div>
  );
}

/** Focused Inpainting 스위치. 무엇을 하는 기능인지는 `lib/focused.ts` 머리 주석에 있다.
 *
 *  ★**끌 수 있게 둔다.** 큰 그림에서는 켜진 채로 시작하지만, 사각형보다 넓게 고치고 싶으면
 *    끄고 해상도를 올리는 길이 있어야 한다 (사용자 지시 2026-08-13).
 *  ★★**감추지 않는다** (사용자 지시 2026-08-20: *"기능을 아예 감추면 버그같음.
 *    보이는데 비활성화하고 이유를 보여줘야지"*). 예전에는 워크스페이스 파일이 아니면
 *    통째로 안 그렸는데, 그림을 갤러리에서 넣었는지 파일에서 넣었는지로 **UI 가 사라지니**
 *    고장으로 보였다. 출처 조건은 아예 없어졌다 (서버가 보낸 그림에서 자른다) —
 *    이제 못 켜는 경우는 **1MP 이하** 하나뿐이고, 그때는 흐리게 두고 이유를 적는다. */
function FocusedToggle() {
  const t = useI18n((s) => s.t);
  const s = useImageInput();
  const big = !!s.baseSize && canFocus(s.baseSize.w, s.baseSize.h);
  const on = s.focused && big;
  // 크기를 아직 재는 중이면 이유를 못 적는다 (곧 값이 온다) — 그 순간만 흐리게 둔다
  const why = s.baseSize && !big ? t("focus.tooSmall") : "";
  return (
    <div
      data-focused={on ? "on" : "off"}
      onClick={() => big && s.setFocused(!s.focused)}
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: "var(--sp-3)",
        padding: "var(--sp-2)",
        borderRadius: "var(--r-2)",
        border: `1px solid ${on ? "var(--accent)" : "var(--line)"}`,
        background: on ? "var(--accent-bg, var(--panel))" : "var(--panel)",
        opacity: big ? 1 : 0.5,
        cursor: big ? "pointer" : "default",
      }}
    >
      <span
        style={{
          flexShrink: 0,
          width: 30,
          height: 17,
          marginTop: 1,
          borderRadius: 9,
          background: on ? "var(--accent)" : "var(--line-strong, var(--line))",
          position: "relative",
          transition: "background 120ms",
        }}
      >
        <span
          style={{
            position: "absolute",
            top: 2,
            left: on ? 15 : 2,
            width: 13,
            height: 13,
            borderRadius: "50%",
            background: "var(--surface)",
            transition: "left 120ms",
          }}
        />
      </span>
      <span style={{ minWidth: 0 }}>
        <span style={{ display: "flex", alignItems: "center", gap: "var(--sp-2)", fontSize: "var(--text-xs)" }}>
          Focused Inpainting
          {/* ★설명 줄을 걷었다 (사용자 지시 2026-08-19) — 켬/끔 상태가 스위치에 이미 보이고,
              무엇을 하는 기능인지는 이 `?` 하나로 족하다 */}
          <Help tip={t("focus.help")} />
        </span>
        {/* ★★**못 켜는 이유는 그 자리에 적는다** — 흐리기만 하면 고장으로 읽힌다 */}
        {why && (
          <span
            data-focused-why
            style={{ display: "block", marginTop: 2, fontSize: "var(--text-2xs)", color: "var(--ink-faint)", lineHeight: 1.45 }}
          >
            {why}
          </span>
        )}
      </span>
    </div>
  );
}

const box: React.CSSProperties = {
  background: "var(--panel)",
  border: "1px solid var(--line)",
  borderRadius: "var(--r-2)",
  padding: "var(--sp-2) var(--sp-3)",
  fontSize: "var(--text-xs)",
};

/** 켜 둔 것이 안 나가는 까닭 한 줄 (지금 상태를 말하는 줄) */
const note: React.CSSProperties = { fontSize: "var(--text-2xs)", color: "var(--ink-faint)", lineHeight: 1.45 };

/** 썸네일 위의 마스크. **칠한 자리만** 편집기와 같은 빨강으로 얹는다.
 *
 *  ★마스크는 순흑백 PNG 라(검정=유지) 그대로 얹으면 그림을 통째로 덮는다. 흰 칸만
 *    남기고 나머지는 투명으로 바꿔야 하는데, `mask-mode: luminance` 는 브라우저마다
 *    다르므로 **판에 직접 그려** 확실하게 한다 (38px 짜리라 값싸다).
 *  ★자르기는 `object-fit: cover` 와 같은 규칙이다 — 아래 그림과 어긋나면 안 된다. */
function MaskOverlay({ mask }: { mask: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const cx = cv.getContext("2d");
    if (!cx) return;
    cx.clearRect(0, 0, cv.width, cv.height);
    if (!mask) return;
    const im = new Image();
    im.onload = () => {
      const k = Math.max(cv.width / im.width, cv.height / im.height);
      const dw = im.width * k;
      const dh = im.height * k;
      cx.drawImage(im, (cv.width - dw) / 2, (cv.height - dh) / 2, dw, dh);
      const d = cx.getImageData(0, 0, cv.width, cv.height);
      for (let i = 0; i < d.data.length; i += 4) {
        // 줄여 그리느라 회색이 섞이므로 가운데에서 자른다
        const on = d.data[i] > 128;
        d.data[i] = 255;
        d.data[i + 1] = 64;
        d.data[i + 2] = 96;
        d.data[i + 3] = on ? 150 : 0;
      }
      cx.putImageData(d, 0, 0);
    };
    // ★픽셀을 읽으므로 다른 오리진(백엔드)의 그림은 이것이 있어야 한다
    im.crossOrigin = "anonymous";
    im.src = inputSrc(mask);
  }, [mask]);
  return (
    <canvas
      ref={ref}
      data-base-mask
      width={76}
      height={76}
      style={{
        position: "absolute",
        inset: 0,
        width: 38,
        height: 38,
        borderRadius: "var(--r-1)",
        pointerEvents: "none",
      }}
    />
  );
}

/** 켬/끔이 있는 절. `on` 을 안 주면 늘 열려 있는 절이다 (베이스 이미지) */
function Section({
  label,
  on,
  onToggle,
  flashKey,
  help,
  children,
  ...rest
}: {
  label: string;
  on?: boolean;
  onToggle?: (v: boolean) => void;
  /** 방금 이 자리가 바뀌었으면 강조한다 (`useUi.reveal`) */
  flashKey?: string;
  /** ★설명은 **라벨 옆 `?`** 로만 나온다 (사용자 지시 2026-08-19) — 화면에 펼쳐 두지 않는다 */
  help?: string;
  children: React.ReactNode;
} & Record<string, unknown>) {
  const f = useFlashAt<HTMLDivElement>(flashKey ?? "");
  return (
    <div
      ref={f.ref}
      style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)", ...flashStyle(!!flashKey && f.on) }}
      {...rest}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "var(--sp-3)" }}>
        <span style={{ fontSize: "var(--text-xs)", fontWeight: "var(--w-semi)", color: "var(--ink-soft)" }}>
          {label}
        </span>
        {help && <Help tip={help} />}
        {onToggle && (
          <label style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: "var(--sp-2)" }}>
            <input
              type="checkbox"
              checked={!!on}
              data-sec-on={label}
              onChange={(e) => onToggle(e.target.checked)}
            />
          </label>
        )}
      </div>
      {(on === undefined || on) && children}
    </div>
  );
}

/** 이미지 입력 칸들의 드롭존 id 앞머리. 접어 둔 묶음을 끌기 동안 펴 준 쪽이 「여기 놓였나」를 이것으로 본다 (`OptionsPanel`) */
export const INPUT_ZONE = "image-input";

/** 씬·큰 그림에서 끌어온 그림을 받는 칸 (저장된 그림 `image` · 미저장 `imageInput`).
 *  ★받는 자리는 그 절 전체다. 표시는 앱의 공통 양식이고(`cards/DropVeil`), 어둠 위로 올리는 것은
 *    이 칸이 아니라 묶음 전체다 (`OptionsPanel` 의 `opt-img` 에 `spot`). */
function DropSlot({
  id,
  label,
  onImage,
  children,
}: {
  id: string;
  label: string;
  onImage: (img: DragImage, unsaved: boolean) => void;
  children: React.ReactNode;
}) {
  const z = useDropZone({
    id: `${INPUT_ZONE}-${id}`,
    kind: ["image", "imageInput"],
    dir: "image",
    prio: 5,
    onDrop: (d) => d.img && onImage(d.img, d.kind === "imageInput"),
  });
  return (
    <div ref={z.ref} style={{ position: "relative" }}>
      {children}
      {z.active && <DropVeil over={z.over} label={label} name={`input-${id}`} />}
    </div>
  );
}

/** 그림 한 장 + 그 그림의 값들 */
function Card({
  src,
  name,
  badge,
  mask,
  on,
  onToggle,
  onRemove,
  children,
  ...rest
}: {
  src: string;
  name: string;
  badge?: string;
  /** 칠해 둔 마스크 (base64). 있으면 **썸네일 위에 그대로 겹쳐** 보여 준다
   *  (사용자 지시 2026-08-19) — 「마스크 있음」 같은 글자보다 어디를 칠했는지가 중요하다 */
  mask?: string;
  /** ★★**이 한 장을 쓰나** (사용자 지시 2026-09-21). 안 주면 켜고 끄는 자리가 없다
   *  (베이스 그림은 한 장뿐이라 끄는 것이 곧 빼는 것이다). */
  on?: boolean;
  onToggle?: () => void;
  onRemove: () => void;
  children: React.ReactNode;
} & Record<string, unknown>) {
  const t = useI18n((s) => s.t);
  const off = onToggle && on === false;
  return (
    <div
      style={{
        border: "1px solid var(--line)",
        borderRadius: "var(--r-2)",
        padding: "var(--sp-2)",
        display: "flex",
        flexDirection: "column",
        gap: "var(--sp-2)",
        background: "var(--surface)",
        // ★꺼진 것은 **흐리게** — 프롬프트 블록과 같은 표시다 (`blocks/BlockRow`)
        opacity: off ? 0.45 : 1,
      }}
      {...rest}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "var(--sp-2)" }}>
        <span style={{ position: "relative", width: 38, height: 38, flexShrink: 0, display: "block" }}>
          <img
            src={src}
            alt=""
            style={{ width: 38, height: 38, objectFit: "cover", borderRadius: "var(--r-1)", display: "block" }}
          />
          {mask && <MaskOverlay mask={mask} />}
        </span>
        <span
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: "var(--text-2xs)",
            color: "var(--ink-soft)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {name}
        </span>
        {badge && (
          <span style={{ fontSize: "var(--text-3xs, 10px)", color: "var(--ok, var(--accent))" }}>{badge}</span>
        )}
        {/* ★★**프롬프트 블록과 같은 점 단추**다 (`blocks/BlockRow` 의 `data-block-on`) —
            같은 「하나씩 켜고 끄기」라 생김새도 조작도 같아야 한다.
            ★차례도 앱 전체와 같다: 켜고끄기 다음이 삭제다. */}
        {onToggle && (
          <button
            data-input-on={on === false ? undefined : ""}
            onClick={onToggle}
            data-tip={on === false ? t("imgIn.itemOn") : t("imgIn.itemOff")}
            style={{ color: "var(--ink-faint)", display: "grid" }}
          >
            {on === false ? Icon.dotOff : Icon.dotOn}
          </button>
        )}
        <button onClick={onRemove} data-tip={t("imgIn.baseClear")} style={{ color: "var(--ink-faint)", display: "grid" }}>
          {Icon.close}
        </button>
      </div>
      {children}
    </div>
  );
}

/** 켬/끔 한 줄. ★네모는 입력요소 그대로 쓴다 (글자 아이콘을 만들지 않는다) */
function Check({
  label,
  title,
  checked,
  onChange,
  ...rest
}: {
  label: string;
  title?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
} & Record<string, unknown>) {
  return (
    <label
      data-tip={title}
      style={{
        // ★★**글자 끝까지만** 누를 자리다 (사용자 지적 2026-08-21). `display: flex` 는 줄을
        //   가득 채워서, 오른쪽 빈 곳을 눌러도 켜졌다 — 무엇을 누른 건지 알 수 없다.
        //   `inline-flex` + `alignSelf` 로 **내용만큼만** 차지하게 한다.
        display: "inline-flex",
        alignSelf: "flex-start",
        alignItems: "center",
        gap: "var(--sp-2)",
        fontSize: "var(--text-2xs)",
        color: "var(--ink-dim)",
        cursor: "pointer",
      }}
      {...rest}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ flexShrink: 0 }}
      />
      {label}
    </label>
  );
}

function Slide({
  label,
  value,
  min,
  max,
  step,
  mid,
  onChange,
  editable,
  help,
  ...rest
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  /** ★손잡이 가운데에 올 값 — 있으면 앞 절반이 `min`~`mid`, 뒤 절반이 `mid`~`max` 다 (공홈 슬라이더의 `midpoint`) */
  mid?: number;
  step: number;
  onChange: (v: number) => void;
  /** 값을 눌러 **슬라이더 범위 밖의 수**를 직접 넣을 수 있게 한다 (v2 `.clickable-value`) */
  editable?: boolean;
  /** 그 값이 무엇을 하는지 — 라벨 옆 `?` 에 든다 */
  help?: string;
} & Record<string, unknown>) {
  const split = mid !== undefined && mid > min && mid < max;
  const toPos = (v: number) => (v <= mid! ? ((v - min) / (mid! - min)) * 100 : 100 + ((v - mid!) / (max - mid!)) * 100);
  const fromPos = (t: number) => {
    const v = t <= 100 ? min + (t / 100) * (mid! - min) : mid! + ((t - 100) / 100) * (max - mid!);
    return Number((Math.round(v / step) * step).toFixed(4));
  };
  return (
    <label
      {...rest}
      style={{ display: "flex", alignItems: "center", gap: "var(--sp-2)", fontSize: "var(--text-2xs)" }}
    >
      <span style={{ width: 54, color: "var(--ink-faint)", display: "inline-flex", alignItems: "center", gap: 3 }}>
        {label}
        {help && <Help tip={help} />}
      </span>
      {split ? (
        <input
          type="range"
          // ★0~200 자리를 값으로 옮긴다 (공홈과 같은 식). 값은 `step` 으로 반올림한다
          value={toPos(Math.min(max, Math.max(min, value)))}
          min={0}
          max={200}
          step={1}
          onChange={(e) => onChange(fromPos(Number(e.target.value)))}
          style={{ flex: 1 }}
        />
      ) : (
      <input
        type="range"
        // ★손잡이는 범위 안에 묶는다. 값이 1 을 넘어도 슬라이더는 끝에 선다 (v2 와 같다)
        value={Math.min(max, Math.max(min, value))}
        min={min}
        max={max}
        step={step}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ flex: 1 }}
      />
      )}
      {editable ? (
        <ValueBox value={value} step={step} onCommit={onChange} />
      ) : (
        <span style={{ width: 30, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{value}</span>
      )}
    </label>
  );
}

/** 그림 고르기 — 누르면 파일 선택, **끌어다 놓아도** 받는다 */
function Pick({
  label,
  disabled,
  accept = "image/*",
  takes = (f: File) => f.type.startsWith("image/"),
  dropExt = /\.(png|jpe?g|webp)$/i,
  onFile,
  onPath,
  ...rest
}: {
  label: string;
  disabled?: boolean;
  /** 파일 고르기 대화상자가 보여 줄 종류 */
  accept?: string;
  /** 떨군 것을 받을지 (대화상자는 `accept` 가 이미 거른다) */
  takes?: (f: File) => boolean;
  /** ★앱 창에 떨군 것은 **경로**로 오므로 확장자로 거른다 (`File` 이 없다) */
  dropExt?: RegExp;
  onFile: (f: File) => void | Promise<void>;
  /** 앱(Tauri) 창에 떨군 파일. 없으면 앱에서는 떨구기를 안 받는다 */
  onPath?: (path: string) => void | Promise<void>;
} & Record<string, unknown>) {
  const t = useI18n((s) => s.t);
  const ref = useRef<HTMLInputElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const [over, setOver] = useState(false);
  // ★Tauri 는 HTML5 drop 을 가로채므로 아래 `onDrop` 은 앱에서 **안 불린다.**
  //   앱에서 떨구려면 이쪽이 있어야 한다 (`lib/dropImages.ts` 머리 주석).
  useTauriDrop(btn, dropExt, (paths) => void onPath?.(paths[0]), (v) => setOver(v && !!onPath));
  return (
    <>
      <button
        ref={btn}
        /** ★**파일 드롭존 표식** — 「창 전체로 받는」 자리(EXIF 리더)가 이 자리는 비켜 간다.
         *  없으면 베이스 그림에 떨구려던 것을 옆 도구가 가로챈다 (`lib/dropImages` 의 `wide`). */
        data-drop-file
        disabled={disabled}
        onClick={() => ref.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          const f = e.dataTransfer.files[0];
          if (f && takes(f)) onFile(f);
        }}
        style={{
          ...box,
          width: "100%",
          borderStyle: over ? "solid" : "dashed",
          borderColor: over ? "var(--accent)" : "var(--line)",
          color: "var(--ink-soft)",
          opacity: disabled ? 0.5 : 1,
        }}
        {...rest}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--sp-2)" }}>
          {Icon.plus}
          {over ? t("imgIn.drop") : label}
        </span>
      </button>
      <input
        ref={ref}
        type="file"
        accept={accept}
        style={{ display: "none" }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onFile(f);
          e.target.value = "";
        }}
      />
    </>
  );
}

/** ★★**지금 생성에 실리는 그림이 있다**를 알리는 작은 딱지 — 장 수 칸 오른쪽에 뜬다
 *  (사용자 지시 2026-09-21: *"생성 버튼쪽에 표시. 장 수 정하는 곳 우측에 표시하면 될듯"*).
 *  커서를 대면 무엇이 들었는지 한 줄씩 말한다.
 *
 *  ★★**생성 버튼 곁이라야 한다.** 「베이스 이미지」 묶음은 접히면 안이 통째로 언마운트돼서
 *    (`Category` 의 `{!folded && children}`), 넣어 둔 베이스 그림이 화면 어디에도 안 보인 채
 *    생성에 실려 나갔다 (사용자 신고 2026-09-21). 누르기 직전에 보이는 자리가 여기다.
 *  ★★**세는 것은 「실제로 실리는 것」뿐이다** (사용자 지시 2026-09-21: *"켜둔것만 기준으로 표시.
 *    꺼둔건 포함 안함. 실제 생성에 들어가는 것만 체크"* · *"v5로 바꾸면 현재 상태에 맞게 표시.
 *    담아뒀어도 지금 안보이면 없는걸로 취급"*). 꺼 둔 한 장 · 꺼 둔 묶음 · 그 모델에 없는 절은
 *    전부 빠진다. 판정은 앱에 하나다 — `useImageInput.riding()`.
 *  ★`compact` = 접힌 레일. 폭이 좁아 아이콘과 수를 위아래로 쌓는다. */
export function ImageInputBadge({ compact = false }: { compact?: boolean }) {
  const t = useI18n((s) => s.t);
  const s = useImageInput();
  // ★모델을 바꾸면 딸려 바뀐다 — V5 로 가면 바이브가 통째로 빠진다
  useGen((g) => g.params.model);
  const ride = s.riding();
  const n = (s.baseImage ? 1 : 0) + ride.vibes.length + ride.refs.length;
  if (!n) return null;
  return (
    <span
      data-input-badge={n}
      data-tip={inputTip(s, ride, t)}
      style={{
        flexShrink: 0,
        display: "inline-flex",
        flexDirection: compact ? "column" : "row",
        alignItems: "center",
        gap: compact ? 1 : 3,
        padding: compact ? "3px 0" : "1px 6px 1px 4px",
        borderRadius: compact ? "var(--r-2)" : 999,
        background: "var(--accent)",
        color: "var(--accent-on)",
        fontSize: "var(--text-3xs)",
        fontWeight: "var(--w-semi)",
        lineHeight: 1.4,
        fontVariantNumeric: "tabular-nums",
      }}
    >
      {Icon.picture12}
      {n}
    </span>
  );
}

/** 푸터는 진행할 때마다 다시 그려진다. 그림이 수 MB 짜리 글일 수 있어 주소를 새로 짓지 않게 나눈다 */
const FrameThumb = memo(function FrameThumb({ image, size }: { image: string; size: number | string }) {
  return (
    <img
      src={inputSrc(image)}
      alt=""
      // ★메타데이터에서 되살린 바이브는 그림이 없어 투명 한 점이다 — 바탕이 없으면 아무것도 없는 것처럼 보인다
      style={{ width: size, aspectRatio: "1", objectFit: "cover", borderRadius: "var(--r-1)", background: "var(--panel)", flexShrink: 0, display: "block" }}
    />
  );
});

/** 한 줄에 늘어놓는 섬네일 수 — 바이브는 16장까지 들어간다 */
const FRAME_THUMBS = 3;

/** 참조 이미지가 하나라도 실리면 **생성 버튼을 주황 테두리로 감싸고** 그 위에 무엇이 걸렸는지 종류마다 한 줄씩 적는다.
 *  ★계기 (사용자 지적 2026-12-16): *"베이스 이미지 걸려있다는 표시 좀 더 강하게 해줘. 저거 모르고 생성하면 그냥 날리는거라."*
 *    탭에 남아 앱을 다시 켜도 그대로 나간다.
 *  ★★**Image2Image 만이 아니다** (사용자 정정 같은 날: *"참조 이미지가 뭐든 들어있으면 다 생성 버튼에 표시해달라는 말이었는데
 *    지금 베이스 이미지만 해놨음"*). 세는 것은 딱지와 같이 **실제로 실리는 것**뿐이다 (`useImageInput.riding()`).
 *  ★줄 끝의 버튼은 그 종류를 이번 생성에서 뺀다 — Image2Image 는 끄는 스위치가 없어 빼고, 나머지는 묶음을 끈다(담아 둔 것은 남는다).
 *  ★테두리와 안쪽 여백만큼 바깥으로 물린다 (`margin`) — 걸고 빼도 생성 버튼이 안 움직인다. */
export function InputFrame({ compact = false, children }: { compact?: boolean; children: ReactNode }) {
  const t = useI18n((s) => s.t);
  const s = useImageInput();
  // ★모델을 바꾸면 딸려 바뀐다 (`ImageInputBadge` 와 같다)
  useGen((g) => g.params.model);
  const ride = s.riding();
  const rows: { kind: string; title: string; items: { name: string; image: string }[]; tip: string; off: () => void }[] = [];
  if (s.baseImage)
    rows.push({
      kind: s.baseMode,
      title: t(s.baseMode === "inpaint" ? "imgIn.inpaint" : "imgIn.i2i"),
      items: [{ name: s.baseName, image: s.baseImage }],
      tip: t("imgIn.baseClear"),
      off: s.clearBase,
    });
  const group = (kind: string, label: string, items: { name: string; image: string }[], off: () => void) => {
    if (items.length)
      rows.push({ kind, title: t("imgIn.sumGroup", { label, n: items.length }), items, tip: t("imgIn.groupOff", { label }), off });
  };
  group("vibe", t("imgIn.vibe"), ride.vibes, () => s.setVibeOn(false));
  group("ref", t("imgIn.ref"), ride.refs, () => s.setRefOn(false));
  const any = rows.length > 0;
  const pad = compact ? 2 : 3;
  // ★감싸는 상자는 **늘 그린다** — 걸고 뺄 때 상자가 생겼다 없어지면 안의 버튼과 플러그인 자리가 새로 마운트된다
  return (
    <div
      data-input-frame={any ? rows.map((r) => r.kind).join(" ") : undefined}
      style={
        any
          ? {
              border: "1px solid var(--warn)",
              borderRadius: "var(--r-3)",
              background: "color-mix(in srgb, var(--warn) 18%, transparent)",
              padding: pad,
              margin: `0 ${-pad - 1}px ${-pad - 1}px`,
            }
          : undefined
      }
    >
      {rows.map((r) => {
        const tip = [r.title, ...nameLines(r.items, t)].join("\n");
        const rest = r.items.length - FRAME_THUMBS;
        return (
          <div
            key={r.kind}
            data-input-row={r.kind}
            data-tip={tip}
            style={{ position: "relative", display: "flex", alignItems: "center", gap: "var(--sp-3)", minWidth: 0, marginBottom: pad }}
          >
            {compact ? (
              // ★레일은 폭이 좁아 첫 장만 보이고 장 수를 모서리에 적는다
              <>
                <FrameThumb image={r.items[0].image} size="100%" />
                {r.items.length > 1 && <span style={railCount}>{r.items.length}</span>}
              </>
            ) : (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                  {r.items.slice(0, FRAME_THUMBS).map((it, i) => (
                    <FrameThumb key={i} image={it.image} size={34} />
                  ))}
                  {rest > 0 && (
                    <span style={{ padding: "0 2px", fontSize: "var(--text-3xs)", color: "var(--ink-soft)" }}>+{rest}</span>
                  )}
                </div>
                <div style={{ flex: 1, minWidth: 0, lineHeight: 1.4 }}>
                  <div style={{ ...frameLine, color: "var(--warn)", fontSize: "var(--text-xs)", fontWeight: "var(--w-semi)" }}>{r.title}</div>
                  <div style={{ ...frameLine, fontSize: "var(--text-3xs)", color: "var(--ink-soft)" }}>
                    {r.items.slice(0, TIP_MAX).map((it, i) => (
                      <span key={i} style={{ marginRight: "var(--sp-3)" }}>{it.name}</span>
                    ))}
                  </div>
                </div>
                <button
                  data-input-row-off={r.kind}
                  onClick={r.off}
                  data-tip={r.tip}
                  style={{ flexShrink: 0, display: "grid", padding: "var(--sp-2)", color: "var(--warn)" }}
                >
                  {Icon.close12}
                </button>
              </>
            )}
          </div>
        );
      })}
      {children}
    </div>
  );
}

const frameLine = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } as const;
const railCount = {
  position: "absolute",
  right: 2,
  bottom: 2,
  padding: "0 4px",
  borderRadius: "var(--r-1)",
  background: "rgba(0,0,0,0.7)",
  color: "#fff",
  fontSize: "var(--text-3xs)",
  fontWeight: "var(--w-semi)",
  lineHeight: 1.5,
  fontVariantNumeric: "tabular-nums",
} as const;

/** 목록은 여섯 줄에서 끊는다 — 바이브는 16장까지 들어가는데 다 적으면 툴팁이 화면을 덮는다 */
const TIP_MAX = 6;

/** 이름을 한 줄씩 (여섯 줄까지, 나머지는 장 수로) */
function nameLines(list: { name: string }[], t: (key: string, vars?: Record<string, string | number>) => string) {
  const out = list.slice(0, TIP_MAX).filter((it) => it.name).map((it) => t("imgIn.sumItem", { name: it.name }));
  if (list.length > TIP_MAX) out.push(t("imgIn.sumMore", { n: list.length - TIP_MAX }));
  return out;
}

/** 딱지의 툴팁 — **실리는 것만** 한 줄씩 적는다 (딱지가 세는 것과 같은 목록이다).
 *  ★★**조각을 코드에서 잇지 않는다** (`lib/tipText.test.ts` ⑤번 판정). 괄호도 가운뎃점도
 *    세는 말도 번역 문구 안에 넣고, 여기서는 **줄바꿈으로만** 잇는다. */
function inputTip(
  s: ReturnType<typeof useImageInput.getState>,
  ride: ReturnType<ReturnType<typeof useImageInput.getState>["riding"]>,
  t: (key: string, vars?: Record<string, string | number>) => string,
) {
  const out = [t("imgIn.sumTitle")];
  const group = (label: string, list: { name: string }[]) => {
    if (!list.length) return;
    out.push(t("imgIn.sumGroup", { label, n: list.length }), ...nameLines(list, t));
  };
  if (s.baseImage) {
    // ★베이스 그림에는 켜고 끄는 스위치가 없다 — 걸려 있으면 언제나 나간다
    out.push(t(s.baseMode === "inpaint" ? "imgIn.inpaint" : "imgIn.i2i"));
    out.push(...nameLines([{ name: s.baseName }], t));
  }
  group(t("imgIn.vibe"), ride.vibes);
  group(t("imgIn.ref"), ride.refs);
  return out.join("\n");
}
