import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./styles.css";

// No <StrictMode>: its dev-only double effect would fire every radar/token request twice, and an
// aborted browser fetch does not stop the server's upstream CoinGecko/Jupiter calls (D22).
createRoot(document.getElementById("root")!).render(<App />);
