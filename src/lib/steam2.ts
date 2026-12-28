/** 스팀2: 칠한 곳 위에 **김 그림을 반투명하게 여러 장 겹친다**. 바탕은 깔지 않는다.
 *
 *  ★★사용자 결정 2026-12-22: 지금 스팀(`steam.ts`)은 그대로 두고 방식을 하나 더 둔다 (*"현재 스팀은 두고 이걸 스팀2로"*).
 *    목표는 애니메이션의 온천 하얀 김이다.
 *    · 김 한 장의 크기는 칠한 폭 70px 에서 멈춘다. 간격도 그 크기를 따라야 넓은 곳이 성기지 않고,
 *      넓은 곳 안쪽은 김이 사방에서 겹치므로 간격을 조금 더 벌려 좁은 곳과 진하기를 맞춘다 (`gapOf`).
 *  ★★사용자 결정 2026-12-23: **바탕 없이 김만** 쓰고, 「진하기」는 김을 몇 판 겹쳐 찍을지(1~4)다.
 *    처음에는 칠한 곳을 바깥 색으로 메운 바탕을 깔았는데, 어두운 피부와 밝은 피부가 섞인 자리에서 바탕이
 *    어둡게 고여 칠한 모양이 드러났다 (사용자 제보). 김만 겹치면 칠한 경계가 따로 보이지 않는다.
 *    대신 판이 적으면 원래 그림이 김 사이로 비친다 (사용자 그림 실측: 1판 최대 51~53% · 3판 9~20% · 4판 3~11%).
 *    다음 판은 원본 좌표를 옮긴 격자에서 고르므로(`layerMap`) 김 자리 · 크기 · 회전이 앞 판과 다르다.
 *  ★김 그림: OpenGameArt 「Clouds with Transparency」(WickedInsignia, CC0) 의 FX_CloudAlpha01.
 *    (60,300)-(1950,1700) 을 잘라 512×380 으로 줄이고 알파를 2.5배 한 회색 그림이다 (`public/steam2-cloud.png`).
 *  ★★김을 찍는 자리는 **원본 그림 좌표의 격자**에서 정한다 (`LATTICE`). 순서 · 크기 · 회전도 그 격자 점의 해시로 정하므로,
 *    작업 격자의 해상도(화면 배율 · 끄는 동안의 저해상도 · 저장)가 달라도 같은 자리에 같은 김이 선다.
 *    더 칠해도 멀리 떨어진 김은 그대로다.
 *  여기는 순수 계산만 둔다 (그림 불러오기 `steam2Ready` 만 DOM 을 쓴다). 그리는 것은 `censorRender` 다.
 */
import { capThick, edt, localThick } from "./steam.ts";

/** 김 한 장의 진하기 (그림의 알파에 곱한다) */
export const PUFF_ALPHA = 0.6;
/** 「진하기」(겹쳐 찍는 판 수)의 범위 */
export const LAYERS_MIN = 1;
export const LAYERS_MAX = 4;
/** 김 그림 높이의 이 비율이 그 자리의 칠한 폭이 되게 키운다 */
const PUFF_FIT = 0.7;
/** 김 한 장의 크기 상한: 칠한 폭이 이보다 넓어도 이 폭에 맞춘 크기로 찍는다 (원본 px) */
export const PUFF_MAX = 70;
/** 경계에서 안쪽으로 굵기의 이 비율까지가 둘레다. 둘레에 먼저 찍고 속을 채운다 */
const BAND = 0.6;
/** 김 사이 간격: 둘레 · 속. 찍을 크기(`gapOf`)에 곱한다 */
const GAP_EDGE = 0.35;
const GAP_IN = 0.4;
/** 칠한 폭이 `PUFF_MAX` 를 넘는 몫의 이 비율만큼 간격을 더 벌린다 (넓은 곳 안쪽은 사방에서 겹친다) */
const GAP_WIDE = 0.4;
/** 찍는 자리 후보의 격자 간격 (원본 px) */
const LATTICE = 4;
/** 간격에 한 번 더 곱한다. 시안은 칠한 픽셀 전부를 후보로 두어 자리가 끝까지 찼고, 4px 격자 후보는 그보다 덜 차서
 *  장 수가 6% 적고 김이 옅었다 (그림 넷 평균, 2026-12-22). 후보를 1px 로 늘리면 넓은 곳에서 300ms 가 들어, 간격을 줄여 시안의 장 수에 맞춘다 */
const LATTICE_PACK = 0.96;
/** 김이 칠한 경계 밖으로 닿을 수 있는 거리 (원본 px). 김 그림의 대각선 반 × 가장 큰 배율보다 조금 넉넉하다 */
export const STEAM2_REACH = 112;

export type TexLevel = { w: number; h: number; a: Float32Array };
/** 김 그림: 0 번이 원래 크기, 그 뒤로 반씩 줄인 판 (멀리서 찍을 때 계단 무늬가 서지 않게) */
export type Steam2Tex = TexLevel[];

/** 회색 그림(0..255)으로 김 그림 판들을 만든다 */
export function texFromGray(gray: ArrayLike<number>, w: number, h: number): Steam2Tex {
  const lv: TexLevel[] = [{ w, h, a: Float32Array.from(gray, (v) => v / 255) }];
  for (;;) {
    const p = lv[lv.length - 1];
    if (p.w < 16 || p.h < 16) break;
    const W2 = p.w >> 1, H2 = p.h >> 1;
    const a = new Float32Array(W2 * H2);
    for (let y = 0; y < H2; y++) {
      for (let x = 0; x < W2; x++) {
        const i = 2 * y * p.w + 2 * x;
        a[y * W2 + x] = (p.a[i] + p.a[i + 1] + p.a[i + p.w] + p.a[i + p.w + 1]) / 4;
      }
    }
    lv.push({ w: W2, h: H2, a });
  }
  return lv;
}

let tex: Steam2Tex | null = null;
let loading: Promise<Steam2Tex | null> | null = null;

/** 지금 들고 있는 김 그림 (아직 못 불러왔으면 null) */
export const steam2Tex = () => tex;

/** 김 그림을 불러온다. 한 번만 받고, 실패하면 다음에 다시 시도한다 */
export function steam2Ready(): Promise<Steam2Tex | null> {
  if (tex) return Promise.resolve(tex);
  loading ??= (async () => {
    const res = await fetch("/steam2-cloud.png");
    if (!res.ok) throw new Error(`steam2-cloud.png ${res.status}`);
    const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
    const cv = document.createElement("canvas");
    cv.width = bmp.width;
    cv.height = bmp.height;
    const g = cv.getContext("2d", { willReadFrequently: true })!;
    g.drawImage(bmp, 0, 0);
    const px = g.getImageData(0, 0, bmp.width, bmp.height).data;
    const gray = new Uint8Array(bmp.width * bmp.height);
    for (let i = 0; i < gray.length; i++) gray[i] = px[i * 4];
    tex = texFromGray(gray, bmp.width, bmp.height);
    return tex;
  })().catch((e) => {
    console.warn("[censor] 스팀2 김 그림을 못 불러왔습니다", e);
    loading = null;
    return null;
  });
  return loading;
}

/** 작업 격자와 원본 그림의 좌표. 격자 픽셀 (gx, gy) 의 왼쪽 위가 원본의 (ox + gx / kx, oy + gy / ky) 다 */
export type GridMap = { w: number; h: number; ox: number; oy: number; kx: number; ky: number };

/** 칠한 곳의 거리 정보 (원본 px) */
export type Steam2Region = {
  inside: Uint8Array;
  /** 안쪽 픽셀에서 칠한 경계까지의 거리 */
  din: Float32Array;
  /** 그 자리 굵기의 반 (`steam.localThick`, 상한 `THICK_CAP`) */
  rl: Float32Array;
};

const gridScale = (m: GridMap) => (m.kx + m.ky) / 2;

export const steam2Region = (inside: Uint8Array, m: GridMap): Steam2Region => steam2RegionOf(inside, m, steam2Depth(inside, m));

/** `steam2Region` 의 앞 절반: 안쪽 픽셀에서 칠한 경계까지의 거리 (격자 px, 밖은 0).
 *  ★★뒤에서 나눠 굽는 쪽(`prepBlob2`)은 두 절반을 **다른 걸음**에서 부른다 (게스트 실측 2026-12-28: 손을 뗀 직후
 *    한 번씩 멈췄다. 거리 · 굵기 · 김 자리를 한 걸음에 몰아 55ms) */
export function steam2Depth(inside: Uint8Array, m: GridMap): Float32Array {
  const { w, h } = m;
  const dIn = edt(inside, w, h, 0);
  const depth = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) if (inside[i]) depth[i] = Math.sqrt(dIn[i]);
  return depth;
}

/** `steam2Region` 의 뒤 절반: 그 자리 굵기 (`steam.localThick`) */
export function steam2RegionOf(inside: Uint8Array, m: GridMap, depth: Float32Array): Steam2Region {
  const { w, h } = m;
  const g = gridScale(m);
  let R = 1;
  for (let i = 0; i < w * h; i++) if (depth[i] > R) R = depth[i];
  const Rc = Math.max(1, capThick(R, g));
  const rl = localThick(depth, w, h, Math.ceil(Rc), Rc);
  const din = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) { din[i] = depth[i] / g; rl[i] /= g; }
  return { inside, din, rl };
}

/** 정수 세 개의 해시 → [0, 1) */
function hash(x: number, y: number, k: number) {
  let h = Math.imul(x | 0, 0x9e3779b1) ^ Math.imul((y | 0) + 0x632be5ab, 0x85ebca77) ^ Math.imul(k + 1, 0xc2b2ae3d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x27d4eb2f);
  h ^= h >>> 13;
  h = Math.imul(h, 0x165667b1);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** 김 한 장 — 자리(원본 px) · 그 자리 굵기의 반 · 경계까지 거리 · 해시를 뽑은 격자 점 */
export type Puff = { x: number; y: number; r: number; d: number; ix: number; iy: number };

/** 찍을 크기를 기준으로 한 간격의 바탕 (원본 px) */
const gapOf = (r: number) => Math.min(2 * r, PUFF_MAX) + GAP_WIDE * Math.max(0, 2 * r - PUFF_MAX);

/** 김을 찍을 자리. 둘레에 먼저, 그다음 속에, 이미 고른 자리와 간격을 두고 고른다 */
export function steam2Puffs(reg: Steam2Region, m: GridMap): Puff[] {
  const { w, h } = m;
  const X0 = Math.floor(m.ox / LATTICE), X1 = Math.ceil((m.ox + w / m.kx) / LATTICE);
  const Y0 = Math.floor(m.oy / LATTICE), Y1 = Math.ceil((m.oy + h / m.ky) / LATTICE);
  const cands: (Puff & { p: number })[] = [];
  for (let iy = Y0; iy <= Y1; iy++) {
    for (let ix = X0; ix <= X1; ix++) {
      const x = (ix + hash(ix, iy, 1)) * LATTICE, y = (iy + hash(ix, iy, 2)) * LATTICE;
      const gx = Math.floor((x - m.ox) * m.kx), gy = Math.floor((y - m.oy) * m.ky);
      if (gx < 0 || gy < 0 || gx >= w || gy >= h) continue;
      const i = gy * w + gx;
      if (!reg.inside[i]) continue;
      cands.push({ x, y, r: reg.rl[i], d: reg.din[i], ix, iy, p: hash(ix, iy, 3) });
    }
  }
  cands.sort((a, b) => a.p - b.p);
  // 고른 자리를 칸에 나눠 담는다. 칸은 가장 큰 간격보다 커서 이웃 칸까지만 보면 된다
  const B = Math.ceil(GAP_IN * gapOf(64)) + 1;
  const cells = new Map<number, Puff[]>();
  const keyOf = (bx: number, by: number) => (bx + 32768) * 65536 + (by + 32768);
  const out: Puff[] = [];
  for (const pass of [0, 1]) {
    for (const c of cands) {
      const edge = c.d <= BAND * c.r;
      if ((pass === 0) !== edge) continue;
      const sp = (pass === 0 ? GAP_EDGE : GAP_IN) * gapOf(c.r) * LATTICE_PACK;
      const bx = Math.floor(c.x / B), by = Math.floor(c.y / B);
      let near = false;
      for (let yy = by - 1; yy <= by + 1 && !near; yy++) {
        for (let xx = bx - 1; xx <= bx + 1 && !near; xx++) {
          const list = cells.get(keyOf(xx, yy));
          if (list) for (const o of list) if ((o.x - c.x) ** 2 + (o.y - c.y) ** 2 < sp * sp) { near = true; break; }
        }
      }
      if (near) continue;
      const k = keyOf(bx, by);
      const list = cells.get(k);
      if (list) list.push(c);
      else cells.set(k, [c]);
      out.push(c);
    }
  }
  return out;
}

/** 「진하기」를 판마다의 진하기로. 소수면 마지막 판을 그 몫만큼 옅게 찍는다 (2.5 → 0.6 · 0.6 · 0.3) */
export function layerAlphas(n: number): number[] {
  const v = Math.min(LAYERS_MAX, Math.max(LAYERS_MIN, n));
  const out: number[] = [];
  for (let k = 0; k < Math.ceil(v); k++) out.push(PUFF_ALPHA * Math.min(1, v - k));
  return out;
}

/** k 번째 판의 격자. 원본 좌표를 옮겨 고르므로 김 자리 · 크기 · 회전이 앞 판과 다르다 (0 은 그대로).
 *  옮기는 양이 원본 px 라 작업 격자의 해상도가 달라도 같은 자리에 선다 */
export const layerMap = (m: GridMap, k: number): GridMap =>
  (k ? { ...m, ox: m.ox + k * 997.37, oy: m.oy + k * 613.71 } : m);

/** 김을 `from` 부터 `to` 전까지 찍는다. `keep` 은 픽셀마다 「아직 안 덮인 몫」(처음 1). `alpha` 는 한 장의 진하기 */
export function steam2Stamp(
  keep: Float32Array, m: GridMap, puffs: Puff[], from: number, to: number, t: Steam2Tex, alpha = PUFF_ALPHA,
) {
  const { w, h } = m;
  const g = gridScale(m);
  const TW = t[0].w, TH = t[0].h;
  const half0 = Math.hypot(TW, TH) / 2;
  for (let k = from; k < Math.min(to, puffs.length); k++) {
    const c = puffs[k];
    const th = Math.min(2 * c.r, PUFF_MAX);
    // 원본 px 당 김 그림 픽셀 → 격자 px 당
    const sg = (th / (TH * PUFF_FIT)) * (0.8 + 0.5 * hash(c.ix, c.iy, 4)) * g;
    const ang = hash(c.ix, c.iy, 5) * Math.PI * 2, ca = Math.cos(ang), sa = Math.sin(ang);
    const fl = hash(c.ix, c.iy, 6) < 0.5 ? -1 : 1;
    const cx = (c.x - m.ox) * m.kx, cy = (c.y - m.oy) * m.ky;
    const half = half0 * sg;
    // 격자 1px 에 김 그림 픽셀이 넷 넘게 들면 줄인 판에서 읽는다
    const L = Math.max(0, Math.min(t.length - 1, Math.floor(Math.log2(1 / sg)) - 1));
    const T = t[L], f = 1 << L, tw = T.w, tht = T.h, ta = T.a;
    const x0 = Math.max(0, Math.floor(cx - half)), x1 = Math.min(w - 1, Math.ceil(cx + half));
    const y0 = Math.max(0, Math.floor(cy - half)), y1 = Math.min(h - 1, Math.ceil(cy + half));
    for (let y = y0; y <= y1; y++) {
      const dy = y + 0.5 - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - cx;
        const u = ((fl * (ca * dx + sa * dy)) / sg + TW / 2 + 0.5) / f - 0.5;
        const v = ((-sa * dx + ca * dy) / sg + TH / 2 + 0.5) / f - 0.5;
        if (u < 0 || v < 0 || u >= tw - 1 || v >= tht - 1) continue;
        const ux = Math.floor(u), vy = Math.floor(v), fx = u - ux, fy = v - vy, i = vy * tw + ux;
        const a0 = ta[i] + (ta[i + 1] - ta[i]) * fx, a1 = ta[i + tw] + (ta[i + tw + 1] - ta[i + tw]) * fx;
        const a = (a0 + (a1 - a0) * fy) * alpha;
        if (a > 0) keep[y * w + x] *= 1 - a;
      }
    }
  }
}
