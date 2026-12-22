// A debug trace of every push the SDK normalised, whether or not a capability turned it into an event. It
// names the push's fields, never their values: a push the SDK can't map (it decodes to no event and the
// bridge never hears of it) can then be described from a user's log without anyone sharing its contents.

/**
 * One line describing a normalised push: its event type and name, its device, and the sorted names of the
 * fields on its deepest payload level. Values are left out, since they can carry names, ids and URLs, with
 * two exceptions: whether `pic_url` is empty or present (never the URL), and `notification_style` when it is
 * a number, which says whether the station sends a thumbnail with its pushes.
 */
export function pushFieldSummary(ev) {
  const payload = ev?.payload ?? {};
  const fields = Object.keys(payload).sort();
  let extra = "";
  if ("pic_url" in payload) extra += ` pic_url=${payload.pic_url ? "present" : "empty"}`;
  if ("notification_style" in payload) {
    const style = payload.notification_style;
    extra += ` notification_style=${/^\d{1,4}$/.test(String(style)) ? style : "?"}`;
  }
  return (
    `push raw: eventType=${ev?.eventType ?? "?"}${ev?.eventName ? ` (${ev.eventName})` : ""}` +
    ` sn=${ev?.deviceSn ?? "?"} fields=[${fields.join(",")}]${extra}`
  );
}
