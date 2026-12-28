#include <filters.h>
#include <retro_math.h>

/* Address the real static inline helpers in the sinc translation unit. */
double (*const filter_sinc)(double) = sinc;
int (*const filter_paeth)(int, int, int) = paeth;
double (*const filter_besseli0)(double) = besseli0;
double (*const filter_kaiser)(double, double) = kaiser_window_function;
double (*const filter_lanczos)(double) = lanzcos_window_function;
uint32_t (*const math_next_pow2)(uint32_t) = next_pow2;
uint32_t (*const math_prev_pow2)(uint32_t) = prev_pow2;
