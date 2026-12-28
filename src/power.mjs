// Whether a camera runs on battery, decided the way the SDK decides it for its own live-media budget.
// The `battery` capability alone is not enough: some mains-powered models still resolve it (the T8423
// floodlight, for one), and a doorbell sold for battery or wiring reports which it is on (6445).
// Every battery-saving rule in the bridge (stream idle-off, rtspStream auto-off, SNAPSHOT_LIVE=auto) asks
// this one question, so they agree on which cameras are expensive to wake.
/**
 * True when the camera `sn` is battery-powered: the SDK's `powerTierOf(sn)`, which reads the device's
 * capabilities, description and reported supply. A serial the SDK's device list does not hold falls back to
 * the `battery` capability, so a battery camera is never treated as mains. `eufy` is the client holding the
 * device; `capabilities` are its capability names.
 */
export function onBatteryPower(eufy, sn, model, capabilities) {
  const tier = sn ? eufy?.powerTierOf?.(sn) : undefined;
  if (tier) return tier === "battery";
  return (capabilities ?? []).includes("battery");
}
