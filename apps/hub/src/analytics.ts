/** Counts which tools people open on the live site, and nothing else. The key only lets a page add events. */
const KEY = 'phc_B7n6NWR9GwC64F7uMsMqoQmLaWSMtn2R3ZfAHrSQxzXX';

/** New each time the site loads and never saved, so two visits can't be told to be the same person's. */
let visit: string | undefined;

export function countToolOpened(tool: string): void {
  // Development, previews and automated browsers don't count.
  if (window.location.hostname !== 'tools.monroes.space' || navigator.webdriver) return;
  visit ??= crypto.randomUUID();
  const body = JSON.stringify({
    api_key: KEY,
    event: 'tool_opened',
    distinct_id: visit,
    properties: {
      app: 'splat-tools',
      env: 'prod',
      tool,
      // PostHog would otherwise store the address the request came from, a city worked out from it, and a profile.
      $ip: '0.0.0.0',
      $geoip_disable: true,
      $process_person_profile: false
    }
  });
  // Blocked or offline is fine: nobody should notice.
  void fetch('https://us.i.posthog.com/i/v0/e/', { method: 'POST', body, credentials: 'omit', keepalive: true }).catch(() => {});
}
