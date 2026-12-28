#include <stdint.h>
#include "3dmath.h"

/* Address the real static functions in the instrumented translation unit. */
float (*const dot)(const float *, const float *) = DotProduct;
void (*const copy)(float [4][4], float [4][4]) = CopyMatrix;
void (*const normalize)(float *) = NormalizeVector;
void (*const combine)(uint32_t *, uint32_t *, uint32_t) = bits_or_bits;
void (*const clear)(uint32_t *, uint32_t *, uint32_t) = bits_clear_bits;
bool (*const any)(uint32_t *, uint32_t) = bits_any_set;
