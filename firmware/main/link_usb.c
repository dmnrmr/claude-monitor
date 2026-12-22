#include "link.h"

#include <errno.h>
#include <stdio.h>
#include <unistd.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "hal/usb_serial_jtag_ll.h"

#define LINE_MAX_BYTES (24 * 1024)

static const char *TAG = "link";
static link_handler_t on_message;

void link_send(const char *json)
{
    // A single printf call is not interleaved with log output, because stdout is protected by
    // a lock. The leading newline separates the message from any fragment left in the USB
    // buffer while the computer was not reading the port; without it, the fragment and the
    // message would merge into one line.
    printf("\n@%s\n", json);
    fflush(stdout);
    // Without the driver, the end-of-line flush of the USB buffer sometimes has no effect: if the
    // computer has not yet read the previous packet, the tail of the message stays in the
    // buffer until the board prints something else. As a result, replies to info? were lost and
    // touch events could be delayed. fsync waits for the computer to read the data (for up to
    // 50 ms) and flushes the buffer again.
    fsync(fileno(stdout));
}

/**
 * Reads the USB-Serial/JTAG console without the driver, so that log output does not block
 * when the computer is not reading the port. Without the driver, read() returns one byte at a
 * time and does not wait for data, so this task takes bytes straight from the FIFO (up to 64
 * at a time) and polls it itself: every 20 µs during a transfer, because the next USB packet
 * arrives almost immediately, and every 10 ms when the line is idle.
 */
static void rx_task(void *arg)
{
    (void)arg;
    char *line = heap_caps_malloc(LINE_MAX_BYTES, MALLOC_CAP_SPIRAM);
    size_t len = 0;
    bool overflow = false;
    uint8_t buf[64];
    int64_t last_data_us = 0;
    for (;;) {
        uint32_t n = usb_serial_jtag_ll_read_rxfifo(buf, sizeof(buf));
        if (n == 0) {
            int64_t idle_us = esp_timer_get_time() - last_data_us;
            if (idle_us < 2000) {
                esp_rom_delay_us(20);
            } else {
                vTaskDelay(pdMS_TO_TICKS(idle_us < 200000 ? 1 : 10));
            }
            continue;
        }
        last_data_us = esp_timer_get_time();
        for (uint32_t i = 0; i < n; i++) {
            char c = (char)buf[i];
            if (c == '\n' || c == '\r') {
                if (!overflow && len > 1 && line[0] == '@') {
                    line[len] = '\0';
                    on_message(line + 1, len - 1);
                } else if (overflow) {
                    ESP_LOGW(TAG, "line is too long, skipped");
                }
                len = 0;
                overflow = false;
            } else if (len < LINE_MAX_BYTES - 1) {
                line[len++] = c;
            } else {
                overflow = true;
            }
        }
    }
}

void link_usb_start(link_handler_t handler)
{
    on_message = handler;
    xTaskCreatePinnedToCore(rx_task, "link_usb", 6 * 1024, NULL, 5, NULL, 0);
}
