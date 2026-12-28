// The page a Chromecast shows when someone casts from the app: our own Cast receiver, in place of
// Google's Default Media Receiver (docs/DECISIONS.md 2026-12-25, "Casting with a registered app ID").
// A Cast device loads the one https address registered for the app's Cast app ID (app/brand.json,
// castAppId) in Google's Cast SDK Developer Console; until the project has a public site, that address
// is this route on the owner's server. The page holds no secrets and reads nothing from the request:
// the phone hands the TV every address it plays (app/src/lib/jellyfin.ts, castPlaybackInfo).
// It differs from Google's player in three ways: HLS is played by Shaka (as Jellyfin's own receiver does),
// the reason a video failed is sent back to the phone for its error report, and it wears our name.
import type { FastifyInstance } from 'fastify';
import { APP_NAME } from '../brand.js';

/** The custom message channel between the phone and this page (also in app/src/lib/castTypes.ts). */
export const CAST_NAMESPACE = 'urn:x-cast:app.tailfin';

/** Changes whenever the page does; the phone's error report carries it, so a report says which page failed. */
export const RECEIVER_VERSION = 1;

export function castReceiverPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${APP_NAME}</title>
<style>
  body { margin: 0; background: #0B0B0F; }
  cast-media-player {
    --background-color: #0B0B0F;
    --splash-image: none;
    --logo-image: none;
    --theme-hue: 258;
    --progress-color: #8B7CFF;
  }
</style>
<script src="https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js"></script>
</head>
<body>
<cast-media-player></cast-media-player>
<script>
(function () {
  var NS = ${JSON.stringify(CAST_NAMESPACE)};
  var VERSION = ${RECEIVER_VERSION};
  var context = cast.framework.CastReceiverContext.getInstance();
  var player = context.getPlayerManager();

  // Why the TV gave up, for the phone's error report: codes only, never an address.
  function tell(message) {
    try {
      message.v = VERSION;
      context.sendCustomMessage(NS, undefined, message);
    } catch (e) {}
  }
  player.addEventListener(cast.framework.events.EventType.ERROR, function (e) {
    var shaka = e && e.error && typeof e.error === 'object' ? e.error.shakaErrorCode : undefined;
    tell({
      type: 'error',
      code: e ? e.detailedErrorCode : undefined,
      reason: e ? e.reason : undefined,
      shaka: typeof shaka === 'number' ? shaka : undefined
    });
  });

  // "Who is there?" from the phone as it connects: this is the page, not the TV app, so music comes as
  // Google's media queue (the TV app answers the same question itself and takes the queue as messages).
  if (typeof context.addCustomMessageListener === 'function') {
    context.addCustomMessageListener(NS, function (e) {
      try {
        if (e && e.data && e.data.type === 'hello?') context.sendCustomMessage(NS, e.senderId, { type: 'hello', app: 'page', v: VERSION });
      } catch (err) {}
    });
  }

  var options = new cast.framework.CastReceiverOptions();
  options.useShakaForHls = true;
  var namespaces = {};
  namespaces[NS] = cast.framework.system.MessageType.JSON;
  options.customNamespaces = namespaces;
  context.start(options);
})();
</script>
</body>
</html>
`;
}

export async function castRoutes(app: FastifyInstance) {
  const send = async (_req: unknown, reply: import('fastify').FastifyReply) =>
    reply
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .header('X-Content-Type-Options', 'nosniff')
      .send(castReceiverPage());
  app.get('/cast/receiver', send);
  app.get('/cast/receiver/', send);
}
