import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { Crash } from "./app/Crash";
import { IN_BG } from "./lib/bgRealm";
import { startBg } from "./lib/bgFrame";
import "./styles/globals.css";

// ★숨은 창은 화면을 그리지 않는다 — 보고 있지 않은 워크스페이스의 일만 한다 (`lib/bgWorkspace`)
if (IN_BG) void startBg();
else
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <Crash>
        <App />
      </Crash>
    </React.StrictMode>,
  );
