#!/usr/bin/env node
// Checks that a browser which kept the home page under a script's address (#26) gets its page anyway.
//
//   node scripts/broken-script.mjs <origin>
//
// <origin> is a served build (see "Safari replay" in AGENTS.md), e.g. http://127.0.0.1:8787.
// A small proxy in front of it answers one file with the home page and a year of caching, the first time only.
// Needs Playwright like perf-baseline.mjs does: set PLAYWRIGHT_MODULE to its entry file.

import http from 'node:http';
import { pathToFileURL } from 'node:url';

const origin = process.argv[2];
if (!origin) {
  console.error('usage: node scripts/broken-script.mjs <origin>');
  process.exit(2);
}
const entry = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(entry ? pathToFileURL(entry).href : 'playwright');
const browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--use-angle=metal'] });

/**
 * Opens Sky while the file that matches `broken` comes back wrong once.
 * `missing`: it isn't there the first time, instead of the kept home page. `until`: nor later, before "Try again".
 * `twice`: without it nothing starts, so what counts is the next visit.
 */
async function check(name, broken, { missing = false, until = false, twice = false } = {}) {
  const answers = [];
  let gone = until;
  const proxy = http.createServer(async (request, reply) => {
    const hit = broken.test(request.url);
    const first = hit && !answers.length;
    const answer = await fetch(origin + (first && !missing ? '/' : first || (hit && gone) ? '/assets/gone.js' : request.url));
    const headers = Object.fromEntries([...answer.headers].filter(([h]) => !/^(content-(encoding|length)|transfer-encoding|connection|keep-alive)$/.test(h)));
    if (first && !missing) headers['cache-control'] = 'public, max-age=31536000, immutable';
    if (hit) answers.push(`${answer.status} ${headers['content-type'].split(';')[0]}`);
    reply.writeHead(answer.status, headers).end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise((ready) => proxy.listen(0, '127.0.0.1', ready));
  const context = await browser.newContext();
  const page = await context.newPage();
  let opened = 0;
  page.on('framenavigated', () => opened++);

  /** What someone sees in the end. */
  const outcome = async () => {
    const shown = await page.waitForSelector('.ui-rail, .loading-shell a', { timeout: 15_000 }).catch(() => null);
    if (!shown) return 'stays blank';
    return page.evaluate(() => {
      const rail = document.querySelector('.ui-rail');
      return !rail ? 'could not load' : getComputedStyle(rail).position === 'absolute' ? 'opens' : 'opens without its look';
    });
  };
  let result;
  try {
    const address = `http://127.0.0.1:${proxy.address().port}/sky`;
    await page.goto(address);
    if (twice) {
      await page.goto('about:blank');
      await page.goto(address);
    }
    result = await outcome();
    if (until) {
      gone = false;
      await page.click('.loading-shell a');
      result += `, then Try again ${await outcome()}`;
    }
  } catch (error) {
    result = `${result ?? ''} ${error.message.split('\n')[0]}`;
  }
  const good = answers.length > 1 && result === (until ? 'could not load, then Try again opens' : 'opens');
  console.log(`${good ? 'ok  ' : 'FAIL'} ${name}: ${result} (page loads: ${opened}; answers: ${answers.join(', ')})`);
  await context.close();
  proxy.close();
  return good;
}

const results = await Promise.all([
  check("the page's script", /tool-sky-.*js$/),
  check('a script that it imports', /splat-gpu-.*js$/),
  check('its stylesheet, missing once', /ui-chrome-.*css$/, { missing: true }),
  check("the page's script, missing until Try again", /tool-sky-.*js$/, { until: true }),
  check("the site's first script, missing once, on the next visit", /index-.*js$/, { missing: true, twice: true })
]);
await browser.close();
console.log(results.every(Boolean) ? 'PASS' : 'FAIL');
process.exit(results.every(Boolean) ? 0 : 1);
