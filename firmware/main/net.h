// Wi-Fi and the WebSocket connection to the service. The settings are stored in NVS and
// arrive over USB in a {"t":"config", ...} message from tools/provision-wifi.sh.
#pragma once

#include <stdbool.h>
#include "cJSON.h"
#include "link.h"

typedef enum {
    NET_NO_CONFIG,      // network not configured
    NET_WIFI,           // connecting to Wi-Fi
    NET_SERVICE,        // Wi-Fi connected; looking up the service and connecting to it
    NET_ONLINE,         // WebSocket open
} net_state_t;

void net_start(link_handler_t handler);

/** Applies new settings from a config message: saves them and reconnects. */
void net_configure(const cJSON *msg);

/** Writes the settings (without secrets) and network state for the reply to {"t":"config?"}. */
void net_describe(char *buf, size_t size);

net_state_t net_state(void);

/** Writes a one- or two-line summary of the network state for the info screen, without secrets. */
void net_summary(char *buf, size_t size);

/** Sends a message over the WebSocket. Returns false if there is no connection. */
bool net_send(const char *json);
