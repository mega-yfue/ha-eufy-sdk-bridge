// Whether a camera runs on battery, decided the way the SDK decides it for its own live-media budget.
// The `battery` capability alone is not enough: some mains-powered models still resolve it (the T8423
// floodlight, for one), and a doorbell sold for battery or wiring reports which it is on (6445).
// Every battery-saving rule in the bridge (stream idle-off, rtspStream auto-off, SNAPSHOT_LIVE=auto) asks
// this one question, so they agree on which cameras are expensive to wake.
import { cameraPowerTier } from "@mega-yfue/eufy-sdk";

/**
 * The SDK's answer without `powerTierOf`: 0.6.0's `cameraPowerTier(model, capabilities)`, or, where
 * `cameraPowerTier` takes the one capability context a 0.7.0 beta builds and a host cannot, the `battery`
 * capability alone, so a battery camera is never treated as mains. `tierOf` is `cameraPowerTier`.
 */
export function batteryWithoutTierOf(tierOf, model, capabilities) {
  const caps = capabilities ?? [];
  if (tierOf.length >= 2) return tierOf(model, new Set(caps)) === "battery";
  return caps.includes("battery");
}

/**
 * True when the camera `sn` is battery-powered: the SDK's `powerTierOf(sn)` where it has one, which reads the
 * device's capabilities, description and reported supply, else {@link batteryWithoutTierOf}. `eufy` is the
 * client holding the device; `model` and `capabilities` are its T-code and capability names.
 */
export function onBatteryPower(eufy, sn, model, capabilities) {
  const tier = sn && typeof eufy?.powerTierOf === "function" ? eufy.powerTierOf(sn) : undefined;
  if (tier) return tier === "battery";
  return batteryWithoutTierOf(cameraPowerTier, model, capabilities);
}
