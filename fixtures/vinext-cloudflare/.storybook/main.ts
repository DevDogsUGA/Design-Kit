import {
  createNextStorybookAliases,
  createStorybookMain,
} from "@devdogsuga/design-kit/storybook";

export default createStorybookMain({
  alias: createNextStorybookAliases(),
  disableTelemetry: true,
  hasDarkMode: false,
});
