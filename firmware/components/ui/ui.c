// Monitor screens, with fonts sized for a screen about 70 cm from the viewer.
#include "ui.h"

#include <stdio.h>
#include <string.h>
#include "fonts.h"

#ifdef ESP_PLATFORM
#include "esp_attr.h"
#else
#define EXT_RAM_BSS_ATTR
#endif

#define C_BG         0x0B0D10
#define C_TEXT       0xE8ECF1
#define C_MUTED      0x8B95A1
#define C_TRACK      0x1E242B
#define C_BLUE       0x5AA9FF
#define C_AMBER      0xFFB020
#define C_GREEN      0x34C77B
#define C_RED        0xFF5A5F
#define C_RED_TEXT   0xFF8A8E
#define C_ROW        0x13171C
#define C_ROW_WAIT   0x2B2209
#define C_SUB_WAIT   0xB3A77E
#define C_FOOT_LINE  0x161B21
#define C_FOOT_TEXT  0x7D8793
#define C_STRIP      0x0F1216
#define C_SPIN_TRACK 0x22303F
#define C_ON_AMBER   0x1A1200
#define C_ON_AMBER_2 0x4A3A00
#define C_ON_GREEN   0x04220F
#define C_ON_GREEN_2 0x0D4A26
#define C_ON_RED     0x2B0607
#define C_ON_RED_2   0x5E1517
#define C_CLOCK      0xC9D1DA

#define CARDS_MAX 4             // up to this many sessions: large cards
#define ROWS_PER_PAGE 6         // more sessions: compact rows, one page at a time
#define STALE_LIMITS_MS (10 * 60 * 1000)
#define LINK_LOST_MS (60 * 1000)
#define LOCAL_DISMISS_MS 3000

typedef enum {
    BIND_AGO_SHORT,     // "40s", "2m", "1h"
    BIND_AGO_LONG,      // "40s", "2m", "1h 5m"
    BIND_AGO_ALERT,     // "just now", then as BIND_AGO_LONG
    BIND_AGO_PAST,      // "just now", then "2m ago", "1h 5m ago"
    BIND_RESET_IN,      // "resets in 1:42"
    BIND_RESET_DAY,     // "resets Fri 09:00"
    BIND_LAST,          // "last: frontend, 12m ago"
    BIND_FOOT_RIGHT,    // "4 sessions · 11:31"
    BIND_CLOCK,         // "14:52"
    BIND_LIMITS_TITLE,  // "Claude limits" or "Limits updated 25m ago"
} bind_kind_t;

typedef struct {
    lv_obj_t *label;
    bind_kind_t kind;
    int64_t t;
    int n;
} binding_t;

static ui_callbacks_t callbacks;
static EXT_RAM_BSS_ATTR view_t view; // ~11 KB: in PSRAM, because Wi-Fi needs the internal RAM
static bool have_view;
static int page;
static binding_t bindings[64];
static int binding_count;

static lv_obj_t *content;       // everything except the overlay; rebuilt for every new state
static lv_obj_t *status_screen;
static lv_obj_t *status_label;
static lv_obj_t *status_detail;
static lv_obj_t *overlay;
static lv_obj_t *info_panel;
static bool skip_click;          // release after a long press: do not flip the page
static lv_obj_t *link_icon;
static lv_obj_t *link_label;

static ui_link_t link_kind = UI_LINK_NONE;
static bool link_lost = true;
static int64_t link_last_message;
static int64_t link_now;

static char dismissed_id[MODEL_ID_LEN];
static int64_t dismissed_at;
static unsigned resets_shown;    // resets_passed() when the screen was built

// --- Time ------------------------------------------------------------------

static int64_t now_ms(void)
{
    int64_t t = callbacks.now_ms ? callbacks.now_ms() : 0;
    return t ? t : view.now;
}

typedef struct {
    int wday; // 0 is Sunday
    int hour;
    int minute;
} local_time_t;

static local_time_t local_time(int64_t t)
{
    int64_t seconds = t / 1000 + (int64_t)view.tz * 60;
    int64_t days = seconds / 86400;
    int64_t rest = seconds % 86400;
    if (rest < 0) {
        rest += 86400;
        days -= 1;
    }
    local_time_t lt = {
        .wday = (int)(((days + 4) % 7 + 7) % 7), // January 1, 1970, was a Thursday
        .hour = (int)(rest / 3600),
        .minute = (int)(rest / 60 % 60),
    };
    return lt;
}

static const char *plural(int n, const char *one, const char *other)
{
    return n == 1 ? one : other;
}

static void format_duration(char *buf, size_t size, int64_t ms, bind_kind_t kind)
{
    int64_t s = ms / 1000;
    if (s < 0) {
        s = 0;
    }
    if ((kind == BIND_AGO_ALERT || kind == BIND_AGO_PAST) && s < 10) {
        snprintf(buf, size, "just now");
        return;
    }
    const char *past = kind == BIND_AGO_PAST ? " ago" : "";
    if (s < 60) {
        snprintf(buf, size, "%ds%s", (int)s, past);
    } else if (s < 3600) {
        snprintf(buf, size, "%dm%s", (int)(s / 60), past);
    } else if (kind == BIND_AGO_SHORT || s >= 24 * 3600) {
        snprintf(buf, size, "%dh%s", (int)(s / 3600), past);
    } else {
        snprintf(buf, size, "%dh %dm%s", (int)(s / 3600), (int)(s / 60 % 60), past);
    }
}

static void format_ago(char *buf, size_t size, int64_t t, bind_kind_t kind)
{
    format_duration(buf, size, now_ms() - t, kind);
}

static void format_reset(char *buf, size_t size, int64_t resets_at, bind_kind_t kind)
{
    static const char *days[] = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
    if (!resets_at) {
        buf[0] = '\0';
        return;
    }
    int64_t left = resets_at - now_ms();
    if (left <= 0) {
        snprintf(buf, size, "was reset");
        return;
    }
    if (kind == BIND_RESET_DAY) {
        local_time_t lt = local_time(resets_at);
        snprintf(buf, size, "resets %s %02d:%02d", days[lt.wday], lt.hour, lt.minute);
        return;
    }
    int minutes = (int)((left + 59999) / 60000);
    snprintf(buf, size, "resets in %d:%02d", minutes / 60, minutes % 60);
}

static void refresh_binding(const binding_t *b)
{
    char buf[MODEL_PROJECT_LEN + 96];
    char ago[32];
    switch (b->kind) {
    case BIND_AGO_SHORT:
    case BIND_AGO_LONG:
    case BIND_AGO_ALERT:
    case BIND_AGO_PAST:
        format_ago(buf, sizeof(buf), b->t, b->kind);
        break;
    case BIND_RESET_IN:
    case BIND_RESET_DAY:
        format_reset(buf, sizeof(buf), b->t, b->kind);
        break;
    case BIND_LAST:
        format_ago(ago, sizeof(ago), b->t, BIND_AGO_LONG);
        snprintf(buf, sizeof(buf), "last: %s, %s ago", view.last_project, ago);
        break;
    case BIND_FOOT_RIGHT: {
        local_time_t lt = local_time(now_ms());
        snprintf(buf, sizeof(buf), "%d %s · %02d:%02d", b->n, plural(b->n, "session", "sessions"), lt.hour, lt.minute);
        break;
    }
    case BIND_CLOCK: {
        local_time_t lt = local_time(now_ms());
        snprintf(buf, sizeof(buf), "%02d:%02d", lt.hour, lt.minute);
        break;
    }
    case BIND_LIMITS_TITLE:
        if (!view.has_limits) {
            snprintf(buf, sizeof(buf), "Limits unknown");
        } else if (now_ms() - view.limits_updated > STALE_LIMITS_MS) {
            format_ago(ago, sizeof(ago), view.limits_updated, BIND_AGO_LONG);
            snprintf(buf, sizeof(buf), "Limits updated %s ago", ago);
        } else {
            snprintf(buf, sizeof(buf), "Claude limits");
        }
        break;
    }
    const char *old = lv_label_get_text(b->label);
    if (!old || strcmp(old, buf) != 0) {
        lv_label_set_text(b->label, buf);
    }
}

static void bind(lv_obj_t *label, bind_kind_t kind, int64_t t, int n)
{
    if (binding_count >= (int)(sizeof(bindings) / sizeof(bindings[0]))) {
        return;
    }
    binding_t *b = &bindings[binding_count++];
    *b = (binding_t){ .label = label, .kind = kind, .t = t, .n = n };
    refresh_binding(b);
}

// --- Building blocks -------------------------------------------------------

static lv_obj_t *box(lv_obj_t *parent)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_remove_style_all(o);
    lv_obj_set_clickable(o, false);
    lv_obj_set_scrollable(o, false);
    lv_obj_set_size(o, LV_SIZE_CONTENT, LV_SIZE_CONTENT);
    return o;
}

static lv_obj_t *row(lv_obj_t *parent, int gap)
{
    lv_obj_t *o = box(parent);
    lv_obj_set_flex_flow(o, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(o, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(o, gap, 0);
    return o;
}

static lv_obj_t *column(lv_obj_t *parent, int gap)
{
    lv_obj_t *o = box(parent);
    lv_obj_set_flex_flow(o, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_style_pad_row(o, gap, 0);
    return o;
}

static void fill(lv_obj_t *o, uint32_t color)
{
    lv_obj_set_style_bg_color(o, lv_color_hex(color), 0);
    lv_obj_set_style_bg_opa(o, LV_OPA_COVER, 0);
}

static lv_obj_t *text(lv_obj_t *parent, const lv_font_t *font, uint32_t color, const char *s)
{
    lv_obj_t *l = lv_label_create(parent);
    lv_obj_set_style_text_font(l, font, 0);
    lv_obj_set_style_text_color(l, lv_color_hex(color), 0);
    lv_label_set_text(l, s ? s : "");
    return l;
}

/** A single line; text that does not fit ends with an ellipsis. */
static void ellipsis(lv_obj_t *label, int32_t width)
{
    lv_obj_set_width(label, width);
    lv_obj_set_height(label, lv_font_get_line_height(lv_obj_get_style_text_font(label, 0)));
    lv_label_set_long_mode(label, LV_LABEL_LONG_MODE_DOTS);
}

static int32_t text_width(const char *s, const lv_font_t *font)
{
    lv_point_t size;
    lv_text_get_size(&size, s, font, 0, 0, LV_COORD_MAX, LV_TEXT_FLAG_NONE);
    return size.x;
}

static uint32_t limit_color(int pct)
{
    return pct >= 90 ? C_RED : pct >= 70 ? C_AMBER : C_BLUE;
}

/** The percentage, or 0 if the limit window has already reset. */
static int limit_pct(const limit_t *l)
{
    if (l->resets_at && l->resets_at <= now_ms()) {
        return 0;
    }
    return l->pct;
}

static bool limit_stale(const limit_t *l)
{
    return view.has_limits && now_ms() - l->updated > STALE_LIMITS_MS;
}

/** Which limit windows have already reset, one bit each; when this changes, the screen needs a rebuild. */
static unsigned resets_passed(void)
{
    const limit_t *limits[] = { &view.five_hour, &view.seven_day, &view.fable };
    unsigned bits = 0;
    for (unsigned i = 0; i < sizeof(limits) / sizeof(limits[0]); i++) {
        if (limits[i]->resets_at && limits[i]->resets_at <= now_ms()) {
            bits |= 1u << i;
        }
    }
    return bits;
}

// --- Status icons ----------------------------------------------------------

static const lv_point_precise_t check_16[] = { { 4.5, 8.5 }, { 7, 11 }, { 11.5, 6 } };
static const lv_point_precise_t check_22[] = { { 6.5, 11.5 }, { 9.5, 14.5 }, { 15.5, 8.5 } };
// Clock: the minute hand points at 12 and the hour hand at 3.
static const lv_point_precise_t clock_16[] = { { 8, 4.5 }, { 8, 8 }, { 10.5, 8 } };
static const lv_point_precise_t clock_22[] = { { 11, 6 }, { 11, 11 }, { 14.5, 11 } };

/** A check mark or clock hands: a line through three points of the icon. */
static lv_obj_t *icon_line(lv_obj_t *icon, const lv_point_precise_t *points, int stroke, uint32_t color)
{
    lv_obj_t *line = lv_line_create(icon);
    lv_line_set_points(line, points, 3);
    lv_obj_set_style_line_width(line, stroke, 0);
    lv_obj_set_style_line_color(line, lv_color_hex(color), 0);
    lv_obj_set_style_line_rounded(line, true, 0);
    return line;
}

static lv_obj_t *status_icon(lv_obj_t *parent, const session_t *s, int size)
{
    int stroke = size >= 20 ? 2 : 2;
    if ((s->state == SESSION_WORKING || s->state == SESSION_BACKGROUND) && !s->error) {
        lv_obj_t *arc = lv_arc_create(parent);
        lv_obj_set_clickable(arc, false);
        lv_obj_remove_style(arc, NULL, LV_PART_KNOB);
        lv_obj_set_size(arc, size, size);
        lv_obj_set_style_pad_all(arc, 0, 0);
        lv_arc_set_bg_angles(arc, 0, 360);
        lv_arc_set_rotation(arc, 270);
        lv_arc_set_range(arc, 0, 100);
        lv_arc_set_value(arc, 25);
        lv_obj_set_style_arc_width(arc, stroke, LV_PART_MAIN);
        lv_obj_set_style_arc_color(arc, lv_color_hex(C_SPIN_TRACK), LV_PART_MAIN);
        lv_obj_set_style_arc_width(arc, stroke, LV_PART_INDICATOR);
        lv_obj_set_style_arc_color(arc, lv_color_hex(C_BLUE), LV_PART_INDICATOR);
        lv_obj_set_style_arc_rounded(arc, true, LV_PART_INDICATOR);
        if (s->state == SESSION_BACKGROUND) {
            // The turn has ended, but something is still running: a check mark inside the arc.
            icon_line(arc, size >= 20 ? check_22 : check_16, stroke, C_GREEN);
        }
        return arc;
    }

    uint32_t color = s->error ? C_RED : s->state == SESSION_WAITING ? C_AMBER : s->state == SESSION_SLEEPING ? C_BLUE : C_GREEN;
    lv_obj_t *circle = box(parent);
    lv_obj_set_size(circle, size, size);
    lv_obj_set_style_radius(circle, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_border_width(circle, stroke, 0);
    lv_obj_set_style_border_color(circle, lv_color_hex(color), 0);

    if ((s->state == SESSION_DONE || s->state == SESSION_SLEEPING) && !s->error) {
        const lv_point_precise_t *points = s->state == SESSION_SLEEPING ? (size >= 20 ? clock_22 : clock_16)
                                                                        : (size >= 20 ? check_22 : check_16);
        lv_obj_t *line = icon_line(circle, points, stroke, color);
        lv_obj_set_pos(line, -stroke, -stroke); // the border shifts the contents of the circle
    } else {
        lv_obj_t *mark = text(circle, size >= 20 ? &inter_700_13 : &inter_700_12, color, s->error ? "!" : "?");
        lv_obj_center(mark);
    }
    return circle;
}

static const char *subtitle(const session_t *s)
{
    // If the session is waiting for something (an answer, background work, a scheduled run),
    // that matters more than its title.
    return s->text[0] ? s->text : s->title;
}

// --- Screen parts ----------------------------------------------------------

static void limit_row(lv_obj_t *parent, const char *name, const limit_t *l, bool weekly)
{
    bool tight = view.fable.known; // three rows, see limits_header
    lv_obj_t *r = row(parent, 8);
    lv_obj_set_size(r, LV_PCT(100), tight ? 20 : 26);

    lv_obj_t *label = text(r, &inter_600_15, C_MUTED, name);
    lv_obj_set_width(label, tight ? 44 : 40);

    int pct = l->known ? limit_pct(l) : 0;
    lv_obj_t *bar = lv_bar_create(r);
    lv_obj_set_clickable(bar, false);
    lv_obj_set_height(bar, 12);
    lv_obj_set_flex_grow(bar, 1);
    lv_obj_set_style_pad_all(bar, 0, 0);
    lv_obj_set_style_radius(bar, 6, LV_PART_MAIN);
    lv_obj_set_style_radius(bar, 6, LV_PART_INDICATOR);
    lv_obj_set_style_bg_color(bar, lv_color_hex(C_TRACK), LV_PART_MAIN);
    lv_obj_set_style_bg_opa(bar, LV_OPA_COVER, LV_PART_MAIN);
    lv_obj_set_style_bg_color(bar, lv_color_hex(limit_color(pct)), LV_PART_INDICATOR);
    lv_obj_set_style_bg_opa(bar, LV_OPA_COVER, LV_PART_INDICATOR);
    lv_bar_set_range(bar, 0, 100);
    lv_bar_set_value(bar, pct, LV_ANIM_OFF);

    char buf[16];
    if (l->known) {
        snprintf(buf, sizeof(buf), "%d%%", pct);
    } else {
        snprintf(buf, sizeof(buf), "—");
    }
    // Limit exhausted: Claude is blocked until the reset, so the reset time matters most.
    bool stale = limit_stale(l);
    bool exhausted = l->known && pct >= 100 && !stale;
    lv_obj_t *value = text(r, &mono_700_20, exhausted ? C_RED : stale ? C_MUTED : C_TEXT, buf);
    lv_obj_set_width(value, 62);
    lv_obj_set_style_text_align(value, LV_TEXT_ALIGN_RIGHT, 0);

    lv_obj_t *reset = text(r, exhausted ? &inter_600_15 : &inter_500_15, exhausted ? C_RED : C_MUTED, l->known ? "" : "no data");
    // The reset label of an exhausted limit takes the width it needs: the bar shrinks to make room.
    lv_obj_set_width(reset, exhausted ? LV_SIZE_CONTENT : 140);
    lv_obj_set_style_text_align(reset, LV_TEXT_ALIGN_RIGHT, 0);
    if (l->known) {
        bind(reset, weekly ? BIND_RESET_DAY : BIND_RESET_IN, l->resets_at, 0);
    }
}

static void limits_header(lv_obj_t *parent)
{
    static const limit_t unknown = { 0 };
    // With a Fable limit, there are three rows. They are closer together so that four cards or
    // six compact rows still fit below.
    bool tight = view.fable.known;
    lv_obj_t *c = column(parent, tight ? 2 : 4);
    lv_obj_set_width(c, LV_PCT(100));
    lv_obj_set_style_pad_top(c, tight ? 5 : 8, 0);
    lv_obj_set_style_pad_bottom(c, tight ? 3 : 6, 0);
    lv_obj_set_style_pad_hor(c, 12, 0);
    limit_row(c, "5h", view.has_limits ? &view.five_hour : &unknown, false);
    limit_row(c, "7d", view.has_limits ? &view.seven_day : &unknown, true);
    if (view.fable.known) {
        limit_row(c, "Fable", &view.fable, true);
    }
}

static void link_text(char *buf, size_t size)
{
    const char *name = link_kind == UI_LINK_WIFI ? "Wi‑Fi" : link_kind == UI_LINK_USB ? "USB" : "";
    if (link_lost && link_last_message == 0) {
        snprintf(buf, size, "no connection to the service");
    } else if (link_lost) {
        char silent[32];
        format_duration(silent, sizeof(silent), link_now - link_last_message, BIND_AGO_LONG);
        snprintf(buf, size, "no connection · %s", silent);
    } else if (have_view && view.inactive > 0) {
        snprintf(buf, size, "%s · %d inactive", name, view.inactive);
    } else {
        snprintf(buf, size, "%s", name);
    }
}

static void refresh_link(void)
{
    if (!link_label) {
        return;
    }
    char buf[64];
    link_text(buf, sizeof(buf));
    if (strcmp(lv_label_get_text(link_label), buf) != 0) {
        lv_label_set_text(link_label, buf);
    }
    const char *symbol = link_lost ? LV_SYMBOL_WARNING : link_kind == UI_LINK_WIFI ? LV_SYMBOL_WIFI : LV_SYMBOL_USB;
    if (strcmp(lv_label_get_text(link_icon), symbol) != 0) {
        lv_label_set_text(link_icon, symbol);
    }
    uint32_t color = link_lost ? C_AMBER : C_FOOT_TEXT;
    lv_obj_set_style_text_color(link_label, lv_color_hex(color), 0);
    lv_obj_set_style_text_color(link_icon, lv_color_hex(color), 0);
}

static void footer(lv_obj_t *parent, int pages)
{
    lv_obj_t *f = row(parent, 8);
    lv_obj_set_size(f, LV_PCT(100), 24);
    lv_obj_set_flex_align(f, LV_FLEX_ALIGN_SPACE_BETWEEN, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_hor(f, 12, 0);
    lv_obj_set_style_border_side(f, LV_BORDER_SIDE_TOP, 0);
    lv_obj_set_style_border_width(f, 1, 0);
    lv_obj_set_style_border_color(f, lv_color_hex(C_FOOT_LINE), 0);

    lv_obj_t *left = row(f, 6);
    link_icon = text(left, &lv_font_montserrat_14, C_FOOT_TEXT, LV_SYMBOL_USB);
    link_label = text(left, &inter_500_14, C_FOOT_TEXT, "");
    refresh_link();

    lv_obj_t *right = row(f, 8);
    if (pages > 1) {
        lv_obj_t *dots = row(right, 4);
        for (int i = 0; i < pages; i++) {
            lv_obj_t *dot = box(dots);
            lv_obj_set_size(dot, 6, 6);
            lv_obj_set_style_radius(dot, LV_RADIUS_CIRCLE, 0);
            fill(dot, i == page ? C_TEXT : 0x3A434E);
        }
    }
    lv_obj_t *clock = text(right, &mono_500_14, C_FOOT_TEXT, "");
    bind(clock, BIND_FOOT_RIGHT, 0, view.count);
}

static void card(lv_obj_t *parent, const session_t *s)
{
    bool waiting = s->state == SESSION_WAITING;
    lv_obj_t *c = row(parent, 10);
    lv_obj_set_size(c, LV_PCT(100), 51);
    lv_obj_set_style_radius(c, 8, 0);
    lv_obj_set_style_pad_hor(c, 10, 0);
    fill(c, waiting ? C_ROW_WAIT : C_ROW);

    status_icon(c, s, 22);

    lv_obj_t *middle = column(c, 1);
    lv_obj_set_flex_grow(middle, 1);
    lv_obj_t *name = text(middle, &inter_600_20, C_TEXT, s->project);
    ellipsis(name, LV_PCT(100));
    lv_obj_t *sub = text(middle, &inter_500_15, waiting ? C_SUB_WAIT : C_MUTED, subtitle(s));
    ellipsis(sub, LV_PCT(100));

    // The icon on the left shows the state; the right side shows only how long it has lasted.
    lv_obj_t *ago = text(c, &mono_500_14, waiting ? C_SUB_WAIT : C_MUTED, "");
    bind(ago, BIND_AGO_LONG, s->since, 0);
}

static void compact_row(lv_obj_t *parent, const session_t *s)
{
    bool waiting = s->state == SESSION_WAITING;
    lv_obj_t *r = row(parent, 8);
    lv_obj_set_size(r, LV_PCT(100), 30);
    lv_obj_set_style_radius(r, 6, 0);
    lv_obj_set_style_pad_hor(r, 8, 0);
    fill(r, waiting ? C_ROW_WAIT : C_ROW);

    status_icon(r, s, 16);

    lv_obj_t *name = text(r, &inter_600_17, C_TEXT, s->project);
    int32_t width = text_width(s->project, &inter_600_17);
    ellipsis(name, width < 150 ? width + 1 : 150);

    lv_obj_t *sub = text(r, &inter_500_14, waiting ? C_SUB_WAIT : C_MUTED, subtitle(s));
    ellipsis(sub, 10);
    lv_obj_set_flex_grow(sub, 1);

    lv_obj_t *ago = text(r, &mono_500_13, waiting ? C_SUB_WAIT : C_MUTED, "");
    lv_obj_set_width(ago, 48);
    lv_obj_set_style_text_align(ago, LV_TEXT_ALIGN_RIGHT, 0);
    bind(ago, BIND_AGO_SHORT, s->since, 0);
}

static void count_item(lv_obj_t *parent, int n, uint32_t color, const char *word)
{
    if (n <= 0) {
        return;
    }
    lv_obj_t *item = row(parent, 5);
    lv_obj_t *dot = box(item);
    lv_obj_set_size(dot, 8, 8);
    lv_obj_set_style_radius(dot, LV_RADIUS_CIRCLE, 0);
    fill(dot, color);
    char buf[32];
    snprintf(buf, sizeof(buf), "%d %s", n, word);
    text(item, &inter_600_14, color, buf);
}

static void counts_strip(lv_obj_t *parent, int hidden_below)
{
    lv_obj_t *s = row(parent, 14);
    lv_obj_set_size(s, LV_PCT(100), 26);
    lv_obj_set_style_pad_hor(s, 12, 0);
    fill(s, C_STRIP);
    lv_obj_set_style_border_side(s, LV_BORDER_SIDE_TOP | LV_BORDER_SIDE_BOTTOM, 0);
    lv_obj_set_style_border_width(s, 1, 0);
    lv_obj_set_style_border_color(s, lv_color_hex(C_TRACK), 0);

    count_item(s, view.waiting, C_AMBER, "waiting");
    count_item(s, view.done, C_GREEN, "done");
    count_item(s, view.working, C_BLUE, "working");

    if (hidden_below > 0) {
        lv_obj_t *spacer = box(s);
        lv_obj_set_flex_grow(spacer, 1);
        char buf[32];
        snprintf(buf, sizeof(buf), "%d more ↓", hidden_below);
        text(s, &inter_500_14, C_MUTED, buf);
    }
}

static void separator(lv_obj_t *parent)
{
    lv_obj_t *line = box(parent);
    lv_obj_set_size(line, LV_PCT(100), 1);
    fill(line, C_TRACK);
}

static void ring(lv_obj_t *parent, const limit_t *l, const char *caption, bool countdown)
{
    lv_obj_t *col = column(parent, 8);
    lv_obj_set_flex_align(col, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);

    int pct = l->known ? limit_pct(l) : 0;
    lv_obj_t *holder = box(col);
    lv_obj_set_size(holder, 140, 140);

    lv_obj_t *arc = lv_arc_create(holder);
    lv_obj_set_clickable(arc, false);
    lv_obj_remove_style(arc, NULL, LV_PART_KNOB);
    lv_obj_set_size(arc, 140, 140);
    lv_obj_set_style_pad_all(arc, 0, 0);
    lv_arc_set_bg_angles(arc, 0, 360);
    lv_arc_set_rotation(arc, 270);
    lv_arc_set_range(arc, 0, 100);
    lv_arc_set_value(arc, pct);
    lv_obj_set_style_arc_width(arc, 12, LV_PART_MAIN);
    lv_obj_set_style_arc_color(arc, lv_color_hex(C_TRACK), LV_PART_MAIN);
    lv_obj_set_style_arc_width(arc, 12, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(arc, lv_color_hex(limit_color(pct)), LV_PART_INDICATOR);
    lv_obj_set_style_arc_rounded(arc, true, LV_PART_INDICATOR);
    if (pct == 0) {
        lv_obj_set_style_arc_opa(arc, LV_OPA_TRANSP, LV_PART_INDICATOR);
    }

    lv_obj_t *center = column(holder, 0);
    lv_obj_set_flex_align(center, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_center(center);
    char buf[16];
    if (l->known) {
        snprintf(buf, sizeof(buf), "%d%%", pct);
    } else {
        snprintf(buf, sizeof(buf), "—");
    }
    text(center, &mono_700_34, limit_stale(l) ? C_MUTED : C_TEXT, buf);
    text(center, &inter_500_14, C_MUTED, caption);

    lv_obj_t *reset = text(col, &inter_500_15, pct >= 90 ? C_RED_TEXT : C_MUTED, l->known ? "" : "no data");
    if (l->known) {
        bind(reset, countdown ? BIND_RESET_IN : BIND_RESET_DAY, l->resets_at, 0);
    }
}

static lv_obj_t *base_layout(void)
{
    lv_obj_t *c = column(lv_screen_active(), 0);
    lv_obj_set_size(c, UI_WIDTH, UI_HEIGHT);
    return c;
}

static void build_empty(void)
{
    static const limit_t unknown = { 0 };
    lv_obj_t *top = row(content, 8);
    lv_obj_set_size(top, LV_PCT(100), 34);
    lv_obj_set_flex_align(top, LV_FLEX_ALIGN_SPACE_BETWEEN, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_hor(top, 14, 0);
    lv_obj_t *title = text(top, &inter_600_15, C_MUTED, "");
    bind(title, BIND_LIMITS_TITLE, 0, 0);
    lv_obj_t *clock = text(top, &mono_500_14, C_CLOCK, "");
    bind(clock, BIND_CLOCK, 0, 0);

    lv_obj_t *rings = row(content, 0);
    lv_obj_set_width(rings, LV_PCT(100));
    lv_obj_set_flex_grow(rings, 1);
    lv_obj_set_flex_align(rings, LV_FLEX_ALIGN_SPACE_EVENLY, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    ring(rings, view.has_limits ? &view.five_hour : &unknown, "5 hours", true);
    ring(rings, view.has_limits ? &view.seven_day : &unknown, "7 days", false);
    if (view.fable.known) {
        ring(rings, &view.fable, "Fable", false);
    }

    lv_obj_t *bottom = column(content, 2);
    lv_obj_set_width(bottom, LV_PCT(100));
    lv_obj_set_flex_align(bottom, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_bottom(bottom, 10, 0);
    text(bottom, &inter_600_17, C_TEXT, "No active sessions");
    if (view.has_last) {
        lv_obj_t *last = text(bottom, &inter_500_14, C_MUTED, "");
        bind(last, BIND_LAST, view.last_at, 0);
    }
    footer(content, 1);
}

static void build_list(void)
{
    limits_header(content);
    bool compact = view.shown > CARDS_MAX;
    int pages = 1;
    int first = 0;
    int last = view.shown;
    if (compact) {
        pages = (view.shown + ROWS_PER_PAGE - 1) / ROWS_PER_PAGE;
        if (page >= pages) {
            page = 0;
        }
        first = page * ROWS_PER_PAGE;
        last = first + ROWS_PER_PAGE < view.shown ? first + ROWS_PER_PAGE : view.shown;
        counts_strip(content, view.count - last);
    } else {
        page = 0;
        separator(content);
    }

    lv_obj_t *body = column(content, compact ? 2 : 4);
    lv_obj_set_width(body, LV_PCT(100));
    lv_obj_set_flex_grow(body, 1);
    lv_obj_set_style_pad_hor(body, 8, 0);
    lv_obj_set_style_pad_top(body, compact ? 4 : 5, 0);
    for (int i = first; i < last; i++) {
        if (compact) {
            compact_row(body, &view.sessions[i]);
        } else {
            card(body, &view.sessions[i]);
        }
    }
    footer(content, pages);
}

// --- Frame made of strips ---------------------------------------------------

// The frame is four strips along the screen edges rather than a full-screen border:
// when it pulses, LVGL redraws only the strips, not the whole screen.
static lv_obj_t *edge_frame(lv_obj_t *parent, int32_t width, uint32_t color)
{
    lv_obj_t *frame = box(parent);
    lv_obj_set_size(frame, UI_WIDTH, UI_HEIGHT);
    const lv_area_t edges[4] = {
        { 0, 0, UI_WIDTH - 1, width - 1 },
        { 0, UI_HEIGHT - width, UI_WIDTH - 1, UI_HEIGHT - 1 },
        { 0, width, width - 1, UI_HEIGHT - width - 1 },
        { UI_WIDTH - width, width, UI_WIDTH - 1, UI_HEIGHT - width - 1 },
    };
    for (int i = 0; i < 4; i++) {
        lv_obj_t *edge = box(frame);
        lv_obj_set_pos(edge, edges[i].x1, edges[i].y1);
        lv_obj_set_size(edge, lv_area_get_width(&edges[i]), lv_area_get_height(&edges[i]));
        fill(edge, color);
    }
    return frame;
}

// Sets the opacity of the frame strips. The animation variable is the frame itself, not
// the strips: LVGL deletes the animation together with the frame, so the animation never
// touches deleted objects.
static void pulse_frame(void *frame, int32_t value)
{
    uint32_t count = lv_obj_get_child_count(frame);
    for (uint32_t i = 0; i < count; i++) {
        lv_obj_set_style_bg_opa(lv_obj_get_child(frame, (int32_t)i), (lv_opa_t)value, 0);
    }
}

// --- Overlay: "needs input" or the end of a turn -----------------------------

static lv_obj_t *overlay_frame;          // the overlay frame; deleted together with the overlay
static char overlay_id[MODEL_ID_LEN];    // the session the overlay is about
static const char *overlay_name = "";    // what the overlay is, for ui_describe

/** The overlay for this session was just dismissed with a tap, and the service has not sent
 * a new state yet. */
static bool locally_dismissed(const char *id)
{
    return strcmp(dismissed_id, id) == 0 && now_ms() - dismissed_at < LOCAL_DISMISS_MS;
}

static void overlay_clicked(lv_event_t *e)
{
    (void)e;
    if (!overlay_id[0]) {
        return;
    }
    model_copy_utf8(dismissed_id, sizeof(dismissed_id), overlay_id);
    dismissed_at = now_ms();
    lv_anim_delete(overlay_frame, pulse_frame);
    lv_obj_set_hidden(overlay, true);
    if (callbacks.dismiss) {
        callbacks.dismiss(overlay_id);
    }
}

static void build_overlay(void)
{
    if (overlay) {
        lv_obj_delete(overlay);
        overlay = NULL;
        overlay_frame = NULL;
    }
    overlay_id[0] = '\0';
    // "Needs input" comes first: Claude is blocked until someone answers. The end-of-turn
    // message comes after it.
    const session_t *a = NULL;
    bool notice = false;
    if (view.has_alert && !locally_dismissed(view.alert.id)) {
        a = &view.alert;
    } else if (view.has_notice && !locally_dismissed(view.notice.id)) {
        a = &view.notice;
        notice = true;
    }
    if (!a) {
        return;
    }
    model_copy_utf8(overlay_id, sizeof(overlay_id), a->id);
    // If the session has not finished and continues on its own, Claude has just replied.
    bool replied = notice && !a->error && a->state != SESSION_DONE;
    uint32_t color = C_AMBER, on = C_ON_AMBER, on_2 = C_ON_AMBER_2;
    const char *kind_text = "NEEDS INPUT";
    overlay_name = "needs-input overlay";
    if (notice && a->error) {
        color = C_RED, on = C_ON_RED, on_2 = C_ON_RED_2;
        kind_text = "ERROR";
        overlay_name = "error overlay";
    } else if (notice) {
        color = C_GREEN, on = C_ON_GREEN, on_2 = C_ON_GREEN_2;
        kind_text = replied ? "REPLIED" : "DONE";
        overlay_name = replied ? "replied overlay" : "done overlay";
    }

    overlay = box(lv_layer_top());
    lv_obj_set_clickable(overlay, true);
    lv_obj_set_size(overlay, UI_WIDTH, UI_HEIGHT);
    lv_obj_set_style_bg_color(overlay, lv_color_hex(0x050608), 0);
    lv_obj_set_style_bg_opa(overlay, 170, 0);
    lv_obj_add_event_cb(overlay, overlay_clicked, LV_EVENT_CLICKED, NULL);

    overlay_frame = edge_frame(overlay, 4, color);

    lv_anim_t anim;
    lv_anim_init(&anim);
    lv_anim_set_var(&anim, overlay_frame);
    lv_anim_set_exec_cb(&anim, pulse_frame);
    lv_anim_set_values(&anim, LV_OPA_COVER, LV_OPA_30);
    lv_anim_set_duration(&anim, 700);
    lv_anim_set_reverse_duration(&anim, 700);
    lv_anim_set_repeat_count(&anim, LV_ANIM_REPEAT_INFINITE);
    lv_anim_start(&anim);

    lv_obj_t *card = column(overlay, 4);
    lv_obj_set_width(card, 436);
    lv_obj_center(card);
    lv_obj_set_style_radius(card, 14, 0);
    lv_obj_set_style_pad_top(card, 14, 0);
    lv_obj_set_style_pad_bottom(card, 12, 0);
    lv_obj_set_style_pad_hor(card, 18, 0);
    fill(card, color);

    lv_obj_t *head = row(card, 8);
    lv_obj_set_width(head, LV_PCT(100));
    lv_obj_set_flex_align(head, LV_FLEX_ALIGN_SPACE_BETWEEN, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_t *kind = text(head, &inter_700_13, on, kind_text);
    lv_obj_set_style_text_letter_space(kind, 1, 0);
    lv_obj_t *ago = text(head, &mono_500_14, on, "");
    // The needs-input overlay shows how long Claude has been waiting; the end-of-turn message
    // stays until tapped and shows when the turn ended.
    bind(ago, notice ? BIND_AGO_PAST : BIND_AGO_ALERT, a->since, 0);

    lv_obj_t *project = text(card, &inter_700_32, on, a->project);
    ellipsis(project, LV_PCT(100));

    // The main line says what needs an answer or how the turn ended, and the session title goes
    // below it. In a reply, the title comes first, and what is still running goes below it.
    const char *main_text = replied ? a->title : a->text;
    const char *second_text = replied ? a->text : a->title;
    if (!main_text[0]) {
        main_text = second_text;
        second_text = "";
    }
    if (main_text[0]) {
        lv_obj_t *what = text(card, &inter_600_20, on, main_text);
        lv_obj_set_width(what, LV_PCT(100));
        lv_point_t size;
        lv_text_get_size(&size, main_text, &inter_600_20, 0, 0, 436 - 36, LV_TEXT_FLAG_NONE);
        int32_t two_lines = 2 * lv_font_get_line_height(&inter_600_20);
        if (size.y > two_lines) {
            lv_obj_set_height(what, two_lines);
            lv_label_set_long_mode(what, LV_LABEL_LONG_MODE_DOTS);
        }
    }
    if (second_text[0]) {
        lv_obj_t *second = text(card, &inter_500_15, on_2, second_text);
        ellipsis(second, LV_PCT(100));
    }

    lv_obj_t *hint = row(card, 8);
    lv_obj_set_width(hint, LV_PCT(100));
    lv_obj_set_flex_align(hint, LV_FLEX_ALIGN_SPACE_BETWEEN, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_top(hint, 8, 0);
    lv_obj_set_style_border_side(hint, LV_BORDER_SIDE_TOP, 0);
    lv_obj_set_style_border_width(hint, 1, 0);
    lv_obj_set_style_border_color(hint, lv_color_hex(on), 0);
    lv_obj_set_style_border_opa(hint, 56, 0);
    text(hint, &inter_600_14, on_2, "Tap to dismiss");
    int more = notice ? view.notice_more : view.alert_more;
    if (more > 0) {
        char buf[32];
        snprintf(buf, sizeof(buf), "%d more %s", more, notice ? "unread" : "waiting");
        text(hint, &inter_600_14, on_2, buf);
    }
}

// --- Assembly ----------------------------------------------------------------

static void rebuild(void)
{
    binding_count = 0;
    link_label = NULL;
    link_icon = NULL;
    if (content) {
        lv_obj_delete(content);
    }
    content = base_layout();
    if (view.count == 0) {
        build_empty();
    } else {
        build_list();
    }
    lv_obj_move_background(content);
    build_overlay();

    resets_shown = resets_passed();
}

static void info_clicked(lv_event_t *e)
{
    (void)e;
    if (info_panel) {
        lv_obj_delete_async(info_panel);
        info_panel = NULL;
    }
}

/** Long press: firmware and link details. */
static void show_info(void)
{
    if (info_panel || !callbacks.info) {
        return;
    }
    char buf[768];
    callbacks.info(buf, sizeof(buf));

    info_panel = column(lv_layer_top(), 10);
    lv_obj_set_clickable(info_panel, true);
    lv_obj_set_size(info_panel, UI_WIDTH, UI_HEIGHT);
    lv_obj_set_style_pad_all(info_panel, 18, 0);
    fill(info_panel, C_BG);
    lv_obj_add_event_cb(info_panel, info_clicked, LV_EVENT_CLICKED, NULL);

    text(info_panel, &inter_600_20, C_TEXT, "Info");
    lv_obj_t *body = text(info_panel, &inter_500_15, C_MUTED, buf);
    lv_obj_set_width(body, LV_PCT(100));
    lv_obj_set_flex_grow(body, 1);
    text(info_panel, &inter_600_14, C_FOOT_TEXT, "Tap to close");
}

static void screen_event(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    if (code == LV_EVENT_LONG_PRESSED) {
        skip_click = true;
        show_info();
    } else if (code == LV_EVENT_CLICKED) {
        if (skip_click) {
            skip_click = false;
            return;
        }
        ui_next_page();
    }
}

void ui_init(const ui_callbacks_t *cb)
{
    if (cb) {
        callbacks = *cb;
    }
    lv_obj_t *screen = lv_screen_active();
    lv_obj_set_scrollable(screen, false);
    fill(screen, C_BG);
    lv_obj_add_event_cb(screen, screen_event, LV_EVENT_CLICKED, NULL);
    lv_obj_add_event_cb(screen, screen_event, LV_EVENT_LONG_PRESSED, NULL);

    status_screen = column(screen, 6);
    lv_obj_set_flex_align(status_screen, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_center(status_screen);
    text(status_screen, &inter_700_32, C_TEXT, "Claude Monitor");
    status_label = text(status_screen, &inter_600_17, C_MUTED, "Starting…");
    status_detail = text(status_screen, &inter_500_15, C_MUTED, "");
}

void ui_set_status(const char *status, const char *detail)
{
    if (!status_screen) {
        return;
    }
    lv_label_set_text(status_label, status ? status : "");
    lv_label_set_text(status_detail, detail ? detail : "");
}

void ui_show_view(const view_t *v)
{
    view = *v;
    have_view = true;
    if (status_screen) {
        lv_obj_delete(status_screen);
        status_screen = NULL;
    }
    rebuild();
}

void ui_set_link(ui_link_t link, int64_t last_message_ms, int64_t now_local_ms)
{
    bool lost = link == UI_LINK_NONE || last_message_ms == 0 || now_local_ms - last_message_ms > LINK_LOST_MS;
    link_kind = link;
    link_lost = lost;
    link_last_message = last_message_ms;
    link_now = now_local_ms;
    refresh_link();
}

void ui_tick(void)
{
    if (!have_view) {
        return;
    }
    if (resets_passed() != resets_shown) {
        rebuild();
        return;
    }
    for (int i = 0; i < binding_count; i++) {
        refresh_binding(&bindings[i]);
    }
    refresh_link();
}

bool ui_next_page(void)
{
    if (!have_view || view.shown <= CARDS_MAX) {
        return false;
    }
    int pages = (view.shown + ROWS_PER_PAGE - 1) / ROWS_PER_PAGE;
    if (pages <= 1) {
        return false;
    }
    page = (page + 1) % pages;
    rebuild();
    return true;
}

bool ui_is_busy(void)
{
    // An end-of-turn message that nobody has dismissed also keeps the backlight on: it stays
    // until someone sees it.
    return have_view && (view.count > 0 || view.has_alert || view.has_notice);
}

/** A limit as the screen shows it: the percentage, the bar color and a note. */
static int describe_limit(char *buf, size_t size, const char *name, const limit_t *l)
{
    if (!view.has_limits || !l->known) {
        return snprintf(buf, size, "%s no data", name);
    }
    int pct = limit_pct(l);
    uint32_t color = limit_color(pct);
    const char *mark = limit_stale(l) ? ", stale" : pct >= 100 ? ", exhausted" : "";
    return snprintf(buf, size, "%s %d%% %s%s", name, pct,
                    color == C_RED ? "red" : color == C_AMBER ? "yellow" : "blue", mark);
}

void ui_describe(char *buf, size_t size)
{
    const char *screen;
    if (!have_view) {
        screen = "loading";
    } else if (info_panel) {
        screen = "info";
    } else if (overlay && !lv_obj_is_hidden(overlay)) {
        screen = overlay_name;
    } else if (view.count == 0) {
        screen = "no sessions";
    } else if (view.shown > CARDS_MAX) {
        screen = "rows";
    } else {
        screen = "cards";
    }
    // n is the length the text would have without truncation; keep appending while there is room.
    int count = have_view ? view.count : 0;
    size_t n = (size_t)snprintf(buf, size, "%s, %d %s, page %d", screen, count, plural(count, "session", "sessions"), page + 1);
    if (have_view) {
        n += (size_t)describe_limit(buf + LV_MIN(n, size), size - LV_MIN(n, size), "; limits: 5h", &view.five_hour);
        n += (size_t)describe_limit(buf + LV_MIN(n, size), size - LV_MIN(n, size), ", 7d", &view.seven_day);
        if (view.fable.known) {
            n += (size_t)describe_limit(buf + LV_MIN(n, size), size - LV_MIN(n, size), ", Fable", &view.fable);
        }
    }
    char link[64];
    link_text(link, sizeof(link));
    snprintf(buf + LV_MIN(n, size), size - LV_MIN(n, size), "; link: %s", link[0] ? link : "none");
}
