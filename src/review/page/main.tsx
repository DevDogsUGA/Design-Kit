import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ReviewPage } from "./page";

const root = document.getElementById("studio");
if (root)
  createRoot(root).render(
    <StrictMode>
      <ReviewPage />
    </StrictMode>,
  );
