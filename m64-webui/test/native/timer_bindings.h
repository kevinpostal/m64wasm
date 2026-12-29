#include <retro_timers.h>

/* Address the real static inline helper in the features translation unit. */
void (*const timer_sleep)(unsigned) = retro_sleep;
