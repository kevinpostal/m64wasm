#include <assert.h>
#include <stdint.h>
#include <string.h>
#include <audio/conversion/float_to_s16.h>

int main(void)
{
    const float input[] = {-2, -1, -0.5f, 0, 0.25f, 0.5f, 1, 2,
                           -1.25f, 1.25f, -1.75f / 32768, 1.75f / 32768};
    int16_t result[14] = {1234, 5678, [13] = 9876};
    const int16_t expected[] = {1234, -32768, -32768, -16384, 0, 8192, 16384,
                                32767, 32767, -32768, 32767, -1, 1, 9876};
    convert_float_to_s16_init_simd();
    convert_float_to_s16(result + 1, input, 0);
    assert(result[1] == 5678);
    convert_float_to_s16(result + 1, input, 12);
    assert(memcmp(result, expected, sizeof expected) == 0);
#ifdef TEST_SSE2
    // The SIMD block uses nearest-even, whereas the scalar tail truncates.
    const float fractional[] = {-1.75f / 32768, 1.75f / 32768, 2.5f / 32768, 3.5f / 32768,
                                -2.5f / 32768, -3.5f / 32768, 1, -1, 1.75f / 32768};
    const int16_t rounded[] = {-2, 2, 2, 4, -2, -4, 32767, -32768, 1};
    convert_float_to_s16(result, fractional, 9);
    assert(memcmp(result, rounded, sizeof rounded) == 0);
#endif
    return 0;
}
