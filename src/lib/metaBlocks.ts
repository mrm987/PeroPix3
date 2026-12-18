/** 그림의 메타데이터 프롬프트를 **블록 단위로 가른다** (사용자 지시 2026-12-17: 메타데이터에도 블록 구분이 보이게).
 *
 *  ★★블록 나눔은 그림 파일에 없다 — NAI 는 합쳐진 문자열만 남긴다. 나눔을 아는 것은 생성할 때 레코드에 남긴
 *    화면 구조(`env`, `store/gen` 의 `queueGroup`)뿐이다. 그래서 **구조를 다시 합쳐 보고, 메타데이터의 글과
 *    맞아떨어질 때만** 가른다. 맞지 않으면 `undefined` 를 돌려주고 화면은 지금처럼 한 덩어리로 보인다.
 *    틀린 자리에서 자르는 것보다 안 자르는 것이 낫다.
 *  ★보이는 글은 언제나 **메타데이터의 글**이다. 구조에서 만든 글은 어디서 자를지만 정한다.
 *  ★합치는 규칙은 생성과 같은 함수를 쓴다 (`compileBlock` · `linesOf` · `lineTarget`). 따로 적으면 생성이 바뀔 때
 *    여기만 낡는다.
 *  ★와일드카드는 장마다 따로 뽑히므로 그 블록의 글은 알 수 없다. 앞뒤 블록이 맞는 자리 사이를 그 블록으로 본다.
 *  ★순수 계산만 둔다 — 화면(`GalleryMeta` · `ImageActions` · `ExifTool`)이 같은 결과를 쓴다. */
import { compileBlock, compileBlocks, parseSegs, parseSpans, type Block, type BlockColor } from "./blocks.ts";
import { legacyDest, lineTarget, linesOf, type LinedCell } from "./sceneLines.ts";
import { hasWildcard } from "./wildcards.ts";

/** 가른 조각 하나. `scene` 이면 블록이 아니라 씬 프롬프트다 (이름은 씬 이름) */
export type MetaPart = { label: string; text: string; color?: BlockColor; scene?: boolean };

/** 그림의 구조 (`ShotEnv` 에서 여기서 읽는 것만) */
export type MetaEnv = {
  prompt?: {
    base?: Block[];
    baseUc?: Block[];
    styleOn?: boolean;
    chars?: { id: string; on?: boolean; prompt?: Block[]; uc?: Block[] }[];
  };
  sceneDest?: string;
  cell?: { name?: string } & LinedCell;
};

type MetaText = { prompt?: string; negative?: string; characters?: { prompt?: string; negative?: string }[] };

export type MetaSplit = {
  prompt?: MetaPart[];
  negative?: MetaPart[];
  /** 메타데이터의 캐릭터와 같은 차례. 못 가른 사람은 `undefined` */
  characters?: ({ prompt?: MetaPart[]; negative?: MetaPart[] } | undefined)[];
};

type Want = MetaPart & { wild: boolean };

const blockWants = (blocks: Block[] | undefined): Want[] =>
  (blocks ?? [])
    .filter((b) => b.on)
    .map((b) => ({ label: b.label, color: b.color, text: compileBlock(b) }))
    .filter((w) => w.text)
    .map((w) => ({ ...w, wild: hasWildcard(w.text) }));

/** 보낼 때 캐릭터 프롬프트에 하는 변환 (`backend/nai.py` 의 `girl_tags`, 공홈과 같다) — 이어 붙인 글의 **첫** `1girl` 이
 *  `girl`, 첫 `1boy` 가 `boy` 가 된다. 조각으로 나뉘어 있으니 그 글이 처음 나오는 조각 하나만 바꾼다 */
const girlTags = (wants: Want[]): Want[] => {
  const out = [...wants];
  for (const [from, to] of [["1girl", "girl"], ["1boy", "boy"]] as const) {
    const i = out.findIndex((w) => w.text.includes(from));
    if (i >= 0) out[i] = { ...out[i], text: out[i].text.replace(from, to) };
  }
  return out;
};

/** `s` 를 조각들이 이어 붙은 것으로 읽는다. 못 읽으면 `undefined`.
 *
 *  ★★**글자가 아니라 태그 차례로 맞춘다.** 같은 칩도 앱 버전마다 글로 쓰는 모양이 달랐다
 *    (같은 가중치를 `-1::a, b::` 로 묶어 보내던 때가 있다). 지금 규칙으로 다시 쓴 글을 글자째 대면 옛 그림은 거의
 *    다 어긋난다. 태그 이름의 차례는 버전이 바뀌어도 같다.
 *  ★자르는 곳은 **태그 사이의 구분자**뿐이다. 가중치 묶음(`-1::a, b::`)의 가운데에 걸리면 가르지 않는다.
 *  ★와일드카드 조각은 태그 수를 모르므로 다음 조각이 맞는 곳까지로 본다 (짧은 것부터). */
export function alignParts(s: string, wants: Want[]): MetaPart[] | undefined {
  if (!wants.length) return undefined;
  const tags = parseSpans(s);
  const names = wants.map((w) => parseSegs(w.text).map((x) => x.t));
  /** 조각 `i` 가 태그 `[from, to)` 를 갖는다 */
  const memo = new Map<string, number[] | null>();
  const go = (i: number, from: number): number[] | null => {
    if (i === wants.length) return from === tags.length ? [] : null;
    // ★가중치 묶음의 가운데(앞 태그와 한 묶음인 태그)에서는 새 조각이 시작되지 않는다
    if (i > 0 && from < tags.length && tags[from].g) return null;
    const key = `${i}:${from}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let out: number[] | null = null;
    if (!wants[i].wild) {
      const want = names[i];
      if (want.every((t, k) => tags[from + k]?.t === t)) {
        const rest = go(i + 1, from + want.length);
        if (rest) out = [from + want.length, ...rest];
      }
    } else {
      for (let to = from; to <= tags.length && !out; to++) {
        const rest = go(i + 1, to);
        if (rest) out = [to, ...rest];
      }
    }
    memo.set(key, out);
    return out;
  };
  const ends = go(0, 0);
  if (!ends) return undefined;
  /** 태그 `k` 앞에서 자르는 곳 — 앞 태그 뒤의 첫 구분자(쉼표·줄바꿈, 없으면 공백). 앞 조각은 그 앞에서 끝나고 뒤 조각은 그 뒤에서 시작한다 */
  const cutBefore = (k: number): number | null => {
    const gapFrom = tags[k - 1].end;
    const gap = s.slice(gapFrom, tags[k].start);
    let at = gap.search(/[,\n]/);
    if (at < 0) at = gap.search(/\s/);
    return at < 0 ? null : gapFrom + at;
  };
  const out: MetaPart[] = [];
  let pos = 0;
  let from = 0;
  for (const [i, to] of ends.entries()) {
    if (to === from) continue;    // ★아무 태그도 안 든 조각(비어 풀린 와일드카드)은 안 보인다
    const cut = to < tags.length ? cutBefore(to) : s.length;
    if (cut == null) return undefined;
    const w = wants[i];
    out.push({
      label: w.label,
      text: s.slice(pos, cut).trim(),
      ...(w.color ? { color: w.color } : null),
      ...(w.scene ? { scene: true } : null),
    });
    pos = cut + (to < tags.length ? 1 : 0);
    from = to;
  }
  return out.length ? out : undefined;
}

/** 메타데이터를 그림의 구조로 가른다. 구조가 없거나 맞지 않는 칸은 비워 둔다 */
export function splitMeta(m: MetaText, env: MetaEnv | null | undefined): MetaSplit {
  const p = env?.prompt;
  if (!p) return {};
  const style = p.styleOn !== false;
  const on = (p.chars ?? []).filter((c) => c.on);
  // ★옛 그림은 넣을 곳을 씬 그룹에 들고 있다 (`sceneDest`, 캐릭터 id) — 복제와 같은 규칙으로 옮긴다 (`workspace.cloneToNewTab`)
  const cell: LinedCell = env?.cell
    ? {
        ...env.cell,
        dest: env.cell.dest ?? (env.sceneDest !== undefined ? legacyDest(env.sceneDest, p.chars ?? []) : undefined),
      }
    : {};
  const scene = env?.cell?.name ?? "";
  /** 씬의 줄 중 `to` 로 가는 것 — 생성(`placeScene`)과 같은 판정이다 */
  const sceneWants = (to: (t: ReturnType<typeof lineTarget>) => boolean): Want[] =>
    linesOf(cell)
      .filter((l) => to(lineTarget(l.dest, on.length, l.main)))
      .map((l) => compileBlocks(l.blocks))
      .filter(Boolean)
      .map((text) => ({ label: scene, text, scene: true, wild: hasWildcard(text) }));

  const out: MetaSplit = {};
  if (m.prompt) out.prompt = alignParts(m.prompt, [...(style ? blockWants(p.base) : []), ...sceneWants((t) => t === "base")]);
  if (m.negative) out.negative = alignParts(m.negative, style ? blockWants(p.baseUc) : []);
  if (m.characters?.length) {
    // ★메타데이터에는 프롬프트가 빈 캐릭터가 빠지고, 순차 생성이면 한 명만 있다 — 차례를 지키며 맞는 사람을 찾는다
    let from = 0;
    out.characters = m.characters.map((mc) => {
      for (let k = from; k < on.length; k++) {
        const wants = [...blockWants(on[k].prompt), ...sceneWants((t) => Array.isArray(t) && t.includes(k))];
        // ★2026-12-18 부터는 `1girl` 을 `girl` 로 바꿔 보낸다 (`girlTags`). 그 전 그림은 그대로다
        const got = mc.prompt ? (alignParts(mc.prompt, wants) ?? alignParts(mc.prompt, girlTags(wants))) : undefined;
        if (!got) continue;
        from = k + 1;
        return { prompt: got, negative: mc.negative ? alignParts(mc.negative, blockWants(on[k].uc)) : undefined };
      }
      return undefined;
    });
  }
  return out;
}
