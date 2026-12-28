#include <assert.h>
#include <stdint.h>
#include <audio/conversion/s16_to_float.h>

int main(void)
{
    const int16_t input[] = {-32768, 32767, -1, 1, 0, 8192, -8192, 4096, -16384};
    const float expected[] = {-0.5f, 32767.0f / 65536, -1.0f / 65536, 1.0f / 65536,
                              0, 0.125f, -0.125f, 0.0625f, -0.25f};
    float output[11] = {17, 19, [10] = 23};
    convert_s16_to_float_init_simd();
    convert_s16_to_float(output + 1, input, 0, 1);
    assert(output[1] == 19);
    convert_s16_to_float(output + 1, input, 9, 0.5f);
    for (int i = 0; i < 9; ++i)
        assert(output[i + 1] == expected[i]);
    convert_s16_to_float(output + 1, input, 9, 0);
    for (int i = 1; i <= 9; ++i)
        assert(output[i] == 0);
    assert(output[0] == 17 && output[10] == 23);
    return 0;
}
