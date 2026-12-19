import addonThemes, { withThemeByClassName } from "@storybook/addon-themes";
import { createStorybookPreview } from "@devdogsuga/design-kit/storybook";

import "../src/styles/app.css";

export default createStorybookPreview({
  addons: [addonThemes()],
  decorators: [
    withThemeByClassName({
      themes: { light: "", dark: "dark" },
      defaultTheme: "light",
    }),
  ],
});
