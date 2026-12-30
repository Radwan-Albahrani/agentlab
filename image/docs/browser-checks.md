# Browser checks of your own

Don't launch a Chrome per script: a fourth Chrome launched by scripts is refused.

- To use and try things on a page: `qa-browser page <name>` runs the code on its standard input against a page that
  stays open between steps, so a step takes a second and one that fails costs only itself (without a step it says how).
  The same check over many cases: `sweep` in a step runs them in a few tabs side by side. `qa-browser page <name> end`
  closes it.
- For what one open page can't do: `qa-browser run node <script>` waits for a free slot, first come first served, and
  gives the script an open headless Chrome. Connect to `QA_BROWSER_SERVER`, the faster way, and keep the other as the
  fallback (the variable is missing without a server, and `connect` needs the server's Playwright version):
  `const s = process.env.QA_BROWSER_SERVER; const port = () => chromium.connectOverCDP(process.env.QA_BROWSER);`
  `const slow = () => (console.error('no connect to the browser server, using the debugging port'), port());`
  `const browser = await (s ? chromium.connect(s).catch(slow) : port());`
  Open a context of your own; it closes when the script disconnects. Over `connect` a download has no `path()`: use
  `saveAs()`. A script is ended after 2 minutes.
- On an open page and in `qa-browser check <file>` (many checks at once; without a file it says how), a wait for
  something on the page is 10 s at most, whatever `timeout` you pass. Page loads and `waitForFunction` keep theirs. So take
  names from the components, and read `NO MATCH` as a wrong locator, not a result. A locator that matches nothing on a
  page where nothing is left to happen fails after about a second; `qa-browser run` scripts wait as written.
- A check of `check` ends when no browser call of it has returned for 30 s, and at 90 s in any case; each line is printed
  as its check ends. A `run` script has 120 s in all. To wait for a page in a check, `settle(page)`: never count frames
  or wait on a timer inside the page.
- Neither has the logins of the `playwright` browser.
- To see pages at several widths, languages, themes or copies: `qa-browser shots <plan.json>` takes every picture in one
  go, checks each for errors and leaves a sheet per page to look at. Without a plan it prints the format.
