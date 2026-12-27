import { describe, expect, it } from "vitest";
import {
  canJoin,
  codeNames,
  listPieces,
  settableNames,
} from "../../src/review/code-names";

describe("a name that code joins", () => {
  it.each([
    ["btn-shadow", '`btn-${tone}`; tone = "shadow"'],
    ["btn-shadow", '["btn", "shadow"].join("-")'],
    ["btn-shadow", '"btn-" + (isFlat ? "flat" : "shadow")'],
    ["btn-shadow", 'kebab("btnShadow")'],
    ["btn-shadow", "`btn-${key}`; const all = { shadow: 1 }"],
    ["btn-shadow", '`btn-${tone}`; type Tone = "shadow"'],
    ["btn-shadow-lg", '`btn-${tone}-${size}`; ["shadow", "lg"]'],
    ["badgeLarge", '`badge${size}`; size = "Large"'],
    ["tier-3", "`tier-${index}`"],
    ["size-s", '`size-${size}`; size = "s"'],
    ["wave", '"animate-[wave_1s]"'],
    ["data-kind", '{ [`data-${key}`]: 1 }; key = "kind"'],
  ])("is %s for %s", (name, code) => {
    expect(canJoin(name, codeNames(code, "a.tsx").pieces)).toBe(true);
  });

  it.each([
    ["btn-shadow", '".btn"; "shadow-secondary"; "-"'],
    ["btn-shadow", '"btn"; "shadow"'],
    ["btn-shadow", '"btn-"; // shadow'],
    ["btn-shadow", 'const a = <p title="btn-">shadow</p>'],
    ["btn-shadow", '"btn-"; import "shadow"; import("shadow")'],
    ["btn-shadow", '"btn-"; const SHADOW = 1'],
    ["btn-shadow", '["b", "t", "n", "-", "shadow"]'],
  ])("is not %s for %s", (name, code) => {
    expect(canJoin(name, codeNames(code, "a.tsx").pieces)).toBe(false);
  });

  it("asks only about the pieces that listPieces gives", () => {
    expect([...listPieces(["aB"])].sort()).toEqual(["a", "ab", "b"]);
  });
});

describe("the names that a page can set", () => {
  it.each([
    ['<p className="hero md:wide" data-kind="x" />', "hero wide data-kind"],
    ['<p className={cn(isOpen ? "hero" : `wide ${more}`)} />', "hero wide"],
    ["<p id={`hero-${size}`} className={`${size}-hero ${a}hero${b}`} />", ""],
    [
      '<p id={"hero" + size} className={"x " + (a + "hero")} style={"wide " + b} />',
      "wide",
    ],
    ['type A = "hero"; import "hero"; export * from "hero"', ""],
    ['".hero [data-kind] #wide"; // hero', ""],
    ["const hero = <p>hero</p>;", ""],
    ['<p className={clsx("wide", { hero: isOpen })} />', "hero wide"],
    ["<p className={cn({ hero, [wide]: 1 })} />", "hero"],
    ['<A className={({ isActive }) => (isActive ? "hero" : "")} />', "hero"],
    ["save({ hero: 1 })", ""],
    ['<A className="hero" title={a.className == b} />', "hero"],
    ['<A icon={<i className="hero" />} />', "hero"],
    ['read(event.currentTarget.getAttribute("data-kind"))', ""],
  ])("on one element in %s are %s", (code, names) => {
    const { onElement, onPage } = settableNames(code, "a.tsx");
    expect(
      ["hero", "wide", "data-kind"].filter((name) => onElement.has(name)),
    ).toEqual(names.split(" ").filter(Boolean));
    expect(onPage).toEqual(new Set());
  });

  it.each([
    ['<html className="hero" data-kind="x"><p className="wide" /></html>'],
    ['<body className={cn("hero", { "data-kind": 1 })}><p id="wide" /></body>'],
    [
      'const root = document.documentElement; root.classList.add("hero"); root.dataset.kind = "x"; <p className="wide" />',
    ],
    [
      'document.body.setAttribute("data-kind", "hero"); <p className={cn("wide")} />',
    ],
    [
      '<p className="wide" ref={() => { document.body.dataset.kind = "x"; root.className = "hero"; }} />',
    ],
    ['document.querySelector("html")?.setAttribute("data-kind", "hero")'],
    // Whatever the element is.
    ['ref.current.setAttribute("data-kind", "hero")'],
    ['a.dataset.kind ??= "x"; b.className ||= "hero"'],
    ['const { body } = doc; body.dataset.kind = "hero"'],
    ['a["className"] = "hero"; Object.assign(a.dataset, { "data-kind": "x" })'],
    ['$("body").addClass("hero").attr("data-kind", 1)'],
    ["\"const { body } = doc; body.classList.add('hero', 'data-kind')\""],
    [
      '<script dangerouslySetInnerHTML={{ __html: "document.documentElement.className = \'hero data-kind\'" }} />; "wide"',
    ],
    // Whatever the code is, and also when another file changes the element.
    [
      'const a = "hero", b = "data-kind"; <body className={a} {...{ [b]: 1 }} />',
    ],
    ['Object.assign(body, { className: "hero" }, { "data-kind": "x" })'],
    ['Object.assign(document.body.dataset, { kind: "hero" })'],
    ['set(body.dataset, ["kind", "hero"])'],
    ["<script>{\"Object.assign(b.dataset, { kind: 'hero' })\"}</script>"],
    ['<Helmet bodyAttributes={{ class: "hero", "data-kind": "x" }} />'],
    ['<button onClick={apply.bind(null, "hero", "data-kind")} />'],
    ['<button onClick={() => apply("hero", "data-kind")} />'],
    ['createElement("body", { className: "hero", "data-kind": 1 })'],
    ['for (const a in { hero: 1 }) b.classList.add(a, "data-kind")'],
    ['<Theme name="hero" attribute="data-kind" />'],
    ['b.removeAttribute("data-kind"); "hero"'],
  ])("on the whole page in %s are hero and data-kind", (code) => {
    const { onPage } = settableNames(code, "a.tsx");
    expect([...onPage]).toEqual(expect.arrayContaining(["hero", "data-kind"]));
  });

  it("leaves an attribute for a theme package to the whole page", () => {
    const code = '<Themes attribute="data-kind" className="hero" />';
    const { onElement, onPage } = settableNames(code, "a.tsx");
    expect([...onElement]).toEqual(["hero"]);
    expect([...onPage]).toEqual(["data-kind"]);
  });

  it.each([
    ['document.body.classList.add("hero", `wide`)', "hero wide"],
    ['document.body.classList.toggle("hero", kind === "wide")', "hero"],
    ['document.body.classList.replace("wide", "hero")', "hero"],
    [
      'document.documentElement.className = isOn ? "hero" : "wide"',
      "hero wide",
    ],
    ['document.body.setAttribute("class", "hero")', "hero"],
    ['window.document.body!.className += " hero"', "hero"],
    [
      'const root = document.documentElement; root.classList.add("hero")',
      "hero",
    ],
    ['const { body: b } = document; b.classList.add("hero")', "hero"],
    ['(root = document.body) => root.classList.add("hero")', "hero"],
    ['<p ref={() => document.body.classList.add("hero")} />', "hero"],
    ['<html className={cn("hero", font)} title="wide" />', "hero"],
    ["<script>{`document.body.className = 'hero'`}</script>", "hero"],
    // The value can be any name of the file.
    ['const all = ["hero"]; document.body.classList.add(...all)', "hero"],
    ['document.documentElement.classList.value = "hero"', "hero"],
    ['<Themes attribute="class" themes={["hero", "wide"]} />', "hero wide"],
    [
      'const root = document.body; const f = () => { root.className = "hero"; };',
      "hero",
    ],
    [
      'document.querySelector<HTMLElement>("html")?.classList.add("hero")',
      "hero",
    ],
    ['document.getElementsByTagName("body")[0].classList.add("hero")', "hero"],
    [
      '(document.querySelector(":root") as HTMLElement).className = "hero"',
      "hero",
    ],
    [
      'let root; const f = () => root.classList.add("hero"); root = document.body;',
      "hero",
    ],
    [
      'let root; const f = () => { const a = root ?? other; a.className = "hero"; }; root ??= document.body;',
      "hero",
    ],
    [
      'import { ThemeProvider as P } from "x"; <P attribute="class" value="hero" />',
      "hero",
    ],
    [
      'const doc = ref.current.ownerDocument; doc.querySelector("body").className = "hero"',
      "hero",
    ],
    ['getDocument()?.querySelector(":root").classList.add("hero")', "hero"],
    ['const doc = document; doc.body.className = "hero"', "hero"],
    ['const { body: $body } = document; $body.className = "hero"', "hero"],
    ['const { body: raíz } = document; raíz.className = "hero"', "hero"],
    ['({ body } = document) => { body.className = "hero"; }', "hero"],
    [
      'const { body: b }: Document = event.currentTarget.ownerDocument; b.className = "hero"',
      "hero",
    ],
    [
      'const { document: { body: { classList: c } } } = window; c.add("hero")',
      "hero",
    ],
    ['const { classList } = document.body; classList.toggle("hero")', "hero"],
    ['const list = getDocument(a).body.classList; list.add("hero")', "hero"],
    ['document.body.classList[isOn ? "remove" : "add"]("hero")', "hero"],
    ['document.body.className ||= "hero"', "hero"],
    ['a.closest("body:not(.dark)").className = "hero"', "hero"],
    ['const [b] = d.querySelectorAll("body"); b.className = "hero"', "hero"],
    ['<body ref={r} />; r.current.classList.add("hero")', "hero"],
    // One name for two elements counts for both, in the whole file.
    [
      'const f = () => { const root = document.body; root.className = "hero"; }; const g = () => { const root = ref.current; root.className = "wide"; };',
      "hero wide",
    ],
    [
      'const root = document.body; const f = () => { if (a) { const root = b; } root.classList.add("hero"); };',
      "hero",
    ],
    [
      'const root = document.body; for (const root of all) root.focus(); root.className = "hero";',
      "hero",
    ],
    [
      'const f = () => { if (a) { var root = document.body; } root?.classList.add("hero"); };',
      "hero",
    ],
    // These change another element, or no class.
    ['<Observer attribute="class" className="hero" />', ""],
    ['document.querySelector("body > p").className = "hero"', ""],
    ['const { body: b } = await load(); save("hero", b.text)', ""],
    ['request.body.kind = "hero"; send(request.body, "hero")', ""],
    ['document.body.style.overflow = "hidden"; const a = "hero"', ""],
    ['document.body.append(a); a.classList.add("hero")', ""],
    ['document.body.classList.remove("hero")', ""],
    ['document.body.setAttribute("title", "hero")', ""],
    ['"hero"; <body style={{ alignItems: "wide" }} />', ""],
  ])("are for sure on the whole page in %s: %s", (code, names) => {
    const { onPageForSure } = settableNames(code, "a.tsx");
    expect(["hero", "wide"].filter((name) => onPageForSure.has(name))).toEqual(
      names.split(" ").filter(Boolean),
    );
  });
});
