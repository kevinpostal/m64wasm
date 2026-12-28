#include "si/af_rtc.h"
#include "api/m64p_types.h"
#include "api/callbacks.h"
#include <assert.h>
#include <string.h>
#include <time.h>

static struct tm leap_day = {.tm_year = 124, .tm_mon = 1, .tm_mday = 29, .tm_wday = 4,
                             .tm_hour = 23, .tm_min = 58, .tm_sec = 37};
static unsigned reads, errors;
static const struct tm *clock_read(void *opaque)
{
    assert(opaque == &leap_day);
    ++reads;
    return opaque;
}

void DebugMessage(int level, const char *message, ...)
{
    assert(level == M64MSG_ERROR);
    assert(strstr(message, errors ? "write command" : "block 1"));
    ++errors;
}

int main(void)
{
    struct af_rtc rtc;
    uint8_t packet[14];
    init_af_rtc(&rtc, &leap_day, clock_read);
    memset(packet, 0xaa, sizeof packet);
    af_rtc_status_command(&rtc, packet);
    assert(!memcmp(packet + 3, (uint8_t[]){0, 0x10, 0, 0xaa}, 4));
    af_rtc_read_command(&rtc, packet);
    assert(packet[4] == 0 && packet[5] == 2 && packet[12] == 0 && !reads);
    packet[3] = 2;
    af_rtc_read_command(&rtc, packet);
    const uint8_t expected[] = {0x37, 0x58, 0xa3, 0x29, 4, 2, 0x24, 1, 0, 0xaa};
    assert(!memcmp(packet + 4, expected, sizeof expected) && reads == 1);
    packet[3] = 1;
    af_rtc_read_command(&rtc, packet);
    assert(errors == 1);
    packet[3] = 3;
    af_rtc_read_command(&rtc, packet);
    assert(errors == 1 && reads == 1);
    af_rtc_write_command(&rtc, packet);
    assert(errors == 2 && reads == 1 && !memcmp(packet + 4, expected, sizeof expected));
    return 0;
}
