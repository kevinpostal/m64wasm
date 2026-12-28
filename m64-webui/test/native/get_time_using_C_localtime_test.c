#include <assert.h>
#include <stdlib.h>
#include <time.h>
#include "plugin/get_time_using_C_localtime.h"

time_t test_time(time_t *out)
{
    const time_t leap_day = 1709164800;
    assert(out);
    *out = leap_day;
    return leap_day;
}

int main(void)
{
    assert(setenv("TZ", "UTC0", 1) == 0);
    tzset();
    const struct tm *utc = get_time_using_C_localtime(NULL);
    assert(utc && utc->tm_year == 124 && utc->tm_mon == 1 && utc->tm_mday == 29);
    assert(utc->tm_hour == 0 && utc->tm_min == 0 && utc->tm_sec == 0);

    assert(setenv("TZ", "PST8", 1) == 0);
    tzset();
    const struct tm *west = get_time_using_C_localtime(NULL);
    assert(west && west->tm_mon == 1 && west->tm_mday == 28 && west->tm_hour == 16);
    return 0;
}
