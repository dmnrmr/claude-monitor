// Drives the AXS15231B display over QSPI and the backlight through LEDC, reads touch input
// over I2C, and runs LVGL in its own task.
//
// Over QSPI, the controller accepts only whole frames, sent as full-width strips from top to
// bottom (see the README of the esp_lcd_axs15231b component). LVGL therefore renders into a
// full frame buffer in PSRAM (DIRECT mode: only the areas that changed are redrawn), and on
// flush the frame is rotated, strip by strip in internal RAM, into the panel's native
// portrait orientation.
#include "display.h"

#include <string.h>
#include "board.h"
#include "driver/i2c_master.h"
#include "driver/ledc.h"
#include "esp_check.h"
#include "esp_heap_caps.h"
#include "esp_lcd_axs15231b.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_touch.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "lcd_init_cmds.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lvgl.h"

#define W 480                    // image width, landscape orientation
#define H 320
#define STRIP_ROWS 16            // panel rows per strip; 480 / 16 = 30 strips of 10 KB each
#define BACKLIGHT_BITS LEDC_TIMER_10_BIT
#define BACKLIGHT_MAX ((1 << 10) - 1)

static const char *TAG = "display";

static esp_lcd_panel_handle_t panel;
static esp_lcd_touch_handle_t touch;
static uint16_t *frame;          // 480×320 frame in PSRAM that LVGL renders into
static uint16_t *strips[2];      // 320×16 strips in internal RAM for DMA
static SemaphoreHandle_t lvgl_mutex;
static display_touch_filter_t touch_filter;
static uint32_t last_render_us;
static uint32_t last_flush_us;
static uint32_t touch_count;
static int touch_x = -1;
static int touch_y = -1;

// --- Backlight ---------------------------------------------------------------

static void backlight_init(void)
{
    const ledc_timer_config_t timer = {
        .speed_mode = LEDC_LOW_SPEED_MODE,
        .duty_resolution = BACKLIGHT_BITS,
        .timer_num = LEDC_TIMER_0,
        .freq_hz = 20000,
        .clk_cfg = LEDC_AUTO_CLK,
    };
    ESP_ERROR_CHECK(ledc_timer_config(&timer));
    const ledc_channel_config_t channel = {
        .gpio_num = BOARD_BACKLIGHT,
        .speed_mode = LEDC_LOW_SPEED_MODE,
        .channel = LEDC_CHANNEL_0,
        .timer_sel = LEDC_TIMER_0,
        .duty = BOARD_BACKLIGHT_ON ? 0 : BACKLIGHT_MAX,
        .flags.output_invert = !BOARD_BACKLIGHT_ON,
    };
    ESP_ERROR_CHECK(ledc_channel_config(&channel));
    ESP_ERROR_CHECK(ledc_fade_func_install(0));
}

void display_set_brightness(int percent, int fade_ms)
{
    if (percent < 0) {
        percent = 0;
    } else if (percent > 100) {
        percent = 100;
    }
    // The eye perceives brightness nonlinearly; squaring the percentage gives even steps
    // at low brightness.
    uint32_t duty = (uint32_t)(BACKLIGHT_MAX * percent * percent / 10000);
    if (fade_ms > 0) {
        ledc_set_fade_with_time(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, duty, fade_ms);
        ledc_fade_start(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, LEDC_FADE_NO_WAIT);
    } else {
        ledc_set_duty_and_update(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, duty, 0);
    }
}

// --- Frame transfer ----------------------------------------------------------

/** Fills one panel strip with rows y0…y0+STRIP_ROWS in native orientation, high byte first. */
static void rotate_strip(uint16_t *dst, int y0)
{
    for (int y = y0; y < y0 + STRIP_ROWS; y++) {
#if BOARD_ROTATION == 90
        // Panel row y is image column y, read from bottom to top.
        const uint16_t *src = frame + (H - 1) * W + y;
        for (int x = 0; x < BOARD_PANEL_W; x++) {
            *dst++ = __builtin_bswap16(*src);
            src -= W;
        }
#else
        // Panel row y is image column W-1-y, read from top to bottom.
        const uint16_t *src = frame + (W - 1 - y);
        for (int x = 0; x < BOARD_PANEL_W; x++) {
            *dst++ = __builtin_bswap16(*src);
            src += W;
        }
#endif
    }
}

/**
 * Sends the whole frame as strips from top to bottom. While DMA sends one strip, the CPU
 * rotates the next one. Before it issues the command for a new strip, the driver waits for
 * the previous transfer to finish, so two buffers are enough.
 */
static void send_frame(void)
{
    for (int i = 0, y = 0; y < BOARD_PANEL_H; i++, y += STRIP_ROWS) {
        uint16_t *strip = strips[i & 1];
        rotate_strip(strip, y);
        esp_lcd_panel_draw_bitmap(panel, 0, y, BOARD_PANEL_W, y + STRIP_ROWS, strip);
    }
}

static void flush_cb(lv_display_t *disp, const lv_area_t *area, uint8_t *px_map)
{
    (void)area;
    (void)px_map;
    if (lv_display_flush_is_last(disp)) {
        int64_t start = esp_timer_get_time();
        send_frame();
        last_flush_us = (uint32_t)(esp_timer_get_time() - start);
    }
    lv_display_flush_ready(disp);
}

// --- Touch -------------------------------------------------------------------

static void touch_read_cb(lv_indev_t *indev, lv_indev_data_t *data)
{
    (void)indev;
    static bool touching;
    static bool swallowed;

    esp_lcd_touch_point_data_t point = { 0 };
    uint8_t count = 0;
    esp_lcd_touch_read_data(touch);
    esp_lcd_touch_get_data(touch, &point, &count, 1);
    if (count == 0) {
        touching = false;
        swallowed = false;
        data->state = LV_INDEV_STATE_RELEASED;
        return;
    }
#if BOARD_ROTATION == 90
    int x = point.y;
    int y = H - 1 - point.x;
#else
    int x = W - 1 - point.y;
    int y = point.x;
#endif
    if (!touching) {
        touching = true;
        touch_count++;
        touch_x = x;
        touch_y = y;
        swallowed = touch_filter && touch_filter();
    }
    if (swallowed) {
        data->state = LV_INDEV_STATE_RELEASED;
        return;
    }
    data->point.x = x;
    data->point.y = y;
    data->state = LV_INDEV_STATE_PRESSED;
}

// --- LVGL task ---------------------------------------------------------------

static uint32_t tick_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

bool display_lock(int timeout_ms)
{
    TickType_t ticks = timeout_ms < 0 ? portMAX_DELAY : pdMS_TO_TICKS(timeout_ms);
    return xSemaphoreTakeRecursive(lvgl_mutex, ticks) == pdTRUE;
}

void display_unlock(void)
{
    xSemaphoreGiveRecursive(lvgl_mutex);
}

void display_frame_stats(uint32_t *render_us, uint32_t *flush_us)
{
    *render_us = last_render_us;
    *flush_us = last_flush_us;
}

void display_touch_stats(uint32_t *count, int *x, int *y)
{
    *count = touch_count;
    *x = touch_x;
    *y = touch_y;
}

static void lvgl_task(void *arg)
{
    (void)arg;
    for (;;) {
        uint32_t wait = 30;
        if (display_lock(-1)) {
            int64_t start = esp_timer_get_time();
            uint32_t flush_before = last_flush_us;
            wait = lv_timer_handler();
            uint32_t spent = (uint32_t)(esp_timer_get_time() - start);
            if (last_flush_us != flush_before || spent > 2000) {
                last_render_us = spent > last_flush_us ? spent - last_flush_us : spent;
            }
            display_unlock();
        }
        if (wait < 5) {
            wait = 5;
        } else if (wait > 30) {
            wait = 30;
        }
        vTaskDelay(pdMS_TO_TICKS(wait));
    }
}

// --- Initialization ----------------------------------------------------------

static esp_err_t lcd_init(void)
{
    const spi_bus_config_t bus = AXS15231B_PANEL_BUS_QSPI_CONFIG(
        BOARD_LCD_SCK, BOARD_LCD_D0, BOARD_LCD_D1, BOARD_LCD_D2, BOARD_LCD_D3,
        BOARD_PANEL_W * STRIP_ROWS * sizeof(uint16_t));
    ESP_RETURN_ON_ERROR(spi_bus_initialize(BOARD_LCD_HOST, &bus, SPI_DMA_CH_AUTO), TAG, "QSPI bus init failed");

    esp_lcd_panel_io_handle_t io = NULL;
    esp_lcd_panel_io_spi_config_t io_config = AXS15231B_PANEL_IO_QSPI_CONFIG(BOARD_LCD_CS, NULL, NULL);
    io_config.pclk_hz = BOARD_LCD_PCLK_HZ;
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)BOARD_LCD_HOST, &io_config, &io), TAG, "panel IO init failed");

    const axs15231b_vendor_config_t vendor = {
        .init_cmds = lcd_init_cmds,
        .init_cmds_size = sizeof(lcd_init_cmds) / sizeof(lcd_init_cmds[0]),
        .flags = { .use_qspi_interface = 1 },
    };
    const esp_lcd_panel_dev_config_t panel_config = {
        .reset_gpio_num = BOARD_LCD_RST,
        .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB,
        .bits_per_pixel = 16,
        .vendor_config = (void *)&vendor,
    };
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_axs15231b(io, &panel_config, &panel), TAG, "panel driver init failed");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_reset(panel), TAG, "panel reset failed");
    // The init sequence itself turns on the display (DISPON) because esp_lcd_panel_disp_on_off()
    // has inverted logic in this driver version; see lcd_init_cmds.h.
    ESP_RETURN_ON_ERROR(esp_lcd_panel_init(panel), TAG, "panel init failed");
    return ESP_OK;
}

static esp_err_t touch_init(void)
{
    i2c_master_bus_handle_t bus = NULL;
    const i2c_master_bus_config_t bus_config = {
        .i2c_port = I2C_NUM_0,
        .sda_io_num = BOARD_TOUCH_SDA,
        .scl_io_num = BOARD_TOUCH_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    ESP_RETURN_ON_ERROR(i2c_new_master_bus(&bus_config, &bus), TAG, "I2C bus init failed");

    esp_lcd_panel_io_handle_t io = NULL;
    esp_lcd_panel_io_i2c_config_t io_config = ESP_LCD_TOUCH_IO_I2C_AXS15231B_CONFIG_EX(BOARD_TOUCH_I2C_HZ);
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_i2c(bus, &io_config, &io), TAG, "touch IO init failed");

    const esp_lcd_touch_config_t config = {
        .x_max = BOARD_PANEL_W,
        .y_max = BOARD_PANEL_H,
        .rst_gpio_num = BOARD_TOUCH_RST,
        .int_gpio_num = GPIO_NUM_NC,
    };
    return esp_lcd_touch_new_i2c_axs15231b(io, &config, &touch);
}

esp_err_t display_init(display_touch_filter_t filter)
{
    touch_filter = filter;
    backlight_init();

    frame = heap_caps_aligned_calloc(64, W * H, sizeof(uint16_t), MALLOC_CAP_SPIRAM);
    for (int i = 0; i < 2; i++) {
        strips[i] = heap_caps_malloc(BOARD_PANEL_W * STRIP_ROWS * sizeof(uint16_t), MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    }
    if (!frame || !strips[0] || !strips[1]) {
        ESP_LOGE(TAG, "not enough memory for the frame buffer");
        return ESP_ERR_NO_MEM;
    }

    ESP_RETURN_ON_ERROR(lcd_init(), TAG, "display init failed");
    send_frame(); // black frame before the backlight comes on, so that no garbage shows

    esp_err_t touch_err = touch_init();
    if (touch_err != ESP_OK) {
        ESP_LOGW(TAG, "touch is unavailable: %s", esp_err_to_name(touch_err));
    }

    lvgl_mutex = xSemaphoreCreateRecursiveMutex();
    lv_init();
    lv_tick_set_cb(tick_ms);
    lv_display_t *disp = lv_display_create(W, H);
    lv_display_set_color_format(disp, LV_COLOR_FORMAT_RGB565);
    lv_display_set_buffers(disp, frame, NULL, W * H * sizeof(uint16_t), LV_DISPLAY_RENDER_MODE_DIRECT);
    lv_display_set_flush_cb(disp, flush_cb);

    if (touch) {
        lv_indev_t *indev = lv_indev_create();
        lv_indev_set_type(indev, LV_INDEV_TYPE_POINTER);
        lv_indev_set_read_cb(indev, touch_read_cb);
    }

    xTaskCreatePinnedToCore(lvgl_task, "lvgl", 12 * 1024, NULL, 4, NULL, 1);
    return ESP_OK;
}
