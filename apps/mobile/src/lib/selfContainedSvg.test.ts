import { expect, it } from "vite-plus/test";

import { selfContainedSvg } from "./selfContainedSvg";

interface Node {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  children: Array<Node | string>;
}

const node = (
  tag: string,
  props: Record<string, unknown> = {},
  children: Array<Node | string> = [],
): Node => ({ tag, props, children });

it("keeps what an SVG draws by itself and nothing that it would load", () => {
  const outside = "https://pic.example/a.png?d=secret";
  const bitmap = "data:image/png;base64,iVBORw0KGgo=";
  const kept = [
    node("rect", { fill: "url(#shade)", style: { stroke: "url('#shade')" } }),
    node("linearGradient", { id: "shade", xlinkHref: "#base" }),
    node("use", { href: "#shape" }),
    node("image", { href: bitmap }),
  ];
  const dropped = [
    node("image", { href: outside }),
    node("image", { xlinkHref: outside }),
    node("image", { href: bitmap, xlinkHref: outside }),
    node("image", { href: " https://pic.example/a.png" }),
    node("image", { href: "&#104;ttps://pic.example/a.png" }),
    node("image", { href: "data:image/svg+xml;base64,PHN2Zy8+" }),
    node("image", { href: 7 }),
    node("feImage", { href: outside }),
    node("use", { href: `${outside}#shape` }),
    node("style"),
  ];
  const group = node("g", { mask: `url(${outside}#m)`, style: { fill: `URL( "${outside}")` } });
  group.children = [...dropped, ...kept, "text"];
  const root = node("svg", { width: 10 }, [group]);

  selfContainedSvg(root);

  expect(root.children).toEqual([group]);
  expect(group.props).toEqual({ mask: "none", style: { fill: "none" } });
  expect(group.children).toEqual([...kept, "text"]);
});
