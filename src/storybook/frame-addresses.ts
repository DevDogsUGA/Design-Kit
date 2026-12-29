/**
 * A script for the preview page of a bundle. Storybook serves the public folder
 * of an app from the root of its own server, so a story can write
 * `<img src="/logo.png">`. A published preview is in a folder of a site, and
 * there the browser would look at the root of that site. Vite corrects only what
 * it reads itself, such as a style sheet. So this script puts the folder in front
 * of such an address, also in an inline style. It is a text, because it has to
 * run before every module. At the root of a server, nothing changes.
 *
 * It leaves out what a story fetches, a sheet that a script writes, and the
 * insides of a shadow root. An `<a href>` stays too, because it loads nothing.
 */
export const ADDRESS_SCRIPT = `{
  const folder = location.pathname.replace(/[^/]*$/, "");
  const isRoot = (text) =>
    /^\\/(?!\\/)/.test(text) && !text.startsWith(folder);
  const fix = (text) => (isRoot(text) ? folder + text.slice(1) : text);
  const fixes = {
    src: fix,
    poster: fix,
    href: fix,
    // Spaces end an address, and a comma at its end does too. A data URL has
    // others.
    srcset: (text) =>
      text.replace(
        /([\\s,]*)(\\S*[^\\s,])(,+|[^,]*(?:,|$))/g,
        (_, before, one, after) => before + fix(one) + after,
      ),
  };
  const fixUrls = (text) =>
    text.replace(/(url\\(\\s*["']?)(\\/[^"')]*)/g, (_, before, one) => before + fix(one));
  const loads = "img, source, video, audio, track, embed, input, link, image";
  const correct = (element) => {
    if (element.matches(loads))
      for (const [name, change] of Object.entries(fixes)) {
        const text = element.getAttribute(name);
        const next = text && change(text);
        if (next !== text) element.setAttribute(name, next);
      }
    if (element.getAttribute("style")?.includes("url("))
      for (const name of [...element.style]) {
        const text = element.style.getPropertyValue(name);
        const next = fixUrls(text);
        if (next !== text)
          element.style.setProperty(name, next, element.style.getPropertyPriority(name));
      }
  };
  if (folder !== "/") {
    new MutationObserver((changes) => {
      for (const { type, target, addedNodes } of changes) {
        if (type === "attributes") correct(target);
        for (const node of addedNodes)
          if (node instanceof Element)
            for (const one of [node, ...node.querySelectorAll("*")]) correct(one);
      }
    }).observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [...Object.keys(fixes), "style"],
    });
    // A script can load an image that never gets into the page.
    const { prototype } = HTMLImageElement;
    for (const name of ["src", "srcset"]) {
      const own = Object.getOwnPropertyDescriptor(prototype, name);
      Object.defineProperty(prototype, name, {
        ...own,
        set(text) {
          own.set.call(this, fixes[name](String(text)));
        },
      });
    }
  }
}`;

/**
 * A comment, an element whose content is only text, or another tag. So a tag in a
 * comment, in a script or in the value of an attribute is no tag here. A script
 * with `<!--` can have the text `</script>` inside a string, and this does not
 * know that.
 */
const HTML_PART =
  /<!--(?:-?>|[^]*?(?:--!?>|$))|<(script|style|textarea|title|noscript|iframe|noembed|noframes|xmp)(?=[\s/>])((?:[^"'>]|"[^"]*"|'[^']*')*)>[^]*?(?:<\/\1(?=[\s/>])|$)|<[a-z](?:[^"'>]|"[^"]*"|'[^']*')*>/gi;
const ATTRIBUTE =
  /([^\s"'/>=][^\s/>=]*)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>][^\s>]*))?/g;

/**
 * The same for the scripts in `preview-head.html`, which the browser loads before
 * a script could correct them.
 */
export const fixScripts = (html: string): string =>
  html.replace(
    HTML_PART,
    (part: string, name?: string, attributes: string = "") => {
      if (name?.toLowerCase() !== "script") return part;
      const start = `<${name}`.length;
      return (
        part.slice(0, start) +
        fixSource(attributes) +
        part.slice(start + attributes.length)
      );
    },
  );

/** A character of an attribute, as itself or as a reference such as `&#47;`. */
const character = (itself: string, code: number, name: string): string =>
  `(?:${itself}|&#0*${code}(?!\\d);?|&#x0*${code.toString(16)}(?![\\da-f]);?|&${name};)`;
const SLASH = character("/", 47, "sol");
/** The browser removes these from the whole address. */
const BREAK = `(?:${character("\\t", 9, "Tab")}|${character("\\n", 10, "NewLine")}|${character("\\r", 13, "CR")})`;
/** The start of an address from the root, and not of one with another host. */
const ROOT = new RegExp(
  `^(["']?)(?:${BREAK}|${character("\\s", 32, "Space")})*${SLASH}(?!${BREAK}*(?:${SLASH}|${character("\\\\", 92, "bsol")}))`,
  "i",
);

/** The browser ignores spaces around an address, and a second `src`. */
function fixSource(attributes: string): string {
  let isFixed = false;
  return attributes.replace(
    ATTRIBUTE,
    (all: string, name: string, equals = "", value = "") => {
      if (isFixed || name.toLowerCase() !== "src") return all;
      isFixed = true;
      return name + equals + value.replace(ROOT, "$1./");
    },
  );
}
