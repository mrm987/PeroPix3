/** 이 문서가 **숨은 창**인가 — 보고 있지 않은 워크스페이스에서 바깥 에이전트의 일을 하는 iframe (`lib/bgWorkspace`).
 *
 *  ★주소에 `?bg=1&api=<백엔드 주소>` 를 달고 뜬다. 백엔드 주소를 실어 오는 이유: 그 주소는 껍데기(Rust)에 물어 얻는데
 *    (`lib/backend` 의 `backendUrl`), iframe 에서는 그 통로를 믿을 수 없다. 포트는 실행마다 바뀔 수 있어 기본값으로도 못 둔다.
 *  ★이 파일은 아무것도 import 하지 않는다 — `lib/backend` 가 이것을 읽으므로, 스토어를 끌어오면 순환이 된다. */
const q = new URLSearchParams(globalThis.location?.search ?? "");

export const IN_BG = q.get("bg") === "1";

/** 숨은 창이 쓸 백엔드 주소 (화면 창이 넘겨준 것). 화면 창이면 null */
export const BG_API: string | null = IN_BG ? q.get("api") || null : null;
