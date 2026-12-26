# Hardware and implementation notes

## The board

- Guition JC3248W535: ESP32-S3 (QFN56) rev 0.2, 8 MB PSRAM (octal, 3.3 V), 16 MB flash (quad, manufacturer 0x68, device 0x4018), 40 MHz crystal.
- The USB port is the chip's built-in USB-Serial/JTAG controller (`303a:1001`). Its stable path is `/dev/serial/by-id/usb-Espressif_USB_JTAG_serial_debug_unit_<MAC>-if00`.
- On Linux the port belongs to root and the serial port group (`uucp` on Arch Linux, `dialout` on Debian and Ubuntu), mode 0660. Until the group membership takes effect in your login session, the scripts in `tools/` run esptool through `newgrp`.
- Display: an AXS15231B controller on QSPI, 320×480 in its native orientation; the monitor uses it in landscape, 480×320. Over QSPI the controller accepts only whole frames, sent as full-width strips from top to bottom, so the firmware rotates the image in software.
- Touch is part of the same controller: I2C, address 0x3B.
- The pins (`firmware/main/board.h`) match the V1.0 board schematic, the vendor demo, and the `guition/guition_boards` package: display on QSPI through SPI2, CS 45, SCK 47, D0–D3 21/48/40/39, TE 38, and no reset line (it is tied to EN); backlight on GPIO 1, active high through a MOSFET, where PWM works; touch SDA 4, SCL 8, INT 3, and no reset line.
- The controller cannot rotate the image in hardware (MADCTL MV): according to its documentation, 90° rotation works only up to 360 columns. Mirroring works.

## Factory firmware

- Save a full copy of the flash before you flash the board for the first time, as described in the README. Read it twice and compare the SHA-256 hashes: both copies must match. The copy goes to `backup/`, which git ignores.
- To restore it, run `tools/restore-factory.sh`.
- The factory partition table (Arduino):

  | Partition | Type | Subtype | Offset | Size |
  |---|---|---|---|---|
  | nvs | data | nvs | 0x9000 | 20 KB |
  | otadata | data | ota | 0xe000 | 8 KB |
  | app0 | app | ota_0 | 0x10000 | 2 MB |
  | app1 | app | ota_1 | 0x210000 | 2 MB |
  | ffat | data | fat | 0x410000 | 12,160 KB |
  | coredump | data | coredump | 0xff0000 | 64 KB |

## Our firmware

- ESP-IDF 5.5.7 in `~/esp/esp-idf-v5.5.7`, tools in `~/.espressif`. LVGL 9.6, driver `espressif/esp_lcd_axs15231b` 2.1.1.
- Partitions: two 4 MB OTA slots and a partition for core dumps (`firmware/partitions.csv`).
- Build: `. ~/esp/esp-idf-v5.5.7/export.sh && idf.py -C firmware build`. Flash: `tools/flash.sh` (the service releases the serial port while the script runs).
- You can check the screens without the board: the simulator in `sim/` renders a state from JSON to PNG with the same code as the firmware. Build it (cmake and ninja come from the ESP-IDF environment): `. ~/esp/esp-idf-v5.5.7/export.sh && cmake -S sim -B sim/build -G Ninja && ninja -C sim/build`. Run it: `sim/build/ui-sim sim/fixtures/normal.json frame.png`.
- Fonts: Inter and JetBrains Mono (OFL), with Latin and Cyrillic glyphs, because session titles come from Claude Code in the language of the conversation. `tools/make-fonts.sh` generates them.
- The display starts with the vendor's initialization sequence (`firmware/main/lcd_init_cmds.h`), not with the one built into the driver: every working project for this board uses the vendor's. A DISPON command is appended at the end: in driver 2.1.1, `esp_lcd_panel_disp_on_off(panel, true)` sends DISPOFF (a bug whose fix has not been merged yet), so the firmware never calls that function.
- The USB link works without the USB-Serial/JTAG driver, so logging does not block when nobody reads the port. Without the driver, though, `read()` returns one byte at a time, so the firmware reads the FIFO directly (`usb_serial_jtag_ll_read_rxfifo`), up to 64 bytes at once. With `read()` and a 1 ms pause, input ran at 1 KB/s.
- The service reads the port through `tty.ReadStream` rather than `fs.createReadStream`: the latter occupies a thread from the libuv pool, and on shutdown the service waited until the board sent something.
- While nobody reads the port, the board drops its output, but the first 64 bytes of a stuck line stay in the USB buffer and arrive first when the port is opened again. Without a line break at the end, such a fragment merges with the next message, and that message is lost. So the board starts every message with a line break, and the service looks for `@{` anywhere in a line.
- The port delivers bytes in chunks of any length, so a multibyte UTF-8 character, such as a Cyrillic letter, can arrive in two halves. The service assembles lines with `StringDecoder`; before that, "��" appeared in the text.
- The board is held in reset while RTS is asserted and DTR is not. The kernel asserts both lines at once when it opens the port, which is safe. But pyserial with `dtr=False` and `rts=False` deasserts DTR first and then RTS, which resets the board every time it opens the port. So `tools/serial-log.py` leaves the lines alone, and for `--reset` it deasserts DTR while RTS stays asserted.
- Board details over USB: `curl http://127.0.0.1:47821/board/info` returns the firmware version, the last reset reason, what is on the screen (the view or the open overlay, the limits with their bar colors, and the link state), frame times, the touch count, and free memory. A long press shows the firmware version, the network, frame times, and free memory on the screen too.
- On a crash, the firmware saves a core dump to the `coredump` partition, where it stays until the next crash. `tools/flash.sh coredump-info` reads it and decodes it against the sources (the service releases the port meanwhile). Every time the board starts, it immediately sends a hello message with the reset reason, so a crash shows up in the service log as a warning.
- USB-Serial/JTAG without the driver: flushing the buffer at the end of a line sometimes fails if the computer has not yet read the previous packet, and the tail of the message then waits for the board's next output. After every message the firmware calls `fsync`: ESP-IDF waits for the computer to read the data (at most 50 ms) and flushes the buffer again.
- LVGL deletes an animation together with an object only if that object is the animation's variable. So the animation variable is the frame object that holds the four strips, not the strips themselves. In the first version, the DONE animation changed the strips of a needs-input frame that had already been deleted, and the board crashed (LoadProhibited in `lv_obj_set_local_style_prop`).

## Limits

- The main source is the status line (`rate_limits`). The VS Code extension does not run it, so there is a fallback: the `get_usage` control request through the TypeScript Agent SDK (`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`; the SDK is pinned to 0.3.347). The service runs the installed `claude` without saving the session or loading any settings, and therefore without hooks; the model is never called.
- The response can lack the 5-hour window. The 5h row then shows "no data".
- The weekly Fable limit is not in the status line. It comes only in the `get_usage` response, where `rate_limits.model_scoped` (see `SDKControlGetUsageResponse` in the SDK's `sdk.d.ts`) lists the weekly limits of individual models, each with a `display_name` from the server (`Fable`). While the status line is active, the service still sends the request every 4 minutes, but takes only the Fable limit from the response. The Fable limit has its own update time, `limits.fable.updatedAt`, because it can go stale while the other two are up to date.
- Install the dependencies with `npm ci --omit=optional`; otherwise, the SDK installs its own copy of Claude Code, about 200 MB.

## Claude Code sessions

- Hooks report Claude's current folder (`cwd`), which changes when Claude runs `cd` into a subfolder. For example, a session started in `webshop` showed up as `cart` because by its first event Claude was already working in `src/components/cart`. The project on the screen is the folder where the session started. `claude agents --json` reports it, and before the first poll the service derives it from the transcript path: `~/.claude/projects/<start folder with every character except Latin letters and digits replaced by "-">/<id>.jsonl`.
- Since version 2.1.145, the Stop hook lists what is still running: `background_tasks` (each task has a `type`: `shell`, `subagent`, `monitor`, `workflow`, `teammate`, `cloud session`, or `MCP task`; a `status`; and a `description`) and `session_crons` (`schedule` is a cron expression in local time; one-time wake-ups have `recurring: false`). When a session continues on its own, on a schedule or after a background agent reports back, UserPromptSubmit fires. Tools inside an agent fire the same PreToolUse and PostToolUse hooks, with the `agent_id` and `agent_type` fields. Source: https://code.claude.com/docs/en/hooks.
- For the REPLIED overlay, the service needs to know whether a person started the turn. The Agent SDK types declare a `source` field in the UserPromptSubmit input for this (`user`, `sdk`, `system`, `loop_wakeup`, or `schedule_wakeup`), but Claude Code 2.1.358 does not send it to command hooks yet. Without it, the service goes by the text of the prompt. A report from a background command or agent starts with `<task-notification>`, a subagent's report in auto mode with `<agent-message from="…">`, and an autonomous `/loop` with `# Autonomous loop check`. Any other scheduled run submits the `prompt` that the Stop hook listed in `session_crons`, where it is clipped to 1000 characters. If the service does not recognize such a prompt, it treats the prompt as a person's and shows an extra REPLIED overlay.
- A background task's report can also arrive in the middle of a turn, and UserPromptSubmit fires then too. The turn still answers the person who started it.
- `claude agents --json` says nothing about background work or timers: it has only `status` (`busy`, `waiting`, or `idle`).

## Service

- In Node, `tty.ReadStream` (libuv) reopens the tty, puts the new file under the original descriptor number, and then works with another descriptor. The original number must be closed by hand when the stream closes; otherwise, every reopen of the port leaks a descriptor.

## Display fixes we have not needed yet

- A washed-out image: neither the driver nor the vendor sequence sends color inversion. Gamma and VCOM cannot be checked against public documentation. If the image still looks washed out, try the short ESPHome initialization (BBh, C1h 0x33, BBh), which keeps the factory values from OTP. Brightness depends only on the PWM on GPIO 1.
- Tearing: sending a frame (16–18 ms) takes almost as long as the panel refresh period (~16 ms), so animations can show a tear line. Syncing to the TE signal (GPIO 38), as in the Espressif `lcd_with_te` example, fixes it but limits the frame rate to about 31 fps. The firmware does not do this yet: other projects for this board work without TE.

## Web version

- The page reproduces `firmware/components/ui/ui.c` in HTML: the same pixel sizes, colors, fonts, and labels. `service/web/format.js` computes the labels and times, and the service tests check it. For every state in `sim/fixtures`, the page renders the same image as the simulator.
- Browser notifications work only in a secure context: http://127.0.0.1 and http://localhost count as secure, but the computer's network address does not. Safari and Chrome ask for permission only after a click, so the page has a bar with a Turn on button.
- The service reads the page files at startup and derives their version from their content. An open page checks the version every time it connects to the event stream and reloads if the version has changed.
- The page dismisses an overlay with a POST request that carries its own Origin header; the service rejects requests with any other Origin. The host name in the Host header must be 127.0.0.1 or localhost, with any port, so the page also works through an SSH tunnel.

## Computers without the board: macOS and Linux

- `tools/install-service.sh` writes a service file with this computer's paths: the path to node, the project folder, and PATH.
- launchd and systemd give a service only the system PATH, so the script adds the folders of node and `claude` to it.
- fnm provides node through a temporary folder (`fnm_multishells`) that disappears with the terminal. The script uses the `default` alias instead, or the real folder of that node version.
- macOS does not let launchd services read Documents, Desktop, or Downloads, so the project must live elsewhere.
- systemd user services run only while the user is logged in. On a server you reach over SSH, the service stops with the last session unless lingering is enabled (`loginctl enable-linger`).

## Measurements

- A hook through `curl`: 3.8 ms; through Python: 39 ms.
- `claude agents --json`: 42 ms and 104 MB while it runs.
- The Node service at idle: about 51 MB of memory.
- The board:
  - Sending a frame to the display (QSPI at 40 MHz, rotation in strips of 16 rows) takes 18 ms. Strips of 40 rows took 16 ms but used 31 KB more internal RAM.
  - A full redraw takes 40 ms for the needs-input overlay and 60 ms for eight sessions as rows. Rebuilding the screen for a new state takes 13–39 ms. An event reaches the screen in about 0.1 s.
  - The pulsing frame of the needs-input overlay is drawn as four strips along the edges, so each animation step redraws only the strips: 5 ms instead of the 40 ms it took when the frame of the whole overlay pulsed. Each step still takes 18 ms to send, because the panel accepts only whole frames.
  - A 32 KB instruction cache and a 64 KB data cache made drawing 1.5–1.8 times faster (with the default 16 KB and 32 KB, the list took 110 ms to draw) but used 48 KB of internal RAM. Moving the Wi-Fi and lwIP buffers to PSRAM and using 16-row strips won that memory back.
  - Free internal RAM: 115 KB at idle and at least 68 KB under load (without Wi-Fi connected); free PSRAM: 7.7 MB.
  - The DONE and ERROR overlays pulse with the same strip frame as the needs-input overlay; each animation step takes about 5 ms.
