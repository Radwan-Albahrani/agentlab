# Browser checks of your own

Don't launch a Chrome per script: a fourth Chrome launched by scripts is refused.

- To use and try things on a page: `qa-browser page <name>` runs the code on its standard input against a page that
  stays open between steps, so a step takes a second and one that fails costs only itself (without a step it says how).
  The same check over many cases: `sweep` in a step runs them in a few tabs side by side. `qa-browser page <name> end`
  closes it.
- For what one open page can't do: `qa-browser run node <script>` waits for a free slot, first come first served, and
  puts the address of an open headless Chrome in `QA_BROWSER`: connect with
  `chromium.connectOverCDP(process.env.QA_BROWSER)`, open a context of your own and close it when done. A script is
  ended after 2 minutes.
- Neither has the logins of the `playwright` browser.
- To see pages at several widths, languages, themes or copies: `qa-browser shots <plan.json>` takes every picture in one
  go, checks each for errors and leaves a sheet per page to look at. Without a plan it prints the format.
