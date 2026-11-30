import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { AdminErrorBoundary } from "./components/AppErrorBoundary";
import { installAdminGlobalErrorHandlers } from "./lib/telemetry";
import "./style.css";

installAdminGlobalErrorHandlers();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AdminErrorBoundary>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </AdminErrorBoundary>
  </React.StrictMode>,
);

