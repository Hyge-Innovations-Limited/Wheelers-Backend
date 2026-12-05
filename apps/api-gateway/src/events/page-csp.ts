/**
 * The events page (widget/events) shows each organiser's poster from the organiser's own address: posters are never
 * copied to us. So on that page alone an image may come from any https host. Everything else is as on the other
 * pages WhatsApp opens: scripts, styles, fonts and requests are ours only.
 */
export function eventsPageCsp(widgetCsp: string): string {
  return widgetCsp.replace(/img-src [^;]+;/, "img-src 'self' data: https:;");
}
