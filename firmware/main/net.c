#include "net.h"

#include <stdio.h>
#include <string.h>
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_websocket_client.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/inet.h"
#include "lwip/netdb.h"
#include "mdns.h"
#include "nvs.h"

#define NVS_NAMESPACE "net"
#define RX_MAX (24 * 1024)
#define DEFAULT_HOST "" // tools/provision-wifi.sh sets the host; by default, the computer's <hostname>.local
#define DEFAULT_PORT 47822
#define WS_FAILURES_BEFORE_RESOLVE 3

#define EV_GOT_IP BIT0
#define EV_RECONFIGURE BIT1
#define EV_WS_FAILED BIT2

typedef struct {
    char ssid[33];
    char password[65];
    char host[64];
    uint16_t port;
    char token[80];
    char last_ip[16];     // last known service address, in case mDNS does not answer
} net_config_t;

static const char *TAG = "net";
static net_config_t config;
static link_handler_t on_message;
static esp_websocket_client_handle_t client;
static SemaphoreHandle_t client_lock;
static EventGroupHandle_t events;
static esp_timer_handle_t reconnect_timer;
static volatile net_state_t state = NET_NO_CONFIG;
static char *rx_buf;
static int ws_failures;
static int wifi_backoff_ms = 1000;
static char board_ip[16];
static char service_ip[16];

// --- Settings in NVS -----------------------------------------------------------

static void load_str(nvs_handle_t h, const char *key, char *dst, size_t size)
{
    size_t len = size;
    if (nvs_get_str(h, key, dst, &len) != ESP_OK) {
        dst[0] = '\0';
    }
}

static void config_load(void)
{
    memset(&config, 0, sizeof(config));
    strlcpy(config.host, DEFAULT_HOST, sizeof(config.host));
    config.port = DEFAULT_PORT;
    nvs_handle_t h;
    if (nvs_open(NVS_NAMESPACE, NVS_READONLY, &h) != ESP_OK) {
        return;
    }
    load_str(h, "ssid", config.ssid, sizeof(config.ssid));
    load_str(h, "password", config.password, sizeof(config.password));
    load_str(h, "token", config.token, sizeof(config.token));
    load_str(h, "last_ip", config.last_ip, sizeof(config.last_ip));
    char host[sizeof(config.host)];
    load_str(h, "host", host, sizeof(host));
    if (host[0]) {
        strlcpy(config.host, host, sizeof(config.host));
    }
    uint16_t port = 0;
    if (nvs_get_u16(h, "port", &port) == ESP_OK && port) {
        config.port = port;
    }
    nvs_close(h);
}

static void config_save(void)
{
    nvs_handle_t h;
    if (nvs_open(NVS_NAMESPACE, NVS_READWRITE, &h) != ESP_OK) {
        ESP_LOGE(TAG, "NVS is unavailable; settings were not saved");
        return;
    }
    nvs_set_str(h, "ssid", config.ssid);
    nvs_set_str(h, "password", config.password);
    nvs_set_str(h, "token", config.token);
    nvs_set_str(h, "host", config.host);
    nvs_set_u16(h, "port", config.port);
    nvs_set_str(h, "last_ip", config.last_ip);
    nvs_commit(h);
    nvs_close(h);
}

// --- Wi-Fi --------------------------------------------------------------------

static void wifi_apply_config(void)
{
    wifi_config_t wc = { 0 };
    strlcpy((char *)wc.sta.ssid, config.ssid, sizeof(wc.sta.ssid));
    strlcpy((char *)wc.sta.password, config.password, sizeof(wc.sta.password));
    wc.sta.threshold.authmode = config.password[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
    wc.sta.pmf_cfg.capable = true;
    wc.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
    wc.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
    esp_wifi_set_config(WIFI_IF_STA, &wc);
}

static void reconnect_cb(void *arg)
{
    (void)arg;
    if (config.ssid[0]) {
        esp_wifi_connect();
    }
}

static void on_wifi_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        if (config.ssid[0]) {
            esp_wifi_connect();
        }
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        const wifi_event_sta_disconnected_t *d = data;
        board_ip[0] = '\0';
        xEventGroupClearBits(events, EV_GOT_IP);
        if (config.ssid[0]) {
            ESP_LOGW(TAG, "Wi-Fi: disconnected, reason %d, retrying in %d s", d->reason, wifi_backoff_ms / 1000);
            state = NET_WIFI;
            esp_timer_stop(reconnect_timer);
            esp_timer_start_once(reconnect_timer, (uint64_t)wifi_backoff_ms * 1000);
            wifi_backoff_ms = wifi_backoff_ms * 2 > 30000 ? 30000 : wifi_backoff_ms * 2;
        }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        const ip_event_got_ip_t *e = data;
        snprintf(board_ip, sizeof(board_ip), IPSTR, IP2STR(&e->ip_info.ip));
        ESP_LOGI(TAG, "Wi-Fi: board address %s", board_ip);
        wifi_backoff_ms = 1000;
        if (state != NET_ONLINE) {
            state = NET_SERVICE;
        }
        xEventGroupSetBits(events, EV_GOT_IP);
    }
}

static void wifi_reconfigure(void)
{
    esp_wifi_disconnect();
    wifi_apply_config();
    if (config.ssid[0]) {
        state = NET_WIFI;
        wifi_backoff_ms = 1000;
        esp_wifi_connect();
    } else {
        state = NET_NO_CONFIG;
    }
}

// --- Finding the service -------------------------------------------------------

static bool resolve(char *ip, size_t size)
{
    size_t n = strlen(config.host);
    if (n == 0) {
        ESP_LOGW(TAG, "service host is not set: run tools/provision-wifi.sh");
    } else if (n > 6 && strcmp(config.host + n - 6, ".local") == 0) {
        char name[sizeof(config.host)];
        memcpy(name, config.host, n - 6);
        name[n - 6] = '\0';
        esp_ip4_addr_t addr = { 0 };
        if (mdns_query_a(name, 3000, &addr) == ESP_OK && addr.addr) {
            snprintf(ip, size, IPSTR, IP2STR(&addr));
            return true;
        }
        ESP_LOGW(TAG, "mDNS: %s did not answer", config.host);
    } else {
        const struct addrinfo hints = { .ai_family = AF_INET, .ai_socktype = SOCK_STREAM };
        struct addrinfo *res = NULL;
        if (getaddrinfo(config.host, NULL, &hints, &res) == 0 && res) {
            const struct sockaddr_in *sin = (const struct sockaddr_in *)res->ai_addr;
            inet_ntoa_r(sin->sin_addr, ip, size);
            freeaddrinfo(res);
            return true;
        }
        ESP_LOGW(TAG, "DNS: %s not found", config.host);
    }
    if (config.last_ip[0]) {
        ESP_LOGI(TAG, "trying the last known service address %s", config.last_ip);
        strlcpy(ip, config.last_ip, size);
        return true;
    }
    return false;
}

// --- WebSocket ------------------------------------------------------------------

static void on_ws_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    (void)base;
    const esp_websocket_event_data_t *e = data;
    switch (id) {
    case WEBSOCKET_EVENT_CONNECTED:
        ESP_LOGI(TAG, "connected to the service: %s:%u", service_ip, config.port);
        state = NET_ONLINE;
        ws_failures = 0;
        if (strcmp(config.last_ip, service_ip) != 0) {
            strlcpy(config.last_ip, service_ip, sizeof(config.last_ip));
            config_save();
        }
        break;
    case WEBSOCKET_EVENT_DISCONNECTED:
    case WEBSOCKET_EVENT_CLOSED:
    case WEBSOCKET_EVENT_ERROR:
        if (state == NET_ONLINE) {
            ESP_LOGW(TAG, "lost the connection to the service");
            state = NET_SERVICE;
        }
        if (id == WEBSOCKET_EVENT_ERROR && e && e->error_handle.esp_ws_handshake_status_code == 401) {
            ESP_LOGE(TAG, "the service rejected the token");
        }
        if (++ws_failures >= WS_FAILURES_BEFORE_RESOLVE) {
            xEventGroupSetBits(events, EV_WS_FAILED);
        }
        break;
    case WEBSOCKET_EVENT_DATA:
        if (e->op_code != 0x1 && e->op_code != 0x0) {
            break; // text frames only: the client handles pings and close frames itself
        }
        if (e->payload_len <= 0 || e->payload_len >= RX_MAX) {
            break;
        }
        if (e->payload_offset + e->data_len <= e->payload_len) {
            memcpy(rx_buf + e->payload_offset, e->data_ptr, e->data_len);
        }
        if (e->payload_offset + e->data_len >= e->payload_len) {
            rx_buf[e->payload_len] = '\0';
            on_message(rx_buf, (size_t)e->payload_len);
        }
        break;
    default:
        break;
    }
}

static void client_start(const char *ip)
{
    char uri[48];
    char headers[sizeof(config.token) + 32];
    snprintf(uri, sizeof(uri), "ws://%s:%u/", ip, config.port);
    snprintf(headers, sizeof(headers), "Authorization: Bearer %s\r\n", config.token);
    const esp_websocket_client_config_t ws = {
        .uri = uri,
        .headers = headers,
        .reconnect_timeout_ms = 5000,
        .network_timeout_ms = 10000,
        .buffer_size = 4096,
        .task_stack = 6144,
        .ping_interval_sec = 15,
        .pingpong_timeout_sec = 45,
    };
    strlcpy(service_ip, ip, sizeof(service_ip));
    ws_failures = 0;
    xSemaphoreTake(client_lock, portMAX_DELAY);
    client = esp_websocket_client_init(&ws);
    if (client) {
        esp_websocket_register_events(client, WEBSOCKET_EVENT_ANY, on_ws_event, NULL);
        esp_websocket_client_start(client);
    }
    xSemaphoreGive(client_lock);
    ESP_LOGI(TAG, "connecting to the service at %s", uri);
}

static void client_stop(void)
{
    xSemaphoreTake(client_lock, portMAX_DELAY);
    if (client) {
        esp_websocket_client_destroy(client);
        client = NULL;
    }
    xSemaphoreGive(client_lock);
    if (state == NET_ONLINE) {
        state = NET_SERVICE;
    }
}

static void net_task(void *arg)
{
    (void)arg;
    for (;;) {
        EventBits_t bits = xEventGroupWaitBits(events, EV_GOT_IP | EV_RECONFIGURE, pdFALSE, pdFALSE, portMAX_DELAY);
        if (bits & EV_RECONFIGURE) {
            xEventGroupClearBits(events, EV_RECONFIGURE);
            wifi_reconfigure();
            continue;
        }
        if (!config.token[0]) {
            ESP_LOGW(TAG, "no service token: waiting for settings");
            xEventGroupWaitBits(events, EV_RECONFIGURE, pdFALSE, pdFALSE, portMAX_DELAY);
            continue;
        }
        char ip[16];
        if (!resolve(ip, sizeof(ip))) {
            xEventGroupWaitBits(events, EV_RECONFIGURE, pdFALSE, pdFALSE, pdMS_TO_TICKS(10000));
            continue;
        }
        client_start(ip);
        for (;;) {
            bits = xEventGroupWaitBits(events, EV_WS_FAILED | EV_RECONFIGURE, pdFALSE, pdFALSE, pdMS_TO_TICKS(1000));
            if ((bits & (EV_WS_FAILED | EV_RECONFIGURE)) || !(xEventGroupGetBits(events) & EV_GOT_IP)) {
                break;
            }
        }
        xEventGroupClearBits(events, EV_WS_FAILED);
        client_stop();
    }
}

// --- Public interface ------------------------------------------------------------

void net_start(link_handler_t handler)
{
    on_message = handler;
    config_load();
    rx_buf = heap_caps_malloc(RX_MAX, MALLOC_CAP_SPIRAM);
    events = xEventGroupCreate();
    client_lock = xSemaphoreCreateMutex();

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_t *netif = esp_netif_create_default_wifi_sta();
    esp_netif_set_hostname(netif, "claude-monitor");

    const wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_wifi_event, NULL, NULL));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_wifi_event, NULL, NULL));
    const esp_timer_create_args_t timer = { .callback = reconnect_cb, .name = "wifi_retry" };
    ESP_ERROR_CHECK(esp_timer_create(&timer, &reconnect_timer));

    // Our own NVS namespace stores the password; the Wi-Fi driver does not need its own copy.
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    wifi_apply_config();
    state = config.ssid[0] ? NET_WIFI : NET_NO_CONFIG;
    ESP_ERROR_CHECK(esp_wifi_start());
    // No power saving: the screen must receive events without delay.
    esp_wifi_set_ps(WIFI_PS_NONE);

    if (mdns_init() == ESP_OK) {
        mdns_hostname_set("claude-monitor");
    }
    xTaskCreatePinnedToCore(net_task, "net", 6 * 1024, NULL, 5, NULL, 0);
}

static void copy_field(const cJSON *msg, const char *name, char *dst, size_t size)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(msg, name);
    if (cJSON_IsString(item)) {
        strlcpy(dst, item->valuestring, size);
    }
}

void net_configure(const cJSON *msg)
{
    char host_before[sizeof(config.host)];
    strlcpy(host_before, config.host, sizeof(host_before));
    copy_field(msg, "ssid", config.ssid, sizeof(config.ssid));
    copy_field(msg, "password", config.password, sizeof(config.password));
    copy_field(msg, "host", config.host, sizeof(config.host));
    copy_field(msg, "token", config.token, sizeof(config.token));
    const cJSON *port = cJSON_GetObjectItemCaseSensitive(msg, "port");
    if (cJSON_IsNumber(port) && port->valuedouble > 0 && port->valuedouble < 65536) {
        config.port = (uint16_t)port->valuedouble;
    }
    if (strcmp(host_before, config.host) != 0) {
        config.last_ip[0] = '\0';
    }
    config_save();
    ESP_LOGI(TAG, "new network settings: %s, service %s:%u", config.ssid, config.host, config.port);
    xEventGroupSetBits(events, EV_RECONFIGURE);
}

static const char *state_name(net_state_t s)
{
    switch (s) {
    case NET_NO_CONFIG:
        return "no-config";
    case NET_WIFI:
        return "wifi";
    case NET_SERVICE:
        return "service";
    case NET_ONLINE:
        return "online";
    }
    return "?";
}

void net_describe(char *buf, size_t size)
{
    cJSON *root = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "t", "config");
    cJSON_AddStringToObject(root, "ssid", config.ssid);
    cJSON_AddBoolToObject(root, "password", config.password[0] != '\0');
    cJSON_AddStringToObject(root, "host", config.host);
    cJSON_AddNumberToObject(root, "port", config.port);
    cJSON_AddBoolToObject(root, "token", config.token[0] != '\0');
    cJSON_AddStringToObject(root, "state", state_name(state));
    cJSON_AddStringToObject(root, "ip", board_ip);
    cJSON_AddStringToObject(root, "service", service_ip);
    if (!cJSON_PrintPreallocated(root, buf, (int)size, false)) {
        snprintf(buf, size, "{\"t\":\"config\"}");
    }
    cJSON_Delete(root);
}

net_state_t net_state(void)
{
    return state;
}

void net_summary(char *buf, size_t size)
{
    switch (state) {
    case NET_NO_CONFIG:
        snprintf(buf, size, "Wi-Fi is not set up: run tools/provision-wifi.sh");
        break;
    case NET_WIFI:
        snprintf(buf, size, "Wi-Fi \"%s\": connecting to the network…", config.ssid);
        break;
    case NET_SERVICE:
        snprintf(buf, size, "Wi-Fi \"%s\", board %s\nService %s:%u is not responding", config.ssid, board_ip, config.host, config.port);
        break;
    case NET_ONLINE:
        snprintf(buf, size, "Wi-Fi \"%s\", board %s\nService %s, %s:%u", config.ssid, board_ip, config.host, service_ip, config.port);
        break;
    }
}

bool net_send(const char *json)
{
    // The LVGL task also calls this, while it holds the display, when a tap dismisses an
    // overlay. It must not wait long, or the screen freezes. And if net_task is stopping the
    // client at that moment, the client task is waiting for the display inside on_message:
    // without a timeout, all three would wait for each other. If sending fails, the caller
    // resends the message over USB.
    if (xSemaphoreTake(client_lock, pdMS_TO_TICKS(50)) != pdTRUE) {
        return false;
    }
    bool sent = false;
    if (client && esp_websocket_client_is_connected(client)) {
        sent = esp_websocket_client_send_text(client, json, (int)strlen(json), pdMS_TO_TICKS(200)) >= 0;
    }
    xSemaphoreGive(client_lock);
    return sent;
}
