/** **받은 인풋 그대로** 생성을 큐에 넣는다. 바깥 조수(MCP)의 `generate_images` 가 시키는 일이다
 *  (사용자 지시 2026-11-29: *"단순히 이미지 생성 작업을 연결해서 하는 거면 결과가 보장되는 방식으로.
 *  그렇게 하더라도 지금처럼 워크스페이스에 생성한 결과는 남아야 함"*).
 *
 *  ★★앱의 스타일 카드·캐릭터 카드·씬 프롬프트·이미지 입력 칸·슬롯당 장수를 **읽지도 바꾸지도 않는다.**
 *    `generate` 는 부르는 순간의 앱 상태로 짜기 때문에, 조수가 고쳐 둔 것과 부르는 사이에 사용자가 화면을 고치면
 *    조수가 모르는 채로 바뀐 인풋이 나갔다.
 *  ★앱에서 읽는 것은 둘뿐이다: 그림을 담을 자리(씬 그룹·씬·탭 이름·계정)와, 조수가 안 준 생성 옵션(그 탭의 것).
 *    실제로 나간 옵션은 답에 싣는다.
 *  ★이미지 입력은 화면과 같은 규칙을 쓴다. 그림을 가리키는 말은 `findImage` 가 풀고, 거르는 규칙과 기본값은
 *    이미지 입력 한 벌(`makeImageInput` 의 `payload`)이 정한다. 모델이 안 받는 것은 조용히 빼지 않고 거절한다.
 *  ★여기는 넣고 잡 id 를 돌려준다. 결과는 백엔드가 잡 id 로 준다 (`backend/agent.py` 의 `_get_images`).
 */
import { api } from "./backend";
import { err, nearBy, type ActionError } from "./actions.ts";
import { makeBlock, newId, parseSegs, type Block } from "./blocks";
import { findImage } from "./findImage.ts";
import { sizeForBase } from "./baseSize.ts";
import { randomSeed } from "./seedRounds";
import { caps, isKnownModel, MODELS, refCaps } from "./naiModels";
import { GEN_FIELDS } from "./appActions";
import { allCells, useWs, type SceneGroup, type Spec } from "../store/workspace";
import { b64Size, type GenParams } from "../store/gen";
import { paramsOfTab } from "../store/genRemote";
import { makeImageInput, MAX_VIBES, type RefMode } from "../store/imageInput";
import { resolveAccount, useAccounts } from "../store/accounts";
import { useQueue } from "../store/queue";
import { kindColor } from "../cards/kindColor";
import { t } from "../i18n";

type CharIn = { prompt?: unknown; uc?: unknown; x?: unknown; y?: unknown; name?: unknown };
type ShotIn = { scene?: unknown; prompt?: unknown; negative?: unknown; characters?: unknown; seed?: unknown; references?: unknown };
type Fail = { error: ActionError };

/** 한 번에 넣는 장 수 상한. `get_images` 가 한 번에 기다리는 시간(25분) 안에 끝나는 양이다 */
const MAX_TOTAL = 50;
const REF_MODES: RefMode[] = ["character&style", "character&style_anyoutfit", "character", "character_mainoutfit", "style", "costume"];

const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));

/** 마스크에 다시 그릴 곳(흰색)이 있나. 서버가 마스크를 회색조로 읽고 155 이상을 다시 그릴 곳으로 보는 것과 같은 기준이다
 *  (`backend/imgutil.quantize_mask_8px`). ★다 검으면 바뀌는 곳 없이 Anlas 만 나간다. 못 읽으면 null */
async function maskHasWhite(b64: string): Promise<boolean | null> {
  const im = new Image();
  const ok = await new Promise<boolean>((res) => {
    im.onload = () => res(true);
    im.onerror = () => res(false);
    im.src = "data:image/png;base64," + b64;
  });
  if (!ok || !im.naturalWidth) return null;
  const c = document.createElement("canvas");
  c.width = im.naturalWidth;
  c.height = im.naturalHeight;
  const g = c.getContext("2d");
  if (!g) return null;
  g.drawImage(im, 0, 0);
  const px = g.getImageData(0, 0, c.width, c.height).data;
  for (let i = 0; i < px.length; i += 4) if (px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114 >= 155) return true;
  return false;
}
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** 글 한 벌을 블록 하나로. ★`src` 를 함께 담아 칩을 안 건드리면 한 글자도 다르지 않게 나간다 (`GalleryMeta` 의 `block` 과 같다) */
const block = (label: string, body: string): Block[] =>
  body.trim() ? [makeBlock(label, [], { tags: parseSegs(body), src: body, open: true })] : [];

/** id 가 먼저고, 이름이면 하나뿐일 때만 집는다. ★화면이 보고 있는 것으로 좁히지 않는다 (조수가 보낸 것만으로 정해져야 한다) */
function pick<T extends { id: string; name: string }>(
  list: T[], key: string, what: string, label: (x: T) => string,
): { hit: T } | Fail {
  const byId = list.find((x) => x.id === key);
  if (byId) return { hit: byId };
  const named = list.filter((x) => x.name === key);
  if (named.length === 1) return { hit: named[0] };
  if (named.length > 1)
    return err("ambiguous", `「${key}」 이름의 ${what}이 여럿입니다. id 로 골라 주세요.`, {
      what, given: key, candidates: named.map(label), retry: "safe",
    });
  return err("not_found", `그런 ${what}이 없습니다: ${key}`, {
    what, given: key, candidates: nearBy(key, list.map((x) => x.name)).map((n) => label(list.find((x) => x.name === n)!)),
    retry: "safe",
  });
}

async function specOf(ws: string): Promise<Spec | Fail> {
  if (ws === useWs.getState().current && useWs.getState().spec) return useWs.getState().spec!;
  const spec = await api<{ spec: Spec | null }>(`/api/workspaces/${encodeURIComponent(ws)}`)
    .then((r) => r.spec)
    .catch(() => null);
  if (spec) return spec;
  const names = await api<{ items: { name: string }[] }>("/api/workspaces")
    .then((r) => r.items.map((x) => x.name))
    .catch(() => [] as string[]);
  return err("not_found", `그런 워크스페이스가 없습니다: ${ws}`, {
    what: "workspace", given: ws, candidates: nearBy(ws, names), retry: "safe",
  });
}

/** 조수가 준 생성 옵션. 고치기(`set_gen_option`)와 같은 허용 목록이다. 시드는 장마다 정하므로 여기서 안 받는다 */
function optionsOf(o: unknown): { vals: Partial<GenParams> } | Fail {
  if (o == null) return { vals: {} };
  if (typeof o !== "object" || Array.isArray(o)) return err("unknown_field", "options 는 객체여야 합니다.", { retry: "safe" });
  const fields = Object.keys(GEN_FIELDS).filter((k) => k !== "seed");
  const vals: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    const want = k === "seed" ? undefined : GEN_FIELDS[k];
    if (!want)
      return err("unknown_field", `생성 옵션에 없는 값입니다: ${k}${k === "seed" ? " (시드는 shots[].seed 로 준다)" : ""}`, {
        given: k, candidates: nearBy(k, fields), retry: "safe",
      });
    if (want === "number" ? typeof v !== "number" || !Number.isFinite(v) : typeof v !== want)
      return err("unknown_field", `${k} 는 ${want} 여야 합니다.`, { given: JSON.stringify(v), retry: "safe" });
    vals[k] = v;
  }
  if (typeof vals.model === "string" && !isKnownModel(vals.model))
    return err("not_found", `모르는 모델입니다: ${vals.model}`, {
      what: "model", given: vals.model, candidates: nearBy(vals.model, MODELS.map(([id]) => id)), retry: "safe",
    });
  return { vals: vals as Partial<GenParams> };
}

export async function queueImages(a: Record<string, unknown>): Promise<Record<string, unknown> | Fail> {
  const ws = str(a.workspace).trim();
  if (!ws) return err("no_workspace", "workspace 를 주세요.", { retry: "safe" });
  const shots = (Array.isArray(a.shots) ? a.shots : []) as ShotIn[];
  if (!shots.length) return err("unknown_field", "shots 에 만들 것을 하나 이상 주세요.", { retry: "safe" });
  const count = Math.max(1, Math.floor(num(a.count) ?? 1));
  if (shots.length * count > MAX_TOTAL)
    return err("blocked", `한 번에 ${MAX_TOTAL}장까지입니다 (${shots.length}씬 × ${count}장 = ${shots.length * count}장). 나눠서 부르세요.`, { retry: "never" });

  // ── 그림을 담을 자리 ──
  const spec = await specOf(ws);
  if ("error" in spec) return spec;
  const tabs = spec.tabs ?? [];
  const tabName = (id?: string) => tabs.find((x) => x.id === id)?.name ?? "";
  const groups = (spec.sceneGroups ?? []).filter((g): g is Extract<SceneGroup, { kind: "sceneGroup" }> => g.kind === "sceneGroup");
  const tabKey = str(a.tab).trim();
  let scope = groups;
  if (tabKey) {
    const tb = pick(tabs, tabKey, "탭", (x) => `${x.name}#${x.id}`);
    if ("error" in tb) return tb;
    scope = groups.filter((g) => (g.tabId ?? spec.activeTab) === tb.hit.id);
  }
  const gp = pick(scope, str(a.sceneGroup).trim(), "씬 그룹", (g) => `${tabName(g.tabId ?? spec.activeTab)}/${g.name}#${g.id}`);
  if ("error" in gp) return gp;
  const group = gp.hit;
  const tabId = group.tabId ?? spec.activeTab;
  const order = allCells(group);

  // ── 생성 옵션: 그 탭의 것 위에 조수가 준 것 ──
  const opt = optionsOf(a.options);
  if ("error" in opt) return opt;
  let params: GenParams = { ...paramsOfTab(spec, tabId, ws === useWs.getState().current), ...opt.vals, auto_save: true };
  const cap = caps(params.model);

  // ── 이미지 입력: 한 벌을 따로 만들어 화면과 같은 규칙으로 담는다 ──
  const box = makeImageInput(() => params.model, () => params);
  const vibes = (Array.isArray(a.vibes) ? a.vibes : []) as Record<string, unknown>[];
  const refs = (Array.isArray(a.references) ? a.references : []) as Record<string, unknown>[];
  const base = (a.base ?? null) as Record<string, unknown> | null;
  /* ★마스크를 주면 인페인트다 (사용자 지시 2026-11-29: 컷 모양 마스크로 인페인트). 인페인트는 실리는 것이 다르다 —
       바이브는 서버가 빼고, 레퍼런스는 그 모델의 인페인트가 받을 때만 실린다 (`store/imageInput` 의 `riding`).
       조용히 빠지게 두지 않고 거절한다 */
  const masked = !!base && !!str(base.mask).trim();
  const rcap = masked ? refCaps(params.model, true) : cap;
  const refOk = masked ? rcap.char_ref && rcap.char_ref_inpaint : cap.char_ref;
  const hasShotRefs = shots.some((x) => Array.isArray(x.references) && x.references.length);
  if (vibes.length && refs.length)
    return err("blocked", "vibes 와 references 는 함께 못 씁니다 (NAI 제약).", { retry: "never" });
  if (vibes.length && masked)
    return err("blocked", "인페인트(base.mask)는 Vibe Transfer 를 받지 않습니다.", { retry: "never" });
  if (vibes.length && !cap.vibe)
    return err("blocked", `${params.model} 은 Vibe Transfer 를 받지 않습니다.`, { retry: "never" });
  if (vibes.length > MAX_VIBES) return err("blocked", `바이브는 ${MAX_VIBES}장까지입니다.`, { retry: "never" });
  if ((refs.length || hasShotRefs) && !refOk)
    return err("blocked", `${params.model} 은 ${masked ? "인페인트에서 " : ""}Precise Reference 를 받지 않습니다.`, { retry: "never" });
  for (const [i, v] of vibes.entries()) {
    const got = await findImage(str(v.image), ws);
    if ("error" in got) return got;
    const s = box.getState();
    s.addVibe(got.data, got.name);
    const patch: Record<string, unknown> = {};
    if (num(v.strength) !== undefined) patch.strength = clamp01(num(v.strength)!);
    if (num(v.info_extracted) !== undefined) patch.info_extracted = Math.min(1, Math.max(0.01, num(v.info_extracted)!));
    if (Object.keys(patch).length) s.patchVibe(i, patch as never);
  }
  if (vibes.length) {
    box.getState().setVibeOn(true);
    // ★구워 둔 인코딩이 있으면 그대로 쓴다 (돈이 안 나간다)
    await box.getState().syncVibeCache();
  }
  /** 레퍼런스를 한 벌에 담는다. 공통 것과 씬마다의 것이 같은 규칙을 지난다 */
  const addRefs = async (to: typeof box, list: Record<string, unknown>[]): Promise<Fail | null> => {
    for (const r of list) {
      const mode = (str(r.mode) || "character&style") as RefMode;
      if (!REF_MODES.includes(mode))
        return err("unknown_field", `모르는 레퍼런스 갈래입니다: ${mode}`, { given: mode, candidates: REF_MODES, retry: "safe" });
      if (mode === "costume" && !rcap.outfit_refs)
        return err("blocked", `${params.model} 은 ${masked ? "인페인트에서 " : ""}costume 레퍼런스를 받지 않습니다.`, { retry: "never" });
      const got = await findImage(str(r.image), ws);
      if ("error" in got) return got;
      to.getState().addRef({
        image: got.data, name: got.name, mode,
        strength: num(r.strength) ?? 1,
        fidelity: num(r.fidelity) !== undefined ? clamp01(num(r.fidelity)!) : 1,
      });
    }
    if (list.length) to.getState().setRefOn(true);
    return null;
  };
  const refFail = await addRefs(box, refs);
  if (refFail) return refFail;
  if (base) {
    const got = await findImage(str(base.image), ws);
    if ("error" in got) return got;
    const s = box.getState();
    s.setBase(got.data, got.name);
    const patch: Record<string, unknown> = { baseMode: "img2img" };
    if (num(base.strength) !== undefined) patch.baseStrength = clamp01(num(base.strength)!);
    if (num(base.noise) !== undefined) patch.baseNoise = clamp01(num(base.noise)!);
    if (masked) {
      // ★마스크는 그림과 같은 꼴로 가리킨다. 크기는 서버가 요청 해상도로 맞춘다 (`imgutil.quantize_mask_8px`)
      const m = await findImage(str(base.mask), ws);
      if ("error" in m) return m;
      const white = await maskHasWhite(m.data);
      if (white === null) return err("unknown_field", `마스크를 그림으로 읽지 못했습니다: ${str(base.mask)}`, { retry: "safe" });
      if (!white)
        return err("unknown_field", "마스크에 다시 그릴 곳(흰색)이 없습니다. 흰색이 다시 그릴 곳, 검은색이 남길 곳입니다 (투명 대신 검은색으로 칠한다).", { retry: "safe" });
      patch.baseMode = "inpaint";
      // ★`setBase` 가 마스크를 비우므로 그 뒤에 넣는다 (`GalleryMeta.applyRecordedBase` 와 같다)
      patch.baseMask = m.data;
      if (num(base.inpaint_strength) !== undefined) patch.baseInpaintStrength = clamp01(num(base.inpaint_strength)!);
    }
    s.patchBase(patch as never);
    // ★크기를 안 줬으면 그림에 맞춘다 (사람이 베이스 그림을 넣을 때와 같은 규칙, `fitSizeToBase`)
    if (opt.vals.width === undefined && opt.vals.height === undefined) {
      const size = await b64Size(got.data);
      const next = size && sizeForBase(size.w, size.h);
      if (next) params = { ...params, ...next };
    }
  }
  const images = box.getState().payload();

  // ── 장마다 ──
  const items: Record<string, unknown>[] = [];
  const planned: { scene: string; scene_id: string; images: number }[] = [];
  for (const shot of shots) {
    const cp = pick(order, str(shot.scene).trim(), "씬", (c) => `${c.name}#${c.id}`);
    if ("error" in cp) return cp;
    const cell = cp.hit;
    const prompt = str(shot.prompt);
    if (!prompt.trim()) return err("unknown_field", `씬 「${cell.name}」 의 prompt 가 비었습니다.`, { retry: "safe" });
    const negative = str(shot.negative);
    const chars = (Array.isArray(shot.characters) ? shot.characters : []) as CharIn[];
    if (chars.length > cap.max_characters)
      return err("blocked", `${params.model} 은 캐릭터를 ${cap.max_characters}명까지 받습니다 (${chars.length}명).`, { retry: "never" });
    // ★자리를 하나라도 줬으면 좌표를 쓴다. 안 줬으면 NAI 가 알아서 배치한다 (탭의 좌표 설정을 따르면 전원이 한가운데에 선다)
    const coords = chars.some((c) => num(c.x) !== undefined && num(c.y) !== undefined);
    const people = chars.map((c, i) => ({
      prompt: str(c.prompt),
      uc: str(c.uc),
      center: { x: clamp01(num(c.x) ?? 0.5), y: clamp01(num(c.y) ?? 0.5) },
      name: str(c.name).trim() || t("cards.charN", { n: i + 1 }),
    }));
    if (people.some((c) => !c.prompt.trim())) return err("unknown_field", `씬 「${cell.name}」 에 prompt 가 빈 캐릭터가 있습니다.`, { retry: "safe" });
    /* ★이 씬에만 더할 레퍼런스 (사용자 지시 2026-11-29: 캐릭터마다 다른 참조 그림을 한 번에). 공통 것 뒤에 붙여
         이 씬의 장에만 싣는다. 큐는 장마다 받은 값을 공통 값 위에 덮는다 (`server._process_job`) */
    const own = (Array.isArray(shot.references) ? shot.references : []) as Record<string, unknown>[];
    let shotRefs: unknown[] | undefined;
    if (own.length) {
      if (vibes.length) return err("blocked", `씬 「${cell.name}」: vibes 와 references 는 함께 못 씁니다 (NAI 제약).`, { retry: "never" });
      if (!cap.char_ref) return err("blocked", `${params.model} 은 Precise Reference 를 받지 않습니다.`, { retry: "never" });
      const one = makeImageInput(() => params.model, () => params);
      const f = await addRefs(one, own);
      if (f) return f;
      shotRefs = [...((images.precise_references as unknown[]) ?? []), ...((one.getState().payload().precise_references as unknown[]) ?? [])];
    }
    /* ★★**이 장을 뽑은 구조를 남긴다** (`docs` 「그림이 생기는 모든 자리가 구조를 남겨야 한다」). 없으면 이 그림에서
         「설정 불러오기」·「새 탭으로 복제」를 눌렀을 때 캐릭터 카드가 사라진다. 보낸 글 그대로 블록 하나씩이다. */
    const env = {
      prompt: {
        base: block("Prompt", prompt),
        baseUc: block("UC", negative),
        style: { ref: null, name: t("prompt.defaultStyleName"), color: kindColor("styles"), thumb: null },
        styleOn: true,
        chars: people.map((c) => ({
          id: newId(), ref: null, name: c.name, color: kindColor("characters"), thumb: null,
          prompt: block("Character", c.prompt), uc: block("UC", c.uc), on: true, center: c.center,
        })),
        charGroups: [],
        seqChars: false,
      },
      cell: { name: cell.name, blocks: [] },
    };
    const fixed = num(shot.seed);
    for (let i = 0; i < count; i++) {
      items.push({
        cell: cell.name,
        cell_id: cell.id,
        cell_no: order.findIndex((x) => x.id === cell.id) + 1,
        // ★시드는 언제나 숫자다. 안 줬으면 장마다 새로 뽑는다
        seed: fixed !== undefined ? Math.floor(fixed) : randomSeed(),
        prompt,
        negative_prompt: negative,
        characters: people.map((c) => ({ prompt: c.prompt, uc: c.uc, center: c.center, use_coord: coords })),
        env,
        ...(shotRefs ? { precise_references: shotRefs } : {}),
      });
    }
    planned.push({ scene: cell.name, scene_id: cell.id, images: count });
  }

  let job: string;
  try {
    job = await useQueue.getState().enqueue(
      {
        ...params,
        ...images,
        workspace: ws,
        account: resolveAccount(spec.account, useAccounts.getState().items),
        tab: tabName(tabId) || null,
        scene_group: group.name,
        scene_group_id: group.id,
        negative_prompt: "",
        characters: [],
      },
      items,
      1,
    );
  } catch (e) {
    return err("blocked", `큐에 넣지 못했습니다: ${String((e as Error).message ?? e)}`, { retry: "safe" });
  }
  if (!job) return err("blocked", "큐가 잡 id 를 돌려주지 않았습니다.", { retry: "unsafe" });
  const sent: Record<string, unknown> = {};
  for (const k of Object.keys(GEN_FIELDS)) if (k !== "seed") sent[k] = (params as Record<string, unknown>)[k];
  return {
    ok: true, job_id: job, count: items.length, workspace: ws,
    sceneGroup: group.name, scene_group_id: group.id, tab: tabName(tabId),
    options: sent, shots: planned,
  };
}
