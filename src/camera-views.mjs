/** Every lens in one picture, as the station composes it for the app's live page. */
export const COMBINED_VIEW = "all";

/**
 * SDK-advertised optical views; SDKs without the inventory expose only the default view. A T8N00 also serves
 * a camera's lenses as one picture, so a multi-lens camera attached to one gets {@link COMBINED_VIEW} as well.
 */
export function cameraViews(device) {
  const views = device?.camera?.()?.views?.() ?? [0];
  return views.length > 1 && device.stationSn?.startsWith("T8N00") ? [...views, COMBINED_VIEW] : views;
}

/** With several lenses the SDK reads an omitted view as all lenses together, so only that view omits it. */
export function liveViewOptions(views, view) {
  return view === COMBINED_VIEW || (view === 0 && views.length === 1) ? undefined : { view };
}

/** The go2rtc stream for recorders: the primary view's video without the instant-start stand-in. */
export function recorderStreamId(sn) {
  return `${sn}_live`;
}

/** The primary source retains its serial and paths; additional views have stable source identifiers. */
export function cameraView(sn, view = 0, outputResolution) {
  const params = new URLSearchParams();
  if (view !== 0) params.set("view", String(view));
  if (outputResolution) params.set("outputResolution", outputResolution);
  const query = params.size ? `?${params}` : "";
  const viewId = view === 0 ? sn : `${sn}_view_${view}`;
  return {
    view,
    ...(outputResolution ? { outputResolution } : {}),
    id: outputResolution ? `${viewId}_output_${outputResolution}` : viewId,
    stream: `/stream/${sn}${query}`,
    snapshot: `/snapshot/${sn}${query}`,
  };
}

/** The output sizes the SDK offers for a view; it selects them per lens, so the combined picture has none. */
export function viewOutputs(view, camera) {
  return view === COMBINED_VIEW ? [] : (camera?.outputResolutions?.() ?? []);
}

/** Alternate output sizes come only from the bound SDK route, never a model-name heuristic. */
export function cameraViewOutputs(sn, view, camera) {
  const outputs = viewOutputs(view, camera);
  return {
    ...cameraView(sn, view),
    ...(outputs.length ? { outputs: outputs.map((resolution) => cameraView(sn, view, resolution)) } : {}),
  };
}

/** An omitted selector preserves native output; only the implemented Full-HD value is accepted. */
export function requestedOutputResolution(params) {
  const values = params.getAll("outputResolution");
  if (!values.length) return undefined;
  if (values.length !== 1 || values[0] !== "1080p")
    throw new RangeError("outputResolution must be specified once as 1080p");
  return values[0];
}

/** A non-negative safe-integer view selector or "all", rejecting other strings and JSON values. */
export function validView(view) {
  return view === COMBINED_VIEW || (Number.isSafeInteger(view) && view >= 0);
}

/** One canonical integer or "all" query selector; omission selects the bridge's primary view. */
export function requestedView(params) {
  const values = params.getAll("view");
  if (!values.length) return 0;
  if (values.length === 1 && values[0] === COMBINED_VIEW) return COMBINED_VIEW;
  if (values.length !== 1 || !/^(0|[1-9]\d*)$/.test(values[0]) || !validView(Number(values[0]))) {
    throw new RangeError("view must be specified once as a non-negative safe integer or 'all'");
  }
  return Number(values[0]);
}

/**
 * Whether a /stream request may start with the instant-start stand-in (kept keyframe or placeholder).
 * Omitted means yes; `instant=0` waits for live video, which is what the `<sn>_live` restream asks for.
 */
export function requestedInstant(params) {
  const values = params.getAll("instant");
  if (!values.length) return true;
  if (values.length !== 1 || (values[0] !== "0" && values[0] !== "1"))
    throw new RangeError("instant must be specified once as 0 or 1");
  return values[0] === "1";
}
