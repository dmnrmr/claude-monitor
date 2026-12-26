// The state the service sends: sessions, the needs-input overlay, limits.
// The firmware and the simulator share this JSON parser.
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "cJSON.h"

#define MODEL_MAX_SESSIONS 24
#define MODEL_ID_LEN 40
#define MODEL_PROJECT_LEN 64
#define MODEL_TEXT_LEN 160

typedef enum {
    SESSION_WORKING,
    SESSION_WAITING,
    SESSION_DONE,
    SESSION_BACKGROUND,         // the turn has ended, but background agents or commands are still running
    SESSION_SLEEPING,           // the turn has ended; the session is waiting for a scheduled run
} session_state_t;

typedef enum {
    WAIT_NONE,
    WAIT_PERMISSION,
    WAIT_QUESTION,
    WAIT_PLAN,
    WAIT_INPUT,
} wait_kind_t;

typedef struct {
    char id[MODEL_ID_LEN];
    char project[MODEL_PROJECT_LEN];
    char title[MODEL_TEXT_LEN];
    char text[MODEL_TEXT_LEN];  // what it waits for: "Allow Bash: …", "Background agent: …", "Wakes up at 14:37"
    session_state_t state;
    wait_kind_t kind;
    int64_t since;              // start of the current state, ms since the epoch, service clock
    bool error;                 // the turn ended with an API error
} session_t;

typedef struct {
    bool known;
    int pct;                    // 0–100
    int64_t resets_at;          // ms since the epoch; 0 if unknown
    int64_t updated;            // when the service got this value, ms since the epoch
} limit_t;

typedef struct {
    int64_t now;                // service time when the message was sent, ms since the epoch
    int tz;                     // local time offset from UTC, minutes
    session_t sessions[MODEL_MAX_SESSIONS];
    int count;                  // how many sessions the service sent
    int shown;                  // how many of them fit in sessions
    int inactive;               // "N inactive"
    int waiting, working, done;
    bool has_alert;
    session_t alert;
    int alert_more;             // how many other sessions need input besides alert
    bool has_notice;            // a large end-of-turn message (DONE, REPLIED or ERROR)
    session_t notice;
    int notice_more;            // how many other sessions have an end-of-turn message nobody has dismissed
    bool has_limits;
    limit_t five_hour, seven_day;
    limit_t fable;              // the weekly Fable limit; not known if the plan has none
    int64_t limits_updated;     // for five_hour and seven_day
    bool has_last;
    char last_project[MODEL_PROJECT_LEN];
    int64_t last_at;
} view_t;

typedef enum {
    MSG_UNKNOWN,
    MSG_VIEW,
    MSG_TICK,
} msg_type_t;

typedef struct {
    msg_type_t type;
    int64_t now;                // for MSG_VIEW and MSG_TICK
    int tz;
} msg_header_t;

/** The message type and the service time. */
msg_header_t model_parse_header(const cJSON *root);

/** Parses a `view` message. Returns false if the message is something else. */
bool model_parse_view(const cJSON *root, view_t *out);

/** Copies a UTF-8 string, truncating it at a character boundary. */
void model_copy_utf8(char *dst, size_t size, const char *src);
