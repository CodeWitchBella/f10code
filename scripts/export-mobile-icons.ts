#!/usr/bin/env node

// Renders the mobile app's icons and marks from F10 Code's icon sources (assets/f10*/icon.svg).
// iOS masks the corners itself and rejects transparency, so its icons are full bleed and opaque.
// Android masks a 72dp safe area inside 108dp, so its adaptive foreground is the glyph alone.
// The welcome artwork's mark is the glyph, and its still fallback is the motion's last frame.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import sharp from "sharp";

import { duration, layers, motion } from "../packages/client-runtime/src/welcomeMotion.ts";

const ADAPTIVE_CANVAS = 432;
const NOTIFICATION_CANVAS = 96;
const IOS_CANVAS = 1024;
// The "f10" glyph's bounds in its path's own coordinates.
const GLYPH = { x: 24, y: -214, width: 500, height: 218 };
const ADAPTIVE_GLYPH_FRACTION = 0.56;
const NOTIFICATION_GLYPH_FRACTION = 0.92;
const DEVELOPMENT_BACKGROUND = "#347FF8";
const OUTPUT_DIRECTORY = "apps/mobile/assets";
const WELCOME_DIRECTORY = `${OUTPUT_DIRECTORY}/welcome-motion`;
// welcomeMotion.ts lays out a 640-unit-wide illustration; its images are drawn at 3x.
const WELCOME_SCALE = 3;
const WELCOME_MARK = { width: 420, height: 324, glyphFraction: 0.8 };
// The light welcome's horizon is near white, so its mark is the dark of the app icon's tile.
const LIGHT_WELCOME_GRADIENT = { from: "#26262b", to: "#09090b" };

export class MobileIconRenderError extends Schema.TaggedError<MobileIconRenderError>()(
  "MobileIconRenderError",
  { layer: Schema.String, cause: Schema.Defect() },
) {}

const glyphPath = (icon: string) => {
  const d = icon.match(/<path d="([^"]+)"/)?.[1];
  if (d === undefined) throw new Error("assets/f10/icon.svg has no glyph path");
  return d;
};

const centeredGlyph = (d: string, size: number, fraction: number) => {
  const scale = (size * fraction) / GLYPH.width;
  const tx = (size - GLYPH.width * scale) / 2 - GLYPH.x * scale;
  const ty = (size - GLYPH.height * scale) / 2 - GLYPH.y * scale;
  return `<path d="${d}" transform="translate(${tx.toFixed(3)} ${ty.toFixed(3)}) scale(${scale.toFixed(4)})" fill="#fff"/>`;
};

const canvasSvg = (size: number, inner: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${inner}</svg>`;

// The desktop icon's rounded tile, stretched to the canvas edge.
const fullBleed = (icon: string) =>
  icon.replaceAll(
    '<rect x="24" y="24" width="976" height="976" rx="224"',
    '<rect x="0" y="0" width="1024" height="1024"',
  );

const withoutGlyph = (icon: string) => icon.replace(/<path d="[^"]+"[^>]*\/>/, "");

const gradientDefs = (icon: string) => {
  const defs = icon.match(/<defs>[\s\S]*?<\/defs>/)?.[0];
  if (defs === undefined) throw new Error("assets/f10/icon.svg has no gradient");
  return defs;
};

const lightGradientDefs = `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${LIGHT_WELCOME_GRADIENT.from}"/><stop offset="1" stop-color="${LIGHT_WELCOME_GRADIENT.to}"/></linearGradient></defs>`;

const welcomeMarkSvg = (defs: string, d: string) => {
  const { width, height, glyphFraction } = WELCOME_MARK;
  const scale = (width * glyphFraction) / GLYPH.width;
  const tx = (width - GLYPH.width * scale) / 2 - GLYPH.x * scale;
  const ty = (height - GLYPH.height * scale) / 2 - GLYPH.y * scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${defs}<path d="${d}" transform="translate(${tx.toFixed(3)} ${ty.toFixed(3)}) scale(${scale.toFixed(4)})" fill="url(#g)"/></svg>`;
};

const welcomeStill = (images: Record<(typeof layers)[number]["name"], Buffer>) =>
  Effect.tryPromise({
    try: async () => {
      const overlays: Array<{ input: Buffer; left: number; top: number }> = [];
      for (const layer of layers) {
        if (layer.name === "horizon") continue;
        const frame = motion(layer, duration);
        if (frame.opacity <= 0) continue;
        const width = Math.max(1, Math.round(layer.width * frame.scaleX * WELCOME_SCALE));
        const height = Math.max(1, Math.round(layer.height * frame.scaleY * WELCOME_SCALE));
        const image = await sharp(images[layer.name])
          .resize(width, height, { fit: "fill" })
          .rotate((frame.rotation * 180) / Math.PI, { background: "#0000" })
          .ensureAlpha()
          .linear([1, 1, 1, frame.opacity], [0, 0, 0, 0])
          .png()
          .toBuffer({ resolveWithObject: true });
        const centerX = (frame.x + layer.width / 2) * WELCOME_SCALE;
        const centerY = (frame.y + layer.height / 2) * WELCOME_SCALE;
        overlays.push({
          input: image.data,
          left: Math.round(centerX - image.info.width / 2),
          top: Math.round(centerY - image.info.height / 2),
        });
      }
      return sharp(images.horizon)
        .composite(overlays)
        .jpeg({ quality: 86, progressive: true })
        .toBuffer();
    },
    catch: (cause) => new MobileIconRenderError({ layer: "welcome", cause }),
  });

const rasterize = (layer: string, svg: string, size: number, opaque = false) =>
  Effect.tryPromise({
    try: () => {
      const image = sharp(Buffer.from(svg)).resize(size, size);
      return (opaque ? image.removeAlpha() : image).png().toBuffer();
    },
    catch: (cause) => new MobileIconRenderError({ layer, cause }),
  });

const exportMobileIcons = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const release = yield* fs.readFileString(path.join(repositoryRoot, "assets/f10/icon.svg"));
  const nightly = yield* fs.readFileString(
    path.join(repositoryRoot, "assets/f10-nightly/icon.svg"),
  );
  const d = glyphPath(release);
  const glyph = (size: number, fraction: number) =>
    canvasSvg(size, centeredGlyph(d, size, fraction));
  const development = fullBleed(release).replace(
    '<rect x="0" y="0" width="1024" height="1024" fill="#000"',
    `<rect x="0" y="0" width="1024" height="1024" fill="${DEVELOPMENT_BACKGROUND}"`,
  );
  const wordmark = yield* rasterize(
    "foreground",
    glyph(ADAPTIVE_CANVAS, ADAPTIVE_GLYPH_FRACTION),
    ADAPTIVE_CANVAS,
  );
  // A wide viewBox, as the iOS widgets draw the mark into a 3:2 frame.
  const widgetHeight = (GLYPH.width * 2) / 3;
  const widgetMark = `<svg viewBox="${GLYPH.x} ${GLYPH.y + GLYPH.height / 2 - widgetHeight / 2} ${GLYPH.width} ${widgetHeight}" fill="none" xmlns="http://www.w3.org/2000/svg">\n<path d="${d}" fill="black"/>\n</svg>\n`;
  const renderWelcomeMark = (layer: string, defs: string) =>
    Effect.tryPromise({
      try: () =>
        sharp(Buffer.from(welcomeMarkSvg(defs, d)))
          .png()
          .toBuffer(),
      catch: (cause) => new MobileIconRenderError({ layer, cause }),
    });
  const welcomeMark = yield* renderWelcomeMark("welcome-mark", gradientDefs(release));
  const welcomeLayer = (name: string) =>
    fs.readFile(path.join(repositoryRoot, WELCOME_DIRECTORY, name)).pipe(Effect.map(Buffer.from));
  const welcome = yield* welcomeStill({
    horizon: yield* welcomeLayer("horizon.jpg"),
    orbits: yield* welcomeLayer("orbits.png"),
    light: yield* welcomeLayer("light.png"),
    trail: yield* welcomeLayer("trail.png"),
    spark: yield* welcomeLayer("spark.png"),
    mark: welcomeMark,
  });
  const outputs = [
    ["ios-icon.png", yield* rasterize("ios", fullBleed(release), IOS_CANVAS, true)],
    ["ios-icon-nightly.png", yield* rasterize("ios-nightly", fullBleed(nightly), IOS_CANVAS, true)],
    ["ios-icon-dev.png", yield* rasterize("ios-dev", development, IOS_CANVAS, true)],
    ["android-icon-foreground.png", wordmark],
    ["android-icon-mark.png", wordmark],
    [
      "android-icon-background-nightly.png",
      yield* rasterize("nightly-background", withoutGlyph(fullBleed(nightly)), ADAPTIVE_CANVAS),
    ],
    [
      "android-notification-icon.png",
      yield* rasterize(
        "notification",
        glyph(NOTIFICATION_CANVAS, NOTIFICATION_GLYPH_FRACTION),
        NOTIFICATION_CANVAS,
      ),
    ],
    ["widget/T3Mark.svg", widgetMark],
    ["welcome-motion/mark.png", welcomeMark],
    [
      "welcome-motion/light/mark.png",
      yield* renderWelcomeMark("welcome-light-mark", lightGradientDefs),
    ],
    ["welcome.jpg", welcome],
  ] as const;
  for (const [name, contents] of outputs) {
    yield* fs.writeFile(
      path.join(repositoryRoot, OUTPUT_DIRECTORY, name),
      typeof contents === "string" ? new TextEncoder().encode(contents) : contents,
    );
    yield* Console.log(`wrote ${OUTPUT_DIRECTORY}/${name}`);
  }
});

if (import.meta.main) {
  exportMobileIcons.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
