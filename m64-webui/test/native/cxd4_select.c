#define LIBRETRO
#include "vu/vu.h"

#include <assert.h>
#include <string.h>

static const i16 high[N] = {11, 22, 33, 44, 55, 66, 77, 88};
static const i16 middle[N] = {-11, -22, -33, -44, -55, -66, -77, -88};

static void check_selection(const i16 expected[N], u16 vco, u16 vcc, u8 vce)
{
    for (int i = 0; i < N; ++i) {
        assert(V_result[i] == expected[i]);
        assert(VACC_L[i] == expected[i]);
    }
    assert(memcmp(VACC_H, high, sizeof(high)) == 0);
    assert(memcmp(VACC_M, middle, sizeof(middle)) == 0);
    assert(get_VCO() == vco);
    assert(get_VCC() == vcc);
    assert(get_VCE() == vce);
}

static void signed_comparisons(void)
{
    i16 a[N] = {0, -7, 42, -1, -32768, 32767, -1, -2};
    i16 b[N] = {0, -7, 42, -1, 32767, -32768, 0, -3};
    static const struct {
        unsigned op;
        u16 vcc;
        i16 result[N];
    } cases[] = {
        /* VLT */ {0x20, 0x58, {0, -7, 42, -1, -32768, -32768, -1, -3}},
        /* VEQ */ {0x21, 0x03, {0, -7, 42, -1, 32767, -32768, 0, -3}},
        /* VNE */ {0x22, 0xfc, {0, -7, 42, -1, -32768, 32767, -1, -2}},
        /* VGE */ {0x23, 0xa7, {0, -7, 42, -1, 32767, 32767, 0, -2}},
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); ++i) {
        /* Equal lanes 0-3 have neither, carry, unequal, and both VCO bits. */
        set_VCO(0x0c0a);
        set_VCC(0xffff);
        set_VCE(0xa6);
        COP2_C2[cases[i].op](a, b);
        check_selection(cases[i].result, 0, cases[i].vcc, 0xa6);
    }
}

static void clip_high(void)
{
    /* Opposite signs: sums of zero in lanes 0-1 and -1 (VCE) in 2-3.
       Equal high halves in 4-5; lanes 6-7 decide without the low halves. */
    i16 a[N] = {5, -5, 7, -8, -3, 9, -123, -8};
    i16 b[N] = {-5, 5, -8, 7, -3, 9, -32768, 3};
    const i16 clipped[N] = {5, -5, 8, -7, -3, 9, -32768, -3};
    set_VCO(0xffff);
    set_VCC(0);
    set_VCE(0xff);
    COP2_C2[0x25](a, b); /* VCH */
    check_selection(clipped, 0xc08f, 0x75df, 0x0c);
}

static void clip_and_merge(void)
{
    /* Low sums 0, 65536, 65536, 65537 distinguish the two VCE cases.
       Lanes 4-5 compare unsigned low halves across the sign boundary. */
    i16 a[N] = {0, 1, 2, 3, 32767, -32768, 4, -1};
    i16 b[N] = {0, -1, -2, -2, -32768, 32767, 5, -5};
    const i16 clipped[N] = {0, 1, 2, 3, 32767, 32767, 5, 5};
    clip_high();
    COP2_C2[0x24](a, b); /* VCL */
    check_selection(clipped, 0, 0x65d5, 0);

    /* VMRG selects by VCC low alone and preserves both halves. */
    i16 left[N] = {1, 2, 3, 4, 5, 6, 7, 8};
    i16 right[N] = {-1, -2, -3, -4, -5, -6, -7, -8};
    const i16 merged[N] = {1, -2, 3, -4, 5, -6, 7, 8};
    COP2_C2[0x27](left, right);
    check_selection(merged, 0, 0x65d5, 0);

    /* Without a low carry, VCE permits clipping nonzero sums in 2-3. */
    i16 c[N] = {0, -1, 1, -1, -1, 0, 0, -1};
    i16 d[N] = {1, 0, 3, 0, 0, 0, -1, -1};
    const i16 no_carry[N] = {0, -1, -3, 0, 0, 0, -1, 1};
    clip_high();
    COP2_C2[0x24](c, d);
    check_selection(no_carry, 0, 0x75dc, 0);
}

static void clip_reverse(void)
{
    /* VCR uses one's complement, not negation, for opposite-sign clips. */
    i16 a[N] = {-4, -5, 6, 7, -4, 10, -123, 32766};
    i16 b[N] = {5, 5, -8, -8, -3, 9, -32768, -32768};
    const i16 clipped[N] = {-4, -5, 7, 7, -4, 9, -32768, 32767};
    set_VCO(0xffff);
    set_VCC(0);
    set_VCE(0xff);
    COP2_C2[0x26](a, b); /* VCR */
    check_selection(clipped, 0, 0xecdc, 0);

    /* The sum must be strictly negative for an opposite-sign lane to clip. */
    i16 left[N] = {5, 3, 6, -5, -7, -5, 0, -32768};
    i16 right[N] = {-5, -5, -5, 5, 4, 6, -1, 32767};
    const i16 boundary[N] = {5, 4, 6, -5, -5, -5, 0, -32768};
    COP2_C2[0x26](left, right);
    check_selection(boundary, 0, 0x47d2, 0);
}

void test_cxd4_select(void)
{
    memcpy(VACC_H, high, sizeof(high));
    memcpy(VACC_M, middle, sizeof(middle));
    signed_comparisons();
    clip_and_merge();
    clip_reverse();
}
