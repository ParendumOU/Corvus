import { createRoot } from "react-dom/client";
import "../common/theme.css";
import "./chrome.css";
import "./command-bar.css";
import { App } from "./App";
import { guardDrags } from "./strip-drag";

guardDrags(window);
createRoot(document.getElementById("root") as HTMLElement).render(<App />);
