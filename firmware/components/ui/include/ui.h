// Monitor screens built with LVGL, shared by the firmware and the simulator.
// Call every function with the LVGL lock held.
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "lvgl.h"
#include "model.h"

#define UI_WIDTH 480
#define UI_HEIGHT 320

typedef enum {
    UI_LINK_NONE,
    UI_LINK_USB,
    UI_LINK_WIFI,
} ui_link_t;

typedef struct {
    /** Current time on the service clock, ms since the epoch; 0 if not known yet. */
    int64_t (*now_ms)(void);
    /** A tap dismissed this session's overlay: needs input or an end-of-turn message. */
    void (*dismiss)(const char *session_id);
    /** Text for the info screen that a long press opens: version, network, addresses. */
    void (*info)(char *buf, size_t size);
} ui_callbacks_t;

void ui_init(const ui_callbacks_t *callbacks);

/** A new state from the service. */
void ui_show_view(const view_t *view);

/**
 * The link type and the time of the last message from the service (ms, board clock).
 * If no messages arrive for a while, the screen shows "no connection".
 */
void ui_set_link(ui_link_t link, int64_t last_message_ms, int64_t now_local_ms);

/** Startup screen: a title and a status line. The first ui_show_view hides it. */
void ui_set_status(const char *status, const char *detail);

/** Call once a second: relative times, countdowns, the clock. */
void ui_tick(void);

/** A tap outside the overlay: the next page of the list. Returns true if the page changed. */
bool ui_next_page(void);

/** Whether the screen shows active sessions or an overlay, so the backlight must stay on. */
bool ui_is_busy(void);

/** A short description of what is on the screen, for diagnostics over USB. */
void ui_describe(char *buf, size_t size);
