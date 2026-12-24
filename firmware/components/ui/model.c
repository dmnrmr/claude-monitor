#include "model.h"

#include <math.h>
#include <string.h>

void model_copy_utf8(char *dst, size_t size, const char *src)
{
    if (size == 0) {
        return;
    }
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t len = strlen(src);
    if (len >= size) {
        len = size - 1;
        // Do not split a multibyte character: back up to the start of the last one.
        while (len > 0 && ((unsigned char)src[len] & 0xC0) == 0x80) {
            len--;
        }
    }
    memcpy(dst, src, len);
    dst[len] = '\0';
}

static const char *str_field(const cJSON *obj, const char *name)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(obj, name);
    return cJSON_IsString(item) ? item->valuestring : NULL;
}

static int64_t time_field(const cJSON *obj, const char *name)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(obj, name);
    return cJSON_IsNumber(item) ? (int64_t)item->valuedouble : 0;
}

static int int_field(const cJSON *obj, const char *name)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(obj, name);
    return cJSON_IsNumber(item) ? (int)lround(item->valuedouble) : 0;
}

static bool is(const char *value, const char *expected)
{
    return value && strcmp(value, expected) == 0;
}

static void parse_session(const cJSON *obj, session_t *s)
{
    memset(s, 0, sizeof(*s));
    model_copy_utf8(s->id, sizeof(s->id), str_field(obj, "id"));
    model_copy_utf8(s->project, sizeof(s->project), str_field(obj, "project"));
    model_copy_utf8(s->title, sizeof(s->title), str_field(obj, "title"));
    model_copy_utf8(s->text, sizeof(s->text), str_field(obj, "text"));

    const char *state = str_field(obj, "state");
    // "background": the turn has ended, but background agents or commands are still running.
    // For the screen, this counts as working.
    s->state = is(state, "waiting") ? SESSION_WAITING
             : is(state, "done") ? SESSION_DONE
             : is(state, "sleeping") ? SESSION_SLEEPING
             : SESSION_WORKING;

    const char *kind = str_field(obj, "kind");
    s->kind = is(kind, "permission") ? WAIT_PERMISSION
            : is(kind, "question") ? WAIT_QUESTION
            : is(kind, "plan") ? WAIT_PLAN
            : is(kind, "input") ? WAIT_INPUT
            : WAIT_NONE;

    s->since = time_field(obj, "since");
    const cJSON *error = cJSON_GetObjectItemCaseSensitive(obj, "error");
    s->error = cJSON_IsString(error) || cJSON_IsTrue(error);
}

static void parse_limit(const cJSON *obj, int64_t updated, limit_t *limit)
{
    memset(limit, 0, sizeof(*limit));
    limit->updated = updated;
    if (!cJSON_IsObject(obj)) {
        return;
    }
    const cJSON *pct = cJSON_GetObjectItemCaseSensitive(obj, "pct");
    if (!cJSON_IsNumber(pct)) {
        return;
    }
    limit->known = true;
    double value = pct->valuedouble;
    limit->pct = value < 0 ? 0 : value > 100 ? 100 : (int)lround(value);
    limit->resets_at = time_field(obj, "resetsAt");
}

msg_header_t model_parse_header(const cJSON *root)
{
    msg_header_t header = { .type = MSG_UNKNOWN };
    const char *type = str_field(root, "t");
    if (is(type, "view")) {
        header.type = MSG_VIEW;
    } else if (is(type, "tick")) {
        header.type = MSG_TICK;
    }
    header.now = time_field(root, "now");
    header.tz = int_field(root, "tz");
    return header;
}

bool model_parse_view(const cJSON *root, view_t *out)
{
    if (!is(str_field(root, "t"), "view")) {
        return false;
    }
    memset(out, 0, sizeof(*out));
    out->now = time_field(root, "now");
    out->tz = int_field(root, "tz");

    const cJSON *sessions = cJSON_GetObjectItemCaseSensitive(root, "sessions");
    const cJSON *item;
    cJSON_ArrayForEach(item, sessions) {
        if (out->shown < MODEL_MAX_SESSIONS) {
            parse_session(item, &out->sessions[out->shown++]);
        }
        out->count++;
    }
    out->inactive = int_field(root, "inactive");

    const cJSON *counts = cJSON_GetObjectItemCaseSensitive(root, "counts");
    out->waiting = int_field(counts, "waiting");
    out->working = int_field(counts, "working");
    out->done = int_field(counts, "done");

    const cJSON *alert = cJSON_GetObjectItemCaseSensitive(root, "alert");
    if (cJSON_IsObject(alert)) {
        out->has_alert = true;
        parse_session(alert, &out->alert);
        out->alert_more = int_field(alert, "more");
    }

    const cJSON *notice = cJSON_GetObjectItemCaseSensitive(root, "notice");
    if (cJSON_IsObject(notice)) {
        out->has_notice = true;
        parse_session(notice, &out->notice);
        out->notice_more = int_field(notice, "more");
    }

    const cJSON *limits = cJSON_GetObjectItemCaseSensitive(root, "limits");
    if (cJSON_IsObject(limits)) {
        out->has_limits = true;
        out->limits_updated = time_field(limits, "updatedAt");
        parse_limit(cJSON_GetObjectItemCaseSensitive(limits, "fiveHour"), out->limits_updated, &out->five_hour);
        parse_limit(cJSON_GetObjectItemCaseSensitive(limits, "sevenDay"), out->limits_updated, &out->seven_day);
        // The Fable limit comes from another source, so it has its own update time.
        const cJSON *fable = cJSON_GetObjectItemCaseSensitive(limits, "fable");
        parse_limit(fable, time_field(fable, "updatedAt"), &out->fable);
    }

    const cJSON *last = cJSON_GetObjectItemCaseSensitive(root, "last");
    if (cJSON_IsObject(last)) {
        out->has_last = true;
        model_copy_utf8(out->last_project, sizeof(out->last_project), str_field(last, "project"));
        out->last_at = time_field(last, "at");
    }
    return true;
}
