# Phone claims in a review's QA

The phone group is every claim about how a phone app (Android, or code it shares) looks or behaves. It is one group,
apart from the others, run on an Android phone by one QA child. Two children, each with a phone, a run name and half of
the claims, only when the phones run here and `android-emulator room` succeeds: a second phone can start now (with no
such command, or on a linked machine: one). A web copy or a JVM test is a fallback: report it as that, never as the
phone, and never skip the phone because of it.

## A stack is tested once, on its top

Ask GitHub whether the pull request is a layer of a stack: `gh api "repos/<owner>/<repo>/stacks?pull_request=<n>"`
(`pull_requests` run from the bottom to the top; nothing, or a 404, means no stack). The **top** is the highest open layer
above this one that changes the same phone app.

- **There is a top:** its phone claims are not run now. qa.md lists each with the result "⏭ tested with the stack, on
  #<top>". That is no missing evidence, no failure, no limitation and no reason to withhold approval: the "qa" verdict is
  what the other claims give, and "pass" when there are none.
- **Still run now:** a claim that is risky by itself (a crash, lost data, sign-in, payment), alone; and every claim of
  this layer when a person asked for a phone test of it in so many words.
- **This is the top:** also collect the phone claims of every open layer below, from their published QA comments and,
  where there is none, from their descriptions and diffs. Merge those about the same screen and state, and test them all
  in one run at this head. A failure is a finding of this review and names the layer it belongs to, by whose diff it is.

## Fewer, sharper claims

None is dropped; each is settled the cheapest honest way.

- What a unit test, a small script or the web copy settles honestly does not go to a phone (what is sent to an error
  service, the bytes of a file, how text is formatted). A phone is for what needs Android.
- Merge combinations into walks: one walk per state (light English, then dark Arabic) that settles every claim it passes.
- Test each claim first in the state most likely to break it. Other languages, themes and sizes only where the diff can
  make them differ; the report says which were not needed and why.

## Where it runs

1. A line `Phone QA: <environment>` in this repository's QA kit README names the machine that worked before. Try it
   first.
2. Here, when `android-emulator available` succeeds.
3. Else a linked machine of the same person: `t3_environment_links` (reachable ones), then `t3_project_list` with its
   `environmentId` for this repository. Start the child with `delegate_task`, `target.environmentId`,
   `target.projectId`, `isolation: "worktree"` and your other QA children's model settings. A noted machine that does
   not answer or has no emulator: look again.

A child that says "no emulator" moves you to the next machine. With none left, do what can be done here and mark the
phone claims "not run", with why. When a machine worked, write its `Phone QA:` line in the kit's README.

## When

Start it as soon as nothing blocks, together with the setup child; it needs no web copy. The 10-minute limit of the
other groups is not its limit: it has 45 minutes from when the app is on its phone, after which its open claims are "not
run", with why. Waiting for room comes on top, and so does the rare native build (an hour on a busy machine). Wait for
its report before review.json.

## What a child on a linked machine gets

It sees only your message and its own machine, so the message has all of this:

- The repository, PR number, full head and base commits.
- The phone claims, numbered, with how to reach each in the app.
- "Check `android-emulator available` first; when it fails, end at once with `no emulator` and why."
- "Work only in your own worktree, never the main checkout: fetch the PR's head and check it out there. Follow this
  machine's own instructions and QA kit for testing the app."
- "A finished build of another commit is good enough: a development build loads this PR's JavaScript. A QA kit picks the
  build itself; without one, take the exact match from `shared-build`, else the build there with the fewest native
  differences. Name the native modules, permissions or fonts it lacks, and mark only the claims that need those 'not
  run: needs a new build'. Start a build of your own only when `shared-build` has none for this app, the app can't
  start on the nearest one, or most claims need what it lacks. Then start it at once, in the background with no time
  limit on the command, prepare the rest meanwhile, and hand it to `shared-build`."
- "A kit starts its phone itself, so look for room first, in the background: go on when `android-emulator room 1`
  succeeds, or, where that is no command, when `pgrep -c qemu-system` says fewer than 2. Look every 30 seconds with no time
  limit, and prepare the rest meanwhile. More phones than the machine can carry make every test there slower."
- "If this machine has a QA kit for this app, use it as written, from its start command to its clean-up command, with a
  run name of your own where it takes one: it brings the phone, the API stub and the app's JavaScript. Set none of them
  up by hand. Go on by hand only when the kit fails twice, has none of this, or takes no run name and another run is
  using it, and say why in the report. By hand, warm
  the JavaScript bundle with the exact address the app asks for (the dev server's manifest names it); any other address
  builds a second bundle while the app shows a white screen."
- "Without a kit, take a phone of your own: `android-emulator take --wait` prints its serial. It waits in line until the
  machine can carry one more phone, which can be long: run it in the background with no time limit, and prepare the rest
  meanwhile. Use `adb -s <serial>` on every call, a Metro port of your own, and run a Gradle build as
  `android-emulator build-lock <command>`. At the end run `android-emulator give <serial>`, with the serial written out."
- "Merge the claims into walks, one walk per state (light English, then dark Arabic). Test each claim first in the state
  most likely to break it; other languages, themes and sizes only where the change can make them differ, and say which
  were not needed and why."
- "Only if `take` is not a command there (an older agentlab): up to two phone runs at a time, each with an emulator,
  AVD name and ports of its own. Take the first place that `mkdir /tmp/phone-qa-1` or `-2` gives you, once 10 GB
  is free inside the container's limit (`memory.max` less `memory.current` plus `inactive_file` of `memory.stat`, in
  `/sys/fs/cgroup`). Only while both are taken or memory is
  short, try again every few seconds, preparing the rest meanwhile (a folder older than two hours was left behind, so
  remove it). At the end stop only your emulator and `rmdir` your place."
- "Test on a phone made for this run (an emulator of its own), never one that was there before: its apps, data,
  sign-ins and snapshots are someone's. Never uninstall, clear or replace an app you did not install. Undo what you
  changed on the machine, such as a blocked network, before you stop the emulator."
- "Post nothing to GitHub or any chat. Change no product code. Use only local stubs and test accounts, never a real
  service. Remove what you made."
- "Write the claims as one check file for the kit's runner and run them in one go, then look at every screenshot. Drive
  the phone by hand only for what the check could not settle. Without a kit, still script the way to each screen."
- "A claim passes only when you used the app and LOOKED at the screen: pass, fail (steps and what happened), blocked
  or not run (why). A test or reading the code is not a pass."
- "Finish within 45 minutes of the app being on your phone, with what you have, and report the minutes each step took.
  Do the claims most likely to fail first, and stop when all are settled: the 45 minutes are a limit, not a plan."
- The pictures part below, word for word.
- The last line `(agentlab:review)`.

## Pictures

T3 carries no file back from a linked machine, so a picture travels as text. Keep it to the ones that prove a claim,
three at most. The child is told:

> For each picture: `convert shot.png -resize 320x -quality 30 <name>.webp` (6 KB at most; lower the quality until it
> fits), then end your report with one line per picture: `PICTURE <name>.webp <sha256sum> <base64 -w0>`.

Never retype the base64 yourself: a copy by hand comes out wrong. Once the child has reported, T3's own database here
holds its exact words. This writes each picture whose sha256 matches into your box folder:

```sh
python3 -I - <your box folder> <<'EOF'
import base64, hashlib, json, os, re, sqlite3, sys
db = os.path.expanduser(os.environ.get('T3CODE_HOME', '~/.t3')) + '/userdata/statev2.sqlite'
rows = sqlite3.connect(f'file:{db}?mode=ro', uri=True).execute(
    'select payload_json from orchestration_v2_projection_subagents where thread_id = ?',
    [os.environ['T3CODE_THREAD_ID']])
for (row,) in rows:
    report = json.loads(row).get('result') or ''
    for name, sha, data in re.findall(r'PICTURE ([\w-]+\.webp) ([0-9a-f]{64}) ([A-Za-z0-9+/=]+)', report):
        try:
            picture = base64.b64decode(data, validate=True)
        except ValueError:
            picture = b''
        ok = hashlib.sha256(picture).hexdigest() == sha
        if ok:
            open(os.path.join(sys.argv[1], name), 'wb').write(picture)
        print(name, len(picture), 'saved' if ok else 'BROKEN')
EOF
```

`BROKEN` (the child copied it wrong): ask it once to send that one again, smaller; else write that the picture did not
arrive and keep the claim's result. A child on this machine saves the screenshot into the box folder itself.

## What a phone run cannot show

iOS, the camera, real push, health data, sensors and blur speed on real hardware stay "not run", with one line on what
a person should check.
