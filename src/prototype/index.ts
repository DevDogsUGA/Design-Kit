/** Runs in the browser. This file only re-exports. */
export {
  formatPrototypeBatch,
  frameIdFor,
  groupAnnotationsByFrame,
} from "./batch";
export { PrototypeCanvas } from "./canvas";
export {
  type AgentationModule,
  DEFAULT_PROTOTYPE_VIEWPORTS,
  DEFAULT_PROTOTYPE_ZOOMS,
  type PrototypeAnnotation,
  type PrototypeAnnotationFramePath,
  type PrototypeBatchGroup,
  type PrototypeBatchReport,
  type PrototypeCanvasProps,
  type PrototypeVariant,
  type PrototypeViewport,
} from "./types";
