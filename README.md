# Claude Monitor

A desk display for Claude Code. It shows the Claude Code sessions on your computer and your plan usage limits. When Claude needs your input, the screen gets your attention with a pulsing frame and an overlay that shows the question. The monitor runs on a Guition JC3248W535 board (ESP32-S3, 3.5-inch 480×320 touch display) or in a web page that shows the same screen. On a computer without the board, the monitor runs in the browser only.

Each computer runs its own copy of the service, which shows only that computer's sessions.

## What's inside

- `service/`: a Node service. It receives Claude Code hook events and status line updates, polls `claude agents --json` every 10 seconds, builds the screen state from them, and sends it to the board over USB or Wi-Fi (WebSocket) and to the web page.
- `service/web/`: the web version of the screen, the same screen as on the board.
- `firmware/`: the board firmware, built with ESP-IDF and LVGL.
- `sim/`: a simulator that renders the firmware screens to PNG on your computer.
- `tools/`: scripts that flash the board, install the service and the hooks, set up Wi-Fi, and restore the factory firmware.

[NOTES.md](NOTES.md) collects hardware details, measurements, and pitfalls.

## Requirements

- Node 24 or later.
- Claude Code with its command-line tool (`claude`) in `PATH`. The service uses it to read plan usage limits and to check the session list. Without it, the screen still works, but the limits stay unknown.
- For the board: Linux, ESP-IDF 5.5.7 in `~/esp/esp-idf-v5.5.7` to build the firmware, Python 3 for esptool, and membership in the group that owns the serial port (`uucp` on Arch Linux, `dialout` on Debian and Ubuntu). Log out and back in after you join the group.

## Installation

Run the scripts from the project folder as your own user, without sudo.

### Linux with the board

1. Install esptool into a virtual environment in the project folder:

   ```sh
   python3 -m venv .venv && .venv/bin/pip install esptool
   ```

   Then save a full copy of the factory flash so that you can restore it later, as described in [Factory firmware](#factory-firmware).

2. Flash the board. Connect it over USB and run:

   ```sh
   tools/flash.sh
   ```

   The script builds the firmware and writes it to the board. If the service is running, it releases the serial port while the script runs.

3. Install the service as a systemd user service:

   ```sh
   tools/install-service.sh
   ```

   The script installs the dependencies, saves the board's serial port in `~/.config/claude-monitor/config.json`, writes `~/.config/systemd/user/claude-monitor.service` with the paths for this computer, enables the service, and starts it. If the service is already installed, the script restarts it with the new code. To follow the log, run `journalctl --user -u claude-monitor -f`; to see only warnings and errors, run `journalctl --user -u claude-monitor -p warning`.

4. Install the hooks and the status line for all Claude Code sessions:

   ```sh
   tools/install-hooks.sh
   ```

   The script adds entries to `~/.claude/settings.json` and saves a copy of the previous file next to it. It leaves other hooks and an existing status line alone. To remove everything it added, run `tools/install-hooks.sh --remove`.

5. Optional: set up Wi-Fi so that the board can work without a cable to the computer and draw power from any USB charger. Open TCP port 47822 to your local network in the firewall, for example with UFW, and then send the network settings to the board:

   ```sh
   sudo ufw allow from 192.168.1.0/24 to any port 47822 proto tcp
   tools/provision-wifi.sh
   ```

   Use your own subnet in the firewall rule. The script asks for the network name and the password (the input stays hidden), or takes the password from NetworkManager with `--from-networkmanager`. The password goes to the board over USB and is never written to files or logs. To see the board's settings, run `tools/provision-wifi.sh --status`. The board finds the service by the computer's mDNS name (`<hostname>.local`) and falls back to the last known address. The Wi-Fi link has not been tested end to end yet, and over-the-air updates are not implemented.

The web version works on this computer too: <http://127.0.0.1:47821/>. See [Web version](#web-version).

### Linux without the board

1. Install the service as a systemd user service:

   ```sh
   tools/install-service.sh
   ```

   The script finds no board on USB, so it disables the board's Wi-Fi port (47822) by writing `"boardPort": 0` to `~/.config/claude-monitor/config.json`. To follow the log, run `journalctl --user -u claude-monitor -f`.

2. Install the hooks and the status line:

   ```sh
   tools/install-hooks.sh
   ```

3. Open <http://127.0.0.1:47821/> and click **Turn on** in the bar at the top of the page to get notifications.

If the computer is a server that you reach over SSH, for example from VS Code with Remote-SSH:

- Enable lingering for your user, or the service stops when your last session ends: `sudo loginctl enable-linger $USER`. The install script reminds you about it.
- Install the hooks on the server: in Remote-SSH mode, the Claude Code extension runs there.
- Open the page on your own computer through port forwarding. In VS Code, add port 47821 in the Ports panel and open the address that VS Code shows. In a terminal, run `ssh -N -L 47900:127.0.0.1:47821 <server>` and open <http://127.0.0.1:47900/>.

### macOS

1. Keep the project outside Documents, Desktop, and Downloads, for example in `~/projects/claude-monitor`: macOS does not let launchd services read those folders.

2. Install the service as a launchd user agent:

   ```sh
   tools/install-service.sh
   ```

   The script installs the dependencies, disables the board's Wi-Fi port in `~/.config/claude-monitor/config.json`, writes `~/Library/LaunchAgents/local.claude-monitor.plist`, and starts the service. Running the script again updates and restarts the service. The log is in `~/Library/Logs/claude-monitor.log`.

3. Install the hooks and the status line:

   ```sh
   tools/install-hooks.sh
   ```

4. Open <http://127.0.0.1:47821/> and click **Turn on** in the bar at the top of the page to get notifications.

### Uninstall

`tools/install-service.sh --remove` removes the service, and `tools/install-hooks.sh --remove` removes the hooks and the status line.

## The screen

- The normal view shows a bar for each limit (5-hour and weekly, plus the weekly Fable limit if your plan has one), cards for the sessions, and a footer with the connection status, the number of sessions, and the time.
- When Claude needs input (a permission request, a question, or a plan to approve), an overlay with a yellow frame appears on top. It shows the project, the command or the header of the question, and how many other sessions are waiting. A tap hides the overlay; if nobody answers, it comes back after 5 minutes. If you answer at the computer, the overlay closes by itself.
- When a session finishes its turn, a large green DONE overlay appears, or a red ERROR overlay if an API error ended the turn. It stays until you tap it or send a new prompt in that session, and the backlight stays on until then. In the list, a finished session stays for 30 minutes and then counts as inactive.
- If the turn has ended but background agents or commands are still running, the session shows the working icon with a check mark inside and a label such as "Background agent: …". If it is waiting for a timer (`/loop`, scheduled tasks), it shows a clock icon and a label such as "Wakes up at 14:37".
- Such a session continues on its own, so DONE does not appear yet. If the turn answered your prompt, a green REPLIED overlay appears instead. It shows what the session is still waiting for and, like DONE, stays until you tap it or send a new prompt in that session. A turn that the session starts on its own, for example when a background command finishes, does not bring up REPLIED. Once nothing is running or scheduled anymore, DONE appears as usual.
- With more than four sessions, the screen shows compact rows, one page at a time; a tap turns the page.
- With no sessions, the screen shows the limits as rings and the most recent session. After 30 minutes without sessions, the backlight dims; a tap or a new event restores full brightness.
- A long press opens a panel with board details: the firmware version, the network, the connection to the service, frame times, and free memory.

The labels are in English. Session titles come from Claude Code in the language of your conversation; the fonts cover Latin and Cyrillic.

## Web version

The page at <http://127.0.0.1:47821/> shows the same screen as the board, scaled to fill the window. A click works like a tap: it dismisses the overlay or turns the page. Esc, Enter, and Space also dismiss the overlay, and the Right Arrow, Down Arrow, and Page Down keys turn the page. An overlay dismissed on the page also disappears from the board, and the other way around.

Unlike the board, a browser window is usually covered by other windows, so the page uses three more ways to get your attention:

- A system notification when Claude needs input, replies, or finishes a turn while the browser window is not in focus. The browser asks for permission after you click **Turn on** in the bar at the top of the page. On macOS, also allow notifications for the browser itself in System Settings → Notifications. When the overlay is dismissed or you answer at the computer, the notification disappears by itself.
- The tab title, for example "Needs input · frontend".
- The color of the tab icon: yellow when Claude needs input, green when Claude has replied or finished, red after an error, and blue while sessions are working.

The page works best in its own window without tabs: in Chrome, install it as an app (use the install icon in the address bar or the browser menu); in Safari, choose File → Add to Dock. Notifications arrive only while the page is open.

The page opens only on the computer that runs the service, because the service accepts connections only from 127.0.0.1. To see the screen of another computer, use an SSH tunnel: `ssh -N -L 47900:127.0.0.1:47821 <host>`, and then open <http://127.0.0.1:47900/>. When the service is updated and restarted, an open page reloads itself.

## Limits

The service reads the 5-hour and weekly limits from the Claude Code status line. The VS Code extension does not run the status line, so if these limits have not been updated for 4 minutes, the service takes them from the `/usage` report, which it requests from Claude Code through the Agent SDK. The weekly Fable limit appears only in that report, so the service requests the report every 4 minutes even while the status line is active. The request does not call the model and uses no tokens.

The SDK method is experimental. To turn this source off, add `"usageFallback": false` to `~/.config/claude-monitor/config.json`; without the report, the service cannot get the Fable limit.

## Troubleshooting

- The debug page, <http://127.0.0.1:47821/debug>, shows the same screen, the event log (including the board's own log over USB), and the screen state as JSON.
- To get the board details over USB, run `curl http://127.0.0.1:47821/board/info`.
- If the board shows "no connection to the service", check that the service is running (`systemctl --user status claude-monitor`); for Wi-Fi, also check that port 47822 is open.
- To read the board log without the service, run `tools/serial-log.py 20 --reset` with the Python from the ESP-IDF environment.
- If the board restarted on its own and the service log has the warning "reset: firmware crash", run `tools/flash.sh coredump-info` to see where the firmware crashed.
- To manage the service on macOS, check it with `launchctl print gui/$(id -u)/local.claude-monitor`, restart it with `launchctl kickstart -k gui/$(id -u)/local.claude-monitor`, and read the log in `~/Library/Logs/claude-monitor.log`.
- If the page shows no notifications, check that the browser allows notifications for the page and, on macOS, that System Settings → Notifications allows them for the browser itself. Open the page at 127.0.0.1 or localhost: browsers do not allow notifications for other http addresses.

## Factory firmware

Save a full copy of the board's flash before you flash it for the first time. With the board connected over USB and the service stopped, run:

```sh
port=$(ls /dev/serial/by-id/usb-Espressif_USB_JTAG* | head -1)
mkdir -p backup
.venv/bin/esptool --chip esp32s3 --port "$port" read-flash 0 0x1000000 backup/JC3248W535-factory-16MB.bin
(cd backup && sha256sum JC3248W535-factory-16MB.bin > JC3248W535-factory-16MB.bin.sha256)
```

Read the flash a second time to another file and check that both copies have the same hash. Git ignores `backup/`. To restore the factory firmware, run:

```sh
tools/restore-factory.sh
```

The script checks the hash of the copy and asks for confirmation before it writes.

## Development

- To run the service tests: `cd service && npm test`.
- To build the firmware: `. ~/esp/esp-idf-v5.5.7/export.sh && idf.py -C firmware build`.
- To build the simulator, run `cmake -S sim -B sim/build -G Ninja && ninja -C sim/build` after `. ~/esp/esp-idf-v5.5.7/export.sh`, and then render a state with `sim/build/ui-sim sim/fixtures/normal.json frame.png`. Sample states are in `sim/fixtures/`.
- The web version of the screen lives in `service/web`; its layout, colors, and labels follow `firmware/components/ui/ui.c`. The service reads these files at startup: restart it after changes, and open pages reload themselves.
- To rebuild the fonts, run `tools/make-fonts.sh` (it needs `npx` and a `.venv` with fontTools and brotli). It builds the fonts for both the firmware and the web version (WOFF2 files in `service/web/fonts`).

The fonts are Inter and JetBrains Mono, licensed under the SIL Open Font License 1.1; the license texts are next to the font files.
