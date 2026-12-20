import type { ComponentType } from "react";

/** One design direction, served as its own same-origin page. */
export interface PrototypeVariant {
  /** Unique among the variants of one canvas. */
  id: string;
  label: string;
  /** URL of the page. Agentation can only annotate a same-origin page. */
  src: string;
  summary?: string;
  /** What this variant chose on each design axis, such as `density: compact`. */
  axes?: Record<string, string>;
}

export interface PrototypeViewport {
  /** Unique among the viewports of one canvas. */
  id: string;
  label: string;
  /** CSS pixels. */
  width: number;
  /** CSS pixels. Default: 800. */
  height?: number;
}

export const DEFAULT_PROTOTYPE_VIEWPORTS: readonly PrototypeViewport[] = [
  { id: "mobile", label: "Mobile", width: 375, height: 812 },
  { id: "desktop", label: "Desktop", width: 1280, height: 800 },
];

export const DEFAULT_PROTOTYPE_ZOOMS: readonly number[] = [0.5, 0.75, 1];

/** One step from the host page to the annotated document. */
export interface PrototypeAnnotationFramePath {
  index: number;
  /** DOM id of the `<iframe>`. */
  id?: string;
  /** Absolute URL of the document in the `<iframe>`. */
  url?: string;
}

/**
 * The fields that the batch helpers read from an annotation of
 * `agentation@3.1.2`. Other fields pass through unchanged.
 */
export interface PrototypeAnnotation {
  id: string;
  comment: string;
  element: string;
  elementPath?: string;
  /** URL of the host page, not of the frame. */
  url?: string;
  /** Component tree, such as `<App> <VariantA> <SignupButton>`. */
  reactComponents?: string;
  nearbyText?: string;
  selectedText?: string;
  /** Missing when the annotated element is on the host page. */
  frame?: {
    path?: PrototypeAnnotationFramePath[];
    x?: number;
    y?: number;
    fixed?: boolean;
    boundingBox?: { x: number; y: number; width: number; height: number };
  };
  [key: string]: unknown;
}

/** The annotations of one frame, or of the host page. */
export interface PrototypeBatchGroup {
  /**
   * DOM id of the `<iframe>`, or `host` for the canvas page itself. A frame may
   * also have the id `host`, so check `isHost` to find the canvas page.
   */
  frameId: string;
  /** True only for the annotations on the canvas page itself. */
  isHost?: boolean;
  variant?: PrototypeVariant;
  /** Missing when only the URL identified the variant. */
  viewport?: PrototypeViewport;
  url?: string;
  annotations: PrototypeAnnotation[];
}

export interface PrototypeBatchReport {
  /** ISO 8601 timestamp. */
  createdAt: string;
  totalAnnotations: number;
  groups: PrototypeBatchGroup[];
  /** The Markdown that Agentation generated. */
  rawOutput?: string;
}

/** The part of the `agentation` module that the canvas uses. */
export interface AgentationModule {
  Agentation?: ComponentType<Record<string, unknown>>;
}

export interface PrototypeCanvasProps {
  variants: readonly PrototypeVariant[];
  /** Default: `DEFAULT_PROTOTYPE_VIEWPORTS`. */
  viewports?: readonly PrototypeViewport[];
  /** Viewports shown first. Default: all. */
  initialViewportIds?: readonly string[];
  /** Variants shown first. Default: all. */
  initialVariantIds?: readonly string[];
  /**
   * Positive numbers, shown in ascending order. The canvas ignores other values
   * and adds `initialZoom`. Default: `DEFAULT_PROTOTYPE_ZOOMS`.
   */
  zoomLevels?: readonly number[];
  /** A positive number. Default: 1, also in place of any other value. */
  initialZoom?: number;
  /** Default: `Prototype comparison`. */
  title?: string;
  /** Loads Agentation when `isDev` is also true. Default: true. */
  annotations?: boolean;
  /** Default: `import.meta.env.DEV`, or false where that is not defined. */
  isDev?: boolean;
  /**
   * Receives each batch that the reviewer sends, before the canvas copies it. If
   * this throws or rejects, Agentation shows the batch as failed and keeps the
   * pins, and the canvas does not copy the batch.
   */
  onBatchSubmit?: (
    report: PrototypeBatchReport,
    markdown: string,
  ) => void | Promise<void>;
  /**
   * Copies the Markdown of each batch. Without `onBatchSubmit`, a failed copy
   * fails the batch, and Agentation keeps the pins. Default: true.
   */
  copyBatchToClipboard?: boolean;
  /**
   * Replaces `import("agentation")`. The canvas calls it once, after it mounts.
   * Default: imports the package, except in a Vite production build.
   */
  loadAgentation?: () => Promise<AgentationModule | null>;
}
