import React from "react";
import ReactDOM from "react-dom/client";

import App from "./App.jsx";
import "./index.css";

const rootElement =
  document.getElementById("root");

if (!rootElement) {
  throw new Error(
    "Không tìm thấy #root trong index.html"
  );
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
// Cache the app shell and same-origin assets so the editor can reopen offline
// after its first successful visit. Netlify Functions are explicitly excluded.
if (typeof window !== "undefined" && "serviceWorker" in navigator && window.location.protocol !== "file:") {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(error => {
      console.warn("CT ROBOT EDU: không đăng ký được offline cache", error);
    });
  }, { once: true });
}
