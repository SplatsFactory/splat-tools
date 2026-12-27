interface Env {
  ASSETS: { fetch(input: Request | string, init?: RequestInit): Promise<Response> };
}

const isHomePage = (answer: Response) => !!answer.headers.get('Content-Type')?.startsWith('text/html');

/**
 * Runs for /assets/* only (`run_worker_first` in wrangler.jsonc); everything else is served without a Worker.
 *
 * A path without a file gets the home page, which is right for a link to a page but not for a script:
 * during a deploy a browser could keep that answer for a year (#26). So a missing file is a plain 404 here.
 */
export default {
  async fetch(request: Request, { ASSETS }: Env): Promise<Response> {
    const answer = await ASSETS.fetch(request);
    // "Not modified" has no type. A browser that kept the home page as a script would hear that it is still good.
    const file = answer.status === 304 ? await ASSETS.fetch(request.url, { method: 'HEAD' }) : answer;
    if (!isHomePage(file)) return answer;

    // The headers from _headers are already on the answer. Keep them, except what belongs to the home page.
    const headers = new Headers(file.headers);
    headers.delete('ETag');
    headers.delete('Content-Length');
    headers.set('Content-Type', 'text/plain; charset=utf-8');
    headers.set('Cache-Control', 'no-store');
    return new Response(request.method === 'HEAD' ? null : 'Not found', { status: 404, headers });
  }
};
