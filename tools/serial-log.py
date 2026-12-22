#!/usr/bin/env python3
"""Reads the board's log over USB for a given number of seconds and prints it line by line.

    tools/serial-log.py [seconds] [--reset]

--reset restarts the board through the RTS/DTR lines so that you can see the boot log.
Requires pyserial: run the script with the Python from the ESP-IDF environment (after
sourcing export.sh). While the script reads the port, the service must release it.
tools/flash.sh asks the service to do this automatically; for this script, send
POST /serial/release to the service's local port yourself.
"""
import glob
import sys
import time

import serial

seconds = float(next((a for a in sys.argv[1:] if not a.startswith('-')), 15))
ports = glob.glob('/dev/serial/by-id/usb-Espressif_USB_JTAG*')
if not ports:
    sys.exit('Board not found in /dev/serial/by-id')

port = serial.Serial()
port.port = ports[0]
port.baudrate = 115200
port.timeout = 0.2
# DTR and RTS stay asserted, as the kernel leaves them when it opens the port.
# The board is held in reset while RTS is asserted and DTR is not; with dtr=False, pyserial
# deasserts DTR before RTS and so resets the board every time it opens the port.
port.open()
if '--reset' in sys.argv:
    port.dtr = False    # RTS still asserted: EN is held low
    time.sleep(0.1)
    port.rts = False    # EN released; GPIO0 is left alone, so the board boots normally
deadline = time.monotonic() + seconds
buffer = b''
while time.monotonic() < deadline:
    buffer += port.read(4096)
    while b'\n' in buffer:
        line, buffer = buffer.split(b'\n', 1)
        print(line.decode('utf-8', 'replace').rstrip('\r'), flush=True)
if buffer:
    print(buffer.decode('utf-8', 'replace'), flush=True)
port.close()
