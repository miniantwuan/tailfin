// The preview must never reach a real server: a build can have someone's server address built in
// (EXPO_PUBLIC_BUILT_IN_SERVER). This lets a browser context talk to the fixture server and this machine
// only, and refuses every other http(s) address. Returns a function giving how many requests were refused.
module.exports = function onlyLocal(ctx, base) {
  const allowed = new Set([new URL(base).hostname, 'localhost', '127.0.0.1']);
  let refused = 0;
  const done = ctx.route(
    (url) => /^https?:$/.test(url.protocol) && !allowed.has(url.hostname),
    (route) => {
      refused++;
      return route.abort();
    },
  );
  return Object.assign(() => refused, { ready: done });
};
