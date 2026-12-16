/** 탭에 걸어 둔 **이미지 입력을 파일에 남긴다** — 베이스 그림 · 마스크 · 바이브 · 레퍼런스 (사용자 결정 2026-12-16).
 *
 *  ★계기: 탭 16개에 인물마다 레퍼런스를 걸어 두고 쓰는데, 앱을 다시 켜면 전부 비어서 레퍼런스 없이 몇 장을
 *    뽑은 다음에야 알았다.
 *  ★★**값과 그림을 나눠 둔다.** 탭(`WsTab.inputs`)은 이미지 입력 한 벌(`ImageSnap`)을 그대로 들되, 그림 자리에는
 *    `@<id>` 만 적는다. 그림은 서버의 `records.db` 에 있다 (`backend/workspace.py` 의 `keep_input`). 그림은 수 MB 라
 *    `workspace.json` 에 담으면 자동 저장마다 다시 쓴다.
 *  ★★**화면의 한 벌에도 `@<id>` 가 들어간다** (탭에서 다시 읽은 것). 새로 넣은 것은 바이트(base64) 그대로다.
 *    「걸려 있나」는 빈 값인지만 보면 되고, 화면에 그릴 때는 `inputSrc` 를 거친다. 생성은 `@<id>` 를 그대로 보내면
 *    서버가 채운다 (`server._fill_inputs`). 그래서 탭을 옮긴 직후에 생성을 눌러도 그림을 기다릴 일이 없다. */
import { api } from "../lib/backend";
import { urlToBase64 } from "../lib/findImage";
import { t } from "../i18n";
import { toast } from "./toast";
import { useGen } from "./gen";
import { useWs } from "./workspace";
import { EMPTY_SNAP, type ImageSnap } from "./imageInput";

/** 탭에 적힌 한 벌 — 그림 자리가 `@<id>` 다 */
export type SavedInputs = ImageSnap;

/** base64 에는 `@` 가 없어 섞일 일이 없다 */
const isKept = (image: string) => image.startsWith("@");

/** 아직 서버에 없는 그림 (id → 바이트) — 올리는 중이거나 못 올렸다. 그동안 탭을 옮겼다 돌아와도 그림이 있어야 한다 */
const unsent = new Map<string, string>();
/** 화면에 있는 바이트가 받은 id (바이트 → id). ★id 는 워크스페이스마다 따로라, 워크스페이스가 바뀌면 비운다 */
let idsWs = "";
const ids = new Map<string, string>();
const idsOf = (ws: string) => {
  if (ws !== idsWs) ids.clear();
  idsWs = ws;
  return ids;
};

const mapImages = (s: ImageSnap, f: (image: string) => string): ImageSnap => ({
  ...s,
  vibes: s.vibes.map((v) => ({ ...v, image: f(v.image), ...(v.encoded ? { encoded: f(v.encoded) } : null) })),
  refs: s.refs.map((r) => ({ ...r, image: f(r.image) })),
  baseImage: f(s.baseImage),
  baseMask: f(s.baseMask),
});

/** 그림에 id 를 주고 서버로 올린다. ★id 는 기다리지 않고 바로 준다 — 탭에는 곧바로 적혀야 한다 */
function keep(ws: string, image: string): string {
  const had = idsOf(ws).get(image);
  if (had) return "@" + had;
  const id = crypto.randomUUID();
  ids.set(image, id);
  unsent.set(id, image);
  void api(`/api/workspaces/${encodeURIComponent(ws)}/inputs/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image }),
  }).then(
    () => unsent.delete(id),
    (e) => {
      console.warn("[이미지 입력] 그림을 못 올렸습니다", e);
      toast(t("imgIn.notKept"), "warn");
    },
  );
  return "@" + id;
}

/** 탭에 적을 모양. 아무것도 안 걸렸으면 칸 자체를 안 만든다 */
export function packInputs(ws: string, snap: ImageSnap): SavedInputs | undefined {
  const out = mapImages(snap, (x) => (!x || isKept(x) ? x : keep(ws, x)));
  return JSON.stringify(out) === JSON.stringify(EMPTY_SNAP) ? undefined : out;
}

/** 탭에 적힌 것을 화면의 한 벌로 — 탭을 옮겨 갔을 때와 보고 있지 않은 탭의 생성이 쓴다 */
export const openInputs = (saved: SavedInputs | undefined): ImageSnap =>
  mapImages({ ...EMPTY_SNAP, ...saved }, (x) => (isKept(x) ? (unsent.get(x.slice(1)) ?? x) : x));

/** 화면에서 내려간 바이트의 id 를 잊는다 — 들고 있으면 그림이 메모리에 쌓인다. 올리는 중인 것은 남긴다 */
export function dropInputIds() {
  for (const [image, id] of [...ids]) if (!unsent.has(id)) ids.delete(image);
}

/** 그 그림을 화면에 그릴 주소 */
export const inputSrc = (image: string) =>
  isKept(image)
    ? `${useGen.getState().base}/api/workspaces/${encodeURIComponent(useWs.getState().current ?? "")}/inputs/${image.slice(1)}`
    : `data:image/png;base64,${image}`;

/** 그 그림의 바이트 — 마스크 편집처럼 픽셀을 다루는 자리가 쓴다 */
export async function inputBytes(image: string): Promise<string> {
  if (!isKept(image)) return image;
  const ws = useWs.getState().current ?? "";
  const got = await urlToBase64(inputSrc(image));
  // ★화면에 바이트가 올라가도 탭에는 같은 id 로 적히게 한다 (안 그러면 같은 그림을 한 번 더 올린다)
  idsOf(ws).set(got, image.slice(1));
  return got;
}
