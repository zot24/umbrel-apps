// Runs inside each Worker's workerd process, never reachable from outside
// the container. POST /scheduled fires the Worker's scheduled() handler, as
// Cloudflare does for a cron trigger. As the Worker's tail, it sends the host
// every invocation that threw or did not end well, with the exception, so the
// status page can show it.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/scheduled') {
      const result = await env.USER.scheduled({
        cron: url.searchParams.get('cron') ?? '',
        scheduledTime: new Date(Number(url.searchParams.get('time')) || Date.now()),
      });
      return Response.json(result);
    }
    return new Response(null, { status: 404 });
  },

  tail(events, env, ctx) {
    const report = [];
    for (const e of events) {
      const exceptions = (e.exceptions ?? []).map((x) => ({ name: String(x.name), message: String(x.message).slice(0, 1000) }));
      // A client that went away is not the Worker's error.
      const quiet = e.outcome === 'ok' || e.outcome === 'canceled' || e.outcome === 'responseStreamDisconnected';
      if (quiet && exceptions.length === 0) continue;
      const ev = e.event ?? {};
      let path;
      try {
        path = ev.request?.url ? new URL(ev.request.url).pathname : undefined;
      } catch {}
      report.push({
        at: e.eventTimestamp ?? Date.now(),
        outcome: e.outcome,
        cron: ev.cron,
        scheduledTime: ev.scheduledTime,
        method: ev.request?.method,
        path,
        status: ev.response?.status,
        exceptions,
      });
    }
    if (report.length > 0) {
      ctx.waitUntil(
        env.HOST.fetch('http://host/tail', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-worker': env.WORKER_NAME },
          body: JSON.stringify(report),
        }).catch(() => {}),
      );
    }
  },
};
