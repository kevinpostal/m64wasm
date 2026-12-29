#define LIBRETRO
#include "vu/vu.h"

#include <assert.h>

static void check_product(const i16 result[N], const i64 accumulator[N])
{
    for (int i = 0; i < N; ++i) {
        /* Interpret the three slices as one signed 48-bit value. */
        i64 value = VACC_H[i] * 0x100000000LL + (u16)VACC_M[i] * 65536LL + (u16)VACC_L[i];
        assert(value == accumulator[i]);
        assert(V_result[i] == result[i]);
    }
    assert(get_VCO() == 0x5aa5);
    assert(get_VCC() == 0x1357);
    assert(get_VCE() == 0xa6);
}

static void fractional_products(void)
{
    /* Lanes 2-4 straddle the half-way rounding point. Only -1.0 squared
       overflows the signed fractional range, with distinct F/U clamps. */
    i16 a[N] = {-32768, 32767, 16384, 16383, -16385, 0, 1, -32768};
    i16 b[N] = {-32768, 32767, 1, 1, -1, 32767, 32767, -1};
    const i64 rounded[N] = {0x80008000, 0x7ffe8002, 65536, 65534, 65538, 32768, 98302, 98304};
    const i16 signed_result[N] = {32767, 32766, 1, 0, 1, 0, 1, 1};
    const i16 unsigned_result[N] = {-1, 32766, 1, 0, 1, 0, 1, 1};
    COP2_C2[0x00](a, b); /* VMULF */
    check_product(signed_result, rounded);
    COP2_C2[0x01](a, b); /* VMULU */
    check_product(unsigned_result, rounded);
}

static void fractional_accumulation(void)
{
    /* Reversing the mixed-sign operands loads the same products but
       returns the other word. Use each as a starting point for a MAC. */
    i16 x[N] = {-32768, 32767, -1, -1, 1, 32767, -32768, 0};
    i16 y[N] = {-1, -1, 1, 3, -1, -32768, -32768, 0};
    const i64 products[N] = {-0x7fff8000, 0x7ffe8001, -1, -3, 65535, 0x3fff8000, -0x40000000, 0};
    const i16 middle[N] = {-32768, 32766, -1, -1, 0, 16383, -16384, 0};
    const i16 low[N] = {-32768, -32767, -1, -3, -1, -32768, 0, 0};

    /* Nonnegative products keep the portable MAC's signed shift defined.
       The negative seeds still exercise underflow and carries through zero. */
    i16 a[N] = {0, 256, 1, 1, 1, 16384, -32768, 32767};
    i16 b[N] = {1, 256, 1, 1, 1, 16384, -16384, 32767};
    const i64 sums[N] = {-0x7fff8000, 0x80008001, 1, -1, 65537, 0x5fff8000, 0, 0x7ffe0002};
    const i16 signed_result[N] = {-32768, 32767, 0, -1, 1, 24575, 0, 32766};
    const i16 unsigned_result[N] = {0, -1, 0, 0, 1, 24575, 0, 32766};
    COP2_C2[0x05](x, y); /* VMUDM */
    check_product(middle, products);
    COP2_C2[0x08](a, b); /* VMACF */
    check_product(signed_result, sums);
    COP2_C2[0x06](y, x); /* VMUDN */
    check_product(low, products);
    COP2_C2[0x09](a, b); /* VMACU */
    check_product(unsigned_result, sums);
}

static void integer_accumulation(void)
{
    /* VMUDL uses the upper half of each unsigned product. Keep each
       product within INT_MAX because the C operands promote to int. */
    i16 a[N] = {-1, -32768, -32768, 32767, -1, 1, 0, 256};
    i16 b[N] = {32767, -1, 2, 32767, 2, -1, -1, 256};
    const i16 low[N] = {32766, 32767, 1, 16383, 1, 0, 0, 1};
    const i64 initial[N] = {32766, 32767, 1, 16383, 1, 0, 0, 1};
    COP2_C2[0x04](a, b); /* VMUDL */
    check_product(low, initial);

    i16 x[N] = {32767, -32768, -1, -1, 1, -32768, 32767, 1};
    i16 y[N] = {-1, -1, 1, -32768, -1, -1, -1, -1};
    const i16 middle[N] = {32766, -32768, 0, -1, 1, -32768, 32766, 1};
    const i64 first[N] = {0x7ffeffff, -0x7fff0001, 0, -16385, 65536, -0x7fff8000, 0x7ffe8001, 65536};
    COP2_C2[0x0d](x, y); /* VMADM */
    check_product(middle, first);

    /* The low destination clamps to 0xffff or 0 on overflow, but the
       full sums survive for the next addition. */
    const i16 twice_low[N] = {-1, 0, -1, 16383, -1, 0, -1, -1};
    const i64 twice[N] = {
        0xfffd8000, -0xfffe8001LL, -1, -49153, 131071, -0xffff0000LL, 0xfffd0002, 131071
    };
    COP2_C2[0x0e](y, x); /* VMADN */
    check_product(twice_low, twice);

    const i16 added_low[N] = {-1, 0, 0, 32766, 0, 0, -1, 0};
    const i64 added[N] = {
        0xfffdfffe, -0xfffe0002LL, 0, -32770, 131072, -0xffff0000LL, 0xfffd0002, 131072
    };
    COP2_C2[0x0c](a, b); /* VMADL */
    check_product(added_low, added);

    /* VMADH preserves the low word; VMUDH with the same inputs clears it. */
    i16 h[N] = {-32768, 32767, 1, -1, 32767, -32768, -32768, 0};
    i16 k[N] = {2, 2, 1, 1, 1, -32768, 32767, 32767};
    const i16 added_middle[N] = {-3, -1, 1, -2, 32767, 32767, -32768, 2};
    const i64 added_high[N] = {
        -0x20002, -2, 65536, -98306, 0x80010000, 0x3fff00010000, -0x3ffe8002fffe, 131072
    };
    COP2_C2[0x0f](h, k); /* VMADH */
    check_product(added_middle, added_high);

    const i16 clamped[N] = {-32768, 32767, 1, -1, 32767, 32767, -32768, 0};
    const i64 shifted[N] = {
        -0x100000000, 0xfffe0000, 65536, -65536, 0x7fff0000, 0x400000000000, -0x3fff80000000, 0
    };
    COP2_C2[0x07](h, k); /* VMUDH */
    check_product(clamped, shifted);
}

void test_cxd4_multiply(void)
{
    set_VCO(0x5aa5);
    set_VCC(0x1357);
    set_VCE(0xa6);
    for (int i = 0; i < N; ++i) {
        VACC_H[i] = 1;
        VACC_M[i] = 2;
        VACC_L[i] = 3;
    }
    fractional_products();
    fractional_accumulation();
    integer_accumulation();
}
