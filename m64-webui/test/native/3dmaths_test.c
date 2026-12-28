#include <stdint.h>
#include "3dmath.h"
#include <assert.h>

extern float (*const dot)(const float *, const float *);
extern void (*const copy)(float [4][4], float [4][4]);
extern void (*const normalize)(float *);
extern void (*const combine)(uint32_t *, uint32_t *, uint32_t);
extern void (*const clear)(uint32_t *, uint32_t *, uint32_t);
extern bool (*const any)(uint32_t *, uint32_t);

int main(void)
{
    // Quarter turn around Z, with a translation that must not affect directions.
    float matrix[4][4] = {{0,1,0,0}, {-1,0,0,0}, {0,0,1,0}, {8,9,10,1}};
    float vector[] = {3,4,0};
    TransformVectorNormalize(vector, matrix);
    assert(vector[0] == -0.8f && vector[1] == 0.6f && vector[2] == 0);
    float zero[3] = {0};
    TransformVectorNormalize(zero, matrix);
    assert(zero[0] == 0 && zero[1] == 0 && zero[2] == 0);
    float duplicate[4][4];
    copy(duplicate, matrix);
    assert(memcmp(duplicate, matrix, sizeof matrix) == 0);
    float axis[] = {-1, 2, 0};
    assert(dot(axis, axis) == 5);
    normalize(zero);
    assert(dot(zero, zero) == 0);
    float normal[] = {0, -3, 4};
    normalize(normal);
    assert(normal[0] == 0 && normal[1] == -0.6f && normal[2] == 0.8f);

    uint32_t bits[] = {0, 4, 0};
    uint32_t mask[] = {0, 5, 0x80000000};
    assert(!any(bits, 1) && any(bits, 3));
    combine(bits, mask, 3);
    assert(bits[0] == 0 && bits[1] == 5 && bits[2] == 0x80000000);
    clear(bits, mask, 3);
    assert(!any(bits, 3));
    return 0;
}
