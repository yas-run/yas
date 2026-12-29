import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import {
  YAS_SURFACE_TEXT_INPUT_EVENT,
  YasSurfaceCanvas,
  demoteCodecSupport,
  detectCodecSupport,
  getCodecSupport,
  restoreCodecSupport,
  setAllowedCodecSupport,
  surfaceCanvasForInput,
} from "../YasSurfaceCanvas";
import type {
  RemoteSurfaceInput,
  SurfaceCursorImage,
  SurfaceTextInputEvent,
} from "../SurfaceStore";
import type { YasWorkspace } from "../YasWorkspace";
import { YasActivityStore } from "../activity";
import type { FsUploadOptions } from "../fsModel";
import type { SurfaceId, YasSurface } from "../types";
import type { SurfaceAxisEvent, SurfaceTouchPoint } from "../input";
import {
  SURFACE_POINTER_DOWN,
  SURFACE_POINTER_MOVE,
  SURFACE_POINTER_LEAVE,
  SURFACE_POINTER_UP,
  AXIS_SOURCE_CONTINUOUS,
  AXIS_SOURCE_FINGER,
  AXIS_SOURCE_WHEEL,
  SURFACE_TOUCH_CANCEL,
  SURFACE_TOUCH_DOWN,
  SURFACE_TOUCH_MOTION,
  SURFACE_TOUCH_UP,
} from "../input";
import {
  CODEC_SUPPORT_AV1,
  CODEC_SUPPORT_AV1_444,
  CODEC_SUPPORT_H264,
} from "../surfaceModel";

/** Minimal workspace stub: no connection, so the canvas never subscribes
 *  and layout can be exercised in isolation. */
function makeWorkspace(): YasWorkspace {
  return {
    getConnection: () => null,
    subscribe: () => () => {},
  } as unknown as YasWorkspace;
}

function attachCanvas(options?: { resizable?: boolean }) {
  const surface = new YasSurfaceCanvas({
    workspace: makeWorkspace(),
    connectionId: "conn-1" as never,
    surfaceId: 7n,
    resizable: options?.resizable,
  });
  const container = document.createElement("div");
  surface.attach(container);
  const canvas = surface.canvasElement;
  if (!canvas) throw new Error("Expected surface canvas");
  return { surface, canvas, container };
}

/** The store feeds this in; the stub workspace has no connection to do it. */
function setSurfaceInfo(
  surface: YasSurfaceCanvas,
  dims: { width: number; height: number; lw: number; lh: number },
) {
  (surface as unknown as { surface: YasSurface }).surface = {
    connectionId: "conn-1" as never,
    surfaceId: 7n,
    parentId: 0n,
    title: "t",
    appId: "a",
    width: dims.width,
    height: dims.height,
    logicalWidth: dims.lw,
    logicalHeight: dims.lh,
  };
}

/** What presentFromStore leaves behind once a decoded frame is on the canvas. */
function drawFrame(surface: YasSurfaceCanvas, width: number, height: number) {
  const canvas = surface.canvasElement!;
  canvas.width = width;
  canvas.height = height;
  (
    surface as unknown as { _lastFrameSize: { width: number; height: number } }
  )._lastFrameSize = { width, height };
}

function attachResizableCanvas(
  dims: { width: number; height: number; lw?: number; lh?: number },
  options?: { offerAccepted?: boolean },
) {
  let info: YasSurface = {
    connectionId: "conn-1" as never,
    surfaceId: 7n,
    parentId: 0n,
    title: "t",
    appId: "a",
    width: dims.width,
    height: dims.height,
    logicalWidth: dims.lw ?? dims.width,
    logicalHeight: dims.lh ?? dims.height,
  };
  let change: (() => void) | undefined;
  const acknowledgements: {
    width: number;
    applied: () => void;
  }[] = [];
  const withdrawSurfaceViewSize = vi.fn();
  const store = {
    getSurface: () => info,
    getCanvas: () => null,
    getCursor: () => "default",
    canDecodeVideo: false,
    generation: 0,
    onChange: (cb: () => void) => {
      change = cb;
      return () => {};
    },
    onCursor: () => () => {},
    onFrame: () => () => {},
  };
  const connection = {
    surfaceStore: store,
    allocSurfaceViewId: () => "view-1",
    offerSurfaceViewSize: (
      _surfaceId: SurfaceId,
      _viewId: string,
      width: number,
      _height: number,
      _scale120: number,
      onApplied?: () => void,
    ) => {
      acknowledgements.push({
        width,
        applied: onApplied ?? (() => {}),
      });
      return options?.offerAccepted ?? true;
    },
    withdrawSurfaceViewSize,
  };
  const workspace = {
    getConnection: () => connection,
    subscribe: () => () => {},
  } as unknown as YasWorkspace;
  const surface = new YasSurfaceCanvas({
    workspace,
    connectionId: "conn-1" as never,
    surfaceId: 7n,
    resizable: true,
  });
  surface.attach(document.createElement("div"));
  return {
    surface,
    canvas: surface.canvasElement!,
    acknowledgements,
    withdrawSurfaceViewSize,
    update(next: { width: number; height: number; lw?: number; lh?: number }) {
      info = {
        ...info,
        width: next.width,
        height: next.height,
        logicalWidth: next.lw ?? next.width,
        logicalHeight: next.lh ?? next.height,
      };
      change?.();
    },
  };
}

describe("YasSurfaceCanvas layout", () => {
  it("uses direct touch by default", () => {
    const surface = new YasSurfaceCanvas({
      workspace: makeWorkspace(),
      connectionId: "conn-1" as never,
      surfaceId: 7n,
    });
    expect(surface.touchMode).toBe("direct");
  });

  it("draws another client's pointer over the shared surface", () => {
    const { surface, canvas, container } = attachCanvas();
    setSurfaceInfo(surface, { width: 640, height: 480, lw: 640, lh: 480 });
    surface.setDisplaySize(640, 480, 120);

    const internal = surface as unknown as {
      remoteInput: {
        pointer: { x: number; y: number }[];
        touch: { x: number; y: number }[];
      } | null;
      remoteCursor:
        | { kind: "named"; name: string }
        | { kind: "hidden" }
        | {
            kind: "custom";
            url: string;
            hotspotX: number;
            hotspotY: number;
            width: number;
            height: number;
          };
      updateRemotePointerOverlay(): void;
    };
    internal.remoteInput = { pointer: [{ x: 123, y: 234 }], touch: [] };
    internal.updateRemotePointerOverlay();

    const overlay = container.querySelector<SVGSVGElement>(
      "[data-yas-remote-pointer]",
    );
    const glyph = overlay?.querySelector("path");
    expect(overlay?.style.visibility).toBe("visible");
    expect(overlay?.getAttribute("viewBox")).toBe("0 0 640 480");
    expect(glyph?.getAttribute("transform")).toBe(
      "translate(123 234) scale(1)",
    );
    expect(overlay?.style.left).toBe(canvas.style.left);
    expect(overlay?.style.top).toBe(canvas.style.top);
    expect(overlay?.style.width).toBe(canvas.style.width);
    expect(overlay?.style.height).toBe(canvas.style.height);

    const arrowPath = glyph?.getAttribute("d");
    internal.remoteCursor = { kind: "named", name: "vertical-text" };
    internal.updateRemotePointerOverlay();
    expect(glyph?.getAttribute("d")).not.toBe(arrowPath);
    expect(glyph?.getAttribute("transform")).toBe(
      "translate(123 234) scale(1) rotate(90)",
    );

    internal.remoteCursor = {
      kind: "custom",
      url: "blob:cursor",
      hotspotX: 4,
      hotspotY: 5,
      width: 32,
      height: 24,
    };
    internal.updateRemotePointerOverlay();
    const image = overlay?.querySelector("image");
    expect(glyph?.style.display).toBe("none");
    expect(image?.getAttribute("href")).toBe("blob:cursor");
    expect(image?.getAttribute("x")).toBe("119");
    expect(image?.getAttribute("y")).toBe("229");
    expect(image?.getAttribute("width")).toBe("32");
    expect(image?.getAttribute("height")).toBe("24");

    internal.remoteCursor = { kind: "hidden" };
    internal.updateRemotePointerOverlay();
    expect(overlay?.style.visibility).toBe("hidden");

    internal.remoteInput = null;
    internal.updateRemotePointerOverlay();
    expect(overlay?.style.visibility).toBe("hidden");
    surface.dispose();
  });

  // The hotspot is logical but the PNG dimensions are buffer pixels. The
  // cursor's own scale normalizes its artwork before the surface scale places it.
  it("normalizes a high-DPI custom cursor before placing it", () => {
    const { surface, container } = attachCanvas();
    setSurfaceInfo(surface, { width: 1280, height: 960, lw: 640, lh: 480 });
    surface.setDisplaySize(1280, 960, 240);

    const internal = surface as unknown as {
      remoteInput: {
        pointer: { x: number; y: number }[];
        touch: { x: number; y: number }[];
      } | null;
      remoteCursor: unknown;
      updateRemotePointerOverlay(): void;
    };
    internal.remoteInput = { pointer: [{ x: 100, y: 200 }], touch: [] };
    internal.remoteCursor = {
      kind: "custom",
      url: "blob:cursor",
      hotspotX: 4,
      hotspotY: 5,
      width: 32,
      height: 24,
      scale120: 240,
    };
    internal.updateRemotePointerOverlay();

    const image = container.querySelector("image");
    // cursorScale = 1280 / 640 = 2.
    expect(image?.getAttribute("x")).toBe("92");
    expect(image?.getAttribute("y")).toBe("190");
    expect(image?.getAttribute("width")).toBe("32");
    expect(image?.getAttribute("height")).toBe("24");
    surface.dispose();
  });

  it("draws one ring per remote finger and drops them as they lift", () => {
    const { surface, container } = attachCanvas();
    setSurfaceInfo(surface, { width: 640, height: 480, lw: 640, lh: 480 });
    surface.setDisplaySize(640, 480, 120);

    const internal = surface as unknown as {
      remoteInput: {
        pointer: { x: number; y: number }[];
        touch: { x: number; y: number }[];
      } | null;
      remoteCursor: unknown;
      updateRemotePointerOverlay(): void;
    };
    const rings = () => [...container.querySelectorAll("circle")];

    internal.remoteInput = {
      pointer: [],
      touch: [
        { x: 10, y: 20 },
        { x: 30, y: 40 },
        { x: 50, y: 60 },
      ],
    };
    internal.updateRemotePointerOverlay();
    const overlay = container.querySelector<SVGSVGElement>(
      "[data-yas-remote-pointer]",
    );
    expect(overlay?.style.visibility).toBe("visible");
    expect(
      rings().map((c) => [c.getAttribute("cx"), c.getAttribute("cy")]),
    ).toEqual([
      ["10", "20"],
      ["30", "40"],
      ["50", "60"],
    ]);
    // The cursor glyph belongs to a pointer, not to fingers.
    expect(container.querySelector<SVGPathElement>("path")?.style.display).toBe(
      "none",
    );

    // Two fingers lift: the pool shrinks rather than leaving stale rings.
    internal.remoteInput = { pointer: [], touch: [{ x: 11, y: 21 }] };
    internal.updateRemotePointerOverlay();
    expect(rings().map((c) => c.getAttribute("cx"))).toEqual(["11"]);

    // An app hiding its cursor must not hide someone else's fingers.
    internal.remoteCursor = { kind: "hidden" };
    internal.updateRemotePointerOverlay();
    expect(overlay?.style.visibility).toBe("visible");

    internal.remoteInput = null;
    internal.updateRemotePointerOverlay();
    expect(overlay?.style.visibility).toBe("hidden");
    expect(rings()).toHaveLength(0);
    surface.dispose();
  });

  // One viewer can drive a mouse and a touchscreen at once, so the marks are two
  // independent sets: lifting a finger must not erase the cursor, and a pointer
  // leave must not erase the fingers.
  it("draws a remote cursor and remote fingers at the same time", () => {
    const { surface, container } = attachCanvas();
    setSurfaceInfo(surface, { width: 640, height: 480, lw: 640, lh: 480 });
    surface.setDisplaySize(640, 480, 120);

    const internal = surface as unknown as {
      remoteInput: {
        pointer: { x: number; y: number }[];
        touch: { x: number; y: number }[];
      } | null;
      updateRemotePointerOverlay(): void;
    };
    const glyph = () => container.querySelector<SVGPathElement>("path");
    const rings = () => [...container.querySelectorAll("circle")];

    internal.remoteInput = {
      pointer: [{ x: 5, y: 6 }],
      touch: [{ x: 10, y: 20 }],
    };
    internal.updateRemotePointerOverlay();
    expect(glyph()?.style.display).toBe("");
    expect(glyph()?.getAttribute("transform")).toBe("translate(5 6) scale(1)");
    expect(rings().map((c) => c.getAttribute("cx"))).toEqual(["10"]);

    // The finger lifts; the cursor stays.
    internal.remoteInput = { pointer: [{ x: 5, y: 6 }], touch: [] };
    internal.updateRemotePointerOverlay();
    expect(glyph()?.style.display).toBe("");
    expect(rings()).toHaveLength(0);

    // The pointer leaves; the finger would stay.
    internal.remoteInput = { pointer: [], touch: [{ x: 10, y: 20 }] };
    internal.updateRemotePointerOverlay();
    expect(glyph()?.style.display).toBe("none");
    expect(rings().map((c) => c.getAttribute("cx"))).toEqual(["10"]);
    surface.dispose();
  });

  it("fills the container until a display size is known", () => {
    const { surface, canvas } = attachCanvas();
    expect(canvas.style.width).toBe("100%");
    expect(canvas.style.height).toBe("100%");
    expect(canvas.style.objectFit).toBe("contain");
    surface.dispose();
  });

  it.each(["surface", "connection"] as const)(
    "clears retained SDR/HDR pixels when the %s identity changes without a cached frame",
    (identity) => {
      const { surface, canvas } = attachCanvas();
      const clearRect = vi.fn();
      const disposeHdr = vi.fn();
      const internal = surface as unknown as {
        ctx: CanvasRenderingContext2D;
        hdrPresenter: { dispose(): void } | null;
        presentFromStore(store: { getCanvas(): HTMLCanvasElement }): void;
      };
      internal.ctx = {
        drawImage: vi.fn(),
        clearRect,
      } as unknown as CanvasRenderingContext2D;
      const source = document.createElement("canvas");
      source.width = 900;
      source.height = 600;
      internal.presentFromStore({ getCanvas: () => source });
      internal.hdrPresenter = { dispose: disposeHdr };
      canvas.style.opacity = "0";

      // Reapplying the same identity must retain its frame.
      surface.setSurfaceId(7n);
      surface.setConnectionId("conn-1");
      expect(clearRect).not.toHaveBeenCalled();
      expect(disposeHdr).not.toHaveBeenCalled();

      if (identity === "surface") surface.setSurfaceId(8n);
      else surface.setConnectionId("conn-2");
      expect(clearRect).toHaveBeenCalledWith(0, 0, 900, 600);
      expect(disposeHdr).toHaveBeenCalledOnce();
      expect(canvas.style.opacity).toBe("");
      surface.dispose();
    },
  );

  it("keeps an arriving resizable window 1:1 before its first measurement", () => {
    vi.stubGlobal("devicePixelRatio", 2);
    const { surface, canvas } = attachCanvas({ resizable: true });
    // A cached frame can be painted synchronously during attach(), before the
    // framework's ResizeObserver reports the pane. It must never inherit the
    // passive preview's 100%/contain footprint during that interval.
    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(480);
    expect(canvas.style.position).toBe("absolute");
    expect(canvas.style.width).toBe("320px");
    expect(canvas.style.height).toBe("240px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
    vi.unstubAllGlobals();
  });

  it("keeps a smaller frame 1:1 at the top-left", () => {
    const { surface, canvas } = attachCanvas();
    // A 640×480 frame in a view of 1280×960 device pixels at 2x. The frame
    // remains 640×480 device pixels, so it occupies 320×240 CSS pixels and
    // leaves the rest empty.
    drawFrame(surface, 640, 480);
    surface.setDisplaySize(1280, 960, 240);
    expect(canvas.style.position).toBe("absolute");
    expect(canvas.style.width).toBe("320px");
    expect(canvas.style.height).toBe("240px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    expect(canvas.style.objectPosition).toBe("left top");
    surface.dispose();
  });

  it("scales an adaptive coded frame to its paired viewer extent", () => {
    const { surface, canvas } = attachCanvas();
    const source = document.createElement("canvas");
    source.width = 468;
    source.height = 312;
    const internal = surface as unknown as {
      ctx: CanvasRenderingContext2D;
      presentFromStore(store: {
        getCanvas(id: SurfaceId): HTMLCanvasElement;
        getCanvasPresentationSize(id: SurfaceId): {
          width: number;
          height: number;
        };
      }): void;
    };
    internal.ctx = {
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D;

    surface.setDisplaySize(3744, 2498, 120);
    internal.presentFromStore({
      getCanvas: () => source,
      getCanvasPresentationSize: () => ({ width: 3744, height: 2498 }),
    });

    expect(canvas.width).toBe(468);
    expect(canvas.height).toBe(312);
    expect(canvas.style.width).toBe("3744px");
    expect(canvas.style.height).toBe("2498px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
  });

  it.each([1, 2])(
    "uses an adaptive frame's presentation extent before measurement at %dx DPR",
    (dpr) => {
      vi.stubGlobal("devicePixelRatio", dpr);
      const { surface, canvas, container } = attachCanvas({ resizable: true });
      const source = document.createElement("canvas");
      source.width = 200;
      source.height = 150;
      const internal = surface as unknown as {
        ctx: CanvasRenderingContext2D;
        presentFromStore(store: {
          getCanvas(id: SurfaceId): HTMLCanvasElement;
          getCanvasPresentationSize(id: SurfaceId): {
            width: number;
            height: number;
          };
        }): void;
      };
      internal.ctx = {
        drawImage: vi.fn(),
      } as unknown as CanvasRenderingContext2D;

      try {
        // Reload can deliver an adaptively reduced frame before the binding
        // reports the pane. Its encoded dimensions are not its display size.
        internal.presentFromStore({
          getCanvas: () => source,
          getCanvasPresentationSize: () => ({ width: 1600, height: 1200 }),
        });
        expect(canvas.width).toBe(200);
        expect(canvas.height).toBe(150);
        expect(canvas.style.width).toBe(`${1600 / dpr}px`);
        expect(canvas.style.height).toBe(`${1200 / dpr}px`);
        expect(canvas.style.left).toBe("0px");
        expect(canvas.style.top).toBe("0px");
        const overlay = container.querySelector<SVGSVGElement>(
          "[data-yas-remote-pointer]",
        )!;
        expect(overlay.style.width).toBe(canvas.style.width);
        expect(overlay.style.height).toBe(canvas.style.height);

        // The first measurement must leave the picture at the same extent.
        surface.setDisplaySize(1600, 1200, dpr * 120);
        expect(canvas.style.width).toBe(`${1600 / dpr}px`);
        expect(canvas.style.height).toBe(`${1200 / dpr}px`);
      } finally {
        surface.dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it("keeps an oversized live frame at its intended scale", () => {
    const { surface, canvas } = attachCanvas({ resizable: true });
    const source = document.createElement("canvas");
    source.width = 1600;
    source.height = 1200;
    const drawImage = vi.fn();
    const internal = surface as unknown as {
      ctx: CanvasRenderingContext2D;
      _presentHalvings: number;
      presentFromStore(store: {
        getCanvas(id: SurfaceId): HTMLCanvasElement;
      }): void;
    };
    internal.ctx = { drawImage } as unknown as CanvasRenderingContext2D;

    // The stale source is twice an 800×600-device-pixel pane. At 2x it
    // remains an 800×600 CSS picture clipped by the 400×300 CSS pane;
    // the live path must not halve the backing pixels or shrink its CSS box.
    surface.setDisplaySize(800, 600, 240);
    internal.presentFromStore({ getCanvas: () => source });

    expect(internal._presentHalvings).toBe(0);
    expect(canvas.width).toBe(1600);
    expect(canvas.height).toBe(1200);
    expect(canvas.style.width).toBe("800px");
    expect(canvas.style.height).toBe("600px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    expect(drawImage).toHaveBeenCalledWith(
      source,
      0,
      0,
      1600,
      1200,
      0,
      0,
      1600,
      1200,
    );
    surface.dispose();
  });

  it("does not prefilter a cached frame during initial window arrival", () => {
    vi.stubGlobal("devicePixelRatio", 2);
    const { surface, canvas } = attachCanvas({ resizable: true });
    const source = document.createElement("canvas");
    source.width = 1600;
    source.height = 1200;
    const internal = surface as unknown as {
      ctx: CanvasRenderingContext2D;
      _presentBox: { width: number; height: number };
      _presentHalvings: number;
      presentFromStore(store: {
        getCanvas(id: SurfaceId): HTMLCanvasElement;
      }): void;
    };
    internal.ctx = {
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    // ResizeObserver can report this pane before the framework forwards its
    // display size. That box must not make the provisional live path behave
    // like a thumbnail and halve the cached frame.
    internal._presentBox = { width: 800, height: 600 };
    internal.presentFromStore({ getCanvas: () => source });

    expect(internal._presentHalvings).toBe(0);
    expect(canvas.width).toBe(1600);
    expect(canvas.height).toBe(1200);
    expect(canvas.style.width).toBe("800px");
    expect(canvas.style.height).toBe("600px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
    vi.unstubAllGlobals();
  });

  it("fills the view exactly when the frame matches it", () => {
    const { surface, canvas } = attachCanvas();
    canvas.width = 1280;
    canvas.height = 960;
    surface.setDisplaySize(1280, 960, 240);
    expect(canvas.style.width).toBe("640px");
    expect(canvas.style.height).toBe("480px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
  });

  it("recomputes CSS dimensions when only the pane DPR changes", () => {
    const { surface, canvas } = attachCanvas();
    canvas.width = 800;
    canvas.height = 600;
    surface.setDisplaySize(800, 600, 120, 120);
    expect(canvas.style.width).toBe("800px");
    expect(canvas.style.height).toBe("600px");

    // The physical presentation box is unchanged, but it now spans half as
    // many CSS pixels. The layout cache must include this conversion scale.
    surface.setDisplaySize(800, 600, 120, 240);
    expect(canvas.style.width).toBe("400px");
    expect(canvas.style.height).toBe("300px");
    surface.dispose();
  });

  it("does not stretch codec-grid dimensions to the pane", () => {
    // Even-grid mediation: the pane asked for 1237×843 and the stream came
    // back on the 4:2:0 grid at 1236×842.  A box derived from the stream
    // leaves a pixel of background showing along two edges. Stretching that
    // last pixel would violate 1:1 presentation.
    const { surface, canvas } = attachCanvas();
    drawFrame(surface, 1236, 842);
    surface.setDisplaySize(1237, 843, 120);
    expect(canvas.style.width).toBe("1236px");
    expect(canvas.style.height).toBe("842px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
  });

  it("tracks each decoded frame at 1:1 when the stream size changes", () => {
    const { surface, canvas } = attachCanvas();
    setSurfaceInfo(surface, { width: 1236, height: 842, lw: 1237, lh: 843 });
    drawFrame(surface, 1236, 842);
    surface.setDisplaySize(1237, 843, 120);
    expect(canvas.style.width).toBe("1236px");
    expect(canvas.style.height).toBe("842px");
    canvas.width = 618;
    canvas.height = 421;
    (surface as unknown as { applyLayout(): void }).applyLayout();
    expect(canvas.style.width).toBe("618px");
    expect(canvas.style.height).toBe("421px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
  });

  it("anchors an oversized mismatched frame at the top-left without shrinking", () => {
    const { surface, canvas } = attachCanvas();
    setSurfaceInfo(surface, { width: 2000, height: 480, lw: 640, lh: 480 });
    drawFrame(surface, 2000, 480);
    surface.setDisplaySize(1280, 960, 240);
    // The 2000×480 frame overflows the 640×480 CSS pane at 2x.
    // Its aspect remains 2000/480, independent of the latest catalogue.
    expect(canvas.style.width).toBe("1000px");
    expect(canvas.style.height).toBe("240px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    expect(canvas.style.objectPosition).toBe("left top");
    surface.dispose();
  });

  it.each([
    { paneWidth: 360, paneHeight: 780, dpr: 3, zoom: 1 },
    { paneWidth: 780, paneHeight: 360, dpr: 3, zoom: 1 },
    { paneWidth: 360, paneHeight: 780, dpr: 2.75, zoom: 1.5 },
  ])(
    "fits an app minimum in a $paneWidth×$paneHeight pane at $dpr DPR and $zoom zoom",
    ({ paneWidth, paneHeight, dpr, zoom }) => {
      const { surface, canvas, container } = attachCanvas({ resizable: true });
      const source = document.createElement("canvas");
      const internal = surface as any;
      internal.ctx = { drawImage: vi.fn() };
      // The application refuses to go below 500×700 logical pixels. Neither
      // phone orientation can show it at natural scale, unlike the desktop.
      setSurfaceInfo(surface, { width: 1500, height: 2100, lw: 500, lh: 700 });
      internal.surface.minimumSize = { width: 500, height: 700 };
      surface.setDisplaySize(
        paneWidth * dpr,
        paneHeight * dpr,
        120 * dpr * zoom,
        120 * dpr,
      );
      const fit = Math.min(
        1,
        paneWidth / (500 * zoom),
        paneHeight / (700 * zoom),
      );
      const expectedWidth = 500 * zoom * fit;
      const expectedHeight = 700 * zoom * fit;
      for (const divisor of [1, 8]) {
        source.width = Math.floor(1500 / divisor);
        source.height = Math.floor(2100 / divisor);
        internal.presentFromStore({
          getCanvas: () => source,
          getCanvasPresentationSize: () => ({
            width: paneWidth * dpr,
            height: paneHeight * dpr,
            logicalWidth: 500,
            logicalHeight: 700,
          }),
        });
        const width = parseFloat(canvas.style.width);
        const height = parseFloat(canvas.style.height);
        expect(width).toBeCloseTo(expectedWidth);
        expect(height).toBeCloseTo(expectedHeight);
        expect(width / height).toBeCloseTo(500 / 700);
        expect(width).toBeLessThanOrEqual(paneWidth + 1e-8);
        expect(height).toBeLessThanOrEqual(paneHeight + 1e-8);
        expect(canvas.width).toBe(source.width);
        const overlay = container.querySelector<SVGSVGElement>(
          "[data-yas-remote-pointer]",
        )!;
        expect(overlay.style.width).toBe(canvas.style.width);
        expect(overlay.style.height).toBe(canvas.style.height);
        vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
          left: 10,
          top: 20,
          width,
          height,
        } as DOMRect);
        expect(
          internal.pointerWirePoint(10 + width / 2, 20 + height / 2),
        ).toEqual({ x: 0.5, y: 0.5 });
        expect(internal.pointerWirePoint(10 + width, 20 + height)).toEqual({
          x: 1,
          y: 1,
        });
        expect(
          internal.directTouchPoints({
            length: 1,
            item: () => ({
              identifier: 7,
              clientX: 10 + width / 2,
              clientY: 20 + height / 2,
            }),
          }),
        ).toEqual([{ identifier: 7, x: 750, y: 1050 }]);
      }
      // Once the pane has room, restore the window's intended scale without
      // waiting for a new frame or stretching it to fill the larger pane.
      surface.setDisplaySize(
        1600 * dpr,
        1200 * dpr,
        120 * dpr * zoom,
        120 * dpr,
      );
      expect(parseFloat(canvas.style.width)).toBeCloseTo(500 * zoom);
      expect(parseFloat(canvas.style.height)).toBeCloseTo(700 * zoom);
      surface.dispose();
    },
  );

  it("keeps the encoded pixels 1:1 after fitting a minimum width", () => {
    const { surface, canvas } = attachCanvas({ resizable: true });
    const internal = surface as any;
    internal.ctx = { drawImage: vi.fn() };
    setSurfaceInfo(surface, { width: 500, height: 332, lw: 500, lh: 332 });
    internal.surface.minimumSize = { width: 500, height: 0 };
    surface.setDisplaySize(480, 320, 120);

    // Fitting the minimum gives a height of 318.72px. The server already
    // resampled it to 318px for the codec.
    const source = document.createElement("canvas");
    source.width = 480;
    source.height = 318;
    internal.presentFromStore({
      getCanvas: () => source,
      getCanvasPresentationSize: () => ({
        width: 480,
        height: 318,
        logicalWidth: 500,
        logicalHeight: 332,
      }),
    });
    expect(canvas.style.width).toBe("480px");
    expect(canvas.style.height).toBe("318px");

    // Until the narrower stream arrives, keep the full minimum visible.
    surface.setDisplaySize(478, 320, 120);
    expect(canvas.style.width).toBe("478px");
    surface.dispose();
  });

  it("uses only the committed minimum to zoom out a stale oversized frame", () => {
    const { surface, canvas } = attachCanvas({ resizable: true });
    const source = document.createElement("canvas");
    source.width = 1000;
    source.height = 800;
    const internal = surface as any;
    internal.ctx = { drawImage: vi.fn() };
    setSurfaceInfo(surface, { width: 1000, height: 800, lw: 1000, lh: 800 });
    internal.surface.minimumSize = { width: 500, height: 0 };
    surface.setDisplaySize(360, 780, 120);
    internal.presentFromStore({
      getCanvas: () => source,
      getCanvasPresentationSize: () => ({
        width: 360,
        height: 288,
        logicalWidth: 1000,
        logicalHeight: 800,
      }),
    });

    // The minimum requires 72% zoom. The old 1000px-wide frame must not
    // force another zoom-out to 36% just to fit the newly split pane.
    expect(canvas.style.width).toBe("720px");
    expect(canvas.style.height).toBe("576px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");

    // Releasing the minimum restores intended scale even before new pixels.
    internal.surface.minimumSize = null;
    internal.applyLayout();
    expect(canvas.style.width).toBe("1000px");
    expect(canvas.style.height).toBe("800px");
    surface.dispose();
  });

  it.each([
    { scale: 120, cssScale: 120, cssWidth: 400, cssHeight: 300 },
    { scale: 360, cssScale: 360, cssWidth: 400, cssHeight: 300 },
    { scale: 300, cssScale: 240, cssWidth: 500, cssHeight: 375 },
    { scale: 60, cssScale: 120, cssWidth: 200, cssHeight: 150 },
  ])(
    "presents mediated logical pixels at this viewer's $scale/$cssScale scale",
    ({ scale, cssScale, cssWidth, cssHeight }) => {
      // A 400×300 pane at 3x and a 1600×1200 pane at 1x share a 1200×900
      // composite. Both must display 400×300 CSS pixels at default zoom.
      const { surface, canvas, container } = attachCanvas({ resizable: true });
      const source = document.createElement("canvas");
      const internal = surface as any;
      internal.ctx = { drawImage: vi.fn() };
      surface.setDisplaySize(1600, 1200, scale, cssScale);
      setSurfaceInfo(surface, { width: 1200, height: 900, lw: 400, lh: 300 });
      for (const divisor of [1, 8]) {
        source.width = 1200 / divisor;
        source.height = Math.floor(900 / divisor);
        internal.presentFromStore({
          getCanvas: () => source,
          getCanvasPresentationSize: () => ({
            width: 1600,
            height: 1200,
            logicalWidth: 400,
            logicalHeight: 300,
          }),
        });
        expect(canvas.width).toBe(source.width);
        expect(canvas.style.width).toBe(cssWidth + "px");
        expect(canvas.style.height).toBe(cssHeight + "px");
        expect(canvas.style.objectFit).toBe("fill");
        expect(canvas.style.left).toBe("0px");
        expect(canvas.style.top).toBe("0px");
        const overlay = container.querySelector<SVGSVGElement>(
          "[data-yas-remote-pointer]",
        )!;
        expect(overlay.style.width).toBe(canvas.style.width);
        expect(overlay.style.height).toBe(canvas.style.height);
        vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
          left: 0,
          top: 0,
          width: cssWidth,
          height: cssHeight,
        } as DOMRect);
        expect(internal.drawnGeometry()).toMatchObject({
          dx: 0,
          dy: 0,
          dw: cssWidth,
          dh: cssHeight,
        });
        expect(internal.pointerWirePoint(cssWidth / 2, cssHeight / 2)).toEqual({
          x: 0.5,
          y: 0.5,
        });
      }
      // A new catalogue or smaller pane cannot reinterpret this old frame.
      // Keep its original logical rectangle at the viewer's intended scale.
      setSurfaceInfo(surface, { width: 1200, height: 900, lw: 1200, lh: 900 });
      surface.setDisplaySize(800, 600, scale, cssScale);
      expect(parseFloat(canvas.style.width)).toBeCloseTo(cssWidth);
      expect(parseFloat(canvas.style.height)).toBeCloseTo(cssHeight);
      surface.setDisplaySize(null);
      expect(canvas.style.objectFit).toBe("contain");
      surface.dispose();
    },
  );

  it.each([
    { dpr: 1, scale: 120, width: 1236, height: 842 },
    { dpr: 1.25, scale: 150, width: 1546, height: 1052 },
    { dpr: 2, scale: 240, width: 2474, height: 1686 },
  ])(
    "presents a mixed-DPI stream at 1:1 device pixels on a $dpr× viewer",
    ({ dpr, scale, width, height }) => {
      const { surface, canvas, container } = attachCanvas({ resizable: true });
      const source = document.createElement("canvas");
      source.width = width;
      source.height = height;
      const internal = surface as any;
      internal.ctx = { drawImage: vi.fn() };
      surface.setDisplaySize(1600 * dpr, 1200 * dpr, scale, scale);
      setSurfaceInfo(surface, { width: 2474, height: 1686, lw: 1237, lh: 843 });
      internal.presentFromStore({
        getCanvas: () => source,
        getCanvasPresentationSize: () => ({
          width,
          height,
          logicalWidth: 1237,
          logicalHeight: 843,
        }),
      });

      expect(canvas.width).toBe(width);
      expect(canvas.height).toBe(height);
      expect(parseFloat(canvas.style.width) * dpr).toBe(width);
      expect(parseFloat(canvas.style.height) * dpr).toBe(height);
      const overlay = container.querySelector<SVGSVGElement>(
        "[data-yas-remote-pointer]",
      )!;
      expect(overlay.style.width).toBe(canvas.style.width);
      expect(overlay.style.height).toBe(canvas.style.height);
      vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        width: width / dpr,
        height: height / dpr,
      } as DOMRect);
      expect(internal.pointerWirePoint(width / dpr, height / dpr)).toEqual({
        x: 1,
        y: 1,
      });

      // A deliberately reduced adaptive frame still covers the window's
      // logical extent; it must not become a smaller window after snapping.
      source.width = Math.floor(width / 2);
      source.height = Math.floor(height / 2);
      internal.presentFromStore({
        getCanvas: () => source,
        getCanvasPresentationSize: () => ({
          width,
          height,
          logicalWidth: 1237,
          logicalHeight: 843,
        }),
      });
      expect(canvas.style.width).toBe("1237px");
      expect(canvas.style.height).toBe("843px");
      surface.dispose();
    },
  );

  it("uses logical pixels before the first display measurement", () => {
    vi.stubGlobal("devicePixelRatio", 2);
    const { surface, canvas } = attachCanvas({ resizable: true });
    const source = document.createElement("canvas");
    source.width = 150;
    source.height = 112;
    const internal = surface as any;
    internal.ctx = { drawImage: vi.fn() };
    internal.presentFromStore({
      getCanvas: () => source,
      getCanvasPresentationSize: () => ({
        width: 1200,
        height: 900,
        logicalWidth: 400,
        logicalHeight: 300,
      }),
    });
    expect(canvas.style.width).toBe("400px");
    expect(canvas.style.height).toBe("300px");
    surface.setDisplaySize(1600, 1200, 240);
    expect(canvas.style.width).toBe("400px");
    expect(canvas.style.height).toBe("300px");
    surface.dispose();
    vi.unstubAllGlobals();
  });

  it("keeps the stale frame 1:1 while an existing pane is maximized", () => {
    const { surface, canvas } = attachCanvas();
    setSurfaceInfo(surface, { width: 400, height: 300, lw: 400, lh: 300 });
    drawFrame(surface, 400, 300);
    surface.setDisplaySize(400, 300, 120);
    expect(canvas.style.width).toBe("400px");
    expect(canvas.style.height).toBe("300px");

    // The ResizeObserver sees the maximized box before the server can publish
    // its new frame. The old 400×300 frame remains unchanged while the new
    // 1200×900 pane exposes empty space around it.
    surface.setDisplaySize(1200, 900, 120);
    expect(canvas.style.width).toBe("400px");
    expect(canvas.style.height).toBe("300px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
  });

  it("never scales a frame in response to resize acknowledgements", () => {
    const { surface, canvas, acknowledgements, update } = attachResizableCanvas(
      { width: 400, height: 300 },
    );
    drawFrame(surface, 400, 300);

    surface.setDisplaySize(400, 300, 120);
    surface.requestResize(400, 300, 120);
    surface.setDisplaySize(800, 600, 120);
    surface.requestResize(800, 600, 120);
    surface.setDisplaySize(1200, 900, 120);
    surface.requestResize(1200, 900, 120);

    // Resize A reaches the catalogue after the pane has already requested B.
    // Neither catalogue metadata nor acknowledgements change decoded pixels.
    update({ width: 800, height: 600 });
    acknowledgements.find(({ width }) => width === 800)!.applied();
    expect(canvas.style.width).toBe("400px");
    expect(canvas.style.height).toBe("300px");

    // A co-viewer or application constraint can also change authoritative
    // geometry without changing the frame currently being shown.
    update({ width: 1100, height: 825 });
    expect(canvas.style.width).toBe("400px");
    acknowledgements.find(({ width }) => width === 1200)!.applied();
    expect(canvas.style.width).toBe("400px");
    expect(canvas.style.height).toBe("300px");
    surface.dispose();
  });

  it("keeps the old frame at 1:1 while an unzoomed pane shrinks", () => {
    const { surface, canvas, acknowledgements, update } = attachResizableCanvas(
      { width: 1200, height: 900 },
    );
    drawFrame(surface, 1200, 900);
    surface.setDisplaySize(1200, 900, 120);
    surface.requestResize(1200, 900, 120);

    surface.setDisplaySize(400, 300, 120);
    surface.requestResize(400, 300, 120);
    const shrink = acknowledgements.find(({ width }) => width === 400)!;

    // Clip the old frame while RESIZE is in flight, without changing its
    // scale, replacing its backing pixels or adopting new catalogue geometry.
    expect(canvas.style.width).toBe("1200px");
    expect(canvas.style.height).toBe("900px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    update({ width: 400, height: 300 });
    shrink.applied();
    expect(canvas.style.width).toBe("1200px");
    expect(canvas.style.height).toBe("900px");
    expect(canvas.width).toBe(1200);

    // Only an actual replacement frame changes the backing pixels.
    canvas.width = 400;
    canvas.height = 300;
    (surface as unknown as { applyLayout(): void }).applyLayout();
    expect(canvas.style.width).toBe("400px");
    expect(canvas.style.height).toBe("300px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
  });

  it("keeps the old frame's scale while a zoomed HiDPI pane shrinks", () => {
    const { surface, canvas, acknowledgements, update } = attachResizableCanvas(
      { width: 1280, height: 960, lw: 512, lh: 384 },
    );
    drawFrame(surface, 1280, 960);
    surface.setDisplaySize(1280, 960, 300, 240);
    surface.requestResize(1280, 960, 300);

    surface.setDisplaySize(640, 480, 300, 240);
    surface.requestResize(640, 480, 300);
    const shrink = acknowledgements.find(({ width }) => width === 640)!;

    // The old 640×480 CSS picture overflows the new 320×240 CSS pane.
    // Surface zoom (300/120) must not conflate CSS DPI with application scale.
    expect(canvas.style.width).toBe("640px");
    expect(canvas.style.height).toBe("480px");
    update({ width: 640, height: 480, lw: 256, lh: 192 });
    shrink.applied();
    expect(canvas.style.width).toBe("640px");
    expect(canvas.style.height).toBe("480px");
    canvas.width = 640;
    canvas.height = 480;
    (surface as unknown as { applyLayout(): void }).applyLayout();
    expect(canvas.style.width).toBe("320px");
    expect(canvas.style.height).toBe("240px");
    surface.dispose();
  });

  it("withdraws a locally queued resize when hidden before reconnect", () => {
    const { surface, withdrawSurfaceViewSize } = attachResizableCanvas(
      { width: 800, height: 600 },
      { offerAccepted: false },
    );
    surface.setDisplaySize(800, 600, 120);
    surface.requestResize(800, 600, 120);
    expect(withdrawSurfaceViewSize).not.toHaveBeenCalled();

    surface.setDisplaySize(null);
    expect(withdrawSurfaceViewSize).toHaveBeenCalledWith(7n, "view-1");
    surface.dispose();
  });

  it("still fills the pane of the viewer that sized the surface", () => {
    const { surface, canvas } = attachCanvas();
    setSurfaceInfo(surface, { width: 1200, height: 900, lw: 400, lh: 300 });
    canvas.width = 1200;
    canvas.height = 900;
    // The 3x viewer: 400 logical × 3 = its whole 1200px pane.
    surface.setDisplaySize(1200, 900, 360);
    expect(canvas.style.width).toBe("400px"); // 1200 device px at 3x
    expect(canvas.style.height).toBe("300px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
  });

  it("does not stretch a frame after codec-grid rounding", () => {
    // The viewer setting the size gets a logical size rounded onto the
    // 4:2:0 grid — a pixel or two under its own pane.  That is rounding
    // noise, but 1:1 presentation still leaves that device-pixel gap rather
    // than inventing pixels by stretching the frame.
    const { surface, canvas } = attachCanvas();
    setSurfaceInfo(surface, { width: 1236, height: 842, lw: 1236, lh: 842 });
    drawFrame(surface, 1236, 842);
    surface.setDisplaySize(1237, 843, 120);
    expect(canvas.style.width).toBe("1236px");
    expect(canvas.style.height).toBe("842px");
    expect(canvas.style.left).toBe("0px");
    surface.dispose();
  });

  it("uses decoded frame size while surface metadata is unknown", () => {
    // Before a valid resize report, 0 means unknown; guessing a 0-wide window
    // would draw nothing.
    const { surface, canvas } = attachCanvas();
    setSurfaceInfo(surface, { width: 1200, height: 900, lw: 0, lh: 0 });
    drawFrame(surface, 1200, 900);
    surface.setDisplaySize(1600, 1200, 120);
    expect(canvas.style.width).toBe("1200px");
    expect(canvas.style.height).toBe("900px");
    surface.dispose();
  });

  it("sizes the CSS box by the pane's DPI, not by surface zoom", () => {
    // A 1x pane, 800×600 CSS px, at 150% zoom: the surface composites at
    // 1.5x, so it lays out in 533×400 of its own logical pixels, but the
    // pane is still 800×600 device pixels and the picture has to cover it.
    // Dividing the box by the surface scale would draw it at 2/3 size.
    const { surface, canvas } = attachCanvas();
    setSurfaceInfo(surface, { width: 800, height: 600, lw: 534, lh: 400 });
    canvas.width = 800;
    canvas.height = 600;
    surface.setDisplaySize(800, 600, 180, 120);
    expect(canvas.style.width).toBe("800px");
    expect(canvas.style.height).toBe("600px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
  });

  it("fills the pane with a sub-1x surface downscale", () => {
    // An 800×600 pane at exact 0.5x gives the app a 1600×1200 logical
    // window. The compositor renders that at Wayland's 1x floor and the
    // server sends this viewer an 800×600 downscale, which still fills the
    // pane at its own 1x CSS density.
    const { surface, canvas } = attachCanvas();
    setSurfaceInfo(surface, {
      width: 1600,
      height: 1200,
      lw: 1600,
      lh: 1200,
    });
    canvas.width = 800;
    canvas.height = 600;
    surface.setDisplaySize(800, 600, 60, 120);
    expect(canvas.style.width).toBe("800px");
    expect(canvas.style.height).toBe("600px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    surface.dispose();
  });

  it("keeps the CSS box on the device grid under zoom on a 2x pane", () => {
    // 640×480 CSS px at 2x with 125% zoom: 1280×960 device pixels, surface
    // scale 300 (2 × 1.25), logical 512×384.
    const { surface, canvas } = attachCanvas();
    setSurfaceInfo(surface, { width: 1280, height: 960, lw: 512, lh: 384 });
    canvas.width = 1280;
    canvas.height = 960;
    surface.setDisplaySize(1280, 960, 300, 240);
    expect(canvas.style.width).toBe("640px");
    expect(canvas.style.height).toBe("480px");
    surface.dispose();
  });

  it("reverts to fill-and-contain when the display size is cleared", () => {
    const { surface, canvas } = attachCanvas();
    surface.setDisplaySize(1280, 960, 240);
    surface.setDisplaySize(null);
    expect(canvas.style.position).toBe("");
    expect(canvas.style.width).toBe("100%");
    expect(canvas.style.height).toBe("100%");
    expect(canvas.style.objectPosition).toBe("center center");
    surface.dispose();
  });
});

describe("codec support demotion", () => {
  /** Enough of WebCodecs for the probe: every configuration is supported,
   *  and no decoder ever emits a frame, so the 4:4:4 checks (which demand a
   *  real decode) come back negative. */
  class ProbeDecoder {
    state = "unconfigured";
    constructor(_init: unknown) {}
    static async isConfigSupported() {
      return { supported: true };
    }
    configure() {
      this.state = "configured";
    }
    decode() {}
    flush() {
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
    }
  }

  it("takes a codec off probation, but never one the probe never found", async () => {
    vi.stubGlobal("VideoDecoder", ProbeDecoder);
    vi.stubGlobal("EncodedVideoChunk", class {});
    const probed = await detectCodecSupport();
    expect(probed & CODEC_SUPPORT_AV1).toBeTruthy();
    expect(probed & CODEC_SUPPORT_AV1_444).toBe(0);

    const av1 = CODEC_SUPPORT_AV1 | CODEC_SUPPORT_AV1_444;
    expect(demoteCodecSupport(av1)).toBe(probed & ~av1);
    expect(getCodecSupport() & CODEC_SUPPORT_AV1).toBe(0);

    // Probation ends and the browser is offered the codec again — this is
    // what keeps a transient decode fault from downgrading the page for as
    // long as it stays open.
    expect(restoreCodecSupport(av1)).toBe(probed);
    expect(restoreCodecSupport(av1)).toBeNull();
    // 4:4:4 was never probed as working, so restoring cannot invent it.
    expect(getCodecSupport() & CODEC_SUPPORT_AV1_444).toBe(0);
    vi.unstubAllGlobals();
  });

  it("honors the viewer's allow-list without ever publishing an empty mask", async () => {
    vi.stubGlobal("VideoDecoder", ProbeDecoder);
    vi.stubGlobal("EncodedVideoChunk", class {});
    const probed = await detectCodecSupport();
    expect(probed & CODEC_SUPPORT_H264).toBeTruthy();
    expect(probed & CODEC_SUPPORT_AV1).toBeTruthy();

    // Turning H.264 off is how a viewer forces AV1: the server picks the
    // best encoder it has among the codecs this mask admits.
    expect(setAllowedCodecSupport(CODEC_SUPPORT_AV1)).toBe(CODEC_SUPPORT_AV1);
    expect(getCodecSupport()).toBe(CODEC_SUPPORT_AV1);
    // Setting the same preference again is not a change to re-advertise.
    expect(setAllowedCodecSupport(CODEC_SUPPORT_AV1)).toBeNull();

    // An allow-list with nothing decodable in it falls back to the probe.
    // Zero on the wire means "accept anything", so publishing the empty
    // intersection would invert the setting rather than enforce it.
    setAllowedCodecSupport(CODEC_SUPPORT_AV1_444);
    expect(getCodecSupport()).toBe(probed);

    // The probe is still the ceiling: an allow-list cannot add a codec.
    setAllowedCodecSupport(0xff);
    expect(getCodecSupport()).toBe(probed);
    vi.unstubAllGlobals();
  });
});

/** Captures the scroll messages a canvas emits. */
function attachScrolling(
  opts: {
    /** `null` leaves attach()'s placeholder undrawn. */
    frame?: [number, number] | null;
    css?: [number, number];
    surface?: [number, number];
    display?: [number, number];
    origin?: [number, number];
    directTouch?: boolean;
    appId?: string;
    primaryCommit?: Promise<void>;
    syncClipboardForInput?: (
      contextMenu?: boolean,
    ) => Promise<void> | undefined;
  } = {},
) {
  const [fw, fh] = opts.frame ?? [800, 600];
  const [cw, ch] = opts.css ?? [800, 600];
  const [sw, sh] = opts.surface ?? [fw, fh];
  const [dw, dh] = opts.display ?? [fw, fh];
  const [left, top] = opts.origin ?? [0, 0];
  const sent: SurfaceAxisEvent[] = [];
  const keys: { keycode: number; pressed: boolean }[] = [];
  const pointers: { type: number; button: number; x: number; y: number }[] = [];
  const primary: { mime: string; data: Uint8Array }[] = [];
  let focuses = 0;
  const inputOrder: ("pointer" | "axis")[] = [];
  const touches: {
    surfaceId: SurfaceId;
    phase: number;
    contacts: readonly SurfaceTouchPoint[];
    timeMs: number;
  }[] = [];
  let touchAcquires = 0;
  let touchReleases = 0;
  let remoteInputListener:
    | ((surfaceId: SurfaceId, input: RemoteSurfaceInput | null) => void)
    | undefined;
  let cursorShape = "default";
  let cursorImage: SurfaceCursorImage = { kind: "named", name: "default" };
  let cursorListener:
    | ((surfaceId: SurfaceId, shape: string) => void)
    | undefined;
  const conn = {
    supportsSurfaceTouch: opts.directTouch === true,
    acquireSurfaceTouch: () => touchAcquires++,
    releaseSurfaceTouch: () => touchReleases++,
    sendSurfaceTouch: (
      surfaceId: SurfaceId,
      phase: number,
      contacts: readonly SurfaceTouchPoint[] = [],
      timeMs = 0,
    ) =>
      touches.push({
        surfaceId,
        phase,
        contacts: contacts.map((point) => ({ ...point })),
        timeMs,
      }),
    sendSurfaceAxis2: (_id: number, ev: SurfaceAxisEvent) => {
      inputOrder.push("axis");
      sent.push(ev);
    },
    sendSurfaceInput: (_id: number, keycode: number, pressed: boolean) =>
      keys.push({ keycode, pressed }),
    sendSurfaceFocus: () => focuses++,
    syncClipboardForInput: opts.syncClipboardForInput,
    sendPrimary: (mime: string, data: Uint8Array) => {
      primary.push({ mime, data });
      return opts.primaryCommit ?? Promise.resolve();
    },
    sendSurfacePointer: (
      _id: number,
      type: number,
      button: number,
      x: number,
      y: number,
    ) => {
      inputOrder.push("pointer");
      pointers.push({ type, button, x, y });
    },
    // Only the surface geometry matters here; everything else the canvas
    // reaches for during attach() answers with an inert unsubscribe, so
    // this stub does not need updating when the store grows a method.
    surfaceStore: new Proxy(
      {
        getSurface: () => ({
          appId: opts.appId ?? "app",
          width: sw,
          height: sh,
        }),
        getCanvas: () => null,
        getCursor: () => cursorShape,
        getCursorImage: () => cursorImage,
        onCursor: (listener: (surfaceId: SurfaceId, shape: string) => void) => {
          cursorListener = listener;
          return () => {
            if (cursorListener === listener) cursorListener = undefined;
          };
        },
        getRemoteInput: () => null,
        onRemoteInput: (
          listener: (
            surfaceId: SurfaceId,
            input: RemoteSurfaceInput | null,
          ) => void,
        ) => {
          remoteInputListener = listener;
          return () => {
            if (remoteInputListener === listener)
              remoteInputListener = undefined;
          };
        },
        canDecodeVideo: false,
        generation: 0,
      } as Record<string, unknown>,
      {
        get: (target, prop) =>
          prop in target ? target[prop as string] : () => () => {},
      },
    ),
    sendSurfaceSubscribe: () => {},
    sendSurfaceUnsubscribe: () => {},
    allocSurfaceViewId: () => "surface-test-view",
    offerSurfaceViewSize: () => true,
    withdrawSurfaceViewSize: () => {},
  };
  const workspace = {
    getConnection: () => conn,
    subscribe: () => () => {},
  } as unknown as YasWorkspace;
  const surface = new YasSurfaceCanvas({
    workspace,
    connectionId: "conn-1" as never,
    surfaceId: 7n,
    touchMode: opts.directTouch ? "direct" : "pointer",
  });
  // Pointer capture requires a connected canvas.
  const container = document.createElement("div");
  document.body.appendChild(container);
  onTestFinished(() => container.remove());
  surface.attach(container);
  const canvas = surface.canvasElement;
  if (!canvas) throw new Error("Expected surface canvas");
  if (opts.frame !== null) drawFrame(surface, fw, fh);
  // A display size is what separates a live view from a thumbnail, and
  // only live views take input.
  surface.setDisplaySize(dw, dh, 120);
  // jsdom lays nothing out, so the drawn region has to be declared.
  canvas.getBoundingClientRect = () =>
    ({ left, top, width: cw, height: ch }) as DOMRect;
  const wheel = (init: Partial<WheelEvent>) => {
    canvas.dispatchEvent(
      new WheelEvent("wheel", { cancelable: true, ...init }),
    );
    // Run out the animation frame the send is batched into, but stay well
    // inside the idle window so the gesture is still open.
    vi.advanceTimersByTime(FRAME_MS);
  };
  return {
    surface,
    canvas,
    sent,
    keys,
    pointers,
    primary,
    setCursor(shape: string, image: SurfaceCursorImage) {
      cursorShape = shape;
      cursorImage = image;
      cursorListener?.(7n, shape);
    },
    setRemoteInput(input: RemoteSurfaceInput | null) {
      remoteInputListener?.(7n, input);
    },
    get focuses() {
      return focuses;
    },
    touches,
    get touchAcquires() {
      return touchAcquires;
    },
    get touchReleases() {
      return touchReleases;
    },
    inputOrder,
    wheel,
  };
}

/** One animation frame, as the fake clock models requestAnimationFrame. */
const FRAME_MS = 16;

describe("YasSurfaceCanvas scroll", () => {
  beforeEach(() => {
    // The rAF-batched flush and the idle stop timer both need fake time,
    // and rAF is not faked unless asked for.
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "performance",
      ],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("labels a trackpad's sub-pixel stream as continuous, with no detents", () => {
    const { surface, sent, wheel } = attachScrolling();
    wheel({ deltaY: 12.5, deltaMode: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0].source).toBe(AXIS_SOURCE_CONTINUOUS);
    expect(sent[0].dy).toBeCloseTo(12.5);
    expect(sent[0].v120y).toBe(0);
    surface.dispose();
  });

  /**
   * Every gate in `handleWheel` is per-pane state, so any of them going
   * wrong kills scrolling in one pane while its neighbours keep working --
   * which looks exactly like the compositor dropping the delta, and used to
   * be indistinguishable from it because both ends were silent. The pane
   * has to say which of its own gates swallowed the event.
   */
  it("names the gate that swallowed a wheel, once per reason", () => {
    const { surface, sent, wheel } = attachScrolling();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // A pane whose measured box went away takes no input at all -- the
    // wheel half of that was the silent half.
    surface.setDisplaySize(null);
    wheel({ deltaY: 12.5, deltaMode: 0 });
    expect(sent).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("surface 7");
    expect(warn.mock.calls[0][0]).toContain("no display size");

    // A stuck gate is re-hit at the wheel's event rate, so it is reported
    // once rather than per event.
    wheel({ deltaY: 12.5, deltaMode: 0 });
    expect(warn).toHaveBeenCalledTimes(1);

    // ...but a recurrence after a recovery is news again.
    surface.setDisplaySize(64, 48, 120);
    wheel({ deltaY: 12.5, deltaMode: 0 });
    expect(sent).toHaveLength(1);
    surface.setDisplaySize(null);
    wheel({ deltaY: 12.5, deltaMode: 0 });
    expect(warn).toHaveBeenCalledTimes(2);

    warn.mockRestore();
    surface.dispose();
  });

  it("forwards smooth trackpad input without waiting for a display frame", () => {
    const { surface, canvas, sent } = attachScrolling();
    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: 3.5,
        cancelable: true,
      }),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].dy).toBeCloseTo(3.5);
    expect(sent[0].source).toBe(AXIS_SOURCE_CONTINUOUS);
    surface.dispose();
  });

  it("seeds pointer focus once per wheel gesture", () => {
    const { surface, pointers, inputOrder, wheel } = attachScrolling();
    wheel({ clientX: 30, clientY: 40, deltaY: 3.5, deltaMode: 0 });
    // Keep the sequence open. PointerAxis carries the surface identity and
    // the compositor can re-hit-test the stored point itself if focus moves.
    wheel({ clientX: 31, clientY: 41, deltaY: 4.5, deltaMode: 0 });

    expect(inputOrder).toEqual(["pointer", "axis", "axis"]);
    expect(pointers).toEqual([
      { type: SURFACE_POINTER_MOVE, button: 0, x: 30 / 800, y: 40 / 600 },
    ]);

    vi.advanceTimersByTime(500);
    wheel({ clientX: 32, clientY: 42, deltaY: 5.5, deltaMode: 0 });
    expect(inputOrder).toEqual(["pointer", "axis", "axis", "pointer", "axis"]);
    expect(pointers[1]).toEqual({
      type: SURFACE_POINTER_MOVE,
      button: 0,
      x: 32 / 800,
      y: 42 / 600,
    });
    surface.dispose();
  });

  /** Clamp pointer coordinates at a top-left anchored frame's edges. */
  it("clamps pointer positions outside the drawn frame into unit coordinates", () => {
    // 800x600 frame in an 800x800 box: unused space is below the frame.
    const { surface, canvas, pointers } = attachScrolling({
      frame: [800, 600],
      css: [800, 800],
    });

    const move = (clientX: number, clientY: number) =>
      canvas.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          cancelable: true,
          clientX,
          clientY,
        }),
      );
    move(400, 50); // inside the frame
    move(-20, 300); // left of it
    move(400, 750); // below it

    expect(pointers).toEqual([
      { type: SURFACE_POINTER_MOVE, button: 0, x: 0.5, y: 1 / 12 },
      { type: SURFACE_POINTER_MOVE, button: 0, x: 0, y: 0.5 },
      { type: SURFACE_POINTER_MOVE, button: 0, x: 0.5, y: 1 },
    ]);
    expect(pointers.every((p) => p.x >= 0 && p.y >= 0)).toBe(true);
    surface.dispose();
  });

  it("maps a top-left downscaled video across the full native surface", () => {
    // A 400x300 encode is anchored in a roomy 1x pane while another viewer
    // makes the shared surface composite at 1200x900.  Input is relative to
    // the drawn video, then expanded into the native compositor space.
    const { surface, canvas, pointers } = attachScrolling({
      frame: [400, 300],
      css: [400, 300],
      surface: [1200, 900],
      display: [1600, 1200],
      origin: [600, 450],
    });

    canvas.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        cancelable: true,
        clientX: 1000,
        clientY: 750,
      }),
    );

    expect(pointers).toEqual([
      { type: SURFACE_POINTER_MOVE, button: 0, x: 1, y: 1 },
    ]);
    surface.dispose();
  });

  it("does not remap a visible frame when catalogue geometry advances", () => {
    const { surface, canvas, pointers } = attachScrolling({
      frame: [800, 600],
      css: [800, 600],
      surface: [800, 600],
    });
    const move = () =>
      canvas.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: 200,
          clientY: 150,
        }),
      );

    move();
    const internal = surface as unknown as {
      surface: YasSurface;
    };
    internal.surface = { ...internal.surface, width: 1600, height: 1200 };
    move();

    expect(pointers).toEqual([
      { type: SURFACE_POINTER_MOVE, button: 0, x: 0.25, y: 0.25 },
      { type: SURFACE_POINTER_MOVE, button: 0, x: 0.25, y: 0.25 },
    ]);
    surface.dispose();
  });

  it("retires the shared-pointer overlay when the cursor leaves the canvas", () => {
    const { surface, canvas, pointers } = attachScrolling();
    canvas.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        clientX: 10,
        clientY: 20,
      }),
    );
    canvas.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    expect(pointers).toEqual([
      {
        type: SURFACE_POINTER_MOVE,
        button: 0,
        x: 10 / 800,
        y: 20 / 600,
      },
      { type: SURFACE_POINTER_LEAVE, button: 0, x: 0, y: 0 },
    ]);
    surface.dispose();
  });

  it.each(["brave-browser", "codex-desktop", "game"])(
    "recovers a cached hidden cursor on the first mouse motion in %s",
    (appId) => {
      const { surface, canvas } = attachScrolling({ appId });
      const internal = surface as unknown as {
        remoteCursor: { kind: "hidden" } | { kind: "named"; name: string };
      };
      internal.remoteCursor = { kind: "hidden" };
      canvas.style.cursor = "none";

      canvas.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: 10,
          clientY: 20,
        }),
      );

      // A cached hidden state can survive a guest page reload, so only a new
      // cursor event (not elapsed time) may take the host arrow away again.
      expect(canvas.style.cursor).toBe("default");
      surface.dispose();
    },
  );

  it("preserves a fresh hidden cursor while the pointer already owns the surface", () => {
    const { surface, canvas, setCursor } = attachScrolling({ appId: "game" });
    canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    setCursor("none", { kind: "hidden" });

    canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));

    expect(canvas.style.cursor).toBe("none");
    surface.dispose();
  });

  it("keeps an idle-hidden video cursor hidden until the application restores it", () => {
    const { surface, canvas, setCursor } = attachScrolling({
      appId: "brave-browser",
    });
    canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));

    // A quiet interval does not transfer cursor ownership to the viewer.
    // Motion must not flash a default arrow while the app still requests none.
    vi.advanceTimersByTime(5_000);
    setCursor("none", { kind: "hidden" });
    expect(canvas.style.cursor).toBe("none");

    for (let i = 0; i < 5; i++) {
      canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      expect(canvas.style.cursor).toBe("none");
      vi.advanceTimersByTime(100);
    }
    setCursor("default", { kind: "named", name: "default" });
    expect(canvas.style.cursor).toBe("default");
    surface.dispose();
  });

  it("recovers a hidden cursor after another viewer takes pointer ownership", () => {
    const { surface, canvas, setCursor, setRemoteInput } = attachScrolling();
    canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    setCursor("none", { kind: "hidden" });

    // The server sends a non-empty mirrored pointer only to viewers other
    // than its owner.  Receiving it means this canvas's local claim is stale.
    setRemoteInput({ pointer: [{ x: 10, y: 20 }], touch: [] });
    canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));

    expect(canvas.style.cursor).toBe("default");
    surface.dispose();
  });

  it("retires pointer focus when an active canvas disappears without mouseleave", () => {
    const { surface, canvas, pointers } = attachScrolling();
    canvas.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        clientX: 10,
        clientY: 20,
      }),
    );

    // display:none, a tab switch, and DOM removal can all skip mouseleave.
    // Disposal must still produce the leave that makes a later motion send a
    // fresh Wayland enter (and lets an app restore a cursor it had hidden).
    surface.dispose();

    expect(pointers).toEqual([
      {
        type: SURFACE_POINTER_MOVE,
        button: 0,
        x: 10 / 800,
        y: 20 / 600,
      },
      { type: SURFACE_POINTER_LEAVE, button: 0, x: 0, y: 0 },
    ]);
  });

  it("completes a click at its press point when pane focus remounts the view", () => {
    const result = attachScrolling();
    const { surface, canvas, pointers } = result;
    const container = canvas.parentElement!;
    document.body.append(container);
    // Pane focus is reactive.  Model the worst case: focusing the hidden
    // keyboard target synchronously disposes this canvas before the physical
    // mouseup can reach its window-capture listener.
    container.addEventListener("focusin", () => surface.dispose(), {
      once: true,
    });

    canvas.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 200,
        clientY: 150,
      }),
    );

    expect(
      pointers.filter(
        ({ type }) =>
          type === SURFACE_POINTER_DOWN || type === SURFACE_POINTER_UP,
      ),
    ).toEqual([
      {
        type: SURFACE_POINTER_DOWN,
        button: 0,
        x: 0.25,
        y: 0.25,
      },
      {
        type: SURFACE_POINTER_UP,
        button: 0,
        x: 0.25,
        y: 0.25,
      },
    ]);
    expect(result.focuses).toBe(1);
    container.remove();
  });

  it("releases a press whose mouseup was lost once motion shows no button held", () => {
    const result = attachScrolling();
    const { canvas, pointers } = result;
    const mouse = (type: string, buttons: number) =>
      canvas.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons,
          clientX: 200,
          clientY: 150,
        }),
      );

    mouse("mousedown", 1);
    // A drag held the button: motion keeps it.
    mouse("mousemove", 1);
    expect(pointers.map(({ type }) => type)).not.toContain(SURFACE_POINTER_UP);
    // The browser swallowed the mouseup; the next motion reports nothing held.
    mouse("mousemove", 0);
    const types = pointers.map(({ type }) => type);
    expect(types.filter((t) => t === SURFACE_POINTER_UP)).toHaveLength(1);
    expect(types.indexOf(SURFACE_POINTER_UP)).toBeLessThan(
      types.lastIndexOf(SURFACE_POINTER_MOVE),
    );
    // The release is not repeated, and the real mouseup that finally follows
    // does not double it.
    mouse("mousemove", 0);
    expect(
      pointers.filter(({ type }) => type === SURFACE_POINTER_UP),
    ).toHaveLength(1);
    result.surface.dispose();
  });

  it("releases a held button before its next press", () => {
    const result = attachScrolling();
    const { canvas, pointers } = result;
    for (const type of ["mousedown", "mousedown", "mouseup"]) {
      canvas.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: type === "mouseup" ? 0 : 1,
          clientX: 200,
          clientY: 150,
        }),
      );
    }
    expect(
      pointers
        .map(({ type }) => type)
        .filter((t) => t === SURFACE_POINTER_DOWN || t === SURFACE_POINTER_UP),
    ).toEqual([
      SURFACE_POINTER_DOWN,
      SURFACE_POINTER_UP,
      SURFACE_POINTER_DOWN,
      SURFACE_POINTER_UP,
    ]);
    result.surface.dispose();
  });

  it("releases held mouse buttons when the window loses focus", () => {
    const result = attachScrolling();
    const { canvas, pointers } = result;
    canvas.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        clientX: 200,
        clientY: 150,
      }),
    );
    window.dispatchEvent(new Event("blur"));
    expect(
      pointers
        .map(({ type }) => type)
        .filter((t) => t === SURFACE_POINTER_DOWN || t === SURFACE_POINTER_UP),
    ).toEqual([SURFACE_POINTER_DOWN, SURFACE_POINTER_UP]);
    result.surface.dispose();
    expect(
      pointers.filter(({ type }) => type === SURFACE_POINTER_UP),
    ).toHaveLength(1);
  });

  it("maps a press before the first frame against the display box", () => {
    const { surface, canvas, pointers } = attachScrolling({
      frame: null,
      surface: [1200, 700],
      display: [1200, 700],
      css: [1200, 700],
    });
    // The canvas covers the whole pane, not attach()'s 640×480 placeholder,
    // so a press anywhere in it reaches the canvas.
    expect(canvas.style.width).toBe("1200px");
    expect(canvas.style.height).toBe("700px");

    for (const type of ["mousedown", "mouseup"]) {
      canvas.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 600,
          clientY: 350,
        }),
      );
    }

    expect(
      pointers.filter(
        ({ type }) =>
          type === SURFACE_POINTER_DOWN || type === SURFACE_POINTER_UP,
      ),
    ).toEqual([
      { type: SURFACE_POINTER_DOWN, button: 0, x: 0.5, y: 0.5 },
      { type: SURFACE_POINTER_UP, button: 0, x: 0.5, y: 0.5 },
    ]);
    surface.dispose();
  });

  it("does not focus or press through a zero-size canvas", () => {
    const result = attachScrolling();
    result.canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 0, height: 0 }) as DOMRect;

    result.canvas.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 200,
        clientY: 150,
        ctrlKey: true,
      }),
    );

    expect(result.focuses).toBe(0);
    expect(result.keys).toEqual([]);
    expect(result.pointers).toEqual([]);
  });

  it("waits for the clipboard before opening the app menu and keeps the release ordered", async () => {
    let commit!: () => void;
    const pending = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const sync = vi.fn(() => pending);
    const { surface, canvas, pointers } = attachScrolling({
      syncClipboardForInput: sync,
    });
    for (const type of ["mousedown", "mouseup"]) {
      canvas.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 200,
          clientY: 150,
        }),
      );
    }
    expect(sync).toHaveBeenCalledExactlyOnceWith(true);
    expect(pointers).toEqual([]);
    commit();
    await pending;
    await Promise.resolve();
    expect(pointers.map(({ type }) => type)).toEqual([
      SURFACE_POINTER_DOWN,
      SURFACE_POINTER_UP,
    ]);
    surface.dispose();
  });

  it("holds consecutive middle clicks behind the PRIMARY Selection commit", async () => {
    let commit!: () => void;
    const result = attachScrolling({
      primaryCommit: new Promise<void>((resolve) => {
        commit = resolve;
      }),
    });
    const selection = vi
      .spyOn(document, "getSelection")
      .mockReturnValue({ toString: () => "selected text" } as Selection);

    for (const type of ["mousedown", "mouseup", "mousedown", "mouseup"]) {
      result.canvas.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 1,
          clientX: 200,
          clientY: 150,
        }),
      );
    }

    expect(result.primary).toHaveLength(2);
    expect(result.pointers).toEqual([]);

    commit();
    await Promise.resolve();
    await Promise.resolve();
    expect(result.pointers.map(({ type }) => type)).toEqual([
      SURFACE_POINTER_DOWN,
      SURFACE_POINTER_UP,
      SURFACE_POINTER_DOWN,
      SURFACE_POINTER_UP,
    ]);
    selection.mockRestore();
    result.surface.dispose();
  });

  it("does not refocus a pane that pointerdown already focused", () => {
    const result = attachScrolling();
    const container = result.canvas.parentElement!;
    document.body.append(container);
    const input = container.querySelector("textarea");
    if (!input) throw new Error("Expected the Surface keyboard target");

    // LayoutContainer focuses the pane target from ancestor pointerdown before
    // the canvas receives mousedown. That focus event already focused the
    // remote seat and must not be repeated ahead of the button.
    input.focus();
    expect(result.focuses).toBe(1);
    result.canvas.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 200,
        clientY: 150,
      }),
    );

    expect(result.focuses).toBe(1);
    expect(
      result.pointers.filter(({ type }) => type === SURFACE_POINTER_DOWN),
    ).toHaveLength(1);
    result.surface.dispose();
    container.remove();
  });

  it("refocuses when an active pane is reused for another surface", () => {
    const result = attachScrolling();
    const container = result.canvas.parentElement!;
    document.body.append(container);
    const input = container.querySelector("textarea");
    if (!input) throw new Error("Expected the Surface keyboard target");

    input.focus();
    expect(result.focuses).toBe(1);
    result.surface.setSurfaceId(8n);
    result.canvas.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 200,
        clientY: 150,
      }),
    );

    expect(result.focuses).toBe(2);
    expect(
      result.pointers.filter(({ type }) => type === SURFACE_POINTER_DOWN),
    ).toHaveLength(1);
    result.surface.dispose();
    container.remove();
  });

  it("retires pointer focus when the browser window loses focus", () => {
    const { surface, canvas, pointers } = attachScrolling();
    canvas.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        clientX: 10,
        clientY: 20,
      }),
    );

    // Alt-Tab and browser-tab changes can blur the window without producing
    // a canvas mouseleave or unmounting the active view.
    window.dispatchEvent(new Event("blur"));

    expect(pointers).toEqual([
      {
        type: SURFACE_POINTER_MOVE,
        button: 0,
        x: 10 / 800,
        y: 20 / 600,
      },
      { type: SURFACE_POINTER_LEAVE, button: 0, x: 0, y: 0 },
    ]);
    surface.dispose();
  });

  it("retires pointer focus when the browser page becomes hidden", () => {
    const { surface, canvas, pointers } = attachScrolling();
    canvas.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        clientX: 10,
        clientY: 20,
      }),
    );

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    try {
      document.dispatchEvent(new Event("visibilitychange"));
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }

    expect(pointers.at(-1)).toEqual({
      type: SURFACE_POINTER_LEAVE,
      button: 0,
      x: 0,
      y: 0,
    });
    surface.dispose();
  });

  it("does not let a pointerless preview retire another view's focus", () => {
    const { surface, canvas, pointers } = attachScrolling();
    canvas.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    surface.dispose();
    expect(pointers).toEqual([]);
  });

  it("does not let a stale canvas retire a newer pointer target", () => {
    const pointers: { surfaceId: SurfaceId; type: number }[] = [];
    const store = new Proxy(
      {
        getSurface: () => ({ width: 800, height: 600 }),
        getCanvas: () => null,
        canDecodeVideo: false,
        generation: 0,
      } as Record<string, unknown>,
      {
        get: (target, prop) =>
          prop in target ? target[prop as string] : () => () => {},
      },
    );
    const conn = {
      surfaceStore: store,
      sendSurfacePointer: (surfaceId: SurfaceId, type: number) =>
        pointers.push({ surfaceId, type }),
      sendSurfaceSubscribe: () => {},
      sendSurfaceUnsubscribe: () => {},
    };
    const workspace = {
      getConnection: () => conn,
      subscribe: () => () => {},
    } as unknown as YasWorkspace;
    const attach = (surfaceId: SurfaceId) => {
      const surface = new YasSurfaceCanvas({
        workspace,
        connectionId: "conn-1" as never,
        surfaceId,
      });
      const container = document.createElement("div");
      surface.attach(container);
      const canvas = surface.canvasElement!;
      canvas.width = 800;
      canvas.height = 600;
      canvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 800, height: 600 }) as DOMRect;
      surface.setDisplaySize(800, 600, 120);
      return { surface, canvas };
    };
    const first = attach(7n);
    const second = attach(8n);
    const move = (canvas: HTMLCanvasElement) =>
      canvas.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: 10,
          clientY: 20,
        }),
      );

    move(first.canvas);
    move(second.canvas);
    first.surface.dispose();
    expect(pointers).toEqual([
      { surfaceId: 7n, type: SURFACE_POINTER_MOVE },
      { surfaceId: 8n, type: SURFACE_POINTER_MOVE },
    ]);

    second.surface.dispose();
    expect(pointers.at(-1)).toEqual({
      surfaceId: 8n,
      type: SURFACE_POINTER_LEAVE,
    });
  });

  /**
   * The bug this all exists for. macOS hands the browser a notched wheel
   * as plain pixel deltas — around a third of a 120px detent, varied by
   * its own scroll acceleration — so no arithmetic here can tell it from
   * a trackpad. Calling the ones we cannot prove `finger` used to be the
   * safe-looking guess; it is the opposite, because `finger` is what
   * licenses a toolkit to fling. Every notch of a real wheel glided.
   */
  it("never labels a wheel event a finger, whatever its deltas look like", () => {
    const { surface, sent, wheel } = attachScrolling();
    // One notch, then two, the way macOS acceleration reports a spin.
    for (const deltaY of [40, 40, 80, 120, 40]) wheel({ deltaY, deltaMode: 0 });
    vi.advanceTimersByTime(500);
    expect(sent).not.toHaveLength(0);
    expect(sent.map((e) => e.source)).not.toContain(AXIS_SOURCE_FINGER);
    expect(sent.filter((e) => e.stop)).toHaveLength(0);
    surface.dispose();
  });

  it("labels a 120px-per-notch wheel as a wheel, with detents", () => {
    const { surface, sent, wheel } = attachScrolling();
    wheel({ deltaY: 120, deltaMode: 0 });
    expect(sent[0].source).toBe(AXIS_SOURCE_WHEEL);
    expect(sent[0].v120y).toBe(120);
    surface.dispose();
  });

  it("converts a line-mode wheel into pixels and detents", () => {
    const { surface, sent, wheel } = attachScrolling();
    // Firefox reports a notch as 3 lines.
    wheel({ deltaY: 3, deltaMode: 1 });
    expect(sent[0].source).toBe(AXIS_SOURCE_WHEEL);
    expect(sent[0].v120y).toBe(120);
    expect(sent[0].dy).toBeCloseTo(48);
    surface.dispose();
  });

  it("keeps a gesture smooth once it has shown sub-pixel deltas", () => {
    const { surface, sent, wheel } = attachScrolling();
    wheel({ deltaY: 3.5, deltaMode: 0 });
    // A momentum tail can land on a round 120 mid-gesture; that must not
    // reclassify the stream as a notched wheel.
    wheel({ deltaY: 120, deltaMode: 0 });
    expect(sent).toHaveLength(2);
    expect(sent[1].source).toBe(AXIS_SOURCE_CONTINUOUS);
    expect(sent[1].v120y).toBe(0);
    surface.dispose();
  });

  it("sends both axes of a diagonal gesture in one event", () => {
    const { surface, sent, wheel } = attachScrolling();
    wheel({ deltaX: 4.5, deltaY: 9.5, deltaMode: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0].dx).toBeCloseTo(4.5);
    expect(sent[0].dy).toBeCloseTo(9.5);
    surface.dispose();
  });

  it("ignores ctrl+wheel, which is a pinch-zoom rather than a scroll", () => {
    const { surface, sent, wheel } = attachScrolling();
    wheel({ deltaY: 40, deltaMode: 0, ctrlKey: true });
    expect(sent).toHaveLength(0);
    surface.dispose();
  });

  it("scales CSS deltas into frame pixels like pointer positions", () => {
    // 1600px of frame shown in an 800px box: a 10px gesture has to move
    // 20px of content, or scrolling and dragging disagree.
    const { surface, sent, wheel } = attachScrolling({
      frame: [1600, 1200],
      css: [800, 600],
    });
    wheel({ deltaY: 10.5, deltaMode: 0 });
    expect(sent[0].dy).toBeCloseTo(21);
    surface.dispose();
  });

  it("batches a burst of notched-wheel events into one message per frame", () => {
    const { surface, canvas, sent } = attachScrolling();
    for (let i = 0; i < 5; i++) {
      canvas.dispatchEvent(
        new WheelEvent("wheel", { deltaY: 120, cancelable: true }),
      );
    }
    vi.advanceTimersByTime(FRAME_MS);
    expect(sent).toHaveLength(1);
    expect(sent[0].dy).toBeCloseTo(600);
    expect(sent[0].v120y).toBe(600);
    surface.dispose();
  });

  /** A thumbnail takes no other input, and must not swallow the page's
   *  scroll to send a gesture to an app the user is only previewing. */
  it("leaves the wheel alone in a view with no display size", () => {
    const { surface, canvas, sent } = attachScrolling();
    surface.setDisplaySize(null);
    const e = new WheelEvent("wheel", { deltaY: 40, cancelable: true });
    canvas.dispatchEvent(e);
    vi.advanceTimersByTime(FRAME_MS);
    expect(sent).toHaveLength(0);
    expect(e.defaultPrevented).toBe(false);
    surface.dispose();
  });

  /** The protocol leaves a `wheel` sequence unterminated, and a wheel has
   *  no finger-lift to report; a stop only invites invented momentum. */
  it("leaves a notched wheel sequence unterminated", () => {
    const { surface, sent, wheel } = attachScrolling();
    wheel({ deltaY: 120, deltaMode: 0 });
    expect(sent[0].source).toBe(AXIS_SOURCE_WHEEL);
    vi.advanceTimersByTime(500);
    expect(sent.filter((e) => e.stop)).toHaveLength(0);
    surface.dispose();
  });

  /** Going idle closes the sequence, so the next one is classified from
   *  scratch rather than inheriting a tail's verdict. */
  it("classifies the next sequence afresh once the last one went idle", () => {
    const { surface, sent, wheel } = attachScrolling();
    wheel({ deltaY: 3.5, deltaMode: 0 });
    expect(sent[0].source).toBe(AXIS_SOURCE_CONTINUOUS);
    vi.advanceTimersByTime(500);
    wheel({ deltaY: 120, deltaMode: 0 });
    expect(sent[1].source).toBe(AXIS_SOURCE_WHEEL);
    expect(sent[1].v120y).toBe(120);
    surface.dispose();
  });

  it("flushes a pending Alt ahead of a scroll", () => {
    // Alt+scroll is a chord (horizontal scroll, zoom in some apps); an Alt
    // press held back for dead-key detection must beat the axis events
    // onto the wire.
    const { surface, canvas, sent, keys, wheel } = attachScrolling();
    (surface as unknown as { macOptionChars: boolean }).macOptionChars = true;

    canvas.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Alt",
        code: "AltLeft",
        altKey: true,
        cancelable: true,
      }),
    );
    wheel({ deltaY: 40, deltaMode: 0 });

    expect(keys).toEqual([{ keycode: 56, pressed: true }]);
    expect(sent).toHaveLength(1);
    surface.dispose();
  });
});

/** jsdom implements neither Touch nor TouchEvent, and the handlers only ever
 *  reach for the identifier, the client point and the two touch lists. */
function touchEvent(
  type: string,
  points: { identifier: number; clientX: number; clientY: number }[],
  opts: { ongoing?: boolean; timeStamp?: number; touches?: typeof points } = {},
): Event {
  const list = {
    length: points.length,
    item: (i: number) => points[i] ?? null,
  } as unknown as TouchList;
  const empty = { length: 0, item: () => null } as unknown as TouchList;
  const ev = new Event(type, { bubbles: true, cancelable: true });
  // `touches` is what is still down, `changedTouches` what the event is
  // about — a lift reports the finger only in the latter.
  Object.defineProperty(ev, "touches", {
    value: opts.touches
      ? {
          length: opts.touches.length,
          item: (i: number) => opts.touches![i] ?? null,
        }
      : opts.ongoing === false
        ? empty
        : list,
  });
  Object.defineProperty(ev, "changedTouches", { value: list });
  if (opts.timeStamp !== undefined) {
    Object.defineProperty(ev, "timeStamp", { value: opts.timeStamp });
  }
  return ev;
}

function pointerEvent(type: string, x: number, y: number): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    pointerId: 1,
    pointerType: "touch",
  });
}

describe("YasSurfaceCanvas cross-surface mouse grabs", () => {
  it.each([
    ["an interactive pane surface", false],
    ["a pointer-transparent surface preview", true],
  ])("routes a held move and release through %s", (_label, preview) => {
    const pointers: {
      id: number;
      type: number;
      button: number;
      x: number;
      y: number;
    }[] = [];
    const conn = {
      sendSurfacePointer: (
        id: number,
        type: number,
        button: number,
        x: number,
        y: number,
      ) => pointers.push({ id, type, button, x, y }),
      sendSurfaceFocus: () => {},
      surfaceStore: new Proxy(
        {
          getSurface: (id: number) => ({
            connectionId: "conn-1",
            surfaceId: id,
            width: 100,
            height: 100,
          }),
          getCanvas: () => null,
          canDecodeVideo: false,
          generation: 0,
        } as Record<string, unknown>,
        {
          get: (target, prop) =>
            prop in target ? target[prop as string] : () => () => {},
        },
      ),
      sendSurfaceSubscribe: () => {},
      sendSurfaceUnsubscribe: () => {},
    };
    const workspace = {
      getConnection: () => conn,
      subscribe: () => () => {},
    } as unknown as YasWorkspace;
    const mount = (id: number, left: number) => {
      const surface = new YasSurfaceCanvas({
        workspace,
        connectionId: "conn-1" as never,
        surfaceId: id,
      });
      const container = document.createElement("div");
      document.body.appendChild(container);
      surface.attach(container);
      surface.setDisplaySize(100, 100, 120);
      const canvas = surface.canvasElement!;
      canvas.width = 100;
      canvas.height = 100;
      canvas.getBoundingClientRect = () =>
        ({ left, top: 0, width: 100, height: 100 }) as DOMRect;
      return { surface, canvas, container };
    };
    const first = mount(1, 0);
    const second = mount(2, 100);
    let destination: Element = second.canvas;
    if (preview) {
      second.canvas.style.pointerEvents = "none";
      const previewChrome = document.createElement("button");
      second.container.appendChild(previewChrome);
      destination = previewChrome;
    }

    try {
      first.canvas.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          buttons: 1,
          clientX: 10,
          clientY: 20,
        }),
      );
      destination.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          button: 0,
          buttons: 1,
          clientX: 130,
          clientY: 40,
        }),
      );
      destination.dispatchEvent(
        new MouseEvent("mouseup", {
          bubbles: true,
          button: 0,
          buttons: 0,
          clientX: 140,
          clientY: 50,
        }),
      );

      expect(pointers).toEqual([
        { id: 1, type: SURFACE_POINTER_DOWN, button: 0, x: 0.1, y: 0.2 },
        { id: 2, type: SURFACE_POINTER_MOVE, button: 0, x: 0.3, y: 0.4 },
        { id: 2, type: SURFACE_POINTER_UP, button: 0, x: 0.4, y: 0.5 },
      ]);
    } finally {
      first.surface.dispose();
      second.surface.dispose();
      first.container.remove();
      second.container.remove();
    }
  });
});

describe("YasSurfaceCanvas touch", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "requestAnimationFrame",
        "cancelAnimationFrame",
      ],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const FINGER = { identifier: 1, clientX: 40, clientY: 40 };

  /**
   * iPadOS dispatches `pointerdown` ahead of `touchstart`, so the pointer
   * path claims the gesture and the touch handlers fall straight through
   * their guards.  They have to cancel the touch on the way out regardless:
   * an uncancelled `touchstart` is what licenses the browser to replay the
   * tap as compatibility mouse events, and those reach the same canvas's
   * mousedown/mouseup listeners as a second press and release — which the
   * app on the far end reads as a double click.
   */
  it("cancels a touch the pointer path has already claimed", () => {
    const { surface, canvas } = attachScrolling();

    canvas.dispatchEvent(pointerEvent("pointerdown", 40, 40));
    const start = touchEvent("touchstart", [FINGER]);
    canvas.dispatchEvent(start);
    expect(start.defaultPrevented).toBe(true);

    canvas.dispatchEvent(pointerEvent("pointerup", 40, 40));
    const end = touchEvent("touchend", [FINGER], { ongoing: false });
    canvas.dispatchEvent(end);
    expect(end.defaultPrevented).toBe(true);

    surface.dispose();
  });

  it("sends one press and one release for a tap", () => {
    const { surface, canvas, pointers } = attachScrolling();

    canvas.dispatchEvent(pointerEvent("pointerdown", 40, 40));
    canvas.dispatchEvent(touchEvent("touchstart", [FINGER]));
    canvas.dispatchEvent(pointerEvent("pointerup", 40, 40));
    canvas.dispatchEvent(touchEvent("touchend", [FINGER], { ongoing: false }));

    expect(pointers.map((p) => p.type)).toEqual([
      SURFACE_POINTER_DOWN,
      SURFACE_POINTER_UP,
    ]);
    surface.dispose();
  });

  /**
   * Axis events go to the surface holding pointer focus, and only motion
   * moves that focus (a tap gets one synthesised from its press point).  A
   * finger drag sends no motion of its own, so a drag that starts without
   * re-seeding the position scrolls wherever the cursor was last left —
   * another window, or nowhere — until a tap places it again.
   */
  it("re-seeds the pointer position when a drag becomes a scroll", () => {
    const { surface, canvas, sent, pointers } = attachScrolling();
    const moved = { identifier: 1, clientX: 40, clientY: 100 };

    canvas.dispatchEvent(touchEvent("touchstart", [FINGER]));
    canvas.dispatchEvent(touchEvent("touchmove", [moved]));
    vi.advanceTimersByTime(FRAME_MS);

    // The move lands where the finger is, ahead of the first axis event.
    expect(pointers).toEqual([
      { type: SURFACE_POINTER_MOVE, button: 0, x: 40 / 800, y: 100 / 600 },
    ]);
    expect(sent[0].source).toBe(AXIS_SOURCE_FINGER);

    // And it is one move per gesture, not one per frame of the drag.
    canvas.dispatchEvent(
      touchEvent("touchmove", [{ identifier: 1, clientX: 40, clientY: 140 }]),
    );
    vi.advanceTimersByTime(FRAME_MS);
    expect(
      pointers.filter((p) => p.type === SURFACE_POINTER_MOVE),
    ).toHaveLength(1);

    canvas.dispatchEvent(
      touchEvent("touchend", [{ identifier: 1, clientX: 40, clientY: 140 }], {
        ongoing: false,
      }),
    );
    surface.dispose();
  });

  /**
   * The one device that has earned a fling. A finger really does lift, at
   * a moment worth reporting, and a flick on glass that doesn't coast
   * feels broken — so this is the only path that claims `finger` and the
   * only one that sends the `axis_stop` a toolkit flings from.
   */
  it("ends a touch drag with a finger stop, exactly one", () => {
    const { surface, canvas, sent } = attachScrolling();
    const moved = { identifier: 1, clientX: 40, clientY: 100 };

    canvas.dispatchEvent(touchEvent("touchstart", [FINGER]));
    canvas.dispatchEvent(touchEvent("touchmove", [moved]));
    vi.advanceTimersByTime(FRAME_MS);
    canvas.dispatchEvent(touchEvent("touchend", [moved], { ongoing: false }));

    // Dragging the content down scrolls up, and a finger carries no detents.
    expect(sent[0].source).toBe(AXIS_SOURCE_FINGER);
    expect(sent[0].dy).toBeCloseTo(-60);
    expect(sent[0].v120y).toBe(0);
    const stops = sent.filter((e) => e.stop);
    expect(stops).toHaveLength(1);
    expect(stops[0].source).toBe(AXIS_SOURCE_FINGER);
    // The idle timer must not follow up with a second one.
    vi.advanceTimersByTime(1000);
    expect(sent.filter((e) => e.stop)).toHaveLength(1);
    surface.dispose();
  });

  it("still drives a tap when only touch events arrive", () => {
    const { surface, canvas, pointers } = attachScrolling();

    canvas.dispatchEvent(touchEvent("touchstart", [FINGER]));
    canvas.dispatchEvent(touchEvent("touchend", [FINGER], { ongoing: false }));

    expect(pointers.map((p) => p.type)).toEqual([
      SURFACE_POINTER_DOWN,
      SURFACE_POINTER_UP,
    ]);
    surface.dispose();
  });

  /**
   * The touch right-click: a hold that completes and releases without the
   * finger ever travelling. Button 2 is the DOM's right button, mapped to
   * BTN_RIGHT server-side exactly like a mouse's right press.
   */
  it("sends a right-click for a hold released without moving", () => {
    const { surface, canvas, pointers } = attachScrolling();

    canvas.dispatchEvent(pointerEvent("pointerdown", 40, 40));
    canvas.dispatchEvent(touchEvent("touchstart", [FINGER]));
    vi.advanceTimersByTime(400); // past the 350ms hold
    canvas.dispatchEvent(pointerEvent("pointerup", 40, 40));
    canvas.dispatchEvent(touchEvent("touchend", [FINGER], { ongoing: false }));

    expect(pointers).toEqual([
      { type: SURFACE_POINTER_DOWN, button: 2, x: 40 / 800, y: 40 / 600 },
      { type: SURFACE_POINTER_UP, button: 2, x: 40 / 800, y: 40 / 600 },
    ]);
    surface.dispose();
  });

  /** The same hold, followed by movement, stays the drag it always was. */
  it("still starts a left drag when the held finger moves", () => {
    const { surface, canvas, pointers } = attachScrolling();

    canvas.dispatchEvent(pointerEvent("pointerdown", 40, 40));
    vi.advanceTimersByTime(400);
    canvas.dispatchEvent(pointerEvent("pointermove", 40, 100));
    canvas.dispatchEvent(pointerEvent("pointermove", 40, 120));
    canvas.dispatchEvent(pointerEvent("pointerup", 40, 120));

    expect(pointers).toEqual([
      { type: SURFACE_POINTER_DOWN, button: 0, x: 40 / 800, y: 100 / 600 },
      { type: SURFACE_POINTER_MOVE, button: 0, x: 40 / 800, y: 100 / 600 },
      { type: SURFACE_POINTER_MOVE, button: 0, x: 40 / 800, y: 120 / 600 },
      { type: SURFACE_POINTER_MOVE, button: 0, x: 40 / 800, y: 120 / 600 },
      { type: SURFACE_POINTER_UP, button: 0, x: 40 / 800, y: 120 / 600 },
    ]);
    surface.dispose();
  });

  it("sends a right-click when only touch events arrive", () => {
    const { surface, canvas, pointers } = attachScrolling();

    canvas.dispatchEvent(touchEvent("touchstart", [FINGER]));
    vi.advanceTimersByTime(400);
    canvas.dispatchEvent(touchEvent("touchend", [FINGER], { ongoing: false }));

    expect(pointers).toEqual([
      { type: SURFACE_POINTER_DOWN, button: 2, x: 40 / 800, y: 40 / 600 },
      { type: SURFACE_POINTER_UP, button: 2, x: 40 / 800, y: 40 / 600 },
    ]);
    surface.dispose();
  });

  it("forwards simultaneous contacts in direct mode without pointer gestures", () => {
    const harness = attachScrolling({ directTouch: true });
    const { surface, canvas, touches, pointers, sent } = harness;
    const second = { identifier: 8, clientX: 240, clientY: 160 };

    // iPadOS may still emit pointer events first. Direct mode ignores those
    // and takes the authoritative contact set from TouchEvent.
    canvas.dispatchEvent(pointerEvent("pointerdown", 40, 40));
    canvas.dispatchEvent(
      touchEvent("touchstart", [FINGER, second], { timeStamp: 1_000 }),
    );
    canvas.dispatchEvent(
      touchEvent(
        "touchmove",
        [
          { identifier: 1, clientX: 50, clientY: 70 },
          { identifier: 8, clientX: 260, clientY: 180 },
        ],
        { timeStamp: 1_008 },
      ),
    );
    canvas.dispatchEvent(
      touchEvent("touchend", [FINGER], { timeStamp: 1_016 }),
    );
    canvas.dispatchEvent(
      touchEvent("touchend", [second], {
        ongoing: false,
        timeStamp: 1_024,
      }),
    );

    expect(harness.touchAcquires).toBe(1);
    expect(touches.map((event) => event.phase)).toEqual([
      SURFACE_TOUCH_DOWN,
      SURFACE_TOUCH_MOTION,
      SURFACE_TOUCH_UP,
      SURFACE_TOUCH_UP,
    ]);
    expect(touches[0].contacts).toEqual([
      { identifier: 1, x: 40, y: 40 },
      { identifier: 8, x: 240, y: 160 },
    ]);
    expect(touches[1].contacts).toEqual([
      { identifier: 1, x: 50, y: 70 },
      { identifier: 8, x: 260, y: 180 },
    ]);
    // WebKit may deliver several moves in one network/compositor batch. The
    // browser cadence must survive that trip or the Wayland app sees zero-time
    // motion and refuses to start an inertial scroll on finger-up.
    expect(touches.map((event) => event.timeMs)).toEqual([
      1_000, 1_008, 1_016, 1_024,
    ]);
    expect(pointers).toHaveLength(0);
    expect(sent).toHaveLength(0);

    surface.dispose();
    expect(harness.touchReleases).toBe(1);
  });

  it("keeps staggered iPad contacts independent through moves and releases", () => {
    const { surface, canvas, touches, pointers } = attachScrolling({
      directTouch: true,
    });
    const first = { identifier: -2147483648, clientX: 40, clientY: 40 };
    const second = { identifier: -2147483647, clientX: 100, clientY: 100 };
    canvas.dispatchEvent(touchEvent("touchstart", [first]));
    canvas.dispatchEvent(
      touchEvent("touchstart", [second], { touches: [first, second] }),
    );
    canvas.dispatchEvent(
      touchEvent("touchmove", [{ ...first, clientY: 80 }], {
        touches: [first, second],
      }),
    );
    canvas.dispatchEvent(
      touchEvent("touchend", [first], { touches: [second] }),
    );
    canvas.dispatchEvent(
      touchEvent("touchmove", [{ ...second, clientY: 150 }], {
        touches: [second],
      }),
    );
    canvas.dispatchEvent(touchEvent("touchend", [second], { touches: [] }));
    surface.dispose();
    expect(
      touches.map(({ phase, contacts }) => [
        phase,
        contacts.map(({ identifier }) => identifier),
      ]),
    ).toEqual([
      [SURFACE_TOUCH_DOWN, [first.identifier]],
      [SURFACE_TOUCH_DOWN, [second.identifier]],
      [SURFACE_TOUCH_MOTION, [first.identifier]],
      [SURFACE_TOUCH_UP, [first.identifier]],
      [SURFACE_TOUCH_MOTION, [second.identifier]],
      [SURFACE_TOUCH_UP, [second.identifier]],
    ]);
    expect(pointers).toHaveLength(0);
  });

  it("cancels the delivered touch when pane focus remounts the view", () => {
    const { surface, canvas, touches } = attachScrolling({ directTouch: true });
    const container = canvas.parentElement!;
    document.body.append(container);
    container.addEventListener("focusin", () => surface.dispose(), {
      once: true,
    });
    canvas.dispatchEvent(touchEvent("touchstart", [FINGER]));
    expect(touches.map(({ phase }) => phase)).toEqual([
      SURFACE_TOUCH_DOWN,
      SURFACE_TOUCH_CANCEL,
    ]);
    container.remove();
  });

  it("cancels a live direct sequence when switching back to pointer mode", () => {
    const harness = attachScrolling({ directTouch: true });
    harness.canvas.dispatchEvent(touchEvent("touchstart", [FINGER]));

    harness.surface.setTouchMode("pointer");

    expect(harness.touches.map((event) => event.phase)).toEqual([
      SURFACE_TOUCH_DOWN,
      SURFACE_TOUCH_CANCEL,
    ]);
    expect(harness.touchReleases).toBe(1);
    harness.surface.dispose();
  });

  it.each(["blur", "hidden"])(
    "releases direct touch when the page becomes %s",
    (reason) => {
      const { surface, canvas, touches } = attachScrolling({
        directTouch: true,
      });
      canvas.dispatchEvent(touchEvent("touchstart", [FINGER]));
      if (reason === "blur") window.dispatchEvent(new Event("blur"));
      else {
        const visibility = vi
          .spyOn(document, "visibilityState", "get")
          .mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        visibility.mockRestore();
      }
      // A subsequent finger starts a new sequence; it must not inherit the
      // contact the PWA lost while backgrounding.
      canvas.dispatchEvent(touchEvent("touchstart", [FINGER]));
      canvas.dispatchEvent(
        touchEvent("touchend", [FINGER], { ongoing: false }),
      );
      expect(touches.map(({ phase }) => phase)).toEqual([
        SURFACE_TOUCH_DOWN,
        SURFACE_TOUCH_CANCEL,
        SURFACE_TOUCH_DOWN,
        SURFACE_TOUCH_UP,
      ]);
      surface.dispose();
    },
  );
});

/**
 * A view that reports a scaled target is excluded from the server's size
 * mediation entirely — a thumbnail asks to be served a downscale of whatever
 * the surface happens to be, so it gets no say in how big that is.  The
 * target is therefore not merely a stream-size hint: registering one, or
 * failing to drop one, decides whether this view can size the surface at all.
 */
function attachTargeting(options?: {
  initialBox?: { width: number; height: number };
  resizable?: boolean;
}) {
  const targets: ({ width: number; height: number } | null)[] = [];
  const maxFps: number[] = [];
  const events: string[] = [];
  let mounted = false;
  let roCallback: ResizeObserverCallback | undefined;
  const prevRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(cb: ResizeObserverCallback) {
      roCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;

  const conn = {
    surfaceStore: new Proxy(
      {
        getSurface: () => ({ width: 1920, height: 1080 }),
        getCanvas: () => null,
        canDecodeVideo: true,
        generation: 0,
      } as Record<string, unknown>,
      {
        get: (target, prop) =>
          prop in target ? target[prop as string] : () => () => {},
      },
    ),
    sendSurfaceSubscribe: (
      _sid: number,
      _viewId: string,
      target: { width: number; height: number } | null,
      fps: number,
    ) => {
      events.push("subscribe");
      mounted = true;
      targets.push(target);
      maxFps.push(fps);
    },
    setSurfaceViewTarget: (
      _sid: number,
      _viewId: string,
      target: { width: number; height: number } | null,
      fps: number,
    ) => {
      if (!mounted) return;
      events.push("target");
      targets.push(target);
      maxFps.push(fps);
    },
    sendSurfaceUnsubscribe: () => {
      mounted = false;
    },
    offerSurfaceViewSize: (
      _sid: number,
      _viewId: string,
      width: number,
      height: number,
      scale120: number,
    ) => {
      events.push(`resize:${width}x${height}@${scale120}`);
      return true;
    },
    withdrawSurfaceViewSize: () => {},
    allocSurfaceViewId: () => "s1",
  };
  const workspace = {
    getConnection: () => conn,
    subscribe: () => () => {},
  } as unknown as YasWorkspace;
  const surface = new YasSurfaceCanvas({
    workspace,
    connectionId: "conn-1" as never,
    surfaceId: 7n,
    resizable: options?.resizable,
  });
  const container = document.createElement("div");
  if (options?.initialBox) {
    const { width, height } = options.initialBox;
    container.getBoundingClientRect = () =>
      ({ width, height, left: 0, top: 0 }) as DOMRect;
  }
  surface.attach(container);
  /** Fire the box observer the way the browser does after layout. */
  const layOut = (width: number, height: number) =>
    roCallback?.(
      [{ contentRect: { width, height } } as ResizeObserverEntry],
      null as unknown as ResizeObserver,
    );
  const restore = () => {
    surface.dispose();
    globalThis.ResizeObserver = prevRO;
  };
  return { surface, targets, maxFps, events, layOut, restore };
}

describe("YasSurfaceCanvas size mediation", () => {
  it("puts an already-laid-out thumbnail target on the first subscribe", () => {
    const { targets, maxFps, restore } = attachTargeting({
      initialBox: { width: 400, height: 200 },
    });

    // Waiting for ResizeObserver used to send native first and replace it
    // with this target a frame later, rebuilding the encoder both times.
    expect(targets).toEqual([{ width: 512, height: 256 }]);
    expect(maxFps).toEqual([15]);

    restore();
  });

  it("records a resizable pane before opening its first view", () => {
    const { surface, targets, maxFps, events, layOut, restore } =
      attachTargeting({
        initialBox: { width: 400, height: 200 },
        resizable: true,
      });

    // attach() cannot open at the surface's 1920x1080 catalogue extent.  The
    // framework binding has not supplied the pane's authoritative size yet.
    expect(targets).toEqual([]);
    expect(maxFps).toEqual([]);

    // ResizeObserver can beat the binding's first setDisplaySize call. The
    // view must remain unopened rather than selecting a provisional encoder.
    layOut(400, 200);
    expect(targets).toEqual([]);

    surface.setDisplaySize(800, 400, 120);
    expect(targets).toEqual([]);
    surface.requestResize(800, 400, 120);

    // The concrete size claim is registered before sendSurfaceSubscribe.
    // YasNativeWorkspaceConnection consequently writes RESIZE before
    // OPEN_VIEW and the first NVENC selection happens at 800x400.
    expect(events).toEqual(["resize:800x400@120", "subscribe"]);
    expect(targets).toEqual([null]);
    expect(maxFps).toEqual([0]);

    restore();
  });

  it("drops the scaled target once it is given a display size", () => {
    const { surface, targets, maxFps, layOut, restore } = attachTargeting();

    // A passive view mounted before its first layout must not briefly ask
    // for native pixels.  The first real box opens it directly at the
    // thumbnail target; otherwise a newly-created sidebar card flips between
    // native and ~512 px every time metadata causes its mount to be rebuilt.
    expect(targets).toEqual([]);
    layOut(900, 500);
    expect(targets).toEqual([{ width: 1024, height: 512 }]);
    expect(maxFps).toEqual([15]);

    // Now the binding measures and hands over the pane's real size.  This
    // view is a live pane, not a thumbnail: it must give up the target, or
    // the server keeps skipping it in mediation and the surface never
    // resizes to the pane.
    surface.setDisplaySize(900, 500, 120);
    expect(targets.at(-1)).toBeNull();
    expect(maxFps.at(-1)).toBe(0);

    restore();
  });

  it("re-registers the scaled target when the display size goes away", () => {
    const { surface, targets, layOut, restore } = attachTargeting();

    surface.setDisplaySize(900, 500, 120);
    layOut(900, 500);
    expect(targets.at(-1)).toBeNull();

    // The pane became a thumbnail (a layout leaf hidden behind a solo, a view
    // moved back to the sidebar).  It stops sizing the surface and goes
    // back to asking for a downscale of it.
    surface.setDisplaySize(null);
    expect(targets.at(-1)).toEqual({ width: 1024, height: 512 });

    restore();
  });

  it("re-derives nothing while the box is still unmeasured", () => {
    const { surface, targets, restore } = attachTargeting();

    // Every wire subscribe costs the server an encoder rebuild and this
    // client a keyframe, so a display size arriving before the box has been
    // measured must not manufacture one: there is no box to scale to and
    // the eager subscribe already went out unscaled.
    const before = targets.length;
    surface.setDisplaySize(900, 500, 120);
    expect(targets.slice(before)).toEqual([]);

    restore();
  });
});

describe("YasSurfaceCanvas visibility", () => {
  it("rebinds cursor and frame listeners when Relay replaces a connection under the same id", () => {
    const makeConnection = (name: string, initialCursor: string) => {
      const cursorListeners = new Set<
        (sid: SurfaceId, shape: string) => void
      >();
      const frameListeners = new Set<(sid: SurfaceId) => void>();
      let cursor = initialCursor;
      const connection = {
        surfaceStore: {
          getSurface: () => ({ width: 800, height: 600 }),
          getCanvas: () => null,
          getCursor: () => cursor,
          canDecodeVideo: true,
          generation: 0,
          onChange: () => () => {},
          onCursor: (listener: (sid: SurfaceId, shape: string) => void) => {
            cursorListeners.add(listener);
            return () => cursorListeners.delete(listener);
          },
          onFrame: (listener: (sid: SurfaceId) => void) => {
            frameListeners.add(listener);
            return () => frameListeners.delete(listener);
          },
        },
        allocSurfaceViewId: () => `${name}-view`,
        sendSurfaceSubscribe: vi.fn(),
        sendSurfaceUnsubscribe: vi.fn(),
        sendSurfacePointer: vi.fn(),
        offerSurfaceViewSize: vi.fn(() => true),
        withdrawSurfaceViewSize: vi.fn(),
        acquireSurfaceTouch: vi.fn(),
        releaseSurfaceTouch: vi.fn(),
      };
      return {
        connection,
        cursorListeners,
        frameListeners,
        setCursor(shape: string) {
          cursor = shape;
          for (const listener of cursorListeners) listener(7n, shape);
        },
      };
    };
    const old = makeConnection("old", "none");
    const next = makeConnection("next", "default");
    let current: typeof old.connection | null = old.connection;
    const workspaceListeners = new Set<() => void>();
    const workspace = {
      getConnection: () => current,
      subscribe: (listener: () => void) => {
        workspaceListeners.add(listener);
        listener();
        return () => workspaceListeners.delete(listener);
      },
    } as unknown as YasWorkspace;
    const surface = new YasSurfaceCanvas({
      workspace,
      connectionId: "conn-1" as never,
      surfaceId: 7n,
      resizable: true,
    });
    surface.attach(document.createElement("div"));
    const canvas = surface.canvasElement!;
    surface.setDisplaySize(800, 600, 120);
    surface.requestResize(800, 600, 120);
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 800, height: 600 }) as DOMRect;
    const move = () =>
      canvas.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: 40,
          clientY: 40,
        }),
      );
    try {
      expect(canvas.style.cursor).toBe("none");
      move();
      current = next.connection;
      for (const listener of workspaceListeners) listener();
      expect(canvas.style.cursor).toBe("default");
      expect(old.cursorListeners.size).toBe(0);
      expect(old.frameListeners.size).toBe(0);
      expect(next.frameListeners.size).toBe(1);
      expect(old.connection.sendSurfaceUnsubscribe).toHaveBeenCalledWith(
        7n,
        "old-view",
      );
      expect(old.connection.sendSurfacePointer).toHaveBeenLastCalledWith(
        7n,
        SURFACE_POINTER_LEAVE,
        0,
        0,
        0,
      );
      expect(old.connection.withdrawSurfaceViewSize).toHaveBeenCalledWith(
        7n,
        "old-view",
      );
      expect(next.connection.sendSurfaceUnsubscribe).not.toHaveBeenCalled();
      expect(next.connection.sendSurfaceSubscribe).toHaveBeenCalledWith(
        7n,
        "next-view",
        null,
        0,
      );
      expect(next.connection.offerSurfaceViewSize).toHaveBeenCalledWith(
        7n,
        "next-view",
        800,
        600,
        120,
      );
      expect(old.connection.releaseSurfaceTouch).toHaveBeenCalledOnce();
      expect(next.connection.acquireSurfaceTouch).toHaveBeenCalledOnce();
      next.setCursor("pointer");
      old.setCursor("none");
      expect(canvas.style.cursor).toBe("pointer");
      move();
      expect(next.connection.sendSurfacePointer).toHaveBeenCalledOnce();
      for (const listener of workspaceListeners) listener();
      expect(next.connection.sendSurfaceSubscribe).toHaveBeenCalledOnce();
      current = null;
      for (const listener of workspaceListeners) listener();
      expect(canvas.style.cursor).toBe("default");
      expect(next.connection.sendSurfaceUnsubscribe).toHaveBeenCalledWith(
        7n,
        "next-view",
      );
    } finally {
      surface.dispose();
    }
    expect(workspaceListeners.size).toBe(0);
  });

  it("reattaches a mounted layout view when its surface id is recreated", () => {
    let info: { width: number; height: number } | undefined = {
      width: 1920,
      height: 1080,
    };
    let change: (() => void) | undefined;
    const subscribes: { surfaceId: SurfaceId; viewId: string }[] = [];
    const unsubscribes: { surfaceId: SurfaceId; viewId: string }[] = [];
    const store = {
      getSurface: () => info,
      getCanvas: () => null,
      getCursor: () => "default",
      canDecodeVideo: true,
      generation: 0,
      onChange: (cb: () => void) => {
        change = cb;
        return () => {};
      },
      onCursor: () => () => {},
      onFrame: () => () => {},
    };
    const conn = {
      surfaceStore: store,
      allocSurfaceViewId: () => "s1",
      sendSurfaceSubscribe: (surfaceId: SurfaceId, viewId: string) =>
        subscribes.push({ surfaceId, viewId }),
      sendSurfaceUnsubscribe: (surfaceId: SurfaceId, viewId: string) =>
        unsubscribes.push({ surfaceId, viewId }),
      offerSurfaceViewSize: () => true,
      withdrawSurfaceViewSize: () => {},
    };
    const workspace = {
      getConnection: () => conn,
      subscribe: () => () => {},
    } as unknown as YasWorkspace;
    const surface = new YasSurfaceCanvas({
      workspace,
      connectionId: "conn-1" as never,
      surfaceId: 7n,
      resizable: true,
    });

    const container = document.createElement("div");
    surface.attach(container);
    expect(subscribes).toEqual([]);
    surface.setDisplaySize(1280, 720, 120);
    surface.requestResize(1280, 720, 120);
    expect(subscribes).toEqual([{ surfaceId: 7n, viewId: "s1" }]);

    // The connection has already retired this id's subscription state when
    // the store publishes DESTROYED.  The pane's canvas itself stays mounted.
    info = undefined;
    change?.();
    info = { width: 1280, height: 720 };
    change?.();

    expect(subscribes).toEqual([
      { surfaceId: 7n, viewId: "s1" },
      { surfaceId: 7n, viewId: "s1" },
    ]);
    // Reattachment is fresh state, not an unsubscribe delayed from the
    // destroyed surface that could hit the reused id.
    expect(unsubscribes).toEqual([]);
    surface.dispose();
  });

  it("does not open a server stream for a cached-only mount", () => {
    const subscribes: { surfaceId: SurfaceId; viewId: string }[] = [];
    const unsubscribes: { surfaceId: SurfaceId; viewId: string }[] = [];
    const store = {
      getSurface: () => ({ width: 1920, height: 1080 }),
      getCanvas: () => null,
      getCursor: () => "default",
      canDecodeVideo: true,
      generation: 0,
      onChange: () => () => {},
      onCursor: () => () => {},
      onFrame: () => () => {},
    };
    const conn = {
      surfaceStore: store,
      allocSurfaceViewId: () => "s1",
      sendSurfaceSubscribe: (surfaceId: SurfaceId, viewId: string) =>
        subscribes.push({ surfaceId, viewId }),
      sendSurfaceUnsubscribe: (surfaceId: SurfaceId, viewId: string) =>
        unsubscribes.push({ surfaceId, viewId }),
    };
    const workspace = {
      getConnection: () => conn,
      subscribe: () => () => {},
    } as unknown as YasWorkspace;
    const surface = new YasSurfaceCanvas({
      workspace,
      connectionId: "conn-1" as never,
      surfaceId: 7n,
      live: false,
    });

    const container = document.createElement("div");
    container.getBoundingClientRect = () =>
      ({ width: 400, height: 200, left: 0, top: 0 }) as DOMRect;
    surface.attach(container);
    expect(subscribes).toEqual([]);

    surface.setLive(true);
    expect(subscribes).toEqual([{ surfaceId: 7n, viewId: "s1" }]);

    surface.setLive(false);
    expect(unsubscribes).toEqual([{ surfaceId: 7n, viewId: "s1" }]);
    surface.dispose();
  });

  it("releases hidden mounts and reclaims the same view on entry", () => {
    let intersectionCallback: IntersectionObserverCallback | undefined;
    let disconnected = false;
    const prevIO = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) {
        intersectionCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnected = true;
      }
    } as unknown as typeof IntersectionObserver;

    let generation = 0;
    let change: (() => void) | undefined;
    const subscribes: { surfaceId: SurfaceId; viewId: string }[] = [];
    const unsubscribes: { surfaceId: SurfaceId; viewId: string }[] = [];
    const store = {
      getSurface: () => ({ width: 1920, height: 1080 }),
      getCanvas: () => null,
      getCursor: () => "default",
      canDecodeVideo: true,
      get generation() {
        return generation;
      },
      onChange: (cb: () => void) => {
        change = cb;
        return () => {};
      },
      onCursor: () => () => {},
      onFrame: () => () => {},
    };
    const conn = {
      surfaceStore: store,
      allocSurfaceViewId: () => "s1",
      sendSurfaceSubscribe: (surfaceId: SurfaceId, viewId: string) =>
        subscribes.push({ surfaceId, viewId }),
      sendSurfaceUnsubscribe: (surfaceId: SurfaceId, viewId: string) =>
        unsubscribes.push({ surfaceId, viewId }),
      refreshSurfaceSubscribe: () => {},
    };
    const workspace = {
      getConnection: () => conn,
      subscribe: () => () => {},
    } as unknown as YasWorkspace;
    const surface = new YasSurfaceCanvas({
      workspace,
      connectionId: "conn-1" as never,
      surfaceId: 7n,
    });

    const intersect = (isIntersecting: boolean) =>
      intersectionCallback?.(
        [{ isIntersecting } as IntersectionObserverEntry],
        null as unknown as IntersectionObserver,
      );

    try {
      const container = document.createElement("div");
      container.getBoundingClientRect = () =>
        ({ width: 400, height: 200, left: 0, top: 0 }) as DOMRect;
      surface.attach(container);
      expect(subscribes).toEqual([{ surfaceId: 7n, viewId: "s1" }]);

      intersect(false);
      expect(unsubscribes).toEqual([{ surfaceId: 7n, viewId: "s1" }]);

      // Store reconnect/change notifications while hidden must not bring
      // the invisible stream back.
      generation++;
      change?.();
      intersect(false);
      expect(subscribes).toHaveLength(1);

      intersect(true);
      expect(subscribes).toEqual([
        { surfaceId: 7n, viewId: "s1" },
        { surfaceId: 7n, viewId: "s1" },
      ]);
    } finally {
      surface.dispose();
      globalThis.IntersectionObserver = prevIO;
    }
    expect(disconnected).toBe(true);
  });
});

/** evdev keycode for KeyV, the key the paste chord defers. */
const EVDEV_V = 47;

/** A canvas wired for paste: captures what reaches the Wayland selection
 *  and which keycodes are forwarded, in order. */
function attachPasting(
  initialWaylandOwner = false,
  clipboardCommit: Promise<void> = Promise.resolve(),
) {
  const clipboard: { mime: string; data: Uint8Array }[] = [];
  const keys: { keycode: number; pressed: boolean }[] = [];
  const texts: string[] = [];
  let waylandOwner: boolean | null = initialWaylandOwner;
  const conn = {
    sendClipboard: (mime: string, data: Uint8Array) => {
      clipboard.push({ mime, data });
      return clipboardCommit;
    },
    sendSurfaceInput: (_id: number, keycode: number, pressed: boolean) =>
      keys.push({ keycode, pressed }),
    sendSurfaceText: (_id: number, text: string) => texts.push(text),
    // The container is in the document here, so canvas.focus() really does
    // fire a focus event and the canvas really does claim keyboard focus.
    sendSurfaceFocus: () => {},
    usesWaylandClipboard: () => waylandOwner === true,
    noteBrowserClipboardMayHaveChanged: () => {
      waylandOwner = null;
    },
    noteWaylandClipboardMayHaveChanged: () => {
      waylandOwner = true;
    },
    copyWaylandClipboardToHost: () => {},
    surfaceStore: new Proxy(
      {
        getSurface: () => ({ width: 800, height: 600 }),
        getCanvas: () => null,
        canDecodeVideo: false,
        generation: 0,
      } as Record<string, unknown>,
      {
        get: (target, prop) =>
          prop in target ? target[prop as string] : () => () => {},
      },
    ),
    sendSurfaceSubscribe: () => {},
    sendSurfaceUnsubscribe: () => {},
  };
  const workspace = {
    getConnection: () => conn,
    subscribe: () => () => {},
  } as unknown as YasWorkspace;
  const surface = new YasSurfaceCanvas({
    workspace,
    connectionId: "conn-1" as never,
    surfaceId: 7n,
  });
  const container = document.createElement("div");
  // In the document, so a paste reaches the document-level capture listener
  // as well as the canvas's own — as it does in a real page.
  document.body.appendChild(container);
  surface.attach(container);
  const canvas = surface.canvasElement;
  if (!canvas) throw new Error("Expected surface canvas");
  // Only a live view takes input.
  surface.setDisplaySize(800, 600, 120);

  // Ctrl's own key-down is left to the tests that care about it.  Without one
  // the canvas replays the Ctrl it can see is held, so `keys` opens with a
  // {29, true} that a browser would have delivered itself.
  const pressCtrlV = (repeat = false) =>
    canvas.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "v",
        code: "KeyV",
        ctrlKey: true,
        repeat,
        bubbles: true,
        cancelable: true,
      }),
    );
  const pressCtrlC = () =>
    canvas.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "c",
        code: "KeyC",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

  /** Dispatch a paste carrying any mix of files and plain text. */
  const firePaste = (opts: { files?: File[]; text?: string }) => {
    const items = (opts.files ?? []).map(
      (file) =>
        ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
        }) as unknown as DataTransferItem,
    );
    const clipboardData = {
      items: items as unknown as DataTransferItemList,
      getData: (mime: string) =>
        mime === "text/plain" ? (opts.text ?? "") : "",
    } as unknown as DataTransfer;
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: clipboardData });
    canvas.dispatchEvent(ev);
    return ev;
  };

  const dispose = () => {
    surface.dispose();
    container.remove();
  };

  return {
    surface,
    canvas,
    clipboard,
    keys,
    texts,
    pressCtrlC,
    pressCtrlV,
    firePaste,
    dispose,
  };
}

/** `File.arrayBuffer()` resolves on a microtask chain; drain it. */
async function settle() {
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

describe("YasSurfaceCanvas paste", () => {
  beforeEach(() => {
    // The paste chord reads the clipboard unconditionally; keep it denied so
    // the `paste` event stays the only source, as it is in Chromium.
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { readText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
  });

  it("preserves an app-owned image selection instead of importing the browser clipboard", () => {
    const readText = vi.fn().mockResolvedValue("stale browser clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText, read: vi.fn() },
    });
    const { clipboard, keys, pressCtrlV, dispose } = attachPasting(true);

    // dispatchEvent returns false when the handler cancelled the browser's
    // native paste.  The V press is sent straight to Wayland, whose current
    // image/png source answers the destination directly.
    expect(pressCtrlV()).toBe(false);
    expect(readText).not.toHaveBeenCalled();
    expect(clipboard).toEqual([]);
    expect(keys).toContainEqual({ keycode: EVDEV_V, pressed: true });

    dispose();
  });

  it("preserves a just-copied Wayland selection before its snapshot returns", () => {
    const readText = vi.fn().mockResolvedValue("stale Windows clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText, read: vi.fn() },
    });
    const { pressCtrlC, pressCtrlV, keys, dispose } = attachPasting(false);

    pressCtrlC();
    expect(pressCtrlV()).toBe(false);
    expect(readText).not.toHaveBeenCalled();
    expect(keys).toContainEqual({ keycode: EVDEV_V, pressed: true });

    dispose();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("offers a pasted image to the surface, then presses V", async () => {
    const { clipboard, keys, pressCtrlV, firePaste, dispose } = attachPasting();
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]); // PNG magic
    pressCtrlV();
    firePaste({
      files: [new File([bytes], "clip.png", { type: "image/png" })],
    });
    await settle();

    expect(clipboard).toHaveLength(1);
    expect(clipboard[0].mime).toBe("image/png");
    expect(Array.from(clipboard[0].data)).toEqual(Array.from(bytes));
    // The selection has to be in place before the app sees the chord.  The
    // Ctrl leading it is the replay standing in for the physical key-down
    // `pressCtrlV` leaves out.
    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: EVDEV_V, pressed: true },
    ]);
    dispose();
  });

  it("does not press V until the clipboard Selection commit completes", async () => {
    let commit!: () => void;
    const clipboardCommit = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const { keys, pressCtrlV, firePaste, dispose } = attachPasting(
      false,
      clipboardCommit,
    );
    pressCtrlV();
    firePaste({ text: "staged clipboard" });
    await settle();

    expect(keys).toEqual([{ keycode: 29, pressed: true }]);

    commit();
    await settle();
    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: EVDEV_V, pressed: true },
    ]);
    dispose();
  });

  it("uses the paste event when the async clipboard API is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {},
    });
    const { clipboard, keys, pressCtrlV, firePaste, dispose } = attachPasting();

    pressCtrlV();
    firePaste({ text: "event-only clipboard" });
    await settle();

    expect(new TextDecoder().decode(clipboard[0]?.data)).toBe(
      "event-only clipboard",
    );
    expect(keys).toContainEqual({ keycode: EVDEV_V, pressed: true });
    dispose();
  });

  it("does not request an eager rich read where Ctrl+V fires a paste event", async () => {
    const read = vi.fn();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        readText: vi.fn().mockReturnValue(new Promise(() => {})),
        read,
      },
    });
    const { clipboard, pressCtrlV, firePaste, dispose } = attachPasting();
    pressCtrlV();

    // Non-macOS browsers authorize and deliver the normal paste event.  A
    // second async read here would create an unnecessary permission prompt.
    expect(read).not.toHaveBeenCalled();
    firePaste({
      files: [
        new File([new Uint8Array([1])], "clip.png", { type: "image/png" }),
      ],
    });
    await settle();

    expect(clipboard).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
    dispose();
  });

  it("prefers text when the clipboard carries both", async () => {
    const { clipboard, pressCtrlV, firePaste, dispose } = attachPasting();
    pressCtrlV();
    // What a spreadsheet range puts on the clipboard: the cells as text, and
    // a picture of the same cells.  Pasting is expected to produce the text.
    firePaste({
      text: "a\tb",
      files: [
        new File([new Uint8Array([1])], "cells.png", { type: "image/png" }),
      ],
    });
    await settle();

    expect(clipboard).toHaveLength(1);
    expect(clipboard[0].mime).toBe("text/plain;charset=utf-8");
    expect(new TextDecoder().decode(clipboard[0].data)).toBe("a\tb");
    dispose();
  });

  it("prefers PNG over the other image types on offer", async () => {
    const { clipboard, pressCtrlV, firePaste, dispose } = attachPasting();
    pressCtrlV();
    firePaste({
      files: [
        new File([new Uint8Array([1])], "clip.jpg", { type: "image/jpeg" }),
        new File([new Uint8Array([2])], "clip.png", { type: "image/png" }),
      ],
    });
    await settle();

    expect(clipboard).toHaveLength(1);
    expect(clipboard[0].mime).toBe("image/png");
    dispose();
  });

  it("drops an image too large for one protocol frame", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { clipboard, keys, pressCtrlV, firePaste, dispose } = attachPasting();
    pressCtrlV();
    firePaste({
      files: [
        new File([new Uint8Array(9 * 1024 * 1024)], "huge.png", {
          type: "image/png",
        }),
      ],
    });
    await settle();

    // Nothing on the wire — an over-length CLIPBOARD_SET is refused by the
    // server, not truncated — and no V either.  Pressing it would paste
    // whatever the selection held before, which is not what was copied.
    expect(clipboard).toHaveLength(0);
    // Only the replayed Ctrl, which stays held because the user still is.
    expect(keys).toEqual([{ keycode: 29, pressed: true }]);
    expect(warn).toHaveBeenCalled();
    dispose();
  });

  it("gives up rather than press V when the image cannot be read", async () => {
    const { clipboard, keys, pressCtrlV, firePaste, dispose } = attachPasting();
    const file = new File([new Uint8Array([1])], "clip.png", {
      type: "image/png",
    });
    // A blob the browser can name but not hand over.
    Object.defineProperty(file, "arrayBuffer", {
      value: () => Promise.reject(new Error("unreadable")),
    });
    pressCtrlV();
    firePaste({ files: [file] });
    await settle();

    expect(clipboard).toHaveLength(0);
    // Only the replayed Ctrl; no V, so nothing is pasted.
    expect(keys).toEqual([{ keycode: 29, pressed: true }]);
    dispose();
  });

  it("forwards one paste once, however many listeners see it", async () => {
    const { clipboard, pressCtrlV, firePaste, dispose } = attachPasting();
    pressCtrlV();
    // The canvas listener and the document-level capture listener are both on
    // this event's path.  Forwarding from each would put the image on the
    // wire twice — cheap for text, megabytes for a screenshot.
    firePaste({
      files: [
        new File([new Uint8Array(1024)], "clip.png", { type: "image/png" }),
      ],
    });
    await settle();

    expect(clipboard).toHaveLength(1);
    dispose();
  });

  it("sends a bare paste with no chord in flight straight through", async () => {
    const { clipboard, keys, firePaste, dispose } = attachPasting();
    // A context-menu paste: no Ctrl+V, so no key to defer.
    firePaste({
      files: [
        new File([new Uint8Array([7])], "clip.png", { type: "image/png" }),
      ],
    });
    await settle();

    expect(clipboard).toHaveLength(1);
    expect(clipboard[0].mime).toBe("image/png");
    expect(keys).toEqual([]);
    dispose();
  });

  it("releases a Cmd chord's V with its press — macOS eats the key-up", async () => {
    const { clipboard, keys, canvas, firePaste, dispose } = attachPasting();
    // Chrome on macOS consumes Cmd+V as the Paste menu command: the page
    // sees the keydown and the paste event, but the V key-up never
    // arrives.  Waiting for it would leave V held at the compositor,
    // key-repeating the paste forever.
    const key = (
      type: "keydown" | "keyup",
      k: string,
      code: string,
      meta: boolean,
    ) =>
      canvas.dispatchEvent(
        new KeyboardEvent(type, {
          key: k,
          code,
          metaKey: meta,
          bubbles: true,
          cancelable: true,
        }),
      );
    key("keydown", "Meta", "MetaLeft", true);
    key("keydown", "v", "KeyV", true);
    firePaste({
      files: [
        new File([new Uint8Array([1])], "clip.png", { type: "image/png" }),
      ],
    });
    await settle();
    // A late V key-up, if a browser ever delivers one, must be inert.
    key("keyup", "v", "KeyV", true);
    key("keyup", "Meta", "MetaLeft", false);
    await settle();

    expect(clipboard).toHaveLength(1);
    expect(keys).toEqual([
      { keycode: 125, pressed: true }, // MetaLeft in…
      { keycode: 125, pressed: false }, // …swapped for Ctrl — Wayland apps paste on Ctrl+V
      { keycode: 29, pressed: true },
      { keycode: EVDEV_V, pressed: true },
      { keycode: EVDEV_V, pressed: false }, // sent with the press, not awaited
      { keycode: 29, pressed: false }, // the physical Cmd key-up
    ]);
    dispose();
  });

  it.each([
    ["ControlLeft", 29],
    ["ControlRight", 97],
  ] as const)(
    "pastes once when Safari's Paste prompt swallows V up (%s)",
    async (code, keycode) => {
      let allowPaste!: (text: string) => void;
      const text = new Promise<string>((resolve) => {
        allowPaste = resolve;
      });
      vi.stubGlobal("navigator", {
        ...navigator,
        platform: "MacIntel",
        clipboard: { readText: () => text },
      });
      const { clipboard, keys, canvas, pressCtrlV, dispose } = attachPasting();
      onTestFinished(dispose);

      canvas.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Control", code, ctrlKey: true }),
      );
      pressCtrlV();
      expect(pressCtrlV(true)).toBe(false);
      // Only Ctrl comes back up while the permission prompt is open.
      canvas.dispatchEvent(
        new KeyboardEvent("keyup", { key: "Control", code }),
      );
      expect(keys).toEqual([{ keycode, pressed: true }]);
      allowPaste("from Safari");
      await settle();

      expect(clipboard).toHaveLength(1);
      expect(new TextDecoder().decode(clipboard[0].data)).toBe("from Safari");
      expect(keys).toEqual([
        { keycode, pressed: true },
        { keycode: EVDEV_V, pressed: true },
        { keycode: EVDEV_V, pressed: false },
        { keycode, pressed: false },
      ]);
    },
  );

  it("defers only the last Ctrl release when both sides were held", async () => {
    const { canvas, keys, pressCtrlV, firePaste, dispose } = attachPasting();
    onTestFinished(dispose);
    const ctrl = (type: "keydown" | "keyup", code: string, ctrlKey: boolean) =>
      canvas.dispatchEvent(
        new KeyboardEvent(type, { key: "Control", code, ctrlKey }),
      );
    ctrl("keydown", "ControlLeft", true);
    ctrl("keydown", "ControlRight", true);
    pressCtrlV();
    firePaste({ text: "once" });
    ctrl("keyup", "ControlLeft", true);
    ctrl("keyup", "ControlRight", false);
    await settle();
    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: 97, pressed: true },
      { keycode: 29, pressed: false },
      { keycode: EVDEV_V, pressed: true },
      { keycode: EVDEV_V, pressed: false },
      { keycode: 97, pressed: false },
    ]);
  });

  it("ignores V repeats after Ctrl comes up until a fresh press", () => {
    vi.stubGlobal("navigator", { ...navigator, platform: "MacIntel" });
    const { canvas, pressCtrlV, keys, texts, dispose } = attachPasting(true);
    onTestFinished(dispose);
    pressCtrlV();
    canvas.dispatchEvent(
      new KeyboardEvent("keyup", { key: "Control", code: "ControlLeft" }),
    );
    const typeV = (repeat: boolean) =>
      canvas.dispatchEvent(
        new KeyboardEvent("keydown", { key: "v", code: "KeyV", repeat }),
      );
    typeV(true);
    expect(texts).toEqual([]);
    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: EVDEV_V, pressed: true },
      { keycode: EVDEV_V, pressed: false },
      { keycode: 29, pressed: false },
    ]);

    // A missing keyup must not suppress a new press or its repeats.
    typeV(false);
    typeV(true);
    expect(texts).toEqual(["v", "v"]);
  });

  it("starts the image read while the Ctrl keydown still has user activation", async () => {
    // macOS Chrome Ctrl+V: no menu command, no paste event — readText
    // resolves "" for an image-only clipboard.  clipboard.read() must start
    // before that promise settles or macOS browsers can reject it after the
    // key event's transient user activation has expired.
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    let resolveText: (text: string) => void = () => {};
    const readText = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveText = resolve;
        }),
    );
    const read = vi.fn().mockResolvedValue([
      {
        types: ["image/png"],
        getType: (mime: string) =>
          Promise.resolve(new Blob([bytes], { type: mime })),
      },
    ]);
    vi.stubGlobal("navigator", {
      ...navigator,
      platform: "MacIntel",
      clipboard: {
        readText,
        read,
      },
    });
    const { clipboard, keys, canvas, pressCtrlV, dispose } = attachPasting();
    pressCtrlV();

    // readText is still pending, but the richer read has already captured
    // the keydown's authorization window.
    expect(readText).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(clipboard).toHaveLength(0);

    resolveText("");
    await settle();
    await settle();

    expect(clipboard).toHaveLength(1);
    expect(clipboard[0].mime).toBe("image/png");
    expect(Array.from(clipboard[0].data)).toEqual(Array.from(bytes));
    expect(keys).toEqual([
      { keycode: 29, pressed: true }, // the replayed Ctrl
      { keycode: EVDEV_V, pressed: true },
      { keycode: EVDEV_V, pressed: false },
    ]);

    // Neither a repeated keydown nor a late keyup may reopen the chord.
    expect(pressCtrlV(true)).toBe(false);
    canvas.dispatchEvent(
      new KeyboardEvent("keyup", {
        key: "v",
        code: "KeyV",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: EVDEV_V, pressed: true },
      { keycode: EVDEV_V, pressed: false },
    ]);
    dispose();
  });

  it("never reads the clipboard directly for a Cmd chord", async () => {
    // The macOS paste command always follows Cmd+V with a paste event; it
    // may trail the readText settle by a task, but it owns the chord.
    // Reading directly anyway would race it — and needlessly prompt for
    // the clipboard-read permission.
    const read = vi.fn();
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: {
        readText: vi.fn().mockResolvedValue(""),
        read,
      },
    });
    const { clipboard, canvas, firePaste, dispose } = attachPasting();
    canvas.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Meta",
        code: "MetaLeft",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    canvas.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "v",
        code: "KeyV",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    firePaste({
      files: [
        new File([new Uint8Array([1])], "clip.png", { type: "image/png" }),
      ],
    });
    await settle();

    expect(clipboard).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
    dispose();
  });

  it("stands a Ctrl chord down on a clipboard with nothing pastable", async () => {
    // Empty clipboard, no paste event: the chord ends with no V pressed —
    // decided by the reads settling, not by a timer.
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: {
        readText: vi.fn().mockResolvedValue(""),
        read: vi.fn().mockResolvedValue([]),
      },
    });
    const { clipboard, keys, canvas, pressCtrlV, dispose } = attachPasting();
    canvas.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Control",
        code: "ControlLeft",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    pressCtrlV();
    // Releasing both keys mid-read defers both releases…
    canvas.dispatchEvent(
      new KeyboardEvent("keyup", {
        key: "v",
        code: "KeyV",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    canvas.dispatchEvent(
      new KeyboardEvent("keyup", {
        key: "Control",
        code: "ControlLeft",
        bubbles: true,
        cancelable: true,
      }),
    );
    await settle();
    await settle();

    // …and the stand-down releases the deferred Ctrl without pressing V.
    expect(clipboard).toHaveLength(0);
    expect(keys).toEqual([
      { keycode: 29, pressed: true }, // the physical Ctrl keydown
      { keycode: 29, pressed: false }, // released by the stand-down
    ]);
    dispose();
  });

  it("stands the chord down when focus leaves mid-read", async () => {
    // A readText that never settles stands in for a permission prompt;
    // the user clicking away is the event that ends the chord.
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { readText: vi.fn().mockReturnValue(new Promise(() => {})) },
    });
    const { clipboard, keys, canvas, pressCtrlV, dispose } = attachPasting();
    canvas.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Control",
        code: "ControlLeft",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    pressCtrlV();
    canvas.dispatchEvent(new FocusEvent("blur"));
    await settle();

    expect(clipboard).toHaveLength(0);
    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: 29, pressed: false },
    ]);
    dispose();
  });
});

/** One drag session message, in wire order. */
type DragSend =
  | {
      kind: "enter";
      id: number;
      x: number;
      y: number;
      mimes: string[];
      items?: string[];
    }
  | { kind: "motion"; id: number; x: number; y: number }
  | { kind: "leave"; id: number }
  | {
      kind: "drop";
      id: number;
      x: number;
      y: number;
      items: { mime: string; name: string; data: Uint8Array }[];
    }
  | { kind: "cancel" };

/** A canvas wired for drag-and-drop: captures the session messages in
 *  order, with the drawn region declared 1:1 with the surface so client
 *  coordinates are surface coordinates.  File drops stage through a mocked
 *  per-canvas staging sync: `uploads` records what the pump was asked to
 *  send, and `syncFs` can be made to reject for the open-failure path. */
function attachDragging() {
  const sends: DragSend[] = [];
  const uploads: { path: string; file: File }[] = [];
  const activities = new YasActivityStore();
  const stagingHandle = {
    upload: vi.fn((path: string, file: File, opts?: FsUploadOptions) => {
      uploads.push({ path, file });
      opts?.onProgress?.(file.size, file.size);
      return Promise.resolve({});
    }),
    stop: vi.fn(),
  };
  const conn = {
    sendSurfaceDragEnter: (
      id: number,
      x: number,
      y: number,
      mimes: string[],
      items?: string[],
    ) => sends.push({ kind: "enter", id, x, y, mimes, items }),
    sendSurfaceDragMotion: (id: number, x: number, y: number) =>
      sends.push({ kind: "motion", id, x, y }),
    sendSurfaceDragLeave: (id: number) => sends.push({ kind: "leave", id }),
    sendSurfaceDragDrop: (
      id: number,
      x: number,
      y: number,
      items: { mime: string; name: string; data: Uint8Array }[],
    ) => sends.push({ kind: "drop", id, x, y, items }),
    sendSurfaceDragCancel: () => sends.push({ kind: "cancel" }),
    sendSurfaceFocus: () => {},
    syncFs: vi.fn((_path: string, _options?: unknown) =>
      Promise.resolve(stagingHandle),
    ),
    surfaceStore: new Proxy(
      {
        getSurface: () => ({ width: 800, height: 600 }),
        getCanvas: () => null,
        canDecodeVideo: false,
        generation: 0,
      } as Record<string, unknown>,
      {
        get: (target, prop) =>
          prop in target ? target[prop as string] : () => () => {},
      },
    ),
    sendSurfaceSubscribe: () => {},
    sendSurfaceUnsubscribe: () => {},
  };
  const workspace = {
    getConnection: () => conn,
    subscribe: () => () => {},
    activities,
  } as unknown as YasWorkspace;

  /** One mount of the shared surface: its own canvas, sized like a live
   *  view.  Several mounts of one surface_id is a normal layout situation
   *  (the same app in two panes) and the drag handlers must cope. */
  const makeMount = () => {
    const surface = new YasSurfaceCanvas({
      workspace,
      connectionId: "conn-1" as never,
      surfaceId: 7n,
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    surface.attach(container);
    const canvas = surface.canvasElement;
    if (!canvas) throw new Error("Expected surface canvas");
    // Only a live view takes input.
    surface.setDisplaySize(800, 600, 120);
    // jsdom lays nothing out, so the drawn region has to be declared.
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 800, height: 600 }) as DOMRect;

    /** Dispatch one drag event with a dataTransfer carrying any mix of
     *  types, files, items and plain text. */
    const fireDrag = (
      type: "dragenter" | "dragover" | "dragleave" | "drop",
      opts: {
        x?: number;
        y?: number;
        types?: string[];
        files?: File[];
        items?: { kind: string; type: string; file?: File | null }[];
        text?: string;
        relatedTarget?: EventTarget | null;
        dispatchOn?: EventTarget;
      } = {},
    ) => {
      const items = (
        opts.items ??
        (opts.files ?? []).map((f) => ({ kind: "file", type: f.type, file: f }))
      ).map(
        (it) =>
          ({
            kind: it.kind,
            type: it.type,
            getAsFile: () => it.file ?? null,
          }) as unknown as DataTransferItem,
      );
      const dataTransfer = {
        types: opts.types ?? (opts.files ? ["Files"] : ["text/plain"]),
        files: opts.files ?? [],
        items,
        getData: (mime: string) =>
          mime === "text/plain" ? (opts.text ?? "") : "",
        dropEffect: "none",
      } as unknown as DataTransfer;
      // jsdom has no DragEvent; a MouseEvent carries the client coords and
      // relatedTarget the handlers read.
      const ev = new MouseEvent(type, {
        clientX: opts.x ?? 0,
        clientY: opts.y ?? 0,
        bubbles: true,
        cancelable: true,
        relatedTarget: opts.relatedTarget ?? null,
      });
      Object.defineProperty(ev, "dataTransfer", { value: dataTransfer });
      (opts.dispatchOn ?? canvas).dispatchEvent(ev);
      return ev;
    };

    const dispose = () => {
      surface.dispose();
      container.remove();
    };

    return { surface, canvas, fireDrag, dispose };
  };

  const first = makeMount();

  return {
    surface: first.surface,
    canvas: first.canvas,
    sends,
    fireDrag: first.fireDrag,
    dispose: first.dispose,
    uploads,
    activities,
    stagingHandle,
    syncFs: conn.syncFs,
    attachMount: makeMount,
  };
}

describe("YasSurfaceCanvas drag-and-drop", () => {
  it("sends ENTER with the offered MIMEs and surface coords on dragenter", () => {
    const { sends, fireDrag, dispose } = attachDragging();
    const enter = fireDrag("dragenter", {
      x: 100,
      y: 200,
      types: ["Files"],
    });
    expect(enter.defaultPrevented).toBe(true);
    expect(
      (enter as unknown as { dataTransfer: DataTransfer }).dataTransfer
        .dropEffect,
    ).toBe("copy");
    expect(sends).toEqual([
      {
        kind: "enter",
        id: 7n,
        items: undefined,
        x: 100,
        y: 200,
        mimes: ["text/uri-list", "application/octet-stream"],
      },
    ]);
    expect(sends[0].kind === "enter" && sends[0].items).toBeUndefined();
    dispose();
  });

  it("sends the file items' MIMEs with ENTER, in item order", () => {
    const { sends, fireDrag, dispose } = attachDragging();
    fireDrag("dragenter", {
      x: 1,
      y: 2,
      types: ["Files"],
      items: [
        { kind: "file", type: "image/png" },
        { kind: "string", type: "text/plain" },
        { kind: "file", type: "image/jpeg" },
      ],
    });
    const enter = sends[0];
    if (enter.kind !== "enter") throw new Error("Expected an ENTER");
    // File-kind items only.
    expect(enter.items).toEqual(["image/png", "image/jpeg"]);
    dispose();
  });

  it("omits the hover plan instead of committing a typeless item to .bin", () => {
    const { sends, fireDrag, dispose } = attachDragging();
    fireDrag("dragenter", {
      types: ["Files"],
      items: [{ kind: "file", type: "" }],
    });
    const enter = sends[0];
    if (enter.kind !== "enter") throw new Error("Expected an ENTER");
    expect(enter.items).toBeUndefined();
    dispose();
  });

  it("offers plain-text MIMEs for a text drag", () => {
    const { sends, fireDrag, dispose } = attachDragging();
    fireDrag("dragenter", { x: 1, y: 2, types: ["text/plain"] });
    expect(sends).toEqual([
      {
        kind: "enter",
        id: 7n,
        items: undefined,
        x: 1,
        y: 2,
        mimes: ["text/plain;charset=utf-8", "text/plain"],
      },
    ]);
    // A text drag carries no items trailer.
    expect(sends[0].kind === "enter" && sends[0].items).toBeUndefined();
    dispose();
  });

  it("sends MOTION on dragover and claims the event", () => {
    const { sends, fireDrag, dispose } = attachDragging();
    fireDrag("dragenter", { x: 0, y: 0, types: ["Files"] });
    const ev = fireDrag("dragover", { x: 10, y: 20, types: ["Files"] });
    expect(ev.defaultPrevented).toBe(true);
    expect(
      (ev as unknown as { dataTransfer: DataTransfer }).dataTransfer.dropEffect,
    ).toBe("copy");
    expect(sends.at(-1)).toEqual({ kind: "motion", id: 7n, x: 10, y: 20 });
    dispose();
  });

  it("keeps claiming WebKit dragovers when their protected store goes empty", () => {
    const { sends, fireDrag, dispose } = attachDragging();
    fireDrag("dragenter", { x: 0, y: 0, types: ["Files"], items: [] });
    // WebKit can expose Files at ENTER and no types/items while the drag
    // store is protected.  Failing to prevent this DRAGOVER suppresses DROP.
    const ev = fireDrag("dragover", {
      x: 10,
      y: 20,
      types: [],
      items: [],
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(sends.at(-1)).toEqual({ kind: "motion", id: 7n, x: 10, y: 20 });
    dispose();
  });

  it("sends LEAVE only when the drag leaves the canvas itself", () => {
    const { sends, canvas, fireDrag, dispose } = attachDragging();
    fireDrag("dragenter", { x: 0, y: 0, types: ["Files"] });
    // Crossing into a child is not leaving the surface.
    fireDrag("dragleave", { types: ["Files"], relatedTarget: canvas });
    expect(sends).toHaveLength(1);
    // Even an immediate genuine exit must close the remote session.
    fireDrag("dragleave", { types: ["Files"] });
    expect(sends.at(-1)).toEqual({ kind: "leave", id: 7n });
    dispose();
  });

  it("ignores a belated LEAVE from another mount of the same surface", () => {
    // DOM fires dragenter on the new target BEFORE dragleave on the old
    // one: crossing between two mounts of one surface would otherwise kill
    // the session the second ENTER just retargeted.
    const first = attachDragging();
    const second = first.attachMount();
    try {
      first.fireDrag("dragenter", { x: 1, y: 1, types: ["Files"] });
      expect(first.sends).toHaveLength(1);
      second.fireDrag("dragenter", { x: 2, y: 2, types: ["Files"] });
      expect(first.sends).toHaveLength(2);
      // The old mount's belated dragleave, moments after the second ENTER:
      // the DOM order artifact, not an exit — it must not go out.
      first.fireDrag("dragleave", {
        types: ["Files"],
        relatedTarget: second.canvas,
      });
      expect(first.sends.filter((s) => s.kind === "leave")).toHaveLength(0);
      // A genuine exit still leaves, even immediately.
      second.fireDrag("dragleave", { types: ["Files"] });
      expect(first.sends.at(-1)).toEqual({ kind: "leave", id: 7n });
    } finally {
      second.dispose();
      first.dispose();
    }
  });

  it("routes a document DROP to the most recently entered mount", async () => {
    const first = attachDragging();
    const second = first.attachMount();
    try {
      first.fireDrag("dragenter", { x: 1, y: 1, types: ["Files"] });
      second.fireDrag("dragenter", { x: 22, y: 33, types: ["Files"] });
      const file = new File([new Uint8Array([1])], "shot.png", {
        type: "image/png",
      });
      first.fireDrag("drop", {
        types: ["Files"],
        files: [file],
        dispatchOn: document.body,
      });
      await settle();

      const drops = first.sends.filter((send) => send.kind === "drop");
      expect(drops).toHaveLength(1);
      expect(drops[0]).toEqual(expect.objectContaining({ x: 22, y: 33 }));
    } finally {
      second.dispose();
      first.dispose();
    }
  });

  it("stages dropped files, then sends DROP naming them with empty data", async () => {
    const { sends, fireDrag, dispose, uploads, syncFs, activities } =
      attachDragging();
    const activitySnapshots: { completed?: number; total?: number }[][] = [];
    activities.subscribe(() =>
      activitySnapshots.push(
        activities
          .getSnapshot()
          .map(({ completed, total }) => ({ completed, total })),
      ),
    );
    fireDrag("dragenter", { x: 100, y: 200, types: ["Files"] });
    fireDrag("drop", {
      x: 100,
      y: 200,
      types: ["Files"],
      files: [
        new File([new Uint8Array([0x89, 0x50])], "a b.png", {
          type: "image/png",
        }),
      ],
    });
    await settle();

    // The staging sync opened with the flag and an empty path, and the
    // file was staged under the planned name ENTER pre-announced.
    expect(syncFs).toHaveBeenCalledWith(
      "",
      expect.objectContaining({ staging: true }),
    );
    expect(uploads.map((u) => u.path)).toEqual(["0.png"]);
    expect(activitySnapshots).toContainEqual([{ completed: 0, total: 2 }]);
    expect(activitySnapshots).toContainEqual([{ completed: 2, total: 2 }]);
    expect(activities.getSnapshot()).toEqual([]);

    const drop = sends.find((s) => s.kind === "drop");
    if (!drop || drop.kind !== "drop") throw new Error("Expected a DROP");
    expect(drop.id).toBe(7n);
    expect(drop.x).toBe(100);
    expect(drop.y).toBe(200);
    expect(drop.items).toHaveLength(1);
    expect(drop.items[0].mime).toBe("image/png");
    expect(drop.items[0].name).toBe("0.png");
    expect(drop.items[0].data).toHaveLength(0);

    dispose();
  });

  it("does not land the remote drop until the planned file is populated", async () => {
    const { sends, fireDrag, dispose, stagingHandle, activities } =
      attachDragging();
    let finishUpload: () => void = () => {};
    const uploadPending = new Promise<void>((resolve) => {
      finishUpload = resolve;
    });
    stagingHandle.upload.mockImplementation(() =>
      uploadPending.then(() => ({})),
    );

    try {
      fireDrag("dragenter", {
        x: 1,
        y: 2,
        types: ["Files"],
        items: [{ kind: "file", type: "image/png" }],
      });
      fireDrag("drop", {
        x: 1,
        y: 2,
        types: ["Files"],
        files: [new File([new Uint8Array([0x89, 0x50])], "shot.png")],
      });
      await settle();

      expect(sends.some((send) => send.kind === "drop")).toBe(false);
      expect(activities.getSnapshot()).toEqual([
        expect.objectContaining({ kind: "upload", completed: 0, total: 2 }),
      ]);

      finishUpload();
      await settle();
      expect(sends.some((send) => send.kind === "drop")).toBe(true);
      expect(activities.getSnapshot()).toEqual([]);
    } finally {
      dispose();
    }
  });

  it("stages each unplanned file with a useful MIME or filename extension", async () => {
    const { sends, fireDrag, dispose, uploads } = attachDragging();
    fireDrag("drop", {
      x: 1,
      y: 2,
      types: ["Files"],
      files: [
        new File([new Uint8Array([1])], "cat photo.PNG", {
          type: "image/png",
        }),
        new File([new Uint8Array([2])], "notes", { type: "image/jpeg" }),
        new File([new Uint8Array([3])], "archive.zip", { type: "" }),
      ],
    });
    // The staging open plus three sequential uploads outlast one drain.
    await settle();
    await settle();
    expect(uploads.map((u) => u.path)).toEqual(["0.png", "1.jpg", "2.zip"]);
    const drop = sends.find((s) => s.kind === "drop");
    if (!drop || drop.kind !== "drop") throw new Error("Expected a DROP");
    expect(drop.items.map((item) => item.name)).toEqual([
      "0.png",
      "1.jpg",
      "2.zip",
    ]);
    dispose();
  });

  it("uses the materialized MIME when a typeless hover item becomes PNG", async () => {
    const { sends, fireDrag, dispose, uploads } = attachDragging();
    // Do not announce 0.bin during hover.  Once the File materializes, its
    // MIME gives the drop the useful 0.png name.
    fireDrag("dragenter", {
      types: ["Files"],
      items: [{ kind: "file", type: "" }],
    });
    fireDrag("drop", {
      types: ["Files"],
      files: [
        new File([new Uint8Array([1])], "shot.png", { type: "image/png" }),
      ],
    });
    await settle();

    const enter = sends[0];
    if (enter.kind !== "enter") throw new Error("Expected an ENTER");
    expect(enter.items).toBeUndefined();
    expect(uploads.map((u) => u.path)).toEqual(["0.png"]);
    const drop = sends.find((s) => s.kind === "drop");
    if (!drop || drop.kind !== "drop") throw new Error("Expected a DROP");
    expect(drop.items[0]).toEqual(
      expect.objectContaining({ mime: "image/png", name: "0.png" }),
    );
    dispose();
  });

  it("keeps a screenshot filename extension when its MIME stays empty", async () => {
    const { sends, fireDrag, dispose, uploads } = attachDragging();
    fireDrag("dragenter", {
      types: ["Files"],
      items: [{ kind: "file", type: "" }],
    });
    fireDrag("drop", {
      types: ["Files"],
      files: [new File([new Uint8Array([1])], "Screenshot.PNG")],
    });
    await settle();

    expect(uploads.map((u) => u.path)).toEqual(["0.png"]);
    const drop = sends.find((s) => s.kind === "drop");
    if (!drop || drop.kind !== "drop") throw new Error("Expected a DROP");
    expect(drop.items[0].name).toBe("0.png");
    dispose();
  });

  it("cancels when the file count changes after the hover plan", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sends, fireDrag, dispose, uploads } = attachDragging();
    fireDrag("dragenter", {
      types: ["Files"],
      items: [{ kind: "file", type: "image/png" }],
    });
    fireDrag("drop", {
      types: ["Files"],
      files: [
        new File([new Uint8Array([1])], "one.png", { type: "image/png" }),
        new File([new Uint8Array([2])], "two.png", { type: "image/png" }),
      ],
    });
    await settle();

    expect(uploads).toHaveLength(0);
    expect(sends.at(-1)).toEqual({ kind: "cancel" });
    expect(warn).toHaveBeenCalled();
    dispose();
  });

  it("accepts a macOS file-promise drop (file items, no Files type)", async () => {
    const { sends, fireDrag, dispose, uploads } = attachDragging();
    // The screenshot's floating thumbnail: no "Files" type, an empty files
    // list, one file-kind item.
    const file = new File([new Uint8Array([0x89, 0x50])], "shot.png", {
      type: "image/png",
    });
    const items = [{ kind: "file", type: "image/png", file }];
    fireDrag("dragenter", { x: 1, y: 2, types: [], items });
    const over = fireDrag("dragover", { x: 1, y: 2, types: [], items });
    expect(over.defaultPrevented).toBe(true);
    fireDrag("drop", { x: 1, y: 2, types: [], items });
    await settle();

    // The item MIME rode ENTER, and the file staged under the planned name.
    const enter = sends[0];
    if (enter.kind !== "enter") throw new Error("Expected an ENTER");
    expect(enter.items).toEqual(["image/png"]);
    expect(uploads.map((u) => u.path)).toEqual(["0.png"]);
    expect(sends.find((s) => s.kind === "drop")).toBeTruthy();
    dispose();
  });

  it("finishes an iPad file drop when only files are exposed at DROP", async () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      platform: "MacIntel",
      maxTouchPoints: 5,
    });
    const { sends, fireDrag, dispose, uploads } = attachDragging();
    try {
      // WebKit's hover-time DataTransfer can carry only the Files marker.
      // A provisional PNG lets Chromium deliver a useful remote dragenter;
      // iPad screenshots that materialize as HEIC are converted to match it.
      fireDrag("dragenter", { x: 1, y: 2, types: ["Files"], items: [] });
      const enter = sends[0];
      if (enter.kind !== "enter") throw new Error("Expected an ENTER");
      expect(enter.items).toEqual(["image/png"]);

      // The real promised representation has no name or MIME. Its signature
      // is JPEG, not the PNG the hover-only implementation used to assume.
      const file = new File(
        [new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0])],
        "",
      );
      // At DROP, the concrete FileList is readable even when types/items are
      // empty.  The accepted ENTER still has to terminate on the wire.
      const drop = fireDrag("drop", {
        x: 1,
        y: 2,
        types: [],
        items: [],
        files: [file],
      });
      await settle();
      await settle();

      expect(drop.defaultPrevented).toBe(true);
      expect(uploads.map((u) => u.path)).toEqual(["0.jpg"]);
      const enters = sends.filter((send) => send.kind === "enter");
      expect(enters).toHaveLength(2);
      expect(enters[1]).toEqual(
        expect.objectContaining({ items: ["image/jpeg"] }),
      );
      const landed = sends.find((send) => send.kind === "drop");
      expect(landed).toEqual(
        expect.objectContaining({
          items: [
            expect.objectContaining({ mime: "image/jpeg", name: "0.jpg" }),
          ],
        }),
      );
    } finally {
      dispose();
      vi.unstubAllGlobals();
    }
  });

  it("converts an iPad HEIC screenshot to PNG before the remote drop", async () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      platform: "MacIntel",
      maxTouchPoints: 5,
    });
    const { sends, fireDrag, dispose, uploads } = attachDragging();
    const drawImage = vi.fn();
    const close = vi.fn();
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
      type: "image/png",
    });
    const toBlob = vi
      .spyOn(HTMLCanvasElement.prototype, "toBlob")
      .mockImplementation((callback, type) => {
        expect(type).toBe("image/png");
        callback(png);
      });
    const createImageBitmap = vi.fn().mockResolvedValue({
      width: 1170,
      height: 2532,
      close,
    });
    vi.stubGlobal("createImageBitmap", createImageBitmap);

    try {
      fireDrag("dragenter", { x: 1, y: 2, types: ["Files"], items: [] });
      const file = new File(
        [
          new Uint8Array([
            0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69,
            0x63,
          ]),
        ],
        "",
      );
      fireDrag("drop", {
        x: 1,
        y: 2,
        types: [],
        items: [],
        files: [file],
      });
      await settle();
      await settle();

      expect(createImageBitmap).toHaveBeenCalledWith(file);
      expect(drawImage).toHaveBeenCalledWith(
        expect.objectContaining({ width: 1170, height: 2532 }),
        0,
        0,
      );
      expect(close).toHaveBeenCalledOnce();
      await vi.waitFor(() =>
        expect(sends.some((send) => send.kind === "drop")).toBe(true),
      );
      expect(uploads.map((upload) => upload.path)).toEqual(["0.png"]);
      expect(uploads[0].file.type).toBe("image/png");
      const enters = sends.filter((send) => send.kind === "enter");
      expect(enters).toHaveLength(1);
      expect(enters[0]).toEqual(
        expect.objectContaining({ items: ["image/png"] }),
      );
      expect(sends.find((send) => send.kind === "drop")).toEqual(
        expect.objectContaining({
          items: [
            expect.objectContaining({ mime: "image/png", name: "0.png" }),
          ],
        }),
      );
    } finally {
      dispose();
      getContext.mockRestore();
      toBlob.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("finishes an iPad DROP retargeted to the document", async () => {
    const { sends, fireDrag, dispose, uploads } = attachDragging();
    fireDrag("dragenter", { x: 123, y: 234, types: ["Files"], items: [] });
    const file = new File([new Uint8Array([0x89, 0x50])], "shot.png", {
      type: "image/png",
    });

    // Some iPad providers end the gesture above the canvas and report 0,0.
    // The window capture fallback must still claim the drop and use the last
    // valid surface position while DataTransfer is readable.
    const drop = fireDrag("drop", {
      x: 0,
      y: 0,
      types: [],
      items: [],
      files: [file],
      dispatchOn: document.body,
    });
    await settle();

    expect(drop.defaultPrevented).toBe(true);
    expect(uploads.map((u) => u.path)).toEqual(["0.png"]);
    expect(sends.find((s) => s.kind === "drop")).toEqual(
      expect.objectContaining({ x: 123, y: 234 }),
    );
    dispose();
  });

  it("names a nameless promised file from its MIME type", async () => {
    const { fireDrag, dispose, uploads } = attachDragging();
    fireDrag("drop", {
      types: ["Files"],
      files: [new File([new Uint8Array([1])], "", { type: "image/png" })],
    });
    await settle();

    expect(uploads.map((u) => u.path)).toEqual(["0.png"]);
    dispose();
  });

  it("cancels when a file drag carries no readable files", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sends, fireDrag, dispose } = attachDragging();
    fireDrag("drop", {
      x: 1,
      y: 2,
      types: [],
      items: [{ kind: "file", type: "image/png", file: null }],
    });
    await settle();

    expect(sends).toEqual([{ kind: "cancel" }]);
    expect(warn).toHaveBeenCalled();
    dispose();
  });

  it("sends DROP with the text for a text drag", async () => {
    const { sends, fireDrag, dispose, syncFs } = attachDragging();
    fireDrag("dragenter", { x: 5, y: 6, types: ["text/plain"] });
    fireDrag("drop", { x: 5, y: 6, types: ["text/plain"], text: "héllo" });
    await settle();

    const drop = sends.find((s) => s.kind === "drop");
    if (!drop || drop.kind !== "drop") throw new Error("Expected a DROP");
    expect(drop.items).toHaveLength(1);
    expect(drop.items[0].mime).toBe("text/plain;charset=utf-8");
    expect(drop.items[0].name).toBe("");
    expect(new TextDecoder().decode(drop.items[0].data)).toBe("héllo");
    // Text stays inline: no staging sync is opened for it.
    expect(syncFs).not.toHaveBeenCalled();
    dispose();
  });

  it("refuses inline text approaching the frame cap", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sends, fireDrag, dispose } = attachDragging();
    fireDrag("dragenter", { x: 0, y: 0, types: ["text/plain"] });
    fireDrag("drop", {
      types: ["text/plain"],
      text: "x".repeat(16 * 1024 * 1024),
    });
    await settle();

    // An over-length DROP is refused by the server, not truncated — so it
    // never goes on the wire.  Only inline items (dragged text) are capped;
    // files stage through the upload pump and carry no inline bytes.
    expect(sends.filter((s) => s.kind === "drop")).toHaveLength(0);
    expect(sends.at(-1)).toEqual({ kind: "cancel" });
    expect(warn).toHaveBeenCalled();
    dispose();
  });

  it("reuses the staging sync across drops and stops it on dispose", async () => {
    const { fireDrag, dispose, syncFs, stagingHandle } = attachDragging();
    fireDrag("drop", {
      types: ["Files"],
      files: [new File([new Uint8Array([1])], "a.txt")],
    });
    await settle();
    fireDrag("drop", {
      types: ["Files"],
      files: [new File([new Uint8Array([2])], "b.txt")],
    });
    await settle();
    expect(syncFs).toHaveBeenCalledTimes(1);
    expect(stagingHandle.stop).not.toHaveBeenCalled();
    dispose();
    expect(stagingHandle.stop).toHaveBeenCalledTimes(1);
  });

  it("cancels the session when the staging sync cannot be opened", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sends, fireDrag, dispose, syncFs } = attachDragging();
    syncFs.mockRejectedValueOnce(new Error("no staging"));
    fireDrag("dragenter", { x: 0, y: 0, types: ["Files"] });
    fireDrag("drop", {
      types: ["Files"],
      files: [
        new File([new Uint8Array([1])], "clip.png", { type: "image/png" }),
      ],
    });
    await settle();

    expect(sends.filter((s) => s.kind === "drop")).toHaveLength(0);
    expect(sends.at(-1)).toEqual({ kind: "cancel" });
    expect(warn).toHaveBeenCalled();
    dispose();
  });

  it("cancels the session when a staging upload fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sends, fireDrag, dispose, stagingHandle } = attachDragging();
    stagingHandle.upload.mockRejectedValueOnce(new Error("disk full"));
    fireDrag("dragenter", { x: 0, y: 0, types: ["Files"] });
    fireDrag("drop", {
      types: ["Files"],
      files: [
        new File([new Uint8Array([1])], "clip.png", { type: "image/png" }),
      ],
    });
    await settle();

    expect(sends.filter((s) => s.kind === "drop")).toHaveLength(0);
    expect(sends.at(-1)).toEqual({ kind: "cancel" });
    expect(warn).toHaveBeenCalled();
    dispose();
  });

  it("cancels an open session if a dragend fires", () => {
    const { sends, fireDrag, dispose } = attachDragging();
    fireDrag("dragenter", { x: 0, y: 0, types: ["Files"] });
    window.dispatchEvent(new Event("dragend"));
    expect(sends.at(-1)).toEqual({ kind: "cancel" });
    dispose();
  });

  it("leaves internal UI drags untouched", () => {
    const { sends, fireDrag, dispose } = attachDragging();
    // Pane/tile moves inside the page carry only custom MIMEs.
    const types = ["application/x-yas-tile"];
    const enter = fireDrag("dragenter", { types });
    const over = fireDrag("dragover", { types });
    const drop = fireDrag("drop", { types });
    expect(enter.defaultPrevented).toBe(false);
    expect(over.defaultPrevented).toBe(false);
    expect(drop.defaultPrevented).toBe(false);
    expect(sends).toEqual([]);
    dispose();
  });
});

/** A live view with the text and key sends captured — what soft-keyboard
 *  input lands on. */
function attachTyping() {
  const texts: string[] = [];
  const keys: { keycode: number; pressed: boolean }[] = [];
  const preedits: { text: string; cursor: number }[] = [];
  const pointers: { type: number; button: number }[] = [];
  /** Keys and buttons interleaved, for the orderings that matter on the wire. */
  const inputOrder: ("key" | "pointer")[] = [];
  const copyWaylandClipboardToHost = vi.fn();
  const textInputListeners = new Set<
    (surfaceId: SurfaceId, state: SurfaceTextInputEvent) => void
  >();
  const conn = {
    sendSurfaceText: (_id: SurfaceId, text: string) => texts.push(text),
    sendSurfaceInput: vi.fn(
      (
        _id: SurfaceId,
        keycode: number,
        pressed: boolean,
        _timeMs?: number,
        _capsLock?: boolean,
      ) => {
        inputOrder.push("key");
        keys.push({ keycode, pressed });
      },
    ),
    sendSurfacePreedit: (_id: SurfaceId, text: string, cursor: number) =>
      preedits.push({ text, cursor }),
    sendSurfacePointer: (_id: SurfaceId, type: number, button: number) => {
      inputOrder.push("pointer");
      pointers.push({ type, button });
    },
    sendSurfaceFocus: () => {},
    sendSurfaceAxis2: () => {},
    noteBrowserClipboardMayHaveChanged: () => {},
    noteWaylandClipboardMayHaveChanged: () => {},
    copyWaylandClipboardToHost,
    surfaceStore: new Proxy(
      {
        getSurface: () => ({ width: 800, height: 600 }),
        getCanvas: () => null,
        canDecodeVideo: false,
        generation: 0,
        getTextInput: () => null,
        onTextInput: (
          listener: (
            surfaceId: SurfaceId,
            state: SurfaceTextInputEvent,
          ) => void,
        ) => {
          textInputListeners.add(listener);
          return () => textInputListeners.delete(listener);
        },
      } as Record<string, unknown>,
      {
        get: (target, prop) =>
          prop in target ? target[prop as string] : () => () => {},
      },
    ),
    sendSurfaceSubscribe: () => {},
    sendSurfaceUnsubscribe: () => {},
  };
  let connected = true;
  const workspace = {
    getConnection: () => (connected ? conn : undefined),
    subscribe: () => () => {},
  } as unknown as YasWorkspace;
  const surface = new YasSurfaceCanvas({
    workspace,
    connectionId: "conn-1" as never,
    surfaceId: 7n,
  });
  const container = document.createElement("div");
  surface.attach(container);
  const canvas = surface.canvasElement;
  if (!canvas) throw new Error("Expected surface canvas");
  const ta = container.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Surface input"]',
  );
  if (!ta) throw new Error("Expected surface input textarea");
  // Only live views take input.
  surface.setDisplaySize(800, 600, 120);
  const requestTextInput = (state: SurfaceTextInputEvent) => {
    for (const listener of textInputListeners) listener(7n, state);
  };
  return {
    surface,
    canvas,
    ta,
    texts,
    keys,
    preedits,
    pointers,
    inputOrder,
    copyWaylandClipboardToHost,
    sendSurfaceInput: conn.sendSurfaceInput,
    requestTextInput,
    setConnected: (value: boolean) => {
      connected = value;
    },
  };
}

function inputEvent(init: InputEventInit): InputEvent {
  return new InputEvent("input", { cancelable: false, ...init });
}

describe("YasSurfaceCanvas Caps Lock", () => {
  it("forwards observed lock state without injecting corrective toggles", () => {
    const { surface, ta, keys, sendSurfaceInput } = attachTyping();
    try {
      for (const modifierCapsLock of [true, false]) {
        for (const type of ["keydown", "keydown", "keyup"]) {
          ta.dispatchEvent(
            new KeyboardEvent(type, {
              key: "CapsLock",
              code: "CapsLock",
              modifierCapsLock,
              bubbles: true,
              cancelable: true,
            }),
          );
          expect(sendSurfaceInput.mock.lastCall?.[4]).toBe(modifierCapsLock);
        }
      }
      expect(keys).toEqual([
        { keycode: 58, pressed: true },
        { keycode: 58, pressed: true },
        { keycode: 58, pressed: false },
        { keycode: 58, pressed: true },
        { keycode: 58, pressed: true },
        { keycode: 58, pressed: false },
      ]);
    } finally {
      surface.dispose();
    }
  });

  it("reports Caps Lock on the first chord after a remount with the same connection ID", () => {
    for (const modifierCapsLock of [true, false, true]) {
      const { surface, ta, keys, texts, sendSurfaceInput } = attachTyping();
      try {
        ta.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "K",
            code: "KeyK",
            ctrlKey: true,
            modifierCapsLock,
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(keys).toEqual([
          { keycode: 29, pressed: true },
          { keycode: 37, pressed: true },
        ]);
        expect(
          sendSurfaceInput.mock.calls.every(
            (call) => call[4] === modifierCapsLock,
          ),
        ).toBe(true);
        // The browser has already resolved the case, including Shift+Caps.
        ta.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "a",
            code: "KeyA",
            shiftKey: modifierCapsLock,
            modifierCapsLock,
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(texts).toEqual(["a"]);
        expect(keys.some((key) => key.keycode === 58)).toBe(false);
      } finally {
        surface.dispose();
      }
    }
  });
});

describe("YasSurfaceCanvas soft-keyboard input", () => {
  it("labels the hidden IME textarea so the keyboard toggle can find it", () => {
    const { surface, canvas, ta } = attachTyping();
    // Same container as the canvas: the UI resolves the textarea from the
    // canvas via parentElement when redirecting focus.
    expect(ta.parentElement).toBe(canvas.parentElement);
    expect(ta.tabIndex).toBe(-1);
    expect(surfaceCanvasForInput(ta)).toBe(surface);
    surface.dispose();
    expect(surfaceCanvasForInput(ta)).toBeNull();
  });

  it("maps Wayland content purpose and hints onto the keyboard target", () => {
    const { surface, ta, requestTextInput } = attachTyping();
    const events: SurfaceTextInputEvent[] = [];
    ta.addEventListener(YAS_SURFACE_TEXT_INPUT_EVENT, (event) => {
      events.push((event as CustomEvent<SurfaceTextInputEvent>).detail);
    });

    requestTextInput({
      enabled: true,
      requested: true,
      hint: 0x1 | 0x2 | 0x4,
      purpose: 6, // email
      cursorRect: null,
    });

    expect(ta.dataset.yasInputmode).toBe("email");
    expect(ta.getAttribute("inputmode")).toBe("email");
    expect(ta.spellcheck).toBe(true);
    expect(ta.getAttribute("autocorrect")).toBe("on");
    expect(ta.getAttribute("writingsuggestions")).toBe("true");
    expect(ta.getAttribute("autocapitalize")).toBe("sentences");
    expect(events).toEqual([
      {
        enabled: true,
        requested: true,
        hint: 0x7,
        purpose: 6,
        cursorRect: null,
      },
    ]);

    requestTextInput({
      enabled: false,
      requested: false,
      hint: 0,
      purpose: 0,
      cursorRect: null,
    });
    expect(ta.dataset.yasInputmode).toBeUndefined();
    expect(ta.getAttribute("inputmode")).toBeNull();
    expect(ta.spellcheck).toBe(false);
    expect(ta.getAttribute("writingsuggestions")).toBe("false");
    expect(events.at(-1)?.enabled).toBe(false);
    surface.dispose();
  });

  it("parks the IME capture textarea on the app's own caret", () => {
    const { surface, canvas, ta, requestTextInput } = attachTyping();
    // A 800x600 surface presented in a 400x300 box at (100, 50): the caret
    // has to come back halved and offset, exactly as a click there would go
    // out doubled.
    canvas.width = 800;
    canvas.height = 600;
    canvas.getBoundingClientRect = () =>
      ({ left: 100, top: 50, width: 400, height: 300 }) as DOMRect;
    document.body.appendChild(canvas.parentElement!);
    ta.focus();

    requestTextInput({
      enabled: true,
      requested: true,
      hint: 0,
      purpose: 0,
      cursorRect: { x: 200, y: 100, width: 2, height: 40 },
    });

    expect([ta.style.left, ta.style.top, ta.style.height]).toEqual([
      "200px",
      "100px",
      "20px",
    ]);

    // Without an app caret, park the capture field.
    requestTextInput({
      enabled: false,
      requested: false,
      hint: 0,
      purpose: 0,
      cursorRect: null,
    });
    expect([ta.style.left, ta.style.top]).toEqual(["0px", "0px"]);
    surface.dispose();
  });

  it("restores the IME caret on refocus without another frame or caret update", () => {
    const { surface, canvas, ta, requestTextInput } = attachTyping();
    canvas.width = 800;
    canvas.height = 600;
    canvas.getBoundingClientRect = () =>
      ({ left: 100, top: 50, width: 400, height: 300 }) as DOMRect;
    const container = canvas.parentElement!;
    document.body.appendChild(container);
    const other = document.createElement("button");
    container.appendChild(other);
    ta.focus();
    requestTextInput({
      enabled: true,
      requested: true,
      hint: 0,
      purpose: 0,
      cursorRect: { x: 200, y: 100, width: 1, height: 40 },
    });
    expect([ta.style.left, ta.style.top, ta.style.height]).toEqual([
      "200px",
      "100px",
      "20px",
    ]);

    other.focus();
    expect([ta.style.left, ta.style.top, ta.style.height]).toEqual([
      "0px",
      "0px",
      "1px",
    ]);
    ta.focus();
    expect([ta.style.left, ta.style.top, ta.style.height]).toEqual([
      "200px",
      "100px",
      "20px",
    ]);
    surface.dispose();
    container.remove();
  });

  it("keeps composed text inside the capture field without waiting for a remote caret move", () => {
    const { surface, canvas, ta, requestTextInput, preedits, texts } =
      attachTyping();
    canvas.getBoundingClientRect = () =>
      ({ left: 100, top: 50, width: 800, height: 600 }) as DOMRect;
    const container = canvas.parentElement!;
    document.body.appendChild(container);
    ta.focus();
    requestTextInput({
      enabled: true,
      requested: false,
      hint: 0,
      purpose: 0,
      cursorRect: { x: 200, y: 100, width: 1, height: 16 },
    });
    ta.dispatchEvent(new CompositionEvent("compositionstart"));
    ta.value = "にほん";
    ta.setSelectionRange(3, 3);
    // The browser has scrolled a narrow capture field to its selection.
    Object.defineProperty(ta, "scrollWidth", { configurable: true, value: 48 });
    ta.scrollLeft = 12;
    ta.scrollTop = 43;
    ta.dispatchEvent(
      inputEvent({ isComposing: true, inputType: "insertCompositionText" }),
    );

    expect(ta.wrap).toBe("off");
    expect(ta.style.width).toBe("49px");
    expect(ta.style.lineHeight).toBe("16px");
    expect([ta.scrollLeft, ta.scrollTop]).toEqual([0, 0]);
    expect(preedits.at(-1)).toEqual({ text: "にほん", cursor: 3 });
    ta.dispatchEvent(new CompositionEvent("compositionend", { data: "日本" }));
    expect(texts).toEqual(["日本"]);
    expect(ta.style.width).toBe("1px");
    surface.dispose();
    container.remove();
  });

  it("leaves an unfocused view's capture textarea in the corner", () => {
    const { surface, canvas, ta, requestTextInput } = attachTyping();
    canvas.width = 800;
    canvas.height = 600;
    canvas.getBoundingClientRect = () =>
      ({ left: 100, top: 50, width: 400, height: 300 }) as DOMRect;

    // Same state, no focus: another pane owns the keyboard, so no
    // composition can land here and there is nothing to place.
    requestTextInput({
      enabled: true,
      requested: true,
      hint: 0,
      purpose: 0,
      cursorRect: { x: 200, y: 100, width: 2, height: 40 },
    });

    expect([ta.style.left, ta.style.top]).toEqual(["0px", "0px"]);
    surface.dispose();
  });

  it("applies a one-shot toolbar modifier to a named keydown", () => {
    const { surface, ta, keys } = attachTyping();
    const changes: boolean[] = [];
    surface.onCtrlModifierChange((active) => changes.push(active));
    surface.setCtrlModifier(true);

    ta.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "c",
        code: "KeyC",
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: 46, pressed: true },
      { keycode: 46, pressed: false },
      { keycode: 29, pressed: false },
    ]);
    expect(surface.ctrlModifier).toBe(false);
    expect(changes).toEqual([true, false]);
    surface.dispose();
  });

  it("applies a one-shot toolbar modifier to keydown-less text", () => {
    const { surface, ta, keys, texts } = attachTyping();
    surface.setAltModifier(true);
    ta.value = "x";

    ta.dispatchEvent(inputEvent({ inputType: "insertText", data: "x" }));

    expect(keys).toEqual([
      { keycode: 56, pressed: true },
      { keycode: 45, pressed: true },
      { keycode: 45, pressed: false },
      { keycode: 56, pressed: false },
    ]);
    expect(texts).toEqual([]);
    expect(ta.value).toBe("");
    expect(surface.altModifier).toBe(false);
    surface.dispose();
  });

  it("forwards a keydown-less insertText commit as surface text", () => {
    const { surface, ta, texts } = attachTyping();
    ta.value = "hi";
    ta.dispatchEvent(inputEvent({ inputType: "insertText", data: "hi" }));
    expect(texts).toEqual(["hi"]);
    expect(ta.value).toBe("");
    surface.dispose();
  });

  it("maps input-event line breaks and deletes onto Enter, Backspace, and Delete", () => {
    const { surface, ta, keys } = attachTyping();
    ta.dispatchEvent(inputEvent({ inputType: "insertLineBreak" }));
    ta.dispatchEvent(inputEvent({ inputType: "insertParagraph" }));
    ta.dispatchEvent(inputEvent({ inputType: "insertText", data: "\n" }));
    ta.value = "\n";
    ta.dispatchEvent(inputEvent({}));
    ta.dispatchEvent(inputEvent({ inputType: "deleteContentBackward" }));
    ta.dispatchEvent(inputEvent({ inputType: "deleteContentForward" }));
    expect(keys).toEqual([
      { keycode: 28, pressed: true },
      { keycode: 28, pressed: false },
      { keycode: 28, pressed: true },
      { keycode: 28, pressed: false },
      { keycode: 28, pressed: true },
      { keycode: 28, pressed: false },
      { keycode: 28, pressed: true },
      { keycode: 28, pressed: false },
      { keycode: 14, pressed: true },
      { keycode: 14, pressed: false },
      { keycode: 111, pressed: true },
      { keycode: 111, pressed: false },
    ]);
    surface.dispose();
  });

  it("applies a toolbar modifier to input-event forward Delete", () => {
    const { surface, ta, keys } = attachTyping();
    surface.setCtrlModifier(true);
    ta.dispatchEvent(inputEvent({ inputType: "deleteContentForward" }));

    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: 111, pressed: true },
      { keycode: 111, pressed: false },
      { keycode: 29, pressed: false },
    ]);
    expect(surface.ctrlModifier).toBe(false);
    surface.dispose();
  });

  it("submits Android virtual Enter events without a physical code", () => {
    const { surface, ta, keys } = attachTyping();
    const down = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "",
      cancelable: true,
    });
    const up = new KeyboardEvent("keyup", {
      key: "Enter",
      code: "",
      cancelable: true,
    });

    ta.dispatchEvent(down);
    ta.dispatchEvent(up);

    expect(down.defaultPrevented).toBe(true);
    expect(keys).toEqual([
      { keycode: 28, pressed: true },
      { keycode: 28, pressed: false },
    ]);
    surface.dispose();
  });

  it("applies a toolbar modifier to Android virtual Enter", () => {
    const { surface, ta, keys } = attachTyping();
    surface.setCtrlModifier(true);

    ta.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "",
        cancelable: true,
      }),
    );

    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: 28, pressed: true },
      { keycode: 28, pressed: false },
      { keycode: 29, pressed: false },
    ]);
    expect(surface.ctrlModifier).toBe(false);
    surface.dispose();
  });

  it.each(["Enter", "NumpadEnter", "", "Unidentified"])(
    "preserves Ctrl+Enter and releases stale Ctrl with code %j",
    (code) => {
      const { surface, ta, keys, texts } = attachTyping();
      try {
        // Ctrl was pressed before this surface received focus. No separate
        // modifier event arrives, including when the browser omits the code.
        for (const ctrlKey of [true, false]) {
          for (const type of ["keydown", "keyup"]) {
            const event = new KeyboardEvent(type, {
              key: "Enter",
              code,
              ctrlKey,
              cancelable: true,
            });
            ta.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(true);
          }
        }
        expect(keys).toEqual([
          { keycode: 29, pressed: true },
          { keycode: 28, pressed: true },
          { keycode: 28, pressed: false },
          { keycode: 29, pressed: false },
          { keycode: 28, pressed: true },
          { keycode: 28, pressed: false },
        ]);
        expect(texts).toEqual([]);
      } finally {
        surface.dispose();
      }
    },
  );

  it("applies a toolbar modifier to input-event Enter", () => {
    const { surface, ta, keys } = attachTyping();
    surface.setCtrlModifier(true);

    ta.dispatchEvent(inputEvent({ inputType: "insertText", data: "\n" }));

    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: 28, pressed: true },
      { keycode: 28, pressed: false },
      { keycode: 29, pressed: false },
    ]);
    expect(surface.ctrlModifier).toBe(false);
    surface.dispose();
  });

  it("does not let the textarea newline fallback override typed text or delete", () => {
    const { surface, ta, texts, keys } = attachTyping();
    const multiline = "line one\nline two";
    ta.value = multiline;
    ta.dispatchEvent(inputEvent({ inputType: "insertText", data: multiline }));

    ta.value = "still has\na newline";
    ta.dispatchEvent(inputEvent({ inputType: "deleteContentBackward" }));

    expect(texts).toEqual([multiline]);
    expect(keys).toEqual([
      { keycode: 14, pressed: true },
      { keycode: 14, pressed: false },
    ]);
    surface.dispose();
  });

  it("keeps ignoring composition, paste, and composition-commit inputs", () => {
    const { surface, ta, texts, keys } = attachTyping();
    // Mid-composition text is a preedit, not a commit — the commit belongs
    // to compositionend; the trailing insertCompositionText some browsers
    // fire after it was already sent there; pastes go through the clipboard
    // path.
    ta.dispatchEvent(
      inputEvent({ inputType: "insertText", data: "あ", isComposing: true }),
    );
    ta.dispatchEvent(
      inputEvent({ inputType: "insertCompositionText", data: "あ" }),
    );
    ta.dispatchEvent(inputEvent({ inputType: "insertFromPaste", data: "x" }));
    expect(texts).toEqual([]);
    expect(keys).toEqual([]);
    surface.dispose();
  });

  it("does not cancel a soft-keyboard keydown it cannot map", () => {
    const { surface, ta } = attachTyping();
    // keyCode-229 stand-in: no key name, no code.  preventDefault here
    // would cancel the input event that carries the actual text.
    const synthetic = new KeyboardEvent("keydown", {
      key: "Unidentified",
      code: "",
      cancelable: true,
    });
    ta.dispatchEvent(synthetic);
    expect(synthetic.defaultPrevented).toBe(false);
    // A key the evdev path can map keeps being claimed.
    const arrow = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      code: "ArrowDown",
      cancelable: true,
    });
    ta.dispatchEvent(arrow);
    expect(arrow.defaultPrevented).toBe(true);
    surface.dispose();
  });
});

describe.each(["Android", "iPadOS"])(
  "YasSurfaceCanvas %s corrections",
  (platform) => {
    beforeEach(() => {
      vi.stubGlobal("navigator", {
        userAgent:
          platform === "iPadOS"
            ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1"
            : "Mozilla/5.0 (Linux; Android 14) Chrome/128.0 Mobile",
        platform: platform === "iPadOS" ? "MacIntel" : "Linux armv8l",
        maxTouchPoints: platform === "iPadOS" ? 5 : 1,
        clipboard: navigator.clipboard,
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    function attachMobile() {
      const view = attachTyping();
      const padding = view.ta.value;
      const conn = (view.surface as any)._workspace.getConnection("conn-1");
      let committed = "";
      let pending = "";
      vi.spyOn(conn, "sendSurfaceText").mockImplementation((_id, text) => {
        committed += text;
        pending = "";
      });
      vi.spyOn(conn, "sendSurfacePreedit").mockImplementation((_id, text) => {
        pending = text as string;
      });
      view.sendSurfaceInput.mockImplementation((_id, keycode, pressed) => {
        if (keycode === 14 && pressed) {
          expect(pending).toBe("");
          committed = Array.from(
            new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
              committed,
            ),
            (s) => s.segment,
          )
            .slice(0, -1)
            .join("");
        }
      });
      const edit = (
        value: string,
        inputType = "insertText",
        composing = false,
      ) => {
        view.ta.value = padding + value;
        view.ta.setSelectionRange(view.ta.value.length, view.ta.value.length);
        view.ta.dispatchEvent(
          inputEvent({ inputType, isComposing: composing, data: value }),
        );
      };
      const compose = (value: string, data = value) => {
        view.ta.dispatchEvent(new CompositionEvent("compositionstart"));
        edit(value, "insertCompositionText", true);
        view.ta.dispatchEvent(new CompositionEvent("compositionend", { data }));
      };
      return {
        ...view,
        padding,
        edit,
        compose,
        output: () => committed,
        visible: () => committed + pending,
      };
    }

    it("replaces a committed Gboard word when it is reopened as a composition", () => {
      const { surface, ta, padding, compose, edit, output, visible } =
        attachMobile();
      compose("thris");
      expect(ta.value).toBe(padding + "thris");
      expect(output()).toBe("thris");

      ta.setSelectionRange(padding.length, padding.length + 5);
      ta.dispatchEvent(
        new CompositionEvent("compositionstart", { data: "thris" }),
      );
      edit("this", "insertCompositionText", true);
      expect(visible()).toBe("this");
      ta.dispatchEvent(
        new CompositionEvent("compositionend", { data: "this" }),
      );
      // A trailing input describes the same DOM mutation, not another commit.
      edit("this", "insertText");
      edit("this ");
      compose("this works", "works");
      expect(output()).toBe("this works");
      surface.dispose();
    });

    it("forwards a word replacement and multi-character deletion exactly once", () => {
      const { surface, edit, output } = attachMobile();
      edit("autocorrcts");
      edit("autocorrects", "insertReplacementText");
      expect(output()).toBe("autocorrects");
      edit("auto", "deleteContentBackward");
      expect(output()).toBe("auto");
      surface.dispose();
    });

    it("does not confuse two identical words with a duplicate commit", () => {
      const { surface, compose, edit, output } = attachMobile();
      compose("this");
      edit("this ");
      compose("this this", "this");
      expect(output()).toBe("this this");
      surface.dispose();
    });

    it("replaces complete graphemes without deleting the preceding text", () => {
      const { surface, edit, output } = attachMobile();
      edit("ok 👩🏽‍💻e\u0301");
      edit("ok é", "insertReplacementText");
      expect(output()).toBe("ok é");
      surface.dispose();
    });

    it("withdraws a cancelled composition without replaying committed text", () => {
      const { surface, ta, edit, output, visible } = attachMobile();
      edit("hello ");
      ta.dispatchEvent(new CompositionEvent("compositionstart"));
      edit("hello にほん", "insertCompositionText", true);
      expect(visible()).toBe("hello にほん");
      edit("hello ", "insertCompositionText", true);
      ta.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
      expect(output()).toBe("hello ");
      expect(visible()).toBe("hello ");
      surface.dispose();
    });

    it.each(["blur", "keydown", "field"])(
      "forgets correction context after %s",
      (boundary) => {
        const { surface, ta, padding, edit, output, requestTextInput } =
          attachMobile();
        edit("old");
        if (boundary === "blur") ta.dispatchEvent(new FocusEvent("blur"));
        else if (boundary === "keydown")
          ta.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "ArrowLeft",
              code: "ArrowLeft",
              cancelable: true,
            }),
          );
        else
          requestTextInput({
            enabled: true,
            requested: true,
            hint: 3,
            purpose: 0,
            cursorRect: null,
          });
        expect(ta.value).toBe(padding);
        edit("new");
        expect(output()).toBe("oldnew");
        surface.dispose();
      },
    );

    it("bounds the mirror without truncating text in the remote app", () => {
      const { surface, ta, padding, edit, output } = attachMobile();
      const text = "word ".repeat(100);
      edit(text);
      expect(ta.value.length - padding.length).toBeLessThanOrEqual(256);
      edit(ta.value.slice(padding.length) + "next");
      expect(output()).toBe(text + "next");
      surface.dispose();
    });
  },
);

describe("YasSurfaceCanvas iOS keyboard input", () => {
  const NBSP = String.fromCharCode(0xa0);

  beforeEach(() => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      platform: "MacIntel",
      maxTouchPoints: 5,
      clipboard: navigator.clipboard,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([true, false])(
    "refreshes keyboard traits when Wayland hints arrive after focus (requested=%s)",
    (requested) => {
      const { surface, canvas, ta, requestTextInput } = attachTyping();
      const container = canvas.parentElement!;
      const terminal = document.createElement("textarea");
      terminal.setAttribute("autocorrect", "off");
      document.body.append(terminal, container);
      const conn = (surface as any)._workspace.getConnection("conn-1");
      const remoteFocus = vi.spyOn(conn, "sendSurfaceFocus");
      const keyboardTraits: (string | null)[] = [];
      const focusSources: (EventTarget | null)[] = [];
      ta.addEventListener("focus", (event) => {
        keyboardTraits.push(ta.getAttribute("autocorrect"));
        focusSources.push(event.relatedTarget);
      });
      try {
        // The keyboard is already open in the terminal when the user selects
        // the Wayland pane. Its remote field has not published its hints yet.
        terminal.focus();
        ta.inputMode = "text";
        canvas.focus();
        expect(document.activeElement).toBe(ta);
        expect(keyboardTraits).toEqual(["off"]);

        requestTextInput({
          enabled: true,
          requested,
          hint: 0x7,
          purpose: 0,
          cursorRect: null,
        });
        expect(keyboardTraits).toEqual(["off", "on"]);
        // WebKit coalesces blur()/focus() on the same textarea while its
        // keyboard is visible. A different editable must own focus between.
        expect(focusSources.at(-1)).toBeInstanceOf(HTMLTextAreaElement);
        expect(focusSources.at(-1)).not.toBe(terminal);
        expect((focusSources.at(-1) as HTMLElement).isConnected).toBe(false);
        expect(document.activeElement).toBe(ta);
        // Refreshing the browser's input session must not re-enable the
        // remote field or trigger a focus/enable feedback loop.
        expect(remoteFocus).toHaveBeenCalledTimes(1);

        requestTextInput({
          enabled: true,
          requested: false,
          hint: 0x7,
          purpose: 0,
          cursorRect: { x: 20, y: 40, width: 1, height: 20 },
        });
        expect(keyboardTraits).toEqual(["off", "on"]);
      } finally {
        surface.dispose();
        container.remove();
        terminal.remove();
      }
    },
  );

  it("defers input-trait refresh until composition ends and preserves input state", () => {
    const { surface, canvas, ta, requestTextInput, texts, keys } =
      attachTyping();
    const container = canvas.parentElement!;
    document.body.append(container);
    const focus = vi.fn();
    ta.addEventListener("focus", focus);
    try {
      ta.focus();
      const padding = ta.value;
      ta.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Shift",
          code: "ShiftLeft",
          shiftKey: true,
        }),
      );
      ta.dispatchEvent(new CompositionEvent("compositionstart"));
      ta.value = padding + "teh";
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.dispatchEvent(
        inputEvent({
          inputType: "insertCompositionText",
          isComposing: true,
        }),
      );
      requestTextInput({
        enabled: true,
        requested: false,
        hint: 0x7,
        purpose: 0,
        cursorRect: null,
      });
      expect(focus).toHaveBeenCalledTimes(1);
      expect(texts).toEqual([]);
      ta.dispatchEvent(new CompositionEvent("compositionend", { data: "teh" }));
      expect(focus).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(ta);
      expect(ta.value).toBe(padding + "teh");
      expect(ta.selectionStart).toBe(ta.value.length);
      expect(keys).toEqual([{ keycode: 42, pressed: true }]);
      ta.dispatchEvent(inputEvent({ inputType: "insertText", data: "teh" }));
      expect(texts).toEqual(["teh"]);
      ta.value = padding + "the";
      ta.dispatchEvent(
        inputEvent({ inputType: "insertReplacementText", data: "the" }),
      );
      expect(texts).toEqual(["teh", "he"]);
    } finally {
      surface.dispose();
      container.remove();
    }
  });

  it.each(["another input is focused", "the keyboard is suppressed"])(
    "does not refocus for input hints when %s",
    (reason) => {
      const { surface, canvas, ta, requestTextInput } = attachTyping();
      const container = canvas.parentElement!;
      const other = document.createElement("input");
      document.body.append(container, other);
      try {
        ta.focus();
        if (reason === "another input is focused") other.focus();
        else ta.inputMode = "none";
        const active = document.activeElement;
        const focus = vi.spyOn(ta, "focus");
        requestTextInput({
          enabled: true,
          requested: true,
          hint: 0x7,
          purpose: 0,
          cursorRect: null,
        });
        expect(focus).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(active);
        expect(ta.getAttribute("autocorrect")).toBe("on");
      } finally {
        surface.dispose();
        container.remove();
        other.remove();
      }
    },
  );

  for (const [key, keycode] of [
    ["Backspace", 14],
    ["Delete", 111],
  ] as const) {
    for (const code of [key, "", "Unidentified"]) {
      it.each(key === "Backspace" ? ["canvas"] : ["canvas", "textarea"])(
        `forwards hardware ${key} with code=${JSON.stringify(code)} on %s`,
        (target) => {
          const { surface, ta, canvas, keys, texts } = attachTyping();
          try {
            const input = target === "canvas" ? canvas : ta;
            for (const type of ["keydown", "keydown", "keyup"]) {
              const event = new KeyboardEvent(type, {
                key,
                code,
                repeat: keys.length === 1,
                cancelable: true,
              });
              input.dispatchEvent(event);
              expect(event.defaultPrevented).toBe(true);
            }
            // Keep hardware press/repeat/release semantics, not a text commit
            // or an atomic soft-key tap. Do not emit orphaned releases.
            input.dispatchEvent(new KeyboardEvent("keyup", { key, code }));
            expect(keys).toEqual([
              { keycode, pressed: true },
              { keycode, pressed: true },
              { keycode, pressed: false },
            ]);
            expect(texts).toEqual([]);
          } finally {
            surface.dispose();
          }
        },
      );
    }
  }

  it("preserves hardware modifiers on Delete with an unidentified code", () => {
    const { surface, ta, keys } = attachTyping();
    try {
      for (const type of ["keydown", "keyup"]) {
        ta.dispatchEvent(
          new KeyboardEvent(type, {
            key: "Delete",
            code: "Unidentified",
            ctrlKey: true,
            shiftKey: true,
            cancelable: true,
          }),
        );
      }
      ta.dispatchEvent(new KeyboardEvent("keyup", { code: "ShiftLeft" }));
      ta.dispatchEvent(new KeyboardEvent("keyup", { code: "ControlLeft" }));
      expect(keys).toEqual([
        { keycode: 42, pressed: true },
        { keycode: 29, pressed: true },
        { keycode: 111, pressed: true },
        { keycode: 111, pressed: false },
        { keycode: 42, pressed: false },
        { keycode: 29, pressed: false },
      ]);
    } finally {
      surface.dispose();
    }
  });

  it("applies a toolbar modifier to Delete with an unidentified code", () => {
    const { surface, ta, keys } = attachTyping();
    try {
      surface.setAltModifier(true);
      for (const type of ["keydown", "keyup"]) {
        ta.dispatchEvent(
          new KeyboardEvent(type, {
            key: "Delete",
            code: "Unidentified",
            cancelable: true,
          }),
        );
      }
      expect(keys).toEqual([
        { keycode: 56, pressed: true },
        { keycode: 111, pressed: true },
        { keycode: 111, pressed: false },
        { keycode: 56, pressed: false },
      ]);
      expect(surface.altModifier).toBe(false);
    } finally {
      surface.dispose();
    }
  });

  it("releases hardware Delete on blur when its code was unidentified", () => {
    const { surface, ta, keys } = attachTyping();
    try {
      ta.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Delete",
          code: "Unidentified",
          cancelable: true,
        }),
      );
      ta.dispatchEvent(new FocusEvent("blur"));
      expect(keys).toEqual([
        { keycode: 111, pressed: true },
        { keycode: 111, pressed: false },
      ]);
    } finally {
      surface.dispose();
    }
  });

  it("keeps a recognized physical deletion code authoritative", () => {
    const { surface, ta, keys } = attachTyping();
    try {
      for (const type of ["keydown", "keyup"]) {
        ta.dispatchEvent(
          new KeyboardEvent(type, {
            key: "Delete",
            code: "Backspace",
            cancelable: true,
          }),
        );
      }
      expect(keys).toEqual([
        { keycode: 14, pressed: true },
        { keycode: 14, pressed: false },
      ]);
    } finally {
      surface.dispose();
    }
  });

  it.each(["composition", "shortcut"])(
    "does not forward a code-less Delete owned by %s",
    (owner) => {
      const { surface, ta, keys } = attachTyping();
      try {
        const event = new KeyboardEvent("keydown", {
          key: "Delete",
          code: "Unidentified",
          isComposing: owner === "composition",
          cancelable: true,
        });
        if (owner === "shortcut") event.preventDefault();
        ta.dispatchEvent(event);
        expect(keys).toEqual([]);
        expect(event.defaultPrevented).toBe(owner === "shortcut");
      } finally {
        surface.dispose();
      }
    },
  );

  it("keeps the capture textarea seeded with deletable filler", () => {
    const { surface, ta } = attachTyping();
    expect(ta.value.length).toBeGreaterThan(0);
    expect(ta.value).toBe(NBSP.repeat(ta.value.length));
    surface.dispose();
  });

  it("forwards every deleteContentBackward in a held Backspace burst", () => {
    const { surface, ta, keys } = attachTyping();
    const seeded = ta.value.length;

    for (let i = 1; i <= 3; i++) {
      ta.value = NBSP.repeat(seeded - i);
      ta.dispatchEvent(inputEvent({ inputType: "deleteContentBackward" }));
    }

    expect(keys).toEqual([
      { keycode: 14, pressed: true },
      { keycode: 14, pressed: false },
      { keycode: 14, pressed: true },
      { keycode: 14, pressed: false },
      { keycode: 14, pressed: true },
      { keycode: 14, pressed: false },
    ]);
    // Do not clear or replace the field while WebKit's repeat is active.
    expect(ta.value).toBe(NBSP.repeat(seeded - 3));
    surface.dispose();
  });

  it("does not refill the capture field across the old repeat boundary", () => {
    const { surface, ta, keys } = attachTyping();
    const seeded = ta.value.length;
    const repeats = 256;

    expect(seeded).toBeGreaterThan(repeats + 4);
    for (let i = 1; i <= repeats; i++) {
      ta.value = NBSP.repeat(seeded - i);
      ta.dispatchEvent(inputEvent({ inputType: "deleteContentBackward" }));
    }

    expect(keys).toHaveLength(repeats * 2);
    expect(ta.value).toBe(NBSP.repeat(seeded - repeats));
    surface.dispose();
  });

  it("never exposes the filler as typed text or an IME preedit", () => {
    const { surface, ta, texts, preedits } = attachTyping();
    const seeded = ta.value;

    ta.value = seeded + "a";
    ta.dispatchEvent(inputEvent({ inputType: "insertText", data: "a" }));
    expect(texts).toEqual(["a"]);
    expect(ta.value).toBe(seeded + "a");

    ta.value = seeded + "aあ";
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.dispatchEvent(
      inputEvent({ inputType: "insertCompositionText", isComposing: true }),
    );
    expect(preedits).toEqual([{ text: "あ", cursor: 1 }]);
    surface.dispose();
  });

  it("retains typed context and forwards an accepted QuickType suggestion once", () => {
    const { surface, ta, texts, keys } = attachTyping();
    const padding = ta.value;
    for (const char of ["h", "e"]) {
      const down = new KeyboardEvent("keydown", {
        key: char,
        code: `Key${char.toUpperCase()}`,
        cancelable: true,
      });
      ta.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(false);
      ta.value += char;
      ta.dispatchEvent(inputEvent({ inputType: "insertText", data: char }));
      ta.dispatchEvent(
        new KeyboardEvent("keyup", {
          key: char,
          code: `Key${char.toUpperCase()}`,
        }),
      );
    }
    expect(ta.value).toBe(padding + "he");
    ta.value = padding + "hello ";
    ta.dispatchEvent(
      inputEvent({ inputType: "insertReplacementText", data: "hello " }),
    );
    ta.dispatchEvent(inputEvent({ inputType: "insertText", data: "hello " }));
    expect(texts).toEqual(["h", "e", "llo "]);
    expect(keys).toEqual([]);
    surface.dispose();
  });

  it.each(["Backspace", "", "Unidentified"])(
    "lets held Backspace with code=%j edit natively across the repeat delay",
    (code) => {
      vi.useFakeTimers();
      const { surface, ta, keys } = attachTyping();
      try {
        const padding = ta.value;
        ta.value += "abc";
        ta.dispatchEvent(inputEvent({ inputType: "insertText", data: "abc" }));
        for (let i = 0; i < 6; i++) {
          const before = ta.value;
          const down = new KeyboardEvent("keydown", {
            key: "Backspace",
            code,
            repeat: i > 0,
            cancelable: true,
          });
          ta.dispatchEvent(down);
          expect(down.defaultPrevented).toBe(false);
          expect(ta.value).toBe(before);
          ta.value = before.slice(0, -1);
          ta.dispatchEvent(inputEvent({ inputType: "deleteContentBackward" }));
          // First repeat starts after a long-press delay. Refilling after
          // 400ms used to change the field before that repeat could start.
          vi.advanceTimersByTime(i === 0 ? 800 : 100);
          expect(ta.value).toBe(before.slice(0, -1));
        }
        ta.dispatchEvent(
          new KeyboardEvent("keyup", { key: "Backspace", code }),
        );
        expect(keys).toEqual(
          Array.from({ length: 6 }, () => [
            { keycode: 14, pressed: true },
            { keycode: 14, pressed: false },
          ]).flat(),
        );
        expect(ta.value).toBe(padding.slice(0, -3));
        vi.advanceTimersByTime(1500);
        expect(ta.value).toBe(padding);
      } finally {
        surface.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("does not erase new text when the deletion refill timer expires", () => {
    vi.useFakeTimers();
    const { surface, ta, texts } = attachTyping();
    try {
      const padding = ta.value;
      ta.value = padding.slice(0, -1);
      ta.dispatchEvent(inputEvent({ inputType: "deleteContentBackward" }));
      ta.value += "hello";
      ta.dispatchEvent(inputEvent({ inputType: "insertText", data: "hello" }));
      vi.advanceTimersByTime(1500);
      expect(ta.value).toBe(padding + "hello");
      expect(texts).toEqual(["hello"]);
    } finally {
      surface.dispose();
      vi.useRealTimers();
    }
  });
});

describe("YasSurfaceCanvas focus after connection replacement", () => {
  const cleanup: (() => void)[] = [];

  beforeEach(() => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });
  afterEach(() => {
    for (const stop of cleanup.splice(0)) stop();
    vi.restoreAllMocks();
  });

  function connection(ready = true) {
    let info = ready ? { width: 800, height: 600 } : undefined;
    const changes = new Set<() => void>();
    const conn = {
      surfaceStore: {
        getSurface: () => info,
        getCanvas: () => null,
        getCursor: () => "default",
        canDecodeVideo: false,
        generation: 0,
        onChange: (listener: () => void) => {
          changes.add(listener);
          return () => changes.delete(listener);
        },
        onCursor: () => () => {},
        onFrame: () => () => {},
      },
      allocSurfaceViewId: () => "view",
      offerSurfaceViewSize: () => true,
      withdrawSurfaceViewSize: () => {},
      sendSurfaceFocus: vi.fn(),
      sendSurfacePointer: vi.fn(),
    };
    return {
      conn,
      publish(ready = true) {
        info = ready ? { width: 800, height: 600 } : undefined;
        for (const change of changes) change();
      },
    };
  }

  function mount(initial = connection()) {
    let current: typeof initial.conn | null = initial.conn;
    const listeners = new Set<() => void>();
    const workspace = {
      getConnection: () => current,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as YasWorkspace;
    const container = document.createElement("div");
    document.body.append(container);
    const surface = new YasSurfaceCanvas({
      workspace,
      connectionId: "local",
      surfaceId: 7n,
      resizable: true,
    });
    surface.attach(container);
    const input = container.querySelector("textarea")!;
    cleanup.push(() => {
      surface.dispose();
      container.remove();
    });
    return {
      ...initial,
      surface,
      input,
      replace(next: typeof current) {
        current = next;
        for (const listener of listeners) listener();
      },
    };
  }

  it("limits clipboard sync to the visible focused surface's live connection", () => {
    const { surface, input, conn, replace } = mount();
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    input.focus();
    expect(YasSurfaceCanvas.focusedConnection()).toBeNull();
    surface.setDisplaySize(800, 600, 120);
    expect(YasSurfaceCanvas.focusedConnection()).toBe(conn);
    focused.mockReturnValue(false);
    expect(YasSurfaceCanvas.focusedConnection()).toBeNull();
    focused.mockReturnValue(true);
    const next = connection();
    replace(next.conn);
    expect(YasSurfaceCanvas.focusedConnection()).toBe(next.conn);
    input.blur();
    expect(YasSurfaceCanvas.focusedConnection()).toBeNull();
  });

  it("claims remote focus when metadata arrives after browser focus", () => {
    const { surface, input, conn, publish } = mount(connection(false));
    surface.setDisplaySize(800, 600, 120);
    input.focus();
    expect(conn.sendSurfaceFocus).not.toHaveBeenCalled();
    publish();
    expect(conn.sendSurfaceFocus).toHaveBeenCalledExactlyOnceWith(7n);
    publish();
    expect(conn.sendSurfaceFocus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(input);
  });

  it("recovers focus that arrived before the resize driver measured the pane", () => {
    const { surface, input, conn } = mount();
    surface.canvasElement!.focus();
    expect(conn.sendSurfaceFocus).not.toHaveBeenCalled();
    surface.setDisplaySize(800, 600, 120);
    expect(conn.sendSurfaceFocus).toHaveBeenCalledExactlyOnceWith(7n);
    expect(document.activeElement).toBe(input);
  });

  it("reasserts focus on a replacement connection without another DOM focus event", () => {
    const { surface, input, conn, replace } = mount();
    surface.setDisplaySize(800, 600, 120);
    input.focus();
    const focus = vi.spyOn(input, "focus");
    const next = connection();
    replace(null);
    replace(next.conn);
    expect(conn.sendSurfaceFocus).toHaveBeenCalledOnce();
    expect(next.conn.sendSurfaceFocus).toHaveBeenCalledExactlyOnceWith(7n);
    expect(document.activeElement).toBe(input);
    expect(focus).not.toHaveBeenCalled();
    next.publish();
    expect(next.conn.sendSurfaceFocus).toHaveBeenCalledOnce();
  });

  it("restores focus once per reconnect generation", () => {
    const { surface, input, conn, publish } = mount();
    surface.setDisplaySize(800, 600, 120);
    input.focus();
    conn.surfaceStore.generation++;
    publish(false);
    publish();
    publish();
    expect(conn.sendSurfaceFocus).toHaveBeenCalledTimes(2);
  });

  it("leaves intervening chrome focus alone when metadata arrives", () => {
    const { surface, input, conn, publish } = mount(connection(false));
    surface.setDisplaySize(800, 600, 120);
    input.focus();
    const search = document.createElement("input");
    document.body.append(search);
    cleanup.push(() => search.remove());
    search.focus();
    publish();
    expect(conn.sendSurfaceFocus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(search);
  });

  it("does not reassert settled click focus on unrelated metadata updates", () => {
    const { surface, conn, publish } = mount();
    surface.setDisplaySize(800, 600, 120);
    const canvas = surface.canvasElement!;
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 800, height: 600 }) as DOMRect;
    canvas.dispatchEvent(
      new MouseEvent("mousedown", { clientX: 20, clientY: 20 }),
    );
    expect(conn.sendSurfaceFocus).toHaveBeenCalledOnce();
    publish();
    expect(conn.sendSurfaceFocus).toHaveBeenCalledOnce();
  });

  it.each(["hidden", "unfocused"])(
    "does not restore remote focus while the page is %s",
    (state) => {
      const { surface, input, conn, publish } = mount(connection(false));
      surface.setDisplaySize(800, 600, 120);
      input.focus();
      if (state === "hidden")
        vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      else vi.spyOn(document, "hasFocus").mockReturnValue(false);
      publish();
      expect(conn.sendSurfaceFocus).not.toHaveBeenCalled();
    },
  );
});

describe("YasSurfaceCanvas IME focus", () => {
  /** Focus only moves for real on an element in the document. */
  function attachLive() {
    const live = attachTyping();
    const container = live.canvas.parentElement;
    if (!container) throw new Error("Expected surface container");
    document.body.appendChild(container);
    return { ...live, container };
  }

  it("hands focus from the canvas to the textarea", () => {
    // A canvas is not editable, so no browser will start a composition
    // while focus rests on it — an input method needs the textarea, and
    // focus reaches the canvas from outside this component (a pane taking
    // focus, Tab) as well as from its own pointer handler.
    const { surface, canvas, ta, container } = attachLive();

    canvas.focus();

    expect(document.activeElement).toBe(ta);
    surface.dispose();
    container.remove();
  });

  it("reports the composition in progress, with the caret in it", () => {
    // The capture textarea is 1px and transparent, so the app drawing this
    // is the only way the user sees what they have typed so far.  Read from
    // the `input` event, where the value and caret are the ones on screen —
    // compositionupdate runs before the DOM is updated and reports the
    // previous caret, which pinned every composition's cursor to 0.
    const { surface, ta, preedits, container } = attachLive();
    ta.focus();

    ta.value = "にほn";
    ta.setSelectionRange(3, 3);
    ta.dispatchEvent(
      inputEvent({
        inputType: "insertCompositionText",
        data: "にほn",
        isComposing: true,
      }),
    );

    expect(preedits).toEqual([{ text: "にほn", cursor: 3 }]);
    surface.dispose();
    container.remove();
  });

  it("withdraws the preedit when a composition is cancelled", () => {
    // Nothing is committed, so nothing else will take back what the app is
    // still drawing.
    const { surface, ta, preedits, texts, container } = attachLive();
    ta.focus();
    ta.value = "に";
    ta.dispatchEvent(
      inputEvent({
        inputType: "insertCompositionText",
        data: "に",
        isComposing: true,
      }),
    );
    preedits.length = 0;

    ta.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));

    expect(preedits).toEqual([{ text: "", cursor: 0 }]);
    expect(texts).toEqual([]);
    surface.dispose();
    container.remove();
  });

  it("keeps focus on the textarea across a composition", () => {
    // Returning focus to the canvas after each commit would end the *next*
    // composition before it began, which is every character after the first.
    const { surface, ta, texts, container } = attachLive();
    ta.focus();

    ta.dispatchEvent(
      new CompositionEvent("compositionend", { data: "日本語" }),
    );

    expect(texts).toEqual(["日本語"]);
    expect(document.activeElement).toBe(ta);
    surface.dispose();
    container.remove();
  });
});

describe("YasSurfaceCanvas Command chords", () => {
  const key = (
    type: "keydown" | "keyup",
    init: KeyboardEventInit,
  ): KeyboardEvent =>
    new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });

  it("maps macOS Cmd+C to Ctrl+C and starts a host clipboard export", () => {
    const { surface, canvas, keys, copyWaylandClipboardToHost } =
      attachTyping();
    (surface as unknown as { macOptionChars: boolean }).macOptionChars = true;

    canvas.dispatchEvent(
      key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "c", code: "KeyC", metaKey: true }),
    );
    canvas.dispatchEvent(
      key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false }),
    );

    expect(copyWaylandClipboardToHost).toHaveBeenCalledOnce();
    expect(keys).toEqual([
      { keycode: 125, pressed: true },
      { keycode: 125, pressed: false },
      { keycode: 29, pressed: true },
      { keycode: 46, pressed: true },
      { keycode: 46, pressed: false },
      { keycode: 29, pressed: false },
    ]);
    surface.dispose();
  });

  it("releases a macOS Cmd+A with its press when the browser eats keyup", () => {
    const { surface, canvas, keys } = attachTyping();
    (surface as unknown as { macOptionChars: boolean }).macOptionChars = true;

    canvas.dispatchEvent(
      key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "a", code: "KeyA", metaKey: true }),
    );
    // Chrome/Safari may omit the A key-up for a macOS menu command.  Cmd's
    // release must not leave A held remotely.
    canvas.dispatchEvent(
      key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false }),
    );
    // If a browser does deliver A's key-up late, it remains inert.
    canvas.dispatchEvent(
      key("keyup", { key: "a", code: "KeyA", metaKey: false }),
    );

    expect(keys).toEqual([
      { keycode: 125, pressed: true },
      { keycode: 30, pressed: true },
      { keycode: 30, pressed: false },
      { keycode: 125, pressed: false },
    ]);
    surface.dispose();
  });

  it("keeps Linux Meta+A held until its real keyup", () => {
    const { surface, canvas, keys } = attachTyping();
    (surface as unknown as { macOptionChars: boolean }).macOptionChars = false;

    canvas.dispatchEvent(
      key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "a", code: "KeyA", metaKey: true }),
    );
    expect(keys).toEqual([
      { keycode: 125, pressed: true },
      { keycode: 30, pressed: true },
    ]);

    canvas.dispatchEvent(
      key("keyup", { key: "a", code: "KeyA", metaKey: true }),
    );
    canvas.dispatchEvent(
      key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false }),
    );
    expect(keys).toEqual([
      { keycode: 125, pressed: true },
      { keycode: 30, pressed: true },
      { keycode: 30, pressed: false },
      { keycode: 125, pressed: false },
    ]);
    surface.dispose();
  });
});

describe("YasSurfaceCanvas key-state recovery", () => {
  const key = (
    type: "keydown" | "keyup",
    init: KeyboardEventInit,
  ): KeyboardEvent =>
    new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });

  it.each(["canvas", "textarea"])(
    "forwards Shift+Space as a chord from the %s",
    (target) => {
      const { surface, canvas, ta, keys, texts } = attachTyping();
      const input = target === "canvas" ? canvas : ta;
      try {
        // The first event may arrive with Shift already held. Sending Space
        // as text would make the compositor clear Shift while typing it.
        const down = key("keydown", {
          key: " ",
          code: "Space",
          shiftKey: true,
        });
        input.dispatchEvent(down);
        expect(down.defaultPrevented).toBe(true);
        expect(texts).toEqual([]);
        expect(keys).toEqual([
          { keycode: 42, pressed: true },
          { keycode: 57, pressed: true },
        ]);

        input.dispatchEvent(
          key("keyup", { key: " ", code: "Space", shiftKey: true }),
        );
        input.dispatchEvent(key("keyup", { key: "Shift", code: "ShiftRight" }));
        expect(keys).toEqual([
          { keycode: 42, pressed: true },
          { keycode: 57, pressed: true },
          { keycode: 57, pressed: false },
          { keycode: 42, pressed: false },
        ]);

        // Plain Space still uses the resolved text path, with no orphan up.
        input.dispatchEvent(key("keydown", { key: " ", code: "Space" }));
        input.dispatchEvent(key("keyup", { key: " ", code: "Space" }));
        expect(texts).toEqual([" "]);
        expect(keys).toHaveLength(4);
      } finally {
        surface.dispose();
      }
    },
  );

  it("replays Shift for Shift+Tab when its keydown happened outside the surface", () => {
    // Windows Chromium/Brave may aim the Tab at a view which did not receive
    // the preceding Shift keydown. The modifier flag on Tab is authoritative.
    const { surface, canvas, keys } = attachTyping();

    canvas.dispatchEvent(
      key("keydown", { key: "Tab", code: "Tab", shiftKey: true }),
    );
    canvas.dispatchEvent(
      key("keyup", { key: "Tab", code: "Tab", shiftKey: true }),
    );
    canvas.dispatchEvent(
      key("keyup", { key: "Shift", code: "ShiftRight", shiftKey: false }),
    );

    expect(keys).toEqual([
      { keycode: 42, pressed: true },
      { keycode: 15, pressed: true },
      { keycode: 15, pressed: false },
      { keycode: 42, pressed: false },
    ]);
    surface.dispose();
  });

  it("releases held chord keys when the browser window loses focus", () => {
    const { surface, canvas, keys } = attachTyping();

    canvas.dispatchEvent(
      key("keydown", { key: "Shift", code: "ShiftLeft", shiftKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "ArrowLeft", code: "ArrowLeft", shiftKey: true }),
    );
    window.dispatchEvent(new Event("blur"));

    // Late physical releases after returning to the tab are orphaned and
    // must not send a second release into the fresh remote state.
    canvas.dispatchEvent(key("keyup", { key: "ArrowLeft", code: "ArrowLeft" }));
    canvas.dispatchEvent(key("keyup", { key: "Shift", code: "ShiftLeft" }));

    expect(keys).toEqual([
      { keycode: 42, pressed: true },
      { keycode: 105, pressed: true },
      { keycode: 105, pressed: false },
      { keycode: 42, pressed: false },
    ]);
    surface.dispose();
  });

  it("replays a modifier that was already down before this surface had focus", () => {
    // Ctrl goes down while a terminal pane has focus, so its key-down never
    // reaches this canvas at all: the browser routed it elsewhere.  The app
    // learns a modifier is held from that key-down and from nothing else, so
    // without a replay Ctrl+K arrives as a bare K.
    const { surface, canvas, keys, texts } = attachTyping();

    canvas.dispatchEvent(
      key("keydown", { key: "k", code: "KeyK", ctrlKey: true }),
    );

    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: 37, pressed: true },
    ]);
    // A chord is keys, never text — the text path would strip the modifier.
    expect(texts).toEqual([]);
    surface.dispose();
  });

  it("presses a replayed modifier once, not per keystroke", () => {
    const { surface, canvas, keys } = attachTyping();

    canvas.dispatchEvent(
      key("keydown", { key: "k", code: "KeyK", ctrlKey: true }),
    );
    canvas.dispatchEvent(
      key("keyup", { key: "k", code: "KeyK", ctrlKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "j", code: "KeyJ", ctrlKey: true }),
    );

    expect(keys).toEqual([
      { keycode: 29, pressed: true },
      { keycode: 37, pressed: true },
      { keycode: 37, pressed: false },
      { keycode: 36, pressed: true },
    ]);
    surface.dispose();
  });

  it("does not replay the modifier the key-down itself is", () => {
    // The real key-down is about to be forwarded on the side it came from.  A
    // replay here would double the press and guess the wrong side.
    const { surface, canvas, keys } = attachTyping();

    canvas.dispatchEvent(
      key("keydown", { key: "Control", code: "ControlRight", ctrlKey: true }),
    );

    expect(keys).toEqual([{ keycode: 97, pressed: true }]);
    surface.dispose();
  });

  it("releases a replayed modifier when the other side is the key let go", () => {
    // The replay had to pick a side and picked left; the user was holding
    // right.  Dropping that key-up as an orphan leaves the app holding Ctrl
    // for good, and every later click and keystroke wearing it.
    const { surface, canvas, keys } = attachTyping();
    canvas.dispatchEvent(
      key("keydown", { key: "k", code: "KeyK", ctrlKey: true }),
    );
    keys.length = 0;

    canvas.dispatchEvent(
      key("keyup", { key: "Control", code: "ControlRight", ctrlKey: false }),
    );

    expect(keys).toEqual([{ keycode: 29, pressed: false }]);
    surface.dispose();
  });

  it("states a held modifier before the button it qualifies", () => {
    // Ctrl+click and Shift+click open a link in a new tab or window, and the
    // app reads the modifier from its key press alone.  Clicking is also how a
    // surface takes focus, so on the click that focuses it the modifier is
    // always one the canvas never saw go down — and a replay that trailed the
    // button would be a plain click as far as the app is concerned.
    const { surface, canvas, keys, pointers, inputOrder } = attachTyping();
    // jsdom lays nothing out, and a zero-size canvas has no point to send.
    canvas.width = 800;
    canvas.height = 600;
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 800, height: 600 }) as DOMRect;

    canvas.dispatchEvent(
      new MouseEvent("mousedown", {
        button: 0,
        clientX: 40,
        clientY: 40,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(keys).toEqual([{ keycode: 29, pressed: true }]);
    expect(pointers).toEqual([{ type: SURFACE_POINTER_DOWN, button: 0 }]);
    expect(inputOrder).toEqual(["key", "pointer"]);
    surface.dispose();
  });

  it("still drops a release for a key that was typed as text", () => {
    // The guard the redirect above must not undo: a text-path key-down had its
    // press and release synthesised by the compositor already, and a second
    // release is the double-toggle bug this returns for.
    const { surface, canvas, keys, texts } = attachTyping();
    canvas.dispatchEvent(key("keydown", { key: "a", code: "KeyA" }));

    canvas.dispatchEvent(key("keyup", { key: "a", code: "KeyA" }));

    expect(texts).toEqual(["a"]);
    expect(keys).toEqual([]);
    surface.dispose();
  });

  it("forgets held keys when blur happens while disconnected", () => {
    const { surface, canvas, keys, texts, setConnected } = attachTyping();
    (surface as unknown as { macOptionChars: boolean }).macOptionChars = false;

    canvas.dispatchEvent(
      key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "a", code: "KeyA", metaKey: true }),
    );
    setConnected(false);
    window.dispatchEvent(new Event("blur"));
    setConnected(true);

    // The server releases the old connection's keys on disconnect. Locally,
    // KeyA must no longer look held or this ordinary keydown is discarded.
    canvas.dispatchEvent(key("keydown", { key: "a", code: "KeyA" }));

    expect(keys).toEqual([
      { keycode: 125, pressed: true },
      { keycode: 30, pressed: true },
    ]);
    expect(texts).toEqual(["a"]);
    surface.dispose();
  });
});

describe("YasSurfaceCanvas macOS dead keys", () => {
  const key = (
    type: "keydown" | "keyup",
    init: KeyboardEventInit,
  ): KeyboardEvent =>
    new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });

  /** The Alt deferral these flows exercise exists only where Option is a
   *  character modifier; jsdom's navigator does not claim to be one. */
  function attachMac() {
    const typing = attachTyping();
    (typing.surface as unknown as { macOptionChars: boolean }).macOptionChars =
      true;
    return typing;
  }

  it("never sends Alt for an Option+E dead-key composition", () => {
    // Option+E is the macOS acute-accent dead key: the browser reports the
    // Option press, then a "Dead" keydown, and the finished character
    // arrives as a composition commit.  Forwarding that Alt press made
    // Electron apps (Slack) open their menu bar and eat the é; Chromium
    // (Brave) has no menu bar, which is why it only broke there.
    const { surface, canvas, ta, texts, keys } = attachMac();

    canvas.dispatchEvent(
      key("keydown", { key: "Alt", code: "AltLeft", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "Dead", code: "KeyE", altKey: true }),
    );
    ta.dispatchEvent(new CompositionEvent("compositionend", { data: "é" }));
    canvas.dispatchEvent(
      key("keyup", { key: "e", code: "KeyE", altKey: true }),
    );
    canvas.dispatchEvent(key("keyup", { key: "Alt", code: "AltLeft" }));

    expect(texts).toEqual(["é"]);
    expect(keys).toEqual([]);
    surface.dispose();
  });

  it("delivers é exactly once across the full UI Events dead-key sequence", () => {
    // The spec's dead-key sequence (uievents §4.3.2, adapted to Option+E on
    // macOS): the completing keystroke's keydown carries the *composed*
    // character with isComposing=true, mid-composition keyups carry
    // isComposing=true, and the textarea's post-commit input event must not
    // re-send what compositionend already delivered.
    const { surface, canvas, ta, texts, keys, preedits } = attachMac();

    canvas.dispatchEvent(
      key("keydown", { key: "Alt", code: "AltLeft", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "Dead", code: "KeyE", altKey: true }),
    );
    ta.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
    ta.value = "´";
    ta.dispatchEvent(
      new InputEvent("input", {
        data: "´",
        inputType: "insertCompositionText",
        isComposing: true,
      }),
    );
    canvas.dispatchEvent(
      key("keyup", {
        key: "Dead",
        code: "KeyE",
        altKey: true,
        isComposing: true,
      }),
    );
    canvas.dispatchEvent(
      key("keyup", { key: "Alt", code: "AltLeft", isComposing: true }),
    );
    // The completing keystroke: key is the composed character, still within
    // the composition session.
    canvas.dispatchEvent(
      key("keydown", { key: "é", code: "KeyE", isComposing: true }),
    );
    ta.dispatchEvent(new CompositionEvent("compositionend", { data: "é" }));
    ta.value = "é";
    ta.dispatchEvent(
      new InputEvent("input", {
        data: "é",
        inputType: "insertCompositionText",
      }),
    );
    canvas.dispatchEvent(key("keyup", { key: "e", code: "KeyE" }));

    expect(texts).toEqual(["é"]);
    expect(keys).toEqual([]);
    expect(preedits.map((p) => p.text)).toEqual(["´"]);
    surface.dispose();
  });

  it("uses composition lifecycle when event isComposing flags are false", () => {
    // WebKit can leave isComposing false on the completing keydown and input.
    // Since focus really rests on the textarea, exercise that actual target.
    const { surface, ta, texts, keys, preedits } = attachMac();

    ta.dispatchEvent(
      key("keydown", { key: "Alt", code: "AltLeft", altKey: true }),
    );
    ta.dispatchEvent(
      key("keydown", { key: "Dead", code: "KeyE", altKey: true }),
    );
    ta.dispatchEvent(new CompositionEvent("compositionstart"));
    ta.value = "´";
    ta.dispatchEvent(
      new InputEvent("input", {
        data: "´",
        inputType: "insertCompositionText",
        isComposing: false,
      }),
    );
    ta.dispatchEvent(key("keyup", { key: "Alt", code: "AltLeft" }));
    ta.dispatchEvent(
      key("keydown", {
        key: "e",
        code: "KeyE",
        isComposing: false,
      }),
    );
    ta.dispatchEvent(new CompositionEvent("compositionend", { data: "é" }));
    ta.value = "é";
    ta.dispatchEvent(
      new InputEvent("input", {
        data: "é",
        inputType: "insertCompositionText",
        isComposing: false,
      }),
    );

    expect(texts).toEqual(["é"]);
    expect(keys).toEqual([]);
    expect(preedits.map((preedit) => preedit.text)).toEqual(["´"]);
    surface.dispose();
  });

  it("forwards a real Alt chord with the press ahead of the key", () => {
    // Linux-style Alt+E (no dead key involved): the held-back press goes
    // out the moment the chord's key arrives, so the app sees the same
    // stream as before — Alt down, E down, E up, Alt up.
    const { surface, canvas, keys } = attachMac();

    canvas.dispatchEvent(
      key("keydown", { key: "Alt", code: "AltLeft", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "e", code: "KeyE", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keyup", { key: "e", code: "KeyE", altKey: true }),
    );
    canvas.dispatchEvent(key("keyup", { key: "Alt", code: "AltLeft" }));

    expect(keys).toEqual([
      { keycode: 56, pressed: true },
      { keycode: 18, pressed: true },
      { keycode: 18, pressed: false },
      { keycode: 56, pressed: false },
    ]);
    surface.dispose();
  });

  it("delivers a bare Alt tap as press+release on key-up", () => {
    const { surface, canvas, keys } = attachMac();

    canvas.dispatchEvent(
      key("keydown", { key: "Alt", code: "AltRight", altKey: true }),
    );
    canvas.dispatchEvent(key("keyup", { key: "Alt", code: "AltRight" }));

    expect(keys).toEqual([
      { keycode: 100, pressed: true },
      { keycode: 100, pressed: false },
    ]);
    surface.dispose();
  });

  it("restores Alt when a chord follows an abandoned composition", () => {
    // Option+E started a dead key, but the next keydown is no composition
    // and Option is still held: the app needs Alt back for this chord.
    const { surface, canvas, keys } = attachMac();

    canvas.dispatchEvent(
      key("keydown", { key: "Alt", code: "AltLeft", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "Dead", code: "KeyE", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "k", code: "KeyK", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keyup", { key: "k", code: "KeyK", altKey: true }),
    );
    canvas.dispatchEvent(key("keyup", { key: "Alt", code: "AltLeft" }));

    expect(keys).toEqual([
      { keycode: 56, pressed: true },
      { keycode: 37, pressed: true },
      { keycode: 37, pressed: false },
      { keycode: 56, pressed: false },
    ]);
    surface.dispose();
  });

  it("flushes a pending Alt ahead of a mouse press", () => {
    // Alt+click is a chord in plenty of apps; the deferred press must beat
    // the button onto the wire.
    const { surface, canvas, keys, pointers } = attachMac();
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 800, height: 600 }) as DOMRect;

    canvas.dispatchEvent(
      key("keydown", { key: "Alt", code: "AltLeft", altKey: true }),
    );
    canvas.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 10,
        clientY: 10,
        altKey: true,
      }),
    );

    expect(keys).toEqual([{ keycode: 56, pressed: true }]);
    expect(pointers).toEqual([{ type: SURFACE_POINTER_DOWN, button: 0 }]);
    surface.dispose();
  });

  it("sends a direct Option character as text, not an Alt chord", () => {
    // Option+F is no dead key: macOS resolves it to "ƒ" outright and the
    // browser reports a single non-ASCII key with altKey set.  Forwarding
    // it as Alt+F opens Slack's File menu; it has to go out as text, and
    // the held-back Alt belongs to the character as with a dead key.
    const { surface, canvas, texts, keys } = attachMac();

    canvas.dispatchEvent(
      key("keydown", { key: "Alt", code: "AltLeft", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "ƒ", code: "KeyF", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keyup", { key: "ƒ", code: "KeyF", altKey: true }),
    );
    canvas.dispatchEvent(key("keyup", { key: "Alt", code: "AltLeft" }));

    expect(texts).toEqual(["ƒ"]);
    expect(keys).toEqual([]);
    surface.dispose();
  });

  it("forwards Alt immediately when the browser is not on a Mac", () => {
    // No Option character semantics there: Alt is the modifier alone, and
    // apps that react to Alt-hold or a bare tap (GTK mnemonic underlines,
    // Electron's menu peek) see it exactly as they did before the deferral.
    const { surface, canvas, keys } = attachTyping();
    (surface as unknown as { macOptionChars: boolean }).macOptionChars = false;

    canvas.dispatchEvent(
      key("keydown", { key: "Alt", code: "AltLeft", altKey: true }),
    );
    expect(keys).toEqual([{ keycode: 56, pressed: true }]);

    canvas.dispatchEvent(key("keyup", { key: "Alt", code: "AltLeft" }));
    expect(keys).toEqual([
      { keycode: 56, pressed: true },
      { keycode: 56, pressed: false },
    ]);
    surface.dispose();
  });

  it("keeps a non-ASCII Alt chord a chord when the browser is not on a Mac", () => {
    // On a national layout where a base key is non-ASCII (ä on a German
    // layout), Alt+ä is a real Meta chord, not Option typing — sending it
    // as text would break Meta keybindings.  The text branch is macOS-only.
    const { surface, canvas, keys, texts } = attachTyping();
    (surface as unknown as { macOptionChars: boolean }).macOptionChars = false;

    canvas.dispatchEvent(
      key("keydown", { key: "Alt", code: "AltLeft", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keydown", { key: "ä", code: "KeyA", altKey: true }),
    );
    canvas.dispatchEvent(
      key("keyup", { key: "ä", code: "KeyA", altKey: true }),
    );
    canvas.dispatchEvent(key("keyup", { key: "Alt", code: "AltLeft" }));

    expect(texts).toEqual([]);
    expect(keys).toEqual([
      { keycode: 56, pressed: true },
      { keycode: 30, pressed: true },
      { keycode: 30, pressed: false },
      { keycode: 56, pressed: false },
    ]);
    surface.dispose();
  });
});

/** These pin the per-frame cost of the present path.  `applyLayout` runs on
 *  every presented frame, so anything that measures or writes layout in there
 *  is paid at the stream's frame rate — and those writes then invalidate layout
 *  for the input handlers' own reads, which is what made scrolling a focused
 *  pane expensive. */
describe("YasSurfaceCanvas per-frame layout cost", () => {
  /** Count forced layout reads on the canvas. */
  function countRects(canvas: HTMLCanvasElement): () => number {
    let n = 0;
    canvas.getBoundingClientRect = () => {
      n++;
      return {
        width: 800,
        height: 600,
        left: 0,
        top: 0,
        right: 800,
        bottom: 600,
      } as DOMRect;
    };
    return () => n;
  }

  /** The IME path only engages for a *focused* capture element, and jsdom only
   *  focuses an element that is in the document. */
  function focusedWithCaret(x = 10) {
    const harness = attachTyping();
    const container = harness.canvas.parentElement;
    if (!container) throw new Error("Expected a container");
    document.body.appendChild(container);
    harness.ta.focus();
    if (document.activeElement !== harness.ta) {
      throw new Error("Expected the capture element to hold focus");
    }
    harness.requestTextInput({
      enabled: true,
      requested: false,
      hint: 0,
      purpose: 0,
      cursorRect: { x, y: 20, width: 1, height: 16 },
    });
    return { ...harness, container };
  }

  /** Stand in for the presenter: applyLayout is what each presented frame
   *  reaches, via presentFromStore. */
  function presentFrames(surface: YasSurfaceCanvas, n: number): void {
    for (let i = 0; i < n; i++) surface.setDisplaySize(800, 600, 120);
  }

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("does not measure per frame while the IME target is parked", () => {
    const { surface, canvas, container } = focusedWithCaret();
    const rects = countRects(canvas);
    // One warm-up: the caret above invalidated the placement, so the first
    // frame after it legitimately measures.
    presentFrames(surface, 1);
    const settled = rects();
    expect(settled).toBeGreaterThan(0);

    presentFrames(surface, 30);
    // Nothing moved, so thirty more frames cost no layout at all.
    expect(rects()).toBe(settled);
    surface.dispose();
    container.remove();
  });

  it("re-places the IME target when the app reports a new caret", () => {
    const { surface, canvas, container, requestTextInput } = focusedWithCaret();
    presentFrames(surface, 1);
    const rects = countRects(canvas);

    // A caret move is the main reason to re-place, and GTK/Qt send one on every
    // cursor move, so this — not the frame loop — is what keeps the candidate
    // window on the cursor.
    requestTextInput({
      enabled: true,
      requested: false,
      hint: 0,
      purpose: 0,
      cursorRect: { x: 40, y: 20, width: 1, height: 16 },
    });
    expect(rects()).toBeGreaterThan(0);
    surface.dispose();
    container.remove();
  });

  it("re-places the IME target after something scrolls the pane", () => {
    const { surface, canvas, container } = focusedWithCaret();
    presentFrames(surface, 2);
    const rects = countRects(canvas);
    presentFrames(surface, 1);
    const settled = rects();

    // A scroll in any ancestor moves the pane on screen with no notification of
    // its own, which is why the frame loop used to measure unconditionally.
    window.dispatchEvent(new Event("scroll"));
    presentFrames(surface, 1);
    expect(rects()).toBeGreaterThan(settled);
    surface.dispose();
    container.remove();
  });

  it("measures once per wheel gesture, not once per delta", () => {
    const { surface, canvas } = attachTyping();
    const rects = countRects(canvas);
    const wheel = () =>
      canvas.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: 12.5,
          clientX: 100,
          clientY: 100,
          bubbles: true,
          cancelable: true,
        }),
      );
    wheel();
    wheel();
    wheel();
    // One reading is reused for the pointer seed and every smooth delta in the
    // open macOS touchpad gesture.
    expect(rects()).toBe(1);

    // An ancestor scroll can move the canvas without changing its own size.
    // The shared epoch makes the next delta refresh the cached rectangle.
    window.dispatchEvent(new Event("scroll"));
    wheel();
    expect(rects()).toBe(2);
    surface.dispose();
  });
});

describe("YasSurfaceCanvas change fan-out", () => {
  /** `SurfaceStore.onChange` is connection-wide and carries no surface id, and
   *  the store fires it for a title or app-id change on *any* surface. Every
   *  mounted view listens, so repainting unconditionally made one chatty app
   *  renaming its window drive a full halving chain plus a layout pass through
   *  every card and pane on the page. */
  function mountWithStore() {
    let info: YasSurface | undefined = {
      width: 1920,
      height: 1080,
    } as YasSurface;
    let change: (() => void) | undefined;
    let canvasReads = 0;
    const store = {
      getSurface: () => info,
      getCanvas: () => {
        canvasReads++;
        return null;
      },
      getCursor: () => "default",
      canDecodeVideo: false,
      generation: 0,
      onChange: (cb: () => void) => {
        change = cb;
        return () => {};
      },
      onCursor: () => () => {},
      onFrame: () => () => {},
    };
    const workspace = {
      getConnection: () => ({
        surfaceStore: store,
        allocSurfaceViewId: () => "c1:s1",
        sendSurfaceSubscribe: () => {},
        sendSurfaceUnsubscribe: () => {},
      }),
      subscribe: () => () => {},
    } as unknown as YasWorkspace;
    const surface = new YasSurfaceCanvas({
      workspace,
      connectionId: "conn-1" as never,
      surfaceId: 7n,
      resizable: true,
    });
    surface.attach(document.createElement("div"));
    return {
      surface,
      reads: () => canvasReads,
      fireChange: () => change?.(),
      /** Stand in for the store replacing this surface's object, which is what
       *  it does for a resize. */
      replaceSurface: () => {
        info = { ...(info as YasSurface) };
      },
    };
  }

  it("ignores a change that did not touch this view's surface", () => {
    const { surface, reads, fireChange } = mountWithStore();
    const before = reads();
    for (let i = 0; i < 10; i++) fireChange();
    // Another surface's title moved; nothing here needs redrawing.
    expect(reads()).toBe(before);
    surface.dispose();
  });

  it("still repaints when this view's own surface changes", () => {
    const { surface, reads, fireChange, replaceSurface } = mountWithStore();
    const before = reads();
    replaceSurface();
    fireChange();
    expect(reads()).toBeGreaterThan(before);
    surface.dispose();
  });
});

describe("YasSurfaceCanvas passive layout", () => {
  /** A card in the dock sizes itself from the surface's aspect with
   *  `height: auto`, so its canvas has to stay *in flow* and fill the box. A
   *  view that reports a display size gets absolutely positioned instead, which
   *  leaves `height: auto` with nothing to measure — the sidebar thumbnails
   *  collapsed exactly this way when `resizable` started defaulting to true. */
  it("leaves a view with no display size filling its box, in flow", () => {
    const { surface, canvas } = attachCanvas();
    expect(canvas.style.width).toBe("100%");
    expect(canvas.style.height).toBe("100%");
    expect(canvas.style.position).toBe("");
    surface.dispose();
  });

  it("positions a sized view absolutely, and puts it back on the way out", () => {
    const { surface, canvas } = attachCanvas();
    surface.setDisplaySize(800, 600, 120);
    expect(canvas.style.position).toBe("absolute");
    expect(canvas.style.width).toBe("800px");
    expect(canvas.style.objectPosition).toBe("left top");

    // Going back to a passive preview has to restore the fill, or a card that
    // was once a pane keeps a stale pixel height.
    surface.setDisplaySize(null);
    expect(canvas.style.position).toBe("");
    expect(canvas.style.width).toBe("100%");
    expect(canvas.style.height).toBe("100%");
    expect(canvas.style.objectPosition).toBe("center center");
    surface.dispose();
  });
});
