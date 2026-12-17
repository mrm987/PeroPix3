import { create } from "zustand";
import { api, type TrashEntry } from "../lib/backend";
import { t } from "../i18n";
import { toast, undoToast } from "./toast";
import { loadTags } from "../lib/tagData";
import { isArtist, normTag, tallyTags, type IndexEntry, type TagHit } from "../lib/tagSearch";
import { useUi } from "./ui";
import { previewName, previewOf } from "./previews";
import type { MetaEnv } from "../lib/metaBlocks";

/** 갤러리 — 워크스페이스에 쌓인 그림을 훑어 본다.
 *
 *  ★**파일이 정본이다** (schema.md). 서버가 폴더를 훑어 주므로 여기서도 records 를 안 쓴다.
 *    밖에서 넣은 그림도 보이고, records 가 깨져도 갤러리는 멀쩡하다.
 *
 *  ★메타데이터는 **고른 한 장만** 읽는다. 목록 전체를 읽으면 수백 장에서 몇 초가 나간다. */

/** ★칸 이름은 **서버가 주는 그대로**다 (`size`). 예전엔 `bytes` 로 적어 두고 서버는
 *  `size` 를 줘서 값이 언제나 undefined 였다 (`docs/v2-port-audit.md` F절). */
export type GalleryImage = {
  file: string;
  name: string;
  size: number;
  mtime: number;
  /** 작가 필터가 걸렸을 때 **이 그림이 가진 그 작가들** (고른 차례대로). 썸네일에 적는다. */
  artists?: string[];
};
export type GalleryFolder = { path: string; count: number };

export type ImageMeta = {
  prompt?: string;
  negative?: string;
  seed?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  scheduler?: string;
  width?: number;
  height?: number;
  /** NAI 가 PNG tEXt 에 넣는 **표시용 문자열** ("NovelAI Diffusion V4.5 …") */
  source?: string;
  software?: string;
  /** ★재생성에 쓰는 **모델 id** (`nai-diffusion-4-5-full`). `source` 와 다른 것이다 —
   *  v2 는 `request_type` 이 "PromptGenerateRequest" 같은 내부 타입일 때 무시한다 */
  nai_model?: string;
  smea?: string;
  uc_preset?: string;
  quality_tags?: boolean;
  quality_preset?: string;
  /** 자동 투명 배경 (V5) — 서버가 접미사에서 떼어 낸 값이다 */
  transparent_bg?: boolean;
  cfg_rescale?: number;
  variety_plus?: boolean;
  furry_mode?: boolean;
  slot_prompt?: string;
  /** 이 그림이 순수 NAI 출신인가 (PeroPix 확장이 없다) — 적용 시 경고 대상 */
  pure_nai?: boolean;
  characters?: { prompt: string; negative: string; center: { x: number; y: number } | null }[];
  /** 그 그림이 캐릭터 좌표를 **쓰고 있었는가** (`v4_prompt.use_coords`).
   *  자리만 되살리면 NAI 가 무시하므로 이 값이 함께 있어야 같은 그림이 나온다. */
  use_coords?: boolean;
  /** ★NAI 가 남긴 바이브 — **인코딩만** 있고 원본 그림은 없다 (다시 굽지 못한다) */
  nai_vibes?: { images: string[]; strengths: number[]; info_extracted: number[] };
  precise_ref_count?: number;
  /** 어떤 요청이었나 — `Img2ImgRequest` · `NativeInfillingRequest` (`lib/reproWarn` 이 읽는다) */
  request_type?: string;
  raw?: Record<string, unknown>;
  /** ★그림 파일이 아니라 **기록에서 찾은** 그 그림의 화면 구조 (`backend/server.py` 의 `_with_env`).
   *  프롬프트를 블록 단위로 가르는 데만 쓴다 (`lib/metaBlocks`). 앱 밖의 그림·기록이 없는 그림에는 없다 */
  env?: MetaEnv | null;
};

/** 폴더 전체를 뜻하는 값. `null` 은 "아직 안 정함"과 구분이 안 돼 쓰지 않는다. */
export const ALL = "";

/** 색인 훑기의 진행 (`backend/tagindex.py` 의 `status`) */
export type IndexStatus = { running: boolean; done: number; total: number; error: string; built: number };

/** 작가 거르기가 볼 범위 — 전체 폴더가 기본이다 (사용자 지시 2026-09-21) */
export type ArtistScope = "all" | "folder";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ★★**파일 → 작가들**을 한 번만 짓고 들고 있는다 (`artistsByFile`).
   여는 열쇠는 `artistTags` **그 자체**다 — 훑고 나면 새 Map 으로 갈리므로, 같은 것이면
   지어 둔 것을 그대로 준다. 칸마다 훑으면 수천 번을 돌고, 화면마다 따로 지으면 창구가 둘이 된다. */
let _byFileFor: Map<string, TagHit> | null = null;
let _byFile = new Map<string, string[]>();

/** 그 파일이 이 폴더에 **바로** 놓여 있나 — 폴더 목록과 같은 판정이다 (하위는 안 센다) */
const inFolder = (rel: string, folder: string) => {
  const at = rel.lastIndexOf("/");
  return (at < 0 ? "" : rel.slice(0, at)) === folder;
};

type S = {
  folders: GalleryFolder[];
  items: GalleryImage[];
  folder: string;
  /** 크게 보고 메타데이터를 읽을 한 장 */
  /** ★★**바이브 칸을 보고 있나** (사용자 지시 2026-08-25: *"갤러리 쪽에 vibe 전용 공간
   *  만들어서 거기에 보관"*). v2 도 갤러리 그리드를 **모드로 갈아 끼워** 썼다
   *  (`docs/v2-feature-catalog` 「Vibe 캐시 뷰어」). 폴더 하나로 위장하지 않는 까닭:
   *  바이브 캐시는 **워크스페이스 밖의 전역 자산**이라(`data/vibe-cache`) 폴더 목록과
   *  섞이면 옮기기·지우기가 그쪽 규칙을 따라야 하는 것처럼 보인다. */
  vibeMode: boolean;
  setVibeMode: (on: boolean) => void;
  /** 지금 **들여다보는 한 장** — 오른쪽 그림 정보 패널이 이것을 읽는다 */
  focus: string | null;
  /** ★★**크게 보기가 열려 있나** (사용자 지시 2026-09-10: *"클릭하면 선택, 더블클릭하면
   *  크게보기로 변경 … 클릭으로 선택했을 때도 우측 그림정보 패널에 생성정보 뜨게"*).
   *  예전에는 `focus` 하나가 「정보 패널이 볼 한 장」과 「크게 띄웠나」를 겸해서, 고르기만
   *  해도 창이 열렸다. 두 뜻을 갈라 둔다 — `focus` 는 눌러 둔 한 장, `big` 은 그것을 띄웠나. */
  big: boolean;
  setBig: (on: boolean) => void;
  meta: ImageMeta | null;
  metaFor: string | null;
  /** 일괄 작업 대상 (여러 장) */
  picked: Set<string>;
  /** ★별표 — **보관함이 든다** (`/api/keep/stars`). 워크스페이스에 매달지 말 것:
   *  갤러리는 워크스페이스를 넘는 화면이라, 매달면 작업을 바꾸는 순간 같은 그림의
   *  별표가 달라진다 (`docs/v2-port-audit.md` A4). */
  starred: Set<string>;
  loading: boolean;
  /** ★쪽 나눠 받는다 (v2 `/api/outputs-list`). 한 번에 다 그리면 DOM 이 그만큼 늘어난다 */
  page: number;
  total: number;
  hasMore: boolean;

  /* ── 작가 거르기 (사용자 지시 2026-09-21) ──────────────────────────────
     ★보관함 전체의 프롬프트를 서버가 곁파일에 모아 두고(`/api/keep/tags/*`), **태그로 쪼개고
       작가인지 가르는 일은 화면이 한다** (`lib/tagSearch`). 쪼개는 규칙이 앱에 하나여야 해서다
       (`backend/tagindex.py` 머리 ★★주).
     ★파일마다 시각·크기가 곁파일에 함께 있어서, 걸러진 격자는 **서버에 다시 묻지 않고** 그것으로
       그린다 (`artistItems`). */
  artistBusy: boolean;
  artistStatus: IndexStatus | null;
  /** 곁파일 통째 (파일 → 시각·크기·프롬프트 원문들) */
  artistIndex: Record<string, IndexEntry>;
  /** 태그 → 그 태그가 쓰인 파일들. 작가인 것만 든다 */
  artistTags: Map<string, TagHit>;
  artistQuery: string;
  /** 눌러 둔 작가들 (`normTag` 를 지난 열쇠, **고른 차례대로**). 비면 안 거른다.
   *  ★여럿이면 **하나라도 들었으면** 보여 준다 (사용자 지시 2026-09-21). */
  artists: string[];
  artistScope: ArtistScope;
  setArtistQuery: (q: string) => void;
  /** 누를 때마다 켜고 끈다 */
  toggleArtist: (tag: string) => void;
  clearArtists: () => void;
  setArtistScope: (v: ArtistScope) => void;
  /** 색인을 증분으로 훑고 다시 센다 */
  rescanArtists: () => Promise<void>;
  /** 지금 조건으로 걸러진 목록 — 작가를 안 골랐으면 `null`(서버 목록을 그대로 쓴다) */
  artistItems: () => GalleryImage[] | null;
  /** ★★**파일 → 그 그림이 가진 작가들** — 「이 그림의 작가가 누구인가」를 묻는 **하나의 창구**다.
   *  쓰는 자리 둘: 격자 칸에 이름을 적는 곳(`panels/Gallery`)과 고른 그림의 작가를 보여 주는 곳
   *  (`panels/GalleryFolders`). 자리마다 따로 짜면 한쪽만 고쳐져 같은 그림에 다른 작가가 뜬다.
   *  ★색인이 바뀔 때만 다시 짓는다 (아래 `_byFile` 주석). */
  artistsByFile: () => Map<string, string[]>;

  load: (ws: string) => Promise<void>;
  /** 다음 쪽 — 스크롤이 바닥에 가까워지면 부른다 */
  more: (ws: string) => Promise<void>;
  setFolder: (ws: string, folder: string) => Promise<void>;
  setFocus: (ws: string, file: string | null) => Promise<void>;
  togglePick: (file: string) => void;
  /** 고른 것을 통째로 갈아 끼운다 — 클릭(이 한 장만)·Shift+클릭(범위)이 쓴다 */
  setPicked: (files: string[]) => void;
  pickAll: () => void;
  clearPick: () => void;
  isStarred: (file: string) => boolean;
  /** 여러 장을 한 번에 켜고 끈다 — **전부 켜져 있으면 끄고, 하나라도 꺼져 있으면 전부 켠다** */
  toggleStar: (files: string[]) => Promise<void>;
  /** ★`only` 를 주면 그 파일만 지운다 (안 주면 골라 둔 것) */
  remove: (ws: string, only?: string[]) => Promise<number>;
  /** @param only 끌어다 놓은 파일들 (없으면 고른 것 전부) */
  moveTo: (ws: string, dest: string, only?: string[]) => Promise<number>;
  /** ★작업 폴더의 그림을 **보관함으로 복사**한다 (원본은 그대로). 생성 옵션은 PNG 가 안고 간다.
   *  ★이미 보관돼 있으면 **무른다** — 두 번 눌러 사본이 둘 생기지 않는다 (`removed`).
   *  ★★`toggle: false` 면 무르지 않는다 — **끌어다 놓기**가 쓴다 (놓았는데 사라지면 안 된다).
   *    이미 있으면 그대로 두고 `existed` 로 알린다. */
  /** 밖에서 온 그림을 그대로 들인다 (base64 원본 바이트) */
  importImage: (ws: string, data: string, name: string, folder?: string) => Promise<{ file: string }>;
  /** ★누르면 언제나 보관 — 무르기(토글)는 걷어냈다 (사용자 결정 2026-08-29, `keep.save`) */
  keep: (ws: string, file: string, folder?: string) => Promise<{ file: string }>;
  /** 보관함 안에 하위 폴더를 만든다 (앱 안에서 정리할 유일한 창구) */
  newFolder: (ws: string, name: string) => Promise<void>;
  /** ★빈 폴더만 지운다 — 그림째 지우는 창구는 두지 않는다 */
  dropFolder: (ws: string, name: string) => Promise<void>;
  /** 폴더를 다른 폴더 아래로 (`dest` 가 빈 문자열이면 뿌리). 보고 있던 폴더가 함께 옮겨지면 따라간다 */
  moveFolder: (ws: string, name: string, dest: string) => Promise<string>;
  /** 폴더 이름만 바꾼다 (줄을 더블클릭). 자리는 그대로 — 옮기는 것은 끌어다 놓기의 일이다 */
  renameFolder: (ws: string, name: string, next: string) => Promise<string>;
  rename: (ws: string, file: string, name: string) => Promise<string>;
  /** 탐색기에서 연다. 비우면 보관함 뿌리 */
  reveal: (path?: string) => Promise<void>;
};

const q = (s: string) => encodeURIComponent(s);

/** 서버가 쪽으로 끊어 주는 목록의 공통 모양 */
type Page<T> = { images: T[]; total: number; page: number; pages: number };

export const useGallery = create<S>((set, get) => ({
  folders: [],
  items: [],
  folder: ALL,
  vibeMode: false,
  setVibeMode: (on) => set({ vibeMode: on, focus: null, big: false }),
  focus: null,
  big: false,
  setBig: (on) => set({ big: on }),
  meta: null,
  metaFor: null,
  picked: new Set(),
  starred: new Set(),
  loading: false,
  page: 1,
  total: 0,
  hasMore: false,

  artistBusy: false,
  artistStatus: null,
  artistIndex: {},
  artistTags: new Map(),
  artistQuery: "",
  artists: [],
  artistScope: "all",

  setArtistQuery: (artistQuery) => set({ artistQuery }),
  toggleArtist(tag) {
    const key = normTag(tag);
    const now = get().artists;
    // ★고른 차례를 지킨다 — 그 차례가 곧 격자에서 무리가 서는 차례다
    set({ artists: now.includes(key) ? now.filter((x) => x !== key) : [...now, key],
          picked: new Set(), focus: null, big: false });
  },
  clearArtists: () => set({ artists: [], picked: new Set(), focus: null, big: false }),
  setArtistScope: (artistScope) => set({ artistScope }),

  async rescanArtists() {
    if (get().artistBusy) return;
    set({ artistBusy: true });
    try {
      // 작가인지 가르려면 사전이 있어야 한다 — 한 번만 읽는다
      await loadTags();
      await api("/api/keep/tags/index", { method: "POST" });
      for (;;) {
        const st = await api<IndexStatus>("/api/keep/tags/status");
        set({ artistStatus: st });
        if (!st.running) break;
        await sleep(400);
      }
      const d = await api<{ files: Record<string, IndexEntry> }>("/api/keep/tags/data");
      const all = tallyTags(d.files);
      // ★작가만 남긴다 — 이 칸의 쓸모가 그것 하나다. 나머지 태그까지 세면 목록이 수만 줄이 된다.
      const artists = new Map<string, TagHit>();
      for (const [key, hit] of all) if (isArtist(hit.t)) artists.set(key, hit);
      set({ artistIndex: d.files, artistTags: artists });
    } catch (e) {
      toast(String(e), "warn");
    } finally {
      set({ artistBusy: false });
    }
  },

  artistsByFile() {
    const { artistTags } = get();
    if (_byFileFor !== artistTags) {
      _byFileFor = artistTags;
      _byFile = new Map();
      for (const hit of artistTags.values())
        for (const rel of hit.files) {
          const had = _byFile.get(rel);
          if (had) had.push(hit.t);
          else _byFile.set(rel, [hit.t]);
        }
    }
    return _byFile;
  },

  /* ★곁파일이 시각·크기를 들고 있으므로 서버에 다시 묻지 않고 그대로 칸을 짓는다.
     ★★차례는 **작가별로 모은다** (사용자 지시 2026-09-21). 무리가 서는 차례는 **고른 차례**이고,
       한 그림에 고른 작가가 여럿이면 **맨 앞 것**의 무리에 든다. 무리 안은 최신순이다. */
  artistItems() {
    const { artists, artistTags, artistIndex, artistScope, folder } = get();
    if (!artists.length) return null;
    /** 파일 → 그 파일이 가진 고른 작가들 (고른 차례대로 쌓인다) */
    const got = new Map<string, string[]>();
    for (const key of artists) {
      const hit = artistTags.get(key);
      if (!hit) continue;
      for (const rel of hit.files) {
        if (artistScope === "folder" && !inFolder(rel, folder)) continue;
        if (!artistIndex[rel]) continue;
        const had = got.get(rel);
        if (had) had.push(hit.t);
        else got.set(rel, [hit.t]);
      }
    }
    const out: GalleryImage[] = [];
    for (const key of artists) {
      const rels = [...got.keys()].filter((rel) => normTag(got.get(rel)![0]) === key);
      rels.sort((a, b) => artistIndex[b].m - artistIndex[a].m);
      for (const rel of rels) {
        const e = artistIndex[rel];
        out.push({ file: rel, name: rel.split("/").pop() ?? rel, size: e.s, mtime: e.m, artists: got.get(rel) });
      }
    }
    return out;
  },

  async load(ws) {
    if (!ws) return;
    set({ loading: true });
    const f = get().folder;
    /* ★★**폴더 목록은 먼저 화면에 올린다** (사용자 지적 2026-09-13: *"폴더 트리 로드 시간이
       너무 느림 … 특히 폴더는 바로 뜨게"*). 셋을 한꺼번에 기다렸다가 한 번에 올리고 있어서,
       폴더 트리가 **그림 목록·별표까지 다 와야** 그려졌다. 세 요청은 그대로 나란히 나가고,
       폴더만 도착하는 즉시 올린다 (서로 다른 칸이라 따로 올려도 어긋날 것이 없다). */
    const [folders, r, s] = await Promise.all([
      api<{ folders: GalleryFolder[] }>(`/api/keep/folders`).then((v) => {
        set({ folders: v.folders });
        return v;
      }),
      api<Page<GalleryImage>>(`/api/keep/images?page=1${f ? `&folder=${q(f)}` : ""}`),
      api<{ starred: string[] }>(`/api/keep/stars`),
    ]);
    // ★사라진 파일은 선택에서도 뺀다 — 지운 뒤 목록만 갱신하면 유령이 남는다
    const alive = new Set(r.images.map((i) => i.file));
    const picked = new Set([...get().picked].filter((p) => alive.has(p)));
    const focus = get().focus && alive.has(get().focus!) ? get().focus : null;
    set({
      folders: folders.folders,
      items: r.images,
      picked,
      // ★별표는 **목록에 없는 것도 그대로 둔다** — 다른 폴더를 보고 있을 뿐이다
      starred: new Set(s.starred),
      focus,
      // ★보던 그림이 사라졌으면 크게 보기도 닫는다 — 없는 그림을 띄워 둘 수 없다
      big: focus ? get().big : false,
      loading: false,
      page: r.page,
      total: r.total,
      hasMore: r.page < r.pages,
    });
  },

  async more(ws) {
    const { loading, hasMore, page, folder, items } = get();
    if (!ws || loading || !hasMore) return;
    set({ loading: true });
    try {
      const r = await api<Page<GalleryImage>>(
        `/api/keep/images?page=${page + 1}${folder ? `&folder=${q(folder)}` : ""}`,
      );
      // ★이어 붙일 때 **중복을 거른다** — 그 사이 새 그림이 들어오면 쪽 경계가 밀린다
      const seen = new Set(items.map((i) => i.file));
      set({
        items: [...items, ...r.images.filter((i) => !seen.has(i.file))],
        page: r.page,
        total: r.total,
        hasMore: r.page < r.pages,
      });
    } finally {
      set({ loading: false });
    }
  },

  /** **밖에서 온 그림을 그대로 들인다** (사용자 지시 2026-08-25).
   *
   *  ★★`keep` 과 갈린다: 그쪽은 **작업 폴더의 파일**을 복사하는 것이라, 밖에서 떨군 그림에는
   *    쓸 수 없다. 예전에는 그래서 *"설정 적용 후 한 번 생성해서 갤러리에 넣어야"* 했다 —
   *    그림을 넣으려고 Anlas 를 쓰는 꼴이었다.
   *  ★바이트를 **그대로** 올린다 (다시 굽지 않는다) — PNG 에 박힌 NAI 메타데이터가 살아야
   *    나중에 그 그림에서 설정을 되돌릴 수 있다 (`backend/keep.import_bytes`).
   *  ★들인 뒤 목록을 다시 읽는다 — 넣었는데 화면에 안 보이면 들어갔는지 알 수 없다. */
  async importImage(ws, data, name, folder = "") {
    const r = await api<{ file: string }>(`/api/keep/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data, name, folder }),
    });
    await get().load(ws);
    return r;
  },

  async keep(ws, file, folder = "") {
    /* ★★미저장 그림은 **데이터로 들인다** (사용자 지시 2026-09-30: 저장하지 않고 되는 기능은 다 켠다).
       밖에서 떨군 그림과 같은 창구다 (`/api/keep/import`) — 워크스페이스에는 파일이 안 생긴다.
       ★출처 표에는 안 적힌다 (적을 파일이 없다). 그래서 보관함에서 「새 탭으로 복제」하면 메타데이터로 세운다. */
    const pv = previewOf(file);
    if (pv)
      return await api<{ file: string }>(`/api/keep/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data: pv.preview.b64, name: previewName(pv), folder }),
      });
    return await api<{ file: string }>(`/api/keep/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: ws, file, folder }),
    });
  },

  isStarred: (file) => get().starred.has(file),

  async toggleStar(files) {
    if (!files.length) return;
    const on = !files.every((f) => get().starred.has(f));
    // 눌린 것이 바로 보여야 한다 — 서버 답을 기다리지 않고 켜 두고, 답이 오면 맞춘다
    const now = new Set(get().starred);
    for (const f of files) on ? now.add(f) : now.delete(f);
    set({ starred: now });
    const r = await api<{ starred: string[] }>(`/api/keep/star`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files, on }),
    });
    set({ starred: new Set(r.starred) });
  },

  async newFolder(ws, name) {
    await api(`/api/keep/folder`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    await get().load(ws);
  },

  async moveFolder(ws, name, dest) {
    const r = await api<{ path: string }>(`/api/keep/folder/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, dest }),
    });
    // ★보고 있던 폴더가 옮겨졌으면 새 자리를 따라간다 — 안 그러면 없는 폴더를 계속 부른다
    const cur = get().folder;
    if (cur === name || cur.startsWith(name + "/")) set({ folder: r.path + cur.slice(name.length) });
    await get().load(ws);
    return r.path;
  },

  async renameFolder(ws, name, next) {
    const r = await api<{ path: string }>(`/api/keep/folder/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, new: next }),
    });
    // ★보고 있던 폴더(또는 그 상위)의 이름이 바뀌었으면 새 이름을 따라간다 — `moveFolder` 와 같은 규칙
    const cur = get().folder;
    if (cur === name || cur.startsWith(name + "/")) set({ folder: r.path + cur.slice(name.length) });
    await get().load(ws);
    return r.path;
  },

  async dropFolder(ws, name) {
    await api(`/api/keep/folder/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    // 보고 있던 폴더를 지웠으면 전체로 돌아간다 (없는 폴더를 계속 부르지 않게)
    if (get().folder === name) return void (await get().setFolder(ws, ALL));
    await get().load(ws);
  },

  async rename(ws, file, name) {
    const r = await api<{ file: string }>(`/api/keep/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file, name }),
    });
    // ★보고 있던 그림이면 새 이름으로 따라간다 — 안 그러면 크게 보기가 없는 파일을 가리킨다
    const following = get().focus === file;
    if (following) set({ focus: r.file, meta: null, metaFor: null });
    await get().load(ws);
    if (following) await get().setFocus(ws, r.file);
    return r.file;
  },

  async reveal(path = "") {
    await api(`/api/keep/reveal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
  },

  async setFolder(ws, folder) {
    set({ vibeMode: false });   // ★폴더를 고르면 바이브 칸에서 빠져나온다 (v2 와 같다)
    set({ folder, picked: new Set() });
    await get().load(ws);
  },

  async setFocus(_ws, file) {
    set({ focus: file });
    // ★볼 그림이 없어졌으면 크게 보기도 함께 닫는다
    if (!file) return set({ meta: null, metaFor: null, big: false });
    if (get().metaFor === file) return;
    const r = await api<{ meta: ImageMeta | null }>(
      `/api/keep/meta?file=${q(file)}`,
    );
    // 읽는 사이에 다른 그림으로 옮겼으면 버린다
    if (get().focus === file) set({ meta: r.meta, metaFor: file });
  },

  togglePick(file) {
    const picked = new Set(get().picked);
    picked.has(file) ? picked.delete(file) : picked.add(file);
    set({ picked });
  },
  setPicked: (files) => set({ picked: new Set(files) }),
  pickAll: () => set({ picked: new Set(get().items.map((i) => i.file)) }),
  clearPick: () => set({ picked: new Set() }),

  /** ★보관함의 삭제도 **휴지통을 거친다** (사용자 결정 2026-08-18, v2-port-audit D7).
   *  ★별표·「이 그림은 어디서 왔나」까지 함께 되돌린다 — 되살렸는데 별표가 빠져 있으면
   *    반쪽짜리 되돌리기다 (`backend/keep.py` `restore`). */
  async remove(ws, only) {
    /* ★내려준 것이 있으면 **그것만** 지운다 (큰 그림의 지우기가 쓴다, 2026-08-25) —
       그 화면에서 지우는 것은 **보고 있는 한 장**이지 골라 둔 묶음이 아니다. */
    const files = only ?? [...get().picked];
    if (!files.length) return 0;
    const r = await api<{
      deleted: string[];
      trashed: TrashEntry[];
      starred: string[];
      sources: Record<string, string>;
    }>(`/api/keep/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files }),
    });
    if (!only) set({ picked: new Set() });
    await get().load(ws);
    // ★곁파일에는 지운 그림이 아직 남아 있다 — 다시 훑어야 작가 거르기에서도 빠진다.
    //   증분이라 바뀐 것만 읽고, 기다리지 않는다 (지우기가 그만큼 늦어질 이유가 없다).
    if (useUi.getState().artistOpen) void get().rescanArtists();
    if (r.trashed?.length)
      undoToast(t("common.trashed", { n: r.trashed.length }), t("common.undo"), async () => {
        await api(`/api/keep/restore`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ entries: r.trashed, starred: r.starred, sources: r.sources }),
        });
        await get().load(ws);
        toast(t("common.restored"));
      });
    return r.deleted.length;
  },

  async moveTo(ws, dest, only) {
    // ★끌어다 놓은 것이 있으면 **그것**이다 (고른 것 무시) — 끌기와 선택은 다른 뜻이다
    const files = only?.length ? only : [...get().picked];
    if (!files.length) return 0;
    const r = await api<{ moved: string[] }>(`/api/keep/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files, dest }),
    });
    set({ picked: new Set() });
    await get().load(ws);
    // 옮기면 곁파일의 경로가 어긋난다 — 위 `remove` 와 같은 이유로 다시 훑는다
    if (useUi.getState().artistOpen) void get().rescanArtists();
    return r.moved.length;
  },
}));
