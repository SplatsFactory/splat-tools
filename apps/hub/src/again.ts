/** Loads a part of the site. If that fails, it repairs the browser's copies of the files and tries once more. */
export const load = <T>(part: () => Promise<T>): Promise<T> => part().catch(() => repair().then(part));

/**
 * A browser may have kept the home page under a script's address (#26). The build lists every file a part needs
 * as a <link>, also the scripts that scripts import, so each one is read, and a bad one fetched past the cache.
 * The addresses stay the same: with new ones the browser would run a second copy of scripts that already work.
 * Safari looks again at a script that another script imports only after a page load, which "Try again" does.
 */
async function repair(): Promise<void> {
  const links = document.querySelectorAll<HTMLLinkElement>('link[href^="/assets/"]');
  await Promise.all(
    [...links].map(async (link) => {
      if (!(await read(link.href))) await read(link.href, 'reload');
      if (link.rel !== 'stylesheet') return;
      // The build asks for a stylesheet only once, so put it back here.
      const next = link.cloneNode() as HTMLLinkElement;
      await new Promise((loaded, failed) => {
        next.onload = loaded;
        next.onerror = failed;
        link.after(next);
      });
      link.remove();
    })
  );
}

/** Whether there is a real file. Reads all of it, because only a complete answer replaces the kept one. */
async function read(url: string, cache?: RequestCache): Promise<boolean> {
  try {
    const answer = await fetch(url, { cache });
    await answer.arrayBuffer();
    return answer.ok && !answer.headers.get('Content-Type')?.startsWith('text/html');
  } catch {
    return false;
  }
}
