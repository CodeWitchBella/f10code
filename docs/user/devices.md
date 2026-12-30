# Devices

Stream and interact with live iOS Simulators, Android Emulators, and physical Android devices right beside a thread.

## Open a device

Open the right panel in a project thread and choose **Device** (first-time setup starts the device hub and checks iOS/Android tools).

- Start a stopped device or attach to a running one; open additional devices via **+ → Device**.
- Click, drag, and type directly on the live screen; use the toolbar for Home, Back, Recents, rotate, power off, **3D view** (and fold/unfold on foldables), **Tools**, or **Float device over chat**.
- **Tools drawer**: Inspect the foreground app, toggle dark mode, text size, accessibility overlays, mock location, app permissions, iOS VoiceOver / test push notifications, and Android orientation / network toggles.
- Closing a tab stops streaming without powering off the device. Turn off **Settings → Devices → Use devices** to stop helper processes.

## Host prerequisites

Devices run on the environment's server machine (or an SSH/Simlock device host):

- **iOS Simulators**: macOS with Xcode.
- **Android Emulators**: Android SDK Platform-Tools, Android Emulator, Command-line Tools (latest), an AVD created in Android Studio, and `ffmpeg` with `libx264` on `PATH` (or `SERVE_EMU_FFMPEG`). Set `ANDROID_HOME` for custom SDK paths.
- **Physical Android devices**: SDK Platform-Tools only (no `ffmpeg`). Enable **USB debugging** (and **USB debugging (Security settings)** on Xiaomi devices), or pair wirelessly via `adb pair <addr>:<pairing-port>` then `adb connect <addr>:<port>`.

Restart the environment server after installing SDK tools or changing `PATH` / `SERVE_EMU_FFMPEG`.

On macOS and Windows, T3 Code requests the host GPU for smoother Android emulator graphics. If the emulator fails to start or shows a black screen, set `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS="-gpu auto"` on the host to restore automatic selection. Restart the environment server (for SSH devices, turn device support off and on), then power off and restart any running emulator.

## Agents and devices

Neither agents nor you can open devices in [VM threads](./vm-threads.md), the only threads F10 Code starts, yet.

## Remote connections

Device video streams through the environment server. Live video requires HTTPS or `localhost`—plain HTTP remote origins fall back to still images on iOS and disable video on Android (except Expo Simulators).

## SSH device hosts

Use simulators/emulators on another macOS or Linux machine (e.g., a Mac build host). From the Flatpak, [add its key](#from-the-flatpak) to that machine first:

1. Open **Settings → Devices → Add source → Machine over SSH** and enter an SSH alias or `user@host` (uses the environment server's SSH config/keys; no password prompts).
2. Run **Test connection** to verify SSH, Node.js 22.12+, npm, and SDK tools (Android on SSH hosts requires full SDK tools + `ffmpeg` for emulators).
3. First listing installs pinned device helpers on the SSH host.

### From the Flatpak

The [Flatpak](./flatpak.md#ssh) can't use your SSH keys or `~/.ssh/config`. It signs in with a key of its own, which **Settings → Devices** shows. Before you test the connection, add that key to `~/.ssh/authorized_keys` on the machine that runs the devices.

**The key gives F10 Code a full login there**, not just access to the devices: it can read and change whatever that account can. So does anything that takes over the app. Use a separate account on that machine, with only the SDK tools it needs. It is the same key the Flatpak uses for Git; removing it from `authorized_keys` ends the access.

- F10 Code trusts the machine's own key the first time it connects, and refuses it if it changes later. If you expected the change, for example after reinstalling the machine, remove the old key and test the connection again:

  ```bash
  ssh-keygen -f ~/.var/app/app.f10code.F10Code/data/f10/ssh/known_hosts -R mac.example
  ```

  Use the name or address you entered, without the user. With a port other than 22, write it as `'[mac.example]:2222'`. Your own `~/.ssh/known_hosts` doesn't matter here.

- Aliases from your `~/.ssh/config` don't work. Use `user@host`, or add the alias to the [app's SSH config for Git](./flatpak.md#ssh), which device hosts use too.
- F10 Code refuses this computer's own address. Don't add the key to your own account here: that would let anything that takes over the app out of its sandbox.

> Note: Remote simulators cannot reach `localhost` dev servers (like Metro) on your main host without port forwarding or a reachable network address.

## Simlock hosts

Connect to a [Simlock](https://incubator.callstack.com/simlock/) device pool (requires Simlock 0.9.0 or later with `capabilities.stream.enabled` and `capabilities.input.enabled`):

1. Enable **Settings → Devices → Use devices**.
2. Choose **Add source → Simlock pool** with an agent token (`simlock --gateway token create --role agent`) and an HTTPS gateway URL, such as one from Tailscale Serve (give each T3 server its own token; treat it like worker shell access).
3. Closing a device with **Return device to the pool** releases the lease; simulators and emulators are wiped. Toolbar tools/rotation/screenshots are unavailable in the UI.

### Enrolled phones and tablets

The enrolled phones and tablets that are ready on a connected, undrained worker appear in the list next to its simulators and emulators, marked **Physical**, one entry per model and OS version. Worker setup is covered in Simlock's [Use a real phone](https://incubator.callstack.com/simlock/docs/using-devices/agent-device#use-a-real-phone).

- A phone is not wiped when its lease ends. Simlock removes apps that weren't on the phone when it was enrolled, except App Store and TestFlight apps on an iPhone; settings, files, accounts, keychain items, and the data of every other app stay for whoever leases it next.
- A leased phone has no stop button in the device list. Open it and choose **Return device to the pool**.
- An iPhone's screen needs iOS 27 or later and a worker on Xcode 27 or later, and it takes no clicks or typing from the panel.

## Device tool updates

The T3 server manages the device tools automatically on itself and SSH hosts. Check versions in **Settings → Devices → Check versions**; update the remote T3 server to receive newer device tools.
