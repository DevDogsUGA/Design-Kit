import { getElementSelector } from "react-grab/primitives";

/** React Grab's selector can match several elements, so check it first. */
export function pathTo(element: Element): string {
  try {
    const short = getElementSelector(element);
    const found = document.querySelectorAll(short);
    if (found.length === 1 && found[0] === element) return short;
  } catch {
    // The selector is not valid CSS. Use positions.
  }
  const parts: string[] = [];
  for (
    let node: Element | null = element;
    node && node !== document.documentElement;
    node = node.parentElement
  ) {
    const siblings: Element[] = [...(node.parentElement?.children ?? [])];
    parts.unshift(`${node.localName}:nth-child(${siblings.indexOf(node) + 1})`);
  }
  return parts.join(" > ");
}
