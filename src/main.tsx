import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";
import { installNumberInputGuard } from "./lib/number-input-guard";

installNumberInputGuard();

createRoot(document.getElementById("root")!).render(<App />);
