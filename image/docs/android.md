# Driving the Android emulator

- Drive it with `adb`: `adb install app.apk`, `adb shell am start -n <package>/<activity>`,
  `adb shell input tap <x> <y>` / `input text`, `adb exec-out screencap -p > shot.png`,
  `adb shell uiautomator dump /sdcard/ui.xml && adb pull /sdcard/ui.xml` to find elements.
- For scripted UI flows you can install Maestro (`brew install openjdk` first, then
  `curl -fsSL https://get.maestro.mobile.dev | bash`), or add a mobile MCP server for yourself
  (`claude mcp add mobile -- npx -y @mobilenext/mobile-mcp@latest`).
- The emulator's data lives in `~/.android`; `android-emulator wipe` starts it from a clean phone.
