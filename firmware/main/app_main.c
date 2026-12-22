// Claude Code session monitor: receives the screen state from the service on the computer and shows it.
#include <inttypes.h>
#include <stdio.h>
#include <string.h>
#include "cJSON.h"
#include "display.h"
#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "link.h"
#include "model.h"
#include "net.h"
#include "nvs_flash.h"
#include "ui.h"

#define BRIGHTNESS_ON 100
#define BRIGHTNESS_DIM 8
#define DIM_AFTER_MS (30 * 60 * 1000)
#define HELLO_EVERY_MS 5000
#define QUIET_LINK_MS 30000

static const char *TAG = "app";

// Change everything below only while holding display_lock().
static int64_t service_offset_ms;   // service clock minus board clock
static bool have_service_time;
static int64_t last_message_ms;     // board clock
static int64_t last_activity_ms;
static bool dimmed;
static view_t *incoming;            // parsed view message, in PSRAM
static bool seen_view;              // a state has replaced the startup screen

static int64_t local_ms(void)
{
    return esp_timer_get_time() / 1000;
}

/** Why the board started. A crash or a watchdog reset means the firmware failed. */
static const char *reset_reason_text(void)
{
    switch (esp_reset_reason()) {
    case ESP_RST_POWERON:
        return "power-on";
    case ESP_RST_EXT:
        return "external reset";
    case ESP_RST_SW:
        return "software restart";
    case ESP_RST_PANIC:
        return "firmware crash";
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT:
        return "watchdog";
    case ESP_RST_DEEPSLEEP:
        return "wake from deep sleep";
    case ESP_RST_BROWNOUT:
        return "brownout";
    case ESP_RST_USB:
        return "USB reset";
    case ESP_RST_JTAG:
        return "JTAG reset";
    case ESP_RST_PWR_GLITCH:
        return "power glitch";
    case ESP_RST_CPU_LOCKUP:
        return "CPU lockup";
    default:
        return "unknown";
    }
}

static int64_t service_now_ms(void)
{
    return have_service_time ? local_ms() + service_offset_ms : 0;
}

static void wake(void)
{
    last_activity_ms = local_ms();
    if (dimmed) {
        dimmed = false;
        display_set_brightness(BRIGHTNESS_ON, 300);
    }
}

/** Sends a message to the service: over Wi-Fi if that link is up, otherwise over USB. */
static void send_to_service(const char *json)
{
    if (net_state() != NET_ONLINE || !net_send(json)) {
        link_send(json);
    }
}

static void send_dismiss(const char *session_id)
{
    char buf[96];
    snprintf(buf, sizeof(buf), "{\"t\":\"dismiss\",\"id\":\"%s\"}", session_id);
    send_to_service(buf);
}

static ui_link_t current_link(void)
{
    return net_state() == NET_ONLINE ? UI_LINK_WIFI : UI_LINK_USB;
}

/** A tap while the backlight is dimmed only wakes the screen. */
static bool touch_filter(void)
{
    bool was_dimmed = dimmed;
    wake();
    return was_dimmed;
}

/**
 * At the next restart, the bootloader rolls back firmware that arrived over the air, unless
 * the firmware has confirmed itself. We confirm it when the first state arrives from the
 * service: by then both the screen and the link work.
 */
static void confirm_firmware(void)
{
    esp_ota_img_states_t state;
    if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK
        && state == ESP_OTA_IMG_PENDING_VERIFY) {
        esp_ota_mark_app_valid_cancel_rollback();
        ESP_LOGI(TAG, "new firmware confirmed");
    }
}

static void on_message(const char *json, size_t len)
{
    int64_t t0 = esp_timer_get_time();
    cJSON *root = cJSON_ParseWithLength(json, len);
    if (!root) {
        ESP_LOGW(TAG, "message is not JSON");
        return;
    }
    msg_header_t header = model_parse_header(root);
    bool have_view = header.type == MSG_VIEW && model_parse_view(root, incoming);
    cJSON_Delete(root);
    if (header.type == MSG_UNKNOWN) {
        return;
    }

    int64_t t1 = esp_timer_get_time();
    display_lock(-1);
    bool first_view = have_view && !seen_view;
    int64_t t2 = esp_timer_get_time();
    if (header.now) {
        service_offset_ms = header.now - local_ms();
        have_service_time = true;
    }
    last_message_ms = local_ms();
    if (have_view) {
        seen_view = true;
        ui_show_view(incoming);
        if (incoming->has_alert || incoming->count > 0) {
            wake();
        }
    }
    ui_set_link(current_link(), last_message_ms, local_ms());
    display_unlock();
    if (first_view) {
        confirm_firmware();
    }
    int64_t t3 = esp_timer_get_time();
    if (t3 - t0 > 250000) {
        ESP_LOGW(TAG, "message of %u B: parse %d ms, wait for display %d ms, build %d ms", (unsigned)len,
                 (int)((t1 - t0) / 1000), (int)((t2 - t1) / 1000), (int)((t3 - t2) / 1000));
    }
}

static bool starts_with(const char *json, size_t len, const char *prefix)
{
    size_t n = strlen(prefix);
    return len >= n && strncmp(json, prefix, n) == 0;
}

/** Diagnostics: the reply to an info? request over USB. */
static void send_info(void)
{
    char net[200];
    net_summary(net, sizeof(net));
    char screen[256];
    display_lock(-1);
    ui_describe(screen, sizeof(screen));
    int64_t silent = last_message_ms ? (local_ms() - last_message_ms) / 1000 : -1;
    bool dim = dimmed;
    display_unlock();
    uint32_t render_us, flush_us;
    display_frame_stats(&render_us, &flush_us);
    uint32_t touches;
    int touch_x, touch_y;
    display_touch_stats(&touches, &touch_x, &touch_y);

    cJSON *info = cJSON_CreateObject();
    cJSON_AddStringToObject(info, "t", "info");
    cJSON_AddStringToObject(info, "fw", esp_app_get_description()->version);
    cJSON_AddNumberToObject(info, "uptime_s", (double)(local_ms() / 1000));
    cJSON_AddStringToObject(info, "reset", reset_reason_text());
    cJSON_AddStringToObject(info, "net", net);
    cJSON_AddStringToObject(info, "screen", screen);
    cJSON_AddNumberToObject(info, "silent_s", (double)silent);
    cJSON_AddBoolToObject(info, "dimmed", dim);
    cJSON_AddNumberToObject(info, "render_ms", render_us / 1000.0);
    cJSON_AddNumberToObject(info, "flush_ms", flush_us / 1000.0);
    cJSON_AddNumberToObject(info, "touches", touches);
    if (touches) {
        cJSON *point = cJSON_AddArrayToObject(info, "last_touch");
        cJSON_AddItemToArray(point, cJSON_CreateNumber(touch_x));
        cJSON_AddItemToArray(point, cJSON_CreateNumber(touch_y));
    }
    cJSON_AddNumberToObject(info, "heap_internal_kb", heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024);
    cJSON_AddNumberToObject(info, "heap_internal_min_kb", heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL) / 1024);
    cJSON_AddNumberToObject(info, "psram_kb", heap_caps_get_free_size(MALLOC_CAP_SPIRAM) / 1024);
    char *json = cJSON_PrintUnformatted(info);
    if (json) {
        link_send(json);
        cJSON_free(json);
    }
    cJSON_Delete(info);
}

/** Besides the state, USB also carries network settings: the board accepts them only over the cable. */
static void on_usb_message(const char *json, size_t len)
{
    if (starts_with(json, len, "{\"t\":\"info?\"")) {
        send_info();
        return;
    }
    if (starts_with(json, len, "{\"t\":\"config")) {
        cJSON *root = cJSON_ParseWithLength(json, len);
        const cJSON *t = cJSON_GetObjectItemCaseSensitive(root, "t");
        if (cJSON_IsString(t) && strcmp(t->valuestring, "config") == 0) {
            net_configure(root);
        }
        cJSON_Delete(root);
        char buf[320];
        net_describe(buf, sizeof(buf));
        link_send(buf);
        return;
    }
    on_message(json, len);
}

static const char *status_text(net_state_t net)
{
    switch (net) {
    case NET_NO_CONFIG:
        return "USB: waiting for the service; Wi-Fi is not set up";
    case NET_WIFI:
        return "Wi-Fi: connecting to the network…";
    case NET_SERVICE:
        return "Wi-Fi: connected, looking for the service…";
    case NET_ONLINE:
        return "Wi-Fi: service found";
    }
    return "";
}

static void send_hello(void)
{
    uint8_t mac[6] = { 0 };
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    char buf[224];
    snprintf(buf, sizeof(buf),
             "{\"t\":\"hello\",\"fw\":\"%s\",\"mac\":\"%02x:%02x:%02x:%02x:%02x:%02x\",\"link\":\"%s\",\"reset\":\"%s\"}",
             esp_app_get_description()->version, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5],
             net_state() == NET_ONLINE ? "wifi" : "usb", reset_reason_text());
    send_to_service(buf);
}

static void info_text(char *buf, size_t size)
{
    char net[200];
    net_summary(net, sizeof(net));
    uint32_t render_us, flush_us;
    display_frame_stats(&render_us, &flush_us);
    int64_t silent = last_message_ms ? (local_ms() - last_message_ms) / 1000 : -1;
    char usb[96];
    if (silent < 0) {
        snprintf(usb, sizeof(usb), "nothing from the service yet");
    } else {
        snprintf(usb, sizeof(usb), "last message from the service %d s ago", (int)silent);
    }
    snprintf(buf, size,
             "Firmware %s, up %d min, reset: %s\n%s\nLink: %s\n"
             "Frame: render %" PRIu32 " ms, send %" PRIu32 " ms\n"
             "Free memory: %u KB internal, %u KB PSRAM\nBacklight: %s",
             esp_app_get_description()->version, (int)(local_ms() / 60000), reset_reason_text(),
             net, usb, render_us / 1000, flush_us / 1000,
             (unsigned)(heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024),
             (unsigned)(heap_caps_get_free_size(MALLOC_CAP_SPIRAM) / 1024),
             dimmed ? "dimmed" : "full");
}

static void send_stats(void)
{
    uint32_t render_us, flush_us;
    display_frame_stats(&render_us, &flush_us);
    char buf[200];
    snprintf(buf, sizeof(buf),
             "{\"t\":\"log\",\"msg\":\"frame: render %" PRIu32 " ms, send %" PRIu32 " ms; free memory: %u KB internal, %u KB PSRAM\"}",
             render_us / 1000, flush_us / 1000,
             (unsigned)(heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024),
             (unsigned)(heap_caps_get_free_size(MALLOC_CAP_SPIRAM) / 1024));
    send_to_service(buf);
}

/** Runs once a second: the on-screen clock, the link indicator, the backlight, the hello to the service. */
static void housekeeping_task(void *arg)
{
    (void)arg;
    int64_t last_hello = 0;
    int64_t last_stats = 0;
    net_state_t last_net = NET_NO_CONFIG;
    net_state_t last_status_net = (net_state_t)-1;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        int64_t now = local_ms();

        net_state_t net = net_state();
        display_lock(-1);
        ui_set_link(current_link(), last_message_ms, now);
        ui_tick();
        if (!dimmed && !ui_is_busy() && now - last_activity_ms > DIM_AFTER_MS) {
            dimmed = true;
            display_set_brightness(BRIGHTNESS_DIM, 2000);
        }
        // Until a state arrives (for example, if the service sent it while the board was still
        // booting), ask for it with a hello every 5 s.
        bool quiet = !seen_view || last_message_ms == 0 || now - last_message_ms > QUIET_LINK_MS;
        display_unlock();

        if (net == NET_ONLINE && last_net != NET_ONLINE) {
            send_hello(); // over Wi-Fi the service sends the state on its own; the hello is for its log
        }
        last_net = net;
        // Send the first hello right after startup, even if a state has already arrived: it
        // carries the reset reason, so the service can log a firmware crash.
        if (last_hello == 0 || (quiet && now - last_hello >= HELLO_EVERY_MS)) {
            last_hello = now;
            send_hello();
        }
        if (!seen_view && net != last_status_net) {
            last_status_net = net;
            display_lock(-1);
            ui_set_status("Connecting to the service…", status_text(net));
            display_unlock();
        }
        if (!quiet && (last_stats == 0 || now - last_stats >= 10 * 60 * 1000)) {
            last_stats = now;
            send_stats();
        }
    }
}

void app_main(void)
{
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        err = nvs_flash_init();
    }
    ESP_ERROR_CHECK(err);

    incoming = heap_caps_calloc(1, sizeof(view_t), MALLOC_CAP_SPIRAM);
    ESP_ERROR_CHECK(display_init(touch_filter));

    const ui_callbacks_t callbacks = {
        .now_ms = service_now_ms,
        .dismiss = send_dismiss,
        .info = info_text,
    };
    display_lock(-1);
    ui_init(&callbacks);
    ui_set_status("Connecting to the service…", "USB: waiting for the service");
    display_unlock();
    display_set_brightness(BRIGHTNESS_ON, 400);
    last_activity_ms = local_ms();

    ESP_LOGI(TAG, "claude-monitor %s", esp_app_get_description()->version);
    link_usb_start(on_usb_message);
    net_start(on_message);
    xTaskCreatePinnedToCore(housekeeping_task, "housekeeping", 4096, NULL, 3, NULL, 0);
}
