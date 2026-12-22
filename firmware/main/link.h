// The USB link to the service: JSON lines prefixed with @, sent over the board's console.
// The Wi-Fi link (net.c) carries the same messages over WebSocket.
#pragma once

#include <stddef.h>

/** Handles a message from the service: JSON without the prefix. Called from the link task. */
typedef void (*link_handler_t)(const char *json, size_t len);

void link_usb_start(link_handler_t handler);

/** Sends a message to the service (JSON on a single line). */
void link_send(const char *json);
