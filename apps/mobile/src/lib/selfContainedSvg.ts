interface SvgNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  children: Array<SvgNode | string>;
}

/** Another SVG would be a document with loads of its own. */
const BITMAP_DATA_URL = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp)[;,]/i;
const OUTSIDE_CSS_URL = /url\(\s*(?!["']?#)/i;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** A node may refer to its own document, and an image also to a bitmap written out in it. */
const loadsNothing = ({ tag, props }: SvgNode) =>
  tag !== "style" &&
  Object.entries(props).every(
    ([name, value]) =>
      !/(?:href|^src)$/i.test(name) ||
      (typeof value === "string" &&
        (value.startsWith("#") || (tag === "image" && BITMAP_DATA_URL.test(value)))),
  );

function withoutOutsideCss(props: Record<string, unknown>) {
  for (const [name, value] of Object.entries(props)) {
    if (typeof value === "string" && OUTSIDE_CSS_URL.test(value)) props[name] = "none";
    else if (isObject(value)) withoutOutsideCss(value);
  }
}

/**
 * A parsed SVG without the nodes and styles that make a renderer load something: the address could
 * carry what a VM thread's agent read, and an allowed host's SVG can name any other host.
 */
export function selfContainedSvg<Node extends SvgNode>(root: Node): Node {
  withoutOutsideCss(root.props);
  root.children = root.children.flatMap((child) =>
    typeof child === "string" ? child : loadsNothing(child) ? selfContainedSvg(child) : [],
  );
  return root;
}
