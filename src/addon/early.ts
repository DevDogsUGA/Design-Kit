/**
 * The first script in the preview page of a bundle. It runs before every other
 * script of the app.
 */
import { ADDRESS_SCRIPT } from "../storybook/frame-addresses";
import { STORAGE_SCRIPT } from "../storybook/frame-storage";

for (const text of [ADDRESS_SCRIPT, STORAGE_SCRIPT]) {
  const script = document.createElement("script");
  script.textContent = text;
  document.head.append(script);
  script.remove();
}
