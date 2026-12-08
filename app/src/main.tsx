import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initState } from "./state";
import "./styles/tokens.css";
import "./collab-ui/transcript/palettes.css";
import "./styles/base.css";
import "./shell/shell.css";

initState();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
