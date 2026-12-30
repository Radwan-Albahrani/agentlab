# Driving the Android emulator

- Testing while other chats may too: `android-emulator take` (`--wait` queues for room) gives you a phone of your own
  and prints its serial; `android-emulator give <serial>` stops and deletes it. It has no window. How many fit depends
  on the machine's free memory and on what its processor can carry right now; exit code 3 means no room, and `--wait`
  serves callers in order of arrival. `android-emulator room` says whether two could start now.
- With your own phone, name it on every call (`adb -s <serial>`, or `ANDROID_SERIAL` for Gradle and other tools), use
  a Metro port of your own, and run native builds as `android-emulator build-lock ./gradlew ...`, one at a time.
- A phone without `adb` use for about 30 minutes is taken back.
- The shared SDK (`/opt/android-sdk`) is read-only. When Gradle wants to add a part to it, set both `ANDROID_HOME` and
  `ANDROID_SDK_ROOT` to an SDK in your home (look for one there first).
- Drive it with `adb`: `adb install app.apk`, `adb shell am start -n <package>/<activity>`,
  `adb shell input tap <x> <y>` / `input text`, `adb exec-out screencap -p > shot.png`,
  `adb shell uiautomator dump /sdcard/ui.xml && adb pull /sdcard/ui.xml` to find elements.
- For scripted UI flows you can install Maestro (`brew install openjdk` first, then
  `curl -fsSL https://get.maestro.mobile.dev | bash`), or add a mobile MCP server for yourself
  (`claude mcp add mobile -- npx -y @mobilenext/mobile-mcp@latest`).
- The emulator's data lives in `~/.android`; `android-emulator wipe` starts it from a clean phone.

## A real phone

A person can offer a phone: turn on USB debugging, plug it into a computer once and run `adb tcpip 5555`, then give the
agent its address. The phone must be reachable from the agent's container, which runs `adb connect <address>:5555`
(again after the phone restarts: the person repeats `adb tcpip` first). The phone asks once to accept the container's
adb key; tick "always allow". Never give a container the adb server of the machine it runs on: that hands it every
device of that machine. The phone stays someone's: never restart it, never turn off its network, never remove or clear an
app you did not install, and undo every setting you change.
