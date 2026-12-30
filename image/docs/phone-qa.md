# Phone claims in a review's QA

The phone group is every claim about how a phone app (Android, or code it shares) looks or behaves: one group, one QA
child per phone (with two phones here, of the kit's or when `android-emulator room` succeeds, two take half each). A web
copy or JVM test is a fallback: report it as that, never as the phone, and never skip the phone because of it.

A child with the kit's phone reads the next two sections and nothing else.

## Every phone child

- Merge claims into walks, one walk per state (light English, then dark Arabic). Test each claim first in the state most
  likely to break it, other languages, themes and sizes only where the change can matter; say which you left out, and why.
- A claim passes only when you used the app and LOOKED: pass, fail (steps and what happened), blocked or not run (why).
  A test or reading the code is not a pass.
- Likeliest failures first; stop when all claims are settled. The limit is 45 minutes from when the app is on your phone:
  report what you have, with the minutes each step took.
- A real phone is someone's: never restart it, never turn off its network, never remove, clear or replace an app that
  neither you nor the kit installed. On any phone or machine, undo what you changed (settings, a blocked network).
- Post nothing to GitHub or any chat, change no product code, use only local stubs and test accounts, never a real
  service, and remove what you made.

## With the kit's phone

The QA kit's `phone/README.md` says how. No native build, no waiting for an emulator.

1. `phone/up.sh <pull request or head> <run name>` puts that head's app on the phone, stub up, signed in. Exit 3 (needs a
   native build), 4 (phone busy) or 5 (no phone): end at once, saying which. Another failure: once more, then end.
2. Use `phone/`'s `see`, `tap`, `type`, `shot`, `set` and `walk`. Save the screenshots that prove a claim into the box
   folder. A claim the README says this phone can't show is "not run".
3. `phone/down.sh <run name>` at the end, whatever happened.

## A stack is tested once, on its top

`gh api "repos/<owner>/<repo>/stacks?pull_request=<n>"` tells whether the pull request is a layer of a stack
(`pull_requests` run bottom to top; nothing, or a 404, means none). The **top** is the highest open layer above this one
that changes the same phone app.

- **There is a top:** don't run the phone claims now. qa.md lists each as "⏭ tested with the stack, on #<top>": no missing
  evidence, failure, limitation or reason to withhold approval. The "qa" verdict is what the other claims give, "pass"
  when there are none.
- **Still run now:** a claim risky by itself (a crash, lost data, sign-in, payment), alone; and every claim of this layer
  when a person asked for its phone test in so many words.
- **This is the top:** add the phone claims of every open layer below (from their QA comments, else descriptions and
  diffs), merge those about the same screen and state, and test them in one run at this head. A failure is a finding of
  this review, naming the layer whose diff it is.

## Fewer, sharper claims

None is dropped. What a unit test, a small script or the web copy settles honestly (what is sent to an error service, the
bytes of a file, how text is formatted) does not go to a phone: a phone is for what needs Android.

## Where it runs

1. The kit's phone here, when the repository's QA kit has `phone/`. Give the child the kit's folder, repository, PR
   number and head, the numbered claims with how to reach each, a run name, the box folder, and "read
   `/etc/agent/docs/phone-qa.md` up to the end of 'With the kit's phone'".
2. An emulator here, when `android-emulator available` succeeds.
3. A linked machine of the same person: `t3_environment_links` (reachable ones), `t3_project_list` with its
   `environmentId`, then `delegate_task` with `target.environmentId`, `target.projectId`, `isolation: "worktree"` and
   your other QA children's model settings.

The kit README's line `Phone QA: <here or environment>` says what worked (`here`: the kit's `phone/`); among linked
machines try that one first, and look again when it doesn't answer or has no emulator. Write the line when a place works.

A real phone here comes first, and the others only stand in for it. When the kit's README gives its own order, follow that;
else:

- **Busy (exit 4):** wait for it, up to 20 minutes more. Then one group at a time may run on the next place beside it.
- **Not reachable (exit 5), or the kit failed twice:** try once more after 2 minutes, then the next place; say so in qa.md.
- **Needs a native build (exit 3):** make it as the kit's README says and run the claims on the phone. When it says nothing
  about builds, the next place.

"No emulator" moves the group on at once. When the kit's phone ran, only what it can't show goes further. With no place left,
do what can be done here and mark the rest "not run", with why.

## When

Start as soon as nothing blocks, with the setup child; no web copy is needed. The other groups' 10-minute limit is not
its: it has its 45 minutes, then open claims are "not run", with why. Waiting for a phone and a rare native build (an
hour on a busy machine) come on top. Wait for its report before review.json.

## A child without the kit's phone

A linked machine's child sees only your message and that machine, so send all of this:

- Repository, PR number, full head and base commits, and the numbered claims with how to reach each.
- The section "Every phone child" and the pictures part below, word for word.
- "Check `android-emulator available` first; when it fails, end at once with `no emulator` and why."
- "Work only in your own worktree, never the main checkout: fetch the PR's head and check it out there. Follow this
  machine's instructions."
- "If this machine has a QA kit for this app, use it as written, start to clean-up, with a run name of your own: it
  brings the phone, API stub and JavaScript, so set none of them up by hand. With `phone/`, that is `phone/up.sh`, its README and `phone/down.sh`, and the
  build and emulator rules below are not for you. Go by hand only when the kit fails twice, lacks this, or takes no run
  name and is in use; say why."
- "A finished build of another commit will do: a development build loads this PR's JavaScript. Without a kit that picks
  one, take the exact match from `shared-build`, else its build with the fewest native differences; only claims that need
  what it lacks (name it) are 'not run: needs a new build'. Build only when `shared-build` has none, the app can't start on
  the nearest, or most claims need what it lacks: at once, in the background with no time limit, preparing the rest
  meanwhile, and hand it to `shared-build`."
- "Without a kit, `android-emulator take --wait` prints the serial of your own phone; it can wait long, so run it in the
  background with no time limit and prepare meanwhile. Use `adb -s <serial>` on every call, your own Metro port,
  `android-emulator build-lock <command>` for Gradle, and `android-emulator give <serial>` (written out) at the end."
- "A kit that starts an emulator needs room first: wait in the background, looking every 30 seconds with no time limit,
  for `android-emulator room 1` (without that command: `pgrep -c qemu-system` under 2). Too many phones slow every test."
- "Only where `take` is not a command (an older agentlab): two phone runs at most, each with its own emulator, AVD name
  and ports. Your place is what `mkdir /tmp/phone-qa-1` or `-2` gives you once 10 GB is free in the container's limit
  (`memory.max` less `memory.current` plus `inactive_file` of `memory.stat`, in `/sys/fs/cgroup`); retry every few seconds
  meanwhile preparing (a folder over two hours old was left behind: remove it). At the end stop only your emulator and
  `rmdir` your place."
- "Use a phone made for this run (an emulator of its own), never one that was there before: its apps, data, sign-ins and snapshots are someone's."
- "Write the claims as one check file for the kit's runner, run it in one go and look at every screenshot; drive by hand
  only what it couldn't settle. Without a kit, still script the way to each screen. By hand, warm the JavaScript bundle
  with the exact address the app asks for (the dev server's manifest names it): another builds a second bundle while the
  screen stays white."
- The last line `(agentlab:review)`.

## Pictures

T3 carries no file back from a linked machine, so a picture travels as text: only those that prove a claim, three at
most. The child is told:

> For each picture: `convert shot.png -resize 320x -quality 30 <name>.webp` (6 KB at most; lower the quality until it
> fits), then end your report with one line per picture: `PICTURE <name>.webp <sha256sum> <base64 -w0>`.

Never retype the base64: a copy by hand comes out wrong. Once the child has reported, T3's database here holds its exact
words; this writes each picture whose sha256 matches into your box folder:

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

`BROKEN` (copied wrong): ask once for that one again, smaller; else say the picture did not arrive and keep the claim's
result. A child on this machine saves its screenshot into the box folder itself.

## What a phone run cannot show

iOS, the camera, real push, health data, sensors and blur speed on real hardware are "not run", with one line on what a
person should check. The kit's real phone may show some: its `phone/README.md` says.
