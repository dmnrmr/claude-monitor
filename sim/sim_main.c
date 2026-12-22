// ui-sim state.json frame.png [--advance ms] [--page N] [--lost] [--status] [--now ms]
// Renders the monitor screen with the same code as the firmware and saves the frame as a PNG.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>

#include "lvgl.h"
#include "model.h"
#include "ui.h"

static uint16_t framebuffer[UI_WIDTH * UI_HEIGHT];
static uint16_t draw_buffer[UI_WIDTH * UI_HEIGHT];
static int64_t sim_now;

static void flush(lv_display_t *disp, const lv_area_t *area, uint8_t *px)
{
    const uint16_t *src = (const uint16_t *)px;
    int32_t w = lv_area_get_width(area);
    for (int32_t y = area->y1; y <= area->y2; y++) {
        memcpy(&framebuffer[y * UI_WIDTH + area->x1], &src[(y - area->y1) * w], (size_t)w * 2);
    }
    lv_display_flush_ready(disp);
}

static int64_t now_ms(void)
{
    return sim_now;
}

static void dismissed(const char *id)
{
    printf("dismiss %s\n", id);
}

static void put32(FILE *f, uint32_t v)
{
    uint8_t b[4] = { v >> 24, v >> 16, v >> 8, v };
    fwrite(b, 1, 4, f);
}

static void chunk(FILE *f, const char *type, const uint8_t *data, uint32_t len)
{
    put32(f, len);
    fwrite(type, 1, 4, f);
    if (len) {
        fwrite(data, 1, len, f);
    }
    uLong crc = crc32(0, (const Bytef *)type, 4);
    if (len) {
        crc = crc32(crc, data, len);
    }
    put32(f, (uint32_t)crc);
}

static int write_png(const char *path)
{
    size_t raw_size = (size_t)UI_HEIGHT * (1 + UI_WIDTH * 3);
    uint8_t *raw = malloc(raw_size);
    uint8_t *p = raw;
    for (int y = 0; y < UI_HEIGHT; y++) {
        *p++ = 0;
        for (int x = 0; x < UI_WIDTH; x++) {
            uint16_t c = framebuffer[y * UI_WIDTH + x];
            uint8_t r = (c >> 11) & 0x1F, g = (c >> 5) & 0x3F, b = c & 0x1F;
            *p++ = (uint8_t)((r << 3) | (r >> 2));
            *p++ = (uint8_t)((g << 2) | (g >> 4));
            *p++ = (uint8_t)((b << 3) | (b >> 2));
        }
    }
    uLongf packed_size = compressBound(raw_size);
    uint8_t *packed = malloc(packed_size);
    compress2(packed, &packed_size, raw, raw_size, 9);

    FILE *f = fopen(path, "wb");
    if (!f) {
        perror(path);
        return 1;
    }
    fwrite("\x89PNG\r\n\x1a\n", 1, 8, f);
    uint8_t ihdr[13] = { 0 };
    ihdr[0] = UI_WIDTH >> 24; ihdr[1] = UI_WIDTH >> 16; ihdr[2] = UI_WIDTH >> 8; ihdr[3] = UI_WIDTH & 0xFF;
    ihdr[4] = UI_HEIGHT >> 24; ihdr[5] = UI_HEIGHT >> 16; ihdr[6] = UI_HEIGHT >> 8; ihdr[7] = UI_HEIGHT & 0xFF;
    ihdr[8] = 8;  // bits per channel
    ihdr[9] = 2;  // RGB
    chunk(f, "IHDR", ihdr, 13);
    chunk(f, "IDAT", packed, (uint32_t)packed_size);
    chunk(f, "IEND", NULL, 0);
    fclose(f);
    free(raw);
    free(packed);
    return 0;
}

static char *read_file(const char *path)
{
    FILE *f = fopen(path, "rb");
    if (!f) {
        perror(path);
        exit(1);
    }
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *buf = malloc((size_t)size + 1);
    fread(buf, 1, (size_t)size, f);
    buf[size] = '\0';
    fclose(f);
    return buf;
}

static void advance(int ms)
{
    for (int t = 0; t < ms; t += 10) {
        lv_tick_inc(10);
        lv_timer_handler();
    }
}

int main(int argc, char **argv)
{
    if (argc < 3) {
        fprintf(stderr, "ui-sim state.json frame.png [--advance ms] [--page N] [--lost] [--status] [--now ms]\n");
        return 2;
    }
    int advance_ms = 0, pages = 0;
    bool lost = false, status = false;
    int64_t now_override = 0;
    for (int i = 3; i < argc; i++) {
        if (!strcmp(argv[i], "--advance") && i + 1 < argc) {
            advance_ms = atoi(argv[++i]);
        } else if (!strcmp(argv[i], "--page") && i + 1 < argc) {
            pages = atoi(argv[++i]);
        } else if (!strcmp(argv[i], "--lost")) {
            lost = true;
        } else if (!strcmp(argv[i], "--status")) {
            status = true;
        } else if (!strcmp(argv[i], "--now") && i + 1 < argc) {
            now_override = atoll(argv[++i]);
        }
    }

    lv_init();
    lv_display_t *disp = lv_display_create(UI_WIDTH, UI_HEIGHT);
    lv_display_set_color_format(disp, LV_COLOR_FORMAT_RGB565);
    lv_display_set_buffers(disp, draw_buffer, NULL, sizeof(draw_buffer), LV_DISPLAY_RENDER_MODE_FULL);
    lv_display_set_flush_cb(disp, flush);

    char *json = read_file(argv[1]);
    cJSON *root = cJSON_Parse(json);
    if (!root) {
        fprintf(stderr, "%s: not valid JSON\n", argv[1]);
        return 1;
    }
    static view_t view;
    if (!model_parse_view(root, &view)) {
        fprintf(stderr, "%s: not a view message\n", argv[1]);
        return 1;
    }
    sim_now = now_override ? now_override : view.now;

    ui_callbacks_t callbacks = { .now_ms = now_ms, .dismiss = dismissed };
    ui_init(&callbacks);
    if (status) {
        ui_set_status("Connecting to the service…", "USB: waiting for the service");
    } else {
        ui_show_view(&view);
        ui_set_link(UI_LINK_USB, lost ? 1 : 1000000, lost ? 1000000 : 1000000);
        for (int i = 0; i < pages; i++) {
            ui_next_page();
        }
    }
    advance(advance_ms);
    lv_refr_now(disp);
    int rc = write_png(argv[2]);
    cJSON_Delete(root);
    free(json);
    return rc;
}
