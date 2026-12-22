// Display, backlight, and touch. LVGL runs in its own task; other tasks may call it only
// between display_lock() and display_unlock().
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

/**
 * Called from the LVGL task on every new touch, before LVGL sees it.
 * Return true to swallow the touch (for example, when it only wakes the backlight).
 */
typedef bool (*display_touch_filter_t)(void);

esp_err_t display_init(display_touch_filter_t filter);

bool display_lock(int timeout_ms);
void display_unlock(void);

/** Sets the backlight brightness, 0–100%, with a smooth fade. */
void display_set_brightness(int percent, int fade_ms);

/** Reports how long the last full frame took to render and send to the display, in microseconds. */
void display_frame_stats(uint32_t *render_us, uint32_t *flush_us);

/** Reports the touch count since startup and the last touch position, in 480×320 image coordinates. */
void display_touch_stats(uint32_t *count, int *x, int *y);
