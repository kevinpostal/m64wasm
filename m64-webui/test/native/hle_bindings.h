#include "arithmetics.h"
#include "memory.h"

/* Address the real static inline helpers in the HLE translation units. */
unsigned int (*const hle_align)(unsigned int, unsigned) = align;
int16_t (*const hle_clamp_s16)(int_fast32_t) = clamp_s16;
int32_t (*const hle_vmulf)(int16_t, int16_t) = vmulf;
