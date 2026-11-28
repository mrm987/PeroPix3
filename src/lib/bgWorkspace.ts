/** **보고 있지 않은 워크스페이스**에서 바깥 에이전트(MCP)의 일을 한다 (사용자 지시 2026-11-28: *"mcp로 페로픽스
 *  조작할때, 워크스페이스 안열려있어도 해당 워크스페이스에서 생성할 수 있게"*).
 *
 *  ★계기: 사용자가 다른 워크스페이스를 열어 둔 사이 바깥 조수의 씬 편집이 거절되고, 주소 없이 보낸 레퍼런스·씬 잠금은
 *    열려 있던 워크스페이스에 걸렸다 (2026-11-27). 조수는 사용자에게 그 워크스페이스를 열어 달라고 해야 했다.
 *  ★★화면은 그리로 옮기지 않는다 — 사용자가 보던 것을 뺏지 않는다 (`store/genRemote` 머리와 같은 이유).
 *  ★★**같은 코드를 숨은 창에서 한 벌 더 돌린다.** 액션은 화면 스토어(`useWs`·`usePrompt`·`useImageInput`·`useGen`)를
 *    그대로 부르므로, 다른 워크스페이스용으로 따로 짜면 규칙이 두 벌이 된다. 같은 주소로 띄운 숨은 iframe 은 모듈을
 *    처음부터 다시 실어 **제 스토어를 따로 갖는다** — 거기서 그 워크스페이스를 열고 같은 `runAction` 을 부른다
 *    (안쪽은 `lib/bgFrame`).
 *  ★숨은 창은 한 번에 워크스페이스 하나만 든다. 화면이 그것을 열면(이름 바꾸기 · 지우기 · 탭 받기도) 먼저 놓는다
 *    (`store/workspace` 의 `onWsGate`). 같은 파일을 두 창이 들면 나중에 저장한 쪽이 이긴다.
 *  ★이미지 입력은 메모리에만 있으므로 숨은 창이 놓을 때 함께 버려진다 — 워크스페이스를 옮길 때와 같은 규칙이다
 *    (`store/gen` 의 `tabImages`).
 *  ★큐는 화면 창의 것을 쓴다. 숨은 창의 생성은 이 창의 `enqueue` 로 넘어온다 (대기 칸·차선·소켓이 한 곳에 있다).
 *  ★앱 안 조수는 여기로 안 온다 — 말을 건 그 화면이 자리다 (`lib/promptEdit` 의 `alignToTurn`).
 */
import { api, backendUrl } from "./backend";
import { IN_BG } from "./bgRealm";
import { err, nearBy } from "./actions.ts";
import { onWsGate, useWs } from "../store/workspace";
import { useQueue } from "../store/queue";
import { useCards } from "../store/cards";

/** 숨은 창이 내놓는 손잡이 (`lib/bgFrame` 의 `startBg`) */
export type BgApi = {
  /** 그 워크스페이스를 연다 — 연 뒤의 워크스페이스 이름을 돌려준다 (못 열었으면 옛 이름 그대로다) */
  open: (name: string) => Promise<string>;
  run: (action: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** 밀린 저장을 쓰고 놓는다 */
  close: () => Promise<void>;
};

/** 숨은 창이 화면 창에 기대는 것 — `window.__peropixBg` 에 둔다 (같은 오리진이라 숨은 창이 `parent` 로 닿는다) */
export type BgHost = {
  ready: (api: BgApi) => void;
  enqueue: (base: Record<string, unknown>, items?: Record<string, unknown>[], count?: number) => Promise<string>;
  /** 지금 큐 — 숨은 창의 「생성 중인가」 판정이 본다 (이름 바꾸기는 생성 중이면 거절된다, `store/workspace` 의 `generating`) */
  queueNow: () => { pending: unknown[]; progress: unknown };
};

/** ★워크스페이스와 무관한 액션 — 주소를 받지 않는다 (대화 · 큐 전체 · 검열 화면 · 새 워크스페이스 · 만화 캔버스) */
const GLOBAL = new Set([
  "name_chat", "ask_user", "ask_approve", "cancel_queue",
  "censor_add", "censor_clear", "censor_run", "create_workspace",
  "read_comic", "add_comic_page", "edit_comic_cut", "add_comic_background",
]);

const FRAME_ID = "peropix-bg";
/** 숨은 창이 뜨기를 기다리는 한도 — 개발 모드(Vite)에서 모듈을 처음 싣는 데 몇 초 걸린다 */
const BOOT_MS = 30_000;

let bg: BgApi | null = null;
let booting: Promise<BgApi> | null = null;
/** 숨은 창이 지금 들고 있는 워크스페이스 */
let held = "";
/** ★한 번에 하나씩 — 숨은 창의 일과 화면의 문지기(`onWsGate`)가 같은 줄에 선다 */
let chain: Promise<unknown> = Promise.resolve();

function inLine<T>(job: () => Promise<T>): Promise<T> {
  const p = chain.then(job, job);
  chain = p.catch(() => {});
  return p;
}

/** 다른 창에서 온 값은 이 창의 객체로 다시 만든다 (`instanceof`·배열 판정이 창마다 갈린다) */
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function boot(): Promise<BgApi> {
  if (bg) return Promise.resolve(bg);
  if (booting) return booting;
  booting = (async () => {
    const base = await backendUrl();
    // ★앞서 띄운 것이 남아 있으면 지운다 (개발 모드의 HMR 이 이 모듈을 갈아 끼운 뒤)
    document.getElementById(FRAME_ID)?.remove();
    return await new Promise<BgApi>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("숨은 창이 뜨지 않았습니다.")), BOOT_MS);
      const host: BgHost = {
        ready: (a) => {
          clearTimeout(timer);
          bg = a;
          // ★숨은 창이 새로 떴다 (개발 모드에서 그 창만 다시 읽히기도 한다) — 들고 있던 것은 없다
          held = "";
          resolve(a);
        },
        enqueue: (b, items, count) => useQueue.getState().enqueue(clone(b), clone(items), count),
        queueNow: () => clone({ pending: useQueue.getState().pending, progress: useQueue.getState().progress }),
      };
      (window as unknown as { __peropixBg?: BgHost }).__peropixBg = host;
      const f = document.createElement("iframe");
      f.id = FRAME_ID;
      f.setAttribute("aria-hidden", "true");
      f.tabIndex = -1;
      f.style.display = "none";
      f.src = `${location.pathname}?bg=1&api=${encodeURIComponent(base)}`;
      document.body.appendChild(f);
    });
  })().finally(() => {
    booting = null;
  });
  return booting;
}

/** 숨은 창이 낸 결과의 자리(`at`)에 워크스페이스를 단다 — 되돌리기(`undo_change`)가 그 자리로 간다 */
function tagAt(out: Record<string, unknown>, ws: string) {
  const at = out?.at;
  if (at && typeof at === "object" && !(at as Record<string, unknown>).workspace)
    (at as Record<string, unknown>).workspace = ws;
}

/** ★★`runAction` 이 맨 먼저 부른다. 여기서 맡지 않으면 null 이고, 그러면 화면에서 그대로 한다.
 *
 *  `workspace` 가 지금 화면의 것과 다를 때만 맡는다:
 *    · 바깥 에이전트(`ask` 가 false) — 숨은 창에서 한다
 *    · 앱 안 조수 — 거절한다. 생성만은 예전처럼 화면에서 넣는다 (`store/genRemote`, 사용자 지시 2026-08-08)
 *  `here` 는 줄을 기다리는 사이 화면이 그 워크스페이스를 연 경우에 부른다 (그때는 화면이 자리다). */
export async function routeWorkspace(
  action: string,
  args: Record<string, unknown>,
  ask: boolean,
  here: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown> | null> {
  const want = String(args?.workspace ?? "").trim();
  if (IN_BG || !want || GLOBAL.has(action)) return null;
  const cur = useWs.getState().current;
  if (want === cur) return null;
  if (ask) {
    if (action === "generate") return null;
    return err(
      "blocked",
      `지금 열린 워크스페이스는 「${cur}」 입니다. 「${want}」 를 고치려면 사용자가 그 워크스페이스를 열어야 합니다.`,
      { retry: "never" },
    ) as unknown as Record<string, unknown>;
  }
  return inLine(async () => {
    if (useWs.getState().current === want) return here();
    let api0: BgApi;
    try {
      api0 = await boot();
    } catch (e) {
      return err("blocked", `「${want}」 를 화면 밖에서 열지 못했습니다 (${String((e as Error).message ?? e)}). 사용자가 그 워크스페이스를 열면 거기서 됩니다.`, {
        retry: "safe",
      }) as unknown as Record<string, unknown>;
    }
    try {
      if (held !== want) {
        held = await api0.open(want);
        if (held !== want) return missing(want);
      }
      const out = clone(await api0.run(action, clone(args)));
      tagAt(out, want);
      // ★덱은 두 창이 함께 본다 — 숨은 창이 저장한 카드를 이 창의 덱에도 띄운다 (카드 저장은 화면에 알림을 안 쏜다)
      if (action === "save_card" && !out.error) void useCards.getState().load();
      return out;
    } catch (e) {
      // ★숨은 창이 죽었을 수 있다 — 다음 호출이 새로 띄운다. 이미 실행됐을 수 있으므로 `unsafe` 다
      bg = null;
      held = "";
      return err("blocked", `화면 밖에서 하던 중 멈췄습니다: ${String((e as Error).message ?? e)}`, {
        retry: "unsafe",
      }) as unknown as Record<string, unknown>;
    }
  });
}

/** 못 연 워크스페이스 — 비슷한 이름을 달아 돌려준다 */
async function missing(want: string): Promise<Record<string, unknown>> {
  const names = await api<{ items: { name: string }[] }>("/api/workspaces")
    .then((r) => r.items.map((x) => x.name))
    .catch(() => [] as string[]);
  const has = names.includes(want);
  return err(
    has ? "blocked" : "not_found",
    has ? `「${want}」 워크스페이스를 열지 못했습니다 (파일을 못 읽었습니다).` : `그런 워크스페이스가 없습니다: ${want}`,
    { what: "workspace", given: want, candidates: has ? [] : nearBy(want, names), retry: has ? "never" : "safe" },
  ) as unknown as Record<string, unknown>;
}

/* ★화면이 그 워크스페이스를 만지기 전에 숨은 창이 놓는다. 화면의 일이 끝날 때까지 줄을 붙든다 —
     그 사이 온 바깥 호출은 화면이 다 연 뒤에 돌고, 그때는 화면이 자리다 (`routeWorkspace` 의 `here`). */
if (!IN_BG)
  onWsGate((name) =>
    new Promise<() => void>((enter) => {
      void inLine(async () => {
        if (held === name && bg) {
          try {
            await bg.close();
          } catch {
            /* 숨은 창이 이미 없어졌다 — 놓을 것이 없다 */
          }
          held = "";
        }
        await new Promise<void>((leave) => enter(leave));
      });
    }),
  );
